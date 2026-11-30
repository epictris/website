// The roots' procedural bark (rootBark.ts): albedo, normal and roughness,
// 512 x 1024, generated once and shared by the whole level. Grain runs along V
// (arc length), around U. All fields are periodic, including their domain
// warp, so neither the wrap nor the longitudinal repeat has a seam.
//
// It is what a root wears when its painted set is missing, and what the
// "original" variant keeps its roughness from. Its own module so it can be
// painted off the page's thread (`rootBarkWorker.ts`, paintOffThread.ts):
// inline it was ~0.2 s of the editor's first build of `ball` (2026-11-30),
// for maps the painted bark then replaced.

export const BARK_WIDTH = 512, BARK_HEIGHT = 1024;
const WIDTH = BARK_WIDTH, HEIGHT = BARK_HEIGHT;

const TAU = Math.PI * 2;
const clamp = (x: number): number => Math.max(0, Math.min(1, x));
function band(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}
function hash(x: number, y: number, seed: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return n - Math.floor(n);
}
function noise(u: number, v: number, nx: number, ny: number, seed: number): number {
  const x = u * nx, y = v * ny, ix = Math.floor(x), iy = Math.floor(y);
  const sx = band(0, 1, x - ix), sy = band(0, 1, y - iy);
  const at = (a: number, b: number): number => hash((a % nx + nx) % nx, (b % ny + ny) % ny, seed);
  const a = at(ix, iy), b = at(ix + 1, iy), c = at(ix, iy + 1), d = at(ix + 1, iy + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

export interface BarkPaint {
  albedo: Uint8Array<ArrayBuffer>;
  normals: Uint8Array<ArrayBuffer>;
  roughness: Uint8Array<ArrayBuffer>;
}

export function paintRootBark(): BarkPaint {
  const heights = new Float32Array(WIDTH * HEIGHT);
  const albedo = new Uint8Array(WIDTH * HEIGHT * 4);
  const normals = new Uint8Array(albedo.length);
  const roughness = new Uint8Array(albedo.length);
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
    const u = x / WIDTH, v = y / HEIGHT;
    // Long fibres bend around broad grain islands. No regular crosswise bands
    // or spiral stripes: those read as a rope or a vine wrapped round a stick.
    const warp = (noise(u, v, 4, 3, 2) - 0.5) * 0.13
      + Math.sin(v * TAU) * 0.014;
    const w = u + warp;
    const plate = noise(w, v, 11, 5, 4);
    const stroke = noise(w, v, 29, 9, 5);
    const fibres = noise(w, v, 73, 13, 9);
    const wash = noise(u, v, 4, 4, 13);
    const dry = band(0.40, 0.72, stroke) * band(0.28, 0.60, plate);
    // Sparse, broken longitudinal fissures, with a warm exposed edge beside
    // them; broad pigment shapes remain readable after mipmapping at play size.
    const channel = noise(w, v, 17, 3, 7);
    const crack = (1 - band(0.20, 0.36, channel)) * band(0.15, 0.38, noise(w, v, 11, 5, 8));
    const lip = band(0.20, 0.32, channel) * (1 - band(0.32, 0.44, channel)) * 0.30;
    const split = (1 - band(0.20, 0.30, noise(w, v, 53, 7, 31))) * band(0.20, 0.50, plate);
    const grain = (fibres - 0.5) * 0.045;
    const height = 0.46 + (plate - 0.5) * 0.22 + dry * 0.055 - crack * 0.14 - split * 0.07 + lip * 0.055 + grain;
    heights[y * WIDTH + x] = height;
    // Umber crevices, clay midtones, desaturated taupe dry-brush. Deliberately
    // coloured paint rather than a grayscale bump multiplied by flat brown.
    const tone = clamp(0.43 + (plate - 0.5) * 0.32 + (wash - 0.5) * 0.18 + dry * 0.18 - crack * 0.21 - split * 0.12 + lip * 0.10);
    const cool = band(0.40, 0.70, wash) * 0.34;
    const i = (y * WIDTH + x) * 4;
    albedo[i] = Math.round(57 + 106 * tone - cool * 12 + grain * 105);
    albedo[i + 1] = Math.round(41 + 94 * tone + cool * 8 + grain * 90);
    albedo[i + 2] = Math.round(31 + 79 * tone + cool * 16 + grain * 70);
    albedo[i + 3] = 255;
    const rough = Math.round(255 * clamp(0.88 + crack * 0.09 - dry * 0.055));
    roughness[i] = roughness[i + 1] = roughness[i + 2] = rough;
    roughness[i + 3] = 255;
  }
  const at = (x: number, y: number): number => heights[((y + HEIGHT) % HEIGHT) * WIDTH + (x + WIDTH) % WIDTH]!;
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
    const dx = (at(x + 1, y) - at(x - 1, y)) * 3.4;
    const dy = (at(x, y + 1) - at(x, y - 1)) * 3.4;
    const length = Math.hypot(dx, dy, 1), i = (y * WIDTH + x) * 4;
    normals[i] = Math.round(255 * (0.5 - dx * 0.5 / length));
    normals[i + 1] = Math.round(255 * (0.5 - dy * 0.5 / length));
    normals[i + 2] = Math.round(255 * (0.5 + 0.5 / length));
    normals[i + 3] = 255;
  }
  return { albedo, normals, roughness };
}

// What the maps hold until the painted ones land: the bark's middle tone,
// flat, facing out, at its base roughness.
export function barkPaintStandIn(): BarkPaint {
  const fill = (r: number, g: number, b: number): Uint8Array<ArrayBuffer> => {
    const data = new Uint8Array(WIDTH * HEIGHT * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
    return data;
  };
  const tone = 0.43;
  const rough = Math.round(255 * 0.88);
  return {
    albedo: fill(Math.round(57 + 106 * tone), Math.round(41 + 94 * tone), Math.round(31 + 79 * tone)),
    normals: fill(128, 128, 255),
    roughness: fill(rough, rough, rough),
  };
}
