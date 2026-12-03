// Thumbnails of the model library (render3d/models.ts) for the editor's model
// picker (modelPicker.ts): each model drawn once, from a three-quarter view
// above and to the right, by an offscreen renderer of its own.
//
// Drawn here from the file the game draws (`loadModelFile`, or the procedural
// mushroom for a bouncy-mushroom variant, as `TreeLook.mountModel` decides),
// rather than rendered by Blender at `just model`: a picture written beside the
// export would be one more file to pin and publish, and one more that can
// disagree with the mesh. This one cannot - it IS the mesh, as decoded for the
// game, so a re-export shows on the next page load with nothing else to run.
//
// One small WebGL context for the page, made on the first thumbnail asked
// for. The meshes and their materials are the decoded file's own, shared with
// the editor's scene (`decodedFile` / `mountExport`): this context uploads its
// own copy to draw them once, and nothing here disposes what the scene is
// still drawing. Thumbnails are kept for the page, by model name.

import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { loadModelFile, mountExport } from "../render3d/exportFiles";
import { assetsSettled } from "../render3d/assets";
import { proceduralMushroom } from "../render3d/proceduralMushroom";
import { TONE_MAPPING_EXPOSURE } from "../render3d/environment";
import { mushroomParameters } from "../level/mushroom";

// Device pixels a side: the grid's tiles are 104 CSS px (`--tile` in
// studio.css), drawn sharp at a device pixel ratio of 2 with room to spare.
export const THUMB_PX = 224;

// The view: turned this far to the right of straight on (the game's view, down
// -z), and looking down this far. Enough of the side and the top to read a
// rail's sleepers and a cart's bed; still unmistakably the face the game shows.
const AZIMUTH = THREE.MathUtils.degToRad(32);
const ELEVATION = THREE.MathUtils.degToRad(22);
const FOV = 30; // degrees, vertical: a long lens, so a long model is not bent
// What the frame leaves around the model, as a fraction of the frame.
const MARGIN = 0.08;

interface Stage {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
}

let stage: Stage | null | undefined;

function stageOf(): Stage | null {
  if (stage !== undefined) return stage;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = THUMB_PX;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(THUMB_PX, THUMB_PX, false);
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = TONE_MAPPING_EXPOSURE;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    const scene = new THREE.Scene();
    // A studio, not the level's light: a thumbnail says what the model is, and
    // the room's soft all-round light gives metal something to reflect where
    // a bare key light leaves a rail black.
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.9;
    pmrem.dispose();
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(-2, 4, 3);
    scene.add(key);
    const camera = new THREE.PerspectiveCamera(FOV, 1, 0.01, 1000);
    stage = { renderer, scene, camera };
  } catch (err) {
    console.warn("[editor] model thumbnails: no WebGL context", err);
    stage = null;
  }
  return stage;
}

// Stand the camera so the model's box fills the frame: along the view
// direction from the box's centre, then moved across and back until every
// corner is inside the frame with the margin to spare, centred on what it sees.
function frame(camera: THREE.PerspectiveCamera, box: THREE.Box3): void {
  const dir = new THREE.Vector3(
    Math.sin(AZIMUTH) * Math.cos(ELEVATION),
    Math.sin(ELEVATION),
    Math.cos(AZIMUTH) * Math.cos(ELEVATION),
  );
  const target = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  let dist = Math.max(size.length(), 1e-3) * 2;
  const corners: THREE.Vector3[] = [];
  for (let i = 0; i < 8; i++) {
    corners.push(new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z));
  }
  const t = Math.tan(THREE.MathUtils.degToRad(FOV / 2)) * (1 - 2 * MARGIN);
  const p = new THREE.Vector3();
  // Three rounds converge: the corners' spread across the view hardly moves
  // as the camera slides along it.
  for (let round = 0; round < 3; round++) {
    camera.position.copy(target).addScaledVector(dir, dist);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let need = 0;
    for (const c of corners) {
      p.copy(c).applyMatrix4(camera.matrixWorldInverse);
      const depth = -p.z;
      minX = Math.min(minX, p.x / depth);
      maxX = Math.max(maxX, p.x / depth);
      minY = Math.min(minY, p.y / depth);
      maxY = Math.max(maxY, p.y / depth);
      // How far back this corner needs the camera for the frame to hold it.
      need = Math.max(need, dist - depth + Math.max(Math.abs(p.x), Math.abs(p.y)) / t);
    }
    // Centre what is seen: slide the target across by the middle of the
    // spread, at the target's depth.
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    target.addScaledVector(right, ((minX + maxX) / 2) * dist).addScaledVector(up, ((minY + maxY) / 2) * dist);
    dist = need;
  }
  camera.near = dist / 100;
  camera.far = dist * 10;
  camera.updateProjectionMatrix();
  camera.position.copy(target).addScaledVector(dir, dist);
  camera.lookAt(target);
}

// The pixels the last render covered, in the frame's own pixels from its top
// left (a canvas's, not GL's bottom-left), or null for none.
const pixels = new Uint8Array(THUMB_PX * THUMB_PX * 4);
function drawnExtent(renderer: THREE.WebGLRenderer): { x: number; y: number; w: number; h: number } | null {
  const gl = renderer.getContext();
  gl.readPixels(0, 0, THUMB_PX, THUMB_PX, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  let x0 = THUMB_PX, y0 = THUMB_PX, x1 = -1, y1 = -1;
  for (let y = 0; y < THUMB_PX; y++) {
    for (let x = 0; x < THUMB_PX; x++) {
      if (pixels[(y * THUMB_PX + x) * 4 + 3]! < 8) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return null;
  return { x: x0, y: THUMB_PX - 1 - y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// The model as the game draws it, or null when there is none to draw.
async function modelObject(name: string): Promise<{ object: THREE.Object3D; dispose: () => void } | null> {
  const params = mushroomParameters(name);
  if (params) {
    const object = proceduralMushroom(params);
    // Its cap is painted off the page's thread once a page, into maps the
    // mushroom already wears: wait for the paint rather than draw the stand-in.
    await assetsSettled();
    return {
      object,
      dispose: () =>
        object.traverse((o) => {
          if (o instanceof THREE.Mesh) {
            o.geometry.dispose();
            for (const m of [o.material].flat()) (m as THREE.Material).dispose();
          }
        }),
    };
  }
  const loaded = await loadModelFile(name);
  return loaded ? { object: mountExport(loaded), dispose: () => {} } : null;
}

// One at a time: the stage has one canvas.
let queue: Promise<unknown> = Promise.resolve();

async function draw(name: string): Promise<string | null> {
  const s = stageOf();
  if (!s) return null;
  const built = await modelObject(name);
  if (!built) return null;
  const { object } = built;
  try {
    s.scene.add(object);
    object.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(object, true);
    if (box.isEmpty()) return null;
    frame(s.camera, box);
    s.camera.clearViewOffset();
    s.renderer.render(s.scene, s.camera);
    // The box's corners are a loose fit for a round model (a mushroom's cap
    // filled 60% of its tile): crop the view to what was actually drawn, as a
    // square with the margin round it, and draw it again.
    const drawn = drawnExtent(s.renderer);
    if (!drawn) return null;
    const side = Math.max(drawn.w, drawn.h) / (1 - 2 * MARGIN);
    s.camera.setViewOffset(THUMB_PX, THUMB_PX, drawn.x + drawn.w / 2 - side / 2, drawn.y + drawn.h / 2 - side / 2, side, side);
    s.renderer.render(s.scene, s.camera);
    return s.renderer.domElement.toDataURL("image/png");
  } finally {
    s.scene.remove(object);
    built.dispose();
  }
}

const thumbs = new Map<string, Promise<string | null>>();

// A data URL of the model's thumbnail, or null when the model is not there to
// draw (never exported here and not published) or there is no WebGL. Asked
// again, the same promise.
export function modelThumbnail(name: string): Promise<string | null> {
  let p = thumbs.get(name);
  if (!p) {
    p = queue.then(() => draw(name)).catch((err: unknown) => {
      console.warn(`[editor] thumbnail of model "${name}" failed:`, err);
      return null;
    });
    queue = p;
    thumbs.set(name, p);
  }
  return p;
}
