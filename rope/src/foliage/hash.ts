// The helpers every plant generator shares (tools/blender/foliage/surface.py's
// free functions): the seeded hash, JavaScript's own rounding (the Python
// port reproduced it, and karin's generators were written against it), the
// tangent plane, and the constant directions of Blender's z-up world.

import { V } from "./vec";

export const UP = new V(0, 0, 1);
export const DOWN = new V(0, 0, -1);
// three's +z: toward the game's camera.
export const FORWARD = new V(0, -1, 0);
export const X_AXIS = new V(1, 0, 0);

// A number in [0, 1) from the seed, an index and a salt: karin's hash, bit for
// bit (surface.py `rand`).
export function rand(seed: number, i: number, salt = 0): number {
  let n = ((seed >>> 0) ^ Math.imul(i + 1, 374761393) ^ Math.imul(salt + 1, 668265263)) >>> 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

// `direction` flattened onto the plane of `normal`, normalised; a direction
// along the normal falls back to a fixed one in the plane.
export function tangentOn(direction: V, normal: V): V {
  let t = direction.sub(normal.mul(direction.dot(normal)));
  if (t.lengthSquared < 1e-8) t = normal.cross(Math.abs(normal.y) < 0.9 ? FORWARD : UP);
  return t.normalized();
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

// JavaScript's Math.round (halves up), which the Python spelled out.
export const jround = (x: number): number => Math.floor(x + 0.5);

export const sign = (x: number): number => (x > 0 ? 1 : x < 0 ? -1 : 0);

export function smoothstep(x: number, lo: number, hi: number): number {
  if (x <= lo) return 0;
  if (x >= hi) return 1;
  const t = (x - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// sRGB hex to linear RGB, as `new THREE.Color(hex)` and library.py's
// `hex_linear` give it.
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
export function hexLinear(h: string): [number, number, number] {
  const s = h.replace(/^#/, "");
  return [0, 2, 4].map((i) => srgbToLinear(parseInt(s.slice(i, i + 2), 16) / 255)) as [number, number, number];
}

export type RGB = readonly [number, number, number];

export function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function scaleRgb(c: RGB, k: number): RGB {
  return [c[0] * k, c[1] * k, c[2] * k];
}
