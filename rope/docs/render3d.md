# 3D rendering

The ball & chain is drawn in 3D (`src/render3d/`, three.js), in the style of *Getting Over It* and *A Difficult Game About Climbing*: gameplay on a single plane, a perspective camera, PBR surfaces, one warm sun with shadows, and - where a level asks for it - fog fading the layers behind.
**The physics is untouched by all of it.**
It is still 2D, still metres, still a fixed 1/60 step, still deterministic, and every replay in `playtests/` still replays bit-for-bit - the 3D renderer is a parallel consumer of exactly the interpolated state the 2D one reads (`renderPosition/renderRotation/renderShapes(alpha)`, `RopeContact.renderGlobalPosition(alpha)`), and it never writes anything the sim can see.

`?render=2d` selects the old path anywhere; `?render=3d` selects the new one.
The default is 3D for every level.
It was 2D for the grapple levels until that controller was retired on 2026-10-19, because its Player state-machine slice (its rig, its rope, its ledge overlay) was only ever drawn in 2D.
A machine with no WebGL falls back to the 2D renderer rather than to a blank page.

## Two canvases, one camera

The WebGL canvas sits **under** the existing 2D one, which clears transparent and keeps everything that is genuinely 2D: the debug overlay, the aim reticle, the area glyphs, the FPS counter, the vignette, and in the editor the collision outlines, handles and marquee.
`fitCanvas` sizes both from one arithmetic, so a pixel on one is a pixel on the other, and the top canvas keeps the pointer events - the scene below is drawn, never clicked.
`overlayOnly` on `render`/`renderBall` is what drops the backdrop and the bodies from the 2D pass; it defaults **off**, so `shot.html`, `cli shot` and `cli render` are untouched.

That stacking is what makes "see the collision boundary on top of the geometry it describes" free, and it stands entirely on the **camera correspondence**.
The existing `Camera` (metres + zoom) and `CameraController` (regions, blending, locks, `viewportScale`) stay the authority; the perspective camera is derived from them every frame in `render3d/space.ts`, with **zoom becoming dolly distance**:

```
visibleHeight = camera.viewportHeight / (camera.zoom * PIXELS_PER_METER)   // metres at z = 0
dist          = (visibleHeight / 2) / tan(fovY / 2)
threeCam.position = (camera.position.x, -camera.position.y, dist)
```

So camera regions, blends and `viewportScale` keep working untouched, and props off the plane parallax naturally as the view zooms.
The FOV is a narrow ~34° on purpose: the gameplay plane reads almost orthographic, so a wall at the top of the frame is barely foreshortened and the outline a level was authored against is still what the player sees, while off-plane layers still move at their own rate.

### A level's lens

A level may change the camera with a top-level `camera` block (`LevelCameraData`), edited in the editor's **3D camera** panel under the environment.
It sits beside the environment block rather than inside it because `zOffset` is a length, and the environment block holds none by design.

- `focalLength` is in millimetres, as a 35 mm-equivalent lens: `fovY = 2 atan(12 / f)`.
  Absent is the 34° lens (about 39.3 mm).
  It is not scaled between pixels and metres.
  The dolly above still sets the camera's distance from the zoom, so **the gameplay plane is framed identically at any focal length**, and every overlay stays on it.
  Only how depth reads changes: longer flattens toward orthographic, shorter exaggerates parallax.
- `zOffset` (scene pixels on disk, metres in the sim) moves the whole placement along z.
  The camera stands that much further back (positive) or nearer, looks at and orbits about the point that far off the plane, and so **frames the plane at `z = zOffset` exactly as the 2D view frames the gameplay plane**.
  Away from 0, the gameplay plane itself is drawn smaller (positive) or larger (negative) than the overlay's reticle, glyphs and handles describing it.
  That drift is the chosen trade: the zoom and the camera regions still decide how much world is on screen, and nothing about the 2D camera is re-derived from the 3D one.

Both resolve to one `SceneLens` (`lensOf` in `space.ts`), which `syncCamera` takes in place of the old bare field of view.
The far plane is pushed out, never in, when a long lens stands the camera far back, so no default camera changes its depth range.
Fog is measured from the camera, so moving the camera changes how much fog the gameplay plane takes on.
`cli render3d`'s `lens:` cases assert all of this: the focal-length conversion, an 85 mm lens still framing the plane to a hundredth of a pixel, the z offset moving the correspondence to its own plane (and off z = 0), a 2 m lens not clipping the plane, and the block's px/m and editor round trips.

The two projections agreeing is **asserted, not eyeballed**: `cli render3d` runs three.js's own projection against the 2D transform at five camera placements and through a pan, at the corners of the frame where a wrong dolly distance shows first, and holds them to a hundredth of a view pixel.
`?probe3d=1` is the same claim made visible - a known world rect drawn as a plane in the scene and as an outline on the overlay, which must coincide at any zoom, position or mid-blend frame.

### Free view pose

`syncCamera` is two steps: `poseFromCamera(camera, lens, orbit)` reduces the 2D camera, the level's lens and the editor's orbit to a `ViewPose`, and `applyPose(threeCam, pose, aspect)` places a three.js camera at it.
A pose is five numbers in three's frame: a `target` (x, y up, z toward the viewer, metres), `yaw` and `pitch` about it (radians, both zero is head-on), `halfHeight` and `fovYDeg`.
It exists so a host can hold a camera the 2D one cannot describe: the editor's Visuals workspace keeps a pose of its own, whose target may leave the gameplay plane, and hands it to `Scene3D.setViewPose` (null hands the camera back to the 2D one).

- The view is sized by **`halfHeight`**, the world metres from the frame's centre to its top edge at the target's depth, not by the camera's distance.
  It is the one number both lenses are sized by - the orthographic frustum is it, and the perspective camera stands `poseDistance(pose) = halfHeight / tan(fovY / 2)` back - so a single pose drives both to the bit, and a lens change reframes nothing and moves the camera, which is the rule a level's lens already follows.
  The orthographic camera stands at least `ORTHO_STANDOFF` (200 m) back along the same direction (since 2026-11-27): its picture does not depend on the distance, but its near plane does, and at a close zoom's perspective distance it sliced off the rock in front of the target ([editor](editor.md#the-lens)).
  The verbatim copy below carries the same rule.
- **The split changed nothing.** `applyPose` keeps the written-out head-on branch, `poseDistance` is `cameraDistance`'s arithmetic operation for operation, and `cli render3d`'s `visuals:` case holds `syncCamera`, `applyPose(poseFromCamera(...))` and the workspace's `headOn` to a verbatim copy of the old `syncCamera` in every number of the camera (position, quaternion, up, near, far, projection and world matrices, frustum) at five placements, three orbits (one past the pitch clamp) and both lenses.
  A one-ulp change to the distance turns it red.
- Under a pose, `Scene3D` places both cameras from it (the aspect still from the 2D camera's viewport), so `pick`, `unprojectToPlane` through `scene3d.camera` and the gizmo see the view that was drawn.
  The sun's shadow frustum and the light budget's "nearest the view" follow the pose's target instead of the 2D camera.
- `unprojectToPlane` takes an optional `z`, the plane that far off the gameplay plane, for guides drawn at an object's own depth.
  Under a free pose the camera can stand behind a plane it is asked about, and that is the null answer.

`Scene3D` also carries the editor's own layer and the queries its surface tools need, all editor-only:

- `editorLayer`, a group in the scene that survives `setLevel`, is raycast by `pick` (fat lines picked `LINE_PICK_PX` either side) and skipped by `setHighlight` and `meshesOf`.
- `hitsAt(x, y)` is `pick` with three's whole intersection kept, nearest first; `pickSurface(x, y, accept)` answers the nearest hit with a face whose tag `accept` takes, as a world point and a world normal; `meshesOf(tag)` lists every non-instanced mesh drawn for a tag.
  All three are ported from the fork (karin_website `381b923`), including its fix of `pick` measuring depth by `hit.point.sub(...)`, which rewrote the hit point in place.
  A hit on something that is not a mesh (a guide's sprite: a corner handle, a light's icon) is kept like any other; until 2026-09-25 a lens test on `mesh.isMesh` dropped every sprite, so no handle could be picked at all (found driving the Visuals workspace; the `visuals:` cases raycast the guides directly and could not see it).

## The frame target

The WebGL canvas is made **without** antialiasing, and nothing is drawn onto it directly.
Every frame goes into one 4x multisampled target the size of the canvas (`render3d/frameTarget.ts`), and the canvas receives the finished picture as one single-sample copy at the end.
That is what lets a pass read the frame back (the depth of field's blur reads its colour and depth) and write into the same samples, only where it changes something.
Before 2026-10-05 the depth of field rewrote the whole frame onto an antialiased canvas, every pixel's four samples and its depth, which cost 0.45 ms at 4K and took an RTX 4070 SUPER from 144 Hz to ~136.
Measured in the live page, fullscreen and interleaved, the GPU frame went from 4.70 to 4.03 ms with the blur off and from 5.40 to 4.54 with it on, and both held 144 Hz.

The target is flagged as three's XR target and stored as plain RGBA8, so every program is the one three builds for the canvas (tone mapped and sRGB encoded in the shader) and translucent layers blend in the canvas's own space.
In an ordinary linear float target the sky moved from (20,40,62) to (2,29,56).
The flag is three's internal, so a three upgrade has to be checked against the previous picture (`cli shot --3d` before and after).
Drawing back into the samples after they have been resolved relies on three not discarding them, which it only does on the Oculus browser.

## Fill cost

A frame of a dressed level is bound by how much its scenery costs to shade, not by its draw calls: on BALL at the spawn (2026-10-16, when it was still dressed by its Blender scene), the scenery was 3.4 ms of a 4.3 ms main pass at 3701x2082, and the frame at half that resolution cost a quarter as much.
Two patches, both 2026-10-16, take most of that away without changing a pixel.

- **The scenery lays its depth first** (`render3d/depthPrepass.ts`).
  three sorts opaque draws by material before depth, so rocks that each wear their own baked material are drawn in material order, and every rock drawn before the one in front of it is shaded and then painted over.
  Each eligible scene mesh carries a depth-only stand-in, ordered ahead of every opaque draw, so the real materials shade only the nearest surface; `gl_Position` is declared `invariant` in every built-in vertex shader so the two depths agree to the bit.
  What is eligible, what is not and why are in the module's header.
  A **picture** (a blended image card from the scene, [blender-scenes](blender-scenes.md#what-blender-cannot-carry)) gets a stand-in too, for correctness rather than cost (since 2026-10-17): blended, it writes no depth, and the water, drawn after all transparent scenery, painted over the river's root-room cards wherever they stand in the pool.
  Its stand-in is cut by the picture's own map at half alpha and drawn after every picture and before the water (`PICTURE_DEPTH_ORDER`), never first, since a depth laid first rejects the scenery behind the picture's soft outline and leaves a dark rim.
- **A light is shaded only where it reaches** (`render3d/lightReach.ts`).
  three runs the whole surface model for every point and spot light on every fragment, including the ones a light's `range` puts at exactly zero; the light loop now skips them on the flag three already sets for its shadow lookup.
  A light's `range` is therefore a cost as well as a look: a lamp that reaches everything is shaded everywhere.

Measured live on the RTX 4070 SUPER, the spawn view held still and the variants interleaved in one page, GPU time per frame (the sum of every pass):

| | 3701x2082 | 1920x1080 |
|---|---|---|
| before | 5.37 ms, 4% of frames dropped at 144 Hz | 2.84 ms |
| light reach only | 4.83 ms | |
| depth prepass only | 3.69 ms | |
| both | 3.38 ms, none dropped | 2.21 ms |

The picture is the same: with the clock pinned, every combination of the two differs from the shipped frame in 0 of 7.7 M pixels, and the same comparison sees 43 k pixels when one small rock is hidden.
At 1080p the saving is a smaller share because the fixed-size passes (the ball's probe, the shadow maps, the shafts) are a larger part of the frame there; they are the next thing a weaker GPU pays for.
`cli render3d` holds the patches' shape (the `fill:` cases); the exactness and the timings are live-only, by the method in [debugging-rendering](debugging-rendering.md#costing-a-pass).

**The unbaked rocks lay their depth first too** (since 2026-12-02).
A rock with no bake is drawn in the iteration look ([formations](formations.md#the-iteration-look)), whose `geometry.glb` was loaded outside the export path and never joined the prepass, and whose slate material would have been refused anyway for its shader patch.
On `ball` that was 1.14 M of the scenery's 2.1 M triangles, and the grotto at the spawn is nearly all of them (86% of a 4K frame), shaded with the slate's object-space noise about twice per pixel.
The slate's patch only hands the rock's attributes on as varyings, so it is declared position-keeping (`keepsVertexPosition`), and `loadGeometryFile` joins its meshes as `loadExportFile` does.
A declaration, not a trust: the `fill:` case runs the patch on three's physical shaders and checks that every stock vertex line is kept in order, that nothing it adds to the vertex shader names the position three computes (`transformed`, `mvPosition`, `gl_Position`) or pulls in a chunk or a define, and that its fragment half neither discards nor writes `gl_FragDepth`.
The declaration stays with the material, so a patch chained onto it later (the baked light's, the paint layers') is bound by the same rule; each of today's only adds varyings.
A walk over a rock's meshes skips the stand-ins (`isDepthStandIn`), as the growth, the shards and the paint coverage do, since a stand-in shares its mesh's triangles.
Measured headless on the RTX 4070 SUPER (`cli shot --gl angle`, NVIDIA offload, the spawn of an idle bundle, pass ablation in interleaved blocks), GPU time per frame with the depth of field off:

| | 3840x2160 | 1920x1080 |
|---|---|---|
| before | 10.7 ms | 4.6 ms |
| slate rocks lay depth first | 7.5 ms | 3.5 ms |

The grab at 1920x1080 differs from the one before by 38 pixels, and two grabs of the same build by 37.

What is left at the spawn, 4K, after it: the rocks' shading ~4.3 ms (about 0.6 ms per million pixels covered, the baked rocks and the slate alike), the rocks' geometry ~2 ms, the ball's probe ~1.8 ms (fixed size: ~1.5 ms at 1080p too), the depth of field at `high` ~2 ms, and the mirror, shafts, shadow pass, pools and fog each 0.3 ms or less.

## Main-thread cost

By 2026-11-27 the frame was bound by the main thread rather than the GPU: Tris's trace on BALL ran under 100 fps at any resolution, and the frame callback took 9.8 ms against a GPU time of about 4 ms.
Two changes took it to about 4.8 ms, measured headless on the RTX 4070 SUPER at the spawn by timing every `requestAnimationFrame` callback over a few seconds.

- **A skinned mesh is bounded by its bones** (`render3d/skinnedBounds.ts`).
  The sun's shadow fit (`sunShadow.ts`) asked three's `SkinnedMesh.computeBoundingBox` for every bending root every frame, and that skins every vertex on the CPU: 15 meshes of relief bark, 18 910 vertices, 3.7 ms a frame.
  The bound is now a box per bone, gathered once, carried by the bone's skinning matrix each frame: 0.1 ms.
  It encloses the exact one whenever the weights are non-negative and sum to one, and falls back to three's exact walk when they do not (or when the geometry has morph targets).
  On BALL the fitted shadow camera came out identical to the exact walk's, field for field; the `sun shadows:` cases in `cli render3d` hold the containment, the fallback and a moved skeleton.
- **The scene's matrices are updated once a frame** (`Scene3D.render`).
  The frame walks the scene up to six times - the sun's fit, the pool's mirror, a face of the ball's probe, the view and the depth of field's overlay pass - and three recomposes every object's matrices on each walk.
  With ~2200 objects that was about 1 ms.
  `Scene3D.render` now updates the tree once, after every visual is posed, and turns `scene.matrixWorldAutoUpdate` off for the passes; a pass that moves an object updates that object itself, as `mirrorPool` already does for its water.

What is left, per frame at the spawn: the view and its depth of field ~1.7 ms, the pool's mirror ~0.9 ms, the ball's probe ~0.8 ms, the sun's shadow map ~0.4 ms, the sim ~0.3 ms (about 2.4 ms a step with the chain out, so every second or third frame at 144 Hz carries it).
The probe also carried three's program bookkeeping (`getProgram` / `getParameters`, ~0.5 ms) rather than drawing: it draws into a linear half-float cube and the view into the tone-mapped sRGB frame target, so every material both draw swapped program twice a frame (gone since 2026-12-03, see below).

### At 4x CPU throttle (2026-12-03)

Tris asked for 144 Hz on `session-385f` (BALL, the ball riding the rope-hung mine platform) under DevTools' 4x CPU throttle, where a frame has 6.9 ms.
That is stricter than any of the game's [performance targets](performance-targets.md) (2026-12-04, from the Steam hardware survey): 144 Hz is promised on the median machine (`just swing --throttle median`), and 4x is the `stress` preset, where the game must only stay playable.
His trace (taken in the editor's ▶ Test) and the same replay in the game page, headless on the RTX 4070 SUPER with `Emulation.setCPUThrottlingRate` 4 and every frame callback timed, both read ~50 ms a frame at the median.
A profile of the replay put the frame at ~70% rendering and ~28% the sim; the rendering was three's per-draw cost (`setProgram`, its uniform uploads) and its walks of the scene, not anything the GPU waited on.
Changes, each measured in the same headless replay, the frame callback's median (and the 3D part, `draw3d`):

| | frame p50 | draw3d p50 |
|---|---|---|
| before | 52.5 ms | 39.0 ms |
| static shadow map | 44.1 | 33.3 |
| small meshes lay no depth first; stand-ins out of the probe | 33.6 | 25.9 |
| parts that differ only in their baked map merged as layers | 30.4 | 22.3 |
| program state per kind of target (three patch) | 28.6 | 20.8 |
| vine curves reused while still, the field's walk not every frame | 23.9 | 17.5 |

The replay itself runs at ~35 fps in the last row, so most frames there carry a sim step (2.9 ms at the median, 7.2 at the 90th percentile, 18 at worst, at 4x).

- **The sun's still casters are drawn once** (`sunShadow.ts`, "THE STATIC SHADOW").
  The sun's map was 714 casters a frame at the platform, nearly all rock and model parts that never move.
  A caster still for 30 frames (600 for one that has moved before) goes into a static depth map on the live map's own texel grid, a quarter of the frame wider on every side and under the same light position and depth range; each frame draws only the rest and lays the static depth in at a whole-texel offset (the nearer of the two).
  Redrawn when the view leaves its margin, a member moves, hides or goes, a caster rises past its light position, a receiver lies past its far plane, or enough casters have settled outside it.
  The fit tracks each mesh's world box and re-boxes only what moved.
  The shadow pass went from 714 draws to ~36; the `sun shadows (static):` cases hold what the fit decides.
  As first merged (30baed4) the composite drew nothing, and every caster's shadow went once it settled (2026-12-04, Tris: BALL's cave lit bright a third of a second into a ▶ Test): it drew its quad with `renderBufferDirect`, which never uploads a geometry's buffers - only `render` does (`WebGLObjects.update`) - so it now goes through a nested `render`.
  The check that passed it was blind: 385f's platform is behind a shelter, where the sun is the bake's (shelterSun.ts), so hiding all 628 static casters there changed no pixel at all.
  Checked again where the sun's shadow is seen, BALL's spawn in the editor's ▶ Test, static map against the per-frame map: 2 of 1.44 M pixels differ by more than 3 levels (up to 29), shadow-edge texels the static map's wider projection rasterises a texel apart; the background's brightness is the same (50.88 either way, 58.57 with the bug).
  No GPU step in `bun run test` draws a shadow, so nothing there would have caught it.
- **The depth prepass is for big meshes and the views drawn at size** (`depthPrepass.ts`).
  A mesh under `PREPASS_MIN_TRIANGLES` (2000) lays no depth first: 96 of the view's 120 stand-ins were crate planks and rail chairs of 44-500 triangles, one more draw each for no fill saved.
  The stand-ins are on `PREPASS_LAYER`, which only `Scene3D`'s two lenses enable, so the probe (and the mirror) draw none.
  Exact by construction: a stand-in writes the depth its mesh does.
- **Parts that differ only in their baked colour map are merged as layers** (`mergeParts.ts` `mergeMapLayers`).
  The per-object bake gives every plank its own map, so the merge per material left the crate 39 draws and the platform 25.
  Their maps become one array texture and their parts one mesh reading its layer per vertex: the crate 39 -> 2 meshes, the platform 25 -> 5, the crane 30 -> 4, the lantern and the rail pieces too.
  25 pixels of 2 M differ in the 1080p frame (isolated pixels where planks touch, drawn in index order now), as the merge per material already does.
- **A material keeps its program per kind of target** (three patch, [patches/README.md](../patches/README.md)).
  The probe draws into a linear cube and the view into the tone-mapped frame, so every material near the ball changed program twice a frame, re-deriving its parameters and re-uploading every uniform: ~2 ms of a throttled frame for nothing drawn differently.
  three now keeps a second record per material for plain linear targets.
- **A still vine's centreline is not sampled again** (`vineVisual.ts` `curveOf`): the sample is a pure function of the link points and the rest length, reused while neither changes.
- **The baked field's walk** (`bakedLighting.ts`): the scene was walked every frame to find materials not yet wearing the field; now on a new scene or field and every 120 frames, with the same check made on every material three draws (`Material.onBeforeRender`, before its program is chosen), so a material arriving in between wears it from its first draw.
- **The Reflections setting** (Off / Low / High, [running](running.md#running)): the probe is the largest optional cost left (~4.5 ms of a throttled frame at the platform); Low draws its face only on frames that step no sim (one in three at least).
- **The iron ball reflects light, not the room** (2026-12-04, `emitterReflection.ts`).
  Tris: the ball needs to show the glowing decorations lighting it along its edge, and the sky's light, not its surroundings.
  So the iron ball has no probe: its reflection is the eight glowing pieces that light it most (each the sphere of its glow's spread and power, from `approximateGlow`, a waking one as awake as its lights have it), reflected as sphere lights widened to the roughness's lobe, three's Fresnel putting them on the rim; the bake's probe field for the sky's light (the environment at its roughest where there is no bake); the sun and lamps as three's own highlights.
  The glass ball, seen through, keeps the probe.
  Side by side with the probe beside BALL's glowing mushrooms the two read the same (the green on the ball's lower edge and its spot on the far side), less the faint blue sheen of the reflected rock; the probe's pass and its walk of the scene are gone (23 draws a frame there), the render 17.9 -> 14.9 ms at 4x with both pages drawing at once.
  Not occluded: a glow behind rock is still reflected.
- **What bends is culled by bounds that hold what it draws** (2026-12-04).
  Every pass drew BALL's 15 bending root branches and 17 vine tubes, in view or not: a skinned mesh's own bounds are three's walk over every vertex in one pose, and a tube's geometry is the rest pose its shader bends, so both had culling off.
  A bending branch is bounded by its bones (`BoneBoundedSkinnedMesh`, skinnedBounds.ts), again whenever they are written; a tube by its pose (`VineTube.poseBox`: the link points' box grown by 8/27 of the longest link, the Hermite centreline's reach off its chord, and by the tube's largest rest offset), which `test-vine-braid.ts` holds every posed vertex inside.
  An instanced layer with nothing in it (vine capsules, shed leaves, slime) is hidden, since three draws an empty one in every pass.
  At a platform frame of 385f the view went from 100 draws to 70 and a probe face from 53 to 37.
- **A material keeps its program per kind of object too** (the three patch, [patches/README.md](../patches/README.md)): the shadow pass's one depth material changed program six times a frame between plain, instanced and skinned casters; 0.2 ms at the median and 0.5 ms at the 90th percentile at 4x (in-page A/B).

What is left, per frame at 4x on 385f: the view and its depth of field ~8 ms (~150 draws and two walks of ~2,100 objects), the probe ~5 ms, the shadow fit ~2 ms, the matrix update ~1.5 ms, the vines' leaves and twist ~1.4 ms, and the sim's step.
Neither the view's draws nor a step fit 6.9 ms at 4x on the main thread as they stand: three costs ~25 us a draw there, and a step at the platform is 3-18 ms.
Two structural steps were built and dropped:

- **The static scenery batched into a few draws** (`BatchedMesh` per material and cell, 2026-12-03): no gain on 385f, because what is drawn at the platform cannot be batched (rocks each with their own baked lighting, the skinned roots, the vines, the moving platform and crate), and the per-frame guard that put back whatever moved cost what the saved scene walks did.
- **The sim stepped in a worker** (2026-12-04): the worker owned the level and the page drew a replica, written each step from what changed by a walk of the object graph (~16k objects on BALL), with skip rules (asleep, static, cold) checked in rotation, and the render delay adapting to how late answers came back.
  DevTools' CPU throttle does not slow workers ("only supported for pages"), so its 4x numbers flattered the worker; with the worker slowed by hand to match, the walk first cost four times the step (it fell behind 60 steps a second), and with the skip rules about what the step does.
  Against the [performance targets](performance-targets.md) it bought nothing where 144 Hz is promised: under a `median` stand-in (DevTools 1.56x and the worker slowed the same) both paths drew at ~3 ms at the median, the page's slightly better, and the worst 2-3% of frames (8-10 ms) were no better with it; it smoothed `floor`'s p90 (7.1 against 9.9 ms) where 60 Hz holds either way, and only clearly won at `stress`.
  For that, ~1,500 lines of mirror and a render delay of 8 ms or more of input latency; the patch is not kept.

What would still cut the frame: subtrees out of every pass's reach left out of three's walks (lights live inside body subtrees, so it cannot simply hide them), and whatever makes the worst frames at `median`.

A blended double-sided material (the formations' moss is glTF `BLEND` + `doubleSided`) was drawn by three in two passes, back then front, with `needsUpdate` between them, another ~0.5 ms on BALL.
Since 2026-11-27 a blended `.moss` material is drawn in one pass (`drawMossInOnePass`, mossMound.ts), frame 5.2 -> 4.4 ms under the profiler.
It is not exact, but in the game's own frame (multisampled, through the depth of field) it is invisible: at the BALL spawn, clock pinned and probe frozen, 4283 pixels change by at most 1 level, along the far, blurred moss rims, against 71 pixels at 1 level for the same frame drawn twice.
A plain render of the scene without depth of field or multisampling shows more (493 pixels, up to 28 levels, where the moss folds over itself), which is the difference the blur and the coverage then hide.

### Under the `median` target (2026-12-04)

The [performance targets](performance-targets.md) replaced 4x: 144 Hz must hold on the median Steam machine (`just swing --throttle median`).
Measured on `session-385f` headless on the RTX 4070 SUPER with a stand-in for it (DevTools' CPU throttle at 5757/3700 = 1.56x, the GPU at full speed), each frame's callback timed and the GPU timer logged beside it (`__frameLog`'s `gpu`).
About 2-3% of frames went over 6.9 ms, of two kinds.

- **Frames that run a sim step on BALL's mine platform** (steps ~120-195): the step's 3-4.5 ms on top of a 3-4 ms render.
  More than half of such a step was the chain's wrap path regenerated, 25 times a step (every row, every island substep), and most of that was the scene's wrappable surfaces listed again on every call: the list, its index and its mobile subset were each remembered for one bodies array, and the scene chains, the ball's row and a chain's ring each pass their own, in turn, so every call missed.
  Remembered per array now (`classes/rope.ts`, `surfacesCache`): those steps 1.5 -> 1.2-1.36 ms at the median and 2.1 -> 1.8 at the 90th percentile in node (V8), unthrottled, warm; bit-identical (`bun run test`: the replay check deterministic, the same reds as main).
  The step where the rope first reaches the lanterns was ~3 ms more again: a compound body's corners and seams (`CollisionShape2D.isVertexExposed`, `isFaceInternal`: is a corner the body's outside, or a join between two of its own convex pieces) were worked out the first time anything asked, and each of the six lanterns is 26 pieces (one polygon and three curves stroked into quads).
  The level's build works them out now (`primeExposure`, ~10 ms at build on BALL): the same answers, so replays are unchanged, and that step 3.8 -> 0.9 ms.
  Carrying them from the cut itself (the outline's decomposition and the curve's stroke know which edges they made) would skip the geometry altogether, but the test also answers for pieces drawn separately that overlap and for the cuff mounted in play, and anywhere the two disagree a replay would diverge; not done.
  What is left of the step is spread over the chain solver (the regeneration at 35%, the span sweeps at 15%); regenerating less often than every substep was tried and rejected (`Rope.rowPrepare`).
- **The first second of every run** (a load, a restart, a replay's seek), at 10-28 ms a frame.
  Two causes, fixed: the glass ball's shard collision handed over every body mesh's triangles, read on the main thread, again each time a model landed, for an iron ball too, which cannot break (`render/glassShards.ts` now binds only for glass); and the iron ball's reflection worked out every glowing piece's every triangle in the frame it first asked, again on every restart (`glowLights.ts` `approximateGlowCached`, and `TreeLook.emitters` spends at most 1 ms a frame on new ones).
  The worst frame of that second went from 17-28 ms to 10-12 ms.

Found and not yet fixed:

- **A restart is a 4-5 s freeze under the stand-in**: the build's frame (1.1-1.9 s), then 1.7-2.1 s with no frame at all, then the new scene's first frame (0.9 s, nearly all of it the 3D render, the GPU timer at 0.4-0.9 s). Not yet traced.
- **The first restart after a load compiles ~20 programs** the load never drew: a material's program key is its patches' keys in the order they were applied, and the baked lighting's field and maps and the rocks' paint layers arrive asynchronously, in a different order at a load and at a restart, so the same shader is keyed twice (and the restarted level's first frame is drawn before the bake is worn). Patches applied in one order whatever order they arrive in would fix both.
- Frames whose callback was short but whose next frame came late were neither the main thread (a trace shows it idle) nor the GPU (1.9 ms a frame, no slower near them): an uncapped headless page's pipeline, not something a 144 Hz display shows. Judge a frame by its callback and its GPU time.

## Draw calls

By 2026-12-03 BALL's mine dressing had made the frame bound by draw calls: `session-298f`, played at the ring checkpoint at 4K on the RTX 4070 SUPER, dipped under 100 fps against a 144 Hz display.
Replayed headless (NVIDIA offload, vsync and the frame cap off, the replay paused at frames 75 and 250, variants in interleaved blocks as in [debugging-rendering](debugging-rendering.md#costing-a-pass)), the frame was 1,690 draw calls and 6.9 M triangles.
The GPU took 5.4-5.9 ms at the median and 7-8.6 ms at the 90th percentile, where 144 Hz leaves 6.9 ms.
The sim was 0.76 ms a frame.
Hiding the mine models alone (the crane, the wooden platform, the crate, the rail pieces, the oil lanterns, the carts) took the GPU to 2.4 ms.

A model arrives as one mesh per Blender object (the crane is 139 of them, the platform 143, the crate 122), and every mesh is drawn three times a frame: its depth stand-in, its colour pass and the sun's shadow map.

- **A model's static parts are merged per material as it lands** (`render3d/mergeParts.ts`, called from `loadModelFile` before the meshes are prepared, so each merged mesh gets one depth stand-in).
  Parts the game drives by name (a cart's wheels) keep their own nodes, and so does anything three sorts or draws its own way: blended, alpha-cut, foliage, ivy, moss and glow parts.
  The crane went from 139 parts to 29 meshes, the platform from 143 to 25, the crate from 122 to 39.
  The frame went from 1,690 calls to 948, and the GPU at frame 75 from 5.5 to 2.9 ms and at frame 250 from 5.35 to 3.96 ms.
- **The procedural mushroom samples its surfaces at the detail they hold** (`proceduralMushroom.ts`): 11,520 triangles a mushroom where it was 45,824, which BALL's 30 mushrooms had put into every pass 1.33 M times.
  The cap's paint and spots are a texture, so the cap's grid needs only the 13-cycle ripple of its edge.
  The gills keep twelve rows, since at six their folds turned from scallops into spikes in a close-up.

Tris played the result on 2026-12-03 ("much better").

### What is left

None of these is measured as a saving yet; they are ranked by what the 2026-12-03 measurements say they hold.

1. **Instancing repeated placements.**
   BALL places one rail piece 19 times, another 10 times and three more 3 times each, three oil lanterns, three carts and 30 mushrooms, and every placement is a clone with draws of its own.
   One `InstancedMesh` per (model file, merged mesh), with an instanced depth stand-in and shadow, would make a model's draws independent of how often it is placed.
   A placement on a moving body (a cart, the swing platform) writes its instance matrix each frame from its holder's world matrix.
   The editor's picking and highlight would have to name an instance rather than a mesh.
2. **One texture atlas per model at export.**
   The crate's boards each carry a baked texture of their own (the per-object bake, [blender-models](blender-models.md)), so its 39 materials cannot merge at load; the platform keeps 25 and the crane 29 for the same reason.
   Baking a model's objects into one atlas would leave it one or two materials, which the merge above then draws in one or two calls.
   This changes the Blender export, so every model is re-exported and republished.
3. **One material where only a scalar differs.**
   The rail pieces' parts share their textures but differ in roughness and metalness (`Track • aged warm iron`, `burnished olive steel`, `worn lip`), which keeps each part a material of its own.
   Folding the scalars into a texture channel or a vertex attribute would let a rail piece merge into one mesh.
4. **Shadows from parts too small to show one.**
   Every model part casts into the sun's shadow map, nails and bolts included.
   A part below some screen-size bound casting nothing would shorten the shadow pass.
5. **The depth prepass for small, cheap surfaces.**
   The prepass pays back where a surface is expensive to shade and overdrawn (the rocks, see [Fill cost](#fill-cost)); for a small model part it is one more draw for nothing.
   Limiting it to large or expensive meshes would take a third of each small part's calls away.
6. **The mushroom's materials.**
   Every mushroom builds four materials of its own (`proceduralMushroom`), so no two mushrooms share a program state, and none of them could be batched or instanced as they stand.
   Sharing them per glow level is the precondition for item 1 on mushrooms.

The headless frame times carry about 3.5 ms of the harness's own compositing at 4K (a frame with every mine model hidden read 3.5-3.9 ms against a GPU time of 2.4), so the GPU figures are the ones to compare.
Frame pacing itself is confirmed only in a visible window ([debugging-rendering](debugging-rendering.md)).

## The coordinate mapping

Physics is x right, y **down**, rotation clockwise-positive.
Three is right-handed, y **up**.
The single conversion lives in `space.ts` and nothing converts anywhere else:

```
three.position.x =  body.x
three.position.y = -body.y
three.position.z =  z          // 0 is the gameplay plane, +z toward the camera
three.rotation.z = -body.rot
```

The y-negation also mirrors a polygon loop, which is why `extrude.ts` measures the loop's signed area and re-winds it: physics polygons are wound clockwise-on-screen with y down (see [**Shapes**](physics-foundations.md#shapes)), and `ExtrudeGeometry` wants counter-clockwise in its own frame for the front cap to face the camera.
That happens to be what the negation produces, which is a coincidence worth stating rather than relying on - `cli render3d` asserts the cap's normals.

## What the scene draws

**A level's look is what its nodes carry**: formations and the decorations grown on them, models of the library and lights, drawn from the level's node tree by `TreeLook` ([below](#the-look-from-the-node-tree)).
Since 2026-09-29 the level format has no geometry objects: a collision object is what a body is made of, and says nothing about how it looks.
`BodyVisual` (`render3d/bodyVisuals.ts`) is the ONE class for every body, and what it builds is only what the body's shapes make, which a mesh cannot be:

- **Water** (`render3d/water.ts` for a current and its fall, `stillWater.ts` for a pool, both after Tris's studies and sharing `waterLook.ts`; see [water](water.md)), whose surface the current runs across; its slab is the body's `waterZ`/`waterDepth` and its tint the body's `color`.
- **A conveyor's band** (see [Conveyor belts](#conveyor-belts)), built from the belt collision object itself.
- **Debug geometry**: every collision piece whose `debug.on` is set (`CollisionObjectData.debug`, the Debug section of a shape's panel in the editor), extruded through its `debug.depth` and filled with its `debug.color` at its `debug.opacity`.
  The colour is exact on screen (`debugMaterialOf`, 2026-10-17, Tris: "regardless of lighting"): an unlit `MeshBasicMaterial`, not fogged, not tone mapped and receiving no shadow, so `#555555` on the piece is `#555555` in the frame, and its faces are one flat colour with no shading between them; an opaque piece still casts its shadow.
  Until then it was the lit `color` surface, which the sun, the environment, the fog and ACES all moved off the picked colour.
  Every setting falls back to what the piece already says - the depth to its `thickness` (default `DEFAULT_THICKNESS`), the colour to the body's `color`, the opacity to 1 - so `{ on: true }` is the piece drawn as itself.
  It is per piece and opt-in, in every level, scene or not, and for a volume (a killzone, a force area) as for a wall; a belt has none, since it draws its own band.
  It is an instrument rather than a look: what a level with no scene is blocked out in (the test levels), and what a piece a dressed level has nothing over is seen by.
  A see-through piece (`opacity` below 1) writes no depth and casts no shadow.
  **G** hides all of it at once, in the game and in the editor's ▶ Test (`Scene3D.setDebugShown`), to see the look alone; every test opens with it shown, and authoring always shows it.
  The editor's **all debug** forces it the other way (`Scene3D.setAllDebugShown` → `BodyVisual.setDebugForced`): every piece is drawn, switched on or not, with its own settings, render-side so the level data is untouched; the game never sets it.
- A body the **sim spawned** (a sandbox rock, the hook) extrudes its own shapes, scene or not.

A piece with debug geometry switched off draws nothing: an invisible wall stays invisible.

Until 2026-10-07 (level format 1) the switch did not exist: a level that named no scene drew every piece of every non-area body as a **grey box**, by a rule no piece could opt out of, and a dressed level drew none.
`normalizeLevelData` folds a format-1 level into format 2 at load (`withDebugFromGreybox`) by switching on exactly the pieces the grey box drew, with every setting left to its fallback, so an old level - or a recorded bundle carrying one - looks as it always did.
The fold is keyed on `LevelData.format` rather than read off the data because a format-2 level with every piece switched off holds the same keys as a format-1 one.

A body is a `THREE.Group` carrying the interpolated pose, with one child per drawn piece at that piece's placement - rigid within the body, so written **once** at build.
The per-frame sync is therefore two writes per body into vectors it already owns; chain links go through one `InstancedMesh` with `count` set per frame rather than per-link `Mesh` churn.
A body that built no engine body (one with no collision object: a lone light) stands at its authored transform, and `sync` has nothing to do.
Each piece carries the collision object it was built from as its pick tag (`pickTagOf`), and everything the look draws carries its node's id, so a raycast in the editor answers with something the editor can act on.

Two rules are inherited from elsewhere rather than invented here:

- A **code-built circle is a sphere and an authored one is a disc** (a cylinder), which is the same split `lib/shapeGeometry.ts` makes about mass (`computeMass` versus `prismMass`).
  Drawing them by the rule they are weighed by is what stops a 4 cm hook being drawn as a 20 cm slab.
- Debug geometry is, unless told otherwise, as thick as the piece **weighs**: `thickness` is what a piece's mass is computed from, and it is the only depth a level states. `debug.depth` overrides it for the drawing alone.

A belt's authored colour is kept as a **tint with a brightness floor** over a generated surface: colours were authored for a flat renderer where a colour *is* the appearance and most of them are near-black greys, so multiplying a texture by `#000000` leaves a hole.
The hue is kept exactly and only the lightness is remapped into `TINT_FLOOR..1`.
A flat fill (`"color"`) wears its colour exactly, and an authored set wears none.

An **extruded solid is contained by the outline it states.**
Three's bevel runs from the caps *outward*, so a 2 cm bevel put every drawn body 2 cm proud of its own shape on all four sides - a floor slab taller than the collision box the ball rests on, seen as the ball sinking into the ground.
`bevelOffset: -bevelSize` makes it a chamfer off the outline instead, and `cli render3d` asserts the bounding box against the authored size *with the bevel on*.

Areas stay on the 2D overlay in both modes - a killzone's skulls and a force area's arrows are flat marks on a region of *space* (see [**Area glyphs**](areas-and-friction.md#area-glyphs), and "pass-through geometry must read as pass-through" in `docs/game-design.md`).
Hook-only bodies do **not**: their debug geometry sits a quarter of a metre behind the plane, and in 3D that setback is the whole cue, so the grate lattice is drawn in 2D mode only.

## Bodies and scene objects

A level is authored as a node tree ([level-format](level-format.md#the-node-tree)), and what the sim and `BodyVisual` read is what it compiles to: a list of **bodies**, each a list of **scene objects** - a collision shape, a light, a model, a decoration, or a chain **anchor** - and at most one formation.
Everything a body has exactly one of - what it collides as, its fill, its friction, a force area's magnitude, its `name` - lives on the body; everything it may have several of lives on its objects, placed in the body's own frame.

That shape replaced three separate mechanisms at once, and each of them was working around the same missing thing:

- A **compound body** was a `group` STRING TAG on several flat entries, matched by name at load. It is now one body with several collision objects, so nothing has to agree about a tag and the properties a body has one of cannot be authored several times and then quietly collapsed onto the first member's (`syncGroupProps` is gone with it). Grouping came back with the node tree as something else entirely: a flag that changes only what a click in the editor selects ([editor-model](editor-model.md#groups)).
- **Decoration** was `collision: false` on a body-shaped entry, then a body with a geometry object and no collision object; it is a `Decoration3D` node under the rock it grows on now ([formations](formations.md#decorations)).
- A **light** was its own top-level list with no parent, so it could not ride anything (see [**Light and air**](lighting-and-surfaces.md#light-and-air)).

The body's **authored** frame and its **engine** frame are deliberately different points.
The engine origin has to be the collision objects' combined centre of mass - every lever arm in the engine is measured from `globalPosition` - and it moves as pieces are added; the authored one has to stay put, or every offset in a body would shift whenever a piece was added to it.
`buildLevelBodies` absorbs the difference once, at load (`BuiltBody.origin`), which is the same job `buildSceneChains` does for chain anchors.

`material` and `thickness` stay **per collision object**, which is the one property a body does not have just one of: its mass, centre of mass and inertia are sums over its pieces, so a stone head on a wooden shaft is exactly what those sums are for.

Every length goes through `scaleObject` both ways.
Forgetting one is silent (the editor rewrites the whole file every 750 ms, so a dropped field is gone from disk before anyone notices it was read), which is why `cli render3d` asserts both round trips: the format's px → m → px, and the editor's `modelFromDisk`/`modelToDisk`, which goes through the editor's node tree. Both are compared over **flattened** placements rather than bytes, because a body's transform and its objects' placements are two halves of one answer. The node tree's own conversion (`scaleTree`) asks `scaleNormalized` which fields are lengths rather than keeping a second list, and `cli nodes` holds compile and scale to commute.

**The retired forms are still an input**, and permanently: the Godot extractor writes the flat form, so `levelData.ts` arrives that way, and every bundle recorded before 2026-09-29 embeds a level with geometry objects in it.
`normalizeLevelData` folds every retired form - the flat entries, the `impermeable` kind, the `backgrounds` list, the top-level `lights` list and the geometry objects (`withoutLook`) - into this one, inside `scaleLevelData`, which is the one gate a level cannot reach the sim or the editor without passing through; since the node tree the folded flat level is then migrated into a tree and compiled back (`cli nodes` proves the round trip exact).
It is **bit-identical by construction**: a migrated body's own origin is (0, 0, 0) and its objects keep the world placements the flat entries carried, so the centre-of-mass arithmetic reads exactly the numbers it read before, and a group's body is emitted where its first member sat so `World.add` stamps the same build index.
A body that held nothing but geometry objects is dropped, and since such a body never built an engine body, no build index moves.

## Conveyor belts

A collision object whose shape is a `belt` (see [**Conveyor belts**](conveyors.md)) draws its BAND as its own geometry (`BeltRing`, `render3d/beltTread.ts`), in every level, scene or not: the band's surface moves, which a scene's mesh cannot.
The band's look is on the belt shape itself (`BeltLook`: `width`, `texture`, `color`, `tileScale`), because the belt is the one thing that draws it.
It is not an extruded outline: the extruder's side-wall UVs are anchored in the object's own x and y so a wall's texture meets the cap's, which on a loop runs u along the runs and turns it into the depth axis wherever the outline goes vertical, and a belt's running surface wants u by ARC LENGTH.
The ring is an outer wall on the loop, an inner wall `thickness` inside it, and front and back caps (the band's edge) at `±width / 2`; each face has its own normals, so the edges are creases and no two faces share a plane.
Its UVs are metres, as the extruder's are: `u` is arc length along the outer surface at the rate that makes the surface's repeat (`tileMetres`) the nearest length going round a whole number of times, so there is no seam where `s` wraps and nothing stretches round a wheel, and the caps and the inner wall carry the same `u` as the surface they stand on; `v` runs on round the cross-section, continuous over every rim but the back of the outer wall.
Inside the band is the hollow: nothing is drawn at the wheels, which a model or rock on the body dresses.

What says the belt runs is its surface.
A textured band **scrolls**: every frame its `u` is `(s - speed · t) · rate` with `t` the SIM clock, `(frame - 1 + alpha) / 60` (`beltRenderTime`, the instant the bodies are interpolated to), so a replay shows the same belt at the same frame and a paused game shows it standing.
The scroll is written into the ring's own UV buffer rather than a map's `offset`, because materials are shared through the cache in `assets.ts` and an authored set's maps are swapped into that shared material as they arrive; a belt whose phase has not changed skips the write.
An UNTEXTURED band - the flat fill, `texture: "color"` - has nothing to scroll and keeps its **cleats**: a ring of thin pale slats (one `InstancedMesh` per belt) set 4 mm inside the surface (or a fifth of the band, if less), through the whole width and 4 mm out past both caps, so what shows is a slat end on the rim of the front cap, and a slat never reaches the band's inner face.
Both run at the belt's `speed`; `Scene3DLevel.frame` is how the clock reaches the scene, and a host with none (the editor's preview) draws the belts still.
Cleat placement allocates nothing (`beltFrameAt` is `beltPointAt`/`beltTangentAt` written into a scratch record, and `cli render3d` holds the two to agree).
`cli render3d`'s `belt:` cases hold the ring's walls, caps and normals against the loop, `u` against arc length with a whole number of repeats, and the scroll's rate and sign; `cli shot --3d --frames` on `TEST_BELT` is the evidence for how it looks.

## A level's scene: built, shown, retired

Everything one level draws - its bodies' visuals, its look (`TreeLook`), its lights, its vines, its ball - is a `LevelScene` (`render3d/levelScene.ts`), one group under the scene; what the page keeps across levels (the environment, the chains, the shards, the passes, the editor's guides) stays on `Scene3D`.
`setLevel(level)` is `prepare` (build it, not drawn), `show` (put it up, and hand back the one that was up, still built) and `retire` (dispose that one later).
The editor uses the three apart: a ▶ Test **parks** the editor's own scene for the length of the test and puts it back on Esc, and the test's own scene is prepared ahead of the press (see [**Testing a level**](editor.md#testing-a-level)).

A retired level is not disposed on the spot, because **three frees a compiled program with the last material using it**, and the level replacing it is very often the same level built again - a reset, an editor rebuild, the editor's preview and its test.
Disposed first, every program it shared with its successor was linked a second time on the next frame: on `ball` in the editor that was nine programs (the braided vines' stem, depth and distance materials, the pool's water and the scenery's water), ~800 ms of `getProgramInfoLog` at the start of a test and again on the way back, and ~150 ms on every edit (2026-10-17, measured on the RTX 4070).
So a retired level waits for the end of the next frame drawn, when every pass of that frame has given each program it used a user in the new level; `disposeRetired` then compiles the whole scene against the frame target (cheap when every program is found, and it gives a user to what the frame did not draw) and only then disposes.
The ball's glow light is built with every level, a ball in it or not, so the number of lights - which every lit program is keyed by - is the same in the editor's preview and in a test of the same level.

## The look, from the node tree

**Every spatial node is one `THREE.Object3D`, parented as the tree is parented** (`TreeLook`, `render3d/treeLook.ts`), so one rule carries everything: a node's children inherit its transform.
`Scene3D` builds one per level from `LevelData.tree`, the expanded node tree the level was compiled from (prefab instances included), in tree order, which is also the order the light budgets are spent in, so a level's lamps go out in the same place every time it loads.

- A **body** node's object is the body's authored frame, `BodyVisual.frame`, a child of the body's visual, which the engine body moves every frame; a rock, a model or a lamp under a swinging crate swings with it because it is under it.
  The frame is where the authored origin sits relative to the engine origin (the centre of mass), set once at build.
  A body that built nothing is drawn where it was authored.
- A `Node2D` (or a shape or anchor with children) is a group in its pose in the plane, a `Node3D` a group with its depth and tilt, a `Node` a group at the world origin.
- A **`Formation3D`** mounts its rock (`loadFormationFile`, the tier `formationServedFile` chooses), and draws its `Decoration3D` children on it, painted layers into the rock's own paint UV; a rock inside a scaled prefab instance is drawn at that scale (`placedScale`).
- A **`Model3D`** clones its library file into a holder at its depth, tilts and scale (`loadModelFile` in `render3d/exportFiles.ts`, the loader and mesh preparation every export goes through).
  One already decoded is mounted on the spot, since the editor rebuilds inside a frame and a mount a task later drew that frame without it.
- A **`Light3D`** is mounted into the level's light rig in its parent's frame ([lighting-and-surfaces](lighting-and-surfaces.md)).
- The plane's volumes, paths and marks are not drawn here: the 2D overlay, the camera, the fog and the sky read them.

This replaced the per-body carrying code (`mountModels`, `mountFormation`, `mountDecorations` on `BodyVisual`), the 3D body as a frame for backdrop rock, and the formation-on-a-body lookup, with the scene graph.

The nearest body above a node, or the top-level frame a bodiless node is under, is its **carrier**: what a waking light drives the glow of and what a mushroom bounces with.
Everything drawn under a carrier holding a waking light gets its own copies of its emissive materials for the light to drive (`TreeLook.adoptLook`), so one lamp's glow lights up nothing else.
Everything drawn casts its shadow as its file authored it, wherever it stands: a backdrop's roof shades the backdrop beneath it.
Until 2026-11-28 what collided with nothing cast nothing when wholly behind the plane (`noShadowBehindPlane`, removed), which left a grotto's interior in full sun under its own roof.
Every drawn thing is tagged with its node's id for a pick.
All of it hides as one (`Scene3D.setSceneShown` → `TreeLook.setShown`); a file landing late bumps the shards' collision version.

A level's Blender scenes, one GLB dressing the whole level and bound to its bodies by name, were retired on 2026-11-26 ([blender-scenes](blender-scenes.md)); every Blender export the game draws now is a node's.

Retired with the geometry objects on 2026-09-29, and recorded here so they are not rebuilt by accident: **per-object projection** (a geometry object drawn through an orthographic lens inside the perspective scene, by a vertex patch on a twin material), **image planes** (an unlit picture stretched over a shape, `imageAssets.json`), **generated meshes** (boulders and mushroom patches generated behind the dev server and keyed by a hash of their input, `generatedAssets.json`) and the 2D renderer's **decor** layer.
A painted backdrop, a generated rock or a mushroom patch is now made in Blender (the formations add-on builds rocks with the same boulder generator, [blender-formations](blender-formations.md)).

## Traps

- **`PX`-sized constants do not survive projection.** A fixed on-screen size written as `<px> * PX` assumes the 2D renderer's uniform transform. Everything like that stays on the overlay, and nothing in the 3D scene may depend on `PIXELS_PER_METER` except through `space.ts`.
- **`Scene3D` must be instantiable twice** - the game page and the editor both have one - so everything mutable lives on the instance. The `playerRig.ts` module-global pattern is the anti-pattern this is written against. The material cache in `assets.ts` is shared deliberately: it is immutable once built and belongs to no scene. There are two named exceptions. The first is the avatar's own entry (`SurfaceRequest.avatar`), whose fog `avatarSurface.ts` patches; it is shared with nothing but the avatar, and a page draws one (see [**The avatar's own surface**](lighting-and-surfaces.md#the-avatars-own-surface)). The second is outside the cache altogether: a waking carrier's own copy of each emissive material of its look (`TreeLook.adoptLook`), whose `emissiveIntensity` the light rig writes every frame so the look brightens with its light; the body owns and frees the copies, so nothing shared is ever written (see [**Waking lights**](lighting-and-surfaces.md#waking-lights)). A rig hands the authored intensity back when it lets the body go.
- **Transform sync must not allocate**, and must read `renderPosition/renderRotation(alpha)` only. The debug overlay is the one deliberate exception (it exists to show what the sim believes) and it stays 2D.
- **Where the chain's links fall is shared code.** `render/chainMetrics.ts` holds the one continuous arc walk both renderers use, because that is the one part of chain drawing that has ever been wrong (`session-1467f`) and two copies of it would drift.
