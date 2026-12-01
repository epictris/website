import * as T from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

// An isolated render experiment: no dependency on, or changes to, the grower.
const started = performance.now();
let seed = 19371;
function rand() { seed = (Math.imul(seed, 1664525) + 1013904223) | 0; return (seed >>> 0) / 4294967296; }
const range = (a: number, b: number) => a + rand() * (b - a);
const v3 = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
const scene = new T.Scene(); scene.background = new T.Color("#f3efe6");
const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true; renderer.shadowMap.type = T.PCFShadowMap;
renderer.toneMapping = T.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.1;
document.body.appendChild(renderer.domElement);
const camera = new T.PerspectiveCamera(33, innerWidth / innerHeight, .01, 100);
const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true; controls.minDistance = .6; controls.maxDistance = 10;
scene.add(new T.HemisphereLight(0xfff9df, 0x7d8d85, 2.0));
const sun = new T.DirectionalLight(0xfff5dc, 3.1); sun.position.set(-3, 6, 4); sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048); Object.assign(sun.shadow.camera, { left: -2.4, right: 2.4, top: 2.4, bottom: -2.4, near: .1, far: 15 });
sun.shadow.bias = -.00025; sun.shadow.normalBias = .008; sun.shadow.radius = 3; scene.add(sun);
const floor = new T.Mesh(new T.PlaneGeometry(200, 200), new T.MeshStandardMaterial({ color: 0xf3efe6, roughness: 1 }));
floor.rotation.x = -Math.PI / 2; floor.position.y = -.025; floor.receiveShadow = true; scene.add(floor);

// One shared field of broad, irregular brush impressions. Its grayscale values
// move the boundaries between palette steps; they are not surface color/dots.
// This fixed-size work is done once, independent of mound count or painted area.
function brushField() {
  let brushSeed = 84231;
  const random = () => { brushSeed = (Math.imul(brushSeed, 1664525) + 1013904223) | 0; return (brushSeed >>> 0) / 4294967296; };
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = 384;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#808080"; ctx.fillRect(0, 0, 384, 384);
  for (let i = 0; i < 165; i++) {
    const x = random() * 384, y = random() * 384;
    const radius = 15 + random() * 32, angle = random() * Math.PI * 2;
    const value = Math.round(45 + random() * 165);
    const polygon: [number, number][] = [];
    for (let k = 0; k < 10; k++) {
      const a = angle + k / 10 * Math.PI * 2, r = radius * (.72 + random() * .42);
      polygon.push([Math.cos(a) * r * 1.25, Math.sin(a) * r * .8]);
    }
    ctx.fillStyle = `rgb(${value},${value},${value})`;
    for (const dx of [-384, 0, 384]) for (const dy of [-384, 0, 384]) {
      // Round the corners of the broad impressions, keeping their uneven lobes.
      const last = polygon[polygon.length - 1], first = polygon[0];
      ctx.beginPath(); ctx.moveTo(x + dx + (last[0] + first[0]) / 2, y + dy + (last[1] + first[1]) / 2);
      polygon.forEach(([px, py], k) => {
        const next = polygon[(k + 1) % polygon.length];
        ctx.quadraticCurveTo(x + dx + px, y + dy + py, x + dx + (px + next[0]) / 2, y + dy + (py + next[1]) / 2);
      });
      ctx.closePath(); ctx.fill();
    }
  }
  const texture = new T.CanvasTexture(canvas);
  texture.colorSpace = T.NoColorSpace;
  texture.wrapS = texture.wrapT = T.RepeatWrapping;
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return texture;
}
const brush = brushField();
const painted = { value: 1 }, paintSteps = { value: 6 }, paintScale = { value: 1 };
const mossMaterial = new T.MeshStandardMaterial({ roughness: 1, metalness: 0 });
mossMaterial.onBeforeCompile = shader => {
  Object.assign(shader.uniforms, {
    mossPainted: painted, mossSteps: paintSteps, mossScale: paintScale,
    mossBrush: { value: brush },
    mossDark: { value: new T.Color("#3e5e44") },
    mossMid: { value: new T.Color("#618436") },
    mossLight: { value: new T.Color("#89a237") },
  });
  shader.vertexShader = "varying vec2 mossUv; varying vec3 mossPosition, mossNormal;\n" + shader.vertexShader;
  shader.vertexShader = shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\nmossUv = uv; mossPosition = position; mossNormal = normal;");
  shader.fragmentShader = `varying vec2 mossUv;
    varying vec3 mossPosition, mossNormal;
    uniform float mossPainted, mossSteps, mossScale;
    uniform sampler2D mossBrush;
    uniform vec3 mossDark, mossMid, mossLight;
  ` + shader.fragmentShader;
  shader.fragmentShader = shader.fragmentShader.replace("#include <color_fragment>", `
    #include <color_fragment>
    vec2 p = mossUv * 2.0 - 1.0;
    float r = length(p);
    // Triplanar projection keeps the brush impressions broad on steep sides too.
    vec3 mw = pow(abs(normalize(mossNormal)), vec3(4.0)); mw /= mw.x + mw.y + mw.z;
    vec3 mp = mossPosition * (1.3 / mossScale);
    float brush = texture2D(mossBrush, mp.yz).r * mw.x
      + texture2D(mossBrush, mp.xz).r * mw.y
      + texture2D(mossBrush, mp.xy).r * mw.z;
    float depth = pow(clamp(1.0 - r, 0.0, 1.0), 0.65);
    // Five/six broad tone terraces with brush-shaped boundaries. The edge stays
    // dark even when an impression reaches it. No grain or microtexture.
    float field = clamp(depth + (brush - 0.5) * 0.48 * smoothstep(0.0, 0.12, depth), 0.0, 1.0);
    float bands = mossSteps - 1.0;
    float stepped = field * bands;
    float width = max(fwidth(stepped), 0.025);
    float tone = (floor(stepped) + smoothstep(0.5 - width, 0.5 + width, fract(stepped))) / bands;
    tone = mix(depth, clamp(tone, 0.0, 1.0), mossPainted);
    vec3 paint = mix(mossDark, mossMid, clamp(tone * 2.0, 0.0, 1.0));
    paint = mix(paint, mossLight, clamp(tone * 2.0 - 1.0, 0.0, 1.0));
    diffuseColor.rgb *= paint;
  `);
};
mossMaterial.customProgramCacheKey = () => "moss-stepped-brush-3";

// Preserve the existing scene/tuft placement after removing the old texture's RNG.
seed = 2472383235;

// Four tight fan silhouettes in a single atlas: no large transparent rectangles.
function tuftTexture() {
  const c = document.createElement("canvas"); c.width = 512; c.height = 128;
  const ctx = c.getContext("2d")!;
  for (let cell = 0; cell < 4; cell++) {
    for (let leaf = 0; leaf < 17; leaf++) {
      const x = cell * 128 + 64, y = 119, angle = range(-1.0, 1.0), length = range(43, 107), w = range(3, 8);
      ctx.save(); ctx.translate(x + range(-10, 10), y); ctx.rotate(angle);
      const gradient = ctx.createLinearGradient(0, 0, 0, -length);
      gradient.addColorStop(0, "#435e1f"); gradient.addColorStop(.5, "#73933c"); gradient.addColorStop(1, "#94ac51"); ctx.fillStyle = gradient;
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.bezierCurveTo(-w, -length * .5, -w, -length * .8, 0, -length);
      ctx.bezierCurveTo(w, -length * .8, w, -length * .45, 0, 0); ctx.fill(); ctx.restore();
    }
  }
  const tex = new T.CanvasTexture(c); tex.colorSpace = T.SRGBColorSpace; tex.anisotropy = 4; return tex;
}
const tuftMat = new T.MeshStandardMaterial({ map: tuftTexture(), alphaTest: .45, alphaToCoverage: true, side: T.DoubleSide, roughness: 1, vertexColors: true });
tuftMat.onBeforeCompile = shader => {
  shader.fragmentShader = shader.fragmentShader.replace("#include <normal_fragment_begin>", T.ShaderChunk.normal_fragment_begin.replace("float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;", "float faceDirection = 1.0;"));
};
tuftMat.customProgramCacheKey = () => "moss-tuft-hull-normal-1";
const moundGeometries: T.BufferGeometry[] = [], tuftGeometries: T.BufferGeometry[] = [];
const rockGeometries: T.BufferGeometry[] = [];
const plantGroup = new T.Group(); scene.add(plantGroup);
const plantParts: T.BufferGeometry[][] = [[], [], []];
const green = new T.MeshStandardMaterial({ color: 0x6a8c27, roughness: 1, side: T.DoubleSide });
const cream = new T.MeshStandardMaterial({ color: 0xffedab, roughness: .9, side: T.DoubleSide });
const pollen = new T.MeshStandardMaterial({ color: 0xe9b83b, roughness: 1 });
function putPart(geometry: T.BufferGeometry, position: T.Vector3, scale: T.Vector3, material: number, quaternion?: T.Quaternion) {
  geometry.applyMatrix4(new T.Matrix4().compose(position, quaternion ?? new T.Quaternion(), scale)); plantParts[material].push(geometry);
}
function stem(a: T.Vector3, b: T.Vector3, radius: number) {
  const dir = b.clone().sub(a); putPart(new T.CylinderGeometry(radius * .7, radius, dir.length(), 5), a.clone().add(b).multiplyScalar(.5), v3(1, 1, 1), 0, new T.Quaternion().setFromUnitVectors(v3(0, 1), dir.normalize()));
}
function grass(p: T.Vector3, size: number) {
  for (let i = 0; i < 7; i++) {
    const a = rand() * Math.PI * 2, h = size * range(.6, 1.2), dir = v3(Math.cos(a), 0, Math.sin(a)), side = v3(-Math.sin(a), 0, Math.cos(a));
    const pos: number[] = [], ids: number[] = [];
    for (let j = 0; j < 5; j++) {
      const t = j / 4, pt = p.clone().addScaledVector(dir, h * .65 * t * t).add(v3(0, h * (t - .2 * t * t), 0));
      const width = h * .065 * (1 - t);
      for (const s of [-1, 1]) pos.push(...pt.clone().addScaledVector(side, width * s).toArray());
      if (j < 4) ids.push(j * 2, j * 2 + 1, j * 2 + 2, j * 2 + 1, j * 2 + 3, j * 2 + 2);
    }
    const g = new T.BufferGeometry(); g.setAttribute("position", new T.Float32BufferAttribute(pos, 3)); g.setIndex(ids); g.computeVertexNormals();
    g.setAttribute("uv", new T.Float32BufferAttribute(new Float32Array(pos.length / 3 * 2), 2)); plantParts[0].push(g);
  }
}
function flower(p: T.Vector3, size: number) {
  const top = p.clone().add(v3(range(-.02, .02), size, range(-.02, .02))); stem(p, top, .002);
  const normal = v3(.12, .8, .6).normalize(), q = new T.Quaternion().setFromUnitVectors(v3(0, 0, 1), normal);
  for (let k = 0; k < 5; k++) {
    const a = k * Math.PI * 2 / 5;
    const offset = v3(Math.cos(a) * size * .15, Math.sin(a) * size * .15, 0).applyQuaternion(q);
    const petalQ = q.clone().multiply(new T.Quaternion().setFromAxisAngle(v3(0, 0, 1), a));
    putPart(new T.SphereGeometry(1, 8, 5), top.clone().add(offset), v3(size * .16, size * .10, size * .038), 1, petalQ);
  }
  putPart(new T.SphereGeometry(1, 8, 5), top.clone().addScaledVector(normal, size * .035), v3(size * .075, size * .075, size * .05), 2, q);
  grass(p, size * .45);
}

interface Cushion { x: number; y: number; z: number; rx: number; rz: number; h: number; phase: number; host?: number[] }
function point(c: Cushion, r: number, angle: number) {
  const lobes = 1 + .075 * Math.sin(angle * 3 + c.phase) + .045 * Math.sin(angle * 7 - c.phase) + .018 * Math.sin(angle * 11 + c.phase * 2);
  const height = c.h * Math.pow(Math.max(0, 1 - Math.pow(r, 4)), .48);
  const x = c.x + Math.cos(angle) * r * c.rx * lobes, z = c.z + Math.sin(angle) * r * c.rz * lobes;
  let base = c.y;
  if (c.host) {
    const [hx, hy, hz, sx, sy, sz] = c.host;
    base = hy + sy * Math.sqrt(Math.max(.02, 1 - ((x - hx) / sx) ** 2 - ((z - hz) / sz) ** 2)) + .005;
  }
  return v3(x, base + height * (1 + .045 * Math.sin(angle * 3 + c.phase) * r), z);
}
function tuft(p: T.Vector3, n: T.Vector3, width: number, height: number) {
  const a = rand() * Math.PI * 2, side = v3(Math.cos(a), 0, Math.sin(a));
  side.addScaledVector(n, -side.dot(n)).normalize(); const up = n.clone();
  const base = p.clone().addScaledVector(n, -.004);
  const pos = [base.clone().addScaledVector(side, -width / 2), base.clone().addScaledVector(side, width / 2), base.clone().addScaledVector(side, -width / 2).addScaledVector(up, height), base.clone().addScaledVector(side, width / 2).addScaledVector(up, height)];
  const cell = Math.floor(rand() * 4), g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(pos.flatMap(p => p.toArray()), 3));
  g.setAttribute("normal", new T.Float32BufferAttribute(Array.from({ length: 4 }, () => n.toArray()).flat(), 3));
  g.setAttribute("uv", new T.Float32BufferAttribute([cell / 4, 0, (cell + 1) / 4, 0, cell / 4, 1, (cell + 1) / 4, 1], 2));
  const color = new T.Color().setRGB(range(.82, 1.08), range(.85, 1.05), range(.7, 1));
  g.setAttribute("color", new T.Float32BufferAttribute(Array.from({ length: 4 }, () => color.toArray()).flat(), 3)); g.setIndex([0, 1, 2, 2, 1, 3]); tuftGeometries.push(g);
}
let cushions = 0;
function cushion(c: Cushion) {
  cushions++;
  const positions: number[] = [], uvs: number[] = [], ids: number[] = [];
  const rings = [0, .23, .46, .66, .81, .91, .97, .997, 1], segments = 48;
  for (let j = 0; j < rings.length; j++) for (let k = 0; k < segments; k++) {
    const r = rings[j], p = point(c, r, k / segments * Math.PI * 2);
    positions.push(...p.toArray()); uvs.push(.5 + .5 * r * Math.cos(k / segments * Math.PI * 2), .5 + .5 * r * Math.sin(k / segments * Math.PI * 2));
    if (j < rings.length - 1) { const a = j * segments + k, b = j * segments + (k + 1) % segments; ids.push(a, b, a + segments, b, b + segments, a + segments); }
  }
  const g = new T.BufferGeometry(); g.setAttribute("position", new T.Float32BufferAttribute(positions, 3)); g.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2)); g.setIndex(ids); g.computeVertexNormals(); moundGeometries.push(g);
  // Fixed small budgets per cushion, biased toward the shoulder. No shells.
  for (let i = 0; i < 100; i++) {
    const r = i < 65 ? range(.85, 1) : Math.sqrt(rand()) * .9, a = rand() * Math.PI * 2;
    const p = point(c, r, a);
    const dr = point(c, Math.min(.9999, r + .001), a).sub(point(c, Math.max(.001, r - .001), a));
    const da = point(c, r, a + .001).sub(point(c, r, a - .001));
    const n = da.cross(dr).normalize();
    tuft(p, n, range(.025, .045), range(.018, .035));
  }
}

// A small rock pile with exposed stone for checking moss/rock contact and scale.
const rocks = [
  [-.73, .36, .34, .64, .40, .52], [.48, .34, .43, .76, .38, .56],
  [-.52, .70, -.22, .58, .48, .46], [.42, .78, -.30, .65, .50, .5],
  [-.14, 1.13, -.48, .57, .39, .43], [-.50, .19, .85, .42, .23, .34],
];
const allCushions: Cushion[] = [];
for (const [x, y, z, sx, sy, sz] of rocks) {
  const geometry = new T.IcosahedronGeometry(1, 2), p = geometry.getAttribute("position");
  const color: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const vx = p.getX(i), vy = p.getY(i), vz = p.getZ(i);
    const f = 1 + .07 * Math.sin(vx * 7 + vy * 5) * Math.sin(vz * 6 - vy * 4);
    p.setXYZ(i, x + vx * sx * f, y + vy * sy * f, z + vz * sz * f);
    const tone = .80 + .12 * Math.sin(vx * 12 + vz * 8) + .06 * vy; color.push(.14 * tone, .18 * tone, .20 * tone);
  }
  geometry.setAttribute("color", new T.Float32BufferAttribute(color, 3)); geometry.computeVertexNormals(); rockGeometries.push(geometry);
  if (z > .8) continue;
  const offsets = [[-.30, -.15, .46], [.28, -.24, .45], [-.30, .34, .43], [.34, .32, .39], [0, .02, .48]];
  for (const [ox, oz, size] of offsets) {
    const c: Cushion = { x: x + ox * sx, z: z + oz * sz, y: y + sy * Math.sqrt(1 - ox * ox - oz * oz) - .045, rx: sx * size * range(.9, 1.15), rz: sz * size * range(.9, 1.13), h: range(.105, .17), phase: rand() * 10 };
    c.host = [x, y, z, sx, sy, sz]; allCushions.push(c); cushion(c);
  }
  // Smaller clumps dropping over the rock's front shoulder.
  for (let k = 0; k < 2; k++) {
    const ox = -.35 + k * .58, oz = .72;
    const c: Cushion = { x: x + ox * sx, z: z + oz * sz, y: y + sy * Math.sqrt(1 - ox * ox - oz * oz) - .045, rx: sx * .29, rz: sz * .27, h: .09, phase: rand() * 10 };
    c.host = [x, y, z, sx, sy, sz]; allCushions.push(c); cushion(c);
  }
}
function merged(parts: T.BufferGeometry[], material: T.Material, parent: T.Object3D = scene) {
  const geometry = mergeGeometries(parts); if (!geometry) throw new Error("Incompatible prototype geometry");
  const mesh = new T.Mesh(geometry, material); mesh.castShadow = mesh.receiveShadow = true; parent.add(mesh);
  for (const part of parts) part.dispose(); return mesh;
}
const stone = merged(rockGeometries, new T.MeshStandardMaterial({ vertexColors: true, roughness: 1, flatShading: true }));
const mound = merged(moundGeometries, mossMaterial);
const fringe = merged(tuftGeometries, tuftMat); fringe.castShadow = false; fringe.receiveShadow = false;
for (let i = 0; i < allCushions.length; i++) {
  const c = allCushions[i];
  if (i % 5 === 0) grass(point(c, .35, i), range(.13, .22));
  if (i % 7 === 2) for (let j = 0; j < 3; j++) flower(point(c, .45, j * 2.1), range(.075, .13));
}
for (const [i, mat] of [green, cream, pollen].entries()) if (plantParts[i].length) merged(plantParts[i], mat, plantGroup);
const buildMs = performance.now() - started;
function view(name: string) {
  if (name === "close") { camera.position.set(-.6, 2.25, 3.25); controls.target.set(-.15, .95, .02); }
  else { camera.position.set(2.5, 2.7, 5.2); controls.target.set(0, .77, .05); }
  controls.update(); render();
}
function checkbox(id: string, change: (checked: boolean) => void) {
  document.getElementById(id)!.addEventListener("change", e => { change((e.target as HTMLInputElement).checked); render(); });
}
checkbox("detail", enabled => { painted.value = enabled ? 1 : 0; });
for (const [id, uniform] of [["steps", paintSteps], ["scale", paintScale]] as const) {
  const input = document.getElementById(id) as HTMLInputElement;
  input.addEventListener("input", () => { uniform.value = Number(input.value); render(); });
}
checkbox("fringe", enabled => fringe.visible = enabled);
checkbox("plants", enabled => plantGroup.visible = enabled);
checkbox("wire", enabled => { mossMaterial.wireframe = enabled; });
for (const id of ["hero", "close"]) document.getElementById(id)!.onclick = () => view(id);
function render() {
  renderer.render(scene, camera);
  const info = renderer.info.render;
  document.getElementById("stats")!.innerHTML = `${cushions} cushions · ${tuftGeometries.length.toLocaleString()} tuft cards<br>${info.triangles.toLocaleString()} triangles / ${info.calls} draws incl. shadows`;
}
view(new URLSearchParams(location.search).get("view") ?? "hero");
renderer.setAnimationLoop(() => { if (controls.update()) render(); });
addEventListener("resize", () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); render(); });
console.log("moss-prototype", JSON.stringify({ buildMs: Math.round(buildMs), cushions, cards: tuftGeometries.length, triangles: renderer.info.render.triangles, calls: renderer.info.render.calls, sharedTextures: 2, shells: 0 }));
// Exercise the actual UI handlers and material variants in the screenshot run.
if (new URLSearchParams(location.search).has("check")) {
  for (const id of ["detail", "fringe", "plants", "wire"]) {
    const input = document.getElementById(id) as HTMLInputElement;
    input.click(); render(); input.click(); render();
  }
  for (const id of ["steps", "scale"]) {
    const input = document.getElementById(id) as HTMLInputElement, original = input.value;
    for (const value of [input.min, input.max, original]) { input.value = value; input.dispatchEvent(new Event("input")); }
  }
  document.getElementById("close")!.click(); document.getElementById("hero")!.click();
  console.log("moss-prototype: layer toggles and both cameras rendered");
}
(window as Window & { shotReady?: boolean }).shotReady = true;
