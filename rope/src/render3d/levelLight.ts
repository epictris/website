// A level's BAKED LIGHT as the renderer wears it (docs/lighting-and-surfaces.md,
// "Baked emission"; the bake is src/formation/lightBake.ts): the record in
// the store, each lit rock's lightmap and the probe field.
//
// A lightmap is laid in its rock's PAINT UV, the first UV map (`uv`) of the
// iteration mesh and of every tier, so it is worn alike whichever look the
// rock draws; it lights the rock it was baked for only - the node AND the
// build, since a rock generated again has a paint UV of its own.
//
// One load per bake on the page, shared by every mount of the level (an
// editor rebuild, ▶ Test).

import * as THREE from "three";
import { LIGHT_BAKE_VERSION, lightBakeFile, type LightBakeLightmap, type LightBakeResult } from "../formation/lightBake";
import { FORMATION_STORE } from "../formation/store";
import type { BakedLightRef } from "../level/levelFormat";
import { BakedField, validateBakedField, wearLightmap } from "./bakedLighting";

type Lightmaps = Map<string, { entry: LightBakeLightmap; texture: THREE.Texture }>;

// Every lit rock's map of the bake, their downloads started.
function loadLightmaps(result: LightBakeResult): Lightmaps {
  const maps: Lightmaps = new Map();
  const loader = new THREE.TextureLoader();
  for (const entry of result.lightmaps) {
    const texture = loader.load(`${FORMATION_STORE}/${result.hash}/${entry.file}`);
    // Written by Blender as a glTF image is (row 0 at the top, the UV's v
    // flipped by the importer), and sRGB-encoded (lightmap_encoding.py).
    texture.flipY = false;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.channel = 0;
    texture.anisotropy = 4;
    maps.set(entry.id, { entry, texture });
  }
  return maps;
}

export class LevelLight {
  readonly field: BakedField | null;

  // `coefficients`: the field's, read from its file; `maps`: the lightmaps,
  // already on their way (`loadLevelLight`).
  constructor(readonly result: LightBakeResult, coefficients: Float32Array | null, private readonly maps: Lightmaps) {
    const f = result.field;
    this.field = f && coefficients ? new BakedField(validateBakedField({ version: f.version, min: f.min, max: f.max, size: f.size, coefficients })) : null;
  }

  /** Light the rock of node `id`, built as `formation`, wherever it has the
   * paint UV: each of its materials a copy wearing the map, handed to `own`.
   * False when the bake has no map for that rock as it is built now. */
  wear(root: THREE.Object3D, id: string, formation: string, own: (m: THREE.Material) => void): boolean {
    const lit = this.maps.get(id);
    if (!lit || lit.entry.formation !== formation) return false;
    const copies = new Map<THREE.Material, THREE.Material>();
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || Array.isArray(mesh.material) || !mesh.geometry.getAttribute("uv")) return;
      const from = mesh.material as THREE.MeshStandardMaterial;
      if (!from.isMeshStandardMaterial) return;
      let copy = copies.get(from) as THREE.MeshStandardMaterial | undefined;
      if (!copy) {
        copy = from.clone();
        copy.onBeforeCompile = from.onBeforeCompile;
        copy.customProgramCacheKey = from.customProgramCacheKey;
        wearLightmap(copy, lit.texture, { encoding: "log1p", range: lit.entry.range });
        copies.set(from, copy);
        own(copy);
      }
      mesh.material = copy;
    });
    return copies.size > 0;
  }

  dispose(): void {
    this.field?.dispose();
    for (const { texture } of this.maps.values()) texture.dispose();
  }
}

const loads = new Map<string, Promise<LevelLight | null>>();

/** The bake `ref` names, loaded once; null for a bake the store does not
 * have (not fetched, or made by an older bake), which is said once. */
export function loadLevelLight(ref: BakedLightRef): Promise<LevelLight | null> {
  let p = loads.get(ref.hash);
  if (!p) {
    p = fetch(lightBakeFile(ref.hash))
      .then((r) => (r.ok ? (r.json() as Promise<LightBakeResult>) : Promise.reject(new Error(`${r.status}`))))
      .then(async (result) => {
        if (result.version !== LIGHT_BAKE_VERSION) throw new Error(`made by bake version ${result.version}, not ${LIGHT_BAKE_VERSION}`);
        // The lightmaps start downloading with the field rather than after it:
        // waiting for the field (2.7 MB on `ball`) first put the maps ~2.5 s
        // later on the editor's load (trace 2026-11-30).
        const maps = loadLightmaps(result);
        if (!result.field) return new LevelLight(result, null, maps);
        try {
          const r = await fetch(`${FORMATION_STORE}/${result.hash}/${result.field.file}`);
          if (!r.ok) throw new Error(`its probe field: ${r.status}`);
          // Little-endian float32 (light_bake.py), which every platform the
          // game runs on reads natively.
          return new LevelLight(result, new Float32Array(await r.arrayBuffer()), maps);
        } catch (e) {
          for (const { texture } of maps.values()) texture.dispose();
          throw e;
        }
      })
      .catch((e: unknown) => {
        console.warn(`[render3d] the level's baked light ${ref.hash.slice(0, 12)} is not drawn: ${(e as Error).message}`);
        return null;
      });
    loads.set(ref.hash, p);
  }
  return p;
}

/** Forget a bake that failed to load, so the next mount asks again (a bake
 * that has just landed in the store under a hash asked for before). */
export function forgetLevelLight(hash: string): void {
  const p = loads.get(hash);
  if (!p) return;
  void p.then((l) => {
    if (!l) loads.delete(hash);
  });
}
