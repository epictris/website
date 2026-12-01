# Foliage: plants and ivy grown by the game

Since 2026-11-30 the game grows its plant decorations itself, in TypeScript, on the rock it draws: ferns, hanging vines, mushrooms, pendant orbs, glow flora and ivy (`isGrown` in `src/formation/decoration.ts`).
Until then each was a job: `scripts/decoration-build.ts` started Blender, `tools/blender/decoration_prepare.py` set the rock up, and the scene exporter grew the plant with the foliage or ivy add-on and shipped a `decoration.glb` into the store.
A fern took about two seconds to appear, every change of a setting meant pressing Grow and waiting, and nothing could be seen while a slider moved.
Now a setting, the seed, a drag along the rock or an ivy stroke grows the plant again while you watch, and nothing is stored, published or ever stale for these kinds.

Moss and material layers are unchanged: they are still grown or baked by Blender jobs ([formations](formations.md#decorations)).

## Where the code is

| Path | What |
|---|---|
| `src/foliage/vec.ts`, `hash.ts` | the vector math (mathutils' semantics), the seeded hash bit for bit, the tangent plane, the constant directions |
| `src/foliage/surface.ts` | the rock as a bounding volume hierarchy of its triangles: nearest point and ray cast, as Blender's `BVHTree` answered them; `Surface` (nearest contact, push out, clear, inside) |
| `src/foliage/builder.ts` | the add-on's `Builder`: vertices, card grids, tubes, the crown knot, the detail budget's row and column skipping |
| `src/foliage/library.ts` | the painted pieces (the add-on's own `pieces/*.json`) and where each sits in the atlas |
| `src/foliage/lod.ts` | the depth-of-field detail budget |
| `src/foliage/fern.ts`, `vine.ts`, `biolume.ts`, `glow.ts` (+ `glowflora.ts`), `ivy.ts` | the generators, ported step for step from `tools/blender/foliage/` and `tools/blender/ivy/` |
| `src/foliage/grow.ts` | one decoration on one rock: the rock set up as the prepare script set it, the plant landed and grown, the result carried back into the rock's frame |
| `src/foliage/worker.ts` | the worker the growth runs in |
| `src/render3d/growth.ts` | the page's side: a pool of workers, the growth cache, the per-decoration queue, the panel's status |
| `src/render3d/grownLook.ts` | a growth as three.js meshes, built as the glTF loader built the export it replaces and prepared by the same rule (`prepareExportMeshes`) |
| `src/render3d/foliageTextures.ts` | the leaf atlases from the store |

## The port

The generators are the Blender add-ons' Python, line for line: the same constants, the same loops and early-outs, the same order of draws from the seeded hash.
So the same rock, place, settings and seed grow the same fern in TypeScript as in Blender, to float error (mathutils keeps its vectors in 32-bit floats, the port in 64).
`scripts/foliage-parity/` holds the on-demand checks that proved it, each a Blender script that grows the add-on's plant on a real rock and a bun script that grows the port's on the same triangles and compares them; they need Blender, so they are not in `bun run test`.
The ivy draws from Python's `random.Random`, numpy's `default_rng` and Blender's noise, so those are ported too, bit for bit (`pyRandom.ts`: the Mersenne Twister with CPython's seeding, numpy's SeedSequence and PCG64; `blenderNoise.ts`: Blender's original and improved Perlin, with its tables, every step rounded to float32 as Blender computes it), and an ivy grown from the same strokes is the add-on's card for card on a rock square on the plane.
On a turned rock it differs by a few leaves in a thousand: Blender carried the rock into the world through a float32 matrix and numpy's BLAS, which tips a handful of threshold tests the other way.
A rock of several shells was joined by Blender's exact boolean union, which is not ported: the ivy grows on the shells side by side (the union's own fallback) and says so in its warning.

Where the Python decided on float32 values (mathutils vectors, Blender's float properties) the port rounds the same way, so the same thresholds fall the same side; the fern still differs from Blender by one leaf in two of its thirteen parity cases, a pair decision 6e-8 from its threshold.
A mushroom or orb's attachment normal is read from the face nearest a point that usually lies on an edge, and which face wins is Blender's BVH order: the port picks an equally valid face, so a member can stand a little differently than it did in Blender.

The Python add-ons stay in `tools/blender/`: they are the reference the parity checks compare against, the editor's field labels and bounds are still read off their registered properties (`just decoration-schema`, `src/level/decorationSchema.json`), and a model's `.blend` may still hold plants the scene exporter grows.
A change to a generator is made in TypeScript; port it back to the add-on only if a model needs it.

## Frames

The request is in the formation's frame as the level holds it (three's axes, x right, y up, z toward the camera, metres).
The generators work in Blender's axes (x, -z, y of those), with the rock standing at its frame in the scene (`decorationFrame`: its turn and its depth off the play plane), exactly as `decoration_prepare.py` stood it, because every constant direction in them is the world's: up, the camera's side (Blender -y), and the depth the detail budget reads.
`grow.ts` maps the rock in, lands a placed plant's point on the rock along its normal (as `land` did), roots the plant with its +Z on the rock's normal and its +Y toward the camera (a glow patch unturned), grows it, and carries the result back into the rock's frame in three's axes.

A placed plant is grown where it stands (`onRock`), so it is drawn there turned and sized by its own `turn` and `scale` about its root (`decorationDelta(d, grownAt)`); while a drag's regrowth is on its way, the last growth is carried along by the same matrix from where it was grown.
A painted ivy is grown from its strokes in the rock's frame and drawn as it grew.

## What the game draws, and where

`TreeLook.mountGrownDecoration` grows a decoration once its rock has landed, on that rock as drawn: the baked tier the game loads, or the iteration mesh before a bake (`rockMeshOf`: every mesh of the decoded rock in its frame).
Growing on the drawn rock rather than on `rock.blend` means a plant sits on what is drawn: the bake's bowed creases, the tier's decimation and all.
The editor draws the same tier the game does, so it shows the plant the game grows.

The growth runs in a worker (`foliage/worker.ts`), one of a pool of up to four; a rock always goes to the same worker, which builds its hierarchy once.
A growth is named by its rock's file, the rock's frame and the request (`growthKey`), and cached by that name: the editor rebuilds its scene inside a frame, and a growth already made is mounted on the spot.
A growth changed by an edit keeps the decoration's last growth drawn until the new one lands, so an edit never blinks a plant out.
Each decoration has one growth in the workers at a time: a drag asks for one a frame, and an ask made while one is on its way waits and is replaced by any later one (`queued`), so the plant follows the pointer rather than falling ever further behind it.
A growth's meshes are built once and mounted as clones sharing them, as a loaded export is (`grownFor`).

The meshes are built as GLTFLoader built them from the export: the same Blender names (`formation.fern`, `formation.ivy`, its child `formation.ivy.shadow`), materials and factors (`Foliage`: the atlas times the vertex colour, alpha cut at 0.35, both sides, roughness 0.9, specular 0.3), attributes (glow flora's `_glow`, `_gill`, `_sway`, `_extra`), and then prepared by `prepareExportMeshes`, the one rule every export's meshes go through: the leaves' shading and shadow biases (`wearIvyLeaves`), the glow flora shader, the decal casting nothing, the depth prepass and the background lift.
So a grown fern is dressed exactly as a loaded one was, by the same code.

The atlases the export used to pack into every plant's file are store assets of their own (`RAW_ASSETS`: `foliage-atlas`, `ivy-cutout-atlas`, `ivy-clump-atlas`), each the add-on's drawn sheet in `assets-src/scenes/textures/` through `assets:optimize-texture --map base`, which keeps the alpha exactly.
The add-on also shipped smaller atlases for plants deep behind the plane (`lod_atlas`); the GPU's mip levels do that now.

## The editor

A grown decoration's panel has no Grow button and is never stale: it says what the last growth came to ("Grown live: 18 fronds, 6,120 leaves, 9,804 triangles in 14 ms"), that it is growing, or why it did not grow.
Its fields are the add-on's, as before (plus a fern's and vine's palette, the game's own: a swatch per colour, a cross on a swatch's corner to remove it, + to add one); each change grows it again in place (`TreeLook.moveDecorations`), with no rebuild of the scene.
A fern changing variety takes that variety's starting shape (`FERN_VARIETY_DEFAULTS`), as the add-on's panel gave it.
**New** beside the seed picks another seed.

**Copy parameters** and **Paste parameters** (`src/editor/settingsClipboard.ts`) copy one decoration's settings onto another of the same kind in one undo step: copy fern A's, select fern B (or place a new one) and paste, and B grows with A's parameters where it stands.
The seed, the place, the turn and size and a painted decoration's strokes stay the target's own, as the add-ons' Copy to Selected kept them.
The copy is kept in localStorage, so it pastes in another editor tab, and is written to the system clipboard as JSON.
Paste is offered only on a decoration of the copied kind.

Ivy grows as it is painted: each stroke grows it again, while the brush is still on.
Enter or Done ends the brush; Esc still throws away the strokes since the brush came on.

## Colour

A fern's and a hanging vine's leaves are painted cards (the atlas is drawn green), tinted per leaf toward a colour from the plant's **Palette**.
The palette is a list of sRGB colours (`settings.palette`, `["#2c4f25", ...]`), as many as the author wants, in any order: the generator sorts them dark to light and gives the darker to older leaves (a fern's outer fronds, a natural vine's root end) and the lighter to younger ones, with Leaf Variation or Variation stepping a leaf to a neighbouring colour.
Until one is set it is the add-on's six greens (`SHADES` in `library.ts`, which the add-on picked from with its `shades` toggles), so a plant with no palette grows exactly as before.
The palette is the game's own field: the add-on has no property for it, so `decoration_schema_export.py` declares it in `GAME_FIELDS`, and the parity checks turn a case's `shades` mask into the palette it means (`shadesPalette`).

A leaf's colour is always its palette colour: each channel of the painted piece is scaled by the ratio that takes the piece's average paint to that colour, so the paint's light and dark survive (`tint` in `library.ts`).
**Paint Tint** is only how bright: at 1 the leaf is exactly as bright as its palette colour, at 0 as bright as the paint, between them in between (linear luminance), so 0.6, the default, lifts the add-on's dark greens toward the brighter paint as it always did.
Until 2026-12-01 Paint Tint mixed the paint's own colour back in, not just its brightness: 40% of the painted green at 0.6, which outweighed a dark violet palette and grew olive and grey-blue ferns instead of violet ones; the default green ferns shifted a little (slightly bluer, as the greens are) when it changed, and the add-on (`library.py` `tint`) changed with it, so the parity checks still compare like with like.
**Brightness** multiplies every colour of the plant, the stems and crown too (1, the default, changes nothing); it is the game's own field (`GAME_FIELDS`), which the parity checks give the add-on's 1.
The stems keep their painted greens and browns.

The ivy's leaf atlas is white, so its Colour section (three tones that patch across the carpet, the crown and shade colours) dyes it entirely; it has no palette.
Mushrooms and orbs have Body and Glow colours, glow flora its palettes.

## Ivy's strokes are in the level

The game grows an ivy from its strokes, so they ship in the level: a grown painted decoration's `strokes` are on its `Decoration3D` node (`DecorationObjectData.strokes`), not in the paint sidecar, which only the editor reads (`levels/paint/`).
They are metres in the formation's frame, as the sidecar's are, so they are never scaled with the level's pixels.
Moss and material layers keep theirs in the sidecar.

The river's ivy, migrated from its Blender scene, had strokes in neither place: only its old growth's request kept them (`meta.json` in its store folder).
The editor takes them from there into the level when it opens one (`adoptGrownStrokes`), and the autosave writes them; until a level has been opened in the editor once, such an ivy is drawn from its old export.

## Lost decorations

A placed decoration a regenerate could not carry onto its new rock is `lost` and was always "left as it was" ([formations](formations.md#decorations)): drawn where it last stood, from its old growth.
Grown where it stands now, it would grow nothing ("Root is off its host"), so one that still has a Blender growth from before 2026-11-30 is drawn from it (`growsItself`), and keeps its `built` on save, until it is dragged back onto the rock.
One with no growth to fall back on (it never grew in Blender either) draws nothing, and its panel says why.

## The level's light

The light bake reads every static decoration as a piece; a grown one has no stored file, so it is a piece of kind `grown` (`lightBake.ts`) carrying what grows it - the rock's served file, its frame and the request, made by the same `grownRequest` the renderer asks with - and the bake grows it under bun on that rock file and writes a GLB for Cycles (`scripts/grownGlb.ts`), as it does for a bouncy-look mushroom ([lighting-and-surfaces](lighting-and-surfaces.md#baked-emission)).
Its file is named by a hash of that source and `GROWN_BAKE_VERSION`, so a change of settings, place or rock puts the bake out of date; **a change to a generator does not**, so bump `GROWN_BAKE_VERSION` with one.

What reaches Cycles: a fern's, a vine's and an ivy's cards wear the atlas the game draws, alpha cut at 0.35, so they occlude as leaves; a mushroom's and orbs' emission is their emission map at their strength (`KHR_materials_emissive_strength`); glow flora's is a custom `_GLOW` attribute, the shader's emission averaged as it leaves the surface (the pulse over time, the gill lines over the angle, `averagedGills`, the fresnel rim over the hemisphere), which `light_bake.py` `emit_by_vertex_colour` wires as the emission colour (the material's `emissionByAttribute`).
The ivy's shadow decal is left out: in Cycles it would block light the game then darkens again.

A decoration still drawn from an old Blender growth (`growsItself` false: an ivy whose strokes are not found, a lost one) is baked from that growth's file, as before.
