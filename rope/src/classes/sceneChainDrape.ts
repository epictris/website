// The drawn shape of an authored chain: a visual-only rope, the scene chain's
// counterpart of the ball chain's `SlackChain` (docs/slack-chain-drape.md).
//
// The sim's chain is a `Rope`, a length constraint between nodes with no mass
// of its own, and straight between them. Drawn as it is, a chain with length
// to spare hung as a straight line, and a chain a ring had pulled into a V
// jumped back to straight the frame the ring let go (Tris, 2026-12-03,
// `session-69f`: "when I let go of the rope it shouldn't immediately snap back
// to its original location"). This is the rope the sim's constraint stands
// for: a fixed-count Verlet chain of the chain's length, pinned where the sim
// says the chain is held - its anchors, its wrap points and, while a ring
// holds it, the ring - and free between them, so slack sags, and a V the ring
// let go of falls back under its own weight rather than vanishing.
//
// Strictly one-way, as `SlackChain` is: stepped last in the frame
// (`BallLevel.physicsProcess`), it reads the chain's pins and writes nothing
// back, so no replay, digest or invariant can see it.
//
// CHEAP BY CONSTRUCTION, because every authored chain in a level has one:
// the nodes are flat arrays (no vector allocated per node per pass), and a
// drape with nothing to do does nothing - one whose chain the sim has asleep
// and no ring holds, and that has itself come to rest, is not stepped at all
// (`SceneChain.stepDrape`), and a taut one lying on its line is set there
// rather than relaxed.

import { Vec2 } from "../engine/vec2";

// One node per this much chain, metres: fine enough that the rope reads as a
// curve, coarse enough that a few dozen relaxation passes hold it to length.
const DRAPE_SPACING = 0.04;
const MIN_NODES = 8;
const MAX_NODES = 96;
// Relaxation passes a step: a rope of N nodes converges as the passes against
// N, and a rope that has not converged hangs long.
const DRAPE_PASSES = 40;
// Velocity kept per step: the air and the rope's own stiffness, which take a
// swinging rope to rest in a couple of seconds.
const DRAPE_DAMPING = 0.98;
// A chain the sim holds taut is straight; the drape is drawn onto that line
// over a few frames rather than in one, which is a taut rope's own quick
// settling and never a jump. Fraction of the way a step.
const TAUT_PULL = 0.5;
// Slack below which the sim's chain is taut, metres.
const TAUT_SLACK = 0.005;
// A drape whose nodes all moved less than this in a step is at rest, metres.
const REST_MOTION = 1e-5;
// A taut drape this close to its line is set on it, metres.
const ON_LINE = 5e-4;

// Where the sim holds the chain: a point of it, by its arc from the chain's
// first anchor, and where that point is in the world.
export interface DrapePin {
  arc: number;
  at: Vec2;
}

export class SceneChainDrape {
  private n = 0;
  private x = new Float64Array(0);
  private y = new Float64Array(0);
  private px = new Float64Array(0);
  private py = new Float64Array(0);
  private fx = new Float64Array(0);
  private fy = new Float64Array(0);
  private pinned = new Uint8Array(0);
  private length = 0;
  // The largest distance a node moved in the last step: zero is rest.
  private motion = Infinity;

  get ready(): boolean {
    return this.n > 0;
  }

  // At rest: nothing moved in the last step.
  get atRest(): boolean {
    return this.motion < REST_MOTION;
  }

  // A step with nothing to step: the render clock's "from" catches up, so an
  // interpolation does not replay the last motion.
  hold(): void {
    this.fx.set(this.x);
    this.fy.set(this.y);
  }

  // One step of the frame. `pins` in order along the chain, the first at arc
  // 0 and the last at `length`; `path` the sim's own path, for the taut pull.
  step(pins: readonly DrapePin[], length: number, dt: number, taut: boolean, path: readonly Vec2[]): void {
    const n = Math.min(MAX_NODES, Math.max(MIN_NODES, Math.ceil(length / DRAPE_SPACING)));
    if (n !== this.n || Math.abs(length - this.length) > 1e-9) this.lay(pins, length, n);
    this.length = length;
    const { x, y, px, py, pinned } = this;
    const seg = length / n;
    this.fx.set(x);
    this.fy.set(y);
    // Verlet, with gravity and the damping.
    const g = 9.8 * dt * dt;
    for (let i = 0; i <= n; i++) {
      const vx = (x[i]! - px[i]!) * DRAPE_DAMPING;
      const vy = (y[i]! - py[i]!) * DRAPE_DAMPING + g;
      px[i] = x[i]!;
      py[i] = y[i]!;
      x[i] = x[i]! + vx;
      y[i] = y[i]! + vy;
    }
    // The pins. The chain's two ends hold their nodes outright. A pin within
    // the chain - a wrap point, the ring - holds the point of the rope AT ITS
    // ARC, between the two nodes either side, each moved by its share of the
    // least correction that puts that point on the pin. Snapped to the
    // nearest node instead, the ring stood up to half a node's spacing from
    // where it is along the chain, the nodes one side of it were spaced wider
    // than the other's, and the rope's lay - laid by point, a share of the
    // length each - was drawn stretched on that side as the cuff threaded on
    // (`session-207f`).
    pinned.fill(0);
    pinned[0] = 1;
    pinned[n] = 1;
    const ends = [pins[0]!, pins[pins.length - 1]!];
    const inner: { k: number; t: number; at: Vec2; wa: number; wb: number }[] = [];
    for (let p = 1; p + 1 < pins.length; p++) {
      const u = Math.min(n, Math.max(0, (pins[p]!.arc / length) * n));
      const k = Math.min(n - 1, Math.floor(u));
      const t = u - k;
      const norm = (1 - t) * (1 - t) + t * t;
      inner.push({ k, t, at: pins[p]!.at, wa: (1 - t) / norm, wb: t / norm });
    }
    const setPins = (): void => {
      x[0] = ends[0]!.at.x;
      y[0] = ends[0]!.at.y;
      x[n] = ends[1]!.at.x;
      y[n] = ends[1]!.at.y;
      for (const pin of inner) {
        const { k, t } = pin;
        const ex = pin.at.x - (x[k]! * (1 - t) + x[k + 1]! * t);
        const ey = pin.at.y - (y[k]! * (1 - t) + y[k + 1]! * t);
        if (k > 0) {
          x[k] = x[k]! + ex * pin.wa;
          y[k] = y[k]! + ey * pin.wa;
        }
        if (k + 1 < n) {
          x[k + 1] = x[k + 1]! + ex * pin.wb;
          y[k + 1] = y[k + 1]! + ey * pin.wb;
        }
      }
    };
    if (taut && this.pullTaut(path, n)) {
      // Lying on its line: set there, no relaxation to do.
      setPins();
    } else {
      for (let pass = 0; pass < DRAPE_PASSES; pass++) {
        setPins();
        for (let i = 0; i < n; i++) {
          const dx = x[i + 1]! - x[i]!;
          const dy = y[i + 1]! - y[i]!;
          const len = Math.sqrt(dx * dx + dy * dy);
          // A rope: held to its length, never pushed apart.
          if (len <= seg) continue;
          const k = (len - seg) / len;
          const fa = pinned[i] === 1;
          const fb = pinned[i + 1] === 1;
          if (fa && fb) continue;
          if (fa) {
            x[i + 1] = x[i + 1]! - dx * k;
            y[i + 1] = y[i + 1]! - dy * k;
          } else if (fb) {
            x[i] = x[i]! + dx * k;
            y[i] = y[i]! + dy * k;
          } else {
            x[i] = x[i]! + dx * k * 0.5;
            y[i] = y[i]! + dy * k * 0.5;
            x[i + 1] = x[i + 1]! - dx * k * 0.5;
            y[i + 1] = y[i + 1]! - dy * k * 0.5;
          }
        }
      }
      setPins();
    }
    let motion = 0;
    for (let i = 0; i <= n; i++) {
      const dx = x[i]! - this.fx[i]!;
      const dy = y[i]! - this.fy[i]!;
      motion = Math.max(motion, dx * dx + dy * dy);
    }
    this.motion = Math.sqrt(motion);
  }

  // A taut chain is drawn toward the sim's straight path (see `TAUT_PULL`).
  // True when it is on it, and has been set there exactly.
  private pullTaut(path: readonly Vec2[], n: number): boolean {
    let total = 0;
    for (let i = 0; i + 1 < path.length; i++) total += path[i]!.distanceTo(path[i + 1]!);
    let worst = 0;
    let span = 0;
    let spanStart = 0;
    for (let i = 0; i <= n; i++) {
      const s = total > 0 ? (i / n) * total : 0;
      while (span + 2 < path.length && spanStart + path[span]!.distanceTo(path[span + 1]!) < s) {
        spanStart += path[span]!.distanceTo(path[span + 1]!);
        span++;
      }
      const a = path[span]!;
      const b = path[Math.min(span + 1, path.length - 1)]!;
      const len = a.distanceTo(b);
      const t = len > 0 ? Math.min(1, Math.max(0, (s - spanStart) / len)) : 0;
      const tx = a.x + (b.x - a.x) * t;
      const ty = a.y + (b.y - a.y) * t;
      const dx = tx - this.x[i]!;
      const dy = ty - this.y[i]!;
      worst = Math.max(worst, dx * dx + dy * dy);
      this.x[i] = this.x[i]! + dx * TAUT_PULL;
      this.y[i] = this.y[i]! + dy * TAUT_PULL;
    }
    return Math.sqrt(worst) < ON_LINE;
  }

  // Laid along the pins as the sim has them, at rest: on first sight, or when
  // the chain's length changes the node count.
  private lay(pins: readonly DrapePin[], length: number, n: number): void {
    this.n = n;
    this.x = new Float64Array(n + 1);
    this.y = new Float64Array(n + 1);
    for (let i = 0; i <= n; i++) {
      const p = pointAtArc(pins, (i / n) * length);
      this.x[i] = p.x;
      this.y[i] = p.y;
    }
    this.px = this.x.slice();
    this.py = this.y.slice();
    this.fx = this.x.slice();
    this.fy = this.y.slice();
    this.pinned = new Uint8Array(n + 1);
    this.motion = Infinity;
  }

  // The drape against the render clock: between where the last step left it
  // and where this one has.
  renderPath(alpha: number): Vec2[] {
    const out: Vec2[] = [];
    for (let i = 0; i <= this.n; i++) {
      out.push(new Vec2(this.fx[i]! + (this.x[i]! - this.fx[i]!) * alpha, this.fy[i]! + (this.y[i]! - this.fy[i]!) * alpha));
    }
    return out;
  }
}

// Whether a chain is taut, for `step`: its path within a few millimetres of
// its length.
export function chainIsTaut(pathLength: number, length: number): boolean {
  return length - pathLength < TAUT_SLACK;
}

// The point at arc `s` along the pins, linearly between them.
function pointAtArc(pins: readonly DrapePin[], s: number): Vec2 {
  for (let k = 0; k + 1 < pins.length; k++) {
    const a = pins[k]!;
    const b = pins[k + 1]!;
    if (s <= b.arc || k + 2 === pins.length) {
      const span = b.arc - a.arc;
      const t = span > 0 ? Math.min(1, Math.max(0, (s - a.arc) / span)) : 0;
      return a.at.lerp(b.at, t);
    }
  }
  return pins[0]?.at ?? Vec2.ZERO;
}
