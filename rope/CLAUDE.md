# rope

A 2D grappling-hook character-controller playground.
**TypeScript port** of a C#/Godot prototype (`~/projects/character_controller`), rewritten so it runs in the browser and can be shared with friends to playtest.
The novel part is the rope: it models the rope as a sequence of **wrap points around scene geometry** (PBD length + friction solver), not as evenly spaced segments.

This file is the map, and it stays under 200 lines.
The reasoning, the numbers and the postmortems behind every mechanic live in `docs/`, one file per area (index at the bottom); new material goes there, not here.
**Read the doc for the area you are changing before editing it**, and update it in the same change - a doc that lags the code is how the same bug gets found twice.

## Stack

There is **no game engine dependency**: Godot's physics (`MoveAndSlide`, `RigidBody2D`, raycasts and shape queries) was reimplemented from scratch in `src/engine/` so the simulation is self-contained and deterministic.
Bun runs everything; three.js draws the optional 3D scene; Rapier (WASM, in a worker) throws the glass ball's broken pieces, render-side only, so it never touches the sim; the level editor is a dev-only page.

## Running

```sh
cd rope
bun install
bun run dev        # http://localhost:3100
bun run test       # THE suite: typecheck + every case suite + every playtest + the bundle corpus
bun run generators:setup   # once per machine: the venv the formations add-on's boulder generator needs (Blender 5.2 on PATH too)
```

`/` loads the introduction and then offers the **difficulty select** - Normal (iron ball) or Hard (`?ball=glass`, a glass ball that breaks on anything solid, [docs/glass-ball.md](docs/glass-ball.md)) - and `?level=NAME` plays one level (`src/level/registry.ts`); `BALL` is the introduction, and every level is played with the ball & chain controller in 3D (the grapple controller was retired on 2026-10-19).
`?render=2d|3d`, `?hud=1` (F3 in play), `?aim=cursor|position|motion`, `?toggle_click=true` (click to deploy/redeploy, right-click to detach), `?probe3d=1`, F4 captures the camera for `cli shot --view`.
`?checkpoint=NAME` starts (and restarts) at an authored named spawn instead of the level's own - placed on the editor's notes layer, recorded into every bundle so a replay starts where the run did.
`/editor` is the level editor, in four workspaces (**1**/**2**/**3**/**4**, [docs/editor.md](docs/editor.md#workspaces-2d-formations-decorations-texturing)): **2D** (the plane head on, collision and gameplay), **Formations** (free 3D: guides, sculpted as Blender sculpts - Draw, Grab, Cut, Dyntopo - [docs/formations.md](docs/formations.md#sculpting), generating rock), **Decorations** (free 3D: the palette and brush on the rocks, and point and spot lights and models of the library placed against them) and **Texturing** (free 3D: painting Blender materials from `assets-src/materials` onto the rocks, live, [docs/formations.md](docs/formations.md#material-layers)); the 3D view projects the overlay at any angle ([docs/editor.md](docs/editor.md#the-3d-view-since-2026-11-22)); the **scene tree** lists the level's nodes, and the **Prefabs** tab is the library of shared node trees ([docs/prefabs.md](docs/prefabs.md)).
**P** downloads a replayable session bundle stamped with the served tree.
`?replay=NAME` watches one back on a transport - space pauses, `[`/`]` change speed, the arrows and the bar seek, and seeking re-simulates rather than rewinding ([docs/running.md](docs/running.md#watching-a-replay)).
Controls, gamepad and touch mapping, the level list and the aim modes: [docs/running.md](docs/running.md).

## Rules that hold everywhere

- **Metres, seconds, kilograms, a fixed 1/60 step.** Pixels exist only in rendering and pointer un-projection. Classify every new constant's dimension ([physics-foundations](docs/physics-foundations.md)).
- **The sim never calls platform `Math` transcendentals.** Everything under `src/engine`, `classes`, `lib`, `level`, `input`, `playtest` and the replay path of `sim` goes through `engine/dmath.ts` (`Mathf`, `Vec2`); `cli dmath` scans for the banned members and `**`.
- **Bit-identity is the contract.** `replay selftest` must stay bit-identical, and every bundle in `playtests/regressions/` replays; a change that diverges recordings does so on purpose and says so. Mobile-body behaviour is gated behind `isMobile`/`isRotating` branches so the static path never moves.
- **Render-side state never reaches the sim**: the camera, render interpolation, sparks, the slack drape and the perf probe read the world and write nothing back.
- **A body has many shapes.** `primaryShape()` is only for a body asking about itself; whole-body geometry goes through `bodyOverlapCircle` / `bodySweepCircle` / `bodySweepConvex` / `bodyContainsPoint`. `obj` identity answers "moves as one piece", `shape` identity answers "same surface", and every collision question is the second - including *which things is this surface in the way of*, which is the per-shape mask ([collision-layers](docs/collision-layers.md)).
- **`rect` stays its own kind** beside `poly` - its closed-form paths are what every recorded replay went through.
- **New physics state ships with detectors** (digests and invariants) in the same change, before playtesting.
- **`expectedFail` is a lie the moment it passes**: the runner fails on a marker whose case goes green, so the fix that closes a gap removes the marker.
- **Levels are `levels/*.json`**, node trees in pixels (format 4, [level-format](docs/level-format.md#the-node-tree); the level's light is its `Sun` and `Environment` nodes and its fog its fog regions', [the level's light](docs/level-format.md#the-levels-light)), imported into `registry.ts`; prefabs are `prefabs/*.json`. The sim never sees the tree: `compileLevel` turns it into the flat `LevelData` the sim has always read, bodies and their shapes in their `order` keys and nothing of the look (rocks, decorations, models, lamps are read from the tree, `lookNodes`), and `cli nodes` proves the round trip exact over every level and bundle. `levelData.ts` is generated (`bun scripts/extract-level.ts`), never hand-edited. Every retired form is folded in by `normalizeLevelData` inside `scaleLevelData`, the one gate every level passes through.
- **The editor autosaves 750 ms after any edit**, so an open editor tab is a second author of a level file. Close it before a script touches a level.
- **Binary assets live in a GitHub release**, not git. Every manifest entry pins `sha256` and `bytes` and names `source`, `author` and `license` (redistributable, NC acceptable here); `CREDITS.md` is generated and checked by `cli assets`. The prop and texture manifests hold only what the game draws itself (the ball, its iron, a belt's band), and `cli assets` fails on an entry nothing draws. `just publish` publishes the models the levels' bodies carry and their `.blend` sources (pinned in `src/render3d/modelAssets.json` and `scripts/sceneSources.json`; `just sources` fetches the sources), the levels' formations as region bundles, bakes each level's roots (`just roots`, [roots](docs/roots.md#simplified-and-baked-roots)), then uploads any other pinned asset the release does not hold yet (`assets:publish-stored`); run it before committing a level whose models, formations or roots changed, and before pushing any commit that changes a pin.
- **The editor owns the level ([formations](docs/formations.md), since 2026-11-22).** Rock is a **formation**, a `Formation3D` node under a body or standing on its own: a recipe and a guide in the level, generated by the formations add-on run headless as a job, drawn from the store (`public/generated/<hash>/`, published as region bundles by `just publish`); moss, ivy and plants are **decorations** grown on it, its `Decoration3D` children, their paint in `levels/paint/`; plants and ivy are grown by the game itself, live, in a worker, on the rock it draws (`src/foliage/`, [foliage](docs/foliage.md), since 2026-11-30), an ivy's strokes in its node. Blender is opened only to model by hand: **models** of the library, each its own `.blend` (`just model <model>`, [blender-models](docs/blender-models.md)). No level names a Blender scene any more (retired 2026-11-26, [blender-scenes](docs/blender-scenes.md)). The level draws what the sim moves (water, belt bands, lights, chains, the ball) and the collision pieces whose **debug geometry** is on. Collision is written from a rock only by the editor's "Fit collision to geometry", by hand; no generate, bake or publish can change how the ball rolls.

## Working practices

Every one of these was paid for with a debugging day; the receipts are in [debugging-physics](docs/debugging-physics.md) and [debugging-rendering](docs/debugging-rendering.md).

- **Record a browser bundle against every physics change and run `cli diverge` on it.** Headless validation cannot see the browser; the bundle's own `selfReplay` verdict cannot see a browser-vs-bun difference.
- **No fix before a measured cause.** State the root cause with a number from a replay, probe or trace before editing the solver. A theory that fits the code is not a diagnosis.
- **Your own evidence beats your own theory.** When a trace contradicts the hypothesis, the trace wins. When the corpus passes without a guard, the guard goes.
- **Red then green.** A fix for a reported bundle needs a detector that is red on that bundle before the fix and green after; prove it by temporarily reverting.
- **A second report of the same symptom means audit the class**, not the instance: grep for the pattern and fix or rule out every site.
- **Prefer the textbook.** Rigid bodies: "what does Box2D do". Rendering: "what does three.js ship". Both cut both ways - a rejected technique with the reasons written down is worth as much as an adopted one.
- **A one-frame spike is almost never the solver being wrong about this frame**; it is the solver being right about a discontinuity that was allowed to build up. Look for the drift first.
- **Name what green cannot see.** Before claiming a fix verified, say which blind spots apply and what covered them (a probe, a render, or "needs a manual playtest for X"). The current list is in [debugging-physics](docs/debugging-physics.md#what-the-verification-suite-cannot-see).
- **A bundle whose tree does not match is evidence about a different tree.** Every replaying command prints `tree: match` or `tree: MISMATCH`.
- **Compare against a git revision** (`cli compare --ref`), never a `git stash` round trip.
- **A headless screenshot without its captured console is not evidence**, motion claims need a filmstrip (`cli shot --frames`), and frame-time claims need a real GPU and a foreground tab. Two rejected aesthetic rounds mean stop and ask for a reference image.

## The debugging loop

1. **Capture**: reproduce in the browser and press **P**, or `cli record script.json --out session.json` headlessly.
2. **Make it red**: drop the bundle in `playtests/bundles/` and run `cli bundles`. If `cli replay` says DIVERGED, run `cli diverge` first - a bundle that does not replay is a determinism finding. Then `cli scan` before choosing a frame.
3. **Locate**: `cli query --frame N` for the whole state, `cli dump` for the digest table, `cli trace` for per-phase Δv/Δω/Δp, `--solve` to open the length solve.
4. **Inspect**: `cli continue` with scripted input, `cli render` / `cli chainpath` for geometry, `cli shot` (`--3d`, `--frames`, `--diff`) for what the player sees, `cli settle` to watch it come to rest.
5. **Verify**: `bun run test`, then `cli compare --ref <rev>` for one frame or `cli ab --ref <rev>` over a corpus, because a diverged recording's tail cannot confirm a fix.

Every command is listed with its purpose in [headless-tooling](docs/headless-tooling.md).

## Where things live

| Path | What |
|---|---|
| `src/engine/` | bodies, shapes, collision, manifolds, the contact solver, `World`, the tied-chain island solver (`ties`), `dmath`, `trig` |
| `src/classes/` | `Player` state machine, `BallPlayer`, `BallHook`, `Rope`, `SlackChain` |
| `src/lib/` | pure geometry: polygon decomposition, stroke, path, keyframes, rail, viscous, belt, manacle, span sweep |
| `src/level/` | level format, the node tree and its compile (`nodes.ts`), `buildBodies`, chains, vines, movers, registry, generated `levelData.ts` |
| `src/sim/` | invariants, digests and traces, the case suites (`*Cases.ts`), the playtest runner, rigs |
| `src/tools/` | `cli.ts` and the headless shot runner |
| `src/render/`, `src/render3d/` | the 2D and 3D renderers, camera controller, sparks, asset manifests |
| `src/editor/` | the level editor |
| `src/input/` | input sources, the button latch, aim pointer, input trace |
| `src/playtest/`, `src/server/`, `serve.ts` | production run recording and its store |
| `playtests/` | scripts, `rigs/`, the committed `regressions/` corpus, gitignored `bundles/` scratch |
| `levels/`, `prefabs/`, `plans/`, `docs/`, `scripts/` | authored levels and prefabs, design plans, the docs below, asset and level pipelines |

## Docs

Foundations

- [physics-foundations](docs/physics-foundations.md) - units, mass and materials, determinism and `dmath`, shapes and compound bodies, known simplifications.
- [running](docs/running.md) - commands, controls, URL parameters, the level list, the tree stamp, ball controls and aim modes.

The ball and chain

- [ball-chain](docs/ball-chain.md) - the chain phase: push-out order, the blocked-length lease, the spin rollback, the winch, sprung and pivot anchors, the pair separation, the aim that laps the ball, the wind stall.
- [ball-rolling](docs/ball-rolling.md) - the steered ball's grip, spin traction on a fresh contact, the loop cap and the loop ride, the two openings a level may have: the rolling entry and the recorded arrival.
- [ball-coil-and-hook](docs/ball-coil-and-hook.md) - the coil as an angle, how the hook attaches (sweep, blocking contact, seam, reach), the dangling tip and scene catch.
- [manacle](docs/manacle.md) - the edge-on ring, its hinge pin, driven rotation, the bite and the mounted cuff.
- [glass-ball](docs/glass-ball.md) - Hard: the glass ball that breaks on anything solid but water, the respawn in place, its detectors, the hollow quartz ball (`?glasswall=`) traced through its four surfaces seeing the frame behind it, the solid quartz chain traced through the reflection probe, the aurora film and the glow, the baked wear, the shards (fractured pieces in a Rapier worker).
- [slack-chain-drape](docs/slack-chain-drape.md) - the visual-only drape of a chain with length to spare.
- [chain-retract](docs/chain-retract.md) - the released chain reeling back in: the drape carrying on through the ball, render-side, deleted by the next throw; what the whip is made of, and the 3D reel it replaced.
- [wrap-detection](docs/wrap-detection.md) - the continuous span sweep and its three exclusions, and how a corner two bodies share lets go.
- [sparks](docs/sparks.md) - hook and ball sparks on hook-proof steel, render-side by construction.
- [leaves](docs/leaves.md) - leaves the cuff knocks off ivy (flown as plates, dissolved without blending) and slime it flings off a vine it grabs or slides along: render-side.
- [sound](docs/sound.md) - recorded files assigned to the game's sound events in the editor's Sounds menu: what is heard (rolling, landing, attaching, bouncing, winding, the whoosh, water), surfaces, slots and their fallback, the library in the asset store.

Rope geometry and surfaces

- [collision-layers](docs/collision-layers.md) - per-shape layers and masks: the stool whose legs the player walks between, and every path that asks.
- [hook-surfaces](docs/hook-surfaces.md) - hook-proof and chain-through pieces, hook-only bodies.
- [rails](docs/rails.md) - authored curves the cuff clamps around and slides along, and rods (a circle with `rail` set: a rung or handle through the plane the cuff closes round centred and turns about).
- [viscous-surfaces](docs/viscous-surfaces.md) - mud: the cuff sinks, creeps and drops out.
- [conveyors](docs/conveyors.md) - belts: a static with a surface velocity, the hull of N wheels and its sense, the hollow build, the carry, the ride round the wheels, the tear-out, the band's ring and its scrolling texture.
- [breakable](docs/breakable.md) - geometry that gives way: the force a hit carries, the hit count, and the debris it leaves.
- [scene-chains](docs/scene-chains.md) - authored chains (rows of the island since 2026-10-19), the settle, anchors and wrap points, the ring the cuff threads onto a chain with (`ring`, `look`); tied chains (a rope bridge) and their substepped island solver, the ball's chain as a row of that island with its winch as a drum.
- [vines](docs/vines.md) - pass-through link chains, the load rope, stiffness, spans, sleep, drawing, authoring.
- [vine-ring](docs/vine-ring.md) - the manacle threaded onto a vine as a creeping ring.
- [roots](docs/roots.md) - `+ Root`: trees of tapered curves in one hook-only body, branches kept on their parents, the ring that threads on square and holds, bending roots (hinged segments in one root), the generated root mesh, springing about the base.

Bodies and the solver

- [contact-solver](docs/contact-solver.md) - positional recovery, the sequential-impulse solver, trampolines (bounce, and the launch nothing rests on), resting contacts, the position pin.
- [areas-and-friction](docs/areas-and-friction.md) - force areas, surface friction, stiction on scenery, the stall tolerance, area glyphs, areas of several shapes.
- [water](docs/water.md) - the drag law, traction loss, the painted 3D water (every piece of an area) and the fall.
- [pivot-and-spring-bodies](docs/pivot-and-spring-bodies.md) - pivots, authored bearings with torsion springs, spring mounts, spawn at rest.
- [movers](docs/movers.md) - scripted pendulums, rotors and routed platforms, with keys and the contact-speed bar.
- [minecarts](docs/minecarts.md) - powered carts on a track (a rigid body with one freedom), the wheels' grip and slip, the spawner's fixed beat, the exit round a bend out of the plane.
- [sleep](docs/sleep.md) - the displacement-window rest rule, what wakes a body, settle at build.

Tooling

- [headless-tooling](docs/headless-tooling.md) - every `cli` command, `bun run test`, the invariants, full-world digests, mechanic tests and rigs.
- [debugging-physics](docs/debugging-physics.md) - the loop in full, past root causes, the discipline, what the suite cannot see.
- [debugging-rendering](docs/debugging-rendering.md) - renderer discipline, the live-verification workflow, the perf rows, costing a pass (and why lap timers lie), how a grab works.
- [performance-targets](docs/performance-targets.md) - the hardware the game must hold 144 Hz and 60 Hz on (from the Steam hardware survey), the frame and memory budgets, `just swing --throttle median|floor|stress [--igpu]` and what it cannot show.
- [production-recording](docs/production-recording.md) - runs streamed from swing.tris.sh, `/admin`, `replay pull`.
- [input-latch](docs/input-latch.md) - sub-step clicks, the input trace, and the Chromium Wayland pointer-lock drop.

Editor and levels

- [levels](docs/levels.md) - the difficulty select (after the load), `meta` and the listing rules, the finish line and the crossing, the completion panel (time, Retry/Next Level/Menu, the feedback half) and where what players say is kept, the level hash.
- [editor](docs/editor.md) - the screen (top bar and its File menu, the workspace's tool settings and icon toolbar, the scene tree's right dock, the floating inspector), the workspaces (2D, Formations, Decorations, Texturing) and the Scene / Prefabs tabs, gestures, selection, vertex editing, the clipboard, the 3D view, orbit, the lens, the SpaceMouse fly, the gizmo, the depth handle, ▶ Test.
- [editor-visuals](docs/editor-visuals.md) - the Visuals workspace, merged into the one 3D view on 2026-11-22: the free view's pose and gestures (current), the guides and their routing (retired).
- [generators](docs/generators.md) - retired 2026-09-29: the editor's boulder and mushroom generator service, and what survives of it in Blender.
- [editor-model](docs/editor-model.md) - the editor's node tree (`EdTree`, items as nodes' payloads, `modelFromTree` / `toTree`), type layers and data layers, the scene tree (drag to reparent, rename, `+`), groups and the click rule per workspace, locking, selection and body frames, a drawn shape's parent body (asked at the shape), split and join, notes, compound bodies.
- [level-format](docs/level-format.md) - level files as node trees (the classes, identity, build order, `compileLevel` and what the sim is given, the look read from the tree, the gate, `cli nodes`, `levels-to-tree.ts`, the refused states), the dev REST API, autosave, the flat fields, regenerating `levelData.ts`.
- [prefabs](docs/prefabs.md) - shared node trees in `prefabs/`: the instance node, expansion, overrides by node id, scale, build order, the library at a tree's length scale, the Prefabs tab (place, open, new, save selection), editable children, overrides and revert, make local.
- [formations](docs/formations.md) - the editor owns the level: formations (recipes and guides, collision or boolean solid), sculpting a guide (Apply, Draw, Grab, Dyntopo, Remesh, Cut, the commit and the hand-over's decimation), the retired orthographic leaves, the store and its hash, the job runner, Fit collision to geometry, the iteration look, decorations standing on the rock (carried to the nearest point of a regenerated one) and their paint, texture layers and material layers (Blender Principled BSDF materials baked into a rock's paint UV), the retired Assets tab, publishing as region bundles, how the river was migrated from its Blender scene.

Camera

- [camera](docs/camera.md) - the fixed frame, the three layers (progress, framing, one capped spring), regions and buffers, render interpolation, the screen-edge guarantee and its stick.
- [camera-paths](docs/camera-paths.md) - authored routes with lookahead, keys, corridors, falloff and the soft projection.

Rendering

- [art-style](docs/art-style.md) - the painterly look (no longer the direction since 2026-09-24; the painted light is removed): painted maps, the reproducible bake, how to add a texture, what was rejected.
- [render3d](docs/render3d.md) - two canvases one camera, the frame target, fill cost (the scenery's depth prepass, lights shaded only where they reach), main-thread cost (skinned bounds by bone, one matrix update a frame), draw calls (model parts merged per material, the lighter mushroom, and what is left: instancing, atlases, shadow and prepass trimming), the coordinate mapping, a level's scene (built, shown, parked, retired only once its programs are taken over), what bodies draw themselves (water, belts, debug geometry and the grey box it replaced), bodies and scene objects, the look drawn from the node tree (`TreeLook`), what was retired, traps.
- [lighting-and-surfaces](docs/lighting-and-surfaces.md) - environment, light objects in bodies, fog, HDRI skies, beams, waking lights, generated and authored PBR surfaces, tiling (fireflies were removed on 2026-11-26).
- [blender-scenes](docs/blender-scenes.md) - RETIRED 2026-11-26: a level's whole look in one `.blend`, bound to bodies by name; kept for its lessons (the bake cache, what glTF cannot carry).
- [blender-models](docs/blender-models.md) - the model library: a model per `.blend` (`just model`), placed by a `Model3D` node (depth, tilts, scale), on a body and carried by it or standing on its own, `+ Model` in the editor, publishing, why it exists.
- [blender-moss](docs/blender-moss.md) - the moss add-on; its by-hand Blender workflow (panel, brush, `just scene`) RETIRED 2026-11-26, its code still grows every moss decoration headless (`decoration_prepare.py`, `scene_export.py`, `decoration_layer.py`): a low mound whose dabs are printed on its own texture, dark at the rim and lighter in clumps, the lighter the taller, its edge a rolled cushion along the dabs' outline (printed into the texture's alpha as a distance field and cut by the material, or cut into the mesh) with stray clumps and grass sprigs; or texture only.
- [foliage](docs/foliage.md) - plants and ivy grown by the game (since 2026-11-30): the TypeScript port of the two add-ons below, the frames, the worker and the growth cache, live editing, Copy / Paste parameters, ivy's strokes in the level, the atlases in the store, the light bake.
- [blender-ivy](docs/blender-ivy.md) - the ivy add-on (the "moss" add-on until 2026-10-02), the reference the TypeScript ivy is ported from (it grew every ivy decoration until 2026-11-30): a carpet of leaves from the painted stamps, one material, the leaf stamps and atlases; its by-hand workflow RETIRED 2026-11-26.
- [blender-foliage](docs/blender-foliage.md) - the foliage add-on (ported from karin-lu's generators), the reference the TypeScript plants are ported from (it grew every placed plant until 2026-11-30): ferns, leaf-sprig bushes, hanging vines, mushrooms, orbs and glow flora (drawn in game by `render3d/glowFlora.ts`), one material on a packed atlas; its by-hand workflow RETIRED 2026-11-26.
- [blender-formations](docs/blender-formations.md) - the formations add-on; its by-hand Blender workflow (panel, guides in Blender, Replant Growth, `just scene`) RETIRED 2026-11-26, its code still builds every `Formation3D` rock headless (`formations/worker.py`, `formation_export.py`, the bake through `scene_export.py`): the generators and their parameters, the slate and render passes; the Sunken Grotto.
- [blender-game](docs/blender-game.md) - the Game add-on (split from formations 2026-10-08): everything from the level editor - the game camera baked into the guide, its lighting, fog and depth of field, depth moves that keep screen size, guides copied from collision outlines (Edit Guides, removed 2026-10-16).
- [blender-backdrop](docs/blender-backdrop.md) - RETIRED 2026-11-26 with the scenes: a level's far scenery as solid formations (guide meshes in the .blend, seeded once from an Orthographic Studio scene): working on it in the panel or headless (`backdrop.py`), the start camera, the lens mapping, stones cut from each guide and worked as the boulder generator works its top, the depth scale and the explicit LOD.
- [rock-assets](docs/rock-assets.md) - retired 2026-09-29: the hand-authored rock and moss props (now in `river.blend`), and where their lessons are.
- [rocks](docs/rocks.md) - retired: the earlier generated rocks, rejected 2026-09-24.
- [cave-look](docs/cave-look.md) - the 2026-10-01 cave asset sheet study: the chosen rock recipe and painted slate shader with every number, the attempts that were dropped and why, where the references and reviewed sheets live.
- [rock-detail](docs/rock-detail.md) - the 2026-10-03 rock detail study: sub-facets and chips as a normal map the export bakes from a detail high poly, the occlusion gradient and the dots and ticks in the slate, the calibrated review rig, and the edge wear and patches that were rejected.
- [asset-store](docs/asset-store.md) - the release-hosted binaries, budgets, the optimise pipelines, licensing and credits.
- [loading-screen](docs/loading-screen.md) - the inlined store, the two-halves bar, the warm frame.

Design documents

- [game-design](docs/game-design.md), [level-design](docs/level-design.md), [controls](docs/controls.md), [ideas](docs/ideas.md), [assets](docs/assets.md), [pair-solver-plan](docs/pair-solver-plan.md), and the phase plans in `plans/`.
