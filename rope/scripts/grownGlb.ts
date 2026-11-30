// A grown decoration (a plant or an ivy the game grows itself, docs/foliage.md)
// as a plain GLB, for the light bake (scripts/light-bake.ts,
// docs/lighting-and-surfaces.md "Baked emission"). The game has no file for
// one: it grows it in a worker on the rock it draws (render3d/growth.ts). This
// grows it the same way, from the manifest's `GrownBakeSource` - the request
// the renderer asks with (`grownRequest`), on the same rock file, in the same
// frame - and writes what Blender's glTF importer reads, as the decoration
// GLBs the Blender add-ons exported read before 2026-11-30.
//
// The rock is read as `rockMeshOf` reads the decoded rock: every triangle
// primitive of the file's scene, carried by its node's world matrix into the
// file's (the rock's) frame, its quantised positions decoded as three's
// loader decodes them (`Accessor.getElement` normalises as
// `BufferAttribute.getX` does), each corner carried in double precision and
// rounded to float once.
//
// What each part becomes (render3d/grownLook.ts draws the same parts):
//
// - foliage (ferns, hanging vines) and ivy: the leaf atlas the game draws
//   (`RAW_ASSETS`, a PNG here) as baseColorTexture times COLOR_0, alpha MASK
//   at the add-ons' cutoff, both sides, so a leaf shades the bake as a card
//   of its own shape. The ivy at its full atlas whatever `atlasSize` the
//   detail budget chose: the smaller sheet is the same sheet drawn smaller.
// - biolume (mushrooms, orbs): the generator's emission ramp as the
//   emissiveTexture at its `glowStrength` (KHR_materials_emissive_strength),
//   the orbs' painted bulbs as baseColorTexture, times COLOR_0, both sides,
//   as foliage/biolume.py `material` is.
// - glow flora: its emission is per vertex (`_glow`, render3d/glowFlora.ts),
//   which glTF's material cannot say. COLOR_0 stays the body colour (which
//   the importer multiplies into the base colour, as the game's vertex
//   colours are), the emission rides as the custom attribute `_GLOW` (which
//   the importer keeps as a float mesh attribute: no clamp to 1, no bytes),
//   and the material says so in its extras (`emissionByAttribute`), which
//   light_bake.py `emit_by_vertex_colour` wires as glowgrow.py's own Blender
//   material wired it: Emission Color times the attribute, at the look's
//   strength. `_GLOW` is the shader's emission averaged as it leaves the
//   surface (`glowEmission`), not the raw `_glow`.
// - the ivy's shadow decal: left out. It darkens the rock's colour where it
//   is drawn, over whatever light reached the rock; a sheet 3 mm off the
//   rock in Cycles would block that light too, and the game would darken it
//   twice.
//
// UVs: the generators' are Blender's (v up from the bottom of the image),
// glTF's v runs down from the top row, so v is flipped; a generator's own
// image (`GrownImage`, rows bottom first) is written top row first to match.

import { type Buffer as GltfBuffer, Document, NodeIO, Primitive, TextureInfo, type Texture } from "@gltf-transform/core";
import { ALL_EXTENSIONS, KHRMaterialsEmissiveStrength } from "@gltf-transform/extensions";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MeshoptDecoder } from "meshoptimizer";
import sharp from "sharp";
import { grow, prepareHost, type GrownMeshPart, type GrowResult, type RockMesh } from "../src/foliage/grow";
import { averagedGills } from "../src/foliage/glowflora";
import { ATLAS_NAME } from "../src/foliage/library";
import { GLOW_RIM } from "../src/render3d/glowFlora";
import type { GrownImage, HostRock } from "../src/foliage/types";
import type { GrownBakeSource } from "../src/formation/lightBake";
import { RAW_ASSETS } from "../src/render3d/assets";
import { IVY_ATLAS, IVY_CLUMP_ATLAS } from "../src/render3d/ivyMaterial";
import glowLook from "../tools/blender/foliage/glow_look.json";
import { ROOT } from "./blendExport";

// The cutoff every leaf material cuts its alpha at (foliage/mesh_io.py and
// ivy/mesh_io.py ATLAS_CUTOFF, the game's `alphaTest`).
const ATLAS_CUTOFF = 0.35;

let reader: NodeIO | null = null;
async function io(): Promise<NodeIO> {
  if (reader) return reader;
  await MeshoptDecoder.ready;
  reader = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder });
  return reader;
}

// The rock's triangles in its own frame (three's axes, metres), as
// render3d/growth.ts `rockMeshOf` reads them off the loaded file.
//
// The iteration mesh (`geometry.glb`, render3d/formations.ts
// `loadGeometryFile`) is folded into the rock's frame as it loads
// (formationSlate.ts `prepareSlateGeometry`): each corner first copied to a
// float, then carried by the node's matrix and stored as a float again, which
// `rockMeshOf` then reads as it is. Those two roundings are taken here too, so
// the rock grown on is the renderer's to the last bit.
export async function readRockMesh(path: string): Promise<RockMesh> {
  const doc = await (await io()).read(path);
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const folded = path.endsWith("/geometry.glb");
  const positions: number[] = [];
  const indices: number[] = [];
  const v = [0, 0, 0];
  scene?.traverse((node) => {
    const mesh = node.getMesh();
    if (!mesh) return;
    const e = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      // three's loader makes a Mesh only of triangles; points and lines are
      // not the rock's surface.
      if (prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
      const pos = prim.getAttribute("POSITION");
      if (!pos) continue;
      const base = positions.length / 3;
      const twice = folded && !!prim.getAttribute("_FACET");
      for (let i = 0; i < pos.getCount(); i++) {
        pos.getElement(i, v);
        let [x, y, z] = v as [number, number, number];
        if (twice) [x, y, z] = [Math.fround(x), Math.fround(y), Math.fround(z)];
        // `Vector3.applyMatrix4`, term for term.
        const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
        const p = [(e[0] * x + e[4] * y + e[8] * z + e[12]) * w, (e[1] * x + e[5] * y + e[9] * z + e[13]) * w, (e[2] * x + e[6] * y + e[10] * z + e[14]) * w];
        positions.push(...(twice ? p.map(Math.fround) : p));
      }
      const index = prim.getIndices();
      if (index) for (let i = 0; i < index.getCount(); i++) indices.push(base + index.getScalar(i));
      else for (let i = 0; i < pos.getCount(); i++) indices.push(base + i);
    }
  });
  return { position: new Float32Array(positions), index: new Uint32Array(indices) };
}

// Each rock in each frame prepared once for every plant on it, as the
// renderer's worker keeps one (`foliage/worker.ts`).
const hosts = new Map<string, Promise<HostRock>>();
function hostOf(rockPath: string, g: GrownBakeSource): Promise<HostRock> {
  const key = JSON.stringify([rockPath, g.frame ?? null]);
  let h = hosts.get(key);
  if (!h) {
    h = readRockMesh(rockPath).then((rock) => prepareHost(rock, g.frame));
    hosts.set(key, h);
  }
  return h;
}

// The growth itself: what the renderer's worker hands back for the same ask.
// `rockPath` is the local file of `g.rock`.
export async function growForBake(g: GrownBakeSource, rockPath: string): Promise<GrowResult> {
  return grow(await hostOf(rockPath, g), g.request);
}

// The glow flora shader's emission (render3d/glowFlora.ts), per vertex, as
// the light that leaves the surface: `_glow` times the shader's multiplier
// `k * pulse + fres * uRim`, at `uGlow`, averaged where the shader varies it
// - the pulse over time (a sine about 1: its mean is 1), the gill lines over
// the angle round the cap (glowflora.ts `averagedGills`, as it takes them for
// a far patch), and what follows the view (the rim and a stem's inner
// glow, both fresnel terms) over the hemisphere the light leaves into,
// weighted by its cosine, since that is how a surface's radiance becomes the
// power it throws.
// The mean over the hemisphere, weighted by the cosine (mu): 2 * integral of
// f(mu) mu dmu.
function cosineMean(f: (mu: number) => number): number {
  const n = 4096;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const mu = (i + 0.5) / n;
    total += f(mu) * mu;
  }
  return (2 * total) / n;
}
const fresnel = (mu: number): number => (1 - mu) ** 2.5;
const RIM_MEAN = cosineMean(fresnel);
const STEM_MEAN = cosineMean((mu) => 0.55 + 0.9 * (1 - fresnel(mu)) ** 2);
export function glowEmission(part: Pick<GrownMeshPart, "attributes">): Float32Array {
  const glow = part.attributes["_glow"]!.array;
  const gill = part.attributes["_gill"]?.array;
  const extra = part.attributes["_extra"]?.array;
  const out = new Float32Array(glow.length);
  for (let i = 0; i < glow.length / 3; i++) {
    const z = gill ? gill[i * 3 + 2]! : 0;
    const count = extra ? extra[i * 2]! : 0;
    // The shader's branches, in its order.
    const k = count < 0 ? -count : z > 0.01 ? averagedGills(z) : z < -0.5 ? STEM_MEAN : 1;
    const m = k + RIM_MEAN * GLOW_RIM;
    for (let c = 0; c < 3; c++) out[i * 3 + c] = glow[i * 3 + c]! * m;
  }
  return out;
}

// A stored atlas the game draws (`RAW_ASSETS`, `foliageTextures.ts`), by its
// sheet's name, as PNG.
const atlases = new Map<string, Promise<Uint8Array>>();
function atlasPng(name: string): Promise<Uint8Array> {
  let p = atlases.get(name);
  if (!p) {
    const stem = name.replace(/\.[a-z0-9]+$/i, "");
    const asset = Object.values(RAW_ASSETS).find((a) => a.file.replace(/^.*\//, "").replace(/\.[a-z0-9]+$/i, "") === stem);
    if (!asset) throw new Error(`no stored atlas for ${name} in RAW_ASSETS`);
    const file = join(ROOT, "public", asset.file);
    p = sharp(readFileSync(file)).png().toBuffer().then((b) => new Uint8Array(b));
    atlases.set(name, p);
  }
  return p;
}

// A generator's image (rows bottom first, sRGB) as a PNG, top row first.
async function imagePng(img: GrownImage): Promise<Uint8Array> {
  const row = img.width * 4;
  const flipped = new Uint8Array(img.data.length);
  for (let y = 0; y < img.height; y++) flipped.set(img.data.subarray(y * row, (y + 1) * row), (img.height - 1 - y) * row);
  return new Uint8Array(await sharp(Buffer.from(flipped), { raw: { width: img.width, height: img.height, channels: 4 } }).png().toBuffer());
}

// What a growth's parts became: for the log and the cases.
export interface GrownGlbStats {
  parts: number;
  triangles: number;
  emitting: number;
  warning?: string;
}

// `g` is the piece's `grown`; `rockPath` the local file of `g.rock`.
// A growth that fails (the renderer draws nothing of it either) writes an
// empty scene and says why.
export async function writeGrownGlb(g: GrownBakeSource, rockPath: string, path: string): Promise<GrownGlbStats> {
  let result: GrowResult | null = null;
  let warning: string | undefined;
  try {
    result = await growForBake(g, rockPath);
    warning = result.warning;
  } catch (err) {
    warning = `did not grow: ${err instanceof Error ? err.message : String(err)}`;
  }
  const doc = new Document();
  // Made with the first accessor: a growth with no parts writes no buffer,
  // as an empty buffer is written without its required `byteLength` and
  // Blender's importer refuses the file (the light bake failed on a mushroom
  // that did not grow, 2026-11-30).
  let buffer: GltfBuffer | undefined;
  const strength = doc.createExtension(KHRMaterialsEmissiveStrength);
  const scene = doc.createScene(g.request.kind);
  // The growth's arrays are its own (never shared memory).
  const accessor = (array: Float32Array | Uint32Array, type: "VEC4" | "VEC3" | "VEC2" | "SCALAR") =>
    doc.createAccessor().setBuffer((buffer ??= doc.createBuffer())).setType(type).setArray(array as Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>);
  const textures = new Map<string, Texture>();
  const texture = async (key: string, png: () => Promise<Uint8Array>): Promise<Texture> => {
    let t = textures.get(key);
    if (!t) {
      t = doc.createTexture(key).setMimeType("image/png").setImage(await png());
      textures.set(key, t);
    }
    return t;
  };
  const stats: GrownGlbStats = { parts: 0, triangles: 0, emitting: 0, ...(warning ? { warning } : {}) };
  for (const part of result?.parts ?? []) {
    const look = part.look;
    if (look.look === "ivyShadow") continue;
    const prim = doc.createPrimitive()
      .setAttribute("POSITION", accessor(part.position, "VEC3"))
      .setAttribute("NORMAL", accessor(part.normal, "VEC3"))
      .setAttribute("COLOR_0", accessor(part.color, part.colorSize === 4 ? "VEC4" : "VEC3"))
      .setIndices(accessor(part.index, "SCALAR"));
    if (look.look !== "glow" && part.uv.length) {
      const uv = Float32Array.from(part.uv);
      for (let i = 1; i < uv.length; i += 2) uv[i] = 1 - uv[i]!;
      prim.setAttribute("TEXCOORD_0", accessor(uv, "VEC2"));
    }
    const mat = doc.createMaterial(`${part.name}`).setMetallicFactor(0);
    if (look.look === "foliage" || look.look === "ivy") {
      const sheet = look.look === "foliage" ? ATLAS_NAME : look.clumps ? IVY_CLUMP_ATLAS : IVY_ATLAS;
      mat.setBaseColorTexture(await texture(sheet, () => atlasPng(sheet)))
        .setAlphaMode("MASK")
        .setAlphaCutoff(ATLAS_CUTOFF)
        .setDoubleSided(true)
        .setRoughnessFactor(0.9);
      mat.getBaseColorTextureInfo()!.setWrapS(TextureInfo.WrapMode.CLAMP_TO_EDGE).setWrapT(TextureInfo.WrapMode.CLAMP_TO_EDGE);
    } else if (look.look === "biolume") {
      const key = `${part.name}-${stats.parts}`;
      mat.setEmissiveTexture(await texture(`${key}.emission`, () => imagePng(look.emission)))
        .setEmissiveFactor([1, 1, 1])
        .setDoubleSided(true)
        .setRoughnessFactor(0.8);
      // biolume.py's ramp is sampled with EXTEND.
      mat.getEmissiveTextureInfo()!.setWrapS(TextureInfo.WrapMode.CLAMP_TO_EDGE).setWrapT(TextureInfo.WrapMode.CLAMP_TO_EDGE);
      if (look.glowStrength !== 1) mat.setExtension("KHR_materials_emissive_strength", strength.createEmissiveStrength().setEmissiveStrength(look.glowStrength));
      if (look.paint) mat.setBaseColorTexture(await texture(`${key}.paint`, () => imagePng(look.paint!)));
      if (look.glowStrength > 0) stats.emitting++;
    } else if (look.look === "glow") {
      prim.setAttribute("_GLOW", accessor(glowEmission(part), "VEC3"));
      mat.setEmissiveFactor([1, 1, 1])
        .setRoughnessFactor(0.42)
        .setExtras({ emissionByAttribute: "_GLOW" });
      if (glowLook.emissionStrength !== 1) mat.setExtension("KHR_materials_emissive_strength", strength.createEmissiveStrength().setEmissiveStrength(glowLook.emissionStrength));
      stats.emitting++;
    }
    prim.setMaterial(mat);
    scene.addChild(doc.createNode(part.name).setMesh(doc.createMesh(part.name).addPrimitive(prim)));
    stats.parts++;
    stats.triangles += part.index.length / 3;
  }
  await new NodeIO().registerExtensions([KHRMaterialsEmissiveStrength]).write(path, doc);
  return stats;
}
