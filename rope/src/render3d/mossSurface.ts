// Shared fuzzy surface detail for moss mounds. One linear normal tile,
// triplanar at 30 cm; the swatch-mapped grass keeps its own normals.
import * as T from "three";
import { RAW_ASSETS, trackPending } from "./assets";
import { withDownload } from "./download";

const strength = { value: 1 };
const scale = { value: .30 }; // metres per repeat
let tile: T.Texture | undefined;
function normalTile(): T.Texture {
  if (tile) return tile;
  // Flat normal until the image arrives, including on a failed download.
  const fallback = document.createElement("canvas");
  fallback.width = fallback.height = 1;
  const context = fallback.getContext("2d")!;
  context.fillStyle = "rgb(128,128,255)";
  context.fillRect(0, 0, 1, 1);
  const tex: T.Texture = new T.Texture(fallback);
  tile = tex;
  tex.name = "moss surface normal";
  tex.flipY = true;
  tex.colorSpace = T.NoColorSpace;
  tex.wrapS = tex.wrapT = T.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  const asset = RAW_ASSETS["moss-normal"]!;
  void trackPending(withDownload(asset.file, asset.bytes, href => new T.TextureLoader().loadAsync(href))
    .then(loaded => {
      tex.image = loaded.image;
      tex.needsUpdate = true;
      loaded.dispose();
    })
    .catch((err: unknown) => console.warn("[render3d] moss normal failed to load:", err)), "moss normal");
  return tex;
}

export function wearMossSurface(mesh: T.Mesh, materials: T.Material[]): void {
  const moss = materials.filter((m): m is T.MeshStandardMaterial =>
    m instanceof T.MeshStandardMaterial && /\.moss(?:\.\d+)?$/.test(m.name));
  if (!moss.length) return;
  markMossSurface(mesh.geometry);
  for (const mat of moss) dressMossSurface(mat, normalTile(), strength, scale);
}

export function markMossSurface(g: T.BufferGeometry) {
  if (g.hasAttribute("mossSurface")) return;
  const uv = g.getAttribute("uv"), mask = new Float32Array(g.getAttribute("position").count).fill(1);
  const idx = g.index, count = idx ? idx.count : mask.length;
  // Grass blade triangles read a single color column in the atlas's swatch.
  // Leave their existing lighting intact; they are already actual geometry.
  for (let i = 0; uv && i < count; i += 3) {
    const a = idx ? idx.getX(i) : i, b = idx ? idx.getX(i + 1) : i + 1, c = idx ? idx.getX(i + 2) : i + 2;
    if (Math.max(uv.getX(a), uv.getX(b), uv.getX(c)) - Math.min(uv.getX(a), uv.getX(b), uv.getX(c)) < 1e-7)
      mask[a] = mask[b] = mask[c] = 0;
  }
  g.setAttribute("mossSurface", new T.BufferAttribute(mask, 1));
}

export function dressMossSurface(mat: T.MeshStandardMaterial, tile: T.Texture,
  strength: { value: number }, scale: { value: number }) {
  if (mat.userData.mossSurface) return;
  mat.userData.mossSurface = true;
  const prior = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = function (shader, renderer) {
    prior.call(this, shader, renderer);
    shader.uniforms.mossDetailMap = { value: tile };
    shader.uniforms.mossDetailStrength = strength;
    shader.uniforms.mossDetailScale = scale;
    shader.vertexShader = `attribute float mossSurface;
      varying vec3 mossDetailPosition; varying float mossDetailMask;\n` + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace("#include <project_vertex>", `
      mossDetailPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;
      mossDetailMask = mossSurface;
      #include <project_vertex>`);
    shader.fragmentShader = `uniform sampler2D mossDetailMap;
      uniform float mossDetailStrength; uniform float mossDetailScale;
      varying vec3 mossDetailPosition; varying float mossDetailMask;
      vec2 mossSlope(vec2 uv) {
        vec3 n = texture2D(mossDetailMap, uv).xyz * 2.0 - 1.0;
        return -n.xy / max(n.z, .25);
      }\n` + shader.fragmentShader;
    // This chunk comes AFTER the existing lip normal patch. Surface gradients
    // perturb that result; neither effect replaces the other.
    shader.fragmentShader = shader.fragmentShader.replace("#include <lights_physical_fragment>", `
      vec3 mossWorldN = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
      vec3 mossWeights = pow(abs(mossWorldN), vec3(4.0));
      mossWeights /= max(dot(mossWeights, vec3(1.0)), .0001);
      vec3 mossP = mossDetailPosition / mossDetailScale;
      vec2 mossXY = mossSlope(mossP.xy);
      vec2 mossXZ = mossSlope(mossP.xz);
      vec2 mossYZ = mossSlope(mossP.yz);
      vec3 mossGradient = vec3(mossXY, 0.0) * mossWeights.z
        + vec3(mossXZ.x, 0.0, mossXZ.y) * mossWeights.y
        + vec3(0.0, mossYZ) * mossWeights.x;
      mossGradient -= mossWorldN * dot(mossGradient, mossWorldN);
      float mossPixelSize = max(length(dFdx(mossP)), length(dFdy(mossP)));
      float mossDetailFade = 1.0 - smoothstep(.015, .07, mossPixelSize);
      normal = normalize(normal - mat3(viewMatrix) * mossGradient
        * mossDetailStrength * mossDetailMask * mossDetailFade);
      #include <lights_physical_fragment>`);
  };
  mat.customProgramCacheKey = () => key + "|moss-leaf-detail-v1";
  mat.needsUpdate = true;
}
