// A camera path's three corridors - the range, the falloff band's outer edge
// and the release - swept once per rule and kept as Path2Ds.
//
// The sweep (`pathCorridorSweepInto`) holds every sample to the controller's
// own predicate, which is a global projection per sample: tens of milliseconds
// a corridor on the river level's route. The editor and the debug overlay drew
// all three every frame, which was most of the frame. A rule is immutable once
// built (see `CameraRule`), so its corridors are too, and a WeakMap on the rule
// is the whole invalidation story: a new rule is new geometry, and a dropped
// one takes its paths with it.
//
// World coordinates, as the sweep emits them, so a cached path is stroked under
// whatever camera transform the caller has set - the zoom only changes the line
// width and dash, which the caller sets and the path does not carry.

import type { CameraPathData } from "../level/levelFormat";
import {
  pathBandAxes,
  pathParamsAt,
  pathRangeAxes,
  pathReleaseAxes,
  type CameraRule,
  type PathParams,
} from "./cameraController";
import { pathCorridorSweepInto, type OutlineSink } from "./shapePath";

export type CorridorKind = "range" | "band" | "release";
type PathRule = CameraRule & { kind: "path" };
type Axes = (p: PathParams) => { x: number; y: number };

const AXES: Record<CorridorKind, Axes> = {
  range: pathRangeAxes,
  band: pathBandAxes,
  release: pathReleaseAxes,
};

export function corridorAxes(kind: CorridorKind): Axes {
  return AXES[kind];
}

const cache = new WeakMap<CameraRule, Partial<Record<CorridorKind, Path2D>>>();

function cached(rule: PathRule): Partial<Record<CorridorKind, Path2D>> {
  let entry = cache.get(rule);
  if (!entry) {
    entry = {};
    cache.set(rule, entry);
  }
  return entry;
}

export function pathCorridor(rule: PathRule, kind: CorridorKind): Path2D {
  const entry = cached(rule);
  let path = entry[kind];
  if (!path) {
    path = new Path2D();
    const axes = AXES[kind];
    pathCorridorSweepInto(path, rule.index, (s) => axes(pathParamsAt(rule, s)));
    entry[kind] = path;
  }
  return path;
}

// --- off the page's thread ----------------------------------------------------
//
// THE EDITOR'S CORRIDORS, swept in a worker (`corridorWorker.ts`). The editor
// builds a new rule on every edit of a path, and on the river level's route the
// three sweeps were ~150 ms of the frame that followed it - every step of a node
// dragged (traces 2026-11-28). So it asks here instead: the corridor of the rule
// asked for if it has been swept, and otherwise the last one swept for the same
// `slot` (the path, as the caller names it) while the worker sweeps the new one.
// A drag sees its corridors follow a sweep behind the route, and is never held
// up by them.
//
// One request in flight per slot, and the newest rule wins: a drag makes rules
// faster than they are swept, and a sweep of a rule already dragged past is
// work nobody will see. The game's debug overlay keeps `pathCorridor`: its
// rules are built once per level.

// The outline as commands, since a Path2D cannot cross a thread: an op code and
// its arguments, `MOVE x y`, `LINE x y`, `CLOSE`, `ARC x y r a0 a1`.
const MOVE = 0;
const LINE = 1;
const CLOSE = 2;
const ARC = 3;

export interface CorridorRequest {
  id: number;
  path: CameraPathData;
  kinds: CorridorKind[];
}

export interface CorridorReply {
  id: number;
  corridors: Partial<Record<CorridorKind, Float64Array>>;
}

// The sweep, recorded as commands (the worker's half).
export function recordCorridor(rule: PathRule, axes: Axes): Float64Array {
  const ops: number[] = [];
  const sink: OutlineSink = {
    moveTo: (x, y) => ops.push(MOVE, x, y),
    lineTo: (x, y) => ops.push(LINE, x, y),
    closePath: () => ops.push(CLOSE),
    arc: (x, y, r, a0, a1) => ops.push(ARC, x, y, r, a0, a1),
  };
  pathCorridorSweepInto(sink, rule.index, (s) => axes(pathParamsAt(rule, s)));
  return Float64Array.from(ops);
}

// ...and played back into a Path2D (the page's half).
function replayCorridor(ops: Float64Array): Path2D {
  const path = new Path2D();
  for (let i = 0; i < ops.length; ) {
    switch (ops[i]) {
      case MOVE:
        path.moveTo(ops[i + 1]!, ops[i + 2]!);
        i += 3;
        break;
      case LINE:
        path.lineTo(ops[i + 1]!, ops[i + 2]!);
        i += 3;
        break;
      case CLOSE:
        path.closePath();
        i += 1;
        break;
      case ARC:
        path.arc(ops[i + 1]!, ops[i + 2]!, ops[i + 3]!, ops[i + 4]!, ops[i + 5]!);
        i += 6;
        break;
      default:
        throw new Error(`corridor ops: unknown op ${ops[i]} at ${i}`);
    }
  }
  return path;
}

interface Slot {
  // The corridors last swept for this slot, of whatever rule: what is drawn
  // while the slot's newest rule is being swept.
  shown: Partial<Record<CorridorKind, Path2D>>;
  // The newest rule asked for, and which of its corridors.
  wanted: PathRule | null;
  wantedKinds: Set<CorridorKind>;
  // The request out, if any.
  flying: { id: number; rule: PathRule; kinds: CorridorKind[] } | null;
}

const slots = new Map<unknown, Slot>();
const flyingById = new Map<number, Slot>();
let nextId = 1;
let flushQueued = false;
// Undefined until first asked for; null where there is no worker to be had,
// and then everything is swept on the page as before.
let worker: Worker | null | undefined;

function corridorWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL("./corridorWorker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<CorridorReply>) => landed(e.data);
    worker.onerror = (e) => {
      // A worker that cannot run (a module that fails to load in it) leaves
      // the page to sweep for itself, rather than a corridor that never comes.
      console.error(`[corridors] worker failed, sweeping on the page: ${e.message}`);
      worker?.terminate();
      worker = null;
      for (const slot of slots.values()) slot.flying = null;
      flyingById.clear();
    };
  } catch {
    worker = null;
  }
  return worker;
}

function landed(reply: CorridorReply): void {
  const slot = flyingById.get(reply.id);
  flyingById.delete(reply.id);
  if (!slot || slot.flying?.id !== reply.id) return;
  const { rule } = slot.flying;
  slot.flying = null;
  const entry = cached(rule);
  for (const [kind, ops] of Object.entries(reply.corridors) as [CorridorKind, Float64Array][]) {
    const path = replayCorridor(ops);
    entry[kind] = path;
    slot.shown[kind] = path;
  }
  send(slot);
}

// Send the slot's newest rule, if it is not out already and is still missing a
// corridor that was asked for.
function send(slot: Slot): void {
  const w = worker;
  if (!w || slot.flying || !slot.wanted) return;
  const entry = cached(slot.wanted);
  const kinds = [...slot.wantedKinds].filter((k) => !entry[k]);
  if (!kinds.length) return;
  const id = nextId++;
  slot.flying = { id, rule: slot.wanted, kinds };
  flyingById.set(id, slot);
  const request: CorridorRequest = { id, path: slot.wanted.path, kinds };
  w.postMessage(request);
}

function flushSoon(): void {
  if (flushQueued) return;
  flushQueued = true;
  // After the caller's frame has asked for every corridor it draws, so the
  // kinds of one rule go out together.
  queueMicrotask(() => {
    flushQueued = false;
    for (const slot of slots.values()) send(slot);
  });
}

// The corridor of `rule` if it has been swept, and otherwise the one last swept
// for `slot`, or null before any has been: never a sweep on the page's thread,
// where there is a worker to sweep it.
export function pathCorridorOffThread(rule: PathRule, kind: CorridorKind, slot: unknown): Path2D | null {
  const done = cache.get(rule)?.[kind];
  let s = slots.get(slot);
  if (done) {
    if (s) s.shown[kind] = done;
    return done;
  }
  if (!corridorWorker()) return pathCorridor(rule, kind);
  if (!s) {
    s = { shown: {}, wanted: null, wantedKinds: new Set(), flying: null };
    slots.set(slot, s);
  }
  if (s.wanted !== rule) {
    s.wanted = rule;
    s.wantedKinds = new Set();
  }
  s.wantedKinds.add(kind);
  flushSoon();
  return s.shown[kind] ?? null;
}
