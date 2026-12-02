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
import { LIGHT_BAKE_VERSION, lightBakeFile, type LightBakeLightmap, type LightBakeResult, type LightBakeSunVolume } from "../formation/lightBake";
import { FORMATION_STORE } from "../formation/store";
import type { BakedLightRef } from "../level/levelFormat";
import { BakedField, validateBakedField, wearLightmap } from "./bakedLighting";
import { trackPending } from "./assets";

type Lightmaps = Map<string, { entry: LightBakeLightmap; texture: THREE.Texture }>;

// Every lit rock's map of the bake, their downloads started.
function loadLightmaps(result: LightBakeResult): Lightmaps {
  const maps: Lightmaps = new Map();
  const loader = new THREE.TextureLoader();
  for (const entry of result.lightmaps) {
    const url = `${FORMATION_STORE}/${result.hash}/${entry.file}`;
    let landed: () => void = () => {};
    // Tracked, as the bake itself is (`loadLevelLight`): a headless grab
    // waits for every map, or it photographs rock lit by nothing.
    void trackPending(new Promise<void>((resolve) => (landed = resolve)), `lightmap ${entry.id}`);
    const texture = loader.load(url, () => landed(), undefined, () => landed());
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

// The sun in the air behind the shelters (`LightBakeSunVolume`), as the
// shafts sample it: one byte a sample, filtered between samples.
export class BakedSunVolume {
  readonly texture: THREE.Data3DTexture;
  readonly min: THREE.Vector3;
  readonly max: THREE.Vector3;
  constructor(header: LightBakeSunVolume, values: Uint8Array) {
    const [nx, ny, nz] = header.size;
    if (values.length !== nx * ny * nz) throw new Error(`its sun volume holds ${values.length} samples, not ${nx}x${ny}x${nz}`);
    this.texture = new THREE.Data3DTexture(values, nx, ny, nz);
    this.texture.format = THREE.RedFormat;
    this.texture.type = THREE.UnsignedByteType;
    this.texture.minFilter = this.texture.magFilter = THREE.LinearFilter;
    this.texture.unpackAlignment = 1;
    this.texture.generateMipmaps = false;
    this.texture.needsUpdate = true;
    this.min = new THREE.Vector3(...header.min);
    this.max = new THREE.Vector3(...header.max);
  }
  dispose(): void {
    this.texture.dispose();
  }
}

export class LevelLight {
  readonly field: BakedField | null;

  // `coefficients`: the field's, read from its file; `maps`: the lightmaps,
  // already on their way (`loadLevelLight`); `sun`: the sun in the air.
  constructor(
    readonly result: LightBakeResult,
    coefficients: Float32Array | null,
    private readonly maps: Lightmaps,
    readonly sun: BakedSunVolume | null = null,
  ) {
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
    this.sun?.dispose();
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
        // The sun in the air is the shafts' alone: one that does not load
        // costs the shafts, said once, and not the maps and the field, which
        // carry the sun behind the shelters whether it loads or not.
        const sunHeader = result.sun;
        const sun: Promise<BakedSunVolume | null> = sunHeader
          ? fetch(`${FORMATION_STORE}/${result.hash}/${sunHeader.file}`)
              .then(async (r) => {
                if (!r.ok) throw new Error(`${r.status}`);
                return new BakedSunVolume(sunHeader, new Uint8Array(await r.arrayBuffer()));
              })
              .catch((e: unknown) => {
                console.warn(`[render3d] the level's baked light ${ref.hash.slice(0, 12)} draws no shafts: its sun volume ${(e as Error).message}`);
                return null;
              })
          : Promise.resolve(null);
        try {
          let coefficients: Float32Array | null = null;
          if (result.field) {
            const r = await fetch(`${FORMATION_STORE}/${result.hash}/${result.field.file}`);
            if (!r.ok) throw new Error(`its probe field: ${r.status}`);
            // Little-endian float32 (light_bake.py), which every platform the
            // game runs on reads natively.
            coefficients = new Float32Array(await r.arrayBuffer());
          }
          return new LevelLight(result, coefficients, maps, await sun);
        } catch (e) {
          for (const { texture } of maps.values()) texture.dispose();
          throw e;
        }
      })
      .catch((e: unknown) => {
        console.warn(`[render3d] the level's baked light ${ref.hash.slice(0, 12)} is not drawn: ${(e as Error).message}`);
        return null;
      });
    // Tracked (`trackPending`) because a headless grab must wait for it:
    // behind a shelter whose daylight it carries the live sun and sky are
    // off, so a frame taken before it lands shows that rock lit by nothing.
    loads.set(ref.hash, trackPending(p, `baked light ${ref.hash.slice(0, 12)}`));
    p = loads.get(ref.hash)!;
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
