// The ring on a chain: the hold an authored chain is in while the ball's cuff
// is threaded onto it (plans/chain-ring.md, docs/scene-chains.md "The ring on
// a chain"). `lib/chainRing.ts` is what the hook and the ball see of it.
//
// THE RING IS A POINT, J, never a body of the world: a light body between the
// ball and a heavy platform is the mass ratio a vine cannot carry, and the
// whole point of grabbing a chain is that a chain can. While the ring holds,
// the chain is TWO RUNS of its own - A, its first anchor to J, and B, J to its
// second - each a `Rope` that keeps its own wrap points, and the ball's chain
// ends at J too. Three ropes meet at J.
//
// THEY ARE SOLVED AS ONE BLOCK, every pass. Not one combined row with J
// folded in - that is exact while the three pull in spread directions, and it
// fails in the case this was built for: a platform hung below the ring and the
// ball hung below it too, the platform's run and the ball's chain on one line,
// where TWO constraints are active at once (the ball cannot fall, nor can the
// platform) and one row can hold only one of them. And not three rows solved
// in turn - the island runs ONE pass of its rows per substep
// (`TieSolver.solveIsland`), so a Gauss-Seidel exchange through J would never
// converge.
//
// The block's ROWS are combinations of the three ropes (`coef`): a FIXED ring
// is the ball's chain and the two runs, each a row of its own length; a
// SLIDING ring is the ball's chain, the two runs' SUM held at the chain's
// length (the chain passing through the ring), and their DIFFERENCE - the
// friction, which holds the chain from passing through the ring and is
// bounded by Coulomb's law (`slideRows`). Each rope r has a direction `d_r`
// moving J along which shortens it, a rate `e_r` at which its far bodies
// shorten it with J standing still, and a compliance `k_r` (its far bodies'
// effective inverse mass; zero for a run to a static post). A row i of
// coefficients c_i has the direction `g_i = Σ c_ir·d_r` at J, and the rows
// couple through the far bodies they share, `W_ij = Σ_r c_ir·c_jr·k_r`, and
// through J, of mass `M`, which moves at `v = v0 + (x + Σ λ_r·d_r)/M` (`x` the
// drum's impulse, which no row owns). Each row's soft-step update
// (`ropeImpulse`'s, with J's velocity in its rate), times its compliance, is
//   Σ_j (W_ij/ms_i)·Δ_j + g_i·(Σ_j g_j·Δ_j)/M = -(e_i + bias_i + g_i·v) - Σ_j (W_ij/ms_i)·s_j·λ_j
// with `ms`/`s` the soft step's mass and impulse scales and `v` J's velocity
// under the impulses the rows carry in. The softness is the FAR bodies' and
// the coupling through J is rigid, and that is deliberate: Box2D's block form
// (`K·Δ = -Ms·(Ċ + bias) - K·S·λ` over the whole effective mass) put the half
// kilogram of ring into every run's effective mass, the soft spring that held
// a 200 kg platform's run was then a half-kilogram spring at 60 Hz, and the
// platform sagged 10 mm on it (`ring-heavy`). How stiff a chain is has nothing
// to do with what the ring on it weighs. On one row the update is
// `ropeImpulse`'s exactly.
// It is solved for the IMPULSES, not for J's velocity: in the velocity form a
// run to a static post enters as an effective MASS, unbounded, and the first
// draft's floor of 1e7 kg times its round-off left 1e-4 N·s of J's balance
// unaccounted for; here every entry is of the order of the compliances and
// `1/M`, and J's balance holds by construction.
//
// Each row's new impulse is held in a box - a rope pulls and never pushes, the
// friction is bounded both ways, the cuff's stop on the ring pushes and never
// pulls - which makes the block a small mixed linear complementarity problem,
// solved by trying its cases (`solveBlock`).
//
// J moves with the velocity the BIASED pass solved, before the relax pass
// reads the rows, as the island moves its bodies after the biased pass.
//
// J IS DRAGGED, NOT WEIGHTED (`RING_DRAG`). Strictly free, J is unresisted
// across the rows wherever they pull along one line, and nearly so a hair off
// it: a platform hung below the ring and the ball hung beside it, a few
// degrees apart, left J a 0.01 kg stiffness across the line against the ball's
// 52 kg along it, and one pass flung J a metre sideways, the runs went slack,
// and the platform fell (`ring-heavy`, the first draft). Something has to
// resist J's motion in every direction. The second draft gave J a MASS, half a
// kilogram, and that was wrong in a way the cases could not see: half a
// kilogram between two runs at a platform's 2.6 kN is a transverse spring at
// 131 rad/s, 21 Hz, which nothing damped, and J buzzed sideways on the chain
// the moment the cuff threaded on (`session-271f`, Tris: "it vibrates rapidly
// when I attach"; J's speed across the chain flipping sign frame to frame,
// +4.1, +0.4, -1.8, -0.2, +1.1 m/s, 74 mm of second difference at worst). A
// ring and the few links about it have no business carrying momentum of their
// own at that tension; what resists their motion is the chain they are on. So
// J is massless, and DRAGGED toward the chain's own motion where it stands -
// the velocity of the chain's material there, interpolated between the nodes
// either side (`chainVelocity`) - by a viscous drag whose impulse over a
// substep is `D·h·(v - v_chain)`: in the block it is exactly a mass of `D·h`
// whose substep starts at the chain's velocity rather than its own, so there
// is still no direction J is free to be flung along, and nothing carries from
// one substep to the next to ring. The drag is BETWEEN J and the chain, so its
// reaction goes into the bodies the chain's nodes either side are on, shared
// as the chain's velocity was (`pushChain`): applied to nothing, it was a force
// from outside the world wherever those bodies moved, and on a swinging
// platform it did work - 537 J in 54 unforced frames (`ball-chain-ring`'s
// `energy-gained`). Internal, it can only take energy out.

import { Vec2 } from "../engine/vec2";
import { PhysicsBody2D, RigidBody2D, StaticBody2D, type CollisionObject2D } from "../engine/body";
import { circleShape } from "../engine/shapes";
import { invInertiaOf, invMassOf, islandOwns, type Softness } from "../engine/ties";
import { Rope, type RopeRowTerm } from "../classes/rope";
import { RopeContact, type RopeWrap } from "../lib/ropeContact";
import { MANACLE_REACH } from "../lib/manacle";
import {
  RopeChainRing,
  type BallRowAtRing,
  type ChainRingBlock,
  type ChainRingMode,
  type CuffStop,
} from "../lib/chainRing";
import { applyTerm, trackTermResponse, type SceneChain } from "./chains";

// The radius of the point J stands on, metres: a frame body is a body with a
// shape, and the run ropes' end resolvers read their end's shape. Far below
// anything the wrap machinery measures, so nothing wraps it.
const RING_FRAME_RADIUS = 1e-4;

// The drag that holds J to the chain's own motion, N·s/m (see the file
// comment): at the island's substep of 1/480 s, the half kilogram the second
// draft's mass was, without the momentum.
export const RING_DRAG = 240;

// How close to an anchor a sliding ring may run, metres, along the chain: the
// anchors are closed ends, and the cuff's own reach is as near as it gets.
const RING_STOP = MANACLE_REACH;

// The ropes that meet at J, in the order the rows' coefficients name them:
// the ball's chain, run A, run B, and the cuff's stop (`CuffStop`).
interface Rope3 {
  d: Vec2;
  k: number;
  e: number;
}

// A row of the block for one pass (see the file comment).
interface BlockRow {
  coef: readonly number[];
  // The soft step: the bias the row is driven to, its mass and impulse scales.
  bias: number;
  ms: number;
  s: number;
  // The accumulated impulse, its box, and the new one the pass solves.
  impulse: number;
  lo: number;
  hi: number;
  next: number;
}

// The soft step's terms for a rope row (`ropeImpulse`): speculative while
// slack, soft while over and biased, rigid in the relax pass.
function rowSoft(slack: number, h: number, soft: Softness, useBias: boolean): { bias: number; ms: number; s: number } {
  if (slack > 0) return { bias: slack / h, ms: 1, s: 0 };
  return barSoft(slack, soft, useBias);
}

// ...and for a two-sided row, an equality: soft on its error either way while
// biased, rigid in the relax pass. Never speculative: a two-sided row driven
// to close its slack in a substep pushes the slack open as hard (see the cuff's
// stop in `solveWithBall`).
function barSoft(slack: number, soft: Softness, useBias: boolean): { bias: number; ms: number; s: number } {
  if (useBias) return { bias: soft.biasRate * slack, ms: soft.massScale, s: soft.impulseScale };
  return { bias: 0, ms: 1, s: 0 };
}

// A rope no row names: the cuff's stop where there is none this pass.
const NO_ROPE: Rope3 = { d: Vec2.ZERO, k: 0, e: 0 };

export class ChainRingHold implements ChainRingBlock {
  // The body J stands on: a static outside the world, moved to J. Nothing
  // collides with it and no wrap scan sees it.
  readonly frame: StaticBody2D;
  readonly runA: Rope;
  readonly runB: Rope;
  // The ball's chain's end.
  readonly end: RopeChainRing;
  // The chain's length, which the two runs share.
  readonly length: number;
  // The accumulated impulses of the two runs, N·s, warm-started across
  // substeps and frames: their tensions times the substep, whichever rows
  // carried them.
  impulseA = 0;
  impulseB = 0;
  // The cuff's stop's accumulated impulse, N·s, zero or less: the push where
  // the cuff jams on the ring (`solveWithBall`), and the terms it went into.
  impulseStop = 0;
  private stopTerms: readonly RopeRowTerm[] = [];
  // Whether a sliding ring is at one of its stops this substep, and so held
  // there as a fixed one (`prepare`).
  private stopped = false;
  // J's velocity as the last biased pass solved it, and whether it has yet to
  // be integrated; the velocity the last pass of all left it; and the chain's
  // own velocity at J, which the drag pulls toward (`chainVelocity`).
  private velocity = Vec2.ZERO;
  private pendingMove = false;
  private carried = Vec2.ZERO;
  private start = Vec2.ZERO;
  private h = 0;
  // The drag's impulse on J this substep so far, whose reaction the chain's
  // bodies have been given (`pushChain`).
  private dragApplied = Vec2.ZERO;
  // The worst inconsistency of the frame's passes (`solveBlock`): zero
  // whenever the block found the case that solves it, which it always should;
  // the `ring-unsolved` invariant reads it.
  inconsistency = 0;

  // J's velocity as the last pass left it, for the digest.
  get velocityNow(): Vec2 {
    return this.carried;
  }

  private constructor(
    readonly chain: SceneChain,
    readonly mode: ChainRingMode,
    readonly friction: number,
    at: Vec2,
    split: number,
    wrapsA: RopeWrap[],
    wrapsB: RopeWrap[],
  ) {
    this.length = chain.rope.maxRopeLength;
    this.frame = new StaticBody2D();
    this.frame.name = "ChainRing";
    this.frame.setShape(circleShape(RING_FRAME_RADIUS));
    this.frame.globalPosition = at;
    const rope = chain.rope;
    this.runA = new Rope(rope.start.contact, new RopeContact(this.frame, Vec2.ZERO), wrapsA, split);
    this.runB = new Rope(new RopeContact(this.frame, Vec2.ZERO), rope.end.contact, wrapsB, this.length - split);
    this.end = new RopeChainRing(new RopeContact(this.frame, Vec2.ZERO), mode, this);
  }

  // Thread a ring onto `chain` at the point of its path nearest `cuff` (the
  // cuff's centre where it struck, as a vine's ring threads on), never nearer
  // either anchor than the cuff's reach: the anchors are closed ends.
  //
  // The chain's path is straight between its nodes and its length may be more
  // than the path (an authored chain with slack), so where along the CHAIN the
  // ring is is read as a fraction of the path: the point a third of the way
  // along the path is a third of the way along the chain.
  static thread(chain: SceneChain, cuff: Vec2): ChainRingHold | null {
    const mode = chain.ring;
    if (mode === null) return null;
    const points = chain.rope.path().map((n) => n.contact.globalPosition);
    let total = 0;
    for (let i = 0; i + 1 < points.length; i++) total += points[i]!.distanceTo(points[i + 1]!);
    if (!(total > 2 * RING_STOP)) return null;
    // The nearest point of the path to the cuff, and the arc to it.
    let best = Infinity;
    let bestArc = 0;
    let arc = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i]!;
      const b = points[i + 1]!;
      const span = b.sub(a);
      const len = span.length();
      const t = len > 0 ? Math.min(1, Math.max(0, cuff.sub(a).dot(span) / (len * len))) : 0;
      const d = a.add(span.mul(t)).distanceTo(cuff);
      if (d < best) {
        best = d;
        bestArc = arc + t * len;
      }
      arc += len;
    }
    const along = Math.min(total - RING_STOP, Math.max(RING_STOP, bestArc));
    // The point at that arc, and the span it is on.
    arc = 0;
    let span = 0;
    let at = points[0]!;
    for (let i = 0; i + 1 < points.length; i++) {
      const len = points[i]!.distanceTo(points[i + 1]!);
      if (along <= arc + len || i + 2 === points.length) {
        span = i;
        at = points[i]!.add(points[i + 1]!.sub(points[i]!).mul(len > 0 ? (along - arc) / len : 0));
        break;
      }
      arc += len;
    }
    const split = (along / total) * chain.rope.maxRopeLength;
    // Path node `span` is the last before J: the start (0) or wrap `span - 1`.
    const wraps = chain.rope.wraps;
    const hold = new ChainRingHold(chain, mode, chain.ringFriction, at, split, wraps.slice(0, span), wraps.slice(span));
    chain.hold(hold);
    return hold;
  }

  // Whether a sliding ring is held at one of its stops this substep.
  get atStop(): boolean {
    return this.stopped;
  }

  // Where J stands.
  get at(): Vec2 {
    return this.frame.globalPosition;
  }

  // How much of the chain is run A's.
  get split(): number {
    return this.runA.maxRopeLength;
  }

  // The chain as it is drawn while held: run A to J, then run B.
  drawPath(): Vec2[] {
    const a = this.runA.path().map((n) => n.contact.globalPosition);
    const b = this.runB.path().map((n) => n.contact.globalPosition);
    return [...a, ...b.slice(1)];
  }

  // ...and against the render transforms.
  renderDrawPath(alpha: number): Vec2[] {
    const a = this.runA.path().map((n) => n.contact.renderGlobalPosition(alpha));
    const b = this.runB.path().map((n) => n.contact.renderGlobalPosition(alpha));
    return [...a, ...b.slice(1)];
  }

  // The chain's nodes either side of J and their shares of the chain's motion
  // there: the nearer node the larger, the chord between them being the chain.
  private chainNodes(): { before: RopeContact; after: RopeContact; wa: number; wb: number } {
    const a = this.runA.path();
    const b = this.runB.path();
    const before = a[a.length - 2]!.contact;
    const after = b[1]!.contact;
    const at = this.at;
    const da = at.distanceTo(before.globalPosition);
    const db = at.distanceTo(after.globalPosition);
    const sum = da + db;
    return sum > 0 ? { before, after, wa: db / sum, wb: da / sum } : { before, after, wa: 0.5, wb: 0.5 };
  }

  // The velocity of the chain's material at J. A static node stands still; a
  // body's node moves with the body at that point.
  private chainVelocity(): Vec2 {
    const { before, after, wa, wb } = this.chainNodes();
    return nodeVelocity(before.obj, before.globalPosition)
      .mul(wa)
      .add(nodeVelocity(after.obj, after.globalPosition).mul(wb));
  }

  // The drag's reaction: `impulse` taken from the chain's bodies either side of
  // J, in the shares its velocity was read in.
  private pushChain(impulse: Vec2): void {
    if (impulse.x === 0 && impulse.y === 0) return;
    const { before, after, wa, wb } = this.chainNodes();
    pushBody(before.obj, before.globalPosition, impulse.mul(-wa));
    pushBody(after.obj, after.globalPosition, impulse.mul(-wb));
  }

  // The chain's nodes either side of J (`ChainRingBlock.neighbours`).
  neighbours(alpha: number | null): { before: Vec2; after: Vec2 } {
    const a = this.runA.path();
    const b = this.runB.path();
    const at = (n: (typeof a)[number]): Vec2 =>
      alpha === null ? n.contact.globalPosition : n.contact.renderGlobalPosition(alpha);
    return { before: at(a[a.length - 2]!), after: at(b[1]!) };
  }

  // The bodies the chain's two runs hold: the island's to integrate.
  bodies(): readonly RigidBody2D[] {
    const out: RigidBody2D[] = [];
    for (const run of [this.runA, this.runB]) {
      for (const node of run.path()) {
        const obj = node.contact.obj;
        if (obj instanceof RigidBody2D && islandOwns(obj) && !out.includes(obj)) out.push(obj);
      }
    }
    return out;
  }

  // Once a frame, before the island's first substep: the runs' frames, as an
  // authored chain's row opens its rope's (`RopeRow.beginFrame`).
  beginFrame(dt: number): void {
    this.inconsistency = 0;
    for (const run of [this.runA, this.runB]) {
      run.beginFrame(dt);
      run.noteBlockedByGeometry(false);
    }
  }

  prepare(h: number): void {
    this.h = h;
    this.flushMove();
    const scene = this.chain.wrapBodies;
    for (const run of [this.runA, this.runB]) {
      run.rowPrepare(scene);
      run.leaseLength(run.takeTopologyGrowth());
    }
    this.start = this.chainVelocity();
    this.dragApplied = Vec2.ZERO;
    if (this.mode === "slide") this.resplit();
  }

  // A SLIDING ring's split follows the chain through it: the sum row holds
  // the two runs' total, and where along it J stands is wherever J has moved
  // to - the run to A as it measures, plus its share of the difference
  // between the chain and the two runs, slack or stretch alike. At either
  // stop the ring is held there, as a fixed ring, for the substep.
  //
  // The tension is one either side of a sliding ring, so a stretched chain
  // is stretched along both runs by their lengths. Until 2026-12-03 only
  // slack was shared and run A was given every millimetre it measured, so
  // the whole chain's stretch was charged to run B: on `session-204f` a
  // chain 13 mm over put B at the stop's 53.5 mm while it measured 66 mm,
  // wrapped round a corner of the body it is bolted to 65.5 mm short of its
  // anchor - a length B could never come to. Held there as a fixed ring, B
  // dragged J on, J lengthened A, and A's length kept the ring at its stop:
  // 58 mm over by f64 (`ring-run-over-length`).
  private resplit(): void {
    const a = this.runA;
    const b = this.runB;
    const lenA = a.rowTerms().length;
    const lenB = b.rowTerms().length;
    const leaseA = a.constraintLength - a.maxRopeLength;
    const total = lenA + lenB;
    const error = a.constraintLength + b.constraintLength - total;
    const along = total > 0 ? lenA + (error * lenA) / total - leaseA : a.maxRopeLength;
    const split = Math.min(this.length - RING_STOP, Math.max(RING_STOP, along));
    this.stopped = split !== along;
    a.maxRopeLength = split;
    b.maxRopeLength = this.length - split;
  }

  warmStart(stop: CuffStop | null): void {
    if (this.impulseA !== 0) for (const t of this.farTerms(this.runA)) applyTerm(t, this.impulseA);
    if (this.impulseB !== 0) for (const t of this.farTerms(this.runB)) applyTerm(t, this.impulseB);
    // The stop's push, where the ball is still against it; where it is not,
    // the push is not carried into the substep at all.
    if (stop === null) {
      this.impulseStop = 0;
      this.stopTerms = [];
    } else if (this.impulseStop !== 0) {
      for (const t of stop.terms) applyTerm(t, this.impulseStop);
      this.stopTerms = stop.terms;
    }
  }

  // The stop's push taken back out of the bodies it went into, for a pass
  // with no stop.
  private dropStop(): void {
    if (this.impulseStop !== 0) for (const t of this.stopTerms) applyTerm(t, -this.impulseStop);
    this.impulseStop = 0;
    this.stopTerms = [];
  }

  finishFrame(): void {
    this.flushMove();
  }

  // J moved by the biased pass's velocity over the substep.
  private flushMove(): void {
    if (!this.pendingMove) return;
    this.pendingMove = false;
    if (this.velocity.x === 0 && this.velocity.y === 0) return;
    this.frame.globalPosition = this.frame.globalPosition.add(this.velocity.mul(this.h));
  }

  // A run's terms but J's own: the bodies the run pulls on.
  private farTerms(run: Rope): RopeRowTerm[] {
    return run.rowTerms().terms.filter((t) => t.body !== this.frame);
  }

  // A run as the block reads it: J's direction, its far side's rate and
  // compliance, its slack, and the terms its impulse goes to.
  private runOf(run: Rope): { rope: Rope3; slack: number; terms: RopeRowTerm[] } {
    const { length, constraint, terms } = run.rowTerms();
    let d = Vec2.ZERO;
    let k = 0;
    let rate = 0;
    const far: RopeRowTerm[] = [];
    for (const t of terms) {
      if (t.body === this.frame) {
        d = t.dir.mul(t.ma);
        continue;
      }
      far.push(t);
      if (t.body instanceof RigidBody2D) {
        k +=
          t.body.track !== null
            ? trackTermResponse(t, t.body.track)
            : t.ma * t.ma * (invMassOf(t.body) + t.arm * t.arm * invInertiaOf(t.body));
        rate += t.ma * (t.dir.dot(t.body.linearVelocity) + t.arm * t.body.angularVelocity);
      } else {
        rate += t.ma * t.dir.dot(t.vel);
      }
    }
    return { rope: { d, k, e: rate }, slack: constraint - length, terms: far };
  }

  solveWithBall(ball: BallRowAtRing): number {
    const { h, soft, useBias } = ball;
    // The biased pass moved the bodies; J moves with them before the relax
    // pass reads the rows.
    if (!useBias) this.flushMove();
    const A = this.runOf(this.runA);
    const B = this.runOf(this.runB);
    // The cuff's stop: wound up to the ring, the cuff jams on it and the chain
    // to it pushes, so the ring is carried at the cuff's reach rather than
    // drawn onto a free span too short to have a direction (`session-307f`).
    // It refuses closing past the reach and nothing else: a row of its own,
    // pushing only, driven by its own gap - speculative while the cuff is
    // short of the ring, soft inside it - and its impulse its own, into its
    // own terms (`CuffStop`). Coiled, it is a rope of its own, the ball's
    // centre to J, coupled to the chain through the ball they share
    // (`cross`); until 2026-12-03 it was always on the chain's own row, and
    // saw nothing of the ball winding itself onto the ring (`session-261f`,
    // `BallChainRow.cuffStop`).
    //
    // With nothing coiled the stop is on the chain's own row, the one
    // constraint the pull is at another target, and two rules follow. The two
    // are never free together (`solveBlock`): their matrix is singular. And
    // where the reach is at or past the chain's own length (`gap <= -slack`)
    // the cuff would jam even at full length, so the chain stands at its
    // length, pulling and pushing: ONE row, two-sided, soft on its error and
    // never speculative. Two one-sided rows there asked opposite lengths - the
    // chain a millimetre over, the cuff a few inside its reach - and no case
    // of the block solved both (`session-307f` f170, `ring-unsolved`).
    //
    // The stop was first the ball's row with its lower bound dropped, which
    // kept the slack's speculative target: a ball swinging past the ring on a
    // slack chain was an equality that opened the whole slack in one substep
    // as a push - J thrown off at 78 m/s, run A 86 mm over, the hoist's
    // platform launched (`session-173f` f81).
    const cuff = ball.stop;
    const own = cuff !== null && cuff.rope === null;
    const bar = own && cuff.gap <= -ball.slack;
    const stopRope = cuff?.rope ?? NO_ROPE;
    const ropes: Rope3[] = [{ d: ball.dir, k: ball.w, e: ball.rate }, A.rope, B.rope, stopRope];
    const sb = bar ? barSoft(ball.slack, soft, useBias) : rowSoft(ball.slack, h, soft, useBias);
    // A push: the bias negated, its soft scales as a pull's.
    const jam = cuff === null || bar ? null : rowSoft(cuff.gap, h, soft, useBias);
    const stop: BlockRow | null =
      jam === null
        ? null
        : {
            coef: own ? [1, 0, 0, 0] : [0, 0, 0, 1],
            bias: -jam.bias,
            ms: jam.ms,
            s: jam.s,
            impulse: this.impulseStop,
            lo: -Infinity,
            hi: 0,
            next: 0,
          };
    // No stop this pass: its push comes back out of the bodies it went into.
    if (stop === null) this.dropStop();
    const rows: BlockRow[] = [
      {
        coef: [1, 0, 0, 0],
        bias: sb.bias,
        ms: sb.ms,
        s: sb.s,
        impulse: ball.impulse,
        lo: bar ? -Infinity : 0,
        hi: Infinity,
        next: 0,
      },
    ];
    if (this.mode === "slide" && !this.stopped) {
      rows.push(...this.slideRows(A.rope, B.rope, A.slack + B.slack, h, soft, useBias));
    } else {
      const sa = rowSoft(A.slack, h, soft, useBias);
      const sB = rowSoft(B.slack, h, soft, useBias);
      rows.push(
        { coef: [0, 1, 0, 0], bias: sa.bias, ms: sa.ms, s: sa.s, impulse: this.impulseA, lo: 0, hi: Infinity, next: 0 },
        { coef: [0, 0, 1, 0], bias: sB.bias, ms: sB.ms, s: sB.s, impulse: this.impulseB, lo: 0, hi: Infinity, next: 0 },
      );
    }
    if (stop !== null) rows.push(stop);
    // The drum's pull (`BallChainRow`'s motor impulse, solved with J standing
    // still) pulls on J as well, along the ball's chain: the runs carry it.
    const external = ball.dir.mul(ball.motor);
    const cross = cuff?.rope ? [{ a: 0, b: 3, k: cuff.rope.cross }] : [];
    const { v, inconsistency } = solveBlock(rows, ropes, cross, external, RING_DRAG * h, this.start);
    this.inconsistency = Math.max(this.inconsistency, inconsistency);
    if (useBias) {
      this.velocity = v;
      this.pendingMove = true;
    }
    this.carried = v;
    // The drag's impulse on J for the substep as this pass has it; the chain
    // takes the change since the last pass.
    const drag = this.start.sub(v).mul(RING_DRAG * h);
    this.pushChain(drag.sub(this.dragApplied));
    this.dragApplied = drag;
    // Each rope's new impulse, from the rows that carry it.
    // The stop's is its own, into its own terms, even where it is a row on
    // the chain's.
    let nextA = 0;
    let nextB = 0;
    let nextBall = 0;
    for (const row of rows) {
      if (row === stop) continue;
      nextBall += row.coef[0] * row.next;
      nextA += row.coef[1] * row.next;
      nextB += row.coef[2] * row.next;
    }
    if (stop !== null && cuff !== null) {
      const applied = stop.next - this.impulseStop;
      if (applied !== 0) for (const t of cuff.terms) applyTerm(t, applied);
      this.impulseStop = stop.next;
      this.stopTerms = cuff.terms;
    }
    const appliedA = nextA - this.impulseA;
    const appliedB = nextB - this.impulseB;
    this.impulseA = nextA;
    this.impulseB = nextB;
    if (appliedA !== 0) for (const t of A.terms) applyTerm(t, appliedA);
    if (appliedB !== 0) for (const t of B.terms) applyTerm(t, appliedB);
    return nextBall;
  }

  // A SLIDING ring's rows: the two runs' sum at the chain's length, the chain
  // running through the ring, and their difference, the friction that holds it
  // from running - a rigid row on the chain's slip through the ring, bounded by
  // Coulomb's law as the rail bounds its ring's (`slideStep`): what the chain
  // pulls the ring with along itself at most `μ` times what it pulls it with
  // across. Along is the difference row's direction at J, `dA - dB`, square to
  // the sum's, `dA + dB`, which is the across, so the bound on the difference's
  // impulse is `μ·λ_sum·|dA + dB| / |dA - dB|`, read from the sum's impulse as
  // the pass finds it (Box2D's friction reads its normal row's the same way).
  // A straight chain presses on the ring with nothing and holds it with
  // nothing; neither run may be driven to push (`|λ_diff| <= λ_sum`).
  private slideRows(a: Rope3, b: Rope3, slack: number, h: number, soft: Softness, useBias: boolean): BlockRow[] {
    const sum = (this.impulseA + this.impulseB) / 2;
    const diff = (this.impulseA - this.impulseB) / 2;
    const across = a.d.add(b.d).length();
    const along = a.d.sub(b.d).length();
    const bound = Math.min(sum, along > 1e-9 ? (this.friction * sum * across) / along : sum);
    const ss = rowSoft(slack, h, soft, useBias);
    return [
      { coef: [0, 1, 1, 0], bias: ss.bias, ms: ss.ms, s: ss.s, impulse: sum, lo: 0, hi: Infinity, next: 0 },
      { coef: [0, 1, -1, 0], bias: 0, ms: 1, s: 0, impulse: diff, lo: -bound, hi: bound, next: 0 },
    ];
  }

  // Let go: the chain is one rope again, its wraps run A's then run B's, its
  // length what it always was, and its row carries on from the tension the
  // runs ended on - the smaller, since the larger was carrying the ball.
  release(): void {
    this.flushMove();
    const rope = this.chain.rope;
    rope.wraps = [...this.runA.wraps, ...this.runB.wraps];
    this.chain.row.impulse = Math.min(this.impulseA, this.impulseB);
    this.chain.unhold(this);
  }
}

// The block's solve (see the file comment): each row's new accumulated
// impulse in `next`, and J's velocity, with `external` an impulse on J no row
// owns, `mass` the drag's `D·h` and `start` the chain's velocity at J, which
// the drag pulls toward.
//
// Each row's new impulse is in a box - `[0, ∞)` for a rope, `[-b, b]` for the
// friction - so which rows are free and which stand on a bound is a mixed
// linear complementarity problem, and with at most four rows it is solved the way
// Box2D's two-point block solver solves its two: by trying the cases. Every
// assignment of the rows to free / at its lower bound / at its upper bound is
// solved, the most free rows first, and the first consistent with itself wins
// - every free row inside its box, every row on a bound pushing against it.
// With J's mass in the matrix the consistent case is unique wherever the rows
// share one softness, so the order only makes the search deterministic. The
// heuristic it replaced - solve all, drop the most negative, solve again -
// dropped the wrong row: a slack ball's chain, solved as if it pulled, drove J
// sideways at 20 m/s, and that made the chain's own run read as the most
// negative (`ring-heavy`, the platform let fall for three frames). Should no
// case be consistent - round-off on a boundary - the least inconsistent is
// taken, and how far off it was is returned for the invariant.
function solveBlock(
  rows: BlockRow[],
  ropes: readonly Rope3[],
  cross: readonly { a: number; b: number; k: number }[],
  external: Vec2,
  mass: number,
  start: Vec2,
): { v: Vec2; inconsistency: number } {
  const n = rows.length;
  const g = rows.map((r) => {
    let d = Vec2.ZERO;
    for (let k = 0; k < ropes.length; k++) if (r.coef[k] !== 0) d = d.add(ropes[k]!.d.mul(r.coef[k]!));
    return d;
  });
  // The far bodies' compliance, softened per row - each rope's own, and where
  // two ropes share a far body, their coupling through it (`cross`) - and J's
  // rigid coupling.
  const W: number[][] = [];
  const K: number[][] = [];
  for (let i = 0; i < n; i++) {
    W.push([]);
    K.push([]);
    for (let j = 0; j < n; j++) {
      const ci = rows[i]!.coef;
      const cj = rows[j]!.coef;
      let wij = 0;
      for (let r = 0; r < ropes.length; r++) wij += ci[r]! * cj[r]! * ropes[r]!.k;
      for (const c of cross) wij += (ci[c.a]! * cj[c.b]! + ci[c.b]! * cj[c.a]!) * c.k;
      wij /= rows[i]!.ms;
      W[i]!.push(wij);
      K[i]!.push(wij + g[i]!.dot(g[j]!) / mass);
    }
  }
  // J's velocity under the impulses the rows carry into the pass.
  let cur = start.add(external.div(mass));
  for (let i = 0; i < n; i++) cur = cur.add(g[i]!.mul(rows[i]!.impulse / mass));
  const rhs: number[] = [];
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    let rate = g[i]!.dot(cur) + row.bias;
    for (let r = 0; r < ropes.length; r++) rate += row.coef[r]! * ropes[r]!.e;
    let ws = 0;
    for (let j = 0; j < n; j++) ws += W[i]![j]! * rows[j]!.s * rows[j]!.impulse;
    rhs.push(-rate - ws);
  }
  // Every assignment: 0 free, 1 at the lower bound, 2 at the upper (finite
  // bounds only: the cuff's stop has none below). Most free first, then by
  // the assignment's own order. Two rows on one constraint - the ball's
  // chain's pull and the cuff's stop on its row, at their own targets - are
  // never free together: their matrix is singular, `solveSmall` would leave
  // one at zero, and a free row's residual is not checked, so the case would
  // pass while solving neither. Whichever of them holds, the other stands on
  // its bound.
  const twin = (i: number, j: number): boolean =>
    rows[i]!.coef.every((c, r) => c === rows[j]!.coef[r]);
  const states: number[][] = [[]];
  for (let i = 0; i < n; i++) {
    const options = [0];
    if (Number.isFinite(rows[i]!.lo)) options.push(1);
    if (Number.isFinite(rows[i]!.hi)) options.push(2);
    const next: number[][] = [];
    for (const s of states) for (const o of options) next.push([...s, o]);
    states.splice(0, states.length, ...next);
  }
  const apart = (state: number[]): boolean => {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (state[i] === 0 && state[j] === 0 && twin(i, j)) return false;
    return true;
  };
  states.splice(0, states.length, ...states.filter(apart));
  states.sort((x, y) => x.filter((o) => o !== 0).length - y.filter((o) => o !== 0).length);
  const TOL = 1e-10;
  let best: { delta: number[]; worst: number } | null = null;
  for (const state of states) {
    const delta = rows.map((r, i) => (state[i] === 1 ? r.lo - r.impulse : state[i] === 2 ? r.hi - r.impulse : 0));
    const free: number[] = [];
    for (let i = 0; i < n; i++) if (state[i] === 0) free.push(i);
    const a = free.map((i) => free.map((j) => K[i]![j]!));
    const b = free.map((i) => {
      let v = rhs[i]!;
      for (let j = 0; j < n; j++) if (state[j] !== 0) v -= K[i]![j]! * delta[j]!;
      return v;
    });
    const x = solveSmall(a, b);
    free.forEach((i, k) => (delta[i] = x[k]!));
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const row = rows[i]!;
      const next = row.impulse + delta[i]!;
      let residual = rhs[i]!;
      for (let j = 0; j < n; j++) residual -= K[i]![j]! * delta[j]!;
      const wrong =
        state[i] === 0
          ? Math.max(row.lo - next, next - row.hi)
          : state[i] === 1
            ? residual
            : -residual;
      if (wrong > worst) worst = wrong;
    }
    if (best === null || worst < best.worst) best = { delta, worst };
    if (worst <= TOL) break;
  }
  const delta = best!.delta;
  let v = cur;
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    row.next = Math.min(row.hi, Math.max(row.lo, row.impulse + delta[i]!));
    v = v.add(g[i]!.mul((row.next - row.impulse) / mass));
  }
  return { v, inconsistency: best!.worst <= TOL ? 0 : best!.worst };
}

// `A x = b` for a matrix of at most 4x4 (symmetric where its rows share a
// softness), by Gaussian elimination with partial pivoting. A pivot that has vanished is a
// direction the rows do not determine - two runs on one straight line between
// two posts carry any pretension equally well - and its unknown is left at
// zero, the least impulse that solves the rest.
function solveSmall(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  let scale = 0;
  for (let i = 0; i < n; i++) scale = Math.max(scale, Math.abs(m[i]![i]!));
  const tiny = 1e-12 * (scale > 0 ? scale : 1);
  const pivotOf: number[] = [];
  let row = 0;
  for (let col = 0; col < n && row < n; col++) {
    let p = row;
    for (let r = row + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[p]![col]!)) p = r;
    if (Math.abs(m[p]![col]!) <= tiny) continue;
    [m[row], m[p]] = [m[p]!, m[row]!];
    for (let r = 0; r < n; r++) {
      if (r === row) continue;
      const f = m[r]![col]! / m[row]![col]!;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) m[r]![c]! -= f * m[row]![c]!;
    }
    pivotOf[col] = row;
    row++;
  }
  const x = new Array<number>(n).fill(0);
  for (let col = 0; col < n; col++) {
    const r = pivotOf[col];
    if (r !== undefined) x[col] = m[r]![n]! / m[r]![col]!;
  }
  return x;
}

// An impulse into a body at a world point, as the island applies one
// (`invMassOf`, `invInertiaOf`: a kinematically turned body is locked to a
// row), along its line for a body on a track; nothing for anything else.
function pushBody(obj: CollisionObject2D, at: Vec2, impulse: Vec2): void {
  if (!(obj instanceof RigidBody2D)) return;
  const r = at.sub(obj.globalPosition);
  if (obj.track !== null) {
    obj.track.push(obj, obj.track.along(impulse, r));
    return;
  }
  obj.linearVelocity = obj.linearVelocity.add(impulse.mul(invMassOf(obj)));
  obj.angularVelocity += r.cross(impulse) * invInertiaOf(obj);
}

// How fast a point on `obj` moves: a body's velocity at the point, nothing
// for anything else.
function nodeVelocity(obj: CollisionObject2D, at: Vec2): Vec2 {
  return obj instanceof PhysicsBody2D ? obj.velocityAtPoint(at) : Vec2.ZERO;
}

// The chains that take a ring and hold none, for the hook to sweep.
export function ringableChains(chains: readonly SceneChain[]): SceneChain[] {
  return chains.filter((c) => c.ring !== null && c.heldBy === null);
}
