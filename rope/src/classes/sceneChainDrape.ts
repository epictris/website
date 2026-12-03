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
// ALWAYS THE CHAIN'S LENGTH: a scene chain never grows or shrinks, so neither
// does its drawing (Tris, 2026-12-03). Every link of the drape is held at its
// share of the length both ways, solved exactly (`project`), and the only
// stretch it shows is the sim's own: a run the sim pulls a hair past its
// length is drawn straight between its pins.
//
// CHEAP BY CONSTRUCTION, because every authored chain in a level has one:
// the nodes are flat arrays (no vector allocated per node per step), and a
// drape with nothing to do does nothing - one whose chain the sim has asleep
// and no ring holds, and that has itself come to rest, is not stepped at all
// (`SceneChain.stepDrape`), and a taut one lying on its line is set there
// rather than solved.

import { Vec2 } from "../engine/vec2";

// One node per this much chain, metres: fine enough that the rope reads as a
// curve.
const DRAPE_SPACING = 0.04;
const MIN_NODES = 8;
const MAX_NODES = 96;
// The projection onto the chain's length (`project`): Newton steps a step at
// most, and the residual it stops at, metres. A hanging chain is on its
// length in three or four; a ring moving it, four to seven.
const PROJECT_STEPS = 64;
const PROJECT_TOLERANCE = 1e-7;
// Halvings of a Newton step before the projection gives up for the step.
const LINE_SEARCH_TRIES = 10;
// The -e on the pulls' rows of the projection's system (`newtonStep`), against
// the particles' unit mass: it makes the system quasi-definite, and keeps it
// finite where a chain pulled straight between two held particles is
// singular (uniform tension moves nothing).
const PROJECT_EPSILON = 1e-9;
// A stretch of chain between two pins the sim holds within this of its length
// is drawn straight, metres. It is a taut string: a near-straight line is a
// singular point of the projection, which crawled toward it (0.07 mm off
// after 200 Newton steps on 99f's 3.1 m run to the ring), and the sag it
// gives up is under a centimetre on a run of metres.
const TAUT_STRETCH = 1e-4;
// A node this close along the chain to a pin is the pin, metres: a link of no
// length has no direction to hold it by.
const ON_PIN = 1e-6;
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
  private length = 0;
  // The largest distance a node moved in the last step: zero is rest.
  private motion = Infinity;
  // The pins within the chain - its wrap points and the ring - as the drawn
  // path's own vertices: each after node `after` (the last node at or before
  // its arc), where it stands this step and stood the last.
  private pins: { after: number; x: number; y: number; fx: number; fy: number }[] = [];
  // The chain as one row of particles for the projection: the nodes with the
  // pins between them, each particle's weight (0: held) and each link's rest
  // length. Grown as needed and kept, so a step allocates nothing.
  private qx = new Float64Array(0);
  private qy = new Float64Array(0);
  private qw = new Float64Array(0);
  private qNode = new Int32Array(0);
  private qRest = new Float64Array(0);
  // Per particle: where the projection began (s), a Newton step's move (dq)
  // and the optimality residual (g). Per link: its pull (lam, warm from the
  // last step while there are `lastM` particles), a step's change to it
  // (dlam) and its length.
  private sx = new Float64Array(0);
  private sy = new Float64Array(0);
  private dqx = new Float64Array(0);
  private dqy = new Float64Array(0);
  private gx = new Float64Array(0);
  private gy = new Float64Array(0);
  private lam = new Float64Array(0);
  private dlam = new Float64Array(0);
  private len = new Float64Array(0);
  private lastM = -1;
  // The projection's largest residual as last measured, metres.
  private worst = 0;
  private links = new LinkRows();
  private kkt = new BandedLdl();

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
    for (const pin of this.pins) {
      pin.fx = pin.x;
      pin.fy = pin.y;
    }
  }

  // One step of the frame. `pins` in order along the chain, the first at arc
  // 0 and the last at `length`; `path` the sim's own path, for the taut pull.
  step(pins: readonly DrapePin[], length: number, dt: number, taut: boolean, path: readonly Vec2[]): void {
    const n = Math.min(MAX_NODES, Math.max(MIN_NODES, Math.ceil(length / DRAPE_SPACING)));
    if (n !== this.n || Math.abs(length - this.length) > 1e-9) this.lay(pins, length, n);
    this.length = length;
    const { x, y, px, py } = this;
    const seg = length / n;
    this.fx.set(x);
    this.fy.set(y);
    this.placePins(pins, seg);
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
    // The chain's two ends hold their nodes outright; a pin within it is a
    // vertex of the drawn path, held, that the links either side bend at
    // (`placePins`).
    const first = pins[0]!.at;
    const last = pins[pins.length - 1]!.at;
    x[0] = first.x;
    y[0] = first.y;
    x[n] = last.x;
    y[n] = last.y;
    if (taut && this.pullTaut(path, n)) {
      // Lying on its line: set there, no projection to do. The pull moved the
      // ends with the rest; they go back on their anchors.
      x[0] = first.x;
      y[0] = first.y;
      x[n] = last.x;
      y[n] = last.y;
    } else {
      this.project(pins, seg);
    }
    let motion = 0;
    for (let i = 0; i <= n; i++) {
      const dx = x[i]! - this.fx[i]!;
      const dy = y[i]! - this.fy[i]!;
      motion = Math.max(motion, dx * dx + dy * dy);
    }
    this.motion = Math.sqrt(motion);
  }

  // The pins within the chain as vertices of the drawn path, carried from
  // the last step where the same pins are there to carry (by order), else
  // standing still. A pin is a vertex rather than a point held on a straight
  // span between two nodes, which is what it was: a span cannot bend at a
  // point within it, so a chain the sim holds bent there - over a wrap point,
  // or in the V the ring pulls it into - cut the corner, came up short of its
  // end once the run was taut, and the solve, asked for a shape that does not
  // exist, threw it about (`session-99f`).
  private placePins(pins: readonly DrapePin[], seg: number): void {
    const count = Math.max(0, pins.length - 2);
    const carry = count === this.pins.length;
    if (!carry) this.pins = [];
    for (let p = 0; p < count; p++) {
      const pin = pins[p + 1]!;
      const after = Math.min(this.n - 1, Math.max(0, Math.floor(pin.arc / seg)));
      if (carry) {
        const was = this.pins[p]!;
        was.fx = was.x;
        was.fy = was.y;
        was.after = after;
        was.x = pin.at.x;
        was.y = pin.at.y;
      } else {
        this.pins.push({ after, x: pin.at.x, y: pin.at.y, fx: pin.at.x, fy: pin.at.y });
      }
    }
  }

  // The rope onto its length: every link between two particles - nodes and
  // the pins between them - at its rest, the particles moved to the CLOSEST
  // such shape to where gravity and their velocity carried them (the
  // projection step of position-based dynamics, solved exactly) by Newton's
  // method on the Lagrangian (SQP, `newtonStep`). A chain is a row of links
  // each on its two neighbouring particles, so the system is banded and its
  // solve is as long as the rope.
  //
  // Its Hessian carries each pulling link's geometric stiffness - its pull
  // over its length, the stiffness a string under tension has across itself
  // (Tournier et al. 2015, "Stable Constrained Dynamics"; Andrews, Teichmann
  // and Kry 2017). Without it the pull's sideways stiffness is integrated
  // explicitly, and at the links by a hanging chain's ends, where it pulls
  // hardest, it is past the explicit step's limit: a 2.4 m chain hung in a U
  // held a zig-zag of a millimetre there in an exact four-frame cycle, never
  // at rest. Goldenthal et al.'s fast projection (2007), the same steps on the
  // constraints alone, lands near the closest shape and not on it, and showed
  // that cycle; the Hessian on its diagonal alone converged only linearly, 30
  // to 60 steps a frame where the whole of it takes four to seven.
  //
  // It replaced Gauss-Seidel relaxation, 40 passes of link after link, which
  // carries an error one node a pass and so carried nowhere near a long
  // rope's weight to its pins: a chain the ring threaded onto was drawn up to
  // 12% long (66 cm on 5.7 m, `session-99f` f42-60), at rest 3.8% long and 9%
  // at the links under the top pin, and the error fell only as the passes
  // rose (2.6, 0.8, 0.17% hanging at 40, 160, 640 passes,
  // `ring-drape-length`). Long-range attachments, `SlackChain`'s answer, bound
  // only a node's chord from each pin: they held 99f's nearly straight run
  // (0.6%) and not a chain hanging in a U (2.6%).
  //
  // A link holds its length both ways, as a chain's links do: a chain heaps
  // or folds, it never grows or shrinks.
  private project(pins: readonly DrapePin[], seg: number): void {
    const m = this.particles(pins, seg);
    const { qx, qy, sx, sy, lam, links } = this;
    sx.set(qx.subarray(0, m));
    sy.set(qy.subarray(0, m));
    // The links' pulls, warm from the last step when the links are the same.
    if (m !== this.lastM) lam.fill(0, 0, m);
    this.lastM = m;
    links.reset(m - 1);
    this.residual(m);
    for (let iter = 0; iter < PROJECT_STEPS && this.worst >= PROJECT_TOLERANCE; iter++) {
      this.newtonStep(m);
      // Taken whole where it lowers the merit, else halved until it does: far
      // from the answer - a falling chain snapping out to its length - the
      // linearised step overshoots. The merit is the exact l1 penalty, the
      // move's squared length plus each link's error weighted above its pull
      // (Nocedal and Wright, section 18.3), which every step with H positive
      // definite goes down; the residual (C, g) need not, and with an
      // approximate H it rose at any length of the step.
      let penalty = 0;
      for (let l = 0; l + 1 < m; l++) penalty = Math.max(penalty, Math.abs(lam[l]! + this.dlam[l]!));
      penalty = penalty * 1.5 + 1e-6;
      const merit = this.merit(m, penalty);
      let scale = 1;
      let taken = false;
      for (let tries = 0; tries < LINE_SEARCH_TRIES && !taken; tries++) {
        this.moveBy(m, scale);
        const next = this.merit(m, penalty);
        if (next < merit) {
          taken = true;
        } else {
          this.moveBy(m, -scale);
          scale *= 0.5;
        }
      }
      this.residual(m);
      if (!taken) break;
    }
    for (let q = 0; q < m; q++) {
      const i = this.qNode[q]!;
      if (i < 0) continue;
      this.x[i] = qx[q]!;
      this.y[i] = qy[q]!;
    }
  }

  // The links as the particles stand (into `links`: direction and how far
  // over its rest each is), and the optimality residual g = (q - s) + J^T λ of
  // every free particle (into gx, gy); the largest of either into `worst`.
  private residual(m: number): void {
    const { qx, qy, qw, qRest, sx, sy, gx, gy, lam, links } = this;
    let worst = 0;
    for (let q = 0; q < m; q++) {
      gx[q] = qx[q]! - sx[q]!;
      gy[q] = qy[q]! - sy[q]!;
    }
    for (let l = 0; l + 1 < m; l++) {
      const dx = qx[l + 1]! - qx[l]!;
      const dy = qy[l + 1]! - qy[l]!;
      const len = Math.sqrt(dx * dx + dy * dy);
      const c = len - qRest[l]!;
      if ((qw[l] === 0 && qw[l + 1] === 0) || len < 1e-12) {
        links.active[l] = 0;
        lam[l] = 0;
        if (qw[l] !== 0 || qw[l + 1] !== 0) worst = Math.max(worst, Math.abs(c));
        continue;
      }
      const ux = dx / len;
      const uy = dy / len;
      links.active[l] = 1;
      links.set(l, ux, uy, c);
      this.len[l] = len;
      worst = Math.max(worst, Math.abs(c));
      const k = lam[l]!;
      gx[l] = gx[l]! - ux * k;
      gy[l] = gy[l]! - uy * k;
      gx[l + 1] = gx[l + 1]! + ux * k;
      gy[l + 1] = gy[l + 1]! + uy * k;
    }
    for (let q = 0; q < m; q++) {
      if (qw[q] === 0) continue;
      worst = Math.max(worst, Math.abs(gx[q]!), Math.abs(gy[q]!));
    }
    this.worst = worst;
  }

  // One Newton step on the Lagrangian, into dqx, dqy and dlam for `moveBy`:
  //
  //   [ H  J^T ] [dq]     [g]
  //   [ J  -e  ] [dλ] = - [C]
  //
  // H is each free particle's unit mass plus every pulling link's geometric
  // stiffness, its pull over its length across it (lam / len (I - u u^T), on
  // both its particles and, negated, between them); a link pushing (lam < 0)
  // adds none, so H stays positive definite. With the -e on the pulls the
  // matrix is quasi-definite, which has an LDL^T factor in any order
  // (Vanderbei 1995), and taken particle, particle, link along the chain it is
  // banded: a link's row reaches its two particles, a particle's its two
  // links. A held particle is a row of the identity with nothing to move.
  private newtonStep(m: number): void {
    const { qw, gx, gy, lam, dqx, dqy, dlam, links, kkt } = this;
    kkt.reset(3 * m - 1);
    for (let q = 0; q < m; q++) {
      const free = qw[q] !== 0;
      kkt.add(3 * q, 3 * q, 1);
      kkt.add(3 * q + 1, 3 * q + 1, 1);
      kkt.rhs[3 * q] = free ? -gx[q]! : 0;
      kkt.rhs[3 * q + 1] = free ? -gy[q]! : 0;
    }
    for (let l = 0; l + 1 < m; l++) {
      const row = 3 * l + 2;
      if (links.active[l] !== 1) {
        kkt.add(row, row, 1);
        kkt.rhs[row] = 0;
        continue;
      }
      const ux = links.ux[l]!;
      const uy = links.uy[l]!;
      const fa = qw[l] !== 0;
      const fb = qw[l + 1] !== 0;
      const xa = 3 * l;
      const xb = 3 * l + 3;
      if (lam[l]! > 0) {
        const k = lam[l]! / this.len[l]!;
        const gxx = k * (1 - ux * ux);
        const gxy = -k * ux * uy;
        const gyy = k * (1 - uy * uy);
        if (fa) {
          kkt.add(xa, xa, gxx);
          kkt.add(xa + 1, xa, gxy);
          kkt.add(xa + 1, xa + 1, gyy);
        }
        if (fb) {
          kkt.add(xb, xb, gxx);
          kkt.add(xb + 1, xb, gxy);
          kkt.add(xb + 1, xb + 1, gyy);
        }
        if (fa && fb) {
          kkt.add(xb, xa, -gxx);
          kkt.add(xb, xa + 1, -gxy);
          kkt.add(xb + 1, xa, -gxy);
          kkt.add(xb + 1, xa + 1, -gyy);
        }
      }
      if (fa) {
        kkt.add(row, xa, -ux);
        kkt.add(row, xa + 1, -uy);
      }
      if (fb) {
        kkt.add(xb, row, ux);
        kkt.add(xb + 1, row, uy);
      }
      kkt.add(row, row, -PROJECT_EPSILON);
      kkt.rhs[row] = -links.c[l]!;
    }
    kkt.solve();
    for (let q = 0; q < m; q++) {
      dqx[q] = kkt.rhs[3 * q]!;
      dqy[q] = kkt.rhs[3 * q + 1]!;
    }
    for (let l = 0; l + 1 < m; l++) dlam[l] = kkt.rhs[3 * l + 2]!;
  }

  // The l1 merit of where the particles stand: half the squared move of the
  // free ones from where the projection began, and every link's error times
  // `penalty`.
  private merit(m: number, penalty: number): number {
    const { qx, qy, qw, qRest, sx, sy } = this;
    let sum = 0;
    for (let q = 0; q < m; q++) {
      if (qw[q] === 0) continue;
      const dx = qx[q]! - sx[q]!;
      const dy = qy[q]! - sy[q]!;
      sum += 0.5 * (dx * dx + dy * dy);
    }
    for (let l = 0; l + 1 < m; l++) {
      if (qw[l] === 0 && qw[l + 1] === 0) continue;
      const dx = qx[l + 1]! - qx[l]!;
      const dy = qy[l + 1]! - qy[l]!;
      sum += penalty * Math.abs(Math.sqrt(dx * dx + dy * dy) - qRest[l]!);
    }
    return sum;
  }

  // The particles and the pulls moved `scale` of the step `newtonStep` made.
  private moveBy(m: number, scale: number): void {
    const { qx, qy, lam, dqx, dqy, dlam } = this;
    for (let q = 0; q < m; q++) {
      qx[q] = qx[q]! + dqx[q]! * scale;
      qy[q] = qy[q]! + dqy[q]! * scale;
    }
    for (let l = 0; l + 1 < m; l++) lam[l] = lam[l]! + dlam[l]! * scale;
  }

  // The particle row for `project`: the nodes, in order, with each pin after
  // the node before it, held; the ends held; a node on a pin is the pin. Each
  // link's rest is the chain between its two, unless the sim holds the stretch
  // of chain between two pins further apart than its length - its chain is a
  // soft constraint, and a taut run stands a fraction of a millimetre over
  // (99f's 3.1 m run to the ring, 0.1-0.2 mm the whole hold) - when that
  // stretch's links are as long as lays it straight: a drape asked to reach
  // further than it is long has no answer. Returns the particle count.
  private particles(pins: readonly DrapePin[], seg: number): number {
    const { n, x, y } = this;
    const m = n + 1 + this.pins.length;
    if (this.qx.length < m) {
      const size = m * 2;
      this.qx = new Float64Array(size);
      this.qy = new Float64Array(size);
      this.qw = new Float64Array(size);
      this.qNode = new Int32Array(size);
      this.qRest = new Float64Array(size);
      for (const key of ["sx", "sy", "dqx", "dqy", "gx", "gy", "dlam", "len"] as const) this[key] = new Float64Array(size);
      const lam = new Float64Array(size);
      lam.set(this.lam);
      this.lam = lam;
    }
    const { qx, qy, qw, qNode, qRest } = this;
    // Each particle's arc, in qRest until the links are taken from it.
    let q = 0;
    let p = 0;
    for (let i = 0; i <= n; i++) {
      qx[q] = x[i]!;
      qy[q] = y[i]!;
      qw[q] = i === 0 || i === n ? 0 : 1;
      qNode[q] = i;
      qRest[q] = i * seg;
      q++;
      for (; p < this.pins.length && this.pins[p]!.after === i; p++) {
        const pin = this.pins[p]!;
        qx[q] = pin.x;
        qy[q] = pin.y;
        qw[q] = 0;
        qNode[q] = -1;
        qRest[q] = pins[p + 1]!.arc;
        q++;
      }
    }
    // A node within ON_PIN of a pin's arc stands on it.
    for (let k = 0; k + 1 < m; k++) {
      if (Math.abs(qRest[k + 1]! - qRest[k]!) >= ON_PIN) continue;
      const [node, pin] = qNode[k]! >= 0 ? [k, k + 1] : [k + 1, k];
      if (qNode[node]! < 0 || qNode[pin]! >= 0) continue;
      qx[node] = qx[pin]!;
      qy[node] = qy[pin]!;
      qw[node] = 0;
    }
    // Arcs to link lengths.
    for (let k = 0; k + 1 < m; k++) qRest[k] = Math.max(0, qRest[k + 1]! - qRest[k]!);
    // A stretch between two held particles the sim holds taut - further apart
    // than its length, or within TAUT_STRETCH of it - is laid straight between
    // them and held there.
    let from = 0;
    let arc = 0;
    for (let k = 0; k + 1 < m; k++) {
      arc += qRest[k]!;
      if (qw[k + 1] !== 0) continue;
      const cx = qx[k + 1]! - qx[from]!;
      const cy = qy[k + 1]! - qy[from]!;
      const chord = Math.sqrt(cx * cx + cy * cy);
      if (arc > 0 && chord > arc - TAUT_STRETCH) {
        let s = 0;
        for (let l = from; l <= k; l++) {
          qRest[l] = (qRest[l]! * chord) / arc;
          if (l > from) {
            qx[l] = qx[from]! + (cx * s) / chord;
            qy[l] = qy[from]! + (cy * s) / chord;
            qw[l] = 0;
          }
          s += qRest[l]!;
        }
      }
      from = k + 1;
      arc = 0;
    }
    return m;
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
      const p = hungAtArc(pins, (i / n) * length);
      this.x[i] = p.x;
      this.y[i] = p.y;
    }
    this.px = this.x.slice();
    this.py = this.y.slice();
    this.fx = this.x.slice();
    this.fy = this.y.slice();
    this.pins = [];
    this.motion = Infinity;
  }

  // Where `renderPath` puts the pins within the chain: the index of each one's
  // vertex, in order along the chain.
  pinVertices(): number[] {
    return this.pins.map((pin, p) => pin.after + 1 + p);
  }

  // The drape against the render clock: between where the last step left it
  // and where this one has, the pins within the chain as its vertices.
  renderPath(alpha: number): Vec2[] {
    const out: Vec2[] = [];
    let p = 0;
    for (let i = 0; i <= this.n; i++) {
      out.push(new Vec2(this.fx[i]! + (this.x[i]! - this.fx[i]!) * alpha, this.fy[i]! + (this.y[i]! - this.fy[i]!) * alpha));
      for (; p < this.pins.length && this.pins[p]!.after === i; p++) {
        const pin = this.pins[p]!;
        out.push(new Vec2(pin.fx + (pin.x - pin.fx) * alpha, pin.fy + (pin.y - pin.fy) * alpha));
      }
    }
    return out;
  }
}

// Whether a chain is taut, for `step`: its path within a few millimetres of
// its length.
export function chainIsTaut(pathLength: number, length: number): boolean {
  return length - pathLength < TAUT_SLACK;
}

// The point at arc `s` along the pins, hung as a first lay: each stretch
// between two pins on a parabola below their chord as long as the stretch,
// or on the chord where it has no slack. Laid on the chord with slack, every
// link was laid short and in line with the next, which no move along the
// links can lengthen - the projection's system is singular there - and the
// whole rope then dropped its sag in the first frames.
function hungAtArc(pins: readonly DrapePin[], s: number): Vec2 {
  for (let k = 0; k + 1 < pins.length; k++) {
    const a = pins[k]!;
    const b = pins[k + 1]!;
    if (s <= b.arc || k + 2 === pins.length) {
      const span = b.arc - a.arc;
      const t = span > 0 ? Math.min(1, Math.max(0, (s - a.arc) / span)) : 0;
      const chord = a.at.distanceTo(b.at);
      const on = a.at.lerp(b.at, t);
      if (chord < 1e-9 || span <= chord) return on;
      // Across the chord, on its lower side (y is down).
      let nx = -(b.at.y - a.at.y) / chord;
      let ny = (b.at.x - a.at.x) / chord;
      if (ny < 0) {
        nx = -nx;
        ny = -ny;
      }
      const h = sagFor(chord, span);
      const off = 4 * h * t * (1 - t);
      return new Vec2(on.x + nx * off, on.y + ny * off);
    }
  }
  return pins[0]?.at ?? Vec2.ZERO;
}

// The depth of a parabola over `chord` whose arc is `span`, by bisection on
// its length (measured as a polyline of 64 pieces; a first lay needs nothing
// finer).
function sagFor(chord: number, span: number): number {
  const length = (h: number): number => {
    let total = 0;
    let px = 0;
    let py = 0;
    for (let i = 1; i <= 64; i++) {
      const t = i / 64;
      const x = chord * t;
      const y = 4 * h * t * (1 - t);
      total += Math.sqrt((x - px) * (x - px) + (y - py) * (y - py));
      px = x;
      py = y;
    }
    return total;
  };
  let lo = 0;
  let hi = span;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (length(mid) < span) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// Each link of the particle row as it stands: its direction (ux, uy), how far
// over its rest it is (c), and whether it is a row of the projection
// (`active`: not between two held particles, and of some length).
class LinkRows {
  ux = new Float64Array(0);
  uy = new Float64Array(0);
  c = new Float64Array(0);
  active = new Uint8Array(0);

  reset(links: number): void {
    if (this.ux.length < links) {
      const size = links * 2;
      this.ux = new Float64Array(size);
      this.uy = new Float64Array(size);
      this.c = new Float64Array(size);
      this.active = new Uint8Array(size);
    }
    this.active.fill(0, 0, links);
  }

  set(l: number, ux: number, uy: number, c: number): void {
    this.ux[l] = ux;
    this.uy[l] = uy;
    this.c[l] = c;
  }
}

// A symmetric banded system K z = rhs, solved in place by its LDL^T factor:
// the lower band of K (half-bandwidth BAND) is written with `add` and
// becomes L, and `rhs` becomes z. No pivoting: the drape's KKT matrix is
// quasi-definite (`newtonStep`).
const BAND = 4;
class BandedLdl {
  n = 0;
  rhs = new Float64Array(0);
  private k = new Float64Array(0);
  private d = new Float64Array(0);

  reset(n: number): void {
    if (this.rhs.length < n) {
      const size = n * 2;
      this.rhs = new Float64Array(size);
      this.k = new Float64Array(size * (BAND + 1));
      this.d = new Float64Array(size);
    }
    this.n = n;
    this.k.fill(0, 0, n * (BAND + 1));
  }

  // K[i][j] += v, for j in i - BAND .. i.
  add(i: number, j: number, v: number): void {
    this.k[i * (BAND + 1) + (j - i + BAND)] = this.k[i * (BAND + 1) + (j - i + BAND)]! + v;
  }

  solve(): void {
    const { n, k, d, rhs } = this;
    const W = BAND + 1;
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - BAND);
      for (let j = lo; j < i; j++) {
        let sum = k[i * W + (j - i + BAND)]!;
        for (let p = Math.max(lo, j - BAND); p < j; p++) sum -= k[i * W + (p - i + BAND)]! * k[j * W + (p - j + BAND)]! * d[p]!;
        k[i * W + (j - i + BAND)] = sum / d[j]!;
      }
      let di = k[i * W + BAND]!;
      for (let p = lo; p < i; p++) {
        const lip = k[i * W + (p - i + BAND)]!;
        di -= lip * lip * d[p]!;
      }
      d[i] = di;
    }
    // L y = rhs, D w = y, L^T z = w.
    for (let i = 0; i < n; i++) {
      let sum = rhs[i]!;
      for (let p = Math.max(0, i - BAND); p < i; p++) sum -= k[i * W + (p - i + BAND)]! * rhs[p]!;
      rhs[i] = sum;
    }
    for (let i = 0; i < n; i++) rhs[i] = rhs[i]! / d[i]!;
    for (let i = n - 1; i >= 0; i--) {
      let sum = rhs[i]!;
      for (let p = i + 1; p <= Math.min(n - 1, i + BAND); p++) sum -= k[p * W + (i - p + BAND)]! * rhs[p]!;
      rhs[i] = sum;
    }
  }
}
