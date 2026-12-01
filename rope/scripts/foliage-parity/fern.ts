// The bun half of the fern parity check (see fern.py beside it, which grows
// the add-on's ferns and writes them into OUT_DIR): grows the same ferns with
// src/foliage/fern.ts from the same triangles and inputs, and reports the
// counts and the largest differences, case by case. On demand, not part of
// the suite:
//
//     bun scripts/foliage-parity/fern.ts OUT_DIR
//
// The add-on computes in mathutils' float32 and the port in float64, so
// positions agree to a few micrometres, and a normal the builder derives from
// a hair-thin stem's faces to about 1e-3. A choice that falls within that
// noise of its threshold (a leaf pair's clearance, a detail budget's row) can
// go the other way: the case then parts from that vertex on, and is reported
// with the first vertex that differs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import schemaJson from "../../src/level/decorationSchema.json";
import { growFern } from "../../src/foliage/fern";
import { shadesPalette } from "../../src/foliage/library";
import { DEFAULT_SLOPE, placedTexel } from "../../src/foliage/lod";
import { Surface, TriangleTree } from "../../src/foliage/surface";
import { GrowthError, type PlantContext, type Values } from "../../src/foliage/types";
import { Affine, M3, V } from "../../src/foliage/vec";

interface Case {
  name: string;
  settings: Record<string, unknown>;
  seed: number;
  offset: number;
  root: number[];
  normal: number[];
  direction: number[];
  texel: number;
  error?: string;
  stats?: { fronds: number; leaves: number };
  vertices?: number;
  triangles?: number;
  ms?: number;
}

const dir = process.argv[2];
if (!dir) throw new Error("usage: bun scripts/foliage-parity/fern.ts OUT_DIR");
const f64 = (name: string): Float64Array => {
  const b = readFileSync(join(dir, name));
  return new Float64Array(b.buffer, b.byteOffset, b.byteLength / 8);
};
const i32 = (name: string): Int32Array => {
  const b = readFileSync(join(dir, name));
  return new Int32Array(b.buffer, b.byteOffset, b.byteLength / 4);
};

const co = f64("rock.co.f64");
const tri = Uint32Array.from(i32("rock.tri.i32"));
const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { cases: Case[] };
const defaults = (schemaJson as unknown as { fields: { foliage: Record<string, { default: unknown }> } }).fields.foliage;

function valuesOf(settings: Record<string, unknown>): Values {
  return (key: string) => {
    // The add-on picks its greens by a mask; the game takes them as a palette.
    if (key === "palette" && Array.isArray(settings["shades"])) return shadesPalette(settings["shades"] as boolean[]);
    // Brightness is the game's too: the add-on grows at 1.
    if (key === "brightness") return 1;
    if (key in settings) return settings[key] as ReturnType<Values>;
    if (key in defaults) return defaults[key]!.default as ReturnType<Values>;
    throw new Error(`no setting ${key}`);
  };
}

function maxDelta(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!));
  return m;
}

let failed = false;
for (const [i, c] of meta.cases.entries()) {
  // The rock as the Blender side stood it, its points rounded to float32 as there.
  const shifted = new Float64Array(co.length);
  for (let k = 0; k < co.length; k++) shifted[k] = Math.fround(co[k]! + (k % 3 === 1 ? c.offset : 0));
  const surface = new Surface(new TriangleTree(shifted, tri));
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
  const reach = Number(ctx.values("fern_length")) * (1 + Number(ctx.values("length_var"))) * 1.3 + 0.1;
  const texel = placedTexel(root.y - reach, DEFAULT_SLOPE);
  let out;
  try {
    out = growFern(ctx);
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
    growFern(ctx);
    times.push(performance.now() - t0);
  }
  const a = out.parts[0]!.arrays;
  const pos = f64(`case${i}.pos`);
  const nrm = f64(`case${i}.nrm`);
  const uv = f64(`case${i}.uv`);
  const col = f64(`case${i}.col`);
  const ptri = i32(`case${i}.tri`);
  const nv = a.position.length / 3;
  const nt = a.index.length / 3;
  const countsMatch = nv === pos.length / 3 && nt === ptri.length / 3 && out.stats.fronds === c.stats!.fronds && out.stats.leaves === c.stats!.leaves;
  let triSame = countsMatch;
  if (countsMatch) for (let k = 0; k < ptri.length; k++) if (ptri[k] !== a.index[k]) triSame = false;
  const d = countsMatch
    ? {
        pos: maxDelta(a.position, pos),
        nrm: maxDelta(a.normal, nrm),
        uv: maxDelta(a.uv, uv),
        col: maxDelta(a.color, col),
      }
    : null;
  const ok = countsMatch && triSame && d !== null && d.pos < 1e-4 && d.nrm < 5e-3 && d.uv < 1e-6 && d.col < 1e-6;
  failed ||= !ok;
  if (!ok && countsMatch) {
    // Where it first parts: the first vertex off by more than float noise.
    for (let v = 0; v < nv; v++) {
      const dp = maxDelta(a.position.subarray(v * 3, v * 3 + 3), pos.subarray(v * 3, v * 3 + 3));
      const dn = maxDelta(a.normal.subarray(v * 3, v * 3 + 3), nrm.subarray(v * 3, v * 3 + 3));
      if (dp > 1e-4 || dn > 5e-3) {
        console.log(`  first off at vertex ${v} of ${nv}: ts ${[...a.position.subarray(v * 3, v * 3 + 3)]} py ${[...pos.subarray(v * 3, v * 3 + 3)]}`);
        break;
      }
    }
  }
  console.log(
    `${c.name.padEnd(14)} ${ok ? "ok     " : "DIFFERS"} fronds ${out.stats.fronds}/${c.stats!.fronds} leaves ${out.stats.leaves}/${c.stats!.leaves}` +
      ` verts ${nv}/${pos.length / 3} tris ${nt}/${ptri.length / 3} tri-index ${triSame ? "same" : "differ"} texel ${texel.toExponential(3)}/${c.texel.toExponential(3)}` +
      (d ? ` max d pos ${d.pos.toExponential(1)} nrm ${d.nrm.toExponential(1)} uv ${d.uv.toExponential(1)} col ${d.col.toExponential(1)}` : "") +
      ` ts ${Math.min(...times).toFixed(1)} ms, py ${c.ms!.toFixed(1)} ms`,
  );
}
process.exit(failed ? 1 : 0);
