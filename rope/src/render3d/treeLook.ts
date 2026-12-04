// THE LEVEL'S LOOK, DRAWN FROM ITS NODE TREE (plans/node-tree.md "Rendering").
//
// Every spatial node is one `THREE.Object3D`, parented as the tree is parented,
// so one rule carries everything: a node's children inherit its transform. A
// body node's object is the BODY'S AUTHORED FRAME, a child of the body's own
// visual (`BodyVisual.frame`), which the engine body moves every frame; a rock,
// a model or a lamp under a swinging crate swings with it because it is under
// it, and a rock with no body above it stands where its own pose and its
// parents' put it. That replaces the per-body carrying code, the 3D body (a
// body the sim never saw, kept only as a frame for backdrop rock) and the
// formation-on-a-body lookup with the scene graph.
//
// What is drawn here is the look: formations (rock), decorations grown on
// them, models and lights. What a body's SHAPES draw - debug geometry, belts,
// roots, water - stays with the body's visual (`bodyVisuals.ts`), since it is
// made from what the body collides as.
//
// Every drawn thing answers a pick with its node's id (`pickTagOf`).

import * as THREE from "three";
import { isDepthStandIn } from "./depthPrepass";
import type { ContactPulses } from "../engine/contactPulses";
import type { CollisionObject2D } from "../engine/body";
import { decorationMushroom, mushroomParameters } from "../level/mushroom";
import { objectDepth } from "../level/buildBodies";
import type { DecorationAnchor, DecorationObjectData, LightObjectData } from "../level/levelFormat";
import { formationDataOf, isBodyNode, lookNodes, poseOfFrame, type DecorationNode, type Frame3D, type FormationNode, type LevelNode, type ModelNode, type Pose3D } from "../level/nodes";
import {
  decorationFile,
  decorationFrame,
  decorationLayerFile,
  grownRequest,
  growsItself,
  isMaterialLayer,
  isProcedural,
  isTextureLayer,
  type DecorationFrame,
} from "../formation/decoration";
import type { GrowRequest, GrowResult } from "../foliage/grow";
import { decodedFile, loadExportFile, loadModelFile, mountExport } from "./exportFiles";
import { decodedFormationFile, decorationDelta, formationFile, loadFormationFile, type FormationFile } from "./formations";
import { grownFor, grownNow, growthKey, lastGrown, requestGrowth, rockMeshOf } from "./growth";
import { isWaking } from "./glow";
import type { BakedField } from "./bakedLighting";
import { loadLevelLight, type BakedSunVolume, type LevelLight } from "./levelLight";
import { approximateGlow, approximateGlowCached, type GlowApproximation, type WorldGlow } from "./glowLights";
import { emitterSphereOf, type Emitter } from "./emitterReflection";
import type { BakedLightRef } from "../level/levelFormat";
import { bakedLamp, lampKey } from "../formation/lightBake";
import { DEFAULT_LIGHT_COLOR, DEFAULT_LIGHT_Z, isBakedLight, type DrivenEmission, type LightRig, type MountedLight } from "./lights";
import { materialPaintLayer } from "./materialLayers";
import { modelFile } from "./models";
import { MushroomBounce } from "./mushroomBounce";
import { exposePaintUv, layered, paintLayerTexture, type PaintLayer } from "./paintLayers";
import { proceduralMushroom } from "./proceduralMushroom";
import { orientTo, placeBody3d, threeY } from "./space";

// The flat element a node draws as, which the loaders and the paint layers
// are written against.
function decorationData(n: DecorationNode, formation: string): DecorationObjectData {
  const { type: _t, id, name: _n, children: _c, grouped: _g, locked: _lk, layers: _l, disabled: _d, ...rest } = n;
  return { type: "decoration", id, formation, ...rest } as DecorationObjectData;
}


// A body, or the top-level frame a bodiless node is gathered under: what a
// waking light drives the glow of, and what a mushroom bounces with.
interface Carrier {
  id: string;
  waking: boolean;
  driven: DrivenEmission[];
}

export interface TreeLookOptions {
  // The frame each body node is drawn in (`BodyVisual.frame`), by node id;
  // a body with none (it builds nothing) is drawn where it was authored.
  bodyFrame: (id: string) => THREE.Object3D | null;
  rig?: LightRig;
  shown?: boolean;
  // The level's baked light (`LevelData.bakedLight`): its rocks wear their
  // lightmaps as they land (levelLight.ts).
  bakedLight?: BakedLightRef;
  // How brightly its bouncy mushrooms glow (`mushroomGlowOf` of
  // `LevelData.mushroomGlow`); absent is 1.
  mushroomGlow?: number;
  // The level's focal length, mm (`LevelCameraData.focalLength`): the lens
  // the plants' detail budget is measured with (docs/foliage.md).
  lens?: number;
  // The BAKED lights (`isBakedLight`): absent, the game's way, nothing at all
  // (the bake carries what they light); the editor's, the ids of those a bake
  // lights with (`bakedLightIds`: not those a moving body carries), each a
  // source for the scene's preview pool (`bakedLightSources`) wherever the
  // bake drawn does not already carry it as it is.
  bakedLamps?: ReadonlySet<string>;
}

// A baked light, as the editor previews it: where it stands (its holder, which
// `moveLook` moves) and what it is.
interface BakedLampMount {
  id: string;
  data: LightObjectData;
  holder: THREE.Object3D;
}

// A decoration the game grows (`isGrown`), as mounted: what it grows on, what
// its growth was last asked for, and what of it is drawn now.
interface GrownMount {
  d: DecorationObjectData;
  rock: FormationFile;
  frame: DecorationFrame | undefined;
  inner: THREE.Group;
  carrier: Carrier;
  // The growth asked for last, and the one drawn (with where it was grown).
  asked: string;
  drawn: { key: string; node: THREE.Object3D; at: DecorationAnchor | undefined; glow: GlowPiece } | null;
}

// `glow`: what its preview light stands in for, worked out the first time the
// preview is on (null: it does not glow). The light itself is the scene's
// pool's (glowLights.ts `GlowLightPool`).
type GlowPiece = {
  holder: THREE.Object3D;
  node: THREE.Object3D;
  quiet: boolean;
  glow?: GlowApproximation | null;
  // The body or frame it glows with, whose waking lights drive a quiet
  // piece's emission.
  carrier: Carrier;
  // What the iron ball reflects of it (`emitters`): the sphere, rewritten
  // each call in the world, and its middle, radius and radiance (awake) in
  // the holder's frame.
  emitter?: Emitter | null;
  local?: { position: THREE.Vector3; radius: number; radiance: THREE.Vector3 };
};

// Milliseconds a frame may spend working out glows for the iron ball's
// reflection (`TreeLook.emitters`).
const EMITTER_BUDGET_MS = 1;

// Whether `o` is drawn as far as visibility goes: it and every ancestor shown.
function shownInWorld(o: THREE.Object3D): boolean {
  for (let at: THREE.Object3D | null = o; at; at = at.parent) if (!at.visible) return false;
  return true;
}

export class TreeLook {
  // The world frame every top-level node hangs from.
  readonly root = new THREE.Group();
  // Every spatial node's object, by node id.
  readonly objects = new Map<string, THREE.Object3D>();
  private readonly owned: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly lights: MountedLight[] = [];
  // The holders the look is drawn in, hidden and shown as one (`setShown`).
  private readonly holders: THREE.Object3D[] = [];
  private readonly decorationInner = new Map<string, THREE.Group>();
  // Each model's holder: its depth, tilts and scale (`placeModelHolder`).
  private readonly modelHolders = new Map<string, THREE.Group>();
  private readonly mushrooms: { bounce: MushroomBounce; carrier: string }[] = [];
  private readonly carriers = new Map<string, Carrier>();
  private shown: boolean;
  private disposed = false;
  // The baked light, once loaded (null: none, or not in the store), and the
  // rock materials wearing its maps, for `setBakedLightShown`.
  private readonly lightLoad: Promise<LevelLight | null> | null;
  private light: LevelLight | null = null;
  private readonly lit: { material: THREE.MeshStandardMaterial; map: THREE.Texture }[] = [];
  private bakedLightShown = true;
  // Every decoration and model that has landed, for the glow-light preview
  // (glowLights.ts): its holder, what landed in it, whether a waking light
  // drives its glow (then it has none of its own to preview), and its light
  // while the preview is on (null: it does not glow).
  private readonly glowPieces: GlowPiece[] = [];
  // The decorations the game grows, by id, and each formation's frame in the
  // level (`lookNodes`), which a growth reads (`decorationFrame`).
  private readonly grownMounts = new Map<string, GrownMount>();
  private readonly formationWorlds = new Map<string, Frame3D>();
  private glowLightsShown = false;
  // The baked lights' preview (`bakedLamps: "preview"`), and whether it is on
  // (the editor editing; off in its ▶ Test, which plays as the game does).
  private readonly bakedLamps: BakedLampMount[] = [];
  private lampPreview = false;
  // A file landing after the look was built: what is drawn changed, which the
  // glass shards' collision is built from.
  modelLanded: (() => void) | null = null;

  constructor(
    nodes: readonly LevelNode[],
    private readonly opts: TreeLookOptions,
  ) {
    this.root.name = "tree";
    this.shown = opts.shown ?? true;
    this.lightLoad = opts.bakedLight ? loadLevelLight(opts.bakedLight) : null;
    void this.lightLoad?.then((l) => {
      if (!this.disposed) this.light = l;
    });
    for (const p of lookNodes(nodes)) if (p.node.type === "Formation3D") this.formationWorlds.set(p.node.id, p.world);
    for (const n of nodes) this.build(n, this.root, null);
  }

  // The probe field of the level's baked light, once it has loaded and while
  // it is shown: what `Scene3D` lights the moving things by.
  bakedField(): BakedField | null {
    return this.bakedLightShown ? (this.light?.field ?? null) : null;
  }

  // The sun the bake carries in the air behind the shelters, once loaded and
  // while shown: what the shafts are lit by.
  bakedSun(): BakedSunVolume | null {
    return this.bakedLightShown ? (this.light?.sun ?? null) : null;
  }

  // Whether the bake drawn carries the sun behind the shelters (in its maps
  // and its field), so the live sun is taken off there (shelterSun.ts):
  // whether or not its volume for the shafts loaded.
  bakedSunCarried(): boolean {
    const result = this.light?.result;
    return this.bakedLightShown && !!result && (result.sunOnRock ?? !!result.sun);
  }

  // Show or hide the baked light (the editor's "baked light" toggle), to judge
  // it against the level without it.
  setBakedLightShown(shown: boolean): void {
    if (shown === this.bakedLightShown) return;
    this.bakedLightShown = shown;
    for (const l of this.lit) {
      l.material.lightMap = shown ? l.map : null;
      l.material.needsUpdate = true;
    }
  }

  // The glow-light preview (the editor's "glow lights"): a point light for
  // each glowing decoration and model, derived from its emission
  // (glowLights.ts), to judge the spill without a bake. The lights are the
  // scene's (`GlowLightPool`), handed this look's glows by `glowSources`.
  setGlowLightsShown(shown: boolean): void {
    if (shown === this.glowLightsShown) return;
    this.glowLightsShown = shown;
    if (shown) for (const p of this.glowPieces) this.approximate(p);
  }

  // The baked lights' preview on (editing) or off (▶ Test, as the game).
  setLampPreview(on: boolean): void {
    this.lampPreview = on;
  }

  // Every baked light to preview now, in the world, for the scene's preview
  // pool: none while the preview is off, and none that the bake drawn already
  // carries as it stands (`LightBakeResult.lamps`, `lampKey`), which would
  // light its pool twice. One moved or changed since its bake is previewed
  // where it is now, over the bake's light where it was.
  bakedLightSources(out: WorldGlow[]): void {
    if (!this.lampPreview) return;
    const baked = this.bakedLightShown ? this.light?.result.lamps : undefined;
    for (const l of this.bakedLamps) {
      if (!shownInWorld(l.holder)) continue;
      l.holder.updateWorldMatrix(true, false);
      const at = new THREE.Vector3().setFromMatrixPosition(l.holder.matrixWorld);
      const lamp = bakedLamp(l.id, l.data, at);
      if (baked?.some((b) => b.id === l.id && b.key === lampKey(lamp))) continue;
      out.push({
        position: at,
        glow: { position: new THREE.Vector3(), color: new THREE.Color(l.data.color ?? DEFAULT_LIGHT_COLOR), intensity: lamp.intensity },
        range: lamp.range,
      });
    }
  }

  // Every glowing piece drawn now, in the world, for the preview's lights
  // (none while the preview is off). A piece in a hidden holder - the look
  // hidden, a hidden node - lights nothing, as its own light under the
  // holder did.
  glowSources(out: WorldGlow[]): void {
    if (!this.glowLightsShown) return;
    for (const p of this.glowPieces) {
      if (!p.glow || !shownInWorld(p.holder)) continue;
      p.holder.updateWorldMatrix(true, false);
      out.push({ position: p.glow.position.clone().applyMatrix4(p.holder.matrixWorld), glow: p.glow });
    }
  }

  // Every glowing piece shown now, as the sphere the iron ball reflects
  // (emitterReflection.ts), in the world. Each piece's glow is approximated
  // once, the first time it is asked for; a waking piece's at its authored
  // emission, and reflected as bright as its waking lights have it now (its
  // driven materials' share of their authored emission), dark asleep.
  //
  // Working one out reads every glowing triangle, so a frame starts no more
  // than `EMITTER_BUDGET_MS` of them (a glow not yet worked out is not
  // reflected yet), and a restart finds the ones it built before
  // (`approximateGlowCached`).
  emitters(out: Emitter[]): void {
    out.length = 0;
    const t0 = performance.now();
    for (const p of this.glowPieces) {
      if (p.emitter === undefined) {
        if (performance.now() - t0 > EMITTER_BUDGET_MS) continue;
        p.holder.updateWorldMatrix(true, true);
        const measure = (): GlowApproximation | null => approximateGlowCached(p.node, p.holder);
        const glow = p.quiet ? this.awake(p.carrier, measure) : measure();
        p.emitter = glow ? emitterSphereOf(glow.area, glow.radiance, glow.extent, { position: glow.position.clone(), radius: 0, radiance: new THREE.Vector3() }) : null;
        if (p.emitter) p.local = { position: p.emitter.position.clone(), radius: p.emitter.radius, radiance: p.emitter.radiance.clone() };
      }
      const e = p.emitter;
      const local = p.local;
      if (!e || !local || !shownInWorld(p.holder)) continue;
      const level = p.quiet ? this.wakeLevel(p.carrier) : 1;
      if (!(level > 0)) continue;
      e.position.copy(local.position).applyMatrix4(p.holder.matrixWorld);
      e.radius = local.radius * p.holder.matrixWorld.getMaxScaleOnAxis();
      e.radiance.copy(local.radiance).multiplyScalar(level);
      out.push(e);
    }
  }

  // `measure` with a waking carrier's emission at its authored strength.
  private awake<T>(carrier: Carrier, measure: () => T): T {
    const now = carrier.driven.map((d) => d.material.emissiveIntensity);
    for (const d of carrier.driven) d.material.emissiveIntensity = d.authored;
    try {
      return measure();
    } finally {
      carrier.driven.forEach((d, i) => (d.material.emissiveIntensity = now[i]!));
    }
  }

  // How awake a waking carrier's glow is now: its brightest driven material's
  // share of its authored emission.
  private wakeLevel(carrier: Carrier): number {
    let level = 0;
    for (const d of carrier.driven) if (d.authored > 0) level = Math.max(level, d.material.emissiveIntensity / d.authored);
    return level;
  }

  private addGlowPiece(holder: THREE.Object3D, node: THREE.Object3D, carrier: Carrier): void {
    const p = { holder, node, quiet: carrier.waking, carrier };
    this.glowPieces.push(p);
    if (this.glowLightsShown) this.approximate(p);
  }

  private approximate(p: GlowPiece): void {
    if (p.quiet || p.glow !== undefined) return;
    p.holder.updateWorldMatrix(true, true);
    p.glow = approximateGlow(p.node, p.holder);
  }

  // A rock that has landed wears its lightmap once the bake has loaded.
  private wearBakedLight(node: THREE.Object3D, id: string, formation: string): void {
    void this.lightLoad?.then((light) => {
      if (!light || this.disposed) return;
      light.wear(node, id, formation, (m) => {
        this.ownedMaterials.push(m);
        const material = m as THREE.MeshStandardMaterial;
        this.lit.push({ material, map: material.lightMap! });
        if (!this.bakedLightShown) {
          material.lightMap = null;
          material.needsUpdate = true;
        }
      });
    });
  }

  private carrierFor(n: LevelNode, up: Carrier | null): Carrier | null {
    if (!isBodyNode(n) && up) return up;
    // A body, or a top-level frame: what the latter holds is carried by
    // nothing that moves, and collides with nothing.
    const carrier = { id: n.id, waking: hasWakingLight(n), driven: [] };
    this.carriers.set(n.id, carrier);
    return carrier;
  }

  // What a carrier's waking lights drive (`LightRig`), and taking a node into
  // its look: for a probe, and for whatever mounts a look of its own.
  drivenOf(id: string): readonly DrivenEmission[] {
    return this.carriers.get(id)?.driven ?? [];
  }

  adoptLook(id: string, node: THREE.Object3D): void {
    const carrier = this.carriers.get(id);
    if (carrier) this.adopt(node, carrier);
  }

  private build(n: LevelNode, parent: THREE.Object3D, up: Carrier | null): void {
    if (n.disabled) return;
    const carrier = this.carrierFor(n, up);
    let here: THREE.Object3D | null = null;
    switch (n.type) {
      case "StaticBody2D":
      case "AnimatableBody2D":
      case "RigidBody2D":
      case "Area2D": {
        here = this.opts.bodyFrame(n.id) ?? placed2D(new THREE.Group(), n);
        if (!here.parent) parent.add(here);
        break;
      }
      case "Node2D":
      case "CollisionShape2D":
      case "Anchor2D":
        if (!n.children?.length) return;
        here = placed2D(new THREE.Group(), n);
        parent.add(here);
        break;
      case "Node3D":
        here = placed3D(new THREE.Group(), n);
        parent.add(here);
        break;
      case "Node":
        here = new THREE.Group();
        this.root.add(here);
        break;
      case "Formation3D":
        here = this.mountFormation(n, parent, carrier!);
        break;
      case "Model3D":
        this.mountModel(n, parent, carrier!);
        return;
      case "Light3D":
        this.mountLight(n, parent, carrier!);
        return;
      case "Decoration3D":
        // Drawn by its formation, which it is always the child of.
        return;
      case "Track2D":
        // A track's cart template is drawn only where it was built as a body
        // (the editor's views, `CompileOptions.keepTrackCarts`): in the game
        // it is no body of the level, and its carts draw themselves
        // (`render3d/minecarts.ts`).
        for (const c of n.children ?? []) {
          if (this.opts.bodyFrame(c.id)) this.build(c, parent, up);
        }
        return;
      default:
        // The rest are volumes and marks in the plane: drawn by the 2D
        // overlay, the camera, the fog and the sky, not here.
        return;
    }
    here.name ||= `${n.type}:${n.name}`;
    this.objects.set(n.id, here);
    for (const c of n.children ?? []) this.build(c, here, carrier);
  }

  // The look's emissive materials become this carrier's own copies, driven by
  // its waking lights (`LightRig`), so one lamp's glow lights up nothing else.
  private adopt(node: THREE.Object3D, carrier: Carrier): void {
    if (!carrier.waking) return;
    const copies = new Map<THREE.Material, THREE.MeshStandardMaterial>();
    node.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const own = (m: THREE.Material): THREE.Material => {
        const std = m as THREE.MeshStandardMaterial;
        if (!std.isMeshStandardMaterial || (std.emissive.getHex() === 0 && !std.emissiveMap)) return m;
        let copy = copies.get(m);
        if (!copy) {
          copy = std.clone();
          copy.onBeforeCompile = std.onBeforeCompile;
          copy.customProgramCacheKey = std.customProgramCacheKey;
          copies.set(m, copy);
          this.ownedMaterials.push(copy);
          carrier.driven.push({ material: copy, authored: copy.emissiveIntensity });
        }
        return copy;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(own) : own(mesh.material);
    });
  }

  private land(node: THREE.Object3D, holder: THREE.Object3D, carrier: Carrier, late: boolean): void {
    holder.add(node);
    node.updateWorldMatrix(true, true);
    this.adopt(node, carrier);
    if (late) this.modelLanded?.();
  }

  // A MODEL of the library (render3d/models.ts): placed in the plane at the
  // node's x, y and turn, its depth, tilts and scale on a holder inside, so
  // the tilts are applied before the turn and a model tilted to show its side
  // keeps showing it as its body swings.
  private mountModel(n: ModelNode, parent: THREE.Object3D, carrier: Carrier): void {
    const piece = placed2D(new THREE.Group(), n);
    piece.userData["pickTag"] = n.id;
    piece.name = `model:${n.model}`;
    const holder = placeModelHolder(new THREE.Group(), n);
    piece.add(holder);
    this.modelHolders.set(n.id, holder);
    piece.visible = this.shown;
    parent.add(piece);
    this.holders.push(piece);
    this.objects.set(n.id, piece);
    const params = mushroomParameters(n.model, n.mushroom);
    if (params) {
      const node = proceduralMushroom(params, this.opts.mushroomGlow ?? 1);
      this.ownMushroom(node);
      this.mushrooms.push({ bounce: new MushroomBounce(node, params.stemHeight), carrier: carrier.id });
      this.land(node, holder, carrier, false);
      this.addGlowPiece(holder, node, carrier);
      return;
    }
    const arrive = (loaded: THREE.Object3D | null, late: boolean): void => {
      if (!loaded || this.disposed) return;
      const node = mountExport(loaded);
      this.land(node, holder, carrier, late);
      this.addGlowPiece(holder, node, carrier);
    };
    const ready = decodedFile(modelFile(n.model));
    if (ready !== undefined) arrive(ready, false);
    else void loadModelFile(n.model).then((loaded) => arrive(loaded, true));
  }

  // A FORMATION (docs/formations.md): the rock generated in its own frame,
  // which its pose puts in its parent's. It wears its TEXTURE LAYERS - the
  // decorations under it that grow no mesh - and its other decorations are
  // drawn under it, each moved from where it grew to where its anchor lands on
  // the rock now. A formation inside a scaled prefab instance is drawn at the
  // instance's scale (`placedScale`), its decorations with it.
  private mountFormation(n: FormationNode, parent: THREE.Object3D, carrier: Carrier): THREE.Object3D {
    const holder = placed3D(new THREE.Group(), n);
    holder.name = `formation:${n.id}`;
    holder.userData["pickTag"] = n.id;
    parent.add(holder);
    const scaled = new THREE.Group();
    scaled.scale.setScalar(n.placedScale ?? 1);
    holder.add(scaled);
    scaled.visible = this.shown;
    this.holders.push(scaled);
    const f = formationDataOf(n);
    const decorations = (n.children ?? []).filter((c): c is DecorationNode => c.type === "Decoration3D" && !c.disabled).map((c) => decorationData(c, n.id));
    const which = formationFile(f);
    if (which) {
      // Material layers first, then the grown texture-only mosses over them,
      // each in tree order: dirt under moss however they were painted.
      const mine = decorations.filter(isTextureLayer);
      const layers: PaintLayer[] = [
        ...mine.filter(isMaterialLayer).flatMap((o) => materialPaintLayer(o) ?? []),
        ...mine.filter((o) => !isMaterialLayer(o) && !!o.built).map((o) => ({ texture: paintLayerTexture(decorationLayerFile(o.built!.hash)), tag: o.id })),
      ];
      const arrive = (loaded: THREE.Object3D | null, late: boolean): void => {
        if (!loaded || this.disposed) return;
        const node = mountExport(loaded);
        if (layers.length) this.wearLayers(node, layers, which.baked);
        this.land(node, scaled, carrier, late);
        if (f.built) this.wearBakedLight(node, n.id, f.built.hash);
      };
      const ready = decodedFormationFile(which);
      if (ready !== undefined) arrive(ready, false);
      else void loadFormationFile(which).then((loaded) => arrive(loaded, true));
    }
    for (const d of decorations) {
      if (isProcedural(d.kind)) {
        this.mountProceduralDecoration(d, scaled, carrier);
        continue;
      }
      // An ivy from before 2026-11-30 whose strokes the editor has not yet
      // carried into the level is drawn from its old export below.
      if (growsItself(d) && which) {
        this.mountGrownDecoration(d, n.id, which, scaled, carrier);
        continue;
      }
      if (!d.built || isTextureLayer(d)) continue;
      const piece = new THREE.Group();
      piece.name = `decoration:${d.id}`;
      piece.userData["pickTag"] = d.id;
      const inner = new THREE.Group();
      inner.matrixAutoUpdate = false;
      inner.matrix.copy(decorationDelta(d));
      piece.add(inner);
      scaled.add(piece);
      this.decorationInner.set(d.id, inner);
      this.objects.set(d.id, piece);
      const file = decorationFile(d.built.hash);
      const arrive = (loaded: THREE.Object3D | null, late: boolean): void => {
        if (!loaded || this.disposed) return;
        const node = mountExport(loaded);
        this.land(node, inner, carrier, late);
        this.addGlowPiece(inner, node, carrier);
      };
      const ready = decodedFile(file);
      if (ready !== undefined) arrive(ready, false);
      else void loadExportFile(file, 0, `decoration ${d.id}`).then((loaded) => arrive(loaded, true));
    }
    return holder;
  }

  // A BOUNCY-LOOK MUSHROOM on its rock (decoration kind `bouncy`): the bouncy
  // mushroom's own mesh, built here from its proportions as `mountModel`
  // builds one, at the level's glow, stood where the decoration stands
  // (`decorationDelta`). It has no contact to answer, so no bounce.
  private mountProceduralDecoration(d: DecorationObjectData, scaled: THREE.Object3D, carrier: Carrier): void {
    const piece = new THREE.Group();
    piece.name = `decoration:${d.id}`;
    piece.userData["pickTag"] = d.id;
    const inner = new THREE.Group();
    inner.matrixAutoUpdate = false;
    inner.matrix.copy(decorationDelta(d));
    piece.add(inner);
    scaled.add(piece);
    this.decorationInner.set(d.id, inner);
    this.objects.set(d.id, piece);
    const node = proceduralMushroom(decorationMushroom(d.settings), this.opts.mushroomGlow ?? 1);
    this.ownMushroom(node);
    this.land(node, inner, carrier, false);
    this.addGlowPiece(inner, node, carrier);
  }

  // A decoration the game GROWS (docs/foliage.md): grown in a worker on the
  // rock this look draws, once the rock has landed, from its settings, its
  // place or its strokes (`requestGrowth`). One already grown with the same
  // request is drawn at once; while a changed one grows, the last growth of
  // the same decoration stands in, so an edit never blinks it out.
  private mountGrownDecoration(d: DecorationObjectData, formation: string, rock: FormationFile, scaled: THREE.Object3D, carrier: Carrier): void {
    const piece = new THREE.Group();
    piece.name = `decoration:${d.id}`;
    piece.userData["pickTag"] = d.id;
    const inner = new THREE.Group();
    inner.matrixAutoUpdate = false;
    piece.add(inner);
    scaled.add(piece);
    this.decorationInner.set(d.id, inner);
    this.objects.set(d.id, piece);
    const m: GrownMount = { d, rock, frame: decorationFrame(this.formationWorlds.get(formation)), inner, carrier, asked: "", drawn: null };
    this.grownMounts.set(d.id, m);
    this.regrow(m);
  }

  // Ask for the growth `m` stands for now, and draw it (or the nearest thing
  // to it already grown) as soon as there is one. The request is the light
  // bake's too (`grownRequest`).
  private regrow(m: GrownMount): void {
    const request = grownRequest(m.d, this.opts.lens);
    const key = growthKey(m.rock.file, m.frame, request);
    if (key === m.asked) return;
    m.asked = key;
    const now = grownNow(key);
    if (now !== undefined) {
      if (now) this.drawGrowth(m, key, now, request.at);
      return;
    }
    const last = lastGrown(m.d.id);
    if (last && !m.drawn) this.drawGrowth(m, last.key, last.result, (JSON.parse(last.key) as [string, unknown, GrowRequest])[2].at);
    const ask = (loaded: THREE.Object3D | null): void => {
      if (!loaded || this.disposed) return;
      void requestGrowth({ id: m.d.id, rockKey: m.rock.file, rock: () => rockMeshOf(loaded), ...(m.frame ? { frame: m.frame } : {}), request }).then((r) => {
        if (r && !this.disposed && m.asked === key && this.grownMounts.get(m.d.id) === m) this.drawGrowth(m, key, r, request.at);
      });
    };
    const ready = decodedFormationFile(m.rock);
    if (ready !== undefined) ask(ready);
    else void loadFormationFile(m.rock).then(ask);
  }

  private drawGrowth(m: GrownMount, key: string, result: GrowResult, at: DecorationAnchor | undefined): void {
    if (m.drawn?.key === key) return;
    const late = m.drawn !== null;
    if (m.drawn) {
      m.drawn.node.removeFromParent();
      const i = this.glowPieces.indexOf(m.drawn.glow);
      if (i >= 0) this.glowPieces.splice(i, 1);
    }
    const node = mountExport(grownFor(key, result, `${m.d.kind} ${m.d.id}`));
    m.inner.matrix.copy(decorationDelta(m.d, at));
    m.inner.matrixWorldNeedsUpdate = true;
    this.land(node, m.inner, m.carrier, late);
    const glow: GlowPiece = { holder: m.inner, node, quiet: m.carrier.waking, carrier: m.carrier };
    this.glowPieces.push(glow);
    if (this.glowLightsShown) this.approximate(glow);
    m.drawn = { key, node, at, glow };
  }

  // What a built mushroom's meshes own, freed with the look.
  private ownMushroom(node: THREE.Object3D): void {
    node.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        this.owned.push(child.geometry);
        this.ownedMaterials.push(child.material as THREE.Material);
        // ...and the shadow material its meshes share (proceduralMushroom.ts).
        const shadow = child.customDistanceMaterial;
        if (shadow && !this.ownedMaterials.includes(shadow)) this.ownedMaterials.push(shadow);
      }
    });
  }

  // A rock's materials, each a copy with the layers over its colour, on every
  // mesh that has the paint UV (a rock generated before it shows none).
  private wearLayers(node: THREE.Object3D, layers: readonly PaintLayer[], baked: boolean): void {
    const copies = new Map<THREE.Material, THREE.Material>();
    node.traverse((o) => {
      const mesh = o as THREE.Mesh;
      // A depth stand-in keeps the one shared depth-only program: layers on
      // it would sample their maps in the prepass for nothing.
      if (!mesh.isMesh || isDepthStandIn(o) || Array.isArray(mesh.material) || !exposePaintUv(mesh.geometry, baked)) return;
      let copy = copies.get(mesh.material);
      if (!copy) {
        copy = layered(mesh.material, layers);
        copies.set(mesh.material, copy);
        this.ownedMaterials.push(copy);
      }
      mesh.material = copy;
    });
  }

  // A LIGHT: hung on its parent's object at its own placement, so it rides
  // whatever its parent rides. The rig spends its budgets in the order lights
  // are added, which is the tree's.
  private mountLight(n: LevelNode & { type: "Light3D" }, parent: THREE.Object3D, carrier: Carrier): void {
    const { type: _t, id: _id, name: _n, children: _c, grouped: _g, locked: _lk, layers: _l, disabled: _d, ...rest } = n;
    const data = { type: "light", ...rest } as LightObjectData;
    // A BAKED light builds no light: in the game the bake carries it; in the
    // editor it is a source for the preview pool, standing where the rig
    // would have hung it.
    if (isBakedLight(data)) {
      if (!this.opts.bakedLamps?.has(n.id)) return;
      const holder = new THREE.Object3D();
      holder.position.set(n.x ?? 0, threeY(n.y ?? 0), objectDepth(n.z, DEFAULT_LIGHT_Z));
      holder.rotation.z = -(n.rot ?? 0);
      parent.add(holder);
      this.bakedLamps.push({ id: n.id, data, holder });
      this.objects.set(n.id, holder);
      return;
    }
    if (!this.opts.rig) return;
    const mounted = this.opts.rig.add(
      parent,
      data,
      { x: n.x ?? 0, y: n.y ?? 0, rot: n.rot ?? 0, z: objectDepth(n.z, DEFAULT_LIGHT_Z) },
      // Only a waking light reads it; an always-on light leaves the emission
      // as authored.
      carrier.driven,
    );
    if (mounted) {
      this.lights.push(mounted);
      // Its holder is where it stands, which `moveLook` moves.
      this.objects.set(n.id, mounted.holder);
    }
  }

  // Move the rocks and models already mounted to where `placements` has them,
  // without rebuilding anything: what a drag of one writes every frame (the
  // editor's `sceneKeyOf` keeps where they stand out of what rebuilds). Each
  // is set absolutely - in the world, or in the frame of the body that carries
  // it - against its parent's matrix as drawn NOW, so a parent moved earlier
  // in the same call (placements come in tree order) hands its children the
  // frame it has now, and a body's frame, drawn where the body was at the
  // build, is compensated for rather than assumed.
  moveLook(placements: readonly LookPlacement[]): void {
    for (const p of placements) {
      const obj = this.objects.get(p.id);
      if (!obj?.parent) continue;
      // A body's object is its frame, or the group drawn where it was
      // authored when it built none (`build`).
      const ref = p.body ? this.objects.get(p.body) : this.root;
      if (!ref) continue;
      placeBody3d(scratchObject, poseOfFrame(p.frame));
      // A lamp's depth is its own field, off its frame (`mountLight`).
      if (p.light) scratchObject.translateZ(objectDepth(p.light.z, DEFAULT_LIGHT_Z));
      scratchObject.updateMatrix();
      ref.updateWorldMatrix(true, false);
      scratchTarget.multiplyMatrices(ref.matrixWorld, scratchObject.matrix);
      obj.parent.updateWorldMatrix(true, false);
      scratchLocal.copy(obj.parent.matrixWorld).invert().multiply(scratchTarget);
      scratchLocal.decompose(obj.position, obj.quaternion, obj.scale);
      const holder = this.modelHolders.get(p.id);
      if (holder && p.model) placeModelHolder(holder, p.model);
    }
  }

  // Move the decorations already mounted to where `nodes` has them, without
  // rebuilding anything: what a drag of one along its rock writes every frame.
  moveDecorations(nodes: readonly LevelNode[]): void {
    const visit = (list: readonly LevelNode[], formation: string): void => {
      for (const n of list) {
        if (n.type === "Decoration3D") {
          const inner = this.decorationInner.get(n.id);
          const grown = this.grownMounts.get(n.id);
          if (grown) {
            // Carried along at once by its turn and size about where its
            // drawn growth stands, and grown again where it stands now.
            grown.d = decorationData(n, formation);
            if (grown.drawn) {
              grown.inner.matrix.copy(decorationDelta(grown.d, grown.drawn.at));
              grown.inner.matrixWorldNeedsUpdate = true;
            }
            this.regrow(grown);
          } else if (inner) {
            inner.matrix.copy(decorationDelta(decorationData(n, formation)));
            inner.matrixWorldNeedsUpdate = true;
          }
        }
        if (n.children) visit(n.children, n.type === "Formation3D" ? n.id : formation);
      }
    };
    visit(nodes, "");
  }

  // Show or hide the look (`Scene3D.setSceneShown`).
  setShown(shown: boolean): void {
    this.shown = shown;
    for (const h of this.holders) h.visible = shown;
  }

  // Mushrooms bounce with the body that carries them, when it is struck.
  sync(alpha: number, pulses: ContactPulses | undefined, bodyOf: (id: string) => CollisionObject2D | null): void {
    if (!pulses) return;
    for (const m of this.mushrooms) {
      const body = bodyOf(m.carrier);
      if (body) m.bounce.sync(body, pulses, alpha);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const l of this.lights) this.opts.rig?.drop(l);
    this.lights.length = 0;
    for (const g of this.owned) g.dispose();
    this.owned.length = 0;
    for (const m of this.ownedMaterials) m.dispose();
    this.ownedMaterials.length = 0;
    this.lit.length = 0;
    this.glowPieces.length = 0;
    this.holders.length = 0;
    this.mushrooms.length = 0;
    this.objects.clear();
    this.decorationInner.clear();
    this.grownMounts.clear();
    this.modelHolders.clear();
    this.root.removeFromParent();
    this.root.clear();
  }
}

// Does a waking light hang on this carrier (not counting one inside a body
// below it, which is that body's)?
function hasWakingLight(n: LevelNode): boolean {
  for (const c of n.children ?? []) {
    if (c.disabled || isBodyNode(c)) continue;
    if (c.type === "Light3D" && isWaking(c as unknown as LightObjectData)) return true;
    if (hasWakingLight(c)) return true;
  }
  return false;
}

// Where a rock, a model or a lamp stands, for `TreeLook.moveLook`: its frame
// in the world, or in the frame of `body` when that body's drawn pose is not
// its authored one (a pivot hangs, a mover turns); a model's own depth, tilts
// and scale, which its holder carries; and a lamp's own depth.
export interface LookPlacement {
  id: string;
  frame: Frame3D;
  body: string | null;
  model?: ModelHolderPose;
  light?: { z?: number };
}

interface ModelHolderPose {
  z?: number;
  rotX?: number;
  rotY?: number;
  scale?: number;
}

const scratchObject = new THREE.Object3D();
const scratchTarget = new THREE.Matrix4();
const scratchLocal = new THREE.Matrix4();

// A model's holder, inside its piece: its depth, its tilts (Ry * Rx: about the
// screen's horizontal axis first, then its vertical) and its scale.
function placeModelHolder<T extends THREE.Object3D>(holder: T, n: ModelHolderPose): T {
  holder.position.set(0, 0, objectDepth(n.z, 0));
  holder.rotation.set(n.rotX ?? 0, n.rotY ?? 0, 0, "YXZ");
  holder.scale.setScalar(n.scale ?? 1);
  return holder;
}

// A node's place in the plane, in three's axes.
function placed2D<T extends THREE.Object3D>(o: T, p: { x?: number; y?: number; rot?: number }): T {
  o.position.set(p.x ?? 0, threeY(p.y ?? 0), 0);
  orientTo(o, p.rot ?? 0);
  return o;
}

// ...and in the scene: depth and tilt too (`placeBody3d`'s convention).
function placed3D<T extends THREE.Object3D>(o: T, p: Pose3D): T {
  placeBody3d(o, { x: p.x ?? 0, y: p.y ?? 0, rot: p.rot ?? 0, z: p.z, tilt: p.tilt });
  return o;
}
