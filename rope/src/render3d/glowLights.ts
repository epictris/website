// GLOW LIGHTS: a quick preview of what a glowing decoration or model lights,
// as one point light per glowing piece, with no bake (the editor's "glow
// lights" toggle; docs/lighting-and-surfaces.md "Baked emission").
//
// The light is derived from the piece's own emission, so it needs no
// authoring and follows every regrow:
//
// - its POWER. A surface of radiance L and area A that glows on its outward
//   side emits pi L A; spread evenly over every direction, that is an
//   intensity of pi L A / (4 pi) = L A / 4 (candela, three's unit for a point
//   light). Summed over the triangles, each at its emission: the material's
//   `emissive` x `emissiveIntensity` x its emission map at the triangle's
//   middle, or a glow plant's own `_glow` (glowFlora.ts) at the look's
//   strength. Then times the CAST GAIN the bake lights with
//   (tools/blender/emission_gain.json), so the preview and the bake agree on
//   how bright the spill is.
// - its COLOUR, the power's own (per channel, over its largest);
// - its PLACE, the middle of the emission, power-weighted.
//
// What it cannot say, and the bake can: the shape of the glow (a patch along a
// ledge is one point here), occlusion (no shadow, so it lights through the
// rock it grows on, from the inside), and bounce. Its reach is the bake's
// (`GLOW_LIGHT_RANGE`, the margin the bake's probe field leaves around its
// emitters), past which a light is not shaded at all (lightReach.ts).

import * as THREE from "three";
import gain from "../../tools/blender/emission_gain.json";
import glowLook from "../../tools/blender/foliage/glow_look.json";

export const CAST_GAIN = gain.gain;
// Metres: emission_bake.py `field_grid`'s 8 m around the emitters.
export const GLOW_LIGHT_RANGE = 8;

export interface GlowApproximation {
  // In the frame of the object asked about.
  position: THREE.Vector3;
  color: THREE.Color;
  // Candela.
  intensity: number;
}

/** The point light that stands in for everything glowing under `root`, in
 * `frame`'s space (both with world matrices current), or null when nothing
 * there glows. */
export function approximateGlow(root: THREE.Object3D, frame: THREE.Object3D): GlowApproximation | null {
  const toFrame = new THREE.Matrix4().copy(frame.matrixWorld).invert();
  const power = new THREE.Vector3();
  const moment = new THREE.Vector3();
  let weight = 0;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const m = new THREE.Matrix4();
  const emitted = new THREE.Vector3();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    const g = mesh.geometry;
    const pos = g.getAttribute("position");
    if (!pos) return;
    m.multiplyMatrices(toFrame, mesh.matrixWorld);
    const glow = g.getAttribute("aGlow") ?? g.getAttribute("_glow");
    const uv = g.getAttribute("uv");
    const colour = g.getAttribute("color");
    const index = g.index;
    const count = index ? index.count : pos.count;
    const groups = g.groups.length ? g.groups : [{ start: 0, count, materialIndex: 0 }];
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const group of groups) {
      const mat = materials[group.materialIndex ?? 0] as THREE.MeshStandardMaterial | undefined;
      const source = emissionOf(mat, !!glow);
      if (!source) continue;
      const end = Math.min(count, group.start + group.count);
      for (let k = group.start; k + 2 < end; k += 3) {
        const i0 = index ? index.getX(k) : k;
        const i1 = index ? index.getX(k + 1) : k + 1;
        const i2 = index ? index.getX(k + 2) : k + 2;
        a.fromBufferAttribute(pos, i0).applyMatrix4(m);
        b.fromBufferAttribute(pos, i1).applyMatrix4(m);
        c.fromBufferAttribute(pos, i2).applyMatrix4(m);
        const area = 0.5 * b.clone().sub(a).cross(c.clone().sub(a)).length();
        if (!(area > 0)) continue;
        if (glow) {
          emitted.set(0, 0, 0);
          for (const i of [i0, i1, i2]) emitted.x += glow.getX(i) / 3, emitted.y += glow.getY(i) / 3, emitted.z += glow.getZ(i) / 3;
          emitted.multiplyScalar(source.scale);
        } else {
          emitted.copy(source.base);
          if (source.map && uv) {
            const u = (uv.getX(i0) + uv.getX(i1) + uv.getX(i2)) / 3;
            const v = (uv.getY(i0) + uv.getY(i1) + uv.getY(i2)) / 3;
            emitted.multiply(source.map(u, v));
          }
          // A bouncy mushroom's gills and stem glow by their vertex paint
          // (proceduralMushroom.ts `patch`).
          if (source.byVertexColour && colour) {
            emitted.x *= (colour.getX(i0) + colour.getX(i1) + colour.getX(i2)) / 3;
            emitted.y *= (colour.getY(i0) + colour.getY(i1) + colour.getY(i2)) / 3;
            emitted.z *= (colour.getZ(i0) + colour.getZ(i1) + colour.getZ(i2)) / 3;
          }
        }
        const lum = emitted.x + emitted.y + emitted.z;
        if (!(lum > 0)) continue;
        power.addScaledVector(emitted, area);
        const w = lum * area;
        moment.addScaledVector(a.add(b).add(c).divideScalar(3), w);
        weight += w;
      }
    }
  });
  if (!(weight > 0)) return null;
  const peak = Math.max(power.x, power.y, power.z);
  return {
    position: moment.divideScalar(weight),
    color: new THREE.Color(power.x / peak, power.y / peak, power.z / peak),
    intensity: (CAST_GAIN * peak) / 4,
  };
}

interface Emission {
  base: THREE.Vector3;
  map: ((u: number, v: number) => THREE.Vector3) | null;
  // A glow plant's: what its `_glow` is multiplied by.
  scale: number;
  // Whether the vertex colour multiplies the emission (a material that says
  // so and draws its vertex colours).
  byVertexColour: boolean;
}

function emissionOf(mat: THREE.MeshStandardMaterial | undefined, glowPlant: boolean): Emission | null {
  // A glow plant wears glowFlora.ts's material, its emission per vertex.
  if (glowPlant) return { base: new THREE.Vector3(), map: null, scale: glowLook.emissionStrength, byVertexColour: false };
  if (!mat || !(mat as THREE.MeshStandardMaterial).isMeshStandardMaterial) return null;
  const e = mat.emissive;
  const k = mat.emissiveIntensity;
  if (!(k > 0) || e.r + e.g + e.b <= 0) return null;
  return {
    base: new THREE.Vector3(e.r * k, e.g * k, e.b * k),
    map: mat.emissiveMap ? sampler(mat.emissiveMap) : null,
    scale: 1,
    byVertexColour: mat.vertexColors && mat.userData["emissionByVertexColor"] === true,
  };
}

// A texture's texels, read back once, as linear RGB at (u, v).
const samplers = new WeakMap<THREE.Texture, (u: number, v: number) => THREE.Vector3>();
const one = new THREE.Vector3(1, 1, 1);
function sampler(t: THREE.Texture): (u: number, v: number) => THREE.Vector3 {
  const known = samplers.get(t);
  if (known) return known;
  const px = pixelsOf(t.image as CanvasImageSource | { data: ArrayLike<number>; width: number; height: number } | undefined);
  const srgb = t.colorSpace === THREE.SRGBColorSpace;
  const out = new THREE.Vector3();
  const lin = (x: number): number => (srgb ? srgbToLinear(x) : x);
  const fn = px
    ? (u: number, v: number): THREE.Vector3 => {
        const wrap = (x: number): number => x - Math.floor(x);
        // glTF maps are not flipped (row 0 at v = 0); one loaded flipped is.
        const vv = t.flipY ? 1 - wrap(v) : wrap(v);
        const x = Math.min(px.width - 1, Math.floor(wrap(u) * px.width));
        const y = Math.min(px.height - 1, Math.floor(vv * px.height));
        const i = (y * px.width + x) * 4;
        return out.set(lin(px.data[i]! / 255), lin(px.data[i + 1]! / 255), lin(px.data[i + 2]! / 255));
      }
    : (): THREE.Vector3 => one;
  samplers.set(t, fn);
  return fn;
}

function srgbToLinear(x: number): number {
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

function pixelsOf(image: CanvasImageSource | { data: ArrayLike<number>; width: number; height: number } | undefined): { data: ArrayLike<number>; width: number; height: number } | null {
  if (!image) return null;
  if ("data" in image && image.data && (image.data as ArrayLike<number>).length) {
    const d = image as { data: ArrayLike<number>; width: number; height: number };
    return d.data.length === d.width * d.height * 4 && !(d.data instanceof Float32Array) ? d : null;
  }
  if (typeof OffscreenCanvas === "undefined") return null;
  const src = image as CanvasImageSource & { width: number; height: number };
  if (!src.width || !src.height) return null;
  // Small enough to read quickly; a glow's power is its average, not its detail.
  const w = Math.min(256, src.width);
  const h = Math.min(256, src.height);
  const ctx = new OffscreenCanvas(w, h).getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(src, 0, 0, w, h);
  return { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h };
}
