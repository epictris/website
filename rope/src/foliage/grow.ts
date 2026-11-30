// Growing one decoration on its rock (docs/foliage.md): what
// tools/blender/decoration_prepare.py and the scene exporter did with the
// add-ons in Blender, done here, DOM-free, so the editor and the game grow the
// same plant from the same settings on the rock they draw - in a worker
// (`worker.ts`) or under bun (the tests).
//
// The request is in the formation's frame as the level holds it (three's
// axes: x right, y up, z toward the camera, metres); the generators work in
// Blender's (x, -z, y of that) with the rock standing at its frame in the
// scene, as decoration_prepare.py stood it, because every constant direction
// in them - up, the camera's side, the depth the detail budget reads - is
// the world's. What they grow is carried back into the rock's own frame in
// three's axes, as scene_export.py `unframe_decoration` carried it.

import type { DecorationFrame } from "../formation/decoration";
import type { DecorationAnchor, DecorationKind, DecorationSettings, PaintStamp } from "../level/levelFormat";
import schemaJson from "../level/decorationSchema.json";
import { growBiolume } from "./biolume";
import { growFern } from "./fern";
import { growGlow } from "./glow";
import { FORWARD, tangentOn } from "./hash";
import { growIvy } from "./ivy";
import { slopeOf } from "./lod";
import { Surface, TriangleTree } from "./surface";
import type { GrownPart, HostRock, PartLook, PlantContext, PlantOutput, Values } from "./types";
import { GrowthError } from "./types";
import { Affine, M3, V } from "./vec";
import { growVine } from "./vine";

// A rock as the renderer draws it: its triangles in the formation's frame
// (three's axes, metres).
export interface RockMesh {
  position: Float32Array;
  index: Uint32Array;
}

export interface GrowRequest {
  kind: DecorationKind;
  seed?: number;
  settings?: DecorationSettings;
  // A placed one: where it stands (`onRock`). A painted one: its strokes.
  at?: DecorationAnchor;
  stamps?: readonly PaintStamp[];
  // Where the rock stands in the scene (`decorationFrame`).
  frame?: DecorationFrame;
  // The level's focal length, mm (the detail budget's lens).
  lens?: number;
}

// A grown part in the formation's frame, three's axes, ready to be a
// BufferGeometry: positions, normals, UVs, colours (`colorSize` 3 or 4 a
// vertex) and triangles, and any extra attributes.
export interface GrownMeshPart {
  name: string;
  position: Float32Array;
  normal: Float32Array;
  uv: Float32Array;
  color: Float32Array;
  colorSize: 3 | 4;
  index: Uint32Array;
  attributes: Record<string, { itemSize: number; array: Float32Array }>;
  look: PartLook;
  castShadow: boolean;
}

export interface GrowResult {
  parts: GrownMeshPart[];
  stats: Record<string, number>;
  warning?: string;
  // Where a placed one landed on the rock (decoration_prepare.py `land`).
  landed?: DecorationAnchor;
  ms: number;
}

// three's axes to Blender's and back (decoration_prepare.py `to_blender`).
const toBlender = (x: number, y: number, z: number): V => new V(x, -z, y);
const fromBlender = (v: V): [number, number, number] => [v.x, v.z, -v.y];

// The request's `frame` as a Blender world matrix: P M P^T with P the
// request-to-Blender axes, and the depth along Blender -y.
export function frameMatrix(frame: DecorationFrame | undefined): Affine {
  if (!frame) return Affine.identity();
  const p = new M3([1, 0, 0, 0, 0, -1, 0, 1, 0]);
  const turn = new M3(frame.m);
  return new Affine(p.multiply(turn).multiply(p.transposed()), new V(0, -frame.z, 0));
}

// The rock, in its own frame and standing in the scene, for every growth on
// it (built once per rock and frame).
export function prepareHost(rock: RockMesh, frame?: DecorationFrame): HostRock {
  const world = frameMatrix(frame);
  const n = rock.position.length / 3;
  const placed = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const w = world.apply(toBlender(rock.position[i * 3]!, rock.position[i * 3 + 1]!, rock.position[i * 3 + 2]!));
    placed.set([w.x, w.y, w.z], i * 3);
  }
  return { surface: new Surface(new TriangleTree(placed, rock.index)), world };
}

// A decoration's settings by the add-on's property name: its own value, else
// the add-on's default (src/level/decorationSchema.json, and `EXTRA_DEFAULTS`
// for the add-on's properties its panel never showed).
interface SchemaJson {
  kinds: Record<string, { group: string }>;
  fields: Record<string, Record<string, { default: unknown }>>;
}
const SCHEMA = schemaJson as unknown as SchemaJson;
const EXTRA_DEFAULTS: Record<string, Record<string, unknown>> = {
  foliage: {
    shades: [true, true, true, true, true, true],
    painted_leaves: new Array<boolean>(14).fill(true), silhouette_leaves: new Array<boolean>(24).fill(false),
    glow_edits: "",
    frond_pieces: new Array<boolean>(10).fill(true),
  },
  ivy: {},
};
export function settingsReader(kind: DecorationKind, settings: DecorationSettings | undefined): Values {
  const group = SCHEMA.kinds[kind]?.group ?? kind;
  const fields = SCHEMA.fields[group] ?? {};
  const extra = EXTRA_DEFAULTS[group] ?? {};
  return (key: string) => {
    const own = settings?.[key];
    if (own !== undefined) return own;
    if (key in fields) return fields[key]!.default as ReturnType<Values>;
    if (key in extra) return extra[key] as ReturnType<Values>;
    throw new GrowthError(`no setting "${key}" for a ${kind}`);
  };
}

// A placed one's point carried along its normal onto the rock (the nearest
// hit within `reach` either way), with the rock's normal there
// (decoration_prepare.py `land`). In the rock's own frame, asked of the rock
// in the world: the frame is a rotation and a shift, so the rays and the
// distances are the same ones, and the rock needs one hierarchy, not two.
function land(host: HostRock, p0: V, n0: V, reach = 0.75): { p: V; n: V } {
  const p = host.world.apply(p0);
  const n = host.world.applyDir(n0).normalized();
  let best: { point: V; faceNormal: V } | null = null;
  let bestD = Infinity;
  for (const d of [n.neg(), n]) {
    const hit = host.surface.tree.rayCast(p.sub(d.mul(reach)), d, 2 * reach);
    if (hit) {
      const dist = hit.point.sub(p).length;
      if (dist < bestD) {
        bestD = dist;
        best = hit;
      }
    }
  }
  if (!best) return { p: p0, n: n0 };
  const back = host.world.inverted();
  const normal = best.faceNormal.dot(n) >= 0 ? best.faceNormal : best.faceNormal.neg();
  return { p: back.apply(best.point), n: back.applyDir(normal).normalized() };
}

// A rotation whose +Z is `normal` and whose +Y is `direction` in its tangent
// plane (foliage/ops.py `frame`).
function plantFrame(normal: V, direction: V): M3 {
  const z = normal.normalized();
  const y = tangentOn(direction, z);
  const x = y.cross(z).normalized();
  return M3.columns(x, y, z);
}

export function grow(host: HostRock, req: GrowRequest): GrowResult {
  const t0 = performance.now();
  const values = settingsReader(req.kind, req.settings);
  const seed = (req.seed ?? 0) >>> 0;
  const slope = slopeOf(req.lens);
  let out: PlantOutput;
  let landed: DecorationAnchor | undefined;
  if (req.kind === "ivy") {
    const stamps = (req.stamps ?? []).map((s) => {
      const l = land(host, toBlender(...s.p), toBlender(...s.n).normalized());
      return { p: host.world.apply(l.p), n: host.world.applyDir(l.n).normalized(), r: s.r, s: s.s };
    });
    if (!stamps.length) throw new GrowthError("a painted decoration with no strokes");
    out = growIvy({ host, stamps, values, seed, slope });
  } else {
    const at = req.at;
    if (!at) throw new GrowthError(`a ${req.kind} with no place on its rock`);
    const l = land(host, toBlender(...at.p), toBlender(...at.n).normalized());
    landed = { p: fromBlender(l.p), n: fromBlender(l.n) };
    const root = host.world.apply(l.p);
    const normal = host.world.applyDir(l.n).normalized();
    // A plant leans toward the game's camera (Blender -y) from its root; a
    // glow patch stands unturned on the world's up (glowgrow.py).
    const turn = req.kind === "glow" ? M3.identity() : plantFrame(normal, FORWARD);
    const plant = new Affine(turn, root);
    const direction = turn.apply(new V(0, 1, 0)).normalized();
    const ctx: PlantContext = { host, root, normal: turn.apply(new V(0, 0, 1)).normalized(), direction, plant, values, seed, slope };
    if (req.kind !== "glow") ctx.normal = normal;
    if (req.kind === "fern") out = growFern(ctx);
    else if (req.kind === "vine") out = growVine(ctx);
    else if (req.kind === "mushroom" || req.kind === "orbs") out = growBiolume(ctx, req.kind === "orbs" ? "ORBS" : "MUSHROOM");
    else if (req.kind === "glow") out = growGlow(ctx);
    else throw new GrowthError(`no grower for a ${req.kind}`);
  }
  const back = host.world.inverted();
  return {
    parts: out.parts.map((p) => inRockFrame(p, back)),
    stats: out.stats,
    ...(out.warning ? { warning: out.warning } : {}),
    ...(landed ? { landed } : {}),
    ms: performance.now() - t0,
  };
}

// A part grown in the world carried back into the rock's own frame, in
// three's axes, as Float32 arrays.
function inRockFrame(p: GrownPart, back: Affine): GrownMeshPart {
  const a = p.arrays;
  const n = a.position.length / 3;
  const position = new Float32Array(n * 3);
  const normal = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    position.set(fromBlender(back.apply(V.of(a.position, i * 3))), i * 3);
    normal.set(fromBlender(back.applyDir(V.of(a.normal, i * 3)).normalized()), i * 3);
  }
  const attributes: GrownMeshPart["attributes"] = {};
  for (const [name, at] of Object.entries(p.attributes ?? {})) attributes[name] = { itemSize: at.itemSize, array: Float32Array.from(at.array) };
  return {
    name: p.name,
    position,
    normal,
    uv: Float32Array.from(a.uv),
    color: Float32Array.from(p.color4 ?? a.color),
    colorSize: p.color4 ? 4 : 3,
    index: a.index,
    attributes,
    look: p.look,
    castShadow: p.castShadow,
  };
}
