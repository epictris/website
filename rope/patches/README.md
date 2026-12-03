# Patched dependencies

Applied by `bun install` from `package.json`'s `patchedDependencies`.
Edit one with `bun patch <package>`, change `node_modules/<package>`, then `bun patch --commit node_modules/<package>`.
A version bump of the package drops its patch: re-apply it by hand and re-measure.

## three@0.185.1 - program state per kind of target

`WebGLRenderer` keeps a material's program state (`properties.get(material)`: its current program, its uniforms, the state the program was chosen for) separately for the two kinds of target a frame draws into:

- the canvas and targets flagged `isXRRenderTarget` (the frame and the pool's mirror, `render3d/frameTarget.ts`), where a material is tone mapped and sRGB encoded in its shader;
- plain linear targets: the ball's reflection probe, the shadow maps, the depth of field's small targets.

three keys a program by its target as well as by its material, so a material drawn into both in one frame (everything near the ball: once into the probe's cube face, once into the frame) changed program twice a frame.
Each change re-derived the program's parameters and cache key (`getParameters`, `getProgramCacheKey`) and re-uploaded every uniform the material has.
On `session-385f` (the BALL mine platform, 4x CPU throttle) that was about 2 ms of a frame's main thread, with nothing drawn differently for it.

The patch wraps `properties.get` so that, while a plain linear target is bound (`_linearTarget`, set in `setRenderTarget`), a material's record is a second record kept for it; `properties.remove` and the release of a disposed material's programs (`releaseMaterialProgramReferences`) cover both.
What each record holds is exactly what three would hold for that kind of target alone, so the pictures are the same.
