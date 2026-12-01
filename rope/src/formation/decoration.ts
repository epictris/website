// A decoration's build request and the hash that names its result
// (docs/formations.md, "Decorations"); DOM-free and wasm-free, as recipe.ts.

import type { GrowRequest } from "../foliage/grow";
import type { DecorationAnchor, DecorationKind, DecorationObjectData, DecorationSettings, PaintStamp } from "../level/levelFormat";
import { PAINTED_DECORATIONS } from "../level/levelFormat";
import type { Frame3D } from "../level/nodes";
import { materialLayerFiles } from "./materialLayer";
import { canonical } from "./recipe";
import { sha256Hex } from "./sha256";

// Bumped when what a request means changes.
export const DECORATION_VERSION = 1;
// Continuous coverage, fuller volume and the native moss outline calculation.
// Only moss becomes stale; material layers and other decorations keep their keys.
export const MOSS_VERSION = 8;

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

// A decoration the game GROWS itself from its settings, on the rock it draws
// (src/foliage/, docs/foliage.md, since 2026-11-30): the plants and the ivy,
// once grown by the Blender add-ons as a job. Nothing is stored or published
// for one, and it is never stale: what is drawn is what its settings, its
// place or its strokes grow now.
export const GROWN_KINDS: readonly DecorationKind[] = ["fern", "vine", "mushroom", "orbs", "glow", "ivy"];
export function isGrown(kind: DecorationKind): boolean {
  return GROWN_KINDS.includes(kind);
}

// Whether the game grows `d` (`isGrown`) rather than drawing a stored export:
// every grown kind, but two from before 2026-11-30 that still have one are
// drawn (and baked) from it: an ivy whose strokes the editor has not yet
// carried into the level, and a decoration LOST by a regenerate (its place no
// longer on its rock), which is left as it was until it is moved back onto
// the rock, as a lost one always has been - grown where it is, it would grow
// nothing.
export function growsItself(d: Pick<DecorationObjectData, "kind" | "strokes" | "lost" | "built">): boolean {
  if (!isGrown(d.kind)) return false;
  if (d.lost && d.built) return false;
  return !isPainted(d.kind) || !!d.strokes?.length;
}

// What growing `d` asks of the generators (`foliage/grow.ts` `grow`): its
// kind, seed and settings, where it stands (`onRock`) or its strokes, and the
// level's lens (`LevelCameraData.focalLength`, mm). The rock and its frame
// are the grower's to give. One function, so the renderer (`TreeLook`) and the
// light bake (`lightBakeManifest`, scripts/grownGlb.ts) grow the same plant.
export function grownRequest(
  d: Pick<DecorationObjectData, "kind" | "seed" | "settings" | "onRock" | "strokes">,
  lens: number | undefined,
): GrowRequest {
  return {
    kind: d.kind,
    ...(d.seed !== undefined ? { seed: d.seed } : {}),
    ...(d.settings ? { settings: d.settings } : {}),
    ...(isPainted(d.kind) ? { stamps: d.strokes ?? [] } : { at: d.onRock }),
    ...(lens !== undefined ? { lens } : {}),
  };
}

// What growing `d` on the build `host` asks for. A placed decoration is grown
// where it is drawn (`onRock`); a painted one from its strokes. A material
// layer is its material (`library`: the library file's sha256; null when it is
// not known, and then there is no request) and its strokes: it has no seed,
// and no growth to budget by the lens. `world` is the rock's world frame
// (`decorationFrame`); a material layer, painted in the rock's own UV, has no
// use for it.
export function decorationRequest(
  d: Pick<DecorationObjectData, "kind" | "seed" | "settings" | "onRock">,
  host: string,
  strokes: readonly PaintStamp[] | undefined,
  lens?: number,
  library?: string | null,
  world?: Frame3D | null,
): DecorationRequest | null {
  if (isProcedural(d.kind) || isGrown(d.kind)) return null;
  const frame = isMaterialLayer(d) ? undefined : decorationFrame(world);
  const material = isMaterialLayer(d);
  if (material && !library) return null;
  return canonical({
    version: d.kind === "moss" ? MOSS_VERSION : DECORATION_VERSION,
    host,
    kind: d.kind,
    ...(d.seed !== undefined && !material ? { seed: d.seed } : {}),
    ...(d.settings ? { settings: d.settings } : {}),
    ...(lens !== undefined && !material ? { lens } : {}),
    ...(isPainted(d.kind) ? { stamps: strokes ?? [] } : { at: d.onRock }),
    ...(isTextureLayer(d) ? { layer: true } : {}),
    ...(material ? { library } : {}),
    ...(frame ? { frame } : {}),
  }) as DecorationRequest;
}

// A level's paint sidecar (`levels/paint/<level>.json`: strokes by
// decoration id) as the file holds it: one stroke a line, text a diff can
// read. The dev server's paint PUT and scripts/formation-build-level.ts write
// it alike.
export function paintSidecarText(strokes: Readonly<Record<string, readonly unknown[]>>): string {
  return `{\n${Object.keys(strokes).sort().map((id) => `  ${JSON.stringify(id)}: [\n${strokes[id]!.map((s) => `    ${JSON.stringify(s)}`).join(",\n")}\n  ]`).join(",\n")}\n}\n`;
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

// The stored files the game draws for `d`, each with the store folder it is
// in: what `TreeLook` loads for it (render3d/treeLook.ts), and so what the
// build must ship and `just publish` must keep in the release. A moss (or an
// old export a grown kind still draws, `growsItself`) is its glb; a
// texture-only moss its layer; a material layer its mask and its baked
// material's maps. A decoration the game grows or builds itself, or one not
// built, draws nothing stored.
// (Until 2026-11-30 nothing published these, so every moss deployed as
// nothing: the formation bundles held only the rocks.)
export function decorationStoredFiles(
  d: Pick<DecorationObjectData, "kind" | "settings" | "strokes" | "lost" | "built">,
): { hash: string; file: string }[] {
  if (isProcedural(d.kind) || growsItself(d) || !d.built) return [];
  const { hash, maps } = d.built;
  if (isMaterialLayer(d)) {
    if (!maps) return [];
    const m = materialLayerFiles(maps);
    return [{ hash, file: decorationMaskFile(hash) }, ...[m.color, m.surface, m.normal].map((file) => ({ hash: maps, file }))];
  }
  return [{ hash, file: isTextureLayer(d) ? decorationLayerFile(hash) : decorationFile(hash) }];
}
