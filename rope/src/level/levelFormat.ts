import type { MushroomParameters } from "./mushroom";
// Canonical, hand-editable level format — the single source of truth for the
// level schema, shared by the runtime loaders (`Level`, `BallLevel`) and the
// level editor. `levelData.ts` is auto-generated from a Godot scene and stays
// untouched; it is written in the RETIRED flat form below, which
// `normalizeLevelData` folds into this one at load.
//
// Geometry is authored in Godot/scene pixels (as in the generated data); the
// simulation runs in metres. `scaleLevelData(data, PX)` converts on load and
// `scaleLevelData(data, PIXELS_PER_METER)` converts back for saving to disk.
//
// THE SHAPE OF A LEVEL. A level is a list of BODIES, and a body is a list of
// SCENE OBJECTS: a collision shape, a light source, or a chain anchor.
// Everything a body has that is one-per-body — what it collides as, what colour
// it is, how much a current in it pushes — lives on the body; everything a body
// may have several of lives on its objects.
//
// That is a change of shape rather than of vocabulary, and it is worth saying
// what it replaced, because three separate mechanisms collapse into it:
//
// - A compound body was a `group` STRING TAG on several flat entries, matched by
//   name at load. Now it is what it always meant: one body with several
//   collision objects. Nothing has to agree about a tag, and the properties a
//   body has exactly one of cannot be authored several times and then quietly
//   collapsed onto the first member's (`syncGroupProps` is gone with it).
// - DECORATION was `collision: false` on a body-shaped entry - a shape that had
//   to carry, and then ignore, every physics field. Then it was a body with a
//   geometry object and no collision object. Now it is not in the level at all:
//   what a level LOOKS like is its Blender scene (`scene`, docs/blender-scenes.md)
//   and the level holds what the game simulates and lights.
// - A LIGHT was its own top-level list with no parent, so it could not ride
//   anything, and a lamp was TWO authored objects at the same point that nothing
//   kept in step. That gap was patched by deriving a light from a glowing shape,
//   with seven fields on the visual describing a light in disguise. All of it is
//   gone: a light is an object, it sits in the body its fitting is in, and it
//   rides that body's pose because it is inside it.
//
// UNITS. Lengths are scene pixels on disk and metres in the sim, and
// `scaleLevelData` converts them. Angles, the uniform `scale`, `tileScale` and
// a light's `intensity` are NOT lengths and pass through untouched. Getting that
// wrong is silent: the scalers rebuild objects field by field, so a field they
// do not enumerate is dropped on the next save rather than reported — hence the
// round-trip cases in `cli render3d`, which are what actually hold them to their
// lists.

// Body kinds a level can contain:
// - static:      immovable geometry the rope wraps and bodies collide with.
// - killzone:    an Area2D that resets the level when the avatar enters it.
// - rigid:       a dynamic RigidBody2D (gravity + collisions), authored in place.
// - force:       an Area2D that accelerates every body inside it along the
//                area's own rotation (a river current, wind, an updraft).
// - water:       an Area2D that DRAGS every body inside it toward a current
//                running along the area's own rotation (a sewer channel, a
//                sluice, a falling stream). A force area pushes and has no
//                terminal speed; water has a speed it carries things at, and
//                being slowed to it and being pushed by it are the same act.
//                See `WaterArea`.
// - finish:      an Area2D that FINISHES the level when the avatar enters it -
//                the line at the end of the course (see `FinishLine`,
//                `BallLevel.completedFrame` and docs/levels.md). The mirror of
//                `killzone`, down to the overlap test it is decided by: the
//                same volume, entered, with the opposite meaning.
//
// Hook-only scenery is not among them, and used to be (`anchor`): a body
// nothing but the hook can find is now the `passable` flag below, for the reason
// that retired the `impermeable` kind and one more. A kind is what a body IS, so
// hook-only could only ever be immovable scenery - and the thing levels want it
// for is a background leaf on a sprung stem, which is a `rigid` body. A flag
// composes with every kind; a kind excludes every other.
//
// A TRAMPOLINE is not among them either, for the same reason and with the same
// answer: it is the `bounce`/`launch` pair below, so a pad can be static scenery,
// a bouncy crate that still falls, or a paddle on a bearing that swats what it
// hits, rather than one of the three at the cost of the other two.
//
// Hook-proof (`impermeable`) is deliberately NOT among them - it is a per-object
// flag below. It was a kind while it could only ever be static scene geometry,
// and that cost the two things a level actually wants: a hook-proof crate that
// still falls and is hauled about (nothing can be `rigid` and `impermeable` at
// once when both are kinds), and a compound wall with one attachable ledge and
// hook-proof faces everywhere else.
//
// A body with NO collision object has no physics at all, so its kind is not
// consulted. It is still written (and defaults to `static`), because a shape may
// be switched back and forth while a level is authored and silently losing the
// kind on the way through would be a field that forgets.
import { dmath } from "../engine/dmath";
import { LAYER_HOOK, LAYER_PLAYER, LAYER_ROPE, MASK_ALL } from "../engine/body";
import { compileLevel, isLevelTree, migrateToTree, scaleTree, upgradeTree, type LevelNode, type LevelTree } from "./nodes";
import { DEFAULT_BERRY_FRACTIONS, type StarberrySettings } from "./starberry";

export type BodyKind = "static" | "killzone" | "rigid" | "force" | "water" | "finish";

// Which of them are REGIONS: built as an `Area2D`, made of nothing, in nothing's
// way, and known by what happens to whatever is inside them rather than by a
// surface.
//
// One predicate rather than the four-way `||` it replaces, because the editor
// asks this question three times over (friction, mass and whether a piece may
// be welded into a compound body) and a kind missing from one of those lists is
// a region that quietly authors a density, or a wall that can be welded to a
// killzone. `finish` was the fourth region and it is the reason this exists.
export function isAreaKind(kind: BodyKind): boolean {
  return kind === "killzone" || kind === "force" || kind === "water" || kind === "finish";
}

// The collision categories a LEVEL may name (`CollisionObjectData.passes`).
//
// Only the three a piece of scenery can meaningfully stand out of the way of.
// `LAYER_SCENERY` and `LAYER_ANCHOR` are not authorable: a piece that collided
// with no scenery would be a piece that falls through the floor, which is what
// `passable` on the BODY already says and says better, and a piece is never in
// the way of hook-only scenery in the first place. Keeping them out means the
// mask a level can write is always a mask that leaves the level standing.
export type CollisionCategoryName = "player" | "hook" | "chain";

export const COLLISION_CATEGORY_BITS: Record<CollisionCategoryName, number> = {
  player: LAYER_PLAYER,
  hook: LAYER_HOOK,
  chain: LAYER_ROPE,
};

// The order the inspector offers them in and the order a level file lists them
// in - one order, so a mask that has been round-tripped through the editor
// diffs against the file it came from.
export const COLLISION_CATEGORIES: readonly CollisionCategoryName[] = [
  "player",
  "hook",
  "chain",
];

// The authored list as the shape's mask: everything, minus what passes through.
// An unknown name in a hand-edited file is ignored rather than fatal - it can
// only ever mean "collides with one more thing than intended", which is the
// direction a level survives.
export function maskFromPasses(passes: readonly string[] | undefined): number {
  let mask = MASK_ALL;
  for (const name of passes ?? []) {
    const bit = COLLISION_CATEGORY_BITS[name as CollisionCategoryName];
    if (bit !== undefined) mask &= ~bit;
  }
  return mask;
}

// ...and back, for the editor and the writer: the categories this mask has
// dropped, in the fixed order above so a level file's diff is stable.
export function passesFromMask(mask: number): CollisionCategoryName[] {
  return COLLISION_CATEGORIES.filter((name) => (mask & COLLISION_CATEGORY_BITS[name]) === 0);
}

// How a moving body spends a traverse of an OPEN route (see
// `LevelBodyData.moveEase`). The trip takes the same time under all of them -
// an ease redistributes it - so `moveSpeed` stays the average whichever is
// picked.
//
// What separates them is what happens AT THE ENDS, where the body turns round.
// A traverse's return leg is the outward one mirrored in time, so the speed the
// body arrives at an end with is the speed it leaves at: an ease whose rate
// falls to zero there turns round smoothly and one that does not reverses
// outright, which is a step in velocity and reads as a jolt (and is thrown at
// whatever is riding it, contact velocities being real here).
//
//   linear   constant speed, a hard reversal at both ends - a machine
//   sine     eases out of both ends and turns round smoothly - a lift, a swing
//   easeIn   leaves gently and hits the far end at full speed - a lunge out
//   easeOut  leaves at full speed and settles into the far end - an arrival
//
// `easeIn` and `easeOut` are the same curve mirrored, and the pair is offered
// rather than one of them because the ROUTE has a near end and a far end: which
// of the two turns hard is the thing being chosen.
export type MoveEase = "linear" | "sine" | "easeIn" | "easeOut";

// The same four as a list, for the editor's picker - so a new one is offered by
// existing rather than by being added to a second place.
export const MOVE_EASES: readonly MoveEase[] = ["linear", "sine", "easeIn", "easeOut"];

// What a body does when it reaches the end of an OPEN route (see
// `LevelBodyData.moveMode`), and the one field that decides what a route means.
//
//   backAndForth  travelled there and back for ever - a lift, a shuttle. The
//                 ease belongs to this one: the return leg is the outward one
//                 mirrored in time, so the ends are where the body turns round.
//   loop          the last node runs back to the first and the body goes ROUND
//                 in one direction for ever - a trolley on a circuit. There are
//                 no ends, so there is nothing to ease at and nothing to turn
//                 round from.
//   repeat        travelled start to end, then TELEPORTED back to the start and
//                 travelled again - a conveyor's carrier, a wave of traffic. The
//                 jump is the point of it rather than a flaw in it: the route
//                 need not close, so a run that only makes sense in one
//                 direction can be repeated without a return leg and without the
//                 body having to fly back through the level to do it.
//
// `loop` is the retired `moveClosed: true` and `backAndForth` is the retired
// `moveClosed: false`; `scaleLevelData` folds the flag into this at the one gate
// (see there), so a level authored before the field keeps exactly the motion it
// had.
export type MoveMode = "backAndForth" | "loop" | "repeat";

// The three as a list, for the editor's picker - so a new one is offered by
// existing rather than by being added to a second place.
export const MOVE_MODES: readonly MoveMode[] = ["backAndForth", "loop", "repeat"];

// Does this mode close the route - does the last node run back to the first?
// One predicate, because the flatten, the arc length, the editor's dashed line
// and its insert midpoints all have to agree about whether the closing leg
// exists, and "mode === loop" spelled out in five places is five chances to
// disagree.
export function moveModeCloses(mode: MoveMode): boolean {
  return mode === "loop";
}

// ...and does it have ENDS to ease at? `backAndForth` turns round at both, and
// `repeat` arrives at one and departs the other, so both read the ease; a lap
// has neither and would be a body that slows down at an arbitrary point of a
// circle with nothing there.
export function moveModeEases(mode: MoveMode): boolean {
  return mode !== "loop";
}

// The fastest a body travelling at an average `moveSpeed` actually goes, as a
// multiple of it. It is what a `linear` route runs at flat, and an ease trades
// the middle of the trip against the ends: `sine` peaks in the middle at π/2,
// and either one-sided ease spends the whole trip accelerating or decelerating
// and so peaks at twice the average. The number the editor's surface-speed
// readout is built on, and the reason it is here rather than in that readout.
export function movePeakFactor(ease: MoveEase, mode: MoveMode): number {
  if (!moveModeEases(mode)) return 1;
  if (ease === "sine") return Math.PI / 2;
  if (ease === "easeIn" || ease === "easeOut") return 2;
  return 1;
}

// One node of a body's travel route (see `LevelBodyData.moveNodes`): a point the
// body passes through, the cubic Bezier tangent handles that shape the two legs
// meeting at it, and the keys it carries.
//
// The same node the camera path has (`CameraPathVert`), down to the field names,
// because it is the same object - an authored curve with a direction, an arc
// length and per-node keyframes - and both are flattened, indexed and read by
// the one module (`lib/path.ts`, `lib/keyframes.ts`).
//
// `x`/`y` are in the BODY's own authored frame, so the route rides its body:
// turning the body turns the route and moving it in the editor carries the route
// along with no gesture knowing the field exists. NODE ZERO IS THE BODY, pinned
// at (0, 0) - it is written out anyway rather than being implied, because it
// carries handles and keys of its own and a node with nowhere to put them is a
// corner the author cannot round.
//
// The handles are OFFSETS from (x, y), in the same frame, and both are optional:
// a leg whose two facing handles are both absent is a straight one, so a route
// authored as a plain polyline stores nothing extra and flattens to exactly its
// own nodes - which is what every route drawn before handles existed is, and why
// adding them changed no level on disk. `in` points back toward the previous
// node and `out` toward the next, the way every pen tool states them, so a
// smooth node is one whose two handles are opposite: `in = -out`.
export interface MoveNodeData {
  x: number;
  y: number;
  inX?: number;
  inY?: number;
  outX?: number;
  outY?: number;
  // KEYS. A node that carries one is a keyframe for THAT field only and a node
  // that carries none is transparent to it; between two keyed nodes the value is
  // smoothstepped by arc length, before the first and past the last it holds,
  // and a field no node keys at all is the body's own (see `lib/keyframes.ts`).
  //
  // `rot` is an angle OFFSET in radians from the pose the body was drawn at, so
  // a minecart keyed -0.3 at the top of a drop and +0.3 at the bottom noses over
  // the lip and levels out again. An angle, so it crosses `scaleLevelData`
  // untouched - the split `swingAmp` already makes. It composes with `moveAlign`
  // (the route's own slope) by addition, which is what makes it a correction to
  // the track rather than a replacement for it.
  //
  // `speed` is how fast the body travels THERE, in pixels/s on disk and metres/s
  // once scaled, overriding `moveSpeed` for the stretch it governs - a cart that
  // runs away downhill and labours up the far side. It is a length per second
  // and converts. Keying it makes the trip time an INTEGRAL of 1/speed along the
  // route rather than a division, which is what `MoveRoute`'s time table is (see
  // `level/movers.ts`); a route that keys none of them keeps exactly the
  // arithmetic it had. A key of zero or less is floored rather than obeyed: a
  // body that stops for ever on a route is a body standing still, which is the
  // plain static that is cheaper to build.
  rot?: number;
  speed?: number;
}

// The retired kind, as levels on disk (and the generated `levelData.ts`) still
// carry it. `normalizeLevelData` folds it into `static` + `impermeable: true`
// at load, so nothing past that line ever sees it.
export const LEGACY_IMPERMEABLE = "impermeable";

// A shape as authored on disk. `poly` is a **simple** vertex loop in the
// object's own local frame, centred on its area centroid or not as the author
// left it - the loader re-centres every piece it cuts a loop into and puts the
// removed offset back on that piece's position (`makePieces`), since a body's
// origin is its centre of mass everywhere in the engine, so where the outline
// sits in its own frame is the editor's business and not the sim's. A rect stays
// its own kind rather than being written as a four-vertex poly: every recorded
// replay was simulated through the rect-specific collision routines.
//
// `curve` is the fourth: a cubic Bezier node list with a WIDTH, which is the
// bar - a rail, a pipe, a handle - that no box or loop of vertices can state
// without an author placing the boxes by hand. It is stroked at load
// (`lib/stroke.ts`) into the convex pieces that tile it, the same way a concave
// polygon is cut into the pieces that tile it, so nothing downstream of the
// build knows it was ever a curve; and a rail's centreline IS its curve rather
// than something derived from a shape's proportions (see `lib/rail.ts`).
// `tip` TAPERS it: the bar is `width` wide at its first node and `tip` wide at
// its last, linearly in arc length between - a root (`CollisionObjectData.root`)
// narrowing to its tip. Absent is the constant bar every curve authored before
// it is. A rail rides a constant half-width, so a tapered curve is never one.
//
// Simple and not convex, which is the one place the two halves of the project
// disagree about what a polygon is, and deliberately: the ENGINE's polygon is
// convex without exception (a reflex vertex is unwrappable, see "Convex-only
// polygons; compound bodies" in docs/game-design.md), while a LEVEL authors the
// outline the geometry actually has - an L-shaped ledge, a notched pillar, a
// cave mouth. `makeShapes` cuts a concave outline into the convex pieces that
// tile it as the object is built, so the file keeps the author's shape and the
// solver still only ever sees convex ones. A loop that crosses itself is not a
// shape either way and fails the build.
//
// The exception is a CAMERA REGION, whose polygon must stay convex: a region is
// tested by its face half-planes and grown into a buffer zone by offsetting
// them (`pointInRegion`, `pathOutlineGrown`), neither of which has a concave
// answer, and a region is not built into pieces that could carry one. The editor
// holds a camera-layer polygon convex for that reason.
//
// `belt` is the fifth: a CONVEYOR, a band `thickness` deep wrapped round the
// outside of two or more WHEELS, whose surface runs round the loop
// (`lib/belt.ts`, docs/conveyors.md). Each wheel is a centre in the object's
// frame and the wheel's own radius `r`; the band lies on it, so the running
// surface round wheel i is at `r + thickness`, and the loop is the convex hull
// of those discs, every wheel on it. `wheels[0]` is at (0, 0), the object's own
// origin, so placing the object places the belt (the argument `moveNodes`
// makes for node zero), and is written out anyway because it carries a radius.
// `thickness` is the band's depth IN THE PLANE, a length, > 0. `speed`
// is ONE SIGNED NUMBER - px/s on disk, m/s in the sim - and its sign is the
// direction, as `spinPeriod`'s is: positive turns the loop clockwise on
// screen. It builds one disc per wheel and one thin quad per run, nothing
// between the wheels, on a STATIC body that does not move; anything else fails
// the build.
//
// A belt also carries its BAND's look, because the band is drawn by the game
// rather than by the level's Blender scene: its surface runs round the loop at
// `speed`, which a mesh cannot (`render3d/beltTread.ts`, docs/conveyors.md).
// See `BeltLook`.
export type ShapeData =
  | { kind: "rect"; w: number; h: number }
  | { kind: "circle"; r: number }
  | { kind: "poly"; verts: { x: number; y: number }[] }
  | { kind: "curve"; verts: CurveVertData[]; width: number; tip?: number }
  | ({ kind: "belt"; wheels: BeltWheelData[]; thickness: number; speed: number } & BeltLook);

// How a belt's band looks. `width` is how wide the band is across the pulleys,
// a length through z (absent = `DEFAULT_THICKNESS`); `texture` the surface it
// wears, a `TEXTURE_ASSETS`/`TEXTURE_SETS` key, whose pattern scrolls with the
// band - or the reserved `"color"`, a flat fill of `color` carrying a ring of
// cleats instead, since flat paint has nothing to be seen moving; `tileScale`
// how large it wears that texture, a multiple of the texture's own size and so
// not a length.
export interface BeltLook {
  width?: number;
  texture?: string;
  color?: string;
  tileScale?: number;
}

// One wheel of an authored BELT (`ShapeData`'s `belt`): its centre in the
// object's frame and the wheel's own radius, which the band lies on.
export interface BeltWheelData {
  x: number;
  y: number;
  r: number;
}

// One node of an authored CURVE (`ShapeData`'s `curve`): a point the bar passes
// through and the cubic tangent handles that shape the two legs meeting at it.
//
// The same node the camera path and a body's travel route have
// (`CameraPathVert`, `MoveNodeData`), down to the field names, because it is
// the same object and `lib/path.ts` is the one module that flattens any of
// them: the handles are OFFSETS from (x, y) in the shape's own local frame,
// `in` points back toward the previous node and `out` toward the next, and an
// edge whose two facing handles are both absent is a straight one. What a curve
// does NOT have is keys - a bar is a shape rather than a route, so there is
// nothing to key along it.
export interface CurveVertData {
  x: number;
  y: number;
  inX?: number;
  inY?: number;
  outX?: number;
  outY?: number;
}

// Default shape appearance: dark grey fill at 0.5 opacity (borders always draw
// fully opaque in the same colour). Applied when a body omits color/opacity.
export const DEFAULT_BODY_COLOR = "#555555";
export const DEFAULT_BODY_OPACITY = 0.5;
// What a root's bark is tinted (`render3d/rootMesh.ts`) when its body names no
// colour, and the colour the editor gives a body it grows a root in: a warm
// mid brown, which the bark texture darkens into its fissures.
export const DEFAULT_ROOT_COLOR = "#7a5a40";

// Surface friction of authored geometry: 0 = ice, 1 = rubber. 1 is the default
// and MUST stay so — it scales the contact-friction terms by exactly 1, which
// reproduces the historical constants bit-for-bit (recorded replays predate
// this field). Only authored ice changes behaviour.
export const DEFAULT_SURFACE_FRICTION = 1;

// How bouncy authored geometry is, and how hard it throws. Both are 0 by
// default and MUST stay so - a surface that cancels an approach outright is
// what every level authored before these fields has, and what the contact solve
// did before it could be told otherwise.
//
// `bounce` is the coefficient of restitution: 0 is a dead floor, 1 a perfect
// bounce, and what a body leaves with is proportional to what it arrived with.
// `launch` is the trampoline half - a floor under the outgoing speed, in scene
// pixels/s, that the surface pays whatever the arrival was worth. 900 px/s
// (→ 9 m/s) throws the ball a little over four metres up.
//
// See `CollisionObject2D.restitution` for how the two combine.
export const DEFAULT_BOUNCE = 0;
export const DEFAULT_LAUNCH = 0;
// Default strength of a new force area, in scene pixels/s² (→ 3 m/s², roughly a
// third of gravity: a current that carries but does not fling).
export const DEFAULT_FORCE_MAGNITUDE = 300;

// A new water area's current, in scene pixels/s (→ 2 m/s: a brisk walk, fast
// enough to be fought and slow enough to be swum against), and how hard it takes
// hold, in 1/s (a fifth of a second to two thirds of the current).
//
// The pair is deliberately one speed and one rate rather than two forces: the
// speed is the thing an author is choosing (how fast the water runs) and the
// rate only says how quickly it wins.
export const DEFAULT_WATER_FLOW = 200;
export const DEFAULT_WATER_DRAG = 5;

// ---------------------------------------------------------------------------
// Scene objects
// ---------------------------------------------------------------------------

// Where an object sits IN ITS BODY'S FRAME: a local offset and a local angle,
// both absent meaning the body's own origin and rotation.
//
// Local rather than world, which is the whole point of the body existing: a lamp
// authored at an offset from the crate it is bolted to swings with the crate,
// and there is no second placement anywhere that could disagree about where it
// is. It is what the retired mechanisms could not say — decoration and chain
// anchors both had to be authored in WORLD coordinates and converted at load,
// precisely because a `group` tag gave them no frame to be authored in.
//
// The body's ENGINE origin is still its combined centre of mass, which is what
// every rigid-body lever arm in this engine is measured from, and it moves as
// collision objects are added. That is exactly why the AUTHORED origin is a
// separate, authored thing: the file's frame stays put while the physics frame
// finds its own, and `buildLevelBodies` carries the difference. Authoring
// against the centre of mass directly is what would move every offset in a body
// whenever a piece was added to it.
//
// Lengths, so `x`/`y` convert between the file's pixels and the sim's metres;
// `rot` is radians and does not.
export interface ObjectPlacement {
  x?: number;
  y?: number;
  rot?: number;
  // The node this object was compiled from (`compileLevel`), so what draws it
  // can answer a pick with the node. Never read by the sim, never on disk.
  node?: string;
}

// A collision shape: what the body is made of, physically. It is the only object
// kind the simulation sees at all — a body with none of them never enters the
// `World`, carries no mass, and no physics path has to know it exists.
//
// That last clause is the design rather than a consequence. Decoration used to
// be kept out of the sim by a flag every physics query would have had to honour;
// an object that is never BUILT is excluded from everything by construction, and
// there is no call site left to remember.
export interface CollisionObjectData extends ObjectPlacement {
  type: "collision";
  shape: ShapeData;
  // Hook-proof: the grapple hook is destroyed on this surface and the ball's is
  // deflected, instead of either anchoring. It is solid either way - being
  // hook-proof is about the rope and nothing else - so the avatar stands on it,
  // bodies collide with it and the rope still wraps its corners.
  //
  // Per OBJECT, and unlike the body-level properties it deliberately does not
  // collapse: a compound wall whose one attachable ledge is a piece among
  // hook-proof faces is precisely what it is for, and which surface the hook
  // reached is a question about a shape rather than about a body.
  impermeable?: boolean;
  // Rope geometry, or not: `false` and every rope and chain passes straight
  // through this piece - nothing wraps its corners, nothing winds onto it, and
  // a chain tied to a sibling piece runs through it as if it were not there.
  // It stays solid for everything else: the avatar stands on it, bodies collide
  // with it, the hook still bites it. Absent = true, which is every piece
  // authored before the flag.
  //
  // Per OBJECT for the reason `impermeable` is, and the case it exists for is
  // one body of two pieces: a wheel whose rim the player turns and whose hub
  // winds a chain. They must be ONE body so they turn together, the chain must
  // wind on the hub and not the rim, and only the piece can say which is which
  // (`CollisionShape2D.wrappable`).
  //
  // RETIRED in favour of `passes` below, which says the same thing about the
  // chain that it says about the avatar and the hook. `normalizeLevelData`
  // folds `wrappable: false` into `passes: ["chain"]`; nothing downstream of
  // `scaleLevelData` reads this key.
  wrappable?: boolean;
  // What passes straight THROUGH this piece, by collision category. A piece
  // that names one is not in that thing's way at all: it is not swept into, not
  // depenetrated out of, it forms no contact, it is not raycast, it is not a
  // ledge to grab and it is not a corner to wrap. Absent - every piece authored
  // before masks existed - is a piece everything collides with.
  //
  // The case it exists for is the STOOL. Its seat is in the gameplay plane and
  // stops the avatar; its four legs are offset in z to either side of that
  // plane, so the avatar walks between them and the chain hangs past them - and
  // yet they stand on the floor, take the stool's weight and tip it over. Seat
  // and legs are one rigid body because a stool is one thing, so nothing but
  // the PIECE can say which of them is in the player's way.
  //
  // A list of what is EXCLUDED rather than of what is included, for the same
  // reason `wrappable` was a `false` and not a `true`: absent has to mean "the
  // ordinary case", and a positive list would silently drop whatever category
  // is added to the engine after a level was written. It is turned into the
  // shape's `mask` at build (`makePiece`), which is where the engine reads it.
  passes?: CollisionCategoryName[];
  // A RAIL: a thin bar the manacle clamps AROUND rather than bites into, and
  // then slides along under the chain's pull against the body's `friction` -
  // a zipline, a pipe, the handle of a hanging lantern. Solid for everything
  // else, exactly as a hook-proof piece is: the avatar stands on it, bodies
  // collide with it, other chains wrap its corners.
  //
  // Only a CURVE may be one, and that is the whole of where a rail's centreline
  // comes from: the cuff rides the authored curve (`lib/rail.ts`), which the
  // author drew and can see, and stops where its disc meets a piece of the same
  // body that is not part of that curve.
  //
  // On a CIRCLE it is a ROD: a rail that runs THROUGH the plane rather than
  // along it, which the plane cuts as that circle - a ladder's rung seen
  // end-on, a handle, a peg. The cuff closes round it centred on its axis and
  // turns freely about it (`lib/rod.ts`). Only a circle the cuff's bore can
  // close round is one (`ROD_MAX_RADIUS`); a thicker one is bitten as a face.
  //
  // Set on any other shape kind it is ignored - a bar is a curve with a
  // width, and the medial axis a box or a vertex loop used to be asked for was
  // a guess at one.
  //
  // Per OBJECT for the reason `impermeable` is, and the case it exists for is
  // a body of both: a lantern whose handles are rails and whose lid, bulb and
  // base are hook-proof. Hook-proof wins where both are set - a hook that
  // bounces off a piece never clamps it.
  rail?: boolean;
  // VISCOSITY: mud, tar, wet clay. The manacle bites this piece exactly as it
  // bites any face, but creeps through it in the direction of the chain's
  // pull at a rate set by how hard the chain pulls and by this number, and
  // drops out once its mouth has crept clear of the geometry (see
  // `lib/viscous.ts`). A hanging ball draws it slowly toward itself; a falling
  // ball caught on it drags it a long way before it is slowed to a hang.
  // Solid for everything else, exactly as a hook-proof piece is.
  //
  // Absent or 0 is an ordinary face. 1 is the reference mud the creep
  // constants are quoted for, and the number scales the load the law reads:
  // mud at 2 needs twice the pull for the same creep, at 0.5 half. A number
  // rather than a flag because how sticky the mud is IS the level design - a
  // ceiling that holds for two seconds and one that holds for ten are
  // different puzzles.
  //
  // Per OBJECT for the reason `impermeable` is: a stone wall with one mud
  // patch is one body. Hook-proof wins where both are set, and so does a rail
  // - a rail is clamped around, not bitten.
  viscosity?: number;
  // The SLIP FLOOR of a viscous piece, newtons: the mud holds the cuff dead
  // still under any pull up to it - static friction for mud - and above it
  // creeps by the viscosity's law for the whole pull, the floor taking
  // nothing off it (`creepSpeed`). A floor above the hanging ball's weight
  // (about 510 N) is mud you can hang from for ever that a hard catch still
  // drags the cuff through; below it the hang creeps exactly as without one.
  // Absent or 0 creeps under any pull at all. Read only where `viscosity` is
  // set.
  slipFloor?: number;
  // What this piece is made of and how thick it is through z - the dimension the
  // 2D view cannot show. Together they are the piece's mass: its area times
  // `thickness` times the material's density (`MATERIALS` in
  // `lib/shapeGeometry.ts`), so a 2 m × 0.4 m stone slab 20 cm thick weighs
  // 384 kg and a level author can check that against the real thing.
  //
  // A material NAME rather than a raw density, because naming the stuff is the
  // decision an author is making; the density is a fact about the material that
  // the level should not restate. An unknown name (a hand-edited file, or one
  // written by a build that had a material this one does not) loads as the
  // default rather than as a body of no mass.
  //
  // Absent = wood, 0.2 m: what every body authored before these fields is made
  // of, so an old level loads with exactly the masses it always had.
  //
  // Both are per OBJECT and not per body, which is the one property of a
  // compound body that deliberately does NOT collapse onto its first piece's: a
  // body made of a stone head on a wooden shaft is exactly the case, and its
  // mass, centre of mass and moment of inertia are all sums over the pieces
  // (`buildBodies.ts`), so each piece bringing its own material is what those
  // sums are for.
  material?: string;
  // Independent audio identity. "auto" uses collision behaviour, not density.
  soundMaterial?: string;
  // The piece's DENSITY, kg/m³, when it was typed rather than picked (Tris,
  // 2026-11-01: a material "should just allow you to set a preconfigured
  // density value"): a material is a preset density, and a density typed in
  // the editor makes the piece's material `custom` (`CUSTOM_MATERIAL`) with
  // the number here. Absent is the material's own (`pieceDensity`), so every
  // level written before it weighs exactly what it did. A volumetric density
  // in kg per cubic METRE, so `scaleLevelData` leaves it alone.
  density?: number;
  // Metres in the sim, scene pixels on disk like every other length.
  thickness?: number;
  // DEBUG GEOMETRY: whether this piece is drawn in 3D, and how. A level's look
  // is its Blender scene (docs/blender-scenes.md); what a collision piece is
  // drawn as is not the look, it is an instrument - the block-out of a level
  // that has no scene yet, a wall a dressed level has nothing over, an
  // invisible killzone made visible while it is tuned. Render-only: the sim
  // never reads it.
  //
  // Per OBJECT, because which pieces are worth seeing is a question about the
  // piece: one ledge in a dressed level is the one Blender has not caught up
  // with. Absent is a piece that draws nothing.
  debug?: DebugDrawData;
  // A ROOT branch (docs/roots.md): this piece is one branch of a root, a
  // tapered curve the game draws as a generated root of its own (`rootMesh.ts`)
  // rather than leaving to the level's Blender scene. Only a CURVE may be one;
  // set on any other shape kind it is ignored. Render and authoring only: what
  // the sim collides is the curve itself, tapered by `tip`, in whatever body it
  // is in - a root is hook-only because its body is `passable`, and springs
  // because its body is a sprung `pivot`, exactly as any body would.
  root?: RootBranchData;
}

// Where a root branch grows from (`CollisionObjectData.root`). A TRUNK is
// `{}`: it grows from its own first node. A BRANCH names the piece it grows out
// of - `parent`, an index into the same body's `objects`, which must be another
// root piece - and how far along that piece's centreline it sprouts, `at`, a
// fraction of the parent's arc length (0 its first node, 1 its last). Its own
// first node IS the junction: the editor keeps it on the parent's centreline
// at `at` (`rootEditing.ts`), so the file states the junction twice and the
// node is what everything downstream reads.
//
// A fraction rather than a length, so it scales by nothing and a parent
// reshaped by hand keeps its branches at the same place along it.
export interface RootBranchData {
  parent?: number;
  at?: number;
  bark?: import("./rootAppearance").RootBarkVariant;
  // Where the branch BENDS (docs/roots.md, "Bending roots"): each a point
  // along it, a fraction of its arc length as `at` is, where the stretch past
  // it is a body of its own hinged to the stretch before on a torsion spring.
  // A bend at 0 on a BRANCH hinges the whole branch where it grows out of its
  // parent; at 0 on a trunk it means nothing (the root's `springs` is that).
  // Absent or empty is a branch that is rigid along its whole length.
  bends?: RootBendData[];
}

// One bend of a root branch (`RootBranchData.bends`): where along the branch
// (0..1 of its arc length), how stiff its return spring is (`freq`, hertz;
// absent is `ROOT_BEND_FREQ`), and how quickly it settles (`damping`, the
// damping ratio, 0..1; absent is `ROOT_BEND_DAMPING`). A fraction and two
// rates, none of them a length. (A `limit`, a stop either way, was tried
// and removed 2026-11-01; a bend that still carries one ignores it.)
export interface RootBendData {
  at: number;
  freq?: number;
  damping?: number;
}

// A bend's spring when it names none: the root's own `ROOT_SPRING_FREQ` and a
// light damping, guesses to be PLAYED.
export const ROOT_BEND_FREQ = 2;
export const ROOT_BEND_DAMPING = 0.2;

// How a collision piece's debug geometry is drawn (`CollisionObjectData.debug`):
// its outline extruded `depth` through z, centred on the piece's plane, in a
// flat `color` at `opacity`.
//
// `on` is the one switch, and the rest are settings it keeps: a piece switched
// off and on again comes back as it was configured. Every setting falls back
// to what the piece already says - the body's `color`, fully opaque, the
// piece's own `thickness` - so `{ on: true }` is the piece drawn as itself.
export interface DebugDrawData {
  on: boolean;
  color?: string;
  // 0..1.
  opacity?: number;
  // Metres in the sim, scene pixels on disk, like `thickness`.
  depth?: number;
}

// A LIGHT: a torch on a wall, a shaft coming down through a grate, the glow off
// a pool of something. It is what an interior is lit by, and the reason it
// exists as an authored object at all is that one directional sun cannot be one:
// a sun is a light at infinity, so it reaches everything in the frame equally
// and a room lit by it is a room with no inside. The reference look is the
// opposite - a warm pool of light on the gameplay plane, and the geometry
// framing it falling away to black - and every part of that is a light with a
// POSITION and a REACH.
//
// It is an object IN A BODY rather than a top-level list, which is the whole of
// what changed about it: a light in the body its fitting is in rides that body's
// pose, so a lantern welded into a swinging crate swings with its light. A light
// with no visible source - a shaft down a grate, a fill - is a body containing
// nothing but this, which builds no engine body and simply sits where it was
// authored. Both are the same construction; one of them happens to have a lamp
// in it.
//
// Render-only, like the environment block: it has no collision, nothing wraps
// it, the sim never sees it, so a level plays identically with the 2D renderer
// or with no lights at all.
//
// UNITS. `z` and `range` are lengths and convert on load like the placement's
// `x`/`y`. `intensity` is NOT, and that is the one trap here: a point light's
// brightness is candela, which is an irradiance times a distance squared, so a
// field that converted with the rest would have to convert as the SQUARE of the
// factor. Rather than carry the one field in the file that scales differently
// from every other, `intensity` is defined against the SIM's metres and passes
// through untouched - the same treatment `viewportScale` and `tileScale` get for
// being dimensionless, for a different reason worth stating.
export interface LightObjectData extends ObjectPlacement {
  type: "light";
  // "point" throws in every direction - a torch, a brazier, a glowing pipe.
  // "spot" is a cone, which is what a shaft of daylight through a grate is, and
  // what puts a defined pool on the floor rather than a wash. Absent = point.
  //
  // A spot is also what a fitting on a wall wants, and for two reasons nothing
  // else here gives: it has a real DISTANCE, so `range` is a hard edge and the
  // light ends where the author says the room does, rather than a sphere
  // reaching back through the wall the lamp is bolted to; and its shadow is ONE
  // render of the scene where a point light's is a CUBE of six.
  kind?: "point" | "spot";
  // How far off the BODY's plane it sits, positive toward the camera - an offset
  // from the body's own `z`, exactly as `x` is an offset from the body's `x`.
  // Absent = a little in front of it (DEFAULT_LIGHT_Z), which is where a lamp on
  // a wall the player runs along actually is: at 0 it sits inside the wall's own
  // extrusion and lights the level from within its geometry.
  z?: number;
  // Absent = DEFAULT_LIGHT_COLOR, a warm flame.
  color?: string;
  // Candela, against the sim's metres. Absent = DEFAULT_LIGHT_INTENSITY.
  intensity?: number;
  // How far it reaches before it is cut to nothing. Absent =
  // DEFAULT_LIGHT_RANGE.
  //
  // This is the field that authors the LOOK, rather than `intensity`: falloff
  // is inverse-square, so past a couple of metres a brighter lamp is barely a
  // wider pool and the reach is what says where the lit part of the level ends.
  // It is also what makes the depth fade free - decoration 20 m behind the
  // plane and framing geometry in front of it are both outside a 6 m lamp, so
  // they go black without a single authored gradient.
  range?: number;
  // Spot only. `angle` is the cone's HALF-angle in degrees (dimensionless, so
  // unscaled); `penumbra` is how soft its edge is, 0 (hard) .. 1 (all falloff).
  angle?: number;
  penumbra?: number;
  // Spot only: the direction it points, in THIS OBJECT's own frame - x right, y
  // DOWN as everywhere else in this file, plus a z toward the camera. Not
  // normalised. Absent = straight down the level, which is what a grate overhead
  // does.
  //
  // The object's frame and not the world's, for the same reason the placement is
  // local: a lamp turned with the crate it is bolted to has to aim with it too,
  // and a direction authored in world space is a beam that swings off its own
  // fitting the moment the body turns. It composes through the object's own
  // `rot` as well, so aiming a lamp and turning it are the same act.
  dirX?: number;
  dirY?: number;
  dirZ?: number;
  // Whether the geometry between this light and a surface stops it. Absent =
  // false, and that default is a budget rather than a taste: a point light's
  // shadow is a CUBE map, six renders of the scene, where a spot's and the sun's
  // are one - so a corridor of eight shadow-casting torches costs forty-eight
  // shadow passes a frame. `LIGHT_SHADOW_BUDGET` caps how many are honoured (see
  // `render3d/lights.ts`); the rest still light the scene and simply do not
  // occlude, which is what a bounce off a wall does anyway.
  castShadow?: boolean;
  // Shadow-casting only: how close to the light a caster must be COUNTED FROM -
  // the shadow camera's near plane, a length like `range`, converted on load
  // the same way. Geometry nearer than this never enters the shadow map at all.
  //
  // It exists for the lamp whose fitting surrounds its own light: a lantern
  // with a point light inside it renders its OWN mesh into all six faces of the
  // shadow cube, which reads as acne on the fitting and the whole room dimmed
  // by the lantern's silhouette. Setting this just past the fitting's radius
  // takes the fitting out of the map - it casts nothing from ITS OWN light
  // while still casting from the sun and every other light, which
  // `castShadow: false` on the mesh could not say. Absent = the default near
  // plane (`LIGHT_SHADOW_NEAR`), sized for a lamp mounted clear of its fitting.
  shadowNear?: number;
  // Shadow-casting only: how soft the shadow's edge is, as the radius of the
  // PCF filter in SHADOW-MAP TEXELS - three's `shadow.radius`, the same knob
  // the sun's soft edge is (`environment.ts`). Not a length, so unscaled. A
  // spot's texel is a fixed angle seen from the lamp, so the same radius blurs
  // wider the further the shadow lands from the light, as a real lamp's
  // penumbra does. Absent = three's default of 1, a near-hard edge.
  shadowRadius?: number;
  // Flicker depth, 0 (steady) .. 1 (guttering), as a fraction of `intensity`.
  // Absent = 0.
  //
  // RENDER-ONLY and driven by the WALL CLOCK, exactly like the force areas'
  // drifting arrows: the sim is a fixed 60 Hz and deterministic, and a light
  // that read the frame counter would be a rendering detail with a path into a
  // replay. Nothing here can reach the simulation, which is what makes it safe
  // to make it as pretty as it wants to be.
  //
  // The LIGHT flickers and the emission does not: a material is shared and
  // cached between every geometry that asked for the same surface (`assets.ts`),
  // so what can move per lamp is the light. (A waking light's body is the one
  // exception: it wears its own copies, and their emission follows the wake -
  // see `wake` below.)
  flicker?: number;
  // Spot only. How visible the lit AIR inside the cone is, 0 (invisible, as
  // every spot authored before the field) .. 1. Absent = 0.
  //
  // The beam IS the spot, made visible: a cone of lit air along the spot's own
  // aim, as long as its `range` and as wide as its `angle`, softened at the
  // edge by its `penumbra`, in its colour, flickering with it - so a shaft of
  // daylight is one authored thing that cannot drift off its own light. It is
  // NOT occluded by geometry: a shaft that should stop at a floor is authored
  // with a `range` that stops there, and `castShadow` is what gives the pool on
  // the floor and the shadow of anything hanging in it. There is no switch for
  // it to look for.
  //
  // RENDER-ONLY and driven by the WALL CLOCK, like `flicker`: the rays drift
  // with a clock the renderer is handed, and nothing here reaches the sim.
  // Dimensionless, so `scaleLevelData` passes it through untouched.
  beam?: number;
  // Spot only. How thick the dust drifting in the beam is, 0 (none) .. 1.
  // Absent = 0. The motes live inside the cone whether or not `beam` is set, lit
  // in the light's colour and dimmer toward the cone's edge. Render-only and
  // wall-clock driven, like `beam`; dimensionless, so never scaled.
  dust?: number;
  // Point only. A WAKING light: dark until the ball comes within this distance
  // of it on the gameplay plane, then rising to `intensity`, and going dark
  // again once the ball has left. Absent (or 0) = a light that is always on,
  // which is every light authored before the field. A length like `range`,
  // converted on load the same way.
  //
  // The emission of every glowing geometry object in the same body follows the
  // light, so a mushroom's cap brightens with the light it throws; a shape with
  // no `emissive` in that body (the stalk) is left alone. RENDER-ONLY and driven
  // by the wall clock, like `flicker`: the renderer reads the ball's position
  // and writes nothing back, so no replay can diverge on it.
  //
  // Waking lights mount no light of their own. They share a small fixed POOL
  // (`GLOW_POOL` in `render3d/glow.ts`), handed each frame to the awake sources
  // NEAREST THE BALL, so the scene's light count never changes while a level is
  // played (a light coming and going would recompile every lit material on a
  // played frame). A level with more awake sources than the pool leaves the
  // furthest dark: the budget is spent by distance rather than by authored
  // order, which is the right order for a light that only matters near the
  // player. They cast no shadow (`castShadow` is ignored): a point light's
  // shadow is six renders, and a map handed between sources as they swap would
  // flash.
  wake?: number;
  // Seconds after the ball comes within `wake` before the light starts to rise.
  // Absent = 0. A ball that leaves before it has passed wakes nothing.
  wakeDelay?: number;
  // Seconds from dark to full. Absent = DEFAULT_WAKE_RISE; 0 is instant.
  wakeRise?: number;
  // Seconds from full to dark once the ball has left (beyond `wake` by the
  // renderer's hysteresis, so a ball resting on the edge does not strobe).
  // Absent = DEFAULT_WAKE_FALL; 0 is instant.
  wakeFall?: number;
  // Point only, and not a waking light: a BAKED light. The game builds no
  // light for it at all; what it lights is baked into the level's light (the
  // editor's Bake light, src/formation/lightBake.ts: a Cycles point lamp of the
  // same candela and the same windowed reach, with real shadows) and worn as
  // the rocks' lightmaps and the probe field. The editor draws it live as a
  // PREVIEW wherever the bake drawn does not already carry it as it is
  // (`TreeLook` with `bakedLamps: "preview"`). Absent = false, a light the
  // game draws live. A point light placed from the Decorations workspace is
  // baked; `flicker` and `castShadow` mean nothing to one (the bake is still,
  // and shadows everything). Dimensionless, so never scaled.
  baked?: boolean;
  // FIREFLIES were removed on 2026-11-26: a light once carried `fireflies` (a
  // swarm of that many motes, the light being the swarm's own) and `path` (the
  // firefly path it guided along). Both are folded out at load with the light
  // they made (`dropFireflies` in level/nodes.ts).
}

// A named point ON a body, and the only thing a chain end ties to.
//
// It exists because a chain is the one thing in a level that is a RELATION
// rather than a part: it belongs to no single body, so it cannot nest, and it
// used to say which bodies it held by INDEX into `LevelData.bodies` plus a pair
// of world coordinates. Both halves were the odd ones out - every other
// reference in this file is body-relative, and an index means reordering the
// body list silently re-ties every chain in the level.
//
// Splitting it puts each half where it belongs. The PLACEMENT nests: an anchor
// is a scene object in its body's own frame, so it rides that body the way a
// light or a mesh does, and moving or turning the body moves its anchors with it
// rather than needing them re-derived. The RELATION stays top-level, where a
// relation belongs, and names anchors by an id that nothing about list order can
// disturb.
//
// It also makes a chain end VISIBLE: an anchor is a row in the outliner and an
// object that can be selected and dragged like any other, where before it was a
// pair of numbers reachable only by grabbing the rope that ran to it.
export interface AnchorObjectData extends ObjectPlacement {
  type: "anchor";
  // Unique across the LEVEL rather than the body - a chain names its two ends
  // with nothing else to disambiguate them. `rot` comes with the placement and
  // is carried for uniformity; an anchor is a point and nothing reads it.
  id: number;
}

// A 3D MODEL carried by a body: one of the game's model library
// (`assets-src/models/<model>.blend`, exported by `just model <model>`, see
// docs/blender-models.md), drawn at this placement in the body's own frame and
// carried by the body from there - a lantern on its chain, a crate, a lever arm.
//
// It exists because a level's Blender scene places things where they STAND:
// a node named like a body rides it, but it is placed by hand at that body's
// rest pose in that one file, so six lanterns are six objects to model and
// line up, a seventh is a scene re-export, and nothing about a lantern can be
// reused by another level. A model is authored once, in a file of its own, and
// placed by the level like any other object; the scene keeps what stands still.
//
// Appearance only, as the scene is. It has no collision, nothing wraps it, the
// sim never sees it, and a body made of nothing but models builds no engine
// body: its collision is the body's own collision objects, authored by hand,
// and never derived from the mesh (2026-11-13, Tris).
//
// FRAMES. The model is modelled in Blender's front view, the game's own frame:
// metres, its origin the point placed here, Blender -y toward the camera (so
// glTF +z, as a scene's). `x`/`y`/`rot` are the placement every object has,
// `rot` turning it in the plane as it turns a light. `z` is how far off the
// body's plane its origin sits, positive toward the camera. `rotX`/`rotY` tilt
// it about the screen's horizontal and vertical axes (radians, right-handed
// in three's frame: y up, z toward the camera), applied before `rot`, so the
// in-plane turn a rigid body makes is the outermost and a model tilted to show
// its side keeps that tilt as its body swings. `scale` is a uniform factor
// against the modelled size.
export interface ModelObjectData extends ObjectPlacement {
  mushroom?: MushroomParameters;
  type: "model";
  // Which model: a name in `MODEL_NAME`'s spelling (render3d/models.ts), the
  // file `assets-src/models/<model>.blend` and the release asset it ships as.
  model: string;
  // Off the body's plane, +z toward the camera. A length. Absent = 0, the
  // plane itself, which is where the collision it dresses is.
  z?: number;
  // Radians, not lengths. Absent = 0.
  rotX?: number;
  rotY?: number;
  // A ratio, not a length. Absent = 1.
  scale?: number;
}

// A DECORATION: moss, ivy, a fern, a hanging vine, mushrooms, glow flora -
// grown on a formation's rock by the decoration add-ons (tools/blender/moss,
// ivy, foliage; docs/formations.md "Decorations"). Level content: its shape is
// the rock's under it, so it is never reused.
//
// It stands on the formation's ROCK as drawn: `onRock` is a point of the
// rock with the rock's normal there, in the formation's frame (the 3D view's:
// x right, y up, z toward the camera; metres in memory, pixels on disk, as
// every length). A regenerate carries it to the nearest point of the new rock
// (src/formation/decorationCarry.ts); one with no rock near enough is `lost`
// and stays where it was. Until 2026-11-30 it was tied to the GUIDE instead
// (an `anchor` on the guide, carried onto the rock along the guide's normal),
// which landed it on other faces than the one clicked; the gate folds such an
// `anchor` into `onRock` (`dropGuideAnchors` in level/nodes.ts).
//
// A PLACED one (a fern, a vine, mushrooms, glow flora) is grown once where it
// stands and only moved after. A PAINTED one (moss, ivy) is its strokes, kept
// beside the level in `levels/<level>.paint.json` under its `id`, and is grown
// again whenever they or its rock change.
//
// Appearance only, as a model is: the sim never reads it.
export interface DecorationObjectData extends ObjectPlacement {
  type: "decoration";
  // Unique in the level: what its strokes are filed under in the sidecar.
  id: string;
  kind: DecorationKind;
  // The id of the formation (`FormationData.id`) in this body it grows on.
  formation: string;
  // Where it stands: a point of the rock and the rock's normal there.
  onRock: DecorationAnchor;
  // A placed one's own turn and size, about where it stands and on top of
  // its point's frame (`anchorFrame`: its normal as z), so it keeps them as
  // it is moved over the rock: a quaternion [x, y, z, w] and a factor per
  // axis of its turned frame. Drawn, never grown: a turn or a size regrows
  // nothing. Absent is unturned and full size.
  turn?: [number, number, number, number];
  scale?: [number, number, number];
  // Its point could not be carried onto the rock after its last change.
  lost?: boolean;
  seed?: number;
  // The add-on's own settings by property name, as it names them; absent
  // takes its default.
  settings?: DecorationSettings;
  // What is drawn: the store's hash, the formation build it grew on, and where
  // it was grown (a placed one is drawn moved from there to `onRock`). A
  // material layer's also names the baked library material its mask lays on
  // the rock (`maps`: scripts/material-layer-build.ts's hash). A kind the game
  // grows itself (`isGrown`: plants and ivy, docs/foliage.md) has none since
  // 2026-11-30; one left from before is read only to find an ivy's strokes.
  built?: { hash: string; host: string; at: DecorationAnchor; maps?: string };
  // A painted decoration the game grows itself (ivy): its strokes, which the
  // game grows it from, so they ship in the level rather than in the paint
  // sidecar (which only the editor reads). Metres in the formation's frame,
  // as the sidecar's are, so never scaled with the level.
  strokes?: PaintStamp[];
}

// `material` is a MATERIAL LAYER (docs/formations.md "Material layers"): a
// library material, a Principled BSDF authored in Blender
// (`assets-src/materials/<settings.material>.blend`), baked into its rock's
// paint UV and laid on where its strokes are. Painted in the Texturing
// workspace; it grows no mesh.
// `bouncy` is a BOUNCY-LOOK MUSHROOM (docs/bouncy-mushrooms.md "As scenery"):
// placed like a fern, but grown by nothing - the game draws it from its
// proportions as it draws a bouncy mushroom (`isProcedural`), and it bounces
// nothing, being appearance only like every decoration.
export type DecorationKind = "moss" | "ivy" | "fern" | "vine" | "mushroom" | "orbs" | "glow" | "material" | "bouncy";
// A decoration's add-on settings by property name (the editor's fields are
// src/level/decorationSchema.json): numbers, switches, options, and colours
// as their three or four linear components; a palette as sRGB `#rrggbb`s.
export type DecorationSettings = Record<string, number | boolean | string | number[] | string[]>;
export const PAINTED_DECORATIONS: readonly DecorationKind[] = ["moss", "ivy", "material"];

export interface DecorationAnchor {
  p: [number, number, number];
  n: [number, number, number];
}

// One brush stamp of a painted decoration (the add-ons' `Stamps`): a point
// on the rock and its normal in the formation's frame, a radius and a signed
// strength (negative erases). Metres, in the sidecar and in memory alike: the
// paint is the add-ons', not the level's geometry.
export interface PaintStamp {
  p: [number, number, number];
  n: [number, number, number];
  r: number;
  s: number;
}

export type SceneObjectData = CollisionObjectData | LightObjectData | AnchorObjectData | ModelObjectData | DecorationObjectData;

// A FORMATION: rock generated from a guide in the level, by one of the
// formation generators (tools/blender/formations), and drawn on its body. It is
// level content, 1:1 with its guide, and never reused (docs/formations.md).
//
// The recipe is here; the result is in the store, `public/generated/<hash>/`,
// named by the hash of the recipe it was built from (`formationHash`,
// `src/formation/recipe.ts`). It is built in the BODY's frame, so the body
// carries it and moving the body rebuilds nothing.
//
// Appearance only. The sim never reads it; collision is the body's own, and
// the one thing that ever writes collision from a formation is the editor's
// "Fit collision to geometry", pressed by hand.
//
// UNITS. The guide is level geometry and scales with the level (pixels on
// disk, metres in memory). `params` are the generator's own, in its own units
// (lengths in metres), and cross the conversion untouched, as a model's mesh
// does: they are a recipe for a Blender script, not positions in the level.
//
// FRAME. The guide and the rock are in the formation's own frame, which its
// placement (`x`, `y`, `rot`, absent = the body's origin) puts in the body's,
// as any object's does: so a body whose origin is moved (the editor's "origin
// to centre of mass") keeps its rock where it stands, and a whole-body move
// carries it.
export interface FormationData extends ObjectPlacement {
  // Stable for the life of the formation, written to disk, unique in the
  // level: what a decoration names the guide it sits on by.
  id: string;
  generator: FormationGenerator;
  // The solid generator's variant; absent for the outline generators.
  variant?: SolidVariant;
  // The generator's parameters by recipe key (src/level/formationSchema.json).
  // A key left out takes the generator's default.
  params: Record<string, number | boolean>;
  // The guide the next Generate builds from.
  guide: FormationGuide;
  // Which tier of the bake the game loads: "auto" (absent) chooses by depth
  // behind the play plane (`autoTier`), a number is that tier, 0 the finest.
  lod?: "auto" | number;
  // What is drawn now: absent until the first Generate lands.
  built?: FormationBuilt;
}

export type FormationGenerator = "boulders" | "fitted" | "solid";
export type SolidVariant = "boulder" | "cliff" | "wall" | "stones" | "faceted";

// What the store holds for a formation, as the store says it: in metres
// whatever the file's units, like `params` (it is a record of the build, not
// a placement), so it crosses the conversion untouched.
export interface FormationBuilt {
  // The recipe's hash (`formationHash`), which names the files in the store.
  hash: string;
  // The rock's nearest point to the camera, z in the body's frame: how far
  // behind the play plane it stands decides its automatic tier (`autoTier`).
  front: number;
  // The fingerprint of the generator code that built it (`worker.fingerprint`).
  generatorHash: string;
  recipeVersion: number;
  // The tiers the store holds for this hash, finest first; empty until baked.
  tiers: FormationTier[];
}

export interface FormationTier {
  triangles: number;
  // The sides of its colour and normal maps, texels.
  colour: number;
  normal: number;
  bytes: number;
}

export type FormationGuide = CollisionGuide | SolidGuide;

// A copy of the body's collision pieces as they were when the guide was taken
// ("Generate" or "Align guide to collision"), each its shape and placement, so
// "Align collision to guide" puts back exactly what was taken. The rock is
// generated from their union, which must be one outline.
export interface CollisionGuide {
  kind: "collision";
  pieces: GuidePiece[];
  // Indices into the body's collision objects the pieces were taken from;
  // absent means every one.
  subset?: number[];
}

// One piece as it was taken: its shape and placement in the formation's frame,
// which is all the guide is made from, and the rest of the collision object
// (hook-proof, mud, `passes`, ...), which "Align collision to guide" puts
// back. Only the shape and placement are in the recipe's hash.
export interface GuidePiece extends ObjectPlacement {
  shape: ShapeData;
  piece?: Omit<CollisionObjectData, "type" | "shape" | "x" | "y" | "rot">;
}

// A 3D solid that collides with nothing, as a tree of boolean operations over
// primitives, meshed live (`src/formation/solid.ts`). Its frame is the body's
// as the 3D view draws it: x right, y UP (against the level's y), z toward the
// camera, origin at the body's origin; the same frame a model is placed in.
export interface SolidGuide {
  kind: "solid";
  tree: SolidNode;
}

export type SolidNode = SolidOp | SolidPrim;

export interface SolidOp {
  op: "union" | "difference" | "intersection";
  of: SolidNode[];
}

export type SolidPrim =
  // A box or a cylinder of these full extents, centred on the pose; a
  // cylinder stands along its y (the round of it is x by z).
  | ({ prim: "box" | "cylinder"; size: [number, number, number] } & SolidPose)
  // A fixed closed mesh, a content-hash name in the store (`<sha256>` for an
  // imported JSON mesh, `<sha256>.bin` for an applied or sculpted one), in
  // metres.
  | ({ prim: "mesh"; file: string } & SolidPose);

// The leaves the orthographic authoring route made (an outline pushed through
// a depth, a hull of points, an ellipsoid), retired 2026-11-23
// (plans/sculpt-guides.md). Meshing one needs manifold-3d's WASM, which must
// not reach the sim path, so they are not folded in on load: a level holding
// one is refused. The one-off migration that meshed each into a mesh leaf
// (scripts/migrate-solid-guides.ts) was run on every level and dropped with
// the node tree (plans/node-tree.md); it is in the git history.
export const RETIRED_SOLID_PRIMS = ["extrude", "hull", "ellipsoid"] as const;

// Where a primitive stands in its body's frame. `pos` is a length; `rot` is
// Euler XYZ radians and `scale` a ratio, neither scaled with the level.
export interface SolidPose {
  pos?: [number, number, number];
  rot?: [number, number, number];
  scale?: [number, number, number];
}

export interface LevelBodyData {
  // What this body IS, physically. Consulted only when the body has at least one
  // collision object; a body of pure decoration or a lone light has no physics
  // for a kind to describe.
  kind: BodyKind;
  // A label: the body node's name (plans/node-tree.md "Identity"). Nothing in
  // the sim reads it, and it is unique only among the node's siblings. It once
  // bound a Blender scene's object to the body; that binding is retired.
  name?: string;
  // The node this body was compiled from (`compileLevel`): its full id and
  // its path of names. For the tools that print a body (`cli query`, `dump`,
  // `trace`, `scan`) and the renderer that draws its subtree; never read by
  // the sim, and absent in the flat form on disk.
  node?: { id: string; path: string };
  // The body's own frame: where its objects are placed from. This is the
  // AUTHORED origin and is deliberately not the engine's - see `ObjectPlacement`.
  x: number;
  y: number;
  rot: number;
  // ...and NO z. A body is a thing in the gameplay plane: where it is, what it
  // collides as and what the rope can wrap are all questions about x and y, and
  // the sim has no third axis to answer in. Depth is a fact about how something
  // is DRAWN, so it lives on the geometry objects and the lights that draw
  // (`GeometryObjectData.z`, `LightObjectData.z`) and on nothing else. A body
  // briefly carried one as "the third axis of its frame", which put a render-only
  // number on the one object in the file the renderer is not what defines.
  //
  // Collision objects are the same statement one level down: `CollisionObjectData`
  // is a placement in the plane and a shape, and has never had a z to lose.
  //
  // ...EXCEPT a 3D BODY (since 2026-11-22, plans/editor-ux-pass.md): one the
  // sim never sees at all, because it holds nothing that collides (`cli
  // levels` refuses a collision object in one) - a backdrop: its formation,
  // the decorations on it, models, lights. Being only drawn, it may stand
  // anywhere in the scene, so its frame gains a depth (`z`, toward the camera)
  // and a tilt about x and y (`tilt`, radians, applied before `rot`), and
  // everything in it is drawn in that frame. Absent `space` is a 2D body,
  // which is every body with collision and every body authored before it.
  space?: "3d";
  z?: number;
  tilt?: [number, number];
  // Everything a body has exactly one of. They were per-entry and collapsed onto
  // a group's first member, which is a rule an author had to know and a file
  // could disagree with; here there is one of each because there is one body.
  //
  // Optional appearance (hex colour + 0..1 fill opacity). Absent = the defaults.
  color?: string;
  opacity?: number;
  // Surface friction, 0 (ice) .. 1 (rubber). Absent = DEFAULT_SURFACE_FRICTION.
  friction?: number;
  // How this surface throws back whatever lands on it: a TRAMPOLINE, authored
  // as a property of the surface rather than as a kind of body.
  //
  // `bounce` is the coefficient of restitution, 0 (dead) .. 1 (perfect), and it
  // is proportional - a body that arrives gently leaves gently. `launch` is a
  // FLOOR under the outgoing speed in pixels/s, which is what makes a pad a
  // launcher: the spring is stored in the pad, so a ball that has dropped 2 mm
  // onto it leaves as fast as one that fell the height of the level, and
  // nothing - the ball on its chain, the hook - can rest on it. Both are
  // read off both sides of a contact and the larger wins, so a pad states its
  // throw once and everything that meets it is thrown.
  //
  // A pair of properties rather than a `trampoline` kind, for the reason the
  // note at the top of this file gives: a kind is what a body IS and excludes
  // every other, while this composes with all of them. A static pad is the
  // ordinary case; a `rigid` one is a bouncy crate that is also shoved about and
  // falls; a `pivot` one is a paddle that swats the player away as it turns.
  // None of those is expressible as a kind, and every one of them is the same
  // two numbers on the surface.
  //
  // Absent = DEFAULT_BOUNCE / DEFAULT_LAUNCH, which is the dead surface every
  // level authored before these fields has.
  bounce?: number;
  launch?: number;
  // BREAKABLE: how hard a hit has to be to hurt this body, in NEWTONS, and how
  // many such hits it takes before the body comes apart. A rotten plank, a
  // crust of ice over a chasm, a wall the player has to work at.
  //
  // Absent or 0 = unbreakable, which is every body in every level authored
  // before the pair. `durability` is only read where a `breakForce` is set, and
  // absent it is 1: a threshold with no durability beside it means "breaks when
  // something hits it that hard".
  //
  // What is measured against the threshold is the solver's own contact load
  // over one step, summed over the pieces ONE other body is pressing on
  // (`level/breakable.ts`), and a strike is counted once however many frames it
  // takes: a body resting on a breakable floor hit it once, and a body sliding
  // along it is not hitting it at all.
  //
  // NEWTONS, and they do NOT scale. The file's lengths are pixels because the
  // editor draws in pixels and a force is not drawn - it is stated in the sim's
  // own units, exactly as `drag` is a reciprocal time and `pivotFreq` a
  // frequency. What makes it authorable is the editor's readout, which turns
  // the number into the two an author is actually choosing: the resting mass
  // the surface holds, and the speed the ball has to arrive at to break it.
  //
  // Per BODY, unlike `impermeable` and `viscosity`, which are per collision
  // object: those say which SURFACE the rope met, and this destroys the whole
  // thing. A compound crate's pieces are one crate, so a hit on any of them
  // counts toward the one tally.
  breakForce?: number;
  durability?: number;
  // Force areas only: acceleration magnitude in pixels/s² (metres/s² once
  // scaled), applied along the body's own rotation — rot 0 flows right, so
  // rotating the area steers the current. Negative reverses it.
  force?: number;
  // Water areas only. `flow` is the current's SPEED in pixels/s (metres/s once
  // scaled) along the body's own rotation, aimed exactly as `force` is and
  // signed the same way; `drag` is how hard the water couples a body to it, in
  // 1/s.
  //
  // A speed and a rate, and only one of them is a length: `flow` converts
  // between the file's pixels and the sim's metres, `drag` is a reciprocal time
  // and passes through `scaleLevelData` untouched. Getting that wrong is the
  // silent kind of wrong - a rate scaled by 1/100 is water that takes twenty
  // seconds to notice a body is in it.
  flow?: number;
  drag?: number;
  // Water areas only: the water SPILLS off the downstream end of the run (the
  // end `flow` points at) as a fall, dropping `spill` pixels (metres once
  // scaled) from the waterline to the pool it lands in. Absent or 0 = the run
  // ends against its bank and nothing pours. A length, so it converts. How
  // fast the water leaves the lip, and so how the arc curves, is not authored:
  // it follows from the current's speed and the run's depth (render3d/water.ts,
  // `brinkOf`), so faster water arcs out further. The retired `spillSpeed`
  // that said it instead is dropped on load (`withoutSpillSpeed`). Drawn only -
  // the physics of a fall, if a level wants one, is a second water area turned
  // to point down.
  spill?: number;
  // Water areas only: where the water's slab sits through z and how deep it
  // is, in pixels (metres once scaled) - `waterZ` offsets its middle from the
  // gameplay plane, + toward the camera, and `waterDepth` is its extent
  // through z. Absent = on the plane, `DEFAULT_WATER_DEPTH` deep.
  //
  // The one place a body carries a depth, and for the reason the spill above
  // is here: water is drawn by the game (`render3d/water.ts`), whose surface
  // the current moves every frame, rather than by the level's Blender scene,
  // so its look has nowhere else to live (plans/blender-owns-appearance.md).
  waterZ?: number;
  waterDepth?: number;
  // Hook-only: the hook attaches to this body and everything else passes
  // straight through it. The avatar walks and swings through it, loose debris
  // falls through it, the rope never wraps it - a background leaf the hook can
  // catch, a grate, a girder, a chandelier hung behind the level.
  //
  // Any kind may carry it, which is the whole reason it is a flag and not the
  // `anchor` kind it replaces: a static one is that retired kind exactly, and a
  // `rigid` one is the case the kind could not express - a leaf on a sprung stem
  // that still falls, still sags when the player hangs off it, and still stops
  // nothing. Absent = a body that collides, which is every body authored before
  // the field.
  passable?: boolean;
  // Rigid bodies only: mounted on a fixed frictionless bearing at the body's
  // centre of mass. The body cannot translate at all - gravity, contacts, the
  // rope and currents move it nothing - but torque spins it freely: a windmill
  // fin the player lands on or hooks onto to swing around. A flag on `rigid`
  // rather than a kind of its own for the same reason `impermeable` is a flag:
  // a pivot body IS a rigid body (mass, inertia, friction, the rope's torque
  // arm) with one degree of freedom removed, and a kind would restate all of
  // that to say one thing. Absent = an ordinary free rigid body, which is what
  // every level authored before the field contains.
  pivot?: boolean;
  // THE BEARING: where the body turns about, in the body's own authored frame -
  // the frame its objects are placed in. Absent = the centre of mass, which is
  // what every pivot authored before the fields means and the one point gravity
  // is torque-free about. Authored, the body swings about that point the way a
  // branch swings about the trunk it grows from. Both are lengths, so both
  // scale.
  //
  // Read by the two mountings that HAVE a bearing, and it is deliberately the
  // one pair of fields rather than a pair each: a pivot body's bearing and a
  // swinging body's are the same statement about the same geometry, and the
  // only difference is what turns the body about it. On a `pivot` rigid the
  // torque is real - gravity's about the bearing is what makes an unbalanced
  // body fall to hang from it, unless the torsion spring below holds it up. On
  // a `swing` static nothing has a torque at all; the sine below is the whole
  // of the motion (see `swingAmp`).
  pivotX?: number;
  pivotY?: number;
  // Pivot bodies only: a torsion return spring about the bearing, so the body
  // bends away under a load - a player hanging off it, a crate dropped on it -
  // and returns to its authored angle when the load leaves: a tree branch, a
  // springboard, a swing gate. The frequency is in Hz for the reasons
  // `springFreqX` gives: a 1/s RATE crosses `scaleLevelData` untouched, and
  // the free oscillation is mass-independent (`k = I·w²` is implied), so the
  // same figure means the same bounce whatever the branch is made of. What IS
  // mass-dependent is the response to a load, which is the half an author
  // tunes: a torque T bends it T/(I·w²) radians, so a heavy branch barely
  // notices the player and a light one plunges. 0 or absent = the bearing is
  // frictionless and free-spinning, which is every pivot authored before the
  // field. Clamped to 0..8 Hz at build like the linear spring.
  //
  // `pivotDamping` is the damping ratio, 0..1, where 1 is critically damped
  // and no overshoot survives; absent = 0.15, a few visible swings, the linear
  // spring's own default.
  pivotFreq?: number;
  pivotDamping?: number;
  // Rigid bodies only: anchor the body to its authored position through a
  // two-axis spring-damper. It sags under its own weight, sags further under a
  // load - a hanging player, a resting rock, rope tension - and springs back
  // with a visible overshoot when the load leaves: a plant whose leaf the
  // player grabs, the spring standing in for the stem bending.
  //
  // The frequencies are in Hz per axis, and a frequency rather than a stiffness
  // for two reasons. It is a 1/s RATE, so like `drag` it passes through
  // `scaleLevelData` untouched and there is nothing here that can be
  // mis-scaled. And the free oscillation is mass-INDEPENDENT (`k = m·w²` is
  // implied), so a leaf re-authored in a heavier material bounces at the same
  // rate and droops the same amount under its own weight.
  //
  // What is deliberately NOT mass-independent is the response to a load, and it
  // is the half an author tunes against the inspector's live mass readout:
  //
  //   self-weight droop = g / (2π·fy)²   - 24.8 cm at 1 Hz, 11 cm at 1.5, 6.2 cm at 2
  //   an external load F adds F / (m·(2π·fy)²)   - a 70 kg player is 686 N
  //
  // so a heavy stiff plant barely notices the player and a light whippy one
  // plunges. 0 or absent on an axis means that axis is rigidly PINNED to the
  // anchor rather than sprung to it, which is the useful degenerate case (a
  // leaf that only bobs vertically); at least one axis must carry a frequency,
  // or the author wanted `static`. Clamped to 0..8 Hz at build (8 Hz is already
  // visually rigid, and semi-implicit Euler wants w·dt < 2).
  //
  // `springDamping` is the shared damping ratio, 0..1, where 1 is critically
  // damped and no overshoot survives; absent = 0.15, a few visible swings.
  //
  // A spring body loses ROTATION, the way a pivot body loses translation - a
  // leaf on a stem translates, it does not spin - so the two are mutually
  // exclusive; a body authoring both keeps `pivot` and drops these.
  springFreqX?: number;
  springFreqY?: number;
  springDamping?: number;
  // Static bodies only: a KINEMATIC PENDULUM. The body turns about its bearing
  // (`pivotX`/`pivotY`) on a fixed sine and does so for ever - a swinging log
  // over a chasm, a censer, a wrecking ball, a blade the level times a crossing
  // against.
  //
  //   rot(t) = rot + swingAmp · sin(2π · (t / swingPeriod + swingPhase))
  //
  // Not a physical pendulum, and that is the point of it being a separate
  // mechanic rather than a preset for `pivot`. A `pivot` rigid IS the physical
  // one: gravity swings it, the player's weight on the end of it changes the
  // swing, a chain hauls it round and it eventually comes to hang. This one is
  // driven, so nothing in the level can disturb it - the player rides it, hooks
  // it, is swatted by it and shoves it in vain. It is a moving piece of the
  // LEVEL rather than a body under the level's physics, which is exactly what
  // `AnimatableBody2D` is, and what a rhythm the author is timing a jump
  // against has to be.
  //
  // `swingAmp` is the half-amplitude in RADIANS, like `rot` which it is measured
  // from: the body sweeps rot ± swingAmp, so π/6 is a 60° arc. Signed only in
  // the sense that a negative one starts the sweep the other way, which
  // `swingPhase` says better. `swingPeriod` is the seconds of one full there-
  // and-back cycle. `swingPhase` is the offset into that cycle in CYCLES rather
  // than radians, 0..1: a row of pendulums authored at 0, 0.25, 0.5, 0.75 is
  // the interleaved rhythm an author wants a quarter turn of the phrase to
  // mean, without anybody dividing by 2π. Absent or a zero amplitude or period
  // = a plain static body, which is every static authored before these fields.
  //
  // None of the three is a length. The amplitude and the phase are angles (one
  // in radians, one in cycles) and the period is a time, so all three cross
  // `scaleLevelData` untouched - the split `pivotFreq` and `drag` already make.
  //
  // Time is the sim's own (`frame · dt`), so the motion is a pure function of
  // the frame number: a replay lands the body in the same place on the same
  // frame, which is the rule every mover script keeps (see `MoverScript`).
  //
  // What BOUNDS the pair is the contact speed rather than taste: a mover's
  // surface has to cross well under about 2 cm a frame or the character sweep
  // resolves against a surface that has already crossed the avatar, and a
  // pendulum's fastest point is `swingAmp · 2π/swingPeriod · radius` - so a
  // rideable swing is a slow, heavy one, and shortening the beat or lengthening
  // the arm buys travel at exactly that number's expense. The editor's mover
  // panel reads it out live and `cli movers` `levels` measures it on every mover
  // the registry ships.
  swingAmp?: number;
  swingPeriod?: number;
  swingPhase?: number;
  // Static bodies only: a KINEMATIC ROTOR. The body turns about its bearing
  // (`pivotX`/`pivotY`) at a constant rate and goes ROUND rather than back and
  // forth - a windmill, a saw blade, a turning gear, a rotating platform the
  // player rides a quarter turn and steps off.
  //
  //   rot(t) = rot + 2π · (t / spinPeriod + spinPhase)
  //
  // It is the pendulum's sibling and is driven on exactly the same terms:
  // nothing in the level can disturb it, it carries whatever rides it, and its
  // pose is a pure function of the frame. What it is NOT is a `pivot` rigid
  // spun up to speed - that one is a real bearing, so a player landing on it
  // slows it, a chain hauls it round and friction is a torque on it. This one
  // keeps its beat whatever happens to it, which is what a rhythm an author is
  // timing a jump against has to be. It is also what the hand-written
  // `addWindmill` builder always did, offered to a FILE - which is the only way
  // the ball arena can have one, its driver taking no `init` hook.
  //
  // `spinPeriod` is the seconds of one full TURN, and its sign is the direction:
  // 4 turns clockwise on screen every four seconds, -4 the same turn
  // anticlockwise. One field rather than a rate and a direction because a
  // rotor's whole authored motion is one number, and the seconds-per-turn half
  // of the pair is the one that reads next to `swingPeriod` - both are "how long
  // does a cycle take". 0 or absent = a plain static body, which is every static
  // authored before the field.
  //
  // `spinPhase` is where in the turn the body starts, in CYCLES like every other
  // phase here: a pair of blades authored at 0 and 0.5 are the half turn apart
  // an author means, and 0.25 is a quarter turn on from the pose the file drew.
  //
  // Neither is a length - a time and an angle in cycles - so both cross
  // `scaleLevelData` untouched, the split the pendulum's trio already makes.
  //
  // The angle is deliberately NOT wrapped into a turn. A rotor's rotation is a
  // running total, which is what makes the frame's delta the same small number
  // on the lap boundary as anywhere else - for the contact velocities derived
  // from it and for the renderer interpolating across the frame, which would
  // otherwise draw one frame in twenty spinning a whole turn backwards.
  //
  // What BOUNDS it is the contact speed, and harder than it bounds a pendulum:
  // a rotor never slows down, so its fastest point is `2π/|spinPeriod|` times
  // the distance from the bearing to its farthest corner at EVERY instant, and
  // a surface has to cross well under about 2 cm a frame (see `MoverScript`).
  // A 1 m blade is already at the bar on a 5 s turn. The editor's mover panel
  // reads the figure out live and `cli movers` `levels` measures it on every
  // mover the registry ships.
  spinPeriod?: number;
  spinPhase?: number;
  // Static bodies only: a body that TRAVELS AN AUTHORED ROUTE - a lift, a
  // shuttling platform, a trolley going round and round a loop, a minecart
  // nosing down a track. The same kind of mover the pendulum is and driven the
  // same way: nothing in the level can disturb it, it carries whatever rides it,
  // and where it is on a given frame is a pure function of the frame number.
  //
  // `moveNodes` is the route, as a cubic Bezier node list in the body's own
  // authored frame (see `MoveNodeData`), and NODE ZERO IS THE BODY - pinned at
  // (0, 0), so a plain shuttle is two nodes and a body with fewer than two is a
  // body that stands where it was drawn. Frame-local rather than in world
  // coordinates so the route rides its body: turning the body turns the route,
  // and moving it in the editor carries the route along with it.
  //
  // `movePath` is the RETIRED form: the waypoints after the first, as a plain
  // polyline with no handles and no keys. `scaleLevelData` folds it into
  // `moveNodes` at the one gate every level passes through - prepending the body
  // as node zero - so a level authored before curves keeps exactly the polyline
  // it authored and nothing downstream reads the field at all.
  //
  // `moveMode` is what the body does at the end of the route (see `MoveMode`):
  // travelled there and back, gone round for ever, or travelled once and
  // teleported back to the start. `moveClosed` is its retired two-valued form
  // and is folded the same way, at the same gate. Absent = `backAndForth`.
  //
  // `moveSpeed` is how fast the body travels, in pixels/s on disk and metres/s
  // once scaled - a SPEED and not a duration, so that lengthening a route makes
  // the trip longer rather than the platform faster, which is what an author
  // means by "this lift moves at half a metre a second". It is the speed
  // everywhere no node keys one (`MoveNodeData.speed`); under an ease it is the
  // AVERAGE over a traverse, since the ease redistributes the same trip time
  // rather than shortening it (so `sine` peaks at π/2 of it) and under `linear`
  // with nothing keyed it is simply the speed. 0 or absent = a body that does
  // not move, which is every static authored before these fields.
  //
  // `movePhase` is where in the trip the body starts, in CYCLES like the
  // pendulum's and for the same reason - a row of lifts at 0, 0.25, 0.5, 0.75 is
  // the interleaving an author means. A cycle is one lap of a `loop`, one
  // THERE-AND-BACK of a `backAndForth` (so 0.5 is the far end, which is the
  // useful half to be able to name) and one end-to-end trip of a `repeat`.
  //
  // `moveEase` shapes the speed within a traverse (see `MoveEase`) and belongs
  // to the modes that have ENDS: a `loop` has none to ease at, and easing round
  // a lap would be a body that slows down at an arbitrary point of a circle with
  // nothing there. Absent = `linear`.
  //
  // `moveAlign` turns the body with the route, so a minecart noses up and down a
  // curved track with no keys at all. It is a TURN, measured from the pose the
  // body was drawn at and applied on top of it: the body leaves its drawn angle
  // the way it leaves its drawn position, and a platform drawn flat and sent
  // left travels left rather than arriving upside down (see `moveAngleAt`).
  // `MoveNodeData.rot` adds to it, as a correction to the track rather than a
  // replacement for it.
  //
  // A body may swing AND move, and the three motions compose by addition: the
  // route writes where the body is, the route's alignment and rot keys write
  // which way the track has turned it, and the pendulum writes the swing on top
  // of that - so a bearing on a moving body is a pendulum hung from a travelling
  // cart.
  moveNodes?: MoveNodeData[];
  moveMode?: MoveMode;
  moveSpeed?: number;
  movePhase?: number;
  moveEase?: MoveEase;
  moveAlign?: boolean;
  // The retired forms, folded into `moveNodes` / `moveMode` by `scaleLevelData`
  // and read nowhere downstream of it.
  movePath?: { x: number; y: number }[];
  moveClosed?: boolean;
  // The rock generated for this body, if it has one (`FormationData`): drawn
  // only, never seen by the sim. At most one per body.
  formation?: FormationData;
  // What this body is made of and lights with. Order is authored
  // order, and it is what the build and both renderers walk: a body's collision
  // objects become its shapes in this order (which is what `setCompoundInertia`
  // relies on to weigh each piece by its own material), and the light budgets are
  // spent in it.
  objects: SceneObjectData[];
}

export function isCollisionObject(o: SceneObjectData): o is CollisionObjectData {
  return o.type === "collision";
}

// The colour a collision piece is shown in: its debug colour, else its body's
// fill. Its debug geometry draws in it (`render3d/bodyVisuals.ts`), and so does
// its outline in the level's Blender guide (`scripts/scene-guide.ts`).
export function debugColorOf(body: LevelBodyData, o: CollisionObjectData): string {
  return o.debug?.color ?? body.color ?? DEFAULT_BODY_COLOR;
}

export function isLightObject(o: SceneObjectData): o is LightObjectData {
  return o.type === "light";
}

export function isAnchorObject(o: SceneObjectData): o is AnchorObjectData {
  return o.type === "anchor";
}

export function isModelObject(o: SceneObjectData): o is ModelObjectData {
  return o.type === "model";
}

export function isDecorationObject(o: SceneObjectData): o is DecorationObjectData {
  return o.type === "decoration";
}

// Does this body take part in the simulation at all? One predicate, so "is this
// drawn only" is asked the same way by the builder, both renderers and the
// editor rather than being spelled out per call site.
export function collides(b: LevelBodyData): boolean {
  return b.objects.some(isCollisionObject);
}

// ...and does it swing (see `LevelBodyData.swingAmp`)? The same sort of
// predicate and here for the same reason: the builder, the editor's inspector,
// its canvas and its outliner all have to agree about which bodies are
// pendulums, and a body that is one is built as a different ENGINE class - so a
// second opinion is a level that plays as something other than what it is drawn
// as.
//
// Static only, because a pendulum is driven rather than simulated and `rigid` is
// the kind that says the opposite. A rigid body wanting to swing about a bearing
// has `pivot`, which is the physical version of this and composes with nothing
// here. Areas are excluded by the same clause: the mover list holds bodies, and
// a `ForceArea` is not one.
//
// An amplitude or a period of zero is a body that would stand exactly still,
// which is the plain static it is easier to build - so "swinging" means both are
// authored and neither is zero, and every static authored before these fields
// answers false with nothing to read.
export function swings(b: LevelBodyData): boolean {
  return b.kind === "static" && (b.swingAmp ?? 0) !== 0 && (b.swingPeriod ?? 0) > 0;
}

// ...and does it SPIN (see `LevelBodyData.spinPeriod`)? The pendulum's sibling
// and the same predicate for the same reasons: static only, because a rotor is
// driven rather than simulated and a rigid body wanting a real bearing has
// `pivot`; and asked in one place, because a body that spins is built as a
// different engine class.
//
// One field decides it and its SIGN is the direction, so the test is a period
// that is there and is not zero rather than a positive one - a body authored at
// -4 s turns anticlockwise, and reading it as "no rotor" would be a level that
// plays as a wall.
export function spins(b: LevelBodyData): boolean {
  return b.kind === "static" && (b.spinPeriod ?? 0) !== 0;
}

// ...and does it travel a route (see `LevelBodyData.moveNodes`)? A leg and a
// speed are both needed for there to be a journey: a route with no speed is a
// body standing at its first node, and a speed with no route is a body with
// nowhere to take it, and either alone is the plain static that is cheaper to
// build.
//
// TWO nodes rather than one, because node zero is the body itself: a route that
// is only the body is a body standing where it was drawn.
//
// Asked of the FOLDED form, so a caller reaching this has already been through
// `scaleLevelData` and the retired `movePath` is not a second answer.
export function moves(b: LevelBodyData): boolean {
  return b.kind === "static" && (b.moveNodes?.length ?? 0) > 1 && (b.moveSpeed ?? 0) > 0;
}

// The route's movement mode, with the retired `moveClosed` folded in. Here as
// well as in `scaleLevelData` because the editor reads a level straight off disk
// through `modelFromDisk`, and a default spelled out twice is a default that
// drifts.
export function moveModeOf(b: LevelBodyData): MoveMode {
  return b.moveMode ?? (b.moveClosed === true ? "loop" : "backAndForth");
}

// ...and the route itself, with the retired `movePath` folded in: the body as
// node zero, then the authored waypoints as plain corners.
export function moveNodesOf(b: LevelBodyData): MoveNodeData[] {
  if (b.moveNodes) return b.moveNodes;
  if (!b.movePath?.length) return [];
  return [{ x: 0, y: 0 }, ...b.movePath.map((p) => ({ x: p.x, y: p.y }))];
}

// Is this body a scripted mover at all - any of the three ways a level can
// author one? The predicate the BUILD branches on, since all three are the same
// engine class and compose on one body.
export function isMover(b: LevelBodyData): boolean {
  return swings(b) || spins(b) || moves(b);
}

// Does this body turn about a bearing at all - `pivotX`/`pivotY`? The mountings
// that have one are the rigid `pivot` and the two statics that turn - the
// pendulum and the rotor - and they share the one pair of fields because it is
// the one point (see `LevelBodyData.pivotX`). Asked here so the loader, the save
// and the editor's canvas cannot each decide for themselves which bodies have a
// bearing to read.
export function hasBearing(b: LevelBodyData): boolean {
  return (b.kind === "rigid" && b.pivot === true) || swings(b) || spins(b);
}

// A chain strung between two bodies: the same wrap-point rope the grapple and
// the ball & chain use, authored into the level and solved every frame.
//
// It constrains the pair - a rigid body on either end hangs, swings and is
// hauled by it, while a static is infinite mass and simply holds. A foreground chain's span additionally wraps scene geometry through the
// ordinary solver, so a chain laid over a corner catches on it.
//
// Each end names an ANCHOR OBJECT (`AnchorObjectData`) by id, and that is the
// whole of the reference: which body an end is tied to is a question about where
// that anchor lives, which the body containing it already answers. A chain is
// therefore the only thing in a level that is a relation and nothing else - no
// placement of its own, because both of its points belong to bodies.
//
// It used to name a body by INDEX and carry a pair of WORLD coordinates, which
// went wrong in both halves: reordering the body list re-tied every chain, and a
// world anchor had to be re-derived against the body's surface at load rather
// than simply riding it. See `AnchorObjectData` for the split.
export interface ChainData {
  // Anchor ids. A chain whose two anchors are in the same body has nothing to
  // constrain, so the editor refuses it and the loader drops it - as it does one
  // naming an anchor that is not there, or one in a body that builds nothing.
  a: number;
  b: number;
  // Chain length. Absent = the length of the path as authored - the distance
  // between the two anchor points, by way of the wrap points - i.e. a chain
  // that starts exactly taut.
  length?: number;
  // Optional appearance. Absent = the renderer's own chain colours (the same
  // forged-iron links the ball & chain hangs on).
  color?: string;
  // How the chain is DRAWN: forged links (`"chain"`, the default) or a laid
  // three-strand rope (`"rope"`, the look a vine can wear, `render/ropeLay.ts`).
  // Render-only: the sim reads nothing of it, so a chain and a rope with the
  // same `ring` behave alike.
  look?: "chain" | "rope";
  // How the ball's cuff THREADS ONTO the chain, and rides it once it has
  // (docs/scene-chains.md, "The ring on a chain"):
  //   "slide" - the ring slides along the chain under the pull, against
  //             `ringFriction`, as the cuff slides on a rail. ABSENT is this:
  //             a chain is something the hook catches, as Tris asked for it
  //             from the start (2026-12-03: opt-in at first, and a throw
  //             passed through a lantern's chain, `session-161f`).
  //   "fixed" - the ring stays where it struck: the chain is split there into
  //             two runs of their own lengths, and the ball's weight pulls on
  //             both.
  //   "none"  - the hook passes through the chain, as every chain did before.
  // Independent of `look`: either look takes either ring. Means nothing on a
  // tied chain (`through`), which takes no ring.
  ring?: "slide" | "fixed" | "none";
  // The Coulomb coefficient a sliding ring rides the chain with (`"slide"`
  // only). Absent = `DEFAULT_CHAIN_RING_FRICTION`. A ratio, so not scaled.
  ringFriction?: number;
  // WRAP POINTS, in order from `a` to `b`: anchor ids the chain is routed over.
  // Each is an anchor object on a body exactly as the two ends are, and at load
  // it becomes a wrap node on the nearest corner (or rim point) of the piece it
  // sits on, with that piece's body joining the set the chain's spans are
  // solved against - so a chain hung over a beam or a pulley bends around it,
  // slides along it as the bodies move, and lets go if it is ever pulled
  // straight past it, as the ball's chain would. Nothing else is: a chain still
  // passes through every body it names no point on (see `SceneChain`).
  //
  // Anchor ids rather than a point of their own for the reason the ends are:
  // the point belongs to the body it is on and rides it. One naming an anchor
  // that is not there, or one on a body that builds nothing, is skipped and the
  // chain keeps its ends. Absent = no wrap points.
  via?: number[];
  // TIE POINTS, in order from `a` to `b`: anchor ids the chain is KNOTTED to on
  // its way. A rope bridge is one chain: `a` on the left post, through slat 1's
  // left and right anchors, slat 2's, ..., `b` on the right post. Two
  // consecutive ties on one body are the body itself and no rope; a tie and
  // the next tie on a different body are one SEGMENT, a straight piece of rope
  // of its own length that nothing slides across. A chain with tie points is
  // a `TieChain` (`engine/ties.ts`) rather than a `Rope`: its segments are
  // rows of a substepped island solver beside the contacts of the bodies they
  // tie, it has no wrap list (a segment between two knots is straight by
  // construction - to bend a bridge around something, tie it), and `length`
  // and `via` mean nothing on it. Nothing assumes the slats are evenly spaced
  // or the same size: the chain is this list, and each segment's length is its
  // own. A tie naming an anchor that is not there, or one on a body that builds
  // nothing, is skipped and the segments either side are joined.
  through?: number[];
  // One length per segment of a `through` chain, in order. A segment without
  // one (absent, or a shorter list) is `slack` applied to its authored gap, or
  // taut as authored where there is no slack either.
  lengths?: number[];
  // The author's shorthand for a `through` chain: every unauthored segment is
  // built at its authored gap times `1 + slack`, so a hand-placed row of slats
  // sags without a number per gap. A straight bridge authored with no slack
  // at all is a cable under transverse load with unbounded tension: it hangs
  // on the softness of its rows, visibly stretched, and the loader says so.
  slack?: number;
  // Substeps the island solver gives a `through` chain's island per frame
  // (`DEFAULT_TIE_SUBSTEPS` when absent): more for a long span under a heavy
  // load, since the author can see the rig and the solver cannot.
  substeps?: number;
}

// The retired form, as every level on disk still carries it: a body INDEX and a
// WORLD point per end. `normalizeLevelData` turns each end into an anchor object
// on the body it named, placed in that body's frame, and rewrites the chain to
// name the two anchors.
export interface LegacyChainAnchorData {
  body: number;
  x: number;
  y: number;
}

export interface LegacyChainData {
  a: LegacyChainAnchorData;
  b: LegacyChainAnchorData;
  length?: number;
  color?: string;
}

export function isLegacyChain(c: ChainData | LegacyChainData): c is LegacyChainData {
  return typeof c.a === "object";
}

// A vine: a chain of small pass-through links hanging from ONE anchor - free at
// the bottom - or spanning between TWO, that the player passes through and the
// hook grabs anywhere along (see `level/vines.ts`).
//
// It names its anchors exactly as `ChainData` names its two, and for the same
// reason - which body an end hangs from is a question about where the anchor
// lives, and the body holding that anchor already answers it. There is no world
// point anywhere: a hanging vine's free end is wherever the simulation leaves
// it, and a spanning vine's rest pose is the catenary its length and its two
// anchors imply (`level/catenary.ts`).
export interface VineData {
  // Render-only seed for the old three-strand braid; absent = plain cord.
  braidSeed?: number;
  // Render-only: the braid is drawn as a laid three-strand rope rather than a
  // leafy vine. Means nothing without a `braidSeed`; absent = vine.
  rope?: boolean;
  // Anchor id. A vine naming an anchor that is not in the level, or one on a
  // body that builds nothing, is dropped at load - the same tolerance a chain
  // end gets.
  anchor: number;
  // Optional SECOND anchor id, making the vine a span attached at both ends
  // rather than a hanging one. The length below is still the whole arc, so a
  // span longer than the distance between its anchors sags into a catenary -
  // length and separation are deliberately decoupled. One authored SHORTER
  // than that distance is built taut at the separation itself: shorter is a
  // constraint set that cannot be satisfied at all, which never converges and
  // never sleeps (see `buildVines`).
  //
  // A vine naming a second anchor the level does not have falls back to
  // hanging rather than being dropped: unlike a chain end, one anchor is still
  // a complete vine, and losing slack beats losing the whole thing.
  anchor2?: number;
  // Metres of vine below the anchor - or, with `anchor2`, along the whole
  // span. The arc length of the whole thing, and exactly what it measures: the
  // link spacing is fitted to it rather than the other way round (see
  // `buildVines`).
  length: number;
  // Target metres between links. Absent = `DEFAULT_VINE_SPACING`. A target and
  // not a divisor - the built spacing is `length` divided by the whole number of
  // links that target implies, so the vine is exactly as long as it says.
  spacing?: number;
  // Kilograms per METRE of vine, so the same vine weighs the same whatever
  // spacing it is built at. Absent = `DEFAULT_VINE_DENSITY` (25), and anything
  // below `MIN_VINE_DENSITY` is built at that floor.
  //
  // Not a length, so `scaleLevelData` leaves it alone: it is already written per
  // metre, while everything beside it here is written in the file's pixels.
  density?: number;
  // How hard the vine is to BEND, 0..1. Absent or 0 = a rope, which is what
  // every vine was before this existed and what one still is unless it says
  // otherwise; 1 = a pole, which holds itself straight against a hooked player
  // and springs back to hanging when let go (see `level/vineBend.ts`).
  //
  // A fraction rather than a stiffness in newton-metres, for the reason the
  // environment block's own fractions are: what an author is choosing is where
  // this vine sits between the two ends they can see, and a bending modulus is a
  // number nobody can picture. Out-of-range values are clamped at load.
  //
  // Not a length, so `scaleLevelData` leaves it alone.
  //
  // On a vine with `anchor2` the ends are PINNED rather than clamped - a vine
  // lashed at both ends is hinged there, so there is no anchor clamp and the
  // stiffness lives in the joints. What it reads as is how hard the drape is
  // pressed toward straight: 0 rests in the catenary, 1 bows into the
  // flattened arc a stiff rod with excess length takes between two pins, and
  // either way the span resists kinking where it is grabbed (see
  // `level/vineBend.ts`).
  stiffness?: number;
  // How viscous the cord is to the ball's manacle threaded onto it: the ring
  // creeps along the vine under the chain's pull by the same law a cuff creeps
  // through mud (`CollisionObjectData.viscosity`, `lib/vineClamp.ts`), and
  // this scales the load that law reads exactly as mud's does. Absent =
  // `DEFAULT_VINE_VISCOSITY` (1, the reference mud); 0 is a ring that never
  // slides. A number and not a flag for mud's reason: a vine a ring slides
  // down in two seconds and one it rides for a minute are different puzzles.
  //
  // Dimensionless, so `scaleLevelData` leaves it alone.
  viscosity?: number;
  // Optional appearance. Absent = the renderer's own vine colours.
  color?: string;
  // Present = a BERRY VINE (`level/starberry.ts`): berries on short stalks off
  // the cord, each placed explicitly, and only the berries catch the hook. Its
  // `radius`, `radii`, `stemLength` and `offsets` are lengths, so `scaleLevelData`
  // converts them; the rest are fractions, sides, a seed, the berries' density
  // in kg/m³ (`berryDensity`, a berry weighing its drawn sphere) and the
  // stalks' in kg/m (`stalkDensity`, a stem weighing its stalk's reach) and
  // how far a stalk stretches on its spring as a fraction of its reach
  // (`stretch`), which are left alone as the cord's `density` is.
  starberry?: StarberrySettings;
}

// Default framing of a camera region: no offset, unchanged viewport, no lock.
// A region with all of these is a no-op, so a freshly drawn one changes nothing
// until a field is authored.
export const DEFAULT_VIEWPORT_SCALE = 1;

// Metres a player may stray from a camera path before the path lets the camera
// go, PER AXIS - the semi-axes of an ellipse around the route, read against the
// direction the player actually left in (see `pathRange`).
//
// Per axis for the same reason the lookahead is: the frame is 16:9. At
// GRAPPLE_ZOOM = 2 and PIXELS_PER_METER = 100 a 1080p frame shows 9.6 x 5.4 m
// of world - half a frame is 4.8 m across and only 2.7 m down - so a CIRCULAR
// corridor wide enough to mean anything horizontally is off the bottom of the
// screen vertically: with the old single range of 4, a player 3 m below the
// route was fully inside the corridor, the camera still centred on the route,
// and the ball 30 cm past the edge of the frame with the falloff not even
// started. The edge clamp caught it, and the clamp is a backstop rather than
// the mechanism.
//
// The pair is the frame's own 16:9 (2.25 = 4 * 9/16), so the corridor is
// screen-shaped: with the default falloff below, the worst-case vertical
// offset the band ever asks for (~2.3 m) fits the 2.7 m half-height, and
// containment stops depending on the clamp.
export const DEFAULT_PATH_RANGE_X = 4;
export const DEFAULT_PATH_RANGE_Y = 2.25;

// Metres OUTSIDE the range over which the path lets go gradually rather than
// at once - the band the path's target fades toward the plain follow through.
// Per axis and read through the same ellipse as the range, so the band is
// screen-shaped too; the outer edge of the band is the ellipse with semi-axes
// (rangeX + falloffX, rangeY + falloffY).
//
// Without it, crossing the range swaps the rule outright: the camera stops
// aiming down the route and starts aiming at the player, and the motion layer
// can only bound that swell, not make it small. Through this band the
// camera's target is instead interpolated from the path's (the lookahead
// point, at the path's zoom) to the plain follow (the player, at the base
// zoom), so by the band's outer edge the two targets are IDENTICAL and the
// release moves the camera by nothing - leaving the route reads as the camera
// loosening rather than changing its mind.
//
// Half the default range on each axis: enough transition to be felt, and still
// inside the screen the range is sized against.
export const DEFAULT_PATH_FALLOFF_X = 2;
export const DEFAULT_PATH_FALLOFF_Y = 1.125;

// How far ahead of the player the camera looks, PER AXIS - a quarter of the
// frame in each direction, at the 9.6 x 5.4 m the numbers above are measured on.
//
// Two numbers and not one because the frame is 16:9: there is far less screen
// above and below the player than there is either side of them, so a lead that
// is right along a corridor throws the player off the bottom of a shaft. The
// two are BLENDED by the heading the route runs in where the lead is taken
// (`axisBlend`, via `pathLookahead`), so a horizontal route leads by the first,
// a vertical one by the second, and a diagonal by what fits between them - and
// zeroing one axis is how an author says a route running that way leads by
// nothing, the other axis carrying on regardless.
export const DEFAULT_PATH_LOOKAHEAD_X = 2.5;
export const DEFAULT_PATH_LOOKAHEAD_Y = 1.4;

// Metres of SLACK in where the lookahead is measured from - a deadband on the
// avatar's arc length along the path, not on the camera.
//
// It exists because a swing is an oscillation along the route: the projection
// runs forward and back several times a second, and a camera that tracks it
// exactly sloshes with it. Held in a band this wide, the point the lead is
// taken from does not move at all until the avatar leaves the band, so a swing
// whose travel along the path is under this is absorbed completely.
//
// A tenth of the frame in each direction, which is a swing's worth of
// back-and-forth without eating much of the lead - and the first number to
// raise if the camera still sloshes. It costs at most this much of the
// lookahead on genuine forward travel, which is the trade: the band is what the
// camera trails by once it is being dragged.
//
// Per axis for the same reason the lookahead is (see above): the frame is 16:9,
// so a band that reads well along a corridor is most of the vertical screen in
// a shaft. The pair is resolved through the same blend, against the direction
// the route runs where the band currently sits.
export const DEFAULT_PATH_LOOKAHEAD_BUFFER_X = 1;
export const DEFAULT_PATH_LOOKAHEAD_BUFFER_Y = 0.55;

// How much TIME the camera gives the player to react to what they are about to
// hit, in seconds - the second half of what a camera is for, and the one the
// lookahead pair alone cannot say.
//
// `lookaheadX/Y` are a DISTANCE, so a player travelling at 8 m/s sees exactly
// as far ahead as one strolling at 1 - which is the opposite of the
// requirement: what "enough warning" means is a number of seconds, and the
// distance that buys is the speed times that. So the lead is extended by
// `progressRate * reactionTime`, capped at the authored lead per axis so a fast
// player sees at most twice as far ahead and a shaft with a short vertical lead
// stays a shaft.
//
// DEFAULT OFF, which is not where it started and is what the first play of it
// settled (2026-09-22, `session-684f`).
//
// The mechanism is right and the default was wrong, and the reason is that the
// lead becomes a framing offset that TRACKS SPEED - so wherever the player's
// speed oscillates, their position on screen oscillates with it. On the ball
// and chain it oscillates every arc: the progress rate through one swing of
// `session-684f` runs 2.3 to 4.8 m/s, which at 0.3 s is 0.75 m of lead appearing
// and disappearing twice a second. Measured over that session, the avatar's
// horizontal position in the frame has a standard deviation of 1.27 m with it
// at 0.3 s and 0.72 m with it off, against 0.88 m for the camera this one
// replaced - so it was the one number making the new camera slide MORE than the
// old one, while being half as harsh (mean acceleration 2.9 m/s² against 5.9).
//
// A longer `CAMERA_RATE_TAU` only trades it down slowly (0.99 m at four
// seconds), because what is being filtered is the player's real speed and not
// noise; a peak-hold release was measured too and is no better.
//
// So it is a field a ROUTE opts into where the level wants it - a long fast
// descent with one safe landing, where the warning is worth the drift - and
// 0.3 s is about human reaction time and the value to type. It is not the
// default, because most of a level is not that.
//
// SECONDS, so it is the one keyable path field the format does not scale.
export const DEFAULT_PATH_REACTION = 0;

// How far off the route two places on it count as comparable, in metres - the
// sigma of the camera's SOFT projection (see `render/pathProgress.ts`).
//
// The camera's progress along a path is not the arc length of the nearest point
// but the arc-length-weighted mean of the whole window, weighted by a Gaussian
// in distance at this width. That is what makes it continuous: with one nearest
// point there is a winner, and a winner can change in a frame; with a mean
// there is nothing to change.
//
// So this is the scale over which a bend is allowed to blur. Much smaller than
// the route's own bend radii and one candidate dominates again, which is the
// closest point and its medial axis back; much larger and a corner is rounded
// off so far that the camera cuts it before the player does. 0.5 m was measured
// against the river level's tightest bend (0.8 m radius), where it takes the
// peak `d²s/dt²` of `session-336f` from 345 to 68 m/s²; a level with tighter
// bends than that wants more.
//
// Not keyable, unlike the corridor and the lead. It is a property of the ROUTE'S
// SHAPE rather than of the framing at a place on it, and a sigma that changed
// along the route would make the mean a weighted average under two different
// weightings at once.
export const DEFAULT_PATH_SOFTNESS = 0.5;

// How far along the route a hanging avatar winds themselves up their line
// before the camera's vertical lock lets go, in metres (see
// `CameraController.windProgress`; WIND_REARM_DELAY beside it is the re-arm).
// A path's field, keyable, and read where the avatar hangs.
export const DEFAULT_PATH_WIND_BUFFER = 0.5;

// A camera region: a volume that reshapes the camera while the avatar is inside
// it. Deliberately NOT a body — it has no collision, nothing wraps it and the
// sim never sees it, so it lives in its own list rather than gaining a
// pass-through `BodyKind` that every physics path would have to exclude.
//
// (A light was once argued into its own list on exactly this reasoning, and it
// was the wrong half of the argument: a light has no collision either, but it
// does have a THING IT IS ON, and that is what a body gives it. A camera region
// has nothing it is on - it is a region of space - so it stays where it is.)
//
// The camera's target point is computed per axis, so a region can pin one axis
// and keep following on the other (a vertical shaft that locks x, a side-on
// corridor that locks y):
//
//   target.x = lockX ?? (avatar.x + offsetX)
//   target.y = lockY ?? (avatar.y + offsetY)
//
// `offsetX/offsetY` therefore only apply to the axes that still follow.
export interface CameraRegionData {
  x: number;
  y: number;
  rot: number;
  shape: ShapeData;
  // Metres (pixels on disk) added to the avatar position on the axes that follow.
  offsetX?: number;
  offsetY?: number;
  // How much world the viewport shows, as a multiple of the controller's base
  // framing: 2 = twice as much world (zoomed out), 0.5 = half (zoomed in).
  // Absent = DEFAULT_VIEWPORT_SCALE.
  viewportScale?: number;
  // World coordinate to pin the camera to on that axis; absent = follow.
  lockX?: number;
  lockY?: number;
  // RETIRED: seconds to hand the camera in and out of this region. The camera
  // no longer has a hand-off clock - a rule change is a step in the aim, and
  // the motion layer answers every step at a bounded acceleration (see
  // `render/cameraController.ts`) - so this is dropped at the one gate every
  // level passes through and is absent everywhere downstream of it. It stays
  // declared so a file that authored one still loads.
  blend?: number;
  // Metres (pixels on disk) the avatar must travel *outside* this region before
  // it will let the camera go: the region keeps its grip anywhere within its
  // own volume grown by this much. Absent = the controller's
  // REGION_EXIT_MARGIN, which is only wide enough to stop boundary jitter.
  // Authored wider, it is what lets a swing that leaves the region and comes
  // straight back keep one camera the whole time.
  buffer?: number;
  // Per-side overrides of `buffer`, for a **rect** region only: a room is
  // rarely symmetrical, and the arc a swing takes out of one usually reaches far
  // past one wall and barely past the other, which a single number can only
  // cover by being that wide on all four sides.
  //
  // Sides are the region's own, in its local frame - left/right are ∓x and
  // top/bottom are ∓y, so a rotated region's "top" turns with it. Each falls
  // back to `buffer`, which falls back to REGION_EXIT_MARGIN, so authoring one
  // side leaves the other three exactly as they were.
  //
  // A circle has no sides and a polygon's growth is a signed-distance offset
  // with no axis to hang them on (see `pathOutlineGrown`), so both ignore these
  // and take `buffer` alone; the editor offers the fields to rects only.
  bufferLeft?: number;
  bufferRight?: number;
  bufferTop?: number;
  bufferBottom?: number;
  // Metres (pixels on disk) the region's influence fades out over, measured
  // INWARD from its own boundary: the camera is fully this region's anywhere
  // deeper than this, and the weight ramps to nothing at the boundary itself.
  // Absent = 0, a region at full strength right out to its walls.
  //
  // It is the band two rooms BLEND across (see `priority`), and it is inward
  // rather than outward because the volume an author draws is the extent of the
  // region's claim: a band outside it would be a second, larger volume that
  // starts framing the room before the player is in it. Overlap the two rooms
  // by the width of the band and the cross-fade happens exactly in the overlap.
  //
  // A path's `falloffX/falloffY` is the same idea about a corridor, and has to
  // point the other way: a path's authored geometry is the line at the middle
  // of its claim rather than the edge of it.
  falloff?: number;
  // Which rule wins where several overlap: the LOWEST number in force wins, and
  // rules tied at that number BLEND (weighted by `falloff`). Absent = 0, so an
  // unprioritised region blends with every other unprioritised one and a `-1`
  // takes the camera outright.
  priority?: number;
  // Whether the screen-edge guarantee holds the avatar in frame while this
  // region is the one framing the camera (see `keepsInFrame` in
  // `render/cameraController.ts`). Absent = true, the guarantee every region had
  // before the field; false lets the player leave the frame - or arrive in it,
  // falling into a level's opening shot rather than dragging the camera up to
  // meet them. Only `false` is ever written.
  keepInFrame?: boolean;
}

// A camera path: an authored polyline the camera rides. The player's position
// is projected onto it, the camera targets a point FURTHER ALONG it - by
// `lookaheadX` / `lookaheadY`, blended by the heading the route runs in - and so
// the screen leads the player toward where they are expected to go.
//
// Deliberately NOT a region with a funny shape. A region is a closed volume
// tested by containment and a path is an open directed polyline tested by
// distance, so forcing one to impersonate the other would leave every shape
// helper (`pointInRegion`, `pathOutlineGrown`, the convexity rule) half-lying.
//
// DIRECTION IS THE DESIGN. The lookahead is always toward increasing arc
// length, so even when the player backtracks the screen keeps favouring the way
// the level wants them to go; reversing a path means reversing `verts`.
//
// If the player strays more than `range` from the polyline the path lets go and
// the camera falls back to whatever rule governs where the player actually is -
// a camera region if one contains them, the plain follow otherwise - and coming
// back within range re-acquires it. Every one of those transitions is a step in
// what the camera is aiming at, and the motion layer answers every step at a
// bounded acceleration, so none of them can lurch.
// One node of a camera path: a point the route passes through, plus the cubic
// Bézier tangent handles that shape the two edges meeting at it.
//
// The handles are OFFSETS from (x, y), in the path's local frame, and both are
// optional. An edge whose two facing handles are both absent is a straight
// segment, so a path authored as a plain polyline stores nothing extra and
// flattens to exactly its own verts - which is what every path drawn before
// handles existed is, and why adding them changed no level on disk.
//
// `in` points back toward the previous node and `out` toward the next, the way
// every pen tool states them, so a smooth node is one whose two handles are
// opposite: `in = -out`.
export interface CameraPathVert {
  x: number;
  y: number;
  inX?: number;
  inY?: number;
  outX?: number;
  outY?: number;
  // KEYS: per-node values of the path's target-shaping fields, so the framing
  // can change along the route - a tighter view through a corridor, a longer
  // lead down a drop. A node that carries one is a keyframe for THAT field
  // only; a node that carries none is transparent to it. Between two keyed
  // nodes the value is smoothstepped by arc length, before the first and past
  // the last it holds, and a field no node keys at all is the path-level
  // field, exactly as before keys existed (see `pathParamsAt`).
  //
  // On the nodes rather than at authored arc lengths because a node is what
  // the editor picks, drags, inserts, deletes and reverses, and a key that
  // rides its node survives every one of those; a key at `s = 12.3` names a
  // different place the moment any node before it moves. Putting a key
  // mid-edge is one gesture, since inserting a node changes the curve by
  // nothing.
  //
  // Same units and meaning as the path-level field of the same name; the
  // lengths are pixels on disk like everything else here.
  //
  // The first six shape the TARGET and are read at the committed lead origin;
  // the next five shape the GRIP - the corridor, its falloff band and the
  // release hysteresis - and are read at `sNear`, since that is where the range
  // is measured from (see `pathParamsAt`). `windBuffer` is read at `sNear` too:
  // it is about the route where the avatar hangs.
  viewportScale?: number;
  lookaheadX?: number;
  lookaheadY?: number;
  lookaheadBufferX?: number;
  lookaheadBufferY?: number;
  rangeX?: number;
  rangeY?: number;
  falloffX?: number;
  falloffY?: number;
  buffer?: number;
  // Seconds, and the one keyable field that is NOT a length: how long the
  // camera gives the player to react at the speed they are travelling (see
  // DEFAULT_PATH_REACTION). A target field, read at the committed lead origin.
  reactionTime?: number;
  windBuffer?: number;
}

export interface CameraPathData {
  x: number;
  y: number;
  rot: number;
  // Local-frame node list, >= 2 nodes, in order = direction of travel.
  // Same storage convention as ShapeData's poly: local to (x, y, rot).
  verts: CameraPathVert[];
  // Metres (pixels on disk) the player may stray from the polyline before the
  // path lets the camera go, per axis - the semi-axes of an ellipse around the
  // route, so the corridor is screen-shaped (see DEFAULT_PATH_RANGE_X/_Y,
  // which are what each falls back to).
  rangeX?: number;
  rangeY?: number;
  // How far past the range the path lets go GRADUALLY, per axis through the
  // same ellipse (see DEFAULT_PATH_FALLOFF_X/_Y). Both 0 = it lets go at the
  // range exactly, which is what it used to do.
  falloffX?: number;
  falloffY?: number;
  // The RETIRED scalar forms: one circular radius each. Folded into both axes
  // of the fields above by `scaleLevelData` (the one gate every level passes
  // through) and absent everywhere downstream of it - a level that authored a
  // circle keeps exactly the circle it authored.
  range?: number;
  falloff?: number;
  // How far ahead of the player the camera looks, per axis (see
  // DEFAULT_PATH_LOOKAHEAD_X/_Y, which are what each falls back to).
  lookaheadX?: number;
  lookaheadY?: number;
  // Slack in where that lead is measured from, so a swing does not slosh the
  // camera (see DEFAULT_PATH_LOOKAHEAD_BUFFER_X/_Y). Both 0 = track the
  // projection exactly.
  lookaheadBufferX?: number;
  lookaheadBufferY?: number;
  // Same semantics as the region fields of the same names - `blend` retired
  // with the hand-off clock, and dropped at the same gate.
  viewportScale?: number;
  blend?: number;
  // Extra release hysteresis outside `range`; absent = REGION_EXIT_MARGIN.
  buffer?: number;
  // Metres (pixels on disk) off the route over which two places on it count as
  // comparable to the soft projection (see DEFAULT_PATH_SOFTNESS, which is what
  // it falls back to). A property of the route's shape, so it is NOT keyable.
  softness?: number;
  // Seconds of warning the lead is stretched by at the speed the player is
  // travelling (see DEFAULT_PATH_REACTION). Keyable, and NOT a length, so the
  // format does not scale it.
  reactionTime?: number;
  // How far along the route a hanging avatar winds themselves up their line
  // before the camera's vertical lock lets go (see DEFAULT_PATH_WIND_BUFFER,
  // which is what it falls back to).
  windBuffer?: number;
  // Which rule wins against regions and other paths: the LOWEST number in force
  // wins, and rules tied at that number blend. Absent = 0, so a path and a
  // region that overlap at the default blend rather than one silencing the
  // other; a path that must govern the overlap outright says `-1`.
  //
  // Two PATHS tied at the winning number cannot blend - the camera rides one
  // route at a time (see `activeCameraRules`) - and the later of them takes the
  // seat, which is the one place authoring order still decides anything.
  priority?: number;
}

// A MINECART TRACK and its spawner (docs/minecarts.md): an authored curve that
// powered carts ride from its first node to its last, and the clock that sends
// them out. A `Track2D` node; its one body child is the cart, placed on the
// track where it sits on the rails, which is what says how high it rides and
// which way up it is - the spawner builds every cart from that body's data and
// mounts it on the line (`engine/track.ts`), so the template is never itself in
// the level.
//
// Spawns are on a FIXED clock, a slot every `interval` seconds from `phase`:
// a slot whose cart cannot go (the cap is reached, or the start of the track
// is not clear) is skipped, never delayed, so however a player holds a cart up
// the carts after it go out on the same beat and the spacing recovers as the
// held ones leave.
export interface TrackData {
  x: number;
  y: number;
  rot: number;
  // Local-frame nodes, >= 2, in order = the direction carts travel. The camera
  // path's node shape; keys are ignored.
  verts: CameraPathVert[];
  // Cruise speed, px/s on disk and m/s once scaled: what the drive holds the
  // wheels' rims at. Default `DEFAULT_TRACK_SPEED`.
  speed?: number;
  // The most the drive can pull with at the rims, newtons. Past what the
  // wheels' grip on the rail can pass on, the wheels slip and spark. Default
  // `DEFAULT_TRACK_PULL_G` times the cart's weight.
  pull?: number;
  // The wheels' grip on this track's rail: the static friction coefficient
  // the rolling wheels hold with (the sliding one keeps the steel pair's
  // ratio to it). A cart climbs no slope steeper than `atan(grip)`, whatever
  // its pull. A ratio, not a length. Default `WHEEL_STATIC_FRICTION` (0.35,
  // steel on steel: 19 degrees).
  grip?: number;
  // Seconds between spawn slots. Default `DEFAULT_TRACK_INTERVAL`.
  interval?: number;
  // The most carts on the track at once. Default `DEFAULT_TRACK_MAX`.
  max?: number;
  // Where in a slot the clock starts, in cycles (0..1). Default 0.
  phase?: number;
  // Distance between the two wheelsets along the line, px on disk. Default
  // `DEFAULT_TRACK_WHEEL_BASE`.
  wheelBase?: number;
  // The wheels' radius, px on disk (spin and slip are read at the rim).
  // Default `DEFAULT_TRACK_WHEEL_RADIUS`.
  wheelRadius?: number;
  // The radius of the bend the drawn cart takes out of the play plane when it
  // leaves the end of the line, px on disk. Render-only. Default
  // `DEFAULT_TRACK_EXIT_RADIUS`.
  exitRadius?: number;
  // After the bend away from the camera the drawn cart runs `exitDepth` (px
  // on disk) straight on into the depth, then takes a SECOND bend of the same
  // radius to run sideways again, toward screen `exitTurn` - so it leaves
  // behind the scenery at the side rather than shrinking into the background.
  // Render-only. Defaults: no straight between the bends, and turning back
  // the way the cart was travelling.
  exitDepth?: number;
  exitTurn?: "left" | "right";
  // The cart: a rigid body, in the track's level frame as authored.
  cart?: LevelBodyData;
  // The `Track2D` node this was compiled from, so an exit names its track.
  node?: string;
}

export const DEFAULT_TRACK_SPEED = 2;
export const DEFAULT_TRACK_PULL_G = 0.5;
export const DEFAULT_TRACK_INTERVAL = 6;
export const DEFAULT_TRACK_MAX = 3;
// The `minecart` model's at the half scale the level places it at
// (`tools/blender/mineshaft/build_minecart.py`: axles 2.01 m apart, wheels
// 0.405 m in radius).
export const DEFAULT_TRACK_WHEEL_BASE = 1.0;
export const DEFAULT_TRACK_WHEEL_RADIUS = 0.2;
export const DEFAULT_TRACK_EXIT_RADIUS = 1.5;


// A SHELTER: the FRONT WALL of an enclosed cave - the wall between the camera
// and the play space, cut away so the player can be seen, put back for the
// sun alone. It is never drawn; it casts the sun's shadow and nothing else, so
// the sun (which shines from the camera's side) stops lighting the rock faces
// that face the camera and the cave's inside, while the fill, the environment
// and the fog - the cave's blue-grey air - are untouched. RENDER-ONLY (see
// "Shelters" in docs/lighting-and-surfaces.md and `render3d/shelterCover.ts`).
//
// The shape is the wall's outline, drawn on the gameplay plane and standing
// `front` toward the camera from it, `SHELTER_THICKNESS` thick. Its shadow
// lands where the sun carries it: on the plane, offset along the sun's travel
// by front / |sunZ| (the editor draws that edge). A rect, a circle or any
// simple polygon, concave included. Local shape under (x, y, rot), as a
// camera region's is.
export interface ShelterData {
  x: number;
  y: number;
  rot: number;
  shape: ShapeData;
  // Metres (pixels on disk) the wall stands in front of the gameplay plane:
  // in front of every rock face it should shade, behind the camera.
  // Absent = DEFAULT_SHELTER_FRONT.
  front?: number;
}

// Where a shelter's wall stands with nothing authored, in metres in front of
// the plane: just in front of the river scene's most forward rock (2.3 m,
// Terrace.006), so it shades every rock face and the shadow's edge lands as
// near the drawn outline as it can.
export const DEFAULT_SHELTER_FRONT = 2.5;
// How thick the wall is, metres: a shadow needs a closed solid, not a size.
export const SHELTER_THICKNESS = 1;

// A FOG volume drawn on the gameplay plane (the `FogRegion2D` node): the air
// inside it thickens with depth from the camera by its own `amount` and takes
// its own `color`, at full strength inside, fading to zero over `falloff`
// metres INSIDE the edge. Overlapping regions do not add: a surface takes the
// thickest fog any region gives it, tinted by the regions in proportion to
// what each gives.
//
// `amount` and `color` belong to the region since the format-4 tree (the fog
// node owns its fog). Absent, they fall back to the level-wide
// `EnvironmentData.fogAmount` / `fogColor`, which is how a flat level and a
// format-3 tree wrote one fog for every region.
// Absent fogRegions keeps global fog; an explicit [] means no fog anywhere.
export interface FogRegionData {
  x: number;
  y: number;
  rot: number;
  shape: Extract<ShapeData, { kind: "rect" | "circle" }>;
  falloff?: number;
  // How much of `color` a surface FOG_REFERENCE_DISTANCE from the camera takes
  // on inside the region, a fraction as `EnvironmentData.fogAmount` is.
  amount?: number;
  color?: string;
  // A BOX OF AIR (since 2026-12-02, Tris: "make fog a 3D decoration that I
  // can translate/scale"): the outline above on the plane, `thickness` metres
  // through along z (pixels on disk), centred at depth `z` (metres toward the
  // camera, pixels on disk). In front of its front face and behind its back
  // there is no air, so the play space can stand clear of a haze lit up
  // behind it, and past its back there is neither haze nor shafts,
  // nor the light bake's sun in the air. No thickness: air through every
  // depth, from the camera on, as every region was before.
  z?: number;
  thickness?: number;
  // A rectangle's falloff edge by edge (metres, pixels on disk), in its own
  // frame before its turn (`top` is the edge at its least y, the level's y
  // running down); an edge left out takes `falloff`. A circle has one edge.
  falloffEdges?: FogFalloffEdges;
}
export interface FogFalloffEdges {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}
export const FOG_EDGES = ["left", "right", "top", "bottom"] as const;
export const DEFAULT_FOG_FALLOFF = 3; // metres; explicit values are pixels on disk

// A region's box (`z`, `thickness`) through a change of units, with the
// retired `start` and `depth` of 2026-12-02 (how far behind the plane its air
// began, and reached) folded in as the box between them: an air that began at
// `start` and ran on is a box from there to FOG_FOLD_BACK metres behind the
// plane, past any level's deepest rock.
export const FOG_FOLD_BACK = 40;
function foldedBox(r: FogRegionData, factor: number): Pick<FogRegionData, "z" | "thickness"> {
  const old = r as FogRegionData & { start?: number; depth?: number };
  if (r.thickness === undefined && (old.start !== undefined || old.depth !== undefined)) {
    // In the units given: `factor` takes them to the ones returned.
    const front = old.start !== undefined ? -old.start : 0;
    const back = old.depth !== undefined ? -old.depth : -FOG_FOLD_BACK / factor;
    const near = Math.max(front, back), far = Math.min(front, back);
    return { z: ((near + far) / 2) * factor, thickness: (near - far) * factor };
  }
  return {
    ...(r.z !== undefined ? { z: r.z * factor } : {}),
    ...(r.thickness !== undefined ? { thickness: Math.max(0, r.thickness * factor) } : {}),
  };
}

// The z (three's world, +z toward the camera) a region's air begins and ends
// at: its box's front and back faces, or (no thickness) null and null, the
// air from the camera through every depth.
export function fogAirSpan(r: Pick<FogRegionData, "z" | "thickness">): { startZ: number | null; endZ: number | null } {
  if (r.thickness === undefined) return { startZ: null, endZ: null };
  const z = r.z ?? 0, half = Math.max(0, r.thickness) / 2;
  return { startZ: z + half, endZ: z - half };
}

// Each of a region's four falloffs, metres: its own edge's where authored,
// else its `falloff`, else the default; never negative.
export function fogFalloffs(r: Pick<FogRegionData, "falloff" | "falloffEdges">): Record<(typeof FOG_EDGES)[number], number> {
  const base = Math.max(0, r.falloff ?? DEFAULT_FOG_FALLOFF);
  const e = r.falloffEdges ?? {};
  const at = (v: number | undefined): number => (v === undefined ? base : Math.max(0, v));
  return { left: at(e.left), right: at(e.right), top: at(e.top), bottom: at(e.bottom) };
}

// Default glyph height of a text note, in scene pixels.
export const DEFAULT_NOTE_TEXT_SIZE = 12;

// Thickness of an arrow note's pick band, in scene pixels. An arrow is a
// segment, but it is stored as a box (length × this) so it moves, rotates,
// rubber-bands and hit-tests through exactly the same code as every other item.
export const NOTE_ARROW_THICKNESS = 20;

// An authoring note: a text box or an arrow, drawn only in the level editor.
// Notes exist to record *why* a piece of geometry is placed the way it is, so
// that it is not later removed as arbitrary. Nothing in the simulation or the
// game renderer reads this list — it is the one part of a level file that is
// deliberately invisible in play.
//
// A note is always a rectangle (a circular note has no meaning), so it carries
// `w`/`h` directly rather than a ShapeData. For an arrow those are the segment's
// length and its pick band: the arrow runs along the item's local +X, from
// (-w/2, 0) to (+w/2, 0), with the head at the +X end, so `rot` aims it.
export interface NoteData {
  kind: "text" | "arrow";
  x: number;
  y: number;
  rot: number;
  w: number;
  h: number;
  // Text notes: the note body (may contain newlines). Absent on an arrow.
  text?: string;
  // Text notes: glyph height in pixels. Absent = DEFAULT_NOTE_TEXT_SIZE.
  size?: number;
}

// A NAMED SPAWN POINT: `?checkpoint=<name>` starts the run here instead of at
// `player`, so an area halfway through a level can be played over and over
// without swinging out to it first - and a killzone reset lands back at the same
// checkpoint rather than at the level's start, since the app resolves the name
// once and every rebuilt level is built from the moved spawn.
//
// It is a POINT and nothing more: a checkpoint carries no pose, no velocity and
// no chain state, because the thing it stands for is "start here", which is what
// `player` already means. A run from a checkpoint is an ordinary run of a level
// whose spawn has moved, and that is what makes it worth having - a bundle
// recorded from one replays like any other, since the moved spawn is baked into
// the data the recording embeds.
//
// The name is the URL's, so it is matched trimmed and case-insensitively: a
// playtester is typing it into an address bar from memory, and `?checkpoint=Vines`
// failing silently against `vines` would read as the feature being broken.
export interface CheckpointData {
  // What `?checkpoint=` names. A blank one is an unfinished edit rather than an
  // error: it is kept on disk (see `scaleLevelData`) and simply matches nothing,
  // as does the second of two checkpoints sharing a name - the lookup takes the
  // first. The editor is where both are reported (see `buildNotesGroup`).
  name: string;
  x: number;
  y: number;
}

// The checkpoint a name asks for, or null for no name, a blank one, or one the
// level does not contain. Matching is what `CheckpointData.name` describes.
export function findCheckpoint(
  checkpoints: readonly CheckpointData[] | undefined,
  name: string | null | undefined,
): CheckpointData | null {
  const want = name?.trim().toLowerCase();
  if (!want) return null;
  return checkpoints?.find((c) => c.name.trim().toLowerCase() === want) ?? null;
}

// The level with its spawn MOVED to the named checkpoint - the one operation
// `?checkpoint=` is. It works on the raw (on-disk, pixel) form rather than on a
// scaled level, because it is applied where a level is chosen and before it is
// built, so the moved spawn reaches everything downstream that reads
// `data.player`: the sim, a reset, the 3D camera's first frame and an exported
// bundle alike.
//
// A name that matches nothing leaves the data untouched and says so with the
// names that would have worked, because the alternative is a playtester staring
// at the start of the level wondering which half of the URL was wrong.
export function spawnAtCheckpoint(source: RawLevelData, name: string | null | undefined): RawLevelData;
export function spawnAtCheckpoint(source: LevelSource, name: string | null | undefined): LevelSource;
export function spawnAtCheckpoint(
  source: LevelSource,
  name: string | null | undefined,
): LevelSource {
  if (!name?.trim()) return source;
  // A tree is moved as the flat level it compiles to, whose spawn and
  // checkpoints are fields of their own.
  const data = flatLevelOf(source);
  const hit = findCheckpoint(data.checkpoints, name);
  if (!hit) {
    const known = (data.checkpoints ?? []).map((c) => c.name).join(", ");
    console.warn(
      `[checkpoint] no checkpoint named "${name}" in this level; starting at the spawn. ` +
        (known ? `Known checkpoints: ${known}.` : "This level has no checkpoints."),
    );
    return source;
  }
  // The opening - the rolling entry, or the recorded arrival - is dropped with
  // the move, and that is what a checkpoint means: an opening is how the LEVEL
  // starts, and a checkpoint is explicitly not the opening, it is a place to be
  // dropped into, ready to play. Kept, the entry would put the ball an entry's
  // length to one side of the point that was asked for, inside whatever stands
  // there, and the arrival would ignore the point entirely and play seven
  // seconds of somewhere else.
  return spawnMovedTo(source, { x: hit.x, y: hit.y });
}

// The level opened at `at` (world, the level's units), with no opening (see
// `spawnWithoutEntry`), or with no opening where it stands when `at` is null.
// A tree stays a tree - its look is in it and nowhere else - with its
// `Spawn2D` taken out of wherever it sat and put at the top level, in the
// world frame; a flat level moves its `player`.
export function spawnMovedTo(source: LevelSource, at: { x: number; y: number } | null): LevelSource {
  if (!isLevelTree(source)) return spawnWithoutEntry(at ? { ...source, player: { ...source.player, ...at } } : source);
  const where = at ?? (() => {
    const p = normalizeLevelData(source).player;
    return { x: p.x, y: p.y };
  })();
  let spawn: (LevelNode & Record<string, unknown>) | null = null;
  const without = (list: readonly LevelNode[]): LevelNode[] =>
    list.flatMap((n) => {
      if (n.type === "Spawn2D" && !spawn) {
        spawn = n as LevelNode & Record<string, unknown>;
        return [];
      }
      return [n.children ? ({ ...n, children: without(n.children) } as LevelNode) : n];
    });
  const nodes = without(source.nodes);
  if (!spawn) return source;
  const { roll: _roll, arrival: _arrival, x: _x, y: _y, rot: _r, ...kept } = spawn as Record<string, unknown>;
  return { ...source, nodes: [{ ...kept, x: where.x, y: where.y } as unknown as LevelNode, ...nodes] };
}

// THE FLAT LEVEL a source is: a tree compiled (`normalizeLevelData`, its node
// references and tree left off), a flat level as it is. What the sim reads,
// and only that (the look is the tree's, `compileLevel`): for code that reads
// or patches a level's flat fields - its spawn, its checkpoints, its bodies.
export function flatLevelOf(raw: LevelSource): RawLevelData {
  if (!isLevelTree(raw)) return raw;
  const { tree: _tree, ...flat } = normalizeLevelData(raw);
  return {
    ...flat,
    bodies: flat.bodies.map(({ node: _n, ...b }) => ({
      ...b,
      objects: b.objects.map(({ node: _o, ...o }) => o as SceneObjectData),
    })),
  };
}

// THE LEVEL A RECORDING EMBEDS: the tree with every placed prefab expanded,
// so it replays - and draws - as played whatever the prefabs it placed become
// later, and needs no library to be read. A flat level (a hand-written
// sandbox) travels as it is.
export function embeddedLevelOf(raw: LevelSource): LevelSource {
  if (!isLevelTree(raw)) return raw;
  const tree = upgradeTree(raw);
  return { ...tree, format: LEVEL_FORMAT, nodes: compileLevel(tree).nodes };
}

// The level with NO OPENING: neither the rolling entry nor the recorded
// arrival, so the ball stands at its spawn and the run is the player's from the
// first frame (see `SpawnData.roll` and `SpawnData.arrival`).
//
// One operation with two callers, and both are places a run is deliberately not
// being OPENED: a start from a checkpoint (above) and the editor's ▶ Test,
// which is a spot-check of the geometry being edited rather than a run.
//
// It is taken out of the DATA rather than skipped in the driver, which is the
// property worth keeping: every path downstream - the sim, a reset, the camera's
// first frame, an exported bundle - then describes the same run, so a recording
// made from either replays as what was played.
//
// The same object back when there is no opening to drop, so a level that
// authors none passes through untouched.
export function spawnWithoutEntry<T extends RawLevelData>(data: T): T {
  if (!data.player.roll && !data.player.arrival) return data;
  const { roll: _roll, arrival: _arrival, ...player } = data.player;
  return { ...data, player };
}

// The light and air a level is played in (`render3d/environment.ts`). Every
// field is OPTIONAL and every default is the mood the game already had, so a
// level authored before this block looks exactly as it did.
//
// Nothing in it is a length, which is deliberate rather than lucky. A sun
// direction is a direction and the colours are colours, so the whole block passes
// through `scaleLevelData` untouched. Anything added here should keep that
// property: a fog density in 1/metres, say, is an inverse length and would have
// to be scaled the OTHER way, which is a trap worth designing out rather than
// commenting on.
export interface EnvironmentData {
  // Direction the sunlight TRAVELS, in the sim's own frame (x right, y down),
  // plus a z toward the camera. Not normalised; absent = a warm sun from the
  // upper left and slightly in front, which is the reference look's key light.
  sunX?: number;
  sunY?: number;
  sunZ?: number;
  sunColor?: string;
  // Multiplier on the sun's default strength. 0 is an overcast level lit by the
  // sky alone, which is a legitimate thing to author - and it is how a level
  // that is UNDERGROUND says so: at 0 no `DirectionalLight` is created at all,
  // so there is no shadow map to render and no sun lobe in the generated
  // environment, and what lights the level is whatever its own light objects put
  // in it. See `render3d/environment.ts`.
  sunIntensity?: number;
  // Hemisphere fill: the sky above and the bounce off whatever is below.
  skyColor?: string;
  groundColor?: string;
  fillIntensity?: number;
  // How much of the generated environment is let in. It is what gives a surface
  // something to REFLECT, so a roughness map means anything and a metal is not
  // a dark dead shape - but image-based lighting contributes diffuse as well as
  // specular, so it is also an ambient term. Absent = ENV_INTENSITY.
  //
  // An UNDERGROUND level is the reason this is authorable rather than a
  // constant. Turning the sun off is not on its own enough to make a room read
  // as underground: an environment at the default strength goes on lighting
  // every surface from every direction, so the level is dim but still lit from
  // nowhere, which is exactly the flat look a lamp is meant to replace. Dropped
  // near zero, what is left is what the level's own lights reach, and a surface
  // outside their range goes black - which is what the geometry framing a
  // corridor is supposed to do.
  envIntensity?: number;
  // A CAPTURED sky to be lit by, in place of the one the renderer generates from
  // the three colours above: a key into `HDRI_ASSETS` (`render3d/assets.ts`), or
  // absent for the generated one.
  //
  // What it buys is everything a real sky has that a vertical gradient with a
  // lobe in it does not - a horizon with a shape, a bright side and a shaded
  // side, bounce off whatever the ground is made of - and what a surface
  // reflects is the whole of that rather than a smear. It costs a download,
  // which is why it is a per-level choice and not the default: a level that
  // names none is dressed by arithmetic, exactly as it always was.
  //
  // The sun is UNCHANGED by it and stays authored above. An environment map is
  // light from every direction at once, so it has no shadow to cast; the sharp
  // shadow that says a level is outdoors is still the `DirectionalLight`, and
  // pointing it where the sky's own sun is (`hdriRotation` turns the sky, the
  // three `sun dir` fields turn the light) is what makes the two agree.
  //
  // A name this build has no asset for falls back to the generated sky rather
  // than to nothing, which is the same rule an unknown `texture` follows.
  hdri?: string;
  // Which way round the sky is, in degrees about the vertical axis. A capture
  // faces wherever the camera was pointing when it was taken, and a level is
  // built facing wherever it is built facing; this is the one number that puts
  // the sky's sun on the same side as the level's.
  hdriRotation?: number;
  // Draw the sky BEHIND the level as well as reflecting it. Off by default,
  // because the two are different jobs with different resolution needs: the
  // reflection is convolved down to a 256-wide mip chain and a 1k capture is
  // ample, while the background is magnified by the camera's narrow lens and a
  // 1k one is visibly soft. Turning it on with a bigger capture is a level
  // decision (see `assets:optimize-hdri --size`), so the flag is here and the
  // fallback is `backgroundColor` as before.
  hdriBackground?: boolean;
  // What is behind everything. Absent = the page's own background, so the 3D
  // scene's horizon and the letterbox bars agree and the frame does not read as
  // a window cut into a different game.
  backgroundColor?: string;
  // Air, thickening with distance from the CAMERA (see `render3d/environment.ts`).
  //
  // `fogAmount` is how much of the fog colour a surface `FOG_REFERENCE_DISTANCE`
  // from the camera takes on - 20 m, about where the gameplay plane sits - so 0
  // (and absent) is no fog at all, which is what every level authored before
  // these fields gets. Everything nearer takes less and everything further
  // takes more, on the exponential law that says so.
  //
  // It is a FRACTION rather than a density, and that is the point rather than a
  // simplification. A density is in 1/metres - an inverse length, the one thing
  // this block must not contain (see the note above it), since it would have to
  // be scaled the opposite way from every other number in the file. A fraction
  // passes through `scaleLevelData` untouched like the colours and the sun
  // direction, and the metres it is measured over live once, in the renderer.
  fogAmount?: number;
  // Absent = `backgroundColor`, which is what aerial perspective means: distance
  // fades into whatever is behind everything, rather than into a second colour
  // that has to be kept in step with it by hand.
  fogColor?: string;
}

// The 3D camera a level is seen through (`render3d/space.ts`). Both fields are
// optional and absent is the camera every level had before the block existed.
//
// It is a sibling of the environment block rather than part of it because
// `zOffset` is a LENGTH, and the environment block holds none by design (see
// EnvironmentData): this one is scaled like the geometry is.
//
// Neither field changes how much of the world the 2D view shows. The camera
// regions and the zoom still decide that, and the 3D camera is still placed
// from them every frame; these say what lens it wears and how far along z it
// stands from where that placement would put it.
export interface LevelCameraData {
  // Focal length in MILLIMETRES, as a 35 mm-equivalent lens: the vertical field
  // of view is 2 atan(12 / focalLength), a full-frame sensor being 24 mm tall.
  // Absent = the 34 deg lens (`FOV_Y_DEG`), about 39 mm. Longer flattens the
  // scene toward orthographic and shorter deepens it; the gameplay plane is
  // framed the same either way, because the camera dollies to keep it so.
  //
  // A lens property rather than a distance in the level, so NOT scaled between
  // pixels and metres.
  focalLength?: number;
  // How far the camera stands along z from where the zoom puts it, positive
  // toward the viewer (scene pixels on disk, metres in the sim). Equivalently,
  // the depth that is framed exactly as the 2D view frames the gameplay plane:
  // at 0 that depth IS the gameplay plane, and every 2D overlay (the reticle,
  // the area glyphs, the editor's handles) sits exactly on it. At anything
  // else the gameplay plane is drawn a little smaller (positive) or larger
  // (negative) than the overlay describing it.
  zOffset?: number;
}

// WHERE A RUN STARTS, and how. The point is the avatar's centre; `radius` is
// the avatar it is the centre of (the ball plays a multiple of it - see
// `BallLevel.BALL_RADIUS_SCALE`).
//
// `hang` is the only thing here that is not geometry, and it is a property of
// the SPAWN rather than of the level or the controller: one arena may open on a
// ball already on its anchor and the next on one sitting on the floor, and a
// level that says nothing starts the way every level always has.
export interface SpawnData {
  x: number;
  y: number;
  radius: number;
  // Start the ball & chain ALREADY ANCHORED: at build the chain is thrown
  // straight up from the spawn through the hook's own swept attach, and bites
  // the first surface within the chain's reach (see
  // `BallPlayer.anchorOverhead`). The ball then hangs at exactly the length
  // that throw paid out, so a spawn placed under a ledge opens the level on a
  // dead hang and one placed off to the side of it opens mid-swing.
  //
  // Absent (and false) is the ball on its feet with the chain stowed, which is
  // what every level authored before this field does - and what a spawn with
  // nothing overhead within reach gets, since the throw finds nothing to bite.
  // A ball that starts hanging is authored by MOVING THE SPAWN off the floor:
  // the flag anchors the chain, it does not lift the ball.
  //
  // Ignored by the grapple controller, which has no chain to spawn on.
  hang?: boolean;
  // Open the level on the ball ROLLING IN: an offset along x (pixels on disk,
  // metres in the sim) from the spawn to the point the ball is actually placed
  // at, negative to come in from the left and positive from the right. The ball
  // is set rolling from there toward the spawn at `BallLevel.ENTRY_SPEED`, and
  // the player's aim and deploy do nothing until it arrives (see
  // `BallLevel.rollingIn`). The spawn is still where the run starts in the sense
  // that matters: it is where the player takes the ball over.
  //
  // It is a length rather than a speed because the speed is the one number that
  // has to read the same in every level - an entry is a piece of the game's
  // feel, not of this arena - while how long the player watches before they are
  // handed the ball is exactly the arena's business: the further out the offset,
  // the longer the entry.
  //
  // The CAMERA stands at the spawn for the whole entry rather than following
  // the ball in (see `BallLevel.cameraRenderPosition`), so the offset is also
  // how far off the standing frame the ball starts: past about 4.8 m it begins
  // out of shot entirely, and at 2 to 4 it rolls in from the edge of it.
  //
  // Absent (and 0) is the ball standing at its spawn, which is every level
  // authored before the field. Ignored by the grapple controller, and ignored
  // beside `hang` - a ball that starts on its anchor has nothing to roll in on.
  //
  // Dropped outright where the run is deliberately not being opened: a start
  // from a checkpoint (`spawnAtCheckpoint`) and a ▶ Test in the editor
  // (`startTest`). Both drop it from the DATA rather than skipping it in the
  // driver, so a bundle either one exports describes the run that was played.
  roll?: number;
  // Open the level on a RECORDED RUN: the name of an input stream in
  // `level/arrivals.ts`, played back by the sim from the point the recording
  // started, with the player's hands off the ball until it is spent (see
  // `BallLevel.startArrival` and docs/ball-rolling.md#the-recorded-arrival).
  //
  // A name rather than the frames themselves, for the reason a texture is a
  // name: seven seconds of input is twenty-four kilobytes, the editor writes
  // this file every 750 ms while it is open, and an opening is authored by
  // PLAYING it and running `scripts/make-arrival.ts` over the bundle - never by
  // hand, and never in the level file.
  //
  // It REPLACES the roll above rather than joining it: an arrival says where
  // the ball is, what it does and how long that takes. The spawn stays what it
  // always was, the point the player takes the ball over at - here that is
  // where a RESET puts them, since where an arrival hands over is wherever the
  // recorded run ended up.
  //
  // Dropped with `roll`, and in the same two places, for the same reason: a
  // checkpoint start and the editor's ▶ Test are not the level's opening.
  arrival?: string;
}

// WHAT A LEVEL IS, as the level select needs to know it: a name to show, and
// whether it is on the list at all.
//
// It is a block of its own rather than three fields on `LevelData` for the
// reason `environment` is: these say nothing about the geometry, nothing scales,
// and grouping them means the editor's Level panel, the registry's listing and
// the lint are all reading one object. Everything in it is optional, so every
// level authored before the block is a listed level named after its file.
export interface LevelMetaData {
  // What the level select shows. Absent = the registry id, which is what a
  // level that has not been named yet reads as.
  title?: string;
  // The one level shown first, above the rule. Exactly one LISTED level may
  // set it (`cli levels` is what holds that), and an unlisted level setting it
  // is simply not on the list to be first on.
  intro?: boolean;
  // Off the level select; still playable by `?level=`. The sandboxes set it:
  // they are instruments rather than levels, and none of them has a finish.
  unlisted?: boolean;
}

// The light the level's glowing decorations and models throw, baked in Cycles
// by the editor's "Bake light" (src/formation/lightBake.ts,
// docs/lighting-and-surfaces.md "Baked emission"): the store folder the bake
// is in, named by the hash of what was baked. Nothing in it is a length.
export interface BakedLightRef {
  hash: string;
  // The quality it was baked at ("draft", "preview", "final"), which the
  // editor needs to tell an out-of-date bake from one at another quality.
  quality?: string;
}

export interface LevelData {
  player: SpawnData;
  bodies: LevelBodyData[];
  // What the level select shows (see `LevelMetaData`). Absent = a listed level
  // named after its file, which is every level authored before the block.
  meta?: LevelMetaData;
  // Camera-behaviour volumes (see CameraRegionData). Absent = the camera just
  // follows the avatar, which is what every level authored before this field did.
  cameraRegions?: CameraRegionData[];
  // Camera paths (see CameraPathData). Absent = the rule set is regions-only,
  // which is every level authored before this field.
  cameraPaths?: CameraPathData[];
  // Minecart tracks and their spawners (see TrackData). Absent = none.
  tracks?: TrackData[];
  // The volumes the sky does not reach (see ShelterData). Render-only. Absent
  // = none, and the whole level is under the sky the environment authors.
  shelters?: ShelterData[];
  fogRegions?: FogRegionData[];
  // Editor-only annotations (see NoteData). Never read by the sim or the game
  // renderer, so a level plays identically with or without them.
  notes?: NoteData[];
  // Named spawn points (see CheckpointData). Read only where a level is chosen,
  // to move `player` before the level is built, so a level plays identically
  // with or without them unless `?checkpoint=` asks for one.
  checkpoints?: CheckpointData[];
  // Chains strung between pairs of bodies (see ChainData). Absent = a level with
  // no chains, which is every level authored before this field.
  chains?: ChainData[];
  // Vines hanging from single anchors (see VineData). Absent = a level with no
  // vines, which is every level authored before this field.
  vines?: VineData[];
  // Light and air for the 3D renderer (see EnvironmentData). Render-only, and
  // absent means the defaults, so the 2D renderer and every existing level are
  // untouched by it.
  environment?: EnvironmentData;
  // The 3D camera's lens and depth (see LevelCameraData). Render-only like the
  // environment, and absent means the camera every level had before it.
  camera?: LevelCameraData;
  // The level's BAKED LIGHT (see BakedLightRef). Render-only; absent is none.
  bakedLight?: BakedLightRef;
  // How brightly the level's bouncy mushrooms glow, a multiplier on their
  // emission (`MUSHROOM_EMISSION`, `mushroomGlowOf`): what they show, and so
  // what they throw into the light bake, where it is part of what was baked.
  // Render-only and not a length; absent is 1.
  mushroomGlow?: number;
  // Which revision of this format the level was written in (`LEVEL_FORMAT`).
  // Absent is 1. It exists for the one migration that cannot be read off the
  // data itself (see `withDebugFromGreybox`), and `normalizeLevelData` always
  // stamps the current one, so a level that has crossed the gate says so.
  format?: number;
  // The node tree this level was compiled from, prefab instances expanded
  // (`compileLevel`), in the same units as the rest. What the 3D renderer
  // draws the level's rock, decorations, models and lights from, each in its
  // node's frame under its parent's (plans/node-tree.md "Rendering"). Never
  // read by the sim, and never written to disk in this form.
  tree?: LevelNode[];
}

// The current revision of the level format (`LevelData.format`).
//
// 2: a collision piece is drawn in 3D only by its own `debug` switch. Before
// it, a level that named no scene drew every piece of every solid body as a
// grey box, by an implicit rule a piece could not opt out of.
//
// 3: the level is a NODE TREE on disk (`LevelTree`, plans/node-tree.md), the
// flat form only what it compiles to. One number line for both forms, so it
// is `TREE_FORMAT` too (nodeCases holds them equal): a flat level stamped 3
// is one compiled from a tree, and every fold below 3 has been applied.
//
// 4: the level's light is NODES (a `Sun` and an `Environment`) and each fog
// region owns its fog (`FogRegionData.amount` / `color`); the background is a
// level property. The flat form is unchanged: what a format-4 tree compiles
// to is read exactly as a format-3 one was.
export const LEVEL_FORMAT = 4;

// ---------------------------------------------------------------------------
// The retired flat form
// ---------------------------------------------------------------------------
//
// What levels on disk (and the generated `levelData.ts`) still carry, kept here
// because reading it is a permanent obligation and not a transitional one: the
// Godot extractor writes it, so the flat form is still an INPUT to this project
// even after every hand-authored level has been rewritten.
//
// `normalizeLevelData` is the single gate, and it runs inside `scaleLevelData`
// rather than at each loader, because that is the one thing a level cannot reach
// the sim (or the editor) without passing through - the conversion between the
// pixels on disk and the metres everything downstream is written in. A migration
// a caller can forget is a migration that is missing wherever a new caller is
// added, and every failure here is silent: a hook-proof wall builds as an
// ordinary static and starts catching the hook it has repelled since the level
// was designed, a dropped background list is decoration that vanishes with
// nothing to report, and a dropped light list is a level that goes dark.

// The retired per-entry visual. Its seven LIGHT-shaped fields are read here and
// turned into a light object; the three APPEARANCE ones carry straight over.
export interface LegacyVisualData {
  kind?: "auto" | "mesh" | "none";
  mesh?: string;
  offsetX?: number;
  offsetY?: number;
  offsetZ?: number;
  rotX?: number;
  rotY?: number;
  rotZ?: number;
  scale?: number;
  depth?: number;
  texture?: string;
  tileScale?: number;
  tileOffsetX?: number;
  tileOffsetY?: number;
  bevel?: number;
  emissive?: string;
  emissiveIntensity?: number;
  // The seven that described a light in disguise.
  emissiveRange?: number;
  emissiveTexture?: string;
  emissiveDirX?: number;
  emissiveDirY?: number;
  emissiveDirZ?: number;
  emissiveAngle?: number;
  emissivePenumbra?: number;
  emissiveShadow?: boolean;
  emissiveFlicker?: number;
}

export interface LegacyBodyData {
  kind: BodyKind | typeof LEGACY_IMPERMEABLE;
  impermeable?: boolean;
  collision?: boolean;
  x: number;
  y: number;
  rot: number;
  shape: ShapeData;
  color?: string;
  opacity?: number;
  friction?: number;
  material?: string;
  soundMaterial?: string;
  thickness?: number;
  force?: number;
  flow?: number;
  drag?: number;
  group?: string;
  visual?: LegacyVisualData;
}

// The retired background list, older still: decoration before it was a flag, and
// a flag before it was the absence of a collision object.
export interface LegacyBackgroundData {
  x: number;
  y: number;
  rot: number;
  shape: ShapeData;
  color?: string;
  opacity?: number;
  group?: string;
  visual?: LegacyVisualData;
}

// The retired top-level light list: a light with no parent, which is what made a
// lamp two authored things that could disagree.
export interface LegacyLightData {
  kind?: "point" | "spot";
  x: number;
  y: number;
  z?: number;
  color?: string;
  intensity?: number;
  range?: number;
  angle?: number;
  penumbra?: number;
  dirX?: number;
  dirY?: number;
  dirZ?: number;
  castShadow?: boolean;
  shadowNear?: number;
  flicker?: number;
}

// What a file may contain: either form, in any mixture. Everything downstream of
// `normalizeLevelData` sees `LevelData` and none of this.
export interface RawLevelData {
  player: SpawnData;
  bodies: (LevelBodyData | LegacyBodyData)[];
  meta?: LevelMetaData;
  backgrounds?: LegacyBackgroundData[];
  lights?: LegacyLightData[];
  cameraRegions?: CameraRegionData[];
  cameraPaths?: CameraPathData[];
  tracks?: TrackData[];
  shelters?: ShelterData[];
  fogRegions?: FogRegionData[];
  notes?: NoteData[];
  checkpoints?: CheckpointData[];
  chains?: (ChainData | LegacyChainData)[];
  vines?: VineData[];
  environment?: EnvironmentData;
  camera?: LevelCameraData;
  // The retired Blender scene a level was dressed in (plans/node-tree.md
  // "What Blender drops"). Read for one thing only: a format-1 level that named
  // one drew no grey box (`withDebugFromGreybox`), so a recorded bundle of one
  // still replays with the look it was played in.
  scene?: string;
  format?: number;
}

// Anything a level may be read from: the flat form in any of its retired
// shapes, or the node tree (format 3, `nodes.ts`).
export type LevelSource = RawLevelData | LevelTree;

function isLegacyBody(b: LevelBodyData | LegacyBodyData): b is LegacyBodyData {
  return !Array.isArray((b as LevelBodyData).objects);
}

// The DERIVED light a glowing shape used to throw, written out as the light
// object it always was. Only a shape that actually emitted and actually reached
// gets one - `emissiveRange: 0` was the opt-out, and it stays one by producing no
// light rather than by a field that says so.
//
// It is a `spot` because that is what the derived light was, aimed by the same
// defaults: -z, into the level where the geometry is. What is NOT reproduced is
// the two rules that made the derived light guess - the reach derived from the
// glow as a square root, and the source pushed clear of the emitting face - and
// both are deliberate. A migrated lamp gets its reach written out explicitly, so
// a number that used to be inferred is now visible and adjustable; and the
// stand-off is `DEFAULT_LIGHT_Z`, since an object placement is a place rather
// than a thing to be nudged off a bounding box that is not known until a GLB
// arrives.
function lightFromLegacyEmissive(v: LegacyVisualData | undefined): LightObjectData | null {
  if (!v?.emissive) return null;
  const glow = Math.max(0, v.emissiveIntensity ?? 1);
  if (glow <= 0) return null;
  const range = v.emissiveRange !== undefined ? Math.max(0, v.emissiveRange) : LEGACY_EMISSIVE_RANGE * Math.sqrt(glow);
  if (range <= 0) return null;
  return {
    type: "light",
    kind: "spot",
    ...(v.offsetX !== undefined ? { x: v.offsetX } : {}),
    ...(v.offsetY !== undefined ? { y: v.offsetY } : {}),
    color: v.emissive,
    intensity: glow * LEGACY_EMISSIVE_GAIN,
    range,
    angle: v.emissiveAngle ?? LEGACY_EMISSIVE_ANGLE,
    penumbra: v.emissivePenumbra ?? LEGACY_EMISSIVE_PENUMBRA,
    // dirY and dirZ are written even at zero, because a LIGHT object's defaults
    // are not the retired emissive's: absent `dirY` means 1 (down the level) and
    // absent `dirZ` means 0, where a glowing shape aimed (0, 0, -1) into it. dirX
    // defaults to 0 on both sides, so writing it would be noise.
    ...(v.emissiveDirX ? { dirX: v.emissiveDirX } : {}),
    dirY: v.emissiveDirY ?? 0,
    dirZ: v.emissiveDirZ ?? -1,
    ...(v.emissiveShadow === true ? { castShadow: true } : {}),
    ...(v.emissiveFlicker !== undefined ? { flicker: v.emissiveFlicker } : {}),
  };
}

// The retired derived light's own constants, frozen here rather than imported
// from `render3d/lights.ts`. A migration has to reproduce what the OLD build
// did, and a constant the new renderer is still free to re-tune is not that: if
// `DEFAULT_LIGHT_RANGE` is changed tomorrow, every level migrated the day after
// would come out differently from every level migrated today.
//
// They are in scene PIXELS, because a migration runs on the file's own units.
const LEGACY_EMISSIVE_GAIN = 14;
const LEGACY_EMISSIVE_RANGE = 600;
const LEGACY_EMISSIVE_ANGLE = 55;
const LEGACY_EMISSIVE_PENUMBRA = 0.6;

// Fold every retired form into what it now is. Idempotent, and a no-op for a
// level already in the nested form, so it costs nothing to run on the way out as
// well as on the way in.
//
// THE ORDERING IS LOAD-BEARING and it is what makes the migration bit-identical.
// A group's body is emitted where its FIRST member sat, which is exactly where
// `groupRuns` used to emit it, so `World.add` stamps the same `buildIndex` on
// the same body and every recorded replay - which names bodies by build order -
// replays unchanged. Panels are APPENDED after the bodies for the same reason
// they always were, and the retired light list after those, since neither builds
// anything and neither can therefore move a build index.
//
// THE GATE. A node tree (format 3) compiles; anything else is folded into the
// flat form it now is, migrated into a tree and compiled, so there is one
// path from a level to the sim (`compileLevel`) and the round trip that proves
// it changes nothing (`cli nodes`) is the path every load takes.
export function normalizeLevelData(raw: LevelSource): LevelData {
  const compiled = compileLevel(loadLevelTree(raw));
  return { ...compiled.data, tree: compiled.nodes };
}

// The authored view of any level: the tree itself, or the flat form migrated
// into one. What the editor, the renderer and the formation tools read.
export function loadLevelTree(raw: LevelSource): LevelTree {
  if (isLevelTree(raw)) return upgradeTree(raw);
  return migrateToTree(normalizeFlat(raw), { isMover });
}

// The migrated body's own origin is (0, 0, 0) and its objects keep the world
// placements the flat entries carried. That is not laziness, it is the only
// choice that is bit-identical: `buildLevelBodies` puts the engine origin at the
// combined centre of mass and takes each piece's offset from there, so an
// authored origin of zero leaves that arithmetic reading exactly the numbers it
// read before, down to the last bit. Re-origining a migrated body onto its
// centre of mass would round every offset through a rotation and back.
//
// Since the node tree (plans/node-tree.md) this is the LEGACY half of the gate:
// what it returns is migrated into a tree and compiled back out
// (`normalizeLevelData`), so every level reaches the sim through
// `compileLevel` whatever form it was written in.
export function normalizeFlat(raw: RawLevelData): LevelData {
  const legacyBodies = raw.bodies.some(isLegacyBody);
  const panels = raw.backgrounds ?? [];
  const lights = raw.lights ?? [];
  if (!legacyBodies && panels.length === 0 && lights.length === 0) {
    return finish(raw, raw.bodies as LevelBodyData[], (i) => i);
  }

  const bodies: LevelBodyData[] = [];
  // Where each retired entry index ended up, so `ChainData` can be renumbered:
  // several entries of one group became one body, which is what a group always
  // meant and what the chain list could not say.
  const bodyOfEntry: number[] = raw.bodies.map(() => -1);

  // The retired background list is folded into the ENTRIES first, as the
  // non-colliding bodies it was already migrated to before this format existed,
  // so there is one grouping pass rather than two.
  //
  // It has to be one pass, because a panel carries the same `group` tag a body
  // does and a panel welded onto a crate is exactly what the tag was for: a
  // backdrop swinging with the thing it decorates. Migrating panels separately
  // drops that tag on the floor, and the failure is silent - the paint simply
  // stops following.
  //
  // APPENDED rather than prepended, which is the rule the old migration had and
  // for the reason it had it: a run is emitted where its FIRST member sits, so a
  // panel joining an existing group cannot move that group's body, and a panel
  // joining nothing lands after every body that builds. Either way no build
  // index moves and no recorded replay is renumbered.
  const entries: (LevelBodyData | LegacyBodyData)[] = [
    ...raw.bodies,
    ...panels.map(
      (p): LegacyBodyData => ({
        // A kind is a statement about physics and a panel has none; `static` is
        // what it reads as everywhere it is asked, and being non-colliding is
        // what stops anything asking.
        kind: "static",
        collision: false,
        x: p.x,
        y: p.y,
        rot: p.rot,
        shape: p.shape,
        ...(p.group !== undefined ? { group: p.group } : {}),
        ...(p.visual !== undefined ? { visual: p.visual } : {}),
      }),
    ),
  ];

  // The retired grouping, resolved in one pass BEFORE anything is emitted. It
  // has to be, because a group's body-level properties come from its first
  // COLLIDING member rather than simply its first (`groupLead`): a backdrop
  // welded onto a crate must not paint the crate its own colour, and the
  // backdrop may perfectly well be listed first. An emit-as-you-go loop reads
  // the wrong entry and has no way to go back.
  for (const run of legacyRuns(entries)) {
    const index = bodies.length;
    // Only the original entries are numbered: `ChainData` indexes those, and a
    // panel folded in above was never nameable by a chain.
    for (const i of run) if (i < raw.bodies.length) bodyOfEntry[i] = index;
    const members = run.map((i) => entries[i]!);
    const first = members[0]!;
    if (!isLegacyBody(first)) {
      // Already in the nested form. A run of one, by construction: only a
      // retired `group` tag can put two entries in a run.
      bodies.push(first);
      continue;
    }
    const legacy = members as LegacyBodyData[];
    const lead = legacy.find((e) => e.collision !== false) ?? first;
    bodies.push({
      // A retired `impermeable` KIND is a static whose shapes are hook-proof;
      // `objectsOfLegacy` has already put the flag on the collision object.
      kind: lead.kind === LEGACY_IMPERMEABLE ? "static" : lead.kind,
      x: 0,
      y: 0,
      rot: 0,
      // Only a body with something SOLID in it has a body-level fill: a body of
      // pure decoration has nothing left to fill.
      ...(lead.collision !== false
        ? {
            ...(lead.color !== undefined ? { color: lead.color } : {}),
            ...(lead.opacity !== undefined ? { opacity: lead.opacity } : {}),
            ...(lead.friction !== undefined ? { friction: lead.friction } : {}),
            ...(lead.force !== undefined ? { force: lead.force } : {}),
            ...(lead.flow !== undefined ? { flow: lead.flow } : {}),
            ...(lead.drag !== undefined ? { drag: lead.drag } : {}),
          }
        : {}),
      objects: legacy.flatMap(objectsOfLegacy),
    });
  }

  // The retired light list: each becomes a body containing nothing but a light,
  // which is what a light with no visible source is. It builds no engine body,
  // so appending them cannot renumber anything.
  for (const l of lights) {
    bodies.push({
      kind: "static",
      x: l.x,
      y: l.y,
      rot: 0,
      objects: [
        {
          type: "light",
          ...(l.kind !== undefined ? { kind: l.kind } : {}),
          ...(l.z !== undefined ? { z: l.z } : {}),
          ...(l.color !== undefined ? { color: l.color } : {}),
          ...(l.intensity !== undefined ? { intensity: l.intensity } : {}),
          ...(l.range !== undefined ? { range: l.range } : {}),
          ...(l.angle !== undefined ? { angle: l.angle } : {}),
          ...(l.penumbra !== undefined ? { penumbra: l.penumbra } : {}),
          ...(l.dirX !== undefined ? { dirX: l.dirX } : {}),
          ...(l.dirY !== undefined ? { dirY: l.dirY } : {}),
          ...(l.dirZ !== undefined ? { dirZ: l.dirZ } : {}),
          ...(l.castShadow !== undefined ? { castShadow: l.castShadow } : {}),
          ...(l.shadowNear !== undefined ? { shadowNear: l.shadowNear } : {}),
          ...(l.flicker !== undefined ? { flicker: l.flicker } : {}),
        },
      ],
    });
  }

  // A retired chain names its bodies by ENTRY index, and several entries of one
  // group became one body - which is what a group always meant and what the chain
  // list could not say - so the ends are renumbered onto the emitted bodies
  // before they are turned into anchors.
  return finish(raw, bodies, (i) => bodyOfEntry[i] ?? i);
}

// The gate every level passes through however it got here, and the one place the
// result is assembled. It is a migration from a default that no longer exists,
// and it has to run on a file already in the nested form - a level saved
// yesterday is exactly as legacy as one saved last year, in the only sense that
// matters.
//
// It is also where the retired GEOMETRY OBJECT leaves (`withoutLook`): a level's
// look is its Blender scene, so a file saved before that is folded here, on
// every load, into the level it now is.
function finish(
  raw: RawLevelData,
  bodies: LevelBodyData[],
  bodyOf: (entry: number) => number,
): LevelData {
  const added = new Map<number, AnchorObjectData[]>();
  const chains = withChainAnchors(bodies, added, raw.chains, bodyOf);
  // The anchors are folded in by COPYING the bodies that gained one. Pushing
  // them into `body.objects` instead reaches back through `raw` and edits the
  // caller's level in place: for a file already in the nested form the bodies
  // here ARE the input's, so a second load found the anchors of the first and
  // added another set beside them.
  //
  // A body left with NO objects is dropped: decoration was all it ever held
  // (a retired panel, a visual with no collision, a backdrop of geometry
  // objects), and a body with nothing in it builds nothing, lights nothing and
  // draws nothing. It builds no engine body either, so no build index moves
  // and no recorded replay is renumbered. A body holding a FORMATION is kept:
  // it draws its rock (a background guide's, docs/formations.md), and builds
  // no engine body, as a body of models alone does not.
  const greybox = (raw.format ?? 1) < 2 && !raw.scene;
  const out = bodies.flatMap((b, i) => {
    const extra = added.get(i);
    const withAnchors = extra ? { ...b, objects: [...b.objects, ...extra] } : b;
    const body = withoutLook(withAnchors);
    if (body.objects.length === 0 && !body.formation) return [];
    const migrated = withoutSpillSpeed(withoutConflictingSpring(withMigratedMask(body)));
    return [greybox ? withDebugFromGreybox(migrated) : migrated];
  });
  const { backgrounds: _panels, lights: _lights, chains: _chains, scene: _scene, ...rest } = raw;
  return { ...rest, bodies: out, ...(chains ? { chains } : {}), format: LEVEL_FORMAT };
}

// The retired GREY BOX, folded into the debug geometry it now is (format 1 ->
// 2, see `LEVEL_FORMAT`). A level that named no scene used to draw every piece
// of every body the player meets - not a volume, not a belt, which draws its
// own band - extruded through its thickness in the body's fill. Exactly those
// pieces are switched on here with every setting left to its fallback, which
// is that same colour and that same depth, so a level saved before the switch
// existed looks as it always did.
//
// It cannot be read off the data the way the other folds are, because a
// format-2 level with every piece switched off holds the same keys as a
// format-1 one; the stamp is the only thing that tells them apart. A recorded
// bundle carries its level whole, so a run recorded before the switch replays
// with the block-out it was played in.
const GREYBOX_AREAS: ReadonlySet<BodyKind> = new Set(["killzone", "finish", "force", "water"]);
//
// A ROOT piece is passed over like a belt, and for the same reason: it draws
// its own generated root (docs/roots.md), and roots postdate the grey box, so
// a root in a format-1 file is a hand-written one that never had a block-out.
function withDebugFromGreybox(b: LevelBodyData): LevelBodyData {
  if (GREYBOX_AREAS.has(b.kind)) return b;
  const greyboxed = (o: SceneObjectData): boolean =>
    o.type === "collision" && o.shape.kind !== "belt" && o.root === undefined && o.debug === undefined;
  if (!b.objects.some(greyboxed)) return b;
  return {
    ...b,
    objects: b.objects.map((o) => (greyboxed(o) ? { ...o, debug: { on: true } } : o)),
  };
}

// The retired `wrappable: false`, folded into the mask it is now one bit of
// (`CollisionObjectData.passes`). "Chains and ropes pass straight through this
// piece" is what both spellings say; there is one mechanism behind them now
// (`CollisionShape2D.wrappable` is the `LAYER_ROPE` bit), and this is what stops
// a level on disk having to be rewritten to get it.
//
// It runs inside `normalizeLevelData`'s `finish` for the reason the retired
// `kind: "impermeable"` does: that is the one gate a level cannot reach the sim
// or the editor without passing through, and a migration a loader can forget is
// missing wherever the next loader is added. The failure would be silent - the
// wheel's rim simply starts catching the chain it has been ignored by since the
// level was drawn.
//
// Written to return the body UNCHANGED unless a piece actually holds the retired
// key, so every level that predates it and every level written since is the same
// object it went in as.
function withMigratedMask(b: LevelBodyData): LevelBodyData {
  if (!b.objects.some((o) => o.type === "collision" && o.wrappable !== undefined)) return b;
  return {
    ...b,
    objects: b.objects.map((o) => {
      if (o.type !== "collision" || o.wrappable === undefined) return o;
      const { wrappable, ...rest } = o;
      // `wrappable: true` is the ordinary piece and says nothing; only the
      // opt-out carries over, and it joins whatever `passes` already names
      // rather than replacing it - a file part-way through the migration is
      // exactly the hand-edit this has to survive. Round-tripped through the
      // mask so the list comes out deduplicated and in the fixed order.
      const mask = maskFromPasses(
        wrappable === false ? [...(rest.passes ?? []), "chain"] : rest.passes,
      );
      const passes = passesFromMask(mask);
      return passes.length > 0 ? { ...rest, passes } : rest;
    }),
  };
}

// A retired GEOMETRY OBJECT, as a file saved before the level's look moved to
// its Blender scene still carries one. Only the fields `withoutLook` reads.
interface RetiredGeometryData {
  type: "geometry";
  x?: number;
  y?: number;
  z?: number;
  depth?: number;
  texture?: string;
  color?: string;
  tileScale?: number;
  shape?: ShapeData;
}

function isRetiredGeometry(o: SceneObjectData | RetiredGeometryData): o is RetiredGeometryData {
  return o.type === "geometry";
}

// The retired `spillSpeed` (2026-10-06): a fall's lip speed was authored, and
// every level carried the editor's 100 px/s, slower than the 120 px/s currents
// feeding it, so the water braked into the brink and turned down it on a 10 cm
// radius whatever the current did. It follows from the current now (see
// `LevelBodyData.spill`), so the field is dropped here rather than having every
// level rewritten. Returns the body unchanged when it has none.
function withoutSpillSpeed(b: LevelBodyData): LevelBodyData {
  if (!("spillSpeed" in b)) return b;
  const { spillSpeed: _retired, ...rest } = b as LevelBodyData & { spillSpeed?: number };
  return rest;
}

// A berry vine's settings without the retired arc fractions, which
// `scaleLevelData` has just folded into `along` (see `StarberrySettings`).
function withoutPositions(s: StarberrySettings): StarberrySettings {
  const { positions: _retired, ...rest } = s;
  return rest;
}

// Take the retired geometry objects out of a body, keeping the two looks that
// were never a mesh and so have not moved to Blender: a WATER body's slab
// (`waterZ`, `waterDepth`) and a BELT's band (`BeltLook`), both drawn by the
// game because the sim moves their surfaces (plans/blender-owns-appearance.md).
// Each is taken from the object that drew it, and only where the body does not
// already say: a file part-way through is exactly what this has to survive.
// A body that held nothing else is left empty, which `finish` drops.
//
// Returns the body UNCHANGED when it holds no geometry object, so a level in the
// current form is the same object it went in as.
function withoutLook(b: LevelBodyData): LevelBodyData {
  const objects = b.objects as (SceneObjectData | RetiredGeometryData)[];
  const retired = objects.filter(isRetiredGeometry);
  if (retired.length === 0) return b;
  const kept = objects.filter((o): o is SceneObjectData => !isRetiredGeometry(o));
  const slab = b.kind === "water" ? retired[0] : undefined;
  return {
    ...b,
    ...(slab?.z !== undefined && b.waterZ === undefined ? { waterZ: slab.z } : {}),
    ...(slab?.depth !== undefined && b.waterDepth === undefined ? { waterDepth: slab.depth } : {}),
    objects: kept.map((o) => {
      if (o.type !== "collision" || o.shape.kind !== "belt") return o;
      // The band that drew this belt: the geometry object standing where it
      // stands with a belt of its own (a matched pair, as every belt was drawn).
      const band = retired.find(
        (g) => g.shape?.kind === "belt" && (g.x ?? 0) === (o.x ?? 0) && (g.y ?? 0) === (o.y ?? 0),
      );
      if (!band) return o;
      const s = o.shape;
      return {
        ...o,
        shape: {
          ...s,
          ...(band.depth !== undefined && s.width === undefined ? { width: band.depth } : {}),
          ...(band.texture !== undefined && s.texture === undefined ? { texture: band.texture } : {}),
          ...(band.color !== undefined && s.color === undefined ? { color: band.color } : {}),
          ...(band.tileScale !== undefined && s.tileScale === undefined ? { tileScale: band.tileScale } : {}),
        },
      };
    }),
  };
}

// `pivot` and a spring are mutually exclusive (see `LevelBodyData.springFreqX`):
// a body that could neither translate nor rotate is not a thing to author. The
// tie is broken HERE rather than left to the build, so what the editor loads,
// what the sim builds and what a level file round-trips to all agree on which
// half survived - and it is broken toward `pivot`, deterministically and
// documented, because that is the field a level could already contain.
//
// Written to return the body UNCHANGED unless it actually holds both, so the
// overwhelmingly common load - no spring anywhere - allocates nothing and every
// existing level is the same object it went in as.
function withoutConflictingSpring(b: LevelBodyData): LevelBodyData {
  if (b.pivot !== true) return b;
  if (b.springFreqX === undefined && b.springFreqY === undefined && b.springDamping === undefined) {
    return b;
  }
  const { springFreqX: _x, springFreqY: _y, springDamping: _z, ...rest } = b;
  return rest;
}

// Retired chain ends into anchor objects. Each end named a body by index and a
// point in WORLD space; it becomes an anchor object on that body, placed in the
// body's own frame, and the chain is rewritten to name the two anchors by id.
//
// The anchors it creates are collected into `added`, keyed by body index, for
// the caller to fold in - see `finish`, and the bug that rule is written
// against. They belong at the END of their body's object list: a body's
// collision objects build its shapes in authored order, an anchor is not one of
// them, and appending is what keeps the world the sim sees bit-identical.
//
// A chain whose body index is out of range keeps a dangling id, which
// `buildSceneChains` drops exactly as it dropped an out-of-range index.
function withChainAnchors(
  bodies: readonly LevelBodyData[],
  added: Map<number, AnchorObjectData[]>,
  chains: (ChainData | LegacyChainData)[] | undefined,
  bodyOf: (entry: number) => number,
): ChainData[] | undefined {
  if (!chains) return undefined;
  if (!chains.some(isLegacyChain)) return chains as ChainData[];
  // Ids continue past whatever the file already uses, so a level part-way
  // through the migration (hand-edited, or half-converted) cannot collide.
  let next = 1;
  for (const b of bodies) {
    for (const o of b.objects) if (isAnchorObject(o) && o.id >= next) next = o.id + 1;
  }
  const anchorFor = (end: LegacyChainAnchorData): number => {
    const index = bodyOf(end.body);
    const body = bodies[index];
    const id = next++;
    if (!body) return id;
    // Into the body's OWN frame, which is what every other object's placement is
    // measured in. The inverse of `worldPlacement`, and deliberately written as
    // its mirror image so the two cannot drift.
    const cos = dmath.cos(-body.rot);
    const sin = dmath.sin(-body.rot);
    const dx = end.x - body.x;
    const dy = end.y - body.y;
    const x = dx * cos - dy * sin;
    const y = dx * sin + dy * cos;
    const list = added.get(index) ?? [];
    list.push({
      type: "anchor",
      id,
      // Absent means zero, which is the rule every placement here is written
      // under: an anchor on the body's own origin says nothing at all.
      ...(x !== 0 ? { x } : {}),
      ...(y !== 0 ? { y } : {}),
    });
    added.set(index, list);
    return id;
  };
  return chains.map((c) =>
    isLegacyChain(c)
      ? {
          a: anchorFor(c.a),
          b: anchorFor(c.b),
          ...(c.length !== undefined ? { length: c.length } : {}),
          ...(c.color !== undefined ? { color: c.color } : {}),
        }
      : c,
  );
}

// The retired `group` tag was geometry-only: an area that carried one was built
// as its own body instead, because an area was single-shape everywhere it was
// used and a grouped one would have acted through its first piece alone.
// `World.integrate` iterates an area's shapes now (`areaOverlapsBody`, which a
// decomposed concave area needs), but this is a MIGRATION and reproduces what
// the old loader did whatever the engine has since learned - every recorded
// replay names bodies by the build order it produces.
function legacyGroupable(kind: LegacyBodyData["kind"]): boolean {
  return kind !== "killzone" && kind !== "force";
}

// The retired entries as the runs that each became one body, in the order the
// runs' FIRST members sit. That ordering is the whole of what keeps this
// migration bit-identical: `World.add` stamps a build index in this order and
// every recorded replay names bodies by it, so a run emitted anywhere else
// renumbers the world.
function legacyRuns(bodies: readonly (LevelBodyData | LegacyBodyData)[]): number[][] {
  const runs: number[][] = [];
  const byTag = new Map<string, number[]>();
  bodies.forEach((b, i) => {
    if (!isLegacyBody(b)) {
      runs.push([i]);
      return;
    }
    // A non-colliding entry's own kind is not consulted: a kind is a statement
    // about physics and decoration makes none, so a backdrop a level happens to
    // leave marked `force` still rides the crate it was welded to.
    const tag =
      b.group !== undefined && (b.collision === false || legacyGroupable(b.kind))
        ? b.group
        : undefined;
    if (tag === undefined) {
      runs.push([i]);
      return;
    }
    const existing = byTag.get(tag);
    if (existing) {
      existing.push(i);
      return;
    }
    const run = [i];
    byTag.set(tag, run);
    runs.push(run);
  });
  return runs;
}

// One retired entry's objects: what it collides as, then what it lights with.
// What it LOOKED like is not carried: a level's look is its Blender scene now
// (docs/blender-scenes.md), and a retired visual has nowhere to go.
function objectsOfLegacy(b: LegacyBodyData): SceneObjectData[] {
  const objects: SceneObjectData[] = [];
  if (b.collision !== false) {
    objects.push({
      type: "collision",
      shape: b.shape,
      ...(b.impermeable === true || b.kind === LEGACY_IMPERMEABLE
        ? { impermeable: true }
        : {}),
      ...(b.material !== undefined ? { material: b.material } : {}),
      ...(b.soundMaterial !== undefined ? { soundMaterial: b.soundMaterial } : {}),
      ...(b.thickness !== undefined ? { thickness: b.thickness } : {}),
    });
  }
  const light = lightFromLegacyEmissive(b.visual);
  if (light) objects.push(light);
  return objects.map((o) => placeInWorld(o, b.x, b.y, b.rot));
}

// Push a retired entry's WORLD placement onto the object, since the migrated
// body's own origin is zero. An object placement composes as
// `body ∘ object`, and the body is the identity here, so the object simply
// carries what the entry carried - with any offset the retired visual had
// already stated rotated into the entry's own frame first, exactly as
// `mountVisual` composed it.
function placeInWorld(
  o: SceneObjectData,
  x: number,
  y: number,
  rot: number,
): SceneObjectData {
  const lx = o.x ?? 0;
  const ly = o.y ?? 0;
  const cos = dmath.cos(rot);
  const sin = dmath.sin(rot);
  return {
    ...o,
    x: x + lx * cos - ly * sin,
    y: y + lx * sin + ly * cos,
    rot: rot + (o.rot ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Scaling
// ---------------------------------------------------------------------------

// Scale every length by `factor` (pass PX = 1 / PIXELS_PER_METER on load, or
// PIXELS_PER_METER on save), leaving rotations and kinds untouched. `force` is
// an acceleration (length/s²) so it scales too; `friction` is dimensionless and
// passes through. Returns a fresh copy so the caller's data stays pristine.
// Every dimension of a shape is a length, whichever kind it is — a polygon's
// vertices included. One scaler for all three, so a new kind cannot be missed by
// one of the lists that carry shapes.
function scaleShape(s: ShapeData, factor: number): ShapeData {
  if (s.kind === "rect") return { kind: "rect", w: s.w * factor, h: s.h * factor };
  if (s.kind === "circle") return { kind: "circle", r: s.r * factor };
  if (s.kind === "curve") {
    // A curve's node points, its tangent HANDLES (offsets in the same frame,
    // so lengths like the points) and the bar's width. Written out the way the
    // camera path's nodes are, absent handles staying absent: a straight edge
    // scaled is still a straight edge, and a zero written where nothing was
    // would change the file for no reason.
    return {
      kind: "curve",
      width: s.width * factor,
      ...(s.tip !== undefined ? { tip: s.tip * factor } : {}),
      verts: s.verts.map((v) => ({
        x: v.x * factor,
        y: v.y * factor,
        ...(v.inX !== undefined ? { inX: v.inX * factor } : {}),
        ...(v.inY !== undefined ? { inY: v.inY * factor } : {}),
        ...(v.outX !== undefined ? { outX: v.outX * factor } : {}),
        ...(v.outY !== undefined ? { outY: v.outY * factor } : {}),
      })),
    };
  }
  if (s.kind === "belt") {
    // Every wheel's centre and radius and the band's thickness are lengths, and
    // so is the speed: it is a length per second, which converts by the same
    // factor for the reason `force` (a length per second squared) does.
    return {
      kind: "belt",
      wheels: s.wheels.map((w) => ({ x: w.x * factor, y: w.y * factor, r: w.r * factor })),
      thickness: s.thickness * factor,
      speed: s.speed * factor,
      // The band's look (`BeltLook`): a width through z is a length; a surface
      // key, a colour and a multiple of the texture's own size are not.
      ...(s.width !== undefined ? { width: s.width * factor } : {}),
      ...(s.texture !== undefined ? { texture: s.texture } : {}),
      ...(s.color !== undefined ? { color: s.color } : {}),
      ...(s.tileScale !== undefined ? { tileScale: s.tileScale } : {}),
    };
  }
  return { kind: "poly", verts: s.verts.map((v) => ({ x: v.x * factor, y: v.y * factor })) };
}

// One scene object's lengths, and only its lengths.
//
// It rebuilds the object field by field like everything else here, which is what
// makes a forgotten field a silent loss rather than a type error - hence the
// round-trip case in `cli render3d`, which is the thing that actually holds this
// function to its list.
export function scaleObject(o: SceneObjectData, factor: number): SceneObjectData {
  // The placement is a length on both axes and an angle on the third, for every
  // object kind, which is most of the reason placement is one shared shape.
  const placed = {
    ...(o.x !== undefined ? { x: o.x * factor } : {}),
    ...(o.y !== undefined ? { y: o.y * factor } : {}),
    ...(o.rot !== undefined ? { rot: o.rot } : {}),
    ...(o.node !== undefined ? { node: o.node } : {}),
  };
  if (o.type === "collision") {
    return {
      type: "collision",
      ...placed,
      shape: scaleShape(o.shape, factor),
      ...(o.impermeable !== undefined ? { impermeable: o.impermeable } : {}),
      // The retired key is carried through so `scaleObject` stays the pure
      // length pass it says it is - `normalizeLevelData` is what folds it into
      // `passes`, and it has already run by the time anything scales.
      ...(o.wrappable !== undefined ? { wrappable: o.wrappable } : {}),
      // A category list names things and scales by nothing. Copied rather than
      // shared: a scaled level is a second level, and two levels sharing one
      // array is an edit in the editor reaching into the sim's copy.
      ...(o.passes !== undefined ? { passes: [...o.passes] } : {}),
      ...(o.rail !== undefined ? { rail: o.rail } : {}),
      // A viscosity is a ratio and scales by nothing.
      ...(o.viscosity !== undefined ? { viscosity: o.viscosity } : {}),
      // A slip floor is a force, and the level's scaling is of lengths alone.
      ...(o.slipFloor !== undefined ? { slipFloor: o.slipFloor } : {}),
      // A material is a name and scales by nothing; a thickness is a length in
      // z and scales exactly as the two lengths in the plane do.
      ...(o.material !== undefined ? { material: o.material } : {}),
      ...(o.soundMaterial !== undefined ? { soundMaterial: o.soundMaterial } : {}),
      ...(o.density !== undefined ? { density: o.density } : {}),
      ...(o.thickness !== undefined ? { thickness: o.thickness * factor } : {}),
      // A colour and an opacity scale by nothing; the depth is a length in z,
      // as `thickness` is.
      ...(o.debug !== undefined
        ? {
            debug: {
              on: o.debug.on,
              ...(o.debug.color !== undefined ? { color: o.debug.color } : {}),
              ...(o.debug.opacity !== undefined ? { opacity: o.debug.opacity } : {}),
              ...(o.debug.depth !== undefined ? { depth: o.debug.depth * factor } : {}),
            },
          }
        : {}),
      // An index and a fraction, neither of which is a length.
      ...(o.root !== undefined
        ? {
            root: {
              ...(o.root.parent !== undefined ? { parent: o.root.parent } : {}),
              ...(o.root.at !== undefined ? { at: o.root.at } : {}),
              ...(o.root.bark !== undefined ? { bark: o.root.bark } : {}),
              ...(o.root.bends !== undefined ? { bends: o.root.bends.map((k) => ({ ...k })) } : {}),
            },
          }
        : {}),
    };
  }
  // An anchor is a placement and an id, and an id is not a length.
  if (o.type === "anchor") return { type: "anchor", id: o.id, ...placed };
  // A model's depth is a length like a light's `z`; its tilts are radians and
  // its scale a ratio. The modelled mesh is in metres already, so a level
  // scaled by `factor` does not rescale the model: a lantern is the size it
  // was modelled at, whatever the file's units.
  if (o.type === "model") {
    return {
      type: "model",
      model: o.model,
      ...(o.mushroom ? { mushroom: { ...o.mushroom } } : {}),
      ...placed,
      ...(o.z !== undefined ? { z: o.z * factor } : {}),
      ...(o.rotX !== undefined ? { rotX: o.rotX } : {}),
      ...(o.rotY !== undefined ? { rotY: o.rotY } : {}),
      ...(o.scale !== undefined ? { scale: o.scale } : {}),
    };
  }
  if (o.type === "light") {
    return {
      type: "light",
      ...placed,
      ...(o.kind !== undefined ? { kind: o.kind } : {}),
      ...(o.z !== undefined ? { z: o.z * factor } : {}),
      ...(o.color !== undefined ? { color: o.color } : {}),
      // NOT a length - candela against the sim's metres, and it would have to
      // scale as the SQUARE of the factor if it were converted at all. See
      // `LightObjectData`.
      ...(o.intensity !== undefined ? { intensity: o.intensity } : {}),
      ...(o.range !== undefined ? { range: o.range * factor } : {}),
      // A cone angle in degrees, a 0..1 softness, a direction and a flag. None
      // of them is a length.
      ...(o.angle !== undefined ? { angle: o.angle } : {}),
      ...(o.penumbra !== undefined ? { penumbra: o.penumbra } : {}),
      ...(o.dirX !== undefined ? { dirX: o.dirX } : {}),
      ...(o.dirY !== undefined ? { dirY: o.dirY } : {}),
      ...(o.dirZ !== undefined ? { dirZ: o.dirZ } : {}),
      ...(o.castShadow !== undefined ? { castShadow: o.castShadow } : {}),
      // A length, like `range`: the shadow camera's near plane.
      ...(o.shadowNear !== undefined ? { shadowNear: o.shadowNear * factor } : {}),
      // Shadow-map texels, not a length.
      ...(o.shadowRadius !== undefined ? { shadowRadius: o.shadowRadius } : {}),
      ...(o.flicker !== undefined ? { flicker: o.flicker } : {}),
      // How visible the lit air is and how thick the dust in it: fractions,
      // not lengths.
      ...(o.beam !== undefined ? { beam: o.beam } : {}),
      ...(o.dust !== undefined ? { dust: o.dust } : {}),
      // The trigger distance is a length, like `range`; the three times are
      // seconds, which are not.
      ...(o.wake !== undefined ? { wake: o.wake * factor } : {}),
      ...(o.wakeDelay !== undefined ? { wakeDelay: o.wakeDelay } : {}),
      ...(o.wakeRise !== undefined ? { wakeRise: o.wakeRise } : {}),
      ...(o.wakeFall !== undefined ? { wakeFall: o.wakeFall } : {}),
      // A flag.
      ...(o.baked !== undefined ? { baked: o.baked } : {}),
    };
  }
  // A decoration's anchor points are lengths; normals, its turn and size (a
  // quaternion and factors), the seed, the add-on's settings (its own units)
  // and a store hash are not.
  if (o.type === "decoration") {
    const anchor = (a: DecorationAnchor): DecorationAnchor => ({ p: [a.p[0] * factor, a.p[1] * factor, a.p[2] * factor], n: [...a.n] });
    return {
      type: "decoration",
      id: o.id,
      kind: o.kind,
      formation: o.formation,
      ...placed,
      onRock: anchor(o.onRock),
      ...(o.turn ? { turn: [...o.turn] } : {}),
      ...(o.scale ? { scale: [...o.scale] } : {}),
      ...(o.lost ? { lost: true } : {}),
      ...(o.seed !== undefined ? { seed: o.seed } : {}),
      ...(o.settings ? { settings: { ...o.settings } } : {}),
      ...(o.built ? { built: { hash: o.built.hash, host: o.built.host, at: anchor(o.built.at), ...(o.built.maps ? { maps: o.built.maps } : {}) } } : {}),
      // Metres already (`DecorationObjectData.strokes`).
      ...(o.strokes ? { strokes: o.strokes.map((s) => ({ p: [...s.p], n: [...s.n], r: s.r, s: s.s }) as PaintStamp) } : {}),
    };
  }
  // Every kind is above. A retired geometry object never reaches here:
  // `normalizeLevelData` has already taken it out of the body (`withoutLook`).
  return o satisfies never;
}

export function scaleLevelData(rawData: LevelSource, factor: number): LevelData {
  return scaleNormalized(normalizeLevelData(rawData), factor);
}

// The conversion alone, for data already through the gate. It is also the one
// place that knows which field of every element is a length, and the node
// tree's own conversion (`nodes.ts` `scaleTree`) asks it rather than keeping a
// second list that could disagree.
export function scaleNormalized(data: LevelData, factor: number): LevelData {
  // A camera region's positions, extents, offsets, locks, buffer and falloff
  // are lengths; viewportScale, priority and keepInFrame are not, and the retired
  // `blend` is dropped here rather than carried (see `CameraRegionData.blend`).
  const regions = data.cameraRegions?.map((r) => ({
    x: r.x * factor,
    y: r.y * factor,
    rot: r.rot,
    shape: scaleShape(r.shape, factor),
    ...(r.offsetX !== undefined ? { offsetX: r.offsetX * factor } : {}),
    ...(r.offsetY !== undefined ? { offsetY: r.offsetY * factor } : {}),
    ...(r.viewportScale !== undefined ? { viewportScale: r.viewportScale } : {}),
    ...(r.lockX !== undefined ? { lockX: r.lockX * factor } : {}),
    ...(r.lockY !== undefined ? { lockY: r.lockY * factor } : {}),
    ...(r.buffer !== undefined ? { buffer: r.buffer * factor } : {}),
    ...(r.bufferLeft !== undefined ? { bufferLeft: r.bufferLeft * factor } : {}),
    ...(r.bufferRight !== undefined ? { bufferRight: r.bufferRight * factor } : {}),
    ...(r.bufferTop !== undefined ? { bufferTop: r.bufferTop * factor } : {}),
    ...(r.bufferBottom !== undefined ? { bufferBottom: r.bufferBottom * factor } : {}),
    ...(r.falloff !== undefined ? { falloff: r.falloff * factor } : {}),
    ...(r.priority !== undefined ? { priority: r.priority } : {}),
    ...(r.keepInFrame !== undefined ? { keepInFrame: r.keepInFrame } : {}),
  }));
  // A camera path's placement, verts, range, lookahead and buffer are lengths;
  // rot, viewportScale, blend (seconds) and priority are not.
  //
  // Degenerate paths are dropped here rather than guarded against downstream: a
  // polyline with fewer than two DISTINCT verts has no direction, so there is
  // nothing to project onto and nothing to lead the player along. It is named
  // by its index and its origin, which is what an author looks a path up by in
  // the file - the level's own name is not known at this point, the format
  // being loaded from raw data that does not carry one.
  const paths = data.cameraPaths
    ?.filter((p, i) => {
      const distinct = p.verts?.some((v) => v.x !== p.verts[0]!.x || v.y !== p.verts[0]!.y);
      if ((p.verts?.length ?? 0) >= 2 && distinct) return true;
      console.warn(
        `[camera] cameraPaths[${i}] at (${p.x}, ${p.y}) has fewer than 2 distinct verts; dropped.`,
      );
      return false;
    })
    .map((p) => ({
      x: p.x * factor,
      y: p.y * factor,
      rot: p.rot,
      // A node's point, both its handles and its lead keys are lengths; its
      // view key is not. Absent fields stay absent, which is what keeps a
      // plain polyline byte-identical through the conversion.
      verts: p.verts.map((v) => ({
        x: v.x * factor,
        y: v.y * factor,
        ...(v.inX !== undefined ? { inX: v.inX * factor } : {}),
        ...(v.inY !== undefined ? { inY: v.inY * factor } : {}),
        ...(v.outX !== undefined ? { outX: v.outX * factor } : {}),
        ...(v.outY !== undefined ? { outY: v.outY * factor } : {}),
        ...(v.viewportScale !== undefined ? { viewportScale: v.viewportScale } : {}),
        ...(v.lookaheadX !== undefined ? { lookaheadX: v.lookaheadX * factor } : {}),
        ...(v.lookaheadY !== undefined ? { lookaheadY: v.lookaheadY * factor } : {}),
        ...(v.lookaheadBufferX !== undefined
          ? { lookaheadBufferX: v.lookaheadBufferX * factor }
          : {}),
        ...(v.lookaheadBufferY !== undefined
          ? { lookaheadBufferY: v.lookaheadBufferY * factor }
          : {}),
        ...(v.rangeX !== undefined ? { rangeX: v.rangeX * factor } : {}),
        ...(v.rangeY !== undefined ? { rangeY: v.rangeY * factor } : {}),
        ...(v.falloffX !== undefined ? { falloffX: v.falloffX * factor } : {}),
        ...(v.falloffY !== undefined ? { falloffY: v.falloffY * factor } : {}),
        ...(v.buffer !== undefined ? { buffer: v.buffer * factor } : {}),
        ...(v.reactionTime !== undefined ? { reactionTime: v.reactionTime } : {}),
        ...(v.windBuffer !== undefined ? { windBuffer: v.windBuffer * factor } : {}),
      })),
      // The retired scalar range/falloff were one circular radius each: folded
      // into both axes here, at the one gate, so a level that authored a
      // circle keeps exactly that circle and nothing downstream reads the
      // scalar fields at all.
      ...(p.rangeX !== undefined
        ? { rangeX: p.rangeX * factor }
        : p.range !== undefined
          ? { rangeX: p.range * factor }
          : {}),
      ...(p.rangeY !== undefined
        ? { rangeY: p.rangeY * factor }
        : p.range !== undefined
          ? { rangeY: p.range * factor }
          : {}),
      ...(p.falloffX !== undefined
        ? { falloffX: p.falloffX * factor }
        : p.falloff !== undefined
          ? { falloffX: p.falloff * factor }
          : {}),
      ...(p.falloffY !== undefined
        ? { falloffY: p.falloffY * factor }
        : p.falloff !== undefined
          ? { falloffY: p.falloff * factor }
          : {}),
      ...(p.lookaheadX !== undefined ? { lookaheadX: p.lookaheadX * factor } : {}),
      ...(p.lookaheadY !== undefined ? { lookaheadY: p.lookaheadY * factor } : {}),
      ...(p.lookaheadBufferX !== undefined
        ? { lookaheadBufferX: p.lookaheadBufferX * factor }
        : {}),
      ...(p.lookaheadBufferY !== undefined
        ? { lookaheadBufferY: p.lookaheadBufferY * factor }
        : {}),
      ...(p.viewportScale !== undefined ? { viewportScale: p.viewportScale } : {}),
      ...(p.buffer !== undefined ? { buffer: p.buffer * factor } : {}),
      ...(p.softness !== undefined ? { softness: p.softness * factor } : {}),
      ...(p.reactionTime !== undefined ? { reactionTime: p.reactionTime } : {}),
      ...(p.windBuffer !== undefined ? { windBuffer: p.windBuffer * factor } : {}),
      ...(p.priority !== undefined ? { priority: p.priority } : {}),
    }));
  // A note's placement, box and glyph height are lengths; its text is not.
  const notes = data.notes?.map((n) => ({
    kind: n.kind,
    x: n.x * factor,
    y: n.y * factor,
    rot: n.rot,
    w: n.w * factor,
    h: n.h * factor,
    ...(n.text !== undefined ? { text: n.text } : {}),
    ...(n.size !== undefined ? { size: n.size * factor } : {}),
  }));
  // A checkpoint's placement is a length; its name is not.
  //
  // Nothing is DROPPED here, unlike the degenerate camera paths above, and the
  // difference is worth stating because the temptation is real: a blank name can
  // never be asked for and the second of two sharing a name can never be reached
  // past the first, so both look like entries with no meaning. They are
  // unfinished authoring instead - and this function is not only the load, it is
  // also the SAVE (`modelToDisk`), which the editor runs 750 ms after every
  // edit. A rule that drops them deletes a marker the author has just placed and
  // not yet named, silently, while they are still looking at it.
  //
  // So the conversion converts, `findCheckpoint` takes the first match (a blank
  // name matches nothing, since the lookup ignores a blank request), and it is
  // the editor's panel that says a name is missing or already taken - where the
  // author is, and while it is still an edit rather than a loss.
  const checkpoints = data.checkpoints?.map((c) => ({
    name: c.name,
    x: c.x * factor,
    y: c.y * factor,
  }));
  // A chain's LENGTH is a length; its two anchor ids, its colour, its look and
  // its ring are not. The
  // anchor POINTS are no longer here at all - they are objects on their bodies
  // and scale with every other placement, through `scaleObject`.
  const chains = data.chains?.map((c) => ({
    a: c.a,
    b: c.b,
    ...(c.length !== undefined ? { length: c.length * factor } : {}),
    ...(c.color !== undefined ? { color: c.color } : {}),
    // Its look, its ring and the ring's friction are not lengths.
    ...(c.look !== undefined ? { look: c.look } : {}),
    ...(c.ring !== undefined ? { ring: c.ring } : {}),
    ...(c.ringFriction !== undefined ? { ringFriction: c.ringFriction } : {}),
    ...(c.via !== undefined ? { via: [...c.via] } : {}),
    // A tied chain's segment lengths are lengths; its tie ids, its slack (a
    // ratio) and its substep count are not.
    ...(c.through !== undefined ? { through: [...c.through] } : {}),
    ...(c.lengths !== undefined ? { lengths: c.lengths.map((l) => l * factor) } : {}),
    ...(c.slack !== undefined ? { slack: c.slack } : {}),
    ...(c.substeps !== undefined ? { substeps: c.substeps } : {}),
  }));
  // A vine's LENGTH and its link SPACING are both lengths; its anchor id and its
  // colour are not. The anchor point itself is an object on its body and scales
  // through `scaleObject` with every other placement, exactly as a chain end does.
  const vines = data.vines?.map((v) => ({
    anchor: v.anchor,
    ...(v.anchor2 !== undefined ? { anchor2: v.anchor2 } : {}),
    length: v.length * factor,
    ...(v.spacing !== undefined ? { spacing: v.spacing * factor } : {}),
    // Kilograms per metre already, so it crosses the conversion unchanged - the
    // one number on a vine that is not in the file's pixels.
    ...(v.density !== undefined ? { density: v.density } : {}),
    // A fraction, like the density a per-metre one: neither is in the file's
    // pixels, so both cross the conversion unchanged.
    ...(v.stiffness !== undefined ? { stiffness: v.stiffness } : {}),
    // Dimensionless too.
    ...(v.viscosity !== undefined ? { viscosity: v.viscosity } : {}),
    ...(v.color !== undefined ? { color: v.color } : {}),
    ...(v.braidSeed !== undefined ? { braidSeed: v.braidSeed } : {}),
    ...(v.rope ? { rope: true } : {}),
    // Copied rather than shared, so a converted level never aliases the
    // file's arrays. A berry's root is a length along the vine; the retired
    // arc fractions (`positions`, and karin's default when a file names
    // neither) are folded into it here, against the length the file states.
    ...(v.starberry
      ? {
          starberry: {
            ...withoutPositions(v.starberry),
            along: (
              v.starberry.along ??
              (v.starberry.positions ?? DEFAULT_BERRY_FRACTIONS).map((f) => f * v.length)
            ).map((a) => a * factor),
            ...(v.starberry.sides ? { sides: [...v.starberry.sides] } : {}),
            ...(v.starberry.offsets
              ? { offsets: v.starberry.offsets.map((o) => ({ x: o.x * factor, y: o.y * factor })) }
              : {}),
            ...(v.starberry.radii ? { radii: v.starberry.radii.map((r) => r * factor) } : {}),
            radius: v.starberry.radius * factor,
            stemLength: v.starberry.stemLength * factor,
          },
        }
      : {}),
  }));
  // A shelter's placement, shape and `front` are lengths; `rot` is not. A shape that encloses nothing - a belt, a curve, a
  // polygon of fewer than three points - shelters nothing and is dropped here,
  // named, rather than drawn as a volume that does nothing.
  const shelters = data.shelters
    ?.filter((s, i) => {
      const k = s.shape?.kind;
      const encloses = k === "rect" || k === "circle" || (k === "poly" && s.shape.kind === "poly" && s.shape.verts.length >= 3);
      if (!encloses) console.warn(`[shelter] shelters[${i}] at (${s.x}, ${s.y}) is a ${k ?? "missing"} shape, which encloses nothing; dropped.`);
      return encloses;
    })
    .map(
      (s): ShelterData => ({
        x: s.x * factor,
        y: s.y * factor,
        rot: s.rot,
        shape: scaleShape(s.shape, factor),
        ...(s.front !== undefined ? { front: s.front * factor } : {}),
      }),
    );
  const tracks = data.tracks?.filter((t, i) => {
    if (t.verts.length >= 2) return true;
    console.warn(`[track] tracks[${i}] at (${t.x}, ${t.y}) has fewer than 2 verts; dropped.`);
    return false;
  }).map((t) => scaleTrack(t, factor));
  const fogRegions = data.fogRegions?.map((r): FogRegionData => ({
    x: r.x * factor, y: r.y * factor, rot: r.rot,
    shape: r.shape.kind === "circle"
      ? { kind: "circle", r: r.shape.r * factor }
      : { kind: "rect", w: r.shape.w * factor, h: r.shape.h * factor },
    ...(r.falloff !== undefined ? { falloff: Math.max(0, r.falloff * factor) } : {}),
    // A fraction and a colour: neither is a length.
    ...(r.amount !== undefined ? { amount: r.amount } : {}),
    ...(r.color !== undefined ? { color: r.color } : {}),
    ...foldedBox(r, factor),
    ...(r.falloffEdges ? {
      falloffEdges: Object.fromEntries(Object.entries(r.falloffEdges)
        .filter(([, v]) => v !== undefined).map(([k, v]) => [k, Math.max(0, v! * factor)])) as FogFalloffEdges,
    } : {}),
  }));
  return {
    // A title and two flags: nothing in the block is a length, so it crosses
    // the conversion whole - copied rather than shared, like the environment
    // below and for the same reason.
    ...(data.meta ? { meta: { ...data.meta } } : {}),
    ...(regions ? { cameraRegions: regions } : {}),
    ...(paths ? { cameraPaths: paths } : {}),
    ...(shelters ? { shelters } : {}),
    ...(fogRegions ? { fogRegions } : {}),
    // Nothing in the environment block is a length (see EnvironmentData), so it
    // is copied rather than scaled - but copied, not shared, since everything
    // else here hands the caller a fresh object.
    ...(data.environment ? { environment: { ...data.environment } } : {}),
    ...(data.bakedLight ? { bakedLight: { ...data.bakedLight } } : {}),
    ...(data.mushroomGlow !== undefined ? { mushroomGlow: data.mushroomGlow } : {}),
    // The focal length is a lens property in millimetres and crosses untouched;
    // the offset is a length in the level and scales like one.
    ...(data.camera
      ? {
          camera: {
            ...(data.camera.focalLength !== undefined
              ? { focalLength: data.camera.focalLength }
              : {}),
            ...(data.camera.zOffset !== undefined ? { zOffset: data.camera.zOffset * factor } : {}),
          },
        }
      : {}),
    // A revision number, and always the current one once a level has crossed
    // the gate above.
    ...(data.format !== undefined ? { format: data.format } : {}),
    ...(data.tree ? { tree: scaleTree(data.tree, factor) } : {}),
    ...(notes ? { notes } : {}),
    ...(checkpoints ? { checkpoints } : {}),
    ...(chains ? { chains } : {}),
    ...(vines ? { vines } : {}),
    player: {
      x: data.player.x * factor,
      y: data.player.y * factor,
      radius: data.player.radius * factor,
      // A flag, not a length: it crosses the conversion unchanged, like the
      // ratios above (see `SpawnData.hang`).
      ...(data.player.hang ? { hang: true } : {}),
      // A length, and a signed one (see `SpawnData.roll`): it scales like the
      // point it is an offset from.
      ...(data.player.roll ? { roll: data.player.roll * factor } : {}),
      // A name, not a length: it crosses the conversion unchanged (see
      // `SpawnData.arrival`). What it names is measured in the level file's own
      // pixels and scaled where it is read (`BallLevel.startArrival`).
      ...(data.player.arrival ? { arrival: data.player.arrival } : {}),
    },
    bodies: data.bodies.map((b) => scaleBodyData(b, factor)),
    ...(tracks ? { tracks } : {}),
  };
}

// A track's line, its placement, its wheelbase, wheel radius and cruise speed
// are lengths (a speed is px/s on disk); the pull is newtons, the interval
// seconds, the phase cycles and the cap a count, and none of those scale.
function scaleTrack(t: TrackData, factor: number): TrackData {
  return {
    x: t.x * factor,
    y: t.y * factor,
    rot: t.rot,
    verts: t.verts.map((v) => ({
      x: v.x * factor,
      y: v.y * factor,
      ...(v.inX !== undefined ? { inX: v.inX * factor } : {}),
      ...(v.inY !== undefined ? { inY: v.inY * factor } : {}),
      ...(v.outX !== undefined ? { outX: v.outX * factor } : {}),
      ...(v.outY !== undefined ? { outY: v.outY * factor } : {}),
    })),
    ...(t.speed !== undefined ? { speed: t.speed * factor } : {}),
    ...(t.pull !== undefined ? { pull: t.pull } : {}),
    ...(t.grip !== undefined ? { grip: t.grip } : {}),
    ...(t.interval !== undefined ? { interval: t.interval } : {}),
    ...(t.max !== undefined ? { max: t.max } : {}),
    ...(t.phase !== undefined ? { phase: t.phase } : {}),
    ...(t.wheelBase !== undefined ? { wheelBase: t.wheelBase * factor } : {}),
    ...(t.wheelRadius !== undefined ? { wheelRadius: t.wheelRadius * factor } : {}),
    ...(t.exitRadius !== undefined ? { exitRadius: t.exitRadius * factor } : {}),
    ...(t.exitDepth !== undefined ? { exitDepth: t.exitDepth * factor } : {}),
    ...(t.exitTurn !== undefined ? { exitTurn: t.exitTurn } : {}),
    ...(t.cart !== undefined ? { cart: scaleBodyData(t.cart, factor) } : {}),
    ...(t.node !== undefined ? { node: t.node } : {}),
  };
}

function scaleBodyData(b: LevelBodyData, factor: number): LevelBodyData {
  return {
      kind: b.kind,
      // A name, not a length (see `LevelBodyData.name`).
      ...(b.name !== undefined ? { name: b.name } : {}),
      ...(b.node !== undefined ? { node: { ...b.node } } : {}),
      x: b.x * factor,
      y: b.y * factor,
      rot: b.rot,
      // A 3D body's depth is a length; its tilt is an angle.
      ...(b.space === "3d" ? { space: "3d" as const, ...(b.z ? { z: b.z * factor } : {}), ...(b.tilt ? { tilt: [b.tilt[0], b.tilt[1]] as [number, number] } : {}) } : {}),
      ...(b.color !== undefined ? { color: b.color } : {}),
      ...(b.opacity !== undefined ? { opacity: b.opacity } : {}),
      ...(b.friction !== undefined ? { friction: b.friction } : {}),
      // A restitution is a ratio and a launch is a speed, so exactly one of the
      // trampoline pair converts - the same split `flow`/`drag` makes below, and
      // the same silent failure if it is got wrong: a launch left in pixels is a
      // pad a hundred times too strong.
      ...(b.bounce !== undefined ? { bounce: b.bounce } : {}),
      ...(b.launch !== undefined ? { launch: b.launch * factor } : {}),
      // A force in newtons and a count, so neither is a length and neither
      // converts - the rule `drag` follows above, and stated once more here
      // because the failure is the same silent kind: a threshold scaled by 100
      // is a floor that nothing in the level can ever break.
      ...(b.breakForce !== undefined ? { breakForce: b.breakForce } : {}),
      ...(b.durability !== undefined ? { durability: b.durability } : {}),
      ...(b.force !== undefined ? { force: b.force * factor } : {}),
      // A speed scales; a rate does not. See `LevelBodyData.flow`/`drag`.
      ...(b.flow !== undefined ? { flow: b.flow * factor } : {}),
      ...(b.drag !== undefined ? { drag: b.drag } : {}),
      // A drop: a length, so it converts.
      ...(b.spill !== undefined ? { spill: b.spill * factor } : {}),
      // Where the slab sits through z and how deep it is: both lengths.
      ...(b.waterZ !== undefined ? { waterZ: b.waterZ * factor } : {}),
      ...(b.waterDepth !== undefined ? { waterDepth: b.waterDepth * factor } : {}),
      ...(b.passable !== undefined ? { passable: b.passable } : {}),
      ...(b.pivot !== undefined ? { pivot: b.pivot } : {}),
      // The bearing is a POINT, so both halves are lengths and both convert;
      // the torsion frequency is a rate and its damping a ratio, so neither
      // does - the same split the linear spring's fields make below.
      ...(b.pivotX !== undefined ? { pivotX: b.pivotX * factor } : {}),
      ...(b.pivotY !== undefined ? { pivotY: b.pivotY * factor } : {}),
      ...(b.pivotFreq !== undefined ? { pivotFreq: b.pivotFreq } : {}),
      ...(b.pivotDamping !== undefined ? { pivotDamping: b.pivotDamping } : {}),
      // A spring frequency is a rate and a damping ratio is a ratio, so neither
      // is a length and neither scales - the same rule `drag` follows above,
      // and the reason `LevelBodyData.springFreqX` is authored as a frequency
      // rather than as a stiffness.
      ...(b.springFreqX !== undefined ? { springFreqX: b.springFreqX } : {}),
      ...(b.springFreqY !== undefined ? { springFreqY: b.springFreqY } : {}),
      ...(b.springDamping !== undefined ? { springDamping: b.springDamping } : {}),
      // Two angles and a time (see `LevelBodyData.swingAmp`): not one of them is
      // a length, so the pendulum crosses the conversion whole. It is the same
      // rule the torsion spring's frequency follows, and it matters more here -
      // an amplitude scaled by 100 is a body that spins rather than swings.
      ...(b.swingAmp !== undefined ? { swingAmp: b.swingAmp } : {}),
      ...(b.swingPeriod !== undefined ? { swingPeriod: b.swingPeriod } : {}),
      ...(b.swingPhase !== undefined ? { swingPhase: b.swingPhase } : {}),
      // ...and the rotor's pair (see `LevelBodyData.spinPeriod`), a time and an
      // angle in cycles, which is the same rule once more.
      ...(b.spinPeriod !== undefined ? { spinPeriod: b.spinPeriod } : {}),
      ...(b.spinPhase !== undefined ? { spinPhase: b.spinPhase } : {}),
      // The route is a list of POINTS with tangent handles, so every one of
      // those is a length, and so is a node's speed key and the body's own
      // speed - a length per second. What is not is the phase (cycles), the
      // ease and the mode (names), the alignment (a fact about the curve) and a
      // node's rot key (an angle) - the same split the pendulum's fields make
      // above, and the same one `CameraPathVert`'s keys make below.
      //
      // The RETIRED forms are folded here, at the one gate every level passes
      // through, so nothing downstream reads them and a level that authored a
      // plain looped polyline keeps exactly the route and the motion it
      // authored: `movePath` becomes `moveNodes` with the body prepended as
      // node zero, and `moveClosed` becomes the mode it named. Both are dropped
      // rather than carried, which is what makes the fold idempotent - a level
      // may cross this gate twice (px -> m -> px) and must come back the same.
      ...(moveNodesOf(b).length
        ? {
            moveNodes: moveNodesOf(b).map((n) => ({
              x: n.x * factor,
              y: n.y * factor,
              ...(n.inX !== undefined ? { inX: n.inX * factor } : {}),
              ...(n.inY !== undefined ? { inY: n.inY * factor } : {}),
              ...(n.outX !== undefined ? { outX: n.outX * factor } : {}),
              ...(n.outY !== undefined ? { outY: n.outY * factor } : {}),
              ...(n.rot !== undefined ? { rot: n.rot } : {}),
              ...(n.speed !== undefined ? { speed: n.speed * factor } : {}),
            })),
          }
        : {}),
      ...(b.moveMode !== undefined || b.moveClosed !== undefined
        ? { moveMode: moveModeOf(b) }
        : {}),
      ...(b.moveSpeed !== undefined ? { moveSpeed: b.moveSpeed * factor } : {}),
      ...(b.movePhase !== undefined ? { movePhase: b.movePhase } : {}),
      ...(b.moveEase !== undefined ? { moveEase: b.moveEase } : {}),
      ...(b.moveAlign !== undefined ? { moveAlign: b.moveAlign } : {}),
      ...(b.formation !== undefined ? { formation: scaleFormation(b.formation, factor) } : {}),
      objects: b.objects.map((o) => scaleObject(o, factor)),
  };
}

// A formation's lengths: its guide's, and nothing else. The parameters are the
// generator's, in metres whatever the file's units (see `FormationData`), and
// the build record names files and counts texels.
export function scaleFormation(f: FormationData, factor: number): FormationData {
  return {
    id: f.id,
    ...(f.x !== undefined ? { x: f.x * factor } : {}),
    ...(f.y !== undefined ? { y: f.y * factor } : {}),
    ...(f.rot !== undefined ? { rot: f.rot } : {}),
    generator: f.generator,
    ...(f.variant !== undefined ? { variant: f.variant } : {}),
    params: { ...f.params },
    guide: scaleGuide(f.guide, factor),
    ...(f.lod !== undefined ? { lod: f.lod } : {}),
    ...(f.built !== undefined
      ? {
          built: {
            hash: f.built.hash,
            front: f.built.front,
            generatorHash: f.built.generatorHash,
            recipeVersion: f.built.recipeVersion,
            tiers: f.built.tiers.map((t) => ({ triangles: t.triangles, colour: t.colour, normal: t.normal, bytes: t.bytes })),
          },
        }
      : {}),
  };
}

function scaleGuide(g: FormationGuide, factor: number): FormationGuide {
  if (g.kind === "collision") {
    return {
      kind: "collision",
      pieces: g.pieces.map((p) => {
        // The piece's own fields scale as the object they came from does.
        const props = p.piece
          ? (({ type: _t, shape: _s, ...rest }) => rest)(scaleObject({ type: "collision", shape: p.shape, ...p.piece }, factor) as CollisionObjectData)
          : undefined;
        return {
          ...(p.x !== undefined ? { x: p.x * factor } : {}),
          ...(p.y !== undefined ? { y: p.y * factor } : {}),
          ...(p.rot !== undefined ? { rot: p.rot } : {}),
          shape: scaleShape(p.shape, factor),
          ...(props ? { piece: props } : {}),
        };
      }),
      ...(g.subset !== undefined ? { subset: [...g.subset] } : {}),
    };
  }
  return { kind: "solid", tree: scaleSolidNode(g.tree, factor) };
}

// A node's position and sizes are lengths; its turn, its scale and a mesh's
// name are not. A mesh leaf's vertices are metres in the store, as a model's
// are, so only where it stands scales.
function scaleSolidNode(n: SolidNode, factor: number): SolidNode {
  if ("op" in n) return { op: n.op, of: n.of.map((c) => scaleSolidNode(c, factor)) };
  const pose: SolidPose = {
    ...(n.pos ? { pos: [n.pos[0] * factor, n.pos[1] * factor, n.pos[2] * factor] } : {}),
    ...(n.rot ? { rot: [...n.rot] } : {}),
    ...(n.scale ? { scale: [...n.scale] } : {}),
  };
  switch (n.prim) {
    case "box":
    case "cylinder":
      return { prim: n.prim, size: [n.size[0] * factor, n.size[1] * factor, n.size[2] * factor], ...pose };
    case "mesh":
      return { prim: "mesh", file: n.file, ...pose };
    default: {
      const prim = (n as { prim: string }).prim;
      throw new Error(
        (RETIRED_SOLID_PRIMS as readonly string[]).includes(prim)
          ? `a solid guide holds a retired "${prim}" leaf (retired 2026-11-23; the one-off migration, scripts/migrate-solid-guides.ts, is in the git history)`
          : `a solid guide holds an unknown leaf "${prim}"`,
      );
    }
  }
}
