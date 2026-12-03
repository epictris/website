# Patched dependencies

Applied by `bun install` from `package.json`'s `patchedDependencies`.
Edit one with `bun patch <package>`, change `node_modules/<package>`, then `bun patch --commit node_modules/<package>`.
A version bump of the package drops its patch: re-apply it by hand and re-measure.

## three@0.185.1 - program state per kind of draw

`WebGLRenderer` keeps a material's program state (`properties.get(material)`: its current program, its uniforms, the state the program was chosen for) separately for each kind of draw three keys a program by:

- the kind of target: the canvas and targets flagged `isXRRenderTarget` (the frame and the pool's mirror, `render3d/frameTarget.ts`), where a material is tone mapped and sRGB encoded in its shader, apart from plain linear targets (the ball's reflection probe, the shadow maps, the depth of field's small targets);
- the kind of object: a plain mesh, a `BatchedMesh`, an `InstancedMesh`, a `SkinnedMesh` (`properties.objectKindOf`).

three keeps one record per material, so a material drawn more than one way in a frame changed program at every change of kind.
Each change re-derived the program's parameters and cache key (`getParameters`, `getProgramCacheKey`) and re-uploaded every uniform the material has.
Two cases cost a measurable part of a frame on `session-385f` (the BALL mine platform, 4x CPU throttle):

- everything near the ball, drawn once into the probe's cube face and once into the frame: about 2 ms of the main thread;
- the shadow pass's one depth material, drawn for plain, instanced and skinned casters in turn (six changes a frame): 0.2 ms at the median, 0.5 ms at the 90th percentile (in-page A/B, 2026-12-03).

The patch wraps `properties.get` so that a material's record is the one for the target bound (`_linearTarget`, set in `setRenderTarget`) and the object being drawn (`_objectKind`, set in `renderBufferDirect` and `prepareMaterial`); `properties.remove`, `properties.eachKindOf` and the release of a disposed material's programs (`releaseMaterialProgramReferences`) cover every record, and `compileAsync` waits for every record of the target kind it compiled for.
What each record holds is exactly what three would hold for that kind of draw alone, so the pictures are the same.
