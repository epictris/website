import * as T from "three";

// Preview-only, shared tile. Height is in metres; the normal is derived from
// its slope, so the small leaves remain shallow instead of looking like rocks.
export function mossLeafNormals(): T.DataTexture {
  const size = 512, tile = .32, height = new Float32Array(size * size);
  let seed = 8721;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const stamp = (cx: number, cy: number, length: number, width: number, angle: number, relief: number) => {
    const r = Math.ceil(Math.max(length, width) * size / tile);
    const px = cx * size, py = cy * size, co = Math.cos(angle), si = Math.sin(angle);
    for (let y = Math.floor(py) - r; y <= py + r; y++) for (let x = Math.floor(px) - r; x <= px + r; x++) {
      const dx = (x - px) * tile / size, dy = (y - py) * tile / size;
      const u = (dx * co + dy * si) / length;
      const v = (-dx * si + dy * co) / (width * (1 - .25 * u));
      const q = u * u + v * v;
      if (q >= 1) continue;
      const edge = 1 - q;
      const h = relief * edge * edge * (1 + .18 * u);
      const i = ((y % size + size) % size) * size + (x % size + size) % size;
      height[i] = Math.max(height[i], h);
    }
  };
  for (let clump = 0; clump < 100; clump++) {
    const cx = rand(), cy = rand(), turn = rand() * Math.PI * 2;
    stamp(cx, cy, .016 + rand() * .009, .012 + rand() * .008, turn, .0003);
    for (let leaf = 0; leaf < 7; leaf++) {
      const angle = turn + leaf * 2.4 + rand() * .7, reach = rand() * .014;
      stamp(cx + Math.cos(angle) * reach / tile, cy + Math.sin(angle) * reach / tile,
        .005 + rand() * .008, .0025 + rand() * .0035, angle, .0004 + rand() * .0006);
    }
  }
  const pixels = new Uint8Array(size * size * 4), step = tile / size;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (height[y * size + (x + 1) % size] - height[y * size + (x + size - 1) % size]) / (2 * step);
    const dy = (height[((y + 1) % size) * size + x] - height[((y + size - 1) % size) * size + x]) / (2 * step);
    const n = new T.Vector3(-dx, -dy, 1).normalize(), i = (y * size + x) * 4;
    pixels[i] = Math.round((n.x * .5 + .5) * 255);
    pixels[i + 1] = Math.round((n.y * .5 + .5) * 255);
    pixels[i + 2] = Math.round((n.z * .5 + .5) * 255); pixels[i + 3] = 255;
  }
  const tex = new T.DataTexture(pixels, size, size);
  tex.wrapS = tex.wrapT = T.RepeatWrapping;
  tex.magFilter = T.LinearFilter; tex.minFilter = T.LinearMipmapLinearFilter;
  tex.generateMipmaps = true; tex.needsUpdate = true;
  tex.name = "shared shallow moss leaves";
  return tex;
}

export { markMossSurface, dressMossSurface } from "../../src/render3d/mossSurface";
