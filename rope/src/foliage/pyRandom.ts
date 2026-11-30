// The two random generators the Blender add-ons draw from, bit for bit, so a
// port that walks the same draws in the same order grows the same thing
// (docs/foliage.md):
//
// - `PyRandom`: CPython's `random.Random(seed)` - the Mersenne Twister
//   (MT19937) seeded by `init_by_array` from the seed's 32-bit words, with
//   `random`, `uniform`, `getrandbits`, `_randbelow`, `shuffle` and `choice`
//   as Lib/random.py makes them of it.
// - `NumpyRandom`: numpy's `np.random.default_rng(seed)` - PCG64 (XSL RR
//   128/64) seeded through `SeedSequence`, with `random()` as numpy's
//   `next_double` makes it ((next_uint64 >> 11) * 2^-53).
//
// Both are checked draw for draw against Blender's Python by
// scripts/foliage-parity/ivy.ts.

const N = 624;
const M = 397;

export class PyRandom {
  private readonly mt = new Uint32Array(N);
  private mti = N + 1;

  constructor(seed: number) {
    // `random_seed`: the seed's absolute value as little-endian 32-bit words
    // (at least one).
    let n = Math.abs(Math.trunc(seed));
    const key: number[] = [];
    while (n > 0) {
      key.push(n % 4294967296);
      n = Math.floor(n / 4294967296);
    }
    if (!key.length) key.push(0);
    this.initByArray(key);
  }

  private initGenrand(s: number): void {
    const mt = this.mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < N; i++) {
      const prev = mt[i - 1]! ^ (mt[i - 1]! >>> 30);
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0;
    }
    this.mti = N;
  }

  private initByArray(key: number[]): void {
    const mt = this.mt;
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    for (let k = Math.max(N, key.length); k > 0; k--) {
      const prev = mt[i - 1]! ^ (mt[i - 1]! >>> 30);
      mt[i] = ((mt[i]! ^ Math.imul(prev, 1664525)) + key[j]! + j) >>> 0;
      i++;
      j++;
      if (i >= N) {
        mt[0] = mt[N - 1]!;
        i = 1;
      }
      if (j >= key.length) j = 0;
    }
    for (let k = N - 1; k > 0; k--) {
      const prev = mt[i - 1]! ^ (mt[i - 1]! >>> 30);
      mt[i] = ((mt[i]! ^ Math.imul(prev, 1566083941)) - i) >>> 0;
      i++;
      if (i >= N) {
        mt[0] = mt[N - 1]!;
        i = 1;
      }
    }
    mt[0] = 0x80000000;
  }

  // `genrand_uint32`.
  uint32(): number {
    const mt = this.mt;
    if (this.mti >= N) {
      let kk = 0;
      for (; kk < N - M; kk++) {
        const y = (mt[kk]! & 0x80000000) | (mt[kk + 1]! & 0x7fffffff);
        mt[kk] = mt[kk + M]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      for (; kk < N - 1; kk++) {
        const y = (mt[kk]! & 0x80000000) | (mt[kk + 1]! & 0x7fffffff);
        mt[kk] = mt[kk + (M - N)]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      const y = (mt[N - 1]! & 0x80000000) | (mt[0]! & 0x7fffffff);
      mt[N - 1] = mt[M - 1]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      this.mti = 0;
    }
    let y = mt[this.mti++]!;
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  // A double in [0, 1) with 53 random bits.
  random(): number {
    const a = this.uint32() >>> 5;
    const b = this.uint32() >>> 6;
    return (a * 67108864 + b) * (1 / 9007199254740992);
  }

  uniform(a: number, b: number): number {
    return a + (b - a) * this.random();
  }

  // `getrandbits(k)` for k <= 32.
  getrandbits(k: number): number {
    return this.uint32() >>> (32 - k);
  }

  // `_randbelow_with_getrandbits`: uniform in [0, n).
  randbelow(n: number): number {
    if (n <= 0) return 0;
    const k = 32 - Math.clz32(n);
    let r = this.getrandbits(k);
    while (r >= n) r = this.getrandbits(k);
    return r;
  }

  shuffle<T>(x: T[] | Int32Array | Uint32Array): void {
    for (let i = x.length - 1; i > 0; i--) {
      const j = this.randbelow(i + 1);
      const t = x[i]!;
      x[i] = x[j]!;
      x[j] = t as never;
    }
  }

  choice<T>(seq: readonly T[]): T {
    return seq[this.randbelow(seq.length)]!;
  }
}

// --------------------------------------------------------------------------
// numpy's default_rng: SeedSequence, then PCG64.

const INIT_A = 0x43b0d7e5;
const MULT_A = 0x931e8875;
const INIT_B = 0x8b51f9dd;
const MULT_B = 0x58f38ded;
const MIX_MULT_L = 0xca01f9dd;
const MIX_MULT_R = 0x4973f715;
const POOL = 4;

// `SeedSequence(seed).generate_state(n_words)` as 32-bit words.
function seedSequenceState(seed: number, nWords: number): number[] {
  let n = Math.abs(Math.trunc(seed));
  const entropy: number[] = [];
  while (n > 0) {
    entropy.push(n % 4294967296);
    n = Math.floor(n / 4294967296);
  }
  if (!entropy.length) entropy.push(0);
  let hc = INIT_A;
  const hashmix = (value: number): number => {
    value = (value ^ hc) >>> 0;
    hc = Math.imul(hc, MULT_A) >>> 0;
    value = Math.imul(value, hc) >>> 0;
    return (value ^ (value >>> 16)) >>> 0;
  };
  const mix = (x: number, y: number): number => {
    const r = (Math.imul(MIX_MULT_L, x) - Math.imul(MIX_MULT_R, y)) >>> 0;
    return (r ^ (r >>> 16)) >>> 0;
  };
  const pool = new Array<number>(POOL);
  for (let i = 0; i < POOL; i++) pool[i] = hashmix(i < entropy.length ? entropy[i]! : 0);
  for (let s = 0; s < POOL; s++) for (let d = 0; d < POOL; d++) if (s !== d) pool[d] = mix(pool[d]!, hashmix(pool[s]!));
  for (let s = POOL; s < entropy.length; s++) for (let d = 0; d < POOL; d++) pool[d] = mix(pool[d]!, hashmix(entropy[s]!));
  const out: number[] = [];
  let h = INIT_B;
  for (let i = 0; i < nWords; i++) {
    let v = (pool[i % POOL]! ^ h) >>> 0;
    h = Math.imul(h, MULT_B) >>> 0;
    v = Math.imul(v, h) >>> 0;
    out.push((v ^ (v >>> 16)) >>> 0);
  }
  return out;
}

// 128-bit numbers as eight 16-bit limbs, least significant first.
type U128 = Uint32Array;
const u128 = (words32: readonly number[]): U128 => {
  // From four 32-bit words, least significant first.
  const r = new Uint32Array(8);
  for (let i = 0; i < 4; i++) {
    r[2 * i] = words32[i]! & 0xffff;
    r[2 * i + 1] = words32[i]! >>> 16;
  }
  return r;
};
// PCG_DEFAULT_MULTIPLIER_128 = 0x2360ED051FC65DA4_4385DF649FCCF645.
const PCG_MULT = u128([0x9fccf645, 0x4385df64, 0x1fc65da4, 0x2360ed05]);
const [M0, M1, M2, M3, M4, M5, M6, M7] = Array.from(PCG_MULT) as [number, number, number, number, number, number, number, number];

export class NumpyRandom {
  private readonly state = new Uint32Array(8);
  private readonly inc = new Uint32Array(8);

  constructor(seed: number) {
    // generate_state(4, uint64): eight words, uint64 k = w[2k] | w[2k+1] << 32;
    // the state's seed is (v0 << 64) | v1 and the stream (v2 << 64) | v3.
    const w = seedSequenceState(seed, 8);
    const initstate = u128([w[2]!, w[3]!, w[0]!, w[1]!]);
    const initseq = u128([w[6]!, w[7]!, w[4]!, w[5]!]);
    // inc = (initseq << 1) | 1
    let carry = 1;
    for (let i = 0; i < 8; i++) {
      const v = initseq[i]! * 2 + carry;
      this.inc[i] = v & 0xffff;
      carry = v >>> 16;
    }
    this.step();
    // state += initstate
    carry = 0;
    for (let i = 0; i < 8; i++) {
      const v = this.state[i]! + initstate[i]! + carry;
      this.state[i] = v & 0xffff;
      carry = v >>> 16;
    }
    this.step();
  }

  // state = state * MULT + inc (mod 2^128), limb by limb: a column of limb
  // products is under 2^36, exact in a double, and `& 0xffff` of it is its
  // low limb (ToInt32 keeps the low 32 bits of an exact integer).
  private step(): void {
    const s = this.state;
    const c = this.inc;
    const s0 = s[0]!, s1 = s[1]!, s2 = s[2]!, s3 = s[3]!, s4 = s[4]!, s5 = s[5]!, s6 = s[6]!, s7 = s[7]!;
    const a0 = s0 * M0;
    const a1 = s0 * M1 + s1 * M0;
    const a2 = s0 * M2 + s1 * M1 + s2 * M0;
    const a3 = s0 * M3 + s1 * M2 + s2 * M1 + s3 * M0;
    const a4 = s0 * M4 + s1 * M3 + s2 * M2 + s3 * M1 + s4 * M0;
    const a5 = s0 * M5 + s1 * M4 + s2 * M3 + s3 * M2 + s4 * M1 + s5 * M0;
    const a6 = s0 * M6 + s1 * M5 + s2 * M4 + s3 * M3 + s4 * M2 + s5 * M1 + s6 * M0;
    const a7 = s0 * M7 + s1 * M6 + s2 * M5 + s3 * M4 + s4 * M3 + s5 * M2 + s6 * M1 + s7 * M0;
    let v = a0 + c[0]!;
    s[0] = v & 0xffff;
    v = a1 + c[1]! + (v - (v & 0xffff)) / 65536;
    s[1] = v & 0xffff;
    v = a2 + c[2]! + (v - (v & 0xffff)) / 65536;
    s[2] = v & 0xffff;
    v = a3 + c[3]! + (v - (v & 0xffff)) / 65536;
    s[3] = v & 0xffff;
    v = a4 + c[4]! + (v - (v & 0xffff)) / 65536;
    s[4] = v & 0xffff;
    v = a5 + c[5]! + (v - (v & 0xffff)) / 65536;
    s[5] = v & 0xffff;
    v = a6 + c[6]! + (v - (v & 0xffff)) / 65536;
    s[6] = v & 0xffff;
    v = a7 + c[7]! + (v - (v & 0xffff)) / 65536;
    s[7] = v & 0xffff;
  }

  // `Generator.random()`: a double in [0, 1), from one 64-bit output
  // (XSL RR: the high and low halves of the state xor-ed, rotated right by
  // the state's top six bits), its top 53 bits.
  random(): number {
    this.step();
    const s = this.state;
    const lo = ((s[1]! << 16) | s[0]!) >>> 0;
    const lo2 = ((s[3]! << 16) | s[2]!) >>> 0;
    const hi = ((s[5]! << 16) | s[4]!) >>> 0;
    const hi2 = ((s[7]! << 16) | s[6]!) >>> 0;
    let xl = (lo ^ hi) >>> 0;
    let xh = (lo2 ^ hi2) >>> 0;
    let rot = hi2 >>> 26;
    if (rot >= 32) {
      const t = xl;
      xl = xh;
      xh = t;
      rot -= 32;
    }
    let outHi = xh;
    let outLo = xl;
    if (rot !== 0) {
      outHi = ((xh >>> rot) | (xl << (32 - rot))) >>> 0;
      outLo = ((xl >>> rot) | (xh << (32 - rot))) >>> 0;
    }
    return (outHi * 2097152 + (outLo >>> 11)) * (1 / 9007199254740992);
  }
}
