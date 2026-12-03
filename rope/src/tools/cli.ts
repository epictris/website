// Headless CLI for replay/playtest tooling. Run with bun:
//   bun run src/tools/cli.ts play      playtests/retract.json
//   bun run src/tools/cli.ts diverge   bundle.json [--body ID] [--tolerance T]
//   bun run src/tools/cli.ts replay    bundle.json
//   bun run src/tools/cli.ts dump      bundle.json [--from A] [--to B] [--every N]
//   bun run src/tools/cli.ts query     bundle.json [--frame N | --from A --to B]
//                                      [--every K] [--body ID] [--json]
//   bun run src/tools/cli.ts continue  bundle.json [--from N] [--hold left,jump|deploy]
//                                      [--aim X,Y | --whirl P] [--frames M] [--every K]
//                                      [--trace out.jsonl]
//   bun run src/tools/cli.ts record    [<level>] script.json [--out session.json]
//   bun run src/tools/cli.ts rig       spec.json [--series] [--save playtests/foo.json]
//   bun run src/tools/cli.ts ab        <bundle|dir>... [--ref REV] [--metrics a,b] [--json]
//   bun run src/tools/cli.ts compare   bundle.json --frame N --ref <rev> [--frames M]
//                                      [--json]
//   bun run src/tools/cli.ts settle    bundle.json [--from N] [--frames M] [--every K]
//   bun run src/tools/cli.ts scan      bundle.json | --all   [--top K] [--json]
//   bun run src/tools/cli.ts trace     bundle.json [--from A] [--to B] [--body ID]
//                                      [--solve] [--out t.jsonl]
//   bun run src/tools/cli.ts render    bundle.json [--frame N] [--out file.svg]
//   bun run src/tools/cli.ts shot      bundle.json [--frame N] [--zoom Z] [--3d]
//                                      [--at X,Y] [--out f.png] [--allow-errors]
//   bun run src/tools/cli.ts shot      bundle.json --frames A..B [--every K] [--3d]
//   bun run src/tools/cli.ts shot      bundle.json --dump A..B   (chain state per frame, as JSON lines)
//   bun run src/tools/cli.ts shot      --view capture.json   (an F4 view capture)
//   bun run src/tools/cli.ts shot      --diff a.png b.png [--out diff.png]
//   bun run src/tools/cli.ts chainpath bundle.json [--from A] [--to B] [--every N]
//   bun run src/tools/cli.ts fork      bundle.json --frame N [--frames M] [--out prefix]
//   bun run src/tools/cli.ts bundles   [dir]        (default playtests/bundles)
//   bun run src/tools/cli.ts pull      [--all] [--url U]   (production runs -> playtests/prod/)
//   bun run src/tools/cli.ts playtest  (the production store's cases)
//   bun run src/tools/cli.ts restamp   [dir] [--write]
//   bun run src/tools/cli.ts selftest
//   bun run src/tools/cli.ts clicks    bundle.json [--all] [--evdev log] [--wayland log]   (the DOM button story beside the frames)
//   bun run src/tools/cli.ts corners
//   bun run src/tools/cli.ts decompose
//   bun run src/tools/cli.ts dmath     [--write]   (the deterministic libm: bit-exact vectors + source scan)
//   bun run src/tools/cli.ts contacts
//   bun run src/tools/cli.ts bridges
//   bun run src/tools/cli.ts perf      bundle.json [--from A] [--to B] [--every N]
//   bun run src/tools/cli.ts spring
//   bun run src/tools/cli.ts movers
//   bun run src/tools/cli.ts vines
//   bun run src/tools/cli.ts belts
//   bun run src/tools/cli.ts render3d
//   bun run src/tools/cli.ts camera    [--ride bundle.json [--from N] [--table]]
//
// Exit codes: 0 = pass/healthy, 1 = failure/violation, 2 = usage error.
// (replay: 2 = diverged-but-healthy, 3 = invariant violated.)

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { LEVELS } from "../level/registry";
import { bodyNodePaths } from "../level/buildBodies";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { gunzipSync, gzipSync } from "node:zlib";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PhysTrace } from "../engine/physTrace";
// Type-only, and that matters: the VALUE import below is dynamic because `cli
// compare` copies this tooling into a worktree of an OLD revision whose engine
// has never heard of `phaseTrace`. A type import is erased before it runs, so it
// costs that worktree nothing.
import type { PhaseRecord } from "../engine/phaseTrace";
import { runScript, type PlaytestScript } from "../sim/playtest";
import { recordScript, type RecordStamp } from "../sim/record";
import { CHECKPOINT_EVERY, DENSE_WINDOW_FRAMES, RunRecording } from "../sim/runRecording";
import {
  DIVERGENCE_TOLERANCE,
  divergenceSummary,
  levelFromRecording,
  recordedOnGrapple,
  replayRecording,
} from "../sim/replay";
import { frameView, type BodyView, type FrameView } from "../sim/query";
import { notable, scanRecording } from "../sim/scan";
import { compareFrame, diffCompareFrames, type CompareFrame } from "../sim/compare";
import { runRig, type RigSpec } from "../sim/rig";
import {
  bundleMetrics,
  METRIC_COLUMNS,
  metricValue,
  type BundleMetrics,
  type MetricKey,
} from "../sim/metrics";
import { treeStamp, type TreeStamp } from "../sim/treeStamp";
import { selfReplayLine, verifySelfReplay } from "../sim/selfReplay";
import { renderFrameSVG } from "../sim/svgFrame";
import { BallLevel } from "../level/ballLevel";
import { RigidBody2D } from "../engine/body";
import { Vec2 } from "../engine/vec2";
import { PIXELS_PER_METER } from "../engine/units";
import { findChromium, grab, holdProcessGroup, PageNotReady, type PageLogEntry } from "./shotRunner";
import { VIEW_HEIGHT, VIEW_WIDTH } from "../render/viewport";
import type { ViewCapture } from "../render3d/viewCapture";
import {
  ACTIONS,
  checkBallInvariants,
  digestBall,
  digestsByFrame,
  EnergyMonitor,
  RollMonitor,
  TunnelMonitor,
  recordingDeserializer,
  kineticEnergy,
  type ChainDigest,
  type Digest,
  type DigestFieldDelta,
  type Recording,
  type Violation,
  type WorldDigest,
} from "../sim/trace";

const [, , cmd, arg, ...rest] = process.argv;

// Where bundles live: the committed regression corpus first, then the local
// scratch dir (gitignored, and absent in a fresh clone).
export const BUNDLE_DIRS = ["playtests/regressions", "playtests/bundles"];
// Where `cli pull` puts production runs (gitignored). Scanned by `scan --all`,
// never by `bundles`: the suite must not depend on what friends played last week.
export const PROD_DIR = "playtests/prod";

function fail(msg: string, code = 2): never {
  console.error(msg);
  process.exit(code);
}

// --flag value parsing for the commands that take options.
function opts(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) out[a.slice(2)] = args[i + 1] && !args[i + 1]!.startsWith("--") ? args[++i]! : "true";
  }
  return out;
}

// The bare arguments, with every `--flag value` pair removed — a flag's VALUE is
// not a positional, and reading it as one turned `--out foo.json` into a file
// the command then tried to read.
function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      out.push(a);
      continue;
    }
    if (args[i + 1] && !args[i + 1]!.startsWith("--")) i++;
  }
  return out;
}

// Bundles replay from frame 0 by design, so a committed one is committed whole;
// `.json.gz` is accepted transparently so the regression corpus can be stored
// compressed rather than trimmed (a trimmed bundle is a different bug).
function loadRecording(file: string): Recording {
  const raw = readFileSync(file);
  const text = file.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  return JSON.parse(text) as Recording;
}

function isBundleFile(f: string): boolean {
  return f.endsWith(".json") || f.endsWith(".json.gz");
}

function heldActions(h: number): string {
  const held = ACTIONS.filter((_, i) => h & (1 << i));
  return held.length ? held.join("+") : "-";
}

function digestRow(d: Digest, held: string): string {
  return (
    `f${String(d.frame).padStart(4)} ` +
    `px=${d.px.toFixed(1).padStart(8)} py=${d.py.toFixed(1).padStart(8)} ` +
    `vx=${d.vx.toFixed(1).padStart(7)} vy=${d.vy.toFixed(1).padStart(7)} ` +
    `${d.state.padEnd(15)} ${held}`
  );
}

// The chain phase's decisions as one line, shared by `cli query` and `cli dump`
// so the two never drift into describing the same frame differently.
//
// `aimSpin`/`refund` are the pair that make a wound-tight frame readable at all:
// a chain that refuses the whole turn leaves the ball's angular velocity at
// exactly zero, so "the steering asked for 38 rad/s and got 0.63 rad of it
// back" is a sentence no other column can say.
function chainPhaseLine(c: {
  aimSpin: number;
  unwindRefund: number;
  geometryPush: number;
  winchBudget: number;
  anchorBody: number | null;
}): string {
  return (
    `aimSpin=${c.aimSpin.toFixed(3).padStart(8)} refund=${c.unwindRefund.toFixed(4).padStart(7)} ` +
    `push=${(c.geometryPush * 1000).toFixed(2).padStart(7)}mm ` +
    `winch=${c.winchBudget.toFixed(3).padStart(7)} ` +
    `anchor=${c.anchorBody === null ? "hook" : `body#${c.anchorBody}`}`
  );
}

function printViolations(violations: Violation[], max = 20): void {
  for (const v of violations.slice(0, max)) console.log(`  VIOLATION f${v.frame} ${v.kind}: ${v.detail}`);
  if (violations.length > max) console.log(`  … ${violations.length - max} more violations`);
}

// Human-readable divergence summary. Behavioural drift is the real signal;
// bit-exact mismatch on a settled body is float noise and is reported as such,
// not as "diverged", so it stops reading like a regression.
function divergenceLine(r: {
  divergedAtFrame: number | null;
  divergedByStateFork: boolean | null;
  bitDivergedAtFrame: number | null;
  maxDrift: number;
}): string {
  const drift = `maxDrift=${(r.maxDrift * 100).toFixed(2)}px`;
  if (r.divergedAtFrame !== null) {
    return r.divergedByStateFork
      ? `behaviour forked @f${r.divergedAtFrame} (different state branch; ${drift} where states agree)`
      : `drifted @f${r.divergedAtFrame} (${drift})`;
  }
  if (r.bitDivergedAtFrame !== null) return `bit-identical behaviour (${drift} float noise @f${r.bitDivergedAtFrame}+)`;
  return `bit-exact match with recording`;
}

// The same summary for the rest of the scene, and it names the body: a
// regression in scenery has to read as loudly as one in the avatar, which is
// exactly what an avatar-only digest could not do (session-298f).
// Null when the bundle predates `worldDigests` — there is nothing to compare.
function worldDivergenceLine(r: {
  worldDivergedAtFrame: number | null;
  worldDivergedName: string | null;
  worldBitDivergedAtFrame: number | null;
  worldMaxDrift: number;
  worldMaxDriftName: string | null;
  worldComparedFrames: number;
  framesRun: number;
}): string | null {
  if (r.worldComparedFrames === 0) return null;
  const drift = `maxDrift=${(r.worldMaxDrift * 100).toFixed(2)}px${
    r.worldMaxDriftName ? ` on ${r.worldMaxDriftName}` : ""
  }`;
  // What the verdict covers, when it is not every frame: a bundle keeps every
  // frame's world digest only for its last thirty seconds and one a second
  // before that (`sim/runRecording.ts`), and production runs one a second.
  const covered =
    r.worldComparedFrames < r.framesRun ? ` (${r.worldComparedFrames} of ${r.framesRun} frames recorded)` : "";
  if (r.worldDivergedAtFrame !== null) {
    return `world: ${r.worldDivergedName} drifted @f${r.worldDivergedAtFrame} (${drift})${covered}`;
  }
  if (r.worldBitDivergedAtFrame !== null) {
    return `world: bit-identical behaviour (${drift} float noise @f${r.worldBitDivergedAtFrame}+)${covered}`;
  }
  return `world: bit-exact match with recording${covered}`;
}


function cmdPlay(file: string): void {
  const script = JSON.parse(readFileSync(file, "utf8")) as PlaytestScript;
  const r = runScript(script);
  console.log(`[play] ${file} — level=${r.level} frames=${r.framesRun}`);
  for (const a of r.assertResults) console.log(`  ${a.ok ? "PASS" : "FAIL"}  ${a.description}`);
  printViolations(r.violations);
  console.log(r.passed ? "RESULT: PASS" : "RESULT: FAIL");
  process.exit(r.passed ? 0 : 1);
}

function cmdReplay(file: string): void {
  const rec = loadRecording(file);
  const r = replayRecording(rec);
  console.log(`[replay] ${file} — level=${r.level} frames=${r.framesRun}${rec.git ? ` recorded@${rec.git}` : ""}`);
  printTreeStamp(rec);
  printSelfReplay(rec);
  console.log("  " + divergenceLine(r));
  const world = worldDivergenceLine(r);
  if (world) console.log("  " + world);
  // The first DIFFERENCE, which is not the same thing as the first drift: it is
  // usually earlier and usually on a field no distance can see (`cli diverge`).
  const firstDiff = divergenceSummary(r.divergences);
  if (firstDiff) console.log("  " + firstDiff + "  — `cli diverge` for the field list and the phase");
  printViolations(r.violations);
  // exit 0 healthy, 2 diverged-but-healthy (fix working), 3 invariant violated.
  const code = r.violations.length > 0 ? 3 : r.divergedAtFrame !== null ? 2 : 0;
  console.log(`RESULT: ${code === 0 ? "HEALTHY" : code === 2 ? "DIVERGED (healthy)" : "VIOLATIONS"}`);
  process.exit(code);
}

// Digest + input table for a bundle — replays with current physics so the
// rows reflect what the sim does *now* (recorded digests may be stale).
function cmdDump(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const r = replayRecording(rec);
  // Digests are one per simulated frame, from frame 1: `--from 0` is the
  // natural way to ask for the whole run and used to index the row before the
  // first and crash on it.
  const from = Math.max(1, Number(o.from ?? 1));
  const to = Number(o.to ?? r.digests.length);
  const every = Number(o.every ?? 4);
  console.log(`[dump] ${file} — level=${r.level} frames=${r.framesRun} (current physics)`);
  printTreeStamp(rec);
  console.log("  " + divergenceLine(r));
  const world = worldDivergenceLine(r);
  if (world) console.log("  " + world);
  const firstDiff = divergenceSummary(r.divergences);
  if (firstDiff) console.log("  " + firstDiff);
  for (let i = from - 1; i < Math.min(to, r.digests.length); i += every) {
    // The avatar is build index 0 in both drivers (`Level` and `BallLevel` add
    // it before any scene geometry), so its strongest contact rides the digest
    // row it belongs to: "was it touching, and how hard" is asked of every frame
    // a dump is read for, and the pose alone cannot say.
    const avatar = r.worldDigests[i]?.bodies.find((b) => b.id === 0);
    console.log(
      "  " +
        digestRow(r.digests[i]!, heldActions(rec.frames[i]?.h ?? 0)) +
        (avatar?.contactWith != null
          ? ` touch=body#${avatar.contactWith} Pn=${(avatar.contactPn ?? 0).toFixed(2)}`
          : ""),
    );
    // The chain phase's own columns under the digest row, on the frames that
    // have a chain at all: this is the hammer, the pump and the stall read
    // straight off a bundle rather than re-derived by re-simulating it.
    const chain = r.worldDigests[i]?.chain;
    if (chain) console.log("        " + chainDigestLine(chain));
  }
  printViolations(r.violations);
  process.exit(0);
}

// The `ChainDigest` half of a dump row. Same quantities as `chainPhaseLine`,
// plus the lease and the stall, which the digest carries and `cli query`'s chain
// line prints separately.
function chainDigestLine(c: ChainDigest): string {
  return (
    `slack=${c.blockedSlack.toFixed(4).padStart(7)} ` +
    `stalled=${(c.stalled ?? 0).toFixed(4).padStart(7)} ` +
    chainPhaseLine({
      aimSpin: c.aimSpin ?? 0,
      unwindRefund: c.unwindRefund ?? 0,
      geometryPush: c.geometryPush ?? 0,
      winchBudget: c.winchBudget ?? 0,
      anchorBody: c.anchorBody ?? null,
    }) +
    // Recorded since 2026-09-16; a bundle from before has no opinion about it.
    (c.braced === undefined ? "" : ` braced=${c.braced}`)
  );
}

// ---- cli diverge -----------------------------------------------------------
// Where a bundle's replay first leaves its recording, on which field, by how
// much, and in which phase of that frame.
//
// `cli replay` answers "drifted @f98 (maxDrift=257px)", which is a statement
// about the avatar's POSITION several frames after the fact. On 2026-09-04 the
// actual first difference in `session-154f` was `chain.blockedSlack` at f90 -
// exactly one lease instalment, 8.33 mm, eight frames earlier and not a body at
// all - and finding it took three throwaway scripts. This is that comparison,
// standing.
async function cmdDiverge(file: string, o: Record<string, string>): Promise<void> {
  const rec = loadRecording(file);
  const tolerance = Number(o.tolerance ?? DIVERGENCE_TOLERANCE);
  const bodyFilter = o.body === undefined ? null : Number(o.body);
  const r = replayRecording(rec, {
    divergenceTolerance: tolerance,
    divergenceField:
      bodyFilter === null ? undefined : (name) => name.startsWith(`body#${bodyFilter}.`),
  });
  console.log(
    `[diverge] ${file} — level=${r.level} frames=${r.framesRun}` +
      `${rec.git ? ` recorded@${rec.git}` : ""} tolerance=${tolerance.toExponential(1)}` +
      (bodyFilter === null ? "" : ` body=${bodyFilter}`),
  );
  printTreeStamp(rec);

  if (!rec.worldDigests?.length) {
    // The honest answer, not a green one: without world digests there is nothing
    // to compare but the avatar, and a chain-phase or scenery difference is
    // simply outside what this bundle recorded.
    console.log("  no worldDigests in this bundle — comparing the AVATAR digest only");
    const first = firstAvatarDifference(rec, r.digests, tolerance);
    if (!first) {
      console.log("  avatar digest: no difference");
      process.exit(0);
    }
    console.log(`  first difference @f${first.frame}`);
    printDeltas(first.fields);
    process.exit(1);
  }

  if (r.divergences.length === 0) {
    console.log(`  no divergence: every field of every frame within ${tolerance.toExponential(1)}`);
    process.exit(0);
  }

  const first = r.divergences[0]!;
  console.log(`  first difference @f${first.frame}`);
  printDeltas(first.fields);
  // The five frames after it, whether or not they differ: one lease instalment
  // that is repaid next frame and one that is re-earned every frame look
  // identical at the frame they appear on, and only these tell them apart.
  for (const d of r.divergences.slice(1)) {
    console.log(`  f${d.frame}${d.fields.length === 0 ? "  (back in agreement)" : ""}`);
    printDeltas(d.fields);
  }

  // Which phase WROTE the difference. The frame before it as well as the frame
  // itself, because a phase that leaves two runs in different states does so at
  // the END of its frame and the difference is only READ at the start of the
  // next one.
  const bodies = bodiesNamedBy(first.fields, r.worldDigests[first.frame - 1] ?? null);
  console.log(
    `  phase trace f${Math.max(1, first.frame - 1)}..${first.frame} ` +
      `body=${[...bodies].join(",") || "all"}`,
  );
  const records = await collectPhaseTrace(
    rec,
    Math.max(1, first.frame - 1),
    first.frame,
    bodies.size > 0 ? bodies : null,
  );
  printPhaseRecords(records, "    ", o.solve !== undefined);
  process.exit(1);
}

function printDeltas(fields: DigestFieldDelta[]): void {
  const sorted = [...fields].sort((a, b) => b.delta - a.delta);
  for (const f of sorted) {
    const num = (v: number | null): string => (v === null ? "-" : v.toExponential(6));
    console.log(
      `    ${f.name.padEnd(24)} recorded=${num(f.recorded).padStart(14)} ` +
        `replayed=${num(f.replayed).padStart(14)} Δ=${f.delta.toExponential(3)}`,
    );
  }
}

// The bodies a phase trace should watch: the ones the differing fields name,
// plus the two the CHAIN's fields belong to - the avatar that carries it and the
// body its far end sits on. A chain field is written by a phase acting on those,
// and watching neither of them is watching nothing.
function bodiesNamedBy(fields: DigestFieldDelta[], world: WorldDigest | null): Set<number> {
  const out = new Set<number>();
  let chainDiffered = false;
  for (const f of fields) {
    const m = /^body#(\d+)/.exec(f.name);
    if (m) out.add(Number(m[1]));
    else if (f.name.startsWith("chain")) chainDiffered = true;
  }
  if (chainDiffered) {
    out.add(0);
    const anchor = world?.chain?.anchorBody;
    if (anchor != null) out.add(anchor);
  }
  return out;
}

// The avatar-only fallback, for a bundle recorded before world digests existed.
// The same shape of answer over the seven fields such a bundle does carry.
function firstAvatarDifference(
  rec: Recording,
  replayed: Digest[],
  tolerance: number,
): { frame: number; fields: DigestFieldDelta[] } | null {
  const fields = ["px", "py", "rot", "vx", "vy", "ropeLen", "maxRope"] as const;
  const recordedAt = digestsByFrame(rec.digests);
  for (let i = 0; i < replayed.length; i++) {
    const a = recordedAt(i + 1);
    const b = replayed[i];
    if (!a || !b) continue;
    const out: DigestFieldDelta[] = [];
    if (a.state !== b.state) {
      out.push({ name: "state", recorded: null, replayed: null, delta: Infinity });
    }
    for (const f of fields) {
      const x = a[f];
      const y = b[f];
      if (x === null || y === null) {
        if (x !== y) out.push({ name: f, recorded: x, replayed: y, delta: Infinity });
        continue;
      }
      const delta = Math.abs(y - x);
      if (!(delta <= tolerance)) out.push({ name: f, recorded: x, replayed: y, delta });
    }
    if (out.length > 0) return { frame: i + 1, fields: out };
  }
  return null;
}

// Replay a bundle up to --from, then take over with --hold input fed through
// the same deserializer (correct pressed/released edges relative to the
// recording), checking invariants + the stuck detector throughout.
function cmdContinue(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const from = Math.min(Number(o.from ?? rec.frames.length), rec.frames.length);
  const frames = Number(o.frames ?? 120);
  const every = Number(o.every ?? 3);
  const holdNames = (o.hold ?? "").split(",").filter(Boolean);
  // The ball controller's actions are the same FrameInput fields under its own
  // names (aim→mouse, deploy→fire, restart→jump), so both controllers are driven
  // through one table rather than through two input paths that could disagree.
  const NAME_TO_BIT: Record<string, number> = {
    left: 1 << 0,
    right: 1 << 1,
    jump: 1 << 2,
    restart: 1 << 2,
    retract: 1 << 3,
    extend: 1 << 4,
    fire: 1 << 5,
    deploy: 1 << 5,
  };
  let heldBits = 0;
  for (const n of holdNames) {
    if (!(n in NAME_TO_BIT)) fail(`unknown --hold action: ${n} (${Object.keys(NAME_TO_BIT).join("|")})`);
    heldBits |= NAME_TO_BIT[n]!;
  }
  // Where the ball is told to aim, in metres, or "at itself" (= not aiming),
  // which is what an unspecified aim has to mean rather than a steer toward the
  // origin.
  const aim = o.aim ? o.aim.split(",").map(Number) : null;
  if (aim && (aim.length !== 2 || aim.some(Number.isNaN))) fail("--aim takes x,y in metres");
  // Or circling the ball: `--whirl P` is the aim one revolution every P frames,
  // starting where the loop points and leading it round, negative P the other
  // way - the wind-up, driven the way `cli rig` drives it, for continuing a
  // recording into the wind the player was asking for. A fixed `--aim` cannot
  // wind: proportional steering reaches a fixed bearing and stops turning.
  const whirl = o.whirl === undefined ? 0 : Number(o.whirl);
  if (o.whirl !== undefined && (!Number.isFinite(whirl) || whirl === 0)) fail("--whirl takes frames per revolution, non-zero");

  const ball = levelFromRecording(rec);
  const level = ball;
  const de = recordingDeserializer(rec);
  const energy = new EnergyMonitor();
  const roll = new RollMonitor();
  const tunnel = new TunnelMonitor();
  const violations: Violation[] = [];

  for (let i = 0; i < from; i++) level.physicsProcess(de(rec.frames[i]!), 1 / 60);

  if (o.trace) {
    PhysTrace.reset();
    PhysTrace.enabled = true;
  }

  console.log(
    `[continue] ${file} — level=${rec.level} from=f${from} hold=${holdNames.join("+") || "-"}` +
      `${whirl ? ` whirl=${whirl}f/rev` : ""} frames=${frames}`,
  );
  printTreeStamp(rec);
  const whirlFrom = whirl ? ball.ball.loopDirection.angle() : 0;
  for (let i = 0; i < frames; i++) {
    const pos = ball.ball.globalPosition;
    const bearing = whirlFrom + (2 * Math.PI * i) / whirl;
    const aimAt = whirl
      ? pos.add(new Vec2(Math.cos(bearing), Math.sin(bearing)).mul(5))
      : aim
        ? new Vec2(aim[0]!, aim[1]!)
        : pos;
    const input = de({ h: heldBits, mx: aimAt.x, my: aimAt.y });
    level.physicsProcess(input, 1 / 60);
    const d = digestBall(ball);
    violations.push(...checkBallInvariants(ball));
    const ev = energy.push(ball, input);
    if (ev) violations.push(ev);
    const rv = roll.push(ball);
    if (rv) violations.push(rv);
    const tv = tunnel.push(ball);
    if (tv) violations.push(tv);
    if (i % every === 0) console.log("  " + digestRow(d, heldActions(heldBits)));
  }

  if (o.trace) {
    writeFileSync(o.trace, PhysTrace.lines.join("\n") + "\n");
    console.log(`  trace: ${PhysTrace.lines.length} records → ${o.trace}`);
    PhysTrace.enabled = false;
  }
  printViolations(violations);
  console.log(violations.length === 0 ? "RESULT: HEALTHY" : "RESULT: VIOLATIONS");
  process.exit(violations.length === 0 ? 0 : 1);
}

// Re-simulate a bundle up to --frame and write an SVG snapshot of the scene
// (bodies + chain wrap path + avatar). Makes geometric glitches visible without
// a browser. Defaults to the last frame; --out defaults to <bundle>.f<N>.svg.
function cmdRender(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  const target = Math.min(Number(o.frame ?? rec.frames.length), rec.frames.length);
  for (let i = 0; i < target; i++) level.physicsProcess(de(rec.frames[i]!), 1 / 60);
  const svg = renderFrameSVG(level);
  const out = o.out ?? `${file.replace(/\.json$/, "")}.f${target}.svg`;
  writeFileSync(out, svg);
  console.log(`[render] ${file} @f${target} → ${out}`);
  process.exit(0);
}

// Compact one-line state of the ball and its chain at the current frame, for
// the A/B fork trace: deploy phase (HOOK flying / tip dangling / anch
// anchored), chain end body, path length and ball speed.
function forkStateLine(level: BallLevel): string {
  const b = level.ball;
  const c = b.chain;
  const phase = b.hookInFlight ? "HOOK" : b.chainTip ? "tip " : c ? "anch" : "----";
  const end = c ? c.end.contact.obj.constructor.name.replace("Body2D", "") : "-";
  const len = c ? (c.getCurrentLength() * PIXELS_PER_METER).toFixed(0) : "-";
  const spd = (b.linearVelocity.length() * PIXELS_PER_METER).toFixed(0);
  return `${phase} end=${end.padEnd(8)} len=${len.padStart(4)} ballSpd=${spd.padStart(5)}px/s`;
}

// A/B fork: re-simulate a bundle to --frame (the frame just before an issue),
// then continue on the recorded inputs and print a compact state trace across
// the window, plus before/after SVGs. Because the sim is deterministic and a fix
// only bites at the issue frame, running this on two git checkouts (old ref vs
// current working tree — see scripts/abtest.sh) reproduces the SAME pre-issue
// state in both, so the diff of the two traces IS the fix's effect. Sidesteps
// the "recorded tail diverges after the fix" problem that makes plain replay
// useless for confirming a change landed.
function cmdFork(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  const total = rec.frames.length;
  const forkAt = Math.min(Number(o.frame ?? total), total);
  const window = Number(o.frames ?? 24);
  const pre = Math.max(0, forkAt - 3);
  const post = Math.min(total, forkAt + window);
  const outPrefix = o.out ?? `${file.replace(/\.json$/, "")}.fork`;

  console.log(`[fork] ${file}${rec.git ? ` recorded@${rec.git}` : ""} — forkAt=f${forkAt} window=${window}`);
  printTreeStamp(rec);
  for (let i = 0; i < post; i++) {
    level.physicsProcess(de(rec.frames[i]!), 1 / 60);
    const n = i + 1;
    if (n === forkAt) {
      writeFileSync(`${outPrefix}.before.svg`, renderFrameSVG(level));
    }
    if (n >= pre) {
      const mark = n === forkAt ? " ◀ fork" : "";
      console.log(`  f${String(n).padStart(4)} ${forkStateLine(level)}${mark}`);
    }
  }
  writeFileSync(`${outPrefix}.after.svg`, renderFrameSVG(level));
  console.log(`  SVGs: ${outPrefix}.before.svg  ${outPrefix}.after.svg`);
  process.exit(0);
}

// Re-simulate a bundle and print the full sim view at a frame (or over a range),
// as a human table or as JSONL.
//
// This is the standing form of the most-rebuilt probe there is: "what is the
// ball's angular velocity at f314", "how deep is it in that polygon at f1474",
// "what is the chain's length made of at f455" were each answered by editing
// `cli.ts` or writing a scratch script, once per session, and thrown away every
// time. `--json` is the contract - stable keys, metres and rad/s - so a question
// that needs arithmetic is a `jq` away rather than a code change.
function cmdQuery(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  const total = rec.frames.length;
  const single = o.frame !== undefined;
  const from = single ? Number(o.frame) : Number(o.from ?? 1);
  const to = single ? Number(o.frame) : Number(o.to ?? total);
  const every = Number(o.every ?? 1);
  const bodyFilter = o.body === undefined ? null : Number(o.body);
  const json = o.json !== undefined;
  const last = Math.min(to, total);
  if (!json) {
    console.log(`[query] ${file} — level=${rec.level} frames=${total} (current physics)`);
    printTreeStamp(rec);
  }

  for (let i = 0; i < last; i++) {
    level.physicsProcess(de(rec.frames[i]!), 1 / 60);
    const n = i + 1;
    if (n < from || (n - from) % every !== 0) continue;
    const view = frameView(level);
    const bodies = bodyFilter === null ? view.bodies : view.bodies.filter((b) => b.id === bodyFilter);
    if (json) {
      console.log(JSON.stringify({ ...view, bodies }));
      continue;
    }
    printFrameView(view, bodies);
  }
  process.exit(0);
}

// The human form of a FrameView. Deliberately a separate rendering from the JSON
// rather than a formatted-string field inside it: a number that has been through
// `toFixed` is a number a script cannot use.
function printFrameView(view: FrameView, bodies: BodyView[]): void {
  const a = view.avatar;
  console.log(
    `  f${String(view.frame).padStart(4)} avatar pos=(${a.px.toFixed(3)},${a.py.toFixed(3)}) ` +
      `vel=(${a.vx.toFixed(3)},${a.vy.toFixed(3)}) |v|=${a.speed.toFixed(3)} ` +
      `rot=${a.rot.toFixed(3)} w=${a.w.toFixed(3)} ${a.state}` +
      (a.supportBody ? ` on=${a.supportBody}` : ""),
  );
  const c = view.chain;
  if (c) {
    console.log(
      `        chain nodes=${c.nodes.length} len=${c.currentLength.toFixed(4)} ` +
        `max=${c.maxRopeLength.toFixed(4)} constraint=${c.constraintLength.toFixed(4)} ` +
        `slack=${c.blockedSlack.toFixed(4)} stalled=${c.stalledLength.toFixed(4)} ` +
        `${c.anchored ? "anchored" : "deploying"}`,
    );
    // What the chain PHASE decided, on its own line: the commanded spin and the
    // refund that hides it are the pair no other view carries (see ChainDigest).
    console.log("        " + chainPhaseLine(c));
    for (const n of c.nodes) {
      console.log(
        `          node ${n.span.padEnd(10)} (${n.px.toFixed(3)},${n.py.toFixed(3)}) ` +
          `on ${n.bodyName}#${n.body}[${n.shapeIndex}]`,
      );
    }
  }
  for (const b of bodies) {
    const kinds = b.shapes.map((s) => s.kind).join("+");
    const embed = b.embed ? ` embed=${(b.embed.depth * 1000).toFixed(2)}mm in ${b.embed.intoName}` : "";
    const stick = b.stickAnchor
      ? ` stick=(${b.stickAnchor.x.toFixed(3)},${b.stickAnchor.y.toFixed(3)})`
      : b.ungrippedFrames > 0
        ? ` ungripped=${b.ungrippedFrames}f`
        : "";
    console.log(
      `        body#${String(b.id).padStart(3)} ${(b.name || b.type).padEnd(14)} ${kinds.padEnd(8)} ` +
        `pos=(${b.px.toFixed(3)},${b.py.toFixed(3)}) rot=${b.rot.toFixed(3)} ` +
        `vel=(${b.vx.toFixed(3)},${b.vy.toFixed(3)}) w=${b.w.toFixed(3)}${embed}${stick}` +
        (b.node ? ` node=${b.node}` : ""),
    );
  }
}

// Per-phase velocity attribution across a frame window: which phase of the frame
// gave this body this velocity (see engine/phaseTrace.ts).
//
// The chain phase is the part no other tool shows and the part every rope bug
// has needed: push-out, rope solve, spin rollback, unwind, the derived-velocity
// write and the stall lease are separate columns here, so "the contact solve
// re-earns 1.2 m/s sideways every frame and the chain solve removes it" is a
// thing you read rather than a thing you instrument for.
async function cmdTrace(file: string, o: Record<string, string>): Promise<void> {
  const rec = loadRecording(file);
  const total = rec.frames.length;
  const from = Number(o.from ?? 1);
  const to = Math.min(Number(o.to ?? total), total);
  const watch = o.body === undefined ? null : new Set(o.body.split(",").map(Number));

  console.log(
    `[trace] ${file} — level=${rec.level} f${from}..${to}` +
      (watch ? ` body=${[...watch].join(",")}` : " (all bodies)"),
  );
  printTreeStamp(rec);
  const records = await collectPhaseTrace(rec, from, to, watch);

  if (o.out) {
    writeFileSync(o.out, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(`  ${records.length} records → ${o.out}`);
  }

  printPhaseRecords(records, "  ", o.solve !== undefined);
  process.exit(0);
}

// Replay a bundle with `PhaseTrace` armed over `[from, to]` and hand back the
// records. Shared with `cli diverge`, which traces the frame a divergence first
// appeared on: which phase WROTE the difference is the next question after
// which field carries it, and answering it by re-running `cli trace` by hand is
// exactly the step this tooling exists to remove.
async function collectPhaseTrace(
  rec: Recording,
  from: number,
  to: number,
  watch: Set<number> | null,
): Promise<PhaseRecord[]> {
  // Imported here rather than at the top of the file on purpose: see the type
  // import above. An old worktree must be able to run every other command in
  // this file, and a static import would break all of them.
  const { PhaseTrace } = await import("../engine/phaseTrace");
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  PhaseTrace.reset();
  PhaseTrace.watch = watch;
  for (let i = 0; i < to; i++) {
    // Tracing only over the window keeps the record list to the frames asked
    // for; the frames before it still have to be simulated to get there.
    PhaseTrace.enabled = i + 1 >= from;
    level.physicsProcess(de(rec.frames[i]!), 1 / 60);
  }
  PhaseTrace.enabled = false;
  return PhaseTrace.records.slice();
}

// `solve` shows the length solve's iterations, which are noisy (ten a frame, per
// pass) and off by default; `unwind` records are always printed, being one a
// frame at most and the answer to "why is this chain still over its length".
function printPhaseRecords(records: PhaseRecord[], indent = "  ", showSolve = false): void {
  let frame = -1;
  for (const r of records) {
    if (r.t === "solve" && !showSolve) continue;
    if (r.f !== frame) {
      frame = r.f;
      console.log(`${indent}f${String(frame).padStart(4)}`);
    }
    if (r.t === "phase") {
      // Position in MILLIMETRES, and only when the phase actually moved the
      // body: a positional-only phase (depenetration, the grip pin, the rope's
      // correction) is the one every drift bug turns out to be, and at metre
      // precision its 0.6 mm reads as 0.0006 and disappears into the line.
      const moved = r.dx !== 0 || r.dy !== 0 || r.drot !== 0;
      const pos = moved
        ? `  Δp=(${(r.dx * 1000).toFixed(3).padStart(8)},${(r.dy * 1000).toFixed(3).padStart(8)})mm` +
          ` Δrot=${r.drot.toFixed(5).padStart(8)}`
        : "";
      console.log(
        `${indent}  ${r.phase.padEnd(20)} body#${String(r.body).padStart(2)} ${r.name.padEnd(12)} ` +
          `Δv=(${r.dvx.toFixed(4).padStart(9)},${r.dvy.toFixed(4).padStart(9)}) ` +
          `Δw=${r.dw.toFixed(4).padStart(9)}  → v=(${r.vx.toFixed(3)},${r.vy.toFixed(3)}) w=${r.w.toFixed(3)}` +
          pos,
      );
    } else if (r.t === "contact") {
      console.log(
        `${indent}  ${"contact".padEnd(20)} ${r.aName}#${r.a} vs ${r.bName}#${r.b} ` +
          `Pn=${r.pn.toFixed(5)} Pt=${r.pt.toFixed(5)}${r.slipping ? " (slipping)" : ""} ` +
          `n=(${r.nx.toFixed(2)},${r.ny.toFixed(2)}) at (${r.px.toFixed(3)},${r.py.toFixed(3)})`,
      );
    } else if (r.t === "solve") {
      // Errors in MILLIMETRES: a solve argues over centimetres and a diverging
      // one over a couple of them, and at metre precision 271 mm reads as 0.271.
      // `undone` is the monotone guard; a run of them is the solve giving up.
      const dirs = r.bodies
        .map(
          (b) =>
            `#${b.id} ma=${b.ma.toFixed(3)} arm=${b.arm.toFixed(4)} ` +
            `1/m=${b.invMass.toExponential(2)} arm²/I=${b.invInertiaArm.toExponential(2)} ` +
            `dir=(${b.dirX.toFixed(3)},${b.dirY.toFixed(3)})`,
        )
        .join("  ");
      console.log(
        `${indent}  ${`solve:${r.pass}`.padEnd(20)} it=${String(r.iteration).padStart(2)} ` +
          `err ${(r.errorBefore * 1000).toFixed(3).padStart(9)} → ` +
          `${(r.errorAfter * 1000).toFixed(3).padStart(9)}mm` +
          `${r.undone ? "  UNDONE" : "        "}  ${dirs}`,
      );
    } else {
      // The unwind's search: how much of its window it spent, and what it left
      // standing for the stall lease to answer for.
      console.log(
        `${indent}  ${"unwind".padEnd(20)} window=${r.window.toFixed(5)} used=${r.used.toFixed(5)} ` +
          `(${r.window > 0 ? ((100 * r.used) / r.window).toFixed(0) : "0"}%) ` +
          `residual=${(r.residual * 1000).toFixed(3)}mm spool=${r.spool.toFixed(5)}m/rad`,
      );
    }
  }
}

// Run a playtest script and write a real bundle: level snapshot, input frames,
// digests, full-world digests and the revision it was recorded at.
//
// Both argument orders work — `cli record script.json` and the longhand
// `cli record <level> script.json`, where the level overrides whatever the
// script names.
function cmdRecord(first: string, o: Record<string, string>, extra: string[]): void {
  const positional = positionals(extra);
  const scriptFile = positional[0] ?? first;
  const levelOverride = positional[0] ? first : o.level;
  const script = JSON.parse(readFileSync(scriptFile, "utf8")) as PlaytestScript;
  if (levelOverride) script.level = levelOverride;
  const { recording, result } = recordScript(script, recordStamp());
  const out = o.out ?? `${scriptFile.replace(/\.json$/, "")}.bundle.json`;
  writeFileSync(out, JSON.stringify(recording));
  console.log(
    `[record] ${scriptFile} — level=${recording.level} frames=${result.framesRun} → ${out}`,
  );
  for (const a of result.assertResults) console.log(`  ${a.ok ? "PASS" : "FAIL"}  ${a.description}`);
  printViolations(result.violations);
  console.log(result.passed ? "RESULT: PASS" : "RESULT: FAIL");
  process.exit(result.passed ? 0 : 1);
}

// ---- render diff ------------------------------------------------------------
// `cli shot` is the one view that draws what the PLAYER sees: `cli render` draws
// its own SVG picture of the sim state, which is exactly why it cannot see a bug
// in the drawing. The chain wound onto the ball drew as blank space for want of
// one `floor`, and every CLI tool called that run perfectly healthy, because it
// was (session-1467f).
//
// This does not make perceptual quality assertable — nothing here judges whether
// a settle looks convincing. It makes perceptual CLAIMS cheap to evidence: one
// command for a frame grab, one for a before/after pixel diff, one for a
// filmstrip and the motion profile that goes with it.
//
// The grab itself is driven over CDP (see shotRunner.ts), which is what makes it
// wait for the page rather than for a guessed time budget and what brings the
// page's own console back with the picture.
const SHOT_PORT = 3179;

async function cmdShot(first: string, o: Record<string, string>, extra: string[]): Promise<void> {
  if (o.diff !== undefined) {
    // `--diff a.png b.png` puts the first image in the flag's value slot and the
    // second in a positional, so the pair is read off the raw arguments: the two
    // images named anywhere except as `--out`'s value.
    const [a, b] = extra.filter((x, i) => x.endsWith(".png") && extra[i - 1] !== "--out");
    if (!a || !b) fail("usage: cli shot --diff a.png b.png [--out diff.png]");
    const out = o.out ?? "shot-diff.png";
    // ImageMagick's `compare` already answers both halves of the question: the
    // absolute count of differing pixels, and an image with them highlighted.
    // Reimplementing that over a hand-rolled PNG decoder would be a worse
    // version of a tool the debugging loop already assumes is installed.
    const r = spawnSync("magick", ["compare", "-metric", "AE", a, b, out], { encoding: "utf8" });
    // `compare` exits 1 when the images differ, which is not an error here.
    if (r.status !== 0 && r.status !== 1) fail(`magick compare failed: ${r.stderr.trim()}`, 1);
    // ImageMagick 7 reports AE as `5.87698e+09 (89677)`: the first number is
    // scaled by the quantum range and the parenthesised one is the pixel count,
    // which is the only form of it anybody wants. Version 6 prints the count
    // alone, so both are read.
    const raw = (r.stderr || "0").trim();
    const changed = Number(/\(([\d.eE+-]+)\)/.exec(raw)?.[1] ?? raw.split(/\s+/)[0]);
    console.log(`[shot] ${a} vs ${b}: ${changed} pixel(s) differ → ${out}`);
    process.exit(0);
  }

  // `--view capture.json` puts the grab on an F4 view capture's picture (see
  // `applyViewCapture`); with no bundle it records a one-frame one of the
  // capture's level, because the camera is pinned and the avatar is beside the
  // point.
  const bundleArg = positionals(extra)[0];
  const view = o.view !== undefined ? applyViewCapture(o) : null;
  let bundle: string;
  let name: string;
  if (bundleArg !== undefined) {
    bundle = resolve(bundleArg);
    name = bundleArg;
  } else if (view) {
    const { recording } = recordScript({ level: view.level, frames: 1 }, recordStamp());
    bundle = join(tmpdir(), `shot-view-${process.pid}.json`);
    writeFileSync(bundle, JSON.stringify(recording));
    name = o.view!;
  } else {
    fail("usage: cli shot <bundle.json> [...] | cli shot --view capture.json [...]");
  }
  first = name;
  // `--frames A..B [--every K]` is the motion form: one page load, one chromium
  // session, a filmstrip of tiles and a changed-pixel count between adjacent
  // ones. A single frame cannot show flashing, flicker or the speed something
  // flows at, and until this existed the user was the only detector for both.
  const range = /^(\d+)\.\.(\d+)$/.exec(o.frames ?? "");
  if (o.frames !== undefined && !range) fail("usage: cli shot <bundle> --frames A..B [--every K]");
  const frame = Number(o.frame ?? 1);
  const label = range ? `f${range[1]}-${range[2]}` : `f${frame}`;
  const out = resolve(o.out ?? `${first.replace(/\.json(\.gz)?$/, "")}.${label}.png`);
  const zoom = o.zoom;
  const dumpRange = /^(\d+)\.\.(\d+)$/.exec(o.dump ?? "");
  if (o.dump !== undefined && !dumpRange) fail("usage: cli shot <bundle> --dump A..B");
  const port = Number(o.port ?? SHOT_PORT);
  const chromium = findChromium();
  if (!chromium) fail("no headless chromium found (chromium-browser | chromium | google-chrome)", 1);

  // The page fetches its bundle over HTTP, so the bundle has to be inside the
  // served tree — and a `.json.gz` from the committed corpus has to be unpacked
  // first, since the browser would have no reason to gunzip a file it was simply
  // handed. Written next to the corpus and removed afterwards.
  const served = join(ROPE_DIR, "playtests", "_shot.json");
  writeFileSync(served, JSON.stringify(loadRecording(bundle)));
  // Its OWN process group, so the kill below takes the whole tree. `bunx vite`
  // is a wrapper around the real server, and killing the wrapper alone leaves
  // the server holding the port - after which the next `cli shot` fails to bind
  // (`--strictPort`), finds the OLD server answering, and screenshots the code
  // as it was BEFORE the change being checked. Three grabs of an edited water
  // material came back pixel-identical that way, which is the most misleading
  // possible answer to "did that look any different".
  const vite = spawn("bunx", ["vite", "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
    cwd: ROPE_DIR,
    stdio: "ignore",
    detached: true,
  });
  const releaseVite = vite.pid ? holdProcessGroup(vite.pid) : () => {};
  let failure: string | null = null;
  try {
    waitForServer(port);
    const url =
      `http://127.0.0.1:${port}/shot.html?bundle=/playtests/_shot.json` +
      (range ? `&frames=${range[1]}..${range[2]}&every=${o.every ?? 1}` : `&frame=${frame}`) +
      // `--dump A..B` asks for the chain state of those frames as JSON lines
      // rather than a picture: the one way to read what the recording engine
      // actually held on a frame bun does not reproduce (see shotMain.ts).
      (dumpRange ? `&dump=${dumpRange[1]}..${dumpRange[2]}` : "") +
      (zoom ? `&zoom=${zoom}` : "") +
      // `--at X,Y` pins the camera on a world point instead of the avatar, which
      // is the only way to photograph something the avatar has swung away from.
      (o.at ? `&at=${encodeURIComponent(o.at)}` : "") +
      // `--orbit YAW,PITCH` (degrees) turns the 3D view about the point it is
      // looking at, the editor's orbit: for photographing a shape rather than
      // a frame of play.
      (o.orbit ? `&orbit=${encodeURIComponent(o.orbit)}` : "") +
      // `--3d` grabs the frame through the WebGL renderer instead of the 2D one.
      // Headless chromium has no GPU, so it needs SwiftShader spelled out; the
      // grab is otherwise identical and the two can be diffed against each other.
      (o["3d"] ? "&render=3d" : "") +
      // `--query a=1&b=2` passes any other URL parameters through to the page
      // as typed, for the switches the game reads that have no flag of their
      // own, e.g. `rocks=0` for an A/B of the same frame.
      (o.query ? `&${o.query}` : "") +
      // `--probe` (with `--3d`) skips the precompile and logs, per drawn frame,
      // the programs and textures three has built and the meshes whose program
      // was compiled on THAT frame - the mid-play compile a stutter is made of.
      // `--probe all` first names everything the warm frame left uncompiled.
      (o.probe !== undefined ? `&probe=${o.probe === "all" ? "all" : "1"}` : "");
    let log: PageLogEntry[] = [];
    try {
      const result = await grab(chromium, {
        url,
        out: dumpRange ? null : out,
        gpu: o["3d"] !== undefined,
        // `--gl angle` skips SwiftShader for the machine's own GPU: the one
        // backend a frame-time reading (`--query bench=N`) means anything on.
        realGpu: o.gl === "angle",
        width: VIEW_WIDTH,
        height: VIEW_HEIGHT,
        // The 30s discipline: a page that is not ready by then is hung, and a
        // hung page has to kill the run with its partial log rather than stall.
        // It is also the ONLY ceiling: the grab no longer runs the page on
        // virtual time, which on chromium 142 hangs every JPEG and WebP decode
        // (see `grabWith`).
        timeoutMs: Number(o.timeout ?? 30000),
      });
      log = result.log;
      if (dumpRange) console.log(`[shot] ${first} dump f${dumpRange[1]}..${dumpRange[2]} (${result.elapsedMs}ms)`);
      else console.log(`[shot] ${first} @${label} → ${out} (${result.elapsedMs}ms)`);
    } catch (e) {
      if (e instanceof PageNotReady) {
        log = e.log;
        failure = e.message;
      } else {
        throw e;
      }
    }
    // The page's console, printed whatever happened. A headless screenshot
    // without it is not evidence: a shader that fails to compile draws nothing
    // and says so only here.
    printPageLog(log);
    // A failure is REPORTED past the `finally` below rather than here, because
    // `fail` exits the process: raised inside the block it skips the teardown,
    // and what is left behind is a detached dev server holding the port - which
    // the next grab then screenshots instead of the code being checked.
    //
    // A screenshot taken over a page error is the most misleading possible
    // answer to "does this look right", so it is a failure by default.
    const errors = log.filter((e) => e.level === "error");
    if (failure === null && errors.length > 0 && o["allow-errors"] === undefined) {
      failure = `${errors.length} page error(s); the PNG carries the banner (pass --allow-errors to ignore)`;
    }
  } finally {
    // Negative pid: the group, not just the wrapper (see the spawn above).
    try {
      process.kill(-vite.pid!, "SIGTERM");
    } catch {
      vite.kill("SIGTERM");
    }
    releaseVite();
    rmSync(served, { force: true });
    if (bundleArg === undefined) rmSync(bundle, { force: true });
  }
  if (failure) fail(failure, 1);
  process.exit(0);
}

// An F4 VIEW CAPTURE (main.ts `captureView`) folded into the shot's options:
// `--at`, `--orbit` and `--zoom` from the camera, and `--3d` on, since a
// capture is always of the 3D scene. A flag given on the command line wins over
// the capture's.
function applyViewCapture(o: Record<string, string>): ViewCapture {
  const path = o.view!;
  if (!existsSync(path)) fail(`--view ${path}: no such file`);
  const raw = readFileSync(path, "utf8").trim();
  // Pasted from the console, the line may still carry its `[view] ` prefix.
  const view = JSON.parse(raw.replace(/^\[view\]\s*/, "")) as ViewCapture;
  o.at ??= view.at.join(",");
  o.orbit ??= view.orbit.join(",");
  o.zoom ??= String(view.zoom);
  o["3d"] ??= "true";
  return view;
}

// Everything the page said, in the order it said it. The `motion` line a
// filmstrip emits is data rather than a message, so it is printed as the
// per-pair profile it is: a flashing artifact is a spike pattern in that series
// and a steady flow is a flat one. Nothing gates on it - this is `--diff` for
// motion, making the claim cheap to evidence rather than assertable.
function printPageLog(log: PageLogEntry[]): void {
  for (const entry of log) {
    const motion = /^motion (\{.*\})$/.exec(entry.text);
    if (motion) {
      printMotion(motion[1]!);
      continue;
    }
    const dumped = /^dump (\{.*\})$/.exec(entry.text);
    if (dumped) {
      console.log(dumped[1]);
      continue;
    }
    for (const line of entry.text.split("\n")) console.log(`[page] ${entry.level}: ${line}`);
  }
}

function printMotion(json: string): void {
  const m = JSON.parse(json) as {
    frames: number[];
    tile: { width: number; height: number };
    changed: number[];
  };
  console.log(`[shot] motion profile (${m.tile.width}x${m.tile.height} tiles):`);
  m.changed.forEach((n, i) => {
    console.log(`  f${m.frames[i]}->f${m.frames[i + 1]}: ${n} px changed`);
  });
  if (m.changed.length === 0) return;
  const sorted = [...m.changed].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  console.log(`  min ${sorted[0]} · median ${median} · max ${sorted[sorted.length - 1]}`);
}

// Block until the dev server answers, or give up loudly: a screenshot taken
// against a server that was not up yet is a blank page, and a blank page is the
// most misleading possible answer to "what does this frame look like".
function waitForServer(port: number, timeoutMs = 30000): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = spawnSync("curl", ["-sf", "-o", "/dev/null", `http://127.0.0.1:${port}/shot.html`]);
    if (r.status === 0) return;
    spawnSync("sleep", ["0.25"]);
  }
  fail(`dev server did not come up on port ${port} within ${timeoutMs}ms`, 1);
}

// ---- A/B against another revision ------------------------------------------
// `cli compare bundle.json --frame N --ref <rev>` replaces scripts/abtest.sh.
//
// The idea is unchanged and is what makes an A/B meaningful at all: the sim is
// deterministic and a fix only bites at the issue frame, so replaying a bundle
// to a fork frame under two revisions reproduces the SAME pre-issue state, and
// the diff past that frame is exactly the change's effect. What is new is that
// it cannot quietly compare a tree against itself. The shell version did that
// twice in one day - an empty `git stash` compared HEAD with HEAD, and a wrong
// cwd ran the same variant twice - and both times reported "no difference",
// which reads as "the change is safe".
//
// So: both sides' tree identity is always printed, identical trees are named as
// such rather than reported as an empty diff, every path is resolved from the
// repo root, and a worktree that fails to run is an error rather than a silent
// fall-through.

// Where this file lives, resolved to the rope directory and the repo root, so no
// command here depends on the cwd it was launched from.
const ROPE_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function git(args: string[], cwd = ROPE_DIR): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) fail(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

// The stamp for THIS working tree, computed the way the dev server computes the
// one it stamps bundles with (see `src/sim/treeStamp.ts`). Cached: it walks the
// source tree, and a command that replays several bundles asks once.
let cachedStamp: TreeStamp | null = null;

function hereStamp(): TreeStamp {
  cachedStamp ??= treeStamp(ROPE_DIR, (args) => {
    const r = spawnSync("git", args, { cwd: ROPE_DIR, encoding: "utf8" });
    return r.status === 0 ? r.stdout : null;
  });
  return cachedStamp;
}

// Whether the tree this command is running on is the tree the bundle was
// recorded on, said out loud on every replaying command's header.
//
// A bundle whose tree does not match is evidence about a DIFFERENT tree, and
// nothing else in the output says so: the numbers are perfectly real, they are
// simply about code that is not in front of you. Two "still broken" recordings
// on 2026-09-04 were of a revert that had already landed.
//
// A bundle from before the stamp existed carries no `srcHash` and gets the
// honest answer - unknown - rather than a green one.
function treeStampLine(rec: Recording): string {
  const here = hereStamp();
  if (!rec.srcHash) {
    return `tree: unknown (bundle predates the source stamp${rec.git ? `, recorded@${rec.git}` : ""})`;
  }
  const hereName = `${here.srcHash} @${here.commit}${here.dirty ? " dirty" : ""}`;
  if (rec.srcHash === here.srcHash) return `tree: match (${hereName})`;
  return (
    `tree: MISMATCH (bundle ${rec.srcHash}${rec.git ? ` @${rec.git}` : ""}` +
    `${rec.dirty ? " dirty" : ""}, here ${hereName})` +
    ` — this bundle is evidence about a different tree`
  );
}

function printTreeStamp(rec: Recording): void {
  console.log("  " + treeStampLine(rec));
  const nodes = bodyNodesLine(rec);
  if (nodes) console.log("  " + nodes);
}

// Every engine body by build index beside the node it was built from
// (plans/node-tree.md: the replay tools print node paths beside body indices),
// read off a fresh build of the bundle's level, so `body#34` in any line below
// can be looked up as `Rocks/Ledge`. Bodies the level did not author (the
// avatar, chain links, debris) have no node and are left out.
function bodyNodesLine(rec: Recording): string | null {
  let level: ReturnType<typeof levelFromRecording>;
  try {
    level = levelFromRecording(rec);
  } catch {
    return null;
  }
  const named = level.world.bodies.flatMap((b) => {
    const path = bodyNodePaths.get(b);
    return path ? [`#${b.buildIndex}=${path}`] : [];
  });
  return named.length ? `nodes: ${named.join(" ")}` : null;
}

// The bundle's own verdict on itself, from the machine that recorded it (see
// `sim/selfReplay.ts`). A false verdict is worth more than anything this replay
// is about to say: a recording that does not reproduce where it was MADE cannot
// be evidence about physics anywhere else.
function printSelfReplay(rec: Recording): void {
  if (!rec.selfReplay) return;
  console.log("  " + selfReplayLine(rec.selfReplay));
  if (!rec.selfReplay.identical) {
    console.log(
      "    this bundle did not reproduce on the machine that recorded it — " +
        "that is a determinism finding, not a physics one",
    );
  }
}

// The stamp a bundle written by this tree carries. `git` keeps `treeIdentity`'s
// spelling - the commit plus a hash of the uncommitted diff - because it is what
// a human reads and what the corpus listing has always shown; `srcHash` is what
// a replay compares against.
function recordStamp(): RecordStamp {
  const here = hereStamp();
  return { git: treeIdentity(), dirty: here.dirty, srcHash: here.srcHash };
}

// A tree's identity: the commit, plus a hash of the uncommitted diff when there
// is one. Two runs that print the same identity ran the same code, which is the
// claim a "no difference" result depends on and never used to make.
function treeIdentity(): string {
  const head = git(["rev-parse", "--short", "HEAD"]);
  const diff = spawnSync("git", ["diff", "HEAD"], { cwd: ROPE_DIR, encoding: "utf8" }).stdout ?? "";
  if (diff.trim() === "") return `${head} (clean)`;
  return `${head}+${createHash("sha1").update(diff).digest("hex").slice(0, 8)} (dirty)`;
}

function cmdCompare(file: string, o: Record<string, string>): void {
  if (!o.ref) fail("cli compare requires --ref <rev>");
  const bundle = resolve(file);
  const forkFrame = Number(o.frame ?? 0);
  if (!forkFrame) fail("cli compare requires --frame N (the frame just before the issue)");
  const window = Number(o.frames ?? 24);
  const repo = git(["rev-parse", "--show-toplevel"]);
  const ropeRel = relative(repo, ROPE_DIR);
  const refCommit = git(["rev-parse", "--short", o.ref]);
  const here = treeIdentity();
  const outDir = mkdtempSync(join(tmpdir(), "rope-compare-"));
  const worktree = mkdtempSync(join(tmpdir(), "rope-worktree-"));

  console.log(`[compare] ${file} @f${forkFrame} +${window} frames`);
  console.log(`  new: working tree ${here}`);
  console.log(`  old: ${o.ref} → ${refCommit}`);
  if (here === `${refCommit} (clean)`) {
    // The failure mode this command exists to make impossible: two runs of the
    // same code reporting no difference and being read as a verified fix.
    console.log("  IDENTICAL TREES — nothing to compare (this is not a result about your change)");
    process.exit(2);
  }

  const emit = (dir: string, prefix: string): void => {
    const r = spawnSync(
      "bun",
      [
        "run",
        join("src", "tools", "cli.ts"),
        "compare-emit",
        bundle,
        "--frame",
        String(forkFrame),
        "--frames",
        String(window),
        "--out",
        prefix,
      ],
      { cwd: dir, encoding: "utf8" },
    );
    // An old worktree that cannot run is an error, not an empty diff. The usual
    // cause is a tooling change that reaches past the stable physics interfaces
    // (physicsProcess, body/rope fields) into something the old revision spells
    // differently, and the honest answer then is to say so.
    if (r.status !== 0) {
      console.error(r.stdout);
      console.error(r.stderr);
      fail(`compare-emit failed in ${dir} (exit ${r.status})`, 1);
    }
  };

  try {
    emit(ROPE_DIR, join(outDir, "new"));
    git(["worktree", "add", "--quiet", "--detach", worktree, refCommit], repo);
    const wtRope = join(worktree, ropeRel);
    // Old physics, new tooling — the same trick the shell version used, and the
    // same caveat: it holds only while the tooling touches stable physics
    // interfaces. `compare-emit` is written to that rule (see sim/compare.ts,
    // which derives its own body ids rather than reading a field the old engine
    // has never heard of).
    rmSync(join(wtRope, "src", "tools"), { recursive: true, force: true });
    rmSync(join(wtRope, "src", "sim"), { recursive: true, force: true });
    cpSync(join(ROPE_DIR, "src", "tools"), join(wtRope, "src", "tools"), { recursive: true });
    cpSync(join(ROPE_DIR, "src", "sim"), join(wtRope, "src", "sim"), { recursive: true });
    if (!existsSync(join(wtRope, "node_modules"))) {
      symlinkSync(join(ROPE_DIR, "node_modules"), join(wtRope, "node_modules"));
    }
    emit(wtRope, join(outDir, "old"));

    const oldSide = readCompareFrames(join(outDir, "old.jsonl"));
    const newSide = readCompareFrames(join(outDir, "new.jsonl"));
    const diff = diffCompareFrames(oldSide, newSide);
    if (o.json !== undefined) {
      console.log(JSON.stringify({ new: here, old: refCommit, forkFrame, window, diff }));
    } else {
      // The method rests on both sides reproducing the SAME pre-issue state, so
      // a fork frame the two already disagree at makes the diff a comparison of
      // two different histories rather than of the change. Say so: an unmarked
      // table here reads as the change's effect and is not.
      if (diff.firstDivergentFrame === forkFrame) {
        console.log(
          `  WARNING: the two runs already differ AT the fork frame — the divergence started ` +
            `earlier, so this diff is not the change's effect. Walk --frame back until the ` +
            `first compared frame matches.`,
        );
      }
      console.log(
        `  compared ${diff.frames} frames; ` +
          (diff.firstDivergentFrame === null
            ? `no divergence past ${(diff.maxDrift * 1000).toFixed(2)}mm`
            : `first divergence @f${diff.firstDivergentFrame} on ${diff.firstDivergentBody} ` +
              `(maxDrift=${(diff.maxDrift * 100).toFixed(2)}px)`),
      );
      console.log(`    body                   drift(mm)    Δ|v|(m/s)      Δw(rad/s)`);
      for (const b of diff.bodies) {
        console.log(
          `    body#${String(b.id).padStart(2)} ${b.type.padEnd(14)} ` +
            `${(b.drift * 1000).toFixed(2).padStart(10)} ${b.dv.toFixed(4).padStart(12)} ` +
            `${b.dw.toFixed(4).padStart(14)}`,
        );
      }
      if (diff.chainLengthDelta !== null) {
        console.log(`    chain length: ${(diff.chainLengthDelta * 100).toFixed(2)}cm (new − old)`);
      }
      console.log(`  SVGs: ${outDir}/old.{before,after}.svg  ${outDir}/new.{before,after}.svg`);
    }
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd: repo });
  }
  process.exit(0);
}

// ---- cli rig ----------------------------------------------------------------
// A headless scenario from a spec file: build the arena, fire, wind up, drive
// the aim, print the metric row and (with `--save`) leave an ordinary playtest
// behind. See `sim/rig.ts` for why.
function cmdRig(file: string, o: Record<string, string>): void {
  const spec = JSON.parse(readFileSync(file, "utf8")) as RigSpec;
  const r = runRig(spec);
  console.log(
    `[rig] ${file} — ${r.script.level} ${r.script.frames} frames ` +
      `(wind-up ${r.windUpFrames}f, drive ${r.spec.drive.kind} ${r.spec.drive.frames}f)`,
  );
  printMetricTable([r.metrics], null, METRIC_COLUMNS.map((c) => c.key));
  for (const a of r.playtest.assertResults) console.log(`  ${a.ok ? "PASS" : "FAIL"}  ${a.description}`);
  printViolations(r.playtest.violations);

  if (o.series !== undefined) {
    const every = Number(o.every ?? 10);
    console.log(
      `  ${"frame".padStart(6)} ${"ballV".padStart(8)} ${"anchorV".padStart(8)} ` +
        `${"lease".padStart(8)} ${"overLen".padStart(8)} ` +
        `${"aimSpin".padStart(8)} ${"nodes".padStart(6)}`,
    );
    for (const s of r.series) {
      if (s.frame % every !== 0) continue;
      console.log(
        `  ${String(s.frame).padStart(6)} ${s.ballSpeed.toFixed(3).padStart(8)} ` +
          `${(s.anchorSpeed?.toFixed(3) ?? "-").padStart(8)} ${s.lease.toFixed(4).padStart(8)} ` +
          `${s.overLength.toFixed(4).padStart(8)} ` +
          `${s.aimSpin.toFixed(2).padStart(8)} ${String(s.nodes).padStart(6)}`,
      );
    }
  }

  if (o.save) {
    // The expansion, not a summary of it: what is written is exactly what ran,
    // so `cli play` on the saved file re-runs this rig. Asserts go in by hand
    // afterwards - a rig measures, and only a person can say what the bound is.
    writeFileSync(o.save, JSON.stringify(r.script, null, 2) + "\n");
    console.log(`  saved playtest → ${o.save} (add asserts by hand, then \`cli play\`)`);
  }
  if (o.bundle) {
    writeFileSync(o.bundle, JSON.stringify(r.recording));
    console.log(`  saved bundle   → ${o.bundle}`);
  }
  process.exit(r.playtest.violations.length === 0 ? 0 : 1);
}

// ---- cli ab -----------------------------------------------------------------
// The metric table over a corpus, on this tree and optionally on a reference
// revision.
//
// `cli compare` answers one frame of one bundle and the suite answers pass/fail,
// so "is the corpus better or worse after this change" had no standing tool:
// every candidate fix on 2026-09-04 was judged by a scratch scanner replaying
// ten bundles for peak speed, push-credit run and worst over-length, re-run with
// env-var toggles to produce the before column. This is that scanner with the
// toggles replaced by a git revision.
function cmdAb(first: string, o: Record<string, string>, extra: string[]): void {
  const targets = positionals([first, ...extra]).flatMap(expandBundleArg);
  if (targets.length === 0) fail("cli ab: no bundles found in the given paths");
  const wanted = metricKeysFrom(o.metrics);
  const json = o.json !== undefined;

  const now = targets.map((f) => bundleMetrics(loadRecording(f), basename(f)));
  if (!o.ref) {
    if (json) {
      console.log(JSON.stringify({ now: hereStamp().srcHash, metrics: now }));
      process.exit(0);
    }
    console.log(`[ab] ${targets.length} bundle(s) on this tree (${hereStamp().srcHash})`);
    printMetricTable(now, null, wanted);
    process.exit(0);
  }

  const ref = runAbEmitAtRef(o.ref, targets);
  if (json) {
    console.log(JSON.stringify({ now: hereStamp().srcHash, ref: o.ref, metrics: now, refMetrics: ref }));
    process.exit(0);
  }
  console.log(`[ab] ${targets.length} bundle(s): now (${hereStamp().srcHash}) | ref (${o.ref})`);
  printMetricTable(now, ref, wanted);
  process.exit(0);
}

// A path is either a bundle or a directory of them, and a directory is the
// ordinary case: the corpus is the unit a physics decision is made over.
function expandBundleArg(path: string): string[] {
  try {
    if (statSync(path).isDirectory()) {
      return readdirSync(path).filter(isBundleFile).sort().map((f) => join(path, f));
    }
  } catch {
    fail(`cannot read ${path}`);
  }
  return [path];
}

function metricKeysFrom(list: string | undefined): MetricKey[] {
  const all = METRIC_COLUMNS.map((c) => c.key);
  if (!list || list === "true") return all;
  const asked = list.split(",").filter(Boolean);
  const bad = asked.filter((k) => !all.includes(k as MetricKey));
  if (bad.length > 0) fail(`unknown metric(s): ${bad.join(", ")} (have: ${all.join(", ")})`);
  return asked as MetricKey[];
}

// Old physics, new tooling, in a detached worktree — the same trick `cli
// compare` uses and under the same caveat: it holds only while the tooling
// touches stable physics interfaces. `sim/metrics.ts` is written to that rule,
// reading every driver field through a present-and-finite check so a revision
// that has never heard of one prints `n/a` for that metric instead of failing
// the table.
function runAbEmitAtRef(rev: string, bundles: string[]): Map<string, BundleMetrics> {
  const repo = git(["rev-parse", "--show-toplevel"]);
  const ropeRel = relative(repo, ROPE_DIR);
  const refCommit = git(["rev-parse", "--short", rev]);
  const worktree = mkdtempSync(join(tmpdir(), "rope-ab-"));
  const out = new Map<string, BundleMetrics>();
  try {
    git(["worktree", "add", "--quiet", "--detach", worktree, refCommit], repo);
    const wtRope = join(worktree, ropeRel);
    rmSync(join(wtRope, "src", "tools"), { recursive: true, force: true });
    rmSync(join(wtRope, "src", "sim"), { recursive: true, force: true });
    cpSync(join(ROPE_DIR, "src", "tools"), join(wtRope, "src", "tools"), { recursive: true });
    cpSync(join(ROPE_DIR, "src", "sim"), join(wtRope, "src", "sim"), { recursive: true });
    if (!existsSync(join(wtRope, "node_modules"))) {
      symlinkSync(join(ROPE_DIR, "node_modules"), join(wtRope, "node_modules"));
    }
    // One process for the whole corpus, not one per bundle: 82 bun startups is
    // most of the wall clock in a corpus-wide A/B, and the emitter has nothing
    // per-bundle to set up.
    const r = spawnSync(
      "bun",
      ["run", join("src", "tools", "cli.ts"), "ab-emit", ...bundles.map((b) => resolve(b))],
      { cwd: wtRope, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    if (r.status !== 0) {
      // A tree that cannot run the emitter at all is an error, not an empty
      // column: a missing row reads as a bundle that was fine there.
      console.error(r.stderr.trim().split("\n").slice(-5).join("\n"));
      fail(`ab-emit failed at ${refCommit} (exit ${r.status})`, 1);
    }
    for (const line of r.stdout.split("\n").filter(Boolean)) {
      const m = JSON.parse(line) as BundleMetrics;
      out.set(m.bundle, m);
    }
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd: repo });
  }
  return out;
}

// The half of `cli ab` that runs inside each side's tree: one JSON object per
// bundle, one per line. Never called by hand.
function cmdAbEmit(files: string[]): void {
  for (const f of files) {
    console.log(JSON.stringify(bundleMetrics(loadRecording(f), basename(f))));
  }
  process.exit(0);
}

// One value's width. A paired cell is two of these plus the separator, and the
// header is padded to whatever a cell in that column actually occupies — a
// header that does not sit over its column is the one formatting bug that makes
// a table actively misleading.
const METRIC_VALUE_WIDTH = 10;

function formatMetric(m: BundleMetrics | undefined, key: MetricKey, digits: number): string {
  if (!m) return "—";
  const v = metricValue(m, key);
  // `n/a` and `0` are different answers: one is "this tree cannot express the
  // metric", the other is "it scored zero". Collapsing them is how an A/B
  // against a revision that predates a field reads as a clean sweep.
  return v === null ? "n/a" : v.toFixed(digits);
}

function printMetricTable(
  now: BundleMetrics[],
  ref: Map<string, BundleMetrics> | null,
  keys: MetricKey[],
): void {
  const cols = METRIC_COLUMNS.filter((c) => keys.includes(c.key));
  const nameWidth = Math.max(12, ...now.map((m) => m.bundle.length));
  const cellWidth = ref ? METRIC_VALUE_WIDTH * 2 + 1 : METRIC_VALUE_WIDTH;
  const cell = (a: string, b: string | null): string =>
    b === null
      ? a.padStart(METRIC_VALUE_WIDTH)
      : `${a.padStart(METRIC_VALUE_WIDTH)}|${b.padStart(METRIC_VALUE_WIDTH)}`;

  const head = cols
    .map((c) => `${c.label}${c.unit ? `(${c.unit})` : ""}`.padStart(cellWidth))
    .join(" ");
  console.log(`  ${"bundle".padEnd(nameWidth)} ${head}${ref ? "   [now|ref]" : ""}`);

  const row = (label: string, pick: (c: (typeof cols)[number]) => string): void => {
    console.log(`  ${label.padEnd(nameWidth)} ${cols.map(pick).join(" ")}`);
  };
  for (const m of now) {
    row(m.bundle, (c) =>
      cell(
        formatMetric(m, c.key, c.digits),
        ref ? formatMetric(ref.get(m.bundle), c.key, c.digits) : null,
      ),
    );
  }
  // The maxima row is what a corpus-wide claim is actually made on: a change is
  // judged by the WORST bundle it leaves behind, not by the average one.
  const worst = (side: BundleMetrics[], key: MetricKey, digits: number): string => {
    let out: number | null = null;
    for (const m of side) {
      const v = metricValue(m, key);
      if (v !== null) out = out === null ? v : Math.max(out, v);
    }
    return out === null ? "n/a" : out.toFixed(digits);
  };
  const refSide = ref ? [...ref.values()] : [];
  row("WORST", (c) =>
    cell(worst(now, c.key, c.digits), ref ? worst(refSide, c.key, c.digits) : null),
  );
}

function readCompareFrames(file: string): CompareFrame[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as CompareFrame);
}

// The half of `cli compare` that runs inside each side's tree: replay to the
// fork frame, continue on the recorded inputs, and write one JSON object per
// frame plus the two SVGs. Never called by hand.
function cmdCompareEmit(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  const forkAt = Math.min(Number(o.frame), rec.frames.length);
  const window = Number(o.frames ?? 24);
  const prefix = o.out ?? "compare";
  const lines: string[] = [];
  const end = Math.min(rec.frames.length, forkAt + window);
  for (let i = 0; i < end; i++) {
    level.physicsProcess(de(rec.frames[i]!), 1 / 60);
    const n = i + 1;
    if (n === forkAt) writeFileSync(`${prefix}.before.svg`, renderFrameSVG(level));
    if (n >= forkAt) lines.push(JSON.stringify(compareFrame(level)));
  }
  writeFileSync(`${prefix}.after.svg`, renderFrameSVG(level));
  writeFileSync(`${prefix}.jsonl`, lines.join("\n") + "\n");
  process.exit(0);
}

// Continue a bundle from a frame with ZERO input and watch the scene come to
// rest — the standing form of the `_bcont.ts`/`_rest.ts` throwaway.
//
// A scene left alone must settle and then stay settled, and the two failures
// this catches are opposite: energy appearing (the 68 m/s runaway that started
// this line of work) and a body that reports itself at rest while creeping
// across the level (the friction motor, the ratchet). Both are invisible to a
// plain replay, which stops the moment the recorded inputs run out.
function cmdSettle(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  const total = rec.frames.length;
  const from = Math.min(Number(o.from ?? total), total);
  const frames = Number(o.frames ?? 600);
  const every = Number(o.every ?? 60);
  for (let i = 0; i < from; i++) level.physicsProcess(de(rec.frames[i]!), 1 / 60);

  const world = level.world;
  const start = new Map<number, Vec2>();
  for (const b of world.bodies) if (!b.removed) start.set(b.buildIndex, b.globalPosition);

  // Zero input, fed through the deserializer so pressed/released edges are
  // correct relative to the recording: releasing a held deploy is a real event
  // and must happen exactly once, on the first continued frame.
  console.log(`[settle] ${file} — from f${from}, ${frames} frames of zero input`);
  printTreeStamp(rec);
  console.log(`    frame   KE(J)      max|v|    max|w|`);
  let peakAfterSettled = 0;
  const violations: Violation[] = [];
  for (let i = 0; i < frames; i++) {
    // Aim at the avatar itself, which is what "not aiming" is encoded as; aiming
    // at the world origin would steer the ball for the whole window.
    const at = level.ball.globalPosition;
    const input = de({ h: 0, mx: at.x, my: at.y });
    level.physicsProcess(input, 1 / 60);
    violations.push(...checkBallInvariants(level));
    const ke = kineticEnergy(world);
    let maxV = 0;
    let maxW = 0;
    for (const b of world.bodies) {
      if (b.removed || !(b instanceof RigidBody2D)) continue;
      maxV = Math.max(maxV, b.linearVelocity.length());
      maxW = Math.max(maxW, Math.abs(b.angularVelocity));
    }
    // Once past the settling half of the window, nothing may pick up energy
    // again: that is the "and stays there" half of the assertion. Judged on
    // kinetic energy rather than on the fastest body, because the fastest body
    // is often the chain tip - a quarter-kilo hook, whose 2 cm/s is 5e-5 J and is
    // the documented at-rest floor rather than motion.
    if (i > frames / 2) peakAfterSettled = Math.max(peakAfterSettled, ke);
    if (i % every === 0 || i === frames - 1) {
      console.log(
        `  f${String(level.frame).padStart(6)}  ${ke.toExponential(2)}  ` +
          `${maxV.toFixed(5)}  ${maxW.toFixed(5)}`,
      );
    }
  }

  let worstDrift = 0;
  let worstName = "";
  for (const b of world.bodies) {
    if (b.removed) continue;
    const was = start.get(b.buildIndex);
    if (!was) continue;
    const drift = b.globalPosition.distanceTo(was);
    if (drift > worstDrift) {
      worstDrift = drift;
      worstName = `body#${b.buildIndex} ${b.name || b.constructor.name}`;
    }
  }
  console.log(`  net drift: ${(worstDrift * 1000).toFixed(1)}mm (${worstName || "nothing moved"})`);
  console.log(`  peak KE over the second half: ${peakAfterSettled.toExponential(2)} J`);
  printViolations(violations);
  const settled = peakAfterSettled < SETTLE_KE_TOLERANCE && violations.length === 0;
  console.log(settled ? "RESULT: SETTLED" : "RESULT: NOT SETTLED");
  process.exit(settled ? 0 : 1);
}

// What "at rest" means for `cli settle`, in joules of the whole scene.
//
// A settled scene reads 1e-5 J and less across the corpus (`255f` reads 1e-14,
// which is float noise and nothing else) now that a resting contact no longer
// bounces - it read 1.2e-2 J while the ball was throwing itself 21 mm/s off the
// floor every frame with nothing moving. The bar is 1 J because `120f` carries a
// one-frame 0.97 J blip as a contact set changes under a 300 kg slab, and that is
// a scene rearranging rather than a scene moving. It stays far under anything
// that IS moving: the 2.4 mm/frame friction motor (session-611f) ran the ball at
// 0.14 m/s, which is ~70 J at this mass.
//
// It is a number of joules, so it tracks the scene's mass and had to be rescaled
// when masses became physical (it was 1e-5 when the ball weighed a third of a
// gram). Anything written in units that carry a mass has that property - see
// **Mass and materials** in docs/physics-foundations.md.
const SETTLE_KE_TOLERANCE = 1;

// Anomaly sweep — step 2.5 of the debugging loop: run this before choosing what
// to inspect. `--all` sweeps the whole corpus and prints only what is notable,
// which is how a regression in a bundle nobody is currently looking at gets
// found (see sim/scan.ts for what it measures and why those five things).
function cmdScan(fileOrAll: string, o: Record<string, string>): void {
  const topK = Number(o.top ?? 5);
  if (fileOrAll === "--all") {
    let flagged = 0;
    for (const dir of [...BUNDLE_DIRS, PROD_DIR]) {
      let files: string[];
      try {
        files = readdirSync(dir).filter(isBundleFile).sort();
      } catch {
        continue;
      }
      for (const f of files) {
        const scan = scanRecording(loadRecording(join(dir, f)), topK);
        const notes = notable(scan);
        if (notes.length === 0) {
          console.log(`  ok    ${f}`);
          continue;
        }
        flagged++;
        console.log(`  FLAG  ${f}`);
        for (const n of notes) console.log(`          ${n}`);
      }
    }
    console.log(`[scan] ${flagged} bundle(s) with something worth looking at`);
    process.exit(0);
  }

  const rec = loadRecording(fileOrAll);
  const scan = scanRecording(rec, topK);
  if (o.json !== undefined) {
    console.log(JSON.stringify(scan));
    process.exit(0);
  }
  console.log(`[scan] ${fileOrAll} — level=${scan.level} frames=${scan.frames} (current physics)`);
  printTreeStamp(rec);
  for (const b of scan.bodies) {
    console.log(`  body#${b.id} ${b.name} (${b.type})`);
    console.log(
      `    Δv spikes: ` +
        (b.dvSpikes.map((s) => `${s.magnitude.toFixed(3)}@f${s.frame}`).join("  ") || "none"),
    );
    console.log(
      `    Δw spikes: ` +
        (b.dwSpikes.map((s) => `${s.magnitude.toFixed(3)}@f${s.frame}`).join("  ") || "none"),
    );
    console.log(
      `    embed: ${(b.maxEmbed * 1000).toFixed(1)}mm` +
        (b.maxEmbed > 0 ? ` in ${b.maxEmbedInto} @f${b.maxEmbedFrame}` : ""),
    );
    console.log(
      `    settled drift: ${(b.settledDrift * 1000).toFixed(2)}mm` +
        (b.settledFrames > 0 ? ` over ${b.settledFrames}f from f${b.settledDriftFrame}` : "") +
        `   contact flicker: ${(b.contactFlicker * 100).toFixed(0)}% of ${b.restingFrames} resting frames`,
    );
  }
  if (scan.chain) {
    console.log(
      `  chain: longest stall run ${scan.chain.longestStallRun}f @f${scan.chain.longestStallRunFrame}, ` +
        `lease high-water ${(scan.chain.maxBlockedSlack * 100).toFixed(1)}cm @f${scan.chain.maxBlockedSlackFrame}, ` +
        `max length ${(scan.chain.maxLength * 100).toFixed(1)}cm` +
        (scan.chain.anchorLength !== null
          ? ` (anchored at ${(scan.chain.anchorLength * 100).toFixed(1)}cm)`
          : ""),
    );
    console.log(
      `    solve gain spikes: ` +
        (scan.chain.solveGainSpikes
          .map((s) => `${s.magnitude.toFixed(2)}@f${s.frame}`)
          .join("  ") || "none"),
    );
  }
  const notes = notable(scan);
  console.log(notes.length === 0 ? "  nothing notable" : "  notable:");
  for (const n of notes) console.log(`    ${n}`);
  process.exit(0);
}

// Print the chain/rope wrap path (node polyline) per frame — the geometry the
// digest table omits. Node count > 2 means the chain has caught corners.
function cmdChainpath(file: string, o: Record<string, string>): void {
  const rec = loadRecording(file);
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  const from = Number(o.from ?? 1);
  const to = Number(o.to ?? rec.frames.length);
  const every = Number(o.every ?? 1);
  console.log(`[chainpath] ${file} — ${rec.frames.length} frames (current physics, px)`);
  printTreeStamp(rec);
  for (let i = 0; i < rec.frames.length; i++) {
    level.physicsProcess(de(rec.frames[i]!), 1 / 60);
    const n = i + 1;
    if (n < from || n > to || (n - from) % every !== 0) continue;
    const rope = level.ball.chain;
    if (!rope) continue;
    const pts = rope
      .path()
      .map((nd) => {
        const p = nd.contact.globalPosition;
        return `(${(p.x * 100).toFixed(0)},${(p.y * 100).toFixed(0)})`;
      })
      .join(" ");
    console.log(`  f${String(n).padStart(4)} nodes=${rope.path().length} ${pts}`);
  }
  process.exit(0);
}

// Replay every bundle in a directory with current physics; invariants (incl.
// the stuck detector) must hold. Digest divergence is informational — bundles
// recorded before a physics fix legitimately diverge.
function cmdBundles(dirs: string[]): void {
  const found: { dir: string; file: string }[] = [];
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(dir).filter(isBundleFile).sort();
    } catch {
      // A missing directory is only fatal if it was the only one asked for: the
      // committed corpus is always there, while `playtests/bundles/` is local
      // scratch a fresh clone does not have.
      if (dirs.length === 1) fail(`cannot read bundle dir: ${dir}`);
      continue;
    }
    for (const f of files) found.push({ dir, file: f });
  }
  if (found.length === 0) fail(`no bundles in ${dirs.join(", ")}`);
  let failed = 0;
  let diverged = 0;
  let worstDrift = 0;
  let worstDriftFile = "";
  for (const { dir, file } of found) {
    const rec = loadRecording(join(dir, file));
    // A COMMITTED regression carries its own level. One that names a level
    // instead is built from whatever that file says today
    // (`levelFromRecording`), so authoring the level silently rewrites what the
    // regression is a regression of: moving the ball arena's spawn 60 cm turned
    // `session-2504f` - the graze-bounce chain-out repro - into a run of
    // different inputs that gained 38 J and went red, having nothing to do with
    // the code it guards. The scratch dir is exempt: a bundle straight off the
    // page is being looked at now, against the level it was just played on.
    if (dir === BUNDLE_DIRS[0] && !rec.data) {
      console.log(
        `FAIL ${file} — no level embedded: a committed regression must carry its own level, ` +
          `or editing ${rec.level} changes what it asserts`,
      );
      failed++;
      continue;
    }
    // A bundle that names a level the registry no longer has (`CAVE`,
    // deregistered with the river made the intro) cannot be replayed at all,
    // and thrown from the replay it took every bundle after it down with it.
    // It is reported as what it is and the run goes on.
    if (recordedOnGrapple(rec)) {
      console.log(`FAIL ${file} — recorded on the grapple controller, which was retired: it cannot be replayed`);
      failed++;
      continue;
    }
    if (!rec.data && !LEVELS[rec.level]) {
      console.log(`FAIL ${file} — names level ${rec.level}, which is no longer registered, and embeds none: it cannot be replayed`);
      failed++;
      continue;
    }
    const r = replayRecording(rec);
    const div = r.divergedAtFrame !== null ? ` (diverges @f${r.divergedAtFrame}, maxDrift=${(r.maxDrift * 100).toFixed(1)}px)` : "";
    const g = rec.git ? ` @${rec.git}` : "";
    if (r.divergedAtFrame !== null) diverged++;
    if (r.maxDrift > worstDrift) {
      worstDrift = r.maxDrift;
      worstDriftFile = file;
    }
    if (r.violations.length > 0) {
      failed++;
      console.log(`FAIL ${file}${g} — ${r.violations.length} violation(s)${div}`);
      printViolations(r.violations, 5);
    } else {
      console.log(`PASS ${file}${g} — ${r.framesRun} frames${div}`);
    }
  }
  // Divergence stays informational — a bundle recorded before a physics fix
  // legitimately diverges — but it is stated rather than left silent, so a run
  // where everything drifted cannot read the same as one where nothing did.
  console.log(
    `[bundles] ${found.length} bundles, ${diverged} diverged` +
      (worstDrift > 0 ? `, worst drift ${(worstDrift * 100).toFixed(1)}px (${worstDriftFile})` : ""),
  );
  console.log(failed === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failed}/${found.length})`);
  process.exit(failed === 0 ? 0 : 1);
}

// Re-stamp the corpus: replay every bundle with current physics and write the
// digests it produces back into the file, as the new baseline.
//
// This is the "accept the new behaviour" half of the corpus, and it is a
// DELIBERATE act, which is why nothing is written without `--write`. A bundle's
// digests are what makes it a regression test: replaying it re-runs the recorded
// inputs and asks whether the world still answers them the same way. After an
// intentional physics change every one of them diverges - correctly, since the
// world does answer differently now - and a corpus where everything diverges
// says nothing about the NEXT change. Re-stamping is how it starts speaking
// again. It is not a way to make a red run green: the inputs are untouched, so
// what a bundle is a repro OF is exactly what it was.
//
// A bundle whose replay breaks an invariant is SKIPPED rather than stamped. Its
// digests would be a baseline that says a rope may grow past its anchor length -
// which is not a description of intended behaviour but a bug written down as the
// expected answer.
function cmdRestamp(dirs: string[], write: boolean): void {
  const found: { dir: string; file: string }[] = [];
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(dir).filter(isBundleFile).sort();
    } catch {
      if (dirs.length === 1) fail(`cannot read bundle dir: ${dir}`);
      continue;
    }
    for (const f of files) found.push({ dir, file: f });
  }
  if (found.length === 0) fail(`no bundles in ${dirs.join(", ")}`);
  const stamp = recordStamp();
  const git = stamp.git;
  // A dirty tree is stamped as dirty, which is the point: the stamp says what
  // produced these numbers, and "some uncommitted working tree" is not a
  // revision anyone can go back to. It is a warning rather than a refusal -
  // re-stamping a local scratch bundle mid-change is a perfectly ordinary thing
  // to do.
  if (git.endsWith("(dirty)")) {
    console.log(`[restamp] WARNING: working tree is dirty - stamping as ${git}`);
  }
  let stamped = 0;
  let skipped = 0;
  let unchanged = 0;
  for (const { dir, file } of found) {
    const path = join(dir, file);
    const rec = loadRecording(path);
    const r = replayRecording(rec);
    const div =
      r.divergedAtFrame !== null
        ? `diverged @f${r.divergedAtFrame}, maxDrift=${(r.maxDrift * 100).toFixed(1)}px`
        : "bit-exact already";
    if (r.violations.length > 0) {
      skipped++;
      console.log(`SKIP  ${file} — ${r.violations.length} violation(s) (${div})`);
      printViolations(r.violations, 3);
      continue;
    }
    if (r.divergedAtFrame === null && r.bitDivergedAtFrame === null && rec.git === git) {
      unchanged++;
      console.log(`SAME  ${file} — ${div}`);
      continue;
    }
    stamped++;
    console.log(`${write ? "STAMP" : "would"} ${file} — ${div} → ${r.framesRun} frames @${git}`);
    if (!write) continue;
    const next: Recording = {
      ...rec,
      digests: r.digests,
      // The stamp says which tree PRODUCED these numbers, so a re-stamp has to
      // move it: the digests below are this tree's answer, whatever the tree the
      // inputs were recorded on.
      dirty: stamp.dirty,
      srcHash: stamp.srcHash,
      // Only where the bundle already carried them: a recording made before
      // world digests existed is replayed against the avatar alone, and giving
      // it a full-world baseline here would be inventing a comparison its own
      // recording never made (see `Recording.worldDigests`).
      ...(rec.worldDigests ? { worldDigests: r.worldDigests } : {}),
      git,
    };
    const text = JSON.stringify(next);
    writeFileSync(path, file.endsWith(".gz") ? gzipSync(text) : text);
  }
  console.log(
    `[restamp] ${found.length} bundles: ${stamped} ${write ? "stamped" : "to stamp"}, ` +
      `${unchanged} already current, ${skipped} skipped for violations`,
  );
  if (!write) console.log("nothing written - re-run with --write to accept these as the baseline");
  // A skip is a red bundle left red, and the corpus runner will say so on its
  // next run; it is not this command failing.
  process.exit(0);
}

// Determinism + replay round-trip self-test: run a scripted session, replay its
// captured inputs+digests, and confirm bit-for-bit reproduction.
function cmdSelftest(): void {
  // The ball controller, through the RECORDING path rather than through
  // `runScript` directly: a bundle written headlessly has to replay bit-for-bit,
  // or every scenario recorded that way is evidence about a run nobody can
  // reproduce. It puts the chain, the coil, the ball's spin and two loose
  // bodies inside the determinism check, and demands it of every body and of
  // the rope path, not only of the avatar.
  const ballRun = recordScript(BALL_SELFTEST_SCRIPT);
  const c = replayRecording(ballRun.recording);
  const ballOk =
    c.bitDivergedAtFrame === null &&
    c.worldBitDivergedAtFrame === null &&
    c.violations.length === 0 &&
    ballRun.result.passed;
  console.log(`[selftest] ball: recorded ${ballRun.result.framesRun} frames, replayed ${c.framesRun}`);
  console.log(
    `  avatar diverged: ${c.bitDivergedAtFrame ?? "no"}  world diverged: ${c.worldBitDivergedAtFrame ?? "no"}` +
      `  violations: ${c.violations.length}`,
  );
  if (c.violations[0]) console.log(`  first: f${c.violations[0].frame} ${c.violations[0].kind}`);

  // The self-replay verdict the browser stamps into every bundle it downloads
  // (see `sim/selfReplay.ts`), checked both ways round. A detector nobody has
  // seen go red is a detector nobody knows works, and this one's whole job is to
  // go red on a bundle that does not reproduce.
  const verdict = verifySelfReplay(ballRun.recording);
  // Perturb ONE recorded value by a hair over the tolerance and demand the
  // verdict names it. A bundle that has been tampered with is the only way to
  // manufacture a non-reproducing recording on a deterministic engine.
  const tampered: Recording = {
    ...ballRun.recording,
    worldDigests: ballRun.recording.worldDigests?.map((wd, i) =>
      i === 100 ? { ...wd, chain: wd.chain ? { ...wd.chain, blockedSlack: wd.chain.blockedSlack + 1e-3 } : null } : wd,
    ),
  };
  const tamperedVerdict = verifySelfReplay(tampered);
  const selfReplayOk =
    verdict.identical &&
    !tamperedVerdict.identical &&
    tamperedVerdict.firstDivergence?.frame === 101 &&
    tamperedVerdict.firstDivergence?.field === "chain.blockedSlack";
  console.log(
    `[selftest] self-replay: clean=${verdict.identical} (${verdict.ms} ms), ` +
      `tampered=${tamperedVerdict.identical} ` +
      `@f${tamperedVerdict.firstDivergence?.frame ?? "-"} ${tamperedVerdict.firstDivergence?.field ?? "-"}`,
  );

  const windowOk = selftestRunRecording();

  const allOk = ballOk && selfReplayOk && windowOk;
  console.log(allOk ? "RESULT: DETERMINISTIC" : "RESULT: NON-DETERMINISTIC / UNHEALTHY");
  process.exit(allOk ? 0 : 1);
}

// The bundle the page keeps (sim/runRecording.ts), on a run three hundred frames
// longer than its window: every input, the digests of the window in full and one
// a second before it, each the digest the run actually produced (the shared body
// objects are invisible in the JSON). The bundle has to replay bit-exactly
// against what it kept, and a checkpoint from BEFORE the window has to be one
// the replay is checked against - perturbed, the self-replay verdict must name
// its frame, or the past half of a long bundle is a list nothing reads.
function selftestRunRecording(): boolean {
  const extra = 300;
  const full = recordScript({ ...BALL_SELFTEST_SCRIPT, frames: DENSE_WINDOW_FRAMES + extra }).recording;
  const kept = new RunRecording();
  for (let i = 0; i < full.frames.length; i++) {
    // A copy: `push` swaps unchanged bodies for the previous frame's objects in
    // place, and the run it is compared against below must stay as recorded.
    kept.push(full.frames[i]!, full.digests![i]!, structuredClone(full.worldDigests![i]!));
  }
  const parts = kept.bundle();
  const wantFrames: number[] = [];
  for (let f = CHECKPOINT_EVERY; f <= extra; f += CHECKPOINT_EVERY) wantFrames.push(f);
  for (let f = extra + 1; f <= full.frames.length; f++) wantFrames.push(f);
  const framesOf = (list: { frame: number }[]): string => list.map((d) => d.frame).join(",");
  const want = wantFrames.join(",");
  const cadenceOk = framesOf(parts.digests) === want && framesOf(parts.worldDigests) === want;
  const contentOk =
    parts.frames.length === full.frames.length &&
    JSON.stringify(parts.worldDigests) === JSON.stringify(wantFrames.map((f) => full.worldDigests![f - 1])) &&
    JSON.stringify(parts.digests) === JSON.stringify(wantFrames.map((f) => full.digests![f - 1]));
  const rec: Recording = { ...full, ...parts };
  const replayed = replayRecording(rec);
  const replayOk =
    replayed.bitDivergedAtFrame === null &&
    replayed.worldBitDivergedAtFrame === null &&
    replayed.worldComparedFrames === wantFrames.length;
  const checkpoint = 2 * CHECKPOINT_EVERY;
  const tampered: Recording = {
    ...rec,
    worldDigests: rec.worldDigests!.map((wd) =>
      wd.frame === checkpoint
        ? { ...wd, bodies: wd.bodies.map((b) => (b.id === 0 ? { ...b, px: b.px + 1e-3 } : b)) }
        : wd,
    ),
  };
  const tamperedVerdict = verifySelfReplay(tampered);
  const tamperOk = !tamperedVerdict.identical && tamperedVerdict.firstDivergence?.frame === checkpoint;
  console.log(
    `[selftest] run recording: ${full.frames.length} frames kept ${parts.frames.length}, ` +
      `digests ${parts.digests.length} (cadence ${cadenceOk ? "ok" : "WRONG"}, content ${contentOk ? "ok" : "WRONG"}), ` +
      `replay compared ${replayed.worldComparedFrames} world frames, diverged ${replayed.worldBitDivergedAtFrame ?? replayed.bitDivergedAtFrame ?? "no"}, ` +
      `checkpoint f${checkpoint} perturbed -> @f${tamperedVerdict.firstDivergence?.frame ?? "-"}`,
  );
  return cadenceOk && contentOk && replayOk && tamperOk;
}

// A ball & chain session with everything the controller does in it: a deploy, an
// anchor, a wind-up on the aim steering, and the coil that comes with it. Held
// here rather than in `playtests/` because the selftest must not depend on a
// file that can be edited out from under it.
const BALL_SELFTEST_SCRIPT: PlaytestScript = {
  level: "SELFTEST_BALL",
  controller: "ball",
  frames: 240,
  spawn: { x: 0, y: 0 },
  data: {
    player: { x: 0, y: 0, radius: 8 },
    // A block 1.8 m above the ball (bottom face at -1.8 m, just inside the
    // chain's reach) and a floor to settle on.
    // Two loose circles, so the determinism check has free rigid bodies in it
    // at all - without them the scene is the ball, its hook and its chain,
    // which is precisely the blind spot full-world digests exist to close.
    // They fall onto the floor and settle.
    bodies: [
      { kind: "static", x: 0, y: -200, rot: 0, shape: { kind: "rect", w: 200, h: 40 } },
      { kind: "static", x: 0, y: 150, rot: 0, shape: { kind: "rect", w: 4000, h: 100 } },
      { kind: "rigid", x: 150, y: 0, rot: 0, shape: { kind: "circle", r: 12 } },
      { kind: "rigid", x: -170, y: -40, rot: 0, shape: { kind: "circle", r: 20 } },
    ],
  },
  holds: [{ action: "deploy", from: 5, to: 240 }],
  aim: [
    { from: 1, to: 10, x: 0, y: -1, relative: true },
    // A quarter turn every six frames, which is what winds the chain on.
    ...Array.from({ length: 20 }, (_, i) => ({
      from: 120 + i * 6,
      to: 125 + i * 6,
      x: Math.cos((i * Math.PI) / 4),
      y: Math.sin((i * Math.PI) / 4),
      relative: true,
    })),
  ],
};

switch (cmd) {
  case "play":
    if (!arg) fail("usage: cli play <script.json>");
    cmdPlay(arg);
    break;
  case "diverge":
    if (!arg) fail("usage: cli diverge <bundle.json> [--body ID] [--tolerance T]");
    await cmdDiverge(arg, opts(rest));
    break;
  case "replay":
    if (!arg) fail("usage: cli replay <bundle.json>");
    cmdReplay(arg);
    break;
  case "dump":
    if (!arg) fail("usage: cli dump <bundle.json> [--from A] [--to B] [--every N]");
    cmdDump(arg, opts(rest));
    break;
  case "continue":
    if (!arg) fail("usage: cli continue <bundle.json> [--from N] [--hold a,b] [--aim X,Y | --whirl P] [--frames M] [--every K] [--trace out.jsonl]");
    cmdContinue(arg, opts(rest));
    break;
  case "render":
    if (!arg) fail("usage: cli render <bundle.json> [--frame N] [--out file.svg]");
    cmdRender(arg, opts(rest));
    break;
  case "query":
    if (!arg) fail("usage: cli query <bundle.json> [--frame N | --from A --to B] [--every K] [--body ID] [--json]");
    cmdQuery(arg, opts(rest));
    break;
  case "shot":
    if (!arg) fail("usage: cli shot <bundle.json> [--frame N | --frames A..B [--every K]] [--zoom Z] [--3d] [--at X,Y] [--orbit YAW,PITCH] [--query k=v] [--out f.png] [--allow-errors]  |  cli shot [bundle.json] --view capture.json  |  cli shot --diff a.png b.png [--out d.png]");
    await cmdShot(arg, opts([arg, ...rest]), [arg, ...rest]);
    break;
  case "record":
    if (!arg) fail("usage: cli record [<level>] <script.json> [--out session.json]");
    cmdRecord(arg, opts(rest), rest);
    break;
  case "rig":
    if (!arg) fail("usage: cli rig <spec.json> [--series [--every K]] [--save out.json] [--bundle out.bundle.json]");
    cmdRig(arg, opts(rest));
    break;
  case "ab":
    if (!arg) fail("usage: cli ab <bundle|dir>... [--ref REV] [--metrics a,b] [--json]");
    cmdAb(arg, opts(rest), rest);
    break;
  case "ab-emit":
    if (!arg) fail("usage: cli ab-emit <bundle>...");
    cmdAbEmit(positionals([arg, ...rest]));
    break;
  case "compare":
    if (!arg) fail("usage: cli compare <bundle.json> --frame N --ref <rev> [--frames M] [--json]");
    cmdCompare(arg, opts(rest));
    break;
  case "compare-emit":
    if (!arg) fail("usage: cli compare-emit <bundle.json> --frame N [--frames M] --out PREFIX");
    cmdCompareEmit(arg, opts(rest));
    break;
  case "settle":
    if (!arg) fail("usage: cli settle <bundle.json> [--from N] [--frames M] [--every K]");
    cmdSettle(arg, opts(rest));
    break;
  case "scan":
    if (!arg) fail("usage: cli scan <bundle.json|--all> [--top K] [--json]");
    cmdScan(arg, opts(rest));
    break;
  case "trace":
    if (!arg) fail("usage: cli trace <bundle.json> [--from A] [--to B] [--body ID[,ID]] [--out t.jsonl]");
    void cmdTrace(arg, opts(rest));
    break;
  case "chainpath":
    if (!arg) fail("usage: cli chainpath <bundle.json> [--from A] [--to B] [--every N]");
    cmdChainpath(arg, opts(rest));
    break;
  case "fork":
    if (!arg) fail("usage: cli fork <bundle.json> --frame N [--frames M] [--out prefix]");
    cmdFork(arg, opts(rest));
    break;
  case "bundles":
    // Both corpora by default: the committed regressions (which a fresh clone
    // has) and the local scratch dir (which it does not).
    cmdBundles(arg ? [arg, ...rest.filter((r) => !r.startsWith("--"))] : BUNDLE_DIRS);
    break;
  case "pull":
    await cmdPull(opts([arg ?? "", ...rest].filter(Boolean)));
    break;
  case "playtest":
    await cmdPlaytest();
    break;
  case "restamp":
    cmdRestamp(
      arg && !arg.startsWith("--") ? [arg, ...rest.filter((r) => !r.startsWith("--"))] : BUNDLE_DIRS,
      [arg, ...rest].includes("--write"),
    );
    break;
  case "selftest":
    cmdSelftest();
    break;
  case "latch":
    void cmdLatch();
    break;
  case "transport":
    void cmdTransport();
    break;
  case "clicks":
    if (!arg) fail("usage: cli clicks bundle.json [--all] [--evdev log] [--wayland log]");
    void cmdClicks(arg, rest.includes("--all"), opts(rest).evdev, opts(rest).wayland);
    break;
    break;
  case "corners":
    void cmdCorners();
    break;
  case "decompose":
    void cmdDecompose();
    break;
  case "dmath":
    void cmdDmath([arg, ...rest].includes("--write"));
    break;
  case "tangents":
    void cmdTangents();
    break;
  case "contacts":
    void cmdContacts();
    break;
  case "bridges":
    void cmdBridges();
    break;
  case "perf":
    if (!arg) fail("usage: cli perf bundle.json [--from A] [--to B] [--every N]");
    void cmdPerf(arg, opts(rest));
    break;
  case "spring":
    void cmdSpring();
    break;
  case "tracks":
    void cmdTracks();
    break;
  case "movers":
    void cmdMovers();
    break;
  case "vines":
    void cmdVines();
    break;
  case "sleep":
    void cmdSleep();
    break;
  case "nodes":
    void cmdNodes(arg);
    break;
  case "rails":
    void cmdRails();
    break;
  case "rings":
    void cmdRings();
    break;
  case "roots":
    void cmdRoots();
    break;
  case "belts":
    void cmdBelts();
    break;
  case "viscous":
    void cmdViscous();
    break;
  case "breaks":
    void cmdBreaks();
    break;
  case "render3d":
    void cmdRender3d();
    break;
  case "camera":
    void cmdCamera(opts([arg, ...rest].filter((a) => a !== undefined)));
    break;
  case "assets":
    void cmdAssets();
    break;
  case "levels":
    void cmdLevels();
    break;
  case "finish":
    void cmdFinish();
    break;
  case "glass":
    void cmdGlass();
    break;
  case "entry":
    void cmdEntry();
    break;
  default:
    fail(
      "usage: cli <play|record|replay|dump|query|scan|trace|settle|compare|continue|render|shot|chainpath|fork|bundles|pull|playtest|restamp|selftest|latch|transport|clicks|corners|tangents|decompose|dmath|nodes|contacts|spring|movers|vines|rails|rings|belts|viscous|breaks|render3d|camera|assets|levels|finish|entry> [file] [options]",
    );
}

// The button latch's cases (src/input/inputCases.ts).
async function cmdLatch(): Promise<void> {
  const { runInputCases } = await import("../input/inputCases");
  const results = runInputCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    if (!r.pass || process.env.VERBOSE) console.log(`        ${r.detail}`);
    if (!r.pass) failed++;
  }
  console.log(`[latch] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// The replay transport's cases (src/sim/transportCases.ts): play, pause, speed
// and - the part worth a suite - which recorded frame a seek lands on, and how
// much of the recording it had to re-simulate to get there.
async function cmdTransport(): Promise<void> {
  const { runTransportCases } = await import("../sim/transportCases");
  const results = runTransportCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    if (!r.pass || process.env.VERBOSE) console.log(`        ${r.detail}`);
    if (!r.pass) failed++;
  }
  console.log(`[transport] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// The raw DOM button story a bundle carries beside its frames (see
// input/inputTrace.ts): every press and release the browser delivered, laid
// against the frames, so a dropped click is placed in the layer that lost it.
async function cmdClicks(file: string, all: boolean, evdevFile?: string, waylandFile?: string): Promise<void> {
  const { auditClicks, auditSummary, parseEvdev, parseWaylandDebug, evdevReport } = await import("../input/inputTrace");
  const rec = loadRecording(file);
  if (!rec.inputTrace) {
    fail(`${file}: no input trace - recorded before the trace existed, or not by the P key`);
  }
  const audit = auditClicks(rec.inputTrace, rec.frames, all);
  for (const line of audit.lines) console.log(`  ${line}`);
  // The mouse's own stream beside the browser's (`libinput debug-events`), and
  // the compositor's (`WAYLAND_DEBUG=1` on the browser), each aligned to the
  // trace by the clicks they share.
  if (evdevFile) {
    for (const line of evdevReport(rec.inputTrace, parseEvdev(readFileSync(evdevFile, "utf8")), "evdev")) {
      console.log(`  ${line}`);
    }
  }
  if (waylandFile) {
    for (const line of evdevReport(rec.inputTrace, parseWaylandDebug(readFileSync(waylandFile, "utf8")), "wayland")) {
      console.log(`  ${line}`);
    }
  }
  const runs = new Set(rec.inputTrace.events.map((e) => e.r)).size;
  console.log(
    `[clicks] run ${rec.inputTrace.run} of ${runs} traced, ${rec.frames.length} frames, ` +
      `${rec.inputTrace.events.length} events${all ? "" : " (--all for every run)"}: ${auditSummary(audit)}`,
  );
}

// The production playtest store's cases (src/server/storeCases.ts): ingest
// sequencing, players, sealing, deletion, merging and recovery, each against a
// temporary directory with a clock the case controls.
async function cmdPlaytest(): Promise<void> {
  const { runStoreCases } = await import("../server/storeCases");
  const results = await runStoreCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    if (!r.pass || process.env.VERBOSE) console.log(`        ${r.detail}`);
    if (!r.pass) failed++;
  }
  console.log(`[playtest] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Pull production runs into playtests/prod/ and replay each new one here.
//
// Credentials come from rope/.env (bun loads it): ROPE_ADMIN_USER and
// ROPE_ADMIN_PASSWORD are the basic_auth pair Caddy checks, ROPE_ADMIN_URL the
// origin (default https://swing.tris.sh). The verdict column is this tree's
// replay against the run's sparse digests; a `tree mismatch` row is evidence
// about a different tree, and the worktree command printed under it is how to
// replay it exactly.
async function cmdPull(o: Record<string, string>): Promise<void> {
  const base = (o.url ?? process.env.ROPE_ADMIN_URL ?? "https://swing.tris.sh").replace(/\/$/, "");
  const user = process.env.ROPE_ADMIN_USER;
  const pass = process.env.ROPE_ADMIN_PASSWORD;
  if (!user || !pass) fail("set ROPE_ADMIN_USER and ROPE_ADMIN_PASSWORD in rope/.env");
  const headers = { authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` };
  const api = `${base}/api/playtest/admin`;
  const res = await fetch(`${api}/index`, { headers });
  if (!res.ok) fail(`${api}/index: ${res.status} ${res.statusText}`, 1);
  const index = (await res.json()) as {
    runs: { id: string; player: string; nick: string | null; level: string; commit: string; srcHash: string; startedAt: number; endedAt: number; frames: number; reason: string }[];
    players: Record<string, { name: string | null }>;
  };
  const dir = join(ROPE_DIR, PROD_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.json"), JSON.stringify(index, null, 2) + "\n");
  const fresh: string[] = [];
  for (const row of index.runs) {
    const file = join(dir, `${row.id}.json.gz`);
    if (existsSync(file)) continue;
    const r = await fetch(`${api}/runs/${encodeURIComponent(row.id)}/gz`, { headers });
    if (!r.ok) {
      console.log(`  skip ${row.id}: ${r.status}`);
      continue;
    }
    writeFileSync(file, new Uint8Array(await r.arrayBuffer()));
    fresh.push(row.id);
  }
  console.log(`[pull] ${index.runs.length} run(s) on ${base}, ${fresh.length} new, in ${PROD_DIR}/`);
  const toReplay = o.all ? index.runs.map((r) => r.id) : fresh;
  const here = hereStamp();
  const mismatched = new Set<string>();
  for (const id of toReplay) {
    const row = index.runs.find((r) => r.id === id)!;
    const rec = loadRecording(join(dir, `${id}.json.gz`));
    const when = new Date(row.startedAt).toISOString().slice(0, 16).replace("T", " ");
    const who = index.players[row.player]?.name ?? row.nick ?? row.player.slice(0, 8);
    const secs = Math.round((row.endedAt - row.startedAt) / 1000);
    let verdict: string;
    if (rec.srcHash !== here.srcHash) {
      verdict = `tree mismatch (bundle ${rec.srcHash} @${row.commit}, here ${here.srcHash} @${here.commit})`;
      mismatched.add(row.commit);
    } else {
      const r = replayRecording(rec);
      const first = divergenceSummary(r.divergences);
      verdict = r.worldComparedFrames === 0 ? "no digests to compare" : first ? `DIVERGES: ${first}` : `reproduces (${r.worldComparedFrames} digests)`;
      if (r.violations.length > 0) verdict += `, ${r.violations.length} violation(s)`;
    }
    console.log(
      `  ${when}  ${who.padEnd(12)} ${row.level.padEnd(8)} @${row.commit.padEnd(7)} ${String(row.frames).padStart(6)}f ${String(secs).padStart(5)}s  ${row.reason.padEnd(6)} ${verdict}`,
    );
  }
  for (const commit of mismatched) {
    console.log(`  to replay the @${commit} runs exactly: git worktree add ../rope-${commit} ${commit} && cd ../rope-${commit}/rope && bun install && bun run replay replay ../../website/rope/${PROD_DIR}/<id>.json.gz`);
  }

  // WHAT PLAYERS SAID, beside the runs (see docs/levels.md). It is append-only,
  // so a level and player may have several rows and the version is what says
  // which: "v1 of 3" is the first thing they said about it, and what changed
  // between the versions is the thing worth reading.
  //
  // The bipolar difficulty scale drawn as a bar with the answer's side on it,
  // fixed width so a column of them reads as a shape.
  const DIFFICULTY_MARKS: Record<number, string> = {
    1: "<<   ",
    2: " <   ",
    3: "  |  ",
    4: "   > ",
    5: "   >>",
  };
  const fb = await fetch(`${api}/feedback`, { headers });
  if (!fb.ok) {
    console.log(`[pull] feedback: ${fb.status} ${fb.statusText}`);
    return;
  }
  const said = (await fb.json()) as {
    feedback: {
      id: string; level: string; levelHash: string; hereLevelHash: string; commit: string;
      player: string; stars: number | null; difficulty: number | null; comment: string | null; at: number;
    }[];
    players: Record<string, { name: string | null }>;
  };
  writeFileSync(join(dir, "feedback.ndjson"), said.feedback.map((r) => JSON.stringify(r)).join("\n") + (said.feedback.length ? "\n" : ""));
  console.log(`\n[pull] ${said.feedback.length} piece(s) of feedback, in ${PROD_DIR}/feedback.ndjson`);
  const seq = new Map<string, number>();
  const totals = new Map<string, number>();
  for (const r of [...said.feedback].sort((a, b) => a.at - b.at)) {
    const k = `${r.level}\u0000${r.player}`;
    const n = (totals.get(k) ?? 0) + 1;
    totals.set(k, n);
    seq.set(r.id, n);
  }
  for (const r of said.feedback) {
    const k = `${r.level}\u0000${r.player}`;
    const when = new Date(r.at).toISOString().slice(0, 16).replace("T", " ");
    const who = said.players[r.player]?.name ?? r.player.slice(0, 8);
    const stars = r.stars === null ? " -  " : "*".repeat(r.stars).padEnd(5);
    // The bipolar difficulty as a SIDE and a distance, which is what it is: one
    // mark either side of a bar that is "just right" (see `Difficulty` in
    // playtest/feedback.ts). A column of `<<`, `<`, `|`, `>`, `>>` can be read
    // straight down for whether a level is missing, and which way - which a
    // column of 1..5 cannot.
    const diff = r.difficulty == null ? "  -  " : DIFFICULTY_MARKS[r.difficulty] ?? "  ?  ";
    // The level FILE the rating is about, and whether it is still the one being
    // served: a rating left on a level that has since been re-authored is about
    // a level that no longer exists.
    const level = r.hereLevelHash && r.levelHash !== r.hereLevelHash ? `${r.levelHash.slice(0, 8)} (changed)` : "current";
    console.log(
      `  ${when}  ${who.padEnd(12)} ${r.level.padEnd(8)} v${seq.get(r.id)}/${totals.get(k)} ${stars} ${diff} @${r.commit.padEnd(7)} ${level.padEnd(20)} ${r.comment ?? ""}`,
    );
  }
}

// 3D rendering cases (src/sim/render3dCases.ts): the camera correspondence
// between the WebGL scene and the 2D overlay stacked on it, the extrusion's
// winding and depth, debug geometry and the Blender scene's binding, and the
// level format's round trips. All pure - no GPU, no canvas, no level - which is
// what lets the claim the whole 3D renderer stands on be a number in the suite
// rather than a screenshot someone looked at.
async function cmdRender3d(): Promise<void> {
  const { runRender3dCases } = await import("../sim/render3dCases");
  const results = runRender3dCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    if (!r.pass || process.env.VERBOSE) console.log(`        ${r.detail}`);
    if (!r.pass) failed++;
  }
  console.log(`[render3d] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// The prop directory's byte budget and provenance (src/tools/assetBudget.ts).
// Kept out of `render3d`, which is deliberately pure - no GPU, no canvas, no
// level, and no filesystem either. This one is entirely about what is on disk.
async function cmdAssets(): Promise<void> {
  const { runAssetChecks } = await import("./assetBudget");
  const results = runAssetChecks();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    if (!r.pass || process.env.VERBOSE) console.log(`        ${r.detail}`);
    if (!r.pass) failed++;
  }
  console.log(`[assets] ${results.length - failed}/${results.length} checks passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// The level FILES held to what the menu and the finish line assume
// (src/level/levelLint.ts): a finish line per listed level, thick enough to
// catch the ball, one introduction, and no two titles the same. Pure and fast -
// no world is built and no frame is stepped, which is what `cli finish` is for.
async function cmdLevels(): Promise<void> {
  const { runLevelChecks } = await import("../level/levelLint");
  const { listedLevels } = await import("../level/registry");
  for (const l of listedLevels()) {
    console.log(`  ${l.intro ? "*" : " "} ${l.title}  (?level=${l.id})`);
  }
  // A built formation's files, in the local store (src/formation/store.ts).
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const store = join(import.meta.dirname, "..", "..", "public", "generated");
  const results = runLevelChecks((hash) => existsSync(join(store, hash, "meta.json")));
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    if (!r.pass || process.env.VERBOSE) console.log(`        ${r.detail}`);
    if (!r.pass) failed++;
  }
  console.log(`[levels] ${results.length - failed}/${results.length} checks passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Finish-line cases (src/sim/finishCases.ts). `cli levels` reads the FILES and
// this steps the mechanic they are checked against: a ball dropped through a
// gate finishes the level on the frame it touches it, a second crossing does
// not re-date the finish, a gate moved aside finishes nothing, and the region
// leaves the ball's path bit-identical.
async function cmdFinish(): Promise<void> {
  const { runFinishCases } = await import("../sim/finishCases");
  const results = runFinishCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS " : "FAIL "} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[finish] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Glass ball cases (src/sim/glassCases.ts): the Hard difficulty's ball breaks
// on the frame it lands and not in water, hangs whole off its hook, is the iron
// ball bit for bit until it breaks, restarts the level with the world running,
// survives a finished level, and replays as glass.
async function cmdGlass(): Promise<void> {
  const { runGlassCases } = await import("../sim/glassCases");
  const results = runGlassCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS " : "FAIL "} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[glass] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Rolling-entry cases (src/sim/entryCases.ts): the other end of a run from
// `finish`, and the same kind of mechanic - a level whose spawn asks for one
// opens on the ball rolling in from off to the side, with the player's aim and
// deploy doing nothing until it arrives at the spawn.
async function cmdEntry(): Promise<void> {
  const { runEntryCases } = await import("../sim/entryCases");
  const results = runEntryCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS " : "FAIL "} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[entry] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Rigid-body contact cases (src/sim/contactCases.ts). Pure physics — a world,
// some geometry and a fixed number of steps — so they need no level, no input
// trace and no bundle, and a regression reads as a number rather than as a rope
// in a wall four hundred frames into a recording.
async function cmdContacts(): Promise<void> {
  // Dynamic for the same reason as `cli trace`: the case suite reaches into
  // engine internals (`ContactAudit`) that an old revision does not have, and
  // `cli compare` runs this very file inside a worktree of one.
  const { runContactCases } = await import("../sim/contactCases");
  const results = runContactCases();
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    // An expected failure is a pass for the exit code, and an expected PASS is a
    // failure: a case that has started working while still marked is a stale
    // marker, which is a lie about what the suite covers.
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) {
      console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    }
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[contacts] ${results.length - failed}/${results.length} cases green${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

// Rope-bridge cases (src/sim/bridgeCases.ts): slats on chains between two
// posts, the ball across and under them, and what a frame of it costs. Written
// before the solver the bridge plan proposes, so most are expected-fail with
// the number this tree measures (see `cli contacts` for the marker's rule).
// The ball's cuff threaded onto an authored chain (`sim/chainRingCases.ts`).
async function cmdRings(): Promise<void> {
  const { runChainRingCases } = await import("../sim/chainRingCases");
  const results = runChainRingCases();
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[rings] ${results.length - failed}/${results.length} cases green${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

async function cmdBridges(): Promise<void> {
  const { runBridgeCases } = await import("../sim/bridgeCases");
  const results = runBridgeCases();
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) {
      console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    }
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[bridges] ${results.length - failed}/${results.length} cases green${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

// What a bundle's frames COST: wall clock per frame, the chain phase's share,
// and the work behind it - sweeps, constraint solves, wrap-path regenerations,
// and how many frames left a sweep on the cap rather than on the tolerance
// (`engine/solverStats.ts`). The work counts are deterministic and the clock
// is not, so a regression reads as "sweeps went from 6 to 64" before it reads
// as milliseconds.
//
// `session-235f` is the example: 1280 solves and 64 sweeps on 200 of 235
// frames, 12.7 ms a frame in bun, which `cli replay` reported as HEALTHY.
async function cmdPerf(file: string, o: Record<string, string>): Promise<void> {
  const { SolverStats } = await import("../engine/solverStats");
  const rec = loadRecording(file);
  const level = levelFromRecording(rec);
  const deserialize = recordingDeserializer(rec);
  const from = Math.max(1, Number(o.from ?? 0));
  const to = Number(o.to ?? 0);
  const every = Math.max(1, Number(o.every ?? 1));
  interface Row {
    ms: number;
    chainMs: number;
    sweeps: number;
    solves: number;
    regens: number;
    capped: number;
    ring: number;
  }
  const rows: Row[] = [];
  SolverStats.enabled = true;
  try {
    for (let i = 0; i < rec.frames.length; i++) {
      const input = deserialize(rec.frames[i]!);
      SolverStats.reset();
      const t0 = performance.now();
      level.physicsProcess(input, 1 / 60);
      const ms = performance.now() - t0;
      const s = SolverStats.snapshot();
      rows.push({ ms, chainMs: s.chainMs, sweeps: s.sweeps, solves: s.solves, regens: s.pathRegens, capped: s.capped, ring: s.ringTests });
    }
  } finally {
    SolverStats.enabled = false;
  }
  console.log(`[perf] ${file} — level=${rec.level} frames=${rows.length}${rec.git ? ` recorded@${rec.git}` : ""}`);
  printTreeStamp(rec);
  const pct = (xs: number[], p: number): number => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
  };
  const line = (name: string, xs: number[], fmt: (x: number) => string): void => {
    const mean = xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    console.log(
      `  ${name.padEnd(12)} mean ${fmt(mean).padStart(8)}  p50 ${fmt(pct(xs, 50)).padStart(8)}  p95 ${fmt(pct(xs, 95)).padStart(8)}  max ${fmt(Math.max(...xs)).padStart(8)}`,
    );
  };
  const ms1 = (x: number): string => x.toFixed(2);
  const int = (x: number): string => x.toFixed(x === Math.floor(x) ? 0 : 1);
  line("frame ms", rows.map((r) => r.ms), ms1);
  line("chain ms", rows.map((r) => r.chainMs), ms1);
  line("sweeps", rows.map((r) => r.sweeps), int);
  line("solves", rows.map((r) => r.solves), int);
  line("path regens", rows.map((r) => r.regens), int);
  line("ring tests", rows.map((r) => r.ring), int);
  const cappedFrames = rows.filter((r) => r.capped > 0).length;
  const total = rows.reduce((a, r) => a + r.ms, 0);
  console.log(`  frames with a sweep on the cap: ${cappedFrames}/${rows.length}; total ${total.toFixed(0)} ms`);
  if (from > 0 || to > 0) {
    const last = to > 0 ? Math.min(to, rows.length) : rows.length;
    console.log("  frame      ms  chainMs  sweeps  solves  regens  capped    ring");
    for (let i = from - 1; i < last; i += every) {
      const r = rows[i]!;
      console.log(
        `  ${String(i + 1).padStart(5)} ${r.ms.toFixed(2).padStart(7)} ${r.chainMs.toFixed(2).padStart(8)} ${String(r.sweeps).padStart(7)} ${String(r.solves).padStart(7)} ${String(r.regens).padStart(7)} ${String(r.capped).padStart(7)} ${String(r.ring).padStart(7)}`,
      );
    }
  }
}

// Spring-body cases (src/sim/springCases.ts). Pure physics like `contacts`, and
// separate from it because what a spring body does has a CLOSED FORM - the droop
// is g/w², a load adds F/(m·w²), the period is 1/f - so these are assertions
// about arithmetic an author reasons about rather than about a solver settling.
async function cmdSpring(): Promise<void> {
  // Dynamic for the same reason as `cli contacts`: the case file reaches into
  // engine internals an old revision does not have, and `cli compare` runs this
  // very file inside a worktree of one.
  const { runSpringCases } = await import("../sim/springCases");
  const results = runSpringCases();
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    // The contact runner's rule: an expected failure is a pass for the exit
    // code, and an expected PASS is a failure - a case that has started working
    // while still marked is a stale marker, a lie about what the suite covers.
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) {
      console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    }
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[spring] ${results.length - failed}/${results.length} cases passed${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

// Minecart cases (src/sim/trackCases.ts): the track mounting's closed forms
// (cruise, the unpowered roll, the held cart's grip), the spawner's beat and
// the exit at the end of the line (docs/minecarts.md).
async function cmdTracks(): Promise<void> {
  const { runTrackCases } = await import("../sim/trackCases");
  const results = runTrackCases();
  let failed = 0;
  for (const r of results) {
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (bad) failed++;
  }
  console.log(`[tracks] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Scripted-mover cases (src/sim/moverCases.ts). Pure physics like `spring`, and
// separate from it for the same reason: what a mover does has a CLOSED FORM -
// the pendulum is a sine about its bearing, the travelling body is a distance
// along its route - so these assert arithmetic an author reasons about while
// timing a jump, plus the four claims that make a mover a mover (it cannot be
// disturbed, it carries its rider, it is a pure function of the frame, and every
// authored field is actually read).
async function cmdMovers(): Promise<void> {
  // Dynamic for the same reason as `cli contacts`: the case file reaches into
  // engine internals an old revision does not have, and `cli compare` runs this
  // very file inside a worktree of one.
  const { runMoverCases } = await import("../sim/moverCases");
  const results = runMoverCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS " : "FAIL "} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[movers] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Vine cases (src/sim/vineCases.ts). A vine is the one thing in a level that is
// simulated and reaches no avatar digest and no invariant, so this is the whole
// of its coverage - the engine guards on bare bodies, then real levels for the
// drape, the pass-through, the grab and the winch.
async function cmdVines(): Promise<void> {
  // Dynamic for the same reason as `cli contacts`: the case file reaches into
  // engine internals an old revision does not have, and `cli compare` runs this
  // very file inside a worktree of one.
  const { runVineCases } = await import("../sim/vineCases");
  // `--only NAME` runs the cases whose name starts with NAME, for iterating on
  // one without the minute the suite takes.
  const only = opts([arg ?? "", ...rest]).only;
  const prefixes = only === undefined ? null : only.split(",");
  const results = runVineCases(
    prefixes === null ? undefined : (name) => prefixes.some((p) => name.startsWith(p)),
  );
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    // As `cli contacts`: an expected failure passes the exit code, and an
    // expected failure that PASSES is a stale marker and fails it.
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[vines] ${results.length - failed}/${results.length} cases green${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

// Sleep cases (src/sim/sleepCases.ts). A settled body and a settled chain cost
// nothing, and the rest rule and every wake path reach no digest and no
// invariant, so as with the vines this is the whole of their coverage.
async function cmdSleep(): Promise<void> {
  const { runSleepCases } = await import("../sim/sleepCases");
  const results = runSleepCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS " : "FAIL "} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[sleep] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Rail cases (src/sim/railCases.ts). A rail is an authored curve with a width
// that the manacle clamps around and slides along, and both halves are
// arithmetic: the STROKE tiles the bar with convex pieces that sum to its own
// outline, and the SLIDE has a closed form - plumb and coasting on a
// frictionless bar, braked at mu·g with the chain trailing at atan(mu) on one
// with grip, stuck inside the static cone. So both are asserted directly, like
// `spring`; and like `vines` a rail reaches no invariant, so this is the whole
// of its coverage.
// The node tree's proof (plans/node-tree.md): every level and every bundle in
// the corpus round-trips through `migrateToTree` and `compileLevel` to exactly
// what the sim read before, and a tree compiles and validates as the plan says.
// An argument narrows the round trips to sources whose name contains it.
async function cmdNodes(filter: string | undefined): Promise<void> {
  const { runNodeCases, runNodeTreeCases } = await import("../sim/nodeCases");
  const results = [...runNodeCases(filter), ...(filter ? [] : runNodeTreeCases())];
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS " : "FAIL "} ${r.name} - ${r.detail}`);
    if (!r.pass) failed++;
  }
  console.log(`[nodes] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

async function cmdRails(): Promise<void> {
  const { runRailCases } = await import("../sim/railCases");
  const results = runRailCases();
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) {
      console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    }
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[rails] ${results.length - failed}/${results.length} cases passed${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

// Root cases (src/sim/rootCases.ts, docs/roots.md). A root is tapered curves
// in a hook-only body, wired to mechanisms that have suites of their own, so
// this asserts the wiring: the taper tiles, the tree survives the format and
// the editor, only the hook finds one, a sprung one hinges at its base, the
// lint sees a broken tree, the drawn mesh is the bar it stands for, and its
// simplified and baked forms are that mesh.
async function cmdRoots(): Promise<void> {
  const { runRootCases } = await import("../sim/rootCases");
  const results = await runRootCases();
  let failed = 0;
  for (const r of results) {
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    if (bad) failed++;
  }
  console.log(`[roots] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Conveyor belt cases (src/sim/beltCases.ts). A belt is a static whose surface
// runs, and like a mover it reaches no digest and no invariant of its own, so
// this is the whole of its coverage: the loop's closed forms, the format and
// the build (a belt at speed 0 is bit-identical to its static pieces), and the
// carry - a crate, a free ball and the avatar ride it, it wakes what sleeps on
// it, and the energy monitor knows it for a source - and the hook riding it
// round the loop, torn out when the chain cannot follow.
async function cmdBelts(): Promise<void> {
  const { runBeltCases } = await import("../sim/beltCases");
  const results = runBeltCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS " : "FAIL "} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[belts] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Viscous cases (src/sim/viscousCases.ts). A viscous face - mud - is one the
// manacle bites and then creeps through under the chain's pull, at a power of
// the load, and drops out of once its mouth has crept clear. The law has a
// closed form (a hanging ball creeps the cuff at exactly the quoted speed), so
// it is asserted directly, and like a rail it reaches no invariant, so this is
// the whole of its coverage.
async function cmdViscous(): Promise<void> {
  const { runViscousCases } = await import("../sim/viscousCases");
  const results = runViscousCases();
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) {
      console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    }
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[viscous] ${results.length - failed}/${results.length} cases passed${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

// Breakable-geometry cases (src/sim/breakCases.ts). A breakable body counts the
// hits it takes over its threshold and comes apart when its durability runs
// out. Like a rail and like mud it reaches no invariant - a floor that stopped
// counting renders identically and plays differently - so this is the whole of
// its coverage, and its first case is the force table a threshold is authored
// against.
async function cmdBreaks(): Promise<void> {
  const { runBreakCases } = await import("../sim/breakCases");
  const results = runBreakCases();
  let failed = 0;
  let xfail = 0;
  for (const r of results) {
    const stale = r.passed && r.expectedFail;
    const bad = stale || (!r.passed && !r.expectedFail);
    const tag = stale ? "STALE" : r.expectedFail ? "XFAIL" : r.passed ? "PASS " : "FAIL ";
    console.log(`  ${tag} ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (stale) {
      console.log(`        this case is marked expectedFail but PASSED - delete the marker`);
    }
    if (bad) failed++;
    if (r.expectedFail && !r.passed) xfail++;
  }
  const x = xfail > 0 ? ` (${xfail} expected-fail)` : "";
  console.log(`[breaks] ${results.length - failed}/${results.length} cases passed${x}`);
  process.exit(failed > 0 ? 1 : 0);
}

// Corner geometry cases (src/sim/cornerCases.ts). Pure geometry, so it needs no
// level and runs instantly - and it is what decides whether the rope may bend
// around a compound body's vertex at all, and when a wrap on a corner two bodies
// share lets go.
async function cmdCorners(): Promise<void> {
  const { runCornerCases } = await import("../sim/cornerCases");
  const results = runCornerCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : ` (${r.detail})`}`);
    if (!r.ok) failed++;
  }
  console.log(`[corners] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Tangent-vertex cases (src/sim/tangentCases.ts). Pure geometry, so it needs no
// level and runs instantly - and it is what decides which corner a wrap node is
// born on, which the `entry && exit` branch of the wrap generator reaches too
// rarely for a recorded session to stand in for it.
async function cmdTangents(): Promise<void> {
  const { runTangentCases } = await import("../sim/tangentCases");
  const results = runTangentCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : ` (${r.detail})`}`);
    if (!r.ok) failed++;
  }
  console.log(`[tangents] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Deterministic-libm cases (src/sim/dmathCases.ts): the committed bit-exact
// vectors, the closed-form facts and the scan for platform `Math` in the sim.
// `--write` regenerates the vectors from this tree's dmath first - a
// determinism change, made on purpose (see the header there).
async function cmdDmath(write: boolean): Promise<void> {
  const { runDmathCases, writeDmathVectors } = await import("../sim/dmathCases");
  if (write) console.log(`[dmath] wrote ${writeDmathVectors()} vectors to src/sim/dmathVectors.json`);
  const results = runDmathCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS" : "FAIL"}  ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[dmath] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Convex-decomposition cases (src/sim/decomposeCases.ts). Pure geometry, so it
// needs no level and runs instantly - and it is what an authored concave outline
// becomes before any solver sees it, so a wrong answer here is geometry the
// whole simulation then agrees about.
async function cmdDecompose(): Promise<void> {
  const { runDecomposeCases, checkDecomposeDeterminism } = await import("../sim/decomposeCases");
  const results = [...runDecomposeCases(), checkDecomposeDeterminism()];
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS" : "FAIL"}  ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[decompose] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Camera-path geometry cases (src/sim/cameraCases.ts). Pure geometry - no
// level, no controller, no canvas - so the projection the camera rides is
// asserted directly rather than eyeballed through a running game.
//
// `--ride <bundle>` is the other half: the recorded run replayed through the
// real controller, answering what the SCREEN did rather than what the geometry
// says (see `sim/cameraRide.ts`). It is a measurement and not a case, so it
// runs only when it is asked for and the bare command is still the suite.
async function cmdCamera(o: Record<string, string>): Promise<void> {
  if (o.ride && o.ride !== "true") return cmdCameraRide(o.ride, o);
  const { runCameraCases } = await import("../sim/cameraCases");
  const results = runCameraCases();
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS" : "FAIL"}  ${r.name}`);
    for (const d of r.details) console.log(`        ${d}`);
    if (!r.passed) failed++;
  }
  console.log(`[camera] ${results.length - failed}/${results.length} cases passed`);
  process.exit(failed > 0 ? 1 : 0);
}

// One recorded run through the real camera controller: what the screen did.
//
// The numbers are the camera's first three derivatives and the progress `s`
// the target is built from, because a rule that STEPS its target shows up in
// the second and third of those and in nothing else - which is the whole
// diagnosis in `plans/camera-motion.md`.
//
// `--from N` measures only from frame N, so a bundle recorded to catch one
// corner is not averaged with its own spawn settle. `--table` prints the
// per-frame rows the peaks are picked out of.
async function cmdCameraRide(file: string, o: Record<string, string>): Promise<void> {
  const { rideRecording } = await import("../sim/cameraRide");
  const rec = loadRecording(file);
  printTreeStamp(rec);
  const from = o.from ? Number(o.from) : 0;
  const ride = rideRecording(rec, from);
  const rows = ride.frames;
  if (rows.length === 0) fail(`${basename(file)}: no frames to ride`, 1);
  if (o.table === "true") {
    console.log(
      "  frame        cam x        cam y     avatar x     avatar y" +
        "        s    leadS   ds/dt    rate   speed   accel    jerk  rules  edge",
    );
    for (const f of rows) {
      console.log(
        `  ${String(f.frame).padStart(5)} ${f.pos.x.toFixed(3).padStart(12)}` +
          ` ${f.pos.y.toFixed(3).padStart(12)} ${f.follow.x.toFixed(3).padStart(12)}` +
          ` ${f.follow.y.toFixed(3).padStart(12)} ${f.s.toFixed(3).padStart(8)}` +
          ` ${f.leadS.toFixed(3).padStart(8)} ${f.ds.toFixed(2).padStart(7)}` +
          ` ${f.rate.toFixed(2).padStart(7)}` +
          ` ${f.speed.toFixed(2).padStart(7)} ${f.accel.toFixed(1).padStart(7)}` +
          ` ${f.jerk.toFixed(0).padStart(7)} ${`${f.members}${f.rule[0] ?? "-"}`.padStart(6)}` +
          `  ${f.floor ? "floor" : "     "}` +
          `${Math.abs(f.stickX) > 0.01 || Math.abs(f.stickY) > 0.01 ? " stick" : ""}`,
      );
    }
  }
  const peak = ride.peak;
  const at = (p: { value: number; frame: number }, unit: string, dp = 2): string =>
    `${p.value.toFixed(dp)} ${unit} @f${p.frame}`;
  console.log(`  ${basename(file)}: ${rows.length} frames measured (from f${rows[0]!.frame})`);
  console.log(`  camera speed        ${at(peak.speed, "m/s")}`);
  console.log(`  camera acceleration ${at(peak.accel, "m/s²", 1)}`);
  console.log(`  camera jerk         ${at(peak.jerk, "m/s³", 0)}`);
  console.log(`  worst frame step    ${at(peak.step, "m", 4)}`);
  console.log(`  progress max ds/dt  ${at(peak.ds, "m/s")}`);
  console.log(`  progress max d2s/dt2 ${at(peak.dds, "m/s²", 1)}`);
  console.log(`  progress mean |d2s/dt2| ${ride.meanAbsDds.toFixed(1)} m/s²`);
  console.log(`  camera mean |accel|  ${ride.meanAccel.toFixed(2)} m/s²`);
  // What the player sees, which is a different question from how smoothly the
  // camera moves: a camera can be well inside its cap and still read as wobbly
  // if the avatar slides about in the frame while it is being smooth.
  for (const [axis, f] of [["x", ride.framing.x], ["y", ride.framing.y]] as const) {
    console.log(
      `  avatar in frame, ${axis}  mean ${f.mean.toFixed(2)} m  sd ${f.sd.toFixed(2)}` +
        `  range ${f.range.toFixed(2)}  slide ${f.slide.toFixed(2)} m/s`,
    );
  }
}
