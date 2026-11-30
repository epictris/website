// Solid cave plants, in world metres (tools/blender/foliage/biolume.py,
// ported step for step): stemmed mushroom caps, wall shelves and pendant
// orbs, one mesh and one material per cluster. Same constants, same order of
// hash draws, same early-outs as the Python, so the same rock, root and
// settings grow the same cluster.
//
// UV.x is a baked emission weight, sampled through a tiny ramp image the
// material carries (`material`); an orb's bulb instead samples its painted
// lobes. Body colours are the vertex colours.

import { Builder } from "./builder";
import { DOWN, UP, rand, tangentOn, type RGB } from "./hash";
import { circleSegments, placedTexel } from "./lod";
import { NO_AVOID, type Avoid, type Surface } from "./surface";
import { GrowthError, type GrownImage, type PlantContext, type PlantOutput } from "./types";
import { V } from "./vec";

const TAU = 2 * Math.PI;

export type BiolumeKind = "MUSHROOM" | "ORBS";

// The add-on's settings `grow` reads off `s` (settings.py's names).
export interface BiolumeSettings {
  kind: BiolumeKind;
  seed: number;
  mushroomForm: "CAP" | "SHELF";
  clusterCount: number;
  clusterRadius: number;
  bioSize: number;
  bioHeight: number;
  bioVariation: number;
  shapeVariation: number;
  surfaceDetail: number;
  capDome: number;
  orbStalk: number;
  bodyColor: RGB;
  glowColor: RGB;
  glowStrength: number;
}

function uv(weight: number): [number, number] {
  return [(0.5 + 63 * Math.max(0, Math.min(1, weight))) / 64, 0.5];
}

function tube(b: Builder, path: V[], radius: number, colour: RGB, glow = 0, sides = 6, tip = 0.3): void {
  const start = b.length;
  b.tube(path, radius, () => colour, sides, tip);
  const at = uv(glow);
  for (let i = start; i < b.length; i++) b.uv[i] = at;
}

function append(dst: Builder, src: Builder): void {
  const offset = dst.length;
  dst.pos.push(...src.pos);
  dst.nrm.push(...src.nrm);
  dst.col.push(...src.col);
  dst.uv.push(...src.uv);
  for (const t of src.tri) dst.tri.push([offset + t[0], offset + t[1], offset + t[2]]);
}

// Two radial skins and a luminous rolled rim. Shelves are 160-degree fans.
function cap(b: Builder, centre: V, axis: V, aim: V, radius: number, dome: number, colour: RGB, shelf = false, seed = 0, detail = 0.7, variation = 0.7): void {
  const forward = tangentOn(aim, axis);
  const side = forward.cross(axis).normalized();
  const tolerance = b.tolerance;
  const segments = circleSegments(radius, tolerance / 2, 48, 8, shelf ? Math.PI * 0.88 : TAU);
  const rings = circleSegments(Math.max(radius, dome), tolerance / 2, 10, 3, Math.PI / 2);
  // Fine raised gills/flecks collapse into the broad skin appearance.
  const gillsVisible = tolerance < radius * 0.009;
  const flecksVisible = tolerance < radius * 0.032;
  const fine = Math.max(0, 1 - tolerance / Math.max(radius * 0.018, 1e-9));
  // Projected gill strips occupy this share of the underside. Folding their
  // mean emission into the skin avoids losing the glow with the geometry.
  const gillCoverage = Math.min(1, (25 * (2 * 0.009) * 0.88) / (Math.PI * (shelf ? 0.44 : 1)));
  let gillSum = 0;
  for (let j = 0; j < 25; j++) gillSum += 0.25 + 0.35 * rand(seed, j, 6);
  const gillMean = gillSum / 25;
  const undersideGlow = gillsVisible ? 0.08 : 0.08 + gillCoverage * (gillMean - 0.08);
  const colourDetail = Math.max(0, 1 - tolerance / Math.max(radius * 0.1, 1e-9));
  const phase = rand(seed, 0, 5) * TAU;
  const oval = 1 - variation * rand(seed, 2, 5) * 0.22;
  const profile = 0.55 + rand(seed, 3, 5) * variation * 1.2;
  const angles: number[] = [];
  for (let j = 0; j <= segments; j++) angles.push(shelf ? -0.44 * Math.PI + (0.88 * Math.PI * j) / segments : (2 * Math.PI * j) / segments);

  const point = (r: number, a: number, underside = false): V => {
    let h = dome * Math.pow(Math.max(0, 1 - r * r), profile);
    // Interior folds fade out completely before the continuous smooth rim.
    h += radius * detail * fine * 0.018 * Math.sin(a * 24 + phase) * r * (1 - r) ** 2;
    if (underside && shelf) {
      // A fleshy bracket: the rounded top rises above a shallow belly,
      // rather than both skins following the same thin sheet.
      h = h * 0.18 - radius * (0.075 + 0.07 * Math.sin(Math.PI * r));
    } else if (underside) {
      h -= radius * (0.045 + 0.055 * (1 - r));
    }
    return centre.add(forward.mul(Math.cos(a)).add(side.mul(Math.sin(a)).mul(oval)).mul(radius).mul(r)).add(axis.mul(h));
  };

  const capStart = b.length;
  for (const underside of [false, true]) {
    const offset = b.length;
    for (let k = 0; k <= rings; k++) {
      const r = Math.max(0.008, k / rings);
      for (const a of angles) {
        const bands = Math.sin(r * (shelf ? 30 : 16) + phase + Math.sin(a * 3) * 0.6);
        const mottle = Math.sin(a * 11 + r * 22 + phase) * Math.sin(a * 7 - r * 15);
        const tone = 0.65 + 0.65 * r + detail * colourDetail * (0.23 * bands + 0.2 * mottle);
        const k2 = tone * (underside ? 0.65 : 1);
        const c: RGB = [Math.min(1, colour[0] * k2), Math.min(1, colour[1] * k2), Math.min(1, colour[2] * k2)];
        b.vertex(point(r, a, underside), uv(underside ? undersideGlow : 0), c);
      }
    }
    const before = b.tri.length;
    // Closed skins and rim must share every boundary vertex. Counts were
    // chosen before generation; do not independently simplify this grid.
    b.tolerance = 0;
    b.grid(offset, rings, segments);
    b.tolerance = tolerance;
    if (underside) for (let i = before; i < b.tri.length; i++) b.tri[i] = [b.tri[i]![2], b.tri[i]![1], b.tri[i]![0]];
  }
  if (shelf) {
    // Close the entire perimeter, including both rear edges and the tiny
    // inner arc. A shelf is a solid bracket, not an open pair of skins.
    const stride = segments + 1;
    const skin = (rings + 1) * stride;
    const boundary: number[] = [];
    for (let j = 0; j < stride; j++) boundary.push(rings * stride + j);
    for (let k = rings - 1; k >= 0; k--) boundary.push(k * stride + segments);
    for (let j = segments - 1; j >= 0; j--) boundary.push(j);
    for (let k = 1; k < rings; k++) boundary.push(k * stride);
    for (let i = 0; i < boundary.length; i++) {
      const a = capStart + boundary[i]!;
      const c = capStart + boundary[(i + 1) % boundary.length]!;
      b.tri.push([a, a + skin, c], [c, a + skin, c + skin]);
    }
  }
  const rim = angles.map((a) => point(1, a).sub(axis.mul(radius * 0.015)));
  tube(b, rim, radius * 0.019, [0.7, 0.85, 0.55], 1.0, 6, 1.0);
  // Raised radial gills live below the cap, not painted onto its top.
  const gillAngles = gillsVisible ? angles.filter((_a, i) => i % 2 === 0) : [];
  gillAngles.forEach((a, j) => {
    const path = [0.1, 0.3, 0.55, 0.8, 0.98].map((r) => point(r, a, true).sub(axis.mul(radius * 0.006)));
    tube(b, path, radius * 0.009, colour, 0.25 + 0.35 * rand(seed, j, 6));
  });
  // Small raised cap flecks; the larger silhouette and bands remain legible
  // at gameplay scale, the flecks reward a closer view.
  const flecks = flecksVisible ? Math.trunc(32 * detail) : 0;
  for (let j = 0; j < flecks; j++) {
    const r = 0.2 + 0.7 * Math.sqrt(rand(seed, j, 8));
    const a = angles[0]! + (angles[angles.length - 1]! - angles[0]!) * rand(seed, j, 9);
    const p = point(r, a).add(axis.mul(radius * 0.012));
    const size = radius * (0.012 + 0.02 * rand(seed, j, 10));
    const offset = b.length;
    const tint: RGB = [Math.min(1, colour[0] * 2.5 + 0.04), Math.min(1, colour[1] * 2.5 + 0.04), Math.min(1, colour[2] * 2.5 + 0.04)];
    for (let k = 0; k < 6; k++) {
      const t = (TAU * k) / 6;
      b.vertex(p.add(forward.mul(Math.cos(t)).add(side.mul(Math.sin(t))).mul(size)), uv(0.15 + 0.25 * rand(seed, j, 11)), tint);
    }
    for (let k = 1; k < 5; k++) b.tri.push([offset, offset + k + 1, offset + k]);
  }
}

// A single neck-to-bulb skin. A curved cubic neck matches the shoulder's
// position and tangent, so neither geometry nor shading has an attached-ball
// seam.
function bulb(b: Builder, centre: V, axis: V, radius: number, colour: RGB, root: V, rootNormal: V, bend: V, detail = 0.7, stretch = 1.15): void {
  const x = tangentOn(new V(1, 0, 0), axis);
  const y = axis.cross(x).normalized();
  const segments = circleSegments(radius * 1.08, b.tolerance / 2, 40, 8);
  const neckRings = circleSegments(Math.max(radius, centre.sub(root).length), b.tolerance / 2, 12, 4, Math.PI / 2);
  const bodyRings = circleSegments(radius * stretch, b.tolerance / 2, 22, 6, Math.PI);
  const ribDetail = Math.max(0, 1 - b.tolerance / Math.max(radius * (0.025 + detail * 0.045), 1e-9));
  const stride = segments + 1;
  const ribs = 6;
  const pear = 0.025;
  const join = 0.43; // blend into the upper shoulder, retaining more of the round bulb

  const bodyRadius = (t: number): number => radius * Math.pow(Math.max(0, Math.sin(t)), 0.9) * (1 - pear * Math.cos(t));

  const shoulder = centre.add(axis.mul(radius * stretch * Math.cos(join)));
  const span = shoulder.sub(root).length;
  // End derivative follows the sphere's meridian exactly; the root starts
  // along the attachment normal, keeping its first ring flush with the rock.
  const speed = 0.75;
  const endDelta = axis.neg().mul(radius * stretch * Math.sin(join) * speed);
  const dr = ((bodyRadius(join + 0.0001) - bodyRadius(join - 0.0001)) / 0.0002) * speed;
  const controls = [root, root.add(rootNormal.mul(span * 0.4)).add(bend), shoulder.sub(endDelta.div(3)), shoulder] as const;
  const radii = [radius * 0.23, radius * 0.11, bodyRadius(join) - dr / 3, bodyRadius(join)] as const;

  const cubicV = (u: number): V =>
    controls[0]
      .mul((1 - u) ** 3)
      .add(controls[1].mul(3 * u * (1 - u) ** 2))
      .add(controls[2].mul(3 * u * u * (1 - u)))
      .add(controls[3].mul(u ** 3));
  const cubicS = (u: number): number => radii[0] * (1 - u) ** 3 + radii[1] * (3 * u * (1 - u) ** 2) + radii[2] * (3 * u * u * (1 - u)) + radii[3] * u ** 3;

  const frameAt = (u: number): [V, number, V, V] => {
    if (u <= 1) {
      const p = cubicV(u);
      const rr = cubicS(u);
      // Fade from the host tangent plane into the bulb's cross-section.
      const up = rootNormal.neg().lerp(axis, u * u * (3 - 2 * u)).normalized();
      const xx = tangentOn(x, up);
      const yy = up.cross(xx).normalized();
      return [p, rr, xx, yy];
    }
    const t = join + (u - 1) * speed;
    return [centre.add(axis.mul(radius * stretch * Math.cos(t))), bodyRadius(t), x, y];
  };

  const surface = (u: number, a: number): V => {
    const [p, rr, xx, yy] = frameAt(u);
    let blend = Math.min(1, Math.max(0, u));
    blend = blend * blend * (3 - 2 * blend);
    const rib = 1 + blend * ribDetail * (0.025 + detail * 0.045) * Math.cos(ribs * a);
    return p.add(xx.mul(Math.cos(a)).add(yy.mul(Math.sin(a))).mul(rr * rib));
  };

  const top = b.vertex(root, uv(0), colour, rootNormal.neg());
  const start = b.length;
  const samples: number[] = [];
  for (let k = 0; k <= neckRings; k++) samples.push(k / neckRings);
  for (let k = 1; k < bodyRings; k++) samples.push(1 + ((Math.PI - join) * k) / bodyRings / speed);
  for (const u of samples) {
    const t = u > 1 ? join + (u - 1) * speed : join * u ** 3;
    for (let j = 0; j < stride; j++) {
      const a = (2 * Math.PI * j) / segments;
      const du = surface(u + 0.0001, a).sub(surface(u - 0.0001, a));
      const da = surface(u, a + 0.0001).sub(surface(u, a - 0.0001));
      b.vertex(surface(u, a), [0.1 + (0.8 * j) / segments, 0.1 + (0.8 * t) / Math.PI], colour, du.cross(da).normalized());
    }
  }
  const bottom = b.vertex(centre.sub(axis.mul(radius * stretch)), uv(0.05), colour);
  for (let j = 0; j < segments; j++) {
    const nj = j + 1;
    b.tri.push([top, start + j, start + nj]);
    for (let k = 0; k < samples.length - 1; k++) {
      const a = start + k * stride + j;
      const c = start + k * stride + nj;
      b.tri.push([a, a + stride, c], [c, a + stride, c + stride]);
    }
    const end = start + (samples.length - 1) * stride;
    b.tri.push([end + j, bottom, end + nj]);
  }
}

// biolume.py `grow`. Throws GrowthError.
export function grow(surface: Surface, root0: V, normal0: V, direction: V, s: BiolumeSettings, scale: number, avoid: Avoid = NO_AVOID, tolerance = 0): { out: Builder; stats: { parts: number; leaves: number } } {
  const hit = surface.nearest(root0, 0.15 * Math.max(scale, 0.1));
  if (hit === null) throw new GrowthError("Root is off its host; use Snap to Surface");
  // Surface.nearest's separating vector is useful for clearance, but tiny
  // tangential float errors at a point ON a face are not an attachment normal.
  const hitNormal = surface.tree.nearest(hit.point)!.faceNormal;
  if (s.kind === "ORBS" && hitNormal.z > 0.2) throw new GrowthError("Place pendant orbs on an underside or an overhang");
  const root = hit.point;
  const normal = normal0.normalized();
  const aim = tangentOn(direction, normal);
  const side = aim.cross(normal).normalized();
  const out = new Builder(tolerance);
  const accepted: [V, number][] = [];
  let count = 0;
  const colour = s.bodyColor;
  // A bounded number of placement attempts. A crowded patch grows fewer parts.
  for (let i = 0; i < s.clusterCount * 12; i++) {
    if (count >= s.clusterCount) break;
    const a = rand(s.seed, i, 1) * TAU;
    const d = Math.sqrt(rand(s.seed, i, 2)) * s.clusterRadius * scale;
    const q = root.add(aim.mul(Math.cos(a)).add(side.mul(Math.sin(a))).mul(d));
    const h = surface.nearest(q, Math.max(0.05 * scale, s.clusterRadius * scale * 0.75));
    if (h === null) continue;
    const n = surface.tree.nearest(h.point)!.faceNormal;
    if (n.dot(hitNormal) < 0.5) continue;
    const p = h.point.add(n.mul(0.004 * scale));
    const f = 1 + s.bioVariation * (2 * rand(s.seed, i, 3) - 1);
    const r = s.bioSize * scale * f;
    const height = s.bioHeight * scale * (1 + s.bioVariation * (2 * rand(s.seed, i, 14) - 1));
    const memberSeed = Math.trunc(rand(s.seed, i, 20) * 2147483647);
    const shape = s.shapeVariation;
    const tint = 1 + shape * (rand(s.seed, i, 21) - 0.5) * 0.6;
    const memberColour: RGB = [Math.min(1, colour[0] * tint), Math.min(1, colour[1] * tint), Math.min(1, colour[2] * tint)];
    if (accepted.some(([old, oldR]) => p.sub(old).length < r + oldR)) continue;
    const b = new Builder(tolerance);
    if (s.kind === "ORBS") {
      if (n.z > 0.2) continue;
      const axis = DOWN.mul(0.7)
        .add(n.mul(0.3))
        .add(side.mul((rand(s.seed, i, 22) - 0.5) * shape * 0.25))
        .normalized();
      const stalk = 2 * r * s.orbStalk * (1 - shape * rand(s.seed, i, 23) * 0.65);
      const stretch = 1.02 + shape * (rand(s.seed, i, 24) - 0.5) * 0.12;
      const neck = p.add(n.mul(r * 0.3)).add(axis.mul(stalk));
      bulb(b, neck.add(axis.mul(r * stretch)), axis.neg(), r, memberColour, h.point, n, aim.mul(r * shape * 0.25), s.surfaceDetail, stretch);
    } else if (s.kind === "MUSHROOM") {
      if (s.mushroomForm === "SHELF") {
        // Horizontal shelf projecting from the attachment's outward normal.
        const axis = Math.abs(n.z) < 0.85 ? UP : n;
        const outward = tangentOn(Math.abs(n.z) < 0.85 ? n : aim, axis);
        const centre = p.add(n.mul(r).mul(0.06));
        const dome = r * s.capDome * (0.9 + shape * (rand(s.seed, i, 27) - 0.5) * 0.5);
        cap(b, centre, axis, outward, r, dome, memberColour, true, memberSeed, s.surfaceDetail, shape);
      } else {
        const axis = UP.mul(0.7).add(n.mul(0.3)).normalized();
        let centre = p.add(n.mul(r).mul(0.4)).add(axis.mul(height));
        const bend = aim
          .mul(Math.cos(a))
          .add(side.mul(Math.sin(a)))
          .mul(r)
          .mul(shape)
          .mul(0.8);
        centre = centre.add(bend.mul(0.7));
        const stem = [p, p.add(n.mul(r).mul(0.15))];
        for (const t of [0.2, 0.4, 0.6, 0.8, 1]) stem.push(p.lerp(centre, t).add(bend.mul(Math.sin(t * Math.PI))));
        tube(b, stem, r * (0.1 + 0.04 * rand(s.seed, i, 25)), memberColour, 0, 8, 0.5);
        const capAxis = axis.add(bend.normalized().mul(shape * (rand(s.seed, i, 26) - 0.5) * 0.6)).normalized();
        const dome = r * s.capDome * (1 + shape * (rand(s.seed, i, 27) * 2 - 0.6));
        cap(b, centre, capAxis, aim, r, dome, memberColour, false, memberSeed, s.surfaceDetail, shape);
      }
    }
    // Check the actual geometry, not just the anchor; avoid burying caps/bulbs.
    if (avoid.hitsAny(b.pos)) continue;
    if (
      b.pos.some((v) => {
        const contact = surface.nearest(v);
        return contact !== null && contact.signed < -0.002 * scale;
      })
    )
      continue;
    append(out, b);
    accepted.push([p, r * 1.1]);
    count++;
  }
  if (!count) throw new GrowthError("No room to grow here; reduce Size or move the attachment");
  return { out, stats: { parts: count, leaves: 0 } };
}

// ---------------------------------------------------------------------------
// The material's generated images (biolume.py `material`, `orb_paint`,
// `packed_image`).

// An h x w image of linear RGB (row-major, numpy's `rgb[y, x, c]`, row 0 the
// bottom as Blender's pixels are).
interface Rgb {
  h: number;
  w: number;
  data: Float64Array;
}

// Broad softly shaded lobes and a luminous centre: the paint (linear RGB),
// the emission weight and the painted core (`orb_paint`).
function orbPaint(): { base: Rgb; weight: Float64Array; core: Float64Array } {
  const h = 128;
  const w = 256;
  const base = new Float64Array(h * w * 3);
  const weight = new Float64Array(h * w);
  const core = new Float64Array(h * w);
  for (let yy = 0; yy < h; yy++) {
    const v = ((yy + 0.5) / h - 0.1) / 0.8;
    for (let xx = 0; xx < w; xx++) {
      const u = ((xx + 0.5) / w - 0.1) / 0.8;
      const lobes = 0.5 + 0.5 * Math.cos(u * TAU * 6);
      const field = 0.2 + 0.4 * lobes ** 0.7;
      const silhouette = Math.sin(Math.min(1, Math.max(0, v)) * Math.PI) ** 0.8;
      const region = u >= -0.025 && u <= 1.025 && v >= -0.025 && v <= 1.025 ? 1 : 0;
      // A painted inner glow under a darker saturated membrane. This is a
      // stylized translucency cue, not alpha blending or screen-space transmission.
      const c = Math.abs(Math.sin(u * TAU)) ** 0.8 * silhouette ** 1.5 * region;
      const i = yy * w + xx;
      core[i] = c;
      weight[i] = (0.015 + field * 0.65 * silhouette + 0.28 * c) * region;
      const tone = region ? Math.min(1, Math.max(0, 0.72 + 0.28 * lobes)) : 1;
      base.fill(tone, i * 3, i * 3 + 3);
    }
  }
  return { base: { h, w, data: base }, weight, core };
}

// Each factor x factor block averaged (numpy's reshape and mean).
function reduce(a: Rgb, factor: number): Rgb {
  if (factor === 1) return a;
  const h = a.h / factor;
  const w = a.w / factor;
  const data = new Float64Array(h * w * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = 0; dy < factor; dy++) for (let dx = 0; dx < factor; dx++) sum += a.data[((y * factor + dy) * a.w + x * factor + dx) * 3 + c]!;
        data[(y * w + x) * 3 + c] = sum / (factor * factor);
      }
    }
  }
  return { h, w, data };
}

// `packed_image`: linear RGB to sRGB, stored as float32 into a byte image,
// which Blender rounds as `unit_float_to_uchar_clamp`; alpha opaque.
function packedImage(rgb: Rgb): GrownImage {
  const data = new Uint8Array(rgb.h * rgb.w * 4);
  const byte = (x: number): number => {
    const f = Math.fround(x);
    if (f <= 0) return 0;
    if (f > Math.fround(1 - 0.5 / 255)) return 255;
    return Math.trunc(Math.fround(Math.fround(255 * f) + 0.5));
  };
  for (let i = 0; i < rgb.h * rgb.w; i++) {
    for (let c = 0; c < 3; c++) {
      const l = rgb.data[i * 3 + c]!;
      data[i * 4 + c] = byte(l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055);
    }
    data[i * 4 + 3] = 255;
  }
  return { width: rgb.w, height: rgb.h, data };
}

// The images `material(ob, tolerance, scale)` packs: the emission (an orb's
// painted lobes, or a mushroom's 64-texel ramp UV.x samples) and, for orbs,
// the paint the vertex colour is multiplied by. RGBA8, sRGB-encoded bytes,
// rows bottom first (Blender's packed pixels as they were; glTF's export
// flipped both the rows and its V, so the same UVs sample the same texel).
export function biolumeImages(s: BiolumeSettings, tolerance: number, scale: number): { emission: GrownImage; paint?: GrownImage } {
  let weight: Float64Array;
  let core: Float64Array;
  let h: number;
  let w: number;
  let factor = 1;
  let paint: GrownImage | undefined;
  if (s.kind === "ORBS") {
    const painted = orbPaint();
    ({ weight, core } = painted);
    h = painted.base.h;
    w = painted.base.w;
    // Largest possible bulb: retain its circumference at the DOF budget.
    const pitch = (TAU * s.bioSize * scale * (1 + s.bioVariation)) / (256 * 0.8);
    while (factor < 8 && pitch * factor * 2 <= tolerance) factor *= 2;
    // Average the final coloured emission below, not just its factors.
    paint = packedImage(reduce(painted.base, factor));
  } else {
    h = 4;
    w = 64;
    weight = new Float64Array(h * w);
    // numpy's linspace(0, 1, 64): i * (1 / 63), the last exactly 1.
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) weight[y * w + x] = x === 63 ? 1 : x * (1 / 63);
    core = new Float64Array(h * w);
  }
  const g = s.glowColor;
  const rgb = new Float64Array(h * w * 3);
  for (let i = 0; i < h * w; i++) {
    const c2 = core[i]! ** 2;
    for (let c = 0; c < 3; c++) rgb[i * 3 + c] = weight[i]! * (g[c]! + (1 - g[c]!) * c2 * 0.28);
  }
  const emission = packedImage(reduce({ h, w, data: rgb }, factor));
  return paint ? { emission, paint } : { emission };
}

// The add-on's settings for a decoration (settings.py's properties).
export function biolumeSettings(ctx: PlantContext, kind: BiolumeKind): BiolumeSettings {
  const v = ctx.values;
  const rgb = (key: string): RGB => {
    const c = v(key) as number[];
    return [c[0]!, c[1]!, c[2]!];
  };
  return {
    kind,
    seed: ctx.seed,
    mushroomForm: v("mushroom_form") as "CAP" | "SHELF",
    clusterCount: v("cluster_count") as number,
    clusterRadius: v("cluster_radius") as number,
    bioSize: v("bio_size") as number,
    bioHeight: v("bio_height") as number,
    bioVariation: v("bio_variation") as number,
    shapeVariation: v("shape_variation") as number,
    surfaceDetail: v("surface_detail") as number,
    capDome: v("cap_dome") as number,
    orbStalk: v("orb_stalk") as number,
    bodyColor: rgb("body_color"),
    glowColor: rgb("glow_color"),
    glowStrength: v("glow_strength") as number,
  };
}

// settings.py `reach` for the biolume kinds.
export function biolumeReach(s: BiolumeSettings, scale = 1): number {
  return (s.clusterRadius + (s.bioHeight + 7 * s.bioSize) * (1 + s.bioVariation)) * scale + 0.15;
}

// What foliage/ops.py `rebuild` does for MUSHROOM and ORBS at scale 1: the
// detail budget from the plant's nearest possible depth, the cluster, and
// its material's images, as one part in the world.
export function growBiolume(ctx: PlantContext, kind: BiolumeKind): PlantOutput {
  const s = biolumeSettings(ctx, kind);
  const scale = 1;
  const texel = placedTexel(ctx.root.y - biolumeReach(s, scale), ctx.slope);
  const { out, stats } = grow(ctx.host.surface, ctx.root, ctx.normal, ctx.direction, s, scale, NO_AVOID, texel);
  const arrays = out.arrays();
  const images = biolumeImages(s, texel, scale);
  return {
    parts: [
      {
        name: kind === "ORBS" ? "orbs" : "mushrooms",
        arrays,
        look: {
          look: "biolume",
          orbs: kind === "ORBS",
          glowStrength: s.glowStrength,
          specular: kind === "ORBS" ? 0 : 0.15,
          ...images,
        },
        castShadow: true,
      },
    ],
    stats: { parts: stats.parts, leaves: stats.leaves, triangles: arrays.index.length / 3 },
  };
}
