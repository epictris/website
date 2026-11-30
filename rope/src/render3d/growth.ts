// The page's side of growing plants (docs/foliage.md): rocks handed to a small
// pool of workers (`foliage/worker.ts`), growths asked for and cached by what
// they were asked for, so the editor's rebuild-on-every-edit mounts a plant
// already grown on the spot, and a plant whose settings just changed keeps
// drawing its last growth until the new one lands rather than blinking out.
//
// A growth is named by its rock (the file the rock is drawn from), the rock's
// frame and the request; the same three always grow the same plant.

import * as THREE from "three";
import type { DecorationFrame } from "../formation/decoration";
import type { GrowRequest, GrowResult, RockMesh } from "../foliage/grow";
import type { WorkerIn, WorkerOut } from "../foliage/worker";
import { trackPending } from "./assets";
import { isDepthStandIn } from "./depthPrepass";
import { disposeGrown, grownObject, type GrownObject } from "./grownLook";

// A rock's triangles in its own frame, read off the decoded rock (every mesh
// under it, as drawn: the baked tier's chunks or the iteration mesh), its
// depth stand-ins left out.
export function rockMeshOf(rock: THREE.Object3D): RockMesh {
  rock.updateMatrixWorld(true);
  const toRock = rock.matrixWorld.clone().invert();
  const positions: number[] = [];
  const indices: number[] = [];
  const m = new THREE.Matrix4();
  const v = new THREE.Vector3();
  rock.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || isDepthStandIn(o)) return;
    const g = mesh.geometry;
    const pos = g.getAttribute("position");
    if (!pos) return;
    m.multiplyMatrices(toRock, mesh.matrixWorld);
    const base = positions.length / 3;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(m);
      positions.push(v.x, v.y, v.z);
    }
    const index = g.getIndex();
    if (index) for (let i = 0; i < index.count; i++) indices.push(base + index.getX(i));
    else for (let i = 0; i < pos.count; i++) indices.push(base + i);
  });
  return { position: new Float32Array(positions), index: new Uint32Array(indices) };
}

interface Pooled {
  worker: Worker;
  hosts: Set<string>;
}

const POOL = Math.max(1, Math.min(4, Math.floor((typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 2) / 2)));
const pool: Pooled[] = [];
const waiting = new Map<number, { resolve: (r: GrowResult) => void; reject: (e: Error) => void }>();
let nextId = 1;

function workerFor(host: string): Pooled {
  // A rock always goes to the same worker, which then builds its hierarchy once.
  let h = 0;
  for (let i = 0; i < host.length; i++) h = (Math.imul(h, 31) + host.charCodeAt(i)) >>> 0;
  const at = h % POOL;
  if (!pool[at]) {
    const worker = new Worker(new URL("../foliage/worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<WorkerOut>) => {
      const msg = e.data;
      const w = waiting.get(msg.id);
      if (!w) return;
      waiting.delete(msg.id);
      if (msg.type === "grown") w.resolve(msg.result);
      else w.reject(new Error(msg.error));
    };
    pool[at] = { worker, hosts: new Set() };
  }
  return pool[at]!;
}

// Every growth asked for, by its key: the promise, and the result once it
// has landed (what a mount made inside a frame draws at once).
const growths = new Map<string, Promise<GrowResult | null>>();
const grown = new Map<string, GrowResult | null>();
// The last growth that landed for each decoration, whatever it was asked
// with: drawn while a changed one grows.
const lastFor = new Map<string, { key: string; result: GrowResult }>();
// Results are small next to the rocks; this many are kept before the oldest
// go (an editor session's slider drags would otherwise keep every step).
const KEEP = 400;

export function growthKey(rockKey: string, frame: DecorationFrame | undefined, request: GrowRequest): string {
  return JSON.stringify([rockKey, frame ?? null, request]);
}

// The growth under `key` if it has landed (null: it failed), else undefined.
export function grownNow(key: string): GrowResult | null | undefined {
  return grown.get(key);
}

// The last growth that landed for decoration `id`, if any.
export function lastGrown(id: string): { key: string; result: GrowResult } | undefined {
  return lastFor.get(id);
}

export interface GrowAsk {
  // The decoration, so its last growth can stand in while this one grows.
  id: string;
  // The rock: a key naming it (its file) and its triangles, read only when
  // the worker has not been given it yet.
  rockKey: string;
  rock: () => RockMesh;
  frame?: DecorationFrame;
  request: GrowRequest;
}

// One growth in the workers per decoration at a time: a drag asks for one a
// frame, and growing every step in turn would leave the plant ever further
// behind the pointer. An ask made while its decoration's growth is on its way
// waits, and is replaced by any later one (which settles the replaced one to
// `superseded`, and forgets it, so it is asked for afresh if wanted again).
const busy = new Map<string, { key: string; start: () => void; drop: () => void } | null>();
export const SUPERSEDED = new Error("superseded");

function send(ask: GrowAsk): Promise<GrowResult> {
  const hostKey = JSON.stringify([ask.rockKey, ask.frame ?? null]);
  const w = workerFor(hostKey);
  if (!w.hosts.has(hostKey)) {
    const rock = ask.rock();
    const msg: WorkerIn = { type: "host", key: hostKey, rock, ...(ask.frame ? { frame: ask.frame } : {}) };
    w.worker.postMessage(msg, [rock.position.buffer, rock.index.buffer]);
    w.hosts.add(hostKey);
  }
  const id = nextId++;
  return new Promise<GrowResult>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    const msg: WorkerIn = { type: "grow", id, host: hostKey, request: ask.request };
    w.worker.postMessage(msg);
  });
}

function queued(ask: GrowAsk, key: string): Promise<GrowResult> {
  return new Promise<GrowResult>((resolve, reject) => {
    const run = (): void => {
      busy.set(ask.id, null);
      send(ask)
        .then(resolve, reject)
        .finally(() => {
          const next = busy.get(ask.id);
          busy.delete(ask.id);
          next?.start();
        });
    };
    if (!busy.has(ask.id)) {
      run();
      return;
    }
    const waitingNow = busy.get(ask.id);
    waitingNow?.drop();
    busy.set(ask.id, { key, start: run, drop: () => reject(SUPERSEDED) });
  });
}

export function requestGrowth(ask: GrowAsk): Promise<GrowResult | null> {
  const key = growthKey(ask.rockKey, ask.frame, ask.request);
  const cached = growths.get(key);
  if (cached) return cached;
  const p = trackPending(
    queued(ask, key)
      .then((result) => {
        if (result.warning) console.warn(`[render3d] ${ask.request.kind} ${ask.id}: ${result.warning}`);
        lastFor.set(ask.id, { key, result });
        failedFor.delete(ask.id);
        return result as GrowResult | null;
      })
      .catch((err: unknown) => {
        if (err === SUPERSEDED) {
          growths.delete(key);
          return undefined;
        }
        const why = err instanceof Error ? err.message : String(err);
        console.warn(`[render3d] ${ask.request.kind} ${ask.id} did not grow: ${why}`);
        failures.set(key, why);
        failedFor.set(ask.id, why);
        return null;
      })
      .then((r) => {
        changed();
        if (r === undefined) return null;
        grown.set(key, r);
        return r;
      }),
    `${ask.request.kind} ${ask.id}`,
  );
  growths.set(key, p);
  changed();
  if (growths.size > KEEP) {
    const oldest = growths.keys().next().value!;
    growths.delete(oldest);
    grown.delete(oldest);
    failures.delete(oldest);
  }
  return p;
}

// Each growth as three.js meshes, built once and mounted as often as it is
// drawn (`mountExport`: clones sharing its geometry and materials), as a
// loaded export is.
const built = new Map<string, GrownObject>();
export function grownFor(key: string, result: GrowResult, label: string): THREE.Object3D {
  let g = built.get(key);
  if (!g) {
    g = grownObject(result, label);
    built.set(key, g);
    if (built.size > KEEP) {
      const [oldest, gone] = built.entries().next().value!;
      built.delete(oldest);
      disposeGrown(gone);
    }
  }
  return g.root;
}

// What the editor's panel says of a decoration's growth: growing, what the
// last growth came to, or why the last one failed; and a call whenever any of
// that changes.
export interface GrowthStatus {
  growing: boolean;
  last?: { stats: Record<string, number>; ms: number; warning?: string };
  failure?: string;
}
const failedFor = new Map<string, string>();
const listeners = new Set<() => void>();
export function growthStatus(id: string): GrowthStatus {
  const last = lastFor.get(id)?.result;
  const failure = failedFor.get(id);
  return {
    growing: busy.has(id),
    ...(last ? { last: { stats: last.stats, ms: last.ms, ...(last.warning ? { warning: last.warning } : {}) } } : {}),
    ...(failure ? { failure } : {}),
  };
}
export function onGrowthChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function changed(): void {
  for (const l of listeners) l();
}

// Why a growth failed (the generator's message), for the editor's panel.
const failures = new Map<string, string>();
export function growthFailure(key: string): string | undefined {
  return failures.get(key);
}

// Drop a rock from the workers (a formation regenerated: its old file is no
// longer drawn).
export function forgetRock(rockKey: string): void {
  for (const w of pool) {
    if (!w) continue;
    for (const h of [...w.hosts]) {
      if (JSON.parse(h)[0] !== rockKey) continue;
      const msg: WorkerIn = { type: "forget", key: h };
      w.worker.postMessage(msg);
      w.hosts.delete(h);
    }
  }
}
