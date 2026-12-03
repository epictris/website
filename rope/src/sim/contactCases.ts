// Rigid-body contact cases: hand-built scenes with the answer written down, run
// by `cli contacts`.
//
// These are the scenarios every resting-contact and pair-solver fix has been
// validated against. They used to live in a scratch directory and be re-derived
// by hand each time, which means the baseline was recorded in a chat log rather
// than in the repo. They are pure physics - a `World`, some geometry and a fixed
// number of steps - so they need no level, no input trace and no bundle, and a
// regression shows up here as a number rather than as a rope in a wall four
// hundred frames into a recording.
//
// Every assertion is a BOUND, never an exact number. The sim is deterministic,
// so exact values would pass trivially and then fail on any change that is
// physically fine; what these cases are for is "does a box hold a 20 degree ramp
// and slide off a 40 degree one", which is a statement about bounds.

import { Vec2 } from "../engine/vec2";
import { wrapAngle } from "../engine/mathf";
import {
  CharacterBody2D,
  ForceArea,
  LAYER_HOOK,
  LAYER_PLAYER,
  LAYER_ROPE,
  LAYER_SCENERY,
  MASK_ALL,
  MASK_SOLID,
  WaterArea,
  PhysicsBody2D,
  RigidBody2D,
  StaticBody2D,
  type CollisionObject2D,
  type CollisionShape2D,
} from "../engine/body";
import { circleOverlap } from "../engine/collision";
import { Mathf } from "../engine/mathf";
import { PIXELS_PER_METER, PX } from "../engine/units";
import { shapeContacts } from "../engine/manifold";
import { circleShape, polyCentroid, polyShape, polyShapeCentred, rectShape, type Shape, type ShapeTransform } from "../engine/shapes";
import { CONTACT_SLOP, ContactAudit, GRAVITY, World } from "../engine/world";
import { LAUNCH_FACE_MASS } from "../engine/bounce";
import { TieTuning } from "../engine/ties";
import { MANACLE_HINGE, MANACLE_MOUTH, MANACLE_REACH, MANACLE_THICKNESS } from "../lib/manacle";
import { MATERIALS, ShapeGeometry } from "../lib/shapeGeometry";
import { BallPlayer, snapshotSurfaceVelocities } from "../classes/ballPlayer";
import { BallHook } from "../classes/ballHook";
import { buildLevelBodies, RIGID_KINETIC_FRICTION, RIGID_STATIC_FRICTION } from "../level/buildBodies";
import {
  isCollisionObject,
  scaleLevelData,
  type LegacyBodyData,
  type LevelBodyData,
  type RawLevelData,
  type ShapeData,
} from "../level/levelFormat";
import { CHAIN_TOLERANCE, SceneChain, buildSceneChains, syncSceneChains, type BallChainRow } from "../level/chains";
// The editor's own round trip, for the spawn flag it would otherwise delete
// (see `caseSpawnHang`).
import { modelFromDisk, modelToFlatDisk, shapeMass } from "../editor/model";
import { Rope } from "../classes/rope";
import { RopeAttachment, RopeContact, RopeWrap } from "../lib/ropeContact";
import { RopeGeneration } from "../lib/ropeGeneration";
import { cullDetachedNodes, MIN_WRAP_DEFLECTION } from "../lib/nodeDetachment";
import { shapeCrossesSpan } from "../lib/spanSweep";
import { Intersections } from "../lib/intersections";
import { Segment } from "../lib/segment";
import { IntersectionStatus, WrapDirection } from "../lib/types";
import { button, emptyFrameInput, type FrameInput } from "../input/frameInput";
import { BallLevel } from "../level/ballLevel";
import { slideSparkDirection, SLIDE_RAMP_STEPS, SparkSystem } from "../render/sparks";
import { checkBallInvariants, TunnelMonitor, type Violation } from "./trace";

const DT = 1 / 60;
const DEG = Math.PI / 180;
// Standing overlap the scenes are allowed to leave. The polygon corpus sits at
// or under this, and `penetration` is what keeps it there when momentum transfer
// starts shoving bodies into each other harder.
const MAX_PENETRATION = 0.005;

export interface ContactResult {
  name: string;
  passed: boolean;
  details: string[];
  // A case that is red ON PURPOSE - a known gap with the diagnosis written down
  // above it, not a regression. The runner counts it as a pass so the exit code
  // can gate a change, and FAILS if it ever passes: a stale marker is a lie
  // about coverage, and the fix that closes the gap has to remove the marker in
  // the same change.
  expectedFail?: true;
}

// A scene under test: a world, the bodies in it, and the deepest standing
// overlap seen at the end of any frame. Penetration is tracked here rather than
// per case because it is an invariant of ALL of them (see `penetration`), and a
// case that asserts a body settles while standing 2 cm inside the floor has not
// shown what it claims to.
class Sim {
  readonly world = new World();
  // Deepest overlap once the scene has stopped landing, and the deepest at any
  // point including the impact frames. Only the first is asserted on: what
  // `penetration` is about is STANDING overlap, and a pile of four boxes dropped
  // onto each other is briefly deep inside itself on the frames it lands, which
  // is the positional sweep having work to do rather than a body left embedded.
  // The transient is reported anyway, because a change that starts slamming
  // bodies 20 cm into each other is worth seeing even when it recovers.
  maxPenetration = 0;
  maxPenetrationFrame = 0;
  peakPenetration = 0;
  private frame = 0;

  // `standingFrom` is the frame this scene is expected to have finished landing
  // by; overlap before it counts as transient.
  constructor(
    readonly label: string,
    private readonly standingFrom = 0,
  ) {}

  addStatic(shape: Shape, pos: Vec2, rot = 0, friction = 1): StaticBody2D {
    const b = new StaticBody2D();
    b.globalPosition = pos;
    b.globalRotation = rot;
    b.setShape(shape);
    b.surfaceFriction = friction;
    this.world.add(b);
    return b;
  }

  // A rigid body carrying the coefficients an authored `rigid` level body gets
  // (see buildBodies.ts). The class defaults are 0 and must stay 0 for recorded
  // replays, so a case built on the raw defaults would be testing a frictionless
  // world no level contains.
  addRigid(shape: Shape, pos: Vec2, rot = 0): RigidBody2D {
    const b = new RigidBody2D();
    b.globalPosition = pos;
    b.globalRotation = rot;
    b.setShape(shape);
    b.mass = ShapeGeometry.computeMass(b.primaryShape());
    b.inertia = ShapeGeometry.computeMomentOfInertia(b.primaryShape(), b.mass);
    b.contactFriction = RIGID_KINETIC_FRICTION;
    b.staticFriction = RIGID_STATIC_FRICTION;
    this.world.add(b);
    return b;
  }

  // As `addRigid`, but for an authored vertex loop: the loop is re-centred on its
  // area centroid and the removed offset is added back to the position, exactly
  // as the level loader does it, so the body's origin is its centre of mass (which
  // every lever arm in the engine assumes) and the geometry still lands where it
  // was written.
  addRigidPoly(verts: Vec2[], pos: Vec2, rot = 0): RigidBody2D {
    const made = polyShapeCentred(verts);
    return this.addRigid(made.shape, pos.add(made.offset.rotated(rot)), rot);
  }

  step(frames: number, onFrame?: (n: number) => void): void {
    for (let i = 0; i < frames; i++) {
      this.world.integrate(DT);
      this.frame++;
      const deepest = deepestOverlap(this.world);
      this.peakPenetration = Math.max(this.peakPenetration, deepest);
      if (this.frame > this.standingFrom && deepest > this.maxPenetration) {
        this.maxPenetration = deepest;
        this.maxPenetrationFrame = this.frame;
      }
      onFrame?.(i + 1);
    }
  }
}

// The deepest overlap anywhere in the scene, measured at the end of a frame -
// after `resolveDynamicCollisions` has run its positional recovery sweep, so this
// is standing penetration and not the mid-step overlap the solve exists to
// remove.
function deepestOverlap(world: World): number {
  let max = 0;
  for (const body of world.bodies) {
    if (!(body instanceof RigidBody2D) || body.removed) continue;
    for (const bs of body.getShapes()) {
      for (const other of world.bodies) {
        if (other === body || other.removed) continue;
        if (!(other instanceof StaticBody2D || other instanceof RigidBody2D)) continue;
        for (const os of other.getShapes()) {
          if (bs.shape.kind === "circle") {
            const ov = circleOverlap(bs.globalPosition, bs.shape.radius, os);
            if (ov) max = Math.max(max, ov.depth);
          } else {
            for (const c of shapeContacts(bs, os)) max = Math.max(max, c.depth);
          }
        }
      }
    }
  }
  return max;
}

// A floor wide enough that nothing in these scenes runs off the end of it.
function floor(sim: Sim): StaticBody2D {
  return sim.addStatic(rectShape(40, 1), Vec2.ZERO);
}

// Peak-to-trough spread of a rotation history, taken through `wrapAngle` so a
// body sitting on ±π reads as still rather than as having spun a full turn.
function rotationSpan(history: number[]): number {
  const base = history[0] ?? 0;
  let lo = 0;
  let hi = 0;
  for (const r of history) {
    const d = wrapAngle(r - base);
    lo = Math.min(lo, d);
    hi = Math.max(hi, d);
  }
  return hi - lo;
}

function ok(name: string, passed: boolean, details: string[]): ContactResult {
  return { name, passed, details };
}

// As `ok`, for a case whose failure is a known gap rather than a regression.
// No case carries this today - `rigid-ramp-hold` was the last one, and the
// relative position pin closed it. It stays because the rule it encodes is what
// makes marking the next gap safe: the runner counts an expected failure as a
// pass and FAILS on one that passes, so a marker cannot outlive the gap it
// documents.
function expectedFail(name: string, passed: boolean, details: string[]): ContactResult {
  return { name, passed, details, expectedFail: true };
}

// ---------------------------------------------------------------------------
// settle: four awkward convex shapes dropped on a floor must come to rest.
//
// Awkward on purpose - a triangle, a five-sided blob, a thin sliver and a
// trapezoid, each dropped at its own angle. A box landing flat on a floor is the
// easy case; what has repeatedly failed is a shape that lands on a corner, has
// to turn onto a face, and must then stop turning.
// ---------------------------------------------------------------------------
function caseSettle(sims: Sim[]): ContactResult {
  const sim = new Sim("settle", 480);
  sims.push(sim);
  floor(sim);
  const bodies = [
    sim.addRigidPoly(
      [new Vec2(-0.5, 0.35), new Vec2(0.55, 0.4), new Vec2(0, -0.45)],
      new Vec2(-6, -2),
      0.3,
    ),
    sim.addRigidPoly(
      [
        new Vec2(-0.4, 0.3),
        new Vec2(-0.5, -0.1),
        new Vec2(0, -0.45),
        new Vec2(0.5, -0.05),
        new Vec2(0.35, 0.35),
      ],
      new Vec2(-2, -2),
      -0.7,
    ),
    sim.addRigid(rectShape(1.4, 0.12), new Vec2(2, -2), 0.5),
    sim.addRigidPoly(
      [new Vec2(-0.6, 0.3), new Vec2(0.6, 0.3), new Vec2(0.35, -0.3), new Vec2(-0.3, -0.3)],
      new Vec2(6, -2),
      1.2,
    ),
  ];

  // 900 frames, measured over the last 120: the residual these bodies leave is a
  // slow limit cycle rather than a decaying transient, so a window taken while
  // they are still coming to rest reads a slice of the settling instead of the
  // amplitude that is actually there for good.
  const history = bodies.map<number[]>(() => []);
  sim.step(900, (n) => {
    if (n > 780) bodies.forEach((b, i) => history[i]!.push(b.globalRotation));
  });

  const details: string[] = [];
  let passed = true;
  bodies.forEach((b, i) => {
    const span = rotationSpan(history[i]!) / DEG;
    const w = Math.abs(b.angularVelocity);
    const good = w < 0.01 && span < 0.2;
    passed &&= good;
    details.push(`${good ? "ok  " : "BAD "} body${i}: |w|=${w.toFixed(4)} span=${span.toFixed(3)}deg`);
  });
  return ok("settle — four awkward polygons come to rest on a floor", passed, details);
}

// ---------------------------------------------------------------------------
// stack: four boxes dropped into a pile must settle ON EACH OTHER.
//
// The rigid-vs-rigid case of `settle`, and the one momentum transfer is most
// likely to destabilise: a pile that currently sits still because nothing drives
// it may start moving once the contacts actually exchange impulses.
//
// The pile has to be asserted as a PILE, not merely as four settled bodies.
// Checking |w| and the rotation span alone passes vacuously if the stack blows
// apart and the pieces come to rest side by side on the floor, which is exactly
// what a cold-started solver does with it: the boxes shot sideways between f60
// and f120 and finished spread across a metre and a half of floor, every one of
// them perfectly still and perfectly level.
// ---------------------------------------------------------------------------
function caseStack(sims: Sim[]): ContactResult {
  const sim = new Sim("stack", 480);
  sims.push(sim);
  floor(sim);
  // 0.51 apart against a 0.5 height: 1 cm of drop each, so the pile lands rather
  // than starting in contact.
  const bodies = [-0.76, -1.27, -1.78, -2.29].map((y) =>
    sim.addRigid(rectShape(0.9, 0.5), new Vec2(0, y)),
  );
  // Where each box belongs once the pile has landed: the floor's top face is at
  // -0.5 and the boxes are 0.5 tall, so they stack at -0.75, -1.25, -1.75, -2.25.
  const restY = [-0.75, -1.25, -1.75, -2.25];

  const history = bodies.map<number[]>(() => []);
  sim.step(900, (n) => {
    if (n > 780) bodies.forEach((b, i) => history[i]!.push(b.globalRotation));
  });

  const details: string[] = [];
  let passed = true;
  bodies.forEach((b, i) => {
    const span = rotationSpan(history[i]!) / DEG;
    const w = Math.abs(b.angularVelocity);
    const dx = Math.abs(b.globalPosition.x);
    const dy = Math.abs(b.globalPosition.y - restY[i]!);
    const held = dx < 0.15 && dy < 0.05;
    const good = held && w < 0.01 && span < 0.2;
    passed &&= good;
    details.push(
      `${good ? "ok  " : "BAD "} box${i}: |w|=${w.toFixed(4)} span=${span.toFixed(3)}deg ` +
        `${held ? "held" : "SLID"} off=(${dx.toFixed(2)},${dy.toFixed(2)})m`,
    );
  });
  return ok("stack — a four-box pile settles on itself", passed, details);
}

// A box resting exactly on the surface of a ramp inclined by `deg`. The ramp's
// top face is its local y = -h/2, so the box centre is that point pushed out
// along the face normal by its own half-height.
function rampScene(sims: Sim[], deg: number): { sim: Sim; box: RigidBody2D } {
  const sim = new Sim(`ramp ${deg}deg`, 120);
  sims.push(sim);
  const th = deg * DEG;
  sim.addStatic(rectShape(40, 1), Vec2.ZERO, th);
  const box = sim.addRigid(rectShape(0.8, 0.5), new Vec2(0, -0.75).rotated(th), th);
  return { sim, box };
}

// ---------------------------------------------------------------------------
// ramp-hold: a box on a ramp gentler than its breakaway angle must stay put.
//
// The breakaway angle is atan(mu_s) ~ 35 degrees, so 5, 20 and 30 all hold. What
// this catches is the creep that kinetic friction alone cannot stop: Coulomb
// friction is capped at mu times the frame's normal impulse, which on a resting
// body is one frame of gravity, so it cancels the velocity gravity adds and never
// the step the integrator already took with it. Held only that way, a box on a
// 5 degree ramp walked 21 cm in fifteen seconds and was not slowing.
// ---------------------------------------------------------------------------
function caseRampHold(sims: Sim[]): ContactResult {
  const details: string[] = [];
  let passed = true;
  for (const deg of [5, 20, 30]) {
    const { sim, box } = rampScene(sims, deg);
    const start = box.globalPosition;
    sim.step(900); // 15 s
    const drift = box.globalPosition.distanceTo(start);
    const good = drift < 0.1;
    passed &&= good;
    details.push(`${good ? "ok  " : "BAD "} ${deg}deg: drift=${(drift * 100).toFixed(1)}cm in 15s`);
  }
  return ok("ramp-hold — a box holds 5, 20 and 30 degree ramps", passed, details);
}

// ---------------------------------------------------------------------------
// ramp-break: past the breakaway angle the same box must let go.
//
// The other half of `ramp-hold`, and the reason the grip may not simply be made
// stronger: a grip that holds everything is a weld, and a body welded to the
// ground is immovable by anything that lands on it.
// ---------------------------------------------------------------------------
function caseRampBreak(sims: Sim[]): ContactResult {
  const { sim, box } = rampScene(sims, 40);
  const start = box.globalPosition;
  sim.step(300); // 5 s
  const slide = box.globalPosition.distanceTo(start);
  const good = slide > 0.5;
  return ok("ramp-break — a box slides on a 40 degree ramp", good, [
    `${good ? "ok  " : "BAD "} 40deg: slid=${(slide * 100).toFixed(1)}cm in 5s (want >50cm)`,
  ]);
}

// ---------------------------------------------------------------------------
// topple: a box dropped tilted must land and rock flat.
//
// Both angles are inside the box's own balance point (a 1.0 x 0.6 box tips past
// its corner at about 59 degrees), so both must end lying flat rather than
// stalling part-way over. Stalling is what a pose lock looks like: freezing a
// gripped body's spin holds its orientation by fiat, and gravity gets no say.
// ---------------------------------------------------------------------------
function caseTopple(sims: Sim[]): ContactResult {
  const details: string[] = [];
  let passed = true;
  for (const deg of [20, 40]) {
    const sim = new Sim(`topple ${deg}deg`, 300);
    sims.push(sim);
    floor(sim);
    const box = sim.addRigid(rectShape(1, 0.6), new Vec2(0, -1.5), deg * DEG);
    sim.step(600);
    const rot = Math.abs(wrapAngle(box.globalRotation)) / DEG;
    const good = rot < 1;
    passed &&= good;
    details.push(`${good ? "ok  " : "BAD "} dropped at ${deg}deg: settled at ${rot.toFixed(2)}deg`);
  }
  return ok("topple — a box dropped tilted settles flat", passed, details);
}

// ---------------------------------------------------------------------------
// pivot: a tall slab tipped past balance must actually fall over.
//
// The opposite failure to `topple`. A slab standing at 20 degrees is well past
// its 7 degree balance point and has a whole metre of lever to fall through, so
// it should whip round; energy says the peak is about 3.5 rad/s. Anything that
// damps a gripped body's spin turns this into a slow creep instead.
// ---------------------------------------------------------------------------
function casePivot(sims: Sim[]): ContactResult {
  const sim = new Sim("pivot", 200);
  sims.push(sim);
  floor(sim);
  const slab = sim.addRigid(rectShape(0.25, 2), new Vec2(0, -1.5), 20 * DEG);
  let peak = 0;
  sim.step(300, () => {
    peak = Math.max(peak, Math.abs(slab.angularVelocity));
  });
  const good = peak > 2;
  return ok("pivot — a slab tipped past balance falls over", good, [
    `${good ? "ok  " : "BAD "} peak |w|=${peak.toFixed(2)} rad/s (want >2)`,
  ]);
}

// ---------------------------------------------------------------------------
// pivot-body: a rigid body bolted to a bearing at its centre of mass
// (`RigidBody2D.pivot`) spins under torque and never translates.
//
// Four statements, each of which has a failure mode of its own:
//  - gravity moves it NOTHING (integrate skips it entirely, so the hold is
//    exact, not merely small);
//  - an off-centre impulse spins it by exactly cross(r, J) / I, through the
//    same `applyImpulse` arithmetic every free body uses, while the axle holds;
//  - a body landing on one arm torques it the way the blow points and is
//    itself carried - the pair solver working through an infinite-inverse-mass
//    side - with the axle still exact;
//  - the authored `pivot: true` flag is READ by the build. Authored state
//    nothing checks is authored state that quietly stops being read: a build
//    dropping the flag produces a level that looks identical and plays as a
//    fin that falls out of the sky.
// ---------------------------------------------------------------------------
function casePivotBody(sims: Sim[]): ContactResult {
  const FIN = rectShape(3, 0.25);

  // Untouched under gravity: the hold is exact.
  const holdSim = new Sim("pivot-hold");
  sims.push(holdSim);
  floor(holdSim);
  const held = holdSim.addRigid(FIN, new Vec2(0, -3));
  held.pivot = true;
  holdSim.step(240);
  const heldDrift = held.globalPosition.sub(new Vec2(0, -3)).length();
  const holdOk = heldDrift === 0 && held.globalRotation === 0 && held.inverseMass === 0;

  // Spun by an impulse at the tip, the axle stays put and the spin is the
  // free-body arithmetic (no contact and no water, so nothing damps it).
  const spinSim = new Sim("pivot-spin");
  sims.push(spinSim);
  floor(spinSim);
  const fin = spinSim.addRigid(FIN, new Vec2(0, -3));
  fin.pivot = true;
  const arm = new Vec2(1.4, 0);
  const blow = new Vec2(0, -50);
  fin.applyImpulse(blow, arm);
  const wantSpin = arm.cross(blow) / fin.inertia;
  spinSim.step(240);
  const spinDrift = fin.globalPosition.sub(new Vec2(0, -3)).length();
  const spinOk =
    spinDrift === 0 && Math.abs(fin.angularVelocity - wantSpin) < 1e-12 && wantSpin < -0.5;

  // Struck by a falling box on its left arm: the blow points down, the torque
  // about the bearing is negative, and the axle holds to float noise while the
  // contact solver does the driving.
  const strikeSim = new Sim("pivot-strike", 100);
  sims.push(strikeSim);
  floor(strikeSim);
  const wheel = strikeSim.addRigid(FIN, new Vec2(0, -3));
  wheel.pivot = true;
  strikeSim.addRigid(rectShape(0.4, 0.4), new Vec2(-1, -4.5));
  let peakSpin = 0;
  let axleDrift = 0;
  strikeSim.step(300, () => {
    peakSpin = Math.min(peakSpin, wheel.angularVelocity);
    axleDrift = Math.max(axleDrift, wheel.globalPosition.sub(new Vec2(0, -3)).length());
  });
  const strikeOk = peakSpin < -0.5 && axleDrift < 1e-9;

  // The authored flag reaches the built body, and its absence still builds the
  // free body every old level contains (the control is what stops this passing
  // by nothing integrating at all).
  const world = new World();
  const data = scaleLevelData(
    {
      player: { x: 0, y: 0, radius: 0.08 },
      bodies: [
        {
          kind: "rigid",
          x: 0,
          y: 0,
          rot: 0,
          pivot: true,
          objects: [
            { type: "collision", x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 2, h: 0.3 } },
          ],
        },
        {
          kind: "rigid",
          x: 0,
          y: 3,
          rot: 0,
          objects: [
            { type: "collision", x: 0, y: 0, rot: 0, shape: { kind: "rect", w: 2, h: 0.3 } },
          ],
        },
      ],
    },
    1,
  );
  const [authored, control] = buildLevelBodies(world, data, () => {}).bodies.map(
    (b) => b.body,
  ) as RigidBody2D[];
  for (let i = 0; i < 120; i++) world.integrate(DT);
  const authoredOk =
    authored!.pivot === true && authored!.globalPosition.length() === 0;
  const controlOk = control!.pivot === false && control!.globalPosition.y > 3.5;

  const passed = holdOk && spinOk && strikeOk && authoredOk && controlOk;
  return ok("pivot-body — a bearing-mounted rigid body spins and never translates", passed, [
    `${holdOk ? "ok  " : "BAD "} untouched 240 frames: drift ${heldDrift.toExponential(1)} m, rot ${held.globalRotation} (want exactly 0)`,
    `${spinOk ? "ok  " : "BAD "} tip impulse: w=${fin.angularVelocity.toFixed(4)} rad/s (want ${wantSpin.toFixed(4)}), axle drift ${spinDrift.toExponential(1)} m`,
    `${strikeOk ? "ok  " : "BAD "} struck by falling box: peak w=${peakSpin.toFixed(3)} rad/s (want < -0.5), axle drift ${axleDrift.toExponential(1)} m (want < 1e-9)`,
    `${authoredOk ? "ok  " : "BAD "} authored pivot: true is read and holds under gravity (pivot=${authored!.pivot}, drift ${authored!.globalPosition.length().toExponential(1)} m)`,
    `${controlOk ? "ok  " : "BAD "} its absence still falls: control body dropped ${(control!.globalPosition.y - 3).toFixed(2)} m in 2 s`,
  ]);
}

// ---------------------------------------------------------------------------
// pivot-chain: the ROPE's torque path against a pivot body.
//
// A weight hung by a scene chain from one arm of a pivot fin can only fall by
// turning the fin, so the whole of the length solve's correction on the fin
// lands in rotation - which is the infinite-mass limit written out in
// `correctShapePositionAndRotation` (`angularFactor = 1/arm`), and this is the
// case that reaches it: the contact cases above spin a pivot through the
// contact solver, and nothing else asks the rope to. The fin must turn its arm
// well toward the weight, the axle must not move AT ALL (the rope writes
// positions directly, so a wrong linear factor is a fin dragged off its
// bearing rather than an impulse the inverse mass absorbs), and the rig must
// stay bounded - a NaN in the split reads here as the weight vanishing.
// ---------------------------------------------------------------------------
function casePivotChain(sims: Sim[]): ContactResult {
  const sim = new Sim("pivot-chain");
  sims.push(sim);
  floor(sim);
  const fin = sim.addRigid(rectShape(3, 0.25), new Vec2(0, -3));
  fin.pivot = true;
  const weight = sim.addRigid(rectShape(0.4, 0.4), new Vec2(1.4, -2));
  const anchorFin = new Vec2(1.4, -2.875);
  const anchorWeight = new Vec2(1.4, -2.2);
  const chain = new SceneChain(
    sim.world,
    RopeContact.at(fin, anchorFin),
    RopeContact.at(weight, anchorWeight),
    anchorFin.distanceTo(anchorWeight),
    null,
  );

  let maxTurn = 0;
  let axleDrift = 0;
  let peakSpeed = 0;
  sim.step(600, () => {
    syncSceneChains([chain], sim.world);
    maxTurn = Math.max(maxTurn, Math.abs(wrapAngle(fin.globalRotation)));
    axleDrift = Math.max(axleDrift, fin.globalPosition.sub(new Vec2(0, -3)).length());
    peakSpeed = Math.max(peakSpeed, weight.linearVelocity.length());
  });

  const turnOk = maxTurn > 0.5;
  const axleOk = axleDrift === 0;
  const boundedOk = Number.isFinite(peakSpeed) && peakSpeed < 10;
  const passed = turnOk && axleOk && boundedOk;
  return ok("pivot-chain — a hung weight turns a pivot fin through the rope's torque arm", passed, [
    `${turnOk ? "ok  " : "BAD "} fin turned ${maxTurn.toFixed(2)} rad toward the weight (want > 0.5)`,
    `${axleOk ? "ok  " : "BAD "} axle drift ${axleDrift.toExponential(1)} m (want exactly 0)`,
    `${boundedOk ? "ok  " : "BAD "} weight stays bounded: peak ${peakSpeed.toFixed(2)} m/s (want < 10)`,
  ]);
}

// ---------------------------------------------------------------------------
// impact-transfer: the case this whole exercise exists for.
//
// A slab balanced on a narrow fulcrum, struck off-centre by a falling box. The
// impact must SPIN the slab, and spin it the way the blow points: the box lands
// left of the pivot, so the torque about the slab's centre is negative.
//
// The fulcrum is what makes the answer unambiguous. A slab lying on the floor
// cannot rotate into the floor, so a floor-resting target confounds "the impact
// drove nothing" with "the geometry refused"; balanced on a 20 cm support the
// slab is free to turn either way and the only thing that can turn it is the
// blow.
//
// The defect this catches is that two independent one-sided solves are not an
// impulse pair: each body cancels its own approach at the shared contact and
// neither drives the other, so a body landing on another STOPS it instead of
// knocking it round (session-120f).
// ---------------------------------------------------------------------------
function caseImpactTransfer(sims: Sim[]): ContactResult {
  const sim = new Sim("impact-transfer", 120);
  sims.push(sim);
  floor(sim);
  sim.addStatic(rectShape(0.2, 0.4), new Vec2(0, -0.7));
  const slab = sim.addRigid(rectShape(2, 0.2), new Vec2(0, -1));
  sim.addRigid(rectShape(0.5, 0.5), new Vec2(-0.8, -3));

  // Let the balanced slab settle before the box reaches it, then watch the strike.
  let peak = 0;
  sim.step(240, () => {
    if (Math.abs(slab.angularVelocity) > Math.abs(peak)) peak = slab.angularVelocity;
  });

  // Right sign (the blow lands left of the pivot, so the torque is negative) and
  // a magnitude in the range an inelastic strike at that lever gives - about
  // 4 rad/s, so a band of 0.5 to 20 asserts "really driven" without pinning the
  // solver to a number.
  const good = peak < -0.5 && peak > -20;
  return ok("impact-transfer — a dropped body spins the body it lands on", good, [
    `${good ? "ok  " : "BAD "} struck slab peak w=${peak.toFixed(3)} rad/s (want -20 < w < -0.5)`,
  ]);
}

// ---------------------------------------------------------------------------
// momentum: the invariant a pair solver gives that no one-sided solve can.
//
// Two boxes colliding in free space. Whatever the contact does, it is internal
// to the pair, so across every frame of the impact the pair's total linear
// momentum may change by exactly gravity's impulse and by nothing else.
//
// Free space rather than the `impact-transfer` scene on purpose: a struck body
// resting on the floor is exchanging momentum with the whole planet through that
// contact, so the pair's total is not conserved there and the check would be
// measuring the floor. Here the two bodies touch nothing but each other.
//
// `contactDamp` is switched off for the same reason. It is a nonphysical
// per-frame drag kept because its default is replay-locked (see the deliberate
// deviations in docs/pair-solver-plan.md), and it destroys momentum by
// construction - which says nothing about whether the contact impulse is a pair.
// ---------------------------------------------------------------------------
function caseMomentum(sims: Sim[]): ContactResult {
  const sim = new Sim("momentum", 30);
  sims.push(sim);
  const a = sim.addRigid(rectShape(0.6, 0.6), new Vec2(0, -5));
  const b = sim.addRigid(rectShape(0.6, 0.6), new Vec2(0.05, -3));
  a.contactDamp = 1;
  b.contactDamp = 1;
  a.linearVelocity = new Vec2(0, 8); // y is down: a catches b from above

  const totalMass = a.mass + b.mass;
  const gravityStep = 9.8 * totalMass * DT;
  const momentum = (): Vec2 => a.linearVelocity.mul(a.mass).add(b.linearVelocity.mul(b.mass));

  let prev = momentum();
  let scale = prev.length();
  let worst = 0;
  let worstFrame = 0;
  sim.step(120, (n) => {
    const now = momentum();
    // Gravity is the only external impulse, and it is straight down.
    const err = now.sub(prev).sub(new Vec2(0, gravityStep)).length();
    if (err > worst) {
      worst = err;
      worstFrame = n;
    }
    scale = Math.max(scale, now.length());
    prev = now;
  });

  const tol = 1e-12 + 1e-6 * scale;
  const good = worst <= tol;
  return ok("momentum — a colliding pair conserves momentum up to gravity", good, [
    `${good ? "ok  " : "BAD "} worst frame error=${worst.toExponential(2)} @f${worstFrame} ` +
      `(tol=${tol.toExponential(2)}, peak |p|=${scale.toExponential(2)})`,
  ]);
}

// ---------------------------------------------------------------------------
// rigid-ramp-hold: `ramp-hold`, with the ramp made of scenery instead of world.
//
// Identical geometry, identical coefficients; the only difference is that the
// ramp is a rigid body, so the resting contact gets no position pin. RED, and
// the next piece of work: the pin is what holds a slope at all, because kinetic
// friction cancels the velocity gravity adds each frame and never the *step* the
// integrator already took with it, and this engine integrates before it solves.
// The per-frame leak is g*sin(theta)*dt^2, which at 5 degrees comes to the 22 cm
// measured here almost exactly.
//
// It stays body-versus-static today because a pin writes position, and against
// another dynamic body the honest form is a pin on the pair's RELATIVE position,
// split by inverse mass - along with an answer to what "gripped" even means for
// two bodies that are both free to move. The pair solver is what makes that
// possible (the old objection, that the pin would fight the other body's own
// resolution pass, no longer applies - there is no other pass), but it is a
// design question and not a port of the static one.
//
// Getting it wrong is worse than the creep: a grip that holds everything is a
// weld, and a welded body is immovable by anything that lands on it.
// ---------------------------------------------------------------------------
function caseRigidRampHold(sims: Sim[]): ContactResult {
  const details: string[] = [];
  let passed = true;
  for (const deg of [5, 20]) {
    const sim = new Sim(`rigid ramp ${deg}deg`, 120);
    sims.push(sim);
    const th = deg * DEG;
    // A heavy, gravity-free slab: it stands in for scenery that stays put, so
    // the case measures the resting contact and not the ramp falling over.
    const ramp = sim.addRigid(rectShape(40, 1), Vec2.ZERO, th);
    ramp.mass *= 50;
    ramp.inertia *= 50;
    ramp.gravityScale = 0;
    const box = sim.addRigid(rectShape(0.8, 0.5), new Vec2(0, -0.75).rotated(th), th);
    const start = box.globalPosition;
    sim.step(900);
    const drift = box.globalPosition.distanceTo(start);
    const good = drift < 0.1;
    passed &&= good;
    details.push(`${good ? "ok  " : "BAD "} ${deg}deg: drift=${(drift * 100).toFixed(1)}cm in 15s`);
  }
  // Green since the position pin became a RELATIVE one (`applyStaticGrip`): the
  // anchor is a material point of the surface, in the surface's own frame, so it
  // says the same thing about a rigid ramp that it always said about a static
  // one, and the correction is split by inverse mass and capped at mu times the
  // frame's normal impulse so it stays friction rather than a weld. It carried an
  // `expectedFail` marker for as long as the gap was open, and the marker came
  // off in the change that closed it - the runner fails a case that passes while
  // still carrying one, because a stale marker is a lie about coverage.
  return ok("rigid-ramp-hold — a box holds a ramp made of scenery", passed, details);
}

// ---------------------------------------------------------------------------
// steered-ramp-hold: a steered ball holds a rigid ramp as it holds a static one.
//
// `rigid-ramp-hold` for the ball, and the gap between the two grip routines. A
// ball under aim steering carries `kinematicRotation`, which `applyStaticGrip`
// declines on purpose - a steered ball owns its own anchor, because that anchor
// has to ADVANCE by the roll rather than hold a point still - and what owns it,
// `applySteeringGrip`, only ever gripped against the immovable. So the one body
// in the game that is always steered had no pin at all against scenery, and kept
// the whole of gravity's integration step every frame: the same
// g*sin(theta)*dt^2 leak `rigid-ramp-hold` was written for, resolved along the
// inclined normal into 0.68 mm of sideways travel a frame - 20 cm in five
// seconds, at a reported velocity of zero.
//
// Both halves are measured, because the static one is what says the rigid number
// is a defect and not the scene: it is the same ball, the same slope and the same
// coefficients, with only the ramp's kind changed.
// ---------------------------------------------------------------------------
function caseSteeredRampHold(sims: Sim[]): ContactResult {
  const drift = (rigidRamp: boolean, deg: number): number => {
    const sim = new Sim(`steered ramp ${deg}deg ${rigidRamp ? "rigid" : "static"}`, 120);
    sims.push(sim);
    const th = deg * DEG;
    const rise = 6 * Math.tan(th);
    // A wedge: flat bottom on the floor, top face inclined by `deg`, descending
    // to the right. Rigid or static by the flag, and identical either way - the
    // ramp's KIND is the only difference between the two halves of this case.
    const wedge = [
      new Vec2(-3, 1),
      new Vec2(3, 1),
      new Vec2(3, 0.5),
      new Vec2(-3, 0.5 - rise),
    ];
    sim.addStatic(rectShape(40, 1), new Vec2(0, 1.5));
    if (rigidRamp) {
      const ramp = sim.addRigidPoly(wedge, Vec2.ZERO);
      ramp.mass *= 200;
      ramp.inertia *= 200;
    } else {
      const made = polyShapeCentred(wedge);
      sim.addStatic(made.shape, made.offset);
    }
    // Resting on the middle of the incline, with the ball's own coefficients as
    // `roll-drive` uses them.
    const up = new Vec2(Math.sin(th), -Math.cos(th));
    const ball = sim.addRigid(circleShape(0.25), new Vec2(0, 0.5 - rise / 2).add(up.mul(0.25)));
    ball.contactFriction = 1.8;
    ball.staticFriction = 0.58;
    ball.contactDamp = 0.99;
    // A settled aim: the steering still owns the spin (which is what makes this
    // the ball's grip rather than a box's), and it is asking for none.
    ball.kinematicRotation = true;
    const start = ball.globalPosition;
    sim.step(900, () => {
      ball.kinematicRotation = true;
      ball.angularVelocity = 0;
    });
    return ball.globalPosition.distanceTo(start);
  };

  const details: string[] = [];
  let passed = true;
  for (const deg of [5, 20]) {
    const onStatic = drift(false, deg);
    const onRigid = drift(true, deg);
    // The same bar `rigid-ramp-hold` holds its box to, and the static twin says
    // what the scene is capable of.
    const good = onRigid < 0.1 && onStatic < 0.1;
    passed &&= good;
    details.push(
      `${good ? "ok  " : "BAD "} ${deg}deg: drift=${(onRigid * 100).toFixed(1)}cm on a rigid ramp ` +
        `against ${(onStatic * 100).toFixed(1)}cm on a static one, in 15s`,
    );
  }
  return ok("steered-ramp-hold — a steered ball holds a ramp made of scenery", passed, details);
}

// ---------------------------------------------------------------------------
// steered-hung-hold: the surface a steered ball grips may be held up by a chain.
//
// `steered-ramp-hold` with the ramp's support changed from a contact to a scene
// chain, which is what level scenery often is - and the distinction is not
// cosmetic. This engine integrates before it solves, so every body carries a
// frame of gravity's velocity until something cancels it; a contact does that
// every frame, and a PBD length constraint never does, because it corrects
// POSITION. A hung platform therefore sits still while permanently carrying
// 0.163 m/s of downward velocity.
//
// The grip reads that velocity as the surface sliding under the ball, and the
// tangential part of it - 54 mm/s down a 14 degree slope - is real enough to
// chase: the anchor advanced 0.9 mm a frame after a platform that goes nowhere,
// and the ball rode it 29 cm downhill in ten seconds while gripping on every
// single frame and reporting a velocity of zero (`session-599f`).
//
// The anchor is held in the surface's own frame, so genuine surface motion is
// already in it; only the ball's roll RELATIVE to the surface belongs in the
// advance. Against a static the two are the same vector, which is why every
// static case in this file was blind to it.
// ---------------------------------------------------------------------------
function caseSteeredHungHold(sims: Sim[]): ContactResult {
  const deg = 14;
  const sim = new Sim(`steered hung ramp ${deg}deg`, 120);
  sims.push(sim);
  const th = deg * DEG;
  // A slab hung level from two chains, tilted by `deg`: nothing it rests on, so
  // nothing ever takes gravity's step off it.
  const ceiling = new StaticBody2D();
  ceiling.globalPosition = new Vec2(0, -4);
  ceiling.setShape(rectShape(8, 0.2));
  sim.world.add(ceiling);
  const slab = sim.addRigid(rectShape(4, 0.4), Vec2.ZERO, th);
  const chain = (ax: number, bx: number) => {
    const pa = new Vec2(ax, -3.9);
    const pb = new Vec2(bx, 0).rotated(th).add(new Vec2(0, -0.2).rotated(th));
    return new SceneChain(
      sim.world,
      RopeContact.at(ceiling, pa),
      RopeContact.at(slab, pb),
      pa.distanceTo(pb),
      null,
    );
  };
  const chains = [chain(-1.5, -1.5), chain(1.5, 1.5)];

  // Resting on the middle of the slab's top face, with the ball's own
  // coefficients as `roll-drive` uses them.
  const up = new Vec2(Math.sin(th), -Math.cos(th));
  const ball = sim.addRigid(circleShape(0.25), up.mul(0.45));
  ball.contactFriction = 1.8;
  ball.staticFriction = 0.58;
  ball.contactDamp = 0.99;
  ball.kinematicRotation = true;

  // Measured against the SLAB, not against the world: the rig is a pendulum and
  // the ball riding a slab that swings is the ball doing its job.
  const offset = (): Vec2 =>
    ball.globalPosition.sub(slab.globalPosition).rotated(-slab.globalRotation);
  let start = offset();
  let worst = 0;
  sim.step(900, (n) => {
    syncSceneChains(chains, sim.world);
    ball.kinematicRotation = true;
    ball.angularVelocity = 0;
    // Let the rig settle onto its chains before the measurement opens.
    if (n === 120) start = offset();
    if (n > 120) worst = Math.max(worst, offset().distanceTo(start));
  });

  const good = worst < 0.05;
  return ok("steered-hung-hold — a steered ball holds a surface a chain holds up", good, [
    `${good ? "ok  " : "BAD "} slid ${(worst * 100).toFixed(1)}cm along a chain-hung ${deg}deg slab in 13s ` +
      `(want <5cm)`,
  ]);
}

// ---------------------------------------------------------------------------
// spin-drive: a spinning ball resting on a crate must not drive it away.
//
// The sibling `impact-transfer` needs, and the one case the pair solver makes
// newly dangerous. Measuring slip between the two contact points - the standard
// formulation - is only legitimate because a pair impulse is equal and opposite,
// so the reaction is real. For the ball it is not: its spin is KINEMATIC, the aim
// steering overwrites `angularVelocity` every frame, so the angular half of the
// reaction is discarded the moment it is applied. A friction constraint reading a
// velocity it can never affect is not a brake but a motor, and an unbounded one -
// which is how a ball merely hanging on a chain walked its anchor 3.6 m across a
// level (session-611f).
//
// What bounds it is the Coulomb cone, and nothing else can. The ball's spin is an
// infinite reservoir - the steering refills it every frame regardless of what the
// contact does - so the slip it presents is a conveyor belt, and that is the
// INTENDED mechanic (see `roll-drive`). The guard is that the belt is
// friction-capped: the ball can spend `mu` times its own weight, while the crate's
// grip on the ground is `mu_s` times the weight of the crate AND the ball riding
// it, which is strictly more. So the crate holds.
//
// Taking the spin out of the friction slip instead is the tempting fix and it is
// wrong: it makes this case pass by making the ball unable to drive ANYTHING,
// which is the same statement as being unable to roll along scenery
// (`session-314f`, where a ball spinning at 20 rad/s on a rigid body sat at a
// dead stop). The two are one mechanism and cannot be separated.
// ---------------------------------------------------------------------------
function caseSpinDrive(sims: Sim[]): ContactResult {
  const sim = new Sim("spin-drive", 60);
  sims.push(sim);
  floor(sim);
  const crate = sim.addRigid(rectShape(1, 0.6), new Vec2(0, -0.8));
  const ball = sim.addRigid(circleShape(0.3), new Vec2(0, -1.4));
  ball.kinematicRotation = true;

  sim.step(1200, () => {
    // What aim steering does: rewrite the spin every frame, so no contact
    // impulse can ever slow it.
    ball.angularVelocity = 20;
  });

  const drift = Math.abs(crate.globalPosition.x);
  const speed = Math.abs(crate.linearVelocity.x);
  const good = drift < 0.1 && speed < 0.05;
  return ok("spin-drive — a spinning ball does not overpower the crate's own grip", good, [
    `${good ? "ok  " : "BAD "} crate driven ${(drift * 100).toFixed(1)}cm in 20s at a final ` +
      `${speed.toFixed(4)} m/s (want <10cm, <0.05 m/s)`,
  ]);
}

// ---------------------------------------------------------------------------
// roll-drive: a steered ball must roll along scenery exactly as along the world.
//
// The other half of `spin-drive`, and the one it is easy to break while
// tightening that one. The ball's rotation is a control input with no force
// behind it, so a contact cannot slow it; friction reading that spin as surface
// motion is what converts it into travel, and it has to do so against a rigid
// body just as it does against a static one.
//
// Excluding a kinematic spin from the friction slip - on the argument that a
// contact should not read a velocity it cannot affect - passes `spin-drive` and
// breaks this outright: the ball rolled 49.5 m along a static floor and 0.0 cm
// along the identical floor made of scenery, spinning at 20 rad/s the whole way
// (`session-314f`).
// ---------------------------------------------------------------------------
function caseRollDrive(sims: Sim[]): ContactResult {
  const travel = (rigidFloor: boolean): number => {
    const sim = new Sim(rigidFloor ? "roll-drive rigid" : "roll-drive static", 60);
    sims.push(sim);
    if (rigidFloor) {
      // Scenery to roll along: heavy and gravity-free, so the case measures the
      // ball's traction and not the floor being shoved out from under it. It
      // rests on the static base below, exactly as level scenery does.
      sim.addStatic(rectShape(200, 1), new Vec2(0, 2));
      const slab = sim.addRigid(rectShape(200, 1), Vec2.ZERO);
      slab.mass *= 200;
      slab.inertia *= 200;
      slab.gravityScale = 0;
    } else {
      sim.addStatic(rectShape(200, 1), Vec2.ZERO);
    }
    // The ball's own coefficients, not scenery's - it is a rolling body.
    const ball = sim.addRigid(circleShape(0.25), new Vec2(0, -0.75));
    ball.contactFriction = 1.8;
    ball.staticFriction = 0.58;
    ball.contactDamp = 0.99;
    ball.kinematicRotation = true;
    sim.step(600, () => {
      ball.angularVelocity = 20;
    });
    return ball.globalPosition.x;
  };

  const onStatic = travel(false);
  const onRigid = travel(true);
  // Rolls at all, and within a quarter of what the world gives it.
  const good = onRigid > 1 && onRigid > onStatic * 0.75;
  return ok("roll-drive — a steered ball rolls along scenery as it does along the world", good, [
    `${good ? "ok  " : "BAD "} travelled ${(onRigid * 100).toFixed(0)}cm on a rigid floor ` +
      `against ${(onStatic * 100).toFixed(0)}cm on a static one, in 10s`,
  ]);
}

// ---------------------------------------------------------------------------
// impulse-pairing: every velocity the contact phase writes came from a pair.
//
// `momentum` pins the aggregate at machine precision, which is the strongest
// statement available about two bodies in free space and says nothing at all
// about a scene with a floor in it: a one-sided write is absorbed silently by
// whatever infinite mass is nearby. This is the same statement per body - each
// body's momentum change across the solve equals the impulses handed to it and
// nothing else - and it is checked in EVERY scene above rather than in a scene
// of its own, because the defect it exists for (rigid-rigid friction sized from
// a motion it could not answer, session-611f) only appears where the geometry
// is awkward.
// ---------------------------------------------------------------------------
function caseImpulsePairing(): ContactResult {
  const violations = ContactAudit.violations;
  const good = violations.length === 0;
  const details = good
    ? ["ok   every contact-phase velocity change is accounted for by a pair impulse"]
    : violations.slice(0, 5).map((v) => `BAD  ${v}`);
  if (violations.length > 5) details.push(`     … ${violations.length - 5} more`);
  return ok("impulse-pairing — the contact solve writes only what it applied", good, details);
}

// ---------------------------------------------------------------------------
// penetration: nothing above may hold its answer while standing inside geometry.
//
// Aggregated across every scene rather than asserted per case, because it is a
// property of all of them: a case that reports a body settled while it is 2 cm
// inside the floor has not shown what it claims to. Momentum transfer shoves
// bodies into each other harder, so this is the number expected to move first if
// the positional sweep needs replacing.
// ---------------------------------------------------------------------------
function casePenetration(sims: Sim[]): ContactResult {
  const ranked = [...sims].sort((x, y) => y.maxPenetration - x.maxPenetration);
  const passed = ranked.every((s) => s.maxPenetration <= MAX_PENETRATION);
  // The three deepest, named: "something somewhere overlapped by 48 mm" is not
  // enough to act on, and the offender is rarely the scene being changed.
  const details = ranked
    .slice(0, 3)
    .map(
      (s) =>
        `${s.maxPenetration <= MAX_PENETRATION ? "ok  " : "BAD "} ${s.label}: ` +
        `standing ${(s.maxPenetration * 1000).toFixed(2)}mm @f${s.maxPenetrationFrame}` +
        `, transient peak ${(s.peakPenetration * 1000).toFixed(2)}mm`,
    );
  details.push(`     ${sims.length} scenes, limit ${MAX_PENETRATION * 1000}mm`);
  return ok("penetration — no scene stands more than 5 mm inside geometry", passed, details);
}

// ---------------------------------------------------------------------------
// loop-cap: driving the mounting loop into the ground must never hop the ball,
// at any spin and at any rotation phase.
//
// The loop is a second collision circle offset on the ball's rim, so unlike the
// ball's own surface its contact point carries a NORMAL component of omega x r -
// and the spin is kinematic, so the solver may not take that energy back out of
// it. Every bit of it therefore lands in the ball's linear velocity, sized by
// where in its arc the loop happened to be at the instant it touched: the same
// roll into the same floor launched at 1.7 m/s once and 4.4 m/s a few hundred
// frames later (session-1594f).
//
// `BallPlayer.applyLoopCap` removes exactly that contribution, so what is left
// is the ball's own landing. This case is the statement that the phase no longer
// reaches it - the same drop at eight starting rotations must land within a
// couple of centimetres per second of each other - and that no spin buys a hop,
// including one far above anything real play reaches.
// ---------------------------------------------------------------------------
function caseLoopCap(sims: Sim[]): ContactResult {
  // Ordinary rolling, a hard wind-up (real play peaks in the mid 40s), and well
  // past anything the aim steering will produce: the mechanic is gone at all of
  // them, not merely tuned out below a threshold.
  const SPINS = [10, 45, 90];
  const PHASES = 8;

  const launches = (spin: number): number[] => {
    const out: number[] = [];
    for (let i = 0; i < PHASES; i++) {
      const sim = new Sim(`loop-cap-${spin}-${i}`);
      sims.push(sim);
      floor(sim);
      const ball = new BallPlayer(0.12);
      ball.globalPosition = new Vec2(0, -2.3);
      ball.globalRotation = (i * 2 * Math.PI) / PHASES;
      sim.world.add(ball);
      // The ball's velocity as the previous frame left it — what the cap measures
      // against, standing in for BallLevel's pre-contact snapshot.
      let before = ball.linearVelocity;
      let surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
      let launch = 0;
      sim.step(90, () => {
        // What aim steering does every frame: drive the spin kinematically.
        ball.kinematicRotation = true;
        ball.angularVelocity = spin;
        ball.applyLoopCap(sim.world.frameContacts, before, surfaces);
        before = ball.linearVelocity;
        surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
        launch = Math.max(launch, -ball.linearVelocity.y);
      });
      out.push(launch);
    }
    return out;
  };

  // The drop itself bounces a little - the ball is 0.15 elastic - so the bar for
  // "did not hop" is the restitution bounce, not zero.
  const NO_HOP = 1.0;
  const spread = (xs: number[]): number => Math.max(...xs) - Math.min(...xs);
  const runs = SPINS.map((spin) => {
    const out = launches(spin);
    return { spin, hi: Math.max(...out), spread: spread(out) };
  });
  const quiet = runs.every((r) => r.hi < NO_HOP);
  const consistent = runs.every((r) => r.spread < 0.05);
  return ok("loop-cap — the loop never hops the ball, at any spin or phase", quiet && consistent, [
    ...runs.map(
      (r) =>
        `${r.hi < NO_HOP && r.spread < 0.05 ? "ok  " : "BAD "} ${r.spin} rad/s: peaked at ` +
        `${r.hi.toFixed(3)} m/s (want <${NO_HOP}), ${PHASES} phases spread ` +
        `${(r.spread * 100).toFixed(1)}cm/s (want <5)`,
    ),
  ]);
}

// ---------------------------------------------------------------------------
// loop-cap-struck: the loop cap may never change the momentum of a pair it
// caps.
//
// `loop-cap` drives the loop into the GROUND, which cannot move, so what the cap
// takes off the ball goes nowhere and nothing is owed. A dynamic body is another
// matter: the solve paid the ball and that body equal and opposite, and a cap
// that takes the ball's share back alone deletes momentum. It did so measured
// against the ball's own velocity, too, so a body swinging INTO a ball at rest
// read as the ball leaving with no approach of its own, and the whole push was
// capped away: a 33 kg plank on two chains swung into a hanging, winding ball
// at 4.4 m/s, and over the two frames the loop was down on the plank's end the
// cap took 107 N.s off the ball with nothing in return (`session-204f`
// f179-f180) - the ball stopped dead sideways and the plank kept losing speed
// pushing it.
//
// So: a block flown into a spinning ball in mid-air, at three spins and eight
// loop phases. Around every call of the cap the pair's momentum must not move,
// and the cap must actually have engaged on the block in each spin's runs - a
// case where the loop is never what is struck says nothing.
// ---------------------------------------------------------------------------
function caseLoopCapStruck(sims: Sim[]): ContactResult {
  const SPINS = [-27, 27, 45];
  const PHASES = 8;
  const SPEED = 4;
  // Momentum the cap may move, N.s: rounding, against impulses of tens.
  const TOLERANCE = 1e-9;

  type Run = { spin: number; drift: number; engaged: number; struck: number };
  const run = (spin: number): Run => {
    let drift = 0;
    let engaged = 0;
    let struck = 0;
    for (let i = 0; i < PHASES; i++) {
      const sim = new Sim(`loop-cap-struck-${spin}-${i}`);
      sims.push(sim);
      const ball = new BallPlayer(0.12);
      ball.globalPosition = new Vec2(0, -5);
      ball.globalRotation = (i * 2 * Math.PI) / PHASES;
      sim.world.add(ball);
      // A block level with the ball, its face 25 cm short of the loop's reach,
      // flying at it.
      const reach = ball.radius + BallPlayer.LOOP_EXCESS;
      const block = sim.addRigid(rectShape(0.8, 0.12), new Vec2(-(reach + 0.25 + 0.4), -5));
      block.linearVelocity = new Vec2(SPEED, 0);
      const momentum = (): Vec2 => ball.linearVelocity.mul(ball.mass).add(block.linearVelocity.mul(block.mass));
      let before = ball.linearVelocity;
      let surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
      let hit = false;
      let capped = false;
      sim.step(30, () => {
        ball.kinematicRotation = true;
        ball.angularVelocity = spin;
        const loopOnBlock = sim.world.frameContacts.some(
          (c) => c.a === ball && c.b === block && c.shapeA === BallPlayer.LOOP_SHAPE_INDEX && c.normalImpulse > 0,
        );
        const p0 = momentum();
        const v0 = ball.linearVelocity;
        ball.applyLoopCap(sim.world.frameContacts, before, surfaces);
        drift = Math.max(drift, momentum().sub(p0).length());
        if (loopOnBlock) hit = true;
        if (loopOnBlock && ball.linearVelocity.sub(v0).length() > 1e-6) capped = true;
        before = ball.linearVelocity;
        surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
      });
      if (hit) struck++;
      if (capped) engaged++;
    }
    return { spin, drift, engaged, struck };
  };

  const runs = SPINS.map(run);
  const passed = runs.every((r) => r.drift <= TOLERANCE && r.engaged > 0);
  return ok("loop-cap-struck — the cap never changes the momentum of a struck pair", passed, [
    ...runs.map(
      (r) =>
        `${r.drift <= TOLERANCE && r.engaged > 0 ? "ok  " : "BAD "} ${r.spin} rad/s: the cap moved the ` +
        `pair's momentum by up to ${r.drift.toExponential(2)} N.s (want <=${TOLERANCE}); the loop struck ` +
        `the block in ${r.struck}/${PHASES} phases and the cap engaged in ${r.engaged} (want >0)`,
    ),
  ]);
}

// ---------------------------------------------------------------------------
// loop-ride: a ball rolling over its own mounting loop must stay ON the ground.
//
// `loop-cap` above is the statement that the loop may not HOP the ball, and it
// is a statement about velocity: the ball leaves every frame the loop is down on
// at a normal speed of exactly zero. What lifts it anyway is the contact solve's
// POSITIONAL correction, which tracks the ball's own silhouette
// (`BallPlayer.loopExcess`) to 0.02 mm all the way to the lug's
// bottom-dead-centre. Past that the loop turns away from the floor faster than
// gravity can drop a 52 kg ball - 2.45 m/s of profile against gravity's 0.163 a
// frame at the aim's ordinary 27 rad/s - the overlap vanishes, no contact is
// gathered, and the ball free-falls the 35 mm the lug had raised it.
//
// Five frames of it, once per revolution: 24% of `session-105f`'s frames with no
// contact at all, so no `applySteeringGrip`, so no drive - read from the game as
// the ball's sideways acceleration cutting out every time it comes round.
//
// So the three things this asks are one mechanic, and none of them alone is it:
// the ball must never leave the floor, must never stand higher than its own lug,
// and must never put the lug through the floor. Deleting the loop's collision
// entirely passes the first two and fails the third; leaving it alone passes the
// last two and fails the first.
//
// Spins are ordinary rolling up to well past what aim steering produces, and
// every one of them is run at eight starting phases, because the fault was
// phase-dependent before and a mechanic that only works from some angles is the
// same bug wearing a hat.
// ---------------------------------------------------------------------------
function caseLoopRide(sims: Sim[]): ContactResult {
  // Ordinary rolling up to a hard wind-up. Real play peaks in the mid 40s - the
  // aim's proportional gain caps the spin at `AIM_TURN_GAIN * pi` - and the ride
  // holds the ball on the ground across the whole of that range. `loop-cap` goes
  // past it on purpose, because a CAP must hold at any spin; a ride cannot, and
  // does not pretend to: at 90 rad/s the window is a single frame wide and the
  // ball still leaves the floor for 623 of 1440, against 1049 without it.
  const SPINS = [8, 20, 27, 45];
  const PHASES = 8;
  // The floor's top face, and the frames the ball is given to settle onto it
  // before anything is asked - it is placed resting, but the first contact still
  // takes a frame or two to warm up.
  const FLOOR_Y = -0.5;
  const SETTLE = 20;
  const FRAMES = 200;
  // A contact is "touching" at a millimetre of the skin. The gather keeps
  // speculative contacts out to `CONTACT_SLOP`, which is a centimetre and would
  // call a ball most of the way through its old hop still on the ground.
  const TOUCH = 0.001;

  type Run = { spin: number; air: number; gap: number; lift: number; sink: number };
  const run = (spin: number): Run => {
    let air = 0;
    let gap = 0;
    let lift = 0;
    let sink = 0;
    for (let i = 0; i < PHASES; i++) {
      const sim = new Sim(`loop-ride-${spin}-${i}`);
      sims.push(sim);
      floor(sim);
      const ball = new BallPlayer(0.12);
      ball.globalPosition = new Vec2(0, FLOOR_Y - 0.12);
      ball.globalRotation = (i * 2 * Math.PI) / PHASES;
      sim.world.add(ball);
      let before = ball.linearVelocity;
      let surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
      sim.step(FRAMES, (n) => {
        // What aim steering does every frame: drive the spin kinematically.
        ball.kinematicRotation = true;
        ball.angularVelocity = spin;
        ball.applyLoopCap(sim.world.frameContacts, before, surfaces);
        before = ball.linearVelocity;
        surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
        if (n <= SETTLE) return;
        const own = sim.world.frameContacts.filter((c) => c.a === ball);
        if (!own.some((c) => c.depth > -TOUCH)) air++;
        if (!own.some((c) => c.normalImpulse > 0)) gap++;
        // Up is -y. How far the ball stands over what its own rim needs, against
        // what its own lug is worth, and how far the lug reaches through the
        // floor it is riding.
        lift = Math.max(lift, FLOOR_Y - ball.globalPosition.y - ball.radius);
        sink = Math.max(sink, ball.loopCenter.y + BallPlayer.LOOP_RADIUS - FLOOR_Y);
      });
    }
    return { spin, air, gap, lift, sink };
  };

  // Never off the ground at all, and the two geometric bounds to the contact
  // skin the resting solve leaves either way (0.75 mm standing, see
  // `penetration`).
  //
  // The load-bearing bar is separate and looser, and the gap between the two is
  // the honest residue of the profile's corner: on the frame it falls faster than
  // what is left of the lug the ball is held to the rim, so the loop grazes at
  // exactly zero depth while turning away from the floor - touching, and carrying
  // nothing. 23 frames of 1440 at 27 rad/s, 52 at 45, none at all below 20.
  // Before the ride the same scene spent 328 frames of 1440 carrying nothing and
  // 353 with no contact at all, in runs of four and five - which is the hop, and
  // is what the zero above is about.
  const SKIN = 0.005;
  const GAP = 0.05;
  const frames = (FRAMES - SETTLE) * PHASES;
  const runs = SPINS.map(run);
  const good = (r: Run): boolean =>
    r.air === 0 &&
    r.gap <= GAP * frames &&
    r.lift <= BallPlayer.LOOP_EXCESS + SKIN &&
    r.sink <= SKIN;
  return ok(
    "loop-ride — a ball rolling over its own loop never leaves the ground",
    runs.every(good),
    runs.map(
      (r) =>
        `${good(r) ? "ok  " : "BAD "} ${String(r.spin).padStart(2)} rad/s: ${r.air} of ${frames} ` +
        `frames off the ground (want 0), ${r.gap} carrying nothing ` +
        `(want <=${Math.round(GAP * frames)}), stood ${(r.lift * 1000).toFixed(2)}mm over its rim ` +
        `(want <=${((BallPlayer.LOOP_EXCESS + SKIN) * 1000).toFixed(0)}), loop ` +
        `${(r.sink * 1000).toFixed(2)}mm through the floor (want <=${SKIN * 1000})`,
    ),
  );
}

// ---------------------------------------------------------------------------
// loop-wall: a spinning ball must not climb a wall on its loop.
//
// `loop-cap` above is about the NORMAL half of the same object: the loop is
// mounted off the ball's centre, so its contact point carries a normal component
// of omega x r, and driving it into a surface presses with a force the
// kinematic spin never paid for. The cap takes that back out of the outgoing
// normal velocity - and left the tangential half alone, where it is worse,
// because friction is sized from the very normal impulse the spin fabricated.
//
// Scrubbed against a wall, the ball therefore funded its own traction: 135 N.s
// of normal impulse out of a ball whose own approach to the wall was zero, spent
// as 120 N.s of friction pointing straight up, +2.1 m/s per touch. It ratcheted
// 90 cm up a flat wall in 35 frames, on nothing but the spin (`session-200f`),
// and no invariant saw it - the run replays HEALTHY, because a ball going up is
// only a bug if you know it had nothing to climb with.
//
// So the fabricated share is taken off the friction cone
// (`spinFabricatedNormal`) and the wall gives nothing back.
//
// The floor here is FRICTIONLESS, which is the whole design of the scene: what
// is on trial is the loop, and a ball rolling on an ordinary floor drives itself
// into the wall through its own rim - the conveyor that IS the mechanic
// (`spin-drive`) - and then bounces up it off a normal load its own impact
// genuinely paid for. That is a different question with a different answer, and
// mixing the two makes a detector that cannot say which one it is watching. With
// no traction under it the ball has no approach to the wall at all, so every
// newton the wall ever pushes with is the spin's own doing, and the only honest
// answer is that it stays where it is.
// ---------------------------------------------------------------------------
function caseLoopWall(sims: Sim[]): ContactResult {
  // Both signs: the drive is whichever way the loop is scrubbing, so a fix that
  // bounded one direction would read green on half the phases.
  const SPINS = [-45, -20, 20, 45];
  const PHASES = 8;

  const climb = (spin: number): number => {
    let worst = 0;
    for (let i = 0; i < PHASES; i++) {
      const sim = new Sim(`loop-wall-${spin}-${i}`);
      sims.push(sim);
      sim.addStatic(rectShape(40, 1), Vec2.ZERO, 0, 0);
      // A wall to the ball's right, its face at x = 0.14 — the ball's own rim
      // just touching it, so what reaches past it is the loop.
      sim.addStatic(rectShape(1, 8), new Vec2(0.64, -4));
      const ball = new BallPlayer(0.12);
      ball.globalPosition = new Vec2(0.02, -0.62);
      ball.globalRotation = (i * 2 * Math.PI) / PHASES;
      sim.world.add(ball);
      const restY = ball.globalPosition.y;
      let before = ball.linearVelocity;
      let surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
      sim.step(240, () => {
        // What aim steering does every frame: drive the spin kinematically.
        ball.kinematicRotation = true;
        ball.angularVelocity = spin;
        ball.applyLoopCap(sim.world.frameContacts, before, surfaces);
        before = ball.linearVelocity;
        surfaces = snapshotSurfaceVelocities(sim.world.bodies, ball);
        // Up is -y: how far above its resting height the wall has carried it.
        worst = Math.max(worst, restY - ball.globalPosition.y);
      });
    }
    return worst;
  };

  // The loop driven into the FLOOR still lifts the ball by the bounce `loop-cap`
  // allows it — 0.85 m/s, which is 3.7 cm of arc — so the bar is above that and
  // far below a climb. Uncapped, these phases reach 29 cm at the mildest and
  // 7.4 m at the worst.
  const NO_CLIMB = 0.08;
  const runs = SPINS.map((spin) => ({ spin, rise: climb(spin) }));
  const passed = runs.every((r) => r.rise < NO_CLIMB);
  return ok("loop-wall — a spinning ball cannot climb a wall on its loop", passed, [
    ...runs.map(
      (r) =>
        `${r.rise < NO_CLIMB ? "ok  " : "BAD "} ${r.spin} rad/s: rose ` +
        `${(r.rise * 100).toFixed(2)}cm over ${PHASES} phases (want <${NO_CLIMB * 100}cm)`,
    ),
  ]);
}

// ---------------------------------------------------------------------------
// grip-reseed: a steered ball that loses its footing and gets it back must not
// be dragged back to where it lost it.
//
// The steered ball's grip pins its centre to an anchor that advances by the roll
// it intended, which is what removes the frame of gravity creep integration
// slides in underneath it. That anchor survives a few ungripped frames on
// purpose (`STICK_RELEASE_FRAMES`), because the grip flickers and re-seeding on
// every miss walks a body downhill. For a crate holding a slope that is right -
// it drifts sub-millimetre while the grip is off. A rolling ball does not drift,
// it TRAVELS, and the anchor stands still while it does.
//
// So resuming onto a held anchor yanks the whole lapse out in one frame, with no
// velocity change to show for it: five ungripped frames at 2.4 m/s put the
// anchor 21.7 cm behind and the ball was dragged back there, backwards, through
// its own direction of travel (`session-497f` f376 - which reads on screen as
// the player teleporting).
//
// The scene is the cheapest way to make the grip lapse and return: a floor with
// a gap in it, and a ball rolled across.
// ---------------------------------------------------------------------------
function caseGripReseed(sims: Sim[]): ContactResult {
  const sim = new Sim("grip-reseed");
  sims.push(sim);
  // Two slabs with a 15 cm gap, tops level at y = 0. The gap is small on
  // purpose: the lapse has to be SHORTER than `STICK_RELEASE_FRAMES`, or the
  // anchor is dropped on its own and there is nothing stale to snap back to.
  sim.addStatic(rectShape(6, 1), new Vec2(-3.075, 0.5));
  sim.addStatic(rectShape(6, 1), new Vec2(3.075, 0.5));
  const ball = new BallPlayer(0.12);
  ball.globalPosition = new Vec2(-2, -0.12);
  sim.world.add(ball);
  ball.linearVelocity = new Vec2(3, 0);

  let worstBack = 0;
  let worstFrame = 0;
  let prev = ball.globalPosition;
  sim.step(240, (n) => {
    // Steered: the spin is driven every frame and the ball rolls on it.
    ball.kinematicRotation = true;
    ball.angularVelocity = 25;
    const moved = ball.globalPosition.x - prev.x;
    // Backwards travel while the ball is going forwards is the yank. Nothing
    // else in this scene can produce it: the floor is flat and the ball is only
    // ever rolling right.
    if (ball.linearVelocity.x > 0 && -moved > worstBack) {
      worstBack = -moved;
      worstFrame = n;
    }
    prev = ball.globalPosition;
  });

  const good = worstBack < 0.005 && ball.globalPosition.x > 0;
  return ok("grip-reseed — a ball that re-grips is not dragged back to where it slipped", good, [
    `${worstBack < 0.005 ? "ok  " : "BAD "} worst backwards step ${(worstBack * 1000).toFixed(1)}mm` +
      ` @f${worstFrame} (want <5mm)`,
    `${ball.globalPosition.x > 0 ? "ok  " : "BAD "} the ball crossed the gap, ending at x=` +
      `${ball.globalPosition.x.toFixed(2)} (want >0)`,
  ]);
}

// ---------------------------------------------------------------------------
// grip-roll-phase: a gripping ball moves by what its velocity said, even while
// its roll is changing every frame.
//
// The steered grip's pin advances its anchor by the intended roll and removes
// whatever else has crept in. "The intended roll" has a frame in it: the grip
// writes a velocity at the END of a frame and the integrator spends it at the
// top of the NEXT one, so on the frame the pin runs, the step the ball has just
// taken was paid for by the PREVIOUS frame's roll (`RigidBody2D.gripRollTan`).
// Advancing by the roll being written now compares a position against a
// displacement that has not happened yet, and the pin then applies the whole
// difference as a teleport.
//
// It is invisible while the roll is steady, because then the two are the same
// number - and a steered ball's roll is never steady, because the aim rewrites
// it every frame. So it is the ripple of whatever the player is doing with the
// aim, turned into position. `ball-roll-wall` stirs a 45 degree step every two
// frames; the proportional aim tracking that staircase rippled the spin between
// exactly the two values used here, and the pin moved the ball -9.0 / +8.1 mm a
// frame for the length of the run, with no velocity change to show for any of it.
//
// The measurement is the one thing a teleport cannot survive: a frame's
// displacement must be what the velocity at the START of that frame said. The
// floor is flat and level, so gravity contributes nothing along x and the whole
// of the x motion is the roll. By the spent roll the residual is the contact
// damp's 1% of a step (about 0.5 mm); by the roll being written it is the
// ripple's own 8.6 mm, which is the gap the bar sits in.
//
// This is deliberately NOT a bar on how far the ball gets. Both phases roll the
// ball at the same average rate, and the per-frame distances are the same two
// numbers in a different order, so every position-shaped measurement reads the
// same on both - which is most of why this survived as long as it did.
// ---------------------------------------------------------------------------
function caseGripRollPhase(sims: Sim[]): ContactResult {
  const sim = new Sim("grip-roll-phase");
  sims.push(sim);
  sim.addStatic(rectShape(12, 1), new Vec2(0, 0.5));
  const ball = new BallPlayer(0.12);
  ball.globalPosition = new Vec2(-4, -0.12);
  sim.world.add(ball);
  ball.kinematicRotation = true;

  // The two spins `ball-roll-wall` actually rippled between, so the case is
  // sized by a measured number rather than a round one.
  const RIPPLE = [25.7028, 21.419];
  ball.angularVelocity = RIPPLE[0]!;

  let worstErr = 0;
  let worstFrame = 0;
  let prevX = ball.globalPosition.x;
  let prevVx = ball.linearVelocity.x;
  sim.step(180, (n) => {
    const moved = ball.globalPosition.x - prevX;
    // Skip the opening frames: the ball is settling onto the floor and taking
    // its first grip, and a re-seeding anchor legitimately moves it.
    if (n > 20) {
      const err = Math.abs(moved - prevVx * DT);
      if (err > worstErr) {
        worstErr = err;
        worstFrame = n;
      }
    }
    prevX = ball.globalPosition.x;
    prevVx = ball.linearVelocity.x;
    ball.kinematicRotation = true;
    ball.angularVelocity = RIPPLE[n % 2]!;
  });

  const travelled = ball.globalPosition.x + 4;
  const good = worstErr < 0.002 && travelled > 5;
  return ok("grip-roll-phase — a gripping ball moves by what its velocity said", good, [
    `${worstErr < 0.002 ? "ok  " : "BAD "} worst step vs its own velocity ${(worstErr * 1000).toFixed(2)}mm` +
      ` @f${worstFrame} (want <2mm; the ripple is 8.6mm)`,
    `${travelled > 5 ? "ok  " : "BAD "} ...and it is still rolling: travelled ${travelled.toFixed(2)}m (want >5)`,
  ]);
}

// ---------------------------------------------------------------------------
// hook-blocked-attaches — the hook anchors to anything the solver stops it on.
//
// A `BallHook` decides for itself, before it moves, whether the step ahead ends
// on a surface. The solver decides afterwards, from a different measurement:
// separation along a contact normal, closed at the normal component of the
// approach, out to `CONTACT_SLOP`. Those two disagree at the margin, and the
// solver always wins, because it runs second. Where it wins, the throw is spent:
// its approach velocity is cancelled and what is left is tangential, so a shot
// aimed dead at a surface skates off along it instead of anchoring, and does so
// while every invariant reports HEALTHY (`session-593f`, `session-1154f`).
//
// The property, and it is the whole point of the case: a hook that the solver
// pushes on must be a hook that anchors. Asserted over a FAN of throws past the
// end of a tilted slab rather than at one hand-placed near-miss, because the
// margin is a sub-millimetre band whose position moves with any change to the
// manifold - a fixed offset would stop straddling it silently, and pass by
// missing the geometry rather than by handling it.
//
// Thrown by a `BallPlayer`, through the frame order the game runs, and that is
// load-bearing rather than tidiness. The backstop is one frame late by
// construction, so what decides whether it ever reads its contact is what else
// happens to the throw in between - and driving a bare hook skips the half of
// the frame where that is decided. `session-401f` is the throw this missed: the
// solver stopped a 12 m/s shot 8.84 mm off an attachable wall (the sweep wanted
// 210.262 mm of a 210.000 mm reach - the `1/cos` shortfall above, at cos
// 0.8616), `deploySpent` read the stopped hook after integrate on that same
// frame and ended the throw, and `attachToBlockingContact` then declined on the
// frame it was written for because the hook was no longer flying. The chain
// dangled at the 1.027 m it had reached, the winch reeled it back in, and every
// invariant reported HEALTHY. Driven bare, the case stayed green throughout.
//
// Two fans, because a block has two endings and the tilt is what picks one. Off
// a steep face the throw keeps most of its speed as tangent, stays a throw, and
// is anchored by the backstop on the frame after; off a shallow one the normal
// impulse is large enough for the friction cone to eat the tangent too, the hook
// stops dead, and `deploySpent` ends the throw on the blocking frame itself.
// Only the second shape is `session-401f`, and a one-tilt fan can hold every
// other part of this property while missing it entirely.
//
// The third fan is the third ending: the CHAIN snagging the scene on the very
// frame the solver blocks the hook. `session-613f` is that throw. The ball was
// travelling right at 4.87 m/s under a rock and threw up past its left face;
// on f355 the solver pushed the hook off the face's top corner with 1.09 N·s,
// still flying at 8.9 m/s, while the ball had moved far enough right that the
// straight chain cut the same rock's two lower corners. `detectSceneCatch`
// answered first and ended the throw at the wrapped 1.44 m, the blocking-
// contact test never ran, and the hook slid down the rock as a dangling tip
// while the ball fell two metres under it - read from the game as a throw
// that should have stuck and did not. Its rock, pieces as the level builds
// them, its thrower's speed and its throw's heading; the fan walks where the
// ball fires from, so it crosses throws whose chain snags before, on and after
// the blocking frame, and only the ones that snag ON it are counted as such.
// ---------------------------------------------------------------------------
function caseHookBlockedAttaches(): ContactResult {
  const slab = (rot: number, y: number) => (world: World) => {
    const body = new StaticBody2D();
    body.globalPosition = new Vec2(0, y);
    body.globalRotation = rot;
    body.setShape(rectShape(2.4, 0.8));
    world.add(body);
  };
  const SESSION_613F_ROCK = [
    [[31.4, 5.75], [31.3, 5.65], [31.15, 5.45], [31.15, 5.2], [31.2, 4.9], [31.35, 4.95], [31.85, 5.4], [31.8, 5.55], [31.6, 5.75]],
    [[31.4, 4.2], [31.55, 3.55], [31.65, 3.35], [31.5, 4.05], [31.35, 4.6]],
    [[31.35, 4.6], [31.5, 4.05], [31.5, 4.45]],
    [[31.35, 4.6], [31.5, 4.45], [31.35, 4.95], [31.2, 4.9]],
  ];
  const rock = (world: World) => {
    const body = new StaticBody2D();
    for (const piece of SESSION_613F_ROCK) {
      const made = polyShapeCentred(piece.map(([x, y]) => new Vec2(x!, y!)));
      body.addShape(made.shape, made.offset);
    }
    world.add(body);
  };
  // `session-613f`'s heading: 17.5° right of straight up, the way the hook
  // actually flew (the facing had not finished turning onto the cursor).
  const UP_RIGHT = new Vec2(0.3007, -0.9537);
  const FANS = [
    // The hanging plank of `session-1154f`, pinned: a 2.4 x 0.8 slab at 60°,
    // thrown at from above so the fan crosses its end face, its corner, and
    // clean misses past it. A hit here is glancing: the throw survives it.
    { build: slab(1.05, -2), y: 0, aim: new Vec2(0, -1), vx: 0, offsets: 240, from: -0.35, to: 0.15 },
    // `session-401f`'s wall: a face ~30° off the throw, where the block kills
    // the shot outright. The fan is 1200 wide because what it is hunting is the
    // ~1.6 mm of path the sweep's reach under-covers, once per 200 mm step.
    { build: slab(0.52, -1.6), y: 0, aim: new Vec2(0, -1), vx: 0, offsets: 1200, from: -0.7, to: 0.6 },
    // `session-613f`'s rock: the ball fired from 30.72, 6.52 at 4.87 m/s.
    { build: rock, y: 6.52, aim: UP_RIGHT, vx: 4.87, offsets: 400, from: 30.4, to: 30.9 },
  ];

  let blocked = 0;
  let spentOnBlock = 0;
  let caughtOnBlock = 0;
  let unattached = 0;
  let firstBad = "";
  let throws = 0;
  for (const fan of FANS) {
    for (let i = 0; i < fan.offsets; i++) {
      throws++;
      const x = fan.from + ((fan.to - fan.from) * i) / (fan.offsets - 1);
      const world = new World();
      fan.build(world);

      // The thrower sits where the bare hook used to start, and throws: the
      // same fan, now with a deploy behind it. Weightless, and at a steady
      // speed (still, for the slabs), so what varies across the fan is the
      // geometry and nothing else.
      const ball = new BallPlayer(0.12);
      ball.globalPosition = new Vec2(x, fan.y);
      ball.linearVelocity = new Vec2(fan.vx, 0);
      ball.gravityScale = 0;
      ball.spawnBody = (b) => world.add(b);
      world.add(ball);

      let attached = false;
      let watched: BallHook | null = null;
      let pushedAt = -1;
      let atMaxWhenPushed = false;
      let stoppedDead = false;
      let caught = false;
      for (let f = 0; f < 20 && !attached; f++) {
        const input = emptyFrameInput();
        input.mouseWorldPosition = ball.globalPosition.add(fan.aim);
        input.fire = { held: true, pressed: f === 0, released: false };
        ball.resolveInput(input);
        ball.sceneBodies = world.bodies;
        const hook = ball.hookInFlight;
        if (hook !== null && hook !== watched) {
          watched = hook;
          hook.registerAttachmentCallback(() => {
            attached = true;
          });
        }
        hook?.physicsStep(DT);
        if (attached) break;
        world.integrate(DT);
        if (hook !== null && ball.hookInFlight === hook && pushedAt < 0) {
          const pushed = world.frameContacts.some(
            (c) => (c.a === hook || c.b === hook) && c.normalImpulse > 0,
          );
          if (pushed) {
            pushedAt = f;
            // Which kind of block this was, read where `deploySpent` reads it -
            // off the hook's own motion after integrate, before anything has
            // converted the throw. A property of the HIT, so it goes on saying
            // what the fan covers whatever the throw then ends as.
            stoppedDead = hook.linearVelocity.length() < BallPlayer.DEPLOY_MIN_SPEED;
            // The chain ending the throw is a different question, and one the
            // backstop is deliberately not allowed to answer: an anchor past
            // the chain's own reach is the dishonest forgiveness
            // `hook-mouth-band` keeps out. Not this case's business.
            atMaxWhenPushed =
              (ball.chain?.getCurrentLength() ?? 0) > BallPlayer.CHAIN_MAX_LENGTH - 0.02;
          }
        }
        ball.checkChainReach(world.bodies);
        // Whether the chain snagged on the blocking frame, read off the path
        // the reach check left: `detectSceneCatch` keeps its wrap nodes exactly
        // when it caught, and an attach re-wraps the same corners, so this says
        // the same thing whichever of the two answered.
        if (pushedAt === f) caught = ball.chain?.wraps.some((w) => w.contact.obj !== ball) ?? false;
        // The sweep anchors on the frame of contact, a spent throw on that same
        // frame's reach check, and the backstop on the frame after: one more
        // frame is all any of them may take.
        if (pushedAt >= 0 && f > pushedAt) break;
      }

      if (pushedAt < 0 || atMaxWhenPushed) continue;
      blocked++;
      if (stoppedDead) spentOnBlock++;
      if (caught) caughtOnBlock++;
      if (!attached) {
        unattached++;
        if (!firstBad) firstBad = `fan ${FANS.indexOf(fan) + 1} x=${x.toFixed(4)} f${pushedAt + 1}${caught ? " caught" : ""}`;
      }
    }
  }

  // A fan that never gets blocked would pass the check above by testing nothing,
  // and one that is never blocked to a STANDSTILL passes it while testing only
  // half of it - which is how this case watched `session-401f` go by. The same
  // holds for a block on the frame the chain snags, `session-613f`.
  const enough = blocked >= 10;
  const bothKinds = spentOnBlock >= 3 && blocked - spentOnBlock >= 3;
  const snagged = caughtOnBlock >= 3;
  const good = unattached === 0;
  return ok(
    "hook-blocked-attaches — a hook the solver pushes on is a hook that anchors",
    good && enough && bothKinds && snagged,
    [
      `${good ? "ok  " : "BAD "} ${unattached} of ${blocked} blocked throws failed to anchor` +
        `${firstBad ? ` (first at ${firstBad})` : ""} (want 0)`,
      `${enough ? "ok  " : "BAD "} ${blocked} of ${throws} throws were blocked at all (want >=10)`,
      `${bothKinds ? "ok  " : "BAD "} ${spentOnBlock} of those stopped the throw dead and` +
        ` ${blocked - spentOnBlock} left it flying (want >=3 of each)`,
      `${snagged ? "ok  " : "BAD "} ${caughtOnBlock} were blocked on the frame the chain snagged the scene (want >=3)`,
    ],
  );
}

// ---------------------------------------------------------------------------
// chain-out — the flight ends where the chain runs out, not a phase later.
//
// The hook's step used to be swept uncapped, with the length check a phase
// behind (checkChainReach, after World.integrate): a hook whose chain snapped
// taut a fraction into the frame still flew the whole step first, interacted
// with whatever stood in the uncappable remainder at full throw speed, and was
// only then pulled back and stripped. `session-339f` is the failure: 0.27 mm
// of payout left at the top of the frame, a hook-proof wall 86 mm along it —
// the hook crossed the step, bounced off a wall the chain forbids it from
// reaching, and the jerk then preserved the bounce's tangential remainder as a
// 4.4 m/s sideways whip. Read from the game: a hook that should stop dead at
// full stretch instead rebounds hard, near-perpendicular off the wall.
//
// The property: a surface past the chain's reach might as well not exist. The
// hook converts to the dangling tip at the exact sub-frame point the wrapped
// path reaches CHAIN_MAX_LENGTH, with only the jerk's tangential remainder —
// which for a straight throw is nothing. And the cap must change nothing
// inside the reach: an attachable surface short of full stretch still anchors,
// and a hook-proof one still bounces.
//
// Driven through the real deploy wiring (resolveInput → shoot), in BallLevel's
// frame order, because the bug WAS an ordering: hook flight, then integrate,
// then the length check.
// ---------------------------------------------------------------------------
function caseChainOut(): ContactResult {
  const REACH = BallPlayer.CHAIN_MAX_LENGTH; // rim to the HINGE, straight up
  // The manacle's own body, which is the whole of an attach's forgiveness
  // (`deployLimit`): the mouth leads the hinge the chain is budgeted to by
  // this much, and it is the mouth that bites or bounces. Derived rather than
  // written down: this case is ABOUT the reach the hook's body buys, so a
  // literal here is a second opinion on the cuff's size that goes stale the
  // moment the drawn manacle changes (it did — 20 mm to 53.5 mm, and every gap
  // below was picked against the old figure; then the disc became a bar).
  const MOUTH = MANACLE_MOUTH;
  // `throwUp`'s gap is to the FACE, and the throw is budgeted to the HINGE, so
  // both halves of this case are measured the mouth's lead apart:
  //
  //   BOUNCE  — the mouth touches the face, so a hook-proof wall is out of the
  //             flight's way once it stands the mouth's lead past full stretch.
  //   ATTACH  — the mouth may touch a face out to the same lead past full
  //             stretch and the cuff then bites it, so an attachable face is in
  //             range out to exactly that far - and the anchored path, to the
  //             hinge one ring radius proud of the face, is bounded by
  //             `CHAIN_MAX_LENGTH + MANACLE_REACH`.
  //
  // Both were written as literals against a 20 mm cuff (50 mm cleared both
  // bands); at 53.5 mm the same 50 mm is inside both, so the wall was bounced
  // off before chain-out and the "out of range" ceiling was legitimately caught.
  const BOUNCE_CLEAR = MOUTH + 0.03;
  const FACE_BAND = MOUTH;
  const ATTACH_CLEAR = FACE_BAND + 0.03;

  // Throw straight up at a ceiling slab whose underside sits `faceGap` beyond
  // (positive) or short of (negative) the chain's full stretch.
  const throwUp = (
    faceGap: number,
    impermeable: boolean,
  ): { maxSpan: number; jerkSpeed: number; attached: boolean; hookGone: boolean } => {
    const world = new World();
    const floor = new StaticBody2D();
    floor.globalPosition = new Vec2(0, 0.5);
    floor.setShape(rectShape(4, 1));
    world.add(floor);

    const ball = new BallPlayer(0.12);
    ball.globalPosition = new Vec2(0, -0.12);
    ball.spawnBody = (b) => world.add(b);
    world.add(ball);

    const rim = ball.globalPosition.add(new Vec2(0, -0.12));
    const faceY = rim.y - REACH - faceGap;
    const ceiling = new StaticBody2D();
    ceiling.globalPosition = new Vec2(0, faceY - 0.5);
    ceiling.setShape(rectShape(4, 1));
    ceiling.primaryShape().impermeable = impermeable;
    world.add(ceiling);

    let maxSpan = 0;
    let jerkSpeed = Number.NaN;
    for (let f = 0; f < 40; f++) {
      const input = emptyFrameInput();
      // Aim point at the ball's centre means "not aiming": rotation stays 0
      // and the loop faces straight up.
      input.mouseWorldPosition = ball.globalPosition;
      input.fire = { held: true, pressed: f === 0, released: false };
      ball.resolveInput(input);
      ball.sceneBodies = world.bodies;
      const hook = world.bodies.find((b): b is BallHook => b instanceof BallHook);
      const inFlight = hook !== undefined && !ball.chainAnchored;
      hook?.physicsStep(DT);
      // The deploy ending inside physicsStep is the jerk landing: what is left
      // is the throw's tangential remainder, read before integrate can add
      // gravity's own step to it.
      if (hook && inFlight && ball.chainAnchored && Number.isNaN(jerkSpeed)) {
        jerkSpeed = hook.linearVelocity.length();
      }
      world.integrate(DT);
      ball.checkChainReach(world.bodies);
      if (hook && !hook.removed) {
        // To the hinge: the chain's end, and what the budget is measured to.
        const span = ball.globalPosition.add(new Vec2(0, -0.12)).distanceTo(hook.hinge);
        if (span > maxSpan) maxSpan = span;
      }
    }
    const attached = ball.chain !== null && !(ball.chain.end.contact.obj instanceof BallHook);
    const hookGone = !world.bodies.some((b) => b instanceof BallHook);
    return { maxSpan, jerkSpeed, attached, hookGone };
  };

  // A hook-proof wall past everything the hook's own body can touch: the chain
  // runs out first, so the wall is never reached and the jerk leaves (next to)
  // nothing. It has to clear the CUFF and not just the chain — placed inside a
  // radius of full stretch the rim reaches the wall a hair BEFORE chain-out,
  // which is a legitimate bounce and not this case at all (it is what the 50 mm
  // this was written at became when the manacle grew to 53.5 mm: the throw
  // bounced at 1.7965 m, never converted, and the jerk was never measured).
  const past = throwUp(BOUNCE_CLEAR, true);
  const stopped = !past.attached && past.maxSpan < REACH + 0.005;
  const dead = past.jerkSpeed < 0.1;
  // The same wall short of full stretch: the cap must not eat a real bounce —
  // the hook reaches the face (span well past the bounce seat) and deflects.
  // The bounce seats the cuff with its mouth on the face, so the span the
  // hinge reaches is the face's own distance less the mouth's lead.
  const proofNear = throwUp(-0.1, true);
  const bounced = !proofNear.attached && proofNear.maxSpan > REACH - 0.1 - MOUTH - 0.01;
  // An attachable ceiling short of full stretch still anchors, and the attach
  // consumes the hook body.
  const near = throwUp(-0.1, false);
  const anchors = near.attached && near.hookGone;
  // An attachable ceiling whose face stands just inside the band still anchors:
  // that is the whole of an attach's forgiveness (see `deployLimit`), the
  // hook's own body and no range beyond it, and the chain-out cap must not eat
  // it. Just inside rather than exactly at the edge, since the edge itself is a
  // tie the contact arithmetic decides.
  const tolBand = throwUp(FACE_BAND - 0.005, false);
  const forgiving = tolBand.attached && tolBand.hookGone;
  // And past the band it does NOT anchor, though the same ceiling a few
  // centimetres nearer does. This is the honest-reach half, and it is what the
  // player is owed: the tip stops at CHAIN_MAX_LENGTH in plain sight, so a
  // surface visibly past that plus the manacle drawn on the end of it is out of
  // range for an attach as well.
  // `ATTACH_SNAP_TOLERANCE` used to buy 0.2 m here, several times this distance,
  // and made a wall the chain cannot reach catch about half the throws aimed
  // at it (`session-366f`).
  const tooFar = throwUp(ATTACH_CLEAR, false);
  const honest = !tooFar.attached;

  const mm = (m: number): string => (m * 1000).toFixed(0);
  const passed = stopped && dead && bounced && anchors && forgiving && honest;
  return ok("chain-out — the flight ends where the chain runs out, not a phase later", passed, [
    `${stopped ? "ok  " : "BAD "} wall ${mm(BOUNCE_CLEAR)}mm past full stretch: max span ${(past.maxSpan * 1000).toFixed(1)}mm` +
      ` (want <=${(REACH * 1000 + 5).toFixed(0)}mm, never reaches the wall)`,
    `${dead ? "ok  " : "BAD "} jerk leaves ${Number.isNaN(past.jerkSpeed) ? "no conversion" : `${past.jerkSpeed.toFixed(3)} m/s`}` +
      ` on the chain-out frame (want <0.1)`,
    `${bounced ? "ok  " : "BAD "} hook-proof wall inside reach still bounces (hinge span ${(proofNear.maxSpan * 1000).toFixed(1)}mm,` +
      ` want >${mm(REACH - 0.1 - MOUTH - 0.01)}mm)`,
    `${anchors ? "ok  " : "BAD "} attachable ceiling inside reach still anchors${near.attached ? "" : " — TURNED AWAY"}`,
    `${forgiving ? "ok  " : "BAD "} attachable ceiling ${mm(FACE_BAND - 0.005)}mm past full stretch (inside the ${mm(FACE_BAND)}mm face band)` +
      ` still anchors${tolBand.attached ? "" : " — STOPPED SHORT"}`,
    `${honest ? "ok  " : "BAD "} attachable ceiling ${mm(ATTACH_CLEAR)}mm past full stretch does NOT anchor${tooFar.attached ? " — REACHED PAST THE VISIBLE END" : ""}`,
  ]);
}

// ---------------------------------------------------------------------------
// hook-mouth-band — an attach's forgiveness is the cuff's own mouth, wherever
// the chain runs out.
//
// The chain is budgeted to the HINGE, and the mouth leads it by `MANACLE_MOUTH`
// - so a face the mouth can touch with the hinge at full stretch is bitten, and
// one a hair further is not, on whatever frame the chain happens to run out.
// That used to be a separate band swept from the chain-out point, because the
// flight sweep only covered it on a step that BEGAN at full stretch and
// `CHAIN_MAX_LENGTH / (HOOK_SPEED * dt)` = 1.8 / 0.2 is exactly 9, so every
// straight throw from a stationary player arrived at chain-out on a frame
// boundary and a few ULP decided whether it was forgiven (`session-1017f`, 17
// throws at one target: 8 stuck, 9 dangled). The bar carries its reach in its
// own shape now, inside the one sweep, so the frame alignment has nothing left
// to decide - and this case seeds the last step so the chain runs out INSIDE it
// rather than at its boundary, which is the alignment the old band existed for.
// ---------------------------------------------------------------------------
function caseHookSnapBand(): ContactResult {
  const REACH = BallPlayer.CHAIN_MAX_LENGTH;
  // The mouth's lead over the hinge — the width of the band being tested — read
  // from the cuff rather than written down, since a literal here is a second
  // opinion on the hook's size and the two have already come apart once.
  const MOUTH = MANACLE_MOUTH;
  // The two placements: a hair inside the mouth's reach at chain-out, and a
  // hair outside it. Both are measured from the band's own edge so they cannot
  // drift away from it.
  const IN = -0.005;
  const OUT = 0.001;
  // Where the HINGE starts the last flight step: near enough to full stretch
  // that the chain runs out inside it.
  const SEED = 1.6005;

  // `gap` is how far past the mouth's reach at chain-out the ceiling's face
  // stands (negative: inside it).
  const throwAt = (gap: number): { attached: boolean; chainKept: boolean; path: number; t: number } => {
    const world = new World();
    const ball = new BallPlayer(0.12);
    ball.globalPosition = new Vec2(0, 0);
    ball.gravityScale = 0;
    ball.spawnBody = (b) => world.add(b);
    world.add(ball);
    const rim = ball.globalPosition.add(new Vec2(0, -0.12));
    const ceiling = new StaticBody2D();
    ceiling.globalPosition = new Vec2(0, rim.y - REACH - MOUTH - gap - 0.5);
    ceiling.setShape(rectShape(4, 1));
    world.add(ceiling);

    const input = emptyFrameInput();
    // Aim point at the ball's centre means "not aiming": the loop faces up.
    input.mouseWorldPosition = ball.globalPosition;
    input.fire = { held: true, pressed: true, released: false };
    ball.resolveInput(input);
    ball.sceneBodies = world.bodies;
    const hook = world.bodies.find((b): b is BallHook => b instanceof BallHook);
    if (!hook) return { attached: false, chainKept: false, path: Number.NaN, t: Number.NaN };
    // Seat the HINGE at the seed; the body sits a hinge's offset behind it.
    hook.globalPosition = rim.add(new Vec2(0, -SEED)).sub(hook.hingeOffset());
    hook.linearVelocity = new Vec2(0, -BallPlayer.HOOK_SPEED);
    const limit = hook.deployLimit?.() ?? null;
    const t = limit
      ? BallHook.chainOutTime(hook.hinge, hook.linearVelocity.mul(DT), limit.prev, limit.allowance)
      : Number.NaN;
    hook.physicsStep(DT);
    const chain = ball.chain;
    return {
      attached: chain !== null && !(chain.end.contact.obj instanceof BallHook),
      chainKept: chain !== null,
      path: chain ? chain.getCurrentLength() : Number.NaN,
      t,
    };
  };

  const inBand = throwAt(IN);
  const past = throwAt(OUT);
  // The chain runs out inside the seeded step, which is the whole point of the
  // rig: a step that BEGINS at chain-out is the case that always worked.
  const midStep = inBand.t > 0.9 && inBand.t <= 1;
  const forgiven = inBand.attached;
  // ...and not a millimetre more than the hook's own body.
  const honest = !past.attached && past.chainKept;
  // The anchor is the hinge, one ring radius proud of the face the mouth
  // touched, so the path may reach REACH + MANACLE_REACH — and must not trip
  // the attach callback's snap backstop, which drops the whole chain
  // (`session-1355f` read from the game as the chain retracting itself while
  // deploy was held).
  const bounded = inBand.chainKept && inBand.path <= REACH + MANACLE_REACH + 1e-6;

  const passed = midStep && forgiven && honest && bounded;
  return ok("hook-mouth-band — an attach's forgiveness is the cuff's own mouth, wherever the chain runs out", passed, [
    `${midStep ? "ok  " : "BAD "} chain runs out at t=${inBand.t.toFixed(4)} of the seeded step (want 0.9-1.0)`,
    `${forgiven ? "ok  " : "BAD "} ceiling ${((MOUTH + IN) * 1000).toFixed(0)}mm past full stretch anchors (inside the ${(MOUTH * 1000).toFixed(0)}mm mouth)${inBand.attached ? "" : " — STOPPED SHORT"}`,
    `${honest ? "ok  " : "BAD "} ceiling ${((MOUTH + OUT) * 1000).toFixed(0)}mm past full stretch does not${past.attached ? " — REACHED PAST THE HOOK'S OWN BODY" : ""}`,
    `${bounded ? "ok  " : "BAD "} anchored path ${(inBand.path * 1000).toFixed(1)}mm, chain kept` +
      ` (want <=${((REACH + MANACLE_REACH) * 1000).toFixed(0)}mm and never dropped)`,
  ]);
}

// ---------------------------------------------------------------------------
// dangling-landing-grip - a ball holding a dangling chain lands as a free ball.
//
// `session-372f` (2026-11-09): a missed throw's chain dangling, the ball landed
// moving at 2.9 m/s and skidded 1.3 m along the floor, read as the ball losing
// its friction whenever the hook was out. Since `b6cc767` (2026-10-19) a
// dangling chain made the ball a body of the chain's island, and the island's
// contact rows treat a motor-driven spin as no drive at all (`spinSlipOf`
// reads a kinematic one only): the floor could brake the ball at its sliding
// friction and could not turn the slide into a roll, where the world's own
// solve, a free ball's, catches the spin on landing. A dangling tip is a
// chain the ball is holding rather than one holding it, and the row already
// treats the ball as an infinite mass it only reads, so the island no longer
// holds the ball while the chain dangles (`BallChainRow.sync`).
//
// The rig: the ball launched left at 2.9 m/s from 40 cm over a flat floor with
// the cursor up and to its right, run with the chain thrown and without. The
// claim is the comparison, not a distance: with the chain out the ball stops
// within half again the free ball's slide (0.73 m against 0.19 at `196d312`;
// 0.045 against 0.12 before `b6cc767`).
// ---------------------------------------------------------------------------
function caseDanglingLandingGrip(): ContactResult {
  const slide = (throwIt: boolean): { slid: number; chainOut: boolean } => {
    const data = scaleLevelData(
      {
        player: { x: 0, y: 0, radius: 12 },
        bodies: [{ kind: "static", x: 0, y: 60, rot: 0, shape: { kind: "rect", w: 3000, h: 40 }, friction: 1 }],
      } as RawLevelData,
      1,
    );
    const level = new BallLevel(data);
    const ball = level.ball;
    let prev = emptyFrameInput();
    let landedX: number | null = null;
    for (let f = 1; f <= 150; f++) {
      if (f === 1) ball.linearVelocity = new Vec2(-2.9, 0);
      const input: FrameInput = {
        ...emptyFrameInput(),
        mouseWorldPosition: ball.globalPosition.add(new Vec2(1.5, -0.6)),
        fire: button(throwIt && f >= 2, prev.fire),
      };
      prev = input;
      level.physicsProcess(input, DT);
      // On the floor: the ball's centre a radius over the floor's top.
      if (landedX === null && ball.globalPosition.y > 0.215) landedX = ball.globalPosition.x;
    }
    return { slid: landedX === null ? NaN : landedX - ball.globalPosition.x, chainOut: ball.chain !== null };
  };
  const free = slide(false);
  const held = slide(true);
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  check(`the thrown run really has its chain out at the end (${held.chainOut})`, held.chainOut && !free.chainOut);
  check(
    `with the chain dangling the ball stops within half again the free ball's slide (${held.slid.toFixed(3)} m against ${free.slid.toFixed(3)} m)`,
    Number.isFinite(held.slid) && Number.isFinite(free.slid) && held.slid <= 1.5 * free.slid,
  );
  return ok("dangling-landing-grip - a ball holding a dangling chain lands as a free ball", passed, details);
}

// ---------------------------------------------------------------------------
// attach-keeps-length — anchoring a SLACK chain keeps the chain's length.
//
// A missed throw dangles the tip at the full deployed length, and a dangling
// tip anchors to the first surface it touches — usually the floor right next
// to the ball, at a wrap path a fraction of what was deployed. The attach
// callback used to rebase `maxRopeLength` to that as-anchored path length,
// which silently retracted the difference: a chain that had reached its full
// 1.8 m and then brushed the ground snapped to a 0.5 m line on the attach
// frame (session-161f). Invisible while the renderer drew straight spans
// anyway — the slack drape (`SlackChain`) is what made it a visible teleport —
// and invisible to every invariant, since a chain SHRINKING violates nothing:
// `rope-grew` measures growth, and a satisfied inequality constraint moves no
// body. Hence a case, not a bundle.
//
// The claim is two-sided: the length survives the attach (may only GROW, by
// the snap tolerance's overshoot — never shrink), and the case genuinely
// exercises the slack form of it (the anchored path is well UNDER the length,
// or the assertion is vacuous).
// ---------------------------------------------------------------------------
function caseChainAttachKeepsLength(): ContactResult {
  const data = scaleLevelData(
    {
      player: { x: 0, y: 0, radius: 12 },
      bodies: [
        {
          kind: "static",
          x: 0,
          y: 50,
          rot: 0,
          shape: { kind: "rect", w: 400, h: 40 },
          friction: 1,
        },
      ],
    },
    1,
  );
  const level = new BallLevel(data);
  let prev = emptyFrameInput();
  // Up and a little to the side, nothing to hit: chain out to the full 1.8 m,
  // tip falls back beside the ball and lands on the floor, where the probe
  // anchors it. Straight up it fell back onto the ball, through which it
  // passed until the dangling cuff and the ball collided (`BallPlayer.dangle`,
  // 2026-11-09); now it rests on top, a bar on a circle being a stable rest.
  let lengthBeforeAttach = Number.NaN;
  let attachFrame = 0;
  let anchoredPath = Number.NaN;
  for (let f = 1; f <= 360 && attachFrame === 0; f++) {
    const input: FrameInput = {
      ...emptyFrameInput(),
      // Aimed for the throw, then at the ball's centre, which means "not
      // aiming": the loop stays where the throw left it.
      mouseWorldPosition: f <= 6 ? level.ball.globalPosition.add(new Vec2(0.25, -1)) : level.ball.globalPosition,
      fire: button(f > 5, prev.fire),
    };
    prev = input;
    const chain = level.ball.chain;
    if (chain) lengthBeforeAttach = chain.maxRopeLength;
    level.physicsProcess(input, DT);
    const after = level.ball.chain;
    if (after && !(after.end.contact.obj instanceof BallHook)) {
      attachFrame = f;
      anchoredPath = after.getCurrentLength();
    }
  }
  const chain = level.ball.chain!;
  const details = [
    `attached @f${attachFrame} pathLength=${anchoredPath.toFixed(3)} m`,
    `maxRopeLength before attach ${lengthBeforeAttach.toFixed(3)} m, after ${chain.maxRopeLength.toFixed(3)} m`,
  ];
  const attached = attachFrame > 0;
  // The scenario must be the slack one: anchored at well under the length.
  const slackAtAnchor = attached && anchoredPath < lengthBeforeAttach - 0.5;
  // The length survives the attach exactly (nothing here reaches the snap
  // tolerance's legitimate growth, so equal means equal).
  const kept = attached && Math.abs(chain.maxRopeLength - lengthBeforeAttach) < 1e-9;
  details.push(`attached=${attached} slackAtAnchor=${slackAtAnchor} kept=${kept}`);
  return {
    name: "attach-keeps-length",
    passed: attached && slackAtAnchor && kept,
    details,
  };
}

// ---------------------------------------------------------------------------
// spawn-hang — a spawn that starts the run ON ITS ANCHOR.
//
// `SpawnData.hang` throws the chain straight up at build (see
// `BallPlayer.anchorOverhead`), and this asserts the three halves of it that
// the playtests cannot: the flag surviving the two trips a level file makes,
// and the throw finding nothing.
//
// The FORMAT half is not ceremony. The flag rides in the file beside numbers
// that are scaled px -> m, and it is neither a length nor a ratio; and the
// editor rewrites the whole file every 750 ms a level is open, so a field its
// model does not carry is deleted from disk before anyone notices it was read -
// which is the trap the environment block's comment names and the one the rail
// and viscous suites each check for their own flag.
//
// The BUILD half is the dead hang the level opens on, asserted at the length
// the ball was authored to hang at rather than at one the first frame settled
// to: the anchor is older than the first frame (`BallLevel` arms `endWasFixed`
// for it), so nothing sags, nothing lengthens, and nothing has to settle.
//
// The NOTHING half is both ways a throw comes home empty - a ceiling out of the
// chain's reach and one made of hook-proof steel - and the assertion is that
// neither leaves a chain behind. A throw that finds nothing ends as the
// dangling tip, and a spawn wearing 1.8 m of chain hanging in the air is not a
// state any level means to author.
// ---------------------------------------------------------------------------
function caseSpawnHang(): ContactResult {
  const arena = (ceilingY: number, impermeable = false): RawLevelData => ({
    player: { x: 0, y: 0, radius: 8, hang: true },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: ceilingY,
        rot: 0,
        objects: [
          {
            type: "collision",
            x: 0,
            y: 0,
            shape: { kind: "rect", w: 400, h: 40 },
            ...(impermeable ? { impermeable: true } : {}),
          },
        ],
        friction: 1,
      },
    ],
  });
  const details: string[] = [];

  // --- the format ---------------------------------------------------------
  const scaled = scaleLevelData(arena(-185), PX);
  const carried = scaled.player.hang === true;
  const notMinted = scaleLevelData({ player: { x: 0, y: 0, radius: 8 }, bodies: [] }, PX).player.hang === undefined;
  details.push(`scaleLevelData: carried=${carried} absent stays absent=${notMinted}`);
  const roundTrip = modelToFlatDisk(modelFromDisk(arena(-185))).player.hang === true;
  const roundTripClean =
    modelToFlatDisk(modelFromDisk({ player: { x: 0, y: 0, radius: 8 }, bodies: [] })).player.hang === undefined;
  details.push(`editor round trip: kept=${roundTrip} absent stays absent=${roundTripClean}`);

  // --- the hang -----------------------------------------------------------
  const level = new BallLevel(arena(-185));
  const ball = level.ball;
  const chain = ball.chain;
  const spawn = new Vec2(0, 0);
  const attached = ball.chainAttached;
  const bornLength = chain?.maxRopeLength ?? Number.NaN;
  let drift = 0;
  let maxSpeed = 0;
  for (let f = 1; f <= 180; f++) {
    level.physicsProcess(
      // The ball's own centre is "not aiming", so the loop is left to the
      // chain rather than steered at the world origin.
      { ...emptyFrameInput(), mouseWorldPosition: ball.globalPosition },
      DT,
    );
    drift = Math.max(drift, ball.globalPosition.distanceTo(spawn));
    maxSpeed = Math.max(maxSpeed, ball.linearVelocity.length());
  }
  const grew = (ball.chain?.maxRopeLength ?? Number.NaN) - bornLength;
  details.push(
    `hang: attached=${attached} length=${bornLength.toFixed(4)} m, after 180f drift=${drift.toFixed(5)} m ` +
      `maxSpeed=${maxSpeed.toFixed(5)} m/s growth=${grew.toFixed(5)} m`,
  );
  // A chain in the plumb of a flat ceiling holds the authored pose: this is
  // the spawn-at-rest statement, not a settling tolerance. Nothing moves and
  // nothing grows; the one thing the pose gives is the chain's own stretch
  // under the weight, since the chain is a row of the island, a soft
  // constraint at `TieTuning.hertz`, and a soft constraint carrying a load
  // stands `C = λ·w / (h·ω²)` over, which for `λ = m·g·h` is `g / ω²`
  // whatever the damping ratio (69 µm at 60 Hz; the positional phase held
  // it at zero).
  const omega = 2 * Math.PI * TieTuning.hertz;
  const stretch = GRAVITY.length() / (omega * omega);
  const hangs = attached && drift < stretch * 1.001 && maxSpeed < 1e-9 && Math.abs(grew) < 1e-9;
  details.push(`hang: the row's stretch under the weight, g/ω² = ${(stretch * 1e6).toFixed(2)} µm`);

  // --- the first press re-throws it ---------------------------------------
  //
  // The spawn chain is one the player never threw, so a press lands on a chain
  // that is already there: under hold-to-keep nothing answered it and only the
  // RELEASE spoke, which reads from the game as the first click detaching the
  // chain the player is hanging from. A press re-throws instead (the toggle
  // grip's own meaning - see `resolveInput`), so what the click leaves is a
  // NEW chain going where the aim points, not an empty hand.
  const spawnChain = ball.chain;
  let prev = emptyFrameInput();
  // Aim off to one side, so a re-throw is distinguishable from the chain that
  // was hanging straight up.
  const aimAt = ball.globalPosition.add(new Vec2(1, -1));
  for (let f = 1; f <= 30; f++) {
    const input: FrameInput = {
      ...emptyFrameInput(),
      mouseWorldPosition: aimAt,
      fire: button(f >= 10, prev.fire),
    };
    prev = input;
    level.physicsProcess(input, DT);
  }
  const rethrown = ball.chain !== null && ball.chain !== spawnChain;
  details.push(
    `first press: chain=${ball.chain === null ? "dropped" : ball.chain === spawnChain ? "the spawn chain, untouched" : "re-thrown"}`,
  );

  // --- nothing to hang from -----------------------------------------------
  // 3 m up, against a 1.8 m chain.
  const far = new BallLevel(arena(-320));
  const farChain = far.ball.chain === null;
  // In reach, but steel: the cuff is deflected rather than biting.
  const steel = new BallLevel(arena(-185, true));
  const steelChain = steel.ball.chain === null;
  details.push(`out of reach: chain=${far.ball.chain === null ? "none" : "left behind"}`);
  details.push(`hook-proof: chain=${steel.ball.chain === null ? "none" : "left behind"}`);

  return {
    name: "spawn-hang",
    passed:
      carried && notMinted && roundTrip && roundTripClean && hangs && rethrown && farChain && steelChain,
    details,
  };
}

// ---------------------------------------------------------------------------
// hook-rest — the hook is steel, not a puck on ice.
//
// A hook that lands on a hook-proof surface and stays there is held only by
// the contact solver — `bounce()` reflects an arrival and does nothing to a
// resting tip — and with the RigidBody2D friction defaults (0, kept 0 for
// replay compatibility) the only thing resisting its slide was `contactDamp`'s
// exponential coast, which never grips: the tip crept indefinitely across the
// shallowest of slopes and read as sliding on ice. The hook now carries real
// steel coefficients (BallHook's constructor), and this asserts the behaviour
// from both sides: it holds still on a shallow AND a moderate hook-proof
// incline, and it still slides off a steep one — which is what keeps the fix
// from quietly becoming "the hook is glued to whatever it touches".
// ---------------------------------------------------------------------------
function caseHookRest(): ContactResult {
  // Drop a dangling-tip hook a few centimetres onto a hook-proof incline and
  // watch where it goes. The full real path runs — armed probe deflections
  // included — so this is the resting tip as the game has it, minus the chain
  // (whose tension is a force the friction question is not about).
  const restOn = (angleDeg: number): { drift: number; settled: Vec2 } => {
    const world = new World();
    const angle = (angleDeg * Math.PI) / 180;
    const slab = new StaticBody2D();
    slab.globalPosition = new Vec2(0, 0.5);
    slab.globalRotation = angle;
    slab.setShape(rectShape(6, 1));
    slab.primaryShape().impermeable = true;
    world.add(slab);

    const hook = new BallHook();
    // Lying along the slope, half its own thickness plus a few mm above the
    // surface at the slab's centre, so the hook settles rather than arriving
    // with half a metre of fall — or, written as a literal, starting the cuff a
    // couple of centimetres INSIDE the slab. Along the slope because that is how
    // a bar lies on one, and a hook with no chain has nothing else to face.
    const up = new Vec2(0, -1).rotated(angle);
    hook.globalPosition = slab.globalPosition.add(up.mul(0.5 + MANACLE_THICKNESS / 2 + 0.005));
    hook.globalRotation = angle;
    hook.endFlight();
    world.add(hook);

    let settled = hook.globalPosition;
    let drift = 0;
    for (let f = 0; f < 300; f++) {
      hook.physicsStep(DT);
      world.integrate(DT);
      // Three seconds to land and stop; drift is everything after that.
      if (f === 180) settled = hook.globalPosition;
      if (f > 180) {
        drift = Math.max(drift, hook.globalPosition.distanceTo(settled));
      }
    }
    return { drift, settled: hook.globalPosition };
  };

  const shallow = restOn(10);
  const moderate = restOn(25);
  const steep = restOn(50); // past atan(0.6) ≈ 31°: must still slide
  // The hold bars leave room for the position pin's own residual: `PIN_RELAX`
  // removes 0.15 of the along-surface error per frame by design, so a resting
  // body keeps a few mm per second of creep on a steep-ish slope — the same
  // residual every settled crate in this suite carries. What the bars refuse
  // is SLIDING: a hook that breaks away moves metres, not millimetres.
  const details = [
    `10° drift ${(shallow.drift * 1000).toFixed(1)} mm (hold: < 5 mm)`,
    `25° drift ${(moderate.drift * 1000).toFixed(1)} mm (hold: < 10 mm)`,
    `50° drift ${(steep.drift * 1000).toFixed(1)} mm (slide: > 300 mm)`,
  ];
  const passed = shallow.drift < 0.005 && moderate.drift < 0.01 && steep.drift > 0.3;
  return { name: "hook-rest", passed, details };
}

// ---------------------------------------------------------------------------
// chain-out-vs-solver — the chain ends the throw, never World.integrate.
//
// `chain-out` above asserts the race the hook's own sweep can see. This one is
// about the race it cannot: the solver's speculative band is PERPENDICULAR
// reach (separation along the contact normal, out to CONTACT_SLOP), so a
// hook-proof face just past the chain-out point can be beyond every sweep the
// hook makes and still inside what World.integrate acts on. Left that way the
// solver ends the throw its own way — approach velocity killed against the
// face — which on a face oblique to the chain converts the throw\'s radial
// speed into tangential, and the chain-out jerk then faithfully preserves it.
// `session-2504f` is the felt version: a graze bounce first ate the in-flight
// conversion, integrate carried the hook across the chain\'s end, and the
// solver handed a 12 m/s radial throw back as a 6 m/s near-perpendicular whip
// off a wall 6 cm past everything the chain permits.
//
// The property: on the frame the deploy ends, the hook carries only what the
// flight itself earned — nothing for a hook-proof face the chain kept it off.
// Asserted over a fan of face placements past the chain-out point rather than
// one hand-placed near-miss (the band is a centimetre wide and moves with the
// contact arithmetic), and again with a grazing slat before chain-out, which
// is the `session-2504f` shape: the bounce must not eat the conversion.
//
// The thrower FALLS while the hook flies — that is what puts the chain-out at
// a fraction of a frame rather than on a frame boundary, which is where the
// race lives.
// ---------------------------------------------------------------------------
function caseChainOutVsSolver(): ContactResult {
  // Throw straight up from a free-falling ball. `faceQ` places a hook-proof
  // slab whose face (normal 30 deg off the chain, pointing back at the hook)
  // passes through that point; `slat` adds the grazing pre-chain-out slat.
  const N30 = new Vec2(0.5, Math.sqrt(3) / 2);
  // Every distance in this rig is measured from the hook's own EDGE, so the
  // cuff's dimensions set where the fan starts and how deep the slat's graze
  // is. The bar flies with its length along the throw, so what it reaches
  // toward a plane 30 deg off the throw is its half-length along that plane's
  // normal plus its half-thickness across it.
  const EXTENT = MANACLE_REACH * Math.cos(Math.PI / 6) + (MANACLE_THICKNESS / 2) * Math.sin(Math.PI / 6);
  const throwFall = (
    faceQ: Vec2 | null,
    slatAt: Vec2 | null,
  ): { convSpeed: number; attached: boolean; convPos: Vec2 | null; minFaceGap: number; maxVx: number } => {
    const world = new World();
    const ball = new BallPlayer(0.12);
    ball.globalPosition = new Vec2(0, 0);
    ball.spawnBody = (b) => world.add(b);
    world.add(ball);
    if (faceQ) {
      const wall = new StaticBody2D();
      // Rect +y face normal is (-sin rot, cos rot): rot -30 deg gives the
      // (0.5, 0.866) face the fan is about, through `faceQ`.
      wall.globalRotation = -Math.PI / 6;
      wall.globalPosition = faceQ.sub(N30.mul(0.2));
      wall.setShape(rectShape(3, 0.4));
      wall.primaryShape().impermeable = true;
      world.add(wall);
    }
    if (slatAt) {
      // A thin slat converging on the throw line at ~3 deg, its face passing
      // through `slatAt` — placed the bar's half-thickness less 5 mm off the
      // line by the caller, so the rising bar\'s side grazes it by 5 mm whatever
      // the cuff measures. That is the session-2504f bounce. The 0.02 here is
      // the slat's own half-width and nothing to do with the hook.
      const slat = new StaticBody2D();
      slat.globalRotation = 0.05;
      const n = new Vec2(Math.cos(0.05), Math.sin(0.05));
      slat.globalPosition = slatAt.sub(n.mul(0.02));
      slat.setShape(rectShape(0.04, 0.8));
      slat.primaryShape().impermeable = true;
      world.add(slat);
    }

    let convSpeed = Number.NaN;
    let convPos: Vec2 | null = null;
    let minFaceGap = Infinity;
    let maxVx = 0;
    for (let f = 0; f < 30; f++) {
      const input = emptyFrameInput();
      input.mouseWorldPosition = ball.globalPosition;
      input.fire = { held: true, pressed: f === 0, released: false };
      ball.resolveInput(input);
      ball.sceneBodies = world.bodies;
      const hook = world.bodies.find((b): b is BallHook => b instanceof BallHook);
      const inFlight = hook !== undefined && !ball.chainAnchored;
      hook?.physicsStep(DT);
      if (hook && inFlight && ball.chainAnchored && Number.isNaN(convSpeed)) {
        convSpeed = hook.linearVelocity.length();
        convPos = hook.globalPosition;
      }
      world.integrate(DT);
      ball.checkChainReach(world.bodies);
      // The backstop path (how the pre-fix code converts): read the speed the
      // deploy actually ended with, wherever it ended.
      if (hook && inFlight && ball.chainAnchored && Number.isNaN(convSpeed)) {
        convSpeed = hook.linearVelocity.length();
        convPos = hook.globalPosition;
      }
      if (hook && !hook.removed) {
        if (Math.abs(hook.linearVelocity.x) > maxVx && !ball.chainAnchored) {
          maxVx = Math.abs(hook.linearVelocity.x);
        }
        if (faceQ) {
          const gap = hook.globalPosition.sub(faceQ).dot(N30) - EXTENT;
          if (gap < minFaceGap) minFaceGap = gap;
        }
      }
    }
    const attached = ball.chain !== null && !(ball.chain.end.contact.obj instanceof BallHook);
    return { convSpeed, attached, convPos, minFaceGap, maxVx };
  };

  // Where the deploy ends with nothing in the way: the fan is placed past it.
  const base = throwFall(null, null);
  const baseDead = !base.attached && base.convSpeed < 0.1 && base.convPos !== null;
  const P = base.convPos ?? new Vec2(0, -2);

  // Along-path gaps past the chain-out point, measured from where the deploy
  // ends (the hook's CENTRE there). The bar's edge reaches an oblique 30 deg
  // plane `extent / cos 30` before the plane crosses the path, so anything
  // under that is a face the chain genuinely lets the hook touch — a legit
  // bounce, not this case. The fan starts just past it and steps out in 3 mm,
  // derived from the cuff rather than written down: at 20 mm that reach was
  // 23.1 mm and the fan ran 26..38 mm, and every one of those numbers moved
  // when the manacle became 53.5 mm, and again when it became a bar.
  const RIM_REACH = EXTENT / Math.cos(Math.PI / 6);
  const GAPS = [0, 1, 2, 3, 4].map((i) => RIM_REACH + 0.003 + 0.003 * i);
  let worst = 0;
  let contested = 0;
  let anyAttached = false;
  for (const g of GAPS) {
    const r = throwFall(new Vec2(P.x, P.y - g), null);
    if (r.attached) anyAttached = true;
    if (r.convSpeed > worst) worst = r.convSpeed;
    if (r.minFaceGap <= CONTACT_SLOP + 0.002) contested++;
  }
  const fanDead = !anyAttached && worst < 1.0;
  // A fan the hook never gets near is a fan that tests nothing.
  const enough = contested >= 2;

  // The session-2504f shape: graze bounce before chain-out, hook-proof face
  // past it. The bounce may keep its small deflection (the slat genuinely
  // touched the hook) and nothing more.
  // The graze drifts the hook toward the face (the deflection is rightward,
  // the face normal has a rightward component), which brings the contact
  // ~10 mm closer along the path than the open-throw fan sees — so this face
  // sits further out, past even the drifted flight's reach.
  const slatRun = throwFall(
    new Vec2(P.x, P.y - (RIM_REACH + 0.027)),
    new Vec2(-(MANACLE_THICKNESS / 2 - 0.005), P.y + 0.35),
  );
  const grazed = slatRun.maxVx > 0.3;
  const slatDead = !slatRun.attached && slatRun.convSpeed < 1.2;

  const passed = baseDead && fanDead && enough && grazed && slatDead;
  return ok("chain-out-vs-solver — the chain ends the throw, never World.integrate", passed, [
    `${baseDead ? "ok  " : "BAD "} open throw ends dead at chain-out (${base.convSpeed.toFixed(3)} m/s)`,
    `${fanDead ? "ok  " : "BAD "} worst conversion over the fan ${worst.toFixed(2)} m/s (want <1.0${anyAttached ? ", AND ONE ANCHORED TO HOOK-PROOF" : ""})`,
    `${enough ? "ok  " : "BAD "} ${contested} of ${GAPS.length} fan faces inside the solver\'s band (want >=2)`,
    `${grazed ? "ok  " : "BAD "} the slat genuinely grazed the hook (peak |vx| ${slatRun.maxVx.toFixed(2)} m/s in flight)`,
    `${slatDead ? "ok  " : "BAD "} graze-then-chain-out keeps only the graze (${slatRun.convSpeed.toFixed(2)} m/s, want <1.2)`,
  ]);
}

// ---------------------------------------------------------------------------
// deploy-spent - a throw that is going nowhere is over.
//
// A deploy is the hook TRAVELLING OUT. Every other ending had a detector
// already (the chain running out, a snag on scene geometry, a bite), and the
// one that did not was the hook simply stopping: `BallHook.bounce` redirects
// the hook and has never ended the deploy, so a throw that rebounded straight
// back off a hook-proof wall stayed in flight with nothing left to end it -
// the chain cannot run out for a hook coming home, and nothing snags. The hook
// slid down the wall for as long as the button was held, still "deploying".
//
// The rule is read off the hook's own motion (`BallPlayer.deploySpent`), so
// one question covers the rebound, the wedge in a corner and the solver's own
// cancelled approach alike. What it must NOT do is end a throw that is still
// a throw: a glancing rebound keeps most of its speed and goes on paying out
// chain to the end of it, and that half is asserted here beside the other.
// ---------------------------------------------------------------------------
function caseDeploySpent(): ContactResult {
  type WallSpec = { at: Vec2; rot: number; size: [number, number]; proof: boolean };
  type ThrowRun = {
    // The frame the hook stopped being the deploying one, however it ended.
    endFrame: number | null;
    endLen: number;
    // What the hook was doing on the last frame it was still the deploying
    // one, read where `deploySpent` reads it - after integrate, before the
    // conversion, which strips the outward velocity and turns gravity on and
    // so says nothing about the throw that was.
    endSpeed: number;
    endHoming: boolean;
    bounceFrame: number | null;
    attached: boolean;
  };

  // A throw straight out along +x from a ball at the origin, into `walls`.
  const throwInto = (walls: WallSpec[], frames = 30): ThrowRun => {
    const world = new World();
    const ball = new BallPlayer(0.12);
    ball.globalPosition = Vec2.ZERO;
    ball.spawnBody = (b) => world.add(b);
    world.add(ball);
    for (const w of walls) {
      const wall = new StaticBody2D();
      wall.globalRotation = w.rot;
      wall.globalPosition = w.at;
      wall.setShape(rectShape(w.size[0], w.size[1]));
      wall.primaryShape().impermeable = w.proof;
      world.add(wall);
    }
    const out: ThrowRun = {
      endFrame: null,
      endLen: 0,
      endSpeed: 0,
      endHoming: false,
      bounceFrame: null,
      attached: false,
    };
    let watched: BallHook | null = null;
    let frame = 0;
    let speed = 0;
    let homing = false;
    // The deploy can end inside the hook's own step (the chain-out cap) or in
    // the reach check after integrate, so it is read at both.
    const note = (): void => {
      if (out.endFrame !== null || ball.hookInFlight !== null || ball.chain === null) return;
      out.endFrame = frame;
      out.endLen = ball.chain.getCurrentLength();
      out.endSpeed = speed;
      out.endHoming = homing;
    };
    for (; frame < frames; frame++) {
      const input = emptyFrameInput();
      input.mouseWorldPosition = ball.globalPosition.add(new Vec2(1, 0));
      input.fire = { held: true, pressed: frame === 0, released: false };
      ball.resolveInput(input);
      ball.sceneBodies = world.bodies;
      const hook = ball.hookInFlight ?? ball.chainTip;
      if (hook !== null && hook !== watched) {
        watched = hook;
        hook.registerBounceCallback(() => {
          out.bounceFrame ??= frame;
        });
      }
      ball.hookInFlight?.physicsStep(DT);
      note();
      world.integrate(DT);
      const flying = ball.hookInFlight;
      if (flying !== null) {
        speed = flying.linearVelocity.length();
        homing = flying.linearVelocity.dot(ball.globalPosition.sub(flying.hinge)) > 0;
      }
      ball.checkChainReach(world.bodies);
      note();
    }
    out.attached = ball.chain !== null && !(ball.chain.end.contact.obj instanceof BallHook);
    return out;
  };

  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // Nothing in the way: a 12 m/s throw must survive its whole flight and end
  // where it always did, at the chain's own length.
  const open = throwInto([]);
  check(
    `open throw ends at chain-out, f${open.endFrame ?? "never"} len ${open.endLen.toFixed(3)}` +
      ` (want ${BallPlayer.CHAIN_MAX_LENGTH}), still flying at ${open.endSpeed.toFixed(1)} m/s`,
    open.endFrame !== null &&
      Math.abs(open.endLen - BallPlayer.CHAIN_MAX_LENGTH) < 0.01 &&
      open.endSpeed > BallPlayer.HOOK_SPEED - 0.5,
  );

  // Head-on into a hook-proof wall at 1.2 m: the rebound turns the hook back
  // at the player, and the deploy is over on that frame. Before the rule it
  // ran to the end of the rig with the hook sliding down the wall.
  const back = throwInto([{ at: new Vec2(1.2, 0), rot: 0, size: [0.4, 3], proof: true }]);
  check(
    `head-on rebound bounced (f${back.bounceFrame ?? "never"}) and ended the deploy` +
      ` (f${back.endFrame ?? "never"})`,
    back.bounceFrame !== null && back.endFrame !== null && back.endFrame <= back.bounceFrame + 1,
  );
  check(
    `it ended coming home (${back.endSpeed.toFixed(2)} m/s at the player), at the length it` +
      ` reached (${back.endLen.toFixed(3)} m, want 0.5-1.1)`,
    back.endHoming && back.endLen > 0.5 && back.endLen < 1.1,
  );

  // A glancing rebound off a slat 20 degrees to the throw is still a throw:
  // it keeps its speed, keeps paying out, and ends at the chain's length like
  // the open one.
  const graze = throwInto([{ at: new Vec2(0.8, -0.26), rot: 0.35, size: [2.0, 0.1], proof: true }]);
  check(
    `glancing rebound bounced (f${graze.bounceFrame ?? "never"}) and kept deploying` +
      ` to f${graze.endFrame ?? "never"} (want > bounce + 2)`,
    graze.bounceFrame !== null && graze.endFrame !== null && graze.endFrame > graze.bounceFrame + 2,
  );
  check(
    `the glancing throw still reached the chain's length (${graze.endLen.toFixed(3)} m), going out` +
      ` at ${graze.endSpeed.toFixed(1)} m/s`,
    !graze.endHoming &&
      graze.endSpeed > 5 &&
      Math.abs(graze.endLen - BallPlayer.CHAIN_MAX_LENGTH) < 0.01,
  );

  // The gate may not pre-empt a bite: the same wall, attachable.
  const bite = throwInto([{ at: new Vec2(1.2, 0), rot: 0, size: [0.4, 3], proof: false }]);
  check(`the same wall, attachable, still anchors the throw`, bite.attached);

  return ok("deploy-spent - a throw that is going nowhere is over", passed, details);
}

// ---------------------------------------------------------------------------
// area-reach — an area acts on what it actually contains, and on nothing else.
//
// Every area query in the world goes through one predicate (`shapesOverlap`),
// and its vertex-vs-vertex branch used to answer with a BOUNDING CIRCLE: a rect
// against the half-diagonal disc of the other, with a comment promising a
// refinement that was never written. For the round avatar that branch is never
// taken, which is why it survived - and for a long thin area it is enormous. The
// ball arena's 31.5 x 0.7 m river current reached as a 15.75 m disc, so a plank
// hung on scene chains 5.6 m above the water was accelerated sideways at a
// steady 3 m/s² and swung a metre off its anchors, in a rig whose geometry is
// symmetrical to the millimetre.
//
// The case is three rect bodies against one long thin current, and it is written
// as the general statement rather than as that level: a body clear of the volume
// is untouched however close the bounding circle passes, a body inside is
// carried, and a body dipping a corner in is carried too. That last one is what
// stops the fix being "test the centre", which would pass the first two.
//
// Gravity is off throughout: what is asserted is the area's own acceleration, and
// a falling body would leave the volume mid-case and confuse the two.
// ---------------------------------------------------------------------------
function caseAreaReach(): ContactResult {
  const FRAMES = 30;
  const ACCEL = 3;
  const world = new World();

  // The current: long, thin, and pointing -x (rot pi, as the level authors it).
  const current = new ForceArea();
  current.globalPosition = new Vec2(0, 0);
  current.globalRotation = Math.PI;
  current.setShape(rectShape(31.5, 0.7));
  current.magnitude = ACCEL;
  world.add(current);

  const plank = (x: number, y: number): RigidBody2D => {
    const b = new RigidBody2D();
    b.globalPosition = new Vec2(x, y);
    b.setShape(rectShape(3.4, 0.6));
    b.gravityScale = 0;
    world.add(b);
    return b;
  };

  // Clear of the volume by 5.3 m of empty air, and 7.6 m from its centre - well
  // inside the old bounding circle, which is the whole point of where it sits.
  const above = plank(-5, -5.6);
  // Squarely inside.
  const inside = plank(-5, 0);
  // Overlapping the top face by 5 cm, centre outside.
  const dipping = plank(5, -0.6);

  for (let f = 0; f < FRAMES; f++) world.integrate(DT);

  // What the area is worth over the run, and the bar for "carried": most of it,
  // since a body inside for every frame gets all of it.
  const full = ACCEL * DT * FRAMES;
  const clear = above.linearVelocity.length() === 0;
  const carried = inside.linearVelocity.x <= -full * 0.99;
  const dipped = dipping.linearVelocity.x <= -full * 0.99;

  return ok("area-reach — an area acts on what it contains, not on its bounding circle", clear && carried && dipped, [
    `${clear ? "ok  " : "BAD "} body 5.3m clear of the volume: |v| ${above.linearVelocity.length().toFixed(4)} m/s (want 0)`,
    `${carried ? "ok  " : "BAD "} body inside: vx ${inside.linearVelocity.x.toFixed(3)} m/s (want <= ${(-full * 0.99).toFixed(3)})`,
    `${dipped ? "ok  " : "BAD "} body dipping a corner in: vx ${dipping.linearVelocity.x.toFixed(3)} m/s (want <= ${(-full * 0.99).toFixed(3)})`,
  ]);
}

// ---------------------------------------------------------------------------
// water-current - water carries what is in it at ITS OWN speed, and lets a body
// standing in it be carried.
//
// The whole of a `WaterArea` is one relative-velocity drag, and everything a
// level author expects of running water is a property of that one line:
//
// - a body left in it ends up travelling at the current's speed, and NOT past
//   it. That is the difference from a force area, which is an acceleration and
//   has no speed it settles at;
// - a heavy body and a light one settle at the SAME speed, because the law is an
//   acceleration and carries no mass;
// - it is stable at any `drag`. The explicit form of the same equation diverges
//   past `drag·dt = 2`, and what that looks like is a body flung backwards out of
//   a river, so the case runs a rate an author could plausibly type;
// - and the one that is not arithmetic: a ball RESTING ON THE FLOOR of the
//   channel is carried off it. The steered ball grips what it rolls on and the
//   grip writes its whole tangential velocity, so without the submerged release
//   in `applySteeringGrip` the water would move everything in the level except
//   the player standing in it. The dry twin is measured beside it, because what
//   is being asserted is that the WATER did it and not that the grip is broken.
// ---------------------------------------------------------------------------
function caseWaterCurrent(): ContactResult {
  const FLOW = -1.5;
  const pool = (world: World, drag: number, half: Vec2, at: Vec2): WaterArea => {
    const w = new WaterArea();
    w.globalPosition = at;
    w.setShape(rectShape(half.x * 2, half.y * 2));
    w.flow = FLOW;
    w.drag = drag;
    world.add(w);
    return w;
  };

  // Drift with gravity off: what is asserted here is the water's own answer, and
  // a body falling out of the volume mid-case would confuse the two.
  const carried = (drag: number, massScale: number): RigidBody2D => {
    const world = new World();
    pool(world, drag, new Vec2(20, 4), Vec2.ZERO);
    const b = new RigidBody2D();
    b.globalPosition = new Vec2(0, 0);
    b.setShape(circleShape(0.25));
    b.mass = ShapeGeometry.computeMass(b.primaryShape()) * massScale;
    b.gravityScale = 0;
    world.add(b);
    for (let f = 0; f < 240; f++) world.integrate(DT);
    return b;
  };

  const light = carried(5, 1);
  const heavy = carried(5, 400);
  // 20/s at a 60 Hz step is drag·dt = 0.33; the explicit form of this drag is
  // fine there and diverges at 120/s, which is why the stability probe below
  // runs that instead.
  const stiff = carried(120, 1);

  const atFlow = (b: RigidBody2D): boolean => Math.abs(b.linearVelocity.x - FLOW) < 0.01;
  const settled = atFlow(light);
  const massless = Math.abs(light.linearVelocity.x - heavy.linearVelocity.x) < 1e-9;
  // Never past the current, at any rate: the implicit step is a blend between
  // the body's velocity and the water's, so the answer is bounded by the two.
  const stable = stiff.linearVelocity.x >= FLOW - 1e-9 && atFlow(stiff);

  // A ball standing on the channel floor, in the water and out of it. Everything
  // but the water is identical: the same floor, the same ball, the same steering
  // asking for no spin at all.
  const standing = (wet: boolean): number => {
    const world = new World();
    const floor = new StaticBody2D();
    floor.globalPosition = new Vec2(0, 1);
    floor.setShape(rectShape(40, 1));
    world.add(floor);
    if (wet) pool(world, 5, new Vec2(20, 0.3), new Vec2(0, 0.2));
    const ball = new RigidBody2D();
    ball.globalPosition = new Vec2(0, 0.25);
    ball.setShape(circleShape(0.25));
    ball.mass = ShapeGeometry.computeMass(ball.primaryShape());
    ball.inertia = ShapeGeometry.computeMomentOfInertia(ball.primaryShape(), ball.mass);
    ball.contactFriction = 1.8;
    ball.staticFriction = 0.58;
    ball.contactDamp = 0.99;
    ball.kinematicRotation = true;
    world.add(ball);
    const startX = ball.globalPosition.x;
    for (let f = 0; f < 180; f++) {
      ball.kinematicRotation = true;
      ball.angularVelocity = 0;
      world.integrate(DT);
    }
    return ball.globalPosition.x - startX;
  };

  const wet = standing(true);
  const dry = standing(false);
  // Three seconds of a 1.5 m/s current on a ball that cannot roll (the steering
  // is holding its spin at zero, so what carries it is the water against the
  // floor's friction): a metre is most of what the current is worth and well
  // clear of anything the dry twin does.
  const washed = wet < -1;
  const held = Math.abs(dry) < 0.01;

  const passed = settled && massless && stable && washed && held;
  return ok("water-current - water carries what is in it, at its own speed", passed, [
    `${settled ? "ok  " : "BAD "} a body left in it settles at the current: vx ${light.linearVelocity.x.toFixed(4)} m/s (want ${FLOW})`,
    `${massless ? "ok  " : "BAD "} 400x the mass, same speed: vx ${heavy.linearVelocity.x.toFixed(4)} m/s`,
    `${stable ? "ok  " : "BAD "} drag 120/s (drag*dt = 2) does not overshoot: vx ${stiff.linearVelocity.x.toFixed(4)} m/s`,
    `${washed ? "ok  " : "BAD "} a ball standing in it is washed downstream: ${(wet * 100).toFixed(1)}cm in 3s (want <= -100cm)`,
    `${held ? "ok  " : "BAD "} the same ball on the same dry floor holds: ${(dry * 100).toFixed(2)}cm`,
  ]);
}

// ---------------------------------------------------------------------------
// trampoline - a surface that states a bounce gives an impact back, and one
// that states a launch throws whatever lands on it to the same height whether
// it fell twenty centimetres or two metres.
//
// The two halves are deliberately different mechanics and the case asserts the
// difference rather than only that "it bounces". A RESTITUTION is a ratio, so it
// is a property of the arrival: drop from four times the height and you come
// back four times as high, and a body that arrives with nothing leaves with
// nothing. A LAUNCH is the pad's own spring, so it is a property of the SURFACE:
// the two drops leave at the same speed, which is what makes a pad a launcher an
// author can place a jump against rather than a floor that happens to be lively.
//
// And nothing may REST on a pad: whatever touches it is thrown at the full
// launch, however gently it arrived. The launch used to fade in between 1 and 2
// m/s of approach so that a body could settle on a pad, and a ball dropping 8
// cm onto one left at 1.7 m/s where a 25 cm drop left at 10 (`session-188f`
// f42 against f135). So a ball set down on the pad from 2 mm, and one dropped
// the 8 cm of that session, are thrown as high as the 2 m drop.
//
// The HOOK too: it glances off a pad instead of biting it (`hookDeflects`) and
// leaves at the pad's speed, thrown in at full speed or set down on it barely
// moving.
// ---------------------------------------------------------------------------
function caseTrampoline(): ContactResult {
  // The apex a ball reaches after being dropped `drop` metres onto a pad, in
  // metres above where the pad's surface is. y is down, so the apex is the
  // smallest y the ball reaches after its first bounce.
  const PAD_TOP = 0;
  const RADIUS = 0.12;
  const bounced = (drop: number, bounce: number, launch: number): { apex: number; rest: number } => {
    const world = new World();
    const pad = new StaticBody2D();
    // A 1 m thick slab so nothing can be pushed through it, with its top face at
    // PAD_TOP.
    pad.globalPosition = new Vec2(0, PAD_TOP + 0.5);
    pad.setShape(rectShape(40, 1));
    pad.restitution = bounce;
    pad.launchSpeed = launch;
    world.add(pad);

    const ball = new RigidBody2D();
    ball.globalPosition = new Vec2(0, PAD_TOP - RADIUS - drop);
    ball.setShape(circleShape(RADIUS));
    // The ball's own mass: a pad's launch is the speed it throws THE BALL, and
    // anything else leaves by its mass against the pad's face (`launchThrow`).
    ball.mass = LAUNCH_FACE_MASS;
    ball.inertia = ShapeGeometry.computeMomentOfInertia(ball.primaryShape(), ball.mass);
    ball.contactFriction = RIGID_KINETIC_FRICTION;
    ball.staticFriction = RIGID_STATIC_FRICTION;
    world.add(ball);

    // Long enough for a 9 m/s launch to go up and come back twice over.
    let landed = false;
    let apex = 0;
    for (let f = 0; f < 400; f++) {
      world.integrate(DT);
      const height = PAD_TOP - RADIUS - ball.globalPosition.y;
      // Only after the FIRST landing: the release height is not an apex.
      if (!landed && ball.linearVelocity.y < 0) landed = true;
      if (landed) apex = Math.max(apex, height);
    }
    return { apex, rest: PAD_TOP - RADIUS - ball.globalPosition.y };
  };

  // A ratio gives back a fixed FRACTION of the drop: v_out = e*v_in and the
  // height goes as v², so the apex is e² of the drop. Bounds either side of it,
  // wide enough for the contact damp and the frame the bounce is spread over.
  const DROP = 2;
  const E = 0.8;
  const elastic = bounced(DROP, E, 0);
  const ratio = elastic.apex / DROP;
  const proportional = ratio > 0.5 && ratio < E * E + 0.02;

  // A launch gives back a fixed SPEED, so both drops reach v²/2g = 4.13 m
  // whatever they arrived with.
  const LAUNCH = 9;
  const IDEAL = (LAUNCH * LAUNCH) / (2 * 9.8);
  const shallow = bounced(0.2, 0, LAUNCH);
  const deep = bounced(2, 0, LAUNCH);
  const thrown = shallow.apex > IDEAL * 0.9 && shallow.apex < IDEAL * 1.05;
  // The whole point: the two apexes agree, where a restitution would have put
  // them a factor of ten apart.
  const independent = Math.abs(shallow.apex - deep.apex) < 0.25;

  // ...and nothing rests on it: set down from 2 mm, or dropped the 8 cm of
  // `session-188f`, the ball is thrown as high as from 2 m.
  const setDown = bounced(0.002, 0, LAUNCH);
  const hop = bounced(0.08, 0, LAUNCH);
  const noRest =
    Math.abs(setDown.apex - deep.apex) < 0.25 && Math.abs(hop.apex - deep.apex) < 0.25;

  // The hook against the same pad: does it bite, and how fast does it leave
  // along the pad's normal (up, -y)? Thrown straight down from 30 cm at the
  // throw speed, or set down 1 cm over it falling at 0.1 m/s with its throw
  // already over.
  const hookOnPad = (height: number, speed: number, thrown: boolean): { bit: boolean; up: number } => {
    const world = new World();
    const pad = new StaticBody2D();
    pad.globalPosition = new Vec2(0, PAD_TOP + 0.5);
    pad.setShape(rectShape(40, 1));
    pad.launchSpeed = LAUNCH;
    world.add(pad);
    const hook = new BallHook();
    hook.globalPosition = new Vec2(0, PAD_TOP - MANACLE_REACH - height);
    hook.linearVelocity = new Vec2(0, speed);
    if (!thrown) hook.endFlight();
    let bit = false;
    hook.registerAttachmentCallback(() => {
      bit = true;
    });
    world.add(hook);
    let up = 0;
    for (let f = 0; f < 30 && !bit; f++) {
      hook.physicsStep(DT);
      if (bit) break;
      world.integrate(DT);
      up = Math.max(up, -hook.linearVelocity.y);
    }
    return { bit, up };
  };
  const hookThrown = hookOnPad(0.3, BallPlayer.HOOK_SPEED, true);
  const hookSet = hookOnPad(0.01, 0.1, false);
  const hookOk = (h: { bit: boolean; up: number }): boolean => !h.bit && h.up > LAUNCH * 0.95;

  const passed = proportional && thrown && independent && noRest && hookOk(hookThrown) && hookOk(hookSet);
  const hookLine = (h: { bit: boolean; up: number }, what: string): string =>
    `${hookOk(h) ? "ok  " : "BAD "} the hook ${what}: ${h.bit ? "BIT IT" : `glanced off`} and left at ${h.up.toFixed(2)} m/s up (want no bite, > ${(LAUNCH * 0.95).toFixed(2)})`;
  return ok("trampoline - a bounce returns a fraction, a launch returns a speed", passed, [
    `${proportional ? "ok  " : "BAD "} bounce ${E} off a ${DROP} m drop returns ${(ratio * 100).toFixed(1)}% of it (want 50%..${((E * E + 0.02) * 100).toFixed(0)}%)`,
    `${thrown ? "ok  " : "BAD "} launch ${LAUNCH} m/s off a 20 cm drop throws ${shallow.apex.toFixed(2)} m (want ${(IDEAL * 0.9).toFixed(2)}..${(IDEAL * 1.05).toFixed(2)})`,
    `${independent ? "ok  " : "BAD "} the same pad off a 2 m drop throws ${deep.apex.toFixed(2)} m: ${Math.abs(shallow.apex - deep.apex).toFixed(3)} m apart (want < 0.25)`,
    `${noRest ? "ok  " : "BAD "} nothing rests on it: set down from 2 mm throws ${setDown.apex.toFixed(2)} m, an 8 cm drop ${hop.apex.toFixed(2)} m (want within 0.25 of ${deep.apex.toFixed(2)})`,
    hookLine(hookThrown, "thrown into it"),
    hookLine(hookSet, "set down on it"),
  ]);
}

// ---------------------------------------------------------------------------
// chain-order — a symmetrical rig hangs symmetrically, whichever order its
// chains are written in.
//
// Every scene chain is an independent PBD solve that writes positions and
// credits itself velocity, so sweeping the list once is Gauss-Seidel with one
// iteration: the chain that solves first moves the bodies, and the one after it
// gets the last word. Where two chains hold the SAME pair of bodies - which is
// what a bridle, a swing seat or any two-point hanger is - the residual is a
// lean, and it is the array's lean rather than the geometry's. On the ball
// arena's hanging weight it was 18 cm and 18 degrees of link tilt, in a rig
// symmetrical to the millimetre, and swapping the two chains in the level file
// mirrored the answer digit for digit.
//
// So the case builds one rig twice, identical but for the order of its two lower
// chains, and asserts what the level author sees: over the settled tail it hangs
// near centre and its link hangs near level, in BOTH orders. Running both orders
// is what makes the bound honest rather than a fit to one arrangement - the two
// runs are each other's reflection, so a solver that leans fails whichever way
// the level happens to list its chains.
// ---------------------------------------------------------------------------
function caseChainOrder(): ContactResult {
  const FRAMES = 900;
  // Bounds, not numbers. The shipped sweep leaves this rig at 9 mm, 0.9 deg and
  // 15 mm of stretch; a single sweep leaves it at 236 mm, 25.3 deg and 191 mm.
  // The bars sit a couple of times clear of the first and well under the second.
  const MAX_LEAN = 0.04;
  const MAX_TILT = 3 * DEG;
  // Stretch is the springiness a level author actually sees, and the reason the
  // sweep runs to a residual rather than to a count: every chain here is pinned
  // to exactly its length by its own solve and stretched back out by the one
  // solved after it.
  //
  // This rig does NOT meet `CHAIN_TOLERANCE` - its chains run 14 degrees off
  // horizontal, which is a big tension for the load and the slowest thing there
  // is for Gauss-Seidel, so `MAX_CHAIN_SWEEPS` binds before the tolerance does
  // (it wants ~200 sweeps for 5 mm, against the ball arena's rig converging
  // inside the cap). That is deliberate: the case is the one that measures what
  // the CAP is worth, and a bar written at the tolerance would be asserting
  // something this scene never reaches.
  const MAX_STRETCH = 0.02;

  // Returns the worst [weight lean, link tilt, chain stretch] over the settled
  // tail, not the pose at one instant: the rig is a pendulum, so a single sample
  // can catch a leaning one crossing centre and read as healthy.
  const hang = (swapped: boolean): [number, number, number] => {
    const sim = new Sim("chain-order");
    const ceiling = new StaticBody2D();
    ceiling.globalPosition = new Vec2(0, -4);
    ceiling.setShape(rectShape(4, 0.2));
    sim.world.add(ceiling);
    const link = sim.addRigid(rectShape(0.2, 0.4), new Vec2(0, -2.3));
    const weight = sim.addRigid(rectShape(2, 1.7), new Vec2(0, -1));

    // Anchors sit ON the surfaces they are bolted to, as `buildSceneChains`
    // snaps an authored one: an anchor inside a body leaves the span starting
    // in its interior and the chain winds around its own anchor.
    const chain = (a: [PhysicsBody2D, number, number], b: [PhysicsBody2D, number, number]) => {
      const pa = new Vec2(a[1], a[2]);
      const pb = new Vec2(b[1], b[2]);
      return new SceneChain(sim.world, RopeContact.at(a[0], pa), RopeContact.at(b[0], pb), pa.distanceTo(pb), null);
    };
    const hanger = chain([ceiling, 0, -3.9], [link, 0, -2.5]);
    const left = chain([link, -0.1, -2.1], [weight, -1, -1.85]);
    const right = chain([link, 0.1, -2.1], [weight, 1, -1.85]);
    const chains = swapped ? [hanger, right, left] : [hanger, left, right];

    let lean = 0;
    let tilt = 0;
    let stretch = 0;
    sim.step(FRAMES, (n) => {
      syncSceneChains(chains, sim.world);
      if (n <= FRAMES - 300) return;
      lean = Math.max(lean, Math.abs(weight.globalPosition.x));
      tilt = Math.max(tilt, Math.abs(wrapAngle(link.globalRotation)));
      for (const c of chains) stretch = Math.max(stretch, c.rope.overLength);
    });
    return [lean, tilt, stretch];
  };

  const [leanA, tiltA, stretchA] = hang(false);
  const [leanB, tiltB, stretchB] = hang(true);
  const lean = Math.max(leanA, leanB);
  const tilt = Math.max(tiltA, tiltB);
  const stretch = Math.max(stretchA, stretchB);
  const hangs = lean <= MAX_LEAN;
  const level = tilt <= MAX_TILT;
  const rigid = stretch <= MAX_STRETCH;

  return ok("chain-order — a symmetrical hanging rig hangs straight and its chains do not stretch", hangs && level && rigid, [
    `${hangs ? "ok  " : "BAD "} worst lean ${(leanA * 1000).toFixed(1)}mm, ${(leanB * 1000).toFixed(1)}mm swapped ` +
      `(want <${MAX_LEAN * 1000}mm)`,
    `${level ? "ok  " : "BAD "} worst link tilt ${(tiltA / DEG).toFixed(2)}deg, ${(tiltB / DEG).toFixed(2)}deg swapped ` +
      `(want <${(MAX_TILT / DEG).toFixed(0)}deg)`,
    `${rigid ? "ok  " : "BAD "} worst chain stretch ${(stretchA * 1000).toFixed(2)}mm, ${(stretchB * 1000).toFixed(2)}mm swapped ` +
      `(want <${MAX_STRETCH * 1000}mm)`,
  ]);
}

// ---------------------------------------------------------------------------
// chain-hung-jam: a chain may not haul the body it holds through the geometry
// that body is jammed against.
//
// The failure the ordering in `settleChainBodies` exists to prevent, and the one
// it is impossible to see from a velocity trace: every frame is healthy on every
// invariant while the numbers double. A chain writes a positional correction and
// pays itself Δposition/Δt for it; a body it hauls into a surface ends the frame
// embedded; next frame's contact solve pushes it back out and takes the approach
// velocity off it, and the chain then re-corrects a gap that is the push-out's
// depth PLUS however far the credit it kept has carried the body. Gain above
// one, so it doubles: in `session-147f` a 628 kg plank hung from a static ledge
// by two chains went from 12 mm of correction to 172 mm over five frames, sat
// 204 mm inside a 100 mm slab - past half its thickness, so the push-out
// resolved out of the FAR face - and tunnelled clean through the ledge it hangs
// from, swinging away with 2.6 kJ it never earned.
//
// The rig is that session's own, moved to the origin and started at the frame
// the plank began jamming (its f44 state, from `cli trace`): the plank swings up
// on its bridle until its right half is under the ledge it hangs from, and then
// the constraint and the surface disagree for as long as it takes to settle.
//
// The bar that discriminates is the PEAK SPEED, not the tunnel. A runaway is
// what a tunnel is made of - the plank only gets through the slab because the
// compounding carries it more than half a slab deep in one step - so the honest
// detector is the compounding itself, which this rig shows at 14.5 m/s against
// 6.6 for a 628 kg plank that was handed 2.6. The tunnel is asserted anyway
// because it is the failure as reported and it costs nothing to watch.
//
// What this case does NOT yet reach: the rig still ends 15 s of jamming at
// ~1 m/s instead of at rest. The chain's correction is part rotation, the
// push-out that answers it is a translation, and the difference is credit
// nothing takes back - the same fight as above, one derivative up. An angular
// push-out is what that wants and it belongs with the ball's own phase, which
// has the identical hole; until then `energy-gained` still fires on a hard jam.
// ---------------------------------------------------------------------------
// chain-wrap-point - a chain routed over authored wrap points, and a piece the
// rope ignores.
//
// The manual crane: a pivot WHEEL of two pieces in one body - a rim the player
// rolls, marked chain-through (`wrappable: false`), and a hub the chain winds
// on - a static beam with a wrap point at its near top corner, and a box hung
// from the far side. The chain's route is authored, not found: as the crow
// flies from hub to box it is nowhere near the beam, so the scan could never
// produce it (`ChainData.via`), and the one authored corner is completed round
// the beam's top by the loader (`authoredWrap`).
//
// What is asserted is what the level author sees. The route builds as hub,
// both top corners, box, in that order, and the wheel's rim is on it nowhere.
// The box HANGS - a chain over a beam holds a load, where a straight chain to
// the hub would have let it swing under the wheel - and hangs plumb under the
// far corner. Winding the hub hauls it up by hub radius times angle, the
// gearing the crane exists for, and the chain stays over the beam and within
// tolerance throughout. And the piece flag: a rope solved AGAINST the wheel
// wraps the rim when it is rope geometry and passes straight through it when it
// is not - the one statement `wrappable` makes, checked through the same scan
// the ball's chain uses. Being tied to a piece is not bending around it, so an
// end authored ON the chain-through rim is tied to the rim where it was put
// (until 2026-12-03 the loader moved it to the hub, which put a chain hung from
// a ring under a platform 1.2 m away on the platform's top - StaticBody2D25 on
// BALL), and the rim is still never a wrap on its path. A wrap point naming an
// anchor the level does not have is skipped and the chain keeps its ends.
// ---------------------------------------------------------------------------
function caseChainWrapPoint(): ContactResult {
  const R = 1;
  const r = 0.25;
  const level = (rimWrappable: boolean, via: number[], endOnRim = false): RawLevelData => ({
    player: { x: -300, y: -50, radius: 8 },
    bodies: [
      {
        kind: "rigid",
        pivot: true,
        x: 0,
        y: 0,
        rot: 0,
        objects: [
          {
            type: "collision",
            shape: { kind: "circle", r: R / PX },
            ...(rimWrappable ? {} : { wrappable: false }),
          },
          { type: "collision", shape: { kind: "circle", r: r / PX }, material: "stone" },
          // At the top of the hub, or of the rim, the piece it is tied to.
          { type: "anchor", id: 1, x: 0, y: -(endOnRim ? R : r) / PX },
        ],
      },
      {
        kind: "static",
        x: 300,
        y: -300,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 40, h: 20 } },
          // The near top corner of the beam, where the chain goes over.
          { type: "anchor", id: 2, x: -20, y: -10 },
        ],
      },
      {
        kind: "rigid",
        x: 320,
        y: 100,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 60, h: 60 }, material: "stone" },
          { type: "anchor", id: 3, x: 0, y: -30 },
        ],
      },
      { kind: "static", x: 0, y: 600, rot: 0, objects: [{ type: "collision", shape: { kind: "rect", w: 2000, h: 40 } }] },
    ],
    chains: [{ a: 1, b: 3, via }],
  });

  const build = (rimWrappable: boolean, via: number[], endOnRim = false) => {
    const data = scaleLevelData(level(rimWrappable, via, endOnRim), PX);
    const world = new World();
    const built = buildLevelBodies(world, data, () => {});
    const chains = buildSceneChains(data, built, world);
    return {
      world,
      chain: chains[0]!,
      wheel: built.bodies[0]!.body as RigidBody2D,
      box: built.bodies[2]!.body as RigidBody2D,
    };
  };

  const rig = build(false, [2]);
  const pathOf = () =>
    rig.chain.rope.path().map((n) => ({
      body: n.contact.obj,
      shape: n.contact.shapeIndex,
      at: n.contact.globalPosition,
    }));
  const p0 = pathOf();
  const near = (a: Vec2, x: number, y: number) => a.distanceTo(new Vec2(x, y)) < 1e-6;
  const routed =
    p0.length === 4 &&
    p0[0]!.body === rig.wheel &&
    p0[0]!.shape === 1 &&
    near(p0[0]!.at, 0, -r) &&
    near(p0[1]!.at, 2.8, -3.1) &&
    near(p0[2]!.at, 3.2, -3.1) &&
    p0[3]!.body === rig.box;
  const rimFlag = !rig.wheel.getShapes()[0]!.wrappable && rig.wheel.getShapes()[1]!.wrappable;

  // Wind the hub kinematically: the wheel is held at the commanded spin either
  // side of the integrate, so what the box does is the chain's doing alone.
  let onRim = false;
  let worstOver = 0;
  let offBeam = false;
  const run = (frames: number, spin: number) => {
    for (let i = 0; i < frames; i++) {
      rig.wheel.angularVelocity = spin;
      rig.world.integrate(DT);
      rig.wheel.angularVelocity = spin;
      syncSceneChains([rig.chain], rig.world);
      const path = pathOf();
      if (path.some((n) => n.body === rig.wheel && n.shape === 0)) onRim = true;
      if (!path.some((n) => n.body !== rig.wheel && n.body !== rig.box)) offBeam = true;
      worstOver = Math.max(worstOver, rig.chain.rope.overLength);
    }
  };
  const y0 = rig.box.globalPosition.y;
  run(60, 0);
  const hangs = Math.abs(rig.box.globalPosition.y - y0) < 0.02 && Math.abs(rig.box.globalPosition.x - 3.2) < 0.02;
  const turn = 4;
  run(120, -2);
  const hauled = y0 - rig.box.globalPosition.y;
  const gearing = Math.abs(hauled - r * turn) < 0.05;
  run(120, 2);
  const lowered = Math.abs(rig.box.globalPosition.y - y0) < 0.05;
  const taut = worstOver <= CHAIN_TOLERANCE;

  // The flag, through the scan: the same wheel with a chain solved AGAINST it,
  // laid straight through the rim from a post on the far side to the box. (Not
  // from the hub: a chain that STARTS inside the rim leaves it without bending,
  // so there is no wrap for the scan to find either way - which is the whole
  // reason the crane's rim has to be chain-through.)
  const through = (rimWrappable: boolean): boolean => {
    const w = build(rimWrappable, []);
    const post = new StaticBody2D();
    post.globalPosition = new Vec2(-3, 0.5);
    post.setShape(rectShape(0.2, 0.2));
    w.world.add(post);
    const a = new Vec2(-2.9, 0.5);
    const b = new Vec2(3.2, 0.7);
    const chain = new SceneChain(w.world, RopeContact.at(post, a), RopeContact.at(w.box, b), 8, null, [w.wheel]);
    chain.rope.syncWraps(chain.wrapBodies);
    return !chain.rope.path().some((n) => n.contact.obj === w.wheel && n.contact.shapeIndex === 0);
  };
  const ignored = through(false);
  const wrapped = !through(true);

  const dead = build(false, [7, 2]);
  const skipped = dead.chain.rope.path().length === 4;

  // The end tied ON the chain-through rim: on the rim, at the point authored,
  // and wound by the rim's radius rather than the hub's - and the rim is never
  // a wrap of its own chain, though the chain leaves it straight through it.
  const onRimRig = build(false, [2], true);
  const rimEnd = onRimRig.chain.rope.path()[0]!.contact;
  const tiedToRim = rimEnd.obj === onRimRig.wheel && rimEnd.shapeIndex === 0 && near(rimEnd.globalPosition, 0, -R);
  let rimWrapped = false;
  for (let i = 0; i < 120; i++) {
    onRimRig.wheel.angularVelocity = -2;
    onRimRig.world.integrate(DT);
    onRimRig.wheel.angularVelocity = -2;
    syncSceneChains([onRimRig.chain], onRimRig.world);
    const path = onRimRig.chain.rope.path();
    if (path.slice(1).some((n) => n.contact.obj === onRimRig.wheel && n.contact.shapeIndex === 0)) rimWrapped = true;
  }
  const rimTie = tiedToRim && !rimWrapped;

  // A run of wrap points on ONE piece is one wrap of it: a pulley ringed with
  // seven points (an author being thorough) builds as two tangent nodes, both
  // over the top of it and turning the same way, with the chain leaving for
  // the load off the far side rather than doubling back under the pulley
  // (session-110f).
  const pulleyLevel = level(false, []);
  pulleyLevel.bodies[1] = {
    kind: "static",
    x: 300,
    y: -300,
    rot: 0,
    objects: [
      { type: "collision", shape: { kind: "circle", r: 10 } },
      ...[16, 15, 12, 10, 11, 13, 14].map((id, k) => {
        const a = Math.PI * (1.05 - (k / 6) * 1.1);
        return { type: "anchor" as const, id, x: 10 * Math.cos(a), y: -10 * Math.sin(a) };
      }),
    ],
  };
  pulleyLevel.chains = [{ a: 1, b: 3, via: [16, 15, 12, 10, 11, 13, 14] }];
  const pulleyData = scaleLevelData(pulleyLevel, PX);
  const pulleyWorld = new World();
  const pulleyBuilt = buildLevelBodies(pulleyWorld, pulleyData, () => {});
  const pulleyChain = buildSceneChains(pulleyData, pulleyBuilt, pulleyWorld)[0]!;
  const pulley = pulleyBuilt.bodies[1]!.body!;
  const onPulley = pulleyChain.rope.path().filter((n) => n.contact.obj === pulley);
  const ringed =
    pulleyChain.rope.path().length === 4 &&
    onPulley.length === 2 &&
    onPulley.every((n) => n.contact.globalPosition.y < -3) &&
    onPulley[0]!.contact.globalPosition.x < onPulley[1]!.contact.globalPosition.x &&
    (onPulley[0] as RopeWrap).wrapDir === (onPulley[1] as RopeWrap).wrapDir;

  const passed = routed && rimFlag && hangs && gearing && lowered && taut && !onRim && !offBeam && ignored && wrapped && rimTie && skipped && ringed;
  return ok("chain-wrap-point — a chain routed over an authored corner holds, hauls by the hub's gearing, and ignores a chain-through piece", passed, [
    `${routed ? "ok  " : "BAD "} route builds hub → (2.8,-3.1) → (3.2,-3.1) → box, ${p0.length} nodes`,
    `${rimFlag ? "ok  " : "BAD "} rim reads chain-through, hub reads rope geometry`,
    `${hangs ? "ok  " : "BAD "} box hangs plumb under the far corner at rest (x ${rig.box.globalPosition.x.toFixed(3)})`,
    `${gearing ? "ok  " : "BAD "} ${turn} rad of hub hauls ${(hauled * 1000).toFixed(0)}mm (want ${(r * turn * 1000).toFixed(0)}mm)`,
    `${lowered ? "ok  " : "BAD "} unwinding lowers it back (${((rig.box.globalPosition.y - y0) * 1000).toFixed(0)}mm off)`,
    `${taut ? "ok  " : "BAD "} worst over-length ${(worstOver * 1000).toFixed(2)}mm (want ≤${CHAIN_TOLERANCE * 1000}mm)`,
    `${!onRim ? "ok  " : "BAD "} the rim is never on the chain's path`,
    `${!offBeam ? "ok  " : "BAD "} the chain stays over the beam throughout`,
    `${ignored ? "ok  " : "BAD "} a rope solved against the wheel passes through a chain-through rim`,
    `${wrapped ? "ok  " : "BAD "} ...and wraps a rim that is rope geometry`,
    `${rimTie ? "ok  " : "BAD "} an end authored on the chain-through rim is tied to the rim (${tiedToRim ? "tied" : `shape ${rimEnd.shapeIndex} at (${rimEnd.globalPosition.x.toFixed(3)},${rimEnd.globalPosition.y.toFixed(3)})`}) and never wraps it while wound (${rimWrapped ? "wrapped" : "clear"})`,
    `${skipped ? "ok  " : "BAD "} a wrap point naming a missing anchor is skipped, chain kept (${dead.chain.rope.path().length} nodes)`,
    `${ringed ? "ok  " : "BAD "} seven wrap points round a pulley build as one wrap over its top (${onPulley.map((n) => `(${n.contact.globalPosition.x.toFixed(2)},${n.contact.globalPosition.y.toFixed(2)})`).join(" ")})`,
  ]);
}

// chain-post-catch - a chain catches on the level's geometry, and a surface
// that deflects its correction has not refused it.
//
// `session-497f`, both halves of it. A weight hangs beside a post on a chain
// that runs up over a pulley, and as the weight falls past the post's top the
// chain has to bend over the post's corner and hang the weight from there.
// It did not: a scene chain was solved against nothing but the bodies its wrap
// points named, so it cut straight through the post and the weight fell to
// wherever the chain's length allowed - a chain drawn through a pillar it
// plainly ran into. Solved against the level's wrappable bodies, the same
// scene the ball's chain scans, the corner is found the frame the span crosses
// it.
//
// The second half is what happened once the weight was leaning on the post.
// The chain pulls it up and INTO the post; the post hands the into-post share
// back every frame, and the scene-chain settle leased that share as if the
// post had refused it - the whole residual, unmeasured and unbounded, where
// the ball's own phase had long since learnt to ask what the pushing surfaces
// make UNREACHABLE (`Rope.absorbBlockedLength`, `session-483f`). Sliding up
// the post shortens the span, so nothing is refused; leased anyway, the
// loosened constraint let the weight settle a little lower and the next frame
// paid the same share again: 0.5 mm of chain a frame, 24 cm over 480 frames,
// read from the game as the chain growing while the weight slid down the post.
//
// The rig is the recording's post, pulley and weight, with the chain's far end
// on a static hitching post instead of the recording's plank so the weight is
// the only thing the chain moves, and 20 cm of authored slack so the weight
// falls past the corner before the chain comes taut, as it did. The bars: the
// post is on the chain's path from the fall onwards; the weight ends hung
// under the corner against the post's face; the chain never stands over its
// AUTHORED length by more than the sweep's tolerance - the lease is not
// allowed to hide it - and the weight has stopped moving by the time it has
// hung there for five seconds.
// ---------------------------------------------------------------------------
function caseChainPostCatch(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  const data = scaleLevelData(
    {
      player: { x: 0, y: -600, radius: 8 },
      bodies: [
        // The hitching post: where the recording's plank was.
        {
          kind: "static",
          x: -150,
          y: -290,
          rot: 0,
          objects: [
            { type: "collision", shape: { kind: "rect", w: 20, h: 20 } },
            { type: "anchor", id: 1, x: 0, y: -10 },
          ],
        },
        // The post the weight hangs beside: top at y=-480, right face at
        // x=119.7, as recorded.
        {
          kind: "static",
          x: 109.7,
          y: -370,
          rot: 0,
          friction: 1,
          objects: [{ type: "collision", shape: { kind: "rect", w: 20, h: 220 } }],
        },
        // The pulley, with one wrap point on top of it.
        {
          kind: "static",
          x: 50,
          y: -520,
          rot: 0,
          objects: [
            { type: "collision", shape: { kind: "circle", r: 10 } },
            { type: "anchor", id: 3, x: 0, y: -10 },
          ],
        },
        // The weight: 20 x 80 of oak hung from its top edge, a hand clear of
        // the post's face.
        {
          kind: "rigid",
          x: 140,
          y: -450,
          rot: 0,
          friction: 1,
          objects: [
            { type: "collision", shape: { kind: "rect", w: 20, h: 80 } },
            { type: "anchor", id: 2, x: -1.4, y: -40 },
          ],
        },
      ],
      chains: [{ a: 1, b: 2, via: [3], length: 0 }],
    } as RawLevelData,
    PX,
  );
  // Taut as authored, plus the slack: the loader measures "taut" along the
  // seeded route, which is what an author dragging the chain out sees.
  const slack = 0.2;
  const world = new World();
  const built = buildLevelBodies(world, data, () => {});
  const probe = buildSceneChains(
    { ...data, chains: [{ a: 1, b: 2, via: [3] }] },
    built,
    world,
  )[0]!;
  // Built only to measure the seeded route: not a chain of the rig.
  world.ties.removeUnit(probe.row);
  const authored = probe.rope.maxRopeLength + slack;
  const chain = buildSceneChains(
    { ...data, chains: [{ a: 1, b: 2, via: [3], length: authored }] },
    built,
    world,
  )[0]!;
  const post = built.bodies[1]!.body as StaticBody2D;
  const weight = built.bodies[3]!.body as RigidBody2D;
  const anchorY = () => chain.rope.end.contact.globalPosition.y;
  const anchorX = () => chain.rope.end.contact.globalPosition.x;
  const cornerX = 1.197;
  const cornerY = -4.8;

  const onPost = () => chain.rope.path().some((n) => n.contact.obj === post);
  let caughtAt: number | null = null;
  let lostAfterCatch = false;
  let worstOverAuthored = 0;
  let worstLease = 0;
  let y300 = 0;
  const TAUT_FROM = 120;
  for (let f = 1; f <= 600; f++) {
    world.integrate(DT);
    syncSceneChains([chain], world);
    const caught = onPost();
    if (caught && caughtAt === null) caughtAt = f;
    if (!caught && caughtAt !== null) lostAfterCatch = true;
    if (f >= TAUT_FROM) {
      // Against the AUTHORED length, not the constraint: a lease would loosen
      // the constraint by exactly the growth this is looking for.
      const pathLength = chain.rope.maxRopeLength + chain.rope.blockedSlack + chain.rope.overLength;
      worstOverAuthored = Math.max(worstOverAuthored, pathLength - authored);
      worstLease = Math.max(worstLease, chain.rope.blockedSlack);
    }
    if (f === 300) y300 = weight.globalPosition.y;
  }
  const crept = weight.globalPosition.y - y300;

  check(
    `the chain catches the post's corner as the weight falls past it (caught @f${caughtAt ?? "never"})`,
    caughtAt !== null && caughtAt < TAUT_FROM,
  );
  check("...and stays over it", !lostAfterCatch);
  check(
    `the weight ends hung under the corner against the post's face (anchor ${anchorX().toFixed(3)}, ${anchorY().toFixed(3)}; corner ${cornerX}, ${cornerY})`,
    anchorY() > cornerY + 0.05 && anchorX() > cornerX - 0.01 && anchorX() < cornerX + 0.15,
  );
  check(
    `the chain never stands over its authored length by more than the sweep's tolerance (worst ${(worstOverAuthored * 1000).toFixed(2)}mm, bar ${CHAIN_TOLERANCE * 1000}mm)`,
    worstOverAuthored <= CHAIN_TOLERANCE,
  );
  check(
    `the post refuses nothing, so nothing is leased (worst lease ${(worstLease * 1000).toFixed(2)}mm)`,
    worstLease <= 0.001,
  );
  check(
    `the weight has stopped moving: ${(crept * 1000).toFixed(1)}mm between f300 and f600 (bar 5mm)`,
    Math.abs(crept) <= 0.005,
  );
  check(
    `the chain's length is what was authored (${chain.rope.maxRopeLength.toFixed(4)} m of ${authored.toFixed(4)})`,
    Math.abs(chain.rope.maxRopeLength - authored) < 1e-9,
  );
  return ok("chain-post-catch — a chain catches on the level's geometry, and a deflected correction is not leased", passed, details);
}

// chain-wedged-end - a refused share goes to the chain's free end, and a
// block found by one settle is a block for the whole frame.
//
// `session-527f`. The plank of `session-497f`'s rig had fallen off its feet and
// stood wedged in the corner between the post and its foot, taller than the
// post, its chain running from its top down over the post's far corner to the
// weight hanging on the other side. Every frame the solve split the weight's
// gravity step between the two ends by their effective mass, the wedged
// plank's share was hauled 8 mm into the corner and pushed 8 mm back out, and
// the share it could not take stood as over-length - though the weight on the
// other end could have taken every millimetre of it. Asked what the corner
// refused, the settle honestly said "all of it" (`Rope.absorbBlockedLength`
// measures the pushed bodies' spans, and the plank's is wedged shut) and
// leased it: 7.5 mm of chain a frame, the weight creeping down its chain for
// as long as the ball was not hooked to anything. Hooked to the post, the
// ball's phase settles the scene set a second time after the coupled sweep,
// that settle found nothing left to push and overwrote the first's "blocked"
// with "not blocked", and the lease was handed back at the release rate
// instead: the weight creeping UP the chain while the ball hung there, and
// down again when it let go, exactly as reported.
//
// Two fixes, each asserted on its own leg. The refused share is re-solved with
// the pushed bodies held (`SceneConstraint.resolveHolding`, the winch's own
// mechanism), so the weight takes it and nothing stands over length to lease.
// And a settle records "blocked" for the frame cumulatively
// (`SceneChain.blockedThisFrame`), so a second settle cannot un-block the
// first.
//
// The rig: a post with a foot, a slab standing on the foot against the post
// and a metre taller than it, a chain from the slab's top down over the post's
// far corner, over a peg beyond it, to a weight hanging plumb under the peg -
// so the pull at the slab's top is into the corner and the weight hangs
// clear of everything. One leg steps the scene set alone; the other runs it
// inside a `BallLevel` with the ball hooked to a static above, which is the
// path that settles twice. On both the weight must hang still and the chain
// must stay at its authored length with no lease against it.
// ---------------------------------------------------------------------------
function caseChainWedgedEnd(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  const raw: RawLevelData = {
    player: { x: -300, y: -700, radius: 8 },
    bodies: [
      // The post: 20 wide, top at y=-480, faces at x=100 and x=120; its
      // top-right corner is a wrap point.
      {
        kind: "static",
        x: 110,
        y: -370,
        rot: 0,
        friction: 1,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 20, h: 220 } },
          { type: "anchor", id: 3, x: 10, y: -110 },
        ],
      },
      // The foot, running left from the post's base, top at y=-280.
      {
        kind: "static",
        x: 50,
        y: -270,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 140, h: 20 } }],
      },
      // The slab: 20 wide and 3 m tall, standing on the foot against the
      // post's near face, a metre above the post's top, anchored at its top.
      {
        kind: "rigid",
        x: 90,
        y: -430,
        rot: 0,
        friction: 1,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 20, h: 300 } },
          { type: "anchor", id: 1, x: 10, y: -150 },
        ],
      },
      // The peg beyond the post, at the post's height, with a wrap point on
      // its far top corner.
      {
        kind: "static",
        x: 200,
        y: -470,
        rot: 0,
        friction: 1,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 20, h: 20 } },
          { type: "anchor", id: 4, x: 10, y: -10 },
        ],
      },
      // The weight, hanging plumb under the peg's far corner.
      {
        kind: "rigid",
        x: 210,
        y: -380,
        rot: 0,
        friction: 1,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 20, h: 80 } },
          { type: "anchor", id: 2, x: 0, y: -40 },
        ],
      },
      // Something for the ball to hook, well away from the rig.
      {
        kind: "static",
        x: -300,
        y: -900,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 200, h: 40 } }],
      },
    ],
    chains: [{ a: 1, b: 2, via: [3, 4] }],
  } as RawLevelData;

  const run = (label: string, step: (level: BallLevel, f: number) => void): void => {
    const level = new BallLevel(raw);
    const chain = level.sceneChains[0]!;
    const weight = chain.rope.end.contact.obj as RigidBody2D;
    const slab = chain.rope.start.contact.obj as RigidBody2D;
    const slab0 = slab.globalPosition;
    const authored = chain.rope.maxRopeLength;
    let y120 = 0;
    let worstLease = 0;
    let worstOver = 0;
    for (let f = 1; f <= 420; f++) {
      step(level, f);
      if (f === 120) y120 = weight.globalPosition.y;
      if (f >= 120) {
        worstLease = Math.max(worstLease, chain.rope.blockedSlack);
        worstOver = Math.max(worstOver, chain.rope.blockedSlack + chain.rope.overLength);
      }
    }
    const crept = weight.globalPosition.y - y120;
    check(
      `${label}: the chain runs over the post and the peg, and the slab stays wedged (${chain.rope.path().length} nodes, slab moved ${(slab.globalPosition.distanceTo(slab0) * 1000).toFixed(1)} mm, ${Math.abs(wrapAngle(slab.globalRotation)).toFixed(3)} rad)`,
      // 7 mm and 0.014 rad measured: the slab settling into its corner off
      // the authored spot, not a slab going anywhere.
      chain.rope.path().length >= 4 &&
        slab.globalPosition.distanceTo(slab0) < 0.02 &&
        Math.abs(wrapAngle(slab.globalRotation)) < 0.05,
    );
    check(`${label}: nothing is leased (worst ${(worstLease * 1000).toFixed(2)} mm)`, worstLease <= 0.001);
    check(
      `${label}: the chain stays at its authored length (worst ${(worstOver * 1000).toFixed(2)} mm over ${authored.toFixed(3)} m, bar ${CHAIN_TOLERANCE * 1000})`,
      worstOver <= CHAIN_TOLERANCE,
    );
    check(
      `${label}: the weight does not creep (${(crept * 1000).toFixed(1)} mm between f120 and f420, bar 5)`,
      Math.abs(crept) <= 0.005,
    );
  };

  // The scene set stepped alone: no ball input, the ball falling far away.
  run("alone ", (level) => level.physicsProcess(emptyFrameInput(), DT));
  // ...and with the ball hooked to the static above it, which is the frame
  // that settles the scene set twice.
  let prev = emptyFrameInput();
  run("hooked", (level, f) => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(f > 5, prev.fire),
      mouseWorldPosition: new Vec2(-3, -9),
    };
    prev = input;
    level.physicsProcess(input, DT);
    if (f === 120) {
      check("hooked: the ball is anchored to the static", level.ball.chain !== null && level.ball.chainAnchored);
    }
  });

  return ok("chain-wedged-end - a refused share goes to the chain's free end, whichever settle finds the block", passed, details);
}

// hung-anchor - a chain-hung anchor cannot be wound into a slingshot.
//
// `cli spring`'s `whirl-anchor` made this statement about a pivot, and a body a
// scene chain holds up is the other free mounting: it orbits the point it hangs
// from as freely as a bar turns on its bearing. The winch's governor leaked
// through it the same way, by a different hole. The spin-share rollback - what
// takes the kinematic aim's share of the chain solve back off the anchor, on the
// grounds that the unwind is about to refuse that rotation anyway - skipped
// every body a scene constraint held. The reason it did is sound where it
// applies: for a set the coupled sweep has CONVERGED, the sweep has already
// apportioned the correction between the ball and the anchor, and rolling one
// end of that back re-breaks a constraint the sweep had just satisfied. But an
// ordinary scene set is NOT converged - it is gated on the coupling's residual
// alone and left over its own tolerance on 1616 frames of 1618 - so there was
// no apportionment there to be coherent with, and the exclusion simply handed
// the anchor the spin (see the rollback in `BallLevel`'s chain phase).
//
// A ball wound up into a hanging weight was therefore hauling that weight, and
// paying it, for winding that never happened: 0.55 rad of aim a frame onto a
// ball whose net turn was exactly zero, the anchor credited for the whole of it
// every frame, and the two of them accelerating together from 3 to 25 m/s over
// 35 frames while the stall lease let the chain out from 1.18 m to 1.80
// (`session-215f`, reported as being flung across the level on winding up into a
// body suspended on a chain). It is `session-265f` - the anchor fed a share of
// the spin every frame and keeping it - wearing the one mounting that fix did
// not cover, and it replays HEALTHY: the energy monitor disarms on any frame the
// aim is turning the ball, which is every frame of this.
//
// The control is the same weight bolted to the ceiling rather than hung from it,
// whipped with identical inputs, so the mounting is the only difference between
// the two legs and a bar the hung leg fails and the static leg passes is a
// statement about the mounting rather than about the rig.
// ---------------------------------------------------------------------------
function caseHungAnchor(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // A half-metre weight a metre above the ball's head, hung from the ceiling on
  // 5.3 m of chain: long enough that the weight is free to orbit anywhere the
  // ball's own 1.8 m chain can whirl it, which is the bearing this is about, and
  // that neither of them ever reaches the ceiling itself.
  const build = (hung: boolean): BallLevel =>
    new BallLevel({
      player: { x: 0, y: -10, radius: 8 },
      bodies: [
        {
          kind: "static",
          x: 0,
          y: -760,
          rot: 0,
          friction: 1,
          objects: [
            { type: "collision", shape: { kind: "rect", w: 800, h: 40 } },
            { type: "anchor", id: 1, x: 0, y: 20 },
          ],
        },
        {
          kind: hung ? "rigid" : "static",
          x: 0,
          y: -160,
          rot: 0,
          friction: 1,
          objects: [
            { type: "collision", shape: { kind: "circle", r: 50 } },
            { type: "anchor", id: 2, x: 0, y: -50 },
          ],
        },
      ],
      chains: hung ? [{ a: 1, b: 2 }] : [],
    } as RawLevelData);

  const run = (hung: boolean): { maxV: number; maxWeightV: number; grew: number } => {
    const level = build(hung);
    const weight = level.bodies.find(
      (b): b is RigidBody2D => b !== level.ball && b instanceof RigidBody2D,
    );
    let prev = emptyFrameInput();
    const feed = (aim: Vec2): void => {
      const input: FrameInput = {
        ...emptyFrameInput(),
        fire: button(true, prev.fire),
        mouseWorldPosition: aim,
      };
      prev = input;
      level.physicsProcess(input, DT);
    };
    // Fire straight up at the weight and hold the aim there: the wind-up hauls
    // the ball up its own chain until it is riding the thing it is anchored to,
    // which is the state `session-215f` was whirled out of.
    for (let f = 0; f < 240; f++) feed(new Vec2(0, -1.6));
    check(
      `${hung ? "hung  " : "static"}: the chain is anchored to the weight`,
      level.ball.chain !== null && !(level.ball.chain.end.contact.obj instanceof BallHook),
    );
    // Whipped in circles at a hand's pace, as `whirl-anchor` whips its bar: a
    // full turn every 0.8 s, which is the rate `session-215f` was played at.
    const start = level.ball.loopDirection.angle();
    const anchoredAt = level.ball.chain?.maxRopeLength ?? 0;
    let maxV = 0;
    let maxWeightV = 0;
    let grew = 0;
    for (let f = 0; f < 600; f++) {
      const angle = start + (f / 48) * Math.PI * 2;
      feed(level.ball.globalPosition.add(new Vec2(Math.cos(angle), Math.sin(angle)).mul(2)));
      maxV = Math.max(maxV, level.ball.linearVelocity.length());
      if (weight) maxWeightV = Math.max(maxWeightV, weight.linearVelocity.length());
      if (level.ball.chain) {
        grew = Math.max(grew, level.ball.chain.maxRopeLength - anchoredAt);
      }
    }
    check(
      `${hung ? "hung  " : "static"}: still anchored after 10 s of whipping`,
      level.ball.chain !== null && !(level.ball.chain.end.contact.obj instanceof BallHook),
    );
    return { maxV, maxWeightV, grew };
  };

  // The governed control. 1.6 m/s measured, whichever way the rollback goes:
  // a static anchor is not a body the rollback can reach, so anything moving
  // here means the rig has changed rather than the mounting.
  const ctl = run(false);
  check(`static control is governed (peak ${ctl.maxV.toFixed(1)} m/s, bar 4)`, ctl.maxV < 4);
  // The hung leg. 2.0 m/s and 1.9 with the rollback reaching it, 8.5 and 9.6
  // without: the bars sit between the two regimes. The rig is deliberately
  // milder than `session-215f`'s 25 m/s - a short chain wound onto a weight the
  // ball can ride, rather than that level's long swing - because what is being
  // asserted is that the anchor is not fed the spin at all, and the pump shows
  // up in the first second either way.
  const hung = run(true);
  check(`the ball is never slung (peak ${hung.maxV.toFixed(1)} m/s, bar 5)`, hung.maxV < 5);
  check(
    `the weight is never dragged off (peak ${hung.maxWeightV.toFixed(1)} m/s, bar 5)`,
    hung.maxWeightV < 5,
  );
  // The degenerate way the two above could pass: a ball that is not slung
  // because its chain paid out and left it dangling. `maxRopeLength` is the
  // length the chain actually HAS, and the stall lease is a lease against it
  // rather than a payment into it (`Rope.blockedSlack`) - a ball wound tight
  // onto its anchor leases 45 cm here, holds it while the block lasts and hands
  // it back, and the length underneath never moves.
  check(
    `the chain never grows (${(hung.grew * 100).toFixed(1)}cm past its anchored length, bar 1)`,
    hung.grew < 0.01,
  );

  return ok("hung-anchor - a chain-hung anchor cannot be wound into a slingshot", passed, details);
}

// ---------------------------------------------------------------------------
// plank-haul - a chain-held plank hauled down onto its feet stays on them.
//
// `plank-anchor`'s statement, for the plank a SCENE CHAIN holds. That case's
// plank is held by nothing but the feet it lies on, so the ball's phase closes
// it against them itself (`refuseRopeBodiesIntoStatics`, at the pushed point
// and in rotation). A plank with a scene chain on its end is a scene-held body
// instead, and the scene settle closed it with a TRANSLATION out of the deepest
// overlap (`World.depenetrateRigid`) - which for a plank hauled down by one end
// is the wrong answer, and a compounding one. The solve turns the plank about
// its centre far more than it moves it (35 mm down at the hauled end, 7 mm UP
// at the far one, for 14 mm at the centre); the foot's translation push then
// lifts the whole plank by the near end's depth, the far end included, and the
// phase's books read that as upward motion earned and a turn kept: -0.7 m/s and
// -0.7 rad/s on the snap frame, -2.2 and -1.7 the next, -3.9 and -3.0, -5.1 and
// -4.0, until at -6.5 m/s and -6.7 rad/s the plank left both feet and
// cartwheeled away on its own chain - `session-193f`, a 91 kg plank on two
// feet with the ball hooked to its underside while falling at 3.5 m/s, read
// from the game as pulling the plank down making it fly up. HEALTHY on every
// invariant: the energy monitor is disarmed while the aim turns the ball, and
// the rest are about the ball.
//
// The scene settle now pushes out at the point and through the body's inertia
// too (`World.depenetrateRigidAtPoints`), so the foot turns the plank back out
// the way the haul turned it in, and the frame's net displacement is the
// nothing a plank on two feet actually did. And a scene-held body the feet
// refused is handed to the ball's chain as blocked, so the ball takes the
// correction its anchor could not (`Rope.solveLengthHolding`) and is arrested
// by the plank rather than left falling under it.
//
// The rig is `plank-anchor`'s, with a slack scene chain from the plank's near
// end to a hitching post above it - slack so it carries nothing, there so the
// plank is scene-held - and twenty frames of fall before the shot, which is the
// recording's snap. The bars are `plank-anchor`'s: the plank never tips, never
// leaves its feet, ends at rest on both, and the ball hangs from it; plus the
// launch itself, which is a plank peak speed of 6.5 m/s against a bar of 0.5.
// ---------------------------------------------------------------------------
function casePlankHaul(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  const post = (x: number, verts: { x: number; y: number }[]): RawLevelData["bodies"][number] =>
    ({
      kind: "static",
      x,
      y: -280,
      rot: 0,
      friction: 1,
      objects: [{ type: "collision", shape: { kind: "poly", verts } }],
    }) as RawLevelData["bodies"][number];
  const level = new BallLevel({
    player: { x: -107, y: -190, radius: 8 },
    bodies: [
      post(-180, [
        { x: 0, y: -50 },
        { x: 0, y: 0 },
        { x: 40, y: 0 },
        { x: 40, y: 20 },
        { x: -20, y: 20 },
        { x: -20, y: -50 },
      ]),
      post(100, [
        { x: 0, y: 0 },
        { x: 0, y: -70 },
        { x: 20, y: -70 },
        { x: 20, y: 20 },
        { x: -70, y: 20 },
        { x: -70, y: 0 },
      ]),
      {
        kind: "rigid",
        x: -40,
        y: -285,
        rot: 0,
        friction: 1,
        objects: [
          { type: "collision", thickness: 50, shape: { kind: "rect", w: 260, h: 10 } },
          { type: "anchor", id: 1, x: -111, y: -5 },
        ],
      },
      // The hitching post, well above the plank's near end.
      {
        kind: "static",
        x: -150,
        y: -520,
        rot: 0,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 20, h: 20 } },
          { type: "anchor", id: 2, x: 0, y: 10 },
        ],
      },
    ],
    // 2.25 m from post to plank end; 30 cm of slack.
    chains: [{ a: 2, b: 1, length: 255 }],
  } as RawLevelData);
  const plank = level.bodies.find(
    (b): b is RigidBody2D => b !== level.ball && b instanceof RigidBody2D,
  );
  check("the plank was built", plank !== undefined);
  check("the plank is held by a scene chain", level.sceneChains.length === 1 && plank !== undefined && level.sceneChains[0]!.holds(plank));
  if (!plank) return ok("plank-haul - a chain-held plank hauled down onto its feet stays on them", false, details);
  const statics = level.world.bodies.filter(
    (b): b is StaticBody2D => b instanceof StaticBody2D && b.hasShape(),
  );
  const restY = plank.globalPosition.y;
  const embed = (): number => {
    let worst = 0;
    for (const shape of plank.getShapes()) {
      for (const st of statics) {
        for (const other of st.getShapes()) {
          for (const c of shapeContacts(shape, other)) worst = Math.max(worst, c.depth);
        }
      }
    }
    return worst;
  };

  let prev = emptyFrameInput();
  const feed = (fire: boolean, aim: Vec2): void => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(fire, prev.fire),
      mouseWorldPosition: aim,
    };
    prev = input;
    level.physicsProcess(input, DT);
  };
  const anchor = new Vec2(-1.07, -2.85);
  for (let f = 0; f < 20; f++) feed(false, anchor);
  let speedAtAttach = 0;
  let maxEmbed = 0;
  let maxTilt = 0;
  let maxDrop = 0;
  let maxLift = 0;
  let maxPlankV = 0;
  let maxBallVAfter = 0;
  let anchoredAt = -1;
  for (let f = 0; f < 300; f++) {
    const speedBefore = level.ball.linearVelocity.length();
    feed(true, anchor);
    const chain = level.ball.chain;
    const anchored =
      chain !== null && !(chain.end.contact.obj instanceof BallHook) && level.ball.chainAnchored;
    if (anchored && anchoredAt < 0) {
      anchoredAt = f;
      // The speed the ball ARRIVED at, the frame before the anchor: the
      // ball's chain as a row of the island catches it in the frame it
      // attaches (0.20 m/s left of 2.78 on that frame), where the positional
      // phase re-took the birth length and caught it a frame later.
      speedAtAttach = speedBefore;
    } else if (anchored) {
      maxBallVAfter = Math.max(maxBallVAfter, level.ball.linearVelocity.length());
    }
    maxEmbed = Math.max(maxEmbed, embed());
    maxTilt = Math.max(maxTilt, Math.abs(wrapAngle(plank.globalRotation)));
    maxDrop = Math.max(maxDrop, plank.globalPosition.y - restY);
    maxLift = Math.max(maxLift, restY - plank.globalPosition.y);
    maxPlankV = Math.max(maxPlankV, plank.linearVelocity.length());
  }
  const chain = level.ball.chain;
  check(
    `the chain anchored to the plank (frame ${anchoredAt})`,
    anchoredAt >= 0 && chain !== null && chain.end.contact.obj === plank,
  );
  check(
    `the ball was falling when it caught (${speedAtAttach.toFixed(2)} m/s, need 2.5)`,
    speedAtAttach > 2.5,
  );
  check(`the plank is never launched (peak ${maxPlankV.toFixed(2)} m/s, bar 0.5)`, maxPlankV < 0.5);
  check(`the plank never tips (${maxTilt.toFixed(3)} rad, bar 0.08)`, maxTilt < 0.08);
  check(`the plank never leaves its feet (${(maxLift * 1000).toFixed(1)} mm above rest, bar 20)`, maxLift < 0.02);
  check(`the plank never sinks (${(maxDrop * 1000).toFixed(1)} mm below rest, bar 20)`, maxDrop < 0.02);
  check(`the plank never stands in a post (${(maxEmbed * 1000).toFixed(1)} mm, bar 15)`, maxEmbed < 0.015);
  check(
    `and is back at rest on both posts (${((plank.globalPosition.y - restY) * 1000).toFixed(1)} mm, ${wrapAngle(plank.globalRotation).toFixed(4)} rad)`,
    Math.abs(plank.globalPosition.y - restY) < 0.005 && Math.abs(wrapAngle(plank.globalRotation)) < 0.01,
  );
  // Arrested, not slung: once caught the ball never moves faster than it was
  // falling when the chain took it, and it ends hanging under the plank.
  check(
    `the ball is arrested by the plank rather than slung (peak ${maxBallVAfter.toFixed(2)} m/s after the catch, no more than the ${speedAtAttach.toFixed(2)} it caught at)`,
    maxBallVAfter <= speedAtAttach,
  );
  check(
    `...and ends hanging from it (${level.ball.linearVelocity.length().toFixed(2)} m/s, bar 0.5; ${chain ? (chain.overLength * 1000).toFixed(1) : "-"} mm over length, bar ${CHAIN_TOLERANCE * 1000})`,
    level.ball.linearVelocity.length() < 0.5 && chain !== null && chain.overLength <= CHAIN_TOLERANCE,
  );

  return ok("plank-haul - a chain-held plank hauled down onto its feet stays on them", passed, details);
}

// ---------------------------------------------------------------------------
// plank-anchor - a plank the ball hangs from stays on the posts it rests on.
//
// A rigid body the ball's chain is anchored to is a chain-hung body: the solve
// writes its correction straight onto it and pays it velocity for the move,
// Δposition over Δt, which is honest only if the correction is the last word on
// where the body ends up. For an anchor RESTING ON static geometry it was not,
// and nothing closed the phase for it - `settleChainBodies` closes a scene
// chain's bodies against the scenery, and the ball's own anchor is held by no
// scene chain. So the plank kept a credit for a move the foot under it had
// refused, next frame's contact pushed it back out and killed the approach, and
// the chain re-measured a gap that was the push-out plus what the credit had
// carried the plank in the meantime: gain above one. `session-133f` is a 91 kg
// plank across two L-shaped posts, the ball re-hooked to it while falling at
// 1.7 m/s. The snap credited the plank 0.37 m/s and 0.48 rad/s, the credited
// spin lifted its far end off the far post within a frame, the near post could
// then only pivot it on its corner, and it went 1.9, 2.5, 3.0, 3.6, 4.1 m/s
// downward over five frames until its end stood 89 mm inside a 200 mm foot and
// it fell through. HEALTHY on every invariant, all of which are about the ball.
//
// The chain phase now closes its own path bodies against the statics the way
// it closes a scene set's (`refuseRopeBodiesIntoStatics`), and the refusal is
// taken at the PUSHED POINT through the body's inertia, not as a clamp on the
// centre: with the centre clamped alone the plank's spin was kept, its end
// turned a little further into the foot each frame, and it fell through more
// slowly (see `refuseIntoSurfaces`).
//
// The rig is the recording's own geometry, with the ball dropped and re-hooked
// so the chain goes taut on a ball already falling at 2 m/s - the snap that
// starts it. Twelve frames of free fall before the shot is what the recording
// had; a ball hooked while resting never reproduced it.
// ---------------------------------------------------------------------------
function casePlankAnchor(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // Two L-shaped posts, feet facing inward, and a 2.6 m plank lying across them
  // with 30 cm of each end on a foot (scene px; the plank's rest is y = -285,
  // the feet's tops at y = -280).
  const post = (x: number, verts: { x: number; y: number }[]): RawLevelData["bodies"][number] =>
    ({
      kind: "static",
      x,
      y: -280,
      rot: 0,
      friction: 1,
      objects: [{ type: "collision", shape: { kind: "poly", verts } }],
    }) as RawLevelData["bodies"][number];
  const level = new BallLevel({
    player: { x: -107, y: -190, radius: 8 },
    bodies: [
      post(-180, [
        { x: 0, y: -50 },
        { x: 0, y: 0 },
        { x: 40, y: 0 },
        { x: 40, y: 20 },
        { x: -20, y: 20 },
        { x: -20, y: -50 },
      ]),
      post(100, [
        { x: 0, y: 0 },
        { x: 0, y: -70 },
        { x: 20, y: -70 },
        { x: 20, y: 20 },
        { x: -70, y: 20 },
        { x: -70, y: 0 },
      ]),
      {
        kind: "rigid",
        x: -40,
        y: -285,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", thickness: 50, shape: { kind: "rect", w: 260, h: 10 } }],
      },
    ],
  } as RawLevelData);
  const plank = level.bodies.find(
    (b): b is RigidBody2D => b !== level.ball && b instanceof RigidBody2D,
  );
  check("the plank was built", plank !== undefined);
  if (!plank) return ok("plank-anchor - a plank the ball hangs from stays on its posts", false, details);
  const statics = level.world.bodies.filter(
    (b): b is StaticBody2D => b instanceof StaticBody2D && b.hasShape(),
  );
  const restY = plank.globalPosition.y;

  // The plank's deepest standing in either post, along any manifold point.
  const embed = (): number => {
    let worst = 0;
    for (const shape of plank.getShapes()) {
      for (const st of statics) {
        for (const other of st.getShapes()) {
          for (const c of shapeContacts(shape, other)) worst = Math.max(worst, c.depth);
        }
      }
    }
    return worst;
  };

  let prev = emptyFrameInput();
  const feed = (fire: boolean, aim: Vec2): void => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(fire, prev.fire),
      mouseWorldPosition: aim,
    };
    prev = input;
    level.physicsProcess(input, DT);
  };
  const anchor = new Vec2(-1.07, -2.85);
  // Twelve frames of free fall, then the shot straight up at the plank.
  for (let f = 0; f < 12; f++) feed(false, anchor);
  let speedAtAttach = 0;
  let maxEmbed = 0;
  let maxTilt = 0;
  let maxDrop = 0;
  let maxBallV = 0;
  let anchoredAt = -1;
  for (let f = 0; f < 300; f++) {
    const speedBefore = level.ball.linearVelocity.length();
    feed(true, anchor);
    const chain = level.ball.chain;
    const anchored =
      chain !== null && !(chain.end.contact.obj instanceof BallHook) && level.ball.chainAnchored;
    if (anchored && anchoredAt < 0) {
      anchoredAt = f;
      // The speed it arrived at (see `plank-haul`).
      speedAtAttach = speedBefore;
    }
    maxEmbed = Math.max(maxEmbed, embed());
    maxTilt = Math.max(maxTilt, Math.abs(wrapAngle(plank.globalRotation)));
    maxDrop = Math.max(maxDrop, plank.globalPosition.y - restY);
    maxBallV = Math.max(maxBallV, level.ball.linearVelocity.length());
  }
  const chain = level.ball.chain;
  check(
    `the chain anchored to the plank (frame ${anchoredAt})`,
    anchoredAt >= 0 && chain !== null && chain.end.contact.obj === plank,
  );
  // The snap: 2.0 m/s measured, which is what makes the first correction a
  // shove rather than gravity's own step.
  check(
    `the ball was falling when it caught (${speedAtAttach.toFixed(2)} m/s, need 1.5)`,
    speedAtAttach > 1.5,
  );
  // 105 mm on the old physics, on its way through the foot; 1.2 mm of transient
  // at the snap now, inside the contact skin.
  check(`the plank never stands in a post (${(maxEmbed * 1000).toFixed(1)} mm, bar 15)`, maxEmbed < 0.015);
  // Fell clean through and turned over (3.1 rad, 123 m down, the ball slung at
  // 49 m/s) before; 0.002 rad now - the snap rocks it and both feet take it
  // back.
  check(`the plank never tips (${maxTilt.toFixed(3)} rad, bar 0.08)`, maxTilt < 0.08);
  check(`the plank never sinks (${(maxDrop * 1000).toFixed(1)} mm below rest, bar 20)`, maxDrop < 0.02);
  // 1.5 mm up and 0.001 rad measured, which is inside the 2.7 mm sawtooth a
  // resting body's gravity step and push-out make of "at rest" here; the
  // translation-only push-out settled 9.3 mm up and 0.007 rad, a plank standing
  // on its near tip with its far end lifted off the post (see
  // `World.depenetrateRigidAtPoints`).
  check(
    `and is back at rest on both posts (${((plank.globalPosition.y - restY) * 1000).toFixed(1)} mm, ${wrapAngle(plank.globalRotation).toFixed(4)} rad)`,
    Math.abs(plank.globalPosition.y - restY) < 0.005 && Math.abs(wrapAngle(plank.globalRotation)) < 0.01,
  );
  check(`the ball hangs from it rather than being slung (peak ${maxBallV.toFixed(2)} m/s, bar 4)`, maxBallV < 4);

  return ok("plank-anchor - a plank the ball hangs from stays on its posts", passed, details);
}

// ---------------------------------------------------------------------------
// point-blank-turn - a ball anchored point-blank, its chain leaving it
// radially, still turns to follow the aim while it rests against the anchor.
//
// The wind-stall latch (`BallPlayer.windStall`) fires when the unwind refunds
// the whole of the aim's turn while the ball rests against a body on its path,
// and the unwind refunds whatever of its window the STANDING over-length asks
// for - which for a ball pressed against its anchor is millimetres of push-out
// every frame, nothing to do with the spin. A chain leaving the ball radially
// winds almost nothing per radian, so a tiny ask there (the aim resting near
// the loop) was refunded 100% by geometry, latched the stall, and the steering
// was dead through a 200 degree sweep of the aim (`session-287f` f181-245).
// The latch now asks for a spool at rim scale (`STALL_LATCH_SPOOL_SHARE`): a
// turn that winds nothing is not a wind-up the chain can refuse.
//
// The rig is the recording's: a heavy pivot disc, the ball touching its side
// and throwing point-blank into it, the aim then held ON the anchor so the loop
// tracks the chain and the chain leaves the ball radially (asserted, as the
// rig's precondition), then the aim resting a hair ahead of the loop before
// sweeping half a turn. The ball must not latch on the rest and must follow
// the sweep. The wound-tight endgame the latch DOES exist for is `ball-sparks`
// `wound`, and this same rig reaches it too: once the sweep has wound the
// chain to its length the spool is the rim's and the stall latches, as it
// should.
export function casePointBlankTurn(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // An 80 cm steel disc on a centre bearing; the ball spawns touching its
  // right-hand side, level with the axle.
  //
  // The bearing is SPRUNG (4 Hz, critically damped), and that is what makes
  // the rig the recording's question rather than a different one: a 176 kg
  // ball resting on the side of a free disc is 1587 N·m about its axle, and
  // the ball's chain as a row of the island turns the disc under it as
  // gravity says (its angular momentum followed the gravity torque within
  // 7%), so the ball fell away round it and never rested against the face.
  // The positional phase held the free disc nearly still - 13 N·m of the
  // 1587 - which is the only reason the free-disc rig ever rested. Sprung, the
  // disc gives 0.0025 rad under the ball and the face is still there.
  const level = new BallLevel({
    player: { x: 92, y: -300, radius: 12 },
    bodies: [
      {
        kind: "rigid",
        x: 0,
        y: -300,
        rot: 0,
        friction: 1,
        pivot: true,
        pivotFreq: 4,
        pivotDamping: 1,
        objects: [{ type: "collision", material: "steel", shape: { kind: "circle", r: 80 } }],
      },
    ],
  } as RawLevelData);
  const disc = level.bodies.find(
    (b): b is RigidBody2D => b instanceof RigidBody2D && b !== level.ball,
  )!;
  let prev = emptyFrameInput();
  const feed = (aim: Vec2): void => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(true, prev.fire),
      mouseWorldPosition: aim,
    };
    prev = input;
    level.physicsProcess(input, DT);
  };
  const anchored = (): boolean => level.ball.chain?.end.contact.obj === disc;
  // Point-blank into the disc's lower side, then hold the aim on the anchor
  // while the catch settles: the ball ends resting against the face just
  // below its anchor with the loop pointing at it.
  for (let f = 0; f < 60; f++) {
    feed(anchored() ? level.ball.chain!.end.contact.globalPosition : new Vec2(0.7, -3.25));
  }
  check("the chain is anchored to the disc", anchored());
  const touching = level.world.frameContacts.some(
    (c) => (c.a === level.ball && c.b === disc) || (c.a === disc && c.b === level.ball),
  );
  check("and the ball rests against the disc", touching);

  // The aim a hair ahead of the loop for eight frames - the ask the
  // recording's latch fired on - with the spool read on the first of them,
  // which is the frame the latch used to fire on.
  const start = level.ball.loopDirection.angle();
  const dir = -1;
  let spool = Infinity;
  for (let f = 0; f < 8; f++) {
    const a = start + dir * 0.02;
    feed(level.ball.globalPosition.add(new Vec2(Math.cos(a), Math.sin(a)).mul(2)));
    if (f === 0 && level.ball.chain) {
      spool = Math.abs(level.ball.chain.lengthPerRadian(level.ball));
    }
  }
  const rim = level.ball.radius;
  check(
    `the chain leaves the ball radially (spool ${(spool / rim).toFixed(2)} of the rim on the first rest frame, under 0.15)`,
    spool < 0.15 * rim,
  );

  // Then swept half a turn onward over 90 frames: the ball must follow. It
  // follows as far as the spin motor's rating carries it: this sweep winds the
  // chain on, and a 176 kg ball wound in point-blank climbs round the disc as
  // it turns, at the motor's full torque the whole way. Under the kinematic
  // spin it turned 1.0 rad or more; driven, the steering is never refused
  // outright (there is no latch to fire) and what is asked of it is that it
  // keeps driving toward the aim and the ball keeps turning with it.
  const rotations: number[] = [];
  let driving = 0;
  for (let f = 0; f < 90; f++) {
    const a = start + dir * (0.02 + (Math.PI * f) / 90);
    feed(level.ball.globalPosition.add(new Vec2(Math.cos(a), Math.sin(a)).mul(2)));
    rotations.push(level.ball.globalRotation);
    if (f >= 10 && level.ball.spinMotorTorque * dir > 0) driving++;
  }
  const turned = rotationSpan(rotations);
  const onward = (rotations[rotations.length - 1]! - rotations[0]!) * dir;
  check(`the steering drives the sweep every frame once it is under way (${driving} of 80)`, driving === 80);
  check(
    `the ball follows the sweep (turned ${turned.toFixed(2)} rad of a ${Math.PI.toFixed(2)} rad sweep, all of it onward, floor 0.5)`,
    turned >= 0.5 && Math.abs(onward - turned) < 1e-9,
  );

  return ok("point-blank-turn - a radially anchored ball still turns against its anchor", passed, details);
}

// ---------------------------------------------------------------------------
// wound-tight - a ball that winds its whole chain onto itself comes to rest
// against its anchor body with the anchor on its rim, nothing over length,
// and the steering latched.
//
// This is `session-611f`'s endgame: a ball wound along the floor into a heavy
// slab it is anchored to, the chain all coil, the anchor exactly where the ball
// touches the slab. There the unwind's search stood still - `used 0%` for
// forty frames - while the aim went on winding at the full frame's turn, and
// the chain ran 26 cm over its 1.1 m. The coil's nodes ride the body, and its
// last one is the point the rope leaves the rim at: a tangent fixed in the
// world by the anchor, not a material point. Riding the body, that point slid
// round the rim away from an anchor sitting on it, the chord back to the anchor
// grew with every candidate rotation in either direction, and the search found
// nothing to improve. Now every candidate is measured with the coil brought to
// it (`syncCoil` at each, and a rim-projected leaving point once the anchor is
// on or inside the circle), so a turn back really does shorten the path.
//
// The rig: a 60 cm steel cube on the floor, the ball a metre to its left,
// thrown at the cube's face at the ball's own resting height so the anchor is
// where the ball will touch, then the aim held a little ahead of the loop so the
// ball winds itself along the floor and into the face. Once there, the ball
// rests on the floor with the anchor on its rim and the chain at its length.
// On the tree this was found on, the search's failure let the aim keep winding
// for six frames and the winch ride the ball 85 mm up the face, where it hung
// with 5.7 mm over length on a 2.5 mm lease.
export function caseWoundTight(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  const level = new BallLevel({
    player: { x: -160, y: -20, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 20,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 2000, h: 40 } }],
      },
      {
        kind: "rigid",
        x: 0,
        y: -30,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", material: "steel", shape: { kind: "rect", w: 60, h: 60 } }],
      },
    ],
  } as RawLevelData);
  const slab = level.bodies.find(
    (b): b is RigidBody2D => b instanceof RigidBody2D && b !== level.ball,
  )!;
  let prev = emptyFrameInput();
  const feed = (fire: boolean, aim: Vec2): void => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(fire, prev.fire),
      mouseWorldPosition: aim,
    };
    prev = input;
    level.physicsProcess(input, DT);
  };
  const anchored = (): boolean => level.ball.chain?.end.contact.obj === slab;
  const rim = level.ball.radius;
  // Settle on the floor, then throw at the face at the ball's own height and
  // hold the aim on the anchor while the catch settles.
  for (let f = 0; f < 30; f++) feed(false, Vec2.ZERO);
  const restY = level.ball.globalPosition.y;
  for (let f = 0; f < 40; f++) {
    feed(true, anchored() ? level.ball.chain!.end.contact.globalPosition : new Vec2(-0.3, restY));
  }
  check("the chain is anchored to the slab", anchored());
  const anchor = level.ball.chain!.end.contact.globalPosition;
  // The anchor is the cuff's hinge, which sits half the bar's thickness off
  // the line the bite was made along (on whichever side the cuff turned to),
  // so a throw along the ball's resting height anchors within that of it.
  const hingeOff = MANACLE_THICKNESS / 2 + 0.001;
  check(
    `at the ball's resting height, as near as the cuff's hinge sits to its bite (${(Math.abs(anchor.y - restY) * 1000).toFixed(1)} mm off, under ${(hingeOff * 1000).toFixed(0)})`,
    Math.abs(anchor.y - restY) < hingeOff,
  );

  // The aim half a radian ahead of the loop, re-read against the loop every
  // frame so the steering never reaches it: a steady wind-up along the floor.
  const AIM_ERROR = 0.5;
  const row = (level as unknown as { ballRow: BallChainRow | null }).ballRow;
  let worstOver = 0;
  let stalledFrames = 0;
  let turned = 0;
  let previous = level.ball.globalRotation;
  for (let f = 0; f < 300; f++) {
    const at = level.ball.globalPosition;
    feed(true, at.add(level.ball.loopDirection.rotated(AIM_ERROR).mul(5)));
    const chain = level.ball.chain!;
    // The last half: the ball has arrived, and what stands over length there,
    // past the length row's own stretch under the motor's pull (`stretch`),
    // is chain the frame handed out and nothing else.
    if (f < 150) {
      previous = level.ball.globalRotation;
      continue;
    }
    const stretch = row?.stretch() ?? 0;
    worstOver = Math.max(worstOver, chain.getCurrentLength() - chain.maxRopeLength - stretch);
    if (Math.abs(level.ball.spinMotorTorque) >= BallPlayer.SPIN_MOTOR_TORQUE * 0.99) stalledFrames++;
    turned += Math.abs(level.ball.globalRotation - previous);
    previous = level.ball.globalRotation;
  }
  const chain = level.ball.chain!;
  const at = level.ball.globalPosition;
  const anchorOffRim = chain.end.contact.globalPosition.distanceTo(at) - rim;
  const touching = level.world.frameContacts.some(
    (c) => (c.a === level.ball && c.b === slab) || (c.a === slab && c.b === level.ball),
  );
  const spool = Math.abs(chain.lengthPerRadian(level.ball));
  check("the ball ends resting against the slab", touching);
  // The manacle stands proud of the face it bit, hinge out, and the ball wound
  // up to it meets the cuff before it meets the face: a bar the ball's own
  // spin rides up onto while the chain is still winding (tethered, the ball may
  // climb what it is anchored to - that is the wind-up), until it sits in the
  // POCKET between the cuff's outer top corner and the face, touching both.
  // That pocket is where a ball touching the face stands with its rim on that
  // corner, and it is as high as the ball may end: any higher is the face
  // being ridden, which is what the unwind's endgame is written to stop.
  const pocket =
    MANACLE_THICKNESS / 2 + Math.sqrt(rim * rim - (rim - MANACLE_REACH) * (rim - MANACLE_REACH));
  check(
    `in the pocket between the cuff and the face, or lower (${((restY - at.y) * 1000).toFixed(1)} mm up, pocket ${(pocket * 1000).toFixed(1)}, floor 0)`,
    restY - at.y > -0.002 && restY - at.y < pocket + 0.002,
  );
  // The hinge pin sits a band's half-width inside the bar's end and half the
  // bar's thickness under its faces, so a ball touching the cuff has the pin
  // that far off its rim and no further than the cuff's own thickness.
  check(
    `with the anchor within the cuff's thickness of its rim (${(anchorOffRim * 1000).toFixed(1)} mm off, under ${(MANACLE_THICKNESS * 1000).toFixed(0)})`,
    Math.abs(anchorOffRim) < MANACLE_THICKNESS,
  );
  check(
    `the chain never stands more than 1 mm past its length and the row's stretch once wound (${(worstOver * 1000).toFixed(2)} mm)`,
    worstOver < 0.001,
  );
  // The winding ends where the chain's pull on the rim meets the spin motor's
  // rating: the motor stalls at its full torque, and that is the whole of what
  // stops the turn (the kinematic spin's wind-stall latch went with it).
  check(`the motor stalled at its rating (${stalledFrames} of the last 150 frames)`, stalledFrames === 150);
  check(`and the ball did not turn again (${turned.toFixed(4)} rad over the last 150 frames)`, turned < 1e-3);
  check(
    `the spool reads the rim (${(spool / rim).toFixed(2)} of it, over 0.9)`,
    spool > 0.9 * rim,
  );

  return ok("wound-tight - a ball wound up to its anchor rests with the anchor on its rim", passed, details);
}

// ---------------------------------------------------------------------------
// converged-aim-hang - a ball hanging against a chain-hung weight, its aim
// reached, still turns when the aim moves on.
//
// The wind-stall latch fires on a turn the unwind refunds (nearly) whole, and
// it read the size of that turn as a share of the ask alone. A proportional
// steering that has REACHED its aim keeps asking for the residual - a few
// thousandths of a radian a second, micrometres of chain at the spool - and a
// ball hanging on a taut chain against the body it is anchored to has that
// refunded whole every frame, because there is nothing there to wind. So the
// moment the ball settled on its aim the stall latched, with nothing refused,
// and it held for as long as the ball kept touching the weight: the steering
// was dead through a 180 degree sweep of the aim on `session-379f` (f301-360),
// on a 7 micrometre ask. The latch now asks for a turn worth a stall - at least
// `STALL_EPSILON` of chain at the spool - before a whole refund means anything.
//
// The rig is the recording's: a 280 kg oak cube on a scene chain, the ball
// touching its left face and throwing point-blank into it, then the aim held
// half a radian off the chain so the steering converges while the ball hangs
// against the face. The ball must not latch on the residual, and must follow
// the aim on when it sweeps half a turn. The wound-tight stall the latch exists
// for (`session-611f` f284, a 3.4 mm ask) sits well above the floor and is
// what `session-611f` in the corpus holds.
export function caseConvergedAimHang(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // A 1 m oak cube hung from a bolt 2.5 m above it; the ball spawns touching
  // its left face, level with its centre.
  const level = new BallLevel({
    player: { x: 1298, y: -1950, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 1360,
        y: -2200,
        rot: 0,
        friction: 1,
        objects: [
          { type: "collision", shape: { kind: "circle", r: 10 } },
          { type: "anchor", id: 1, x: 0, y: 10 },
        ],
      },
      {
        kind: "rigid",
        x: 1360,
        y: -1950,
        rot: 0,
        friction: 1,
        objects: [
          { type: "collision", shape: { kind: "rect", w: 100, h: 100 }, thickness: 40 },
          { type: "anchor", id: 2, x: 0, y: -50 },
        ],
      },
    ],
    chains: [{ a: 1, b: 2 }],
  } as RawLevelData);
  const weight = level.bodies.find(
    (b): b is RigidBody2D => b instanceof RigidBody2D && b !== level.ball,
  )!;
  let prev = emptyFrameInput();
  const feed = (aim: Vec2): void => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(true, prev.fire),
      mouseWorldPosition: aim,
    };
    prev = input;
    level.physicsProcess(input, DT);
  };
  const anchored = (): boolean => level.ball.chain?.end.contact.obj === weight;
  const touching = (): boolean =>
    level.world.frameContacts.some(
      (c) => (c.a === level.ball && c.b === weight) || (c.a === weight && c.b === level.ball),
    );
  // Point-blank into the face just above the ball, then hold the aim on the
  // anchor while the catch settles.
  for (let f = 0; f < 60; f++) {
    feed(anchored() ? level.ball.chain!.end.contact.globalPosition : new Vec2(13.3, -19.7));
  }
  check("the chain is anchored to the weight", anchored());
  check("and the ball hangs against it", touching());

  // The aim held half a radian off the chain for 90 frames: the steering
  // reaches it and then asks for its residual, frame after frame.
  const chainAngle = level.ball.chain!.end.contact.globalPosition
    .sub(level.ball.globalPosition)
    .angle();
  const dir = 1;
  const aimAt = (offset: number): Vec2 =>
    level.ball.globalPosition.add(
      new Vec2(Math.cos(chainAngle + dir * offset), Math.sin(chainAngle + dir * offset)).mul(2),
    );
  // The turn sets the hung pair swinging, and the ball rides at the weight's
  // face as they go, touching it or the cuff seated on it: its gap to the face
  // (in the weight's own frame, the face half its metre out) is read over the
  // last 30 frames and must never open past the cuff's thickness.
  let widest = 0;
  for (let f = 0; f < 90; f++) {
    feed(aimAt(0.5));
    if (f < 60) continue;
    const local = level.ball.globalPosition.sub(weight.globalPosition).rotated(-weight.globalRotation);
    widest = Math.max(widest, -0.5 - local.x - level.ball.radius);
  }
  // Reached to within the floor: the last degree or two of a turn is an ask
  // under `STALL_EPSILON` of chain, which a taut chain refunds and the latch
  // now ignores, so the loop rests that far short of the aim rather than on it.
  const error = Math.abs(wrapAngle(chainAngle + dir * 0.5 - level.ball.loopDirection.angle()));
  check(`the steering reached the aim (${(error * 180 / Math.PI).toFixed(2)} deg off, under 3)`, error < 3 * Math.PI / 180);
  check(
    `while the ball still hangs against the weight (${(widest * 1000).toFixed(1)} mm off its face at most, under ${(MANACLE_THICKNESS * 1000).toFixed(0)})`,
    widest < MANACLE_THICKNESS,
  );

  // Then the aim sweeps half a turn onward over 90 frames: the ball must follow.
  const rotations: number[] = [];
  for (let f = 0; f < 90; f++) {
    feed(aimAt(0.5 + (Math.PI * f) / 90));
    rotations.push(level.ball.globalRotation);
  }
  const turned = rotationSpan(rotations);
  check(
    `the ball follows the sweep (turned ${turned.toFixed(2)} rad of a ${Math.PI.toFixed(2)} rad sweep, floor 1.0)`,
    turned >= 1.0,
  );

  return ok("converged-aim-hang - a ball hanging against its anchor turns on from a reached aim", passed, details);
}

// whirl-lap - an aim circling the ball faster than it can turn winds the chain
// on, all the way.
//
// The steering's spin is proportional to the aim error and so tops out at
// `AIM_TURN_GAIN * pi`, and an aim circling faster than that leaves the loop
// further behind every frame. Read the short way round, the error flipped sign
// the frame the lag passed half a turn, and the ball turned round and unwound
// what the player was winding: `session-150f` of 2026-10-15 whirled at about
// 30 rad/s, the loop fell 179 degrees behind on f122, and the next four frames
// spun at -31 rad/s and gave back 23 cm of chain. The error is now carried on
// from frame to frame (`BallPlayer.aimError`).
//
// The rig is the recording's situation without its level: the ball hanging
// on its chain from a ceiling, the aim whirled around it for fourteen frames
// at two rates above the cap (45 and 60 rad/s, the second reaching the
// one-turn ceiling on the lag), each way round, then held still. The claims
// are signs and bounds only, since how much a whirl should wind is a feel the
// player decides: the aim really does get more than half a turn ahead, the
// ball never turns against the whirl while it lasts, and once the aim stops
// the ball closes the gap the same way round and settles on it.
function caseWhirlLap(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const WHIRL_FRAMES = 14;
  for (const rate of [45, 60]) {
    for (const dir of [1, -1]) {
      const tag = `${rate * dir} rad/s`;
      // A ceiling 1.7 m above the ball, inside the chain's reach.
      const level = new BallLevel({
        player: { x: 1300, y: -1950, radius: 8 },
        bodies: [
          {
            kind: "static",
            x: 1300,
            y: -2130,
            rot: 0,
            friction: 1,
            objects: [{ type: "collision", shape: { kind: "rect", w: 400, h: 20 } }],
          },
        ],
      } as RawLevelData);
      const ball = level.ball;
      let prev = emptyFrameInput();
      const feed = (aim: Vec2): void => {
        const input: FrameInput = {
          ...emptyFrameInput(),
          fire: button(true, prev.fire),
          mouseWorldPosition: aim,
        };
        prev = input;
        level.physicsProcess(input, DT);
      };
      // Thrown straight up, and left to hang still.
      for (let f = 0; f < 90; f++) feed(ball.globalPosition.add(new Vec2(0, -2)));
      check(`${tag}: the chain is anchored to the ceiling`, ball.chainAnchored);

      // The aim's angle about the ball, unwrapped, against the loop's: the
      // lead is how far ahead of the loop the player's aim has really gone.
      const startAim = ball.loopDirection.angle();
      const startRotation = ball.globalRotation;
      let aim = startAim;
      let maxLead = 0;
      let against = 0;
      for (let f = 0; f < WHIRL_FRAMES; f++) {
        aim += dir * rate * DT;
        feed(ball.globalPosition.add(new Vec2(Math.cos(aim), Math.sin(aim)).mul(2)));
        maxLead = Math.max(maxLead, dir * (aim - startAim - (ball.globalRotation - startRotation)));
        if (dir * level.aimSpin < 0) against++;
      }
      check(
        `${tag}: the aim got more than half a turn ahead of the loop (${(maxLead / DEG).toFixed(0)} deg)`,
        maxLead > Math.PI,
      );
      check(`${tag}: and the ball never turned against the whirl (${against} frames did)`, against === 0);

      // The aim held where the whirl left it.
      const rest = ball.globalPosition.add(new Vec2(Math.cos(aim), Math.sin(aim)).mul(2));
      let back = 0;
      for (let f = 0; f < 60; f++) {
        feed(rest);
        if (dir * level.aimSpin < 0) back++;
      }
      const off = Math.abs(
        wrapAngle(rest.sub(ball.globalPosition).angle() - ball.loopDirection.angle()),
      );
      check(`${tag}: the ball closed the gap the same way round (${back} frames turned back)`, back === 0);
      // Or wound up to the anchor on the way: at 60 rad/s the lap asks for
      // 7.3 rad more after the whirl, 0.88 m of a 1 m free span, and a chain
      // that winds every radian it is asked for (the ball's row) brings the
      // ball up against its own mounted cuff 8 degrees short, in the pocket
      // `wound-tight` asserts. Wound tight is the one thing allowed to refuse
      // the turn, so that is the steering working too; the positional phase
      // only settled here because it had lost 2.3 cm of the whirl's winding.
      const anchorBody = ball.chain?.end.contact.obj;
      const againstAnchor = level.world.frameContacts.some(
        (c) => (c.a === ball && c.b === anchorBody) || (c.b === ball && c.a === anchorBody),
      );
      const free = ball.chain?.leavingSpanLength(ball) ?? null;
      check(
        `${tag}: and settled on the aim, or wound tight against its anchor short of it (${(off / DEG).toFixed(2)} deg off, under 3; against the anchor: ${againstAnchor}, free span ${free === null ? "-" : (free * 1000).toFixed(1)} mm)`,
        off < 3 * DEG || againstAnchor,
      );
    }
  }
  return ok("whirl-lap - an aim circling faster than the spin cap winds the chain on", passed, details);
}

// ---------------------------------------------------------------------------
// A shape meets a compound body's SURFACE, not its pieces' (`loopVsLoop`). A
// floor cut into two convex pieces where it bends up 10°: the cut leaves the
// rising piece a seam face and the bend a reflex corner, neither of which is
// anything the floor has. A hook-sized bar with its corner on the bend was
// made a contact against its own end face, its normal straight back along
// the floor, and a hook dragged towards the ball was stopped dead there
// while the chain wound 11 m of coil onto the ball (`session-599f` f116).
// Against the floor's surface it is the slope's face.
function caseSeamReflexCorner(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const rise = Math.tan(10 * DEG);
  const floorPieces = [
    [new Vec2(0, 0), new Vec2(1, 0), new Vec2(1, 0.3), new Vec2(0, 0.3)],
    [new Vec2(1, 0), new Vec2(2, -rise), new Vec2(2, 0.3), new Vec2(1, 0.3)],
  ];
  const slopeOut = new Vec2(-Math.sin(10 * DEG), -Math.cos(10 * DEG));
  const floorIn = (sim: Sim): StaticBody2D => {
    const floor = new StaticBody2D();
    for (const piece of floorPieces) {
      const made = polyShapeCentred(piece);
      floor.addShape(made.shape, made.offset);
    }
    floor.surfaceFriction = 0;
    sim.world.add(floor);
    return floor;
  };
  const length = 2 * MANACLE_REACH;

  // The manifold: the bar resting on the flat piece, its corner on the bend.
  const sim = new Sim("seam-reflex-corner");
  const floor = floorIn(sim);
  const bar = sim.addRigid(rectShape(length, MANACLE_THICKNESS), new Vec2(1 - length / 2, -MANACLE_THICKNESS / 2));
  const rising = floor.getShapes()[1]!;
  const against = shapeContacts(bar.primaryShape(), rising, CONTACT_SLOP);
  const worst = against.length > 0 ? Math.min(...against.map((c) => c.normal.dot(slopeOut))) : 1;
  check(
    `the rising piece meets the bar on its slope (${against.length} points, worst normal ${(Math.acos(Math.min(1, worst)) / DEG).toFixed(1)} deg off the slope's)`,
    against.length > 0 && worst > Math.cos(5 * DEG),
  );
  return ok("seam-reflex-corner - a shape meets a compound body's surface, not its pieces' seams and reflex corners", passed, details);
}

// ---------------------------------------------------------------------------
// `seam-reflex-corner`'s fallback - a contact struck at a corner the body does
// not have is made against the other side's face instead - may only take a
// face the shape actually crosses. A piece walled in by siblings has no face
// left but its far one, which a shape poking across a seam lies wholly short
// of: a stool resting on a terrain's reflex corner, 1 mm into the 5 m quad
// beneath, every face of which but the bottom was a seam, was given that
// bottom - 4.92 m deep, straight down - and the chain phase's push-out sent it
// through the floor (`session-141f` f117).
function caseSeamFallbackCrosses(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const sim = new Sim("seam-fallback-crosses");
  const ground = new StaticBody2D();
  // A block 5 m deep and 40 m wide, as the terrain's quad was, with a skin
  // over it and a sibling either side, so its top and sides are seams and only
  // its bottom is surface. The skin stops at the block's left edge, which
  // leaves (-20, 0) a reflex corner: open above-left.
  const pieces = [
    [new Vec2(-20, 0), new Vec2(20, 0), new Vec2(20, 5), new Vec2(-20, 5)],
    [new Vec2(-20, -0.3), new Vec2(20, -0.3), new Vec2(20, 0), new Vec2(-20, 0)],
    [new Vec2(-23, 0), new Vec2(-20, 0), new Vec2(-20, 5), new Vec2(-23, 5)],
    [new Vec2(20, 0), new Vec2(23, 0), new Vec2(23, 5), new Vec2(20, 5)],
  ];
  for (const piece of pieces) {
    const made = polyShapeCentred(piece);
    ground.addShape(made.shape, made.offset);
  }
  sim.world.add(ground);
  const block = ground.getShapes()[0]!;
  const seams = [0, 1, 2, 3].map((k) => block.isFaceInternal(k));
  check(`the block's faces are seams but one (${seams.map((s) => (s ? "seam" : "surface")).join(", ")})`, seams.filter((s) => !s).length === 1);
  // A 30 cm box tipped so its bottom face is deepest at the reflex corner,
  // 1 mm into the block there.
  const half = 0.15;
  // Twice: tipped a little, its bottom face is the shallowest of all and the
  // block is reached by the ghost-corner fallback (`session-141f`); tipped
  // hard, every face of the box sees the block's far corners and lies deeper
  // than the block's bottom, which is then the reference outright
  // (`session-325f` f239).
  const placings: { tag: string; tilt: number; at: (down: Vec2, tilt: number) => Vec2 }[] = [
    { tag: "on the reflex corner", tilt: -0.2, at: (down) => new Vec2(-20, 0).sub(down.mul(half - 0.001)) },
    {
      tag: "tipped hard across the seam",
      tilt: 0.8,
      at: (_, tilt) => new Vec2(0, 0.01 - half * (Math.cos(tilt) + Math.sin(tilt))),
    },
  ];
  for (const { tag, tilt, at } of placings) {
    const down = new Vec2(-Math.sin(tilt), Math.cos(tilt));
    const box = sim.addRigid(rectShape(2 * half, 2 * half), at(down, tilt));
    box.globalRotation = tilt;
    const inBlock = shapeContacts(box.primaryShape(), block, CONTACT_SLOP);
    const deepest = inBlock.length > 0 ? Math.max(...inBlock.map((c) => c.depth)) : 0;
    check(`${tag}: the block meets the box no deeper than it overlaps it (${(deepest * 100).toFixed(1)} cm, under 5)`, deepest < 0.05);
    // Pushed out of the ground whole, it may move by as much as its own
    // diagonal (it can be all but buried in the skin), and never by the
    // block's depth.
    const before = box.globalPosition;
    sim.world.depenetrateRigid(box, 2);
    const moved = box.globalPosition.distanceTo(before);
    const bar = 2 * half * Math.SQRT2;
    check(
      `${tag}: pushed out of the ground it moves by its overlap, not through the block (${(moved * 100).toFixed(1)} cm, under ${(bar * 100).toFixed(0)})`,
      moved < bar,
    );
    sim.world.remove(box);
  }
  return ok("seam-fallback-crosses - a face given only because the seams were set aside must be one the shape crosses", passed, details);
}

// ---------------------------------------------------------------------------
// A CIRCLE meets a compound body's surface too, not its pieces' seams. The
// ball's mounting loop is a 2 cm circle standing 35 mm past the rim, and the
// swept step stops only the rim, so a loop struck into a rock can end up with
// its centre inside it. In `ball.json` a sliver of rock leaning on a wall is
// cut into two pieces along its length and is 5 cm thick where the ball meets
// it: the ball struck it at 4.8 m/s and its loop came to rest with its centre
// ON the seam. Each piece then pushed it out through its nearest face, which
// was the seam - into the sibling - so the two pushed it back and forth across
// the seam, the seam held it, and the ball hung on the rock at 100 times its
// weight of contact load for the rest of the run (`session-459f` f306-f459).
// Against the body's surface, a circle whose way out of a piece would be a seam
// leaves by the nearest point of the BODY's surface, which may be a sibling's
// face (`CollisionShape2D.surfaceExit`), pushed by one piece only. The last
// placing is the one a piece-only rule misses: 3 mm past the seam, the circle
// reaches neither half's own outer face, and the rock said nothing at all.
// ---------------------------------------------------------------------------
// ...nor a face the contact would lie deeper than the piece is thick. Crossing
// is no bar for a shape far larger than the piece: the oil lantern swinging up
// into a rock's underside met it 10 mm short with a sliver of its outline
// (three faces, two of them seams) whose deepest corner the corner rule had
// wrongly buried, and the fallback gave the sliver's one surface face, which
// the rock piece above it - 5.5 m wide - crossed by being wide. The contact
// was 5.15 m deep through a piece 6 cm thick, and the island held the lantern
// on it for the rest of the run (`session-732f` f518). The two pieces here are
// the frame's, 10 mm apart, with the corner as the rule then left it, gathered
// out to the reach the island gives a body swinging at 1.8 m/s (`gatherReach`,
// 30 mm).
function caseSeamFallbackThrough(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const pts = (p: [number, number][]): Vec2[] => p.map(([x, y]) => new Vec2(x, y));
  const rockVerts = pts([
    [62.95653, -13.84914], [62.4188, -13.93985], [61.84938, -14.4863], [61.75931, -15.64021],
    [62.57661, -16.19579], [63.83117, -16.48745], [65.81921, -16.418], [66.8965, -16.15003],
    [67.25024, -15.63046], [67.26129, -14.95288], [67.04654, -13.89467], [66.93718, -13.6959],
    [63.58992, -13.78866],
  ]);
  // The face the lantern meets, rock vertex 1 to 2, and its outward normal.
  const along = rockVerts[2]!.sub(rockVerts[1]!).normalized();
  const out = new Vec2(along.y, -along.x).dot(new Vec2(0, 1)) > 0 ? new Vec2(along.y, -along.x) : new Vec2(-along.y, along.x);
  const sliverVerts = pts([[62.39615, -13.94744], [62.33634, -13.78859], [62.30946, -13.8816]]);
  const rock: ShapeTransform = {
    globalPosition: Vec2.ZERO,
    globalRotation: 0,
    shape: polyShape(rockVerts),
    isFaceInternal: (k) => k === 11,
    isVertexExposed: (k) => k !== 12,
  };
  const sliver: ShapeTransform = {
    globalPosition: Vec2.ZERO,
    globalRotation: 0,
    shape: polyShape(sliverVerts),
    isFaceInternal: (k) => k !== 1,
    isVertexExposed: () => false,
  };
  const contacts = shapeContacts(sliver, rock, 0.03);
  const deepest = contacts.length > 0 ? Math.max(...contacts.map((c) => c.depth)) : 0;
  check(`the rock meets the sliver no deeper than the sliver is thick (${(deepest * 100).toFixed(1)} cm, under 5)`, deepest < 0.05);
  check(
    `...and only along the face it is touching (${contacts.map((c) => c.normal.dot(out).toFixed(2)).join(", ") || "none"})`,
    contacts.every((c) => c.normal.dot(out) > 0.99),
  );
  return ok("seam-fallback-through - a face the contact lies deeper than its piece is thick is no surface", passed, details);
}

function caseSeamCircle(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const sim = new Sim("seam-circle");
  const rock = new StaticBody2D();
  // `ball.json`'s sliver, as the level builds it, with its tip at the origin:
  // a long piece and a short one sharing the seam (0,0)-(-0.2,-1.4).
  const pieces = [
    [new Vec2(0.05, -1.3), new Vec2(0, 0), new Vec2(-0.2, -1.4), new Vec2(-0.4, -3.65)],
    [new Vec2(0, 0), new Vec2(-0.15, -0.7), new Vec2(-0.2, -1.4)],
  ];
  for (const piece of pieces) {
    const made = polyShapeCentred(piece);
    rock.addShape(made.shape, made.offset);
  }
  sim.world.add(rock);
  const [long, short] = rock.getShapes() as [CollisionShape2D, CollisionShape2D];
  const seamFaces = (s: CollisionShape2D): number =>
    s.worldVertices().filter((_, k) => s.isFaceInternal(k)).length;
  check(`each piece has one seam (${seamFaces(long)}, ${seamFaces(short)})`, seamFaces(long) === 1 && seamFaces(short) === 1);
  // The short piece's outer face, which the loop came in through.
  const faceOut = new Vec2(-0.7, 0.15).normalized();
  const seamDir = new Vec2(-0.2, -1.4).normalized();
  const seamNormal = new Vec2(-seamDir.y, seamDir.x);
  const radius = BallPlayer.LOOP_RADIUS;
  // Where the loop stood on the seam at f306 and f307, and 3 mm either side.
  const onSeam = [0.2197, 0.2643].map((up) => new Vec2(-0.2, -1.4).mul(up / 1.4));
  for (const at of onSeam) {
    for (const side of [-0.003, 0, 0.003]) {
      const centre = at.add(seamNormal.mul(side));
      const tag = `at (${(centre.x * 1000).toFixed(1)}, ${(centre.y * 1000).toFixed(1)}) mm`;
      const circle = sim.addRigid(circleShape(radius), centre);
      // The manifold: every point either piece gives pushes the circle out
      // of the face it came in by. A contact's normal points out of the
      // circle toward the piece, so the push on the circle is its negative.
      const pushes = [long, short].flatMap((p) => shapeContacts(p, circle.primaryShape(), CONTACT_SLOP));
      const worst = pushes.length > 0 ? Math.min(...pushes.map((c) => c.normal.neg().dot(faceOut))) : -1;
      check(
        `${tag}: the rock pushes the circle out of the face it came in by (${pushes.length} points, worst ${(Math.acos(Math.max(-1, Math.min(1, worst))) / DEG).toFixed(1)} deg off it)`,
        pushes.length > 0 && worst > Math.cos(5 * DEG),
      );
      // The recovery: out of the rock in one call, by about its overlap.
      const before = circle.globalPosition;
      sim.world.depenetrateRigid(circle, 2);
      const moved = circle.globalPosition.sub(before);
      const still = [long, short].some((p) => circleOverlap(circle.globalPosition, radius - 1e-6, p) !== null);
      check(
        `${tag}: pushed out of the rock it leaves by that face (moved ${(moved.length() * 1000).toFixed(1)} mm, ${(Math.acos(Math.max(-1, Math.min(1, moved.normalized().dot(faceOut)))) / DEG).toFixed(1)} deg off it; still inside: ${still})`,
        !still && moved.length() < 0.05 && moved.normalized().dot(faceOut) > Math.cos(5 * DEG),
      );
      sim.world.remove(circle);
    }
  }
  return ok("seam-circle - a circle inside a compound leaves by the body's surface, never across a seam", passed, details);
}

// ---------------------------------------------------------------------------
// A rect `obstacle` for `swingPast`, metres, its centre relative to where the
// ball hangs. A rigid one is a 50 cm steel block standing on a floor of its
// own, built with the level so it has settled by the time the ball hangs.
interface SwingObstacle {
  x: number;
  y: number;
  w: number;
  h: number;
  rigid?: boolean;
}

// The ball hung 1.7 m under a ceiling and given `speed` along +x at the bottom
// of its swing past `obstacle`, the static one placed once the ball hangs
// still, so the hang is the same with it and without. The ball's path
// relative to the hang, frame by frame, and how far the obstacle moved.
function swingPast(
  speed: number,
  obstacle: SwingObstacle | null,
  frames: number,
  hangAt: Vec2 | null = null,
): { path: Vec2[]; hang: Vec2; moved: number } {
  const bodies: LevelBodyData[] = [
    {
      kind: "static",
      x: 1300,
      y: -2130,
      rot: 0,
      friction: 1,
      objects: [{ type: "collision", shape: { kind: "rect", w: 400, h: 20 } }],
    },
  ];
  if (obstacle?.rigid && hangAt) {
    const at = hangAt.add(new Vec2(obstacle.x, obstacle.y)).mul(PIXELS_PER_METER);
    const w = obstacle.w * PIXELS_PER_METER;
    const h = obstacle.h * PIXELS_PER_METER;
    bodies.push(
      {
        kind: "static",
        x: at.x,
        y: at.y + h / 2 + 10,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 4 * w, h: 20 } }],
      },
      {
        kind: "rigid",
        x: at.x,
        y: at.y,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", material: "steel", shape: { kind: "rect", w, h } }],
      },
    );
  }
  const level = new BallLevel({ player: { x: 1300, y: -1950, radius: 8 }, bodies } as RawLevelData);
  const ball = level.ball;
  let prev = emptyFrameInput();
  const feed = (): void => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(true, prev.fire),
      mouseWorldPosition: ball.globalPosition.add(new Vec2(0, -2)),
    };
    prev = input;
    level.physicsProcess(input, DT);
  };
  for (let f = 0; f < 90; f++) feed();
  const hang = ball.globalPosition;
  let body: PhysicsBody2D | null = null;
  if (obstacle?.rigid) {
    body = level.bodies.find((b) => b instanceof RigidBody2D && b !== ball) ?? null;
  } else if (obstacle) {
    body = new StaticBody2D();
    body.globalPosition = hang.add(new Vec2(obstacle.x, obstacle.y));
    body.setShape(rectShape(obstacle.w, obstacle.h));
    level.world.add(body);
  }
  const start = body?.globalPosition ?? Vec2.ZERO;
  ball.linearVelocity = new Vec2(speed, 0);
  const path: Vec2[] = [];
  for (let f = 0; f < frames; f++) {
    feed();
    path.push(ball.globalPosition.sub(hang));
  }
  return { path, hang, moved: body ? body.globalPosition.distanceTo(start) : 0 };
}

// A chained ball swung past the top corner of a box it clears is not touched
// by it. The island gathers its contacts out to a frame's travel, and with
// the normal and separation read once a frame, a ball swung at 20 m/s past a
// static corner it cleared by 46 mm read its travel along the frame-start
// normal as closing on the corner and left the frame at (3.4, -10.6) m/s
// where the same swing without the box leaves at (6.6, -18.2); past a steel
// block standing on a floor it shoved the block 0.23 m without touching it.
// Gathered each substep, and again before the relax (see
// `TieSolver.solveIsland`), with the swept step under the ball against the
// scenery (`World.recollide`), the box changes nothing; raised into the path,
// the same box is hit, so the case can see it. Up to 30 m/s, three times the
// drum's fling at its rating: at 45 the block still takes a 1 mm nudge, the
// row being a prediction one substep (9 cm) ahead against a body the island
// does not sweep, as Box2D's are for any pair that is not a bullet.
function caseIslandCornerGraze(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const R = 0.12;
  const FRAMES = 20;
  // The box's left face 15 cm ahead of the ball's rim, its top `gap` under
  // the ball's lowest point; the swing rises away from it.
  const box = (gap: number, rigid: boolean): SwingObstacle => ({
    x: R + 0.15 + 0.25,
    y: R + gap + 0.25,
    w: 0.5,
    h: 0.5,
    rigid,
  });
  const worst = (a: Vec2[], b: Vec2[]): number => Math.max(...a.map((p, i) => p.distanceTo(b[i]!)));
  const hang = swingPast(0, null, 1).hang;
  for (const rigid of [false, true]) {
    const kind = rigid ? "steel block" : "static box";
    for (const speed of [10, 20, 30]) {
      const free = swingPast(speed, null, FRAMES);
      for (const gap of [0.005, 0.03]) {
        const past = swingPast(speed, box(gap, rigid), FRAMES, hang);
        const off = worst(past.path, free.path);
        check(
          `${kind}, ${speed} m/s past its corner ${gap * 1000} mm under the rim: the box-free path (worst ${(off * 1000).toFixed(3)} mm off over ${FRAMES} frames, the box moved ${(past.moved * 1000).toFixed(3)} mm, hung ${(past.hang.distanceTo(free.hang) * 1000).toFixed(3)} mm apart)`,
          off < 1e-6 && past.moved < 1e-6 && past.hang.distanceTo(free.hang) < 1e-9,
        );
      }
      const hit = worst(swingPast(speed, box(-0.03, rigid), FRAMES, hang).path, free.path);
      check(`${kind}, ${speed} m/s with it 30 mm into the path: it is hit (path ${(hit * 1000).toFixed(0)} mm off)`, hit > 0.05);
    }
  }
  return ok("island-corner-graze - a chained ball swung past a corner it clears is not touched by it", passed, details);
}

// A chained ball swung into a 1 cm static plank at up to 45 m/s, 9 cm of
// travel a substep, stops on its near side: the island's swept position step
// (`TieSolver.sweep`) is what a contact gathered at the slop cannot be.
function caseIslandThinPlank(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const R = 0.12;
  const PLANK = { x: 0.4, y: 0, w: 0.01, h: 0.6 };
  for (const speed of [10, 20, 30, 45]) {
    const path = swingPast(speed, PLANK, 30).path;
    // The plank's near face is 0.395 m out, so the ball's centre never passes
    // 0.395 - R while it is level with the plank.
    const level = path.filter((p) => Math.abs(p.y - PLANK.y) < PLANK.h / 2 + R);
    const furthest = Math.max(...level.map((p) => p.x));
    check(
      `${speed} m/s: the ball's centre comes no nearer the plank than its radius (furthest ${(furthest * 1000).toFixed(1)} mm, face at ${((PLANK.x - PLANK.w / 2 - R) * 1000).toFixed(1)})`,
      furthest <= PLANK.x - PLANK.w / 2 - R + MAX_PENETRATION,
    );
  }
  return ok("island-thin-plank - a chained ball swung into a thin plank stops on its near side", passed, details);
}

// ---------------------------------------------------------------------------
function caseChainHungJam(sims: Sim[]): ContactResult {
  const sim = new Sim("chain-hung-jam", 30);
  sims.push(sim);
  const ledge = sim.addStatic(rectShape(1.3, 0.1), Vec2.ZERO);
  // 4 m of steel plank on an asymmetric bridle - as authored, and heavy enough
  // that the mass ratio in the correction is all the plank's.
  const plank = sim.addRigid(rectShape(4, 0.1), new Vec2(-2.05, 0.6), 0.2618);
  plank.mass = 628;
  plank.inertia = ShapeGeometry.computeMomentOfInertia(plank.primaryShape(), plank.mass);
  plank.linearVelocity = new Vec2(1.94, 1.69);
  plank.angularVelocity = -2.85;
  // Anchors sit ON the surfaces they are bolted to, and an authored chain with
  // no length is taut between them - both of which `buildSceneChains` does.
  const chain = (a: Vec2, b: Vec2) =>
    new SceneChain(sim.world, RopeContact.at(ledge, a), RopeContact.at(plank, b), a.distanceTo(b), null);
  const chains = [
    chain(new Vec2(-0.65, -0.05), new Vec2(-1.3398, 0.7385)),
    chain(new Vec2(-0.3931, 0.05), new Vec2(-0.396, 0.9914)),
  ];

  // The ledge's top face, in a world where +y is down.
  const ledgeTop = -0.05;
  const lowestCorner = (): number => {
    let lowest = -Infinity;
    for (const sx of [-2, 2]) {
      for (const sy of [-0.05, 0.05]) {
        const y = new Vec2(sx, sy).rotated(plank.globalRotation).add(plank.globalPosition).y;
        lowest = Math.max(lowest, y);
      }
    }
    return lowest;
  };
  let worstAbove = 0;
  let peakSpeed = 0;
  sim.step(900, () => {
    syncSceneChains(chains, sim.world);
    // How far the plank's lowest corner has got ABOVE the ledge's top face -
    // zero for a plank hanging under it, and metres for one that has gone
    // through and swung away.
    worstAbove = Math.max(worstAbove, ledgeTop - lowestCorner());
    peakSpeed = Math.max(peakSpeed, plank.linearVelocity.length());
  });

  const held = worstAbove < 0.05;
  const bounded = peakSpeed < 9;
  return ok("chain-hung-jam — a chain does not haul what it holds through a surface", held && bounded, [
    `${held ? "ok  " : "BAD "} plank rose ${(worstAbove * 1000).toFixed(1)}mm above the ledge it hangs under (want <50mm)`,
    `${bounded ? "ok  " : "BAD "} peak speed ${peakSpeed.toFixed(2)} m/s over 15s of jamming (want <9, was 14.5)`,
  ]);
}

// ---------------------------------------------------------------------------
// materials — an authored shape weighs what its material and its thickness say
// it weighs, per SHAPE and not per body.
//
// Mass is authored state, and authored state that nothing checks is authored
// state that quietly stops being read: the fields reach the sim through
// `makePiece`, and a build that ignored one would produce a level that looks
// identical, plays differently and violates nothing. So this is arithmetic
// asserted directly - area × thickness × density - rather than a scenario whose
// outcome depends on it.
//
// The compound case is the one that motivates per-shape material at all: a
// group's mass, centre of mass and inertia are sums over its pieces, so a stone
// head on a wooden shaft has to land its origin near the head. Checking the
// centre of mass is also what catches the subtler failure - a build that reads
// the materials for the mass but weighs the pieces as oak when it places the
// origin, which is every rigid-body lever arm measured from the wrong point.
// ---------------------------------------------------------------------------
function caseMaterials(): ContactResult {
  const SLAB = 0.2; // the default thickness, in metres
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.abs(b) * 1e-9 + 1e-12;

  const build = (bodies: LegacyBodyData[]): (CollisionObject2D | null)[] => {
    const world = new World();
    const data = scaleLevelData({ player: { x: 0, y: 0, radius: 0.08 }, bodies }, 1);
    return buildLevelBodies(world, data, () => {}).bodies.map((b) => b.body);
  };

  const rect = (extra: Partial<LegacyBodyData>): LegacyBodyData => ({
    kind: "rigid",
    x: 0,
    y: 0,
    rot: 0,
    shape: { kind: "rect", w: 2, h: 0.4 },
    ...extra,
  });

  const [plain, stone, thick, wheel] = build([
    // Names nothing: 20 cm of oak, which is what it weighed before materials.
    rect({}),
    rect({ material: "stone" }),
    rect({ material: "stone", thickness: 2 * SLAB }),
    // A circle is a DISC of its thickness (a wheel seen face on), not a sphere:
    // an authored thickness that some shape kinds ignored would be a field that
    // lies about what it does. The sphere rule stays the code-built round
    // bodies' - see `ShapeGeometry.computeMass`.
    { kind: "rigid", x: 0, y: 0, rot: 0, shape: { kind: "circle", r: 0.5 }, material: "steel", thickness: 0.1 },
  ]) as RigidBody2D[];

  const wantPlain = 2 * 0.4 * SLAB * MATERIALS.wood;
  const wantStone = 2 * 0.4 * SLAB * MATERIALS.stone;
  const wantWheel = Math.PI * 0.25 * 0.1 * MATERIALS.steel;
  const plainOk = near(plain!.mass, wantPlain);
  const stoneOk = near(stone!.mass, wantStone);
  const thickOk = near(thick!.mass, 2 * wantStone);
  const wheelOk = near(wheel!.mass, wantWheel);

  // A compound body of two 1 m squares side by side, one oak and one lead. The
  // pieces are 1 m apart, so a build that weighed them equally would put the
  // origin at x = 0 - the midpoint of the two, which is what the assertion is
  // written against.
  const square = (x: number, material: string): LegacyBodyData => ({
    kind: "rigid",
    x,
    y: 0,
    rot: 0,
    shape: { kind: "rect", w: 1, h: 1 },
    material,
    group: "g1",
  });
  const [piece] = build([square(-0.5, "wood"), square(0.5, "lead")]) as RigidBody2D[];
  const mWood = SLAB * MATERIALS.wood;
  const mLead = SLAB * MATERIALS.lead;
  const wantCentre = (-0.5 * mWood + 0.5 * mLead) / (mWood + mLead);
  const sumOk = near(piece!.mass, mWood + mLead);
  const centreOk = near(piece!.globalPosition.x, wantCentre);

  // A DENSITY typed rather than a material picked (`CollisionObjectData.density`,
  // material `custom`): the piece weighs at it. And a stated density is what
  // the piece weighs even beside a material name - the material is only ever
  // a preset of one - while a density that is no density (zero, negative) is
  // the material's own.
  const slab = (objectExtra: Record<string, unknown>) => ({
    kind: "rigid",
    x: 0,
    y: 0,
    rot: 0,
    objects: [{ type: "collision", shape: { kind: "rect", w: 2, h: 0.4 }, ...objectExtra }],
  });
  const world2 = new World();
  const data2 = scaleLevelData(
    { player: { x: 0, y: 0, radius: 0.08 }, bodies: [slab({ material: "custom", density: 5000 }), slab({ material: "stone", density: 1234 }), slab({ material: "stone", density: -1 })] } as unknown as RawLevelData,
    1,
  );
  const [custom, stated, nonsense] = buildLevelBodies(world2, data2, () => {}).bodies.map((b) => b.body) as RigidBody2D[];
  const customOk = near(custom!.mass, 2 * 0.4 * SLAB * 5000);
  const statedOk = near(stated!.mass, 2 * 0.4 * SLAB * 1234);
  const nonsenseOk = near(nonsense!.mass, wantStone);

  // ...and the editor: a material is the preset, the density the value. A
  // typed density round-trips as `custom` with its number, a preset as its
  // name alone (no density restated, so every older level writes as it did),
  // and the editor's mass readout is the built body's.
  const disk = {
    player: { x: 0, y: 0, radius: 8 },
    // On disk lengths are pixels: the same 2 m x 0.4 m slab.
    bodies: [{ material: "custom", density: 5000 }, { material: "stone" }].map((extra) => ({
      kind: "rigid",
      x: 0,
      y: 0,
      rot: 0,
      objects: [{ type: "collision", shape: { kind: "rect", w: 200, h: 40 }, ...extra }],
    })),
  } as unknown as RawLevelData;
  const model = modelFromDisk(disk);
  const [edCustom, edStone] = model.items.filter((i) => i.object === "collision");
  const back = modelToFlatDisk(model).bodies.map((b) => (b.objects[0] as { material?: string; density?: number }));
  const editorOk =
    edCustom?.material === "custom" && edCustom.density === 5000 &&
    edStone?.material === "stone" && edStone.density === MATERIALS.stone &&
    back[0]?.material === "custom" && back[0]?.density === 5000 &&
    back[1]?.material === "stone" && back[1]?.density === undefined;
  const massOk = edCustom !== undefined && near(shapeMass(edCustom), 2 * 0.4 * SLAB * 5000);

  const passed = plainOk && stoneOk && thickOk && wheelOk && sumOk && centreOk && customOk && statedOk && nonsenseOk && editorOk && massOk;
  return ok("materials — an authored shape weighs its area × thickness × density, per shape", passed, [
    `${customOk ? "ok  " : "BAD "} custom at 5000 kg/m³: ${custom!.mass.toFixed(4)} kg (want ${(2 * 0.4 * SLAB * 5000).toFixed(4)})`,
    `${statedOk ? "ok  " : "BAD "} a stated density beside a material weighs at the density: ${stated!.mass.toFixed(4)} kg (want ${(2 * 0.4 * SLAB * 1234).toFixed(4)})`,
    `${nonsenseOk ? "ok  " : "BAD "} a density of -1 is the material's: ${nonsense!.mass.toFixed(4)} kg (want ${wantStone.toFixed(4)})`,
    `${editorOk ? "ok  " : "BAD "} the editor holds custom/5000 and stone/${MATERIALS.stone}, and writes custom with its density and stone without one (${JSON.stringify(back)})`,
    `${massOk ? "ok  " : "BAD "} the editor's mass readout at the typed density: ${edCustom ? shapeMass(edCustom).toFixed(4) : "-"} kg (want ${(2 * 0.4 * SLAB * 5000).toFixed(4)})`,
    `${plainOk ? "ok  " : "BAD "} no material named: ${plain!.mass.toFixed(4)} kg (want ${wantPlain.toFixed(4)}, 20cm of oak)`,
    `${stoneOk ? "ok  " : "BAD "} same slab in stone: ${stone!.mass.toFixed(4)} kg (want ${wantStone.toFixed(4)})`,
    `${thickOk ? "ok  " : "BAD "} twice as thick: ${thick!.mass.toFixed(4)} kg (want ${(2 * wantStone).toFixed(4)})`,
    `${wheelOk ? "ok  " : "BAD "} steel disc r=0.5 t=0.1: ${wheel!.mass.toFixed(4)} kg (want ${wantWheel.toFixed(4)}, NOT the sphere's ${((4 / 3) * Math.PI * 0.125 * MATERIALS.steel).toFixed(1)})`,
    `${sumOk ? "ok  " : "BAD "} oak+lead group mass: ${piece!.mass.toFixed(4)} kg (want ${(mWood + mLead).toFixed(4)})`,
    `${centreOk ? "ok  " : "BAD "} its centre of mass: x ${piece!.globalPosition.x.toFixed(4)} m (want ${wantCentre.toFixed(4)}, midpoint would be 0)`,
  ]);
}

// ---------------------------------------------------------------------------
// hook-sparks — one report per touch, the arrival's own velocity, a slide
// reported on every frame of it, and a drag that grinds where a strike pops.
//
// Sparks reach no digest and no invariant by construction (see
// docs/sparks.md), so a system emitting nothing at all is exactly as green as one
// that works, and every failure this case is written against was found by
// somebody looking at the game. Each clause is a way it goes quietly wrong:
//
// A single touch is reported by three places that do not know about each other
// - the flight sweep's hook-proof branch, `probeContact`'s deflection and the
// solver's contact list - and `BallLevel.reportSpark` resolves them to one
// event. Reporting two doubles a slide's spark rate on the frames both fire and
// spawns the two halves a fifth of a metre apart, which reads as a steady drag
// throwing repeated impacts. Preferring the wrong one of them is worse: on the
// frame a throw ends on a wall the solver's contact is the AFTERMATH, taken
// after `bounce()` has already killed the throw, so a head-on hit into
// hook-proof steel reports 0.02 m/s of separation where the hook arrived at 12
// and throws no sparks at all.
//
// `collectContactSparks` is deliberately not filtered on `normalImpulse > 0`,
// because a hook riding a face it is neither sinking into nor bouncing off
// carries no normal load, so that filter threw away the middle of every drag -
// and a gap long enough is what lets the render side read the far side of it as
// a fresh arrival and fire a second impact burst in the middle of a slide.
//
// The last two clauses are about the SHOWER rather than the reporting: which
// way a slide throws its sparks, and that a sustained drag grinds at the full
// per-metre rate where a brief strike gets a fraction of it.
//
// Counted through the REAL `SparkSystem`, since what the sim reports only
// matters through what the render side makes of it, and every threshold is on
// that side.
// ---------------------------------------------------------------------------
export function caseHookSparks(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // Two arenas in the file's pixels, differing only in which piece is
  // hook-proof and therefore in how the throw meets it. `false` is a hook-proof
  // wall standing in front of the ball, met head on; `true` takes the wall away
  // and makes the FLOOR hook-proof, so a shallow throw skims along it instead.
  const scene = (proofFloor: boolean): RawLevelData => ({
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 50,
        rot: 0,
        shape: { kind: "rect", w: 2000, h: 40 },
        friction: 1,
        ...(proofFloor ? { impermeable: true } : {}),
      },
      ...(proofFloor
        ? []
        : ([
            {
              kind: "static",
              x: 130,
              y: -100,
              rot: 0,
              shape: { kind: "rect", w: 40, h: 400 },
              impermeable: true,
              friction: 1,
            },
          ] as LegacyBodyData[])),
    ],
  });

  // Drive a throw and collect what the sim reported and what the render side
  // made of it, frame by frame.
  interface Run {
    // Events reported per frame, over the frames any were.
    perFrame: number[];
    // First and last frame that reported a touch, and how many frames between
    // them reported none while the hook was touching a face: a frame the hook
    // is off every face is not a hole in the reporting. The graze's cuff,
    // yanked at full stretch by a chain rising 0.05 rad to the ball, hops 12 mm
    // off the floor for two frames, as 0.5 m/s of lift under gravity does.
    first: number;
    last: number;
    gaps: number;
    // Frames on which the render side fired a burst, and the largest speed any
    // single event carried.
    burstFrames: number[];
    maxSpeed: number;
    // The arrival's velocity split at the face: how hard it closed, and how
    // fast it was travelling along. A throw that arrives almost entirely
    // TANGENTIALLY is the case a burst gated on `vn` alone scores as no arrival.
    arrivalVn: number;
    arrivalVt: number;
    // Slide particles thrown, and how far the hook actually slid to throw them.
    // Their ratio is the per-metre rate the STRIKE was charged, which is the
    // half of `SLIDE_RAMP_STEPS` a strike can show.
    slideParticles: number;
    slidDistance: number;
  }

  // Measured over the HOOK's own events. The ball sparks off hook-proof steel
  // too (see `ball-sparks`) and in these arenas it is standing on the same
  // face, so every clause here filters to the source it is about - which is
  // exactly what tracking arrivals per source is for.
  const throwAt = (data: RawLevelData, aim: Vec2, frames: number): Run => {
    const level = new BallLevel(scaleLevelData(data, 1));
    const ballId = level.ball.id;
    const sparks = new SparkSystem();
    let prev = emptyFrameInput();
    const run: Run = {
      perFrame: [],
      first: 0,
      last: 0,
      gaps: 0,
      burstFrames: [],
      maxSpeed: 0,
      arrivalVn: 0,
      arrivalVt: 0,
      slideParticles: 0,
      slidDistance: 0,
    };
    for (let f = 1; f <= frames; f++) {
      const input: FrameInput = {
        ...emptyFrameInput(),
        fire: button(f > 20, prev.fire),
        mouseWorldPosition: level.ball.globalPosition.add(aim),
      };
      prev = input;
      level.physicsProcess(input, DT);
      const events = level.sparkEvents.filter((e) => e.source !== ballId);
      const beforeBursts = sparks.bursts;
      const beforeSlide = sparks.slideParticles;
      sparks.ingest(events);
      sparks.advance(DT);
      if (sparks.bursts > beforeBursts) run.burstFrames.push(f);
      if (events.length === 0) {
        const hook = level.ball.hookInFlight ?? level.ball.chainTip;
        const touching =
          hook !== null &&
          level.world.frameContacts.some((c) => (c.a === hook || c.b === hook) && c.a !== level.ball && c.b !== level.ball);
        if (run.first !== 0 && touching) run.gaps++;
        continue;
      }
      run.slideParticles += sparks.slideParticles - beforeSlide;
      if (run.first === 0) {
        run.first = f;
        const e = events[0]!;
        const dot = e.vel.dot(e.normal);
        run.arrivalVn = -dot;
        run.arrivalVt = e.vel.sub(e.normal.mul(dot)).length();
      }
      run.last = f;
      run.perFrame.push(events.length);
      for (const e of events) {
        run.maxSpeed = Math.max(run.maxSpeed, e.vel.length());
        const dot = e.vel.dot(e.normal);
        run.slidDistance += e.vel.sub(e.normal.mul(dot)).length() * DT;
      }
    }
    return run;
  };

  // (a) Straight into the wall. The arrival is the flight sweep's, and its
  // pre-reflection velocity is the whole of what the hit looked like - the
  // solver's contact on that same frame has the hook already stopped.
  const headOn = throwAt(scene(false), new Vec2(1, -0.05), 90);
  details.push(
    `head-on: contact f${headOn.first}-${headOn.last}, ` +
      `bursts@${headOn.burstFrames.join(",") || "-"}, arrival ${headOn.maxSpeed.toFixed(2)} m/s ` +
      `(vn ${headOn.arrivalVn.toFixed(2)}, vt ${headOn.arrivalVt.toFixed(2)})`,
  );
  check("head-on: a throw into hook-proof steel reports its arrival", headOn.first > 0);
  check("head-on: the arrival carries the throw's own speed", headOn.maxSpeed > 8);
  check("head-on: it throws exactly one burst", headOn.burstFrames.length === 1);
  check("head-on: the burst is on the arrival frame", headOn.burstFrames[0] === headOn.first);

  // (b) A shallow throw skimming a hook-proof floor: the case that arrives
  // almost entirely TANGENTIALLY, so a burst gated on the normal component
  // alone scores it as no arrival at all and the whole shower is drag.
  // 0.104 is the angle whose first touch leaves no rebound, which is what the
  // no-silent-frame clause below needs: a hook lofted clear of the face for a
  // few frames reads as a gap in the drag. It used to be a knife edge - a
  // window of 0.100..0.108, and a shade either way lofted the 20 mm hook - and
  // the 53.5 mm cuff is blunt enough that it no longer is: measured, every
  // angle from 0.090 to 0.125 arrives with no rebound at all. Left where it is
  // because the number is not what changed; if the manacle ever shrinks again,
  // re-measure that window before trusting it.
  const graze = throwAt(scene(true), new Vec2(1, 0.104), 90);
  details.push(
    `graze: contact f${graze.first}-${graze.last} (${graze.perFrame.length} frames, ` +
      `${graze.gaps} silent), bursts@${graze.burstFrames.join(",") || "-"}, ` +
      `arrival vn ${graze.arrivalVn.toFixed(2)}, vt ${graze.arrivalVt.toFixed(2)}`,
  );
  check("graze: a skimming throw reports a touch", graze.first > 0);
  // Without this the clause stops testing what it claims the moment the arena
  // shifts: a throw that arrives steeply is the head-on case again, and would
  // pass the burst clause on the normal component alone. Stated as an ANGLE
  // (under 10 degrees off the face) rather than as a bar on `vn`: the bar's
  // sweep reports the arrival at the throw's own approach, 12 m/s at 0.104 rad
  // being 1.24 m/s into the face, where the disc's first touch was the solver's
  // and read 0.38 after it had already killed most of that approach.
  check(
    `graze: it really is oblique - vn ${graze.arrivalVn.toFixed(2)} against vt ` +
      `${graze.arrivalVt.toFixed(2)}`,
    graze.arrivalVn < 0.18 * graze.arrivalVt && graze.arrivalVt > 8,
  );
  check("graze: it earns a burst", graze.burstFrames.length >= 1);
  check("graze: and only one, on the arrival frame", graze.burstFrames.length === 1);

  // (c) Both runs, on the two clauses that are about the REPORTING rather than
  // about any one touch: never two reports of one touch, and never a silent
  // frame in the middle of a contact. The second is what the render side's
  // arrival test stands on - `CONTACT_GAP_FRAMES` bridges two silent frames,
  // and a third is read as the hook having left and come back.
  for (const [name, run] of [
    ["head-on", headOn],
    ["graze", graze],
  ] as const) {
    const most = Math.max(0, ...run.perFrame);
    check(`${name}: one event per source per frame, never two (worst ${most})`, most <= 1);
    check(`${name}: no silent frame inside the contact (${run.gaps})`, run.gaps === 0);
  }

  // (d) A sustained DRAG grinds at the full per-metre rate where a brief strike
  // gets a fraction of it. Both are the same law - chips per metre of face
  // ground - and the rate alone cannot tell them apart, since a glancing strike
  // covers 0.4 m in the three frames it lasts. `SLIDE_RAMP_STEPS` is what
  // separates them, and this is the end of it no strike can show.
  //
  // The rig is BUILT rather than replayed because nothing in the recorded
  // corpus reaches the far side of the ramp: every hook-proof contact in it is
  // a 2 to 7 frame strike. The ball's speed is held rather than driven, a drag
  // being about the contact lasting rather than about how the ball got moving.
  {
    const level = new BallLevel(
      scaleLevelData(
        {
          player: { x: 0, y: 0, radius: 8 },
          bodies: [
            {
              kind: "static",
              x: 0,
              y: 60,
              rot: 0,
              shape: { kind: "rect", w: 6000, h: 40 },
              friction: 1,
            },
            {
              kind: "static",
              x: 0,
              y: 20,
              rot: 0,
              shape: { kind: "rect", w: 6000, h: 6 },
              impermeable: true,
              friction: 1,
            },
          ],
        },
        1,
      ),
    );
    const ballId = level.ball.id;
    const sparks = new SparkSystem();
    let contact = 0;
    let throughRamp = 0;
    let rampDist = 0;
    let rampOwed = 0;
    let lateDist = 0;
    let lateParticles = 0;
    let prev = emptyFrameInput();
    for (let f = 1; f <= 240; f++) {
      level.ball.linearVelocity = new Vec2(9, level.ball.linearVelocity.y);
      const input: FrameInput = {
        ...emptyFrameInput(),
        fire: button(f > 10, prev.fire),
        mouseWorldPosition: level.ball.globalPosition.add(new Vec2(0.2, 1)),
      };
      prev = input;
      level.physicsProcess(input, DT);
      const events = level.sparkEvents.filter((e) => e.source !== ballId);
      const before = sparks.slideParticles;
      sparks.ingest(events);
      sparks.advance(DT);
      if (events.length === 0) continue;
      contact++;
      if (contact <= SLIDE_RAMP_STEPS) {
        throughRamp = sparks.slideParticles;
        const r = events[0]!;
        const slid = r.vel.sub(r.normal.mul(r.vel.dot(r.normal))).length() * DT;
        rampDist += slid;
        rampOwed += (Math.min(contact, SLIDE_RAMP_STEPS) / SLIDE_RAMP_STEPS) * 30 * slid;
        continue;
      }
      const e = events[0]!;
      const dot = e.vel.dot(e.normal);
      lateDist += e.vel.sub(e.normal.mul(dot)).length() * DT;
      lateParticles += sparks.slideParticles - before;
    }
    const perMetre = lateDist > 0 ? lateParticles / lateDist : 0;
    details.push(
      `drag: ${contact} contact frames, ${throughRamp} particles through the ramp, ` +
        `then ${lateParticles} over ${lateDist.toFixed(1)} m = ${perMetre.toFixed(1)}/m`,
    );
    check(`drag: the contact really is sustained (${contact} frames)`, contact > 100);
    // Past the ramp a drag is entitled to the whole per-metre rate (30). A
    // bound rather than an equality, since the fractional carry rounds.
    check(`drag: past the ramp it grinds at the full rate (${perMetre.toFixed(1)}/m)`, perMetre > 28);
    check(`drag: over a real distance, not a few frames (${lateDist.toFixed(1)} m)`, lateDist > 10);
    // The other end of the same claim, and the one that says the ramp is doing
    // anything at all: the GRAZE throw above is a brief skim over the same kind
    // of face - the hook rides the floor for a handful of frames and then stops
    // dead - and it must be charged a fraction of what this drag is. Stated as
    // the ratio between the two rather than as a bar on either, since either
    // alone is a tuning value and the SEPARATION is the behaviour. Without the
    // ramp both run at the full rate and it is 1.
    //
    // TWO, and not the 3 this was written at, because the ramp is LINEAR in
    // contact frames: a strike lasting N frames is charged `mean(1..N) / RAMP`
    // of the full rate, so the ratio it earns is `2 * RAMP / (N + 1)` - 3.2x
    // for a 4-frame skim, 2.3x for a 6-frame one, and 1.8x for the longest
    // strike the ramp covers at all. A bar of 3 is therefore not a statement
    // about the ramp, it is a statement that this rig's skim lasts 4 frames:
    // the cuff growing from 20 mm to 53.5 mm made the hook ride the floor 6
    // frames instead of 4 and the case went red at 12.4/m, with the ramp
    // working exactly as designed. 2 is what the mechanism actually guarantees
    // for any strike, and the ablation is still red against it - delete the
    // ramp and both ends run at 30/m for a ratio of 1.
    const strikePerMetre = graze.slidDistance > 0 ? graze.slideParticles / graze.slidDistance : 0;
    details.push(
      `strike vs drag: ${graze.slideParticles} particles over ${graze.slidDistance.toFixed(2)} m ` +
        `= ${strikePerMetre.toFixed(1)}/m, against the drag's ${perMetre.toFixed(1)}/m`,
    );
    check(
      `strike vs drag: a strike is charged a fraction of a grind ` +
        `(${strikePerMetre.toFixed(1)}/m against ${perMetre.toFixed(1)}/m)`,
      strikePerMetre > 0 && perMetre > 2 * strikePerMetre,
    );
    // And through the ramp the drag is charged its linear fade and no more -
    // `k / SLIDE_RAMP_STEPS` of the full rate on its k-th frame - which is well
    // short of the full rate over the same ground. Stated against the distance
    // the hook actually slid there, not as a count: the count is whatever speed
    // the hook arrives at, and a hook that lands sliding at 9 m/s grinds 1.2 m
    // in those frames where one that landed slow grinds nothing.
    check(
      `drag: the ramp fades the stream in (${throughRamp} over ${SLIDE_RAMP_STEPS} frames and ${rampDist.toFixed(2)} m, ` +
        `the fade owing ${rampOwed.toFixed(1)}, the full rate ${(30 * rampDist).toFixed(1)})`,
      throughRamp <= rampOwed + 1 && throughRamp < 0.75 * 30 * rampDist,
    );
  }

  // (e) Which way a slide throws them. A spark is a chip carried off by
  // whatever sheared it, so it leaves ALONG the slide at a fraction of its
  // speed - the grinder's fan follows the rim, and a car scraping the road
  // throws sparks that are moving forwards even as they fall behind the car.
  // Thrown against the travel they stream out of the hook's LEADING edge, which
  // is the one thing about the look that a number can be put on: every other
  // question about it is for eyes and a screenshot.
  for (const [face, n, t] of [
    ["floor", new Vec2(0, -1), new Vec2(1, 0)],
    ["ceiling", new Vec2(0, 1), new Vec2(-1, 0)],
    ["wall", new Vec2(-1, 0), new Vec2(0, 1)],
    ["45deg", new Vec2(-1, -1).normalized(), new Vec2(1, -1).normalized()],
  ] as const) {
    const dir = slideSparkDirection(n.x, n.y, t.x, t.y, 1);
    const along = dir.x * t.x + dir.y * t.y;
    const out = dir.x * n.x + dir.y * n.y;
    details.push(`${face}: along ${along.toFixed(2)}, out of the face ${out.toFixed(2)}`);
    check(`${face}: thrown along the slide, not against it`, along > 0.9);
    check(`${face}: and clear of the face, not into it`, out > 0 && out < 0.5);
  }

  return ok(
    "hook-sparks — one report per touch, at the arrival's own velocity, and a drag that grinds",
    passed,
    details,
  );
}

// ---------------------------------------------------------------------------
// ball-sparks — the cast-iron ball strikes hook-proof steel on impact and
// grinds it when it SLIDES, and does neither while it is rolling.
//
// The second clause is the whole feature. `levels/ball.json`'s terrain is one
// enormous hook-proof polygon, so the ball is on hook-proof steel on 79 to 99%
// of the frames of every recording in the corpus. What keeps that from being a
// permanent shower is that the spark velocity is taken AT THE CONTACT POINT: a
// rolling ball's contact point is stationary against the ground - that is what
// rolling is - so `omega x r` cancels its linear velocity there and the slip
// the render side thresholds on is a measured mean of 0.00 to 0.05 m/s. Read
// from `linearVelocity` instead, every ball crossing the level would grind the
// whole way, and no invariant anywhere would notice.
//
// The arrival is the other half, and it is the same correction
// `BallHook.bounce` makes for the hook: `collectContactSparks` runs after
// `World.integrate`, so by then the solve has cancelled the very approach the
// sparks are struck by. A ball dropped twelve metres is reported at 0.11 m/s of
// closing where it arrived at 15.4, which is under every threshold - the slam
// threw nothing at all until the ball's pre-solve pose was carried in.
//
// Five rigs, and the pairs are the point: skid against roll says the slip test
// works, slam against roll says the arrival survives the solve, and hook-proof
// against ordinary says the flag is still being read.
// ---------------------------------------------------------------------------
export function caseBallSparks(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // `spawnY` is in the file's pixels like every other coordinate here, so the
  // drop height goes through the same scaling the geometry does.
  const floor = (impermeable: boolean, friction: number, spawnY = 0): RawLevelData => ({
    player: { x: 0, y: spawnY, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 60,
        rot: 0,
        shape: { kind: "rect", w: 8000, h: 40 },
        friction,
        ...(impermeable ? { impermeable: true } : {}),
      },
    ],
  });

  interface Run {
    contactFrames: number;
    maxSlip: number;
    bursts: number;
    slide: number;
    // The fastest the ball was travelling before it first touched anything.
    // Read off the BALL rather than off an event, because the arrival is
    // exactly what a blunt body's events do not carry: by the time
    // `collectContactSparks` runs the solve has answered it.
    arrivalSpeed: number;
    // Drag particles thrown over the LAST third of the run, and how fast the
    // ball was still travelling at the end of it. Together they are the only
    // way to tell "silent because it is rolling" from "silent because it has
    // stopped", and the first is the whole point of measuring slip at the
    // contact point rather than at the ball's centre.
    lateSlide: number;
    finalSpeed: number;
  }

  // Drop the ball onto the floor and watch its OWN contact. `drive` is the
  // one shove a rig gets; nothing is held frame to frame, so what the contact
  // does afterwards is the solver's answer rather than the rig's.
  const drop = (
    data: RawLevelData,
    frames: number,
    drive?: (level: BallLevel, frame: number) => void,
  ): Run => {
    const level = new BallLevel(scaleLevelData(data, 1));
    const ballId = level.ball.id;
    const sparks = new SparkSystem();
    const run: Run = {
      contactFrames: 0, maxSlip: 0, bursts: 0, slide: 0, arrivalSpeed: 0,
      lateSlide: 0, finalSpeed: 0,
    };
    for (let f = 1; f <= frames; f++) {
      drive?.(level, f);
      if (run.contactFrames === 0) {
        run.arrivalSpeed = Math.max(run.arrivalSpeed, level.ball.linearVelocity.length());
      }
      const input: FrameInput = {
        ...emptyFrameInput(),
        mouseWorldPosition: level.ball.globalPosition,
      };
      level.physicsProcess(input, DT);
      const events = level.sparkEvents.filter((e) => e.source === ballId);
      const beforeBursts = sparks.bursts;
      const beforeSlide = sparks.slideParticles;
      sparks.ingest(events);
      sparks.advance(DT);
      run.bursts += sparks.bursts - beforeBursts;
      run.slide += sparks.slideParticles - beforeSlide;
      if (f > (2 * frames) / 3) run.lateSlide += sparks.slideParticles - beforeSlide;
      run.finalSpeed = level.ball.linearVelocity.length();
      if (events.length === 0) continue;
      run.contactFrames++;
      for (const e of events) {
        const dot = e.vel.dot(e.normal);
        run.maxSlip = Math.max(run.maxSlip, e.vel.sub(e.normal.mul(dot)).length());
      }
    }
    return run;
  };

  // One shove, on the frame the ball has settled, and nothing after it.
  const shove = (level: BallLevel, frame: number): void => {
    if (frame === 30) level.ball.linearVelocity = new Vec2(12, 0);
  };

  const say = (name: string, r: Run): void =>
    void details.push(
      `${name}: ${r.contactFrames} contact frames, arrived at ${r.arrivalSpeed.toFixed(2)} m/s, ` +
        `max slip ${r.maxSlip.toFixed(2)} m/s, burst=${r.bursts} slide=${r.slide} ` +
        `(${r.lateSlide} late, still at ${r.finalSpeed.toFixed(1)} m/s)`,
    );

  // (a) Landing, then rolling. The landing is a real arrival and earns its
  // burst; everything after it is a contact the solver has driven to no slip,
  // and it must be silent.
  const rolling = drop(floor(true, 1), 240);
  say("roll", rolling);
  check("roll: the landing earns exactly one burst", rolling.bursts === 1);
  check(`roll: and a rolling ball then grinds nothing (${rolling.slide})`, rolling.slide === 0);
  check(`roll: because its contact does not slip (${rolling.maxSlip.toFixed(2)} m/s)`, rolling.maxSlip < 0.3);

  // (b) The same ball shoved across SLICK hook-proof steel, where friction
  // cannot spin it up to rolling: the contact point really does slide, and it
  // grinds for as long as it does.
  const skid = drop(floor(true, 0.05), 240, shove);
  say("skid", skid);
  check(`skid: the contact really slips (${skid.maxSlip.toFixed(1)} m/s)`, skid.maxSlip > 5);
  check(`skid: and throws a real stream (${skid.slide})`, skid.slide > 200);
  check(`skid: the shove itself is not a fresh strike (${skid.bursts} bursts)`, skid.bursts <= 1);

  // (c) The same shove on a GRIPPY floor. Friction spins the ball up to rolling
  // within a few dozen frames, so it grinds while it is skidding and then stops
  // - which is the pair that says (a) is silent because of the slip test rather
  // than because the ball never sparks.
  // Shorter than the others on purpose: this rig has to catch the ball still
  // MOVING, and `contactDamp` takes a shoved ball from 12 m/s to a standstill
  // inside 200 frames. Shoved at frame 30, it has spun up to rolling by about
  // frame 50 and is still crossing the level at frame 75, which is the window
  // the clause below reads.
  const grippy = drop(floor(true, 1), 75, shove);
  say("grip", grippy);
  check(`grip: a shove skids briefly (${grippy.slide})`, grippy.slide > 0);
  check(
    `grip: far less than the slick floor (${grippy.slide} against ${skid.slide})`,
    grippy.slide * 5 < skid.slide,
  );
  // The sharp half, and the one nothing else here can make: by the end of the
  // run the ball is still CROSSING the level and is silent, because a rolling
  // contact does not slip. Measured at the ball's centre instead of at the
  // contact it reads its full travelling speed and grinds the whole way - which
  // in `levels/ball.json`, whose terrain is one hook-proof polygon, is every
  // ball in the game sparking permanently.
  check(
    `grip: once rolling it goes near-silent while still moving ` +
      `(${grippy.lateSlide} late, at ${grippy.finalSpeed.toFixed(1)} m/s)`,
    grippy.lateSlide < 10 && grippy.finalSpeed > 1.5,
  );
  check(
    `skid: and the slick floor is still grinding at the end (${skid.lateSlide} late)`,
    skid.lateSlide > 20,
  );

  // (d) The same skid on ordinary steel. Hook-proof is a per-SHAPE flag and it
  // still decides: nothing here should report a touch at all.
  const ordinary = drop(floor(false, 0.05), 240, shove);
  say("not hook-proof", ordinary);
  check(
    `not hook-proof: no touch is even reported (${ordinary.contactFrames} frames)`,
    ordinary.contactFrames === 0,
  );

  // (e) Dropped from twelve metres onto the same steel. It arrives at 15 m/s
  // and must strike: this is the clause the ball's pre-solve pose exists for,
  // and it is red on a ball whose spark velocity is read after the contact
  // solve - which reports that arrival as 0.11 m/s of closing.
  const slam = drop(floor(true, 1, -1200), 240);
  say("slam", slam);
  check(`slam: it really does arrive hard (${slam.arrivalSpeed.toFixed(1)} m/s)`, slam.arrivalSpeed > 10);
  // More than one, and correctly so: at 15 m/s and 0.15 restitution the ball
  // rebounds a quarter of a metre and lands again, and a second landing is a
  // second strike. What must not happen is a burst per frame of the 120 it
  // spends in contact, which is what the arrival test is there to prevent.
  check(
    `slam: it strikes on landing and not every frame (${slam.bursts} over ${slam.contactFrames})`,
    slam.bursts >= 1 && slam.bursts <= 3,
  );
  check(
    `slam: and grinds nothing, having never slid (${slam.slide})`,
    slam.slide === 0,
  );

  // (f) Wound up tight against hook-proof steel, which is the one rig here
  // where the spin the ball CARRIES and the spin it REALISES are different
  // numbers.
  //
  // A ball whose chain is wound out has nowhere left to turn: `unwindOverLength`
  // walks its rotation back to where the frame started it, every frame, for as
  // long as the player keeps aiming. The aim goes on commanding 37.5 rad/s
  // regardless - the steering overwrites `angularVelocity` outright and no
  // contact can spend it - so the ball sits in one place at one angle with a
  // rim speed of 4.5 m/s on the books. Read off the commanded spin, its contact
  // slips at 5.76 m/s and grinds two or three particles a frame forever, which
  // is `session-313f`: a stationary ball welded to a wall throwing a permanent
  // stream of sparks. Read off the rotation the frame actually realised, it is
  // silent, and the pair below is what says which one is being read.
  //
  // The steel the ball is wound against has to be the steel it is GROUND
  // against, and the post is both because hook-proof is per SHAPE: the stub at
  // its foot is ordinary steel, so the chain can take it, and everything from
  // the ball's own resting height upward is hook-proof, which is the face the
  // wound-up ball ends pressed into.
  //
  // It was the floor, on the argument that a wedge keeps the two apart - and
  // that only ever worked by a few millimetres. A ball hauled up its own chain
  // does not stay on the ground: the winch pulls it into the post and then
  // rides it UP the post's face, to `anchor.y - sqrt(free² - r²)`, and the
  // anchor can never be lower than one manacle radius off the floor (below that
  // the throw is a hook flying into the floor). At a 20 mm cuff that left the
  // ball 39 mm up, with its 35 mm lug still grazing the ground; at 53.5 mm it
  // is 53 mm up and touching nothing at all, so the case went red reporting no
  // hook-proof contact - the CONTROL failing, with the clause it guards (the
  // silence) as true as it ever was. Moving the post, the aim or the wind-up
  // does not reach it: every variant ends wedged against the post, in the air.
  const wound = ((): { slide: number; contactFrames: number; span: number; command: number } => {
    // The ball's resting centre: floor face (0.40 m) less its own radius. The
    // seam sits here because the two things the post is are split by it - a
    // throw must clear the floor, so the anchor is always BELOW it, and a ball
    // riding up the face is always above it.
    const SEAM = 28;
    const level = new BallLevel(
      scaleLevelData(
        {
          player: { x: 0, y: 0, radius: 8 },
          bodies: [
            {
              kind: "static", x: 0, y: 60, rot: 0,
              shape: { kind: "rect", w: 4000, h: 40 },
              friction: 1, impermeable: true,
            },
            // The post's foot: ordinary steel, so the hook can take it.
            {
              kind: "static", x: 90, y: (SEAM + 40) / 2, rot: 0,
              shape: { kind: "rect", w: 20, h: 40 - SEAM },
              friction: 1, group: "post",
            },
            // ...and its shaft, hook-proof: the face the wind-up presses the
            // ball into, and the steel these sparks would be struck off.
            {
              kind: "static", x: 90, y: (SEAM - 60) / 2, rot: 0,
              shape: { kind: "rect", w: 20, h: SEAM + 60 },
              friction: 1, group: "post", impermeable: true,
            },
          ],
        } as RawLevelData,
        1,
      ),
    );
    const ballId = level.ball.id;
    const sparks = new SparkSystem();
    let prev = emptyFrameInput();
    let slide = 0;
    let contactFrames = 0;
    let command = 0;
    const rotations: number[] = [];
    // The aim the ball is steered by, once the chain is anchored: a fixed 2.5
    // rad ahead of the loop, recomputed against the loop each frame so the error
    // the steering reads - and therefore the spin it commands - never decays.
    const AIM_ERROR = 2.5;
    for (let f = 1; f <= 400; f++) {
      const at = level.ball.globalPosition;
      const input: FrameInput = { ...emptyFrameInput(), mouseWorldPosition: at };
      if (f >= 30) {
        // Thrown at the post's lower corner so the chain anchors low and the
        // winding hauls the ball ALONG the floor rather than up off it.
        input.mouseWorldPosition =
          f < 60
            ? new Vec2(0.78, 0.36)
            : at.add(level.ball.loopDirection.rotated(AIM_ERROR).mul(5));
        input.fire = button(true, prev.fire);
      }
      prev = input;
      const aimError = wrapAngle(
        input.mouseWorldPosition.sub(at).angle() - level.ball.loopDirection.angle(),
      );
      level.physicsProcess(input, DT);
      const before = sparks.slideParticles;
      sparks.ingest(level.sparkEvents.filter((e) => e.source === ballId));
      sparks.advance(DT);
      // The last quarter of the run: by then the chain is wound out and the ball
      // has stopped moving, which is the state the clause is about.
      if (f <= 300) continue;
      slide += sparks.slideParticles - before;
      command = Math.max(command, Math.abs(aimError) * BallPlayer.AIM_TURN_GAIN);
      rotations.push(level.ball.globalRotation);
      if (level.sparkEvents.some((e) => e.source === ballId)) contactFrames++;
    }
    return { slide, contactFrames, span: rotationSpan(rotations), command };
  })();
  details.push(
    `wound: ${wound.contactFrames} of 100 contact frames, commanded ${wound.command.toFixed(1)} rad/s, ` +
      `turned ${wound.span.toFixed(4)} rad, slide=${wound.slide}`,
  );
  check(
    `wound: the aim really is commanding a spin (${wound.command.toFixed(1)} rad/s)`,
    wound.command > 20,
  );
  check(
    `wound: which the chain refuses outright (${wound.span.toFixed(4)} rad turned)`,
    wound.span < 1e-3,
  );
  check(
    `wound: on hook-proof steel the whole time (${wound.contactFrames} frames)`,
    wound.contactFrames === 100,
  );
  check(`wound: and therefore silent (${wound.slide})`, wound.slide === 0);

  return ok(
    "ball-sparks — the ball strikes hook-proof steel, grinds it when it slides, and is silent rolling",
    passed,
    details,
  );
}

// ---------------------------------------------------------------------------
// impermeable-shape — hook-proof is a property of the SURFACE, and the hook
// asks the piece it reached.
//
// It used to be a body KIND, which could say neither of the two things a level
// wants. A kind is one per body, so nothing could be `rigid` and hook-proof at
// once - a crate that falls, is hauled about and still refuses the hook was not
// expressible - and a compound wall was hook-proof in whole or not at all, so a
// single attachable ledge among hook-proof faces could not be authored either.
//
// The ball's hook sweeps and probes and is deflected; its answer to "which
// piece did I hit" is the one the shape/body rule exists to keep honest.
//
// The legacy kind is checked in the same breath: every level on disk still
// carries `kind: "impermeable"`, and the fold-in happens in one place
// (`normalizeLevelData`, inside `scaleLevelData`). If it ever stops happening,
// walls that have repelled the hook since a level was designed silently start
// catching it, which no invariant can see.
// ---------------------------------------------------------------------------
function caseImpermeableShape(): ContactResult {
  // A compound wall: hook-proof on the left piece, attachable on the right.
  const wall = (x: number, hookProof: boolean): LegacyBodyData => ({
    kind: "static",
    x,
    y: 2,
    rot: 0,
    shape: { kind: "rect", w: 1, h: 1 },
    group: "wall",
    ...(hookProof ? { impermeable: true } : {}),
  });
  const bodies: LegacyBodyData[] = [
    wall(-0.5, true),
    wall(0.5, false),
    // The case a kind could not express at all: a dynamic body that is also
    // hook-proof. Pinned with `gravityScale` 0 so the throw meets it where it
    // was authored rather than wherever it has fallen to.
    {
      kind: "rigid",
      x: 3,
      y: 2,
      rot: 0,
      shape: { kind: "rect", w: 1, h: 1 },
      impermeable: true,
    },
    // Authored the retired way, which is how every level on disk still says it.
    { kind: "impermeable", x: 5, y: 2, rot: 0, shape: { kind: "rect", w: 1, h: 1 } },
  ];

  const build = () => {
    const world = new World();
    const data = scaleLevelData({ player: { x: 0, y: 0, radius: 0.08 }, bodies }, 1);
    const built = buildLevelBodies(world, data, () => {});
    for (const b of world.bodies) if (b instanceof RigidBody2D) b.gravityScale = 0;
    return { world, built, data };
  };

  // Does a ball hook thrown straight down at `x` anchor, or is it turned away?
  const ballAttaches = (x: number): boolean => {
    const { world } = build();
    const hook = new BallHook();
    hook.globalPosition = new Vec2(x, 0);
    hook.linearVelocity = new Vec2(0, BallPlayer.HOOK_SPEED);
    let attached = false;
    hook.registerAttachmentCallback(() => {
      attached = true;
    });
    world.add(hook);
    for (let f = 0; f < 30 && !attached; f++) {
      hook.physicsStep(DT);
      if (attached) break;
      world.integrate(DT);
      hook.physicsStep(DT);
    }
    return attached;
  };

  const { built, data } = build();
  // The two grouped walls migrate to ONE body, so the four authored entries are
  // three bodies and the retired-kind wall is the last of them. That renumbering
  // is the migration doing its job rather than an accident of this case: a group
  // was always one body, and a flat entry list was the only thing that could not
  // say so.
  const legacy = data.bodies[2]!;
  const legacyShapes = legacy.objects.filter(isCollisionObject);
  const legacyFolded =
    legacy.kind === "static" &&
    legacyShapes.length === 1 &&
    legacyShapes[0]!.impermeable === true &&
    built.bodies[2]!.body!.getShapes().every((s) => s.impermeable);
  // The group is ONE body of two pieces, and the pieces must disagree - that is
  // the whole statement.
  const pieces = built.bodies[0]!.body!.getShapes();
  const perShape = pieces.length === 2 && pieces[0]!.impermeable && !pieces[1]!.impermeable;

  const ballProof = !ballAttaches(-0.5);
  const ballLedge = ballAttaches(0.5);
  const ballRigid = !ballAttaches(3);

  const passed =
    perShape && legacyFolded && ballProof && ballLedge && ballRigid;
  return ok("impermeable-shape — hook-proof is per surface, and the hook asks the piece it hit", passed, [
    `${perShape ? "ok  " : "BAD "} one compound body, two pieces, only the first hook-proof`,
    `${legacyFolded ? "ok  " : "BAD "} the retired \`kind: "impermeable"\` loads as a static with a hook-proof shape`,
    `${ballProof ? "ok  " : "BAD "} ball hook into the hook-proof piece: ${ballProof ? "deflected" : "ANCHORED"}`,
    `${ballLedge ? "ok  " : "BAD "} ball hook into its attachable sibling: ${ballLedge ? "anchored" : "TURNED AWAY"}`,
    `${ballRigid ? "ok  " : "BAD "} ball hook into a hook-proof RIGID body: ${ballRigid ? "deflected" : "ANCHORED"}`,
  ]);
}

// ---------------------------------------------------------------------------
// collision-mask — which things a piece is in the way of is a property of the
// PIECE, and every path that can stop something honours it.
//
// The scene is the case it exists for: a STOOL, one rigid body of a seat and a
// leg. The seat is in the gameplay plane and stops everything; the leg is
// offset in z to the side of that plane, so the avatar walks past it, the hook
// flies past it and the chain hangs past it - and yet the leg is what the stool
// stands on, takes its weight and topples it. Seat and leg are one body because
// a stool is one thing, so nothing but the piece can say which is which.
//
// Every path a body can be stopped by is asked, for the reason `passable-body`
// asks them all: each is written separately, and a mask honoured by four paths
// out of six is a leg the avatar walks through and is then shoved out of. The
// character sweep, the character's own depenetration, the contact gather, the
// rigid depenetration sweep, the continuous sweep and the raycast.
//
// The SEAT is the control in all of it. A case that reported "passed through"
// for both pieces would be asserting that the stool had been deleted.
//
// And the last two are the point: the chain-through fold (a piece's `wrappable`
// IS the rope bit of its mask, so there is one mechanism and it cannot disagree
// with itself), and the stool STANDING - the leg holds the body up on the floor
// it is not in the avatar's way on.
// ---------------------------------------------------------------------------
function caseCollisionMask(): ContactResult {
  // Seat at y=0 (a 0.34 m round top seen edge-on), leg hanging below it to the
  // floor at y=0.5. The leg is the piece the mask is on.
  const stool = (): LevelBodyData => ({
    kind: "rigid",
    x: 0,
    y: 0,
    rot: 0,
    objects: [
      { type: "collision", shape: { kind: "rect", w: 0.34, h: 0.06 } },
      // ...standing exactly on the floor's face at y=0.5, so "the stool
      // stands" is a statement about the leg holding it up rather than about
      // how far it had to fall first.
      {
        type: "collision",
        y: 0.265,
        shape: { kind: "rect", w: 0.05, h: 0.47 },
        passes: ["player", "hook", "chain"],
      },
    ],
  });
  const floor: LevelBodyData = {
    kind: "static",
    x: 0,
    y: 0.75,
    rot: 0,
    objects: [{ type: "collision", shape: { kind: "rect", w: 8, h: 0.5 } }],
  };

  const build = () => {
    const world = new World();
    const data = scaleLevelData({ player: { x: 0, y: 0, radius: 0.08 }, bodies: [floor, stool()] }, 1);
    const built = buildLevelBodies(world, data, () => {});
    const floorBody = built.bodies[0]!.body as PhysicsBody2D;
    const stoolBody = built.bodies[1]!.body as RigidBody2D;
    return {
      world,
      built,
      floorBody,
      stoolBody,
      seat: stoolBody.getShapes()[0]!,
      leg: stoolBody.getShapes()[1]!,
    };
  };

  const rig = build();
  const legMask = MASK_ALL & ~(LAYER_PLAYER | LAYER_HOOK | LAYER_ROPE);
  // 1. The authored list, as the mask the engine reads - and the fold: the
  // rope's own flag is the `LAYER_ROPE` bit of it and nothing else, so a piece
  // the chain passes through and a piece that is not rope geometry are the same
  // piece by construction.
  const maskOk =
    rig.seat.mask === MASK_ALL &&
    rig.leg.mask === legMask &&
    rig.seat.wrappable &&
    !rig.leg.wrappable &&
    // ...and the layer, which the pieces take from the body they are on: a
    // stool is scenery in both of its halves.
    rig.leg.layer === LAYER_SCENERY;

  // 2. The character sweep, and 3. its depenetration pass: a walker driven
  // sideways through the leg reports nothing and one standing inside it is not
  // pushed out, while the same walk into the seat stops on it.
  const walker = new CharacterBody2D();
  walker.collisionLayer = LAYER_PLAYER;
  walker.setShape(circleShape(0.06));
  rig.world.add(walker);
  const sweepThrough = (y: number): CollisionObject2D | null => {
    walker.globalPosition = new Vec2(-1, y);
    return rig.world.moveAndCollide(walker, new Vec2(2, 0), true)?.getCollider() ?? null;
  };
  const sweepOk = sweepThrough(0.25) === null;
  const sweepControl = sweepThrough(0) === rig.stoolBody;
  walker.globalPosition = new Vec2(0, 0.25);
  const insideOk = rig.world.moveAndCollide(walker, new Vec2(0.01, 0), true) === null;
  rig.world.remove(walker);

  // 4. The contact gather, from both ends: no pair with the ball against the
  // leg, a pair against the seat, and - the half that says the leg is still
  // geometry - a pair between the leg and the FLOOR.
  const ball = new BallPlayer(0.08);
  ball.globalPosition = new Vec2(0, 0.25);
  rig.world.add(ball);
  const contacts = rig.world.collectContacts();
  const pairOn = (shape: CollisionShape2D, other: PhysicsBody2D): boolean =>
    contacts.some(
      (c) =>
        (c.a === rig.stoolBody && c.b === other && c.a.getShapes()[c.shapeA] === shape) ||
        (c.b === rig.stoolBody && c.a === other && c.b.getShapes()[c.shapeB] === shape),
    );
  const contactOk = !pairOn(rig.leg, ball) && pairOn(rig.leg, rig.floorBody);
  rig.world.remove(ball);

  // 5. The rigid depenetration sweep: a ball standing in the leg is not pushed
  // out of it, and one standing in the seat is.
  const pushedOutOf = (y: number): number => {
    const w = build();
    const b = new BallPlayer(0.08);
    b.globalPosition = new Vec2(0, y);
    w.world.add(b);
    const before = b.globalPosition;
    w.world.depenetrateRigid(b, 2);
    return b.globalPosition.distanceTo(before);
  };
  const depenOk = pushedOutOf(0.25) === 0 && pushedOutOf(0) > 0;

  // 6. The continuous sweep, which is the one path that can halt a body against
  // geometry no discrete pass admits exists. The ball is thrown across the leg
  // fast enough to cross it inside one step, so a filter missing here is a ball
  // stopped dead in mid-air. Only STATICS are swept against, so the stool is
  // made one for this half - the mask is the same question either way.
  const sweptPast = (y: number): boolean => {
    const world = new World();
    const data = scaleLevelData(
      { player: { x: 0, y: 0, radius: 0.08 }, bodies: [floor, { ...stool(), kind: "static" }] },
      1,
    );
    buildLevelBodies(world, data, () => {});
    const b = new BallPlayer(0.08);
    b.globalPosition = new Vec2(-0.6, y);
    b.gravityScale = 0;
    b.linearVelocity = new Vec2(60, 0);
    world.add(b);
    world.integrate(DT);
    return b.globalPosition.x > 0.2;
  };
  const ccdOk = sweptPast(0.25) && !sweptPast(0);

  // 7. The raycast, asked as each of the three things a level may exclude. The
  // unlayered ray is the control: the leg is there, and it is only the ASKER
  // that it is not there for.
  const rayWorld = build();
  const ray = (layer: number | undefined): PhysicsBody2D | null => {
    const from = new Vec2(-1, 0.25);
    const to = new Vec2(1, 0.25);
    return (
      rayWorld.world.intersectRay(from, to, {
        collisionMask: MASK_ALL,
        ...(layer !== undefined ? { collisionLayer: layer } : {}),
      })?.collider ?? null
    );
  };
  const rayOk =
    ray(undefined) === rayWorld.stoolBody && ray(LAYER_PLAYER) === null && ray(LAYER_HOOK) === null;

  // 8. The ball's hook, which reaches a surface by neither of the paths above:
  // a swept bar and a resting probe. Thrown level at the leg it flies past;
  // thrown level at the seat it catches.
  const thrownAt = (y: number): boolean => {
    const w = build();
    const hook = new BallHook();
    hook.globalPosition = new Vec2(-0.6, y);
    hook.linearVelocity = new Vec2(BallPlayer.HOOK_SPEED, 0);
    let attached = false;
    hook.registerAttachmentCallback(() => {
      attached = true;
    });
    w.world.add(hook);
    for (let f = 0; f < 30 && !attached; f++) {
      hook.physicsStep(DT);
      if (attached) break;
      w.world.integrate(DT);
      hook.physicsStep(DT);
    }
    return attached;
  };
  const hookOk = !thrownAt(0.25) && thrownAt(0);

  // 10. The chain phase's own pair separation, which is the one positional
  // recovery outside `World` and the one path the mask was first missing from
  // (`session-369f`): the ball anchored to the SEAT has the stool on its chain
  // path, and `separateBallFromPathBodies` picks its partners by body, so it
  // was shoving the ball back out of the legs it had just been let through -
  // 21 mm a frame, and a 15-frame chain stall while it fought the winch.
  //
  // End to end through `BallLevel`, because that is the only way to have a
  // chain path at all: the ball starts inside the leg with the seat overhead,
  // throws straight up, catches the seat, and must still be where it was.
  const chainLevel = new BallLevel({
    player: { x: 0, y: 0, radius: 8 },
    bodies: [
      { kind: "static", x: 0, y: 100, rot: 0, objects: [{ type: "collision", shape: { kind: "rect", w: 800, h: 50 } }] },
      {
        kind: "rigid",
        x: 0,
        y: 0,
        rot: 0,
        objects: [
          { type: "collision", y: -40, shape: { kind: "rect", w: 100, h: 10 } },
          {
            type: "collision",
            y: 15,
            shape: { kind: "rect", w: 10, h: 120 },
            passes: ["player", "hook", "chain"],
          },
        ],
      },
    ],
  } as RawLevelData);
  let prevInput = emptyFrameInput();
  const feedUp = (fire: boolean): void => {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(fire, prevInput.fire),
      mouseWorldPosition: new Vec2(0, -4),
    };
    prevInput = input;
    chainLevel.physicsProcess(input, DT);
  };
  feedUp(false);
  const ballX = chainLevel.ball.globalPosition.x;
  let worstX = 0;
  for (let f = 0; f < 120; f++) {
    feedUp(true);
    worstX = Math.max(worstX, Math.abs(chainLevel.ball.globalPosition.x - ballX));
  }
  // The ball hangs from the seat with the leg through it, and has not been
  // pushed sideways out of it. The bound is a centimetre and the measurement is
  // sub-millimetre, because what a separated ball does is clear the leg's own
  // half-width and then some: 704 mm with the filter removed, which is where
  // the bound comes from rather than from the number this happens to produce.
  const separationOk = chainLevel.ball.chainAnchored && worstX < 0.01;

  // 11. ...and the point of all of it: the stool STANDS. The leg is the only
  // piece that reaches the floor, so a mask that had switched the leg off
  // rather than narrowed it would be a stool sinking through the ground.
  const standWorld = build();
  const startY = standWorld.stoolBody.globalPosition.y;
  for (let f = 0; f < 120; f++) standWorld.world.integrate(DT);
  const sank = standWorld.stoolBody.globalPosition.y - startY;
  const standOk = Math.abs(sank) < 0.01;

  const passed =
    maskOk &&
    sweepOk &&
    sweepControl &&
    insideOk &&
    contactOk &&
    depenOk &&
    ccdOk &&
    rayOk &&
    hookOk &&
    separationOk &&
    standOk;
  return ok("collision-mask — a stool whose legs the player walks between and stands on", passed, [
    `${maskOk ? "ok  " : "BAD "} the leg's mask drops player/hook/chain and nothing else; \`wrappable\` is its rope bit`,
    `${sweepOk && sweepControl ? "ok  " : "BAD "} the character sweep walks through the leg and still stops on the seat`,
    `${insideOk ? "ok  " : "BAD "} a character standing inside the leg is not pushed out`,
    `${contactOk ? "ok  " : "BAD "} no ball-vs-leg contact pair, and the leg still has one against the floor`,
    `${depenOk ? "ok  " : "BAD "} depenetration leaves the ball in the leg and pushes it out of the seat`,
    `${ccdOk ? "ok  " : "BAD "} the continuous sweep flies the ball through the leg and stops it on the seat`,
    `${rayOk ? "ok  " : "BAD "} an unlayered ray finds the leg; the avatar's and the hook's miss it`,
    `${hookOk ? "ok  " : "BAD "} the ball's hook flies past the leg and catches on the seat`,
    `${separationOk ? "ok  " : "BAD "} a ball anchored to the seat is not separated out of the leg (${(worstX * 1000).toFixed(2)} mm, anchored=${chainLevel.ball.chainAnchored})`,
    `${standOk ? "ok  " : "BAD "} the stool stands on the leg it is not in the way with (${(sank * 1000).toFixed(1)} mm in 2 s)`,
  ]);
}

// passable-body — hook-only geometry is a FLAG on the body, and the hook is the
// only thing in the sim that may find it.
//
// It used to be the `anchor` body KIND, and the kind could say only half of what
// levels want. A kind is what a body IS, so hook-only could only ever be
// immovable scenery; the case that motivated the flag is a leaf on a sprung stem
// - a `rigid` body that falls, sags when the player hangs off it, and still
// stops nothing. So a static one and a rigid one are both asserted here, and the
// rigid one is the half a kind could not express at all.
//
// The rule is stronger than `VineLink`'s non-solidity and the difference is the
// interesting part: a vine link blocks nothing but IS blocked by statics, which
// is how a vine drapes over a ledge, while a passable body is blocked by nothing
// at all. Decoupled in one direction only, the scenery a background leaf hangs
// in front of would shove the leaf out of itself - the same one-directional
// failure `cli vines` `link-contacts` exists for, in the other direction.
//
// Every path a body can be stopped by is asked, because each is written
// separately and a flag honoured by three of the four is a leaf that stops the
// player in one situation out of four: the character sweep, the character's own
// depenetration, the contact gather, and the rigid depenetration sweep. The two
// layers are asked as well - a mask-1 raycast (the player's ground and wall
// probes, ledge detection) must miss it while the hook's two-layer ray finds it,
// which is the whole mechanism that makes it attachable and nothing else.
// ---------------------------------------------------------------------------
function casePassableBody(): ContactResult {
  const slab = (x: number, passable: boolean): LevelBodyData => ({
    kind: "static",
    x,
    y: 1,
    rot: 0,
    ...(passable ? { passable: true } : {}),
    objects: [{ type: "collision", shape: { kind: "rect", w: 2, h: 0.4 } }],
  });
  // The leaf: hook-only AND dynamic, which is exactly what the retired kind
  // could not be. Authored over the solid slab so "falls through the floor" is
  // a statement about the floor it is standing on.
  const leaf: LevelBodyData = {
    kind: "rigid",
    x: 4,
    y: 0.2,
    rot: 0,
    passable: true,
    objects: [{ type: "collision", shape: { kind: "circle", r: 0.15 } }],
  };
  const bodies: LevelBodyData[] = [slab(0, true), slab(4, false), leaf];

  const build = () => {
    const world = new World();
    const data = scaleLevelData({ player: { x: 0, y: 0, radius: 0.08 }, bodies }, 1);
    const built = buildLevelBodies(world, data, () => {});
    return { world, built };
  };

  const { world, built } = build();
  const hookOnly = built.bodies[0]!.body as PhysicsBody2D;
  const solid = built.bodies[1]!.body as PhysicsBody2D;
  const leafBody = built.bodies[2]!.body as RigidBody2D;

  // The rope's scan list is exactly the solid bodies, which is what stops a span
  // catching on scenery the player walks through.
  const wrapOk =
    built.wrapBodies.includes(solid) &&
    !built.wrapBodies.includes(hookOnly) &&
    !built.wrapBodies.includes(leafBody);
  const flagOk = hookOnly.passable && !hookOnly.isSolid && leafBody.passable;

  // 1. The character sweep, and 2. the character's depenetration pass: a walker
  // driven through the hook-only slab reports nothing, and one standing inside
  // it is not pushed out. The same walk into the solid slab is the control - a
  // case that reported "passed through" for both would be asserting nothing.
  const walker = new CharacterBody2D();
  walker.setShape(circleShape(0.12));
  world.add(walker);
  const sweepThrough = (x: number, y: number, dx: number): CollisionObject2D | null => {
    walker.globalPosition = new Vec2(x, y);
    return world.moveAndCollide(walker, new Vec2(dx, 0), true)?.getCollider() ?? null;
  };
  const sweepOk = sweepThrough(-2, 1, 4) === null;
  const sweepControl = sweepThrough(2, 1, 4) === solid;
  walker.globalPosition = new Vec2(0, 1);
  const insideOk = world.moveAndCollide(walker, new Vec2(0.01, 0), true) === null;
  world.remove(walker);

  // 3. The contact gather: no pair anywhere, against a static or a rigid.
  const crate = new RigidBody2D();
  crate.setShape(rectShape(0.4, 0.4));
  crate.mass = 10;
  crate.inertia = 1;
  crate.globalPosition = new Vec2(0, 1);
  world.add(crate);
  const contacts = world.collectContacts();
  const touches = (a: PhysicsBody2D, b: PhysicsBody2D): boolean =>
    contacts.some((c) => (c.a === a && c.b === b) || (c.a === b && c.b === a));
  const contactOk = !touches(crate, hookOnly) && !touches(leafBody, solid);

  // 4. The rigid depenetration sweep, from both ends: the crate is not pushed
  // out of the slab it is standing in, and the leaf is not pushed out of the
  // solid floor it is standing in. The second is the half `isSolid` alone does
  // not cover, since a vine link IS pushed out of a static.
  const crateBefore = crate.globalPosition;
  const cratePushed = world.depenetrateRigid(crate, 2, (o) => o === hookOnly);
  const leafBefore = leafBody.globalPosition;
  const leafPushed = world.depenetrateRigid(leafBody, 2);
  const depenOk =
    cratePushed.length === 0 &&
    crate.globalPosition.distanceTo(crateBefore) === 0 &&
    leafPushed.length === 0 &&
    leafBody.globalPosition.distanceTo(leafBefore) === 0;

  // 5. The layers. A mask-1 ray is every query the avatar makes; the hook's is
  // the one that asks for both.
  // A world of the authored geometry alone: the probes above put a crate and a
  // walker in `world`, and a ray answering "the crate" would say nothing about
  // the layers.
  const rayWorld = build();
  const rayTarget = rayWorld.built.bodies[0]!.body as PhysicsBody2D;
  const from = new Vec2(0, -1);
  const to = new Vec2(0, 3);
  const playerRay = rayWorld.world.intersectRay(from, to, { collisionMask: MASK_SOLID });
  const hookRay = rayWorld.world.intersectRay(from, to, { collisionMask: MASK_ALL });
  const rayOk = playerRay === null && hookRay?.collider === rayTarget;

  // 6. ...and the point of all of it: the hook still catches on it.
  const ballWorld = build().world;
  const ballHook = new BallHook();
  ballHook.globalPosition = new Vec2(0, 0);
  ballHook.linearVelocity = new Vec2(0, BallPlayer.HOOK_SPEED);
  let ballAttached = false;
  ballHook.registerAttachmentCallback(() => {
    ballAttached = true;
  });
  ballWorld.add(ballHook);
  for (let f = 0; f < 30 && !ballAttached; f++) {
    ballHook.physicsStep(DT);
    if (ballAttached) break;
    ballWorld.integrate(DT);
    ballHook.physicsStep(DT);
  }

  // 7. A hook-only rigid body is still a rigid body: gravity still acts, and
  // with nothing to stop it the leaf falls straight through the floor it was
  // authored on. That it FALLS is the half that says the flag removes contacts
  // rather than removing the body from the sim.
  const fallWorld = build().world;
  const fallLeaf = fallWorld.bodies.find((b) => b.passable && b instanceof RigidBody2D)!;
  const startY = fallLeaf.globalPosition.y;
  for (let f = 0; f < 60; f++) fallWorld.integrate(DT);
  const fell = fallLeaf.globalPosition.y - startY;
  const fallOk = fell > 1;

  const passed =
    wrapOk &&
    flagOk &&
    sweepOk &&
    sweepControl &&
    insideOk &&
    contactOk &&
    depenOk &&
    rayOk &&
    ballAttached &&
    fallOk;
  return ok("passable-body — hook-only is a flag, and only the hook may find it", passed, [
    `${flagOk ? "ok  " : "BAD "} a static and a RIGID body both carry the flag and report \`isSolid\` false`,
    `${wrapOk ? "ok  " : "BAD "} neither is in the rope's wrap list; the solid slab is`,
    `${sweepOk && sweepControl ? "ok  " : "BAD "} the character sweep walks through it and still stops at the solid slab`,
    `${insideOk ? "ok  " : "BAD "} a character standing inside it is not pushed out`,
    `${contactOk ? "ok  " : "BAD "} no contact pair, crate-vs-slab or leaf-vs-floor`,
    `${depenOk ? "ok  " : "BAD "} depenetration moves neither: blocked by nothing, statics included`,
    `${rayOk ? "ok  " : "BAD "} a mask-1 ray misses it, the hook's two-layer ray finds it`,
    `${ballAttached ? "ok  " : "BAD "} the ball's hook anchors to it`,
    `${fallOk ? "ok  " : "BAD "} the hook-only rigid body still falls (${fell.toFixed(2)} m through the floor)`,
  ]);
}

// ---------------------------------------------------------------------------
// hook-seam — where hook-proof geometry meets attachable geometry, an attach
// beats a bounce, and the anchor lands on the surface.
//
// `impermeable-shape` above asks each surface on its own, one at a time, which
// is every arrangement in which one surface is the only one the hook can reach.
// A seam is not that: the hook touches both at once, so both answer, and the two
// answers are not comparable outcomes - a bounce is "nothing happened, keep
// going" and an attach is the throw being over. Scanned as a single earliest hit
// the two are ranked against each other anyway, and at a seam there is nothing
// to rank by, since the reach is equal. What actually decided was body BUILD
// ORDER, which is to say the order the level file happens to list its bodies in.
//
// `session-596f` is the failure: the hook came to rest in the seam where a
// hook-proof disc meets an attachable pillar, and bounced off the disc at t = 0
// on every frame for 250 frames while sitting on a surface it should have
// anchored to on the first. Nothing about that is a velocity - the hook sat
// still - so the only thing it showed up as was the chain it left dangling,
// frozen at its deployed length with its tip held by geometry, feeding the winch
// stall a blocked correction every one of those frames: 64 cm of chain grown to
// 3.58 m, read from the game as the chain stretching without limit.
//
// So the seam is asserted from both build orders, because an answer that depends
// on which body was listed first is not an answer. The hook-proof surface must
// still win when it is genuinely reached FIRST - otherwise the fix is "attach
// always wins", which deletes hook-proof geometry rather than fixing it - and
// the anchor must land ON the surface, because a sweep that starts embedded
// returns t = 0 and the swept path's "one radius back along the normal" reads
// the hook's own centre as a contact frame and buries the anchor a radius inside
// the body it just caught.
// ---------------------------------------------------------------------------
function caseHookSeam(): ContactResult {
  // Two separate bodies, coplanar top faces meeting at x = 0: hook-proof to the
  // left, attachable to the right. A hook on the seam reaches both at the same
  // instant, by identical arithmetic, so the tie is exact.
  const proof: LegacyBodyData = {
    kind: "static",
    x: -0.5,
    y: 1,
    rot: 0,
    shape: { kind: "rect", w: 1, h: 1 },
    impermeable: true,
  };
  const attachable: LegacyBodyData = {
    kind: "static",
    x: 0.5,
    y: 1,
    rot: 0,
    shape: { kind: "rect", w: 1, h: 1 },
  };
  // Directly behind the hook-proof slab, so a throw down the left side reaches
  // the hook-proof face first and the attachable one only past it.
  const behind: LegacyBodyData = {
    kind: "static",
    x: -0.5,
    y: 3,
    rot: 0,
    shape: { kind: "rect", w: 1, h: 1 },
  };
  const FACE_Y = 0.5; // top face of both slabs
  const HOOK_R = 0.02;

  // Throw a hook straight down at `x` from `y`, or drop it in place at rest when
  // `speed` is 0 (the embedded-start path the session actually hit). `order`
  // decides which body the level lists first.
  const throwAt = (
    x: number,
    y: number,
    speed: number,
    order: LegacyBodyData[],
  ): { attached: boolean; point: Vec2 | null } => {
    const world = new World();
    const data = scaleLevelData({ player: { x: 0, y: 0, radius: 0.08 }, bodies: order }, 1);
    buildLevelBodies(world, data, () => {});
    const hook = new BallHook();
    hook.globalPosition = new Vec2(x, y);
    hook.linearVelocity = new Vec2(0, speed);
    hook.endFlight();
    let point: Vec2 | null = null;
    hook.registerAttachmentCallback((_b, p) => {
      point = p;
    });
    world.add(hook);
    for (let f = 0; f < 30 && point === null; f++) {
      hook.physicsStep(DT);
      if (point !== null) break;
      world.integrate(DT);
    }
    return { attached: point !== null, point };
  };

  const seam = [proof, attachable];
  const seamSwapped = [attachable, proof];
  // On the seam, moving: the sweep ranks a hook-proof and an attachable surface
  // reached at the very same t.
  const moving = throwAt(0, 0.2, BallPlayer.HOOK_SPEED, seam);
  const movingSwapped = throwAt(0, 0.2, BallPlayer.HOOK_SPEED, seamSwapped);
  // On the seam, at rest and already touching both: the probe path, and the
  // sweep's embedded t = 0.
  const resting = throwAt(0, FACE_Y, 0, seam);
  const restingSwapped = throwAt(0, FACE_Y, 0, seamSwapped);

  const anchors = moving.attached && movingSwapped.attached;
  const anchorsAtRest = resting.attached && restingSwapped.attached;
  const orderBlind =
    anchors &&
    anchorsAtRest &&
    moving.point!.sub(movingSwapped.point!).length() < 1e-12 &&
    resting.point!.sub(restingSwapped.point!).length() < 1e-12;
  // On the surface, not a radius inside it. The face is at FACE_Y; a buried
  // anchor reads FACE_Y + HOOK_R.
  const onSurface =
    anchorsAtRest && Math.abs(resting.point!.y - FACE_Y) < 0.1 * HOOK_R && resting.point!.x >= 0;
  // The hook-proof surface still wins when it is genuinely reached first.
  const deflected = !throwAt(-0.5, 0.2, BallPlayer.HOOK_SPEED, [proof, behind]).attached;

  const passed = anchors && anchorsAtRest && orderBlind && onSurface && deflected;
  return ok("hook-seam — an attach beats a bounce where the two surfaces meet", passed, [
    `${anchors ? "ok  " : "BAD "} thrown into the seam: ${anchors ? "anchored" : "BOUNCED OFF THE HOOK-PROOF SIDE"}`,
    `${anchorsAtRest ? "ok  " : "BAD "} at rest touching both: ${anchorsAtRest ? "anchored" : "BOUNCED FOR EVER"}`,
    `${orderBlind ? "ok  " : "BAD "} the same answer with the two bodies listed in either order`,
    `${onSurface ? "ok  " : "BAD "} anchor on the face at y=${FACE_Y}: ${resting.point ? `y=${resting.point.y.toFixed(4)}` : "never anchored"}`,
    `${deflected ? "ok  " : "BAD "} hook-proof reached first still deflects: ${deflected ? "deflected" : "ANCHORED THROUGH IT"}`,
  ]);
}

// ---------------------------------------------------------------------------
// chain-sweep - the player's chain catches a small body it passes at speed.
//
// `session-126f`: the ball dropped from eleven metres with its chain deployed,
// and a 20 x 10 cm block that lay in the chain's way was simply passed
// through. The chain fell 25 cm a frame; the wrap scan is a sample of where
// each span IS, so on f92 the span was above the block, on f94 below it, and
// on the one frame it landed inside (f93) the direction rule - which side is
// the body's CENTRE on - chose the corner the chain was leaving by, which the
// detachment cull dropped a frame later. Every invariant read HEALTHY: the
// chain was never inside anything.
//
// The rope's `continuous` scan sweeps each span from where the last
// regeneration left it (`Rope.sweepSpan`, `SpanSweep`), and a body a span
// passed THROUGH is wrapped from the side it entered. Three rigs, the same
// question each: with the sweep the body is on the chain's path from the frame
// of the crossing and stays there, no invariant fires, and the tunnel monitor
// is silent; with the sweep OFF on the identical run the monitor reports the
// pass-through, which is what makes each rig a detector rather than a script
// that happens to pass.
//
//   drop-block   the recording's rig: the fall past the block, and the whip
//                that follows - a 52 kg ball and a quarter-kilo hook on the
//                far side, arrested over the corner as a swing.
//   drop-post    the same fall past a 5 cm round post, which is the circle
//                branch of the same scan (a disc is crossed by its centre).
//   throw-post   a hook thrown sideways from a FALLING ball: the deploying
//                span sweeps a wedge as the ball drops away under it, and a
//                post inside the wedge is snagged mid-flight - the deploy
//                stops there, as `detectSceneCatch` has always promised.
//   drop-stone   the body moving rather than the chain: a 5 cm stone falls
//                at 11 m/s through a chain held taut from the ball on the
//                floor to a wall, and is caught by it. This is the sweep
//                placing a MOBILE body where it was at the last look.
// ---------------------------------------------------------------------------
interface SweepRun {
  caughtAt: number | null;
  lostAfterCatch: boolean;
  tunnelAt: number | null;
  violations: Violation[];
  peakSpeed: number;
  endSpeed: number;
  deployStoppedAt: number | null;
  // The first frame the obstacle's centre stood on the other side of the
  // chain's span (one it lies along) from the frame before, while not on the
  // chain's path: the chain went through it. The tunnel monitor reads the
  // same crossing by the shape's corners, past a 2 cm tolerance, and a body
  // whose far side clears the span by less in a frame is crossed without it.
  crossedAt: number | null;
}

function runSweepRig(
  data: RawLevelData,
  frames: number,
  input: (f: number, level: BallLevel, prev: FrameInput) => FrameInput,
  obstacleIndex: number,
  continuous: boolean,
): SweepRun {
  const level = new BallLevel(data);
  const obstacle = level.bodies.find((b) => b.buildIndex === obstacleIndex + 1) ?? null;
  const tunnel = new TunnelMonitor();
  const out: SweepRun = {
    caughtAt: null,
    lostAfterCatch: false,
    tunnelAt: null,
    violations: [],
    peakSpeed: 0,
    endSpeed: 0,
    deployStoppedAt: null,
    crossedAt: null,
  };
  let side = 0;
  let prev = emptyFrameInput();
  for (let f = 1; f <= frames; f++) {
    const next = input(f, level, prev);
    prev = next;
    level.physicsProcess(next, DT);
    // The scan is switched at the frame's end, after the shot's own frame has
    // taken its baseline: the sweep needs a previous look before it can see
    // anything, so this leaves the two runs identical up to the first frame
    // the sweep could act on.
    if (!continuous && level.ball.chain) level.ball.chain.continuous = false;
    out.violations.push(...checkBallInvariants(level));
    const tv = tunnel.push(level);
    if (tv) {
      out.violations.push(tv);
      out.tunnelAt ??= tv.frame;
    }
    const chain = level.ball.chain;
    const caught = chain !== null && chain.path().some((n) => n.contact.obj === obstacle);
    if (caught && out.caughtAt === null) out.caughtAt = f;
    let now = 0;
    if (chain !== null && obstacle !== null && !caught) {
      const nodes = chain.path();
      const c = obstacle.globalPosition;
      for (let i = 0; i < nodes.length - 1; i++) {
        const a = nodes[i]!.contact.globalPosition;
        const d = nodes[i + 1]!.contact.globalPosition.sub(a);
        const u = d.lengthSquared() > 0 ? c.sub(a).dot(d) / d.lengthSquared() : -1;
        if (u >= 0 && u <= 1) now = Math.sign(c.sub(a).cross(d));
      }
    }
    if (side !== 0 && now !== 0 && now !== side && out.crossedAt === null) out.crossedAt = f;
    side = now;
    if (!caught && out.caughtAt !== null) out.lostAfterCatch = true;
    if (chain && !level.ball.hookInFlight && out.deployStoppedAt === null) out.deployStoppedAt = f;
    out.peakSpeed = Math.max(out.peakSpeed, level.ball.linearVelocity.length());
    out.endSpeed = level.ball.linearVelocity.length();
  }
  return out;
}

export function caseChainSweep(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const describe = (r: SweepRun): string =>
    `caught @f${r.caughtAt ?? "never"}${r.lostAfterCatch ? " then lost" : ""}, tunnel @f${r.tunnelAt ?? "never"}, ` +
    `${r.violations.length} violation(s), peak ${r.peakSpeed.toFixed(1)} m/s, end ${r.endSpeed.toFixed(1)} m/s`;
  const firstOther = (r: SweepRun): string => {
    const v = r.violations.find((x) => x.kind !== "chain-tunnel");
    return v ? ` (first: f${v.frame} ${v.kind}: ${v.detail})` : "";
  };

  // The recording's rig: the ball eleven metres up, the block 1.13 m under
  // where the chain's first span will fall, the throw at the recording's aim.
  //
  // The block stands where two frames' samples of the falling span pass either
  // side of it - the span sweeps 0.21 m across it a frame - so that only the
  // sweep can see it. At the recording's -325 the aim's slower turn
  // (`AIM_TURN_GAIN`, 2026-09-13) lands the f92 sample on the block, and the
  // chain caught it with the sweep off too, which tests nothing; from -323 to
  // -321 neither sample touches it.
  const drop = (obstacle: ShapeData): RawLevelData =>
    ({
      player: { x: -248.36, y: -1455.64, radius: 8 },
      bodies: [
        {
          kind: "static",
          x: -190,
          y: -322,
          rot: 0,
          friction: 1,
          objects: [{ type: "collision", shape: obstacle }],
        },
      ],
    }) as RawLevelData;
  const dropInput = (f: number, _level: BallLevel, prev: FrameInput): FrameInput => ({
    ...emptyFrameInput(),
    fire: button(f >= 58, prev.fire),
    mouseWorldPosition: new Vec2(-0.32, -9.6),
  });
  const block = { kind: "rect", w: 20, h: 10 } as const;
  const post = { kind: "circle", r: 5 } as const;

  for (const [name, shape] of [
    ["drop-block", block],
    ["drop-post", post],
  ] as const) {
    const on = runSweepRig(drop(shape), 126, dropInput, 0, true);
    const off = runSweepRig(drop(shape), 126, dropInput, 0, false);
    details.push(`${name} sweep on:  ${describe(on)}`);
    details.push(`${name} sweep off: ${describe(off)}`);
    check(`${name}: the chain catches the body as it falls past (f90-f96)`, on.caughtAt !== null && on.caughtAt >= 90 && on.caughtAt <= 96);
    check(`${name}: ...and keeps it on its path`, !on.lostAfterCatch);
    check(`${name}: nothing tunnels and no invariant fires${firstOther(on)}`, on.violations.length === 0);
    check(`${name}: the ball is arrested from ${on.peakSpeed.toFixed(1)} m/s to a swing under 6 m/s`, on.peakSpeed > 14 && on.endSpeed < 6);
    const through = off.tunnelAt ?? off.crossedAt;
    check(
      `${name}: without the sweep the chain passes through it (tunnel @f${off.tunnelAt ?? "never"}, crossed @f${off.crossedAt ?? "never"})`,
      through !== null && through >= 90 && through <= 96,
    );
    check(`${name}: ...and never holds it`, off.caughtAt === null || off.lostAfterCatch);
  }

  // The throw from a falling ball. The ball drops from eight metres aiming to
  // its right, so the loop faces sideways by the time it fires at f60, a
  // second in and falling at ~10 m/s; the hook leaves at 12 m/s and the span
  // between them sweeps a wedge the post sits inside without ever lying on
  // any frame's sample of it - the f62 and f63 spans pass 6 cm either side of
  // a post 3 cm across.
  const throwData: RawLevelData = {
    player: { x: 0, y: -800, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 60,
        y: -297,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "circle", r: 3 } }],
      },
    ],
  } as RawLevelData;
  const FIRE_AT = 60;
  const throwInput = (f: number, level: BallLevel, prev: FrameInput): FrameInput => ({
    ...emptyFrameInput(),
    fire: button(f >= FIRE_AT, prev.fire),
    // Aim to the right until the shot, then stop aiming (the ball's own centre).
    mouseWorldPosition:
      f < FIRE_AT ? level.ball.globalPosition.add(new Vec2(2, 0)) : level.ball.globalPosition,
  });
  const on = runSweepRig(throwData, 90, throwInput, 0, true);
  const off = runSweepRig(throwData, 90, throwInput, 0, false);
  details.push(`throw-post sweep on:  ${describe(on)}, deploy stopped @f${on.deployStoppedAt ?? "never"}`);
  details.push(`throw-post sweep off: ${describe(off)}, deploy stopped @f${off.deployStoppedAt ?? "never"}`);
  check(`throw-post: the deploying chain snags the post within three frames of the shot`, on.caughtAt !== null && on.caughtAt > FIRE_AT && on.caughtAt <= FIRE_AT + 3);
  check(`throw-post: ...which ends the deploy there (stopped @f${on.deployStoppedAt ?? "never"})`, on.deployStoppedAt === on.caughtAt);
  check(`throw-post: nothing tunnels and no invariant fires${firstOther(on)}`, on.violations.length === 0);
  check(`throw-post: without the sweep the span passes over the post (tunnel @f${off.tunnelAt ?? "never"})`, off.tunnelAt !== null && off.tunnelAt > FIRE_AT && off.tunnelAt <= FIRE_AT + 3);
  check(`throw-post: ...and the deploy runs to full length instead (stopped @f${off.deployStoppedAt ?? "never"})`, off.caughtAt === null && off.deployStoppedAt !== null && off.deployStoppedAt > FIRE_AT + 3);

  // The stone through the taut chain. The ball sits on a floor aiming right
  // for four frames so the loop faces the wall, fires, and the hook bites the
  // wall's face; the chain then runs from the ball's rim up to the anchor and
  // the stone, dropped from seven metres, falls through it at 11 m/s.
  const stoneData: RawLevelData = {
    player: { x: 0, y: -20, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 50,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 600, h: 100 } }],
      },
      {
        kind: "static",
        x: 160,
        y: -60,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 20, h: 120 } }],
      },
      {
        kind: "rigid",
        // Dropped from where its frames' samples fall either side of the chain,
        // 9.7 cm above it and 9.3 below, so only the sweep sees the crossing (at
        // -700 the f68 sample sat 6.5 mm off the chain's line and caught it
        // without the sweep).
        x: 80,
        y: -709,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", material: "stone", shape: { kind: "circle", r: 5 } }],
      },
    ],
  } as RawLevelData;
  const stoneInput = (f: number, level: BallLevel, prev: FrameInput): FrameInput => ({
    ...emptyFrameInput(),
    fire: button(f >= 5, prev.fire),
    mouseWorldPosition: f < 5 ? level.ball.globalPosition.add(new Vec2(2, 0)) : level.ball.globalPosition,
  });
  const stoneOn = runSweepRig(stoneData, 200, stoneInput, 2, true);
  const stoneOff = runSweepRig(stoneData, 200, stoneInput, 2, false);
  details.push(`drop-stone sweep on:  ${describe(stoneOn)}`);
  details.push(`drop-stone sweep off: ${describe(stoneOff)}`);
  check(`drop-stone: the chain catches the falling stone (f66-f72)`, stoneOn.caughtAt !== null && stoneOn.caughtAt >= 66 && stoneOn.caughtAt <= 72);
  check(`drop-stone: ...and keeps it`, !stoneOn.lostAfterCatch);
  check(`drop-stone: nothing tunnels and no invariant fires${firstOther(stoneOn)}`, stoneOn.violations.length === 0);
  check(`drop-stone: without the sweep the stone falls through the chain (tunnel @f${stoneOff.tunnelAt ?? "never"})`, stoneOff.tunnelAt !== null && stoneOff.tunnelAt >= 66 && stoneOff.tunnelAt <= 74);

  // ...and the mirror of it: a body that did NOT travel is not swept at all.
  //
  // `session-439f` f320. A `repeat` platform reaching the end of its run is put
  // back at the start (`moverScript`), and the sweep placed it where the last
  // regeneration saw it - fifteen metres away - so the whole of its run read as
  // ground the platform had just crossed. The player hanging over that run was
  // wrapped onto a body that was never there: the chain went from 1.48 m to
  // 6.95 m in one frame and the ball from 2.3 m/s to 45. The same rig as the
  // stone, with the falling body replaced by a platform whose jump home cuts
  // straight through the taut chain and whose travelled route goes nowhere near
  // it (up, across three metres overhead, and down again).
  const jumpData: RawLevelData = {
    player: { x: 0, y: -20, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 50,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 600, h: 100 } }],
      },
      {
        kind: "static",
        x: 160,
        y: -60,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 20, h: 120 } }],
      },
      {
        kind: "static",
        x: 250,
        y: -40,
        rot: 0,
        friction: 1,
        moveNodes: [
          { x: 0, y: 0 },
          { x: 0, y: -260 },
          { x: -350, y: -260 },
          { x: -350, y: 0 },
        ],
        moveMode: "repeat",
        moveSpeed: 400,
        objects: [{ type: "collision", shape: { kind: "rect", w: 20, h: 20 } }],
      },
    ],
  } as RawLevelData;
  const jumpOn = runSweepRig(jumpData, 200, stoneInput, 2, true);
  details.push(`jump-home sweep on:  ${describe(jumpOn)}`);
  check(`jump-home: the platform's jump home catches nothing (caught @f${jumpOn.caughtAt ?? "never"})`, jumpOn.caughtAt === null);
  check(`jump-home: nothing tunnels and no invariant fires${firstOther(jumpOn)}`, jumpOn.violations.length === 0);
  // The ball is hanging on that chain, so a phantom wrap shows up as a kick:
  // it swings under its own weight and nothing else, which is well under a
  // metre a second.
  check(`jump-home: ...and the ball is not flung (peak ${jumpOn.peakSpeed.toFixed(2)} m/s)`, jumpOn.peakSpeed < 3);

  return ok("chain-sweep — the player's chain catches a small body it passes at speed, and the whip that follows is a swing", passed, details);
}

// chain-sweep-slide-off - a corner the span was already cutting is not a body
// passing through the span.
//
// `session-3649f` f3474 (and f2633 before it, the same way): the ball on the
// ground winding its deployed chain in against a hook hanging at full length,
// and the span from the coil's exit cutting 4 mm through the tip of a polygon
// corner 3 cm from the exit - close enough that the start-proximity gate had
// declined to wrap it, which is the tolerated-penetration state every gate
// leaves behind. One more frame of winding slid the corner back out to the
// body's side. `shapeCrossesSpan` reported it arriving from ABOVE - the side
// that vertex alone had poked through to, opposite to the rest of the shape -
// so the rope was bent round the body counter-clockwise, from the tangent
// vertex 80 cm away on its far side: 2 cm over length through a corner the
// rope never touched, the hanging hook hauled 1.3 m in one frame to fit, and
// the attach that followed anchored the chain over that phantom wrap.
//
// The rule: a crossing found while the span was already cutting the shape at
// the last look is discarded, and the overlap test answers for the shape. The
// case is the recording's geometry - the polygon and the two spans exactly -
// played both ways. Forwards is the slide-off: the old span cuts the shape,
// the new stands clear, and there is no crossing. Backwards, the same two
// spans are the rope arriving from clear onto the corner: a genuine crossing,
// reported CLOCKWISE - the side the corner and the rest of its body stood on -
// at the corner itself. The pair is what makes this a detector of the rule
// rather than of a null: without it the forward crossing is reported from the
// wrong side, and a rule that silenced the sweep outright would fail the
// backward half.
function caseChainSweepSlideOff(): ContactResult {
  const world = new World();
  const data = scaleLevelData(
    {
      player: { x: 0, y: 0, radius: 8 },
      bodies: [
        {
          kind: "static",
          x: 2025.655172413799,
          y: -301.2873563218392,
          rot: 0,
          friction: 1,
          objects: [
            {
              type: "collision",
              shape: {
                kind: "poly",
                verts: [
                  { x: 4.344827586207017, y: -98.71264367816089 },
                  { x: 4.3448275862069945, y: -18.71264367816088 },
                  { x: 64.34482758620676, y: 91.28735632183908 },
                  { x: -15.655172413793284, y: 51.2873563218391 },
                  { x: -35.655172413793025, y: -8.712643678160891 },
                  { x: -25.655172413793142, y: -88.71264367816089 },
                ],
              },
            },
          ],
        },
      ],
    } as RawLevelData,
    PX,
  );
  const shape = buildLevelBodies(world, data, () => {}).bodies[0]!.body!.primaryShape();
  const corner = new Vec2(20, -3.9);
  // The coil's exit and the hanging hook, at the regeneration before (f3473's
  // baseline) and at f3474's.
  const forwards = {
    s0: new Vec2(19.97487551319471, -3.8794840989273722),
    e0: new Vec2(21.40707855662092, -4.758101078934793),
    s1: new Vec2(19.985470386210746, -3.891469961889547),
    e1: new Vec2(21.406550751512967, -4.734414902302741),
  };
  const backwards = { s0: forwards.s1, e0: forwards.e1, s1: forwards.s0, e1: forwards.e0 };
  const before = Intersections.intersectsSegment(shape, new Segment(forwards.s0, forwards.e0));
  const after = Intersections.intersectsSegment(shape, new Segment(forwards.s1, forwards.e1));
  const off = shapeCrossesSpan(shape, null, forwards, () => true);
  const on = shapeCrossesSpan(shape, null, backwards, () => true);

  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const status = (s: IntersectionStatus): string => IntersectionStatus[s]!;
  check(`the span at the last look cut the corner (${status(before)})`, before === IntersectionStatus.Overlap);
  // The corner slid out by a tenth of a millimetre (the crossing sits at
  // u = 0.01 on the span, t = 0.98 through the motion), so the new span
  // touches it rather than standing clear; what matters is that it no longer
  // cuts the shape.
  check(`...and now no more than touches it (${status(after)})`, after !== IntersectionStatus.Overlap);
  check(
    `sliding off the corner is not a crossing (got ${off ? `${WrapDirection[off.side]} at ${off.point}` : "none"})`,
    off === null,
  );
  check(
    `arriving onto it is, clockwise, at the corner (got ${on ? `${WrapDirection[on.side]} at ${on.point}` : "none"})`,
    on !== null && on.side === WrapDirection.Clockwise && on.point.distanceTo(corner) < 1e-6,
  );

  // The same thing end to end, on a rig. The ball on a floor throws up and to
  // the right, runs out of chain in the air at 1.8 m and leaves the hook
  // hanging there; then the aim circles it at 10 rad/s and the ball winds the
  // chain in. A wedge stands beside the ball with its top corner 6 cm under
  // the throw line, and as the coil walks the span's exit round the rim the
  // span nicks that corner and slides off it again. Without the rule the
  // slide-off is read as the wedge passing through the span from above: the
  // path is bent under the wedge round its bottom corners, 90 cm under the
  // floor, the hanging hook is hauled 71 cm in one frame to pay for it, and
  // the chain is lost the frame after (measured with the rule switched off:
  // jump 0.705 m and 2.13 m of path at f39). With it the hook comes in at the
  // winding's own pace, and the path never lengthens by more than its ends
  // moved: a path from the rim to a tip can only grow by the tip's
  // displacement plus the rim exit's (the ball's travel and its turn at the
  // rim). The hanging hook is a slack tip falling past the wedge, so its path
  // does lengthen as it wraps the corner, by centimetres a frame, all of it
  // the tip's own fall.
  const rig = {
    player: { x: 0, y: -12, radius: 8 },
    bodies: [
      {
        kind: "static",
        x: 0,
        y: 50,
        rot: 0,
        friction: 1,
        objects: [{ type: "collision", shape: { kind: "rect", w: 1000, h: 100 } }],
      },
      {
        kind: "static",
        x: 0,
        y: 0,
        rot: 0,
        friction: 1,
        objects: [
          {
            type: "collision",
            shape: {
              kind: "poly",
              verts: [
                { x: 34, y: -7 },
                { x: 94, y: -27 },
                { x: 94, y: 73 },
                { x: 44, y: 73 },
              ],
            },
          },
        ],
      },
    ],
  } as RawLevelData;
  const level = new BallLevel(rig);
  let prev = emptyFrameInput();
  let angle = Math.atan2(-1.33, 1.9);
  let hungAt: number | null = null;
  let lastTip: Vec2 | null = null;
  let lastLen: number | null = null;
  let lastBall: Vec2 | null = null;
  let lastTurn = 0;
  let jump = 0;
  let jumpAt: number | null = null;
  let lengthened = 0;
  let lengthenedAt: number | null = null;
  let lostAt: number | null = null;
  for (let f = 1; f <= 60; f++) {
    const ball = level.ball;
    if (hungAt !== null && f > hungAt + 5) angle += 10 * DT;
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(f >= 10, prev.fire),
      mouseWorldPosition: ball.globalPosition.add(new Vec2(Math.cos(angle) * 2, Math.sin(angle) * 2)),
    };
    prev = input;
    level.physicsProcess(input, DT);
    const chain = ball.chain;
    const tip = ball.chainTip;
    if (!chain) {
      // No chain before the throw; none after the hook hung is the loss.
      if (hungAt === null) continue;
      lostAt = f;
      break;
    }
    if (tip && !ball.hookInFlight) {
      hungAt ??= f;
      const len = chain.getCurrentLength();
      if (lastTip) {
        const d = tip.globalPosition.distanceTo(lastTip);
        if (d > jump) {
          jump = d;
          jumpAt = f;
        }
      }
      if (lastLen !== null && lastTip !== null && lastBall !== null) {
        const ends =
          tip.globalPosition.distanceTo(lastTip) +
          ball.globalPosition.distanceTo(lastBall) +
          Math.abs(ball.globalRotation - lastTurn) * ball.radius;
        if (len - lastLen - ends > lengthened) {
          lengthened = len - lastLen - ends;
          lengthenedAt = f;
        }
      }
      lastTip = tip.globalPosition;
      lastLen = len;
      lastBall = ball.globalPosition;
      lastTurn = ball.globalRotation;
    }
  }
  check(`wind-in: the hook hangs at full length from f${hungAt} and is wound in`, hungAt !== null && hungAt < 30);
  check(`wind-in: ...never hauled more than 15 cm in a frame (max ${(jump * 100).toFixed(1)} cm @f${jumpAt})`, jump < 0.15);
  check(
    `wind-in: ...and the path never lengthens by more than its ends moved (most past them ${(lengthened * 1000).toFixed(1)} mm @f${lengthenedAt})`,
    lengthened < 0.001,
  );
  check(`wind-in: the chain is not lost (lost @f${lostAt ?? "never"})`, lostAt === null);
  return ok(
    "chain-sweep-slide-off — a corner the span was already cutting sliding back out is not a body passing through the span",
    passed,
    details,
  );
}

// chain-sweep-start-gate - a corner the span's own start slid past is not a
// body passing through the span.
//
// `session-391f` f250: the ball rolling up the face of a small block that sits
// in a pocket of the ground, with the coil's exit ON that face 3 mm below its
// top corner and the span to the anchor leaving 45 um off the corner - a chain
// lying against a corner. One frame of rolling carried the exit 1.9 cm up the
// face past the corner; the span pivots about its start, so the corner changed
// sides 2.8 mm from the start (u = 0.002) and `shapeCrossesSpan` reported the
// block passing through the chain clockwise. The start stood clear of the
// block, so `regeneratePath` wrapped it at its tangent vertex from there in
// that hand: the block's bottom corner, 24 cm down the face at the bottom of
// the pocket. 24 cm of phantom path, a 6.5 m/s haul to fit it, and the ball
// leashed 18 cm from the pocket for the rest of the run with every turn refused
// - reported as the rolling input being blocked. The corner that crossed
// stands 1.6 cm from the start, inside the gate the sample would have refused
// it under; the relocation is what let the crossing out from under that gate.
//
// The rule: a crossing that happened within `Rope.WRAP_START_GATE` of the
// span's start, measured at the crossing, is the start node's business and is
// not a crossing. The case is the recording's polygon and its two spans
// exactly. Ungated, the crossing is reported where the finding says and the
// tangent vertex it relocates to is the pocket corner; gated, there is none.
// The control is a span deep enough in the scene to be the span's own affair:
// drawn under the block and raised through its pocket corner mid-span, which
// the gate must still report, from below, at that corner.
function caseChainSweepStartGate(): ContactResult {
  const world = new World();
  const data = scaleLevelData(
    {
      player: { x: 0, y: 0, radius: 8 },
      bodies: [
        {
          kind: "static",
          x: 1785.7664697474097,
          y: -93.39167353808222,
          rot: 1.308996938995747,
          friction: 1,
          objects: [
            {
              type: "collision",
              shape: {
                kind: "poly",
                verts: [
                  { x: 49.38642064438101, y: 60.61398751967724 },
                  { x: 32.656094569624806, y: 45.778348354736345 },
                  { x: 30.761407659809763, y: 14.212383115039021 },
                  { x: 43.0088563737257, y: 7.141315303173414 },
                  { x: 64.91556335053221, y: 2.6584379423333555 },
                ],
              },
            },
          ],
        },
      ],
    } as RawLevelData,
    PX,
  );
  const shape = buildLevelBodies(world, data, () => {}).bodies[0]!.body!.primaryShape();
  const topCorner = new Vec2(17.9, -0.5);
  const pocketCorner = new Vec2(18, -0.3);
  // The coil's exit and the anchor at the regeneration before (f249's baseline)
  // and at f250's first, the one before the length solve.
  const slide = {
    s0: new Vec2(17.901532977128944, -0.49747403022991454),
    e0: new Vec2(17.1694636199662, -1.6633914986844422),
    s1: new Vec2(17.897122553545707, -0.5156368233372356),
    e1: new Vec2(17.1694636199662, -1.6633914986844422),
  };
  const gate = Rope.WRAP_START_GATE;
  const status = (s: IntersectionStatus): string => IntersectionStatus[s]!;
  const before = Intersections.intersectsSegment(shape, new Segment(slide.s0, slide.e0));
  const after = Intersections.intersectsSegment(shape, new Segment(slide.s1, slide.e1));
  const ungated = shapeCrossesSpan(shape, null, slide, () => true);
  const gated = shapeCrossesSpan(shape, null, slide, () => true, gate);

  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const where = (c: { side: WrapDirection; point: Vec2 } | null): string =>
    c ? `${WrapDirection[c.side]} at ${c.point}` : "none";
  check(
    `the chain lay against the corner at the last look (${status(before)}) and stands clear now (${status(after)})`,
    before === IntersectionStatus.Touching && after === IntersectionStatus.Separate,
  );
  const along = ungated ? ungated.u * slide.s1.distanceTo(slide.e1) : NaN;
  check(
    `ungated, the corner reads as crossing clockwise ${(along * 1000).toFixed(1)} mm from the start (got ${where(ungated)})`,
    ungated !== null &&
      ungated.side === WrapDirection.Clockwise &&
      ungated.point.distanceTo(topCorner) < 1e-6 &&
      along < gate,
  );
  check(
    `...a corner ${(ungated ? ungated.point.distanceTo(slide.s1) * 100 : NaN).toFixed(1)} cm from the start, which the sample's gate (${(gate * 100).toFixed(0)} cm) refuses to wrap`,
    ungated !== null && ungated.point.distanceTo(slide.s1) < gate,
  );
  const relocated = ungated === null ? null : RopeGeneration.calculateTangentVertexIndex(shape, ungated.side, slide.s1);
  const relocatedTo = relocated === null ? null : ShapeGeometry.getGlobalCorners(shape)[relocated]!;
  check(
    `...and the tangent vertex it relocates the wrap to is the pocket corner ${(relocatedTo ? relocatedTo.distanceTo(slide.s1) * 100 : NaN).toFixed(0)} cm away (got ${relocatedTo ?? "none"})`,
    relocatedTo !== null && relocatedTo.distanceTo(pocketCorner) < 1e-6 && relocatedTo.distanceTo(slide.s1) > gate,
  );
  check(`gated, the start sliding past the corner is not a crossing (got ${where(gated)})`, gated === null);

  // The control: a level span 41 cm wide drawn 10 cm under the block's base,
  // raised 20 cm so the pocket corner passes up through its middle.
  const raise = {
    s0: new Vec2(17.6, -0.2),
    e0: new Vec2(18.2, -0.2),
    s1: new Vec2(17.6, -0.4),
    e1: new Vec2(18.2, -0.4),
  };
  const control = shapeCrossesSpan(shape, null, raise, () => true, gate);
  check(
    `a corner crossing mid-span is still reported, from below, at the corner (got ${where(control)}, ${(control ? control.u * raise.s1.distanceTo(raise.e1) * 100 : NaN).toFixed(0)} cm from the start)`,
    control !== null &&
      control.side === WrapDirection.CounterClockwise &&
      control.point.distanceTo(pocketCorner) < 1e-6 &&
      control.u * raise.s1.distanceTo(raise.e1) > gate,
  );
  return ok(
    "chain-sweep-start-gate - a corner the span's own start slid past is not a body passing through the span",
    passed,
    details,
  );
}

// chain-sweep-behind-start - a crossing is never wrapped at a corner outside
// the span's own extent.
//
// `session-435f` f254: the ball sat on the floor just past the top corner of
// one of the floor's pieces, and its chain ran from the ball's underside along
// the floor to the cuff lying 60 cm to its left. A kink in that piece's top
// face, a centimetre proud of its neighbours and within a millimetre of the
// chain, crossed the span as the ball rolled - the chain lying on it - and
// the sweep reported it, rightly. The wrap was then placed at the piece's
// tangent from the span's start, and the start stood 2 mm off the line of the
// piece's 45 degree underside, which it therefore saw edge-on: the tangent was
// that face's far end, 1.1 m down and 1.1 m BEHIND the start. The path read
// 4.28 m on a 1.8 m chain, the lease held it as slack, and the chain ran
// through the floor to that corner for the rest of the run (`chain-clip`
// from f254, 277 frames of it).
//
// The rule (`Rope.crossedWrapVertex`): a tangent outside the span's extent is
// not a corner the span can bend round, and the vertex that crossed is. The
// case is the recording's floor piece and its two spans exactly; the control
// is a block raised clean through a span's middle, whose tangent lies inside
// the span and is still the one taken.
function caseChainSweepBehindStart(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };
  const at = (corners: readonly Vec2[]): StaticBody2D => {
    const centre = polyCentroid(corners);
    const body = new StaticBody2D();
    body.globalPosition = centre;
    body.setShape(polyShape(corners.map((c) => c.sub(centre))));
    return body;
  };
  // The floor piece, in the world, as the recording has it.
  const kink = new Vec2(10.8712108441582, 8.990368510636962);
  const farCorner = new Vec2(12.200000000000003, 10.100000000000001);
  const piece = at([
    new Vec2(10.645314567617389, 9.008230076689028),
    kink,
    new Vec2(11.099999999999987, 8.999999999999995),
    farCorner,
  ]).primaryShape();
  // The span from the ball's underside to the cuff's hinge, at the
  // regeneration before and at f254's.
  const roll = {
    s0: new Vec2(11.117409440914464, 8.996379959113208),
    e0: new Vec2(10.51828928688478, 8.981956086053463),
    s1: new Vec2(11.120610601588142, 8.995983788335224),
    e1: new Vec2(10.518289303024495, 8.98195608967045),
  };
  const span = new Segment(roll.s1, roll.e1);
  const crossing = shapeCrossesSpan(piece, null, roll, () => true, Rope.WRAP_START_GATE);
  check(
    `the floor's kink crosses the chain lying on it (got ${crossing ? `${WrapDirection[crossing.side]} at ${crossing.point}` : "none"})`,
    crossing !== null && crossing.point.distanceTo(kink) < 1e-9,
  );
  if (crossing === null) return ok("chain-sweep-behind-start - a crossing is never wrapped at a corner outside the span", false, details);
  const corners = ShapeGeometry.getGlobalCorners(piece);
  const tangent = RopeGeneration.calculateTangentVertexIndex(piece, crossing.side, span.start);
  const behind = (p: Vec2): boolean => span.direction().dot(p.sub(span.start)) < 0;
  check(
    `the tangent from the span's start is the underside's far end, behind the start (got ${tangent === null ? "none" : corners[tangent]})`,
    tangent !== null && corners[tangent]!.distanceTo(farCorner) < 1e-9 && behind(corners[tangent]!),
  );
  const chosen = Rope.crossedWrapVertex(piece, crossing.side, span, crossing.point);
  check(
    `...and the wrap is the kink that crossed (got ${chosen === null ? "none" : corners[chosen]})`,
    chosen !== null && corners[chosen]!.distanceTo(kink) < 1e-9,
  );

  // The control: a 20 cm block raised up through the middle of a level 1 m
  // span, which bends round the corner the tangent names.
  const block = at([new Vec2(0.4, 0.1), new Vec2(0.6, 0.1), new Vec2(0.6, 0.3), new Vec2(0.4, 0.3)]).primaryShape();
  const raise = { s0: new Vec2(0, 0), e0: new Vec2(1, 0), s1: new Vec2(0, 0.2), e1: new Vec2(1, 0.2) };
  const through = new Segment(raise.s1, raise.e1);
  const lift = shapeCrossesSpan(block, null, raise, () => true, Rope.WRAP_START_GATE);
  const blockCorners = ShapeGeometry.getGlobalCorners(block);
  const blockTangent =
    lift === null ? null : RopeGeneration.calculateTangentVertexIndex(block, lift.side, through.start);
  const blockChosen = lift === null ? null : Rope.crossedWrapVertex(block, lift.side, through, lift.point);
  check(
    `control: a block raised through a span's middle is wrapped at its tangent, inside the span (got ${blockChosen === null ? "none" : blockCorners[blockChosen]})`,
    lift !== null &&
      blockTangent !== null &&
      blockChosen === blockTangent &&
      !behind(blockCorners[blockTangent]!) &&
      through.direction().dot(blockCorners[blockTangent]!.sub(through.end)) <= 0,
  );
  return ok("chain-sweep-behind-start - a crossing is never wrapped at a corner outside the span", passed, details);
}

// chain-graze-gate - a body the sweep watched pass through a span is wrapped
// however little it has passed by.
//
// The grazing gate refuses a corner within `MIN_WRAP_DEFLECTION` of the span's
// line, and its argument is about a corner the span merely passes CLOSE to:
// nothing happened, so nothing need be recorded. A swept crossing is the
// opposite claim, and its deflection is small exactly when the crossing is
// fresh - a shape the span has only just gone through is still a hair from the
// line. Gated on that, the wrap was thrown away on the one frame it was worth
// having: `session-2202f` f2093, where the sweep named the right corner and the
// right hand at 4.3 mm and the gate refused it at 5, and by f2095 the chain was
// out the far side of a 10 cm rail sleeper. Seven of the eleven crossings that
// recording swept were refused the same way.
//
// The rig makes that phase certain instead of lucky: a 20 x 10 cm slat CREEPS
// through a taut chain at 12 cm/s, which is 2 mm a frame, so the first look at
// which it is across is by construction inside the gate. Asserted as such, or
// the case could stop being about the gate without saying so. The A/B is the
// sweep, as every rig in `chain-sweep`: with it the slat is caught and held,
// without it the monitor reports the pass-through - and with the gate applied
// to swept crossings the sweep-on run behaves like the sweep-off one, which is
// what makes this red.
function caseChainGrazeGate(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // The recording's own geometry: the rail sleeper - a 20 x 10 cm slat at 45
  // degrees, `levels/ball.json` body 45 - and the chain's two ends at the two
  // regenerations either side of the crossing. The span is the ball's cuff to
  // the dangling chain tip, which at f2093 has just reached full stretch.
  const world = new World();
  const slat = new StaticBody2D();
  world.add(slat);
  slat.addShape(ShapeGeometry.createRectangle(0.2, 0.1), Vec2.ZERO);
  slat.globalPosition = new Vec2(809, -1142).mul(PX);
  slat.globalRotation = Mathf.Pi / 4;
  const cuff = new StaticBody2D();
  world.add(cuff);
  cuff.addShape(ShapeGeometry.createCircle(0.001), Vec2.ZERO);
  const tip = new StaticBody2D();
  world.add(tip);
  tip.addShape(ShapeGeometry.createCircle(0.001), Vec2.ZERO);

  const SPANS = {
    f2092: { a: new Vec2(862.9, -1098.9), b: new Vec2(750.6, -1232.6) },
    f2093: { a: new Vec2(859.5, -1090.9), b: new Vec2(740.6, -1230.8) },
  };
  const place = (s: { a: Vec2; b: Vec2 }): void => {
    cuff.globalPosition = s.a.mul(PX);
    tip.globalPosition = s.b.mul(PX);
  };

  const rope = new Rope(new RopeContact(cuff, Vec2.ZERO), new RopeContact(tip, Vec2.ZERO), [], null);
  // The ball's chain is the one rope that sweeps, and this is a case about the
  // sweep's answer being kept.
  rope.continuous = true;
  const scene: PhysicsBody2D[] = [slat];

  // f2092: the slat is clear of the span, so nothing is wrapped and this is the
  // baseline the sweep measures the crossing from.
  place(SPANS.f2092);
  rope.syncWraps(scene);
  const clearBefore = !rope.path().some((n) => n.contact.obj === slat);

  // How far the corner the sweep names stands off the f2093 span - which is the
  // quantity the gate is written in, and the whole premise of the case.
  const corners = ShapeGeometry.getGlobalCorners(slat.getShapes()[0]!);
  const span2093 = new Segment(SPANS.f2093.a.mul(PX), SPANS.f2093.b.mul(PX));
  const deflection = Math.min(
    ...corners.map((c) => span2093.getClosestPointOnLine(c).distanceTo(c)),
  );

  // f2093: the span has swept across the slat's middle. The overlap test alone
  // sees a sliver; the sweep sees the crossing.
  place(SPANS.f2093);
  rope.syncWraps(scene);
  const wrapped = rope.path().filter((n) => n.contact.obj === slat);

  details.push(
    `gate = ${(MIN_WRAP_DEFLECTION * 1000).toFixed(1)}mm, the named corner stands ` +
      `${(deflection * 1000).toFixed(2)}mm off the f2093 span`,
  );
  details.push(
    `f2093 path: ${rope
      .path()
      .map((n) => `(${(n.contact.globalPosition.x * 100).toFixed(1)},${(n.contact.globalPosition.y * 100).toFixed(1)})`)
      .join(" ")}`,
  );

  check("f2092: the slat is clear of the span, so nothing is wrapped yet", clearBefore);
  // The premise, asserted so the case cannot quietly stop being about the gate:
  // the corner the crossing offers is INSIDE the band, which is what the gate
  // refuses and what makes the wrap below the exemption's doing.
  check(
    `the crossing's corner is inside the gate's band (${(deflection * 1000).toFixed(2)}mm of ${(MIN_WRAP_DEFLECTION * 1000).toFixed(1)}mm)`,
    deflection < MIN_WRAP_DEFLECTION,
  );
  check(`f2093: the swept crossing is wrapped anyway (${wrapped.length} node(s) on the slat)`, wrapped.length > 0);
  check(
    "...on the corner the sweep named, the one the span crossed by",
    wrapped.some((n) => n.contact.globalPosition.distanceTo(new Vec2(819.6, -1138.5).mul(PX)) < 0.01),
  );

  return ok(
    "chain-graze-gate — a body the sweep watched cross is wrapped however little it has crossed by",
    passed,
    details,
  );
}

// chain-own-corner - a span reaching an anchor that stands CLEAR of the shape
// it is anchored to bends round the corner the span cuts, not the vertex the
// anchor happens to be nearest.
//
// `session-206f` f54-f206. The manacle bit the rock's upper-left face a few
// centimetres below its top-left vertex, so the hinge pin - the chain's end
// node, one ring radius proud of the bite - stood 4.5 cm off that vertex, and
// the ball hung below with the taut chain cutting 4-8 cm through the rock's
// LEFTMOST corner. The scan excludes a span's own endpoint shape and leaves it
// to the self-intersection resolvers, whose polygon rule walked to the vertex
// adjacent to the contact - right for a contact ON the loop, and for this one
// the vertex beside the pin, which bends the chain the wrong way. The cull
// dropped it at the end of the same regeneration, after the scan had run with
// the shape excluded, so no path could find the rock and the chain clipped it
// for 150 frames while the drape, pushed out of the rock it was told to lie
// through, was drawn stuck along its underside.
//
// A contact standing clear of its shape is reached from outside, and the
// corner such a span bends round is the tangent vertex from its far end - the
// scan's own construction for a span through scenery. Asserted for both ends
// of the chain, since the rule has a start half and an end half and the
// recording only exercises one; the rock, the loop and the pin are the
// recording's own numbers at f58. `session-206f` is the scene end to end, in
// the committed corpus.
function caseChainOwnCorner(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // `levels/ball.json` body 20's first piece, in metres; its leftmost vertex is
  // the corner the chain hangs from, the one after it the vertex beside the pin.
  const ROCK = [
    [28, 3.5],
    [28.05, 3.1],
    [28.2, 2.9],
    [28.5, 2.8],
    [28.8, 3],
    [29, 3.2],
    [28.8, 3.6],
    [28.4, 3.7],
  ].map(([x, y]) => new Vec2(x!, y!));
  const CORNER = ROCK[0]!;
  const BESIDE = ROCK[1]!;
  const LOOP = new Vec2(28.113568103001334, 4.894670668696965);
  const PIN = new Vec2(28.014000000000014, 3.0730000000000013);

  const world = new World();
  const rock = new StaticBody2D();
  world.add(rock);
  const made = polyShapeCentred(ROCK);
  rock.addShape(made.shape, made.offset);
  const rockShape = rock.getShapes()[0]!;
  const loop = new StaticBody2D();
  world.add(loop);
  loop.addShape(ShapeGeometry.createCircle(0.001), Vec2.ZERO);
  loop.globalPosition = LOOP;

  // The premise: the pin stands clear of the rock, the straight chain does not,
  // and the corner it cuts deflects it by more than the grazing gate.
  const chord = new Segment(LOOP, PIN);
  const cut = chord.getClosestPointOnLine(CORNER).distanceTo(CORNER);
  check(
    `the pin stands ${(PIN.distanceTo(BESIDE) * 1000).toFixed(0)}mm clear of the rock, beside a vertex`,
    Intersections.intersectsPoint(rockShape, PIN) === IntersectionStatus.Separate,
  );
  check(
    `the straight chain cuts the rock's corner, ${(cut * 1000).toFixed(1)}mm deep (gate ${(MIN_WRAP_DEFLECTION * 1000).toFixed(0)}mm)`,
    Intersections.intersectsSegment(rockShape, chord) === IntersectionStatus.Overlap && cut > MIN_WRAP_DEFLECTION,
  );

  const hang = (start: RopeContact, end: RopeContact): string => {
    const rope = new Rope(start, end, [], null);
    rope.syncWraps([rock]);
    const wraps = rope.path().filter((n): n is RopeWrap => n instanceof RopeWrap && n.contact.obj === rock);
    const at = (p: Vec2): boolean => wraps.some((w) => w.contact.globalPosition.distanceTo(p) < 1e-6);
    const describe = wraps.map((w) => `(${w.contact.globalPosition.x.toFixed(3)},${w.contact.globalPosition.y.toFixed(3)})`);
    return `${wraps.length} wrap(s) on the rock ${describe.join(" ")}: corner=${at(CORNER)} beside=${at(BESIDE)}`;
  };
  const pin = (): RopeContact => new RopeContact(rock, PIN.sub(rock.globalPosition), 0);
  const ball = (): RopeContact => new RopeContact(loop, Vec2.ZERO);

  // The recording's chain: the ball's loop to the pin, the pin the span's END.
  const down = hang(ball(), pin());
  details.push(`loop -> pin: ${down}`);
  check("loop -> pin bends round the corner the chain cuts, and only there", down.endsWith("corner=true beside=false"));
  // The same chain read the other way, the pin the span's START.
  const up = hang(pin(), ball());
  details.push(`pin -> loop: ${up}`);
  check("pin -> loop bends round the same corner, and only there", up.endsWith("corner=true beside=false"));

  return ok(
    "chain-own-corner - an anchor standing clear of its shape is reached round the corner the span cuts",
    passed,
    details,
  );
}

// chain-face-release - a wrap whose bend has gone to zero is a chain lying ON
// that face, and letting go of it there drops the chain INTO the face.
//
// `session-323f` f218. The ball hung on a chain wrapped over the near corner of
// a rail sleeper - a 20 x 10 cm slat at 45 degrees - and running down the
// sleeper's long face to the next wrap, which is to say the outgoing span and
// the face were the same direction to the last digit. A chain resting flat on a
// face has zero bend at the corner it came over BY CONSTRUCTION, so the release
// test, a bare sign on that bend with no tolerance at all, fired on float noise:
// it let go at a bend of +0.0058 degrees and left the span lying in the plane of
// the face, 0.06 mm from four corners it was neither inside nor outside of.
// One frame later the sweep found the slat had crossed, re-wrapped it from the
// FAR side with the opposite hand, and by f232 the chain had the sleeper lassoed
// on three corners - which pinned the ball against it for 25 frames at zero
// velocity while the wind-up wound 4 cm of chain and 77 mm of push into it, then
// tore free at f248 with a 4.6 m/s solve gain and dropped both wraps at once at
// f254 (`chain-tunnel`, 84 mm beyond the span).
//
// Creating a wrap asks the corner for `MIN_WRAP_DEFLECTION` of deflection, so
// releasing one at zero is not the same threshold with the other sign, it is
// half a pixel of band in which the chain sits against a face with nothing
// holding it on either side. The release now waits for the node to be that far
// the WRONG way, measured as the create gate measures it - the node's distance
// from the chord its two neighbours draw.
//
// The rule is asserted directly rather than through a level, for the reason
// `cli corners` and `cli tangents` are: it is geometry, and a wrong answer only
// surfaces as a chain inside a wall several hundred frames later. The three
// frames are the recording's own, in its own numbers. `session-323f` is the
// scene end to end, in the committed corpus.
function caseChainFaceRelease(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // The three culls that matter, in the recording's own numbers: the node the
  // cull was asked about, and the two path nodes either side of it AS THE CULL
  // SAW THEM - mid-regeneration, which is a hair from where the frame leaves
  // them. Read off `session-323f` by logging `shouldDetachNode`'s arguments.
  // The third is the fixed tree's own f219, whose far node is the extra wrap
  // that holding the sleeper's corner one more frame produced.
  const NODE = new Vec2(819.6066, -1138.4645);
  const TRIPLES: { name: string; prev: Vec2; next: Vec2 }[] = [
    { name: "f217", prev: new Vec2(827.6078, -1129.3971), next: new Vec2(707.2505, -1250.7764) },
    { name: "f218", prev: new Vec2(828.4252, -1129.6511), next: new Vec2(707.2505, -1250.7764) },
    { name: "f219", prev: new Vec2(828.9236, -1130.5365), next: new Vec2(721.3927, -1236.6342) },
  ];

  const holder = new StaticBody2D();
  holder.addShape(ShapeGeometry.createRectangle(0.2, 0.1), Vec2.ZERO);
  const prevBody = new StaticBody2D();
  prevBody.addShape(ShapeGeometry.createCircle(0.08), Vec2.ZERO);
  const nextBody = new StaticBody2D();
  nextBody.addShape(ShapeGeometry.createRectangle(0.2, 0.2), Vec2.ZERO);
  holder.globalPosition = NODE.mul(PX);

  // `cullDetachedNodes` is the whole of the release path, so the rule is asked
  // of it rather than of the private predicate underneath.
  const survives = (t: { prev: Vec2; next: Vec2 }): boolean => {
    prevBody.globalPosition = t.prev.mul(PX);
    nextBody.globalPosition = t.next.mul(PX);
    const kept = cullDetachedNodes(
      new RopeAttachment(new RopeContact(prevBody, Vec2.ZERO)),
      new RopeAttachment(new RopeContact(nextBody, Vec2.ZERO)),
      [new RopeWrap(new RopeContact(holder, Vec2.ZERO), WrapDirection.CounterClockwise)],
    );
    return kept.length === 1;
  };
  // The bend at the node, and how far the node stands from the chord its two
  // neighbours draw - which is the quantity BOTH halves of the band are
  // measured in, and the whole point of the fix.
  const bend = (t: { prev: Vec2; next: Vec2 }): number =>
    Mathf.radToDeg(
      new Segment(t.prev.mul(PX), NODE.mul(PX))
        .direction()
        .angleTo(new Segment(NODE.mul(PX), t.next.mul(PX)).direction()),
    ) * WrapDirection.CounterClockwise;
  const offset = (t: { prev: Vec2; next: Vec2 }): number => {
    const chord = new Segment(t.prev.mul(PX), t.next.mul(PX));
    return chord.getClosestPointOnLine(NODE.mul(PX)).distanceTo(NODE.mul(PX));
  };

  details.push(`band = ${(MIN_WRAP_DEFLECTION * 1000).toFixed(1)}mm`);
  for (const t of TRIPLES) {
    details.push(
      `  ${t.name}: bend x dir = ${bend(t).toFixed(5)}deg, node ${(offset(t) * 1000).toFixed(3)}mm off the chord`,
    );
  }

  // The premise, asserted so the case cannot quietly stop being about the frame
  // it is written for: f218 is the flat-on-the-face cull, its bend a thousandth
  // of a degree the wrong way with the node eleven MICRONS off the chord.
  const [f217, f218, f219] = TRIPLES as [typeof TRIPLES[0], typeof TRIPLES[0], typeof TRIPLES[0]];
  check(`f217: the chain is still bent the way it is wrapped (${bend(f217).toFixed(3)}deg)`, bend(f217) > 0);
  check(
    `f218: the bend has reversed by a thousandth of a degree (${bend(f218).toFixed(5)}) with the node inside the band (${(offset(f218) * 1000).toFixed(3)}mm)`,
    bend(f218) < 0 && offset(f218) < MIN_WRAP_DEFLECTION,
  );
  check(
    `f219: by the next cull the node is clear of the band (${(offset(f219) * 1000).toFixed(2)}mm)`,
    bend(f219) < 0 && offset(f219) > MIN_WRAP_DEFLECTION,
  );

  // The rule itself. The middle one is the fix: on the bare sign of the bend it
  // reads "release", and releasing there is what put the chain through the slat.
  check("f217: a wrap bent the way it is wrapped is kept", survives(f217));
  check("f218: a wrap whose bend has only just reversed is HELD", survives(f218));
  check("f219: ...and let go once the node is a band the wrong way", !survives(f219));

  return ok(
    "chain-face-release — a chain lying flat on a face keeps its corner until the corner is a band the wrong way",
    passed,
    details,
  );
}

// chain-shared-corner - a corner two statics share is the span's own end, not
// a body passing through it.
//
// `session-1052f` f932. A 20 cm block sits at the end of a beam, authored so
// the two share their right face and both corners on it - and authored a few
// ulps off round numbers (x = 1069.9999999999998), so the block's corner and
// the beam's coincident one are 1.8e-15 m apart. The ball hung from the
// block's underside on a chain over that corner, wound itself up beside the
// block, and spun; the span from the loop to the corner turned through
// horizontal as the loop came round. That turn changed which side of the
// span's line the beam's corner stood on - by 7e-18 m² - and the sweep read
// it as the beam passing through the span at u = 1: a wrap on the beam,
// counter-clockwise, at its tangent vertex 20 cm away on the far side. The
// path was 28 cm over length through a corner the chain never went near, and
// the solve hauled the ball 19 cm into the block to fit, the push-out threw it
// 10 cm back, and the frame closed at 7.4 m/s - a 52 kg ball flung into a
// corner by a chain that had not moved. Every invariant read HEALTHY: the kick
// was a reversal, which the speed-gain bar under-reads, and the solve was
// entitled to what the phantom path opened.
//
// The rule: a point that stood within a nanometre of the old span's line was
// on it, not on a side of it (`NO_SIDE` in `lib/spanSweep.ts`). The first
// half is the recording's geometry exactly - the block, the beam and the
// f931 -> f932 spans - asked directly: the beam's corner is coincident with
// the span's end to noise and not to zero (the premise), and it is not a
// crossing. The control is the catch that had put the chain over the corner
// twenty frames earlier, the block's own corner arriving from clear with 6 mm²
// of commitment: still reported, counter-clockwise, at the corner, so a rule
// that silenced the sweep fails here. The second half is the scene end to
// end: the ball seeded with the recording's state at the shot and steered by
// the recording's own cursor path for the 84 frames that follow. The ball
// never moves more than 10 cm in a frame (18.3 cm without the rule) and the
// path never lengthens by more than 5 cm in one (11.3 cm without it) - while
// the chain does bend over the shared corner, which is what makes the run the
// scenario rather than a miss. The run once also asked that the beam never be
// on the path at all; it may be, honestly, once the steering takes the ball in
// under the beam's lower corner (the chain wraps it, as it should, on the
// island's trajectory since pin friction), so what the phantom costs - the
// jump and the lengthening - is what is held.
function caseChainSharedCorner(): ContactResult {
  const details: string[] = [];
  let passed = true;
  const check = (claim: string, got: boolean): void => {
    if (!got) passed = false;
    details.push(`${got ? "ok  " : "BAD "} ${claim}`);
  };

  // The recording's block and beam, authored coordinates and all: the noise
  // is in the coordinates and the case is about the noise.
  const scene = (): RawLevelData =>
    ({
      player: { x: 1077.69019180483, y: -1193.1562377289252, radius: 8 },
      bodies: [
        {
          kind: "static",
          x: 1069.9999999999998,
          y: -1245.0000000000007,
          rot: 0,
          friction: 1,
          objects: [{ type: "collision", shape: { kind: "rect", w: 20, h: 20 } }],
        },
        {
          kind: "static",
          x: 899.9999999999998,
          y: -1245.0000000000007,
          rot: 0,
          friction: 1,
          objects: [{ type: "collision", shape: { kind: "rect", w: 360, h: 20 } }],
        },
      ],
    }) as RawLevelData;

  const world = new World();
  const built = buildLevelBodies(world, scaleLevelData(scene(), PX), () => {}).bodies;
  const block = built[0]!.body!.primaryShape();
  const beam = built[1]!.body!.primaryShape();
  const sharedCorner = new Vec2(10.8, -12.35);
  const beamCorner = ShapeGeometry.getGlobalCorners(beam).reduce((best, c) =>
    c.distanceTo(sharedCorner) < best.distanceTo(sharedCorner) ? c : best,
  );
  // The span from the loop to the wrap on the block's corner, at f931's
  // regeneration and at f932's: the loop came round from 4 mm above the
  // corner's line to 39 mm below it. The end is the wrap node's position -
  // the corner as its contact stores it, a local offset added back to the
  // body's origin - which is where the ulps come from.
  const turn = {
    s0: new Vec2(11.007991829294758, -12.354188097066233),
    e0: new Vec2(10.799999999999997, -12.350000000000007),
    s1: new Vec2(11.031249691600634, -12.310837928470068),
    e1: new Vec2(10.799999999999997, -12.350000000000007),
  };
  const gap = beamCorner.distanceTo(turn.e0);
  check(`the beam's corner is the span's end to noise and not to zero (${gap.toExponential(1)} m apart)`, gap > 0 && gap < 1e-12);
  const phantom = shapeCrossesSpan(beam, null, turn, () => true);
  check(
    `the loop turning past it is not the beam passing through the span (got ${phantom ? `${WrapDirection[phantom.side]} at u=${phantom.u.toFixed(3)}` : "none"})`,
    phantom === null,
  );
  // f910: the ball falling past the corner from beside the block, the span
  // from the loop to the anchor swinging onto the block's corner from clear.
  const catchSpan = {
    s0: new Vec2(10.854505797266286, -11.950472641209387),
    e0: new Vec2(10.799999999999999, -12.462319052468963),
    s1: new Vec2(10.799126197041252, -11.948014803340689),
    e1: new Vec2(10.799999999999999, -12.462319052468963),
  };
  const caught = shapeCrossesSpan(block, null, catchSpan, () => true);
  check(
    `the catch that put the chain over the corner is still one, counter-clockwise, at the corner (got ${caught ? `${WrapDirection[caught.side]} at ${caught.point}, u=${caught.u.toFixed(2)}` : "none"})`,
    caught !== null &&
      caught.side === WrapDirection.CounterClockwise &&
      caught.point.distanceTo(sharedCorner) < 1e-6 &&
      caught.u > 0.5 &&
      caught.u < 0.95,
  );

  // End to end. The recording's ball a frame before the shot - its position
  // is the spawn, the rest is set - and its cursor from the shot on: the loop
  // snaps to the aim and the hook lands on the block's underside 7 cm from the
  // corner, the ball swings under the block, the cursor circles it and the
  // wind-up carries it round beside the block with the chain over the corner.
  const cursor = [
    10.644, -12.944, 10.637, -12.936, 10.631, -12.928, 10.623, -12.917, 10.618, -12.910, 10.612, -12.900,
    10.607, -12.893, 10.604, -12.887, 10.598, -12.878, 10.595, -12.872, 10.590, -12.863, 10.588, -12.857,
    10.585, -12.851, 10.581, -12.842, 10.578, -12.836, 10.575, -12.827, 10.573, -12.822, 10.571, -12.816,
    10.567, -12.807, 10.565, -12.801, 10.556, -12.786, 10.541, -12.777, 10.520, -12.768, 10.465, -12.750,
    10.411, -12.735, 10.304, -12.704, 10.208, -12.666, 10.086, -12.628, 9.897, -12.532, 9.792, -12.456,
    9.633, -12.318, 9.557, -12.232, 9.497, -12.140, 9.459, -12.010, 9.448, -11.921, 9.457, -11.792,
    9.489, -11.704, 9.524, -11.616, 9.604, -11.482, 9.689, -11.375, 9.897, -11.176, 10.079, -11.044,
    10.262, -10.938, 10.538, -10.812, 10.708, -10.752, 10.926, -10.688, 11.021, -10.661, 11.059, -10.650,
    11.066, -10.649, 11.065, -10.648, 11.065, -10.647, 11.065, -10.647, 11.065, -10.646, 11.061, -10.658,
    11.045, -10.681, 11.015, -10.716, 10.973, -10.752, 10.924, -10.797, 10.836, -10.875, 10.754, -10.937,
    10.620, -11.048, 10.538, -11.129, 10.447, -11.233, 10.307, -11.449, 10.235, -11.638, 10.163, -11.997,
    10.156, -12.232, 10.202, -12.460, 10.368, -12.741, 10.558, -12.904, 10.897, -13.106, 11.145, -13.210,
    11.393, -13.269, 11.713, -13.282, 11.860, -13.243, 11.981, -13.142, 12.030, -13.027, 12.056, -12.880,
    12.082, -12.593, 12.082, -12.391, 12.069, -12.097, 12.049, -11.934, 12.023, -11.777, 11.974, -11.581,
  ];
  const level = new BallLevel(scene());
  const ball = level.ball;
  ball.linearVelocity = new Vec2(-1.907345339545607, 1.4927585059797137);
  ball.globalRotation = -12.810341354933586;
  ball.angularVelocity = 1.7910888729818364;
  let prev = emptyFrameInput();
  let lastPos: Vec2 | null = null;
  let lastLen: number | null = null;
  let overCornerAt: number | null = null;
  let jump = 0;
  let jumpAt: number | null = null;
  let lengthened = 0;
  let lengthenedAt: number | null = null;
  let retied = false;
  for (let f = 1; f * 2 <= cursor.length; f++) {
    const input: FrameInput = {
      ...emptyFrameInput(),
      fire: button(true, prev.fire),
      mouseWorldPosition: new Vec2(cursor[f * 2 - 2]!, cursor[f * 2 - 1]!),
    };
    prev = input;
    level.physicsProcess(input, DT);
    // The recording's anchor was the BITE POINT, on the block's underside. The
    // manacle now stands proud of the face it bites with its hinge out, so a
    // bitten chain ends a ring radius below that underside and, swung from
    // beside the block, clears the corner by that much on every frame of this
    // recording - the corner it went over at f54 with the anchor on the face.
    // What this scene asserts is the span sweep's rule, which cares nothing
    // for how the anchor got where it is (a scene chain's anchor lies on a
    // face exactly so), so the chain is re-tied to the bite point on the frame
    // it bites, and the cuff the bite mounted comes off the block.
    if (!retied && ball.chain && !(ball.chain.end.contact.obj instanceof BallHook)) {
      retied = true;
      const chain = ball.chain;
      const block = chain.end.contact.obj;
      const bite = chain.end.contact.globalPosition.sub(ball.manacleFacing(1)!.mul(MANACLE_HINGE));
      const cuff = block.getShapes()[1];
      if (cuff) block.removeShape(cuff);
      chain.end = new RopeAttachment(RopeContact.at(block, bite));
      chain.syncWraps(ball.sceneBodies);
      chain.maxRopeLength = Math.max(chain.maxRopeLength, chain.getCurrentLength());
    }
    const p = ball.globalPosition;
    if (lastPos) {
      const d = p.distanceTo(lastPos);
      if (d > jump) {
        jump = d;
        jumpAt = f;
      }
    }
    lastPos = p;
    const chain = ball.chain;
    if (!chain) {
      lastLen = null;
      continue;
    }
    const path = chain.path();
    if (overCornerAt === null && path.some((n) => n instanceof RopeWrap && n.contact.globalPosition.distanceTo(sharedCorner) < 1e-6)) {
      overCornerAt = f;
    }
    const len = chain.getCurrentLength();
    if (lastLen !== null && len - lastLen > lengthened) {
      lengthened = len - lastLen;
      lengthenedAt = f;
    }
    lastLen = len;
  }
  check(`the chain bends over the shared corner (from f${overCornerAt})`, overCornerAt !== null && overCornerAt < 70);
  check(`the ball never moves more than 10 cm in a frame (max ${(jump * 100).toFixed(1)} cm @f${jumpAt})`, jump < 0.1);
  check(
    `the path never lengthens by more than 5 cm in a frame (max ${(lengthened * 100).toFixed(1)} cm @f${lengthenedAt})`,
    lengthened < 0.05,
  );
  return ok("chain-shared-corner — a corner two statics share is the span's own end, not a body passing through it", passed, details);
}

export function runContactCases(): ContactResult[] {
  const sims: Sim[] = [];
  // Audit every scene below, not a scene of its own (see `impulse-pairing`).
  ContactAudit.enabled = true;
  ContactAudit.reset();
  const results = [
    caseSettle(sims),
    caseStack(sims),
    caseRampHold(sims),
    caseRampBreak(sims),
    caseRigidRampHold(sims),
    caseSteeredRampHold(sims),
    caseSteeredHungHold(sims),
    caseTopple(sims),
    casePivot(sims),
    casePivotBody(sims),
    casePivotChain(sims),
    caseImpactTransfer(sims),
    caseMomentum(sims),
    caseSpinDrive(sims),
    caseRollDrive(sims),
    caseLoopCap(sims),
    caseLoopCapStruck(sims),
    caseLoopRide(sims),
    caseLoopWall(sims),
    caseGripReseed(sims),
    caseGripRollPhase(sims),
  ];
  ContactAudit.enabled = false;
  results.push(caseMaterials());
  results.push(caseImpermeableShape());
  results.push(caseHookSparks());
  results.push(caseBallSparks());
  results.push(casePointBlankTurn());
  results.push(caseWoundTight());
  results.push(caseConvergedAimHang());
  results.push(caseWhirlLap());
  results.push(caseIslandCornerGraze());
  results.push(caseIslandThinPlank());
  results.push(caseSeamReflexCorner());
  results.push(caseSeamFallbackCrosses());
  results.push(caseSeamFallbackThrough());
  results.push(caseSeamCircle());
  results.push(caseHookSeam());
  results.push(caseCollisionMask());
  results.push(casePassableBody());
  results.push(caseAreaReach());
  results.push(caseWaterCurrent());
  results.push(caseTrampoline());
  results.push(caseChainOrder());
  results.push(caseChainHungJam(sims));
  results.push(caseChainWrapPoint());
  results.push(caseChainPostCatch());
  results.push(caseChainSweep());
  results.push(caseChainSweepSlideOff());
  results.push(caseChainSweepStartGate());
  results.push(caseChainSweepBehindStart());
  results.push(caseChainGrazeGate());
  results.push(caseChainOwnCorner());
  results.push(caseChainFaceRelease());
  results.push(caseChainSharedCorner());
  results.push(caseChainWedgedEnd());
  results.push(caseHungAnchor());
  results.push(casePlankAnchor());
  results.push(casePlankHaul());
  results.push(caseHookBlockedAttaches());
  results.push(caseChainOut());
  results.push(caseHookSnapBand());
  results.push(caseChainAttachKeepsLength());
  results.push(caseDanglingLandingGrip());
  results.push(caseSpawnHang());
  results.push(caseHookRest());
  results.push(caseChainOutVsSolver());
  results.push(caseDeploySpent());
  results.push(caseImpulsePairing());
  results.push(casePenetration(sims));
  return results;
}
