The approved appearance is now integrated in-game (moss request version 7).
The normal shader is shared from `src/render3d/mossSurface.ts`; perimeter dabs
are shared from `moss.build._tucked_edge_dabs`. Historical comparison assets
remain unchanged. See `docs/blender-moss.md` for large-host measurements and
which settings/experiments reached production.

## Interior fold comparison

Open `/real?edge=1&folds=1`: **Pinch** and **Split** jump to the two reported
geometry defects, with the retained before mesh on the left and the repaired
mesh on the right. **Edge detail** checks the previously accepted outline.
Normal strength stays at 1 and tile size at 30 cm on both sides.

Export the current production repair without saving the source scene:

```sh
blender -b assets-src/scenes/river.blend --python-exit-code 1 --python tools/moss-prototype/fold_study.py
MOSS_PORT=0 bun tools/moss-prototype/serve.ts --real-shot --folds
```

The export updates `out/real/fold-after.glb` and its report, preserving
`fold-before.glb`. Screenshots are `out/fold-pinch.png`, `fold-split.png`, and
`fold-edge.png`. The repair moves only folded patches and their immediate
surroundings; it does not add skin triangles or shader work. See
`tools/blender/moss_fold_check.py` for geometry regression checks.

# Moss material prototype

The production-generator comparison is now at `/real`: original and updated
`Terrace.003.moss`, with synchronized cameras and neutral lighting. Generate its
assets with the optional export command in [blender-moss](../../docs/blender-moss.md).
`bun tools/moss-prototype/serve.ts --real-shot` captures it. The main `/` page
retains the earlier shader experiment below; it is not the adopted generator.

For the paint-island edge comparison, add `--grass 18 --blend-edge 0.02` to
the real export command, then open `/real?blend=1&view=close`. Both panels use
the fuller moss and denser tufts. The right uses the existing Dab Edge setting
at 2 cm instead of 2 mm, compositing each dab over the actual paint beneath it.
`Blend: on/off` toggles its texture. Geometry, alpha silhouette and grass are
checked identical. This is a preview; the production Dab Edge default remains
2 mm. Capture with `MOSS_PORT=0 bun tools/moss-prototype/serve.ts --real-shot --blend`.

Surface-detail study: `/real?detail=1&view=surface` compares the blended export
with itself, adding only normal detail on the right. `surfaceDetail.ts` builds
one deterministic, periodic 512² normal tile from shallow, overlapping leaf
heights. A 32 cm tile contains 100 clusters of seven leaves, approximately
1–2.6 cm long with 0.4–1 mm relief. Three world-plane texture samples blend
surface gradients into the existing rolled-lip normal. Mipmaps and a
screen-footprint fade reduce distant detail. Grass swatch triangles are masked
out. No albedo changes, mesh additions, draw calls or Blender regeneration.
The Surface button, Detail toggle and Strength slider are for visual review.
Capture with `MOSS_PORT=0 bun tools/moss-prototype/serve.ts --real-shot --detail`.

This remains a material experiment, not production integration or a measured
GPU speedup. It adds three texture samples per moss fragment, and cannot change
the silhouette. Its world-space mapping is suitable for the static review
asset; moving formations would need an object-anchored mapping before adoption.

User-supplied normal study: `/real?reference=1&view=surface` loads the supplied
1024² map from `out/real/reference-normal.png` directly as linear normal data,
with repeating, mipmapped sampling and up to 8× anisotropy. The initial strength
is 0.65 and tile size 65 cm; both are adjustable. The left stays plain blended
paint. The original upload was `/tmp/codex-clipboard-khD2r1.png`; its local copy
is a preview asset, not a published game asset. Capture with
`MOSS_PORT=0 bun tools/moss-prototype/serve.ts --real-shot --reference`.

The selected second map is available at `/real?reference=2&view=surface`, using
`out/real/moss-normal-clean.png`. Its watermark was removed with built-in
imagegen from the supplied `/tmp/codex-clipboard-DBjbsV.png`; the original is
retained at `out/real/reference-normal-2.png`. The accepted defaults are
strength **1.0** (one third of the 0–3 slider) and a **30 cm** tile. Edit prompt
and provenance are recorded in `out/real/moss-normal-clean.json`.
Capture with `--real-shot --reference2`; the first map remains available.

## Larger, tucked edge dabs

The half-size dab, steeper-rim and closed-side experiment was reverted at the
user's request, including its geometry helpers and structural check.
`edge_study.py` now exports `/real?edge=1&view=surface`, comparing the original
accepted moss with **1.5× perimeter dabs** positioned so **25% of their full
width** protrudes past a locally fitted paint boundary. The support of each
irregular outline is measured along the boundary's outward direction, and the
center is moved inward and reprojected to the same rock. The reported ratios
are checked after projection; this is a local boundary estimate on the refined
host, not a claim about exact brush contours. Dabs that cannot be safely placed
on the same-facing surface are retained unchanged.

No additional dabs or side walls are added. Interior dabs and tones, the old
rim/floor settings and grass settings are retained. Both views use the selected
normal map at strength 1.0 and 30 cm tiling. The previous see-through-edge issue
is not independently fixed by this silhouette experiment.

Generate with Blender's river scene and `--python tools/moss-prototype/edge_study.py`.
Capture with `MOSS_PORT=0 bun tools/moss-prototype/serve.ts --real-shot --edge`.
Surface and Rim camera presets expose the edge for review. This remains a
preview, separate from the production generator.

The jagged-edge repair comparison is `/real?edge=1&repair=1&view=rim`, using
`jagged-before.glb` (the saved tucked-edge export before the fix) and
`jagged-after.glb` (the regenerated export). The fix is in the production moss
printer: extrapolated chart gutters rather than clamped edge texels, plus an
enclosure check on coarse hole-fill marks. It keeps the geometry/dab settings.
Capture with `--real-shot --edge --repair`. The before artifact is intentionally
preserved when regenerating the current edge study; copy the new `edge-after.glb`
to `jagged-after.glb` to refresh this comparison.

The gutter correction above did not remove the reported sawtooth contour.
The follow-up comparison is `/real?edge=1&contour=1&view=edge`, with
`contour-before.glb` (gutter fix already applied) and `contour-after.glb`.
The **Edge detail** button reproduces the section from the report. Append
`&diag=flat` for unlit, shadow-free cutouts. The production printer now measures
its distance field from sub-texel contour segments on the actual surface;
previously coverage and distance could describe different boundaries.
Geometry, normals, UVs and painted RGB are identical between these assets.
Capture with `MOSS_PORT=0 bun tools/moss-prototype/serve.ts --real-shot --contour`.
See `moss_contour_check.py` and the moss documentation for the measured cause
and regression evidence. Neither comparison automatically rewrites its saved
before asset when `edge_study.py` is run.

An isolated Three.js experiment for steep cushions, painted edge-to-center color,
small alpha-cut tuft cards, grass and flowers. It does not modify the production
Blender grower, editor, or saved levels.

From `rope`:

```sh
bun tools/moss-prototype/serve.ts
# http://127.0.0.1:4399
```

Drag to orbit; scroll to zoom. Toggle stepped paint to compare against the smooth
gradient. Adjust Color steps (3–7) and Brush size, or toggle fringe, plants and
wireframe to inspect their contributions. Overview and Close-up reset the camera. The server
bundles at startup, so restart after editing. Set `MOSS_PORT` to change the port.

```sh
bun tools/moss-prototype/serve.ts --shot
```

This uses the repository's Chromium screenshot runner, exercises the layer
toggles and camera buttons, and writes `out/hero.png` and `out/close.png`.
Stop the interactive server first, or use `MOSS_PORT=0` for screenshots.

## Rendering approach

- 35 coarse cushions, with a steep power-profile shoulder, fitted to analytic
  ellipsoid hosts. These are demonstration rocks, not existing level assets.
- A six-tone, stepped edge-to-center gradient with irregular brush-shaped
  boundaries. One shared 384-square grayscale texture stores 165 broad overlapping
  impressions, generated once. It shifts the color thresholds; it is not speckled
  albedo. Triplanar projection uses three samples and prevents stretched marks on
  the steep sides. Narrow derivative-filtered transitions soften step aliasing.
  The local radial coordinates follow each irregular cushion outline. The rim
  remains dark, and the palette changes from cooler greens to yellow-green crowns.
- One shared 512 × 128 tuft atlas, 3,500 cards total (7,000 triangles), mostly on
  the shoulders. Custom normals continue the cushion's lighting on both faces.
- Grass and flowers are merged by material; cushions and tufts are each merged
  into one mesh. Two shared textures, no shell passes or per-rock texture baking.
- Tufts receive neither shadow maps nor cast shadows. The cushion supplies their
  broad shading; removing individual tuft shadows avoids speckled self-shadowing.
- Counts in the preview include the shadow pass. Setup timing printed to the
  console includes atlas and geometry construction before the first render, but is not
  a steady-state GPU benchmark or a comparison against the production grower.

This replaces the *color generation* experiment: neither the number of brush
impressions nor the texture allocation grows with painted surface area. In the
production grower, preserve its painted coverage and derive a coarse interior
distance/tone field, then sample the shared brush field in the material. The
prototype's radial coordinates are a stand-in for that field, not a solution for
arbitrary connected paint. Existing growth, clearance and export costs have not
been benchmarked or removed by this isolated experiment.

This is a visual feasibility study. Arbitrary host fitting, painted coverage,
clearance at rock intersections, distance LOD, and integration into the level
pipeline remain production work. The coarse rocks and repeated cushion placement
are intentionally simple so the material can be reviewed independently.
