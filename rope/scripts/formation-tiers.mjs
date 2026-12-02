// A baked formation's lower tiers, derived from its finest (docs/formations.md,
// "Level of detail").
//
//   node scripts/formation-tiers.mjs <dir>/tier-0.glb <dir> [--max N]
//
// Tier k has 1/4^k of tier 0's triangles (meshoptimizer's simplifier) and its
// maps at 1/2^k the side, re-encoded as the bake's were (AVIF 4:4:4, quality
// 90: encode-textures.mjs's rule for baked maps). Tiers stop at --max (3) or
// where the colour map would fall under MIN_COLOUR or the mesh under
// MIN_TRIANGLES, whichever comes first.
//
// Tier 0's normals are what the baked normal map was baked against: on a
// faceted rock every triangle carries its FACET's normal (a facet is an n-gon
// whose corners are only nearly coplanar, shaded as Blender shades the n-gon),
// and a boulder bake is smooth-shaded, its corners' normals differing. A lower
// tier drops the normals (so the simplifier can weld by position and UV),
// simplifies, splits the faces again and gives each corner the normal tier 0
// has where it lies (`carryNormals`). Until 2026-12-02 each face was given its
// own normal instead, which on a facet of slivers is a little different for
// every sliver, so the baked normals turned each sliver into a dark or light
// strip across the facet (the back wall on `ball`, baked that day, showed it
// at tier 1 and not at 0), and left a smooth rock's lower tiers flat.
//
// Prints `TIERS <json>`: every tier's triangles, map sides and bytes, tier 0
// included.
//
// Node, not Bun, for encode-textures.mjs's reason (sharp under Bun).

import { renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dequantize, normals, quantize, simplify, textureCompress, unweld, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import sharp from "sharp";

const argv = process.argv.slice(2);
const [tier0, dir] = argv;
const maxAt = argv.indexOf("--max");
const MAX = maxAt === -1 ? 3 : Number(argv[maxAt + 1]);
if (!tier0 || !dir || !(MAX >= 0)) {
  console.error("usage: node scripts/formation-tiers.mjs <tier-0.glb> <dir> [--max N]");
  process.exit(2);
}
const MIN_COLOUR = 128;
const MIN_TRIANGLES = 400;

await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
await MeshoptSimplifier.ready;
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });

function facts(doc, bytes) {
  let triangles = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const idx = prim.getIndices();
      triangles += (idx ? idx.getCount() : prim.getAttribute("POSITION").getCount()) / 3;
    }
  }
  const side = (re) => {
    let s = 0;
    for (const t of doc.getRoot().listTextures()) {
      if (re.test(t.getName())) s = Math.max(s, t.getSize()?.[0] ?? 0);
    }
    return s;
  };
  return { triangles: Math.round(triangles), colour: side(/ baked colour$/), normal: side(/ baked normal$/), bytes };
}

// Every corner of `doc` (unwelded: each triangle three vertices of its own)
// given tier 0's normal where it lies, per primitive (the tiers keep tier 0's
// meshes and primitives in order, which is checked). Each corner is looked up
// a quarter of the way in toward its triangle's centre, not at itself: a
// corner on a facet's edge is as near the neighbouring facet as its own, and
// the point inside lands on the facet the triangle covers, so a flat facet's
// triangles carry its one normal and a smooth rock's are interpolated. Tier
// 0's normal there is the nearest point's on the nearest triangle facing the
// corner's way (its own normal within 90 degrees of the face's). A corner
// with nothing facing its way within reach keeps its face normal.
//
// The grids are built once per source primitive and kept across the tiers.
function carryNormals(source) {
  const sourcePrims = source.getRoot().listMeshes().flatMap((m) => m.listPrimitives());
  const grids = new Map();
  return (doc) => {
    const prims = doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives());
    if (prims.length !== sourcePrims.length) {
      throw new Error(`carryNormals: ${prims.length} primitives against tier 0's ${sourcePrims.length}; a transform dropped one`);
    }
    prims.forEach((prim, i) => {
      const from = sourcePrims[i];
      let grid = grids.get(from);
      if (!grid) grids.set(from, (grid = triangleGrid(from)));
      const pos = prim.getAttribute("POSITION");
      const nor = prim.getAttribute("NORMAL");
      if (prim.getIndices() || !nor) throw new Error("carryNormals expects unwelded primitives with normals");
      const corners = [[], [], []];
      for (let v = 0; v < pos.getCount(); v += 3) {
        for (let k = 0; k < 3; k++) pos.getElement(v + k, corners[k]);
        const [a, b, c] = corners;
        const face = faceNormal(a, b, c);
        if (!face) continue;
        const centre = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
        for (let k = 0; k < 3; k++) {
          const p = corners[k];
          const inside = [p[0] + 0.25 * (centre[0] - p[0]), p[1] + 0.25 * (centre[1] - p[1]), p[2] + 0.25 * (centre[2] - p[2])];
          const n = grid.normalAt(inside, face);
          if (n) nor.setElement(v + k, n);
        }
      }
    });
  };
}

function faceNormal(a, b, c) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const l = Math.hypot(n[0], n[1], n[2]);
  return l > 0 ? [n[0] / l, n[1] / l, n[2] / l] : null;
}

// The point of triangle abc nearest p (Ericson, Real-Time Collision Detection
// 5.1.5).
function closestPoint(p, a, b, c) {
  const sub = (x, y) => [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
  const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  let q;
  if (d1 <= 0 && d2 <= 0) q = a;
  else {
    const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
    if (d3 >= 0 && d4 <= d3) q = b;
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) { const t = d1 / (d1 - d3); q = [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]; }
      else {
        const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
        if (d6 >= 0 && d5 <= d6) q = c;
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) { const t = d2 / (d2 - d6); q = [a[0] + t * ac[0], a[1] + t * ac[1], a[2] + t * ac[2]]; }
          else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const t = (d4 - d3) / (d4 - d3 + (d5 - d6));
              q = [b[0] + t * (c[0] - b[0]), b[1] + t * (c[1] - b[1]), b[2] + t * (c[2] - b[2])];
            } else {
              const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
              q = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
            }
          }
        }
      }
    }
  }
  return q;
}

// The normal at q, a point of triangle t: its corners' normals weighted by
// q's barycentric coordinates, normalised.
function normalOn(t, q) {
  const v0 = [t.b[0] - t.a[0], t.b[1] - t.a[1], t.b[2] - t.a[2]];
  const v1 = [t.c[0] - t.a[0], t.c[1] - t.a[1], t.c[2] - t.a[2]];
  const v2 = [q[0] - t.a[0], q[1] - t.a[1], q[2] - t.a[2]];
  const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
  const d00 = dot(v0, v0), d01 = dot(v0, v1), d11 = dot(v1, v1), d20 = dot(v2, v0), d21 = dot(v2, v1);
  const den = d00 * d11 - d01 * d01;
  const v = den > 0 ? (d11 * d20 - d01 * d21) / den : 1 / 3;
  const w = den > 0 ? (d00 * d21 - d01 * d20) / den : 1 / 3;
  const u = 1 - v - w;
  const n = [0, 1, 2].map((k) => u * t.na[k] + v * t.nb[k] + w * t.nc[k]);
  const l = Math.hypot(n[0], n[1], n[2]);
  return l > 0 ? [n[0] / l, n[1] / l, n[2] / l] : t.n;
}

// A primitive's triangles in a uniform grid of their bounding boxes, asked for
// tier 0's normal at the nearest point of the nearest triangle facing a given
// way (its corners' averaged normal within 90 degrees of it: the normal it is
// shaded by, not its winding, which a folded sliver of tier 0 can have
// reversed).
function triangleGrid(prim) {
  const pos = prim.getAttribute("POSITION");
  const nor = prim.getAttribute("NORMAL");
  const idx = prim.getIndices();
  const count = idx ? idx.getCount() : pos.getCount();
  const corner = (t) => (idx ? idx.getScalar(t) : t);
  const tris = [];
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let t = 0; t + 2 < count; t += 3) {
    const a = pos.getElement(corner(t), []), b = pos.getElement(corner(t + 1), []), c = pos.getElement(corner(t + 2), []);
    const face = faceNormal(a, b, c);
    if (!face) continue;
    let n = face;
    let na = face, nb = face, nc = face;
    if (nor) {
      [na, nb, nc] = [0, 1, 2].map((k) => nor.getElement(corner(t + k), []));
      const s = [na[0] + nb[0] + nc[0], na[1] + nb[1] + nc[1], na[2] + nb[2] + nc[2]];
      const l = Math.hypot(s[0], s[1], s[2]);
      if (l > 0) n = [s[0] / l, s[1] / l, s[2] / l];
    }
    tris.push({ a, b, c, n, na, nb, nc });
    for (const p of [a, b, c]) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  const extent = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-6);
  // A cell the size of a typical triangle (its median longest side): the
  // triangles lie on a surface, not through a volume, so sizing cells by
  // their count in the box put hundreds in each.
  const sides = tris.map((t) => Math.max(...[0, 1, 2].map((k) => Math.max(t.a[k], t.b[k], t.c[k]) - Math.min(t.a[k], t.b[k], t.c[k])))).sort((x, y) => x - y);
  const cell = Math.max(sides[Math.floor(sides.length / 2)] ?? extent, extent / 1024, 1e-6);
  const cells = new Map();
  const at = (x, k) => Math.floor((x - lo[k]) / cell);
  // Cells reach one past the grid on every side (a query's shell), so the
  // key's stride leaves room for them.
  const span = Math.ceil(extent / cell) + 4;
  const key = (i, j, k) => (i + 2) + span * ((j + 2) + span * (k + 2));
  tris.forEach((tri, i) => {
    const mn = [0, 1, 2].map((k) => at(Math.min(tri.a[k], tri.b[k], tri.c[k]), k));
    const mx = [0, 1, 2].map((k) => at(Math.max(tri.a[k], tri.b[k], tri.c[k]), k));
    for (let x = mn[0]; x <= mx[0]; x++) for (let y = mn[1]; y <= mx[1]; y++) for (let z = mn[2]; z <= mx[2]; z++) {
      const kk = key(x, y, z);
      let list = cells.get(kk);
      if (!list) cells.set(kk, (list = []));
      list.push(i);
    }
  });
  const reach = Math.ceil(extent / cell) + 1;
  return {
    normalAt(p, facing) {
      const c = [at(p[0], 0), at(p[1], 1), at(p[2], 2)];
      let best = null, bestQ = null, bestD = Infinity;
      const seen = new Set();
      for (let r = 0; r <= reach; r++) {
        // Every triangle within r - 1 cells has been tried, and one not yet
        // tried lies wholly at r cells or more, so at least (r - 1) cells off.
        if (best && Math.sqrt(bestD) <= (r - 1) * cell) break;
        for (let x = c[0] - r; x <= c[0] + r; x++) for (let y = c[1] - r; y <= c[1] + r; y++) for (let z = c[2] - r; z <= c[2] + r; z++) {
          if (Math.max(Math.abs(x - c[0]), Math.abs(y - c[1]), Math.abs(z - c[2])) !== r) continue;
          if (x < -1 || y < -1 || z < -1 || x > span - 3 || y > span - 3 || z > span - 3) continue;
          for (const i of cells.get(key(x, y, z)) ?? []) {
            if (seen.has(i)) continue;
            seen.add(i);
            const tri = tris[i];
            if (tri.n[0] * facing[0] + tri.n[1] * facing[1] + tri.n[2] * facing[2] <= 0) continue;
            const q = closestPoint(p, tri.a, tri.b, tri.c);
            const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
            if (d < bestD) { bestD = d; best = tri; bestQ = q; }
          }
        }
      }
      return best ? normalOn(best, bestQ) : null;
    },
  };
}

const base = await io.read(tier0);
const source = await io.read(tier0);
await source.transform(dequantize());
const carry = carryNormals(source);
const tiers = [facts(base, statSync(tier0).size)];
for (let k = 1; k <= MAX; k++) {
  const prev = tiers[0];
  const colour = Math.floor(prev.colour / 2 ** k);
  const normal = Math.floor(prev.normal / 2 ** k);
  const ratio = 1 / 4 ** k;
  if ((prev.colour && colour < MIN_COLOUR) || prev.triangles * ratio < MIN_TRIANGLES) break;
  const doc = await io.read(tier0);
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) prim.setAttribute("NORMAL", null);
  }
  await doc.transform(
    dequantize(),
    weld(),
    simplify({ simplifier: MeshoptSimplifier, ratio, error: 0.01 }),
    unweld(),
    normals({ overwrite: true }),
    carry,
    quantize(),
  );
  for (const [re, side] of [[/ baked colour$/, colour], [/ baked normal$/, normal]]) {
    if (!side) continue;
    await doc.transform(
      textureCompress({ encoder: sharp, pattern: re, formats: /^image\/avif$/, targetFormat: "avif", quality: 90, chromaSubsampling: "4:4:4", resize: [side, side] }),
    );
  }
  const out = join(dir, `tier-${k}.glb`);
  // Written beside and renamed, so a reader never meets half a file.
  writeFileSync(`${out}.partial`, await io.writeBinary(doc));
  renameSync(`${out}.partial`, out);
  tiers.push(facts(doc, statSync(out).size));
}
console.log(`TIERS ${JSON.stringify(tiers)}`);
