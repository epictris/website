"""A flat-shaded face is baked against the normal the exporter writes for it.

    blender -b --factory-startup --python-exit-code 1 --python tools/blender/test_flat_normals.py

The tangent-space NORMAL bake (and the native chip bake) takes a flat
triangle's own plane as its N, while the glTF exporter writes the corner
normals - a face's own normal, carried onto the pieces the texture-chunk cut
(`split_large_faces`) makes of it. On a bent n-gon cut into pieces the two
disagree on every piece, and a Faceted rock's baked tiers drew its facets as
wedges (docs/formations.md, "The bake"; Tris's back wall on `ball`,
2026-12-02). `scene_export.hold_flat_normals` shades each flat face smooth over
its corner normals before the cuts; this holds that every piece's bake frame
is then the face's normal, that smooth faces (even beside it) and authored
corner normals are untouched, and that the faces are marked for the chip bake.
"""
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import bpy
import numpy as np

from scene_export import hold_flat_normals
from surface_subdivision import split_large_faces

failures = []


def check(name, ok, detail):
    print(f"  {'PASS' if ok else 'FAIL'}  {name}: {detail}")
    if not ok:
        failures.append(name)


def bent_wall():
    """A 60 m wall of two bent faces sharing an edge, large enough for the
    texture-chunk cut to split them: a bent 12-gon (flat-shaded) and a bent
    quad (smooth-shaded, whose corner normals must come through untouched,
    the shared edge made sharp beside it)."""
    n = 12
    verts = [(30 * math.cos(math.pi * i / (n - 1)), 1.5 * (-1) ** i, 10 * math.sin(math.pi * i / (n - 1))) for i in range(n)]
    faces = [list(range(n))]
    # The quad hangs off the 12-gon's first edge (vertices 0 and 1).
    b = len(verts)
    verts += [(verts[0][0] + 20, 1.2, verts[0][2]), (verts[1][0] + 20, -1.0, verts[1][2])]
    faces.append([1, 0, b, b + 1])
    me = bpy.data.meshes.new("wall")
    me.from_pydata(verts, [], faces)
    me.update()
    me.polygons[0].use_smooth = False
    me.polygons[1].use_smooth = True
    ob = bpy.data.objects.new("wall", me)
    bpy.context.scene.collection.objects.link(ob)
    return ob, me


def bake_frame_normals(me):
    """The normal the tangent-space bake takes at each corner of each loop
    triangle: the corner's normal on a smooth face, the triangle's own plane on
    a flat one. Returns (polygon index, normal) per triangle corner."""
    corners = np.empty(len(me.loops) * 3, np.float32)
    me.corner_normals.foreach_get("vector", corners)
    corners = corners.reshape(-1, 3)
    me.calc_loop_triangles()
    out = []
    for tri in me.loop_triangles:
        smooth = me.polygons[tri.polygon_index].use_smooth
        for li in tri.loops:
            n = corners[li] if smooth else np.array(tri.normal)
            out.append((tri.polygon_index, n / np.linalg.norm(n)))
    return out


def worst_angle(me, polygons, reference):
    """The largest angle, degrees, between `reference` and the bake frame's
    normal at any corner of `polygons`."""
    r = np.asarray(reference, np.float64)
    return max(math.degrees(math.acos(min(1.0, abs(float(np.dot(n, r))))))
               for p, n in bake_frame_normals(me) if p in polygons)


def run(hold):
    """Hold (or not), cut, and measure the 12-gon's pieces. Each face is tagged
    with its index first; the cut copies face attributes to the pieces."""
    ob, me = bent_wall()
    flat_normal = np.array(me.polygons[0].normal)
    source = me.attributes.new("test.source", "INT", "FACE")
    source.data.foreach_set("value", np.arange(len(me.polygons), dtype=np.int32))
    held = hold_flat_normals(me) if hold else 0
    added = split_large_faces(me, ob)
    tags = np.empty(len(me.polygons), np.int32)
    me.attributes["test.source"].data.foreach_get("value", tags)
    pieces = {int(i) for i in np.flatnonzero(tags == 0)}
    marked = me.attributes.get("bake.held_flat")
    marks = np.zeros(len(me.polygons), bool)
    if marked is not None:
        marked.data.foreach_get("value", marks)
    worst = worst_angle(me, pieces, flat_normal)
    bpy.data.objects.remove(ob)
    return held, added, len(pieces), worst, bool(marks[list(pieces)].all()) and not marks[tags != 0].any()


held, added, pieces, worst, marked = run(hold=True)
check("the cut splits the bent wall", added > 0 and pieces > 1, f"{added} faces added, {pieces} pieces of the 12-gon")
check("one flat face is held", held == 1, f"{held} held")
check("every piece of the flat face is baked against its normal", worst < 0.5, f"worst corner {worst:.2f} deg off")
check("the flat face's pieces, and only they, are marked held for the chip bake", marked, f"marked {marked}")

# The smooth quad's corners: whatever they were, the hold leaves them alone.
ob, me = bent_wall()
before = np.empty(len(me.loops) * 3, np.float32)
me.corner_normals.foreach_get("vector", before)
hold_flat_normals(me)
after = np.empty(len(me.loops) * 3, np.float32)
me.corner_normals.foreach_get("vector", after)
quad = slice(12 * 3, 16 * 3)
drift = float(np.abs(before[quad] - after[quad]).max())
check("a smooth face keeps its corner normals", drift < 1e-3, f"largest change {drift:.2e}")
bpy.data.objects.remove(ob)

# Corner normals authored on a flat face (a library model's) are what the
# exporter writes; the hold keeps them rather than putting the face's back.
ob, me = bent_wall()
authored = np.tile(np.array([0.3, -0.2, 0.93]) / np.linalg.norm([0.3, -0.2, 0.93]), (len(me.loops), 1))
me.normals_split_custom_set(authored.tolist())
before = np.empty(len(me.loops) * 3, np.float32)
me.corner_normals.foreach_get("vector", before)
hold_flat_normals(me)
after = np.empty(len(me.loops) * 3, np.float32)
me.corner_normals.foreach_get("vector", after)
flat_loops = slice(0, 12 * 3)
drift = float(np.abs(before[flat_loops] - after[flat_loops]).max())
check("a flat face's authored corner normals are kept", drift < 2e-3, f"largest change {drift:.2e}")
bpy.data.objects.remove(ob)

# The detector sees the bug: without the hold the pieces take their own planes.
_, _, _, worst_unheld, _ = run(hold=False)
check("without the hold the pieces are baked against their own planes (the detector can see it)", worst_unheld > 2.0, f"worst corner {worst_unheld:.2f} deg off")

print(f"[flat normals] {'all passed' if not failures else str(len(failures)) + ' FAILED'}")
sys.exit(1 if failures else 0)
