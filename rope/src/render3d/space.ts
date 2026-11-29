// The one conversion between the simulation's plane and the three.js scene, and
// the one derivation of the 3D camera from the 2D one.
//
// Physics is x right, y DOWN, rotation clockwise-positive, all in metres. Three
// is right-handed with y UP. Every placement in `render3d/` therefore goes
// through the helpers here rather than negating a y by hand at the call site:
// the negation appears in exactly one place, so a visual that is upside down or
// spinning the wrong way is a bug in this file and nowhere else.
//
//   three.position.x =  body.x
//   three.position.y = -body.y
//   three.position.z =  z            // 0 is the gameplay plane, +z toward the camera
//   three.rotation.z = -body.rot
//
// The camera is the other half. The existing `Camera` (metres + zoom) and
// `CameraController` (regions, blending, locks, viewportScale) stay the
// authority on where the view is and how much world is in it; the perspective
// camera is DERIVED from them every frame, with zoom becoming dolly distance.
// That is what keeps camera regions, blends and `viewportScale` working
// untouched, and it is what makes off-plane props parallax as the view zooms.
//
// Nothing in the 3D scene may depend on `PIXELS_PER_METER` except through this
// file: a `<px> * PX` length is a fixed on-screen size, which only means
// something under the 2D renderer's uniform transform (see "Traps" in
// docs/3d-rendering-plan.md). Those live on the 2D overlay canvas.

import * as THREE from "three";
import { Vec2 } from "../engine/vec2";
import { PIXELS_PER_METER } from "../engine/units";
import { VIEW_HEIGHT, VIEW_WIDTH } from "../render/viewport";
import type { Camera } from "../render/camera";
import type { LevelCameraData } from "../level/levelFormat";

// Half the height, in device pixels, of the target being drawn into: what every
// point sprite sized in METRES (the water's spray, a beam's dust) needs to
// turn its size into `gl_PointSize`. One uniform object,
// shared by reference with all of their materials, so a pass into a target of
// another size - the ball's reflection probe draws the scene into 128 px cube
// faces - sets it once for everybody and puts it back, instead of drawing every
// mote eight times its size. `Scene3D.render` writes the viewport's.
export const POINT_VIEW_HALF_HEIGHT = { value: 540 };

// How far behind the gameplay plane what the player passes through sits:
// hook-only scenery (`BodyVisual.depth`) and vines (`VineLayer`). Far enough to
// read as background, near enough to still read as part of the level it
// decorates. In 3D this setback is the WHOLE cue - the 2D grate lattice is
// drawn only in 2D mode (see `render/renderer.ts`), so nothing else says the
// player passes through it. One depth for both, so a vine hung from a root
// grows out of it rather than in front of it, and the ball's cuff is drawn at
// it when it bites either (`ChainLayer.sync`).
export const ANCHOR_Z = -0.25;

// Vertical field of view, degrees. Deliberately narrow: at ~34 deg the gameplay
// plane reads almost orthographic - a wall at the top of the frame is barely
// foreshortened, so the collision outline the level was authored against is
// still what the player sees - while props at other depths parallax enough to
// give the scene its space. Widening this is the single knob that turns the look
// from "2.5D diorama" into "first-person-ish", so it is a constant rather than
// something a level authors.
export const FOV_Y_DEG = 34;

// A level may swap that lens and move the camera along z (`LevelCameraData`),
// and this is the whole of what it can say, resolved. `FOV_Y_DEG` and 0 are the
// camera every level had before it could.
export interface SceneLens {
  fovYDeg: number;
  // Metres the camera stands along z from where the zoom puts it, positive
  // toward the viewer - which is the same thing as the depth that is framed
  // exactly as the 2D view frames the gameplay plane.
  zOffset: number;
}
export const DEFAULT_LENS: SceneLens = { fovYDeg: FOV_Y_DEG, zOffset: 0 };

// A 35 mm-equivalent lens: a full-frame sensor is 24 mm tall, so the vertical
// field of view is 2 atan(12 / f).
const SENSOR_HALF_HEIGHT_MM = 12;
export function fovFromFocalLength(mm: number): number {
  return (2 * Math.atan(SENSOR_HALF_HEIGHT_MM / mm) * 180) / Math.PI;
}
export function focalLengthFromFov(fovYDeg: number): number {
  return SENSOR_HALF_HEIGHT_MM / Math.tan((fovYDeg * Math.PI) / 360);
}

// What a level's camera block asks for. A focal length that is not a positive
// number has no field of view, so it is the default lens rather than a NaN camera.
export function lensOf(data: LevelCameraData | undefined): SceneLens {
  const mm = data?.focalLength;
  return {
    fovYDeg: mm !== undefined && mm > 0 ? fovFromFocalLength(mm) : FOV_Y_DEG,
    zOffset: data?.zOffset ?? 0,
  };
}

// How far past the camera the scene is drawn, in metres. A floor rather than a
// constant: a long lens stands the camera far back to frame the same view, and
// a fixed far plane would clip the gameplay plane itself once it did.
export const CAMERA_FAR = 400;

// How far back an orthographic camera stands at the least, in metres (see
// `applyPose`): the most geometry it can show in front of its target. Half
// the far floor, so as much again is drawn behind the target; the editor's
// farthest view (`MAX_VIEW_DISTANCE`) is the same 200 m.
export const ORTHO_STANDOFF = CAMERA_FAR / 2;

// The frame is a fixed 16:9 (see render/viewport.ts), so the 3D camera's aspect
// is a constant for the same reason the 2D camera's viewport is.
export const VIEW_ASPECT = VIEW_WIDTH / VIEW_HEIGHT;

// A sim y coordinate as a three.js one. Named rather than inlined so a call site
// reads as a conversion instead of as an arithmetic accident.
export function threeY(y: number): number {
  return -y;
}

// A sim rotation (clockwise-positive about a y-down axis) as a three.js rotation
// about +z. The negation is the same one `threeY` applies, one derivative up.
export function threeRotation(rot: number): number {
  return -rot;
}

// Place `obj` at a world point on the gameplay plane, or `z` metres off it
// (+z toward the camera).
//
// Takes the object rather than returning a vector because a per-frame sync must
// not allocate: this writes into the object's own vector in place.
export function placeAt(obj: THREE.Object3D, p: Vec2, z = 0): void {
  obj.position.set(p.x, threeY(p.y), z);
}

// Turn `obj` to a sim rotation. Only the z rotation is ever written by the
// transform sync - a body's pose in this game IS one angle in the plane - so an
// authored prop's own rotX/rotY live on a child object rather than being folded
// in here and then overwritten every frame.
export function orientTo(obj: THREE.Object3D, rot: number): void {
  obj.rotation.z = threeRotation(rot);
}

// A 3D BODY's frame (`LevelBodyData.space`): its depth toward the camera, and
// its tilt about three's x then y applied before its turn in the plane (Euler
// order ZYX: R = Rz(rot) Ry(tilt y) Rx(tilt x)), on top of its place in the
// plane. The one statement of it, for the game's body and the editor's guides.
export function placeBody3d(obj: THREE.Object3D, body: { x: number; y: number; rot: number; z?: number; tilt?: [number, number] }): void {
  obj.position.set(body.x, threeY(body.y), body.z ?? 0);
  obj.rotation.set(body.tilt?.[0] ?? 0, body.tilt?.[1] ?? 0, threeRotation(body.rot), "ZYX");
}

// ...and that frame as a matrix.
export function body3dMatrix(body: { x: number; y: number; rot: number; z?: number; tilt?: [number, number] }): THREE.Matrix4 {
  const o = new THREE.Object3D();
  placeBody3d(o, body);
  o.updateMatrix();
  return o.matrix.clone();
}

// How much world is on screen vertically, in metres. This is the 2D renderer's
// transform read backwards: it draws a metre as `zoom * PIXELS_PER_METER` pixels
// into a viewport `camera.viewportHeight` tall.
//
// It reads the camera's OWN viewport rather than the fixed frame, because the
// editor is a second host with a free camera and a window-shaped canvas. For the
// game the two are the same thing - `main.ts` sets the camera's viewport to the
// fixed 1920x1080 frame precisely so that every player sees the same slice of
// the world - so nothing about the game path changes.
export function visibleHeightMetres(camera: Camera): number {
  return camera.viewportHeight / (camera.zoom * PIXELS_PER_METER);
}

// Where the perspective camera has to sit for the gameplay plane (z = 0) to be
// framed exactly as the 2D renderer frames it at this zoom.
//
// This is the whole correspondence: the plane is a fixed distance from the
// camera, so its on-screen scale is `dist * tan(fov/2)` of world per half-frame,
// and setting `dist` from the zoom makes that identical to the 2D transform.
// Zooming out dollies back rather than widening the lens, which is what makes
// parallax scale with zoom the way a real camera's does.
export function cameraDistance(camera: Camera, fovYDeg = FOV_Y_DEG): number {
  const fovY = (fovYDeg * Math.PI) / 180;
  return visibleHeightMetres(camera) / 2 / Math.tan(fovY / 2);
}

// A turn of the view about the point the camera is looking at, in radians. It is
// EDITOR-ONLY furniture and the game never sets it: the whole correspondence
// below (and every overlay drawn on top of it) holds because the gameplay plane
// is parallel to the image plane, so a level is played from the one view it was
// authored against.
//
// What it is for is judging the scene - how deep a prop reads, whether a light
// pool falls where it looks like it does on the plane - which is a question the
// head-on view cannot answer at all. Its cost is that the 2D overlay no longer
// lines up with what is drawn, so the editor stops drawing the overlay while the
// view is turned rather than drawing outlines in the wrong place (see the reset
// button in `editor.ts`).
export interface CameraOrbit {
  yaw: number;
  pitch: number;
}
export const NO_ORBIT: CameraOrbit = { yaw: 0, pitch: 0 };
// Short of the poles, where the up vector degenerates and the view rolls.
export const MAX_ORBIT_PITCH = (80 * Math.PI) / 180;
// THE EDITOR'S VIEW POSE goes all the way to the poles: the view cube's Top
// and Bottom look straight down and up (editor/viewCube.ts). Past
// `MAX_ORBIT_PITCH` `applyPose` takes the camera's up from the pose's own
// basis (level, no roll, continuous through the pole) rather than world +y,
// which degenerates there.
export const MAX_VIEW_PITCH = Math.PI / 2;
export function isHeadOn(orbit: CameraOrbit): boolean {
  return orbit.yaw === 0 && orbit.pitch === 0;
}

// Which lens the scene is drawn through. It is EDITOR-ONLY furniture like the
// orbit, and for the same kind of reason: the game is played through the one
// perspective camera the levels are authored and framed against, and the
// orthographic one is an authoring instrument.
//
// What it is for is ALIGNING GEOMETRY. A perspective camera foreshortens
// everything off the gameplay plane, so a prop 2 m behind the plane is drawn
// slightly smaller and offset toward the frame's centre - which means two things
// that are exactly in line in the level do not look it, and two that look it are
// not. Orthographic removes the divide entirely: a metre is the same number of
// pixels at every depth, so what is drawn IS the plan, and the 2D overlay lands
// on off-plane geometry as exactly as it lands on the plane.
//
// Head-on, the two agree about the gameplay plane itself to the pixel (`cli
// render3d` asserts it), because both are driven from the same visible height -
// which is what lets the overlay, the handles and the picking carry on unchanged
// through the toggle.
export type ViewProjection = "perspective" | "orthographic";
export type ViewCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;

// WHERE THE 3D CAMERA IS, stated on its own rather than as "wherever the 2D
// camera puts it". Everything `syncCamera` derives from the 2D camera, the lens
// and the orbit comes down to these five numbers, and a pose is what a host
// holds when it wants a camera the 2D one cannot describe - the editor's
// Visuals workspace, whose target may leave the gameplay plane (see
// docs/render3d.md, "Free view pose").
//
// In THREE's frame (y up, +z toward the viewer), metres and radians.
//
// The size of the view is `halfHeight`, the world metres from the centre of the
// frame to its top edge AT THE TARGET'S DEPTH, and not the camera's distance.
// It is the quantity both lenses are sized by - the orthographic frustum is it
// outright, and the perspective camera stands `halfHeight / tan(fov/2)` back -
// so one number drives both to the bit, as the 2D camera's visible height does
// today. It is also what a lens change should keep: a new focal length reframes
// nothing and moves the camera, the rule a level's lens already follows.
// `poseDistance` is the distance when a caller wants it.
export interface ViewPose {
  readonly target: { readonly x: number; readonly y: number; readonly z: number };
  // Radians: yaw about +y (positive swings the camera out toward +x), pitch
  // about the camera's right (positive raises it). Both zero is head-on. The
  // pitch is in (-pi, pi]: past +-pi/2 the view has gone on over a pole and
  // is upside down, which only the editor's SpaceMouse does.
  readonly yaw: number;
  readonly pitch: number;
  // Metres, at the target's depth (see above). Positive.
  readonly halfHeight: number;
  // Degrees, vertical, as `SceneLens.fovYDeg`.
  readonly fovYDeg: number;
}

// Metres from the camera to its target. Written as `cameraDistance` writes it,
// operation for operation, so a pose taken from the 2D camera stands the camera
// exactly where `syncCamera` always has.
export function poseDistance(pose: ViewPose): number {
  const fovY = (pose.fovYDeg * Math.PI) / 180;
  return pose.halfHeight / Math.tan(fovY / 2);
}

// The pose the 2D camera, the level's lens and the editor's orbit describe:
// the target at the frame's centre on the plane the lens frames (`zOffset`),
// the view the size the zoom asks for. The orbit is carried as it is, unclamped,
// so a pose from a turned view turns exactly as the turned view does.
export function poseFromCamera(
  camera: Camera,
  lens: SceneLens = DEFAULT_LENS,
  orbit: CameraOrbit = NO_ORBIT,
): ViewPose {
  return {
    target: { x: camera.position.x, y: threeY(camera.position.y), z: lens.zOffset },
    yaw: orbit.yaw,
    // A `CameraOrbit` stops short of the poles, as it always has; only the
    // editor's own pose goes on to them (`MAX_VIEW_PITCH`).
    pitch: Math.max(-MAX_ORBIT_PITCH, Math.min(MAX_ORBIT_PITCH, orbit.pitch)),
    halfHeight: visibleHeightMetres(camera) / 2,
    fovYDeg: lens.fovYDeg,
  };
}

// Drive `threeCam` from the 2D camera. Called every rendered frame, before
// drawing; the 2D camera has already been updated by the CameraController, so
// the two are the same view by construction rather than by being kept in step.
//
// The lens's `zOffset` moves the whole placement along z: the camera stands that
// much nearer or further, looks at (and orbits about) the point that much off
// the plane, and so frames the plane at `z = zOffset` exactly as the 2D view
// frames the gameplay plane. At 0 it is the arithmetic it has always been.
//
// It is `poseFromCamera` then `applyPose`, and the split must change nothing:
// `cli render3d` holds the composition to the bit against the arithmetic this
// function used to do inline.
export function syncCamera(
  threeCam: ViewCamera,
  camera: Camera,
  lens: SceneLens = DEFAULT_LENS,
  orbit: CameraOrbit = NO_ORBIT,
): void {
  applyPose(threeCam, poseFromCamera(camera, lens, orbit), camera.viewportWidth / camera.viewportHeight);
}

// Place `threeCam` at a pose. `aspect` is width over height of the viewport it
// draws into, which a pose does not carry: it belongs to the canvas.
//
// The camera's PLACEMENT is the same arithmetic for both lenses - both orbit
// about the target along the same direction - and only the projection and one
// distance differ: an orthographic camera stands at least `ORTHO_STANDOFF`
// back. Its picture does not depend on how far back it stands, but its near
// plane does: at the perspective distance, which a close zoom brings to
// `halfHeight / tan(fov/2)` (0.2 m at the editor's nearest), the near plane
// sliced off every rock between the eye and the target (2026-11-27). Standing
// it back puts all of that inside the frustum, and three's ortho raycast,
// which starts at the eye, then picks it too - a negative near would draw it
// and leave it unclickable. Blender's ortho viewport makes the same choice,
// clipping about the view rather than from the eye.
export function applyPose(threeCam: ViewCamera, pose: ViewPose, aspect: number): void {
  const x = pose.target.x;
  const y = pose.target.y;
  const z = pose.target.z;
  const lensDist = poseDistance(pose);
  const dist = threeCam instanceof THREE.OrthographicCamera ? Math.max(lensDist, ORTHO_STANDOFF) : lensDist;
  // Only ever pushed OUT, so every camera that fitted inside the old constant
  // is drawn with exactly the depth range it always was. The orthographic
  // standoff is added on, so that camera reaches exactly as far behind its
  // target as it did from the lens's distance (a perspective camera adds 0).
  threeCam.far = Math.max(CAMERA_FAR, lensDist + z + CAMERA_FAR / 2) + (dist - lensDist);
  if (threeCam instanceof THREE.OrthographicCamera) {
    // The frustum IS the 2D renderer's transform, read off the same visible
    // height the dolly distance comes from: no divide, so this holds at every
    // depth rather than only on the plane.
    const halfH = pose.halfHeight;
    const halfW = halfH * aspect;
    threeCam.left = -halfW;
    threeCam.right = halfW;
    threeCam.top = halfH;
    threeCam.bottom = -halfH;
  } else {
    threeCam.fov = pose.fovYDeg;
    threeCam.aspect = aspect;
  }
  // The head-on view is written out rather than reached through the orbit path
  // at zero, so the game's camera is the same arithmetic it has always been: a
  // `lookAt` that ought to produce the identity rotation is not a thing to take
  // on trust when every overlay in the project is aligned against it.
  if (isHeadOn(pose)) {
    threeCam.position.set(x, y, z + dist);
    // Looking straight down -z keeps the gameplay plane parallel to the image
    // plane, which is what makes the alignment with the 2D overlay exact rather
    // than exact-at-the-centre. `lookAt` would give the same rotation, but this
    // states it: the camera never tilts, whatever the level does with the view.
    threeCam.rotation.set(0, 0, 0);
    threeCam.updateProjectionMatrix();
    return;
  }
  // Orbited: the camera swings around the point it was looking at, at exactly
  // the dolly distance the zoom asks for, so turning the view neither zooms it
  // nor slides what it is centred on.
  // Any pitch: past +-90 degrees the view has gone on over the top and is
  // upside down (the editor's SpaceMouse takes it there), and the up below
  // turns over with it.
  const pitch = pose.pitch;
  const cp = Math.cos(pitch);
  threeCam.position.set(
    x + dist * Math.sin(pose.yaw) * cp,
    y + dist * Math.sin(pitch),
    z + dist * Math.cos(pose.yaw) * cp,
  );
  // World up, as ever, short of the poles; beyond, the pose's own up
  // (`poseBasis`'s: -sin(p)·(sin yaw, 0, cos yaw) + cos(p)·y), which is the
  // same direction there, the only one defined at the pole itself, and past
  // it the one pointing down that turns the view over.
  if (Math.abs(pitch) <= MAX_ORBIT_PITCH) threeCam.up.set(0, 1, 0);
  else {
    const sp = Math.sin(pitch);
    threeCam.up.set(-sp * Math.sin(pose.yaw), cp, -sp * Math.cos(pose.yaw));
  }
  threeCam.lookAt(x, y, z);
  threeCam.updateProjectionMatrix();
}

// The reusables the un-projection below writes through, so a pick that runs on
// every pointer move allocates nothing.
const _ray = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const _hit = new THREE.Vector3();

// `projectToView` backwards, and through the SCENE's camera rather than the 2D
// one: where the pointer ray meets the gameplay plane, in sim world metres.
//
// It is what lets a turned view be clicked in at all. Head on the two are the
// same answer, so the 2D un-projection stays what every head-on pick uses; the
// moment the camera is orbited, the plane is no longer parallel to the image
// plane and a screen position maps to a world point only through the ray that
// drew it. `x`/`y` are normalised device coordinates, as `Scene3D.pick` takes
// them, so a click resolves the plane and the models it is drawn against through
// one camera and one convention.
//
// Null where the ray never reaches the plane - behind the camera, or parallel to
// it. Neither is reachable while the orbit's pitch is clamped short of the poles
// (see `MAX_ORBIT_PITCH`), but a caller that gets one has no answer to give
// rather than a wrong one. Under the Visuals workspace's free pose the pitch is
// clamped the same way, but the camera may stand BEHIND a plane it is asked
// about (the target moved past it), and that is the case this answers null for.
//
// `z` asks about the plane that far off the gameplay plane instead (metres,
// +z toward the viewer): an object drawn at a depth of its own - a primitive
// pushed back by its `off z` - is edited on the plane it is drawn in.
export function unprojectToPlane(cam: ViewCamera, x: number, y: number, z = 0): Vec2 | null {
  _ndc.set(x, y);
  _ray.setFromCamera(_ndc, cam);
  // Not `-z`, which is -0 at the default and would be a different float from
  // the constant every existing caller was answered against.
  _plane.constant = z === 0 ? 0 : -z;
  if (!_ray.ray.intersectPlane(_plane, _hit)) return null;
  return new Vec2(_hit.x, threeY(_hit.y));
}

// Where a world point on the gameplay plane lands in VIEW pixels under the
// derived camera - which is, by the correspondence above, exactly where the 2D
// renderer draws it. It exists to be ASSERTED against that renderer rather than
// to be drawn with: the whole 3D scene stands on the two agreeing, so the claim
// is checked (`cli render3d`) instead of being believed.
export function projectToView(camera: Camera, world: Vec2): { x: number; y: number } {
  const scale = camera.zoom * PIXELS_PER_METER;
  return {
    x: (world.x - camera.position.x) * scale + camera.viewportWidth / 2,
    y: (world.y - camera.position.y) * scale + camera.viewportHeight / 2,
  };
}
