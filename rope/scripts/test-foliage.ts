// The plants the game grows (docs/foliage.md), on a rock made here: every
// kind and variety grows something, the same thing every time, finite, on
// the rock and not in it, and its answer can cross to the page.
//
//   bun run scripts/test-foliage.ts
//
// What this cannot see: whether a fern LOOKS as the Blender add-on's did.
// That was proved against the add-ons on real rocks by the on-demand checks
// in scripts/foliage-parity/ (they need Blender), and is judged by eye in the
// editor. These cases hold the port's contract, not its numbers.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as THREE from "three";
import { GROWN_KINDS } from "../src/formation/decoration";
import type { GrownBakeSource } from "../src/formation/lightBake";
import { grow, prepareHost, settingsReader, type GrowRequest, type GrowResult, type RockMesh } from "../src/foliage/grow";
import { hexLinear } from "../src/foliage/hash";
import { SOLID_UV } from "../src/foliage/library";
import { V } from "../src/foliage/vec";
import schemaJson from "../src/level/decorationSchema.json";
import type { DecorationKind, DecorationSettings } from "../src/level/levelFormat";
import { writeGrownGlb } from "./grownGlb";

let failed = 0;
let passed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed++;
  else {
    failed++;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

// A rock in the formation's frame (three's axes, y up, z toward the camera):
// a slab 3 m wide, 1.2 m tall and 1.2 m deep with a boulder on it and a
// shelf jutting toward the camera, so there are tops to grow on and an
// overhang to hang from.
function rock(): RockMesh {
  const parts: THREE.BufferGeometry[] = [
    new THREE.BoxGeometry(3, 1.2, 1.2, 12, 6, 6).translate(0, -0.6, 0),
    new THREE.IcosahedronGeometry(0.5, 3).scale(1, 0.7, 0.8).translate(0.8, 0.2, -0.1),
    new THREE.BoxGeometry(1.2, 0.15, 0.6, 6, 1, 3).translate(-0.8, -0.1, 0.85),
  ];
  const position: number[] = [];
  const index: number[] = [];
  for (const g0 of parts) {
    const g = g0.index ? g0 : g0;
    const base = position.length / 3;
    const p = g.getAttribute("position");
    for (let i = 0; i < p.count; i++) position.push(p.getX(i), p.getY(i), p.getZ(i));
    if (g.index) for (let i = 0; i < g.index.count; i++) index.push(base + g.index.getX(i));
    else for (let i = 0; i < p.count; i++) index.push(base + i);
  }
  return { position: new Float32Array(position), index: new Uint32Array(index) };
}

const ROCK = rock();
const host = prepareHost(ROCK);

// Where each kind is planted: a fern on the slab's top, a vine at the shelf's
// front edge (to crawl over it and hang), mushrooms on the front face, orbs
// under the shelf, glow flora on the top, ivy painted over the top and front.
const TOP = { p: [-0.3, 0, 0.1] as [number, number, number], n: [0, 1, 0] as [number, number, number] };
const PLACES: Record<string, { p: [number, number, number]; n: [number, number, number] }> = {
  fern: TOP,
  vine: { p: [-0.8, -0.025, 1.15], n: [0, 0, 1] },
  mushroom: { p: [0.2, -0.7, 0.6], n: [0, 0, 1] },
  orbs: { p: [-0.8, -0.175, 0.85], n: [0, -1, 0] },
  glow: TOP,
};
const STROKES = [
  { p: [-0.6, 0, 0.2] as [number, number, number], n: [0, 1, 0] as [number, number, number], r: 0.3, s: 1 },
  { p: [-0.3, 0, 0.3] as [number, number, number], n: [0, 1, 0] as [number, number, number], r: 0.3, s: 1 },
  { p: [0.0, -0.1, 0.6] as [number, number, number], n: [0, 0, 1] as [number, number, number], r: 0.3, s: 1 },
];

function requestFor(kind: DecorationKind, settings?: DecorationSettings, seed = 1234): GrowRequest {
  return {
    kind,
    seed,
    ...(settings ? { settings } : {}),
    ...(kind === "ivy" ? { stamps: STROKES } : { at: PLACES[kind]! }),
  };
}

// The cases: every kind at its defaults, and every variety and form the
// generators branch on.
const CASES: { name: string; kind: DecorationKind; settings?: DecorationSettings }[] = [
  ...GROWN_KINDS.map((kind) => ({ name: kind, kind })),
  { name: "fern LEAFLET", kind: "fern", settings: { variety: "LEAFLET" } },
  { name: "fern LEAFLET with tiny leaves", kind: "fern", settings: { variety: "LEAFLET", leaflets: 4 } },
  { name: "fern SPRIG", kind: "fern", settings: { variety: "SPRIG" } },
  { name: "fern CREASED", kind: "fern", settings: { variety: "LEAFLET", leaf_form: "CREASED" } },
  { name: "vine flat leaves", kind: "vine", settings: { natural: false } },
  { name: "mushroom SHELF", kind: "mushroom", settings: { mushroom_form: "SHELF" } },
  ...["GROVE", "MUSHROOM", "LANTERN", "FERN", "REED"].map((k) => ({ name: `glow ${k}`, kind: "glow" as const, settings: { glow_kind: k } })),
  { name: "ivy CLUMPS", kind: "ivy", settings: { detail: "CLUMPS" } },
];

function same(a: GrowResult, b: GrowResult): boolean {
  if (a.parts.length !== b.parts.length) return false;
  return a.parts.every((p, i) => {
    const q = b.parts[i]!;
    const eq = (x: ArrayLike<number>, y: ArrayLike<number>): boolean => x.length === y.length && Array.prototype.every.call(x, (v: number, k: number) => Object.is(v, y[k]));
    return p.name === q.name && eq(p.position, q.position) && eq(p.normal, q.normal) && eq(p.uv, q.uv) && eq(p.color, q.color) && eq(p.index, q.index);
  });
}

for (const c of CASES) {
  let a: GrowResult;
  try {
    a = grow(host, requestFor(c.kind, c.settings));
  } catch (e) {
    check(c.name, false, `threw: ${e instanceof Error ? e.message : e}`);
    continue;
  }
  const triangles = a.parts.reduce((t, p) => t + p.index.length / 3, 0);
  check(`${c.name} grows`, triangles > 0, `${triangles} triangles`);
  // The same request grows the same plant, bit for bit: the game and the
  // editor, and every load, draw one plant.
  check(`${c.name} is deterministic`, same(a, grow(host, requestFor(c.kind, c.settings))));
  // Another seed grows another plant.
  check(`${c.name} follows its seed`, !same(a, grow(host, requestFor(c.kind, c.settings, 99))));
  let finite = true;
  let far = 0;
  const root = c.kind === "ivy" ? null : new V(...PLACES[c.kind]!.p);
  for (const p of a.parts) {
    for (const arr of [p.position, p.normal, p.uv, p.color]) for (const v of arr) if (!Number.isFinite(v)) finite = false;
    for (const k of p.index) if (k >= p.position.length / 3) finite = false;
    for (let i = 0; i < p.position.length; i += 3) {
      if (root) far = Math.max(far, V.of(p.position, i).distanceTo(root));
    }
  }
  check(`${c.name} is finite`, finite);
  // Not asked here: how far into the rock a vertex may go. The add-ons let a
  // fern's crown knot and a glow patch's mound sink into the rock on
  // purpose, and this rock's overlapping shells make "inside" ambiguous; the
  // parity checks hold placement to Blender's on real rocks instead. Only a
  // plant flung metres off its root is caught.
  if (root) check(`${c.name} stays near its root`, far < 6, `${far.toFixed(2)} m from its root`);
  // The worker transfers every array: a buffer listed twice cannot cross.
  const buffers = a.parts.flatMap((p) => [p.position.buffer, p.normal.buffer, p.uv.buffer, p.color.buffer, p.index.buffer, ...Object.values(p.attributes).map((x) => x.array.buffer)]);
  check(`${c.name} transfers`, new Set(buffers).size === buffers.length);
}

// Every field the editor offers for a grown kind has a default the
// generators can read.
const SCHEMA = schemaJson as unknown as { kinds: Record<string, { group: string; sections: { fields: { field: string }[] }[] }> };
const SCHEMA_FIELDS = (schemaJson as unknown as { fields: Record<string, Record<string, { default: unknown }>> }).fields;
for (const kind of GROWN_KINDS) {
  const read = settingsReader(kind, undefined);
  for (const s of SCHEMA.kinds[kind]?.sections ?? []) {
    for (const f of s.fields) {
      let ok = true;
      try {
        read(f.field);
      } catch {
        ok = false;
      }
      check(`${kind} reads ${f.field}`, ok);
    }
  }
}

// A fern's and a vine's palette (docs/foliage.md "Colour") recolours their
// leaves and nothing else: the add-on's six greens, written out, grow what no
// palette grows; another palette grows the same leaves in other colours; and
// at full Paint Tint a single blue dyes the plant blue.
{
  const greens = (SCHEMA_FIELDS.foliage!.palette!.default as string[]);
  const cases: [string, DecorationKind, DecorationSettings][] = [
    ["fern", "fern", {}],
    ["fern LEAFLET", "fern", { variety: "LEAFLET" }],
    ["fern SPRIG", "fern", { variety: "SPRIG" }],
    ["vine", "vine", {}],
    ["vine flat leaves", "vine", { natural: false }],
  ];
  for (const [name, kind, settings] of cases) {
    const plain = grow(host, requestFor(kind, settings));
    check(`${name}: the six greens are the default palette`, same(plain, grow(host, requestFor(kind, { ...settings, palette: greens }))));
    const violet = grow(host, requestFor(kind, { ...settings, palette: ["#2e2a6a", "#5a43a6", "#8f5fc0"] }));
    const shape = (r: GrowResult): GrowResult => ({ ...r, parts: r.parts.map((q) => ({ ...q, color: new Float32Array(0) })) });
    check(`${name}: a palette keeps the plant's shape`, same(shape(plain), shape(violet)));
    check(`${name}: a palette changes its colours`, !same(plain, violet));
    const blue = grow(host, requestFor(kind, { ...settings, palette: ["#3050d0"], paint_tint: 1 }));
    let g = 0;
    let b = 0;
    for (const q of blue.parts) for (let i = 0; i < q.color.length; i += 3) {
      g += q.color[i + 1]!;
      b += q.color[i + 2]!;
    }
    check(`${name}: one blue at full tint dyes it blue`, b > 2 * g, `blue ${b.toFixed(1)}, green ${g.toFixed(1)}`);
    // Below full tint the paint keeps only its brightness, never its green:
    // the leaves of a violet plant at the default tint are violet (the stems
    // and the crown, on the atlas's solid cell, keep their own colours). A
    // leaf's colour is its vertex colour times its paint, about this green.
    const paint = hexLinear("#84ae50");
    let greener = 0;
    let leaves = 0;
    for (const q of violet.parts) for (let i = 0, j = 0; i < q.color.length; i += 3, j += 2) {
      if (Math.abs(q.uv[j]! - SOLID_UV[0]) < 1e-6 && Math.abs(q.uv[j + 1]! - SOLID_UV[1]) < 1e-6) continue;
      leaves++;
      const [r, g, b] = [q.color[i]! * paint[0], q.color[i + 1]! * paint[1], q.color[i + 2]! * paint[2]];
      if (g > Math.min(r, b)) greener++;
    }
    check(`${name}: a violet palette at the default tint grows no green leaf`, leaves > 0 && greener === 0, `${greener} of ${leaves} vertices greener than violet`);
    // Brightness scales every colour of the plant and nothing else.
    const bright = grow(host, requestFor(kind, { ...settings, brightness: 2 }));
    check(`${name}: Brightness keeps the plant's shape`, same(shape(plain), shape(bright)));
    check(`${name}: Brightness 2 doubles every colour`, plain.parts.every((q, k) => q.color.every((c, i) => Math.abs(bright.parts[k]!.color[i]! - 2 * c) <= 1e-6 * Math.max(1, c))));
  }
}

// A rock standing off the plane grows the plant it grows square on, but for
// the detail budget: the frame is carried in and back out exactly.
{
  const plain = grow(host, requestFor("fern"));
  const turned = grow(prepareHost(ROCK, { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], z: 0.5 }), requestFor("fern"));
  check("a frame in front of the plane changes nothing", same(plain, turned));
}

// A growth that fails still goes to the light bake (`writeGrownGlb`): its
// empty scene must be a glb Blender's importer takes, whose every buffer has
// the integer `byteLength` the glTF spec requires. Four mushrooms that did not
// grow wrote `buffers: [{}]` and failed the whole bake (2026-11-30).
{
  const dir = mkdtempSync(join(tmpdir(), "foliage-empty-"));
  try {
    const path = join(dir, "empty.glb");
    const grown = { rock: "/generated/none/tier-0.glb", rockBytes: 0, generatorHash: "", request: requestFor("mushroom") };
    const stats = await writeGrownGlb(grown satisfies GrownBakeSource, join(dir, "no-rock.glb"), path);
    check("a growth that fails says why", stats.parts === 0 && !!stats.warning?.startsWith("did not grow"), JSON.stringify(stats));
    const glb = readFileSync(path);
    const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8")) as { buffers?: { byteLength?: unknown }[] };
    const bad = (json.buffers ?? []).filter((b) => !Number.isInteger(b.byteLength) || (b.byteLength as number) < 1);
    check("a growth that fails writes a valid empty glb", bad.length === 0, JSON.stringify(json.buffers));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
