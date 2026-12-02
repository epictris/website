# Light, air and surfaces

## Iron ball visibility

The iron ball and its loop have two small, camera-relative shading additions
for dark caves. `render3d/ballRim.ts` adds a soft silver-blue silhouette rim,
strongest above and faint below, before tone mapping and fog.
`render3d/ballReflection.ts` adds a broad upper-left virtual softbox to specular
radiance, shaped by the steel's existing normal map, roughness and metal colour.
Both apply to the model and its loading fallback; they illuminate no scenery.

For playtesting, `?ballrim=0` disables the rim and `?ballfill=0` disables the
softbox independently. Both default to `1`; fractional values reduce their
strength and values up to `3` increase it. The screenshot runner accepts the
same switches through `--query`. Use `ballfill=0` to compare with the rim-only
version. For the original look before these visibility changes, use
`ballrim=0&ballfill=0`.

Keep the steel's authored dark base colour: lifting its dark texture values
was playtested and rejected because it changed the ball's appearance too much.
Readability comes from the rim and the reflection instead.

## Dark background separation (removed)

`render3d/backgroundLift.ts` (2026-11-21 to 2026-12-01) lifted the dark pixels of every baked export (rocks, plants, models) toward a cool grey, fading in from 1.5 to 6 metres behind the gameplay plane, by up to 35%.
It was removed because it was invisible in the iteration look (only exports wore it), so a rock looked lighter the moment it was baked, and because depth read as air should come from the air: a fog region (see [Regional fog](#regional-fog)) says the same thing for every surface, baked or not, and is authored per place.
The `?backlift=` switch went with it.

## Light and air

`LevelData.environment` is an optional per-level block: sun direction and colour, hemisphere fill, how much generated environment is let in, and background.
Nothing in it is a length, so the whole block passes through `scaleLevelData` untouched - and anything added should keep that property, since a fog density in 1/metres is an inverse length and would have to be scaled the *other* way, which is a trap worth designing out rather than commenting on. `fogAmount` is that rule being applied rather than a hypothetical: it is a fraction at a depth the renderer owns, precisely so the block stays free of lengths (see **There is fog only where a level asks for it**).
Defaults reproduce the mood the game already had: `#1f2430` is both the sky and the page's letterbox colour, so the frame is not a window cut into a different game.

**All of that is the OUTDOOR answer, and a level may decline it.**
A directional light is a light at infinity, so it reaches every surface in the frame equally.
That is exactly what a sky does and exactly wrong underground: it lights a corridor and the rock around it the same, so nothing in the picture has an inside, and a scene meant to be below ground reads as a flat-shaded diagram of one.
`sunIntensity: 0` removes it outright - no `DirectionalLight` is created, so there is no 2048² shadow map rendered every frame for a sun that contributes nothing, and no sun lobe in the generated sky.
`envIntensity` near zero takes the ambient with it, and it has to: turning the sun off alone leaves the image-based lighting still washing every surface from every direction, which is the same flatness one step dimmer.

What lights the level instead is a **light object** (`LightObjectData`, `render3d/lights.ts`): a point or spot light with a placement, a colour, an intensity and a **reach**, sitting inside a body like any other scene object.
Falloff is inverse-square with a hard cut at the reach, and that falloff is doing three jobs a flat renderer needed a hand-authored gradient for:

- **It says where the play space is.** A lamp near the gameplay plane lights the plane; parallax decoration 20 m behind it is far outside the same lamp, so the background darkens on its own and stays readable as background.
- **It frames.** Geometry in *front* of the plane is out of reach too, so a pillar or wall drawn over the level reads as a black silhouette rather than as a lit object in the way. This is the reference look's left-hand edge falling to black, and it costs nothing to author beyond a `z`.
- **It is depth.** Two walls at different depths are lit differently by the same lamp, which is the cue the deliberately narrow FOV takes out of the picture.

The consequence for authoring is that **`range` is the field that shapes the look, not `intensity`**.
Past a couple of metres a brighter lamp is barely a wider pool, and where the light *ends* is where the lit part of the level ends.

**A LIGHT IS IN A BODY, and that is the whole mechanism.**
A lamp is two things - a fitting the player can see and a light they cannot - and the difficulty has always been keeping them together.
They were once *two authored objects at the same point*, a shape carrying an emissive colour and an entry in a top-level `lights` list beside it; either alone was a specific kind of wrong (a light with no emissive is a room lit by nothing visible; an emissive with no light is a lamp that does not work) and nothing kept the pair in step, so moving the sconce left its light behind.
The patch for that was to **derive** a light from the glowing shape, out of seven more fields on the visual describing a light in a second vocabulary - its reach, its cone, its aim, its shadow, its flicker - plus a re-placement pass that measured a prop's bounding box once its GLB arrived, so the source could be pushed clear of the face it shone out of.
All of it is gone.
A light object in the same body as the fitting is a **child of the group that body is drawn in**, so it rides that body's pose for nothing at all: a lantern welded into a swinging crate swings with its light, and there is no per-frame transform in the light rig. One authored thing cannot disagree with itself, and this time that is structural rather than derived.

**Emissive scenery used Cycles mesh emission, through the retired scene export.**
Cycles Rendered shading was the Blender reference, and until 2026-11-26 `just scene` baked emission onto static scenery and into a lighting field for the player, roots and vines.
There were no generated point-light proxies or independent spill multipliers.
See [Blender scenes](blender-scenes.md#emissive-lighting) for that authoring, the export format and its limitations.
`just scene` was retired with the Blender scenes on 2026-11-26 ([blender-scenes](blender-scenes.md)); from then to 2026-11-29 nothing ran the emission bake, and glowing decorations lit nothing.
The level-wide bake that replaces it is [Baked emission](#baked-emission), below.
`tools/blender/scene_export.py` still keeps its own per-export bake behind `SCENE_EXPORT_EMISSION`, which nothing sets: a model, a formation or a decoration ships its emissive surfaces glowing, and the level's bake lights what they glow onto.

Two things follow for authoring, and both are the light's own fields rather than a second spelling of them.
A **spot** is what a wall fitting wants: it has a real **distance**, so `range` is a hard edge and the light ends where the author says the room does (an area light has no cutoff at all, and a point light's is a sphere in every direction, including back through the wall the lamp is bolted to), and its shadow is **one render** where a point light's is a cube of six - which is why a lamp can occlude at all.
Its **aim** is authored in the object's own frame, so `rot` turns the beam and the lamp and its light cannot end up pointing different ways; `angle` and `penumbra` shape the cone.

`LIGHT_BUDGET` (16) caps how many lights burn at once and `LIGHT_SHADOW_BUDGET` (4) how many of those occlude, both spent in authored order - by body, then by object within the body. The count budget exists because a light stopped being a scarce top-level thing and became an object anybody can drop into a body: a corridor authored as thirty identical sconces is now an easy thing to write and an expensive thing to draw.

One thing the cone gives away, worth knowing before authoring: a spot lights **what it points at and nothing else**.
A lamp close to the wall behind it throws a small circle rather than a wash - the pool's radius is the distance to the surface times the tangent of the cone angle - so a lamp meant to light a room wants either a wide angle, some distance from what it is lighting, or an aim along the plane rather than into it.

A trap that has already been paid for once: three seeds a `SpotLight`'s position at `Object3D.DEFAULT_UP` rather than at zero, so a light left as constructed sits **a metre above** the fitting it belongs to. `LightRig` zeroes it explicitly, and `cli render3d`'s aim case is what caught it - the level renders either way, and a light in the wrong place is a level that is simply lit somewhere else.

**Shadows are the asymmetry to budget for.**
A directional light's shadow is one render of the scene into an orthographic map; a point light's is a **cube**, six.
A corridor of eight shadow-casting torches is forty-eight shadow passes a frame, which announces itself only as the frame rate quietly halving.
So `castShadow` is opt-in per light and capped at `LIGHT_SHADOW_BUDGET` (4), spent in authored order; past the cap a light still lights and simply does not occlude, which is a much smaller lie than it sounds, since most of what a torch contributes to a wall behind a crate is bounce that none of this models anyway.

**A lamp's shadow edge is authored, like the sun's** (`shadowRadius`, the inspector's `shadow soft`; 2026-10-07).
It is three's `shadow.radius`, the PCF filter's radius in shadow-map texels, the same knob the sun's soft edge is (fixed at 3 in `environment.ts`); absent is three's default of 1 (`LIGHT_SHADOW_RADIUS`), so every lamp authored before it keeps its edge.
In texels rather than metres because that is what the filter takes; a spot's texel is a fixed angle seen from the lamp, so the same radius blurs wider the further the shadow lands from the light, which is what a real lamp's penumbra does.
It is a uniform, so softening a lamp recompiles nothing.
The cost of a wide one is three's own filter: five taps on a disc turned per pixel by interleaved gradient noise, which a renderer with temporal anti-aliasing smooths and this one does not, so a penumbra shows a fine stipple that grows with the radius (measured at the BALL spawn lamp: clean at 1, a visible stipple at 3, a washed-out speckle at 8; the open floor stays clean, so it is not acne and no bias changes it).
The sun's radius-3 edge goes through the same filter.
The shafts in the air keep their own softness (`SHAFT_SHADOW_SOFTNESS`), which is an angle and unrelated.

`flicker` is render-only and driven by the **wall clock**, exactly like the force areas' drifting arrows, so it can never reach the fixed-step sim.
It is *handed* a clock rather than reading one, because `cli shot --3d` pins it (`Scene3D.pinClock`): a screenshot whose lighting depends on when it was taken is evidence of nothing, which is the same reason that command already waits for every asset before it draws.

**Intensity is the one number in the level format that does not convert between the file's pixels and the sim's metres**, and it is worth knowing why rather than discovering it.
A point light's brightness is candela, which is an irradiance times a distance *squared*, so a field converted with the rest would have to be converted as the **square** of the factor.
Rather than carry the one field that scales differently from every other, it is defined against the sim's metres and passes through untouched.
A round trip cannot see the difference between that and scaling it by the factor and back - the same blind spot `tileScale` has - so `cli render3d` asserts it one way, alongside the light list's px → m → px trip and the editor's.
It also asserts that emission is part of the material **cache key** (`surfaceKey`), because getting that wrong is invisible in every other check: the level renders, every round trip passes, and whichever of two shapes was built first wins, so either every wall of that stone glows or the lamp made of it does not.

Lights are authored on their own **editor layer** (see [**Layers**](editor-model.md#layers)), with `+Light`; the item's circle *is* the reach, so the radius handle authors it and the ring on screen is the volume rather than a drawing of one, and the item's colour *is* the light's colour.

The ring is drawn at the reach **on the gameplay plane**, not at the authored `range`, and that is what gives `z` any feedback at all.
A light has no geometry, so moving one through z changes nothing on the canvas and nothing in the 2D overlay; the field reads as doing nothing until the 3D view is consulted, and at small values its effect on the lighting is subtle enough to look like nothing there too.
The authored reach is a **sphere**'s radius and the level is a plane through it, so what the level actually receives is `sqrt(range² - z²)` (`lightPlaneReach`), which shrinks visibly as the lamp is pulled toward the camera and closes entirely once it is further off the plane than it reaches - a reachable authoring mistake that is otherwise silent, and one the label names outright as `MISSES PLANE`.
The authored `range` stays on screen as a fainter outer ring whenever the two differ, so shrinking one does not hide the other.
`cli render3d` asserts the arithmetic, since it is the only feedback the field has.
`levels/ball.json` is the worked example, and since 2026-09-30 it declines the outdoor answer only in part.
Its sun is ON, but it is not a sky: a warm-neutral key (`#ffe4bd` at 6.5) from above, camera-left and toward the camera, about 40° off vertical (`sunX` 0.5, `sunY` 1, `sunZ` -0.6; it was -0.2 until 2026-09-30, when it was brought forward and lowered so the ivy's leaves throw their shadows where the camera sees them - a negative `sunZ` is the camera's side), it is the daylight falling into a ravine, and the tilt is what grades adjacent facets of the low-poly rock (a face square to it, a tilted one, a vertical one and a recessed one each take a different share) instead of every near-horizontal facet reading the same.
A rock face that faces the camera takes a fraction of it and lives partly in the fill, which is cool and strong enough to keep the shadows blue-grey rather than black (sky `#7ab8e0`, ground `#2a3f56`, fill 3.0 - 3.8 until the same day, eased so a leaf in shadow reads darker than one in the sun - env 0.5).
The sun's shadow frustum fits the visible receivers, including background scenery, and extends toward the sun to include offscreen casters (`SunShadowFit`, called by `Environment.follow` after visual poses sync). Receiver bounds are clipped to the view so a large scenery mesh does not force the whole level into the map. Its centre snaps to whole texels; width and height grow in powers of two from 30 m and do not shrink during the level, avoiding continuous rescaling as individual props enter and leave the frame. It remains one 2048² map, so wider views trade shadow detail for complete coverage. Every drawn mesh casts into it, backdrop included, so the grotto's roof (`Formation` in `ball.json`, a slab reaching from 2 m to 35 m behind the plane) shades the back wall, shelves and pool rocks beneath it. The depth bias is kept constant in world units as the near/far range changes.
The start has one more light: a broad soft pool over where the ball comes to rest, a light-only static body at (9.0, 3.0) m one metre behind the plane, a 28° spot (`#ffe0b8`, 220 cd, range 12 m, penumbra 1, shadowed, no `beam`) aimed straight down, so the play area around the ball is the brightest part of the ledge and the light falls off to the right rather than the whole platform reading as one lit strip.
That is the split Tris asked for on 2026-09-30: the play plane warmly lit, the camera-facing foreground in shadow, the background cool and darker; MORE light overall, since the picture is the bottom of a well-lit ravine and only what lies behind is a murky cave (background `#1c3856`, fog 0.34 at `#2a5075`); and, from a written critique he handed over the same day, the rule that makes it work: **the rock is neutral and the cool light turns its shadows blue**, never a blue rock under blue light.
So the river's rock albedo is a charcoal grey (`river.blend`, an orientation tint from a near-neutral `#47474a` on up-facing to a cool `#383e48` on down-facing, multiplied by a baked ambient occlusion that darkens to 0.35 over 2 m, all baked to an image texture by the exporter, [blender-scenes](blender-scenes.md#what-blender-cannot-carry)), every rock object is shaded FLAT so the facets keep their planes, the key carries the warmth, the fill carries the blue, and the tone mapping runs at unity exposure so a bright top and a genuinely dark recess both fit (`configureRenderer`; the sun's shadow is PCF-softened at `radius` 3 so light crosses a mass gently rather than with a razor terminator on every facet).
Measured on the start frame: a lit top facet at `#8b8886` against a shadowed front at `#28303c`, a 2.9x luminance step, the shelf's underside at `#222932`, the left wall at `#0f1a26`, the void at `#1c3856` behind all of it - the critique's ladder of warm highlight, neutral stone, cool blue-grey, dark navy occlusion.
The numbers are large because the albedo is dark and the exposure is 1: brightness is the key's job, and raising the exposure instead would lift the shadows the look depends on.
Its ambient is NOT near zero, and that is a correction rather than a first draft: at a fill of 2 off a near-black ground colour the river rendered at a median of `#070a10`, which is not a cave but an unlit screen.
The sun-off arrangement it replaced (2026-09-26) matched a reference painting by fill alone: sky `#6a9cc4`, ground `#183a34`, fill 2.8, background `#0a2438`, fog 0.42 at `#14384f`, a median of `#092337`.
Lit by a hemisphere alone every facet of a rock took the same blue, so the tops could not be told from the fronts, and the frame read as flat however the numbers were tuned; the sun is what gave the rock an inside.
The nearest slabs stay darker than the haze on purpose - a dark foreground against a hazed teal midground is what both references are made of.

**There is fog only where a level asks for it.** That is the arrangement the removed version should have had.
As a default it muted every distant surface at exactly the point where the authored textures and the environment started giving those surfaces something worth seeing, and depth was already being said by parallax, by the sun's shadow, by the environment's own gradient and - in a level lit from inside - by the lights' own falloff, which darkens a distant layer more exactly than a fog density ever states it.
None of that is an argument against a level ASKING for air, so `fogAmount` (with `fogColor`, defaulting to the background) authors it per level and `levels/ball.json` is the worked example at 0.34.
The fog colour sits a step ABOVE the background and in the same hue, so a far layer fades toward the backdrop and reads lighter than the dark foreground, the way the air in a cave does.

Two things about the shape of it are the whole feature, and neither is visible in a picture - a fog measured over the wrong distance still renders a perfectly plausible hazy scene, just not the one that was authored.

**It thickens with distance from the CAMERA**, which is what air does: every surface in the frame is behind some of it and one further back is behind more. `THREE.FogExp2` is that law directly, so the density is a property of the air rather than of where the level happens to be, nothing is re-anchored per frame, and the picture cannot disagree with itself about which of two surfaces is further away.

It was briefly a **linear fog pinned to the gameplay plane**, on the argument that the plane sits ~16 m from the camera (zoom is dolly distance) so a camera-relative fog thick enough to see also tints the plane itself. That is true and it is not a defect - the plane IS 16 m of air away, and a fog starting exactly at it draws the level's foreground props (3 m in front) and the plane at the same haze as each other, which is none. Pinning also made the fog a function of the zoom, so a camera region that pulled back carried the fog with it: the air thinning as you zoom out, which is the wrong way round. The cost of the current form is the same statement pointing the right way - zooming out puts more air between camera and level, so a pulled-back region is hazier.

**The authored number is a FRACTION, not a density**, and that is the trap the environment block's own comment names being designed out rather than commented on. A density is in 1/metres - an inverse length, which would have to be scaled the *opposite* way from every other number in the file. `fogAmount` is instead how much of the fog colour a surface `FOG_REFERENCE_DISTANCE` (20 m, about where the gameplay plane sits at the ball level's zoom) from the camera takes on, so it passes through `scaleLevelData` untouched like the colours and the sun direction, and the metres live once, in the renderer. `fogDensity` is that one conversion, and `cli render3d` asserts both ends of it without a GPU - the round trip at the reference distance, and that the fog actually rises with depth and is zero at the camera.

Measured on the ball arena at 0.2: 0.73% RMSE over the frame - 10% of haze on the props in front of the plane, 14% on the plane, 18% on the scenery behind it.

**The editor fogs every surface as the game's camera would** (`render3d/editorFog.ts`, since 2026-10-07).
The law above is right for the camera a level is played from, and wrong for the editor's, which zooms out far past any camera region to see the whole level: every metre pulled back is a metre more air in front of the level, until the frame is fog colour with the level as a silhouette in it (Tris's report).
The first fix counted only the air behind the gameplay plane, and read clearer than the game, which also hazes the 10 m or so between its camera and the plane (Tris's second report, the same day).
The game's camera always looks straight down -z, so the view depth it fogs a surface by is exactly `gameCameraZ - surfaceZ`, whatever the surface's x and y; while authoring, that is the depth every surface is fogged by.
Same law, same density, so each surface takes exactly the haze the game draws on it, at any editor zoom, orbit or lens.
The spots' lit air uses the same depths (`airBetween` in the shaft march: a stretch of the editor's ray weighs what a stretch that long weighs at the depth the game's camera sees it from), so a shaft and the surfaces around it agree.
▶ Test and the game fog from the camera drawing the frame.
The fog is still hidden in the editor unless **fog in editor** is ticked (in the viewport's **Preview settings**); the shafts' air is drawn either way.

**Which game camera**: the one the game settles at with the ball at rest where the editor is looking (`restingCameraZoom`: the camera rules in force there, blended, no history; a path's keys at the ball's own projection), at `BALL_ZOOM`, in the game's fixed 1080-line frame, through the level's lens and `zOffset`.
On the river's start that is z = 10.2375 m, the game camera's own z at the spawn to the last digit.
One camera per frame is the limit of it: a zoomed-out view across regions that zoom differently is fogged as the region at its centre plays, so the haze is exact where the editor looks and an approximation elsewhere.

**How every material hears it**: one uniform object, `GAME_FOG_CAMERA` (a plain `{ x, y }`: on, and that camera's z), added at import to every fogged `ShaderLib` entry and to `UniformsLib.fog`, and three's four fog chunks replaced with ones whose `fogDepth()` reads it.
Three clones a material's uniforms when it compiles, but copies a value that is not a three.js object or an array by reference, so it is the same object in every material, and writing it changes uniform values without recompiling anything when the editor hands the scene to ▶ Test.
A shader that includes the chunks without carrying the uniform reads (0, 0), the camera's own fog, so a forgotten one costs a look, never a broken frame.
The replacement checks three's chunks against the text it read and throws if an upgrade changed them, and `cli render3d` asserts that the object survives the clones by reference, that the installed chunks read it, and the resting zoom inside and outside a region.

**There is an environment, and it is generated.** A `MeshStandardMaterial` gets its specular response from what it can reflect, so with lights alone there is nothing in the world to reflect but one directional sun: a roughness map has almost no visible effect and a metal - which is nearly all reflection - renders as a dark, dead shape. The chains hanging in the ball arena were exactly that.

`equirectEnvironment` paints a small equirectangular sky from the level's OWN colours - the hemisphere's sky and ground either side of a soft horizon, plus a warm lobe where the sun is - and `PMREMGenerator` convolves it into the mip chain a rough surface samples. No asset, nothing to download, and it cannot disagree with the fog and the fill about what colour the air is. It is a **float** texture because the sun lobe is several times brighter than the sky, which is the range an LDR image cannot hold: clipped, the highlight it puts on a metal is the same white as the sky around it. Directional for the same reason - a uniform environment is indistinguishable from ambient light and puts a highlight nowhere.

**The texels are painted in the direction three READS them** (`equirectDirection`): three's `equirectUv` takes u from `atan(z, x)` and v from `asin(y)` with v = 0 straight down, and a `DataTexture` is not flipped, so row 0 is the bottom of the sphere.
Until 2026-09-24 the painter used a convention of its own - row 0 straight up, azimuth `atan2(x, z)` - so every generated sky was upside down and mirrored: the ground colour reflected from overhead, the sky from below, and the sun lobe exactly opposite the sun (the peak texel read back at a dot of -0.999 with the sun's direction).
It was found by the avatar's private sky (tried and removed the same day, see below), whose lobe landed on the lower right of a ball lit from the upper left.
Every level on the generated sky changed with the fix; at the time that was the river (`levels/ball.json`, once its HDRI was dropped), `BALL_LEVEL_2`, the untextured test levels, and any level for the frames before its capture arrives.
`cli render3d` holds the painter to three's formula restated independently (`sky: a generated sky is painted as three reads it`), and is red against the old convention.

Image-based lighting contributes **diffuse as well as specular**, so the hemisphere fill comes down to meet it (`FILL_WITH_ENV`) rather than the two stacking: measured over the ball arena, the frame's mean brightness moves 0.1304 to 0.1353 - under 4% - while the chains go from nearly invisible to reading as forged metal. `ENV_INTENSITY` is 0.6 rather than higher because past that the dielectrics start losing the sun's directional shading, which is the contrast the fill was tuned for in the first place.

`Scene3D` rebuilds it only when the authored environment actually changes (`envKey`). The lights and the fog are cheap to rebuild and the convolution is not, and the editor reconstructs its scene on every model revision - every drag - none of which changes the sky.

**Or a level names a CAPTURED one instead** (`EnvironmentData.hdri`, a key into `HDRI_ASSETS`), and then that is what it is lit by: a real high-dynamic-range photograph of a real sky, convolved by the same `PMREMGenerator` into the same mip chain.
What it buys is everything a sky has that a vertical gradient with a lobe in it does not - a horizon with a shape, a bright side and a shaded side, bounce off whatever the ground is made of - and what a surface reflects is the whole of that rather than a smear.
Measured on the ball arena with the sun and the fill both at zero, so the environment is the only light in the frame: the generated sky is a brown murk and `golden-gate-hills` lights the same walls as sunlit wood with the ball reading as metal, 1,409,900 pixels of a 2,073,600-pixel frame changed.
It is a per-level choice and not the default because it costs a download; a level that names none is dressed by arithmetic exactly as it always was, and a level naming a sky **this build does not have** is too - the fallback is the generated sky, byte-identical (0 pixels differ), which is the rule an unknown `texture` already follows.

Three things about it are worth knowing before authoring one.

The **sun is unchanged by it**. An environment map is light from every direction at once, so it has no shadow to cast: the hard shadow that says a level is outdoors is still the `DirectionalLight`, and the two agree about where the light comes from only if you point them the same way. `hdriRotation` turns the sky about the vertical axis and the `sun dir` fields turn the light; turning the sky alone visibly relights the scene (at 90° the arena's walls go from sunlit to backlit) while its shadows stay where they were.

A captured sky is usually **brighter than the generated one** - this one's mean linear luminance is 0.72 against the low tenths a level's own colours produce - so `env ×` is the knob that lands it, and a level that switches from generated to captured without touching it is a level that got brighter.

And the **hemisphere fill now says something the sky already says.** `FILL_WITH_ENV` drops it to 0.7 for having an environment at all, which was tuned against the generated one; a capture carries its own sky-above-ground gradient, so the fill is a second, flatter copy of it. Nothing here reduces it automatically - a hidden rule is worse than a knob - but `fill ×` is the first thing to take down if a captured level looks washed out.

**The capture may also be the visible BACKGROUND** (`hdriBackground`), and it is off by default because the two jobs want different resolutions. The reflection is convolved down to a 256-wide mip chain, so 1k is ample and anything more is thrown away before a surface ever reflects it; the background is magnified by the deliberately narrow lens (~34°, so ~100 px of a 1k equirect stretched across 1920) and is visibly soft. It is a level decision, so the flag is authorable and a sharper one is a re-optimise at `--size 2048` or 4096 rather than anything in the renderer. The generated sky is never drawn as a background at all: it is a 128x64 gradient built to be convolved, and stretched across the frame it is a wash of colour with a band in it.

Two mechanics keep it from flickering or leaking. The load is **cached and shared**, and taken SYNCHRONOUSLY when it is already decoded (`loadedHdri`), because a scene rebuilt mid-drag that starts on the generated sky and swaps a frame later is the level's whole lighting flickering once per rebuild. And a load that lands after its `Environment` was disposed is **dropped** rather than written over whatever replaced it - a level change builds a new environment into the same scene, so a slow sky arriving late would otherwise light the level after it.

It is authored on the level's **Environment** node (picked in the scene tree, [level-format](level-format.md#the-levels-light)): `sky hdr` picks from the manifest (so a sky added to the store is a sky the panel offers, with nothing in the editor to edit), `hdr °` turns it and `hdr bg` draws it behind the level.
Choosing the generated sky drops all three fields rather than writing an empty one, so opening the panel is not authoring.
The sun's fields are the **Sun** node's, and the background is the editor's top bar's (`LevelTree.background`).

Tone mapping is ACES, which is what gives the sun range to work in; the vignette is drawn on the **overlay canvas** as one gradient fill rather than as a post-processing pass, because a vignette is a screen-space multiply over the finished frame and the overlay is already exactly that.

The GLTF loader is imported dynamically, so it lands in its own chunk and is fetched only by a page that actually loads a prop.

## Regional fog

Fog lives in **fog regions**: rectangles or circles drawn on the gameplay plane (the `FogRegion2D` node, compiled to `LevelData.fogRegions`), each owning its own air.
A region has an **amount** (the same fraction-at-`FOG_REFERENCE_DISTANCE` meaning the level-wide `fogAmount` had) and a **colour**, and a **falloff** (pixels, 100 px = 1 m): its fog fades smoothly inward from zero at the outer edge to full strength at the inner dashed outline.
Zero falloff gives a hard edge.
A region is a **box of air** (since 2026-12-02, Tris: "make fog a 3D decoration that I can translate/scale"): its outline on the plane, `thickness` through along z, centred at depth `z` (both pixels on disk, `FogRegionData`; the gizmo's blue arrow moves it and its blue box sizes its thickness, and the inspector has both).
A selected box has a grip in the middle of each of its six faces (`render.ts` `fogBoxFaces`, in place of a rectangle's corner boxes and its rotate and depth knobs, which stood on the plane in front of a box behind it; Tris: "handles on each edge that I can drag to resize the box (just the edge i'm pulling/pushing)").
Dragging one moves that face alone along its own axis and the face opposite stays put, so the box's size along that axis and its middle change together (`editor.ts` the `fogFace` drag).
How the pointer is read is chosen at the press and kept for the drag (`faceFollow`), so a drag never changes its rule part way:
where the axis stands more than 30 degrees off the pointer's ray the face follows the point of its axis nearest the ray (`alongAxis`), which keeps the grip under the pointer;
nearer the ray than that (a front or back face seen almost head on), where the nearest point swings ten pixels for one at 6 degrees, the face follows the pointer's travel along the axis as it is drawn at the press, so it goes the way the box's edges are drawn going;
and where the axis is drawn as good as a point (under 8 pixels to the metre: the face seen dead on), dragging up moves it toward the camera, a metre across the view at the grip a metre.
The nearest grip in reach takes the press, so the back's is reached where it is drawn beside the front's; the grips are there only while the overlay is drawn through the 3D view.
A grip wins over the rock under it, but not over the gizmo: head on, with the box's middle on the view's axis, the front and back grips sit on the gizmo, and the gizmo takes the press.
In front of its front face and behind its back there is no air, so the play space can stand clear of a haze, and of the shafts lit in it, further back ("the air around the player isn't pure light shaft"), and past its back there is no haze on a surface and no shafts, and the light bake does not work out the sun's air there (`light_bake.py` `fog_box` stops at the deepest back where every region has one; `fog_sigma` is none outside a box).
A region with no thickness is air through every depth from the camera, as every region was before, bit for bit.
A view ray's air is the part of it inside the box's two faces: it crosses the front at t1 and the back at t2 (0 at the eye, 1 at the surface) and its share is clamp(t2) - clamp(t1) (`fogRegions.ts` `airShare`, `fogAirSpan`, `fogRegionAirShare` in GLSL; the front's z in texel 3 of the row, the back's in texel 5; the manifest's `begin` and `end`), measured by world z so it holds for the editor's turned camera and its stand-in for the game's; the surfaces, the shafts' `airBetween` and the spot glows' tint all read it.
For the same afternoon it was a `start` and a `depth` (how far behind the plane the air began, and reached); `scaleLevelData` folds those into the box between them, a start alone running back to `FOG_FOLD_BACK` (40 m, past any level's deepest rock).
**Fog regions are the Decorations workspace's** (Tris: "fog should really be part of the decorations workspace"): drawn, picked and drawn out there (the **Fog** tool on its toolbar), no longer in 2D. The overlay draws a region's box, its outline on both faces and the edges between, with the falloff's inner outline on the front face, and picks it by those edges (`fogBoxEdges`), since a click inside the box is a click on the rock it holds; the projected overlay gained a line between two depths for it (`segmentThroughDepth`).
A rectangle's **falloff** can also be set **edge by edge** (`FogRegionData.falloffEdges`: left, right, top, bottom in the region's own frame, the level's y down; pixels on disk; the inspector's four "falloff" fields, blank following the falloff): its weight is the weakest of its four edges' eases (`fogFalloffs`, texel 4 of its row in the shader, the manifest's `edges` for the bake), which with one falloff all round is the old smoothstep of the nearest edge exactly, and the dashed inner outline sits where each edge's fade ends.
A region that authors no amount or colour takes the level-wide `EnvironmentData.fogAmount` / `fogColor` (then `backgroundColor`, then `DEFAULT_SKY`), which is how a level written before regions owned their fog keeps its picture (`regionAirOf` in `environment.ts`).

Each region gives a view ray its own fog factor, `f_i = w_i * (1 - exp(-(density_i * depth)^2))`: `w_i` is its smoothstep edge weight where the ray crosses the plane, and the law is three's `FogExp2` at the region's own density (`fogDensity(amount)`).
**Overlaps do not add**: a surface takes the thickest region's fog, `F = max_i f_i`, so two regions laid over each other are never foggier than the foggier of them.
The colour it is mixed toward is the regions' colours weighted by what each gives, `sum f_i c_i / sum f_i`, so across an overlap the tint slides from one region's air to the other's instead of switching at a line.
The shader keeps that mean as a running mix (`mix(tint, c_i, f_i / (total + f_i))`) rather than a sum divided at the end, so a ray only one region fogs takes that region's colour bit for bit.
One region whose air equals the old global fog is therefore exactly the old picture, masked by its edge: `F = w * law(depth)` in the colour `scene.fog`'s uniform carried.
Measured: the river's legacy fog (`session-105f-stow` at frame 100, `cli shot --3d`) drawn by HEAD and by a single region carrying the same amount and colour differs in 0 pixels.

**The colour is stored twice.** Three does not hand `fogColor` to a shader in the working colour space: `refreshFogUniforms` converts it per draw into the space the frame is written in (`getUnlitUniformColorSpace`), sRGB drawing to the canvas and linear into a render target, because the fog is mixed after the frame is converted to its output space.
A texture cannot change per draw, so each region carries both, converted on the CPU by the same `Color.getRGB`, and each program reads the one its own output space names (`fogRegionColours`: three's `linearToOutputTexel` is the identity exactly when three would pass the colour unconverted).
A single linear colour was tried first and was 2/255 off on 3,754 pixels of the ball against HEAD; converting in GLSL instead would be within a rounding, not bit for bit.

**How the shaders hear it** (`fogRegions.ts`): one float `DataTexture`, a row per region of four texels - pose (x, y, cos, sin), shape (half width or radius, half height or radius, falloff, circle flag), air (working-space r, g, b of the colour, `FogExp2` density) and the colour in the screen's space with the box's front face z (or `NO_START`, 1e9), the four edge falloffs, and its back face z (or `NO_END`) - in one uniform object shared by reference, like `GAME_FOG_CAMERA`.
The `fog_fragment` chunk (`editorFog.ts`) computes `fogFactor` and a `fogTint` beside it (`fogOfFragment`) and mixes toward `fogTint`; the avatar's and the glass ball's patches of that line (`avatarSurface.ts`, `glassMaterial.ts`) mix toward `fogTint` too, and the beams' motes are dimmed by the same factor.
`Environment.setFogRegions` resolves each region's air against the level's environment and writes it, every frame with the level's list (an edited region reaches the picture without a rebuild; the same list is a no-op).
`scene.fog` is on whenever any region has an amount above zero, even with no level-wide `fogAmount`, and stands for the thickest region's air; the shaders read the regions, and it is changed in place so editing an amount never makes three look every program up again.
The editor's fog toggle (`setFogShown`) holds the regions' air at zero by the texture's `shown` switch as it holds the level-wide fog at zero density.
`fogRegionFog` is the CPU twin of the per-region factor and tint, and `fogRegionWeight` of the strongest edge weight.

**Light shafts march the same law** (`lightShafts.ts`): a step from depth a to b collects `F(b) - F(a)`, where F is the surfaces' composed law for that pixel's ray (`max_i w_i law_i`).
A max of laws that only grow with depth only grows, so no step is ever negative, and the steps along a ray sum to exactly the F the surface at its end is fogged by: the shaft and the rock around it agree about the air whichever region each stands in.
Where the regions' air is all one colour the hue is folded into the spot's light on the CPU, as the level-wide fog's always was, so one region's shaft is bit for bit the old one (0 pixels against HEAD with a beam lit in the measured scene; tinting in GLSL instead put 10 pixels 1/255 off).
Where colours differ (`regionTints`), each step's light is tinted by the air's hue at its deeper end (the regions' tint there, at full value, by `SHAFT_FOG_TINT`).
Each glow light takes the hue of the air where it hangs, faded to white over the regions' edges so a glow crossing an edge does not change colour at a line.
While the fog is hidden or absent the shaft has `SHAFT_AIR`, masked by the regions' strongest edge as before.

Regions mask the view at the gameplay plane, keeping foreground and backdrop transitions aligned in the side-on game. This is an art-directed 2D mask, not a physical volume. Surface fog, beams, motes and sun shafts share it.
The light bake reads the same regions as a medium the light crosses, through every depth (see [The baked sun](#the-baked-sun)); the live sun and lamps are not dimmed by them.
A level with no `fogRegions` at all (a flat level from before regions) draws the legacy level-wide fog from `EnvironmentData.fogAmount` / `fogColor` through three's own uniforms, untouched; an explicitly empty region list means clear everywhere.
In the node tree, fog exists only on regions: deleting the last region leaves a level without fog.

Shelters and fog are independent: place a shelter over the cave and end the fog region at its entrance. Ambient/environment light continues to reach the cave. Edits preview immediately in the level editor and require no Blender export. The river starts with a 4 m fade from x=38.15 m to x=42.15 m.

## Shelters

A **shelter** (`ShelterData`, `LevelData.shelters`, `render3d/shelterCover.ts`; 2026-11-14) is the **front wall of an enclosed cave**, put back for the sun alone.
A cave in a side-on level is drawn cut open on the camera's side, so the player can be seen in it, and the river's sun shines from that side (`sunZ` -0.1 travels away from the camera).
With the wall gone nothing stands between the sun and the rock faces that face the camera, or the cave's back wall: they take full daylight, and the cave reads as an alcove in a sunlit cliff rather than somewhere enclosed.
A shelter is that wall, never drawn: it casts the sun's shadow and does nothing else, so the sun stops at a real shadow edge cast from the wall's edge along the sun's own direction, and everything behind the wall - the camera-facing rock, the cave's inside, the ball and its chain as they go in - is out of the sun.
The fill and environment remain active inside the cave. Fog is controlled separately by [regional fog](#regional-fog).
Behind a shelter's outline the sun is the light bake's, not the live one, once a bake that carries it is drawn: it comes in through the openings in the real rock, dimmed by the air ([The baked sun](#the-baked-sun)).

**How it is built.** Each shelter is its outline extruded `SHELTER_THICKNESS` (1 m) toward the camera from `front` metres in front of the plane (absent = `DEFAULT_SHELTER_FRONT`, 2.5 m: just in front of the river scene's most forward rock, `Terrace.006` at 2.3 m, so every rock face is behind it).
It is invisible by MATERIAL: it writes neither colour nor depth, so every pass that draws it (the view, the reflection probe's cube, the depth of field's) draws nothing, while the shadow pass draws it with three's own depth material, which copies neither flag, so it writes the shadow map like any rock; and raycasts pass through it, so the editor's clicks reach what is behind it.
It carries its shelter as its pick tag, not for a pick but so the editor's hide (H, the scene tree's eye) finds it: hidden, the wall is invisible to three, which leaves it out of the shadow pass, so hiding a shelter takes its shadow away too (since 2026-11-27; before, the outline went and the shadow stayed).
It was first put on a layer only the sun's shadow camera saw, and cast nothing: three tests a caster against the VIEW camera's layers in the shadow pass (`WebGLShadowMap.renderObject(object, camera, shadowCamera, ...)`), not the shadow camera's - the render with the wall was identical to the render without.
Every light's shadow sees it, which is the wall being a wall: a lamp in the cave stands behind it, as does everything the lamp lights, so it never comes between them.
The walls are built with the level's scene (`LevelScene.shelterWalls`) and disposed with it.

**Where the shadow lands.** A wall `front` in front of the plane shades the plane offset along the sun's travel by front / |sunZ| times the sun's (x, y): with the river's restored sun `(0.5, 1, -0.6)` and the default 2.5 m wall, about 2.08 m right and 4.17 m down (`shelterShadowOffset`). A front wall requires sunlight travelling away from the camera (negative `sunZ`); the river's shelter was moved left 8.75 m to keep its shadow boundary at the cave entrance after correcting the sun's sign.
A rock face nearer the camera than the plane is shaded nearer the outline, in proportion.
The editor draws that edge, dotted, beside the wall's own dashed outline, so a wall is placed by where the sun stops.

**Coverage.** Visible scenery behind the plane is included in the fitted sun shadow volume, as are shelter walls outside the view that can cast onto it. There is no fixed gameplay-distance cutoff; the single map's texel density falls as the required coverage grows.
Root bark (`rootBark.ts`) reflects the scene's lighting and receives shadows. Its former emissive painted key has been removed so roots darken with the surrounding rock inside caves.
Neither the painted water nor the Blender guide's game look knows about shelters.

**Authoring.** Shelters are their own editor layer (`shelter`, between `scene` and `camera`), drawn with +Rect, +Circle and +Poly and edited by the gestures every camera region is, concave outlines included; the panel carries `front` (blank = the default).
On the 2D canvas a shelter is a shade over its outline, MULTIPLIED (a wash laid on as paint lifted the darkest rock under it toward its slate); over a 3D view there is no shade, since the scene shows the shadow itself and the overlay is a transparent sheet where a multiply has nothing to darken.
`cli render3d` holds the format and the editor round trip, that the wall stands where it was drawn and only the sun's shadow camera sees it, and where its shadow lands; what it cannot see is the look, which is played.

### What it replaced (2026-11-13), and why

Two earlier shelters changed the LIGHT inside a region instead of putting the wall back, and both were rejected.
The first faded the sun and the sky over an authored `feather` band from the drawn edge, to an authored `sky` floor (Tris: "this doesn't feel very realistic").
The second TRACED the light from the level's collision rock, modelling the cave as a tunnel through rock of a given width and depth, into an ambient cube per point (Tris: "this approach seems very flawed. It leaks out the background").
Both judged a surface by its own (x, y) against a shape drawn on the play plane, and the camera has perspective: a backdrop rock 15 m behind the plane that looks inside the cave on screen sits at a quite different (x, y), so it fell outside and kept full daylight.
And both took the sky away, which was never asked for: the cave's blue-grey air was right.
A wall that casts a shadow has neither fault: the shadow map is in 3D, so what is behind the wall from the sun is shaded wherever it is, and nothing but the sun is touched.

What survives of them as technique, should a light region ever be wanted again: patching three's `getDirectionalLightInfo`, `getHemisphereLightIrradiance` and `getIBLIrradiance`/`getIBLRadiance` scales every lit program at once, ivy, avatar and glass patches included, since those all call the same functions; and a mask texture reaches every program through three's uniform clone if it is a `DataTexture` whose `clone` returns itself.

A third attempt (2026-11-14) kept the wall and stopped the FOG scattering colour in where a view ray crossed a shelter's volume, the wall's outline carried straight back; it drew the outline as a hard edge, then a soft blob in the wrong place, for the same reason as the two above - a 2D outline guessing a 3D cave (Tris: "this approach feels very hacky").
The current approach keeps shelter shadows and controls fog separately with authored regions.


## The avatar's own surface

The ball and its chain are the one thing in the frame the player must never lose, and a level's atmosphere is exactly what loses them: a grey metal sphere in a murky grey-blue cave is a murky grey-blue sphere.
Rather than a light carried by the ball (rejected: nothing in the world emits it), the avatar gets a rule of its own in `render3d/avatarSurface.ts`, which is the one place that says what the avatar is made of beside the `MODEL_*` constants in `ballVisual.ts`.
It is applied to every material the avatar is drawn in: the stand-in sphere and loop, the chain's instanced links, the manacle, and the loaded ball model's own materials (inside `shine()`).
The chain's `InstancedMesh` also draws the level's authored scene chains, so those wear the same rule; they are the same forged steel.

**It is its own cache entry.**
`surfaceFor` caches materials by `surfaceKey`, and `dressWithImages` swaps the authored maps into the cached object as they arrive, so the steel `forgedMetal()` asks for is shared with any level geometry that asks for the same surface and tint.
Patching its fog would leak onto that geometry, and cloning it would freeze the clone in the fallback surface before the images land.
So `SurfaceRequest.avatar` is part of the key (`|avatar`, appended only when set, so no existing key moves): the same painted steel, dressed the same way, shared with nothing but the avatar.
It is mutated after it is built, which is safe because a page has one `Scene3D` and that scene draws one avatar; the only other entries mutated after they are built are a waking light's own instance copies (see **Waking lights**).
The loaded model's materials are shared between `loadMesh` clones, and `wearAvatar` guards itself (`userData.avatar`) the way `shine()` already did.

**The avatar is drawn through less air.**
The fog it takes on is three's own `fog_fragment` chunk with `fogFactor` multiplied by `AVATAR_FOG` (0.35) before the mix, patched in `onBeforeCompile` under a `customProgramCacheKey` that names it (`avatar-fog:0.35`) - without the key three would hand the patched material an unpatched program, or the reverse, whichever compiled first.
0 is three's `fog: false` and 1 is the world's air.
The constant exists because a binary exemption reads as a cut-out pasted over a thick fog, and its value is a played one: the ball is drawn through less air than the wall behind it, on purpose, because it is the one thing in the frame the player must never lose.
The patch throws if three's chunk stops containing the line it rewrites, since a `replace` that matches nothing would put the avatar back in the world's air with no diagnostic anywhere; `cli render3d` asserts the key and the rewritten chunk.

**The avatar is lit round the back.**
A lamp's diffuse light on the avatar keeps going past the terminator: in three's `RE_Direct_Physical` the direct diffuse term spends `(dotNL + AVATAR_WRAP) / (1 + AVATAR_WRAP)` instead of `dotNL` (`avatarLightChunk`, patched beside the fog under the same program key, `avatar-wrap:1`).
0 is three's own Lambert, 1 is half-Lambert - the far side dark only at the exact antipode, the sides at half - and the lit side is never brighter than Lambert, so a lamp that blows the near side out is a lamp to turn down, not a wrap to lower.
The specular keeps the unwrapped irradiance, so the highlight stays where the lamp puts it rather than glinting on the side no light reaches.
It is physically the bounce the renderer does not model: a mushroom sits on rock, the rock is lit hard, and it throws that light back onto the ball's far side.
And because it is bounce, the ball's own shadow does not block it: three multiplies a light by its shadow term before the material sees it, and a shadow-casting lamp's map marks the ball's own far half as occluded, which under plain Lambert coincides with the light reaching zero and is invisible, but under the wrap was a hard cut to black across the sphere (played 2026-09-24 under the river's shaft).
So `avatarLightsBeginChunk` stashes each direct light as read, before its shadow, and the wrapped irradiance is the shadowed Lambert part plus `(wrapNL - dotNL)` of the unshadowed light; shadows from everything else still land on the direct term as before.
`cli render3d` asserts all three stashes and the split.
Played 2026-09-24 after the river's mushrooms at 30 cd lit one side of the ball to white and left the other black; at the same time the model's metalness came down from 0.85 to 0.5 and its roughness up from 0.5 to 0.65 (`MODEL_*` in `ballVisual.ts`), because a near-metal's lit side is a reflection and in a cave there is nothing to reflect - old iron is rust, grime and dust over the metal, not chrome.

**The avatar casts its shadow from its front faces.**
`wearAvatar` sets `shadowSide = FrontSide`, against three's default of drawing a FrontSide caster's back faces into the shadow map.
The default is three's trick against acne, and it is wrong for a caster resting on its receiver: the ball's back faces are its underside, millimetres off the floor, while every shadow light pushes the floor's sample 3 cm along its normal (`normalBias` on the sun and on every lamp) - 37% of the ball's 8 cm radius.
Near the contact the pushed sample sits above the underside and reads as lit, so the ball's shadow had a lit hole straight under it (reported 2026-10-07 at the BALL spawn, under the warm lamp above it).
Measured by A/B: front faces close it, the lamp's `normalBias` at 0 closes it too but floods the floor with acne, and the sun's shadow and bias change nothing there.
Every avatar mesh is a closed solid, so its front faces are its whole silhouette, and the acne the default avoids would be on the lit side, where the same `normalBias` already lifts the ball's own samples clear; the ball's shading is unchanged.
The shadow prewarm (`Scene3D.shadowVariants`) reads `shadowSide`, so the front-face depth program is compiled with the rest.
Still open: a chain link is thinner than the 3 cm push, so where it lies on the floor no choice of side gives it a contact shadow; that would take a `normalBias` scaled to each light's texel size.
`cli render3d` asserts the side.

**The avatar reflects the level's own environment, on purpose.**
A private sky for it (the level's sky and ground lifted toward white, with a sun lobe always on, handed to the ball and chain as their own `envMap`) was built and played on 2026-09-24 and rejected: a ball reflecting a brighter sky than the room it is in looks pasted on.
Do not build it again; what lights the player in a dark level is the world itself, the lichen and the mushrooms of **Waking lights** below.

**The ball reflects the level around it** (2026-10-01, `render3d/reflectionProbe.ts`).
A cube camera at the ball's centre draws the scene into six 128 px faces, the GPU builds the cube's mipmaps, and the ball model's materials read the mip their roughness asks for (`wearProbe` patches three's indirect-light chunk, `BallVisual.setReflection` hands the cube over; until the first capture they fall back to the scene's environment).
A roughness r reads mip log2(128 · 4r² / π), the face resolution at which a texel is as wide as a GGX lobe (about 2r² radians); the worn iron (~0.3) reads about 3.9.
Since 2026-10-04 it redraws **one face a frame**, in turn, and sees only **5 m** (`PROBE_FAR`); all six are drawn on the first capture and after a jump of more than a metre (`RECAPTURE_JUMP`: a respawn, a new level).
Past 5 m the ball reflects the environment, so lit rock further off no longer shows in it: against the 200 m probe the start view's ball lost a warm reflection low on its left side and reads darker and bluer.
Measured on an RTX 4070 SUPER at 4K on the river's start view (interleaved A/B, `cli shot --gl angle --query scale=2&bench=N`): the six-face, 200 m probe cost 2.0-2.8 ms of the 4.8-5.7 ms frame. One face and 5 m brought the frame to about 3.8 ms, and of the ~1 ms the probe still cost nearly all was `PMREMGenerator.fromCubemap` every frame, a fixed train of small passes that took the same time at 128, 64 and 32 px faces.
The mipmaps replaced it the same day: the frame is 2.95-3.13 ms, the same as with no probe at all (2.8-3.0).
What the box mips give up is the GGX lobe's shape, a rough reflection being a box blur of the right width; on the start view the ball's mean colour moved by 0.1 of a level (27.6, 33.2, 37.1 against 27.7, 33.2, 37.1) and its contrast by 0.2.
Tris's machine holds 144 Hz at 4K up to between 5.7 and 6.7 ms of GPU a frame (a bare test page with a tunable load), and before this the game sat at 6.1 ms (worst 6.64) with Medium depth of field.
The material is untouched, so how mirror-like the ball is stays its roughness and metalness; only what it mirrors changed, from the one sky everywhere to the rock, water and props actually around it.
Where no geometry is in view the probe draws `scene.environment` as its background, so open sky reflects exactly what it did before.
The probe leaves out the avatar (the ball, its chain and the manacle; a cube map is a picture at infinity and a link centimetres away would smear across the sphere) and the editor's guides, skips the shadow pass (last frame's maps are reused), and sizes point sprites for its faces (`POINT_VIEW_HALF_HEIGHT` in `space.ts`, the one uniform every metre-sized sprite reads).
With all six faces at 200 m it was 116 draw calls and ~0.8 M triangles in the river against the main view's 59 and ~0.5 M, inside the GPU timer the perf HUD reads.
The chain and manacle still reflect the sky: they wear the shared `painted steel`, and the probe is centred on the ball.

## Beams

A spot light may show its beam: `beam` (0..1) is how visible the lit air inside its cone is, and `dust` (0..1) how thick the motes drifting in it are, both absent (0) on every spot authored before them, which therefore draws exactly what it drew.
The shaft IS the spot, made visible: `render3d/lightShafts.ts` reads the spot's own place, aim, `range`, cone, `penumbra`, colour, `flicker` and shadow map every frame (`LightRig.shafts()`), and the dust hangs on the spot's own holder (`render3d/beam.ts`).
There is nothing new to place and nothing that can drift off its own light, which is why it is two fields on the spot rather than a `shaft` object type (rejected: every one of the editor's light touchpoints again, and a shaft that can disagree with its lamp).

**The shaft is lit fog, marched** (since 2026-10-05).
Until then it was an additive cone mesh, and a shaft put in the river's backdrop (13.5 m behind the plane, Tris, 2026-10-05) showed both of its faults at once: the fog attenuated it like a surface, to ~12% at that depth while the fog around it stayed whole, so it vanished into the air it is made of; and a see-through mesh has no depth, so the depth of field drew it sharp over the blurred backdrop (its bounding sphere reached the plane).
Now each view ray is solved against the spot's cone (the stretch inside it, not searched for) and marched over that stretch in `SHAFT_STEPS` (32) jittered steps against the scene's depth, at about 540 lines like the blur, then screened into the frame by a depth-aware upsample that keeps it off the edge of a rock in front.
**The weight of a step is the fog law's own**: three mixes a surface at view depth d toward the fog colour by F(d), which read as scattering is the in-scatter times the transmittance integrated from the camera, so the stretch between depths a and b contributes F(b) - F(a) of the light the air there carries.
The fog colour is that light everywhere; inside the cone the air carries the spot's as well, times `SHAFT_GAIN` (6) at `beam = 1`.
So thicker fog is a brighter shaft, a shaft far off is dimmed by exactly the air in front of it, and a level with no fog still has `SHAFT_AIR` (0.035 per metre).
**The fog colours what it scatters** (`SHAFT_FOG_TINT`, 1): the spot's colour is multiplied by the fog colour's hue at full value, so a white lamp in blue air is a blue shaft (Tris's ask). At 0.6 it read as grey: the tint is applied in linear light, and the darkest channel gains the most per unit once encoded, so it added (+20, +16, +16) in sRGB; at 1 it adds (+6, +11, +16).
**It is cut by the spot's shadow**: a spot that casts shadows samples its own map at every step, so whatever stands in its light breaks the shaft into rays.
In the air the map is averaged over a disc `SHAFT_SHADOW_SOFTNESS` (1.5°) across as seen from the lamp, 6 taps turned every step, because a spot is a point source and its shadow is a perfectly sharp plane through the lamp, which inside a shaft is seen edge on as a hard line.
That is what a sliver of backdrop rock within 3 m of the river's backdrop lamp did (2026-10-05): a thin sheet of shadow through the shaft that showed as a harsh line from some angles. Pushing the shadow camera's near plane to 3 m removed it, which located the caster, and the softened frame differs from a shadowless one by at most 2/255 there, while the hard one differed by 17. Light through an opening is an area source, so its shafts have soft edges that widen with distance, which a fixed angle from the lamp gives; surfaces keep three's own sharp shadow.
The light at a point is three's own `smoothstep(coneCos, penumbraCos, cos)`, faded in from the lamp by `BEAM_FADE_IN` (a tenth of the range) and out from `BEAM_FADE_OUT_FROM` (0.35) to nothing at the reach, times the rays: two octaves of a smooth wave around the cone's azimuth (`BEAM_RAYS` 7 and `BEAM_RAYS_FINE` 17, `BEAM_RAY_DEPTH` 0.55, drifting at `BEAM_RAY_DRIFT` 0.05 rad/s), a cookie for the air no shadow breaks up.
**The lit air lights its surroundings** (Tris, 2026-10-05, against a skylit-cave reference where the whole backdrop around the beam is bright, not just the beam), in two ways.
The HALO is the shaft's light scattered a second time: a second march, `HALO_STEPS` (16) over a cylinder `SHAFT_HALO_RADIUS * 4` wider than the cone, of `SHAFT_HALO` (0.5) of the cone's light falling to 1/e every `SHAFT_HALO_RADIUS` (3 m) outside it, unshadowed, weighted by the same fog law. Behind ~13 m of the river's fog this is most of what is visible: the backdrop there is ~88% fog, so the air in front of it carries the look.
The GLOW lights the surfaces: three shadowless point lights down the beam's axis at 0.2, 0.4 and 0.6 of the reach (`SHAFT_GLOW_AT`, inside the length fade), sharing `SHAFT_SURFACE_GLOW` (0.4) of the spot's intensity at `beam = 1`, reaching `SHAFT_GLOW_REACH` (6 m) past the cone's far radius, coloured like the shaft (the spot's colour times the fog tint) and driven each frame by `LightShafts.select`. In the river's backdrop they moved ~5,600 pixels by up to 27/255 at 0.15, which is why the halo carries it there; nearer the plane they matter more. They are three more lights in every lit program per beam, and shadowless, so their reach is what keeps them off the far side of a rock.
**It is blurred with what it is seen against**: added to the frame between the depth of field's steps 1 and 2 (`afterScene`), so it takes the circle of confusion of the surface behind it.
With no shaft in view nothing runs and the frame keeps no depth.

**The dust's fog attenuates it** rather than mixing toward the fog colour, as three's chunk would: a mote is a lit surface seen through haze, and a mix toward the fog colour would ADD fog colour wherever a mote is.
The depth of field measures whether the dust reaches the sharp plane by the nearest corner of its bounding box in view space, not its sphere, so the dust of a backdrop shaft blurs with it.

**The dust** is one `THREE.Points` per beam, `dust * DUST_PER_METRE (60) * range` motes capped at `DUST_MAX` (1500), seeded inside the cone (`seedDust`: a random length along the axis, a radius up to the cone's there, square-rooted so the disc fills evenly).
Each mote is a pure function of the clock and its seed, like the spray: it drifts away from the lamp at 1-4.5 cm/s (`DUST_FALL`, down for a shaft aimed down), wanders sideways by up to 5 cm, is clamped back inside the cone, and wraps to the lamp at the reach, where the length fade has already put it out.
It is sized in metres by the spray's `uViewHalfHeight` rule (`DUST_SIZE` 1.4-3.4 cm), dimmer toward the cone's edge, glints slowly as it tumbles, and is drawn additive in the light's colour.
`LightRig.update(clock, viewportHeight)` writes the shared clock and viewport once a frame for every beam in the rig.

A shaft that should stop at a floor is authored with a `range` that stops there, or casts shadows.
Screen-space god rays were rejected because they need the source on screen, and the camera never stops panning while the shaft's source is usually above the frame; the march is in world space and needs neither.

**Budget:** one small march draw per shaft in view plus one full-size composite over the pixels it lights, and one draw for the dust; neither adds a light or a shadow pass, and `LIGHT_BUDGET` is unchanged (a light past the budget builds no beam either, since the beam is the light).
Not yet measured on the live GPU at 4K.
Nothing is pickable, so the editor's 3D click goes through a shaft to the wall behind it; the 2D canvas does not draw the shaft, the 3D preview does, and the label says `beam` and `dust` on a spot that has them.
`cli render3d` asserts the plumbing and the format, never the look: the rig hands over the spot itself at its reach and level, the dust's cone reaches `range` at `range * tan(angle)` along a turned aim, every seeded mote is inside its cone, both fields pass px → m unscaled and survive an editor save (and are not written for a point light), and a light asking for neither builds no beam objects and no shaft.
The look has no case yet, on purpose: it waits on being played.

The river (`levels/ball.json`) was the worked example until 2026-09-30, when Tris took its shafts out for now.
What they were, for when they come back: a light-only static body just above the top of the start frame at (8.4, 2.0) m, a 7° spot in pale blue-white (`#dbe8f5`, 120 cd, range 16 m) aimed 8° right of straight down (`dirX` 0.14) with `beam` 1 and `dust` 0.4, its axis through where the ball comes to rest on the shelf at (9.35, 8.63) m; and a second, 2 m behind the plane at (13.3, 3.5) m and 12° wide (`#cfe0f5`, 140 cd, `beam` 0.6), fanning onto the water on the right.
A lamp just above the frame is what makes a shaft enter the picture narrow and fan out, with its fade-out starting inside the frame, and under a level lit by a sun the spots are the visible air rather than the light on the floor.

## Waking lights

A dark level is lit by the world itself rather than by anything the player carries: persistent glowing lichen, and mushrooms that come alight as the player approaches, lighting the ball and the rock around it together.
The mushroom is a **waking light**: a point light object with a `wake` distance, whose body's glowing shapes follow it (`render3d/glow.ts` for the law, `render3d/lights.ts` for the pool).
There is no new object type: the lantern pattern (a glowing object and a light object in one body - from 2026-09-29 until the scenes were retired on 2026-11-26 the glowing object was the body's dressing in the level's Blender scene, and now it is a model or a glowing decoration) is already how the format says "this thing is a source", and a mushroom is that pattern with a light that starts dark.
A separate `glow` type was rejected because it would be every editor touchpoint for lights again, and a source that could disagree with its own light.
Lichen is the same light without `wake`.

**It is render-side, driven by the clock the rig is handed**, exactly like flicker and the beams.
The renderer reads the ball's drawn position (`renderPosition(alpha)`) and writes nothing back, so no replay can diverge on it; putting it in the sim would only give it a path into replays and the determinism contract, for a glow that has no effect on the ball.

**The law** (`GlowState`, stepped by the ball's distance and the time since the last frame):

- `dormant` while the ball's centre is further than `wake` from the light, measured on the gameplay plane (the ball lives on the plane, so the trigger is exactly the dashed ring the editor draws, whatever the light's `z`).
- `armed` once it comes within `wake`: the `wakeDelay` runs, and a ball that leaves before it has passed wakes nothing.
- `rising` over `wakeRise` seconds, linearly, from wherever the level was.
- `lit` while the ball stays within `wake * WAKE_HYSTERESIS` (1.15), so a ball resting on the edge does not strobe it.
- `falling` over `wakeFall` seconds once the ball is beyond that. Coming back within `wake` rises again from the current level with no delay: a mushroom half dark does not wait to notice you came back.

A step is clamped to `MAX_GLOW_STEP` (0.1 s), so a tab brought back from the background does not snap every mushroom in the level to full on its first frame, and a clock that runs backwards (a headless grab pinning it) steps nothing.
A rise or fall of 0 is instant and legal.
`DEFAULT_WAKE_RISE` (0.6 s) and `DEFAULT_WAKE_FALL` (1.5 s) are what a light authoring only `wake` gets; the fall is the slower one because a light noticing you is an event and a light forgetting you is not.

**Waking lights mount no THREE light of their own: a fixed POOL serves them.**
Three compiles every lit program against the NUMBER of lights in the scene (a light at intensity 0 still counts; one removed or hidden changes the count), so a light that came and went with the player would compile fresh programs on a played frame - the stutter class `session-1697f` was, and what `Scene3D.prewarm` exists to prevent.
So `LightRig.buildPool`, called at the end of `setLevel` and therefore before `prewarm`, builds `min(GLOW_POOL, waking sources)` point lights (`GLOW_POOL` 6) in world space at intensity 0, and none is removed while the level is loaded.
A level with no waking light builds a pool of zero and is exactly the scene it was.
Each frame, after the bodies are synced (a light rides its body, so its holder's world matrix is brought up to date first), every source is stepped, and the awake ones nearest the ball take the pool lights in order: position, colour and `range` copied, `intensity = authored * level * flicker`.
Pool lights past the awake count sit at 0.
Ties keep authored order, so two mushrooms the same distance away do not swap lights between frames.
A waking light spends none of `LIGHT_BUDGET`; the pool is its cost, and it is fixed.

**Why by distance.**
A level with more awake sources than the pool leaves the furthest dark.
That is the budget spent by distance rather than by authored order, which is the right order for a light that only matters near the player; the always-on lights keep their authored-order budget.

**Why no shadow.**
A point light's shadow is six renders of the scene, and a shadow map handed between sources as they wake and swap would flash.
Pool lights cast none, `castShadow` on a waking light is ignored, and the editor greys the box out.
A light is point-only to wake at all (`wakeParams` answers null for a spot), because the pool is point lights; the editor clears `wake` when a light is turned into a spot.

**The emission follows the light.**
What glows is the body's look (its model or formation), whose materials are shared by every object that wears them, which is why a flickering lamp's emission does not flicker.
A body carrying a waking light is the exception: when a node of its look lands, the level's look (`TreeLook`, [render3d](render3d.md#the-look-from-the-node-tree)) gives the body its own copy of every emissive material in the node (an emissive colour that is not black, or an emission map), shared with nothing else and freed with the level, and hands the copies to its lights (`DrivenEmission`).
What a waking light drives is everything under its carrier: its nearest body, or the top-level frame a lamp with no body stands in.
The rig drives `emissiveIntensity = authored * level` on them, a uniform write with no recompile; a material with no emission, the stalk under the cap, is left alone.
A body with several waking lights follows the brightest.
`authored` is the intensity the scene was exported with, taken when the copy is made rather than read off the material, which the rig has been writing, and the rig hands it back when the body goes.
The dressing lands after the lights are mounted (a scene file arrives asynchronously), which is why the set is handed to the rig as an array it keeps by reference and is filled in when the node arrives.
Driving the shared material instead was rejected: every purple cube in the level would pulse with the nearest one.

**The editor's preview shows them awake** (`LightRig.previewAwake`): every source held at full without stepping, the pool spent nearest the view's centre, because there is nobody in that scene to wake anything; **▶ Test** hands them back to the ball.
See [editor](editor.md#waking-lights-glow-and-the-awake-preview) for the fields, the ring and `+ Glow`.

**Headless.** `cli shot` pins the clock at `(frame - first frame) / 60`, so a filmstrip advances it with the sim, but only DRAWN frames step a glow, each by at most `MAX_GLOW_STEP`: a filmstrip drawn `--every 6` or finer steps it at the game's rate, and a coarser one slows the rise and fall in proportion.
A single-frame grab therefore draws every waking light as it is before any time has passed - dark, whatever the ball is doing - so a mushroom's lit look is photographed with a filmstrip that runs into it (`--frames A..B --every 6`, the rise complete by `wakeDelay + wakeRise` seconds of drawn frames), or in the editor's awake preview.
`--probe` prints each drawn frame's levels as `glow: [...]` beside the program counts.
Measured on the river (`--frames 100..580 --every 6 --3d --probe all` over a run that rolls up to the first mushroom and back): nothing fresh on any drawn frame, 24 programs throughout, and the first mushroom dark to f148, rising f154-f190, lit to f406, falling f412-f490, dark from f496.

`cli render3d` holds the law (the phases against time, the cancelled delay, the hysteresis, the re-entry, the clamp), the scaling (`wake` like `range`, the times untouched), the pool's assignment and size, and the editor's fields and `+ Glow` body; none of the spacing, reach or brightness has a case, because those are the play's to decide.
The river (`levels/ball.json`) carries four `+ Glow` bodies along the route from the spawn, unplayed.

## Baked emission

The light a level's glowing decorations and models throw - a patch of mushrooms on a ledge, bioluminescent moss, an emissive model - is baked in Cycles, for the whole level at once, by the editor's **Bake light** (Decorations workspace, beside Grow), since 2026-11-29.
Three.js has no mesh-emission GI, so a glow lights nothing at runtime unless it is baked or stood in for by a light.

**What is baked is what is drawn.**
`lightBakeManifest` (`src/formation/lightBake.ts`) lists every formation, decoration and file model of the level that stands still, each as the one file the renderer loads and the matrix `TreeLook` draws it at; its hash names the bake, and the level records only that hash (`LevelTree.bakedLight`).
A level whose manifest has changed since - a rock moved, a decoration grown again, a model added - shows **Bake light (out of date)**; it still draws its last bake.
Out of date rocks and decorations do not block a bake (it lights them as they are drawn, and the tooltip says how many), but one that is building does: the button waits for the jobs to finish.
Left out of the scene: anything a moving body carries (a rigid body, a mover, a breakable), whose light would stay where it was baked.
A bouncy mushroom has no file - the renderer builds it from its parameters - so the bake builds it the same way (`scripts/mushroomGlb.ts`, [bouncy-mushrooms](bouncy-mushrooms.md#its-light)), at the level's **Mushroom glow ×** (`mushroomGlow`), which is how a level dims the light its mushrooms throw without touching the other emitters or the cast gain.
Nor has a plant or an ivy the game grows (since 2026-11-30): the bake grows it on its rock as the renderer does and writes it for Cycles (`scripts/grownGlb.ts`, [foliage](foliage.md#the-levels-light)).
Glow a **waking light** drives stays in the scene as an occluder but casts nothing: it is dark until the ball comes near and lights through its light.

**The job** (`scripts/light-bake.ts`, kind `light` in the job runner, one GPU job at a time with rock and material bakes): the drawn files are unpacked into plain GLBs Blender's importer reads (`light-bake-prep.mjs`: meshopt decoded, dequantised, maps to PNG); `tools/blender/light_bake.py` builds the scene from them and runs `emission_bake.py` over it, the same bake the retired scene export used: a black world, every lamp hidden, every emitter at the cast gain (`tools/blender/emission_gain.json`, 50x what it shows), the quality's adaptive samples, OIDN's lightmap denoiser.

**The quality is chosen per bake** (the picker beside the button, remembered per browser; `LIGHT_BAKE_QUALITIES`, `--quality` on the script):

| | samples | lightmaps | probes apart |
|---|---|---|---|
| Draft | 32 | 1/4 the paint UV's side | 0.6 m |
| Preview | 64 | 1/2 | 0.45 m |
| Final | 256 | full | 0.3 m |

The quality is part of what a bake is (`lightBakeHash` of the manifest's hash and the quality), so a Draft and a Final of the same level are two bakes, and the level records which it has (`bakedLight.quality`); the button says **Light baked (Draft)**, offers **Bake light (Final)** over an up-to-date Draft, and **Bake light (out of date)** only when what the bake saw has changed.
Under full size a lightmap texel can straddle two of the paint UV's islands, which are packed two texels apart at its own side, so light can bleed across a rock's seams in a Draft or Preview: they are for iterating.
At 64 samples OIDN made the faint spill on a ledge's underside into wormy green blotches close up; Final's 256 is smooth.

**Every glowing mesh lights the bake simplified** (`light_bake.py` `simplify_emitters`, since bake version 5): cut to 2000 triangles (`EMITTER_TRIANGLES`) by Blender's collapse decimation, which carries the UVs and vertex colours its emission is read through, in place of its own mesh - a bouncy mushroom, a glowing decoration, an emissive model alike.
Cycles samples a glowing mesh's light triangle by triangle (its light tree), so an emitter costs the bake by its triangles, not by the light it gives: the river's 25 bouncy mushrooms are some 42,000 triangles each.
Decimated, an emitter keeps its shape and its spread of emission (a 16,000-triangle sphere cut to 2000 kept 99.9% of its area), and it still stands in the scene, blocking and bouncing; the game draws the full mesh.
What decimation loses is glowing area where a surface is finely folded: a bouncy mushroom's gills, bright ridges between dark troughs, kept 95% of their power, and the rocks' maps came out 2-5% dim.
So each material's emission strength is scaled by the power its faces emitted before over what they emit after (`emitted_power`: area, times the vertex paint where the emission follows it), and every emitter lights the bake with the power it has in the game (`test_light_bake.py`: an egg-crate sheet decimation leaves 10% of, made whole).
Measured on the river's 25 bouncy mushrooms at Final (1.05 million glowing triangles, 150,000 simplified): 56 s to 48 s, the rocks' total light within 0.2-0.9% of the full meshes'; at Draft the whole bake is 12 s either way.

**Baking only the faces the light reaches was tried and taken out** (2026-11-29).
In the river 8% of the texels a bake wrote got any light at all, so a quick pass found the lit faces and only those were baked; but Cycles' adaptive sampling already stops early on a dark texel, and the quick pass cost about one bake's fixed setup.
On the river slice with the GPU otherwise idle, two runs each: Draft 15 s without, 20 s with; Preview 32 s without, 50 s with; Final 113 s without, 101 s with - 11% at best, for a split of every rock and a light lost on faces too thin for the quick map to see.
An earlier measurement had put Final at 172 s without; that run shared the GPU (its probe cards took 18 s, 4.7 s when idle), as any bake does while the game or the editor is drawing - compare bakes only with the probe-card time alike.

**Each rock's map is cached** (`light_bake.py` `RockCache`, `.cache/light-bake-rocks/`, local; `--no-cache` on the script skips it), so a bake re-bakes only the rocks whose surroundings changed.
A rock's key is the bake's code (the Python files and `fill.cpp`, and Blender's version), the quality's samples and map scale, the emitter budget, the rock's map side, and every piece of the scene - itself included - whose bounds come within 8 m (`LIGHTMAP_REACH`) of the rock's: what lights it from within the reach that gives it a map at all, and what stands between.
A change farther away does not re-bake it.
The sun behind the shelters - the sun, the shelters and the fog ([The baked sun](#the-baked-sun)) - is in the key of the rocks it lights alone, and the shelters (whose walls stand in the way of every light) in the key of every rock that comes within 8 m of a wall: until 2026-12-02 all of it was in every rock's key, so a fog edited in the cave re-baked every rock of the level.
A cached rock stays in the scene as an occluder for the rest, and its map is copied from the cache; a rock the light did not reach is cached too, as no map.
The probe field is always baked (a few seconds).
On the river slice: a Draft from cold 27 s; the same again 4.7 s (every rock from the cache, maps byte-identical); one bouncy mushroom moved half a metre, 17 s (6 of 11 rocks re-baked).
Every entry is right for its key, so the folder can be deleted at any time.

It makes:

- **A lightmap per lit rock, in its paint UV.** The paint UV (`formation_export.py` `paint_unwrap`) is the first UV map of the iteration mesh and of every tier, so one map lights the rock whichever look it draws, as texture layers do; it is packed at the paint map's own side (`FormationMeta.paintMap`, or asked of the stored rock for one built before it was recorded), so its island gaps are the lightmap's.
  Only rocks within 8 m of an emitter are baked; one the light does not reach gets no map.
  Maps are 8-bit PNG in `lightmap_encoding.py`'s log encoding, decoded by `bakedLighting.ts` `wearLightmap`, with the ball's baked contact shadow over them.
  A rock generated before the paint UV has nowhere to lay a map: the bake warns, and it takes the probe field.
- **A probe field** (`bakedLighting.ts`), which lights every standard material without a lightmap - the ball, its chain, vines, plants, models: nine SH coefficients per probe on a grid 3 m round the emitters in every direction, 0.3 m apart (wider only past 32768 probes, `light_bake.py` `FIELD_*`), each probe 48 tiny diffuse cards baked together and projected.
  A probe inside a rock (more than a quarter of 32 rays from it meet the back of a rock's face, DDGI's test, `emission_bake.py` `probes_inside`) is not baked: it would read black and darken everything interpolated from it, so it is filled from its outside neighbours (`dilate`).
  The coefficients are their own file, `field.bin` (little-endian float32).
  A material authored to glow (an emissive colour or map, at any intensity) does not take the field (`bakedLighting.ts` `glows`): the probes round it read its own glow as near half their sky, and lit by that a bouncy mushroom's cap washed out white; it is lit by its emission and by lamps.
  The first version (the scene export's: 2 m apart over a fixed slab round the plane, at most 4096 probes, nothing done about probes in rock) put nothing on the ball: under a glowing ledge in the river its rock read E 40 and the ball E 0.011, 71% of it interpolated from a probe inside the ledge (2026-11-29).

Everything lands in `public/generated/<hash>/` (`light.json`, `lightmap-<node id>.png`, `field.bin`), whole or not at all.
`render3d/levelLight.ts` loads it once per page, the lightmaps and the field downloading together once `light.json` is read (until 2026-11-30 the maps waited for the field, ~2.5 s later on the editor's load of `ball`); `TreeLook` puts each map on its rock as the rock lands (a copy of the rock's materials, per mount, matched by node id AND build hash, since a rock generated again has a different paint UV), and `Scene3D` hands the field to `useBakedLighting` every frame.
The editor's **baked light** toggle (Preview settings) hides both, to compare.

Measured 2026-11-29 on a slice of the river (11 rocks in reach of 7 glowing mushroom patches, 2048 maps, RTX 4070 SUPER): 72 s at 64 samples, but OIDN turned that little light into wormy green blotches on a ledge's underside, seen at close range in the editor; 256 samples (bake version 2) is smooth there, at 108 s and 6.8 MB of maps.

**Glow lights, the quick preview.**
The **glow lights** toggle (Preview settings) stands a point light in for each glowing decoration and model, with no bake (`render3d/glowLights.ts`).
The light is derived from the piece's own emission: at the emission's power-weighted middle; coloured as its power; and as bright as an outward-glowing surface of radiance L and area A is when its power pi L A is spread over every direction, L A / 4 candela summed over its triangles, at the bake's cast gain, so the two agree on how bright the spill is.
Its reach is the bake's 8 m.
It is not the bake: a patch along a ledge is one point, it casts no shadow (it lights through the rock it grows on), and a light that close to a surface makes a hotspot the bake does not.
It is an editor setting only, never written into a level and never drawn by the game.
The lights are a **fixed pool** of 16 (`GlowLightPool`, `GLOW_PREVIEW_LIGHTS`), held for as long as the preview is on and given every frame to the glowing pieces whose 8 m reach meets the view, nearest the eye first; a light with no piece is at intensity 0, and past 16 pieces in view the farthest light nothing.
In view rather than merely near: chosen by distance to the eye alone, a pool of 8 went to pieces beside and behind the camera, and a glowing plant in the middle of the view lit nothing.
three writes the number of point lights into every lit program and keys the program by it, so with one light per piece (until 2026-11-30) each piece landing relinked every material in the frame, the ball's probe and the pool's mirror, at ~300 ms a program with ~34 lights unrolled: four such relinks froze the editor's load of `ball` for ~40 s, and each regrow of a glowing plant cost two more.
With the pool the programs are linked once, when the preview is turned on, and the driver's cache keeps them from load to load.

### Baked lights

Since 2026-11-30 a point light can be **baked** (`LightObjectData.baked`, `isBakedLight` in `render3d/lights.ts`): the Decorations workspace's **Point light** places one, and any point light that does not wake can be made one in its panel.
Tris asked for the Decorations point lights to be preview lights, baked into the rocks by Bake light.

**The game draws none.** `TreeLook` hangs nothing for a baked light, so it costs the game no light, no slot of `LIGHT_BUDGET` and no program variant; what it lights is the bake's lightmaps and probe field.

**The bake lights with it** as the game would have.
`lightBakeManifest` lists each standing still as a lamp (`LightBakeLamp`: where the rig would hang it, in three's world, its linear colour, candela and reach; `lamps`, only when there are any, so a level with none names the bake it always did).
`light_bake.py` `add_lamps` makes each a Cycles point lamp of 4π × intensity watts, radius 0, with three's distance window, (1 - (d / range)^4)^2 clamped, on its strength through the lamp's own ray length (none at range 0, three's "no cutoff").
Why 4π: a Cycles point lamp of P watts puts P / (4π d²) on a surface, three's point light of I candela I / d², and the diffuse pass the bake writes is that irradiance over π, which `wearLightmap` multiplies back.
Measured, not assumed (`test_light_bake.py`, `LIGHT_BAKE_LAMP_OK`): 1 cd at 1 m bakes 0.9995 / π, and a 1.5 m range keeps 0.6437 of it against three's 0.6440.
(The first measurement read 16% high: Blender 5's default world is a 0.05 grey background node, an additive 0.05 the bake's black world does not have.)
No emission gain: the gain is what a glowing surface casts over what it shows, and a lamp shows nothing.
A lamp gives rocks within its range a map (or within `LIGHTMAP_REACH` of one with no range), widens the probe field's box by `FIELD_REACH` round it, keys every rock's cache entry within reach of its range, and is the one kind of lamp `emission_bake.py` leaves lit (`game_baked_lamp`).
Unlike the live light it is drawn as, it casts shadows: the bake is the truer of the two.
Left out, as a glowing piece is: one a moving body carries (`bakedLightIds`); its panel says it lights nothing.

**The editor previews it live.** Scene3D's `editor` option builds a fixed pool of `BAKED_LIGHT_PREVIEW_LIGHTS` (8) point lights (`GlowLightPool`, the glow preview's), given every frame to the baked lights in view, nearest the eye first, each at its own colour, candela and reach, with no shadow.
A baked light the drawn bake carries as it stands (`LightBakeResult.lamps`, each id and `lampKey`, compared with the lamp as it stands now) is left to the bake, so its light is not drawn twice; one moved or changed since is previewed where it is now, over the bake's light where it was until the next bake.
Untick "baked light" (Preview settings) and every baked light is previewed again.
▶ Test plays as the game does: no preview.
Measured on a one-rock scene at Draft (2026-11-30): with the bake drawn, the lamp's face read 2-5% darker than the live preview of the same lamp (the bake's shadows and occlusion), and identical to it again with the bake hidden.

**Why a pool.** three keys every lit program by the scene's number of point and spot lights, and the editor builds its scene again for every edit, so every lamp placed relinked every program in every pass: 111 programs and 6.6 s frozen per lamp on `ball` (2026-11-30, the time all in the driver's link at first use, `getProgramInfoLog` under `onFirstUse`).
With the pool, placing a baked light costs what any edit does (~0.3 s on `ball`, 14 programs).
The editor's live lights are held steady the same way (`LightRig.reserve`): each kind's count padded with dark lights to a multiple of `LIGHT_RESERVE_STEP` (4), so a 2D Light or a spot placed within the step relinks nothing; only crossing a step does.
Not the whole budget: every light is unrolled in every program and its link grows with them.
A dark light costs a fragment the light read alone (`lightReach.ts`).

**Published** since 2026-11-30: a level's light bake is a release bundle of its own (`formations-<level>-light.bin`) and the build ships its folder whole ([formations](formations.md#publishing)). Before, it was in no bundle, and a deployed level drew no bake and warned once (`levelLight.ts`).

### The baked sun

Since 2026-12-01 the level's sun is **baked behind its shelters**, so a sheltered cave can be lit through openings in its roof and its air can carry the shafts.
Tris asked for a chamber in the river's cave with sunlight streaming in through a few holes in the roof as shafts that light up the fog, weaker lower down "as if the fog is diminishing the power of the sunlight", baked as much as possible.

**The sun in the air is every fog region's** (since 2026-12-02): the shafts are drawn wherever the sun lights a region's air, behind a shelter or not, so the holes Tris cut in the grotto's roof at the start cast beams into it as the cave chamber's openings do (a shaft is sunlit air beside shadowed air wherever the rock makes it).
The shelters bake the sun ON THE ROCK, where the game's live sun is off; the air's sun (`sun.bin`, `sun_bake.py` `sun_light`) is no longer masked by them, only by where there is air (`fog_sigma` > 0, so a region's start holds too) and by the rock and the walls toward the sun.
The sun on the rock does not wait on fog: the air behind the shelters that sees the sun is found on its own (`sheltered_sunlit_box`, a half-metre grid, fog or none), the rocks within `SUN_REACH` of it take the sun's pass, and the result says so (`light.json` `sunOnRock`, which `TreeLook.bakedSunCarried` reads; a bake from before it has `sun` say both). Found in review: tied to the fog's lit air, a level with a shelter and no fog region baked no sun at all, and a sheltered rock far from fogged air took none while the game had turned its live sun off.
Its box is the fog regions' extent (`light_bake.py` `fog_box`); every rock within `SUN_REACH` of the lit air takes the lit air's light, and only the rocks a shelter covers take the Cycles sun pass (`sun["sunlit"]`; the rest are batched apart and skip it).
The probe field keeps to the sunlit air behind the shelters and the emitters' and lamps' reach: spread over every region its spacing would grow past what the glow round the emitters needs (`FIELD_CAP`). A probe in that box takes the lit air's light wherever it stands, so the ball takes a grotto beam's glow only where the field reaches it.
A level with fog regions and a sun but no shelter gets the air's sun too (the manifest carries the sun when the level has either).
**Open sunlit air glows**: a region's air in the open sky is all sunlit, so it is lit all over, brighter than its fog colour alone; Tris chose that over keeping only air under rock (2026-12-02), and a region is shaped to stop at the roof where that glow is not wanted.
On the river the volume grew from the chamber to the whole level's fog (x -2.7 .. 83.9 m), a third of it lit, and at `SUN_CAP` (2 million samples) its spacing from 0.36 to 0.43 m at Draft; a Final's 0.15 m is out of reach under that cap, so the shafts' edges are softer than the chamber's alone were.
The Draft bake took 3 min 15 s (58 rocks take the lit air's light, 26 of them the sun's pass).

**No dust in the shafts** (removed 2026-12-02, Tris: "remove the dust particles").
It was motes wrapped in a box round the view, shown only where the air round them across the sun was in shadow, drawn as soft 2.5-6 pixel discs in the shaft's light, since real specks 20-30 m off are far below a pixel; the spot beams keep their own (`beam.ts`).

**Where the sun is baked, and where it is live.** Behind a shelter's outline (and behind its wall's front face) the bake carries the sun and the game draws none of it live; everywhere else the live sun is as it was and the bake adds none.
Both read one mask, the share of the sun the bake carries at a point: 1 behind the outline, 0 outside, eased over `SHELTER_EDGE` (0.25 m) either side of the outline and of the front face, the largest over the shelters (`sun_bake.py` `shelter_mask`, `render3d/shelterSun.ts` `shelterSunBaked`, term for term).
The bake gives a point that share of its sun and the game the rest of its live one, so they hand over where they agree: just inside the outline at the cave's mouth the baked sun comes in past the same wall the live one is shadowed by.
In the game the share is taken off three's directional light in every lit program (a patch of `lights_fragment_begin` after `getDirectionalLightInfo`, the uniform shared by reference as the fog regions' is), only while a bake that carries the sun is drawn (`useShelterSun`), so a level without one draws exactly as before.
Why not the simpler rule "bake the sun where a shelter blocks it": the shelter has to stand in the bake as the wall it is (or the sun pours in through the cut-away front), and then the live sun gets through a roof's holes too, so that rule would bake nothing there and double nothing anywhere else - the opposite of what was asked.

**What the bake does** (`tools/blender/sun_bake.py`, called from `light_bake.py`):

- The shelters' walls stand in the scene for every pass, black, as the game builds them (`add_shelter_walls`: the outline extruded 1 m toward the camera from `front`).
- The fog regions' air is **not** in the Cycles scene (see "The air is not Cycles'" below): `sun_bake.py` marches it, on `fog_sigma`, each region's extinction times its edge weight where the point stands on the plane, the largest over the regions, through every depth.
- The sun is a Cycles sun lamp (`add_sun`) of the level's colour, with three's directional intensity as its strength (both are the irradiance on a face square to it), the real sun's 0.53° across.
- Each rock in its reach and the probe field are baked again with the sun alone (`emission_bake.py` `SunOnly`: the sun lit, every baked lamp hidden, every emitter's emission held at zero), in batches of up to `SUN_TEXELS` (16.8 million texels: a Draft's maps all at once, a Final's 2048s four at a time), and take the share of it the mask gives, times what the air between them and the sky lets through (`fog_transmittance`): per probe by its position, per lightmap texel by its world position and normal (a POSITION and a NORMAL bake into the same UV, each at one sample, since Cycles sums a data pass over its samples). The light the sunlit air throws on them is added too (below). All of it is added to the emitters' light before the map is denoised and encoded.
- The rocks given a map for it are those within `SUN_REACH` (4 m) of the air the sun lights; the probe field's box covers that air.
- **Cycles builds its whole scene again for every object a bake selects** (about 1.5 s in the river's cave, its 509 meshes), so the passes bake one object: `Joined` copies every rock of a bake call into one mesh in Blender's world (`to_world`: the vertices moved, each corner's normal as it shades turned by the inverse transpose and set as a custom normal, since a mesh's own transform carries custom normals by the matrix itself, wrong under a scale that is not uniform), hides the originals, and bakes that; each material keeps its own target image, so each rock's texels land in its own map. The sun pass's three bakes of a batch (position, sun, normal) share one such copy. The normals are baked in its object space, which is the world's.
  The emitters' pass bakes up to `EMISSION_TEXELS` (33.5 million texels) in one call, about the eight 2048 maps a call it held before at Final, so a Final does not put every map on the device at once.
  Measured 2026-12-02 on the river's cave at Draft from cold (31 rocks, RTX 4070 SUPER, the GPU otherwise idle): 5 min 10 s before, the rocks' emitter pass 49 s and the sun pass 178 s; 2 min 33 s after, 11 s and 60 s, and that with a second daylight pass (a baked sky, tried and taken out the same day at Tris's word, as it left the cave's rock near black) the sun pass no longer makes.

**The air is not Cycles'.** A Cycles bake ray starts on the surface it bakes, and Cycles never learns that the surface stands inside a volume: measured 2026-12-02, a plane inside a fog box took the sun through 4 m of sigma 0.1 undimmed (0.318 where exp(-0.4)/π is 0.213) and none of the light the fog scattered, where the same plane just outside the box took both.
A world volume carries no fog that varies by place, and a fog skin a centimetre off the surface was not entered either.
Every rock in a cave stands in its fog, so until then the bake's fog did nothing in the cave; since then the air is worked out by `sun_bake.py` and laid over what Cycles baked:

- *The sun's share through the air*: each texel's and probe's sun times `fog_transmittance` toward the sun. The sun Cycles bounced off the rock is dimmed by the receiver's share rather than by the share where it bounced: close for walls a few metres apart in air this thin (5 m of 0.018 /m is 9%).
- *The lit air's light on the rock* (`AirLight`): what the air sends out, sigma times the sun it carries (the shafts' `sun.bin` values, so through the same rock and air) over 4π, gathered at a lattice twice the probe spacing apart (0.6 m at Final) round every texel.
  Within 2 m it is marched along 64 randomly turned directions (a texel standing in a shaft); beyond, 160 points are drawn from the lit air, each seen past the rock or not, dimmed by the air between, over r² (next-event estimation).
  The draw is in two steps, a coarse cell (2 m or more, at most 4096) in proportion to its light over its squared distance from the point, then a grid node in it in proportion to the light: drawn by the light alone, a face over a wide lit slab read 73% noise a point, since its few close samples carried the sum; this way 8%, and 3 m beside the test room's shaft it agrees with the sum over every lit cell to 0.6%.
  A sample lands anywhere in its node's cell, but counts only with no rock between it and the node: a lit node's cell reached under a roof thinner than the cell and lit the rock below it.
  The near march reads the grid trilinearly and has no such test: under a roof thinner than half a grid cell (0.15 m at Final) it takes that much of the light over the roof.
  Each lattice point is projected onto nine SH coefficients over the face's normal, as the probe field's cards are. A texel blends its cell's corners from half a cell out along its normal, leaving out corners inside rock (DDGI's back-face rule) and corners it cannot see (one ray per 15 cm patch of surface and corner), so a roof thinner than the lattice does not pass the light over it down.
  Every random number a point draws comes from its own seed (the lattice point's key, the probe's position; `draws`, splitmix64), so a rock baked again beside one taken from the cache carries the same light where they meet.
  It is added wherever the texel is, inside the shelter's outline or not, since the game draws no light from its air but the shafts; the probe field takes it on its cards the same way.
- What it leaves out: the air does not dim a glowing mushroom's or a lamp's light (2% over a metre of 0.018 /m), nor the sky's; the lit air's light is single scattering.

**The air's extinction.** The game's fog is a law in the distance from the camera, `1 - exp(-(density d)^2)`, which no medium is.
The bake's medium is the Beer-Lambert one that is as opaque at `FOG_REFERENCE_DISTANCE` (20 m) as the region's own law is there: sigma = density² × 20 per metre (`LightBakeFog.sigma`).
At the river's grotto amount (0.52) that is 0.037 /m, so the sun keeps half its strength after 19 m of air; at 0.3, 0.018 /m.
A region is air through every depth and up to its own edge, so **its top edge is where the chamber's air begins**: a region that reaches far above the roof dims the sun by all the air it crosses there too (a test room's sun under 50 m of 0.2 /m kept e^-10).
Raising a region's amount hazes the view more and dims the sun lower down more, together, which is the coupling that was asked for.

**The shafts** (`render3d/lightShafts.ts`, the baked sun's march).
The bake also writes `sun.bin`: the share of the sun that reaches each point of the fog regions' air, past the rock and the shelters' walls (a ray toward the sun through one BVH of every rock, model, mushroom and wall; not the plants, whose leaves are cut from cards by their alpha) and through the air (`fog_transmittance`, the same sigma marched toward the sun), one byte a sample, half the probe field's spacing apart (0.15 m at Final) over the box round the lit air (found on a search grid half a metre apart, so a shaft through a hole half a metre across is sampled somewhere along its length), at most 2 million samples.
The game marches each view ray through that box with the spots' own law (a step collects the fog's F(b) - F(a) of the light its air carries, so the shaft and the rock around it agree about the air) and the sun's in-scatter as the light: E / 4π of radiance a unit of air for an isotropic haze, with no gain and no fog tint, in white at the sun's own luminance rather than in its colour (since 2026-12-02: Tris wants the shafts white and the sun on the rock warm, and the river's warm sun, `#ffe4bd`, made its shafts read orange against the cave's blue air; a look, not a law, and the rock the shafts land on keeps the sun's colour).
It shares the spots' half-resolution target and depth-aware upsample; nothing in view, nothing runs.
A `sun.bin` that does not load costs the shafts alone, said once in the console: the maps and the field carry the sun behind the shelters either way, so the live sun stays off there whenever the drawn bake has a `sun` header (`TreeLook.bakedSunCarried`).
The dev server serves only the store files it knows by name (`STORE_FILES`, src/server/formations.ts, built from the bake's own file-name constants); on 2026-12-02 `sun.bin` was missing from it, the editor got its own page back, and the whole bake went undrawn in the editor alone while the statically served game drew it.

**What it does not do.** The live sun's shadow is gone behind a shelter while the bake is drawn, so the ball and the plants cast no sun shadow there: they are lit by the probe field, which carries the baked sun at the field's spacing (soft, never a crisp shaft edge on the ball).
The shafts carry single scattering only; the light the air scatters onto the walls is in the lightmaps (`AirLight`).
The haze is isotropic: real fog scatters forward, which would make a shaft brighter seen toward the sun and dimmer from the side; the side view is the game's, so that would mostly dim them.

**Measured** (`tools/blender/test_sun_bake.py`, 2026-12-01 and -02): a sun of 1 bakes 1.0000 / π on a white plane, as three's directional light of 1 puts 1 on it; under a 1 m hole in a roof, in air at 0.2 /m filling the room, the air keeps 0.787 of the sun 1 m down and 0.353 5 m down (the ratio exp(-0.8) exactly), and none beside the hole or outside the shelter; a face looking down into 4 m of evenly lit air at 0.3 /m takes 0.2093 of the sun (single scattering's textbook integral: 0.2080), and one a metre over it in unlit fog 0.1251 (0.1217, the grid's top cell reaching 0.1 m over the slab); under a roof between a face and the lit air, none; 3 m beside the room's shaft the floor takes 0.000341 (the sum over every lit cell: 0.000343), and the air above it lets 0.289 of the sun through (6.25 m of 0.2 /m); a POSITION and a NORMAL bake at 32 adaptive samples place and face every texel right.

## Fireflies (removed)

Fireflies were removed from the game on 2026-11-26: the swarms (a point light with `fireflies`), their motes, their follow and notice behaviour, their light pool and firefly paths are gone from the format, the editor and the renderer, and old levels have them folded out at load.
What they were and what was learnt building them is in the git history of this file and of `render3d/fireflies.ts` before that date.
One lesson outlives them: anything that carries the ball's velocity into a render-side creature's flight couples it to the swing, which was played and rejected.

## Glowing props (removed)

From 2026-09-24 to 2026-09-29 the river's moss props glowed: a mesh geometry object authoring `emissive` had every material of its loaded prop swapped for a copy (`render3d/propGlow.ts`) that emitted the authored colour masked by the luminance of the prop's own base colour, stretched over the map's 5th to 95th percentile and read a few mip levels coarse, so the moss glowed in clumps rather than as green paint.
It went with the geometry objects: the mask was a shader patch, which glTF cannot carry, so the moss came into `river.blend` with its plain materials and does not glow.
A glow re-authored in Blender is an emissive material (an emission map where the moss should glow), and a light object in the moss's body is still what makes it light the rock around it.

## Emission-only bloom (removed)

Removed on 2026-11-14 after the player reported a drop from 144 Hz to about
30 fps near the cave entrance and confirmed that disabling bloom restored
performance. The pass rendered the visible scene again when an emissive object
entered view, then blurred and composited its emission. Material emission and
the glow flora's shader remain; there is no bloom extraction, blur or composite.

## Painted light (removed)

From 2026-09-17 to 2026-09-24 every lit material wore `render3d/paint.ts`, a shader patch that cut the light into bands, gave roughness a floor of 0.42, sampled the reflected environment no sharper than 0.45 with its sun soft-clipped out, and took the sun's highlight away.
It was removed on 2026-09-24 because painterly is no longer the look: every material is now three's plain physically-based shading, and `?paint=0` is gone with it.
The one thing it guarded that is worth remembering is the sticker: a directional sun's highlight, or a sharp reflection of the HDRI's sun, sits where the view puts it rather than where the ball's rotation does, so on the rolling ball it can read as a fixed patch.
Judge that by playing on a real GPU, not off a headless still.

## Surfaces

The surfaces here are what the GAME wears: the ball and chain's (`painted steel`), a conveyor band's (`BeltLook.texture`), and the flat fill of a shape's debug geometry.
A level's own surfaces are its formations' and its models' ([formations](formations.md), [blender-models](blender-models.md)); until 2026-11-26 they were materials in its Blender scene (see [blender-scenes](blender-scenes.md), retired), and since 2026-09-29 the authored manifest holds only `painted steel`; the rest of this section is still how either kind resolves, whichever sets are in it.

A surface comes from one of two places and a level cannot tell which, because both are keyed into **one namespace** that `surfaceFor` looks up authored-first:

- **Generated** (`TEXTURE_SETS`), keyed by the `MATERIALS` names the format already has, so naming the stuff a thing is made of is all it takes to get a sensible surface - a belt's `texture` takes a material name as readily as an authored set's. The maps are a **painted patch field** (`paintField`, since 2026-09-17) → albedo, normal map and roughness map from the same field: `cells` x `cells` irregular patches on a wrapped jittered lattice, each patch one tone with a gentle gradient across it and a little low-frequency drift crossing them, a dark seam drawn between patches in the albedo, and the normal built from each patch's own tilt so the patches are facets meeting at an angle with no rim. One field driving all three is what makes them agree - a dark patch is also a dip and also a rougher spot, as it is on the real material - for a few hundred bytes of code and no download. The normal is deliberately not the height's finite difference: the height steps at every seam, and a step differenced is a bevel under the normal map, lit on one side and dark on the other, which made the first version's wood read as chocolate tiles rather than paint. Before this the field was fractal value noise, and noise at four octaves is grain - exactly what the authored sets are baked to remove (see [**Painted surfaces**](asset-store.md)).
- **Authored** (`TEXTURE_ASSETS`), a real PBR set: **base, normal, roughness, metallic, ambient occlusion and emission**, each optional, each a `.webp` fetched from the release store and pinned by `sha256` exactly as a prop is. Channels are three.js's, which are glTF's: albedo and emission in sRGB (they are pictures) and everything else linear, roughness read from green, metallic from blue, AO from red and from the same UV set as everything else (there is only one).

That the two share a namespace is the point of the arrangement: replacing a generated surface with an authored one is **adding a manifest entry under the material's own name**, and every level already naming that material picks it up with no edit at all. An unknown name still lands on a generated surface, so a hand-edited level naming a texture this build does not have looks ordinary rather than invisible.

A **scalar map's channel is not a detail**: roughness, metallic and AO are one number per texel, three.js reads them from green, blue and red respectively, and texture libraries commonly ship the number in red alone. Handing three.js the file as it arrives therefore samples an empty channel and reads 0 - and roughness 0 is a mirror, which looks exactly like the texture not being applied rather than like a channel mistake (`factory_brick`'s roughness shipped this way and was invisible until its channel means were measured). `assets:optimize-texture` flattens every scalar map to grey, and `cli assets` measures the shipped files' channel means to say it happened; a normal map is never flattened, its channels being a vector.

**An emission map is where a surface glows**, as against how much - lit windows in a dark wall, cracks in cooling slag, a strip along a machine, none of which a flat emissive colour can say at all.
It is a picture like the albedo, so it is sRGB and encoded lossy; three.js multiplies it by the material's emissive colour, which means the default black renders the map as *nothing at all* and looks exactly like the map having failed to load.
So a surface carrying one is given a white emissive unless the request names a tint. What it does NOT do is light the room: emission is appearance, and what lights is a light object in the same body (see **Light and air**).

A surface request may also **borrow another set's** emission map (`SurfaceRequest.emissiveTexture`; nothing in a level asks for one since the geometry objects went), which is how a brick wall gets lit windows without the brick becoming a different surface: the base stays whatever it was and only the emission slot comes from elsewhere, tiled by the capture size of the set it is *in* at this shape's `tileScale`, so life size means the same thing for both pictures.
Two rules hold it together.
The emission slot has exactly **one owner** (`dressEmissive`) rather than being written by the general dressing as well - two async paths writing one slot is a race whose winner is whichever image arrived first.
And an unknown key resolves to **no map** rather than to a fallback surface's, which is the one place the texture resolution rules deliberately differ from `texture`'s: an ordinary wall is a fine answer for a missing surface, and a borrowed glow the author never asked for is not.

Authored surfaces are also **not tinted by the body's fill colour**, and that exception is why the tint exists at all: it carries the flat renderer's "colour IS appearance" onto generated noise, which has no colour of its own to defend. A photographed brick does, and multiplying it by the grey somebody typed to mean "this is a wall" makes it darker, flatter and less saturated - the opposite of what the photograph was added for.

An authored set is **drawn in its generated fallback until its images arrive** and then swapped into the same material object, so a level dressed in real textures is never a scene of white boxes on a slow connection, and a map that fails to load leaves that one slot generated rather than the surface missing. `roughness`, `metalness`, `normalScale` and `aoIntensity` on the set are multipliers over whatever the maps say - and with no map, they *are* the value, which is why a set with no metallic map defaults to metalness 0 rather than three's 1.

**Tiling is a length in the manifest and a multiple in the level.** The extruder writes its UVs in **metres** (`extrude.ts`), so one repeat covers a world distance rather than a fraction of a face: two walls of the same stuff show the same brick and only the count differs, whether they are 0.4 m or 40 m long.

Which distance is a **fact about the texture**, and lives once, in the manifest: `TextureAsset.tile` is the size the surface was captured over in metres (Poly Haven publishes it per asset - `factory_brick` is 1.5 m). A belt then says only how large it wants it, as a **dimensionless multiple** of that: `tileScale`, 1 (and absent) being life size, 2 twice as large. `tileMetres(name, scale)` is the one multiply, and the editor readout, the material and `cli render3d` all take their answer from it.

Authoring the multiple rather than the metres is what makes `1` mean the same thing everywhere and keeps meaning it after a texture is swapped for one captured at a different size - where an absolute value in every level would silently become wrong. It is also why `tileScale` is one of the two fields `scaleObject` must NOT touch (with `scale`): a dimensionless number scaled on the way in and back out again is the identity, so the round-trip case cannot see the mistake and `cli render3d` asserts the non-scaling directly instead.

**Where the pattern starts** is the other half, and it is a length: a surface request's `offsetX` / `offsetY` shift the texture in level coordinates (+x right, +y down), in metres, measured in world distance rather than in repeats, so it means the same thing at any `tileScale`.
Until 2026-09-29 a geometry object authored it (`tileOffsetX` / `tileOffsetY`), to line a course of bricks up with the edge of its wall; nothing in a level authors it now.

`applyTiling` is the one place both land on a texture (`uv * repeat + offset`), and the y sign is the extruder's negation into three's frame showing through - u shifts back where v shifts forward.

**A side wall's texture has to stand up the way the cap's does**, and which of the wall's two axes is `u` is what says so.
A wall has one axis along the edge it was extruded from and one through the depth, and a texture's own `u` is horizontal - so handing `u` to the along-edge distance on a **vertical** edge maps the picture's horizontal onto world-vertical and lays every brick on its end.
That is the left and right returns of every wall, pillar and doorway in a level, which is most of what an author sees of a solid that is not face on.
`generateSideWallUV` picks by the edge's own direction instead: a horizontal-ish edge gets `u` along the edge and `v` through the depth, a vertical-ish one gets them the other way round.
Three's own `WorldUVGenerator` branches for exactly this reason and gets the other half wrong - it reads `u` straight off whichever of x and y varies more, so a 45° wall is tiled by its projected extent and its texture is squashed by `1/sqrt(2)` - which is why the distance is still measured **along** the edge here, and a repeat is a metre of surface travelled at any angle.

Both axes are anchored in the body's own frame rather than at whichever corner the quad starts from: the along-edge run stands in for world x or world y, and the depth reads zero on the **gameplay plane** (`metreUVs` takes the offset `extrudeOutline` is about to translate by).
So a course of bricks crossing from a cap onto a return does not jump, a `tileOffset` means the same thing on both, and re-authoring a wall's `depth` does not slide the texture on its returns.
`cli render3d` asserts all three - upright, continuous, and measured along a diagonal rather than across it - because none of it is visible to anything else here: the solid is the authored size, wound the right way and lit correctly whichever way its texture is turned.

**A CHAMFER IS THE CAP, UNROLLED**, and the depth mapping above is not the rim's.
Three lays a bevel out as a quarter-round, so the ring nearest the cap covers most of the arc while advancing almost nothing through z: measured by depth, that band was compressed to 37% of its own surface and the band past it to 90%, which drew the rim of every bevelled solid as two mismatched stripes smeared round the edge of it - `levels/ball.json`'s rocks were half chamfer by depth (a 0.5 m rock bevelled to the extruder's quarter-depth ceiling either side), so it is most of what is on screen for them.
So the rim is rolled flat into the cap's plane instead: a point is carried outward along its own bevel offset by the arc it has swept less the distance that sweep covered in the plane, `bevel * (phi - sin phi)`, and then wears the cap's own world x/y rule.
That is an **isometry** - the flattened point moves at exactly the rate the surface does, in every direction - so the rim neither stretches nor bands, and the correction is exactly zero at the cap ring, whose vertices ARE the cap's: the two meet with no seam at all.
What is left over lands where the chamfer meets the straight wall, which is the silhouette, and that is where it belongs - the camera looks along the depth axis, so the rim is seen nearly face on and foreshortens to nothing at its outer edge, where a break is a break in the pixels the solid was about to end in anyway. Anchoring the other way round, continuing the wall's depth mapping inward, puts the same break in the middle of the rim in full view.
The one residue is the **corner**: the outward direction there is the bisector, which is longer than the edge normal by `1/cos` of the turn, so the unroll over-travels by that much at the outer end of a corner's rim - nothing on the near-collinear vertices a rock outline is made of, 1.41x at a right angle. An exact corner would want the elliptic arc length along the bisector, which has no closed form.
`cli render3d` asserts both halves (`extrude: a chamfer …`), and both are red against the depth mapping.

The resolved size and offset are part of the material cache key, because `repeat` and `offset` live on the *texture* rather than the material: two tilings are two `Texture.clone`s sharing one uploaded image.

**A conveyor belt is the one surface whose tiling is adjusted and whose pattern moves** ([conveyors](conveyors.md#rendering)).
Its band is its own ring of geometry with `u` in metres of ARC LENGTH along the running surface, and the repeat `tileMetres` gives is stretched or squeezed to the nearest length that goes round the loop a whole number of times (`beltTextureTile`), so the loop closes on the pattern with no seam; the material is the ordinary cached one, untouched.
The motion is written into the ring's own UV buffer, never into a map's `offset`: the material and its maps are shared by everything wearing that surface, and an authored set's maps are swapped into the shared material when they arrive, so an offset set on one belt would move every wall of the same stuff, or be lost when the images landed.

`cli render3d` asserts the resolution rule directly (`surfaces: …`) - authored beats generated, a material name still resolves to its own surface, an unknown name falls back, and each side's tile is its own - because it is pure arithmetic over the two manifests, and because getting the precedence backwards is invisible: every level goes on wearing perfectly presentable noise while the downloaded maps sit unused.
