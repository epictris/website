// Drawing a body's formation (docs/formations.md): which of its files the
// game loads, and loading it.
//
// A formation that has been baked draws the tier its `lod` asks for (or the
// automatic one): a self-contained export of the Blender exporter, loaded as a
// model is (`loadExportFile`), so every per-material rule an export's rocks get
// applies. One not baked yet draws its `geometry.glb` in the iteration look
// (`formationSlate.ts`), which is what the editor shows the moment a Generate
// lands.
//
// Files are named by the recipe's hash and never change under it, so one
// decoded file serves every mount of it on the page (an editor rebuild, ▶ Test,
// a second body built from the same recipe).

import * as THREE from "three";
import type { FormationData } from "../level/levelFormat";
import { formationServedFile } from "../formation/bundle";
import { gltfLoader, trackPending } from "./assets";
import { withDownload } from "./download";
import { prepareSlateGeometry } from "./formationSlate";
import { joinDepthPrepass } from "./depthPrepass";
import { loadExportFile, decodedFile, forgetFiles } from "./exportFiles";

export { autoTier, chosenTierOf as chosenTier } from "../formation/tiers";

export { anchorFrame, placedFrame, standFrame, decorationDelta } from "../formation/decorationFrame";

export interface FormationFile {
  file: string;
  bytes: number;
  baked: boolean;
}

export function formationFile(f: FormationData): FormationFile | null {
  const served = formationServedFile(f);
  if (!served) return null;
  return { file: served.path, bytes: served.bytes, baked: !served.path.endsWith("/geometry.glb") };
}

const geometry = new Map<string, Promise<THREE.Object3D | null>>();
const decodedGeometry = new Map<string, THREE.Object3D | null>();

// The iteration look's file: every mesh folded into the rock's frame and
// dressed in the slate.
//
// Downloaded through the byte store (`withDownload`), as a baked tier is
// (`loadExportFile`): the request goes out on the call, while the loader's own
// module is still on its way. Asked straight from the loader, it went out only
// once `gltfLoader()` had resolved, a task after the scene build that asked
// for it - on `ball` (48 unbaked rocks, ~95 MB) that put every rock's download
// behind the 3 s of the editor's first build (trace 2026-11-30).
function loadGeometryFile(file: string): Promise<THREE.Object3D | null> {
  const cached = geometry.get(file);
  if (cached) return cached;
  const loading = gltfLoader();
  const p = trackPending(
    withDownload(file, 0, (href) => loading.then((loader) => loader.loadAsync(href)))
      .then((gltf) => {
        const root = new THREE.Group();
        root.name = "formation-geometry";
        gltf.scene.updateMatrixWorld(true);
        const meshes: THREE.Mesh[] = [];
        gltf.scene.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
        });
        for (const mesh of meshes) {
          const toRock = mesh.matrixWorld.clone();
          if (!prepareSlateGeometry(mesh, toRock)) mesh.geometry.applyMatrix4(toRock);
          mesh.position.set(0, 0, 0);
          mesh.quaternion.identity();
          mesh.scale.set(1, 1, 1);
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          root.add(mesh);
        }
        // What is opaque lays its depth first, as a baked tier's meshes do
        // (`loadExportFile`, depthPrepass.ts).
        for (const mesh of meshes) joinDepthPrepass(mesh);
        return root as THREE.Object3D;
      })
      .catch((err: unknown) => {
        console.warn(`[render3d] formation geometry failed to load from ${file}:`, err);
        return null;
      })
      .then((loaded) => {
        decodedGeometry.set(file, loaded);
        return loaded;
      }),
    `formation ${file}`,
  );
  geometry.set(file, p);
  return p;
}

// Forget every file of the store entry `hash` this page has loaded, so what
// is drawn next is read again. A rock rebuilt under the same hash (a Generate
// of one built by an older generator, or a bake adding its tiers) has new
// files at the old addresses: until 2026-11-26 the page kept drawing the old
// mesh, which for a rock from before the paint UV meant its material and
// texture layers had nothing to be drawn through until a reload.
export function forgetFormationFiles(hash: string): void {
  const under = (file: string): boolean => file.includes(`/${hash}/`);
  for (const file of [...geometry.keys()]) if (under(file)) geometry.delete(file);
  for (const file of [...decodedGeometry.keys()]) if (under(file)) decodedGeometry.delete(file);
  forgetFiles(under);
}

export function loadFormationFile(f: FormationFile): Promise<THREE.Object3D | null> {
  return f.baked ? loadExportFile(f.file, f.bytes, `formation ${f.file}`) : loadGeometryFile(f.file);
}

// The decoded file if it has landed (undefined while not), as `decodedFile`.
export function decodedFormationFile(f: FormationFile): THREE.Object3D | null | undefined {
  return f.baked ? decodedFile(f.file) : decodedGeometry.get(f.file);
}
