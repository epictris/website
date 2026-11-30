// Glow flora: luminous mushrooms, lantern blooms, glow ferns and reed tufts,
// grown as one patch at a plant's root (tools/blender/foliage/glowflora.py,
// itself a port of the Glowshroom Generator's `glowshrooms.js`;
// docs/blender-foliage.md, "Glow flora"). Step for step with the Python, in
// its own y-up patch frame, with its seeded generator (mulberry32) and its
// colour maths (three's sRGB <-> linear and HSL), so a seed grows the patch
// the add-on grew, vertex for vertex.
//
// The ground is the host's surface (a height under every point, `Ground`),
// and the patch's up is the world's: with `Ground.flat()` this is the
// original generator. Every vertex carries, beside its colour, the shader
// attributes render3d/glowFlora.ts reads: a glow colour, a gill vector and a
// sway vector.
//
// Items are the Python's dicts (a patch edited on the page can carry any of
// their fields), so they are loose records here too.

/* eslint-disable @typescript-eslint/no-explicit-any */

// ------------------------------------------------------------------ vectors
// A mutable double-precision vector with three's arithmetic (glowflora.py
// `V3`): the solver rounds to 1e-4 at every step, so the arithmetic is kept
// exactly as the Python wrote it.

export class V3 {
  constructor(
    public x = 0,
    public y = 0,
    public z = 0,
  ) {}
  copy(): V3 {
    return new V3(this.x, this.y, this.z);
  }
  set(x: number, y: number, z: number): V3 {
    this.x = x;
    this.y = y;
    this.z = z;
    return this;
  }
  add(o: V3): V3 {
    return new V3(this.x + o.x, this.y + o.y, this.z + o.z);
  }
  sub(o: V3): V3 {
    return new V3(this.x - o.x, this.y - o.y, this.z - o.z);
  }
  mul(s: number): V3 {
    return new V3(this.x * s, this.y * s, this.z * s);
  }
  neg(): V3 {
    return new V3(-this.x, -this.y, -this.z);
  }
  // three's clone().addScaledVector(v, s).
  adds(v: V3, s: number): V3 {
    return new V3(this.x + v.x * s, this.y + v.y * s, this.z + v.z * s);
  }
  dot(o: V3): number {
    return this.x * o.x + this.y * o.y + this.z * o.z;
  }
  cross(b: V3): V3 {
    return new V3(this.y * b.z - this.z * b.y, this.z * b.x - this.x * b.z, this.x * b.y - this.y * b.x);
  }
  lengthSq(): number {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }
  length(): number {
    return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z);
  }
  normalized(): V3 {
    const inv = 1.0 / (this.length() || 1.0);
    return new V3(this.x * inv, this.y * inv, this.z * inv);
  }
  distance(o: V3): number {
    const dx = this.x - o.x;
    const dy = this.y - o.y;
    const dz = this.z - o.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }
  lerp(o: V3, t: number): V3 {
    return new V3(this.x + (o.x - this.x) * t, this.y + (o.y - this.y) * t, this.z + (o.z - this.z) * t);
  }
  quat(q: Quat): V3 {
    const vx = this.x, vy = this.y, vz = this.z;
    const [qx, qy, qz, qw] = q;
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    return new V3(vx + qw * tx + qy * tz - qz * ty, vy + qw * ty + qz * tx - qx * tz, vz + qw * tz + qx * ty - qy * tx);
  }
  axisAngle(axis: V3, angle: number): V3 {
    const half = angle / 2;
    const s = Math.sin(half);
    return this.quat([axis.x * s, axis.y * s, axis.z * s, Math.cos(half)]);
  }
}

type Quat = readonly [number, number, number, number];

// three's Quaternion.setFromUnitVectors.
function unitQuat(a: V3, b: V3): Quat {
  let r = a.dot(b) + 1;
  let q: Quat;
  if (r < 1e-8) {
    r = 0.0;
    q = Math.abs(a.x) > Math.abs(a.z) ? [-a.y, a.x, 0.0, r] : [0.0, -a.z, a.y, r];
  } else {
    q = [a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x, r];
  }
  let n = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  if (n === 0) return [0.0, 0.0, 0.0, 1.0];
  n = 1 / n;
  return [q[0] * n, q[1] * n, q[2] * n, q[3] * n];
}

const UP = new V3(0, 1, 0);
const TAU = Math.PI * 2;

// three's CubicBezierCurve3.getPoint.
function bezier(p0: V3, p1: V3, p2: V3, p3: V3, t: number): V3 {
  const k = 1 - t;
  const a = k * k * k, b = 3 * k * k * t, c = 3 * k * t * t, d = t * t * t;
  return new V3(
    a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    a * p0.y + b * p1.y + c * p2.y + d * p3.y,
    a * p0.z + b * p1.z + c * p2.z + d * p3.z,
  );
}

function basisFrom(Y: V3): [V3, V3, V3] {
  const ref = Math.abs(Y.x) < 0.9 ? new V3(1, 0, 0) : new V3(0, 0, 1);
  const X = Y.cross(ref).normalized();
  const Z = X.cross(Y).normalized();
  return [X, Y, Z];
}

// ------------------------------------------------------------------ small utilities

// mulberry32, as the original's rng(seed). The seed is taken modulo 2^32
// exactly, as Python's `int(seed) & 0xFFFFFFFF` takes it (a patch's seed
// times 9973 is past 2^32 but well inside a double's integers).
export function rng(seed: number): () => number {
  const s = Math.trunc(seed);
  let state = ((s % 4294967296) + 4294967296) % 4294967296 || 1;
  return () => {
    const a = (state + 0x6d2b79f5) >>> 0;
    state = a;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function clamp(v: number, a: number, b: number): number {
  return Math.min(b, Math.max(a, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smooth(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

// JavaScript's Math.round, which the Python spelled out.
const jround = (x: number): number => Math.floor(x + 0.5);

const r4 = (v: number): number => jround(v * 1e4) / 1e4;

// Python's `math.hypot` of two.
const hypot = (a: number, b: number): number => Math.hypot(a, b);

function srgbToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

function linearToSrgb(c: number): number {
  return c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055;
}

export type C3 = readonly [number, number, number];

// A '#rrggbb' as three's Color: linear RGB.
function col(hex: string): C3 {
  const h = parseInt(hex.replace(/^#/, ""), 16);
  return [srgbToLinear(((h >> 16) & 255) / 255), srgbToLinear(((h >> 8) & 255) / 255), srgbToLinear((h & 255) / 255)];
}

function hue2rgb(p: number, q: number, t0: number): number {
  let t = t0;
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * 6 * (2 / 3 - t);
  return p;
}

// Python's float `%` (the result takes the divisor's sign).
const pmod = (a: number, b: number): number => {
  const m = a % b;
  return m !== 0 && m < 0 !== b < 0 ? m + b : m;
};

function jitterHex(hex: string, r: () => number, amount: number): string {
  const lin = col(hex);
  const rr = linearToSrgb(lin[0]), gg = linearToSrgb(lin[1]), bb = linearToSrgb(lin[2]);
  const mx = Math.max(rr, gg, bb), mn = Math.min(rr, gg, bb);
  const light = (mn + mx) / 2.0;
  let hue: number, sat: number;
  if (mn === mx) {
    hue = sat = 0.0;
  } else {
    const delta = mx - mn;
    sat = light <= 0.5 ? delta / (mx + mn) : delta / (2 - mx - mn);
    if (mx === rr) hue = (gg - bb) / delta + (gg < bb ? 6 : 0);
    else if (mx === gg) hue = (bb - rr) / delta + 2;
    else hue = (rr - gg) / delta + 4;
    hue /= 6;
  }
  let h = pmod(hue + (r() - 0.5) * amount + 1, 1);
  const s = clamp(sat + (r() - 0.5) * amount, 0, 1);
  const l = clamp(light + (r() - 0.5) * amount * 0.6, 0, 1);
  h = pmod(h, 1); // three's euclideanModulo
  let out: number[];
  if (s === 0) {
    out = [l, l, l];
  } else {
    const p = l <= 0.5 ? l * (1 + s) : l + s - l * s;
    const q = 2 * l - p;
    out = [hue2rgb(q, p, h + 1 / 3), hue2rgb(q, p, h), hue2rgb(q, p, h - 1 / 3)];
  }
  // setHSL lands in linear; getHexString takes it back to sRGB and rounds.
  return "#" + out.map((c) => jround(clamp(linearToSrgb(srgbToLinear(c)) * 255, 0, 255)).toString(16).padStart(2, "0")).join("");
}

const cmul = (c: C3, s: number): C3 => [c[0] * s, c[1] * s, c[2] * s];
const cadd = (a: C3, b: C3): C3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const clerp = (a: C3, b: C3, t: number): C3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

const WHITE: C3 = [1.0, 1.0, 1.0];

// ------------------------------------------------------------------ palettes, defaults, fields

interface Palette {
  caps: string[][];
  stem: string;
  glow: string;
  spot: string;
  leaf: string[];
  bulb: string[][];
  stalk: string;
  reed: string[];
}

export const PALETTES: Record<string, Palette> = {
  pastel: {
    caps: [["#f2a6e8", "#b591f6"], ["#f6ea8a", "#8ff2c8"], ["#c8a2ff", "#f5a2d8"], ["#a8f4e4", "#8ab6ff"],
      ["#ffb2cf", "#d59eff"], ["#d9f78f", "#f6a5dc"], ["#e4b0ff", "#9fd8ff"]],
    stem: "#cbc5f3", glow: "#55f0ff", spot: "#fdf6ff",
    leaf: ["#7fe3c9", "#c9a6ff"], bulb: [["#ffb2e6", "#8ff4ff"], ["#f6ea8a", "#ffa6d6"], ["#c8a2ff", "#8ff2e4"]],
    stalk: "#9fd9c4", reed: ["#a9d8f5", "#e7b8ff"],
  },
  moonlight: {
    caps: [["#a8ecff", "#5d86ff"], ["#c9f8ff", "#82d2ff"], ["#a9b7ff", "#7c68ff"], ["#9ff5ea", "#59a8ff"]],
    stem: "#b7d5f6", glow: "#6ef7ff", spot: "#f2fbff",
    leaf: ["#79c9f2", "#a7a3ff"], bulb: [["#c9f8ff", "#7ccfff"], ["#b8c4ff", "#7fe8ff"]],
    stalk: "#93b9e8", reed: ["#a9c4f2", "#b9f2ff"],
  },
  toxic: {
    caps: [["#dcff6c", "#3fdb8b"], ["#b4ff5c", "#27c79f"], ["#f2ff8a", "#7ce86a"], ["#9cf7c4", "#5fd05a"]],
    stem: "#d6f0c6", glow: "#9dff57", spot: "#fbfff2",
    leaf: ["#5fd05a", "#d7ff6a"], bulb: [["#eaff8a", "#3fdb8b"], ["#b4ff5c", "#7cf7d0"]],
    stalk: "#8fd68a", reed: ["#a7e39a", "#e9ff9a"],
  },
  ember: {
    caps: [["#ffb46b", "#ff5d7b"], ["#ffd37a", "#ff7a52"], ["#ff9fb0", "#ff6a3d"], ["#ffe39a", "#ff9a4d"]],
    stem: "#f3d6c4", glow: "#ffae42", spot: "#fff6ec",
    leaf: ["#e0794a", "#ffcf7a"], bulb: [["#ffe39a", "#ff6a3d"], ["#ffb2a0", "#ffd37a"]],
    stalk: "#c99a6c", reed: ["#e6b48f", "#ffd9a0"],
  },
};

export type Item = Record<string, any>;

export const DEFAULTS: Record<string, Item> = {
  mushroom: { kind: "mushroom", seed: 7, count: 14, spread: 0.32, depth: 0.6, size: 0.55, sizeVariety: 0.75,
    heightVariety: 0.35, lean: 0.6, bend: 0.5, dome: 0.42, domeVariety: 0.8, flare: 0.1, flareVariety: 0.7, capVariety: 0.6,
    separation: 1.0, tilt: 0.4, spots: 0.7, spotSize: 1.0, glow: 1.0, palette: "pastel", mound: 0.5 },
  lantern: { kind: "lantern", seed: 7, count: 5, spread: 0.45, depth: 0.6, size: 0.7, sizeVariety: 0.45, arch: 0.6,
    bulbSize: 1.0, bulbLength: 1.3, ribs: 8, leaves: 3, glow: 1.0, palette: "pastel" },
  fern: { kind: "fern", seed: 7, count: 2, spread: 0.5, depth: 0.6, size: 0.5, sizeVariety: 0.35, fronds: 9,
    tilt: 0.55, droop: 0.5, curl: 0.3, leaflets: 14, width: 1.0, glow: 1.0, palette: "pastel" },
  reed: { kind: "reed", seed: 7, count: 3, spread: 0.45, depth: 0.6, size: 0.7, sizeVariety: 0.35, blades: 11,
    lean: 0.35, width: 1.0, orbs: 0.4, orbSize: 1.0, glow: 1.0, palette: "pastel" },
  grove: { kind: "grove", seed: 7, mushrooms: 12, lanterns: 3, ferns: 2, reeds: 2, size: 0.55, width: 1.0, depth: 0.6,
    dome: 0.42, flare: 0.1, capVariety: 0.6, tilt: 0.4, spots: 0.7, glow: 1.0, palette: "pastel", mound: 0.5 },
};

// [key, label, min, max, step] per patch kind, as the web generator's sliders.
export type Field = readonly [string, string, number, number, number];
export const PATCH_FIELDS: Record<string, readonly Field[]> = {
  mushroom: [["count", "Count", 1, 40, 1], ["spread", "Spread", 0.04, 1, 0.01], ["depth", "Depth", 0.15, 1, 0.01],
    ["size", "Size", 0.12, 1.6, 0.01], ["sizeVariety", "Size Variety", 0, 1, 0.01], ["heightVariety", "Height Variety", 0, 1, 0.01],
    ["lean", "Lean", 0, 1.3, 0.01], ["bend", "Bend", 0, 1.5, 0.01], ["capVariety", "Cap Variety", 0, 1, 0.01],
    ["dome", "Dome", 0, 1, 0.01], ["domeVariety", "Dome Variety", 0, 1, 0.01],
    ["flare", "Flare", -1, 1, 0.01], ["flareVariety", "Flare Variety", 0, 1, 0.01], ["separation", "Fan Out", 0, 1.4, 0.01],
    ["tilt", "Cap Tilt", 0, 1, 0.01], ["spots", "Spots", 0, 1.5, 0.01], ["spotSize", "Spot Size", 0.3, 2, 0.01],
    ["glow", "Glow", 0, 2.5, 0.01], ["mound", "Mound", 0, 1.5, 0.01]],
  lantern: [["count", "Count", 1, 16, 1], ["spread", "Spread", 0.05, 1.5, 0.01], ["depth", "Depth", 0.15, 1, 0.01],
    ["size", "Height", 0.2, 1.6, 0.01], ["sizeVariety", "Height Variety", 0, 1, 0.01], ["arch", "Arch", 0, 1.2, 0.01],
    ["bulbSize", "Bulb Size", 0.4, 2, 0.01], ["bulbLength", "Bulb Length", 0.6, 2.2, 0.01], ["ribs", "Ribs", 3, 16, 1],
    ["leaves", "Leaves", 0, 6, 1], ["glow", "Glow", 0, 2.5, 0.01]],
  fern: [["count", "Count", 1, 8, 1], ["spread", "Spread", 0.05, 1.5, 0.01], ["depth", "Depth", 0.15, 1, 0.01],
    ["size", "Frond Length", 0.15, 1.2, 0.01], ["sizeVariety", "Size Variety", 0, 1, 0.01], ["fronds", "Fronds", 3, 16, 1],
    ["tilt", "Upright", 0, 1, 0.01], ["droop", "Droop", 0, 1.2, 0.01], ["curl", "Fiddleheads", 0, 1, 0.01],
    ["leaflets", "Leaflets", 4, 26, 1], ["width", "Leaflet Width", 0.3, 2, 0.01], ["glow", "Glow", 0, 2.5, 0.01]],
  reed: [["count", "Count", 1, 10, 1], ["spread", "Spread", 0.05, 1.5, 0.01], ["depth", "Depth", 0.15, 1, 0.01],
    ["size", "Height", 0.15, 1.6, 0.01], ["sizeVariety", "Height Variety", 0, 1, 0.01], ["blades", "Blades", 3, 24, 1],
    ["lean", "Lean", 0, 1.2, 0.01], ["width", "Blade Width", 0.3, 2.5, 0.01], ["orbs", "Seed Pods", 0, 1, 0.01],
    ["orbSize", "Pod Size", 0.4, 2, 0.01], ["glow", "Glow", 0, 2.5, 0.01]],
  grove: [["mushrooms", "Mushrooms", 0, 30, 1], ["lanterns", "Lantern Blooms", 0, 10, 1], ["ferns", "Ferns", 0, 6, 1],
    ["reeds", "Reeds", 0, 6, 1], ["size", "Size", 0.2, 1.4, 0.01], ["width", "Width", 0.3, 2.5, 0.01],
    ["depth", "Depth", 0.15, 1, 0.01], ["capVariety", "Cap Variety", 0, 1, 0.01], ["dome", "Cap Dome", 0, 1, 0.01],
    ["flare", "Cap Flare", -1, 1, 0.01], ["tilt", "Cap Tilt", 0, 1, 0.01], ["spots", "Spots", 0, 1.5, 0.01],
    ["glow", "Glow", 0, 2.5, 0.01], ["mound", "Mound", 0, 1.5, 0.01]],
};

// Fields that change shape: an edit to any of them locks the item in the solver.
const SHAPE_KEYS = new Set(["x", "z", "height", "stemRadius", "lean", "dir", "bend", "capRadius", "dome", "flare",
  "capTilt", "peak", "umbo", "wave", "waves", "spots", "spotSize", "arch", "stalkRadius", "bulbRadius", "bulbLength", "ribs", "leaves", "leafLength",
  "length", "fronds", "tilt", "droop", "curl", "leaflets", "width", "rot", "blades", "orbs", "orbSize"]);

// ------------------------------------------------------------------ ground

// The ground's height under a point of the patch (patch frame, y up):
// `at(x, z)` is the height, or null where there is no ground (off the rock's
// edge, over a drop). Flat ground is the original's y = 0.
export class Ground {
  constructor(private readonly fn: ((x: number, z: number) => number | null) | null = null) {}
  static flat(): Ground {
    return new Ground(null);
  }
  at(x: number, z: number): number | null {
    return this.fn === null ? 0.0 : this.fn(x, z);
  }
  // The height, or `fallback` where there is none: a part of a plant out
  // over a drop keeps its plant's footing.
  under(x: number, z: number, fallback: number): number {
    const v = this.at(x, z);
    return v === null ? fallback : v;
  }
}

// The ground the patch is grown on (glowflora.py's module global; the grower
// sets it around a growth and puts flat ground back).
let GROUND = Ground.flat();
export function setGround(g: Ground): void {
  GROUND = g;
}

// The height a plant based at (x, z) stands on; off the host, the root's.
function foot(x: number, z: number): number {
  let v = GROUND.at(x, z);
  if (v === null) v = GROUND.at(0.0, 0.0);
  return v === null ? 0.0 : v;
}

function under(x: number, z: number, base: number): number {
  return GROUND.under(x, z, base);
}

// ------------------------------------------------------------------ wind

function windPhase(it: Item): number {
  return it.x * 1.2 + it.z * 0.4;
}

const AMP: Record<string, number> = { mushroom: 0.045, lantern: 0.05, fern: 0.05, reed: 0.06 };

function swayAmp(it: Item): number {
  const s = it.kind === "mushroom" || it.kind === "lantern" || it.kind === "reed" ? it.height : it.length;
  return s * AMP[it.kind];
}

// ------------------------------------------------------------------ geometry builder

export interface Detail {
  stemR: number;
  stemL: number;
  capSeg: number;
  top: number;
  under: number;
  spotSeg: number;
  spots: boolean;
  ribbon: number;
  tubeR: number;
  lathe: number;
}

export const DETAIL: readonly Detail[] = [
  { stemR: 12, stemL: 18, capSeg: 40, top: 10, under: 6, spotSeg: 8, spots: true, ribbon: 1, tubeR: 6, lathe: 24 },
  { stemR: 9, stemL: 11, capSeg: 26, top: 7, under: 4, spotSeg: 6, spots: true, ribbon: 0.6, tubeR: 5, lathe: 16 },
  { stemR: 6, stemL: 6, capSeg: 14, top: 4, under: 2, spotSeg: 0, spots: false, ribbon: 0.35, tubeR: 4, lathe: 10 },
];
type G4 = readonly [number, number, number, number];
const NOGILL: G4 = [0.0, 0.0, 0.0, 0.0];
const STEMGILL: G4 = [0.0, 0.0, -1.0, 0.0];

// A vertex's colour, glow, gill and sway.
type Attr = readonly [C3, C3, G4, G4];

// The patch's mesh as flat arrays: position (3), colour (3), glow (3), gill
// (4), sway (4) a vertex, and triangles.
export class GeoBuilder {
  readonly p: number[] = [];
  readonly c: number[] = [];
  readonly g: number[] = [];
  readonly gi: number[] = [];
  readonly s: number[] = [];
  readonly i: number[] = [];

  get count(): number {
    return this.p.length / 3;
  }

  v(p: V3, a: Attr): number {
    this.p.push(p.x, p.y, p.z);
    const [c, g, gi, s] = a;
    this.c.push(c[0], c[1], c[2]);
    this.g.push(g[0], g[1], g[2]);
    this.gi.push(gi[0], gi[1], gi[2], gi[3]);
    this.s.push(s[0], s[1], s[2], s[3]);
    return this.p.length / 3 - 1;
  }

  tri(a: number, b: number, c: number): void {
    this.i.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.i.push(a, b, c, a, c, d);
  }

  tube(pts: V3[], radii: number[], nR: number, attr: (k: number, a: number) => Attr, capEnd = false): void {
    const n = pts.length;
    const tans: V3[] = [];
    for (let k = 0; k < n; k++) tans.push(pts[Math.min(n - 1, k + 1)].sub(pts[Math.max(0, k - 1)]).normalized());
    let N = basisFrom(tans[0])[0];
    const rings: number[][] = [];
    for (let k = 0; k < n; k++) {
      if (k > 0) N = N.quat(unitQuat(tans[k - 1], tans[k]));
      const B = tans[k].cross(N).normalized();
      const Nn = B.cross(tans[k]).normalized();
      const ring: number[] = [];
      for (let j = 0; j < nR; j++) {
        const a = (j / nR) * TAU;
        const pos = pts[k].adds(Nn, Math.cos(a) * radii[k]).adds(B, Math.sin(a) * radii[k]);
        ring.push(this.v(pos, attr(k, a)));
      }
      rings.push(ring);
    }
    for (let k = 0; k < n - 1; k++) {
      for (let j = 0; j < nR; j++) {
        const j2 = (j + 1) % nR;
        this.quad(rings[k][j], rings[k][j2], rings[k + 1][j2], rings[k + 1][j]);
      }
    }
    if (capEnd) {
      const tip = this.v(pts[n - 1].adds(tans[n - 1], radii[n - 1] * 0.8), attr(n - 1, 0));
      for (let j = 0; j < nR; j++) this.tri(rings[n - 1][j], rings[n - 1][(j + 1) % nR], tip);
    }
  }

  lathe(
    toW: (x: number, y: number, z: number) => V3,
    prof: readonly { r: number; y: number }[],
    S: number,
    attr: (i: number, a: number) => Attr,
    poleTop: number | null = null,
    poleBottom: number | null = null,
    rMul: ((i: number, a: number) => number) | null = null,
    yAdd: ((i: number, a: number) => number) | null = null,
  ): void {
    const rings: number[][] = [];
    for (let i = 0; i < prof.length; i++) {
      const pr = prof[i];
      const ring: number[] = [];
      for (let j = 0; j < S; j++) {
        const a = (j / S) * TAU;
        const rr = pr.r * (rMul ? rMul(i, a) : 1);
        ring.push(this.v(toW(rr * Math.cos(a), pr.y + (yAdd ? yAdd(i, a) : 0), rr * Math.sin(a)), attr(i, a)));
      }
      rings.push(ring);
    }
    if (poleTop !== null) {
      const pole = this.v(toW(0, poleTop, 0), attr(-1, 0));
      for (let j = 0; j < S; j++) this.tri(pole, rings[0][(j + 1) % S], rings[0][j]);
    }
    for (let k = 0; k < rings.length - 1; k++) {
      for (let j = 0; j < S; j++) {
        const j2 = (j + 1) % S;
        this.quad(rings[k][j], rings[k][j2], rings[k + 1][j2], rings[k + 1][j]);
      }
    }
    if (poleBottom !== null) {
      const pole = this.v(toW(0, poleBottom, 0), attr(prof.length, 0));
      const last = rings[rings.length - 1];
      for (let j = 0; j < S; j++) this.tri(last[j], last[(j + 1) % S], pole);
    }
  }

  ribbon(C: V3[], S: V3[], W: number[], attr: (k: number, j: number) => Attr): void {
    for (let side = 0; side < 2; side++) {
      const rows = C.map((c, k) => [-1, 0, 1].map((j) => this.v(c.adds(S[k], j * W[k]), attr(k, j))));
      for (let k = 0; k < C.length - 1; k++) {
        for (let j = 0; j < 2; j++) {
          const a = rows[k][j], b = rows[k][j + 1], c = rows[k + 1][j + 1], d = rows[k + 1][j];
          if (side === 0) this.quad(a, b, c, d);
          else this.quad(a, d, c, b);
        }
      }
    }
  }
}

// ------------------------------------------------------------------ mushroom

interface CapProfile {
  R: number;
  lip: number;
  yRim: number;
  top: (u: number) => number;
  waveAmp: number;
  waveAt: (u: number, a: number) => number;
}

function capProfile(m: Item): CapProfile {
  const R = m.capRadius;
  const lip = R * (0.06 + 0.04 * m.dome);
  const yRim = R * m.flare * 0.38;
  const yTopC = Math.max(R * (0.14 + 0.66 * m.dome), lip * 1.7, yRim + R * 0.05);
  const k = 1 - 0.5 * m.dome;
  const peak = clamp(m.peak || 0, 0, 1), umbo = clamp(m.umbo || 0, 0, 1);
  const coneTop = yTopC + peak * R * 0.5;
  const top = (u: number): number => {
    const rnd = yRim + (yTopC - yRim) * Math.pow(Math.max(0, 1 - u * u), k);
    const cone = yRim + (coneTop - yRim) * Math.pow(Math.max(0, 1 - Math.sqrt(u * u + 0.0025)) / 0.95, 1.15);
    return lerp(rnd, cone, peak) + umbo * R * 0.16 * Math.exp(-Math.pow(u / 0.2, 2));
  };
  const waveAmp = clamp(m.wave || 0, 0, 1) * R * 0.11;
  const waves = Math.max(3, jround(m.waves || 6));
  const phase = m.phase || 0;
  const waveAt = (u: number, a: number): number => (waveAmp ? waveAmp * Math.pow(clamp(u, 0, 1), 3) * Math.sin(waves * a + phase) : 0);
  return { R, lip, yRim, top, waveAmp, waveAt };
}

type Range = number | readonly [number, number];
interface CapStyle {
  dome: Range;
  flare: Range;
  peak: Range;
  umbo: Range;
  wave: Range;
  scale: number;
}
const CAP_STYLES: Record<string, CapStyle> = {
  dome: { dome: [0.45, 0.85], flare: [-0.2, 0.15], peak: 0, umbo: 0, wave: 0, scale: 1.0 },
  parasol: { dome: [0.06, 0.2], flare: [0.0, 0.18], peak: 0, umbo: [0, 0.35], wave: 0, scale: 1.2 },
  cone: { dome: [0.35, 0.65], flare: [-0.25, 0.05], peak: [0.55, 1], umbo: 0, wave: 0, scale: 0.85 },
  funnel: { dome: [0.04, 0.18], flare: [0.55, 0.95], peak: 0, umbo: 0, wave: [0, 0.3], scale: 1.0 },
  umbo: { dome: [0.12, 0.32], flare: [0.0, 0.25], peak: 0, umbo: [0.6, 1.0], wave: 0, scale: 1.05 },
  wavy: { dome: [0.18, 0.42], flare: [0.05, 0.35], peak: 0, umbo: 0, wave: [0.45, 0.9], scale: 1.05 },
};
const MAX_TIP = 0.95; // caps never tip further than ~54 degrees from upright

// Everything about a mushroom's shape that geometry and collisions share.
class MushroomFrame {
  readonly out: V3;
  readonly f: number;
  readonly P0: V3;
  readonly P3: V3;
  readonly ctrl: [V3, V3, V3, V3];
  readonly prof: CapProfile;
  readonly topR: number;
  readonly X: V3;
  readonly Y: V3;
  readonly Z: V3;
  readonly T0: V3;
  readonly rs: number;
  readonly yU0: number;
  readonly stemRadius: number;

  constructor(m: Item) {
    const out = (this.out = new V3(Math.cos(m.dir), 0, Math.sin(m.dir)));
    const kAxis = UP.cross(out).normalized();
    const Dtop = UP.axisAngle(kAxis, clamp(m.lean, 0, 1.45));
    const f = (this.f = 0.55 - 0.15 * m.bend);
    const chord = UP.axisAngle(kAxis, clamp(m.lean * f, 0, 1.4));
    const P0 = (this.P0 = new V3(m.x, foot(m.x, m.z) - 0.02, m.z));
    const P3 = (this.P3 = P0.adds(chord, m.height));
    const P1 = P0.adds(UP, m.height * 0.38 * (1 - 0.35 * m.bend)).adds(out, -m.height * 0.04 * m.bend);
    const P2 = P3.adds(Dtop, -m.height * (0.22 + 0.3 * m.bend));
    this.ctrl = [P0, P1, P2, P3];
    const prof = (this.prof = capProfile(m));
    const topR = (this.topR = m.stemRadius * 0.62);
    const A = Dtop.axisAngle(kAxis, m.capTilt).normalized();
    [this.X, this.Y, this.Z] = basisFrom(A);
    this.T0 = P3.adds(A, -prof.lip * 0.3);
    this.rs = topR * 1.05;
    this.yU0 = prof.yRim - prof.lip;
    this.stemRadius = m.stemRadius;
  }

  curve(t: number): V3 {
    return bezier(this.ctrl[0], this.ctrl[1], this.ctrl[2], this.ctrl[3], t);
  }

  radiusAt(t: number): number {
    const rad = this.stemRadius * (1 - 0.38 * t + 0.6 * Math.exp(-Math.pow(t / 0.07, 2)) + 0.1 * Math.exp(-Math.pow((t - 0.2) / 0.12, 2)));
    return lerp(rad, this.topR * 1.25, smooth(0.86, 1, t));
  }

  toW = (lx: number, ly: number, lz: number): V3 => {
    const X = this.X, Y = this.Y, Z = this.Z, T = this.T0;
    return new V3(T.x + X.x * lx + Y.x * ly + Z.x * lz, T.y + X.y * lx + Y.y * ly + Z.y * lz, T.z + X.z * lx + Y.z * ly + Z.z * lz);
  };
}

function underY(F: MushroomFrame, r: number): number {
  const R = F.prof.R;
  if (r >= R * 0.985) return F.yU0;
  if (r <= F.rs) return 0;
  const w = (R * 0.985 - r) / (R * 0.985 - F.rs);
  return F.yU0 * Math.pow(1 - w, 0.75);
}

function genMushrooms(p: Item, r: () => number, pal: Palette, n: number, offset: readonly [number, number] = [0.0, 0.0]): Item[] {
  const sizes: number[] = [];
  for (let q = 0; q < n; q++) sizes.push(1 - p.sizeVariety * 0.78 * Math.pow(r(), 0.85));
  sizes.sort((a, b) => b - a);
  const bases: [number, number, number][] = [];
  const items: Item[] = [];
  for (let i = 0; i < sizes.length; i++) {
    const sF = sizes[i];
    const height = p.size * (0.22 + 0.9 * Math.pow(sF, 1.25)) * (1 + p.heightVariety * (r() * 2 - 1) * 0.5);
    const capRadius = p.size * 0.36 * (0.38 + 0.62 * sF) * (0.85 + 0.3 * r());
    const footR = capRadius * 0.17 * 1.65 + 0.004;
    let ang = 0.0, dist = 0.0, x = 0.0, z = 0.0;
    for (let tries = 0; tries < 40; tries++) {
      ang = r() * TAU;
      dist = p.spread * Math.sqrt(r()) * (i === 0 ? 0.15 : 0.3 + 0.7 * (1 - sF * 0.6)) * (1 + tries * 0.04);
      x = Math.cos(ang) * dist + offset[0];
      z = Math.sin(ang) * dist * p.depth + (0.5 - sF) * p.spread * p.depth * 0.9 + offset[1];
      if (bases.every((q) => hypot(q[0] - x, q[1] - z) > q[2] + footR)) break;
    }
    bases.push([x, z, footR]);
    const outward = p.spread > 1e-4 ? clamp(dist / p.spread, 0, 1) : 0;
    const pair = pal.caps[Math.floor(r() * pal.caps.length)];
    const flip = r() < 0.5;
    const v = clamp(p.capVariety ?? 0.6, 0, 1);
    const names = Object.keys(CAP_STYLES);
    const weights = names.map((nm) => (nm === "dome" ? 1 : v * 0.5));
    let pick = r() * weights.reduce((a, b) => a + b, 0);
    let style = "dome";
    for (let q = 0; q < names.length; q++) {
      pick -= weights[q];
      if (pick <= 0) {
        style = names[q];
        break;
      }
    }
    const st = CAP_STYLES[style];
    const val = (x_: Range): number => (typeof x_ === "number" ? x_ : lerp(x_[0], x_[1], r()));
    let flare = clamp(val(st.flare) + (p.flare - 0.1) * 0.8 + (r() * 2 - 1) * p.flareVariety * 0.15, -1, 1);
    if (flare < -0.4) flare = -0.4 + (flare + 0.4) * 0.35;
    const shape: Item = {};
    shape.dome = r4(clamp(val(st.dome) + (p.dome - 0.42) * 0.8 + (r() * 2 - 1) * p.domeVariety * 0.12, 0.03, 1));
    shape.flare = r4(flare);
    shape.peak = r4(val(st.peak));
    shape.umbo = r4(val(st.umbo));
    shape.wave = r4(val(st.wave));
    shape.waves = jround(lerp(5, 9, r()));
    shape.style = style;
    const it: Item = { kind: "mushroom", x: r4(x), z: r4(z), height: r4(height) };
    it.stemRadius = r4(capRadius * (0.11 + 0.06 * r()));
    it.lean = r4(clamp(p.lean * (0.2 + 0.95 * outward) * (0.6 + 0.8 * r()) + (1 - sF) * p.lean * 0.5, 0, 1.05));
    it.dir = r4(Math.atan2(Math.sin(ang) * p.depth, Math.cos(ang)) + (r() - 0.5) * 0.9);
    it.bend = r4(p.bend * (0.5 + r()));
    it.capRadius = r4(capRadius * st.scale);
    Object.assign(it, shape);
    it.capTilt = r4(p.tilt * (0.25 + r() * 1.1));
    it.capColorA = jitterHex(flip ? pair[1] : pair[0], r, 0.05);
    it.capColorB = jitterHex(flip ? pair[0] : pair[1], r, 0.05);
    it.stemColor = jitterHex(pal.stem, r, 0.04);
    it.glowColor = jitterHex(pal.glow, r, 0.03);
    it.spotColor = pal.spot;
    it.glow = r4(p.glow * (0.8 + 0.4 * r()));
    it.gills = jround(lerp(26, 46, r()));
    it.spots = r4(p.spots * (0.6 + 0.6 * r()));
    it.spotSize = r4(p.spotSize);
    it.spotSeed = Math.floor(r() * 1e9);
    it.phase = r4(r() * TAU);
    items.push(it);
  }
  if (p.separation > 0) separateCaps(items, p.separation, 40, p.depth);
  for (const m of items) {
    // A sidescroller sees the patch from +z: caps do not flatten out toward the camera.
    const fwd = Math.max(0, Math.sin(m.dir));
    m.lean = r4(Math.min(m.lean, 1.05 - 0.35 * fwd));
    m.capTilt = r4(m.capTilt * (1 - 0.65 * fwd));
    // The cap's whole tip (lean + tilt) stays within MAX_TIP of upright.
    m.capTilt = r4(clamp(m.capTilt, -0.6 * m.lean, MAX_TIP - m.lean));
  }
  return items;
}

function separateCaps(lst: Item[], strength = 1.0, iterations = 40, depth = 1): Item[] {
  const caps = lst.map((m) => {
    const F = new MushroomFrame(m);
    return { m, f: F.f, base: F.P0.copy(), p: F.P3.copy() };
  });
  for (let it = 0; it < iterations; it++) {
    let moved = false;
    for (let i = 0; i < caps.length; i++) {
      for (let j = i + 1; j < caps.length; j++) {
        const A = caps[i], B = caps[j];
        const minD = (A.m.capRadius + B.m.capRadius) * strength;
        const d = A.p.sub(B.p);
        let dv = new V3(d.x, d.y * 1.6, d.z);
        const ln = dv.length();
        if (ln >= minD) continue;
        moved = true;
        if (ln < 1e-5) dv.set(Math.cos(i * 2.4), 0.3, Math.sin(i * 2.4));
        dv = dv.normalized();
        dv.z *= depth;
        const push = (minD - ln) * 0.5;
        const wa = B.m.capRadius / (A.m.capRadius + B.m.capRadius);
        A.p = A.p.adds(dv, push * wa);
        B.p = B.p.adds(dv, -push * (1 - wa));
      }
    }
    for (const c of caps) c.p.y = Math.max(c.p.y, c.base.y + 0.02 + c.m.capRadius * 0.9 + 0.02);
    if (!moved) break;
  }
  for (const c of caps) setMushroomTop(c.m, c.p);
  return lst;
}

function setMushroomTop(m: Item, top: V3): void {
  const base = new V3(m.x, foot(m.x, m.z) - 0.02, m.z);
  const v = top.sub(base);
  const ln = Math.max(v.length(), 0.03);
  const ang = Math.acos(clamp(v.y / ln, -1, 1));
  const f = 0.55 - 0.15 * m.bend;
  m.height = r4(ln);
  m.lean = r4(clamp(ang / f, 0, 1.1));
  if (hypot(v.x, v.z) > 1e-4) m.dir = r4(Math.atan2(v.z, v.x));
  if (m.capTilt > MAX_TIP - m.lean) m.capTilt = r4(MAX_TIP - m.lean);
}

function mushroomGeometry(m: Item, D: Detail, b: GeoBuilder): void {
  const F = new MushroomFrame(m);
  const glowC = col(m.glowColor), stemC = col(m.stemColor), capA = col(m.capColorA), capB = col(m.capColorB);
  const spotC = col(m.spotColor || "#ffffff");
  const amp = swayAmp(m), wp = windPhase(m);
  const glow = m.glow, phase = m.phase;
  const SW = (hf: number): G4 => [wp, amp, hf, phase];

  // stem
  const nL = D.stemL;
  const pts: V3[] = [], radii: number[] = [];
  for (let k = 0; k <= nL; k++) {
    const t = k / nL;
    pts.push(F.curve(t));
    radii.push(F.radiusAt(t) * (1 + 0.05 * Math.sin(t * 11 + phase * 3)));
  }
  b.tube(pts, radii, D.stemR, (k, a) => {
    const t = k / nL;
    const stripe = 1 + 0.08 * Math.sin(a * 7 + t * 4 + phase);
    const cc = cmul(clerp(stemC, glowC, 0.18 * t * t), stripe * (0.9 + 0.1 * t));
    const g = cadd(cmul(glowC, glow * (0.02 + 0.36 * Math.pow(t, 2.2))), cmul(stemC, 0.1 * glow));
    return [cc, g, STEMGILL, SW(t)];
  });
  // cap
  const pr_ = F.prof;
  const R = pr_.R, lip = pr_.lip, yRim = pr_.yRim, top = pr_.top;
  const profile: { r: number; y: number; kind: string; w: number }[] = [];
  for (let i = 1; i <= D.top; i++) {
    const u = Math.pow(i / D.top, 0.9);
    profile.push({ r: R * u, y: top(u), kind: "top", w: u });
  }
  profile.push({ r: R * 1.015, y: yRim - lip * 0.5, kind: "lip", w: 1 });
  for (let i = 0; i <= D.under; i++) {
    const w = i / D.under;
    profile.push({ r: lerp(R * 0.985, F.rs, w), y: F.yU0 * Math.pow(1 - w, 0.75), kind: "under", w });
  }
  const capSelf = (cc: C3): C3 => cmul(cc, 0.2 * glow);
  const capAttr = (i: number, a: number): Attr => {
    if (i < 0) return [capA, capSelf(capA), NOGILL, SW(1)];
    const pr = profile[i];
    if (pr.kind === "top") {
      const mott = 1 + 0.05 * Math.sin(a * 5 + pr.w * 9 + phase) * Math.sin(a * 3 - pr.w * 5);
      const cc = cmul(clerp(capA, capB, smooth(0.05, 1, pr.w)), mott);
      return [cc, cadd(capSelf(cc), cmul(glowC, glow * 0.3 * Math.pow(pr.w, 7))), NOGILL, SW(1)];
    }
    if (pr.kind === "lip") {
      const cc = clerp(capB, WHITE, 0.25);
      return [cc, cadd(capSelf(cc), cmul(glowC, glow * 0.45)), NOGILL, SW(1)];
    }
    const cc = clerp(clerp(glowC, WHITE, 0.55), capB, 0.2);
    return [cc, cmul(glowC, glow * (0.22 + 0.42 * pr.w)), [Math.cos(a), Math.sin(a), 0.05 + 0.95 * pr.w, m.gills], SW(1)];
  };
  b.lathe(F.toW, profile, D.capSeg, capAttr, top(0), null, null, (i, a) => pr_.waveAt(profile[i].r / R, a));
  // spots
  if (D.spots && m.spots > 0) {
    const sr = rng(m.spotSeed || 1);
    const want = jround(m.spots * 26);
    const placed: [number, number, number, number, number][] = [];
    const uMin = 0.1, uMax = 0.9;
    let tries = 0;
    while (tries < want * 12 && placed.length < want) {
      tries += 1;
      const u = Math.sqrt(sr() * (uMax * uMax - uMin * uMin) + uMin * uMin);
      const a = sr() * TAU;
      const rS = R * lerp(0.035, 0.085, Math.pow(sr(), 1.6)) * m.spotSize * (1.15 - 0.4 * u);
      const px = R * u * Math.cos(a), pz = R * u * Math.sin(a);
      if (placed.some((q) => hypot(q[0] - px, q[1] - pz) < (q[2] + rS) * 1.35)) continue;
      placed.push([px, pz, rS, u, a]);
    }
    const seg = D.spotSeg;
    const ringC = clerp(spotC, glowC, 0.45);
    const gS = cmul(spotC, 0.22 * glow);
    const S = (u: number, a: number): V3 => new V3(R * u * Math.cos(a), top(u) + pr_.waveAt(u, a), R * u * Math.sin(a));
    const ringAttr: Attr = [ringC, cmul(ringC, 0.25 * glow), NOGILL, SW(1)];
    const spotAttr: Attr = [spotC, gS, NOGILL, SW(1)];
    for (const [, , sR, sU, sA] of placed) {
      const du = 0.01, da = 0.01;
      const dU = S(Math.min(1, sU + du), sA).sub(S(Math.max(0, sU - du), sA));
      const dA = S(sU, sA + da).sub(S(sU, sA - da));
      let nl = dA.cross(dU).normalized();
      if (nl.y < 0) nl = nl.neg();
      const nW = F.X.mul(nl.x).adds(F.Y, nl.y).adds(F.Z, nl.z).normalized();
      const sp0 = S(sU, sA);
      const base = F.toW(sp0.x, sp0.y, sp0.z);
      const [fX, fY, fZ] = basisFrom(nW);
      const h = sR * 0.38;
      const toW = (lx: number, ly: number, lz: number): V3 => base.adds(fX, lx).adds(fY, ly).adds(fZ, lz);
      b.lathe(toW, [{ r: sR * 0.62, y: h * 0.72 }, { r: sR, y: -h * 0.25 }], seg, (i) => (i === 1 ? ringAttr : spotAttr), h);
    }
  }
}

function mushroomShape(m: Item): Shape {
  const F = new MushroomFrame(m);
  const pr_ = F.prof;
  const R = pr_.R, lip = pr_.lip, yRim = pr_.yRim, top = pr_.top;
  const topPad = m.spots > 0 ? 0.045 * R * m.spotSize : 0;
  const waveAmp = pr_.waveAmp, waveAt = pr_.waveAt;
  const inside = (p: V3, pad: number): boolean => {
    const v = p.sub(F.T0);
    const ly = v.dot(F.Y);
    const r = hypot(v.dot(F.X), v.dot(F.Z));
    if (r > R * 1.015 + pad) return false;
    const u = Math.min(r / R, 1);
    const wv = waveAmp * u * u * u;
    const yTop = top(u) + topPad + pad + wv;
    const yBot = (r <= F.rs ? 0 : underY(F, r)) - pad - wv;
    return yBot <= ly && ly <= yTop;
  };
  const cap = new Solid("cap", F.toW(0, (top(0) + F.yU0) * 0.5, 0), inside);
  const sp = Math.max(0.11 * R, 0.005);
  const pts: V3[] = [];
  let u = 0.0;
  while (u <= 1.0001) {
    const uu = Math.min(u, 1);
    const rr = R * uu;
    const nA = Math.max(1, Math.ceil((TAU * rr) / sp));
    for (let j = 0; j < nA; j++) {
      const a = (j / nA) * TAU;
      pts.push(F.toW(rr * Math.cos(a), top(uu) + topPad + waveAt(uu, a), rr * Math.sin(a)));
    }
    u += sp / R;
  }
  {
    const rr = R * 1.015;
    const nA = Math.ceil((TAU * rr) / sp);
    for (let j = 0; j < nA; j++) {
      const a = (j / nA) * TAU;
      pts.push(F.toW(rr * Math.cos(a), yRim - lip * 0.5 + waveAt(1, a), rr * Math.sin(a)));
    }
  }
  const span = R * 0.985 - F.rs;
  let w = 0.0;
  while (w <= 1.0001) {
    const ww = Math.min(w, 1);
    const rr = lerp(R * 0.985, F.rs, ww);
    const nA = Math.max(3, Math.ceil((TAU * rr) / sp));
    for (let j = 0; j < nA; j++) {
      const a = (j / nA) * TAU;
      pts.push(F.toW(rr * Math.cos(a), F.yU0 * Math.pow(1 - ww, 0.75) + waveAt(rr / R, a), rr * Math.sin(a)));
    }
    w += sp / Math.max(span, 1e-4);
  }
  const nT = clamp(Math.ceil(m.height / 0.01), 8, 120);
  const tp: V3[] = [], tr: number[] = [], tt: number[] = [];
  for (let k = 0; k <= nT; k++) {
    const t = k / nT;
    tp.push(F.curve(t));
    tr.push(F.radiusAt(t) * 1.06);
    tt.push(t);
  }
  const A = swayAmp(m);
  cap.w = A;
  return new Shape("mushroom", R, A, [cap], [new Samples("cap", pts, sp * 0.75, A)], [
    new Tube("stem", tp, tr, tt, tt.map((t) => A * t * t), true),
  ]);
}

// ------------------------------------------------------------------ lantern bloom

class LanternFrame {
  readonly out: V3;
  readonly B: V3;
  readonly R: number;
  readonly halfH: number;
  readonly neck: number;
  readonly drip: number;
  readonly reach: number;
  readonly tip: V3;
  readonly ctrl: [V3, V3, V3, V3];
  readonly bulbTop: V3;
  readonly stalkRadius: number;
  readonly leaves: [V3[], number[], V3][] = [];

  constructor(it: Item) {
    const out = (this.out = new V3(Math.cos(it.dir), 0, Math.sin(it.dir)));
    const base = foot(it.x, it.z);
    const B = (this.B = new V3(it.x, base - 0.02, it.z));
    const R = (this.R = it.bulbRadius);
    this.halfH = R * it.bulbLength;
    this.neck = 0.15 * R;
    this.drip = 0.25 * R;
    const reach = (this.reach = Math.max(it.arch * it.height * 0.5, R * 1.8 + 0.03));
    const H = it.height;
    const P1 = B.adds(UP, H * 0.8);
    const P2 = B.adds(out, reach).adds(UP, H * 1.0);
    const tip = (this.tip = B.adds(out, reach).adds(UP, H * 0.9));
    this.ctrl = [B, P1, P2, tip];
    this.bulbTop = tip.adds(UP, -this.neck);
    this.stalkRadius = it.stalkRadius;
    const L = Math.max(0, jround(it.leaves));
    for (let l = 0; l < L; l++) {
      const az = it.dir + Math.PI / Math.max(L, 1) + (l * TAU) / Math.max(L, 1) + (it.rot || 0);
      const o = new V3(Math.cos(az), 0, Math.sin(az));
      const side = new V3(-o.z, 0, o.x);
      const r0 = it.stalkRadius * 1.3 + 0.006;
      const n = 9;
      const C: V3[] = [], W: number[] = [];
      for (let k = 0; k <= n; k++) {
        const s = k / n;
        const d = r0 + it.leafLength * 0.85 * s;
        const c = new V3(it.x, 0, it.z).adds(o, d);
        c.y = under(c.x, c.z, base) + Math.max(0.012, it.leafLength * 0.42 * Math.sin(Math.PI * s * 0.85) * (1 - 0.3 * s) + 0.004);
        C.push(c);
        let w = it.leafLength * 0.13 * Math.pow(Math.sin(Math.PI * Math.min(1, s * 1.02 + 0.02)), 0.7);
        if (L >= 2) w = Math.min(w, d * Math.sin(Math.PI / L) * 0.85 - 0.002);
        W.push(Math.max(0.0008, w));
      }
      this.leaves.push([C, W, side]);
    }
  }

  curve(t: number): V3 {
    return bezier(this.ctrl[0], this.ctrl[1], this.ctrl[2], this.ctrl[3], t);
  }

  bulbProfile(v: number): number {
    return this.R * (0.18 + 0.82 * Math.pow(Math.sin(Math.PI * Math.pow(v, 0.85)), 0.9));
  }

  stalkR(t: number): number {
    return this.stalkRadius * lerp(1.3, 0.75, t);
  }
}

function fixLanternHeight(it: Item): void {
  const R = it.bulbRadius;
  const need = 0.045 + 0.25 * R + 2 * R * it.bulbLength + 0.15 * R;
  if (it.height * 0.9 < need) it.height = r4(need / 0.9 + 0.005);
}

function genLantern(p: Item, r: () => number, pal: Palette, x: number, z: number, sF = 1): Item {
  const pair = pal.bulb[Math.floor(r() * pal.bulb.length)];
  const it: Item = { kind: "lantern", x: r4(x), z: r4(z) };
  it.height = r4(p.size * (1 - p.sizeVariety * 0.6 * r()) * sF);
  it.arch = r4(clamp(p.arch * (0.7 + 0.6 * r()), 0, 1.2));
  it.dir = r4(r() * TAU);
  it.stalkRadius = r4(0.007 * (p.size / 0.7) * (0.85 + 0.3 * r()));
  it.bulbRadius = r4(0.045 * p.bulbSize * (p.size / 0.7) * (0.8 + 0.4 * r()));
  it.bulbLength = r4(p.bulbLength * (0.85 + 0.3 * r()));
  it.ribs = jround(p.ribs);
  it.leaves = jround(p.leaves);
  it.leafLength = r4(p.size * 0.28 * (0.8 + 0.4 * r()));
  it.rot = 0;
  it.stalkColor = jitterHex(pal.stalk, r, 0.04);
  it.bulbColorA = jitterHex(pair[0], r, 0.04);
  it.bulbColorB = jitterHex(pair[1], r, 0.04);
  it.glowColor = jitterHex(pal.glow, r, 0.03);
  it.glow = r4(p.glow * (0.85 + 0.3 * r()));
  it.phase = r4(r() * TAU);
  // Face the bulb sideways more than toward or away from the camera.
  it.dir = r4(Math.atan2(Math.sin(it.dir) * 0.45, Math.cos(it.dir)));
  fixLanternHeight(it);
  return it;
}

function lanternGeometry(it: Item, D: Detail, b: GeoBuilder): void {
  const F = new LanternFrame(it);
  const glowC = col(it.glowColor), stalkC = col(it.stalkColor), bA = col(it.bulbColorA), bB = col(it.bulbColorB);
  const amp = swayAmp(it), wp = windPhase(it);
  const glow = it.glow, phase = it.phase;
  const SW = (hf: number): G4 => [wp, amp, hf, phase];

  const n = jround(lerp(6, 22, D.ribbon));
  const pts: V3[] = [], radii: number[] = [];
  for (let k = 0; k <= n; k++) {
    pts.push(F.curve(k / n));
    radii.push(F.stalkR(k / n));
  }
  b.tube(pts, radii, Math.max(4, D.tubeR), (k) => [
    cmul(stalkC, 0.75 + (0.25 * k) / n),
    cadd(cmul(glowC, glow * 0.08 * Math.pow(k / n, 2)), cmul(stalkC, 0.06 * glow)),
    STEMGILL,
    SW(k / n),
  ]);
  // calyx: the little lobed cap the bulb hangs from
  const cTop = F.tip.adds(UP, 0.004);
  const calyx: Attr = [cmul(stalkC, 0.8), cmul(stalkC, 0.05), NOGILL, SW(1)];
  b.lathe(
    (lx, ly, lz) => new V3(cTop.x + lx, cTop.y + ly, cTop.z + lz),
    [{ r: F.R * 0.2, y: -F.neck * 0.3 }, { r: F.R * 0.38, y: -F.neck * 1.25 }],
    Math.max(6, Math.floor(D.lathe / 2)),
    () => calyx,
    0.002,
    null,
    (i, a) => (i === 1 ? 1 + 0.25 * Math.cos(a * 5) : 1),
  );
  // bulb
  const rings = jround(lerp(5, 13, D.ribbon));
  const prof: { r: number; y: number; v: number }[] = [];
  for (let i = 0; i <= rings; i++) prof.push({ r: F.bulbProfile(i / rings), y: (-2 * F.halfH * i) / rings, v: i / rings });
  const bt = F.bulbTop;
  const bulbAttr = (i: number, a: number): Attr => {
    const v = i < 0 ? 0 : i >= prof.length ? 1 : prof[i].v;
    const cc = clerp(bA, bB, smooth(0, 1, v));
    const g = cmul(clerp(cc, glowC, 0.45), glow * (0.45 + 0.4 * Math.sin(Math.PI * v)));
    return [cc, g, [Math.cos(a), Math.sin(a), 0.9, it.ribs], SW(1)];
  };
  b.lathe((lx, ly, lz) => new V3(bt.x + lx, bt.y + ly, bt.z + lz), prof, D.lathe, bulbAttr, 0, -2 * F.halfH - F.drip, (_i, a) => 1 + 0.06 * Math.cos(a * it.ribs));
  // leaves
  for (const [C, W, side] of F.leaves) {
    const lc = clerp(stalkC, bA, 0.15);
    const leafAttr = (k: number, j: number): Attr => {
      const s = k / (C.length - 1);
      const g = cmul(glowC, glow * (j === 0 ? 0.35 : 0.05) * (0.3 + 0.7 * s));
      return [cmul(lc, 0.7 + 0.3 * s), g, NOGILL, SW(0.12 * s)];
    };
    b.ribbon(C, C.map(() => side), W, leafAttr);
  }
}

function lanternShape(it: Item): Shape {
  const F = new LanternFrame(it);
  const nT = clamp(Math.ceil((it.height * 1.6) / 0.01), 10, 160);
  const tt: number[] = [];
  for (let k = 0; k <= nT; k++) tt.push(k / nT);
  const tp = tt.map((t) => F.curve(t));
  const tr = tt.map((t) => F.stalkR(t) * 1.05);
  const top = F.bulbTop, R = F.R, H2 = 2 * F.halfH;
  const inside = (p: V3, pad: number): boolean => {
    const v = (top.y - p.y) / H2;
    if (v < -(pad + F.neck * 1.3) / H2 || v > 1 + (F.drip + pad) / H2) return false;
    const rr = hypot(p.x - top.x, p.z - top.z);
    const prof = v < 0 ? R * 0.4 : v > 1 ? R * 0.2 : Math.max(F.bulbProfile(v), R * 0.2);
    return rr <= prof * 1.07 + pad;
  };
  const A = swayAmp(it);
  const bulb = new Solid("bulb", top.adds(UP, -F.halfH), inside, A);
  const sp = Math.max(0.15 * R, 0.004);
  const pts: V3[] = [];
  let v = 0.0;
  while (v <= 1.0001) {
    const rr = F.bulbProfile(Math.min(v, 1)) * 1.06;
    const nA = Math.max(3, Math.ceil((TAU * rr) / sp));
    for (let j = 0; j < nA; j++) {
      const a = (j / nA) * TAU;
      pts.push(new V3(top.x + rr * Math.cos(a), top.y - H2 * Math.min(v, 1), top.z + rr * Math.sin(a)));
    }
    v += sp / H2;
  }
  pts.push(new V3(top.x, top.y - H2 - F.drip, top.z));
  const tubes = [new Tube("stalk", tp, tr, tt, tt.map((t) => A * t * t))];
  F.leaves.forEach(([C, W], li) => {
    const n1 = C.length - 1;
    tubes.push(
      new Tube(
        `leaf${li}`,
        C.map((c) => c.copy()),
        W.map((w) => w + 0.0015),
        C.map((_c, k) => k / n1),
        C.map((_c, k) => A * Math.pow((0.12 * k) / n1, 2)),
        false,
        true,
      ),
    );
  });
  const s = new Shape("lantern", R * 2.2, A, [bulb], [new Samples("bulb", pts, sp * 0.75, A)], tubes);
  s.bulbBottom = top.y - H2 - F.drip;
  s.bulbX = top.x;
  s.bulbZ = top.z;
  return s;
}

// ------------------------------------------------------------------ fern

interface Frond {
  az: number;
  o: V3;
  pts: V3[];
  sArr: number[];
  Lf: number;
  curlAmt: number;
  leafLen: (k: number) => number;
  young: boolean;
}

function fernFronds(it: Item, segs = 24): [Frond[], number, V3] {
  const r = rng((Math.trunc(it.seed || 1) >>> 0));
  const Fn = Math.max(3, jround(it.fronds));
  const D = TAU / Fn;
  const crown = (0.035 * it.length) / 0.5 + 0.01;
  const C = new V3(it.x, foot(it.x, it.z), it.z);
  const fronds: Frond[] = [];
  for (let f = 0; f < Fn; f++) {
    const az = (it.rot || 0) + f * D + (r() - 0.5) * D * 0.25;
    const young = r() < it.curl;
    const Lf = it.length * (young ? 0.55 : 0.8 + 0.25 * r());
    const curlAmt = young ? 1 : 0.25 * r();
    const e0 = lerp(0.5, 1.4, it.tilt) + (r() - 0.5) * 0.25;
    const droop = it.droop * (0.8 + 0.4 * r());
    const o = new V3(Math.cos(az), 0, Math.sin(az));
    const pts: V3[] = [], sArr: number[] = [];
    let P = C.adds(o, crown * 0.7);
    P.y = under(P.x, P.z, C.y) + 0.015;
    const ds = Lf / segs;
    for (let k = 0; k <= segs; k++) {
      const s = k / segs;
      pts.push(P.copy());
      sArr.push(s);
      const e = e0 - droop * 1.9 * s - curlAmt * 6.0 * Math.pow(smooth(0.68, 1, s), 1.2);
      P = P.adds(o, Math.cos(e) * ds).adds(UP, Math.sin(e) * ds);
      const floor = under(P.x, P.z, C.y) + 0.015;
      if (P.y < floor) P.y = floor;
    }
    const halfWedge = (D * 0.75) / 2;
    const leafLen = (k: number): number => {
      const s = sArr[k];
      const p = pts[k];
      const hd = hypot(p.x - C.x, p.z - C.z);
      const lmax =
        it.width * Lf * 0.2 * Math.pow(Math.sin(Math.PI * clamp((s - 0.08) / 0.92, 0, 1)), 0.6) * (1 - 0.65 * curlAmt * smooth(0.6, 1, s));
      return Math.max(0, Math.min(lmax, hd * Math.sin(halfWedge) * 0.85 - 0.004));
    };
    fronds.push({ az, o, pts, sArr, Lf, curlAmt, leafLen, young });
  }
  return [fronds, crown, C];
}

function genFern(p: Item, r: () => number, pal: Palette, x: number, z: number, sF = 1): Item {
  const it: Item = { kind: "fern", x: r4(x), z: r4(z) };
  it.length = r4(p.size * (1 - p.sizeVariety * 0.5 * r()) * sF);
  it.fronds = jround(p.fronds);
  it.tilt = r4(clamp(p.tilt + (r() - 0.5) * 0.15, 0, 1));
  it.droop = r4(p.droop * (0.85 + 0.3 * r()));
  it.curl = r4(p.curl);
  it.leaflets = jround(p.leaflets);
  it.width = r4(p.width);
  it.rot = r4(r() * TAU);
  it.seed = Math.floor(r() * 1e9);
  it.leafColorA = jitterHex(pal.leaf[0], r, 0.04);
  it.leafColorB = jitterHex(pal.leaf[1], r, 0.04);
  it.glowColor = jitterHex(pal.glow, r, 0.03);
  it.glow = r4(p.glow * (0.85 + 0.3 * r()));
  it.phase = r4(r() * TAU);
  return it;
}

function fernGeometry(it: Item, D: Detail, b: GeoBuilder): void {
  const segs = jround(lerp(8, 24, D.ribbon));
  const [fronds, crown, C] = fernFronds(it, segs);
  const glowC = col(it.glowColor), lA = col(it.leafColorA), lB = col(it.leafColorB);
  const amp = swayAmp(it), wp = windPhase(it);
  const glow = it.glow, phase = it.phase;
  const SW = (hf: number): G4 => [wp, amp, hf, phase];

  const crownAttr: Attr = [cmul(lA, 0.55), cmul(glowC, 0.12 * glow), STEMGILL, SW(0)];
  b.lathe(
    (lx, ly, lz) => new V3(C.x + lx, C.y + ly + crown * 0.15, C.z + lz),
    [{ r: crown * 0.55, y: crown * 0.45 }, { r: crown, y: crown * 0.1 }, { r: crown * 0.9, y: -crown * 0.4 }],
    Math.max(6, Math.floor(D.lathe / 2)),
    () => crownAttr,
    crown * 0.6,
    null,
    (i, a) => 1 + 0.12 * Math.cos(a * 3 + i),
  );
  const nLeaf = Math.max(3, jround(it.leaflets * lerp(0.45, 1, D.ribbon)));
  const nq = D.ribbon > 0.8 ? 3 : D.ribbon > 0.5 ? 2 : 1;
  for (const fr of fronds) {
    const fpts = fr.pts, sArr = fr.sArr;
    const radii = fpts.map((_p, k) => 0.0035 * (it.length / 0.5) * lerp(1.2, 0.5, sArr[k]));
    b.tube(
      fpts,
      radii,
      Math.max(3, D.tubeR - 2),
      (k) => [cmul(clerp(lA, lB, sArr[k]), 0.8), cmul(glowC, glow * (0.3 + 0.4 * sArr[k])), STEMGILL, SW(sArr[k])],
      true,
    );
    for (let q = 0; q < nLeaf; q++) {
      const sq = 0.12 + 0.86 * (q / Math.max(1, nLeaf - 1));
      const kf = sq * (fpts.length - 1);
      const k0 = Math.floor(kf);
      const k1 = Math.min(fpts.length - 1, k0 + 1);
      const w = kf - k0;
      const P = fpts[k0].lerp(fpts[k1], w);
      const l = lerp(fr.leafLen(k0), fr.leafLen(k1), w);
      if (l < 0.004) continue;
      const T = fpts[k1].sub(fpts[Math.max(0, k0 - (k1 === k0 ? 1 : 0))]).normalized();
      if (T.lengthSq() < 0.5) continue;
      let side = T.cross(UP);
      if (side.lengthSq() < 1e-6) side = new V3(-fr.o.z, 0, fr.o.x);
      side = side.normalized();
      const spacing = (fr.Lf * 0.86) / Math.max(1, nLeaf - 1);
      for (const sgn of [-1, 1]) {
        const d = side.mul(sgn * Math.cos(0.42)).adds(T, Math.sin(0.42)).adds(UP, -0.12).normalized();
        const Cl: V3[] = [], Wl: number[] = [], Sl: V3[] = [];
        for (let i = 0; i <= nq; i++) {
          const t = i / nq;
          const pos = P.adds(d, l * t).adds(UP, -0.1 * l * t * t);
          const floor = under(pos.x, pos.z, C.y) + 0.008;
          if (pos.y < floor) pos.y = floor;
          Cl.push(pos);
          Wl.push(Math.min(l * 0.34, spacing * 0.45) * Math.pow(Math.sin(Math.PI * (0.18 + 0.82 * t)), 0.8) + 0.0004);
          Sl.push(T);
        }
        const leafletAttr = (k: number, j: number): Attr => {
          const t = k / nq;
          const cc = clerp(lA, lB, sq * 0.8 + 0.2 * t);
          const g = cadd(cmul(glowC, glow * ((j === 0 ? 0.36 : 0.05) + 0.22 * t * t) * (0.5 + 0.5 * sq)), cmul(cc, 0.12 * glow));
          return [cc, g, NOGILL, SW(sq)];
        };
        b.ribbon(Cl, Sl, Wl, leafletAttr);
      }
    }
  }
}

function fernShape(it: Item): Shape {
  const [fronds, crown, C] = fernFronds(it, 28);
  const A = swayAmp(it);
  const tubes = fronds.map((fr, fi) => {
    const h = fr.Lf / 28;
    return new Tube(
      `frond${fi}`,
      fr.pts.map((p) => p.copy()),
      fr.pts.map((_p, k) => 0.0035 * (it.length / 0.5) * 1.2 + fr.leafLen(k) * 1.1 + h * 0.6),
      [...fr.sArr],
      fr.sArr.map((s) => A * s * s),
    );
  });
  const centre = new V3(C.x, C.y + crown * 0.25, C.z);
  const crownS = new Solid("crown", centre, (p, pad) => p.distance(centre) <= crown * 1.15 + pad, 0);
  return new Shape("fern", it.length, A, [crownS], [], tubes);
}

// ------------------------------------------------------------------ reed

interface Pod {
  c: V3;
  T: V3;
  rp: number;
  half: number;
  s: number;
}
interface Blade {
  az: number;
  o: V3;
  side: V3;
  pts: V3[];
  sArr: number[];
  W: number[];
  pod: Pod | null;
  hb: number;
}

function reedBlades(it: Item, segs = 16): [Blade[], V3] {
  const r = rng((Math.trunc(it.seed || 1) >>> 0));
  const N = Math.max(3, jround(it.blades));
  const D = TAU / N;
  const C = new V3(it.x, foot(it.x, it.z), it.z);
  const halfWedge = (D * 0.7) / 2;
  const blades: Blade[] = [];
  for (let k = 0; k < N; k++) {
    const az = (it.rot || 0) + k * D + (r() - 0.5) * D * 0.3;
    const o = new V3(Math.cos(az), 0, Math.sin(az));
    const side = new V3(-o.z, 0, o.x);
    const hb = it.height * (0.55 + 0.45 * r());
    const lb = it.lean * (0.4 + 0.9 * r());
    const hasPod = r() < it.orbs;
    const pts: V3[] = [], sArr: number[] = [], W: number[] = [];
    let P = C.adds(o, 0.012);
    P.y = C.y - 0.02;
    const ds = hb / segs;
    const wBase = it.width * 0.011 * Math.sqrt(it.height / 0.7);
    for (let i = 0; i <= segs; i++) {
      const s = i / segs;
      pts.push(P.copy());
      sArr.push(s);
      const hd = hypot(P.x - C.x, P.z - C.z);
      let w = wBase * (1 - 0.85 * Math.pow(s, 1.4)) * (hasPod ? 0.55 : 1);
      w = Math.min(w, hd * Math.sin(halfWedge) * 0.85 - 0.0012);
      W.push(Math.max(0.0006, w));
      const a = lb * (0.25 + 1.1 * s * s);
      P = P.adds(o, Math.sin(a) * ds).adds(UP, Math.cos(a) * ds);
    }
    let pod: Pod | null = null;
    if (hasPod) {
      const sc = 0.76;
      const kf = sc * segs;
      const k0 = Math.floor(kf);
      const c = pts[k0].lerp(pts[k0 + 1], kf - k0);
      const T = pts[k0 + 1].sub(pts[k0]).normalized();
      const lowEnd = c.adds(T, -0.06 * hb);
      const hd = hypot(lowEnd.x - C.x, lowEnd.z - C.z);
      const rp = Math.max(0.004, Math.min(it.orbSize * 0.02 * Math.sqrt(it.height / 0.7), hd * Math.sin(halfWedge) * 0.8 - 0.002));
      pod = { c, T, rp, half: Math.min(rp * 2.4, 0.055 * hb), s: sc };
    }
    blades.push({ az, o, side, pts, sArr, W, pod, hb });
  }
  return [blades, C];
}

function genReed(p: Item, r: () => number, pal: Palette, x: number, z: number, sF = 1): Item {
  const it: Item = { kind: "reed", x: r4(x), z: r4(z) };
  it.height = r4(p.size * (1 - p.sizeVariety * 0.5 * r()) * sF);
  it.blades = jround(p.blades);
  it.lean = r4(p.lean * (0.85 + 0.3 * r()));
  it.width = r4(p.width);
  it.orbs = r4(p.orbs);
  it.orbSize = r4(p.orbSize);
  it.rot = r4(r() * TAU);
  it.seed = Math.floor(r() * 1e9);
  it.bladeColorA = jitterHex(pal.reed[0], r, 0.04);
  it.bladeColorB = jitterHex(pal.reed[1], r, 0.04);
  it.glowColor = jitterHex(pal.glow, r, 0.03);
  it.glow = r4(p.glow * (0.85 + 0.3 * r()));
  it.phase = r4(r() * TAU);
  return it;
}

function reedGeometry(it: Item, D: Detail, b: GeoBuilder): void {
  const segs = jround(lerp(5, 16, D.ribbon));
  const [blades] = reedBlades(it, segs);
  const glowC = col(it.glowColor), cA = col(it.bladeColorA), cB = col(it.bladeColorB);
  const amp = swayAmp(it), wp = windPhase(it);
  const glow = it.glow, phase = it.phase;
  const SW = (hf: number): G4 => [wp, amp, hf, phase];

  for (const bl of blades) {
    const bladeAttr = (k: number, j: number): Attr => {
      const s = bl.sArr[k];
      const cc = cmul(clerp(cA, cB, s), 0.7 + 0.3 * s);
      const g = cmul(glowC, glow * ((j === 0 ? 0.1 : 0.22) * Math.pow(s, 1.5) + 0.03));
      return [cc, g, NOGILL, SW((s * bl.hb) / it.height)];
    };
    b.ribbon(bl.pts, bl.pts.map(() => bl.side), bl.W, bladeAttr);
    const pd = bl.pod;
    if (pd) {
      const [X, Y, Z] = basisFrom(pd.T);
      const c = pd.c;
      const rings = jround(lerp(3, 8, D.ribbon));
      const prof: { r: number; y: number }[] = [];
      for (let i = 1; i < rings; i++) prof.push({ r: pd.rp * Math.sin((Math.PI * i) / rings), y: pd.half * Math.cos((Math.PI * i) / rings) });
      const hf = (pd.s * bl.hb) / it.height;
      const cc = clerp(cB, glowC, 0.35);
      const g = cmul(clerp(glowC, cB, 0.3), glow * 0.9);
      b.lathe(
        (lx, ly, lz) => c.adds(X, lx).adds(Y, ly).adds(Z, lz),
        prof,
        Math.max(6, jround(D.lathe * 0.5)),
        (_i, a) => [cc, g, [Math.cos(a), Math.sin(a), 0.9, 10], SW(hf)],
        pd.half,
        -pd.half,
      );
    }
  }
}

function reedShape(it: Item): Shape {
  const [blades] = reedBlades(it, 24);
  const A = swayAmp(it);
  const tubes: Tube[] = [];
  blades.forEach((bl, bi) => {
    const h = bl.hb / 24;
    const hs = bl.hb / it.height;
    tubes.push(
      new Tube(
        `blade${bi}`,
        bl.pts.map((p) => p.copy()),
        bl.W.map((w) => w + 0.001 + h * 0.15),
        [...bl.sArr],
        bl.sArr.map((s) => A * Math.pow(s * hs, 2)),
      ),
    );
    const pd = bl.pod;
    if (pd) {
      const wv = A * Math.pow((pd.s * bl.hb) / it.height, 2);
      tubes.push(
        new Tube(
          `blade${bi}`,
          [pd.c.adds(pd.T, -pd.half), pd.c.copy(), pd.c.adds(pd.T, pd.half)],
          [pd.rp * 0.4, pd.rp * 1.05, pd.rp * 0.4],
          [pd.s, pd.s, pd.s],
          [wv, wv, wv],
        ),
      );
    }
  });
  return new Shape("reed", it.height * 0.5, A, [], [], tubes);
}

// ------------------------------------------------------------------ mound

class MoundFrame {
  readonly bumps: [number, number][] = [];
  readonly R: number;
  readonly Hh: number;
  readonly depth: number;
  readonly cx: number;
  readonly cz: number;
  constructor(mound: Item) {
    const r = rng(mound.seed || 3);
    for (let q = 0; q < 5; q++) {
      const a = r() * TAU;
      this.bumps.push([a, 0.6 + r() * 0.8]);
    }
    this.R = mound.radius;
    this.Hh = mound.radius * 0.32;
    this.depth = mound.depth;
    this.cx = mound.x || 0;
    this.cz = mound.z || 0;
  }
}

function moundGeometry(mound: Item, D: Detail, b: GeoBuilder): void {
  const M = new MoundFrame(mound);
  const S = Math.max(10, D.capSeg), rings = Math.max(3, D.top - 2);
  const cc = col(mound.color), glowC = col(mound.glowColor);
  const zero: G4 = [0.0, 0.0, 0.0, 0.0];
  const base = foot(M.cx, M.cz);
  const pole = b.v(new V3(M.cx, base + M.Hh, M.cz), [cmul(cc, 0.9), cmul(glowC, 0.12), STEMGILL, zero]);
  const ringIdx: number[][] = [];
  for (let k = 1; k <= rings; k++) {
    const u = k / rings;
    const ring: number[] = [];
    for (let j = 0; j < S; j++) {
      const a = (j / S) * TAU;
      let lump = 1;
      for (const [ba, bs] of M.bumps) lump += 0.12 * bs * Math.cos(a - ba) * Math.cos(a * 2 - ba);
      const rr = M.R * u * lump;
      const x = M.cx + Math.cos(a) * rr, z = M.cz + Math.sin(a) * rr * M.depth;
      const y = under(x, z, base) + M.Hh * Math.pow(1 - u * u, 0.7) * lump - (u > 0.98 ? 0.03 : 0);
      ring.push(
        b.v(new V3(x, y, z), [
          cmul(cc, 0.7 + 0.3 * (1 - u)),
          cadd(cmul(glowC, 0.05 + 0.2 * Math.pow(1 - u, 2)), cmul(cc, 0.06)),
          STEMGILL,
          zero,
        ]),
      );
    }
    ringIdx.push(ring);
  }
  for (let j = 0; j < S; j++) b.tri(pole, ringIdx[0][(j + 1) % S], ringIdx[0][j]);
  for (let k = 0; k < ringIdx.length - 1; k++) {
    for (let j = 0; j < S; j++) {
      const j2 = (j + 1) % S;
      b.quad(ringIdx[k][j], ringIdx[k][j2], ringIdx[k + 1][j2], ringIdx[k + 1][j]);
    }
  }
}

function moundSolid(mound: Item): Solid {
  const M = new MoundFrame(mound);
  const base = foot(M.cx, M.cz);
  const inside = (p: V3, pad: number): boolean => {
    const dx = (p.x - M.cx) / (M.R * 1.22 + pad);
    const dz = (p.z - M.cz) / (M.R * M.depth * 1.22 + pad);
    const dy = (p.y - under(p.x, p.z, base)) / (M.Hh * 1.25 + pad);
    return dy < 1.05 && dx * dx + dz * dz + Math.max(0, dy) * Math.max(0, dy) <= 1;
  };
  return new Solid("mound", new V3(M.cx, 0, M.cz), inside);
}

// ------------------------------------------------------------------ collision shapes

const CHUNK = 8;

export class Box {
  constructor(
    public lo: number[] = [Infinity, Infinity, Infinity],
    public hi: number[] = [-Infinity, -Infinity, -Infinity],
  ) {}
  static of(pts: readonly V3[]): Box {
    const b = new Box();
    for (const p of pts) b.add(p);
    return b;
  }
  add(p: V3): void {
    const lo = this.lo, hi = this.hi;
    if (p.x < lo[0]) lo[0] = p.x;
    if (p.x > hi[0]) hi[0] = p.x;
    if (p.y < lo[1]) lo[1] = p.y;
    if (p.y > hi[1]) hi[1] = p.y;
    if (p.z < lo[2]) lo[2] = p.z;
    if (p.z > hi[2]) hi[2] = p.z;
  }
  union(o: Box): void {
    this.lo = [Math.min(this.lo[0], o.lo[0]), Math.min(this.lo[1], o.lo[1]), Math.min(this.lo[2], o.lo[2])];
    this.hi = [Math.max(this.hi[0], o.hi[0]), Math.max(this.hi[1], o.hi[1]), Math.max(this.hi[2], o.hi[2])];
  }
  grow(s: number): Box {
    this.lo = this.lo.map((a) => a - s);
    this.hi = this.hi.map((a) => a + s);
    return this;
  }
}

function boxesNear(a: Box, b: Box, m: number): boolean {
  return !(
    a.hi[0] + m < b.lo[0] || b.hi[0] + m < a.lo[0] || a.hi[1] + m < b.lo[1] || b.hi[1] + m < a.lo[1] ||
    a.hi[2] + m < b.lo[2] || b.hi[2] + m < a.lo[2]
  );
}

function pointNearBox(p: V3, b: Box, m: number): boolean {
  return b.lo[0] - m <= p.x && p.x <= b.hi[0] + m && b.lo[1] - m <= p.y && p.y <= b.hi[1] + m && b.lo[2] - m <= p.z && p.z <= b.hi[2] + m;
}

class Solid {
  box: Box = new Box();
  constructor(
    readonly part: string,
    readonly center: V3,
    readonly inside: (p: V3, pad: number) => boolean,
    public w = 0.0,
  ) {}
}

class Samples {
  readonly box: Box;
  constructor(
    readonly part: string,
    readonly pts: V3[],
    readonly d: number,
    readonly w: number,
  ) {
    this.box = Box.of(pts).grow(d);
  }
}

type Chunk = readonly [number, number, Box, number, number];

class Tube {
  readonly box = new Box();
  readonly chunks: Chunk[] = [];
  readonly h: number;
  constructor(
    readonly part: string,
    readonly pts: V3[],
    readonly r: number[],
    readonly t: number[],
    readonly w: number[],
    readonly ignoreMound = false,
    readonly leaf = false,
  ) {
    for (let i0 = 0; i0 < pts.length - 1; i0 += CHUNK) {
      const i1 = Math.min(pts.length - 1, i0 + CHUNK);
      const cb = Box.of(pts.slice(i0, i1 + 1));
      let rmax = -Infinity, wmax = -Infinity;
      for (let k = i0; k <= i1; k++) {
        if (r[k] > rmax) rmax = r[k];
        if (w[k] > wmax) wmax = w[k];
      }
      cb.grow(rmax);
      this.chunks.push([i0, i1, cb, rmax, wmax]);
      this.box.union(cb);
    }
    let h = 0.0;
    for (let k = 1; k < pts.length; k++) h = Math.max(h, pts[k].distance(pts[k - 1]));
    this.h = pts.length > 1 ? h : 0.0;
  }
}

export class Shape {
  readonly box: Box;
  readonly center: V3;
  readonly radius: number;
  bulbBottom = 0;
  bulbX = 0;
  bulbZ = 0;
  constructor(
    readonly kind: string,
    readonly bulk: number,
    readonly amp: number,
    readonly solids: Solid[],
    readonly samples: Samples[],
    readonly tubes: Tube[],
  ) {
    const box = new Box();
    for (const t of tubes) box.union(t.box);
    for (const g of samples) box.union(g.box);
    for (const so of solids) {
      const own = samples.filter((g) => g.part === so.part);
      so.box = new Box();
      if (own.length) {
        for (const g of own) so.box.union(g.box);
      } else {
        const c = so.center;
        so.box = new Box([c.x - 0.075, c.y - 0.075, c.z - 0.075], [c.x + 0.075, c.y + 0.075, c.z + 0.075]);
      }
      box.union(so.box);
    }
    this.box = box;
    // three's Box3.getBoundingSphere: the box's centre and half its diagonal.
    this.center = new V3((box.lo[0] + box.hi[0]) / 2, (box.lo[1] + box.hi[1]) / 2, (box.lo[2] + box.hi[2]) / 2);
    let s = 0;
    for (let k = 0; k < 3; k++) s += Math.pow(box.hi[k] - box.lo[k], 2);
    this.radius = Math.sqrt(s) / 2;
  }
}

// Closest points between segments p1q1 and p2q2: [dist, s, t].
function segSeg(p1: V3, q1: V3, p2: V3, q2: V3): [number, number, number] {
  const d1x = q1.x - p1.x, d1y = q1.y - p1.y, d1z = q1.z - p1.z;
  const d2x = q2.x - p2.x, d2y = q2.y - p2.y, d2z = q2.z - p2.z;
  const rx = p1.x - p2.x, ry = p1.y - p2.y, rz = p1.z - p2.z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  if (a <= 1e-12 && e <= 1e-12) return [p1.distance(p2), 0.0, 0.0];
  let s: number, t: number;
  if (a <= 1e-12) {
    s = 0.0;
    t = clamp(f / e, 0, 1);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-12) {
      t = 0.0;
      s = clamp(-c / a, 0, 1);
    } else {
      const bb = d1x * d2x + d1y * d2y + d1z * d2z;
      const den = a * e - bb * bb;
      s = den > 1e-12 ? clamp((bb * f - c * e) / den, 0, 1) : 0.0;
      t = (bb * s + f) / e;
      if (t < 0) {
        t = 0.0;
        s = clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1.0;
        s = clamp((bb - c) / a, 0, 1);
      }
    }
  }
  const dx = p1.x + d1x * s - (p2.x + d2x * t);
  const dy = p1.y + d1y * s - (p2.y + d2y * t);
  const dz = p1.z + d1z * s - (p2.z + d2z * t);
  return [Math.sqrt(dx * dx + dy * dy + dz * dz), s, t];
}

function pointSeg(p: V3, a: V3, b: V3): [number, number] {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const l2 = abx * abx + aby * aby + abz * abz;
  const t = l2 > 1e-12 ? clamp(((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / l2, 0, 1) : 0.0;
  const dx = a.x + abx * t - p.x, dy = a.y + aby * t - p.y, dz = a.z + abz * t - p.z;
  return [Math.sqrt(dx * dx + dy * dy + dz * dz), t];
}

function tubePoint(tb: Tube, kf: number): V3 {
  const k = Math.min(Math.floor(kf), tb.pts.length - 2);
  return tb.pts[k].lerp(tb.pts[k + 1], kf - k);
}

function tubeT(tb: Tube, kf: number): number {
  const k = Math.min(Math.floor(kf), tb.pts.length - 2);
  return lerp(tb.t[k], tb.t[k + 1], kf - k);
}

const SWAY_K = 1.17;

// Clearance between two swaying points: a base gap and their relative wind movement.
function gap(wa: number, wb: number, ph: number): number {
  return 0.003 + SWAY_K * (Math.abs(wa - wb) + Math.min(wa, wb) * ph);
}

// Where a contact is on a shape: the point, the part and how far along it.
type Contact = readonly [V3, string, number];

// The first contact between two shapes, or null. ph bounds their wind phase difference.
function collide(A: Shape, B: Shape, ph: number): [Contact, Contact] | null {
  const mMax = gap(A.amp, B.amp, ph) + SWAY_K * Math.max(A.amp, B.amp);
  if (A.center.distance(B.center) > A.radius + B.radius + mMax) return null;
  if (!boxesNear(A.box, B.box, mMax)) return null;
  for (const ta of A.tubes) {
    for (const tb of B.tubes) {
      if (!boxesNear(ta.box, tb.box, mMax)) continue;
      for (const [ai0, ai1, abox, , awmax] of ta.chunks) {
        for (const [bi0, bi1, bbox, , bwmax] of tb.chunks) {
          if (!boxesNear(abox, bbox, gap(awmax, bwmax, ph) + SWAY_K * Math.max(awmax, bwmax))) continue;
          for (let i = ai0; i < ai1; i++) {
            for (let j = bi0; j < bi1; j++) {
              const [d, s, t] = segSeg(ta.pts[i], ta.pts[i + 1], tb.pts[j], tb.pts[j + 1]);
              const m = gap(Math.max(ta.w[i], ta.w[i + 1]), Math.max(tb.w[j], tb.w[j + 1]), ph);
              if (d < Math.max(ta.r[i], ta.r[i + 1]) + Math.max(tb.r[j], tb.r[j + 1]) + m) {
                return [
                  [tubePoint(ta, i + s), ta.part, tubeT(ta, i + s)],
                  [tubePoint(tb, j + t), tb.part, tubeT(tb, j + t)],
                ];
              }
            }
          }
        }
      }
    }
  }
  for (const [X, Y, flip] of [[A, B, false], [B, A, true]] as const) {
    const hit = (px: Contact, py: Contact): [Contact, Contact] => (flip ? [py, px] : [px, py]);
    for (const t of X.tubes) {
      for (const so of Y.solids) {
        if (!boxesNear(t.box, so.box, mMax)) continue;
        for (let k = 0; k < t.pts.length; k++) {
          const m = gap(t.w[k], so.w, ph);
          if (!pointNearBox(t.pts[k], so.box, t.r[k] + t.h + m)) continue;
          if (so.inside(t.pts[k], t.r[k] + t.h * 0.5 + m)) return hit([t.pts[k].copy(), t.part, t.t[k]], [so.center.copy(), so.part, 1]);
        }
      }
    }
    for (const g of X.samples) {
      for (const so of Y.solids) {
        const m = gap(g.w, so.w, ph);
        if (!boxesNear(g.box, so.box, m)) continue;
        for (const p of g.pts) {
          if (pointNearBox(p, so.box, g.d + m) && so.inside(p, g.d + m)) return hit([p.copy(), g.part, 1], [so.center.copy(), so.part, 1]);
        }
      }
      for (const tb of Y.tubes) {
        if (!boxesNear(g.box, tb.box, mMax)) continue;
        for (const [i0, i1, cbox, , wmax] of tb.chunks) {
          const mc = gap(g.w, wmax, ph) + SWAY_K * wmax;
          if (!boxesNear(g.box, cbox, mc)) continue;
          for (const p of g.pts) {
            if (!pointNearBox(p, cbox, g.d + mc)) continue;
            for (let k = i0; k < i1; k++) {
              const [d, t] = pointSeg(p, tb.pts[k], tb.pts[k + 1]);
              const m = gap(g.w, Math.max(tb.w[k], tb.w[k + 1]), ph);
              if (d - lerp(tb.r[k], tb.r[k + 1], t) < g.d + m) {
                return hit([p.copy(), g.part, 1], [tubePoint(tb, k + t), tb.part, tubeT(tb, k + t)]);
              }
            }
          }
        }
      }
    }
  }
  return null;
}

function phaseBound(ia: Item, ib: Item): number {
  return Math.min(1.5, hypot(ia.x - ib.x, ia.z - ib.z) * 1.27);
}

// What is wrong with an item on its own: off the ground, in the ground, in the mound, in itself.
function selfIssue(it: Item, S: Shape, mound: Item | null): string | null {
  if (GROUND.at(it.x, it.z) === null) return "edge";
  const base = foot(it.x, it.z);
  if (it.kind === "mushroom") {
    for (const g of S.samples) {
      for (const p of g.pts) if (p.y - g.d - under(p.x, p.z, base) < 0.012) return "ground";
    }
    const cap = S.solids[0], stem = S.tubes[0];
    for (let k = 0; k < stem.pts.length; k++) {
      if (stem.t[k] > 0.8) break;
      if (cap.inside(stem.pts[k], stem.r[k] + stem.h * 0.5 + 0.002 + SWAY_K * (S.amp - stem.w[k]))) return "self";
    }
  }
  if (it.kind === "lantern") {
    if (S.bulbBottom - under(S.bulbX, S.bulbZ, base) < 0.04) return "ground";
    const bulb = S.solids[0], stalk = S.tubes[0];
    for (const lf of S.tubes.slice(1)) {
      for (let k = 0; k < lf.pts.length; k++) if (bulb.inside(lf.pts[k], lf.r[k] + 0.004 + SWAY_K * S.amp)) return "leaf";
      for (let i = 0; i < stalk.pts.length - 1; i++) {
        if (stalk.t[i] < 0.12) continue;
        for (let j = 0; j < lf.pts.length - 1; j++) {
          const d = segSeg(stalk.pts[i], stalk.pts[i + 1], lf.pts[j], lf.pts[j + 1])[0];
          if (d < stalk.r[i] + Math.max(lf.r[j], lf.r[j + 1]) + 0.003 + SWAY_K * stalk.w[i + 1]) return "leaf";
        }
      }
    }
  }
  if (mound) {
    const ms = moundSolid(mound);
    const moundBase = foot(mound.x || 0, mound.z || 0);
    for (const g of S.samples) for (const p of g.pts) if (ms.inside(p, g.d + 0.004)) return "mound";
    for (const t of S.tubes) {
      if (t.ignoreMound) continue;
      for (let k = 0; k < t.pts.length; k++) {
        const p = t.pts[k];
        if (p.y - under(p.x, p.z, moundBase) > 0.002 && ms.inside(p, t.r[k] + 0.004)) return "mound";
      }
    }
  }
  return null;
}

function fixSelf(it: Item, issue: string, attempt: number, mound: Item | null): void {
  if (issue === "edge") {
    // Off the host's edge: walk back toward the patch's root, which is on it.
    let d = new V3(-it.x, 0, -it.z);
    if (d.lengthSq() < 1e-8) return;
    d = d.normalized();
    it.x = r4(it.x + d.x * EDGE_STEP);
    it.z = r4(it.z + d.z * EDGE_STEP);
    return;
  }
  if (issue === "mound") {
    if (it.kind === "mushroom" && attempt < 25) {
      it.height = r4(it.height + 0.012);
      return;
    }
    const c = mound ? new V3(mound.x || 0, 0, mound.z || 0) : new V3();
    let d = new V3(it.x - c.x, 0, it.z - c.z);
    if (d.lengthSq() < 1e-8) d.set(Math.cos(attempt), 0, Math.sin(attempt));
    d = d.normalized();
    it.x = r4(it.x + d.x * 0.02);
    it.z = r4(it.z + d.z * 0.02);
    return;
  }
  if (it.kind === "mushroom") {
    if (issue === "ground") {
      if (it.capTilt > 0.05) it.capTilt = r4(it.capTilt * 0.85);
      else it.height = r4(it.height + 0.012);
    }
    if (issue === "self") {
      if (it.stemRadius > it.capRadius * 0.17) it.stemRadius = r4(it.capRadius * 0.17);
      else if (Math.abs(it.capTilt) > 0.03) it.capTilt = r4(it.capTilt * 0.8);
      else it.flare = r4(Math.min(1, it.flare + 0.15));
    }
  } else if (it.kind === "lantern") {
    if (issue === "ground") fixLanternHeight(it);
    it.height = r4(it.height + 0.015);
    if (issue === "leaf" && attempt % 4 === 3) it.rot = r4((it.rot || 0) + 0.35);
  }
}

function nudge(it: Item, S: Shape, self_: Contact, other: Contact, attempt: number): boolean {
  let d = self_[0].sub(other[0]);
  if (d.lengthSq() < 1e-10) d = S.center.sub(other[0]);
  if (d.lengthSq() < 1e-10) d = new V3(Math.cos(attempt * 2.4), 0.2, Math.sin(attempt * 2.4));
  d = d.normalized();
  let dh = new V3(d.x, 0, d.z);
  if (dh.lengthSq() < 1e-6) dh = new V3(Math.cos(attempt * 2.4), 0, Math.sin(attempt * 2.4));
  dh = dh.normalized();
  let out = new V3(it.x, 0, it.z);
  if (out.lengthSq() < 1e-8) out = new V3(Math.cos(attempt * 2.4), 0, Math.sin(attempt * 2.4));
  out = out.normalized();
  const step = (0.045 * S.bulk + 0.004) * (1 + Math.min(attempt, 60) * 0.03);
  let blocked = false;
  const moveBase = (v: V3, f: number): void => {
    let x = r4(it.x + v.x * step * f), z = r4(it.z + v.z * step * f);
    if (GROUND.at(x, z) === null) {
      // Off the host's edge: separation alone, or nothing (on the
      // original's endless plane every move has ground).
      x = r4(it.x + dh.x * step * f);
      z = r4(it.z + dh.z * step * f);
      if (GROUND.at(x, z) === null) {
        blocked = true;
        return;
      }
    }
    it.x = x;
    it.z = z;
  };
  if (attempt > 40) {
    // Escape: it keeps colliding, so it walks out of the crowd (there is always room outside).
    moveBase(dh.mul(0.5).adds(out, 1.5).normalized(), 1);
    if (attempt > 160) {
      if (it.kind === "mushroom") {
        it.capRadius = r4(Math.max(0.02, it.capRadius * 0.96));
        it.stemRadius = r4(Math.min(it.stemRadius, it.capRadius * 0.17));
      }
      if (it.kind === "lantern") {
        it.bulbRadius = r4(Math.max(0.012, it.bulbRadius * 0.96));
        fixLanternHeight(it);
      }
    }
    return blocked;
  }
  if (it.kind === "mushroom") {
    const lowStem = self_[1] === "stem" && self_[2] < 0.3;
    if (lowStem) moveBase(attempt > 8 ? dh.add(out).normalized() : dh, 1);
    else setMushroomTop(it, new MushroomFrame(it).P3.adds(d, step));
  } else if (it.kind === "lantern") {
    const high = self_[1] === "bulb" || (self_[1] === "stalk" && self_[2] > 0.45);
    if (high && attempt < 20) {
      const o = new V3(Math.cos(it.dir), 0, Math.sin(it.dir));
      const sgn = o.x * dh.z - o.z * dh.x;
      it.dir = r4(it.dir + (sgn !== 0 ? Math.sign(sgn) : 1) * 0.12);
      if (d.y > 0.5) it.height = r4(it.height + step);
    } else {
      moveBase(dh, 1);
    }
  } else {
    moveBase(dh, 1);
  }
  return blocked;
}

const STUCK = 8; // moves refused at the host's edge before a plant is dropped
const EDGE_STEP = 0.02; // how far an "edge" fix walks a plant back toward the root

const SHAPES: Record<string, (it: Item) => Shape> = { mushroom: mushroomShape, lantern: lanternShape, fern: fernShape, reed: reedShape };
const GEOMETRY: Record<string, (it: Item, D: Detail, b: GeoBuilder) => void> = {
  mushroom: mushroomGeometry,
  lantern: lanternGeometry,
  fern: fernGeometry,
  reed: reedGeometry,
};

export function shapeOf(it: Item): Shape {
  return SHAPES[it.kind](it);
}

export interface Solve {
  passes: number;
  moves: number;
  dropped: number;
  remaining: number;
}

export interface Patch {
  version: number;
  kind: string;
  params: Item;
  mound: Item | null;
  items: Item[];
  solve?: Solve;
}

// Move items until nothing intersects (pairs, ground, mound, self), with
// room for the sway. The smaller of a touching pair moves; a locked item
// (one edited by hand) moves only for another locked item.
function resolveCollisions(patch: Patch, locked: readonly number[] = [], maxPasses = 600): Solve {
  const items = patch.items;
  const lock = new Set(locked);
  let shapes = items.map(shapeOf);
  const attempts = items.map(() => 0);
  const stuck = items.map(() => 0);
  const offEdge = items.map(() => 0);
  const edgeBudget: (number | null)[] = items.map(() => null);
  const dropped = new Set<number>();
  let moves = 0;
  let passes = 0;
  let broke = false;
  for (passes = 0; passes < maxPasses; passes++) {
    let anything = false;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (dropped.has(i)) continue;
      const issue = selfIssue(it, shapes[i], patch.mound);
      if (!issue) continue;
      anything = true;
      moves += 1;
      if (issue === "edge") {
        // The walk back to the root (EDGE_STEP a pass) reaches ground
        // within this many passes unless something keeps pushing the plant
        // out again (the mound, a neighbour): then there is no room for it.
        if (edgeBudget[i] === null) edgeBudget[i] = Math.ceil(hypot(it.x, it.z) / EDGE_STEP) + STUCK;
        offEdge[i] += 1;
        if (offEdge[i] > edgeBudget[i]!) {
          dropped.add(i);
          continue;
        }
      }
      fixSelf(it, issue, attempts[i], patch.mound);
      attempts[i] += 1;
      shapes[i] = shapeOf(it);
    }
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        if (dropped.has(i) || dropped.has(j)) continue;
        const hit = collide(shapes[i], shapes[j], phaseBound(items[i], items[j]));
        if (!hit) continue;
        anything = true;
        moves += 1;
        const li = lock.has(i), lj = lock.has(j);
        const mv = li !== lj ? (li ? j : i) : shapes[i].bulk <= shapes[j].bulk ? i : j;
        const [self_, other] = mv === i ? [hit[0], hit[1]] : [hit[1], hit[0]];
        if (nudge(items[mv], shapes[mv], self_, other, attempts[mv])) {
          stuck[mv] += 1;
          // Hemmed in at the host's edge: the patch is bigger than its ground.
          if (stuck[mv] >= STUCK) dropped.add(mv);
        }
        attempts[mv] += 1;
        shapes[mv] = shapeOf(items[mv]);
      }
    }
    if (!anything) {
      broke = true;
      break;
    }
  }
  if (!broke) passes = maxPasses;
  if (dropped.size) {
    const keep = items.map((_it, i) => i).filter((i) => !dropped.has(i));
    patch.items = keep.map((i) => items[i]);
    shapes = keep.map((i) => shapes[i]);
  }
  return { passes, moves, dropped: dropped.size, remaining: countCollisions(patch, shapes) };
}

function countCollisions(patch: Patch, shapes: Shape[] | null = null): number {
  const items = patch.items;
  const S = shapes && shapes.length ? shapes : items.map(shapeOf);
  let n = 0;
  for (let i = 0; i < items.length; i++) if (selfIssue(items[i], S[i], patch.mound)) n += 1;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) if (collide(S[i], S[j], phaseBound(items[i], items[j]))) n += 1;
  }
  return n;
}

// ------------------------------------------------------------------ generation

function makeMound(p: Item, pal: Palette, r: () => number): Item {
  return {
    radius: r4(Math.max(0.05, p.spread * 0.75 + p.size * 0.05) * p.mound + 0.02),
    depth: p.depth,
    x: 0,
    z: 0,
    color: jitterHex(pal.stem, r, 0.02),
    glowColor: pal.glow,
    seed: Math.floor(r() * 1e9),
  };
}

// A plant's ground footprint radius (mushrooms cluster on purpose: none).
function footprint(it: Item): number {
  if (it.kind === "lantern") return Math.max(it.leafLength * 0.9 + 0.012, it.stalkRadius * 3);
  if (it.kind === "fern") {
    const [fronds, , C] = fernFronds(it, 12);
    let m = 0.05;
    for (const fr of fronds) {
      for (let k = 0; k < fr.pts.length; k++) {
        const p = fr.pts[k];
        m = Math.max(m, hypot(p.x - C.x, p.z - C.z) + fr.leafLen(k) * 0.5);
      }
    }
    return m * 0.95;
  }
  if (it.kind === "reed") {
    const [blades, C] = reedBlades(it, 10);
    let m = 0.03;
    for (const bl of blades) for (const q of bl.pts) m = Math.max(m, hypot(q.x - C.x, q.z - C.z));
    return m * 0.75 + 0.01;
  }
  return 0;
}

// Push plant footprints apart (and off the mound) so a crowded patch widens
// out before the fine solver runs. Locked items stay put.
function spreadFootprints(patch: Patch, locked: readonly number[] = []): Patch {
  const lock = new Set(locked);
  const P: [Item, number, number][] = [];
  patch.items.forEach((it, i) => {
    const f = footprint(it);
    if (f > 0) P.push([it, i, f]);
  });
  type Other = [number, number, number, [Item, number] | null];
  const fixed: Other[] = [];
  if (patch.mound) {
    const mo = patch.mound;
    fixed.push([mo.x || 0, mo.z || 0, mo.radius * 1.15, null]);
  }
  for (let pas = 0; pas < 120; pas++) {
    let moved = false;
    for (let a = 0; a < P.length; a++) {
      const [Ait, Ai, Af] = P[a];
      const others: Other[] = P.slice(a + 1).map(([Bit, Bi, Bf]) => [Bit.x, Bit.z, Bf, [Bit, Bi]]);
      for (const [ox, oz, of, ob] of [...others, ...fixed]) {
        let dx = Ait.x - ox, dz = Ait.z - oz;
        let d = hypot(dx, dz);
        const need = Af + of;
        if (d >= need) continue;
        moved = true;
        if (d < 1e-6) {
          dx = Math.cos(a * 2.4 + pas);
          dz = Math.sin(a * 2.4 + pas);
          d = 1;
        }
        const push = need - d + 0.002;
        const aFree = !lock.has(Ai);
        const bFree = ob !== null && !lock.has(ob[1]);
        const share = aFree && bFree ? 0.5 : aFree ? 1 : 0;
        Ait.x = r4(Ait.x + (dx / d) * push * share);
        Ait.z = r4(Ait.z + (dz / d) * push * share);
        if (ob !== null && bFree) {
          ob[0].x = r4(ob[0].x - (dx / d) * push * (1 - share));
          ob[0].z = r4(ob[0].z - (dz / d) * push * (1 - share));
        }
      }
    }
    if (!moved) break;
  }
  return patch;
}

// A patch description {version, kind, params, mound, items}, as the
// original's generatePatch; any DEFAULTS[kind] field may be set.
export function generatePatch(options: Item, collisions = true): Patch {
  const kind: string = options.kind ?? "mushroom";
  const p: Item = { ...DEFAULTS[kind], ...options, kind };
  const pal = PALETTES[p.palette] ?? PALETTES.pastel;
  const r = rng(p.seed * 9973 + 17 + kind.length * 101);
  let items: Item[] = [];
  let mound: Item | null = null;
  if (kind === "mushroom") {
    items = genMushrooms(p, r, pal, Math.max(1, jround(p.count)));
    if (p.mound > 0) mound = makeMound(p, pal, r);
  } else if (kind === "grove") {
    const mp: Item = {
      ...DEFAULTS.mushroom,
      ...p,
      kind: "mushroom",
      spread: ((0.32 * p.size) / 0.55) * clamp(Math.sqrt(p.mushrooms / 12), 0.6, 1.6),
    };
    if (p.mushrooms > 0) {
      items = genMushrooms(mp, r, pal, jround(p.mushrooms));
      if (p.mound > 0) mound = makeMound(mp, pal, r);
    }
    const S = p.size / 0.55;
    const W = p.width * S;
    const place = (n: number, fn: (x: number, z: number, f: number) => Item, ringR: number, zBias: number, sizeF: number): void => {
      for (let i = 0; i < n; i++) {
        const side = i % 2 === 0 ? 1 : -1;
        const x = side * (ringR + (0.15 + 0.5 * r()) * W * 0.6) * (1 + Math.floor(i / 2) * 0.55);
        const z = (zBias + (r() - 0.5) * 0.3) * p.depth * S;
        items.push(fn(x, z, sizeF * (0.85 + 0.3 * r())));
      }
    };
    const core = p.mushrooms > 0 ? mp.spread + 0.12 * S : 0.1 * S;
    const sub = { glow: p.glow, palette: p.palette };
    place(jround(p.ferns), (x, z, f) => genFern({ ...DEFAULTS.fern, ...sub, size: 0.5 * S }, r, pal, x, z, f), core + 0.25 * S, -0.35, 1);
    place(jround(p.reeds), (x, z, f) => genReed({ ...DEFAULTS.reed, ...sub, size: 0.75 * S }, r, pal, x, z, f), core + 0.1 * S, -0.55, 1);
    place(jround(p.lanterns), (x, z, f) => genLantern({ ...DEFAULTS.lantern, ...sub, size: 0.7 * S }, r, pal, x, z, f), core + 0.05 * S, 0.25, 1);
  } else {
    const n = Math.max(1, jround(p.count));
    const gen = ({ lantern: genLantern, fern: genFern, reed: genReed } as Record<string, typeof genLantern>)[kind];
    for (let q = 0; q < n; q++) {
      const ang = r() * TAU;
      const dist = p.spread * Math.sqrt(r());
      items.push(gen(p, r, pal, Math.cos(ang) * dist, Math.sin(ang) * dist * p.depth, 1));
    }
  }
  const patch: Patch = { version: 2, kind, params: p, mound, items };
  spreadFootprints(patch);
  if (collisions) patch.solve = resolveCollisions(patch);
  return patch;
}

// Generate from `params`, then apply per-item edits (overrides[i] is a
// partial item); an item whose shape was edited stays put.
export function generateWithOverrides(params: Item, overrides: Record<string, Item>, collisions = true): Patch {
  const patch = generatePatch(params, false);
  const locked: number[] = [];
  patch.items.forEach((m, i) => {
    const o = overrides[String(i)];
    if (!o || !Object.keys(o).length) return;
    if (Object.keys(o).some((k) => SHAPE_KEYS.has(k))) locked.push(i);
    patch.items[i] = { ...m, ...o };
  });
  spreadFootprints(patch, locked);
  if (collisions) patch.solve = resolveCollisions(patch, locked);
  return patch;
}

// Angular mean of render3d/glowFlora.ts's line multiplier (also what the
// light bake takes a gill to emit, scripts/grownGlb.ts).
const gillMeans = new Map<number, number>();
export function averagedGills(weight: number): number {
  const cached = gillMeans.get(weight);
  if (cached !== undefined) return cached;
  let total = 0.0;
  for (let j = 0; j < 512; j++) {
    const a = ((j + 0.5) * TAU) / 512;
    const line = 1 - smooth(0, 0.42, Math.abs(Math.sin(a)));
    const half = (1 - smooth(0, 0.3, Math.abs(Math.sin(2 * a)))) * smooth(0.75, 0.2, weight);
    total += 0.25 + 1.25 * Math.max(line, half * 0.65);
  }
  const mean = total / 512;
  gillMeans.set(weight, mean);
  return mean;
}

function lodDetail(authored: Detail, extent: number, tolerance: number): Detail {
  if (tolerance <= 0) return authored;
  // Radius-relative budgets select the existing presets; the authored
  // preset is always the finest permitted. Patches can mix near/far items.
  const level = tolerance >= extent * 0.04 ? 2 : tolerance >= extent * 0.015 ? 1 : 0;
  const L = DETAIL[level];
  return {
    stemR: Math.min(authored.stemR, L.stemR),
    stemL: Math.min(authored.stemL, L.stemL),
    capSeg: Math.min(authored.capSeg, L.capSeg),
    top: Math.min(authored.top, L.top),
    under: Math.min(authored.under, L.under),
    spotSeg: Math.min(authored.spotSeg, L.spotSeg),
    spots: authored.spots && L.spots,
    ribbon: Math.min(authored.ribbon, L.ribbon),
    tubeR: Math.min(authored.tubeR, L.tubeR),
    lathe: Math.min(authored.lathe, L.lathe),
  };
}

// Python's `round(x, 4)` for the gill weights (to the nearest 1e-4; a tie
// differs from Python's half-even only by float noise in a smooth mean).
const round4 = (x: number): number => Math.round(x * 1e4) / 1e4;

// Geometry for the whole patch, in the patch frame: the builder and every
// item's vertex range.
export function build(patch: Patch, detail = 0, tolerance: ((it: Item) => number) | null = null): [GeoBuilder, [number, number][]] {
  const D = DETAIL[clamp(Math.trunc(detail), 0, 2)];
  const b = new GeoBuilder();
  const ranges: [number, number][] = [];
  for (const it of patch.items) {
    const start = b.count;
    const tol = tolerance !== null ? tolerance(it) : 0.0;
    const extent = Math.max(it.capRadius ?? 0, it.bulbRadius ?? 0, it.length ?? 0, (it.height ?? 0) * 0.3, 0.01);
    const chosen = lodDetail(D, extent, tol);
    GEOMETRY[it.kind](it, chosen, b);
    // Preserve average emitted light when individual radial lines blur
    // together. Negative line counts encode the mean; sway/pulse stay.
    let averaged = false;
    const gi = b.gi;
    const end = b.count;
    for (let i = start; i < end; i++) {
      const weight = gi[i * 4 + 2], count = gi[i * 4 + 3];
      if (tol > 0 && weight > 0 && count > 0 && (TAU * extent) / count < 2 * tol) {
        gi[i * 4 + 3] = -averagedGills(round4(weight));
        averaged = true;
      }
    }
    if (averaged) {
      // Adjacent unlined cap/lip vertices represent multiplier 1, not 0:
      // interpolating toward count 0 would create a dark seam.
      for (let i = start; i < end; i++) {
        if (gi[i * 4 + 2] === 0 && gi[i * 4 + 3] === 0) gi[i * 4 + 3] = -1.0;
      }
    }
    ranges.push([start, end]);
  }
  if (patch.mound) {
    const mound = patch.mound;
    const tol = tolerance !== null ? tolerance(mound) : 0.0;
    moundGeometry(mound, lodDetail(D, mound.radius, tol), b);
  }
  return [b, ranges];
}
