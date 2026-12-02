"""The level's SUN in its light bake (docs/lighting-and-surfaces.md, "The baked
sun"): the daylight that reaches a sheltered cave through the openings in
its rock, dimmed by the cave's air on the way down.

A level's sun is drawn live everywhere but behind a shelter. A shelter
(`ShelterData`, render3d/shelterCover.ts) is the front wall of an enclosed
cave, put back for the sun; behind its outline the game turns the live sun
off (render3d/shelterSun.ts) and the bake lights instead, so what is there
takes the sun through the real rock (Cycles: the shadow, the bounce) and
through the air (here: the fog the sun crosses takes its share, and the air
it lights lights the rock in turn, `AirLight`). Out from behind the outline
the live sun is unchanged and the bake adds none of it.

THE AIR IS NOT CYCLES'. A Cycles bake ray starts on the surface it bakes,
and Cycles never knows that surface stands inside a volume: a rock in a fog
box took the sun through 4 m of it undimmed and none of the light the fog
scattered (2026-12-02; docs/lighting-and-surfaces.md "The air is not Cycles'"). So the air is
marched here, on the law the game's fog and shafts use, and laid over what
Cycles baked.

Both read one mask, the share of the sun that is baked at a point
(`shelter_mask`, the shader's `shelterSunBaked`): 1 behind a shelter's
outline, 0 outside it, eased across SHELTER_EDGE metres either side of the
outline and the wall's front face, so the live and the baked sun hand over
where they agree.

Everything here is in three's world (x right, y up, z toward the camera),
metres, as the manifest hands it over (src/formation/lightBake.ts
`LightBakeSun`, `LightBakeShelter`, `LightBakeFog`), but for the Blender
objects, which are built in Blender's (`to_blender`).
"""

import math

import numpy as np

# Metres either side of a shelter's outline and front over which the baked
# share of the sun eases from 0 to 1. render3d/shelterSun.ts SHELTER_EDGE.
SHELTER_EDGE = 0.25
# The wall a shelter stands for is this thick (levelFormat.ts
# SHELTER_THICKNESS); the bake builds it as the game does.
SHELTER_THICKNESS = 1.0
# The sun's angular diameter, degrees: the real sun's, so a shaft through a
# hole is as sharp as daylight through one.
SUN_ANGLE = 0.53
# Metres a fog-transmittance march steps, and the furthest it looks toward
# the sun. Past every region's edge the air has none to take.
FOG_STEP = 0.2
FOG_REACH = 80.0


def to_blender(p):
    """Three's (x, y, z) as Blender's (x, -z, y)."""
    p = np.asarray(p, float)
    return np.stack((p[..., 0], -p[..., 2], p[..., 1]), axis=-1)


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


# ---------------------------------------------------------------- the mask

def polygon_inside_distance(points_xy, outline):
    """Signed distance from each point to the closed `outline` (n x 2):
    positive inside, negative outside (even-odd). The shader's
    `shelterInside` is the same, edge for edge."""
    p = np.asarray(points_xy, float)
    v = np.asarray(outline, float)
    a = v
    b = np.roll(v, -1, axis=0)
    d2 = np.full(len(p), np.inf)
    inside = np.zeros(len(p), bool)
    for (ax, ay), (bx, by) in zip(a, b):
        ex, ey = bx - ax, by - ay
        wx, wy = p[:, 0] - ax, p[:, 1] - ay
        t = np.clip((wx * ex + wy * ey) / max(ex * ex + ey * ey, 1e-12), 0.0, 1.0)
        dx, dy = wx - ex * t, wy - ey * t
        d2 = np.minimum(d2, dx * dx + dy * dy)
        cross = (ay > p[:, 1]) != (by > p[:, 1])
        with np.errstate(divide="ignore", invalid="ignore"):
            xi = ax + (p[:, 1] - ay) * ex / np.where(ey == 0, 1e-12, ey)
        inside ^= cross & (p[:, 0] < xi)
    d = np.sqrt(d2)
    return np.where(inside, d, -d)


def shelter_mask(points, shelters):
    """The share of the sun the bake carries at each point (three's world,
    n x 3): behind some shelter's outline (and behind its wall's front face,
    z < front), eased over SHELTER_EDGE; the largest over the shelters."""
    p = np.asarray(points, float)
    out = np.zeros(len(p))
    for s in shelters:
        outline = np.asarray(s["outline"], float)
        across = smoothstep(-SHELTER_EDGE, SHELTER_EDGE, polygon_inside_distance(p[:, :2], outline))
        behind = smoothstep(-SHELTER_EDGE, SHELTER_EDGE, float(s["front"]) - p[:, 2])
        out = np.maximum(out, across * behind)
    return out


# ---------------------------------------------------------------- the fog

def fog_sigma(points, fog):
    """The air's extinction (1/m) at each point (three's world): each fog
    region's `sigma` times its edge weight where the point stands on the
    plane, the largest of them (fogRegions.ts: overlaps never add). A region
    is a volume through every depth behind its `begin` (z, from its `start`;
    absent, from the camera) as far as its `end` (from its `depth`; absent,
    every depth), as the game's fog is (fogRegions.ts `airShare`)."""
    p = np.asarray(points, float)
    x, y = p[:, 0], -p[:, 1]  # the level's y is down
    out = np.zeros(len(p))
    for r in fog:
        dx, dy = x - r["x"], y - r["y"]
        c, s = math.cos(r["rot"]), math.sin(r["rot"])
        u, v = dx * c + dy * s, -dx * s + dy * c
        def ease(inside, f):
            return smoothstep(0.0, f, inside) if f > 0 else (inside >= 0).astype(float)
        if r["circle"]:
            w = ease(r["hw"] - np.hypot(u, v), float(r["falloff"]))
        elif r.get("edges") is not None:
            # Edge by edge (left, right, top, bottom; v runs down), the weakest.
            fl, fr, ft, fb = (float(e) for e in r["edges"])
            w = np.minimum(np.minimum(ease(r["hw"] + u, fl), ease(r["hw"] - u, fr)),
                           np.minimum(ease(r["hh"] + v, ft), ease(r["hh"] - v, fb)))
        else:
            w = ease(np.minimum(r["hw"] - np.abs(u), r["hh"] - np.abs(v)), float(r["falloff"]))
        if r.get("begin") is not None:
            w = w * (p[:, 2] < float(r["begin"]))
        if r.get("end") is not None:
            w = w * (p[:, 2] > float(r["end"]))
        out = np.maximum(out, w * float(r["sigma"]))
    return out


def fog_reach(points, direction, fog, reach=FOG_REACH):
    """How far along `direction` from each point (three's world) any fog
    region can still be: the ray's exit from the box round every region
    (its bounding circle on the plane, a turned one too; every depth), at
    most `reach`. Past it the air has none to take."""
    p = np.asarray(points, float)
    d = np.asarray(direction, float)
    lo = np.array([min(r["x"] - np.hypot(r["hw"], r["hh"]) for r in fog), min(-r["y"] - np.hypot(r["hw"], r["hh"]) for r in fog)])
    hi = np.array([max(r["x"] + np.hypot(r["hw"], r["hh"]) for r in fog), max(-r["y"] + np.hypot(r["hw"], r["hh"]) for r in fog)])
    out = np.full(len(p), float(reach))
    for k in range(2):
        if abs(d[k]) < 1e-12:
            continue
        exit_ = ((hi[k] if d[k] > 0 else lo[k]) - p[:, k]) / d[k]
        out = np.minimum(out, np.maximum(exit_, 0))
    return out


def fog_transmittance(points, toward_sun, fog, step=FOG_STEP, reach=FOG_REACH):
    """What of the sun survives the air between each point and the sky:
    exp(-integral of `fog_sigma` along the ray toward the sun), marched in
    `step`s (midpoints) as far as any region reaches (`fog_reach`)."""
    p = np.asarray(points, float)
    if not fog or not len(p):
        return np.ones(len(p))
    s = np.asarray(toward_sun, float)
    far = fog_reach(p, s, fog, reach)
    depth = np.zeros(len(p))
    for k in range(int(math.ceil(float(far.max()) / step))):
        on = np.flatnonzero((k + 0.5) * step < far + step)
        if not len(on):
            break
        depth[on] += fog_sigma(p[on] + s * ((k + 0.5) * step), fog) * step
    return np.exp(-depth)


# ---------------------------------------------------------------- Blender

def add_sun(sun):
    """The level's sun as a Cycles sun lamp: as bright as three's directional
    light (its intensity is the irradiance it puts on a face square to it,
    as a Cycles sun's strength is), the real sun's size. Tagged
    `game_baked_sun`: emission_bake.py lights only with it in its sun pass."""
    import bpy
    from mathutils import Vector
    data = bpy.data.lights.new("game sun", "SUN")
    data.energy = float(sun["intensity"])
    data.color = tuple(float(c) for c in sun["color"])
    data.angle = math.radians(SUN_ANGLE)
    ob = bpy.data.objects.new("game sun", data)
    travel = Vector(tuple(to_blender(sun["direction"])))
    # A Blender sun shines down its local -Z.
    ob.rotation_euler = travel.to_track_quat("-Z", "Y").to_euler()
    ob["game_baked_sun"] = True
    bpy.context.scene.collection.objects.link(ob)
    return ob


def black_material(name):
    import bpy
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()
    bsdf = nt.nodes.new("ShaderNodeBsdfDiffuse")
    bsdf.inputs["Color"].default_value = (0, 0, 0, 1)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(bsdf.outputs[0], out.inputs["Surface"])
    return mat


def add_shelter_walls(shelters):
    """Each shelter's wall as the game builds it (shelterCover.ts `wallOf`):
    its outline extruded SHELTER_THICKNESS toward the camera from `front`.
    Black: the front of a cave takes the light it stops."""
    import bmesh
    import bpy
    mat = black_material("game shelter wall")
    out = []
    for i, s in enumerate(shelters):
        outline = np.asarray(s["outline"], float)
        front = float(s["front"])
        bm = bmesh.new()
        back = [bm.verts.new(tuple(to_blender((x, y, front)))) for x, y in outline]
        face = bm.faces.new(back)
        bmesh.ops.extrude_face_region(bm, geom=[face])
        moved = [v for v in bm.verts if v not in back]
        bmesh.ops.translate(bm, verts=moved, vec=tuple(to_blender((0, 0, SHELTER_THICKNESS))))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        mesh = bpy.data.meshes.new(f"game shelter {i}")
        bm.to_mesh(mesh)
        bm.free()
        mesh.materials.append(mat)
        ob = bpy.data.objects.new(f"game shelter {i}", mesh)
        ob["game_shelter_wall"] = True
        bpy.context.scene.collection.objects.link(ob)
        out.append(ob)
    return out


# ---------------------------------------------------------------- the shafts

def occluder_tree(objects):
    """One BVH over `objects`' evaluated triangles, in Blender's world."""
    import bpy
    from mathutils.bvhtree import BVHTree
    verts, polys = [], []
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for ob in objects:
        ev = ob.evaluated_get(depsgraph)
        mesh = ev.to_mesh()
        base = len(verts)
        m = ob.matrix_world
        verts.extend(tuple(m @ v.co) for v in mesh.vertices)
        polys.extend(tuple(base + i for i in p.vertices) for p in mesh.polygons)
        ev.to_mesh_clear()
    return BVHTree.FromPolygons(verts, polys, all_triangles=False)


def sees_sun(tree, points, toward_sun, bias=1e-3):
    """Whether each point (three's world) sees the sky toward the sun past
    every occluder in `tree`."""
    from mathutils import Vector
    d = Vector(tuple(to_blender(toward_sun)))
    out = np.ones(len(points), bool)
    for i, p in enumerate(to_blender(points)):
        hit = tree.ray_cast(Vector(tuple(p)) + d * bias, d)
        out[i] = hit[0] is None
    return out


def grid(lo, hi, spacing):
    dims = np.maximum(2, np.ceil((hi - lo) / spacing).astype(int) + 1)
    axes = [np.linspace(lo[k], hi[k], dims[k]) for k in range(3)]
    zz, yy, xx = np.meshgrid(axes[2], axes[1], axes[0], indexing="ij")
    return dims, np.column_stack((xx.ravel(), yy.ravel(), zz.ravel()))


def sun_light(points, tree, toward_sun, fog):
    """The share of the sun the air at each point carries: where there is air
    (a fog region's, `fog_sigma`), what of the sun reaches it past the rock
    and the shelters' walls, through the air (`fog_transmittance`). Behind a
    shelter or not: a shaft is sunlit air beside shadowed air wherever the
    rock makes it, a cave's mouth and a hole in a grotto's roof alike (the
    shelters bake the sun ON the rock, not in the air)."""
    v = (fog_sigma(points, fog) > 0).astype(float)
    live = v > 0
    if live.any():
        seen = sees_sun(tree, points[live], toward_sun)
        idx = np.flatnonzero(live)
        v[idx[~seen]] = 0
        lit = idx[seen]
        if len(lit):
            v[lit] *= fog_transmittance(points[lit], toward_sun, fog)
    return v


def sheltered_sunlit_box(tree, toward_sun, shelters, lo, hi, spacing=0.5):
    """The three's-world box round the air behind the shelters that sees the
    sun past the rock and the walls, fog or none, found on a grid `spacing`
    apart over `lo`..`hi`; None where none does. Where the sun is baked ON
    the rock: the rocks round it take the sun's pass, whether or not a fog
    region's air is there to show a shaft (`sun_light`)."""
    lo, hi = np.asarray(lo, float), np.asarray(hi, float)
    if not np.all(lo < hi):
        return None
    _, points = grid(lo, hi, spacing)
    inside = shelter_mask(points, shelters) > 0
    if not inside.any():
        return None
    points = points[inside]
    seen = sees_sun(tree, points, toward_sun)
    if not seen.any():
        return None
    lit = points[seen]
    return np.maximum(lit.min(axis=0) - spacing, lo), np.minimum(lit.max(axis=0) + spacing, hi)


def shaft_volume(tree, toward_sun, fog, lo, hi, spacing, cap, log=print):
    """The sun the air carries over the box `lo`..`hi` (three's world), for
    the game's shafts (render3d/lightShafts.ts): found on a coarse grid
    first, then sampled `spacing` apart (wider past `cap` samples) over the
    box round what is lit. Returns None when no air in the box sees the sun;
    else {min, max, size, values} (values z-major, then y, then x, as the
    game's 3D texture reads them)."""
    lo, hi = np.asarray(lo, float), np.asarray(hi, float)
    if not np.all(lo < hi):
        return None
    # The search: fine enough that a shaft through a hole half a metre across
    # is sampled somewhere along its length.
    coarse = max(spacing * 2, 0.5)
    dims, points = grid(lo, hi, coarse)
    v = sun_light(points, tree, toward_sun, fog)
    if not (v > 1 / 255).any():
        return None
    lit = points[v > 1 / 255]
    # Two search steps round what was found: the lit air reaches up to one
    # step past its last lit sample, and a dark border round it lets the
    # game's filtering fade it to nothing at the box's edge.
    a = np.maximum(lit.min(axis=0) - 2 * coarse, lo)
    b = np.minimum(lit.max(axis=0) + 2 * coarse, hi)
    log(f"sun: {int((v > 1 / 255).sum())} of {len(v)} coarse samples lit, box "
        f"{np.round(a, 2).tolist()} .. {np.round(b, 2).tolist()}")
    dims = np.maximum(2, np.ceil((b - a) / spacing).astype(int) + 1)
    while np.prod(dims) > cap:
        spacing *= 1.2
        dims = np.maximum(2, np.ceil((b - a) / spacing).astype(int) + 1)
    dims, points = grid(a, b, spacing)
    v = sun_light(points, tree, toward_sun, fog)
    log(f"sun: shaft volume {'x'.join(map(str, dims))} ({spacing:.2f} m apart), "
        f"{int((v > 1 / 255).sum())} lit")
    return {"min": a.tolist(), "max": b.tolist(), "size": dims.tolist(), "values": v}


# ---------------------------------------------------------------- the lit air

# THE LIT AIR'S LIGHT ON A POINT is split at AIR_NEAR metres. The air nearer
# is marched along AIR_NEAR_DIRECTIONS rays spread over the sphere (a
# Fibonacci set turned at random per point): the light a texel standing in a
# shaft takes from the air round it, which no sampling of far points can
# reach (its 1/r^2 has no bound at r = 0). The air further off is sampled
# where it is lit: AIR_SAMPLES points drawn by its light over their squared
# distance (AIR_COARSE), each seen or not past the rock and dimmed by the
# air between, over r^2. That is what makes a shaft a
# metre across, several metres off, light a wall without noise: 96 random
# directions met it with about three rays (2026-12-02, the test room). The
# draw puts the 1/r^2 in itself too (AIR_COARSE below). The march's
# trilinear source spreads a lit node half a grid cell (0.15 m at Final)
# past a roof thinner than that; the far samples refuse it (`air_irradiance`).
AIR_NEAR = 2.0
AIR_NEAR_DIRECTIONS = 64
AIR_SAMPLES = 160
# The far samples are drawn in two steps, so that the 1/r^2 is in the draw
# rather than in the noise: a coarse cell of the lit air (at most
# AIR_COARSE_CELLS of them, never smaller than AIR_COARSE metres) in
# proportion to the light it sends out over its squared distance from the
# point (never under AIR_NEAR's), then a sample inside it in proportion to
# the light. By the lit air alone, a face over a wide slab of it read 73%
# noise a point (its few close samples carried the sum).
AIR_COARSE = 2.0
AIR_COARSE_CELLS = 4096
# Steps the air between a point and a far sample is marched in (the fog is
# smooth: regions ease in over metres).
AIR_SEGMENT_STEPS = 8
# How far a near ray looks for rock to tell whether its point is inside
# rock (the march itself stops at AIR_NEAR).
AIR_INSIDE_REACH = 30.0
# The normals a point's irradiance is worked out for before it is projected
# onto nine SH coefficients: the probe field's 48 cards (emission_bake.py).
AIR_NORMALS = 48
# DDGI's rule, as the probe field's (emission_bake.py INSIDE_BACKFACE_SHARE):
# a point more than this share of whose rays first meet the back of a face
# stands inside rock, and lends nothing to the texels round it.
INSIDE_BACKFACE_SHARE = 0.25
# Rays worked on at once, to bound the memory.
AIR_CHUNK = 1 << 18


def _mix(x):
    """splitmix64's finaliser over uint64s: a counter-based hash."""
    with np.errstate(over="ignore"):
        x = x + np.uint64(0x9E3779B97F4A7C15)
        x = (x ^ (x >> np.uint64(30))) * np.uint64(0xBF58476D1CE4E5B9)
        x = (x ^ (x >> np.uint64(27))) * np.uint64(0x94D049BB133111EB)
        return x ^ (x >> np.uint64(31))


def draws(seeds, count, salt):
    """(n x count) uniforms in [0, 1), each a pure function of its point's
    seed, `salt` and its index: a point draws the same numbers whichever
    other points are worked out with it, so a rock baked again beside one
    taken from the cache carries the same noise as before."""
    i = np.arange(count, dtype=np.uint64)
    with np.errstate(over="ignore"):
        x = _mix(np.asarray(seeds, np.uint64)[:, None] * np.uint64(0x100000001B3) ^ (np.uint64(salt) << np.uint64(48)) ^ i[None])
    return (x >> np.uint64(11)).astype(np.float64) * (1.0 / (1 << 53))


def position_seeds(points):
    """A seed per point from where it stands (to the millimetre)."""
    q = np.round(np.asarray(points, float) * 1000).astype(np.int64).astype(np.uint64)
    return _mix(_mix(_mix(q[:, 0]) ^ q[:, 1]) ^ q[:, 2])


def sphere_directions(count):
    """`count` directions spread evenly over the sphere (three's world)."""
    i = np.arange(count)
    y = 1 - 2 * (i + 0.5) / count
    a = i * math.pi * (3 - math.sqrt(5))
    r = np.sqrt(1 - y * y)
    return np.column_stack((r * np.cos(a), y, r * np.sin(a)))


def random_rotations(u):
    """A rotation matrix drawn uniformly for each row of three uniforms
    (Shoemake's unit quaternion)."""
    a, b, c = u[:, 0], u[:, 1], u[:, 2]
    w, x = np.sqrt(1 - a) * np.sin(2 * math.pi * b), np.sqrt(1 - a) * np.cos(2 * math.pi * b)
    y, z = np.sqrt(a) * np.sin(2 * math.pi * c), np.sqrt(a) * np.cos(2 * math.pi * c)
    return np.stack((
        np.stack((1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)), -1),
        np.stack((2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)), -1),
        np.stack((2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)), -1),
    ), 1)


class AirVolume:
    """What the air sends out, per metre and per unit of the sun's
    irradiance, over the shafts' box: its extinction (`fog_sigma`) times the
    sun it carries (`shaft_volume`'s values: the baked share, past the rock,
    through the air), over 4π (isotropic), on the shafts' grid. Sampled
    trilinearly for the near march; for the far samples, drawn from by
    coarse cell (its light over its squared distance) and then by node (its
    light), each node standing for the cell round it (`draw`)."""

    def __init__(self, shafts, fog):
        self.fog = fog
        self.lo = np.asarray(shafts["min"], float)
        self.hi = np.asarray(shafts["max"], float)
        self.size = np.asarray(shafts["size"], int)
        nx, ny, nz = self.size
        self.cell = (self.hi - self.lo) / (self.size - 1)
        axes = [np.linspace(self.lo[k], self.hi[k], self.size[k]) for k in range(3)]
        zz, yy, xx = np.meshgrid(axes[2], axes[1], axes[0], indexing="ij")
        self.nodes = np.column_stack((xx.ravel(), yy.ravel(), zz.ravel()))
        sent = fog_sigma(self.nodes, fog) * np.asarray(shafts["values"], float) / (4 * math.pi)
        self.source = sent.reshape(nz, ny, nx).astype(np.float32)
        # The march's step: the grid's own spacing, finer gains nothing.
        self.step = float(np.min(self.cell))
        # The far samples' draw (`draw`): the lit nodes grouped by coarse
        # cell, each cell's light, and each node's share of its cell's as a
        # cumulative sum offset by the cell's index (one sorted array for
        # every cell's draw).
        self.volume = float(np.prod(self.cell))
        self.lit = np.flatnonzero(sent > 0)
        self.total = float(sent.sum()) * self.volume
        if len(self.lit):
            extent = self.hi - self.lo
            size = max(AIR_COARSE, float((np.prod(extent) / AIR_COARSE_CELLS) ** (1 / 3)))
            dims = np.maximum(1, np.ceil(extent / size).astype(int))
            c = np.minimum(((self.nodes[self.lit] - self.lo) / size).astype(int), dims - 1)
            flat = (c[:, 2] * dims[1] + c[:, 1]) * dims[0] + c[:, 0]
            cells, which = np.unique(flat, return_inverse=True)
            order = np.argsort(which, kind="stable")
            self.lit = self.lit[order]
            which = which[order]
            light = sent[self.lit]
            self.coarse_light = np.bincount(which, light).astype(np.float64)  # per cell, before the volume
            ends = np.cumsum(np.bincount(which))
            # Within each cell from the one running sum (two sums rounded
            # apart broke the order for a cell holding 1e-13 of the light).
            running = np.cumsum(light)
            within = running - np.concatenate(([0.0], running[ends - 1]))[:-1][which]
            self.node_cdf = which + np.clip(within / self.coarse_light[which], 0, 1)
            self.node_cdf[ends - 1] = np.arange(len(cells)) + 1.0
            self.coarse_centre = np.stack([np.bincount(which, self.nodes[self.lit][:, k] * light) for k in range(3)], 1) / self.coarse_light[:, None]

    def sample(self, field, p):
        """`field` (z-major) at points `p` (n x 3), trilinear; 0 outside."""
        f = (p - self.lo) / (self.hi - self.lo) * (self.size - 1)
        inside = np.all((f >= 0) & (f <= self.size - 1), axis=1)
        f = np.clip(f, 0, self.size - 1 - 1e-6)
        i = np.floor(f).astype(np.int64)
        t = (f - i).astype(np.float32)
        x0, y0, z0 = i[:, 0], i[:, 1], i[:, 2]
        tx, ty, tz = t[:, 0], t[:, 1], t[:, 2]
        out = np.zeros(len(p), np.float32)
        for dz in (0, 1):
            wz = tz if dz else 1 - tz
            for dy in (0, 1):
                wy = ty if dy else 1 - ty
                for dx in (0, 1):
                    wx = tx if dx else 1 - tx
                    out += field[z0 + dz, y0 + dy, x0 + dx] * (wx * wy * wz)
        return np.where(inside, out, 0)

    def interval(self, o, d):
        """Where each ray (o + t d) is inside the box: (t0, t1), t0 >= 0,
        t1 < t0 for a ray that misses it."""
        with np.errstate(divide="ignore", invalid="ignore"):
            inv = 1.0 / np.where(d == 0, 1e-30, d)
        a = (self.lo - o) * inv
        b = (self.hi - o) * inv
        t0 = np.maximum(np.max(np.minimum(a, b), axis=1), 0)
        t1 = np.min(np.maximum(a, b), axis=1)
        return t0, t1

    def draw(self, points, u):
        """For each point (k x 3) and each row of its five uniforms (k x per x
        5): a sample of the lit air, drawn by coarse cell in proportion to
        its light over its squared distance (at least AIR_NEAR's), then by
        node in proportion to the light, then anywhere in the node's cell.
        Returns the samples (k x per x 3), the nodes they were drawn from
        (k x per x 3), and what each stands for: the light it sends out over
        the chance of drawing it, per unit volume (so that its light at a
        point is that over r^2, by the air between and whether it is
        seen)."""
        k, per = u.shape[:2]
        d2 = (np.einsum("nc,nc->n", self.coarse_centre, self.coarse_centre)[None] - 2 * points @ self.coarse_centre.T
              + np.einsum("kc,kc->k", points, points)[:, None])
        weight = self.coarse_light[None] / np.maximum(d2, AIR_NEAR * AIR_NEAR)
        weight /= weight.sum(1, keepdims=True)
        cdf = np.cumsum(weight, axis=1)
        cdf[:, -1] = 1.0
        n = len(self.coarse_light)
        rows = (np.arange(k)[:, None] + cdf).ravel()
        cell = np.minimum(np.searchsorted(rows, (np.arange(k)[:, None] + u[:, :, 0]).ravel(), side="right"), k * n - 1)
        cell = cell.reshape(k, per) - np.arange(k)[:, None] * n
        cell = np.clip(cell, 0, n - 1)
        j = np.minimum(np.searchsorted(self.node_cdf, cell + u[:, :, 1], side="right"), len(self.lit) - 1)
        node = self.lit[j]
        p = self.nodes[node] + (u[:, :, 2:5] - 0.5) * self.cell
        chance = np.take_along_axis(weight, cell, 1)
        stands = self.coarse_light[cell] * self.volume / chance
        return p, self.nodes[node], stands


def rock_hits(tree, origins, directions, reach, bias=1e-3):
    """How far each ray (three's world) runs before it meets rock (inf: it
    does not, within `reach`), and whether what it meets is a face's back."""
    from mathutils import Vector
    o = to_blender(origins)
    d = to_blender(directions)
    far = np.full(len(o), np.inf)
    back = np.zeros(len(o), bool)
    for i in range(len(o)):
        dv = Vector(d[i])
        loc, normal, _, dist = tree.ray_cast(Vector(o[i]) + dv * bias, dv, float(reach[i]))
        if loc is not None:
            far[i] = dist + bias
            back[i] = normal.dot(dv) > 0
    return far, back


def air_between(a, b, fog, steps=AIR_SEGMENT_STEPS):
    """What the air between each pair of points lets through."""
    depth = np.zeros(len(a))
    length = np.linalg.norm(b - a, axis=1)
    for k in range(steps):
        depth += fog_sigma(a + (b - a) * ((k + 0.5) / steps), fog)
    return np.exp(-depth * length / steps)


def near_radiance(origins, directions, tree, air, jitter):
    """The light the lit air within AIR_NEAR sends back along each ray
    (three's world), per unit of the sun's irradiance: the march, from the
    ray's start to the rock it meets, to AIR_NEAR or out of the box, of what
    the air sends out through the air between. Also whether each ray first
    meets the back of a face within AIR_INSIDE_REACH. `jitter` (one uniform
    a ray) places each ray's samples within their steps."""
    n = len(origins)
    radiance = np.zeros(n, np.float32)
    back = np.zeros(n, bool)
    for first in range(0, n, AIR_CHUNK):
        o = origins[first:first + AIR_CHUNK]
        d = directions[first:first + AIR_CHUNK]
        far, back[first:first + AIR_CHUNK] = rock_hits(tree, o, d, np.full(len(o), AIR_INSIDE_REACH))
        t0, t1 = air.interval(o, d)
        end = np.minimum(np.minimum(t1, far), AIR_NEAR)
        live = np.flatnonzero(end > t0)
        if not len(live):
            continue
        o, d, t0, end = o[live], d[live], t0[live], end[live]
        # One stratified sample a step, its place drawn within the step;
        # `through` is the air's share to the step's start, from the ray's
        # own start (a point outside the box can still stand in fog).
        u = jitter[first:first + AIR_CHUNK][live].astype(np.float32)
        step = air.step
        light = np.zeros(len(live), np.float32)
        through = air_between(o, o + d * t0[:, None], air.fog).astype(np.float32)
        for k in range(int(math.ceil(float(np.max(end - t0)) / step))):
            t = t0 + (k + u) * step
            on = np.flatnonzero(t < end)
            if not len(on):
                break
            p = o[on] + d[on] * t[on, None]
            sigma = fog_sigma(p, air.fog).astype(np.float32)
            light[on] += air.sample(air.source, p) * through[on] * np.exp(-sigma * u[on] * step) * step
            through[on] *= np.exp(-sigma * step)
        radiance[first + live] = light
    return radiance, back


def air_irradiance(points, normals, tree, air, seeds):
    """The irradiance the lit air puts on a face at each point (three's
    world) turned to each of `normals` (m x 3), per unit of the sun's: the
    near air marched (`near_radiance`), the far air sampled where it is lit
    (AIR_NEAR), every random number a point draws its own (`draws` of its
    seed). Returns (n x m, the share of each point's near rays that met the
    back of a face)."""
    n = len(points)
    out = np.zeros((n, len(normals)), np.float32)
    count = AIR_NEAR_DIRECTIONS
    base = sphere_directions(count)
    dirs = np.einsum("nij,kj->nki", random_rotations(draws(seeds, 3, 1)), base)
    radiance, back = near_radiance(np.repeat(points, count, axis=0), dirs.reshape(-1, 3), tree, air,
                                   draws(seeds, count, 2).ravel())
    radiance = radiance.reshape(n, count)
    for first in range(0, n, 4096):
        cos = np.maximum(np.einsum("nkc,mc->nkm", dirs[first:first + 4096], normals), 0).astype(np.float32)
        out[first:first + 4096] += np.einsum("nk,nkm->nm", radiance[first:first + 4096], cos) * (4 * math.pi / count)
    if air.total > 0 and len(air.lit):
        per = AIR_SAMPLES
        # A batch's draw holds a few (points x coarse cells) arrays: 512
        # points by 4096 cells is 16 MB an array.
        batch = max(1, min(AIR_CHUNK // per, 512))
        for first in range(0, n, batch):
            x = points[first:first + batch]
            k = len(x)
            o = np.repeat(x, per, axis=0)
            p, node, stands = air.draw(x, draws(seeds[first:first + batch], per * 5, 3).reshape(k, per, 5))
            p = p.reshape(-1, 3)
            node = node.reshape(-1, 3)
            stands = stands.ravel()
            v = p - o
            r = np.linalg.norm(v, axis=1)
            w = v / np.maximum(r, 1e-9)[:, None]
            far = r >= AIR_NEAR
            seen = np.zeros(len(o), bool)
            idx = np.flatnonzero(far)
            if len(idx):
                hit, _ = rock_hits(tree, o[idx], w[idx], r[idx])
                seen[idx] = ~np.isfinite(hit)
                idx = idx[seen[idx]]
            if len(idx):
                # A node's light is in the air its cell shares with it: a
                # sample with rock between it and its node (in the rock, or
                # past a roof thinner than the cell) is not lit air.
                gap = node[idx] - p[idx]
                apart = np.linalg.norm(gap, axis=1)
                hit, _ = rock_hits(tree, p[idx], gap / np.maximum(apart, 1e-9)[:, None], np.maximum(apart, 1e-6))
                idx = idx[~np.isfinite(hit) | (apart < 1e-6)]
            c = np.zeros(len(o), np.float32)
            if len(idx):
                c[idx] = stands[idx] / per * air_between(o[idx], p[idx], air.fog) / (r[idx] * r[idx])
            cos = np.maximum(w.reshape(k, per, 3) @ normals.T, 0).astype(np.float32)
            out[first:first + k] += np.einsum("np,npm->nm", c.reshape(k, per), cos)
    return out, back.reshape(n, count).mean(axis=1)


# A texel blends only the lattice corners it sees (DDGI's visibility test),
# tested once for every patch of surface this wide, from the patch's middle,
# not texel by texel: millions of texels, eight rays each, would not fit.
AIR_PATCH = 0.15


class AirLight:
    """What the air does to the sun at the rock, on a lattice `spacing`
    apart: at each corner of every cell a texel falls in, worked out once
    and kept across rocks, the irradiance the lit air puts there (nine SH
    coefficients over the face's normal, `air_irradiance` projected as the
    probe field projects its cards) and what of the sun survives the air
    between there and the sky (`fog_transmittance`). A texel takes its cell's
    corners blended by its place, from half a cell out along its normal (so
    a wall's texels read the air in front of it), less the corners inside
    rock or behind it from there (DDGI): a roof thinner than the lattice does
    not pass the light of the air over it to the rock under it. Every corner
    draws its random numbers from its own key, so the same lattice point is
    the same light in every bake."""

    def __init__(self, tree, air, toward_sun, fog, spacing, log=print):
        self.tree, self.air, self.toward, self.fog = tree, air, np.asarray(toward_sun, float), fog
        self.spacing, self.log = float(spacing), log
        self.keys = np.zeros(0, np.int64)
        self.coefficients = np.zeros((0, 9), np.float32)
        self.valid = np.zeros(0, bool)
        self.through = np.zeros(0, np.float32)
        self.normals = sphere_directions(AIR_NORMALS)
        import emission_bake
        self.project = np.linalg.pinv(emission_bake.basis(self.normals))
        self.basis = emission_bake.basis
        self.seconds = 0.0

    @staticmethod
    def _key(cells):
        c = cells + (1 << 20)
        return (c[:, 0] << 42) | (c[:, 1] << 21) | c[:, 2]

    @staticmethod
    def _cells(keys):
        return np.stack(((keys >> 42) & 0x1FFFFF, (keys >> 21) & 0x1FFFFF, keys & 0x1FFFFF), 1) - (1 << 20)

    def _work_out(self, keys):
        import time
        started = time.monotonic()
        points = self._cells(keys) * self.spacing
        e, inside = air_irradiance(points, self.normals, self.tree, self.air, keys.astype(np.uint64))
        coefficients = (e @ self.project.T).astype(np.float32)
        valid = inside <= INSIDE_BACKFACE_SHARE
        through = fog_transmittance(points, self.toward, self.fog).astype(np.float32)
        order = np.argsort(np.concatenate((self.keys, keys)), kind="stable")
        self.keys = np.concatenate((self.keys, keys))[order]
        self.coefficients = np.concatenate((self.coefficients, coefficients))[order]
        self.valid = np.concatenate((self.valid, valid))[order]
        self.through = np.concatenate((self.through, through))[order]
        self.seconds += time.monotonic() - started

    def _ensure(self, keys):
        new = np.unique(keys)
        new = new[~np.isin(new, self.keys)]
        if len(new):
            self._work_out(new)
            self.log(f"sun: the air at {len(new):,} more lattice points ({len(self.keys):,} in all), {self.seconds:.1f}s so far")

    def at(self, points, normals):
        """At each texel (three's world position and unit normal, n x 3):
        the lit air's irradiance on it per unit of the sun's, and the share
        of the sun the air between it and the sky lets through."""
        corners = np.array([(dx, dy, dz) for dz in (0, 1) for dy in (0, 1) for dx in (0, 1)], np.int64)

        def cell_of(q):
            f = q / self.spacing
            cell = np.floor(f).astype(np.int64)
            t = f - cell
            w = np.stack([np.where(c[0], t[:, 0], 1 - t[:, 0]) * np.where(c[1], t[:, 1], 1 - t[:, 1])
                          * np.where(c[2], t[:, 2], 1 - t[:, 2]) for c in corners], 1).astype(np.float32)
            return cell, w

        # The air's light a half cell out along the normal; the sun's share
        # where the texel is.
        out = points + normals * (0.5 * self.spacing)
        out_cell, out_w = cell_of(out)
        at_cell, at_w = cell_of(points)
        out_keys = np.stack([self._key(out_cell + c) for c in corners], 1)
        at_keys = np.stack([self._key(at_cell + c) for c in corners], 1)
        self._ensure(np.concatenate((out_keys.ravel(), at_keys.ravel())))
        seen = self._seen(out, out_cell, corners)
        sh = self.basis(normals)
        light = np.zeros(len(points), np.float32)
        weight = np.zeros(len(points), np.float32)
        through = np.zeros(len(points), np.float32)
        out_rows = np.searchsorted(self.keys, out_keys)
        at_rows = np.searchsorted(self.keys, at_keys)
        for j in range(len(corners)):
            w = out_w[:, j] * self.valid[out_rows[:, j]] * seen[:, j]
            light += w * np.einsum("nc,nc->n", sh, self.coefficients[out_rows[:, j]])
            weight += w
            through += at_w[:, j] * self.through[at_rows[:, j]]
        light = np.where(weight > 1e-6, light / np.maximum(weight, 1e-6), 0)
        return np.maximum(light, 0), through

    def _seen(self, out, cell, corners):
        """Whether each texel's look-up point sees each corner of its cell
        past the rock: tested once per AIR_PATCH patch (and cell), from the
        middle of the patch's look-up points."""
        patch = np.floor(out / AIR_PATCH).astype(np.int64)
        both = np.stack((self._key(patch), self._key(cell)), 1)
        unique, inverse = np.unique(both, axis=0, return_inverse=True)
        inverse = inverse.ravel()
        count = np.bincount(inverse, minlength=len(unique)).astype(float)
        middle = np.stack([np.bincount(inverse, out[:, k], len(unique)) for k in range(3)], 1) / count[:, None]
        cells = self._cells(unique[:, 1])
        targets = ((cells[:, None, :] + corners[None]) * self.spacing).reshape(-1, 3)
        origins = np.repeat(middle, len(corners), axis=0)
        gap = targets - origins
        dist = np.linalg.norm(gap, axis=1)
        hit, _ = rock_hits(self.tree, origins, gap / np.maximum(dist, 1e-9)[:, None], np.maximum(dist, 1e-6))
        seen = ~np.isfinite(hit) | (dist < 1e-6)
        return seen.reshape(len(unique), len(corners))[inverse]
