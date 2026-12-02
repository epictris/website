"""Rock detail: the chips and sub-facets a painted slate rock carries in
its normal map (docs/rock-detail.md).

The game keeps the formation's low poly. At export, scene_export.py builds
a Blender-only HIGH poly from it with `build` and bakes the high poly's
normals onto the low poly's unwrap, so the rock gets:

- SUB-FACETS: every visible plane retriangulated into roughly even triangles
  about SPACING across, each stepped a hair in or out so neighbours tilt
  against each other by TILT degrees. Under the key light each triangle is a
  flat tone; the planes read as a few flat patches the way the reference's
  do, and the shade side stays quiet (facets, below).
- CHIPS: flakes knocked off the convex creases, a boolean cut each, many
  small and few large (chips, below).

Everything here is the 2026-10-03 rock detail study's approved subset
(tools/blender/rock-detail-study: chips.py cycles 1-3, facets.py cycles
10-13), with the numbers Tris picked; the study scripts keep the rejected
branches (chains, bends, cracks, edge wear). The build is deterministic in
the seed: the same low poly and seed give the same high poly.
"""
import json
import math
import os
import random
import time

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import delaunay_2d_cdt
from mathutils.kdtree import KDTree

# ------------------------------------------------------------- sub-facets
# Faces within this angle of a plane's running normal belong to it, degrees.
PLANE_ANGLE = 10.0
# Planes smaller than this (square metres) are left alone.
MIN_AREA = 0.02
# Sub-facet size: the grid's point spacing and the longest boundary stretch
# left unsplit, metres (Tris, cycle 13: 10 cm; 2026-10-03 night: 20 cm, more
# spaced out). Smaller planes get a finer grid down to SPACING_MIN. Grid points jitter by JITTER of the spacing and
# stay MARGIN of it clear of the boundary; a narrow plane the grid misses
# gets one point at its deepest spot if that is DEEPEST clear.
SPACING, SPACING_MIN = 0.20, 0.10
JITTER, MARGIN, DEEPEST = 0.3, 0.45, 0.04
# How far neighbouring triangles tilt against each other, degrees (Tris,
# cycle 13: 0.5 to 1): a point's height is half the spacing times tan(TILT),
# a full step in or out, never a spread (a spread left most neighbours under
# a degree apart and the structure vanished).
TILT = (0.5, 1.0)
# How far out a point may go, metres: the bake's cage is CAGE outside the
# low poly. Any height is allowed inward.
PROUD_MAX = 0.004

# ------------------------------------------------------------------ chips
# Creases: chips start at CREASE_MIN degrees and reach full density at
# CREASE_FULL (the planar dissolve leaves many 20-45 degree edges inside what
# reads as one plane, so the ramp starts well above them).
CREASE_MIN, CREASE_FULL = 18.0, 40.0
# Chips per metre of fully sharp crease, scattered (75% fewer, 2026-11-15).
DENSITY = 2.0
# Chip length along the crease, metres: a truncated power law, many small
# and few large (Tris, cycle 2: half the first size).
SIZE_MIN, SIZE_MAX, SIZE_POWER = 0.03, 0.175, 1.2
# A chip never runs longer than this times its smaller face's size.
FACE_CAP = 3.0
# The least angle, degrees, between a chip's plane and either face it cuts,
# and the least share of the crease angle on either side (cycle 25: at the
# 8 degree minimum alone, a chip biased toward one face left a sliver a
# quarter as wide as its length on the other, dark along every lit crease;
# with both sides at least BIAS_MIN of the crease the narrow side is about a
# third of the wide one and the flake reads as a notch). The bias toward
# one face stays, up to BIAS_MAX of the crease on the near side: a plane at
# the bisector is a bevel and reads as rounding.
MIN_BITE = 8.0
BIAS_MIN, BIAS_MAX = 0.25, 0.4
# The chip's width on its wider side, as a fraction of its length.
WIDE = (0.4, 0.7)
# A crease folding inward by more than this, degrees, is a valley no chip
# may reach (the cut would leave a wall, a pit).
VALLEY = 3.0
# A crease folding outward by more than this, degrees, is a fin: two faces
# folded flat onto each other (the dissolve leaves a few; the river's
# Terrace has 3 at 180), with no width to chip, and the chip plane between
# two opposite normals is undefined (2026-10-04: the export died on it).
FIN = 170.0
# The side of the grid the placed chips are kept in, metres: about the
# largest chip's reach (SIZE_MAX), so a test spans a few cells.
PLACED_CELL = 0.2

# ------------------------------------------------------------------- bake
# The bake casts from CAGE outside the low poly inward; every chip lies
# inside it, the deepest a few cm, so RAY_DISTANCE only has to cover that.
CAGE, RAY_DISTANCE = 0.005, 0.08


# ================================================================ sub-facets
def plane_regions(bm, band=None):
    """Faces grouped into visible planes: grown from the largest face out
    across edges whose far face is within PLANE_ANGLE of the region's
    area-weighted normal; a small region bordered by one large one only (a
    bump or sliver inside a plane) joins it."""
    limit = math.cos(math.radians(PLANE_ANGLE))
    regions, owner = [], {}
    for seed in sorted(bm.faces, key=lambda f: -f.calc_area()):
        if seed in owner:
            continue
        region = [seed]
        owner[seed] = len(regions)
        normal = seed.normal * seed.calc_area()
        stack = [seed]
        while stack:
            f = stack.pop()
            for e in f.edges:
                for g in e.link_faces:
                    if g in owner or g is f or (band is not None and g[band]!=seed[band]):
                        continue
                    if g.normal.dot(normal.normalized()) < limit:
                        continue
                    owner[g] = len(regions)
                    region.append(g)
                    normal += g.normal * g.calc_area()
                    stack.append(g)
        regions.append(region)
    changed = True
    while changed:
        changed = False
        for i, region in enumerate(regions):
            if not region or sum(f.calc_area() for f in region) >= MIN_AREA:
                continue
            around = {owner[g] for f in region for e in f.edges for g in e.link_faces
                      if owner[g] != i and (band is None or g[band]==f[band])}
            if len(around) != 1:
                continue
            j = next(iter(around))
            if sum(f.calc_area() for f in regions[j]) < MIN_AREA:
                continue
            for f in region:
                owner[f] = j
            regions[j].extend(region)
            regions[i] = []
            changed = True
    return [r for r in regions if r]


def boundary_loops(region):
    """The region's boundary as ordered vert lists, one per loop (the outer
    loop and any holes), or None when the region touches itself at a vertex."""
    faces = set(region)
    step = {}
    for f in region:
        for loop in f.loops:
            if sum(1 for g in loop.edge.link_faces if g in faces) == 1:
                a, b = loop.vert, loop.link_loop_next.vert
                if a in step:
                    return None
                step[a] = b
    if not step:
        return None
    loops, seen = [], set()
    for start in step:
        if start in seen:
            continue
        out, v = [], start
        while v is not None and v not in seen:
            seen.add(v)
            out.append(v)
            v = step.get(v)
        if v is not start:
            return None
        loops.append(out)
    return loops


def point_in_polygon(p, poly):
    x, y = p
    inside = False
    for i in range(len(poly)):
        (x0, y0), (x1, y1) = poly[i - 1], poly[i]
        if (y0 > y) != (y1 > y):
            t = (y - y0) / (y1 - y0)
            if x < x0 + t * (x1 - x0):
                inside = not inside
    return inside


def edge_distance(p, poly):
    best = math.inf
    px, py = p
    for i in range(len(poly)):
        (x0, y0), (x1, y1) = poly[i - 1], poly[i]
        dx, dy = x1 - x0, y1 - y0
        ln2 = dx * dx + dy * dy
        t = 0.0 if ln2 == 0 else max(0.0, min(1.0, ((px - x0) * dx + (py - y0) * dy) / ln2))
        best = min(best, math.hypot(px - (x0 + t * dx), py - (y0 + t * dy)))
    return best


# The two tests above on many points at once, to the bit: per point they were
# most of the export's crease rebuild (Cube.004, 2026-10-08: 650 k
# edge_distance and 3.6 M point_in_polygon calls, three quarters of 113 s).
# Points x edges are taken in blocks of about this many pairs.
PAIR_BLOCK = 1 << 20


def _edges(poly):
    """`poly`'s edges as two arrays, every edge's start (poly[i - 1]) and end
    (poly[i]), in the scalar loops' order."""
    end = np.asarray(poly, dtype=float).reshape(-1, 2)
    return np.roll(end, 1, axis=0), end


def _blocks(n, edges):
    step = max(1, PAIR_BLOCK // max(edges, 1))
    return [slice(at, at + step) for at in range(0, n, step)]


def points_in_polygon(points, poly):
    """`point_in_polygon` of every row of `points` (N x 2), the same
    arithmetic on every edge. A point outside the polygon's box by more than
    rounding is outside without testing: no edge crosses its row above or
    below the box, and right of it no crossing is right of the point; left of
    it the point's row crosses the closed boundary an even number of times."""
    p = np.asarray(points, dtype=float).reshape(-1, 2)
    out = np.zeros(len(p), dtype=bool)
    if not len(p):
        return out
    a, b = _edges(poly)
    lo, hi = np.minimum(a, b).min(axis=0), np.maximum(a, b).max(axis=0)
    pad = 1e-9 * (1.0 + np.abs(lo) + np.abs(hi))
    near = np.flatnonzero(((p >= lo - pad) & (p <= hi + pad)).all(axis=1))
    x0, y0, x1, y1 = a[:, 0], a[:, 1], b[:, 0], b[:, 1]
    for block in _blocks(len(near), len(a)):
        rows = near[block]
        x, y = p[rows, :1], p[rows, 1:]
        crosses = (y0 > y) != (y1 > y)
        with np.errstate(divide="ignore", invalid="ignore"):
            t = (y - y0) / (y1 - y0)
            left = x < x0 + t * (x1 - x0)
        out[rows] = np.count_nonzero(crosses & left, axis=1) % 2 == 1
    return out


def edge_distances(points, poly):
    """`edge_distance` of every row of `points` (N x 2), to the bit: each
    point's nearest edges are found on squared distances, and only those
    within rounding of the nearest are measured with math.hypot (numpy's
    hypot differs from it in the last bit about once in 500), as the scalar
    loop measures every edge."""
    p = np.asarray(points, dtype=float).reshape(-1, 2)
    out = np.full(len(p), math.inf)
    if not len(p):
        return out
    a, b = _edges(poly)
    x0, y0 = a[:, 0], a[:, 1]
    dx, dy = b[:, 0] - x0, b[:, 1] - y0
    ln2 = dx * dx + dy * dy
    for block in _blocks(len(p), len(a)):
        px, py = p[block, :1], p[block, 1:]
        with np.errstate(divide="ignore", invalid="ignore"):
            t = np.where(ln2 == 0, 0.0, np.clip(((px - x0) * dx + (py - y0) * dy) / ln2, 0.0, 1.0))
        ex, ey = px - (x0 + t * dx), py - (y0 + t * dy)
        sq = ex * ex + ey * ey
        rows, cols = np.nonzero(sq <= sq.min(axis=1, keepdims=True) * (1 + 1e-9))
        measured = np.fromiter(map(math.hypot, ex[rows, cols].tolist(), ey[rows, cols].tolist()),
                               dtype=float, count=len(rows))
        best = np.full(len(px), math.inf)
        np.minimum.at(best, rows, measured)
        out[block] = best
    return out


def ring_distances(points, rings):
    """`min(edge_distance(p, r) for r in rings)` of every row of `points`."""
    return np.minimum.reduce([edge_distances(points, r) for r in rings])


def grid_points(poly, holes, spacing, rng):
    """Points inside `poly` and outside its `holes` on a hexagonal grid at
    `spacing`, randomly turned and jittered, MARGIN of a spacing clear of the
    boundary; a plane the grid misses gets its deepest point.

    The grid is drawn from `rng` in rows of columns, two jitters a node, and
    tested as one array (`points_in_polygon`, `ring_distances`)."""
    xs, ys = [p[0] for p in poly], [p[1] for p in poly]
    lo, hi = (min(xs), min(ys)), (max(xs), max(ys))
    theta = rng.uniform(0, math.pi)
    ca, sa = math.cos(theta), math.sin(theta)
    cx, cy = (lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2
    reach = math.hypot(hi[0] - lo[0], hi[1] - lo[1]) / 2 + spacing
    rows = int(reach / (spacing * math.sqrt(3) / 2)) + 1
    cols = int(reach / spacing) + 1
    rings = [poly] + holes
    j = np.repeat(np.arange(-rows, rows + 1), 2 * cols + 1)
    i = np.tile(np.arange(-cols, cols + 1), 2 * rows + 1)
    jitter = np.array([rng.uniform(-JITTER, JITTER) for _ in range(2 * len(j))]).reshape(-1, 2)
    gx = (i + np.where(j % 2 == 1, 0.5, 0.0)) * spacing + jitter[:, 0] * spacing
    gy = j * spacing * math.sqrt(3) / 2 + jitter[:, 1] * spacing
    c = np.stack([cx + gx * ca - gy * sa, cy + gx * sa + gy * ca], axis=1)
    keep = points_in_polygon(c, poly)
    for h in holes:
        keep[keep] = ~points_in_polygon(c[keep], h)
    keep[keep] = ~(ring_distances(c[keep], rings) < MARGIN * spacing)
    points = [tuple(q) for q in c[keep].tolist()]
    if not points:
        c = np.array([(rng.uniform(lo[0], hi[0]), rng.uniform(lo[1], hi[1])) for _ in range(300)])
        keep = points_in_polygon(c, poly)
        for h in holes:
            keep[keep] = ~points_in_polygon(c[keep], h)
        depth = np.full(len(c), -math.inf)
        depth[keep] = ring_distances(c[keep], rings)
        # The first of the deepest, as a scan keeping only a deeper one did.
        if depth.max() > DEEPEST:
            points.append(tuple(c[int(np.argmax(depth))].tolist()))
    return points


def split_long_edges(bm, spacing, smallest=0.0):
    """Cut every edge longer than 1.5 spacings into pieces no longer than a
    spacing, in both faces it borders, so the mesh stays closed and no
    boundary stretch fans into long thin triangles."""
    by_cuts = {}
    from .depth_lod import threshold
    for e in bm.edges:
        if threshold(smallest, [v.co for v in e.verts])>spacing:
            continue
        n = int(e.calc_length() / spacing)
        if e.calc_length() > 1.5 * spacing and n >= 1:
            by_cuts.setdefault(n, []).append(e)
    for n, edges in by_cuts.items():
        bmesh.ops.subdivide_edges(bm, edges=edges, cuts=n, use_grid_fill=False)
    return sum(len(v) for v in by_cuts.values())


def crumple(src, rng, smallest=0.0):
    """A copy of `src` whose visible planes are retriangulated into tilted
    sub-facets; returns (bmesh, stats dict). A plane whose sub-facets would
    be finer than `smallest` keeps its face."""
    bm = src.copy()
    stats = {"planes": 0, "rebuilt": 0, "points": 0, "skipped": 0, "area": 0.0, "skipped_area": 0.0}
    stats["split"] = split_long_edges(bm, SPACING, smallest)
    bm.normal_update()
    jobs = []
    from .depth_lod import FACE_BAND, threshold
    band = bm.faces.layers.int.get(FACE_BAND) if callable(smallest) else None
    for region in plane_regions(bm,band):
        area = sum(f.calc_area() for f in region)
        stats["area"] += area
        if area < MIN_AREA:
            continue
        stats["planes"] += 1
        loops = boundary_loops(region)
        if loops is None:
            stats["skipped"] += 1
            stats["skipped_area"] += area
            continue
        normal = sum((f.normal * f.calc_area() for f in region), Vector()).normalized()
        jobs.append((region, loops, area, normal))

    # The planes made again (old faces, new faces' corners), the old faces
    # they drop and the triangles of existing corners they make.
    remade, gone, claimed = [], set(), set()
    for region, loops, area, normal in jobs:
        origin = sum((v.co for lp in loops for v in lp), Vector()) / sum(len(lp) for lp in loops)
        u = normal.orthogonal().normalized()
        w = normal.cross(u).normalized()

        def project(lp):
            return [((v.co - origin).dot(u), (v.co - origin).dot(w)) for v in lp]

        def signed_area(poly):
            return sum(poly[i - 1][0] * poly[i][1] - poly[i][0] * poly[i - 1][1] for i in range(len(poly)))

        # The outer loop encloses the most area; make it CCW in (u, w) so
        # u x w = normal and the new faces face outward.
        polys = [project(lp) for lp in loops]
        order = sorted(range(len(loops)), key=lambda i: -abs(signed_area(polys[i])))
        loops, polys = [loops[i] for i in order], [polys[i] for i in order]
        if signed_area(polys[0]) < 0:
            loops, polys = [lp[::-1] for lp in loops], [pl[::-1] for pl in polys]
        poly, holes = polys[0], polys[1:]
        loop = [v for lp in loops for v in lp]
        spacing = max(min(SPACING_MIN, SPACING), min(SPACING, 0.5 * math.sqrt(area)))
        if spacing < threshold(smallest, [v.co for lp in loops for v in lp]):
            stats["skipped"] += 1
            stats["skipped_area"] += area
            continue
        points = grid_points(poly, holes, spacing, rng)
        if not points:
            stats["skipped"] += 1
            stats["skipped_area"] += area
            continue
        boundary = [Vector(p) for pl in polys for p in pl]
        coords = boundary + [Vector(p) for p in points]
        rings, at = [], 0
        for pl in polys:
            rings.append(list(range(at, at + len(pl))))
            at += len(pl)
        verts2d, _, faces2d, orig_verts, _, _ = delaunay_2d_cdt(coords, [], rings, 1, 1e-7)
        if holes:
            def centroid(face):
                return (sum(verts2d[i].x for i in face) / len(face), sum(verts2d[i].y for i in face) / len(face))
            centres = [centroid(f) for f in faces2d]
            holed = np.logical_or.reduce([points_in_polygon(centres, h) for h in holes])
            faces2d = [f for f, out in zip(faces2d, holed) if not out]
        if not faces2d:
            stats["skipped"] += 1
            stats["skipped_area"] += area
            continue
        # Each point onto the plane's own faces, then stepped in or out: a
        # plane is faces within PLANE_ANGLE of each other, and the plane
        # through its boundary stood up to 24 mm off a fold of them, outside
        # the bake's cage, so the sub-facets there never reached the map
        # (Terrace.007: 7 % of the rock, 2026-11-13).
        starts = np.cumsum([0] + [len(f.verts) for f in region[:-1]])
        surface = BVHTree.FromPolygons([v.co for f in region for v in f.verts],
                                       [range(at, at + len(f.verts)) for at, f in zip(starts, region)])
        new_pts = {}
        for i, p in enumerate(points):
            tilt = math.radians(rng.uniform(*TILT))
            depth = rng.choice((-1.0, 1.0)) * 0.5 * spacing * math.tan(tilt)
            on = surface.find_nearest(origin + u * p[0] + w * p[1])[0]
            new_pts[len(boundary) + i] = on + normal * min(depth, PROUD_MAX)
        # A boundary that crosses itself once projected (a zigzag of
        # sub-millimetre dissolve slivers) makes the CDT invent crossing
        # vertices (no source) or triangles a neighbour already owns; such a
        # plane is left as it is.
        in_region = set(region)
        verts, ok = [], True
        for srcs in orig_verts:
            if not srcs:
                ok = False
                break
            s = srcs[0]
            verts.append(loop[s] if s < len(boundary) else new_pts[s])
        new_faces, keys, patch_keys = [], set(), set()
        if ok:
            for face in faces2d:
                vs = [verts[i] for i in face]
                corner_key = frozenset(map(id, vs))
                if len(corner_key) < 3:
                    continue
                # Merged CDT sources can map distinct output triangles to
                # the same corners, including newly inserted points. Reject
                # the patch before deleting its original faces.
                if corner_key in patch_keys:
                    ok = False
                    break
                patch_keys.add(corner_key)
                existing = [v for v in vs if isinstance(v, bmesh.types.BMVert)]
                if len(existing) == 3:
                    # As if every plane before were already made again: its
                    # old faces are gone and the triangles it made are there.
                    key = frozenset(existing)
                    # Welding the detail copy can leave coincident source
                    # triangles. faces.get finds only one; another owner
                    # outside this patch would survive its deletion.
                    owners = (f for f in existing[0].link_faces
                              if len(f.verts) == 3 and all(v in f.verts for v in existing[1:]))
                    if any(f not in in_region and f not in gone for f in owners) or key in claimed:
                        ok = False
                        break
                    keys.add(key)
                new_faces.append(vs)
        if not ok or not new_faces:
            stats["skipped"] += 1
            stats["skipped_area"] += area
            continue
        gone |= in_region
        claimed |= keys
        remade.append((region, new_faces))
        stats["rebuilt"] += 1
        stats["points"] += len(points)
    # Every plane goes in one delete: each delete walks the whole mesh, and
    # one a plane held Cube's crumple for 455 s (3813 planes of 523 k faces,
    # 2026-10-08). FACES_ONLY: a boundary corner on an open edge belongs to
    # its plane's faces alone and the plane is made again on it (FACES freed
    # it, and the export died on a pinched Terrace, 2026-10-04); what is
    # still loose after is dropped below.
    bmesh.ops.delete(bm, geom=[f for region, _ in remade for f in region], context="FACES_ONLY")
    for _, new_faces in remade:
        created = {}
        for vs in new_faces:
            bm.faces.new([v if isinstance(v, bmesh.types.BMVert) else created.setdefault(id(v), bm.verts.new(v)) for v in vs])
    bmesh.ops.delete(bm, geom=[e for e in bm.edges if not e.link_faces], context="EDGES")
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    bm.normal_update()
    return bm, stats


# ===================================================================== chips
def power_size(rng):
    a = SIZE_POWER
    u = rng.random()
    lo, hi = SIZE_MIN ** -a, SIZE_MAX ** -a
    return (lo + u * (hi - lo)) ** (-1 / a)


def smoothstep(e0, e1, x):
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3 - 2 * t)


def inside(bvh, pt):
    loc, normal, _, _ = bvh.find_nearest(pt)
    return loc is not None and (pt - loc).dot(normal) < 0


def add_hull(bm, pts):
    """Add the convex hull of `pts` to `bm` as one closed piece."""
    one = bmesh.new()
    for q in pts:
        one.verts.new(q)
    hull = bmesh.ops.convex_hull(one, input=one.verts)
    loose = {g for g in hull["geom_interior"] + hull["geom_unused"] if isinstance(g, bmesh.types.BMVert)}
    bmesh.ops.delete(one, geom=list(loose), context="VERTS")
    index = {}
    for v in one.verts:
        index[v] = bm.verts.new(v.co)
    for f in one.faces:
        bm.faces.new([index[v] for v in f.verts])
    one.free()


def cutter(bm, bvh, valleys, p, n, d, a1, a2, wide, h):
    """One flake: the part of the rock above BOTH of two planes through the
    chip's deepest point (p - n h), each tipped along the crease so it comes
    back out of the rock at one end (a1 toward +d, a2 toward -d), so the chip
    closes at both ends with no walls. The cutter is a box clipped by the two
    planes, as a convex hull. Returns the cutter as half-spaces, rows
    (nx, ny, nz, c) with n.x <= c inside it (the box's six faces and the two
    planes), and its corners: what native.detail_bake cuts with, exact where
    planes taken back off the hull's faces were not (a sliver face's normal
    is noise). Returns None, adding nothing, when it would reach into another
    part of the rock or into a valley."""
    b = n.cross(d).normalized()
    deep = p - n * h
    n1 = (n - d * (h / a1)).normalized()
    n2 = (n + d * (h / a2)).normalized()
    W = wide * 1.6 + h
    L = max(a1, a2) * 1.3
    H = h + max(a1, a2)
    pts = [deep + d * x + b * y + n * z for x in (-L, L) for y in (-W, W) for z in (-h * 0.5, H)]
    planes = [(n1, n1.dot(deep)), (n2, n2.dot(deep))]
    for nn, c in planes:
        out = [q for q in pts if nn.dot(q) >= c - 1e-9]
        for i, q1 in enumerate(pts):
            for q2 in pts[i + 1:]:
                d1, d2 = nn.dot(q1) - c, nn.dot(q2) - c
                if (d1 < 0) != (d2 < 0):
                    out.append(q1.lerp(q2, d1 / (d1 - d2)))
        pts = out
    pts = [q for q in pts if all(nn.dot(q) >= c - 1e-6 for nn, c in planes)]
    probes = [q for q in pts if n.dot(q - p) > 0]
    if len(pts) < 4 or any(inside(bvh, q) for q in probes):
        return None
    for q, _, _ in valleys.find_range(deep, math.hypot(L, W, H)):
        r = q - deep
        if (all(nn.dot(q) > c + 1e-5 for nn, c in planes)
                and abs(r.dot(d)) < L and abs(r.dot(b)) < W and -h * 0.5 < r.dot(n) < H):
            return None
    add_hull(bm, pts)
    half_spaces = [(*axis, axis.dot(deep) + reach) for axis, reach in
                   ((d, L), (-d, L), (b, W), (-b, W), (n, H), (-n, h * 0.5))]
    half_spaces += [(*(-nn), -c) for nn, c in planes]
    return half_spaces, [q[:] for q in pts]


def valley_points(bm, step=0.01):
    """Points every `step` m along every concave crease folding in by more
    than VALLEY degrees, in a KD tree."""
    pts = []
    for e in bm.edges:
        if e.is_manifold and math.degrees(e.calc_face_angle_signed(0)) < -VALLEY:
            v0, v1 = e.verts[0].co, e.verts[1].co
            k = max(1, int(e.calc_length() / step))
            pts.extend(v0.lerp(v1, i / k) for i in range(k + 1))
    tree = KDTree(len(pts))
    for i, q in enumerate(pts):
        tree.insert(q, i)
    tree.balance()
    return tree


def build_cutters(rock_bm, rng, smallest=0.0):
    """Chips on the convex creases, as one bmesh of closed cutters. Each chip
    keeps its ends on its crease, never reaches a concave crease, and never
    overlaps a chip from another crease (a deeper chip in a shallower one
    digs a pocket). Returns (cutters, placed, rejected, each placed cutter's
    half-spaces and corners as `cutter` returns them)."""
    rock_bm.edges.index_update()
    bvh = BVHTree.FromBMesh(rock_bm)
    valleys = valley_points(rock_bm)
    cut = bmesh.new()
    count = rejected = 0
    shapes = []
    # The chips placed so far, (point, reach, crease), in a grid of PLACED_CELL
    # cells: a new chip is tested only against those whose cells its reach
    # and the largest reach placed can span, the same test as against all of
    # them (169 M pairs and 40 s of a cold river export, 2026-11-13).
    placed = {}
    widest = [0.0]

    def clashes(p, reach, crease):
        span = reach + widest[0]
        lo = [math.floor((p[k] - span) / PLACED_CELL) for k in range(3)]
        hi = [math.floor((p[k] + span) / PLACED_CELL) for k in range(3)]
        for cx in range(lo[0], hi[0] + 1):
            for cy in range(lo[1], hi[1] + 1):
                for cz in range(lo[2], hi[2] + 1):
                    for q, r, i in placed.get((cx, cy, cz), ()):
                        if i != crease and (p - q).length < reach + r:
                            return True
        return False

    def place(p, reach, crease):
        key = tuple(math.floor(p[k] / PLACED_CELL) for k in range(3))
        placed.setdefault(key, []).append((p, reach, crease))
        widest[0] = max(widest[0], reach)
    for e in rock_bm.edges:
        if not e.is_manifold:
            continue
        ang = math.degrees(e.calc_face_angle_signed(0))
        weight = smoothstep(CREASE_MIN, CREASE_FULL, ang)
        if weight <= 0 or ang > FIN:
            continue
        length = e.calc_length()
        f1, f2 = e.link_faces
        cap = FACE_CAP * min(math.sqrt(f1.calc_area()), math.sqrt(f2.calc_area()))
        v0, v1 = e.verts[0].co, e.verts[1].co
        d = (v1 - v0).normalized()
        phi = math.radians(ang)
        lo = min(0.5, max(BIAS_MIN, math.radians(MIN_BITE) / phi))
        expected = length * DENSITY * weight
        for _ in range(int(expected) + (1 if rng.random() < expected % 1 else 0)):
            s = min(power_size(rng), cap * 2)
            if s > length or s < SIZE_MIN * 0.7:
                continue
            x0 = rng.uniform(0, length - s)
            a2 = s * rng.uniform(0.25, 0.75)
            a1 = s - a2
            p = v0 + d * (x0 + a2)
            # Biased toward one face: a plane near the bisector is a bevel
            # and reads as rounding, not as a flake knocked off.
            t = rng.uniform(lo, max(lo, BIAS_MAX))
            if rng.random() < 0.5:
                t = 1 - t
            n = f1.normal.slerp(f2.normal, t).normalized()
            theta = min(t, 1 - t) * phi
            wide = s * rng.uniform(*WIDE)
            from .depth_lod import threshold
            if wide < threshold(smallest, [p], max(a1,a2,wide)):
                continue  # blurred away where the rock stands
            h = wide * math.sin(theta)
            reach = max(a1, a2, wide)
            if clashes(p, reach, e.index):
                rejected += 1
                continue
            shape = cutter(cut, bvh, valleys, p, n, d, a1, a2, wide, h)
            if shape is not None:
                place(p, reach, e.index)
                shapes.append(shape)
                count += 1
            else:
                rejected += 1
    return cut, count, rejected, shapes


def loose_parts(bm):
    """One bmesh per connected piece of `bm`."""
    bm.faces.index_update()
    parts, seen = [], set()
    for f in bm.faces:
        if f.index in seen:
            continue
        group, stack = [], [f]
        while stack:
            g = stack.pop()
            if g.index in seen:
                continue
            seen.add(g.index)
            group.append(g)
            stack.extend(h for e in g.edges for h in e.link_faces)
        one = bmesh.new()
        index = {}
        for g in group:
            for v in g.verts:
                if v not in index:
                    index[v] = one.verts.new(v.co)
            one.faces.new([index[v] for v in g.verts])
        parts.append(one)
    return parts


def mesh_object(name, bm, coll):
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    ob = bpy.data.objects.new(name, me)
    coll.objects.link(ob)
    return ob


def subtract(bm, cutter_bm, coll, name):
    """`bm` minus every cutter, each its own object (joined, overlapping
    cutters made a self-intersecting mesh and the solver left fragments
    standing in the chips), with the manifold boolean solver. Returns the
    result as an object in `coll` (its temporaries removed)."""
    cutters = bpy.data.collections.new(f"{name} cutters")
    parts = loose_parts(cutter_bm)
    for i, part in enumerate(parts):
        mesh_object(f"{name} cutter {i}", part, cutters)
        part.free()
    ob = mesh_object(name, bm, coll)
    if parts:
        mod = ob.modifiers.new(name, "BOOLEAN")
        mod.operation = "DIFFERENCE"
        mod.solver = "MANIFOLD"
        mod.operand_type = "COLLECTION"
        mod.collection = cutters
        coll.children.link(cutters)
        dg = bpy.context.evaluated_depsgraph_get()
        me = bpy.data.meshes.new_from_object(ob.evaluated_get(dg))
        coll.children.unlink(cutters)
        ob.modifiers.clear()
        old = ob.data
        ob.data = me
        bpy.data.meshes.remove(old)
    for c in list(cutters.objects):
        me = c.data
        bpy.data.objects.remove(c)
        bpy.data.meshes.remove(me)
    bpy.data.collections.remove(cutters)
    return ob


# ===================================================================== build
def build(mesh, seed, coll, name="detail", smallest=0.0):
    """The detail high poly of `mesh` (a Mesh, in its own local space): the
    sub-facets, then the chips cut into them along the ORIGINAL creases,
    none narrower than `smallest` (metres: the depth of field's blur there,
    formations/render.py `detail_blur`).
    Returns (object linked in `coll`, a one-line report). The caller sets
    its transform and removes it after the bake."""
    t0 = time.time()
    low = bmesh.new()
    low.from_mesh(mesh)
    # A rock that came in through glTF is split at every face; the chips
    # need creases, so weld the bake source (the shipped mesh is untouched).
    bmesh.ops.remove_doubles(low, verts=low.verts, dist=1e-5)
    low.normal_update()
    cut, placed, rejected, _ = build_cutters(low, random.Random(seed), smallest)
    crumpled, stats = crumple(low, random.Random(seed + 3000), smallest)
    high = subtract(crumpled, cut, coll, name)
    for poly in high.data.polygons:
        poly.use_smooth = False
    crumpled.free()
    cut.free()
    low.free()
    flat = 100 * stats["skipped_area"] / max(stats["area"], 1e-9)
    report = (f"{stats['rebuilt']} of {stats['planes']} planes into {stats['points']} sub-facet points "
              f"({flat:.0f}% of the surface left flat), {placed} chips ({rejected} rejected), "
              f"{len(high.data.polygons)} faces, {time.time() - t0:.1f}s")
    return high, report


def normal_maps(target, straight, matrix, seed, uv_name, sides, map_of_slot, smallest=0.0, geometry=None):
    """The detail normal maps of the rock `target` (the Mesh the export bakes
    onto: its unwrap `uv_name` over len(`sides`) square maps, a face's map
    `map_of_slot(material_index)`) without building the high poly: the same
    crumpled rock and cutters `build` makes from `straight` (the rock before
    the unwrap, in the same local space), and each texel's normal found by
    native.detail_bake (tools/blender/native/src/detail_bake.cpp), which casts
    Blender's selected-to-active rays from CAGE out at the crumpled rock less
    the cutters, as solid geometry. `matrix` is the rock's world matrix.

    Against the boolean and Cycles bake it replaces (2026-11-13): Terrace.007
    99.86 % of texels within 2/255 and 0.06 % over 16/255, along chip edges
    and where the boolean left a degenerate cutter out; 0.23 s against 6.1 s,
    and no boolean (427 s of a cold river export). Returns (one RGBA float
    array a map, side x side x 4, rows from the bottom; the texels a ray
    found the high poly at; a one-line report).

    `geometry`, when given, is `detail_geometry`'s for the same `straight`,
    `matrix`, `seed` and `smallest`, made elsewhere (a bake worker of the
    scene export makes it once for all of a rock's maps)."""
    import native
    t0 = time.time()
    if geometry is None:
        geometry = detail_geometry(straight, matrix, seed, smallest)
    hco, htri, cutters = geometry["hco"], geometry["htri"], geometry["cutters"]
    stats, placed, rejected = geometry["stats"], geometry["placed"], geometry["rejected"]
    m = np.array(matrix, dtype=np.float64)
    # The low poly as Blender's bake reads it.
    me = target
    me.calc_loop_triangles()
    me.calc_tangents(uvmap=uv_name)
    nl, nt = len(me.loops), len(me.loop_triangles)

    def get(seq, attr, count, width, dtype=np.float64):
        out = np.empty(count * width, dtype=dtype)
        seq.foreach_get(attr, out)
        return out.reshape(count, width) if width > 1 else out

    tri_loops = get(me.loop_triangles, "loops", nt, 3, np.int32)
    tri_face = get(me.loop_triangles, "polygon_index", nt, 1, np.int32)
    slot = get(me.polygons, "material_index", len(me.polygons), 1, np.int32)
    smooth = get(me.polygons, "use_smooth", len(me.polygons), 1, bool)
    face_normal = get(me.polygons, "normal", len(me.polygons), 3)
    corner_normal = get(me.corner_normals, "vector", nl, 3)
    # A face the export held smooth over its own normal (scene_export.py
    # `hold_flat_normals`) is baked as the flat face it is: its rays and its
    # frame along that normal, not along vertex normals that tilt at its edges.
    held_attr = me.attributes.get("bake.held_flat")
    if held_attr is not None:
        held = get(held_attr.data, "value", len(me.polygons), 1, bool)
        starts = get(me.polygons, "loop_start", len(me.polygons), 1, np.int32)
        face_normal = np.where(held[:, None], corner_normal[starts], face_normal)
        smooth = smooth & ~held
    low_data = dict(
        tri_loops=tri_loops, loop_vert=get(me.loops, "vertex_index", nl, 1, np.int32),
        co=get(me.vertices, "co", len(me.vertices), 3), vert_normal=get(me.vertex_normals, "vector", len(me.vertices), 3),
        tri_smooth=smooth[tri_face], tri_normal=face_normal[tri_face],
        loop_normal=corner_normal, loop_tangent=get(me.loops, "tangent", nl, 3),
        loop_sign=get(me.loops, "bitangent_sign", nl, 1), loop_uv=get(me.uv_layers[uv_name].data, "uv", nl, 2),
        tri_map=np.array([map_of_slot(s) for s in range(max(len(me.materials), 1))], dtype=np.int32)[slot[tri_face]],
        matrix=m)
    me.free_tangents()
    maps, texels = native.detail_bake(low_data, (hco, htri), cutters, sides, CAGE, RAY_DISTANCE)
    flat = 100 * stats["skipped_area"] / max(stats["area"], 1e-9)
    report = (f"{stats['rebuilt']} of {stats['planes']} planes into {stats['points']} sub-facet points "
              f"({flat:.0f}% of the surface left flat), {placed} chips ({rejected} rejected), "
              f"{texels} texels met, {geometry['seconds'] + time.time() - t0:.1f}s")
    return maps, texels, report


def detail_geometry(straight, matrix, seed, smallest=0.0):
    """What `normal_maps` casts its rays at, made from the rock's `straight`
    mesh: the crumpled rock in the world (`hco`, `htri`) and the chip
    cutters' half-spaces (`cutters`), with what the report says of them.
    Plain arrays and numbers, so it can be saved (`save_geometry`) and the
    rays cast in another process."""
    t0 = time.time()
    low = bmesh.new()
    low.from_mesh(straight)
    bmesh.ops.remove_doubles(low, verts=low.verts, dist=1e-5)
    low.normal_update()
    _, placed, rejected, shapes = build_cutters(low, random.Random(seed), smallest)
    crumpled, stats = crumple(low, random.Random(seed + 3000), smallest)
    low.free()
    m = np.array(matrix, dtype=np.float64)
    a, t = m[:3, :3], m[:3, 3]
    # The crumpled rock in the world, wound as its normals face.
    tris = np.array([[l.vert.co[:] for l in tri] for tri in crumpled.calc_loop_triangles()], dtype=np.float64)
    crumpled.free()
    hco = tris.reshape(-1, 3) @ a.T + t
    htri = np.arange(len(hco), dtype=np.int32).reshape(-1, 3)
    if np.linalg.det(a) < 0:
        htri = np.ascontiguousarray(htri[:, ::-1])
    # Each cutter's half-spaces n.x <= c to the world: (A^-T n).y <= c + (A^-T n).t.
    inv_t = np.linalg.inv(a).T
    cutters = []
    for half_spaces, corners in shapes:
        hs = np.array(half_spaces, dtype=np.float64)
        nw = hs[:, :3] @ inv_t.T
        cw = hs[:, 3] + nw @ t
        length = np.linalg.norm(nw, axis=1)
        pts = np.array(corners, dtype=np.float64) @ a.T + t
        cutters.append((np.column_stack([nw / length[:, None], cw / length]), (pts.min(axis=0), pts.max(axis=0))))
    return {"hco": hco, "htri": htri, "cutters": cutters, "stats": stats, "placed": placed, "rejected": rejected,
            "seconds": time.time() - t0}


def save_geometry(path, geometry):
    """`detail_geometry`'s result to `path` (an .npz), whole or not at all."""
    cutters = geometry["cutters"]
    arrays = {"hco": geometry["hco"], "htri": geometry["htri"],
              "cut_count": np.array([len(hs) for hs, _box in cutters], dtype=np.int64),
              "cut_planes": (np.concatenate([hs for hs, _box in cutters]) if cutters else np.zeros((0, 4))),
              "cut_boxes": np.array([np.concatenate(box) for _hs, box in cutters], dtype=np.float64).reshape(-1, 6)}
    meta = {k: geometry[k] for k in ("stats", "placed", "rejected", "seconds")}
    tmp = path + ".partial.npz"
    np.savez(tmp, meta=np.array(json.dumps(meta)), **arrays)
    os.replace(tmp, path)


def load_geometry(path):
    """`save_geometry`'s file as `detail_geometry` returned it."""
    with np.load(path) as f:
        meta = json.loads(str(f["meta"]))
        counts, planes, boxes = f["cut_count"], f["cut_planes"], f["cut_boxes"]
        starts = np.concatenate([[0], np.cumsum(counts)])
        cutters = [(planes[starts[i]:starts[i + 1]], (boxes[i, :3], boxes[i, 3:])) for i in range(len(counts))]
        return {"hco": f["hco"], "htri": f["htri"], "cutters": cutters, **meta}
