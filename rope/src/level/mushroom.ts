import variants from './mushroomVariants.json';
import { dmath } from '../engine/dmath';

export interface MushroomParameters {
  width: number;
  capHeight: number;
  stemHeight: number;
}

// How brightly each surface of a bouncy mushroom glows: its emissive
// intensity at the level's `mushroomGlow` of 1 (render3d/proceduralMushroom.ts,
// docs/bouncy-mushrooms.md "Its light"). The cap's spots are its emission map;
// the gills and the stem glow by their vertex paint. The light bake builds the
// mushroom from the same numbers (scripts/mushroomGlb.ts) and names what it
// built by them (`mushroomBakeFile`), so changing one makes every bake stale.
export const MUSHROOM_EMISSION = { cap: 2.2, gills: 2, stem: 0.025 } as const;

// The level's bouncy-mushroom glow (`LevelData.mushroomGlow`), a multiplier on
// MUSHROOM_EMISSION: what they show and so what they throw into the bake.
// Absent or not a number is 1; below 0 is 0.
export function mushroomGlowOf(v: number | undefined): number {
  return v !== undefined && Number.isFinite(v) ? Math.max(0, v) : 1;
}
export function mushroomParameters(name: string, overrides?: Partial<MushroomParameters>): MushroomParameters | null {
  const base = variants.find(v => v.model === name);
  if (!base) return null;
  const positive = (v: number | undefined, fallback: number) => Number.isFinite(v) ? Math.max(.02, Math.min(20, v!)) : fallback;
  return {
    width: positive(overrides?.width, base.width),
    capHeight: positive(overrides?.capHeight, base.capHeight),
    stemHeight: positive(overrides?.stemHeight, base.stemHeight),
  };
}
// The variants a mushroom can start from, by model name, in their file order.
export const MUSHROOM_VARIANTS: readonly string[] = variants.map((v) => v.model);

// A BOUNCY-LOOK MUSHROOM DECORATION's proportions (kind `bouncy`), from its
// settings: `model` names the variant it started from (absent or unknown is
// the first), and `width`, `capHeight` and `stemHeight` override it as a
// bouncy mushroom's `mushroom` block does. Its size is the decoration's own
// `scale`, as every placed decoration's is.
export function decorationMushroom(settings: Readonly<Record<string, unknown>> | undefined): MushroomParameters {
  const named = typeof settings?.["model"] === "string" ? (settings["model"] as string) : "";
  const model = MUSHROOM_VARIANTS.includes(named) ? named : MUSHROOM_VARIANTS[0]!;
  const num = (k: keyof MushroomParameters): number | undefined => (typeof settings?.[k] === "number" ? (settings[k] as number) : undefined);
  const overrides: Partial<MushroomParameters> = {};
  for (const k of ["width", "capHeight", "stemHeight"] as const) {
    const v = num(k);
    if (v !== undefined) overrides[k] = v;
  }
  return mushroomParameters(model, overrides)!;
}

/**
 * Where a mushroom's own light sits, in the model's frame (physics y-down,
 * metres): the middle of the cap, at the model's depth. The cap glows by its
 * emission maps; a point light INSIDE it lights what is around the mushroom
 * and none of the mushroom itself, since every surface of the cap, the gills
 * and the stem faces away from it. A light at the body origin with the
 * default stand-off (`DEFAULT_LIGHT_Z`) sat level with the gills and a third
 * of a metre in front, and lit the mushroom from the side.
 */
export function mushroomCapCentre(p: MushroomParameters, scale = 1): { x: number; y: number } {
  return { x: 0, y: -p.capHeight * scale * .5 };
}
/** Same elliptical dome profile as the procedural mesh, in the physics y-down frame. */
export function mushroomOutline(p: MushroomParameters, scale = 1) {
  const verts = Array.from({ length: 17 }, (_, i) => {
    const a = Math.PI * i / 16;
    return { x: -dmath.cos(a) * p.width * .5 * scale, y: -dmath.sin(a) * p.capHeight * scale };
  });
  verts.push({ x: p.width * .42 * scale, y: .045 * scale }, { x: -p.width * .42 * scale, y: .045 * scale });
  return verts;
}
