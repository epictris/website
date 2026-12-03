// Collision shapes: circles, axis-local rectangles (a rect rotated by its
// body's rotation) and convex polygons.
//
// `rect` is kept as its own kind rather than being folded into `poly` even
// though a rect *is* a convex polygon: every collision path has a closed-form
// slab implementation for it, and those are what every recorded replay was
// simulated with. A four-vertex `poly` goes down the general convex path and is
// geometrically identical; it is simply not bit-identical, which is why the two
// stay separate.
//
// A polygon is **convex** — always, no exceptions (see "Convex-only polygons;
// compound bodies" in docs/game-design.md). Concavity is expressed by giving a
// body several convex shapes, not by one shape with a reflex vertex: the rope's
// wrap solver decides which side of a body a span passes on from the body
// origin, walks the vertex loop monotonically for the tangent vertex, and can
// never hold a taut contact on a reflex corner — none of which survives a
// concave loop.

import { TRIG_COS, TRIG_SIN, trigSlot } from "./trig";
import { Vec2 } from "./vec2";

export type Shape =
  | { readonly kind: "circle"; readonly radius: number }
  | { readonly kind: "rect"; readonly size: Vec2 }
  // Vertices in the shape's local frame, ordered so that consecutive edge
  // cross-products are positive (clockwise on screen, y being down). That is the
  // same winding `rectShape` produces, and it is what makes the outward normal
  // of the edge a→b its Godot orthogonal, (b-a).y, -(b-a).x.
  | { readonly kind: "poly"; readonly verts: readonly Vec2[] };

// A RAIL's centreline: the polyline the manacle's cuff rides, in the BODY's
// local frame, with the half-width of the bar across it and which piece of the
// body covers each of its segments.
//
// It is what an authored `curve` shape leaves behind once it has been stroked
// into the convex pieces the engine collides as (`lib/stroke.ts`), and it is
// held on every one of those pieces (`CollisionShape2D.rail`) - one object
// shared by all of them, so "which piece did the hook strike" answers "which
// bar is this" without the pieces having to be walked.
//
// The first four fields are `PolylineIndex`'s (`lib/path.ts`), NAME FOR NAME
// and deliberately: every question asked along a rail - where is `s` metres
// along it, which way does it run there, where does this point project onto it
// - is one that module already answers, so a curve is passed straight to
// `pointAtArcLength`, `tangentAtArcLength` and `projectOntoPolyline` rather
// than having any of them restated here. They are declared rather than
// imported because nothing in `engine/` may depend on `lib/`.
export interface RailCurve {
  // The centreline's points, in the body's local frame.
  readonly verts: readonly Vec2[];
  // cum[i] = arc length from verts[0] to verts[i].
  readonly cum: readonly number[];
  readonly total: number;
  // Arc length of each AUTHORED node, where the polyline came from a node list.
  readonly nodeS: readonly number[];
  // Half the bar's width: how far the solid reaches either side of the line.
  readonly halfWidth: number;
  // `pieceAt[i]` is the mount index of the piece covering centreline segment
  // `i`, so where the cuff stands answers which shape its contact names.
  readonly pieceAt: readonly number[];
  // A ROOT's branch rather than an authored rail (docs/roots.md), or null.
  readonly root: RootRail | null;
}

// What a root's branch adds to the curve the ring rides on it.
//
// The ring stands SQUARE on a branch, on its centreline, its axis along the
// branch, and is HELD where it threads on: it never slides (Tris, 2026-11-01).
// It threads on clear of every FORK: `blocked` holds the stretches of the
// centreline where the ring would stand inside ANOTHER branch of the same root
// (the one growing out of this branch there, or the one this branch grows out
// of), in increasing arc length, and a hook that strikes inside one threads on
// at its nearer edge. A constant of the body, measured once at build.
export interface RootRail {
  readonly blocked: readonly { readonly min: number; readonly max: number }[];
  // The branch's half-width at each vertex of the curve (`verts`), its taper:
  // how thick the branch is where the ring stands, which the drawn cuff opens
  // its jaws round when it is thicker than the bore (`RopeClamp.cuffOpening`).
  readonly halfWidths: readonly number[];
}

// A CONVEYOR BELT's loop: a band of `thickness` wrapped round the OUTSIDE of N
// wheels, in the BODY's local frame, parameterised by arc length along its
// outer (running) surface.
//
// The surface is the convex hull of the discs of radius `r_i + thickness` about
// the wheel centres - a taut band round pins - so it alternates an ARC on a
// wheel with a straight RUN along the external tangent to the next wheel, and
// every wheel is on it (a wheel inside the hull is an idler the build refuses).
//
// It is what an authored `belt` shape leaves behind once it has been built into
// the pieces the engine collides as (one disc per wheel and one thin quad per
// run, nothing between the wheels), and every one of those pieces holds the
// same object (`CollisionShape2D.belt`), exactly as the pieces of a rail share
// one `RailCurve`. Declared here rather than in `lib/belt.ts`, where every
// function over it lives, because nothing in `engine/` may depend on `lib/`.
//
// Increasing `s` turns the angle about each wheel UP, which in the y-down frame
// is clockwise on screen: a two-wheel belt drawn left to right has its top run
// going toward the second wheel. That is the winding every polygon here has
// (consecutive edge cross-products positive), so the outward normal at `s` is
// the tangent's Godot orthogonal, as it is for a polygon's edge.
export interface BeltLoop {
  // The wheels in AUTHORED order: centres and the WHEELS' own radii (the band's
  // inner surface), which is what the renderers draw the band's inside from.
  readonly wheels: readonly { readonly c: Vec2; readonly r: number }[];
  // The band's depth in the plane: its outer surface stands this far off each
  // wheel, and every arc's radius below is the wheel's plus this.
  readonly thickness: number;
  // The segments in loop order, alternating arc and run, starting with the arc
  // on wheel 0 (so `s = 0` is where the band arrives on the first wheel).
  readonly segments: readonly BeltSegment[];
  // cum[i] = arc length at the start of segment i; cum[segments.length] = the
  // perimeter.
  readonly cum: readonly number[];
  readonly total: number;
  // `pieceAt[i]` is the mount index of the piece under segment `i` (a wheel's
  // disc on an arc, that run's quad on a run), so where a point on the loop is
  // answers which shape it is on.
  readonly pieceAt: readonly number[];
}

// One segment of a belt's outer surface. An arc sweeps a positive angle from
// `theta` about its wheel at the OUTER radius; a run goes straight from `from`
// to `to` along `dir`, with `normal` the outward normal (the Godot orthogonal
// of `dir`).
export type BeltSegment =
  | {
      readonly kind: "arc";
      readonly wheel: number;
      readonly centre: Vec2;
      readonly radius: number;
      readonly theta: number;
      readonly sweep: number;
    }
  | {
      readonly kind: "run";
      readonly from: Vec2;
      readonly to: Vec2;
      readonly dir: Vec2;
      readonly normal: Vec2;
      readonly length: number;
    };

export function circleShape(radius: number): Shape {
  return { kind: "circle", radius };
}

export function rectShape(width: number, height: number): Shape {
  return { kind: "rect", size: new Vec2(width, height) };
}

// Twice the signed area of a vertex loop; positive for the winding above.
export function polySignedArea2(verts: readonly Vec2[]): number {
  let s = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) % verts.length]!;
    s += a.cross(b);
  }
  return s;
}

export function polyArea(verts: readonly Vec2[]): number {
  return Math.abs(polySignedArea2(verts)) * 0.5;
}

// Area centroid of a vertex loop. A body's origin is its centre of mass
// everywhere in this engine (RigidBody2D takes every lever arm from
// `globalPosition`), so authored polygons are re-centred on this before they
// become shapes — see `polyShapeCentred`.
export function polyCentroid(verts: readonly Vec2[]): Vec2 {
  const a2 = polySignedArea2(verts);
  if (Math.abs(a2) < 1e-12) {
    // Degenerate (collinear) loop: fall back to the vertex average, which is
    // still the sane centre for the editor's purposes.
    let s = Vec2.ZERO;
    for (const v of verts) s = s.add(v);
    return verts.length ? s.div(verts.length) : Vec2.ZERO;
  }
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) % verts.length]!;
    const c = a.cross(b);
    cx += (a.x + b.x) * c;
    cy += (a.y + b.y) * c;
  }
  return new Vec2(cx / (3 * a2), cy / (3 * a2));
}

// Is a vertex loop convex (no reflex vertex, no self-intersection for a simple
// loop)? Collinear vertices are tolerated — an author dragging a vertex onto the
// line between its neighbours has not made the shape concave.
export function isConvexLoop(verts: readonly Vec2[]): boolean {
  const n = verts.length;
  if (n < 3) return false;
  const sign = polySignedArea2(verts) >= 0 ? 1 : -1;
  for (let i = 0; i < n; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) % n]!;
    const c = verts[(i + 2) % n]!;
    if (b.sub(a).cross(c.sub(b)) * sign < -1e-12) return false;
  }
  return true;
}

// A convex polygon from a vertex loop. The winding is normalised (reversed if
// the loop was authored the other way round) so every consumer can rely on the
// edge/normal convention above. Throws on a loop that is not convex: a concave
// primitive would break the rope solver silently rather than loudly.
export function polyShape(verts: readonly Vec2[]): Shape {
  if (verts.length < 3) throw new Error(`polyShape needs 3+ vertices, got ${verts.length}`);
  const ordered = polySignedArea2(verts) >= 0 ? [...verts] : [...verts].reverse();
  if (!isConvexLoop(ordered)) throw new Error("polyShape requires a convex vertex loop");
  return { kind: "poly", verts: ordered };
}

// `polyShape`, re-centred on the loop's area centroid. Returns the shape plus
// the local-frame offset that was removed, so the caller can add it back to the
// body's position and leave the polygon exactly where it was authored.
export function polyShapeCentred(verts: readonly Vec2[]): { shape: Shape; offset: Vec2 } {
  const c = polyCentroid(verts);
  return { shape: polyShape(verts.map((v) => v.sub(c))), offset: c };
}

// Whether `polyShapeCentred` accepts a loop: the same centring and the same
// test, for a caller that chooses the loops it builds rather than catching.
export function polyCentredIsConvex(verts: readonly Vec2[]): boolean {
  if (verts.length < 3) return false;
  const c = polyCentroid(verts);
  const local = verts.map((v) => v.sub(c));
  return isConvexLoop(polySignedArea2(local) >= 0 ? local : local.reverse());
}

// The shape's vertex loop in its local frame — rect corners, polygon vertices,
// or nothing at all for a circle. The single accessor every vertex-walking
// query goes through (ledge candidacy, rope wrap generation, SAT).
//
// The rect ordering is bottom-left, top-left, top-right, bottom-right in y-down
// space, i.e. clockwise on screen, matching the polygon winding contract.
const RECT_VERTS = new WeakMap<object, readonly Vec2[]>();
export function shapeVertices(shape: Shape): readonly Vec2[] {
  if (shape.kind === "poly") return shape.verts;
  if (shape.kind !== "rect") return [];
  const cached = RECT_VERTS.get(shape);
  if (cached) return cached;
  const hw = shape.size.x * 0.5;
  const hh = shape.size.y * 0.5;
  const verts: readonly Vec2[] = [
    new Vec2(-hw, hh),
    new Vec2(-hw, -hh),
    new Vec2(hw, -hh),
    new Vec2(hw, hh),
  ];
  RECT_VERTS.set(shape, verts);
  return verts;
}

// A vertex shape's loop in the world, under its transform. Empty for a circle.
//
// A live collision shape answers from its per-transform cache (`worldVertices`);
// a bare transform (a placed shape, a hook's probe) is computed on the spot.
// The array is shared, so it is read-only to every caller.
export function shapeWorldVertices(t: ShapeTransform): readonly Vec2[] {
  if (t.worldVertices) return t.worldVertices();
  return computeWorldVertices(t);
}

export function computeWorldVertices(t: ShapeTransform): Vec2[] {
  return shapeVertices(t.shape).map((v) => t.globalPosition.add(v.rotated(t.globalRotation)));
}

// --- surface projection ------------------------------------------------------
// Where a point lands when pushed onto a shape's boundary. Used to bolt a chain
// anchor to the surface it is drawn on rather than to a body's centre: a rope
// contact at the centre of a circle has the span starting *inside* the body, so
// the wrap generator resolves it as a self-intersection and the chain winds
// around its own anchor - a hanging weight authored at rest reached 31 m/s that
// way. A chain is fastened to a surface in any case, so the projection is the
// physical statement as well as the numerically safe one.

// The point on a vertex loop nearest `p`, both in the loop's own frame.
export function nearestOnOutline(verts: readonly Vec2[], p: Vec2): Vec2 {
  let best = verts[0] ?? p;
  let bestSq = Infinity;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) % verts.length]!;
    const ab = b.sub(a);
    const len2 = ab.lengthSquared();
    const t = len2 > 1e-18 ? Math.min(1, Math.max(0, p.sub(a).dot(ab) / len2)) : 0;
    const c = a.add(ab.mul(t));
    const d = c.sub(p).lengthSquared();
    if (d < bestSq) {
      bestSq = d;
      best = c;
    }
  }
  return best;
}

// The point on a circle of `radius` nearest `p`, both centred on the origin. A
// point exactly at the centre has no nearest direction, so it takes local +X -
// arbitrary, but deterministic, which is what the sim needs.
export function nearestOnCircle(radius: number, p: Vec2): Vec2 {
  const len = p.length();
  return len > 1e-12 ? p.div(len).mul(radius) : new Vec2(radius, 0);
}

// The two above, in world space against a placed shape.
export function nearestSurfacePoint(t: ShapeTransform, world: Vec2): Vec2 {
  const local = world.sub(t.globalPosition).rotated(-t.globalRotation);
  const near =
    t.shape.kind === "circle"
      ? nearestOnCircle(t.shape.radius, local)
      : nearestOnOutline(shapeVertices(t.shape), local);
  return t.globalPosition.add(near.rotated(t.globalRotation));
}

// Which of a body's shapes a world point sits on: the one whose surface it is
// nearest. A contact point is always on some piece's surface, so this recovers
// *which* piece from the point alone.
//
// A single-shape body always answers 0, which is what every caller used to
// assume outright - the assumption only became wrong when compound bodies became
// authorable, and a contact indexed at the primary while resting on an auxiliary
// makes every shape-aware query walk the wrong vertex loop.
export function nearestShapeIndex(shapes: readonly ShapeTransform[], world: Vec2): number {
  let best = 0;
  let bestSq = Infinity;
  for (let i = 0; i < shapes.length; i++) {
    const d = nearestSurfacePoint(shapes[i]!, world).sub(world).lengthSquared();
    if (d < bestSq) {
      bestSq = d;
      best = i;
    }
  }
  return best;
}

// Outward unit normal of the edge leaving vertex `i` of a vertex loop. The one
// place the winding contract above is cashed out, so a consumer never has to
// remember which way round `orthogonal()` goes. Zero for a degenerate edge.
//
// Memoised per vertex array. A polygon's local loop is one array for the life
// of the shape and a world loop is one array per transform (see
// `CollisionShape2D.worldVertices`), and both are asked for the same edge's
// normal many times a frame - every plane test, every separating-axis pass -
// each a subtraction, a square root and two allocations. Same arithmetic, same
// bits, computed once. Keyed weakly so a transient loop costs nothing to forget.
const EDGE_NORMALS = new WeakMap<readonly Vec2[], (Vec2 | undefined)[]>();
export function polyEdgeNormal(verts: readonly Vec2[], i: number): Vec2 {
  let memo = EDGE_NORMALS.get(verts);
  if (memo === undefined) {
    memo = new Array<Vec2 | undefined>(verts.length);
    EDGE_NORMALS.set(verts, memo);
  }
  const hit = memo[i];
  if (hit !== undefined) return hit;
  const a = verts[i]!;
  const b = verts[(i + 1) % verts.length]!;
  const e = b.sub(a);
  const len = e.length();
  const n = len < 1e-12 ? Vec2.ZERO : new Vec2(e.y / len, -e.x / len);
  memo[i] = n;
  return n;
}

// --- corner exposure ---------------------------------------------------------
// A compound body is several overlapping convex pieces (see "Convex-only
// polygons; compound bodies" in docs/game-design.md), so some of its pieces'
// vertices are corners of the body and some are artefacts of how it was cut up.
// The rope may only bend around the first kind, and the player may only hang
// from the first kind, so both need the same question answered: standing at this
// vertex, is there still an OUTSIDE for it to be a corner of?
//
// Answered by angle, not by proximity. Every shape covering the point
// contributes the arc of directions that point INTO it - a wedge at one of its
// own corners, a half-plane along one of its faces, the whole turn if the point
// is inside it - and the vertex is a real corner exactly when the union of those
// arcs leaves more than a half-turn uncovered. That is the definition of a
// corner: a flat point is covered by exactly half a turn, a reflex one by more,
// and a buried one by all of it.
//
// Proximity is what this used to test - "is the vertex within epsilon of another
// piece" - and it is wrong in the one arrangement authors produce most: two
// grid-snapped pieces whose corners land on the same point. That point is the
// outer corner of an L, with three quarters of a turn of outside around it, and
// calling it a seam sent the rope clean through the wall (`session-410f`).

const TAU = Math.PI * 2;

// Slack on "is this point on that shape", in metres. Absorbs authored pieces
// that meet exactly, which is what a snap grid produces.
export const CORNER_EPSILON = 0.005;
// Slack on the half-turn test, in radians. A corner two pieces have flattened to
// within a thousandth of a straight edge is a straight edge.
const FLAT_EPSILON = 1e-3;

interface Arc {
  start: number;
  len: number;
}

function globalVertices(t: ShapeTransform): Vec2[] {
  return shapeVertices(t.shape).map((v) => t.globalPosition.add(v.rotated(t.globalRotation)));
}

// The arc of directions from `p` that point into `t`, or null when `p` is
// outside it by more than `eps`.
function interiorArcAt(t: ShapeTransform, p: Vec2, eps: number): Arc | null {
  if (t.shape.kind === "circle") {
    const d = p.distanceTo(t.globalPosition);
    if (d <= t.shape.radius - eps) return { start: 0, len: TAU };
    if (d > t.shape.radius + eps) return null;
    // On the rim: the inward half-plane about the direction to the centre. A
    // point AT the centre of a circle smaller than eps has no such direction and
    // is simply inside.
    if (d < 1e-12) return { start: 0, len: TAU };
    return { start: t.globalPosition.sub(p).angle() - Math.PI / 2, len: Math.PI };
  }
  const verts = globalVertices(t);
  const n = verts.length;
  if (n < 3) return null;

  // At one of the shape's own corners: the wedge between the two edges leaving
  // it. Two arcs run between those directions; the interior is the one holding
  // the shape's centre, which is how the wedge is picked without this having to
  // restate the winding contract.
  let centre = Vec2.ZERO;
  for (const v of verts) centre = centre.add(v);
  centre = centre.div(n);
  for (let i = 0; i < n; i++) {
    if (verts[i]!.distanceTo(p) > eps) continue;
    const a = verts[(i + 1) % n]!.sub(verts[i]!).angle();
    const b = verts[(i + n - 1) % n]!.sub(verts[i]!).angle();
    const toward = centre.sub(verts[i]!).angle();
    const forward = { start: a, len: wrapTau(b - a) };
    return arcHolds(forward, toward) ? forward : { start: b, len: wrapTau(a - b) };
  }

  // Otherwise on a face, or inside: the signed distance to the nearest edge line
  // says which, and the nearest edge's inward normal orients the half-plane.
  let nearest = Infinity;
  let inward = 0;
  for (let i = 0; i < n; i++) {
    const e = verts[(i + 1) % n]!.sub(verts[i]!);
    const len = e.length();
    if (len < 1e-12) continue;
    const signed = e.cross(p.sub(verts[i]!)) / len; // positive inside
    if (signed < nearest) {
      nearest = signed;
      inward = new Vec2(-e.y / len, e.x / len).angle();
    }
  }
  if (nearest < -eps) return null;
  // Outside, a point's distance to the shape is its distance to the nearest
  // FACE, and an edge line can run far closer than its face does: past the tip
  // of a sliver both long edges' lines pass within eps of a point centimetres
  // beyond it. The oil lantern's cap corner stands 31.8 mm off the tip of a
  // 1.5 cm sliver its outline was cut into, inside 1.4 mm of both its lines,
  // and was called buried; a contact against the rock above then took the
  // sliver's far face 5.15 m deep, and the lantern hung on it (`session-732f`
  // f518). A point at a corner was answered above, so one within eps of the
  // outline here is on a face, the one whose line is nearest.
  if (nearest < 0 && distanceToLoop(verts, p) > eps) return null;
  if (nearest > eps) return { start: 0, len: TAU };
  return { start: inward - Math.PI / 2, len: Math.PI };
}

// How far `p` is from the loop's outline: the nearest point of any face.
function distanceToLoop(verts: readonly Vec2[], p: Vec2): number {
  let best = Infinity;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i]!;
    const ab = verts[(i + 1) % verts.length]!.sub(a);
    const lenSq = ab.lengthSquared();
    const t = lenSq < 1e-24 ? 0 : Math.max(0, Math.min(1, p.sub(a).dot(ab) / lenSq));
    best = Math.min(best, p.distanceTo(a.add(ab.mul(t))));
  }
  return best;
}

function wrapTau(a: number): number {
  const m = a % TAU;
  return m < 0 ? m + TAU : m;
}

function arcHolds(arc: Arc, angle: number): boolean {
  return wrapTau(angle - arc.start) <= arc.len;
}

// Total angle the arcs cover between them, counting overlaps once.
function coveredAngle(arcs: readonly Arc[]): number {
  const spans: Array<[number, number]> = [];
  for (const a of arcs) {
    if (a.len >= TAU - 1e-9) return TAU;
    const s = wrapTau(a.start);
    if (s + a.len <= TAU) spans.push([s, s + a.len]);
    else {
      spans.push([s, TAU]);
      spans.push([0, s + a.len - TAU]);
    }
  }
  spans.sort((x, y) => x[0] - y[0]);
  let total = 0;
  let start = 0;
  let end = -1;
  for (const [s, e] of spans) {
    if (end < 0) {
      start = s;
      end = e;
    } else if (s > end) {
      total += end - start;
      start = s;
      end = e;
    } else if (e > end) {
      end = e;
    }
  }
  return end < 0 ? 0 : total + (end - start);
}

// Is `vertex` still a convex corner of the union of `shapes`? `shapes` must
// include the one the vertex belongs to - it is the shape that establishes there
// is a corner there at all, and leaving it out would call every vertex exposed.
export function isExposedCorner(
  vertex: Vec2,
  shapes: Iterable<ShapeTransform>,
  eps = CORNER_EPSILON,
): boolean {
  const arcs: Arc[] = [];
  for (const s of shapes) {
    const arc = interiorArcAt(s, vertex, eps);
    if (arc) arcs.push(arc);
  }
  return coveredAngle(arcs) < Math.PI - FLAT_EPSILON;
}

// Half-extents of a shape's world-axis-aligned bounding box, about its own
// `globalPosition`. Rejecting a pair whose boxes are apart is what keeps a
// narrowphase off pairs that cannot touch, and it is only sound if the box
// really does contain the shape at its current rotation - so the rotation is
// applied here rather than a local extent being reused, which would be a box
// that shrinks as a rect turns and starts missing contacts at 45°.
export function shapeExtents(t: ShapeTransform): Vec2 {
  const s = t.shape;
  if (s.kind === "circle") return new Vec2(s.radius, s.radius);
  const slot = trigSlot(t.globalRotation);
  const c = Math.abs(TRIG_COS[slot]!);
  const sn = Math.abs(TRIG_SIN[slot]!);
  if (s.kind === "rect") {
    const hw = s.size.x / 2;
    const hh = s.size.y / 2;
    return new Vec2(hw * c + hh * sn, hw * sn + hh * c);
  }
  // A convex loop's box is its widest vertex on each axis, taken rotated. The
  // support-point form (max |v·x̂|, max |v·ŷ|) is the same answer and no cheaper
  // at four to eight vertices.
  let ex = 0;
  let ey = 0;
  for (const v of s.verts) {
    const r = v.rotated(t.globalRotation);
    ex = Math.max(ex, Math.abs(r.x));
    ey = Math.max(ey, Math.abs(r.y));
  }
  return new Vec2(ex, ey);
}

// A CollisionShape2D attached to a body. Its global transform is the body's
// transform, offset by the shape's own mount point (zero for the single-shape
// bodies that make up most of the project).
export interface ShapeTransform {
  readonly globalPosition: Vec2;
  readonly globalRotation: number;
  readonly shape: Shape;
  // The vertex loop at this transform, cached against it where the transform
  // is a live shape's (see `CollisionShape2D.worldVertices`). Optional because
  // a transform can be a plain placement with no identity to cache on.
  worldVertices?(): readonly Vec2[];
  // Whether vertex `i` is a corner of the whole body rather than a join a
  // sibling piece swallows, and whether the face leaving vertex `i` is a seam
  // two pieces of the body share (`CollisionShape2D`). A plain placement has
  // no siblings and answers neither: every corner and face is its own.
  isVertexExposed?(i: number): boolean;
  isFaceInternal?(i: number): boolean;
  // How a point inside this piece leaves its whole body, answered by one piece
  // per point (`CollisionShape2D.surfaceExit`). A plain placement is a body of
  // its own, whose seams there are none of to ask about.
  surfaceExit?(p: Vec2): { point: Vec2; normal: Vec2; dist: number } | null;
}
