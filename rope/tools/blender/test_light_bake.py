"""Blender --background --factory-startup --python this_file.

light_bake.py's own parts: the glowing meshes simplified for the bake (what
is kept and what is not), and the rock cache's key (what moves it and what
does not).
"""
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import bpy
import numpy as np
from mathutils import Matrix, Vector

import emission_bake
import light_bake

bpy.ops.wm.read_factory_settings(use_empty=True)


def area(ob):
    me = ob.data
    a = np.empty(len(me.polygons))
    me.polygons.foreach_get("area", a)
    return float(a.sum())


def bounds(ob):
    return np.array([tuple(Vector(c)) for c in ob.bound_box])

# A dense glowing sphere, its emission on a material, painted and UV'd: cut
# to the budget, it keeps its material (so it still glows), its UVs and
# colours, its shape and near enough its area - its power.
bpy.ops.mesh.primitive_uv_sphere_add(segments=128, ring_count=64, radius=.5)
glow = bpy.context.active_object
glow.data.color_attributes.new("Color", "FLOAT_COLOR", "POINT")
mat = bpy.data.materials.new("glow")
bsdf = mat.node_tree.nodes["Principled BSDF"]
bsdf.inputs["Emission Color"].default_value = (0, .5, 1, 1)
bsdf.inputs["Emission Strength"].default_value = 2
glow.data.materials.append(mat)
glow.data.calc_loop_triangles()
dense = len(glow.data.loop_triangles)
was_area, was_bounds = area(glow), bounds(glow)
# ...and a small one under the budget, which is left as it is.
bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1)
small = bpy.context.active_object
small.data.materials.append(mat)
small_mesh = small.data

light_bake.simplify_emitters([glow, small], lambda *_: None, budget=2000)
glow.data.calc_loop_triangles()
kept = len(glow.data.loop_triangles)
assert dense > 10000 and kept <= 2000 * 1.05, (dense, kept)
assert emission_bake.emits(glow.data.materials[0]), "the simplified mesh no longer glows"
assert len(glow.data.uv_layers) and len(glow.data.color_attributes), "UVs or colours lost"
assert abs(area(glow) / was_area - 1) < .03, (area(glow), was_area)
assert np.abs(bounds(glow) - was_bounds).max() < .02, "the shape moved"
assert small.data == small_mesh, "a mesh under the budget was replaced"
print(f"LIGHT_BAKE_EMITTERS_OK {dense} triangles -> {kept}, area {area(glow) / was_area:.3f} of what it was")

# Its power is kept: a finely folded sheet whose emission follows its
# vertex paint (a mushroom's gills, bright ridges between dark troughs),
# which the decimation flattens and smears, has its emission strength scaled
# so that what it emits - area x paint x strength - is what it was.
bpy.ops.mesh.primitive_grid_add(x_subdivisions=200, y_subdivisions=200, size=1)
gills = bpy.context.active_object
co = np.empty(len(gills.data.vertices) * 3)
gills.data.vertices.foreach_get("co", co)
co = co.reshape(-1, 3)
# Folded both ways (folded one way only, 2000 triangles hold it exactly).
co[:, 2] = .01 * np.sin(co[:, 0] * 600) * np.sin(co[:, 1] * 600)
gills.data.vertices.foreach_set("co", co.ravel())
gills.data.update()
paint = gills.data.color_attributes.new("Color", "FLOAT_COLOR", "POINT")
ridges = np.where(co[:, 2] > .005, 1.0, .02)
paint.data.foreach_set("color", np.repeat(ridges, 4).astype(np.float32))
gmat = bpy.data.materials.new("gills")
gmat["emissionByVertexColor"] = True
gbsdf = gmat.node_tree.nodes["Principled BSDF"]
gbsdf.inputs["Emission Color"].default_value = (1, 1, 1, 1)
gbsdf.inputs["Emission Strength"].default_value = 2
gills.data.materials.append(gmat)
power_before = light_bake.emitted_power(gills)[0] * 2
light_bake.simplify_emitters([gills], lambda *_: None, budget=2000)
strength = next(n for n in gills.data.materials[0].node_tree.nodes if n.type == "BSDF_PRINCIPLED").inputs["Emission Strength"].default_value
power_after = light_bake.emitted_power(gills)[0] * strength
smeared = light_bake.emitted_power(gills)[0] * 2 / power_before
assert smeared < .9, f"the decimation lost too little ({smeared:.3f}) for the case to show anything"
assert abs(power_after / power_before - 1) < 1e-6, (power_after, power_before)
assert gmat.node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value == 2, "the shared material was changed"
print(f"LIGHT_BAKE_POWER_OK decimation alone kept {smeared:.3f} of the power; the strength makes it whole")


# The rock cache's key: a piece within LIGHTMAP_REACH of the rock changes it,
# one beyond does not, and neither does where a piece's file was unpacked.
def placed(name, x, piece):
    m = bpy.data.meshes.new(name)
    m.from_pydata([(0, 0, 0), (1, 0, 0), (0, 1, 0)], [], [(0, 1, 2)])
    o = bpy.data.objects.new(name, m)
    bpy.context.scene.collection.objects.link(o)
    o.matrix_world = Matrix.Translation((x, 0, 0))
    o["light_piece"] = piece
    return o

rock = placed("rock", 0, "rock")
rock["light_rock"] = "rock"
rock["light_side"] = 256
near = placed("near", 3, "near")
far = placed("far", 40, "far")
pieces = [
    {"id": "rock", "kind": "formation", "file": "/g/r", "matrix": [0] * 16, "glow": True, "glb": "/tmp/a.glb"},
    {"id": "near", "kind": "decoration", "file": "/g/n", "matrix": [0] * 16, "glow": True, "glb": "/tmp/b.glb"},
    {"id": "far", "kind": "decoration", "file": "/g/f", "matrix": [0] * 16, "glow": True, "glb": "/tmp/c.glb"},
]
settings = {"samples": 32, "map_scale": 4}
with tempfile.TemporaryDirectory() as root:
    def key(ps):
        return light_bake.RockCache(root, ps, [rock, near, far], settings).key(rock)
    base = key(pieces)
    moved_near = [dict(p, matrix=[1] + [0] * 15) if p["id"] == "near" else p for p in pieces]
    moved_far = [dict(p, matrix=[1] + [0] * 15) if p["id"] == "far" else p for p in pieces]
    unpacked_elsewhere = [dict(p, glb="/elsewhere.glb") for p in pieces]
    assert key(moved_near) != base
    assert key(moved_far) == base
    assert key(unpacked_elsewhere) == base
    assert light_bake.RockCache(root, pieces, [rock, near, far], {"samples": 256, "map_scale": 1}).key(rock) != base

    # An entry round-trips: a map with its range and side, and a dark rock.
    cache = light_bake.RockCache(root, pieces, [rock, near, far], settings)
    assert cache.get(rock) is None
    png = Path(root) / "src.png"
    png.write_bytes(b"png")
    cache.put(rock, png, 3.5, 256)
    hit = cache.get(rock)
    assert hit["range"] == 3.5 and hit["side"] == 256 and Path(hit["map"]).read_bytes() == b"png", hit
    dark = light_bake.RockCache(root, moved_near, [rock, near, far], settings)
    dark.put(rock)
    assert dark.get(rock) == {"map": None}
print("LIGHT_BAKE_CACHE_OK a near piece moves the key, a far one and an unpack path do not; entries round-trip")
