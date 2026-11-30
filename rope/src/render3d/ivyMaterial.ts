import * as THREE from "three";
import { foliageTexture } from "./foliageTextures";

// The ivy's two materials (tools/blender/ivy/mesh_io.py `material` and
// `shadow_material`) as GLTFLoader made them from the decoration glb Blender
// exported, so a grown ivy goes through the export's own preparation
// (exportFiles.ts: `wearIvyLeaves` by its Blender name, the cast rules, the
// depth prepass) and comes out dressed as the loaded one was. The factors are
// the glb's, float32 as the exporter wrote them.
//
// THE LEAVES: `Ivy` on the leaf atlas, `IvyClumps` on the clump atlas (detail
// "CLUMPS"): the atlas times the vertex colour, alpha cut at 0.35 (alphaMode
// MASK), both sides, roughness 0.9, metallic 0, and KHR_materials_specular's
// factor 0.3 (Blender's specular IOR level 0.15, doubled), which GLTFLoader
// carries as a MeshPhysicalMaterial's `specularIntensity`.
//
// THE ATLAS'S LOD. For ivy deep behind the play plane the detail budget
// (lod.py `ivy_params`) set an `atlas_size` under 1024, and Blender drew the
// atlas again at that size (`Ivy.LOD64` on a 64 px sheet), so the glb did not
// ship a full sheet for a patch the depth of field blurs. Here every ivy wears
// the one full sheet the page has already fetched, and the GPU's mipmaps pick
// the level the patch's size on screen resolves, which is what the small
// sheet stood in for: a second, smaller texture would only add memory and a
// draw state to the page, and would show the coarse sheet in the editor's
// free camera when it is brought up close. The material keeps the LOD's name
// (`Ivy.LOD64`), as the export named it.
//
// One difference from the glb: its sampler repeated, the atlas here clamps
// (foliageTextures.ts). Every card's UVs stay inside its cell's transparent
// gutter, so no lookup reaches the sheet's edge either way.

export const IVY_ATLAS = "ivy-cutout-atlas-v7.png";
export const IVY_CLUMP_ATLAS = "ivy-clump-atlas-v3.png";
const CUTOFF = Math.fround(0.35);
const FULL = 1024;

export function ivyMaterial(look: { clumps: boolean; atlasSize: number }): THREE.MeshPhysicalMaterial {
  const base = look.clumps ? "IvyClumps" : "Ivy";
  return new THREE.MeshPhysicalMaterial({
    name: look.atlasSize < FULL ? `${base}.LOD${look.atlasSize}` : base,
    map: foliageTexture(look.clumps ? IVY_CLUMP_ATLAS : IVY_ATLAS),
    vertexColors: true,
    alphaTest: CUTOFF,
    side: THREE.DoubleSide,
    roughness: Math.fround(0.9),
    metalness: 0,
    specularIntensity: Math.fround(0.3),
  });
}

// THE DECAL: `IvyShadow`, white times the vertex colour, the colour's alpha
// its opacity (alphaMode BLEND: transparent, no depth write), roughness 1,
// metallic 0, no specular, one side. It casts nothing; the preparation's rule
// for a `.ivy.shadow` mesh says so.
export function ivyShadowMaterial(): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({
    name: "IvyShadow",
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    roughness: 1,
    metalness: 0,
    specularIntensity: 0,
  });
}
