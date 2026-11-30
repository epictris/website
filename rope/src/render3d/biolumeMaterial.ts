// A mushroom or orb cluster's material (tools/blender/foliage/biolume.py
// `material`), as GLTFLoader made it from the decoration Blender exported
// (e.g. public/generated/7b0a0a80.../decoration.glb, a shelf, and
// f3111cc0.../decoration.glb, orbs): a MeshPhysicalMaterial, since the export
// carries KHR_materials_specular, with
//
// - the vertex colours (COLOR_0, linear) as the base colour, times the
//   painted bulbs (an orb's `orb paint`, sRGB, repeating) for orbs;
// - roughness 0.8, metalness 0, both sides;
// - emissive white times the emission map (sRGB, clamped: the image's
//   `EXTEND`) at the Principled BSDF's Emission Strength
//   (KHR_materials_emissive_strength), which the glow lights and the waking
//   lights read off it (glowLights.ts, treeLook.ts `adopt`);
// - the exporter's specular factor, twice Blender's Specular IOR Level (0.3
//   for mushrooms, 0 for orbs), at three's default IOR 1.5.
//
// Named as the export named it (`Cave Foliage · <object>`, decoration_prepare.py
// calling the plant `formation.mushrooms` or `formation.pendant-orbs`). Nothing
// the loading adds on top (shadows, depth prepass, background lift) is done
// here: the grown mesh goes through the same preparation (exportFiles.ts).
//
// The images are biolume.py's packed images as the generator made them
// (`GrownImage`: sRGB bytes, rows bottom first). glTF flipped both the rows
// and the V of the UVs it exported, which cancel; the grown UVs are
// Blender's (v up from the bottom) and so are the rows here, so the textures
// keep three's DataTexture `flipY` false, as GLTFLoader's are.

import * as THREE from "three";
import type { GrownImage, PartLook } from "../foliage/types";

type BiolumeLook = Extract<PartLook, { look: "biolume" }>;

function texture(img: GrownImage, name: string, wrap: THREE.Wrapping): THREE.DataTexture {
  const t = new THREE.DataTexture(img.data, img.width, img.height, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.name = name;
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = false;
  // The export's sampler: linear, trilinear mipmaps.
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.wrapS = wrap;
  t.wrapT = wrap;
  t.needsUpdate = true;
  return t;
}

export function biolumeMaterial(look: BiolumeLook): THREE.MeshPhysicalMaterial {
  const name = `Cave Foliage · formation.${look.orbs ? "pendant-orbs" : "mushrooms"}`;
  const m = new THREE.MeshPhysicalMaterial({
    name,
    color: new THREE.Color(1, 1, 1),
    vertexColors: true,
    roughness: Math.fround(0.8),
    metalness: 0,
    emissive: new THREE.Color().setRGB(1, 1, 1, THREE.LinearSRGBColorSpace),
    emissiveIntensity: Math.fround(look.glowStrength),
    emissiveMap: texture(look.emission, name, THREE.ClampToEdgeWrapping),
    specularIntensity: Math.fround(2 * look.specular),
    specularColor: new THREE.Color().setRGB(1, 1, 1, THREE.LinearSRGBColorSpace),
    side: THREE.DoubleSide,
    transparent: false,
  });
  if (look.paint) m.map = texture(look.paint, name, THREE.RepeatWrapping);
  return m;
}
