// The ivy parity check: src/foliage/ivy.ts against the ivy add-on it is
// ported from (tools/blender/ivy). On demand, not part of the suite:
//
//     bun scripts/foliage-parity/ivy.ts <decoration hash | request.json> OUT_DIR [--detail CLUMPS] [--z METRES] [--turn DEGREES] [--again]
//
// Takes a real painted ivy's build request (the store's
// public/generated/<hash>/meta.json, or a request file), optionally set to
// clumps or stood METRES off the play plane (negative: behind it), and has
// Blender grow it exactly as scripts/decoration-build.ts did (ivy.py beside
// this, into OUT_DIR; `--again` reuses what is there), then grows it here
// from the very triangles and stamps the add-on read, and compares:
//
// - the parameters after the detail budget, exactly;
// - the deterministic steps (the welded surface, both refinements, the mask,
//   the outline noise, the hull, the growth and rim distances, the
//   candidates, the underlay, the shadow decal) to the last bit or float error;
// - the draws (CPython's Mersenne Twister and numpy's PCG64, ported): the
//   candidates' order after the three shuffles, and the leaves themselves,
//   card for card;
// - and the leaves statistically, which is what counts if a knife-edge
//   float sends the draws another way: counts, bounds, covered area, colour
//   histogram, and every leaf on the rock facing out of it.
//
// It also times the TypeScript growth (and reports the add-on's).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { frameMatrix, grow, prepareHost, settingsReader } from "../../src/foliage/grow";
import { growIvy, type IvyProbe } from "../../src/foliage/ivy";
import { Surface, TriangleTree } from "../../src/foliage/surface";
import type { IvyContext, WorldStamp } from "../../src/foliage/types";
import { Affine, M3, V } from "../../src/foliage/vec";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const VALUED = ["--detail", "--z", "--turn"];
const [source, outArg] = args.filter((a, i) => !a.startsWith("--") && !VALUED.includes(args[i - 1] ?? ""));
if (!source || !outArg) throw new Error("usage: bun scripts/foliage-parity/ivy.ts <decoration hash | request.json> OUT_DIR [--detail CLUMPS] [--z METRES] [--turn DEGREES] [--again]");
const out = resolve(outArg);
mkdirSync(out, { recursive: true });

// The request, as decoration-build.ts was given it.
type Request = { host: string; seed?: number; settings?: Record<string, unknown>; frame?: { m: number[]; z: number }; lens?: number; stamps: { p: number[]; n: number[]; r: number; s: number }[] };
const request = (
  existsSync(source) ? JSON.parse(readFileSync(source, "utf8")) : JSON.parse(readFileSync(join(ROOT, "public", "generated", source, "meta.json"), "utf8")).request
) as Request;
const detail = flag("--detail");
if (detail) request.settings = { ...(request.settings ?? {}), detail };
const z = flag("--z");
if (z !== undefined) request.frame = { m: request.frame?.m ?? [1, 0, 0, 0, 1, 0, 0, 0, 1], z: Number(z) };
// A turn of the rock about the level's vertical, degrees.
const turn = flag("--turn");
if (turn !== undefined) {
  const a = (Number(turn) * Math.PI) / 180;
  request.frame = { m: [Math.cos(a), 0, Math.sin(a), 0, 1, 0, -Math.sin(a), 0, Math.cos(a)], z: request.frame?.z ?? 0 };
}

if (!args.includes("--again") || !existsSync(join(out, "meta.json"))) {
  writeFileSync(join(out, "request.json"), JSON.stringify(request));
  const rock = join(ROOT, "public", "generated", request.host, "rock.blend");
  const run = spawnSync("blender", ["-b", rock, "--factory-startup", "--python-exit-code", "1", "--python", join(HERE, "ivy.py"), "--", join(out, "request.json"), out], { encoding: "utf8" });
  const line = (run.stdout + run.stderr).split("\n").find((l) => l.startsWith("IVY_PARITY"));
  if (run.status !== 0 || !line) {
    console.error((run.stdout + run.stderr).split("\n").slice(-30).join("\n"));
    throw new Error("the Blender half failed");
  }
  console.log(`blender: ${line}`);
}

interface Meta {
  matrix: number[][];
  shells: number;
  params: Record<string, unknown>;
  slope: number;
  stats: { leaves: number; triangles: number; shadow_triangles: number };
  info: { area?: number; samples?: number };
  ms: number[];
  arrays: Record<string, { file: string; shape: number[] }>;
}
const meta = JSON.parse(readFileSync(join(out, "meta.json"), "utf8")) as Meta;
const has = (name: string): boolean => name in meta.arrays;
const arr = (name: string): Float64Array => {
  const a = meta.arrays[name]!;
  const b = readFileSync(join(out, a.file));
  if (a.file.endsWith(".i32")) return Float64Array.from(new Int32Array(b.buffer, b.byteOffset, b.byteLength / 4));
  return new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};

// The host as the add-on had it: its welded world triangles, the rock's frame
// - Blender's matrix_world, whose float32 entries differ from grow.ts's
// float64 `frameMatrix` by a rounding (`--frame64` takes grow.ts's, to see
// what that rounding alone does to a turned rock).
const M = meta.matrix;
const world = args.includes("--frame64") ? frameMatrix(request.frame as never) : new Affine(new M3([M[0]![0]!, M[0]![1]!, M[0]![2]!, M[1]![0]!, M[1]![1]!, M[1]![2]!, M[2]![0]!, M[2]![1]!, M[2]![2]!]), new V(M[0]![3]!, M[1]![3]!, M[2]![3]!));
const co = arr("surface.co");
const tri = Uint32Array.from(arr("surface.tri"));
const host = { surface: new Surface(new TriangleTree(co, tri)), world };
// The stamps as the add-on stored them (float32, in the rock's frame), into
// the world as grow.ts hands them over.
const sp = arr("stamps.local.p");
const sn = arr("stamps.local.n");
const sr = arr("stamps.r");
const ss = arr("stamps.s");
const stamps: WorldStamp[] = Array.from(sr, (r, i) => ({ p: world.apply(V.of(sp, i * 3)), n: world.applyDir(V.of(sn, i * 3)), r, s: ss[i]! }));
const ctx: IvyContext = { host, stamps, values: settingsReader("ivy", request.settings as never), seed: request.seed ?? 0, slope: meta.slope };

const probe: IvyProbe = {};
const t0 = performance.now();
const grown = growIvy(ctx, probe);
const first = performance.now() - t0;
const runs: number[] = [];
for (let k = 0; k < 5; k++) {
  const t = performance.now();
  growIvy(ctx);
  runs.push(performance.now() - t);
}
runs.sort((a, b) => a - b);

// ----------------------------------------------------------------------------

let failures = 0;
const report = (what: string, ok: boolean, detail: string): void => {
  if (!ok) failures++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${what.padEnd(28)} ${detail}`);
};
const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!));
  return m;
};
// On a turned rock the add-on carried the stamps into the world with numpy's
// BLAS matrix product (which may fuse a multiply-add) and LU inverse: the
// paint there agrees to float error, not to the bit.
const turned = request.frame !== undefined && request.frame.m.some((x, k) => x !== (k % 4 === 0 ? 1 : 0));
const FLOAT = turned ? 1e-6 : 0;
const same = (what: string, mine: ArrayLike<number> | undefined, name: string, exact = 0): void => {
  const tol = exact > 0 ? Math.max(exact, FLOAT) : 0;
  if (!has(name)) {
    report(what, mine === undefined || mine.length === 0, `the add-on made none; here ${mine?.length ?? 0}`);
    return;
  }
  const theirs = arr(name);
  if (!mine || mine.length !== theirs.length) {
    report(what, false, `length ${mine?.length ?? "none"} here, ${theirs.length} in Blender`);
    return;
  }
  const d = maxDiff(mine, theirs);
  report(what, d <= tol, `${theirs.length.toLocaleString()} values, max |diff| ${d.toExponential(2)}${d === 0 ? " (bit for bit)" : ""}`);
};

console.log(`\nparameters (after the detail budget), texel ${probe.texel!.toExponential(3)}`);
const p = probe.params as unknown as Record<string, unknown>;
const off = Object.keys(meta.params).filter((k) => JSON.stringify(p[k]) !== JSON.stringify(meta.params[k]));
report("params", off.length === 0, off.length ? off.map((k) => `${k}: ${JSON.stringify(p[k])} vs ${JSON.stringify(meta.params[k])}`).join("; ") : `${Object.keys(meta.params).length} equal (${meta.params["detail"]}, atlas ${meta.params["atlas_size"]})`);
report("shells", probe.shells === meta.shells, `${probe.shells} here, ${meta.shells} in Blender`);

console.log("\ndeterministic steps");
same("welded surface points", probe.surface?.v, "surface.co");
same("welded surface triangles", probe.surface?.t, "surface.tri");
same("first refine (points)", probe.first?.v, "first.v");
same("refined points", probe.refined?.v, "refined.v");
same("refined triangles", probe.refined?.t, "refined.t");
same("mask", probe.mask, "mask", 1e-12);
same("outline noise (fbm)", probe.fbm, "fbm");
same("hull normals", probe.hull, "hull", 1e-12);
same("sorted triangles", probe.sortedT, "sorted.t");
same("paint field f", probe.f, "f", 1e-12);
same("growth distance", probe.growth, "growth.raw", 1e-12);
same("rim distance", probe.rim, "rim.raw", 1e-12);
same("underlay points", probe.underlay?.v, "underlay.v", 1e-12);
same("underlay triangles", probe.underlay?.t, "underlay.t");
same("underlay normals", probe.underlay?.n, "underlay.n", 1e-12);
same("underlay colours", probe.underlay?.c, "underlay.c", 1e-12);
// The decal, carried into the world as the add-on's result is in the frame.
const toWorld = (a: Float64Array, dir = false): Float64Array => {
  const o = new Float64Array(a.length);
  for (let i = 0; i < a.length; i += 3) o.set((dir ? world.applyDir(V.of(a, i)) : world.apply(V.of(a, i))).toArray(), i);
  return o;
};
const shadowWorld = has("shadow.v") ? toWorld(arr("shadow.v")) : undefined;
if (shadowWorld) {
  const mine = probe.shadow?.v;
  const d = mine && mine.length === shadowWorld.length ? maxDiff(mine, shadowWorld) : Infinity;
  report("shadow points", d <= Math.max(1e-9, FLOAT), `${shadowWorld.length / 3} points, max |diff| ${d.toExponential(2)}`);
}
same("shadow triangles", probe.shadow?.t, "shadow.t");
same("shadow colours (RGBA)", probe.shadow?.c, "shadow.c", 1e-12);

console.log("\nthe candidates and the draws");
const fl = probe.field;
same("candidates", fl?.P, "field.P", 1e-12);
same("candidate tones", fl?.tones, "field.tones", 1e-12);
same("growth T", fl?.T, "field.T", 1e-9);
same("shuffled order (3 sheets)", fl?.idx, "field.idx");
report("painted area", Math.abs((fl?.area ?? 0) - (meta.info.area ?? 0)) < 1e-12, `${fl?.area} here, ${meta.info.area} in Blender`);

console.log("\nthe ivy");
const ivy = grown.parts.find((x) => x.name === "ivy");
const rv = toWorld(arr("result.v"));
const rt = arr("result.t");
const rc = arr("result.c");
const ruv = arr("result.uv");
const rn = toWorld(arr("result.n"), true);
report("leaves", grown.stats["leaves"] === meta.stats.leaves, `${grown.stats["leaves"]} here, ${meta.stats.leaves} in Blender (${(((grown.stats["leaves"]! - meta.stats.leaves) / meta.stats.leaves) * 100).toFixed(2)}%)`);
report("triangles", grown.stats["triangles"] === meta.stats.triangles, `${grown.stats["triangles"]} here, ${meta.stats.triangles} in Blender`);
if (ivy) {
  const a = ivy.arrays;
  const sync = a.position.length === rv.length && a.index.length === rt.length;
  if (sync) {
    report("positions, card for card", maxDiff(a.position, rv) <= Math.max(1e-9, FLOAT), `max |diff| ${maxDiff(a.position, rv).toExponential(2)}`);
    report("triangles, card for card", maxDiff(a.index, rt) === 0, "");
    const rgb = new Float64Array((rc.length / 4) * 3);
    for (let i = 0; i < rc.length / 4; i++) rgb.set(rc.subarray(i * 4, i * 4 + 3), i * 3);
    report("colours, card for card", maxDiff(a.color, rgb) <= Math.max(1e-9, FLOAT), `max |diff| ${maxDiff(a.color, rgb).toExponential(2)}`);
    // The add-on's UVs are per corner; ours per point.
    let duv = 0;
    for (let tIdx = 0; tIdx < rt.length / 3; tIdx++)
      for (let c = 0; c < 3; c++) {
        const vtx = rt[tIdx * 3 + c]!;
        duv = Math.max(duv, Math.abs(a.uv[vtx * 2]! - ruv[(tIdx * 3 + c) * 2]!), Math.abs(a.uv[vtx * 2 + 1]! - ruv[(tIdx * 3 + c) * 2 + 1]!));
      }
    report("UVs, card for card", duv < 1e-12, `max |diff| ${duv.toExponential(2)}`);
    report("normals, card for card", maxDiff(a.normal, rn) <= Math.max(1e-9, FLOAT), `max |diff| ${maxDiff(a.normal, rn).toExponential(2)}`);
  } else {
    console.log("  the draws went their own way: statistics only");
  }
  // Statistics, either way.
  const stats = (pos: ArrayLike<number>, col: ArrayLike<number>, stride: number) => {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    const hist = new Array(8).fill(0);
    const n = pos.length / 3;
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k]!, pos[i * 3 + k]!);
        hi[k] = Math.max(hi[k]!, pos[i * 3 + k]!);
      }
      const g = col[i * stride + 1]!;
      hist[Math.min(7, Math.floor(g / 0.05))]++;
    }
    return { lo, hi, hist: hist.map((h) => +((h / n) * 100).toFixed(1)) };
  };
  const mine = stats(a.position, a.color, 3);
  const theirs = stats(rv, rc, 4);
  console.log(`  bounds here    ${mine.lo.map((x) => x.toFixed(3))} .. ${mine.hi.map((x) => x.toFixed(3))}`);
  console.log(`  bounds Blender ${theirs.lo.map((x) => x.toFixed(3))} .. ${theirs.hi.map((x) => x.toFixed(3))}`);
  console.log(`  green histogram (% of points per 0.05) here    ${mine.hist.join(" ")}`);
  console.log(`  green histogram (% of points per 0.05) Blender ${theirs.hist.join(" ")}`);
  // Every card on the rock, facing out of it: its centre within reach of the
  // surface and on its outside, its hull normal along the rock's.
  // The add-on's cards are measured the same way: a clump half a metre
  // across can have its centre inside a bend of the rock there as well.
  const surface = ctx.host.surface;
  const onRock = (pos: ArrayLike<number>, nrm: ArrayLike<number>, quads: number) => {
    let off = 0;
    let inside = 0;
    let against = 0;
    let worst = 0;
    for (let q = 0; q < quads; q++) {
      const c = V.of(pos, q * 12).add(V.of(pos, q * 12 + 6)).mul(0.5);
      const hit = surface.nearest(c);
      if (!hit) continue;
      worst = Math.max(worst, hit.distance);
      if (hit.distance > 0.25) off++;
      if (hit.signed < -0.005) inside++;
      if (V.of(nrm, q * 12).dot(hit.normal) < 0) against++;
    }
    return { off, inside, against, worst };
  };
  const quads = grown.stats["leaves"]!;
  const m = onRock(a.position, a.normal, quads);
  const b = onRock(rv, rn, meta.stats.leaves);
  const fine = m.off <= b.off && m.inside <= b.inside + quads * 0.02 && m.against <= b.against + quads * 0.02;
  report("cards on the rock", fine, `${quads} cards: farthest centre ${m.worst.toFixed(3)} m off the rock, ${m.inside} inside it, ${m.against} facing into it (Blender's: ${b.worst.toFixed(3)} m, ${b.inside}, ${b.against})`);
}

// End to end, as the game grows it: grow.ts from the rock as drawn (its own
// frame, float32, not welded, three's axes) and the request's strokes, landed
// and framed by grow.ts. Square on the plane this is the add-on's ivy card for
// card; on a turned rock grow.ts's float64 frame and numpy's BLAS carry the
// rock into the world a rounding apart, the draws go their own way, and it is
// the same kind of ivy (leaf count within 3%).
if (has("rock.local.co")) {
  console.log("\nend to end through grow.ts");
  const lco = arr("rock.local.co");
  const position = new Float32Array(lco.length);
  for (let i = 0; i < lco.length; i += 3) position.set([lco[i]!, lco[i + 2]!, -lco[i + 1]!], i);
  const rock = prepareHost({ position, index: Uint32Array.from(arr("rock.local.tri")) }, request.frame as never);
  const r = grow(rock, { kind: "ivy", seed: request.seed ?? 0, settings: request.settings as never, stamps: request.stamps as never, frame: request.frame as never, lens: request.lens });
  const leaves = r.stats["leaves"]!;
  const close = Math.abs(leaves - meta.stats.leaves) <= meta.stats.leaves * 0.03;
  const exact = leaves === meta.stats.leaves && r.stats["triangles"] === meta.stats.triangles;
  report("leaves and triangles", turned ? close : exact, `${leaves} leaves, ${r.stats["triangles"]} triangles here; ${meta.stats.leaves}, ${meta.stats.triangles} in Blender (${r.ms.toFixed(0)} ms)`);
}

console.log(`\ntime: TypeScript ${first.toFixed(0)} ms cold, ${runs[2]!.toFixed(0)} ms median of 5 warm (${runs.map((r) => r.toFixed(0)).join(", ")}); the add-on ${meta.ms.map((m) => m.toFixed(0)).join(" / ")} ms`);
if (grown.warning) console.log(`warning: ${grown.warning}`);
console.log(failures ? `\n${failures} FAILED` : "\nall ok");
process.exit(failures ? 1 : 0);
