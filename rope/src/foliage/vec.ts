// The vector math the plant generators are written in: an immutable 3-vector
// with Blender's `mathutils.Vector` semantics, so a port of the add-ons'
// Python reads line for line (docs/foliage.md). Every operation returns a new
// vector; nothing is mutated in place.
//
// The generators work in Blender's z-up world (`grow.ts` maps the rock's
// frame into it and the result back out), because every constant direction in
// them - up, the camera's side - is written in it.

export class V {
  constructor(
    readonly x: number,
    readonly y: number,
    readonly z: number,
  ) {}

  static of(a: ArrayLike<number>, at = 0): V {
    return new V(a[at]!, a[at + 1]!, a[at + 2]!);
  }

  add(o: V): V {
    return new V(this.x + o.x, this.y + o.y, this.z + o.z);
  }
  sub(o: V): V {
    return new V(this.x - o.x, this.y - o.y, this.z - o.z);
  }
  mul(s: number): V {
    return new V(this.x * s, this.y * s, this.z * s);
  }
  div(s: number): V {
    return new V(this.x / s, this.y / s, this.z / s);
  }
  // Component by component (numpy's `*` on two vectors).
  scale(o: V): V {
    return new V(this.x * o.x, this.y * o.y, this.z * o.z);
  }
  neg(): V {
    return new V(-this.x, -this.y, -this.z);
  }
  // this + o * s, the generators' commonest step.
  addScaled(o: V, s: number): V {
    return new V(this.x + o.x * s, this.y + o.y * s, this.z + o.z * s);
  }
  dot(o: V): number {
    return this.x * o.x + this.y * o.y + this.z * o.z;
  }
  cross(o: V): V {
    return new V(this.y * o.z - this.z * o.y, this.z * o.x - this.x * o.z, this.x * o.y - this.y * o.x);
  }
  get length(): number {
    return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z);
  }
  get lengthSquared(): number {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }
  // mathutils: a zero vector stays zero.
  normalized(): V {
    const l = this.length;
    return l > 0 ? new V(this.x / l, this.y / l, this.z / l) : new V(0, 0, 0);
  }
  lerp(o: V, t: number): V {
    return new V(this.x + (o.x - this.x) * t, this.y + (o.y - this.y) * t, this.z + (o.z - this.z) * t);
  }
  distanceTo(o: V): number {
    const dx = this.x - o.x;
    const dy = this.y - o.y;
    const dz = this.z - o.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }
  distanceSquaredTo(o: V): number {
    const dx = this.x - o.x;
    const dy = this.y - o.y;
    const dz = this.z - o.z;
    return dx * dx + dy * dy + dz * dz;
  }
  // mathutils `angle`: the angle between two non-zero vectors.
  angle(o: V): number {
    const d = this.length * o.length;
    if (d <= 0) return 0;
    return Math.acos(Math.max(-1, Math.min(1, this.dot(o) / d)));
  }
  toArray(): [number, number, number] {
    return [this.x, this.y, this.z];
  }
}

export const ZERO = new V(0, 0, 0);

// `Quaternion(axis, angle) @ v`: `v` turned by `angle` about `axis`
// (normalised first, as mathutils does), by Rodrigues' formula.
export function rotate(v: V, axis: V, angle: number): V {
  const k = axis.normalized();
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return v
    .mul(c)
    .add(k.cross(v).mul(s))
    .add(k.mul(k.dot(v) * (1 - c)));
}

// A 3x3 matrix, rows first, as mathutils' Matrix((row0, row1, row2)).
export class M3 {
  constructor(readonly m: readonly number[]) {}

  static identity(): M3 {
    return new M3([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  }
  // The matrix whose COLUMNS are a, b, c (mathutils `Matrix((a, b, c)).transposed()`).
  static columns(a: V, b: V, c: V): M3 {
    return new M3([a.x, b.x, c.x, a.y, b.y, c.y, a.z, b.z, c.z]);
  }
  apply(v: V): V {
    const m = this.m;
    return new V(m[0]! * v.x + m[1]! * v.y + m[2]! * v.z, m[3]! * v.x + m[4]! * v.y + m[5]! * v.z, m[6]! * v.x + m[7]! * v.y + m[8]! * v.z);
  }
  multiply(o: M3): M3 {
    const a = this.m;
    const b = o.m;
    const out: number[] = [];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out.push(a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!);
    return new M3(out);
  }
  transposed(): M3 {
    const m = this.m;
    return new M3([m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!]);
  }
  determinant(): number {
    const m = this.m;
    return m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) - m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) + m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);
  }
  inverted(): M3 {
    const m = this.m;
    const d = this.determinant();
    const i = 1 / d;
    return new M3([
      (m[4]! * m[8]! - m[5]! * m[7]!) * i,
      (m[2]! * m[7]! - m[1]! * m[8]!) * i,
      (m[1]! * m[5]! - m[2]! * m[4]!) * i,
      (m[5]! * m[6]! - m[3]! * m[8]!) * i,
      (m[0]! * m[8]! - m[2]! * m[6]!) * i,
      (m[2]! * m[3]! - m[0]! * m[5]!) * i,
      (m[3]! * m[7]! - m[4]! * m[6]!) * i,
      (m[1]! * m[6]! - m[0]! * m[7]!) * i,
      (m[0]! * m[4]! - m[1]! * m[3]!) * i,
    ]);
  }
}

// A rigid placement (turn and translation, with any scale in the turn), as a
// 4x4 world matrix of Blender's is used by the generators.
export class Affine {
  constructor(
    readonly r: M3,
    readonly t: V,
  ) {}

  static identity(): Affine {
    return new Affine(M3.identity(), new V(0, 0, 0));
  }
  static translation(t: V): Affine {
    return new Affine(M3.identity(), t);
  }
  apply(p: V): V {
    return this.r.apply(p).add(this.t);
  }
  applyDir(d: V): V {
    return this.r.apply(d);
  }
  multiply(o: Affine): Affine {
    return new Affine(this.r.multiply(o.r), this.r.apply(o.t).add(this.t));
  }
  inverted(): Affine {
    const ri = this.r.inverted();
    return new Affine(ri, ri.apply(this.t).neg());
  }
}
