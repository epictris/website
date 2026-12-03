"""A sleeper broken away under intact rails: the iron chairs, clips and nails stay, and only
jagged oak shards remain beneath each chair.

Shared by build_missing_sleepers.py (a straight span missing its middle sleeper) and
build_quarter_rails.py (the curve's one diagonal sleeper), so a broken sleeper looks the same
wherever it is: nothing there reads as a whole slat to grab.
"""
import random
from pathlib import Path

import bmesh
import bpy

MODELS = Path(__file__).resolve().parents[3] / 'assets-src/models'
SEEDS = {'a': 271126, 'b': 271237, 'c': 271349}


def broken_sleeper(collection, variant, x=0.):
    """Link (fittings, shards) for one broken sleeper into `collection` and return them.

    The station is centred at local X = `x`, rails along X at Y = +-0.57, as an intact kit
    sleeper; place or turn both objects together. `variant` (a, b or c) picks the splinter
    pattern. The caller bakes the shards once they are placed."""
    assert variant in SEEDS, 'Variant must be a, b or c'
    with bpy.data.libraries.load(str(MODELS / 'mine-sleeper-a.blend'), link=False) as (src, dst):
        dst.objects = [n for n in src.objects if 'wood and fasteners' in n]
    fittings = dst.objects[0]
    collection.objects.link(fittings)
    # Delete the connected timber component, retaining original iron geometry,
    # bevels, material assignments and packed UV paint.
    bm = bmesh.new()
    bm.from_mesh(fittings.data)
    unvisited = set(bm.verts)
    removed = 0
    while unvisited:
        seed = unvisited.pop()
        component = {seed}
        pending = [seed]
        while pending:
            for edge in pending.pop().link_edges:
                for v in edge.verts:
                    if v in unvisited:
                        unvisited.remove(v)
                        component.add(v)
                        pending.append(v)
        if max(v.co.y for v in component) - min(v.co.y for v in component) > 1:
            bmesh.ops.delete(bm, geom=list(component), context='VERTS')
            removed += 1
    assert removed == 1, f'Expected one wooden sleeper, got {removed}'
    bm.to_mesh(fittings.data)
    bm.free()
    fittings.name = 'Retained chairs clips and nails • station 1'
    fittings.location.x = x

    wood = bpy.data.materials['Sleeper • broad painted oak']
    edge = bpy.data.materials['Sleeper • worn golden bevel']
    end = bpy.data.materials['Sleeper • split end timber']
    rng = random.Random(SEEDS[variant])
    strip_count = {'a': 3, 'b': 3, 'c': 4}[variant]
    verts, faces, indices = [], [], []
    # Independent narrow shards follow timber grain across Y. Random positions
    # along travel (X) leave open gaps between roots, exposing each iron chair.
    # Four independent distributions: the two edges of each of the two rails.
    # Each shard ends under its chair instead of crossing to the other edge.
    for side, edge_side in ((s, e) for s in (-1, 1) for e in (-1, 1)):
        y = side * .57
        positions = []
        for attempt in range(2000):
            if attempt % 50 == 0:
                positions = []
            candidate = rng.uniform(-.112, .112)
            if all(abs(candidate - previous) > .052 for previous in positions):
                positions.append(candidate)
            if len(positions) == strip_count:
                break
        assert len(positions) == strip_count, 'Could not space individual shards'
        for strip in range(strip_count):
            cx = x + positions[strip]
            half = rng.uniform(.009, .018)
            reach = {'a': (.205, .20), 'b': (.15, .17), 'c': (.245, .225)}[variant]
            tip = rng.uniform(.105, reach[0 if edge_side < 0 else 1])
            if variant == 'b' and strip == (0 if side < 0 else 1):
                tip += .075
            if variant == 'c' and strip == 2:
                tip = .11
            bottom = rng.uniform(.065, .10)
            top = .13
            # A buried root and one exposed broken tip. The opposite edge
            # gets its own independently scattered shards, not this root.
            sections = [(.025, half * .8, bottom, top),
                        (.065, half, bottom, top),
                        (.10, half, bottom + .004, top),
                        (tip, half * rng.uniform(.08, .70), bottom + rng.uniform(-.02, .01), bottom + .018)]
            offset = len(verts)
            for dy, width, low, high in sections:
                dy *= edge_side
                skew = rng.uniform(-.004, .004)
                verts.extend([(cx-width+skew, y+dy, low), (cx+width+skew, y+dy, low),
                              (cx+width+skew, y+dy, high), (cx-width+skew, y+dy, high)])
            faces.append(tuple(offset+j for j in (3, 2, 1, 0)))
            indices.append(2)
            for k in range(3):
                for j in range(4):
                    faces.append((offset+k*4+j, offset+k*4+(j+1)%4,
                                  offset+(k+1)*4+(j+1)%4, offset+(k+1)*4+j))
                    indices.append(1 if k != 1 and j == 2 else 0)
            faces.append(tuple(offset+12+j for j in range(4)))
            indices.append(2)
    mesh = bpy.data.meshes.new('Split oak fibres along original sleeper grain')
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    for mat in (wood, edge, end):
        mesh.materials.append(mat)
    for p, index in zip(mesh.polygons, indices):
        p.material_index = index
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(mesh)
    bm.free()
    coords = mesh.attributes.new('paint_coords', 'FLOAT_VECTOR', 'POINT')
    for v, a in zip(mesh.vertices, coords.data):
        a.vector = (v.co.y, v.co.x, v.co.z)
    shards = bpy.data.objects.new('Splintered sleeper remnants • two fastening seats', mesh)
    collection.objects.link(shards)
    return fittings, shards
