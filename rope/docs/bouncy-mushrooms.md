# Bouncy mushrooms

Choose **Mushroom** in the editor's scene tools, then click to place one. Each click picks one of four starting proportions and a size between 75% and 135%. Mushrooms are generated directly in Three.js: asymmetric purple-to-blue bell caps with rounded, gently lobed rims, fine radial mottling, and irregular raised pale spots. Radial cyan gills and spots carry the glow; curved, tapered stems have fine fibers. Broader, flatter caps have more pronounced edge variation. What they light around them is baked ([below](#its-light)). No Blender export or downloaded model is needed. Existing `bouncy-mushroom` model names also use this renderer.

Select the mushroom's **model** object and open **Mushroom shape**:

- **cap width**: diameter in metres before scale.
- **cap height**: lower values flatten the cap; higher values make a rounded bell.
- **stem height**: distance from the cap origin to the planted foot.
- **scale** (under Model): overall size.

Values are saved per mushroom in the model object's `mushroom` field. Changing these dimensions or model scale also updates the cap collision on a standard mushroom body with one collision object. Custom bodies with multiple collision objects retain their hand-authored collisions. Out-of-plane model tilts remain decorative; physics is two-dimensional.

A mushroom is a static body containing a cap collision and a procedural model. Adjust the body's **Bounce** and **Launch** to tune its throw (default restitution 1, launch 6.5 m/s). The stem is decorative. Scale the whole body when resizing a complete arrangement.

## Its light

The mushroom glows by its own emission, always.
The spots are the cap's emission map and nothing else: a pale cyan core with a deeper cyan halo spreading into the cap around each one, at emissive intensity 2.2.
There is no bloom pass, so the halo is what makes a spot read as a light rather than as pale paint.
The gills glow by their vertex paint at intensity 2, cyan ridges bright and dark troughs barely, and the stem faintly (0.025); the game's shader multiplies their emission by the paint (`proceduralMushroom.ts` `patch`), and says so on the material (`emissionByVertexColor`) for what reads the emission without the shader.

**What it lights around it is baked**, with every other glowing thing in the level, by the editor's **Bake light** ([lighting-and-surfaces](lighting-and-surfaces.md#baked-emission), since 2026-11-29): the bake builds the mushroom from its parameters as the renderer does (`scripts/mushroomGlb.ts`, the multiply by the paint wired in by `light_bake.py` `emit_by_vertex_colour`), so its glow lands on the rock in the rock's lightmap and on the ball through the probe field.
The editor's **glow lights** preview stands one point light in for it, derived from that same emission (`render3d/glowLights.ts`); it is never in the level.

**Until 2026-11-29 a mushroom carried a waking blue light in its cap** (the Mushroom tool put it there, `mushroomBody`), which lit its surroundings and woke the mushroom's own glow as the ball came near.
A waking glow cannot be baked, and Tris wanted the mushroom itself to be the light, so the tool no longer adds one and `scripts/drop-mushroom-lights.ts` takes the old ones out of the levels (a waking light directly in a body that holds a bouncy mushroom; any other lamp stays).
A mushroom whose body still holds a waking light is baked dark (its glow is the light's to drive).
What remains of that light's handling: a point light inside the cap's box, in the mushroom's own frame, adds nothing to the mushroom's materials, and the meshes are left out of that light's shadow (`customDistanceMaterial`), so a lamp put there by hand does not light the cap from inside or get trapped by it; any other lamp lights the mushroom as usual.

An impact extends the mushroom toward the player along the contact launch direction, without widening the cap sideways, then springs back and forth with diminishing movement before settling to rest. Extension scales smoothly with the actual contact impulse, from subtle light touches up to 28% for strong bounces. The stem foot stays planted. `World.contactPulses` retains the latest fresh contact on each launch surface, including impulse and simulation time, so rendering can skip the impact frame without losing the animation. The visual response never changes physics. Pausing also pauses the response.

Default proportions live in `src/level/mushroomVariants.json`; generation is in `src/render3d/proceduralMushroom.ts`.
A mushroom's surfaces are a function of its three proportions alone, so their vertex data is worked out once per size and shared (since 2026-11-28): every build of a level's scene had paid ~8 ms a mushroom again, ~200 ms of each editor ▶ Test prebuild on `ball`; each mushroom still gets geometries and materials of its own around the shared arrays, so whoever owns one disposes it as before.
The older Blender generator and exports remain available for offline artwork but are not used by the game's mushroom renderer.
