# Moss in Blender

## Independent patch builds (2026-12-01)

Request version 8 builds separated painted regions independently. Previously
`moss-sflb` was one node with 184 stamps and one mesh/atlas: its last saved
export took 236.7 s. A profiled repeat spent 12.9 s shaping the mound, 19.7 s
clearing rock, 60.1 s repairing folds and 85.2 s printing. The paint cache alone
did not avoid any of those finishing stages.

`formation/mossPatches.ts` conservatively groups positive stamps with a margin
for dabs, the apron and displacement. Nearby regions stay together; erasers
are copied into every region they might affect, in original stroke order,
and cannot join regions. The reported moss becomes three jobs of 101, 39 and
44 stamps. Each retains the authored seed, independent of group order.
Texture-only layers retain their single-atlas path.

`scripts/mossPatchBuild.ts` caches each complete patch GLB under its own request
hash, runs at most two missing patches concurrently, and combines all patches
into a self-contained GLB with one scene. Geometry, transforms, UVs and embedded
textures are carried through; the normal-map and lip shaders work on each mesh.
An edited patch cannot change another patch's seed, atlas, geometry or cache
key. The cache also checks generator source, so stale binaries do not silently
satisfy a regeneration. A failed patch keeps the previous aggregate and retains
successful children for retry. `--force` explicitly rebuilds all children.
Global settings, seed or host changes legitimately invalidate all affected
patches. The initial separation can change dab/tuft placement once; subsequent
edits keep unrelated regions fixed. Separate materials add draw calls, without
adding shader features; this change targets generation latency.

The palette brush now starts a new moss decoration when a new press reaches
no existing moss, instead of falling back to the last moss on the rock. Touching
strokes still join patches as before. Existing multi-region decorations need
no level migration: the build service partitions their paint internally.

Collision checks now pass NumPy's bulk `.tolist()` arrays directly to Blender's
BVH, avoiding repeated Python tuple conversion. On the captured large mesh,
ten checks took 0.83 s before and 0.49 s after with identical collision masks;
the complete stored fold repair produced byte-identical vertex positions in
30.5 s versus the earlier 41.6 s. A fully withdrawn repair step now stops rather
than repeating the same deterministic work for the remaining passes.

Separated builds took 128.4–129.1 s versus 236.7 s; changing one stamp in
the middle patch took 23.7–24.1 s, building one patch and reusing two. These are
local wall times, not an FPS claim, and cold construction of every patch is
still expensive. The first combined build has 102,887 triangles versus 116,232
before. Existing small rock-contact warnings remain (17.9 cm² combined versus
18.7 cm² previously); this optimization does not hide them.

Validation: `scripts/test-moss-patches.ts` covers grouping, ordered erasers,
stable unaffected hashes, stale/corrupt caches, merged scenes/transforms and
alpha materials. The real edit build confirms two cache hits. The river fold
checks, formation checks without Blender, TypeScript and production build pass.
Chromium captures of the combined asset show three correctly placed moss
meshes and no shader errors. Level files are not changed by this generator
update; regenerate from the editor to adopt the already-built result.

## Curvature-aware vertex allocation (2026-12-01)

The opt-in **Preserve Curves** setting (`adaptive_mesh`, Quality, printed
mounds only) replaces blanket crease locks with shape-error-limited
simplification. On BALL's starting patch `moss-2d3t8`, the
old mask pinned 2,214 of 3,486 grown vertices (only 291 were boundary vertices).
The remaining regions absorbed the collapse: despite retaining 4,361 skin
triangles, sampled source-to-result displacement reached 17.1 mm.

The new pass locks the open boundary and lets quadric error distribute the
remaining vertices. It checks source vertices against the candidate surface
and candidate face centres against the source, raising the requested budget
until the sampled error is within 2–5 mm (4% of Resolution, clamped). At most
eight trials double the budget then bisect a successful bracket; the source
mesh is the safe fallback. This is a sampled distance check, not an exact
Hausdorff bound. With this enabled, **Triangles / m²** is a starting budget;
curvature can require more. Texture-only and mesh-cut edges retain their paths.

Simplification alone preserved an angular crown already present in the grown
mesh. Before collapse, a single selective refinement pass adds shared cubic
PN-edge midpoints where the normal-derived curve bows over 2 mm away from the
straight edge. Flat edges add nothing, boundary vertices stay fixed, and bends
with endpoint normals more than 60° apart are excluded. The existing inversion
guard limits the new points' movement. The real patch adds 276 points before
simplification; its largest eligible chord correction is under 5.5 mm. Rock
clearance and local fold repair still run after simplification.

The rebuilt patch has 3,689 skin triangles and 4,489 including clearance and
grass, versus 5,177 previously (13.3% fewer). Sampled simplification error is
1.70 mm relative to the refined surface; the complete build reports zero rock
penetration and exports in 4.9 s. Matching Chromium captures show the rounder
crown and retain console logs. Grass is sampled on the finished mesh, so its
positions change even though density and style do not. Shader cost is unchanged.
BALL's `moss-2d3t8` now enables Preserve Curves and references this rebuilt
asset; all other level values and moss references are retained.

`moss_budget_check.py`, loaded with the prepared `moss-2d3t8` scene, checks the
curvature pass, boundary/winding preservation, carried attributes and shape
error. `-- --legacy` fails at 17.1 mm; the new path passes below 2 mm. The two
reported river defects also pass `moss_fold_check.py` after the new allocation,
with no inverted faces or triangle crossings. Use `-- --adaptive` to exercise
that path in the fold check. The setting is finish-only, so toggling it reuses
paint growth. At introduction the request version stayed 7: enabling the nondefault setting changes
the individual request hash without invalidating every other moss asset.

This is deliberately not the default after testing the large cave patch.
Its source refines from 108,155 to 113,615 triangles, then simplifies to 89,649
in 2.94 s. But subsequent clearance/fold handling brings the final asset to
155,203 triangles and 224.3 s export, versus 116,232 and 163.6 s for the existing
allocation. It also reports 24.6 cm² residual rock contact versus 18.7 cm².
Both builds finish below the 300 s generation limit, but this is a quality
tradeoff, not a general generation speedup. The large patch's saved reference
is retained. An earlier search jumped from 52% directly to the whole source;
the corrected search bisects that remaining bracket rather than skipping it.

## In-game integration and large hosts (2026-12-01)

Request version 7 promotes the approved study: 1.5× perimeter dabs tucked to
25% protrusion for continuous mounds, 2 cm Dab Edge blending, and the existing
volume, tuft, contour and local fold repairs. Perimeter shaping runs once in
paint growth and is cached with the resulting dabs. The raw growth remains
available for historical comparisons. Texture-only layers retain their own
coverage path; their default color blend is also 2 cm.

`render3d/mossSurface.ts`, called by the shared export loader, adds the accepted
linear normal map at strength 1 and 30 cm world-space tiling. The shader is
shared with the preview, applied after lip shading, and masks swatch-UV grass
triangles. One map is shared across moss materials, mipmapped with anisotropic
filtering and faded when subpixel. Triplanar projection costs three normal
samples, without extra geometry or draw passes. The map is pinned in
`RAW_ASSETS`, included in the level preload and local build, and its recorded
provenance is the user-supplied reference edited through imagegen. These local
changes do not publish assets or deploy the game.

BALL's 22 visible/authored moss references were rebuilt locally. Fifteen used
the current paint sidecar; seven had no remaining sidecar entry and were
rebuilt from their existing asset metadata's original host and stroke recipe,
preserving placement. Those seven already referenced older hosts and remain
stale relative to their current formations; their missing paint was not
invented or restored into the sidecar. Only moss build references and the
successfully rebuilt timeout's lost marker changed in the level. An equality
check after stripping those changes confirms every other level field is
unchanged. The shader also applies when existing moss assets load in the editor.

Validation: the production Vite build and TypeScript check pass; all 194 node
cases pass. Two Chromium game captures (river moss and the large cave patch)
load without shader/browser errors. The broader rendering suite is 266/267:
its unchanged glass-chain test reports a link reaching 104.23 mm from the
centre against a 115 mm inner edge. The one-frame recording also reports the
existing sleeping-chain length invariant, so visual captures use frame zero.
No chain/physics code was changed for this task.

Large-host selection in `stampbrush/geometry.py` now tiles both triangle and
stamp axes. Previously one temporary array was `(all host triangles, 64, 3)`
doubles, even for distant unpainted geometry. On 50,000 triangles and 64 stamps,
tracemalloc measured 196.8 MiB peak temporary memory before and 4.8 MiB after
(0.093 s vs 0.060 s). `moss_selection_check.py` verifies identical conservative
selection, including a large triangle whose corners lie outside the brush,
and a bounded allocation across several batches. Full host geometry is still
retained for closed-shell inside/outside queries; this is not unsafe clipping
of the rock into open fragments.

The saved failing request `.cache/decoration-DUxLJa/request.json` (host
`59ddbbc3e1fd…`, 184 stamps) previously hit the 300-second timeout. Current
profiling found 32,844 host triangles, 55,565 grown vertices, about 9 s draping
and 17 s clearing the rock. The fold repair repeatedly rebuilt a BVH for the
whole affected region during each backtracking retry. It now rechecks only
faces incident to vertices moved by that retry, with at most 32 retries,
retaining the last validated state on a stall. A captured 55,928-vertex repair
completed in 41.6 s (85.4 s in the earlier whole-patch probe), with no new
inverted faces or triangle/rock intersections.
The complete production rebuild now succeeds: 157.1 s generation, 163.6 s export (previously a 300 s generation timeout). The earlier integration build with whole-patch repair took 266.1 s export. The two reported river defects still pass their dedicated checks. Residual
contacts in the large asset predate this repair and remain reported rather
than being hidden or described as a fully clean mesh.

## Continuous moss and faster builds (2026-12-01)

The painterly dab shapes, color layers and palette are retained. The default
**Continuous Moss** option fills the painted interior even when a gap between
dabs is smaller than the growth mesh's spacing. Previously those gaps escaped
the vertex-component pinhole check and could become holes in the printed alpha.
Interior coverage is carried through simplification into the print. A one-ring
inset from the painted boundary protects erased areas and leaves the organic
outer dab outline intact. This is a coverage fix; it does not conceal geometry
that penetrates the rock, which still goes through the clearance pass.

Continuous Moss also omits detached stray clumps, including when a decoration
still stores a nonzero `Strays` setting. With it disabled the legacy Strays
controls are available; new moss defaults to zero strays. **Volume**, under
Height, defaults to **1.5** and multiplies the sheet and pile height after paint
growth. Set Volume to 1 for the original thickness. None of these changes alters
the palette, brush shapes or tone assignment. Existing decorations pick up the
new controls' defaults when regenerated; stored Floor/Lift values stay authored.
The moss request version is 8, making moss builds stale in the editor without
invalidating material layers. Use **Grow N out of date** to rebuild them; level
files and published assets are not rewritten by the code change itself.

**Grass** now defaults to **18 tufts/m²**, up from 6, with the same 4.5 cm
maximum blade height and 10 blades per tuft. These are geometry in the existing
moss mesh and material, so density adds triangles without adding draw calls.
Saved Grass settings remain authoritative: set Grass to 18 on existing moss to
apply the denser look. The real preview exports use `--grass 18`; their original
panel retains the source asset's 6 tufts/m². Grass edits reuse paint growth.
On the reference asset this adds 985 triangles (17,683 total).

The optional `--blend-edge 0.02` review export compares the current paint with
2 cm feathered dab edges at `/real?blend=1&view=close`. It uses the existing
**Dab Edge** compositing: a dab's edge mixes with the actual colors below it,
with opaque centers retained. Only the baked RGB changes; the export check
requires identical geometry, UVs and alpha. There is no extra runtime shader
work. The approved 2 cm blend is now the production default (version 7).

The accepted blended appearance is also the base for the optional surface
normal study at `/real?detail=1&view=surface`. Both sides load the same blended
mesh; the right receives a shared 512² leaf-cluster normal map with adjustable
strength, leaving its painted RGB and geometry unchanged. See
`tools/moss-prototype/README.md` for the method, cost and preview limitations.
The final selected normal shader is now enabled in-game; earlier maps remain comparisons.
The subsequent `/real?reference=1&view=surface` experiment uses the user's
supplied 1024² normal map directly, with strength and tile-size controls.
The selected follow-up is `/real?reference=2&view=surface`: the second supplied
map with its watermark removed via imagegen, strength 1.0 and 30 cm tiling.
These settings now also drive the production shader.

The half-size edge-dab and closed-rim experiment was reverted. The current
`tools/moss-prototype/edge_study.py` (`/real?edge=1`) instead enlarges exposed
perimeter dabs by 1.5× and tucks their centers inward so about one quarter of
their full width protrudes past the local paint boundary. Interior dabs and
the previously accepted rim/floor are retained; there are no added side walls.
This changes the silhouette, not the underlying open-sheet construction.
The approved treatment now runs in production paint growth; the README retains the historical comparisons.

### Sawtooth cutout on the surface

The chart-gutter fix below did **not** resolve the user's repeated sawtooth
report. The next diagnosis reproduced the same rock section in lit and unlit
browser views. At a visible notch, the coverage field was -0.84 mm but the
signed distance was -20 mm: sign was evaluated on the sheet, while magnitude
came from sampled outlines in the dabs' tangent planes. Curvature and sample
pruning separated those two contours. Across adjacent texels roughly 5 mm
apart, the alpha could jump through its entire 40 mm distance range. Filtering
that binary step made teeth, and the rolled-lip shader emphasized them.

The print now reconstructs the coverage contour **on its own sheet** using
sub-texel crossings of raster-cell triangles, then measures distance to those
surface segments. Native spatial bins restrict each distance query to nearby
segments, rejecting opposite-facing sheets. Atlas neighbours with discontinuous
positions/normals cannot form segments. Coverage still includes filled gaps;
buried dab boundaries do not become lips. RGB, geometry, normals, indices and
UVs are unchanged in the before/after export; only alpha changes. No runtime
samples, draw calls, texture size or triangles are added.

`moss_contour_check.py` compares against an analytic circle on a sheet displaced
from its dab plane. Maximum error falls from 20 mm to 0.0732 mm (0.0279 mm RMS);
the same check fails against the old implementation via `--reference`.
It also checks the binned native segment queries against brute-force distances.
The existing chart-seam check still passes with zero mismatched cuts.
On the real asset, large jumps across adjacent spatial samples fall from 4,279
to 197 (the residual includes opposite-facing atlas neighbours); the inspected
visible chart section falls from 61 to zero. Reconstruction alone measured
0.19 s. Browser captures at `/real?edge=1&contour=1&view=edge`, also with
`&diag=flat`, show the previously toothed contour rounded, with clean console
logs. This verifies that reproduced section, not every possible camera/asset.

The full river generation/cache check passes: 13.2 s cold and 8.9 s cached,
bit-identical cached output and zero measured rock penetration.

Moss request version 5 invalidates previous generated moss. The preferred normal
map and larger/tucked dabs were preview-only at version 5; version 7 integrates them.

### Interior fold repair (2026-12-01)

The triangular pinch and elongated split were real mesh folds on
`Terrace.003.moss`, visible with an opaque material as well as the normal map.
Blender-world focus points are (9.035, -0.943, -8.909) and
(11.108, -0.965, -9.327). A stage audit found no non-adjacent crossings at either
point after draping, then 2 and 6 after the pile offset. The draped sheet also
contained folded adjacent strips with 0.15–0.3 mm edges beside 30 mm edges.
The existing offset line search, diagonal flips and rock clearance did not
remove these inherited folds. Attenuating the pile removed crossings but left
visible slivers, so crossing counts alone were not an adequate detector.

After simplification and rock clearance, `_fair_folded_patches` now relaxes
inverted faces and their two-ring neighbourhood against the rock. It uses the
carried sheet normals as its orientation reference, holds the mesh boundary
and surrounding vertices fixed, and limits relaxation to 48 passes. A line
search rejects new inverted faces and new triangle/rock intersections. Checking
only vertex clearance was insufficient: a subsequent clearance pass could
lift chords and fold the repaired boundary again. Attributes stay attached to
the same vertices and the print is baked after repair.

The two reported regions have 2 and 4 inverted faces before repair, zero after,
and zero proper triangle crossings after repair. `moss_fold_check.py` checks
both locations, unchanged boundaries, no new inverted faces and no rock
penetration. Its synthetic check also verifies clean geometry is unchanged;
`-- --without-repair` fails on the deliberately folded patch. Across the entire
asset, inverted faces fall from 37 to 4 and proper crossing pairs from 68 to 19:
this is a local repair, not a guarantee of globally intersection-free geometry.

The full river generation/cache regression passes (16.6 s cold, 11.1 s cached
in this run, bit-identical cached output and zero rock penetration), as do the
crease, printed-seam and contour checks.

The repair adds about 1.7 s in the isolated mesh probe and keeps the 16,727 skin
triangles. The exported comparison contains 18,737 triangles including tufts;
changed surface area slightly changes the scattered tuft count. It adds no
rendering pass or texture lookup. The accepted contour calculation, normal map
(strength 1, 30 cm tile) and tucked edge dabs are retained. The latter two remain
integrated in version 7. Moss request version 6 makes existing generated moss
stale so the generator repair applies on regeneration; saved scenes and levels
are untouched.

`tools/moss-prototype/fold_study.py` exports the repaired asset without changing
the retained before asset. `/real?edge=1&folds=1` has **Pinch** and **Split** camera
buttons. Capture both spots and the accepted edge with
`MOSS_PORT=0 bun tools/moss-prototype/serve.ts --real-shot --folds`.

### Jagged cutout at texture-chart joins

The printer now extrapolates position, normal, pile and fill data into each
chart's gutter from the nearest triangle. Previously the gutter repeated the
nearest interior texel, effectively clamping the distance field at each chart
edge. Two charts meeting at the same physical edge could therefore disagree
about the alpha cut and produce sharp notches. Gutter writes stay inside the
chart's packed rectangle. The texture and geometry resolutions are unchanged.

`moss_print_check.py` forces a circular patch across two differently rotated
charts. The old code has 13 mismatched cut samples and 0.0295 RMS alpha error;
the fix has zero mismatches and 0.00192 RMS. The same test was run against the
old implementation and failed. On the actual tucked-edge river export, seam
pairs that disagree at one of nine sampled points decrease from 179 to 54;
finite-resolution filtering still differs slightly across differently projected
charts. The previous screenshot's exact orbit was not captured; Surface and
Rim browser comparisons cover the regenerated sample.

Separately, a coarse hole-fill mark is now accepted only where nearby dabs
surround the texel. It cannot alone draw a polygon beyond the dab perimeter.
The packing-hole, erasure and outside-coverage checks still pass. This adds
build-time gutter work, not runtime samples, draw calls or triangles. Use
`blender -b --factory-startup --python-exit-code 1 --python tools/blender/moss_print_check.py`
for the seam check, alongside `moss_build_check.py`.
After this fix the saved river sample measured 15.9 s cold and 10.6 s with
paint cached. Cached and uncached output still matched exactly, and the
tucked-edge before/after GLBs had identical geometry, normal, UV and index
buffers. The earlier 13.3/8.1 s measurements below predate the gutter fix.

The earlier native optimization retained the sampled dab boundaries and
distance rules (now only used for arbitrary point probes without a print
raster). Its coverage, nearby-outside-texel and minimum-distance queries run through
`native/src/moss.cpp`, avoiding large pairwise temporary arrays and skipping
brush tests once a point is covered. On saved river `Terrace.003.moss`, the
original and native outline had **zero sign changes** and a maximum distance
difference of **3.5e-18 m**; the stage fell from **13.23 s to 2.49 s**.

Paint growth is cached before displacement in `.cache/moss-paint/` as NPZ arrays
(no pickle), shared by separate Blender workers. The key includes the source,
Blender/numpy versions, host surface and transform, strokes and paint settings.
Volume, Lift, Wall Share, Height Blur, Rim and Drape can reuse the paint. Floor
still affects the host weld and therefore invalidates it. The cache keeps the
32 most recently used entries; writes are atomic. `MOSS_PAINT_CACHE=off` disables
it, and another path selects a separate cache for checks. Every hit reconstructs
fresh dabs before the mound moves them, so an earlier shape cannot contaminate
the next one. Finished mesh/print caching in `ops` continues to work separately.

Measured on that saved moss (growth + finish, excluding Blender startup, glTF
export and texture compression): **23.0 s original**, **13.3 s updated cold**,
**8.1 s with paint reused**. The updated build had 16,698 triangles, a 2048 print,
153 fewer stray dabs and zero measured rock penetration. The 6,554 main paint
dabs and their tones matched the legacy growth exactly. Cached and uncached
finished vertices, triangles, UVs and image were bit-identical. These are one
sample's CPU build timings, not frame-rate or whole-level export claims.

Checks:

```sh
blender -b --factory-startup --python-exit-code 1 --python tools/blender/moss_build_check.py
blender -b --factory-startup assets-src/scenes/river.blend --python-exit-code 1 --python tools/blender/moss_build_check.py -- --export tools/moss-prototype/out/real --grass 18
```

The small check proves the former sub-resolution packing hole is present with
continuous coverage off and filled with it on, while an authored erasure and
the outside stay clear. Native predicates are compared with independent array
queries. The river check verifies paint reuse after a volume edit, exact cached
output, unchanged main dabs/tones and rock clearance. The optional exports are
shown side by side by `bun tools/moss-prototype/serve.ts` at `/real` with the
game's moss shader and a neutral rock material. The specific user screenshot's
level/decoration has not been identified; that exact hole is not yet verified.

The sections below retain the original workflow and its historical defaults.

**The by-hand workflow is retired** (2026-11-26, with the Blender scenes, [blender-scenes](blender-scenes.md)): moss is no longer painted into a level's `.blend` in Blender and shipped by `just scene <level>`, which is gone.
A moss is now a `Decoration3D` child of its rock, painted in the level editor's Decorations workspace and grown headless by `scripts/decoration-build.ts` ([formations](formations.md#decorations)).
That job still runs this add-on's code, so the add-on lives on as a library.
`tools/blender/decoration_prepare.py` makes the moss with `moss.ops.create_moss` and stores the editor's strokes through `stampbrush`, `tools/blender/scene_export.py` grows and exports the mound with `moss.ops` and `moss.build` (side by side through `growth_pool.py`), and a texture-only moss is painted into the rock's paint UV by `tools/blender/decoration_layer.py` through `moss.build.layer_map` ([texture layers](formations.md#texture-layers)).
The editor's Decoration panel shows the add-on's own settings, read off its registered properties by `just decoration-schema`.
Dark, Light and Grass Tip are stored as sRGB and decoded by `settings.params()`;
the editor schema marks these as gamma-encoded despite their legacy Blender
`COLOR` subtype. Previously the picker encoded them a second time (Dark
`#2b433a` appeared as `#728c83`). The swatch correction leaves saved settings,
generated textures and the in-game appearance unchanged; Glow Colour remains
linear. Swatches show unlit base colours, while scene lighting and tone mapping
still affect the rendered moss.
So what is grown, its settings and the numbers that chose them are current.
The panel, the brush in Blender, `just moss-install` and the export of a level's scene describe the retired workflow, and are kept for the reasoning behind them.

New moss defaults match `Terrace.003.moss` in `river.blend` (2026-11-14):
Resolution **0.05 m**, Floor **0.001 m**, **400 triangles/m²**, Texel Size
**0.005 m**, Max Texture **4096**, Detail **1**. Other generation settings and
palette already match. Explicitly stored settings remain authoritative.

## Crease protection during simplification

The printed mound's collapse pass now protects bends of at least 30 degrees
in the **grown mound**, plus the immediately neighbouring triangles. Its open
edge remains protected as before. This keeps the surface around rock junctions
while allowing smooth areas to follow Triangles / m²; that setting is a target,
not a requirement to collapse away a crease. Texture Only does not run this pass.

This fixes the triangular fans on `Terrace.015.moss`, spanning `Terrace.015` and
`Cube.002`. At 400 triangles/m² the old collapse reduced a 19,277-triangle skin
to 1,487 faces with edges up to 66 cm long; the clearance pass could lift it off
the rock but could not recover the lost surface shape. Protecting the junction
produces a 12,666-triangle cleared skin, with the largest sampled departure from
the original mound reduced from 27.5 to 10.7 mm. The close-up render no longer
shows the textured triangular fans. The paint, dab sizes and DOF rules are unchanged.

Regression: `blender -b --factory-startup assets-src/scenes/river.blend
--python-exit-code 1 --python tools/blender/moss_crease_check.py -- --render`
checks the local crease mask, the real mound's geometric departure and rock
clearance, then writes `/tmp/moss-crease-fixed.png`. It does not save the scene.

## Automatic depth-of-field LOD

Moss and ivy rebuilds (including export) now budget generated detail for the
in-game **High** DOF setting. Blender's positive Y is behind the gameplay plane;
foreground and the first 1.5 m behind it retain authored detail. The budget uses
the nearest positive paint stamp's world-space extent, including its radius and
a growth margin; ivy also includes the full extent of placed vines. An instance
spanning sharp and blurred scenery conservatively keeps the sharper detail.

The world-space blur radius is `0.016 * sensor_height / lens * (depth - 1.5)`.
Camera distance cancels for the head-on perspective game camera. The generator
uses two samples per blur radius for ivy, and one for moss, reading the lens from `guide.camera`, or the
game's default 34-degree vertical field of view when no guide exists. Rebuild
after moving scenery or changing the guide lens; export recalculates automatically.
This is baked generation LOD, assuming High DOF, not runtime mesh switching.

Moss scales its dab radii by `max(1, blur_radius / authored_dab_min)`, preserving
the min/max ratio. It generates those larger dabs directly, without generating
fine dabs to average later. Geometry spacing and print texels are independently
bounded by the blur radius; mound density is capped and hidden grass omitted.
The erosion, buffers and colour-placement controls remain authored. Once the blur
radius reaches the authored moss grain (`Dab Min`, or `Floor + Lift` if smaller), moss automatically
uses **Texture Only**: a decal preview in Blender and paint in the host rock's
albedo on export, with no exported moss mesh. The authored mode stays unchanged,
so moving it nearer restores Mound on rebuild. Like manual Texture Only, this
mode has no emission. Authored colour
placement and manual Detail remain in effect. Texture Only still exports into
the host rock's existing map; this does not resize the rock's shared texture.
Ivy switches to clump cards when individual leaves fall below the budget,
coarsens surface refinement and clump spacing, and generates shared power-of-two
atlas variants from 64 to 1024 pixels. Material variants keep near and far ivy's
textures independent. Authored settings and paint are never rewritten.

Verification: `blender -b --factory-startup --python-exit-code 1 --python
tools/blender/growth_lod_check.py` checks focus/foreground, transformed paint,
near/far ivy geometry and materials, and moss cache invalidation and generation.


Since 2026-10-02 moss is **painted onto a scene in Blender** with the moss add-on, `tools/blender/moss/`, and grown as a low mound whose colour is printed dab by dab: a dark base at its rim, lighter clumps inside, and the lighter the moss, the taller it stands.
It is the cave sheet study's moss carpet (the record is `cave-sheet-study/moss_study.py` and [cave-look](cave-look.md)), settled with the owner over many rounds on 2026-10-01 and 2026-10-02, made into a tool.
Until that day "moss" was the name of the ivy add-on; it is now [blender-ivy](blender-ivy.md), and the owner's words on the difference were "the current moss pipeline is actually an ivy carpet pipeline. They are different effects".
Until 2026-11-26 it lived entirely in Blender, like the ivy: the paint and the settings were saved in the `.blend`, the mound and its print were exported by `just scene <level>` (retired), and the exporter first rebuilt any moss whose saved mound was not what its paint, settings and rock made now (see "The export keeps what is current").
Now the paint and the settings are the level's (a `Decoration3D` node, its strokes in `levels/paint/<level>.json`), and a decoration build hands them to the same exporter, which grows the moss on its one rock.

## Bioluminescence

Since 2026-11-14 the **Bioluminescence** panel adds **Emission** (off by default),
**Glow Colour** and **Glow Threshold** to existing **Mound** moss. Its painted
dabs, mound geometry and tapered edges are unchanged. Only printed tones above
the threshold between Dark and Light emit, rising toward the brightest summits;
the dark margins stay matte. Equal Dark and Light colours have no brighter
summits to select and emit nothing. Green/lime emission suits the entrance;
teal/cyan suits the pool. The base palette remains the Tone panel's Dark/Light.

These controls update the material directly, even with Live off: they do not
regrow moss or change its paint. The generated emission image uses the existing
print UVs, is packed in the `.blend`, and survives glTF as an emission texture
with its strength. Copy to Selected and New Moss carry these controls too.
Rebuilding the print refreshes emission, and export refreshes it for kept mounds.

**Texture Only** moss is composited into rock albedo and does not support emission;
the panel asks you to switch to **Mound** and rebuild. This avoids a Blender-only
glow that disappears in the game. Existing moss remains non-emissive by default.

For illumination of rocks, roots, vines and the player, place matching lights in
the level editor. Emission is surface appearance; Blender scene lights are dropped
on export. See [lighting-and-surfaces](lighting-and-surfaces.md).

## Install

```sh
just moss-install      # once per machine; links the add-on into Blender and enables it
```

Retired with the by-hand workflow (2026-11-26): the install only puts the panel and the brush in an interactive Blender, which nothing needs now.
`tools/blender/addon_install.py` links `tools/blender/moss` into Blender's `user_default` extension repository and enables it; the decoration build, like the scene exporter before it, imports the package from the repo and needs no install.
The add-on shares its brush, the stamps' storage and the mesh helpers with the ivy in `tools/blender/stampbrush/`, reached through a symlink inside the package (`moss/stampbrush -> ../stampbrush`).

## Painting

Retired 2026-11-26: moss is painted with the editor's brush, a port of the stamp brush's coverage ([formations](formations.md#decorations)).
The Blender panel and brush below are kept as they stood, for the reasons behind the brush the editor ported.

The **Moss** tab in the 3D viewport's sidebar (N) has **Paint Moss** and **Erase Moss**, the same brush as the ivy's: left-drag paints on whatever mesh is under the cursor, Ctrl+left-drag erases, `[` and `]` resize, Escape, right-click or Enter end it, and navigation passes through.
The radius is in metres in the world.
Anything grown, moss or ivy, is transparent to the brush (it carries `grown_by`), so moss can be painted under ivy.

The brush paints **the selected moss**; with none selected (a rock, or nothing, is active) **Paint New Moss** creates one with its first stroke, and **New Moss** starts another with the selected one's settings.
A new moss, `<rock>.moss` after the rock it was first painted on, lives in a `Moss` collection, parented to that rock (its **frame**) with an identity transform and found again by the rock's **name** (`moss.host`), as the ivy is; it is selected, so the next painting carries on with it.
**Copy to Selected** hands one moss's settings to others.

### One moss, many rocks

Since 2026-10-09 a moss is not one rock's (the owner: "when I paint moss over the intersection of two pieces of geometry, I want the moss to naturally generate on both surfaces, as one single moss instance", and "remove the one-moss-per rock constraint").
A rock may carry any number of mosses, and a moss grows on every rock its paint reaches: each stamp that paints joins the rock under the cursor and every other visible mesh whose surface is within the brush's radius (`stampbrush/hosts.py`, `Reach`) to the moss's hosts (`moss.joined`, by name like `host`).
The stamps stay in the frame rock's local frame.
A moss on several rocks grows on their **exact boolean union** (Blender's exact solver, self-intersection on, hole tolerant when a rock is open, cached by the rocks' triangles): one surface cut along the line where the rocks meet, sharing its vertices there, so the paint's falloff, the erosion field, the clumps and the Drape all cross the seam as they would cross a crease of one rock, and nothing grows on the faces of one rock buried in another.
On a box sunk 10 cm into a slab with a stroke along the seam (scratch harness, 2026-10-09) the mound is one piece over the floor and up the wall with its light clumps on the seam, and none of it inside the box; one rock, as before, stops dead at the wall.
The union of river's Terrace.003, Terrace.006 and Cube.004 (30k faces) takes 0.9 s.
A moss on one rock of one closed shell skips the union and builds bit for bit as before.
A moss on one rock of several shells grows on the union of its shells (since 2026-10-10): river's Cube.004 is 31 rock chunks overlapping, and grown on its own triangles the moss covered the faces of chunks buried in others (3.3 m² of mound against 1.6 m² on the union, some of it 28 cm inside the rock), which every test of the mound against the rock then took for surface; its union takes 0.7 s.
The panel lists a moss's rocks, and for a selected rock its mosses (click one to select it).
**Merge Selected** (with two or more mosses selected) folds the others into the active one: their stamps carried into its frame and appended, their rocks joined, their objects deleted; the active one's settings win.
A joined rock that is missing is left out of the growth with a status line (and an export warning), and found again if it comes back under its name; a missing frame rock stops the moss, as before.
The moss moves with its frame rock only: a moss over a rock that is a moving body's dressing and one that is not would tear in the game.
In Texture Only, the export paints the moss into each of its rocks' colour maps, and the decal previews at the finest of their texels.
A build takes seconds, not milliseconds (river's rocks: 1-25 s each since 2026-10-05), so **Live** (rebuild on every settings change) is off by default, and **the moss never grows while you paint**: a painted moss is hidden and its paint drawn as green points where the coverage passes `Threshold` (the build's own composite of the stamps, at points 1.2 cm apart over the rock, a stroke adding only its own stamps), and every moss the strokes touched grows when painting ends (Esc, right-click or Enter; the header says "growing N objects" and the cursor waits).
Until 2026-10-05 the moss grew at the end of every stroke, which held Blender for the whole build each time; a guess from the last build's time is no help, because a build grows with its paint (a new moss built in 0.8 s took 8.8 s three strokes on). The ivy, whose builds are quick, still grows while painted (`GROW_WHILE_PAINTING` in stampbrush/brush.py).
**Rebuild** and **Rebuild All** are in the panel.
The panel shows the triangle count, the dabs, the print's size, the build time, the dabs per layer and the mound's mean height over the rock per tone step (the check that the light stands tallest).
**Rebuild** acts on every selected moss and every moss on a selected rock (the button says how many); **Rebuild All** on every moss in the scene.

### Detail: moss for the background

`Detail` (1, down to 0.1) coarsens the moss's grain and nothing that places its colour: at Detail d, `Resolution`, the dab sizes, `Texel Size` and `Dab Edge` are 1/d as big, and `Triangles / m²` and `Min Clump` d² as many (the clump never under 1).
`Reference Depth`, the buffers, `Erosion Noise` and `Mottle Scale` stay as authored: they are measured against the painted area, which Detail does not change.
The panel keeps the values as authored and shows the dab sizes the build gets; `settings.params()` applies Detail, and at 1 passes every value through bit for bit.

It was first `Scale` (2026-10-07), which resized all of those as one pattern; on the same paint that darkened the moss, the light lost (Tris: "reducing the amount of bright colors"): a 3x `Reference Depth` scored every patch a third as deep, and the lighter layers, each kept 1.5 of its dab radii inside the one below, ran out of room.
Measured as the share of the printed area at each tone step, against the spread that changing the seed gives: at 1/3, mean tone over seeds went 0.46-0.51 to 0.43-0.48 on mid-ledge and 0.20-0.27 to 0.13-0.27 on the backdrop pool (Scale had taken them to 0.21 and 0.08), with the light steps' shares inside the seed spread; coarse dabs vary more from seed to seed.
Also keeping the lighter layers' room on the authored dab size (`build`'s inset over the coarsening) held mid-ledge but took the pool to 0.28-0.47, its seeds of light that the authored dabs would have dropped under `Min Clump` standing as single big dabs; tried and removed.
A file saved with `Scale` is carried to Detail 1/scale when it is opened (or built), and wants a Rebuild.

Build time goes with the dab count, so with 1/d²: river's mid-ledge (texture only) grew in 21.7 s at 1 and about 4 s at 1/3 (2026-10-07).
It is for moss whose dabs are a few texels of what draws them, and so each moss's own: the river backdrop's rock maps run from 7.7 mm a texel (mid-ledge: the default dabs, 3.2 to 5 cm, 8 to 13 texels across) to 5.9 cm (left-shelf and left-wall: 1 to 2 texels), and the backdrop's mosses at 1 grew for about 50 minutes of a cold export, left-shelf alone 379k dabs and 37 minutes.
A texture-only moss's box says its rock map's texel.

### Quality: poly count and texture

The **Quality** sub-panel (a mound's only: a texture-only moss is printed at its rock map's texel, see below) holds what the export pays for, and nothing that changes the look's design:

- `Triangles / m²` (1500): the poly count; the mound is decimated to this density, at most what `Resolution` refines to.
- `Texel Size` (1.5 mm): the texture quality; the print's texel in the world.
- `Max Texture` (256 to 4096 px, 2048): the print's largest side. A mound that does not fit at `Texel Size` gets coarser texels (x1.2 until it fits), and the panel says so with the texel it got; the export encodes at most 4096.

The panel reads back the triangles and the density reached over the mound's area, and the print's size and texel.
These are `build.FINISH_PARAMS`, and `build.build` is `finish(grow(...))`: `grow` places and tones the dabs and makes the full-resolution mound, `finish` decimates it and prints it.
The add-on keeps each moss's last growth in memory, keyed by a hash of the rock's world triangles, its matrix, the stamps and every other parameter, so a rebuild after a Quality change only finishes again (river's mid-ledge, 2026-10-05: 26 s grown, about 7 s finished at the defaults); the panel says "growth reused".
The finish from a cached growth is identical to a fresh build, mesh and print.

### Build speed

2026-10-05, measured on river's rocks, every change checked bit-identical (mesh, UVs, print) against the build before it: mid-ledge 25.5 s to 17.2 s, central-rock 37.7 s to 22.2 s.
The wins, in order: the KD-tree of the refined rock is filled in a shuffled order (`stampbrush.geometry.kdtree`; Blender's balance degrades on the position-sorted vertices, 9 s against 0.04 s for 300k points); the packing and spacing tests of every layer skip a vertex already closer to a placed dab than any draw could pass (marked with a margin over float32 rounding, the draws still made, so the random stream is unchanged); the print finds each dab's texels on a thread pool and paints them in dab order; the gutter copies neighbours instead of rolling whole images; the erosion's distance walks start from the paint's border instead of every unpainted vertex.
What is left is Python spread thin, roughly equal parts: the growth loop (KD-tree lookups and dab shape draws), the distance walks, the refinement, the print. Measure with wall-clock timers, not cProfile: its per-call overhead made the growth loop look like layer 0 packing and sent the first fix to the wrong loop.

The print (`paint_texels`) paints **front to back**: dabs are packed so tightly that a texel met 12 dabs on average and 91 % of the dab-texel pairs lay under a later dab that covers the texel whole (mid-ledge: 13.3M pairs over 1.09M texels). Top down, each texel keeps how much of what is below still shows; a texel a dab covers whole is final and the dabs below skip it, as does a texel bucket with none open. The algebra is the bottom-up mix's (the comment in `paint_texels` has it); the order of the float sums is not, so the floats differ by under 1e-16 and the 8-bit print is identical (checked on three rocks). With buckets of one `dab_max` instead of 0.3 (fewer lookups a dab, the same texels), mid-ledge's print went from 4.3 s to 1.7 s.

### A build cannot hang (2026-10-16)

A moss stroke on river's `Terrace.002` once froze Blender for good: the clear pass (step 8, "On the rock") split a 2,900-triangle mound into 3.7 million triangles without clearing it, and the print's packing then looped forever.
The cause was crevices narrower than twice the clearance, where `Cube.002`'s chunks meet: no point in one is that far off both walls, the vertices there stayed in the rock, and every split towards them made another.
Such a vertex now goes where it is furthest off both walls (cramped) and is never split towards, and a build that still runs away fails instead: more than `CLEAR_SPLIT_BUDGET` splits per triangle, or longer than `BUILD_SECONDS` (300 s), stops it with "not grown: ..." in the panel, the last mesh kept.
The whole account, a headless repro and the numbers: [plans/moss-clear-blowup.md](../plans/moss-clear-blowup.md).

### The export keeps what is current

Every build stores `built_key` on its moss: a hash of the growth's inputs (each of its rocks' evaluated world triangles, the stamps, every setting), the Quality settings, `build.py`, `mesh_io.py`, `stampbrush/geometry.py` and the Blender version. `scene_export.py` asks `export_plan`, which keeps a mound whose key matches what its inputs make now, and grows only the rest, side by side in its growth workers (blender-scenes.md, "The growth workers"); until 2026-10-05 it rebuilt every moss, 162 s of the river's 380 s export.
Since 2026-11-13 the key holds the rocks' triangles before their union (`hosts.parts_key`), which the union is a function of, so whether a moss on several rocks is current is known without making the union; a moss built before then is rebuilt once.
A texture-only moss grows nothing at that point: its key is part of its rock's bake-cache key, so a cached map already holds it, and its dabs are grown only when the rock is baked. A moss painted in a file from before `built_key` (or with code changed since) is rebuilt by the export until it is rebuilt in Blender and the file saved.
A file load clears the cache, and the scene exporter, a fresh process, always grows.
That is all a decoration build ever runs: its `.blend` is made fresh by `decoration_prepare.py`, so the mound is always grown, and what spares an unchanged moss is the decoration's request hash (`decorationHash`), which names its folder in the store and is answered at once when the store holds it.

## What is grown

All of it is `build.py`, a pure function of the rock's world triangles (or the union of its rocks', see "One moss, many rocks"), the frame rock's matrix, the stamps and the settings; the one Blender call, the decimate, is passed in by the caller.

1. **Refinement and paint.** The rock's triangles under the stamps, plus a dab's reach beyond them, refined to `Resolution` (1.2 cm) with the ivy's longest-edge bisection, sorted by position so every random draw is reproducible; the stamps composited into a coverage, cut at `Threshold`. The paint decides where moss grows; the dabs draw its outline. Nothing is voxel-remeshed: the study remeshed its whole metre-sized rock at 6 mm, which a 5 m cavern rock cannot afford.
2. **Dabs.** A dab is a rounded irregular blob, the polar curve `r(t) = r (1 + a1 cos(t - p1) + a2 cos(2t - p2) + a3 cos(3t - p3))` (owner: "shouldn't be circles at all - rounded blobby irregular"), and it is always **concave**: the owner asked to "remove all the convex shapes" because the blobs "look too round". A draw whose solidity (area over convex hull area) is above 0.97 is drawn again; measured over 2000 draws, the median solidity is 0.985 and 18 % are at or under 0.97, so a dab costs about five draws (a first cut at 0.93 accepted nothing and hung the build).
3. **Layer 0.** The painted area packed with dark dabs (`Dab Min` to `Dab Max`, 3.2-5 cm, packed at 0.3 of the radius sum so there are no pinholes).
4. **The erosion field.** The painted area eroded inward pass after pass by an uneven step (a slow noise decides where a pass bites, a fast one at `Erosion Noise` roughs the outline); a vertex scores, continuously, how many passes it survives. The step is the same for every rock (`Reference Depth` / `Steps`), so a small patch scores low and stays mid-green, as the reference's small patches do.
5. **Lighter layers.** `Layers` (5) layers of smaller dabs (x `Shrink` a layer) grown clump by clump inside the layer below, seeded at the field's summits; each stays `Buffer` inside the extent of the layer below (`First Buffer` for the first). The first two fill to that buffer, so the dark base is only a rim; the rest are islands holding a shrinking share of the parent's dabs. Clumps under `Min Clump` dabs go.
6. **Tone.** Per dab, `Field Mix` of the erosion field at the dab and the rest from its layer, through `Curve`, plus a slow positional `Mottle`, quantised to `Levels` (8) steps from `Dark` to `Light`, spaced in sRGB. There is no per-dab randomness, so neighbours land on the same step and merge into one blotch (the owner: "individual blobs still too obvious - combine more readily"). The default colours are the study's last albedos under its v6 light; the game's light will want its own.
7. **Height.** Lighter is taller (the owner, 2026-10-02).
   The mound is a sheet `Floor` (8 mm) thick right to its outline, and on it a pile: the tone painted onto the vertices times `Lift` (9 cm more for the lightest), times how much the surface faces up (a wall keeps `Wall Share`, 0.3: a full pile on a wall rises toward the ridge above it, and that slope faces the ground, a dark strip under an overhead key), smoothed over `Height Blur` and faded in from the edge over `Rim`.
   The tone's height is blurred over the rock refined evenly to `Resolution` and carried onto the edge's finer triangles by interpolation; blurred over those, its steps stood as centimetre cliffs a few millimetres wide.
   Every depth (the buffers, the erosion step, the rim) is scaled by `STUDY_METRIC` (1.35): the study measured depth in hops over its 6 mm voxel remesh, a Manhattan-like metric at 1.42x the straight-line distance (median over 5-25 cm, measured), where paths over the refined mesh run 1.06x; without it the first lighter layer grew a third of the study's dabs.
8. **The mound.** The refined rock cut along the outline of the dark base, offset from the rock's own surface - the study first stood it on the voxel shell, which sits up to a centimetre off the facets and left a ledge with a shadow - and decimated.
   **The edge** (since 2026-10-09; the owner, with a reference of a moss cushion on a stone: the edge had "harsh/jagged lines", and "don't embed the moss into the rock anymore") has two forms, `Edge` in the panel: **Printed** (the default since 2026-10-10, below) and **Mesh** (2026-10-09, the triangles).
   The outline is the same in both: the union of the dark base's dabs' outlines, not the rock's triangles, and a gap between the dabs with no unpainted rock in it is a pinhole of the packing and is filled (the paint decides where moss grows).
   What differs is what draws it.
   **The mesh edge** (`Edge: Mesh`):
   - The rock is refined around the outline in passes that halve the edges within a couple of them of it, down to `Edge Detail` (6 mm), and cut along it (marching triangles, the cut kept a quarter of an edge off every vertex: a crossing at a vertex left slivers a hundredth of a millimetre across, which the offset turned over). The lobes are the dabs' curves.
   - The sheet is `Floor` thick to the outline: its top rounds over `Edge Round` (1.2 cm) down to a lip `Overhang` (4 mm, at most half of `Floor`) over the rock, standing straight up there (a quarter ellipse), and from the lip a skirt rolls back under it in a quarter circle to the rock, `Overhang` inside the outline. The edge is a cushion whose foot is hidden under its own lip and stands **on** the rock, never in it. Until then the mound rose out of the rock `Sink` (6 mm) under it so it was never flush with the rock across an area (a flush mound decimated into slivers with noise normals, the owner's "dark patch at the edge" of 2026-10-02); its outline was then wherever the low-poly mesh met the faceted rock - long straight runs and facets poking through. `Sink` and `Mound Reach` are gone.
   - The lip throws its own contact shadow: the mound is in the bake's rays, and the painted slate's occlusion is not local only, so the rock darkens under it.
     A printed mound's apron does not: the slate's Ambient Occlusion node treats every surface as opaque, alpha 0 included (a plane of alpha 0 over a baked one darkened it to 0.049 of open, exactly as an opaque one did, 2026-10-10).
     Until then the rock baked black under the whole apron, a band round the moss as jagged as the apron's triangles (the owner's "jagged black lines around the moss"; half of Terrace.003's 8.8 m² of mound mesh is apron).
     The bake now sees each printed mound cut at its outline (`build.cut_at_print`, swapped in by `moss.cut_for_bake` around the bake and back by `moss.uncut`).
     A triangle across the outline is cut into pieces `CUT_STEP` (2) texels across, and those whose centre is inside are kept; 0.6 s for the river's three.
   - `Strays` (4 a metre of outline): detached clumps of one to three small dark dabs (0.35-0.7 `Dab Min`) on the rock beyond the outline, most of them close to it, none further than `Stray Reach` (8 cm) nor nearer than a quarter `Dab Min`, so each is a cushion of its own (`Min Patch` spares them). They join the dark base, so a texture-only moss paints them too, and are drawn from their own random stream: the growth inside is the same without them.
   - The sheet stands off the rock, and the pile off the sheet, along normals smoothed **in space** (`_spatial_normals`: the faces' normals splatted into a sparse grid, blurred, read back trilinear), over 3 cm for the sheet and 8 cm for the pile. They were smoothed over the mesh's edges by a pass count from `Resolution`, which at Terrace.003's 5 cm was zero passes: the raw normal, which swings across a decimated rock's thin triangles, and a flat 8 mm offset along it turned 806 cm² of that moss over; the pile, standing along normals smoothed over less than its height, folded in a crevice.
   - The decimate takes the rest to `Triangles / m²` and gives the edge a budget of its own: its rings in segments of two `Edge Detail` along the outline. That is the edge's price: Terrace.003 (23 m of outline, 41 m with its strays) went from 1,750 triangles to 38k at its 400 / m², and its build from 6.6 s to 26 s; a small patch is mostly edge (Cube.004: 144 to 12.7k). `Edge Detail` is the knob.
   Turned-over area after the decimate, Terrace.003, faces more than the lip's height over the rock facing more than 107 degrees from it: 57 cm² before the edge, 646 cm² with it as first built, 226 cm² with the normals smoothed in space and the drape's clusters carried smoothly (below); what is left is mostly a few large interior faces where the pile's crest turns over (a thin dark wedge on a ridge), also there before.
   **The printed edge** (`Edge: Printed`, since 2026-10-10; the owner, of the mesh edge: "this approach requires too many polygons to represent since the blobby edges require many vertices", and chose this of the alternatives offered):
   the outline is in the print, not in the triangles.
   - The mesh runs `Apron` (3 cm, never less than two refined edges and a centimetre) PAST the outline, at the rock's own resolution: whole triangles with a vertex that near it (the dabs' field faced by the sheet's normals, as the print faces them), no refinement, no cut along the outline, no rings.
     The sheet is `Floor` thick across the apron too, so the lip is a cliff of `Floor` wherever the print draws it (the apron lowered onto the rock would slope the lip from `Floor` to nothing across its last triangle).
     Cut along the interpolated field as the mesh edge is, the cut ran inside the outline on Cube.004 at 5 cm: the field is clamped a couple of edges out, so between a vertex just inside and a clamped one the interpolation crosses minus the apron a fraction of an edge in; whole triangles keep every vertex of the open edge at least `Apron` out, and the decimate then pulls it in by up to an edge.
     The rock is refined that much further out as well (the apron and `Stray Reach` on top of a dab's reach): refined no further, the mesh ended at the refined rock's own edge inside a stray's outline (Terrace.003: 25 open-edge vertices up to 6 cm inside).
     The decimate takes the inside to `Triangles / m²` and the apron to a quarter of that (`APRON_DENSITY`), with the open edge's vertices priced out of the collapse (a vertex group at weight 0: collapsing the apron freely chained the collapses and brought the open edge 6 cm inside the outline) and what still moved snapped back onto the ring the cut made (`_snap_to_ring`); the panel says how far past the outline the open edge ends at its closest (`result.apron`, facing by the sheet's normal as the print does: an open edge down a wall under a dab's edge is not under it).
   - The print's alpha is a signed distance to the outline, `SDF_RANGE` (2 cm) each side, 0.5 on it, and the material cuts at 0.5: in Blender a Math node, which the glTF exporter carries as alphaMode MASK; in the game three's alpha test with `alphaToCoverage`, a smoothstep over the alpha's screen-space slope landing as samples of the multisampled frame, so the cut is anti-aliased, and a distance field filters and mips as a distance field, so the lobes are as fine as the texels at any distance and never jagged.
   - The original 2026-10-10 distance calculation below is superseded for prints
     by the surface-contour reconstruction described above (2026-12-01).
     The distance (`outline_texels`) is not the dabs' own field (`_union_field` is each dab's distance to its own outline, which dips to nothing at every edge between overlapping dabs and in every pinhole).
     Each base dab's outline is sampled 1 mm apart; a sample inside another dab facing its way is dropped, and so is one facing a pinhole.
     A texel is inside where the field is, where the mesh filled a pinhole (`pin`, the mesh's mark carried through the decimate as a float attribute and read per texel: on a coarse rock the dabs, one try per vertex, leave gaps wider than any local test reaches), or where it is surrounded by dabs within 0.4 `Dab Min` with no gap of 175 degrees among the directions to their centres (a true outline has every dab behind it, in a half plane).
     Its distance is to the nearest kept sample, in 3D, from its FOOT on the sheet, or `SDF_RANGE` if none is within it.
   - The foot: a texel's position less the pile along the sheet's normal, both carried through the decimate like the pinhole mark.
     Measured on the mound's top and in each dab's plane, the outline on a rock's chamfer cast a valley of distance across the moss on the top above it, a grey wedge along the crease that the cut opened as a dotted line (Cube.004, seen in three.js at mip 0); and the decimated mound's own normals swing past the facing test across a long triangle over a crease, which left the texels along it to no dab.
     On the sheet, where the dabs are, the 3D distance is the surface distance as near as the dabs are.
     The decimated mound's long triangles (up to 40 cm on Terrace.003) chord under the sheet by centimetres, so a dab's outline reaches texels over a generous slab (`SDF_SLAB`, 8 cm each way; a foot outside the 3 cm slab had no outline at all, a binary alpha and a stair-stepped cut), and a dab facing the texel's sheet within 25 degrees (`COPLANAR`) measures the distance in its own plane, where a chord's sag is not distance, while one across a crease measures it in 3D, where the height is.
   - The lip is shading: the alpha read back as the distance, a quarter-round roll `LIP_ROUND` (12 mm) wide inside the outline, h(d) = R sqrt(1 - (1 - d / R)^2), as a bump.
     In Blender it is a Bump node off the same alpha (`mesh_io._printed_edge_nodes`, Distance 1 so a metre of height is a metre); in the game `render3d/mossMound.ts` does the same in three's program (Mikkelsen's bump for unparametrized surfaces, the listing three's own bump chunk is from, with the position derivatives left unnormalized so the height's scale is physical).
     Where the surface is edge-on to a pixel on a flat stretch of the roll both terms are 0, and `normalize(0)` is NaN: until 2026-10-09 the mound wrote NaN texels into the ball's reflection probe, whose mips spread them over the ball's lower half as black.
     The shader keeps the surface normal there; a sweep of the probe over the whole BALL play plane (2409 points, the cube read back face by face) finds no NaN.
     `Edge Round` and `Overhang` do not apply to a printed edge: the roll is the two constants, `build.SDF_RANGE` and `build.LIP_ROUND`, mirrored in `mossMound.ts`, and `Edge Detail` has nothing to refine.
     The glTF exporter (Blender 5.2) carries a Bump fed from an image as a normalTexture OF THAT IMAGE, the print's colour read as normals, which drew the moss black in three; `moss.prepare_gltf`, called by `scene_export.py` before the bake, unlinks the Bump first (the export never saves).
     Before the bake, not after it: the bake takes a Bump for a procedural normal, so until 2026-10-09 it baked each mound a normal map that the unlink, run after it, cut off again, and the export failed its baked-map count ("ships 30 normal maps", 28 encoded).
   - The atlas: a printed edge's charts get an 8-texel gutter (`CHART_PAD_PRINTED`, 2 for the rest) and then grow 32 texels into the empty atlas round them (`_dilate`, on the painted values, as the baked rock maps fill their background).
     A chart's apron (alpha 0) packed beside another chart's inside (1) averaged to a hole at the seam in any mip that reached across the 2-texel gutter: a dotted line along a seam at a grazing angle (three.js, mip 1-2), gone with the gutter.
   - Grass grows only inside the outline by the roll's width: the mesh runs on past it, cut away.
   - On the rock (the owner, after `Floor` 2 mm: the rock through the moss, and the moss 10 cm over the rock, 2026-10-10; then the moss clipping under the rock while the bake shaded the rock over it, the same day).
     The drape holds the apron down with the open edge (held at the open edge alone, 11 cm or more out, the sheet still bridged a hollow where the print cut it: the moss hanging 10 cm over the rock); the drape's relaxation takes the rock itself as an obstacle besides each cluster's rest plane, every tenth pass (a query a cluster a pass is most of a pass), a cluster that would be in the rock going back to where the sheet was laid (set onto the nearest face instead, a cluster astride a convex edge left the crease) and counting as settled whatever the pull does to it between clamps (Cube.004 ran all 20,000 passes otherwise).
     After the decimate, `_clear_of_rock` makes it a guarantee: no point of the mound is in the rock, triangle interiors included.
     Every vertex is set half of `Floor` off the rock (`_RockDistance`: the nearest point, signed by the angle-weighted pseudonormal of the feature it is on, per outward closed shell, the least of them).
     With its vertices out, a triangle is out of the rock exactly when it meets none of the rock's triangles, which `BVHTree.overlap` answers exactly.
     A triangle that still meets it has its corners raised, each round higher, at most `CLEAR_RAISE` (4 mm) over that: a chord across a shallow crease comes off it for a millimetre or two at no cost.
     Once its corners are as high as they may go, its longest edge is split at the midpoint, every triangle on that edge with it (no T-junction), and the new vertex set clear; the splits gather along the creases too sharp for a raise.
     Whatever is left after `CLEAR_ROUNDS` (or at edges under 2 mm) is measured and reported: the panel's "cm² of moss in the rock" and an export warning.
     What it replaced, `_lift_chords` (two rounds of fan splits round a new vertex over the offending rock point, only past 3 mm, against the face normal and the rock's raw triangles), left 5,967 cm² of Cube.004's mound in the rock, 56 mm deep, more than the decimate gave it; samples 1 cm apart, tried next, missed 30 cm² a 7.5 mm census found on Terrace.003.
     Measured 2026-10-10 on the river's three printed mounds, by a census on points 7.5 mm apart against the same distance (its "inside" confirmed by ray parity): Cube.004 0 cm² in the rock in 681 triangles (5,967 cm² in 2,552 before), Terrace.003 0 in 3,679 (3,630 before), Terrace.002 0 in 6,553; the pass takes 0.3 s at most.
     A point the pseudonormal reads inside by more than 0.1 mm is confirmed by ray parity (three rays, the majority): by a non-manifold edge or a sliver the pseudonormal read open air as rock by up to 7 mm (Terrace.002, .003).
     The export bends a painted slate rock's long straight creases into bows after its maps are baked (formations/curve.py), by up to 6 % of the crease's length; grown and cleared on the straight rock, the moss stood behind a bow's bulge, hidden, while the contact shadow baked beside it showed on the rock face (the owner's jagged patch on Terrace.003, 2026-10-10, found by raycasting the frame in the game: the rock 13 mm in front of moss the print draws).
     So the export bends every ivy and moss with its rocks (`scene_export.bend_growths`, after the bake, each vertex by its hosts' bow field, the rock's surface under it moving the same), which keeps the vertices' clearance (Terrace.003: 541 vertices in the bent rock unbent, 86 bent, the median clearance changed by 0.02 mm) but not the faces': a bow curves across the faces between them, and 5,262 cm² still chorded through.
     A mound is then cleared again on the bent rock (`mesh_io.clear_of`: `_clear_of_rock` on the finished mesh, split at its UV seams with the two sides of a seam held one point, new vertices taking the interpolated UV, the print untouched): Terrace.003 543 triangles meeting it to none, 4,644 to 5,450 faces, 0.5 s; Cube.004 61 to none, 846 to 994; the open edges the same before and after, so no seam opened.
     Measured on the rock as the export prepares it (its creases rebuilt, then bent), Terrace.003 only, in 36 s of headless Blender with no bake (scratch `bend_check.py`, `clear_of_check.py`).
     Three wrong readings of "in the rock" were measured on the way, each against ray parity: the face normal at a sharp convex edge (58 of 286 points), Cube.004's buried shells (61 % of the points the old clamp had cleared were still inside), and the inward-facing slivers Terrace.002 and Cube.001's union leaves, which read the open air round them as rock.
     A fourth was the parity itself: `_Shell.inside` stepped a micrometre past each face a ray crossed, an ulp of the float32 BVH 10 m out, so the ray hit the same face again, up to a thousand times, and an even count read a point 20 mm inside the bent Terrace.003 as out; the clear pass then lifted its neighbours in after it and gave up with 411 triangles in the rock. It steps 10 µm (`PARITY_STEP`).
   - **The fold at a crease** (the owner's dark wedge on Terrace.003, 2026-10-10: a few faces of the mound turned over to face the rock, near black, meeting the rest along a hard straight edge; plan and measurements in `plans/moss-crease-fold.md`).
     Its root was the rock: a generated rock comes with twin vertices, nearly every one of Terrace.003's within 0.4 mm of another (4,377 vertices, 2,175 welded at 0.25 mm), joined by slivers whose normals are noise.
     Along the crease the two of a pair took normals 138 degrees apart (`_spatial_normals` keeps a vertex's own normal where the smoothed field turns against it, meant for a fin), the 1 mm lay opened each sliver into a strip 2.7 cm long facing into the rock (3.5 cm² at the spot, against the rock's own 0.1), the drape tripled it, and the clear pass left 8 faces, 7.7 cm².
     The moss now grows on the rock welded at a quarter of `Floor` (`_weld`, each vertex onto the first of its cluster, so none moves further than that); what it must clear is still the rock as it is.
     Each offset off the rock (the lay, and the pile on the sheet) is held back where it would fold the sheet (`_untangle`): checked at eight points along the move, a triangle that turns over from one to the next is folding, and its corners give up half their move, round after round, an inversion-free line search.
     A triangle that only turns is no fold: measured against the rock's own triangles instead, the sheet bridging a hollow counted as folded and was pulled back into it as cliffs.
     The drape is not held: its vertices move up to 75 mm along curves, and checked along the straight line from start to end it was held back where it had folded nothing, which made folds (5 faces, 15 cm², where it had none).
     The collapse decimate refuses a collapse that turns a triangle over, but not a run of them that turn one a little each, and where it folds moves with any change to its input (the weld alone, or the hold alone, each folded more than the shipping build there).
     `_flip_folds` flips an edge whose two triangles meet past 90 degrees when that brings them closer and both then face as the full-resolution mound under them does; no vertex moves, so the carried pinhole mark, sheet normal and pile stay theirs. Terrace.003: 10 triangles turned against most of their neighbours (91 cm²) to 4, 14 edges flipped.
     Measured with the build's own decimate and clear pass, then bent and cleared again as the export does (scratch `accept.py`, grass left out; faces whose normal faces into the rock at their middle, of them those the print draws):

     | Moss | Shipping (217e104), straight | Fixed, straight | Shipping, bent | Fixed, bent |
     |---|---|---|---|---|
     | Terrace.003 | 66 faces, 208 cm² (drawn 11, 170 cm²); 3,679 triangles | 13, 24 cm² (drawn 1, 10 cm²); 3,386 | 98, 218 cm² (10, 122); 4,491 | 26, 50 cm² (1, 0); 4,222 |
     | Terrace.003 at the cursor | 8, 7.7 cm² | 0 | 8, 9.4 cm² | 0 |
     | Terrace.002 | 53, 163 cm² (48, 163); 6,553 | 89, 25 cm² (82, 21); 6,484 | 74, 180 cm² (48, 167); 6,555 | 117, 41 cm² (84, 22); 6,484 |
     | Cube.004 | 3, 2 cm²; 681 | the same | 7, 46 cm² (1, 36); 829 | the same |

     No triangle meets the rock in any of them, straight or bent; Terrace.003 builds in the same 17 s.
     Tried for the clear pass and reverted: a guard refusing a lift that turns a face past 90 degrees from how it came (no change: 36 faces 87 cm² against 24, 88 without it), and lifting along the mound's own normal with it (337 triangles left in the rock after 64 rounds).
   - Two more print fixes from the owner's screenshots (2026-10-10): an outline sample is kept only with a texel OUTSIDE the moss within `OUTLINE_LOOK` (8 mm, at least two texels) of it, because across a crease the two faces' dabs do not overlap in each other's planes, a crease dab's far arc read as an outline, and the lip's roll ran as a dark streak along every crease inside the moss (6,189 of 58,232 samples dropped on Terrace.003); and a triangle thinner than a texel, which holds no texel centre, gets the texel under its centre, else its atlas box was filled from whatever chart lay beside it and drew a streak.
     A planar dissolve in place of the collapse was tried for this and dropped: at 5 degrees it kept the pile's curvature (16.6k triangles on Terrace.003 against the collapse's 3.6k) and at 20 degrees it chorded 30 mm under the facet edges.
   - What it costs and what it loses.
     Terrace.003 (5 cm `Resolution`, 400 / m²): 38,159 triangles and 24.7 s with the mesh edge, 2,950 and 23 s printed, the print 2048 px at its 5 mm texels; Cube.004: 12,678 and 6.6 s to 1,081 and 3.0 s (its open edge kept is most of that: the moss itself is 144 triangles at its 200 / m²).
     The mesh is the mound's area plus the apron at a quarter density and its open edge as the cut left it; the remaining time is the growth and the print.
     Open: Terrace.003's open edge still reads 6 mm inside the outline at one place (the panel says so), after facing the cut by the sheet's normals and snapping the edge back; a sliver of moss that wide ends at the mesh there instead of at the print.
     Lost: the lip's silhouette at a grazing angle (the cushion's thickness is a cliff of `Floor` seen only through the cut; from above the edge reads through the roll's shading, which is what the reference shows), and the roll's width is fixed.
     The bump's derivative is piecewise constant across a bilinear texel, so a few centimetres from the lens the roll shows texel-sized steps; at the game's 200 px / m a 5 mm texel is a pixel.
     The optimiser encoded every print at 1024 px at most (`scripts/encode-textures.mjs`, the rule for everything unnamed), which would have shipped Terrace.003's 2048 print (its 5 mm texels, with the wider gutter) at 10 mm; since 2026-10-10 a `.moss` image has a rule of its own, lossy WebP at 2048 (its alpha stays exact: sharp's `alphaQuality` is 100).
   **Drape** (since 2026-10-09, the owner: "instead of the moss dropping off sharply and creating a right angle, it should slope off the edge"): the mound is a sheet draped over the rock with the pile standing on it, not an offset of every corner. The sheet (the rim and `Floor`) is a membrane under tension pressed onto the rock so that it bends no tighter than `Drape` (1 m): where the rock is flat, convex or curves more gently it lies on the rock, and across a step or a hollow tighter than that it spans it in a curve of that radius, so from a ledge's edge the moss slopes down to the moss below. The pile (the tone's height) stands on the sheet along the sheet's normal, faces up as the sheet does (a slope piles like a slope, not like the wall under it), and the dabs ride the sheet off the rock so the print finds them. `Drape` 0 is the old offset, unchanged. It bridges only what is painted: the sheet's open edge stays on the rock, so a slope needs the moss below the step painted too.
   It is solved as positions, not heights: a height along each vertex's normal folds the sheet in a concave corner, where the wall's and the floor's normals cross. It is the settled sheet, not a count of smoothing passes, so neither `Resolution` nor the patch changes its shape: solved on clusters about 2.5 cm across (a cell's vertices connected inside it, so a thin fin's two faces stay apart) until fewer than 1 % still move (a few at the rim flick on and off the rock for good), carried back to the vertices as a field continuous in space (each cluster's move weighted by its vertices, through the same sparse grid as the normals; carried back rigidly, a cluster's step against its neighbour's folded the sheet where the edge refines it finer than a cluster: 65 cm² turned over on Terrace.003), then a short pass over the vertices themselves, which smooths the corner each cluster carried along (left, the pile folded across it: 566 flipped triangles on the test step, against 16 at the rim). The pressure is per edge - an edge's rise off the tangent plane over half its length squared, averaged to the mean curvature of a cylinder of the radius - because the sheet bunches its vertices across a corner; a pressure from the mean edge length came out a third of the asked radius. A narrow patch bends tighter than `Drape`, as a membrane held down at its sides does (0.6 m wide at 1 m: 0.42 m).
   Measured on a 25 cm step (scratch harness, 2026-10-09) and on river's Terrace.003, whose stepped runs lost their creases; builds took about a second longer. Not yet seen by the owner, in the game light or played.
9. **The print.** The mound's own texture: the triangles grouped into charts of neighbours facing within 40 degrees of the chart's first face, each projected flat and turned to its principal axes, shelf-packed into a power-of-two square at `Texel` (1.5 mm; coarser if the mound does not fit `Max Texture`), every chart grown 2 texels from its own edge; each texel's position and normal are interpolated, and every dab is evaluated per texel - its outline in its tangent plane, a `Dab Edge` (2 mm) anti-aliased edge, its flat tone over what is below. The edges are crisp (the owner: "edges should not be blurred - that ruins the painted effect - just not jagged"). With a mesh edge the rounded lip's sides and the skirt face away from the dabs' planes and take `Dark`; with a printed edge the alpha carries the outline's distance (step 8) and the apron's texels take `Dark` under alpha 0.
10. **Grass** (since 2026-10-09, from the same reference): `Grass` (6) tufts a square metre of the moss's up-facing top, more where it is lighter, each about `Blades` (10) blades up to `Grass Height` (4.5 cm), leaning out and curling over. A blade is a tapered strip of three quads and a tip, rooted 3 mm into the moss, in the mound's own mesh and material (two-sided); its colour is a swatch packed into the print beside the charts, a column per tip colour from `Light` to `Grass Tip`, root to tip up it. Grass is placed after the decimate from its own random stream and only `finish` reads its settings, so changing it does not grow the moss again.

## Material, export and the game

Each moss has its **own material and image**, `<rock>.moss` and `<rock>.moss.print`: a Principled BSDF with the print as the base colour, roughness 1, no specular (the study's moss was a pure matte diffuse), nodes the glTF exporter carries.
The image is 8-bit sRGB, packed, and tagged `generated_by`, which `scene_export.py` takes as an original that owes no credit (the per-rock names could not be listed in `image_credits.json` in advance).
A mound with a mesh edge is an ordinary opaque mesh: it casts and receives like the rock.
A mound with a printed edge (the default since 2026-10-10) has alpha: the print's alpha is the outline's distance, cut at 0.5 by a Math node the exporter carries as alphaMode MASK (as the foliage's atlas is cut), drawn DITHERED in Blender so Cycles' bake rays pass the apron, and its lip is a Bump node off the same alpha, which `moss.prepare_gltf` unlinks before the bake and the glTF export (the exporter would carry it as a normal map of the print itself; see step 8).
In the game `render3d/exportFiles.ts` takes a `.moss` mesh whose own `<rock>.moss` material is alpha-cut for a printed mound (`isPrintedMoss`) and dresses it with `wearMossMound` (`render3d/mossMound.ts`): `alphaToCoverage` for the anti-aliased cut, the lip's roll in the fragment program, and its back shaded with its front's normal: the mound is one sheet drawn from both sides, and where it stands proud of a crest the camera sees its back, which three's default lights as a face hung under the rock (black slivers against the pool, 2026-10-10); a solid mound would show its top there, so the back keeps the front's normal, as the ivy's carpet does.
Its shadow is cut by the same alpha (three's depth material takes the map and the alpha test; `Scene3D.prewarm` has a stand-in for it).
Until 2026-10-10 the loader (then `sceneDressing.ts`) took an alpha-cut `.moss` mesh for an ivy from a scene exported before the ivy add-on was renamed; every published scene has been exported since (river's `.moss` nodes wear their print materials, grotto and rails have none), so that rule is gone.

## Texture only

In the level editor a texture-only moss is a texture layer of its rock, painted into the rock's paint UV and laid over its colour by the game ([formations](formations.md#texture-layers)); what follows is the add-on in a Blender scene.

**Kind** at the top of a moss's box is **Mound** (everything above) or **Texture Only** (since 2026-10-05, the owner: "a moss painting option that exclusively paints texture onto the rock ... no actual moss geometry - it's just a texture that gets baked onto the rock on export").
A texture-only moss grows the same dabs, layers and tones from the same paint and settings (steps 1-6); there is no mound, so the Height panel is hidden.

- **In Blender** the dabs show on a decal: the refined rock under them, and one ring of triangles more (a dab's outline can cross a triangle with no vertex inside), lifted `DECAL_LIFT` (3 mm) along the smoothed normal, not decimated (a collapse would cut across the rock's creases), printed like a mound with the dabs' coverage as alpha and drawn BLENDED, casting no shadow. The decal is printed at the texel of the rock's baked colour map, uncapped, so it shows the moss as the export paints it (`ops._Inputs`, from `formations/render.py`'s `colour_texel`, the map size the export bakes); the Quality panel, which set this print until 2026-10-07 and so previewed far sharper than what shipped (1.5 mm against the backdrop's 7.7 mm to 5.9 cm), is hidden.
- **On export** the decal is hidden from render (`grow_painted`): never shipped, and out of the bake's rays, where 3 mm off the rock it would darken the slate's occlusion and bevel. The rock is a bake target whatever its material. Right after Cycles bakes its colour map, while the map's alpha still marks the baked texels, `scene_export.paint_moss` rasterises the export's own unwrap (`SceneBake`) and `build.paint_map` paints every dab over every baked texel within reach, a texel counting for a triangle within 0.75 texel of it so the bake's edge texels are painted too, with `build.paint_texels`, the mound print's own per-texel code; the colour is mixed over the rock's in linear by coverage. The background fill then pads the moss into the seams like any baked texel, and every Base Color of the rock's export materials reads the map.
- It works on the export's copy after its mesh work (the crease rebuild, the unwrap), so the `.blend`'s rock is never touched. The moss's key (`moss.texture_paints`: its growth's inputs, the dab edge and `build.py`) is part of the rock's bake-cache key, so a cached map holds its moss.
- The map's density is the rock's (`TEXELS_PER_METRE` in `formations/render.py`, 512 a metre, about 2 mm, up to the rock's map cap), not the moss's; on a big backdrop rock capped at a smaller map the dabs' 2 mm edge is under a texel and softens.

## What was tried in the study and dropped

The study's record of rejected looks is in `moss_study.py`'s history and the memory of the sessions: shells, sss, toon, Kuwahara, card dabs, a voxel-quantised carpet, alpha-card edges (the owner: "remove the png cards from the edges"), and the dab fringe printed on the rock's own texture around the mound (tried 2026-10-02; the owner preferred the mound's own edge: "I like how it is without it").

## Verified, and not

The records below are dated and kept as written.
Where one lists "an export by `just scene`" as not yet done, that step no longer exists (retired 2026-11-26); its place is a growth in the editor's Decorations workspace, which runs the same exporter.

2026-10-02: headless only, on the study's rock-b with stamps laid by script over the study's own painted area (up-facing, metre lobes, tongues over the lip), rendered under the study's v6 light (`cave-sheet-study/out/moss/addon*_*.png`). With 14 cm stamps the column grew 1111 / 685 / 631 / 347 / 86 / 13 dabs a layer (the study: 866 / 449 / 341 / 187 / 56 / 8) and the mound's mean height over the rock rose with every tone step, -5 mm to 96 mm. With 9 cm stamps the paint had pinholes between stamps and the moss had holes: paint broadly. A build takes 2-9 s a rock (the boulder: 2,263 triangles, 3,180 dabs, a 2048 print of 664k texels, 8.9 s); a per-triangle chart atlas held each surface point five times over and took 28 s. The scene exporter grew and wrote four moss rocks with their prints and no moss warnings, and exported `river.blend` with its ivy migrated and unchanged.
The print of a 1.5 m² mound at 1.5 mm needs 0.66M texels, so a 2048 square (the charts' boxes fill 47 % of their area; 1024 would need 65 %); `Texel` is the knob, and a better packer is open.
2026-10-09 (the edge, strays, grass): headless on river's Terrace.003 (`Resolution` 5 cm, 400 / m²), Cube.004, Terrace.006, the texture-only mid-ledge and the river's five ivies (which share `refine`), rendered in EEVEE under the guide's lights from 0.6 m along the game camera's view; turned-over area measured as above. Not yet seen by the owner, in the game, or through an export (the lip's contact shadow in the baked map is expected from the bake's occlusion, not yet looked at).
Not yet: the brush driven in a real Blender session (its modal code is the ivy's, moved verbatim into `stampbrush`), a river or grotto rock, an export by `just scene`, the game's light, or a play.
2026-10-10 (the printed edge): headless on river's Cube.004 and Terrace.003 rebuilt with each edge in turn (a scratch script over the saved file, never saved back), EEVEE renders of the whole mound and of the edge from 0.5 m and 0.2 m, the print's alpha dumped and its histogram checked (the inside share matches the area inside the outline over the area with the apron), a scratch three.js harness loading the rock and mound exported as `scene_export.py` exports them and wearing `mossMound.ts` (lit, without the roll, with shadows off, the mesh alone flat green, the alpha alone with the cut tinted), the full river export run into a scratch directory through `scene_export.py` and `optimize-asset.ts` (194 s, the three mounds rebuilt printed, 28 warnings all from before) and shot in the game with `cli shot --view` on Terrace.003's moss.
Found and fixed on the way: holes under the tallest moss (the dab's slab test against the pile's height), the cut inside the outline (the interpolated cut at 5 cm), black moss in three (the exporter's normalTexture from the Bump), a dotted seam line (mips across the 2-texel gutter), and a dotted line along a crease (the distance taken in the dab's plane from the mound's top).
Not seen by the owner, not played; the roll's look in the game's own light is the shot's.
