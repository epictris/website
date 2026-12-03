// Share the game's rope surface with Blender-authored props.
// bun run scripts/export-rope-material.ts <output-directory>
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { Color } from "three";
import { forEachRopeSection, ROPE_COLOR, ROPE_LAY, ROPE_STRAND_RADIUS } from "../src/render/ropeLay";
import { ropeFibreMaps, ROPE_FIBRE_TILE } from "../src/render3d/ropeFibres";

const directory = process.argv[2];
if (!directory) throw new Error("usage: bun run scripts/export-rope-material.ts <output-directory>");
const out = resolve(directory);
mkdirSync(out, { recursive: true });
const tint = new Color(ROPE_COLOR), pixel = new Color();
for (const [name, map] of Object.entries(ropeFibreMaps())) {
  const { data, width, height } = map.image;
  const rgba = new Uint8Array(data);
  if (name === "color") {
    // The runtime multiplies sRGB map and tint after decoding to linear.
    for (let i = 0; i < rgba.length; i += 4) {
      pixel.setRGB(rgba[i]! / 255, rgba[i + 1]! / 255, rgba[i + 2]! / 255)
        .convertSRGBToLinear().multiply(tint).convertLinearToSRGB();
      rgba[i] = Math.round(pixel.r * 255);
      rgba[i + 1] = Math.round(pixel.g * 255);
      rgba[i + 2] = Math.round(pixel.b * 255);
    }
  }
  // DataTexture rows start at v=0; PNG starts at the top. Keep Blender's
  // bottom-origin UVs and tangent normal convention identical to the game.
  await sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } })
    .flip().png().toFile(join(out, `${name}.png`));
}
let offset = 0;
forEachRopeSection(0, 0, (across, depth) => { offset = Math.hypot(across, depth); });
writeFileSync(join(out, "material.json"), JSON.stringify({
  color: ROPE_COLOR,
  roughness: .88, // vineTube.ts MeshStandardMaterial
  radiusM: offset + ROPE_STRAND_RADIUS,
  strandOffsetRatio: offset / ROPE_STRAND_RADIUS,
  layRadiusRatio: ROPE_LAY / (offset + ROPE_STRAND_RADIUS),
  fibreTileRadiusRatio: ROPE_FIBRE_TILE / ROPE_STRAND_RADIUS,
}, null, 2) + "\n");
console.log(`Exported game rope material to ${out}`);
