// A decoration carried onto its formation's new rock after a regenerate
// (docs/formations.md, "Decorations"). DOM-free, so the editor (on a Generate
// that lands, `DecorationController.afterRegenerate`) and
// scripts/formation-build-level.ts (on a rock it rebuilt) carry by the one
// rule.
//
// A decoration stands on the ROCK, not on its guide: its `onRock` is a point
// of the drawn rock with the rock's normal there, and a painted one's strokes
// are such points too. A regenerate rearranges the rock facet by facet, so
// each point is taken to the nearest point of the new rock, among the faces
// turned its way (so one on the front of a thin fin does not land on the
// back), with that face's normal. One that would move further than
// MOVE_LIMIT is lost: the rock under it has gone, and nothing guesses where
// it went.

import { TriangleTree } from "../foliage/surface";
import { V } from "../foliage/vec";
import type { RockMesh } from "../foliage/grow";
import type { DecorationAnchor, PaintStamp } from "../level/levelFormat";

// How far a regenerate may carry a decoration's point before it is lost, metres.
export const MOVE_LIMIT = 0.5;

// A rock's triangles, for the nearest-point question, in the frame its
// points are in (the formation's, as every decoration point is).
export function rockTree(rock: RockMesh): TriangleTree {
  return new TriangleTree(rock.position, rock.index);
}

// The point of the rock nearest `a.p` within `limit`, on a face turned the
// way `a.n` is, with that face's normal; null when there is none so near.
export function nearestOnRock(tree: TriangleTree, a: DecorationAnchor, limit = Infinity): DecorationAnchor | null {
  const n = new V(...a.n);
  const hit = tree.nearest(new V(...a.p), limit, (t) => tree.faceNormal(t).dot(n) > 0);
  if (!hit) return null;
  const fn = hit.faceNormal;
  return { p: [hit.point.x, hit.point.y, hit.point.z], n: [fn.x, fn.y, fn.z] };
}

// A placed decoration's point carried onto the new rock, or `lost` with the
// old point kept when the new rock has nothing within MOVE_LIMIT.
export function carryPoint(tree: TriangleTree, a: DecorationAnchor): { onRock: DecorationAnchor; lost: boolean } {
  const now = nearestOnRock(tree, a, MOVE_LIMIT);
  return now ? { onRock: now, lost: false } : { onRock: a, lost: true };
}

// A painted decoration's strokes carried onto the new rock: each stroke's
// point as a placed one's is, its radius and strength kept. One that finds no
// rock within MOVE_LIMIT is kept as it was, and counted.
export function carryStrokes(tree: TriangleTree, strokes: readonly PaintStamp[]): { strokes: PaintStamp[]; lost: number } {
  let lost = 0;
  const out = strokes.map((s) => {
    const now = nearestOnRock(tree, s, MOVE_LIMIT);
    if (!now) {
      lost++;
      return s;
    }
    return { p: now.p, n: now.n, r: s.r, s: s.s } satisfies PaintStamp;
  });
  return { strokes: out, lost };
}
