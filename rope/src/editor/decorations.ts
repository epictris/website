// Decorations as the editor places, drags, paints and keeps them on their
// rock (docs/formations.md, "Decorations").
//
// A decoration stands on the ROCK that is drawn: `onRock` is the point of
// the rock that was clicked (or that a drag or the gizmo lands on), with the
// rock's normal there. So:
//
// - a click or a drag on the rock (in the Decorations workspace) is taken as
//   it is: where the pointer meets the rock, and that face's normal;
// - the gizmo's move lands the point it is carried to on the nearest point
//   of the rock, among the faces turned the decoration's way (`landOnRock`);
// - after a regenerate, each decoration's point (and each stroke of a painted
//   one) is carried to the nearest point of the new rock, by the rule
//   src/formation/decorationCarry.ts gives the editor and the headless build
//   alike; one with no rock within MOVE_LIMIT is flagged `lost` and left
//   where it was.
//
// Until 2026-11-30 a decoration was tied to its formation's GUIDE: the click
// was taken to the guide's nearest point and carried back onto the rock along
// the guide's normal, which on a collision guide (an outline pushed through
// the rock's depth) landed a fifth of the clicks on another face than the one
// clicked, tilted past 30 degrees and some upside down.
//
// Frames: everything here is in the formation's frame as the 3D view draws it
// (x right, y up, z toward the camera, metres); the editor's world is the
// level's (y down) with the formation item's placement in it.

import * as THREE from "three";
import type { TriangleTree } from "../foliage/surface";
import { Vec2 } from "../engine/vec2";
import { nearestOnRock, rockTree } from "../formation/decorationCarry";
import type { DecorationAnchor } from "../level/levelFormat";
import { frameOf, type Frame3D } from "../level/nodes";
import { formationFile, loadFormationFile, decodedFormationFile } from "../render3d/formations";
import { rockMeshOf } from "../render3d/growth";
import type { EdItem } from "./model";
import { itemMatrix } from "./space3d";

type V3 = [number, number, number];

// The formation item's frame in the 3D world (three's): its body's 3D frame
// when the body is 3D (space3d.ts).
export function formationMatrix(f: EdItem): THREE.Matrix4 {
  return itemMatrix(f);
}

// ...and as the level's frame (its axes, y down), as `lookNodes` gives a
// formation node's: what a decoration's request carries of where its rock
// stands (`decorationFrame`).
export function formationWorld(f: EdItem): Frame3D {
  return frameOf({ x: f.pos.x, y: f.pos.y, rot: f.rot, z: f.z, tilt: [f.tilt[0], f.tilt[1]] });
}

// A world point and normal (three's) into the formation's frame.
export function toFormation(f: EdItem, point: THREE.Vector3, normal: THREE.Vector3): { p: THREE.Vector3; n: THREE.Vector3 } {
  const inv = formationMatrix(f).invert();
  return { p: point.clone().applyMatrix4(inv), n: normal.clone().transformDirection(inv) };
}

// Where a decoration's mark goes on the plane (the level's world, y down).
export function markPos(f: EdItem, a: DecorationAnchor): Vec2 {
  const w = new THREE.Vector3(...a.p).applyMatrix4(formationMatrix(f));
  return new Vec2(w.x, -w.y);
}

// The rock a formation draws now, decoded (the editor's own copy of what the
// scene mounts), or null until it has landed.
export function rockOf(f: EdItem, landed: () => void): THREE.Object3D | null {
  const data = f.formation;
  const which = data ? formationFile({ ...data }) : null;
  if (!which) return null;
  const ready = decodedFormationFile(which);
  if (ready === undefined) {
    void loadFormationFile(which).then(() => landed());
    return null;
  }
  if (ready) ready.updateMatrixWorld(true);
  return ready;
}

// A decoded rock's triangles for the nearest-point question (`rockTree`), in
// the formation's frame, built once per decoded rock.
const trees = new WeakMap<THREE.Object3D, TriangleTree>();
export function rockSurface(rock: THREE.Object3D): TriangleTree {
  let t = trees.get(rock);
  if (!t) trees.set(rock, (t = rockTree(rockMeshOf(rock))));
  return t;
}

// `a` landed on the rock: the nearest point of it, on a face turned the way
// `a.n` is, with that face's normal; `a` itself when the rock has no such
// face.
export function landOnRock(rock: THREE.Object3D, a: DecorationAnchor): DecorationAnchor {
  return nearestOnRock(rockSurface(rock), a) ?? a;
}

export function v3(v: THREE.Vector3): V3 {
  return [v.x, v.y, v.z];
}
