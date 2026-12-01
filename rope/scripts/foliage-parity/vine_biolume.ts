// The bun half of the hanging vine and biolume parity check (see
// vine_biolume.py beside it, which grows the add-on's vines, mushrooms and
// orbs and writes them into OUT_DIR): grows the same plants with
// src/foliage/vine.ts and src/foliage/biolume.ts from the same triangles and
// inputs, and reports the counts, the largest differences and the material's
// images, case by case. On demand, not part of the suite:
//
//     bun scripts/foliage-parity/vine_biolume.ts OUT_DIR

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { growBiolume } from "../../src/foliage/biolume";
import { shadesPalette } from "../../src/foliage/library";
import { DEFAULT_SLOPE } from "../../src/foliage/lod";
import { Surface, TriangleTree } from "../../src/foliage/surface";
import { GrowthError, type GrownImage, type PlantContext, type PlantOutput, type Values } from "../../src/foliage/types";
import { Affine, M3, V } from "../../src/foliage/vec";
import { growVine } from "../../src/foliage/vine";

interface Case {
  name: string;
  kind: "VINE" | "MUSHROOM" | "ORBS";
  settings: Record<string, unknown>;
  seed: number;
  offset: number;
  root: number[];
  normal: number[];
  direction: number[];
  texel: number;
  error?: string;
  stats?: { leaves: number; parts?: number };
  material?: { name: string; images: Record<string, [number, number]> };
  vertices?: number;
  triangles?: number;
  ms?: number;
}

const dir = process.argv[2];
if (!dir) throw new Error("usage: bun scripts/foliage-parity/vine_biolume.ts OUT_DIR");
const bytes = (name: string): Buffer => readFileSync(join(dir, name));
const f64 = (name: string): Float64Array => {
  const b = bytes(name);
  return new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const i32 = (name: string): Int32Array => {
  const b = bytes(name);
  return new Int32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};

const co = f64("rock.co.f64");
const tri = Uint32Array.from(i32("rock.tri.i32"));
const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { cases: Case[] };

// The Python dumped every setting it read, so nothing falls back here.
function valuesOf(settings: Record<string, unknown>): Values {
  return (key: string) => {
    // The add-on picks its greens by a mask; the game takes them as a palette.
    if (key === "palette" && Array.isArray(settings["shades"])) return shadesPalette(settings["shades"] as boolean[]);
    // Brightness is the game's too: the add-on grows at 1.
    if (key === "brightness") return 1;
    if (key in settings) return settings[key] as ReturnType<Values>;
    throw new Error(`no setting ${key}`);
  };
}

function maxDelta(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!));
  return m;
}

// The median and largest angle between unit normals, in degrees.
function angles(a: ArrayLike<number>, b: ArrayLike<number>): { median: number; max: number } {
  const all: number[] = [];
  for (let i = 0; i < a.length; i += 3) {
    const d = a[i]! * b[i]! + a[i + 1]! * b[i + 1]! + a[i + 2]! * b[i + 2]!;
    all.push((Math.acos(Math.min(1, Math.max(-1, d))) * 180) / Math.PI);
  }
  all.sort((x, y) => x - y);
  return { median: all[all.length >> 1] ?? 0, max: all[all.length - 1] ?? 0 };
}

// Normals agree within a degree, but for an orb's bulb: biolume.py `bulb`
// takes its normals by finite differences 1e-4 apart in mathutils' float32,
// a few metres from the origin, so where the bulb narrows (the neck, the
// bottom) the Python's own normals are off by degrees. Emulating float32 in
// the TS brings the median to 0, so the TS's are the formula's normals and
// the Python's the noise: an orb is held to its median.
function normalsAgree(c: Case, n: { median: number; max: number }): boolean {
  return c.kind === "ORBS" ? n.median < 2 && n.max < 15 : n.max < 1;
}

function imageDelta(img: GrownImage | undefined, file: string, size: [number, number] | undefined): string {
  if (!img && !size) return "";
  if (!img || !size) return ` ${file}: ${img ? "ts only" : "python only"}`;
  if (img.width !== size[0] || img.height !== size[1]) return ` ${file}: size ${img.width}x${img.height}/${size[0]}x${size[1]}`;
  const py = bytes(file);
  let off = 0;
  let worst = 0;
  for (let k = 0; k < py.length; k++) {
    const d = Math.abs(py[k]! - img.data[k]!);
    if (d) off++;
    worst = Math.max(worst, d);
  }
  return ` ${file.replace(/^case\d+\./, "").replace(/\.u8$/, "")} ${img.width}x${img.height} bytes off ${off}/${py.length} (max ${worst})`;
}

const surfaces = new Map<number, Surface>();
let failed = false;
for (const [i, c] of meta.cases.entries()) {
  let surface = surfaces.get(c.offset);
  if (!surface) {
    // The rock as the Blender side stood it, its points rounded to float32 as there.
    const shifted = new Float64Array(co.length);
    for (let k = 0; k < co.length; k++) shifted[k] = Math.fround(co[k]! + (k % 3 === 1 ? c.offset : 0));
    surface = new Surface(new TriangleTree(shifted, tri));
    surfaces.set(c.offset, surface);
  }
  const root = V.of(c.root);
  const ctx: PlantContext = {
    host: { surface, world: Affine.translation(new V(0, c.offset, 0)) },
    root,
    normal: V.of(c.normal),
    direction: V.of(c.direction),
    plant: new Affine(M3.identity(), root),
    values: valuesOf(c.settings),
    seed: c.seed,
    slope: DEFAULT_SLOPE,
  };
  const run = (): PlantOutput => (c.kind === "VINE" ? growVine(ctx) : growBiolume(ctx, c.kind));
  let out: PlantOutput;
  try {
    out = run();
  } catch (e) {
    if (!(e instanceof GrowthError)) throw e;
    const same = c.error === e.message;
    failed ||= !same;
    console.log(`${c.name.padEnd(14)} error ${same ? "matches" : "DIFFERS"}: ${e.message}${same ? "" : ` (python: ${c.error ?? "grew"})`}`);
    continue;
  }
  if (c.error !== undefined) {
    failed = true;
    console.log(`${c.name.padEnd(14)} DIFFERS: python raised "${c.error}", ts grew`);
    continue;
  }
  // Timing: the best of a few runs after the first.
  const times: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    run();
    times.push(performance.now() - t0);
  }
  const free = compare(c, i, out);
  // A nearest point on an edge or a corner is a tie between the faces that
  // meet there, and two faces a hair apart are one in float32; Blender's BVH
  // and this one break such ties their own ways, and the face decides
  // biolume.py's attachment normal and the sign of Surface.nearest's
  // `signed`. A case that parts grows again with Blender's answer at every
  // tie, and then the rest must match. (Pinned, the ties' float32 points
  // stand in too, so a case that matched free can drift a little more.)
  const pinning: { ties: number; lost: number; at?: string } = { ties: 0, lost: -1 };
  const pinned = free.ok ? null : compare(c, i, withPicks(surface, f64(`case${i}.picks`), run, pinning));
  const ok = free.ok || pinned!.ok;
  failed ||= !ok;
  console.log(
    `${c.name.padEnd(14)} ${free.ok ? "ok     " : "PARTS  "} ${free.line} ts ${Math.min(...times).toFixed(1)} ms, py ${c.ms!.toFixed(1)} ms` +
      (pinned
        ? `\n${"".padEnd(14)} ${pinned.ok ? "ok     " : "DIFFERS"} ${pinned.line} (with Blender's answer at ${pinning.ties} ties${pinning.lost >= 0 ? `, lost at query ${pinning.lost}: ${pinning.at}` : ""})`
        : ""),
  );
  if (!ok) console.log((pinned ?? free).where ?? "");
}

// `run` with every tie broken as Blender's BVH broke it: each query the
// grower makes of the rock's tree is matched, in order, with the Python's
// (`picks`: the point asked about, the nearest point, the face's normal, the
// distance), and where both found the nearest at the same distance (to
// float32) but not the same point or face, Blender's answer stands in. The
// two may ask a few queries more or fewer on the way (Surface.project stops
// at `clearance - 1e-7`, which float32 noise can miss by a step), so a query
// is looked for a little way ahead; a run of queries the Python never asked
// ends the pinning (`lost`).
function withPicks(surface: Surface, picks: Float64Array, run: () => PlantOutput, pinning: { ties: number; lost: number; at?: string }): PlantOutput {
  const LOOKAHEAD = 16;
  const W = 10;
  const tree = surface.tree;
  const own = tree.nearest.bind(tree);
  let k = 0;
  let misses = 0;
  const near = (j: number, p: V): boolean => Math.abs(picks[j * W]! - p.x) + Math.abs(picks[j * W + 1]! - p.y) + Math.abs(picks[j * W + 2]! - p.z) < 1e-4;
  tree.nearest = (p, maxDist) => {
    const hit = own(p, maxDist);
    if (pinning.lost >= 0) return hit;
    let j = k;
    while (j < k + LOOKAHEAD && j * W < picks.length && !near(j, p)) j++;
    if (j * W >= picks.length || j >= k + LOOKAHEAD) {
      if (++misses > LOOKAHEAD) {
        pinning.lost = k;
        pinning.at = `ts asked ${[p.x, p.y, p.z].map((x) => x.toFixed(6))}, python ${k * W < picks.length ? [...picks.subarray(k * W, k * W + 3)].map((x) => x.toFixed(6)) : "nothing"}`;
      }
      return hit;
    }
    misses = 0;
    const at = j * W;
    k = j + 1;
    const dist = picks[at + 9]!;
    if (!hit || dist < 0 || Math.abs(dist - hit.distance) > 2e-6) return hit;
    const point = new V(picks[at + 3]!, picks[at + 4]!, picks[at + 5]!);
    const faceNormal = new V(picks[at + 6]!, picks[at + 7]!, picks[at + 8]!);
    if (point.sub(hit.point).length < 1e-6 && faceNormal.sub(hit.faceNormal).length < 1e-5) return hit;
    pinning.ties++;
    return { ...hit, point, faceNormal };
  };
  try {
    return run();
  } finally {
    delete (tree as { nearest?: unknown }).nearest;
  }
}

function compare(c: Case, i: number, out: PlantOutput): { ok: boolean; line: string; where?: string } {
  const part = out.parts[0]!;
  const a = part.arrays;
  const pos = f64(`case${i}.pos`);
  const nrm = f64(`case${i}.nrm`);
  const uv = f64(`case${i}.uv`);
  const col = f64(`case${i}.col`);
  const ptri = i32(`case${i}.tri`);
  const nv = a.position.length / 3;
  const nt = a.index.length / 3;
  const statsMatch = out.stats["leaves"] === c.stats!.leaves && (c.stats!.parts === undefined || out.stats["parts"] === c.stats!.parts);
  const countsMatch = nv === pos.length / 3 && nt === ptri.length / 3 && statsMatch;
  let triSame = countsMatch;
  if (countsMatch) for (let k = 0; k < ptri.length; k++) if (ptri[k] !== a.index[k]) triSame = false;
  const d = countsMatch
    ? { pos: maxDelta(a.position, pos), nrm: angles(a.normal, nrm), uv: maxDelta(a.uv, uv), col: maxDelta(a.color, col) }
    : null;
  let images = "";
  let imagesOk = true;
  if (part.look.look === "biolume") {
    const look = part.look;
    const want = c.material!.images;
    images = imageDelta(look.emission, `case${i}.emission.u8`, want["emission"]) + imageDelta(look.paint, `case${i}.paint.u8`, want["paint"]);
    imagesOk = !/only|size|max [2-9]|max \d\d/.test(images);
  }
  // Positions to float32 noise, normals as `normalsAgree`, UVs and colours
  // to float noise, image bytes within one step.
  const ok = countsMatch && triSame && d !== null && d.pos < 1e-4 && normalsAgree(c, d.nrm) && d.uv < 1e-5 && d.col < 1e-5 && imagesOk;
  let where: string | undefined;
  if (!ok && countsMatch) {
    // Where it first parts: the first vertex off by more than float noise.
    for (let v = 0; v < nv; v++) {
      const dp = maxDelta(a.position.subarray(v * 3, v * 3 + 3), pos.subarray(v * 3, v * 3 + 3));
      if (dp > 1e-4) {
        where = `  first off at vertex ${v} of ${nv}: ts ${[...a.position.subarray(v * 3, v * 3 + 3)]} py ${[...pos.subarray(v * 3, v * 3 + 3)]}`;
        break;
      }
    }
  }
  const stats = Object.entries(out.stats)
    .filter(([k]) => k !== "triangles")
    .map(([k, v]) => `${k} ${v}/${(c.stats as Record<string, number>)[k]}`)
    .join(" ");
  const line =
    `${stats} verts ${nv}/${pos.length / 3} tris ${nt}/${ptri.length / 3} tri-index ${triSame ? "same" : "differ"} texel ${c.texel.toExponential(3)}` +
    (d ? ` max d pos ${d.pos.toExponential(1)} nrm ${d.nrm.max.toFixed(2)} deg (median ${d.nrm.median.toFixed(3)}) uv ${d.uv.toExponential(1)} col ${d.col.toExponential(1)}` : "") +
    images;
  return { ok, line, ...(where ? { where } : {}) };
}

process.exit(failed ? 1 : 0);
