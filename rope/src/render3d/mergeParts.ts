// MERGING A MODEL'S STATIC PARTS: one mesh per material where the export
// brought one per Blender object.
//
// A model is authored as many objects - a crane is 141 of them, a wooden
// platform 143, a crate 122 - and the exporter keeps each as a node with a
// mesh of its own. Every one is a draw call, and every draw call is made three
// times a frame: the depth prepass (`depthPrepass.ts`), the colour pass and the
// sun's shadow map. Placed along BALL's mine those parts came to some 1,450 of
// the frame's 1,680 calls, and on `session-298f` at 4K they were the whole of
// the frame's excess: hidden, the frame went from 10.9 to 3.7 ms and the GPU
// from 5.4 to 2.4 (an RTX 4070 SUPER), where a 144 Hz display has 6.9 ms.
//
// So a model's file is merged once, as it lands and before its meshes are
// prepared (`loadModelFile`): the parts that share a material and draw the same
// way become one geometry in the model's own frame, which every mount of the
// file shares as it shared the parts. The picture is the same triangles with the
// same material at the same places; what changes is that three draws them in one
// call instead of a hundred.
//
// Left as they are: anything the game moves on its own (a cart's wheels, found
// by name in `minecarts.ts`), anything three has to sort or draws its own way
// (blended surfaces, pictures, alpha-cut foliage, ivy, moss, glow flora), and a
// part that is alone in its material - there is nothing to merge it with.

import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

// A part the game drives by name keeps its own node: the cart's wheels.
const DRIVEN = /wheel/i;

function blenderNames(o: THREE.Object3D): string[] {
  const out: string[] = [];
  for (let p: THREE.Object3D | null = o; p; p = p.parent) {
    const n = typeof p.userData.name === "string" ? p.userData.name : p.name;
    if (n) out.push(n);
  }
  return out;
}

function mergeable(mesh: THREE.Mesh): boolean {
  if (!mesh.isMesh || (mesh as THREE.SkinnedMesh).isSkinnedMesh || (mesh as THREE.InstancedMesh).isInstancedMesh) {
    return false;
  }
  if (Array.isArray(mesh.material)) return false;
  for (let p: THREE.Object3D | null = mesh; p; p = p.parent) if (!p.visible) return false;
  const g = mesh.geometry;
  if (!g.getAttribute("position")) return false;
  if (Object.keys(g.morphAttributes).length > 0) return false;
  if (g.getAttribute("aGlow") || g.getAttribute("_glow")) return false;
  const m = mesh.material as THREE.MeshStandardMaterial;
  if (m.transparent || m.alphaTest > 0) return false;
  if (/^Foliage/.test(m.name) || /\.(moss|ivy)/.test(m.name)) return false;
  const names = blenderNames(mesh);
  if (names.some((n) => DRIVEN.test(n) || /\.(ivy|moss)/.test(n))) return false;
  return true;
}

// The attribute set a geometry would merge on: names and widths, and whether
// it is indexed. `mergeGeometries` refuses a mixed set.
function signature(g: THREE.BufferGeometry): string {
  const attrs = Object.keys(g.attributes)
    .sort()
    .map((k) => `${k}:${g.getAttribute(k).itemSize}`);
  return `${g.index ? "i" : "n"}|${attrs.join(",")}`;
}

// A plain float copy of an attribute: the optimiser quantises (normalised
// integers, interleaved), and a transform baked into the vertices needs the
// values themselves.
function floatAttribute(a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): THREE.BufferAttribute {
  const out = new Float32Array(a.count * a.itemSize);
  for (let i = 0; i < a.count; i++) {
    for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.getComponent(i, k);
  }
  return new THREE.BufferAttribute(out, a.itemSize);
}

// `mesh`'s geometry as floats, in `root`'s frame.
function placed(mesh: THREE.Mesh, toRoot: THREE.Matrix4): THREE.BufferGeometry {
  const src = mesh.geometry;
  const g = new THREE.BufferGeometry();
  for (const k of Object.keys(src.attributes)) g.setAttribute(k, floatAttribute(src.getAttribute(k)));
  if (src.index) g.setIndex(Array.from(src.index.array as ArrayLike<number>));
  const m = new THREE.Matrix4().multiplyMatrices(toRoot, mesh.matrixWorld);
  g.applyMatrix4(m);
  // A mirroring transform turns every triangle inside out: wind them back.
  if (m.determinant() < 0) {
    if (g.index) {
      const idx = g.index.array as Uint32Array | Uint16Array | number[];
      for (let i = 0; i + 2 < idx.length; i += 3) {
        const t = idx[i + 1]!;
        idx[i + 1] = idx[i + 2]!;
        idx[i + 2] = t;
      }
      g.index.needsUpdate = true;
    } else {
      for (const k of Object.keys(g.attributes)) {
        const a = g.getAttribute(k) as THREE.BufferAttribute;
        const arr = a.array as Float32Array;
        const w = a.itemSize;
        for (let v = 0; v + 2 < a.count; v += 3) {
          for (let c = 0; c < w; c++) {
            const t = arr[(v + 1) * w + c]!;
            arr[(v + 1) * w + c] = arr[(v + 2) * w + c]!;
            arr[(v + 2) * w + c] = t;
          }
        }
      }
    }
  }
  return g;
}

// Merge `root`'s static parts in place. Returns how many meshes went and how
// many merged meshes took their place.
export function mergeStaticParts(root: THREE.Object3D): { from: number; to: number } {
  root.updateMatrixWorld(true);
  const toRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const groups = new Map<string, THREE.Mesh[]>();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mergeable(mesh)) return;
    const key = [
      (mesh.material as THREE.Material).uuid,
      mesh.castShadow,
      mesh.receiveShadow,
      mesh.renderOrder,
      mesh.layers.mask,
      mesh.frustumCulled,
      signature(mesh.geometry),
    ].join("|");
    const list = groups.get(key);
    if (list) list.push(mesh);
    else groups.set(key, [mesh]);
  });
  let from = 0;
  let to = 0;
  for (const meshes of groups.values()) {
    if (meshes.length < 2) continue;
    const merged = mergeGeometries(meshes.map((m) => placed(m, toRoot)), false);
    if (!merged) continue;
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    const first = meshes[0]!;
    const mesh = new THREE.Mesh(merged, first.material);
    mesh.name = `merged ${(first.material as THREE.Material).name}`;
    mesh.userData.name = mesh.name;
    mesh.castShadow = first.castShadow;
    mesh.receiveShadow = first.receiveShadow;
    mesh.renderOrder = first.renderOrder;
    mesh.layers.mask = first.layers.mask;
    mesh.frustumCulled = first.frustumCulled;
    for (const m of meshes) m.parent?.remove(m);
    root.add(mesh);
    from += meshes.length;
    to++;
  }
  return { from, to };
}

// MERGING ACROSS BAKED MAPS (2026-12-03). The per-object bake gives every
// part of a model a colour map of its own (`Timber • smoked ochre 0 •
// baked.038`, one per plank), so the merge above, which needs one material,
// left a crate as 39 draws and the mine platform as 25: on session-385f's
// frame at the platform, some 80 of the view's 180 draws were planks of 44 to
// 76 triangles, every one also drawn into the ball's probe and the shadow map.
//
// Materials that are the same in everything but that map - the same surface
// model and numbers, one colour map of the same size, format and sampling,
// nothing else mapped - are joined here: their maps become the layers of one
// array texture (`mapLayers`), their parts one geometry carrying which layer
// each vertex reads (`mapLayer`), and the material samples the layer where it
// sampled its map. Each layer is its map's own pixels, filtered the same way
// at the same size, so a part shades as it did.

// What a material must be for its parts to join a layered merge, and the key
// of everything about it that has to agree for two to draw as one.
function layerKey(mesh: THREE.Mesh): string | null {
  const m = mesh.material as THREE.MeshStandardMaterial;
  if (Array.isArray(mesh.material) || !m.isMeshStandardMaterial) return null;
  if (Object.prototype.hasOwnProperty.call(m, "onBeforeCompile")) return null;
  const map = m.map;
  const image = map?.image as { width?: number; height?: number } | undefined;
  if (!map || !image || !image.width || !image.height || (map as THREE.DataTexture).isDataTexture ||
      (map as THREE.CompressedTexture).isCompressedTexture || map.isRenderTargetTexture) return null;
  if (!(typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) &&
      !(typeof HTMLImageElement !== "undefined" && image instanceof HTMLImageElement) &&
      !(typeof HTMLCanvasElement !== "undefined" && image instanceof HTMLCanvasElement) &&
      !(typeof OffscreenCanvas !== "undefined" && image instanceof OffscreenCanvas)) return null;
  // Every other slot empty: only the colour map is layered.
  for (const [key, value] of Object.entries(m)) {
    if (key === "map") continue;
    if (value && (value as THREE.Texture).isTexture) return null;
  }
  // Without the map, which `toJSON` would encode as an image.
  m.map = null;
  const json = m.toJSON() as unknown as Record<string, unknown>;
  m.map = map;
  for (const key of ["uuid", "name", "metadata", "textures", "images"]) delete json[key];
  map.updateMatrix();
  return JSON.stringify([
    json,
    map.channel, map.wrapS, map.wrapT, map.magFilter, map.minFilter, map.anisotropy, map.colorSpace,
    map.flipY, map.format, map.type, map.premultiplyAlpha, map.unpackAlignment, map.generateMipmaps,
    map.matrix.elements, image.width, image.height,
    mesh.castShadow, mesh.receiveShadow, mesh.renderOrder, mesh.layers.mask, mesh.frustumCulled,
    signature(mesh.geometry),
  ]);
}

// A map's pixels as the GPU would be given them: rows top first, the way a
// texture that is not flipped uploads its image.
function pixelsOf(image: CanvasImageSource & { width: number; height: number }): Uint8ClampedArray | null {
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d", { willReadFrequently: true, colorSpace: "srgb" });
  if (!context) return null;
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, image.width, image.height, { colorSpace: "srgb" }).data;
}

const MAP_LAYERS_VERTEX = /* glsl */ `
attribute float mapLayer;
flat varying float vMapLayer;
`;
const MAP_LAYERS_FRAGMENT = /* glsl */ `
uniform highp sampler2DArray mapLayers;
flat varying float vMapLayer;
`;
// three's `map_fragment`, reading the part's layer.
const MAP_LAYERS_SAMPLE = /* glsl */ `
#ifdef USE_MAP
	vec4 sampledDiffuseColor = texture( mapLayers, vec3( vMapUv, vMapLayer ) );
	diffuseColor *= sampledDiffuseColor;
#endif
`;

function wearMapLayers(material: THREE.MeshStandardMaterial, layers: THREE.DataArrayTexture): void {
  const uniforms = { mapLayers: { value: layers } };
  material.userData.mapLayers = layers;
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    if (!shader.vertexShader.includes("#include <uv_vertex>") || !shader.fragmentShader.includes("#include <map_fragment>")) {
      throw new Error("mergeParts: three's shaders no longer have the chunks the layered map replaces");
    }
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", `#include <common>\n${MAP_LAYERS_VERTEX}`)
      .replace("#include <uv_vertex>", "#include <uv_vertex>\n\tvMapLayer = mapLayer;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>\n${MAP_LAYERS_FRAGMENT}`)
      .replace("#include <map_fragment>", MAP_LAYERS_SAMPLE);
  };
  material.customProgramCacheKey = () => "map-layers";
}

// Join `root`'s static parts whose materials differ only in their colour map
// (see above). After `mergeStaticParts`, so each material is one mesh by then.
export function mergeMapLayers(root: THREE.Object3D): { from: number; to: number } {
  if (typeof OffscreenCanvas === "undefined") return { from: 0, to: 0 };
  root.updateMatrixWorld(true);
  const toRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const groups = new Map<string, THREE.Mesh[]>();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mergeable(mesh)) return;
    const key = layerKey(mesh);
    if (key === null) return;
    const list = groups.get(key);
    if (list) list.push(mesh);
    else groups.set(key, [mesh]);
  });
  let from = 0;
  let to = 0;
  for (const meshes of groups.values()) {
    // One layer per distinct map (two parts may already share one).
    const maps: THREE.Texture[] = [];
    for (const mesh of meshes) {
      const map = (mesh.material as THREE.MeshStandardMaterial).map!;
      if (!maps.includes(map)) maps.push(map);
    }
    if (maps.length < 2) continue;
    const first = maps[0]!;
    const { width, height } = first.image as { width: number; height: number };
    const data = new Uint8Array(width * height * 4 * maps.length);
    let readable = true;
    maps.forEach((map, layer) => {
      const pixels = pixelsOf(map.image as CanvasImageSource & { width: number; height: number });
      if (!pixels) readable = false;
      else data.set(pixels, layer * width * height * 4);
    });
    if (!readable) continue;
    const layers = new THREE.DataArrayTexture(data, width, height, maps.length);
    layers.format = THREE.RGBAFormat;
    layers.type = THREE.UnsignedByteType;
    layers.colorSpace = first.colorSpace;
    layers.wrapS = first.wrapS;
    layers.wrapT = first.wrapT;
    layers.magFilter = first.magFilter;
    layers.minFilter = first.minFilter;
    layers.anisotropy = first.anisotropy;
    layers.generateMipmaps = first.generateMipmaps;
    layers.flipY = false;
    layers.unpackAlignment = 4;
    layers.name = `${(meshes[0]!.material as THREE.Material).name} layers`;
    layers.needsUpdate = true;

    const parts = meshes.map((mesh) => {
      const g = placed(mesh, toRoot);
      const layer = maps.indexOf((mesh.material as THREE.MeshStandardMaterial).map!);
      g.setAttribute("mapLayer", new THREE.BufferAttribute(new Float32Array(g.getAttribute("position").count).fill(layer), 1));
      return g;
    });
    const merged = mergeGeometries(parts, false);
    if (!merged) {
      layers.dispose();
      continue;
    }
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    const lead = meshes[0]!;
    const material = (lead.material as THREE.MeshStandardMaterial).clone();
    material.name = `${(lead.material as THREE.Material).name} (layered)`;
    wearMapLayers(material, layers);
    const mesh = new THREE.Mesh(merged, material);
    mesh.name = `layered ${material.name}`;
    mesh.userData.name = mesh.name;
    mesh.castShadow = lead.castShadow;
    mesh.receiveShadow = lead.receiveShadow;
    mesh.renderOrder = lead.renderOrder;
    mesh.layers.mask = lead.layers.mask;
    mesh.frustumCulled = lead.frustumCulled;
    for (const m of meshes) m.parent?.remove(m);
    root.add(mesh);
    from += meshes.length;
    to++;
  }
  return { from, to };
}
