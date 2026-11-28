// Bezier-path geometry: flattening a node list with cubic tangent handles into
// a polyline, walking arc length along it, and projecting a point onto it. Pure
// functions with no controller state and no DOM, so they are checked directly
// by `cli camera` and `cli movers` rather than through a level.
//
// SHARED, and that is the point of it being here rather than beside either
// caller. A camera path (`CameraPathData`) and a body's travel route
// (`LevelBodyData.moveNodes`) are the same object - an authored curve with a
// direction and an arc length - and the two would otherwise carry two
// flatteners, two arc-length indices and two answers to "where is s metres
// along this". The camera reads it render-side; the mover build reads it
// sim-side, which is why nothing in here may touch a clock or a DOM.
//
// FRAME. An index is built in WORLD space: the local nodes are transformed by
// an (origin, rot) once at construction and never again, since nothing mutates
// a path at runtime. Every function here therefore takes and returns world
// points and no caller transforms anything - unlike `pointInRegion`, which
// tests in the region's local frame because a rect and a polygon have no world
// form to test against.
//
// ARC LENGTH is the coordinate everything is expressed in: `s` metres from the
// first node along the polyline. It is what makes "the camera leads the player
// by `lookahead` metres" and "the cart is `s` metres round the track" a single
// addition, and it is monotone along the path even where the path passes near
// itself, which is what the camera's windowed projection below leans on.

import { dmath } from "../engine/dmath";
import { Vec2 } from "../engine/vec2";

// Below this a segment has no direction to project onto and is treated as a
// point: duplicate consecutive verts are legal input (the editor's dedupe is a
// convenience, not a guarantee) and must contribute zero length rather than a
// division by zero.
const MIN_SEGMENT = 1e-12;

// One node of a path as the geometry deals with it: a point and its two tangent
// handles, as offsets from that point. Both zero = a corner.
export interface PathNode {
  p: Vec2;
  in: Vec2;
  out: Vec2;
}

// Metres of control polygon per flattening sample, by DEFAULT. A cubic never
// strays further from its control polygon than the polygon's own slack, so
// sampling at this spacing keeps the chordal error well under a centimetre on
// the segment lengths a level authors - far below the metres `range` is
// measured in.
//
// A default rather than the step, because the two callers want different ones
// for a reason that is not about accuracy. A mover's pace is quantised to this
// (`PACE_STEP` in `level/movers.ts`) and is SIM-SIDE, so changing it would
// diverge every recorded mover replay; the camera's route is render-side and
// reaches the sim through nothing, so it is free to sample as finely as it
// likes and does (`CAMERA_SAMPLE_STEP`). What a finer step buys the camera is
// not a truer curve but a CONTINUOUS projection: the closest point to a vertex
// sits on that vertex for the whole wedge of its normal cone, so the coarser
// the polyline the longer the arc length stands still while the player goes on
// moving (see `plans/camera-motion.md`).
export const PATH_FLATTEN_STEP = 0.25;

// Hard cap per edge, as the metres of control polygon one authored edge may
// spend samples on, so a pathological handle (one dragged a hundred metres out)
// cannot turn one authored node into unbounded points.
//
// A LENGTH rather than a count, because the count is a function of the step: at
// the 25 cm default it is the 64 samples it has always been, and at the
// camera's 2 cm it is 800 - the same 16 m of curve either way, which is the
// statement that was meant. A count held fixed across both would silently
// coarsen the camera's sampling on exactly the long bends it is finest for.
const MAX_EDGE_CONTROL = 16;

// The on-disk node form as the geometry's own, with absent handles read as zero.
// One conversion, so the level format's optional fields and this module's plain
// vectors cannot drift apart about what "no handle" means.
export function pathNodesOf(
  verts: readonly { x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number }[],
): PathNode[] {
  return verts.map((v) => ({
    p: new Vec2(v.x, v.y),
    in: new Vec2(v.inX ?? 0, v.inY ?? 0),
    out: new Vec2(v.outX ?? 0, v.outY ?? 0),
  }));
}

// A node list as the polyline everything downstream rides.
//
// This is the whole of what curved paths cost. The camera, the projection, the
// arc length, the corridor and the debug overlay all work on a polyline, and a
// flattened cubic IS one - so the curve is a property of how the points are
// produced and of nothing else. Sampling density is what buys the smoothness,
// and `CAMERA_FOLLOW_TAU` takes care of whatever is left.
//
// An edge whose two facing handles are both zero contributes NOTHING but its
// endpoint, so a path of corners flattens to exactly its own nodes and every
// polyline path is bit-identical to what it was before handles existed.
export function flattenPath(nodes: readonly PathNode[], step = PATH_FLATTEN_STEP): Vec2[] {
  return flattenPathNodes(nodes, step).points;
}

// The same flattening, also answering WHERE each authored node landed in the
// polyline - `nodeAt[i]` is the index of node i's own point in `points`. A
// node's keys (see `CameraPathVert`) are read off at its arc length, and the
// arc length of a node is only known once the curve into it is flattened; a
// key looked up by node index alone would sit at the wrong `s` on any curved
// edge.
export function flattenPathNodes(
  nodes: readonly PathNode[],
  step = PATH_FLATTEN_STEP,
): {
  points: Vec2[];
  nodeAt: number[];
} {
  if (nodes.length === 0) return { points: [], nodeAt: [] };
  const out: Vec2[] = [nodes[0]!.p];
  const nodeAt: number[] = [0];
  for (let i = 0; i + 1 < nodes.length; i++) {
    const a = nodes[i]!;
    const b = nodes[i + 1]!;
    const c1 = a.p.add(a.out);
    const c2 = b.p.add(b.in);
    if (a.out.lengthSquared() === 0 && b.in.lengthSquared() === 0) {
      out.push(b.p);
      nodeAt.push(out.length - 1);
      continue;
    }
    const control = a.p.distanceTo(c1) + c1.distanceTo(c2) + c2.distanceTo(b.p);
    const cap = Math.max(2, Math.ceil(MAX_EDGE_CONTROL / step));
    const n = Math.min(cap, Math.max(2, Math.ceil(control / step)));
    for (let k = 1; k <= n; k++) out.push(cubicAt(a.p, c1, c2, b.p, k / n));
    // The last sample is t = 1, which is exactly the node.
    nodeAt.push(out.length - 1);
  }
  return { points: out, nodeAt };
}

// De Casteljau, written out: a cubic at parameter t.
export function cubicAt(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, t: number): Vec2 {
  const u = 1 - t;
  return p0
    .mul(u * u * u)
    .add(p1.mul(3 * u * u * t))
    .add(p2.mul(3 * u * t * t))
    .add(p3.mul(t * t * t));
}

// The distance along `dir` that lands on the ellipse with semi-axes `ax`, `ay`.
//
// This is how every per-axis distance measured OFF a path is resolved into the
// one reach the geometry deals in: moving by `L` along `dir` displaces by
// `L * dir`, and this is the `L` that puts that displacement on the ellipse. So
// a horizontal direction takes `ax`, a vertical one `ay`, and a diagonal what
// fits between - which is the whole point of the pairs, since a 16:9 frame has
// far less screen above and below the player than either side of them.
//
// It answers CONTAINMENT - a displacement is inside the ellipse or it is not -
// which is what the corridor, its band and the release ask, and what they are
// drawn as. The pairs measured ALONG the route are `axisBlend` below, for the
// one reason written out there: a zero axis.
//
// `dir` need not be normalised, and a zero one answers `ax`: a path with
// nowhere left to go is horizontal as far as this is concerned.
//
// Here rather than in the controller because the corridor SWEEP in
// `shapePath.ts` resolves the same ellipse at every sample it draws, and the
// drawing must not depend on the controller.
export function ellipseReach(ax: number, ay: number, dir: Vec2): number {
  const a = Math.max(1e-6, ax);
  const b = Math.max(1e-6, ay);
  const len = dir.length();
  if (len < 1e-9) return a;
  return 1 / dmath.hypot(dir.x / len / a, dir.y / len / b);
}

// The distance ALONG a route heading in `dir` that the per-axis pair `ax`, `ay`
// asks for: `ax` on a horizontal route, `ay` on a vertical one, and a blend of
// the two by heading in between - `ax * cos^2 + ay * sin^2`, which is the one
// convex combination the direction itself hands over, its squared components
// already summing to one.
//
// This is the pair read as TWO AMOUNTS, and it is how every per-axis distance
// measured along the route resolves: the camera's lead and the slack that lead
// is measured with. Distances measured OFF the route - a path's corridor, its
// falloff band, its release - go through `ellipseReach` instead, because those
// are containment: a displacement is inside the ellipse or it is not, and the
// zone is drawn as exactly that ellipse.
//
// What separates the two is a ZERO AXIS. A degenerate ellipse is a flat line
// segment, so `ellipseReach(2, 0, dir)` is a micron for every heading but the
// exactly horizontal one - a route three degrees off the flat gets no lead at
// all, which is not what an author typing a zero meant. Here a zero axis simply
// contributes nothing: `axisBlend(2, 0, dir)` is the full 2 m along the flat,
// 1.9 m over a gentle slope, and nothing at all up a shaft.
//
// The price is that on a diagonal the lead's DISPLACEMENT is no longer inside
// the pair - it is the arc length that blends, not the point it lands on - so a
// 45-degree route overshoots the tighter axis by a few percent. The two cannot
// both hold: if the vertical displacement may never exceed `ay`, then `ay = 0`
// forbids leading on anything but a perfectly flat route, which is the very
// behaviour a zero is being typed to ask for the opposite of.
//
// Isotropic pairs are untouched - `axisBlend(a, a, dir) === a` for every
// heading, exactly as `ellipseReach(a, a, dir)` is - so the two answers only
// ever differ where the two axes do.
//
// `dir` need not be normalised, and a zero one answers `ax`, as `ellipseReach`
// does: a path with nowhere left to go is horizontal as far as this is
// concerned.
export function axisBlend(ax: number, ay: number, dir: Vec2): number {
  const a = Math.max(0, ax);
  const b = Math.max(0, ay);
  const lenSq = dir.lengthSquared();
  if (lenSq < 1e-18) return a;
  return (a * dir.x * dir.x + b * dir.y * dir.y) / lenSq;
}

// READONLY throughout: an index is built once and read for ever, and a rail's
// curve (`RailCurve` in engine/shapes.ts) is one of these under another name -
// the field names are shared so a curve is passed straight to the functions
// below rather than restating any of them.
export interface PolylineIndex {
  // World-space verts in direction-of-travel order.
  verts: readonly Vec2[];
  // cum[i] = arc length from verts[0] to verts[i]. Same length as `verts`.
  cum: readonly number[];
  total: number;
  // nodeS[i] = arc length of the i-th AUTHORED node, when the polyline came
  // from `flattenPathNodes` and the caller said so; empty when it did not.
  // It is what a node's keys are placed at along the route.
  nodeS: readonly number[];
  // Bounding boxes over runs of segments, for the projection to skip whole
  // stretches of a long polyline with (see `withProjectionBlocks`). Absent on
  // every index that has not asked for them, which is every SIM-side one.
  blocks?: readonly PolylineBlock[];
}

// One run of segments and the box that contains it (see `withProjectionBlocks`).
export interface PolylineBlock {
  // Segment indices [i0, i1) - segment i runs verts[i] to verts[i + 1].
  i0: number;
  i1: number;
  // The arc lengths the run spans, so a WINDOWED projection can skip it
  // without looking at the geometry at all.
  s0: number;
  s1: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

// Segments per block. Big enough that the boxes are a small fraction of the
// polyline and small enough that a box is local: at the camera's 2 cm sampling
// one block is about 1.3 m of route, which is the scale the corridor and the
// tracking window already work at.
const PROJECT_BLOCK = 64;

// The same index with a block list attached, so `projectOntoPolyline` can skip
// the stretches of the route that cannot hold the answer.
//
// OPT-IN, and that is the whole reason it is a second function rather than
// part of `buildPolylineIndex`. The skip is exact in real arithmetic - a box
// is a lower bound on the distance to everything inside it, and a block is only
// skipped when that bound is already worse than the best answer so far - but
// the bound is computed in floats, so a projection onto a route with two
// exactly equidistant branches could in principle answer the other one. That is
// nothing to a camera and it is the contract to a RAIL (`lib/rail.ts` projects
// sim-side, and bit-identity is what every recorded replay rests on), so only
// the camera asks for it.
//
// It is worth asking for because the camera's route is 6885 points on the
// river level: the corridor sweep tests one global projection per sample it
// draws, which is quadratic in the sampling, and measured 1.4 s a sweep without
// this and 40 ms with it.
export function withProjectionBlocks(ix: PolylineIndex): PolylineIndex {
  const { verts, cum } = ix;
  if (verts.length < 2) return ix;
  const blocks: PolylineBlock[] = [];
  for (let i0 = 0; i0 + 1 < verts.length; i0 += PROJECT_BLOCK) {
    const i1 = Math.min(i0 + PROJECT_BLOCK, verts.length - 1);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    // Through i1 inclusive: the last segment of the run ends on that vertex.
    for (let i = i0; i <= i1; i++) {
      const v = verts[i]!;
      if (v.x < minX) minX = v.x;
      if (v.x > maxX) maxX = v.x;
      if (v.y < minY) minY = v.y;
      if (v.y > maxY) maxY = v.y;
    }
    blocks.push({ i0, i1, s0: cum[i0]!, s1: cum[i1]!, minX, minY, maxX, maxY });
  }
  return { ...ix, blocks };
}

// The square of the shortest distance from `p` to a block's box - zero inside
// it - which is a lower bound on the distance to every segment the block holds.
function blockDistSq(b: PolylineBlock, p: Vec2): number {
  const dx = Math.max(0, b.minX - p.x, p.x - b.maxX);
  const dy = Math.max(0, b.minY - p.y, p.y - b.maxY);
  return dx * dx + dy * dy;
}

export function buildPolylineIndex(
  verts: readonly Vec2[],
  origin: Vec2 = Vec2.ZERO,
  rot = 0,
  // Index into `verts` of each authored node (see `flattenPathNodes`).
  nodeAt: readonly number[] = [],
): PolylineIndex {
  const world = verts.map((v) => v.rotated(rot).add(origin));
  const cum: number[] = world.length ? [0] : [];
  for (let i = 1; i < world.length; i++) {
    cum.push(cum[i - 1]! + world[i]!.distanceTo(world[i - 1]!));
  }
  return {
    verts: world,
    cum,
    total: cum.length ? cum[cum.length - 1]! : 0,
    nodeS: nodeAt.map((i) => cum[i] ?? 0),
  };
}

// The world point at arc length `s`, clamped to [0, total]. Clamping is the
// correct degenerate behaviour for the lookahead target: near the end of the
// path the camera comes to rest on the end rather than sliding off past it.
// A BINARY SEARCH on `cum`, which is what it is allowed to be: arc length is
// non-decreasing along the polyline by construction, so the first segment
// ending at or past `t` is a lower bound and nothing before it can hold `t`.
// The answers are identical to the linear scan this replaces - same segment,
// same interpolation - and `point-at-arc-length` and the `flatten-*` cases are
// what say so.
//
// It is here because the camera's route is now sampled at 2 cm (see
// `CAMERA_SAMPLE_STEP`): the river level is about 6000 points and this is
// called several times a frame by the lead, the tangent and the sweep, so a
// scan over the whole polyline per call is the one place the finer sampling
// would have been paid for in time rather than in memory.
export function pointAtArcLength(ix: PolylineIndex, s: number): Vec2 {
  const { verts, cum } = ix;
  if (verts.length === 0) return Vec2.ZERO;
  const t = Math.min(Math.max(s, 0), ix.total);
  // The first segment whose END is at or past `t`, by bisection on its end.
  let lo = 0;
  let hi = verts.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid + 1]! < t) lo = mid + 1;
    else hi = mid;
  }
  // A zero-length segment holds no interval, so `t` belongs to whichever
  // segment after it does - exactly the scan's own rule, and the reason the
  // search cannot simply answer `lo`.
  for (let i = lo; i + 1 < verts.length; i++) {
    const s0 = cum[i]!;
    const len = cum[i + 1]! - s0;
    if (len < MIN_SEGMENT) continue;
    return verts[i]!.add(verts[i + 1]!.sub(verts[i]!).mul((t - s0) / len));
  }
  return verts[verts.length - 1]!;
}

// The closest point on the polyline to `p`, as the arc length of that point and
// the distance to it.
export function projectOntoPolyline(ix: PolylineIndex, p: Vec2): { s: number; dist: number } {
  return projectRange(ix, p, 0, ix.total);
}

// The same, restricted to arc lengths in [sMin, sMax].
//
// This exists because the global query is DISCONTINUOUS wherever the path
// passes near itself: on a switchback one frame's projection can teleport many
// metres of arc length, taking the lookahead target with it, and no blend can
// help because the rule in force has not changed. Confining the query to a
// window around last frame's answer keeps the projection on the branch the
// player is actually riding, and lets the distance to that branch grow past the
// release threshold instead of silently jumping to the other one.
export function projectOntoPolylineWindow(
  ix: PolylineIndex,
  p: Vec2,
  sMin: number,
  sMax: number,
): { s: number; dist: number } {
  const lo = Math.min(Math.max(sMin, 0), ix.total);
  const hi = Math.min(Math.max(sMax, lo), ix.total);
  return projectRange(ix, p, lo, hi);
}

function projectRange(
  ix: PolylineIndex,
  p: Vec2,
  sLo: number,
  sHi: number,
): { s: number; dist: number } {
  const { verts, blocks } = ix;
  const best = { s: sLo, dist: Infinity };
  // Blocks in route order, so the "strictly closer" tie-break below still keeps
  // the EARLIEST answer; a block is skipped only when it cannot hold anything
  // closer than a distance already ACHIEVED, so the answer is the scan's own
  // (see `withProjectionBlocks`). No blocks is one run over the whole polyline.
  //
  // The bound has to come from somewhere before the ordered pass, and that is
  // the whole of this preamble. Scanning in route order alone, the first block
  // sets the bound - and the first block of a 124 m route is nowhere near a
  // player standing in the middle of it, so the bound stays metres wide and
  // nothing is skipped until the scan arrives at the answer: measured on the
  // river level's path, blocks alone took 18 us a projection and this takes
  // 0.8 us. So the nearest block by its BOX is scanned first, purely to earn a
  // bound, and the ordered pass then starts from scratch with it in hand.
  const runs = blocks?.length ?? 1;
  let bound = Infinity;
  if (blocks) {
    let near = -1;
    let nearDist = Infinity;
    for (let b = 0; b < runs; b++) {
      const blk = blocks[b]!;
      if (blk.s1 < sLo || blk.s0 > sHi) continue;
      const d = blockDistSq(blk, p);
      if (d < nearDist) {
        nearDist = d;
        near = b;
      }
    }
    if (near >= 0) {
      const blk = blocks[near]!;
      const probe = { s: sLo, dist: Infinity };
      scanSegments(ix, p, sLo, sHi, blk.i0, blk.i1, probe);
      bound = probe.dist;
    }
  }
  for (let b = 0; b < runs; b++) {
    let from = 0;
    let to = verts.length - 1;
    if (blocks) {
      const blk = blocks[b]!;
      if (blk.s1 < sLo || blk.s0 > sHi) continue;
      // A hair of slack on the comparison, because the two sides can be the
      // SAME distance - a block whose nearest box corner IS the answer, which
      // is every block holding a straight leg the player stands off the end of
      // - and they are computed by different routes (a hypot on one side, two
      // subtractions on the other), so exact equality is not reliably decided.
      // Erring this way only ever scans a block that could have been skipped;
      // erring the other way throws the answer itself away.
      const cut = Math.min(bound, best.dist);
      if (blockDistSq(blk, p) > cut * cut * (1 + 1e-12)) continue;
      from = blk.i0;
      to = blk.i1;
    }
    scanSegments(ix, p, sLo, sHi, from, to, best);
  }
  if (best.dist === Infinity) {
    // No segment overlapped the window: a path of coincident verts, or one
    // whose only segments are zero-length. The clamped point is still an answer.
    const s = Math.min(Math.max(sLo, 0), ix.total);
    return { s, dist: pointAtArcLength(ix, s).distanceTo(p) };
  }
  return { s: best.s, dist: best.dist };
}

// The nearest point on segments [i0, i1) to `p`, restricted to arc lengths in
// [sLo, sHi], accumulated into `best` - which the caller seeds and reads.
//
// Accumulated rather than returned because it is run twice per projection over
// different ranges (see `projectRange`), and the only thing that may differ
// between the two runs is which `best` they write into.
function scanSegments(
  ix: PolylineIndex,
  p: Vec2,
  sLo: number,
  sHi: number,
  i0: number,
  i1: number,
  best: { s: number; dist: number },
): void {
  const { verts, cum } = ix;
  const px = p.x;
  const py = p.y;
  // The vector arithmetic written out in scalars, with no `Vec2` made per
  // segment: this loop is the whole cost of the camera corridor's sweep (a
  // projection per sample drawn), and five short-lived vectors a segment were
  // over half of it (2026-11-28). The operations are `Vec2`'s own, in its
  // order - `d = b - a`, `(p - a) . d`, `a + d * t`, `|p - q|` - so every
  // answer is bit for bit what it was, which the sim-side callers (rails, the
  // shapes) and every recorded replay depend on.
  for (let i = i0; i < i1; i++) {
    const s0 = cum[i]!;
    const s1 = cum[i + 1]!;
    const lo = Math.max(s0, sLo);
    const hi = Math.min(s1, sHi);
    if (lo > hi) continue;
    const len = s1 - s0;
    const a = verts[i]!;
    const ax = a.x;
    const ay = a.y;
    let s = lo;
    let qx = ax;
    let qy = ay;
    if (len >= MIN_SEGMENT) {
      const b = verts[i + 1]!;
      const dx = b.x - ax;
      const dy = b.y - ay;
      const along = s0 + (((px - ax) * dx + (py - ay) * dy) / (len * len)) * len;
      s = Math.min(hi, Math.max(lo, along));
      const t = (s - s0) / len;
      qx = ax + dx * t;
      qy = ay + dy * t;
    }
    const ex = px - qx;
    const ey = py - qy;
    const dist = Math.sqrt(ex * ex + ey * ey);
    // Strictly closer, so a tie at a shared vertex keeps the earlier segment -
    // which reports the same `s` either way, the corner being one point.
    if (dist < best.dist) {
      best.dist = dist;
      best.s = s;
    }
  }
}

// How much arc length either side of `s` the tangent below is measured over.
//
// A corner therefore turns a body aligned to the route over half a metre of
// track rather than in one frame. The number is a statement about how sharply a
// rideable thing may turn, which is why it is a length rather than a count of
// samples: measured between adjacent polyline vertices instead, a corner between
// two straight legs would spread its whole turn over an entire 4 m leg (a
// straight leg flattens to its two endpoints) while the same corner on a curved
// one turned within centimetres - the same authored shape reading differently
// for a reason that is about the flattener rather than about the route.
export const TANGENT_WINDOW = 0.25;

// The direction the route runs at arc length `s`, as a unit vector, clamped to
// [0, total] like `pointAtArcLength`.
//
// Read off the flattened polyline rather than differentiated from the cubic, so
// it is the tangent of the curve everything ELSE rides: a body aligned to the
// route and the route it is drawn on cannot disagree about which way the track
// points.
//
// The chord across a WINDOW rather than the segment's own direction, and that is
// the whole of the function. A segment's direction is constant along it, so
// answering with it makes the tangent a STAIRCASE - a body aligned to the route
// would hold one angle for a whole segment and then turn the entire
// segment-to-segment angle on the single frame it crossed the vertex, which is a
// jerk on screen and a contact-velocity spike for anything riding it. On a
// smooth stretch the chord's direction is the tangent at its midpoint, so the
// window costs a curve nothing; what it spreads is a CORNER, over
// `TANGENT_WINDOW` either side of it.
//
// The window clamps at the ends of an OPEN route, so the tangent at `s = 0` is
// the direction the route sets off in over its first quarter-metre - which is
// the right answer to "which way does this start". A `closed` route has no ends
// to clamp at and wraps instead; see below for why that is load-bearing.
//
// A degenerate path (one point, or all points coincident, or a route shorter
// than the window that doubles back on itself) answers `Vec2.RIGHT`, the same
// nothing-to-go-on default `ellipseReach` takes.
export function tangentAtArcLength(ix: PolylineIndex, s: number, closed = false): Vec2 {
  if (ix.verts.length < 2 || ix.total <= 0) return Vec2.RIGHT;
  const total = ix.total;
  // A CLOSED route has no ends, so the window must not clamp at them: it wraps,
  // and the two samples straddle the seam exactly as they straddle any other
  // point. Clamped, the seam frame reads two one-sided chords over opposite
  // halves of the window, which differ by the route's own turn across it - on a
  // 2 m circuit that is 0.13 rad delivered in one frame, an 8 rad/s kick handed
  // to whatever is riding the platform. It is the same seam `buildMoveRoute`
  // repeats node zero's keys across and the same one `repeat` guards with
  // `teleported`; the tangent needs its own answer to it.
  if (closed) {
    const t = ((s % total) + total) % total;
    const at = (x: number): Vec2 => pointAtArcLength(ix, ((x % total) + total) % total);
    const d = at(t + TANGENT_WINDOW).sub(at(t - TANGENT_WINDOW));
    return d.lengthSquared() < 1e-18 ? Vec2.RIGHT : d.normalized();
  }
  const t = Math.min(Math.max(s, 0), total);
  const lo = Math.max(0, t - TANGENT_WINDOW);
  const hi = Math.min(total, t + TANGENT_WINDOW);
  const d = pointAtArcLength(ix, hi).sub(pointAtArcLength(ix, lo));
  return d.lengthSquared() < 1e-18 ? Vec2.RIGHT : d.normalized();
}

// The angle of that direction. Its own function because both callers want the
// angle rather than the vector, and `atan2` on a tangent is the kind of line
// that gets written slightly differently in two places.
export function tangentAngleAt(ix: PolylineIndex, s: number, closed = false): number {
  const d = tangentAtArcLength(ix, s, closed);
  return dmath.atan2(d.y, d.x);
}

// One cubic edge split at t = 1/2, as the four handle offsets the split leaves
// behind: the edge's own two are shortened and the new node between them gets a
// pair of its own.
//
// De Casteljau, so the two halves TOGETHER are the curve that was there - a
// bowed edge gains a node and changes shape by nothing. Splitting the chord
// instead would straighten the edge the moment it was subdivided, which is the
// one thing an insert must not do.
//
// Offsets rather than control points, because that is how both node forms store
// a handle (see `PathNode`): the caller writes them straight onto the nodes.
export function splitCubicAtHalf(
  a: PathNode,
  b: PathNode,
): { mid: Vec2; outA: Vec2; inB: Vec2; inMid: Vec2; outMid: Vec2 } {
  const c1 = a.p.add(a.out);
  const c2 = b.p.add(b.in);
  const m1 = a.p.add(c1).mul(0.5);
  const m2 = c1.add(c2).mul(0.5);
  const m3 = c2.add(b.p).mul(0.5);
  const n1 = m1.add(m2).mul(0.5);
  const n2 = m2.add(m3).mul(0.5);
  const mid = n1.add(n2).mul(0.5);
  return { mid, outA: m1.sub(a.p), inB: m3.sub(b.p), inMid: n1.sub(mid), outMid: n2.sub(mid) };
}

// The Catmull-Rom tangent at every node: a third of the chord between a node's
// two neighbours, which is the standard interpolating spline and what "smooth
// this" means - the curve still passes through every authored point and only
// the way it arrives at them changes. End nodes take the one neighbour they
// have, so a two-node path smooths to exactly the straight line it already was.
//
// `wrap` treats the list as a closed loop, so a route that comes back round to
// its first node is smooth THROUGH it rather than cornering there.
export function smoothTangents(
  points: readonly Vec2[],
  wrap = false,
): { in: Vec2; out: Vec2 }[] {
  const n = points.length;
  return points.map((p, i) => {
    const prev = points[wrap ? (i - 1 + n) % n : i - 1] ?? p;
    const next = points[wrap ? (i + 1) % n : i + 1] ?? p;
    const t = next.sub(prev).div(3);
    return { in: t.neg(), out: t };
  });
}
