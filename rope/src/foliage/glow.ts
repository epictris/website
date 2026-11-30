// Growing a glow flora patch (glowflora.ts) on its rock
// (tools/blender/foliage/glowgrow.py `grow`, with ops.py `_rebuild_glow`).
//
// The patch is grown in its own frame, the web generator's: y up, its camera
// on +z. That frame is the plant's, turned so the patch's up is the plant's
// +Z and its camera side the plant's -Y (the game's camera, Blender -y, as a
// glow plant is planted unturned). So the patch stands on world up however
// the rock slopes under its root.
//
// The ground under every point of the patch is the rock, found by a ray down
// the patch's up axis, memoised on a 1 cm grid (patch units) and read
// bilinearly. Where a ray finds no ground facing up within reach (over an
// edge, into a wall), or only ground past a ledge, there is none, and a plant
// standing there walks back toward the root.
//
// The part carries the attributes the game's glow flora shader reads
// (render3d/glowFlora.ts), as the glb the add-on exported carried them:
// `_glow` (emission, linear RGB), `_gill` (the radial direction round its
// lathe and the gill weight), `_sway` (wind phase, amplitude in the world's
// metres, height factor) and `_extra` (gill line count, pulse phase). None of
// them is a direction in space (the gill's x and y are the cosine and sine of
// the angle round its own cap or bulb), and Blender's glTF exporter writes a
// custom attribute as it is, with no change of axes; so they are handed on
// untouched, as grow.ts hands every attribute on.

import { FOCUS_BAND, HIGH_BLUR } from "./lod";
import type { PlantContext, PlantOutput } from "./types";
import { GrowthError } from "./types";
import { V } from "./vec";
import { build, generateWithOverrides, Ground, type Item, PATCH_FIELDS, setGround, shapeOf } from "./glowflora";

const GRID = 0.01; // the ground's memo grid, patch units
const ABOVE = 0.6; // a ground ray starts this far above the root (patch units)...
const BELOW = 1.5; // ...and finds ground at most this far below it
const UPWARD = 0.2; // the least a ground face must face the patch's up
const MAX_RISE = Math.tan((70.0 * Math.PI) / 180); // steeper than this between grid nodes is a ledge's edge

const f32 = Math.fround;

// Python's round(): halves to even.
function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

// A 4x4 world matrix as mathutils holds it: single precision, rows first.
// `apply` is mathutils' Matrix @ Vector (float products summed in double,
// stored as float), so the ground's heights are the floats the add-on read.
class F32Matrix {
  readonly m: Float32Array;
  constructor(rows: readonly number[]) {
    this.m = Float32Array.from(rows);
  }
  apply(x0: number, y0: number, z0: number): [number, number, number] {
    const m = this.m;
    const x = f32(x0), y = f32(y0), z = f32(z0);
    const out: [number, number, number] = [0, 0, 0];
    for (let r = 0; r < 3; r++) {
      const o = r * 4;
      out[r] = f32(f32(m[o] * x) + f32(m[o + 1] * y) + f32(m[o + 2] * z) + m[o + 3]);
    }
    return out;
  }
  dir(x0: number, y0: number, z0: number): [number, number, number] {
    const m = this.m;
    const x = f32(x0), y = f32(y0), z = f32(z0);
    const out: [number, number, number] = [0, 0, 0];
    for (let r = 0; r < 3; r++) {
      const o = r * 4;
      out[r] = f32(f32(m[o] * x) + f32(m[o + 1] * y) + f32(m[o + 2] * z));
    }
    return out;
  }
}

// The plant's world matrix (rows first, 4x4 less its last row) and its inverse.
function matrixRows(ctx: PlantContext): { rows: number[]; inverse: number[] } {
  const r = ctx.plant.r.m, t = ctx.plant.t;
  const rows = [r[0], r[1], r[2], t.x, r[3], r[4], r[5], t.y, r[6], r[7], r[8], t.z];
  const inv = ctx.plant.inverted();
  const ri = inv.r.m, ti = inv.t;
  return { rows, inverse: [ri[0], ri[1], ri[2], ti.x, ri[3], ri[4], ri[5], ti.y, ri[6], ri[7], ri[8], ti.z] };
}

// Values on the ground's grid nodes: a height, null for none (no ground
// there), undefined when not known yet. A patch asks about a few thousand
// nodes some million times, so a node's key is a small integer (a fast map
// key) within 163 m of the root, which every patch is; past that, a distinct
// larger one.
class NodeMap {
  private readonly map = new Map<number, number | null>();
  private static key(i: number, k: number): number {
    if (i > -16384 && i < 16384 && k > -16384 && k < 16384) return (i + 16384) * 32768 + (k + 16384);
    return 2 ** 31 + (i + 2 ** 25) * 2 ** 26 + (k + 2 ** 25);
  }
  get size(): number {
    return this.map.size;
  }
  get(i: number, k: number): number | null | undefined {
    return this.map.get(NodeMap.key(i, k));
  }
  set(i: number, k: number, y: number | null): void {
    this.map.set(NodeMap.key(i, k), y);
  }
}

// The rock as the patch's ground: a height under (x, z), or null.
export class HostGround {
  private readonly connected = new NodeMap();
  readonly memo = new NodeMap();
  private readonly m: F32Matrix;
  private readonly inv: F32Matrix;
  private readonly down: V;
  private readonly up: V;
  readonly scale: number;

  constructor(
    private readonly ctx: PlantContext,
  ) {
    const { rows, inverse } = matrixRows(ctx);
    this.m = new F32Matrix(rows);
    this.inv = new F32Matrix(inverse);
    const d = this.m.dir(0, 0, -1);
    const l = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    this.down = new V(f32(d[0] / l), f32(d[1] / l), f32(d[2] / l));
    this.up = this.down.neg();
    const s = this.m.dir(0, 0, 1);
    this.scale = f32(Math.sqrt(s[0] * s[0] + s[1] * s[1] + s[2] * s[2]));
  }

  // The rock's height under a grid node, by a ray down the patch's up axis.
  node(i: number, k: number): number | null {
    const seen = this.memo.get(i, k);
    if (seen !== undefined) return seen;
    const x = i * GRID, z = k * GRID;
    const o = this.m.apply(x, -z, ABOVE);
    const hit = this.ctx.host.surface.tree.rayCast(new V(o[0], o[1], o[2]), this.down, f32((ABOVE + BELOW) * this.scale));
    let y: number | null = null;
    if (hit && hit.faceNormal.dot(this.up) > UPWARD) y = this.inv.apply(f32(hit.point.x), f32(hit.point.y), f32(hit.point.z))[2];
    this.memo.set(i, k, y);
    return y;
  }

  // A node's height if it is the root's ground: reached from the root node
  // by grid steps toward it, none of them a drop or a climb steeper than
  // MAX_RISE. A ray past a ledge finds the terrace below; that is another
  // ground, and the patch does not spill down onto it.
  ground(i0: number, k0: number): number | null {
    const known = this.connected.get(i0, k0);
    if (known !== undefined) return known;
    let i = i0, k = k0;
    const chain: [number, number][] = [];
    while (this.connected.get(i, k) === undefined) {
      chain.push([i, k]);
      const n = Math.max(Math.abs(i), Math.abs(k));
      if (n === 0) break;
      i = pyRound((i * (n - 1)) / n);
      k = pyRound((k * (n - 1)) / n);
    }
    let below = this.connected.get(i, k) ?? null;
    for (let c = chain.length - 1; c >= 0; c--) {
      const [ki, kk] = chain[c];
      let y = this.node(ki, kk);
      if (ki !== 0 || kk !== 0) {
        if (below === null || y === null) {
          y = null;
        } else {
          const step = GRID * Math.hypot(ki - i, kk - k);
          if (Math.abs(y - below) > MAX_RISE * step) y = null;
        }
      }
      this.connected.set(ki, kk, y);
      below = y;
      i = ki;
      k = kk;
    }
    const last = chain.length ? chain[0] : [i, k];
    return this.connected.get(last[0], last[1])!;
  }

  at = (x: number, z: number): number | null => {
    const fi = x / GRID, fk = z / GRID;
    const i = Math.floor(fi), k = Math.floor(fk);
    const u = fi - i, v = fk - k;
    const a = this.ground(i, k), b = this.ground(i + 1, k), c = this.ground(i, k + 1), d = this.ground(i + 1, k + 1);
    if (a === null || b === null || c === null || d === null) return null;
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  };
}

// The patch's options from the decoration's settings by the add-on's
// property names (settings.py `glow_params`). The add-on held its float
// options as Blender float properties, single precision and clamped to
// their range, and grew from those; so are they read here.
function glowParams(ctx: PlantContext): Item {
  const kind = String(ctx.values("glow_kind")).toLowerCase();
  const fields = PATCH_FIELDS[kind];
  if (!fields) throw new GrowthError(`no glow patch kind "${kind}"`);
  const p: Item = { kind, seed: ctx.seed, palette: String(ctx.values("glow_palette")).toLowerCase() };
  for (const [key, , lo, hi, step] of fields) {
    const v = Math.min(hi, Math.max(lo, Number(ctx.values(`glow_${kind}_${key}`))));
    p[key] = step >= 1 ? Math.trunc(v) : f32(v);
  }
  return p;
}

// The pasted per-plant edits (glowgrow.py `edits_of`): a JSON object of item
// index to partial item, or none when it does not parse as one.
function editsOf(text: string): Record<string, Item> {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, Item> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^\s*[+-]?\d+\s*$/.test(k)) return {};
    if (v && typeof v === "object" && !Array.isArray(v)) out[String(parseInt(k, 10))] = v as Item;
  }
  return out;
}

// The largest singular value of a 3x3 (numpy's `svd(...).max()`): the root
// of the largest eigenvalue of MᵀM, by cyclic Jacobi (exact on a diagonal).
function maxSingular(r: readonly number[]): number {
  const a: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) a[i][j] += r[k * 3 + i] * r[k * 3 + j];
  for (let sweep = 0; sweep < 32; sweep++) {
    const off = a[0][1] * a[0][1] + a[0][2] * a[0][2] + a[1][2] * a[1][2];
    if (off < 1e-30) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]] as const) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k][p], akq = a[k][q];
        a[k][p] = c * akp - s * akq;
        a[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p][k], aqk = a[q][k];
        a[p][k] = c * apk - s * aqk;
        a[q][k] = s * apk + c * aqk;
      }
    }
  }
  return Math.sqrt(Math.max(a[0][0], a[1][1], a[2][2], 0));
}

export function growGlow(ctx: PlantContext): PlantOutput {
  const ground = new HostGround(ctx);
  if (ground.at(0.0, 0.0) === null) throw new GrowthError("No ground under the root: plant a glow patch on a surface that faces up");
  const detail = parseInt(String(ctx.values("glow_detail")), 10) || 0;
  const collisions = Boolean(ctx.values("glow_collisions"));
  const edits = editsOf(String(ctx.values("glow_edits") ?? ""));
  const params = glowParams(ctx);
  const { rows } = matrixRows(ctx);
  // The world matrix as numpy read it: the float32 entries, in double.
  const M = Array.from(Float32Array.from(rows));
  const R = [M[0], M[1], M[2], M[4], M[5], M[6], M[8], M[9], M[10]];
  const maxScale = maxSingular(R);
  const slope = ctx.slope;
  setGround(new Ground(ground.at));
  let b: ReturnType<typeof build>[0];
  let patch: ReturnType<typeof generateWithOverrides>;
  try {
    patch = generateWithOverrides(params, edits, collisions);
    // A world error in patch units by the largest scale, from each item's
    // own bounds and sway, carried into the world.
    const tolerance = (it: Item): number => {
      let lo: number[], hi: number[], sway: number;
      if ("kind" in it) {
        const shape = shapeOf(it);
        lo = shape.box.lo;
        hi = shape.box.hi;
        sway = shape.amp;
      } else {
        const radius = it.radius * 1.5;
        lo = [it.x - radius, -radius, it.z - radius];
        hi = [it.x + radius, radius, it.z + radius];
        sway = 0;
      }
      let depth = Infinity;
      for (const x of [lo[0], hi[0]]) {
        for (const y of [lo[1], hi[1]]) {
          for (const z of [lo[2], hi[2]]) {
            // The corner (x, -z, y) in the world; its Blender y.
            depth = Math.min(depth, M[4] * x + M[5] * -z + M[6] * y + M[7]);
          }
        }
      }
      depth -= sway * maxScale;
      return (HIGH_BLUR * slope * Math.max(0, depth - FOCUS_BAND)) / (2 * Math.max(maxScale, 1e-9));
    };
    [b] = build(patch, detail, tolerance);
  } finally {
    setGround(Ground.flat());
  }
  if (!b.i.length) throw new GrowthError("Nothing grew: the patch has no plants");
  const n = b.count;
  // The patch frame (three's y up, camera +z) in the plant's (z up, camera -y).
  const pos = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    pos[i * 3] = b.p[i * 3];
    pos[i * 3 + 1] = -b.p[i * 3 + 2];
    pos[i * 3 + 2] = b.p[i * 3 + 1];
  }
  // three's computeVertexNormals: each vertex the sum of its faces' area-weighted normals.
  const tri = b.i;
  const acc = new Float64Array(n * 3);
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t] * 3, bb = tri[t + 1] * 3, c = tri[t + 2] * 3;
    const ux = pos[c] - pos[bb], uy = pos[c + 1] - pos[bb + 1], uz = pos[c + 2] - pos[bb + 2];
    const vx = pos[a] - pos[bb], vy = pos[a + 1] - pos[bb + 1], vz = pos[a + 2] - pos[bb + 2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
    for (const k of [a, bb, c]) {
      acc[k] += fx;
      acc[k + 1] += fy;
      acc[k + 2] += fz;
    }
  }
  // In the world: the plant's matrix on every point, its turn on every normal.
  const position = new Float64Array(n * 3);
  const normal = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const w = ctx.plant.apply(V.of(pos, i * 3));
    position[i * 3] = w.x;
    position[i * 3 + 1] = w.y;
    position[i * 3 + 2] = w.z;
    const ln = Math.sqrt(acc[i * 3] ** 2 + acc[i * 3 + 1] ** 2 + acc[i * 3 + 2] ** 2);
    const own = ln > 1e-20 ? new V(acc[i * 3] / ln, acc[i * 3 + 1] / ln, acc[i * 3 + 2] / ln) : new V(0, 0, 1);
    const wn = ctx.plant.applyDir(own).normalized();
    normal[i * 3] = wn.x;
    normal[i * 3 + 1] = wn.y;
    normal[i * 3 + 2] = wn.z;
  }
  // The sway's amplitude in the world's metres: the shader moves the vertex in the world.
  const glowA = Float64Array.from(b.g);
  const gill = new Float64Array(n * 3);
  const sway = new Float64Array(n * 3);
  const extra = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    gill[i * 3] = b.gi[i * 4];
    gill[i * 3 + 1] = b.gi[i * 4 + 1];
    gill[i * 3 + 2] = b.gi[i * 4 + 2];
    sway[i * 3] = b.s[i * 4];
    sway[i * 3 + 1] = b.s[i * 4 + 1] * ground.scale;
    sway[i * 3 + 2] = b.s[i * 4 + 2];
    extra[i * 2] = b.gi[i * 4 + 3];
    extra[i * 2 + 1] = b.s[i * 4 + 3];
  }
  const solve = patch.solve ?? { remaining: 0, dropped: 0 };
  const triangles = tri.length / 3;
  return {
    parts: [
      {
        name: "glow",
        arrays: { position, normal, uv: new Float64Array(n * 2), color: Float64Array.from(b.c), index: Uint32Array.from(tri) },
        attributes: {
          _glow: { itemSize: 3, array: glowA },
          _gill: { itemSize: 3, array: gill },
          _sway: { itemSize: 3, array: sway },
          _extra: { itemSize: 2, array: extra },
        },
        look: { look: "glow" },
        castShadow: true,
      },
    ],
    stats: { parts: patch.items.length, remaining: solve.remaining, dropped: solve.dropped ?? 0, triangles },
    ...(solve.remaining ? { warning: `${solve.remaining} glow plants still intersect; reduce the count or size` } : {}),
  };
}
