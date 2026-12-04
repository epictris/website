// BallHook - the ball & chain controller's chain-end projectile. It is a
// RigidBody2D, but it flies in a straight line: gravity is switched off for
// the deploy (`gravityScale = 0`) and switched back on the moment the throw
// ends, so the shot goes exactly where it was aimed and only then starts to
// fall. Anything that stops the flight counts: the hook contacting a surface
// (attach, or a bounce off a hook-proof or launch surface), the chain snagging scene geometry,
// or the chain running out of length - the last two are BallPlayer's calls,
// which is why `endFlight` is public.
//
// It attaches to the first surface it contacts - during flight or later while
// dangling at full chain length - via a swept ray for fast motion plus an
// overlap probe for slow/resting contact. "Surface" includes `passable` scenery,
// which nothing else in the sim collides with.

import {
  LAYER_HOOK,
  RigidBody2D,
  StaticBody2D,
  type CollisionObject2D,
  type CollisionShape2D,
  type PhysicsBody2D,
} from "../engine/body";
import { PX } from "../engine/units";
import { nearestSurfacePoint, polyShape, shapeWorldVertices, type ShapeTransform } from "../engine/shapes";
import { CHAIN_GRAB_RADIUS, type RingableChain } from "../lib/chainRing";
import { bodySweepConvex, sweepConvex } from "../engine/collision";
import { shapeContacts } from "../engine/manifold";
import { CONTACT_SLOP, contactBounce } from "../engine/world";
import { Mathf } from "../engine/mathf";
import { Density, ShapeGeometry } from "../lib/shapeGeometry";
import { Vec2 } from "../engine/vec2";
import {
  MANACLE_BAND,
  MANACLE_HINGE_LOCAL,
  MANACLE_RADIUS,
  MANACLE_REACH,
  MANACLE_WIDTH,
  manacleShape,
} from "../lib/manacle";

// What the swept cuff met along a path: how far along it (`t`, in units of the
// swept motion), the piece struck, the contact normal there and the point the
// two touched at.
type SweepHit = {
  t: number;
  normal: Vec2;
  point: Vec2;
  collider: PhysicsBody2D;
  shape: CollisionShape2D;
};

// Does the hook glance off this piece rather than bite it? A hook-proof piece,
// or any piece of a LAUNCH surface: nothing may rest on a trampoline (see
// `contactBounce`), and a cuff biting one would be the chain resting on it -
// so the hook is thrown away from it like everything else that touches it,
// and every attach path declines it as it declines a hook-proof face.
export function hookDeflects(piece: CollisionShape2D): boolean {
  return piece.impermeable || piece.owner.launchSpeed > 0;
}

export class BallHook extends RigidBody2D {
  // Never scenery: a hook in flight is the fastest thing in the level, a
  // dangling tip is held by the chain, and both are removed rather than left.
  override get canSleep(): boolean {
    return false;
  }

  // Speed below which a contact is too slow to bother rescaling — the direction
  // of a near-zero velocity is numerical noise, so the glancing factor below
  // would be meaningless.
  private static readonly BOUNCE_MIN_SPEED = 1e-6;
  // Below this the probe leaves a hook-proof contact to the contact solver
  // instead of deflecting it — the resting-tip case; see probeContact. Above
  // the fastest resting hover (gravity's own 0.16 m/s step) and well under
  // the slowest recorded drag the spark stream depends on.
  private static readonly PROBE_DEFLECT_MIN_SPEED = 0.5;
  // The probe's touch tolerance: how far off a surface a resting tip may be
  // and still count as on it. Deliberately NOT the solver's `CONTACT_SLOP`;
  // see `probeContact`.
  private static readonly PROBE_MARGIN = 0.5 * PX;

  private attachmentCallbacks: Array<
    (body: PhysicsBody2D, point: Vec2, piece: CollisionShape2D | null) => void
  > = [];
  private chainOutCallbacks: Array<() => void> = [];
  // Fired when the cuff threads onto an authored chain (`ChainData.ring`): the
  // chain, and where the cuff's centre stood when it struck.
  private threadCallbacks: Array<(chain: RingableChain, cuff: Vec2) => void> = [];
  // The chains the cuff may thread onto, set by the owner's level: a chain is
  // no body, so the attach sweep asks for them by name (`sweepChains`).
  ringables: (() => readonly RingableChain[]) | null = null;
  private bounceCallbacks: Array<
    (point: Vec2, normal: Vec2, vel: Vec2, fromFlight: boolean, piece: CollisionShape2D) => void
  > = [];
  // While the chain is still paying out, its owner budgets the flight: the
  // wrapped path's last fixed point and how much straight span is left between
  // it and the HINGE before the path reaches the chain's absolute length
  // (`allowance`). Null once nothing constrains the flight any more (chain
  // gone, or the hook already converted to the dangling tip). See the chain-out
  // cap in `physicsStep`.
  deployLimit: (() => { prev: Vec2; allowance: number } | null) | null = null;
  // Which way the cuff should face - from its centre back along the chain it
  // hangs from - or null when there is nothing to face (no chain, or a chain
  // too short to have a direction). Set by the owner; read every step of the
  // throw by `alignToChain`, which is the only thing that turns it then.
  facing: (() => Vec2 | null) | null = null;
  // The ball this cuff is chained to, set by the owner: never bitten (`bites`).
  holder: CollisionObject2D | null = null;
  private armed = true;
  // Pieces this hook does not bite, however armed it is: the viscous faces it
  // has already crept out of (`shed`). A cuff that drops out of mud is left
  // touching the face it left, within the probe's margin, and would re-bite
  // it on the next frame and sink to the hinge again - a three-second hang,
  // repeated for as long as the tip lay against the face. Left to the contact
  // solver instead, the face is a wall the tip rests on and slides down. The
  // rest of the world is bitten as it always was.
  private readonly shed = new Set<CollisionShape2D>();
  // Still in the straight-line throw, as opposed to the dangling chain tip a
  // hook becomes once the deploy ends. Only the throw gets the blocking-contact
  // backstop below; see `attachToBlockingContact`.
  private flying = true;
  // How far this frame's swept bounce SEATED the hook along its path, zero on
  // a frame with none: the sweep's seat at the touch, not the probe's, which
  // stands the hook a margin clear along the surface's normal as a push-out
  // does. Diagnostic only - written here, read by `TipTeleportMonitor`
  // and by nothing else, so it cannot reach the sim. A seat is a position
  // write with no velocity behind it, and by the end of the frame integrate
  // and the contact solver have moved the body again, so a frame's motion
  // alone cannot say whether the hook was flown or put there.
  seatShift = 0;

  constructor() {
    super();
    this.name = "BallHook";
    // The ball's, and an island's only through the ball's chain row (see
    // `RigidBody2D.joinsIslandOnContact`).
    this.joinsIslandOnContact = false;
    // The manacle itself: the ring seen edge-on, a bar as long as the ring is
    // wide and as thick as its lock housing (`lib/manacle`), so the shape the
    // sim rests, bounces and anchors is the shape that is drawn. It used to
    // collide as a 3 cm circle under a 13 cm drawn cuff, and every millimetre
    // of difference had to be papered over in the renderers - the cuff sank
    // into whatever the tip was lying on, and the clearance had to be worked
    // out from the resting surface's normal to hide it.
    //
    // +x is the hinge end, where the chain is shackled; -x the mouth, which
    // leads the throw and bites.
    // The chain end is its own collision category, so a piece of scenery can
    // leave `LAYER_HOOK` out of its mask and be geometry the cuff neither
    // strikes nor bites while it still stops everything else.
    this.collisionLayer = LAYER_HOOK;
    this.setShape(manacleShape());
    // Solid, but not rope geometry - the same opt-out the ball's mounting loop
    // takes. The chain ENDS on this cuff, so a span reaching it is inside it by
    // construction, and the wrap machinery reads that as the chain having caught
    // on the scene: every throw ended on the frame it was fired. It cost nothing
    // while the chain end was a circle a chain-width wide.
    this.primaryShape().wrappable = false;
    // Through the throw the cuff's rotation is DRIVEN, not integrated: every
    // step turns it to face back along the chain (`alignToChain`), so the
    // hinge the flight is budgeted to cannot come apart from the bar the sweep
    // flies. Told to the contact solver and the rope solver in the vocabulary
    // they already have for the steered ball - infinite rotational inertia, no
    // torque arm - so neither spends an impulse on a spin the next step
    // overwrites. `endFlight` hands it to the physics.
    this.kinematicRotation = true;
    // Steel, like the chain it ends, and weighed as the ring it is: a band
    // `MANACLE_BAND` thick and `MANACLE_WIDTH` wide round a circle of radius
    // `MANACLE_RADIUS`, 2π·r·band·width of metal - 10.7 cm across, 4.4 cm
    // high, 1.66 kg, a thirty-first of the cast-iron ball throwing it. Not the
    // bar it collides as: the ring is mostly air. It was 0.26 kg until
    // 2026-10-19, a solid 2 cm steel ball standing in for a "4 cm head".
    //
    // Its mass is the hook's own business - how it flies, swings and lands -
    // and never the ball's: a dangling tip reaches the ball through nothing
    // (`BallChainRow.dangling`).
    this.mass = Density.STEEL * 2 * Mathf.Pi * MANACLE_RADIUS * MANACLE_BAND * MANACLE_WIDTH;
    // The bar's own second moment, which the solvers turn the cuff with once
    // the throw is over: the chain's pull at the hinge, a corner's contact,
    // gravity at the centre.
    this.inertia = ShapeGeometry.computeMomentOfInertia(this.primaryShape(), this.mass);
    // Impermeable (hook-proof) surfaces are bounced off rather than anchored to.
    // Very low restitution: the hook barely rebounds — mostly deflects and drops.
    this.restitution = 0.0375;
    // Steel on steel, so a hook that lands on a hook-proof surface and stays
    // there behaves like a lump of steel rather than a puck on ice: without
    // these the only thing resisting a resting tip's slide was `contactDamp`'s
    // exponential coast, which never grips, so the tip crept indefinitely
    // across the shallowest of slopes. Real coefficients, not the ball's
    // drive-mechanic 3.8: kinetic 0.55 decelerates a slide on anything up to
    // atan(0.55) ≈ 29°, and static 0.6 puts the breakaway at atan(0.6) ≈ 31° —
    // the tip rests on a moderate incline and still slides off a steep one.
    this.contactFriction = 0.55;
    this.staticFriction = 0.6;
    // The deploy is a straight line: no gravity until the throw ends (see the
    // file header). `endFlight` restores it.
    this.gravityScale = 0;
    // A 2 cm bar at up to 12 m/s crosses ten of its own thicknesses in a step:
    // the discrete integrate step is how it ended up inside a compound floor,
    // riding the seam between two convex pieces (session-1085f). The swept
    // attach check above integrate is a gameplay decision, not a collision
    // guarantee - it ends when the throw does, and a bounced or dangling hook
    // still moves through World.integrate.
    this.continuous = true;
  }

  // The hinge pin - where the chain is shackled and where its end node sits -
  // as an offset from the cuff's centre in the world, and as a point.
  hingeOffset(): Vec2 {
    return MANACLE_HINGE_LOCAL.rotated(this.globalRotation);
  }

  get hinge(): Vec2 {
    return this.globalPosition.add(this.hingeOffset());
  }

  // The bar the cuff collides as, in the world, with its centre at `at` and its
  // present rotation.
  private loopAt(at: Vec2): readonly Vec2[] {
    const bs = this.primaryShape();
    return shapeWorldVertices({ globalPosition: at, globalRotation: bs.globalRotation, shape: bs.shape });
  }

  // Turn the THROWN cuff to face back along the chain (see `facing`), about
  // its own centre. Every step of the throw, before anything measures or
  // sweeps it: the hinge the chain is budgeted to and the bar the sweep flies
  // both follow from the rotation, so it has to be settled first. The angular
  // velocity is held at zero so integration adds nothing to what was set here.
  //
  // Once the throw is over the cuff turns itself (`endFlight`): the chain
  // pulls on its hinge, whatever it lies on pushes on its corners and gravity
  // acts at its centre, and the island solves all three with the bar's real
  // inertia. Driven instead, it was given one of two poses - face the chain,
  // or lie flat on whatever a 5 mm probe found under it - and the poses a cuff
  // really takes are between them. Hoisted by its hinge off a floor, it was
  // lifted whole (a driven rotation cannot tip), the probe lost the floor, it
  // was snapped 80 degrees to face the chain - the hinge, which is the chain's
  // end, flicked 6-7 cm and the chain went that slack - and it landed and was
  // laid flat again, every five or six frames while the ball wound it in over
  // a ledge (`session-307f` f247-272, `session-256f` f191-201); lying flat it
  // was turned about its centre and rocked 14 degrees a frame (`session-339f`,
  // `tip-rock`); and every fix for one pose found the edge of the other.
  private alignToChain(): void {
    if (!this.flying) return;
    const chain = this.facing?.() ?? null;
    if (chain !== null && (chain.x !== 0 || chain.y !== 0)) this.globalRotation = chain.angle();
    this.angularVelocity = 0;
  }

  // A weight on the end of the chain and nothing more: it no longer anchors to
  // what it touches. What a ring that has run off the open end of a rail comes
  // back as (see `BallPlayer.dropFromRail`), until it is thrown again.
  disarm(): void {
    this.armed = false;
  }

  // Never bite `pieces` again: what a cuff that has crept out of a viscous
  // face comes back with (see `BallPlayer.dropFromMud`), still armed for
  // everything else. Every attach path - the sweep, the blocking contact and
  // the resting probe - leaves these to the contact solver, exactly as it
  // leaves a hook-proof piece, minus the bounce.
  shedPieces(pieces: Iterable<CollisionShape2D>): void {
    for (const piece of pieces) this.shed.add(piece);
  }

  // Is this piece in the hook's way at all? A piece whose mask leaves
  // `LAYER_HOOK` out is geometry the cuff is not there to meet - a stool's
  // legs, set back in z to either side of the gameplay plane - so it is neither
  // bitten nor bounced off, which is the one distinction `bites` alone cannot
  // draw: a hook-proof face still deflects.
  private reaches(piece: CollisionShape2D): boolean {
    return (piece.mask & LAYER_HOOK) !== 0;
  }

  // Attachable to this hook: in its way, not a piece it glances off (hook-proof
  // or a launch surface, `hookDeflects`), not a face it has shed, and not the
  // ball it is chained to. The last was a collision exception's side effect
  // while the two never met; dangling they collide (`BallPlayer.dangle`), and
  // the cuff bit its own ball's mounting loop on the first frame it touched
  // it, anchoring the chain 8 cm long to the ball it leaves
  // (`ball-roll-wall-dangling` f66).
  private bites(piece: CollisionShape2D): boolean {
    return (
      this.reaches(piece) && !hookDeflects(piece) && !this.shed.has(piece) && piece.owner !== this.holder
    );
  }

  // The throw is over - the hook falls from here on, and turns as the bar it
  // is (see `alignToChain`). Idempotent, and safe to call for any of the
  // endings: attach, bounce, snag, out of length.
  endFlight(): void {
    this.gravityScale = 1;
    this.flying = false;
    this.kinematicRotation = false;
  }

  // `piece` is the shape the hook actually reached - every attach path here
  // knows it (the sweep's hit, the blocking contact's constraint, the probe's
  // nearest piece) - so the owner decides by that piece rather than by
  // re-deriving one from the point: at the joint between a rail and the lid
  // it meets, the nearest surface to the bite can be either, and which the
  // hook is on is the difference between clamping around a bar and biting a
  // face. Null only where a path had no piece to name.
  registerAttachmentCallback(
    onAttach: (body: PhysicsBody2D, point: Vec2, piece: CollisionShape2D | null) => void,
  ): void {
    this.attachmentCallbacks.push(onAttach);
  }

  registerThreadCallback(onThread: (chain: RingableChain, cuff: Vec2) => void): void {
    this.threadCallbacks.push(onThread);
  }

  // Fired when the flight ends by running out of chain: the hook has been
  // seated at the exact point the wrapped path reaches its length, and the
  // owner converts it into the dangling tip (BallPlayer.deployTip).
  registerChainOutCallback(onChainOut: () => void): void {
    this.chainOutCallbacks.push(onChainOut);
  }

  // Fired on every deflection off a hook-proof surface, with the contact point,
  // the surface normal and the PRE-reflection velocity. Purely an observation:
  // `bounce` computes all three for itself and the callback reads them, so
  // nothing here can steer the sim (see `level/sparkEvents.ts`).
  //
  // `bounce()` is the single funnel for every impermeable contact the hook has
  // - the flight sweep's hook-proof branch and `probeContact`'s deflection both
  // end there - so one callback covers all of them, including the repeated
  // small probe bounces a dangling tip makes while pressed against a wall. Those
  // are the caller's problem to threshold on, not this one's to filter.
  //
  // `fromFlight` says the hook was in FREE FLIGHT when it struck: this touch is
  // the throw ending rather than a deflection off a surface it was already
  // riding. It is not a threshold and says nothing about how hard the hit was -
  // it is there so a caller holding several reports of one touch knows which of
  // them is the ARRIVAL, and therefore which velocity is the one the hook came
  // in at (see `BallLevel.reportSpark`).
  //
  // `piece` is the hook-proof shape struck, for the sound of the strike
  // (`audio/surfaces.ts`): stone and steel ring differently, and that is a
  // question about the surface rather than about the hit.
  registerBounceCallback(
    onBounce: (point: Vec2, normal: Vec2, vel: Vec2, fromFlight: boolean, piece: CollisionShape2D) => void,
  ): void {
    this.bounceCallbacks.push(onBounce);
  }

  private attach(body: PhysicsBody2D, point: Vec2, piece: CollisionShape2D | null): void {
    this.armed = false;
    this.endFlight();
    for (const cb of this.attachmentCallbacks) cb(body, point, piece);
    this.world?.remove(this);
  }

  // Attach check, run before World.integrate moves the body: a swept *circle*
  // (radius-aware) along the upcoming motion, then an overlap probe for slow or
  // resting contact. Sweeping the circle rather than a centre-ray means a hook
  // whose rim clips a surface — a graze the bare centre would pass beside —
  // still registers as first contact, so it anchors to a static (or bounces off
  // impermeable) instead of slipping into World.integrate's discrete collision,
  // which merely deflects it (a stray bounce, and a max-length hook then whips
  // off). The contact is exact, so the hook never anchors to geometry it isn't
  // touching.
  //
  // The sweep reaches `CONTACT_SLOP` PAST the end of the step, because that is
  // how far World.integrate reaches: its constraint gather keeps speculative
  // contacts out to that band and kills the approach velocity of anything that
  // would close the gap this step, whether or not the two ever overlap. A hook
  // stopping short of a surface by less than a centimetre therefore never gets
  // a second frame in which to touch it — the solver has already turned the
  // shot into a slide along the face. In `session-593f` the hook fell 200 mm in
  // one step at a plank 193.7 mm away: the sweep wanted t=1.033, returned null,
  // and the solver converted 12 m/s of approach into 4 m/s of tangential skate
  // that carried the hook off the plank's corner over the next twelve frames.
  // Reaching one band further makes the hook win every race the solver would
  // otherwise decide. The extra reach costs no accuracy: the anchor is still
  // placed on the swept contact point, which is on the surface.
  //
  // Swept against every shape a body carries, not its primary. A compound body
  // is one body with several convex pieces, and testing only the first left the
  // sweep blind to the rest: a hook thrown at the rotated slab of a three-piece
  // wall flew through it as if it were not there, and only the overlap probe
  // below - which is a whole frame later, and stops at the hook's centre rather
  // than on the surface - ever caught it, so the chain ended up anchored 2 cm
  // off the corner it was aimed at (`session-306f`).
  //
  // Attachable and hook-proof geometry are swept as two separate questions, and
  // an attach wins a tie. They cannot be one "earliest hit" because the two
  // answers are not comparable outcomes: a bounce is "nothing happened, keep
  // going" and an attach is the throw being over, so a single best-hit scan lets
  // whichever surface happens to sort first decide for both. At a tie there is
  // no geometry to sort by at all - `t` is equal - so the winner was body build
  // order, which is to say the order the level file lists its bodies in.
  // `session-596f` is that: the hook came to rest in the seam where a hook-proof
  // disc meets an attachable pillar, touching both, and bounced off the disc at
  // `t = 0` on every frame for 250 frames while sitting on a surface it should
  // have anchored to on the first. The chain, frozen at its deployed length with
  // its tip held by geometry, fed the winch stall a blocked correction every one
  // of those frames and grew from 64 cm to 3.58 m.
  physicsStep(dt: number): void {
    // Before the turn: the tip as the last frame left it (see `biteWhereStruck`).
    this.seatShift = 0;
    if (this.biteWhereStruck()) return;
    this.alignToChain();
    if (!this.armed || !this.world) return;
    if (this.attachToBlockingContact()) return;
    const from = this.globalPosition;
    const hinge = this.hinge;
    const step = this.linearVelocity.mul(dt);
    const speed = step.length();

    // Chain-out cap: the flight may not outrun the chain. Uncapped, the hook
    // flies its whole step and the length check runs a phase later
    // (BallPlayer.checkChainReach, after World.integrate), which lets the hook
    // interact with the world from positions the chain could never have let it
    // reach, at a speed the jerk would already have taken. In `session-339f`
    // the chain had 0.27 mm of payout left at the top of the frame — taut 0.1%
    // of the way into the step — and a hook-proof wall stood 86 mm along it:
    // the hook crossed the whole step, bounced off that wall at the full
    // 12 m/s, and only then was pulled back and stripped, which turned a throw
    // the chain should have stopped 86 mm short into a 4.4 m/s sideways whip
    // off a wall it never touched in sub-frame time.
    //
    // Where the chain runs out is a closed-form quadratic against the last
    // fixed point of the wrapped path, measured to the HINGE - the chain's end
    // node, where the links are shackled - and it cuts a bite and a bounce
    // alike: a surface past the chain-out point might as well not exist, for
    // either. That is the session-339f rule, and it is also all the reach a
    // bite is allowed, because the cuff's own body is the forgiveness. The
    // mouth leads the throw a whole `MANACLE_MOUTH` ahead of the pin the chain
    // is budgeted to, so a face the mouth can touch with the pin at full
    // stretch is bitten - a throw whose target sits a hand's breadth past full
    // stretch still sticks rather than stopping dead just short of the ceiling
    // it was aimed at (a falling thrower widens the span mid-flight, which is
    // exactly `playtests/ball-hang-at-rest.json`) - and a face the mouth cannot
    // reach is not, however the frames happen to fall. The cuff the player is
    // shown on the end of the chain is the reach the player gets, no more.
    //
    // Nothing within reach: the hook is seated with its hinge at the exact
    // chain-out point and handed to its owner to become the dangling tip,
    // radial jerk and all, before integration can move it anywhere the chain
    // forbids.
    const limit = this.deployLimit?.() ?? null;
    const chainOutT = limit ? BallHook.chainOutTime(hinge, step, limit.prev, limit.allowance) : Infinity;
    const motionScale = speed > 0 ? 1 + CONTACT_SLOP / speed : 1;
    const motion = step.mul(motionScale);

    // Swept to the solver's reach, so a piece the chain forbids but the solver
    // would act on next frame is at least SEEN (see `convertAtChainOut`); only
    // what the chain lets the cuff reach then counts.
    const { anchor, proof } = this.sweepPath(from, motion);
    const inReach = (hit: SweepHit | null): SweepHit | null =>
      hit !== null && hit.t * motionScale <= chainOutT ? hit : null;
    const bite = inReach(anchor);
    const off = inReach(proof);
    // A chain the cuff can thread onto, struck before any body is: the body
    // takes a tie, being the surface the cuff stops on.
    const strung = this.sweepChains(from, motion);
    const thread = strung !== null && strung.t * motionScale <= chainOutT ? strung : null;
    if (thread && (!bite || thread.t < bite.t) && (!off || thread.t < off.t)) {
      this.threadOnto(from, motion, thread);
      return;
    }
    // Reached first decides, and an attach takes the tie.
    if (bite && (!off || bite.t <= off.t)) {
      this.anchorTo(from, bite);
      return;
    }
    // A bounce only inside the chain's true reach (see the cap above): a
    // hook-proof surface past the chain-out point is never touched. A proof
    // piece standing between the cuff and an attachable surface further along
    // blocks that attach without bouncing if the chain runs out first — it is
    // the chain and not the surface that ends the flight.
    if (off) {
      // Seated at the hit only when the hit is on the step itself. The sweep
      // reaches `CONTACT_SLOP` past the step (`motionScale`), and a piece met
      // in that band is one the bar does not reach this frame: it is deflected
      // where it stands, as the solver's own speculative contact would act on
      // the velocity and never the position. Seated at the hit, a tip dragged
      // at 0.38 m/s along the hook-proof floor it was lying on - a 6.3 mm step
      // swept as 16.3 mm - was put 15.5 mm ahead of where its velocity took
      // it, then flown a step further by integrate; the chain went 1.1 cm
      // slack and was yanked taut again every eight to thirteen frames, the
      // slower the pull the larger the lurch against it (`session-472f`,
      // `tip-teleport`).
      const hit = from.add(motion.mul(off.t));
      // And a dangling tip SLIDING along a face - closing on it no faster than
      // the probe's resting gate - is not bounced at all, only reported, and
      // the contact solver keeps it, friction and all, as it keeps a tip the
      // probe finds resting (`PROBE_DEFLECT_MIN_SPEED`). Seated at the touch
      // it was flown a whole step further by integrate: a tip dragged along
      // the floor at 0.78 m/s, sinking into it at gravity's 0.09 m/s, met the
      // floor 96% of the way through its step and moved 24 mm in the frame
      // against a 13 mm step (`session-256f` f86), and the chain went slack
      // and snapped taut again behind it. The report still goes out, because
      // it is what a drag's sparks are made of (see sparks.md).
      if (!this.flying && -this.linearVelocity.dot(off.normal) < BallHook.PROBE_DEFLECT_MIN_SPEED) {
        this.reportTouch(hit, off.normal, off.shape);
      } else {
        // And a dangling tip is never seated at all: its bounce turns its
        // velocity where it stands, as a speculative contact does, and its
        // own swept step (`continuous`) carries it no further than the face.
        // Seated at the touch, it had consumed that much of its step, and
        // integrate then flew it a whole step more at the bounced velocity -
        // 20 to 65 mm past where its motion takes it, every fast strike, the
        // more often since the ball and its cuff collide and the ball throws
        // it into walls (`ball-roll-wall-dangling` f347-638, `session-435f`
        // f93). The thrown hook keeps its seat: its flight is budgeted to the
        // touch (`deployLimit`), and stopped short of a face it bounced off
        // thin air a fifth of a metre out.
        const seat = !this.flying ? from : off.t * motionScale <= 1 ? hit : from;
        this.seatShift += seat.distanceTo(from);
        this.bounce(off.normal, seat, off.shape, hit);
      }
      // A bounce does not end the deploy, and the chain does not stretch for
      // it: the deflected remainder of the frame is flown by World.integrate
      // at the bounced velocity, so the chain-out question has to be asked
      // AGAIN here, of that velocity, before integrate is allowed to fly it.
      // Returning without asking is how `session-2504f` ended: a graze bounce
      // ate the conversion this branch's sibling below would have made
      // (chain-out was 0.999 of the very same step), integrate carried the
      // hook across the chain's end, and the solver's speculative band then
      // deflected it off a piece 6 cm past everything the chain permits —
      // 12 m/s of radial throw handed back as a 6 m/s tangential whip.
      // Extended reach, because a hook that just hit one hook-proof piece is
      // flying at geometry the sweep has not asked about again.
      this.convertAtChainOut(dt, true);
      return;
    }
    // Nothing on the reachable part of the step: if the chain runs out on it,
    // the flight ends here, at the exact point the path reaches the chain's
    // length. The reach extends past the step only when a piece is actually
    // ahead (a hit past the chain's reach, of either kind): that is the one
    // case the next frame's integrate can end the throw the solver's way
    // instead - and, for an attachable piece, the one case the blocking-contact
    // backstop would then anchor a throw to a face the chain never let it
    // reach. With nothing ahead, waiting the fraction of a frame is free.
    if (this.convertAtChainOut(dt, proof !== null || anchor !== null)) return;
    this.probeContact();
  }

  // Sweep the cuff's bar along `motion` and report the nearest attachable
  // piece and the nearest hook-proof one. Two separate questions, for the
  // reason the header gives: a bounce is "nothing happened, keep going" and an
  // attach is the throw being over, so a single earliest-hit scan would let
  // build order decide both. The caller ranks them.
  // The launch: the cuff is swept out of the thrower's rim to where it was
  // spawned (`from` to here), and set down on the first surface it meets on
  // the way, so its first flight step strikes that surface. Spawned past it
  // instead, a cuff straddling a surface thinner than itself never met it: a
  // throw straight down at a 6 cm hook-proof strip the ball rode on, its
  // stowed cuff resting on the strip's top, came out with the cuff through
  // the strip and bit the floor under it, and the chain, wrapped round the
  // strip's far end, was dropped as too long (`hook-sparks`' drag). Nothing
  // in the way, the cuff stays exactly where it was spawned.
  clearLaunch(from: Vec2): void {
    const to = this.globalPosition;
    const motion = to.sub(from);
    if (motion.lengthSquared() <= 0) return;
    const { anchor, proof } = this.sweepPath(from, motion);
    const t = Math.min(anchor?.t ?? Infinity, proof?.t ?? Infinity);
    if (t < 1) this.globalPosition = from.add(motion.mul(Math.max(0, t)));
  }

  private sweepPath(from: Vec2, motion: Vec2): { anchor: SweepHit | null; proof: SweepHit | null } {
    let anchor: SweepHit | null = null;
    let proof: SweepHit | null = null;
    if (!this.world) return { anchor, proof };
    const bar = this.loopAt(from);
    for (const body of this.world.bodies) {
      if (body.removed || body === this || body.name === "Player") continue;
      if (this.exceptions.has(body.id)) continue;
      // No `isSolid` test: a `passable` body is scenery nothing else in the sim
      // collides with, and the hook is what it exists for.
      if (!(body instanceof StaticBody2D || body instanceof RigidBody2D)) continue;
      if (!body.hasShape()) continue;
      // The piece the sweep struck answers, not the body: a compound wall may
      // be hook-proof on the face the throw came in at and attachable one piece
      // along, which is the whole point of the flag being per shape.
      const hit = bodySweepConvex(body, bar, motion, (s) => this.bites(s));
      if (hit && hit.t <= 1 && (!anchor || hit.t < anchor.t)) {
        anchor = { t: hit.t, normal: hit.normal, point: hit.point, collider: body, shape: hit.shape };
      }
      const off = bodySweepConvex(
        body,
        bar,
        motion,
        (s) => hookDeflects(s) && this.reaches(s),
      );
      if (off && off.t <= 1 && (!proof || off.t < proof.t)) {
        proof = { t: off.t, normal: off.normal, point: off.point, collider: body, shape: off.shape };
      }
    }
    return { anchor, proof };
  }

  // The cuff's bar swept against every chain it may thread onto, each span of
  // the chain's path a thin quad `CHAIN_GRAB_RADIUS` either side of the line:
  // the earliest strike, or null.
  private sweepChains(from: Vec2, motion: Vec2): { t: number; chain: RingableChain } | null {
    const chains = this.ringables?.() ?? [];
    if (chains.length === 0) return null;
    const bar = this.loopAt(from);
    let best: { t: number; chain: RingableChain } | null = null;
    for (const chain of chains) {
      const path = chain.ringPath();
      for (let i = 0; i + 1 < path.length; i++) {
        const a = path[i]!;
        const b = path[i + 1]!;
        const along = b.sub(a);
        const len = along.length();
        if (!(len > 0)) continue;
        const across = new Vec2(-along.y, along.x).mul(CHAIN_GRAB_RADIUS / len);
        const target: ShapeTransform = {
          globalPosition: Vec2.ZERO,
          globalRotation: 0,
          shape: polyShape([a.add(across), b.add(across), b.sub(across), a.sub(across)]),
        };
        const hit = sweepConvex(bar, motion, target);
        if (hit && hit.t <= 1 && (!best || hit.t < best.t)) best = { t: hit.t, chain };
      }
    }
    return best;
  }

  // Thread onto a chain where the sweep struck it: the cuff put where it
  // struck before the owner is told, which reads the cuff's centre (as a
  // vine's ring threads on where the cuff met the cord).
  private threadOnto(from: Vec2, motion: Vec2, hit: { t: number; chain: RingableChain }): void {
    const at = from.add(motion.mul(hit.t));
    this.globalPosition = at;
    this.armed = false;
    this.endFlight();
    for (const cb of this.threadCallbacks) cb(hit.chain, at);
    this.world?.remove(this);
  }

  // Does the bar, centred at `at` with its present rotation, stand inside
  // `piece` - genuinely overlapping it, not merely touching?
  private overlaps(at: Vec2, piece: CollisionShape2D): boolean {
    const bs = this.primaryShape();
    const bar: ShapeTransform = { globalPosition: at, globalRotation: bs.globalRotation, shape: bs.shape };
    return shapeContacts(bar, piece).length > 0;
  }

  // Anchor on the surface itself, where the bar touched it: the sweep's own
  // contact point - the mouth's corner meeting a face, or a corner of the
  // piece meeting the bar's side - projected onto the piece, which for a
  // point already on it is the point.
  //
  // A sweep that BEGINS inside the piece returns t = 0 with the bar's deepest
  // corner for a point (see "rest resolution when a sweep starts embedded"),
  // and that corner is inside the geometry. There the surface answers for the
  // cuff's centre instead, exactly as `probeContact` has it answer for the
  // same reason: `session-596f` was the disc's version of this, an anchor
  // placed a radius INTO the pillar along a normal that meant nothing, which
  // the chain then ran through.
  private anchorTo(from: Vec2, hit: SweepHit): void {
    const at = this.overlaps(from, hit.shape) ? from : hit.point;
    // The cuff is put where it struck before the owner is told: a callback
    // that reads the hook's own position - a ring threading onto a vine reads
    // where the CUFF met the cord (`BallPlayer.onHookAttached`) - would
    // otherwise read the start of a step the cuff crossed most of.
    this.globalPosition = at;
    this.attach(hit.collider, nearestSurfacePoint(hit.shape, at), hit.shape);
  }

  // End the deploy at the exact point the wrapped path reaches the chain's
  // length, if the step ahead crosses it: seat the hook there and hand it to
  // the owner (BallPlayer.deployTip), which measures the path and strips the
  // radial velocity from the seated position — the jerk happens where and
  // when the chain actually snapped taut, before World.integrate can move
  // the hook anywhere the chain forbids.
  //
  // With `threatAhead`, the reach extends `CONTACT_SLOP` past the end of the
  // step, for exactly the reason the attach sweep's does: that is how far
  // World.integrate reaches. A chain-out a fraction beyond the step leaves
  // the hook flying one more frame, and in that frame the solver's
  // speculative band ends the throw its own way — approach velocity killed
  // against whatever face is within a centimetre, which on an oblique face
  // converts the throw's radial speed into a tangential whip the jerk then
  // faithfully preserves (`session-2504f`). The chain must win every race the
  // solver would otherwise decide, and the extra reach costs no accuracy: the
  // seat point is on the chain-out sphere either way.
  //
  // It is NOT extended without a threat, so a conversion is never made a
  // fraction of a frame early where the alternative is the solver deciding the
  // throw.
  //
  // There is no forgiveness band swept here any more. There used to be one -
  // an attach was budgeted a hook radius further than the flight, and because
  // `CHAIN_MAX_LENGTH / (HOOK_SPEED * dt)` = 1.8 / 0.2 is exactly 9, every
  // straight throw from a stationary player arrived at chain-out on a frame
  // boundary and a few ULP decided whether a throw got that band at all
  // (`session-1017f`: 17 throws at one target, 8 stuck, 9 dangled) - so the
  // band was swept from the chain-out point as a second sweep. The cuff's own
  // body is now the whole of the forgiveness (see `physicsStep`): the mouth
  // rides `MANACLE_MOUTH` ahead of the hinge the chain is measured to, inside
  // the one sweep, on every frame alike, so there is no band to sweep and no
  // tie for the frame boundary to decide.
  private convertAtChainOut(dt: number, threatAhead: boolean): boolean {
    const limit = this.deployLimit?.() ?? null;
    if (!limit) return false;
    const step = this.linearVelocity.mul(dt);
    const t = BallHook.chainOutTime(this.hinge, step, limit.prev, limit.allowance);
    const speed = step.length();
    const reach = threatAhead && speed > 0 ? 1 + CONTACT_SLOP / speed : 1;
    if (t > reach) return false;
    this.globalPosition = this.globalPosition.add(step.mul(t));
    this.endFlight();
    for (const cb of this.chainOutCallbacks) cb();
    return true;
  }

  // Where along `step` the chain runs out: the smallest t >= 0 at which the
  // final span |from + step·t − prev| reaches `allowance` (what is left of the
  // chain's length once the wrapped path up to `prev` is paid for). 0 when the
  // span is already at or past it; > 1 (no cap) when the whole step stays
  // inside. Closed form, so the cut is exact and deterministic:
  //   |d + s·t|² = a²  with d = from − prev, s = step
  // has one positive root while |d| < a (the constant term is negative).
  static chainOutTime(from: Vec2, step: Vec2, prev: Vec2, allowance: number): number {
    const d = from.sub(prev);
    const c = d.dot(d) - allowance * allowance;
    if (c >= 0) return 0;
    const a = step.dot(step);
    if (a === 0) return Infinity;
    const b = d.dot(step);
    return (-b + Math.sqrt(b * b - a * c)) / a;
  }

  // The backstop, and the only *exact* half of the attach test: if the solver
  // has already blocked the hook against an attachable body, anchor there.
  //
  // The sweep above predicts contact; this reads what actually happened. They
  // disagree because they measure different things. The solver's speculative
  // contacts are a **perpendicular** band — separation along the contact normal,
  // closed at the normal component of the approach — while a sweep measures
  // **along the path**. On an oblique approach the path to contact is longer
  // than the perpendicular gap by 1/cos of the angle between them, so a reach
  // of one `CONTACT_SLOP` along the path under-covers a band of one
  // `CONTACT_SLOP` across it, and the shortfall grows with the obliquity. The
  // solver is also blind to the contact point sliding off the feature within
  // the step, so it blocks against a corner's face plane on paths that clear
  // the corner. `session-1154f` is 4 mm of exactly that: a throw at the swinging
  // end of a hanging plank, blocked on the end face's plane by an impulse of
  // 2.9 N·s, deflected from 12 m/s to 4.9 and 45° off aim, while every
  // predictive test said no contact.
  //
  // Rather than grow a second, ever-more-elaborate copy of the solver's
  // predicate, ask the solver. `World.frameContacts` is kept for exactly this
  // ("a caller that wants to know what a body touched this frame asks here
  // rather than re-deriving contacts it would then have to keep in step"), and
  // `normalImpulse > 0` means it really pushed back — speculative contacts that
  // asked for nothing carry zero and are skipped, so a hook coasting parallel to
  // a wall a few millimetres clear does not anchor to it.
  //
  // It reads the PREVIOUS frame's set: physicsStep runs before integrate, so
  // the deflection is one frame old by the time it is visible here. That is why
  // the sweep exists and runs first — it catches the head-on case on the right
  // frame, with the shot's own velocity intact. This catches the rest, one frame
  // late but on the right surface: the anchor is placed on the contact's own
  // shape, not on wherever the deflection has since carried the hook.
  //
  // Impermeable pieces are left to `bounce`: the solver's deflection is not the
  // glancing-speed rule that surface is defined by, and re-deriving one from the
  // other would be two bounces.
  //
  // It rescues a THROW and nothing else, because a blocking contact is only
  // evidence of a missed attach while the hook is still flying at something. A
  // dangling tip is the other case, and there the same reading is harmful: it
  // hangs at exactly `CHAIN_MAX_LENGTH`, so anchoring on a contact the solver
  // reports while the hook is still millimetres clear buys the chain that much
  // extra path, and the chain going from taut to slack in one frame drops the
  // ball it had been braking - a 0.7 m/s gain on the anchoring frame, which is
  // `rope-anchor-kick` (`session-576f` f60). A tip bites on real contact, by
  // `biteWhereStruck` and `probeContact`.
  //
  // Public because the frame after is not always available. The same contact
  // that blocks the hook can also END the throw - a shot stopped dead is a
  // spent deploy (`BallPlayer.deploySpent`), read after integrate on the
  // blocking frame itself - and this declines once the hook is no longer
  // flying, so the reading that would have anchored it never happens.
  // `BallPlayer.checkChainReach` therefore asks HERE, where `frameContacts` is
  // the current frame's and the hook is still the deploying one, before it
  // converts the throw to a tip (`session-401f`).
  attachToBlockingContact(): boolean {
    if (!this.world || !this.flying) return false;
    for (const c of this.world.frameContacts) {
      if (c.normalImpulse <= 0) continue;
      const other = c.a === this ? c.b : c.b === this ? c.a : null;
      if (!other || other.removed || this.exceptions.has(other.id)) continue;
      if (!(other instanceof StaticBody2D || other instanceof RigidBody2D)) continue;
      // The constraint names the piece it formed on, so a compound body anchors
      // on the shape actually struck rather than on whichever is nearest now.
      //
      // The manifold's own point, projected onto the piece: for a bar that is
      // the corner of the bar that met the face, or the corner of the piece
      // that met the bar's side, so the projection lands on the surface where
      // the two actually touched. (For the disc this used to be, a manifold
      // point sat on the rim up to a diameter to the side of the hook and had
      // to be projected from the centre instead - `session-576f` was 19 mm of
      // path appearing from nowhere on a taut chain.)
      const s = other.getShapes()[c.a === this ? c.shapeB : c.shapeA];
      // Hook-proof pieces are left to `bounce` (see above), shed ones to the
      // solver, and the constraint names the piece, so a wall that is
      // hook-proof on one face and attachable on another is answered per face
      // here too.
      if (s && !this.bites(s)) continue;
      this.attach(other, s ? nearestSurfacePoint(s, c.point) : c.point, s ?? null);
      return true;
    }
    return false;
  }

  // A DANGLING tip bites a piece the solver says it struck last frame (a
  // contact that pushed at any substep, `maxNormalImpulse`) if the bar is
  // still on it now - inside the probe's touch tolerance, read at the pose
  // the frame left it in - and at the point it touches now. Asked before
  // `alignToChain`, because the probe asks after it: a tip swung round a
  // box's corner on its chain struck the underside inside the island's
  // substeps (where nothing asks about a bite), ended the frame pressed flat
  // on it, and was turned 1.1 rad off the face, 10 mm clear of the probe; the
  // falling ball stretched the unbitten chain from 1.80 to 2.10 m, and the
  // bite the frame after found it past the snap and dropped it with the
  // button held (`session-126f` f97-99). Not the contact's own point: the
  // solver's report is the frame's, and the tip that brushed the box's side
  // and crossed its top at 13 m/s in one frame was handed a point 8 cm under
  // it, on the side, with the chain cut through the box to reach it.
  private biteWhereStruck(): boolean {
    if (!this.armed || this.flying || !this.world) return false;
    const bar = this.primaryShape();
    for (const c of this.world.frameContacts) {
      if (c.maxNormalImpulse <= 0) continue;
      const other = c.a === this ? c.b : c.b === this ? c.a : null;
      if (!other || other.removed || this.exceptions.has(other.id)) continue;
      if (!(other instanceof StaticBody2D || other instanceof RigidBody2D)) continue;
      const s = other.getShapes()[c.a === this ? c.shapeB : c.shapeA];
      if (!s || !this.bites(s)) continue;
      let deepest: { point: Vec2; depth: number } | null = null;
      for (const touch of shapeContacts(bar, s, BallHook.PROBE_MARGIN)) {
        if (!deepest || touch.depth > deepest.depth) deepest = touch;
      }
      if (!deepest) continue;
      this.attach(other, nearestSurfacePoint(s, deepest.point), s);
      return true;
    }
    return false;
  }

  // Radius-aware overlap probe for slow / resting contact the sweep (which needs
  // motion) doesn't cover: attach to a static/rigid surface, bounce off a
  // hook-proof one. Runs at the end of physicsStep.
  //
  // Its margin stays a touch tolerance and is deliberately NOT widened to the
  // solver's `CONTACT_SLOP` the way the sweep's reach is. The sweep extrapolates
  // along a known direction of travel and anchors at the swept contact point, so
  // reaching a band further still lands the anchor on the surface; the probe has
  // no direction and would simply anchor to whatever is within a centimetre —
  // floating the anchor off the geometry (session-601f) and lengthening the
  // chain's path enough to kick the ball as it anchors. A near-stationary hook
  // needs no help from it anyway: the sweep's reach never falls below
  // `CONTACT_SLOP` however slow the hook is.
  //
  // As in the sweep, an attachable surface within reach wins outright over a
  // hook-proof one, and here it does not even need a tie-break to justify it: a
  // probe has no direction of travel, so "which was reached first" has no
  // meaning and every surface in the band was reached at once. A hook-proof
  // surface the tip is also touching does not un-touch the one it caught.
  probeContact(): void {
    if (!this.armed || !this.world) return;
    const from = this.globalPosition;
    const speed = this.linearVelocity.length();
    const margin = BallHook.PROBE_MARGIN;
    const bar = this.primaryShape();
    let proof: { shape: CollisionShape2D; normal: Vec2; depth: number } | null = null;
    // Candidates by the cuff's bounding circle; what decides is the bar.
    for (const body of this.world.intersectCircle(from, MANACLE_REACH + margin)) {
      if (body === this || body.name === "Player") continue;
      if (!(body instanceof StaticBody2D || body instanceof RigidBody2D)) continue;
      // The piece the bar stands deepest in is the one the tip is resting on,
      // and it is that piece that decides: hook-proof deflects, anything else
      // anchors. Asked of the body instead, one hook-proof face would make a
      // whole compound wall unattachable. A shed piece is not a candidate at
      // all: the mud the tip crept out of is nothing to it, and a solid piece
      // of the same body it is also touching still anchors.
      let deepest: { shape: CollisionShape2D; normal: Vec2; depth: number; point: Vec2 } | null = null;
      for (const s of body.getShapes()) {
        if (this.shed.has(s)) continue;
        // ...and a piece the cuff is not in the way of is not a candidate
        // either, hook-proof or not: `intersectCircle` answers with whole
        // bodies, so the stool the legs belong to arrives here even when only
        // its seat is something the hook may rest on.
        if (!this.reaches(s)) continue;
        for (const c of shapeContacts(bar, s, margin)) {
          if (!deepest || c.depth > deepest.depth) {
            deepest = { shape: s, normal: c.normal, depth: c.depth, point: c.point };
          }
        }
      }
      if (!deepest) continue;
      if (hookDeflects(deepest.shape)) {
        // Remember the deepest surface the hook glances off and keep looking:
        // it only deflects if nothing here anchors.
        if (!proof || deepest.depth > proof.depth) proof = deepest;
        continue;
      }
      // Anchor ON the surface, exactly as the swept path does, at the point
      // the bar is touching it, rather than at the hook's own centre: the probe
      // fires while the bar is up to the probe margin clear of the geometry,
      // and anchoring at the centre leaves the chain visibly ending short of
      // the corner it caught and the contact's `shapeIndex` resolved from a
      // point that is on nothing.
      this.attach(body, nearestSurfacePoint(deepest.shape, deepest.point), deepest.shape);
      return;
    }
    // Deflect only a hook genuinely MOVING: the probe's seat holds the hook a
    // probe margin clear of the surface, so a resting tip deflected every
    // frame hovers just outside the solver's reach for ever — no loaded
    // contact, no normal impulse, and therefore no friction cone however real
    // the hook's coefficients are. It slid down the shallowest hook-proof
    // slope like a puck on ice, with `contactFriction` powerless to stop it.
    // Below this speed the tip is left to the contact solver, which holds it
    // ON the surface with a real normal load — friction and stiction included
    // (see the coefficients in the constructor). Above it the deflection is
    // the mechanic: a skipping or dragged hook keeps its bounce, and with it
    // the spark reports the drag stream is made of (well over this speed in
    // every recorded drag).
    // A manifold depth is measured from touching (negative inside the margin
    // band), so the seat is a margin clear of the surface, as the probe's own
    // reach is.
    //
    // A launch surface has no such floor: a tip resting on it is exactly what
    // it exists to prevent, so the probe throws it off however slowly it came.
    if (proof && (speed > BallHook.PROBE_DEFLECT_MIN_SPEED || proof.shape.owner.launchSpeed > 0)) {
      this.bounce(proof.normal, from.add(proof.normal.mul(proof.depth + margin)), proof.shape);
    }
  }

  // Deflect off a hook-proof surface and seat the hook at `seatPos` so the
  // following World.integrate step carries it away rather than back into the
  // wall. The deploy is NOT stopped: the hook stays armed and keeps flying, so
  // a chain can be skipped along a hook-proof wall into whatever lies past it.
  // It has collided, though, so the straight-line phase is over and the
  // deflected remainder of the throw arcs under gravity.
  //
  // How much speed survives is |n × d| — the sine of the angle between the
  // surface normal and the hook's travel direction, i.e. how glancing the hit
  // was. A shot straight into the wall (d antiparallel to n) has a zero cross
  // product and is killed dead; a shot skimming along it (d perpendicular to n)
  // has |n × d| = 1 and passes through untouched, with everything in between
  // scaling smoothly. The reflection about the normal happens first, so the
  // surviving speed points away from the wall.
  //
  // A LAUNCH surface is the other rule: it throws the hook as the contact solve
  // throws everything else, its normal speed out set to the pad's throw for the
  // hook's mass (or the elastic answer, if that is more) by the same
  // `contactBounce`, and its tangential speed kept. However the hook arrived -
  // head on, glancing, or lying on it with nothing - it leaves at the pad's
  // throw, which for the 1.7 kg cuff is 1.94x the launch (`launchThrow`).
  //
  // `touch` is where the bar meets the surface, which is what the bounce is
  // reported at (sparks, sound); it is the seat unless the hit lies past the
  // step (see the sweep's call).
  private bounce(normal: Vec2, seatPos: Vec2, piece: CollisionShape2D, touch: Vec2 = seatPos): void {
    // Read before `endFlight` clears it: this is the one place that can tell a
    // throw ending on a wall from a deflection off a surface the hook was
    // already riding, and the two want opposite answers about which report of
    // the touch to keep (see `registerBounceCallback`).
    const fromFlight = this.flying;
    this.endFlight();
    const speed = this.linearVelocity.length();
    const vn = this.linearVelocity.dot(normal);
    const launch = piece.owner.launchSpeed;
    if (vn < 0 && speed > BallHook.BOUNCE_MIN_SPEED) {
      // Before the reflection: the velocity the hook arrived with is what the
      // hit looked like (see registerBounceCallback).
      for (const cb of this.bounceCallbacks) cb(touch, normal, this.linearVelocity, fromFlight, piece);
      if (launch <= 0) {
        const glance = Math.abs(normal.cross(this.linearVelocity.mul(1 / speed)));
        const reflected = this.linearVelocity.sub(normal.mul((1 + this.restitution) * vn));
        this.linearVelocity = reflected.mul(glance);
      }
    }
    if (launch > 0) {
      // Weighed against the hook's own mass: the pad's face is the ball's, so the
      // 1.7 kg cuff leaves at nearly twice the launch (`launchThrow`).
      const out = contactBounce(-vn, Math.max(this.restitution, piece.owner.restitution), launch, this.inverseMass);
      if (vn < out) this.linearVelocity = this.linearVelocity.add(normal.mul(out - vn));
    }
    this.globalPosition = seatPos;
  }

  // A dangling tip sliding along a hook-proof face: reported as a bounce is,
  // with nothing about the tip changed (see the sweep's call).
  private reportTouch(touch: Vec2, normal: Vec2, piece: CollisionShape2D): void {
    if (this.linearVelocity.dot(normal) >= 0 || this.linearVelocity.length() <= BallHook.BOUNCE_MIN_SPEED) return;
    for (const cb of this.bounceCallbacks) cb(touch, normal, this.linearVelocity, false, piece);
  }
}
