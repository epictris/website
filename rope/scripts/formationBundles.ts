// Formation bundles in the asset release (src/formation/bundle.ts,
// docs/formations.md "Publishing"): packed and uploaded by
// `bun run assets:publish-formations` (part of `just publish`), fetched and
// unpacked into the loose store by `bun run assets:fetch`.
//
// A bundle is rebuilt only when what it holds changes: its pin records the
// hashes (store folders) in it, and a bundle whose hashes are the pin's and
// whose release asset is there is left alone.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PX } from "../src/engine/units";
import { bundleReleaseName, levelFormations, levelStoreFolders, packBundle, unpackBundle, type FormationBundles } from "../src/formation/bundle";
import { meshFiles } from "../src/formation/solid";
import { FORMATION_HASH, LIGHT_FILE, META_FILE, meshFileName, MESHES } from "../src/formation/store";
import { scaleLevelData } from "../src/level/levelFormat";
import { LEVELS } from "../src/level/registry";
import { ASSET_REPO, ASSET_TAG, sha256 } from "./assetStore";

const ROOT = join(import.meta.dirname, "..");
const STORE = join(ROOT, "public", "generated");
export const FORMATION_MANIFEST = join(ROOT, "src", "render3d", "formationAssets.json");
const TAG = "[formations]";

export function pinnedBundles(): FormationBundles {
  return existsSync(FORMATION_MANIFEST) ? (JSON.parse(readFileSync(FORMATION_MANIFEST, "utf8")) as FormationBundles) : {};
}

// What each registered level keeps in the store, by level and bundle (a
// region's number, or the light bake's `LIGHT_BUNDLE`): the store folders
// (hashes) its look draws from, each with the file that says it is all there
// (`levelStoreFolders`), and the imported meshes its rocks' guides use (kept
// in the region's bundle too, as `meshes/<name>.json`, so a solid guide can be
// generated again).
export interface BundleContents {
  hashes: Map<string, string>;
  meshes: Set<string>;
}
export function levelBundles(): Map<string, Map<string, BundleContents>> {
  const out = new Map<string, Map<string, BundleContents>>();
  for (const [id, spec] of Object.entries(LEVELS)) {
    const data = scaleLevelData(spec.data, PX);
    const bundles = new Map<string, BundleContents>();
    const of = (key: string): BundleContents => {
      const b = bundles.get(key) ?? { hashes: new Map<string, string>(), meshes: new Set<string>() };
      bundles.set(key, b);
      return b;
    };
    for (const folder of levelStoreFolders(data)) of(folder.bundle).hashes.set(folder.hash, folder.marker);
    for (const { formation, region } of levelFormations(data)) {
      if (formation.guide.kind === "solid") for (const m of meshFiles(formation.guide.tree)) of(String(region)).meshes.add(m);
    }
    if (bundles.size) out.set(id, bundles);
  }
  return out;
}

// Regions first in number order, then the light bake.
function bundleOrder(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isNaN(na) !== Number.isNaN(nb)) return Number.isNaN(na) ? 1 : -1;
  return Number.isNaN(na) ? a.localeCompare(b) : na - nb;
}

function releaseAssets(): Set<string> {
  const r = spawnSync("gh", ["release", "view", ASSET_TAG, "--repo", ASSET_REPO, "--json", "assets", "--jq", ".assets[].name"], { encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`${TAG} cannot list the "${ASSET_TAG}" release on ${ASSET_REPO}:\n${r.stderr}`);
    process.exit(1);
  }
  return new Set(r.stdout.split("\n").filter(Boolean));
}

// Pack and upload every bundle that is not current; write the pins. Returns
// whether every bundle is in the store.
export function publishFormations(): boolean {
  const pinned = pinnedBundles();
  const regions = levelBundles();
  const next: FormationBundles = {};
  const failures: string[] = [];
  let uploaded = 0;
  let current = 0;
  const inRelease = regions.size ? releaseAssets() : new Set<string>();
  for (const [level, byRegion] of [...regions].sort()) {
    next[level] = {};
    for (const [region, { hashes, meshes }] of [...byRegion].sort((a, b) => bundleOrder(a[0], b[0]))) {
      const name = bundleReleaseName(level.toLowerCase(), region);
      const sorted = [...hashes.keys()].sort();
      const pin = pinned[level]?.[region];
      if (pin && JSON.stringify(pin.hashes) === JSON.stringify(sorted) && inRelease.has(name)) {
        next[level]![region] = pin;
        current++;
        continue;
      }
      const files: { name: string; bytes: Uint8Array }[] = [];
      const missing: string[] = [];
      for (const hash of sorted) {
        const dir = join(STORE, hash);
        if (!existsSync(join(dir, hashes.get(hash)!))) {
          missing.push(hash.slice(0, 12));
          continue;
        }
        for (const f of readdirSync(dir)) files.push({ name: `${hash}/${f}`, bytes: readFileSync(join(dir, f)) });
      }
      for (const m of meshes) {
        const path = join(STORE, MESHES, meshFileName(m));
        if (existsSync(path)) files.push({ name: `${MESHES}/${meshFileName(m)}`, bytes: readFileSync(path) });
        else missing.push(`mesh ${m.slice(0, 12)}`);
      }
      if (missing.length) {
        failures.push(`${level} bundle ${region}: not in the local store: ${missing.join(", ")} (build them in the editor, or \`bun run assets:fetch\`)`);
        if (pin) next[level]![region] = pin;
        continue;
      }
      const bundle = packBundle(files);
      const staging = mkdtempSync(join(tmpdir(), "formations-"));
      const staged = join(staging, name);
      writeFileSync(staged, bundle);
      const up = spawnSync("gh", ["release", "upload", ASSET_TAG, staged, "--repo", ASSET_REPO, "--clobber"], { stdio: "inherit" });
      rmSync(staging, { recursive: true, force: true });
      if (up.status !== 0) {
        failures.push(`${level} bundle ${region}: upload failed`);
        if (pin) next[level]![region] = pin;
        continue;
      }
      next[level]![region] = { sha256: sha256(bundle), bytes: bundle.length, hashes: sorted };
      uploaded++;
      console.log(`${TAG} uploaded ${name} (${(bundle.length / 1024 / 1024).toFixed(1)} MB, ${sorted.length} store folders)`);
    }
  }
  const text = JSON.stringify(next, null, 2) + "\n";
  const changed = text !== (existsSync(FORMATION_MANIFEST) ? readFileSync(FORMATION_MANIFEST, "utf8") : "");
  if (changed) writeFileSync(FORMATION_MANIFEST, text);
  console.log(
    `${TAG} ${uploaded} uploaded, ${current} already current, ${failures.length} failed` +
      (changed ? ` - commit ${relative(ROOT, FORMATION_MANIFEST)} with the levels` : ""),
  );
  for (const f of failures) console.error(`  FAIL  ${f}`);
  return failures.length === 0;
}

// The files whose presence says a store folder is all there: a formation's
// or decoration's meta, a light bake's result.
const MARKERS = [META_FILE, LIGHT_FILE];
function folderComplete(hash: string): boolean {
  return MARKERS.some((m) => existsSync(join(STORE, hash, m)));
}

// Fetch every pinned bundle whose files the loose store lacks, and unpack it.
export async function fetchFormations(): Promise<{ fetched: number; current: number; failures: string[] }> {
  const failures: string[] = [];
  let fetched = 0;
  let current = 0;
  for (const [level, regions] of Object.entries(pinnedBundles())) {
    for (const [region, pin] of Object.entries(regions)) {
      if (pin.hashes.every((h) => FORMATION_HASH.test(h) && folderComplete(h))) {
        current++;
        continue;
      }
      const name = bundleReleaseName(level.toLowerCase(), region);
      const url = `https://github.com/${ASSET_REPO}/releases/download/${ASSET_TAG}/${name}`;
      try {
        const res = await fetch(url, { redirect: "follow" });
        if (!res.ok) {
          failures.push(`${name}: ${res.status} ${res.statusText} <- ${url}`);
          continue;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (sha256(bytes) !== pin.sha256) {
          failures.push(`${name}: sha256 mismatch (the release asset was replaced, or the download truncated)`);
          continue;
        }
        // A folder's marker is written after the rest of it, so a fetch cut
        // short leaves no folder that looks complete (`folderComplete`).
        const files = unpackBundle(bytes);
        const marker = (f: { name: string }): boolean => MARKERS.includes(f.name.slice(f.name.lastIndexOf("/") + 1));
        for (const f of [...files.filter((f) => !marker(f)), ...files.filter(marker)]) {
          const dest = join(STORE, f.name);
          if (existsSync(dest)) continue; // content-addressed: what is there is the same
          mkdirSync(join(dest, ".."), { recursive: true });
          writeFileSync(dest, f.bytes);
        }
        fetched++;
        console.log(`[assets] fetched and unpacked ${name} (${(bytes.length / 1024 / 1024).toFixed(1)} MB)`);
      } catch (e) {
        failures.push(`${name}: ${String(e)} <- ${url}`);
      }
    }
  }
  return { fetched, current, failures };
}
