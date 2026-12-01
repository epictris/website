// The painted pieces every plant is cut from, and where each sits in the one
// atlas they share (tools/blender/foliage/library.py, which documents the
// sheets and why they are packed so). The tables are the add-on's own
// (tools/blender/foliage/pieces/*.json), read here rather than copied, and the
// atlas is the one the add-on drew (`foliage-atlas-v1.png`, docs/foliage.md).

import { hexLinear, type RGB } from "./hash";
import leavesJson from "../../tools/blender/foliage/pieces/leaves.json";
import fernsJson from "../../tools/blender/foliage/pieces/ferns.json";
import leafletsJson from "../../tools/blender/foliage/pieces/leaflets.json";
import sprigJson from "../../tools/blender/foliage/pieces/sprig.json";

export const ATLAS_VERSION = 1;
export const ATLAS_NAME = `foliage-atlas-v${ATLAS_VERSION}.png`;

// The greens leaves are tinted with (sRGB), as the add-on's `SHADES`: a
// fern's or vine's palette until one is chosen (the schema's `palette`
// default, tools/blender/decoration_schema_export.py `GAME_FIELDS`).
export const SHADES: readonly (readonly [string, string, string])[] = [
  ["forest", "Forest", "#2c4f25"],
  ["pine", "Pine", "#2e6142"],
  ["moss", "Moss", "#47752c"],
  ["leaf", "Leaf", "#64933a"],
  ["fresh", "Fresh", "#70993a"],
  ["lime", "Lime", "#839c3c"],
];

// A palette (sRGB `#rrggbb`) as linear colours; an empty one is the leaf
// green, as the add-on's `shades` gave when no green was chosen.
export function palette(hexes: readonly string[]): RGB[] {
  const out = hexes.map(hexLinear);
  return out.length ? out : [hexLinear(SHADES[3]![2])];
}

// The add-on's greens picked by its `shades` mask, as a palette: what a
// parity case that sets the mask grows with.
export function shadesPalette(mask: readonly boolean[]): string[] {
  return SHADES.filter((_s, i) => mask[i] !== false).map(([, , h]) => h);
}

const lum = (c: RGB): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
// Colours sorted dark to light, so "age" can walk along them (stable, as
// Python's `sorted`).
export function byLight(colours: readonly RGB[]): RGB[] {
  return colours
    .map((c, i) => ({ c, i }))
    .sort((a, b) => lum(a.c) - lum(b.c) || a.i - b.i)
    .map((x) => x.c);
}

// A plant's vertex colours times its Brightness, in place.
export function brighten(color: Float64Array, brightness: number): void {
  if (brightness !== 1) for (let i = 0; i < color.length; i++) color[i] = color[i]! * brightness;
}

// What a painted piece is multiplied by so its average paint `avg` takes the
// colour `shade`, as bright as the paint at `amount` 0 and as the shade at 1:
// the colour is always the shade's, so a non-green palette is never pulled
// back to the paint's green (library.py `tint`).
export function tint(shade: RGB, avg: RGB, amount: number): RGB {
  const k = 1.0 + (lum(avg) / Math.max(lum(shade), 1e-6) - 1.0) * (1.0 - amount);
  return [(shade[0] * k) / Math.max(avg[0], 1e-3), (shade[1] * k) / Math.max(avg[1], 1e-3), (shade[2] * k) / Math.max(avg[2], 1e-3)];
}

// The atlas layout, in pixels with y up from its bottom (Blender's and the
// tables' convention): each sheet halved and placed at its offset.
const SCALE = 0.5;
const GUTTER = 16;
const SHEETS: Record<string, [number, number]> = {
  leaves: [2048, 2387],
  ferns: [2048, 1023],
  leaflets: [2048, 1428],
  sprig: [419, 825],
};
export const ATLAS_W = 2048;
export const ATLAS_H = 1728;

const HALF: Record<string, [number, number]> = Object.fromEntries(Object.entries(SHEETS).map(([k, [w, h]]) => [k, [Math.ceil(w / 2), Math.ceil(h / 2)]]));
const LAYOUT: Record<string, [number, number]> = (() => {
  const col = ATLAS_W / 2;
  const out: Record<string, [number, number]> = {};
  out["leaves"] = [0, ATLAS_H - HALF["leaves"]![1]];
  out["ferns"] = [0, out["leaves"]![1] - GUTTER - HALF["ferns"]![1]];
  out["leaflets"] = [col, ATLAS_H - HALF["leaflets"]![1]];
  out["sprig"] = [col, out["leaflets"]![1] - GUTTER - HALF["sprig"]![1]];
  return out;
})();
// The solid white cell stems and crowns sample: right of the sprig, under the leaflets.
const SOLID = [ATLAS_W / 2 + HALF["sprig"]![0] + 2 * GUTTER, LAYOUT["leaflets"]![1] - GUTTER - 64, 64, 64] as const;
export const SOLID_UV: readonly [number, number] = [(SOLID[0] + SOLID[2] / 2) / ATLAS_W, (SOLID[1] + SOLID[3] / 2) / ATLAS_H];

function remap(sheet: string, rect: readonly number[]): [number, number, number, number] {
  const [x, y] = LAYOUT[sheet]!;
  const [w0, h0] = SHEETS[sheet]!;
  const w = w0 * SCALE;
  const h = h0 * SCALE;
  const [u, v, rw, rh] = rect as [number, number, number, number];
  return [(x + u * w) / ATLAS_W, (y + v * h) / ATLAS_H, (rw * w) / ATLAS_W, (rh * h) / ATLAS_H];
}

interface PieceJson {
  id: string;
  kind?: string;
  geometryAspect: number;
  baseUv: number[];
  atlasRect: number[];
  scale?: number;
  keepColour?: boolean;
  avgColour?: string;
  widthProfile?: number[];
  profileLeft?: number[];
  profileRight?: number[];
}

// One painted piece: its atlas rect (u, v, w, h with v up) and the
// measurements the generators use.
export class Piece {
  id: string;
  kind: string;
  aspect: number;
  baseUv: [number, number];
  rect: [number, number, number, number];
  scale: number;
  keepColour: boolean;
  avg: RGB | null;
  widthProfile: number[] | null;
  profileLeft: number[] | null;
  profileRight: number[] | null;
  mirrored = false;

  constructor(d: PieceJson, sheet: string, kind?: string) {
    this.id = d.id;
    this.kind = kind ?? d.kind ?? "leaf";
    this.aspect = d.geometryAspect;
    this.baseUv = [d.baseUv[0]!, d.baseUv[1]!];
    this.rect = remap(sheet, d.atlasRect);
    this.scale = d.scale ?? 1;
    this.keepColour = d.keepColour ?? false;
    this.avg = d.avgColour ? hexLinear(d.avgColour) : null;
    this.widthProfile = d.widthProfile ?? null;
    this.profileLeft = d.profileLeft ?? null;
    this.profileRight = d.profileRight ?? null;
  }

  // The same piece flipped left to right, for the other leaf of a pair.
  mirror(): Piece {
    const m = Object.create(Piece.prototype) as Piece;
    Object.assign(m, this);
    m.baseUv = [1 - this.baseUv[0], this.baseUv[1]];
    m.profileLeft = this.profileRight;
    m.profileRight = this.profileLeft;
    m.mirrored = true;
    return m;
  }
}

export const LEAVES: readonly Piece[] = (leavesJson as { leaves: PieceJson[] }).leaves.map((d) => new Piece(d, "leaves"));
export const PAINTED_LEAVES = LEAVES.filter((p) => p.id.startsWith("paint-"));
export const SILHOUETTE_LEAVES = LEAVES.filter((p) => p.id.startsWith("leaf-"));
export const FERN_PIECES: readonly Piece[] = (fernsJson as { pieces: PieceJson[] }).pieces.map((d) => new Piece(d, "ferns"));
export const FRONDS = FERN_PIECES.filter((p) => p.kind === "frond");
export const CROZIERS = FERN_PIECES.filter((p) => p.kind === "crozier");
export const LEAFLETS: readonly Piece[] = (leafletsJson as { pieces: PieceJson[] }).pieces.map((d) => new Piece(d, "leaflets", "leaflet"));
export const SPRIG = new Piece((sprigJson as { pieces: PieceJson[] }).pieces[0]!, "sprig", "sprig");
// The rounder half of the leaflets dress leaflet stems; the narrower, pointed
// ones are a once-divided frond's single leaves.
export const BROAD_LEAVES = LEAFLETS.filter((p) => p.aspect >= 0.47);
export const NARROW_LEAVES = LEAFLETS.filter((p) => p.aspect >= 0.3 && p.aspect < 0.47);

// The atlas UV of (u, v) on a piece (u across, v from its base end).
export function cardUv(piece: Piece, u: number, v: number): [number, number] {
  const [ru, rv, rw, rh] = piece.rect;
  const uu = piece.mirrored ? 1 - u : u;
  return [ru + uu * rw, rv + v * rh];
}
