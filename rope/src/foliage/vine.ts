// A hanging vine (tools/blender/foliage/vine.py, ported step for step): a
// stem that crawls over its rock from a root, follows the surface downhill
// while it clings, lets go at an overhang or a steep side and hangs, and
// carries painted leaves along its length. Same constants, same order of hash
// draws, same early-outs as the Python, so the same rock, root and settings
// grow the same vine. Lengths are metres, in Blender's z-up world.

import { Builder } from "./builder";
import { DOWN, UP, hexLinear, jround, mixRgb, rand, smoothstep, tangentOn, type RGB } from "./hash";
import { LEAVES, PAINTED_LEAVES, SILHOUETTE_LEAVES, byLight, cardUv, palette, type Piece } from "./library";
import { placedTexel } from "./lod";
import { NO_AVOID, type Avoid, type Surface } from "./surface";
import { GrowthError, type PlantContext, type PlantOutput } from "./types";
import { V, rotate } from "./vec";

export interface VineParams {
  lodTexel: number; // world-space generation error budget; authored settings stay unchanged
  length: number;
  radius: number;
  cling: number;
  bend: number;
  leafSpacing: number;
  leafSize: number;
  leafAngle: number;
  variation: number;
  seed: number;
  natural: boolean;
  paintTint: number;
  leaves: readonly Piece[]; // the pieces to pick from
  // The colours the leaves are tinted toward (linear), in any order.
  palette: readonly RGB[];
}

// Something a leaf must not pass through: a stem sphere, or a placed leaf
// (its bounding sphere and its card's frame, for a near enough "is this point
// inside that leaf's blade" test).
interface Obstacle {
  centre: V;
  radius: number;
  points: V[] | null;
  cardCentre?: V;
  axis?: V;
  width?: V;
  face?: V;
  halfLength?: number;
  halfWidth?: number;
}

function insideBlade(pts: readonly V[], card: Obstacle, thickness: number): number {
  let n = 0;
  for (const p of pts) {
    const rel = p.sub(card.cardCentre!);
    const x = rel.dot(card.width!) / card.halfWidth!;
    const y = rel.dot(card.axis!) / card.halfLength!;
    if (x * x + y * y < 0.8 && Math.abs(rel.dot(card.face!)) < thickness) n++;
  }
  return n;
}

function leafObstacle(vertices: V[], base: V, axis: V, width: V, face: V, size: number, piece: Piece): Obstacle {
  const centre = base.add(axis.mul((0.5 - piece.baseUv[1]) * size)).add(width.mul((0.5 - piece.baseUv[0]) * size * piece.aspect));
  const halfLength = size / 2;
  const halfWidth = (size * piece.aspect) / 2;
  return { centre, radius: Math.hypot(halfLength, halfWidth) * 1.05, cardCentre: centre, axis, width, face, halfLength, halfWidth, points: vertices };
}

function collides(cand: Obstacle, other: Obstacle, size: number): boolean {
  if (cand.centre.sub(other.centre).length > cand.radius + other.radius) return false;
  if (other.points === null) return cand.points!.some((p) => p.sub(other.centre).length < other.radius);
  const thick = Math.max(size, other.halfLength! * 2) * 0.13;
  return insideBlade(cand.points!, other, thick) >= 2 || insideBlade(other.points, cand, thick) >= 2;
}

// vine.py `grow`: the vine from `root` (a world point on or near the
// surface), with the surface `normal` there and the crawl `direction`.
// Throws GrowthError (the Python's VineError) when it cannot.
export function grow(surface: Surface, root: V, normal0: V, direction0: V, p: VineParams, avoid: Avoid = NO_AVOID): { out: Builder; stats: { leaves: number; length: number; release: number; points: number } } {
  const clearance = p.radius + 0.002;
  const step = Math.min(0.035, Math.max(0.012, p.radius * 2));
  const anchor = surface.nearest(root);
  if (anchor === null || anchor.distance > Math.max(0.1, p.radius * 4)) throw new GrowthError("the root is off its host: move it back onto the surface");
  let normal = normal0.normalized();
  // The given normal settles an anchor exactly on an edge.
  if (normal.dot(anchor.normal) < -0.1) normal = anchor.normal;
  let current = surface.project(anchor.point.add(normal.mul(clearance)), clearance);
  let direction = tangentOn(direction0.normalized(), normal);
  const points: V[] = [current];
  const normals: V[] = [normal];
  const supported: boolean[] = [true];
  let hanging = false;
  let length = 0;
  let release = -1;
  const phase = rand(p.seed, 0, 91) * Math.PI * 2;
  const maxSteps = Math.ceil(p.length / step) * 5 + 100;
  let i = 0;
  while (length < p.length - 1e-7 && i < maxSteps) {
    i++;
    const ds = Math.min(step, p.length - length);
    let contact = false;
    if (!hanging) {
      const downhill = tangentOn(DOWN, normal);
      const slope = Math.sqrt(Math.max(0, 1 - normal.z * normal.z));
      const side = direction.cross(normal).normalized();
      const wander = Math.sin(length * 3.7 + phase) * 0.1 * p.variation;
      direction = tangentOn(direction.add(downhill.mul(ds * slope * 1.4)).add(side.mul(ds * wander)), normal);
    } else {
      const soft = 0.06 + p.bend * 0.24;
      const d = direction.lerp(DOWN, Math.min(0.35, ds / soft));
      direction = new V(
        d.x + Math.sin(length * 2.4 + phase) * ds * 0.07 * p.variation,
        d.y - Math.sin(length * 3.1 + phase * 0.7) * ds * 0.05 * p.variation,
        d.z,
      ).normalized();
    }
    let nxt = current.add(direction.mul(ds));
    const hit = surface.nearest(nxt, clearance + ds * 1.5);
    if (!hanging && hit !== null && hit.normal.z >= -0.65 * p.cling && hit.normal.dot(normal) > -0.35 && hit.distance < clearance + ds * (0.5 + p.cling)) {
      // Follow a local connected surface; a side or an undercut lets go at low cling.
      if (hit.normal.z < 0.3 - p.cling * 0.75 && direction.z < -0.2) {
        hanging = true;
      } else {
        normal = hit.normal;
        nxt = hit.point.add(normal.mul(clearance));
        contact = true;
      }
    } else if (!hanging) {
      hanging = true;
    }
    if (hanging && release < 0) release = points.length;
    nxt = surface.project(nxt, clearance);
    // The projections also round a sharp lip. The whole segment is tested,
    // since its ends alone miss thin ledges and corners.
    for (let k = 0; k < 5; k++) {
      const mid = current.lerp(nxt, 0.5);
      const projected = surface.project(mid, clearance);
      if (projected.sub(mid).lengthSquared < 1e-12) break;
      nxt = surface.project(nxt.add(projected.sub(mid).mul(2)), clearance);
    }
    if (!surface.clear(current, nxt, clearance * 0.95)) {
      // A difficult hollow: a smaller step forward, never a jump through
      // the rock or onto its other side.
      nxt = surface.project(current.add(direction.mul(ds * 0.25)), clearance * 1.08);
      if (!surface.clear(current, nxt, clearance * 0.9)) throw new GrowthError("the vine is trapped in a narrow crevice: move its root or turn it a little");
    }
    let advance = current.sub(nxt).length;
    if (advance < ds * 0.03) {
      hanging = true;
      direction = direction.add(normal.mul(0.3)).normalized();
      continue;
    }
    if (advance > p.length - length) {
      nxt = current.lerp(nxt, (p.length - length) / advance);
      advance = p.length - length;
    }
    const actual = nxt.sub(current).normalized();
    direction = direction.lerp(actual, 0.65).normalized();
    const near = surface.nearest(nxt, clearance * 1.5);
    if (near !== null) {
      normal = near.normal;
      contact = contact || near.signed < clearance * 1.3;
    } else {
      // Carry the outward direction along without flipping it.
      normal = tangentOn(normal, direction);
    }
    points.push(nxt);
    normals.push(normal);
    supported.push(contact);
    current = nxt;
    length += advance;
  }
  if (length < p.length - 0.001) throw new GrowthError("the vine cannot reach its length on this surface");

  const out = new Builder(p.lodTexel);
  const along = [0];
  for (let k = 1; k < points.length; k++) along.push(along[k - 1]! + points[k]!.sub(points[k - 1]!).length);
  let stemColour: (f: number) => RGB;
  if (p.natural) {
    // Woody brown at the root, ripening to green, fresh green at the tip.
    const wood = hexLinear("#5b4a33");
    const green = hexLinear("#4b6a30");
    const fresh = hexLinear("#6f9440");
    stemColour = (f) => (f < 0.45 ? mixRgb(wood, green, f / 0.45) : mixRgb(green, fresh, (f - 0.45) / 0.55));
  } else {
    const flat = hexLinear("#506237");
    stemColour = () => flat;
  }
  out.tube(points, p.radius, stemColour);
  // The stem as a chain of spheres (every ~6 cm), so leaves keep off it.
  // (As in the Python, nothing ever tests a leaf against these: only the
  // placed leaves are.)
  const obstacles: Obstacle[] = [];
  let last = -1;
  for (let k = 0; k < points.length; k++) {
    if (last >= 0 && along[k]! - along[last]! < 0.06) continue;
    obstacles.push({ centre: points[k]!, radius: p.radius * 1.8 + 0.01, points: null });
    last = k;
  }
  const count = leaves(out, points, normals, supported, along, surface, p, avoid, obstacles);
  return { out, stats: { leaves: count, length, release, points: points.length } };
}

const TINT_SCALE = 0.62; // tinted silhouettes, as the scene's lights and exposure want them
const PAINT_SCALE = 0.6; // painted leaves, already shaded in their paint

function leaves(out: Builder, points: V[], normals: V[], supported: boolean[], along: number[], surface: Surface, p: VineParams, avoid: Avoid, obstacles: Obstacle[]): number {
  const total = along[along.length - 1]!;
  const pool = p.leaves.length ? [...p.leaves] : [...LEAVES];
  const shades = p.palette;
  const ordered = byLight(shades);
  const natural = p.natural;
  const [cols, rows] = natural ? [4, 5] : [2, 4];
  const stalkColour = hexLinear("#5f8a3a");
  const stalks: V[][] = [];
  const placed: Obstacle[] = [];
  const state = { segment: 1, count: 0 };

  const buildLeaf = (key: number, target: number, sideSign: number, sizeMul: number): boolean => {
    const r = (salt: number): number => rand(p.seed, key, salt);
    const piece = pool[Math.trunc(r(7) * pool.length) % pool.length]!;
    let seg = state.segment;
    while (seg < along.length - 1 && along[seg]! < target) seg++;
    state.segment = seg;
    const t = (target - along[seg - 1]!) / (along[seg]! - along[seg - 1]!);
    const root = points[seg - 1]!.lerp(points[seg]!, t);
    const tangent = points[seg]!.sub(points[seg - 1]!).normalized();
    const outward = tangentOn(normals[seg - 1]!.lerp(normals[seg]!, t), tangent);
    const side = tangent.cross(outward).normalized().mul(sideSign);
    const age = Math.min(1, target / Math.max(total, 1e-6));
    const hanging = !supported[seg];
    const angle = ((p.leafAngle + (r(1) - 0.5) * 28 * p.variation) * Math.PI) / 180;
    let size = sizeMul * p.leafSize * piece.scale * (0.8 + r(4) * 0.35 * p.variation) * (0.5 + 0.5 * Math.min(1, (total - target) / 0.5));
    let stalkOut: V;
    let petiole: number;
    let axis: V;
    let face: V;
    if (natural) {
      // Older leaves near the root are larger, young ones at the tip smaller.
      size *= 1.15 - 0.45 * Math.pow(age, 1.2);
      // Stalks leave the stem sideways and a little out, away from the rock.
      stalkOut = side.mul(Math.sin(angle)).add(outward.mul(0.55 + 0.25 * r(2))).normalized();
      petiole = size * (0.25 + 0.3 * r(9) * (0.5 + p.variation));
      if (hanging) {
        // Gravity: the blade droops tip down, its face turned out to the light.
        const droop = 0.62 + (r(10) - 0.5) * 0.35 * p.variation;
        axis = stalkOut.lerp(DOWN, droop).normalized();
        face = tangentOn(outward.add(stalkOut.mul(0.4)).add(side.mul((r(3) - 0.5) * 0.6 * p.variation)), axis);
      } else {
        // On the rock the blade lies close to it, leaning a little downhill.
        axis = tangent.mul(Math.cos(angle)).add(side.mul(Math.sin(angle)));
        axis = axis.add(tangentOn(DOWN, outward).mul(0.25)).add(outward.mul(0.12)).normalized();
        face = tangentOn(outward.add(side.mul((r(3) - 0.5) * 0.4 * p.variation)), axis);
      }
    } else {
      axis = tangent.mul(Math.cos(angle)).add(side.mul(Math.sin(angle)));
      // Supported leaves lift clear of the surface; hanging ones turn about the stem.
      axis = axis.add(outward.mul(supported[seg] ? 0.55 : 0.18 + (r(2) - 0.5) * p.variation)).normalized();
      face = outward.add(side.mul((r(3) - 0.5) * 0.7 * p.variation));
      stalkOut = axis;
      petiole = size * 0.16;
    }
    // The blade's curve: cupped across the midrib, arched along it, the tip curling back.
    const cup = natural ? 0.1 + 0.08 * r(11) * p.variation : 0;
    const arch = natural ? 0.05 + 0.05 * r(12) : 0;
    const curl = natural ? 0.08 + 0.1 * r(13) * (0.5 + p.variation) : 0;
    let ok = false;
    let cand: Obstacle | null = null;
    let base = root;
    let ctrl = root;
    let width = new V(0, 0, 0);
    let vertices: V[] = [];
    for (let attempt = 0; attempt < 8; attempt++) {
      face = tangentOn(face, axis);
      width = axis.cross(face).normalized();
      base = root.add(stalkOut.mul(petiole)).add(outward.mul(p.radius));
      // The stalk arches: up and out before the blade falls (hanging), or off the rock (crawling).
      const liftDir = natural ? (hanging ? UP : outward) : stalkOut;
      ctrl = root.add(stalkOut.mul(petiole * 0.45)).add(liftDir.mul(natural ? petiole * 0.35 : 0));
      if (natural && hanging) base = base.add(UP.mul(petiole * 0.15));
      vertices = [];
      for (let row = 0; row <= rows; row++) {
        const v = row / rows;
        for (let col = 0; col <= cols; col++) {
          const u = col / cols;
          const across = 2 * u - 1;
          let lift: number;
          if (natural) lift = cup * across * across + arch * Math.sin(v * Math.PI) - curl * Math.pow(Math.max(0, v - 0.55) / 0.45, 2);
          else lift = (col === 1 ? 0.045 : 0) * Math.sin(v * Math.PI);
          vertices.push(
            base
              .add(axis.mul((v - piece.baseUv[1]) * size))
              .add(width.mul((u - piece.baseUv[0]) * size * piece.aspect))
              .add(face.mul(lift * size)),
          );
        }
      }
      const rockClear = vertices.every((q) => offRock(surface, q, size)) && surface.clear(root, base, p.radius * 0.2);
      // Leaves keep out of this vine's other leaves and stem, and out of other plants.
      let leafClear = true;
      if (natural && rockClear) {
        const c = leafObstacle(vertices, base, axis, width, face, size, piece);
        cand = c;
        leafClear = !placed.some((other) => collides(c, other, size)) && !avoid.hitsAny(vertices);
      }
      if (rockClear && leafClear) {
        ok = true;
        break;
      }
      if (!rockClear) {
        axis = axis.add(outward.mul(0.55)).normalized();
        size *= 0.86;
      } else {
        // Swing the leaf about the stem, alternating sides, a little smaller.
        const sign = attempt % 2 ? -1 : 1;
        axis = rotate(axis, tangent, sign * 0.5 * (1 + attempt * 0.3)).normalized();
        stalkOut = rotate(stalkOut, tangent, sign * 0.35).normalized();
        size *= 0.92;
      }
    }
    if (!ok) return false;
    let shade: RGB;
    if (natural) {
      // By age: dark mature greens at the root, fresh light ones at the tip, with some spread.
      const spread = (r(8) - 0.5) * ordered.length * 0.45 * (0.4 + p.variation);
      const k = jround(age * (ordered.length - 1) + spread);
      shade = ordered[Math.min(ordered.length - 1, Math.max(0, k))]!;
    } else {
      shade = shades[Math.trunc(r(8) * shades.length) % shades.length]!;
    }
    let scale = TINT_SCALE;
    if (piece.keepColour) {
      // A painted leaf keeps its colours; Paint Tint shifts its average toward
      // the chosen green, keeping its painted light and dark.
      if (p.paintTint > 0) {
        const avg = piece.avg ?? hexLinear("#7aa744");
        const ratio: RGB = [shade[0] / Math.max(avg[0], 1e-3), shade[1] / Math.max(avg[1], 1e-3), shade[2] / Math.max(avg[2], 1e-3)];
        shade = mixRgb([1, 1, 1], ratio, p.paintTint);
      } else {
        shade = [1, 1, 1];
      }
      scale = PAINT_SCALE * (natural ? 0.9 + 0.16 * age : 1);
    }
    const tone = (0.92 + r(5) * 0.16 * (0.4 + p.variation)) * scale;
    const offset = out.length;
    vertices.forEach((q, idx) => {
      const col = idx % (cols + 1);
      const row = Math.floor(idx / (cols + 1));
      let f = 1;
      if (natural) {
        // Inside the leaf: darker at the base, a lighter midrib, a slightly darker rim.
        const v = row / rows;
        const across = Math.abs((2 * col) / cols - 1);
        f = (0.86 + 0.2 * smoothstep(v, 0, 0.6)) * (col * 2 === cols ? 1.08 : 1) * (1 - 0.07 * across * across);
      }
      out.vertex(q, cardUv(piece, col / cols, row / rows), [shade[0] * tone * f, shade[1] * tone * f, shade[2] * tone * f]);
    });
    out.grid(offset, rows, cols);
    // The stalk: a short quadratic curve root -> ctrl -> base.
    const path: V[] = [];
    for (let k = 0; k < 5; k++) {
      const s = k / 4;
      path.push(
        root
          .mul((1 - s) * (1 - s))
          .add(ctrl.mul(2 * s * (1 - s)))
          .add(base.mul(s * s)),
      );
    }
    stalks.push(path);
    const ob = cand ?? leafObstacle(vertices, base, axis, width, face, size, piece);
    placed.push(ob);
    obstacles.push(ob);
    state.count++;
    return true;
  };

  let node = 0;
  let target = p.leafSpacing * 0.55;
  while (target < total - 0.045) {
    const key = node;
    const r = (salt: number): number => rand(p.seed, key, salt);
    const sideSign = node % 2 ? -1 : 1;
    if (natural) {
      // An uneven rhythm: now and then a leaf missing, now and then a pair.
      if (!(r(20) < 0.08 + 0.08 * p.variation)) {
        buildLeaf(node, target, sideSign, 1);
        if (r(21) < 0.1 + 0.12 * p.variation) buildLeaf(node + 1_000_000, target, -sideSign, 0.78);
      }
      const gap = r(22) < 0.07 ? 1.7 : 1;
      target += p.leafSpacing * gap * (1 + (r(6) - 0.5) * 0.9 * p.variation);
    } else {
      buildLeaf(node, target, sideSign, 1);
      target += p.leafSpacing * (1 + (r(6) - 0.5) * 0.5 * p.variation);
    }
    node++;
  }
  const stalkRadius = p.radius * (natural ? 0.32 : 0.36);
  for (const path of stalks) out.tube(path, stalkRadius, () => stalkColour);
  return state.count;
}

function offRock(surface: Surface, q: V, size: number): boolean {
  const hit = surface.nearest(q, size);
  return hit === null || hit.signed >= 0.002;
}

// settings.py `vine_params(scale=1)` from a decoration's settings.
export function vineParams(ctx: PlantContext, lodTexel: number): VineParams {
  const v = ctx.values;
  const painted = v("painted_leaves") as boolean[];
  const silhouettes = v("silhouette_leaves") as boolean[];
  const leaves = [...PAINTED_LEAVES.filter((_p, i) => painted[i] === true), ...SILHOUETTE_LEAVES.filter((_p, i) => silhouettes[i] === true)];
  return {
    lodTexel,
    length: v("vine_length") as number,
    radius: v("vine_radius") as number,
    cling: v("cling") as number,
    bend: v("bend") as number,
    leafSpacing: v("leaf_spacing") as number,
    leafSize: v("vine_leaf_size") as number,
    leafAngle: v("leaf_angle") as number,
    variation: v("variation") as number,
    seed: ctx.seed,
    natural: v("natural") as boolean,
    paintTint: v("paint_tint") as number,
    leaves,
    palette: palette(v("palette") as string[]),
  };
}

// What foliage/ops.py `rebuild` does for a VINE: the detail budget from the
// plant's nearest possible depth (settings.py `reach` at scale 1), then the
// vine, as one part in the world.
export function growVine(ctx: PlantContext): PlantOutput {
  const v = ctx.values;
  const reach = (v("vine_length") as number) + 2 * (v("vine_leaf_size") as number) + 0.1;
  const texel = placedTexel(ctx.root.y - reach, ctx.slope);
  const { out, stats } = grow(ctx.host.surface, ctx.root, ctx.normal, ctx.direction, vineParams(ctx, texel));
  const arrays = out.arrays();
  return {
    parts: [{ name: "vine", arrays, look: { look: "foliage" }, castShadow: true }],
    stats: { leaves: stats.leaves, triangles: arrays.index.length / 3 },
  };
}
