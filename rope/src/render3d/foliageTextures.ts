// The leaf atlases the grown plants wear (docs/foliage.md): the foliage
// add-on's packed sheet and the ivy's leaf and clump cards, fetched from the
// store (`RAW_ASSETS`) once per page and shared by every plant.
//
// A texture is handed out at once and filled when its image lands, so a plant
// grown before its atlas arrives is drawn the moment it does rather than
// waiting on it. UVs are the generators' (Blender's: v up from the bottom of
// the sheet), which three's default `flipY` maps directly.

import * as THREE from "three";
import { RAW_ASSETS, trackPending } from "./assets";
import { withDownload } from "./download";

const textures = new Map<string, THREE.Texture>();
let loader: THREE.TextureLoader | null = null;

// The stored atlas whose file is `name` (an atlas's basename, with or without
// its extension: `foliage-atlas-v1.png` names `/textures/foliage-atlas-v1.webp`).
function assetOf(name: string): { file: string; bytes: number } | null {
  const stem = name.replace(/^.*\//, "").replace(/\.[a-z0-9]+$/i, "");
  for (const asset of Object.values(RAW_ASSETS)) {
    if (asset.file.replace(/^.*\//, "").replace(/\.[a-z0-9]+$/i, "") === stem) return asset;
  }
  return null;
}

export function foliageTexture(name: string): THREE.Texture {
  const cached = textures.get(name);
  if (cached) return cached;
  const tex = new THREE.Texture();
  tex.name = name;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  textures.set(name, tex);
  const asset = assetOf(name);
  if (!asset) {
    console.warn(`[render3d] no stored atlas for ${name}`);
    return tex;
  }
  loader ??= new THREE.TextureLoader();
  const l = loader;
  void trackPending(
    withDownload(asset.file, asset.bytes, (href) => l.loadAsync(href))
      .then((loaded) => {
        tex.image = loaded.image;
        tex.needsUpdate = true;
      })
      .catch((err: unknown) => console.warn(`[render3d] atlas ${asset.file} failed to load:`, err)),
    `atlas ${asset.file}`,
  );
  return tex;
}
