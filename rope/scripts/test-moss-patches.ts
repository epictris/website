import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { combineMossPatches, currentMossBuild } from "./mossPatchBuild";
import { splitMossPatches } from "../src/formation/mossPatches";
import { decorationHash, type DecorationRequest } from "../src/formation/decoration";
import type { PaintStamp } from "../src/level/levelFormat";
const stamp = (x: number, s = 1, r = .25): PaintStamp => ({ p: [x, 0, 0], n: [0, 0, 1], r, s });
const request: DecorationRequest = { version: 8, host: "a".repeat(64), kind: "moss", seed: 7,
  stamps: [stamp(0), stamp(5), stamp(10), stamp(0, -1), stamp(5.1)] };
const parts = splitMossPatches(request);
assert.equal(parts.length, 3);
assert.deepEqual(parts.map(p => p.stamps!.length), [2, 2, 1]);
assert.deepEqual(parts[0].stamps, [request.stamps![0], request.stamps![3]]);
const hashes = parts.map(decorationHash);
const changed = splitMossPatches({ ...request, stamps: [...request.stamps!, stamp(5.2)] }).map(decorationHash);
assert.equal(hashes[0], changed[0]); assert.notEqual(hashes[1], changed[1]); assert.equal(hashes[2], changed[2]);
const reordered = splitMossPatches({ ...request, stamps: [stamp(-5), ...request.stamps!] }).map(decorationHash);
assert.deepEqual(reordered.slice(1), hashes);
const erase = stamp(5, -1, 10);
assert.equal(splitMossPatches({ ...request, stamps: [...request.stamps!, erase] }).length, 3);
assert(splitMossPatches({ ...request, stamps: [...request.stamps!, erase] }).every(p => p.stamps!.at(-1) === erase));
assert.equal(splitMossPatches({ ...request, stamps: [stamp(0), stamp(1)] }).length, 1);
assert.equal(splitMossPatches({ ...request, settings: { kind: "TEXTURE" } }).length, 1);
assert.equal(splitMossPatches({ ...request, kind: "ivy" }).length, 1);
if (process.argv[2]) {
  const real = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const regions = splitMossPatches(real);
  assert.equal(regions.length, 3, "moss-sflb must build as three independent regions");
  assert.equal(regions.reduce((n, p) => n + p.stamps!.length, 0), 184);
  console.log("moss-sflb regions:", regions.map(p => p.stamps!.length));
  if (process.argv[3]) {
    const meta = JSON.parse(readFileSync(process.argv[3], "utf8"));
    assert.equal(meta.patches?.length, 3, "saved build must retain three independently reusable patch references");
    assert.equal(meta.nodes.length, 3, "saved aggregate must draw all three patch meshes");
  }
}
console.log("PASS: separate patches, stable cache keys, ordered erasers, conservative overlap");
const scratch = mkdtempSync(join(tmpdir(), "moss-merge-check-"));
try {
  const io = new NodeIO();
  const files: string[] = [];
  for (let i = 0; i < 2; ++i) {
    const doc = new Document(), buffer = doc.createBuffer();
    const positions = doc.createAccessor().setType("VEC3").setBuffer(buffer)
      .setArray(new Float32Array([0,0,0, 1,0,0, 0,1,0]));
    const indices = doc.createAccessor().setType("SCALAR").setBuffer(buffer).setArray(new Uint16Array([0,1,2]));
    const mat = doc.createMaterial("moss").setAlphaMode("MASK").setAlphaCutoff(.5).setBaseColorFactor([.1 + .1*i,.4,.1,1]);
    const prim = doc.createPrimitive().setAttribute("POSITION", positions).setIndices(indices).setMaterial(mat);
    const node = doc.createNode("formation.moss").setMesh(doc.createMesh().addPrimitive(prim)).setTranslation([i*5,0,0]);
    doc.getRoot().setDefaultScene(doc.createScene().addChild(node));
    const file = join(scratch, `${i}.glb`); await io.write(file, doc); files.push(file);
  }
  const out = join(scratch, "decoration.glb");
  await combineMossPatches(files, out);
  const merged = (await io.read(out)).getRoot();
  assert.equal(merged.listScenes().length, 1);
  const nodes = merged.getDefaultScene()!.listChildren();
  assert.equal(nodes.length, 2);
  assert.deepEqual(nodes.map(n => n.getTranslation()), [[0,0,0],[5,0,0]]);
  assert.equal(new Set(nodes.map(n => n.getName())).size, 2);
  assert.equal(merged.listMeshes().length, 2);
  for (const mesh of merged.listMeshes()) {
    const p = mesh.listPrimitives()[0];
    assert.deepEqual([...p.getAttribute("POSITION")!.getArray()!], [0,0,0,1,0,0,0,1,0]);
    assert.equal(p.getIndices()!.getCount(), 3); assert.equal(p.getMaterial()!.getAlphaMode(), "MASK");
  }
  writeFileSync(join(scratch, "meta.json"), JSON.stringify({ mossSource: "current" }));
  assert(currentMossBuild(scratch, "current")); assert(!currentMossBuild(scratch, "stale"));
  writeFileSync(join(scratch, "meta.json"), "broken"); assert(!currentMossBuild(scratch, "current"));
  console.log("PASS: merged scenes retain every patch, transform, triangle and alpha material; stale/corrupt caches miss");
} finally { rmSync(scratch, { recursive: true, force: true }); }
