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
