// DROP ON SURFACE: the arithmetic of the Visuals workspace's Shift-drag, which
// puts a selected light down on whatever model is under the pointer
// (plans/visuals-workspace.md, "Picking and editing"). It is how a lamp is hung
// on a wall without typing a `z` and checking it by eye.
//
// Pure, so `cli render3d` holds it to its promise without a scene: the editor
// asks `Scene3D.pickSurface` for the point and the face normal, and hands them
// here for what to write.

import { Vec2 } from "../../engine/vec2";
import { threeY } from "../../render3d/space";
import type { Vec3 } from "./viewPose";

// Where an object dropped on a surface hit stands, in the sim's frame: its
// origin on the hit point. `pos` is the gameplay plane's two axes (y down) and
// `z` its depth toward the camera, metres - the pair the gizmo's move writes.
//
// Rounded to a micron (`SURFACE_STEPS`): the hit is interpolated from
// float32 vertex data, so a face at exactly -0.2 m comes back as
// -0.19999999925, which the file would carry for ever as noise nobody authored.
export function surfacePlacement(point: Vec3): { pos: Vec2; z: number } {
  // Divided rather than multiplied back, so a round number comes out as the
  // double nearest it.
  const r = (v: number): number => Math.round(v * SURFACE_STEPS) / SURFACE_STEPS;
  return { pos: new Vec2(r(point.x), r(threeY(point.y))), z: r(point.z) };
}
// Steps per metre the placement is rounded to (a micron).
const SURFACE_STEPS = 1e6;

// Where a model's ORIGIN goes for its box to rest against a face, centred on
// the point clicked: the box's centre stands off the point along the face's
// normal by the box's half-depth against that face (its support), and the
// origin keeps its place in the box. So a click on a ledge stands the model
// on it, on a wall backs it flush onto the wall, and on a ceiling hangs it
// from it, each where the click was. A model's origin is where its author put
// it - a lantern's where it hangs from, a rail's at one end - so neither
// putting the origin on the point (the lantern hangs through the ledge) nor
// pushing it straight out along the normal (the lantern hangs a metre and a
// half under the point on a wall) puts the model where it was clicked.
//
// `bounds` is the model's box in its own frame (three's: y up, z toward the
// camera; `meta.json`), and `point` and `normal` (unit) the face's in the
// world's; the model is placed upright and untilted, so its frame is the
// world's moved and turned by nothing. `scale` is its uniform factor.
export function restingOrigin(
  point: Vec3,
  normal: Vec3,
  bounds: { min: readonly [number, number, number]; max: readonly [number, number, number] },
  scale: number,
): Vec3 {
  const n = [normal.x, normal.y, normal.z] as const;
  const p = [point.x, point.y, point.z] as const;
  const centre = [0, 1, 2].map((k) => ((bounds.min[k]! + bounds.max[k]!) / 2) * scale);
  const half = [0, 1, 2].map((k) => ((bounds.max[k]! - bounds.min[k]!) / 2) * scale);
  const support = half[0]! * Math.abs(n[0]) + half[1]! * Math.abs(n[1]) + half[2]! * Math.abs(n[2]);
  const at = [0, 1, 2].map((k) => p[k]! + n[k]! * support - centre[k]!);
  return { x: at[0]!, y: at[1]!, z: at[2]! };
}
