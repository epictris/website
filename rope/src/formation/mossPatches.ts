import type { DecorationRequest } from "./decoration";
import type { PaintStamp } from "../level/levelFormat";

/** Independent paint regions, with room for dabs, the apron and displacement.
 * Erasers follow every region they can affect, in their original paint order;
 * an eraser never connects two otherwise independent regions. */
export function splitMossPatches(request: DecorationRequest): DecorationRequest[] {
  if (request.kind !== "moss" || request.layer || request.settings?.kind === "TEXTURE") return [request];
  const stamps = request.stamps ?? [];
  const positive = stamps.map((s, i) => s.s > 0 ? i : -1).filter(i => i >= 0);
  if (positive.length < 2) return [request];
  const value = (key: string, fallback: number): number => {
    const v = request.settings?.[key];
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  };
  const detail = Math.max(.01, value("detail", 1));
  const res = Math.max(.004, value("resolution", .05) / detail);
  // Deliberately conservative: nearby regions whose generated edges might
  // interact stay one job. Distances and stamp radii are host-local metres.
  const margin = Math.max(.5, 1.9 * value("dab_max", .05) / detail
    + Math.max(value("edge_apron", .03) / detail, 2 * res + .01)
    + value("stray_reach", .08) / detail + 2 * res + value("height_blur", .027) / detail
    + value("volume", 1.5) * (value("floor", .001) + value("lift", .09)) / detail);
  const touches = (a: PaintStamp, b: PaintStamp) => {
    const r = a.r + b.r + 2 * margin;
    const x = a.p[0] - b.p[0], y = a.p[1] - b.p[1], z = a.p[2] - b.p[2];
    return x*x + y*y + z*z <= r*r;
  };
  const parent = positive.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  for (let i = 0; i < positive.length; ++i) for (let j = 0; j < i; ++j) {
    if (touches(stamps[positive[i]], stamps[positive[j]])) parent[root(i)] = root(j);
  }
  const groups = new Map<number, Set<number>>();
  positive.forEach((s, i) => {
    const key = root(i);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(s);
  });
  if (groups.size === 1) return [request];
  return [...groups.values()].map(group => ({
    ...request,
    // Keep the seed independent of group order, count and other patches.
    stamps: stamps.filter((s, i) => group.has(i)
      || (s.s < 0 && [...group].some(j => touches(s, stamps[j])))),
  }));
}
