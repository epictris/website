// What a plant generator writes into (tools/blender/foliage/geometry.py
// `Builder`): one mesh of triangles with a colour, a UV and, where the
// generator chooses one, a normal per vertex, all in the generators' world.
// Leaves sample their piece of the atlas; stems and the crown sample its
// solid white cell, so the vertex colour alone is their colour.

import { SOLID_UV } from "./library";
import { clamp, tangentOn, type RGB } from "./hash";
import { M3, V } from "./vec";

// The arrays a growth hands on: positions, normals, UVs, colours (rgb) and
// triangles, flat.
export interface MeshArrays {
  position: Float64Array;
  normal: Float64Array;
  uv: Float64Array;
  color: Float64Array;
  index: Uint32Array;
}

// Indices of `samples` whose piecewise-linear interpolation stays within
// `tolerance`. A sample may be several points (a card's row, tested over its
// whole width); interpolating by index keeps the card's UV map
// (geometry.py `retained`).
export function retained(samples: readonly (readonly V[])[], tolerance: number): number[] {
  const n = samples.length;
  if (tolerance <= 0 || n <= 2) return Array.from({ length: n }, (_v, i) => i);
  const keep = new Set<number>([0, n - 1]);
  const todo: [number, number][] = [[0, n - 1]];
  while (todo.length) {
    const [lo, hi] = todo.pop()!;
    if (hi <= lo + 1) continue;
    let worst = -1;
    let at = -1;
    for (let i = lo + 1; i < hi; i++) {
      const f = (i - lo) / (hi - lo);
      let e = 0;
      const a = samples[lo]!;
      const b = samples[hi]!;
      const s = samples[i]!;
      for (let k = 0; k < s.length; k++) e = Math.max(e, s[k]!.distanceTo(a[k]!.lerp(b[k]!, f)));
      // numpy's argmax: the first of equal maxima.
      if (e > worst) {
        worst = e;
        at = i;
      }
    }
    if (worst > tolerance) {
      keep.add(at);
      todo.push([lo, at], [at, hi]);
    }
  }
  return [...keep].sort((a, b) => a - b);
}

export class Builder {
  readonly pos: V[] = [];
  readonly nrm: (V | null)[] = [];
  readonly uv: (readonly [number, number])[] = [];
  readonly col: RGB[] = [];
  readonly tri: [number, number, number][] = [];

  // Settable: biolume.py's cap grids its closed skins at no budget for a moment.
  constructor(public tolerance = 0) {}

  get length(): number {
    return this.pos.length;
  }

  vertex(p: V, uv: readonly [number, number], colour: RGB, normal: V | null = null): number {
    this.pos.push(p);
    this.uv.push(uv);
    this.col.push(colour);
    this.nrm.push(normal);
    return this.pos.length - 1;
  }

  // Two triangles per cell of a (rows + 1) x (cols + 1) vertex grid laid row
  // after row from `offset`, wound toward the grid's face; rows and columns
  // within the detail budget of their neighbours are skipped.
  grid(offset: number, rows: number, cols: number): void {
    const at = (r: number, c: number): V => this.pos[offset + r * (cols + 1) + c]!;
    const rowPts = Array.from({ length: rows + 1 }, (_v, r) => Array.from({ length: cols + 1 }, (_w, c) => at(r, c)));
    const colPts = Array.from({ length: cols + 1 }, (_v, c) => Array.from({ length: rows + 1 }, (_w, r) => at(r, c)));
    const rs = retained(rowPts, this.tolerance / 2);
    const cs = retained(colPts, this.tolerance / 2);
    for (let i = 0; i + 1 < rs.length; i++) {
      for (let j = 0; j + 1 < cs.length; j++) {
        const r0 = rs[i]!, r1 = rs[i + 1]!, c0 = cs[j]!, c1 = cs[j + 1]!;
        const a = offset + r0 * (cols + 1) + c0;
        const b = offset + r1 * (cols + 1) + c0;
        const a1 = offset + r0 * (cols + 1) + c1;
        const b1 = offset + r1 * (cols + 1) + c1;
        this.tri.push([a, a1, b], [a1, b1, b]);
      }
    }
  }

  // A swept, tapering tube along `path` with closed ends: rings carried along
  // by parallel transport, tapering to `tip` of its radius. `colourAt(f)`
  // colours the ring a fraction f along the path.
  tube(path0: readonly V[], radius: number, colourAt: (f: number) => RGB, sides0 = 8, tip = 0.3): void {
    let path = path0;
    let sides = sides0;
    if (this.tolerance > 0) {
      let error = this.tolerance / 2;
      if (path.length > 2 && path[0]!.sub(path[path.length - 1]!).length < 1e-8) {
        // A luminous closed rim must not collapse to coincident ends.
        const extent = Math.max(...path.map((v) => v.sub(path[0]!).length));
        error = Math.min(error, extent * 0.1);
      }
      path = retained(
        path.map((p) => [p]),
        error,
      ).map((i) => path[i]!);
      while (sides > 3 && radius * (1 - Math.cos(Math.PI / (sides - 1))) <= this.tolerance / 2) sides--;
    }
    const n = path.length;
    if (n < 2) return;
    let total = 0;
    for (let i = 1; i < n; i++) total += path[i]!.sub(path[i - 1]!).length;
    let frame = new V(1, 0, 0);
    const start = this.pos.length;
    let dist = 0;
    for (let i = 0; i < n; i++) {
      const tangent = path[Math.min(i + 1, n - 1)]!.sub(path[Math.max(0, i - 1)]!).normalized();
      frame = tangentOn(frame, tangent);
      const binormal = tangent.cross(frame).normalized();
      if (i) dist += path[i]!.sub(path[i - 1]!).length;
      const f = dist / Math.max(total, 1e-6);
      const taper = tip + (1 - tip) * Math.pow(Math.max(0, 1 - f), 0.4);
      const c = colourAt(f);
      for (let j = 0; j < sides; j++) {
        const a = (j / sides) * 2 * Math.PI;
        this.vertex(path[i]!.add(frame.mul(Math.cos(a) * radius * taper)).add(binormal.mul(Math.sin(a) * radius * taper)), SOLID_UV, c);
      }
    }
    for (let i = 1; i < n; i++) {
      for (let j = 0; j < sides; j++) {
        const a = start + (i - 1) * sides + j;
        const a1 = start + (i - 1) * sides + ((j + 1) % sides);
        const b = start + i * sides + j;
        const b1 = start + i * sides + ((j + 1) % sides);
        this.tri.push([a, a1, b], [a1, b1, b]);
      }
    }
    const end = start + (n - 1) * sides;
    for (let j = 1; j < sides - 1; j++) {
      this.tri.push([start, start + j + 1, start + j]);
      this.tri.push([end, end + j, end + j + 1]);
    }
  }

  // A flattened, flat-shaded icosphere squashed along `normal`: the dark knot
  // at a fern's crown that hides where its fronds meet the rock.
  knot(centre: V, normal: V, radius: number, colour: RGB): void {
    const subdivisions = this.tolerance >= radius * 0.2 ? 1 : 2;
    const faces = icosphere(subdivisions);
    const rot = trackZY(normal);
    for (const f of faces) {
      const pts = f.map((v) => centre.add(rot.apply(new V(v.x * radius, v.y * radius, v.z * radius * 0.55))));
      const fn = pts[1]!.sub(pts[0]!).cross(pts[2]!.sub(pts[0]!)).normalized();
      const i0 = this.pos.length;
      for (const p of pts) this.vertex(p, SOLID_UV, colour, fn);
      this.tri.push([i0, i0 + 1, i0 + 2]);
    }
  }

  // The flat arrays; a vertex the generator gave no normal takes the
  // area-weighted normal of its faces, as three's computeVertexNormals gives
  // it. Under a detail budget, vertices no triangle uses are dropped.
  arrays(): MeshArrays {
    const n = this.pos.length;
    const acc = new Float64Array(n * 3);
    for (const [a, b, c] of this.tri) {
      const pa = this.pos[a]!, pb = this.pos[b]!, pc = this.pos[c]!;
      const fn = pb.sub(pa).cross(pc.sub(pa));
      for (const k of [a, b, c]) {
        acc[k * 3] += fn.x;
        acc[k * 3 + 1] += fn.y;
        acc[k * 3 + 2] += fn.z;
      }
    }
    let keep: Int32Array | null = null;
    let count = n;
    if (this.tolerance > 0) {
      keep = new Int32Array(n).fill(-1);
      const used = new Uint8Array(n);
      for (const t of this.tri) for (const k of t) used[k] = 1;
      count = 0;
      for (let i = 0; i < n; i++) if (used[i]) keep[i] = count++;
    }
    const position = new Float64Array(count * 3);
    const normal = new Float64Array(count * 3);
    const uv = new Float64Array(count * 2);
    const color = new Float64Array(count * 3);
    for (let i = 0; i < n; i++) {
      const o = keep ? keep[i]! : i;
      if (o < 0) continue;
      const p = this.pos[i]!;
      position.set([p.x, p.y, p.z], o * 3);
      const own = this.nrm[i];
      let nx = own ? own.x : acc[i * 3]!;
      let ny = own ? own.y : acc[i * 3 + 1]!;
      let nz = own ? own.z : acc[i * 3 + 2]!;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (l > 1e-12) {
        nx /= l;
        ny /= l;
        nz /= l;
      } else {
        nx = 0;
        ny = 0;
        nz = 1;
      }
      normal.set([nx, ny, nz], o * 3);
      uv.set(this.uv[i]!, o * 2);
      color.set(this.col[i]!, o * 3);
    }
    const index = new Uint32Array(this.tri.length * 3);
    this.tri.forEach((t, i) => {
      for (let k = 0; k < 3; k++) index[i * 3 + k] = keep ? keep[t[k]!]! : t[k]!;
    });
    return { position, normal, uv, color, index };
  }
}

// `normal.to_track_quat("Z", "Y").to_matrix()`: Blender's `vec_to_quat`,
// the shortest turn of +Z onto the normal, then a turn about the normal that
// sets +Y toward the world's up (+Z). Its half angle is rounded to float32 as
// Blender's is: a normal straight down turns about +Y, not +X, only because
// cos(pi / 2) in float32 is a hair below zero.
export function trackZY(normal: V): M3 {
  const len = normal.length;
  if (len === 0) return M3.identity();
  const { x: tx, y: ty, z: tz } = normal;
  let axis = new V(-ty, tx, 0);
  if (Math.abs(tx) + Math.abs(ty) < 1e-4) axis = new V(1, tx, 0);
  axis = axis.normalized();
  const phi = Math.fround(Math.fround(Math.acos(clamp(tz / len, -1, 1))) * 0.5);
  const q: Quat = [Math.cos(phi), axis.x * Math.sin(phi), axis.y * Math.sin(phi), axis.z * Math.sin(phi)];
  const z = quatMatrix(q).apply(new V(0, 0, 1));
  const angle = -0.5 * Math.atan2(-z.x, -z.y);
  const si = Math.sin(angle) / len;
  return quatMatrix(quatMultiply([Math.cos(angle), tx * si, ty * si, tz * si], q));
}

type Quat = [number, number, number, number];

function quatMultiply(a: Quat, b: Quat): Quat {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] + a[2] * b[0] + a[3] * b[1] - a[1] * b[3],
    a[0] * b[3] + a[3] * b[0] + a[1] * b[2] - a[2] * b[1],
  ];
}

function quatMatrix([w, x, y, z]: Quat): M3 {
  return new M3([
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
  ]);
}

// An icosphere of unit radius as triangles, exactly as bmesh's
// `create_icosphere` makes one (Blender 5.2, read out of it): its points,
// which lie on the sphere only to float32, and its faces in its order and
// winding, so a knot is the add-on's vertex for vertex. A radius scales it.
const ICO_1 = {
  verts: [
    [0.0, 0.0, -1.0],
    [0.7235999703407288, -0.5257200002670288, -0.4472149908542633],
    [-0.27638500928878784, -0.8506399989128113, -0.4472149908542633],
    [-0.8944249749183655, 0.0, -0.4472149908542633],
    [-0.27638500928878784, 0.8506399989128113, -0.4472149908542633],
    [0.7235999703407288, 0.5257200002670288, -0.4472149908542633],
    [0.27638500928878784, -0.8506399989128113, 0.4472149908542633],
    [-0.7235999703407288, -0.5257200002670288, 0.4472149908542633],
    [-0.7235999703407288, 0.5257200002670288, 0.4472149908542633],
    [0.27638500928878784, 0.8506399989128113, 0.4472149908542633],
    [0.8944249749183655, 0.0, 0.4472149908542633],
    [0.0, 0.0, 1.0],
  ],
  faces: [
    [0, 1, 2], [1, 0, 5], [0, 2, 3], [0, 3, 4], [0, 4, 5], [1, 5, 10], [2, 1, 6], [3, 2, 7], [4, 3, 8], [5, 4, 9],
    [1, 10, 6], [2, 6, 7], [3, 7, 8], [4, 8, 9], [5, 9, 10], [6, 10, 11], [7, 6, 11], [8, 7, 11], [9, 8, 11], [10, 9, 11],
  ],
};
const ICO_2 = {
  verts: [
    [0.0, 0.0, -1.0],
    [0.7236073017120361, -0.5257253050804138, -0.44721952080726624],
    [-0.276388019323349, -0.8506492376327515, -0.4472198486328125],
    [-0.8944262266159058, 0.0, -0.44721561670303345],
    [-0.276388019323349, 0.8506492376327515, -0.4472198486328125],
    [0.7236073017120361, 0.5257253050804138, -0.44721952080726624],
    [0.276388019323349, -0.8506492376327515, 0.4472198486328125],
    [-0.7236073017120361, -0.5257253050804138, 0.44721952080726624],
    [-0.7236073017120361, 0.5257253050804138, 0.44721952080726624],
    [0.276388019323349, 0.8506492376327515, 0.4472198486328125],
    [0.8944262266159058, 0.0, 0.44721561670303345],
    [0.0, 0.0, 1.0],
    [-0.16245555877685547, -0.49999526143074036, -0.8506544232368469],
    [0.42532268166542053, -0.30901139974594116, -0.8506541848182678],
    [0.26286882162094116, -0.8090116381645203, -0.5257376432418823],
    [0.8506478667259216, 0.0, -0.5257359147071838],
    [0.42532268166542053, 0.30901139974594116, -0.8506541848182678],
    [-0.525729775428772, 0.0, -0.8506516814231873],
    [-0.6881893873214722, -0.49999693036079407, -0.5257362127304077],
    [-0.16245555877685547, 0.49999526143074036, -0.8506544232368469],
    [-0.6881893873214722, 0.49999693036079407, -0.5257362127304077],
    [0.26286882162094116, 0.8090116381645203, -0.5257376432418823],
    [0.9510578513145447, -0.30901262164115906, 0.0],
    [0.9510578513145447, 0.30901262164115906, 0.0],
    [0.0, -0.9999999403953552, 0.0],
    [0.5877856016159058, -0.8090167045593262, 0.0],
    [-0.9510578513145447, -0.30901262164115906, 0.0],
    [-0.5877856016159058, -0.8090167045593262, 0.0],
    [-0.5877856016159058, 0.8090167045593262, 0.0],
    [-0.9510578513145447, 0.30901262164115906, 0.0],
    [0.5877856016159058, 0.8090167045593262, 0.0],
    [0.0, 0.9999999403953552, 0.0],
    [0.6881893873214722, -0.49999693036079407, 0.5257362127304077],
    [-0.26286882162094116, -0.8090116381645203, 0.5257376432418823],
    [-0.8506478667259216, 0.0, 0.5257359147071838],
    [-0.26286882162094116, 0.8090116381645203, 0.5257376432418823],
    [0.6881893873214722, 0.49999693036079407, 0.5257362127304077],
    [0.16245555877685547, -0.49999526143074036, 0.8506543636322021],
    [0.525729775428772, 0.0, 0.8506516814231873],
    [-0.42532268166542053, -0.30901139974594116, 0.8506541848182678],
    [-0.42532268166542053, 0.30901139974594116, 0.8506541848182678],
    [0.16245555877685547, 0.49999526143074036, 0.8506543636322021],
  ],
  faces: [
    [0, 13, 12], [1, 13, 15], [0, 12, 17], [0, 17, 19], [0, 19, 16], [1, 15, 22], [2, 14, 24], [3, 18, 26], [4, 20, 28], [5, 21, 30],
    [1, 22, 25], [2, 24, 27], [3, 26, 29], [4, 28, 31], [5, 30, 23], [6, 32, 37], [7, 33, 39], [8, 34, 40], [9, 35, 41], [10, 36, 38],
    [38, 41, 11], [38, 36, 41], [36, 9, 41], [41, 40, 11], [41, 35, 40], [35, 8, 40], [40, 39, 11], [40, 34, 39], [34, 7, 39], [39, 37, 11],
    [39, 33, 37], [33, 6, 37], [37, 38, 11], [37, 32, 38], [32, 10, 38], [23, 36, 10], [23, 30, 36], [30, 9, 36], [31, 35, 9], [31, 28, 35],
    [28, 8, 35], [29, 34, 8], [29, 26, 34], [26, 7, 34], [27, 33, 7], [27, 24, 33], [24, 6, 33], [25, 32, 6], [25, 22, 32], [22, 10, 32],
    [30, 31, 9], [30, 21, 31], [21, 4, 31], [28, 29, 8], [28, 20, 29], [20, 3, 29], [26, 27, 7], [26, 18, 27], [18, 2, 27], [24, 25, 6],
    [24, 14, 25], [14, 1, 25], [22, 23, 10], [22, 15, 23], [15, 5, 23], [16, 21, 5], [16, 19, 21], [19, 4, 21], [19, 20, 4], [19, 17, 20],
    [17, 3, 20], [17, 18, 3], [17, 12, 18], [12, 2, 18], [15, 16, 5], [15, 13, 16], [13, 0, 16], [12, 14, 2], [12, 13, 14], [13, 1, 14],
  ],
};

function icosphere(subdivisions: number): V[][] {
  const ico = subdivisions <= 1 ? ICO_1 : ICO_2;
  const pts = ico.verts.map(([x, y, z]) => new V(x!, y!, z!));
  return ico.faces.map((f) => f.map((i) => pts[i]!));
}
