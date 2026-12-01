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
The cap's three maps (colour, bump and roughness, emission; 1024 x 1024) are painted once per page and shared by every mushroom (`mushroomCapPaint.ts`).
On a page they are painted in a worker (`mushroomCapWorker.ts`, `paintOffThread.ts`, since 2026-11-30): painted inline they were ~0.8 s of the editor's first build of `ball`, before anything could be drawn.
Until the paint lands the maps stand in flat (the cap's middle colour, no spots, no glow), then are filled in place; the load is tracked, so a headless grab waits for the painted cap.
A bun script (the light bake's `scripts/mushroomGlb.ts`, the tests) paints them where it runs, and the output is the same bytes either way.
The gills glow by their vertex paint at intensity 2, cyan ridges bright and dark troughs barely, and the stem faintly (0.025); the game's shader multiplies their emission by the paint (`proceduralMushroom.ts` `patch`), and says so on the material (`emissionByVertexColor`) for what reads the emission without the shader.
The three intensities are `MUSHROOM_EMISSION` (`level/mushroom.ts`).

**How brightly a level's mushrooms glow** is the level's `mushroomGlow` (since 2026-11-29), a multiplier on all three: the Decorations dock's **Mushroom glow ×**, beside Bake light; blank is 1, and it cannot go below 0.
It is one number for the level, not one a mushroom, and it is the mushroom's own emission that it scales, so a mushroom dimmed by it both looks dimmer and throws less light into the bake; the other glowing decorations and models, and the bake's cast gain (`emission_gain.json`) that every emitter shares, are left alone.
It is part of what a bake saw: the mushroom's piece in the manifest carries it, and the GLB the bake builds is named by the shape and the scaled intensities (`mushroomBakeFile`), so changing it, or `MUSHROOM_EMISSION`, puts the bake out of date and misses every rock the mushroom reaches in the bake's rock cache.
Before, the name was the shape alone, and a change to the intensities left the editor saying the bake was up to date while the rock cache served the old light.

**What it lights around it is baked**, with every other glowing thing in the level, by the editor's **Bake light** ([lighting-and-surfaces](lighting-and-surfaces.md#baked-emission), since 2026-11-29): the bake builds the mushroom from its parameters as the renderer does (`scripts/mushroomGlb.ts`, the multiply by the paint wired in by `light_bake.py` `emit_by_vertex_colour`), so its glow lands on the rock in the rock's lightmap and on the ball through the probe field.
The editor's **glow lights** preview stands one point light in for it, derived from that same emission (`render3d/glowLights.ts`); it is never in the level.

**Until 2026-11-29 a mushroom carried a waking blue light in its cap** (the Mushroom tool put it there, `mushroomBody`), which lit its surroundings and woke the mushroom's own glow as the ball came near.
A waking glow cannot be baked, and Tris wanted the mushroom itself to be the light, so the tool no longer adds one and `scripts/drop-mushroom-lights.ts` takes the old ones out of the levels (a waking light directly in a body that holds a bouncy mushroom; any other lamp stays).
A mushroom whose body still holds a waking light is baked dark (its glow is the light's to drive).
What remains of that light's handling: a point light inside the cap's box, in the mushroom's own frame, adds nothing to the mushroom's materials, and the meshes are left out of that light's shadow (`customDistanceMaterial`), so a lamp put there by hand does not light the cap from inside or get trapped by it; any other lamp lights the mushroom as usual.

An impact extends the mushroom toward the player along the contact launch direction, without widening the cap sideways, then springs back and forth with diminishing movement before settling to rest. Extension scales smoothly with the actual contact impulse, from subtle light touches up to 28% for strong bounces. The stem foot stays planted. `World.contactPulses` retains the latest fresh contact on each launch surface, including impulse and simulation time, so rendering can skip the impact frame without losing the animation. The visual response never changes physics. Pausing also pauses the response.

## As scenery

A mushroom that looks like a bouncy one but is only scenery is a **decoration** of kind `bouncy` (since 2026-11-29): **Bouncy-look mushroom** in the Decorations workspace's palette, clicked onto any generated rock, anywhere in depth ([formations](formations.md#decorations)).
It is a placed decoration in everything but its growth: standing on its rock, moved over it, turned and sized by the gizmo, pasted onto the rock under the pointer, carried onto the rock when the rock is generated again, and listed on the rock's panel.
Nothing grows it (`isProcedural`): the game draws it from its settings with the same `proceduralMushroom` a bouncy mushroom is drawn with, at the level's Mushroom glow, so it is the same mushroom in every pixel, and it asks for no growth job and is never stale.
It has no body and no collision, so the ball passes it and it never bounces.

Each click picks one of the four variants at 75% to 135% of its size, as the Mushroom tool does (`proceduralStart`).
Its settings are `model` (the variant) and, typed over it, `width`, `capHeight` and `stemHeight` (`decorationMushroom`); its size is the decoration's `scale`.
Its panel offers the variant (picking one drops the proportions typed over the last), the three proportions and the size.

It stands UPRIGHT with its stem's foot on the rock where it lands (`standFrame` and `standingMushroom` in `decorationFrame.ts`): its frame is the formation's own axes at that point, y up as the rock stands, and its `turn` (the gizmo's) is about that, not about the rock's normal as a fern's is.
A mushroom grows against gravity rather than out of the face it is on, and a bouncy one stands upright; along the normal, as first built, one clicked onto a face toward the camera pointed its stem at the camera.
On a slope the foot's downhill edge stands off the rock by the stem's radius times the slope's tangent (a few centimetres on a gentle one).
It lights the bake as a bouncy mushroom does: the manifest has it as a `mushroom` piece, built by `mushroomGlb.ts` from its settings.

Default proportions live in `src/level/mushroomVariants.json`; generation is in `src/render3d/proceduralMushroom.ts`.
A mushroom's surfaces are a function of its three proportions alone, so their vertex data is worked out once per size and shared (since 2026-11-28): every build of a level's scene had paid ~8 ms a mushroom again, ~200 ms of each editor ▶ Test prebuild on `ball`; each mushroom still gets geometries and materials of its own around the shared arrays, so whoever owns one disposes it as before.
The older Blender generator and exports remain available for offline artwork but are not used by the game's mushroom renderer.
