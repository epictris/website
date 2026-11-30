// The bun half of the glow flora parity check (see glow.py beside it, which
// plants the add-on's glow patches and writes them into OUT_DIR): grows the
// same patches with src/foliage/glow.ts from the same triangles, plant
// matrices and settings, and reports the counts, the stats and the largest
// differences, case by case. On demand, not part of the suite:
//
//     bun scripts/foliage-parity/glow.ts OUT_DIR [--runs N]

import { readFileSync } from "node:fs";
import { join } from "node:path";
import schemaJson from "../../src/level/decorationSchema.json";
import { growGlow } from "../../src/foliage/glow";
import { DEFAULT_SLOPE } from "../../src/foliage/lod";
import { Surface, TriangleTree } from "../../src/foliage/surface";
import { GrowthError, type PlantContext, type PlantOutput, type Values } from "../../src/foliage/types";
import { Affine, M3, V } from "../../src/foliage/vec";

interface Case {
  name: string;
  surface: string;
  seed: number;
  settings: Record<string, unknown>;
  matrix?: number[];
  error?: string;
  vertices?: number;
  triangles?: number;
  parts?: number;
  remaining?: number;
  dropped?: number;
  ms?: number;
}

const dir = process.argv[2];
if (!dir) throw new Error("usage: bun scripts/foliage-parity/glow.ts OUT_DIR [--runs N]");
const runsAt = process.argv.indexOf("--runs");
const runs = runsAt > 0 ? Number(process.argv[runsAt + 1]) : 3;
const f64 = (name: string): Float64Array => {
  const b = readFileSync(join(dir, name));
  return new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const i32 = (name: string): Int32Array => {
  const b = readFileSync(join(dir, name));
  return new Int32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};

const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { cases: Case[] };
const SCHEMA = schemaJson as unknown as { fields: Record<string, Record<string, { default: unknown }>> };
const fields = SCHEMA.fields.foliage;

function valuesOf(settings: Record<string, unknown>): Values {
  return (key) => {
    if (key in settings) return settings[key] as ReturnType<Values>;
    if (key in fields) return fields[key].default as ReturnType<Values>;
    if (key === "glow_edits") return "";
    throw new Error(`no setting ${key}`);
  };
}

const surfaces = new Map<string, Surface>();
function surfaceOf(key: string): Surface {
  let s = surfaces.get(key);
  if (!s) {
    s = new Surface(new TriangleTree(f64(`surface-${key}.co.f64`), i32(`surface-${key}.tri.i32`)));
    surfaces.set(key, s);
  }
  return s;
}

// The largest absolute difference, and where.
function maxDiff(a: ArrayLike<number>, b: ArrayLike<number>): [number, number] {
  let worst = 0, at = -1;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > worst || Number.isNaN(d)) {
      worst = Number.isNaN(d) ? Infinity : d;
      at = i;
    }
  }
  return [worst, at];
}

const fmt = (x: number): string => (x === 0 ? "0" : x.toExponential(1));
let failed = 0;
for (const c of meta.cases) {
  const surface = surfaceOf(c.surface);
  const host = { surface, world: Affine.identity() };
  if (!c.matrix) {
    console.log(`${c.name}: skipped (${c.error})`);
    continue;
  }
  const m = c.matrix;
  const plant = new Affine(new M3([m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]]), new V(m[3], m[7], m[11]));
  const ctx: PlantContext = {
    host,
    root: plant.t,
    normal: new V(0, 0, 1),
    direction: new V(0, 1, 0),
    plant,
    values: valuesOf(c.settings),
    seed: c.seed,
    slope: DEFAULT_SLOPE,
  };
  let out: PlantOutput | null = null;
  let error = "";
  const times: number[] = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    try {
      out = growGlow(ctx);
    } catch (e) {
      if (!(e instanceof GrowthError)) throw e;
      error = e.message;
    }
    times.push(performance.now() - t0);
  }
  const ms = `ts ${times[0].toFixed(0)} ms cold, ${Math.min(...times).toFixed(0)} ms warm; py ${c.ms!.toFixed(0)} ms`;
  if (c.error || error || !out) {
    const same = (c.error ?? "") === error;
    if (!same) failed++;
    console.log(`${c.name}: ${same ? "same error" : "ERROR MISMATCH"} py "${c.error ?? ""}" ts "${error}" (${ms})`);
    continue;
  }
  const part = out.parts[0];
  const a = part.arrays;
  const n = a.position.length / 3;
  const stats = out.stats;
  const statsSame = stats.parts === c.parts && stats.remaining === c.remaining && stats.dropped === c.dropped;
  const countsSame = n === c.vertices && stats.triangles === c.triangles;
  let line = `${c.name}: ${n}/${c.vertices} vertices, ${stats.triangles}/${c.triangles} triangles, plants ${stats.parts}/${c.parts}, remaining ${stats.remaining}/${c.remaining}, dropped ${stats.dropped}/${c.dropped}`;
  if (!countsSame || !statsSame) {
    failed++;
    console.log(`${line}  MISMATCH (${ms})`);
    continue;
  }
  const index = i32(`${c.name}.index.i32`);
  const indexSame = index.every((v, i) => v === a.index[i]);
  const diffs: string[] = [];
  let worst = 0;
  const check = (label: string, ts: ArrayLike<number>, file: string): void => {
    const [d, at] = maxDiff(ts, f64(file));
    worst = Math.max(worst, label === "normal" ? 0 : d);
    diffs.push(`${label} ${fmt(d)}${d > 1e-5 ? `@${at}` : ""}`);
  };
  check("pos", a.position, `${c.name}.position.f64`);
  check("normal", a.normal, `${c.name}.normal.f64`);
  check("col", a.color, `${c.name}.color.f64`);
  for (const k of ["_glow", "_gill", "_sway", "_extra"]) check(k, part.attributes![k].array, `${c.name}.${k}.f64`);
  if (!indexSame || worst > 1e-5) failed++;
  line += `, index ${indexSame ? "same" : "DIFFERENT"}; max |d| ${diffs.join(", ")}${!indexSame || worst > 1e-5 ? "  MISMATCH" : ""} (${ms})`;
  if (out.warning) line += ` [${out.warning}]`;
  console.log(line);
}
console.log(failed ? `${failed} case(s) differ` : "all cases match");
process.exit(failed ? 1 : 0);
