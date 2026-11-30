// The worker the plants grow in (docs/foliage.md), so a growth never holds a
// frame: the page hands it a rock once (`host`) and then asks for growths on
// it (`grow`), and every array of the answer is transferred, not copied.
//
// A rock's bounding volume hierarchy is built once per rock and frame and
// kept for as long as the page asks for it; the page drops one it no longer
// draws (`forget`).

import { grow, prepareHost, type GrowRequest, type RockMesh } from "./grow";
import type { DecorationFrame } from "../formation/decoration";
import type { HostRock } from "./types";

export type WorkerIn =
  | { type: "host"; key: string; rock: RockMesh; frame?: DecorationFrame }
  | { type: "grow"; id: number; host: string; request: GrowRequest }
  | { type: "forget"; key: string };

export type WorkerOut =
  | { type: "grown"; id: number; result: import("./grow").GrowResult }
  | { type: "failed"; id: number; error: string };

const hosts = new Map<string, { rock: RockMesh; frame?: DecorationFrame; built?: HostRock }>();

const post = (msg: WorkerOut, transfer: Transferable[] = []): void => (self as unknown as Worker).postMessage(msg, transfer);

self.onmessage = (e: MessageEvent<WorkerIn>) => {
  const msg = e.data;
  if (msg.type === "host") {
    hosts.set(msg.key, { rock: msg.rock, ...(msg.frame ? { frame: msg.frame } : {}) });
    return;
  }
  if (msg.type === "forget") {
    hosts.delete(msg.key);
    return;
  }
  const h = hosts.get(msg.host);
  if (!h) {
    post({ type: "failed", id: msg.id, error: `the worker has no rock ${msg.host}` });
    return;
  }
  try {
    h.built ??= prepareHost(h.rock, h.frame);
    const result = grow(h.built, msg.request);
    const transfer: Transferable[] = [];
    for (const p of result.parts) {
      transfer.push(p.position.buffer, p.normal.buffer, p.uv.buffer, p.color.buffer, p.index.buffer);
      for (const a of Object.values(p.attributes)) transfer.push(a.array.buffer);
      if (p.look.look === "biolume") {
        transfer.push(p.look.emission.data.buffer);
        if (p.look.paint) transfer.push(p.look.paint.data.buffer);
      }
    }
    post({ type: "grown", id: msg.id, result }, transfer as Transferable[]);
  } catch (err) {
    post({ type: "failed", id: msg.id, error: err instanceof Error ? err.message : String(err) });
  }
};
