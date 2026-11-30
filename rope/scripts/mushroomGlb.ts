// A bouncy mushroom as a plain GLB, for the light bake (scripts/light-bake.ts,
// docs/lighting-and-surfaces.md "Baked emission"). The game has no file for
// one: it builds the mesh from the node's parameters
// (render3d/proceduralMushroom.ts). This builds it the same way and writes
// what Blender's glTF importer reads: every surface's positions, normals,
// paint UV and vertex colours, the cap's paint and its glowing spots as PNG,
// each material's emission and its strength (KHR_materials_emissive_strength).
//
// What glTF cannot say is the game's shader patch that multiplies a surface's
// emission by its vertex colour (the gills and the stem glow by their paint):
// the material carries `emissionByVertexColor` in its extras, which Blender
// imports as a custom property and light_bake.py `emit_by_vertex_colour`
// wires in.
//
// The maps are DataTextures the game samples as linear data; glTF's colour
// maps are sRGB, so their texels are sRGB-encoded here, and the importer
// decodes them back.

import { Document, NodeIO } from "@gltf-transform/core";
import { KHRMaterialsEmissiveStrength } from "@gltf-transform/extensions";
import sharp from "sharp";
import * as THREE from "three";
import type { MushroomParameters } from "../src/level/mushroom";
import { proceduralMushroom } from "../src/render3d/proceduralMushroom";

const toSrgb = (v: number): number => {
  const x = v / 255;
  const s = x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, s)) * 255);
};

async function png(t: THREE.Texture): Promise<Uint8Array> {
  const image = t.image as { data: Uint8Array; width: number; height: number };
  const linear = t.colorSpace !== THREE.SRGBColorSpace;
  const data = new Uint8Array(image.data.length);
  for (let i = 0; i < data.length; i++) data[i] = linear && i % 4 !== 3 ? toSrgb(image.data[i]!) : image.data[i]!;
  // Row 0 first: a DataTexture is not flipped, and glTF's v = 0 is the top row.
  return new Uint8Array(await sharp(Buffer.from(data), { raw: { width: image.width, height: image.height, channels: 4 } }).png().toBuffer());
}

// `glow` is the level's (`LightBakePiece.mushroomGlow`), as the renderer is given it.
export async function writeMushroomGlb(p: MushroomParameters, glow: number, path: string): Promise<void> {
  const group = proceduralMushroom(p, glow);
  group.updateMatrixWorld(true);
  const doc = new Document();
  const buffer = doc.createBuffer();
  const strength = doc.createExtension(KHRMaterialsEmissiveStrength);
  const scene = doc.createScene("mushroom");
  const textures = new Map<THREE.Texture, ReturnType<Document["createTexture"]>>();
  const texture = async (t: THREE.Texture): Promise<ReturnType<Document["createTexture"]>> => {
    let out = textures.get(t);
    if (!out) {
      out = doc.createTexture().setMimeType("image/png").setImage(await png(t));
      textures.set(t, out);
    }
    return out;
  };
  const accessor = (array: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>, type: "VEC3" | "VEC2" | "SCALAR") =>
    doc.createAccessor().setBuffer(buffer).setType(type).setArray(array);
  let k = 0;
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) continue;
    const g = mesh.geometry;
    const m = mesh.material as THREE.MeshStandardMaterial;
    const prim = doc.createPrimitive()
      .setAttribute("POSITION", accessor(Float32Array.from(g.getAttribute("position").array), "VEC3"))
      .setAttribute("NORMAL", accessor(Float32Array.from(g.getAttribute("normal").array), "VEC3"))
      .setIndices(accessor(Uint32Array.from(g.getIndex()!.array), "SCALAR"));
    const uv = g.getAttribute("uv");
    if (uv) prim.setAttribute("TEXCOORD_0", accessor(Float32Array.from(uv.array), "VEC2"));
    // Only where the material draws them: the cap keeps a colour attribute it
    // does not use, which glTF would multiply its paint by.
    if (m.vertexColors && g.getAttribute("color")) prim.setAttribute("COLOR_0", accessor(Float32Array.from(g.getAttribute("color").array), "VEC3"));
    const mat = doc.createMaterial(`mushroom-${k}`)
      .setBaseColorFactor([m.color.r, m.color.g, m.color.b, 1])
      .setRoughnessFactor(m.roughness)
      .setMetallicFactor(m.metalness)
      .setDoubleSided(m.side === THREE.DoubleSide)
      .setEmissiveFactor([m.emissive.r, m.emissive.g, m.emissive.b])
      .setExtras({ emissionByVertexColor: m.vertexColors && m.userData["emissionByVertexColor"] === true });
    if (m.emissiveIntensity !== 1) mat.setExtension("KHR_materials_emissive_strength", strength.createEmissiveStrength().setEmissiveStrength(m.emissiveIntensity));
    if (m.map) mat.setBaseColorTexture(await texture(m.map));
    if (m.emissiveMap) mat.setEmissiveTexture(await texture(m.emissiveMap));
    prim.setMaterial(mat);
    const node = doc.createNode(`surface-${k++}`).setMesh(doc.createMesh().addPrimitive(prim)).setMatrix(mesh.matrix.toArray() as never);
    scene.addChild(node);
  }
  await new NodeIO().registerExtensions([KHRMaterialsEmissiveStrength]).write(path, doc);
}
