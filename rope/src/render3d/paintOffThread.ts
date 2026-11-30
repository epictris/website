// Procedural maps painted OFF the page's thread: the bouncy mushroom's cap
// (mushroomCapPaint.ts) and the roots' fallback bark (rootBarkPaint.ts), each
// a second or so of the editor's first build of `ball` when it was painted
// inline, before anything could be drawn (traces 2026-11-30).
//
// The textures are made at once over arrays holding a flat stand-in, so every
// material can wear them from its first frame; the worker paints the real
// maps and hands them back (transferred, in the order asked), and they are
// copied into those same arrays, so the one upload updates every material
// already wearing them. Tracked (`trackPending`), so a headless grab waits for
// the painted maps rather than photographing the stand-in.
//
// Off a page (a bun script: the light bake's export, the tests) there is no
// frame to keep, and the caller paints in place instead (`onPage`).

import type * as THREE from "three";
import { trackPending } from "./assets";

export function onPage(): boolean {
  return typeof document !== "undefined" && typeof Worker !== "undefined";
}

// `worker` starts the painter, which posts its maps as one array as soon as
// it starts; `paintHere` is the same painter, for a worker that cannot start.
export function paintOffThread(
  targets: readonly { data: Uint8Array; texture: THREE.Texture }[],
  worker: () => Worker,
  paintHere: () => readonly Uint8Array[],
  label: string,
): void {
  const land = (painted: readonly Uint8Array[]): void => {
    targets.forEach(({ data, texture }, i) => {
      data.set(painted[i]!);
      texture.needsUpdate = true;
    });
  };
  const w = worker();
  void trackPending(new Promise<void>((resolve) => {
    w.onmessage = (e: MessageEvent<Uint8Array[]>) => {
      w.terminate();
      land(e.data);
      resolve();
    };
    // A worker that cannot start (a page that refuses workers) costs the
    // paint the page's thread, as it always did, rather than the maps.
    w.onerror = (e) => {
      e.preventDefault();
      w.terminate();
      console.warn(`[render3d] ${label} worker failed (${e.message}); painting on the page`);
      land(paintHere());
      resolve();
    };
  }), label);
}
