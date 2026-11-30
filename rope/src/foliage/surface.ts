// The rock a plant grows on, as the generators ask about it
// (tools/blender/foliage/surface.py `Surface`): its triangles in a bounding
// volume hierarchy, for the nearest point to a point and for rays. Blender's
// BVHTree answered these in the add-on; this is the same two questions over
// the same triangles, so a ported generator asks exactly what it asked there.
//
// Everything is in the generators' world (Blender's axes, z up, metres).

import { V } from "./vec";

export interface Hit {
  // The nearest point of the surface, the face's unit normal there, which
  // triangle, and the distance.
  point: V;
  faceNormal: V;
  index: number;
  distance: number;
}

export interface Contact {
  point: V;
  // At a convex corner the separating vector; on a flat face its normal.
  normal: V;
  distance: number;
  // Negative behind the surface.
  signed: number;
}

const LEAF = 4;

export class TriangleTree {
  readonly co: Float64Array;
  readonly tri: Uint32Array;
  // Per triangle: its unit normal.
  private readonly fn: Float64Array;
  // Nodes: bounds (6), then either [first, count] of a leaf (count > 0) or
  // [right child, 0] of an inner node (its left child is the next node).
  private readonly box: Float64Array;
  private readonly link: Int32Array;
  private readonly order: Uint32Array;
  private nodes = 0;

  // `co` the points (x, y, z a point), `tri` three point indices a triangle.
  // Triangles with no area are left out, as surface.py leaves them out.
  constructor(co: ArrayLike<number>, tri: ArrayLike<number>) {
    this.co = Float64Array.from(co);
    const kept: number[] = [];
    const fn: number[] = [];
    for (let t = 0; t < tri.length; t += 3) {
      const a = tri[t]! * 3;
      const b = tri[t + 1]! * 3;
      const c = tri[t + 2]! * 3;
      const ux = this.co[b]! - this.co[a]!;
      const uy = this.co[b + 1]! - this.co[a + 1]!;
      const uz = this.co[b + 2]! - this.co[a + 2]!;
      const vx = this.co[c]! - this.co[a]!;
      const vy = this.co[c + 1]! - this.co[a + 1]!;
      const vz = this.co[c + 2]! - this.co[a + 2]!;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (0.5 * l <= 1e-12) continue;
      kept.push(tri[t]!, tri[t + 1]!, tri[t + 2]!);
      fn.push(nx / l, ny / l, nz / l);
    }
    if (!kept.length) throw new Error("the host has no usable faces");
    this.tri = Uint32Array.from(kept);
    this.fn = Float64Array.from(fn);
    const n = this.tri.length / 3;
    this.order = new Uint32Array(n);
    for (let i = 0; i < n; i++) this.order[i] = i;
    // A median split can leave as few as two triangles in a leaf (five split
    // as two and three), so up to n / 2 leaves and n nodes, not n / LEAF.
    const cap = 2 * n + 1;
    this.box = new Float64Array(cap * 6);
    this.link = new Int32Array(cap * 2);
    const centre = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        centre[i * 3 + k] = (this.co[this.tri[i * 3]! * 3 + k]! + this.co[this.tri[i * 3 + 1]! * 3 + k]! + this.co[this.tri[i * 3 + 2]! * 3 + k]!) / 3;
      }
    }
    this.build(0, n, centre);
  }

  get triangles(): number {
    return this.tri.length / 3;
  }

  private build(first: number, count: number, centre: Float64Array): number {
    const node = this.nodes++;
    let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = first; i < first + count; i++) {
      const t = this.order[i]!;
      for (let j = 0; j < 3; j++) {
        const p = this.tri[t * 3 + j]! * 3;
        const x = this.co[p]!, y = this.co[p + 1]!, z = this.co[p + 2]!;
        if (x < lx) lx = x;
        if (y < ly) ly = y;
        if (z < lz) lz = z;
        if (x > hx) hx = x;
        if (y > hy) hy = y;
        if (z > hz) hz = z;
      }
      const x = centre[t * 3]!, y = centre[t * 3 + 1]!, z = centre[t * 3 + 2]!;
      if (x < cx0) cx0 = x;
      if (y < cy0) cy0 = y;
      if (z < cz0) cz0 = z;
      if (x > cx1) cx1 = x;
      if (y > cy1) cy1 = y;
      if (z > cz1) cz1 = z;
    }
    this.box.set([lx, ly, lz, hx, hy, hz], node * 6);
    if (count <= LEAF) {
      this.link[node * 2] = first;
      this.link[node * 2 + 1] = count;
      return node;
    }
    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    // Median split along the longest axis of the centres: the lower half's
    // centres no greater than the upper half's, by a partition (a sort did
    // the same work n log n times over, 1 s for a 455k-triangle rock).
    const half = count >> 1;
    selectNth(this.order, first, first + count - 1, first + half, centre, axis);
    this.build(first, half, centre);
    const right = this.build(first + half, count - half, centre);
    this.link[node * 2] = right;
    this.link[node * 2 + 1] = 0;
    return node;
  }

  private boxDistanceSq(node: number, x: number, y: number, z: number): number {
    const b = this.box;
    const o = node * 6;
    const dx = Math.max(b[o]! - x, 0, x - b[o + 3]!);
    const dy = Math.max(b[o + 1]! - y, 0, y - b[o + 4]!);
    const dz = Math.max(b[o + 2]! - z, 0, z - b[o + 5]!);
    return dx * dx + dy * dy + dz * dz;
  }

  // The nearest point of the surface to `p` within `maxDist`, or null
  // (Blender's `BVHTree.find_nearest`); of the triangles `accept` keeps when
  // it is given (a decoration carried onto a new rock takes only faces turned
  // its way, src/formation/decorationCarry.ts).
  nearest(p: V, maxDist = Infinity, accept?: (t: number) => boolean): Hit | null {
    let best = maxDist * maxDist;
    let bestT = -1;
    let bx = 0, by = 0, bz = 0;
    const out = [0, 0, 0];
    const stack: number[] = [0];
    while (stack.length) {
      const node = stack.pop()!;
      if (this.boxDistanceSq(node, p.x, p.y, p.z) >= best) continue;
      const count = this.link[node * 2 + 1]!;
      if (count > 0) {
        const first = this.link[node * 2]!;
        for (let i = first; i < first + count; i++) {
          const t = this.order[i]!;
          if (accept && !accept(t)) continue;
          const d = this.closestOnTriangle(t, p.x, p.y, p.z, out);
          if (d < best) {
            best = d;
            bestT = t;
            bx = out[0]!;
            by = out[1]!;
            bz = out[2]!;
          }
        }
      } else {
        const left = node + 1;
        const right = this.link[node * 2]!;
        const dl = this.boxDistanceSq(left, p.x, p.y, p.z);
        const dr = this.boxDistanceSq(right, p.x, p.y, p.z);
        // Nearer child last, so it is searched first.
        if (dl < dr) {
          stack.push(right, left);
        } else {
          stack.push(left, right);
        }
      }
    }
    if (bestT < 0) return null;
    return { point: new V(bx, by, bz), faceNormal: this.faceNormal(bestT), index: bestT, distance: Math.sqrt(best) };
  }

  faceNormal(t: number): V {
    return new V(this.fn[t * 3]!, this.fn[t * 3 + 1]!, this.fn[t * 3 + 2]!);
  }

  // The nearest hit of a ray from `origin` along the unit `dir` within
  // `distance`, either side of a face (Blender's `BVHTree.ray_cast`).
  rayCast(origin: V, dir: V, distance = Infinity): Hit | null {
    let best = distance;
    let bestT = -1;
    const ox = origin.x, oy = origin.y, oz = origin.z;
    const dx = dir.x, dy = dir.y, dz = dir.z;
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    const stack: number[] = [0];
    const b = this.box;
    while (stack.length) {
      const node = stack.pop()!;
      const o = node * 6;
      // Slab test.
      let t0 = 0, t1 = best;
      let a = (b[o]! - ox) * ix, c = (b[o + 3]! - ox) * ix;
      t0 = Math.max(t0, Math.min(a, c));
      t1 = Math.min(t1, Math.max(a, c));
      a = (b[o + 1]! - oy) * iy;
      c = (b[o + 4]! - oy) * iy;
      t0 = Math.max(t0, Math.min(a, c));
      t1 = Math.min(t1, Math.max(a, c));
      a = (b[o + 2]! - oz) * iz;
      c = (b[o + 5]! - oz) * iz;
      t0 = Math.max(t0, Math.min(a, c));
      t1 = Math.min(t1, Math.max(a, c));
      // NaN (a ray along a slab's face) passes, as it should.
      if (t0 > t1) continue;
      const count = this.link[node * 2 + 1]!;
      if (count > 0) {
        const first = this.link[node * 2]!;
        for (let i = first; i < first + count; i++) {
          const t = this.order[i]!;
          const h = this.intersect(t, ox, oy, oz, dx, dy, dz);
          if (h >= 0 && h < best) {
            best = h;
            bestT = t;
          }
        }
      } else {
        stack.push(this.link[node * 2]!, node + 1);
      }
    }
    if (bestT < 0) return null;
    return { point: new V(ox + dx * best, oy + dy * best, oz + dz * best), faceNormal: this.faceNormal(bestT), index: bestT, distance: best };
  }

  // Möller-Trumbore, two-sided: the distance along the ray, or -1.
  private intersect(t: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number {
    const co = this.co;
    const a = this.tri[t * 3]! * 3, b = this.tri[t * 3 + 1]! * 3, c = this.tri[t * 3 + 2]! * 3;
    const e1x = co[b]! - co[a]!, e1y = co[b + 1]! - co[a + 1]!, e1z = co[b + 2]! - co[a + 2]!;
    const e2x = co[c]! - co[a]!, e2y = co[c + 1]! - co[a + 1]!, e2z = co[c + 2]! - co[a + 2]!;
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-14) return -1;
    const inv = 1 / det;
    const sx = ox - co[a]!, sy = oy - co[a + 1]!, sz = oz - co[a + 2]!;
    const u = (sx * px + sy * py + sz * pz) * inv;
    if (u < 0 || u > 1) return -1;
    const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) return -1;
    const h = (e2x * qx + e2y * qy + e2z * qz) * inv;
    return h >= 0 ? h : -1;
  }

  // The closest point of triangle `t` to (x, y, z) into `out`, and its squared
  // distance (Ericson, Real-Time Collision Detection 5.1.5).
  private closestOnTriangle(t: number, x: number, y: number, z: number, out: number[]): number {
    const co = this.co;
    const ia = this.tri[t * 3]! * 3, ib = this.tri[t * 3 + 1]! * 3, ic = this.tri[t * 3 + 2]! * 3;
    const ax = co[ia]!, ay = co[ia + 1]!, az = co[ia + 2]!;
    const abx = co[ib]! - ax, aby = co[ib + 1]! - ay, abz = co[ib + 2]! - az;
    const acx = co[ic]! - ax, acy = co[ic + 1]! - ay, acz = co[ic + 2]! - az;
    const apx = x - ax, apy = y - ay, apz = z - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    let rx: number, ry: number, rz: number;
    if (d1 <= 0 && d2 <= 0) {
      rx = ax; ry = ay; rz = az;
    } else {
      const bpx = x - co[ib]!, bpy = y - co[ib + 1]!, bpz = z - co[ib + 2]!;
      const d3 = abx * bpx + aby * bpy + abz * bpz;
      const d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) {
        rx = co[ib]!; ry = co[ib + 1]!; rz = co[ib + 2]!;
      } else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
          const v = d1 / (d1 - d3);
          rx = ax + abx * v; ry = ay + aby * v; rz = az + abz * v;
        } else {
          const cpx = x - co[ic]!, cpy = y - co[ic + 1]!, cpz = z - co[ic + 2]!;
          const d5 = abx * cpx + aby * cpy + abz * cpz;
          const d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) {
            rx = co[ic]!; ry = co[ic + 1]!; rz = co[ic + 2]!;
          } else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) {
              const w = d2 / (d2 - d6);
              rx = ax + acx * w; ry = ay + acy * w; rz = az + acz * w;
            } else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
                const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                rx = co[ib]! + (co[ic]! - co[ib]!) * w;
                ry = co[ib + 1]! + (co[ic + 1]! - co[ib + 1]!) * w;
                rz = co[ib + 2]! + (co[ic + 2]! - co[ib + 2]!) * w;
              } else {
                const denom = 1 / (va + vb + vc);
                const v = vb * denom;
                const w = vc * denom;
                rx = ax + abx * v + acx * w; ry = ay + aby * v + acy * w; rz = az + abz * v + acz * w;
              }
            }
          }
        }
      }
    }
    out[0] = rx;
    out[1] = ry;
    out[2] = rz;
    const ex = x - rx, ey = y - ry, ez = z - rz;
    return ex * ex + ey * ey + ez * ez;
  }
}

// Reorder `order[lo..hi]` so that `order[nth]` holds the triangle whose centre
// along `axis` would be there sorted, none before it greater and none after
// it smaller (Hoare's selection, a median-of-three pivot; deterministic, so
// the same rock always builds the same tree).
function selectNth(order: Uint32Array, lo0: number, hi0: number, nth: number, centre: Float64Array, axis: number): void {
  let lo = lo0;
  let hi = hi0;
  const key = (i: number): number => centre[order[i]! * 3 + axis]!;
  while (hi > lo) {
    const mid = (lo + hi) >> 1;
    const a = key(lo), b = key(mid), c = key(hi);
    const pivot = a < b ? (b < c ? b : a < c ? c : a) : a < c ? a : b < c ? c : b;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (key(i) < pivot) i++;
      while (key(j) > pivot) j--;
      if (i <= j) {
        const t = order[i]!;
        order[i] = order[j]!;
        order[j] = t;
        i++;
        j--;
      }
    }
    if (nth <= j) hi = j;
    else if (nth >= i) lo = i;
    else return;
  }
}

// The questions the plant generators ask of their rock (surface.py
// `Surface`): the nearest contact, a point pushed out to a clearance, whether
// a segment keeps its clearance, whether a point is in the rock.
export class Surface {
  constructor(readonly tree: TriangleTree) {}

  nearest(p: V, maxDist = Infinity): Contact | null {
    const hit = this.tree.nearest(p, maxDist);
    if (!hit || hit.distance >= maxDist) return null;
    const delta = p.sub(hit.point);
    const side = delta.dot(hit.faceNormal);
    const dist = hit.distance;
    const normal = side >= 0 && dist > 1e-8 ? delta.div(dist) : hit.faceNormal;
    return { point: hit.point, normal, distance: dist, signed: side < -1e-7 ? -dist : dist };
  }

  // `p` pushed out until it is `clearance` off the surface.
  project(p: V, clearance: number): V {
    let q = p;
    for (let i = 0; i < 4; i++) {
      const hit = this.nearest(q);
      if (!hit || hit.signed >= clearance - 1e-7) break;
      q = hit.point.add(hit.normal.mul(clearance));
    }
    return q;
  }

  // Whether the segment a-b keeps `clearance` from the surface along its length.
  clear(a: V, b: V, clearance: number): boolean {
    const count = Math.max(2, Math.ceil(a.sub(b).length / Math.max(clearance * 1.5, 0.008)));
    for (let i = 0; i <= count; i++) {
      const p = a.lerp(b, i / count);
      const hit = this.nearest(p, clearance * 3);
      if (hit && hit.signed < clearance * 0.82) return false;
    }
    return true;
  }

  // Whether `p` is within `pad` of the surface, or behind it.
  inside(p: V, pad: number): boolean {
    const hit = this.nearest(p, pad * 3);
    return !!hit && hit.signed < pad;
  }
}

// Other plants a new one keeps clear of (surface.py `Avoid`). A decoration is
// grown alone (docs/formations.md, "Decorations": "A plant grown alone avoids
// no plant before it"), so it is always empty; kept so the ports keep their
// shape and a later "keep clear of my neighbours" has its place.
export class Avoid {
  static readonly RADIUS = 0.018;
  constructor(private readonly points: readonly V[] = []) {}
  get n(): number {
    return this.points.length;
  }
  hits(p: V, pad = 0): boolean {
    const r = Avoid.RADIUS + pad;
    return this.points.some((q) => q.distanceSquaredTo(p) <= r * r);
  }
  hitsAny(pts: readonly V[]): boolean {
    if (!this.points.length) return false;
    const r = Avoid.RADIUS;
    return pts.some((p) => this.points.some((q) => q.distanceSquaredTo(p) < r * r));
  }
}

export const NO_AVOID = new Avoid();
