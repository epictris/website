"""Faceted's flat base keeps a guide's holes open (a cave roof).

The base is cut at the guide's floor and the cut capped. Capped loop by loop
(`holes_fill`), the rim of each hole through the guide was a loop of its own
and was closed at the floor: Tris's roof, a guide of genus 6, built genus 0
(2026-12-02).

    blender -b --factory-startup --python-exit-code 1 -P tools/blender/test_faceted_holes.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import bmesh
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from formations import faceted

HOLES = [(-1.5, 0.0), (1.5, 0.5)]


def euler(me):
    return len(me.vertices) - len(me.edges) + len(me.polygons)


bpy.ops.wm.read_factory_settings(use_empty=True)
# A 6 x 6 slab from z -1 to 1 with two square holes through it, as the
# rounding leaves a guide: carried on below the floor (z 0) the cut is at.
bm = bmesh.new()
bmesh.ops.create_cube(bm, size=1)
bmesh.ops.scale(bm, vec=(6, 6, 2), verts=bm.verts)
me = bpy.data.meshes.new("slab")
bm.to_mesh(me)
bm.free()
ob = bpy.data.objects.new("slab", me)
bpy.context.scene.collection.objects.link(ob)
for x, y in HOLES:
    cm = bpy.data.meshes.new("cutter")
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1)
    bmesh.ops.scale(bm, vec=(1.4, 1.4, 4), verts=bm.verts)
    bmesh.ops.translate(bm, vec=(x, y, 0), verts=bm.verts)
    bm.to_mesh(cm)
    bm.free()
    cutter = bpy.data.objects.new("cutter", cm)
    bpy.context.scene.collection.objects.link(cutter)
    mod = ob.modifiers.new("hole", "BOOLEAN")
    mod.operation, mod.object, mod.solver = "DIFFERENCE", cutter, "EXACT"
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.modifier_apply(modifier=mod.name)
    bpy.data.objects.remove(cutter)
# Genus 2: V - E + F = 2 - 2g.
assert euler(me) == -2, euler(me)

faceted.flat_base(ob, 0.0)
assert euler(ob.data) == -2, f"the base closed the holes: genus {(2 - euler(ob.data)) // 2}, not 2"

bm = bmesh.new()
bm.from_mesh(ob.data)
assert not any(e.is_boundary for e in bm.edges), "the cut is left open"
assert all(e.is_manifold for e in bm.edges), "the cap is not manifold"
assert abs(min(v.co.z for v in bm.verts)) < 1e-6, "nothing is left below the floor"
cap = [f for f in bm.faces if all(abs(v.co.z) < 1e-6 for v in f.verts)]
assert cap and all(f.normal.z < -0.99 for f in cap), "the cap faces down"
# The slab's upper metre, less the two holes through it: 36 - 2 x 1.4 x 1.4.
assert abs(bm.calc_volume() - (36 - 2 * 1.96)) < 1e-4, bm.calc_volume()
bm.free()
bvh = BVHTree.FromObject(ob, bpy.context.evaluated_depsgraph_get())
for x, y in HOLES:
    hit = bvh.ray_cast(Vector((x, y, -5)), Vector((0, 0, 1)))
    assert hit[0] is None, f"the hole at {(x, y)} is capped at z {hit[0].z:.3f}"
print("FACETED_HOLES_OK: the flat base keeps the guide's holes open", flush=True)
