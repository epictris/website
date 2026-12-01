// What a plant generator is given and what it hands back (docs/foliage.md).
// Everything in here is in the generators' world: Blender's axes (x right,
// y away from the camera, z up), metres, with the rock standing at its frame
// in the scene (`world`), as decoration_prepare.py stood it.

import type { MeshArrays } from "./builder";
import type { Surface } from "./surface";
import type { Affine, V } from "./vec";

// A decoration's setting by the add-on's property name, its default when the
// decoration has not set it (`settingsReader`).
export type Values = (key: string) => number | boolean | string | number[] | boolean[] | string[];

export interface HostRock {
  // The rock's triangles in the world (Blender axes), standing at `world`.
  surface: Surface;
  // The rock's frame in the scene: its turn and its depth off the play plane
  // (`decorationFrame`), as a Blender world matrix (decoration_prepare.py
  // `frame_matrix`).
  world: Affine;
}

// A placed plant (fern, hanging vine, mushrooms, orbs, glow flora).
export interface PlantContext {
  host: HostRock;
  // Where it is rooted on the rock, in the world: the root, the rock's
  // normal there, and the way it grows (the plant's +Y: toward the camera,
  // flattened onto the rock), as foliage/ops.py `anchor` reads them.
  root: V;
  normal: V;
  direction: V;
  // The plant object's world matrix (ops.py `create_plant`): the root, turned
  // so +Z is the normal and +Y the direction; a glow patch's is unturned.
  plant: Affine;
  values: Values;
  seed: number;
  // Sensor height over focal length, for the detail budget (lod.ts).
  slope: number;
}

// One stroke of a painted decoration, in the world.
export interface WorldStamp {
  p: V;
  n: V;
  r: number;
  s: number;
}

// A painted ivy.
export interface IvyContext {
  host: HostRock;
  stamps: WorldStamp[];
  values: Values;
  seed: number;
  slope: number;
}

// An image a generator draws for its own material (an orb's paint), RGBA
// bytes, rows bottom first as Blender's are, colour in sRGB.
export interface GrownImage {
  width: number;
  height: number;
  data: Uint8Array;
}

// How a part is drawn (render3d/grownLook.ts builds the material).
export type PartLook =
  // The plants' one material, `Foliage` (foliage/mesh_io.py): the atlas's
  // colour times the vertex colour, alpha cut, both sides.
  | { look: "foliage" }
  // Glow flora's own shader (render3d/glowFlora.ts), from the part's
  // `_glow`, `_gill`, `_sway` and `_extra` attributes.
  | { look: "glow" }
  // A mushroom or orb cluster (foliage/biolume.py `material`).
  | {
      look: "biolume";
      orbs: boolean;
      // The emission's strength and, for orbs, the painted bulbs' map;
      // `specular` is the Principled BSDF's Specular IOR Level (0.15, orbs 0).
      glowStrength: number;
      specular: number;
      emission: GrownImage;
      paint?: GrownImage;
    }
  // The ivy's leaves (ivy/mesh_io.py `material`): `Ivy` on the leaf atlas, or
  // `IvyClumps` on the clump atlas.
  | { look: "ivy"; clumps: boolean; atlasSize: number }
  // The ivy's shadow decal: white times the vertex colour, its alpha the
  // opacity, blended.
  | { look: "ivyShadow" };

export interface GrownPart {
  name: string;
  // In the world (Blender axes). A part with `color4` carries an alpha.
  arrays: MeshArrays;
  color4?: Float64Array;
  // Extra per-vertex attributes by name (`_glow`, ...): item size and values.
  attributes?: Record<string, { itemSize: number; array: Float64Array }>;
  look: PartLook;
  castShadow: boolean;
}

export interface PlantOutput {
  parts: GrownPart[];
  // What it came to: counts for the panel ("fronds", "leaves", ...).
  stats: Record<string, number>;
  // Why it grew nothing or less than asked, if it did.
  warning?: string;
}

export class GrowthError extends Error {}
