// A bouncy mushroom's cap paint (proceduralMushroom.ts): one shared set of
// three 1024 x 1024 maps - colour, detail (bump in red, roughness in green)
// and emission - every mushroom of every level wears.
//
// A high-resolution, procedurally painted map keeps circular spots smooth
// independently of mesh tessellation. Positions are fixed across edits.
//
// Its own module so it can be painted OFF the page's thread
// (`mushroomCapWorker.ts`): it is a million pixels of twelve spots each, about
// 0.8 s of the editor's load of `ball` when it was painted inline (trace
// 2026-11-30), all of it before the scene could be drawn. A bun script, which
// has no page to keep responsive, paints it in place (`proceduralMushroom`).

import * as THREE from "three";

export const CAP_PAINT_SIZE = 1024;

export interface CapPaint {
  paint: Uint8Array<ArrayBuffer>;
  detail: Uint8Array<ArrayBuffer>;
  emission: Uint8Array<ArrayBuffer>;
}

export function paintMushroomCap(): CapPaint {
  const size = CAP_PAINT_SIZE;
  const pixels = new Uint8Array(size * size * 4);
  const detail = new Uint8Array(size * size * 4);
  const emission = new Uint8Array(size * size * 4);
  const dots = [
    [-.16, .12, .095], [.25, .28, .085], [-.44, .39, .075],
    [.04, -.32, .10], [.48, -.17, .075], [-.48, -.26, .09],
    [.15, .67, .065], [-.20, -.65, .07], [.66, .30, .065],
    [-.70, .05, .065], [.43, -.57, .06], [-.30, .68, .06],
  ];
  const spot = new THREE.Color('#ced5f2');
  const paint = new THREE.Color();
  let seed = 1937;
  const pigment = Array.from({ length: 32 * 32 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  });
  const wash = (x: number, y: number): number => {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const at = (a: number, b: number) => pigment[(b & 31) * 32 + (a & 31)]!;
    return THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(at(ix, iy), at(ix+1, iy), sx),
      THREE.MathUtils.lerp(at(ix, iy+1), at(ix+1, iy+1), sx), sy);
  };
  const center = new THREE.Color('#514481'), rim = new THREE.Color('#426f9b');
  const edgeViolet = new THREE.Color('#7961a7');
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = 2 * x / (size - 1) - 1, v = 2 * y / (size - 1) - 1;
    const radius = Math.hypot(u,v), angle = Math.atan2(v,u);
    const soft = wash((u+1)*12+11, (v+1)*12+2);
    const tooth = wash((u+1)*65+5, (v+1)*65+17);
    const streak = Math.sin(angle*83+radius*15+2*soft)*THREE.MathUtils.smoothstep(radius,.15,.8);
    paint.copy(center).lerp(rim, THREE.MathUtils.smoothstep(radius,.1,1));
    const edgeBlend = THREE.MathUtils.smoothstep(radius, .76+.025*Math.sin(5*angle), .98);
    paint.lerp(edgeViolet, edgeBlend*(.55+.15*Math.sin(5*angle+.8)+.10*Math.sin(9*angle)));
    paint.multiplyScalar(.94+.10*soft+.035*(tooth-.5)+.025*streak);
    let coverage = 0;
    // How far each spot's light spreads into the cap around it: 1 at its
    // edge, falling off over about half its radius.
    let halo = 0;
    for (const [dx, dy, r] of dots) {
      const a = Math.atan2(v-dy,u-dx);
      const shape = 1+.12*Math.sin(3*a+dx*17)+.07*Math.sin(5*a+dy*13)+.12*(soft-.5);
      const distance = Math.hypot((u-dx)*(1+dy*.3),(v-dy)*(1-dx*.25));
      const edge = THREE.MathUtils.clamp((r*shape-distance)/.025+.5,0,1);
      coverage = Math.max(coverage, edge * edge * (3 - 2 * edge));
      halo = Math.max(halo, Math.exp(-Math.max(0, distance - r*shape) / (r * .45)));
    }
    paint.lerp(spot, coverage * (.78 + .12*soft));
    const i = (y * size + x) * 4;
    pixels[i] = Math.round(paint.r * 255);
    pixels[i+1] = Math.round(paint.g * 255);
    pixels[i+2] = Math.round(paint.b * 255);
    pixels[i+3] = 255;
    // Bump height in red, roughness in green: raised satin spots.
    detail[i] = Math.round(90+coverage*80+tooth*16+streak*5);
    detail[i+1] = Math.round(210-coverage*60+tooth*12);
    detail[i+3] = 255;
    // The spots are what glow on the cap: a pale cyan core, and around it
    // a deeper cyan halo where their light spreads into the cap. There is
    // no bloom pass, so the halo is what makes a spot read as a light
    // rather than as pale paint. The map is nothing else, so the cap's
    // emissive intensity is the spots' brightness.
    const around = halo * (1 - coverage) * .35;
    emission[i] = Math.round(Math.min(255, coverage*150 + around*40));
    emission[i+1] = Math.round(Math.min(255, coverage*235 + around*170));
    emission[i+2] = Math.round(Math.min(255, coverage*255 + around*255));
    emission[i+3] = 255;
  }
  return { paint: pixels, detail, emission };
}

// What the maps hold until the painted ones land: the cap's middle colour,
// flat, its base roughness, and no glow, so a cap drawn in that moment is a
// plain cap rather than a black or a white one.
export function capPaintStandIn(): CapPaint {
  const size = CAP_PAINT_SIZE;
  const center = new THREE.Color('#514481');
  const fill = (r: number, g: number, b: number): Uint8Array<ArrayBuffer> => {
    const data = new Uint8Array(size * size * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
    return data;
  };
  return {
    paint: fill(Math.round(center.r * 255), Math.round(center.g * 255), Math.round(center.b * 255)),
    detail: fill(90, 210, 0),
    emission: fill(0, 0, 0),
  };
}
