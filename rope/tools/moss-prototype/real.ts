import * as T from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { wearMossMound } from "../../src/render3d/mossMound";
import { mossLeafNormals, markMossSurface, dressMossSurface } from "./surfaceDetail";

const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); renderer.setSize(innerWidth, innerHeight);
renderer.setScissorTest(true); renderer.shadowMap.enabled = true; renderer.shadowMap.type = T.PCFShadowMap;
renderer.toneMapping = T.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);
const loader = new GLTFLoader();
const blend = new URLSearchParams(location.search).has("blend");
const edgeStudy = new URLSearchParams(location.search).has("edge");
const folds = new URLSearchParams(location.search).has("folds");
const contour = new URLSearchParams(location.search).has("contour");
const diagnostic = new URLSearchParams(location.search).get("diag");
const repair = new URLSearchParams(location.search).has("repair");
const reference = edgeStudy || new URLSearchParams(location.search).has("reference");
const referenceNumber = edgeStudy || new URLSearchParams(location.search).get("reference") === "2" ? 2 : 1;
const detail = reference || new URLSearchParams(location.search).has("detail");
const detailStrength = { value: reference ? (referenceNumber === 2 ? 1 : .65) : 1.2 };
const detailScale = { value: reference ? (referenceNumber === 2 ? .30 : .65) : .32 };
const detailMap = reference ? await new T.TextureLoader().loadAsync(referenceNumber === 2 ? "/moss-normal-clean.png" : "/reference-normal.png") : detail ? mossLeafNormals() : null;
if (reference && detailMap) {
  detailMap.colorSpace = T.NoColorSpace;
  detailMap.wrapS = detailMap.wrapT = T.RepeatWrapping;
  detailMap.minFilter = T.LinearMipmapLinearFilter;
  detailMap.magFilter = T.LinearFilter;
  detailMap.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  detailMap.needsUpdate = true;
}
const loaded = await Promise.all((folds ? ["/fold-before.glb", "/fold-after.glb"] : contour ? ["/contour-before.glb", "/contour-after.glb"] : repair ? ["/jagged-before.glb", "/jagged-after.glb"] : edgeStudy ? ["/edge-before.glb", "/edge-after.glb"] : detail ? ["/blended.glb", "/blended.glb"] : blend ? ["/after.glb", "/blended.glb"] : ["/before.glb", "/after.glb"]).map(path => loader.loadAsync(path)));
if (blend) {
  document.querySelector("h1")!.textContent = "Paint islands, with softer edges.";
  document.querySelector(".label")!.innerHTML = "Current edges<small>18 tufts/m² · original stepped paint</small>";
  document.querySelector(".label.after")!.innerHTML = "Blended edges<small>Same geometry and tufts · paint fades into the layer beneath</small>";
}
if (detail) {
  document.querySelector("h1")!.textContent = reference ? "Moss surface: your normal map." : "Moss surface: soft leaf detail.";
  document.querySelector(".label")!.innerHTML = "Blended paint<small>Current surface · same moss and tufts</small>";
  document.querySelector(".label.after")!.innerHTML = reference ? "Reference normals<small>Your supplied texture · original painted colors</small>" : "Leaf-cluster normals<small>Shallow relief · original painted colors</small>";
}
if (edgeStudy) {
  document.querySelector("h1")!.textContent = "Larger dabs, tucked into the edge.";
  document.querySelector(".label")!.innerHTML = "Original edge<small>Original perimeter dab size and placement</small>";
  document.querySelector(".label.after")!.innerHTML = "Tucked edge<small>1.5× dab size · about ¼ of their width protrudes</small>";
}
if (repair || contour || folds) {
  document.querySelector("h1")!.textContent = "Moss edge cutout.";
  document.querySelector(".label")!.innerHTML = "Before<small>Larger, tucked perimeter dabs</small>";
  document.querySelector(".label.after")!.innerHTML = "After<small>Same dab shapes and normal map</small>";
}
if (folds) {
  document.querySelector("h1")!.textContent = "Moss surface repair.";
  document.querySelector(".label")!.innerHTML = "Before<small>Folded surface</small>";
  document.querySelector(".label.after")!.innerHTML = "After<small>Repaired surface</small>";
}
const bounds = new T.Box3(), mossBounds = new T.Box3();
const mossMaterials: T.MeshStandardMaterial[] = [];
const scenes = loaded.map(({ scene: root }, side) => {
  const scene = new T.Scene(); scene.background = new T.Color(0x273139); scene.add(root);
  root.updateMatrixWorld(true);
  root.traverse(o => {
    if (!(o instanceof T.Mesh)) return;
    const mats = (Array.isArray(o.material) ? o.material : [o.material]) as T.MeshStandardMaterial[];
    const isMoss = mats.some(m => /\.moss/.test(m.name));
    if (isMoss) {
      for (const mat of mats) {
        if (mat.alphaTest > 0 && diagnostic !== "flat") wearMossMound(mat);
        if (detail && (side === 1 || edgeStudy) && diagnostic !== "flat") {
          markMossSurface(o.geometry);
          dressMossSurface(mat, detailMap!, detailStrength, detailScale);
        }
        mossMaterials.push(mat);
        if (diagnostic === "flat") o.material = new T.MeshBasicMaterial({ map: mat.map, color: 0xffffff, alphaTest: .5, side: T.DoubleSide });
      }
      mossBounds.union(new T.Box3().setFromObject(o));
    } else {
      // Rock baking isn't part of this test. Identical neutral rock material
      // in both panels makes clearance and cutout holes visible.
      o.material = new T.MeshStandardMaterial({ color: 0x53626b, roughness: 1 });
    }
    o.castShadow = o.receiveShadow = diagnostic !== "flat";
  });
  bounds.union(new T.Box3().setFromObject(root));
  return scene;
});
if (mossBounds.isEmpty()) throw new Error("No exported moss material found");
const center = mossBounds.getCenter(new T.Vector3()), size = mossBounds.getSize(new T.Vector3());
const extent = Math.max(size.x, size.y, size.z);
for (const scene of scenes) {
  scene.add(new T.HemisphereLight(0xdbebff, 0x505c36, 1.8));
  const light = new T.DirectionalLight(0xffefd7, 2.8);
  light.position.copy(center).add(new T.Vector3(-extent, extent * 2, extent * 1.6));
  light.target.position.copy(center); scene.add(light.target);
  light.castShadow = true; light.shadow.mapSize.set(2048, 2048);
  Object.assign(light.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent, near: .01, far: extent * 8 });
  light.shadow.bias = -.0001; light.shadow.normalBias = .002;
  scene.add(light);
}
const camera = new T.PerspectiveCamera(36, innerWidth / 2 / innerHeight, .01, extent * 30);
const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true;
controls.target.copy(center); controls.minDistance = extent * .15; controls.maxDistance = extent * 8;
function render() {
  scenes.forEach((scene, i) => {
    renderer.setViewport(i * innerWidth / 2, 0, innerWidth / 2, innerHeight);
    renderer.setScissor(i * innerWidth / 2, 0, innerWidth / 2, innerHeight);
    renderer.render(scene, camera);
  });
}
function view(close: boolean) {
  camera.fov = 36; camera.updateProjectionMatrix();
  const radius = Math.max(size.x / camera.aspect, size.y) / (2 * Math.tan(T.MathUtils.degToRad(camera.fov / 2))) + size.z;
  controls.target.copy(center);
  camera.position.copy(center).add(new T.Vector3(-.12, .32, 1).multiplyScalar(radius * (close ? .65 : 1.25)));
  controls.update(); render();
}
function surfaceView() {
  camera.fov = 36; camera.updateProjectionMatrix();
  controls.target.copy(center).add(new T.Vector3(-size.x * .31, -.05 * size.y, size.z * .16));
  camera.position.copy(controls.target).add(new T.Vector3(-.18, .4, 1.5));
  controls.update(); render();
}
function rimView() {
  camera.fov = 36; camera.updateProjectionMatrix();
  controls.target.copy(center).add(new T.Vector3(-size.x * .31, -.05 * size.y, size.z * .16));
  camera.position.copy(controls.target).add(new T.Vector3(-.6, -.15, 1.4));
  controls.update(); render();
}
function edgeView() {
  controls.target.copy(center).add(new T.Vector3(-size.x * .31 - .25, -.05 * size.y + .16, size.z * .16 - .11));
  camera.position.copy(controls.target).add(new T.Vector3(-.6, -.15, 1.4));
  camera.fov = 22; camera.updateProjectionMatrix();
  controls.update(); render();
}
document.getElementById("overview")!.onclick = () => view(false);
document.getElementById("close")!.onclick = () => view(true);
document.getElementById("wire")!.onclick = () => { for (const m of mossMaterials) m.wireframe = !m.wireframe; render(); };
addEventListener("resize", () => { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / 2 / innerHeight; camera.updateProjectionMatrix(); render(); });
const stats = await (await fetch("/benchmark.json")).json();
document.getElementById("timing")!.textContent = `Build: ${stats.cold_s.toFixed(1)} s cold / ${stats.cached_s.toFixed(1)} s with cached paint · ${stats.removed_stray_dabs} stray dabs removed`;
if (blend && !detail) {
  document.getElementById("timing")!.textContent = `Paint-edge blend: ${(stats.blend_edge * 100).toFixed(1)} cm · baked color · unchanged outer silhouette`;
  const sharp: T.Texture[] = [], soft: T.MeshStandardMaterial[] = [];
  loaded.forEach(({ scene }, i) => scene.traverse(o => {
    if (!(o instanceof T.Mesh)) return;
    for (const m of (Array.isArray(o.material) ? o.material : [o.material]) as T.MeshStandardMaterial[]) {
      if (!/\.moss/.test(m.name) || !m.map) continue;
      if (i === 0) sharp.push(m.map); else soft.push(m);
    }
  }));
  const maps = soft.map(m => m.map);
  const toggle = document.createElement("button"); toggle.textContent = "Blend: on";
  let enabled = true;
  toggle.onclick = () => {
    enabled = !enabled;
    soft.forEach((m, i) => { m.map = enabled ? maps[i] : sharp[i]; });
    toggle.textContent = `Blend: ${enabled ? "on" : "off"}`;
    document.querySelector(".label.after")!.firstChild!.textContent = enabled ? "Blended edges" : "Current edges";
    render();
  };
  document.querySelector("nav")!.appendChild(toggle);
}
if (detail) {
  document.getElementById("timing")!.textContent = `${reference ? `Reference ${referenceNumber} · ${detailMap!.image.width} × ${detailMap!.image.height}` : "Shared leaf-normal tile"} · no added geometry · blended paint on both sides`;
  const nav = document.querySelector("nav")!;
  const surface = document.createElement("button"); surface.textContent = "Surface"; surface.onclick = surfaceView; nav.appendChild(surface);
  const toggle = document.createElement("button"); toggle.textContent = "Detail: on";
  let enabled = true, amount = detailStrength.value;
  toggle.onclick = () => { enabled = !enabled; detailStrength.value = enabled ? amount : 0; toggle.textContent = `Detail: ${enabled ? "on" : "off"}`; render(); };
  nav.appendChild(toggle);
  const label = document.createElement("label"), strengthText = document.createElement("span");
  const showStrength = () => { strengthText.textContent = ` Strength: ${amount.toFixed(2)} `; };
  showStrength(); label.appendChild(strengthText);
  const slider = document.createElement("input"); slider.type = "range"; slider.min = "0"; slider.max = "3"; slider.step = ".05"; slider.value = String(amount);
  slider.setAttribute("aria-label", "Surface normal strength"); slider.style.width = "100px";
  slider.oninput = () => { amount = Number(slider.value); detailStrength.value = enabled ? amount : 0; showStrength(); render(); };
  label.appendChild(slider); nav.appendChild(label);
  const scaleLabel = document.createElement("label"), scaleSlider = document.createElement("input");
  const scaleText = document.createElement("span");
  const showScale = () => { scaleText.textContent = ` Tile: ${Math.round(detailScale.value * 100)} cm `; };
  showScale(); scaleSlider.type = "range"; scaleSlider.min = ".15"; scaleSlider.max = "2"; scaleSlider.step = ".01"; scaleSlider.value = String(detailScale.value);
  scaleSlider.setAttribute("aria-label", "Normal map tile size"); scaleSlider.style.width = "100px";
  scaleSlider.oninput = () => { detailScale.value = Number(scaleSlider.value); showScale(); render(); };
  scaleLabel.append(scaleText, scaleSlider); nav.appendChild(scaleLabel);
}
const requestedView = new URLSearchParams(location.search).get("view");
if (edgeStudy) {
  const report = await (await fetch("/edge-report.json")).json();
  document.getElementById("timing")!.textContent = `Larger perimeter dabs · 25% protrusion · ${report.after.triangles.toLocaleString()} moss triangles`;
  const edge = document.createElement("button"); edge.textContent = "Edge detail"; edge.onclick = edgeView; document.querySelector("nav")!.appendChild(edge);
  const rim = document.createElement("button"); rim.textContent = "Rim"; rim.onclick = rimView; document.querySelector("nav")!.appendChild(rim);
}
if (edgeStudy && requestedView === "edge") edgeView(); else if (edgeStudy && requestedView === "rim") rimView(); else if (detail && requestedView === "surface") surfaceView(); else view(requestedView === "close");
function foldView(xyz: number[]) {
  controls.target.set(xyz[0], xyz[2], -xyz[1]);
  camera.position.copy(controls.target).add(new T.Vector3(.1,.3,.8));
  camera.fov = 24; camera.updateProjectionMatrix(); controls.update(); render();
}
if (folds) {
  const report = await (await fetch("/fold-report.json")).json();
  document.getElementById("timing")!.textContent = `Repaired surface · ${report.triangles.toLocaleString()} moss triangles`;
  const spots: Record<string, number[]> = { pinch: [9.035, -.943, -8.909], split: [11.108, -.965, -9.327] };
  for (const [name, point] of Object.entries(spots)) {
    const button = document.createElement("button");
    button.textContent = name === "pinch" ? "Pinch" : "Split";
    button.onclick = () => foldView(point);
    document.querySelector("nav")!.appendChild(button);
  }
  if (!requestedView || spots[requestedView]) foldView(spots[requestedView || "pinch"]);
}
renderer.setAnimationLoop(() => { if (controls.update()) render(); });
console.log("real moss preview", JSON.stringify({ bounds: size.toArray(), materials: mossMaterials.length, normalMap: reference ? `user reference ${referenceNumber}` : detail ? "procedural leaves" : "none", normalStrength: detailStrength.value, normalTileMetres: detailScale.value, ...stats }));
(window as Window & { shotReady?: boolean }).shotReady = true;
