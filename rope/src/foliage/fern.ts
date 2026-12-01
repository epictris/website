// A fern: a clump of fronds sprouting from one crown in a crack or on a ledge
// (tools/blender/foliage/fern.py, ported step for step with the same seeded
// hash, so the same rock, root, settings and seed grow the same fern here as
// in Blender). Lengths are metres, in Blender's z-up world.
//
// A clump is a rosette of fronds round an axis tilted toward the open side
// (Lean). Each frond arches up out of the crown and droops toward its tip;
// outer fronds are placed first, lowest, and younger ones find a layer above
// them, so fronds settle into layers instead of slicing through each other,
// and every frond bends, turns or shortens until it clears the rock. Croziers
// (coiled young fronds) stand upright in the middle as two crossed cards.
// Normals lean toward a dome round the crown, so the clump shades as one soft
// mass.
//
// Three varieties share all of that:
// - PAINTED: each frond one painted card from the fern sheet, folded down its midrib;
// - LEAFLET: each frond a real compound leaf, a tapered stem (the rachis) with
//   pairs of leaflet stems, each with pairs of tiny painted leaves and one at
//   its tip; with Tiny Leaves at 0 the leaves sit straight on the rachis;
// - SPRIG: painted sprigs set at an angle along one stem, like louvres: a bush.

import { Builder } from "./builder";
import { clamp, DOWN, hexLinear, jround, rand, sign, smoothstep, tangentOn, UP, X_AXIS, type RGB } from "./hash";
import { BROAD_LEAVES, byLight, cardUv, CROZIERS, FRONDS, NARROW_LEAVES, palette, type Piece, SPRIG } from "./library";
import { placedTexel } from "./lod";
import { NO_AVOID, type Avoid, type Surface } from "./surface";
import { GrowthError, type PlantContext, type PlantOutput } from "./types";
import { rotate, V } from "./vec";

export type FernVariety = "PAINTED" | "LEAFLET" | "SPRIG";

export interface FernParams {
  // World-space generation error budget; authored settings stay unchanged.
  lodTexel: number;
  variety: FernVariety;
  fronds: number;
  length: number;
  lengthVar: number;
  droop: number;
  // Degrees.
  spread: number;
  lean: number;
  fold: number;
  twist: number;
  croziers: number;
  paintTint: number;
  seed: number;
  pinnae: number;
  leaflets: number;
  leafSize: number;
  leafCurve: number;
  leafForm: "SMOOTH" | "CREASED";
  mirrorPairs: boolean;
  leafVariation: number;
  // The fronds to pick from; empty is all.
  pieces: readonly Piece[];
  // The colours the leaves are tinted toward (linear), in any order.
  palette: readonly RGB[];
}

// What each variety starts from, by the add-on's property names: applied when
// a fern switches variety or is reset (fern.py VARIETY_DEFAULTS, through
// settings.py FERN_PROPS). The leaflet ones follow the stylised references:
// fewer, longer fronds of single leaves.
export const FERN_VARIETY_DEFAULTS: Record<FernVariety, Record<string, number | string | boolean>> = {
  PAINTED: { fronds: 18, fern_length: 0.45, spread: 50.0, droop: 0.55, fold: 0.55 },
  LEAFLET: {
    fronds: 9,
    fern_length: 0.55,
    spread: 52.0,
    droop: 0.42,
    pinnae: 16,
    leaflets: 0,
    fern_leaf_size: 0.8,
    leaf_curve: 0.5,
    leaf_form: "SMOOTH",
    mirror_pairs: true,
    leaf_variation: 0.3,
    fold: 0.55,
  },
  SPRIG: {
    fronds: 10,
    fern_length: 0.55,
    spread: 55.0,
    droop: 0.45,
    pinnae: 8,
    leaflets: 0,
    fern_leaf_size: 1.0,
    leaf_curve: 0.4,
    mirror_pairs: true,
    leaf_variation: 0.3,
    fold: 0.5,
  },
};

// math.radians: x times pi / 180, as CPython computes it.
const DEG = Math.PI / 180;
const GOLDEN = Math.PI * (3.0 - Math.sqrt(5.0)); // 137.5 degrees
const PAINT_SCALE = 0.6;
const CROWN_SKIP = 0.35; // fronds may touch in their lower third, near the crown, as real ones do
const SPRIG_ROLL = 0.55; // how far each sprig is turned about its axis (radians), like a louvre slat
// Tiny leaves: angle from their leaflet stem; a stalk (fraction of the leaf)
// that tucks the base a little into the stem so it reads as joined.
const TINY_ANGLE = 60.0;
const TINY_STALK = -0.03;
const PINNA_LEN = 0.2; // longest leaflet stem, as a fraction of the frond
// Tried in order when a frond would pass through one already placed: a change
// of angle (degrees), of turn (radians) and of length.
const NUDGES: [number, number, number][] = [];
for (const ln of [1.0, 0.8]) for (const de of [0.0, -10.0, 10.0, -20.0, 20.0, -32.0]) for (const da of [0.0, 0.25, -0.25, 0.5, -0.5]) NUDGES.push([de, da, ln]);
const CROZIER_TURNS = [0.0, 0.25, -0.25, 0.5, -0.5];
// Leaf pairs only lie higher, tilt or turn a little, and at most shrink to
// 85 %, so leaf sizes stay even; all turn about the leaf's base, so a leaf
// always stays joined to its stem. [tilt up (rad), turn (rad), size, raise (stem radii)]
const PAIR_VARIANTS: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 1, 0], [0, 0, 1, 0.8], [0.1, 0, 1, 0.8], [0.1, 0, 1, 0], [0.2, 0, 1, 0.8], [-0.1, 0, 1, 0.8],
  [0.3, 0, 1, 0.8], [0, 0.12, 1, 0.8], [0, -0.12, 1, 0.8], [0.15, 0.12, 1, 0.8], [0.15, -0.12, 1, 0.8],
  [0.1, 0, 0.85, 0.8], [0.25, 0, 0.85, 0.8], [0.2, 0.2, 0.85, 0.8], [0.2, -0.2, 0.85, 0.8],
];
const SAMPLE_A = [0.04, 0.15, 0.27, 0.39, 0.5, 0.61, 0.73, 0.85, 0.96];
const SAMPLE_X = [-1.0, -0.67, -0.33, 0.0, 0.33, 0.67, 1.0];
const ROCK_SAMPLES: readonly (readonly [number, number])[] = [
  [0.95, 0], [0.5, 0], [0.25, 0], [0.5, -0.9], [0.5, 0.9], [0.75, -0.8], [0.75, 0.8], [0.3, -0.8], [0.3, 0.8],
];
// From the painted twig.
const STEM_BASE = hexLinear("#4e4a30");
const STEM_MID = hexLinear("#616f3c");
const STEM_TIP = hexLinear("#74863f");
const CROWN_COLOUR = hexLinear("#3e3324");

function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function scale(c: RGB, k: number): RGB {
  return [c[0] * k, c[1] * k, c[2] * k];
}

// White moved toward the ratio that takes a piece's average paint to `shade`.
function tint(shade: RGB, avg: RGB, amount: number): RGB {
  const ratio: RGB = [shade[0] / Math.max(avg[0], 1e-3), shade[1] / Math.max(avg[1], 1e-3), shade[2] / Math.max(avg[2], 1e-3)];
  return mix([1.0, 1.0, 1.0], ratio, amount);
}

interface Frame {
  p: V;
  T: V;
  W: V;
  F: V;
}

// How wide a frond is: `reach(v)` its leafy half-width at height v (0 the
// crown, 1 the tip), `half` the widest it can be (the fold grows toward it);
// `lift` set for fronds whose sides rise in a V instead of folding down.
interface Shape {
  half: number;
  reach: (v: number) => number;
  lift: number | null;
}

interface Placed {
  frames: Frame[];
  shape: Shape;
  fold: number;
  centre: V;
  radius: number;
}

// A placed tiny leaf: its stalk point, its frame (along, across, face), its
// card size and visible length, and its curve.
interface LeafCard {
  base: V;
  dir: V;
  wv: V;
  n0: V;
  size: number;
  width: number;
  left: number;
  right: number;
  len: number;
  cup: number;
  curl: number;
  bend: number;
  profL: number[] | null;
  profR: number[] | null;
  centre: V;
  radius: number;
  samples: [number, number, number][] | null;
}

// One leaf of a group to place: (base, dir, face, len, side, piece, colour, toward).
type LeafAsk = [V, V, V, number, number, Piece, RGB, V | null];

// Down the midrib: each half tilts down from the centre line, curling a
// little more toward the edge, so a frond is a ridge, not a flat card.
function foldAngle(fold: number, edge: number, v: number): number {
  return fold * 0.95 * (0.6 + 0.8 * edge * edge) * Math.min(1.0, v * 6.0 + 0.3);
}

function cardSize(piece: Piece, length: number, widthScale = 1.0): [number, number] {
  const size = length / Math.max(0.5, 1.0 - piece.baseUv[1]);
  const width = size * piece.aspect * widthScale;
  return [width, width * Math.max(piece.baseUv[0], 1.0 - piece.baseUv[0])];
}

function profileAt(piece: Piece, v: number): number {
  const prof = piece.widthProfile;
  if (!prof || !prof.length) return Math.pow(Math.sin(Math.PI * Math.min(1.0, v * 1.1)), 0.6);
  const x = v * (prof.length - 1);
  const i = Math.min(prof.length - 2, Math.floor(x));
  return prof[i]! + (prof[i + 1]! - prof[i]!) * (x - i);
}

// Where a point `d` across a frond (signed, metres) sits: (across, up) in its W/F frame.
function across(shape: Shape, fold: number, d: number, v: number): [number, number] {
  if (shape.lift !== null) return [d * Math.cos(shape.lift), Math.abs(d) * Math.sin(shape.lift)];
  const th = foldAngle(fold, Math.abs(d) / shape.half, v);
  return [sign(d) * Math.abs(d) * Math.cos(th), -Math.abs(d) * Math.sin(th)];
}

// A sphere round the leafy part of a frond (above the crown zone), as three's
// Sphere.setFromPoints makes it (the box's centre), grown by `half`.
function bound(frames: readonly Frame[], half: number): [V, number] {
  const pts = frames.slice(Math.floor((frames.length - 1) * CROWN_SKIP)).map((f) => f.p);
  const lo = new V(Math.min(...pts.map((p) => p.x)), Math.min(...pts.map((p) => p.y)), Math.min(...pts.map((p) => p.z)));
  const hi = new V(Math.max(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.z)));
  const c = lo.add(hi).mul(0.5);
  return [c, Math.max(...pts.map((p) => p.sub(c).length)) + half];
}

const cellKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;

class Fern {
  readonly crown: V;
  readonly normal: V;
  readonly openT: V;
  readonly tanA: V;
  readonly tanB: V;
  readonly axis: V;
  readonly axA: V;
  readonly axB: V;
  readonly frondPool: readonly Piece[];
  readonly byLight: RGB[];
  readonly out: Builder;
  readonly dome: V;
  readonly placed: Placed[] = [];
  fronds = 0;
  leaves = 0;
  readonly sprig: boolean;
  readonly creased: boolean;
  leafStemR = 0.002; // radius of the stem the current leaves grow from
  readonly leafCell: number;
  readonly grid = new Map<string, LeafCard[]>();

  constructor(
    readonly surface: Surface,
    root: V,
    normal: V,
    openDir: V,
    readonly s: FernParams,
    readonly avoid: Avoid,
  ) {
    const p = s;
    this.normal = normal.normalized();
    const anchor = surface.nearest(root);
    if (anchor === null || anchor.distance > 0.15) throw new GrowthError("the crown is off its host: move it back onto the surface");
    this.crown = anchor.point.add(this.normal.mul(0.008));
    // Lean: the open side, flattened onto the rock's tangent plane.
    this.openT = tangentOn(openDir, this.normal);
    this.tanA = tangentOn(Math.abs(this.normal.z) < 0.9 ? UP : X_AXIS, this.normal);
    this.tanB = this.normal.cross(this.tanA).normalized();
    // The rosette's axis tilts toward the open side, so fronds stay evenly
    // spread round it instead of bunching up on one side.
    this.axis = this.normal.add(this.openT.mul(p.lean * 0.9)).normalized();
    this.axA = tangentOn(this.tanA, this.axis);
    this.axB = this.axis.cross(this.axA).normalized();
    this.frondPool = p.pieces.length ? [...p.pieces] : [...FRONDS];
    this.byLight = byLight(p.palette);
    this.out = new Builder(p.lodTexel);
    this.dome = this.crown.sub(this.normal.mul(0.3 * p.length)); // the centre of the clump's shading dome
    this.sprig = p.variety === "SPRIG";
    this.creased = p.leafForm === "CREASED";
    this.leafCell = Math.max(0.05, p.length * Math.max(1.0, p.leafSize) * (this.sprig ? 0.4 : jround(p.leaflets) === 0 ? 0.22 : 0.16));
  }

  r(i: number, salt: number): number {
    return rand(this.s.seed, i, salt);
  }

  // ---- frames and fit ------------------------------------------------------

  // Width (W) and face (F) directions along a centre line, with `rollTurns` of twist toward the tip.
  framesOf(line: readonly V[], rollTurns: number): Frame[] {
    const rows = line.length - 1;
    const out: Frame[] = [];
    let prevW: V | null = null;
    for (let row = 0; row <= rows; row++) {
      const T = line[Math.min(row + 1, rows)]!.sub(line[Math.max(row - 1, 0)]!).normalized();
      let W = T.cross(UP);
      if (W.lengthSquared < 0.02) {
        // An upright stalk keeps the last width axis.
        W = prevW !== null ? prevW.sub(T.mul(prevW.dot(T))) : T.cross(this.tanA);
      }
      W = W.normalized();
      if (prevW !== null && W.dot(prevW) < 0) W = W.neg();
      W = rotate(W, T, (rollTurns * row) / rows);
      let F = W.cross(T).normalized();
      if (F.z < 0 && prevW === null) {
        W = W.neg();
        F = F.neg();
      }
      prevW = W;
      out.push({ p: line[row]!, T, W, F });
    }
    return out;
  }

  // The centre line of a frond: rises from the crown along `dir0`, then droops toward the tip.
  frondLine(dir0: V, length: number, droop: number, steps: number): V[] {
    const ds = length / steps;
    const pts = [this.crown];
    let d = dir0;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      d = d.add(DOWN.mul(((droop * 3.2 * ds) / length) * (0.35 + t))).normalized();
      pts.push(pts[pts.length - 1]!.add(d.mul(ds)));
    }
    return pts;
  }

  // The index of the first point in the rock or another plant, or -1.
  firstBlocked(pts: readonly V[], pad: number): number {
    for (let i = 2; i < pts.length; i++) {
      const q = pts[i]!;
      if (this.surface.inside(q, pad) || this.avoid.hits(q, pad)) return i;
    }
    return -1;
  }

  // Bend a frond out of the crack: a line clear of the rock and other plants, or null.
  fitToRock(elev0: number, h0: V, length0: number, droop: number): [V[], number] | null {
    let elev = elev0;
    let length = length0;
    let droopNow = droop;
    let h = h0;
    for (let attempt = 0; attempt < 8; attempt++) {
      const d = this.axis.mul(Math.cos(elev)).add(h.mul(Math.sin(elev))).normalized();
      const pts = this.frondLine(d, length, droopNow, 12);
      const hit = this.firstBlocked(pts, 0.012);
      if (hit < 0) return [pts, length];
      if (hit >= 7 && attempt >= 3) {
        length *= (hit - 1) / 12; // a tight spot: a shorter frond
        continue;
      }
      if (attempt % 3 === 0) {
        elev *= 0.72; // stand up more, out of the crack
      } else if (attempt % 3 === 1) {
        h = h.lerp(this.openT, 0.5).normalized(); // turn toward open air, droop less
        droopNow *= 0.6;
      } else {
        h = rotate(h, this.normal, 0.6).normalized(); // turn and shorten
        length *= 0.85;
      }
    }
    return null;
  }

  // Whether the leafy part of a card dips into the rock: nine points across
  // its leafy width (folded as it will be drawn) on every row.
  cardHitsRock(frames: readonly Frame[], shape: Shape, fold: number, pad: number): boolean {
    const rows = frames.length - 1;
    for (let i = 1; i <= rows; i++) {
      const v = i / rows;
      const fr = frames[i]!;
      const reach = shape.reach(v) * 0.95;
      for (let k = -4; k <= 4; k++) {
        const [x, y] = across(shape, fold, (reach * k) / 4, v);
        const q = fr.p.add(fr.W.mul(x)).add(fr.F.mul(y));
        const hit = this.surface.nearest(q, pad * 4);
        if (hit !== null && hit.signed < pad) return true;
      }
    }
    return false;
  }

  // Whether a card would pass through (or touch) a frond already placed:
  // sampled along five lines, each sample tested against the nearest row of
  // every placed frond, within its leafy width and `gap` of its folded
  // surface, or crossing from one side of it to the other between rows. The
  // stalks near the crown, where all fronds meet, are ignored.
  collidesWithClump(frames: readonly Frame[], shape: Shape, fold: number, gap: number): boolean {
    const rows = frames.length - 1;
    const [centre, radius] = bound(frames, shape.half);
    for (const other of this.placed) {
      if (centre.sub(other.centre).length > radius + other.radius) continue;
      const oRows = other.frames.length - 1;
      const oStep = other.frames[1]!.p.sub(other.frames[0]!.p).length;
      for (const lateral of [-1.0, -0.5, 0.0, 0.5, 1.0]) {
        let prevH: number | null = null;
        for (let i = Math.ceil(rows * CROWN_SKIP); i <= rows; i++) {
          const v = i / rows;
          const fr = frames[i]!;
          const [x, y] = across(shape, fold, lateral * shape.reach(v) * 0.8, v);
          const q = fr.p.add(fr.W.mul(x)).add(fr.F.mul(y));
          let best = -1;
          let bestD = Infinity;
          other.frames.forEach((of, j) => {
            const dd = q.sub(of.p).lengthSquared;
            if (dd < bestD) {
              best = j;
              bestD = dd;
            }
          });
          const ov = best / oRows;
          const of = other.frames[best]!;
          const rel = q.sub(of.p);
          const b = rel.dot(of.W);
          if (ov < CROWN_SKIP || Math.abs(rel.dot(of.T)) > oStep * 0.75 || Math.abs(b) > other.shape.reach(ov)) {
            prevH = null;
            continue;
          }
          const surf =
            other.shape.lift !== null
              ? Math.abs(b) * Math.tan(other.shape.lift)
              : -Math.abs(b) * Math.sin(foldAngle(other.fold, Math.abs(b) / other.shape.half, ov));
          const hgt = rel.dot(of.F) - surf;
          if (Math.abs(hgt) < gap || (prevH !== null && sign(hgt) !== sign(prevH))) return true;
          prevH = hgt;
        }
      }
    }
    return false;
  }

  // ---- painted cards -------------------------------------------------------

  paintedShape(piece: Piece, length: number): Shape {
    const half = cardSize(piece, length)[1];
    return { half, reach: (v) => half * profileAt(piece, v), lift: null };
  }

  shadeIndex(key: number, age: number): number {
    const spread = (this.r(key, 8) - 0.5) * this.byLight.length * 0.4;
    return Math.min(this.byLight.length - 1, Math.max(0, jround((1.0 - age) * (this.byLight.length - 1) + spread)));
  }

  // One painted card along `frames`, folded down its midrib.
  addCard(piece: Piece, frames: readonly Frame[], length: number, age: number, key: number, fold: number): void {
    const cols = 8;
    const rows = frames.length - 1;
    const width = cardSize(piece, length)[0];
    // The painted colour tinted toward a green picked by age (outer, older fronds darker).
    const shade = this.byLight[this.shadeIndex(key, age)]!;
    const tinted = tint(shade, piece.avg!, this.s.paintTint);
    const tone = PAINT_SCALE * (0.92 + this.r(key, 5) * 0.12);
    const bu = piece.baseUv[0];
    const offset = this.out.length;
    for (let row = 0; row <= rows; row++) {
      const v = row / rows;
      const fr = frames[row]!;
      for (let col = 0; col <= cols; col++) {
        const u = col / cols;
        const du = u - bu;
        const edge = Math.abs(du) / Math.max(bu, 1.0 - bu);
        const side = sign(du);
        const th = foldAngle(fold, edge, v);
        const d = Math.abs(du) * width;
        const q = fr.p.add(fr.W.mul(side * d * Math.cos(th))).add(fr.F.mul(-d * Math.sin(th)));
        // Each half its own tilted normal (so the fold reads), blended toward the
        // dome round the crown (so the clump shades as one), lifted a little to the sky.
        const fn = fr.F.mul(Math.cos(th)).add(fr.W.mul(side * Math.sin(th)));
        const n = fn.lerp(q.sub(this.dome).normalized(), 0.35).normalized().add(UP.mul(0.3)).normalized();
        const f = (0.74 + 0.3 * smoothstep(v, 0.0, 0.7)) * (1.0 - 0.06 * edge); // darker toward the crown
        this.out.vertex(q, cardUv(piece, u, v), scale(tinted, tone * f), n);
      }
    }
    this.out.grid(offset, rows, cols);
  }

  // ---- leaflet and sprig fronds -------------------------------------------

  once(): boolean {
    return this.sprig || jround(this.s.leaflets) === 0;
  }

  // Angle of leaves (or leaflet stems) from the rachis, pointing tipward.
  pinnaAngle(v: number): number {
    if (this.sprig) return (56.0 - 12.0 * v) * DEG;
    return (this.once() ? 58.0 - 10.0 * v : 64.0 - 22.0 * v) * DEG;
  }

  outline(v: number): number {
    if (this.once()) {
      // Leaves about 60 % size at the base, largest a third of the way up, a quarter at the tip.
      if (v < 0.06) return 0.0;
      if (v < 0.3) return 0.6 + 0.4 * smoothstep(v, 0.06, 0.3);
      return 1.0 - 0.75 * Math.pow((v - 0.3) / 0.67, 1.2);
    }
    // A twice-divided frond: bare stalk, widest a little above it, to a point.
    if (v < 0.1) return 0.0;
    if (v < 0.2) return 0.8 + (0.2 * (v - 0.1)) / 0.1;
    return 1.0 - (0.8 * (v - 0.2)) / 0.8;
  }

  // Leaves rise from their stem in a V, more with Fold.
  leafLift(): number {
    return this.once() ? 0.6 * this.s.fold : 0.3 + 0.45 * this.s.fold;
  }

  pinnaLift(): number {
    return 0.35 * this.s.fold;
  }

  onceLen(): number {
    return this.sprig ? 0.3 : 0.32;
  }

  leafletShape(length: number): Shape {
    const lp = length * (this.once() ? this.onceLen() * this.s.leafSize : PINNA_LEN);
    const half = lp * Math.sin(this.pinnaAngle(0.3)) * 1.1;
    const lift = this.once() ? this.leafLift() : this.pinnaLift() + 0.4 * this.leafLift();
    return { half, reach: (v) => lp * this.outline(v) * Math.sin(this.pinnaAngle(v)) * 1.1, lift };
  }

  stemColour(f: number): RGB {
    const c = f < 0.4 ? mix(STEM_BASE, STEM_MID, f / 0.4) : mix(STEM_MID, STEM_TIP, (f - 0.4) / 0.6);
    return scale(c, 0.6);
  }

  leafCard(base: V, d: V, face: V, length: number, piece: Piece, toward: V | null = null): LeafCard {
    const lc = this.s.leafCurve;
    const size = length / Math.max(0.5, 1.0 - piece.baseUv[1]);
    const width = size * piece.aspect;
    let wv = d.cross(face).normalized();
    let n0 = wv.cross(d).normalized();
    if (n0.dot(face) < 0) {
      wv = wv.neg();
      n0 = n0.neg();
    }
    // A crease down the midrib (edges up), the tip curling down, and (single
    // leaves) a sideways sweep toward the frond tip, sickle-shaped.
    const cup = this.sprig ? 0.06 * lc : this.creased ? 0.25 * lc : 0.02 + 0.16 * lc;
    const curl = this.sprig ? 0.02 + 0.12 * lc : this.creased ? 0.28 * lc : 0.03 + 0.2 * lc;
    const bend = toward !== null && this.once() && !this.sprig ? (this.creased ? 0.2 * lc : 0.03 + 0.14 * lc) * sign(toward.dot(wv)) : 0.0;
    return {
      base,
      dir: d,
      wv,
      n0,
      len: length,
      size,
      width,
      left: width * piece.baseUv[0],
      right: width * (1.0 - piece.baseUv[0]),
      cup,
      curl,
      bend,
      profL: piece.profileLeft,
      profR: piece.profileRight,
      centre: base.add(d.mul(length * 0.5)),
      radius: Math.hypot(length * 0.5, width) + 0.002,
      samples: null,
    };
  }

  // The leaf's half-width at `a` along it, on the side of `x`.
  static halfW(c: LeafCard, a: number, x: number): number {
    const t = a / c.len;
    if (t <= 0 || t >= 1) return 0.0;
    const prof = x < 0 ? c.profL : c.profR;
    if (!prof || !prof.length) return (x < 0 ? c.left : c.right) * Math.sqrt(4 * t * (1 - t));
    // The leaf's measured outline (and a 4 % margin): leaves are tested by their real shape.
    const f = t * (prof.length - 1);
    const i = Math.min(prof.length - 2, Math.floor(f));
    return (prof[i]! + (prof[i + 1]! - prof[i]!) * (f - i)) * c.width * 1.04 + 0.0005;
  }

  // The leaf's surface over its flat frame: cupped, edges up, the tip curling down.
  static height(c: LeafCard, a: number, x: number): number {
    return c.cup * Math.abs(x) - Math.max(0.0, a / c.size) ** 2 * c.size * c.curl;
  }

  static bendAt(c: LeafCard, a: number): number {
    return c.bend ? c.bend * c.len * (Math.max(0.0, a) / c.len) ** 2 : 0.0;
  }

  pointOn(c: LeafCard, a: number, x: number): V {
    return c.base
      .add(c.dir.mul(a))
      .add(c.wv.mul(x + Fern.bendAt(c, a)))
      .add(c.n0.mul(Fern.height(c, a, x)));
  }

  samples(c: LeafCard): [number, number, number][] {
    if (c.samples === null) {
      const pts: [number, number, number][] = [];
      for (const af of SAMPLE_A) {
        const a = af * c.len;
        for (const xf of SAMPLE_X) {
          const x = xf * Fern.halfW(c, a, xf);
          const q = this.pointOn(c, a, x);
          pts.push([q.x, q.y, q.z]);
        }
      }
      c.samples = pts;
    }
    return c.samples;
  }

  // Whether leaf `c` touches or passes through leaf `o`: points across `c`
  // measured against `o`'s surface; one within `gap` of it inside its
  // outline, or two neighbours on opposite sides of it, is a clash.
  leafClash(c: LeafCard, o: LeafCard, skip = 0.0): boolean {
    const gap = Math.max(0.0012, Math.min(0.0025, 0.03 * Math.min(c.len, o.len))); // a few millimetres
    const rel = c.centre.sub(o.base);
    const ch = rel.dot(o.n0);
    const ca = rel.dot(o.dir);
    const cw = rel.dot(o.wv);
    if (ch > c.radius + o.cup * Math.max(o.left, o.right) + gap || ch < -c.radius - o.curl * o.size - gap) return false;
    const reach = Math.abs(o.bend) * o.len;
    if (ca < -c.radius || ca > o.len + c.radius || cw < -o.left - c.radius - reach || cw > o.right + c.radius + reach) return false;
    const pts = this.samples(c);
    const { x: bx, y: by, z: bz } = o.base;
    const { x: dx, y: dy, z: dz } = o.dir;
    const { x: wx, y: wy, z: wz } = o.wv;
    const { x: nx, y: ny, z: nz } = o.n0;
    const nxs = SAMPLE_X.length;
    const heights: (number | null)[] = new Array<number | null>(pts.length).fill(null);
    for (let k = 0; k < pts.length; k++) {
      const [px, py, pz] = pts[k]!;
      // Leaves that meet at the stem may touch over their first part, as real leaflets do.
      if (skip && SAMPLE_A[Math.floor(k / nxs)]! < skip) continue;
      const qx = px - bx;
      const qy = py - by;
      const qz = pz - bz;
      const ao = qx * dx + qy * dy + qz * dz;
      if (ao <= skip * o.len || ao >= o.len) continue;
      const xo = qx * wx + qy * wy + qz * wz - Fern.bendAt(o, ao);
      if (Math.abs(xo) > Fern.halfW(o, ao, xo)) continue;
      const g = qx * nx + qy * ny + qz * nz - Fern.height(o, ao, xo);
      if (Math.abs(g) < gap) return true;
      heights[k] = g;
    }
    for (let i = 0; i < SAMPLE_A.length; i++) {
      for (let j = 0; j < nxs; j++) {
        const k = i * nxs + j;
        const h = heights[k];
        if (h === null || h === undefined) continue;
        if (j + 1 < nxs && heights[k + 1] !== null && sign(heights[k + 1]!) !== sign(h)) return true;
        if (i + 1 < SAMPLE_A.length && heights[k + nxs] !== null && sign(heights[k + nxs]!) !== sign(h)) return true;
      }
    }
    return false;
  }

  cell(q: V): [number, number, number] {
    return [Math.floor(q.x / this.leafCell), Math.floor(q.y / this.leafCell), Math.floor(q.z / this.leafCell)];
  }

  leavesNear(q: V, reach: number): LeafCard[] {
    const [gx, gy, gz] = this.cell(q);
    const out: LeafCard[] = [];
    for (const dx of [-1, 0, 1]) {
      for (const dy of [-1, 0, 1]) {
        for (const dz of [-1, 0, 1]) {
          for (const o of this.grid.get(cellKey(gx + dx, gy + dy, gz + dz)) ?? []) {
            if (o.centre.sub(q).length <= o.radius + reach) out.push(o);
          }
        }
      }
    }
    return out;
  }

  clashes(c: LeafCard, near: readonly LeafCard[]): boolean {
    for (const o of near) {
      if (o.centre.sub(c.centre).length > o.radius + c.radius) continue;
      const skip = c.base.sub(o.base).length < 0.3 * Math.min(c.len, o.len) ? 0.2 : 0.0;
      if (this.leafClash(c, o, skip) || this.leafClash(o, c, skip)) return true;
    }
    return false;
  }

  touchesRock(c: LeafCard): boolean {
    for (const [af, xf] of ROCK_SAMPLES) {
      const a = af * c.len;
      if (this.surface.inside(this.pointOn(c, a, xf * Fern.halfW(c, a, xf)), 0.004)) return true;
    }
    return false;
  }

  // Place a pair of opposite leaves (or one tip leaf) together: both get the
  // same change, so the two sides stay alike; if no change fits both, neither
  // is added.
  addLeafGroup(group: readonly LeafAsk[]): boolean {
    const near = this.leavesNear(group[0]![0], Math.max(...group.map((g) => g[3])) * 1.25 + 0.004);
    for (const [up, turn, scl, lift] of PAIR_VARIANTS) {
      const cards: LeafCard[] = [];
      for (const [base0, d0, face, length, side, piece, _colour, toward] of group) {
        let d = d0;
        if (turn) d = rotate(d, face, turn * side); // mirrored on the two sides
        if (up) {
          const fp = face.sub(d.mul(face.dot(d))).normalized();
          d = d.mul(Math.cos(up)).add(fp.mul(Math.sin(up))).normalized();
        }
        // The base sits on the stem, tucked in a little, raised at most a stem
        // radius, so no leaf floats; leaves make room only by turning about it.
        let base = base0.add(d.mul(TINY_STALK * length * scl));
        if (lift) base = base.add(face.mul(lift * this.leafStemR));
        cards.push(this.leafCard(base, d, face, length * scl, piece, toward));
      }
      if (cards.some((c) => this.touchesRock(c))) continue;
      if (cards.some((c) => this.clashes(c, near))) continue;
      if (cards.length === 2 && (this.leafClash(cards[0]!, cards[1]!, 0.2) || this.leafClash(cards[1]!, cards[0]!, 0.2))) continue;
      cards.forEach((c, i) => {
        const g = group[i]!;
        this.writeLeaf(c, g[5], g[6]);
        const key = cellKey(...this.cell(c.centre));
        const list = this.grid.get(key);
        if (list) list.push(c);
        else this.grid.set(key, [c]);
      });
      return true;
    }
    return false;
  }

  // A tiny leaf: columns at its edges and on its midrib (so a crease runs
  // down the middle), more rows on a big single leaf for a smooth curve.
  writeLeaf(c: LeafCard, piece: Piece, colour: RGB): void {
    const rows = this.once() ? 4 : 3;
    const us = [0.0, piece.baseUv[0], 1.0];
    const tilt = Math.max(this.once() ? 0.45 : 0.15, c.cup * 1.5);
    const offset = this.out.length;
    for (let row = 0; row <= rows; row++) {
      for (let col = 0; col < 3; col++) {
        const v = row / rows;
        const u = us[col]!;
        const dv = v - piece.baseUv[1];
        const du = u - piece.baseUv[0];
        const side = col === 1 ? 0.0 : sign(du);
        const q = this.pointOn(c, dv * c.size, du * c.width);
        // Each half its own tilt, so a creased leaf shows a lighter and a darker half.
        let n = c.n0
          .mul(0.96)
          .add(c.wv.mul(-side * tilt))
          .lerp(q.sub(this.dome).normalized(), 0.3)
          .normalized();
        n = n.add(UP.mul(0.25)).normalized();
        this.out.vertex(q, cardUv(piece, u, v), colour, n);
      }
    }
    this.out.grid(offset, rows, 2);
    this.leaves += 1;
  }

  // The frond's green (by age), tinted from the leaf's own paint, darker
  // toward the crown; with Leaf Variation each leaf shifts to a neighbouring
  // green and lighter or darker. A sprig steps from the darkest greens at its
  // base to the lightest at its tip.
  leafColour(piece: Piece, v: number, k2: number, shadeIdx: number): RGB {
    const s = this.s;
    const n = this.byLight.length;
    const jitter = jround((this.r(k2, 11) - 0.5) * s.leafVariation * n * 0.9);
    const grad = this.sprig ? jround((clamp(v, 0.0, 1.0) - 0.5) * (n - 1) * 1.4) : 0;
    const start = this.sprig ? jround((n - 1) / 2) : shadeIdx;
    const sh = this.byLight[Math.min(n - 1, Math.max(0, start + grad + jitter))]!;
    const c = tint(sh, piece.avg!, s.paintTint);
    const tone = this.sprig ? 0.6 + 0.62 * smoothstep(v, 0.0, 1.0) : 0.74 + 0.3 * smoothstep(v, 0.0, 0.7);
    return scale(c, PAINT_SCALE * (0.9 + 0.16 * this.r(k2, 5)) * (1.0 + (this.r(k2, 12) - 0.5) * 0.5 * s.leafVariation) * tone);
  }

  // A compound frond along `frames`: rachis, leaflet stems, tiny leaves.
  buildLeafletFrond(frames: readonly Frame[], length: number, age: number, key: number): void {
    const s = this.s;
    const rows = frames.length - 1;
    const line = frames.map((f) => f.p);
    const along = [0.0];
    for (let i = 1; i <= rows; i++) along.push(along[along.length - 1]! + line[i]!.sub(line[i - 1]!).length);
    const rachisR = Math.max(0.0016, length * 0.0045); // thin, as in the references
    this.leafStemR = this.once() ? rachisR : rachisR * 0.3;
    // Sprigs are kept apart only from sprigs on the same stem; fronds may cross.
    if (this.sprig) this.grid.clear();
    this.out.tube(line, rachisR, (f) => this.stemColour(f), 6, 0.22);
    const shadeIdx = this.shadeIndex(key, age);

    const sizeJitter = (k2: number): number => 1.0 + (this.r(k2, 13) - 0.5) * 0.5 * s.leafVariation;

    const frameAt = (v: number): [V, V, V, V, number] => {
      const x = v * rows;
      const i0 = Math.min(rows - 1, Math.floor(x));
      const f = x - i0;
      const a = frames[i0]!;
      const b = frames[i0 + 1]!;
      return [
        a.p.lerp(b.p, f),
        a.T.lerp(b.T, f).normalized(),
        a.W.lerp(b.W, f).normalized(),
        a.F.lerp(b.F, f).normalized(),
        along[i0]! + (along[i0 + 1]! - along[i0]!) * f,
      ];
    };

    const mirror = s.mirrorPairs;
    const P = jround(s.pinnae);
    const L = this.sprig ? 0 : jround(s.leaflets);
    const lp = length * PINNA_LEN;
    const leafBase = lp * 0.45 * s.leafSize; // the largest tiny leaf: 45 % of the longest leaflet stem
    // One leaf shape per frond for single leaves (both sides and every pair match).
    const frondPiece = this.sprig ? SPRIG : NARROW_LEAVES[Math.floor(this.r(key, 17) * NARROW_LEAVES.length) % NARROW_LEAVES.length]!;
    for (let i = 0; i < P; i++) {
      // Opposite pairs: both sides share one position, length, leaf shape and colour.
      const v = this.once() ? Math.min(0.95, 0.08 + (0.86 * i) / Math.max(1, P - 0.5)) : Math.min(0.97, 0.12 + (0.85 * i) / P);
      const k2 = key * 1000 + i;
      let pl = (this.once() ? length * this.onceLen() * s.leafSize : lp) * this.outline(v) * (0.95 + 0.1 * this.r(k2, 1));
      if (pl < length * 0.02) continue;
      const [fp, fT, fW, fF] = frameAt(v);
      const ang = this.pinnaAngle(v);
      const lift = this.once() ? this.leafLift() : this.pinnaLift();
      const piece = L === 0 ? frondPiece : BROAD_LEAVES[Math.floor(this.r(k2, 7) * BROAD_LEAVES.length) % BROAD_LEAVES.length]!;
      const dirs = [-1.0, 1.0].map((side) =>
        fW
          .mul(side * Math.sin(ang))
          .add(fT.mul(Math.cos(ang)))
          .mul(Math.cos(lift))
          .add(fF.mul(Math.sin(lift)))
          .normalized(),
      );
      if (L === 0) {
        // Once divided: one leaf a side, straight on the rachis. Mirrored pairs
        // share size and colour; otherwise each side varies on its own.
        // Sprigs are set like louvres, each turned about its axis toward the
        // frond tip, so neighbours lie over one another without crossing.
        const face = this.sprig ? fF.mul(Math.cos(SPRIG_ROLL)).add(fT.mul(Math.sin(SPRIG_ROLL))).normalized() : fF;
        const group: LeafAsk[] = [];
        [-1.0, 1.0].forEach((side, n) => {
          const kk = mirror ? k2 : k2 * 2 + n;
          const pc = n || !mirror ? piece : piece.mirror();
          group.push([fp, dirs[n]!, face, pl * sizeJitter(kk), side, pc, this.leafColour(piece, v, kk, shadeIdx), fT]);
        });
        this.addLeafGroup(group);
        continue;
      }
      // The leaflet stems curl down a little and sweep toward the frond tip;
      // both stop where either would enter the rock, so the pair stays even.
      const steps = 4;
      let stems: V[][] = [];
      for (const dir0 of dirs) {
        const pts = [fp];
        let d = dir0;
        for (let j = 0; j < steps; j++) {
          d = d.add(fF.mul(-0.035)).add(fT.mul(0.05)).normalized();
          pts.push(pts[pts.length - 1]!.add(d.mul(pl / steps)));
        }
        stems.push(pts);
      }
      let keep = steps;
      for (const pts of stems) {
        for (let j = 1; j <= steps; j++) {
          if (this.surface.inside(pts[j]!, 0.006)) {
            keep = Math.min(keep, j - 1);
            break;
          }
        }
      }
      if (keep < 2) continue;
      stems = stems.map((pts) => pts.slice(0, keep + 1));
      pl *= keep / steps;
      const stemC = this.stemColour(v * 0.6 + 0.3);
      const at: V[][] = [];
      for (const pts of stems) {
        this.out.tube(pts, rachisR * 0.3 * (1.0 - 0.4 * v), () => stemC, 4, 0.35);
        at.push(pts);
      }

      const pointAt = (pts: readonly V[], u: number): [V, V] => {
        const x = u * (pts.length - 1);
        const j0 = Math.min(pts.length - 2, Math.floor(x));
        const f = x - j0;
        return [pts[j0]!.lerp(pts[j0 + 1]!, f), pts[j0 + 1]!.sub(pts[j0]!).normalized()];
      };

      const la = TINY_ANGLE * DEG;
      for (const n of [0, 1]) {
        // Opposite pairs of tiny leaves, alike on both sides: largest at the
        // leaflet's base, about half at its tip, smaller toward the frond tip.
        for (let j = 0; j < L; j++) {
          const u = 0.16 + (0.78 * j) / L;
          const [ap, atT] = pointAt(at[n]!, u);
          const pw = fF.cross(atT).normalized();
          const ll = leafBase * this.outline(v) * (1.15 - 0.6 * u);
          const group: LeafAsk[] = [];
          for (const side2 of [-1.0, 1.0]) {
            let ldir = pw.mul(side2 * Math.sin(la)).add(atT.mul(Math.cos(la))).normalized();
            ldir = ldir.mul(Math.cos(this.leafLift())).add(fF.mul(Math.sin(this.leafLift()))).normalized(); // rising in a V
            const kk = mirror ? k2 * 64 + n * 16 + j : k2 * 64 + n * 16 + j * 2 + (side2 > 0 ? 1 : 0) + 5000;
            const pc = side2 > 0 || !mirror ? piece : piece.mirror();
            group.push([ap, ldir, fF, ll * sizeJitter(kk), side2 * (n ? 1.0 : -1.0), pc, this.leafColour(piece, v + 0.15 * u, kk, shadeIdx), null]);
          }
          this.addLeafGroup(group);
        }
        const [tp, tt] = pointAt(at[n]!, 1.0);
        this.addLeafGroup([[tp, tt, fF, leafBase * this.outline(v) * 0.55, 1.0, piece, this.leafColour(piece, v + 0.15, k2, shadeIdx), null]]);
      }
    }
    if (L === 0) {
      // One leaf on the very tip of the frond.
      const end = frames[rows]!;
      this.addLeafGroup([
        [end.p, end.T, end.F, length * this.onceLen() * s.leafSize * 0.3, 1.0, frondPiece, this.leafColour(frondPiece, 1.0, key * 1000 + 999, shadeIdx), null],
      ]);
    }
  }

  // ---- the clump -----------------------------------------------------------

  grow(): void {
    const s = this.s;
    const n = jround(s.fronds);
    const phase = this.r(0, 1) * Math.PI * 2.0;
    const gap = 0.012 * Math.max(0.5, s.length / 0.45);
    const leafy = s.variety !== "PAINTED";
    const nudges = NUDGES;
    const variants: [number, number][] = [
      [1.0, 1.0],
      [0.55, 0.0],
      [0.2, 0.0],
    ];
    // Outer fronds first: they lie lowest and are the hardest to fit; younger
    // ones then find a layer above them. Last resorts are shorter fronds.
    for (let k = n - 1; k >= 0; k--) {
      const t = n > 1 ? k / (n - 1) : 0.5; // 0 a young inner frond, 1 an old outer one
      const piece = this.frondPool[Math.floor(this.r(k, 7) * this.frondPool.length) % this.frondPool.length]!;
      const length0 = s.length * (0.65 + 0.45 * t) * (1.0 + (this.r(k, 2) - 0.5) * 2.0 * s.lengthVar) * (leafy ? 1.0 : Math.sqrt(piece.scale));

      const shapeOf = (length: number): Shape => (leafy ? this.leafletShape(length) : this.paintedShape(piece, length));

      const elev0 = s.spread * (0.35 + 1.0 * t) + (this.r(k, 3) - 0.5) * 12.0;
      const az = phase + k * GOLDEN;
      const droop = s.droop * (0.55 + 0.7 * t) * (0.85 + 0.3 * this.r(k, 4));
      const roll = (this.r(k, 6) - 0.5) * 2.0 * s.twist * 1.2;
      for (const [dElev, dAz, lenScale] of nudges) {
        const h = this.axA.mul(Math.cos(az + dAz)).add(this.axB.mul(Math.sin(az + dAz)));
        const elev = clamp(elev0 + dElev, 3.0, 88.0) * DEG;
        // Against the rock a frond can also droop less or untwist so its edges clear the stone.
        let fit: [V[], number] | null = null;
        let frames: Frame[] | null = null;
        for (const [droopScale, rollScale] of variants) {
          const f = this.fitToRock(elev, h, length0 * lenScale, droop * droopScale);
          if (f === null) continue;
          const fr = this.framesOf(f[0], roll * rollScale);
          let test = shapeOf(f[1]);
          if (leafy) {
            // Leaflet fronds are see-through, and their leaves test the rock themselves.
            const reach = test.reach;
            test = { half: test.half, reach: (v) => reach(v) * 0.7, lift: test.lift };
          }
          if (this.cardHitsRock(fr, test, s.fold, 0.008)) continue;
          fit = f;
          frames = fr;
          break;
        }
        if (fit === null || frames === null) continue;
        const shape = shapeOf(fit[1]);
        if (!this.sprig && this.collidesWithClump(frames, shape, s.fold, gap)) continue; // sprig fronds may cross each other
        if (leafy) this.buildLeafletFrond(frames, fit[1], t, k);
        else this.addCard(piece, frames, fit[1], t, k, s.fold);
        const [centre, radius] = bound(frames, shape.half);
        this.placed.push({ frames, shape, fold: s.fold, centre, radius });
        this.fronds += 1;
        break;
      }
    }
    // Croziers: young coiled fronds, upright in the middle, two crossed cards each.
    for (let c = 0; c < jround(s.croziers); c++) {
      const key = 1000 + c;
      const piece = CROZIERS[Math.floor(this.r(key, 7) * CROZIERS.length) % CROZIERS.length]!;
      const length = s.length * (0.22 + 0.1 * this.r(key, 2)) * (leafy ? 0.6 : 1.0); // small beside long leaflet fronds
      for (const dAz of CROZIER_TURNS) {
        const az = phase + 0.7 + c * 2.3 + dAz;
        const h = this.tanA.mul(Math.cos(az)).add(this.tanB.mul(Math.sin(az)));
        const d = this.normal.mul(0.92).add(h.mul(0.3)).add(UP.mul(0.4)).normalized();
        const line = this.frondLine(d, length, 0.05, 6);
        if (this.firstBlocked(line, 0.01) >= 0) continue;
        const a = this.framesOf(line, 0.0);
        const b = this.framesOf(line, 0.0).map((f) => ({ p: f.p, T: f.T, W: f.F, F: f.W.neg() }));
        const shape = this.paintedShape(piece, length);
        if (this.cardHitsRock(a, shape, 0.0, 0.003) || this.cardHitsRock(b, shape, 0.0, 0.003)) continue;
        if (this.collidesWithClump(a, shape, 0.0, gap * 0.5) || this.collidesWithClump(b, shape, 0.0, gap * 0.5)) continue;
        this.addCard(piece, a, length, 0.0, key, 0.0);
        this.addCard(piece, b, length, 0.0, key, 0.0);
        break;
      }
    }
    // A dark knot at the crown hides where the fronds meet the rock.
    this.out.knot(this.crown, this.normal, Math.max(0.008, s.length * (leafy ? 0.03 : 0.055)), CROWN_COLOUR);
  }
}

// Grow a fern clump with its crown at `root` (a world point on or near the
// surface), the surface `normal` there and the `openDir` it leans toward
// (fern.py `grow`, without its `quick` spot test, which only the add-on's
// scatter used). Throws a GrowthError when it cannot.
export function grow(surface: Surface, root: V, normal: V, openDir: V, p: FernParams, avoid: Avoid = NO_AVOID): { out: Builder; fronds: number; leaves: number } {
  const f = new Fern(surface, root, normal, openDir, p, avoid);
  f.grow();
  return { out: f.out, fronds: f.fronds, leaves: f.leaves };
}

// A fern's settings by the add-on's property names (settings.py
// `fern_params` at scale 1), the frond pieces it may pick from among them.
export function fernParams(values: PlantContext["values"], seed: number, lodTexel: number): FernParams {
  const num = (k: string): number => Number(values(k));
  const mask = values("frond_pieces") as boolean[];
  return {
    lodTexel,
    variety: values("variety") as FernVariety,
    fronds: num("fronds"),
    length: num("fern_length"),
    lengthVar: num("length_var"),
    droop: num("droop"),
    spread: num("spread"),
    lean: num("lean"),
    fold: num("fold"),
    twist: num("twist"),
    croziers: num("croziers"),
    paintTint: num("paint_tint"),
    seed,
    pinnae: num("pinnae"),
    leaflets: num("leaflets"),
    leafSize: num("fern_leaf_size"),
    leafCurve: num("leaf_curve"),
    leafForm: values("leaf_form") as FernParams["leafForm"],
    mirrorPairs: Boolean(values("mirror_pairs")),
    leafVariation: num("leaf_variation"),
    pieces: FRONDS.filter((_p, i) => i < mask.length && mask[i]),
    palette: palette(values("palette") as string[]),
  };
}

// How far from its root a fern can reach (settings.py `reach` at scale 1): a
// sphere nothing outside of which can change how it grows.
export function fernReach(values: PlantContext["values"]): number {
  return Number(values("fern_length")) * (1.0 + Number(values("length_var"))) * 1.3 + 0.1;
}

// A fern decoration, as foliage/ops.py `rebuild` grows one: its detail budget
// from its nearest possible point's depth behind the play plane.
export function growFern(ctx: PlantContext): PlantOutput {
  const texel = placedTexel(ctx.root.y - fernReach(ctx.values), ctx.slope);
  const p = fernParams(ctx.values, ctx.seed, texel);
  const { out, fronds, leaves } = grow(ctx.host.surface, ctx.root, ctx.normal, ctx.direction, p);
  const arrays = out.arrays();
  return {
    parts: [{ name: "fern", arrays, look: { look: "foliage" }, castShadow: true }],
    stats: { fronds, leaves, triangles: arrays.index.length / 3 },
  };
}
