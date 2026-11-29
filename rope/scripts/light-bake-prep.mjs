// The light bake's files made readable by Blender's glTF importer
// (scripts/light-bake.ts, docs/lighting-and-surfaces.md "Baked emission").
//
//   node scripts/light-bake-prep.mjs <jobs.json>
//
// `jobs.json` is `[{from, to}]`: each `from` a GLB as the game loads it, each
// `to` where the plain GLB goes. The game's files are packed for the wire -
// meshopt-compressed, quantised, their maps WebP or AVIF - and the importer
// reads none of the first two and no AVIF; this writes each back as floats
// and PNG, the geometry and its vertex order untouched (nothing here welds,
// joins or reorders: the paint UV a lightmap is laid in is read as it is).
//
// Node, not Bun, for formation-tiers.mjs's reason (sharp's AVIF under Bun).

import { readFileSync } from "node:fs";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dequantize } from "@gltf-transform/functions";
import { MeshoptDecoder } from "meshoptimizer";
import sharp from "sharp";

const [jobsFile] = process.argv.slice(2);
if (!jobsFile) {
  console.error("usage: node scripts/light-bake-prep.mjs <jobs.json>");
  process.exit(2);
}
const jobs = JSON.parse(readFileSync(jobsFile, "utf8"));

await MeshoptDecoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder });

for (const { from, to } of jobs) {
  const doc = await io.read(from);
  await doc.transform(dequantize());
  for (const texture of doc.getRoot().listTextures()) {
    const type = texture.getMimeType();
    if (type === "image/png" || type === "image/jpeg") continue;
    const image = texture.getImage();
    if (!image) continue;
    texture.setImage(new Uint8Array(await sharp(Buffer.from(image)).png().toBuffer())).setMimeType("image/png");
    if (texture.getURI()) texture.setURI(texture.getURI().replace(/\.\w+$/, ".png"));
  }
  // Every extension the packing used goes: the data is plain now.
  for (const ext of doc.getRoot().listExtensionsUsed()) {
    const name = ext.extensionName;
    if (name === "EXT_meshopt_compression" || name === "KHR_mesh_quantization" || name === "EXT_texture_webp" || name === "EXT_texture_avif") ext.dispose();
  }
  await io.write(to, doc);
}
console.log(`LIGHT_PREP ${jobs.length}`);
