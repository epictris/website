// The ball's cuff threaded onto an authored chain: the chain's end of the
// ball's `Rope` when it has struck a chain whose `ChainData.ring` lets it
// (docs/scene-chains.md, "The ring on a chain"; plans/chain-ring.md).
//
// This file is what the hook and the ball see of it. The hold itself - the
// chain split into its two runs at the ring, and the block the ring's rows are
// solved as - is `level/chainRing.ts`, which `lib/` may not import: it is
// reached through `ChainRingBlock`.

import { RopeAttachment, type RopeContact } from "./ropeContact";
import { Vec2 } from "../engine/vec2";
import { RIM_FLIP_LEAN } from "./rail";
import { MANACLE_RADIUS } from "./manacle";
import type { RigidBody2D } from "../engine/body";
import type { RopeRowTerm } from "../classes/rope";
import type { Softness } from "../engine/ties";

// How a ring rides the chain it is threaded on (`ChainData.ring`).
export type ChainRingMode = "slide" | "fixed";

// The Coulomb coefficient a sliding ring rides a chain with when the chain
// names none (`ChainData.ringFriction`): low, a ring on an iron chain, the
// "low friction rail" it was asked to feel like. A guess to be PLAYED; the
// cases pin the shape (centred when frictionless, held inside the cone),
// never this number.
export const DEFAULT_CHAIN_RING_FRICTION = 0.1;

// How far either side of a chain's line the cuff's sweep catches it, metres
// (`BallHook.sweepChains`): the GRAB width, not the drawn one, for the reason
// a vine link's grab circle is fat (`LINK_GRAB_RADIUS`) - a throw that
// visibly meets the chain must not slip past a line of no width.
export const CHAIN_GRAB_RADIUS = 0.05;

// A chain the cuff may thread onto, as the hook's sweep sees it: the chain's
// path as it stands, from its first anchor to its second.
export interface RingableChain {
  readonly ring: ChainRingMode | null;
  ringPath(): readonly Vec2[];
}

// The ball's chain's row, handed to the ring's block for one pass: what
// `BallChainRow.solve` knows of its own row with the ring standing still -
// the slack, the rate the ball's side closes it at, its effective inverse
// mass, its accumulated impulse - and the direction moving the ring shortens
// it.
export interface BallRowAtRing {
  slack: number;
  rate: number;
  w: number;
  dir: Vec2;
  impulse: number;
  // The drum's accumulated pull this substep (`BallChainRow`'s motor), which
  // the block does not solve but J must balance.
  motor: number;
  h: number;
  soft: Softness;
  useBias: boolean;
  // The cuff's stop on the ring (see `ChainRingHold.solveWithBall`), or null
  // when the span leaving the ball does not end at J (a wrap between them),
  // where nothing of the cuff meets the ring.
  stop: CuffStop | null;
}

// The cuff's stop: the cuff jams on the ring when the free span from the ball
// to J is down to the cuff's reach, and the stop holds it there, pushing
// only. Its impulse is its own, apart from the chain's pull, and goes into
// the bodies `terms` name.
//
// Where the chain is coiled on the ball the free span is a tangent from the
// rim to J, and it is the reach exactly when the ball's CENTRE is
// `sqrt(rim² + reach²)` from J: the stop is that distance, a rope of its own
// on the ball's centre and J (`rope`). Not on the ball's turn: winding takes
// chain onto the rim and shortens the free span with the chain's length
// unchanged, which a stop on the chain's own row cannot see (`session-261f`).
// Where nothing is coiled, the free span leaves the loop and is the whole
// chain: the stop is on the chain's own row (`rope` null), the one constraint
// the pull is at another target.
export interface CuffStop {
  // How much closer the stop may close, metres, negative inside it.
  gap: number;
  // Where the stop's impulse goes: the ball's centre, or the chain's own far
  // terms.
  terms: readonly RopeRowTerm[];
  // The stop's own rope (`d` the direction moving J shortens it, `k` its far
  // side's compliance, `e` the rate that side shortens it at), and how much a
  // unit of the chain's pull shortens it through the ball they share
  // (`cross`); null on the chain's own row.
  rope: { d: Vec2; k: number; e: number; cross: number } | null;
}

// What the ball's chain row needs of the hold (`level/chainRing.ts`).
export interface ChainRingBlock {
  // The ring moved over the last substep, and the chain's two runs
  // regenerated against the bodies as they stand.
  prepare(h: number): void;
  // The runs' impulses, and the cuff's stop's into `stop`'s terms where
  // there is one (`BallChainRow.cuffStop`), at the substep's opening.
  warmStart(stop: CuffStop | null): void;
  // Solve the ring's rows together with the ball's (see the hold), apply the
  // runs' impulses, and return the ball row's new accumulated impulse.
  solveWithBall(ball: BallRowAtRing): number;
  // Once a frame, before the island's first substep.
  beginFrame(dt: number): void;
  // The end of the island's frame: the ring's last substep's move.
  finishFrame(): void;
  // The dynamic bodies on the chain's two runs, for the island.
  bodies(): readonly RigidBody2D[];
  // The chain's nodes either side of the ring - run A's last before it and
  // run B's first after it - in the world, or against the render transforms.
  neighbours(alpha: number | null): { before: Vec2; after: Vec2 };
}

export class RopeChainRing extends RopeAttachment {
  // Which END of the ring the chain leaves over, as a sign on the chain's left
  // normal, with the vine ring's hysteresis (`RopeVineClamp.rimSign`).
  private rimSign: 1 | -1 = 1;

  constructor(
    contact: RopeContact,
    readonly mode: ChainRingMode,
    readonly hold: ChainRingBlock,
  ) {
    super(contact);
  }

  genIdentifier(): string {
    return "Ring on a chain";
  }

  // The chain's direction through the ring, run A's side to run B's: what the
  // ring is threaded on, square to which it stands, as a vine's ring stands
  // square to its cord. Render-side state only from here down.
  tangent(alpha: number | null = null): Vec2 {
    const { before, after } = this.hold.neighbours(alpha);
    const at = alpha === null ? this.contact.globalPosition : this.contact.renderGlobalPosition(alpha);
    const a = before.sub(at);
    const b = after.sub(at);
    const la = a.length();
    const lb = b.length();
    const t = (lb > 1e-9 ? b.div(lb) : Vec2.ZERO).sub(la > 1e-9 ? a.div(la) : Vec2.ZERO);
    const lt = t.length();
    return lt > 1e-9 ? t.div(lt) : Vec2.RIGHT;
  }

  // Once a frame: the end of the ring the ball's chain leaves over turns to
  // the side it pulls toward, past the vine ring's `RIM_FLIP_LEAN` band.
  seat(toward: Vec2): void {
    const pull = toward.sub(this.contact.globalPosition);
    const len = pull.length();
    if (len <= 0) return;
    const lean = leftNormal(this.tangent()).dot(pull.div(len)) * this.rimSign;
    if (lean < -RIM_FLIP_LEAN) this.rimSign = -this.rimSign as 1 | -1;
  }

  // The end of the ring the chain leaves over, as a direction from its centre:
  // square to the chain, on the side the pull runs. The drawn cuff faces it
  // (`BallPlayer.manacleFacing`, through `ringEnd`).
  rimDir(): Vec2 {
    return leftNormal(this.tangent()).mul(this.rimSign);
  }

  renderRimDir(alpha: number): Vec2 {
    return leftNormal(this.tangent(alpha)).mul(this.rimSign);
  }

  // That end in the world, the ring's mean radius out along it: where the
  // drawn chain's last link is hooked and the slack drape is pinned.
  rimPoint(): Vec2 {
    return this.contact.globalPosition.add(this.rimDir().mul(MANACLE_RADIUS));
  }

  renderRimPoint(alpha: number): Vec2 {
    return this.contact.renderGlobalPosition(alpha).add(this.renderRimDir(alpha).mul(MANACLE_RADIUS));
  }
}

// The left normal of a unit tangent, the vine ring's convention.
function leftNormal(t: Vec2): Vec2 {
  return new Vec2(-t.y, t.x);
}
