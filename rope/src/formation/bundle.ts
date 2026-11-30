// Formation bundles: how a level's built formations are kept in the asset
// release (docs/formations.md, "Publishing").
//
// A level's formations are split into REGIONS by where their bodies stand
// (bands REGION_WIDTH wide along x), and each region's files go into one
// bundle: every file of every hash it holds (meta.json, geometry.glb,
// rock.blend, the tiers), each under its store name `<hash>/<file>`, so a
// bundle unpacks straight back into `public/generated/` and editing carries
// on. A rock's stored decorations (a moss's glb, a texture moss's layer, a
// material layer's mask and maps) go in its region's bundle with it, and the
// level's light bake in a bundle of its own (`LIGHT_BUNDLE`), since it
// changes whenever anything in the level does. A bundle is re-published when
// one of its folders changes; the rest stay as they are.
//
// The release is where bundles are KEPT; the game never downloads one. Each is
// unpacked into the loose store (`assets:fetch`), and the build keeps of each
// folder only the files the game loads (`levelStoreFolders`' `drawn`).
//
// The container: "RFB1", a little-endian u32 length, that many bytes of JSON
// `{files: [{name, offset, length}]}` (offsets from the end of the JSON),
// then the files in name order. Deterministic, so the same files make the
// same bytes and the same pin.

import type { FormationData, LevelData } from "../level/levelFormat";
import { formationDataOf, lookNodes, type DecorationNode } from "../level/nodes";
import { decorationStoredFiles } from "./decoration";
import { chosenTierOf } from "./tiers";
import { geometryFile, LIGHT_FILE, META_FILE, tierFile } from "./store";

export const REGION_WIDTH = 30;
export const BUNDLE_MAGIC = "RFB1";

// The bundle a level's light bake is kept in, beside its regions' (a
// region's key is its number).
export const LIGHT_BUNDLE = "light";

// The release asset a bundle is kept as: a region's by its number, the light
// bake's by `LIGHT_BUNDLE`.
export function bundleReleaseName(level: string, bundle: string): string {
  return `formations-${level}-${bundle === LIGHT_BUNDLE ? LIGHT_BUNDLE : `r${bundle}`}.bin`;
}

// What the manifest (`src/render3d/formationAssets.json`) pins, per level, per
// bundle (a region's number, or `LIGHT_BUNDLE`): the bundle's bytes and the
// store folders (hashes) in it.
export interface FormationBundlePin {
  sha256: string;
  bytes: number;
  hashes: string[];
}
export type FormationBundles = Record<string, Record<string, FormationBundlePin>>;

export interface BundleFile {
  name: string;
  bytes: Uint8Array;
}

export function packBundle(files: readonly BundleFile[]): Uint8Array {
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let offset = 0;
  const index = sorted.map((f) => {
    const entry = { name: f.name, offset, length: f.bytes.length };
    offset += f.bytes.length;
    return entry;
  });
  const json = new TextEncoder().encode(JSON.stringify({ files: index }));
  const out = new Uint8Array(8 + json.length + offset);
  out.set(new TextEncoder().encode(BUNDLE_MAGIC), 0);
  new DataView(out.buffer).setUint32(4, json.length, true);
  out.set(json, 8);
  let at = 8 + json.length;
  for (const f of sorted) {
    out.set(f.bytes, at);
    at += f.bytes.length;
  }
  return out;
}

export function unpackBundle(bytes: Uint8Array): BundleFile[] {
  if (new TextDecoder().decode(bytes.subarray(0, 4)) !== BUNDLE_MAGIC) throw new Error("not a formation bundle");
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  const index = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length))) as { files: { name: string; offset: number; length: number }[] };
  const base = 8 + length;
  return index.files.map((f) => ({ name: f.name, bytes: bytes.subarray(base + f.offset, base + f.offset + f.length) }));
}

// The region a rock stands in.
export function regionOf(x: number): number {
  return Math.floor(x / REGION_WIDTH);
}

// A store folder a level's look reads: the bundle it is kept in, the file
// whose presence says the folder is all there (`META_FILE`, or a light bake's
// `LIGHT_FILE`), and the store paths the game draws from it, or "all" for a
// folder drawn whole (the light bake: its result, field and lightmaps).
export interface StoreFolder {
  hash: string;
  bundle: string;
  marker: string;
  drawn: string[] | "all";
}

// Every store folder a level draws from: each built formation's (in its
// region's bundle), each of its decorations' stored files' (in their rock's
// region's bundle), and the level's light bake (`LIGHT_BUNDLE`). A folder two
// things draw from is listed once, with both's files.
export function levelStoreFolders(data: LevelData): StoreFolder[] {
  const out = new Map<string, StoreFolder>();
  const add = (hash: string, bundle: string, marker: string, drawn: string[] | "all"): void => {
    const had = out.get(hash);
    if (!had) out.set(hash, { hash, bundle, marker, drawn: drawn === "all" ? "all" : [...drawn] });
    else if (had.drawn !== "all") had.drawn = drawn === "all" ? "all" : [...new Set([...had.drawn, ...drawn])];
  };
  const regions = new Map<string, number>();
  const looks = lookNodes(data.tree ?? []);
  for (const { formation, region } of levelFormations(data)) {
    regions.set(formation.id, region);
    add(formation.built!.hash, String(region), META_FILE, [formationServedFile(formation)!.path]);
  }
  for (const p of looks) {
    if (p.node.type !== "Decoration3D") continue;
    const region = p.formation !== null ? regions.get(p.formation) : undefined;
    if (region === undefined) continue; // on a rock not built: nothing drawn
    for (const f of decorationStoredFiles(p.node as DecorationNode)) add(f.hash, String(region), META_FILE, [f.file]);
  }
  if (data.bakedLight) add(data.bakedLight.hash, LIGHT_BUNDLE, LIGHT_FILE, "all");
  return [...out.values()];
}

// Every built formation of a level (metres), with the region it stands in by
// its own world position. Read from the level's tree, which is where the look
// lives (the sim's bodies carry none of it, `compileLevel`).
export function levelFormations(data: LevelData): { formation: FormationData; region: number }[] {
  return lookNodes(data.tree ?? []).flatMap((p) =>
    p.node.type === "Formation3D" && p.node.built ? [{ formation: formationDataOf(p.node), region: regionOf(p.world.t[0]) }] : [],
  );
}

// The one file of a built formation the game loads, as a store path: the tier
// it draws, or the iteration mesh when it is not baked.
export function formationServedFile(f: FormationData): { path: string; bytes: number } | null {
  if (!f.built) return null;
  const tier = chosenTierOf(f);
  return tier === null
    ? { path: geometryFile(f.built.hash), bytes: 0 }
    : { path: tierFile(f.built.hash, tier), bytes: f.built.tiers[tier]!.bytes };
}
