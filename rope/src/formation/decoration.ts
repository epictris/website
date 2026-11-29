// A decoration's build request and the hash that names its result
// (docs/formations.md, "Decorations"); DOM-free and wasm-free, as recipe.ts.

import type { DecorationAnchor, DecorationKind, DecorationObjectData, DecorationSettings, PaintStamp } from "../level/levelFormat";
import { PAINTED_DECORATIONS } from "../level/levelFormat";
import type { Frame3D } from "../level/nodes";
import { canonical } from "./recipe";
import { sha256Hex } from "./sha256";

// Bumped when what a request means changes.
export const DECORATION_VERSION = 1;

export interface DecorationRequest {
  version: number;
  // The formation build it grows on.
  host: string;
  kind: DecorationKind;
  seed?: number;
  settings?: DecorationSettings;
  // The level's focal length, mm (the detail budget's lens).
  lens?: number;
  // A placed one: where it is grown. A painted one: its strokes.
  at?: DecorationAnchor;
  stamps?: PaintStamp[];
  // A texture layer (`isTextureLayer`): built as a map in its rock's paint UV,
  // not a mesh, so never the same build as the shell it was before
  // 2026-11-25.
  layer?: true;
  // A material layer's library file's sha256 (`materialLibraries`), so an
  // edit of the material in Blender asks for a new build.
  library?: string;
  // Where the rock stands in the scene (`decorationFrame`): absent when it
  // stands square on the play plane.
  frame?: DecorationFrame;
}

// A rock's frame as its growth reads the world: the turn of its frame (row
// major, three's axes, as the request's points are) and its depth off the play
// plane (metres, toward the camera), its place IN the plane left out, since
// moving a rock across the plane changes neither what is up for it nor how
// far it stands from the camera. The add-ons read both: moss and ivy grow on
// what faces up, and the detail budget (stampbrush/lod.py) coarsens what
// stands behind the plane. Before 2026-11-28 the request had no frame and a
// rock was grown as if square on the plane, so a moss painted on a rock 17 m
// back grew at full detail as a mound.
export interface DecorationFrame {
  m: [number, number, number, number, number, number, number, number, number];
  z: number;
}

// The frame of a rock at `world` (its world frame, in the level's axes), or
// undefined when it stands square on the plane - so a request for a rock that
// was never moved off it is the request it was before frames.
export function decorationFrame(world: Frame3D | null | undefined): DecorationFrame | undefined {
  if (!world) return undefined;
  // The level's axes flip y: three's rotation is the level's conjugated by
  // diag(1, -1, 1) (`frameOf`).
  const f = [1, -1, 1];
  const m = world.m.map((v, k) => v * f[Math.floor(k / 3)]! * f[k % 3]!) as DecorationFrame["m"];
  const frame = canonical({ m, z: world.t[2] }) as DecorationFrame;
  const square = frame.z === 0 && frame.m.every((v, k) => v === (k % 4 === 0 ? 1 : 0));
  return square ? undefined : frame;
}

export function isPainted(kind: DecorationKind): boolean {
  return PAINTED_DECORATIONS.includes(kind);
}

// A decoration the game draws from its settings, as it draws a bouncy
// mushroom (`decorationMushroom`): placed and moved like a fern, but never
// grown, so it asks for no growth and is never stale.
export function isProcedural(kind: DecorationKind): boolean {
  return kind === "bouncy";
}

// What growing `d` on the build `host` asks for. A placed decoration is grown
// where it is drawn (`onRock`); a painted one from its strokes. A material
// layer is its material (`library`: the library file's sha256; null when it is
// not known, and then there is no request) and its strokes: it has no seed,
// and no growth to budget by the lens. `world` is the rock's world frame
// (`decorationFrame`); a material layer, painted in the rock's own UV, has no
// use for it.
export function decorationRequest(
  d: Pick<DecorationObjectData, "kind" | "seed" | "settings" | "anchor" | "onRock">,
  host: string,
  strokes: readonly PaintStamp[] | undefined,
  lens?: number,
  library?: string | null,
  world?: Frame3D | null,
): DecorationRequest | null {
  if (isProcedural(d.kind)) return null;
  const frame = isMaterialLayer(d) ? undefined : decorationFrame(world);
  const material = isMaterialLayer(d);
  if (material && !library) return null;
  return canonical({
    version: DECORATION_VERSION,
    host,
    kind: d.kind,
    ...(d.seed !== undefined && !material ? { seed: d.seed } : {}),
    ...(d.settings ? { settings: d.settings } : {}),
    ...(lens !== undefined && !material ? { lens } : {}),
    ...(isPainted(d.kind) ? { stamps: strokes ?? [] } : { at: d.onRock ?? d.anchor }),
    ...(isTextureLayer(d) ? { layer: true } : {}),
    ...(material ? { library } : {}),
    ...(frame ? { frame } : {}),
  }) as DecorationRequest;
}

export function decorationHash(r: DecorationRequest): string {
  return sha256Hex(JSON.stringify(canonical(r)));
}

export function decorationFile(hash: string): string {
  return `/generated/${hash}/decoration.glb`;
}

// A TEXTURE LAYER (docs/formations.md, "Texture layers"): a painted
// decoration that grows no mesh but a map in its rock's paint UV, which the
// game lays over the rock's colour - a texture-only moss today. Its build is
// `layer.png` (`decorationLayerFile`), not `decoration.glb`.
// A material layer is one too, built as a mask (`decorationMaskFile`) over
// its baked material (`built.maps`).
export function isTextureLayer(d: Pick<DecorationObjectData, "kind" | "settings">): boolean {
  return (d.kind === "moss" && d.settings?.["kind"] === "TEXTURE") || d.kind === "material";
}

export function decorationLayerFile(hash: string): string {
  return `/generated/${hash}/layer.png`;
}

// A MATERIAL LAYER (docs/formations.md, "Material layers"): a library
// material laid on its rock where its strokes are. Which material is its
// `settings.material`, the library file's name (`materialLibraryFile`).
export function isMaterialLayer(d: Pick<DecorationObjectData, "kind">): boolean {
  return d.kind === "material";
}

export function materialOf(d: Pick<DecorationObjectData, "settings">): string {
  return String(d.settings?.["material"] ?? "");
}

export function decorationMaskFile(hash: string): string {
  return `/generated/${hash}/mask.png`;
}
