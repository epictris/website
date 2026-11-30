// A plant the game grew itself (src/foliage/, docs/foliage.md) as three.js
// meshes: built as the glTF loader built the Blender export it replaces -
// the same Blender names, materials, attributes and factors - and then
// prepared by the one rule every export's meshes are prepared by
// (`prepareExportMeshes`), so a fern grown here is dressed exactly as a fern
// loaded from a decoration's glb was.
//
// What is shared between plants (the foliage material, the ivy's) is made
// once per page; what a plant owns (its geometry, a mushroom's material and
// maps) is listed in `owned` for whoever mounts it to free.

import * as THREE from "three";
import type { GrowResult, GrownMeshPart } from "../foliage/grow";
import { ATLAS_NAME } from "../foliage/library";
import type { PartLook } from "../foliage/types";
import { biolumeMaterial } from "./biolumeMaterial";
import { isDepthStandIn } from "./depthPrepass";
import { prepareExportMeshes } from "./exportFiles";
import { foliageTexture } from "./foliageTextures";
import { ivyMaterial, ivyShadowMaterial } from "./ivyMaterial";

// The plants' one material, `Foliage` (tools/blender/foliage/mesh_io.py), as
// GLTFLoader made it from the export: the atlas times the vertex colour,
// alpha cut at 0.35, both sides, roughness 0.9, and the exporter's
// KHR_materials_specular factor of 0.3 (Blender's specular IOR level 0.15).
let foliage: THREE.MeshPhysicalMaterial | null = null;
function foliageMaterial(): THREE.MeshPhysicalMaterial {
  if (foliage) return foliage;
  foliage = new THREE.MeshPhysicalMaterial({
    name: "Foliage",
    map: foliageTexture(ATLAS_NAME),
    vertexColors: true,
    alphaTest: 0.35,
    side: THREE.DoubleSide,
    roughness: 0.9,
    metalness: 0,
    specularIntensity: 0.3,
  });
  return foliage;
}

const ivyMaterials = new Map<string, THREE.Material>();

export interface GrownObject {
  root: THREE.Object3D;
  // What this plant alone owns, to dispose when it is taken down.
  owned: { geometries: THREE.BufferGeometry[]; materials: THREE.Material[]; textures: THREE.Texture[] };
}

// The Blender object names the export gave each kind's parts, which the
// preparation reads (`.ivy`, `.ivy.shadow`).
const NODE_NAMES: Record<string, string> = {
  fern: "formation.fern",
  vine: "formation.hanging-vine",
  mushroom: "formation.mushrooms",
  orbs: "formation.pendant-orbs",
  glow: "formation.glow-flora",
  ivy: "formation.ivy",
  "ivy-shadow": "formation.ivy.shadow",
};

export function grownObject(result: GrowResult, label: string): GrownObject {
  const root = new THREE.Group();
  root.name = "grown";
  const owned: GrownObject["owned"] = { geometries: [], materials: [], textures: [] };
  let ivy: THREE.Object3D | null = null;
  const shadows: THREE.Object3D[] = [];
  for (const part of result.parts) {
    const geometry = geometryOf(part);
    owned.geometries.push(geometry);
    const material = materialOf(part.look, owned);
    const mesh = new THREE.Mesh(geometry, material);
    const name = NODE_NAMES[part.name] ?? `formation.${part.name}`;
    mesh.name = name.replace(/\./g, "");
    mesh.userData.name = name;
    if (part.name === "ivy") ivy = mesh;
    if (part.name === "ivy-shadow") shadows.push(mesh);
    else root.add(mesh);
  }
  // The decal is the ivy's child, as it was in the export.
  for (const s of shadows) (ivy ?? root).add(s);
  prepareExportMeshes(root, label, true);
  // `castShadow` is the generator's word where it has one: the decal's is
  // also the preparation's.
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || isDepthStandIn(o)) return;
    const part = result.parts.find((p) => (NODE_NAMES[p.name] ?? `formation.${p.name}`) === mesh.userData.name);
    if (part && !part.castShadow) mesh.castShadow = false;
  });
  return { root, owned };
}

function geometryOf(part: GrownMeshPart): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(part.position, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(part.normal, 3));
  if (part.uv.length) g.setAttribute("uv", new THREE.BufferAttribute(part.uv, 2));
  g.setAttribute("color", new THREE.BufferAttribute(part.color, part.colorSize));
  for (const [name, a] of Object.entries(part.attributes)) g.setAttribute(name, new THREE.BufferAttribute(a.array, a.itemSize));
  g.setIndex(new THREE.BufferAttribute(part.index, 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

function materialOf(look: PartLook, owned: GrownObject["owned"]): THREE.Material {
  switch (look.look) {
    case "foliage":
      return foliageMaterial();
    case "ivy": {
      const key = `ivy:${look.clumps}:${look.atlasSize}`;
      const m = ivyMaterials.get(key) ?? ivyMaterial(look);
      ivyMaterials.set(key, m);
      return m;
    }
    case "ivyShadow": {
      const m = ivyMaterials.get("shadow") ?? ivyShadowMaterial();
      ivyMaterials.set("shadow", m);
      return m;
    }
    case "biolume": {
      const m = biolumeMaterial(look);
      owned.materials.push(m);
      for (const v of Object.values(m)) if (v instanceof THREE.Texture) owned.textures.push(v);
      return m;
    }
    case "glow": {
      // Replaced by the glow shader in the preparation (glowFlora.ts).
      const m = new THREE.MeshStandardMaterial({ name: "Glow Flora", vertexColors: true });
      owned.materials.push(m);
      return m;
    }
  }
}

export function disposeGrown(g: GrownObject): void {
  for (const x of g.owned.geometries) x.dispose();
  for (const x of g.owned.materials) x.dispose();
  for (const x of g.owned.textures) x.dispose();
}
