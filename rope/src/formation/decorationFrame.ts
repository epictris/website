// Where a decoration stands on its rock, as matrices in the formation's own
// frame (docs/formations.md, "Decorations"). Pure three.js math, no loading,
// so the renderer (`render3d/treeLook.ts`), the editor and the light bake's
// manifest (`formation/lightBake.ts`, which runs under bun) place a
// decoration by the one rule.

import * as THREE from "three";
import type { DecorationAnchor, DecorationObjectData } from "../level/levelFormat";
import { decorationMushroom, type MushroomParameters } from "../level/mushroom";
import { isPainted, isProcedural } from "./decoration";

// A frame at an anchor: its point, its normal as z, x level where it can be.
// Any consistent choice serves: only the change from one anchor's frame to
// another's is ever drawn.
export function anchorFrame(a: DecorationAnchor): THREE.Matrix4 {
  const z = new THREE.Vector3(...a.n).normalize();
  const ref = Math.abs(z.y) > 0.99 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const x = new THREE.Vector3().crossVectors(ref, z).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(...a.p);
}

// The frame a placed decoration's own turn is about, in its formation's: its
// anchor's (`anchorFrame`, the rock's normal as z) for one that grows out of
// the rock. A procedural one (a bouncy-look mushroom) stands UPRIGHT where it
// lands: a mushroom grows against gravity, not out of the face it is on, so
// its frame is the formation's own axes at the point (y up, as the rock
// stands); along the normal, one on a face toward the camera pointed its stem
// at the camera.
export function standFrame(d: Pick<DecorationObjectData, "kind" | "anchor" | "onRock">): THREE.Matrix4 {
  const a = d.onRock ?? d.anchor;
  return isProcedural(d.kind) ? new THREE.Matrix4().makeTranslation(...a.p) : anchorFrame(a);
}

// A placed decoration's frame in its formation's: where it stands
// (`standFrame`), turned and sized by its own `turn` and `scale`.
export function placedFrame(d: Pick<DecorationObjectData, "kind" | "anchor" | "onRock" | "turn" | "scale">): THREE.Matrix4 {
  const own = new THREE.Matrix4().compose(
    new THREE.Vector3(),
    d.turn ? new THREE.Quaternion(...d.turn).normalize() : new THREE.Quaternion(),
    d.scale ? new THREE.Vector3(...d.scale) : new THREE.Vector3(1, 1, 1),
  );
  return standFrame(d).multiply(own);
}

// Where a decoration's grown mesh is drawn, in its formation's frame: a placed
// one carried from where it was grown (unturned, full size) to where it
// stands now, turned and sized; a painted one, grown on the rock where it is,
// left alone. A procedural one (a bouncy-look mushroom) has no growth: the
// mesh the game builds is stood on its placed frame (`standingMushroom`).
export function decorationDelta(d: Pick<DecorationObjectData, "kind" | "built" | "anchor" | "onRock" | "turn" | "scale" | "settings">): THREE.Matrix4 {
  if (isProcedural(d.kind)) return placedFrame(d).multiply(standingMushroom(decorationMushroom(d.settings)));
  if (!d.built || isPainted(d.kind)) return new THREE.Matrix4();
  return placedFrame(d).multiply(anchorFrame(d.built.at).invert());
}

// A bouncy mushroom's mesh (`proceduralMushroom`: y up, the cap's underside at
// 0, the stem's foot at -stemHeight) stood in its frame: the foot on the
// frame's origin, the stem up its y.
export function standingMushroom(p: MushroomParameters): THREE.Matrix4 {
  return new THREE.Matrix4().makeTranslation(0, p.stemHeight, 0);
}
