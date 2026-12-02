// Bake a level's light into the store (docs/lighting-and-surfaces.md, "Baked
// emission"; src/formation/lightBake.ts).
//
//   bun run scripts/light-bake.ts --level <level> [--quality draft|preview|final] [--force] [--no-cache] [--store DIR]
//   bun run scripts/light-bake.ts <manifest.json> [...]
//
// A rock whose surroundings are as they were at an earlier bake takes that
// bake's map from the rock cache (`.cache/light-bake-rocks`, light_bake.py
// `RockCache`); --no-cache bakes every rock afresh and leaves it alone.
//
// The manifest is the level's static look as the renderer draws it
// (`lightBakeManifest`); the editor's "Bake light" sends its own, so what is
// baked is what the editor has, saved or not. The quality (final by default,
// `LIGHT_BAKE_QUALITIES`) is the bake's samples, map size and probe spacing.
// The hash of the two names the result:
//
//   public/generated/<hash>/light.json          LightBakeResult
//   public/generated/<hash>/lightmap-<id>.png   one per lit rock, in its paint UV
//
// Three steps: the files the pieces draw are unpacked into plain GLBs Blender
// can import (light-bake-prep.mjs); tools/blender/light_bake.py builds the
// scene and bakes it (Cycles, on the GPU); the maps and the record are moved
// into the store, whole or not at all.
//
// The last line on success is `LIGHT_BAKED <json>`: {hash, lightmaps, warnings}.

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isLightBakeQuality, lampKey, LIGHT_BAKE_QUALITIES, LIGHT_BAKE_VERSION, LIGHT_FIELD_FILE, LIGHT_FILE, LIGHT_SUN_FILE, type LightBakeField, type LightBakeSunVolume, lightBakeHash, lightBakeManifest, lightmapFileName, type LightBakeManifest, type LightBakeResult } from "../src/formation/lightBake";
import { FORMATION_STORE, META_FILE, ROCK_FILE, type FormationMeta } from "../src/formation/store";
import { ROOT } from "./blendExport";
import { writeGrownGlb } from "./grownGlb";
import { writeMushroomGlb } from "./mushroomGlb";
import { StepProgress } from "./stepProgress";

const TAG = "[light]";
// Only the presets, no free sample count: what the store holds under a hash
// must be what any bake of that manifest at that quality makes.
const usage = "usage: bun run scripts/light-bake.ts --level <level> | <manifest.json> [--quality draft|preview|final] [--force] [--no-cache] [--store DIR] [--blender PATH]";

function fail(msg: string): never {
  console.error(`${TAG} ${msg}`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const VALUED = new Set(["--level", "--store", "--blender", "--quality"]);
const BARE = new Set(["--force", "--no-cache"]);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (!a.startsWith("--")) continue;
  if (VALUED.has(a)) i++;
  else if (!BARE.has(a)) fail(`unknown flag ${a}\n${usage}`);
}
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && VALUED.has(argv[i - 1]!)));
const store = resolve(flag("--store") ?? join(ROOT, "public", "generated"));
const blender = flag("--blender") ?? process.env["BLENDER_PATH"] ?? process.env["BLENDER"] ?? "blender";
const force = argv.includes("--force");
// Each rock's map, kept by what it was baked from (light_bake.py `RockCache`):
// a bake re-bakes only the rocks whose surroundings changed. Local, and safe
// to delete at any time.
const ROCK_CACHE = join(ROOT, ".cache", "light-bake-rocks");
const rockCache = argv.includes("--no-cache") ? null : ROCK_CACHE;
const quality = flag("--quality") ?? "final";
if (!isLightBakeQuality(quality)) fail(`--quality is draft, preview or final\n${usage}`);
const settings = LIGHT_BAKE_QUALITIES[quality];

function loadManifest(): LightBakeManifest {
  const level = flag("--level");
  if (level) {
    const file = join(ROOT, "levels", `${level}.json`);
    if (!existsSync(file)) fail(`no ${relative(ROOT, file)}`);
    return lightBakeManifest(JSON.parse(readFileSync(file, "utf8")));
  }
  const path = positional[0] ?? fail(usage);
  const m = JSON.parse(readFileSync(path, "utf8")) as LightBakeManifest;
  if (m.version !== LIGHT_BAKE_VERSION || !Array.isArray(m.pieces)) fail(`${path} is not a version ${LIGHT_BAKE_VERSION} light bake manifest`);
  return m;
}

const manifest = loadManifest();
const hash = lightBakeHash(manifest, quality);
const dir = join(store, hash);
const done = (r: Pick<LightBakeResult, "lightmaps" | "warnings">): never => {
  console.log(`LIGHT_BAKED ${JSON.stringify({ hash, lightmaps: r.lightmaps.length, warnings: r.warnings })}`);
  process.exit(0);
};
if (!force && existsSync(join(dir, LIGHT_FILE))) {
  console.log(`${TAG} ${hash.slice(0, 12)}: in the store`);
  done(JSON.parse(readFileSync(join(dir, LIGHT_FILE), "utf8")) as LightBakeResult);
}
console.log(`${TAG} ${hash.slice(0, 12)}: ${manifest.pieces.length} pieces, ${quality} (${settings.samples} samples, maps at 1/${settings.mapScale}, probes ${settings.fieldSpacing} m apart)`);

// Every file a piece draws must be there: a decoration not grown yet, a rock
// never generated, is a level not ready to bake.
const local = (file: string): string =>
  file.startsWith(`${FORMATION_STORE}/`) ? join(store, file.slice(FORMATION_STORE.length + 1)) : join(ROOT, "public", file);
// A bouncy mushroom has no file: it is built here (`writeMushroomGlb`); nor
// has a grown decoration, which is grown here on its rock's file
// (`writeGrownGlb`), so that rock must be there too.
const stored = manifest.pieces.filter((p) => p.kind !== "mushroom" && p.kind !== "grown");
const needed = [...stored.map((p) => p.file), ...manifest.pieces.flatMap((p) => (p.grown ? [p.grown.rock] : []))];
const absent = [...new Set(needed)].filter((f) => !existsSync(local(f)));
if (absent.length) fail(`${absent.length} file(s) the level draws are not in the store (grow, generate or fetch them first): ${absent.slice(0, 5).join(", ")}`);

const progress = new StepProgress(TAG, [
  { id: "prepare", label: "unpack the drawn files" },
  { id: "scene", label: "build the scene" },
  { id: "bake", label: "bake the light" },
  { id: "write", label: "write the maps" },
  { id: "store", label: "into the store" },
]);
const logDir = join(ROOT, ".cache", "light-bake");
mkdirSync(logDir, { recursive: true });
const scratch = mkdtempSync(join(logDir, `${hash.slice(0, 12)}-`));
const t0 = performance.now();

interface Run {
  status: number | null;
  signal: NodeJS.Signals | null;
  out: string;
}

function run(cmd: string, args: string[], onLine: (line: string) => void = () => {}): Promise<Run> {
  return new Promise((finish) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let partial = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
      const lines = (partial + chunk).split("\n");
      partial = lines.pop()!;
      for (const l of lines) onLine(l);
    });
    child.stderr.on("data", (chunk: string) => (out += chunk));
    child.on("error", (e) => finish({ status: null, signal: null, out: `${out}\n${e.message}` }));
    child.on("close", (status, signal) => finish({ status, signal, out }));
  });
}

function failRun(what: string, r: Run, log: string): never {
  writeFileSync(log, r.out);
  progress.fail();
  const lines = r.out.split("\n").filter((l) => l.trim() && !/^(Blender|Read prefs|Read blend|Blender quit|Warning: |\d\d:\d\d:\d\d \| INFO)/.test(l));
  console.error(lines.slice(-12).join("\n"));
  fail(`${what} failed (${r.signal ?? `exit ${r.status}`}); its whole output is in ${relative(ROOT, log)}`);
}

// 1. Each drawn file once, however many pieces draw it; each mushroom shape
// once, built as the renderer builds it; each growth once, grown as the
// renderer grows it.
progress.start("prepare", `${new Set(manifest.pieces.map((p) => p.file)).size} files`);
const glbs = new Map<string, string>();
for (const p of manifest.pieces) if (!glbs.has(p.file)) glbs.set(p.file, join(scratch, `piece-${glbs.size}.glb`));
const unpack = [...glbs].filter(([file]) => stored.some((p) => p.file === file));
writeFileSync(join(scratch, "prep.json"), JSON.stringify(unpack.map(([file, to]) => ({ from: local(file), to }))));
const prep = await run("node", [join(ROOT, "scripts", "light-bake-prep.mjs"), join(scratch, "prep.json")]);
if (prep.status !== 0 || !prep.out.includes("LIGHT_PREP")) failRun("unpacking the drawn files", prep, join(scratch, "prep.log"));
const built = new Set<string>();
for (const p of manifest.pieces) {
  if (p.kind !== "mushroom" || built.has(p.file)) continue;
  built.add(p.file);
  await writeMushroomGlb(p.mushroom!, p.mushroomGlow ?? 1, glbs.get(p.file)!);
}
const grownFiles = manifest.pieces.filter((p, i, all) => p.kind === "grown" && all.findIndex((q) => q.file === p.file) === i);
if (grownFiles.length) progress.log(`${TAG} growing ${grownFiles.length} plants`);
const grownT0 = performance.now();
for (const p of grownFiles) {
  const g = await writeGrownGlb(p.grown!, local(p.grown!.rock), glbs.get(p.file)!);
  // A growth that fails is drawn by the game as nothing, and baked so.
  if (g.warning) progress.log(`${TAG} ${p.grown!.request.kind} ${p.id}: ${g.warning}`);
}
if (grownFiles.length) progress.log(`${TAG} grown in ${((performance.now() - grownT0) / 1000).toFixed(1)}s`);

// 2-4. The scene, the bake and the maps, in Blender. A rock's paint UV side
// is its build's record, or asked of the rock itself (`paint_side`).
const pieces = manifest.pieces.map((p) => {
  const extra: Record<string, unknown> = { glb: glbs.get(p.file) };
  if (p.kind === "formation") {
    const meta = JSON.parse(readFileSync(join(store, p.formation!, META_FILE), "utf8")) as FormationMeta;
    if (meta.paintMap) extra["side"] = meta.paintMap;
    else extra["rock"] = join(store, p.formation!, ROCK_FILE);
  }
  // Emission that follows a vertex attribute (light_bake.py `emission_follows`).
  if (p.kind === "mushroom" || p.kind === "grown") extra["vertex_colour_emission"] = true;
  return { ...p, ...extra };
});
writeFileSync(join(scratch, "input.json"), JSON.stringify({
  pieces,
  // The baked lights, each a Cycles point lamp (light_bake.py `add_lamps`).
  lamps: manifest.lamps ?? [],
  // The shelters' walls, the fog's air and the sun baked behind the
  // shelters (sun_bake.py).
  shelters: manifest.shelters ?? [],
  fog: manifest.fog ?? [],
  sun: manifest.sun ?? null,
  settings: {
    samples: settings.samples,
    map_scale: settings.mapScale,
    field_spacing: settings.fieldSpacing,
    ...(rockCache ? { cache: rockCache } : {}),
  },
}));
const out = join(scratch, "out");
// The phase light_bake.py says it is in (`scene`, `bake`, `write`).
let current = "";
const bake = await run(blender, [
  "-b", "--factory-startup", "--python-exit-code", "1",
  "--python", join(ROOT, "tools", "blender", "light_bake.py"), "--", join(scratch, "input.json"), out,
], (line) => {
  const phase = /^\[light-blender\] phase (\w+): (.*)$/.exec(line);
  if (phase) {
    current = phase[1]!;
    return progress.start(current, phase[2] || undefined);
  }
  // emission_bake.py's batches: "k/n receivers at s samples, t s".
  const batch = /emission lighting: (\d+)\/(\d+) receivers/.exec(line);
  if (batch && current === "bake") return progress.log(`${TAG} baked ${batch[1]} of ${batch[2]} lightmaps`);
  // Where the time went, for the job's log.
  if (line.startsWith("[light-blender] ") && (!line.includes("emission") || line.includes("emission timing") || /\d+ probes \(/.test(line))) progress.log(line);
});
if (bake.status !== 0 || !existsSync(join(out, "result.json"))) failRun("light_bake.py", bake, join(scratch, "blender.log"));
writeFileSync(join(scratch, "blender.log"), bake.out);

// 5. Built beside the store and renamed in.
progress.start("store");
const made = JSON.parse(readFileSync(join(out, "result.json"), "utf8")) as {
  lightmaps: { id: string; file: string; range: number; side: number }[];
  field: LightBakeField | null;
  sun: LightBakeSunVolume | null;
  sunOnRock?: boolean;
  emitters: number;
  warnings: string[];
};
const staging = join(store, `.${hash}.${process.pid}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
const byId = new Map(manifest.pieces.map((p) => [p.id, p]));
if (made.field) cpSync(join(out, made.field.file), join(staging, LIGHT_FIELD_FILE));
if (made.sun) cpSync(join(out, made.sun.file), join(staging, LIGHT_SUN_FILE));
const result: LightBakeResult = {
  version: LIGHT_BAKE_VERSION,
  hash,
  quality,
  lightmaps: made.lightmaps.map((m) => {
    const file = lightmapFileName(m.id);
    cpSync(join(out, m.file), join(staging, file));
    return { id: m.id, formation: byId.get(m.id)!.formation!, file, range: m.range, side: m.side };
  }),
  field: made.field ? { ...made.field, file: LIGHT_FIELD_FILE } : null,
  ...(made.sun ? { sun: { ...made.sun, file: LIGHT_SUN_FILE } } : {}),
  sunOnRock: made.sunOnRock === true,
  emitters: made.emitters,
  warnings: made.warnings,
  seconds: Math.round((performance.now() - t0) / 100) / 10,
  builtAt: new Date().toISOString(),
  // Each baked light as it was baked, so the editor previews live only the
  // ones this bake does not carry as they stand (`TreeLook.bakedLightSources`).
  ...(manifest.lamps?.length ? { lamps: manifest.lamps.map((l) => ({ id: l.id, key: lampKey(l) })) } : {}),
};
// The record last: a reader that finds it finds every map it names.
writeFileSync(join(staging, LIGHT_FILE), JSON.stringify(result) + "\n");
rmSync(dir, { recursive: true, force: true });
renameSync(staging, dir);
rmSync(scratch, { recursive: true, force: true });
progress.finish();
for (const w of result.warnings) console.log(`${TAG} WARNING ${w}`);
console.log(`${TAG} ${result.lightmaps.length} lightmaps, ${result.emitters} emitting meshes, ${result.field ? "a probe field" : "no probe field"}; ${result.seconds}s`);
console.log(`${TAG} ${relative(ROOT, dir)}`);
done(result);
