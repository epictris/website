// Formation bundles: what publish uploads and what fetch overwrites
// (scripts/formationBundles.ts, docs/formations.md "Publishing").
//
//   bun run scripts/test-formation-bundles.ts
//
// - PUBLISH: a bundle is current only when the store packs it to the pinned
//   bytes. Until 2026-12-02 the test was the pin's list of store folders, and
//   a rock baked (or its tiers re-derived) after its folder was published
//   kept its old release bundle for ever;
// - packing does not depend on the order the files are listed in;
// - FETCH: a newer bundle replaces the files an earlier fetch wrote and nobody
//   changed since; it never overwrites a file built here or edited since its
//   fetch, and a store with no fetch record is left as it is.
//
// Everything happens in a scratch store; nothing is uploaded or downloaded.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packBundle, unpackBundle, type FormationBundlePin } from "../src/formation/bundle";
import { META_FILE } from "../src/formation/store";
import { sha256 } from "./assetStore";
import { bundleIsCurrent, packRegion, unpackInto } from "./formationBundles";

let failed = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
  if (!ok) failed++;
}

const HASH = "a".repeat(64);
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const scratch = mkdtempSync(join(tmpdir(), "formation-bundles-"));
try {
  // A store folder as a bake leaves it.
  const store = join(scratch, "store");
  const folder = join(store, HASH);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, META_FILE), '{"tiers":[1,2]}');
  writeFileSync(join(folder, "tier-0.glb"), "tier zero");
  writeFileSync(join(folder, "tier-1.glb"), "tier one, face normals");
  const hashes = new Map([[HASH, META_FILE]]);
  const meshes = new Set<string>();

  // PUBLISH.
  const first = packRegion(store, hashes, meshes);
  const pin: FormationBundlePin = { sha256: sha256(first.bundle), bytes: first.bundle.length, hashes: [HASH] };
  check("an unchanged store is current", bundleIsCurrent(pin, sha256(packRegion(store, hashes, meshes).bundle), [HASH], true), "same bytes, uploaded");
  writeFileSync(join(folder, "tier-1.glb"), "tier one, carried normals");
  const rebaked = packRegion(store, hashes, meshes);
  check(
    "a folder re-baked under its hash is not current (the 2026-12-02 regression)",
    !bundleIsCurrent(pin, sha256(rebaked.bundle), [HASH], true),
    `pin ${pin.sha256.slice(0, 8)}, packed ${sha256(rebaked.bundle).slice(0, 8)}`,
  );
  check("a bundle the release lacks is not current", !bundleIsCurrent(pin, pin.sha256, [HASH], false), "not uploaded");
  check("no pin is not current", !bundleIsCurrent(undefined, pin.sha256, [HASH], true), "never published");
  check("another set of folders is not current", !bundleIsCurrent(pin, pin.sha256, [HASH, "b".repeat(64)], true), "a rock added");
  const a = { name: `${HASH}/x`, bytes: bytes("1") };
  const b = { name: `${HASH}/y`, bytes: bytes("2") };
  check("packing ignores the order files are listed in", sha256(packBundle([a, b])) === sha256(packBundle([b, a])), "a,b == b,a");
  check("a missing folder is named, not packed", packRegion(store, new Map([["c".repeat(64), META_FILE]]), meshes).missing.length === 1, "1 missing");

  // FETCH: a consumer that fetched the first bundle, then the pin moved on.
  const consumer = join(scratch, "consumer");
  const v1 = unpackBundle(first.bundle);
  const fetched1 = unpackInto(consumer, v1, undefined);
  check("a first fetch writes every file", Object.keys(fetched1.files).length === 3 && fetched1.kept.length === 0, `${Object.keys(fetched1.files).length} written`);
  const v2 = unpackBundle(rebaked.bundle);
  const fetched2 = unpackInto(consumer, v2, { sha256: pin.sha256, files: fetched1.files });
  const tier1 = readFileSync(join(consumer, HASH, "tier-1.glb"), "utf8");
  check("a newer bundle replaces what the last fetch wrote", tier1 === "tier one, carried normals" && fetched2.kept.length === 0, `tier-1 now "${tier1}"`);

  // ...but a file edited here since its fetch is kept.
  const edited = join(scratch, "edited");
  const fetchedE = unpackInto(edited, v1, undefined);
  writeFileSync(join(edited, HASH, "tier-1.glb"), "tier one, baked here");
  const keptE = unpackInto(edited, v2, { sha256: pin.sha256, files: fetchedE.files });
  check(
    "a file changed since its fetch is kept",
    readFileSync(join(edited, HASH, "tier-1.glb"), "utf8") === "tier one, baked here" && keptE.kept.includes(`${HASH}/tier-1.glb`),
    `kept ${keptE.kept.join(", ") || "nothing"}`,
  );

  // ...and a store built here (no record) is never fetched over.
  const author = join(scratch, "author");
  mkdirSync(join(author, HASH), { recursive: true });
  writeFileSync(join(author, HASH, "tier-1.glb"), "tier one, the author's newest");
  const keptA = unpackInto(author, v1, undefined);
  check(
    "a file built here is never overwritten",
    readFileSync(join(author, HASH, "tier-1.glb"), "utf8") === "tier one, the author's newest" && keptA.kept.length === 1,
    `kept ${keptA.kept.join(", ") || "nothing"}`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`[formation bundles] ${failed ? `${failed} FAILED` : "all passed"}`);
process.exit(failed ? 1 : 0);
