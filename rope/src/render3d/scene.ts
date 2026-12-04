// `Scene3D` - the WebGL half of the renderer. It owns a renderer, a scene, a
// camera, the lighting, and one visual per body; it consumes exactly the same
// interpolated state the 2D renderer does, and it never touches the sim.
//
// TWO CANVASES, ONE CAMERA. The WebGL canvas sits under the existing 2D one,
// which clears transparent and keeps everything that is genuinely 2D: the debug
// overlay, the aim reticle, the area glyphs, the FPS counter, and in the editor
// the collision outlines and handles. Both are driven from the same `Camera`
// through `space.ts`, so an outline drawn on the top canvas lands pixel-exact on
// the geometry it describes underneath (asserted by `cli render3d`, not eyeballed).
//
// NO MODULE-GLOBAL STATE. Two of these exist at once - the game page and the
// editor - so everything mutable lives on the instance. `playerRig.ts` is the
// anti-pattern this is written against. What IS shared is the material cache in
// `assets.ts`, which is immutable once built and belongs to no scene.

import * as THREE from "three";
import { Vec2 } from "../engine/vec2";
import type { CollisionObject2D } from "../engine/body";
import { RigidBody2D, VineLink } from "../engine/body";
import type { MineTrack, TrackExit } from "../level/tracks";
import { CartLooks } from "./minecarts";
import { BallHook } from "../classes/ballHook";
import { BallPlayer } from "../classes/ballPlayer";
import type { World } from "../engine/world";
import type { SceneChain } from "../level/chains";
import type { TieChain } from "../engine/ties";
import type { VineCord } from "../level/vines";
import { mushroomGlowOf } from "../level/mushroom";
import { RopeVineClamp } from "../lib/vineClamp";
import type { LevelVisualSource } from "../level/buildBodies";
import type { EnvironmentData, FogRegionData, LevelBodyData } from "../level/levelFormat";
import type { LevelNode } from "../level/nodes";
import { TreeLook, type LookPlacement } from "./treeLook";
import type { Camera } from "../render/camera";
import { GpuTimer } from "../render/gpuTimer";
import { BodyVisual, pickTagOf, surfaceOf } from "./bodyVisuals";
import { useBakedLighting } from "./bakedLighting";
import { useShelterSun } from "./shelterSun";
import { BallVisual } from "./ballVisual";
import { ChainLayer } from "./chainVisual";
import { LevelScene } from "./levelScene";
import type { ChainRetract } from "../render/chainRetract";
import type { ChainSnap } from "../render/chainSnap";
import type { GlassShards } from "../render/glassShards";
import { ShardLayer } from "./shardVisual";
import { LeafShedLayer } from "./leafShedVisual";
import type { LeafShed } from "../render/leafShed";
import { VineSlimeLayer } from "./vineSlimeVisual";
import type { VineSlime } from "../render/vineSlime";
import { bakeGlassWear } from "./glassWear";
import { BALL_GLOW, BALL_GLOW_INTENSITY, BALL_GLOW_RANGE, glassWearShown } from "./glassMaterial";
import { configureRenderer, Environment } from "./environment";
import {
  ANCHOR_Z,
  applyPose,
  CAMERA_FAR,
  FOV_Y_DEG,
  lensOf,
  NO_ORBIT,
  placeAt,
  POINT_VIEW_HALF_HEIGHT,
  syncCamera,
  threeY,
  VIEW_ASPECT,
  type CameraOrbit,
  type ViewCamera,
  type ViewPose,
  type ViewProjection,
} from "./space";
import { glassProbeFar, ReflectionProbe } from "./reflectionProbe";
import { setEmitters, type Emitter } from "./emitterReflection";
import { PlanarReflection } from "./planarReflection";
import { BAKED_LIGHT_PREVIEW_LIGHTS, GlowLightPool, type WorldGlow } from "./glowLights";
import { bakedLightIds } from "../formation/lightBake";
import type { DepthOfFieldLevel } from "../render/settings";
import { DepthOfField } from "./depthOfField";
import { isDepthStandIn, PREPASS_LAYER } from "./depthPrepass";
import { FrameTarget } from "./frameTarget";
import { frameSource } from "./frameCopy";
import { bodyTriangles, type ShardCollision } from "./shardCollision";
import { LightShafts } from "./lightShafts";
import { updateWater, waterTextures } from "./water";
import { WaterSplashes, type FoamSurface, type StillSurface } from "./stillWater";
import { beltRenderTime } from "../render/beltTread";

// The sim's fixed step (docs/physics-foundations.md): what a leaving
// minecart's bend is timed by and its wheels are interpolated over.
const SIM_STEP = 1 / 60;

// What the 3D renderer needs of a level. Deliberately structural rather than
// `Level | BallLevel`: the editor drives one of these from a model that is
// neither, and a scene that names a concrete level class would have to grow a
// branch per host.
export interface Scene3DLevel {
  readonly world: World;
  readonly sceneChains: readonly SceneChain[];
  // The tied chains (`engine/ties.ts`). Absent = a host with none, which is
  // the editor's preview and every host that predates them.
  readonly tieChains?: readonly TieChain[];
  // The vines to draw, as cords rather than as `Vine`s: the editor draws them
  // too and has no links to read, so what it hands over is the rest pose (see
  // `VineCord`). Absent = a level with no vines, which is every level and every
  // host that predates them.
  readonly vines?: readonly VineCord[];
  readonly visualSource: LevelVisualSource;
  // The ball & chain avatar, when this level has one. Its sphere, its mounting
  // loop and its chain are drawn by their own modules; a grapple level has none
  // and stays on the 2D path for the avatar (see "Explicitly out of scope").
  readonly ball?: BallPlayer;
  // How many steps the sim has taken, which is the clock a conveyor's tread
  // runs on (`beltRenderTime`). Absent = a host with no running sim (the
  // editor's preview), whose belts stand still.
  readonly frame?: number;
  // The minecart tracks and their carts (`level/tracks.ts`). Absent = none.
  readonly tracks?: readonly MineTrack[];
}

// Bodies the 3D scene deliberately does not extrude, because something else
// draws them: the ball and its hook (drawn by `ballVisual`/`chainVisual` as a
// cast-iron sphere and a manacle, not as an extruded disc), and a vine's links.
//
// A vine link is the one of these that is not an avatar, and it is here for the
// plainest reason of all: a link's circle is its GRAB radius, several times the
// gauge a vine is drawn at, and a vine is one cord rather than twenty beads.
// Extruded like scenery it draws as a stack of brown spheres with the cord
// painted down the middle of them. `drawVines` on the 2D overlay is what draws a
// vine in both render modes, exactly as the rope is.
// A host with no vines at all, so `sync` takes one list rather than a branch.
const NO_VINES: readonly VineCord[] = [];

// The cords the vine layer draws: the level's vines, and every authored chain
// drawn as rope (`SceneChain.ropeCord`), which is drawn exactly as a rope vine
// is. A level with no rope-look chain hands its vines straight over.
function cordsOf(level: Scene3DLevel): readonly VineCord[] {
  const vines = level.vines ?? NO_VINES;
  let ropes: VineCord[] | null = null;
  for (const chain of level.sceneChains) {
    const cord = chain.ropeCord();
    if (cord) (ropes ??= []).push(cord);
  }
  return ropes ? [...vines, ...ropes] : vines;
}

function drawnElsewhere(body: CollisionObject2D): boolean {
  return (
    body instanceof BallPlayer ||
    body instanceof BallHook ||
    body instanceof VineLink ||
    // A minecart is drawn as its track's template, and carried round the bend
    // when it leaves (`CartLooks`).
    (body instanceof RigidBody2D && body.track !== null)
  );
}

export interface Scene3DOptions {
  // Report shader compile/link failures where a harness can see them, and keep
  // the drawing buffer readable after a frame (see the constructor). `shotMain`
  // is the only caller: the game wants neither, and `preserveDrawingBuffer`
  // costs real frame time.
  diagnostics?: boolean;
  // The level editor's scene. Two things follow, both about lights:
  // - the BAKED lights (`isBakedLight`) are previewed live, by a fixed pool
  //   of its own (`lampPool`), while editing, where the bake drawn does not
  //   carry them; the game draws nothing for them;
  // - each level's rig holds its live lights' counts at a multiple of
  //   `LIGHT_RESERVE_STEP` with dark ones (`LightRig.reserve`), so placing a
  //   lamp does not change the number of point or spot lights three keys
  //   every lit program by. Every light added did, and relinked the whole
  //   scene: ~6.6 s frozen per lamp on `ball` (2026-11-30, 111 programs).
  editor?: boolean;
}

// A raycast hit with the depth `pick` sorts by: metres along the view axis of
// the camera that cast it, which is the quantity the depth buffer ordered the
// drawn objects by.
export type SceneHit = THREE.Intersection & { depth: number };

// How far outside a fat line (`Line2`, the editor's guides) a pointer may land
// and still hit it, in viewport pixels, added to the line's own width. About
// seven pixels either side of a 1.5 px outline, the band the overlay picks a
// chain by (`CHAIN_HIT_PX`): a hairline that has to be hit exactly is not
// something a hand can click.
const LINE_PICK_PX = 12;

// How far past the water's edge on screen the mirror is drawn, in normalised
// device coordinates: the ripples push a lookup up to ~0.02 of the screen
// (stillWater.ts, slope x 0.11 x DISTORTION) and the taps a little more.
const MIRROR_WINDOW_PAD = 0.05;
// Where the mirror's texel grid is held still in the world (see
// `PlanarReflection.capture`): on the play plane, the depth of the ball and
// of what it swings on, so their reflections are the ones that never slide.
const MIRROR_ANCHOR = new THREE.Vector3(0, 0, 0);

// Whether `obj` is drawn: it and every ancestor visible.
function inEditorLayer(obj: THREE.Object3D, layer: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = obj; o; o = o.parent) if (o === layer) return true;
  return false;
}

function drawn(obj: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = obj; o; o = o.parent) if (!o.visible) return false;
  return true;
}

// Every still water body's surface in one level (the pools the mirror is for).
function* stillSurfacesOf(slot: LevelScene): Iterable<StillSurface> {
  for (const visual of slot.bodies.values()) if (visual.stillSurface) yield visual.stillSurface;
}

export class Scene3D {
  readonly scene = new THREE.Scene();
  // What the editor draws into the scene for itself - the Visuals workspace's
  // guides (collision outlines, light icons, handles, drafts). It lives here
  // rather than being added to `scene` by the host so that it survives
  // `setLevel` (every model revision rebuilds the level, and the guides are
  // rebuilt on their own schedule), so that `pick` answers for it in the same
  // nearest-first list as the models, and so that `setHighlight` can leave it
  // out: a guide is furniture, never a surface.
  readonly editorLayer = new THREE.Group();
  // The two lenses (see `ViewProjection`). Both exist for the whole life of the
  // scene rather than one being rebuilt on a toggle: a camera is a transform and
  // a frustum, both rewritten from the 2D camera every frame, so keeping the
  // pair costs nothing and leaves the gizmo something stable to be attached to.
  private readonly perspective = new THREE.PerspectiveCamera(FOV_Y_DEG, VIEW_ASPECT, 0.1, CAMERA_FAR);
  private readonly orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, CAMERA_FAR);
  // The level being drawn (see levelScene.ts): its visuals, its lights and
  // vines, under a group of its own. Null until the first
  // level is shown.
  private current: LevelScene | null = null;
  // Levels taken down for good, still built: each is disposed at the end of
  // the next frame drawn, once the level that replaced it has taken its
  // programs over (see `retire`).
  private readonly retiring: LevelScene[] = [];
  // The game never touches this: it is played through the perspective camera the
  // levels are framed against, and only the editor offers the other.
  private projection: ViewProjection = "perspective";
  // A camera the host places itself (the Visuals workspace), or null for the
  // camera derived from the 2D one, which is every host but that one.
  private viewPose: ViewPose | null = null;
  // The sim-frame point the view is centred on when a pose is set: where the
  // sun's shadow frustum and the light budget's "nearest the view" are
  // measured from. Rewritten in place, so a frame allocates nothing for it.
  private readonly poseCentre = { x: 0, y: 0 };
  private readonly renderer: THREE.WebGLRenderer;
  private env: Environment;
  // What the current `Environment` was built from. The editor rebuilds the whole
  // scene on every model revision - every drag - and an environment is the one
  // part of it whose construction is not free: PMREM convolves the generated sky
  // into a mip chain on the GPU. The lights and the fog are cheap; the
  // convolution is not, and nothing about dragging a wall changes it.
  private envKey: string | null = null;
  private fogShown = true;
  // Whether the pieces' debug geometry is drawn (`setDebugShown`). Held here
  // rather than only on the visuals, because a rebuild makes new ones.
  private debugShown = true;
  // Whether the water is drawn (`setWaterShown`), applied to every visual as
  // it is built.
  private waterShown = true;
  // Whether the roots are grown and drawn (`setRootsShown`), handed to every
  // visual as it is built.
  private rootsShown = true;
  // Whether the bodies' look is drawn (`setSceneShown`), applied to every
  // visual as it is built.
  private sceneShown = true;
  private bakedLightShown = true;
  private glowLightsShown = false;
  // The glow-light preview's lights while it is on, in the scene, given to
  // the shown level's glowing pieces every frame (glowLights.ts
  // `GlowLightPool`, which says why they are a pool), and scratch for them.
  private glowPool: GlowLightPool | null = null;
  private readonly glowSources: WorldGlow[] = [];
  // The editor's (`Scene3DOptions.editor`): the baked lights' preview pool,
  // in the scene for the scene's whole life so the light count never moves
  // with them, and scratch for its sources.
  private readonly editor: boolean;
  private readonly lampPool: GlowLightPool | null = null;
  private readonly lampSources: WorldGlow[] = [];
  // Whether EVERY piece's debug geometry is drawn, switched on or not
  // (`setAllDebugShown`). Held here for the same reason.
  private allDebugShown = false;
  // Whether every waking light is held awake (`setGlowPreview`), applied to
  // each level's lights as it is shown.
  private glowPreview = false;
  // Wall-clock seconds, or a PINNED value. The flicker and the water read it,
  // and only
  // a headless grab pins it: a screenshot whose lighting depends on when it was
  // taken is evidence of nothing, which is the same reason the SVG snapshot
  // pins the force areas' arrow phase at 0.
  private pinnedClock: number | null = null;
  // What the glass ball's pieces land on (`shardCollision`): its version.
  private shardCollisionVersion = 0;
  // The glass ball's baked surface wear (see glassWear.ts), once one has been
  // drawn.
  private glassWear: THREE.CubeTexture | null = null;
  // The splash and the wake the ball leaves in water (stillWater.ts), foam
  // the pools' and the currents' surfaces draw: render-side, reading where
  // the ball is drawn and never writing back.
  private readonly splashes = new WaterSplashes();
  private chains: ChainLayer;
  // The glass ball's shards, when it has broken (see render/glassShards.ts).
  private readonly shardLayer: ShardLayer;
  // The leaves the cuff knocks loose (see render/leafShed.ts).
  private readonly leafLayer: LeafShedLayer;
  // ...and the slime it flings off a vine (see render/vineSlime.ts).
  private readonly slimeLayer: VineSlimeLayer;
  private probe: THREE.Mesh | null = null;
  // Picking and highlighting (editor only; the game never clicks the scene).
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly forward = new THREE.Vector3();
  // What each highlighted tag is painted with, and the materials the meshes
  // under it were wearing before. The set is diffed rather than rebuilt, so a
  // prop that arrives after the selection was made is picked up on the next
  // frame with no bookkeeping at the call site.
  private highlight: ReadonlyMap<unknown, string> = new Map();
  // The colour a mesh is currently painted, and what it was wearing before. The
  // colour is kept because it CHANGES without the set changing: picking an object
  // out of the body that was selected repaints the same meshes from "part of the
  // selected body" to "the selection", and a diff on membership alone leaves them
  // saying the first of those.
  private readonly highlighted = new Map<
    THREE.Mesh,
    { color: string; material: THREE.Material | THREE.Material[] }
  >();
  // Clones this scene made and must free, keyed by colour and source material.
  private readonly highlightMaterials = new Map<string, THREE.Material>();
  // Frame counter used to spot bodies that have left the world (see `render`).
  private stamp = 0;
  private viewportRect: { x: number; y: number; w: number; h: number } | null = null;
  private readonly size = new THREE.Vector2();

  // Diagnostics: the shader-error log and the frame readback below cost the game
  // nothing because only `shotMain` asks for them.
  private readonly diagnostics: boolean;
  // The GPU's own clock around the draw (see render/gpuTimer.ts). Always on: an
  // asynchronous query is a couple of GL calls a frame, and it is the only
  // reading that distinguishes a GPU-bound frame from a CPU-bound one.
  private readonly gpuTimer: GpuTimer | null;
  // What the ball reflects: the level around it, from its centre, every frame
  // (see reflectionProbe.ts).
  private readonly reflectionProbe: ReflectionProbe;
  // What a pool mirrors (see planarReflection.ts), and scratch for choosing
  // the pool.
  private readonly poolMirror: PlanarReflection;
  private readonly frustum = new THREE.Frustum();
  private readonly viewProjection = new THREE.Matrix4();
  private readonly poolBox = new THREE.Box3();
  private readonly chosenBox = new THREE.Box3();
  private readonly corner = new THREE.Vector3();
  private readonly clipCorner = new THREE.Vector4();
  private readonly mirrorWindow = new THREE.Vector4();
  private readonly poolHidden: THREE.Object3D[] = [];
  private poolMirrorOn = true;
  // The background blur behind the gameplay plane (see depthOfField.ts).
  private readonly depthOfField: DepthOfField;
  // The spots' lit air (see lightShafts.ts).
  private readonly lightShafts: LightShafts;
  // Where every frame is drawn before the canvas gets it (see frameTarget.ts).
  private readonly frame: FrameTarget;
  private reflectionOn = true;
  // The last `prewarm`'s shadow-pass stand-ins, kept for what they hold: the
  // programs of every caster's shadow variant (see `shadowVariants`).
  private shadowStandIns: THREE.Material[] = [];
  private shadowsOn = true;

  constructor(canvas: HTMLCanvasElement, opts: Scene3DOptions = {}) {
    this.diagnostics = opts.diagnostics === true;
    this.editor = opts.editor === true;
    if (this.editor) {
      this.lampPool = new GlowLightPool(BAKED_LIGHT_PREVIEW_LIGHTS, "baked-light-preview");
      this.scene.add(this.lampPool.root);
    }
    // The depth prepass is laid in the views drawn at size, and in no other
    // pass (depthPrepass.ts `PREPASS_LAYER`).
    this.perspective.layers.enable(PREPASS_LAYER);
    this.orthographic.layers.enable(PREPASS_LAYER);
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      // Antialiased in the frame target every frame is drawn into, which the
      // canvas only receives (see frameTarget.ts).
      antialias: false,
      // The 2D canvas above is transparent, so this one is what the player sees
      // through it; alpha here would let the page background show through the
      // sky instead of the scene's own.
      alpha: false,
      powerPreference: "high-performance",
      // A frame grab has to read the drawing buffer back after it is drawn -
      // `drawImage` into a filmstrip tile, and the all-black check - and without
      // this the buffer is cleared the moment the frame is composited, so a
      // readback a task later hands back an empty picture that looks exactly
      // like a scene that drew nothing.
      preserveDrawingBuffer: this.diagnostics,
    });
    if (this.diagnostics) this.installShaderErrorReporting();
    this.renderer.setPixelRatio(1); // the canvas is already sized in device pixels
    configureRenderer(this.renderer);
    this.env = new Environment(this.scene, undefined, this.renderer);
    this.envKey = JSON.stringify(null);
    this.chains = new ChainLayer(this.scene);
    this.shardLayer = new ShardLayer(this.scene);
    this.leafLayer = new LeafShedLayer(this.scene);
    this.slimeLayer = new VineSlimeLayer(this.scene);
    this.editorLayer.name = "editor-layer";
    this.scene.add(this.editorLayer);
    this.raycaster.params.Line2 = { threshold: LINE_PICK_PX };
    // Null wherever the driver has no timer extension (see GpuTimer); the perf
    // HUD says so rather than plotting a zero.
    this.gpuTimer = GpuTimer.create(this.renderer.getContext());
    this.reflectionProbe = new ReflectionProbe(this.renderer);
    this.poolMirror = new PlanarReflection(this.renderer);
    this.depthOfField = new DepthOfField(this.renderer);
    this.lightShafts = new LightShafts(this.renderer);
    this.frame = new FrameTarget(this.renderer);
  }

  // How much the scenery behind the gameplay plane is blurred, from the next
  // frame on. The plane itself stays in focus at every level.
  setDepthOfField(level: DepthOfFieldLevel): void {
    this.depthOfField.setLevel(level);
  }

  // Off, the ball reflects the scene's environment as it did before the probe:
  // a switch for measuring what the probe costs in a live frame (`?probe=0`),
  // and the editor's "reflections" toggle, which flips it mid-run.
  setReflectionProbe(on: boolean): void {
    if (on === this.reflectionOn) return;
    this.reflectionOn = on;
    if (on) this.reflectionProbe.reset();
    else {
      this.current?.ballVisual?.setReflection(null);
      this.chains.setReflection(null);
      this.shardLayer.setReflection(null);
    }
  }

  // The player's Reflections setting (render/settings.ts): off is the probe
  // off; Low skips a face on a frame that also steps the simulation
  // (`noteSimSteps`), so the frames that already carry a step do not carry
  // the probe's draws too - but never three frames running, so a display at
  // the sim's own rate still renews the cube.
  private reflectionsLow = false;
  private stepsThisFrame = 0;
  private framesSinceFace = 0;
  setReflections(level: "off" | "low" | "high"): void {
    this.reflectionsLow = level === "low";
    this.setReflectionProbe(level !== "off");
  }

  // How many simulation steps the frame about to be drawn ran (see
  // `setReflections`). A host that never says is drawn as one with none.
  noteSimSteps(steps: number): void {
    this.stepsThisFrame = steps;
  }

  private bakedContactShadows = true;
  setBakedContactShadows(on: boolean): void { this.bakedContactShadows = on; }

  // Off, no light casts a shadow, so the shadow pass draws nothing and compiles
  // no depth programs: the editor's "shadows" toggle. Lights keep what they
  // were authored with, so switching back on restores the same shadows.
  // Either way every lit program is recompiled once, on the next frame (three
  // keys them by the shadow count).
  setShadows(on: boolean): void {
    if (on === this.shadowsOn) return;
    this.shadowsOn = on;
    this.env.setShadows(on);
    this.current?.lights.setShadows(on);
  }

  // Off, no pool draws its mirror: a switch for measuring what the pass costs
  // in a live frame (`?mirror=0`, and the shot bench's `benchmirror`).
  setPoolMirror(on: boolean): void {
    this.poolMirrorOn = on;
  }

  // Off, no water is drawn - pools, currents, falls and the scene's water
  // continuing a pool - and no pool draws its mirror: the editor's "water"
  // toggle. The water's shaders are compiled the first time a body of it comes
  // into view, mid-run, and the editor runs no prewarm. The sim's water is
  // untouched: the ball still floats and drags in it.
  setWaterShown(on: boolean): void {
    this.waterShown = on;
    if (this.current) this.applyShown(this.current);
  }

  // Off, no root is grown or drawn: the editor's "roots" toggle. A branched
  // root is regrown on every edit of it (~250 ms on ball.json's, see
  // docs/roots.md), which this skips while one is being drawn and reshaped.
  // The sim's roots are untouched: the hook still bites them.
  setRootsShown(on: boolean): void {
    this.rootsShown = on;
    if (this.current) this.applyShown(this.current);
  }

  // Off, none of the bodies' look is drawn - the models they carry, their
  // formations and the decorations grown on them (`TreeLook.setShown`)
  // - so the collision and what the game draws itself (water, belts, chains,
  // the ball, lights) stand alone: the editor's "scene" toggle. Hidden is
  // unpickable too (`hitsAt`), so a click goes through to what is drawn behind.
  setSceneShown(on: boolean): void {
    this.sceneShown = on;
    if (this.current) this.applyShown(this.current);
  }

  // Off, the level's baked light (its rocks' lightmaps and the probe field,
  // levelLight.ts) is not drawn: the editor's "baked light" toggle, to judge
  // it against the level without it.
  setBakedLightShown(on: boolean): void {
    this.bakedLightShown = on;
    this.current?.look?.setBakedLightShown(on);
  }

  // On, every glowing decoration and model lights its surroundings through a
  // point light derived from its emission (glowLights.ts): the editor's
  // "glow lights", a quick look at the spill without a bake.
  setGlowLightsShown(on: boolean): void {
    this.glowLightsShown = on;
    this.current?.look?.setGlowLightsShown(on);
    if (on && !this.glowPool) {
      this.glowPool = new GlowLightPool();
      this.scene.add(this.glowPool.root);
    } else if (!on && this.glowPool) {
      this.glowPool.dispose();
      this.glowPool = null;
    }
  }

  // The preview's lights to the shown level's glowing pieces in view, nearest
  // the eye first.
  // ...and the baked lights' preview pool to the shown level's baked lights,
  // by the same rule (`TreeLook.bakedLightSources`).
  private assignGlowLights(): void {
    if (!this.glowPool && !this.lampPool) return;
    const camera = this.camera;
    camera.updateMatrixWorld();
    this.glowView.setFromProjectionMatrix(this.glowViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    if (this.glowPool) {
      const sources = this.glowSources;
      sources.length = 0;
      this.current?.look?.glowSources(sources);
      this.glowPool.assign(sources, camera.position, this.glowView);
    }
    if (this.lampPool) {
      const lamps = this.lampSources;
      lamps.length = 0;
      this.current?.look?.bakedLightSources(lamps);
      this.lampPool.assign(lamps, camera.position, this.glowView);
    }
  }
  private readonly glowView = new THREE.Frustum();
  private readonly glowViewProjection = new THREE.Matrix4();

  // Hides every pool's water, for measuring what drawing it costs (the shot
  // bench's `benchpools`).
  setPoolsShown(on: boolean): void {
    for (const surface of this.stillSurfaces()) surface.mesh.visible = on;
  }

  // GPU milliseconds for the most recently retired frame, or null while the
  // first query is still in flight - or for ever, on a context with no timer
  // extension. Read by the perf HUD (see render/perfHud.ts).
  gpuFrameMs(): number | null {
    return this.gpuTimer?.lastMs ?? null;
  }

  // Build the scene for a level and draw it from the next frame on. Called once
  // per level instance (a reset builds a new level, so it builds a new scene):
  // every static extrusion is created here and nothing but transforms is
  // touched per frame. The level it replaces is disposed once this one has
  // been drawn (`retire`).
  setLevel(level: Scene3DLevel): void {
    this.retire(this.show(this.prepare(level)));
  }

  // Build the scene for a level WITHOUT drawing it: what `show` puts up. The
  // editor builds its ▶ Test's scene this way so that its own can be kept.
  prepare(level: Scene3DLevel): LevelScene {
    const slot = new LevelScene(level, lensOf(level.visualSource.data.camera));
    // Before the bodies, which register their lights with the rig as they are
    // built.
    slot.lights.setShadows(this.shadowsOn);
    slot.lights.previewAwake = this.glowPreview;
    // Authored bodies FIRST, and in authored order, because the light budgets
    // are spent in that order: a level whose lamps are drawn in a different
    // order from the one it was authored in is a level whose lamps go out
    // somewhere else every time it loads.
    //
    // A body that built an engine object is registered under it, so the
    // reconciliation below finds it already made rather than building a second,
    // authorless visual for the same body.
    const frames = new Map<string, THREE.Object3D>();
    level.visualSource.built.bodies.forEach((built) => {
      const visual = new BodyVisual(built.body, built, this.allDebugShown, this.rootsShown);
      slot.root.add(visual.root);
      if (built.body) slot.bodies.set(built.body, visual);
      else slot.standing.push(visual);
      for (const segment of built.segments ?? []) slot.segments.set(segment, visual);
      slot.authored.push(visual);
      const node = built.data.node?.id;
      if (node) {
        frames.set(node, visual.frame);
        if (built.body) slot.engineOf.set(node, built.body);
      }
    });
    // The LOOK, from the level's node tree (treeLook.ts): every rock,
    // decoration, model and light under its parent's object, a body's under
    // the body's authored frame, in tree order - which is the order the light
    // budgets are spent in, so a level's lamps go out in the same place every
    // time it loads.
    slot.look = new TreeLook(level.visualSource.data.tree ?? [], {
      bodyFrame: (id) => frames.get(id) ?? null,
      rig: slot.lights,
      shown: this.sceneShown,
      ...(level.visualSource.data.bakedLight ? { bakedLight: level.visualSource.data.bakedLight } : {}),
      mushroomGlow: mushroomGlowOf(level.visualSource.data.mushroomGlow),
      ...(level.visualSource.data.camera?.focalLength !== undefined ? { lens: level.visualSource.data.camera.focalLength } : {}),
      ...(this.editor ? { bakedLamps: bakedLightIds(level.visualSource.data) } : {}),
    });
    slot.look.setBakedLightShown(this.bakedLightShown);
    slot.look.setGlowLightsShown(this.glowLightsShown);
    slot.look.setLampPreview(this.glowPreview);
    // A file landing late changes what is drawn, which the shards collide
    // with (`ShardCollision.bodyMeshes`).
    slot.look.modelLanded = () => {
      if (slot === this.current) this.shardCollisionVersion++;
    };
    slot.root.add(slot.look.root);
    // The minecarts, each drawn as its track's template (`CartLooks`).
    slot.carts = new CartLooks(slot.root, level.visualSource.data.tree ?? [], {
      rig: slot.lights,
      shown: this.sceneShown,
      debug: this.allDebugShown,
      roots: this.rootsShown,
    });
    // Then whatever else the world already holds - the avatar's debris, a
    // sandbox rock spawned before the scene was built.
    for (const body of level.world.bodies) this.ensureBody(slot, body);
    if (level.ball) {
      // The glass ball's surface wear, baked the first time a glass ball is
      // drawn and kept for the page (see glassWear.ts).
      if (level.ball.glass && glassWearShown.value && !this.glassWear) this.glassWear = bakeGlassWear(this.renderer, level.ball.radius);
      slot.ballVisual = new BallVisual(level.ball, this.glassWear);
      slot.root.add(slot.ballVisual.root);
    }
    // The glass ball's glow on the world (see glassMaterial.ts
    // `BALL_GLOW_INTENSITY`): built with EVERY level, a ball in it or not, and
    // only ever turned up or down. three compiles every lit program against
    // the number of lights, so one that came with the glass ball would
    // recompile the scene at the pick, and one that came with any ball would
    // recompile it between the editor's preview (which has one) and a grapple
    // test of the same level (which does not). Dark (and so skipped wherever it
    // is shaded, lightReach.ts) for an iron, broken or absent ball.
    slot.ballGlow = new THREE.PointLight(BALL_GLOW, 0, BALL_GLOW_RANGE, 2);
    slot.ballGlow.name = "ball-glow";
    slot.ballGlow.castShadow = false;
    slot.root.add(slot.ballGlow);
    // The waking lights' pool, sized now that every authored light has been
    // recorded and before `prewarm` compiles against the scene's lights (see
    // `LightRig.buildPool`). A level with no waking light builds none.
    slot.lights.buildPool(slot.root);
    // The editor's: the live lights' counts held at a step, so a lamp placed
    // relinks nothing (`LightRig.reserve`).
    if (this.editor) slot.lights.reserve(slot.root);
    // The vines' tubes, which their first sync builds: here, so that a level
    // prepared ahead of being shown (the editor's ▶ Test) has paid for them.
    slot.vines.sync(cordsOf(level), 1, beltRenderTime(level.frame ?? 0, 1));
    this.applyShown(slot);
    return slot;
  }

  // Draw `slot` from the next frame on, and take down the level drawn until
  // now - built still, and handed back: to be shown again (the editor's own
  // scene, parked for the length of a ▶ Test) or handed to `retire`. Null when
  // nothing else was drawn.
  //
  // What the scene keeps across levels is turned over to the new one: the
  // environment it authored, and the chains, the shards, the splashes and the
  // highlight, which are of the level that was drawn.
  show(slot: LevelScene): LevelScene | null {
    const previous = this.current;
    if (previous === slot) return null;
    const waiting = this.retiring.indexOf(slot);
    if (waiting >= 0) this.retiring.splice(waiting, 1);
    this.clearHighlight();
    previous?.root.removeFromParent();
    this.current = slot;
    this.scene.add(slot.root);
    this.setEnvironment(slot.level.visualSource.data.environment, slot.level.visualSource.data.fogRegions);
    // The switches may have moved while it was down.
    this.applyShown(slot);
    if (!this.reflectionOn) slot.ballVisual?.setReflection(null);
    this.splashes.reset();
    this.chains.clear();
    this.shardLayer.clear();
    this.leafLayer.clear();
    this.slimeLayer.clear();
    this.shardCollisionVersion++;
    return previous;
  }

  // Dispose a level that has been taken down - but not yet. Its materials are
  // what keep its compiled programs alive (three frees a program with the last
  // material using it), and the level drawn now is very often the same level
  // built again: the editor's preview and its ▶ Test, a reset, an edit. So it
  // is held to the end of the next frame drawn, and disposed only after that
  // frame and a compile of the whole scene have given every one of its
  // programs that is still wanted another user (see `render`).
  retire(slot: LevelScene | null): void {
    if (!slot || slot === this.current || this.retiring.includes(slot)) return;
    slot.root.removeFromParent();
    this.retiring.push(slot);
  }

  // The switches every level's visuals obey, applied to one level's: at its
  // build, when it is shown again, and when one of them is flipped.
  private applyShown(slot: LevelScene): void {
    for (const v of slot.authored) v.setDebugForced(this.allDebugShown);
    for (const visuals of [slot.bodies.values(), slot.standing]) {
      for (const v of visuals) {
        v.setDebugShown(this.debugShown);
        v.setWaterShown(this.waterShown);
        v.setRootsShown(this.rootsShown);
      }
    }
    slot.look?.setShown(this.sceneShown);
    slot.lights.setShadows(this.shadowsOn);
    slot.lights.previewAwake = this.glowPreview;
    slot.look?.setLampPreview(this.glowPreview);
  }

  // Hold every waking light at full, served nearest the view's centre, rather
  // than waking it for a ball (`LightRig.previewAwake`). The editor's preview,
  // which has nobody in it to wake anything; its ▶ Test turns it off.
  setGlowPreview(awake: boolean): void {
    this.glowPreview = awake;
    if (this.current) this.current.lights.previewAwake = awake;
    // ...and the baked lights' preview with it: ▶ Test plays as the game,
    // which draws them only through the bake.
    this.current?.look?.setLampPreview(awake);
  }

  // Draw the level's fog, or hide it (`Environment.setFogShown`). The editor
  // authors without it unless asked for, so a distant rock is seen as it is
  // rather than through the haze; its ▶ Test always draws it. Held here rather than only on the
  // environment, because an environment edit builds a new one.
  setFogShown(shown: boolean): void {
    this.fogShown = shown;
    this.env.setFogShown(shown);
  }

  // Draw the pieces' debug geometry, or hide all of it (`BodyVisual.setDebugShown`):
  // the game's G, so the look a level's models and formations give it can be
  // seen without the instruments over it.
  setDebugShown(shown: boolean): void {
    this.debugShown = shown;
    if (this.current) this.applyShown(this.current);
  }

  get debugGeometryShown(): boolean {
    return this.debugShown;
  }

  // Draw every piece's debug geometry, whether the piece switches it on or not
  // (`BodyVisual.setDebugForced`), each with its own settings: the editor's
  // "all debug", which sees the collision under a dressed level without editing
  // a piece's `debug`. Render-side, so the level - and a test's recording of
  // it - is untouched. G still hides it all (`setDebugShown`).
  setAllDebugShown(shown: boolean): void {
    this.allDebugShown = shown;
    if (this.current) this.applyShown(this.current);
  }

  // An edit to the level's debug geometry, made IN PLACE rather than by a
  // rebuild (`BodyVisual.restyleDebug`): `bodies` is the edited level's body
  // list, body for body the one this scene was built from - the caller has
  // established that nothing else this scene draws has changed (the editor's
  // `sceneKeyOf`). Each body rebuilds its debug pieces only if they changed.
  // Returns whether any did; a list of another length rebuilds nothing.
  restyleDebug(bodies: readonly LevelBodyData[]): boolean {
    const authored = this.current?.authored ?? [];
    if (bodies.length !== authored.length) return false;
    let changed = false;
    bodies.forEach((data, i) => {
      if (authored[i]!.restyleDebug(data)) changed = true;
    });
    return changed;
  }

  // Carry the decorations to where `nodes` has them, in place
  // (`TreeLook.moveDecorations`): a decoration dragged along its rock moves
  // what is mounted rather than rebuilding the level (the editor's
  // `sceneKeyOf` leaves where they stand out of what rebuilds).
  moveDecorations(nodes: readonly LevelNode[]): void {
    this.current?.look?.moveDecorations(nodes);
  }

  // ...and the rocks and models (`TreeLook.moveLook`): a rock or a model
  // dragged, turned or set deeper moves what is mounted, by the same rule.
  // What is drawn has moved, which the shards collide with.
  moveLook(placements: readonly LookPlacement[]): void {
    if (!this.current?.look) return;
    this.current.look.moveLook(placements);
    this.shardCollisionVersion++;
  }

  // The waking lights' levels, in authored order, for a probe.
  glowLevels(): number[] {
    return this.current?.lights.glowLevels() ?? [];
  }

  // The environment a level authored, so a host that rebuilds the scene without
  // a level (the editor, between loads) can still light it; and its fog
  // regions, whose air falls back to the environment's (`Environment.setFogRegions`).
  setEnvironment(env: EnvironmentData | undefined, fogRegions?: readonly FogRegionData[]): void {
    const key = JSON.stringify(env ?? null);
    if (key === this.envKey) {
      this.env.setFogRegions(fogRegions);
      return;
    }
    this.envKey = key;
    this.env.dispose();
    this.env = new Environment(this.scene, env, this.renderer, fogRegions);
    this.env.setFogShown(this.fogShown);
    this.env.setShadows(this.shadowsOn);
  }

  // Freeze the flicker clock at `seconds`, or hand it back to the wall clock
  // with null. `cli shot --3d` pins it so the same command twice is the same
  // picture.
  pinClock(seconds: number | null): void {
    this.pinnedClock = seconds;
  }

  // A shader that fails to compile draws NOTHING, so the failure reaches a
  // screenshot as an ordinary-looking scene with one mesh missing, or as a blank
  // page - which is why an entire day of renderer work went by with zero THREE
  // diagnostics seen. Reported through `console.error`, which the page-side
  // buffer (see shot.html) picks up like any other message.
  //
  // WHEN it fires is the part worth knowing. three checks the link status in
  // `onFirstUse`, which runs from `WebGLProgram.getUniforms()` - so neither
  // `compile()` nor `compileAsync()` triggers it, and the first `render()` does,
  // synchronously, whether or not `KHR_parallel_shader_compile` is present. A
  // grab that renders before it sets `shotReady` therefore has the diagnostic in
  // the buffer by then; the link check at the end of `prewarm` below is what
  // widens that from "every material drawn this frame" to "every material in
  // the scene".
  private installShaderErrorReporting(): void {
    this.renderer.debug.checkShaderErrors = true;
    this.renderer.debug.onShaderError = (gl, program, vertexShader, fragmentShader) => {
      const logs = [
        `program: ${gl.getProgramInfoLog(program)?.trim() ?? ""}`,
        `vertex: ${gl.getShaderInfoLog(vertexShader)?.trim() ?? ""}`,
        `fragment: ${gl.getShaderInfoLog(fragmentShader)?.trim() ?? ""}`,
      ].filter((l) => !l.endsWith(": "));
      console.error(`THREE shader error - ${logs.join(" | ")}`);
    };
  }

  // Every cost three defers to FIRST USE, paid here instead - under the loading
  // screen, where a long frame is nobody's problem. Run once per level, after
  // the assets have settled and after a warm frame from the camera the first
  // played frame uses (see `boot` in main.ts). The rule it enforces: nothing
  // is built, compiled or uploaded on a played frame that could have been
  // built here.
  //
  // What three defers, and what pays each one below:
  //
  // - A material's PROGRAM is compiled the first time a mesh wearing it is
  //   drawn inside the frustum. `compile()` over the scene compiles every
  //   material on every object, visible or not, and `compileAsync()` waits for
  //   the driver, in parallel where it can.
  // - ...ONCE PER KIND OF TARGET it is drawn into, because three keys a program
  //   by the target as well as the material (`compilePass`). The frame, the
  //   pool's mirror and the canvas are one kind - flagged as three's XR target,
  //   tone mapped and sRGB encoded in the shader (frameTarget.ts) - and the
  //   ball's probe and the shadow maps are the other: plain linear targets,
  //   drawn into without either. So every material the probe can see has a
  //   second program, compiled here against the probe's own cube. Without it
  //   each one was compiled the first time it came within `PROBE_FAR` of the
  //   ball: a minecart rolling past, a lantern on the way, each a ~10 ms frame
  //   and a 50-80 ms GPU-process stall (trace 2026-11-27, four in 15 s).
  // - The SHADOW PASS wears its own materials: one depth material for spot and
  //   directional lights and one distance material for point lights, which it
  //   reconfigures per caster (side, map, alpha test) and keys per object
  //   (instancing). Each caster variant is therefore a program of its own,
  //   compiled the first time such a caster is inside a shadow camera - the
  //   chain, the first time it is thrown near a lamp. `shadowVariants` builds
  //   one stand-in per variant and compiles them against this scene's lights,
  //   into a plain target as a shadow map is: compiled for the frame instead,
  //   and with a depth packing three no longer uses, they were programs no
  //   shadow pass ever asked for.
  // - A TEXTURE is uploaded, and its mip chain generated, the first time a
  //   material sampling it is drawn. `initTexture` over every texture the
  //   scene's materials and the water shader sample does it now.
  // - A GEOMETRY's buffers are uploaded the first time it is drawn. One draw
  //   of the whole scene with culling off and nothing hidden does that, and is
  //   also what runs the real shadow pass for every static caster.
  //
  // `session-1697f` is the receipt: a lantern wearing the level's only emissive
  // map scrolled into view 26 s into a run and cost a 15 ms frame plus a 45 ms
  // GPU-process stall (docs/debugging-rendering.md). `cli shot --probe all`
  // is the check that nothing is left: over a whole replay after this has run,
  // the program and texture counts must not move.
  //
  // The link check closing each `compilePass` is the diagnostic half. three
  // reads the link status in `onFirstUse`, from `WebGLProgram.getUniforms()`,
  // so neither `compile()` nor `compileAsync()` reports a failed program;
  // asking each one for its uniforms is what turns the failure into the
  // `console.error` of `installShaderErrorReporting`, and the answer is cached
  // for the frame that asks next.
  async prewarm(
    level: Scene3DLevel,
    camera: Camera,
    // The glass ball's shards, whose pieces are compiled with the rest (see
    // `ShardLayer.prewarming`) - prepared for the level before this is called.
    shards: GlassShards | null = null,
  ): Promise<{ ms: number; programs: number; textures: number }> {
    const t0 = performance.now();
    // The glass ball's shards are drawn only once it breaks, and compiled here
    // with everything else (see `ShardLayer.prewarming`).
    this.shardLayer.prewarming = level.ball?.glass === true;
    // ...and the leaves the cuff knocks loose, which any level may throw.
    this.leafLayer.prewarming = true;
    this.slimeLayer.prewarming = true;
    // As a frame would: reconcile the visuals, settle the camera and the
    // environment, size the shadow maps.
    this.render(level, camera, 1, NO_ORBIT, null, shards);

    // The frame's programs, then the probe's (see above).
    await this.compilePass(this.scene, null);
    await this.compilePass(this.scene, this.reflectionProbe.target);

    const variants = this.shadowVariants();
    // The shadow pass compiles against an EMPTY scene, so no fog - and fog is
    // part of a program's key whether or not its material uses it. Into a
    // plain target, as a shadow map is.
    const fog = this.scene.fog;
    this.scene.fog = null;
    const shadowTarget = new THREE.WebGLRenderTarget(1, 1);
    try {
      await this.compilePass(variants.scene, shadowTarget, this.scene);
    } finally {
      this.scene.fog = fog;
      shadowTarget.dispose();
    }
    // Kept until the next prewarm, as what holds their programs (see
    // `shadowVariants`); the last level's let go only now, so a variant both
    // levels use is never deleted and linked again.
    for (const material of this.shadowStandIns) material.dispose();
    this.shadowStandIns = variants.materials;

    for (const texture of this.sampledTextures()) this.renderer.initTexture(texture);

    this.drawEverythingOnce();
    this.shardLayer.prewarming = false;
    this.leafLayer.prewarming = false;
    this.leafLayer.clear();
    this.slimeLayer.prewarming = false;
    this.slimeLayer.clear();

    return {
      ms: performance.now() - t0,
      programs: this.renderer.info.programs?.length ?? 0,
      textures: this.renderer.info.memory.textures,
    };
  }

  // Compile every material in `scene` as a pass drawing into `target` would
  // (null: the canvas, and so the frame, see frameTarget.ts), against the
  // lights of `lightsFrom`, wait for the driver, and check each link.
  //
  // three reads the target from the renderer, not from an argument: whether
  // there is one, and whether it is flagged as an XR target, decide the
  // program's tone mapping and output encoding, which are part of its key.
  // Only the synchronous `compile()` reads it, so the target is put back
  // before the wait.
  private async compilePass(
    scene: THREE.Scene,
    target: THREE.WebGLRenderTarget | null,
    lightsFrom: THREE.Scene | null = null,
  ): Promise<void> {
    const renderer = this.renderer;
    const previous = renderer.getRenderTarget();
    let materials: Set<THREE.Material>;
    let ready: Promise<unknown>;
    renderer.setRenderTarget(target);
    try {
      materials = renderer.compile(scene, this.camera, lightsFrom);
      // Finds every program `compile` just built, and waits for them.
      ready = renderer.compileAsync(scene, this.camera, lightsFrom);
    } finally {
      renderer.setRenderTarget(previous);
    }
    await ready;
    // With the pass's target bound again: three keeps a material's program
    // per kind of target (patches/README.md), and reads the ones of the target
    // bound.
    const bound = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    try {
      // Every kind of draw's program: an instanced or skinned object's is a
      // record of its own (patches/README.md).
      const properties = renderer.properties as unknown as {
        eachKindOf(material: THREE.Material, each: (props: { currentProgram?: { getUniforms(): unknown } }) => void): void;
      };
      for (const material of materials) {
        properties.eachKindOf(material, (props) => props.currentProgram?.getUniforms());
      }
    } finally {
      renderer.setRenderTarget(bound);
    }
  }

  // One stand-in per caster the shadow pass can draw, dressed exactly as
  // `WebGLShadowMap.getDepthMaterial` dresses its material for that caster:
  // every field it copies that reaches a program (not the wireframe ones,
  // which change how a mesh is drawn, not with what), copied here, so the
  // stand-in's program is the one that caster asks for. Not a key of our own
  // for "the same variant": the program cache folds equal programs itself,
  // and a hand-made key misses whatever it forgets - it forgot the map's UV
  // channel, and a prop whose map reads its second UV set (the minecart
  // decoration) linked its shadow program mid-play.
  //
  // WHY THE REAL SHADOW PASS IS NOT ENOUGH. For a caster with no alpha test,
  // three draws every caster with ONE shared depth material, re-dressed per
  // caster, and picks a new program for it only when something on its own list
  // of checks changes - which the map's UV channel is not on. So which program
  // a caster is drawn with depends on what was drawn before it, and a new
  // camera (a new set of casters in the sun's fitted shadow camera, in a new
  // order) can ask for one no earlier frame did. `drawEverythingOnce` sees one
  // order; these see every caster's own.
  //
  // Real geometries are shared, and the stand-in is the caster's own class,
  // so the attributes, instancing and skinning match. The one caster that
  // cannot be found in the scene is the one the sim spawns mid-play - the
  // hook, a sandbox rock - drawn as an extrusion wearing the spawned-body
  // surface (see `BodyVisual`); a box has the same attributes as an extrusion.
  //
  // The returned materials HOLD the programs: three deletes a program when
  // the last material using it is disposed, so stand-ins disposed straight
  // after compiling (as they were until 2026-11-27) kept only the variants a
  // real draw happened to share.
  private shadowVariants(): { scene: THREE.Scene; materials: THREE.Material[] } {
    const scene = new THREE.Scene();
    const materials: THREE.Material[] = [];
    let depth = false;
    let distance = false;
    this.scene.traverse((o) => {
      const light = o as THREE.Light;
      if (!light.isLight || !light.castShadow) return;
      if ((light as THREE.PointLight).isPointLight) distance = true;
      else depth = true;
    });
    if (!depth && !distance) return { scene, materials };

    // As `WebGLShadowMap`: a PCF map is drawn from the back faces, a VSM map
    // from the material's own side.
    const vsm = this.renderer.shadowMap.type === THREE.VSMShadowMap;
    const flipped: Record<number, THREE.Side> = {
      [THREE.FrontSide]: THREE.BackSide,
      [THREE.BackSide]: THREE.FrontSide,
      [THREE.DoubleSide]: THREE.DoubleSide,
    };
    // A stand-in of the caster's own class, wearing `material`.
    const proxy = (object: THREE.Mesh, material: THREE.Material): THREE.Mesh => {
      const instanced = object as THREE.InstancedMesh;
      if (instanced.isInstancedMesh) {
        const mesh = new THREE.InstancedMesh(object.geometry, material, 1);
        if (instanced.instanceColor) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3), 3);
        if (instanced.morphTexture) mesh.morphTexture = instanced.morphTexture;
        return mesh;
      }
      if ((object as THREE.SkinnedMesh).isSkinnedMesh) return new THREE.SkinnedMesh(object.geometry, material);
      return new THREE.Mesh(object.geometry, material);
    };
    // Three's shared materials and its per-caster clones (alpha test, clipping,
    // displacement) are the same classes made the same way, so one stand-in
    // covers both.
    const dress = (
      shadow: THREE.MeshDepthMaterial | THREE.MeshDistanceMaterial,
      material: THREE.Material,
    ): THREE.Material => {
      const m = material as THREE.Material & {
        map?: THREE.Texture | null;
        alphaMap?: THREE.Texture | null;
        displacementMap?: THREE.Texture | null;
        displacementScale?: number;
        displacementBias?: number;
      };
      shadow.visible = m.visible;
      shadow.side = m.shadowSide ?? (vsm ? m.side : flipped[m.side]!);
      shadow.alphaMap = m.alphaMap ?? null;
      shadow.alphaTest = m.alphaToCoverage ? 0.5 : m.alphaTest;
      shadow.map = m.map ?? null;
      shadow.clipShadows = m.clipShadows;
      shadow.clippingPlanes = m.clippingPlanes;
      shadow.clipIntersection = m.clipIntersection;
      shadow.displacementMap = m.displacementMap ?? null;
      shadow.displacementScale = m.displacementScale ?? 1;
      shadow.displacementBias = m.displacementBias ?? 0;
      materials.push(shadow);
      return shadow;
    };
    // Made as `WebGLShadowMap` makes its own: three 0.185 builds a plain
    // `MeshDepthMaterial()`, whose default packing is part of the key (the
    // stand-ins asked for RGBA packing, from an older three, and so matched
    // no shadow draw at all).
    const add = (object: THREE.Mesh, material: THREE.Material): void => {
      if (depth) {
        const custom = object.customDepthMaterial;
        scene.add(proxy(object, custom ?? dress(new THREE.MeshDepthMaterial(), material)));
      }
      if (distance) {
        const custom = object.customDistanceMaterial;
        scene.add(proxy(object, custom ?? dress(new THREE.MeshDistanceMaterial(), material)));
      }
    };
    this.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.castShadow || !mesh.material) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) add(mesh, m);
    });
    // Compiling reads the box's attribute set and uploads nothing, so the box
    // has nothing on the GPU to dispose.
    const spawned = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), surfaceOf({}));
    spawned.castShadow = true;
    add(spawned, spawned.material);
    return { scene, materials };
  }

  // Every texture a played frame could bind: the map slots of every material on
  // every object, hidden ones included, the sky, the environment, and the
  // water shader's own uniforms, which no material slot names.
  private sampledTextures(): Set<THREE.Texture> {
    const out = new Set<THREE.Texture>();
    const take = (value: unknown): void => {
      const texture = value as THREE.Texture | null;
      // A texture with no image yet would only log; its upload lands with it.
      if (texture && texture.isTexture && texture.image) out.add(texture);
    };
    this.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.material) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        for (const value of Object.values(m)) take(value);
      }
    });
    take(this.scene.background);
    take(this.scene.environment);
    for (const texture of waterTextures()) take(texture);
    return out;
  }

  // Draw the scene once as synced by the last `render`, with nothing culled and
  // nothing hidden, so every geometry's buffers go up and every caster meets
  // the real shadow pass. Hidden things (the manacle between uses, a prop's
  // placeholder) are put back exactly as found; the next played frame's sync
  // would anyway.
  private drawEverythingOnce(): void {
    const restore: Array<() => void> = [];
    this.scene.traverse((o) => {
      const { visible, frustumCulled } = o;
      restore.push(() => {
        o.visible = visible;
        o.frustumCulled = frustumCulled;
      });
      o.visible = true;
      o.frustumCulled = false;
    });
    try {
      this.renderer.render(this.scene, this.camera);
    } finally {
      for (const put of restore) put();
    }
  }

  // Fraction of the drawn frame that is not the clear colour, sampled from the
  // drawing buffer itself rather than from a composited canvas. The late-frame
  // blank flake (`shot --3d` returning a uniformly empty picture) has no other
  // detector: an empty frame is a perfectly valid PNG and every CLI view of the
  // sim calls the same run healthy.
  //
  // Diagnostics-only, since it needs `preserveDrawingBuffer` and reads the whole
  // buffer back off the GPU.
  litFraction(): number {
    const gl = this.renderer.getContext();
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    if (w === 0 || h === 0) return 0;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    // Against BLACK rather than against the clear colour: what is being detected
    // is a frame that never drew, and a canvas that has only been cleared still
    // carries the sky, which is exactly the case this must not call blank.
    let lit = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i]! > 2 || pixels[i + 1]! > 2 || pixels[i + 2]! > 2) lit++;
    }
    return lit / (w * h);
  }

  // What the renderer drew this frame. Read-only, and read from three's own
  // counters rather than kept alongside them.
  renderStats(): { calls: number; triangles: number; programs: number } {
    return {
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      programs: this.renderer.info.programs?.length ?? 0,
    };
  }

  // Programs and textures the renderer has built so far, and every mesh whose
  // program is NEW since the last call - which is the frame three compiled it
  // on. A program is compiled the first time a mesh wearing it is drawn, not
  // when its material is made, so a material combination nothing on screen
  // used until now costs a compile (and its textures an upload) mid-play; this
  // is how `shot --probe` names the mesh that did it.
  //
  // `pending` is the other half of the same question: how many textures the
  // scene's materials name that the renderer has not uploaded yet, each of
  // which is an upload waiting for the first frame its mesh is drawn.
  private readonly probedPrograms = new Set<number>();
  programProbe(): { programs: number; textures: number; pending: number; fresh: string[] } {
    const fresh: string[] = [];
    const MAP_KEYS = ["map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap"] as const;
    // Per SOURCE, not per texture object: `buildSurface` clones its maps per
    // body, and three uploads a source once and binds every clone to it.
    const sources = new Set<object>();
    const uploaded = new Set<object>();
    this.scene.traverse((obj) => {
      // Anything drawn: meshes, but also lines and points, which wear a
      // material and a program of their own without being meshes.
      const mesh = obj as THREE.Mesh;
      if (!mesh.material) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        const bag = material as unknown as Record<string, unknown>;
        for (const k of MAP_KEYS) {
          const tex = bag[k] as THREE.Texture | undefined;
          if (!tex) continue;
          const tp = this.renderer.properties.get(tex) as { __webglTexture?: unknown };
          sources.add(tex.source);
          if (tp.__webglTexture !== undefined) uploaded.add(tex.source);
        }
        const props = this.renderer.properties.get(material) as {
          currentProgram?: { id: number; name: string };
        };
        const program = props.currentProgram;
        if (!program || this.probedPrograms.has(program.id)) continue;
        this.probedPrograms.add(program.id);
        const maps = MAP_KEYS.filter((k) => bag[k]).join(",");
        const p = new THREE.Vector3();
        mesh.getWorldPosition(p);
        const chain: string[] = [];
        for (let o: THREE.Object3D | null = mesh; o; o = o.parent) chain.push(o.name || o.type);
        fresh.push(
          `${program.name}#${program.id} ${material.type}[${maps}] ` +
            `at (${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}) via ${chain.join("<")}`,
        );
      }
    });
    // Programs no scene material wears are three's own: the depth and distance
    // materials of the shadow pass, compiled per caster variant (map, side,
    // instancing) the first time such a caster falls inside a shadow camera.
    for (const program of this.renderer.info.programs ?? []) {
      if (this.probedPrograms.has(program.id)) continue;
      this.probedPrograms.add(program.id);
      fresh.push(`${program.name}#${program.id} (shadow pass)`);
    }
    return {
      programs: this.renderer.info.programs?.length ?? 0,
      textures: this.renderer.info.memory.textures,
      pending: sources.size - uploaded.size,
      fresh,
    };
  }

  // A body the world holds that the level did not author: a spawned rock, the
  // hook. It extrudes what it collides as and has no objects of its own, which
  // is why it is built with no `BuiltBody` behind it.
  // How far off the gameplay plane `body` is drawn (`BodyVisual.depth`): a
  // vine link where its vine is drawn (`VineLayer`, set back as a root is), so
  // a cuff threaded on a vine is drawn on it; the plane for anything else this
  // scene does not draw as a body (the avatar).
  private readonly depthOf = (body: CollisionObject2D): number =>
    body instanceof VineLink
      ? ANCHOR_Z
      : ((this.current?.bodies.get(body) ?? this.current?.segments.get(body))?.depth ?? 0);

  // The minecarts that left their lines on a step (`BallLevel.trackExits`),
  // drained per step by the host as the sparks are, and the step's time for
  // the carts already leaving.
  ingestTrackExits(exits: readonly TrackExit[]): void {
    this.current?.carts?.ingest(exits, SIM_STEP);
  }

  private ensureBody(slot: LevelScene, body: CollisionObject2D): BodyVisual | null {
    const existing = slot.bodies.get(body);
    if (existing) return existing;
    if (drawnElsewhere(body) || slot.segments.has(body) || !body.hasShape()) return null;
    const visual = new BodyVisual(body, null);
    slot.bodies.set(body, visual);
    slot.root.add(visual.root);
    return visual;
  }

  // A known world rect drawn as a box on the gameplay plane, for checking that
  // the two canvases agree (see `?probe3d=1` in main.ts). It is the acceptance
  // criterion of the whole camera correspondence made visible: the 2D overlay
  // draws the same rect as an outline, and the two must coincide at every zoom
  // and camera position, including mid-blend.
  setProbe(rect: { x: number; y: number; w: number; h: number } | null): void {
    if (this.probe) {
      this.scene.remove(this.probe);
      this.probe.geometry.dispose();
      this.probe = null;
    }
    if (!rect) return;
    // FLAT, on the gameplay plane. A box would project its front face slightly
    // larger than the plane rect the overlay outlines - correct perspective, and
    // exactly the kind of "close but not equal" that makes an alignment check
    // useless. What is being checked is the plane, so the probe is in it.
    const geo = new THREE.PlaneGeometry(rect.w, rect.h);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xff3366 }));
    placeAt(mesh, new Vec2(rect.x, rect.y));
    this.scene.add(mesh);
    this.probe = mesh;
  }

  // Adopt the drawing buffer `fitCanvas` has just sized, which is the size the
  // 2D canvas over it was given by the same arithmetic, so a pixel on one is a
  // pixel on the other.
  //
  // Read off the canvas rather than worked back out of the view transform:
  // `view.scale` is the tighter axis of the ROUNDED buffer, so `size * scale`
  // lands a fraction short of a whole pixel on the other axis and three FLOORS
  // it - at a 390 px phone width the scene was 389 wide under a 390 overlay.
  resize(): void {
    const canvas = this.renderer.domElement;
    this.renderer.setSize(canvas.width, canvas.height, false);
  }

  // Size the drawing buffer to a canvas outright. The editor's canvas IS the
  // window rather than the fixed 16:9 frame, so it has no `ViewTransform` to be
  // sized by; the camera's own viewport is what says how much world is in it
  // (see `visibleHeightMetres`).
  resizeTo(width: number, height: number): void {
    this.renderer.setSize(width, height, false);
  }

  // Draw into a sub-rectangle of the canvas rather than all of it, in device
  // pixels with the origin at the BOTTOM left (WebGL's convention, not the 2D
  // canvas's). The editor's `▶ Test` needs it: a test plays in the game's fixed
  // frame fitted into the whole editor canvas, and what is left over has to stay
  // letterbox rather than being filled with more scene.
  setViewportRect(rect: { x: number; y: number; w: number; h: number } | null): void {
    this.viewportRect = rect;
  }

  // The camera the next frame will be drawn through. It is the object the
  // editor's gizmo raycasts against, which is why the pair is stable: a toggle
  // hands out the other camera rather than replacing one.
  get camera(): ViewCamera {
    return this.projection === "orthographic" ? this.orthographic : this.perspective;
  }

  setProjection(projection: ViewProjection): void {
    this.projection = projection;
  }

  // Place the camera at `pose` from the next frame on, instead of deriving it
  // from the 2D camera; null hands it back. The editor's Visuals workspace is
  // the one caller (see `ViewPose`).
  //
  // Both lenses are placed from it, as both are from the 2D camera, so the
  // orthographic toggle, `pick`, `unprojectToPlane` through `camera` and the
  // gizmo (attached to `camera`) all see the one view that was drawn. The
  // aspect still comes from the 2D camera's viewport, which is the canvas's.
  setViewPose(pose: ViewPose | null): void {
    this.viewPose = pose;
  }

  // WHAT IS UNDER THE POINTER, nearest first, as the pick tags the drawn objects
  // were built with (see `pickTagOf`). `x`/`y` are normalised device coordinates
  // - the ray is cast through the camera the LAST frame was drawn with, which is
  // the camera the thing on screen was drawn by, so the answer is about the
  // picture the pointer was actually aimed at.
  //
  // This is the only honest way to pick a scene that is drawn in 3D. A 2D test
  // against an object's authored outline answers about the rectangle a prop was
  // PLACED with rather than about the prop, so a lamp bracket 10 cm across is
  // clicked by a metre of empty air around it and a pipe running behind a wall
  // is clicked through the wall. It also holds at any depth and any lens, which
  // an outline test on the gameplay plane cannot.
  //
  // Duplicates are dropped rather than repeated: a prop is many meshes and one
  // thing, and a caller walking the list wants the next OBJECT down.
  //
  // The editor's guides (`editorLayer`) are in the same list, sorted by the
  // same depth: an outline drawn through a wall is behind it here, and which of
  // the two a click means is the caller's rule to apply, as it already is for a
  // collision object and the form drawn over it.
  pick(x: number, y: number): unknown[] {
    const out: unknown[] = [];
    const seen = new Set<unknown>();
    for (const hit of this.hitsAt(x, y)) {
      const tag = pickTagOf(hit.object);
      if (tag === undefined || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
    return out;
  }

  // Every ray hit under the pointer, nearest first, by the rules `pick` states,
  // with three's whole intersection kept - the point, the face, the object - for
  // a caller that wants the surface rather than only what it belongs to.
  //
  // The hit's own `point` is left as three reported it. `pick` used to measure
  // its depth by `hit.point.sub(...)`, which rewrote the point in place into an
  // offset from the camera: harmless while the point was thrown away, and a
  // wrong answer the moment anything read it (fixed in the fork's `381b923`,
  // where the surface tools first did).
  hitsAt(x: number, y: number): SceneHit[] {
    this.pointer.set(x, y);
    const cam = this.camera;
    cam.getWorldDirection(this.forward);
    this.raycaster.setFromCamera(this.pointer, cam);
    const hits: SceneHit[] = [];
    for (const hit of this.raycaster.intersectObjects(this.scene.children, true)) {
      // three's raycaster tests hidden objects too; the pick is about the
      // picture, so what is not drawn is not hit.
      if (!drawn(hit.object)) continue;
      const depth =
        this.forward.x * (hit.point.x - cam.position.x) +
        this.forward.y * (hit.point.y - cam.position.y) +
        this.forward.z * (hit.point.z - cam.position.z);
      hits.push(Object.assign(hit, { depth }));
    }
    return hits.sort((a, b) => a.depth - b.depth);
  }

  // The nearest drawn SURFACE under the pointer whose pick tag `accept` takes:
  // the world point the ray met (three's frame) and the face's world normal
  // there. What a light is dropped onto, so it lands on the model rather than
  // on the gameplay plane. What carries no tag at all - the ball, a chain - is
  // never one.
  //
  // Only a hit with a face is a surface, which is what keeps the guides out of
  // it without a rule of their own: a fat line or a sprite has none.
  pickSurface(
    x: number,
    y: number,
    accept: (tag: unknown) => boolean,
  ): { tag: unknown; point: THREE.Vector3; normal: THREE.Vector3 } | null {
    for (const hit of this.hitsAt(x, y)) {
      const tag = pickTagOf(hit.object);
      if (tag === undefined || !hit.face || !accept(tag)) continue;
      const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
      return { tag, point: hit.point.clone(), normal };
    }
    return null;
  }

  // The nearest DRAWN surface under the pointer, tagged or not - the water, a
  // rock, a backdrop - as a world point in three's frame, or null where the
  // ray meets nothing drawn. The editor's own chrome (`editorLayer`) is not a
  // surface, and neither is anything invisible (a pick-only mesh). What the
  // editor's wheel dollies toward: what the eye is looking at, rather than the
  // gameplay plane, which is not drawn and which a dolly can never pass.
  drawnSurfaceAt(x: number, y: number): THREE.Vector3 | null {
    for (const hit of this.hitsAt(x, y)) {
      if (!hit.face || inEditorLayer(hit.object, this.editorLayer)) continue;
      const material = (hit.object as THREE.Mesh).material;
      const materials = Array.isArray(material) ? material : [material];
      if (!materials.some((m) => m?.visible)) continue;
      return hit.point.clone();
    }
    return null;
  }

  // Paint the drawn objects named by these tags, each in its own colour. It is
  // the 3D scene's answer to the overlay's selection halo, and it exists for the
  // same reason `pick` does: what is selected is a MODEL, and a rectangle drawn
  // round it on the plane describes something else.
  //
  // Applied on the next rendered frame rather than here, so a caller may set it
  // as often as it likes and a prop that loads later still lights up.
  setHighlight(tags: ReadonlyMap<unknown, string>): void {
    this.highlight = tags;
  }

  // WHAT IS HIDDEN (the editor's H, editor-only): every drawn object whose
  // pick tag is in `tags` is not drawn. Applied on the next rendered frame,
  // as the highlight is, so a model that loads later is hidden too, and put
  // back as soon as its tag leaves the set.
  setHidden(tags: ReadonlySet<unknown>): void {
    this.hiddenTags = tags;
  }
  private hiddenTags: ReadonlySet<unknown> = new Set();
  private readonly hiddenObjects = new Set<THREE.Object3D>();
  private syncHidden(): void {
    const want = new Set<THREE.Object3D>();
    if (this.hiddenTags.size) {
      for (const child of this.scene.children) {
        if (child === this.editorLayer) continue;
        // The object that CARRIES the tag: hiding it hides what is under it.
        child.traverse((o) => {
          const tag = o.userData["pickTag"] as unknown;
          if (tag !== undefined && tag !== null && this.hiddenTags.has(tag)) want.add(o);
        });
      }
    }
    for (const o of this.hiddenObjects) {
      if (want.has(o)) continue;
      o.visible = true;
      this.hiddenObjects.delete(o);
    }
    for (const o of want) {
      if (this.hiddenObjects.has(o)) continue;
      o.visible = false;
      this.hiddenObjects.add(o);
    }
  }

  private syncHighlight(): void {
    const want = new Map<THREE.Mesh, string>();
    if (this.highlight.size) {
      // Not the guides: a fat line is a mesh too, and one that wore an emissive
      // clone of a `LineMaterial` would lose the shader that draws it. The
      // guides say selection in their own colours.
      for (const child of this.scene.children) {
        if (child === this.editorLayer) continue;
        child.traverse((o) => {
          const mesh = o as THREE.Mesh;
          // A depth stand-in draws no colour to light up (depthPrepass.ts).
          if (!mesh.isMesh || isDepthStandIn(mesh)) return;
          const color = this.highlight.get(pickTagOf(mesh));
          if (color !== undefined) want.set(mesh, color);
        });
      }
    }
    for (const [mesh, painted] of this.highlighted) {
      // A selected material can finish loading a texture in place. Rebuild
      // its highlighted clone when the source version changes as well.
      const sourceVersion = Array.isArray(painted.material)
        ? painted.material.map(m => m.version).join(",") : String(painted.material.version);
      const shownVersion = Array.isArray(mesh.material)
        ? mesh.material.map(m => m.userData.highlightSourceVersion).join(",") : String(mesh.material.userData.highlightSourceVersion);
      if (want.get(mesh) === painted.color && sourceVersion === shownVersion) continue;
      mesh.material = painted.material;
      this.highlighted.delete(mesh);
    }
    for (const [mesh, color] of want) {
      if (this.highlighted.has(mesh)) continue;
      const material = mesh.material;
      this.highlighted.set(mesh, { color, material });
      mesh.material = Array.isArray(material)
        ? material.map((m) => this.highlightMaterial(m, color))
        : this.highlightMaterial(material, color);
    }
  }

  // The selected look of one material: the surface it already wears, lit from
  // within. A tint over the albedo would be invisible on a dark prop and a flat
  // colour would hide the thing being judged, and this reads as selection at any
  // brightness while leaving the model's own shape and grain to be looked at.
  //
  // The emissive MAP is dropped with it: a lamp's own glow pattern is exactly
  // what the selection colour has to be told apart from.
  private highlightMaterial(src: THREE.Material, color: string): THREE.Material {
    const key = `${color}|${src.uuid}|${src.version}`;
    const existing = this.highlightMaterials.get(key);
    if (existing) return existing;
    // Keeping the source's shader patches: a plain clone drops a patched
    // surface's shader (water), so selecting a thing would change what it
    // looks like.
    const clone = cloneWithPatches(src);
    clone.userData.highlightSourceVersion = src.version;
    const std = clone as THREE.MeshStandardMaterial;
    if (std.isMeshStandardMaterial) {
      std.emissive = new THREE.Color(color);
      std.emissiveIntensity = 0.5;
      std.emissiveMap = null;
    }
    // An UNLIT surface (an image plane) has no emission to light: it is tinted
    // toward the colour instead, which reads as selection over any picture.
    const basic = clone as THREE.MeshBasicMaterial;
    if (basic.isMeshBasicMaterial) basic.color.lerp(new THREE.Color(color), 0.35);
    this.highlightMaterials.set(key, clone);
    return clone;
  }

  private clearHighlight(): void {
    // The meshes go back to what they wore: the level they are in is being
    // taken down, and may be put back up (`show`). The clones are this scene's
    // to free.
    for (const [mesh, painted] of this.highlighted) mesh.material = painted.material;
    this.highlighted.clear();
    for (const m of this.highlightMaterials.values()) m.dispose();
    this.highlightMaterials.clear();
  }

  // One rendered frame. `alpha` is the interpolation factor the 2D renderer
  // takes, and every transform below is read at it.
  // `orbit` turns the view about what it is looking at, and only the editor ever
  // passes one (see `CameraOrbit`); the game's view is always head-on.
  render(
    level: Scene3DLevel,
    camera: Camera,
    alpha: number,
    orbit: CameraOrbit = NO_ORBIT,
    // The released chain reeling back into the ball, if one is (see
    // render/chainRetract.ts); session state the host keeps, like the sparks.
    retract: ChainRetract | null = null,
    // The glass ball's shards, the host's like the sparks (see
    // render/glassShards.ts).
    shards: GlassShards | null = null,
    // The two halves of a chain that snapped (see render/chainSnap.ts), the
    // host's like the reel.
    snap: ChainSnap | null = null,
    // The leaves the cuff knocked loose, the host's like the sparks (see
    // render/leafShed.ts).
    leaves: LeafShed | null = null,
    // ...and the slime it flung off a vine (see render/vineSlime.ts).
    slime: VineSlime | null = null,
  ): void {
    const rect = this.viewportRect;
    this.env.setFogRegions(level.visualSource.data.fogRegions);
    // The level's own visuals, built the first time it is drawn if nothing
    // asked for it before (`setLevel`).
    if (!this.current) this.setLevel(level);
    const slot = this.current!;
    if (rect) {
      this.renderer.setViewport(rect.x, rect.y, rect.w, rect.h);
      this.renderer.setScissor(rect.x, rect.y, rect.w, rect.h);
      this.renderer.setScissorTest(true);
    } else {
      // Back to the whole canvas. `setViewport` persists on the renderer, so a
      // host that has ever drawn into a sub-rect (the editor's letterboxed
      // test) has to say so when it stops.
      this.renderer.getSize(this.size);
      this.renderer.setViewport(0, 0, this.size.x, this.size.y);
      this.renderer.setScissorTest(false);
    }
    // The lens not being drawn through is kept on the same view too: an object
    // drawn orthographically inside a perspective frame is where the
    // orthographic camera would put it, and `pick` asks that camera about it.
    const other = this.camera === this.perspective ? this.orthographic : this.perspective;
    const pose = this.viewPose;
    // Where the view is centred, in the sim's frame: what the sun's shadow
    // follows and what the light budget serves nearest.
    let centre: { x: number; y: number } = camera.position;
    if (pose) {
      const aspect = camera.viewportWidth / camera.viewportHeight;
      applyPose(this.camera, pose, aspect);
      applyPose(other, pose, aspect);
      this.poseCentre.x = pose.target.x;
      this.poseCentre.y = threeY(pose.target.y);
      centre = this.poseCentre;
    } else {
      syncCamera(this.camera, camera, slot.lens, orbit);
      syncCamera(other, camera, slot.lens, orbit);
    }
    const clock = this.pinnedClock ?? performance.now() / 1000;
    // The spray's point sprites and a beam's dust are sized in metres and need
    // the viewport's pixel height to stay that size (see water.ts
    // `updateWater`).
    const viewportHeight = rect ? rect.h : this.size.y;
    POINT_VIEW_HALF_HEIGHT.value = viewportHeight / 2;
    updateWater(clock);

    // Bodies come and go at runtime (the hook is destroyed and rebuilt on every
    // throw, the sandbox spawns rocks), so the visual set is reconciled rather
    // than assumed. Each body the world still has stamps its visual with this
    // frame; a count that does not match the map is a body that has gone, and
    // only then is the map swept. One pass over an array of ~154, no allocation
    // unless the set actually changed.
    //
    // Only the ones in the world take part. An authored body that built nothing
    // is not in `world.bodies` and never could be, so sweeping it would delete
    // every backdrop on the first frame.
    this.stamp++;
    let seen = 0;
    const stamp = (body: CollisionObject2D): void => {
      const visual = this.ensureBody(slot, body);
      if (!visual) return;
      visual.stamp = this.stamp;
      seen++;
    };
    for (const body of level.world.bodies) stamp(body);
    // AREAS ARE A SECOND LIST. `World` keeps them apart from the physics bodies
    // (they are regions rather than things that collide), so a sweep that walked
    // `bodies` alone stamped none of them - and every area visual built in
    // `setLevel` was therefore swept as stale on the very first frame. Nothing
    // reported it, because for every area the 2D overlay's glyphs are the whole
    // of what the player is meant to see and the extrusion behind them is not
    // load-bearing - but a visual that cannot survive frame one is a bug waiting
    // for the first area that does need to be drawn.
    for (const area of level.world.areas) stamp(area);
    if (seen !== slot.bodies.size) this.dropStaleBodies(slot);

    // The SIM clock, not the wall clock above: a conveyor's tread shows how far
    // the belt has run, so a replay shows the same belt at the same frame and a
    // paused game shows it standing.
    const treadTime = beltRenderTime(level.frame ?? 0, alpha);
    for (const visual of slot.bodies.values()) visual.sync(alpha, treadTime, level.world.contactPulses);
    // Standing bodies built no engine body and have no pose to follow, but a
    // drawn-only conveyor still runs its tread.
    for (const visual of slot.standing) visual.sync(alpha, treadTime, level.world.contactPulses);
    slot.carts?.sync(level, alpha, SIM_STEP);
    slot.look?.sync(alpha, level.world.contactPulses, (id) => slot.engineOf.get(id) ?? null);

    // The cuff is drawn at the depth of whatever it bit (`BodyVisual.depth`).
    this.chains.sync(level, alpha, retract, this.depthOf, snap);
    // The ball's ring, when it is threaded on a vine, folds the leaves it
    // slides over (render3d/vineLeafFold.ts).
    const end = level.ball?.chain?.end;
    slot.vines.sync(cordsOf(level), alpha, treadTime,
      end instanceof RopeVineClamp ? { vine: end.vine, u: end.segment - 1 + end.fraction } : null);
    // A glass ball's respawn puts a fresh ball of the same kind in the level
    // (see `BallLevel.respawn`), which the visual already drawn simply follows
    // (`BallVisual.follow`): rebuilding it disposed its materials, and with
    // them their compiled programs. The menu's pick may make the ball glass or
    // iron (`BallLevel.setBallKind`), and then the avatar is rebuilt - both
    // kinds were prewarmed, so from materials whose programs are compiled.
    if (
      level.ball &&
      slot.ballVisual &&
      (slot.ballVisual.ball !== level.ball || slot.ballVisual.glass !== level.ball.glass) &&
      !slot.ballVisual.follow(level.ball)
    ) {
      slot.ballVisual.root.removeFromParent();
      slot.ballVisual.dispose();
      if (level.ball.glass && glassWearShown.value && !this.glassWear) this.glassWear = bakeGlassWear(this.renderer, level.ball.radius);
      slot.ballVisual = new BallVisual(level.ball, this.glassWear);
      slot.root.add(slot.ballVisual.root);
    }
    slot.ballVisual?.sync(alpha);
    if (slot.ballGlow && slot.ballVisual && level.ball) {
      slot.ballGlow.intensity = level.ball.glass && !level.ball.shattered ? BALL_GLOW_INTENSITY : 0;
      slot.ballGlow.position.copy(slot.ballVisual.root.position);
    }
    this.shardLayer.sync(shards);
    this.leafLayer.sync(leaves, this.depthOf);
    this.slimeLayer.sync(slime);
    this.splashes.update(
      clock,
      this.foamSurfaces(),
      level.ball
        ? {
            position: level.ball.renderPosition(alpha),
            time: beltRenderTime(level.frame ?? 0, alpha),
            velocity: level.ball.linearVelocity,
            radius: level.ball.radius,
          }
        : null,
    );
    // The lights after the bodies, because a waking light is judged by where
    // its body is drawn this frame against where the ball is drawn this frame
    // (`renderPosition`, the pose `BallVisual` just used) - both read, neither
    // written: nothing here reaches the sim.
    slot.lights.update(clock, {
      ball: level.ball ? level.ball.renderPosition(alpha) : null,
      view: centre,
    });
    // After the visuals are synced and before the frame is drawn: a highlight is
    // a material swap on meshes the reconciliation above may have only just
    // created, and it costs a traverse only while something is selected.
    this.syncHighlight();
    this.syncHidden();
    // Before the matrix update below: the preview's lights are posed here.
    this.assignGlowLights();
    // ONE world-matrix update a frame, here, once every visual is posed. The
    // frame walks this scene up to six times - the sun's fit, the pool's
    // mirror, a face of the ball's probe, the view and its overlays - and three
    // recomposes every object's matrices in each walk unless the caller says it
    // has (`matrixWorldAutoUpdate`, three's own switch for exactly this):
    // ~2200 objects five times over was ~1 ms of the frame (trace 2026-11-27).
    // Nothing from here to the present moves an object; a pass that ever does
    // updates what it moved itself.
    this.scene.updateMatrixWorld();
    this.scene.matrixWorldAutoUpdate = false;
    let frame: THREE.WebGLRenderTarget;
    try {
      this.env.follow(this.camera);

      // The level's baked light's probe field (levelLight.ts), which lights
      // whatever has no lightmap - the ball, its chain, vines, plants, models
      // - and is off for a level with no bake.
      useBakedLighting(this.scene, slot.look?.bakedField() ?? null,
        this.shadowsOn && this.bakedContactShadows && level.ball && slot.ballVisual?.root.visible
          ? { position: slot.ballVisual.root.position, radius: level.ball.radius } : undefined);
      // Behind the shelters the sun is the bake's, while one carrying it is
      // drawn (shelterSun.ts); the air it lights there is the shafts'.
      const sunVolume = slot.look?.bakedSun() ?? null;
      useShelterSun(level.visualSource.data.shelters ?? null, slot.look?.bakedSunCarried() ?? false);
      const sun = this.env.sun;

      // Inside the timer: the probe is six more draws of the scene, and the
      // perf HUD should say what the frame costs, not what the main view does.
      this.gpuTimer?.begin();
      // The spots' lit air reads the scene's depth, so the frame keeps it only
      // when a shaft is in view. Chosen before the reflection, because this is
      // also where the shafts' glow lights are set for the frame.
      const fog = this.env.shownFog();
      const shafts = this.lightShafts.select(slot.lights.shafts(), this.camera, fog, this.env.regionAir(),
        sunVolume && sun ? { volume: sunVolume, color: sun.color, intensity: sun.intensity } : null);
      // Before the ball's probe, so the pool the ball sees carries its mirror.
      this.mirrorPool();
      this.captureReflection(level);
      // Depth of field reads the whole frame, which is the picture alone even
      // in the editor's letterboxed ▶ Test (see frameTarget.ts).
      const blurred = this.depthOfField.active && this.depthOfField.faces(this.camera);
      const target = (frame = this.frame.begin(rect, blurred || shafts));
      // What the hollow glass ball copies what is behind it out of.
      frameSource.target = target;
      const addShafts = (): void => {
        const v = target.viewport;
        this.lightShafts.render(target, this.camera, fog, clock, { x: v.x, y: v.y, w: v.z, h: v.w });
      };
      if (blurred) {
        this.depthOfField.render(this.scene, this.camera, target, shafts ? addShafts : undefined);
      } else if (slot.ballVisual?.seesFrame) {
        this.depthOfField.renderInTwo(this.scene, this.camera, target, shafts ? addShafts : undefined);
      } else {
        this.renderer.setRenderTarget(target);
        this.renderer.render(this.scene, this.camera);
        if (shafts) addShafts();
      }
      this.frame.present();
      this.gpuTimer?.end();
    } finally {
      this.scene.matrixWorldAutoUpdate = true;
    }
    if (this.retiring.length) this.disposeRetired(frame);
  }

  // The levels `retire` held, disposed now that a whole frame of the level
  // that replaced them has been drawn - every pass of it: the view, the shadows,
  // the ball's probe, the pool's mirror - so each program that frame used has
  // a user in the new level already. What it did not draw (off screen, a
  // piece hidden behind G) is given one by compiling the whole scene first,
  // against each kind of target it is drawn into - the frame and the ball's
  // probe - which is what the programs are keyed by (see `prewarm`). When the
  // new level is the old one built again, every program is found compiled and
  // this links nothing; a genuinely new one is linked here, a frame early,
  // rather than at its first sight.
  //
  // A body's model or formation is in by now whenever its file has been
  // decoded before (`BodyVisual` mounts a decoded file on the spot), and a file
  // still on its way is one no earlier level wore, so it has no programs here
  // to keep.
  private disposeRetired(frame: THREE.WebGLRenderTarget): void {
    try {
      for (const target of [frame, this.reflectionProbe.target]) {
        this.renderer.setRenderTarget(target);
        this.renderer.compile(this.scene, this.camera);
      }
    } finally {
      this.renderer.setRenderTarget(null);
    }
    for (const slot of this.retiring) slot.dispose();
    this.retiring.length = 0;
  }

  // Every still water body's surface (the pools the mirror is for).
  private stillSurfaces(): Iterable<StillSurface> {
    return this.current ? stillSurfacesOf(this.current) : [];
  }

  // The water the splashes and the wake watch: pools and currents alike.
  private *foamSurfaces(): Iterable<FoamSurface> {
    for (const visual of this.current?.bodies.values() ?? []) if (visual.foamSurface) yield visual.foamSurface;
  }

  // What the glass ball's pieces land on (render3d/shardCollision.ts): what
  // each body draws.
  collisionVersion(): number {
    return this.shardCollisionVersion;
  }

  shardCollision(): ShardCollision<CollisionObject2D> | null {
    const slot = this.current;
    if (!slot) return null;
    return {
      bodyMeshes: (body) => {
        const visual = slot.bodies.get(body);
        return visual ? bodyTriangles(visual.root) : [];
      },
    };
  }

  // The scene mirrored in a pool (see planarReflection.ts): one pass a frame,
  // for the pool in view nearest the camera, and only while the camera is above
  // its water - from below, or with no pool in view, nothing is drawn. Every
  // other pool goes without its mirror this frame rather than reading one
  // taken in another plane. Pools and the editor's guides are left out of it.
  private mirrorPool(): void {
    const camera = this.camera;
    camera.updateMatrixWorld();
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewProjection);
    const eye = camera.position;
    let chosen: StillSurface | null = null;
    let plane = 0;
    let nearest = Infinity;
    const hidden = this.poolHidden;
    hidden.length = 0;
    hidden.push(this.editorLayer);
    for (const surface of this.stillSurfaces()) {
      surface.reflect.value = 0;
      hidden.push(surface.mesh);
      // The top face, in three's frame.
      surface.mesh.updateWorldMatrix(true, false);
      const box = this.poolBox;
      box.min.set(-surface.halfX, surface.halfY, surface.backZ);
      box.max.set(surface.halfX, surface.halfY, surface.frontZ);
      box.applyMatrix4(surface.mesh.matrixWorld);
      const y = box.max.y;
      // A hidden pool (`setWaterShown`, `setPoolsShown`) mirrors nothing.
      if (!this.poolMirrorOn || !surface.mesh.visible || eye.y <= y || !this.frustum.intersectsBox(box)) continue;
      const distance = box.distanceToPoint(eye);
      if (distance >= nearest) continue;
      nearest = distance;
      chosen = surface;
      plane = y;
      this.chosenBox.copy(box);
    }
    if (!chosen) return;
    const onScreen = this.screenWindow(this.chosenBox);
    if (onScreen === "offscreen") return;
    this.poolMirror.capture(this.scene, camera, plane, hidden, onScreen, MIRROR_ANCHOR);
    chosen.reflect.value = 1;
  }

  // Where a box falls on the screen, in normalised device coordinates (x0,
  // x1, y0, y1), padded by `MIRROR_WINDOW_PAD` for the ripples' push on the
  // mirror and clipped to the screen: what the mirror must cover (see
  // `PlanarReflection.capture`). Null (the whole view) when part of the box
  // is behind the camera, where its corners do not bound its picture.
  private screenWindow(box: THREE.Box3): THREE.Vector4 | null | "offscreen" {
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < 8; i++) {
      const c = this.corner.set(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z,
      );
      const clip = this.clipCorner.set(c.x, c.y, c.z, 1).applyMatrix4(this.viewProjection);
      if (clip.w <= 0) return null;
      x0 = Math.min(x0, clip.x / clip.w);
      x1 = Math.max(x1, clip.x / clip.w);
      y0 = Math.min(y0, clip.y / clip.w);
      y1 = Math.max(y1, clip.y / clip.w);
    }
    x0 = Math.max(-1, x0 - MIRROR_WINDOW_PAD);
    x1 = Math.min(1, x1 + MIRROR_WINDOW_PAD);
    y0 = Math.max(-1, y0 - MIRROR_WINDOW_PAD);
    y1 = Math.min(1, y1 + MIRROR_WINDOW_PAD);
    if (x0 >= x1 || y0 >= y1) return "offscreen";
    return this.mirrorWindow.set(x0, x1, y0, y1);
  }

  // What the ball reflects. The iron ball, the light around it: the glowing
  // decorations nearest it and the sky's light (emitterReflection.ts). The
  // glass ball, which is seen through, the level itself: its view of it, with
  // the avatar and the editor's guides out of it (see reflectionProbe.ts).
  private readonly emitterList: Emitter[] = [];
  private captureReflection(level: Scene3DLevel): void {
    const slot = this.current;
    const visual = slot?.ballVisual;
    const ball = level.ball;
    if (!visual || !ball) return;
    if (!ball.glass) {
      slot!.look?.emitters(this.emitterList);
      setEmitters(this.emitterList, visual.root.position, ball.radius, (slot!.look?.bakedField() ?? null) !== null, this.reflectionOn);
      this.stepsThisFrame = 0;
      return;
    }
    if (!this.reflectionOn) return;
    const steps = this.stepsThisFrame;
    this.stepsThisFrame = 0;
    if (this.reflectionsLow && steps > 0 && this.framesSinceFace < 2 && this.reflectionProbe.complete) {
      this.framesSinceFace++;
      return;
    }
    this.framesSinceFace = 0;
    const ballShown = visual.root.visible;
    const editorShown = this.editorLayer.visible;
    visual.root.visible = false;
    this.editorLayer.visible = false;
    try {
      this.chains.withoutAvatar(() =>
        this.shardLayer.withoutShards(() => {
          // Half the radius: nothing but the ball is inside it, and the floor
          // it rests on - a radius below the centre - must not be clipped.
          // As far as the cave behind it, which is seen through the glass
          // (see reflectionProbe.ts `glassProbeFar`).
          const cube = this.reflectionProbe.capture(this.scene, visual.root.position, ball.radius / 2, glassProbeFar.value);
          visual.setReflection(cube);
          // The glass ball's chain sees the room through it, and its shards fly
          // from where it stands (see glassMaterial.ts, shardVisual.ts).
          this.chains.setReflection(cube);
          this.shardLayer.setReflection(cube);
        }),
      );
    } finally {
      visual.root.visible = ballShown;
      this.editorLayer.visible = editorShown;
    }
  }

  private dropStaleBodies(slot: LevelScene): void {
    for (const [body, visual] of slot.bodies) {
      if (visual.stamp === this.stamp) continue;
      visual.root.removeFromParent();
      visual.dispose();
      slot.bodies.delete(body);
    }
  }

  dispose(): void {
    this.clearHighlight();
    this.current?.dispose();
    this.current = null;
    for (const slot of this.retiring) slot.dispose();
    this.retiring.length = 0;
    this.chains.dispose();
    this.shardLayer.dispose();
    this.leafLayer.dispose();
    this.slimeLayer.dispose();
    this.glassWear?.dispose();
    this.env.dispose();
    this.reflectionProbe.dispose();
    this.poolMirror.dispose();
    this.glowPool?.dispose();
    this.glowPool = null;
    this.lampPool?.dispose();
    this.depthOfField.dispose();
    this.lightShafts.dispose();
    this.frame.dispose();
    for (const material of this.shadowStandIns) material.dispose();
    this.shadowStandIns = [];
    this.renderer.dispose();
  }
}

// Hook-only scenery is drawn behind the solid geometry it sits among in the 2D
// renderer, and the 3D one says the same thing with depth instead of order (see
// `BodyVisual`). Exported so the 2D overlay and this agree about which bodies
// they are each responsible for.
export function isPassThroughScenery(body: CollisionObject2D): boolean {
  return body.passable;
}

// `clone()` that keeps a material's shader patches. Three's `copy` carries every
// parameter but NOT `onBeforeCompile` or `customProgramCacheKey`, which are
// instance overrides - so a plain clone of a patched material (the water's) is
// silently an unpatched one.
function cloneWithPatches<M extends THREE.Material>(src: M): M {
  const clone = src.clone() as M;
  const own = (k: string): boolean => Object.prototype.hasOwnProperty.call(src, k);
  if (own("onBeforeCompile")) clone.onBeforeCompile = src.onBeforeCompile;
  if (own("customProgramCacheKey")) clone.customProgramCacheKey = src.customProgramCacheKey;
  return clone;
}
