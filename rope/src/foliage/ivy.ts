// A painted ivy (docs/blender-ivy.md, docs/foliage.md): the ivy add-on's
// carpet of flat leaf cards grown over the paint, ported from
// tools/blender/ivy - `build.py` (`build` and everything it calls, for one
// ivy with no vines placed by hand and no origin: a decoration has neither,
// so the carpet grows from the top of its paint), the detail budget ops.py
// `build_job` applies (stampbrush/lod.py `budget` and `ivy_params`), the
// settings as settings.py `params()` reads them, and what `apply` and
// `write_shadow` make of the result: the leaves, and the shadow decal.
//
// THE SAME IVY. Every step is ported to give the add-on's numbers: the
// refinement, the mask, the noise, the fields, the clipping, the strata, the
// colours, the decal - walking its arrays in numpy's order, its points
// rounded to float32 where mathutils kept them so - and the draws come from
// the add-on's own generators, ported bit for bit (pyRandom.ts: CPython's
// `random.Random` and numpy's `default_rng`), as does Blender's Perlin noise
// (blenderNoise.ts). So a decoration grows here, leaf for leaf, the ivy
// Blender grew from the same paint (scripts/foliage-parity/ivy.ts measures
// it), and only a knife-edge float (numpy's BLAS dot products may fuse a
// multiply-add) can set the draws on a different course - after which the
// ivy is another of the same kind, never a different kind.
//
// Everything is in the world (Blender's axes, metres), the rock standing at
// its frame: the stamps come here landed and in the world, and the parts go
// back in the world (grow.ts carries them into the rock's frame, as the
// add-on returned them in the frame host's).

import schemaJson from "../level/decorationSchema.json";
import { fractal, noise } from "./blenderNoise";
import type { MeshArrays } from "./builder";
import { FOCUS_BAND, HIGH_BLUR } from "./lod";
import { NumpyRandom, PyRandom } from "./pyRandom";
import * as geo from "./stampGeometry";
import type { GrownPart, IvyContext, PlantOutput, Values, WorldStamp } from "./types";
import { V } from "./vec";

// Toward the game's camera (Blender -y), and up.
const FACE = new V(0, -1, 0);
const UP = new V(0, 0, 1);
const X_AXIS = new V(1, 0, 0);

const ATLAS_CELLS = 4;
const LEAF_CELLS = Array.from({ length: 15 }, (_v, i) => i);
const FILL_CELL = 15;
const LEAF_BASE = 0.09;
const LEAF_TIP = 0.91;
const LEAF_SPAN = LEAF_TIP - LEAF_BASE;
const LEAF_COVER = 0.43;
const ATLAS_INSET = 0.12;
const CLUMP_GRID = 8;
const CLUMP_GUTTER = 0.2;
const CLUMP_RECTS: [number, number, number, number][] = [];
for (let r = 0; r < 2; r++) for (let c = 0; c < 4; c++) CLUMP_RECTS.push([2 * c, 2 * r, 2, 2]);
const CLUMP_FILL_RECT: [number, number, number, number] = [7, 4, 1, 1];
const CLUMP_BASE = 0.16;
const CLUMP_RES = 0.25;
const CLUMP_CANDIDATES = 120.0;
const CLUMP_COVER = 0.5;
const CLUMP_LIFT = 0.12;
const STRATUM_GAP = 0.03;
const LEAF_CLEAR = 0.004;
const TAU = 2 * Math.PI;
const RADIANS = Math.PI / 180;

// --------------------------------------------------------------------------
// The parameters (build.py `Params`, as settings.py `params()` reads them).

type RGB = [number, number, number];
export interface IvyParams {
  seed: number;
  atlas_size: number;
  detail: "LEAVES" | "CLUMPS";
  resolution: number;
  threshold: number;
  edge_noise: number;
  edge_scale: number;
  min_patch: number;
  rounding: number;
  thickness: number;
  sheets: number;
  leaf_min: number;
  leaf_max: number;
  leaf_fill: number;
  edge_fill: number;
  density: number;
  edge_round: number;
  underlay: number;
  tilt: number;
  spread: number;
  taper: number;
  clump_min: number;
  clump_max: number;
  clump_fill: number;
  vine_length: number;
  leaf_size: number;
  leaf_tip: number;
  tone_a: RGB;
  tone_b: RGB;
  tone_c: RGB;
  light: RGB;
  shade: RGB;
  tone_scale: number;
  variation: number;
  depth_shade: number;
  shadow_strength: number;
  shadow_reach: number;
  shadow_drop: number;
  shadow_color: RGB;
}

interface FieldSchema {
  type: string;
  min?: number | null;
  max?: number | null;
}
const FIELDS = (schemaJson as unknown as { fields: { ivy: Record<string, FieldSchema> } }).fields.ivy;
const COLOURS = ["tone_a", "tone_b", "tone_c", "light", "shade", "shadow_color"] as const;
const srgbToLinear = (x: number): number => (x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));

// A setting as the ivy's property holds it: clamped to its hard range, and a
// float or a colour component rounded to float32, as Blender stores it.
function property(values: Values, key: string): number | string | number[] {
  const raw = values(key);
  const field = FIELDS[key];
  const clamp = (x: number): number => {
    if (field?.min !== undefined && field.min !== null) x = Math.max(x, field.min);
    if (field?.max !== undefined && field.max !== null) x = Math.min(x, field.max);
    return x;
  };
  if (field?.type === "color") return (raw as number[]).map((x) => Math.fround(Math.min(Math.max(x, 0), 1)));
  if (field?.type === "float") return Math.fround(clamp(Number(raw)));
  if (field?.type === "int") return Math.trunc(clamp(Number(raw)));
  return raw as string;
}

export function ivyParams(values: Values, seed: number): IvyParams {
  const p: Record<string, unknown> = { seed: Math.trunc(seed), atlas_size: 1024 };
  for (const key of Object.keys(FIELDS)) p[key] = property(values, key);
  // The panel's colours are sRGB; the build's are linear.
  for (const key of COLOURS) p[key] = (p[key] as number[]).map(srgbToLinear);
  return p as unknown as IvyParams;
}

// The detail budget (lod.py `budget`): half the High depth of field's blur
// radius at the nearest painted extent, past the focus band. The stamps are
// in the world; their radii are world metres.
export function budget(stamps: readonly WorldStamp[], margin: number, slope: number): number {
  let nearest = Infinity;
  for (const s of stamps) if (s.s > 0) nearest = Math.min(nearest, s.p.y - s.r);
  if (nearest === Infinity) return 0;
  return (HIGH_BLUR * slope * Math.max(0, nearest - margin - FOCUS_BAND)) / 2;
}

// lod.py `ivy_params`: what the budget does to the parameters. Cutout leaves
// keep eight samples per blur radius; past a quarter of the shortest leaf the
// ivy goes to clumps, and the atlas is downsampled to what the cards resolve.
export function budgeted(p: IvyParams, texel: number, vineLength = 0): IvyParams {
  if (texel <= 0) return p;
  texel *= 0.25;
  const clumps = p.detail === "CLUMPS" || texel >= p.leaf_min / 4;
  const q: IvyParams = { ...p, resolution: Math.max(p.resolution, texel) };
  if (clumps) {
    q.detail = "CLUMPS";
    q.clump_min = Math.max(p.clump_min, texel * 4);
    q.clump_max = Math.max(p.clump_max, texel * 6);
  }
  const extent = Math.max(clumps ? q.clump_max : p.leaf_max, vineLength, p.leaf_size);
  const wanted = Math.max(64, (4 * extent) / texel);
  q.atlas_size = Math.min(1024, 2 ** Math.ceil(Math.log2(wanted)));
  return q;
}

// --------------------------------------------------------------------------
// Noise and colour.

const f32 = Math.fround;

// `_seed_offset`: a far-off place in the noise, from the seed.
function seedOffset(seed: number, salt: number): [number, number, number] {
  const rng = new PyRandom(seed * 7919 + salt);
  return [f32(rng.uniform(-500, 500)), f32(rng.uniform(-500, 500)), f32(rng.uniform(-500, 500))];
}

// `_fbm`: fractal noise in about [-1, 1] at every point.
function fbm(points: Float64Array, scale: number, seed: number, salt: number, octaves = 3): Float64Array {
  const off = seedOffset(seed, salt);
  const inv = 1 / Math.max(scale, 1e-6);
  const n = points.length / 3;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = f32(f32(points[i * 3]! * inv) + off[0]);
    const y = f32(f32(points[i * 3 + 1]! * inv) + off[1]);
    const z = f32(f32(points[i * 3 + 2]! * inv) + off[2]);
    out[i] = fractal(x, y, z, 0.8, 2.0, octaves, "PERLIN_NEW") * 0.9;
  }
  return out;
}

// `_tone_at`: two slow noises pick a soft mixture of the three tones.
function toneAt(P: Float64Array, tones: readonly RGB[], scale: number, seed: number): Float64Array {
  const n = P.length / 3;
  const out = new Float64Array(n * 3);
  const inv = f32(1 / f32(scale));
  const ox = f32(7.1 + seed * 0.37);
  const oy = f32(3.3);
  const oz = f32(9.7);
  for (let i = 0; i < n; i++) {
    // mathutils: Vector(p) / scale multiplies by the float reciprocal.
    const x = f32(f32(P[i * 3]!) * inv);
    const y = f32(f32(P[i * 3 + 1]!) * inv);
    const z = f32(f32(P[i * 3 + 2]!) * inv);
    const a = noise(x, y, z) * 0.5 + 0.5;
    const b = noise(f32(x + ox), f32(y + oy), f32(z + oz)) * 0.5 + 0.5;
    let w0 = a * a;
    let w1 = (1 - a) * (1 - b) + 0.35;
    let w2 = (1 - a) * b;
    const s = w0 + w1 + w2;
    w0 /= s;
    w1 /= s;
    w2 /= s;
    for (let c = 0; c < 3; c++) out[i * 3 + c] = w0 * tones[0]![c]! + w1 * tones[1]![c]! + w2 * tones[2]![c]!;
  }
  return out;
}

const clamp01 = (x: number): number => Math.min(Math.max(x, 0), 1);

// `_tint`: the local tone lit toward `light` where the hull faces up,
// darkened and cooled with depth into the carpet, then a value jitter.
function tint(hz: number, depth: number, variation: number, base: ArrayLike<number>, at: number, p: IvyParams, out: Float64Array, o: number): void {
  const up = clamp01(hz * 0.5 + 0.5);
  for (let k = 0; k < 3; k++) {
    const b = base[at + k]!;
    let c = b * (0.75 + 0.45 * up) + (p.light[k]! - b) * (up * up) * 0.25;
    c = c * (1 - depth * p.depth_shade) + p.shade[k]! * depth * (p.depth_shade * 0.65);
    c = c * (1 + variation);
    out[o + k] = clamp01(c);
  }
}

// --------------------------------------------------------------------------
// Cards.

// `_rotate`: `vec` turned by `angle` about the unit `axis` (Rodrigues).
function rotate(vec: V, axis: V, angle: number): V {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return vec
    .mul(c)
    .add(axis.cross(vec).mul(s))
    .add(axis.mul(axis.dot(vec)).mul(1 - c));
}

// The cards, as quads: four corners, the normal, the colour and four UVs each.
class Quads {
  co: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  uv: number[] = [];
  get length(): number {
    return this.co.length / 12;
  }
  add(corners: V[], normal: V, colour: ArrayLike<number>, uv: readonly (readonly [number, number])[]): void {
    for (let k = 0; k < 4; k++) {
      this.co.push(corners[k]!.x, corners[k]!.y, corners[k]!.z);
      this.nrm.push(normal.x, normal.y, normal.z);
      this.col.push(colour[0]!, colour[1]!, colour[2]!);
      this.uv.push(uv[k]![0], uv[k]![1]);
    }
  }
}

// `_corners`: a w x h card about `centre`, x across and y base to tip, wound
// to face x cross y; -y is the card's bottom.
function corners(centre: V, x: V, y: V, w: number, h: number): V[] {
  const xw = x.mul(w).div(2);
  const yh = y.mul(h).div(2);
  return [centre.sub(xw).sub(yh), centre.add(xw).sub(yh), centre.add(xw).add(yh), centre.sub(xw).add(yh)];
}

type UV4 = [number, number][];

// `_uv_cell`: the atlas cell's inner UV corners (the sheet is written top row first).
function uvCell(idx: number): UV4 {
  const cx = idx % ATLAS_CELLS;
  const cy = ATLAS_CELLS - 1 - Math.floor(idx / ATLAS_CELLS);
  const s = 1 / ATLAS_CELLS;
  const lo = ATLAS_INSET * s;
  const hi = (1 - ATLAS_INSET) * s;
  return [
    [cx * s + lo, cy * s + lo],
    [cx * s + hi, cy * s + lo],
    [cx * s + hi, cy * s + hi],
    [cx * s + lo, cy * s + hi],
  ];
}

// `_uv_rect`: a clump-atlas rect's inner UV corners.
function uvRect(rect: readonly [number, number, number, number]): UV4 {
  const [c, r, w, h] = rect;
  const g = CLUMP_GUTTER;
  const n = CLUMP_GRID;
  const u0 = (c + g) / n;
  const u1 = (c + w - g) / n;
  const v0 = 1 - (r + h - g) / n;
  const v1 = 1 - (r + g) / n;
  return [
    [u0, v0],
    [u1, v0],
    [u1, v1],
    [u0, v1],
  ];
}

// The centre of a solid round, which the underlay samples.
function uvMean(q: UV4): [number, number] {
  return [(q[0]![0] + q[1]![0] + q[2]![0] + q[3]![0]) / 4, (q[0]![1] + q[1]![1] + q[2]![1] + q[3]![1]) / 4];
}

// --------------------------------------------------------------------------
// Sampling the paint.

interface Sampled {
  P: Float64Array;
  HN: Float64Array;
  vals: Float64Array[];
  grads: Float64Array[];
}

// `_sample`: candidate points on the refined triangles inside the paint
// (fields[0] > 0), in proportion to area, with every field, the hull normal
// and each field's in-plane gradient interpolated.
function sample(v: Float64Array, t: Int32Array, fields: Float64Array[], hn: Float64Array, density: number, rng: NumpyRandom): Sampled {
  const T = t.length / 3;
  const area = new Float64Array(T);
  const cross = new Float64Array(T * 3);
  const count = new Int32Array(T);
  let total = 0;
  const f0 = fields[0]!;
  // rng.random(len(t)) is drawn whole before any of it is used.
  const draws = new Float64Array(T);
  for (let i = 0; i < T; i++) draws[i] = rng.random();
  for (let i = 0; i < T; i++) {
    const a = t[i * 3]! * 3, b = t[i * 3 + 1]! * 3, c = t[i * 3 + 2]! * 3;
    const ux = v[b]! - v[a]!, uy = v[b + 1]! - v[a + 1]!, uz = v[b + 2]! - v[a + 2]!;
    const wx = v[c]! - v[a]!, wy = v[c + 1]! - v[a + 1]!, wz = v[c + 2]! - v[a + 2]!;
    const cx = uy * wz - uz * wy, cy = uz * wx - ux * wz, cz = ux * wy - uy * wx;
    cross[i * 3] = cx;
    cross[i * 3 + 1] = cy;
    cross[i * 3 + 2] = cz;
    area[i] = Math.sqrt(cx * cx + cy * cy + cz * cz) * 0.5;
    const fc = Math.max(f0[t[i * 3]!]!, f0[t[i * 3 + 1]!]!, f0[t[i * 3 + 2]!]!);
    const expect = fc > -0.05 ? area[i]! * density : 0;
    count[i] = Math.floor(expect) + (draws[i]! < expect % 1 ? 1 : 0);
    total += count[i]!;
  }
  const F = fields.length;
  if (total === 0) return { P: new Float64Array(0), HN: new Float64Array(0), vals: fields.map(() => new Float64Array(0)), grads: fields.map(() => new Float64Array(0)) };
  const triIdx = new Int32Array(total);
  for (let i = 0, k = 0; i < T; i++) for (let j = 0; j < count[i]!; j++) triIdx[k++] = i;
  const u = new Float64Array(total);
  const w = new Float64Array(total);
  for (let k = 0; k < total; k++) u[k] = rng.random();
  for (let k = 0; k < total; k++) w[k] = rng.random();
  // Each field's planar gradient on each triangle.
  const grad = fields.map((f) => {
    const g = new Float64Array(T * 3);
    for (let i = 0; i < T; i++) {
      const a = t[i * 3]!, b = t[i * 3 + 1]!, c = t[i * 3 + 2]!;
      const cl = Math.max(area[i]! / 0.5, 1e-12);
      const nx = cross[i * 3]! / cl, ny = cross[i * 3 + 1]! / cl, nz = cross[i * 3 + 2]! / cl;
      const e1x = v[b * 3]! - v[a * 3]!, e1y = v[b * 3 + 1]! - v[a * 3 + 1]!, e1z = v[b * 3 + 2]! - v[a * 3 + 2]!;
      const e2x = v[c * 3]! - v[a * 3]!, e2y = v[c * 3 + 1]! - v[a * 3 + 1]!, e2z = v[c * 3 + 2]! - v[a * 3 + 2]!;
      const f1 = f[b]! - f[a]!;
      const f2 = f[c]! - f[a]!;
      const d = Math.max(2 * area[i]!, 1e-12);
      // cross(n, e1) * f2 - cross(n, e2) * f1
      g[i * 3] = ((ny * e1z - nz * e1y) * f2 - (ny * e2z - nz * e2y) * f1) / d;
      g[i * 3 + 1] = ((nz * e1x - nx * e1z) * f2 - (nz * e2x - nx * e2z) * f1) / d;
      g[i * 3 + 2] = ((nx * e1y - ny * e1x) * f2 - (nx * e2y - ny * e2x) * f1) / d;
    }
    return g;
  });
  // Interpolate, keeping the points inside the paint.
  const keep: number[] = [];
  const P: number[] = [];
  const HN: number[] = [];
  const vals: number[][] = fields.map(() => []);
  const grads: number[][] = fields.map(() => []);
  for (let k = 0; k < total; k++) {
    let uu = u[k]!;
    let ww = w[k]!;
    if (uu + ww > 1) {
      uu = 1 - uu;
      ww = 1 - ww;
    }
    const b0 = 1 - uu - ww;
    const i = triIdx[k]!;
    const a = t[i * 3]!, b = t[i * 3 + 1]!, c = t[i * 3 + 2]!;
    const f0v = f0[a]! * b0 + f0[b]! * uu + f0[c]! * ww;
    if (!(f0v > 0)) continue;
    keep.push(k);
    for (let d = 0; d < 3; d++) P.push(v[a * 3 + d]! * b0 + v[b * 3 + d]! * uu + v[c * 3 + d]! * ww);
    const hx = hn[a * 3]! * b0 + hn[b * 3]! * uu + hn[c * 3]! * ww;
    const hy = hn[a * 3 + 1]! * b0 + hn[b * 3 + 1]! * uu + hn[c * 3 + 1]! * ww;
    const hz = hn[a * 3 + 2]! * b0 + hn[b * 3 + 2]! * uu + hn[c * 3 + 2]! * ww;
    const hl = Math.max(Math.sqrt(hx * hx + hy * hy + hz * hz), 1e-12);
    HN.push(hx / hl, hy / hl, hz / hl);
    for (let q = 0; q < F; q++) {
      const f = fields[q]!;
      vals[q]!.push(q === 0 ? f0v : f[a]! * b0 + f[b]! * uu + f[c]! * ww);
      grads[q]!.push(grad[q]![i * 3]!, grad[q]![i * 3 + 1]!, grad[q]![i * 3 + 2]!);
    }
  }
  return { P: Float64Array.from(P), HN: Float64Array.from(HN), vals: vals.map((x) => Float64Array.from(x)), grads: grads.map((x) => Float64Array.from(x)) };
}

// `_crowd`: how many candidates lie within r of each (itself included).
function crowd(P: Float64Array, r: number): Int32Array {
  const n = P.length / 3;
  const out = new Int32Array(n);
  if (!n) return out;
  // The cells (floor(P / r)) in an open-addressed table, their points listed
  // cell by cell.
  const kx = new Int32Array(n);
  const ky = new Int32Array(n);
  const kz = new Int32Array(n);
  let size = 16;
  while (size < n * 2) size *= 2;
  const mask = size - 1;
  const slotCell = new Int32Array(size).fill(-1);
  const cx: number[] = [];
  const cy: number[] = [];
  const cz: number[] = [];
  const hash = (x: number, y: number, z: number): number => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
  const find = (x: number, y: number, z: number): number => {
    for (let h = hash(x, y, z); ; h = (h + 1) & mask) {
      const c = slotCell[h]!;
      if (c < 0 || (cx[c] === x && cy[c] === y && cz[c] === z)) return h;
    }
  };
  const cellOf = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    kx[i] = Math.floor(P[i * 3]! / r);
    ky[i] = Math.floor(P[i * 3 + 1]! / r);
    kz[i] = Math.floor(P[i * 3 + 2]! / r);
    const h = find(kx[i]!, ky[i]!, kz[i]!);
    if (slotCell[h]! < 0) {
      slotCell[h] = cx.length;
      cx.push(kx[i]!);
      cy.push(ky[i]!);
      cz.push(kz[i]!);
    }
    cellOf[i] = slotCell[h]!;
  }
  const C = cx.length;
  const start = new Int32Array(C + 1);
  for (let i = 0; i < n; i++) start[cellOf[i]! + 1]!++;
  for (let c = 0; c < C; c++) start[c + 1]! += start[c]!;
  const fill = start.slice(0, C);
  const members = new Int32Array(n);
  for (let i = 0; i < n; i++) members[fill[cellOf[i]!]!++] = i;
  for (let i = 0; i < n; i++) {
    let count = 0;
    const px = P[i * 3]!, py = P[i * 3 + 1]!, pz = P[i * 3 + 2]!;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const c = slotCell[find(kx[i]! + dx, ky[i]! + dy, kz[i]! + dz)]!;
          if (c < 0) continue;
          for (let m = start[c]!; m < start[c + 1]!; m++) {
            const j = members[m]!;
            const ex = P[j * 3]! - px, ey = P[j * 3 + 1]! - py, ez = P[j * 3 + 2]! - pz;
            if (Math.sqrt(ex * ex + ey * ey + ez * ez) < r) count++;
          }
        }
    out[i] = count;
  }
  return out;
}

// Rows of a point array in numpy's `lexsort((z, y, x))` order: by x, then y,
// then z, ties in their order.
function lexOrder(P: Float64Array): Int32Array {
  const n = P.length / 3;
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => P[a * 3]! - P[b * 3]! || P[a * 3 + 1]! - P[b * 3 + 1]! || P[a * 3 + 2]! - P[b * 3 + 2]! || a - b);
  return order;
}

const take = (a: Float64Array, order: Int32Array, dim: number): Float64Array => {
  const out = new Float64Array(order.length * dim);
  for (let i = 0; i < order.length; i++) for (let d = 0; d < dim; d++) out[i * dim + d] = a[order[i]! * dim + d]!;
  return out;
};

// --------------------------------------------------------------------------
// The fields over the paint.

// `_rim`: the distance from the paint's outline (f = 0) along the mesh,
// positive inside and negative outside.
function rimDistance(v: Float64Array, e: Int32Array, f: Float64Array): Float64Array {
  const n = v.length / 3;
  const E = e.length / 2;
  const start = new Float64Array(n).fill(Infinity);
  let any = false;
  for (let i = 0; i < E; i++) {
    const a = e[i * 2]!, b = e[i * 2 + 1]!;
    const fa = f[a]!, fb = f[b]!;
    if (fa > 0 === fb > 0) continue;
    any = true;
    const dx = v[b * 3]! - v[a * 3]!, dy = v[b * 3 + 1]! - v[a * 3 + 1]!, dz = v[b * 3 + 2]! - v[a * 3 + 2]!;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const at = fa / (fa - fb);
    start[a] = Math.min(start[a]!, at * L);
    start[b] = Math.min(start[b]!, (1 - at) * L);
  }
  if (!any) return Float64Array.from(f, (x) => (x > 0 ? 1e3 : -1e3));
  const src: number[] = [];
  const s0: number[] = [];
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(start[i]!)) {
      src.push(i);
      s0.push(start[i]!);
    }
  }
  const d = geo.geodesic(v, e, src, 0, s0);
  for (let i = 0; i < n; i++) if (!(f[i]! > 0)) d[i] = -d[i]!;
  return d;
}

// `_round`: the carpet's cross-section at its edge, 0 at the outline and 1
// from `edge_round` in, easing in.
const roundEdge = (x: number): number => {
  x = clamp01(x);
  return 1 - (1 - x) * (1 - x);
};

// `_underlay_ramp`: how much of `underlay` the skin is lifted at paint field f.
const underlayRamp = (f: number): number => geo.smoothstep(0, 0.15, f + 0.02);

// `_lay`: a card on the carpet's rounded edge (see build.py).
function lay(at: V, hn: V, u: V, rim: V, r: number, floor: number, rest: number, reach: number, width: number): { base: V; u: V; side: V; n: V } {
  width = Math.max(width, 1e-4);
  const hBase = floor + rest * roundEdge(r / width);
  let hTip = hBase;
  let up = hn;
  if (rim.x !== 0 || rim.y !== 0 || rim.z !== 0) {
    hTip = Math.min(hBase, floor + rest * roundEdge((r - reach * u.dot(rim)) / width));
    const x = Math.min(Math.max(r / width, 0), 1);
    up = hn.add(rim.mul((rest * 2 * (1 - x)) / width));
    up = up.div(up.length);
  }
  u = u.mul(reach).add(hn.mul(hTip - hBase));
  u = u.div(u.length);
  let side = u.cross(up);
  const L = side.length;
  if (L > 1e-6) side = side.div(L);
  else {
    const c = u.cross(hn);
    side = c.div(Math.max(c.length, 1e-12));
  }
  return { base: at.add(hn.mul(hBase)), u, side, n: side.cross(u) };
}

// `_Field`: the candidates a carpet picks its cards from.
interface Field {
  P: Float64Array;
  HN: Float64Array;
  F: Float64Array;
  Mn: Float64Array;
  T: Float64Array;
  tones: Float64Array;
  OUTd: Float64Array;
  OUTl: Float64Array;
  R: Float64Array;
  RIM: Float64Array;
  GROW: Float64Array;
  grown: Uint8Array;
  idx: number[];
  area: number;
}

// What the parity check reads of a build (scripts/foliage-parity/ivy.ts).
export interface IvyProbe {
  params?: IvyParams;
  texel?: number;
  surface?: geo.Mesh;
  first?: geo.Mesh;
  refined?: geo.Mesh;
  mask?: Float64Array;
  fbm?: Float64Array;
  hull?: Float64Array;
  sortedT?: Int32Array;
  f?: Float64Array;
  growth?: Float64Array;
  rim?: Float64Array;
  field?: Field;
  underlay?: { v: Float64Array; t: Int32Array; n: Float64Array; c: Float64Array };
  shadow?: { v: Float64Array; t: Int32Array; c: Float64Array; n: Float64Array };
  shells?: number;
}

// `_field`: the candidates over the paint, grown out from the top of the
// paint; null when there are none.
function field(v: Float64Array, t: Int32Array, e: Int32Array, f: Float64Array, hull: Float64Array, p: IvyParams, rng: NumpyRandom, density: number, crowdR: number, probe?: IvyProbe): Field | null {
  const n = v.length / 3;
  // The origin: the top of the paint (the first of equals).
  let src = -1;
  for (let i = 0; i < n; i++) if (f[i]! > 0 && (src < 0 || v[i * 3 + 2]! > v[src * 3 + 2]!)) src = i;
  if (src < 0) return null;
  const growthRaw = geo.geodesic(v, e, [src]);
  const growth = geo.smoothField(growthRaw, e, n, 4);
  const rimRaw = rimDistance(v, e, f);
  const rim = geo.smoothField(rimRaw, e, n, 2);
  if (probe) {
    probe.growth = growthRaw;
    probe.rim = rimRaw;
  }
  const s = sample(v, t, [f, growth, rim], hull, density, rng);
  const N = s.P.length / 3;
  if (N === 0) return null;
  const order = lexOrder(s.P);
  const P = take(s.P, order, 3);
  const HN = take(s.HN, order, 3);
  const [F, D, R] = s.vals.map((x) => take(x, order, 1)) as [Float64Array, Float64Array, Float64Array];
  const [GF, GD, GR] = s.grads.map((x) => take(x, order, 3)) as [Float64Array, Float64Array, Float64Array];
  const area = N / density;
  const Mn = Float64Array.from(F, (x) => clamp01(x / 0.5));
  const tones = toneAt(P, [p.tone_a, p.tone_b, p.tone_c], p.tone_scale, p.seed);
  const near = crowd(P, crowdR);
  // The game never sees the back of a rock.
  const idx: number[] = [];
  for (let i = 0; i < N; i++) if (-HN[i * 3 + 1]! >= -0.35 && near[i]! >= 4) idx.push(i);
  if (!idx.length) return null;
  // A field's gradient in the hull's tangent plane, unit, and its length.
  const tangent = (G: Float64Array): [Float64Array, Float64Array] => {
    const d = new Float64Array(N * 3);
    const l = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const hx = HN[i * 3]!, hy = HN[i * 3 + 1]!, hz = HN[i * 3 + 2]!;
      const gx = G[i * 3]!, gy = G[i * 3 + 1]!, gz = G[i * 3 + 2]!;
      const dot = gx * hx + gy * hy + gz * hz;
      const tx = gx - hx * dot, ty = gy - hy * dot, tz = gz - hz * dot;
      const len = Math.sqrt(tx * tx + ty * ty + tz * tz);
      const m = Math.max(len, 1e-12);
      d[i * 3] = tx / m;
      d[i * 3 + 1] = ty / m;
      d[i * 3 + 2] = tz / m;
      l[i] = len;
    }
    return [d, l];
  };
  const [OUTd, OUTl] = tangent(GF);
  const [RIMd, RIMl] = tangent(GR);
  const RIM = new Float64Array(N * 3);
  for (let i = 0; i < N; i++) if (RIMl[i]! > 0.3) for (let k = 0; k < 3; k++) RIM[i * 3 + k] = -RIMd[i * 3 + k]!;
  const [GROW, GROWl] = tangent(GD);
  const grown = Uint8Array.from(GROWl, (x) => (x > 0.3 ? 1 : 0));
  let lo = Infinity;
  let hi = -Infinity;
  for (const i of idx) {
    lo = Math.min(lo, D[i]!);
    hi = Math.max(hi, D[i]!);
  }
  const T = Float64Array.from(D, (x) => clamp01((x - lo) / Math.max(hi - lo, 1e-6)));
  return { P, HN, F, Mn, T, tones, OUTd, OUTl, R, RIM, GROW, grown, idx, area };
}

const vAt = (a: Float64Array, i: number): V => new V(a[i * 3]!, a[i * 3 + 1]!, a[i * 3 + 2]!);

// A leaf's or clump's way before it strays: down the growth where there is
// one, else out of the paint, else any way in the tangent plane.
function heading(fl: Field, i: number, hn: V, rnd: PyRandom, spread: number): V {
  let u: V;
  let stray: number;
  if (fl.grown[i]) {
    u = vAt(fl.GROW, i);
    stray = rnd.uniform(-spread, spread);
  } else {
    u = fl.OUTl[i]! > 0.2 ? vAt(fl.OUTd, i) : hn.cross(Math.abs(hn.z) < 0.9 ? UP : X_AXIS);
    u = u.div(u.length);
    stray = rnd.uniform(0, TAU);
  }
  return rotate(u, hn, stray);
}

// `_carpet`: the sheets of leaves over the paint. Returns how many were laid.
function carpet(quads: Quads, v: Float64Array, t: Int32Array, e: Int32Array, f: Float64Array, hull: Float64Array, p: IvyParams, rnd: PyRandom, rng: NumpyRandom, probe?: IvyProbe): number {
  const fl = field(v, t, e, f, hull, p, rng, p.density, 0.06, probe);
  if (probe && fl) probe.field = fl;
  if (!fl) return 0;
  const { P, HN, F, Mn, T, tones, R, RIM, idx, area } = fl;
  const edgeW = Float64Array.from(Mn, (m) => 1 + p.edge_fill * ((1 - m) * (1 - m)));
  const edgeRound = Math.max(p.edge_round, 1e-4);
  const floor = Float64Array.from(F, (x) => p.underlay * underlayRamp(x) + LEAF_CLEAR);
  const pitchK = p.tilt * RADIANS;
  const spread = p.spread * RADIANS;
  const K = Math.max(Math.trunc(p.sheets), 1);
  const colour = new Float64Array(3);
  let leaves = 0;
  for (let k = 0; k < K; k++) {
    rnd.shuffle(idx);
    const meanLen = ((p.leaf_min + p.leaf_max) / 2) * (1 - p.taper * 0.5);
    const span = meanLen / LEAF_SPAN;
    const want = ((p.leaf_fill / K) * area) / (LEAF_COVER * (span * span));
    const pTake = Math.min(1, want / idx.length);
    const depthK = (1 - k / Math.max(K - 1, 1)) * 0.7;
    for (const i of idx) {
      if (rnd.random() > pTake * edgeW[i]!) continue;
      const hn = vAt(HN, i);
      let u = heading(fl, i, hn, rnd, spread);
      const length = rnd.uniform(p.leaf_min, p.leaf_max) * (1 - p.taper * T[i]!) * (0.75 + 0.25 * Mn[i]!);
      const cardH = length / LEAF_SPAN;
      const cardW = cardH * rnd.uniform(0.92, 1.06);
      const rest = p.thickness * (1 - T[i]!) + k * STRATUM_GAP + rnd.uniform(-0.001, 0.001);
      const laid = lay(vAt(P, i), hn, u, vAt(RIM, i), R[i]!, floor[i]!, rest, length, p.edge_round);
      // The pitch: tip up about the leaf's own side axis.
      const pitch = pitchK * roundEdge(R[i]! / edgeRound);
      u = rotate(laid.u, laid.side, pitch);
      const centre = laid.base.add(u.mul(0.5 - LEAF_BASE).mul(cardH));
      tint(hn.z, depthK * Mn[i]!, rnd.uniform(-p.variation, p.variation), tones, i * 3, p, colour, 0);
      quads.add(corners(centre, laid.side, u, cardW, cardH), hn, colour, uvCell(rnd.choice(LEAF_CELLS)));
      leaves++;
    }
  }
  return leaves;
}

// `_clumps`: detail "CLUMPS", one sheet of clump cards laid like the leaves.
function clumps(quads: Quads, v: Float64Array, t: Int32Array, e: Int32Array, f: Float64Array, hull: Float64Array, p: IvyParams, rnd: PyRandom, rng: NumpyRandom, probe?: IvyProbe): number {
  const mean = (p.clump_min + p.clump_max) / 2;
  const density = CLUMP_CANDIDATES / (mean * mean);
  const fl = field(v, t, e, f, hull, p, rng, density, mean * 0.5, probe);
  if (probe && fl) probe.field = fl;
  if (!fl) return 0;
  const { P, HN, F, Mn, T, tones, R, RIM, idx } = fl;
  const edgeW = Float64Array.from(Mn, (m) => 1 + p.edge_fill * ((1 - m) * (1 - m)));
  const edgeRound = Math.max(p.edge_round, 1e-4);
  const pitchK = p.tilt * RADIANS;
  const spread = p.spread * RADIANS;
  rnd.shuffle(idx);
  const meanSize = mean * (1 - p.taper * 0.5);
  const want = (p.clump_fill * fl.area) / (CLUMP_COVER * meanSize * meanSize);
  const pTake = Math.min(1, want / idx.length);
  const colour = new Float64Array(3);
  let n = 0;
  for (const i of idx) {
    if (rnd.random() > pTake * edgeW[i]!) continue;
    const hn = vAt(HN, i);
    let u = heading(fl, i, hn, rnd, spread);
    const size = rnd.uniform(p.clump_min, p.clump_max) * (1 - p.taper * T[i]!) * (0.75 + 0.25 * Mn[i]!);
    // Clumps side by side are near-parallel planes at one height: a lift of
    // their own keeps them a depth apart at the backdrop's distance.
    const rest = p.thickness * (1 - T[i]!) + rnd.uniform(0, CLUMP_LIFT) * size;
    const floor = p.underlay * underlayRamp(F[i]!) + LEAF_CLEAR;
    const laid = lay(vAt(P, i), hn, u, vAt(RIM, i), R[i]!, floor, rest, (1 - CLUMP_BASE) * size, p.edge_round);
    u = rotate(laid.u, laid.side, pitchK * roundEdge(R[i]! / edgeRound));
    const centre = laid.base.add(u.mul(0.5 - CLUMP_BASE).mul(size));
    let uv = uvRect(rnd.choice(CLUMP_RECTS));
    // Mirrored: sixteen clumps from eight.
    if (rnd.random() < 0.5) uv = [uv[1]!, uv[0]!, uv[3]!, uv[2]!];
    tint(hn.z, 0, rnd.uniform(-p.variation, p.variation), tones, i * 3, p, colour, 0);
    quads.add(corners(centre, laid.side, u, size, size), hn, colour, uv);
    n++;
  }
  return n;
}

// --------------------------------------------------------------------------
// The underlay and the shadow.

// `_underlay`: the paint's own outline, a little inside where the leaves
// start, lifted `underlay` and coloured as a leaf. Null when nothing is left.
function underlay(v: Float64Array, t: Int32Array, f: Float64Array, hull: Float64Array, p: IvyParams): { v: Float64Array; t: Int32Array; n: Float64Array; c: Float64Array } | null {
  const c1 = geo.clip(v, t, Float64Array.from(f, (x) => x - 0.015), [
    { a: hull, dim: 3 },
    { a: f, dim: 1 },
  ]);
  const kept = geo.dropIslands(c1.mesh.v, c1.mesh.t, p.min_patch);
  if (!kept.length) return null;
  const c2 = geo.compact(c1.mesh.v, kept, c1.attrs);
  const uv = c2.mesh.v;
  const uh = geo.normalizeRows(c2.attrs[0]!.a);
  const uf = c2.attrs[1]!.a;
  const n = uv.length / 3;
  const tones = toneAt(uv, [p.tone_a, p.tone_b, p.tone_c], p.tone_scale, p.seed);
  const col = new Float64Array(n * 3);
  const lifted = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    tint(uh[i * 3 + 2]!, 0.15, 0, tones, i * 3, p, col, i * 3);
    const lift = p.underlay * underlayRamp(uf[i]!);
    for (let k = 0; k < 3; k++) lifted[i * 3 + k] = uv[i * 3 + k]! + uh[i * 3 + k]! * lift;
  }
  return { v: lifted, t: c2.mesh.t, n: uh, c: col };
}

// `_shadow`: the part of the refined rock within `shadow_reach` of the paint
// (further below it by `shadow_drop`), lifted 3 mm off the rock, in
// `shadow_color` at `shadow_strength` under the paint fading to nothing at
// the reach. Null when there is none.
function shadow(v: Float64Array, t: Int32Array, e: Int32Array, f: Float64Array, nRaw: Float64Array, p: IvyParams): { v: Float64Array; t: Int32Array; c: Float64Array; n: Float64Array } | null {
  const inside: number[] = [];
  for (let i = 0; i < f.length; i++) if (f[i]! > 0) inside.push(i);
  if (!inside.length) return null;
  const d = geo.geodesic(v, e, inside, p.shadow_drop);
  const reach = Math.max(p.shadow_reach, 1e-3);
  const c1 = geo.clip(v, t, Float64Array.from(d, (x) => reach - x), [
    { a: d, dim: 1 },
    { a: nRaw, dim: 3 },
  ]);
  const kept = geo.dropIslands(c1.mesh.v, c1.mesh.t, p.min_patch);
  if (!kept.length) return null;
  const c2 = geo.compact(c1.mesh.v, kept, c1.attrs);
  const sv = c2.mesh.v;
  const sd = c2.attrs[0]!.a;
  const sn = geo.normalizeRows(c2.attrs[1]!.a);
  const n = sv.length / 3;
  const col = new Float64Array(n * 4);
  const out = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const fade = 1 - clamp01(sd[i]! / reach);
    col.set(p.shadow_color, i * 4);
    col[i * 4 + 3] = p.shadow_strength * (fade * fade);
    for (let k = 0; k < 3; k++) out[i * 3 + k] = sv[i * 3 + k]! + sn[i * 3 + k]! * 0.003;
  }
  return { v: out, t: c2.mesh.t, c: col, n: sn };
}

// --------------------------------------------------------------------------
// The build.

// Python's `round` (halves to even) of a float.
function pyRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

interface Built {
  leaves: MeshArrays | null;
  shadow: { arrays: MeshArrays; color4: Float64Array } | null;
  count: number;
}

// build.py `build` for an ivy with stamps and no vines, no origin: the
// surface (welded world triangles), the stamps' centres, normals, radii and
// strengths in the world.
function build(surface: geo.Mesh, centres: Float64Array, snormals: Float64Array, radii: Float64Array, strength: Float64Array, p: IvyParams, probe?: IvyProbe): Built {
  const empty: Built = { leaves: null, shadow: null, count: 0 };
  if (!strength.some((s) => s > 0) || surface.t.length === 0) return empty;
  const rnd = new PyRandom(p.seed);
  const rng = new NumpyRandom(p.seed);
  const isClumps = p.detail === "CLUMPS";
  const quads = new Quads();
  let under: ReturnType<typeof underlay> = null;
  let shade: ReturnType<typeof shadow> = null;
  let count = 0;

  let res = Math.max(p.resolution, 0.005);
  // A clump is ten leaves across: the rock refined no finer than a share of one.
  if (isClumps) res = Math.max(res, ((p.clump_min + p.clump_max) / 2) * CLUMP_RES);
  // The shadow decal reaches past the paint, further below it: a margin
  // around the stamps refined coarsely first, then the paint itself.
  const margin = p.shadow_strength > 0 ? p.shadow_reach * (1 + p.shadow_drop) : 0;
  let mesh: geo.Mesh;
  if (margin > 0) {
    const first = geo.refine(surface.v, surface.t, centres, Float64Array.from(radii, (r) => r + margin), Math.max(res * 2.5, margin / 4));
    if (probe) probe.first = first;
    mesh = geo.refine(first.v, first.t, centres, radii, res, true);
  } else {
    mesh = geo.refine(surface.v, surface.t, centres, radii, res);
  }
  if (probe) probe.refined = mesh;
  const { v } = mesh;
  let t = mesh.t;
  if (t.length) {
    const nV = v.length / 3;
    const nRaw = geo.vertexNormals(v, t);
    const e = geo.edges(t, nV);
    const m = geo.mask(v, nRaw, centres, snormals, radii, strength);
    const noise = fbm(v, p.edge_scale, p.seed, 1);
    const f = new Float64Array(nV);
    for (let i = 0; i < nV; i++) f[i] = m[i]! - Math.min(Math.max(p.threshold + p.edge_noise * noise[i]!, 0.03), 0.97);
    const iters = Math.trunc(Math.min(200, pyRound((p.rounding / res) * (p.rounding / res))));
    const hull = geo.normalizeRows(geo.smoothField(nRaw, e, nV, iters, 3));
    // Every random draw walks the triangles in order: sorted by their centres.
    const T = t.length / 3;
    const centre = new Float64Array(T * 3);
    for (let i = 0; i < T; i++) {
      for (let k = 0; k < 3; k++) centre[i * 3 + k] = (v[t[i * 3]! * 3 + k]! + v[t[i * 3 + 1]! * 3 + k]! + v[t[i * 3 + 2]! * 3 + k]!) / 3;
    }
    const order = lexOrder(centre);
    const sorted = new Int32Array(t.length);
    for (let i = 0; i < T; i++) sorted.set(t.subarray(order[i]! * 3, order[i]! * 3 + 3), i * 3);
    t = sorted;
    if (probe) Object.assign(probe, { mask: m, fbm: noise, hull, sortedT: t, f });
    under = underlay(v, t, f, hull, p);
    count = isClumps ? clumps(quads, v, t, e, f, hull, p, rnd, rng, probe) : carpet(quads, v, t, e, f, hull, p, rnd, rng, probe);
    if (margin > 0) shade = shadow(v, t, e, f, nRaw, p);
  }
  if (probe) {
    if (under) probe.underlay = under;
    if (shade) probe.shadow = shade;
  }
  return { leaves: assemble(quads, under, uvMean(isClumps ? uvRect(CLUMP_FILL_RECT) : uvCell(FILL_CELL))), shadow: shade ? shadowArrays(shade) : null, count };
}

// `_assemble`: the cards (two triangles a quad) and then the underlay, which
// samples the atlas's solid round.
function assemble(quads: Quads, under: ReturnType<typeof underlay>, solid: [number, number]): MeshArrays | null {
  const nq = quads.length;
  const nu = under ? under.v.length / 3 : 0;
  const nt = nq * 2 + (under ? under.t.length / 3 : 0);
  if (nt === 0) return null;
  const n = nq * 4 + nu;
  const position = new Float64Array(n * 3);
  const normal = new Float64Array(n * 3);
  const color = new Float64Array(n * 3);
  const uv = new Float64Array(n * 2);
  const index = new Uint32Array(nt * 3);
  position.set(quads.co);
  normal.set(quads.nrm);
  color.set(quads.col);
  uv.set(quads.uv);
  for (let q = 0; q < nq; q++) index.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], q * 6);
  if (under) {
    const off = nq * 4;
    position.set(under.v, off * 3);
    normal.set(under.n, off * 3);
    color.set(under.c, off * 3);
    for (let i = 0; i < nu; i++) uv.set(solid, (off + i) * 2);
    for (let i = 0; i < under.t.length; i++) index[nq * 6 + i] = under.t[i]! + off;
  }
  return { position, normal, uv, color, index };
}

function shadowArrays(s: NonNullable<ReturnType<typeof shadow>>): { arrays: MeshArrays; color4: Float64Array } {
  const n = s.v.length / 3;
  const color = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) color.set(s.c.subarray(i * 4, i * 4 + 3), i * 3);
  return { arrays: { position: s.v, normal: s.n, uv: new Float64Array(n * 2), color, index: Uint32Array.from(s.t) }, color4: s.c };
}

// --------------------------------------------------------------------------

// The stamps as the add-on read them: stored in the rock's own frame as
// float32 (stampbrush/stamps.py), carried into the world by its matrix
// (geometry.py `stamps_world`).
function stampsWorld(ctx: IvyContext): { centres: Float64Array; snormals: Float64Array; radii: Float64Array; strength: Float64Array; stamps: WorldStamp[] } {
  const S = ctx.stamps.length;
  const back = ctx.host.world.inverted();
  // A normal goes into the world by the inverse transpose (`normal @ inv(R)`).
  const normalWorld = back.r.transposed();
  const centres = new Float64Array(S * 3);
  const snormals = new Float64Array(S * 3);
  const radii = new Float64Array(S);
  const strength = new Float64Array(S);
  const stamps: WorldStamp[] = [];
  ctx.stamps.forEach((s, i) => {
    const lp = back.apply(s.p);
    const ln = back.applyDir(s.n);
    const p = ctx.host.world.apply(new V(f32(lp.x), f32(lp.y), f32(lp.z)));
    const n = normalWorld.apply(new V(f32(ln.x), f32(ln.y), f32(ln.z)));
    const nl = Math.max(n.length, 1e-12);
    centres.set([p.x, p.y, p.z], i * 3);
    snormals.set([n.x / nl, n.y / nl, n.z / nl], i * 3);
    radii[i] = f32(s.r);
    strength[i] = f32(s.s);
    stamps.push({ p, n, r: radii[i]!, s: strength[i]! });
  });
  return { centres, snormals, radii, strength, stamps };
}

// The surface the add-on grew on (hosts.py `surface_of` of one host): the
// rock's world triangles welded at 10 um, one shell as it is. A rock of
// several shells the add-on joined with Blender's exact boolean union, which
// is not ported: they are grown on side by side, as the union's own fallback
// grows them, and the output says so.
// Kept per rock: welding a rock of 50,000 points costs more than growing a
// patch on it, and a rock is grown on again at every stroke.
const surfaces = new WeakMap<object, { mesh: geo.Mesh; shells: number }>();
function surfaceOf(ctx: IvyContext): { mesh: geo.Mesh; shells: number } {
  const tree = ctx.host.surface.tree;
  let s = surfaces.get(tree);
  if (!s) surfaces.set(tree, (s = weldedSurface(tree.co, tree.tri)));
  return s;
}
function weldedSurface(co: Float64Array, tri: Uint32Array): { mesh: geo.Mesh; shells: number } {
  const welded = geo.weld(co, tri);
  const pieces = geo.shells(welded);
  if (pieces.length <= 1) return { mesh: pieces[0] ?? welded, shells: pieces.length };
  let nv = 0;
  for (const s of pieces) nv += s.v.length;
  const v = new Float64Array(nv);
  const t: number[] = [];
  let off = 0;
  for (const s of pieces) {
    v.set(s.v, off * 3);
    for (const x of s.t) t.push(x + off);
    off += s.v.length / 3;
  }
  return { mesh: { v, t: Int32Array.from(t) }, shells: pieces.length };
}

export function growIvy(ctx: IvyContext, probe?: IvyProbe): PlantOutput {
  const base = ivyParams(ctx.values, ctx.seed);
  const { centres, snormals, radii, strength, stamps } = stampsWorld(ctx);
  // The detail budget, at the nearest painted extent less the reach of the
  // carpet and its shadow (ops.py `build_job`).
  const texel = budget(stamps, base.thickness + base.leaf_max + base.shadow_reach * base.shadow_drop, ctx.slope);
  const p = budgeted(base, texel);
  const { mesh, shells } = surfaceOf(ctx);
  if (probe) Object.assign(probe, { params: p, texel, surface: mesh, shells });
  const built = build(mesh, centres, snormals, radii, strength, p, probe);
  const parts: GrownPart[] = [];
  const clumps = p.detail === "CLUMPS";
  if (built.leaves) parts.push({ name: "ivy", arrays: built.leaves, look: { look: "ivy", clumps, atlasSize: p.atlas_size }, castShadow: true });
  if (built.shadow) parts.push({ name: "ivy-shadow", arrays: built.shadow.arrays, color4: built.shadow.color4, look: { look: "ivyShadow" }, castShadow: false });
  const out: PlantOutput = {
    parts,
    stats: { leaves: built.count, vines: 0, triangles: built.leaves ? built.leaves.index.length / 3 : 0 },
  };
  const warnings: string[] = [];
  if (shells > 1) warnings.push(`the rock is ${shells} pieces, grown on side by side rather than joined`);
  // What decoration-build.ts said of an ivy that grew nothing.
  if (!parts.length) warnings.push("nothing grew: the paint makes no surface");
  if (warnings.length) out.warning = warnings.join("; ");
  return out;
}
