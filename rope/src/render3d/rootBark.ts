// Painted woody root bark, shared by the whole level: each variant's painted
// set from the store, over the procedural bark (rootBarkPaint.ts) it falls
// back to.
import * as THREE from "three";
import { DEFAULT_ROOT_COLOR } from "../level/levelFormat";
import { loadMaps, rootSurfaceFor, TEXTURE_ASSETS, trackPending } from "./assets";
import { rootBarkVariant, type RootBarkVariant } from "../level/rootAppearance";
import { BARK_HEIGHT, BARK_WIDTH, barkPaintStandIn, paintRootBark } from "./rootBarkPaint";
import { onPage, paintOffThread } from "./paintOffThread";

interface BarkMaps {
  map: THREE.DataTexture;
  normalMap: THREE.DataTexture;
  roughnessMap: THREE.DataTexture;
}
let maps: BarkMaps | undefined;
const materials = new Map<string, THREE.MeshStandardMaterial>();
const paintedMaps = new Map<RootBarkVariant, Promise<PaintedMaps | undefined>>();

export function rootBarkMaterial(color: string, bark?: RootBarkVariant): THREE.MeshStandardMaterial {
  const variant = rootBarkVariant(bark), key = `${variant}:${color}`;
  const cached = materials.get(key);
  if (cached) return cached;
  maps ??= buildMaps();
  // The maps already contain the default bark palette. Apply only the change
  // from that colour, rather than multiplying brown over brown into black.
  const reference = new THREE.Color(DEFAULT_ROOT_COLOR);
  const tint = new THREE.Color(color);
  tint.setRGB(tint.r / reference.r, tint.g / reference.g, tint.b / reference.b);
  const material = new THREE.MeshStandardMaterial({
    name: `painted-root-bark-${variant}`, color: tint, vertexColors: true,
    ...maps, normalScale: new THREE.Vector2(0.72, 0.72), roughness: 1, metalness: 0,
  });
  // Thin growing ends have finer, smoother skin than established woody roots.
  // This is surface shading only: all shadow passes use the same actual mesh.
  material.customProgramCacheKey = () => `painted-root-bark-v7-scene`;
  material.onBeforeCompile = shader => {
    // Bark reflects scene lighting; it must not glow inside rock shadows.
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float rootAge;\nattribute float rootJoin;\nvarying float vRootAge;\nvarying float vRootJoin;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvRootAge = rootAge;\nvRootJoin = rootJoin;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vRootAge;\nvarying float vRootJoin;")
      .replace("#include <map_fragment>", `
        #include <map_fragment>
        // Low-contrast young skin; mature bark keeps the painted fissures.
        vec3 youngBark = vec3(0.28, 0.164, 0.084) * diffuse;
        diffuseColor.rgb = mix(youngBark, diffuseColor.rgb, mix(0.38, 1.0, vRootAge));
        // The crotch of a fork is in the other branch's shade for every light.
        diffuseColor.rgb *= 1.0 - 0.4 * vRootJoin;
      `)
      .replace("#include <normal_fragment_maps>", THREE.ShaderChunk.normal_fragment_maps
        .replace("mapN.xy *= normalScale;", "mapN.xy *= normalScale * mix(0.22, 1.0, vRootAge) * mix(1.0, 0.45, vRootJoin);"))
      .replace("#include <roughnessmap_fragment>", `
        #include <roughnessmap_fragment>
        roughnessFactor = mix(0.82, roughnessFactor, vRootAge);
      `);
  };
  materials.set(key, material);
  if (typeof document !== "undefined") {
    let pending = paintedMaps.get(variant);
    if (!pending) { pending = loadPaintedMaps(variant); paintedMaps.set(variant, pending); }
    void trackPending(pending.then(painted => {
      if (!painted) return;
      material.map = painted.map;
      material.normalMap = painted.normalMap;
      // The woody relief is physical (baked at the tile's aspect on a root),
      // so it is used at its own strength; the paintings' derived relief
      // is a reading of their brushwork and is held back.
      material.normalScale.setScalar(variant === "original" ? 0.85 : variant === "woody" ? 1 : 0.45);
      if (painted.aoMap) {
        material.aoMap = painted.aoMap;
        material.aoMapIntensity = 1;
      }
      // Quiet matte paint: the detailed fallback's roughness grain would add
      // unrelated fine marks back over the broad, irregular painted plates.
      // (A roughness map baked from the woody relief, crests smoother than
      // valleys, was tried 2026-10-18: it changed a tenth of a percent of
      // the frame under the cave's light, and with a sheen to show it, the
      // veins read as glossy.)
      if (variant !== "original") {
        material.roughnessMap = null;
        material.roughness = variant === "woody" ? 0.88 : 0.91;
      }
      // The three light gouache paintings are brought into the game's earthy
      // range; the woody bark is painted at the value it is meant to show.
      if (variant !== "woody") material.color.multiplyScalar(0.58);
      material.needsUpdate = true;
    }), "painted root bark");
  }
  return material;
}

interface PaintedMaps { map: THREE.Texture; normalMap: THREE.Texture; aoMap?: THREE.Texture }
async function loadPaintedMaps(variant: RootBarkVariant): Promise<PaintedMaps | undefined> {
  const surface = rootSurfaceFor(variant);
  const loaded = await loadMaps(surface, TEXTURE_ASSETS[surface]!);
  if (!loaded.base) return undefined;
  // A set that ships its relief (the woody bark: its normal and occlusion
  // maps are baked from the same field the mesh is displaced by) is used as
  // it is; a painting alone has its relief read off its luminance below.
  if (loaded.normal) return { map: loaded.base, normalMap: loaded.normal, aoMap: loaded.ao ?? undefined };
  const size = 1024;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d")!;
  context.drawImage(loaded.base.image as CanvasImageSource, 0, 0, size, size);
  const pixels = context.getImageData(0, 0, size, size).data;
  const height = (x: number, y: number): number => {
    const at = (((y + size) % size) * size + (x + size) % size) * 4;
    return (pixels[at]! * 0.3 + pixels[at + 1]! * 0.6 + pixels[at + 2]! * 0.1) / 255;
  };
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    // Two scales: broad raised plates and the smaller dry-brush ridges.
    const dx = (height(x + 3, y) - height(x - 3, y)) * 3.5 + (height(x + 1, y) - height(x - 1, y)) * 1.5;
    const dy = (height(x, y + 3) - height(x, y - 3)) * 3.5 + (height(x, y + 1) - height(x, y - 1)) * 1.5;
    const length = Math.hypot(dx, dy, 1), at = (y * size + x) * 4;
    data[at] = Math.round(127.5 * (1 - dx / length));
    data[at + 1] = Math.round(127.5 * (1 + dy / length));
    data[at + 2] = Math.round(127.5 * (1 + 1 / length));
    data[at + 3] = 255;
  }
  const normalMap = new THREE.DataTexture(data, size, size);
  normalMap.flipY = true;
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.generateMipmaps = true;
  normalMap.minFilter = THREE.LinearMipmapLinearFilter;
  normalMap.magFilter = THREE.LinearFilter;
  normalMap.anisotropy = 4;
  normalMap.needsUpdate = true;
  return { map: loaded.base, normalMap };
}

// The procedural bark (rootBarkPaint.ts), once for the page: on a page painted
// in a worker, standing in flat until it lands (paintOffThread.ts); in a bun
// script painted where it is.
function buildMaps(): BarkMaps {
  const page = onPage();
  const { albedo, normals, roughness } = page ? barkPaintStandIn() : paintRootBark();
  const texture = (data: Uint8Array, color = false): THREE.DataTexture => {
    const t = new THREE.DataTexture(data, BARK_WIDTH, BARK_HEIGHT, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 4;
    if (color) t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const maps = { map: texture(albedo, true), normalMap: texture(normals), roughnessMap: texture(roughness) };
  if (page) {
    paintOffThread(
      [{ data: albedo, texture: maps.map }, { data: normals, texture: maps.normalMap }, { data: roughness, texture: maps.roughnessMap }],
      () => new Worker(new URL("./rootBarkWorker.ts", import.meta.url), { type: "module" }),
      () => {
        const painted = paintRootBark();
        return [painted.albedo, painted.normals, painted.roughness];
      },
      "root bark paint",
    );
  }
  return maps;
}
