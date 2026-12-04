// 3D rendering cases: the claims the whole `render3d/` scene stands on, checked
// directly rather than through a picture.
//
// The load-bearing one is the CAMERA CORRESPONDENCE. The 3D scene and the 2D
// overlay are two canvases stacked on one frame, and everything that makes the
// overlay useful - a collision outline landing on the geometry it describes, the
// aim reticle sitting where the player is aiming, the editor's handles gripping
// the shape under them - is the two agreeing about where a world point lands in
// view pixels. Agreement by eye at one zoom is not agreement: the perspective
// camera derives its distance from `camera.zoom`, so a wrong constant is a
// misalignment that grows with how far the point is from the centre of the frame
// and closes again as the view zooms, which is exactly the shape of a bug that
// reads as "it looks fine" in a screenshot.
//
// The rest are geometry: an extruded outline has to come out facing the camera
// and the right way up, and the winding it takes is a y-negation away from the
// physics one (see extrude.ts), which is a sign error nothing downstream would
// report as anything but a dark, inside-out prop.

import * as THREE from "three";
import { Vec2 } from "../engine/vec2";
import { lightBakeCases } from "./lightBakeCases";
import { findNode, formationDataOf, lookNodes, poseOfFrame, scaleLevelTree, setPrefab, TREE_FORMAT, type LevelNode, type LevelTree, type LightNode, type ModelNode } from "../level/nodes";
import { VIEW_HEIGHT, VIEW_WIDTH } from "../render/viewport";
import { BALL_ZOOM, worldToScreen, type Camera } from "../render/camera";
import { beginWorld, ProjectedContext, ViewProjector } from "../editor/projectedCanvas";
import { buildCameraRules, restingCameraZoom } from "../render/cameraController";
import { GAME_FOG_CAMERA, setGameFogCamera } from "../render3d/editorFog";
import { fogRegionCases } from "./fogRegionCases";
import { sunShadowCases } from "./sunShadowCases";
import { emitterReflectionCases } from "./emitterReflectionCases";
import {
  applyPose,
  CAMERA_FAR,
  cameraDistance,
  DEFAULT_LENS,
  focalLengthFromFov,
  FOV_Y_DEG,
  isHeadOn,
  lensOf,
  MAX_ORBIT_PITCH,
  MAX_VIEW_PITCH,
  NO_ORBIT,
  ORTHO_STANDOFF,
  poseDistance,
  poseFromCamera,
  type CameraOrbit,
  type SceneLens,
  type ViewCamera,
  type ViewPose,
  projectToView,
  syncCamera,
  threeY,
  unprojectToPlane,
  visibleHeightMetres,
} from "../render3d/space";
import { ALIGN_AWAY_DISTANCE, alignToPlane, dolly, frame, headOn, orbit, pan } from "../editor/visuals/viewControls";
import { MIN_VIEW_DISTANCE, poseBasis, poseEye } from "../editor/visuals/viewPose";
import { Guides, type GuideView } from "../editor/visuals/guides";
import { guideTag, isGuideTag, SPAWN_GUIDE_ID, type GuideTag } from "../editor/visuals/tags";
import {
  draftSignature,
  handleUnder,
  itemsBox,
  itemsUnder,
  ORBIT_RADIANS_PER_PX,
  VisualsWorkspace,
  type WorkspaceScene,
} from "../editor/visuals/workspace";
import { surfacePlacement } from "../editor/visuals/surfaceDrop";
import { ED_LAYERS, type EdLayer } from "../editor/model";
import { cylinderSolid, extrudeOutline } from "../render3d/extrude";
import {
  DEFAULT_TEXTURE,
  isSolidSurface,
  SOLID_SURFACE,
  surfaceKey,
  surfaceName,
  surfaceTile,
  tileMetres,
  wakeEmission,
  textureMaps,
  TEXTURE_ASSETS,
  TEXTURE_SETS,
} from "../render3d/assets";
import {
  DEFAULT_LIGHT_COLOR,
  DEFAULT_LIGHT_INTENSITY,
  LIGHT_BUDGET,
  LIGHT_SHADOW_NEAR,
  LIGHT_SHADOW_RADIUS,
  LightRig,
} from "../render3d/lights";
import {
  scaleLevelData,
  scaleObject,
  isLightObject,
  type LevelData,
  isCollisionObject,
  isAnchorObject,
  normalizeLevelData,
  spawnAtCheckpoint,
  type LightObjectData,
  type LevelBodyData,
  type ModelObjectData,
  type SceneObjectData,
  type RawLevelData,
  type CollisionObjectData,
  DEFAULT_SHELTER_FRONT,
  SHELTER_THICKNESS,
  LEVEL_FORMAT,
  loadLevelTree,
  scaleNormalized,
  type LevelSource,
} from "../level/levelFormat";
import { TreeLook } from "../render3d/treeLook";
import { BodyVisual, pickTagOf } from "../render3d/bodyVisuals";
import {
  assignPool,
  DEFAULT_WAKE_FALL,
  DEFAULT_WAKE_RISE,
  GLOW_POOL,
  GlowState,
  MAX_GLOW_STEP,
  WAKE_HYSTERESIS,
  wakeParams,
} from "../render3d/glow";
import {
  beltNearest,
  beltOutline,
  beltPointAt,
  beltTangentAt,
  buildBeltLoop,
} from "../lib/belt";
import {
  BELT_TREAD_PITCH,
  beltFrameAt,
  beltRenderTime,
  beltTextureTile,
  beltTreadDepth,
  beltTreadPhase,
  beltTreadPitch,
} from "../render/beltTread";
import { BeltRing, beltRingStations } from "../render3d/beltTread";
import { outlineOfData } from "../render/shapePath";
import { loopContainsPoint } from "../lib/polygon";
import ballLevelJson from "../../levels/ball.json";
const BALL_LEVEL = ballLevelJson as unknown;
import { World } from "../engine/world";
import { buildLevelBodies, localPlacement, worldPlacement } from "../level/buildBodies";
import {
  modelFromDisk,
  modelToDisk,
  removeItems,
  modelToFlatDisk,
  toLevelData,
  setPolyVerts,
  setBelt,
  beltShapeData,
  beltLap,
  beltInsertWheel,
  beltRemoveWheel,
  bodyCentroid,
  itemBounds,
  bodyMembers,
  bodyFrameOf,
  originToCentroid,
  selectionCentre,
  captureGroupPose,
  placeGroup,
  type EdItem,
  type EdModel,
  modelFromTree,
  glowBody,
  GLOW_COLOR,
  GLOW_CUBE,
  GLOW_EMISSIVE,
  GLOW_INTENSITY,
  GLOW_RANGE,
  GLOW_WAKE,
  GLOW_WAKE_DELAY,
  GLOW_WAKE_FALL,
  GLOW_WAKE_RISE,
} from "../editor/model";
import { lightPlaneReach } from "../editor/render";
import { itemMatrix } from "../editor/space3d";
import { isDecorationCopy, readClipboard, writeClipboard } from "../editor/clipboard";
import {
  EQUIRECT_SIZE,
  equirectPixels,
  FOG_REFERENCE_DISTANCE,
  fogDensity,
  skyInputs,
} from "../render3d/environment";
import { ShelterWalls, shelterShadowOffset } from "../render3d/shelterCover";
import {
  AVATAR_FOG,
  AVATAR_PROGRAM_KEY,
  AVATAR_WRAP,
  avatarLightsBeginChunk,
  wearAvatar,
} from "../render3d/avatarSurface";
import { glassCoatShown, hollowGlassMaterial, pieceGlassMaterial, solidGlassMaterial } from "../render3d/glassMaterial";
import { FrameCopy } from "../render3d/frameCopy";
import { bodyTriangles, solidMesh } from "../render3d/shardCollision";
import { buildFractureSet } from "../render/glassFracture";
import { beamFarRadius, beamRadiusAt, BEAM_SOURCE_RADIUS, seedDust } from "../render3d/beam";
import { IRON_SURFACE } from "../render3d/assets";
import { HDRI_ASSETS, hdriNames } from "../render3d/assets";
import { PIXELS_PER_METER, PX } from "../engine/units";
import { levelStoredFiles } from "../render3d/levelAssets";
import { seedDecodedFile } from "../render3d/exportFiles";
import { modelFile } from "../render3d/models";
import { RE_DIRECT, skipUnreachedLights } from "../render3d/lightReach";
import {
  INVARIANT_POSITION,
  invariantPositionChunk,
  isDepthStandIn,
  joinDepthPrepass,
  PREPASS_ORDER,
  prepassRefusal,
  PREPASS_LAYER,
} from "../render3d/depthPrepass";
import { formationSlateMaterial } from "../render3d/formationSlate";
import { stopAtLoop } from "../render3d/chainVisual";
import { CHAIN_LINK_LEN, walkChain, type ChainLink } from "../render/chainMetrics";
import { BallPlayer } from "../classes/ballPlayer";

export interface CaseResult {
  name: string;
  pass: boolean;
  detail: string;
}

function camera(x: number, y: number, zoom: number): Camera {
  return {
    position: new Vec2(x, y),
    zoom,
    viewportWidth: VIEW_WIDTH,
    viewportHeight: VIEW_HEIGHT,
  };
}

// Where three.js actually puts a gameplay-plane point on screen, in view pixels:
// the projection the GPU will do, run on the CPU. Nothing here is a
// reimplementation of the correspondence - it is the camera `syncCamera` built,
// asked where a point lands.
function projectThroughThree(cam: Camera, world: Vec2): { x: number; y: number } {
  const threeCam = new THREE.PerspectiveCamera(FOV_Y_DEG, VIEW_WIDTH / VIEW_HEIGHT, 0.1, 1000);
  syncCamera(threeCam, cam);
  threeCam.updateMatrixWorld(true);
  const ndc = new THREE.Vector3(world.x, -world.y, 0).project(threeCam);
  return {
    x: ((ndc.x + 1) / 2) * VIEW_WIDTH,
    y: ((1 - ndc.y) / 2) * VIEW_HEIGHT,
  };
}

// Sub-hundredth of a view pixel. The two projections are the same arithmetic
// reached two ways (a scale, and a perspective divide at a distance chosen to
// produce it), so what is left is float noise on a 1920-wide frame.
const PIXEL_TOL = 0.01;

// Geometry attributes are float32, so a "these are the same number" test on one
// is held to float32 precision at the magnitudes a level uses, not float64.
const F32 = 1e-6;

// A LEVEL'S LENS (`LevelCameraData`): its focal length and z offset.
//
// The claims are the correspondence's own, restated for a camera the level has
// moved. A focal length changes the lens and NOT the framing - the camera
// dollies so the gameplay plane stays exactly where the 2D view has it - and a
// z offset moves the framed plane itself, so the correspondence holds on the
// plane at that depth and (by the ratio of the two distances) not on z = 0.
function levelLens(): CaseResult[] {
  const cam = camera(13.5, -7.25, 2);
  const halfH = VIEW_HEIGHT / 2 / (cam.zoom * PIXELS_PER_METER);
  const halfW = VIEW_WIDTH / 2 / (cam.zoom * PIXELS_PER_METER);
  const corners = [
    new Vec2(halfW, halfH),
    new Vec2(-halfW, halfH),
    new Vec2(halfW, -halfH),
    new Vec2(-halfW, -halfH),
  ].map((d) => cam.position.add(d));
  // Worst view-pixel disagreement between the 2D transform and three's own
  // projection, for points on the plane at depth `z`.
  const worstAt = (lens: SceneLens, z: number): number => {
    const c = new THREE.PerspectiveCamera();
    syncCamera(c, cam, lens);
    c.updateMatrixWorld(true);
    let worst = 0;
    for (const p of corners) {
      const a = projectToView(cam, p);
      const ndc = new THREE.Vector3(p.x, -p.y, z).project(c);
      const b = { x: ((ndc.x + 1) / 2) * VIEW_WIDTH, y: ((1 - ndc.y) / 2) * VIEW_HEIGHT };
      worst = Math.max(worst, Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    }
    return worst;
  };

  const roundTrip = lensOf({ focalLength: focalLengthFromFov(FOV_Y_DEG) }).fovYDeg;
  const defaults =
    lensOf(undefined).fovYDeg === FOV_Y_DEG &&
    lensOf(undefined).zOffset === 0 &&
    lensOf({ focalLength: 0 }).fovYDeg === FOV_Y_DEG;

  const tele = lensOf({ focalLength: 85 });
  const teleErr = worstAt(tele, 0);
  const moved: SceneLens = { fovYDeg: FOV_Y_DEG, zOffset: 1.5 };
  const movedErr = worstAt(moved, moved.zOffset);
  const movedPlaneErr = worstAt(moved, 0);

  // A long lens stands the camera far back; the far plane has to follow or the
  // gameplay plane itself is clipped away.
  const far = new THREE.PerspectiveCamera();
  syncCamera(far, cam, lensOf({ focalLength: 2000 }));
  far.updateMatrixWorld(true);
  const planeDepth = new THREE.Vector3(cam.position.x, -cam.position.y, 0).project(far).z;

  const raw: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [],
    camera: { focalLength: 85, zOffset: 150 },
  };
  const scaled = scaleLevelData(raw, 1 / PIXELS_PER_METER).camera;
  const scaledOk = scaled?.focalLength === 85 && Math.abs((scaled.zOffset ?? 0) - 1.5) < 1e-12;
  const saved = modelToFlatDisk(modelFromDisk(raw)).camera;
  const savedOk = saved?.focalLength === 85 && Math.abs((saved.zOffset ?? 0) - 150) < 1e-9;
  const bare = modelToFlatDisk(modelFromDisk({ player: raw.player, bodies: [] }));
  const bareOk = !("camera" in bare);

  return [
    {
      name: "lens: focal length and field of view convert both ways, and absent is the old lens",
      pass: Math.abs(roundTrip - FOV_Y_DEG) < 1e-9 && defaults,
      detail: `${FOV_Y_DEG} deg -> ${focalLengthFromFov(FOV_Y_DEG).toFixed(3)} mm -> ${roundTrip} deg`,
    },
    {
      name: "lens: an 85 mm lens frames the gameplay plane exactly as the 2D view does",
      pass: teleErr < PIXEL_TOL,
      detail: `worst corner ${teleErr.toFixed(5)} px`,
    },
    {
      name: "lens: a z offset frames the plane at that depth as the 2D view, and not z = 0",
      pass: movedErr < PIXEL_TOL && movedPlaneErr > 1,
      detail: `framed plane ${movedErr.toFixed(5)} px, gameplay plane ${movedPlaneErr.toFixed(1)} px`,
    },
    {
      name: "lens: a very long lens does not clip the gameplay plane",
      pass: planeDepth > -1 && planeDepth < 1,
      detail: `plane at ndc z ${planeDepth.toFixed(4)}, far ${far.far.toFixed(1)} m`,
    },
    {
      name: "format: a level's camera block scales its offset, keeps its focal length, and survives a save",
      pass: scaledOk && savedOk && bareOk,
      detail: `scaled ${JSON.stringify(scaled)}, saved ${JSON.stringify(saved)}, bare level writes camera: ${!bareOk}`,
    },
  ];
}

function cameraCorrespondence(): CaseResult[] {
  const out: CaseResult[] = [];
  // Camera placements across the range a level actually uses: the ball level's
  // base zoom, a region zoomed out to twice the world (viewportScale 2), one
  // zoomed in, and an off-origin camera mid-blend at a zoom between two regions.
  const cams: Array<{ name: string; cam: Camera }> = [
    { name: "origin @ base zoom", cam: camera(0, 0, 2) },
    { name: "off-centre @ base zoom", cam: camera(13.5, -7.25, 2) },
    { name: "zoomed out (viewportScale 2)", cam: camera(-4, 11, 1) },
    { name: "zoomed in (viewportScale 0.5)", cam: camera(2.5, 3.5, 4) },
    { name: "mid-blend zoom", cam: camera(-31.4, 6.28, 1.7307) },
  ];
  // Points spread to the frame's corners, where a wrong camera distance shows up
  // first: the centre agrees under almost any lens.
  const probes = (cam: Camera): Vec2[] => {
    const halfH = VIEW_HEIGHT / 2 / (cam.zoom * PIXELS_PER_METER);
    const halfW = VIEW_WIDTH / 2 / (cam.zoom * PIXELS_PER_METER);
    return [
      cam.position,
      cam.position.add(new Vec2(halfW, halfH)),
      cam.position.add(new Vec2(-halfW, halfH)),
      cam.position.add(new Vec2(halfW, -halfH)),
      cam.position.add(new Vec2(-halfW, -halfH)),
      cam.position.add(new Vec2(halfW * 0.37, -halfH * 0.81)),
    ];
  };
  for (const { name, cam } of cams) {
    let worst = 0;
    let at = Vec2.ZERO;
    for (const p of probes(cam)) {
      const a = projectToView(cam, p);
      const b = projectThroughThree(cam, p);
      const err = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
      if (err > worst) {
        worst = err;
        at = p;
      }
    }
    out.push({
      name: `camera correspondence: ${name}`,
      pass: worst <= PIXEL_TOL,
      detail: `worst ${worst.toExponential(2)} px at (${at.x.toFixed(2)}, ${at.y.toFixed(2)})`,
    });
  }
  return out;
}

// A body drawn at the centre of the frame must not move when the CAMERA moves
// and the body moves with it: the correspondence has to be a translation, not a
// translation plus a perspective wobble. This is the region-blend case - the
// camera easing across the level while the avatar sits still relative to it -
// which is the one the acceptance criterion calls out.
function blendStability(): CaseResult[] {
  const offsets = [0, 0.37, 1.6, 4.2, 11.9];
  let worst = 0;
  for (const d of offsets) {
    const cam = camera(d, -d * 0.6, 2);
    const p = cam.position.add(new Vec2(3.2, -1.7));
    const a = projectToView(cam, p);
    const b = projectThroughThree(cam, p);
    worst = Math.max(worst, Math.abs(a.x - b.x), Math.abs(a.y - b.y));
  }
  return [
    {
      name: "camera correspondence: stable through a pan",
      pass: worst <= PIXEL_TOL,
      detail: `worst ${worst.toExponential(2)} px over ${offsets.length} camera positions`,
    },
  ];
}

// The editor's orbit (see `CameraOrbit`). It is the one thing that moves the
// camera off the axis every overlay in the project is aligned against, so what
// is asserted is that it changes nothing at all until it is asked to, and that
// when it is asked to it only TURNS: the view neither zooms nor slides off what
// it was centred on, which is what makes `Reset view` a return to exactly the
// picture the level was authored against.
function orbitView(): CaseResult[] {
  const out: CaseResult[] = [];
  const cam = camera(13.5, -7.25, 2);
  const dist = cameraDistance(cam);
  const make = (): THREE.PerspectiveCamera =>
    new THREE.PerspectiveCamera(FOV_Y_DEG, VIEW_WIDTH / VIEW_HEIGHT, 0.1, 1000);

  // Zero orbit is the head-on camera, to the bit: the game passes no orbit at
  // all, and a feature that moved its camera by a float's worth would be a
  // feature that changed every level's framing.
  const plain = make();
  syncCamera(plain, cam);
  const zero = make();
  syncCamera(zero, cam, DEFAULT_LENS,{ yaw: 0, pitch: 0 });
  const same =
    plain.position.equals(zero.position) &&
    plain.rotation.x === zero.rotation.x &&
    plain.rotation.y === zero.rotation.y &&
    plain.rotation.z === zero.rotation.z;
  out.push({
    name: "orbit: zero is the head-on camera, unchanged",
    pass: same,
    detail: `${plain.position.toArray().join(",")} vs ${zero.position.toArray().join(",")}`,
  });

  // Turned: the focus stays at the frame's centre and at the same distance, so
  // the gesture is a turn and nothing else.
  const focus = new THREE.Vector3(cam.position.x, -cam.position.y, 0);
  let worstCentre = 0;
  let worstDist = 0;
  for (const yaw of [-1.2, -0.3, 0.45, 1.9, 3.0]) {
    for (const pitch of [-1.0, -0.2, 0, 0.35, 1.1]) {
      const c = make();
      syncCamera(c, cam, DEFAULT_LENS,{ yaw, pitch });
      c.updateMatrixWorld(true);
      const ndc = focus.clone().project(c);
      worstCentre = Math.max(worstCentre, Math.abs(ndc.x), Math.abs(ndc.y));
      worstDist = Math.max(worstDist, Math.abs(c.position.distanceTo(focus) - dist));
    }
  }
  out.push({
    name: "orbit: the view turns about what it is centred on, at a fixed distance",
    pass: worstCentre <= 1e-6 && worstDist <= 1e-9,
    detail: `centre off by ${worstCentre.toExponential(2)} ndc, distance by ${worstDist.toExponential(2)} m`,
  });

  // A quarter turn of yaw looks along the level's own +x axis, which is what
  // says the sign and the axis are the ones the drag handler thinks they are.
  const side = make();
  syncCamera(side, cam, DEFAULT_LENS,{ yaw: Math.PI / 2, pitch: 0 });
  out.push({
    name: "orbit: a quarter turn puts the camera out along +x",
    pass:
      Math.abs(side.position.x - (focus.x + dist)) <= 1e-9 &&
      Math.abs(side.position.y - focus.y) <= 1e-9 &&
      Math.abs(side.position.z) <= 1e-9,
    detail: `at (${side.position.x.toFixed(3)}, ${side.position.y.toFixed(3)}, ${side.position.z.toFixed(3)}), focus x ${focus.x.toFixed(3)} + ${dist.toFixed(3)}`,
  });

  // Past the poles the up vector degenerates and the view rolls, so the pitch is
  // clamped inside `syncCamera` rather than only at the drag that writes it.
  const over = make();
  syncCamera(over, cam, DEFAULT_LENS,{ yaw: 0, pitch: Math.PI / 2 });
  out.push({
    name: "orbit: pitch is clamped short of the pole",
    pass: over.position.z > 0 && Math.abs(over.position.y - focus.y) < dist,
    detail: `z ${over.position.z.toFixed(3)}, rise ${(over.position.y - focus.y).toFixed(3)} of ${dist.toFixed(3)}`,
  });

  // `unprojectToPlane` is `projectToView` backwards, and it is what lets a
  // TURNED view be clicked in at all: everything the editor resolves against the
  // gameplay plane - a collision shape, a light, a camera region, a note, the
  // point a drag carries a body to - is a screen position turned back into a
  // world one, and head on that is a scale and an offset. Off axis it is not,
  // and the only honest answer is the ray that drew the pixel.
  //
  // Asserted as a ROUND TRIP through three's own projection at a spread of
  // orbits, because that is exactly the claim a pick stands on: a click on the
  // point where a body is drawn has to answer that body's own coordinates.
  const ndcOf = (p: { x: number; y: number }): [number, number] => [
    (p.x / VIEW_WIDTH) * 2 - 1,
    1 - (p.y / VIEW_HEIGHT) * 2,
  ];
  let worstTrip = 0;
  for (const orbit of [
    { yaw: 0, pitch: 0 },
    { yaw: 0.45, pitch: 0.2 },
    { yaw: -1.2, pitch: -0.5 },
    { yaw: 2.6, pitch: 0.9 },
  ]) {
    const c = make();
    syncCamera(c, cam, DEFAULT_LENS,orbit);
    c.updateMatrixWorld(true);
    for (const p of [
      new Vec2(cam.position.x, cam.position.y),
      new Vec2(cam.position.x + 4.3, cam.position.y - 2.1),
      new Vec2(cam.position.x - 6.75, cam.position.y + 3.4),
    ]) {
      const ndc = new THREE.Vector3(p.x, -p.y, 0).project(c);
      const back = unprojectToPlane(
        c,
        ndc.x,
        ndc.y,
      );
      worstTrip = Math.max(worstTrip, back ? back.sub(p).length() : Infinity);
    }
  }
  out.push({
    name: "orbit: a screen point un-projects onto the plane it was drawn from",
    pass: worstTrip <= 1e-9,
    detail: `worst round trip ${worstTrip.toExponential(2)} m`,
  });

  // Head on the two answers are the SAME answer, which is what leaves every
  // head-on pick on the 2D un-projection it has always used - and turned they
  // are not, which is what the whole thing is for. Both halves, because an
  // implementation that quietly returned the 2D answer would pass the round trip
  // above at zero orbit and put every turned-view click somewhere else.
  const headOn = make();
  syncCamera(headOn, cam, DEFAULT_LENS,{ yaw: 0, pitch: 0 });
  headOn.updateMatrixWorld(true);
  const probe = new Vec2(cam.position.x + 5.5, cam.position.y - 2.75);
  const px = projectToView(cam, probe);
  const flat = unprojectToPlane(headOn, ...ndcOf(px));
  const turnedCam = make();
  syncCamera(turnedCam, cam, DEFAULT_LENS,{ yaw: 0.6, pitch: 0.35 });
  turnedCam.updateMatrixWorld(true);
  const turned = unprojectToPlane(turnedCam, ...ndcOf(px));
  const flatErr = flat ? flat.sub(probe).length() : Infinity;
  const turnedErr = turned ? turned.sub(probe).length() : 0;
  out.push({
    name: "orbit: the plane un-projection is the 2D one head on and is not it turned",
    pass: flatErr <= 1e-9 && turnedErr > 0.5,
    detail: `head on off by ${flatErr.toExponential(2)} m, turned by ${turnedErr.toFixed(3)} m`,
  });
  return out;
}

// The editor's orthographic lens (see `ViewProjection`). Two claims, and the
// second is the whole reason the toggle exists: the gameplay plane is framed
// exactly as the 2D renderer frames it - so the overlay, the handles and the
// picking are as exact through this lens as through the other - and geometry OFF
// the plane is drawn at the plane's own scale, which is what "no perspective, so
// things that are in line look in line" means arithmetically.
function orthographicView(): CaseResult[] {
  const out: CaseResult[] = [];
  const cams: Array<{ name: string; cam: Camera }> = [
    { name: "origin @ base zoom", cam: camera(0, 0, 2) },
    { name: "off-centre, zoomed out", cam: camera(13.5, -7.25, 1) },
  ];
  const project = (cam: Camera, world: Vec2, z: number): { x: number; y: number } => {
    const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
    syncCamera(ortho, cam);
    ortho.updateMatrixWorld(true);
    const ndc = new THREE.Vector3(world.x, -world.y, z).project(ortho);
    return { x: ((ndc.x + 1) / 2) * VIEW_WIDTH, y: ((1 - ndc.y) / 2) * VIEW_HEIGHT };
  };
  for (const { name, cam } of cams) {
    const halfH = VIEW_HEIGHT / 2 / (cam.zoom * PIXELS_PER_METER);
    const halfW = VIEW_WIDTH / 2 / (cam.zoom * PIXELS_PER_METER);
    const probes = [
      cam.position,
      cam.position.add(new Vec2(halfW, halfH)),
      cam.position.add(new Vec2(-halfW, -halfH)),
      cam.position.add(new Vec2(halfW * 0.37, -halfH * 0.81)),
    ];
    let worst = 0;
    for (const p of probes) {
      const a = projectToView(cam, p);
      const b = project(cam, p, 0);
      worst = Math.max(worst, Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    }
    out.push({
      name: `orthographic: the plane is framed as the 2D renderer frames it (${name})`,
      pass: worst <= PIXEL_TOL,
      detail: `worst ${worst.toExponential(2)} px over ${probes.length} points`,
    });

    // The same point at four depths, out at a corner where a divide shows first.
    // Orthographic must draw all four in one place; perspective must not, or the
    // case would pass against a camera that is not actually orthographic.
    const corner = cam.position.add(new Vec2(halfW * 0.9, -halfH * 0.9));
    const flat = project(cam, corner, 0);
    let spread = 0;
    for (const z of [-20, -2, 2, 8]) {
      const q = project(cam, corner, z);
      spread = Math.max(spread, Math.abs(q.x - flat.x), Math.abs(q.y - flat.y));
    }
    const persp = projectThroughThree(cam, corner);
    const perspShift = ((): number => {
      const c = new THREE.PerspectiveCamera(FOV_Y_DEG, VIEW_WIDTH / VIEW_HEIGHT, 0.1, 1000);
      syncCamera(c, cam);
      c.updateMatrixWorld(true);
      const ndc = new THREE.Vector3(corner.x, -corner.y, -20).project(c);
      const p = { x: ((ndc.x + 1) / 2) * VIEW_WIDTH, y: ((1 - ndc.y) / 2) * VIEW_HEIGHT };
      return Math.max(Math.abs(p.x - persp.x), Math.abs(p.y - persp.y));
    })();
    out.push({
      name: `orthographic: depth does not move a point on screen (${name})`,
      pass: spread <= PIXEL_TOL && perspShift > 1,
      detail: `ortho spread ${spread.toExponential(2)} px over 20 m of depth, perspective ${perspShift.toFixed(1)} px`,
    });
  }
  // Zoomed in close, the pose's eye is only `halfHeight / tan(fov/2)` from
  // its target - 1 m at a half-height of 0.58 m through the editor's 60 deg
  // lens - so a near plane in front of the eye sliced off every rock nearer
  // the viewer than that (2026-11-27). Through an orthographic lens the eye's
  // distance is not in the picture at all, so nothing in front of the target
  // may be clipped at any zoom, head on or turned.
  for (const { name, yaw, pitch } of [
    { name: "head on", yaw: 0, pitch: 0 },
    { name: "turned", yaw: 0.6, pitch: 0.15 },
  ]) {
    const pose: ViewPose = { target: { x: 4, y: -2, z: 0 }, yaw, pitch, halfHeight: 0.3, fovYDeg: 60 };
    const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
    applyPose(ortho, pose, VIEW_WIDTH / VIEW_HEIGHT);
    ortho.updateMatrixWorld(true);
    // Toward the viewer from the target, the way the eye looks back.
    const toEye = ortho.position.clone().sub(new THREE.Vector3(pose.target.x, pose.target.y, pose.target.z)).normalize();
    let worst = -Infinity;
    // Ahead of the target (negative: behind it, out to where the lens's own
    // distance always reached - the standoff must not cost the far side).
    for (const ahead of [0.5, 2, 20, 150, -1, -50, -300]) {
      const p = new THREE.Vector3(pose.target.x, pose.target.y, pose.target.z).addScaledVector(toEye, ahead);
      worst = Math.max(worst, Math.abs(p.project(ortho).z));
    }
    out.push({
      name: `orthographic: nothing in front of the target is clipped zoomed in (${name})`,
      pass: worst <= 1,
      detail: `eye ${ortho.position.distanceTo(new THREE.Vector3(pose.target.x, pose.target.y, pose.target.z)).toFixed(2)} m back, near ${ortho.near}, worst |ndc z| ${worst.toFixed(3)} from 150 m ahead to 300 m behind`,
    });
  }
  return out;
}

// `syncCamera` exactly as it was before the pose was factored out of it
// (`ViewPose`, `poseFromCamera`, `applyPose`), kept here as the reference the
// factored version is held to BIT FOR BIT. Every overlay in the project is
// aligned against the camera this built, so "the same to a tolerance" is not
// the claim: a float's worth of drift is a change to every level's framing.
function legacySyncCamera(
  threeCam: ViewCamera,
  camera: Camera,
  lens: SceneLens = DEFAULT_LENS,
  orbit: CameraOrbit = NO_ORBIT,
): void {
  const x = camera.position.x;
  const y = threeY(camera.position.y);
  const z = lens.zOffset;
  // The orthographic standoff (2026-11-27, see `applyPose`) is a deliberate
  // change to where that camera stands, made here too: the claim this copy
  // holds is that the pose split changed nothing, not that ortho never moves.
  const lensDist = cameraDistance(camera, lens.fovYDeg);
  const dist = threeCam instanceof THREE.OrthographicCamera ? Math.max(lensDist, ORTHO_STANDOFF) : lensDist;
  const aspect = camera.viewportWidth / camera.viewportHeight;
  threeCam.far = Math.max(CAMERA_FAR, lensDist + z + CAMERA_FAR / 2) + (dist - lensDist);
  if (threeCam instanceof THREE.OrthographicCamera) {
    const halfH = visibleHeightMetres(camera) / 2;
    const halfW = halfH * aspect;
    threeCam.left = -halfW;
    threeCam.right = halfW;
    threeCam.top = halfH;
    threeCam.bottom = -halfH;
  } else {
    threeCam.fov = lens.fovYDeg;
    threeCam.aspect = aspect;
  }
  if (isHeadOn(orbit)) {
    threeCam.position.set(x, y, z + dist);
    threeCam.rotation.set(0, 0, 0);
    threeCam.updateProjectionMatrix();
    return;
  }
  const pitch = Math.max(-MAX_ORBIT_PITCH, Math.min(MAX_ORBIT_PITCH, orbit.pitch));
  const cp = Math.cos(pitch);
  threeCam.position.set(
    x + dist * Math.sin(orbit.yaw) * cp,
    y + dist * Math.sin(pitch),
    z + dist * Math.cos(orbit.yaw) * cp,
  );
  threeCam.up.set(0, 1, 0);
  threeCam.lookAt(x, y, z);
  threeCam.updateProjectionMatrix();
}

// Every number a camera is drawn and picked through.
function cameraBits(c: ViewCamera): number[] {
  c.updateMatrixWorld(true);
  const out = [
    ...c.position.toArray(),
    ...c.quaternion.toArray(),
    ...c.up.toArray(),
    c.near,
    c.far,
    ...c.projectionMatrix.elements,
    ...c.matrixWorld.elements,
  ];
  if (c instanceof THREE.OrthographicCamera) out.push(c.left, c.right, c.top, c.bottom);
  else out.push(c.fov, c.aspect);
  return out;
}

function newViewCamera(ortho: boolean): ViewCamera {
  return ortho
    ? new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000)
    : new THREE.PerspectiveCamera(FOV_Y_DEG, VIEW_WIDTH / VIEW_HEIGHT, 0.1, 1000);
}

// A fresh camera placed at a pose, matrices current, as `Scene3D.render`
// leaves its cameras before a pick.
function posedCamera(pose: ViewPose, aspect: number, ortho = false): ViewCamera {
  const c = newViewCamera(ortho);
  applyPose(c, pose, aspect);
  c.updateMatrixWorld(true);
  return c;
}

// THE VISUALS WORKSPACE'S VIEW (plans/visuals-workspace.md, Phase 1).
//
// The workspace holds a camera pose of its own and navigates it by pure
// functions (`editor/visuals/viewControls.ts`); the Level workspace's camera
// is now that same pose derived from the 2D camera. So the first claim is that
// the derivation changed nothing, to the bit, and the rest are the promise
// each gesture makes - asserted against three's own projection of the camera
// the pose builds, not against the pose's arithmetic, so a sign error in the
// gesture and the same one in its helper cannot agree with each other.
function visualsView(): CaseResult[] {
  const out: CaseResult[] = [];
  const placements: Array<{ name: string; cam: Camera; lens: SceneLens }> = [
    { name: "origin", cam: camera(0, 0, 2), lens: DEFAULT_LENS },
    { name: "off-centre", cam: camera(13.5, -7.25, 2), lens: DEFAULT_LENS },
    { name: "zoomed out through 85 mm", cam: camera(-40.3, 12.7, 0.35), lens: lensOf({ focalLength: 85 }) },
    { name: "zoomed in with a z offset", cam: camera(3.3, 90.1, 7.5), lens: { fovYDeg: FOV_Y_DEG, zOffset: 1.5 } },
    {
      name: "an editor window through 24 mm",
      cam: { position: new Vec2(-2.2, -5.9), zoom: 1.3, viewportWidth: 1283, viewportHeight: 771 },
      lens: lensOf({ focalLength: 24, zOffset: -0.8 }),
    },
  ];
  // Head on, turned, and turned past the pole (the clamp is part of the camera).
  const orbits: CameraOrbit[] = [NO_ORBIT, { yaw: 0.45, pitch: 0.2 }, { yaw: -2.6, pitch: 1.6 }];
  let compared = 0;
  const mismatches: string[] = [];
  for (const { name, cam, lens } of placements) {
    for (const o of orbits) {
      for (const ortho of [false, true]) {
        const want = newViewCamera(ortho);
        legacySyncCamera(want, cam, lens, o);
        const bits = cameraBits(want);
        const composed = newViewCamera(ortho);
        syncCamera(composed, cam, lens, o);
        const posed = newViewCamera(ortho);
        applyPose(posed, poseFromCamera(cam, lens, o), cam.viewportWidth / cam.viewportHeight);
        const tries: Array<[string, ViewCamera]> = [
          ["syncCamera", composed],
          ["applyPose(poseFromCamera)", posed],
        ];
        // The workspace's Home is `headOn`, which must be the head-on camera.
        if (isHeadOn(o)) {
          const home = newViewCamera(ortho);
          applyPose(home, headOn(cam, lens), cam.viewportWidth / cam.viewportHeight);
          tries.push(["headOn", home]);
        }
        for (const [how, c] of tries) {
          compared++;
          const got = cameraBits(c);
          const i = got.findIndex((v, k) => !Object.is(v, bits[k]));
          if (i >= 0 || got.length !== bits.length) {
            mismatches.push(`${how} ${name} yaw ${o.yaw} ${ortho ? "ortho" : "persp"}: [${i}] ${got[i]} vs ${bits[i]}`);
          }
        }
      }
    }
  }
  out.push({
    name: "visuals: a pose from the 2D camera is today's camera to the bit (5 placements, 3 orbits, both lenses)",
    pass: mismatches.length === 0 && compared === 5 * 3 * 2 * 2 + 5 * 2,
    detail: mismatches.length ? mismatches.slice(0, 3).join("; ") : `${compared} cameras identical in every number`,
  });

  // THE PROJECTED OVERLAY (editor/projectedCanvas.ts): head on, the 3D view
  // maps the plane exactly as the 2D camera does, both ways, so the overlay
  // drawn through it is the overlay drawn through the plain transform, and a
  // line drawn through the projecting context keeps its pixels and weight.
  {
    let worst = 0;
    let worstBack = 0;
    let lineWorst = 0;
    for (const { cam } of placements) {
      for (const ortho of [false, true]) {
        const lens = placements[0]!.lens;
        const view = newViewCamera(ortho);
        applyPose(view, headOn(cam, lens), cam.viewportWidth / cam.viewportHeight);
        const projector = new ViewProjector();
        projector.update(view, cam.viewportWidth, cam.viewportHeight);
        const plain = { ...cam };
        const pts = [-3, 0, 2.5].flatMap((dx) => [-1.5, 0.7].map((dy) => cam.position.add(new Vec2(dx, dy))));
        for (const p of pts) {
          const want = worldToScreen(plain, p);
          const got = projector.project(p)!;
          worst = Math.max(worst, got.distanceTo(want));
          worstBack = Math.max(worstBack, projector.unproject(want.x, want.y)!.distanceTo(p));
        }
        // A stroke through the projecting context, recorded.
        const calls: Array<[string, number, number]> = [];
        const stub = {
          lineWidth: 0,
          beginPath() {},
          moveTo(x: number, y: number) { calls.push(["m", x, y]); },
          lineTo(x: number, y: number) { calls.push(["l", x, y]); },
          setLineDash() {},
          stroke() { calls.push(["s", stub.lineWidth, 0]); },
          save() {},
          restore() {},
        };
        const pc = new ProjectedContext(stub as unknown as CanvasRenderingContext2D, projector);
        pc.save();
        beginWorld(pc, cam, cam.viewportWidth, cam.viewportHeight);
        const worldLine = 1 / (cam.zoom * PIXELS_PER_METER);
        pc.beginPath();
        pc.moveTo(pts[0]!.x, pts[0]!.y);
        pc.lineTo(pts[3]!.x, pts[3]!.y);
        pc.lineWidth = 2 * worldLine;
        pc.stroke();
        pc.restore();
        const a = worldToScreen(plain, pts[0]!);
        const b = worldToScreen(plain, pts[3]!);
        const [m, l, s] = calls;
        lineWorst = Math.max(lineWorst, Math.hypot(m![1] - a.x, m![2] - a.y), Math.hypot(l![1] - b.x, l![2] - b.y), Math.abs(s![1] - 2));
      }
    }
    // Turned 60 degrees, a 200 m square about the view (a compound outline's
    // padded clip box is this kind of thing) passes behind the eye. Every
    // coordinate drawn must stay within the guard band - a canvas clip region
    // built from millions of pixels dropped every stroke it should have kept.
    {
      const { cam, lens } = placements[0]!;
      const view = newViewCamera(false);
      applyPose(view, { ...headOn(cam, lens), yaw: 1.05, pitch: 0.3 }, cam.viewportWidth / cam.viewportHeight);
      const projector = new ViewProjector();
      projector.update(view, cam.viewportWidth, cam.viewportHeight);
      let far = 0;
      let drawn = 0;
      const note = (x: number, y: number) => {
        drawn++;
        far = Math.max(far, Math.abs(x - cam.viewportWidth / 2) / cam.viewportWidth, Math.abs(y - cam.viewportHeight / 2) / cam.viewportHeight);
      };
      const stub = { beginPath() {}, moveTo: note, lineTo: note, closePath() {}, fill() {}, clip() {}, save() {}, restore() {} };
      const pc = new ProjectedContext(stub as unknown as CanvasRenderingContext2D, projector);
      pc.save();
      beginWorld(pc, cam, cam.viewportWidth, cam.viewportHeight);
      pc.beginPath();
      pc.rect(cam.position.x - 100, cam.position.y - 100, 200, 200);
      pc.clip("evenodd");
      pc.restore();
      out.push({
        name: "visuals: turned, what the projected overlay draws is clipped to the guard band (a 200 m clip box past the eye)",
        pass: drawn >= 3 && far <= 4 / 2 + 1e-6,
        detail: `${drawn} points, the farthest ${far.toFixed(2)} screens from the centre (the band is 2)`,
      });
    }
    out.push({
      name: "visuals: head on, the projected overlay is the 2D camera's mapping (both lenses, both ways, a stroke's pixels and weight)",
      pass: worst < 1e-6 && worstBack < 1e-9 && lineWorst < 1e-6,
      detail: `${worst.toExponential(2)} px forward, ${worstBack.toExponential(2)} m back, ${lineWorst.toExponential(2)} on the stroke`,
    });
  }

  const aspect = VIEW_WIDTH / VIEW_HEIGHT;
  const ndc = (c: ViewCamera, p: { x: number; y: number; z: number }): THREE.Vector3 =>
    new THREE.Vector3(p.x, p.y, p.z).project(c);
  // A pose the Level workspace cannot express: the target 1.7 m behind the
  // gameplay plane, turned both ways.
  const free: ViewPose = { target: { x: 4.1, y: -2.3, z: -1.7 }, yaw: 0.7, pitch: 0.35, halfHeight: 3.2, fovYDeg: FOV_Y_DEG };

  // The pose's own geometry is the camera `applyPose` builds.
  {
    let worst = 0;
    for (const p of [free, { ...free, yaw: -2.2, pitch: -0.9 }, { ...free, yaw: 0, pitch: 0 }]) {
      const c = posedCamera(p, aspect);
      const eye = poseEye(p);
      const b = poseBasis(p);
      const e = c.matrixWorld.elements;
      const axes: Array<[{ x: number; y: number; z: number }, number]> = [
        [b.right, 0],
        [b.up, 4],
        [b.back, 8],
      ];
      worst = Math.max(worst, Math.abs(eye.x - c.position.x), Math.abs(eye.y - c.position.y), Math.abs(eye.z - c.position.z));
      for (const [v, o] of axes) {
        worst = Math.max(worst, Math.abs(v.x - e[o]!), Math.abs(v.y - e[o + 1]!), Math.abs(v.z - e[o + 2]!));
      }
    }
    out.push({
      name: "visuals: the pose's eye and axes are the camera applyPose places",
      pass: worst <= 1e-12,
      detail: `worst ${worst.toExponential(2)}`,
    });
  }

  // ORBIT keeps the target at the centre of the frame and the camera at its
  // distance, and clamps the pitch as the Level workspace's orbit does.
  {
    let worstCentre = 0;
    let worstDist = 0;
    const d0 = poseDistance(free);
    for (const [dy, dp] of [[0.3, 0.1], [-1.4, -0.6], [2.9, 0.05], [0, -0.3]] as const) {
      const turned = orbit(free, dy, dp);
      const c = posedCamera(turned, aspect);
      const q = ndc(c, turned.target);
      worstCentre = Math.max(worstCentre, Math.abs(q.x), Math.abs(q.y));
      worstDist = Math.max(worstDist, Math.abs(c.position.distanceTo(new THREE.Vector3(free.target.x, free.target.y, free.target.z)) - d0));
    }
    // Clamped AT the pole (the view cube's Top), where world up degenerates:
    // the camera there must still look at the target, unrolled, at its
    // distance (`applyPose` takes the pose's own up past MAX_ORBIT_PITCH).
    const pole = orbit(free, 0, 10);
    const pc = posedCamera(pole, aspect);
    const pq = ndc(pc, pole.target);
    const poleCentre = Math.max(Math.abs(pq.x), Math.abs(pq.y));
    const poleDist = Math.abs(pc.position.distanceTo(new THREE.Vector3(pole.target.x, pole.target.y, pole.target.z)) - d0);
    out.push({
      name: "visuals: orbit keeps the target's screen position and the distance, and clamps the pitch at the pole",
      pass: worstCentre <= 1e-9 && worstDist <= 1e-9 && pole.pitch === MAX_VIEW_PITCH && poleCentre <= 1e-9 && poleDist <= 1e-9,
      detail: `target off centre by ${worstCentre.toExponential(2)} ndc, distance by ${worstDist.toExponential(2)} m, pitch at the pole ${pole.pitch.toFixed(4)}, there off centre ${poleCentre.toExponential(2)}, distance ${poleDist.toExponential(2)}`,
    });
  }

  // PAN carries the grabbed point with the pointer: head on, a point ON THE
  // GAMEPLAY PLANE (the target is on it, so it is at the target's depth); turned
  // and off the plane, a point at the target's depth, through both lenses.
  {
    const from = { x: 0.31, y: -0.42 };
    const to = { x: -0.18, y: 0.27 };
    let worst = 0;
    const flat = poseFromCamera(camera(13.5, -7.25, 2));
    const c0 = posedCamera(flat, aspect);
    const grabbed = unprojectToPlane(c0, from.x, from.y)!;
    const c1 = posedCamera(pan(flat, aspect, from, to), aspect);
    const q = ndc(c1, { x: grabbed.x, y: threeY(grabbed.y), z: 0 });
    worst = Math.max(worst, Math.abs(q.x - to.x), Math.abs(q.y - to.y));
    for (const ortho of [false, true]) {
      const { right, up } = poseBasis(free);
      const u = from.x * free.halfHeight * aspect;
      const v = from.y * free.halfHeight;
      const t = free.target;
      const p = { x: t.x + right.x * u + up.x * v, y: t.y + right.y * u + up.y * v, z: t.z + right.z * u + up.z * v };
      const before = ndc(posedCamera(free, aspect, ortho), p);
      const after = ndc(posedCamera(pan(free, aspect, from, to), aspect, ortho), p);
      worst = Math.max(worst, Math.abs(before.x - from.x), Math.abs(before.y - from.y));
      worst = Math.max(worst, Math.abs(after.x - to.x), Math.abs(after.y - to.y));
    }
    out.push({
      name: "visuals: pan keeps the grabbed point under the pointer",
      pass: worst <= 1e-9,
      detail: `worst ${worst.toExponential(2)} ndc`,
    });
  }

  // DOLLY toward a point keeps that point where it is on screen (it is a zoom
  // about the cursor), moves the eye along the ray through it, and never
  // through it - clamped at the near limit, the point is still in front.
  {
    let worstScreen = 0;
    let worstRay = 0;
    let clamped = true;
    for (const ortho of [false, true]) {
      const c0 = posedCamera(free, aspect, ortho);
      const hitSim = unprojectToPlane(c0, 0.3, -0.2)!;
      const hit = { x: hitSim.x, y: threeY(hitSim.y), z: 0 };
      const before = ndc(c0, hit);
      for (const factor of [0.5, 1.7, 1e-6]) {
        const after = dolly(free, hit, factor);
        const c1 = posedCamera(after, aspect, ortho);
        const q = ndc(c1, hit);
        worstScreen = Math.max(worstScreen, Math.abs(q.x - before.x), Math.abs(q.y - before.y));
        if (!ortho) {
          // The old eye, the new eye and the point are on one line.
          const a = new THREE.Vector3().subVectors(c0.position, new THREE.Vector3(hit.x, hit.y, hit.z));
          const b = new THREE.Vector3().subVectors(c1.position, new THREE.Vector3(hit.x, hit.y, hit.z));
          worstRay = Math.max(worstRay, a.clone().normalize().cross(b.clone().normalize()).length());
          if (b.dot(a) <= 0) clamped = false;
        }
        if (factor === 1e-6) {
          clamped &&= Math.abs(poseDistance(after) - MIN_VIEW_DISTANCE) <= 1e-12 && q.z > -1 && q.z < 1;
        }
      }
    }
    out.push({
      name: "visuals: dolly keeps the point under the pointer on its ray, and never passes it",
      pass: worstScreen <= 1e-9 && worstRay <= 1e-9 && clamped,
      detail: `screen drift ${worstScreen.toExponential(2)} ndc, off the ray ${worstRay.toExponential(2)}, clamped ${clamped}`,
    });
  }

  // FRAME puts a box's centre at the centre of the frame and all of it in it.
  {
    const box = { min: { x: -3, y: 1, z: -2 }, max: { x: 5, y: 4.5, z: 0.5 } };
    const framed = frame(free, box, aspect);
    const c = posedCamera(framed, aspect);
    let inside = true;
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) {
          const q = ndc(c, { x, y, z });
          inside &&= Math.abs(q.x) < 1 && Math.abs(q.y) < 1;
        }
      }
    }
    const centre = ndc(c, { x: 1, y: 2.75, z: -0.75 });
    out.push({
      name: "visuals: frame centres a box and holds all of it",
      pass: inside && Math.abs(centre.x) <= 1e-9 && Math.abs(centre.y) <= 1e-9,
      detail: `corners inside ${inside}, centre at (${centre.x.toExponential(1)}, ${centre.y.toExponential(1)})`,
    });
  }

  // ALIGN TO PLANE (the editor's plane mode, Tris 2026-12-04). Looking toward
  // the plane, the camera stands over the point its view axis met the plane,
  // as far off it as it was from that point; looking away, over its own x and
  // y, `ALIGN_AWAY_DISTANCE` off. Either way head on, in the lens asked for.
  {
    const lensDeg = 60;
    const toward: ViewPose = { target: { x: 2, y: 1, z: -3 }, yaw: 0.6, pitch: 0.4, halfHeight: 2.5, fovYDeg: FOV_Y_DEG };
    const eye0 = poseEye(toward);
    const back0 = poseBasis(toward).back;
    const t = eye0.z / back0.z;
    const hit = { x: eye0.x - back0.x * t, y: eye0.y - back0.y * t, z: 0 };
    const a = alignToPlane(toward, lensDeg);
    const eyeA = poseEye(a);
    const towardOk =
      a.yaw === 0 && a.pitch === 0 && a.fovYDeg === lensDeg &&
      Math.abs(a.target.x - hit.x) <= 1e-9 && Math.abs(a.target.y - hit.y) <= 1e-9 && a.target.z === 0 &&
      Math.abs(eyeA.x - hit.x) <= 1e-9 && Math.abs(eyeA.y - hit.y) <= 1e-9 && Math.abs(eyeA.z - t) <= 1e-9;
    // Turned round to look away from the plane (the eye in front of it,
    // looking further out), and from behind it looking back out: no hit.
    const away: ViewPose = { target: { x: -4, y: 2, z: 6 }, yaw: Math.PI, pitch: 0.2, halfHeight: 1.5, fovYDeg: FOV_Y_DEG };
    const behind: ViewPose = { target: { x: 3, y: -1, z: -8 }, yaw: 0.3, pitch: -0.1, halfHeight: 1.5, fovYDeg: FOV_Y_DEG };
    let awayOk = true;
    for (const p of [away, behind]) {
      const e0 = poseEye(p);
      const b = alignToPlane(p, lensDeg);
      const e1 = poseEye(b);
      awayOk &&=
        b.yaw === 0 && b.pitch === 0 && b.target.z === 0 &&
        Math.abs(e1.x - e0.x) <= 1e-9 && Math.abs(e1.y - e0.y) <= 1e-9 && Math.abs(e1.z - ALIGN_AWAY_DISTANCE) <= 1e-9;
    }
    // Held inside the geometry's reach on the plane, at the distance it chose.
    const box = { min: { x: -1, y: -1, z: -5 }, max: { x: 1, y: 0.5, z: 5 } };
    const held = alignToPlane(toward, lensDeg, box);
    const heldOk =
      held.target.x === Math.max(-1, Math.min(1, hit.x)) && held.target.y === Math.max(-1, Math.min(0.5, hit.y)) &&
      Math.abs(poseEye(held).z - t) <= 1e-9;
    out.push({
      name: "visuals: align to plane stands over the point looked at, as far off; looking away, over the eye 15 m off; never past the geometry",
      pass: towardOk && awayOk && heldOk,
      detail: `held in the bounds ${heldOk}, toward ${towardOk} (eye ${eyeA.x.toFixed(3)},${eyeA.y.toFixed(3)},${eyeA.z.toFixed(3)} over ${hit.x.toFixed(3)},${hit.y.toFixed(3)} at ${t.toFixed(3)}), away ${awayOk}`,
    });
  }

  // UNPROJECT under a free pose: a point drawn on the gameplay plane, or on a
  // plane `z` off it, comes back as itself - which is what every plane click
  // in the workspace stands on.
  {
    let worst = 0;
    for (const ortho of [false, true]) {
      const c = posedCamera(free, aspect, ortho);
      for (const z of [0, 1.2, -0.6]) {
        for (const p of [new Vec2(4.1, 2.3), new Vec2(7.9, 0.4), new Vec2(1.2, 5.5)]) {
          const q = ndc(c, { x: p.x, y: threeY(p.y), z });
          const back = unprojectToPlane(c, q.x, q.y, z);
          worst = Math.max(worst, back ? back.sub(p).length() : Infinity);
        }
      }
    }
    out.push({
      name: "visuals: a screen point un-projects onto the plane it was drawn from under a free pose",
      pass: worst <= 1e-9,
      detail: `worst round trip ${worst.toExponential(2)} m`,
    });
  }
  return out;
}

// THE GUIDES (`editor/visuals/guides.ts`): what the workspace draws into the
// scene for a small model, counted by the tags the picks will come back with,
// and one pick of each kind run through a real raycast. Headless: three's fat
// lines and the data-texture sprites need no DOM.
function visualsGuides(): CaseResult[] {
  const out: CaseResult[] = [];
  const model = modelFromDisk({
    player: { x: -600, y: -300, radius: 20 },
    bodies: [
      { kind: "static", x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 400, h: 60 } },
      {
        kind: "static",
        x: 300,
        y: -200,
        rot: 0,
        objects: [
          {
            type: "collision",
            shape: {
              kind: "poly",
              verts: [
                { x: -60, y: -40 },
                { x: 60, y: -40 },
                { x: 80, y: 30 },
                { x: 0, y: 10 },
                { x: -70, y: 40 },
              ],
            },
          },
        ],
      },
      {
        kind: "static",
        x: -300,
        y: -150,
        rot: 0,
        objects: [{ type: "light", range: 300, wake: 120, z: 40 }],
      },
    ],
  } as RawLevelData);
  const poly = model.items.find((i) => i.shape.kind === "poly")!;
  const rect = model.items.find((i) => i.object === "collision" && i.shape.kind === "rect")!;
  const light = model.items.find((i) => i.object === "light")!;
  const all = new Set<EdLayer>(ED_LAYERS);
  const view = (over: Partial<GuideView> = {}): GuideView => ({
    model,
    rev: 1,
    selectedIds: new Set([poly.id]),
    selectedBodyIds: new Set(),
    selectedVerts: new Set([1]),
    visibleLayers: all,
    lockedLayers: new Set(),
    ...over,
  });
  const guides = new Guides();
  const rebuilt = guides.sync(view());
  const again = guides.sync(view());
  const tags = guides.tags();
  const count = (g: GuideTag["guide"], id?: number): number =>
    tags.filter((t) => t.guide === g && (id === undefined || t.id === id)).length;
  const vertIdx = tags.filter((t) => t.guide === "vertex").map((t) => t.index);
  const vertexSprites = guides.named("vertex") as THREE.Sprite[];
  const pickedLooks = new Set(vertexSprites.map((s) => s.material)).size;
  const collisions = model.items.filter((i) => i.object === "collision").length;
  out.push({
    name: "visuals: the guides of a small model - an outline per collision object, the selected polygon's corners and midpoints, a light's icon and rings, the spawn",
    pass:
      rebuilt &&
      !again &&
      count("outline") === collisions &&
      count("outline", rect.id) === 1 &&
      count("vertex", poly.id) === 5 &&
      vertIdx.join(",") === "0,1,2,3,4" &&
      count("midpoint", poly.id) === 5 &&
      pickedLooks === 2 &&
      count("light", light.id) === 1 &&
      guides.named("light-icon").length === 1 &&
      guides.named("light-reach").length === 1 &&
      guides.named("light-wake").length === 1 &&
      guides.named("light-stalk").length === 1 &&
      count("spawn", SPAWN_GUIDE_ID) === 1 &&
      tags.every(isGuideTag),
    detail: `rebuilt ${rebuilt}, rebuilt again unchanged ${again}; outlines ${count("outline")} of ${collisions}, vertices ${count("vertex", poly.id)} [${vertIdx.join(",")}] in ${pickedLooks} looks, midpoints ${count("midpoint", poly.id)}, light icons ${count("light", light.id)} with reach/wake/stalk ${guides.named("light-reach").length}/${guides.named("light-wake").length}/${guides.named("light-stalk").length}, spawn ${count("spawn", SPAWN_GUIDE_ID)}`,
  });

  // A hidden layer draws nothing; a locked one draws and answers no pick; no
  // selection, no handles.
  guides.sync(view({ visibleLayers: new Set<EdLayer>(["camera", "notes"]) }));
  const hidden = guides.tags().length + guides.named("outline").length;
  guides.sync(view({ lockedLayers: new Set<EdLayer>(["scene"]) }));
  const lockedTags = guides.tags().length;
  const lockedDrawn = guides.named("outline").length;
  guides.sync(view({ selectedIds: new Set() }));
  const unselected = guides.tags().filter((t) => t.guide === "vertex" || t.guide === "midpoint").length;
  out.push({
    name: "visuals: guides follow the layers - hidden draws nothing, locked draws but is not picked - and handles follow the selection",
    pass: hidden === 0 && lockedTags === 0 && lockedDrawn === collisions && unselected === 0,
    detail: `hidden ${hidden} objects, locked ${lockedDrawn} outlines with ${lockedTags} tags, handles with nothing selected ${unselected}`,
  });

  // A PICK through a real raycast, as `Scene3D.pick` casts it: the selected
  // polygon's corner under its own pixel, and the rect's outline under a point
  // on its top edge, from a turned view.
  //
  // Both lenses, since a pixel-sized sprite is sized by different arithmetic
  // through each (see `Guides.update`), and a handle a few pixels off the
  // corner it is drawn at is the one kind of wrong a picture does not show.
  guides.sync(view());
  const pose: ViewPose = { ...poseFromCamera(camera(1, -1, 2)), yaw: 0.35, pitch: 0.25 };
  const aspect = VIEW_WIDTH / VIEW_HEIGHT;
  const corner = poly.pos.add((poly.shape as { verts: Vec2[] }).verts[2]!);
  const verdicts: string[] = [];
  let picksOk = true;
  for (const ortho of [false, true]) {
    const cam = posedCamera(pose, aspect, ortho);
    guides.setResolution(VIEW_WIDTH, VIEW_HEIGHT);
    guides.update(cam, VIEW_HEIGHT);
    guides.group.updateMatrixWorld(true);
    const ray = new THREE.Raycaster();
    // Pointer at `p`, nudged `dx` view pixels right.
    const pickAt = (p: Vec2, dx = 0): GuideTag[] => {
      const q = new THREE.Vector3(p.x, threeY(p.y), 0).project(cam);
      ray.setFromCamera(new THREE.Vector2(q.x + (dx * 2) / VIEW_WIDTH, q.y), cam);
      return ray
        .intersectObject(guides.group, true)
        .map((h) => h.object.userData["pickTag"] as unknown)
        .filter(isGuideTag);
    };
    const isCorner = (t: GuideTag): boolean => t.guide === "vertex" && t.id === poly.id && t.index === 2;
    const atCorner = pickAt(corner);
    // Inside the 10 px sprite, and just outside it.
    const inside = pickAt(corner, 4).some(isCorner);
    const outside = pickAt(corner, 7).some(isCorner);
    const onEdge = pickAt(rect.pos.add(new Vec2(-1.1, -0.3)));
    const ok =
      atCorner.some(isCorner) &&
      !atCorner.some((t) => t.guide === "vertex" && t.index !== 2) &&
      inside &&
      !outside &&
      onEdge.some((t) => t.guide === "outline" && t.id === rect.id);
    picksOk &&= ok;
    verdicts.push(
      `${ortho ? "ortho" : "persp"}: corner -> ${JSON.stringify(atCorner)}, 4 px off ${inside}, 7 px off ${outside}; edge -> ${JSON.stringify(onEdge)}`,
    );
  }
  out.push({
    name: "visuals: a raycast picks a corner by its pixel-sized handle and a body by its outline, from a turned view",
    pass: picksOk,
    detail: verdicts.join("; "),
  });

  // A tool's draft: an open run to the cursor, then closed, then gone.
  guides.setDraft({ points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0.2 }], closed: false, cursor: { x: 0, y: 1, z: 0 } });
  const open = guides.draftCounts();
  guides.setDraft({ points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }], closed: true });
  const closed = guides.draftCounts();
  guides.setDraft(null);
  const none = guides.draftCounts();
  out.push({
    name: "visuals: a draft draws its placed points and its run to the cursor, closes, and clears",
    pass: open.segments === 3 && open.points === 3 && closed.segments === 3 && none.segments === 0 && none.points === 0,
    detail: `open ${JSON.stringify(open)}, closed ${JSON.stringify(closed)}, cleared ${JSON.stringify(none)}`,
  });

  // What a drag costs per frame: the grid is built once and survives the
  // revisions of a drag that stays inside the level's major cells, and is
  // built again only when the extent crosses one; the draft signature is a
  // number that tells a moved cursor from a still one.
  const gridBefore = guides.gridBuilds;
  const home = poly.pos;
  for (let rev = 2; rev < 12; rev++) {
    poly.pos = home.add(new Vec2(rev * 0.01, 0));
    guides.sync(view({ rev }));
  }
  const dragBuilds = guides.gridBuilds - gridBefore;
  // A body 100 m out widens the level by many cells.
  poly.pos = home.add(new Vec2(100, 0));
  guides.sync(view({ rev: 99 }));
  const farBuilds = guides.gridBuilds - gridBefore;
  poly.pos = home;
  guides.sync(view({ rev: 100 }));
  const gridPasses = guides.named("grid-major").length;
  const draftA = { points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }], closed: false, cursor: { x: 0.5, y: 1, z: 0 } };
  const sameSig = draftSignature(draftA) === draftSignature({ ...draftA, points: [...draftA.points], cursor: { x: 0.5, y: 1, z: 0 } });
  const movedSig = draftSignature(draftA) !== draftSignature({ ...draftA, cursor: { x: 0.5, y: 1.001, z: 0 } });
  const ok = dragBuilds === 0 && farBuilds === 1 && gridPasses === 1 && sameSig && movedSig;
  out.push({
    name: "visuals: a drag rebuilds the outlines but not the grid (rebuilt only when the level's extent crosses a cell), and a draft's signature tells a moved cursor from a still one",
    pass: ok,
    detail: JSON.stringify({ dragBuilds, farBuilds, gridPasses, sameSig, movedSig }),
  });
  guides.dispose();
  return out;
}

// THE VISUALS WORKSPACE IN THE EDITOR (plans/visuals-workspace.md, Phase 4):
// the controller's pose bookkeeping, which guide a click means, and the drop
// on surface's arithmetic. The editor's wiring - the press handler, the
// gizmo, the frame loop - needs the page and is verified there.
function visualsWorkspace(): CaseResult[] {
  const out: CaseResult[] = [];
  const same = (a: ViewPose | null, b: ViewPose | null): boolean =>
    a !== null &&
    b !== null &&
    Object.is(a.target.x, b.target.x) &&
    Object.is(a.target.y, b.target.y) &&
    Object.is(a.target.z, b.target.z) &&
    Object.is(a.yaw, b.yaw) &&
    Object.is(a.pitch, b.pitch) &&
    Object.is(a.halfHeight, b.halfHeight) &&
    Object.is(a.fovYDeg, b.fovYDeg);

  // SEEDING. The first entry is the Level workspace's view to the bit (so a
  // switch changes nothing on screen), later entries keep the pose that was
  // left, and Reset returns to head-on framing of the 2D camera as it is NOW.
  {
    const editorLayer = new THREE.Group();
    const sceneCam = new THREE.PerspectiveCamera(FOV_Y_DEG, VIEW_WIDTH / VIEW_HEIGHT, 0.1, 1000);
    const handed: (ViewPose | null)[] = [];
    const scene = {
      editorLayer,
      camera: sceneCam,
      setViewPose: (p: ViewPose | null) => handed.push(p),
      pick: () => [],
      pickSurface: () => null,
      drawnSurfaceAt: () => null,
    } as unknown as WorkspaceScene;
    const cam2d = camera(3.2, -1.4, 1.7);
    const lens: SceneLens = { fovYDeg: 38, zOffset: -0.4 };
    const ws = new VisualsWorkspace({
      scene,
      camera2d: () => cam2d,
      lens: () => lens,
      canvasSize: () => ({ width: VIEW_WIDTH, height: VIEW_HEIGHT }),
    });
    const before = ws.view;
    ws.enter();
    const seeded = ws.view;
    const seededOk = same(seeded, headOn(cam2d, lens)) && handed[handed.length - 1] === seeded;
    // The scene camera is placed at once, exactly where the frame will place it.
    const want = newViewCamera(false);
    applyPose(want, headOn(cam2d, lens), VIEW_WIDTH / VIEW_HEIGHT);
    const placed = cameraBits(sceneCam).every((v, i) => Object.is(v, cameraBits(want)[i]));
    const guidesIn = ws.guides.group.parent === editorLayer;
    // A 50 px drag right and 20 px down orbits at the Level workspace's rate.
    ws.beginView("orbit", new Vec2(400, 300));
    ws.moveView(new Vec2(450, 320));
    ws.endView();
    const turned = ws.view!;
    const turnOk = Object.is(turned.yaw, -50 * ORBIT_RADIANS_PER_PX) && Object.is(turned.pitch, 20 * ORBIT_RADIANS_PER_PX);
    // Leave, move the 2D camera, come back: the pose is the one left behind.
    ws.leave();
    const handedBack = handed[handed.length - 1] === null && ws.guides.group.parent === null;
    cam2d.position = new Vec2(-5, 2);
    ws.enter();
    const kept = same(ws.view, turned);
    ws.resetView();
    const reset = same(ws.view, headOn(cam2d, lens));
    ws.leave();
    ws.guides.dispose();
    out.push({
      name: "visuals: the workspace seeds its pose from the 2D camera to the bit, keeps it across a switch, and Reset re-seeds it",
      pass: before === null && seededOk && placed && guidesIn && turnOk && handedBack && kept && reset,
      detail: `seeded ${seededOk}, camera placed ${placed}, guides in the scene ${guidesIn}, orbit yaw ${turned.yaw.toFixed(3)} pitch ${turned.pitch.toFixed(3)} (${turnOk}), left ${handedBack}, kept ${kept}, reset ${reset}`,
    });
  }

  // WHICH GUIDE A CLICK MEANS. At a corner the outline's segments come back
  // from the raycast at the very depth of the corner's handle, and in build
  // order the outline is first; the handle must win. A midpoint loses to a
  // corner, and a click on an edge away from both is the outline's item.
  {
    const model = modelFromDisk({
      player: { x: -600, y: -300, radius: 20 },
      bodies: [
        {
          kind: "static",
          x: 0,
          y: 0,
          rot: 0,
          objects: [{ type: "collision", shape: { kind: "poly", verts: [{ x: -80, y: -60 }, { x: 80, y: -60 }, { x: 60, y: 50 }, { x: -70, y: 40 }] } }],
        },
      ],
    } as RawLevelData);
    const poly = model.items.find((i) => i.shape.kind === "poly")!;
    const guides = new Guides();
    guides.sync({
      model,
      rev: 1,
      selectedIds: new Set([poly.id]),
      selectedBodyIds: new Set(),
      selectedVerts: new Set(),
      visibleLayers: new Set<EdLayer>(ED_LAYERS),
      lockedLayers: new Set(),
    });
    const pose: ViewPose = { ...poseFromCamera(camera(0, 0, 2)), yaw: -0.4, pitch: 0.3 };
    const cam = posedCamera(pose, VIEW_WIDTH / VIEW_HEIGHT);
    guides.setResolution(VIEW_WIDTH, VIEW_HEIGHT);
    guides.update(cam, VIEW_HEIGHT);
    guides.group.updateMatrixWorld(true);
    const ray = new THREE.Raycaster();
    const tagsAt = (p: Vec2): unknown[] => {
      const q = new THREE.Vector3(p.x, threeY(p.y), 0).project(cam);
      ray.setFromCamera(new THREE.Vector2(q.x, q.y), cam);
      return ray.intersectObject(guides.group, true).map((h) => h.object.userData["pickTag"] as unknown);
    };
    const verts = (poly.shape as { verts: Vec2[] }).verts.map((v) => poly.pos.add(v));
    const atCorner = tagsAt(verts[1]!);
    const cornerOrder = atCorner.filter(isGuideTag).map((t) => t.guide).join(",");
    const corner = handleUnder(atCorner);
    const atMid = tagsAt(verts[1]!.add(verts[2]!).mul(0.5));
    const mid = handleUnder(atMid);
    const onEdge = tagsAt(verts[0]!.mul(0.3).add(verts[1]!.mul(0.7)));
    const edge = handleUnder(onEdge);
    const edgeItems = itemsUnder(onEdge, new Set());
    // A synthetic list in the worst order: a model first, the outline, the
    // midpoint, then the corner.
    const listed = handleUnder([{}, guideTag("outline", 7), guideTag("midpoint", 7, 2), guideTag("vertex", 7, 3)]);
    const spawnOnly = itemsUnder([guideTag("spawn", SPAWN_GUIDE_ID), guideTag("vertex", 7, 0), guideTag("light", 9)], new Set());
    guides.dispose();
    out.push({
      name: "visuals: a click at a corner means the corner's handle over its outline, a midpoint over nothing, an edge its item",
      pass:
        atCorner.filter(isGuideTag).some((t) => t.guide === "outline") &&
        corner?.guide === "vertex" &&
        corner.index === 1 &&
        mid?.guide === "midpoint" &&
        mid.index === 1 &&
        edge === null &&
        edgeItems.has(poly.id) &&
        listed?.guide === "vertex" &&
        listed.index === 3 &&
        [...spawnOnly].join(",") === "9",
      detail: `corner list [${cornerOrder}] -> ${JSON.stringify(corner)}, midpoint -> ${JSON.stringify(mid)}, edge -> ${JSON.stringify(edge)} items [${[...edgeItems]}], worst-order list -> ${JSON.stringify(listed)}, items past spawn and handles [${[...spawnOnly]}]`,
    });
  }

  // THE DROP ON SURFACE: the origin lands on the hit point (sim frame, z
  // toward the camera).
  {
    const at = surfacePlacement({ x: 1.25, y: -0.5, z: 0.375 });
    // A float32 face at -0.2 m is written as -0.2, not its interpolation noise.
    const noisy = surfacePlacement({ x: 0, y: 0, z: -0.19999999925494215 });
    const placedOk = at.pos.x === 1.25 && at.pos.y === 0.5 && at.z === 0.375 && noisy.z === -0.2;
    out.push({
      name: "visuals: a drop on a surface stands the origin on the hit",
      pass: placedOk,
      detail: `at ${at.pos.x},${at.pos.y},${at.z}; noisy z ${noisy.z}`,
    });
  }

  // **F**'s box: a light by its source at its own z (not its reach), a
  // collision piece by its outline on the plane.
  {
    const model = modelFromDisk({
      player: { x: 0, y: 0, radius: 20 },
      bodies: [
        { kind: "static", x: 100, y: 0, rot: 0, objects: [{ type: "light", range: 400, z: 60 }] },
        { kind: "static", x: -200, y: 0, rot: 0, objects: [{ type: "collision", shape: { kind: "rect", w: 50, h: 20 } }] },
      ],
    } as RawLevelData);
    const light = model.items.find((i) => i.object === "light")!;
    const wall = model.items.find((i) => i.object === "collision")!;
    const lb = itemsBox([light])!;
    const wb = itemsBox([wall])!;
    const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;
    const ok =
      near(lb.min.x, 1) && near(lb.max.x, 1) && near(lb.min.z, 0.6) && near(lb.max.z, 0.6) &&
      near(wb.min.x, -2.25) && near(wb.max.x, -1.75) && near(wb.min.y, -0.1) && near(wb.max.y, 0.1) &&
      near(wb.min.z, 0) && near(wb.max.z, 0) &&
      itemsBox([]) === null;
    out.push({
      name: "visuals: F frames a light by its source at its z and a collision piece by its outline on the plane",
      pass: ok,
      detail: `light ${JSON.stringify(lb)}, wall ${JSON.stringify(wb)}`,
    });
  }
  return out;
}

// The extrusion's winding and depth. A physics polygon is wound clockwise ON
// SCREEN with y down (see engine/shapes.ts); after the y-negation that is
// counter-clockwise in three's frame, which is the winding `ExtrudeGeometry`
// needs for its front faces to point at +z. Get it wrong and the prop renders
// unlit and inside out - visible, but only as "the materials look broken".
function extrusionGeometry(): CaseResult[] {
  const out: CaseResult[] = [];
  const half = new Vec2(1, 0.5);
  const geo = extrudeOutline({ kind: "rect", half }, { depth: 0.4, bevel: 0 });
  geo.computeBoundingBox();
  const bb = geo.boundingBox!;
  // Centred on the gameplay plane and the authored size, with y negated (a rect
  // is symmetric, so this is about the extent rather than the sign) and the
  // depth split either side of z = 0. Geometry attributes are float32, so the
  // tolerance is float32 epsilon at this magnitude rather than float64's.
  const sizeOk =
    Math.abs(bb.min.x + 1) < F32 &&
    Math.abs(bb.max.x - 1) < F32 &&
    Math.abs(bb.min.y + 0.5) < F32 &&
    Math.abs(bb.max.y - 0.5) < F32 &&
    Math.abs(bb.min.z + 0.2) < F32 &&
    Math.abs(bb.max.z - 0.2) < F32;
  out.push({
    name: "extrude: rect is authored size, centred on the plane",
    pass: sizeOk,
    detail: `bbox (${bb.min.x},${bb.min.y},${bb.min.z}) .. (${bb.max.x},${bb.max.y},${bb.max.z})`,
  });

  // The front cap must face the camera. Its normals are the first thing a wrong
  // winding flips, and a flipped cap is the whole prop in shadow.
  const normals = geo.getAttribute("normal");
  let frontFacing = 0;
  let backFacing = 0;
  const pos = geo.getAttribute("position");
  for (let i = 0; i < normals.count; i++) {
    if (Math.abs(pos.getZ(i) - 0.2) > F32) continue; // front cap only
    if (normals.getZ(i) > 0.9) frontFacing++;
    if (normals.getZ(i) < -0.9) backFacing++;
  }
  out.push({
    name: "extrude: front cap faces +z (toward the camera)",
    pass: frontFacing > 0 && backFacing === 0,
    detail: `${frontFacing} front-facing, ${backFacing} back-facing cap vertices`,
  });

  // A polygon authored in the physics winding must come out the same way up as
  // the rect does: the y-negation is applied to the vertices, so the loop's
  // signed area flips and the outline has to be re-wound for three.
  const tri = extrudeOutline(
    {
      kind: "poly",
      verts: [new Vec2(-1, 1), new Vec2(1, 1), new Vec2(0, -1)],
    },
    { depth: 0.2, bevel: 0 },
  );
  tri.computeBoundingBox();
  const tb = tri.boundingBox!;
  // The apex is at physics y = -1, which is three y = +1: a prop that came out
  // upside down would put it at -1.
  out.push({
    name: "extrude: poly keeps its orientation through the y-negation",
    pass: Math.abs(tb.max.y - 1) < F32 && Math.abs(tb.min.y + 1) < F32,
    detail: `y extent ${tb.min.y} .. ${tb.max.y}`,
  });

  const triNormals = tri.getAttribute("normal");
  const triPos = tri.getAttribute("position");
  let triFront = 0;
  let triBack = 0;
  for (let i = 0; i < triNormals.count; i++) {
    if (Math.abs(triPos.getZ(i) - 0.1) > F32) continue;
    if (triNormals.getZ(i) > 0.9) triFront++;
    if (triNormals.getZ(i) < -0.9) triBack++;
  }
  out.push({
    name: "extrude: poly front cap faces +z",
    pass: triFront > 0 && triBack === 0,
    detail: `${triFront} front-facing, ${triBack} back-facing cap vertices`,
  });

  // A BEVELLED solid must be CONTAINED by the outline it states, and this is the
  // case the two above cannot make: both ask for `bevel: 0`, and the default
  // bevel ran from the outline OUTWARD, so every drawn body stood 2 cm proud of
  // its own shape on all four sides. On a floor that is a slab 2 cm taller than
  // the collision box the ball rests on, seen as the ball sinking into the
  // ground - which no test here could see and no invariant ever will, the sim
  // being entirely correct throughout.
  const broken = extrudeOutline({ kind: "rect", half }, { depth: 0.4 });
  broken.computeBoundingBox();
  const kb = broken.boundingBox!;
  const contained =
    Math.abs(kb.min.x + 1) < F32 &&
    Math.abs(kb.max.x - 1) < F32 &&
    Math.abs(kb.min.y + 0.5) < F32 &&
    Math.abs(kb.max.y - 0.5) < F32 &&
    Math.abs(kb.min.z + 0.2) < F32 &&
    Math.abs(kb.max.z - 0.2) < F32;
  out.push({
    name: "extrude: a bevelled solid is contained by the outline it states",
    pass: contained,
    detail: `bbox (${kb.min.x},${kb.min.y},${kb.min.z}) .. (${kb.max.x},${kb.max.y},${kb.max.z}) for a 2x1x0.4 shape`,
  });

  // A circle extrudes to a disc of the authored radius, not to its bounding box.
  const disc = extrudeOutline({ kind: "circle", radius: 0.35 }, { depth: 0.1, bevel: 0 });
  disc.computeBoundingBox();
  const db = disc.boundingBox!;
  const r = Math.max(db.max.x, db.max.y);
  out.push({
    name: "extrude: circle radius survives",
    pass: Math.abs(r - 0.35) < 2e-3,
    detail: `radius ${r.toFixed(5)} (curve-sampled, so a hair under 0.35)`,
  });

  // ...and an authored circle is drawn as a CYLINDER rather than as that
  // extrusion, which is a different solid only in its shading - so what is
  // checked here is the two things that are not shading: it is the authored
  // radius and the authored depth, both to the surface rather than to a
  // circumscribed box.
  const cyl = cylinderSolid(0.35, 0.1);
  cyl.computeBoundingBox();
  const cb = cyl.boundingBox!;
  const cylOk =
    Math.abs(Math.max(cb.max.x, cb.max.y) - 0.35) < F32 &&
    Math.abs(cb.min.z + 0.05) < F32 &&
    Math.abs(cb.max.z - 0.05) < F32;
  out.push({
    name: "extrude: an authored circle is a cylinder of that radius and depth",
    pass: cylOk,
    detail: `radius ${Math.max(cb.max.x, cb.max.y).toFixed(5)}, z ${cb.min.z.toFixed(5)}..${cb.max.z.toFixed(5)}`,
  });

  // A SIDE WALL'S TEXTURE MUST STAND UP THE WAY THE CAP'S DOES. A texture's own
  // u is horizontal, so a side wall that hands u to the along-edge distance maps
  // the picture's horizontal onto world-vertical on every vertical edge: the
  // left and right returns of a wall - which is most of what an author sees of a
  // pillar or a doorway - draw their brick courses running up the wall instead
  // of across it. It is invisible to every other check here, the solid being the
  // right size, wound the right way and lit correctly throughout.
  const faceUVs = (g: THREE.BufferGeometry, nx: number, ny: number) => {
    const n = g.getAttribute("normal");
    const p = g.getAttribute("position");
    const t = g.getAttribute("uv");
    const hits: { x: number; y: number; z: number; u: number; v: number }[] = [];
    for (let i = 0; i < n.count; i++) {
      if (Math.abs(n.getX(i) - nx) > 1e-3 || Math.abs(n.getY(i) - ny) > 1e-3) continue;
      hits.push({ x: p.getX(i), y: p.getY(i), z: p.getZ(i), u: t.getX(i), v: t.getY(i) });
    }
    return hits;
  };
  // The right return of the 2 x 1 x 0.4 rect: v is world y (upright, and the same
  // number the cap beside it carries), u is the depth.
  const right = faceUVs(geo, 1, 0);
  const uprightOk =
    right.length > 0 && right.every((h) => Math.abs(h.v - h.y) < F32 && Math.abs(h.u - h.z) < F32);
  out.push({
    name: "extrude: a vertical side wall's texture stands up like the cap's",
    pass: uprightOk,
    detail: `${right.length} vertices on +x; ${right.map((h) => `y=${h.y.toFixed(2)} uv=(${h.u.toFixed(2)},${h.v.toFixed(2)})`).join(" ")}`,
  });
  // ...and the top face is the same statement about the other axis: u is world x,
  // so a texture crossing the top edge does not jump.
  const top = faceUVs(geo, 0, 1);
  const topOk =
    top.length > 0 && top.every((h) => Math.abs(h.u - h.x) < F32 && Math.abs(h.v - h.z) < F32);
  out.push({
    name: "extrude: a horizontal side wall's u is world x, continuous with the cap",
    pass: topOk,
    detail: `${top.length} vertices on +y; ${top.map((h) => `x=${h.x.toFixed(2)} uv=(${h.u.toFixed(2)},${h.v.toFixed(2)})`).join(" ")}`,
  });
  // A DIAGONAL EDGE IS MEASURED ALONG ITSELF, which is the half three's own
  // generator gets wrong: it reads u off whichever world axis varies more, so a
  // wall at 45 degrees gets the projected extent rather than the surface it
  // actually has and its texture is squashed by 1/sqrt(2). The triangle's right
  // edge runs (1,-1) to (0,1) in three's frame - 2 units of y across sqrt(5) of
  // surface - so its own axis must span the sqrt(5).
  const slope = faceUVs(tri, 2 / Math.sqrt(5), 1 / Math.sqrt(5));
  const spanV = slope.length
    ? Math.max(...slope.map((h) => h.v)) - Math.min(...slope.map((h) => h.v))
    : 0;
  out.push({
    name: "extrude: a diagonal side wall is tiled by surface travelled, not by extent",
    pass: Math.abs(spanV - Math.sqrt(5)) < F32,
    detail: `v spans ${spanV.toFixed(5)} m over an edge of ${Math.sqrt(5).toFixed(5)} m (projected extent is 2)`,
  });

  // A CHAMFER IS THE CAP UNROLLED, and both halves of that are invisible to
  // every check above - the solid is the authored size, contained by its
  // outline, wound the right way and lit correctly however its rim is tiled.
  //
  // Three lays its bevel out as a quarter-round, and the ring nearest the cap
  // covers most of the arc while advancing almost nothing through z: measuring
  // the rim by depth therefore compressed that band to 37% of its own surface
  // and the band beyond it to 90%, so the rim read as two mismatched stripes
  // smeared round the edge of every bevelled solid in the level.
  // The same 2 x 1 rect with a vertex half way along its top and bottom edges,
  // because a bare rect has no vertex that is not a corner. What the rim does AT
  // a corner is its own question - the outward direction there is the bisector,
  // which is longer than the edge normal by 1/cos of the turn - and what is
  // asserted here is the edge, where the two are the same thing.
  const rim = extrudeOutline(
    {
      kind: "poly",
      verts: [
        new Vec2(-1, -0.5),
        new Vec2(0, -0.5),
        new Vec2(1, -0.5),
        new Vec2(1, 0.5),
        new Vec2(0, 0.5),
        new Vec2(-1, 0.5),
      ],
    },
    { depth: 0.4, bevel: 0.1 },
  );
  const bevel = 0.1;
  const coreHalf = 0.4 / 2 - bevel;
  // The cap ring and the cap's own vertices are the SAME points, so the seam
  // between them is whether they carry the same uv. Zero at the join is what
  // makes the unroll an extension of the cap rather than a second mapping
  // beside it.
  const capPlane = coreHalf + bevel;
  const rp = rim.getAttribute("position");
  const rt = rim.getAttribute("uv");
  const capRing: { x: number; y: number; du: number; dv: number }[] = [];
  for (let i = 0; i < rp.count; i++) {
    if (Math.abs(Math.abs(rp.getZ(i)) - capPlane) > F32) continue;
    capRing.push({
      x: rp.getX(i),
      y: rp.getY(i),
      du: rt.getX(i) - rp.getX(i),
      dv: rt.getY(i) - rp.getY(i),
    });
  }
  const worstSeam = capRing.reduce((m, h) => Math.max(m, Math.abs(h.du), Math.abs(h.dv)), 0);
  out.push({
    name: "extrude: a chamfer carries the cap's texture off the face with no seam",
    pass: capRing.length > 0 && worstSeam < F32,
    detail: `${capRing.length} vertices on the cap plane, worst uv offset from (x, y) ${worstSeam.toExponential(2)} m`,
  });

  // ...and past the join the rim is measured by the ARC it travels rather than
  // by the depth it crosses, which is the half that stops the stretch. Read on
  // the middle of the top edge, away from the corners, where the outward
  // direction is the edge's own normal: `v` there is the cap's own y at the
  // ring, carried outward by the arc swept to reach this point.
  const rn = rim.getAttribute("normal");
  const band: { z: number; v: number; want: number }[] = [];
  for (let i = 0; i < rp.count; i++) {
    const z = rp.getZ(i);
    // On the rim of the top strip, and clear of the corners the bisector turns.
    // A cap's triangles face straight down z and the straight wall's straight
    // along y, so the rim is exactly what lies between the two - which is also
    // what takes the junction ring from the last chamfer quad rather than from
    // the wall quad beside it, those being the two sides of the one seam.
    if (Math.abs(z) < coreHalf - F32) continue;
    if (rn.getY(i) < 0.1 || rn.getY(i) > 0.999) continue;
    if (Math.abs(rp.getX(i)) > F32) continue;
    const phi = Math.acos(Math.min(1, Math.max(0, (Math.abs(z) - coreHalf) / bevel)));
    band.push({ z, v: rt.getY(i), want: half.y - bevel + bevel * phi });
  }
  const worstArc = band.reduce((m, h) => Math.max(m, Math.abs(h.v - h.want)), 0);
  const bandSpan = band.length
    ? Math.max(...band.map((h) => h.v)) - Math.min(...band.map((h) => h.v))
    : 0;
  out.push({
    name: "extrude: a chamfer is tiled by the arc it sweeps, not by the depth it crosses",
    pass: band.length > 0 && worstArc < F32 && Math.abs(bandSpan - (bevel * Math.PI) / 2) < F32,
    detail:
      `${band.length} rim vertices; worst ${worstArc.toExponential(2)} m off the unrolled arc; ` +
      `v spans ${bandSpan.toFixed(5)} m over an arc of ${((bevel * Math.PI) / 2).toFixed(5)} m ` +
      `(the depth it crosses is ${bevel.toFixed(5)})`,
  });
  return out;
}

// A level with every body's frame pushed onto its objects and the body left at
// the origin. It is what makes the round trips below comparable at all: a body's
// transform and its objects' placements are two halves of ONE answer, and the
// editor legitimately re-origins a body onto its first object when it saves. A
// byte comparison would read that as a lost field; this compares the thing that
// actually has to survive, which is where every object ends up.
//
// The numbers are rounded to a micrometre, because the flattening is trigonometry
// and a value that has been through px -> m -> px carries float noise in its last
// bits. A micrometre is four orders below the smallest thing any level authors.
function flattened(data: LevelData): string {
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  return JSON.stringify(
    data.bodies.map((b) => ({
      kind: b.kind,
      color: b.color,
      opacity: b.opacity,
      friction: b.friction,
      bounce: b.bounce,
      launch: b.launch,
      force: b.force,
      // Keys sorted, because two builders that emit the same fields in a
      // different order have not lost anything - and they legitimately do: an
      // object's placement is written where it was authored on one side and
      // where the editor re-derived it on the other.
      objects: b.objects.map((o) => {
        const w = worldPlacement(b, o);
        const flat: Record<string, unknown> = {
          ...o,
          x: round(w.pos.x),
          y: round(w.pos.y),
          rot: round(w.rot),
        };
        return Object.fromEntries(Object.keys(flat).sort().map((k) => [k, flat[k]]));
      }),
    })),
  );
}

// A level in the RETIRED flat form, `visual`s and `backgrounds` and all, is
// folded by `normalizeLevelData` into the level it now is: its collision and
// the lights its glowing visuals threw, and nothing of its look, which is its
// formations' and models' to carry. The fold has to
// be exact both ways - px -> m -> px byte-identical - and it has to leave no
// look behind: a body of pure decoration is gone, and so is the panel list.
function visualRoundTrip(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 20 },
    bodies: [
      {
        kind: "static",
        x: 100,
        y: -250,
        rot: 0.3,
        shape: { kind: "rect", w: 400, h: 60 },
        visual: {
          kind: "mesh",
          mesh: "rock-a",
          offsetX: 12,
          offsetY: -8,
          offsetZ: 35,
          rotX: 0.2,
          rotY: -1.1,
          rotZ: 0.75,
          scale: 1.4,
          depth: 90,
          texture: "stone",
          tileScale: 2,
          tileOffsetX: 25,
          tileOffsetY: -40,
          bevel: 3,
          emissive: "#ff8844",
          emissiveIntensity: 2.5,
          emissiveRange: 480,
          emissiveFlicker: 0.35,
          emissiveTexture: "furnace",
          emissiveDirX: 0.3,
          emissiveDirY: -1,
          emissiveDirZ: -0.2,
          emissiveAngle: 32,
          emissivePenumbra: 0.25,
          emissiveShadow: true,
        },
      },
      { kind: "rigid", x: 0, y: 0, rot: 0, shape: { kind: "circle", r: 25 }, visual: { kind: "none" } },
      // Decoration, in the form it is authored in now...
      {
        kind: "static",
        collision: false,
        x: -400,
        y: 120,
        rot: 0,
        shape: { kind: "rect", w: 900, h: 600 },
        visual: { offsetZ: -600, depth: 20, texture: "quarry-stone", tileScale: 0.5 },
      },
    ],
    // ...and in the retired one, which `normalizeLevelData` folds into the list
    // above. Both round trips run through that gate, so a migration that lost a
    // field would show up here as the trip not being byte-identical.
    backgrounds: [
      {
        x: 900,
        y: 120,
        rot: 0.2,
        shape: { kind: "rect", w: 400, h: 300 },
        group: "g7",
        visual: { offsetZ: -300 },
      },
    ],
  };
  // Compared against the SAME builder run at factor 1 rather than against the
  // authored literal: `scaleLevelData` rebuilds objects field by field, so it
  // also fixes their key order, and a key-order difference is not a lost field.
  // What is being asserted is that every value survives the trip.
  // The way back is the conversion alone (`scaleNormalized`, the tree with it):
  // the level is through the gate already, and the look is in its tree, not
  // in the bodies a second trip through the gate would rebuild it from.
  const a = flattened(scaleLevelData(authored, 1));
  const b = flattened(scaleNormalized(scaleLevelData(authored, PX), PIXELS_PER_METER));
  const inMetres = scaleLevelData(authored, PX);
  const kinds = inMetres.bodies.map((body) => body.objects.map((o) => o.type).join("+"));
  // The derived light is the look, so it is in the tree, not the sim's bodies.
  const derivedLights = lookNodes(inMetres.tree ?? []).filter((p) => p.node.type === "Light3D").length;
  const lookless =
    kinds.join(",") === "collision,collision" &&
    derivedLights === 1 &&
    inMetres.bodies.every((body) => body.objects.every((o) => (o.type as string) !== "geometry"));
  return [
    {
      name: "level format: a legacy level round-trips px -> m -> px",
      pass: a === b,
      detail: a === b ? "byte-identical" : `\n  authored ${a}\n  round    ${b}`,
    },
    {
      name: "level format: a legacy level keeps its collision and its derived light, and nothing of its look",
      pass: lookless,
      detail: `bodies ${JSON.stringify(kinds)}, lights in the tree ${derivedLights}`,
    },
  ];
}

// The editor is the other round trip, and the one that actually runs: it
// rewrites the whole file every 750 ms while a level is open, so a field it
// drops is a field that is gone from disk before anyone notices it was read.
// `modelFromDisk`/`modelToFlatDisk` go through `EdItem`, which is a different shape
// from `LevelBodyData` entirely, so the format round trip above says nothing
// about this one.
function editorRoundTrip(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 20 },
    bodies: [
      {
        kind: "static",
        x: 100,
        y: -250,
        rot: 0.3,
        color: "#555555",
        opacity: 0.5,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 400, h: 60 }, material: "stone", thickness: 30 }],
      },
      // A water body's slab (`waterZ`, `waterDepth`)...
      {
        kind: "water",
        x: 0,
        y: 300,
        rot: 0,
        color: "#555555",
        opacity: 0.5,
        friction: 1,
        flow: 150,
        drag: 5,
        waterZ: 25,
        waterDepth: 150,
        objects: [{ type: "collision", shape: { kind: "rect", w: 600, h: 40 } }],
      },
      // ...and a conveyor's band (`BeltLook`): the two looks the game still
      // draws, so the two the level still carries.
      {
        kind: "static",
        x: 900,
        y: 0,
        rot: 0,
        color: "#555555",
        opacity: 0.5,
        friction: 1,
        objects: [
          {
            type: "collision",
            shape: {
              kind: "belt",
              wheels: [{ x: 0, y: 0, r: 20 }, { x: 300, y: 0, r: 20 }],
              thickness: 6,
              speed: 120,
              width: 40,
              texture: "rubber",
              color: "#34373d",
              tileScale: 0.5,
            },
          },
        ],
      },
    ],
  };
  const back = modelToFlatDisk(modelFromDisk(authored));
  // Both sides flattened, which fixes key order AND absorbs the body frame the
  // editor gives each body on the way out: what is being asserted is that every
  // value survives the trip and every object ends up where it started, not that
  // two builders chose the same origin to measure from.
  const a = flattened(scaleLevelData(authored, 1));
  const b = flattened(scaleLevelData(back, 1));
  const water = back.bodies[1]!;
  const band = back.bodies[2]!.objects[0]!;
  const belt = band.type === "collision" && band.shape.kind === "belt" ? band.shape : null;
  const looksKept =
    water.waterZ === 25 &&
    water.waterDepth === 150 &&
    belt?.width === 40 &&
    belt.texture === "rubber" &&
    belt.color === "#34373d" &&
    belt.tileScale === 0.5;
  // A shape DRAWN in the editor is a collision object and nothing else, and this
  // is the trip that has to leave it that way: draw, save, reopen. Both halves
  // could undo it independently - the save could invent a look, the load could
  // migrate one in - so it is checked where they meet. A CURRENT-format level:
  // one saved before debug geometry is switched on by design
  // (`withDebugFromGreybox`, asserted with the debug geometry).
  const drawn: RawLevelData = {
    format: LEVEL_FORMAT,
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 0,
        rot: 0,
        color: "#555555",
        opacity: 0.5,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 80, h: 80 } }],
      },
    ],
  };
  const reopenedModel = modelFromDisk(drawn);
  const reopened = modelToFlatDisk(reopenedModel);
  // A look is the tree's, not the body's, so "invented a look" is a look node
  // anywhere in the saved tree.
  const lookWritten = lookNodes(modelToDisk(reopenedModel).nodes).map((p) => p.node.type);
  const stayedBare =
    JSON.stringify(reopened.bodies[0]!.objects) ===
      JSON.stringify([{ type: "collision", shape: { kind: "rect", w: 80, h: 80 } }]) && lookWritten.length === 0;

  return [
    {
      name: "editor: a level saves back byte-identical",
      pass: a === b,
      detail: a === b ? "byte-identical" : `\n  authored ${a}\n  saved    ${b}`,
    },
    {
      name: "editor: a water body's slab and a belt's band survive a save",
      pass: looksKept,
      detail: `water ${JSON.stringify({ z: water.waterZ, depth: water.waterDepth })}, belt ${JSON.stringify(belt)}`,
    },
    {
      name: "editor: a drawn collision shape survives a save and reopen still bare",
      pass: stayedBare,
      detail: stayedBare
        ? "one collision object, nothing added"
        : `wrote ${JSON.stringify(reopened.bodies[0]!.objects)}`,
    },
  ];
}

// TRANSFORMING A SELECTION AS ONE ARRANGEMENT (`selectionCentre`,
// `captureGroupPose`, `placeGroup`) - what the editor's gizmo writes when more
// than one thing is selected.
//
// None of it can be seen in a picture, and two of the three claims are the kind
// that look fine for one drag and are wrong by the tenth.
//
// The centre has to be a fixed point of its own rotation, or the handles walk
// away from the selection a turn at a time. The transform has to be measured
// from the pose the gesture STARTED in, because a drag re-applies its whole
// displacement on every pointer move - a delta-per-move reads identically for
// one move and accumulates the snap grid's rounding over a slow drag. And a
// body's frame may move only when the whole body moves, which is the rule every
// other group edit in the editor follows and the one a new writer of placements
// is most likely to miss.
function groupTransform(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      // Two bodies of one object...
      { kind: "static", x: -200, y: 0, rot: 0, shape: { kind: "rect", w: 100, h: 100 } },
      { kind: "static", x: 200, y: 0, rot: 0, shape: { kind: "rect", w: 100, h: 100 } },
      // ...and a compound one, whose frame is the thing a half-selection must
      // not move.
      {
        kind: "static",
        x: 0,
        y: 400,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 100, h: 100 } },
          { type: "collision", x: 150, shape: { kind: "rect", w: 100, h: 100 } },
        ],
      },
    ],
  };
  const fresh = (): EdModel => {
    // A body's frame is its node's own placement, so there is nothing to
    // write down before an edit.
    return modelFromDisk(authored);
  };
  const near = (a: number, b: number, tol = 1e-9): boolean => Math.abs(a - b) <= tol;

  // A TURN LEAVES THE CENTRE WHERE IT WAS. The mean of a set of points turned
  // about their own mean is that same mean - which is the whole reason the
  // centre is a mean and not the middle of a bounding box, the box of a turned
  // arrangement being a different box.
  const turning = fresh();
  const turned = turning.items;
  const centre0 = selectionCentre(turned);
  placeGroup(turning, turned, captureGroupPose(turning, turned, centre0), Vec2.ZERO, 0.7);
  const centre1 = selectionCentre(turning.items);
  const centreHeld = near(centre0.x, centre1.x) && near(centre0.y, centre1.y);

  // ...and it is a TURN: every member swings about that centre and takes its own
  // angle with it, which is what makes an arrangement keep its shape.
  const before = fresh();
  const list = before.items;
  const centre = selectionCentre(list);
  const was = list.map((i) => ({ id: i.id, pos: i.pos, rot: i.rot }));
  placeGroup(before, list, captureGroupPose(before, list, centre), Vec2.ZERO, 0.7);
  const swung = was.every((w) => {
    const now = before.items.find((i) => i.id === w.id)!;
    const want = centre.add(w.pos.sub(centre).rotated(0.7));
    return near(now.pos.x, want.x) && near(now.pos.y, want.y) && near(now.rot, w.rot + 0.7);
  });

  // MEASURED FROM THE SNAPSHOT. A drag applies its whole displacement every
  // pointer move, so the second apply against one base must land where the
  // second displacement says and not where the two of them add up to.
  const dragging = fresh();
  const dragged = dragging.items;
  const start = dragged.map((i) => ({ id: i.id, pos: i.pos }));
  const pose = captureGroupPose(dragging, dragged, selectionCentre(dragged));
  placeGroup(dragging, dragged, pose, new Vec2(1, 0), 0);
  placeGroup(dragging, dragged, pose, new Vec2(3, -2), 0);
  const fromBase = start.every((s) => {
    const now = dragging.items.find((i) => i.id === s.id)!;
    return near(now.pos.x, s.pos.x + 3) && near(now.pos.y, s.pos.y - 2);
  });

  // THE BODY FRAME MOVES WITH THE WHOLE BODY AND NOT WITH A PIECE OF IT. Both
  // halves asserted on the same compound body, since the bug is that the rule
  // holds in one direction only.
  // Ids are minted per model (`newBodyId` is a running counter), so the compound
  // body is found inside each model rather than carried between two of them.
  const compoundOf = (m: EdModel): string =>
    [...new Set(m.items.map((i) => i.unit))].find((id) => bodyMembers(m.items, id).length > 1)!;

  const whole = fresh();
  const members = bodyMembers(whole.items, compoundOf(whole));
  const frameWas = bodyFrameOf(whole, compoundOf(whole));
  placeGroup(whole, members, captureGroupPose(whole, members, selectionCentre(members)), new Vec2(2, 0), 0);
  const frameMoved = near(bodyFrameOf(whole, compoundOf(whole)).pos.x, frameWas.pos.x + 2);

  const part = fresh();
  const partId = compoundOf(part);
  const half = [bodyMembers(part.items, partId)[0]!];
  const partFrameWas = bodyFrameOf(part, partId);
  const memberWas = half[0]!.pos;
  placeGroup(part, half, captureGroupPose(part, half, selectionCentre(half)), new Vec2(2, 0), 0);
  const frameStayed =
    near(bodyFrameOf(part, partId).pos.x, partFrameWas.pos.x) &&
    near(half[0]!.pos.x, memberWas.x + 2);

  return [
    {
      name: "editor: a selection turns about a centre the turn does not move",
      pass: centreHeld,
      detail: `centre (${centre0.x.toFixed(6)}, ${centre0.y.toFixed(6)}) -> (${centre1.x.toFixed(6)}, ${centre1.y.toFixed(6)})`,
    },
    {
      name: "editor: a group turn swings every member about that centre and turns it with it",
      pass: swung,
      detail: swung ? `${was.length} members` : "a member did not land on the turned placement",
    },
    {
      name: "editor: a group drag is measured from the pose the drag began in",
      pass: fromBase,
      detail: fromBase ? "two applies against one base land on the second" : "the two displacements accumulated",
    },
    {
      name: "editor: a body moves its frame only when the whole body is in the selection",
      pass: frameMoved && frameStayed,
      detail: `whole body ${frameMoved ? "carried" : "LEFT"} its frame, a piece of one ${frameStayed ? "left it alone" : "MOVED it"}`,
    },
  ];
}

// A CORNER EDIT MOVES THE CORNER AND NOTHING ELSE.
//
// `setPolyVerts` used to re-centre the loop on its area centroid and shift the
// item's `pos` to compensate, which kept a polygon item's origin its own centre
// of mass. Nothing visibly moved in the shape being dragged - and everything
// else in its body did: the polygon's placement inside the body slid by the
// centroid's own motion, so the numbers the inspector shows for it walked away
// from zero, and a `matchCollision` prop, which copies the collision object's
// PLACEMENT as well as its outline, walked across the level with them. Fitting a
// collision outline to the mesh it is being fitted TO moved the mesh, which is
// the one thing that edit must not do.
//
// The other half is what the re-centring was FOR: the editor's idea of where a
// body turns (`bodyCentroid`) has to be the point the build mounts it at
// (`mountPieces`), or the canvas draws a body rotating about a point the sim
// does not have. With the origin free that answer comes off the outline
// (`shapeCentre`) instead of off `pos`, so both halves are asserted together -
// nothing moved, and the centre of mass is still right where it was.
function vertexEditMoves(): CaseResult[] {
  const square = [
    { x: -60, y: -60 },
    { x: 60, y: -60 },
    { x: 60, y: 60 },
    { x: -60, y: 60 },
  ];
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 300,
        y: -100,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "poly", verts: square } },
          // Another object at its own offset in the body, which a placement
          // copy would drag off it.
          { type: "light", x: 200, z: 30 },
        ],
      },
    ],
  };
  const model = modelFromDisk(authored);
  const poly = model.items.find((i) => i.object === "collision")!;
  const lamp = model.items.find((i) => i.object === "light")!;
  const lampBefore = lamp.pos.clone();

  // The drag: one corner out by a metre and a half in each axis, written the way
  // every vertex gesture writes one.
  if (poly.shape.kind !== "poly") return [{ name: "editor: vertex edit", pass: false, detail: "not a polygon" }];
  const pulled = poly.shape.verts[0]!.add(new Vec2(-1.5, -1.5));
  const moved = setPolyVerts(
    poly,
    poly.shape.verts.map((v, i) => (i === 0 ? pulled : v)),
  );

  const saved = modelToFlatDisk(model).bodies[0]!;
  const collision = saved.objects.find(isCollisionObject)!;
  // The lamp is the look, so it is read from the saved tree: a `Light3D`
  // node's own x, y are its placement in its parent's frame, which on a body
  // is the body's, the frame the flat fixture authored it in.
  const light = lookNodes(modelToDisk(model).nodes).find((p) => p.node.type === "Light3D")!.node as LightNode;
  // An absent x/y IS zero on disk, which is what "it never moved" looks like
  // here - the body's own origin included.
  const still =
    saved.x === 300 &&
    saved.y === -100 &&
    (collision.x ?? 0) === 0 &&
    (collision.y ?? 0) === 0 &&
    (light.x ?? 0) === 200 &&
    (light.y ?? 0) === 0 &&
    lamp.pos.distanceTo(lampBefore) === 0;
  // ...and the corner really is where it was dragged, or "nothing moved" is a
  // case that passes on an edit that did not happen.
  const dragged =
    moved && poly.shape.kind === "poly" && poly.shape.verts[0]!.distanceTo(pulled) === 0;

  // The centre of mass, now that the origin is not it: the loop runs from -7.5 m
  // to 0.6 m in each axis about an origin that stayed at the body's own.
  const world = new World();
  const built = buildLevelBodies(world, scaleLevelData(modelToFlatDisk(model), PX), () => {});
  const engine = built.bodies[0]!.body!;
  const centroid = bodyCentroid(bodyMembers(model.items, poly.unit));
  const agrees = centroid.distanceTo(engine.globalPosition) < 1e-9;
  const offOrigin = centroid.distanceTo(poly.pos) > 0.1;

  return [
    {
      name: "editor: a corner drag moves neither its own object nor anything else in the body",
      pass: still,
      detail: still
        ? "body, collision and light all where they were authored"
        : `body (${saved.x}, ${saved.y}), collision (${collision.x ?? 0}, ${collision.y ?? 0}), light (${light.x ?? 0}, ${light.y ?? 0})`,
    },
    {
      name: "editor: the dragged corner lands exactly where it was put",
      pass: dragged,
      detail: dragged
        ? "corner at the drag's own point, loop accepted"
        : `accepted ${moved}, corner ${JSON.stringify(poly.shape.kind === "poly" ? poly.shape.verts[0] : null)}`,
    },
    {
      name: "editor: the body's centre of mass is still the point the build mounts it at",
      pass: agrees && offOrigin,
      detail:
        agrees && offOrigin
          ? `centre of mass ${centroid.distanceTo(poly.pos).toFixed(3)} m off the origin, and the engine agrees`
          : `editor (${centroid.x.toFixed(3)}, ${centroid.y.toFixed(3)}) vs engine (${engine.globalPosition.x.toFixed(3)}, ${engine.globalPosition.y.toFixed(3)})`,
    },
  ];
}

// WHAT A 3D PICK ANSWERS WITH. The editor selects what the scene draws by
// raycasting it rather than by testing an outline on the gameplay plane, and the
// whole chain from a mesh under the pointer back to a row in the outliner is:
// the drawn piece carries the authored object it was built from (`BodyVisual`'s
// pick tag - a collision object, whose debug geometry it is), and `toLevelData`
// is the only thing that knows which ITEM wrote that object. The look (a lamp,
// a model, a decoration) is not in the flat level at all: it is drawn from the
// tree and answers a pick with its node's id, which is an item's `node`.
//
// That second half is what is asserted here, because it is the half that can
// break silently. `toLevelData` writes one scene object per item, in item order,
// and a future edit that skips one, writes two, or reorders them leaves a level
// that saves, loads and renders exactly as before while every click past the
// mistake selects the wrong thing - or nothing. The lamp in the fixture sits
// between the pieces, so an index that still counted it would be off by one.
function pickIndex(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      // A compound body with three pieces of three sizes and a light: the case
      // where an object's place in its body is the only thing telling them
      // apart.
      {
        kind: "static",
        x: 0,
        y: 0,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 80, h: 80 } },
          { type: "light", x: 60 },
          { type: "collision", x: 120, shape: { kind: "rect", w: 40, h: 40 } },
          { type: "collision", x: 240, shape: { kind: "rect", w: 20, h: 20 } },
        ],
      },
      { kind: "static", x: 400, y: -200, rot: 0.4, objects: [{ type: "collision", shape: { kind: "circle", r: 30 } }] },
    ],
  };
  const model = modelFromDisk(authored);
  const itemOf = new Map<SceneObjectData, number>();
  const data = toLevelData(model, itemOf);
  const items = new Map(model.items.map((i) => [i.id, i]));

  const written = data.bodies.reduce((n, b) => n + b.objects.length, 0);
  const missed = data.bodies.flatMap((b) => b.objects).filter((o) => !itemOf.has(o));
  // ...and every piece of the look drawn from the tree names its item by node.
  const looks = lookNodes(data.tree ?? []);
  const lookMissed = looks.filter((p) => !model.items.some((i) => i.node === p.node.id));

  // Every collision object resolves to the collision item that authored it, told
  // apart by its size - a mapping that is off by one still answers with a
  // collision item, and only the outline says which.
  const size = (shape: { kind: string; w?: number; r?: number }): number => shape.w ?? (shape.r ?? 0) * 2;
  const wrong: string[] = [];
  for (const o of data.bodies.flatMap((b) => b.objects).filter(isCollisionObject)) {
    const id = itemOf.get(o);
    const item = id === undefined ? undefined : items.get(id);
    const want = size(o.shape as { kind: string; w?: number; r?: number });
    const got = item?.object === "collision" ? Math.round(itemBounds(item).max.x * 1e6 - itemBounds(item).min.x * 1e6) / 1e6 : NaN;
    if (Math.abs(got - want) < 1e-9) continue;
    wrong.push(`${want} m -> ${item ? `#${item.id} ${item.object} ${got} m` : "nothing"}`);
  }

  return [
    {
      name: "pick: every scene object written names the item that wrote it",
      pass: missed.length === 0 && itemOf.size === written && looks.length === 1 && lookMissed.length === 0,
      detail:
        missed.length === 0 && itemOf.size === written && looks.length === 1 && lookMissed.length === 0
          ? `${written} objects, ${itemOf.size} indexed; the lamp's node names its item`
          : `${missed.length} of ${written} unindexed (${itemOf.size} indexed); ${lookMissed.length} of ${looks.length} look node(s) name no item`,
    },
    {
      name: "pick: a collision object resolves to the collision item that authored it",
      pass: wrong.length === 0,
      detail: wrong.length === 0 ? "4 pieces, each its own item" : wrong.join("; "),
    },
  ];
}

// Which surface a name resolves to, and at what tiling scale. Pure arithmetic
// over the two manifests, which is why it can live in this suite at all - there
// is no canvas here and no GPU, so the materials themselves cannot be built.
//
// What it is guarding is the ONE namespace. A level names a surface; whether
// that surface is a downloaded set of maps or a few hundred bytes of generated
// noise is `assets.ts`'s answer, and the point of the arrangement is that
// dressing a level in authored textures is adding manifest entries rather than
// re-authoring every body that named the material. Get the precedence backwards
// and every level goes on wearing noise while the downloaded maps sit unused -
// which looks like nothing at all, since the generated surfaces are perfectly
// presentable.
function surfaceResolution(): CaseResult[] {
  const key = "test-quarry-stone";
  // The manifest is a plain record and this is the only way to exercise a
  // resolution rule with an empty one. Removed again below, so no other case
  // (and no build) can see it.
  TEXTURE_ASSETS[key] = {
    maps: { base: { file: "/textures/x-base.webp", sha256: "0", bytes: 1 } },
    tile: 2.5,
    source: "test",
    author: "test",
    license: "test",
  };
  try {
    const checks: Array<[string, boolean, string]> = [
      [
        "an authored set resolves to itself",
        surfaceName(key) === key,
        surfaceName(key),
      ],
      [
        "a material name still resolves to its generated surface",
        surfaceName("stone") === "stone",
        surfaceName("stone"),
      ],
      [
        "an unknown name falls back rather than vanishing",
        surfaceName("no-such-surface") === DEFAULT_TEXTURE,
        surfaceName("no-such-surface"),
      ],
      // The flat fill is IN the namespace rather than beside it, so it has to
      // survive the same resolution every other key goes through - and it must
      // not be swallowed by the unknown-name fallback above, which would draw a
      // wooden wall where the level asked for a block of colour.
      [
        "the solid fill resolves to itself rather than to the fallback",
        surfaceName(SOLID_SURFACE) === SOLID_SURFACE && isSolidSurface(surfaceName(SOLID_SURFACE)),
        surfaceName(SOLID_SURFACE),
      ],
      [
        "a solid fill has nothing to tile",
        surfaceTile(SOLID_SURFACE) === 1 && tileMetres(SOLID_SURFACE, 4) === 4,
        `${surfaceTile(SOLID_SURFACE)} m`,
      ],
      [
        "two colours of flat fill are two materials",
        surfaceKey({ texture: SOLID_SURFACE, color: "#ff0000" }) !==
          surfaceKey({ texture: SOLID_SURFACE, color: "#00ff00" }),
        surfaceKey({ texture: SOLID_SURFACE, color: "#ff0000" }),
      ],
      [
        "an authored set's tile is its own",
        surfaceTile(key) === 2.5,
        `${surfaceTile(key)} m`,
      ],
      [
        "a generated set's tile is the table's",
        surfaceTile("stone") === TEXTURE_SETS.stone.tile,
        `${surfaceTile("stone")} m`,
      ],
      [
        "life size is the texture's own size, whatever the texture",
        tileMetres(key) === 2.5 && tileMetres("stone") === TEXTURE_SETS.stone.tile,
        `${tileMetres(key)} m / ${tileMetres("stone")} m`,
      ],
      [
        "a tile scale multiplies that rather than replacing it",
        tileMetres(key, 2) === 5 && tileMetres(key, 0.5) === 1.25 && tileMetres(key, null) === 2.5,
        `x2 -> ${tileMetres(key, 2)} m, x0.5 -> ${tileMetres(key, 0.5)} m`,
      ],
      [
        "only the map slots a set actually carries are enumerated",
        textureMaps(TEXTURE_ASSETS[key]!).length === 1,
        `${textureMaps(TEXTURE_ASSETS[key]!).length} map(s)`,
      ],
    ];
    return checks.map(([name, pass, detail]) => ({
      name: `surfaces: ${name}`,
      pass,
      detail,
    }));
  } finally {
    delete TEXTURE_ASSETS[key];
  }
}

// The level's own lights. Two round trips and one thing neither can see.
//
// `intensity` is the trap and it is the reason this case exists at all. Every
// other number on a light is a length and converts between the file's pixels
// and the sim's metres; a point light's brightness is candela, which is an
// irradiance times a distance SQUARED, so a field converted with the rest would
// have to be converted as the square of the factor. It is defined against the
// sim's metres and passes through untouched instead - and a round trip cannot
// tell that apart from scaling it by the factor and back, exactly as it cannot
// for `tileScale`, so it is asserted one way.
function lightRoundTrip(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 20 },
    // Carries the fields the editor always writes back, so this case is about
    // the lights alone rather than about the body defaults (which
    // `editorRoundTrip` already covers).
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 0,
        rot: 0,
        shape: { kind: "rect", w: 100, h: 100 },
        color: "#555555",
        opacity: 0.5,
        friction: 1,
      },
    ],
    lights: [
      // Every field an authored light has, so a dropped one shows up as the trip
      // not being byte-identical.
      {
        kind: "spot",
        x: 240,
        y: -180,
        z: 60,
        color: "#ffcc88",
        intensity: 22,
        range: 750,
        angle: 24,
        penumbra: 0.6,
        dirX: 0.2,
        // Deliberately NOT the default 1: the editor writes back only what
        // differs from a default, so a field authored at its default is
        // legitimately dropped and would make this case about that instead.
        dirY: 0.8,
        dirZ: -0.3,
        castShadow: true,
        // 30 rather than 35 because the assertion below compares the scaled
        // value exactly, and 35 px picks up a last-ulp residue through `* PX`.
        shadowNear: 30,
        flicker: 0.35,
      },
      // ...and one carrying nothing but a position, which must come back that
      // way rather than filled out with the defaults it was drawn at.
      { x: -400, y: 60 },
    ],
  };
  // Back by the conversion alone (`scaleNormalized`): the lamps are the
  // look, in the tree a second trip through the gate would not rebuild.
  const a = JSON.stringify(scaleLevelData(authored, 1));
  const b = JSON.stringify(scaleNormalized(scaleLevelData(authored, PX), PIXELS_PER_METER));

  const inMetres = scaleLevelData(authored, PX);
  // The retired top-level light list migrates to a lamp with no body above it,
  // which is what a light with no visible source is: a `Light3D` node of the
  // level's tree (the look is not the sim's, so not in its bodies).
  const litPlaced = lookNodes(inMetres.tree ?? []).find((p) => p.node.type === "Light3D")!;
  const lit = litPlaced.node as LightNode;
  // The lengths converted, the candela did not. `shadowNear` is a length like
  // `range` - the shadow camera's near plane - and forgetting its line in
  // `scaleObject` is silent everywhere else: the light still lights, and the
  // near plane is simply a hundred times too deep.
  const scaled =
    lit.range === 7.5 && lit.z === 0.6 && Math.abs(litPlaced.world.t[0] - 2.4) < 1e-12 && lit.shadowNear === 0.3;
  const unscaled = lit.intensity === 22 && lit.angle === 24 && lit.penumbra === 0.6;

  // The environment block rides along, and this is the sharp half of the case.
  // The editor rewrites the whole file every 750 ms while a level is open, so a
  // block it does not carry is DELETED from disk the first time the level is
  // opened - and nothing about that is visible in the editor, since the scene is
  // rebuilt from the model and goes on looking however the model says. It showed
  // up as an authored `sunIntensity: 0` sewer being sunlit again on the next
  // game load, with no edit having been made.
  const withEnv: RawLevelData = {
    ...authored,
    environment: { sunIntensity: 0, envIntensity: 0.1, backgroundColor: "#080a0f" },
  };
  const envBack = modelToFlatDisk(modelFromDisk(withEnv));
  const envKept = JSON.stringify(envBack.environment) === JSON.stringify(withEnv.environment);

  const back = modelToFlatDisk(modelFromDisk(authored));
  // The lamps are the look, so the save is compared as the tree: every lamp's
  // fields as written, at its world placement (keys sorted, placement rounded,
  // as `flattened` does for the bodies), so a lamp the editor files under a
  // different parent has not changed, and a dropped field has.
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  const lamps = (nodes: readonly LevelNode[]): string =>
    JSON.stringify(
      lookNodes(nodes)
        .filter((p) => p.node.type === "Light3D")
        .map((p) => {
          const { x: _x, y: _y, rot: _r, ...fields } = p.node as LightNode;
          const w = poseOfFrame(p.world);
          const flat: Record<string, unknown> = { ...fields, x: round(w.x), y: round(w.y), rot: round(w.rot) };
          return Object.fromEntries(Object.keys(flat).sort().map((k) => [k, flat[k]]));
        }),
    );
  const ea = flattened(scaleLevelData(authored, 1)) + lamps(loadLevelTree(authored).nodes);
  const eb = flattened(scaleLevelData(back, 1)) + lamps(modelToDisk(modelFromDisk(authored)).nodes);
  // A level with no lights must gain no `lights` key, or every level authored
  // before the field stops being byte-identical the first time it is opened.
  // A level with no lights must gain none, which now means no `Light3D` node
  // in the saved tree rather than an absent top-level key.
  const none = !lookNodes(modelToDisk(modelFromDisk({ ...authored, lights: undefined })).nodes).some(
    (p) => p.node.type === "Light3D",
  );

  return [
    {
      name: "level format: lights round-trip px -> m -> px",
      pass: a === b,
      detail: a === b ? "byte-identical" : `\n  authored ${a}\n  round    ${b}`,
    },
    {
      name: "level format: a light's lengths scale and its intensity does not",
      pass: scaled && unscaled,
      detail:
        scaled && unscaled
          ? "range/z/x in metres, intensity in candela"
          : `range ${lit.range}, z ${lit.z}, x ${litPlaced.world.t[0]}, intensity ${lit.intensity}, angle ${lit.angle}`,
    },
    {
      name: "editor: a level with lights saves back byte-identical",
      pass: ea === eb,
      detail: ea === eb ? "byte-identical" : `\n  authored ${ea}\n  saved    ${eb}`,
    },
    {
      name: "editor: a level with no lights gains none",
      pass: none,
      detail: none ? "no light object written" : "wrote a light nobody authored",
    },
    {
      name: "editor: a level's environment block survives a save",
      pass: envKept,
      detail: envKept ? "carried verbatim" : `became ${JSON.stringify(envBack.environment)}`,
    },
    ...planeReach(),
    ...fogBand(),
    ...fogRegionCases(),
    ...skyBand(),
    {
      name: "editor: a level with no environment gains none",
      pass: back.environment === undefined,
      detail:
        back.environment === undefined
          ? "no `environment` key written"
          : `wrote ${JSON.stringify(back.environment)}`,
    },
  ];
}

// How far a light reaches ON the gameplay plane, which is what the editor draws
// its ring at. The authored `range` is a sphere's radius and the level is a
// plane through it, so the two agree only for a lamp sitting exactly on the
// plane - and a lamp further off than it reaches lights the level not at all.
//
// It is asserted because `z` is otherwise invisible: a light has no geometry, so
// nothing on the 2D canvas moves when it is authored, and the ring is the only
// feedback the field has.
function planeReach(): CaseResult[] {
  const lit = (range: number, z: number): EdItem => {
    const item = modelFromDisk({
      player: { x: 0, y: 0, radius: 20 },
      bodies: [{ kind: "static", x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 10, h: 10 } }],
      lights: [{ x: 0, y: 0, range, z }],
    }).items.find((i) => i.object === "light")!;
    return item;
  };
  const near = lightPlaneReach(lit(500, 300)); // 5 m sphere, 3 m off: 3-4-5
  const on = lightPlaneReach(lit(500, 0));
  const past = lightPlaneReach(lit(500, 700));
  const exact = lightPlaneReach(lit(500, 500));
  const ok =
    Math.abs(near - 4) < 1e-9 &&
    Math.abs(on - 5) < 1e-9 &&
    past === 0 &&
    exact === 0;
  return [
    {
      name: "editor: a light's reach on the plane shrinks with z, and can reach nothing",
      pass: ok,
      detail: ok
        ? "5 m reach: 5 m on the plane at z 0, 4 m at z 3, none at z >= 5"
        : `on ${on}, near ${near}, exact ${exact}, past ${past}`,
    },
  ];
}

// Fog is authored as a FRACTION at a fixed distance and drawn as an exponential
// falloff from the camera, so the two ends of that translation are the whole
// feature and neither is visible in a picture: a fog measured over the wrong
// distance, or one that does not actually thicken with depth, still renders a
// perfectly plausible hazy scene - just not the one that was authored.
//
// Asserted rather than eyeballed for the same reason the light's plane reach is,
// and it is pure arithmetic, so it needs no GPU and no canvas.
function fogBand(): CaseResult[] {
  // What a surface actually receives at distance `z`, which is three.js's own
  // `FogExp2` law: the fraction of the surface the air has replaced.
  const received = (amount: number, z = FOG_REFERENCE_DISTANCE): number =>
    1 - Math.exp(-((fogDensity(amount) * z) ** 2));
  // The round trip the authored number promises: at the reference distance, the
  // fog IS the amount.
  const honoured = [0.1, 0.25, 0.5, 0.9].every(
    (a) => Math.abs(received(a) - a) < 1e-9,
  );
  // ...and the thing the author asked for: further away is foggier, nearer is
  // clearer, monotonically, with none of it at the camera itself.
  const near = received(0.2, 5);
  const mid = received(0.2, FOG_REFERENCE_DISTANCE);
  const far = received(0.2, 40);
  const ramp = received(0.2, 0) === 0 && near < mid && mid < far && far < 1;
  // A dimensionless fraction must pass through the px <-> m conversion
  // untouched, exactly as the colours and the sun direction do - it is the trap
  // the block's own comment names, and a round trip cannot see a value scaled
  // one way and back, so it is asserted one way.
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 20 },
    bodies: [{ kind: "static", x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 10, h: 10 } }],
    environment: { fogAmount: 0.25, fogColor: "#2b2f36" },
  };
  // Wherever the gate puts it: the level-wide block, or (since fog belongs
  // to the regions) the region a level-wide fog is carried into.
  const scaledLevel = scaleLevelData(authored, PX);
  const region = scaledLevel.fogRegions?.length === 1 ? scaledLevel.fogRegions[0] : undefined;
  const converted = {
    fogAmount: scaledLevel.environment?.fogAmount ?? region?.amount,
    fogColor: scaledLevel.environment?.fogColor ?? region?.color,
  };
  const unscaled = converted.fogAmount === 0.25 && converted.fogColor === "#2b2f36";
  // The editor fogs by the game camera's depths (`editorFog.ts`) through ONE
  // uniform object every material shares, which holds only while three's
  // uniform cloning hands that object over by reference - to a built-in
  // material (cloned from `ShaderLib` at compile) and to a `ShaderMaterial`
  // merged from `UniformsLib.fog` alike. A clone that copied it would leave
  // every material on the camera's own fog with nothing in a picture to say
  // so until the editor zoomed out. And the chunks every material includes
  // must be the ones that read it.
  const sharedBuiltIn =
    THREE.UniformsUtils.clone(THREE.ShaderLib.standard.uniforms).fogGameCamera?.value === GAME_FOG_CAMERA &&
    THREE.UniformsUtils.clone(THREE.ShaderLib.physical.uniforms).fogGameCamera?.value === GAME_FOG_CAMERA &&
    THREE.UniformsUtils.clone(THREE.ShaderLib.basic.uniforms).fogGameCamera?.value === GAME_FOG_CAMERA;
  const sharedCustom =
    THREE.UniformsUtils.merge([THREE.UniformsLib.fog]).fogGameCamera?.value === GAME_FOG_CAMERA;
  const chunks =
    THREE.ShaderChunk.fog_pars_fragment.includes("float d = fogDepth();") &&
    THREE.ShaderChunk.fog_fragment.includes("fogOfFragment( fogTint )") &&
    THREE.ShaderChunk.fog_pars_fragment.includes("fogGameCamera.y - vFogWorldZ") &&
    THREE.ShaderChunk.fog_vertex.includes("vFogWorldZ");
  setGameFogCamera(12.5);
  const standing = GAME_FOG_CAMERA.x === 1 && GAME_FOG_CAMERA.y === 12.5;
  setGameFogCamera(null);
  const released = GAME_FOG_CAMERA.x === 0;
  const fogOk = sharedBuiltIn && sharedCustom && chunks && standing && released;
  // ...and the game camera it stands in: the zoom the game settles at where
  // the editor looks - a region's, inside it, and the base zoom outside.
  const rules = buildCameraRules(
    [{ x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 10, h: 10 }, viewportScale: 2 }],
    [],
  );
  const inside = restingCameraZoom(rules, new Vec2(0, 0), BALL_ZOOM);
  const outside = restingCameraZoom(rules, new Vec2(50, 0), BALL_ZOOM);
  const zoomOk = Math.abs(inside - BALL_ZOOM / 2) < 1e-9 && Math.abs(outside - BALL_ZOOM) < 1e-9;
  return [
    {
      name: "render3d: the editor's fog-from-the-game's-camera uniform is one object in every material, and the fog chunks read it",
      pass: fogOk,
      detail: fogOk
        ? "shared by ShaderLib.standard/physical/basic and UniformsLib.fog clones; set and released"
        : `builtIn ${sharedBuiltIn}, custom ${sharedCustom}, chunks ${chunks}, standing ${standing}, released ${released}`,
    },
    {
      name: "camera: the resting zoom is a region's inside it and the base zoom outside",
      pass: zoomOk,
      detail: `inside ${inside}, outside ${outside} (base ${BALL_ZOOM})`,
    },
    {
      name: "render3d: fog thickens with camera distance, and is the authored fraction at the reference one",
      pass: ramp && honoured,
      detail:
        ramp && honoured
          ? `0.2 authored: ${(near * 100).toFixed(1)}% at 5 m, 20.0% at ${FOG_REFERENCE_DISTANCE} m, ${(far * 100).toFixed(1)}% at 40 m`
          : `near ${near}, mid ${mid}, far ${far}, received ${[0.1, 0.25, 0.5, 0.9].map((a) => received(a)).join(", ")}`,
    },
    {
      name: "level format: fog is dimensionless and does not scale",
      pass: unscaled,
      detail: unscaled
        ? "amount and colour carried verbatim into metres"
        : `became ${JSON.stringify(converted)}`,
    },
  ];
}

// A CAPTURED SKY: that a level can name one, that naming one is not a length,
// and that naming one this build does not have is not a failure.
//
// None of it is visible in a picture, which is why it is asserted here. A level
// whose `hdri` was dropped on the way to disk goes on rendering perfectly well -
// lit by the generated sky, which is what it looked like before anyone reached
// for a capture - and the loss shows up as "the lighting looks flatter than I
// left it" some days later.
function skyBand(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 20 },
    bodies: [{ kind: "static", x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 10, h: 10 } }],
    environment: { hdri: "golden-gate-hills", hdriRotation: 135, hdriBackground: true },
  };
  // A sky's NAME is a key, its rotation is an angle and its background flag is a
  // flag: not one of the three is a length, so the px <-> m conversion must
  // carry all of them verbatim. A round trip cannot see a value scaled one way
  // and back, so it is asserted one way, as the fog fraction is.
  const converted = scaleLevelData(authored, PX).environment!;
  const unscaled =
    converted.hdri === "golden-gate-hills" &&
    converted.hdriRotation === 135 &&
    converted.hdriBackground === true;
  // And it survives the editor, which rewrites the whole file every 750 ms while
  // a level is open - the same trap the environment block as a whole is checked
  // for above, one level down, since these fields are newer than that case.
  const back = modelToFlatDisk(modelFromDisk(authored));
  const kept = JSON.stringify(back.environment) === JSON.stringify(authored.environment);
  // Every entry is a `.hdr` under `/hdri/` with a label to show. The format is
  // not a preference: `loadHdri` reads it with three's Radiance loader, so an
  // EXR or a WebP that found its way into this manifest would fetch, fail to
  // decode and fall back to the generated sky - which looks exactly like a level
  // that named nothing.
  const bad = Object.entries(HDRI_ASSETS).filter(
    ([, a]) => !a.file.startsWith("/hdri/") || !a.file.endsWith(".hdr") || !a.label.trim(),
  );
  // The picker's list and the manifest are the same list. They are two calls in
  // the editor and one of them is what an author can choose from.
  const listed =
    hdriNames().length === Object.keys(HDRI_ASSETS).length &&
    hdriNames().every((k) => HDRI_ASSETS[k] !== undefined);
  return [
    {
      name: "level format: a captured sky is named, not measured, and does not scale",
      pass: unscaled,
      detail: unscaled
        ? "name, rotation and background flag carried verbatim into metres"
        : `became ${JSON.stringify(converted)}`,
    },
    {
      name: "editor: a level's captured sky survives a save",
      pass: kept,
      detail: kept ? "carried verbatim" : `became ${JSON.stringify(back.environment)}`,
    },
    {
      name: "assets: every sky in the manifest is a labelled .hdr under /hdri/",
      pass: bad.length === 0 && listed,
      detail:
        bad.length === 0 && listed
          ? `${hdriNames().length} sk(ies): ${hdriNames().join(", ")}`
          : `${bad.map(([k]) => k).join(", ") || "the picker and the manifest disagree"}`,
    },
  ];
}

// WHAT KEEPS A LAMP AND ITS LIGHT TOGETHER, which is the whole reason a light is
// an object in a body rather than an entry in a list of its own.
//
// A lamp is two things - a fitting you can see and a light you cannot - and for a
// long time they were two authored objects at the same point that nothing kept in
// step, so moving the sconce left its light behind. The patch was to DERIVE a
// light from the fitting's emissive colour, out of seven fields describing a
// light in a second vocabulary. The guarantee is structural now: the light is
// INSIDE the body, so it rides that body's pose because there is nothing else it
// could do.
//
// Asserted on the scene graph, because nothing else can see it. A light in the
// wrong frame is a level that is simply lit somewhere else - it renders, every
// round trip passes, and no invariant has an opinion.
function lightRidesBody(): CaseResult[] {
  const rig = new LightRig();
  const body = new THREE.Group();
  // A body ten metres from the origin, as any real level has, and turned - which
  // is what a world-framed light gets wrong in two different ways at once.
  body.position.set(10, -4, 0);
  body.rotation.z = Math.PI / 2;
  const mounted = rig.add(body, { type: "light", kind: "spot", range: 5 }, { x: 0.3, y: 0, rot: 0, z: 0 });
  if (!mounted) {
    rig.dispose();
    return [{ name: "lights: a light rides the body it is in", pass: false, detail: "no light built" }];
  }
  body.updateWorldMatrix(true, true);
  const at = new THREE.Vector3();
  mounted.holder.getWorldPosition(at);
  // Placed 30 cm along the body's own +x, and the body is turned a quarter turn,
  // so in the world that 30 cm has become +y. A light left in world space would
  // still be 30 cm to the RIGHT of the body.
  const rode = Math.abs(at.x - 10) < 1e-9 && Math.abs(at.y - (-4 + 0.3)) < 1e-9;

  // ...and it keeps riding: move the body, and the light has moved with it
  // without anything having synced a transform, because it is a child.
  body.position.set(-2, 7, 0);
  body.updateWorldMatrix(true, true);
  mounted.holder.getWorldPosition(at);
  const followed = Math.abs(at.x - -2) < 1e-9 && Math.abs(at.y - 7.3) < 1e-9;
  rig.dispose();
  // Disposing hands the budget slot back; a rig that leaked one would light a
  // reloaded level less than the level it was reloaded from.
  const freed = rig.add(new THREE.Group(), { type: "light" }, { x: 0, y: 0, rot: 0, z: 0 }) !== null;

  return [
    {
      name: "lights: a light is placed in its body's frame, not the world's",
      pass: rode,
      detail: rode
        ? "30 cm along the body's +x lands where the body points"
        : `light at (${at.x.toFixed(3)}, ${at.y.toFixed(3)})`,
    },
    {
      name: "lights: it follows the body with no per-frame sync at all",
      pass: followed,
      detail: followed ? "moved with its parent" : `light at (${at.x.toFixed(3)}, ${at.y.toFixed(3)})`,
    },
    {
      name: "lights: a disposed rig hands its budget back",
      pass: freed,
      detail: freed ? "slot reusable" : "budget leaked",
    },
  ];
}

// A MODEL ON A BODY (`ModelObjectData`, `BodyVisual.mountModels`): the
// library's file cloned onto the body at the object's placement, so the body
// carries it. The world pose is checked against the FORMAT's definition, built
// here independently - the object's world placement on the plane, its depth
// toward the camera, its tilts applied before its turn in the plane, its
// scale - rather than against the engine frame the visual is built in (the
// rigid body's centre of mass, which a placement measured from the authored
// origin gets wrong). And: the model answers a pick with its object, a body
// that collides keeps its shadow, the body carries it when it moves, a model
// not yet loaded mounts nothing until it lands, the scale is a ratio across
// `scaleLevelData` while the depth is a length, the editor writes back what it
// read, and the preload list names the model's file once.
function modelOnBody(): CaseResult[] {
  const name = "__model-case";
  const raw: RawLevelData = {
    format: LEVEL_FORMAT,
    player: { x: 0, y: -300, radius: 8 },
    bodies: [
      {
        kind: "rigid",
        x: 200,
        y: 100,
        rot: 0.3,
        objects: [
          // Off-centre collision, so the centre of mass is not the origin.
          { type: "collision", x: 30, shape: { kind: "rect", w: 40, h: 20 } },
          { type: "model", model: name, x: 40, y: -10, rot: 0.2, z: 20, rotX: 0.5, rotY: -0.4, scale: 2 },
        ],
      },
    ],
  };
  // The file: one box whose centre is off the model's origin, so a tilt, a
  // scale or a turn applied in the wrong order moves it somewhere else.
  const file = new THREE.Group();
  const box = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, 0.02).translate(0.1, 0.05, 0.02), new THREE.MeshStandardMaterial());
  box.castShadow = true;
  file.add(box);
  seedDecodedFile(modelFile(name), file);

  const data = scaleLevelData(raw, PX);
  const built = buildLevelBodies(new World(), data, () => {}).bodies[0]!;
  const visual = new BodyVisual(built.body, built);
  // The model is a node under the body (treeLook.ts), drawn under the body's
  // authored frame, which the body's visual carries.
  const bodyNode = data.bodies[0]!.node!.id;
  const look = new TreeLook(data.tree ?? [], { bodyFrame: (id) => (id === bodyNode ? visual.frame : null) });
  visual.sync(1);
  const meshes: THREE.Mesh[] = [];
  visual.root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
  });
  const centreOf = (m: THREE.Mesh): THREE.Vector3 => {
    m.updateWorldMatrix(true, false);
    m.geometry.computeBoundingBox();
    return m.geometry.boundingBox!.getCenter(new THREE.Vector3()).applyMatrix4(m.matrixWorld);
  };
  // The model as the level's tree holds it (the look is not in the sim's
  // bodies), at its world placement: the body's frame composed with its own.
  const placedModel = lookNodes(data.tree ?? []).find((p) => p.node.type === "Model3D")!;
  const object = placedModel.node as ModelNode;
  const worldPose = poseOfFrame(placedModel.world);
  const world = { pos: new Vec2(worldPose.x, worldPose.y), rot: worldPose.rot };
  const want = new THREE.Vector3(0.1, 0.05, 0.02)
    .multiplyScalar(2)
    .applyEuler(new THREE.Euler(0.5, -0.4, -world.rot, "ZYX"))
    .add(new THREE.Vector3(world.pos.x, -world.pos.y, object.z!));
  const got = meshes[0] ? centreOf(meshes[0]) : new THREE.Vector3(NaN, NaN, NaN);
  // To a micron: the box's vertices are float32.
  const placed = meshes.length === 1 && got.distanceTo(want) < 1e-6;
  const tagged = meshes.length === 1 && pickTagOf(meshes[0]!) === object.id;
  const casts = meshes[0]?.castShadow === true;

  // Carried: the body moves, and so does the model, with nothing re-placed.
  built.body!.globalPosition = built.body!.globalPosition.add(new Vec2(1, 0));
  visual.sync(1);
  const moved = meshes[0] ? centreOf(meshes[0]) : new THREE.Vector3(NaN, NaN, NaN);
  const carried = Math.abs(moved.x - got.x - 1) < 1e-6 && Math.abs(moved.y - got.y) < 1e-6;
  look.dispose();
  visual.dispose();

  // Not loaded yet: nothing mounted, nothing thrown. On the same body, so it
  // is a body the model rides (one holding nothing but the model would be a
  // frame, not a body).
  const pending = scaleLevelData({ ...raw, bodies: [{ ...(raw.bodies[0] as LevelBodyData), objects: [(raw.bodies[0] as LevelBodyData).objects[0]!, { type: "model", model: "__model-case-unloaded" }] }] }, PX);
  const pendingBuilt = buildLevelBodies(new World(), pending, () => {}).bodies[0]!;
  const pendingVisual = new BodyVisual(pendingBuilt.body, pendingBuilt);
  const pendingBody = pending.bodies[0]!.node!.id;
  const pendingLook = new TreeLook(pending.tree ?? [], { bodyFrame: (id) => (id === pendingBody ? pendingVisual.frame : null) });
  let pendingMeshes = 0;
  pendingVisual.root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) pendingMeshes++;
  });
  pendingLook.dispose();
  pendingVisual.dispose();

  const scaled = lookNodes(scaleLevelData(raw, 0.5).tree ?? []).find((p) => p.node.type === "Model3D")!.node as ModelNode;
  const units = scaled.z === 10 && scaled.scale === 2 && scaled.rotX === 0.5 && scaled.rotY === -0.4 && scaled.x === 20;

  // Written back as the saved tree's `Model3D` node, whose own x, y, rot are
  // its placement in its parent's frame - the body's, the frame the flat
  // object was authored in - and whose `z` is its depth.
  const back = lookNodes(modelToDisk(modelFromDisk(raw)).nodes).find((p) => p.node.type === "Model3D")?.node as ModelNode | undefined;
  const want0 = (raw.bodies[0] as LevelBodyData).objects[1]!;
  const near = (a: number | undefined, b: number | undefined): boolean => Math.abs((a ?? 0) - (b ?? 0)) < 1e-6;
  const roundTrip =
    back !== undefined && want0.type === "model" && back.model === name &&
    near(back.x, want0.x) && near(back.y, want0.y) && near(back.rot, want0.rot) &&
    near(back.z, want0.z) && back.rotX === 0.5 && back.rotY === -0.4 && back.scale === 2;

  const preload = levelStoredFiles({ ...raw, bodies: [raw.bodies[0]!, raw.bodies[0]!] }).filter((f) => f.file === modelFile(name));

  return [
    {
      name: "models: a model is drawn at its object's placement on the body - depth toward the camera, tilts before the turn in the plane, its scale - whatever the body's centre of mass",
      pass: placed,
      detail: `want (${want.toArray().map((v) => v.toFixed(4)).join(", ")}) got (${got.toArray().map((v) => v.toFixed(4)).join(", ")}), ${meshes.length} mesh(es)`,
    },
    {
      name: "models: a model answers a pick with its object, and on a body that collides it casts",
      pass: tagged && casts,
      detail: `tagged ${tagged}, casts ${casts}`,
    },
    {
      name: "models: the body carries its model",
      pass: carried,
      detail: `moved by (${(moved.x - got.x).toFixed(4)}, ${(moved.y - got.y).toFixed(4)}) for a 1 m move along x`,
    },
    {
      name: "models: a model still on its way mounts nothing",
      pass: pendingMeshes === 0,
      detail: `${pendingMeshes} mesh(es)`,
    },
    {
      name: "models: across scaleLevelData the depth and placement are lengths, the tilts and the scale are not",
      pass: units,
      detail: JSON.stringify(scaled),
    },
    {
      name: "models: the editor writes back the model object it read",
      pass: roundTrip,
      detail: JSON.stringify(back),
    },
    {
      name: "models: the preload list names a model's file once, however many bodies carry it",
      pass: preload.length === 1,
      detail: `${preload.length} entr(ies)`,
    },
  ];
}

// Which way a spot throws, and the two conversions it goes through. Authored in
// the OBJECT's own frame, so turning the lamp turns the beam; and +y is DOWN in
// the sim and up in three, so an authored "down the level" has to come back
// negated. A sign error in either is a level that is simply dark, which nothing
// else reports.
function lightAim(): CaseResult[] {
  const rig = new LightRig();
  const scene = new THREE.Group();
  const aimed = (rot: number, dir: { dirX?: number; dirY?: number; dirZ?: number }) => {
    const holder = rig.add(scene, { type: "light", kind: "spot", range: 4, ...dir }, { x: 0, y: 0, rot, z: 0 });
    scene.updateWorldMatrix(true, true);
    const light = holder!.holder.children.find((c) => (c as THREE.SpotLight).isSpotLight) as THREE.SpotLight;
    const from = new THREE.Vector3();
    const to = new THREE.Vector3();
    light.getWorldPosition(from);
    light.target.getWorldPosition(to);
    return to.sub(from).normalize();
  };
  // Absent, it points down the level - +y in sim terms - which is what a grate
  // overhead does. In three's frame that is -y.
  const def = aimed(0, {});
  const down = Math.abs(def.y + 1) < 1e-9 && Math.abs(def.x) < 1e-9;
  // The object's own rotation turns it. A quarter turn takes "down the level"
  // round to "along -x": rotation is clockwise-positive on screen because +y is
  // DOWN, so sim +y goes to sim -x, which is -x in three as well.
  const turned = aimed(Math.PI / 2, {});
  const rotated = Math.abs(turned.x + 1) < 1e-9 && Math.abs(turned.y) < 1e-9;
  // Authored lengths are arbitrary - it is a direction, so it arrives normalised.
  const long = aimed(0, { dirX: 30, dirY: 0, dirZ: -40 });
  const unit = Math.abs(long.length() - 1) < 1e-9 && Math.abs(long.x - 0.6) < 1e-9;
  // A direction of nothing would be a lamp aiming nowhere, which renders as a
  // lamp that does not work; it falls back rather than being refused.
  const zero = aimed(0, { dirX: 0, dirY: 0, dirZ: 0 });
  const fallback = Math.abs(zero.y + 1) < 1e-9;
  rig.dispose();
  return [
    {
      name: "lights: a spot with no aim points down the level, and a zero aim falls back",
      pass: down && fallback,
      detail: down && fallback ? "+y in the sim, -y in three" : `(${def.x.toFixed(2)}, ${def.y.toFixed(2)})`,
    },
    {
      name: "lights: its aim is in the object's own frame, so turning the lamp turns the beam",
      pass: rotated && unit,
      detail:
        rotated && unit
          ? "a quarter turn takes it to -x; arbitrary lengths normalise"
          : `turned (${turned.x.toFixed(2)}, ${turned.y.toFixed(2)}), unit ${long.length().toFixed(3)}`,
    },
  ];
}

// The authored shadow near plane lands on the shadow camera, and its clamps
// hold. Asserted on the built light because nothing else can see it: a wrong
// near plane still lights the level and still shadows it, just with the lantern
// case broken (the fitting back in its own shadow map) or the camera degenerate
// (near past far, which three renders as no shadow at all).
function lightShadowNear(): CaseResult[] {
  const rig = new LightRig();
  const scene = new THREE.Group();
  const built = (data: Partial<Omit<LightObjectData, "type">>) => {
    const holder = rig.add(scene, { type: "light", castShadow: true, ...data }, { x: 0, y: 0, rot: 0, z: 0 });
    const light = holder!.holder.children.find(
      (c) => (c as THREE.Light).isLight,
    ) as THREE.PointLight;
    return light.shadow.camera;
  };
  // A 30 cm lantern around a 6 m lamp: the fitting is inside the near plane.
  const lantern = built({ shadowNear: 0.3, range: 6 });
  const applied = lantern.near === 0.3 && lantern.far === 6;
  // Absent, the default - the lamp-clear-of-its-fitting case, unchanged.
  const plain = built({ range: 6 });
  const defaulted = plain.near === LIGHT_SHADOW_NEAR;
  // Over-authored: a near past the reach is capped at half of it, so the camera
  // still has depth to work in rather than a near past its far.
  const over = built({ shadowNear: 40, range: 6 });
  const capped = over.near === 3 && over.far === 6;
  // `range: 0` is three's "no cutoff", so the cap has nothing to cap against
  // and the floor is what must win - the default, not a degenerate 0.
  const cutless = built({ shadowNear: 0.5, range: 0 });
  const floored = cutless.near === LIGHT_SHADOW_NEAR && cutless.far > cutless.near;
  rig.dispose();
  return [
    {
      name: "lights: an authored shadowNear is the shadow camera's near plane",
      pass: applied && defaulted,
      detail:
        applied && defaulted
          ? "authored 0.3 lands; absent is the default"
          : `authored near ${lantern.near}, far ${lantern.far}; default near ${plain.near}`,
    },
    {
      name: "lights: shadowNear is capped at half the reach and floored at the default",
      pass: capped && floored,
      detail:
        capped && floored
          ? "40 on a 6 m lamp caps at 3; 0.5 on a cutoff-free lamp floors at the default"
          : `capped near ${over.near}, far ${over.far}; range-0 near ${cutless.near}, far ${cutless.far}`,
    },
  ];
}

// The authored shadow softness lands on the shadow, and survives the file. It
// is in shadow-map texels, so - unlike `shadowNear` beside it - a missed line
// would be one that SCALED it: a 2.5-texel edge loaded as 0.025, a hard shadow
// with nothing to say why.
function lightShadowRadius(): CaseResult[] {
  const rig = new LightRig();
  const scene = new THREE.Group();
  const radius = (data: Partial<Omit<LightObjectData, "type">>): number => {
    const holder = rig.add(scene, { type: "light", kind: "spot", castShadow: true, ...data }, { x: 0, y: 0, rot: 0, z: 0 });
    const light = holder!.holder.children.find((c) => (c as THREE.Light).isLight) as THREE.SpotLight;
    return light.shadow.radius;
  };
  const authored = radius({ shadowRadius: 2.5 });
  const plain = radius({});
  const negative = radius({ shadowRadius: -2 });
  rig.dispose();
  const rigOk = authored === 2.5 && plain === LIGHT_SHADOW_RADIUS && negative === 0;

  const disk = (castShadow: boolean): RawLevelData => ({
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 100,
        y: 0,
        rot: 0,
        objects: [{ type: "light", kind: "spot", range: 400, castShadow, shadowRadius: 2.5 }],
      },
    ],
  });
  // The lamp is read from the tree, in metres and as saved: the look is not
  // in the sim's bodies.
  const lampOf = (nodes: readonly LevelNode[]) => lookNodes(nodes).find((p) => p.node.type === "Light3D")!.node as LightNode;
  const inMetres = lampOf(scaleLevelData(disk(true), PX).tree ?? []).shadowRadius;
  const saved = lampOf(modelToDisk(modelFromDisk(disk(true))).nodes).shadowRadius;
  // Read only while the light casts, so written only then, like `shadowNear`.
  const unlit = lampOf(modelToDisk(modelFromDisk(disk(false))).nodes).shadowRadius;
  const diskOk = inMetres === 2.5 && saved === 2.5 && unlit === undefined;
  return [
    {
      name: "lights: an authored shadowRadius is the shadow's PCF radius; absent is three's default, negative is 0",
      pass: rigOk,
      detail: `authored ${authored}, absent ${plain}, negative ${negative}`,
    },
    {
      name: "level format: shadowRadius is unscaled, saves back, and is written only for a light that casts",
      pass: diskOk,
      detail: `in metres ${inMetres}, saved ${saved}, without castShadow ${unlit}`,
    },
  ];
}

// A body has an AUTHORED frame and an ENGINE frame, and they are deliberately
// not the same point: the engine's origin has to be the pieces' combined centre
// of mass (every lever arm in the engine is measured from it) and it moves as
// pieces are added, while the authored one has to stay put or every offset in a
// body would shift whenever a piece was added to it.
//
// `buildLevelBodies` absorbs the difference once, at load. Getting it wrong is
// silent in the way this whole layer's bugs are silent: the level builds, the
// physics is right, and the lamp is drawn somewhere else.
function bodyFrame(): CaseResult[] {
  const world = new World();
  const data = scaleLevelData(
    {
      player: { x: 0, y: 0, radius: 8 },
      bodies: [
        {
          kind: "static",
          x: 300,
          y: -100,
          rot: Math.PI / 2,
          objects: [
            // Two pieces either side of the body's origin, so the centre of mass
            // is the origin and a light at a local offset is demonstrably not.
            { type: "collision", x: -100, shape: { kind: "rect", w: 100, h: 100 } },
            { type: "collision", x: 100, shape: { kind: "rect", w: 100, h: 100 } },
            { type: "light", x: 0, y: 200, range: 400 },
          ],
        },
      ],
    },
    PX,
  );
  const built = buildLevelBodies(world, data, () => {});
  const b = built.bodies[0]!;
  const engine = b.body!;
  // Two equal pieces at ±1 m along the body's own +x, which a quarter turn sends
  // to ±1 m in y: their centre of mass is the authored origin.
  const com =
    Math.abs(engine.globalPosition.x - 3) < 1e-9 && Math.abs(engine.globalPosition.y - -1) < 1e-9;
  const twoPieces = engine.getShapes().length === 2;
  // The light is 2 m along the body's own +y, which the quarter turn sends to
  // -2 m in x. That is where `worldPlacement` says it is, and where
  // `localPlacement` has to put it relative to whatever the engine chose.
  // The lamp is the look (the tree's, not the sim's bodies'): its placement in
  // the body's frame is its node's, and the tree's own world placement of it
  // (`lookNodes`) has to be the same point.
  const placedLight = lookNodes(data.tree ?? []).find((p) => p.node.type === "Light3D")!;
  const light = { type: "light", x: placedLight.node.x, y: placedLight.node.y } as SceneObjectData;
  const w = worldPlacement(data.bodies[0]!, light);
  const local = localPlacement(b, light);
  const resolved = engine.globalPosition.add(local.pos.rotated(engine.globalRotation));
  const agrees =
    Math.abs(w.pos.x - 1) < 1e-9 && Math.abs(w.pos.y - -1) < 1e-9 &&
    Math.abs(placedLight.world.t[0] - w.pos.x) < 1e-9 && Math.abs(placedLight.world.t[1] - w.pos.y) < 1e-9;
  const round = resolved.distanceTo(w.pos) < 1e-9;
  return [
    {
      name: "bodies: the engine origin is the pieces' centre of mass, not the authored one",
      pass: com && twoPieces,
      detail:
        com && twoPieces
          ? "two pieces, origin at their centre of mass"
          : `origin (${engine.globalPosition.x.toFixed(3)}, ${engine.globalPosition.y.toFixed(3)}), ${engine.getShapes().length} piece(s)`,
    },
    {
      name: "bodies: an object placed in the body's frame lands where the body points",
      pass: agrees,
      detail: agrees
        ? "2 m along the body's +y, a quarter turn round"
        : `world (${w.pos.x.toFixed(3)}, ${w.pos.y.toFixed(3)})`,
    },
    {
      name: "bodies: resolving it through the engine frame gives the same point back",
      pass: round,
      detail: round ? "authored and engine frames agree" : `off by ${resolved.distanceTo(w.pos).toFixed(6)} m`,
    },
  ];
}

// The editor's "Origin to COM" (`originToCentroid`): the body's origin moves
// onto its centre of mass and every object's offset takes up the step, so the
// level does not move.
//
// Asserted across the round trip an author actually performs - press it, autosave,
// reopen - because the frame is the one thing about a body that is NOT in the
// model's items. A load that re-derived it from a member would put the origin
// back on that member, and since the editor rewrites the whole file, the next
// autosave would write that undo to disk.
function originToCom(): CaseResult[] {
  const drawn: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "rigid",
        x: 100,
        y: 200,
        rot: 0,
        color: "#555555",
        opacity: 1,
        friction: 1,
        // A bearing, because it is the one thing besides an object placement
        // that is recorded IN the frame and so has to be carried with it.
        pivot: true,
        pivotX: 40,
        pivotY: 0,
        objects: [
          // Two equal boxes, so the centre of mass is halfway between them -
          // 100 px along from the origin the first one sits on.
          { type: "collision", shape: { kind: "rect", w: 40, h: 40 } },
          { type: "collision", x: 200, y: 0, shape: { kind: "rect", w: 40, h: 40 } },
        ],
      },
    ],
  };
  // Every world point the body states, so a frame move that forgot one shows up:
  // the objects, and the bearing.
  const points = (d: RawLevelData): { pos: Vec2; rot: number }[] => {
    const b = d.bodies[0] as LevelBodyData;
    return [
      ...b.objects.map((o) => worldPlacement(b, o)),
      worldPlacement(b, { x: b.pivotX ?? 0, y: b.pivotY ?? 0 }),
    ];
  };
  const before = modelToFlatDisk(modelFromDisk(drawn));

  const model = modelFromDisk(drawn);
  const bodyId = model.items[0]!.unit;
  const moved = originToCentroid(model, bodyId);
  const saved = modelToFlatDisk(model);
  // The frame the file now states, in pixels: 100 px along from where it was.
  const body = saved.bodies[0] as LevelBodyData;
  const onMass = Math.abs(body.x - 200) < 1e-9 && Math.abs(body.y - 200) < 1e-9;
  const stillThere = points(before).every(
    (p, i) => p.pos.distanceTo(points(saved)[i]!.pos) < 1e-9,
  );

  // Reopened, the origin is still on the mass and the file is the same file.
  const reopened = modelToFlatDisk(modelFromDisk(saved));
  const survives = JSON.stringify(reopened) === JSON.stringify(saved);

  // ...and pressing it again does nothing, which is what greys the button out.
  const twice = modelFromDisk(saved);
  const againId = twice.items[0]!.unit;
  const idempotent = !originToCentroid(twice, againId);
  const centred = bodyCentroid(bodyMembers(twice.items, againId))
    .sub(bodyFrameOf(twice, againId).pos)
    .length();

  return [
    {
      name: "editor: Origin to COM puts the body's origin on its centre of mass",
      pass: moved && onMass,
      detail:
        moved && onMass
          ? "origin moved 100 px onto the mass"
          : `moved ${moved}, origin now (${body.x.toFixed(3)}, ${body.y.toFixed(3)}) px`,
    },
    {
      name: "editor: ...and every object and bearing stays where it was",
      pass: stillThere,
      detail: stillThere
        ? "offsets took up the step; nothing in the level moved"
        : points(before)
            .map((p, i) => `${p.pos.distanceTo(points(saved)[i]!.pos).toFixed(6)} m`)
            .join(", "),
    },
    {
      name: "editor: ...and the origin is still there when the level is reopened",
      pass: survives,
      detail: survives ? "byte-identical through save, load and save" : "the reopen moved it back",
    },
    {
      name: "editor: ...and pressing it again is a no-op",
      pass: idempotent && centred === 0,
      detail:
        idempotent && centred === 0
          ? "already on the mass, so nothing to undo"
          : `reported ${!idempotent ? "a move" : "no move"}, off by ${centred.toFixed(9)} m`,
    },
  ];
}


// A prop that ships an emission MAP but no emissive FACTOR emits nothing, since
// glTF's default factor is black and three.js multiplies the two. `wakeEmission`
// lifts exactly that case to white on load. Asserted because the failure is
// silent in both directions: unrepaired, a lamp is simply dark and looks like a
// texture that failed to load; over-eager, it makes surfaces glow that never
// asked to.
function propEmission(): CaseResult[] {
  const withMap = (emissive: number) => {
    const m = new THREE.MeshStandardMaterial();
    m.emissiveMap = new THREE.Texture();
    m.emissive.setHex(emissive);
    wakeEmission(m);
    return m.emissive.getHex();
  };
  const bare = new THREE.MeshStandardMaterial();
  bare.emissive.setHex(0x000000);
  wakeEmission(bare);
  const woken = withMap(0x000000) === 0xffffff;
  const kept = withMap(0xff8844) === 0xff8844;
  const untouched = bare.emissive.getHex() === 0x000000;
  return [
    {
      name: "props: an emission map with no emissive factor is woken to white",
      pass: woken && kept,
      detail:
        woken && kept
          ? "black + map -> white, authored colour left alone"
          : `black -> ${withMap(0x000000).toString(16)}, authored -> ${withMap(0xff8844).toString(16)}`,
    },
    {
      name: "props: a material with no emission map is left dark",
      pass: untouched,
      detail: untouched ? "no map, no glow" : "lit a material that ships no emission",
    },
  ];
}

// THE REAL LEVEL, through the editor's save path. Every case above is a fixture
// small enough to reason about, and a fixture is exactly what a silent drop
// hides from: the loss is in the shape the fixture does not have.
//
// It earns its place because the editor rewrites the whole file every 750 ms
// while a level is open, so anything its round trip does not carry is gone from
// disk before anyone notices it was read - and the failure is invisible in the
// editor itself, which goes on drawing the model it holds. It is asserted on
// COUNTS rather than bytes because the editor legitimately re-origins bodies;
// what may never change is how much of the level there is.
//
// The level arrives through the registry's own import rather than off disk, so
// this case keeps `cli render3d` pure - no filesystem, no canvas, no GPU.
function realLevelRoundTrip(): CaseResult[] {
  // What the sim is given, and the look (the tree's: rocks, decorations,
  // models, lamps), each counted as the game reads the level.
  const tally = (d: LevelData) => {
    const look = lookNodes(d.tree ?? []);
    const count = (type: string): number => look.filter((p) => p.node.type === type).length;
    return {
      bodies: d.bodies.length,
      objects: d.bodies.reduce((n, b) => n + b.objects.length, 0),
      collision: d.bodies.reduce((n, b) => n + b.objects.filter(isCollisionObject).length, 0),
      chains: d.chains?.length ?? 0,
      lights: count("Light3D"),
      models: count("Model3D"),
      formations: count("Formation3D"),
      decorations: count("Decoration3D"),
    };
  };
  const before = tally(normalizeLevelData(BALL_LEVEL as LevelSource));
  const after = tally(normalizeLevelData(modelToDisk(modelFromDisk(BALL_LEVEL as LevelSource))));
  const same = JSON.stringify(before) === JSON.stringify(after);
  return [
    {
      name: "editor: the authored ball level survives a save with nothing dropped",
      pass: same,
      detail: same
        ? `${before.bodies} bodies, ${before.objects} objects (${before.collision} collision), ${before.chains} chains; ${before.formations} rocks, ${before.decorations} decorations, ${before.models} models, ${before.lights} lamps`
        : `\n  before ${JSON.stringify(before)}\n  after  ${JSON.stringify(after)}`,
    },
  ];
}

// WATER: one authored speed, one authored rate, and a surface to displace.
//
// The format half is the units. `flow` is a speed and `drag` is a reciprocal
// time, so exactly one of them converts between the file's pixels and the sim's
// metres - and both failure modes are silent. A `drag` scaled by 1/100 is water
// that takes twenty seconds to notice a body has fallen in it; a `flow` left in
// pixels is a current a hundred times too fast, which reads as the level
// exploding rather than as a units bug. Neither is visible in a screenshot of
// the editor, where both numbers are shown in the units they were typed in.
//
// The geometry half is the waterline. A rect has four corners, and a four-corner
// top edge cannot ripple however good the shader is: the vertices the waves live
// on have to be built, and `aWave` has to say which of them are the surface.
// A WATER AREA OF SEVERAL PIECES (plans/node-tree.md "Area2D with several
// shapes"): every piece is drawn at its own place, the wall two touching pools
// share is left out so the seam is not seen through the water, and a current
// falls off the one piece furthest downstream only.
function waterPieces(): CaseResult[] {
  const level = (flow: number, spill: number): RawLevelData => ({
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "water",
        x: 0,
        y: 0,
        rot: 0,
        flow,
        spill,
        objects: [
          { type: "collision", x: 0, shape: { kind: "rect", w: 400, h: 100 } },
          { type: "collision", x: 400, shape: { kind: "rect", w: 400, h: 100 } },
        ],
      },
    ],
  });
  const draw = (raw: RawLevelData): { visual: BodyVisual; meshes: THREE.Mesh[]; positions: number } => {
    const built = buildLevelBodies(new World(), scaleLevelData(raw, PX), () => {}).bodies[0]!;
    const visual = new BodyVisual(built.body, built);
    const meshes: THREE.Mesh[] = [];
    visual.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    const positions = meshes.reduce((n, m) => n + (m.geometry.getAttribute("position")?.count ?? 0), 0);
    return { visual, meshes, positions };
  };
  const pool = draw(level(0, 0));
  const lone = draw({ ...level(0, 0), bodies: [{ ...(level(0, 0).bodies[0] as LevelBodyData), objects: [{ type: "collision", shape: { kind: "rect", w: 400, h: 100 } }] }] });
  // Two pools of the same size have twice the lone pool's vertices less the
  // two walls where they meet.
  const wallVerts = (lone.positions - 0) > 0 ? lone.positions : 0;
  const centres = pool.meshes.map((m) => {
    m.updateWorldMatrix(true, false);
    m.geometry.computeBoundingBox();
    return m.geometry.boundingBox!.getCenter(new THREE.Vector3()).applyMatrix4(m.matrixWorld).x;
  });
  const apart = pool.meshes.length === 2 && Math.abs(Math.abs(centres[1]! - centres[0]!) - 4) < 1e-6;
  const seamless = pool.positions < 2 * wallVerts;
  const river = draw(level(150, 200));
  const plumes = river.meshes.filter((m) => m.renderOrder === 11).length;
  pool.visual.dispose();
  lone.visual.dispose();
  river.visual.dispose();
  return [
    {
      name: "water: every piece of a water area is drawn, each at its own place",
      pass: apart,
      detail: `${pool.meshes.length} surface(s), centres ${centres.map((c) => c.toFixed(3)).join(", ")} m`,
    },
    {
      name: "water: two touching pools leave out the wall they share",
      pass: seamless,
      detail: `${pool.positions} vertices for the pair, ${wallVerts} for one pool alone`,
    },
    {
      name: "water: a current of two pieces falls off the downstream one only",
      pass: plumes === 1,
      detail: `${plumes} fall(s)`,
    },
  ];
}

function waterFormat(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "water",
        x: 100,
        y: 200,
        rot: 0,
        color: "#3d6b52",
        opacity: 1,
        friction: 1,
        flow: -150,
        drag: 5,
        spill: 200,
        // Retired (see `withoutSpillSpeed`), as every level on disk still has it.
        ...({ spillSpeed: 100 } as object),
        waterZ: 25,
        waterDepth: 150,
        objects: [{ type: "collision", shape: { kind: "rect", w: 2430, h: 46 } }],
      },
    ],
  };
  const a = flattened(scaleLevelData(normalizeLevelData(authored), 1));
  const b = flattened(
    scaleLevelData(scaleLevelData(normalizeLevelData(authored), PX), PIXELS_PER_METER),
  );
  const inMetres = normalizeLevelData(authored);
  const scaled = scaleLevelData(inMetres, PX);
  // The spill is a drop, and the slab a place and an extent through z -
  // three more lengths that convert.
  const units =
    scaled.bodies[0]!.flow === -1.5 &&
    scaled.bodies[0]!.drag === 5 &&
    scaled.bodies[0]!.spill === 2 &&
    scaled.bodies[0]!.waterZ === 0.25 &&
    scaled.bodies[0]!.waterDepth === 1.5;
  const saved = modelToFlatDisk(modelFromDisk(authored));
  const kept =
    saved.bodies[0]!.flow === -150 &&
    saved.bodies[0]!.drag === 5 &&
    saved.bodies[0]!.spill === 200 &&
    saved.bodies[0]!.waterZ === 25 &&
    saved.bodies[0]!.waterDepth === 150;
  // The retired lip speed (`withoutSpillSpeed`): gone on load, so neither the
  // sim, the renderer nor the editor's next save ever sees it.
  const retired = (b: object): boolean => !("spillSpeed" in b);
  const dropped = retired(inMetres.bodies[0]!) && retired(scaled.bodies[0]!) && retired(saved.bodies[0]!);

  return [
    {
      name: "level format: water round-trips px -> m -> px",
      pass: a === b,
      detail: a === b ? "byte-identical" : `\n  authored ${a}\n  round    ${b}`,
    },
    {
      name: "level format: a water current is a speed and its drag is a rate",
      pass: units,
      detail: units
        ? "flow -150 px/s -> -1.5 m/s, drag 5/s unchanged, the slab's z and depth in metres"
        : `flow ${scaled.bodies[0]!.flow}, drag ${scaled.bodies[0]!.drag}, z ${scaled.bodies[0]!.waterZ}, depth ${scaled.bodies[0]!.waterDepth}`,
    },
    {
      name: "editor: a water area keeps its current, its spill and its slab through a save",
      pass: kept,
      detail: kept ? "flow, drag, spill and slab survive" : JSON.stringify(saved.bodies[0]),
    },
    {
      name: "level format: the retired spillSpeed is dropped on load and on save",
      pass: dropped,
      detail: dropped ? "the lip speed follows from the current" : JSON.stringify(saved.bodies[0]),
    },
  ];
}

// A TRAMPOLINE: one authored ratio and one authored speed.
//
// The same units trap water sets, and the same silence when it is sprung. A
// `bounce` is dimensionless, so scaling it would make every pad a hundred times
// bouncier than it was typed; a `launch` is a speed, so leaving it in pixels
// makes a pad that throws the ball a hundred times as far. Neither is visible in
// the editor, which shows both in the units they were typed in.
//
// And the editor round trip, because the pair is written CONDITIONALLY (an
// unset field stays off disk, so a level of ordinary walls does not grow a
// `bounce: 0` on every body). A conditional write is exactly the shape of thing
// that loses a value: the condition is one more place the field can be
// forgotten, and the editor rewrites the file every 750 ms.
function bounceFormat(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 300,
        rot: 0,
        color: "#8a4f7d",
        opacity: 1,
        friction: 1,
        bounce: 0.6,
        launch: 900,
        objects: [{ type: "collision", shape: { kind: "rect", w: 300, h: 40 } }],
      },
      // A body that authors NEITHER, so the conditional write is asserted in
      // both directions: a wall must not come back from the editor carrying a
      // pad's fields at zero.
      {
        kind: "static",
        x: 0,
        y: 0,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 300, h: 40 } }],
      },
    ],
  };
  const a = flattened(scaleLevelData(normalizeLevelData(authored), 1));
  const b = flattened(
    scaleLevelData(scaleLevelData(normalizeLevelData(authored), PX), PIXELS_PER_METER),
  );
  const scaled = scaleLevelData(normalizeLevelData(authored), PX);
  const units = scaled.bodies[0]!.bounce === 0.6 && scaled.bodies[0]!.launch === 9;
  const saved = modelToFlatDisk(modelFromDisk(authored));
  const kept =
    saved.bodies[0]!.bounce === 0.6 &&
    saved.bodies[0]!.launch === 900 &&
    saved.bodies[1]!.bounce === undefined &&
    saved.bodies[1]!.launch === undefined;

  return [
    {
      name: "level format: a trampoline round-trips px -> m -> px",
      pass: a === b,
      detail: a === b ? "byte-identical" : `\n  authored ${a}\n  round    ${b}`,
    },
    {
      name: "level format: a bounce is a ratio and a launch is a speed",
      pass: units,
      detail: units
        ? "bounce 0.6 unchanged, launch 900 px/s -> 9 m/s"
        : `bounce ${scaled.bodies[0]!.bounce}, launch ${scaled.bodies[0]!.launch}`,
    },
    {
      name: "editor: a trampoline keeps its throw through a save, and a wall gains none",
      pass: kept,
      detail: kept
        ? "bounce and launch survive, and stay off a body that authors neither"
        : JSON.stringify([saved.bodies[0], saved.bodies[1]]),
    },
  ];
}

// A chain end is an ANCHOR OBJECT on a body, and the two halves of that are
// checked here because neither fails loudly. A migration that put the anchor in
// the wrong place gives a chain that is a few centimetres off and still swings;
// an anchor that did not ride its body would only show once something moved.
function chainAnchors(): CaseResult[] {
  // A body a long way out AND turned, which is what a body-local placement gets
  // wrong in two different ways at once.
  const rot = Math.PI / 6;
  const raw: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      { kind: "static", x: 0, y: 0, rot: 0, objects: [{ type: "collision", shape: { kind: "rect", w: 40, h: 40 } }] },
      { kind: "rigid", x: 300, y: -120, rot, objects: [{ type: "collision", shape: { kind: "rect", w: 40, h: 40 } }] },
    ],
    // Authored the retired way: a body INDEX and a WORLD point per end.
    chains: [{ a: { body: 0, x: 0, y: 0 }, b: { body: 1, x: 320, y: -100 } }],
  };
  const d = normalizeLevelData(raw);
  const anchors = d.bodies.flatMap((b) =>
    b.objects.filter(isAnchorObject).map((o) => ({ body: b, anchor: o })),
  );
  const chain = d.chains![0]!;
  // Two anchors, one per body, and the chain names them rather than the bodies.
  const shaped =
    anchors.length === 2 &&
    typeof chain.a === "number" &&
    chain.a === anchors[0]!.anchor.id &&
    chain.b === anchors[1]!.anchor.id;
  // ...and the placement survives the trip into the body's frame. The end
  // authored at world (320, -100) has to resolve back to exactly that, which is
  // the half a rotated body is what tests at all.
  const back = worldPlacement(anchors[1]!.body, anchors[1]!.anchor).pos;
  const placed = Math.abs(back.x - 320) < 1e-9 && Math.abs(back.y - -100) < 1e-9;
  // ...and it RIDES. Turn the body another quarter turn and the anchor's world
  // point turns with it, with nothing re-derived and nothing else touched.
  const turned = { ...anchors[1]!.body, rot: rot + Math.PI / 2 };
  const after = worldPlacement(turned, anchors[1]!.anchor).pos;
  const before = back.sub(new Vec2(anchors[1]!.body.x, anchors[1]!.body.y));
  const want = before.rotated(Math.PI / 2).add(new Vec2(turned.x, turned.y));
  const rode = after.distanceTo(want) < 1e-9;
  // Loading twice must not mint a second pair. The gate rewrites the chain to
  // the new form, so the second pass has nothing legacy left to convert -
  // getting this wrong doubled the anchors of the real level on every save.
  const twice = normalizeLevelData(d);
  const stable = twice.bodies.flatMap((b) => b.objects.filter(isAnchorObject)).length === 2;
  // The same, through the EDITOR, which is where the anchors have to survive as
  // objects and the chain as a pair of ids.
  const round = modelToFlatDisk(modelFromDisk(raw));
  const kept =
    round.chains?.length === 1 &&
    round.bodies.flatMap((b) => b.objects.filter(isAnchorObject)).length === 2;

  return [
    {
      name: "chains: a retired chain end becomes an anchor object the chain names by id",
      pass: shaped,
      detail: shaped ? `2 anchors, chain ${chain.a} → ${chain.b}` : JSON.stringify(chain),
    },
    {
      name: "chains: the anchor lands exactly where it was authored in world space",
      pass: placed,
      detail: placed ? "(320, -100) through a body turned 30°" : `(${back.x.toFixed(6)}, ${back.y.toFixed(6)})`,
    },
    {
      name: "chains: and rides its body from then on, with nothing re-derived",
      pass: rode,
      detail: rode ? "turned with the body" : `off by ${after.distanceTo(want).toFixed(6)} m`,
    },
    {
      name: "chains: loading a migrated level again mints no second pair of anchors",
      pass: stable,
      detail: stable ? "2 anchors, unchanged on a second pass" : `${twice.bodies.flatMap((b) => b.objects.filter(isAnchorObject)).length} anchors`,
    },
    {
      name: "chains: anchors and the chain that names them survive the editor round trip",
      pass: kept,
      detail: kept ? "2 anchors, 1 chain" : JSON.stringify(round.chains),
    },
  ];
}

// The glass ball's chain is laid on past its loop only as far as the loop's
// inner edge (`stopAtLoop`), so no link shows in the middle of the ball - and
// the links WOUND round the ball, which lie on its surface nearer the centre
// than the loop is, are all still laid (session-277f: a cut by distance from
// the centre took the whole coil). Anchor straight above, one and a half turns
// round the surface, the loop, the centre: the run `ChainLayer.sync` builds.
function glassBallChainEnd(): CaseResult[] {
  const radius = 0.12;
  const centre = new Vec2(0, 0);
  const loopArm = radius + BallPlayer.LOOP_GAP;
  const edge = radius + BallPlayer.LOOP_GAP - BallPlayer.LOOP_RADIUS;
  const coil: Vec2[] = [new Vec2(0, -1)];
  for (let i = 0; i <= 48; i++) {
    const a = -Math.PI / 2 + (i / 32) * 2 * Math.PI;
    coil.push(centre.add(new Vec2(Math.cos(a), Math.sin(a)).mul(radius)));
  }
  coil.push(centre.add(new Vec2(0, loopArm)));
  const links = (points: Vec2[]): ChainLink[] => {
    const laid: ChainLink[] = [];
    walkChain(points, (link) => laid.push(link));
    return laid;
  };
  // Every link up to the loop is laid, at the same place: the cut is past it.
  const wound = links(coil);
  const woundRun = [...coil, centre];
  stopAtLoop(woundRun, radius);
  const laid = links(woundRun);
  const onSurface = wound.filter((l) => l.mid.distanceTo(centre) < loopArm).length;
  const allLaid = wound.length <= laid.length && wound.every((l, i) => l.mid.distanceTo(laid[i]!.mid) < 1e-12);
  // Nothing laid past the loop reaches deeper than its inner edge. A link is
  // drawn `CHAIN_LINK_LEN` long inside along its own heading, centred on its
  // chord (`ChainLayer.lay`), so its inner ends are `mid ± dir * LEN / 2`.
  // The link hooked through the loop off a coil leaves the surface at a slant,
  // not pointing at the centre: bounding it as if it did (`|mid| - LEN / 2`)
  // put an end 11 mm deeper than the link reaches.
  const deepest = (run: ChainLink[], from: number) =>
    Math.min(
      ...run.slice(from).flatMap((l) => [-1, 1].map((s) => l.mid.add(l.dir.mul((s * CHAIN_LINK_LEN) / 2)).distanceTo(centre))),
    );
  const past = laid.length - wound.length;
  const woundDeepest = past > 0 ? deepest(laid, wound.length) : Infinity;
  // A plain hang, anchor → loop → centre, as the report that made the cut.
  const hang = [new Vec2(0, -1), centre.add(new Vec2(0, -loopArm)), centre];
  stopAtLoop(hang, radius);
  const hung = links(hang);
  const hangDeepest = deepest(hung, 0);
  return [
    {
      name: "glass chain: every link wound round the ball is laid",
      pass: onSurface >= 25 && allLaid,
      detail: `${onSurface} on the surface; ${laid.length} laid of ${wound.length} up to the loop`,
    },
    {
      name: "glass chain: ...and none past the loop reaches deeper than its inner edge",
      pass: woundDeepest >= edge - 1e-12 && hangDeepest >= edge - 1e-12 && hung.length > 0,
      detail:
        `inner ends at ${(Math.min(woundDeepest, hangDeepest) * 1000).toFixed(2)} mm from the centre, edge ${(edge * 1000).toFixed(2)} mm ` +
        `(${past} past the loop off the coil, ${hung.length} hung)`,
    },
  ];
}

// A chain's WRAP POINTS (`ChainData.via`) and a piece's collision MASK are both
// content the format has to carry unchanged: through the pixel-to-metre scale
// every load applies, and through the editor, where a wrap point is an anchor
// item like the ends and the mask is a row of per-piece checkboxes. Neither
// failing is loud - a dropped `via` is a chain that hangs straight, a dropped
// mask is a rim the chain suddenly winds onto.
//
// The rim is authored in the RETIRED spelling (`wrappable: false`), so the
// migration to `passes: ["chain"]` is asserted at the same time and on the one
// gate it runs in (`normalizeLevelData`). A level on disk still carries the old
// key; what comes out of the gate never does.
function chainWrapPoints(): CaseResult[] {
  const raw: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "rigid",
        pivot: true,
        x: 0,
        y: 0,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "circle", r: 100 }, wrappable: false },
          { type: "collision", shape: { kind: "circle", r: 25 } },
          { type: "anchor", id: 1, x: 0, y: -25 },
        ],
      },
      {
        kind: "static",
        x: 300,
        y: -300,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 40, h: 20 } },
          { type: "anchor", id: 2, x: -20, y: -10 },
        ],
      },
      {
        kind: "rigid",
        x: 320,
        y: 100,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 60, h: 60 } },
          { type: "anchor", id: 3, x: 0, y: -30 },
        ],
      },
    ],
    chains: [{ a: 1, b: 3, via: [2] }],
  };
  const scaled = scaleLevelData(raw, 0.01);
  const viaScaled = JSON.stringify(scaled.chains?.[0]?.via) === "[2]";
  const rim = scaled.bodies[0]!.objects[0]!;
  const flagScaled =
    rim.type === "collision" &&
    JSON.stringify(rim.passes) === '["chain"]' &&
    rim.wrappable === undefined;

  const round = modelToFlatDisk(modelFromDisk(raw));
  const rc = round.chains?.[0];
  const viaKept =
    round.chains?.length === 1 &&
    rc !== undefined &&
    typeof rc.a === "number" &&
    Array.isArray(rc.via) &&
    rc.via.length === 1 &&
    round.bodies.flatMap((b) => b.objects.filter(isAnchorObject)).some((o) => o.id === rc.via![0]) &&
    round.bodies[1]!.objects.some((o) => isAnchorObject(o) && o.id === rc.via![0]);
  const roundRim = round.bodies[0]!.objects[0]!;
  const roundHub = round.bodies[0]!.objects[1]!;
  const flagKept =
    roundRim.type === "collision" &&
    JSON.stringify(roundRim.passes) === '["chain"]' &&
    roundHub.type === "collision" &&
    roundHub.passes === undefined;

  return [
    {
      name: "chains: a wrap point and a piece's mask survive the scale every load applies",
      pass: viaScaled && flagScaled,
      detail: viaScaled && flagScaled ? 'via [2], rim passes ["chain"]' : JSON.stringify({ via: scaled.chains?.[0]?.via, rim }),
    },
    {
      name: "chains: ...and the editor round trip, the wrap point as an anchor on the beam",
      pass: viaKept && flagKept,
      detail: viaKept && flagKept ? "1 chain, via on body 1, rim masked, hub not" : JSON.stringify({ chain: rc, rim: roundRim, hub: roundHub }),
    },
  ];
}

// CHECKPOINTS: named spawns, reached by `?checkpoint=NAME` (see
// `CheckpointData`).
//
// Three things are worth holding, and all three are silent when they break. The
// placement is a LENGTH and the name is not, which is the units trap water and
// the trampoline both set. The editor rewrites the file every 750 ms, so a
// checkpoint it does not know about is a checkpoint deleted the first time the
// level is opened - and it must land in `checkpoints` rather than in `notes`,
// since it is authored on the notes layer beside the annotations. And the
// lookup is what the URL asks through, so the trimming and the case-folding are
// the feature rather than a nicety.
function checkpointFormat(): CaseResult[] {
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 300,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 300, h: 40 } }],
      },
    ],
    notes: [{ kind: "text", x: 0, y: -100, rot: 0, w: 240, h: 80, text: "why", size: 12 }],
    checkpoints: [
      { name: "vines", x: 400, y: -200 },
      { name: "the gap", x: -800, y: 120 },
    ],
  };
  const list = (d: LevelData): string => JSON.stringify(d.checkpoints);
  const a = list(scaleLevelData(normalizeLevelData(authored), 1));
  const b = list(scaleLevelData(scaleLevelData(normalizeLevelData(authored), PX), PIXELS_PER_METER));
  const scaled = scaleLevelData(normalizeLevelData(authored), PX);
  const units = scaled.checkpoints?.[0]?.x === 4 && scaled.checkpoints[0]?.name === "vines";

  const saved = modelToFlatDisk(modelFromDisk(authored));
  const kept =
    saved.checkpoints?.length === 2 &&
    saved.checkpoints[1]?.name === "the gap" &&
    Math.round(saved.checkpoints[1].x) === -800 &&
    // ...and the annotation beside them is still an annotation: the two share a
    // layer in the editor and must not share a list on disk.
    saved.notes?.length === 1 &&
    saved.notes[0]?.kind === "text";

  // Asked for the way a playtester types it: a different case, with the spaces
  // a browser leaves on either side of a pasted name.
  const moved = spawnAtCheckpoint(authored, " The Gap ");
  const hit = moved.player.x === -800 && moved.player.y === 120 && authored.player.x === 0;
  const missed = spawnAtCheckpoint(authored, "nowhere");
  const none = spawnAtCheckpoint(authored, null);
  const left = missed.player.x === 0 && none.player.x === 0;

  // A name nothing can ask for, and a name that would answer to something
  // else's request. Both are mid-edit states rather than errors, so the
  // conversion KEEPS them - this function is the editor's save as well as the
  // game's load, and dropping one deletes a marker that was placed a moment ago
  // and not yet named. What they do at the lookup is the assertion: a blank
  // request matches nothing, and a repeated name keeps meaning the first.
  const slippy: RawLevelData = {
    ...authored,
    checkpoints: [
      { name: "vines", x: 400, y: -200 },
      { name: "  ", x: 0, y: 0 },
      { name: "VINES", x: 999, y: 999 },
    ],
  };
  const slips = scaleLevelData(normalizeLevelData(slippy), 1);
  const kept3 = slips.checkpoints?.length === 3;
  const firstWins = spawnAtCheckpoint(slippy, "vines").player.x === 400;
  const blankAsks = spawnAtCheckpoint(slippy, "   ").player.x === 0;
  const slipsHandled = kept3 && firstWins && blankAsks;

  return [
    {
      name: "level format: a checkpoint round-trips px -> m -> px",
      pass: a === b,
      detail: a === b ? "byte-identical" : `\n  authored ${a}\n  round    ${b}`,
    },
    {
      name: "level format: a checkpoint's placement is a length and its name is not",
      pass: units,
      detail: units
        ? "x 400 px -> 4 m, name unchanged"
        : `x ${scaled.checkpoints?.[0]?.x}, name ${scaled.checkpoints?.[0]?.name}`,
    },
    {
      name: "editor: a checkpoint survives a save, and stays out of the notes",
      pass: kept,
      detail: kept
        ? "2 checkpoints, 1 note"
        : JSON.stringify({ checkpoints: saved.checkpoints, notes: saved.notes }),
    },
    {
      name: "level format: ?checkpoint= moves the spawn, trimmed and ignoring case",
      pass: hit,
      detail: hit
        ? "' The Gap ' -> (-800, 120), the level itself untouched"
        : JSON.stringify(moved.player),
    },
    {
      name: "level format: an unknown or absent checkpoint leaves the spawn alone",
      pass: left,
      detail: left ? "both start at the level's spawn" : JSON.stringify([missed.player, none.player]),
    },
    {
      name: "level format: a blank or repeated checkpoint name is kept, and asks for nothing",
      pass: slipsHandled,
      detail: slipsHandled
        ? "3 of 3 written; `vines` finds the first, a blank request finds none"
        : JSON.stringify({ kept: slips.checkpoints?.length, firstWins, blankAsks }),
    },
  ];
}

// THE LEVEL BLOCK and the FINISH KIND (see `LevelMetaData` and the `finish`
// body kind), held to the two things that carry them.
//
// Neither is a length, so both have to cross `scaleLevelData` untouched - the
// units trap the trampoline's `bounce`/`launch` pair sets, and the same silent
// failure: a title is not a number, but a field the scaler does not enumerate is
// DROPPED rather than reported, and the loss shows up as a level that has fallen
// off the menu with nothing to say why.
//
// And the editor rewrites the whole file every 750 ms, so a block it does not
// carry is a block deleted the first time the level is opened. That is what the
// `hang` flag and the `environment` block each cost an afternoon to learn, and
// it is what `EdModel.meta` exists for.
function levelMetaFormat(): CaseResult[] {
  const authored: RawLevelData = {
    meta: { title: "The Long Fall", intro: true },
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 300,
        rot: 0,
        objects: [{ type: "collision", shape: { kind: "rect", w: 300, h: 40 } }],
      },
      {
        // The finish line: a region across the way out. The gantry that marks
        // it is a model's to draw.
        kind: "finish",
        x: 100,
        y: -100,
        rot: 0,
        objects: [{ type: "collision", shape: { kind: "rect", w: 520, h: 450 } }],
      },
    ],
  };

  const meta = (d: LevelData): string => JSON.stringify(d.meta);
  const a = meta(scaleLevelData(normalizeLevelData(authored), 1));
  const b = meta(scaleLevelData(scaleLevelData(normalizeLevelData(authored), PX), PIXELS_PER_METER));
  const scaled = scaleLevelData(normalizeLevelData(authored), PX);
  // A title and a kind are not lengths and the region's own width is: the block
  // and the kind cross whole while the geometry beside them converts, which is
  // the split that says the scaler read all three and mixed none of them up.
  const gate = scaled.bodies[1]!;
  const gateShape = gate.objects[0]!;
  const units =
    scaled.meta?.title === "The Long Fall" &&
    scaled.meta.intro === true &&
    gate.kind === "finish" &&
    gateShape.type === "collision" &&
    gateShape.shape.kind === "rect" &&
    gateShape.shape.w === 5.2;

  const saved = modelToFlatDisk(modelFromDisk(authored));
  const savedGate = saved.bodies[1]!;
  const kept =
    saved.meta?.title === "The Long Fall" &&
    saved.meta.intro === true &&
    saved.meta.unlisted === undefined &&
    savedGate.kind === "finish";
  // ...and a level that authors NO block writes none, which is what keeps every
  // level from before the field byte-identical through a save.
  const { meta: _dropped, ...bare } = authored;
  const bareSaved = modelToFlatDisk(modelFromDisk(bare as RawLevelData));
  const silent = bareSaved.meta === undefined;

  return [
    {
      name: "level format: the level block round-trips px -> m -> px",
      pass: a === b,
      detail: a === b ? "byte-identical" : `\n  authored ${a}\n  round    ${b}`,
    },
    {
      name: "level format: a title and a body kind are not lengths, and the region beside them is",
      pass: units,
      detail: units
        ? "title and `finish` unchanged, the gate 520 px -> 5.2 m"
        : JSON.stringify({ meta: scaled.meta, kind: gate.kind, shape: gateShape }),
    },
    {
      name: "editor: the level block and the finish line survive a save",
      pass: kept,
      detail: kept
        ? "title, intro and the `finish` kind all written back"
        : JSON.stringify({ meta: saved.meta, kind: savedGate.kind, objects: savedGate.objects.length }),
    },
    {
      name: "editor: a level that authors no level block still writes none",
      pass: silent,
      detail: silent ? "no `meta` key" : JSON.stringify(bareSaved.meta),
    },
  ];
}

// THE EDITOR'S CLIPBOARD (see `editor/clipboard.ts`): a fragment of a level
// file, as text, so Ctrl+C in one tab reaches Ctrl+V in another.
//
// What is asserted here is that the payload is LOSSLESS, because that is where
// the failure is silent: a copy is a save of a sub-model, so anything the
// serialisation forgets - a chain, a vine, a wrap point, a body's own frame -
// comes back as an assembly that is missing a piece, with
// nothing to report. It is the same trap the format's own round trips cover,
// one scope down.
//
// What is NOT asserted here is the id REMINTING, which happens inside the
// editor's `cloneBodies` against the target model and cannot be reached from a
// pure case. That half is checked in a real browser, two tabs, which is the
// only place the system clipboard exists at all.
function clipboardPayload(): CaseResult[] {
  // A beam with a chain to a crate, a vine off the beam, and a wrap point on a
  // third body - one of everything a payload has to carry.
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    // A level block, so its staying out of the copy is asked of something.
    meta: { title: "Clipboard" },
    bodies: [
      {
        kind: "static",
        x: 100,
        y: -300,
        rot: 0.2,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 200, h: 20 } },
          { type: "anchor", id: 1, x: -90, y: 0 },
          { type: "anchor", id: 4, x: 90, y: 0 },
        ],
      },
      {
        kind: "rigid",
        x: 300,
        y: -100,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 60, h: 60 } },
          { type: "anchor", id: 2, x: 0, y: -30 },
        ],
      },
      {
        kind: "static",
        x: 200,
        y: -200,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "circle", r: 20 } },
          { type: "anchor", id: 3, x: 0, y: -20 },
        ],
      },
    ],
    chains: [{ a: 1, b: 2, via: [3], length: 400 }],
    vines: [{ anchor: 4, length: 250, stiffness: 0 }],
  };

  const source = modelFromDisk(authored);
  const payload = writeClipboard(source, source.items);
  const parsed = readClipboard(payload);
  const back = parsed ? modelToFlatDisk(parsed) : null;
  const saved = modelToFlatDisk(source);

  // Everything is there, and the relations still name anchors that exist.
  const anchorIds = (d: LevelData): number[] =>
    d.bodies.flatMap((b) => b.objects.filter(isAnchorObject).map((o) => o.id)).sort((x, y) => x - y);
  const whole =
    back !== null &&
    back.bodies.length === saved.bodies.length &&
    back.chains?.length === 1 &&
    back.vines?.length === 1 &&
    JSON.stringify(anchorIds(back)) === JSON.stringify(anchorIds(saved)) &&
    JSON.stringify(back.chains![0]!.via) === JSON.stringify(saved.chains![0]!.via) &&
    back.vines![0]!.anchor === saved.vines![0]!.anchor;

  // ...and it is the SAME serialisation a save performs, which is what makes
  // the round-trip cases above hold a copy as well as a save.
  //
  // To within float noise rather than byte for byte, and the distinction is the
  // payload's own: a copy crosses the pixel-to-metre conversion twice where a
  // save crosses it once, so a vertex authored at -90 px comes back at
  // -90.00000000000003. A nanometre is not a difference an author can author,
  // and a byte comparison here would be a case that fails on arithmetic
  // associativity rather than on anything a copy lost.
  const near = (x: unknown, y: unknown): boolean => {
    if (typeof x === "number" && typeof y === "number") return Math.abs(x - y) <= 1e-9;
    if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => near(v, y[i]));
    if (typeof x === "object" && x !== null && typeof y === "object" && y !== null) {
      const kx = Object.keys(x).sort();
      const ky = Object.keys(y).sort();
      return JSON.stringify(kx) === JSON.stringify(ky) && kx.every((k) => near((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]));
    }
    return x === y;
  };
  const same = back !== null && near(back.bodies, saved.bodies);

  // The level-wide blocks are NOT in it: none of them is a thing in the level,
  // and a paste that brought a spawn would move the target level's.
  // Asked of the payload itself (a tree fragment): no level-wide key, and no
  // spawn node among what it carries.
  const parsedRaw = JSON.parse(payload) as { meta?: unknown; environment?: unknown; camera?: unknown; player?: unknown; nodes?: LevelNode[] };
  let spawns = 0;
  const countSpawns = (list: readonly LevelNode[]): void => {
    for (const n of list) {
      if (n.type === "Spawn2D") spawns++;
      if (n.children) countSpawns(n.children);
    }
  };
  countSpawns(parsedRaw.nodes ?? []);
  const fragment =
    parsed !== null &&
    parsedRaw.meta === undefined &&
    parsedRaw.environment === undefined &&
    parsedRaw.camera === undefined &&
    parsedRaw.player === undefined &&
    spawns === 0;

  // A paste of something that is not a payload does nothing rather than
  // throwing: the input is whatever happened to be on the system clipboard.
  const junk =
    readClipboard("not json at all") === null &&
    readClipboard('{"hello":1}') === null &&
    readClipboard(JSON.stringify({ "rope-clipboard": 99, bodies: [] })) === null;

  return [
    {
      name: "clipboard: a copied assembly carries its chains, its vines and its wrap points",
      pass: whole,
      detail: whole
        ? `${back!.bodies.length} bodies, 1 chain (via ${JSON.stringify(back!.chains![0]!.via)}), 1 vine, anchors ${anchorIds(back!).join(",")}`
        : JSON.stringify({ bodies: back?.bodies.length, chains: back?.chains, vines: back?.vines }),
    },
    {
      name: "clipboard: ...and the payload is the same serialisation a save writes",
      pass: same,
      detail: same ? "the same bodies, to within a nanometre" : "the copy and the save disagree",
    },
    {
      name: "clipboard: the spawn, the level block and the environment stay out of it",
      pass: fragment,
      detail: fragment ? "a fragment, not a level" : JSON.stringify({ meta: parsedRaw.meta, env: parsedRaw.environment, camera: parsedRaw.camera, player: parsedRaw.player, spawns }),
    },
    {
      name: "clipboard: text that is not a payload is ignored rather than fatal",
      pass: junk,
      detail: junk ? "a sentence, a stray object and a future version all decline" : "something that is not a payload was accepted",
    },
    ...decorationClipboardCases(),
  ];
}

// A copy of a placed decoration alone (since 2026-12-01): its paste stands it
// on the rock under the pointer (`pasteDecorations` in editor.ts), so the
// payload has to say it is decorations, carry the rock it stood on (for where
// it was in the world) and none of that rock's other decorations, and keep
// what makes it the same plant: seed, settings, turn and size.
function decorationClipboardCases(): CaseResult[] {
  const fern = {
    type: "Decoration3D",
    id: "fern-copied",
    name: "Fern",
    kind: "fern",
    onRock: { p: [30, 40, 50], n: [0, 1, 0] },
    turn: [0, 0.38268343236508984, 0, 0.9238795325112867],
    scale: [2, 2, 2],
    seed: 4242,
    settings: { brightness: 0.6 },
  };
  const other = { ...fern, id: "fern-left-behind", name: "Fern2", seed: 7 };
  const tree = {
    format: TREE_FORMAT,
    nodes: [
      {
        type: "Formation3D",
        id: "rock-a",
        name: "Rock",
        generator: "solid",
        params: { seed: 1 },
        guide: { kind: "solid", tree: { prim: "box", size: [100, 100, 100] } },
        x: 500,
        y: -200,
        z: -300,
        children: [fern, other],
      },
    ],
  } as unknown as LevelTree;
  const model = modelFromTree(scaleLevelTree(tree, PX));
  const copied = model.items.find((i) => i.decoration?.id === "fern-copied")!;
  const rockOf = (m: EdModel, d: EdItem): EdItem | undefined => m.items.find((i) => i.object === "formation" && i.formation?.id === d.decoration!.formation);
  const worldOf = (m: EdModel, d: EdItem): THREE.Vector3 => new THREE.Vector3(...d.decoration!.onRock.p).applyMatrix4(itemMatrix(rockOf(m, d)!));
  const payload = writeClipboard(model, [copied], true);
  const arrived = readClipboard(payload);
  const decs = arrived?.items.filter((i) => i.object === "decoration") ?? [];
  const got = decs[0];
  const carried =
    isDecorationCopy(payload) &&
    !isDecorationCopy(writeClipboard(model, [copied])) &&
    decs.length === 1 &&
    !!got &&
    !!rockOf(arrived!, got) &&
    worldOf(arrived!, got).distanceTo(worldOf(model, copied)) < 1e-9;
  const same =
    !!got &&
    got.decoration!.seed === 4242 &&
    JSON.stringify(got.decoration!.turn) === JSON.stringify(fern.turn) &&
    JSON.stringify(got.decoration!.scale) === JSON.stringify(fern.scale) &&
    got.decoration!.settings?.["brightness"] === 0.6;
  return [
    {
      name: "clipboard: a decoration copied alone says so, with its rock and without the rock's other decorations",
      pass: carried,
      detail: carried
        ? "marked, one decoration, its rock along, the same world point"
        : JSON.stringify({ marked: isDecorationCopy(payload), items: arrived?.items.map((i) => `${i.object}:${i.decoration?.id ?? i.formation?.id ?? ""}`) }),
    },
    {
      name: "clipboard: ...and keeps its seed, settings, turn and size",
      pass: same,
      detail: same ? "the same plant" : JSON.stringify(got?.decoration ?? null),
    },
  ];
}

// A conveyor belt as the renderers and the editor see it (docs/conveyors.md,
// "Rendering" and "The editor"). What these can say without a GPU: that the 3D
// tread's allocation-free placement IS the loop's own closed form, that the
// tread's pitch closes round the loop and its phase runs with the speed's
// sign, that the band is its own ring of geometry - outer wall on the loop with
// arc-length UVs that close on a whole number of repeats, inner wall a
// thickness in, caps at the width - whose texture the sim clock scrolls, that
// an untextured belt keeps a ring of cleats inside its band, that the 2D
// outline is the band with its hollow, and that the editor keeps every field
// of the shape and refuses what is not a belt. What they cannot say is how it
// looks, which is `cli shot --3d --frames` on TEST_BELT.
function beltRendering(): CaseResult[] {
  const out: CaseResult[] = [];
  // The drive: a small wheel top-left, a large one right, a medium one
  // bottom-left, under a 5 cm band.
  const wheelsM = [
    { x: 0, y: 0, r: 0.15 },
    { x: 1.7, y: 0.3, r: 0.45 },
    { x: 0.3, y: 1.3, r: 0.25 },
  ];
  const thickness = 0.05;
  const loop = buildBeltLoop(
    wheelsM.map((w) => ({ c: new Vec2(w.x, w.y), r: w.r })),
    thickness,
  );

  // The tread's frame against `beltPointAt` / `beltTangentAt`, over several
  // laps either way, so the reduction and every segment are exercised.
  let worst = 0;
  const frame = { x: 0, y: 0, tx: 0, ty: 0 };
  for (let k = -1000; k <= 1000; k++) {
    const s = (k / 1000) * loop.total * 2.3;
    beltFrameAt(loop, s, frame);
    const p = beltPointAt(loop, s);
    const t = beltTangentAt(loop, s);
    worst = Math.max(worst, Math.hypot(frame.x - p.x, frame.y - p.y), Math.hypot(frame.tx - t.x, frame.ty - t.y));
  }
  out.push({
    name: "belt: the 3D tread's allocation-free frame is the loop's own point and tangent",
    pass: worst < 1e-9,
    detail: `worst disagreement ${worst.toExponential(2)} over 2001 stations, 4.6 laps`,
  });

  // A whole number of pitches round the loop (no seam), near the nominal 20 cm,
  // and the phase carried the way the speed's sign says: positive advances `s`,
  // which is clockwise on screen, and a negative belt runs the pattern back.
  const pitch = beltTreadPitch(loop);
  const n = loop.total / pitch;
  const dt = 1 / 60;
  const fwd = beltTreadPhase(loop, 1.5, dt);
  const back = beltTreadPhase(loop, -1.5, dt);
  out.push({
    name: "belt: the tread's pitch closes round the loop and its phase runs with the speed's sign",
    pass:
      Math.abs(n - Math.round(n)) < 1e-9 &&
      Math.abs(pitch - BELT_TREAD_PITCH) < BELT_TREAD_PITCH * 0.5 &&
      Math.abs(fwd - 1.5 * dt) < 1e-12 &&
      Math.abs(back - (pitch - 1.5 * dt)) < 1e-12 &&
      beltRenderTime(0, 1) === 0 &&
      Math.abs(beltRenderTime(60, 0.5) - 59.5 / 60) < 1e-12,
    detail: `P ${loop.total.toFixed(4)} m = ${n.toFixed(6)} x ${pitch.toFixed(4)} m; one frame at +/-1.5 m/s: ${fwd.toFixed(4)} / ${back.toFixed(4)}`,
  });

  // A body with a belt, collided and drawn from the one shape (its band's look
  // is on the shape, `BeltLook`), through the real build and the real visual.
  const px = PIXELS_PER_METER;
  const belt = {
    kind: "belt" as const,
    wheels: wheelsM.map((w) => ({ x: w.x * px, y: w.y * px, r: w.r * px })),
    thickness: thickness * px,
    speed: 1.5 * px,
  };
  const raw: RawLevelData = {
    player: { x: 0, y: -200, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 40,
        y: 60,
        rot: 0.2,
        color: "#555555",
        opacity: 0.5,
        friction: 1,
        objects: [
          // A flat fill: the one surface that needs no canvas and no download.
          { type: "collision", shape: { ...belt, width: 0.5 * px, texture: SOLID_SURFACE } },
        ],
      },
    ],
  };
  const built = buildLevelBodies(new World(), scaleLevelData(raw, 1 / PIXELS_PER_METER), () => {});
  const b = built.bodies[0]!;
  const visual = new BodyVisual(b.body, b);
  const meshes: THREE.Mesh[] = [];
  visual.root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
  });
  const cleats = meshes.find((m) => (m as THREE.InstancedMesh).isInstancedMesh) as
    | THREE.InstancedMesh
    | undefined;
  const solids = meshes.filter((m) => m !== cleats);
  // The cleat ring in the belt's own frame, where the loop is
  // (wheel 0 at the origin): every centre inside the outline, within a
  // tread's depth of it, and never on it.
  const outline = beltOutline(loop);
  const m4 = new THREE.Matrix4();
  const at = new THREE.Vector3();
  let inside = true;
  let nearest = Infinity;
  let farthest = 0;
  const centres: Vec2[] = [];
  for (let k = 0; k < (cleats?.count ?? 0); k++) {
    cleats!.getMatrixAt(k, m4);
    at.setFromMatrixPosition(m4);
    const c = new Vec2(at.x, -at.y);
    centres.push(c);
    if (!loopContainsPoint(outline, c)) inside = false;
    const d = beltNearest(loop, c).distSq ** 0.5;
    nearest = Math.min(nearest, d);
    farthest = Math.max(farthest, d);
  }
  const depth = beltTreadDepth(loop);
  const ringUv = solids[0]?.geometry.getAttribute("uv");
  out.push({
    name: "belt: an untextured belt draws ONE band and a ring of cleats inside the band",
    pass:
      solids.length === 1 &&
      ringUv !== undefined &&
      cleats !== undefined &&
      cleats.count === Math.round(n) &&
      inside &&
      nearest > 0 &&
      farthest < depth &&
      depth < thickness,
    detail: `${solids.length} band(s), ${cleats?.count ?? 0} cleats (pitch count ${Math.round(n)}); centres ${nearest.toFixed(4)}..${farthest.toFixed(4)} m inside, tread depth ${depth.toFixed(3)} m in a ${thickness} m band`,
  });

  // The sim clock carries them: a frame of 1.5 m/s later every cleat has moved
  // 2.5 cm along the loop in +s. Measured as the arc length each centre
  // projects to, which is where the cleat sits along the loop.
  visual.sync(1, 1 / 60);
  let moved = Infinity;
  let movedMax = 0;
  for (let k = 0; k < (cleats?.count ?? 0); k++) {
    cleats!.getMatrixAt(k, m4);
    at.setFromMatrixPosition(m4);
    const s0 = beltNearest(loop, centres[k]!).s;
    const s1 = beltNearest(loop, new Vec2(at.x, -at.y)).s;
    let ds = s1 - s0;
    if (ds < -loop.total / 2) ds += loop.total;
    moved = Math.min(moved, ds);
    movedMax = Math.max(movedMax, ds);
  }
  visual.dispose();
  out.push({
    name: "belt: the cleats ride the loop in the belt's sense at its speed, by the sim clock",
    // Loose: a centre inside a roller's arc projects onto the arc at a
    // radius-scaled arc length, so it is a band either side of 2.5 cm.
    pass: cleats !== undefined && moved > 0.02 && movedMax < 0.03,
    detail: `per-cleat advance over one frame at 1.5 m/s: ${(moved * 100).toFixed(2)}..${(movedMax * 100).toFixed(2)} cm (2.5 cm on the loop)`,
  });

  // THE RING, textured: its own geometry, measured directly (a generated
  // surface needs a canvas to build, which a headless case has not got).
  const width = 0.5;
  const tile = 0.6;
  const ring = new BeltRing(loop, width, tile, 1.5);
  const pos = ring.geometry.getAttribute("position");
  const nor = ring.geometry.getAttribute("normal");
  const uv = ring.geometry.getAttribute("uv");
  const stations = beltRingStations(loop);
  const PER = pos.count / stations.length;
  // Per station: outer wall (2), front cap (2), inner wall (2), back cap (2).
  let worstOuter = 0;
  let worstInner = 0;
  let worstNormal = 0;
  let zs = new Set<number>();
  for (let j = 0; j < stations.length; j++) {
    const at = (k: number): Vec2 => new Vec2(pos.getX(j * PER + k), -pos.getY(j * PER + k));
    const onLoop = beltPointAt(loop, stations[j]!);
    worstOuter = Math.max(worstOuter, at(0).distanceTo(onLoop), at(1).distanceTo(onLoop));
    const n = beltTangentAt(loop, stations[j]!).orthogonal();
    const innerAt = onLoop.sub(n.mul(thickness));
    worstInner = Math.max(worstInner, at(4).distanceTo(innerAt), at(5).distanceTo(innerAt));
    worstNormal = Math.max(
      worstNormal,
      Math.hypot(nor.getX(j * PER) - n.x, -nor.getY(j * PER) - n.y),
      Math.hypot(nor.getX(j * PER + 4) + n.x, -nor.getY(j * PER + 4) + n.y),
      Math.abs(nor.getZ(j * PER + 2) - 1),
      Math.abs(nor.getZ(j * PER + 6) + 1),
    );
    for (let k = 0; k < PER; k++) zs.add(Math.round(pos.getZ(j * PER + k) * 1e6) / 1e6);
  }
  zs = new Set([...zs].sort());
  out.push({
    name: "belt: the band is its own ring - outer wall on the loop, inner wall a thickness in, caps at the width",
    pass:
      PER === 8 &&
      worstOuter < 1e-6 &&
      worstInner < 1e-6 &&
      worstNormal < 1e-6 &&
      zs.size === 2 &&
      zs.has(width / 2) &&
      zs.has(-width / 2) &&
      (ring.geometry.getIndex()?.count ?? 0) === (stations.length - 1) * 4 * 6,
    detail: `${stations.length} stations x ${PER} vertices; outer ${worstOuter.toExponential(2)} m, inner ${worstInner.toExponential(2)} m, normals ${worstNormal.toExponential(2)}; z planes ${[...zs].join(", ")}`,
  });
  // u is arc length, at a rate that closes on a whole number of repeats: the
  // first and last stations are the same point with u a whole number of tiles
  // apart (no seam where s wraps), and u runs linearly with s everywhere, round
  // the wheels too (no stretching), on the outer wall and the caps' rim alike.
  const u0 = uv.getX(0);
  const uEnd = uv.getX((stations.length - 1) * PER);
  const laps = (uEnd - u0) / tile;
  const rate = (uEnd - u0) / loop.total;
  let worstRate = 0;
  for (let j = 1; j < stations.length; j++) {
    for (const k of [0, 2, 4, 6]) {
      worstRate = Math.max(worstRate, Math.abs(uv.getX(j * PER + k) - u0 - rate * stations[j]!));
    }
  }
  out.push({
    name: "belt: the running surface's u is arc length, closing on a whole number of repeats",
    pass: Math.abs(laps - Math.round(laps)) < 1e-4 && Math.abs(rate - 1) < 0.1 && worstRate < 1e-4,
    detail: `${laps.toFixed(6)} repeats of ${tile} m round a ${loop.total.toFixed(4)} m loop (u per metre of s ${rate.toFixed(6)}); worst departure from linear ${worstRate.toExponential(2)}`,
  });
  // The scroll: a frame of 1.5 m/s later, u has moved back 2.5 cm of arc (the
  // pattern carried forward in +s), the same at every vertex; a negative belt
  // runs it the other way; and the clock, not a counter, decides it.
  ring.sync(1 / 60);
  const du = uv.getX(0) - u0;
  let spread = 0;
  for (let j = 0; j < stations.length; j++) spread = Math.max(spread, Math.abs(uv.getX(j * PER + 3) - uv.getX(3) - (uv.getX(j * PER) - uv.getX(0))));
  const reverse = new BeltRing(loop, width, tile, -1.5);
  reverse.sync(1 / 60);
  const duBack = reverse.geometry.getAttribute("uv").getX(0) - u0;
  const period = beltTextureTile(loop, tile);
  out.push({
    name: "belt: the sim clock scrolls the running surface's texture at the belt's speed",
    pass:
      Math.abs(du + 0.025 * rate) < 1e-6 &&
      Math.abs(duBack + (period - 0.025) * rate) < 1e-5 &&
      spread < 1e-5,
    detail: `u moved ${du.toFixed(6)} at +1.5 m/s and ${duBack.toFixed(6)} at -1.5 m/s over one frame (repeat ${period.toFixed(4)} m of arc)`,
  });
  ring.geometry.dispose();
  reverse.geometry.dispose();

  // The 2D outline of a belt is its BAND: the outer loop with the inner one as
  // a hole, the hole a thickness inside everywhere.
  const band = outlineOfData({ ...belt, wheels: wheelsM, thickness });
  const hole = band.kind === "poly" ? (band.hole ?? []) : [];
  let worstHole = 0;
  for (const v of hole) worstHole = Math.max(worstHole, Math.abs(Math.sqrt(beltNearest(loop, v).distSq) - thickness));
  out.push({
    name: "belt: the 2D outline is the band - the outer loop with the inner loop as its hole",
    pass: band.kind === "poly" && hole.length > 10 && worstHole < 1e-9,
    detail: `${band.kind === "poly" ? band.verts.length : 0} outer and ${hole.length} inner points; inner loop ${worstHole.toExponential(2)} m off a thickness in`,
  });

  // The editor keeps every field, the wheel list and the matched link
  // included: the file comes back from the model byte-identical.
  const back2 = modelToFlatDisk(modelFromDisk(raw));
  const authoredObjects = (raw.bodies[0] as { objects: SceneObjectData[] }).objects;
  const kept = JSON.stringify(back2.bodies[0]!.objects) === JSON.stringify(authoredObjects);
  out.push({
    name: "belt: the editor round trip keeps every field of a belt - its wheel list included - and its matched twin",
    pass: kept,
    detail: kept ? "byte-identical objects" : JSON.stringify(back2.bodies[0]!.objects),
  });

  // The editor's one writer refuses what is not a belt, and a refused edit
  // leaves the belt as it was; inserting a wheel on a run changes nothing about
  // the loop (the new wheel touches the band); removing wheel 0 moves the item
  // onto the next wheel without moving the belt.
  const model = modelFromDisk(raw);
  const item = model.items.find((i) => i.object === "collision" && i.shape.kind === "belt")!;
  const shape = () => (item.shape.kind === "belt" ? item.shape : null)!;
  const before = JSON.stringify(beltShapeData(shape()));
  const w = shape().wheels;
  const idler = !setBelt(item, { wheels: [...w, { c: new Vec2(0.6, 0.55), r: 0.05 }] });
  const nested = !setBelt(item, { wheels: [w[0]!, w[1]!, { c: w[1]!.c.add(new Vec2(0.05, 0)), r: 0.2 }] });
  const flat = !setBelt(item, { thickness: 0 });
  const unchanged = JSON.stringify(beltShapeData(shape())) === before;
  const perimeter = beltLap(shape())!.perimeter;
  const inserted = beltInsertWheel(item, 1);
  const afterInsert = beltLap(shape())!.perimeter;
  // Every wheel but the removed one, in the world, before and after.
  const wheelCentres = (): Vec2[] => shape().wheels.map((wh) => item.pos.add(wh.c.rotated(item.rot)));
  const kept0 = wheelCentres().slice(1);
  const removed = beltRemoveWheel(item, 0);
  const kept1 = wheelCentres();
  let shifted = kept0.length === kept1.length ? 0 : Infinity;
  kept0.forEach((p, i) => (shifted = Math.max(shifted, p.distanceTo(kept1[i] ?? new Vec2(Infinity, 0)))));
  out.push({
    name: "belt: the editor refuses an idler, a disc inside another and a zero thickness; inserts on a run and removes wheel 0 without moving the belt",
    pass:
      idler &&
      nested &&
      flat &&
      unchanged &&
      inserted === 2 &&
      Math.abs(afterInsert - perimeter) < 1e-9 &&
      removed &&
      shape().wheels[0]!.c.x === 0 &&
      shape().wheels[0]!.c.y === 0 &&
      shifted < 1e-12,
    detail: `refused idler ${idler}, nested ${nested}, zero thickness ${flat}, unchanged ${unchanged}; inserted at ${inserted} (perimeter ${perimeter.toFixed(6)} -> ${afterInsert.toFixed(6)} m); wheel 0 removed ${removed}, the other wheels moved ${shifted.toExponential(2)} m`,
  });
  return out;
}

// THE AVATAR'S OWN SURFACE (render3d/avatarSurface.ts). Three facts, none of
// them visible in a picture that looks fine: the avatar's copy of the painted
// steel is a cache entry of its own, so its fog and its sky never leak onto a
// wall of the same steel; the fog patch really rewrites three's chunk - a
// renamed chunk would be a `replace` matching nothing, and the ball would
// quietly go back to the world's air; and it casts from its front faces, which
// only shows where the ball rests under a shadow-casting lamp.
function avatarSurface(): CaseResult[] {
  const req = { texture: IRON_SURFACE, tileScale: 5, color: "#f2eadf" };
  const plain = surfaceKey(req);
  const avatar = surfaceKey({ ...req, avatar: true });
  const keyed = plain !== avatar && avatar === surfaceKey({ ...req, avatar: true }) && !plain.includes("avatar");

  const mat = wearAvatar(wearAvatar(new THREE.MeshStandardMaterial()));
  const shader = { fragmentShader: THREE.ShaderLib.standard.fragmentShader, vertexShader: "", uniforms: {} };
  const hadChunk = shader.fragmentShader.includes("#include <fog_fragment>");
  mat.onBeforeCompile(shader as never, null as never);
  const patched = shader.fragmentShader;
  const scaled = patched.includes(`mix( gl_FragColor.rgb, fogTint, fogFactor * ${AVATAR_FOG} )`);
  const once = patched.split(`fogFactor * ${AVATAR_FOG}`).length === 2;
  const replaced = !patched.includes("#include <fog_fragment>");
  const key = mat.customProgramCacheKey();
  const programKeyed = key.includes(AVATAR_PROGRAM_KEY) && key.split(AVATAR_PROGRAM_KEY).length === 2;
  const fogOk = hadChunk && scaled && once && replaced && programKeyed;
  // The wrap: the direct diffuse term spends the wrapped irradiance and the
  // specular does not, under the same program key.
  const wrapLit = `+ ${AVATAR_WRAP}.0 ) / ( 1.0 + ${AVATAR_WRAP}.0 )`;
  const wrapped = patched.includes(wrapLit) && patched.split(wrapLit).length === 2;
  const diffuseWrapped = patched.includes("directDiffuse += wrapIrradiance * BRDF_Lambert");
  const specularPlain = patched.includes("directSpecular += irradiance * BRDF_GGX");
  const lightsReplaced = !patched.includes("#include <lights_physical_pars_fragment>");
  const wrapKeyed = key.includes(`avatar-wrap:${AVATAR_WRAP}`);
  // The bounce part spends the light BEFORE its shadow: each of the three
  // direct-light reads stashes it, and the wrapped irradiance adds it back.
  const stashes = patched.split("avatarUnshadowed = directLight.color;").length - 1;
  const bounceUnshadowed = patched.includes("max( wrapNL - dotNL, 0.0 ) * avatarUnshadowed");
  const beginReplaced = !patched.includes("#include <lights_fragment_begin>");
  const wrapOk =
    wrapped && diffuseWrapped && specularPlain && lightsReplaced && wrapKeyed &&
    stashes === 3 && bounceUnshadowed && beginReplaced;
  // The shadow: front faces, not three's flipped default - the back faces of a
  // ball resting on the floor sit under the floor's normal-biased sample.
  const frontCast = mat.shadowSide === THREE.FrontSide;
  return [
    {
      name: "avatar: its surface key differs from the plain key for the same request, and is stable",
      pass: keyed,
      detail: keyed ? `${plain} vs ${avatar}` : `plain ${plain}, avatar ${avatar}`,
    },
    {
      name: "avatar: the patched fog chunk scales the fog factor by AVATAR_FOG, once, under a program key of its own",
      pass: fogOk,
      detail: fogOk
        ? `fogFactor * ${AVATAR_FOG}, key "${key}"`
        : `chunk present ${hadChunk}, scaled ${scaled}, once ${once}, include replaced ${replaced}, key "${key}"`,
    },
    {
      name: "avatar: the patched light chunk wraps the direct DIFFUSE by AVATAR_WRAP, unshadowed, and leaves the specular alone",
      pass: wrapOk,
      detail: wrapOk
        ? `wrap ${AVATAR_WRAP}, key "${key}"`
        : `wrapped ${wrapped}, diffuse ${diffuseWrapped}, specular plain ${specularPlain}, include replaced ${lightsReplaced}, keyed ${wrapKeyed}, stashes ${stashes}, bounce unshadowed ${bounceUnshadowed}, begin replaced ${beginReplaced}`,
    },
    {
      name: "avatar: it casts its shadow from its front faces, so a ball resting on the floor leaves no lit hole under itself",
      pass: frontCast,
      detail: `shadowSide ${mat.shadowSide} (FrontSide is ${THREE.FrontSide})`,
    },
  ];
}

// THE GENERATED SKIES (environment.ts `equirectPixels`), read the way three
// reads them. `equirectUv` in three's common.glsl is restated here rather than
// imported, so the painter is checked against three's convention and not
// against itself: that is exactly the mistake the painter made until
// 2026-09-24, painting row 0 as straight up and the azimuth as atan2(x, z), so
// every generated sky was upside down and mirrored and the sun lobe sat
// opposite the sun.
function threeReads(px: Float32Array, dir: THREE.Vector3): [number, number, number] {
  const { width: W, height: H } = EQUIRECT_SIZE;
  const d = dir.clone().normalize();
  const u = Math.atan2(d.z, d.x) / (Math.PI * 2) + 0.5;
  const v = Math.asin(Math.max(-1, Math.min(1, d.y))) / Math.PI + 0.5;
  const x = Math.min(W - 1, Math.floor(u * W));
  const y = Math.min(H - 1, Math.floor(v * H));
  const i = (y * W + x) * 4;
  return [px[i]!, px[i + 1]!, px[i + 2]!];
}

function generatedSkies(): CaseResult[] {
  // Orientation: straight up reads the sky, straight down the ground, and the
  // lobe peaks where three looks for the sun. A black-and-white sky with no
  // sun for the first half, and the default level (which has one) for the
  // lobe.
  const bw = equirectPixels(skyInputs({ skyColor: "#ffffff", groundColor: "#000000", sunIntensity: 0 }));
  const up = threeReads(bw, new THREE.Vector3(0, 1, 0))[0];
  const down = threeReads(bw, new THREE.Vector3(0, -1, 0))[0];
  const sunny = skyInputs();
  const lit = equirectPixels(sunny);
  const sunward = threeReads(lit, sunny.sunDir)[0];
  const antisun = threeReads(lit, sunny.sunDir.clone().negate())[0];
  const upright = up > 0.99 && down < 0.01 && sunward > antisun * 2;

  return [
    {
      name: "sky: a generated sky is painted as three reads it - sky overhead, ground below, the lobe toward the sun",
      pass: upright,
      detail: `straight up reads ${up.toFixed(3)} (sky 1), down ${down.toFixed(3)} (ground 0); toward the sun ${sunward.toFixed(3)}, away ${antisun.toFixed(3)}`,
    },
  ];
}

// A SPOT'S VISIBLE BEAM (render3d/beam.ts). What is asserted is geometry and
// format, never the look: the cone is the spot's own cone, the dust starts
// inside it, the two fields survive both round trips, and a spot asking for
// neither builds nothing at all - which is the proof that every level authored
// before the fields draws exactly what it drew.
function beamCases(): CaseResult[] {
  const out: CaseResult[] = [];

  // The far radius, and the built cone: lamp at the holder's origin, the far
  // ring `range` along the authored aim at that radius. Aimed along +x in sim
  // terms so the aim is not the cone's own default axis.
  const expected = 10 * Math.tan((7 * Math.PI) / 180);
  const rig = new LightRig();
  const scene = new THREE.Group();
  const mounted = rig.add(
    scene,
    { type: "light", kind: "spot", range: 10, angle: 7, dirX: 1, dirY: 0, beam: 0.6, dust: 0.5 },
    { x: 0, y: 0, rot: 0, z: 0 },
  );
  // The shaft is drawn by `LightShafts` straight off the spot, so what is held
  // here is that the rig hands over THIS spot, at its reach and level, and
  // that the dust's bounds are the spot's cone along its aim.
  const dust = mounted?.holder.getObjectByName("beam-dust") as THREE.Points | undefined;
  const shafts = rig.shafts();
  const spot = mounted?.holder.children.find((c) => c instanceof THREE.SpotLight);
  const shaftOk =
    shafts.length === 1 && shafts[0]!.light === spot && shafts[0]!.range === 10 && shafts[0]!.level === 0.6;
  let farErr = Infinity;
  let nearErr = Infinity;
  if (dust) {
    scene.updateMatrixWorld(true);
    const box = dust.geometry.boundingBox!;
    // The box's far face, turned onto the aim, is at x = 10 with half-width
    // `expected`; its lamp face at x = 0.
    const far = new THREE.Vector3(box.max.x, box.min.y, box.max.z).applyMatrix4(dust.matrixWorld);
    const near = new THREE.Vector3(0, box.max.y, 0).applyMatrix4(dust.matrixWorld);
    farErr = Math.max(Math.abs(far.x - 10), Math.abs(Math.hypot(far.y, far.z) - expected * Math.SQRT2));
    nearErr = near.length();
  }
  const radiusOk = Math.abs(beamFarRadius(10, 7) - expected) < 1e-12 && farErr < 1e-5 && nearErr < 1e-5;
  out.push({
    name: "beam: the shaft is the spot's own, and the dust's cone reaches `range` along its aim at range x tan(angle)",
    pass: radiusOk && shaftOk,
    detail: dust
      ? `far radius ${expected.toFixed(4)} m, far corner off by ${farErr.toExponential(2)}, lamp off by ${nearErr.toExponential(2)}; shaft ${shaftOk ? "handed over" : JSON.stringify(shafts.map((s) => [s.range, s.level]))}`
      : "no dust built",
  });
  rig.dispose();

  // Every seeded mote inside the cone, over several beams.
  let worst = -Infinity;
  let seeded = 0;
  for (const [range, angle, seed] of [
    [10, 7, 0],
    [4, 30, 2.4],
    [25, 3, 9.6],
    [1, 60, 17],
  ] as const) {
    const far = beamFarRadius(range, angle);
    const source = Math.min(BEAM_SOURCE_RADIUS, far);
    const { positions } = seedDust(500, range, source, far, seed);
    for (let i = 0; i < 500; i++) {
      const x = positions[i * 3]!;
      const y = positions[i * 3 + 1]!;
      const z = positions[i * 3 + 2]!;
      const along = -y / range;
      const over = Math.max(
        Math.hypot(x, z) - beamRadiusAt(along, source, far),
        -along,
        along - 1,
      );
      worst = Math.max(worst, over);
      seeded++;
    }
  }
  out.push({
    name: "beam: every dust mote is seeded inside the cone",
    pass: worst <= 1e-6,
    detail: `${seeded} motes over four cones, furthest outside by ${worst.toExponential(2)} m`,
  });

  // The format: dimensionless, so untouched by px -> m, and carried by the
  // editor's model on a spot.
  const authored: RawLevelData = {
    player: { x: 0, y: 0, radius: 20 },
    bodies: [
      {
        kind: "static",
        x: 100,
        y: -300,
        rot: 0,
        objects: [
          {
            type: "light",
            kind: "spot",
            z: 0,
            color: "#f3ecd8",
            intensity: 300,
            range: 1000,
            angle: 7,
            penumbra: 0.6,
            castShadow: true,
            beam: 0.6,
            dust: 0.5,
          },
        ],
      },
    ],
  };
  // The lamp is the look, so it is the tree's (not the sim's bodies'): read
  // and round-tripped as the tree.
  const treePx = loadLevelTree(authored);
  const treeM = scaleLevelTree(treePx, PX);
  const lit = lookNodes(treeM.nodes).find((p) => p.node.type === "Light3D")!.node as LightNode;
  const unscaled = lit.beam === 0.6 && lit.dust === 0.5 && lit.range === 10;
  const a = JSON.stringify(treePx.nodes);
  const b = JSON.stringify(scaleLevelTree(treeM, PIXELS_PER_METER).nodes);
  // The editor's save is its tree, where the lamp is a `Light3D` node.
  const lampOf = (nodes: readonly LevelNode[]) =>
    lookNodes(nodes).find((p) => p.node.type === "Light3D")?.node as LightNode | undefined;
  const saved = lampOf(modelToDisk(modelFromDisk(authored)).nodes);
  const kept = saved?.beam === 0.6 && saved?.dust === 0.5;
  // On a point light the fields mean nothing, so the editor does not write them.
  const pointed = lampOf(
    modelToDisk(
      modelFromDisk({
        ...authored,
        bodies: [{ ...authored.bodies[0]!, objects: [{ type: "light", beam: 0.6, dust: 0.5 }] }],
      } as RawLevelData),
    ).nodes,
  );
  const pointDropped = pointed !== undefined && pointed.beam === undefined && pointed.dust === undefined;
  out.push({
    name: "format: a spot's beam and dust pass px -> m unscaled and survive an editor save",
    pass: unscaled && a === b && kept && pointDropped,
    detail: `in metres beam ${lit.beam} dust ${lit.dust} range ${lit.range}; px round trip ${a === b ? "byte-identical" : "DIFFERS"}; editor save ${kept ? "kept" : `became ${JSON.stringify(saved)}`}; on a point light ${pointDropped ? "not written" : JSON.stringify(pointed)}`,
  });

  // No beam asked for, no beam built: a spot with neither field, with both at
  // zero, and a point light asking for one.
  const bare = new LightRig();
  const kids = (data: LightObjectData): string[] => {
    const m = bare.add(new THREE.Group(), data, { x: 0, y: 0, rot: 0, z: 0 });
    const names: string[] = [];
    m?.holder.traverse((o) => {
      if (o === m.holder) return;
      if ((o as THREE.Light).isLight) names.push("light");
      else if ((o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints || o.name === "beam") names.push(o.name || o.type);
      else names.push("target");
    });
    return names.sort();
  };
  const shapes = [
    kids({ type: "light", kind: "spot", range: 8 }),
    kids({ type: "light", kind: "spot", range: 8, beam: 0, dust: 0 }),
    kids({ type: "light", kind: "point", range: 8, beam: 0.6, dust: 0.5 }),
  ];
  const noShafts = bare.shafts().length === 0;
  bare.dispose();
  const nothing =
    noShafts &&
    JSON.stringify(shapes[0]) === JSON.stringify(["light", "target"]) &&
    JSON.stringify(shapes[1]) === JSON.stringify(["light", "target"]) &&
    JSON.stringify(shapes[2]) === JSON.stringify(["light"]);
  out.push({
    name: "beam: a light asking for no beam builds no beam objects at all",
    pass: nothing,
    detail: shapes.map((s) => `[${s.join(", ")}]`).join(" / "),
  });
  return out;
}

// WAKING LIGHTS (render3d/glow.ts, the pool in lights.ts, the instance key, the
// editor's fields and `+ Glow`). The law, the assignment and the format -
// never the look: how far apart the mushrooms are, how far they reach and how
// bright they rise are the play's to decide and get no case.
function glowCases(): CaseResult[] {
  const out: CaseResult[] = [];
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;
  const law = { wake: 3, delay: 0.25, rise: 0.6, fall: 1.5 };
  const IN = 1;
  const OUT = 10;
  // Run a script of (steps, distance) at a fixed dt, recording after each step.
  const run = (
    state: GlowState,
    script: readonly (readonly [number, number])[],
    dt = 0.05,
  ): { phase: string; level: number }[] => {
    const rows: { phase: string; level: number }[] = [];
    for (const [steps, distance] of script) {
      for (let i = 0; i < steps; i++) {
        state.step(distance, dt);
        rows.push({ phase: state.phase, level: state.level });
      }
    }
    return rows;
  };

  // The phases in order, at a fixed 50 ms step: inside from t = 0 until
  // t = 1.0 s, then gone. Delay to 0.25, rise over 0.6 to 0.85, lit, fall over
  // 1.5 from 1.0 to 2.5, dormant.
  {
    const rows = run(new GlowState(law), [
      [20, IN],
      [40, OUT],
    ]);
    const at = (t: number) => rows[Math.round(t / 0.05) - 1]!;
    const table: [number, string, number][] = [
      [0.05, "armed", 0],
      [0.2, "armed", 0],
      [0.55, "rising", 0.5],
      [0.7, "rising", 0.75],
      [1.0, "lit", 1],
      [1.05, "falling", 1 - 0.05 / 1.5],
      [1.75, "falling", 0.5],
      [2.6, "dormant", 0],
      [3.0, "dormant", 0],
    ];
    const bad = table.filter(([t, phase, level]) => at(t).phase !== phase || !near(at(t).level, level));
    out.push({
      name: "glow: dormant, armed, rising, lit, falling, dormant - the levels against time at a fixed step",
      pass: bad.length === 0,
      detail:
        bad.length === 0
          ? table.map(([t, p, l]) => `${t}s ${p} ${l.toFixed(3)}`).join(", ")
          : bad.map(([t, p, l]) => `${t}s wanted ${p} ${l.toFixed(3)}, got ${at(t).phase} ${at(t).level.toFixed(4)}`).join("; "),
    });
  }

  // Leaving during the delay emits nothing, ever.
  {
    const rows = run(new GlowState(law), [
      [3, IN],
      [40, OUT],
    ]);
    const peak = Math.max(...rows.map((r) => r.level));
    const last = rows[rows.length - 1]!;
    out.push({
      name: "glow: a ball that leaves during the delay wakes nothing",
      pass: peak === 0 && last.phase === "dormant",
      detail: `peak level ${peak} over ${rows.length} steps, ends ${last.phase}`,
    });
  }

  // Hysteresis: parked just outside `wake` (inside the release band) after
  // waking it stays lit; parked past the band it falls.
  {
    const parked = run(new GlowState(law), [
      [20, IN],
      [60, law.wake * 1.05],
    ]);
    const beyond = run(new GlowState(law), [
      [20, IN],
      [1, law.wake * WAKE_HYSTERESIS * 1.01],
    ]);
    const held = parked.slice(20).every((r) => r.phase === "lit" && r.level === 1);
    const released = beyond[beyond.length - 1]!.phase === "falling";
    out.push({
      name: "glow: a ball parked at wake x 1.05 after waking it keeps it lit; past the hysteresis it falls",
      pass: held && released,
      detail: `3 s at 1.05 x wake: ${held ? "lit throughout" : "LET GO"}; at ${(WAKE_HYSTERESIS * 1.01).toFixed(3)} x wake: ${beyond[beyond.length - 1]!.phase}`,
    });
  }

  // Re-entry during the fall re-arms from the current level with no delay.
  {
    const rows = run(new GlowState(law), [
      [20, IN],
      [15, OUT],
      [1, IN],
    ]);
    const before = rows[34]!;
    const after = rows[35]!;
    const ok =
      before.phase === "falling" &&
      near(before.level, 0.5) &&
      after.phase === "rising" &&
      near(after.level, 0.5 + 0.05 / 0.6);
    out.push({
      name: "glow: coming back during the fall rises again from where it was, with no delay",
      pass: ok,
      detail: `falling at ${before.level.toFixed(4)}, one step back inside: ${after.phase} at ${after.level.toFixed(4)} (wanted ${(0.5 + 0.05 / 0.6).toFixed(4)})`,
    });
  }

  // The clamp: a 5 s step moves it no further than MAX_GLOW_STEP would, a
  // backwards clock moves it not at all, and a zero rise or fall is instant.
  {
    const lit = new GlowState({ ...law, delay: 0 });
    run(lit, [[20, IN]]);
    lit.step(OUT, 5);
    const clampedFall = near(lit.level, 1 - MAX_GLOW_STEP / law.fall);
    const fresh = new GlowState({ ...law, delay: 0 });
    fresh.step(IN, 5);
    const clampedRise = near(fresh.level, MAX_GLOW_STEP / law.rise);
    const back = fresh.level;
    fresh.step(IN, -3);
    const backwards = fresh.level === back;
    const snap = new GlowState({ ...law, delay: 0, rise: 0, fall: 0 });
    snap.step(IN, 0);
    const onAtOnce = snap.level === 1 && snap.phase === "lit";
    snap.step(OUT, 0);
    const offAtOnce = snap.level === 0 && snap.phase === "dormant";
    out.push({
      name: "glow: a step is clamped to MAX_GLOW_STEP, a clock running backwards steps nothing, and a rise or fall of 0 is instant",
      pass: clampedFall && clampedRise && backwards && onAtOnce && offAtOnce,
      detail: `5 s step: fell to ${lit.level.toFixed(4)}, rose to ${back.toFixed(4)}; -3 s step ${backwards ? "held" : "MOVED"}; rise 0 ${onAtOnce ? "instant" : "NOT"}, fall 0 ${offAtOnce ? "instant" : "NOT"}`,
    });
  }

  // The format: `wake` is a length, the times are not.
  {
    const scaled = scaleObject(
      { type: "light", wake: 300, wakeDelay: 0.25, wakeRise: 0.6, wakeFall: 1.5, range: 400 },
      PX,
    ) as LightObjectData;
    const ok =
      near(scaled.wake!, 3) &&
      scaled.wakeDelay === 0.25 &&
      scaled.wakeRise === 0.6 &&
      scaled.wakeFall === 1.5 &&
      near(scaled.range!, 4);
    const defaults = wakeParams({ type: "light", wake: 3 });
    const spot = wakeParams({ type: "light", kind: "spot", wake: 3 });
    const off = wakeParams({ type: "light", wake: 0 });
    const lawOk =
      defaults !== null &&
      defaults.delay === 0 &&
      defaults.rise === DEFAULT_WAKE_RISE &&
      defaults.fall === DEFAULT_WAKE_FALL &&
      spot === null &&
      off === null;
    out.push({
      name: "format: scaleObject converts wake like range and passes wakeDelay, wakeRise and wakeFall untouched",
      pass: ok && lawOk,
      detail: `300 px -> wake ${scaled.wake} m, delay ${scaled.wakeDelay} s, rise ${scaled.wakeRise} s, fall ${scaled.wakeFall} s; defaults ${JSON.stringify(defaults)}; a spot ${spot === null ? "never wakes" : "WAKES"}; wake 0 ${off === null ? "is always on" : "WAKES"}`,
    });
  }

  // The pool's assignment: nearest first, authored order on a tie, a dark
  // source never served, and never more than n.
  {
    const sources = [
      { level: 1, x: 5, y: 0 }, // 0: 5 m
      { level: 0.5, x: 1, y: 0 }, // 1: 1 m
      { level: 0, x: 0.5, y: 0 }, // 2: dark, nearest of all
      { level: 1, x: -5, y: 0 }, // 3: 5 m, ties with 0
      { level: 1, x: 0, y: 2 }, // 4: 2 m
    ];
    const three = assignPool(sources, { x: 0, y: 0 }, 3);
    const all = assignPool(sources, { x: 0, y: 0 }, 10);
    const none = assignPool(sources, { x: 0, y: 0 }, 0);
    const ok =
      JSON.stringify(three) === "[1,4,0]" && JSON.stringify(all) === "[1,4,0,3]" && none.length === 0;
    out.push({
      name: "glow pool: nearest awake source first, ties in authored order, a dark source never served",
      pass: ok,
      detail: `n=3 ${JSON.stringify(three)} (want [1,4,0]), n=10 ${JSON.stringify(all)} (want [1,4,0,3]), n=0 ${JSON.stringify(none)}`,
    });
  }

  // The pool the rig builds: none for a level with no waking light (so every
  // existing level is the scene it was), one per waking source up to
  // GLOW_POOL, and a waking light mounts no light of its own.
  {
    const poolOf = (waking: number, steady: number): { size: number; lights: number; own: number } => {
      const rig = new LightRig();
      const scene = new THREE.Scene();
      const body = new THREE.Group();
      scene.add(body);
      let own = 0;
      for (let i = 0; i < steady; i++) rig.add(body, { type: "light", range: 4 }, { x: i, y: 0, rot: 0, z: 0 });
      for (let i = 0; i < waking; i++) {
        const m = rig.add(body, { type: "light", range: 4, wake: 3 }, { x: i, y: 1, rot: 0, z: 0 });
        m?.holder.traverse((o) => {
          if ((o as THREE.Light).isLight) own++;
        });
      }
      rig.buildPool(scene);
      let lights = 0;
      scene.traverse((o) => {
        if ((o as THREE.Light).isLight) lights++;
      });
      const size = rig.poolSize;
      rig.dispose();
      return { size, lights, own };
    };
    const none = poolOf(0, 3);
    const few = poolOf(3, 2);
    const many = poolOf(GLOW_POOL + 4, 0);
    const ok =
      none.size === 0 &&
      none.lights === 3 &&
      few.size === 3 &&
      few.lights === 5 &&
      many.size === GLOW_POOL &&
      many.lights === GLOW_POOL &&
      few.own === 0 &&
      many.own === 0;
    out.push({
      name: "glow pool: a level with no waking light builds none, and the pool never exceeds GLOW_POOL",
      pass: ok,
      detail: `0 waking + 3 steady: pool ${none.size}, ${none.lights} lights; 3 + 2: pool ${few.size}, ${few.lights} lights; ${GLOW_POOL + 4} waking: pool ${many.size} (GLOW_POOL ${GLOW_POOL}); a waking source's own lights: ${few.own + many.own}`,
    });
  }

  // A waking body's LOOK glows with its light (`BodyVisual.adoptLook`): the
  // node's emissive materials become this body's own copies - one per
  // material, however many meshes wear it - and join the set its light drives,
  // while the file's shared materials are left exactly as they were (a second
  // mount of the model, or another body in the same stone, must not pulse with
  // it). A body with no waking light takes nothing.
  {
    const raw: RawLevelData = {
      player: { x: 0, y: 0, radius: 8 },
      bodies: [
        {
          kind: "static",
          x: 0,
          y: 0,
          rot: 0,
          objects: [{ type: "collision", shape: { kind: "rect", w: 30, h: 30 } }, { type: "light", range: 400, wake: 300 }],
        },
        {
          kind: "static",
          x: 200,
          y: 0,
          rot: 0,
          objects: [{ type: "collision", shape: { kind: "rect", w: 30, h: 30 } }, { type: "light", range: 400 }],
        },
      ],
    };
    const built = buildLevelBodies(new World(), scaleLevelData(raw, PX), () => {});
    const glow = new THREE.MeshStandardMaterial({ emissive: "#b070ff", emissiveIntensity: 2 });
    const stone = new THREE.MeshStandardMaterial({ color: "#777777" });
    const node = (): { root: THREE.Group; meshes: THREE.Mesh[] } => {
      const box = new THREE.BoxGeometry(0.3, 0.3, 0.3);
      const meshes = [new THREE.Mesh(box, glow), new THREE.Mesh(box, glow), new THREE.Mesh(box, stone)];
      const root = new THREE.Group();
      root.add(...meshes);
      return { root, meshes };
    };
    // The look is the level tree's (treeLook.ts): each body is a carrier
    // whose waking lights drive the glow of what it holds.
    const metres = scaleLevelData(raw, PX);
    const look = new TreeLook(metres.tree ?? [], { bodyFrame: () => null });
    const a = node();
    const b = node();
    look.adoptLook(built.bodies[0]!.data.node!.id, a.root);
    look.adoptLook(built.bodies[1]!.data.node!.id, b.root);
    const driven = look.drivenOf(built.bodies[0]!.data.node!.id);
    const copy = a.meshes[0]!.material as THREE.MeshStandardMaterial;
    const ok =
      copy !== glow &&
      a.meshes[1]!.material === copy &&
      a.meshes[2]!.material === stone &&
      copy.emissive.getHexString() === "b070ff" &&
      driven.length === 1 &&
      driven[0]!.material === copy &&
      driven[0]!.authored === 2 &&
      glow.emissiveIntensity === 2 &&
      b.meshes.every((m, i) => m.material === (i < 2 ? glow : stone));
    look.dispose();
    out.push({
      name: "glow: a waking body's look glows on its own copy of each emissive material; the file's materials and a steady body's are untouched",
      pass: ok,
      detail: `copy ${copy !== glow}, shared by both glowing meshes ${a.meshes[1]!.material === copy}, stone kept ${a.meshes[2]!.material === stone}, driven ${driven.length} (authored ${driven[0]?.authored}), steady body kept its materials ${b.meshes.every((m, i) => m.material === (i < 2 ? glow : stone))}`,
    });
  }

  // The editor: the four fields round-trip on a point light, a spot never
  // writes them, a waking light with no times writes only `wake`.
  {
    const level = (light: LightObjectData): RawLevelData => ({
      player: { x: 0, y: 0, radius: 20 },
      bodies: [{ kind: "static", x: 100, y: -300, rot: 0, objects: [light] }],
    });
    // The save is the editor's tree, where the lamp is a `Light3D` node.
    const saved = (light: LightObjectData) =>
      lookNodes(modelToDisk(modelFromDisk(level(light))).nodes).find((p) => p.node.type === "Light3D")!.node as LightNode;
    const full = saved({ type: "light", range: 400, wake: 300, wakeDelay: 0.25, wakeRise: 0.4, wakeFall: 2 });
    const bare = saved({ type: "light", range: 400, wake: 250 });
    const spot = saved({ type: "light", kind: "spot", range: 400, wake: 300, wakeDelay: 0.25 });
    const steady = saved({ type: "light", range: 400 });
    const ok =
      near(full.wake!, 300) &&
      full.wakeDelay === 0.25 &&
      full.wakeRise === 0.4 &&
      full.wakeFall === 2 &&
      near(bare.wake!, 250) &&
      bare.wakeDelay === undefined &&
      bare.wakeRise === undefined &&
      bare.wakeFall === undefined &&
      spot.wake === undefined &&
      spot.wakeDelay === undefined &&
      steady.wake === undefined;
    out.push({
      name: "editor: wake, wakeDelay, wakeRise and wakeFall survive a save; a spot never writes them",
      pass: ok,
      detail: `point ${JSON.stringify({ wake: full.wake, wakeDelay: full.wakeDelay, wakeRise: full.wakeRise, wakeFall: full.wakeFall })}; wake alone ${JSON.stringify({ wake: bare.wake, wakeDelay: bare.wakeDelay })}; spot ${JSON.stringify({ wake: spot.wake })}; always-on ${JSON.stringify({ wake: steady.wake })}`,
    });
  }

  // `+ Glow`: one body - the collision square, filled purple for the 2D view
  // and its debug geometry, and a waking point light at its centre with the editor's
  // defaults. What it LOOKS like is what the body carries.
  {
    const body = glowBody(new Vec2(4, -2));
    const collision = body.objects.filter(isCollisionObject);
    const light = body.objects.filter(isLightObject);
    const square = (s: unknown): boolean =>
      JSON.stringify(s) === JSON.stringify({ kind: "rect", w: GLOW_CUBE, h: GLOW_CUBE });
    const l = light[0];
    const ok =
      body.kind === "static" &&
      body.x === 4 &&
      body.y === -2 &&
      body.color === GLOW_COLOR &&
      body.objects.length === 2 &&
      collision.length === 1 &&
      square(collision[0]!.shape) &&
      light.length === 1 &&
      (l!.kind ?? "point") === "point" &&
      (l!.x ?? 0) === 0 &&
      (l!.y ?? 0) === 0 &&
      l!.color === GLOW_EMISSIVE &&
      l!.range === GLOW_RANGE &&
      l!.intensity === GLOW_INTENSITY &&
      l!.wake === GLOW_WAKE &&
      l!.wakeDelay === GLOW_WAKE_DELAY &&
      l!.wakeRise === GLOW_WAKE_RISE &&
      l!.wakeFall === GLOW_WAKE_FALL;
    out.push({
      name: "editor: + Glow places one static body - its collision square, filled purple, and a waking point light at its centre",
      pass: ok,
      detail: `${body.objects.length} objects; fill ${body.color}; light range ${l?.range} m, ${l?.intensity} cd, wake ${l?.wake} m, delay ${l?.wakeDelay} s, rise ${l?.wakeRise} s, fall ${l?.wakeFall} s`,
    });
  }

  return out;
}

// BODY NAMES: a body's `name` crosses the format and the editor untouched.
// (What an unnamed body is called is the node tree's to say,
// plans/node-tree.md "Identity", so it is not asserted here.) And SHADOWS:
// geometry casts wherever it stands, so a model on a body that collides with
// nothing, wholly behind the gameplay plane, keeps the shadow its file
// authored (a grotto's roof shades its interior; until 2026-11-28 everything
// behind the plane that did not collide was stripped of its shadow).
function bodyNames(): CaseResult[] {
  const out: CaseResult[] = [];
  const near = (a: number, b: number, tol = 1e-6): boolean => Math.abs(a - b) < tol;

  const raw: RawLevelData = {
    player: { x: 0, y: 0, radius: 20 },
    bodies: [
      { kind: "static", name: "Ledge.001", x: 500, y: -200, rot: 0.5, objects: [{ type: "collision", shape: { kind: "rect", w: 100, h: 20 } }] },
      { kind: "static", x: 0, y: 0, rot: 0, objects: [{ type: "collision", shape: { kind: "rect", w: 100, h: 20 } }] },
    ],
  };
  const metres = scaleLevelData(raw, PX);
  const saved = modelToFlatDisk(modelFromDisk(raw));
  out.push({
    name: "names: a body's name survives scaling and the editor's round trip",
    pass:
      metres.bodies[0]!.name === "Ledge.001" &&
      near(metres.bodies[0]!.x, 5) &&
      saved.bodies[0]!.name === "Ledge.001",
    detail: `metres ${JSON.stringify(metres.bodies.map((b) => b.name))}; saved ${JSON.stringify(saved.bodies.map((b) => b.name))}`,
  });

  // Through the real look: a decoration-only body (no collision) holding a
  // model 3 m behind the plane.
  {
    const name = "__shadow-behind-plane-case";
    const file = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial());
    mesh.castShadow = true;
    file.add(mesh);
    seedDecodedFile(modelFile(name), file);
    const data = scaleLevelData(
      {
        format: LEVEL_FORMAT,
        player: { x: 0, y: -300, radius: 8 },
        bodies: [{ kind: "static", x: 0, y: 0, rot: 0, objects: [{ type: "model", model: name, z: -300 }] }],
      },
      PX,
    );
    const look = new TreeLook(data.tree ?? [], { bodyFrame: () => null });
    const meshes: THREE.Mesh[] = [];
    look.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    const box = new THREE.Box3();
    for (const m of meshes) box.expandByObject(m, true);
    const behind = meshes.length === 1 && box.max.z < 0;
    const casts = meshes.length === 1 && meshes[0]!.castShadow;
    look.dispose();
    out.push({
      name: "look: a non-colliding body's model wholly behind the plane still casts its shadow",
      pass: behind && casts,
      detail: `${meshes.length} meshes, front z ${box.max.z.toFixed(2)} m, casts ${casts}`,
    });
  }
  return out;
}

// DEBUG GEOMETRY (`CollisionObjectData.debug`): a piece is drawn in 3D when,
// and only when, its own switch is on - in any level, and for a volume as for
// a wall. What is asserted is the rule, through the real build
// and the real visual: a switched-on piece is its outline at its thickness in
// the body's colour, picked as that piece; its settings override all three; a
// see-through one casts no shadow; a switched-off piece draws nothing; hook-only
// scenery sits behind the plane; the host's switch hides every one of them; and
// the depth, a length, crosses the pixel conversion as one.
function debugGeometry(): CaseResult[] {
  const raw: RawLevelData = {
    format: LEVEL_FORMAT,
    player: { x: 0, y: -300, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 0,
        rot: 0,
        color: "#406080",
        objects: [
          { type: "collision", shape: { kind: "rect", w: 200, h: 40 }, thickness: 30, debug: { on: true } },
          {
            type: "collision",
            x: 150,
            shape: { kind: "circle", r: 20 },
            debug: { on: true, color: "#ff8000", opacity: 0.5, depth: 50 },
          },
          // Configured, but switched off: the settings are kept and nothing draws.
          { type: "collision", x: -150, shape: { kind: "rect", w: 20, h: 20 }, debug: { on: false, color: "#00ff00" } },
          { type: "collision", x: 300, shape: { kind: "rect", w: 20, h: 20 } },
        ],
      },
      { kind: "killzone", x: 0, y: 500, rot: 0, objects: [{ type: "collision", shape: { kind: "rect", w: 900, h: 50 }, debug: { on: true } }] },
      { kind: "static", x: 400, y: 0, rot: 0, passable: true, objects: [{ type: "collision", shape: { kind: "rect", w: 50, h: 50 }, debug: { on: true } }] },
    ],
  };
  const built = buildLevelBodies(new World(), scaleLevelData(raw, PX), () => {});
  const meshesOf = (visual: BodyVisual): THREE.Mesh[] => {
    const out: THREE.Mesh[] = [];
    visual.root.updateMatrixWorld(true);
    visual.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) out.push(o as THREE.Mesh);
    });
    return out;
  };
  const depthOf = (m: THREE.Mesh): number => {
    m.geometry.computeBoundingBox();
    const b = m.geometry.boundingBox!;
    return b.max.z - b.min.z;
  };
  const wall = new BodyVisual(built.bodies[0]!.body, built.bodies[0]!);
  const kill = new BodyVisual(built.bodies[1]!.body, built.bodies[1]!);
  const leaf = new BodyVisual(built.bodies[2]!.body, built.bodies[2]!);
  const pieces = meshesOf(wall);
  const tags = pieces.map((m) => pickTagOf(m));
  const collisions = built.bodies[0]!.data.objects.filter(isCollisionObject);
  const mat = (m: THREE.Mesh | undefined) => m?.material as THREE.MeshBasicMaterial | undefined;
  const plain = mat(pieces[0]);
  const ghost = mat(pieces[1]);
  // Its exact colour on screen: unlit, unshadowed, unfogged, not tone mapped.
  const unlit = pieces.every((m) => {
    const x = mat(m);
    return x?.isMeshBasicMaterial === true && !x.fog && !x.toneMapped && !m.receiveShadow;
  });
  const leafZ = meshesOf(leaf)[0]?.position.z;
  const asBuilt =
    pieces.length === 2 &&
    Math.abs(depthOf(pieces[0]!) - 0.3) < 1e-6 &&
    tags[0] === collisions[0] &&
    plain?.color.getHexString() === "406080" &&
    plain.transparent === false &&
    pieces[0]!.castShadow === true;
  const configured =
    tags[1] === collisions[1] &&
    Math.abs(depthOf(pieces[1]!) - 0.5) < 1e-6 &&
    ghost?.color.getHexString() === "ff8000" &&
    ghost.transparent === true &&
    Math.abs(ghost.opacity - 0.5) < 1e-6 &&
    ghost.depthWrite === false &&
    pieces[1]!.castShadow === false;
  const volume = meshesOf(kill).length === 1;
  const behind = leafZ !== undefined && leafZ < 0;
  wall.setDebugShown(false);
  const hidden = pieces.every((m) => !m.visible);
  wall.setDebugShown(true);
  const shown = pieces.every((m) => m.visible);
  // ...and the depth is a length: pixels on disk, metres in the sim.
  const scaledDepth = (scaleLevelData(raw, PX).bodies[0]!.objects[1] as CollisionObjectData).debug?.depth;
  const ok =
    asBuilt && configured && unlit && volume && behind && hidden && shown &&
    scaledDepth !== undefined && Math.abs(scaledDepth - 0.5) < 1e-9;
  for (const v of [wall, kill, leaf]) v.dispose();

  // THE RETIRED GREY BOX, folded at load (`withDebugFromGreybox`): a level
  // saved before the switch (no `format`) comes back with exactly the pieces
  // the grey box drew switched on - every piece of a solid body, no volume, no
  // belt - and the same file stamped current comes back untouched.
  const legacy: RawLevelData = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 0,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 100, h: 20 } },
          { type: "collision", shape: { kind: "belt", wheels: [{ x: 0, y: 0, r: 20 }, { x: 300, y: 0, r: 20 }], thickness: 6, speed: 100 } },
        ],
      },
      { kind: "killzone", x: 0, y: 500, rot: 0, objects: [{ type: "collision", shape: { kind: "rect", w: 900, h: 50 } }] },
      { kind: "static", x: 400, y: 0, rot: 0, passable: true, objects: [{ type: "collision", shape: { kind: "rect", w: 50, h: 50 } }] },
    ],
  };
  const switches = (data: LevelData): string =>
    data.bodies.map((b) => b.objects.map((o) => (o.type === "collision" ? (o.debug?.on ? "on" : "-") : "")).join("")).join("|");
  const folded = switches(normalizeLevelData(legacy));
  const current = switches(normalizeLevelData({ ...legacy, format: LEVEL_FORMAT }));
  const twice = switches(normalizeLevelData(normalizeLevelData(legacy)));
  const fold = folded === "on-|-|on" && current === "--|-|-" && twice === folded;
  return [
    {
      name: "debug geometry: a switched-on piece draws its outline at its thickness in the body's colour, exactly (unlit, unshadowed, unfogged, not tone mapped), picked as that piece; its own colour, opacity and depth override them, and a see-through one casts nothing; a switched-off or unconfigured piece draws nothing; a volume draws too; hook-only scenery sits behind the plane; the host hides all of it; the depth scales as a length",
      pass: ok,
      detail: `${pieces.length} pieces (want 2), depths ${pieces.map((m) => depthOf(m).toFixed(3)).join(", ")}, tagged ${tags.map((t, i) => t === collisions[i]).join(",")}, colours #${plain?.color.getHexString()} #${ghost?.color.getHexString()}, ghost opacity ${ghost?.opacity} transparent ${ghost?.transparent} casts ${pieces[1]?.castShadow}, unlit ${unlit}; killzone ${meshesOf(kill).length}; passable z ${leafZ}; hidden ${hidden} shown again ${shown}; scaled depth ${scaledDepth}`,
    },
    {
      name: "debug geometry: a level saved before the switch comes back with the grey box's pieces switched on (solid bodies, not volumes, not belts); a current-format level is untouched; the fold is idempotent",
      pass: fold,
      detail: `format 1 ${folded} (want on-|-|on), format ${LEVEL_FORMAT} ${current}, folded twice ${twice}`,
    },
    ...debugRestyle(),
  ];
}

// AN EDIT TO DEBUG GEOMETRY, MADE IN PLACE (`BodyVisual.restyleDebug`): the
// editor drags a corner of a drawn piece, switches another on and retunes it,
// and only the body's debug pieces are rebuilt - against the frame the visual
// was BUILT in, which the edit has since moved (the corner moved the centre of
// mass). What is asserted is that the restyled body draws exactly what a body
// built fresh from the edited data draws, in the world; that every piece still
// answers a pick with the object the scene was built from, which is what the
// editor's pick map names; that switching a piece off removes it; and that an
// edit that changes no debug geometry rebuilds nothing.
function debugRestyle(): CaseResult[] {
  const level = (corner: number, rectOn: boolean): RawLevelData => ({
    format: LEVEL_FORMAT,
    player: { x: 0, y: -300, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 50,
        y: 20,
        rot: 0.3,
        color: "#406080",
        objects: [
          {
            type: "collision",
            shape: { kind: "poly", verts: [{ x: -100, y: -20 }, { x: corner, y: -20 }, { x: 100, y: 20 }, { x: -100, y: 20 }] },
            debug: { on: true },
          },
          {
            type: "collision",
            x: 200,
            rot: 0.5,
            shape: { kind: "rect", w: 40, h: 40 },
            debug: { on: rectOn, color: "#ff8000", opacity: 0.5, depth: 60 },
          },
        ],
      },
    ],
  });
  const build = (raw: RawLevelData) => buildLevelBodies(new World(), scaleLevelData(raw, PX), () => {}).bodies[0]!;
  const posed = (built: ReturnType<typeof build>): BodyVisual => {
    const v = new BodyVisual(built.body, built);
    v.sync(1);
    return v;
  };
  const boxes = (v: BodyVisual): string[] => {
    v.root.updateMatrixWorld(true);
    const out: string[] = [];
    v.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const b = new THREE.Box3().setFromObject(m);
      const c = (m.material as THREE.MeshStandardMaterial).color.getHexString();
      out.push(`${[b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z].map((n) => n.toFixed(5)).join(",")}|${c}`);
    });
    return out.sort();
  };
  const tags = (v: BodyVisual): unknown[] => {
    const out: unknown[] = [];
    v.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) out.push(pickTagOf(o));
    });
    return out;
  };

  const original = build(level(100, false));
  const edited = build(level(160, true));
  const visual = posed(original);
  const before = boxes(visual);
  const unchanged = visual.restyleDebug(original.data) === false && boxes(visual).join() === before.join();
  const rebuilt = visual.restyleDebug(edited.data);
  const fresh = posed(edited);
  const want = boxes(fresh);
  const got = boxes(visual);
  const sameWorld = got.join() === want.join();
  const builtObjects = original.data.objects;
  const tagged = tags(visual).every((t) => builtObjects.includes(t as SceneObjectData)) && tags(visual).length === 2;
  const off = visual.restyleDebug(original.data) && boxes(visual).join() === before.join();
  for (const v of [visual, fresh]) v.dispose();

  // ALL DEBUG (`BodyVisual.setDebugForced`, the editor's "all debug"): every
  // piece is drawn whether its switch is on or not, each with its own settings
  // - so a switched-off piece draws exactly what it would switched on - and
  // the data is never touched. Forcing at construction and forcing after are
  // the same drawing; an in-place edit while forced stays forced; unforcing
  // draws only the switched-on pieces again.
  const forcedAfter = posed(original);
  forcedAfter.setDebugForced(true);
  const forcedAt = new BodyVisual(original.body, original, true);
  forcedAt.sync(1);
  const switchedOn = posed(build(level(100, true)));
  const forcedWant = boxes(switchedOn);
  const afterOk = boxes(forcedAfter).join() === forcedWant.join() && forcedWant.length === 2;
  const atOk = boxes(forcedAt).join() === forcedWant.join();
  const untouched = (original.data.objects[1] as CollisionObjectData).debug?.on === false;
  const editedOff = build(level(160, false));
  forcedAfter.restyleDebug(editedOff.data);
  const editedOn = posed(build(level(160, true)));
  const editStaysForced = boxes(forcedAfter).join() === boxes(editedOn).join();
  const forcedTagged = tags(forcedAfter).length === 2 && tags(forcedAfter).every((t) => builtObjects.includes(t as SceneObjectData));
  forcedAfter.setDebugForced(false);
  const editedPlain = posed(editedOff);
  const unforced = boxes(forcedAfter).join() === boxes(editedPlain).join() && boxes(editedPlain).length === 1;
  for (const v of [forcedAfter, forcedAt, switchedOn, editedOn, editedPlain]) v.dispose();
  return [
    {
      name: "debug geometry: an edit made in place draws in the world exactly what a fresh build of the edited body draws, keeps the pick tags the scene was built with, switches a piece back off, and rebuilds nothing for an edit that changes none of it",
      pass: unchanged && rebuilt && sameWorld && tagged && off,
      detail: `unchanged edit left alone ${unchanged}; rebuilt ${rebuilt}; in place ${got.length} pieces vs fresh ${want.length}, same world boxes ${sameWorld}${sameWorld ? "" : `\n  in place ${got.join("  ")}\n  fresh    ${want.join("  ")}`}; tags are the built objects ${tagged}; back off ${off}`,
    },
    {
      name: "debug geometry: forced (\"all debug\") draws a switched-off piece exactly as it would draw switched on, the same forced at build or after, leaves the data alone, stays forced through an in-place edit with the built pick tags, and unforcing draws only the switched-on pieces",
      pass: afterOk && atOk && untouched && editStaysForced && forcedTagged && unforced,
      detail: `forced after build ${afterOk}; forced at build ${atOk}; data untouched ${untouched}; edit while forced ${editStaysForced}; tags ${forcedTagged}; unforced ${unforced}`,
    },
  ];
}

// THE RETIRED GEOMETRY OBJECT, folded at load (`withoutLook` in levelFormat.ts):
// every one is gone, and the two looks that were never a mesh are kept where
// they now live - a water body's slab on the body, a belt's band on its shape -
// without overwriting what the body already says. A body that held nothing
// else is gone too, and the fold is idempotent, since a level crosses the gate
// on the way in and again on the way out.
function retiredGeometry(): CaseResult[] {
  const belt = { kind: "belt" as const, wheels: [{ x: 0, y: 0, r: 20 }, { x: 300, y: 0, r: 20 }], thickness: 6, speed: 100 };
  const raw = {
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "water",
        x: 0,
        y: 0,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 400, h: 40 } },
          { type: "geometry", matchCollision: true, z: 25, depth: 150, texture: "wood" },
        ],
      },
      {
        kind: "water",
        x: 0,
        y: 200,
        rot: 0,
        waterDepth: 90,
        objects: [{ type: "collision", shape: { kind: "rect", w: 400, h: 40 } }, { type: "geometry", depth: 150 }],
      },
      {
        kind: "static",
        x: 500,
        y: 0,
        rot: 0,
        objects: [
          { type: "collision", shape: belt },
          { type: "geometry", shape: belt, matchCollision: true, depth: 30, texture: "rubber", tileScale: 0.5, color: "#34373d" },
        ],
      },
      // A backdrop and nothing else...
      { kind: "static", x: -500, y: 0, rot: 0, objects: [{ type: "geometry", shape: { kind: "rect", w: 900, h: 600 }, z: -600 }] },
      // ...and a lamp whose fitting was geometry.
      {
        kind: "static",
        x: -800,
        y: 0,
        rot: 0,
        objects: [{ type: "geometry", kind: "mesh", mesh: "lantern" }, { type: "light", range: 300 }],
      },
    ],
  } as unknown as RawLevelData;
  // The fold is of the flat form, so idempotence is asked of the flat part;
  // the lamp is the look, kept in the tree (one `Light3D`), not in a body.
  const once = normalizeLevelData(raw);
  const { tree: onceTree, ...onceFlat } = once;
  const { tree: _twiceTree, ...twiceFlat } = normalizeLevelData(once);
  const lamps = lookNodes(onceTree ?? []).filter((p) => p.node.type === "Light3D").length;
  const types = once.bodies.map((b) => b.objects.map((o) => o.type).join("+"));
  const band = once.bodies[2]!.objects[0]!;
  const shape = band.type === "collision" && band.shape.kind === "belt" ? band.shape : null;
  const idempotent = JSON.stringify(twiceFlat) === JSON.stringify(onceFlat);
  const ok =
    types.join(",") === "collision,collision,collision" &&
    lamps === 1 &&
    once.bodies[0]!.waterZ === 25 &&
    once.bodies[0]!.waterDepth === 150 &&
    once.bodies[1]!.waterDepth === 90 &&
    once.bodies[1]!.waterZ === undefined &&
    shape?.width === 30 &&
    shape.texture === "rubber" &&
    shape.tileScale === 0.5 &&
    shape.color === "#34373d" &&
    idempotent;
  return [
    {
      name: "level format: a retired geometry object is dropped, water keeps its slab and a belt its band, a body of nothing else goes, and the fold is idempotent",
      pass: ok,
      detail: `bodies ${JSON.stringify(types)}, lamps in the tree ${lamps}; water ${JSON.stringify({ z: once.bodies[0]!.waterZ, depth: once.bodies[0]!.waterDepth })}, authored depth kept ${once.bodies[1]!.waterDepth}; belt ${JSON.stringify(shape)}; idempotent ${idempotent}`,
    },
  ];
}

// THE GLASS BALL'S SURFACE (render3d/glassMaterial.ts). Every one of its
// rewrites of three's shaders is a `replace` that would match nothing after a
// three upgrade reworded a line, and the glass would quietly draw as black
// opaque plastic: so each is run here, on three's own physical shader, and the
// result is asked for what it must contain.
function glassSurface(): CaseResult[] {
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.physical.vertexShader,
    fragmentShader: THREE.ShaderLib.physical.fragmentShader,
  };
  const wear = new THREE.CubeTexture();
  const solid = solidGlassMaterial(0.12, wear);
  const run = solid.onBeforeCompile as unknown as (s: typeof shader, r: unknown) => void;
  run.call(solid, shader, null);
  const frag = shader.fragmentShader;
  const vert = shader.vertexShader;
  const traced =
    !frag.includes("#include <opaque_fragment>") &&
    // In, out along the straight path, out along the reflected one.
    frag.split("refract(").length - 1 >= 3 &&
    // The scene's lights, read down both paths in each of three's three
    // direct-light loops (point, spot, directional).
    frag.split("lensLights[ c ] +=").length - 1 === 3 &&
    // ...except a point light inside the glass: the ball's own glow light,
    // which the lens would draw as a lamp seen through the ball.
    frag.includes("if ( distance( pointLight.position, lensC ) > lensRadius )") &&
    frag.includes("vec3 lensIor = vec3(") &&
    frag.includes("textureLod( probeCube, transformDirectionByInverseViewMatrix( lensOut") &&
    frag.includes("uniform float lensRadius;") &&
    frag.includes("uniform samplerCube probeCube;");
  const worn =
    vert.includes("vGlassLocal = position;") &&
    frag.includes("uniform samplerCube glassWear;") &&
    frag.includes("texture( glassWear, vGlassLocal )") &&
    frag.includes("roughnessFactor = max( roughnessFactor, glassSmudge") &&
    shader.uniforms.glassWear?.value === wear &&
    solid.defines?.GLASS_WEAR !== undefined;
  // The aurora film: off for now (`glassCoatShown`), so three's iridescence
  // is off and the film reads bare quartz; with `?glasscoat=1` three's
  // iridescence is on (so `evalIridescence` is compiled in), its thickness
  // taken per fragment from the film, the axis carried in, and every surface
  // the trace crosses reading the film rather than Schlick.
  glassCoatShown.value = true;
  const coatedSolid = solidGlassMaterial(0.12, wear);
  glassCoatShown.value = false;
  const coated =
    solid.iridescence === 0 &&
    coatedSolid.iridescence > 0 &&
    frag.includes("#ifdef USE_IRIDESCENCE\n\t\treturn evalIridescence(") &&
    frag.includes("#else\n\t\treturn vec3( F_Schlick(") &&
    vert.includes("vCoatAxis = normalize( normalMatrix * coatAxis );") &&
    frag.includes("#ifdef USE_IRIDESCENCE\n\t\tmaterial.iridescenceThickness = coatAt(") &&
    frag.split("coatFresnel( dot(").length - 1 === 3;
  coatedSolid.dispose();
  // The hollow ball (the ball since 2026-10-16): one opaque draw on three's
  // physical shader, tracing the four surfaces of its wall, reading the frame
  // behind it from the copied patch (decoded, then encoded with the rest), and
  // the probe and every light down the paths the frame does not hold.
  const hollowShader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.physical.vertexShader,
    fragmentShader: THREE.ShaderLib.physical.fragmentShader,
  };
  const copy = new FrameCopy();
  const hollow = hollowGlassMaterial(0.12, 0.006, copy.uniforms, wear, true);
  (hollow.onBeforeCompile as unknown as (s: typeof hollowShader, r: unknown) => void).call(hollow, hollowShader, null);
  const hollowFrag = hollowShader.fragmentShader;
  const hollowTraced =
    hollowFrag.includes("hollowToOuter( a, lensC, n );") &&
    hollowFrag.includes("hollowToOuter( bl, lensC, n );") &&
    hollowFrag.includes("hollowToOuter( cl, lensC, n );") &&
    hollowFrag.includes("hollowToOuter( dl, lensC, n );") &&
    hollowFrag.includes("frameDecode( frameColour( pc ) )") &&
    hollowFrag.includes("gl_FragColor = vec4( frameEncode( hollowThrough + hollowAdded ), 1.0 );") &&
    hollowFrag.split("lensLights[ c ] +=").length - 1 === 3 &&
    hollowFrag.includes("if ( distance( pointLight.position, lensC ) > lensRadius )") &&
    hollowFrag.includes("glassSeen + mix( gl_FragColor.rgb - glassSeen, fogTint * glassCover") &&
    !hollowFrag.includes("#include <tonemapping_fragment>") &&
    !hollowFrag.includes("#include <colorspace_fragment>") &&
    Math.abs((hollowShader.uniforms.lensInner?.value as number) - 0.114) < 1e-9 &&
    !hollow.transparent &&
    hollow.userData.seesFrame === true;
  hollow.dispose();
  copy.dispose();
  // frameDecode inverts three's ACES and sRGB: the same rational and matrices,
  // run forward here on the CPU and back by the shader's own algebra.
  const acesFit = (v: number): number => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
  const acesBack = (y: number): number => {
    const qa = 0.983729 * y - 1;
    const qb = 0.432951 * y - 0.0245786;
    const qc = 0.238081 * y + 0.000090537;
    return (-qb - Math.sqrt(Math.max(qb * qb - 4 * qa * qc, 0))) / (2 * qa);
  };
  const decodes = [0.001, 0.05, 0.3, 0.8, 3].every((v) => Math.abs(acesBack(acesFit(v)) - v) < 1e-6 * Math.max(1, v));
  // The broken pieces (render3d/shardVisual.ts): both draws on three's physical
  // shader, double-sided, each face Fresnel from its film or from inside past
  // the critical angle, encoded for the frame, fading with the batch's colour.
  const pieceFrags = (["transmit", "light"] as const).map((pass) => {
    const sh = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    const m = pieceGlassMaterial(pass);
    (m.onBeforeCompile as unknown as (s: typeof sh, r: unknown) => void).call(m, sh, null);
    const ok = m.side === THREE.DoubleSide && m.transparent && !m.depthWrite && m.defines?.COAT_FROM_ATTRIBUTE !== undefined;
    m.dispose();
    return { frag: sh.fragmentShader, vert: sh.vertexShader, ok };
  });
  const [pieceTransmit, pieceLight] = pieceFrags as [(typeof pieceFrags)[number], (typeof pieceFrags)[number]];
  const pieces =
    pieceFrags.every((p) => p.ok && p.frag.includes("pieceSin >= 1.0 ? vec3( 1.0 )") && p.frag.includes("float pieceFade = vColor.r;") && p.vert.includes("vCoatNm = coatNm;")) &&
    pieceTransmit.frag.includes("mix( vec3( 1.0 ), frameEncode( pieceBehind * pieceT ) / frameEncode( pieceBehind ), pieceFade )") &&
    pieceLight.frag.includes("* pieceFade, 1.0 );") &&
    !pieceLight.frag.includes("#include <tonemapping_fragment>");
  // The pieces themselves (render/glassFracture.ts): every ball pattern tiles
  // the ball - its cells' volumes add up to the tessellated sphere's, shrunk by
  // the gap between them - and every piece has a volume, a hull to collide as,
  // and a ring's pieces their bar.
  const radius = 0.12;
  const set = buildFractureSet(radius, { a: 0.02, b: 0.02, radius: 0.008 });
  const sphere = (4 / 3) * Math.PI * radius ** 3;
  const tiled = set.ball.map((p) => p.reduce((a, c) => a + c.volume, 0) / sphere);
  // A hollow ball's shards tile its wall, every one curved: colliding as
  // several convex parts, its inside (bare, facing the centre) drawn too.
  const wall = 0.006;
  const hollowSet = buildFractureSet(radius, { a: 0.02, b: 0.02, radius: 0.008 }, undefined, wall);
  const shellVolume = (4 / 3) * Math.PI * (radius ** 3 - (radius - wall) ** 3);
  const shellTiled = hollowSet.ball.map((p) => p.reduce((a, c) => a + c.volume, 0) / shellVolume);
  const shards = hollowSet.ball.flat();
  const sharded =
    shellTiled.every((v) => v > 0.97 && v < 1) &&
    shards.every((p) => p.volume > 0 && (p.parts?.length ?? 0) >= 1 && p.parts!.every((h) => h.length >= 12 && h.length <= 96)) &&
    shards.some((p) => p.parts!.length > 1) &&
    shards.every((p) => {
      // Some vertex's normal points back toward the ball's centre: its inside.
      for (let i = 0; i < p.normals.length; i += 3) {
        const at = [p.positions[i]! + p.centre[0], p.positions[i + 1]! + p.centre[1], p.positions[i + 2]! + p.centre[2]];
        if (at[0] * p.normals[i]! + at[1] * p.normals[i + 1]! + at[2] * p.normals[i + 2]! < -0.9 * Math.hypot(at[0], at[1], at[2])) return true;
      }
      return false;
    });
  // What the pieces land on in 3D (render3d/shardCollision.ts): rock and a
  // moss cushion, not a fern's cards, an ivy shadow or the depth prepass's
  // copy of the rock; each in its body's frame.
  const rockGeometry = new THREE.BoxGeometry(1, 1, 1);
  // Subdivided past the prepass's triangle floor (`PREPASS_MIN_TRIANGLES`),
  // so the rock does carry a stand-in for the pieces to ignore.
  const rockMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1, 21, 21, 21), new THREE.MeshStandardMaterial({ name: "Painted slate.001" }));
  rockMesh.position.set(1, 0, 0);
  joinDepthPrepass(rockMesh);
  const moss = new THREE.MeshStandardMaterial({ name: "Terrace.moss", alphaTest: 0.5 });
  moss.userData.mossMound = true;
  const fern = new THREE.MeshStandardMaterial({ name: "Foliage", alphaTest: 0.5 });
  const shadow = new THREE.Mesh(rockGeometry, new THREE.MeshStandardMaterial());
  shadow.userData.name = "backdrop.left-shelf.ivy.shadow";
  const bodyRoot = new THREE.Group();
  bodyRoot.position.set(5, 3, 0);
  bodyRoot.rotation.z = 0.5;
  bodyRoot.add(rockMesh, new THREE.Mesh(rockGeometry, moss), new THREE.Mesh(rockGeometry, fern), shadow);
  const bodyTris = bodyTriangles(bodyRoot);
  const firstX = (m: { positions: Float32Array }): number => {
    let sum = 0;
    for (let i = 0; i < m.positions.length; i += 3) sum += m.positions[i]!;
    return sum / (m.positions.length / 3);
  };
  const landsOn =
    bodyTris.length === 2 &&
    !solidMesh(rockMesh.children[0]!) &&
    Math.abs(firstX(bodyTris[0]!) - 1) < 1e-6 &&
    bodyTris[0]!.indices.length === rockMesh.geometry.getIndex()!.count;
  rockGeometry.dispose();
  rockMesh.geometry.dispose();
  const fractured =
    tiled.every((v) => v > 0.97 && v < 0.99) &&
    [...set.ball.flat(), ...set.loop.flat()].every((p) => p.volume > 0 && p.hull.length >= 12 && p.hull.length <= 96) &&
    set.loop.flat().every((p) => p.bar !== undefined);
  wear.dispose();
  solid.dispose();
  return [
    {
      name: "glass: the solid glass traces both paths per channel through three's physical shader, and reads the probe and every light",
      pass: traced,
      detail: `opaque replaced ${!frag.includes("#include <opaque_fragment>")}, refracts ${frag.split("refract(").length - 1}, light loops read ${frag.split("lensLights[ c ] +=").length - 1}, probe read ${frag.includes("textureLod( probeCube")}`,
    },
    {
      name: "glass: the ball wears its baked wear - the varying, the cube, the roughness",
      pass: worn,
      detail: `varying ${vert.includes("vGlassLocal = position;")}, sampler ${frag.includes("uniform samplerCube glassWear;")}, read ${frag.includes("texture( glassWear")}, define ${solid.defines?.GLASS_WEAR !== undefined}`,
    },
    {
      name: "glass: the solid glass wears the aurora film under ?glasscoat=1 (bare quartz without) - three's iridescence, its thickness per fragment, on every surface the trace crosses",
      pass: coated,
      detail: `iridescence ${solid.iridescence} (coated ${coatedSolid.iridescence}), axis ${vert.includes("vCoatAxis = normalize(")}, thickness ${frag.includes("material.iridescenceThickness = coatAt(")}, surfaces ${frag.split("coatFresnel( dot(").length - 1}`,
    },
    {
      name: "glass: the hollow ball traces its wall's four surfaces, sees the frame behind it decoded and the probe and every light elsewhere, in one opaque draw",
      pass: hollowTraced && decodes,
      detail: `traced ${hollowTraced} (light loops ${hollowFrag.split("lensLights[ c ] +=").length - 1}), ACES inverts ${decodes}`,
    },
    {
      name: "glass: the broken pieces are two see-through draws - each face's film or total internal reflection, encoded for the frame, fading per piece",
      pass: pieces,
      detail: `transmit ${pieceFrags[0]!.ok}, light ${pieceFrags[1]!.ok}`,
    },
    {
      name: "glass: the pieces land on a body's rock and moss in its frame - never leaves, shadows or the depth prepass's copies",
      pass: landsOn,
      detail: `body meshes ${bodyTris.length} (want 2), stand-in solid ${solidMesh(rockMesh.children[0]!)}`,
    },
    {
      name: "glass: every hollow ball pattern tiles its wall in curved shards, each with its inside and several convex parts to collide as",
      pass: sharded,
      detail: `wall shares ${shellTiled.map((v) => v.toFixed(4)).join(", ")}, shards ${shards.length}, parts ${shards.reduce((a, p) => a + (p.parts?.length ?? 0), 0)}`,
    },
    {
      name: "glass: every ball fracture pattern tiles the ball, and every piece has a volume and a hull (a loop's piece its bar)",
      pass: fractured,
      detail: `volume shares ${tiled.map((v) => v.toFixed(4)).join(", ")}`,
    },
  ];
}

// Shelters (shelterCover.ts, `ShelterData`): the cut-away front walls of
// enclosed caves, put back for the sun alone. What they LOOK like is a live
// check (docs/lighting-and-surfaces.md, "Shelters"); what is held here is what
// the look rests on and a picture cannot show - that the wall crosses the
// px <-> m gate and the editor as authored, that it stands where it was drawn,
// that only the sun's shadow camera ever sees it, and where its shadow lands.
function shelters(): CaseResult[] {
  const out: CaseResult[] = [];

  // The format: placement, shape and `front` are lengths, `rot` is not, and a
  // shape that encloses nothing is dropped rather than carried.
  {
    const authored: RawLevelData = {
      player: { x: 0, y: 0, radius: 20 },
      bodies: [{ kind: "static", x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 10, h: 10 } }],
      shelters: [
        { x: 500, y: -200, rot: 0.25, shape: { kind: "poly", verts: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 0, y: 300 }] }, front: 300 },
        { x: 0, y: 0, rot: 0, shape: { kind: "curve", width: 10, verts: [{ x: 0, y: 0 }, { x: 100, y: 0 }] } },
      ],
    };
    const m = scaleLevelData(authored, PX).shelters ?? [];
    const s = m[0];
    const p = s?.shape.kind === "poly" ? s.shape.verts[1] : undefined;
    const converted =
      m.length === 1 &&
      Math.abs(s!.x - 5) < 1e-12 &&
      Math.abs(s!.y + 2) < 1e-12 &&
      s!.rot === 0.25 &&
      Math.abs(s!.front! - 3) < 1e-12 &&
      p !== undefined &&
      Math.abs(p.x - 4) < 1e-12;
    // ...and the editor writes back what it read, untouched fields absent.
    const disk: RawLevelData = { ...authored, shelters: [authored.shelters![0]!, { x: 10, y: 20, rot: 0, shape: { kind: "circle", r: 300 } }] };
    const back = modelToFlatDisk(modelFromDisk(disk)).shelters ?? [];
    // Key order and the last bits of a px -> m -> px trip are not content.
    const same = (a: unknown, b: unknown): boolean =>
      typeof a === "number" && typeof b === "number"
        ? Math.abs(a - b) < 1e-9
        : typeof a === "object" && a !== null && typeof b === "object" && b !== null
          ? Object.keys(a).length === Object.keys(b).length &&
            Object.entries(a).every(([k, v]) => same(v, (b as Record<string, unknown>)[k]))
          : a === b;
    const kept =
      back.length === 2 &&
      same(back[0], disk.shelters![0]) &&
      back[1]!.front === undefined &&
      back[1]!.shape.kind === "circle";
    out.push({
      name: "shelter: crosses the px <-> m gate and the editor as authored",
      pass: converted && kept,
      detail: `metres ${JSON.stringify(m)}; editor back ${JSON.stringify(back)}`,
    });
  }

  // The wall stands where it was drawn: the outline placed as every shape is
  // (a quarter turn stands a wide rect upright), y flipped into three's frame,
  // from `front` toward the camera by SHELTER_THICKNESS - and a shape that
  // encloses nothing builds nothing.
  {
    const walls = new ShelterWalls([
      { x: 4, y: 1, rot: Math.PI / 2, shape: { kind: "rect", w: 6, h: 2 }, front: 3 },
      { x: 0, y: 0, rot: 0, shape: { kind: "circle", r: 1 } },
      { x: 0, y: 0, rot: 0, shape: { kind: "curve", width: 1, verts: [{ x: 0, y: 0 }, { x: 1, y: 0 }] } },
    ]);
    walls.root.updateMatrixWorld(true);
    const [turned, round] = walls.root.children as THREE.Mesh[];
    const b = new THREE.Box3().setFromObject(turned!);
    const r = new THREE.Box3().setFromObject(round!);
    const near = (a: number, e: number) => Math.abs(a - e) < 1e-6;
    // Turned upright: 2 wide, 6 tall, centred on (4, -1) in three's frame.
    const placed =
      walls.root.children.length === 2 &&
      near(b.min.x, 3) && near(b.max.x, 5) && near(b.min.y, -4) && near(b.max.y, 2) &&
      near(b.min.z, 3) && near(b.max.z, 3 + SHELTER_THICKNESS) &&
      near(r.min.z, DEFAULT_SHELTER_FRONT) &&
      Math.abs(r.max.x - 1) < 0.01;
    // Never seen, never hit, but casting: it writes neither colour nor depth
    // (the shadow pass draws it with three's own depth material, which copies
    // neither flag), a ray through it finds nothing, and it is on the view's
    // layer - three tests a caster against the VIEW camera's layers in the
    // shadow pass, which is why a layer of its own cast nothing.
    const ray = new THREE.Raycaster(new THREE.Vector3(4, -1, 10), new THREE.Vector3(0, 0, -1));
    const unseen = walls.root.children.every((w) => {
      const m = (w as THREE.Mesh).material as THREE.Material;
      return !m.colorWrite && !m.depthWrite && w.layers.test(new THREE.PerspectiveCamera().layers);
    });
    const unhit = ray.intersectObject(walls.root, true).length === 0;
    const casts = walls.root.children.every((w) => (w as THREE.Mesh).castShadow && !(w as THREE.Mesh).receiveShadow);
    walls.dispose();
    out.push({
      name: "shelter: the wall stands where it was drawn, unseen and unhit, and casts",
      pass: placed && unseen && unhit && casts,
      detail: `turned ${JSON.stringify(b)}; round ${JSON.stringify(r)}; unseen ${unseen}; unhit ${unhit}; casts ${casts}`,
    });
  }

  // Where its shadow lands on the play plane: along the sun's travel by
  // front / |sunZ| - with the river's sun (0.5, 1, -0.6) and the default wall,
  // 2.08 m right and 4.17 m down - and nowhere for a sun that does not travel
  // away from the camera, or no sun.
  {
    const off = shelterShadowOffset(2.5, { x: 0.5, y: 1, z: -0.6 });
    const lands =
      off !== null && Math.abs(off.x - 2.5 / 1.2) < 1e-12 && Math.abs(off.y - 2.5 / 0.6) < 1e-12 &&
      shelterShadowOffset(2.5, { x: 0.5, y: 1, z: 0.3 }) === null &&
      shelterShadowOffset(2.5, null) === null;
    out.push({
      name: "shelter: its shadow lands along the sun's travel by front / |sunZ|",
      pass: lands,
      detail: `offset ${JSON.stringify(off)}`,
    });
  }
  return out;
}

// The fill-cost patches (lightReach.ts, depthPrepass.ts). What they promise is
// an identical picture for less work, and the picture half is a live check
// (docs/render3d.md, "Fill cost"); what is held here is that each patch says
// what it claims to, survives the other patches that read the same chunks,
// and that the stand-ins are where the prepass needs them and nowhere else.
function fillCost(): CaseResult[] {
  const GUARDED = `if ( directLight.visible ) ${RE_DIRECT}`;
  const count = (s: string, of: string): number => s.split(of).length - 1;

  // The light loop: all three calls guarded, none left bare, and a second pass
  // changes nothing.
  const begin = THREE.ShaderChunk.lights_fragment_begin;
  const guarded = count(begin, GUARDED);
  const bare = count(begin, RE_DIRECT) - guarded;
  const idempotent = skipUnreachedLights(begin) === begin;
  // ...and the patches that read the same chunk still land on it: the glass
  // lens reads every light after its guarded call, the avatar stashes every
  // light before it.
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.physical.vertexShader,
    fragmentShader: THREE.ShaderLib.physical.fragmentShader,
  };
  const wear = new THREE.CubeTexture();
  const solid = solidGlassMaterial(0.12, wear);
  (solid.onBeforeCompile as unknown as (s: typeof shader, r: unknown) => void).call(solid, shader, null);
  const glassGuarded = count(shader.fragmentShader, GUARDED);
  const glassLens = count(shader.fragmentShader, "lensLights[ c ] +=");
  wear.dispose();
  solid.dispose();
  const avatar = avatarLightsBeginChunk();
  const avatarGuarded = count(avatar, GUARDED);
  const avatarStashes = count(avatar, "avatarUnshadowed = directLight.color;");

  // The invariant position: declared once in the host chunk, and the host is
  // included by every built-in shader the prepass pairs (the stand-in's basic
  // material against the scenery's standard and physical ones) and by the
  // shadow pass's depth material.
  const host = THREE.ShaderChunk.logdepthbuf_pars_vertex;
  const declared = host.startsWith(INVARIANT_POSITION) && count(host, INVARIANT_POSITION) === 1;
  const hostIdempotent = invariantPositionChunk(host) === host;
  const paired = ["basic", "standard", "physical", "lambert", "phong", "toon", "depth"] as const;
  const missing = paired.filter((k) => !THREE.ShaderLib[k].vertexShader.includes("#include <logdepthbuf_pars_vertex>"));

  // The stand-in: a child sharing the geometry, depth only, front faces,
  // ahead of every opaque draw, casting nothing and never picked; one per
  // mesh however often it is asked; carried by a clone.
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  // A rock's worth of triangles (past `PREPASS_MIN_TRIANGLES`); 21 a side, so
  // the ray below meets no edge two triangles share.
  const rockGeometry = new THREE.BoxGeometry(1, 1, 1, 21, 21, 21);
  const rock = new THREE.Mesh(rockGeometry, new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide }));
  rock.castShadow = true;
  const joined = joinDepthPrepass(rock) && joinDepthPrepass(rock);
  const standIns = rock.children.filter(isDepthStandIn) as THREE.Mesh[];
  const standIn = standIns[0];
  const depthOnly = standIn?.material as THREE.Material | undefined;
  const shaped =
    standIns.length === 1 &&
    standIn!.geometry === rockGeometry &&
    standIn!.layers.mask === 1 << PREPASS_LAYER &&
    depthOnly!.colorWrite === false &&
    depthOnly!.depthWrite &&
    depthOnly!.side === THREE.FrontSide &&
    standIn!.renderOrder === PREPASS_ORDER &&
    !standIn!.castShadow &&
    !standIn!.receiveShadow;
  rock.position.set(0, 0, -5);
  rock.updateMatrixWorld(true);
  // Off the face diagonals, which two triangles share and would both report.
  const ray = new THREE.Raycaster(new THREE.Vector3(0.2, 0.1, 0), new THREE.Vector3(0, 0, -1));
  const hits = ray.intersectObject(rock, true);
  const pickedOnce = hits.length === 2 && hits.every((h) => h.object === rock); // in and out of the box
  const carried = rock.clone(true).children.filter(isDepthStandIn).length === 1;

  // Refused: everything a front-face depth write could disagree with.
  const refusals: Array<[string, THREE.Mesh]> = [
    ["transparent", new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ transparent: true }))],
    ["alpha test", new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ alphaTest: 0.5 }))],
    ["alpha map", new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ alphaMap: new THREE.Texture() }))],
    ["back side only", new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ side: THREE.BackSide }))],
    ["displacement map", new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ displacementMap: new THREE.Texture() }))],
    ["material groups", new THREE.Mesh(geometry, [new THREE.MeshStandardMaterial()])],
    ["writes no colour", new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ colorWrite: false }))],
    ["too small to pay", new THREE.Mesh(geometry, new THREE.MeshStandardMaterial())],
  ];
  const patched = new THREE.MeshStandardMaterial();
  patched.onBeforeCompile = () => {};
  refusals.push(["shader patch", new THREE.Mesh(geometry, patched)]);
  const wrongRefusals = refusals
    .map(([want, mesh]) => [want, prepassRefusal(mesh), joinDepthPrepass(mesh) || mesh.children.length > 0] as const)
    .filter(([want, got, joinedAnyway]) => got !== want || joinedAnyway)
    .map(([want, got]) => `${want}: ${got ?? "accepted"}`);

  // A patch declared to keep every vertex where three puts it
  // (`keepsVertexPosition`) is let in: the slate's, which only hands the
  // rock's attributes on. Checked rather than trusted: run on three's own
  // physical shaders, the patch keeps every vertex line in order, what it adds
  // to the vertex shader never names the position three computes (nor pulls in
  // a chunk or a define that could), and its fragment half cuts nothing.
  const slateMaterial = formationSlateMaterial();
  const slateRefusal = prepassRefusal(new THREE.Mesh(rockGeometry, slateMaterial));
  const stock = THREE.ShaderLib.physical;
  const slateShader = { vertexShader: stock.vertexShader, fragmentShader: stock.fragmentShader, uniforms: {} } as unknown as THREE.WebGLProgramParametersWithUniforms;
  slateMaterial.onBeforeCompile(slateShader, undefined as unknown as THREE.WebGLRenderer);
  const stockLines = stock.vertexShader.split("\n");
  const added: string[] = [];
  let kept = 0;
  for (const line of slateShader.vertexShader.split("\n")) {
    if (kept < stockLines.length && line === stockLines[kept]) kept++;
    else added.push(line);
  }
  const moves = added.filter((l) => /\b(transformed|mvPosition|gl_Position)\b|^\s*#\s*(include|define)\b/.test(l));
  const stockFragment = new Set(stock.fragmentShader.split("\n"));
  const cuts = slateShader.fragmentShader.split("\n").filter((l) => !stockFragment.has(l) && /\bdiscard\b|\bgl_FragDepth\b/.test(l));
  const slateKeeps = kept === stockLines.length && added.length > 0 && moves.length === 0 && cuts.length === 0;

  geometry.dispose();
  rockGeometry.dispose();

  return [
    {
      name: "fill: the unbaked rock's slate takes a depth stand-in: its vertex patch only adds, moving no vertex, and it cuts no fragment",
      pass: slateRefusal === null && slateKeeps,
      detail: `refusal ${slateRefusal ?? "none"}, stock lines kept ${kept}/${stockLines.length}, added ${added.length}, naming the position: ${moves.join(" | ") || "none"}, cutting: ${cuts.join(" | ") || "none"}`,
    },
    {
      name: "fill: every direct light's surface model is skipped where the light does not reach, and the patch is idempotent",
      pass: guarded === 3 && bare === 0 && idempotent,
      detail: `guarded ${guarded}, bare ${bare}, idempotent ${idempotent}`,
    },
    {
      name: "fill: the glass lens and the avatar wrap still patch the guarded light loop, every light",
      pass: glassGuarded === 3 && glassLens === 3 && avatarGuarded === 3 && avatarStashes === 3,
      detail: `glass guarded ${glassGuarded}, lens reads ${glassLens}; avatar guarded ${avatarGuarded}, stashes ${avatarStashes}`,
    },
    {
      name: "fill: gl_Position is invariant in every built-in vertex shader the depth prepass pairs",
      pass: declared && hostIdempotent && missing.length === 0,
      detail: `declared once ${declared}, idempotent ${hostIdempotent}, host missing from ${missing.join(", ") || "none"}`,
    },
    {
      name: "fill: an opaque mesh takes one depth stand-in - shared geometry, depth only, on the prepass layer alone, front faces, first, no shadow, never picked, cloned with it",
      pass: joined && shaped && pickedOnce && carried,
      detail: `joined ${joined}, stand-ins ${standIns.length}, shaped ${shaped}, hits ${hits.length} (${hits.map((h) => h.object === rock ? "mesh" : "other").join(",")}), cloned ${carried}`,
    },
    {
      name: "fill: a mesh whose depth a front-face write could disagree with takes no stand-in, for the reason it names",
      pass: wrongRefusals.length === 0,
      detail: wrongRefusals.length === 0 ? `${refusals.length} refused as named` : wrongRefusals.join("; "),
    },
  ];
}

// A PLACED PREFAB IN THE EDITOR (plans/node-tree.md "Prefabs"): its insides
// are nodes of the model, and what is changed among them is written back as
// the instance's overrides, by prefab node id, in the prefab's own units.
//
// None of it can be seen: a wrong override is a level that LOOKS right in the
// session it was made in and comes back different, or stops following its
// prefab, after a reload.
function prefabInstanceEdits(): CaseResult[] {
  const NAME = "zz-case-lamp";
  setPrefab(NAME, {
    format: TREE_FORMAT,
    root: {
      type: "StaticBody2D", id: "body", name: "Lamp", order: 0, friction: 0.4,
      children: [
        { type: "CollisionShape2D", id: "shade", name: "Shade", y: -10, shape: { kind: "rect", w: 30, h: 20 } },
        { type: "Anchor2D", id: "hook", name: "Hook", y: 20 },
      ],
    } as LevelNode,
  });
  try {
    const level = (scale: number, overrides?: Record<string, Record<string, unknown>>): LevelTree => ({
      format: TREE_FORMAT,
      nodes: [
        { type: "Spawn2D", id: "sp", name: "Spawn", radius: 8 } as LevelNode,
        { type: "Instance", id: "i1", name: "Lamp", prefab: NAME, order: 0, x: 100, y: 50, rot: 0.3, grouped: true, ...(scale !== 1 ? { scale } : {}), ...(overrides ? { overrides } : {}) } as LevelNode,
      ],
    });
    const instanceOf = (m: EdModel): Record<string, unknown> => modelToDisk(m).nodes[1] as unknown as Record<string, unknown>;
    // Untouched, at either scale: written exactly as read.
    // Key order is the writer's, not a difference.
    const sorted = (o: object): string => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([p], [q]) => (p < q ? -1 : 1))));
    const untouched = [1, 2].map((sc) => sorted(instanceOf(modelFromDisk(level(sc)))) === sorted(level(sc).nodes[1]!));
    // An inside moved, at scale 2: the override is in the prefab's units, and
    // the level compiles it where it was put.
    const m = modelFromDisk(level(2));
    const shade = m.items.find((i) => i.node === "i1/shade")!;
    shade.pos = shade.pos.add(new Vec2(0.1, 0));
    const moved = { x: shade.pos.x, y: shade.pos.y };
    m.tree.nodes.get("i1")!.body!.friction = 0.9;
    const written = instanceOf(m) as { overrides?: Record<string, Record<string, unknown>> };
    const reread = modelFromDisk({ ...level(1), nodes: [level(1).nodes[0]!, written as unknown as LevelNode] });
    const back = reread.items.find((i) => i.node === "i1/shade")!;
    const placed = Math.hypot(back.pos.x - moved.x, back.pos.y - moved.y) < 1e-9;
    const keys = JSON.stringify(Object.keys(written.overrides ?? {}).sort());
    const rootFriction = written.overrides?.["body"]?.["friction"] === 0.9;
    // In the prefab's units: the move was 10 px of world at scale 2, 5 of the prefab's.
    const local = written.overrides?.["shade"] as { x?: number; y?: number } | undefined;
    const prefabUnits = local !== undefined && Math.abs(Math.hypot(local.x ?? 0, (local.y ?? 0) + 10) - 5) < 1e-6;
    // An inside removed: overridden off, never silently restored.
    const r = modelFromDisk(level(1));
    removeItems(r, r.items.filter((i) => i.node === "i1/hook"));
    const removed = (instanceOf(r) as { overrides?: Record<string, Record<string, unknown>> }).overrides?.["hook"]?.["disabled"] === true;
    // An override naming a node the prefab no longer has is kept as written.
    const orphan = { gone: { friction: 0.1 } };
    const kept = JSON.stringify((instanceOf(modelFromDisk(level(1, orphan))) as { overrides?: unknown }).overrides) === JSON.stringify(orphan);
    return [
      { name: "editor: an untouched prefab instance is written as it was read", pass: untouched.every(Boolean), detail: `scale 1 ${untouched[0]}, scale 2 ${untouched[1]}` },
      { name: "editor: an edit inside an instance is written as overrides and read back where it was", pass: placed && keys === '["body","shade"]' && rootFriction, detail: `overrides ${JSON.stringify(written.overrides)}; read back ${placed ? "in place" : `at ${back.pos.x},${back.pos.y} (want ${moved.x},${moved.y})`}` },
      { name: "editor: a scaled instance's overrides are in the prefab's units", pass: prefabUnits, detail: `shade override ${JSON.stringify(local)} (a 10 px move at scale 2 is 5 of the prefab's)` },
      { name: "editor: a node removed from an instance is overridden disabled", pass: removed, detail: JSON.stringify(instanceOf(r)) },
      { name: "editor: an orphaned override is kept", pass: kept, detail: JSON.stringify(instanceOf(modelFromDisk(level(1, orphan)))) },
    ];
  } finally {
    setPrefab(NAME, null);
  }
}

export function runRender3dCases(): CaseResult[] {
  return [
    ...sunShadowCases(),
    ...emitterReflectionCases(),
    ...fillCost(),
    ...shelters(),
    ...glassSurface(),
    ...bodyNames(),
    ...debugGeometry(),
    ...retiredGeometry(),
    ...beltRendering(),
    ...chainAnchors(),
    ...chainWrapPoints(),
    ...glassBallChainEnd(),
    ...cameraCorrespondence(),
    ...levelLens(),
    ...blendStability(),
    ...orbitView(),
    ...orthographicView(),
    ...visualsView(),
    ...visualsGuides(),
    ...visualsWorkspace(),
    ...extrusionGeometry(),
    ...surfaceResolution(),
    ...visualRoundTrip(),
    ...editorRoundTrip(),
    ...prefabInstanceEdits(),
    ...groupTransform(),
    ...vertexEditMoves(),
    ...pickIndex(),
    ...lightRoundTrip(),
    ...lightRidesBody(),
    ...modelOnBody(),
    ...lightBakeCases(),
    ...lightAim(),
    ...lightShadowNear(),
    ...lightShadowRadius(),
    ...avatarSurface(),
    ...generatedSkies(),
    ...beamCases(),
    ...glowCases(),
    ...bodyFrame(),
    ...originToCom(),
    ...propEmission(),
    ...realLevelRoundTrip(),
    ...waterFormat(),
    ...waterPieces(),
    ...bounceFormat(),
    ...checkpointFormat(),
    ...levelMetaFormat(),
    ...clipboardPayload(),
  ];
}
