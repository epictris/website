// A LEVEL'S BAKED LIGHT (docs/lighting-and-surfaces.md, "Baked emission"):
// the light its glowing decorations and models throw, baked once in Cycles
// by the job runner (scripts/light-bake.ts, tools/blender/light_bake.py) and
// drawn from the store.
//
// What is baked is what the renderer draws, placed where it draws it: every
// formation, decoration and model of the level that stands still, each the
// one file the game loads (`formationServedFile`, `decorationFile`,
// `modelFile`), with the matrix `TreeLook` gives it, in three's world. That
// list is the MANIFEST, and its hash names the bake (`lightBakeHash`): a
// level whose manifest has changed since its bake - a rock moved, a mushroom
// grown again - has a stale bake, which the editor says.
//
// Two things come back (`LightBakeResult`):
//
// - a LIGHTMAP for every rock the light reaches, in the rock's PAINT UV
//   (formation_export.py `paint_unwrap`): the first UV map of the iteration
//   mesh and of every tier of a bake, so one map lights the rock whichever look
//   is drawn, as a texture layer does (`render3d/paintLayers.ts`);
// - a PROBE FIELD (`render3d/bakedLighting.ts`) for everything else: the ball,
//   its chain, vines, plants, models, and the emitters themselves.
//
// Left out:
// - Whatever a moving body carries (a rigid body, a mover, a breakable): its
//   light would stay where it was baked. It takes the field like the ball.
// - The glow of whatever a WAKING light drives (`render3d/glow.ts`): dark
//   until the ball comes near, so it throws its light through the waking
//   light, not the bake. It still stands in the bake, as an occluder.
// - Lamps (`Light3D`): drawn live by the light rig - all but the BAKED ones
//   (`LightObjectData.baked`, `isBakedLight`: a point light placed from the
//   Decorations workspace), which the game does not draw at all. Those are
//   the manifest's `lamps`: each a Cycles point lamp in the bake's scene
//   (light_bake.py `add_lamps`), as bright as the light rig would draw it and
//   cut off at its reach the way three cuts a light off (`LightBakeLamp`),
//   casting real shadows, as a live light in the game does not.
//
// A BOUNCY MUSHROOM (`render3d/proceduralMushroom.ts`) has no file: the
// renderer builds it from its parameters, and so does the bake
// (scripts/mushroomGlb.ts), so it glows into the bake like any decoration.
//
// Nor has a GROWN decoration (`growsItself`: the plants and the ivy, grown by
// the game on the rock it draws since 2026-11-30, docs/foliage.md): the bake
// grows it as the renderer does, from the same request on the same rock file
// in the same frame (scripts/grownGlb.ts), so a glowing mushroom, orb cluster
// or glow plant lights the bake and a fern's leaves shade it.

import * as THREE from "three";
import { DEFAULT_FOG_FALLOFF, DEFAULT_SHELTER_FRONT, fogAirSpan, fogFalloffs, isMover, type EnvironmentData, type FogRegionData, type LevelBodyData, type LevelSource, type ShelterData } from "../level/levelFormat";
import { DEFAULT_SUN_COLOR, DEFAULT_SUN_INTENSITY, FOG_REFERENCE_DISTANCE, regionAirOf, skyInputs } from "../render3d/environment";
import { placedOutline } from "../render3d/shelterCover";
import { normalizeLevelData, scaleNormalized } from "../level/levelFormat";
import { PX } from "../engine/units";
import { formationDataOf, isBodyNode, lookNodes, poseOfFrame, type DecorationNode, type FormationNode, type LevelNode, type ModelNode } from "../level/nodes";
import type { LightObjectData } from "../level/levelFormat";
import { body3dMatrix } from "../render3d/space";
import { isWaking } from "../render3d/glow";
import { DEFAULT_LIGHT_COLOR, DEFAULT_LIGHT_INTENSITY, DEFAULT_LIGHT_RANGE, DEFAULT_LIGHT_Z, isBakedLight } from "../render3d/lights";
import { modelFile } from "../render3d/models";
import modelAssets from "../render3d/modelAssets.json";
import { decorationMushroom, MUSHROOM_EMISSION, mushroomGlowOf, mushroomParameters, type MushroomParameters } from "../level/mushroom";
import { objectDepth } from "../level/buildBodies";
import { formationServedFile } from "./bundle";
import { decorationFile, decorationFrame, grownRequest, growsItself, isProcedural, isTextureLayer, type DecorationFrame } from "./decoration";
import type { GrowRequest } from "../foliage/grow";
import { decorationDelta } from "./decorationFrame";
import { canonical } from "./recipe";
import { sha256Hex } from "./sha256";
import { FORMATION_STORE, LIGHT_FILE } from "./store";

// Bumped when what a bake makes from the same manifest changes (the Blender
// side's gain, samples, encoding): every bake made before is then stale.
// 2: 256 samples (was 64). 3: a dense probe field (0.3 m round the emitters,
// probes inside rock filled from outside), in its own binary file; bouncy
// mushrooms glow into the bake. 4: the quality is the bake's own (and, until
// it was taken out the same day, a Final baked only the faces the light
// reached). 5: every glowing mesh lights the bake simplified
// (light_bake.py `simplify_emitters`).
// Not bumped for the baked sun (2026-12-01): the shelters, the fog and the
// sun are the manifest's own (`LightBakeManifest.shelters`, `fog`, `sun`), so
// a level that has them names a new bake by its hash, and a level that has
// none bakes as it did; a bump would only stop every bake on disk being drawn.
export const LIGHT_BAKE_VERSION = 5;

// A bake's QUALITY, chosen per bake in the editor: a quick one to iterate
// with, the finished one to keep. Each is a set of the bake's own settings,
// and part of what the bake is (`lightBakeHash`), so a draft and a final of
// the same level are two bakes and either can be drawn. Changing a preset's
// numbers is a new LIGHT_BAKE_VERSION.
//
// - samples: Cycles samples per lightmap texel and probe (adaptive sampling
//   stops a texel early once it is clean). At 64 OIDN made the faint spill on
//   a ledge's underside into wormy green blotches, seen close up in the editor
//   (2026-11-29); 256 is smooth.
// - mapScale: the lightmap's side is the rock's paint UV side over this. The
//   paint UV's islands are packed 2 texels apart at its own side, so under
//   it a texel can straddle two islands and light bleeds across the seam:
//   fine to iterate with, not to keep.
// - fieldSpacing: metres between the probe field's probes (wider only past
//   its cap, light_bake.py FIELD_CAP).
export type LightBakeQuality = "draft" | "preview" | "final";
export interface LightBakeSettings {
  samples: number;
  mapScale: number;
  fieldSpacing: number;
}
export const LIGHT_BAKE_QUALITIES: Readonly<Record<LightBakeQuality, LightBakeSettings>> = {
  draft: { samples: 32, mapScale: 4, fieldSpacing: 0.6 },
  preview: { samples: 64, mapScale: 2, fieldSpacing: 0.45 },
  final: { samples: 256, mapScale: 1, fieldSpacing: 0.3 },
};
export const LIGHT_BAKE_QUALITY_LABELS: Readonly<Record<LightBakeQuality, string>> = {
  draft: "Draft",
  preview: "Preview",
  final: "Final",
};
export function isLightBakeQuality(q: unknown): q is LightBakeQuality {
  return q === "draft" || q === "preview" || q === "final";
}

export { LIGHT_FILE };

// Bumped when what the bake grows from the same request changes: the
// generators (src/foliage/) grow a plant differently, or scripts/grownGlb.ts
// hands it to Blender differently. It is in every grown piece's file name
// (`grownBakeFile`), so every bake with a grown plant in it goes out of date,
// and no rock's cached map (light_bake.py `RockCache`) outlives the change.
export const GROWN_BAKE_VERSION = 2;

// What the bake grows a grown decoration from: what the renderer grows it
// from (treeLook.ts `regrow`).
export interface GrownBakeSource {
  // The rock's served file (`formationServedFile`), the one the renderer
  // grows on, and what of its build would tell a file rebuilt at the same
  // path (the store's files are named by the recipe, not their content).
  rock: string;
  rockBytes: number;
  generatorHash: string;
  // Where the rock stands in the scene (`decorationFrame` of its world).
  frame?: DecorationFrame;
  request: GrowRequest;
}

// One placed file of the bake's scene.
export interface LightBakePiece {
  // The node it is drawn for.
  id: string;
  kind: "formation" | "decoration" | "model" | "mushroom" | "grown";
  // The store path the renderer loads (`/generated/...`, `/models/...`); a
  // bouncy mushroom's names its shape and its glow (`mushroomBakeFile`), which
  // the bake builds from `mushroom` and `mushroomGlow` as the renderer does
  // (scripts/mushroomGlb.ts); a grown decoration's names its growth
  // (`grownBakeFile`), which the bake grows from `grown`
  // (scripts/grownGlb.ts).
  file: string;
  mushroom?: MushroomParameters;
  // A bouncy mushroom's glow: the level's `mushroomGlowOf(mushroomGlow)`.
  mushroomGlow?: number;
  grown?: GrownBakeSource;
  // Where it is drawn: three's world matrix, column-major (`Matrix4.elements`).
  matrix: number[];
  // Whether its own emission lights the bake (false: a waking light drives it).
  glow: boolean;
  // A formation's build hash: its lightmap is laid in this build's paint UV.
  formation?: string;
  // A model's pinned content (`modelAssets.json`), where it has one: a model
  // is stored by name, so its name alone would not notice it changing.
  sha256?: string;
}

// One BAKED light of the bake's scene (`isBakedLight`): what the light rig
// would build for it, in three's world. Cycles is handed it as a point lamp
// (light_bake.py `add_lamps`) of 4 pi `intensity` watts, which puts the
// irradiance I / d^2 three's point light of I candela does on a surface d
// away, times three's range window, (1 - (d / range)^4)^2 clamped to 0..1
// (none at `range` 0, three's "no cutoff"), read through the lamp's ray
// length. Measured in Cycles 2026-11-30 (test_light_bake.py): 1 cd at 1 m
// bakes 1 / pi, the diffuse pass's irradiance over pi, which
// `wearLightmap` multiplies back by pi; at a 1.5 m range, that times 0.644.
export interface LightBakeLamp {
  id: string;
  // Metres, three's world (y up), to LAMP_STEP: the same lamp worked out
  // from the tree and from the editor's drawn holder rounds alike.
  position: [number, number, number];
  // Linear RGB, as three reads the authored colour.
  color: [number, number, number];
  // Candela.
  intensity: number;
  // Metres; 0 is no cutoff.
  range: number;
}

// THE BAKED SUN (docs/lighting-and-surfaces.md, "The baked sun"): behind a
// shelter's outline the game draws no live sun (render3d/shelterSun.ts) and
// the bake lights with it instead, through the rock, the shelters' walls and
// the fog's air, so a cave lit through openings in its roof takes the
// daylight the openings let in, dimmed by the air it crosses on the way down.
// Three's world, metres.
export interface LightBakeSun {
  // The direction the light travels, unit length (the authored sunX/Y/Z in
  // three's frame, as `skyInputs` takes it before turning it round).
  direction: [number, number, number];
  // Linear RGB, as three reads the authored colour.
  color: [number, number, number];
  // Three's directional intensity: the irradiance on a face square to it,
  // which a Cycles sun lamp's strength is too.
  intensity: number;
}

// A shelter's wall as the game builds it (shelterCover.ts `wallOf`): its
// placed outline on the plane, extruded SHELTER_THICKNESS toward the camera
// from `front`.
export interface LightBakeShelter {
  outline: [number, number][];
  front: number;
}

// A fog region's air as a medium the light crosses (sun_bake.py
// `fog_sigma`). Its pose and shape are the level's (metres, y down), as the
// shader reads them (fogRegions.ts). `sigma` is its extinction in 1/m: the
// Beer-Lambert medium that is as opaque at FOG_REFERENCE_DISTANCE as the
// region's own fog law (`fogDensity`), 1 - exp(-(density d)^2), is there:
// sigma = density^2 * FOG_REFERENCE_DISTANCE. The game's fog is an
// exponential-squared law in the distance from the camera, which no medium
// is; this is the medium that agrees with it at the distance it was authored
// for.
export interface LightBakeFog {
  x: number;
  y: number;
  rot: number;
  // Half width and half height, or the radius twice for a circle.
  hw: number;
  hh: number;
  circle: boolean;
  falloff: number;
  sigma: number;
  // The z (three's world) the region's box of air begins and ends at (its
  // front and back faces, `fogAirSpan`): air between, none outside. Absent:
  // every depth.
  begin?: number;
  end?: number;
  // A rectangle's falloffs edge by edge (left, right, top, bottom, the level's
  // y down), where it authors any (`fogFalloffs`); absent: `falloff` all round.
  edges?: [number, number, number, number];
}

export interface LightBakeManifest {
  version: number;
  pieces: LightBakePiece[];
  // The baked lights, in tree order; absent when there are none, so a level
  // with none names the bake it always did.
  lamps?: LightBakeLamp[];
  // The shelters' walls, the fog's air and the sun baked in the air and
  // behind the shelters; each absent when the level has none (the sun: no
  // shelter and no fog region, or no sun).
  shelters?: LightBakeShelter[];
  fog?: LightBakeFog[];
  sun?: LightBakeSun;
}

// Metres a baked light's position is rounded to.
const LAMP_STEP = 1e-4;
const roundTo = (v: number, step: number): number => Math.round(v / step) * step + 0;

// A baked light as the bake sees it: `data` (metres) standing at `at`, its
// holder's position in three's world.
export function bakedLamp(id: string, data: LightObjectData, at: THREE.Vector3): LightBakeLamp {
  const c = new THREE.Color(data.color ?? DEFAULT_LIGHT_COLOR);
  return {
    id,
    position: [roundTo(at.x, LAMP_STEP), roundTo(at.y, LAMP_STEP), roundTo(at.z, LAMP_STEP)],
    color: [roundTo(c.r, 1e-6), roundTo(c.g, 1e-6), roundTo(c.b, 1e-6)],
    intensity: data.intensity ?? DEFAULT_LIGHT_INTENSITY,
    range: data.range ?? DEFAULT_LIGHT_RANGE,
  };
}

// What a bake records of each lamp it baked (`LightBakeResult.lamps`), and
// what the editor compares a lamp as it is now with, to tell whether the
// bake drawn carries it (`TreeLook`'s preview).
export function lampKey(l: LightBakeLamp): string {
  return JSON.stringify(canonical(l));
}

// One lit rock: the map, and the range its log encoding was written over
// (tools/blender/lightmap_encoding.py; `render3d/bakedLighting.ts` decodes).
export interface LightBakeLightmap {
  id: string;
  formation: string;
  file: string;
  range: number;
  side: number;
}

export interface LightBakeField {
  version: 1;
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
  file: string;
}
export const LIGHT_FIELD_FILE = "field.bin";

// The sun in the air behind the shelters (sun_bake.py `shaft_volume`): how
// much of the sun reaches each point of the box, past the rock and through
// the air, one byte a sample (0..255 for 0..1), x fastest, then y, then z.
// What the game's shafts are lit by (render3d/lightShafts.ts).
export interface LightBakeSunVolume {
  version: 1;
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
  file: string;
}
export const LIGHT_SUN_FILE = "sun.bin";

// What `light.json` in the store holds.
export interface LightBakeResult {
  version: number;
  hash: string;
  quality: LightBakeQuality;
  lightmaps: LightBakeLightmap[];
  // The probe field's grid (`BakedFieldData` without its coefficients, which
  // are `file`, little-endian float32), or null when nothing glows.
  field: LightBakeField | null;
  // The sun in the air behind the shelters, where the bake baked one and any
  // air there sees it; absent otherwise.
  sun?: LightBakeSunVolume;
  // Whether the sun is baked on the rock behind the shelters (so the game
  // takes its live sun off there), shafts or none; absent in a bake from
  // before the air's sun was every fog region's, where `sun` said both.
  sunOnRock?: boolean;
  // How many emitting meshes the bake found, and how long it took.
  emitters: number;
  seconds: number;
  builtAt: string;
  // What the bake could not do (a rock generated before the paint UV).
  warnings: string[];
  // The baked lights it lit with, each by id and as it was (`lampKey`);
  // absent in a bake made before lights were baked, or with none.
  lamps?: { id: string; key: string }[];
}

export type { BakedLightRef } from "../level/levelFormat";

export function lightBakeFile(hash: string): string {
  return `${FORMATION_STORE}/${hash}/${LIGHT_FILE}`;
}

// A lit rock's map in the bake's folder, by its node's id. A node's own id is
// `[A-Za-z0-9_-]` (`mint`); one inside a prefab instance is its path of ids,
// `/`-joined, and a dot (in no id) stands for the slash.
export const LIGHTMAP_FILE = /^lightmap-[A-Za-z0-9_.-]+\.png$/;
export function lightmapFileName(id: string): string {
  return `lightmap-${id.replaceAll("/", ".")}.png`;
}

// A bouncy mushroom, as the bake's name for the GLB it builds: its parameters,
// which are all the mesh depends on, and how brightly each surface glows
// (`MUSHROOM_EMISSION` times the level's glow). The emission is in the name so
// that dimming the mushrooms changes the manifest (the bake goes out of date)
// and every rock they light (light_bake.py's RockCache keys on the pieces).
export function mushroomBakeFile(p: MushroomParameters, glow: number): string {
  const emission = {
    cap: MUSHROOM_EMISSION.cap * glow,
    gills: MUSHROOM_EMISSION.gills * glow,
    stem: MUSHROOM_EMISSION.stem * glow,
  };
  return `mushroom:${sha256Hex(JSON.stringify(canonical({ shape: p, emission }))).slice(0, 16)}`;
}

// A grown decoration, as the bake's name for the GLB it grows: everything the
// growth depends on (the rock file and its build, its frame, the request) and
// GROWN_BAKE_VERSION. Two decorations that grow the same plant on the same
// rock share a file, which the bake grows once.
export function grownBakeFile(g: GrownBakeSource): string {
  return `grown:${sha256Hex(JSON.stringify(canonical({ version: GROWN_BAKE_VERSION, ...g }))).slice(0, 16)}`;
}

// What the bake saw: the level's static look. A level whose manifest hash has
// changed since its bake has an out-of-date bake, whatever its quality.
export function lightManifestHash(m: LightBakeManifest): string {
  return sha256Hex(JSON.stringify(canonical(m)));
}

// The bake itself, the store folder it is in: what it saw at a quality.
export function lightBakeHash(m: LightBakeManifest, quality: LightBakeQuality): string {
  return sha256Hex(JSON.stringify(canonical({ manifest: lightManifestHash(m), quality, settings: LIGHT_BAKE_QUALITIES[quality] })));
}

const pins = modelAssets as Record<string, { sha256?: string }>;

// The level's manifest. `raw` is the level as it is on disk or in the editor
// (pixels); placement is in metres, as the renderer draws it.
export function lightBakeManifest(raw: LevelSource): LightBakeManifest {
  const data = scaleNormalized(normalizeLevelData(raw), PX);
  const tree = data.tree ?? [];
  const bodies = new Map<string, LevelBodyData>();
  for (const b of data.bodies) if (b.node) bodies.set(b.node.id, b);
  const glows = carrierGlows(tree);
  const mushroomGlow = mushroomGlowOf(data.mushroomGlow);
  const lens = data.camera?.focalLength;
  const pieces: LightBakePiece[] = [];
  const lamps: LightBakeLamp[] = [];
  const formationMatrix = new Map<string, THREE.Matrix4>();
  // What a grown decoration on each rock is grown on: the rock's file and
  // build, and its frame (treeLook.ts `formationWorlds`).
  const formationHost = new Map<string, Omit<GrownBakeSource, "request">>();
  for (const p of lookNodes(tree)) {
    const body = p.body ? bodies.get(p.body) : undefined;
    // A body the build made nothing of (a disabled shape's) is drawn where it
    // was authored, which is where it stays.
    if (body && moves(body)) continue;
    const glow = glows.get(p.node.id) ?? true;
    const world = body3dMatrix(poseOfFrame(p.world));
    if (p.node.type === "Formation3D") {
      const n = p.node as FormationNode;
      const served = formationServedFile(formationDataOf(n));
      if (!served || !n.built) continue;
      const m = world.clone().scale(new THREE.Vector3().setScalar(n.placedScale ?? 1));
      formationMatrix.set(n.id, m);
      const frame = decorationFrame(p.world);
      formationHost.set(n.id, { rock: served.path, rockBytes: served.bytes, generatorHash: n.built.generatorHash, ...(frame ? { frame } : {}) });
      pieces.push({ id: n.id, kind: "formation", file: served.path, matrix: m.toArray(), glow, formation: n.built.hash });
    } else if (p.node.type === "Decoration3D") {
      const n = p.node as DecorationNode;
      const rock = p.formation ? formationMatrix.get(p.formation) : undefined;
      // A bouncy-look mushroom is the bouncy mushroom's mesh, stood on its
      // rock (`decorationDelta`), built by the bake as the renderer builds it.
      if (rock && isProcedural(n.kind)) {
        const mushroom = decorationMushroom(n.settings);
        const m = rock.clone().multiply(decorationDelta(n));
        pieces.push({ id: n.id, kind: "mushroom", file: mushroomBakeFile(mushroom, mushroomGlow), mushroom, mushroomGlow, matrix: m.toArray(), glow });
        continue;
      }
      // A plant or an ivy the game grows: grown by the bake from the request
      // the renderer grows it from, on the same rock in the same frame, and
      // carried as the renderer carries it (`decorationDelta` about the
      // place it was grown at, `onRock`).
      const host = p.formation ? formationHost.get(p.formation) : undefined;
      if (rock && host && growsItself(n)) {
        const grown: GrownBakeSource = { ...host, request: grownRequest(n, lens) };
        const m = rock.clone().multiply(decorationDelta(n));
        pieces.push({ id: n.id, kind: "grown", file: grownBakeFile(grown), grown, matrix: m.toArray(), glow });
        continue;
      }
      // A grown kind the game draws nothing of (an ivy with neither strokes
      // nor an old export) is nothing to the bake either.
      if (!rock || !n.built || isTextureLayer(n)) continue;
      const m = rock.clone().multiply(decorationDelta(n));
      pieces.push({ id: n.id, kind: "decoration", file: decorationFile(n.built.hash), matrix: m.toArray(), glow });
    } else if (p.node.type === "Model3D") {
      const n = p.node as ModelNode;
      const holder = new THREE.Object3D();
      holder.position.set(0, 0, objectDepth(n.z, 0));
      holder.rotation.set(n.rotX ?? 0, n.rotY ?? 0, 0, "YXZ");
      holder.scale.setScalar(n.scale ?? 1);
      holder.updateMatrix();
      const m = world.clone().multiply(holder.matrix);
      // A bouncy mushroom is built by the renderer from its parameters
      // (proceduralMushroom.ts), and by the bake from the same.
      const mushroom = mushroomParameters(n.model, n.mushroom);
      if (mushroom) {
        pieces.push({ id: n.id, kind: "mushroom", file: mushroomBakeFile(mushroom, mushroomGlow), mushroom, mushroomGlow, matrix: m.toArray(), glow });
        continue;
      }
      const sha = pins[n.model]?.sha256;
      pieces.push({ id: n.id, kind: "model", file: modelFile(n.model), matrix: m.toArray(), glow, ...(sha ? { sha256: sha } : {}) });
    } else if (p.node.type === "Light3D") {
      // A baked light, where the light rig would hang it: its frame's
      // origin, its own depth off it (`TreeLook.mountLight`).
      const { type: _t, id: _id, name: _n, children: _c, grouped: _g, locked: _lk, layers: _l, disabled: _d, ...rest } = p.node;
      const data = { type: "light", ...rest } as LightObjectData;
      if (!isBakedLight(data)) continue;
      lamps.push(bakedLamp(p.node.id, data, new THREE.Vector3(0, 0, objectDepth(data.z, DEFAULT_LIGHT_Z)).applyMatrix4(world)));
    }
  }
  const shelters = (data.shelters ?? []).map(bakedShelter).filter((x): x is LightBakeShelter => x !== null);
  const fog = (data.fogRegions ?? []).map((r) => bakedFog(r, data.environment)).filter((f) => f.sigma > 0);
  // The sun in the air of every fog region (the shafts), and on the rock
  // behind the shelters.
  const sun = shelters.length || fog.length ? bakedSun(data.environment) : null;
  return {
    version: LIGHT_BAKE_VERSION,
    pieces,
    ...(lamps.length ? { lamps } : {}),
    ...(shelters.length ? { shelters } : {}),
    ...(fog.length ? { fog } : {}),
    ...(sun ? { sun } : {}),
  };
}

// Numbers a bake is keyed by, rounded so the same level worked out twice
// names the same bake.
const round6 = (v: number): number => roundTo(v, 1e-6);

function bakedShelter(s: ShelterData): LightBakeShelter | null {
  const outline = placedOutline(s);
  if (!outline) return null;
  return { outline: outline.map((p) => [round6(p.x), round6(p.y)]), front: round6(s.front ?? DEFAULT_SHELTER_FRONT) };
}

function bakedFog(r: FogRegionData, env: EnvironmentData | undefined): LightBakeFog {
  const { density } = regionAirOf(r, env);
  const circle = r.shape.kind === "circle";
  return {
    x: round6(r.x),
    y: round6(r.y),
    rot: round6(r.rot),
    hw: round6(r.shape.kind === "circle" ? r.shape.r : r.shape.w / 2),
    hh: round6(r.shape.kind === "circle" ? r.shape.r : r.shape.h / 2),
    circle,
    falloff: round6(Math.max(0, r.falloff ?? DEFAULT_FOG_FALLOFF)),
    sigma: round6(density * density * FOG_REFERENCE_DISTANCE),
    ...(fogAirSpan(r).startZ !== null ? { begin: round6(fogAirSpan(r).startZ!), end: round6(fogAirSpan(r).endZ!) } : {}),
    ...(r.falloffEdges && !circle ? { edges: Object.values(fogFalloffs(r)).map(round6) as [number, number, number, number] } : {}),
  };
}

function bakedSun(env: EnvironmentData | undefined): LightBakeSun | null {
  const intensity = env?.sunIntensity ?? DEFAULT_SUN_INTENSITY;
  if (!(intensity > 0)) return null;
  // `skyInputs`' direction before it is turned round: the way the light goes.
  const d = skyInputs(env).sunDir.clone().negate();
  const c = new THREE.Color(env?.sunColor ?? DEFAULT_SUN_COLOR);
  return {
    direction: [round6(d.x), round6(d.y), round6(d.z)],
    color: [round6(c.r), round6(c.g), round6(c.b)],
    intensity: round6(intensity),
  };
}

// A body that will not be where it was baked.
function moves(b: LevelBodyData): boolean {
  return b.kind === "rigid" || isMover(b) || b.breakForce !== undefined;
}

// The baked lights a bake of `data` (metres, compiled) lights with, by id:
// every one but those a moving body carries, as `lightBakeManifest` has it.
// What the editor previews (`TreeLook`'s `bakedLamps`): a baked light the bake
// leaves out lights nothing in the game, so the preview shows it nothing too.
export function bakedLightIds(data: { tree?: readonly LevelNode[]; bodies: readonly LevelBodyData[] }): Set<string> {
  const bodies = new Map<string, LevelBodyData>();
  for (const b of data.bodies) if (b.node) bodies.set(b.node.id, b);
  const out = new Set<string>();
  for (const p of lookNodes(data.tree ?? [])) {
    if (p.node.type !== "Light3D") continue;
    const body = p.body ? bodies.get(p.body) : undefined;
    if (body && moves(body)) continue;
    const { type: _t, id: _id, name: _n, children: _c, grouped: _g, locked: _lk, layers: _l, disabled: _d, ...rest } = p.node;
    if (isBakedLight({ type: "light", ...rest } as LightObjectData)) out.add(p.node.id);
  }
  return out;
}

// Whether each look node's emission is its own (true) or a waking light's
// (false), by the rule `TreeLook` drives emission with: the carrier is the
// nearest body above the node, or the top-level node it hangs from, and a
// waking light anywhere in it (but not in a body below) drives everything
// it carries.
function carrierGlows(tree: readonly LevelNode[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const walk = (list: readonly LevelNode[], glow: boolean | null): void => {
    for (const n of list) {
      if (n.disabled) continue;
      const own = isBodyNode(n) || glow === null ? !hasWakingLight(n) : glow;
      out.set(n.id, own);
      if (n.children) walk(n.children, own);
    }
  };
  walk(tree, null);
  return out;
}

function hasWakingLight(n: LevelNode): boolean {
  for (const c of n.children ?? []) {
    if (c.disabled || isBodyNode(c)) continue;
    if (c.type === "Light3D" && isWaking(c as unknown as LightObjectData)) return true;
    if (hasWakingLight(c)) return true;
  }
  return false;
}
