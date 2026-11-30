// The mesh helpers the painted growths share, ported from
// tools/blender/ivy/stampbrush/geometry.py (and hosts.py's welding and
// shells): the host's welded triangles, refinement of the host under the
// paint, the stamps composited into a coverage, clipping on an iso-line,
// islands and compaction, vertex normals, smoothing and geodesic distance
// over the mesh edges. Pure functions of flat arrays; points are xyz runs in
// Float64Arrays, triangles index triples in Int32Arrays.
//
// Each walks its data in the order numpy and the Python walked it, so a sum
// adds its terms in the same order and a result is the same float: the
// refined mesh (whose points mathutils kept as float32, so they are rounded
// here as there), the mask, the fields and the clipped meshes match the
// add-on's to the last bit or to float error (scripts/foliage-parity/ivy.ts).
// The coverage is not src/formation/stampField.ts's `compositeStamp`, which
// is the same composite over float32 points and coverage for the editor's
// dots: this one is float64, as the build is.

const f32 = Math.fround;

export interface Mesh {
  v: Float64Array;
  t: Int32Array;
}

// numpy's `np.round`: halves to even.
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// Rows of `keys` (k numbers a row) in numpy's lexicographic `unique(axis=0)`
// order: the sorted unique rows, the first index of each and every row's
// place among them.
function uniqueRows(keys: Float64Array, k: number): { first: Int32Array; inverse: Int32Array; count: number } {
  const n = keys.length / k;
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  // Stable (ties keep their order): the first of equal rows comes first.
  order.sort((a, b) => {
    for (let j = 0; j < k; j++) {
      const d = keys[a * k + j]! - keys[b * k + j]!;
      if (d !== 0) return d;
    }
    return a - b;
  });
  const first: number[] = [];
  const inverse = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    const i = order[s]!;
    let same = s > 0;
    if (same) {
      const p = order[s - 1]!;
      for (let j = 0; j < k; j++) {
        if (keys[i * k + j] !== keys[p * k + j]) {
          same = false;
          break;
        }
      }
    }
    if (!same) first.push(i);
    inverse[i] = first.length - 1;
  }
  return { first: Int32Array.from(first), inverse, count: first.length };
}

// `host_world`'s weld: points within 10 um are one (numpy's rounding of
// co / 1e-5), sorted as `np.unique` sorts them, and the triangles a weld
// collapses dropped.
export function weld(co: ArrayLike<number>, tri: ArrayLike<number>): Mesh {
  const n = co.length / 3;
  const keys = new Float64Array(n * 3);
  for (let i = 0; i < n * 3; i++) keys[i] = roundHalfEven(co[i]! / 1e-5);
  const { first, inverse, count } = uniqueRows(keys, 3);
  const v = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) for (let j = 0; j < 3; j++) v[i * 3 + j] = co[first[i]! * 3 + j]!;
  const t: number[] = [];
  for (let i = 0; i < tri.length; i += 3) {
    const a = inverse[tri[i]!]!;
    const b = inverse[tri[i + 1]!]!;
    const c = inverse[tri[i + 2]!]!;
    if (a !== b && b !== c && a !== c) t.push(a, b, c);
  }
  return { v, t: Int32Array.from(t) };
}

// hosts.py `shells`: the connected pieces of a welded triangle set, each with
// its own points (those its triangles use, in their order), in the order of
// their first triangle.
export function shells(m: Mesh): Mesh[] {
  const n = m.v.length / 3;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const T = m.t.length / 3;
  const join = (u: number, w: number): void => {
    const ru = find(u);
    const rw = find(w);
    if (ru !== rw) parent[ru] = rw;
  };
  for (let i = 0; i < T; i++) {
    join(m.t[i * 3]!, m.t[i * 3 + 1]!);
    join(m.t[i * 3 + 1]!, m.t[i * 3 + 2]!);
  }
  // Each triangle's shell, numbered in the order of the shells' first triangles.
  const shellOf = new Int32Array(n).fill(-1);
  const which = new Int32Array(T);
  const sizes: number[] = [];
  for (let i = 0; i < T; i++) {
    const r = find(m.t[i * 3]!);
    if (shellOf[r] === -1) {
      shellOf[r] = sizes.length;
      sizes.push(0);
    }
    which[i] = shellOf[r]!;
    sizes[which[i]!]!++;
  }
  // One shell, every point used: the mesh as it is.
  if (sizes.length === 1) return [compact(m.v, m.t, []).mesh];
  const subs = sizes.map((s) => new Int32Array(s * 3));
  const fill = new Int32Array(sizes.length);
  for (let i = 0; i < T; i++) {
    const s = which[i]!;
    subs[s]!.set(m.t.subarray(i * 3, i * 3 + 3), fill[s]! * 3);
    fill[s]!++;
  }
  return subs.map((sub) => compact(m.v, sub, []).mesh);
}

// --------------------------------------------------------------------------
// Refinement.

// The closest point of triangle abc to p, squared distance (Ericson 5.1.5).
function triDistanceSq(v: Float64Array, ia: number, ib: number, ic: number, px: number, py: number, pz: number): number {
  const ax = v[ia * 3]!, ay = v[ia * 3 + 1]!, az = v[ia * 3 + 2]!;
  const bx = v[ib * 3]!, by = v[ib * 3 + 1]!, bz = v[ib * 3 + 2]!;
  const cx = v[ic * 3]!, cy = v[ic * 3 + 1]!, cz = v[ic * 3 + 2]!;
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let rx: number, ry: number, rz: number;
  if (d1 <= 0 && d2 <= 0) {
    rx = ax; ry = ay; rz = az;
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const vc = d1 * d4 - d3 * d2;
    if (d3 >= 0 && d4 <= d3) {
      rx = bx; ry = by; rz = bz;
    } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const w = d1 / (d1 - d3);
      rx = ax + abx * w; ry = ay + aby * w; rz = az + abz * w;
    } else {
      const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
      const d5 = abx * cpx + aby * cpy + abz * cpz;
      const d6 = acx * cpx + acy * cpy + acz * cpz;
      const vb = d5 * d2 - d1 * d6;
      const va = d3 * d6 - d5 * d4;
      if (d6 >= 0 && d5 <= d6) {
        rx = cx; ry = cy; rz = cz;
      } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
        const w = d2 / (d2 - d6);
        rx = ax + acx * w; ry = ay + acy * w; rz = az + acz * w;
      } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
        const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
        rx = bx + (cx - bx) * w; ry = by + (cy - by) * w; rz = bz + (cz - bz) * w;
      } else {
        const denom = 1 / (va + vb + vc);
        const vv = vb * denom;
        const ww = vc * denom;
        rx = ax + abx * vv + acx * ww; ry = ay + aby * vv + acy * ww; rz = az + abz * vv + acz * ww;
      }
    }
  }
  const ex = px - rx, ey = py - ry, ez = pz - rz;
  return ex * ex + ey * ey + ez * ez;
}

// A growable list of numbers.
class Grow {
  a: Float64Array;
  n = 0;
  constructor(cap: number) {
    this.a = new Float64Array(Math.max(cap, 16));
  }
  push3(x: number, y: number, z: number): void {
    if (this.n + 3 > this.a.length) {
      const b = new Float64Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = x;
    this.a[this.n++] = y;
    this.a[this.n++] = z;
  }
}

// `refine`: the triangles within reach of a stamp (sphere against sphere),
// bisected until every edge of a triangle a stamp touches is at most `res`
// long - Rivara's longest-edge bisection with LEPP propagation, exactly as
// the Python walks it (its queue, its edge lists, its first-of-equal
// choices), so it makes the same mesh. With `keepAll` every input triangle is
// kept. mathutils keeps points as float32: so do the points here, and the
// edge lengths the walk compares are float32 sums, as len_squared_v3 sums them.
export function refine(co: Float64Array, tri: Int32Array, centres: Float64Array, radii: Float64Array, res: number, keepAll = false): Mesh {
  const S = radii.length;
  let sel: Int32Array;
  if (keepAll) {
    sel = tri;
  } else {
    const keep: number[] = [];
    const T = tri.length / 3;
    for (let i = 0; i < T; i++) {
      const a = tri[i * 3]! * 3, b = tri[i * 3 + 1]! * 3, c = tri[i * 3 + 2]! * 3;
      // numpy's mean over the corners: (a + b + c) / 3, a component at a time.
      const mx = (co[a]! + co[b]! + co[c]!) / 3;
      const my = (co[a + 1]! + co[b + 1]! + co[c + 1]!) / 3;
      const mz = (co[a + 2]! + co[b + 2]! + co[c + 2]!) / 3;
      let rb = 0;
      for (const p of [a, b, c]) {
        const dx = co[p]! - mx, dy = co[p + 1]! - my, dz = co[p + 2]! - mz;
        rb = Math.max(rb, Math.sqrt(dx * dx + dy * dy + dz * dz));
      }
      for (let s = 0; s < S; s++) {
        const dx = mx - centres[s * 3]!, dy = my - centres[s * 3 + 1]!, dz = mz - centres[s * 3 + 2]!;
        if (Math.sqrt(dx * dx + dy * dy + dz * dz) - rb - radii[s]! < 0) {
          keep.push(tri[i * 3]!, tri[i * 3 + 1]!, tri[i * 3 + 2]!);
          break;
        }
      }
    }
    sel = Int32Array.from(keep);
  }
  if (sel.length === 0) return { v: new Float64Array(0), t: new Int32Array(0) };

  // np.unique(sel, return_inverse): the points used, in index order.
  const nIn = co.length / 3;
  const local = new Int32Array(nIn).fill(-1);
  for (let i = 0; i < sel.length; i++) local[sel[i]!] = 1;
  const verts = new Grow(sel.length * 3);
  for (let i = 0; i < nIn; i++) {
    if (local[i] === 1) {
      local[i] = verts.n / 3;
      verts.push3(f32(co[i * 3]!), f32(co[i * 3 + 1]!), f32(co[i * 3 + 2]!));
    }
  }
  // The stamps as the KD tree keeps them (float32), with the largest radius.
  const sc = Float64Array.from(centres, f32);
  let rmax = 0;
  for (let s = 0; s < S; s++) rmax = Math.max(rmax, radii[s]!);

  let tris = new Int32Array(Math.max(sel.length * 4, 48));
  let alive = new Uint8Array(tris.length / 3);
  let nTris = 0;
  const byEdge = new Map<number, number[]>();
  const KEY = 67108864; // 2^26 points at most
  const key = (a: number, b: number): number => (a < b ? a * KEY + b : b * KEY + a);
  const addEdges = (i: number): void => {
    const a = tris[i * 3]!, b = tris[i * 3 + 1]!, c = tris[i * 3 + 2]!;
    for (const k of [key(a, b), key(b, c), key(c, a)]) {
      let list = byEdge.get(k);
      if (!list) byEdge.set(k, (list = []));
      list.push(i);
    }
  };
  const add = (a: number, b: number, c: number): number => {
    if ((nTris + 1) * 3 > tris.length) {
      const t2 = new Int32Array(tris.length * 2);
      t2.set(tris);
      tris = t2;
      const a2 = new Uint8Array(alive.length * 2);
      a2.set(alive);
      alive = a2;
    }
    const i = nTris++;
    tris[i * 3] = a;
    tris[i * 3 + 1] = b;
    tris[i * 3 + 2] = c;
    alive[i] = 1;
    addEdges(i);
    return i;
  };
  const kill = (i: number): void => {
    alive[i] = 0;
    const a = tris[i * 3]!, b = tris[i * 3 + 1]!, c = tris[i * 3 + 2]!;
    for (const k of [key(a, b), key(b, c), key(c, a)]) {
      const list = byEdge.get(k)!;
      list.splice(list.indexOf(i), 1);
    }
  };
  for (let i = 0; i < sel.length; i += 3) add(local[sel[i]!]!, local[sel[i + 1]!]!, local[sel[i + 2]!]!);

  // The longest edge of triangle i (the first of equals) and its length.
  let longestLen = 0;
  const longest = (i: number): number => {
    const t0 = tris[i * 3]!, t1 = tris[i * 3 + 1]!, t2 = tris[i * 3 + 2]!;
    const V = verts.a;
    let best = -1;
    let bl = -1;
    for (const [a, b] of [
      [t0, t1],
      [t1, t2],
      [t2, t0],
    ] as const) {
      const dx = f32(V[a * 3]! - V[b * 3]!);
      const dy = f32(V[a * 3 + 1]! - V[b * 3 + 1]!);
      const dz = f32(V[a * 3 + 2]! - V[b * 3 + 2]!);
      const ln = f32(f32(f32(dx * dx) + f32(dy * dy)) + f32(dz * dz));
      if (ln > bl) {
        best = key(a, b);
        bl = ln;
      }
    }
    longestLen = Math.sqrt(bl);
    return best;
  };
  const THIRD = f32(1 / 3);
  // Whether a stamp touches triangle i: its centre nearer the triangle than
  // its radius (mathutils' closest_point_on_tri, here in float64 on the
  // float32 points).
  const touches = (i: number): boolean => {
    const V = verts.a;
    const a = tris[i * 3]!, b = tris[i * 3 + 1]!, c = tris[i * 3 + 2]!;
    const mx = f32(f32(f32(V[a * 3]! + V[b * 3]!) + V[c * 3]!) * THIRD);
    const my = f32(f32(f32(V[a * 3 + 1]! + V[b * 3 + 1]!) + V[c * 3 + 1]!) * THIRD);
    const mz = f32(f32(f32(V[a * 3 + 2]! + V[b * 3 + 2]!) + V[c * 3 + 2]!) * THIRD);
    let r = 0;
    for (const p of [a, b, c]) {
      const dx = V[p * 3]! - mx, dy = V[p * 3 + 1]! - my, dz = V[p * 3 + 2]! - mz;
      r = Math.max(r, Math.sqrt(dx * dx + dy * dy + dz * dz));
    }
    const reach = r + rmax;
    for (let s = 0; s < S; s++) {
      const dx = sc[s * 3]! - mx, dy = sc[s * 3 + 1]! - my, dz = sc[s * 3 + 2]! - mz;
      if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
      if (Math.sqrt(triDistanceSq(V, a, b, c, sc[s * 3]!, sc[s * 3 + 1]!, sc[s * 3 + 2]!)) < radii[s]!) return true;
    }
    return false;
  };
  const split = (e: number, made: number[]): void => {
    const a = Math.floor(e / KEY);
    const b = e - a * KEY;
    const m = verts.n / 3;
    const V = verts.a;
    verts.push3(f32(f32(V[a * 3]! + V[b * 3]!) * 0.5), f32(f32(V[a * 3 + 1]! + V[b * 3 + 1]!) * 0.5), f32(f32(V[a * 3 + 2]! + V[b * 3 + 2]!) * 0.5));
    for (const i of [...(byEdge.get(e) ?? [])]) {
      let t0 = tris[i * 3]!, t1 = tris[i * 3 + 1]!, t2 = tris[i * 3 + 2]!;
      // Rotate so the split edge is (t0, t1) in the winding.
      while (key(t0, t1) !== e) {
        const x = t0;
        t0 = t1;
        t1 = t2;
        t2 = x;
      }
      kill(i);
      made.push(add(t0, m, t2));
      made.push(add(m, t1, t2));
    }
    byEdge.delete(e);
  };

  const queue: number[] = [];
  for (let i = 0; i < nTris; i++) queue.push(i);
  while (queue.length) {
    const i = queue.pop()!;
    if (!alive[i]) continue;
    let e = longest(i);
    if (longestLen <= res || !touches(i)) continue;
    let g = i;
    for (let step = 0; step < 64; step++) {
      const list = byEdge.get(e)!;
      let nb = -1;
      for (const h of list) {
        if (h !== g) {
          nb = h;
          break;
        }
      }
      if (nb < 0) break;
      const e2 = longest(nb);
      if (e2 === e) break;
      g = nb;
      e = e2;
    }
    split(e, queue);
    if (alive[i]) queue.push(i);
  }

  const v = verts.a.slice(0, verts.n);
  const out: number[] = [];
  for (let i = 0; i < nTris; i++) if (alive[i]) out.push(tris[i * 3]!, tris[i * 3 + 1]!, tris[i * 3 + 2]!);
  return { v, t: Int32Array.from(out) };
}

// --------------------------------------------------------------------------
// Per-vertex fields.

export function normalizeRows(a: Float64Array): Float64Array {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i += 3) {
    const x = a[i]!, y = a[i + 1]!, z = a[i + 2]!;
    const l = Math.max(Math.sqrt(x * x + y * y + z * z), 1e-12);
    out[i] = x / l;
    out[i + 1] = y / l;
    out[i + 2] = z / l;
  }
  return out;
}

// Area-weighted vertex normals, summed corner by corner as np.add.at sums.
export function vertexNormals(v: Float64Array, t: Int32Array): Float64Array {
  const T = t.length / 3;
  const fn = new Float64Array(T * 3);
  for (let i = 0; i < T; i++) {
    const a = t[i * 3]! * 3, b = t[i * 3 + 1]! * 3, c = t[i * 3 + 2]! * 3;
    const ux = v[b]! - v[a]!, uy = v[b + 1]! - v[a + 1]!, uz = v[b + 2]! - v[a + 2]!;
    const wx = v[c]! - v[a]!, wy = v[c + 1]! - v[a + 1]!, wz = v[c + 2]! - v[a + 2]!;
    fn[i * 3] = uy * wz - uz * wy;
    fn[i * 3 + 1] = uz * wx - ux * wz;
    fn[i * 3 + 2] = ux * wy - uy * wx;
  }
  const n = new Float64Array(v.length);
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < T; i++) {
      const p = t[i * 3 + k]! * 3;
      n[p] += fn[i * 3]!;
      n[p + 1] += fn[i * 3 + 1]!;
      n[p + 2] += fn[i * 3 + 2]!;
    }
  }
  return normalizeRows(n);
}

// The mesh's unique edges (a < b), sorted, as pairs.
export function edges(t: Int32Array, nVerts: number): Int32Array {
  const keys = new Float64Array(t.length);
  for (let i = 0; i < t.length; i += 3) {
    const tri = [t[i]!, t[i + 1]!, t[i + 2]!];
    for (let k = 0; k < 3; k++) {
      const a = tri[k]!;
      const b = tri[(k + 1) % 3]!;
      keys[i + k] = a < b ? a * nVerts + b : b * nVerts + a;
    }
  }
  keys.sort();
  const out: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    if (i > 0 && keys[i] === keys[i - 1]) continue;
    const a = Math.floor(keys[i]! / nVerts);
    out.push(a, keys[i]! - a * nVerts);
  }
  return Int32Array.from(out);
}

// Umbrella smoothing of a per-vertex field (`dim` numbers a vertex) over the
// mesh edges, `iterations` times.
export function smoothField(field: Float64Array, e: Int32Array, n: number, iterations: number, dim = 1): Float64Array {
  if (iterations <= 0 || e.length === 0) return field;
  const deg = new Float64Array(n);
  for (let i = 0; i < e.length; i++) deg[e[i]!]!++;
  for (let i = 0; i < n; i++) deg[i] = Math.max(deg[i]!, 1);
  const E = e.length / 2;
  let cur = field;
  for (let it = 0; it < iterations; it++) {
    const acc = new Float64Array(n * dim);
    for (let i = 0; i < E; i++) {
      const a = e[i * 2]! * dim, b = e[i * 2 + 1]! * dim;
      for (let k = 0; k < dim; k++) acc[a + k] += cur[b + k]!;
    }
    for (let i = 0; i < E; i++) {
      const a = e[i * 2]! * dim, b = e[i * 2 + 1]! * dim;
      for (let k = 0; k < dim; k++) acc[b + k] += cur[a + k]!;
    }
    const next = new Float64Array(n * dim);
    for (let i = 0; i < n; i++) for (let k = 0; k < dim; k++) next[i * dim + k] = 0.5 * cur[i * dim + k]! + 0.5 * (acc[i * dim + k]! / deg[i]!);
    cur = next;
  }
  return cur;
}

// A binary min-heap of (distance, vertex), ordered as heapq orders tuples.
class Heap {
  private d = new Float64Array(64);
  private i = new Int32Array(64);
  size = 0;
  private less(a: number, b: number): boolean {
    return this.d[a]! < this.d[b]! || (this.d[a] === this.d[b] && this.i[a]! < this.i[b]!);
  }
  private swap(a: number, b: number): void {
    const d = this.d[a]!;
    this.d[a] = this.d[b]!;
    this.d[b] = d;
    const i = this.i[a]!;
    this.i[a] = this.i[b]!;
    this.i[b] = i;
  }
  push(d: number, i: number): void {
    if (this.size === this.d.length) {
      const d2 = new Float64Array(this.size * 2);
      d2.set(this.d);
      this.d = d2;
      const i2 = new Int32Array(this.size * 2);
      i2.set(this.i);
      this.i = i2;
    }
    let k = this.size++;
    this.d[k] = d;
    this.i[k] = i;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (!this.less(k, p)) break;
      this.swap(k, p);
      k = p;
    }
  }
  // The least: its distance into `top`, its vertex returned.
  top = 0;
  pop(): number {
    this.top = this.d[0]!;
    const out = this.i[0]!;
    const last = --this.size;
    if (last > 0) {
      this.d[0] = this.d[last]!;
      this.i[0] = this.i[last]!;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        if (l >= last) break;
        const r = l + 1;
        const c = r < last && this.less(r, l) ? r : l;
        if (!this.less(c, k)) break;
        this.swap(c, k);
        k = c;
      }
    }
    return out;
  }
}

// The distance from the nearest source along the mesh edges (Dijkstra), each
// source starting at its `start` (0 when none). A vertex the edges do not
// reach takes its straight-line distance to the first source. With `drop` the
// metric is squashed downward: an edge going down counts shorter and one going
// up longer, by drop / (1 + drop) of its rise.
export function geodesic(v: Float64Array, e: Int32Array, sources: ArrayLike<number>, drop = 0, start?: ArrayLike<number>): Float64Array {
  const n = v.length / 3;
  const E = e.length / 2;
  // Adjacency in edge order, as the Python appends it.
  const degree = new Int32Array(n + 1);
  for (let i = 0; i < e.length; i++) degree[e[i]! + 1]!++;
  for (let i = 0; i < n; i++) degree[i + 1]! += degree[i]!;
  const fill = degree.slice(0, n);
  const to = new Int32Array(e.length);
  const cost = new Float64Array(e.length);
  const k = drop / (1 + drop);
  for (let i = 0; i < E; i++) {
    const a = e[i * 2]!, b = e[i * 2 + 1]!;
    const dx = v[b * 3]! - v[a * 3]!, dy = v[b * 3 + 1]! - v[a * 3 + 1]!, dz = v[b * 3 + 2]! - v[a * 3 + 2]!;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const floor = 0.15 * L;
    const ja = fill[a]!++;
    to[ja] = b;
    cost[ja] = Math.max(L + k * dz, floor);
    const jb = fill[b]!++;
    to[jb] = a;
    cost[jb] = Math.max(L - k * dz, floor);
  }
  const dist = new Float64Array(n).fill(Infinity);
  const heap = new Heap();
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s]!;
    const d0 = start ? start[s]! : 0;
    if (d0 < dist[src]!) {
      dist[src] = d0;
      heap.push(d0, src);
    }
  }
  while (heap.size) {
    const i = heap.pop();
    const d = heap.top;
    if (d > dist[i]!) continue;
    for (let j = degree[i]!; j < degree[i + 1]!; j++) {
      const nd = d + cost[j]!;
      const o = to[j]!;
      if (nd < dist[o]!) {
        dist[o] = nd;
        heap.push(nd, o);
      }
    }
  }
  if (sources.length) {
    const s0 = sources[0]! * 3;
    for (let i = 0; i < n; i++) {
      if (dist[i] === Infinity) {
        const dx = v[i * 3]! - v[s0]!, dy = v[i * 3 + 1]! - v[s0 + 1]!, dz = v[i * 3 + 2]! - v[s0 + 2]!;
        dist[i] = Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
    }
  }
  return dist;
}

const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1);
  return t * t * (3 - 2 * t);
};
export { smoothstep };

// The stamps composited in painting order at every vertex (`mask` and
// `composite`): a smooth falloff to each stamp's rim, nothing on a face turned
// away from its normal; painting is "over", erasing scales down.
export function mask(v: Float64Array, n: Float64Array, centres: Float64Array, snormals: Float64Array, radii: Float64Array, strength: Float64Array): Float64Array {
  const N = v.length / 3;
  const m = new Float64Array(N);
  const order = new Int32Array(N);
  for (let i = 0; i < N; i++) order[i] = i;
  order.sort((a, b) => v[a * 3]! - v[b * 3]! || a - b);
  const xs = Float64Array.from(order, (i) => v[i * 3]!);
  const lower = (x: number, right: boolean): number => {
    let lo = 0;
    let hi = N;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (right ? xs[mid]! <= x : xs[mid]! < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  for (let s = 0; s < radii.length; s++) {
    const cx = centres[s * 3]!, cy = centres[s * 3 + 1]!, cz = centres[s * 3 + 2]!;
    const r = radii[s]!;
    const a = strength[s]!;
    const sx = snormals[s * 3]!, sy = snormals[s * 3 + 1]!, sz = snormals[s * 3 + 2]!;
    const hi = lower(cx + r, true);
    for (let k = lower(cx - r, false); k < hi; k++) {
      const i = order[k]!;
      const dx = v[i * 3]! - cx, dy = v[i * 3 + 1]! - cy, dz = v[i * 3 + 2]! - cz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (!(d < r)) continue;
      let w = smoothstep(0, 1, 1 - d / r);
      w *= smoothstep(-0.2, 0.35, n[i * 3]! * sx + n[i * 3 + 1]! * sy + n[i * 3 + 2]! * sz);
      const aw = Math.abs(a) * w;
      if (a >= 0) m[i] = m[i]! + (1 - m[i]!) * aw;
      else m[i] = m[i]! * (1 - aw);
    }
  }
  return m;
}

// --------------------------------------------------------------------------
// Clipping, islands, compaction.

// A per-vertex attribute: `dim` numbers a vertex.
export interface Attr {
  a: Float64Array;
  dim: number;
}

// The points the triangles use, renumbered in index order, with the attributes
// carried (`compact`).
export function compact(v: Float64Array, t: Int32Array, attrs: Attr[]): { mesh: Mesh; attrs: Attr[] } {
  const n = v.length / 3;
  const remap = new Int32Array(n).fill(-1);
  for (let i = 0; i < t.length; i++) remap[t[i]!] = 0;
  let k = 0;
  for (let i = 0; i < n; i++) if (remap[i] === 0) remap[i] = k++;
  const nv = new Float64Array(k * 3);
  const na = attrs.map((x) => ({ a: new Float64Array(k * x.dim), dim: x.dim }));
  for (let i = 0; i < n; i++) {
    const j = remap[i]!;
    if (j < 0) continue;
    nv[j * 3] = v[i * 3]!;
    nv[j * 3 + 1] = v[i * 3 + 1]!;
    nv[j * 3 + 2] = v[i * 3 + 2]!;
    attrs.forEach((x, q) => {
      for (let d = 0; d < x.dim; d++) na[q]!.a[j * x.dim + d] = x.a[i * x.dim + d]!;
    });
  }
  const nt = new Int32Array(t.length);
  for (let i = 0; i < t.length; i++) nt[i] = remap[t[i]!]!;
  return { mesh: { v: nv, t: nt }, attrs: na };
}

// The part of the mesh where f >= 0 (marching triangles), the attributes
// interpolated onto the new points, the winding kept (`clip`): the cut edges'
// points shared between neighbours, numbered in the sorted order of their
// edges, and the triangles in the Python's order.
export function clip(v: Float64Array, t: Int32Array, fIn: Float64Array, attrs: Attr[]): { mesh: Mesh; attrs: Attr[] } {
  const f = Float64Array.from(fIn, (x) => (Math.abs(x) < 1e-7 ? 1e-7 : x));
  const T = t.length / 3;
  const full: number[] = [];
  const one: number[] = [];
  const two: number[] = [];
  for (let i = 0; i < T; i++) {
    const c = [t[i * 3]!, t[i * 3 + 1]!, t[i * 3 + 2]!];
    const ins = c.map((x) => f[x]! >= 0);
    const cnt = (ins[0] ? 1 : 0) + (ins[1] ? 1 : 0) + (ins[2] ? 1 : 0);
    if (cnt === 3) full.push(c[0]!, c[1]!, c[2]!);
    else if (cnt === 1 || cnt === 2) {
      // The odd vertex first.
      const odd = cnt === 1 ? ins.indexOf(true) : ins.indexOf(false);
      const rot = [c[odd]!, c[(odd + 1) % 3]!, c[(odd + 2) % 3]!];
      (cnt === 1 ? one : two).push(rot[0]!, rot[1]!, rot[2]!);
    }
  }
  const n1 = one.length / 3;
  const n2 = two.length / 3;
  const nv = v.length / 3;
  // The crossing edges in the Python's order, then numbered as np.unique sorts them.
  const cross: number[] = [];
  for (let i = 0; i < n1; i++) cross.push(one[i * 3]!, one[i * 3 + 1]!);
  for (let i = 0; i < n1; i++) cross.push(one[i * 3]!, one[i * 3 + 2]!);
  for (let i = 0; i < n2; i++) cross.push(two[i * 3]!, two[i * 3 + 1]!);
  for (let i = 0; i < n2; i++) cross.push(two[i * 3]!, two[i * 3 + 2]!);
  const C = cross.length / 2;
  const keys = new Float64Array(C);
  for (let i = 0; i < C; i++) {
    const a = cross[i * 2]!, b = cross[i * 2 + 1]!;
    keys[i] = a < b ? a * nv + b : b * nv + a;
  }
  const uk = Float64Array.from(new Set(keys)).sort();
  const at = new Map<number, number>();
  uk.forEach((k, i) => at.set(k, i));
  const U = uk.length;
  const outV = new Float64Array((nv + U) * 3);
  outV.set(v);
  const outA = attrs.map((x) => {
    const a = new Float64Array((nv + U) * x.dim);
    a.set(x.a);
    return { a, dim: x.dim };
  });
  for (let i = 0; i < U; i++) {
    const a = Math.floor(uk[i]! / nv);
    const b = uk[i]! - a * nv;
    const s = f[a]! / (f[a]! - f[b]!);
    for (let d = 0; d < 3; d++) outV[(nv + i) * 3 + d] = v[a * 3 + d]! + (v[b * 3 + d]! - v[a * 3 + d]!) * s;
    attrs.forEach((x, q) => {
      for (let d = 0; d < x.dim; d++) outA[q]!.a[(nv + i) * x.dim + d] = x.a[a * x.dim + d]! + (x.a[b * x.dim + d]! - x.a[a * x.dim + d]!) * s;
    });
  }
  const id = (i: number): number => nv + at.get(keys[i]!)!;
  const out: number[] = [...full];
  for (let i = 0; i < n1; i++) out.push(one[i * 3]!, id(i), id(n1 + i));
  for (let i = 0; i < n2; i++) out.push(two[i * 3 + 1]!, two[i * 3 + 2]!, id(2 * n1 + n2 + i));
  for (let i = 0; i < n2; i++) out.push(two[i * 3 + 1]!, id(2 * n1 + n2 + i), id(2 * n1 + i));
  return compact(outV, Int32Array.from(out), outA);
}

// The triangles of every connected island of at least `minArea` (`drop_islands`).
export function dropIslands(v: Float64Array, t: Int32Array, minArea: number): Int32Array {
  const T = t.length / 3;
  if (T === 0) return t;
  const n = v.length / 3;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  for (let i = 0; i < T; i++) {
    const ra = find(t[i * 3]!);
    const rb = find(t[i * 3 + 1]!);
    const rc = find(t[i * 3 + 2]!);
    parent[rb] = ra;
    parent[find(rc)] = ra;
  }
  // Each island's area, summed in triangle order as np.bincount sums it.
  const total = new Map<number, number>();
  const roots = new Int32Array(T);
  const area = new Float64Array(T);
  for (let i = 0; i < T; i++) {
    const a = t[i * 3]! * 3, b = t[i * 3 + 1]! * 3, c = t[i * 3 + 2]! * 3;
    const ux = v[b]! - v[a]!, uy = v[b + 1]! - v[a + 1]!, uz = v[b + 2]! - v[a + 2]!;
    const wx = v[c]! - v[a]!, wy = v[c + 1]! - v[a + 1]!, wz = v[c + 2]! - v[a + 2]!;
    const cx = uy * wz - uz * wy, cy = uz * wx - ux * wz, cz = ux * wy - uy * wx;
    area[i] = 0.5 * Math.sqrt(cx * cx + cy * cy + cz * cz);
    roots[i] = find(t[i * 3]!);
    total.set(roots[i]!, (total.get(roots[i]!) ?? 0) + area[i]!);
  }
  const out: number[] = [];
  for (let i = 0; i < T; i++) if (total.get(roots[i]!)! >= minArea) out.push(t[i * 3]!, t[i * 3 + 1]!, t[i * 3 + 2]!);
  return Int32Array.from(out);
}
