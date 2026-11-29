// THE LEVEL'S BAKED LIGHT (src/formation/lightBake.ts, render3d/glowLights.ts;
// docs/lighting-and-surfaces.md "Baked emission"): what goes into a bake and
// where, and the glow-light preview's law. Correctness only: how bright the
// spill reads, and the sample count that makes it clean, are the play's.
//
// - The manifest places every piece where `TreeLook` draws it. Both read the
//   same tree, but by different code (the manifest from `lookNodes`' frames,
//   the look through a THREE hierarchy); a rock baked where it is not drawn
//   wears a lightmap of somewhere else.
// - What a moving body carries is left out; glow a waking light drives is in
//   the scene but quiet.
// - The hash follows what is drawn, and nothing else.
// - A map's file name survives an id inside a prefab instance.
// - A glow light carries its piece's emitted power at the bake's gain, from
//   its emission's middle, in its colour.

import * as THREE from "three";
import { lightBakeHash, lightBakeManifest, lightManifestHash, lightmapFileName, LIGHTMAP_FILE } from "../formation/lightBake";
import { decorationFile, decorationRequest } from "../formation/decoration";
import { decorationMushroom, mushroomParameters, MUSHROOM_VARIANTS } from "../level/mushroom";
import { tierFile } from "../formation/store";
import { scaleLevelData } from "../level/levelFormat";
import { PX } from "../engine/units";
import { compileLevel, prefabLibrary, TREE_FORMAT, type LevelNode, type LevelTree } from "../level/nodes";
import { modelFromTree, toTree } from "../editor/model";
import { seedDecodedFile } from "../render3d/exportFiles";
import { approximateGlow, CAST_GAIN } from "../render3d/glowLights";
import { BakedField, useBakedLighting } from "../render3d/bakedLighting";
import { modelFile } from "../render3d/models";
import { TreeLook } from "../render3d/treeLook";
import { proceduralMushroom } from "../render3d/proceduralMushroom";
import type { CaseResult } from "./render3dCases";

const ROCK = "a".repeat(64);
const LOOSE = "b".repeat(64);
const GROWN = "c".repeat(64);
const MODEL = "__light-bake-case";

function fixture(bodyX = 100): LevelTree {
  const tier = { triangles: 1, colour: 128, normal: 64, bytes: 1 };
  const rect = (id: string): LevelNode => ({ type: "CollisionShape2D", id, name: "Rect", shape: { kind: "rect", w: 40, h: 20 } }) as LevelNode;
  const formation = (id: string, hash: string, extra: object = {}): LevelNode =>
    ({ type: "Formation3D", id, name: "Rock", generator: "solid", params: { seed: 1 }, guide: { kind: "solid", tree: { prim: "box", size: [100, 100, 100] } }, built: { hash, front: 0, generatorHash: "g", recipeVersion: 2, tiers: [tier] }, ...extra }) as LevelNode;
  const model = (id: string): LevelNode => ({ type: "Model3D", id, name: "Model", model: MODEL, x: 5, y: 5, rot: 0.1, z: 10, rotX: 0.3, rotY: -0.2, scale: 2 }) as LevelNode;
  return {
    format: TREE_FORMAT,
    nodes: [
      { type: "Spawn2D", id: "spawn", name: "Spawn", x: 0, y: -300, radius: 8 } as LevelNode,
      {
        type: "StaticBody2D", id: "still", name: "Still", order: 0, x: bodyX, y: 50, rot: 0.2,
        children: [
          rect("still-rect"),
          formation("rock", ROCK, {
            x: 10, y: -20, z: -30, rot: 0.15, tilt: [0.1, -0.05],
            children: [
              {
                type: "Decoration3D", id: "glow", name: "Mushrooms", kind: "mushroom",
                anchor: { p: [1, 2, 3], n: [0, 0, 1] },
                onRock: { p: [4, 5, 6], n: [0, 1, 0] },
                turn: [0, 0, 0.3826834, 0.9238795],
                scale: [1.5, 1.5, 1.5],
                built: { hash: GROWN, host: ROCK, at: { p: [1, 2, 3], n: [0, 0, 1] } },
              } as LevelNode,
              // A bouncy-look mushroom: placed on a slope, never grown, spun
              // about its own stem.
              {
                type: "Decoration3D", id: "scenery", name: "Scenery mushroom", kind: "bouncy",
                anchor: { p: [7, 8, 9], n: [0, 1, 0] },
                onRock: { p: [7, 8.5, 9.5], n: [0.6, 0.8, 0] },
                turn: [0, 0.3826834, 0, 0.9238795],
                scale: [1.2, 1.2, 1.2],
                settings: { model: "bouncy-mushroom-round", capHeight: 0.3 },
              } as LevelNode,
            ],
          }),
          model("still-model"),
          { type: "Model3D", id: "bouncy", name: "Mushroom", model: "bouncy-mushroom-flat", mushroom: { width: 1.1, capHeight: 0.2, stemHeight: 0.55 }, x: -30, y: 0, scale: 0.9 } as LevelNode,
        ],
      } as LevelNode,
      { type: "RigidBody2D", id: "moving", name: "Moving", order: 1, x: 300, y: 0, children: [rect("moving-rect"), formation("loose", LOOSE)] } as LevelNode,
      // A top-level frame with a waking lamp: what it carries glows by the lamp.
      { type: "Node2D", id: "waking", name: "Waking", x: -200, y: 0, children: [{ type: "Light3D", id: "lamp", name: "Lamp", wake: 100 } as LevelNode, model("waking-model")] } as LevelNode,
    ],
  };
}

function placement(): CaseResult[] {
  // The files, so the look mounts without asking the network.
  for (const f of [tierFile(ROCK, 0), tierFile(LOOSE, 0), decorationFile(GROWN), modelFile(MODEL)]) seedDecodedFile(f, new THREE.Group());
  const tree = fixture();
  const manifest = lightBakeManifest(tree);
  const data = scaleLevelData(tree, PX);
  const look = new TreeLook(data.tree ?? [], { bodyFrame: () => null });
  look.root.updateMatrixWorld(true);
  // What each piece is drawn in: a rock's scaled group, a decoration's inner
  // group, a model's holder (treeLook.ts).
  const drawn = (id: string): THREE.Matrix4 | null => look.objects.get(id)?.children[0]?.matrixWorld ?? null;
  const results: CaseResult[] = [];
  for (const id of ["rock", "glow", "still-model", "waking-model", "bouncy", "scenery"]) {
    const piece = manifest.pieces.find((p) => p.id === id);
    const want = drawn(id);
    const err = piece && want ? Math.max(...piece.matrix.map((v, i) => Math.abs(v - want.elements[i]!))) : Infinity;
    results.push({
      name: `light bake: the manifest places ${id} where the look draws it`,
      pass: err < 1e-9,
      detail: piece ? `largest element difference ${err.toExponential(2)}` : "not in the manifest",
    });
  }
  look.dispose();
  // The mushroom the bake builds glows as the one the look draws: every
  // surface's emission times the level's glow.
  const emissions = (glow: number | undefined): number[] => {
    const l = new TreeLook(data.tree ?? [], { bodyFrame: () => null, ...(glow !== undefined ? { mushroomGlow: glow } : {}) });
    const out: number[] = [];
    l.objects.get("bouncy")?.traverse((o) => {
      if (o instanceof THREE.Mesh) out.push((o.material as THREE.MeshStandardMaterial).emissiveIntensity);
    });
    l.dispose();
    return out;
  };
  const full = emissions(undefined);
  const half = emissions(0.5);
  const built = proceduralMushroom(manifest.pieces.find((p) => p.id === "bouncy")!.mushroom!, 0.5);
  const bakeHalf: number[] = [];
  built.traverse((o) => {
    if (o instanceof THREE.Mesh) bakeHalf.push((o.material as THREE.MeshStandardMaterial).emissiveIntensity);
  });
  results.push({
    name: "light bake: the level's mushroom glow scales every surface of a bouncy mushroom, drawn and baked alike",
    pass: full.length >= 4 && full.some((v) => v > 0) && half.length === full.length && half.every((v, i) => Math.abs(v - 0.5 * full[i]!) < 1e-12) && JSON.stringify(bakeHalf) === JSON.stringify(half),
    detail: `glow 1 [${full.join(", ")}], 0.5 [${half.join(", ")}], bake at 0.5 [${bakeHalf.join(", ")}]`,
  });
  const ids = manifest.pieces.map((p) => p.id);
  const glow = (id: string): boolean | undefined => manifest.pieces.find((p) => p.id === id)?.glow;
  results.push(
    {
      name: "light bake: what a moving body carries is not baked",
      pass: !ids.includes("loose") && ids.includes("rock"),
      detail: ids.join(", "),
    },
    {
      name: "light bake: a bouncy mushroom is baked from its parameters, as the renderer builds it",
      pass: (() => {
        const p = manifest.pieces.find((x) => x.id === "bouncy");
        return p?.kind === "mushroom" && p.mushroom?.width === 1.1 && p.mushroom.capHeight === 0.2 && p.mushroom.stemHeight === 0.55 && p.file.startsWith("mushroom:");
      })(),
      detail: JSON.stringify(manifest.pieces.find((x) => x.id === "bouncy") ?? null).slice(0, 200),
    },
    {
      name: "light bake: glow a waking light drives is quiet in the bake, every other glows",
      pass: glow("waking-model") === false && glow("still-model") === true && glow("glow") === true && glow("rock") === true,
      detail: manifest.pieces.map((p) => `${p.id} ${p.glow}`).join(", "),
    },
  );
  return results;
}

function hashing(): CaseResult[] {
  const base = lightBakeHash(lightBakeManifest(fixture()), "final");
  const again = lightBakeHash(lightBakeManifest(fixture()), "final");
  const moved = lightBakeHash(lightBakeManifest(fixture(101)), "final");
  const spawnMoved = fixture();
  (spawnMoved.nodes[0] as { x: number }).x = 50;
  const notDrawn = lightBakeHash(lightBakeManifest(spawnMoved), "final");
  const draft = lightBakeHash(lightBakeManifest(fixture()), "draft");
  const saw = lightManifestHash(lightBakeManifest(fixture()));
  const inInstance = lightmapFileName("td8pdrdk/42cfsuos");
  // The level's mushroom glow: a new bake, a new mushroom GLB (the rock cache
  // keys on the pieces), and nothing else in the manifest changed.
  const dimmedTree = { ...fixture(), mushroomGlow: 0.5 };
  const dimmed = lightBakeManifest(dimmedTree);
  const plain = lightBakeManifest(fixture());
  const dimmedHash = lightBakeHash(dimmed, "final");
  const pieceOf = (m: typeof plain, id: string) => m.pieces.find((p) => p.id === id);
  const others = plain.pieces.filter((p) => p.kind !== "mushroom").every((p) => JSON.stringify(p) === JSON.stringify(pieceOf(dimmed, p.id)));
  const bouncy = pieceOf(dimmed, "bouncy");
  const explicitOne = lightBakeHash(lightBakeManifest({ ...fixture(), mushroomGlow: 1 }), "final");
  return [
    {
      name: "light bake: the level's mushroom glow is a new bake, a new mushroom file, and nothing else",
      pass: dimmedHash !== base && bouncy?.mushroomGlow === 0.5 && bouncy.file !== pieceOf(plain, "bouncy")?.file && pieceOf(plain, "bouncy")?.mushroomGlow === 1 && others,
      detail: `${dimmedHash.slice(0, 12)} vs ${base.slice(0, 12)}, bouncy ${bouncy?.file} at ${bouncy?.mushroomGlow}, others unchanged ${others}`,
    },
    { name: "light bake: a mushroom glow of 1 is the same bake as none", pass: explicitOne === base, detail: explicitOne.slice(0, 12) },
    {
      name: "light bake: a draft and a final of the same level are two bakes of what one manifest saw",
      pass: draft !== base && saw === lightManifestHash(lightBakeManifest(fixture())) && saw !== base && saw !== draft,
      detail: `draft ${draft.slice(0, 12)}, final ${base.slice(0, 12)}, saw ${saw.slice(0, 12)}`,
    },
    { name: "light bake: the same level is the same bake", pass: base === again, detail: `${base.slice(0, 12)} / ${again.slice(0, 12)}` },
    { name: "light bake: a rock moved a pixel is a new bake", pass: moved !== base, detail: moved.slice(0, 12) },
    { name: "light bake: what is not drawn (the spawn) does not change the bake", pass: notDrawn === base, detail: notDrawn.slice(0, 12) },
    {
      name: "light bake: a lightmap inside a prefab instance has a file name of its own",
      pass: inInstance === "lightmap-td8pdrdk.42cfsuos.png" && LIGHTMAP_FILE.test(inInstance) && !LIGHTMAP_FILE.test("lightmap-a/b.png"),
      detail: inInstance,
    },
  ];
}

function glowLight(): CaseResult[] {
  // A 2 x 0.5 m sheet glowing (0.5, 0.25, 0) x 2, turned and moved in a
  // frame that is itself turned and moved.
  const frame = new THREE.Group();
  frame.position.set(-3, 1, 2);
  frame.rotation.set(0.3, 0.2, -0.1);
  const root = new THREE.Group();
  frame.add(root);
  const sheet = new THREE.Mesh(new THREE.PlaneGeometry(2, 0.5), new THREE.MeshStandardMaterial({ emissive: new THREE.Color(0.5, 0.25, 0), emissiveIntensity: 2 }));
  sheet.position.set(3, 4, 5);
  sheet.rotation.set(0.7, -0.4, 0.2);
  root.add(sheet);
  const dark = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  dark.position.set(-20, 0, 0);
  root.add(dark);
  frame.updateMatrixWorld(true);
  const g = approximateGlow(root, frame);
  // L A = (1, 0.5, 0) W/sr, over 4 at the gain; the middle is the sheet's.
  const want = (CAST_GAIN * 1) / 4;
  const middle = new THREE.Vector3(3, 4, 5);
  const ok = !!g && Math.abs(g.intensity - want) < 1e-9 * want && g.position.distanceTo(middle) < 1e-9 && Math.abs(g.color.r - 1) < 1e-9 && Math.abs(g.color.g - 0.5) < 1e-9 && g.color.b === 0;

  // A glow plant: its emission is its `_glow` at the look's strength.
  const plant = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial());
  plant.geometry.setAttribute("aGlow", new THREE.BufferAttribute(new Float32Array(plant.geometry.getAttribute("position").count * 3).fill(1), 3));
  const plantRoot = new THREE.Group();
  plantRoot.add(plant);
  plantRoot.updateMatrixWorld(true);
  const p = approximateGlow(plantRoot, plantRoot);
  const nothing = approximateGlow(dark, root);

  // A bouncy mushroom's gills: emission times vertex paint, which the
  // material says (`emissionByVertexColor`) and plain three would not do.
  const painted = (flag: boolean): number => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, emissive: new THREE.Color(1, 1, 1), emissiveIntensity: 2 });
    if (flag) m.userData["emissionByVertexColor"] = true;
    const g = new THREE.PlaneGeometry(1, 1);
    g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(g.getAttribute("position").count * 3).fill(0.25), 3));
    const mesh = new THREE.Mesh(g, m);
    mesh.updateMatrixWorld(true);
    return approximateGlow(mesh, mesh)?.intensity ?? 0;
  };
  const byPaint = painted(true);
  const plain = painted(false);
  return [
    {
      name: "glow lights: a glowing sheet stands in as L A / 4 at the bake's gain, from its middle, in its colour",
      pass: ok,
      detail: g ? `intensity ${g.intensity.toFixed(4)} (want ${want.toFixed(4)}), at ${g.position.toArray().map((v) => v.toFixed(4)).join(", ")}, colour ${g.color.toArray().map((v) => v.toFixed(3)).join(", ")}` : "none",
    },
    {
      name: "glow lights: a glow plant glows by its own vertices; a surface with no emission throws nothing",
      pass: !!p && p.intensity > 0 && nothing === null,
      detail: `plant ${p ? p.intensity.toFixed(4) : "none"}, dark ${nothing ? "lit" : "none"}`,
    },
    {
      name: "glow lights: a material whose emission follows its vertex paint glows by it; one that does not, does not",
      pass: Math.abs(byPaint - 0.25 * plain) < 1e-9 * plain && plain > 0,
      detail: `by paint ${byPaint.toFixed(4)}, plain ${plain.toFixed(4)}`,
    },
  ];
}

// What wears the probe field: everything standard but what glows (its own
// glow is most of the field round it, and lit by it a mushroom's cap went
// white) and what has a lightmap.
function fieldReceivers(): CaseResult[] {
  const field = new BakedField({ version: 1, min: [0, 0, 0], max: [1, 1, 1], size: [2, 2, 2], coefficients: new Float32Array(2 * 2 * 2 * 27) });
  const scene = new THREE.Scene();
  const plainMat = new THREE.MeshStandardMaterial();
  const glowing = new THREE.MeshStandardMaterial({ emissive: new THREE.Color(0, 0.5, 1) });
  // Glows, even while a waking light holds it dark.
  const asleep = new THREE.MeshStandardMaterial({ emissive: new THREE.Color(1, 1, 1), emissiveIntensity: 0 });
  for (const m of [plainMat, glowing, asleep]) scene.add(new THREE.Mesh(new THREE.BoxGeometry(), m));
  const before = [plainMat, glowing, asleep].map((m) => m.customProgramCacheKey());
  useBakedLighting(scene, field);
  const after = [plainMat, glowing, asleep].map((m) => m.customProgramCacheKey());
  useBakedLighting(scene, null);
  field.dispose();
  const worn = after.map((k, i) => k !== before[i] && k.includes("baked-field"));
  return [
    {
      name: "baked field: a standard material wears the probe field; one authored to glow does not, lit or held dark",
      pass: worn[0] === true && worn[1] === false && worn[2] === false,
      detail: `plain ${worn[0]}, glowing ${worn[1]}, glow held at 0 ${worn[2]}`,
    },
  ];
}

// A BOUNCY-LOOK MUSHROOM decoration: drawn by the game from its settings,
// standing upright on its rock, baked as a mushroom, never grown.
function scenery(): CaseResult[] {
  for (const f of [tierFile(ROCK, 0), tierFile(LOOSE, 0), decorationFile(GROWN), modelFile(MODEL)]) seedDecodedFile(f, new THREE.Group());
  const tree = fixture();
  const node = (tree.nodes[1]!.children![1]!.children!.find((c) => c.id === "scenery")) as LevelNode & { onRock: { p: number[]; n: number[] }; settings: Record<string, unknown> };
  const want = decorationMushroom(node.settings);
  const piece = lightBakeManifest(tree).pieces.find((p) => p.id === "scenery");
  const dimmed = lightBakeManifest({ ...tree, mushroomGlow: 0.5 }).pieces.find((p) => p.id === "scenery");
  const look = new TreeLook(scaleLevelData(tree, PX).tree ?? [], { bodyFrame: () => null });
  const inner = look.objects.get("scenery")?.children[0];
  // Its foot and its stem, carried from the mesh's frame into the rock's
  // (the look is in metres; the fixture's lengths are pixels).
  const foot = inner ? new THREE.Vector3(0, -want.stemHeight, 0).applyMatrix4(inner.matrix) : null;
  const stem = inner ? new THREE.Vector3(0, 1, 0).transformDirection(inner.matrix) : null;
  const onRock = new THREE.Vector3(...(node.onRock.p as [number, number, number])).multiplyScalar(PX);
  // Up as its rock stands, whatever the face it is on (the fixture's slopes).
  const up = new THREE.Vector3(0, 1, 0);
  let glowing = 0;
  inner?.traverse((o) => {
    if (o instanceof THREE.Mesh && (o.material as THREE.MeshStandardMaterial).emissiveIntensity > 0) glowing++;
  });
  look.dispose();
  const asked = decorationRequest({ kind: "bouncy", anchor: { p: [0, 0, 0], n: [0, 0, 1] } }, "h", undefined, 70);
  const first = decorationMushroom(undefined);
  const unknown = decorationMushroom({ model: "no-such-mushroom" });
  return [
    {
      name: "bouncy-look mushroom: baked as a mushroom from its own settings, at the level's glow",
      pass: piece?.kind === "mushroom" && JSON.stringify(piece.mushroom) === JSON.stringify(want) && want.capHeight === 0.3 && piece.mushroomGlow === 1 && dimmed?.mushroomGlow === 0.5 && dimmed.file !== piece.file,
      detail: JSON.stringify(piece ?? null).slice(0, 220),
    },
    {
      name: "bouncy-look mushroom: drawn upright on a slope, its stem's foot on the rock, glowing",
      pass: !!foot && !!stem && foot.distanceTo(onRock) < 1e-9 && stem.angleTo(up) < 1e-9 && glowing > 0,
      detail: `foot ${foot?.toArray().map((v) => v.toFixed(4)).join(", ")} (rock ${onRock.toArray().map((v) => v.toFixed(4)).join(", ")}), stem off upright by ${stem?.angleTo(up).toExponential(2)} rad, ${glowing} glowing meshes`,
    },
    {
      name: "bouncy-look mushroom: asks for no growth; no variant or an unknown one is the first",
      pass: asked === null && first.width === unknown.width && first.capHeight === unknown.capHeight && first.stemHeight === unknown.stemHeight && JSON.stringify(first) === JSON.stringify(mushroomParameters(MUSHROOM_VARIANTS[0]!)),
      detail: `request ${JSON.stringify(asked)}, first ${JSON.stringify(first)}, unknown ${JSON.stringify(unknown)}`,
    },
  ];
}

// The level's mushroom glow is carried by the file, the build and the editor,
// which rewrites the whole file every 750 ms: a field it drops is a field it
// deletes the moment the level is opened.
function mushroomGlowCarried(): CaseResult[] {
  const tree: LevelTree = { ...fixture(), mushroomGlow: 0.4 };
  const compiled = compileLevel(tree, prefabLibrary()).data.mushroomGlow;
  const scaled = scaleLevelData(tree, PX).mushroomGlow;
  const edited = toTree(modelFromTree(tree)).mushroomGlow;
  const none = toTree(modelFromTree(fixture()));
  return [{
    name: "light bake: the level's mushroom glow survives the build, the scale and the editor round trip; absent stays absent",
    pass: compiled === 0.4 && scaled === 0.4 && edited === 0.4 && !("mushroomGlow" in none),
    detail: `compiled ${compiled}, scaled ${scaled}, editor ${edited}, absent ${"mushroomGlow" in none ? none.mushroomGlow : "absent"}`,
  }];
}

export function lightBakeCases(): CaseResult[] {
  return [...placement(), ...hashing(), ...mushroomGlowCarried(), ...scenery(), ...glowLight(), ...fieldReceivers()];
}
