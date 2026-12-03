// Chain-ring cases: the ball's cuff threaded onto an authored chain, run by
// `cli rings` (docs/scene-chains.md, "The ring on a chain"; plans/chain-ring.md).
//
// Written RED, before the mechanism (2026-12-03), so what it has to do is
// fixed before how it does it. What it has to do, in Tris's words: "the
// ball's weight should be able to apply forces to the chain - eg. imagine a
// chain suspended horizontally between two objects. If the player hangs from
// the suspended chain it should pull the chain down at the connection point -
// pulling the two objects closer to each other." Both rings - one that slides
// and one that does not slide at all - and either look.
//
// Like the rail suite, the ring has CLOSED FORMS, and they are what is
// asserted: a chain between two fixed posts with the ball hung from it is a
// massless ring on a string of fixed length, so
//   - a FIXED ring struck at arc `s` from post A stands where the two runs,
//     `s` and `L - s`, meet: the lower intersection of the circles about the
//     two posts;
//   - a frictionless SLIDING ring stands at the bottom of the ellipse whose
//     foci are the posts and whose string is `L`;
//   - a sliding ring with friction stands where the pull is inside the cone.
// Every assertion is a bound. Nothing here pins a feel number (the slide's
// friction, how fast it settles): those are played first.

import { Vec2 } from "../engine/vec2";
import { dmath } from "../engine/dmath";
import { RigidBody2D } from "../engine/body";
import type { RawLevelData, LevelBodyData, ChainData } from "../level/levelFormat";
import { BallLevel } from "../level/ballLevel";
import { button, emptyFrameInput, type FrameInput } from "../input/frameInput";
import { RopeChainRing } from "../lib/chainRing";
import { ChainRingHold } from "../level/chainRing";
import { MANACLE_REACH } from "../lib/manacle";
import { CHAIN_LINK_LEN, sceneChainLinks } from "../render/chainMetrics";
import { checkBallInvariants, type Violation } from "./trace";

const DT = 1 / 60;

export interface ChainRingResult {
  name: string;
  passed: boolean;
  details: string[];
  expectedFail?: true;
}

function claims(): { check: (claim: string, got: boolean) => void; details: string[]; passed: () => boolean } {
  const details: string[] = [];
  let passed = true;
  return {
    details,
    check: (claim, got) => {
      if (!got) passed = false;
      details.push(`${got ? "ok  " : "BAD "} ${claim}`);
    },
    passed: () => passed,
  };
}

const mm = (m: number): string => `${(m * 1000).toFixed(1)} mm`;
const cm = (m: number): string => `${(m * 100).toFixed(1)} cm`;

// ---------------------------------------------------------------------------
// Scenes, authored in pixels as every level is (100 px = 1 m), around the ball
// at the origin.
// ---------------------------------------------------------------------------

// A static post, 20 px square, centred at (`x`, `y`) px, carrying anchor `id`
// on the face `side` (-1 its left face, +1 its right), so a chain leaves it
// level.
function post(x: number, y: number, id: number, side: number): LevelBodyData {
  return {
    kind: "static",
    x,
    y,
    rot: 0,
    objects: [
      { type: "collision", shape: { kind: "rect", w: 20, h: 20 } },
      { type: "anchor", id, x: side * 10, y: 0, rot: 0 },
    ],
  } as LevelBodyData;
}

// The two posts of the fixed-end cases: anchors 1 and 2 at (-100, -160) and
// (100, -160) px - a 2 m gap 1.6 m above the ball, within the throw's reach.
const GAP_HALF = 1.0;
const POST_Y = -1.6;
function posts(): LevelBodyData[] {
  return [post(-110, POST_Y * 100, 1, 1), post(110, POST_Y * 100, 2, -1)];
}

function scene(bodies: LevelBodyData[], chains: ChainData[], ballX = 0): RawLevelData {
  return { player: { x: ballX * 100, y: 0, radius: 8 }, bodies, chains } as RawLevelData;
}

// ---------------------------------------------------------------------------
// The rig: the ball thrown straight up at the chain through the real deploy
// wiring, the aim then held on the ring so the chain leaves the loop radially
// and nothing winds (the rail suite's rig, for a ring).
// ---------------------------------------------------------------------------
class Rig {
  readonly level: BallLevel;
  private prev: FrameInput = emptyFrameInput();
  readonly violations: Violation[] = [];
  // The frame the cuff threaded on, and where.
  attachedAt = -1;
  strike: Vec2 | null = null;
  frame = 0;
  // Where the throw is aimed, metres, world: straight up from the ball unless
  // a case says otherwise.
  throwAt: Vec2 | null = null;

  constructor(raw: RawLevelData) {
    this.level = new BallLevel(raw);
  }

  get ring(): RopeChainRing | null {
    const end = this.level.ball.chain?.end;
    return end instanceof RopeChainRing ? end : null;
  }

  // Where the ring stands, metres, world.
  get at(): Vec2 | null {
    return this.ring?.contact.globalPosition ?? null;
  }

  get ball(): Vec2 {
    return this.level.ball.globalPosition;
  }

  step(fire: boolean): void {
    const aim = this.at ?? this.throwAt ?? this.ball.add(new Vec2(0, -1.2));
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(fire, this.prev.fire),
      mouseWorldPosition: aim,
    };
    this.prev = input;
    this.level.physicsProcess(input, DT);
    this.frame++;
    this.violations.push(...checkBallInvariants(this.level));
    if (this.attachedAt < 0 && this.ring) {
      this.attachedAt = this.frame;
      this.strike = this.at;
    }
  }

  run(frames: number, fire = true, each?: () => void): void {
    for (let f = 0; f < frames; f++) {
      this.step(fire);
      each?.();
    }
  }

  // The rigid bodies of the scene, in build order.
  rigid(): RigidBody2D[] {
    return this.level.world.bodies.filter(
      (b): b is RigidBody2D => b instanceof RigidBody2D && b !== this.level.ball && b.name !== "Player",
    );
  }
}

// A swing's centre over a window: the mean position. Nothing damps a ball
// hung from a ring - a ball on a rail swings until the player does something,
// and so does this one - so the equilibrium the closed forms speak of is the
// centre the swing turns about, not a pose it comes to rest in. The mean over
// many periods is that centre for a swing of several modes at once (a ring
// sliding on a chain strung between two swinging weights), where the midpoint
// of the extremes, the first measure, read a symmetric hang 2 cm lopsided.
class Extent {
  private sum = Vec2.ZERO;
  private n = 0;
  add(p: Vec2): void {
    this.sum = this.sum.add(p);
    this.n++;
  }
  get centre(): Vec2 {
    return this.n > 0 ? this.sum.div(this.n) : Vec2.ZERO;
  }
}

interface Hung {
  // The worst ball speed shortly after the catch, and over the last second:
  // a hold that adds energy swings faster late than early.
  early: number;
  late: number;
  // The centres the ball, the ring and the scene's rigid bodies swung about
  // over the watch.
  ball: Vec2;
  ring: Vec2 | null;
  ends: Vec2[];
}

// Throw, hang for `frames`, and watch the last `watch` of them: ten seconds,
// four periods of the slowest swing here, after twenty for the hung weights to
// take up the catch.
function hang(rig: Rig, frames = 1800, watch = 600): Hung {
  let early = 0;
  let late = 0;
  const ball = new Extent();
  const ring = new Extent();
  const bodies = rig.rigid();
  const ends = bodies.map(() => new Extent());
  let ringSeen = false;
  for (let f = 0; f < frames; f++) {
    rig.step(true);
    const v = rig.level.ball.linearVelocity.length();
    if (rig.attachedAt > 0 && rig.frame - rig.attachedAt >= 60 && rig.frame - rig.attachedAt < 180) early = Math.max(early, v);
    if (f >= frames - 60) late = Math.max(late, v);
    if (f >= frames - watch) {
      ball.add(rig.ball);
      const at = rig.at;
      if (at) {
        ring.add(at);
        ringSeen = true;
      }
      bodies.forEach((b, i) => ends[i]!.add(b.globalPosition));
    }
  }
  return { early, late, ball: ball.centre, ring: ringSeen ? ring.centre : null, ends: ends.map((e) => e.centre) };
}

// No energy gained: the late swing is no faster than the early one.
function noGain(c: ReturnType<typeof claims>, hung: Hung): void {
  c.check(
    `no energy gained: worst ball speed ${hung.early.toFixed(3)} m/s a second after the catch, ${hung.late.toFixed(3)} m/s at the end`,
    hung.late <= hung.early + 0.02,
  );
}

// The ball's chain at equilibrium hangs plumb under the ring, so the pull on
// the ring is straight down.
function plumb(c: ReturnType<typeof claims>, hung: Hung): void {
  const off = hung.ring ? Math.abs(hung.ball.x - hung.ring.x) : Infinity;
  c.check(`the ball swings about the plumb under the ring (${mm(off)} off)`, off < AT_TOLERANCE);
}

// The lower intersection of the circles of radius `ra` about `a` and `rb`
// about `b` (y down), or null where they do not meet.
function lowerMeet(a: Vec2, ra: number, b: Vec2, rb: number): Vec2 | null {
  const d = a.distanceTo(b);
  if (d > ra + rb || d < Math.abs(ra - rb)) return null;
  const along = (ra * ra - rb * rb + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(ra * ra - along * along, 0));
  const u = b.sub(a).div(d);
  const mid = a.add(u.mul(along));
  const n = new Vec2(-u.y, u.x);
  const p1 = mid.add(n.mul(h));
  const p2 = mid.sub(n.mul(h));
  return p1.y > p2.y ? p1 : p2;
}

const AT_TOLERANCE = 0.01; // m, the ring against its closed form

const A = new Vec2(-GAP_HALF, POST_Y);
const B = new Vec2(GAP_HALF, POST_Y);
// 40 cm of slack over the 2 m gap.
const LENGTH = 2.4;

// ---------------------------------------------------------------------------
// ring-off / ring-default - a chain naming `ring: "none"` is passed through,
// as every chain was before rings; a chain naming no ring takes a SLIDING one
// (`ChainData.ring`): the hook catches a chain unless it is told not to.
// ---------------------------------------------------------------------------
function caseOff(): ChainRingResult {
  const c = claims();
  const off = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "none" }]));
  off.run(40);
  c.check("the cuff never threads onto a chain with `ring: \"none\"`", off.attachedAt < 0);
  const plain = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100 }]));
  plain.run(40);
  c.check(`...and threads onto one naming no ring (frame ${plain.attachedAt}), as a sliding ring`, plain.attachedAt > 0 && plain.ring?.mode === "slide");
  return { name: "ring-off - `ring: \"none\"` is passed through; no ring is a sliding one", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-fixed - a fixed ring stays where it struck, and hangs where the two
// runs it splits the chain into meet.
// ---------------------------------------------------------------------------
function caseFixed(): ChainRingResult {
  const c = claims();
  const x = 0.4;
  const rig = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "fixed" }], x));
  const hung = hang(rig);
  c.check(`the cuff threads onto the chain (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  const at = hung.ring;
  if (at) {
    // Thrown straight up from `x`, so struck at `x` on the straight chain;
    // where along the CHAIN is the same fraction of it as of the path
    // (`ChainRingHold.thread`).
    const s = ((x + GAP_HALF) / (2 * GAP_HALF)) * LENGTH;
    const want = lowerMeet(A, s, B, LENGTH - s)!;
    c.check(
      `struck ${cm(s)} along the chain from post A; the ring hangs at (${at.x.toFixed(3)}, ${at.y.toFixed(3)}) against the runs' meet (${want.x.toFixed(3)}, ${want.y.toFixed(3)}), ${mm(at.distanceTo(want))} off (want < ${mm(AT_TOLERANCE)})`,
      at.distanceTo(want) < AT_TOLERANCE,
    );
    plumb(c, hung);
    noGain(c, hung);
  }
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return { name: "ring-fixed - a fixed ring hangs where the chain's two runs meet", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-slide - a frictionless sliding ring struck off-centre runs to the
// bottom of the ellipse: the middle, `sqrt((L/2)^2 - a^2)` under the posts.
// ---------------------------------------------------------------------------
function caseSlide(): ChainRingResult {
  const c = claims();
  const rig = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "slide", ringFriction: 0 }], 0.4));
  const hung = hang(rig);
  c.check(`the cuff threads onto the chain (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  const at = hung.ring;
  if (at) {
    const want = new Vec2(0, POST_Y + Math.sqrt((LENGTH / 2) * (LENGTH / 2) - GAP_HALF * GAP_HALF));
    c.check(
      `struck at x 0.4; the ring swings about (${at.x.toFixed(3)}, ${at.y.toFixed(3)}) against the ellipse's bottom (${want.x.toFixed(3)}, ${want.y.toFixed(3)}), ${mm(at.distanceTo(want))} off`,
      at.distanceTo(want) < AT_TOLERANCE,
    );
    plumb(c, hung);
    noGain(c, hung);
  }
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return { name: "ring-slide - a frictionless ring runs to the bottom of the chain's ellipse", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-slide-cone - a sliding ring with friction stops where the pull is
// inside its cone: short of the middle, with the chain's pull on the ring no
// further off the ring's normal than `atan(mu)`.
// ---------------------------------------------------------------------------
function caseSlideCone(): ChainRingResult {
  const c = claims();
  // Low enough that where a FIXED ring struck at 0.4 hangs (the pull 16.5
  // degrees off its normal) is outside the cone, so the ring has to slide.
  const mu = 0.15;
  const rig = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "slide", ringFriction: mu }], 0.4));
  const hung = hang(rig);
  c.check(`the cuff threads onto the chain (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  const at = hung.ring;
  if (at) {
    // The ring's normal is the bisector of the two runs; the pull is the
    // ball's chain, from the ring to the centre the ball swings about.
    const ua = A.sub(at).normalized();
    const ub = B.sub(at).normalized();
    const normal = ua.add(ub).normalized();
    const pull = hung.ball.sub(at).normalized();
    const off = dmath.acos(Math.min(1, Math.abs(pull.dot(normal))));
    const cone = dmath.atan(mu);
    c.check(
      `the pull stands ${((off * 180) / Math.PI).toFixed(1)} deg off the ring's normal, inside the cone's ${((cone * 180) / Math.PI).toFixed(1)}`,
      off <= cone + 0.01,
    );
    c.check(`...short of the middle (x ${at.x.toFixed(3)}), so the friction held it`, at.x > 0.05);
    const s = ((0.4 + GAP_HALF) / (2 * GAP_HALF)) * LENGTH;
    const fixed = lowerMeet(A, s, B, LENGTH - s)!;
    c.check(`...but it slid: ${cm(fixed.x - at.x)} toward the middle from where a fixed ring hangs`, fixed.x - at.x > 0.01);
    noGain(c, hung);
  }
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return { name: "ring-slide-cone - a ring with friction stops inside its cone", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-slide-stop - a frictionless ring on a TAUT sloping chain has nowhere to
// hang but its lower end: it runs down the chain and stops a cuff's reach
// short of the anchor (the anchors are closed ends), held there as a fixed
// ring, and the chain is no longer for it.
// ---------------------------------------------------------------------------
function caseSlideStop(): ChainRingResult {
  const c = claims();
  // Post A at (-1, -1.8), post B at (1, -1.4): B is the lower, 40 cm down a
  // 2 m run. No length: taut as authored.
  const rig = new Rig(
    scene([post(-110, -180, 1, 1), post(110, -140, 2, -1)], [{ a: 1, b: 2, ring: "slide", ringFriction: 0 }], 0),
  );
  const chain = rig.level.sceneChains[0];
  const length = chain?.rope.maxRopeLength ?? NaN;
  const hung = hang(rig);
  c.check(`the cuff threads onto the chain (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  const at = hung.ring;
  if (at && chain) {
    const b = chain.rope.end.contact.globalPosition;
    const fromB = at.distanceTo(b);
    c.check(
      `the ring runs down to the lower anchor and stops short of it: ${cm(fromB)} from it (want the cuff's reach, ${cm(MANACLE_REACH)}, to 1 cm)`,
      Math.abs(fromB - MANACLE_REACH) < 0.01,
    );
    const a = chain.rope.start.contact.globalPosition;
    const run = a.distanceTo(at) + fromB;
    c.check(`...on the chain: the two runs ${mm(run - length)} over its length (want < 5 mm)`, run - length < 0.005);
    noGain(c, hung);
  }
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return { name: "ring-slide-stop - a sliding ring runs to the low end of a taut chain and stops a reach short", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-slide-stretched - a sliding ring's split shares the chain's stretch. The
// tension is one either side of a sliding ring, so a chain stretched under the
// ball is stretched along both runs by their lengths, and the short run beyond
// the ring is held to its own share - never to the length it measures less
// the whole chain's stretch. Charged all of it, the short run read as at the
// ring's stop while it measured longer, and was held there to a length it
// could not come to (`session-204f`: 53.5 mm held, 66 mm measured round a
// corner of the body it is bolted to), and the pull that could not be met
// dragged the ring on: run A 58 mm over by f64.
// ---------------------------------------------------------------------------
function caseSlideStretched(): ChainRingResult {
  const c = claims();
  // A 36 kg lantern hung 1.5 m under a ceiling bolt by the chain the ball
  // threads onto: the ring slides down the chain onto the lantern and stops a
  // reach short of its bolt, and the chain to a hung body is stretched under
  // the two weights by its soft rows.
  const rig = new Rig(
    scene([ceiling(40, -260, 1), lantern(40, -85, 2, 3, 1)], [{ a: 1, b: 2, ring: "slide", ringFriction: 0 }], 0),
  );
  rig.throwAt = new Vec2(0.4, -1.8);
  const chain = rig.level.sceneChains[0];
  let frames = 0;
  let stopped = 0;
  let worst = 0;
  let worstStretch = 0;
  rig.run(900, true, () => {
    const hold = chain?.heldBy;
    if (!(hold instanceof ChainRingHold)) return;
    frames++;
    if (hold.atStop) stopped++;
    const lenA = hold.runA.rowTerms().length;
    const lenB = hold.runB.rowTerms().length;
    const stretch = lenA + lenB - hold.length;
    worstStretch = Math.max(worstStretch, stretch);
    // The short run, against the length it is held to and its share of the
    // stretch (none of a chain with slack).
    const [len, max] = lenA < lenB ? [lenA, hold.runA.maxRopeLength] : [lenB, hold.runB.maxRopeLength];
    worst = Math.max(worst, len - max - Math.max(stretch, 0) * (len / (lenA + lenB)));
  });
  c.check(`the cuff threads onto the chain (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  c.check(`the chain is stretched under the two weights: at worst ${mm(worstStretch)} over (want > 2 mm, or this case tests nothing)`, worstStretch > 0.002);
  c.check(`the ring runs down to its stop (${stopped} of ${frames} frames held there)`, stopped > 0);
  c.check(
    `the run beyond the ring is held to what it measures less its share of the stretch: at worst ${mm(worst)} short (want < 1 mm)`,
    worst < 0.001,
  );
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return {
    name: "ring-slide-stretched - a sliding ring's split shares the chain's stretch between its runs",
    passed: c.passed(),
    details: c.details,
  };
}

// ---------------------------------------------------------------------------
// ring-pulls-ends - Tris's example: a chain strung level between two hung
// weights, the ball hung from its middle. The ball's weight goes into the
// chain at the ring and draws the two weights toward each other.
// ---------------------------------------------------------------------------
// A lantern, 20 x 30 px, centred at (`x`, `y`) px, hung by anchor `top` and
// strung sideways by anchor `side` on its face `face`.
function lantern(x: number, y: number, top: number, side: number, face: number): LevelBodyData {
  return {
    kind: "rigid",
    x,
    y,
    rot: 0,
    objects: [
      { type: "collision", shape: { kind: "rect", w: 20, h: 30 }, thickness: 30, density: 2000 },
      { type: "anchor", id: top, x: 0, y: -15, rot: 0 },
      { type: "anchor", id: side, x: face * 10, y: 0, rot: 0 },
    ],
  } as LevelBodyData;
}

function ceiling(x: number, y: number, id: number): LevelBodyData {
  return {
    kind: "static",
    x,
    y,
    rot: 0,
    objects: [
      { type: "collision", shape: { kind: "rect", w: 40, h: 20 } },
      { type: "anchor", id, x: 0, y: 10, rot: 0 },
    ],
  } as LevelBodyData;
}

function pullsEndsScene(ring: "fixed" | "slide"): RawLevelData {
  // Each lantern hangs 1 m under its own ceiling bolt; the strung chain runs
  // level between their inner faces, 2 m apart, with 10 cm of slack.
  return scene(
    [
      ceiling(-110, -270, 1),
      ceiling(110, -270, 2),
      lantern(-110, -145, 3, 4, 1),
      lantern(110, -145, 5, 6, -1),
    ],
    [
      { a: 1, b: 3, length: 100 },
      { a: 2, b: 5, length: 100 },
      { a: 4, b: 6, length: 210, ring, ...(ring === "slide" ? { ringFriction: 0 } : {}) },
    ],
    // A fixed ring is struck in the middle; a sliding one off it, and has to
    // run to the middle to draw the two together evenly.
    ring === "slide" ? 0.3 : 0,
  );
}

function casePullsEnds(ring: "fixed" | "slide"): ChainRingResult {
  const c = claims();
  const rig = new Rig(pullsEndsScene(ring));
  const ends = rig.rigid();
  const before = ends.map((b) => b.globalPosition);
  const hung = hang(rig);
  c.check(`two hung weights (${ends.length})`, ends.length === 2);
  c.check(`the cuff threads onto the strung chain (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  if (ends.length === 2) {
    const gap0 = before[0]!.distanceTo(before[1]!);
    const gap = hung.ends[0]!.distanceTo(hung.ends[1]!);
    c.check(
      `the weights are drawn together: ${cm(gap0)} apart before, ${cm(gap)} about where they swing hung from (want at least 5 cm closer)`,
      gap0 - gap >= 0.05,
    );
    const left = hung.ends[0]!.x - before[0]!.x;
    const right = hung.ends[1]!.x - before[1]!.x;
    c.check(
      `...symmetrically: left drawn ${cm(left)}, right ${cm(right)} (want within 1 cm of mirror)`,
      Math.abs(left + right) < 0.01,
    );
    const at = hung.ring;
    if (at) {
      c.check(
        `the ring is pulled down below the weights (ring y ${at.y.toFixed(3)}, weights ${hung.ends[0]!.y.toFixed(3)})`,
        at.y > hung.ends[0]!.y + 0.1,
      );
    }
  }
  noGain(c, hung);
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return {
    name: `ring-pulls-ends-${ring} - the ball hung from a strung chain draws its two ends together`,
    passed: c.passed(),
    details: c.details,
  };
}

// ---------------------------------------------------------------------------
// ring-heavy - body #113 of `ball.json` (the editor's "Body #260" until
// 2026-12-03): a heavy platform hung from the ceiling by a chain the ball
// threads onto above it. The platform and the ball both hang below the ring,
// so the chain's two runs and the ball's chain are near one line - the corner
// a single combined row cannot hold, where two constraints are active at once
// - and the platform outweighs the ball four to one.
// ---------------------------------------------------------------------------
function heavyScene(): RawLevelData {
  return scene(
    [
      // The bolt 2.5 m above the ball, 30 cm to its right.
      ceiling(30, -260, 1),
      {
        kind: "rigid",
        x: 30,
        y: 160,
        rot: 0,
        objects: [
          // 0.8 x 0.2 x 0.5 m of stone: 200 kg, hung 1.5 m below the ball.
          { type: "collision", shape: { kind: "rect", w: 80, h: 20 }, thickness: 50, density: 2500 },
          { type: "anchor", id: 2, x: 0, y: -10, rot: 0 },
        ],
      } as LevelBodyData,
    ],
    // 4 m of chain, taut as authored, drawn as rope.
    [{ a: 1, b: 2, ring: "fixed", look: "rope" }],
    -0.3,
  );
}

// The heavy rig, thrown up and across at the chain from beside it.
function heavyRig(): Rig {
  const rig = new Rig(heavyScene());
  rig.throwAt = new Vec2(0.3, -1.2);
  return rig;
}

function caseHeavy(): ChainRingResult {
  const c = claims();
  const rig = heavyRig();
  const chain = rig.level.sceneChains[0];
  const length = chain?.rope.maxRopeLength ?? NaN;
  let worstHang = 0;
  let worstRun = 0;
  let early = 0;
  let late = 0;
  const frames = 660;
  for (let f = 0; f < frames; f++) {
    rig.step(true);
    if (chain) {
      const hung = chain.rope.start.contact.globalPosition.distanceTo(chain.rope.end.contact.globalPosition);
      worstHang = Math.max(worstHang, hung - length);
    }
    const at = rig.at;
    if (at && chain) {
      const run = chain.rope.start.contact.globalPosition.distanceTo(at) + at.distanceTo(chain.rope.end.contact.globalPosition);
      worstRun = Math.max(worstRun, run - length);
    }
    const v = rig.level.ball.linearVelocity.length();
    if (rig.attachedAt > 0 && rig.frame - rig.attachedAt >= 60 && rig.frame - rig.attachedAt < 180) early = Math.max(early, v);
    if (f >= frames - 60) late = Math.max(late, v);
  }
  c.check(`the cuff threads onto the chain above the platform (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  c.check(
    `the chain carries the platform through the ring: at worst ${mm(worstRun)} over its ${length.toFixed(2)} m (want < 5 mm)`,
    worstRun < 0.005,
  );
  // The ball pulls the ring aside and the platform's run tilts, so the
  // platform RISES as it should; what it may not do is hang further from the
  // bolt than the chain reaches.
  c.check(
    `the platform never hangs further from the bolt than the chain: at worst ${mm(worstHang)} beyond its ${length.toFixed(2)} m (want < 5 mm)`,
    worstHang < 0.005,
  );
  noGain(c, { early, late, ball: Vec2.ZERO, ring: null, ends: [] });
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return {
    name: "ring-heavy - a 200 kg platform hung by the chain the ball threads onto above it",
    passed: c.passed(),
    details: c.details,
  };
}

// ---------------------------------------------------------------------------
// ring-release - letting go mends the chain: the two runs are one chain
// again, of the length it had, and the platform it carries is not twanged.
// ---------------------------------------------------------------------------
function caseRelease(): ChainRingResult {
  const c = claims();
  const rig = heavyRig();
  const platform = rig.rigid()[0];
  const chain = rig.level.sceneChains[0];
  const length = chain?.rope.maxRopeLength ?? NaN;
  let prev = platform?.linearVelocity ?? Vec2.ZERO;
  // The platform swings as a pendulum on 4 m of chain; frame to frame its
  // velocity changes by its own swing's acceleration. A twang is a jump.
  let swing = 0;
  rig.run(240, true, () => {
    const v = platform?.linearVelocity ?? Vec2.ZERO;
    if (rig.frame > 200) swing = Math.max(swing, v.distanceTo(prev));
    prev = v;
  });
  const held = rig.attachedAt > 0 && rig.ring !== null;
  c.check(`threaded on before the release (frame ${rig.attachedAt})`, held);
  // Ten frames: the ball, let go, falls onto the platform 1.4 m below it
  // after about thirty, and that blow is not the release's.
  let jump = 0;
  rig.run(10, false, () => {
    const v = platform?.linearVelocity ?? Vec2.ZERO;
    jump = Math.max(jump, v.distanceTo(prev));
    prev = v;
  });
  c.check("the ring is gone with the release", rig.ring === null);
  if (chain) {
    c.check(
      `the chain is whole again: length ${chain.rope.maxRopeLength.toFixed(4)} m against ${length.toFixed(4)}, ${chain.rope.path().length} nodes`,
      Math.abs(chain.rope.maxRopeLength - length) < 1e-9 && chain.rope.path().length === 2,
    );
  }
  c.check(
    `the platform is not twanged: its velocity changes at most ${(jump * 1000).toFixed(1)} mm/s in a frame after the release, against ${(swing * 1000).toFixed(1)} mm/s of its own swing before (want < swing + 20)`,
    jump < swing + 0.02,
  );
  c.check(`no invariant broken (${rig.violations.length})`, rig.violations.length === 0);
  return { name: "ring-release - letting go mends the chain without a twang", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-drape-even - the chain is drawn along its drape (`SceneChainDrape`),
// and the ring holds it at its own place along it: as far along the drawn
// chain as the chain it splits off (`ChainRingHold.split`), with the chain
// either side of it laid evenly, every span the ring does not split a share of
// the length. A ring pinned to its nearest node stood up to half a span off
// its place along the chain and spaced one side's nodes wider than the
// other's, drawing the rope stretched on that side as the cuff threaded on
// (`session-207f`, spans 40% uneven). Since the drape bends at the ring - the
// ring is a vertex of the drawn chain - the two spans it splits are the
// share's two parts.
// ---------------------------------------------------------------------------
function caseDrapeEven(): ChainRingResult {
  const c = claims();
  const rig = heavyRig();
  let worstAt = 0;
  let worstSpan = 0;
  let frame = -1;
  rig.run(360, true, () => {
    const ring = rig.level.chainRing;
    if (!ring || rig.frame - rig.attachedAt < 2) return;
    const p = ring.chain.renderPath(1);
    const share = ring.chain.rope.maxRopeLength / (p.length - 2);
    // The vertex the ring is, and the arc to it.
    let k = 0;
    for (let i = 1; i < p.length; i++) if (p[i]!.distanceTo(ring.at) < p[k]!.distanceTo(ring.at)) k = i;
    let arc = 0;
    for (let i = 0; i < k; i++) arc += p[i]!.distanceTo(p[i + 1]!);
    const off = Math.abs(arc - ring.split) + p[k]!.distanceTo(ring.at);
    if (off > worstAt) {
      worstAt = off;
      frame = rig.frame;
    }
    for (let i = 0; i + 1 < p.length; i++) {
      if (i === k - 1 || i === k) continue;
      worstSpan = Math.max(worstSpan, Math.abs(p[i]!.distanceTo(p[i + 1]!) / share - 1));
    }
    worstSpan = Math.max(worstSpan, Math.abs((p[k - 1]!.distanceTo(p[k]!) + p[k]!.distanceTo(p[k + 1]!)) / share - 1));
  });
  c.check(`the cuff threads onto the chain (frame ${rig.attachedAt})`, rig.attachedAt > 0);
  c.check(
    `the ring is drawn at its place along the chain: at worst ${(worstAt * 1000).toFixed(3)} mm off (f${frame}; want < 1 mm)`,
    frame > 0 && worstAt < 0.001,
  );
  c.check(
    `...and the chain either side of it is laid evenly: every span within ${(worstSpan * 100).toFixed(3)}% of its share (want < 1%)`,
    worstSpan < 0.01,
  );
  return { name: "ring-drape-even - the ring is drawn at its place along an evenly laid chain", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-drape-length - the drawn chain is as long as the chain. A scene chain
// never grows or shrinks, so neither may its drawing (Tris, 2026-12-03): the
// drape is a rope of the chain's length hung from the pins the sim holds it
// by, and until its links were held by an exact projection
// (`SceneChainDrape.project`) relaxation passes carried too little of a long
// rope's weight to its pins - threaded onto, a 4.4 m chain was drawn up to
// 4.86 m and hung 3.8% long at rest (`session-99f` f42-60). Red there: a
// chain hanging with 40 cm of slack was drawn 4.1% long and threaded onto
// 10.0%. What it may still show is the sim's own stretch, a fraction of a
// millimetre on a run pulled taut.
// ---------------------------------------------------------------------------
function caseDrapeLength(): ChainRingResult {
  const c = claims();
  // How far off its length the chain is drawn, metres, either way.
  const off = (rig: Rig): number => {
    const chain = rig.level.sceneChains[0]!;
    const p = chain.renderPath(1);
    let drawn = 0;
    for (let i = 0; i + 1 < p.length; i++) drawn += p[i]!.distanceTo(p[i + 1]!);
    return Math.abs(drawn - chain.rope.maxRopeLength);
  };
  // Hanging with its slack, nothing touching it: the drape is all there is.
  const hanging = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "none" }]));
  let hungWorst = 0;
  hanging.run(600, false, () => {
    hungWorst = Math.max(hungWorst, off(hanging));
  });
  const still = hanging.level.sceneChains[0]!.drape.atRest;
  // Threaded onto by the ball swung up past it, slackening the runs.
  const held = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "fixed" }], 0.4));
  let worst = 0;
  let at = -1;
  held.run(360, true, () => {
    if (!held.ring) return;
    const o = off(held);
    if (o > worst) {
      worst = o;
      at = held.frame;
    }
  });
  c.check(
    `a chain hanging with ${cm(LENGTH - 2 * GAP_HALF)} of slack is drawn at its ${LENGTH.toFixed(1)} m: at worst ${mm(hungWorst)} off (want < 2 mm)`,
    hungWorst < 0.002,
  );
  c.check("...and its drape comes to rest", still);
  c.check(`the cuff threads onto the chain (frame ${held.attachedAt})`, held.attachedAt > 0);
  c.check(`threaded onto, it is drawn at worst ${mm(worst)} off its length (f${at}; want < 2 mm)`, worst < 0.002);
  return { name: "ring-drape-length - the drawn chain is as long as the chain", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-rope-lay-still - a rope-look chain's lay stays where it is on the
// chain. The rope is drawn through its cord's points and lays its twist a
// share per point (`vineTube.ts`, `vines.ts`), so every point must stand at
// its own place along the chain from frame to frame. Shared among the drawn
// path's spans by rounding (`resampleChainPath` until 2026-12-03), points
// hopped between spans as their lengths traded: on `session-99f` the lay
// jumped up to 60 cm along the rope in a frame and was laid up to 4x tighter
// in one span than the next ("constantly shifting up and down and
// stretching", Tris). A point the ring or a wrap point takes is the one
// exception, moved by half a step at most.
// ---------------------------------------------------------------------------
function caseRopeLay(): ChainRingResult {
  const c = claims();
  const out: Vec2[] = [];
  // How far any lay point not on a pin stands from its place along the chain,
  // and the most any moved along it in a frame.
  const watch = (rig: Rig, worst: { off: number; hop: number; frame: number }, last: { arcs: number[] }): void => {
    const chain = rig.level.sceneChains[0]!;
    chain.ropeCord()!.path(1, out);
    const drawn = chain.renderPath(1);
    const pins = chain.drape.ready ? chain.drape.pinVertices().map((v) => drawn[v]!) : [];
    const arcs = [0];
    for (let i = 1; i < out.length; i++) arcs.push(arcs[i - 1]! + out[i]!.distanceTo(out[i - 1]!));
    const length = chain.rope.maxRopeLength;
    for (let k = 0; k < out.length; k++) {
      if (pins.some((p) => p.distanceTo(out[k]!) < 1e-9)) continue;
      const off = Math.abs(arcs[k]! - (k / (out.length - 1)) * length);
      if (off > worst.off) {
        worst.off = off;
        worst.frame = rig.frame;
      }
      if (last.arcs.length === arcs.length) worst.hop = Math.max(worst.hop, Math.abs(arcs[k]! - last.arcs[k]!));
    }
    last.arcs = arcs;
  };
  const hanging = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "none", look: "rope" }]));
  const hung = { off: 0, hop: 0, frame: -1 };
  hanging.run(300, false, () => watch(hanging, hung, { arcs: [] }));
  const held = new Rig(scene(posts(), [{ a: 1, b: 2, length: LENGTH * 100, ring: "fixed", look: "rope" }], 0.4));
  const holding = { off: 0, hop: 0, frame: -1 };
  const last = { arcs: [] as number[] };
  held.run(360, true, () => {
    if (held.ring && held.frame - held.attachedAt >= 1) watch(held, holding, last);
  });
  c.check(
    `hanging, every lay point stands at its place along the chain: at worst ${mm(hung.off)} off (f${hung.frame}; want < 2 mm)`,
    hung.frame > 0 && hung.off < 0.002,
  );
  c.check(`the cuff threads onto the chain (frame ${held.attachedAt})`, held.attachedAt > 0);
  c.check(
    `threaded onto, every lay point off the ring stands at its place: at worst ${mm(holding.off)} off (f${holding.frame}; want < 2 mm)`,
    holding.frame > 0 && holding.off < 0.002,
  );
  c.check(`...and none moves along the chain more than ${mm(holding.hop)} in a frame (want < 2 mm)`, holding.hop < 0.002);
  return { name: "ring-rope-lay-still - a rope-look chain's lay stays where it is on the chain", passed: c.passed(), details: c.details };
}

// ---------------------------------------------------------------------------
// ring-links-one-stretch -an authored chain is drawn as ONE stretch of its own
// links, anchor to anchor, through the ring and after it lets go: as many
// links as its length holds, whatever its drape does (`sceneChainLinks`).
// Counted from the drawn polyline, a link popped in and out at the far end as
// the drape's length breathed, and the last of the chain was drawn bare.
// ---------------------------------------------------------------------------
function caseLinksOneStretch(): ChainRingResult {
  const c = claims();
  const rig = heavyRig();
  const chain = rig.level.sceneChains[0]!;
  const counts = new Set<number>();
  let worstGap = 0;
  let worstPitch = 0;
  const watch = (): void => {
    const path = chain.renderPath(1);
    let total = 0;
    for (let i = 0; i + 1 < path.length; i++) total += path[i]!.distanceTo(path[i + 1]!);
    const { pitch, count } = sceneChainLinks(path, chain.rope.maxRopeLength);
    counts.add(count);
    worstGap = Math.max(worstGap, Math.abs(total - pitch * count));
    worstPitch = Math.max(worstPitch, Math.abs(pitch / CHAIN_LINK_LEN - 1));
  };
  rig.run(240, true, watch);
  rig.run(60, false, watch);
  c.check(`the cuff threaded on and let go (frame ${rig.attachedAt})`, rig.attachedAt > 0 && rig.ring === null);
  c.check(`one count of links throughout, held and let go (${[...counts].join(", ")})`, counts.size === 1);
  c.check(`...covering the drawn chain end to end (at worst ${(worstGap * 1e6).toFixed(3)} µm short)`, worstGap < 1e-9);
  c.check(
    `...each laid within 3% of a link's own length (at worst ${(worstPitch * 100).toFixed(2)}%)`,
    worstPitch < 0.03,
  );
  return { name: "ring-links-one-stretch - an authored chain is drawn as one stretch of its own links", passed: c.passed(), details: c.details };
}

export function runChainRingCases(): ChainRingResult[] {
  return [
    caseOff(),
    caseFixed(),
    caseSlide(),
    caseSlideCone(),
    caseSlideStop(),
    caseSlideStretched(),
    casePullsEnds("fixed"),
    casePullsEnds("slide"),
    caseHeavy(),
    caseRelease(),
    caseDrapeEven(),
    caseDrapeLength(),
    caseRopeLay(),
    caseLinksOneStretch(),
  ];
}
