// Rails - the thin bars the manacle clamps AROUND rather than bites into, and
// then slides along: a zipline, a pipe, the handle of a hanging lantern.
//
// A rail is an authored CURVE with a width (`ShapeData`'s `curve`, with
// `CollisionObjectData.rail` set), stroked at load into the convex pieces the
// engine collides as (`lib/stroke.ts`) and leaving behind the one thing this
// module is about: the curve itself, as a `RailCurve` on every one of those
// pieces. The cuff's centre lives on that curve, so where the ring may stand,
// which way the bar runs under it and how far it may travel are all read off
// the line the author drew rather than derived from a box's proportions.
//
// What a rail is NOT is a body. The clamp is a `RopeAttachment` on the rail's
// own body whose contact can move, so the anchored chain keeps every rule it
// has - the rail on a static is a fixed anchor, the rail on a hanging lantern
// is a lever on that lantern, the winch, the credits, the refusals - and
// sliding is one term inside the length solve (see
// `Rope.correctShapePositionAndRotation`). The hook body itself is removed when
// it clamps, exactly as when it bites.
//
// The cuff is treated as MASSLESS. A quarter-kilo ring under a fifty-kilo
// ball's pull accelerates at thousands of m/s², so within a frame it is
// wherever force balance puts it, and force balance for a ring on a bar is the
// friction cone: while the pull stays inside the cone the ring is stuck, and
// when it leaves the ring runs along the bar until the pull is back on the
// cone's edge. The slide is therefore solved geometrically rather than
// integrated - there is no ring velocity to keep - and that is what makes a
// ball under a frictionless rail coast at constant speed with a vertical chain
// (a zipline), and under a rail with friction `mu` decelerate at `mu·g` with the
// chain trailing at `atan(mu)`, which is Coulomb friction exactly.
//
// The cuff is a RING, not a pin. Its inside RESTS on the bar at one point and
// everything else about it hangs from that point, the way a chain link laid
// over a rod does: the pull does not shift the ring sideways, it swings it,
// and the ring's centre - where the chain ends and the drawn cuff is centred -
// travels the arc of its own bore about the contact (`seat`). That is what
// the anchor, the drawn cuff and the chain hanging off it all read from, so
// the ring can never be drawn spinning about the middle of a bar it is only
// resting on.
//
// Massless to the BALL is not the same as stateless. Three things about the
// ring are its own and are carried from frame to frame rather than re-derived
// from whatever the chain happens to be doing (see `RopeClamp`):
//
//   - which SURFACE of the bar it rests on (`side`), which changes only when
//     the pull clearly comes from the other side of the bar;
//   - how far it has TILTED on that surface (`tilt`), which follows the pull
//     - or gravity, when nothing is pulling - at a bounded rate and never past
//     the angle the bar's own thickness jams it at;
//   - how fast it is RUNNING along the bar (`speed`), which is what lets a
//     ring on a vertical bar fall the moment it is threaded on, and a ring on
//     a zipline keep coasting after the chain goes slack.
//
// Re-deriving the first two from the pull every frame was the version before
// this one, and it had the failures a derived quantity always has: a facing
// with a sign rule that flipped end for end as the pull crossed the bar, a
// ring that tilted to lie flat along a bar it should have jammed on, and no
// answer at all when the chain was slack. A state cannot flip between frames,
// and the ring falls because it has a speed to fall with.

import { Vec2 } from "../engine/vec2";
import { Mathf } from "../engine/mathf";
import { dmath } from "../engine/dmath";
import { bumpTransformEpoch, PhysicsBody2D, type CollisionObject2D } from "../engine/body";
import { bodyContainsPoint, circleOverlap, sweepCircle } from "../engine/collision";
import { rectShape, shapeWorldVertices, type RailCurve, type RootRail, type ShapeTransform } from "../engine/shapes";
import { shapeContacts } from "../engine/manifold";
import { SolverStats } from "../engine/solverStats";
import { buildPolylineIndex, pointAtArcLength, projectOntoPolyline, tangentAtArcLength } from "./path";
import { RopeAttachment, RopeContact } from "./ropeContact";
import { Intersections } from "./intersections";
import { IntersectionStatus } from "./types";
import { MANACLE_BORE, MANACLE_LENGTH, MANACLE_REACH, MANACLE_RADIUS, MANACLE_THICKNESS } from "./manacle";

// Rubber on steel, which is what `friction: 1` means everywhere else in the
// level format (0 = ice, 1 = rubber). The cone test is a pure direction, so
// what these set is the angle the chain's pull may make with the rail's
// NORMAL before the cuff gives way - `atan(mu_s)`, 56° - and where a running
// cuff holds it, `atan(mu_k)`, 54.5°. A hanging ball's own weight is already
// off the normal by the rail's slope, so on a 30° bar the ball may swing 26°
// downhill of plumb before the cuff moves. Scaled by the body's authored
// `friction` exactly as a rigid body's contact friction is, so a zipline
// authored at `friction: 0.1` is slick.
//
// They started at 0.35 / 0.3 and then 0.8 / 0.6, and both read as no grip:
// at 19° every ordinary swing crept the cuff 15-20 cm along a friction-1 bar
// (`session-526f`), and at 31° a 30° slope was the balance point, so the ball
// hanging still rode the cuff down the whole bar at 1 m/s (`session-212f`).
// The gap between the two is kept small on purpose: a breakaway runs the cuff
// from the static cone to the kinetic one in a frame and frees
// `across·(1/cos a_s − 1/cos a_k)` of chain doing it, which at these two is
// 8% of the span rather than the 43% a 2.0 / 1.5 pair would drop the ball by.
// Both are still guesses to be PLAYED; `cli rails` pins Coulomb's law against
// them rather than pinning them.
export const RAIL_STATIC_FRICTION = 1.5;
export const RAIL_KINETIC_FRICTION = 1.4;

// The step a branch's centreline is walked at to find where another branch is
// in the ring's way (`rootBlocked`), and the precision its edges are then
// bisected to, metres. A branch is never thinner than `MIN_TAPER_TIP` and the
// ring is wider than that, so nothing the walk could step over exists.
const ROOT_BLOCK_STEP = 0.005;
const ROOT_BLOCK_PRECISION = 1e-4;

// How fast the cuff may run along the bar, m/s. The massless idealisation above
// moves the ring to force balance INSTANTLY, which for a ball swung wide past
// the static cone is a jump of half a metre in one frame; a real quarter-kilo
// ring covers that in two or three frames, and a cap is the cheapest honest
// stand-in for that inertia. The hook's own throw speed: a ring may keep up with
// anything the ball can do on the end of its chain, and no faster.
export const RAIL_MAX_SLIDE_SPEED = 12;

// How many times one `slide` call re-reads the bar under the cuff. On a
// straight rail the second look finds the ring at the cone's edge and stops; on
// a CURVED one the tangent has turned under it, so the step is re-solved
// against the direction the bar now runs - which is what keeps the friction
// cone a statement about the bar rather than about where the ring set off from.
const SLIDE_STEPS = 4;

// The rail curve of a stroked shape: the centreline in the BODY's local frame,
// the bar's half-width and which piece covers each segment. One object shared
// by every piece the stroke produced (see `CollisionShape2D.rail`).
//
// `verts` are already body-local, which is where every `RopeContact` position
// lives, so a clamp on a hanging lantern's handle is welded to the lantern
// however the piece it stands on is mounted.
export function buildRailCurve(
  verts: readonly Vec2[],
  halfWidth: number,
  pieceAt: readonly number[],
  root: RootRail | null = null,
): RailCurve {
  return { ...buildPolylineIndex(verts), halfWidth, pieceAt, root };
}

// The ring's silhouette standing square on a branch at a point of its
// centreline: the cuff seen edge-on, its band's width along the branch and its
// whole length across it (`MANACLE_THICKNESS` by `MANACLE_LENGTH`).
const RING_SQUARE = rectShape(MANACLE_THICKNESS, MANACLE_LENGTH);

// How far any part of `RING_SQUARE` reaches from its centre at any rotation
// (its half-diagonal), padded by a millimetre so a piece whose box only just
// meets the ring's is always asked rather than ruled out on a rounding.
const RING_SQUARE_REACH =
  0.5 * Math.sqrt(MANACLE_THICKNESS * MANACLE_THICKNESS + MANACLE_LENGTH * MANACLE_LENGTH) + 0.001;

// A placed shape's axis-aligned bounds in the world.
function shapeBounds(t: ShapeTransform): { minX: number; minY: number; maxX: number; maxY: number } {
  if (t.shape.kind === "circle") {
    const r = t.shape.radius;
    const c = t.globalPosition;
    return { minX: c.x - r, minY: c.y - r, maxX: c.x + r, maxY: c.y + r };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const v of shapeWorldVertices(t)) {
    minX = Math.min(minX, v.x);
    minY = Math.min(minY, v.y);
    maxX = Math.max(maxX, v.x);
    maxY = Math.max(maxY, v.y);
  }
  return { minX, minY, maxX, maxY };
}

// Where along a root branch's centreline the ring cannot stand because
// ANOTHER branch of the same root is in its way: the forks (`RootRail`).
//
// `line` is the branch's centreline in the WORLD as built, `others` the pieces
// of every other branch of the body, and the answer is in arc length along
// `line`, the frame the clamp reads it in. Walked at `ROOT_BLOCK_STEP` with the
// ring's square silhouette, each stretch's edges bisected to
// `ROOT_BLOCK_PRECISION`. The geometry decides and not the tree: the branch
// growing out of this one blocks the ring where it leaves, the branch this one
// grows out of blocks its first stretch (which is inside it), and so does any
// branch of the same root that merely crosses this one, since the ring cannot
// pass it either. A constant of the body, so measured once.
//
// Each step asks only the pieces whose bounding box comes within the ring's
// reach of where it stands (`RING_SQUARE_REACH`). A piece clear of that box is
// clear of the ring, and `shapeContacts` at no slop reports nothing for a pair
// with a gap between them, so the answer is the one asking every piece gives,
// bit for bit. Asking every piece was the whole cost of a ring threading on:
// a 17.3 m branch is 3460 steps, and against the 13 pieces of rock round it
// that was 45,000 manifolds and 25-40 ms of one frame in V8, every time the
// hook struck it (`session-235f`, Tris: "why does my screen jitter every time
// i connect to the root").
export function rootBlocked(
  line: readonly Vec2[],
  others: readonly ShapeTransform[],
): { min: number; max: number }[] {
  const index = buildPolylineIndex(line);
  if (index.total <= 0 || others.length === 0) return [];
  const boxes = others.map(shapeBounds);
  const near: ShapeTransform[] = [];
  const hit = (s: number): boolean => {
    const at = pointAtArcLength(index, s);
    near.length = 0;
    for (let i = 0; i < others.length; i++) {
      const b = boxes[i]!;
      if (
        at.x + RING_SQUARE_REACH >= b.minX &&
        at.x - RING_SQUARE_REACH <= b.maxX &&
        at.y + RING_SQUARE_REACH >= b.minY &&
        at.y - RING_SQUARE_REACH <= b.maxY
      ) {
        near.push(others[i]!);
      }
    }
    if (near.length === 0) return false;
    const t = tangentAtArcLength(index, s);
    const ring: ShapeTransform = {
      globalPosition: at,
      globalRotation: dmath.atan2(t.y, t.x),
      shape: RING_SQUARE,
    };
    return near.some((piece) => {
      if (SolverStats.enabled) SolverStats.ringTests++;
      return shapeContacts(ring, piece).length > 0;
    });
  };
  // The edge between `free` and `blocked` arc lengths, to the precision.
  const edge = (free: number, blocked: number): number => {
    let a = free;
    let b = blocked;
    while (Math.abs(b - a) > ROOT_BLOCK_PRECISION) {
      const m = (a + b) * 0.5;
      if (hit(m)) b = m;
      else a = m;
    }
    return b;
  };
  const steps = Math.max(1, Math.ceil(index.total / ROOT_BLOCK_STEP));
  const out: { min: number; max: number }[] = [];
  let start: number | null = hit(0) ? 0 : null;
  let prev = 0;
  for (let i = 1; i <= steps; i++) {
    const s = i === steps ? index.total : (index.total * i) / steps;
    const blocked = hit(s);
    if (blocked && start === null) start = edge(prev, s);
    else if (!blocked && start !== null) {
      out.push({ min: start, max: edge(s, prev) });
      start = null;
    }
    prev = s;
  }
  if (start !== null) out.push({ min: start, max: index.total });
  return out;
}

// The span of the curve the cuff may occupy, metres of arc length from its
// start.
export interface ClampRange {
  readonly min: number;
  readonly max: number;
  // Whether each end of the range is an OPEN end of the bar - one the ring
  // runs off rather than stops at (see `railEndIsOpen`).
  readonly openMin: boolean;
  readonly openMax: boolean;
}

// A clamp's slide state, as a value (see `RopeClamp.snapshot`).
export interface ClampState {
  readonly s: number;
  readonly range: ClampRange;
  readonly sliding: boolean;
  readonly pressing: -1 | 0 | 1;
}

// The cuff's centre never leaves the bar, so it stops a half-width in from each
// end - the same distance the ring's own disc would hang off it. A bar shorter
// than it is thick has no room for that and is a PEG: the range collapses to
// its middle, and the ring hangs there and pivots without sliding.
function endInset(curve: RailCurve): { lo: number; hi: number } {
  const lo = curve.halfWidth;
  const hi = curve.total - curve.halfWidth;
  return hi > lo ? { lo, hi } : { lo: curve.total * 0.5, hi: curve.total * 0.5 };
}

// The ring's inner radius: how far the cuff's centre stands from the point of
// the bar its inside is resting on, and so the arm it swings on.
const BORE_RADIUS = MANACLE_BORE * 0.5;

// A shut cuff (`RopeClamp.cuffOpening`), and the widest its jaws open, each,
// about the hinge pin: 75°, as far as a forged hinge's leaves let them before
// they meet behind the pin.
const SHUT = { offset: 0, angle: 0 } as const;
const CUFF_OPEN_COS_MAX = 0.2588190451025208;

// How fast the ring may TILT on the point it rests on, rad/s. A real ring is
// massless to the pull and would follow it instantly; the bound is there so
// the tilt can never jump between two frames - a jump is what the eye reads
// as the cuff flipping - and it is well above the rate any swing of the chain
// turns the pull at, so in play the ring follows the chain exactly and the
// bound only ever shows on a throw or a catch. A guess to be PLAYED.
export const RAIL_TILT_RATE = 12;

// How deep an end of the ring may stand in another piece of its body before
// its pose counts as inside it (`RopeClamp.ringClearAt`), metres: a ring
// jammed against a lid touches it, and touching is not inside.
const RING_CLEAR_SLOP = 0.001;
// How finely the tilt is searched for a clear pose (`RopeClamp.clearTilt`):
// over the whole swing, 64 steps of about 2.6 degrees on a 1.43 rad swing.
const CLEAR_TILT_STEPS = 64;
// The spacing the bar is sampled at for where the ring is buried
// (`RopeClamp.buriedStretches`), metres: a centimetre, a fifth of the ring.
const BURIED_STEP = 0.01;
// How finely an edge of a buried stretch is found (`buriedStretches`), metres.
const BURIED_EDGE = 1e-4;
// The step the clear stretch at the ring's tilt is walked out in
// (`RopeClamp.clearSlide`), metres.
const SLIDE_STEP = 0.005;

// The pull under which the ring is left hanging where it is rather than
// re-seated: a span this short has no direction worth reading.
const SEAT_EPSILON = 1e-9;

// How far the pull must lean past square to the ring's axis, toward the OTHER
// end of the ring, before the chain re-hooks over that end: the sine of the
// angle, so 0.25 is about 15°. The rim decision is a sign, and a sign read off
// a quantity that sits on zero is noise: a ring jammed square against a lid
// with the chain running along the bar had its pull within a few thousandths
// of square, and the drawn chain hopped the ring's whole length every few
// frames as the lantern swung (`session-821f`, f646 +0.008, f763 -0.004). A
// ring free to tilt follows the pull to within a frame or two, which puts the
// lean near 1 and well clear of the band, so in play the band only shows on a
// jammed ring - which is exactly the ring that should keep its end. A guess to
// be PLAYED; the law (no flip inside the band, a flip past it, none while
// slack) is what `cli rails` pins.
export const RIM_FLIP_LEAN = 0.25;

// The curve's left unit normal for the tangent `t`.
function leftNormal(t: Vec2): Vec2 {
  return new Vec2(-t.y, t.x);
}

// Is the bar's end at arc length `s` (0 or the curve's length) an OPEN one -
// an end a ring threaded on the bar can run off - or does the bar run into
// something there?
//
// A lantern's bail is welded to the lantern at both ends: the authored curve
// stops where the metal enters the lid, so its end point is INSIDE another
// piece, and a ring reaching it has nowhere to go. A zipline strung between
// two posts ends inside each post. A bar that ends in the air drops the ring.
//
// Asked of every body in the world other than the bar's own pieces and the
// ones the owner says to ignore (the avatar, and the hook that is about to be
// removed), and of the end point itself: what decides is whether the BAR ends
// in something solid, not whether the ring happens to be touching some of it.
export function railEndIsOpen(
  curve: RailCurve,
  obj: CollisionObject2D,
  s: number,
  ignore: readonly CollisionObject2D[] = [],
): boolean {
  const end = pointAtArcLength(curve, s <= curve.total * 0.5 ? 0 : curve.total);
  const world = end.rotated(obj.globalRotation).add(obj.globalPosition);
  for (const piece of obj.getShapes()) {
    if (piece.rail === curve) continue;
    if (Intersections.intersectsPoint(piece, world) !== IntersectionStatus.Separate) return false;
  }
  const bodies = obj.world?.bodies ?? [];
  for (const other of bodies) {
    if (other === obj || other.removed || ignore.includes(other)) continue;
    if (bodyContainsPoint(other, world)) return false;
  }
  return true;
}

// The chain's end clamped around a rail: an attachment whose contact can move.
//
// `s` is metres of arc length along the bar's curve to the point the ring's
// inside is RESTING on; `side` says which of the bar's two surfaces that point
// is on; `tilt` how far the ring has swung on it; `speed` how fast the ring is
// running along the bar of its own accord; `range` where on the curve the
// cuff may stand; `sliding` the friction state - stuck ends are held by the
// static cone, running ones by the kinetic one, which is the same hysteresis
// the hook's own contact friction has.
export class RopeClamp extends RopeAttachment {
  s: number;
  range: ClampRange;
  sliding = false;
  // Which surface of the bar the ring rests on: the rest normal is `side`
  // times the curve's left normal, pointing from the centreline to that
  // surface. Decided once, when the hook threads on - the surface away from
  // the side the hook arrived from, which is the ball's side - and never
  // changed: the ring does NOT swap sides of the bar, however the pull turns
  // (a design decision; it is a ring in this view, not a bead free to roll
  // round its wire). A pull from the far side of the bar leans it as far as
  // it can go toward the pull's run along the bar, and the chain bends.
  side: 1 | -1 = 1;
  // How far the ring has swung on the point it rests on, radians, positive
  // toward the curve's far end. Zero is the ring hanging square to the bar.
  tilt = 0;
  // The ring's own speed along the bar, m/s, positive toward the curve's far
  // end: what it is doing when nothing is pulling it (see `coast`), and what
  // it was last observed doing when something was.
  speed = 0;
  // Which END of the ring the chain leaves over, as a sign on the hang: a ring
  // seen edge-on has metal at the two ends of its long axis and hole everywhere
  // between, so the chain is hooked over whichever end runs toward the pull.
  // Decided by the sim's own pull, so the drawn chain and the drape hang from
  // the same point every frame rather than from whichever end the drape's own
  // last link happened to lean toward - and decided with HYSTERESIS
  // (`RIM_FLIP_LEAN`), only while the chain is pulling: a link threaded through
  // a ring stays where it is until the pull carries it round to the other end,
  // and a slack chain moves it nowhere.
  private rimSign: 1 | -1 = 1;
  // `rimSign` is held where it is: set on a root's ring once it has threaded
  // on (see `seat`).
  private rimHeld = false;
  // The furthest the ring may tilt before the bar's thickness jams it: a ring
  // of inner radius `R` tilted by `a` presents an aperture of `R·cos a` across
  // the bar, so `cos a_max = h/R`. Zero for a push fit, which never tilts.
  readonly tiltMax: number;
  readonly curve: RailCurve;
  // Which end of its range the last slide left the ring pressed against, or 0,
  // and how much further the pull wanted to run it: the speed a ring that
  // runs off an open end leaves with is the speed it was being driven at, not
  // the speed the end let it have.
  private pressing: -1 | 0 | 1 = 0;
  private overrun = 0;
  // A root branch's STOPS, in increasing arc length: its forks (measured at
  // build, `RootRail.blocked`) and the stretches where the ring would stand
  // inside a solid static body - the rock wall a root grows out of (measured
  // when the hook threads on, `rootWalls`). Empty for an authored rail.
  readonly stops: readonly { readonly min: number; readonly max: number }[];
  // An authored rail's stretches where the ring stands inside another piece
  // of its own body at every tilt it can take (`buriedStretches`), measured
  // once when the cuff closes, in the body's frame, so they hold however the
  // body moves. The cuff closes clear of them and its range stops at them.
  // Empty on a root, whose `stops` already ask the same of the rock.
  private buried: readonly { readonly min: number; readonly max: number }[] = [];
  // The pieces the range sweep left out when the cuff closed (`overlappedPieces`):
  // what the slide is bounded against at the ring's own tilt (`clearSlide`),
  // since nothing else keeps the ring out of them. The stretch of bar that is
  // clear at the last tilt asked, kept while the tilt is the same.
  private skipped: readonly ShapeTransform[] = [];
  private slideCache: { tilt: number; lo: number; hi: number } | null = null;

  private constructor(
    contact: RopeContact,
    curve: RailCurve,
    s: number,
    range: ClampRange,
    stops: readonly { readonly min: number; readonly max: number }[],
  ) {
    super(contact);
    this.curve = curve;
    this.stops = stops;
    // A root's ring stands square on the branch whatever its width (see
    // `RootRail`): a push fit, which never tilts.
    this.tiltMax =
      curve.root !== null || curve.halfWidth >= BORE_RADIUS ? 0 : dmath.acos(curve.halfWidth / BORE_RADIUS);
    this.s = s;
    this.range = range;
  }

  // Clamp around `curve` at the point of it nearest the world point the hook
  // bit, resting on the surface AWAY from the bite - the hook arrived from the
  // ball's side and the ring hangs toward the ball - and tilted toward
  // `toward` (the ball) from the first frame, so it does not swing into place
  // after it is drawn.
  static at(
    body: CollisionObject2D,
    curve: RailCurve,
    world: Vec2,
    toward: Vec2,
    ignore: readonly CollisionObject2D[] = [],
  ): RopeClamp {
    const local = world.sub(body.globalPosition).rotated(-body.globalRotation);
    const { lo, hi } = endInset(curve);
    const stops = curve.root === null ? [] : unionStretches(curve.root.blocked, rootWalls(body, curve, ignore));
    let s = clearOf(curve, stops, Mathf.clamp(projectOntoPolyline(curve, local).s, lo, hi));
    const contact = RopeContact.restore(body, pointAtArcLength(curve, s), pieceAt(curve, s));
    const clamp = new RopeClamp(contact, curve, s, { min: lo, max: hi, openMin: false, openMax: false }, stops);
    const bite = local.sub(pointAtArcLength(curve, s)).dot(leftNormal(tangentAtArcLength(curve, s)));
    clamp.side = bite >= 0 ? -1 : 1;
    clamp.setParam(s);
    clamp.seat(toward, Infinity);
    clamp.rimHeld = curve.root !== null;
    // An authored rail's own stops: where its ring cannot stand clear, at any
    // tilt, of the pieces the range sweep is about to leave out - asked once
    // the ring is seated, from where the sweep will be measured - and the cuff
    // closes at the nearest point of the bar it can (`buriedStretches`).
    if (curve.root === null) {
      clamp.skipped = clamp.overlappedPieces();
      clamp.buried = clamp.buriedStretches(lo, hi, clamp.skipped);
      for (const stop of clamp.buried) {
        if (s <= stop.min || s >= stop.max) continue;
        if (stop.min <= lo) s = stop.max;
        else if (stop.max >= hi) s = stop.min;
        else s = s - stop.min <= stop.max - s ? stop.min : stop.max;
        clamp.setParam(s);
        clamp.seat(toward, Infinity);
        break;
      }
    }
    clamp.range = clamp.measureRange(ignore);
    return clamp;
  }

  // The state a slide may change, for the length solve's monotone guard to put
  // back: where along the bar the cuff stands, the range there and the friction
  // state. Which PIECE the contact names follows from `s`, so it is restored by
  // moving the cuff rather than stored beside it. The hang and the speed are
  // not the solve's to move, so they are not its to restore.
  snapshot(): ClampState {
    return { s: this.s, range: this.range, sliding: this.sliding, pressing: this.pressing };
  }

  restoreState(state: ClampState): void {
    this.range = state.range;
    this.sliding = state.sliding;
    this.pressing = state.pressing;
    this.setParam(state.s);
  }

  override genIdentifier(): string {
    return "Clamp on " + this.contact.genIdentifier();
  }

  get body(): CollisionObject2D {
    return this.contact.obj;
  }

  // The rail's direction at the cuff, in the world, along increasing arc
  // length. Null for a bar with no length at all - a peg, which has no
  // direction to slide in.
  tangent(): Vec2 | null {
    if (this.curve.total <= 0) return null;
    return tangentAtArcLength(this.curve, this.s).rotated(this.body.globalRotation);
  }

  // Length of the bar's centreline, metres.
  get length(): number {
    return this.curve.total;
  }

  // Move the cuff to `s` along the curve. The contact is body-local, so this is
  // the one write; the transform epoch is bumped because the rope's memoized
  // span list is keyed on it and no body has moved.
  setParam(s: number): void {
    this.s = s;
    this.contact.position = this.centreLocal(s);
    this.contact.shapeIndex = pieceAt(this.curve, s);
    bumpTransformEpoch();
  }

  // How far along the bar the ring's centre stands from the point it rests
  // on: `R·sin(tilt)`, signed toward the curve's far end. What a tilted ring
  // takes up of the room between the rest point and whatever ends the bar.
  reach(tilt = this.tilt): number {
    return this.tiltMax <= 0 ? 0 : BORE_RADIUS * dmath.sin(tilt);
  }

  // Where the REST point may stand, given the tilt: the range less the reach
  // of a ring leaning toward an end that ends in something - a lid, a post,
  // the lantern's base - so the ring's far side never stands inside it. An
  // OPEN end takes the rest point to the bar's very end and lets the ring lean
  // out over it, since it runs off there anyway.
  private restMin(): number {
    const base = this.range.openMin ? this.range.min : this.range.min + Math.max(0, -this.reach());
    return this.skipped.length === 0 ? base : Math.max(base, this.clearSlide().lo);
  }

  private restMax(): number {
    const base = this.range.openMax ? this.range.max : this.range.max - Math.max(0, this.reach());
    return this.skipped.length === 0 ? base : Math.min(base, this.clearSlide().hi);
  }

  // The stretch of the bar the ring may slide along at the tilt it has: where
  // it stands clear of the pieces the range sweep left out (`skipped`), found
  // outward from where it is in `SLIDE_STEP` steps and to `BURIED_EDGE` at
  // each edge. The tilt's own half of the same rule is `tiltBand`: between
  // them the ring neither slides nor swings into its body, which on
  // `ring-square-322f` it did both ways - held at its tilt it was carried
  // along the bar into the lantern's box, and held on the bar it swung through
  // the box to the pull's side. A ring already inside may slide only out,
  // toward the nearer clear stretch; with none, anywhere.
  private clearSlide(): { lo: number; hi: number } {
    const tilt = this.tilt;
    const c = this.slideCache;
    if (c !== null && c.tilt === tilt && this.s >= c.lo && this.s <= c.hi) return c;
    const buried = (at: number): boolean => this.ringDepthAt(tilt, at, this.skipped) > RING_CLEAR_SLOP;
    const min = this.range.min;
    const max = this.range.max;
    const edge = (clear: number, deep: number): number => {
      let a = clear;
      let b = deep;
      while (Math.abs(b - a) > BURIED_EDGE) {
        const m = 0.5 * (a + b);
        if (buried(m)) b = m;
        else a = m;
      }
      return a;
    };
    const out = (sign: 1 | -1): number => {
      let x = this.s;
      const end = sign > 0 ? max : min;
      while (sign > 0 ? x < end : x > end) {
        const y = sign > 0 ? Math.min(end, x + SLIDE_STEP) : Math.max(end, x - SLIDE_STEP);
        if (buried(y)) return edge(x, y);
        x = y;
      }
      return sign > 0 ? Infinity : -Infinity;
    };
    let result: { tilt: number; lo: number; hi: number };
    if (!buried(this.s)) {
      result = { tilt, lo: out(-1), hi: out(1) };
    } else {
      // Inside: the nearer side it comes clear on, searched outward.
      let up: number | null = null;
      let down: number | null = null;
      for (let d = SLIDE_STEP; up === null && down === null && (this.s + d <= max || this.s - d >= min); d += SLIDE_STEP) {
        if (this.s + d <= max && !buried(this.s + d)) up = this.s + d;
        if (this.s - d >= min && !buried(this.s - d)) down = this.s - d;
      }
      if (up !== null && (down === null || up - this.s <= this.s - down)) result = { tilt, lo: this.s, hi: Infinity };
      else if (down !== null) result = { tilt, lo: -Infinity, hi: this.s };
      else result = { tilt, lo: -Infinity, hi: Infinity };
      this.slideCache = null;
      return result;
    }
    this.slideCache = result;
    return result;
  }

  // The normal from the centreline to the surface the ring rests on, in the
  // body's frame, at arc length `s`.
  private restNormalLocal(s: number): Vec2 {
    return leftNormal(tangentAtArcLength(this.curve, s)).mul(this.side);
  }

  // The cuff's centre for the ring resting at `s`, in the body's frame: the
  // rest point on the bar's surface, plus the bore's radius along the hang -
  // `R·sin(tilt)` along the bar, and `R·cos(tilt) − h` across it on the side
  // away from the surface the ring rests on.
  //
  // Which leaves the bar's cross-section inside the ring's bore whatever the
  // pull is doing - touching it at the one point the ring rests on - so the
  // ring cannot be drawn cutting the bar. A push fit has no room to hang and
  // sits on the centreline.
  private centreLocal(s: number): Vec2 {
    const p = pointAtArcLength(this.curve, s);
    if (this.curve.total <= 0 || this.tiltMax <= 0) return p;
    const t = tangentAtArcLength(this.curve, s);
    const nRest = leftNormal(t).mul(this.side);
    const across = BORE_RADIUS * dmath.cos(this.tilt) - this.curve.halfWidth;
    return p.add(t.mul(BORE_RADIUS * dmath.sin(this.tilt))).sub(nRest.mul(across));
  }

  // The way the ring HANGS, in the body's frame: a unit vector from the point
  // it rests on to its own centre, which is the ring's long axis in this view.
  hangLocal(): Vec2 {
    const t = tangentAtArcLength(this.curve, this.s);
    const nRest = leftNormal(t).mul(this.side);
    return nRest.mul(-dmath.cos(this.tilt)).add(t.mul(dmath.sin(this.tilt)));
  }

  // The end of the ring the chain leaves over, as a direction from the ring's
  // centre in the body's frame (see `rimSign`), and that point in the world:
  // the ring's mean radius out along it, which is where the drawn chain's last
  // link is hooked and where the slack drape is pinned.
  rimLocal(): Vec2 {
    return this.hangLocal().mul(this.rimSign);
  }

  rimPoint(): Vec2 {
    const out = MANACLE_RADIUS + this.cuffOpening().offset;
    return this.contact.globalPosition.add(this.rimLocal().rotated(this.body.globalRotation).mul(out));
  }

  // The branch's half-width where the ring stands, for a root (`RootRail`):
  // its taper, read along the curve. Zero for an authored rail.
  girth(): number {
    const widths = this.curve.root?.halfWidths;
    if (!widths || widths.length === 0) return 0;
    const cum = this.curve.cum;
    for (let i = 0; i + 1 < cum.length; i++) {
      if (this.s > cum[i + 1]!) continue;
      const span = cum[i + 1]! - cum[i]!;
      const t = span > 0 ? (this.s - cum[i]!) / span : 0;
      return widths[i]! + (widths[i + 1]! - widths[i]!) * t;
    }
    return widths[widths.length - 1]!;
  }

  // How the cuff threaded onto a root THICKER THAN ITS BORE is drawn: its
  // jaws open about the hinge pin, each by `angle`, until their tips rest on
  // the branch, and the cuff stands `offset` out from the centreline along its
  // hang so that its band at the hinge rests on the bark (Tris, 2026-11-01:
  // "the manacles open slightly to accommodate the root's girth"). Shut and
  // centred on anything the bore takes. Render-side: the sim's anchor is the
  // centreline either way.
  //
  // In the cuff's own frame, the hinge pin at `R` (the band's mean radius)
  // along its long axis and the root, radius `rho`, centred at `b - rho` so it
  // touches the bore (radius `b`) at the hinge: a jaw turned by `a` about the
  // pin carries its tip (`R + b` from the pin) to the root's surface when
  // `|tip - centre| = rho`, which is `cos a = (A² + L² - rho²) / (2AL)` with
  // `A = R - (b - rho)` and `L = R + b`.
  cuffOpening(): { offset: number; angle: number } {
    const rho = this.curve.root !== null ? this.girth() : 0;
    if (rho <= BORE_RADIUS) return SHUT;
    const L = MANACLE_RADIUS + BORE_RADIUS;
    const A = MANACLE_RADIUS + rho - BORE_RADIUS;
    const cos = (A * A + L * L - rho * rho) / (2 * A * L);
    return { offset: rho - BORE_RADIUS, angle: dmath.acos(Mathf.clamp(cos, CUFF_OPEN_COS_MAX, 1)) };
  }

  // That direction in the world, against the body's render transform: the way
  // the drawn cuff faces (`BallPlayer.manacleFacing`).
  renderRimDir(alpha: number): Vec2 {
    return this.rimLocal().rotated(this.body.renderRotation(alpha));
  }

  renderRimPoint(alpha: number): Vec2 {
    const out = MANACLE_RADIUS + this.cuffOpening().offset;
    return this.contact
      .renderGlobalPosition(alpha)
      .add(this.rimLocal().rotated(this.body.renderRotation(alpha)).mul(out));
  }

  // The point of the bar the ring's inside is resting on, in the world: on the
  // bar's surface, square across from `s`. The cuff's centre is a bore's
  // radius from it along the hang, whatever the pull is doing, and the drawn
  // ring's inner edge lands on it.
  restPoint(): Vec2 {
    const local = pointAtArcLength(this.curve, this.s).add(
      this.restNormalLocal(this.s).mul(Math.min(this.curve.halfWidth, BORE_RADIUS)),
    );
    return this.body.globalPosition.add(local.rotated(this.body.globalRotation));
  }

  // Is `world` a point the ring's own METAL stands on, or can swing onto?
  // The chain leaves the ring at its rim, so a corner of the bar's body in
  // here is metal the chain is already clear of rather than a corner for it to
  // bend round - the joint of the bar the ring straddles, the near corner of
  // the lid it hangs beside (see `inCuff` and `cullNodesInCuff` in `Rope`).
  //
  // Measured from the point the ring RESTS on, and by the ring's reach plus
  // its swing, so the answer does not depend on the TILT: the ring's centre
  // travels an arc of a bore's radius about the rest point, and its metal
  // reaches `MANACLE_REACH` from the centre, so this disc is where the ring
  // can be at any hang. Asked about the centre instead, the disc swung with
  // the ring - a corner just outside it was inside it a swing later, so the
  // corner was born, then culled, then born again, and the ring hunted a
  // fifth of a radian either way of a two-millimetre span at frame rate
  // (`session-153f`). A rule whose answer the ring's own hang decides is a
  // race, however it is written.
  covers(world: Vec2): boolean {
    return world.distanceTo(this.restPoint()) < RopeClamp.COVER_RADIUS;
  }

  // The disc `covers` asks about, as a circle (see `Rope.cutOutsideCover`).
  static readonly COVER_RADIUS = MANACLE_REACH + BORE_RADIUS;
  coverCentre(): Vec2 {
    return this.restPoint();
  }

  // The axis the bar runs through the cuff on, in the BODY's frame - the
  // direction the drawn cuff is turned about: the bar's tangent turned by the
  // tilt, which is square to the way the ring hangs, since a ring hangs in the
  // plane of what is pulling it. Runs with the bar (`·t = cos a ≥ 0`), so the
  // drawn cuff never flips end for end.
  cuffAxisLocal(): Vec2 {
    const t = tangentAtArcLength(this.curve, this.s);
    if (this.tiltMax <= 0) return t;
    return t.mul(dmath.cos(this.tilt)).add(leftNormal(t).mul(this.side * dmath.sin(this.tilt)));
  }

  // Swing the ring on the point it rests on, toward the world point `toward`
  // - in play the node the chain pulls the cuff at, or straight down when
  // nothing is pulling - by no more than `RAIL_TILT_RATE` lets it turn in
  // `dt`. Returns whether the cuff's centre moved, since the rope's cached
  // path length is only stale if it did.
  //
  // The ring is not pinned through the bar, it is RESTING on it: its inside
  // touches the bar at one point and everything else about it swings from that
  // point, exactly as a chain link laid over a rod does. So the pull does not
  // shift the ring sideways, it swings it - the contact stays where it is on
  // the bar and the ring's centre travels the arc of its own bore around it -
  // and the drawn cuff pivots on the bar rather than spinning about itself.
  //
  // What stops the swing is the bar's own thickness: past `tiltMax` the ring
  // has tilted as far as the bar's width lets it and JAMS. The chain may go on
  // past that angle; the ring does not follow it, which is what a ring does.
  //
  // A pull that comes from the far side of the bar - the ball flung above a
  // bar the ring is hanging under - is not answered by the ring changing
  // sides (see `side`): it leans as far as the jam lets it toward the pull's
  // run along the bar, and where the pull runs squarely through the bar it
  // stays as it is.
  //
  // `pulling` says whether `toward` is the chain's own pull or the caller's
  // stand-in for a slack chain (straight down). The ring hangs toward either;
  // only a real pull may move the chain to the other end of the ring.
  seat(toward: Vec2, dt: number, pulling = true): boolean {
    if (this.curve.total <= 0) return false;
    // A push fit has no hang to swing, but it is still a ring the chain leaves
    // over one end of, so the rim is decided for every ring, and only the tilt
    // waits on there being room to tilt in. An authored rail only ever was a
    // push fit at a bar as wide as the bore.
    if (this.tiltMax <= 0 && this.curve.root === null) return false;
    const pull = toward.sub(this.contact.globalPosition);
    const len = pull.length();
    if (len < SEAT_EPSILON) return false;
    const p = pull.mul(1 / len).rotated(-this.body.globalRotation);
    const t = tangentAtArcLength(this.curve, this.s);
    const nRest = leftNormal(t).mul(this.side);
    const along = p.dot(t);
    const away = -p.dot(nRest);
    // The chain leaves over the end of the ring that runs toward the pull, and
    // it re-hooks over the other end only once the pull has committed to it
    // (`RIM_FLIP_LEAN`): a pull anywhere near square to the ring's axis leaves
    // the chain on the end it was on, whichever side of square it is.
    //
    // On a ROOT it re-hooks never: the end is the one the first seat chose, as
    // the cuff threaded on (`at`), toward the ball, and the ball swung over the
    // branch to its other side leaves the cuff facing the way it bit and the
    // chain running round from it (Tris, 2026-11-29: "when the hook attaches
    // to roots, it shouldn't flip from one side to the other when the player
    // moves to the other side"). A vine's ring still does (`RopeVineClamp`).
    if (pulling && !this.rimHeld) {
      const lean = this.hangLocal().dot(p);
      if (lean * this.rimSign < -RIM_FLIP_LEAN) this.rimSign = -this.rimSign as 1 | -1;
    }
    if (this.tiltMax <= 0) return false;
    let target: number;
    if (away >= 0) target = Mathf.clamp(dmath.atan2(along, away), -this.tiltMax, this.tiltMax);
    else if (along !== 0) target = along > 0 ? this.tiltMax : -this.tiltMax;
    else target = this.tilt;
    const wanted = target;
    // A ring pressed against the lid cannot lean INTO it: the lean would stand
    // its far side inside the lid. Its tilt toward an end that ends in
    // something is bounded by the room the rest point has left there.
    if (target > 0 && !this.range.openMax) {
      target = Math.min(target, dmath.asin(Mathf.clamp((this.range.max - this.s) / BORE_RADIUS, 0, 1)));
    } else if (target < 0 && !this.range.openMin) {
      target = Math.max(target, -dmath.asin(Mathf.clamp((this.s - this.range.min) / BORE_RADIUS, 0, 1)));
    }
    // That bound is the rule for a lid square to the bar, and the general one
    // is that the ring's metal stays out of the body it is threaded on. Where
    // the bounded tilt would stand an end of the ring inside another piece of
    // the body, the ring takes the tilt nearest the pull's that keeps both its
    // ends clear (`clearTilt`). On `session-591f` the cuff bit the lantern's
    // handle where it enters the lid, its disc touched the lid both ways, the
    // range collapsed to a point and the bound held the tilt at 0 - square to
    // the bar, which there points into the lantern: the rim, where the chain
    // leaves the ring and the drape is pinned, stood 18.2 mm inside the glass
    // for all 480 clamped frames, and the drape pinned in solid thrashed.
    if (!this.ringClearAt(this.tilt)) {
      if (!this.ringClearAt(target)) target = this.clearTilt(wanted);
    } else {
      target = this.tiltBand(target);
    }
    // Within a step of the target the ring is AT the target - the closed form
    // `tilt + (target - tilt)` is an ulp off it in floats, and the jam is an
    // exact angle.
    const step = RAIL_TILT_RATE * dt;
    const next = Math.abs(target - this.tilt) <= step ? target : this.tilt + (target > this.tilt ? step : -step);
    if (next === this.tilt) return false;
    this.tilt = next;
    this.setParam(this.s);
    return true;
  }

  // `target`, or as far toward it from the tilt the ring has as it can swing
  // without an end of the ring entering another piece of its body: the
  // ring cannot swing THROUGH its body (see `clearSlide` for the slide's
  // half). Walked in steps of the clear-tilt search and bisected to
  // `BURIED_EDGE` radians at the first buried one; a swing that meets nothing
  // is `target` exactly.
  private tiltBand(target: number): number {
    if (target === this.tilt) return target;
    const sign = target > this.tilt ? 1 : -1;
    const step = (2 * this.tiltMax) / CLEAR_TILT_STEPS;
    let x = this.tilt;
    while (sign > 0 ? x < target : x > target) {
      const y = sign > 0 ? Math.min(target, x + step) : Math.max(target, x - step);
      if (!this.ringClearAt(y)) {
        let a = x;
        let b = y;
        while (Math.abs(b - a) > BURIED_EDGE) {
          const m = 0.5 * (a + b);
          if (this.ringClearAt(m)) a = m;
          else b = m;
        }
        return a;
      }
      x = y;
    }
    return target;
  }

  // Whether both ends of the ring - its band's mean radius out along its long
  // axis, where the hinge and the lock are - stand clear of every piece of
  // its body but the bar it is threaded on, at `tilt`, to `RING_CLEAR_SLOP`.
  private ringClearAt(tilt: number): boolean {
    return this.ringDepthAt(tilt) <= RING_CLEAR_SLOP;
  }

  // How deep the deeper end of the ring stands inside another piece of its
  // body at `tilt` (the ring's own by default), metres; 0 when clear. What the
  // `ring-in-body` invariant reads.
  ringDepthAt(tilt = this.tilt, at = this.s, pieces: readonly ShapeTransform[] | null = null): number {
    const t = tangentAtArcLength(this.curve, at);
    const nRest = leftNormal(t).mul(this.side);
    const sin = dmath.sin(tilt);
    const cos = dmath.cos(tilt);
    const p = pointAtArcLength(this.curve, at);
    // As `centreLocal` places it: a push fit sits on the centreline.
    const centreLocal =
      this.curve.total <= 0 || this.tiltMax <= 0
        ? p
        : p.add(t.mul(BORE_RADIUS * sin)).sub(nRest.mul(BORE_RADIUS * cos - this.curve.halfWidth));
    const hangLocal = nRest.mul(-cos).add(t.mul(sin));
    const rot = this.body.globalRotation;
    const centre = this.body.globalPosition.add(centreLocal.rotated(rot));
    const out = hangLocal.rotated(rot).mul(MANACLE_RADIUS);
    const ends = [centre.add(out), centre.sub(out)];
    let depth = 0;
    for (const piece of pieces ?? this.body.getShapes()) {
      if ((piece as { rail?: unknown }).rail === this.curve) continue;
      for (const end of ends) {
        const ov = circleOverlap(end, 0, piece);
        if (ov && ov.depth > depth) depth = ov.depth;
      }
    }
    return depth;
  }

  // The tilt nearest `wanted` within the swing at which the ring is clear
  // (`ringClearAt`), searched outward from it in `CLEAR_TILT_STEPS` steps over
  // the whole swing; of two as near, the one nearer the tilt the ring has.
  // If none is clear, the least buried of them, which is the same rule where
  // the bar leaves the ring no clean pose: on `ring-square-322f` the ring
  // pressed to the end of its range is 1.1 mm in at its best tilt and was
  // left at the jam's 8.4 mm.
  private clearTilt(wanted: number): number {
    if (this.ringClearAt(wanted)) return wanted;
    const step = (2 * this.tiltMax) / CLEAR_TILT_STEPS;
    let least = wanted;
    let leastDepth = this.ringDepthAt(wanted);
    for (let k = 1; k <= CLEAR_TILT_STEPS; k++) {
      const lo = wanted - k * step;
      const hi = wanted + k * step;
      const dLo = lo >= -this.tiltMax ? this.ringDepthAt(lo) : Infinity;
      const dHi = hi <= this.tiltMax ? this.ringDepthAt(hi) : Infinity;
      const okLo = dLo <= RING_CLEAR_SLOP;
      const okHi = dHi <= RING_CLEAR_SLOP;
      if (okLo && okHi) return Math.abs(lo - this.tilt) <= Math.abs(hi - this.tilt) ? lo : hi;
      if (okLo) return lo;
      if (okHi) return hi;
      if (dLo < leastDepth) {
        least = lo;
        leastDepth = dLo;
      }
      if (dHi < leastDepth) {
        least = hi;
        leastDepth = dHi;
      }
    }
    return least;
  }

  // Where a ring that has run off the end of the bar in `sign`'s direction is
  // loose, in the world: the manacle's disc just clear of the bar's end face,
  // on the line the bar ran along, so the tip the owner spawns there is not
  // spawned inside the bar it has just left.
  runOffPoint(sign: -1 | 1): Vec2 {
    const end = sign > 0 ? this.curve.total : 0;
    const t = tangentAtArcLength(this.curve, end);
    const local = pointAtArcLength(this.curve, end).add(t.mul(sign * (MANACLE_REACH + 1e-3)));
    return this.body.globalPosition.add(local.rotated(this.body.globalRotation));
  }

  // The ring's own motion over one substep of a frame the chain is a ROW of
  // the island (`BallChainRow`'s ring row): `ds` along the bar, at the speed
  // the row solved for it (`speed`), stopped by the range. A ring that reaches
  // an end that ends in something stops there; one that reaches an OPEN end
  // presses against it, and runs off at the frame's next settle
  // (`takeRowRunOff`), at the speed it was driven at, as `coast` lets one off.
  rowAdvance(ds: number): void {
    if (ds === 0) return;
    const hi = this.restMax();
    const lo = this.restMin();
    let s = this.s + ds;
    if (s >= hi) {
      if (this.openEnd(1)) {
        this.pressing = 1;
        this.overrun += s - hi;
      } else this.speed = 0;
      s = hi;
    } else if (s <= lo) {
      if (this.openEnd(-1)) {
        this.pressing = -1;
        this.overrun += lo - s;
      } else this.speed = 0;
      s = lo;
    } else {
      this.pressing = 0;
      this.overrun = 0;
    }
    if (s !== this.s) this.setParam(s);
  }

  // Is the ring standing at the end of its range in `sign`'s direction where
  // the bar ends in something - a lid, a post: it can go no further that way,
  // whatever pulls it.
  atClosedEnd(sign: number): boolean {
    if (sign > 0) return !this.range.openMax && this.s >= this.restMax() - 1e-9;
    if (sign < 0) return !this.range.openMin && this.s <= this.restMin() + 1e-9;
    return false;
  }

  // The open end a row frame left the ring pressed against, if it is still
  // being driven off it: the ring is then the dangling tip again (the owner's
  // `onClampRunOff`). Cleared either way.
  takeRowRunOff(): -1 | 0 | 1 {
    const pressed = this.pressing;
    this.pressing = 0;
    this.overrun = 0;
    if (pressed !== 0 && this.openEnd(pressed) && this.speed * pressed > 0) return pressed;
    return 0;
  }


  // Is the end of the range in `sign`'s direction an open end of the bar?
  private openEnd(sign: -1 | 1): boolean {
    return sign > 0 ? this.range.openMax : this.range.openMin;
  }

  // Slide the cuff under the chain's pull. `prev` is the node the last span runs
  // to (world), `budget` the metres the cuff may still travel this frame (the
  // speed cap's remainder), `mus`/`muk` the rail's static and kinetic
  // coefficients, and `settle` says this is the frame's FIRST look at the
  // clamp. Returns the metres travelled along the rail (signed toward the
  // curve's far end).
  //
  // The friction state is decided once a frame, on that first look: a running
  // ring whose pull has come back inside the kinetic cone since the last frame
  // has stopped being driven and is stuck from here (the static cone holds it
  // from then on); one whose pull is still outside it runs to the cone's edge
  // again. The solve's later iterations of the same frame find the ring AT the
  // edge - force balance, nothing to move - and must not read that as the ring
  // having come to rest, or a ring under a ball driving it steadily would
  // re-stick every frame and break away every frame, which is a stick-slip
  // judder at frame rate where a steady slide is the physics: the chain
  // trailing at `atan(mu_k)` and the ball braked at `mu_k·g`.
  //
  // Sliding may leave the chain SLACK - the ring at the cone's edge can be
  // nearer the ball than a span's length - and that is the physics rather than
  // an artefact: a ball swung wide past the static cone is released from its
  // arc, flies, and is caught when the chain comes taut again.
  slide(prev: Vec2, budget: number, mus: number, muk: number, settle: boolean): number {
    let remaining = budget;
    let travelled = 0;
    for (let step = 0; step < SLIDE_STEPS && remaining > 0; step++) {
      const t = this.tangent();
      if (t === null) {
        if (settle && step === 0) this.sliding = false;
        return travelled;
      }
      const p = prev.sub(this.contact.globalPosition);
      const ds = slideStep(p, t, this.sliding, mus, muk);
      if (ds === 0) {
        // The cone holds the ring where it stands. Whether that is the ring
        // coming to rest is the frame's first look to decide; a later step of
        // the same call has already moved it and is simply done.
        if (settle && step === 0) this.sliding = false;
        return travelled;
      }
      // The pull is outside the cone: the ring is running.
      this.sliding = true;
      // Toward the curve's far end for a positive step, and no further than the
      // range or the frame's budget allow.
      const sign = ds > 0 ? 1 : -1;
      const toEdge = Math.abs(ds);
      const wanted = Math.min(toEdge, remaining);
      const room = sign > 0 ? this.restMax() - this.s : this.s - this.restMin();
      const moved = Math.min(wanted, Math.max(0, room));
      // Stopped by the range (the lantern's lid, or the bar's own end): the
      // ring presses against it, still running in the sense that the pull is
      // still outside the cone - and off an open end, if that is what it is
      // pressed against (see `coast`).
      if (moved < wanted) {
        this.pressing = sign;
        this.overrun += wanted - moved;
      }
      if (moved <= 0) return travelled;
      this.setParam(this.s + sign * moved);
      travelled += sign * moved;
      remaining -= moved;
      if (moved < wanted) return travelled;
      // Cut short by the frame's budget rather than by the bar: next frame
      // decides whether the ball is still driving it.
      if (remaining <= 0) return travelled;
      // Reached the cone's edge for the direction the bar ran where the ring
      // set off. On a straight bar the next look confirms it and stops; on a
      // bend it carries on against the direction the bar runs HERE.
    }
    return travelled;
  }

  // Where along the curve the cuff may stand: the whole bar, less a half-width
  // at each end that is NOT open (the cuff's centre never leaves a bar that
  // ends in something), then clipped by sweeping the manacle's disc from the
  // cuff toward each end against every piece of the body that is not part of
  // THIS bar. The cuff stops where the disc meets the lantern's lid, which is
  // what a ring on a handle does. An open end is where the ring runs off.
  //
  // Only pieces of the SAME body clip the range, because only they are welded
  // to the rail: the answer is a constant of the body. Other bodies do not -
  // the hook body that would have collided with them is gone once it clamps,
  // exactly as when it bites - so a rail run through another body's wall is a
  // level-design mistake rather than a collision. Whether an END is open is
  // asked of every body, though: a zipline strung between two posts ends in
  // the posts, whatever bodies they are.
  private measureRange(ignore: readonly CollisionObject2D[]): ClampRange {
    const { lo, hi } = endInset(this.curve);
    if (this.curve.root !== null) return this.rootRange(lo, hi, ignore);
    // A peg's range is its middle whatever its ends are; its ends are still
    // asked, because a ring on a peg in the air may lean out over them and a
    // ring against a closed end may not (see `restMax`).
    const peg = hi <= lo;
    const openMin = railEndIsOpen(this.curve, this.body, 0, ignore);
    const openMax = railEndIsOpen(this.curve, this.body, this.curve.total, ignore);
    const minEnd = openMin && !peg ? 0 : lo;
    const maxEnd = openMax && !peg ? this.curve.total : hi;
    const here = this.contact.globalPosition;
    const others = this.body
      .getShapes()
      .filter((s) => s.rail !== this.curve)
      // A disc already inside a piece cannot be swept out of it, and a ring
      // clamped right at a joint with the lid is that case: leave the piece to
      // the pull, which will move the ring away from it.
      .filter((s) => !circleOverlap(here, MANACLE_REACH, s));
    const swept = !others.length
      ? { min: minEnd, max: maxEnd, openMin, openMax }
      : (() => {
          const min = this.sweepBound(-1, minEnd, others);
          const max = this.sweepBound(1, maxEnd, others);
          return { min: min.s, max: max.s, openMin: openMin && !min.hit, openMax: openMax && !max.hit };
        })();
    // And it stops where the ring would be buried in the body (`buried`): the
    // sweep above leaves out a piece the cuff's disc already overlapped when
    // it closed, to the pull, and on `ring-square-322f` the pull held the
    // ring where the handle runs into the lantern's box, 20 mm inside it.
    for (const stop of this.buried) {
      if (stop.max <= this.s && stop.max > swept.min) {
        swept.min = stop.max;
        swept.openMin = false;
      } else if (stop.min >= this.s && stop.min < swept.max) {
        swept.max = stop.min;
        swept.openMax = false;
      }
    }
    return swept;
  }

  // The pieces of the body the range sweep leaves out (`measureRange`): every
  // one but the bar's own that the cuff's disc already overlaps where it
  // closes. The sweep cannot see them, so they are what `buried` is asked of;
  // everything else the sweep and the end's jam (`restMax`) already keep the
  // ring out of, and asked of those too, a ring jammed against a closed end
  // had its jam moved (`session-934f`, 9 mm).
  private overlappedPieces(): ShapeTransform[] {
    const here = this.contact.globalPosition;
    return this.body
      .getShapes()
      .filter((piece) => piece.rail !== this.curve && circleOverlap(here, MANACLE_REACH, piece) !== null);
  }

  // The stretches of `[lo, hi]` where no tilt of the ring keeps both its ends
  // clear of `pieces` (`ringDepthAt`), sampled every `BURIED_STEP` along the
  // bar and over the swing in `CLEAR_TILT_STEPS`, each edge between a clear
  // and a buried sample found to `BURIED_EDGE` by bisection. None if the whole
  // bar is buried, where there is nowhere better to be and the ring is left as
  // it always was.
  private buriedStretches(lo: number, hi: number, pieces: readonly ShapeTransform[]): { min: number; max: number }[] {
    if (hi <= lo || pieces.length === 0) return [];
    const tilts: number[] = [0];
    if (this.tiltMax > 0) {
      for (let k = 0; k <= CLEAR_TILT_STEPS; k++) tilts.push(-this.tiltMax + (2 * this.tiltMax * k) / CLEAR_TILT_STEPS);
    }
    const clearAt = (at: number): boolean => tilts.some((tilt) => this.ringDepthAt(tilt, at, pieces) <= RING_CLEAR_SLOP);
    const edge = (clear: number, buried: number): number => {
      let a = clear;
      let b = buried;
      while (Math.abs(b - a) > BURIED_EDGE) {
        const m = 0.5 * (a + b);
        if (clearAt(m)) a = m;
        else b = m;
      }
      return b;
    };
    const n = Math.max(1, Math.ceil((hi - lo) / BURIED_STEP));
    const step = (hi - lo) / n;
    const out: { min: number; max: number }[] = [];
    let clearAny = false;
    let prevClear: boolean | null = null;
    let open: number | null = null;
    for (let i = 0; i <= n; i++) {
      const at = lo + i * step;
      const clear = clearAt(at);
      if (clear) clearAny = true;
      if (!clear && open === null) open = prevClear === true ? edge(at - step, at) : at;
      if (clear && open !== null) {
        out.push({ min: open, max: edge(at, at - step) });
        open = null;
      }
      prevClear = clear;
    }
    if (open !== null) out.push({ min: open, max: hi });
    return clearAny ? out : [];
  }

  // A root branch's range (see `RootRail`): from a half-width in from its first
  // node, which is closed whatever is there - the root grows from it - to its
  // tip, and stopped either way at the nearest FORK or WALL (`stops`). The
  // ring is held where it threads on and never slides (`RootRail`), so the
  // range is only ever asked where it may thread on: outside every stop
  // (`clearOf`).
  private rootRange(lo: number, hi: number, ignore: readonly CollisionObject2D[]): ClampRange {
    const peg = hi <= lo;
    const tipOpen = railEndIsOpen(this.curve, this.body, this.curve.total, ignore);
    let min = lo;
    let max = tipOpen && !peg ? this.curve.total : hi;
    let openMax = tipOpen;
    for (const fork of this.stops) {
      if (fork.max <= this.s) min = Math.max(min, fork.max);
      else if (fork.min >= this.s && fork.min < max) {
        max = fork.min;
        openMax = false;
      }
    }
    return { min, max: Math.max(min, max), openMin: false, openMax };
  }

  // How far the cuff's disc travels from where it stands toward `limit` before
  // it meets one of `others`. Walked segment by segment along the curve, since
  // a sweep is a straight line and a bent bar is not.
  private sweepBound(
    sign: 1 | -1,
    limit: number,
    others: readonly ShapeTransform[],
  ): { s: number; hit: boolean } {
    let s = this.s;
    for (let guard = 0; guard < this.curve.verts.length + 2; guard++) {
      if (sign > 0 ? s >= limit : s <= limit) return { s: limit, hit: false };
      const next = sign > 0 ? Math.min(limit, nextVertexS(this.curve, s, 1)) : Math.max(limit, nextVertexS(this.curve, s, -1));
      const from = this.worldAt(s);
      const step = this.worldAt(next).sub(from);
      for (const piece of others) {
        const hit = sweepCircle(from, step, MANACLE_REACH, piece);
        if (hit) return { s: s + (next - s) * hit.t, hit: true };
      }
      s = next;
    }
    return { s: limit, hit: false };
  }

  // The bar's CENTRELINE point `s` metres along it, in the world. What the
  // range is measured along, since where the ring rests on the bar is a matter
  // for the pull and the range is a constant of the body.
  worldAt(s: number): Vec2 {
    return this.body.globalPosition.add(
      pointAtArcLength(this.curve, s).rotated(this.body.globalRotation),
    );
  }
}

// `s` moved out of any stop of a root branch it falls inside (`RopeClamp.stops`),
// to the nearer edge of it - a hook that strikes a branch where another leaves
// it threads on in the crotch, against the fork, and holds there until a pull
// takes it away. An authored rail has no stops and keeps `s`.
function clearOf(curve: RailCurve, stops: readonly { min: number; max: number }[], s: number): number {
  for (const stop of stops) {
    if (s <= stop.min || s >= stop.max) continue;
    // A stop reaching the branch's first node (the branch it grows out of, the
    // wall it grows from) is left at its far edge, and one reaching the tip at
    // its near edge.
    if (stop.min <= 0) return stop.max;
    if (stop.max >= curve.total) return stop.min;
    return s - stop.min <= stop.max - s ? stop.min : stop.max;
  }
  return s;
}

// Two sorted lists of stretches as one, overlapping ones merged.
function unionStretches(
  a: readonly { min: number; max: number }[],
  b: readonly { min: number; max: number }[],
): { min: number; max: number }[] {
  const all = [...a, ...b].sort((x, y) => x.min - y.min);
  const out: { min: number; max: number }[] = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r.min <= last.max) last.max = Math.max(last.max, r.max);
    else out.push({ min: r.min, max: r.max });
  }
  return out;
}

// Where along a root branch the ring would stand inside a SOLID STATIC body:
// the rock wall the root grows out of, a boulder it runs under. The ring may
// not slide into one, so these are stops as the forks are (`RopeClamp.stops`).
//
// Static bodies only, measured once, when the hook threads on: a static does
// not move, so the stretches hold for as long as the ring is on a static
// root. A sprung root turns under the ring, and the stretches are where the
// wall stood across it when the ring threaded on - a few degrees of spring
// is millimetres at the wall. A body that moves (a crate, a mover) is not
// asked, since the stretch it covered would be stale the moment it left.
// Hook-only bodies (another root, a grate) are not in the ring's way, and
// neither is anything the owner names (the ball, its hook).
export function rootWalls(
  body: CollisionObject2D,
  curve: RailCurve,
  ignore: readonly CollisionObject2D[],
): { min: number; max: number }[] {
  const world = body.world;
  if (world === null || world === undefined || curve.total <= 0) return [];
  const line = curve.verts.map((v) => body.globalPosition.add(v.rotated(body.globalRotation)));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of line) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  const pad = MANACLE_REACH;
  const walls = world
    .queryShapes(minX - pad, minY - pad, maxX + pad, maxY + pad)
    .filter((shape) => {
      const owner = shape.owner;
      if (owner === body || owner.removed || ignore.includes(owner)) return false;
      return owner instanceof PhysicsBody2D && owner.isSolid && !owner.isMobile;
    });
  return rootBlocked(line, walls);
}

// Which piece of the body covers arc length `s`.
function pieceAt(curve: RailCurve, s: number): number {
  const segments = curve.pieceAt.length;
  if (segments === 0) return 0;
  for (let i = 0; i < segments; i++) {
    if (s <= (curve.cum[i + 1] ?? curve.total)) return curve.pieceAt[i]!;
  }
  return curve.pieceAt[segments - 1]!;
}

// The arc length of the first polyline vertex strictly past `s` in `sign`'s
// direction, or the curve's own end.
function nextVertexS(curve: RailCurve, s: number, sign: 1 | -1): number {
  if (sign > 0) {
    for (const c of curve.cum) if (c > s + 1e-9) return c;
    return curve.total;
  }
  for (let i = curve.cum.length - 1; i >= 0; i--) {
    const c = curve.cum[i]!;
    if (c < s - 1e-9) return c;
  }
  return 0;
}

// One slide step on a rail, as pure arithmetic.
//
// `p` is the chain's pull as a vector from the cuff to the node the last span
// runs to, `t` the rail's unit tangent, both in the world. The pull splits into
// `along` (signed, toward the curve's far end) and `across`; the ring is stuck
// while `|along| <= mu·across` - inside the friction cone - and otherwise runs
// toward the ball's plumb until the pull is back on the KINETIC cone's edge,
// which is `|along| − muk·across` metres away. The static coefficient holds a
// stuck ring, the kinetic one a running one.
//
// Returns the signed metres to the kinetic cone's edge (positive toward the far
// end), or 0 for a ring the cone holds - which for a running ring means the pull
// is inside the kinetic cone or exactly on its edge, and whether that is the
// ring coming to rest is the caller's call (see `RopeClamp.slide`).
export function slideStep(p: Vec2, t: Vec2, sliding: boolean, mus: number, muk: number): number {
  const along = p.dot(t);
  const across = Math.abs(p.cross(t));
  const mu = sliding ? muk : mus;
  if (Math.abs(along) <= mu * across) return 0;
  const toEdge = Math.abs(along) - muk * across;
  if (toEdge <= 0) return 0;
  return along > 0 ? toEdge : -toEdge;
}

// A rail curve placed in the world, for drawing: the renderers hand over a
// pose (the game its interpolated render transform, the editor an authored
// item's) and both draw the same line the cuff will ride.
export function railPolyline(curve: RailCurve, pos: Vec2, rot: number): Vec2[] {
  return curve.verts.map((v) => pos.add(v.rotated(rot)));
}
