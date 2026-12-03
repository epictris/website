// Editor canvas rendering: the scene in the same camera transform as the sim,
// plus a grid and selection handles. `computeHandles` is the single source of
// truth for handle positions, shared by drawing and hit-testing.

import { Vec2 } from "../engine/vec2";
import { PIXELS_PER_METER, PX } from "../engine/units";
import { worldToScreen, type Camera } from "../render/camera";
import { drawStarberry } from "../render/starberry";
import { ROPE_COLOR } from "../render/ropeLay";
import { restStarberries } from "../level/starberry";
import { drawTrainingGrid } from "../render/trainingGrid";
import { fillAnchor, fillFinish, fillForceArea, fillKillZone, fillWaterArea } from "../render/areaFill";
import { hexToRgba } from "../render/color";
import {
  arrowEnds,
  isKeyed,
  pathDataOf,
  CAMERA_REGION_COLOR,
  SHELTER_COLOR,
  FOG_REGION_COLOR,
  fogRegionInner,
  environmentOfModel,
  chainEnds,
  chainPath,
  chainViaItems,
  isTiedChain,
  vineRestPath,
  ED_LAYERS,
  bodyBounds,
  bearingOf,
  bodyCentroid,
  bodyFrameOf,
  sweptReach,
  routeWorldPoints,
  bodyMembers,
  halfExtents,
  isArrowNote,
  isCheckpointNote,
  NOTE_COLOR,
  polyMustBeConvex,
  toWorld,
  beltGrips,
  beltLoopOfShape,
  beltShapeData,
  type EdChain,
  type EdVine,
  type EdItem,
  type EdLayer,
  type EdModel,
  type SettleGhost,
  isRouteKeyed,
  routePolyline,
  propsOf,
} from "./model";
import { cubicAt, pointAtArcLength, tangentAtArcLength } from "../lib/path";
import { isRootItem, rootIndex, rootWidthAt } from "./rootEditing";
import { curveLine, strokeCurve } from "../lib/stroke";
import { flattenPath, pathNodesOf } from "../lib/path";
import {
  DEFAULT_ROOT_COLOR,
  moveModeCloses,
  DEFAULT_SHELTER_FRONT,
  fogAirSpan,
} from "../level/levelFormat";
import { DEFAULT_SUN_DIR, DEFAULT_SUN_INTENSITY } from "../render3d/environment";
import { shelterShadowOffset } from "../render3d/shelterCover";
import { MASK_ALL } from "../engine/body";
import { piecePolygon } from "../formation/outline";
import {
  outlineOfData,
  pathOutline,
  pathOutlineGrown,
  pathOutlineInset,
  pathOutlineInto,
  pathOutlineIntoGrown,
  uniformMargin,
  type Margin,
  type Outline,
} from "../render/shapePath";
import { beltTreadTicks } from "../render/beltTread";
import {
  REGION_EXIT_MARGIN,
  buildCameraRules,
  pathHasBand,
  type CameraRule,
} from "../render/cameraController";
import { pathCorridorOffThread, type CorridorKind } from "../render/pathCorridors";
import { decomposeSeams, isSimpleLoop } from "../lib/polygon";
// For the one number: the multiple of the authored spawn radius the ball is
// actually played at (see the spawn marker).
import { BallLevel } from "../level/ballLevel";
import { atDepth, beginWorld, makePath, segmentThroughDepth } from "./projectedCanvas";
import { itemMatrix } from "./space3d";
import * as THREE from "three";

// Exported, like the handle colours below, for the Visuals workspace's guides
// (editor/visuals/guides.ts), which draw the same marks into the 3D scene and
// must not drift from these.
export const PLAYER = "#65bddb";
export const IMPERMEABLE_EDGE = "#9db8c6"; // hook-proof surfaces: dashed steel border
export const VISCOUS_EDGE = "#c9a066"; // viscous (mud) surfaces: dash-dot ochre border
// A conveyor's tread ticks and direction arrow: the game's tread grey
// (`render/renderer.ts`), so the belt reads the same in both.
const BELT_TREAD = "#e6e8eb";
// A belt's wheels, which only the editor draws (the game leaves them to the
// author's props): a faint grey, editor furniture rather than geometry.
const BELT_WHEEL = "rgba(230,232,235,0.55)";
// The direction arrow over a belt's run: how far outside the surface it sits
// and how long it is, in metres, so it scales with the belt as the ticks do.
const BELT_ARROW_LIFT = 0.1;
const BELT_ARROW_SIZE = 0.1;
const VISCOUS_DASH = [8 * PX, 3 * PX, 2 * PX, 3 * PX];
// Breakable bodies: a broken red under-stroke, drawn BEHIND the piece border
// rather than instead of it.
//
// The marks above are per PIECE and exclusive - a face is hook-proof or mud or
// passed through - and breakable is per BODY, so it cannot be one of them: a
// breakable wall with one mud patch has to read as both. Under the border, at
// three times its width, it shows as a broken fringe around whatever the piece
// already draws.
const BREAK_EDGE = "#c96a6a";
const BREAK_DASH = [3 * PX, 5 * PX];
const BREAK_HALO = 3;
export const SELECT = "#f4a460";
// The knife's pieces, alternating so two halves side by side read apart: the
// selection orange and the accent blue, washed thin enough to see the level
// through.
const CUT_PIECE_FILL = ["rgba(244, 164, 96, 0.18)", "rgba(101, 189, 219, 0.18)"];
const CUT_PIECE_STROKE = [SELECT, "#65bddb"];
// A root branch's bend (`RootBranchData.bends`), where its branch is not selected.
const BEND_MARK = "#cbccc6";
const MARQUEE_FILL = "rgba(244,164,96,0.10)";
const CAMERA_LOCK = "#e6c07b"; // camera-lock guides: warm, distinct from the region violet
export const HANDLE = "#f4a460";
export const HANDLE_FILL = "#1f2430";
// Where a concave outline is cut into convex pieces: dim and dashed, because a
// seam is not a surface. It has to read as "this is inside the shape" against
// the orange handles, which are the things on a polygon that CAN be dragged.
const SEAM = "#8a93a5";
// A draft outline that crosses itself. Said while it is being clicked out rather
// than when it is closed, because closing it is when it stops being fixable by
// moving the pointer - and a crossed loop is the one draft the poly tool cannot
// take as drawn (it falls back to the convex hull, which is not what was drawn).
export const DRAFT_CROSSED = "#d4756f";

// Chains. Forged iron rather than a saturated editor colour: a chain is played,
// not editor furniture, so it is drawn as the thing it will be and only its
// handles are chrome. `CHAIN_DEFAULT_COLOR` is what an unauthored chain shows in
// the inspector's colour well - the same steel the game's links are drawn in.
export const CHAIN_DEFAULT_COLOR = "#8a94a6";
export const CHAIN_HIT_PX = 7; // pointer pick band, half-width in screen px
// What an unauthored vine shows in the editor - the renderer's own vine green,
// so the canvas and the game agree about what a vine looks like.
export const VINE_DEFAULT_COLOR = "#5c7a48";
const CHAIN_ANCHOR_R_PX = 3.5;
// Compound bodies. A dashed hull and spokes to the centre of mass - the point
// the built body's origin sits at and the point it rotates about, so it has to
// be visible while a group is being laid out.
const GROUP_MARK = "#7fd6a8";
// The objects of the body currently selected. A body is selected and its objects
// are NOT - clicking again is what drills into one - so this cannot be the
// selection orange, which everywhere else means "an edit applies to this". Blue
// says the opposite: these are what the selected body is made of, shown so the
// body's extent is visible without the pieces being picked.
export const BODY_MEMBER = "#4f9dff";
// The guides picked to combine with the selected one (Formations' Union /
// Subtract / Intersect): neither the selection nor its members, so a third
// colour, the stack's cut red's warmer neighbour.
export const COMBINE_PICK = "#e88a4f";
// A model's mark (`drawModelMark`) and its label: the overlay's neutral
// foreground, since a model has no colour of its own to show.
const MODEL_MARK_COLOR = "#cbccc6";
// A formation's mark and its guide (`drawFormationGuide`): the slate's own edge
// line, lifted to be read over the level - rock, not furniture.
const FORMATION_MARK_COLOR = "#9aa6c8";
// A decoration's mark: the moss's green; one that lost its rock, amber.
const DECORATION_MARK_COLOR = "#9fd39a";
const LOST_MARK_COLOR = "#d0a215";

// Scripted motion - a pendulum's arc, a platform's route. A colour of its own
// because it is neither geometry nor a handle: it is what the level DOES with a
// body, drawn over the level and grabbable only on the body that is selected. A
// warm amber against the group marks' green and the members' blue, so a canvas
// carrying all three still says which is which.
const MOVER_MARK = "#e0a548";

export const HANDLE_SIZE_PX = 8; // drawn square side
// Half-diagonal of a keyed path node's diamond, in screen pixels: past the
// vertex square's corners (half its side is 4) by enough to read as a
// different glyph rather than a misdrawn one.
const PATH_KEY_DIAMOND_PX = 7;
export const HANDLE_HIT_PX = 9; // pointer pick radius
const ROT_OFFSET_PX = 26; // rotate handle distance beyond the top edge
const DEPTH_OFFSET_PX = 26; // depth handle distance beyond the right edge

// Which objects have a z at all: lights, models, and fog regions (the middle
// of their box of air). A collision shape has none - it is the gameplay
// plane, which is what makes it collision - so it gets no depth handle rather
// than one that writes nothing.
export function hasDepth(item: EdItem): boolean {
  return item.object === "light" || item.object === "model" || item.object === "fog";
}

// What that handle is dragging, in metres off the plane.
export function depthOf(item: EdItem): number {
  return item.object === "light" ? item.light.z : item.object === "model" ? item.modelRef.z
    : item.object === "fog" ? item.fog.z ?? 0 : 0;
}

// ...and the one writer of it: a drag of the depth handle, the gizmo's blue
// arrow, or an arrangement's. Nothing for an object with no depth.
export function setDepth(item: EdItem, z: number): void {
  if (item.object === "light") item.light.z = z;
  else if (item.object === "model") item.modelRef.z = z;
  else if (item.object === "fog") item.fog = { ...item.fog, z };
}

export interface Handles {
  body: EdItem;
  corners: Vec2[]; // screen; rect only (TL, TR, BR, BL)
  rotate: Vec2 | null; // screen
  rotateBase: Vec2 | null; // screen; where the rotate knob's stalk starts
  radius: Vec2 | null; // screen; circle only
  // screen; a WAKING light only: the grip on its dashed wake ring, dragged to
  // the trigger distance the way the reach grip drags the reach. On the ring's
  // left, opposite the reach grip, so the two never sit on each other.
  wake: Vec2 | null;
  ends: Vec2[] | null; // screen; arrow notes only (tail, head)
  // Screen positions of a polygon's vertices, in loop order. A polygon has no
  // meaningful width and height to resize, so it is edited vertex by vertex —
  // the same reason an arrow note is edited by its endpoints rather than by a
  // box. The midpoints between them are where a new vertex is inserted.
  verts: Vec2[] | null;
  vertMids: Vec2[] | null;
  // Screen position of the DEPTH handle: the one axis the canvas cannot show,
  // dragged up and down beside the shape (see `drawDepthHandle`). Only the
  // objects that have a z - lights - get one.
  //
  // The 3D gizmo has a blue z arrow and it is not a substitute: three's
  // `TransformControls` hides an axis pointing at the camera, which is exactly
  // what z is in the view this editor authors in. So the gizmo's arrow is what
  // an ORBITED view offers and this is what the head-on one does.
  depth: Vec2 | null;
  // Screen positions of a camera path's Bézier tangent handles, two per node.
  // A node whose handle is unset shows a STUB - a fixed screen distance along
  // the edge's own direction - rather than a grip sitting exactly on the vertex
  // it belongs to, which would be unpickable. Dragging a stub is what authors
  // the first real handle, so every corner is one drag from smooth.
  pathHandles: PathHandlePoint[] | null;
  // A conveyor's grips (see `beltGrips`), in wheel order: every wheel's centre
  // (a square, dragged like a path vertex; wheel 0's is the item's own
  // position, which the body is moved to move), one round grip per wheel on
  // its rim that drags its radius, and the midpoint of every run's outer line,
  // which inserts a wheel there. `beltRunFrom` names the wheel each run leaves.
  beltCentres: Vec2[] | null;
  beltRadii: Vec2[] | null;
  beltMids: Vec2[] | null;
  beltRunFrom: number[] | null;
  // A fog region's BOX (one with a thickness): a grip on each of its six faces
  // (`fogBoxFaces`), dragged along that face's own axis to move that face alone,
  // in place of the corner boxes and the rotate and depth knobs, which stand on
  // the gameplay plane in front of a box that is behind it.
  faces: { side: FogFace; pos: Vec2 }[] | null;
}

export interface PathHandlePoint {
  pos: Vec2; // screen
  vert: number;
  side: "in" | "out";
}

// How far from its node an unset handle's grip is drawn, in screen pixels.
// Clear of `HANDLE_HIT_PX` around the vertex, so reaching for one is never
// ambiguous with reaching for the other.
const HANDLE_STUB_PX = 26;

// The six faces of a fog region's box, by the side of it each is: the four
// round its outline in the region's own frame (left and right along its x, top
// and bottom along its y, y down) and its front and back in depth.
export type FogFace = "left" | "right" | "top" | "bottom" | "front" | "back";

// Each face of a fog region's box: where its grip stands (the middle of the
// face, in world metres and z) and the way out of the box through it (world
// x, y down, z toward the camera). Null for a region with no box (no
// thickness: air through every depth) or a shape with no box to size.
export function fogBoxFaces(
  item: EdItem,
): { side: FogFace; at: Vec2; z: number; out: { x: number; y: number; z: number } }[] | null {
  if (item.object !== "fog") return null;
  const span = fogAirSpan({ z: item.fog.z ?? undefined, thickness: item.fog.thickness ?? undefined });
  if (span.startZ === null || span.endZ === null) return null;
  const s = item.shape;
  if (s.kind !== "rect" && s.kind !== "circle") return null;
  const hw = s.kind === "rect" ? s.w / 2 : s.r;
  const hh = s.kind === "rect" ? s.h / 2 : s.r;
  const mid = (span.startZ + span.endZ) / 2;
  const side = (name: FogFace, local: Vec2, half: number) => {
    const n = local.rotated(item.rot);
    return { side: name, at: toWorld(item, local.mul(half)), z: mid, out: { x: n.x, y: n.y, z: 0 } };
  };
  return [
    side("left", new Vec2(-1, 0), hw),
    side("right", new Vec2(1, 0), hw),
    side("top", new Vec2(0, -1), hh),
    side("bottom", new Vec2(0, 1), hh),
    { side: "front", at: item.pos, z: span.startZ, out: { x: 0, y: 0, z: 1 } },
    { side: "back", at: item.pos, z: span.endZ, out: { x: 0, y: 0, z: -1 } },
  ];
}

// Screen-space handle points for a body, used for both drawing and hit-testing.
export function computeHandles(cam: Camera, body: EdItem): Handles {
  // An arrow is a segment, so it is edited by its endpoints: dragging either one
  // sets the position, length and direction at once, which is what a corner box
  // plus a rotate knob would take three gestures to do.
  const none = {
    corners: [],
    rotate: null,
    rotateBase: null,
    radius: null,
    wake: null,
    ends: null,
    verts: null,
    vertMids: null,
    depth: null,
    pathHandles: null,
    beltCentres: null,
    beltRadii: null,
    beltMids: null,
    beltRunFrom: null,
    faces: null,
  };
  // Beside the shape's right edge, on the body's own +x, so it sits clear of the
  // corner boxes and turns with the shape exactly as the rotate knob does.
  const depthHandle = (edge: number): Vec2 | null => {
    if (!hasDepth(body)) return null;
    const right = new Vec2(1, 0).rotated(body.rot).normalized();
    return worldToScreen(cam, toWorld(body, new Vec2(edge, 0))).add(right.mul(DEPTH_OFFSET_PX));
  };
  if (isArrowNote(body)) {
    const { tail, head } = arrowEnds(body);
    return {
      ...none,
      body,
      ends: [worldToScreen(cam, tail), worldToScreen(cam, head)],
    };
  }
  // A checkpoint is a POINT: its ring is the avatar's size rather than anything
  // authored (see `checkpointBox`), so there is no corner to drag and no angle
  // to turn. It is moved, and that is all it has.
  if (isCheckpointNote(body)) return { ...none, body };
  // A decoration is what grew, on its rock in 3D: its placeholder rect has no
  // corner or angle anyone means, and the handles stood on its point carried
  // onto the plane, not where its mark is drawn. A placed one is moved,
  // turned and sized by its own 3D gizmo (`DecorationController.gizmo`) or
  // dragged over the rock; a painted one by painting.
  if (body.object === "decoration") return { ...none, body };
  // A formation is sized by its guide and placed by its 3D gizmo and its
  // Transform fields: its rect is the mark a click lands on, so corner boxes
  // sized nothing the rock has, and the knob stood on the gizmo's y arrow.
  if (body.object === "formation") return { ...none, body };
  // A fog box: its six faces' grips, each where its face is drawn.
  const faces = fogBoxFaces(body);
  if (faces) {
    // Only where the overlay is drawn through the 3D view: with it off, grips
    // placed head on would be hit where nothing is drawn.
    if (!cam.project) return { ...none, body };
    // Behind the eye: far off screen, so nothing is hit there (`worldToScreen`).
    const at = (p: Vec2, z: number): Vec2 => (cam.project ? (cam.project(p, z) ?? new Vec2(-1e9, -1e9)) : worldToScreen(cam, p));
    return { ...none, body, faces: faces.map((f) => ({ side: f.side, pos: at(f.at, f.z) })) };
  }
  // Knob sits above the shape's top edge, along the body's own up axis.
  const up = new Vec2(0, -1).rotated(body.rot).normalized();
  if (body.shape.kind === "circle") {
    const r = body.shape.r;
    // A circle's rotation is invisible - except on a force area or a body of
    // water, where it aims the current, so those get the knob too rather than
    // only the rot° field.
    const base =
      propsOf(body).kind === "force" || propsOf(body).kind === "water"
        ? worldToScreen(cam, toWorld(body, new Vec2(0, -r)))
        : null;
    return {
      ...none,
      body,
      rotate: base ? base.add(up.mul(ROT_OFFSET_PX)) : null,
      rotateBase: base,
      radius: worldToScreen(cam, toWorld(body, new Vec2(r, 0))),
      wake: lightWakes(body) ? worldToScreen(cam, body.pos.add(new Vec2(-lightTrigger(body), 0))) : null,
      // A light's circle is its REACH, which is as wide as the room it lights,
      // so its depth handle goes beside the source icon instead - the same
      // reason a click on a light lands on the icon and not on the pool.
      depth: depthHandle(
        body.object === "light" ? lightPickRadius(1 / (cam.zoom * PIXELS_PER_METER)) : r,
      ),
    };
  }
  const h = halfExtents(body);
  const topMid = worldToScreen(cam, toWorld(body, new Vec2(0, -h.y)));
  if (body.shape.kind === "path") {
    // The same vertex interface a polygon has, minus the wrap: an open run has
    // one fewer edge than it has verts, so the last vert gets no midpoint after
    // it and the endpoints are dragged rather than joined.
    //
    // The midpoint of a CURVED edge is the curve's own midpoint (t = 1/2), not
    // the chord's: inserting there is a de Casteljau split, which leaves the
    // shape exactly as it was and puts the new grip on the line the author can
    // see.
    const shape = body.shape;
    const world = shape.verts.map((v) => toWorld(body, v));
    const nodes = shape.verts.map((p, i) => ({
      p,
      in: shape.handles[i]?.in ?? Vec2.ZERO,
      out: shape.handles[i]?.out ?? Vec2.ZERO,
    }));
    const mids = nodes
      .slice(0, -1)
      .map((a, i) =>
        worldToScreen(
          cam,
          toWorld(
            body,
            cubicAt(a.p, a.p.add(a.out), nodes[i + 1]!.p.add(nodes[i + 1]!.in), nodes[i + 1]!.p, 0.5),
          ),
        ),
      );
    return {
      ...none,
      body,
      rotate: topMid.add(up.mul(ROT_OFFSET_PX)),
      rotateBase: topMid,
      verts: world.map((w) => worldToScreen(cam, w)),
      vertMids: mids,
      depth: depthHandle(h.x),
      pathHandles: pathHandlePoints(cam, body, nodes),
    };
  }
  if (body.shape.kind === "poly") {
    // Vertices, and the edge midpoints that split an edge into two. A polygon
    // has no width/height to drag, so this is its whole resize interface.
    const world = body.shape.verts.map((v) => toWorld(body, v));
    const n = world.length;
    return {
      ...none,
      body,
      rotate: topMid.add(up.mul(ROT_OFFSET_PX)),
      rotateBase: topMid,
      verts: world.map((w) => worldToScreen(cam, w)),
      vertMids: world.map((w, i) =>
        worldToScreen(cam, w.add(world[(i + 1) % n]!).mul(0.5)),
      ),
      depth: depthHandle(h.x),
    };
  }
  if (body.shape.kind === "belt") {
    // No corners: a belt is not a box, and its extents are its wheels. The
    // knob turns it about wheel 0 (its origin), which is where the item is
    // placed from.
    const g = beltGrips(body)!;
    return {
      ...none,
      body,
      rotate: topMid.add(up.mul(ROT_OFFSET_PX)),
      rotateBase: topMid,
      depth: depthHandle(h.x),
      beltCentres: g.centres.map((c) => worldToScreen(cam, c)),
      beltRadii: g.radii.map((r) => worldToScreen(cam, r)),
      beltMids: g.runs.map((r) => worldToScreen(cam, r.mid)),
      beltRunFrom: g.runs.map((r) => r.from),
    };
  }
  const hw = body.shape.w / 2;
  const hh = body.shape.h / 2;
  const corners = [
    new Vec2(-hw, -hh),
    new Vec2(hw, -hh),
    new Vec2(hw, hh),
    new Vec2(-hw, hh),
  ].map((l) => worldToScreen(cam, toWorld(body, l)));
  return {
    ...none,
    body,
    corners,
    rotate: topMid.add(up.mul(ROT_OFFSET_PX)),
    rotateBase: topMid,
    depth: depthHandle(hw),
  };
}

// Where a node list's tangent grips sit, in the list's OWN frame. A handle that
// has been authored sits at its own offset; one that has not is a STUB along the
// edge it belongs to, at a fixed screen distance so it is the same size to grab
// at any zoom. An end node has only the edge it actually has, so its outward
// side takes that edge's direction too rather than pointing nowhere.
//
// Local rather than screen, and node-list rather than item, because the two
// things this editor authors as Bezier curves live in different frames: a camera
// path's nodes are its shape's and go through `toWorld`, and a mover route's are
// its BODY's and go through `bodyFrameOf`. The grips are the same grips either
// way, so the frame is the caller's to apply.
//
// `wrap` closes the list, so a looping route's first and last nodes each have
// the edge that the closing leg gives them rather than falling back to their one
// open neighbour.
export function tangentGripPoints(
  nodes: readonly { p: Vec2; in: Vec2; out: Vec2 }[],
  perPx: number,
  wrap = false,
): { local: Vec2; node: number; side: "in" | "out" }[] {
  const out: { local: Vec2; node: number; side: "in" | "out" }[] = [];
  const n = nodes.length;
  for (let i = 0; i < n; i++) {
    const node = nodes[i]!;
    // The edge direction each side faces, falling back to the other edge at an
    // end node so a stub always has somewhere to point.
    const prev = nodes[wrap ? (i - 1 + n) % n : i - 1];
    const next = nodes[wrap ? (i + 1) % n : i + 1];
    const back = (prev ? prev.p.sub(node.p) : next ? node.p.sub(next.p) : Vec2.LEFT).normalized();
    const fwd = (next ? next.p.sub(node.p) : prev ? node.p.sub(prev.p) : Vec2.RIGHT).normalized();
    for (const [side, offset, dir] of [
      ["in", node.in, back],
      ["out", node.out, fwd],
    ] as const) {
      const local = offset.lengthSquared() > 0 ? offset : dir.mul(HANDLE_STUB_PX * perPx);
      out.push({ local: node.p.add(local), node: i, side });
    }
  }
  return out;
}

// ...as a camera path's, in screen space.
function pathHandlePoints(
  cam: Camera,
  body: EdItem,
  nodes: readonly { p: Vec2; in: Vec2; out: Vec2 }[],
): PathHandlePoint[] {
  return tangentGripPoints(nodes, 1 / (cam.zoom * PIXELS_PER_METER)).map((g) => ({
    pos: worldToScreen(cam, toWorld(body, g.local)),
    vert: g.node,
    side: g.side,
  }));
}

// ...and as a mover ROUTE's, in WORLD metres - which is what the canvas draws
// them at and what the press handler measures against, the route being held in
// its body's frame rather than in an item's own.
export function routeHandlePoints(
  cam: Camera,
  model: EdModel,
  item: EdItem,
): { pos: Vec2; node: number; side: "in" | "out" }[] {
  const frame = bodyFrameOf(model, item.unit);
  return tangentGripPoints(
    propsOf(item).route,
    1 / (cam.zoom * PIXELS_PER_METER),
    moveModeCloses(propsOf(item).moveMode),
  ).map((g) => ({ pos: frame.pos.add(g.local.rotated(frame.rot)), node: g.node, side: g.side }));
}

// Screen positions of a chain's two anchor handles and of its wrap points'
// handles (in route order), or null if either body it was tied to has gone.
export function computeChainHandles(
  cam: Camera,
  model: EdModel,
  chain: EdChain,
): { a: Vec2; b: Vec2; via: Vec2[] } | null {
  const ends = chainEnds(model, chain);
  if (!ends) return null;
  return {
    a: worldToScreen(cam, ends.a),
    b: worldToScreen(cam, ends.b),
    via: chainViaItems(model, chain).map((i) => worldToScreen(cam, i.pos)),
  };
}

// Screen positions of a vine's two draggable handles: the anchor it hangs from,
// which is WHERE the vine is, and the other end - the free end of a hanging
// vine's rest pose, which is how long it is, or the second anchor of a span.
// Both, and not the tip alone, for the reason a chain has one at each end: the
// anchor is an object with no canvas presence of its own, so the handle its
// cord draws at it is the only thing there is to take hold of.
export function computeVineHandles(
  cam: Camera,
  model: EdModel,
  vine: EdVine,
): { top: Vec2; tip: Vec2 } | null {
  const path = vineRestPath(model, vine);
  if (!path) return null;
  return {
    top: worldToScreen(cam, path[0]!),
    tip: worldToScreen(cam, path[path.length - 1]!),
  };
}

// A berry vine's berries as handles, at rest on the vine's rest path: where
// each is on screen, where its stalk leaves the vine, and how near a press has
// to be to take it.
export function computeBerryHandles(
  cam: Camera,
  model: EdModel,
  vine: EdVine,
): { index: number; root: Vec2; fruit: Vec2; screen: Vec2; rootScreen: Vec2; radius: number }[] {
  const settings = vine.starberry;
  const path = settings ? vineRestPath(model, vine) : null;
  if (!settings || !path) return [];
  return restStarberries(path, settings).map((berry, index) => ({
    index,
    root: berry.root,
    fruit: berry.fruit,
    screen: worldToScreen(cam, berry.fruit),
    rootScreen: worldToScreen(cam, berry.root),
    radius: Math.max(9, berry.radius * cam.zoom * PIXELS_PER_METER + 4),
  }));
}

// The rotate knob for a whole compound body: above the group's bounding box, on
// the world's up axis. Deliberately not on any one member's up axis - the pieces
// have their own angles and the body as a whole has none, so the knob is placed
// by the group's extent and the drag measures how far the pointer swings rather
// than snapping something to the cursor.
export function computeGroupHandles(
  cam: Camera,
  items: readonly EdItem[],
): { rotate: Vec2; rotateBase: Vec2; centre: Vec2 } {
  const box = bodyBounds(items);
  const topMid = worldToScreen(cam, new Vec2((box.min.x + box.max.x) / 2, box.min.y));
  return {
    rotate: topMid.add(new Vec2(0, -ROT_OFFSET_PX)),
    rotateBase: topMid,
    centre: worldToScreen(cam, bodyCentroid(items)),
  };
}

// The item's outline — one description, shared with the game renderer, the
// backdrop pass and the SVG snapshot, so an authored shape is drawn by exactly
// the same geometry that plays - and with the Visuals workspace's guides.
export function outlineOf(body: EdItem): Outline {
  if (body.shape.kind === "circle") return { kind: "circle", radius: body.shape.r };
  if (body.shape.kind === "poly") return { kind: "poly", verts: body.shape.verts };
  if (body.shape.kind === "path") {
    // A SCENE path is a curve with a width, and its outline is the bar the
    // build strokes it into (`lib/stroke.ts`) - the same geometry, so what is
    // drawn is what plays.
    if (body.layer === "scene") return { kind: "poly", verts: strokeOf(body.shape) };
    // A CAMERA path is an open polyline and has no outline at all - no inside,
    // no area, nothing to fill. It is drawn by `drawCameraPath` instead, and
    // every caller here is about a closed shape, so answering its bounding box
    // would be a rectangle that is not the thing.
    const h = halfExtents(body);
    return { kind: "rect", half: h };
  }
  // A BELT is its loop, through the same `outlineOfData` the game's renderers
  // take it from, so the editor and the game agree about where the surface is.
  if (body.shape.kind === "belt") return outlineOfData(beltShapeData(body.shape));
  return { kind: "rect", half: new Vec2(body.shape.w / 2, body.shape.h / 2) };
}

// The stroke of an authored curve, in the item's own frame.
function strokeOf(shape: { verts: Vec2[]; handles: { in: Vec2; out: Vec2 }[]; width: number; tip?: number }): Vec2[] {
  return strokeCurve(curveNodes(shape), shape.width, shape.tip).outline;
}

// How many convex pieces an authored curve builds as - the same question the
// polygon panel asks of a concave outline, and the same answer: what the
// solvers will actually see (`lib/stroke.ts`).
export function curvePieceCount(shape: {
  verts: Vec2[];
  handles: { in: Vec2; out: Vec2 }[];
  width: number;
  tip?: number;
}): number {
  return strokeCurve(curveNodes(shape), shape.width, shape.tip).pieces.length;
}

// An editor path's nodes as `lib/path` deals in them: the points and their two
// handles, which the editor keeps in parallel arrays.
function curveNodes(shape: { verts: Vec2[]; handles: { in: Vec2; out: Vec2 }[] }) {
  return pathNodesOf(
    shape.verts.map((v, i) => ({
      x: v.x,
      y: v.y,
      inX: shape.handles[i]?.in.x,
      inY: shape.handles[i]?.in.y,
      outX: shape.handles[i]?.out.x,
      outY: shape.handles[i]?.out.y,
    })),
  );
}

function pathBody(ctx: CanvasRenderingContext2D, body: EdItem): void {
  ctx.beginPath();
  pathOutline(ctx, body.pos, body.rot, outlineOf(body));
}

// A conveyor's tread, the same ticks the game draws round the loop
// (`render/beltTread.ts`) but STANDING STILL: nothing runs in the editor, and a
// pattern pinned at phase 0 is what the SVG snapshot shows too. An arrowhead
// just outside the middle of the longest run says which way it runs, since a
// still tread does not - the one fact about a belt a static picture otherwise
// hides.
//
// And the WHEELS, which the game does not draw at all (an author places wheel
// props at their centres): a thin circle at each wheel's own radius and a dot
// at its centre, as editor marks, so the wheels can be seen and grabbed.
function drawBeltGlyph(ctx: CanvasRenderingContext2D, item: EdItem, worldLine: number): void {
  if (item.shape.kind !== "belt") return;
  const place = (v: Vec2): Vec2 => toWorld(item, v);
  ctx.strokeStyle = BELT_WHEEL;
  ctx.fillStyle = BELT_WHEEL;
  ctx.lineWidth = worldLine;
  ctx.setLineDash([]);
  for (const w of item.shape.wheels) {
    const c = place(w.c);
    ctx.beginPath();
    ctx.arc(c.x, c.y, w.r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(c.x, c.y, worldLine * 2, 0, Math.PI * 2);
    ctx.fill();
  }
  const loop = beltLoopOfShape(item.shape);
  if (!loop) return;
  ctx.strokeStyle = BELT_TREAD;
  ctx.lineWidth = worldLine * 1.5;
  ctx.beginPath();
  for (const { a, b } of beltTreadTicks(loop, 0)) {
    const p = place(a);
    const q = place(b);
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
  }
  ctx.stroke();
  const speed = item.shape.speed;
  if (speed === 0) return;
  // Halfway along the longest run, pointing the way the surface moves along it.
  let run: { from: Vec2; to: Vec2; dir: Vec2; normal: Vec2; length: number } | null = null;
  for (const seg of loop.segments) {
    if (seg.kind === "run" && (run === null || seg.length > run.length)) run = seg;
  }
  if (!run) return;
  const dir = run.dir.mul(Math.sign(speed));
  const mid = run.from.add(run.to).mul(0.5);
  const tip = mid.add(run.normal.mul(BELT_ARROW_LIFT));
  const size = BELT_ARROW_SIZE;
  const back = tip.sub(dir.mul(size));
  const side = new Vec2(-dir.y, dir.x).mul(size * 0.5);
  ctx.fillStyle = BELT_TREAD;
  ctx.beginPath();
  const t = place(tip.add(dir.mul(size * 0.5)));
  const l = place(back.add(side));
  const r = place(back.sub(side));
  ctx.moveTo(t.x, t.y);
  ctx.lineTo(l.x, l.y);
  ctx.lineTo(r.x, r.y);
  ctx.closePath();
  ctx.fill();
}

// A rail's centreline down the middle of the bar, in the steel a hook-proof
// edge wears - the same mark the game draws, so an author sees where the cuff
// will sit and slide. It IS the authored curve, simplified exactly as the build
// simplifies it (`lib/stroke.ts`), so the line on the canvas is the line the
// ring rides. A bar shorter than it is thick is a peg and gets a dot.
function drawRailGlyph(ctx: CanvasRenderingContext2D, item: EdItem, worldLine: number): void {
  // A ROD, a rail through the plane (`lib/rod.ts`): its axis end-on, a steel
  // dot at the centre the cuff closes round - the line a curve's glyph draws,
  // seen down its length.
  if (item.shape.kind === "circle") {
    ctx.fillStyle = IMPERMEABLE_EDGE;
    ctx.beginPath();
    ctx.arc(item.pos.x, item.pos.y, Math.min(item.shape.r * 0.35, 3 * worldLine), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  if (item.shape.kind !== "path") return;
  const line = curveLine(curveNodes(item.shape), item.shape.width).map((p) =>
    item.pos.add(p.rotated(item.rot)),
  );
  const first = line[0];
  if (!first) return;
  ctx.strokeStyle = IMPERMEABLE_EDGE;
  ctx.fillStyle = IMPERMEABLE_EDGE;
  ctx.lineWidth = worldLine;
  ctx.setLineDash([]);
  if (line.length < 2) {
    ctx.beginPath();
    ctx.arc(first.x, first.y, worldLine, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const cap = ctx.lineCap;
  const join = ctx.lineJoin;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  line.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.stroke();
  ctx.lineCap = cap;
  ctx.lineJoin = join;
}

// A camera region's buffer zone: the volume grown by `buffer`, which is where
// the region keeps its grip on the camera. `pathOutlineGrown` owns the geometry
// (square corners for a rect, filleted for a polygon) so what is drawn is
// exactly what `pointInRegion` tests.
export function pathRegionBuffer(
  ctx: CanvasRenderingContext2D,
  body: EdItem,
  buffer: Margin,
): void {
  ctx.beginPath();
  pathOutlineGrown(ctx, body.pos, body.rot, outlineOf(body), buffer);
}

// The buffer a camera region holds by, as `regionBuffer` computes it from the
// saved file - a plain distance, or a rect's per-side set once any side is
// authored, each side falling back to the region's own buffer and then to the
// controller's jitter margin. Null = nothing authored at all, which is drawn as
// nothing: the default margin is 15 cm of hysteresis rather than a reach an
// author placed, and outlining it on every region would say otherwise.
export function cameraBufferMargin(r: EdItem): Margin | null {
  const { buffer, bufferLeft, bufferRight, bufferTop, bufferBottom } = r.cam;
  const perSide =
    r.shape.kind === "rect" &&
    [bufferLeft, bufferRight, bufferTop, bufferBottom].some((s) => s !== null);
  if (buffer === null && !perSide) return null;
  const base = buffer ?? REGION_EXIT_MARGIN;
  if (!perSide) return base;
  return {
    left: bufferLeft ?? base,
    right: bufferRight ?? base,
    top: bufferTop ?? base,
    bottom: bufferBottom ?? base,
  };
}

// Every piece of a compound body accumulated into one path, so it can be filled
// as their union (nonzero) rather than one fill per piece.
function unionPath(ctx: CanvasRenderingContext2D, items: readonly EdItem[]): Path2D {
  const p = makePath(ctx);
  for (const i of items) pathOutlineInto(p, i.pos, i.rot, outlineOf(i));
  return p;
}

// Stroke each piece only where it lies outside every sibling - the compound
// body's real outline. `style` sets the stroke before each piece, so the same
// walk serves the selection halo and the body's own border. Mirrors
// `drawCompoundGeometry` in render/renderer.ts, including why the siblings are
// clipped one at a time: a single even-odd clip keeps the region inside two of
// them, which is exactly where an interior seam sits.
function strokeCompoundOutline(
  ctx: CanvasRenderingContext2D,
  items: readonly EdItem[],
  // Called with the piece about to be stroked, so a style that differs per
  // piece (a hook-proof face among ordinary ones) can say so.
  style: (item: EdItem) => void,
): void {
  const box = bodyBounds(items);
  const pad = 1;
  for (let i = 0; i < items.length; i++) {
    ctx.save();
    // The style first, because the clip below is measured in it: each sibling is
    // grown by a line width so that two pieces which ABUT rather than overlap
    // lose the whole of their shared edge's stroke instead of half of it each,
    // which reads as a hairline crack across a solid body. Same rule and same
    // reason as `drawCompoundGeometry` in render/renderer.ts, where the full
    // account of the arithmetic is.
    style(items[i]!);
    const grow = ctx.lineWidth;
    for (let j = 0; j < items.length; j++) {
      if (i === j) continue;
      const outside = makePath(ctx);
      outside.rect(
        box.min.x - pad,
        box.min.y - pad,
        box.max.x - box.min.x + 2 * pad,
        box.max.y - box.min.y + 2 * pad,
      );
      pathOutlineIntoGrown(outside, items[j]!.pos, items[j]!.rot, outlineOf(items[j]!), grow);
      ctx.clip(outside, "evenodd");
    }
    const own = makePath(ctx);
    pathOutlineInto(own, items[i]!.pos, items[i]!.rot, outlineOf(items[i]!));
    ctx.stroke(own);
    ctx.restore();
  }
}

// The depth handle: an up/down arrow beside the shape, in the gizmo's own blue
// so the two ways of authoring the same axis read as the same axis. Dragging it
// up is toward the camera, which is +z. Its value is the inspector's `z`.
function drawDepthHandle(ctx: CanvasRenderingContext2D, p: Vec2): void {
  const r = HANDLE_SIZE_PX / 2 + 1;
  ctx.strokeStyle = BODY_MEMBER;
  ctx.fillStyle = HANDLE_FILL;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(p.x, p.y, r + 1, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(p.x, p.y - r);
  ctx.lineTo(p.x, p.y + r);
  for (const s of [-1, 1]) {
    ctx.moveTo(p.x - 3, p.y + s * (r - 3));
    ctx.lineTo(p.x, p.y + s * r);
    ctx.lineTo(p.x + 3, p.y + s * (r - 3));
  }
  ctx.stroke();
}

function square(ctx: CanvasRenderingContext2D, p: Vec2): void {
  const s = HANDLE_SIZE_PX;
  ctx.fillStyle = HANDLE_FILL;
  ctx.strokeStyle = HANDLE;
  ctx.lineWidth = 1.5;
  ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
  ctx.strokeRect(p.x - s / 2, p.y - s / 2, s, s);
}

// A vertex that is PICKED, as against merely draggable. Filled in the selection
// orange rather than outlined in it, which is the same distinction the halo
// draws around a selected object: the colour means "an edit applies to this",
// and a hollow handle at every corner already means "you may drag me".
function filledSquare(ctx: CanvasRenderingContext2D, p: Vec2): void {
  const s = HANDLE_SIZE_PX;
  ctx.fillStyle = HANDLE;
  ctx.strokeStyle = HANDLE;
  ctx.lineWidth = 1.5;
  ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
  ctx.strokeRect(p.x - s / 2, p.y - s / 2, s, s);
}

function circleHandle(ctx: CanvasRenderingContext2D, p: Vec2): void {
  ctx.fillStyle = HANDLE_FILL;
  ctx.strokeStyle = HANDLE;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(p.x, p.y, HANDLE_SIZE_PX / 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

// Edge-midpoint handle of a polygon: a small round one against the square
// vertex handles, so the two are told apart by shape and size rather than by
// position along an edge. It carries the same dark fill as every other handle —
// a hollow or dimmed ring vanishes into the selection halo it sits on top of,
// which is the one place these handles always are.
export const MID_HANDLE_RADIUS_PX = 3;
function midHandle(ctx: CanvasRenderingContext2D, p: Vec2): void {
  ctx.fillStyle = HANDLE_FILL;
  ctx.strokeStyle = HANDLE;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(p.x, p.y, MID_HANDLE_RADIUS_PX, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

// A camera path's tangent grip: filled in the camera layer's own violet, so a
// handle reads as belonging to the path rather than to the item's box. Smaller
// than a vertex square for the same reason a polygon's edge midpoints are - the
// nodes are the route and the tangents only shape it.
function tangentHandle(ctx: CanvasRenderingContext2D, p: Vec2): void {
  ctx.fillStyle = CAMERA_REGION_COLOR;
  ctx.strokeStyle = HANDLE;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(p.x, p.y, MID_HANDLE_RADIUS_PX, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

// One-line summary of what a camera region does, drawn above it. Lengths are in
// scene pixels, matching the inspector's fields. A region with nothing authored
// says so rather than showing an empty label.
// One light, as editor furniture. Three marks, and each says a different thing:
//
// - THE REACH, a dashed ring at the item's own radius. This is the field that
//   authors the look - falloff is inverse-square, so where the light ends is
//   where the lit part of the level ends - and it is the one thing about a lamp
//   with a size, so it is drawn as the volume rather than as a number.
// - THE SOURCE, a small burst at the centre, in the light's own colour. It is
//   world-scaled like everything else here, but with a floor in screen terms, so
//   a lamp zoomed away to nothing is still findable and clickable.
// - THE CONE, for a spot: the two edge rays out to the reach, so the aim is read
//   off the canvas rather than out of three numbers in the inspector.
function drawLightGizmo(
  ctx: CanvasRenderingContext2D,
  l: EdItem,
  worldLine: number,
  selected: boolean,
  paint: (color: string) => string,
  // The reach, the wake and the cone on the plane, or the source alone.
  reach = true,
): void {
  if (reach) drawLightReach(ctx, l, worldLine, selected, paint);
  drawLightSource(ctx, l, worldLine, selected);
}

// A light's marks on the gameplay plane: its reach, its wake, a spot's cone.
function drawLightReach(
  ctx: CanvasRenderingContext2D,
  l: EdItem,
  worldLine: number,
  selected: boolean,
  paint: (color: string) => string,
): void {
  const range = l.shape.kind === "circle" ? l.shape.r : 0;
  // A light's reach is a SPHERE, and this is a plan view of one plane through
  // it. What the level actually receives is the circle where that sphere cuts
  // the gameplay plane, which shrinks as the lamp is pulled toward the camera
  // and closes entirely once it is further off the plane than it reaches.
  //
  // Drawing that rather than the authored radius alone is the only feedback `z`
  // has: a light is invisible, so moving one through z changes nothing on the
  // canvas and nothing in the 2D overlay, and the field reads as doing nothing
  // at all until the 3D view is consulted.
  const planeReach = lightPlaneReach(l);
  ctx.beginPath();
  ctx.arc(l.pos.x, l.pos.y, planeReach, 0, Math.PI * 2);
  ctx.fillStyle = paint(hexToRgba(l.color, l.opacity));
  ctx.fill();
  if (selected) {
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = worldLine * 5;
    ctx.stroke();
  }
  // Dashed, like every other volume the player passes through: a light is not
  // geometry and must never read as a wall in a screenshot.
  ctx.strokeStyle = l.color;
  ctx.lineWidth = worldLine * 1.5;
  ctx.setLineDash([6 * PX, 4 * PX]);
  ctx.stroke();
  ctx.setLineDash([]);
  // The authored reach itself, as a fainter outer ring, whenever the lamp is off
  // the plane and the two differ. Without it the ring would shrink as `z` is
  // typed and there would be nothing on screen still saying what `range` is.
  if (planeReach < range - 1e-6) {
    ctx.beginPath();
    ctx.arc(l.pos.x, l.pos.y, range, 0, Math.PI * 2);
    ctx.strokeStyle = l.color;
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = worldLine;
    ctx.setLineDash([2 * PX, 6 * PX]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // THE WAKE, for a waking light: a dashed ring in the light's colour at the
  // distance the ball has to come within to wake it. The trigger is measured
  // on the gameplay plane (see `LightRig`), so this ring is exactly where the
  // ball's centre has to reach - not cut by `z` the way the reach is. Longer
  // dashes than the reach's, so the two rings never read as one.
  if (lightWakes(l)) {
    ctx.beginPath();
    ctx.arc(l.pos.x, l.pos.y, lightTrigger(l), 0, Math.PI * 2);
    ctx.strokeStyle = l.color;
    ctx.globalAlpha = 0.8;
    ctx.lineWidth = worldLine * 1.5;
    ctx.setLineDash([14 * PX, 6 * PX]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  if (l.light.kind === "spot" && planeReach > 0) {
    const aim = Math.atan2(l.light.dir.y, l.light.dir.x);
    const half = (l.light.angle * Math.PI) / 180;
    const range = planeReach;
    // The cone is a 3D one and this is a plan view of the gameplay plane, so
    // what is drawn is its section: correct wherever the aim lies in the plane,
    // and a spot aimed mostly at the camera (`aim z`) is legitimately a small
    // one here. The inspector carries the z; this carries the direction the
    // author is steering by eye.
    ctx.beginPath();
    for (const s of [-1, 1]) {
      ctx.moveTo(l.pos.x, l.pos.y);
      ctx.lineTo(l.pos.x + Math.cos(aim + s * half) * range, l.pos.y + Math.sin(aim + s * half) * range);
    }
    ctx.strokeStyle = l.color;
    ctx.lineWidth = worldLine;
    ctx.setLineDash([4 * PX, 4 * PX]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

// The source burst. Solid, and the one part of a light drawn at full strength:
// everything else about the gizmo is a faint volume, and without a hard mark
// there is nothing to aim a click at.
//
// At the light's own depth (a projected overlay draws it there; head on it is
// the same picture): the reach is where the light meets the plane, but the
// source is where the lamp IS, and a lamp stood off a rock in the Decorations
// workspace is found and clicked there, not on the plane behind it
// (`raycastItems` in editor.ts picks it at the same point).
function drawLightSource(ctx: CanvasRenderingContext2D, l: EdItem, worldLine: number, selected: boolean): void {
  atDepth(ctx, l.light.z);
  const r = Math.max(LIGHT_MARK_SIZE, worldLine * 4);
  if (selected) {
    ctx.beginPath();
    ctx.arc(l.pos.x, l.pos.y, r * 1.6, 0, Math.PI * 2);
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = worldLine * 3;
    ctx.stroke();
  }
  ctx.strokeStyle = l.color;
  ctx.lineWidth = worldLine * 2;
  ctx.beginPath();
  for (let i = 0; i < LIGHT_MARK_RAYS; i++) {
    const a = (i * Math.PI * 2) / LIGHT_MARK_RAYS;
    ctx.moveTo(l.pos.x + Math.cos(a) * r * 0.4, l.pos.y + Math.sin(a) * r * 0.4);
    ctx.lineTo(l.pos.x + Math.cos(a) * r, l.pos.y + Math.sin(a) * r);
  }
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(l.pos.x, l.pos.y, r * 0.35, 0, Math.PI * 2);
  ctx.fillStyle = l.color;
  ctx.fill();
  atDepth(ctx, 0);
}

// Half-size of the source burst in metres, and how many rays it has.
const LIGHT_MARK_SIZE = 0.18;
const LIGHT_MARK_RAYS = 8;

// What a click on a light has to land on: the source burst, and nothing else.
//
// The reach is a READOUT - it is as wide as the room the lamp lights, and on a
// level lit from inside that is most of the level. Picking by it made a lamp a
// transparent sheet over everything it lit: every click meant for a wall inside
// the pool selected the light instead, and two lamps whose pools overlapped made
// the geometry between them unreachable entirely.
//
// So the pick is the icon, which is the one part of the gizmo drawn at full
// strength precisely because there has to be something to aim at. It grows with
// the zoom exactly as the drawn burst does (`worldLine * 4`), so what you can
// hit is always what you can see.
// A MODEL's mark on the plane: a cube in outline on its marker box, turned
// with the item, dashed because it is not geometry. The model itself is drawn
// by the 3D scene; this is where the 2D view has it, and what a click lands on.
function drawModelMark(
  ctx: CanvasRenderingContext2D,
  m: EdItem,
  worldLine: number,
  selected: boolean,
  color = MODEL_MARK_COLOR,
): void {
  const half = m.shape.kind === "rect" ? m.shape.w / 2 : 0.15;
  const back = half * 0.45;
  ctx.save();
  ctx.translate(m.pos.x, m.pos.y);
  ctx.rotate(m.rot);
  ctx.beginPath();
  ctx.rect(-half, -half + back, 2 * half - back, 2 * half - back);
  ctx.moveTo(-half, -half + back);
  ctx.lineTo(-half + back, -half);
  ctx.lineTo(half, -half);
  ctx.lineTo(half, half - back);
  ctx.lineTo(half - back, half);
  ctx.moveTo(half - back, -half + back);
  ctx.lineTo(half, -half);
  if (selected) {
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = worldLine * 5;
    ctx.setLineDash([]);
    ctx.stroke();
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = worldLine * 1.5;
  ctx.setLineDash([worldLine * 4, worldLine * 3]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

// A formation's guide on the plane: each piece it was taken from, in the
// formation's frame placed by the item, dashed in the formation's colour. A
// solid guide has no outline on the plane; the 3D view draws it.
// Where a decoration is drawn in 3D, in the overlay's terms (x, y down, z
// toward the camera): its point on the rock carried through its formation's
// frame. Null when its formation is not there to say.
function decorationPoint(model: EdModel, d: EdItem): { x: number; y: number; z: number } | null {
  const dec = d.decoration;
  if (!dec) return null;
  const f = model.items.find((i) => i.object === "formation" && i.formation?.id === dec.formation);
  if (!f) return null;
  const p = dec.onRock.p;
  const w = new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(itemMatrix(f));
  return { x: w.x, y: -w.y, z: w.z };
}

function drawFormationGuide(ctx: CanvasRenderingContext2D, f: EdItem, worldLine: number, color: string, selected: boolean): void {
  const guide = f.formation?.guide;
  if (guide?.kind !== "collision") return;
  ctx.save();
  ctx.translate(f.pos.x, f.pos.y);
  ctx.rotate(f.rot);
  ctx.beginPath();
  for (const p of guide.pieces) {
    const poly = piecePolygon(p);
    if (!poly) continue;
    poly.forEach((q, k) => (k ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
    ctx.closePath();
  }
  ctx.strokeStyle = color;
  // The selected one's heavier, as the selected solid guide is drawn
  // stronger.
  ctx.lineWidth = worldLine * (selected ? 2.5 : 1.5);
  ctx.setLineDash([worldLine * 6, worldLine * 4]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

export function lightPickRadius(worldLine: number): number {
  return Math.max(LIGHT_MARK_SIZE, worldLine * 4);
}

// How far a light reaches ON THE GAMEPLAY PLANE, in metres.
//
// The authored `range` is the radius of a sphere and the level is a plane
// through it, so the two are only the same for a lamp sitting exactly on the
// plane. A lamp `z` off it cuts a circle of `sqrt(range² - z²)` - and once it is
// further away than it reaches, it lights the plane not at all, which is a
// perfectly reachable authoring mistake and one nothing else would report.
export function lightPlaneReach(l: EdItem): number {
  const range = l.shape.kind === "circle" ? l.shape.r : 0;
  const z = Math.abs(l.light.z);
  return z >= range ? 0 : Math.sqrt(range * range - z * z);
}

// Is this a WAKING light (see `LightObjectData.wake`)? Point-only, like the
// renderer's own rule, so a spot that somehow carries a wake draws none.
export function lightWakes(l: EdItem): boolean {
  return l.object === "light" && l.light.kind === "point" && lightTrigger(l) > 0;
}

// The distance the ball has to come within: the authored `wake`.
export function lightTrigger(l: EdItem): number {
  return l.light.wake;
}

// Where a locked axis pins the camera. Both axes locked is a point, so it draws
// a target there (and a leader from the region, since the point may be outside
// it); one axis locked is a line, drawn across the region's span.
// Metres between the direction arrowheads along an authored path, and how long
// each is. Direction is the design - the lookahead never reverses - so it has to
// be readable without selecting the path first.
const PATH_ARROW_SPACING = 1.5;
const PATH_ARROW_LENGTH = 0.22;

// The rule a path item builds, kept across frames while its saved form is
// unchanged. The rule is what the game builds (`pathDataOf` is the one mapping),
// and it is the key its corridors are cached on (see `pathCorridor`), so
// rebuilding it every frame would re-run the 2 cm flattening AND throw away
// every corridor sweep with it. Keyed by id and checked against the saved form,
// so an edit - a node dragged, a key typed - rebuilds exactly that path.
const pathRules = new Map<number, { key: string; rule: CameraRule & { kind: "path" } }>();

function editorPathRule(item: EdItem): (CameraRule & { kind: "path" }) | null {
  const data = pathDataOf(item);
  const key = JSON.stringify(data);
  const hit = pathRules.get(item.id);
  if (hit?.key === key) return hit.rule;
  const rule = buildCameraRules([], [data])[0];
  if (rule?.kind !== "path") return null;
  pathRules.set(item.id, { key, rule });
  return rule;
}

// A camera path: its corridor, the polyline itself, and the arrowheads that say
// which way it runs.
//
// Nothing is filled. A path that doubles back overlaps its own corridor, so an
// interior tint says more about the switchback than about the path - and unlike
// a region there is no volume for a fill to MEAN, which is the same reason
// `outlineOf` has nothing to answer for one.
function drawCameraPath(
  ctx: CanvasRenderingContext2D,
  item: EdItem,
  worldLine: number,
  selected: boolean,
): void {
  if (item.shape.kind !== "path") return;
  const shape = item.shape;
  // THE FLATTENED CURVE, not the node points: the handles are what shape the
  // route, and drawing the control polygon instead would draw something the
  // camera does not ride. Built as the RULE the game builds (`pathDataOf` is
  // the one mapping), so the polyline, the keys along it and every corridor
  // below are exactly what the controller tests.
  const rule = editorPathRule(item);
  if (!rule) return;
  const world = rule.index.verts;
  // NOT through `paint`. That is the fill switch - it goes fully transparent in
  // the overlay view, where the 3D scene underneath is what shows the level -
  // and every mark here is a STROKE or a glyph on one, the same as a camera
  // region's dashed border. Run through it, the whole path vanished the moment
  // it was deselected in the view the editor opens in.
  const stroke = CAMERA_REGION_COLOR;

  // The corridor at the range: how far off the route the player may be while
  // the path still narrates it. Per axis - the ellipse with the range's
  // semi-axes swept along the route, so it is screen-shaped, and resolved
  // through the keys at every sample, so a range that widens along the route
  // is drawn widening - `pathCorridorSweepInto` owns the geometry, so what is
  // drawn is exactly the zone the controller tests.
  //
  // Swept off the page's thread (`pathCorridorOffThread`): an edit of the path
  // is a new rule, and on a long route its sweeps were most of a second's
  // worth of frames. While the new ones are swept, the path's last corridors
  // are drawn; none at all, for the moment after a level opens.
  const corridor = (kind: CorridorKind): void => {
    const path = pathCorridorOffThread(rule, kind, item.id);
    if (path) ctx.stroke(path);
  };
  ctx.strokeStyle = stroke;
  ctx.lineWidth = worldLine * 1.5;
  ctx.setLineDash([6 * PX, 4 * PX]);
  corridor("range");
  ctx.setLineDash([]);

  // ...and the far edge of the falloff band beyond it: across the band the
  // path's grip fades to nothing, which is a different statement from the
  // corridor and worth seeing while the range and falloff are being tuned
  // against each other.
  if (pathHasBand(rule)) {
    ctx.lineWidth = worldLine;
    ctx.setLineDash([3 * PX, 3 * PX]);
    corridor("band");
    ctx.setLineDash([]);
  }
  // ...and the release boundary, when a buffer is authored. Finer dots and a
  // thinner line, as a region's buffer is drawn: it is the path's reach rather
  // than a second corridor. The buffer grows both semi-axes, which is exactly
  // how `pathRelease` tests it.
  if (item.cam.buffer !== null || shape.keys.some((k) => k.buffer !== null)) {
    ctx.lineWidth = worldLine;
    ctx.setLineDash([2 * PX, 5 * PX]);
    corridor("release");
    ctx.setLineDash([]);
  }

  // The route itself, solid: the corridor is only how far off it the player may
  // stray, and this is the line being authored.
  ctx.beginPath();
  ctx.moveTo(world[0]!.x, world[0]!.y);
  for (const w of world.slice(1)) ctx.lineTo(w.x, w.y);
  if (selected) {
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = worldLine * 5;
    ctx.stroke();
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = worldLine * 2.5;
  ctx.stroke();

  // A KEYED node wears a diamond, selected or not, so where the framing changes
  // along the route can be seen without clicking through every node. Larger
  // than the vertex square drawn over it when the path is selected, so it
  // still shows around the square's edges.
  ctx.fillStyle = stroke;
  shape.keys.forEach((k, i) => {
    const p = shape.verts[i];
    if (!p || !isKeyed(k)) return;
    const w = toWorld(item, p);
    const r = worldLine * PATH_KEY_DIAMOND_PX;
    ctx.beginPath();
    ctx.moveTo(w.x, w.y - r);
    ctx.lineTo(w.x + r, w.y);
    ctx.lineTo(w.x, w.y + r);
    ctx.lineTo(w.x - r, w.y);
    ctx.closePath();
    ctx.fill();
  });

  let carried = PATH_ARROW_SPACING / 2;
  for (let i = 0; i + 1 < world.length; i++) {
    const a = world[i]!;
    const b = world[i + 1]!;
    const len = a.distanceTo(b);
    if (len < 1e-9) continue;
    const dir = b.sub(a).div(len);
    for (let d = carried; d < len; d += PATH_ARROW_SPACING) {
      drawPathArrow(ctx, a.add(dir.mul(d)), dir);
    }
    // Carried across the joint so the spacing is arc length along the whole
    // path rather than restarting at every vertex - a run of short segments
    // would otherwise be solid arrowheads.
    carried = ((carried - len) % PATH_ARROW_SPACING + PATH_ARROW_SPACING) % PATH_ARROW_SPACING;
  }
}

// A minecart track (docs/minecarts.md): the line the carts ride, flattened as
// the game flattens it (`level/tracks.ts`), with the way they travel in
// arrows, a bar where they are sent from and a hooked arrow where they turn
// out of the plane. Strokes only, for the reason a camera path's are.
function drawTrack(ctx: CanvasRenderingContext2D, item: EdItem, worldLine: number, selected: boolean): void {
  if (item.shape.kind !== "path") return;
  const world = flattenPath(pathNodesOf(trackVerts(item)), 0.1).map((p) => toWorld(item, p));
  if (world.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(world[0]!.x, world[0]!.y);
  for (const w of world.slice(1)) ctx.lineTo(w.x, w.y);
  if (selected) {
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = worldLine * 6;
    ctx.stroke();
  }
  ctx.strokeStyle = item.color;
  ctx.lineWidth = worldLine * 3;
  ctx.stroke();

  let carried = PATH_ARROW_SPACING / 2;
  for (let i = 0; i + 1 < world.length; i++) {
    const a = world[i]!;
    const b = world[i + 1]!;
    const len = a.distanceTo(b);
    if (len < 1e-9) continue;
    const dir = b.sub(a).div(len);
    ctx.fillStyle = item.color;
    for (let d = carried; d < len; d += PATH_ARROW_SPACING) drawPathArrow(ctx, a.add(dir.mul(d)), dir);
    carried = ((carried - len) % PATH_ARROW_SPACING + PATH_ARROW_SPACING) % PATH_ARROW_SPACING;
  }

  // The start: a bar across the line, where carts are sent from.
  const s0 = world[0]!;
  const d0 = world[1]!.sub(s0).normalized();
  const n0 = new Vec2(-d0.y, d0.x).mul(worldLine * 12);
  ctx.beginPath();
  ctx.moveTo(s0.x - n0.x, s0.y - n0.y);
  ctx.lineTo(s0.x + n0.x, s0.y + n0.y);
  ctx.strokeStyle = item.color;
  ctx.lineWidth = worldLine * 3;
  ctx.stroke();
  // The end: the turn out of the plane, a short hook bent away from the line.
  const e = world[world.length - 1]!;
  const de = e.sub(world[world.length - 2]!).normalized();
  const ne = new Vec2(-de.y, de.x);
  const r = worldLine * 10;
  // Sampled as a polyline: the overlay's context is the projected one
  // (`projectedCanvas.ts`), which carries lines and arcs but no curves.
  const c = e.add(de.mul(r));
  const tip = c.sub(ne.mul(r));
  ctx.beginPath();
  ctx.moveTo(e.x, e.y);
  for (let k = 1; k <= 8; k++) {
    const t = k / 8;
    const p = e.mul((1 - t) * (1 - t)).add(c.mul(2 * t * (1 - t))).add(tip.mul(t * t));
    ctx.lineTo(p.x, p.y);
  }
  ctx.setLineDash([3 * PX, 3 * PX]);
  ctx.stroke();
  ctx.setLineDash([]);
}

// A track item's nodes as the format writes them, in the item's frame.
function trackVerts(item: EdItem): { x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number }[] {
  if (item.shape.kind !== "path") return [];
  const shape = item.shape;
  return shape.verts.map((v, j) => {
    const h = shape.handles[j];
    return { x: v.x, y: v.y, inX: h?.in.x ?? 0, inY: h?.in.y ?? 0, outX: h?.out.x ?? 0, outY: h?.out.y ?? 0 };
  });
}

// A filled triangle centred at `at`, pointing along the unit vector `dir`.
function drawPathArrow(ctx: CanvasRenderingContext2D, at: Vec2, dir: Vec2): void {
  const side = new Vec2(-dir.y, dir.x).mul(PATH_ARROW_LENGTH * 0.4);
  const tip = at.add(dir.mul(PATH_ARROW_LENGTH / 2));
  const back = at.sub(dir.mul(PATH_ARROW_LENGTH / 2));
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(back.x + side.x, back.y + side.y);
  ctx.lineTo(back.x - side.x, back.y - side.y);
  ctx.closePath();
  ctx.fill();
}

function drawLockMarks(ctx: CanvasRenderingContext2D, r: EdItem, worldLine: number): void {
  const { lockX, lockY } = r.cam;
  if (lockX === null && lockY === null) return;
  const h = halfExtents(r);
  const reach = 0.5; // metres the guide lines overhang the region
  ctx.strokeStyle = CAMERA_LOCK;
  ctx.lineWidth = worldLine * 1.5;
  ctx.setLineDash([4 * PX, 4 * PX]);
  ctx.beginPath();
  if (lockX !== null && lockY !== null) {
    ctx.moveTo(r.pos.x, r.pos.y);
    ctx.lineTo(lockX, lockY);
  } else if (lockX !== null) {
    ctx.moveTo(lockX, r.pos.y - h.y - reach);
    ctx.lineTo(lockX, r.pos.y + h.y + reach);
  } else if (lockY !== null) {
    ctx.moveTo(r.pos.x - h.x - reach, lockY);
    ctx.lineTo(r.pos.x + h.x + reach, lockY);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  if (lockX !== null && lockY !== null) {
    const s = 0.12;
    ctx.beginPath();
    ctx.arc(lockX, lockY, s, 0, Math.PI * 2);
    ctx.moveTo(lockX - s * 1.8, lockY);
    ctx.lineTo(lockX + s * 1.8, lockY);
    ctx.moveTo(lockX, lockY - s * 1.8);
    ctx.lineTo(lockX, lockY + s * 1.8);
    ctx.stroke();
  }
}

// Notes are world-scaled throughout — glyph height, box, arrow line and head all
// live in metres — so an annotation keeps its relationship to the geometry it
// points at instead of swelling over the level as you zoom out.
const NOTE_PADDING = 0.06; // metres between the box edge and its text
const NOTE_LINE_HEIGHT = 1.3; // multiples of the glyph height
const ARROW_LINE_WIDTH = 0.018; // metres
const ARROW_HEAD_LENGTH = 0.12; // metres
const ARROW_HEAD_HALF_WIDTH = 0.055; // metres
const NOTE_EMPTY_PLACEHOLDER = "(empty note)";

// Greedy word wrap against the measured width, honouring explicit newlines. The
// caller has already set the font, since measurement depends on it.
function wrapNoteText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/)) {
      if (!word) continue;
      const candidate = line ? `${line} ${word}` : word;
      // A single word wider than the box still gets its own line — breaking
      // mid-word would mangle an identifier, which is most of what a note names.
      if (line && ctx.measureText(candidate).width > maxWidth) {
        out.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    out.push(line);
  }
  return out;
}

// An arrow note: a shaft from tail to head with a solid head at the +X end. The
// head is clamped to half the arrow so a very short one still reads as an arrow
// rather than a triangle.
function drawArrowNote(ctx: CanvasRenderingContext2D, item: EdItem, selected: boolean): void {
  const { tail, head } = arrowEnds(item);
  const d = head.sub(tail);
  const len = d.length();
  if (len < 1e-6) return;
  const u = d.div(len);
  const n = u.orthogonal();
  const headLen = Math.min(ARROW_HEAD_LENGTH, len * 0.5);
  const headHalf = ARROW_HEAD_HALF_WIDTH * (headLen / ARROW_HEAD_LENGTH);
  const base = head.sub(u.mul(headLen));

  if (selected) {
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = ARROW_LINE_WIDTH * 3;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(tail.x, tail.y);
    ctx.lineTo(head.x, head.y);
    ctx.stroke();
    ctx.lineCap = "butt";
  }
  ctx.strokeStyle = NOTE_COLOR;
  ctx.fillStyle = NOTE_COLOR;
  ctx.lineWidth = ARROW_LINE_WIDTH;
  ctx.beginPath();
  ctx.moveTo(tail.x, tail.y);
  ctx.lineTo(base.x, base.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(head.x, head.y);
  ctx.lineTo(base.x + n.x * headHalf, base.y + n.y * headHalf);
  ctx.lineTo(base.x - n.x * headHalf, base.y - n.y * headHalf);
  ctx.closePath();
  ctx.fill();
}

// A checkpoint marker: the SPAWN MARKER's own glyph - a ring at the avatar
// radius with a crosshair through it - in the notes colour rather than the
// player blue.
//
// The glyph is the spawn's because that is what a checkpoint is (`?checkpoint=`
// moves `player` here), and the colour is the layer's because the level has
// exactly one spawn and a second blue ring would read as a second one. A
// checkpoint is drawn dashed for the same reason every other volume the player
// passes through is: it is not geometry and must never read as a wall.
function drawCheckpoint(
  ctx: CanvasRenderingContext2D,
  item: EdItem,
  worldLine: number,
  selected: boolean,
): void {
  const r = halfExtents(item).x;
  const p = item.pos;
  if (selected) {
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = worldLine * 5;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.strokeStyle = NOTE_COLOR;
  ctx.lineWidth = worldLine * 1.5;
  ctx.setLineDash([6 * PX, 4 * PX]);
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  const tick = r * 1.6;
  ctx.beginPath();
  ctx.moveTo(p.x - tick, p.y);
  ctx.lineTo(p.x + tick, p.y);
  ctx.moveTo(p.x, p.y - tick);
  ctx.lineTo(p.x, p.y + tick);
  ctx.stroke();
}

// A text note's body, LYING ON THE GAMEPLAY PLANE like its box: a fixed size
// in metres and the note's own orientation, so in a turned view it recedes,
// foreshortens and turns with the plane rather than facing the camera at a
// size the view's zoom picks. The box is drawn in the world pass; this fills
// it.
//
// Glyph by glyph: each is placed at its own point of the plane and drawn
// through the plane's local projection there (where a note-height step along
// the note's x and y lands on screen), which is a perspective drawing of the
// text to within a glyph. Head on that projection is the 2D camera's scale,
// so the flat view draws exactly what it always has.
const NOTE_REF_PX = 32; // the font size the glyphs are laid out at
const NOTE_MIN_GLYPH_PX = 3; // smaller on screen than this, a glyph is not drawn
function drawNoteText(ctx: CanvasRenderingContext2D, cam: Camera, item: EdItem, dpr: number): void {
  const size = item.note.size;
  if (size <= 0) return;
  const h = halfExtents(item);
  const empty = item.note.text.trim() === "";
  // Metres per layout pixel.
  const k = size / NOTE_REF_PX;
  const at = (x: number, y: number): Vec2 | null => {
    const p = worldToScreen(cam, toWorld(item, new Vec2(x, y)));
    // `worldToScreen`'s answer for a point behind the eye.
    return Number.isFinite(p.x) && Number.isFinite(p.y) && p.x > -1e8 ? p : null;
  };
  ctx.save();
  ctx.font = `${NOTE_REF_PX}px monospace`;
  ctx.textBaseline = "top";
  ctx.fillStyle = NOTE_COLOR;
  ctx.globalAlpha *= empty ? 0.45 : 1;
  const lines = wrapNoteText(
    ctx,
    empty ? NOTE_EMPTY_PLACEHOLDER : item.note.text,
    Math.max(1, (h.x * 2 - NOTE_PADDING * 2) / k),
  );
  const widths = new Map<string, number>();
  let y = -h.y + NOTE_PADDING;
  for (const line of lines) {
    let advance = 0;
    for (const ch of line) {
      let w = widths.get(ch);
      if (w === undefined) {
        w = ctx.measureText(ch).width;
        widths.set(ch, w);
      }
      const x = -h.x + NOTE_PADDING + advance * k;
      advance += w;
      if (ch === " ") continue;
      const o = at(x, y);
      const ex = at(x + size, y);
      const ey = at(x, y + size);
      if (!o || !ex || !ey || ey.distanceTo(o) < NOTE_MIN_GLYPH_PX) continue;
      // Screen pixels per layout pixel along the note's x and y, here.
      const jx = ex.sub(o).div(NOTE_REF_PX);
      const jy = ey.sub(o).div(NOTE_REF_PX);
      ctx.setTransform(dpr * jx.x, dpr * jx.y, dpr * jy.x, dpr * jy.y, dpr * o.x, dpr * o.y);
      ctx.fillText(ch, 0, 0);
    }
    y += size * NOTE_LINE_HEIGHT;
  }
  ctx.restore();
}

// A zigzag coil centred on `at` and running along `angle`, with a tick at each
// end: the glyph for a spring mounting. Sized in `worldLine` units like every
// other body mark, so it stays one thickness on screen at any zoom.
function drawCoil(
  ctx: CanvasRenderingContext2D,
  at: Vec2,
  angle: number,
  worldLine: number,
): void {
  const half = 7 * worldLine; // reach along the coil's own axis
  const amp = 3 * worldLine; // how far the zigzag swings across it
  const zigs = 6;
  const dir = new Vec2(Math.cos(angle), Math.sin(angle));
  const perp = new Vec2(-dir.y, dir.x);
  ctx.beginPath();
  for (let i = 0; i <= zigs; i++) {
    const t = -half + (2 * half * i) / zigs;
    // Flat at both ends and alternating in between: a coil with a lead-in,
    // rather than a triangle wave that starts mid-swing.
    const a = i === 0 || i === zigs ? 0 : (i % 2 === 0 ? -amp : amp);
    const p = at.add(dir.mul(t)).add(perp.mul(a));
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  }
  ctx.stroke();
  // The end ticks, across the coil: what it is sprung BETWEEN.
  ctx.beginPath();
  for (const end of [-half, half]) {
    const c = at.add(dir.mul(end));
    ctx.moveTo(c.x - perp.x * amp, c.y - perp.y * amp);
    ctx.lineTo(c.x + perp.x * amp, c.y + perp.y * amp);
  }
  ctx.stroke();
}

// Compound-body marks. Every group gets a diamond at its centre of mass - the
// origin its built body will have, and the point it rotates about - and a
// selected one adds spokes to each piece plus a dashed hull, which is what says
// "these are one body" rather than "these shapes happen to overlap".
// `visible` is what may be marked (the members on layers that are drawn);
// `all` is every item in the model, which is what the centre of mass is measured
// over - the diamond is the built body's origin, and hiding a layer may not move
// it.
function drawGroupMarks(
  ctx: CanvasRenderingContext2D,
  model: EdModel,
  visible: readonly EdItem[],
  all: readonly EdItem[],
  selectedIds: ReadonlySet<number>,
  worldLine: number,
): void {
  const bodies = new Set<string>();
  for (const b of visible) bodies.add(b.unit);
  for (const id of bodies) {
    const allMembers = bodyMembers(all, id);
    // How the built body is MOUNTED, from the collision object the body's
    // physics is written from: a pivot's axle or a spring's coil. Drawn for a
    // body of one as well - unlike the compound diamond, neither mounting is
    // visible on the canvas without a mark, and the two shapes look identical.
    const leadCollision = allMembers.find((m) => m.object === "collision");
    if (leadCollision && propsOf(leadCollision).kind === "rigid" && propsOf(leadCollision).pivot) {
      // An authored bearing draws where it was authored - the point the body
      // will actually swing about - and only an unauthored one falls back to
      // the centre of mass, which is what an absent point means at build.
      // `pivotAt` is in the body's frame, so it is resolved through the same
      // `bodyFrameOf` the save writes it against.
      const axle = ((): Vec2 => {
        if (!propsOf(leadCollision).pivotAt) return bodyCentroid(allMembers);
        const f = bodyFrameOf(model, leadCollision.unit);
        return f.pos.add(propsOf(leadCollision).pivotAt!.rotated(f.rot));
      })();
      const ar = 6 * worldLine;
      ctx.strokeStyle = GROUP_MARK;
      ctx.lineWidth = worldLine * 1.5;
      ctx.beginPath();
      ctx.arc(axle.x, axle.y, ar, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(axle.x, axle.y, ar / 3, 0, Math.PI * 2);
      ctx.fillStyle = GROUP_MARK;
      ctx.fill();
    }
    // A spring body's mounting, always, and for the same reason the axle is
    // drawn: being spring-mounted is invisible on the geometry itself, so
    // without a mark a leaf and a crate are the same picture. A coil at the
    // centre of mass - the anchor the body is sprung about and the point the
    // spring force acts through - with its axis along whichever axes are
    // actually sprung, so a body that only bobs vertically LOOKS like one.
    if (leadCollision && propsOf(leadCollision).kind === "rigid" && !propsOf(leadCollision).pivot) {
      const sx = propsOf(leadCollision).springFreqX > 0;
      const sy = propsOf(leadCollision).springFreqY > 0;
      if (sx || sy) {
        const at = bodyCentroid(allMembers);
        ctx.strokeStyle = GROUP_MARK;
        ctx.lineWidth = worldLine * 1.5;
        // Both axes sprung: one diagonal coil rather than two crossed ones,
        // which at this size reads as a scribble.
        drawCoil(ctx, at, sx && sy ? Math.PI / 4 : sx ? 0 : Math.PI / 2, worldLine);
      }
    }
    if (allMembers.length < 2) continue;
    const members = bodyMembers(visible, id);
    const centre = bodyCentroid(bodyMembers(all, id));
    const selected = members.some((m) => selectedIds.has(m.id));
    ctx.strokeStyle = GROUP_MARK;
    if (selected) {
      const box = bodyBounds(members);
      ctx.lineWidth = worldLine * 1.5;
      ctx.setLineDash([6 * PX, 4 * PX]);
      ctx.strokeRect(box.min.x, box.min.y, box.max.x - box.min.x, box.max.y - box.min.y);
      ctx.setLineDash([]);
      ctx.lineWidth = worldLine;
      ctx.beginPath();
      for (const m of members) {
        ctx.moveTo(centre.x, centre.y);
        ctx.lineTo(m.pos.x, m.pos.y);
      }
      ctx.stroke();
    }
    // The centre-of-mass diamond, always: a group has to be identifiable as one
    // without being selected first.
    const r = 5 * worldLine;
    ctx.lineWidth = worldLine * 1.5;
    ctx.beginPath();
    ctx.moveTo(centre.x, centre.y - r);
    ctx.lineTo(centre.x + r, centre.y);
    ctx.lineTo(centre.x, centre.y + r);
    ctx.lineTo(centre.x - r, centre.y);
    ctx.closePath();
    ctx.stroke();
  }
}

// A scripted mover's motion, which is the one thing about a level that is
// invisible on a still canvas: a swinging body and a plain wall are the same
// picture, and so are a platform and the lift it is about to become.
//
// Three marks, one per motion (see `LevelBodyData.swingAmp`, `spinPeriod` and
// `moveNodes`):
//
//   - a PENDULUM gets a ring at its bearing, and the arc its body sweeps drawn
//     through the point of it that reaches furthest - which is the part a player
//     actually meets, and the part an author is placing when they pick an
//     amplitude;
//   - a ROTOR gets the same ring and the same swept radius as a whole CIRCLE,
//     with a barb on it saying which way round it turns - the one half of a
//     rotor a still canvas cannot show, two blades turning opposite ways being
//     the same picture;
//   - a TRAVELLING body gets its route as a polyline with a square at every
//     waypoint, an arrow along the first leg saying which way it sets off, and a
//     ring at the closing leg's midpoint when it is a loop.
//
// Drawn for every mover rather than only for the selected one - what a level
// does while it is running is a fact about the level, and hunting for it one
// click at a time is how a rhythm gets authored twice. The SELECTED body's
// waypoints are drawn as grabbable handles on top, in the selection colour, so
// what can be dragged is what looks draggable.
function drawMoverMarks(
  ctx: CanvasRenderingContext2D,
  model: EdModel,
  visible: readonly EdItem[],
  all: readonly EdItem[],
  selectedBodyIds: ReadonlySet<string>,
  worldLine: number,
  cam: Camera,
  pickedNodes: ReadonlySet<number>,
): void {
  const bodies = new Set<string>();
  for (const b of visible) bodies.add(b.unit);
  for (const id of bodies) {
    const members = bodyMembers(all, id);
    const lead = members.find((m) => m.object === "collision");
    if (!lead || propsOf(lead).kind !== "static") continue;
    const picked = selectedBodyIds.has(id);

    if ((propsOf(lead).swingAmp !== 0 && propsOf(lead).swingPeriod > 0) || propsOf(lead).spinPeriod !== 0) {
      const bearing = bearingOf(model, lead);
      // The arc is drawn at the radius of whatever reaches furthest from the
      // bearing, which is the swept EDGE rather than a circle round the middle,
      // and centred on where the body actually HANGS - the direction from the
      // bearing to its centre of mass. Straight down is only that direction for
      // a body drawn hanging, and a level may perfectly well author one at an
      // angle.
      //
      // `sweptReach` is the panel's own measure, so the circle drawn here and
      // the `cm/frame` the inspector judges it by are the same geometry. Taken
      // off the shapes' CENTRES instead - which is what this did first - a cross
      // drawn round its own axle has every piece centred on the bearing and gets
      // a circle of no radius at all, and an arm-and-plank pendulum's arc is
      // drawn a third short of the edge that actually sweeps it.
      const reach = sweptReach(model, lead, bearing);
      const hang = bodyCentroid(members).sub(bearing);
      ctx.strokeStyle = MOVER_MARK;
      ctx.lineWidth = worldLine * 1.5;
      const ar = 6 * worldLine;
      ctx.beginPath();
      ctx.arc(bearing.x, bearing.y, ar, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(bearing.x, bearing.y, ar / 3, 0, Math.PI * 2);
      ctx.fillStyle = MOVER_MARK;
      ctx.fill();
      if (reach > 0 && propsOf(lead).swingAmp !== 0 && propsOf(lead).swingPeriod > 0) {
        const rest = hang.length() > 1e-9 ? Math.atan2(hang.y, hang.x) : Math.PI / 2;
        ctx.setLineDash([4 * PX, 4 * PX]);
        ctx.lineWidth = worldLine;
        ctx.beginPath();
        ctx.arc(bearing.x, bearing.y, reach, rest - propsOf(lead).swingAmp, rest + propsOf(lead).swingAmp);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      // A ROTOR sweeps the WHOLE circle rather than an arc of it, so its mark is
      // the closed one - drawn at the same swept radius, with a barb at the top
      // of it pointing the way round the period's sign says the body turns. The
      // direction is the half of a rotor that cannot be read off a still canvas
      // at all: two blades turning opposite ways are the same picture.
      if (reach > 0 && propsOf(lead).spinPeriod !== 0) {
        ctx.setLineDash([4 * PX, 4 * PX]);
        ctx.lineWidth = worldLine;
        ctx.beginPath();
        ctx.arc(bearing.x, bearing.y, reach, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        // The barb sits on the circle straight above the bearing and lies along
        // it: the tangent there is horizontal, so which way it points is the
        // whole of what it says. Sized in the same screen-constant `worldLine`
        // every handle uses, so it reads as an arrowhead at any zoom.
        // sign. Screen y runs DOWN, so at the top of the circle a positive
        // rotation carries the surface to the RIGHT, which is the direction the
        // tip points.
        const dir = propsOf(lead).spinPeriod > 0 ? 1 : -1;
        const tx = bearing.x + dir * 8 * worldLine;
        const ty = bearing.y - reach;
        ctx.lineWidth = worldLine * 1.5;
        ctx.beginPath();
        ctx.moveTo(tx - dir * 6 * worldLine, ty - 4 * worldLine);
        ctx.lineTo(tx, ty);
        ctx.lineTo(tx - dir * 6 * worldLine, ty + 4 * worldLine);
        ctx.stroke();
      }
    }

    if (propsOf(lead).route.length < 2) continue;
    // The route as the CURVE it is: the flattened Bezier, which is what the
    // mover rides and what the picks are measured against - the node hull would
    // draw a bowed leg as the chord it is not.
    const curve = routePolyline(model, lead);
    ctx.strokeStyle = MOVER_MARK;
    ctx.lineWidth = worldLine * 1.5;
    ctx.setLineDash([6 * PX, 4 * PX]);
    ctx.beginPath();
    ctx.moveTo(curve[0]!.x, curve[0]!.y);
    for (const p of curve.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.stroke();
    ctx.setLineDash([]);

    const pts = routeWorldPoints(model, lead);

    // Which way it sets off, on the first leg - the only thing that separates a
    // lap from the same lap the other way round. Taken off the curve rather than
    // off the chord, since a bowed first leg leaves in a different direction
    // from the one its nodes suggest.
    const dir = curve[Math.min(1, curve.length - 1)]!.sub(curve[0]!);
    if (dir.length() > 1e-9) {
      const n = dir.normalized();
      const at = curve[0]!.add(n.mul(pts[0]!.distanceTo(pts[1] ?? pts[0]!) * 0.5));
      const t = new Vec2(-n.y, n.x);
      const a = 5 * worldLine;
      ctx.beginPath();
      ctx.moveTo(at.x + n.x * a, at.y + n.y * a);
      ctx.lineTo(at.x - n.x * a + t.x * a * 0.7, at.y - n.y * a + t.y * a * 0.7);
      ctx.lineTo(at.x - n.x * a - t.x * a * 0.7, at.y - n.y * a - t.y * a * 0.7);
      ctx.closePath();
      ctx.fillStyle = MOVER_MARK;
      ctx.fill();
    }

    // The nodes. Zero is the body itself and is drawn as a ring rather than as a
    // square, because it is the one node of the route that is not dragged on its
    // own - moving the body moves it, which is what makes the route ride the
    // thing it belongs to.
    const r = 4 * worldLine;
    ctx.lineWidth = worldLine * 1.5;
    ctx.strokeStyle = picked ? HANDLE : MOVER_MARK;
    ctx.beginPath();
    ctx.arc(pts[0]!.x, pts[0]!.y, r, 0, Math.PI * 2);
    ctx.stroke();
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i]!;
      ctx.beginPath();
      ctx.rect(p.x - r, p.y - r, r * 2, r * 2);
      if (picked) {
        ctx.fillStyle = pickedNodes.has(i) ? HANDLE : HANDLE_FILL;
        ctx.fill();
      }
      ctx.stroke();
    }
    // A KEYED node wears a diamond, selected or not, so where the cart tilts or
    // changes pace can be seen without clicking through every node - the same
    // mark a camera path's keyed nodes wear, and for the same reason.
    ctx.fillStyle = MOVER_MARK;
    propsOf(lead).route.forEach((n, i) => {
      const w = pts[i];
      if (!w || !isRouteKeyed(n)) return;
      const d = worldLine * PATH_KEY_DIAMOND_PX;
      ctx.beginPath();
      ctx.moveTo(w.x, w.y - d);
      ctx.lineTo(w.x + d, w.y);
      ctx.lineTo(w.x, w.y + d);
      ctx.lineTo(w.x - d, w.y);
      ctx.closePath();
      ctx.fill();
    });
    // ...the insert midpoints and the tangent grips, both affordances rather
    // than information: only on the selected body, since drawn on every mover in
    // the level they would be two more rows of dots nobody may click.
    if (!picked) continue;
    ctx.strokeStyle = HANDLE;
    ctx.lineWidth = worldLine;
    for (const m of routeMidpoints(model, lead)) {
      ctx.beginPath();
      ctx.arc(m.x, m.y, r * 0.6, 0, Math.PI * 2);
      ctx.stroke();
    }
    // The grips, each on a leader line from its own node - a round grip against
    // the square nodes, exactly as a camera path draws them.
    ctx.strokeStyle = MOVER_MARK;
    ctx.fillStyle = MOVER_MARK;
    for (const g of routeHandlePoints(cam, model, lead)) {
      const from = pts[g.node];
      if (!from) continue;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(g.pos.x, g.pos.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(g.pos.x, g.pos.y, r * 0.6, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// The midpoint of every leg a node can be inserted into - the legs between
// consecutive nodes, plus the closing leg home on a loop. Exported because the
// press handler picks the same points the canvas drew, and two lists of them
// would be two answers to "what is under the pointer".
//
// The CURVE's own midpoint (`cubicAt` at t = 1/2), not the chord's, because that
// is where the de Casteljau split puts the new node: a grip drawn off the curve
// it inserts into would jump the moment it was clicked.
export function routeMidpoints(model: EdModel, item: EdItem): Vec2[] {
  const frame = bodyFrameOf(model, item.unit);
  const n = propsOf(item).route.length;
  const legs = moveModeCloses(propsOf(item).moveMode) ? n : n - 1;
  const mids: Vec2[] = [];
  for (let i = 0; i < legs; i++) {
    const a = propsOf(item).route[i]!;
    const b = propsOf(item).route[(i + 1) % n]!;
    const mid = cubicAt(a.p, a.p.add(a.out), b.p.add(b.in), b.p, 0.5);
    mids.push(frame.pos.add(mid.rotated(frame.rot)));
  }
  return mids;
}

// The objects of the selected BODY, outlined where they are - which is the only
// thing on the canvas that says what a body is made of while none of its objects
// is selected.
//
// Each piece is outlined on its own rather than as the body's union outline (the
// shape the selection halo takes), because that is the question this answers: how
// many objects there are and where each one is, which a union deliberately hides.
// The objects with no outline of their own get a ring at the mark a click has to
// land on, since a light's own circle is its reach and an anchor has no shape at
// all.
function drawBodyMembers(
  ctx: CanvasRenderingContext2D,
  items: readonly EdItem[],
  bodyIds: ReadonlySet<string>,
  visibleLayers: ReadonlySet<EdLayer>,
  worldLine: number,
): void {
  if (!bodyIds.size) return;
  ctx.strokeStyle = BODY_MEMBER;
  ctx.lineWidth = worldLine * 3;
  for (const i of items) {
    if (!bodyIds.has(i.unit) || !visibleLayers.has(i.layer)) continue;
    // A formation, a decoration or a model has no outline of its own on the
    // plane - its shape is a placeholder at its placement point, which can be
    // anywhere relative to what it draws - so it is said by the scene (the
    // selection highlight on its rock or mesh) and its own mark, not here.
    if (i.object === "formation" || i.object === "decoration" || i.object === "model") continue;
    if (i.object === "light" || i.object === "anchor") {
      // Round a light's source, at its depth (`drawLightGizmo`).
      if (i.object === "light") atDepth(ctx, i.light.z);
      ctx.beginPath();
      ctx.arc(i.pos.x, i.pos.y, lightPickRadius(worldLine) * 1.6, 0, Math.PI * 2);
      ctx.stroke();
      atDepth(ctx, 0);
      continue;
    }
    pathBody(ctx, i);
    ctx.stroke();
  }
}

export function drawEditor(
  ctx: CanvasRenderingContext2D,
  dpr: number,
  w: number,
  h: number,
  cam: Camera,
  model: EdModel,
  selectedIds: ReadonlySet<number>,
  marquee: { min: Vec2; max: Vec2; window: boolean } | null = null,
  visibleLayers: ReadonlySet<EdLayer> = new Set<EdLayer>(ED_LAYERS),
  // A polygon being clicked out: the vertices placed so far plus where the
  // pointer is, so the outline is visible while it is being drawn rather than
  // only once it closes.
  polyDraft: { kind: "poly" | "path" | "shelter" | "track"; verts: readonly Vec2[]; cursor: Vec2 } | null = null,
  // Chains carry their own selection (see `selectedChainIds` in editor.ts).
  selectedChainIds: ReadonlySet<number> = new Set<number>(),
  // A chain being strung out: where it started and the knots it has been tied
  // to so far (`path`), where the pointer is, plus whether it is currently over
  // a body it could land on - so the gesture says in advance whether releasing
  // will make a chain or drop it.
  chainDraft: { path: Vec2[]; to: Vec2; valid: boolean } | null = null,
  // Vines carry their own selection too, and their own draft. "hang" is a vine
  // being pulled out DOWNWARD from the body it is anchored to - an anchor and a
  // length rather than two points; "attach" is a tip being Shift-dragged toward
  // a second anchor, which reads like a chain draft: where it started, where
  // the pointer is, and whether releasing there would attach.
  selectedVineIds: ReadonlySet<number> = new Set<number>(),
  vineDraft:
    | { kind: "hang"; from: Vec2; length: number; valid: boolean }
    | { kind: "attach"; from: Vec2; to: Vec2; valid: boolean }
    | null = null,
  // How much of the scene this canvas is responsible for drawing.
  //
  // "fill" is the editor as it has always been: every item filled and stroked,
  // on the training-grid backdrop.
  //
  // With a 3D scene underneath, what an item IS is already drawn there, so the
  // overlay's job changes: "outline" drops the backdrop and every fill and draws
  // the collision boundaries, the handles and the marquee alone, so the geometry
  // below stays visible through the thing describing it.
  //
  // The scene-only third state of the editor's view toggle needs nothing here -
  // it simply does not call this - which is why there are two values and not
  // three.
  layers: "fill" | "outline" = "fill",
  // The bodies selected as BODIES (see `selectedBodyIds` in editor.ts). Their
  // objects are outlined rather than haloed: the body is what is selected, and
  // nothing an edit reaches may wear the selection colour.
  selectedBodyIds: ReadonlySet<string> = new Set<string>(),
  // Which of the selected shape's VERTICES are picked out (see `selectedVerts`
  // in editor.ts). They are drawn as filled squares against the hollow ones, so
  // what an edit applies to is legible at the corner itself rather than only in
  // the panel - the same thing the selection halo says about a whole object.
  selectedVerts: ReadonlySet<number> = new Set<number>(),
  // Where sprung bodies actually REST (see `settledGhosts` in model.ts):
  // dashed outlines at the settled pose, so a leaf's droop and a branch's hang
  // are visible while the authored pose is what is being edited. Cached by the
  // caller per model revision - the list is a full level build.
  settleGhosts: readonly SettleGhost[] = [],
  // A wrap point being pulled out of a chain (see `chainWrapOut` in
  // editor.ts): the whole route with the new point in it, and whether it is
  // over a body it could land on.
  wrapDraft: { path: readonly Vec2[]; valid: boolean } | null = null,
  // ...and which of the selected body's ROUTE nodes are picked (see `routeSel`
  // in editor.ts), drawn the same way and for the same reason: a keyed node is
  // where the cart tilts or changes pace, and which of them an edit applies to
  // has to be legible on the route rather than only in the panel.
  selectedRouteNodes: ReadonlySet<number> = new Set<number>(),
  // The corner a move is snapping to the grid (see `moveSnapPoint` in
  // model.ts), marked while the drag is live so it is plain which corner of
  // which piece is being lined up.
  snapPoint: Vec2 | null = null,
  // Berry vines (see `berryDraw` / `selectedBerry` in editor.ts): the berry
  // picked out of a vine, which wears the selection and shows the handle its
  // root slides along the vine by, and a berry being dragged off a vine - its
  // root on the cord, the pointer, and whether releasing makes a berry.
  berries: {
    selected: { vineId: number; index: number } | null;
    draft: { root: Vec2; to: Vec2; radius: number; valid: boolean } | null;
  } = { selected: null, draft: null },
  // A root branch being drawn (`rootDraft` in editor.ts): its nodes and their
  // handles so far, where the pointer is, the widths it will taper between,
  // and the junction on its parent if it grows out of one.
  rootDraft: {
    verts: readonly Vec2[];
    handles: readonly { in: Vec2; out: Vec2 }[];
    cursor: Vec2;
    width: number;
    tip: number;
    from: Vec2 | null;
  } | null = null,
  // The Formations workspace's guides (docs/editor.md, "Guides and rocks"):
  // which formations' collision guides are drawn, selected or not, and each
  // one's own colour. Null elsewhere: a guide only while its formation or
  // body is selected, in the formation mark colour.
  formationGuides: { shown: (f: EdItem) => boolean; color: (f: EdItem) => string } | null = null,
  // A knife being drawn (the Cut tool, `cutDraft` in editor.ts): its line,
  // the pieces it would leave (so what a click will do is seen before it is
  // done), and whether its end has landed on a corner.
  cutDraft: { from: Vec2; to: Vec2; pieces: readonly (readonly Vec2[])[]; corner: boolean } | null = null,
  // Whether the spawn is drawn: not over an open prefab, which has none.
  spawnShown = true,
  // Whose reach (and a spot's cone) is drawn on the plane: every light's in
  // 2D, where the plane is what is being lit; only the selected's in the 3D
  // workspaces, where a 6 m ring on the plane seen from the side sweeps across
  // every rock and says nothing about the light the author is not working on.
  lightReach: "all" | "selected" = "all",
): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // The backdrop is the editor's own paper. With a 3D scene underneath, this
  // canvas is a transparent sheet over it and painting paper on it would hide
  // the level.
  if (layers === "fill") drawTrainingGrid(ctx, cam, w, h);
  else ctx.clearRect(0, 0, w, h); // in CSS pixels: the transform above carries the DPR

  // Every fill goes through this. In outline mode it turns each of them fully
  // transparent rather than each call site growing a branch: the strokes, the
  // glyph lattices and the even-odd cutouts are all still computed and still
  // land exactly where they did, so nothing about the drawing can drift between
  // the two modes - only whether the paint is opaque.
  const paint = (color: string): string => (layers === "fill" ? color : "rgba(0,0,0,0)");

  ctx.save();
  // World metres from here: the head-on transform, or each point carried
  // through the 3D view when the overlay is drawn turned (projectedCanvas.ts).
  beginWorld(ctx, cam, w, h);
  const scale = cam.zoom * PIXELS_PER_METER;

  const worldLine = 1 / scale;
  // Every visible layer draws at full strength, whether or not it is the one
  // being edited: a dimmed layer is harder to read against the geometry it
  // annotates, and the toolbar's layer list already says which one a click
  // will hit. Visibility is the control for getting a layer out of the way.
  // Hook-only anchors first: they are background the player passes through, and
  // the game draws them behind solid geometry too. `sort` is stable, so the
  // authored order is preserved within each group.
  // A camera PATH is excluded: this pass fills and strokes a closed outline, and
  // an open polyline has none - `outlineOf` can only answer its bounding box,
  // which is a rectangle that is not the thing. It is drawn by `drawCameraPath`
  // in the camera pass instead. Camera REGIONS and notes stay in, because they
  // are closed shapes and this is where their fill has always come from.
  //
  // A SCENE path stays in too, and it is the reason this is a layer test rather
  // than a shape one: a curve on the scene layer is a BAR, `outlineOf` answers
  // the stroke that tiles it, and it is filled and stroked exactly as the shape
  // it builds as - which is what an author has to see to place a rail at all.
  //
  // A CHECKPOINT is excluded for the same reason the camera path is: its box is
  // a pick area rather than a shape (see `checkpointBox`), so filling and haloing
  // it draws a square that means nothing round a marker that is a ring. It is
  // drawn, selection and all, by `drawCheckpoint` in the notes pass.
  const geometry = model.items.filter(
    (i) =>
      i.object === "collision" &&
      // Each on its OWN layer's visibility: a note's box or a camera region is
      // a collision-shaped item too, and gating the lot on the scene layer
      // left them drawn with their layer hidden.
      visibleLayers.has(i.layer) &&
      !(i.shape.kind === "path" && i.layer !== "scene") &&
      !isCheckpointNote(i),
  );
  const ordered = [...geometry].sort((a, b) => Number(!propsOf(a).passable) - Number(!propsOf(b).passable));
  // Compound bodies draw as one object rather than as their pieces - union fill,
  // and a border only where a piece is not covered by a sibling. Drawn piece by
  // piece instead, the overlaps fill twice (a darker patch) and the joins get a
  // border each (a crack across a solid wall), neither of which is in the level.
  // Hook-only bodies keep the per-shape path: their fill is a grate lattice
  // punched out of each piece, which has no union form.
  const drawnAsBody = new Set<number>();
  for (const body of ordered) {
    if (propsOf(body).passable || drawnAsBody.has(body.id)) continue;
    const members = bodyMembers(ordered, body.unit).filter((m) => !propsOf(m).passable);
    if (members.length < 2) continue;
    for (const m of members) drawnAsBody.add(m.id);
    const union = unionPath(ctx, members);
    ctx.fillStyle = paint(hexToRgba(body.color, body.opacity));
    ctx.fill(union);
    // THE HALO IS ROUND WHAT IS SELECTED, not round the body it is in. Alt+click
    // picks one piece of a compound body out precisely so that piece can be
    // edited on its own, and haloing the whole body says the edit applies to all
    // of it - which for a numeric field or a delete is exactly what it would not.
    //
    // Clipped against the SELECTED pieces rather than against every member, so
    // the rule holds at both ends: one piece selected shows its own full outline,
    // seam edge included, because that outline is what the piece IS; the whole
    // body selected shows the body's outline with no seams drawn across it,
    // which is the same answer the border below gives.
    const haloed = members.filter((m) => selectedIds.has(m.id));
    if (haloed.length) {
      strokeCompoundOutline(ctx, haloed, () => {
        ctx.strokeStyle = SELECT;
        ctx.lineWidth = worldLine * 5;
        ctx.setLineDash([]);
      });
    }
    // Breakable: the body's own mark, under the per-piece borders below (see
    // `BREAK_EDGE`). Round the whole body, because that is what breaks.
    if (propsOf(body).breakForce > 0) {
      strokeCompoundOutline(ctx, members, () => {
        ctx.strokeStyle = BREAK_EDGE;
        ctx.lineWidth = worldLine * BREAK_HALO;
        ctx.setLineDash(BREAK_DASH);
      });
      ctx.setLineDash([]);
    }
    // The border is per PIECE, because hook-proof is: a compound wall may be
    // attachable on the ledge the player aims at and repel the hook everywhere
    // else, and one border for the body would draw only one of those.
    strokeCompoundOutline(ctx, members, (m) => {
      if (m.impermeable) {
        ctx.strokeStyle = IMPERMEABLE_EDGE;
        ctx.lineWidth = worldLine * 2;
        ctx.setLineDash([5 * PX, 3 * PX]);
      } else if (m.viscosity > 0) {
        // Mud: dash-dot ochre, as in game.
        ctx.strokeStyle = VISCOUS_EDGE;
        ctx.lineWidth = worldLine * 2;
        ctx.setLineDash(VISCOUS_DASH);
      } else if (m.mask !== MASK_ALL) {
        // Something passes through this piece - the player, the hook, the
        // chain, or any mix of them: dotted, the mark hook-only bodies wear,
        // which are passed through by everything.
        ctx.strokeStyle = body.color;
        ctx.lineWidth = worldLine;
        ctx.setLineDash([PX, 2 * PX]);
      } else {
        ctx.strokeStyle = body.color;
        ctx.lineWidth = worldLine;
        ctx.setLineDash([]);
      }
    });
    ctx.setLineDash([]);
    for (const m of members) if (m.rail) drawRailGlyph(ctx, m, worldLine);
    for (const m of members) drawBeltGlyph(ctx, m, worldLine);
  }
  for (const body of ordered) {
    if (drawnAsBody.has(body.id)) continue;
    // Areas fill with their glyph cut out of them — the same calls the game
    // makes, so authoring shows exactly what play shows.
    if (propsOf(body).kind === "force") {
      fillForceArea(
        ctx,
        body.pos,
        body.rot,
        outlineOf(body),
        propsOf(body).force,
        paint(hexToRgba(body.color, body.opacity)),
      );
    } else if (propsOf(body).kind === "water") {
      fillWaterArea(
        ctx,
        body.pos,
        body.rot,
        outlineOf(body),
        propsOf(body).flow,
        paint(hexToRgba(body.color, body.opacity)),
      );
    } else if (propsOf(body).kind === "killzone") {
      fillKillZone(
        ctx,
        body.pos,
        body.rot,
        outlineOf(body),
        paint(hexToRgba(body.color, body.opacity)),
      );
    } else if (propsOf(body).kind === "finish") {
      fillFinish(
        ctx,
        body.pos,
        body.rot,
        outlineOf(body),
        paint(hexToRgba(body.color, body.opacity)),
      );
    } else if (propsOf(body).passable) {
      // Hook-only scenery: the same grate mesh the game punches through it.
      fillAnchor(
        ctx,
        body.pos,
        body.rot,
        outlineOf(body),
        paint(hexToRgba(body.color, body.opacity)),
      );
    } else {
      pathBody(ctx, body);
      ctx.fillStyle = paint(hexToRgba(body.color, body.opacity));
      ctx.fill();
    }
    pathBody(ctx, body);
    if (selectedIds.has(body.id)) {
      // Selection halo, drawn *under* the body's own border so an
      // impermeable's dashed steel edge stays readable while selected.
      ctx.strokeStyle = SELECT;
      ctx.lineWidth = worldLine * 5;
      ctx.stroke();
    }
    if (propsOf(body).breakForce > 0 && body.object === "collision") {
      // Breakable: a broken red fringe under whatever border the piece draws
      // (see `BREAK_EDGE`), since breaking is the BODY's property and the
      // borders below are the piece's.
      ctx.strokeStyle = BREAK_EDGE;
      ctx.lineWidth = worldLine * BREAK_HALO;
      ctx.setLineDash(BREAK_DASH);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (body.impermeable) {
      // Hook-proof: dashed steel border so it's distinct from a plain static
      // (matches the in-game render).
      ctx.strokeStyle = IMPERMEABLE_EDGE;
      ctx.lineWidth = worldLine * 2;
      ctx.setLineDash([5 * PX, 3 * PX]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (body.viscosity > 0 && body.object === "collision") {
      // Viscous: dash-dot ochre border, as in game - mud the cuff creeps
      // through rather than a face that holds it.
      ctx.strokeStyle = VISCOUS_EDGE;
      ctx.lineWidth = worldLine * 2;
      ctx.setLineDash(VISCOUS_DASH);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (propsOf(body).passable || body.mask !== MASK_ALL) {
      // Hook-only: dotted edge, as in game — nothing about it reads as solid.
      // A piece something passes through wears the same mark, for the same
      // reason: whatever it is, it is not in everything's way.
      ctx.strokeStyle = body.color;
      ctx.lineWidth = worldLine;
      ctx.setLineDash([PX, 2 * PX]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = body.color; // border fully opaque
      ctx.lineWidth = worldLine;
      ctx.stroke();
    }
    if (body.rail && body.object === "collision") drawRailGlyph(ctx, body, worldLine);
    drawBeltGlyph(ctx, body, worldLine);
  }

  // Compound-body marks, over the geometry they describe. A group is one body,
  // and nothing about the drawn shapes says so on their own - they are simply
  // several shapes touching - so the marks are what make the seam rule visible
  // while a level is being laid out. Only the VISIBLE members are marked, so
  // hiding a layer really does take it out of the picture; the diamond stays
  // put whatever is hidden, since it is the shapes' centre of mass alone.
  const markable = visibleLayers.has("scene") ? geometry : [];
  drawGroupMarks(ctx, model, markable, model.items, selectedIds, worldLine);

  // ...and how the level DRIVES a body: a pendulum's arc and a platform's route.
  drawMoverMarks(ctx, model, markable, model.items, selectedBodyIds, worldLine, cam, selectedRouteNodes);

  // Where a sprung body actually rests, as a dashed outline of its collision
  // shapes at the settled pose. The authored outline stays what is drawn and
  // edited - it is the spring's anchor and the torsion spring's rest angle -
  // and the ghost is what says where the body will stand when the level opens,
  // which nothing else on this canvas can (the build spawns bodies settled, so
  // in a 3D view the scene below already stands there; this is the 2D view's
  // only account of it, and in a 3D view it ties the drawn model back to the
  // outline it belongs to).
  if (visibleLayers.has("scene") && settleGhosts.length) {
    ctx.save();
    ctx.strokeStyle = GROUP_MARK;
    ctx.lineWidth = worldLine * 1.5;
    ctx.setLineDash([6 * worldLine, 4 * worldLine]);
    for (const g of settleGhosts) {
      for (const m of bodyMembers(model.items, g.unit)) {
        if (m.object !== "collision") continue;
        const pos = g.about.add(m.pos.sub(g.about).rotated(g.drot)).add(g.dpos);
        ctx.beginPath();
        pathOutline(ctx, pos, m.rot + g.drot, outlineOf(m));
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Chains over the bodies they hold. Drawn STRAIGHT, because that is what the
  // solver renders: a chain's span is a straight line between wrap nodes, and
  // drawing a guessed sag here would be a drawing of something the level does
  // not contain.
  if (visibleLayers.has("scene")) {
    const traceRoute = (path: readonly Vec2[]): void => {
      ctx.beginPath();
      ctx.moveTo(path[0]!.x, path[0]!.y);
      for (let i = 1; i < path.length; i++) ctx.lineTo(path[i]!.x, path[i]!.y);
    };
    for (const c of model.chains) {
      // The route: end, wrap points, end. Straight between them, which is what
      // the solver's spans are.
      const path = chainPath(model, c);
      if (!path) continue;
      const selected = selectedChainIds.has(c.id);
      if (selected) {
        ctx.strokeStyle = SELECT;
        ctx.lineWidth = worldLine * 5;
        traceRoute(path);
        ctx.stroke();
      }
      // A rope-look chain with no colour of its own in the rope's (as a rope
      // vine is drawn, `ChainData.look`).
      const color = c.color ?? (c.look === "rope" ? ROPE_COLOR : CHAIN_DEFAULT_COLOR);
      ctx.strokeStyle = color;
      ctx.lineWidth = worldLine * (c.look === "rope" ? 3 : 2);
      // Chains are drawn broken, the same way every editor marks a thing that is
      // there but cannot be touched: a chain hangs behind the level and passes
      // through it, the player and the hook (see `SceneChain`). A chain the
      // cuff threads onto (`ChainData.ring`) is one the hook DOES touch, and is
      // drawn whole. The anchor rings stay solid - those are still real,
      // editable points.
      if (c.ring === "none" || isTiedChain(c)) ctx.setLineDash([7 * worldLine, 5 * worldLine]);
      traceRoute(path);
      ctx.stroke();
      ctx.setLineDash([]);
      // A ring at each anchor: the chain is pinned to a point on a body, and the
      // point is what an author places, so it has to be findable under the fill.
      // A wrap point is a HOLLOW ring - the chain bends around it rather than
      // being tied to it, and the two must read differently at a glance. A
      // tied chain's knots are tied to their bodies, so they are filled like
      // the ends, smaller.
      ctx.fillStyle = color;
      for (const p of [path[0]!, path[path.length - 1]!]) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, CHAIN_ANCHOR_R_PX * worldLine, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.lineWidth = worldLine * 1.5;
      const tied = isTiedChain(c);
      for (let i = 1; i < path.length - 1; i++) {
        const p = path[i]!;
        ctx.beginPath();
        ctx.arc(p.x, p.y, CHAIN_ANCHOR_R_PX * worldLine * (tied ? 0.6 : 1), 0, Math.PI * 2);
        if (tied) ctx.fill();
        else ctx.stroke();
      }
    }
    // A wrap point being pulled out: the route as it would be, dashed as a
    // chain is while it is over a body it can land on, and dotted in the
    // selection colour while it has nowhere to land.
    if (wrapDraft) {
      ctx.strokeStyle = wrapDraft.valid ? CHAIN_DEFAULT_COLOR : SELECT;
      ctx.lineWidth = worldLine * 2;
      ctx.setLineDash(wrapDraft.valid ? [7 * worldLine, 5 * worldLine] : [3 * worldLine, 3 * worldLine]);
      traceRoute(wrapDraft.path);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // Vines, drawn at their straight-down REST POSE for the same reason a chain is
  // drawn straight: where a vine actually hangs is the solver's answer, and a
  // guess at it would be a drawing of something the level does not contain.
  // Solid rather than dashed - unlike a chain, a vine IS a run of bodies the
  // hook can catch, so it is not a thing that is only there to look at.
  //
  // The CORD is drawn here only with the fills, because with a scene underneath
  // the scene draws the vine itself (`render3d/vineVisual.ts`) and this would be
  // the same cord painted flat over the top of it. What the overlay keeps in
  // both is the anchor mark and the selection, which are editor chrome.
  if (visibleLayers.has("scene")) {
    const tracePath = (path: readonly Vec2[]): void => {
      ctx.beginPath();
      ctx.moveTo(path[0]!.x, path[0]!.y);
      for (let i = 1; i < path.length; i++) ctx.lineTo(path[i]!.x, path[i]!.y);
      ctx.stroke();
    };
    for (const v of model.vines) {
      // Straight down for a hanging vine, the resting catenary for a span (see
      // `vineRestPath`).
      const path = vineRestPath(model, v);
      if (!path) continue;
      if (selectedVineIds.has(v.id)) {
        ctx.strokeStyle = SELECT;
        ctx.lineWidth = worldLine * 6;
        tracePath(path);
      }
      const rope = v.braidSeed !== null && v.rope;
      const color = v.color ?? (rope ? ROPE_COLOR : VINE_DEFAULT_COLOR);
      if (layers === "fill" && v.starberry) {
        // A berry vine is drawn as the canvas renderer draws it, berries and
        // all, at rest.
        const settings = v.starberry;
        drawStarberry(ctx, {
          color: v.color,
          braidSeed: v.braidSeed,
          starberry: settings,
          path: (_alpha, out) => {
            out.length = 0;
            out.push(...path);
          },
        }, 1);
      } else if (layers === "fill") {
        ctx.strokeStyle = color;
        ctx.lineWidth = worldLine * (v.braidSeed !== null ? 2 : 3);
        tracePath(path);
        // Dashed down the middle: green for a braided vine, pale for a rope.
        if (v.braidSeed !== null) {
          ctx.strokeStyle = rope ? "#ead3a4" : "#8eaa68";
          ctx.lineWidth = worldLine;
          ctx.setLineDash([worldLine * 3, worldLine * 3]);
          tracePath(path);
          ctx.setLineDash([]);
        }
      }
      // An anchor mark at each bolted end: one for a hanging vine, both for a
      // span.
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(path[0]!.x, path[0]!.y, CHAIN_ANCHOR_R_PX * worldLine, 0, Math.PI * 2);
      ctx.fill();
      if (v.anchor2 !== null) {
        const end = path[path.length - 1]!;
        ctx.beginPath();
        ctx.arc(end.x, end.y, CHAIN_ANCHOR_R_PX * worldLine, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // The vine being pulled out - or the tip being carried toward a second
  // anchor. Dashed until releasing would build (or attach) something, so the
  // gesture says in advance what letting go will do.
  if (vineDraft) {
    ctx.strokeStyle = vineDraft.valid ? VINE_DEFAULT_COLOR : SELECT;
    ctx.lineWidth = worldLine * 3;
    if (!vineDraft.valid) ctx.setLineDash([6 * PX, 4 * PX]);
    ctx.beginPath();
    ctx.moveTo(vineDraft.from.x, vineDraft.from.y);
    if (vineDraft.kind === "hang") {
      ctx.lineTo(vineDraft.from.x, vineDraft.from.y + vineDraft.length);
    } else {
      ctx.lineTo(vineDraft.to.x, vineDraft.to.y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // The chain being strung out, if any: dashed while it has nowhere to land,
  // solid the moment it is over a body it can attach to.
  if (chainDraft) {
    const path = chainDraft.path;
    // The knotted part is settled and drawn solid; the live span to the pointer
    // says whether it could land.
    ctx.strokeStyle = CHAIN_DEFAULT_COLOR;
    ctx.lineWidth = worldLine * 2;
    if (path.length > 1) {
      ctx.beginPath();
      ctx.moveTo(path[0]!.x, path[0]!.y);
      for (let i = 1; i < path.length; i++) ctx.lineTo(path[i]!.x, path[i]!.y);
      ctx.stroke();
      ctx.fillStyle = CHAIN_DEFAULT_COLOR;
      for (let i = 1; i < path.length; i++) {
        ctx.beginPath();
        ctx.arc(path[i]!.x, path[i]!.y, CHAIN_ANCHOR_R_PX * worldLine * 0.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    const last = path[path.length - 1]!;
    ctx.strokeStyle = chainDraft.valid ? CHAIN_DEFAULT_COLOR : SELECT;
    if (!chainDraft.valid) ctx.setLineDash([6 * PX, 4 * PX]);
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(chainDraft.to.x, chainDraft.to.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Shelters above the geometry they darken, under the camera's annotations:
  // a shade over the wall's outline, the outline dashed (a wall nobody sees,
  // not a solid), and dotted where the wall's SHADOW lands on the play plane -
  // offset along the sun's travel by its distance in front
  // (`shelterShadowOffset`), which is the line the sun actually stops at and
  // what a wall is placed by. The light itself is the 3D views'.
  //
  // MULTIPLIED, because a shade only ever takes light away: laid over as
  // paint, the wash lifted a dark body inside the shelter toward its own slate.
  // And over a 3D scene ("outline") there is none: the scene IS the shelter's
  // light, and this canvas is a transparent sheet over it, where a multiply
  // has nothing beneath it to darken and would paint the slate on instead.
  // Minecart tracks, over the geometry their rails are drawn on.
  if (visibleLayers.has("scene")) {
    for (const t of model.items) if (t.object === "track") drawTrack(ctx, t, worldLine, selectedIds.has(t.id));
  }
  const shelterItems = visibleLayers.has("scene") ? model.items.filter((i) => i.object === "shelter") : [];
  const env = environmentOfModel(model);
  const sun =
    (env?.sunIntensity ?? DEFAULT_SUN_INTENSITY) > 0
      ? { x: env?.sunX ?? DEFAULT_SUN_DIR.x, y: env?.sunY ?? DEFAULT_SUN_DIR.y, z: env?.sunZ ?? DEFAULT_SUN_DIR.z }
      : null;
  for (const s of shelterItems) {
    const off = shelterShadowOffset(s.shelter.front ?? DEFAULT_SHELTER_FRONT, sun);
    if (!off) continue;
    ctx.save();
    ctx.translate(off.x, off.y);
    pathBody(ctx, s);
    ctx.restore();
    ctx.strokeStyle = SHELTER_COLOR;
    ctx.lineWidth = worldLine;
    ctx.setLineDash([1.5 * PX, 3 * PX]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (layers === "fill") {
    const op = ctx.globalCompositeOperation;
    ctx.globalCompositeOperation = "multiply";
    for (const s of shelterItems) {
      pathBody(ctx, s);
      ctx.fillStyle = paint(hexToRgba(SHELTER_COLOR, s.opacity));
      ctx.fill();
    }
    ctx.globalCompositeOperation = op;
  }
  for (const s of shelterItems) {
    pathBody(ctx, s);
    if (selectedIds.has(s.id)) {
      ctx.strokeStyle = SELECT;
      ctx.lineWidth = worldLine * 5;
      ctx.stroke();
    }
    ctx.strokeStyle = SHELTER_COLOR;
    ctx.lineWidth = worldLine * 1.5;
    ctx.setLineDash([6 * PX, 4 * PX]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Fog regions: a region with a thickness is the BOX of air it holds (the
  // Decorations workspace's, moved and sized with the gizmo): its outline on
  // its front face and its back, the edges between them, and the falloff's
  // inner outline on the front face; one with none, air through every depth,
  // is its outline on the plane as before.
  if (visibleLayers.has("scene")) for (const region of model.items.filter((i) => i.object === "fog")) {
    const selected = selectedIds.has(region.id);
    const span = fogAirSpan({ z: region.fog.z ?? undefined, thickness: region.fog.thickness ?? undefined });
    const front = span.startZ ?? 0;
    ctx.strokeStyle = selected ? SELECT : FOG_REGION_COLOR;
    const outlineAt = (z: number, width: number, dash: number[]): void => {
      ctx.save();
      atDepth(ctx, z);
      pathBody(ctx, region);
      ctx.lineWidth = worldLine * width;
      ctx.setLineDash(dash);
      ctx.stroke();
      ctx.setLineDash([]);
      atDepth(ctx, 0);
      ctx.restore();
    };
    outlineAt(front, selected ? 2.5 : 1.5, []);
    if (span.endZ !== null) {
      outlineAt(span.endZ, selected ? 2 : 1.2, []);
      // The four edges from the front face to the back: a rectangle's
      // corners, a circle's quarter points.
      const s = region.shape;
      const local = s.kind === "rect"
        ? [[-s.w / 2, -s.h / 2], [s.w / 2, -s.h / 2], [s.w / 2, s.h / 2], [-s.w / 2, s.h / 2]]
        : s.kind === "circle" ? [[s.r, 0], [0, s.r], [-s.r, 0], [0, -s.r]] : [];
      const c = Math.cos(region.rot), sn = Math.sin(region.rot);
      ctx.beginPath();
      for (const [lx, ly] of local) {
        const p = region.pos.add(new Vec2(lx! * c - ly! * sn, lx! * sn + ly! * c));
        segmentThroughDepth(ctx, p, front, p, span.endZ);
      }
      ctx.lineWidth = worldLine * (selected ? 2 : 1.2);
      ctx.stroke();
      if (selected) {
        // The front face, faintly filled, so the box reads as a volume.
        ctx.save();
        atDepth(ctx, front);
        pathBody(ctx, region);
        ctx.fillStyle = paint(hexToRgba(FOG_REGION_COLOR, 0.12));
        ctx.fill();
        atDepth(ctx, 0);
        ctx.restore();
      }
    }
    const inner = fogRegionInner(region);
    if (inner) {
      ctx.save();
      atDepth(ctx, front);
      pathBody(ctx, inner);
      ctx.lineWidth = worldLine;
      ctx.setLineDash([4 * PX, 4 * PX]);
      ctx.stroke();
      ctx.setLineDash([]);
      atDepth(ctx, 0);
      ctx.restore();
    }
  }

  // Camera regions above the geometry they reshape — they are annotations on a
  // scene, not part of it.
  const regions = visibleLayers.has("camera")
    ? model.items.filter((i) => i.layer === "camera")
    : [];
  for (const r of regions) {
    if (r.shape.kind === "path") {
      drawCameraPath(ctx, r, worldLine, selectedIds.has(r.id));
      continue;
    }
    pathBody(ctx, r);
    ctx.fillStyle = paint(hexToRgba(CAMERA_REGION_COLOR, r.opacity));
    ctx.fill();
    if (selectedIds.has(r.id)) {
      ctx.strokeStyle = SELECT;
      ctx.lineWidth = worldLine * 5;
      ctx.stroke();
    }
    // Dashed border: a camera region is a volume the player passes through, so
    // nothing about it may read as solid.
    ctx.strokeStyle = CAMERA_REGION_COLOR;
    ctx.lineWidth = worldLine * 1.5;
    ctx.setLineDash([6 * PX, 4 * PX]);
    ctx.stroke();
    ctx.setLineDash([]);
    // The buffer zone, when one is authored: the region holds the camera
    // anywhere inside it, so a region drawn without it looks like it lets go at
    // its own edge. Finer dots and a thinner line than the region's own border,
    // since it is the region's reach rather than a second volume.
    const buffer = cameraBufferMargin(r);
    if (buffer !== null && uniformMargin(buffer) > 0) {
      pathRegionBuffer(ctx, r, buffer);
      ctx.strokeStyle = CAMERA_REGION_COLOR;
      ctx.lineWidth = worldLine;
      ctx.setLineDash([2 * PX, 5 * PX]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // The inner edge of the falloff band, when one is authored: inside it the
    // region has the camera outright, and across the band it hands over to
    // whatever it overlaps. Drawn exactly as a path's band edge is (the same
    // dash, the same reason) - it is what the region is being overlapped
    // AGAINST, so it is the line an author lines a neighbour's wall up with.
    if (r.cam.falloff !== null && r.cam.falloff > 0) {
      ctx.beginPath();
      if (pathOutlineInset(ctx, r.pos, r.rot, outlineOf(r), r.cam.falloff)) {
        ctx.strokeStyle = CAMERA_REGION_COLOR;
        ctx.lineWidth = worldLine;
        ctx.setLineDash([3 * PX, 3 * PX]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    drawLockMarks(ctx, r, worldLine);
  }

  // Lights above the geometry they light, for the reason camera regions are:
  // they are a statement ABOUT the scene rather than part of it, and a lamp
  // hidden behind the wall it is mounted on could not be found to be clicked.
  const lights = visibleLayers.has("scene")
    ? model.items.filter((i) => i.object === "light")
    : [];
  for (const l of lights) {
    const selected = selectedIds.has(l.id);
    drawLightGizmo(ctx, l, worldLine, selected, paint, lightReach === "all" || selected);
  }
  // ...and the models, by the same argument: the scene draws the model itself,
  // but a model hidden behind (or inside) its body's collision could not be
  // found, and with no scene drawn there is nothing else on the plane to say
  // one is there.
  const models = visibleLayers.has("scene")
    ? model.items.filter((i) => i.object === "model")
    : [];
  // A model's mark at its own depth (drawn there by a projected overlay; head
  // on it is the same picture).
  for (const m of models) {
    atDepth(ctx, depthOf(m));
    drawModelMark(ctx, m, worldLine, selectedIds.has(m.id));
    atDepth(ctx, 0);
  }
  // ...and the formations: while the formation or its body is selected, the
  // GUIDE it is generated from - which a fitted collision has moved away from
  // on purpose (docs/formations.md), so the two are told apart by sight. No
  // mark of its own: its placement point (the body's frame origin) can be
  // anywhere relative to the rock, so a mark there said nothing true. The rock
  // is in the scene and picked there; a solid guide is drawn and picked as
  // the volume it is (solidGuides.ts).
  const formations = visibleLayers.has("scene")
    ? model.items.filter((i) => i.object === "formation" && i.formation?.guide.kind === "collision")
    : [];
  for (const f of formations) {
    const selected = selectedIds.has(f.id) || selectedBodyIds.has(f.unit);
    if (formationGuides ? formationGuides.shown(f) : selected) {
      drawFormationGuide(ctx, f, worldLine, formationGuides?.color(f) ?? FORMATION_MARK_COLOR, selected);
    }
  }
  // ...and what grows on them, while SELECTED, at the point it is drawn at in
  // 3D - on its rock, through its formation's frame (a 3D body's depth and
  // tilt included), not that point carried onto the plane; a lost one in the
  // warning colour. Only the selected: a mark on every decoration was a
  // scatter of glyphs over the rocks that said nothing the growth itself does
  // not (Tris, 2026-11-23), and a decoration is picked by what grew, never by
  // its mark. Selected, it says where an ungrown one is.
  for (const d of visibleLayers.has("scene") ? model.items.filter((i) => i.object === "decoration" && selectedIds.has(i.id)) : []) {
    const at = decorationPoint(model, d);
    const mark = at ? { ...d, pos: new Vec2(at.x, at.y) } : d;
    if (at) atDepth(ctx, at.z);
    drawModelMark(ctx, mark, worldLine, selectedIds.has(d.id), d.decoration?.lost ? LOST_MARK_COLOR : DECORATION_MARK_COLOR);
    atDepth(ctx, 0);
  }

  // Over every object it marks - a body's pieces are drawn in several passes and
  // an outline under one of them would be half hidden - and under the handles,
  // which are still the topmost thing on the canvas.
  drawBodyMembers(ctx, model.items, selectedBodyIds, visibleLayers, worldLine);

  // Notes on top of everything they annotate — they are commentary on the
  // scene, and a note hidden behind the geometry it explains would be useless.
  const notes = visibleLayers.has("notes")
    ? model.items.filter((i) => i.layer === "notes")
    : [];
  for (const n of notes) {
    if (n.note.kind === "arrow") {
      drawArrowNote(ctx, n, selectedIds.has(n.id));
      continue;
    }
    if (n.note.kind === "checkpoint") {
      drawCheckpoint(ctx, n, worldLine, selectedIds.has(n.id));
      continue;
    }
    pathBody(ctx, n);
    ctx.fillStyle = paint(hexToRgba(NOTE_COLOR, n.opacity));
    ctx.fill();
    if (selectedIds.has(n.id)) {
      ctx.strokeStyle = SELECT;
      ctx.lineWidth = worldLine * 5;
      ctx.stroke();
    }
    // Dashed, like every other volume the player passes through: a note is not
    // geometry and must never read as a wall in a screenshot.
    ctx.strokeStyle = NOTE_COLOR;
    ctx.lineWidth = worldLine * 1.5;
    ctx.setLineDash([6 * PX, 4 * PX]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Polygon in progress, above the scene it is being drawn over: the placed
  // vertices as a solid outline, the run back from the pointer dashed, so it is
  // obvious which edge is still being aimed and which are committed.
  if (polyDraft && polyDraft.verts.length) {
    const v = polyDraft.verts;
    const open = polyDraft.kind === "path" || polyDraft.kind === "track";
    // The draft is drawn in the warning colour exactly when the loop it would
    // close is not a shape. Concave is not that - a dented outline is a shape
    // and is what the tool is for - so this fires only on a loop that crosses
    // itself. A PATH is never warned about: an open run has no loop to close,
    // and crossing itself is what a switchback is.
    const crossed = !open && v.length >= 3 && !isSimpleLoop([...v, polyDraft.cursor]);
    const draftColor = crossed ? DRAFT_CROSSED : SELECT;
    ctx.strokeStyle = draftColor;
    ctx.lineWidth = worldLine * 2;
    ctx.beginPath();
    v.forEach((q, i) => (i === 0 ? ctx.moveTo(q.x, q.y) : ctx.lineTo(q.x, q.y)));
    ctx.stroke();
    ctx.setLineDash([6 * PX, 4 * PX]);
    ctx.beginPath();
    ctx.moveTo(v[v.length - 1]!.x, v[v.length - 1]!.y);
    ctx.lineTo(polyDraft.cursor.x, polyDraft.cursor.y);
    // The run back to the first vertex is the CLOSING edge, which a path does
    // not have: it ends where the last click was.
    if (!open && v.length >= 2) ctx.lineTo(v[0]!.x, v[0]!.y);
    ctx.stroke();
    ctx.setLineDash([]);
    // A dot per placed vertex, and a ring on the first one: clicking it is what
    // closes the loop, so it has to be findable.
    ctx.fillStyle = draftColor;
    for (const q of v) {
      ctx.beginPath();
      ctx.arc(q.x, q.y, worldLine * 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (!open && v.length >= 3) {
      ctx.lineWidth = worldLine * 1.5;
      ctx.beginPath();
      ctx.arc(v[0]!.x, v[0]!.y, worldLine * 6, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // The knife: each piece it would leave outlined and washed in turn in the
  // two cut colours, so neighbours read apart, then the line itself, dashed,
  // with a dot at each end - a ring where the end sits on a corner.
  if (cutDraft) {
    cutDraft.pieces.forEach((p, k) => {
      if (p.length < 3) return;
      ctx.beginPath();
      p.forEach((q, i) => (i === 0 ? ctx.moveTo(q.x, q.y) : ctx.lineTo(q.x, q.y)));
      ctx.closePath();
      ctx.fillStyle = CUT_PIECE_FILL[k % 2]!;
      ctx.fill();
      ctx.strokeStyle = CUT_PIECE_STROKE[k % 2]!;
      ctx.lineWidth = worldLine * 1.5;
      ctx.stroke();
    });
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = worldLine * 2;
    ctx.setLineDash([6 * worldLine, 4 * worldLine]);
    ctx.beginPath();
    ctx.moveTo(cutDraft.from.x, cutDraft.from.y);
    ctx.lineTo(cutDraft.to.x, cutDraft.to.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = SELECT;
    for (const q of [cutDraft.from, cutDraft.to]) {
      ctx.beginPath();
      ctx.arc(q.x, q.y, worldLine * 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (cutDraft.corner) {
      ctx.lineWidth = worldLine * 1.5;
      ctx.beginPath();
      ctx.arc(cutDraft.to.x, cutDraft.to.y, worldLine * 6, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Every BEND of a root branch (`RootBranchData.bends`): a bar across the
  // branch at the hinge, a little wider than the branch is there, and a dot
  // on its centreline - the place the stretch past it turns about.
  if (visibleLayers.has("scene")) {
    for (const item of model.items) {
      if (!isRootItem(item) || !item.root?.bends?.length) continue;
      const ix = rootIndex(item);
      if (ix.total <= 0) continue;
      ctx.strokeStyle = selectedIds.has(item.id) ? SELECT : BEND_MARK;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = worldLine * 2;
      for (const bend of item.root.bends) {
        const at = Math.min(1, Math.max(0, bend.at));
        const p = pointAtArcLength(ix, at * ix.total);
        const t = tangentAtArcLength(ix, at * ix.total);
        const n = new Vec2(-t.y, t.x).mul(rootWidthAt(item, at) * 0.5 + worldLine * 4);
        ctx.beginPath();
        ctx.moveTo(p.x - n.x, p.y - n.y);
        ctx.lineTo(p.x + n.x, p.y + n.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(p.x, p.y, worldLine * 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // A ROOT being drawn (`rootDraft` in editor.ts): the branch it would grow
  // into, tapered, with the pointer as its next node - so the width it will
  // have is judged while the curve is still being placed - and every node's
  // Bézier handles, the pen-tool way, so the drag that pulls them out shows
  // what it is pulling. The junction a branch grows from wears a ring.
  if (rootDraft && rootDraft.verts.length) {
    const v = rootDraft.verts;
    const nodes = [
      ...v.map((p, i) => ({ p, in: rootDraft.handles[i]?.in ?? Vec2.ZERO, out: rootDraft.handles[i]?.out ?? Vec2.ZERO })),
      ...(rootDraft.cursor.distanceTo(v[v.length - 1]!) > 1e-6
        ? [{ p: rootDraft.cursor, in: Vec2.ZERO, out: Vec2.ZERO }]
        : []),
    ];
    if (nodes.length >= 2) {
      const outline = strokeCurve(nodes, rootDraft.width, rootDraft.tip).outline;
      if (outline.length >= 3) {
        ctx.fillStyle = hexToRgba(DEFAULT_ROOT_COLOR, 0.45);
        ctx.strokeStyle = SELECT;
        ctx.lineWidth = worldLine * 1.5;
        ctx.beginPath();
        outline.forEach((q, i) => (i === 0 ? ctx.moveTo(q.x, q.y) : ctx.lineTo(q.x, q.y)));
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.strokeStyle = SELECT;
    ctx.fillStyle = SELECT;
    ctx.lineWidth = worldLine;
    v.forEach((q, i) => {
      const h = rootDraft.handles[i];
      for (const off of h ? [h.in, h.out] : []) {
        if (off.lengthSquared() === 0) continue;
        const end = q.add(off);
        ctx.beginPath();
        ctx.moveTo(q.x, q.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(end.x, end.y, worldLine * 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(q.x, q.y, worldLine * 3, 0, Math.PI * 2);
      ctx.fill();
    });
    if (rootDraft.from) {
      ctx.lineWidth = worldLine * 1.5;
      ctx.beginPath();
      ctx.arc(rootDraft.from.x, rootDraft.from.y, worldLine * 6, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Player spawn marker: ring at the avatar radius, the ball's own footprint
  // around it, and a crosshair.
  //
  // The FOOTPRINT is the second ring, at the size the ball is actually played at
  // - a multiple of the authored radius (`BallLevel.BALL_RADIUS_SCALE`), which
  // is the grapple avatar's. The inner ring is the marker, the thing drawn at
  // the spawn and dragged by; the outer one is how much room the avatar takes,
  // which is what every gap and shelf around it was authored against. In a 3D
  // view it lands on the drawn ball's silhouette (see `spawnBall` in
  // `editor.ts`); in the 2D one it is the only thing that says the ball's size
  // at all.
  //
  // Drawn fainter than the marker for the reason it is a second ring rather
  // than a resized one: where the spawn IS is a point an author sets, and how
  // much of the level the ball fills is a consequence of it.
  const spawnGlyph = (at: Vec2): void => {
    ctx.lineWidth = worldLine * 1.5;
    ctx.beginPath();
    ctx.arc(at.x, at.y, model.player.radius, 0, Math.PI * 2);
    ctx.stroke();
    const was = ctx.globalAlpha;
    ctx.globalAlpha = was * 0.5;
    ctx.lineWidth = worldLine;
    ctx.beginPath();
    ctx.arc(at.x, at.y, model.player.radius * BallLevel.BALL_RADIUS_SCALE, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = was;
  };
  if (spawnShown) {
    const p = model.player.pos;
    ctx.strokeStyle = PLAYER;
    spawnGlyph(p);
    ctx.lineWidth = worldLine * 1.5;
    const tick = model.player.radius * 1.6;
    ctx.beginPath();
    ctx.moveTo(p.x - tick, p.y);
    ctx.lineTo(p.x + tick, p.y);
    ctx.moveTo(p.x, p.y - tick);
    ctx.lineTo(p.x, p.y + tick);
    ctx.stroke();

    // ...and where a rolling entry brings it in from (see `SpawnData.roll`): the
    // same ring at the point the ball is actually placed, with a dashed run to the
    // spawn it rolls to. Drawn because the entry is the one part of the spawn that
    // is not AT the spawn, and because what it has to be authored against is the
    // camera region that frames it - which cannot be sized by eye against a number
    // in a panel.
    if (model.player.roll !== 0) {
      const from = p.withX(p.x + model.player.roll);
      ctx.setLineDash([worldLine * 6, worldLine * 6]);
      ctx.lineWidth = worldLine;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.setLineDash([]);
      spawnGlyph(from);
    }
  }

  ctx.restore();

  for (const n of notes) {
    if (n.note.kind === "text") drawNoteText(ctx, cam, n, dpr);
  }

  // Handles in screen space so they stay a constant on-screen size. They edit
  // one item's geometry, so they only appear for a single selection.
  const selection = model.items.filter((b) => selectedIds.has(b.id));
  // A selected chain is edited by its two anchors: round, like every other
  // handle that is dragged somewhere rather than sizing a box.
  for (const c of model.chains) {
    if (!selectedChainIds.has(c.id)) continue;
    const hs = computeChainHandles(cam, model, c);
    if (!hs) continue;
    circleHandle(ctx, hs.a);
    circleHandle(ctx, hs.b);
  }
  // A selected vine is edited by its anchor, which is where it hangs from, and
  // by its free end, which is its length.
  for (const v of model.vines) {
    if (!selectedVineIds.has(v.id)) continue;
    const hs = computeVineHandles(cam, model, v);
    if (!hs) continue;
    circleHandle(ctx, hs.top);
    circleHandle(ctx, hs.tip);
    // A berry vine's berries, numbered, each dashed back to where its stalk
    // leaves the vine. The selected one wears the selection, and its root is a
    // handle that slides along the vine.
    for (const handle of computeBerryHandles(cam, model, v)) {
      const picked = berries.selected?.vineId === v.id && berries.selected.index === handle.index;
      ctx.save();
      ctx.strokeStyle = picked ? SELECT : "#eac36b";
      ctx.fillStyle = picked ? SELECT : "#ffe2a0";
      ctx.lineWidth = picked ? 2.5 : 1.5;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(handle.rootScreen.x, handle.rootScreen.y);
      ctx.lineTo(handle.screen.x, handle.screen.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(handle.screen.x, handle.screen.y, handle.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      if (picked) circleHandle(ctx, handle.rootScreen);
    }
  }
  // A berry being dragged off a vine: the stalk from where it leaves the cord
  // to the pointer, and the berry it will make - dashed while releasing would
  // make nothing.
  if (berries.draft) {
    const root = worldToScreen(cam, berries.draft.root);
    const to = worldToScreen(cam, berries.draft.to);
    ctx.save();
    ctx.strokeStyle = berries.draft.valid ? "#eac36b" : SELECT;
    ctx.lineWidth = 2;
    if (!berries.draft.valid) ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(root.x, root.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(to.x, to.y, berries.draft.radius * cam.zoom * PIXELS_PER_METER, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
  // A whole compound body turns as one, so it gets a rotate knob where a lone
  // shape does - placed by the group's extent, with the centre of mass it turns
  // about marked at the other end of the stalk.
  const groupSel =
    selection.length > 1 &&
    selection[0]!.unit !== null &&
    selection.every((b) => b.unit === selection[0]!.unit) &&
    bodyMembers(model.items, selection[0]!.unit!).length === selection.length
      ? selection
      : null;
  if (groupSel) {
    const gh = computeGroupHandles(cam, groupSel);
    ctx.strokeStyle = HANDLE;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(gh.rotateBase.x, gh.rotateBase.y);
    ctx.lineTo(gh.rotate.x, gh.rotate.y);
    ctx.stroke();
    circleHandle(ctx, gh.rotate);
  }
  const selected = selection.length === 1 ? selection[0]! : null;
  // The cut, before the handles so a vertex handle is never hidden under it: an
  // authored concave outline is one object here and several convex pieces in the
  // simulation, and these dashed lines are where it divides. Worth drawing
  // because the pieces are what the physics is - the rope wraps their shared
  // corners and refuses their seams - and because a count in the panel says how
  // many there are without saying where a cut has landed across a face.
  // A collision outline only: a shelter is read whole, so it has no cut.
  if (selected && selected.shape.kind === "poly" && selected.layer === "scene" && !polyMustBeConvex(selected)) {
    const seams = decomposeSeams(selected.shape.verts);
    if (seams.length) {
      ctx.strokeStyle = SEAM;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      for (const [a, b] of seams) {
        const p = worldToScreen(cam, toWorld(selected, a));
        const q = worldToScreen(cam, toWorld(selected, b));
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(q.x, q.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  if (selected) {
    const hs = computeHandles(cam, selected);
    if (hs.rotate) {
      // Stalk from the top edge to the rotate knob.
      const topMid = hs.rotateBase ?? hs.rotate;
      ctx.strokeStyle = HANDLE;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(topMid.x, topMid.y);
      ctx.lineTo(hs.rotate.x, hs.rotate.y);
      ctx.stroke();
      circleHandle(ctx, hs.rotate);
    }
    for (const c of hs.corners) square(ctx, c);
    for (const f of hs.faces ?? []) square(ctx, f.pos);
    if (hs.radius) square(ctx, hs.radius);
    // Round, like every grip dragged to a length from a point (a belt wheel's
    // radius, a curve's tangent), so it does not read as a second reach.
    if (hs.wake) circleHandle(ctx, hs.wake);
    // A polygon is edited vertex by vertex: square handles on the vertices, and
    // smaller hollow ones at the edge midpoints, which insert a new vertex when
    // dragged. The midpoints are drawn differently on purpose - a uniform row of
    // handles would read as "these are all vertices" and hide that the shape has
    // four corners rather than eight.
    // Tangent grips BEFORE the vertex squares, so a handle pulled back onto its
    // own node sits under the node rather than over it: the vertex is the thing
    // you reach for more often, and the pick agrees (it tests verts first).
    if (hs.pathHandles && hs.verts) {
      ctx.strokeStyle = HANDLE;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const h of hs.pathHandles) {
        const v = hs.verts[h.vert];
        if (!v) continue;
        ctx.moveTo(v.x, v.y);
        ctx.lineTo(h.pos.x, h.pos.y);
      }
      ctx.stroke();
      for (const h of hs.pathHandles) tangentHandle(ctx, h.pos);
    }
    if (hs.verts) {
      for (let i = 0; i < hs.verts.length; i++) {
        if (selectedVerts.has(i)) filledSquare(ctx, hs.verts[i]!);
        else square(ctx, hs.verts[i]!);
      }
    }
    if (hs.vertMids) for (const m of hs.vertMids) midHandle(ctx, m);
    // A belt: a stalk from each wheel's centre to its radius grip (the round
    // grip a curve's tangent wears, since it too is dragged to a length from a
    // point), each wheel's centre as a vertex square over it - filled for the
    // wheel the panel's `r` edits - and a midpoint handle on every run, which
    // inserts a wheel there as a polygon's edge midpoint inserts a corner.
    if (hs.beltRadii && hs.beltCentres) {
      const centres = hs.beltCentres;
      ctx.strokeStyle = HANDLE;
      ctx.lineWidth = 1;
      ctx.beginPath();
      hs.beltRadii.forEach((g, i) => {
        const c = centres[i]!;
        ctx.moveTo(c.x, c.y);
        ctx.lineTo(g.x, g.y);
      });
      ctx.stroke();
      for (const m of hs.beltMids ?? []) midHandle(ctx, m);
      for (const g of hs.beltRadii) tangentHandle(ctx, g);
      centres.forEach((c, i) => (selectedVerts.has(i) ? filledSquare(ctx, c) : square(ctx, c)));
    }
    // An arrow's endpoints are round, so they read as "drag me somewhere"
    // rather than as the corners of a box.
    if (hs.ends) for (const e of hs.ends) circleHandle(ctx, e);
    if (hs.depth) drawDepthHandle(ctx, hs.depth);
  }

  // Rubber-band box, in screen space so its outline stays one pixel at any zoom.
  // The two selection modes have to be told apart *while dragging*, since which
  // one is live depends on a drag direction the box itself cannot show: a solid
  // edge is a window (encloses), a dashed one a crossing (touches) — the CAD
  // convention, so it reads the same way as in Fusion 360 or AutoCAD.
  if (marquee) {
    const a = worldToScreen(cam, marquee.min);
    const b = worldToScreen(cam, marquee.max);
    ctx.fillStyle = MARQUEE_FILL;
    ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = 1;
    if (!marquee.window) ctx.setLineDash([4, 3]);
    ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    ctx.setLineDash([]);
  }

  // A ring with a cross through it: not a square, which on a polygon would
  // read as one more vertex handle rather than as the vertex that is special.
  if (snapPoint) {
    const p = worldToScreen(cam, snapPoint);
    const R = 8;
    ctx.strokeStyle = HANDLE_FILL;
    ctx.lineWidth = 4;
    snapMark(ctx, p, R);
    ctx.strokeStyle = SELECT;
    ctx.lineWidth = 2;
    snapMark(ctx, p, R);
  }
}

function snapMark(ctx: CanvasRenderingContext2D, p: Vec2, r: number): void {
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  // Ticks outside the ring only, so the corner itself stays visible inside it.
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    ctx.moveTo(p.x + dx * r * 0.5, p.y + dy * r * 0.5);
    ctx.lineTo(p.x + dx * r * 1.9, p.y + dy * r * 1.9);
  }
  ctx.stroke();
}

// The Visuals workspace's one mark on the overlay canvas: a status line along
// the bottom, between the outliner and the inspector, saying how the free view
// is driven and what the armed tool or the selection offers there. Everything
// else the overlay would draw is in the scene (editor/visuals/guides.ts), where
// it is right from any angle; this is the one thing that is about the SCREEN
// rather than the level, so it stays on it.
//
// CSS pixels: the band the outliner (8 + 230 px wide) and the inspector (8 +
// 190 px, plus its padding) leave free, wrapped at " · " to fit it.
const STATUS_LEFT_PX = 252;
const STATUS_RIGHT_PX = 218;
const STATUS_BOTTOM_PX = 8;
const STATUS_LINE_PX = 16;
const STATUS_PAD_PX = 6;
const STATUS_BG = "rgba(31,36,48,0.92)";
const STATUS_BORDER = "#313244";
const STATUS_TEXT = "#cbccc6";

export function drawVisualsStatus(
  ctx: CanvasRenderingContext2D,
  dpr: number,
  w: number,
  h: number,
  text: string,
): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = "12px monospace";
  const room = Math.max(120, w - STATUS_LEFT_PX - STATUS_RIGHT_PX - STATUS_PAD_PX * 2);
  const lines: string[] = [];
  let line = "";
  for (const part of text.split(" · ")) {
    const next = line ? `${line} · ${part}` : part;
    if (line && ctx.measureText(next).width > room) {
      lines.push(line);
      line = part;
    } else line = next;
  }
  if (line) lines.push(line);
  const width = Math.min(room, Math.max(...lines.map((l) => ctx.measureText(l).width))) + STATUS_PAD_PX * 2;
  const height = lines.length * STATUS_LINE_PX + STATUS_PAD_PX;
  const x = Math.round(STATUS_LEFT_PX + (w - STATUS_LEFT_PX - STATUS_RIGHT_PX - width) / 2);
  const y = Math.round(h - STATUS_BOTTOM_PX - height);
  ctx.fillStyle = STATUS_BG;
  ctx.fillRect(x, y, width, height);
  ctx.strokeStyle = STATUS_BORDER;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, width - 1, height - 1);
  ctx.fillStyle = STATUS_TEXT;
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  lines.forEach((l, i) => ctx.fillText(l, x + STATUS_PAD_PX, y + STATUS_PAD_PX / 2 + 2 + i * STATUS_LINE_PX));
}
