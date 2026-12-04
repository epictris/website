// Entry point: fixed-timestep loop driving the level, live input and renderer.

import { Vec2 } from "./engine/vec2";
import { BallLevel, FINISH_LINGER_FRAMES, type BallKind } from "./level/ballLevel";
import { SlackChain } from "./classes/slackChain";
import { BallInputSource } from "./input/ballInput";
import { BUTTON_BITS, InputTrace } from "./input/inputTrace";
import { drawProbeOutline, renderBall } from "./render/renderer";
import { Scene3D } from "./render3d/scene";
import { isDepthOfFieldLevel, isReflectionLevel } from "./render/settings";
import { BALL_ZOOM, type Camera } from "./render/camera";
import { clientToView, fitCanvas, VIEW_HEIGHT, VIEW_WIDTH, viewTransform } from "./render/viewport";
import { CameraController } from "./render/cameraController";
import { PerfProbe } from "./render/perfProbe";
import { drawPerfHud } from "./render/perfHud";
import { drawOpeningFade, openingFadeAlpha } from "./render/openingFade";
import { SparkSystem } from "./render/sparks";
import { DebrisSystem } from "./render/debris";
import { LeafShed } from "./render/leafShed";
import { VineSlime } from "./render/vineSlime";
import { ChainRetract } from "./render/chainRetract";
import { ChainSnap } from "./render/chainSnap";
import { NO_ORBIT } from "./render3d/space";
import type { ViewCapture } from "./render3d/viewCapture";
import { waterShimmer } from "./render3d/water";
import { glassOptionsFrom } from "./render3d/glassMaterial";
import { ballRimFrom } from "./render3d/ballRim";
import { ballReflectionFrom } from "./render3d/ballReflection";
import { DEFAULT_LEVEL, LEVELS, listedLevels } from "./level/registry";
import { spawnAtCheckpoint } from "./level/levelFormat";
import {
  digestBall,
  recordingDeserializer,
  serializeInput,
  worldDigestBall,
  type Recording,
  type WorldDigest,
} from "./sim/trace";
import { RunRecording } from "./sim/runRecording";
import type { FrameInput } from "./input/frameInput";
import type { IInputSource } from "./input/frameInput";
import { levelFromRecording } from "./sim/replay";
import { handleReplayKey, ReplayTransport, type ReplayHost } from "./sim/replayTransport";
import { drawReplayHud, replayBarFrame, replayBarFrameAtX } from "./render/replayHud";
import { PlaytestRecorder } from "./playtest/recorder";
import {
  ADMIN_API,
  DIGEST_EVERY,
  INGEST_PATH,
  PAUSE_RESET_MS,
  type Device,
  type EndReason,
} from "./playtest/protocol";
import { selfReplayLine, verifySelfReplay } from "./sim/selfReplay";
import { verifySelfReplayOffThread } from "./sim/selfReplayOffThread";
import { showToast } from "./render/toast";
import { showCompletionForm } from "./render/completionForm";
import { readProgress, writeProgress } from "./render/progress";
import { levelHref, progressKey } from "./render/difficulty";
import { GlassShards } from "./render/glassShards";
import { submitFeedback } from "./playtest/feedback";
import { LoadingScreen } from "./render/loadingScreen";
import { SettingsMenu } from "./render/settingsMenu";
import { SoundSystem } from "./audio/soundSystem";
// The tree this page was served from, not the commit the dev server booted at
// (see src/sim/treeStamp.ts).
import { commit, dirty, srcHash } from "virtual:tree-stamp";
// ...and the bytes of each authored LEVEL file, which is the narrower stamp a
// piece of feedback is about (see src/sim/treeStamp.ts).
import { levelHashes } from "virtual:level-hashes";

const STEP = 1 / 60;
// One real-time step plus at most one step of catch-up per rendered frame, and
// any deeper debt is shed (see the loop). Five used to be the spiral-of-death
// guard, and five IS the spiral on a machine that cannot afford one: a sim step
// over the render budget put the accumulator permanently behind, every frame
// ran the full five steps, and a vine hang that renders at 75 fps when caught
// up was pinned at 13 fps in 76 ms frames - a 5x amplification of being maybe
// 2x over budget (measured, session-198f at 4x CPU). Shedding the debt trades
// that for sim time running slightly slower than the wall while overloaded,
// which degrades gracefully and recovers instantly.
const MAX_STEPS_PER_FRAME = 5;


// Two canvases stacked on the play frame (see index.html): the WebGL scene
// underneath, and the 2D one on top carrying everything that is genuinely 2D.
// The top canvas keeps the pointer events and the 2D context; the bottom one is
// handed to `Scene3D` and never touched again here.
const canvas = document.getElementById("game") as HTMLCanvasElement;
const sceneCanvas = document.getElementById("scene") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;

// The view is a fixed 16:9 frame (see render/viewport.ts), so the camera's
// viewport is a constant: the window changes how big that frame is drawn, never
// how much world is inside it.
const camera: Camera = {
  position: Vec2.ZERO,
  zoom: BALL_ZOOM,
  viewportWidth: VIEW_WIDTH,
  viewportHeight: VIEW_HEIGHT,
};
// The camera is driven by the controller (eased follow + camera regions);
// `camera.zoom` is its output, so the framing scale lives here instead.
const cameraCtl = new CameraController();

// Where the frame lands on the canvas — refreshed on resize, since it carries
// the display's DPR as well as the fit.
let view = viewTransform(VIEW_WIDTH, VIEW_HEIGHT);

const params = new URLSearchParams(location.search);

// Level selection via ?level=NAME.
//
// `DEFAULT_LEVEL` is a FALLBACK here and no longer the meaning of a bare URL:
// on `index.html` a page with no `?level=` is the level select and this module
// was never imported at all (see `paintMenu` in render3d/store.ts, and the
// module tag in index.html). What still reaches here with nothing asked for is
// `shot.html` and `cli shot`, which have no menu and want a level to build.
//
// An unknown `?level=` is the store's to answer as well - it shows the menu
// with a line saying so, rather than silently playing something else - so by
// the time this runs the name is one the registry has.
const levelId = ((): string => {
  // The menu page plays the introduction, whatever its URL says (see
  // `choosing` below, and `introOf` in render3d/store.ts, which loaded it).
  if (window.__ropeChoose === true && params.get("replay") === null) {
    return listedLevels().find((l) => l.intro)?.id ?? DEFAULT_LEVEL;
  }
  const requested = params.get("level") ?? DEFAULT_LEVEL;
  return LEVELS[requested] ? requested : DEFAULT_LEVEL;
})();
const levelSpec = LEVELS[levelId]!;
// The bytes of the level FILE this page is playing, when it has one (see
// `virtual:level-hashes`). "" for a level compiled in rather than authored on
// disk, which is every `TEST_*` rig.
const levelHash = levelHashes[levelId] ?? "";
// What the feedback form calls this level. The registry id is a key; the title
// is what the player has just played (see `LevelMetaData.title`).
const levelTitle = levelSpec.data.meta?.title ?? levelId;
const baseZoom = BALL_ZOOM;
// THE MENU PAGE. A bare `/` (or a `?level=` nobody has) is the difficulty
// select, and it is shown AFTER the level has loaded rather than before: this
// page boots the intro level behind the loading bar - downloaded, warmed and
// prewarmed with both balls - and only then offers Normal and Hard, so the
// pick starts the run at once (see `chooseDifficulty`). The store decided this
// before the app existed (`window.__ropeChoose`, see render3d/store.ts).
const choosing = window.__ropeChoose === true && params.get("replay") === null;
// The difficulty, which is the ball: `?ball=glass` is Hard, the glass ball
// that breaks on the first solid thing it touches, and anything else is the
// iron ball (see `BallLevelOptions`). Fixed for the page once the run starts,
// like the level - on the menu page, by the pick.
let ballKind: BallKind = params.get("ball") === "glass" ? "glass" : "iron";
// Where this page's progress is kept, which is per difficulty: finishing Hard
// is not finishing Normal (see `progressKey`).
const progressId = (): string => progressKey(levelId, ballKind);

// Render mode: the ball & chain plays in 3D. `?render=2d` forces the 2D path -
// it is the escape hatch for a machine with no working WebGL, and the mode
// `shot.html` and `cli shot` implicitly use.
const wants3d = (params.get("render") ?? "3d") === "3d";

// The alignment probe (`?probe3d=1`): a known world rect drawn as a box in the
// 3D scene and as an outline on the 2D overlay. They must coincide exactly, at
// every zoom and camera position (see `drawProbeOutline`). Placed at the spawn,
// so it is in frame the moment the page loads.
const wantsProbe = params.get("probe3d") !== null;

// A machine with no WebGL gets the 2D renderer rather than a blank page, so a
// failure here is a downgrade and never a crash.
const scene3d = ((): Scene3D | null => {
  if (!wants3d) return null;
  try {
    return new Scene3D(sceneCanvas);
  } catch (err) {
    console.warn("[render3d] WebGL unavailable, falling back to the 2D renderer:", err);
    return null;
  }
})();
if (!scene3d) sceneCanvas.style.display = "none";

// `?dof=off|low|medium|high` starts this visit at that depth of field instead
// of the player's setting, without storing it (see render3d/depthOfField.ts):
// a frame-time reading names its setting in its own URL. The panel still
// changes it from there.
const dofParam = params.get("dof");
const dofOverride = isDepthOfFieldLevel(dofParam) ? dofParam : null;
// `?reflections=off|low|high` starts this visit at that setting, as `?dof=`
// does; `?probe=0` is `?reflections=off`, the older name.
const reflectionsParam = params.get("probe") === "0" ? "off" : params.get("reflections");
const reflectionsOverride = isReflectionLevel(reflectionsParam) ? reflectionsParam : null;
// `?mirror=0` turns the pools' mirror off, likewise (render3d/planarReflection.ts).
if (scene3d && params.get("mirror") === "0") scene3d.setPoolMirror(false);
// TEMPORARY: `?shimmer=0` turns the water's ripple light bands off, for an A/B
// (render3d/water.ts, `waterShimmer`).
if (params.get("shimmer") === "0") waterShimmer.value = 0;
// `?glasswall=<mm>` sets the Hard ball's wall (`solid` for a solid ball), and
// TEMPORARY `?glasstint=R,G,B` tints the glass, for an A/B
// (render3d/glassMaterial.ts `glassOptionsFrom`).
glassOptionsFrom(params);
ballRimFrom(params);
ballReflectionFrom(params);

// `?dpr=N` draws the frame at a device pixel ratio this display does not have,
// so the fill cost a 4K or HiDPI player pays can be read on a 1080p desk (see
// `fitCanvas`). Everything above the canvas is unaffected: the frame is still
// 1920x1080 view pixels, so the picture is identical and only the number of
// fragments behind it changes. Debug only, and never set in production.
//
// Clamped to 4 because the buffer grows with its SQUARE: at 4 a 1080p window is
// already drawing 33 MP a frame, and a fat-fingered `?dpr=40` would ask for a
// buffer no driver will allocate and lose the context instead of reporting a
// number.
const dprOverride = ((): number | null => {
  const raw = params.get("dpr");
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 4) : null;
})();

// The S panel (see render/settingsMenu.ts). Opening it pauses a live run, the
// way the completion panel's freeze does and for the same reason: the player is
// pointing at a panel, not playing.
const settingsMenu = new SettingsMenu({
  apply: (settings) => {
    resize();
    scene3d?.setDepthOfField(settings.depthOfField);
    scene3d?.setReflections(reflectionsOverride ?? settings.reflections);
    sound.setVolume(settings.sound);
  },
  drawnSize: () => ({ width: canvas.width, height: canvas.height }),
  opened: () => {
    // The cursor comes back so the panel can be pointed at (see
    // `completeLevel`); the lock is re-taken by the next press in the level.
    document.exitPointerLock?.();
    document.documentElement.style.cursor = "";
  },
  closed: () => {
    // Time spent in the panel is not time the sim is behind by (see
    // `retryLevel`).
    accumulator = 0;
    hidePointer();
  },
});

function resize(): void {
  const maxWidth = settingsMenu.current.resolution.width;
  view = scene3d
    ? fitCanvas([sceneCanvas, canvas], dprOverride, maxWidth)
    : fitCanvas(canvas, dprOverride, maxWidth);
  scene3d?.resize();
  settingsMenu.refresh();
}

resize();
scene3d?.setDepthOfField(dofOverride ?? settingsMenu.current.depthOfField);
scene3d?.setReflections(reflectionsOverride ?? settingsMenu.current.reflections);
window.addEventListener("resize", resize);

// The grey screen `index.html` painted before this module existed, with its bar
// already filling (the inline store has been downloading since first paint - see
// render3d/store.ts). All that is left for the app is to wait for the assets and
// take the screen off: `boot()` at the bottom does the first, and the first
// drawn frame does the second, so nothing is simulated behind it.
const loading = new LoadingScreen();

// Replay mode (`?replay=NAME.json`, fetched from the dev server's public dir):
// feed a recorded session's input stream through the real frame loop instead of
// live input. Same fixed step, same renderer, same digests - it exists so a
// recorded perf complaint can be reproduced on the live page exactly, with
// `?hud=1`/`window.__perf` reading where the frames go. After the last recorded
// frame the final input repeats for ever, holding the end pose steady for a
// settled reading.
//
// The transport (play/pause, speed, seeking) is `sim/replayTransport.ts`; it
// owns WHEN a step runs and nothing else, so the sim sees the recorded inputs in
// the recorded order however the bar is being dragged. Null until the recording
// has landed, which is also what holds the loop still while it is in flight: a
// page that spent the fetch simulating the URL's level on live input would open
// on a run nobody recorded and then throw it away.
let replay: ReplayTransport | null = null;
// The recording being watched. Every level built for the rest of the session
// comes from it (see `makeLevel`): a replayed run that resets mid-way - a jump
// press, a kill zone - has to rebuild the level the RECORDING was played on,
// and the URL's level is not it for a bundle that carries its own geometry or
// started from a checkpoint.
let replayRec: Recording | null = null;
// A build happened while a seek was passing through it, so the 3D scene is of
// bodies that no longer exist (see `buildRun`).
let sceneStale = false;
const replayName = params.get("replay");
// The aim the RECORDED player had on the frame being replayed, drawn where the
// live reticle would be: a replay watched without it shows a ball steering
// itself. Null when the recording says "not aiming", which the ball's input
// source encodes as the ball's own position at sample time (see
// BallInputSource.sample); the replay is exact, so that is an equality test
// against the ball before the step.
let replayAim: Vec2 | null = null;

function recordedAim(l: BallLevel, input: FrameInput): Vec2 | null {
  const aim = input.mouseWorldPosition;
  const origin = l.ball.globalPosition;
  if (aim.x === origin.x && aim.y === origin.y) return null;
  return aim;
}

// The level as it will be played: `?checkpoint=NAME` moves `player` to the named
// spawn (see `CheckpointData`), so an area halfway through a level can be
// played over and over without swinging out to it first.
//
// Resolved ONCE, here, rather than per build: the level is rebuilt on every
// reset, and a warning about a misspelt name printed on each of them would be a
// console filling up with one mistake. Every level built from it - the first,
// and every one a killzone reset makes - starts at the same place, which is the
// whole point of asking for a checkpoint rather than dragging the spawn.
const checkpoint = params.get("checkpoint");
const levelData = spawnAtCheckpoint(levelSpec.data, checkpoint);

function makeLevel(): BallLevel {
  // While a recording is being watched, every build in the session is the
  // recording's - the first one and every one a reset makes. Built from the URL
  // instead, a replay that crossed a kill zone carried on against the level the
  // page was opened with, which for a self-contained bundle (editor export) or
  // a run played from a checkpoint is a different level entirely, and the frames
  // after the reset were then evidence about nothing.
  if (replayRec) return levelFromRecording(replayRec);
  return new BallLevel(levelData, { ball: ballKind });
}

let level = makeLevel();

// The hook's sparks (see render/sparks.ts). One system for the session: it is
// fed the sim's per-frame events, advanced on the render clock, and cleared
// with the level.
const sparks = new SparkSystem();
// The chunks breakable geometry comes apart into (see render/debris.ts): the
// same shape as the sparks, and for the same reason - the sim hands it one fact
// per break and it owns everything else.
const debris = new DebrisSystem();
// The leaves the cuff knocks off ivy (see render/leafShed.ts), and the slime it
// flings off a vine it grabs or slides along (see render/vineSlime.ts): the
// sparks' shape again - each reads each step, flies on the render clock, and
// is cleared with the level.
const leaves = new LeafShed();
const slime = new VineSlime();
// The glass ball's shards (see render/glassShards.ts): the debris' shape again,
// fed the sim's one fact per break, drawn by the 3D scene (or the 2D canvas on
// the 2D path), and cleared with the level.
const shards = new GlassShards();
// In 3D the pieces land on what the scene draws (render3d/shardCollision.ts).
shards.useCollision(scene3d);
// The released chain reeling back in (see render/chainRetract.ts): the same
// shape as the sparks - it watches the sim each step, runs on the render
// clock, and is cleared with the level.
const chainRetract = new ChainRetract();
// A chain that snapped (see render/chainSnap.ts): the same shape again, and on
// always.
const chainSnap = new ChainSnap();
// The sound (see audio/soundSystem.ts, docs/sound.md): the sparks' shape too -
// it watches each step and is scheduled once a rendered frame.
const sound = new SoundSystem(settingsMenu.current.sound);

// Runs this page has played: the input trace stamps its events with it, so a
// click can be laid beside the frames of the run it landed in.
let resets = 0;

// A fresh level to play, and everything that watched the dead one cleared.
//
// The reset path and the replay transport's rebuild are the same act - a run
// starting from a build - so they are one function: a transport that built its
// levels its own way would be replaying a session the page cannot produce.
function buildRun(): void {
  level = makeLevel();
  // A restart must not carry the dead level's embers, nor the rubble of a wall
  // that is standing again.
  sparks.reset();
  debris.reset();
  leaves.reset();
  slime.reset();
  shards.reset();
  chainRetract.reset();
  chainSnap.reset();
  level.onReset = reset;
  recording.clear();
  // A reset builds a new level, so it builds a new scene: every extrusion in it
  // belongs to bodies that no longer exist. Held off while a seek is passing
  // through a build on its way somewhere - the scene it would build is of a
  // frame nobody is going to look at, and rebuilding it is the most expensive
  // thing on the page - and paid once where the seek lands (see `seekEnded`).
  if (replay?.seeking) {
    sceneStale = true;
    return;
  }
  buildScene();
  // Easing in from wherever the camera died would be a swoop across the level.
  cameraCtl.snap();
}

function reset(): void {
  buildRun();
  resets++;
  // The recording's runs are not written down in it (a bundle is a flat frame
  // list), so the transport learns their boundaries from the resets it steps
  // through - which is what makes a seek back into the current run cheap.
  replay?.noteReset();
}
level.onReset = reset;

let probeRect: { x: number; y: number; w: number; h: number } | null = null;

function buildScene(): void {
  if (!scene3d) return;
  scene3d.setLevel(level);
  if (wantsProbe) {
    const at = level.cameraRenderPosition(1);
    probeRect = { x: at.x, y: at.y, w: 4, h: 2 };
  }
  scene3d.setProbe(probeRect);
}
buildScene();

// The difficulty select is up (see `chooseDifficulty`).
let menuUp = false;
const ballInput = new BallInputSource(
      canvas,
      camera,
      () => level.ball.globalPosition,
      // Always the one driving, EXCEPT while a recording is being watched: the
      // aim on screen there is the recorded player's, this source steers
      // nothing, and a source that believes it is driving would take the
      // pointer lock off the first click on the transport bar (see
      // `AimPointer.requestLock`). The game otherwise has no second mode to be
      // idle in, which is the editor's case and not this one.
      //
      // Nor while the difficulty select is up, for the same reason: its Go
      // Fullscreen button raises a `fullscreenchange`, and a lock taken off
      // that would leave the menu with no pointer to be clicked with. Chrome
      // refuses a lock asked for from there anyway (see `AimPointer`), which
      // is the browser's rule and not this page's.
      () => replayName === null && !menuUp,
      // The canvas hides the OS pointer here (below) and the reticle stands in
      // for it, so the aim may be given a position of its own before the first
      // move (see `AimPointer`). A test run from the editor passes nothing here:
      // the arrow is still on screen there, and the aim has to stay under it -
      // and nor does a replay, which keeps the desktop cursor for the bar.
      replayName === null,
    );
// The ball controller draws its own aim reticle (clamped to the chain's reach),
// so the OS cursor would be a second, misleading pointer — hide it. On the
// CANVAS only: the rest of the page keeps the desktop cursor, because the
// loading screen ends at a button and a button is aimed at with the pointer the
// player can see (see `index.html`).
//
// Never while a recording is being watched: the reticle there is the RECORDED
// player's aim and the pointer is the hand on the transport bar, so taking the
// cursor away would leave the scrub bar to be dragged blind.
if (replayName === null) canvas.style.cursor = "none";
const input: IInputSource = ballInput;

// The raw DOM button story, downloaded beside the frames (see
// input/inputTrace.ts): the frames say what the sim sampled, this says what
// the browser delivered, and a dropped click is found by which one lacks it.
const inputTrace = new InputTrace(
  canvas,
  () => ({ run: resets, frame: level.frame }),
  () => BUTTON_BITS.ball,
);
inputTrace.install();

// Full-session recording — press P to download a replayable bundle. A bundle
// must start at level start to replay deterministically, so the inputs aren't
// trimmed; it resets whenever the level resets. The digests it is checked
// against - the avatar's and the whole world's (see WorldDigest) - are kept
// in full for the last thirty seconds and one a second before that, or a tab
// left in a level runs out of memory (see sim/runRecording.ts).
const recording = new RunRecording();
// The held mask of the most recent sampled frame, which is the hand the NEXT
// level's first frame is stepped from: the input source's previous-frame state
// survives a reset, so a jump still held on the frame after the one that reset
// the level is held, not pressed. A recording that begins there has to say so
// (see `Recording.heldAtStart`).
let lastHeld = 0;
let recHeldAtStart = 0;

function worldDigestOf(l: BallLevel): WorldDigest {
  return worldDigestBall(l);
}

// Production playtest recording (see playtest/recorder.ts): on in a production
// build, off while replaying, and `?record=1` / `?record=0` override either
// way so the whole path can be exercised against a local `serve.ts`.
const recordWanted =
  replayName === null && (params.has("record") ? params.get("record") !== "0" : import.meta.env.PROD);

function detectDevice(): Device {
  if (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) return "touch";
  try {
    if (navigator.getGamepads?.().some((g) => g !== null)) return "gamepad";
  } catch {
    // Gamepad access can throw under a restrictive permissions policy; a mouse
    // is then as good a guess as any.
  }
  return "mouse";
}

// `?player=NAME` on an invite link names the first session; it is remembered so
// the name still arrives when the friend comes back by the bare URL.
function playerNick(): string | null {
  const fromUrl = params.get("player")?.trim().slice(0, 40) || null;
  try {
    if (fromUrl) localStorage.setItem("playtest.nick", fromUrl);
    return fromUrl ?? localStorage.getItem("playtest.nick");
  } catch {
    return fromUrl;
  }
}

// The session opens with the run: at once on a page loaded at a level, and on
// the menu page at the pick, which is when the ball it was played with is known
// (see `chooseDifficulty`). A menu nobody picks from records nothing.
let recorder: PlaytestRecorder | null = null;
function openSession(): void {
  recorder = recordWanted
    ? new PlaytestRecorder(INGEST_PATH, {
        commit,
        dirty,
        srcHash,
        level: levelId,
        // The named spawn this page was opened at, so a run streamed from an
        // invite link with `?checkpoint=` replays from where it was played.
        ...(checkpoint ? { checkpoint } : {}),
        // ...and the ball, so a Hard run replays as glass (see `Recording.ball`).
        ...(ballKind === "glass" ? { ball: "glass" as const } : {}),
        // The authored level's own bytes, so a run can be joined to the feedback
        // about the same level file (see `SessionMeta.levelHash`).
        ...(levelHash ? { levelHash } : {}),
        nick: playerNick(),
        device: detectDevice(),
        ua: navigator.userAgent,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        dpr: window.devicePixelRatio,
        render: scene3d ? "3d" : "2d",
      })
    : null;
  recorder?.startRun(levelId, 0);
}
if (!choosing) openSession();

// Restart the level from outside a physics step: the page was hidden for long
// enough that continuing would be a run with a gap in it the fixed step never
// saw, or it came back out of the back/forward cache after its run was ended.
function restartRun(reason: EndReason | null): void {
  if (reason) recorder?.endRun(reason);
  reset();
  recHeldAtStart = lastHeld;
  recorder?.startRun(levelId, lastHeld);
}

let hiddenAt: number | null = null;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    hiddenAt = performance.now();
    recorder?.flush(true);
  } else if (hiddenAt !== null) {
    const away = performance.now() - hiddenAt;
    hiddenAt = null;
    if (recorder?.isRunOpen && away > PAUSE_RESET_MS) restartRun("pause");
  }
});
window.addEventListener("pagehide", () => recorder?.endRun("unload", true));
window.addEventListener("pageshow", (e) => {
  if (e.persisted && recorder && !recorder.isRunOpen) restartRun(null);
});

function downloadRecording(): void {
  const rec: Recording = {
    // THE LEVEL THAT WAS SIMULATED, which on a replay page is the RECORDING's
    // and not the URL's. A P press while watching a replay is the browser's own
    // re-simulation of that run - which is exactly what a browser-versus-bun
    // check wants - and labelling it with `?level=`'s fallback made the export
    // claim to be a run of `BALL` that diverged on frame 1 against a level it
    // had never touched. Its geometry, its checkpoint and its spawn all come
    // from the recording too (see `makeLevel`), so all three follow it here.
    level: replayRec?.level ?? levelId,
    // `data` AND `controller` together, because they are one statement: a
    // self-contained bundle builds from its embedded geometry and `controller`
    // is what says which driver it was played with (see `Recording.controller`).
    // Carrying the geometry without it re-exported a ball run as a grapple one,
    // which can no longer be replayed at all.
    ...(replayRec?.data ? { data: replayRec.data } : {}),
    ...(replayRec?.controller ? { controller: replayRec.controller } : {}),
    // A bundle names its level rather than embedding it, so a run from a named
    // spawn has to say so or its replay starts at the level's own spawn and
    // diverges on frame 1 (see `Recording.checkpoint`).
    ...(replayRec ? (replayRec.checkpoint ? { checkpoint: replayRec.checkpoint } : {}) : checkpoint ? { checkpoint } : {}),
    // The ball, which the level's data cannot say (see `Recording.ball`): the
    // recording's on a replay page, this page's otherwise.
    ...((replayRec ? replayRec.ball : ballKind === "glass" ? "glass" : undefined) === "glass"
      ? { ball: "glass" as const }
      : {}),
    git: commit,
    dirty,
    srcHash,
    heldAtStart: recHeldAtStart,
    ...recording.bundle(),
    inputTrace: inputTrace.bundle(),
  };
  // Before the file leaves: does this bundle reproduce HERE? The browser and bun
  // once disagreed on a 1e-17 m overlap and nothing in this path could know it,
  // so the disagreement surfaced hours later on someone else's machine and read
  // as a physics bug (see sim/selfReplay.ts). Run in a worker: on the page's
  // own thread it froze the game ~0.35 ms per recorded frame, at the press.
  // Reported either way.
  const name = `session-${rec.frames.length}f.json`;
  showToast(`${name}\nself-replay: checking…`);
  void verifySelfReplayOffThread(rec)
    .catch((err: unknown) => {
      console.warn(`[self-replay] ${String(err)}; checking on the page instead`);
      return verifySelfReplay(rec);
    })
    .then((verdict) => {
      rec.selfReplay = verdict;
      showToast(`${name}\n${selfReplayLine(verdict)}`, verdict.identical ? "ok" : "warn");
      const blob = new Blob([JSON.stringify(rec)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    });
}
// Debug overlay toggle. Render-side only — deliberately outside the
// deterministic FrameInput stream so toggling never affects recordings.
let showDebug = false;
window.addEventListener("keydown", (e) => {
  // A key typed into a field is text, not a command: the completion panel's
  // comment box used to download a bundle on every "p" in it.
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
  // S is the settings panel. Not over the completion panel, which has stopped
  // the level and owns the screen.
  if (e.code === "KeyS" && !frozen && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    settingsMenu.toggle();
  }
  if (e.code === "KeyP") downloadRecording();
  if (e.code === "KeyL") showDebug = !showDebug;
  // The pieces' debug geometry, all of it at once - to see what the level's
  // look is with nothing drawn over it.
  if (e.code === "KeyG" && scene3d) scene3d.setDebugShown(!scene3d.debugGeometryShown);
  if (e.code === "F3") {
    // The browser's own F3 is find-again; a game with an instrument panel on
    // that key does not want it.
    e.preventDefault();
    showPerfHud = !showPerfHud;
  }
  if (e.code === "F4") {
    e.preventDefault();
    captureView();
  }
});

// F4: THE VIEW CAPTURE. One JSON object that puts `cli shot --view` on the same
// picture - the camera's point, orbit and zoom in the units `cli shot` takes -
// so a report of "a hole here" is a replayable command rather than a guess at
// the camera. The numbers are read off the camera
// the last frame was drawn with; nothing is computed. The clipboard may refuse
// (a pointer-locked fullscreen page, a browser without the permission), so the
// console line is the record and the toast says which one happened.
function captureView(): void {
  const capture: ViewCapture = {
    level: levelId,
    at: [round4(camera.position.x), round4(camera.position.y)],
    // The game draws head-on (`NO_ORBIT`, see the render call).
    orbit: [0, 0],
    zoom: round4(camera.zoom),
    tree: dirty ? `${commit}+dirty` : commit,
    srcHash,
  };
  const text = JSON.stringify(capture);
  console.info(`[view] ${text}`);
  void Promise.resolve()
    .then(() => navigator.clipboard.writeText(text))
    .then(
      () => showToast("view copied"),
      () => showToast("view logged (clipboard refused)", "warn"),
    );
}
const round4 = (v: number): number => Math.round(v * 1e4) / 1e4;

// What the replay transport drives. It decides when a step runs; the level, the
// scene, the particles and the bundle buffers are all the page's, and this is
// the whole of what it is allowed to do to them.
const replayHost: ReplayHost = {
  rebuild: buildRun,
  step: stepLevel,
  seekEnded: () => {
    // The sparks and the debris are of the frames the seek passed through, not
    // of the one it landed on, and the reeling chain watched a run cross the
    // level in a handful of rendered frames.
    sparks.reset();
    debris.reset();
    leaves.reset();
    slime.reset();
    shards.reset();
    chainRetract.reset();
    chainSnap.reset();
    if (sceneStale) {
      buildScene();
      sceneStale = false;
    }
    // The camera has been following an avatar that teleported. Easing in from
    // where it was left would be the swoop a reset avoids for the same reason.
    cameraCtl.snap();
  },
};

// The frame under the pointer on the scrub bar, or null when the pointer is
// elsewhere: what a click would seek to, drawn under the pointer so the click
// can be aimed before it is made.
let replayHover: number | null = null;

// The transport's keys, and its scrub bar. Installed only while a recording is
// being watched: they are the replay page's interface and they must not exist on
// the played one, where space is a button and the arrows are movement.
if (replayName) {
  window.addEventListener("keydown", (e) => {
    if (!replay) return;
    // The page scrolls on space and the arrows, and a scrolled page is a game
    // canvas sliding out of the window.
    if (handleReplayKey(replay, e)) e.preventDefault();
  });
  let scrubbing = false;
  const barFrameAt = (e: PointerEvent): number | null => {
    if (!replay) return null;
    const at = clientToView(canvas, e.clientX, e.clientY);
    return replayBarFrame(view, at.x, at.y, replay.frames.length);
  };
  canvas.addEventListener("pointerdown", (e) => {
    const frame = barFrameAt(e);
    if (frame === null || !replay) return;
    scrubbing = true;
    canvas.setPointerCapture(e.pointerId);
    replay.seek(frame);
  });
  canvas.addEventListener("pointermove", (e) => {
    replayHover = barFrameAt(e);
    if (!scrubbing || !replay) return;
    // A drag that has grabbed the bar follows the pointer's HORIZONTAL wherever
    // it goes: a hand dragging a scrubber wanders off it, and a drag that let go
    // the moment it left the panel would be a scrubber that fights back.
    //
    // A seek per pointer move, and the transport takes the newest target: a
    // rewind that has not landed yet is abandoned for wherever the hand has got
    // to, rather than queueing up every frame it passed over.
    const at = clientToView(canvas, e.clientX, e.clientY);
    replay.seek(replayBarFrameAtX(view, at.x, replay.frames.length));
  });
  const endScrub = (e: PointerEvent): void => {
    if (!scrubbing) return;
    scrubbing = false;
    canvas.releasePointerCapture(e.pointerId);
  };
  canvas.addEventListener("pointerup", endScrub);
  canvas.addEventListener("pointercancel", endScrub);
  canvas.addEventListener("pointerleave", () => {
    replayHover = null;
  });
}

// Three places a replay can come from: a file under `public/` (the original,
// for a bundle copied there by hand), `prod/<name>` for a pulled production run
// the dev server serves out of `playtests/prod/`, and `run:<id>` for a run
// fetched straight from the production store, which is what the admin page's
// Watch button opens. The last two are the same bundle at different distances.
function replaySource(name: string): string {
  if (name.startsWith("run:")) return `${ADMIN_API}/runs/${encodeURIComponent(name.slice(4))}`;
  if (name.startsWith("prod/")) return `/playtests/${name}`;
  return `/${name}`;
}

if (replayName) {
  void (async () => {
    const res = await fetch(replaySource(replayName));
    if (!res.ok) {
      showToast(`replay ${replayName}: ${res.status} ${res.statusText}`, "warn");
      return;
    }
    const rec = (await res.json()) as Recording;
    // A run played on a different tree is still worth watching, but it is
    // evidence about that tree and not this one, and the page says so before
    // the first frame rather than leaving it to be noticed.
    if (rec.srcHash && rec.srcHash !== srcHash) {
      showToast(`recorded on ${rec.git ?? rec.srcHash}, this page is ${commit}: the tree differs`, "warn");
    }
    const deserialize = recordingDeserializer(rec);
    const frames = rec.frames.map(deserialize);
    // A self-contained recording (level-editor export) carries its own
    // geometry; play it on that, not on the registry level the URL named. Set
    // before the build, because it is what the build reads (see `makeLevel`).
    replayRec = rec;
    buildRun();
    replay = new ReplayTransport(frames, replayHost);
    // A live handle on the transport, like `window.__perf` is on the probe: a
    // script driving the page (a grab, a headless check) can pause it, seek it
    // and read where it landed without going through the keyboard.
    (window as unknown as { __replay: ReplayTransport }).__replay = replay;
  })();
}

let last = -1;
let accumulator = 0;
// The previous frame callback's wall time, spent in the interval this frame's
// `dt` measures (see `cpuMs` in the loop).
let lastCpuMs = 0;
let fps = 0;

// What the renderer is costing on THIS machine, which is the one thing a
// headless grab cannot report (see render/perfProbe.ts). `window.__perf` is a
// live handle a script can read; the HUD puts the same numbers on the overlay
// for a human. The probe itself is always on - it is a few adds a frame and one
// sort a second - and only the HUD is opt-in.
const perf = new PerfProbe();
(window as unknown as { __perf: typeof perf.snapshot }).__perf = perf.snapshot;
// ...and one on the sound, so a script can read what it played and how loud
// the output is (`AudioOut.stats`) - headless, where nothing can listen.
(window as unknown as { __sound: SoundSystem }).__sound = sound;
// A live handle on the level being played, the way `__perf` is one on the probe
// and `__replay` is one on the transport: a script driving the page - a grab, a
// headless check of the completion flow - can read where the sim has got to and
// reach into it without going through the keyboard.
//
// A GETTER, because the level is replaced on every reset and a captured
// reference would be of a run that has ended.
Object.defineProperty(window, "__level", { get: () => level, configurable: true });
// And one on the 3D scene, so a script measuring frame time on a real GPU can
// switch a renderer setting (`setDepthOfField`, `setReflectionProbe`, `setPoolMirror`) inside one
// page and interleave the readings, rather than reloading between them.
(window as unknown as { __scene3d: Scene3D | null }).__scene3d = scene3d;
// The visual chain drape may not cost gameplay a frame: past this much of a
// step it stops iterating and the next step picks up the slack (literally).
// Half a millisecond is 3% of the 60 Hz step and several times what the drape
// costs on an idle machine, so it bites only when the machine is behind - a
// throttled tab, a weak laptop - which is exactly when the sim needs the time.
SlackChain.timeBudgetMs = 0.5;
// `?hud=1` opens the page with it up; F3 toggles it while playing, because the
// frames worth looking at are the ones being played rather than the ones after a
// reload with a different URL.
let showPerfHud = params.get("hud") !== null;

// The JS heap, read on its own slow cadence. `performance.memory` is a
// Chromium-only getter that walks bookkeeping rather than reading a counter, and
// the heap is a level that moves in seconds - reading it every frame would put
// the HUD's own cost into the frame it is measuring. Null everywhere the getter
// does not exist, which the HUD reports as unavailable rather than as 0 MB.
const HEAP_POLL_MS = 250;
let heapMb: number | null = null;
let heapLimitMb: number | null = null;
let heapPolledAt = -Infinity;

function pollHeap(now: number): void {
  if (now - heapPolledAt < HEAP_POLL_MS) return;
  heapPolledAt = now;
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } })
    .memory;
  if (!memory) return;
  heapMb = memory.usedJSHeapSize / (1024 * 1024);
  heapLimitMb = memory.jsHeapSizeLimit / (1024 * 1024);
}

// What the steps of the rendered frame being built have cost, and how many
// there were, for the perf panel. Module level because `stepLevel` is: it runs
// a few times in a played frame, a couple of dozen in a fast-forwarded one and
// as many as the budget buys in a seeking one, and a closure minted per
// rendered frame to carry two numbers is allocation the loop does not need.
let frameSimMs = 0;
let frameSteps = 0;

// One sim step on one input, plus everything outside the sim that watches it.
// The live loop and the replay transport both come through here, so a replayed
// frame is stepped by the same code as a played one.
//
// `seeking` is a replay passing through this frame on its way to another (see
// ReplayTransport): the step is real and the sim sees exactly what it saw the
// first time, but the sparks, the debris and the reeling chain belong to a run
// being watched, and a seek is not watching - fed them, a rewind across a run
// would land holding every ember it had ever thrown.
function stepLevel(frameInput: FrameInput, seeking: boolean): void {
  if (replay) replayAim = recordedAim(level, frameInput);
  const simT0 = performance.now();
  const stepped = level;
  const attempt = level.attempt;
  level.physicsProcess(frameInput, STEP);
  // A glass ball respawned at the start (see `BallLevel.respawn`): the camera
  // goes with it, as it does on a reset, rather than easing the length of the
  // level to catch up.
  if (level === stepped && level.attempt !== attempt) cameraCtl.snap();
  frameSimMs += performance.now() - simT0;
  frameSteps++;
  if (!seeking) {
    // Drained inside the catch-up loop rather than after it: a frame that runs
    // several steps would otherwise silently drop every caught-up step's events.
    sparks.ingest(level.sparkEvents);
    // Per step for the same reason: a break that happens on a caught-up step is
    // the only frame its event exists on (see `BallLevel.breakEvents`).
    debris.ingest(level.breakEvents);
    // ...and the minecarts that left their lines on this step, which the
    // scene carries on round the bend out of the plane.
    scene3d?.ingestTrackExits(level.trackExits);
    // ...and the leaves and slime the cuff knocked loose on this step.
    leaves.ingest(level);
    slime.ingest(level, STEP);
    // ...and the glass ball breaking, which happens on one step only.
    shards.ingest(level.shatterEvents);
    // Likewise per step, so a chain let go and re-thrown across two steps of
    // one render frame is seen as both rather than as nothing having changed.
    chainRetract.observe(level, STEP);
    // ...and a chain that snapped, which happens on one step only.
    chainSnap.observe(level, STEP, sparks);
    // Per step for the reason the sparks are: each step's sounds are placed
    // on that step's own moment (see `AudioOut.flush`).
    sound.observe(level, STEP, chainRetract);
  }
  // The bundle buffers are fed whether or not anyone is watching, so that they
  // hold exactly what has been simulated since the current build: a P download
  // taken after a seek is then the frames from that build to here, which is a
  // bundle that replays, rather than a run with a hole in it.
  const serialized = serializeInput(frameInput);
  lastHeld = serialized.h;
  if (level !== stepped) {
    // The step reset the level (a jump press, or the kill zone). The input
    // belongs to the run that just ended - the old level stepped it - and the
    // fresh level has not seen it, so it is not the first frame of the new run.
    // Recording it as one is what made runs after a reset replay a frame out.
    recorder?.frame(serialized);
    recorder?.digest(worldDigestOf(stepped));
    recorder?.endRun(frameInput.jump.pressed ? "reset" : "kill");
    recHeldAtStart = serialized.h;
    recorder?.startRun(levelId, serialized.h);
  } else {
    const wd = worldDigestOf(level);
    recording.push(serialized, digestBall(level), wd);
    recorder?.frame(serialized);
    if (level.frame % DIGEST_EVERY === 0) recorder?.digest(wd);
  }
}

// ---------------------------------------------------------------------------
// Finishing a level
// ---------------------------------------------------------------------------
//
// The player has crossed the finish line (`BallLevel.completedFrame`), the run
// has carried on for `FINISH_LINGER_FRAMES` more steps, and the level is over:
// the loop stops stepping, the pointer comes back, and the form appears over a
// scene that is still being drawn.
//
// STOPPING IS THE PAGE'S, not the sim's. Nothing here reaches into the level:
// it carries on being exactly the level it was, so a P download taken now is a
// bundle that replays and finishes on the same frame, and the recorder's sealed
// run is the frames that were actually played. What changes is that no more of
// them are stepped.
//
// Rendering carries on, which is the point of freezing rather than tearing the
// page down: the form is a panel over the level the player has just finished,
// with the chequers behind it at the pose the last step left.
let frozen = false;
// Null until the crossing. Then the frame the linger ends on, so the check is a
// comparison rather than a second counter to keep in step with the sim's.
let lingerUntil: number | null = null;

// Returns true once stepping should stop for this frame.
function checkCompletion(): boolean {
  if (frozen) return true;
  if (level.completedFrame === null) return false;
  if (lingerUntil === null) lingerUntil = level.completedFrame + FINISH_LINGER_FRAMES;
  if (level.frame < lingerUntil) return false;
  frozen = true;
  completeLevel();
  return true;
}

// Another go at this level, in this page, without a reload: the panel comes
// off, the level is rebuilt and the recorder opens a fresh run.
//
// A NAVIGATION WOULD THROW AWAY THE SCREEN. Fullscreen and the pointer lock are
// gone by the time the next document loads (see `startOnClick` in
// render3d/store.ts), so `location.reload()` here would drop the player out of
// fullscreen and make them click their way back in - which is the exact cost
// the level select's in-page boot exists to avoid. Retry is the same act a jump
// press already is (`reset`), so it is the same code.
//
// The lock itself is not re-taken here. It is released at the crossing so the
// panel can be pointed at, and `AimPointer`'s canvas `mousedown` takes it back
// on the first press in the level - which for the ball is the throw that opens
// the run, exactly as it is at the start of any run.
function retryLevel(): void {
  frozen = false;
  lingerUntil = null;
  // THE FROZEN FRAMES ARE NOT OWED. `accumulator` has been taking every `dt`
  // since the crossing with nothing draining it (see `frame`), so a retry that
  // left it alone would open by burning MAX_STEPS_PER_FRAME steps a frame until
  // the debt was paid - the level fast-forwarding through the first seconds of
  // its own run. Time spent reading a panel is not time the sim is behind by.
  accumulator = 0;
  restartRun(null);
  // The cursor goes back under the game's own reticle, which `completeLevel`
  // took off so the panel could be pointed at.
  hidePointer();
  // The aim opens with the run, at the cursor where the hand left it, which is
  // the rule the first run follows too (see `boot`).
  ballInput.openRun();
}

function completeLevel(): void {
  // The run ended because the level was FINISHED, which is a reason of its own:
  // it is neither a reset nor a kill, and a run sealed as either would read as
  // the player having failed at the thing they just did (see `EndReason`).
  recorder?.endRun("complete");
  // The cursor comes back before anything is asked of it. The lock is what the
  // ball's aim took (see `AimPointer`), and the page's own cursor has been
  // hidden since the level started (see `hidePointer`) - so both have to be
  // undone or the panel is a dialogue the player cannot point at.
  document.exitPointerLock?.();
  document.documentElement.style.cursor = "";
  const completedFrame = (level as BallLevel).completedFrame ?? 0;
  const was = readProgress()[progressId()];
  // The crossing, in seconds. `completedFrame` is the fixed-step frame the line
  // was crossed on and the step is exactly 1/60, so this is the run's own clock
  // rather than a wall clock - a frame dropped to a slow machine does not make
  // the level take longer to finish (see `frame`). Counted from the start of
  // the ATTEMPT that finished it: a glass ball that broke and respawned started
  // over (see `BallLevel.respawn`), and so did its clock.
  const seconds = (completedFrame - (level as BallLevel).attemptStartFrame) * STEP;

  // THE COMPLETION IS RECORDED NOW, before anything is asked and whatever the
  // player does next. Finishing the level is what happened; a rating is a
  // separate thing that may or may not follow, and a completion written only
  // down the Submit path would be a level the menu forgets you played because
  // you had nothing to say about it.
  const completedAt = was?.completedAt ?? Date.now();
  writeProgress(progressId(), {
    completedAt,
    stars: was?.stars ?? null,
    difficulty: was?.difficulty ?? null,
    comment: was?.comment ?? null,
    submittedAt: was?.submittedAt ?? null,
  });

  // THE FEEDBACK HALF IS ASKED FOR ONCE ANSWERED. A first crossing is asked,
  // and so is a later one where nothing has ever been sent - a player who had
  // no opinion the first time may well have one on the fourth. What is not
  // asked again is a player who has already said something, because a form put
  // in front of someone with nothing new to say collects an answer they did not
  // have, and a level worth replaying is exactly the level whose form would be
  // in the way on every lap. The way back to it is the menu row's `rate` link,
  // which carries the last answers (see `paintMenu` in render3d/store.ts).
  //
  // Storage that throws or has been cleared reads as "never played", so the
  // panel asks again. That is the right way round: the cost of asking twice is
  // a question, and the cost of never asking is a playtest with no answers.
  const sendable = was?.submittedAt == null;

  // WHAT COMES NEXT IN THE MENU'S OWN ORDER, so the button and the list agree
  // about what "next" means (see `listedLevels`). The last level in the list
  // offers no Next Level at all rather than a button that goes back to the
  // start - a row that lies about where it leads is worse than a row that is
  // not there.
  const listed = listedLevels();
  const at = listed.findIndex((l) => l.id === levelId);
  const next = at >= 0 ? listed[at + 1] : undefined;

  void showCompletionForm({
    eyebrow: "Finished",
    title: ballKind === "glass" ? `${levelTitle} (Hard)` : levelTitle,
    seconds,
    ask: sendable
      ? {
          // Nothing to pre-fill: the half is only here when nothing has been
          // sent about this level.
          stars: null,
          difficulty: null,
          comment: null,
          submit: ({ stars, difficulty, comment }) => {
            // LOCALLY FIRST, and then the POST. A dev page with no `serve.ts`
            // beside it and a flaky network are the same case, and in both the
            // player still said this: writing progress only on a successful
            // send would lose the rating along with the round trip.
            writeProgress(progressId(), {
              completedAt,
              stars,
              difficulty,
              comment,
              submittedAt: Date.now(),
            });
            void submitFeedback({
              level: levelId,
              levelHash,
              commit,
              dirty,
              srcHash,
              stars,
              difficulty,
              comment,
              // Which difficulty it was about (see `FeedbackSubmission.ball`).
              ...(ballKind === "glass" ? { ball: "glass" as const } : {}),
              // The run that finished it, so a rating can be read beside the
              // play it came out of. A re-rating from the level select carries
              // neither.
              ...(recorder?.session ? { session: recorder.session, run: resets } : {}),
              completedFrame,
            }).then((ok) => {
              if (!ok) showToast("Could not send that - it is saved on this device.", "warn");
            });
          },
        }
      : null,
    actions: [
      { label: "Retry", run: retryLevel },
      // A navigation rather than an in-page boot, which the menu's own rows do
      // instead: this page has spent its session on the level it just finished
      // (`SessionMeta` is fixed for one level), so the next one is the next page
      // load - see docs/levels.md.
      // At the same difficulty: Hard is a ball, and the next level is played
      // with the one this one was.
      ...(next
        ? [{ label: "Next Level", run: () => { location.href = levelHref(next.id, ballKind); } }]
        : []),
      // LAST, because it is what Esc runs (see `showCompletionForm`).
      { label: "Menu", run: () => { location.href = "/"; } },
    ],
  });
}

interface FrameLogEntry { t: number; cpu: number; sim: number; steps: number; d3: number; d2: number; i: number; gpu: number }
let frameLog: FrameLogEntry[] | undefined;
Object.defineProperty(window, "__frameLog", {
  get: () => frameLog,
  set: (v: FrameLogEntry[] | undefined) => { frameLog = v; },
});

function frame(now: number): void {
  // The whole callback's wall time, which is the HUD's "cpu": the share of each
  // frame the main thread is actually busy in. Everything below is inside it,
  // the panel's own drawing included - an instrument that leaves its own cost
  // out of the reading is the wrong instrument.
  const cpuT0 = performance.now();
  // LAST frame's callback over THIS frame's dt, because that is the interval it
  // was spent in: `dt` is the gap since the previous callback started, so the
  // work it contains is the previous callback's. Dividing a callback by the dt
  // measured before it ran reported 339% busy for one 30 ms frame that followed
  // a 9 ms one - a ratio of two different intervals, and a number that cannot
  // mean anything.
  const cpuMs = lastCpuMs;
  if (last < 0) last = now;
  let dt = (now - last) / 1000;
  last = now;
  if (dt > 0.25) dt = 0.25;
  accumulator += dt;

  // Exponential moving average of the render frame rate.
  if (dt > 0) fps += ((1 / dt) - fps) * 0.1;

  frameSteps = 0;
  frameSimMs = 0;
  if (replay) {
    // A replay's steps are the transport's to schedule: it may run none
    // (paused), sixteen (fast-forward) or fifty-five (paying off a seek).
    replay.pump(dt);
  } else if (replayName === null && !frozen && !settingsMenu.isOpen) {
    while (accumulator >= STEP && frameSteps < MAX_STEPS_PER_FRAME) {
      stepLevel(input.sample(), false);
      accumulator -= STEP;
      // The line has been crossed: the run's remaining steps are the LINGER,
      // and when it is spent the loop stops stepping (see `completeLevel`). Checked
      // inside the catch-up loop rather than after it, so a frame that runs
      // several steps cannot overshoot the linger by the rest of them.
      if (checkCompletion()) break;
    }
    // Debt beyond what the capped loop repaid is dropped, keeping only the
    // sub-step remainder for interpolation. Banking it is what turned overload
    // into a death spiral (see MAX_STEPS_PER_FRAME); dropping it means a machine
    // that cannot run 60 sim steps a second plays slightly slowed down instead of
    // at a slideshow frame rate. Recorded bundles are untouched - they capture
    // executed steps, and shedding executes none.
    if (accumulator >= STEP) accumulator %= STEP;
  }
  // A replay page before its recording has landed steps nothing at all: the
  // frames it would run are of the URL's level on live input, and the recording
  // replaces the level the moment it arrives.
  const steps = frameSteps;
  const simMs = frameSimMs;
  // Render interpolation: how far past the last completed physics step this
  // frame lands. The sim runs at a fixed 60 Hz; drawing its raw state on a
  // faster display repeats and skips frames, which reads as jitter. The
  // transport keeps its own remainder, because its step clock runs at a speed.
  const alpha = replay ? replay.alpha : Math.min(1, accumulator / STEP);

  // Once per rendered frame, on the render clock: the sparks are outside the
  // fixed step entirely, like the camera ease.
  sparks.advance(dt);
  debris.advance(dt);
  leaves.advance(dt);
  slime.advance(dt);
  shards.advance(dt, level);

  // Camera: eased follow of the avatar, reshaped by the level's camera regions.
  // Driven by the render dt, so it is frame-rate independent and outside the
  // deterministic fixed step. The default framing centres the avatar; shifting
  // it is a camera region's job (offsetX/offsetY), not a per-controller rule.
  // It follows the *interpolated* avatar, so the two never disagree on screen.
  cameraCtl.update(
    camera,
    dt,
    level.cameraRenderPosition(alpha),
    level.cameraRules,
    baseZoom,
    level.cameraHang,
  );

  // Poll-based aim (gamepad sticks) refreshes per rendered frame, not per
  // physics step, so the reticle/crosshair moves at display rate on a monitor
  // faster than the 60 Hz sim.
  input.pollAim?.();

  // The 3D scene first, then the 2D canvas over it. Both read the same
  // interpolated state at the same `alpha` and the same camera, so they are one
  // picture rather than two that agree most of the time.
  const draw3dT0 = performance.now();
  scene3d?.noteSimSteps(steps);
  scene3d?.render(level, camera, alpha, NO_ORBIT, chainRetract, shards, chainSnap, leaves, slime);
  const draw3dMs = performance.now() - draw3dT0;
  // Rendering resolves the level's actual lens and camera depth. Audio must
  // use that same final transform, not a viewport-derived z estimate.
  sound.flush(camera, scene3d?.camera);


  const draw2dT0 = performance.now();
  renderBall(
    ctx,
    view,
    level,
    camera,
    fps,
    replay ? replayAim : ballInput.aimPoint(),
    alpha,
    scene3d !== null,
    sparks,
    chainRetract,
    debris,
    shards,
    showDebug,
    cameraCtl.held,
    chainSnap,
    leaves,
    slime,
  );
  const draw2dMs = performance.now() - draw2dT0;

  // The screen a level that opens on a recorded arrival comes up out of (see
  // render/openingFade.ts). Over both canvases - it is drawn on the 2D one,
  // which is on top - and under the instruments below, because a perf panel or
  // a transport bar is the page talking to whoever opened it rather than part
  // of the picture being faded in.
  if (level.opensOnArrival) {
    drawOpeningFade(ctx, view, openingFadeAlpha(level.frame + alpha));
  }

  if (probeRect) drawProbeOutline(ctx, view, camera, probeRect);

  // The panel reads the readings the LAST frame produced, which is what lets the
  // sample below cover this frame's own drawing of it.
  if (showPerfHud) drawPerfHud(ctx, view, perf.snapshot, perf.history);

  // The transport bar, over everything, for as long as a recording is being
  // watched (see render/replayHud.ts).
  if (replay) {
    drawReplayHud(ctx, view, {
      index: replay.index,
      total: replay.frames.length,
      paused: replay.paused,
      speed: replay.speed,
      target: replay.target,
      runStarts: replay.runStarts,
      atEnd: replay.atEnd,
      hover: replayHover,
    });
  }

  // After the frame is drawn, so the draw-call and triangle counts are this
  // frame's rather than the last one's, and so the CPU figure covers all of it.
  pollHeap(now);
  perf.sample(dt, scene3d?.renderStats() ?? null, {
    simMs,
    draw3dMs,
    draw2dMs,
    cpuMs,
    // The GPU's own clock, from a query that retired a frame or two ago (see
    // render/gpuTimer.ts). Null on the 2D path, which has no WebGL context to
    // ask.
    gpuMs: scene3d?.gpuFrameMs() ?? null,
    heapMb,
    heapLimitMb,
  });

  // The first frame is also what reveals the level: the loading screen comes off
  // HERE, after this callback has drawn both canvases, so the removal and the
  // picture land in the same compositor frame. Taken off in `boot` instead, the
  // page would show one frame of bare canvas between the bar and the game.
  if (!revealed) {
    revealed = true;
    loading.finish();
  }

  lastCpuMs = performance.now() - cpuT0;
  // A bench's per-frame record (a driving script sets `window.__frameLog = []`;
  // nothing in the app reads it): the callback's own wall time and its parts,
  // and the GPU timer's latest reading (`gpu`, a few frames old and repeated
  // until the next query returns; -1 without the timer).
  frameLog?.push({ t: now, cpu: lastCpuMs, sim: simMs, steps, d3: draw3dMs, d2: draw2dMs, i: replay?.index ?? -1, gpu: scene3d?.gpuFrameMs() ?? -1 });
  requestAnimationFrame(frame);
}

// Whether the loading screen has been taken off (see the end of `frame`).
let revealed = false;

// Draw the scene as the first PLAYED frame will draw it, onto the canvas the
// loading screen is covering.
//
// This is what pays a cold frame's costs before anyone is waiting on them.
// Uploading a level's textures (and generating their mip chains), compiling its
// programs and sizing its shadow map all happen on first use, and first use used
// to be the two frames after the download finished: 546 ms of full bar with
// nothing on screen, on a page whose steady-state frame is 1 ms of draw.
//
// SAME CAMERA is the whole of it, and it took three attempts to find. Compiling
// every program in the scene up front cost 278 ms and saved nothing; uploading
// every texture up front saved 80 ms of 450. What was actually happening is that
// the pre-render drew from the camera's INITIAL pose - the origin, because
// `CameraController` had not run yet - so it warmed whatever happened to be at
// the origin, and the first real frame, drawn after the controller had put the
// camera on the avatar, paid the whole cost again for the part of the level that
// is actually on screen. Running the controller first, against the same follow
// point the first frame will use, takes the gap under 100 ms - which is the
// decode of the last file to land, and nothing else.
//
// The warm frame covers the FIRST frame. What it cannot cover is everything
// outside the spawn frustum, which three compiles and uploads on the frame the
// player first scrolls it into view - a lantern 19 m below the spawn cost a
// 15 ms frame and a 45 ms GPU stall 26 s into `session-1697f`. That is what
// `Scene3D.prewarm` pays after the wait, and the load is allowed to take as long
// as it needs: the rule is that nothing is compiled or uploaded on a played
// frame that could have been done here.
function warmFrame(): void {
  if (!scene3d) return;
  cameraCtl.update(
    camera,
    0,
    level.cameraRenderPosition(1),
    level.cameraRules,
    baseZoom,
    level.cameraHang,
  );
  scene3d.render(level, camera, 1);
}

// Fill the screen with the game, from the first click in it (see
// `armFirstClick`).
//
// The whole document rather than the frame, which is what F11 does and what the
// viewport already answers to: the frame is sized to fit whatever it is given
// (see render/viewport.ts), so a fullscreen page is a bigger frame and nothing
// else. It is also what the pointer lock keys off - `AimPointer` takes the lock
// on `fullscreenchange` when the fullscreen element contains the canvas, which
// is the ONE path that needs no second click (entering fullscreen is a gesture
// of its own), and `document.documentElement` contains everything.
//
// A refusal is not an error: a browser that declines fullscreen (or a platform
// with no such thing) still gets the game, windowed, with the click-to-lock path
// the canvas has always had.
function enterFullscreen(): void {
  if (typeof document === "undefined" || document.fullscreenElement) return;
  void Promise.resolve(document.documentElement.requestFullscreen?.()).catch(() => {
    // Refused. The lock the same press has just taken would then be a WINDOWED
    // capture, which is the one thing it is deliberately never allowed to be
    // (see `AimPointer`'s header: locked in a window, Chromium's Wayland pointer
    // drifts out of the page and eats presses), so it goes back.
    document.exitPointerLock?.();
  });
}

// Take the desktop cursor off the whole page, from the moment the level starts.
//
// The canvas has hidden it since the level was chosen, but the canvas is not the
// page: the letterbox bars either side of the frame kept the arrow, and a
// fullscreen window that is wider than 16:9 is mostly bars. It used to happen on
// the PLAY press, because up to there the screen was a button to be clicked and
// the cursor was what you clicked it with; with no press in the way, the start
// of the level is that moment. From here the game's own reticle is the cursor,
// drawn from the first mouse move, which is itself the aim the run opens on
// (see `AimPointer.reveal`).
//
// A replay keeps its pointer for the same reason the canvas does (see there).
function hidePointer(): void {
  if (replayName === null) document.documentElement.style.cursor = "none";
}

// Hand the game the screen and the cursor on the player's FIRST CLICK in it.
//
// There is no PLAY button to hang them on any more (see `LoadingScreen`), and
// they are the two things a browser will only grant to a gesture - so the
// gesture is the first press inside the level, which for the ball is the throw
// that opens the run. Nothing is asked of the player that they were not about
// to do, and what they get for it is the game filling the screen from the
// moment they engage with it rather than from a door they had to open first.
//
// ONCE: after this the page is fullscreen and `AimPointer`'s own canvas
// `mousedown` keeps the lock topped up, which is the path that has always
// handled a fullscreen the page did not start (F11, an installed PWA).
//
// The lock FIRST, while the gesture is unspent and the document is plainly the
// focused one: asked any later - from the `fullscreenchange` this same press is
// about to cause - Chrome refuses it outright (see
// `BallInputSource.takePointerLock`), and `enterFullscreen` hands it back if
// fullscreen is then refused.
//
// A replay takes no lock: nothing on the page is aimed, and a locked pointer is
// one that cannot reach the transport bar. It still gets the screen.
function armFirstClick(): void {
  canvas.addEventListener(
    "pointerdown",
    () => {
      if (replayName === null) ballInput.takePointerLock();
      enterFullscreen();
      // What the click actually got. The two can come apart - a browser may
      // refuse either - and "the cursor is still sitting there" is
      // unattributable without it. Read a beat later because both are
      // asynchronous: the transition and the lock that rides on it land after
      // the handler returns.
      window.setTimeout(() => {
        console.log(
          `[play] fullscreen=${document.fullscreenElement !== null} lock=${document.pointerLockElement === canvas}`,
        );
      }, 500);
    },
    { once: true },
  );
}

// THE DIFFICULTY SELECT, on the menu page, once the level is loaded.
//
// The level was booted with one ball; the other is put in it and prewarmed
// here too, so that whichever is picked meets nothing it has not already
// compiled or uploaded (the glass ball's lens and wear, its chain, its shards,
// or the iron model and its maps). Then the loading screen comes off, the menu
// goes up (`window.__ropeMenu`, painted by render3d/store.ts, which also owns
// the rows' press and the Go Fullscreen button under them), and the pick is the
// run starting: the press has already taken the pointer if the player went
// fullscreen and moved the URL to the level's own (`startOnClick`), and what is
// left here is to make the ball the one it chose and open the session the run
// is recorded in.
//
// THE PICK BUILDS NOTHING. The level already built, warmed and on the GPU is
// the one played, with its ball made iron or glass in place
// (`BallLevel.setBallKind`, exact before frame 1). Rebuilding it was a
// 0.7-0.8 s first frame after either pick (Tris, 2026-10-16: "the transition
// should be seamless") - the whole scene thrown away and uploaded again.
async function chooseDifficulty(): Promise<void> {
  if (scene3d) {
    level.setBallKind(ballKind === "glass" ? "iron" : "glass");
    warmFrame();
    await scene3d.prewarm(level, camera, shards);
  }
  loading.finish();
  revealed = true;
  menuUp = true;
  const picked = await new Promise<string>((resolve) => {
    window.__ropePick = resolve;
    window.__ropeMenu?.();
  });
  menuUp = false;
  window.__ropePick = undefined;
  ballKind = picked === "glass" ? "glass" : "iron";
  level.setBallKind(ballKind);
  openSession();
}

// Play once the level's assets are in - or once the loading screen has run out
// of patience with them (see `LoadingScreen.wait`).
//
// Nothing this does reaches a screen anybody can see: the loading screen is
// opaque and covers the page until the first frame of the loop takes it off.
//
// The loop starts AFTER the wait rather than running under the screen, because a
// level stepping behind an opaque rectangle is a run the player never saw: the
// ball would already be falling, and on a slow connection the first thing handed
// over could be a dead one. The recorder agrees - its open run is the run that
// is about to be played.
async function boot(): Promise<void> {
  // Warmed on EVERY frame until the level is in, not on a timer. A timer was
  // written for a slow connection, where there are seconds of waiting to spread
  // the work across; from localhost the whole window between the app booting and
  // the last decode landing is about 200 ms, so a 150 ms tick fired once, warmed
  // a scene that was still mostly fallback textures, and left the real upload to
  // pile up into one 309 ms frame after the bar was already full.
  let warming = true;
  const warmLoop = (): void => {
    if (!warming) return;
    warmFrame();
    requestAnimationFrame(warmLoop);
  };
  requestAnimationFrame(warmLoop);
  await loading.wait();
  warming = false;
  // The last arrivals, which no warm frame covered.
  warmFrame();
  // The glass ball's pieces and the engine that throws them, on either path,
  // and before the prewarm compiles them (see render/glassShards.ts `prepare`).
  await shards.prepare(level);
  // Then everything the warm frame's camera cannot see (see `Scene3D.prewarm`).
  // Awaited under the screen: the frame loop, and the run, start after it.
  if (scene3d) {
    const warmed = await scene3d.prewarm(level, camera, shards);
    console.log(
      `[prewarm] ${warmed.programs} programs, ${warmed.textures} textures in ${warmed.ms.toFixed(0)} ms`,
    );
  }
  // The menu page offers the difficulties now, with everything either one
  // needs already loaded and warm (see `choosing`).
  if (choosing) await chooseDifficulty();
  // Everything is loaded, warm and drawn, so the level STARTS. There is nothing
  // else to wait for: choosing it on the level select was the press (Tris,
  // 2026-09-20), and a second one in front of a room that is already lit is a
  // door held shut.
  //
  // The two grants the press used to buy move to the FIRST CLICK IN THE GAME,
  // which is the same argument the press was made on - "the one click the
  // player has to make anyway" - with the click that throws the first hook
  // standing in for the one that used to start the level. Until it lands the
  // level is windowed and aims with the real pointer, which is a mode the game
  // already has (see `AimPointer`: the lock is deliberately never taken outside
  // fullscreen, because Chromium's Wayland pointer drifts out of a windowed
  // capture and eats presses).
  //
  // NOT for a run picked off the menu: the menu offered the screen as a button
  // of its own (`offerScreen` in render3d/store.ts), so a run picked windowed
  // is one whose player has said no to it, and the first throw is not the
  // moment to take it from them anyway (Tris, 2026-10-18). Such a run keeps
  // the canvas's own path to the lock, which takes it in a fullscreen the
  // player enters later (F11 included).
  //
  // The desktop cursor still goes here rather than there, and earlier than it
  // used to: the canvas has hidden it since the level was chosen, and this
  // takes it off the letterbox bars either side, which are page rather than
  // canvas. The game's own reticle replaces it from the first mouse move (see
  // `AimPointer.reveal`).
  hidePointer();
  if (!choosing) armFirstClick();
  // The aim starts HERE, with the run, rather than when the input source was
  // built: the ball opens facing the cursor, wherever the hand left it (see
  // `BallInputSource.openRun`).
  ballInput.openRun();
  requestAnimationFrame(frame);
}
void boot();
