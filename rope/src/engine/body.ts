// Node / physics-body substitute for the Godot classes the game extends.
// Only the surface the game actually touches is modelled.

import { Vec2 } from "./vec2";
import { wrapAngle } from "./mathf";
import { computeWorldVertices, isExposedCorner, shapeExtents, shapeVertices } from "./shapes";
import type { BeltLoop, RailCurve, Shape, ShapeTransform } from "./shapes";
import type { World } from "./world";
import type { TrackMount } from "./track";

// Collision CATEGORIES. Every piece of geometry belongs to one or more of them
// (its `layer`) and collides with the ones it names (its `mask`); two pieces
// meet only when each is in the other's mask (`shapesCollide`). Queries that
// are not a shape at all - a raycast, the rope's wrap scan - carry the pair as
// two numbers instead (`RayOptions`), so the same rule answers them.
//
// The categories are DISJOINT, and deliberately: the avatar is `LAYER_PLAYER`
// and not also `LAYER_SCENERY`, because a mask is read one bit at a time and a
// piece that says "not the player" would otherwise still meet the player on the
// scenery bit they shared. What was `collisionMask: 1` therefore reads
// `MASK_SOLID` below, which is the union of the three - the same set, named.
//
// Bit 1 is ordinary scene geometry; every level, every body and every recorded
// replay is on it. Bit 2 is geometry only the hook may find (a `passable` body,
// a vine link), which is why the avatar's queries miss it by construction.
export const LAYER_SCENERY = 1;
export const LAYER_ANCHOR = 2;
// The avatar - `Player` on the grapple levels, `BallPlayer` on the ball ones.
export const LAYER_PLAYER = 4;
// The chain end: the grapple `Hook`, the ball's `BallHook` and its cuff.
export const LAYER_HOOK = 8;
// The rope/chain PATH. It has no body, so nothing is ever on this layer - it
// exists as the asker's half of a mask test, which is what `wrappable` is (see
// there): a piece that does not name it is one ropes pass straight through.
export const LAYER_ROPE = 16;
// A minecart (docs/minecarts.md). A cart's pieces are on this AND on
// `LAYER_SCENERY`, so everything that meets scenery - the ball, the hook, a
// chain's wrap - meets a cart, and their mask (`MASK_CART`) leaves out
// `LAYER_SCENERY`, so the scenery and the rails under it are refused by the
// cart's own half of the test: the track holds a cart up, nothing else does.
// Carts meet each other through this bit, which is how a queue forms behind
// a blocked one.
export const LAYER_CART = 32;

// Everything in the way: what `collisionMask: 1` meant before the avatar and
// the hook had categories of their own, and the mask every query the avatar
// makes still asks for.
export const MASK_SOLID = LAYER_SCENERY | LAYER_PLAYER | LAYER_HOOK;
// Every category there is - the default a piece is born with, so a level that
// authors nothing collides with everything exactly as it always has.
export const MASK_ALL = MASK_SOLID | LAYER_ANCHOR | LAYER_ROPE;
// What a cart's pieces meet: the avatar, the hook, the chain's path and other
// carts, and no scenery (see `LAYER_CART`).
export const MASK_CART = LAYER_PLAYER | LAYER_HOOK | LAYER_ROPE | LAYER_CART;

// Does the vertex loop `verts` have an edge from `p` to `q`, either way round?
// Pieces cut from one outline share the cut's two vertices exactly, up to the
// float noise of each piece's own re-centring.
const SEAM_EPSILON = 1e-6;
function sharesEdge(verts: readonly Vec2[], p: Vec2, q: Vec2): boolean {
  const near = (u: Vec2, v: Vec2): boolean => Math.abs(u.x - v.x) < SEAM_EPSILON && Math.abs(u.y - v.y) < SEAM_EPSILON;
  for (let k = 0; k < verts.length; k++) {
    const u = verts[k]!;
    const v = verts[(k + 1) % verts.length]!;
    if ((near(u, q) && near(v, p)) || (near(u, p) && near(v, q))) return true;
  }
  return false;
}

// Is `p` inside (or on) the convex vertex loop `verts`, wound as every vertex
// shape is (outward normal `(e.y, -e.x)` along each edge `e`)? Within
// `SEAM_EPSILON` of a face counts as on it, so a point on a seam is inside both
// pieces that share it.
function loopContains(verts: readonly Vec2[], p: Vec2): boolean {
  for (let k = 0; k < verts.length; k++) {
    const a = verts[k]!;
    const e = verts[(k + 1) % verts.length]!.sub(a);
    const len = e.length();
    if (len < 1e-12) continue;
    if ((e.y * (p.x - a.x) - e.x * (p.y - a.y)) / len > SEAM_EPSILON) return false;
  }
  return true;
}

// Live view of a body's collision shape (position/rotation track the body).
// `localOffset` mounts the shape away from the body origin in the body's local
// frame (rotates with the body); the default zero keeps single-shape bodies
// centred, exactly as before.
export class CollisionShape2D implements ShapeTransform {
  // Which categories this PIECE collides with. The default is everything, so a
  // shape that says nothing behaves exactly as every shape did before masks
  // existed - which is what keeps the recorded corpus bit-identical.
  //
  // Per SHAPE, and it has to be: the case it exists for is one body whose
  // pieces answer differently - a stool whose SEAT stops the avatar while its
  // LEGS, set back in z to either side of the gameplay plane, are geometry the
  // avatar walks between and the chain passes through, but which still stand on
  // the floor. A body-level mask cannot say that, and moving the legs to a body
  // of their own would make them a separate thing to place, weigh and knock
  // over. It is the rule the rest of the engine already states: "`obj` identity
  // answers 'does this move as one rigid piece with that', `shape` identity
  // answers 'is this the same surface'", and which things a surface is in the
  // way of is the second question.
  mask = MASK_ALL;

  // Which categories this piece BELONGS to, or null to answer with its body's
  // (`CollisionObject2D.collisionLayer`). Null is every piece of every level:
  // membership is what a thing IS, and a body's pieces are all the same thing -
  // it is `passable` that moves a whole body onto `LAYER_ANCHOR`, and it does so
  // without knowing what pieces the body has or when they were mounted. The
  // override is here for the few code-built bodies that carry a piece of another
  // category, and so that the layer and the mask are read off the same object.
  private ownLayer: number | null = null;

  get layer(): number {
    return this.ownLayer ?? this.owner.collisionLayer;
  }

  set layer(value: number) {
    this.ownLayer = value;
  }

  // May the rope catch on this shape? True for scene geometry — a compound
  // body's pieces are all real corners the rope wraps. False is for a shape
  // that exists as a *contact* proxy rather than as rope geometry: the ball &
  // chain avatar's mounting loop is solid so the ball can rest and tip on it,
  // but the chain deploys *through* it, so wrapping it would double-count the
  // one piece of geometry the chain is already threaded through.
  //
  // A property of the shape rather than of the body, because a compound body
  // can legitimately be both at once — which is exactly the ball's case, and
  // a level's too: `CollisionObjectData.wrappable` authors it per piece, for
  // the wheel whose rim is turned and whose hub winds the chain.
  //
  // It is the `LAYER_ROPE` bit of the mask and nothing else, so the two cannot
  // drift apart: "solid, but not rope geometry" and "collides with everything
  // except the rope" are the same sentence, and a piece that has opted out of
  // the avatar and the hook has almost always opted out of the chain too (the
  // legs above). The name stays because every rope path is written in it.
  get wrappable(): boolean {
    return (this.mask & LAYER_ROPE) !== 0;
  }

  set wrappable(value: boolean) {
    this.mask = value ? this.mask | LAYER_ROPE : this.mask & ~LAYER_ROPE;
  }

  // Is this surface hook-proof? A hook that reaches it is destroyed (the grapple
  // hook) or deflected (the ball's), instead of anchoring. It blocks motion
  // exactly as any other solid shape does - hook-proof is about the *rope*, and
  // nothing else.
  //
  // A property of the SHAPE, and it has to be: which surface the hook reached is
  // a collision question, and every collision question here is about a shape
  // rather than a body ("`obj` identity answers 'does this move as one rigid
  // piece with that', `shape` identity answers 'is this the same surface'").
  // Held on the body it could not express either of the two things levels
  // actually want - a hook-proof crate that still falls and is hauled about
  // (a body kind cannot be `rigid` and `impermeable` at once), or a compound
  // wall with one attachable ledge and hook-proof faces everywhere else.
  impermeable = false;

  // Is this surface a RAIL - a thin bar the manacle clamps around rather than
  // bites into, and then slides along? The hook still anchors to it (a rail is
  // attachable; hook-proof wins if both are set), but the anchor is a
  // `RopeClamp` riding the bar's own CURVE (`lib/rail.ts`) instead of a fixed
  // point on its face, free to travel along it under the chain's pull against
  // the rail's friction and to hang in the cuff's bore across it.
  //
  // The curve itself rather than a flag, because a rail IS its curve: an
  // authored `curve` shape is stroked at load into the convex pieces that tile
  // it (`lib/stroke.ts`), and every one of those pieces holds the same
  // `RailCurve` object - so a hook that strikes any of them finds the whole
  // bar, and no piece has to reconstruct a centreline from its own proportions.
  // Null is every other surface.
  //
  // Per SHAPE for the reason `impermeable` is, and the case it exists for is
  // a body made of both: a hanging lantern whose handles are rails and whose
  // lid, bulb and base are hook-proof. Solid for everything else - the avatar
  // stands on it, bodies collide with it, other chains wrap its corners.
  rail: RailCurve | null = null;

  // Is this surface a ROD - a rail running THROUGH the gameplay plane, which
  // the plane cuts as a circle: a ladder's rung seen end-on, a handle, a peg
  // stood out of a wall? The manacle closes round it CENTRED on its axis and
  // turns freely about it (`RopeRod`, `lib/rod.ts`) rather than biting the
  // circle's face and being bolted there at the angle it arrived at. Only a
  // circle no thicker than the cuff's bore is one (`ROD_MAX_RADIUS`).
  //
  // Per SHAPE for the reason `rail` is: a ladder is one body of many rungs,
  // a crate is one body with a handle. Hook-proof wins where both are set.
  // Solid for everything else - other chains wrap it, the ball rolls on it.
  rod = false;

  // The CONVEYOR BELT this piece is part of, or null (`lib/belt.ts`): an
  // authored `belt` shape is built into a disc per wheel and a thin quad per
  // run of its band, and all of them hold the same `BeltLoop`, in the body's
  // local frame, as the pieces of a rail share one `RailCurve`.
  //
  // `beltSpeed` is how fast the belt's surface runs along the loop, m/s,
  // signed by the loop's sense (positive turns it clockwise on screen). 0 on
  // every other surface, and on a belt that is authored standing still -
  // which then builds and plays exactly as the same pieces authored as plain
  // statics would.
  belt: BeltLoop | null = null;
  beltSpeed = 0;

  // How VISCOUS this surface is - mud, tar, wet clay: a face the manacle bites
  // exactly as it bites any other, but does not hold still in. The cuff creeps
  // through it in the direction of the chain's pull, at a rate set by how hard
  // the chain pulls and by this number (`lib/viscous.ts`, `RopeEmbed`): a
  // hanging ball draws it slowly toward itself, a falling ball caught on it
  // drags it a long way before the ball is slowed to a hang, and once the
  // cuff's mouth has crept clear of the geometry there is nothing left holding
  // it and it drops out. Solid for everything else - the avatar stands on it,
  // bodies collide with it, other chains wrap its corners.
  //
  // Zero - every ordinary surface - is solid. One is the reference mud the
  // creep constants are quoted for, and the number scales the LOAD the law
  // reads: mud at 2 needs twice the pull for the same creep, at 0.5 half.
  //
  // Per SHAPE for the reason `impermeable` is: a wall of stone with one mud
  // patch is one body, and which surface the hook reached is a question about
  // a shape. Hook-proof wins where both are set, as it does over a rail, and
  // a rail wins over this - a rail is clamped around rather than bitten.
  viscosity = 0;
  // The SLIP FLOOR of a viscous face, newtons (`creepSpeed`'s `floor`): the
  // mud holds the cuff dead still under any pull up to it and creeps by the
  // law above it - static friction for mud. Zero creeps under any pull at
  // all, the law as it was. Meaningless on a face that is not viscous.
  slipFloor = 0;

  get viscous(): boolean {
    return this.viscosity > 0;
  }

  // Physical density preset retained as authoring metadata. Mass and inertia
  // are computed at build time; audio reads soundMaterial independently.
  material: string | null = null;
  // Authored audio surface; never consulted by physics. Null means automatic.
  soundMaterial: string | null = null;

  constructor(
    public owner: CollisionObject2D,
    public shape: Shape,
    public localOffset: Vec2 = Vec2.ZERO,
    // Rotation of the shape *within* the body's local frame, radians. A compound
    // body is authored as several pieces at their own angles - an L of two rects
    // meeting at 45°, a hull of polygons - and one body rotation cannot express
    // that. The default 0 makes a shape's rotation exactly the body's, which is
    // what every single-shape body (and every recorded replay) has.
    public localRotation = 0,
  ) {}

  // Where this shape lives in its owner's shape list, stamped by
  // `setShape`/`addShape`/`removeShape`. The broadphase's candidate sort key
  // alongside the owner's `worldIndex` (see there).
  mountIndex = 0;
  // Not part of the body's DRAWN outline: something else draws what this piece
  // is (the chain's manacle, clamped to a face and drawn by the chain renderer
  // at the cuff's own pose), so the body renderers leave it out of the fill
  // and the edge. It collides exactly as any other piece does.
  hidden = false;
  // This shape's leaf in the world's broadphase tree, -1 while it has none.
  // Owned entirely by `World.syncBroadphase`.
  broadphaseProxy = -1;

  // Half-extents of this shape's world-axis-aligned box, cached against the
  // rotation (and shape object) they were computed at. A pure function of both,
  // so the cache cannot change any answer - what it removes is the per-vertex
  // rotate the old per-query `shapeExtents` calls burned, which the profiler
  // had at 6% of the frame.
  private extentsCache: Vec2 | null = null;
  private extentsCacheRot = 0;
  private extentsCacheShape: Shape | null = null;

  extents(): Vec2 {
    const rot = this.globalRotation;
    if (
      this.extentsCache !== null &&
      this.extentsCacheRot === rot &&
      this.extentsCacheShape === this.shape
    ) {
      return this.extentsCache;
    }
    const e = shapeExtents(this);
    this.extentsCache = e;
    this.extentsCacheRot = rot;
    this.extentsCacheShape = this.shape;
    return e;
  }

  // Both caches below key on the owner's `transformVersion`, which every
  // transform write bumps (the setters above are the only writes), plus the
  // identity of whatever else the answer reads - the mount offset, the shape -
  // so a re-mount or a swapped shape misses rather than lies. Same expression,
  // same bits: the sim's determinism does not see them. What they remove is
  // the rotation, the two allocations and the trig-slot lookup that the
  // contact gather, the broadphase sync, the chain sweep and the drape were
  // each repeating for every shape they looked at, on bodies that mostly had
  // not moved since the last time they asked.
  private positionVersion = -1;
  private positionOffset: Vec2 | null = null;
  private positionValue: Vec2 = Vec2.ZERO;

  get globalPosition(): Vec2 {
    const owner = this.owner;
    if (this.positionVersion === owner.transformVersion && this.positionOffset === this.localOffset) {
      return this.positionValue;
    }
    const p = owner.globalPosition.add(this.localOffset.rotated(owner.globalRotation));
    this.positionVersion = owner.transformVersion;
    this.positionOffset = this.localOffset;
    this.positionValue = p;
    return p;
  }
  get globalRotation(): number {
    return this.owner.globalRotation + this.localRotation;
  }

  private verticesVersion = -1;
  private verticesOffset: Vec2 | null = null;
  private verticesShape: Shape | null = null;
  private verticesValue: readonly Vec2[] = [];

  // The vertex loop in world space, one array per transform. Shared with every
  // caller, so nobody may write into it; `polyEdgeNormal` memoises on it too,
  // which is what makes a world loop's normals free after the first ask.
  worldVertices(): readonly Vec2[] {
    const owner = this.owner;
    if (
      this.verticesVersion === owner.transformVersion &&
      this.verticesOffset === this.localOffset &&
      this.verticesShape === this.shape
    ) {
      return this.verticesValue;
    }
    const verts = computeWorldVertices(this);
    this.verticesVersion = owner.transformVersion;
    this.verticesOffset = this.localOffset;
    this.verticesShape = this.shape;
    this.verticesValue = verts;
    return verts;
  }

  // This shape's vertex `i` in world space. Circles have none.
  globalVertex(i: number): Vec2 | null {
    const v = shapeVertices(this.shape)[i];
    return v ? this.globalPosition.add(v.rotated(this.globalRotation)) : null;
  }

  // Is vertex `i` still a corner of the BODY, rather than a join swallowed by a
  // sibling piece? The rope may only bend around the first kind and the player
  // may only hang from the first kind (see `isExposedCorner`).
  //
  // Computed once and cached, because it is a property of how the body's pieces
  // are ARRANGED, and that arrangement is rigid: every piece rides the body's
  // transform, so moving or turning the body carries them all together and
  // cannot expose or bury a corner. Asking per query instead is what let three
  // separate call sites each answer it their own way, and each get it wrong.
  //
  // Invalidated when the body's shape set changes, and when a mounted shape is
  // moved through `moveShape`. Mutating a mounted shape's `localOffset` /
  // `localRotation` by hand would not invalidate it, and nothing does that:
  // pieces are placed by `mountPieces`, `reoriginTo` (an off-centre pivot's
  // bearing) still runs at build, and the one piece that moves while the level
  // is running - a manacle creeping through a viscous face (`RopeEmbed`) - is
  // moved through `moveShape`.
  isVertexExposed(i: number): boolean {
    if (this.shape.kind === "circle") return false;
    if (!this.exposedVertices) {
      const siblings = this.owner.getShapes();
      this.exposedVertices = shapeVertices(this.shape).map((_, k) => {
        const v = this.globalVertex(k);
        return v !== null && isExposedCorner(v, siblings);
      });
    }
    return this.exposedVertices[i] ?? false;
  }

  private exposedVertices: boolean[] | null = null;

  // Is the face leaving vertex `i` a SEAM - an edge this piece shares with a
  // sibling, where a concave outline was cut into convex pieces - rather than
  // part of the body's surface? Cached with the corners and for the same
  // reason (see `isVertexExposed`). The contact manifold never takes a seam
  // as the face a contact is made against (`loopVsLoop`).
  isFaceInternal(i: number): boolean {
    if (this.shape.kind === "circle") return false;
    if (!this.internalFaces) {
      const verts = this.worldVertices();
      const siblings = this.owner.getShapes().filter((s) => s !== this && s.shape.kind !== "circle");
      this.internalFaces = verts.map((p, k) => {
        const q = verts[(k + 1) % verts.length]!;
        return siblings.some((s) => sharesEdge(s.worldVertices(), p, q));
      });
    }
    return this.internalFaces[i] ?? false;
  }

  private internalFaces: boolean[] | null = null;

  // How a point inside this piece leaves the BODY: the nearest point on the
  // body's surface - every face of every piece that is not a seam - and the
  // outward direction to it. A circle whose way out of a piece would be a seam
  // is pushed out here instead (`isSeam` in collision.ts, `loopVsCircle`): the
  // nearest exit of a compound can be a SIBLING's face, which this piece alone
  // cannot see, and a circle in a 5 cm sliver cut in two along its length
  // reached neither half's own face from 3 mm past the seam.
  //
  // One piece answers for the body, so a circle on a seam is one contact and
  // not two: the first-mounted piece that contains the point. Every other
  // piece, and this one when the point is not inside it, answers null.
  surfaceExit(p: Vec2): { point: Vec2; normal: Vec2; dist: number } | null {
    if (this.shape.kind === "circle") return null;
    const siblings = this.owner.getShapes();
    if (!loopContains(this.worldVertices(), p)) return null;
    for (const s of siblings) {
      if (s === this) break;
      if (s.shape.kind !== "circle" && loopContains(s.worldVertices(), p)) return null;
    }
    let point: Vec2 | null = null;
    let normal = Vec2.ZERO;
    let bestSq = Infinity;
    for (const s of siblings) {
      if (s.shape.kind === "circle") continue;
      const verts = s.worldVertices();
      for (let k = 0; k < verts.length; k++) {
        if (s.isFaceInternal(k)) continue;
        const a = verts[k]!;
        const ab = verts[(k + 1) % verts.length]!.sub(a);
        const lenSq = ab.lengthSquared();
        if (lenSq < 1e-24) continue;
        const t = Math.max(0, Math.min(1, p.sub(a).dot(ab) / lenSq));
        const c = a.add(ab.mul(t));
        const d = p.distanceSquaredTo(c);
        if (d < bestSq) {
          bestSq = d;
          point = c;
          const len = Math.sqrt(lenSq);
          normal = new Vec2(ab.y / len, -ab.x / len);
        }
      }
    }
    if (point === null) return null;
    const dist = Math.sqrt(bestSq);
    // From inside, the way out is toward the surface point; on it, the face's.
    return { point, normal: dist > 1e-9 ? point.sub(p).div(dist) : normal, dist };
  }

  // Drop the cached world pose (`globalPosition`, `worldVertices`). Both are
  // keyed on the mount offset's identity but not on `localRotation`, so a
  // piece turned in place through `moveShape` has to say so.
  forgetPose(): void {
    this.positionVersion = -1;
    this.verticesVersion = -1;
  }

  invalidateExposure(): void {
    this.exposedVertices = null;
    this.internalFaces = null;
  }

  // Work out the corners and seams now (`isVertexExposed`, `isFaceInternal`),
  // rather than the first time something asks: the level's build does it for
  // every compound body (`BallLevel`), so a body of many pieces is not worked
  // out in the step the rope or the ball first reaches it.
  primeExposure(): void {
    if (this.shape.kind === "circle" || shapeVertices(this.shape).length === 0) return;
    this.isVertexExposed(0);
    this.isFaceInternal(0);
  }
}

let nextId = 1;

// Do these two pieces collide? The Box2D rule: each must be in the other's
// mask, so either side alone can decline the pair and neither can force it.
//
// Every narrowphase in the engine goes through this one function - the contact
// gather, the depenetration passes, the character sweep and the continuous
// sweep - rather than each testing the bits its own way, because the class of
// bug the shape-versus-body rule exists to stop is precisely a filter applied
// to one path and forgotten on the next: a leg the avatar walks between and is
// then depenetrated out of is a leg that has not been excluded from anything.
//
// The default pair (`LAYER_SCENERY`, `MASK_ALL`) is true on both halves, so a
// world that authors no mask is one this function never says no in.
export function shapesCollide(a: CollisionShape2D, b: CollisionShape2D): boolean {
  return (a.layer & b.mask) !== 0 && (b.layer & a.mask) !== 0;
}

// Monotonic count of transform writes across ALL bodies in the process - the
// per-body `transformVersion`s summed, effectively. One integer comparison
// answers "has ANY body moved since I last looked", which is what lets derived
// geometry (a rope's span list) be memoized without watching each body it
// touches. Never reset.
let transformEpoch = 0;
export function currentTransformEpoch(): number {
  return transformEpoch;
}
// For a write that moves derived geometry WITHOUT moving a body: a rope
// contact sliding along the body it rides (see `RopeClamp`). The memoized span
// list is keyed on this count, so a contact that moves and does not bump it is
// a path the solver keeps measuring at its old length.
export function bumpTransformEpoch(): void {
  transformEpoch++;
}

export abstract class CollisionObject2D {
  readonly id: number = nextId++;
  // Position in the order its world was built, stamped by `World.add`. `id` is a
  // process-global counter, so a second level built in the same process (the
  // selftest runs a script and then replays it) numbers its bodies differently;
  // the build index is per world and therefore the same in both, which is what
  // makes it the name a full-world digest can be compared by. -1 until added.
  buildIndex = -1;
  // Position in its world's `bodies` array, maintained by `World.add`/`remove`.
  // The broadphase sorts its candidates by this so they are visited in exactly
  // the order the full `for (const body of this.bodies)` scans used to visit
  // them - which is what keeps every tie-break, and therefore every recorded
  // replay, bit-identical. -1 until added; areas never get one.
  worldIndex = -1;
  // Set when the transform (or shape set) has changed since the broadphase
  // last saw this body; cleared by `World.syncBroadphase`.
  broadphaseDirty = false;
  // Bumped on every transform write. "Has anything moved this body since I
  // last looked" is then one integer comparison, which is what lets a
  // converged constraint prove its next solve would be the identity and skip
  // it (see `SceneChain.solve`). Never reset, never compared across bodies.
  transformVersion = 0;
  name = "";
  private position_ = Vec2.ZERO;
  private rotation_ = 0;

  // The transform writes are the broadphase's only change signal: every path
  // that moves a body - integration, depenetration, the editor - lands here,
  // and marking on write is what lets a settled body cost the tree nothing.
  get globalPosition(): Vec2 {
    return this.position_;
  }

  // The version moves only when the VALUE does. A frame has several places
  // that write every rigid body's transform back unconditionally (the winch's
  // haul rollback, a path restore), and a write of the same number is not a
  // move: bumping on it woke every sleeping chain in the level on every frame
  // the ball wound its chain. The object is stored regardless, so the bits a
  // caller computed (a -0 included) are the bits kept.
  set globalPosition(value: Vec2) {
    const moved = value.x !== this.position_.x || value.y !== this.position_.y;
    this.position_ = value;
    if (!moved) return;
    this.transformVersion++;
    transformEpoch++;
    if (!this.broadphaseDirty) this.world?.markBroadphaseDirty(this);
  }

  get globalRotation(): number {
    return this.rotation_;
  }

  set globalRotation(value: number) {
    const moved = value !== this.rotation_;
    this.rotation_ = value;
    if (!moved) return;
    this.transformVersion++;
    transformEpoch++;
    if (!this.broadphaseDirty) this.world?.markBroadphaseDirty(this);
  }
  // Which categories this body's pieces belong to, unless a piece says
  // otherwise (`CollisionShape2D.layer`). Membership is what a thing IS, and a
  // body is one thing: the avatar is the avatar in all of its pieces. Its
  // MASK is not here for the opposite reason - which things a surface is in the
  // way of is a question about that surface.
  collisionLayer = LAYER_SCENERY;
  // The hook's mirror image of `CollisionShape2D.impermeable`: the hook reaches
  // this body and anchors to it, and everything else passes straight through.
  // The avatar walks and swings through it, loose debris falls through it, the
  // rope never wraps it - a background leaf on a stem the hook can catch, a
  // grate, a girder, a chandelier hung behind the level the player swings from.
  //
  // A property of the BODY and not of a shape, unlike hook-proofing. Hook-proof
  // asks "which surface did the hook reach", which is a question about one face;
  // this asks "is this thing in the way at all", and a body half in the way is
  // not a thing a level can mean - a compound leaf's pieces are one leaf.
  //
  // It was a body KIND (`anchor`), which cost the case this exists for: a kind
  // is what a body IS, so a passable body could only ever be immovable scenery,
  // and a leaf that hangs off a sprung stem is a `rigid` body. A flag composes
  // with every kind instead, exactly as `impermeable` and `pivot` do.
  //
  // Setting it moves the body onto `LAYER_ANCHOR`, which is what makes every
  // `MASK_SOLID` query (the player's raycasts, ledge detection) miss it while
  // the hook, which asks for every category, still finds it. The two always
  // agree because one writes the other; a caller that set the layer by hand and
  // the flag not at all is what the pairing removes.
  get passable(): boolean {
    return this.isPassable;
  }

  set passable(value: boolean) {
    this.isPassable = value;
    this.collisionLayer = value ? LAYER_ANCHOR : LAYER_SCENERY;
  }

  private isPassable = false;
  // A body can carry more than one collision shape (a compound body). The first
  // is what `primaryShape()` returns for the few call sites that legitimately
  // mean exactly that shape; the rest are offset auxiliaries.
  collisionShapes: CollisionShape2D[] = [];
  // The shapes the broadphase currently holds leaves for - a snapshot taken by
  // `World.syncBroadphase` so a later `setShape` (which replaces the array
  // outright) still lets it find and drop the stale leaves.
  proxiedShapes: readonly CollisionShape2D[] = [];
  // Bodies excused from colliding with this one (Godot AddCollisionExceptionWith).
  readonly exceptions = new Set<number>();
  world: World | null = null;
  // Optional authored appearance (level geometry): hex fill colour + 0..1 fill
  // opacity. Null = the renderer uses its type-based default. Borders draw fully
  // opaque in `fillColor` regardless of `fillOpacity`.
  fillColor: string | null = null;
  fillOpacity = 1;
  // Surface friction of this body's geometry, 0 (ice) .. 1 (rubber). It scales
  // every contact-friction term another body applies *against* this one: the
  // character controller's ground and wall friction, and a rigidbody's Coulomb
  // friction, stiction and contact damping. 1 is the default and multiplies
  // those constants by exactly 1, so untouched levels — and recorded replays,
  // which predate this field — stay bit-identical.
  //
  // What it ANSWERS is the authored value scaled by how much of the body is in
  // water, which is why it is a getter: a submerged body is a body whose grip on
  // whatever it is resting on has largely gone, and every friction term in the
  // engine already reads this one property. Doing it here rather than at the
  // half-dozen places that combine two bodies' frictions is what stops the
  // Coulomb cone, the stiction pin and the contact damping disagreeing about
  // whether the ball is under water.
  private authoredFriction = 1;

  get surfaceFriction(): number {
    // `submerged === 0` is the whole of every level that authors no water, and
    // the branch is what keeps it EXACTLY the authored number rather than the
    // authored number times one - which is the same value, but only because
    // IEEE-754 says so, and the recorded corpus should not have to rely on it.
    if (this.submerged <= 0) return this.authoredFriction;
    return this.authoredFriction * (1 - this.submerged * WATER_TRACTION_LOSS);
  }

  set surfaceFriction(value: number) {
    this.authoredFriction = value;
  }

  // How bouncy this body's surface is, and how hard it throws back whatever
  // lands on it. Both are read off BOTH sides of a contact and the larger wins
  // (`contactBounce` in world.ts), so a trampoline pad states its own bounce
  // once and everything that meets it - the ball, its hook, a crate - is thrown
  // by it without knowing the pad exists.
  //
  // Here rather than on `RigidBody2D`, which is where `restitution` lived while
  // only a dynamic body could author one: a trampoline is a STATIC surface, and
  // the pair's bounce is a fact about the two surfaces meeting rather than about
  // whichever of them is the one that moves. Both default to 0 and MUST stay so
  // - recorded replays predate the fields, and a static contributing 0 is
  // exactly what the pair max used to read off it.
  //
  // `restitution` is the fraction of the inward normal velocity reflected back:
  // 0 is fully inelastic (the approach is simply cancelled), 1 a perfect bounce.
  // It is a RATIO, so what a body leaves with is proportional to what it arrived
  // with, and a body that arrives slowly leaves slowly.
  //
  // `launchSpeed` is the m/s the surface throws THE BALL with regardless of that
  // - the spring in a trampoline, which is stored in the pad and not in the
  // arrival. It is a FLOOR under the outgoing normal speed, so a ball that has
  // dropped 20 cm leaves at the same speed as one that has fallen the height of
  // the level, which is the whole of what makes a pad a launcher rather than a
  // bouncy floor. Anything else is thrown by the same pad face - the ball's
  // mass moving out at this speed - so heavier bodies leave slower and lighter
  // ones faster, up to twice it (`launchThrow`). It is paid at ANY touch, so
  // nothing can rest on a pad - the ball on its chain and the hook included
  // (`hookDeflects`). See `contactBounce` (engine/bounce.ts) for how the two
  // combine.
  restitution = 0;
  launchSpeed = 0;

  // BREAKABLE: how hard a hit has to be to hurt this body, in newtons, and how
  // many such hits it survives. `breakForce` 0 - every body in every level
  // authored before the pair - is a body nothing can break, and the whole
  // mechanism costs it one `=== 0` test a frame (see `level/breakable.ts`).
  //
  // A force rather than an impulse because it is what an author is choosing:
  // "this crust holds a resting ball and gives way to a slam" is a statement
  // about how hard the thing is pushed, and the step it is pushed for is the
  // sim's business, not the level's. What is measured against it is the
  // solver's own accumulated normal impulse over the step (`ContactConstraint.
  // normalImpulse / dt`), summed over the pieces one other body is pressing on.
  //
  // Per BODY and not per shape, unlike `impermeable` and `viscosity`. Those
  // answer "which surface did the hook reach", which is a question about one
  // face; this one destroys the whole thing, and a body half broken is not
  // something a level can mean - a compound crate's pieces are one crate. A hit
  // on any piece therefore counts toward the one tally.
  breakForce = 0;
  // Hits at or over `breakForce` this body survives. 1 is the honest default:
  // a threshold with no durability beside it means "breaks when hit that hard".
  // Only read when `breakForce` is set.
  durability = 1;
  // How many distinct hits it has taken so far. SIM STATE, written only by the
  // per-frame scan and reset by nothing: a body that has been cracked twice
  // stays cracked. What counts as distinct is the scan's to decide - a body
  // resting on this one presses on it every frame and hit it once (see
  // `level/breakable.ts`).
  impactHits = 0;

  // How much of this body is inside a `WaterArea`, 0 (dry) .. 1 (under). Written
  // once per frame by `World.applyWaterDrag` and never read by anything the sim
  // does not run: it is 0 for every body in a level with no water areas, so the
  // whole mechanism is invisible to a level that authors none.
  submerged = 0;

  // Reset the body to a single centred shape (Godot's usual one-CollisionShape
  // node). Replaces any auxiliaries.
  setShape(shape: Shape): CollisionShape2D {
    const s = new CollisionShape2D(this, shape);
    this.collisionShapes = [s];
    if (!this.broadphaseDirty) this.world?.markBroadphaseDirty(this);
    return s;
  }

  // Corner exposure is a property of the whole shape set, so adding or replacing
  // a shape invalidates every piece's cache, not just the new one's.
  private invalidateExposure(): void {
    for (const s of this.collisionShapes) s.invalidateExposure();
  }

  // Mount an extra shape offset (and optionally turned) in the body's local
  // frame; both ride the body's transform.
  addShape(shape: Shape, localOffset: Vec2, localRotation = 0): CollisionShape2D {
    const s = new CollisionShape2D(this, shape, localOffset, localRotation);
    s.mountIndex = this.collisionShapes.length;
    this.collisionShapes.push(s);
    this.invalidateExposure();
    if (!this.broadphaseDirty) this.world?.markBroadphaseDirty(this);
    return s;
  }

  // Move a shape `addShape` mounted to a new offset in the body's local frame,
  // keeping its rotation unless it is handed a new one. The one thing that
  // repositions a mounted piece while the level runs is the manacle - creeping
  // through a viscous face (`RopeEmbed.slip`), or carried round a conveyor
  // belt and turned as it goes (`RopeRide.carry`) - and it goes through here
  // so every cache keyed on where the pieces stand - the piece's own pose, the
  // corner exposure, the broadphase leaf, the memoized span list - is told. A
  // shape the body does not carry is a no-op.
  moveShape(s: CollisionShape2D, localOffset: Vec2, localRotation = s.localRotation): void {
    if (!this.collisionShapes.includes(s)) return;
    s.localOffset = localOffset;
    s.localRotation = localRotation;
    s.forgetPose();
    this.invalidateExposure();
    bumpTransformEpoch();
    if (!this.broadphaseDirty) this.world?.markBroadphaseDirty(this);
  }

  // Unmount a shape `addShape` mounted. The primary never goes - a body with no
  // shape is not something the world has an answer for - and a shape the body
  // does not carry is a no-op. The broadphase leaf is the world's to drop, and
  // it drops it on the next sync from the snapshot it keeps (`World.syncBody`,
  // which already handles `setShape` replacing the whole set).
  removeShape(s: CollisionShape2D): void {
    const i = this.collisionShapes.indexOf(s);
    if (i <= 0) return;
    this.collisionShapes.splice(i, 1);
    for (let k = i; k < this.collisionShapes.length; k++) this.collisionShapes[k]!.mountIndex = k;
    this.invalidateExposure();
    if (!this.broadphaseDirty) this.world?.markBroadphaseDirty(this);
  }

  // The primary (first-mounted) shape, and ONLY that one.
  //
  // Named for what it returns rather than for what a single-shape body happens
  // to make it mean. It used to be `getShape()`, and every caller that read it
  // as "this body's shape" went on believing the rest of a compound body was not
  // there: the hook's swept attach test flew straight through the second piece
  // of a three-piece wall, and the embedding invariants could not see a chain
  // buried in one either (`session-306f`).
  //
  // Legitimate uses are a body asking about ITSELF where it is known to carry
  // one shape - mass and inertia at construction, the avatar's own radius, the
  // character sweep's moving shape. Anything asking about *another* body's
  // geometry wants `getShapes()`, or one of the whole-body queries in
  // `engine/collision.ts` that iterate it for you.
  //
  // Areas used to be on that list and are not any more. They were single-shape
  // by construction only while every authored polygon was convex; an authored
  // concave outline is cut into convex pieces at load, so a killzone with a
  // notch in it is a several-shape area and `World.integrate` iterates them
  // (`areaOverlapsBody`) rather than acting through the first piece alone.
  primaryShape(): CollisionShape2D {
    const s = this.collisionShapes[0];
    if (!s) throw new Error(`No shape found for body ${this.name}`);
    return s;
  }

  // Every collision shape the body carries (primary first).
  getShapes(): readonly CollisionShape2D[] {
    return this.collisionShapes;
  }

  hasShape(): boolean {
    return this.collisionShapes.length > 0;
  }

  addCollisionExceptionWith(other: CollisionObject2D): void {
    this.exceptions.add(other.id);
    other.exceptions.add(this.id);
  }

  removeCollisionExceptionWith(other: CollisionObject2D): void {
    this.exceptions.delete(other.id);
    other.exceptions.delete(this.id);
  }

  // Removed from the world tree (Godot GetParent().RemoveChild(this)).
  removed = false;

  // --- render interpolation -------------------------------------------------
  // The transform as it was at the start of the current physics step, so the
  // renderer can draw between two sim states instead of snapping to the newest
  // one. Without it a body moves only 60 times a second while the display
  // refreshes at 120 or 144 Hz, and the repeated/skipped frames read as jitter.
  //
  // These fields are **render-only**: the sim never reads them, so capturing
  // and interpolating them cannot change a recorded run.
  private prevPosition_r: Vec2 = Vec2.ZERO;
  private prevRotation_r = 0;
  // False until the first capture — a body spawned mid-frame has no previous
  // transform, and interpolating from the origin would fling it across the
  // level for one frame. It simply draws at its current transform instead.
  private hasPrev_r = false;

  // Called by World once per physics step, before anything moves.
  captureRenderTransform(): void {
    this.prevPosition_r = this.globalPosition;
    this.prevRotation_r = this.globalRotation;
    this.hasPrev_r = true;
  }

  // Position to draw at: `alpha` is the fraction of a step elapsed since the
  // last one (leftover accumulator / step), so 0 is the previous sim state and
  // 1 the current one.
  renderPosition(alpha: number): Vec2 {
    if (!this.hasPrev_r) return this.globalPosition;
    return this.prevPosition_r.lerp(this.globalPosition, alpha);
  }

  // Rotation to draw at, taken the short way round so a body crossing ±π
  // interpolates through the wrap instead of unwinding a full turn.
  renderRotation(alpha: number): number {
    if (!this.hasPrev_r) return this.globalRotation;
    return this.prevRotation_r + wrapAngle(this.globalRotation - this.prevRotation_r) * alpha;
  }

  // The primary shape at the interpolated transform — what the renderer paths
  // instead of the live `primaryShape()`.
  renderShape(alpha: number): ShapeTransform {
    const rot = this.renderRotation(alpha);
    return this.placeShape(this.primaryShape(), this.renderPosition(alpha), rot);
  }

  // Every shape at the interpolated transform, primary first. A compound body is
  // several pieces on one transform, so the renderer draws them all rather than
  // only the one `renderShape` returns.
  renderShapes(alpha: number): ShapeTransform[] {
    const pos = this.renderPosition(alpha);
    const rot = this.renderRotation(alpha);
    return this.collisionShapes.map((s) => this.placeShape(s, pos, rot));
  }

  private placeShape(s: CollisionShape2D, pos: Vec2, rot: number): ShapeTransform {
    return {
      shape: s.shape,
      globalPosition: pos.add(s.localOffset.rotated(rot)),
      globalRotation: rot + s.localRotation,
    };
  }
}

export abstract class PhysicsBody2D extends CollisionObject2D {
  // Mobility classification (game-design.md): can this body's transform change
  // over time? Separate axis from "physics-driven".
  get isMobile(): boolean {
    return false;
  }

  // Whether the surface this body presents can have a velocity at a contact.
  // `isMobile` is about the TRANSFORM moving (the tree, the sweep baselines,
  // a ledge that follows its body); this is about `velocityAtPoint` being
  // allowed to answer non-zero. They agree for every body but a conveyor,
  // whose transform is still while its surface runs (`lib/belt.ts`,
  // `ConveyorBody`).
  //
  // So a site that asks "may this surface CARRY me" - the avatar's grounded
  // and wall carry, the stiction pin and the steered grip declining a surface
  // that runs out from under them - reads this, and a site that asks "does
  // this body's frame move" keeps reading `isMobile`.
  get surfaceMoves(): boolean {
    return this.isMobile;
  }

  // Surface velocity at a world point: v + ω × r (game-design.md, velocity
  // inheritance). Static bodies are immobile, so zero.
  velocityAtPoint(_worldPoint: Vec2): Vec2 {
    return Vec2.ZERO;
  }

  // Whether the body is currently rotating — drives the character
  // controller's grip grace on near-threshold faces (game-design.md).
  get isRotating(): boolean {
    return false;
  }

  // Does this body block motion? False for a `passable` body, which the hook
  // anchors to but nothing collides with, and for a vine link, which is blocked
  // by statics but blocks nothing itself. Queries that scan bodies generically -
  // ledge detection, the debug overlay, the rope's wrap list - filter on this
  // rather than naming a class.
  get isSolid(): boolean {
    return !this.passable;
  }
}

export class StaticBody2D extends PhysicsBody2D {}

// Script-driven mover (Godot AnimatableBody2D): transform is set by game logic
// each frame; collides as static / infinite mass, but exposes the per-frame
// contact velocities so the character controller can inherit them.
export class AnimatableBody2D extends StaticBody2D {
  linearVelocity: Vec2 = Vec2.ZERO;
  angularVelocity = 0;
  private prevPosition: Vec2 = Vec2.ZERO;
  private prevRotation = 0;

  // The pose the frame's move started from (`beginMove`, or the landing
  // point of a jump): what the island carries the mover from through its
  // substeps (`TieSolver.driven`).
  get framePosition(): Vec2 {
    return this.prevPosition;
  }
  get frameRotation(): number {
    return this.prevRotation;
  }

  override get isMobile(): boolean {
    return true;
  }

  override get isRotating(): boolean {
    return Math.abs(this.angularVelocity) > 1e-9;
  }

  // Did this frame's move JUMP (see `teleported`)? Cleared by `beginMove`, so it
  // is only ever true for the frame the jump happened on.
  //
  // Public because a jump is a fact about the frame that things outside the body
  // legitimately need: `cli movers` measures how far every mover's surface
  // crosses a frame and a teleport is not that measurement's business, and a
  // reader of the transform delta has no other way to tell a 9 m jump from 9 m
  // of travel.
  jumped = false;

  // Snapshot the transform before the mover script runs this frame.
  beginMove(): void {
    this.prevPosition = this.globalPosition;
    this.prevRotation = this.globalRotation;
    this.jumped = false;
  }

  // Re-snapshot after a JUMP, so this frame's transform delta is not read as
  // motion. A `repeat` route reaching the end of its run puts the body back at
  // the start, and that is a teleport rather than a journey: derived from the
  // delta it would be a contact velocity of tens of metres a second, handed for
  // one frame to whatever is standing on the body and to the character sweep.
  //
  // The frame's contact velocities are then ZERO, which is the honest answer: a
  // body that has vanished from under a rider is carrying it nowhere, and the
  // rider being left behind is what teleporting home MEANS.
  teleported(): void {
    this.prevPosition = this.globalPosition;
    this.prevRotation = this.globalRotation;
    this.jumped = true;
    // ...and the RENDER transform with it, for the same reason one step out:
    // the interpolator draws between the pose captured at the top of the step
    // and the one the step ended at, so a body that went home in no time at all
    // is drawn sliding the whole way there over the one frame it was not
    // travelling - visible in the middle of the level, where it never was.
    this.captureRenderTransform();
  }

  // Derive contact velocities from the per-frame transform delta.
  commitMove(dt: number): void {
    this.linearVelocity = this.globalPosition.sub(this.prevPosition).div(dt);
    this.angularVelocity = wrapAngle(this.globalRotation - this.prevRotation) / dt;
  }

  override velocityAtPoint(worldPoint: Vec2): Vec2 {
    const r = worldPoint.sub(this.globalPosition);
    return this.linearVelocity.add(new Vec2(-r.y, r.x).mul(this.angularVelocity));
  }
}

// Result of CharacterBody2D.moveAndCollide.
export class KinematicCollision2D {
  constructor(
    private normal: Vec2,
    private travel: Vec2,
    private remainder: Vec2,
    private collider: CollisionObject2D,
    private position: Vec2,
  ) {}
  getNormal(): Vec2 {
    return this.normal;
  }
  getTravel(): Vec2 {
    return this.travel;
  }
  getRemainder(): Vec2 {
    return this.remainder;
  }
  getCollider(): CollisionObject2D {
    return this.collider;
  }
  // World-space contact point on the collider (Godot GetPosition).
  getPosition(): Vec2 {
    return this.position;
  }
}

export class CharacterBody2D extends PhysicsBody2D {
  velocity: Vec2 = Vec2.ZERO;
  // Whether moveAndCollide imparts an impulse on RigidBody2D colliders.
  pushesRigidBodies = false;

  get mass(): number {
    return 1;
  }

  override get isMobile(): boolean {
    return true;
  }

  override velocityAtPoint(_worldPoint: Vec2): Vec2 {
    return this.velocity;
  }

  moveAndCollide(motion: Vec2, testOnly = false): KinematicCollision2D | null {
    if (!this.world) return null;
    return this.world.moveAndCollide(this, motion, testOnly);
  }
}

export class RigidBody2D extends PhysicsBody2D {
  linearVelocity: Vec2 = Vec2.ZERO;
  angularVelocity = 0;
  mass = 1;

  // --- sleep ---------------------------------------------------------------
  // A body that has gone nowhere for half a second is asleep: skipped by
  // `World.integrate` (no gravity, no step), by the contact gather as a source,
  // by every depenetration pass, and - through `SceneChain.asleep` - by the
  // chain sweep. It costs the frame nothing until something touches it.
  //
  // The rule is the vine's (see `stepVines`), because it was arrived at the
  // hard way there: NET DISPLACEMENT over a window, never velocity. A body
  // hanging on a chain carries a permanent velocity churn - gravity takes it
  // 2.7 mm down and the chain solve credits it the lift back, every frame for
  // ever - so a speed test never sleeps it, and per-frame movement is a limit
  // cycle about a point it does not leave. `World.settleSleep` runs the window
  // at the end of every frame; the marks below are where it opened.
  //
  // What wakes a body is anything that could move it: a contact from an awake
  // body (`World.resolveDynamicCollisions`), the avatar's chain reaching it
  // (the level keeps every body on the rope's path awake), a chain it hangs
  // from waking (`wakeChains`), a mover it rests on moving
  // (`World.wakeTouching`), a current or water it is in, and any impulse
  // (`applyImpulse`). The velocity it slept with is gone: it was the churn it
  // was put to sleep for not having, and a body woken carrying it would jump.
  asleep = false;
  stillFrames = 0;
  sleepMarkPosition: Vec2 = Vec2.ZERO;
  sleepMarkRotation = 0;

  // Whether the engine's rest rule applies. The avatar, its hook and the
  // cannonball are never scenery, and a vine link sleeps with its vine
  // (`stepVines`) rather than on its own.
  get canSleep(): boolean {
    return this.track === null;
  }

  // Track mounting (`engine/track.ts`, docs/minecarts.md): the body rides an
  // authored curve with one freedom, its arc length, and its pose is written
  // from that. Every solver site that sizes or applies an impulse asks
  // `trackResponse`/`applyTrackImpulse` of a body that has one, and the world
  // folds anything else that moved it back onto the line (`TrackMount.absorb`).
  // A powered cart never rests, so a track body never sleeps. Null for every
  // other body; recorded replays predate the field.
  track: TrackMount | null = null;

  restartRestWindow(): void {
    this.stillFrames = 0;
    this.sleepMarkPosition = this.globalPosition;
    this.sleepMarkRotation = this.globalRotation;
  }

  // Asleep to awake, the window starting again from here. A no-op on a body
  // already awake, which is what lets a chain wake its bodies every frame
  // without holding them awake.
  wake(): void {
    if (!this.asleep) return;
    this.asleep = false;
    this.restartRestWindow();
  }

  // Awake, and not going to sleep for at least another window: for a body
  // something has hold of every frame, like one on the avatar's chain.
  keepAwake(): void {
    this.asleep = false;
    this.held = true;
    this.restartRestWindow();
  }

  // Something has hold of this body THIS frame (the avatar's chain, through
  // `keepAwake`). Read by the chain phase, which leaves a held body's swing
  // alone (see `dampChainBodies`); cleared by `World.settleSleep` at the end
  // of every frame.
  held = false;

  // Knotted into a tied chain (`engine/ties.ts`): integrated by the island
  // solver rather than by `World.integrate`'s gravity loop, its contacts with
  // the scenery solved there, and put to sleep only with the whole island.
  // Set once by `TieSolver.add`; false for every body of every recorded level.
  tied = false;
  // A tied body whose contacts the world's grips still read: the steered ball
  // while its chain is a row of an island (`BallLevel.syncBallRow`). A slat's
  // contacts are its island's alone; the ball's are the island's too, but the
  // steering grip is what rolls it along a slat, and the grips read the
  // impulses the island wrote back. False for every body but the ball.
  gripsWhenTied = false;
  // Whether a free body an island's bodies are pressed against joins that
  // island for the frame (`TieSolver.joinTouching`), as a body of a Box2D
  // island is every dynamic body its contacts reach. False for the ball and
  // its hook, which are bodies of an island only through the ball's own chain
  // row (`BallLevel.syncBallRow`): resting on a slat, the free ball keeps its
  // own integration and its grip.
  joinsIslandOnContact = true;
  // The rest rule held for this body this frame (`World.settleSleep`), and it
  // is tied, so whether it sleeps is the island's decision
  // (`TieSolver.settleSleep`). Cleared there every frame.
  restReady = false;

  sleep(): void {
    this.asleep = true;
    this.linearVelocity = Vec2.ZERO;
    this.angularVelocity = 0;
  }
  // Coulomb friction coefficient (μ) for static contacts: tangential impulses
  // (capped at μ × the frame's normal impulse) couple linear and angular
  // motion so sliding becomes rolling. 0 preserves the historical
  // frictionless-rotation behaviour and MUST stay the default: recorded
  // replays predate this field.
  //
  // Submerged, a body brings less of it, exactly as `surfaceFriction` scales
  // what it OFFERS another body (see the note there). Both halves are needed and
  // they are not the same statement: the friction against a static floor is the
  // moving body's coefficient times the floor's, so scaling only what the water
  // is standing in leaves a ball resting on a dry-authored channel bed gripping
  // it as though the water were not there.
  private authoredContactFriction = 0;

  get contactFriction(): number {
    if (this.submerged <= 0) return this.authoredContactFriction;
    return this.authoredContactFriction * (1 - this.submerged * WATER_TRACTION_LOSS);
  }

  set contactFriction(value: number) {
    this.authoredContactFriction = value;
  }
  // Per-frame velocity damp applied while touching static geometry. The
  // historical 0.98 MUST stay the default (recorded replays); rolling bodies
  // set it lighter and get their resistance from the Coulomb model instead.
  contactDamp = 0.98;
  // Scale on friction impulses that oppose the body's current travel
  // (braking); impulses that push along it (spin driving a roll) always apply
  // in full. 1 = symmetric Coulomb friction, the default. The ball controller
  // fades this with speed while the player aims, so reorienting the spin
  // mid-roll cannot shed momentum but can still drive the ball.
  contactBrakeScale = 1;
  // True while this body is held by an ATTACHED chain (`BallLevel` maintains
  // it). Another ball-controller device: with the chain attached, contact spin
  // traction is left exactly as it always was - the wind-up's climb to its
  // anchor starts on a wall the ball has only just met, funded by its arrival
  // impact, and the chain machinery (winch budget, unwind, the lease) is what
  // polices that regime. The spin-traction ramp in `World.solveTangent` guards
  // the FREE ball, whose wall impact has no chain to answer for it
  // (`session-773f`) - and a ball whose chain is out but DANGLING is that free
  // ball: nothing on the end of it polices anything (`session-251f`).
  constraintTethered = false;
  // When true, the body's rotation is driven externally (the ball & chain
  // avatar's aim steering overwrites angularVelocity every frame), so contact
  // resolution treats it as rotationally locked (infinite rotational inertia):
  // no contact feeds angular velocity — that would be discarded next frame, and
  // the wasted impulse is what let a steered ball slide instead of braking.
  // Default false keeps every other body — and recorded replays — unchanged.
  kinematicRotation = false;
  // A MOTOR on the body's spin, the alternative to `kinematicRotation`: the
  // controller names a target spin and the motor drives toward it with a
  // bounded torque, solved beside the contacts and the rows like any other
  // velocity constraint (`solveSpinMotor`), so whatever resists the turn - a
  // chain's pull on the rim, a floor's friction - is answered by the motor's
  // rating rather than overruled. Box2D's revolute motor, against the world:
  // the accumulated impulse is clamped every step to what the torque, and
  // while driving the power, allow (`beginSpinMotorStep`).
  spinMotorActive = false;
  // rad/s the motor drives toward.
  spinMotorTarget = 0;
  // N·m: the most the motor can apply, at any speed.
  spinMotorMaxTorque = 0;
  // W: the most the motor can deliver while driving the spin the way it
  // turns, so its torque falls as `power / |spin|` past its base speed.
  // Braking is bounded by the torque alone.
  spinMotorPower = 0;
  // The torque the motor applied over its last step (N·m), which warm
  // starts the next step at that step's own length: carried from frame to
  // frame and between the world's step and the island's substeps alike.
  spinMotorTorque = 0;
  // The motor's accumulated impulse this step and its bounds (N·m·s).
  spinMotorImpulse = 0;
  spinMotorLow = 0;
  spinMotorHigh = 0;
  // The angular impulse the motor applied over the whole frame (N·m·s), for
  // the energy monitor and the digest: a motor that pushed is the player's
  // input, as a written spin was.
  spinMotorFrameImpulse = 0;
  // ...and the work it did over the frame (J), each step's impulse times the
  // spin it left.
  spinMotorFrameWork = 0;
  // A RATCHET on the motor, +1/-1 for the direction it lets the body turn and
  // 0 for none: the pawl a winch has, so a load can never drive the drum the
  // other way, however far it outweighs the motor's torque - the motor's
  // rating says how hard and how fast the drum winds, and nothing pays it
  // back out (`solveSpinMotor`). A one-sided constraint like a contact: its
  // impulse only ever holds, and lets go the moment the motor pulls forward.
  //
  // The pawl holds the spin against the WORLD, the only frame a free ball has:
  // a winch's pawl holds its drum against the winch, and a pawl held against
  // anything else is a motor of its own. Held against the swing of the chain
  // leaving the ball instead - so a ball the swing outpaces could not unwrap -
  // it turned the stalled ball to keep up with the swing at whatever torque
  // that took, unrated and unpaid: `session-224f`'s second swing gained
  // 1777 J of the motor's 1384 (held against the world: 1200 of 1205). A chain
  // swinging round a ball that cannot keep up does unwrap; that is the
  // motor's rating at work.
  spinMotorRatchet = 0;
  // The pawl's accumulated impulse this step (N·m·s, in the ratchet's
  // direction, never negative).
  spinRatchetImpulse = 0;
  // The pawl's BACKLASH, radians: how far the drum may turn back before a
  // tooth catches it, as a real ratchet's tooth pitch lets it. The pawl holds
  // the angle of its tooth, not a zero spin: one that refused every backward
  // velocity kept each forward wobble of a stalled drum and took away each
  // backward one, so a ball wound tight against a slab ratcheted its chain's
  // tension from the motor's 3 kN to 7.3 kN with the drum standing still
  // (`wound-tight`). Behind the pitch the wobble is free, and the tooth
  // follows the drum forward one pitch behind it (`beginSpinMotorStep`). The
  // pitch is the winch's (`BallPlayer.PAWL_PITCH`), as turn at the spool.
  spinRatchetBacklash = 0;
  // The angle the tooth holds, and the direction it was set for.
  spinRatchetTooth = 0;
  spinRatchetSide = 0;
  // The backward spin the gap to the tooth allows this step, rad/s.
  spinRatchetGive = 0;
  // How much of a kinematic spin's traction the contact solve may fund this
  // frame, 0..1. A steered ball's spin is written before the frame knows
  // whether the chain will refuse it, and the contact solve sells the whole
  // ask as roll before the unwind hands the refused part back
  // (`session-315f`'s ice, `roll-unfunded`'s rule: a rotation the chain
  // refuses may not have funded traction). The driver sets this to the share
  // of last frame's ask that STAYED wound, so a wound-tight ball asks on and
  // gets no drive for it; 1 for every body that is not steered, which keeps
  // every recorded replay bit-identical (the cone is multiplied by exactly 1).
  spinDriveShare = 1;
  // When true, World.integrate advances the body's position by a swept motion
  // against static geometry (earliest time of impact across every circle shape
  // the body carries) instead of the discrete `pos += v*dt` step, so the body
  // can never cross a static surface within a step however fast it moves. The
  // ball and its hook set it: both are small, fast circles, and a discrete step
  // let the hook cross into a compound floor and travel along the seam between
  // two of its convex pieces, where every per-piece answer - contacts,
  // depenetration - points at the seam rather than out of the body
  // (session-1085f). Default false: loose debris is neither small nor fast
  // enough to tunnel, and recorded replays predate this field.
  continuous = false;
  // Static-friction (stiction) coefficient μ_s. A nearly-stationary body on a
  // slope whose along-surface gravity is within μ_s × the normal force is
  // pinned (tangential velocity and spin zeroed) instead of rolling/creeping
  // off — it breaks loose only past the breakaway angle atan(μ_s). This is a
  // deliberately non-physical grip (a real point-contact ball rolls down any
  // slope). 0 disables it and MUST stay the default: recorded replays predate
  // this field. Scaled by submersion as the kinetic coefficient above is.
  private authoredStaticFriction = 0;

  get staticFriction(): number {
    if (this.submerged <= 0) return this.authoredStaticFriction;
    return this.authoredStaticFriction * (1 - this.submerged * WATER_TRACTION_LOSS);
  }

  set staticFriction(value: number) {
    this.authoredStaticFriction = value;
  }
  // The anchor held while static friction has the body gripped: its
  // along-surface position is pinned here so gravity cannot ratchet it downhill
  // one integration step at a time. Null when not gripped; cleared the first
  // frame the body has no sticking contact (so it never snaps back after
  // leaving the ground).
  //
  // Stored in the SURFACE's frame (`stickBody`) rather than in the world's,
  // because the surface may be another rigid body and then the anchor is a
  // material point of it - the pin holds the two bodies together along their
  // shared face, which is a statement about them and not about the world. For a
  // static surface the frame never moves and the two are the same thing.
  stickBody: PhysicsBody2D | null = null;
  stickAnchor: Vec2 | null = null;
  // Consecutive frames the body has had no gripping contact. The anchor is only
  // dropped once this passes `STICK_RELEASE_FRAMES`: a single frame's flicker of
  // the grip is not the body leaving the surface, and dropping the anchor on one
  // re-seeds it wherever the body has drifted to, which ratchets.
  ungrippedFrames = 0;
  // The gripped contact point in the BODY's own frame. `stickAnchor` records
  // where that material point was when the grip took hold; this is what finds it
  // again after the body has turned. Anchoring the raw manifold point instead
  // does not work: it is a geometric point that slides along the contacting face
  // as the body settles, so it drifts even when nothing is sliding.
  stickLocal: Vec2 = Vec2.ZERO;
  // What the steered grip's position pin moved this body by ALONG the surface
  // this frame (`World.applySteeringGrip`), as a world displacement, and zero on
  // any frame it did not run.
  //
  // A VECTOR rather than a distance, because the size of this is not what says
  // anything is wrong with it - a ball rolling fast has the pin making up a real
  // centimetre-scale mismatch every frame, which is the mechanism working. What
  // says it is wrong is the DIRECTION reversing frame on frame: work done and
  // immediately undone, which is a buzz and never a correction (see
  // `GripPinMonitor`).
  //
  // Diagnostic only - written by the grip, read by `GripPinMonitor` and by
  // nothing else, so it cannot reach the sim. It exists because the quantity is
  // unmeasurable anywhere else: the pin is a teleport, so it leaves no trace in
  // any velocity, and by the end of the frame the chain phase and the
  // depenetration sweep have moved the body again for reasons of their own.
  gripPinCorrection: Vec2 = Vec2.ZERO;
  // The along-surface roll the steered grip wrote LAST frame, relative to the
  // surface (`World.applySteeringGrip`), plus whatever the chain phase then
  // credited the ball along the surface (`carryStickAnchor`): the velocity the
  // integrator actually spends, and so the displacement it applied.
  //
  // The anchor advances by this rather than by the roll the grip is writing now,
  // and the difference is a whole frame of phase. The grip writes a velocity at
  // the END of a frame and the integrator spends it at the top of the NEXT one,
  // so on the frame the pin runs, the step the ball has just taken was paid for
  // by the previous frame's roll; advancing the anchor by this frame's is
  // comparing a position against a displacement that has not happened yet, and
  // the pin then teleports the body by the whole difference.
  //
  // Invisible while the roll is steady, because then the two are the same
  // number. The steered ball's roll is never steady - the aim writes it every
  // frame - so it is the ripple of whatever the player is doing with the aim,
  // resolved into position: `ball-roll-wall` stirs a 45 degree step every two
  // frames, the spin rippled 25.7 / 21.4 rad/s under it, and the pin moved the
  // ball -9.0 / +8.1 mm a frame for the length of the run.
  gripRollTan: Vec2 = Vec2.ZERO;
  // The surface normal the grip took hold along, or null when not gripped. It is
  // what splits the depenetration sweep's correction into the part the anchor
  // must follow (out of the surface) and the part it must not (along it, which
  // is the drift the pin exists to cancel).
  stickNormal: Vec2 | null = null;

  // Take hold at `worldPoint` on `surface`, storing the anchor in that surface's
  // frame. Every writer goes through this rather than assigning `stickAnchor`
  // directly, so an anchor can never be left naming one body while holding
  // another's coordinates.
  setStickAnchor(surface: PhysicsBody2D, worldPoint: Vec2): void {
    this.stickBody = surface;
    this.stickAnchor = worldPoint
      .sub(surface.globalPosition)
      .rotated(-surface.globalRotation);
  }

  // Where the anchor is now, in world space - which for a rigid surface is
  // wherever that surface has carried it since.
  stickAnchorWorld(): Vec2 | null {
    if (this.stickAnchor === null || this.stickBody === null) return null;
    return this.stickBody.globalPosition.add(
      this.stickAnchor.rotated(this.stickBody.globalRotation),
    );
  }

  releaseStick(): void {
    this.stickAnchor = null;
    this.stickBody = null;
    this.stickNormal = null;
  }

  // Where `worldPoint` is in the gripped surface's frame - the coordinates
  // `stickAnchor` itself is held in - or null when nothing is gripped.
  stickLocalOf(worldPoint: Vec2): Vec2 | null {
    if (this.stickBody === null) return null;
    return worldPoint.sub(this.stickBody.globalPosition).rotated(-this.stickBody.globalRotation);
  }

  // The chain phase moved this body by `displacement` IN THE SURFACE'S FRAME
  // and changed its velocity relative to the surface by `velocity` after the
  // grip ran, and the steered grip is to take both as its own: the anchor rides
  // along with the whole of the displacement, and the roll the integrator is
  // about to spend (`gripRollTan`) gains the along-surface part of the
  // velocity, so next frame's pin measures gravity's creep against where the
  // chain left the ball and how fast, and nothing else.
  //
  // Relative to the surface, because the chain phase moves the surface too
  // when the surface is a body on the chain's path - a hung platform the ball
  // is riding (`session-599f`) - and the anchor, held in that body's frame, is
  // already carried by that; counting the ball's world displacement on top
  // would leave the anchor behind by exactly the platform's own share.
  //
  // The whole displacement, where the depenetration sweep carries its normal
  // part alone (`World.depenetrate`): the sweep's tangential leftovers are a
  // creep the pin exists to cancel, and the chain's haul is the ball's own
  // winding paid for. The two pins disagreed about that for a long time - the
  // anchor walked off by the roll, the solve hauled the ball back by the roll
  // and the winding, the pin teleported it out to the anchor again - and a ball
  // wound against a taut chain to a static hovered off the floor on the sum of
  // their normal parts and dropped 2 cm every 12 to 33 frames
  // (`session-367f`; `grip-anchor-behind` is the detector). The winding wins:
  // a grounded ball winding chain onto itself climbs toward its anchor at rim
  // speed, slipping on the floor, and the pin lets it.
  //
  // A zero is skipped outright rather than added, so the frame the chain phase
  // leaves a gripped ball exactly where it found it is bit-identical to one
  // that never ran this.
  carryStickAnchor(displacement: Vec2, velocity: Vec2): void {
    if (this.stickAnchor === null || this.stickBody === null) return;
    if (displacement.x !== 0 || displacement.y !== 0) {
      this.stickAnchor = this.stickAnchor.add(displacement);
    }
    if (velocity.x !== 0 || velocity.y !== 0) {
      const n = this.stickNormal;
      this.gripRollTan = this.gripRollTan.add(
        n === null ? velocity : velocity.sub(n.mul(velocity.dot(n))),
      );
    }
  }

  override get isMobile(): boolean {
    return true;
  }

  override get isRotating(): boolean {
    return Math.abs(this.angularVelocity) > 1e-9;
  }

  override velocityAtPoint(worldPoint: Vec2): Vec2 {
    const r = worldPoint.sub(this.globalPosition);
    return this.linearVelocity.add(new Vec2(-r.y, r.x).mul(this.angularVelocity));
  }
  // Moment of inertia about the centre of mass.
  inertia = 1;
  gravityScale = 1;
  // Pivot mounting: the body is bolted to the world through a frictionless
  // bearing at its origin (the centre of mass), so it cannot translate but is
  // free to spin - a windmill fin, a paddle wheel. Translation is removed at
  // the source rather than fought: `inverseMass` reads 0, so every impulse
  // path (contacts, the rope, an explosion) moves it nothing, and
  // `World.integrate` skips gravity and zeroes `linearVelocity` so an area
  // current cannot creep it off its axle. Torque is untouched - spinning the
  // body IS the mechanic - and the origin being the centre of mass is what
  // makes gravity torque-free about the bearing, so an unbalanced fin still
  // hangs where it was authored. Default false keeps every other body - and
  // recorded replays - unchanged.
  pivot = false;
  // A `passable` body the STATIC scenery still stops: a moving root (a sprung
  // root, a bending root's segment, docs/roots.md) is hook-only to the ball,
  // the chain and every rigid body, and yet does not swing into the rock wall
  // it grows out of. The world's contact gather and depenetration keep a
  // passable body's pairs with solid statics when this is set, and only those
  // - the pair `VineLink`'s doc describes for a non-solid body. The static it
  // is built overlapping (the rock its base is buried in) is a collision
  // exception, so it is not shoved out of the rock it is rooted in
  // (`stopRootsAtStatics`, level/buildBodies.ts). Default false: every other
  // passable body, and every recorded replay of one, is untouched.
  hitsStatics = false;
  // Where the centre of mass sits relative to the bearing, in the body's own
  // frame. ZERO for a plain pivot body, whose origin IS the centre of mass
  // (above). An authored pivot POINT (`LevelBodyData.pivotX`) re-origins the
  // body onto the bearing instead - the origin is the hinge, the inertia
  // carries the parallel-axis term - and this vector is what gravity's torque
  // about the bearing is measured by in `World.integrate`. With the origin at
  // the hinge every existing impulse path is exact for a hinged body with no
  // code of its own: `inverseMass` 0 holds the axle, and every lever arm the
  // engine measures from `globalPosition` is measured from the hinge.
  pivotComOffset = Vec2.ZERO;
  // Torsion return spring on a pivot body (`LevelBodyData.pivotFreq`): a
  // damped angular oscillator about the rest angle the body was built at, so a
  // branch bends away under a load - a hanging player, a thrown crate - and
  // returns to its authored angle when the load leaves. The acceleration form
  // (`alpha = -w²·Δθ - 2ζw·ω`, applied in `World.integrate`) makes the free
  // oscillation mass-independent, exactly as the linear spring's is. The angle
  // is deliberately NOT wrapped: a body wound a full turn unwinds a full turn,
  // which is what a torsion spring does. Null for a free-spinning pivot and
  // for every other body; recorded replays predate the field.
  pivotSpring: { restAngle: number; omega: number; zeta: number } | null = null;
  // The Δw the integrate step's own restoring dynamics - the torsion spring
  // and an off-centre bearing's gravity torque - applied to this pivot THIS
  // frame (rad/s, signed; zero for a plain centre-of-mass pivot). Written by
  // `World.integrate`, read by `Rope.boundRotationCredit`: the solve's
  // rotation-credit top-up must never refund velocity the body's own
  // dynamics just removed, or a hanging load position-marches the branch at
  // a constant rate with the spring's bite handed back every frame
  // (session-333f).
  pivotFrameAccelDw = 0;
  // Spring mounting: the body is held at its authored position by a two-axis
  // spring-damper rather than bolted to it (see `LevelBodyData.springFreqX`).
  // It sags under its own weight, sags further under a load - a hanging
  // player, a resting rock, rope tension - and springs back with a visible
  // overshoot when the load leaves: a plant whose leaf the player grabs, the
  // spring standing in for the stem bending.
  //
  // `anchor` is the body's built position (its centre of mass), `omegaX` /
  // `omegaY` are the per-axis angular frequencies in rad/s (0 = that axis
  // rigidly pinned to the anchor) and `zeta` is the shared damping ratio.
  // The force is applied in `World.integrate` alongside gravity, so every
  // impulse path in the engine loads it with no plumbing of its own.
  //
  // Where `pivot` removes ROTATION from a rigid body's freedom, `spring`
  // removes rotation instead: a leaf on a stem translates on its spring, it
  // does not spin. The two are therefore mutually exclusive - together they
  // would describe a body that cannot move at all - and `buildBodies` refuses
  // the combination. Null for every ordinary body; recorded replays predate
  // the field.
  spring: { anchor: Vec2; omegaX: number; omegaY: number; zeta: number } | null = null;

  // A pivot's own angular acceleration about its bearing, rad/s²: an
  // off-centre bearing's gravity torque (`r × F`, `r` the world offset from
  // the hinge to the centre of mass) and the torsion spring, summed into one
  // so the damping reads the step's INCOMING angular velocity. Read mid-step
  // it damps gravity's increment as though it were motion, which shifts the
  // settled angle off the closed form by a measurable 10%. Both terms are
  // guarded, so a plain centre-of-mass pivot gets literally nothing. Stepped
  // by `World.integrate`, or by the island while a unit holds the body.
  pivotAcceleration(gravity: Vec2): number {
    const off = this.pivotComOffset;
    let alpha = 0;
    if (off.x !== 0 || off.y !== 0) {
      const r = off.rotated(this.globalRotation);
      alpha += (r.cross(gravity.mul(this.gravityScale)) * this.mass) / this.inertia;
    }
    if (this.pivotSpring) {
      const s = this.pivotSpring;
      alpha +=
        -s.omega * s.omega * (this.globalRotation - s.restAngle) -
        2 * s.zeta * s.omega * this.angularVelocity;
    }
    return alpha;
  }

  // A spring body's restoring acceleration (see `spring`): a damped harmonic
  // oscillator per axis about the anchor,
  //
  //   a = -w^2 * offset - 2*zeta*w * velocity
  //
  // written per axis so each has its own frequency and each damping term uses
  // its own axis's w. Mass does not appear: the stiffness is `k = m*w^2` by
  // construction, so the free oscillation and the SELF-WEIGHT droop `g/w^2`
  // are the same whatever the body is made of, while an external load `F`
  // still adds `F/(m*w^2)` - a heavy stiff plant barely notices the player and
  // a light whippy one plunges, which is the authorable half.
  //
  // Semi-implicit Euler is stable here for `w*dt < 2`, i.e. under ~19 Hz at
  // the fixed 1/60 step; authored frequencies are clamped to 8 Hz well inside
  // that.
  springAcceleration(): Vec2 {
    const s = this.spring;
    if (!s) return Vec2.ZERO;
    const d = this.globalPosition.sub(s.anchor);
    const v = this.linearVelocity;
    return new Vec2(
      -s.omegaX * s.omegaX * d.x - 2 * s.zeta * s.omegaX * v.x,
      -s.omegaY * s.omegaY * d.y - 2 * s.zeta * s.omegaY * v.y,
    );
  }

  // A locked spring axis (frequency 0) is pinned to the anchor rather than
  // sprung to it: the useful degenerate case is a leaf that only bobs
  // vertically. Snapped after a position step and idempotent, so nothing the
  // frame did - a contact, a current, the rope - can walk it off.
  pinSpringAxes(): void {
    const s = this.spring;
    if (!s) return;
    if (s.omegaX === 0) {
      this.globalPosition = new Vec2(s.anchor.x, this.globalPosition.y);
      this.linearVelocity = new Vec2(0, this.linearVelocity.y);
    }
    if (s.omegaY === 0) {
      this.globalPosition = new Vec2(this.globalPosition.x, s.anchor.y);
      this.linearVelocity = new Vec2(this.linearVelocity.x, 0);
    }
  }

  get inverseMass(): number {
    if (this.pivot) return 0;
    return this.mass > 0 ? 1 / this.mass : 0;
  }
  get inverseInertia(): number {
    // A spring body's rotation is locked at the source, exactly as a pivot's
    // translation is: every impulse path - contacts, the rope's torque arm, an
    // explosion - writes angular velocity through this getter, so 0 here is one
    // statement covering all of them. NOT modelled as `inertia = Infinity`:
    // `mechanicalEnergy` computes 0.5·inertia·w² and Infinity·0 is NaN. Nor as
    // `kinematicRotation`, which means "rotation is externally driven this
    // frame" and belongs to the ball controller.
    if (this.spring) return 0;
    return this.inertia > 0 ? 1 / this.inertia : 0;
  }

  // Godot ApplyImpulse(impulse, position=offset from centre of mass).
  applyImpulse(impulse: Vec2, position: Vec2 = Vec2.ZERO): void {
    this.wake();
    if (this.track !== null) {
      // Along the line only (see `track`).
      const along = this.track.along(impulse, position);
      this.track.push(this, along);
      return;
    }
    this.linearVelocity = this.linearVelocity.add(impulse.mul(this.inverseMass));
    this.angularVelocity += this.inverseInertia * position.cross(impulse);
  }

  // Reconcile the body with its own shape, after the frame's rotation step and
  // before any contact is gathered against it. A no-op for everything but the
  // ball, whose mounting loop makes its silhouette turn with it
  // (`BallPlayer.applyLoopRide`).
  //
  // The window is the whole point and is not interchangeable with running before
  // `integrate` or after the solve. Before, the rotation this answers has not
  // happened yet; after, the gather has already decided the frame's contacts
  // against a pose the body was not going to keep - which for the ball is the
  // difference between rolling and hopping. Position only, so the body is paid
  // nothing for it and the solve still sizes its normal impulse (and so its
  // Coulomb cone) from gravity's own step, exactly as for a resting body.
  preContactStep(_dt: number): void {}
}

// One link of a hanging vine (see `level/vines.ts`). A real dynamic body - it
// falls, it is held by the chain constraints between it and its neighbours, and
// the hook's ray hits it, which is the whole reason it is a body rather than a
// drawn curve: a wrap-point rope is a constraint and nothing can be grabbed
// halfway along one.
//
// It is a `RigidBody2D` because it needs gravity integration and mass, and
// because the entire chain phase (`snapshotChainBodies`, `settleChainBodies`,
// `creditScale`) is written against `instanceof RigidBody2D`.
//
// It is `passable`: blocked by nothing at all, statics included, exactly as a
// hook-only leaf is - the hook is the one thing in the sim that finds it. A
// vine used to be the weaker statement ("a non-solid body blocks nothing, and
// is blocked only by statics"), which is how one draped over a ledge and
// pooled on a floor; vines ignore the scenery outright now (see
// `level/vines.ts`), which takes the links out of the contact gather, the
// depenetration sweep and `settleChainBodies`' static push-out - most of what
// an awake vine cost.
//
// So the player walks and swings straight through a vine, a vine never pushes
// the ball or is pushed by it, never stacks on another vine and never fights
// its own pair constraints through the contact solver - the
// stacking-and-contact problem `docs/game-design.md` cites against
// body-per-link chains, removed by construction rather than solved.
//
// `LAYER_ANCHOR` (set by `passable`) is what the hook sees and what every
// mask-1 query (the player's raycasts, ledge detection) therefore misses.
export class VineLink extends RigidBody2D {
  // A settled vine costs nothing.
  //
  // This is the "no sleeping" simplification `docs/game-design.md` lists, taken
  // for the one body kind that finally needed it. A vine is `length / spacing`
  // bodies and that many constraints, all swept every frame whether or not
  // anything is happening to them: two 3 m vines in the ball arena are 40 links
  // and 3.9 ms a physics frame, against 0.15 ms for the same arena with none.
  // Nearly all of that is spent on vines hanging perfectly still.
  //
  // Asleep, a link is skipped by `World.integrate` (no gravity, no contacts, no
  // depenetration) and its vine is left out of the chain sweep entirely, which
  // is where the cost is. What it is NOT skipped by is the hook's raycast: a
  // sleeping vine is still a thing you can catch, and waking it is what being
  // caught means (see `stepVines`).
  //
  // It is a flag on the body rather than a general engine feature because the
  // engine has no sleeping and this is not the change that should introduce one:
  // every other body here is either scenery that never moves or an avatar that
  // always does. Default false, and nothing but a vine ever sets it, so no other
  // body and no recorded replay can see it.
  constructor() {
    super();
    this.name = "VineLink";
    this.passable = true;
  }

  // A link sleeps and wakes with its vine (`stepVines` / `wakeVine`), which is
  // the only thing that knows the whole vine has settled; the engine's own
  // rest rule and its wake paths leave the flag to the vine.
  override get canSleep(): boolean {
    return false;
  }

  override wake(): void {}

  // A link does not spin. Every constraint on one acts at its centre, so its
  // rotation means nothing to the vine (`level/vines.ts`), and the rope solve
  // already moves one by translation alone (`Rope.getDynamicBodyState`); this
  // is the same statement made where every other impulse path reads it - the
  // contact solve, the ball's pair separation and its surface refusal, a
  // chain's settle - as a spring body's rotation is locked.
  //
  // The body it matters for is a BERRY, the one link anything touches: it is
  // round, but the chain's cuff is bolted to its rim and the ball rolls on it,
  // and a berry spun by those (the ball's pair separation handed one
  // -10.5 rad/s over two frames) carried the chain's anchor round with it at
  // 2 m/s, winding coil onto a ball whose aim had stalled - 10 cm of fresh
  // path a frame that no translation could take out, leased out as a block
  // until a 30 cm chain was flying a 2.7 m path (plans/berry-whip.md). A
  // fruit on a stalk is held against turning by the stalk, so the lock is the
  // physical statement as well as the solver's.
  override get inverseInertia(): number {
    return 0;
  }

  // The one vine body that is in the way of anything: a berry vine's BERRY
  // (`growBerries` in `level/vines.ts`), which the ball rolls against and the
  // chain wraps, while the cord and the stalk it hangs from stay pass-through.
  // Its mask says WHAT it is in the way of - the ball, the hook and the chain,
  // never the scenery or another berry - and the vine, not the engine, wakes
  // it when one of them touches it (`stepVines`). False on every other link.
  solid = false;


  override get isSolid(): boolean {
    return this.solid;
  }
}

export class Area2D extends CollisionObject2D {
  private bodyEnteredCbs: Array<(body: CollisionObject2D) => void> = [];
  private inside = new Set<number>();

  onBodyEntered(cb: (body: CollisionObject2D) => void): void {
    this.bodyEnteredCbs.push(cb);
  }

  // Called by the world each step with the bodies currently overlapping.
  notifyOverlaps(current: CollisionObject2D[]): void {
    const currentIds = new Set(current.map((b) => b.id));
    for (const b of current) {
      if (!this.inside.has(b.id)) {
        for (const cb of this.bodyEnteredCbs) cb(b);
      }
    }
    this.inside = currentIds;
  }
}

// A region that accelerates every body inside it — a river current, wind, an
// updraft (Godot's Area2D gravity override, which this mirrors). The direction
// is the area's own rotation, so the same rotate handle that aims a rect aims
// the flow; `magnitude` is signed, and negative reverses it.
//
// Deliberately an acceleration rather than a true force: the current carries
// light and heavy bodies alike, so a level author tunes one number and gets the
// same drift for the avatar, a pebble and a boulder.
export class ForceArea extends Area2D {
  // Acceleration along the area's local +X, in m/s².
  magnitude = 0;

  constructor() {
    super();
    this.name = "ForceArea";
  }

  get acceleration(): Vec2 {
    return Vec2.RIGHT.rotated(this.globalRotation).mul(this.magnitude);
  }
}

// How much grip a body loses when it is fully submerged. A sewer channel is a
// slimed floor under moving water, and a body resting on one keeps a fifth of
// the traction it has in the dry.
//
// It exists because a current cannot otherwise be felt by anything standing on
// the bottom. The steered ball GRIPS what it rolls on (`applySteeringGrip`
// writes its whole tangential velocity from the roll), and a flat floor passes
// the grip's budget test at any friction at all - so without this a ball sitting
// in a river is a ball the river does not touch, and the one place the player
// meets the water is the one place it does nothing.
export const WATER_TRACTION_LOSS = 0.8;

// Past this much of a body being under, the steered ball's grip is released
// outright and what is left holding it is the solver's (now much smaller)
// Coulomb friction. Traction scaling alone is not enough for the grip, which is
// a position pin rather than a force: on level ground its budget test compares
// gravity's tangential component (zero) against the cone (anything positive), so
// it holds however slippery the floor is.
export const WATER_GRIP_RELEASE = 0.25;

// A body of water: a region that drags whatever is inside it toward a current
// rather than pushing it along one.
//
// The difference from `ForceArea` is the whole reason this is its own kind. A
// force is an acceleration and has no terminal speed, so a body left in one is
// flung; water has a speed it carries things AT, and reaching that speed is the
// same act as being slowed to it. One relative-velocity drag says both:
//
//     v ← v + (flow − v) · (1 − 1/(1 + drag·dt))
//
// which is the implicit form of `dv/dt = drag · (flow − v)`, so it is stable at
// any `drag` and any step and cannot overshoot the current the way the explicit
// form does past `drag·dt = 2`. Being an acceleration law it is also
// MASS-INDEPENDENT: the 52 kg ball and the 70 kg avatar drift downstream at the
// same speed, which is what makes "pushed back at a constant speed" a property
// of the water rather than of what fell in it.
//
// Its direction is the area's own rotation, as a force area's is, so the same
// rotate handle that aims one aims the other; `flow` is signed and negative
// reverses it.
export class WaterArea extends Area2D {
  // Current speed along the area's local +X, in m/s. This is the speed a body
  // left in the water ends up travelling at, not a force.
  flow = 0;
  // How hard the water couples a body to that current, in 1/s: the reciprocal is
  // the time constant of the approach, so 5 has a body at two thirds of the
  // current in a fifth of a second. It also sets how much the water resists
  // motion ACROSS the flow, which is what makes a body dropped in it sink
  // slowly rather than fall.
  drag = 0;

  constructor() {
    super();
    this.name = "WaterArea";
  }

  get flowVelocity(): Vec2 {
    return Vec2.RIGHT.rotated(this.globalRotation).mul(this.flow);
  }
}

// --- the spin motor ----------------------------------------------------------
//
// `RigidBody2D.spinMotorActive`, solved as Box2D solves a revolute joint's
// motor against the ground: `Cdot = w - target`, an impulse `-Cdot·I` per
// iteration, and the accumulated impulse clamped to the step's bounds. Shared
// by the world's velocity iterations (`World.solveContacts`) and the island's
// substeps (`TieSolver.solveIsland`), which is every place the body's spin is
// solved.

// Open a step of length `h`: the bounds from the spin as the step finds it
// (read once, so the power bound does not chase its own answer), and last
// step's torque applied as the warm start.
// The motor curve: full torque at rest and up to the base speed
// `power / maxTorque`, the power over the speed above it, in the direction the
// body is turning; against that direction - braking - the torque alone.
export function beginSpinMotorStep(body: RigidBody2D, h: number): void {
  const invI = body.inverseInertia;
  body.spinRatchetImpulse = 0;
  if (!body.spinMotorActive || invI <= 0 || h <= 0) {
    body.spinMotorImpulse = body.spinMotorLow = body.spinMotorHigh = 0;
    body.spinMotorTorque = 0;
    body.spinRatchetSide = 0;
    body.spinRatchetGive = 0;
    return;
  }
  // The tooth: set a pitch behind the drum when the pawl engages, and carried
  // forward with the drum, a pitch behind it, as the drum winds on.
  const r = body.spinMotorRatchet;
  const angle = body.globalRotation;
  const tooth = angle - r * body.spinRatchetBacklash;
  if (r !== body.spinRatchetSide || r * (tooth - body.spinRatchetTooth) > 0) body.spinRatchetTooth = tooth;
  body.spinRatchetSide = r;
  body.spinRatchetGive = r === 0 ? 0 : Math.max(0, r * (angle - body.spinRatchetTooth)) / h;
  const w = body.angularVelocity;
  const torque = body.spinMotorMaxTorque;
  const drive = w === 0 ? torque : Math.min(torque, body.spinMotorPower / Math.abs(w));
  body.spinMotorHigh = (w > 0 ? drive : torque) * h;
  body.spinMotorLow = -(w < 0 ? drive : torque) * h;
  const warm = Math.min(body.spinMotorHigh, Math.max(body.spinMotorLow, body.spinMotorTorque * h));
  body.spinMotorImpulse = warm;
  body.angularVelocity += invI * warm;
}

// One iteration: drive the spin toward the target within the step's bounds,
// then the pawl: no spin against the ratchet's direction, by whatever impulse
// that takes (`RigidBody2D.spinMotorRatchet`).
export function solveSpinMotor(body: RigidBody2D): void {
  if (!body.spinMotorActive) return;
  const invI = body.inverseInertia;
  if (invI <= 0) return;
  const old = body.spinMotorImpulse;
  const next = Math.min(
    body.spinMotorHigh,
    Math.max(body.spinMotorLow, old - (body.angularVelocity - body.spinMotorTarget) / invI),
  );
  body.spinMotorImpulse = next;
  body.angularVelocity += invI * (next - old);
  const r = body.spinMotorRatchet;
  if (r === 0) return;
  const held = body.spinRatchetImpulse;
  const pawl = Math.max(0, held - (body.angularVelocity * r + body.spinRatchetGive) / invI);
  body.spinRatchetImpulse = pawl;
  body.angularVelocity += invI * r * (pawl - held);
}

// Close a step of length `h`: its torque warm starts the next, and its impulse
// joins the frame's.
export function endSpinMotorStep(body: RigidBody2D, h: number): void {
  if (!body.spinMotorActive || h <= 0) return;
  body.spinMotorTorque = body.spinMotorImpulse / h;
  body.spinMotorFrameImpulse += body.spinMotorImpulse + body.spinMotorRatchet * body.spinRatchetImpulse;
  // The pawl holds the spin at zero and does no work, so only the motor's.
  body.spinMotorFrameWork += body.spinMotorImpulse * body.angularVelocity;
}
