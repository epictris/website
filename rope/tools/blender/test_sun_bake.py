"""Blender --background --factory-startup --python this_file.

sun_bake.py's parts: the shelter mask, the fog's extinction law, the sun lamp
as bright as three's, the lit air's light against the textbook, and the sun in the
air under a hole in a roof.
"""
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import bpy
import numpy as np

import sun_bake

bpy.ops.wm.read_factory_settings(use_empty=True)


# THE MASK: behind the outline and the front, 1; outside either, 0; half on
# the outline itself, eased over SHELTER_EDGE.
square = [[0, 0], [10, 0], [10, 10], [0, 10]]
shelters = [{"outline": square, "front": 2.0}]
pts = np.array([[5, 5, 0], [5, 5, 3], [-3, 5, 0], [0, 5, 0], [5, 5, 2.0], [5, 5, 2 - 2 * sun_bake.SHELTER_EDGE]])
m = sun_bake.shelter_mask(pts, shelters)
assert m[0] == 1 and m[1] == 0 and m[2] == 0, m
assert abs(m[3] - 0.5) < 1e-9 and abs(m[4] - 0.5) < 1e-9 and m[5] == 1, m
# A concave outline: the notch is outside.
notched = [[0, 0], [10, 0], [10, 10], [6, 10], [6, 4], [4, 4], [4, 10], [0, 10]]
assert sun_bake.shelter_mask(np.array([[5, 8, 0], [2, 8, 0]]), [{"outline": notched, "front": 2}]).tolist() == [0, 1]
print("SUN_MASK_OK behind the outline 1, outside 0, half on the edge, concave notches outside")


# THE AIR: a region's sigma inside, eased in over its falloff from its edge
# (fogRegions.ts `edgeWeight`), the larger of two overlapping; and a ray
# through a uniform slab keeps exp(-sigma L).
region = {"x": 0, "y": 0, "rot": 0, "hw": 10, "hh": 10, "circle": False, "falloff": 2, "sigma": 0.1}
s = sun_bake.fog_sigma(np.array([[0, 0, 0], [9, 0, 5], [10, 0, 0], [11, 0, 0]]), [region])
assert abs(s[0] - .1) < 1e-12 and abs(s[1] - .1 * sun_bake.smoothstep(0, 2, 1)) < 1e-12 and s[2] == 0 and s[3] == 0, s
other = dict(region, sigma=0.3, hw=1, hh=1, falloff=0)
assert abs(sun_bake.fog_sigma(np.array([[0, 0, 0]]), [region, other])[0] - .3) < 1e-12
# Straight up from the middle: 10 m of full air, then the falloff's 2 m at
# the eased weight (its integral is half the falloff).
t = sun_bake.fog_transmittance(np.array([[0.0, 0.0, 0.0]]), [0, 1, 0], [region], step=0.01)[0]
want = math.exp(-.1 * (8 + 1))
assert abs(t - want) < 1e-4, (t, want)
# ...and ends at its `end` (from its `depth` behind the play plane).
slab_r = dict(region, begin=-2.0, end=-6.0)
s_slab = sun_bake.fog_sigma(np.array([[0, 0, -4], [0, 0, -7], [0, 0, -1]]), [slab_r])
assert abs(s_slab[0] - .1) < 1e-12 and s_slab[1] == 0 and s_slab[2] == 0, s_slab
# A rectangle's falloff edge by edge (left, right, top, bottom; the level's
# y down): the weakest edge's ease, and with every edge alike the old weight.
edged = dict(region, edges=[6.0, 2.0, 0.0, 2.0])
alike = dict(region, edges=[2.0, 2.0, 2.0, 2.0])
probe = np.array([[-8.5, 0, 0], [9.0, 0, 0], [0, 9.99, 0], [3, -9.5, 0], [-9.7, 3, 0]])
assert np.array_equal(sun_bake.fog_sigma(probe, [alike]), sun_bake.fog_sigma(probe, [region])), "edges alike"
s_edged = sun_bake.fog_sigma(probe, [edged])
assert abs(s_edged[0] - .1 * sun_bake.smoothstep(0, 6, 1.5)) < 1e-12 and abs(s_edged[1] - .1 * sun_bake.smoothstep(0, 2, 1)) < 1e-12, s_edged
# A region's air begins at its `begin` (z, from its `start`): behind it the
# region's sigma, in front of it none.
begun = dict(region, begin=-2.0)
s_begun = sun_bake.fog_sigma(np.array([[0, 0, -3], [0, 0, -1], [0, 0, 5]]), [begun])
assert abs(s_begun[0] - .1) < 1e-12 and s_begun[1] == 0 and s_begun[2] == 0, s_begun
print(f"SUN_FOG_OK sigma eased over the falloff, overlaps take the larger, straight up keeps {t:.4f} (exp {want:.4f})")


# THE LAMP, in Cycles: a sun of 1 straight down on a white plane bakes 1 / pi
# (irradiance over pi, as three's directional light of intensity 1 puts 1 on
# a face square to it). The air is not Cycles' (sun_bake.py "THE AIR IS NOT
# CYCLES'"): a bake ray starting inside a volume never sees it.
def plane_under_sun():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 64
    scene.cycles.use_adaptive_sampling = False
    world = bpy.data.worlds.new("black")
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0
    scene.world = world
    bpy.ops.mesh.primitive_plane_add(size=0.2)
    plane = bpy.context.active_object
    mat = bpy.data.materials.new("white")
    nt = mat.node_tree
    nt.nodes["Principled BSDF"].inputs["Base Color"].default_value = (1, 1, 1, 1)
    image = bpy.data.images.new("lit", 8, 8, float_buffer=True)
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = image
    nt.nodes.active = tex
    plane.data.materials.append(mat)
    lamp = sun_bake.add_sun({"direction": [0, -1, 0], "color": [1, 1, 1], "intensity": 1})
    assert lamp.get("game_baked_sun")
    bpy.context.view_layer.objects.active = plane
    plane.select_set(True)
    bpy.ops.object.bake(type="DIFFUSE", pass_filter={"DIRECT", "INDIRECT"}, target="IMAGE_TEXTURES", margin=0)
    px = np.array(image.pixels[:]).reshape(8, 8, 4)
    return float(px[2:6, 2:6, 0].mean())


bare = plane_under_sun()
assert abs(bare * np.pi - 1) < .02, f"a sun of 1 baked {bare:.4f}, not 1/pi"
print(f"SUN_CYCLES_OK a sun of 1 bakes {bare * np.pi:.4f} / pi")


# THE LIT AIR'S LIGHT, against the textbook: a face looking straight down
# into a slab of air D deep, every metre of it lit alike (v = 1) with
# extinction sigma, takes, per unit of the sun, single scattering's
# E = 2 pi * integral over mu of mu (1 - exp(-sigma D / mu)) / (4 pi) d mu.
# Over many points, as the random turns make each one noisy; and through the
# lattice's nine SH coefficients (`AirLight`), within the projection's error.
bpy.ops.wm.read_factory_settings(use_empty=True)
from mathutils.bvhtree import BVHTree
nothing = BVHTree.FromPolygons([(1e6, 1e6, 1e6), (1e6 + 1, 1e6, 1e6), (1e6, 1e6 + 1, 1e6)], [(0, 1, 2)])
sigma, depth = 0.3, 4.0
slab = {"min": [-60, -depth, -60], "max": [60, 0, 60], "size": [121, 21, 121], "values": np.ones(121 * 21 * 121)}
# The slab's air alone: the level's y is down, so three's -4..0 is its 0..4.
uniform = [{"x": 0, "y": depth / 2, "rot": 0, "hw": 1000, "hh": depth / 2, "circle": False, "falloff": 0, "sigma": sigma}]
slab_air = sun_bake.AirVolume(slab, uniform)
mus = np.linspace(1e-5, 1, 20001)
want = 2 * np.pi * np.trapezoid(mus * (1 - np.exp(-sigma * depth / mus)) / (4 * np.pi), mus)
rng = np.random.default_rng(3)
points = np.column_stack((rng.uniform(-5, 5, 400), np.zeros(400), rng.uniform(-5, 5, 400)))
down = np.array([[0.0, -1.0, 0.0]])
e, inside = sun_bake.air_irradiance(points, down, nothing, slab_air, sun_bake.position_seeds(points))
assert abs(e.mean() / want - 1) < 0.03, (e.mean(), want)
assert inside.max() == 0
light = sun_bake.AirLight(nothing, slab_air, [0, 1, 0], uniform, 0.5, lambda *_: None)
# Texels on the slab's top looking down: a half cell out along the normal is
# 0.25 m into the air, whose light differs from the top's by the slab's 0.25 m less.
at, through = light.at(points[:50] + [0, -0.01, 0], np.repeat(down, 50, axis=0))
mid = 2 * np.pi * np.trapezoid(mus * (np.exp(-sigma * 0.26 / mus) - np.exp(-sigma * depth / mus)) / (4 * np.pi), mus)
assert 0.85 * mid < at.mean() < 1.1 * want, (at.mean(), mid, want)
# Straight up out of the slab, 1 cm deep in it: that centimetre's share
# (the lattice blends between corners 0.5 m apart, on a curve this flat).
assert np.allclose(through, math.exp(-sigma * 0.01), atol=1e-3), through[:4]
# A face a metre ABOVE the lit slab, in fog that is not lit (outside the
# shafts' box): the slab's light reaches it through that metre (the near
# march counts the air from the face, not from the box).
foggy = [dict(uniform[0], y=(depth - 1) / 2, hh=(depth + 1) / 2)]
over = sun_bake.AirVolume(slab, foggy)
above = points + [0, 1.0, 0]
e_above, _ = sun_bake.air_irradiance(above, down, nothing, over, sun_bake.position_seeds(above))
want_above = 2 * np.pi * np.trapezoid(mus * np.exp(-sigma / mus) * (1 - np.exp(-sigma * depth / mus)) / (4 * np.pi), mus)
# 5%: the grid's top node stands for its cell, 0.1 m of which is over the
# slab's top, nearer the face than the textbook's sharp top (about +3%).
assert abs(e_above.mean() / want_above - 1) < 0.05, (e_above.mean(), want_above)
# A texel under a roof thinner than the lattice, the lit air over the roof
# (and the roof wider than it): the corners past the roof are not blended
# in, so none of its light reaches under the roof.
roof_tree = BVHTree.FromPolygons([tuple(sun_bake.to_blender(c)) for c in ([-200, 0.8, -200], [200, 0.8, -200], [200, 0.8, 200], [-200, 0.8, 200])], [(0, 1, 2, 3)])
lit_over = {"min": [-60, 0.85, -60], "max": [60, 4.85, 60], "size": [121, 21, 121], "values": np.ones(121 * 21 * 121)}
roofed = sun_bake.AirLight(roof_tree, sun_bake.AirVolume(lit_over, [dict(uniform[0], y=-2.85, hh=2.0)]), [0, 1, 0], [], 0.5, lambda *_: None)
under, _ = roofed.at(points[:20] * [1, 0, 1] + [0, 0.79, 0], np.repeat(down, 20, axis=0))
assert under.max() < 1e-6, under.max()
print(f"SUN_AIR_FOG_OK a face 1 m over the lit slab in unlit fog takes {e_above.mean():.4f} (textbook {want_above:.4f}); "
      f"under a roof between it and the lit air, {under.max():.1g}")
print(f"SUN_AIR_OK a face over {depth} m of lit air takes {e.mean():.4f} of the sun (textbook {want:.4f}); "
      f"through the lattice {at.mean():.4f}")


# THE SHAFT: a closed box room with a 1 m hole in its roof, behind a shelter
# that covers it, the sun straight down. The air below the hole carries the
# sun, less the lower it is (the fog); the air beside it none; and outside
# the shelter's outline none, whatever it sees.
bpy.ops.wm.read_factory_settings(use_empty=True)
import bmesh
bm = bmesh.new()
# A roof slab (three's y 6 .. 6.5) over x -5..5, z -5..1 with a hole at
# x -0.5..0.5, z -2.5..-1.5: four boxes round the hole.
def box(x0, x1, y0, y1, z0, z1):
    lo, hi = sun_bake.to_blender([x0, y0, z0]), sun_bake.to_blender([x1, y1, z1])
    a, b = np.minimum(lo, hi), np.maximum(lo, hi)
    bmesh.ops.create_cube(bm, size=1, matrix=__import__("mathutils").Matrix.LocRotScale(
        tuple((a + b) / 2), None, tuple(b - a)))
box(-5, -0.5, 6, 6.5, -5, 1)
box(0.5, 5, 6, 6.5, -5, 1)
box(-0.5, 0.5, 6, 6.5, -5, -2.5)
box(-0.5, 0.5, 6, 6.5, -1.5, 1)
mesh = bpy.data.meshes.new("roof")
bm.to_mesh(mesh)
bm.free()
roof = bpy.data.objects.new("roof", mesh)
bpy.context.scene.collection.objects.link(roof)
tree = sun_bake.occluder_tree([roof])
shelter = [{"outline": [[-5, -1], [3, -1], [3, 8], [-5, 8]], "front": 2.0}]
# The room's air: three's y -0.25 .. 6.25 (the level's y is down), so the
# sun is in air only once it is through the roof.
fog = [{"x": 0, "y": -3, "rot": 0, "hw": 50, "hh": 3.25, "circle": False, "falloff": 0, "sigma": 0.2}]
# The last two: in open air past the roof, outside the shelter, and outside
# every fog region (the room's air reaches y 6.25 only).
pts = np.array([[0, 5, -2], [0, 1, -2], [2, 3, -2], [0, 3, -4], [4, 3, -2], [7, 3, -2], [0, 8, -2]])
v = sun_bake.sun_light(pts, tree, [0, 1, 0], fog)
assert v[0] > v[1] > 0, v
assert abs(v[1] / v[0] - math.exp(-0.2 * 4)) < 0.02, (v[1] / v[0], math.exp(-0.8))
assert v[2] == 0 and v[3] == 0 and v[4] == 0, v
# Sunlit air carries the sun whether a shelter covers it or not (a grotto's
# roof holes), but only in a fog region's air.
assert abs(v[5] - math.exp(-0.2 * 3.25)) < 0.02 and v[6] == 0, v
# Where the sun is baked on the rock: the air behind the shelter that sees
# the sun, fog or none - under the hole, and nowhere with the outline moved
# off the room.
sb = sun_bake.sheltered_sunlit_box(tree, [0, 1, 0], shelter, np.array([-4.5, 0, -4.5]), np.array([2.5, 5.5, 0.5]))
assert sb is not None and sb[0][0] <= 0 <= sb[1][0] and sb[0][2] <= -2 <= sb[1][2] and sb[1][0] - sb[0][0] < 3, sb
assert sun_bake.sheltered_sunlit_box(tree, [0, 1, 0], [{"outline": [[20, -1], [30, -1], [30, 8], [20, 8]], "front": 2.0}],
                                     np.array([-4.5, 0, -4.5]), np.array([2.5, 5.5, 0.5])) is None
vol = sun_bake.shaft_volume(tree, [0, 1, 0], fog, np.array([-4.5, 0, -4.5]), np.array([2.5, 5.5, 0.5]), 0.25, 200_000, print)
assert vol is not None
lo, hi = np.array(vol["min"]), np.array(vol["max"])
assert lo[0] < -0.5 and hi[0] > 0.5 and lo[2] < -2.5 and hi[2] > -1.5 and hi[0] - lo[0] < 4, (lo, hi)
# The lit air lights the room's floor beside the shaft (it sees the shaft
# but not the sun), and a lattice corner inside the roof slab lends nothing.
room_air = sun_bake.AirVolume(vol, fog)
light = sun_bake.AirLight(tree, room_air, [0, 1, 0], fog, 0.5, lambda *_: None)
floor = np.array([[1.5, 0.0, -2.0], [3.0, 0.0, -2.0], [-4.0, 0.0, -4.0]])
up = np.tile([0.0, 1.0, 0.0], (3, 1))
glow, through = light.at(floor, up)
assert glow[0] > glow[1] > 0 and glow[2] > 0, glow
# The sun left at the floor: 6.25 m of the room's air above it.
assert np.allclose(through, math.exp(-0.2 * 6.25), rtol=0.02), through
# Against the sum over every lit cell of the grid, each seen past the rock
# and dimmed by the air between (what the far samples estimate), from a
# point 3 m beside the shaft, all of whose lit air is past AIR_NEAR.
x = np.array([3.0, 0.0, -2.0])
cells = room_air.nodes[room_air.lit]
gap = cells - x
dist = np.linalg.norm(gap, axis=1)
toward = gap / dist[:, None]
hit, _ = sun_bake.rock_hits(tree, np.repeat(x[None], len(cells), 0), toward, dist)
want = np.sum(room_air.source.ravel()[room_air.lit] * np.prod(room_air.cell) * ~np.isfinite(hit)
              * sun_bake.air_between(np.repeat(x[None], len(cells), 0), cells, fog) * np.maximum(toward[:, 1], 0) / dist ** 2)
got = np.mean([sun_bake.air_irradiance(x[None], up[:1], tree, room_air, np.array([20 + i], np.uint64))[0][0, 0] for i in range(8)])
assert abs(got / want - 1) < 0.05, (got, want)
roof = np.array([[2.0, 6.25, -3.0]])
_, inside = sun_bake.air_irradiance(roof, up[:1], tree, room_air, np.array([6], np.uint64))
assert inside[0] > sun_bake.INSIDE_BACKFACE_SHARE, inside
print(f"SUN_ROOM_AIR_OK 3 m beside the shaft the far samples give {got:.6f} (the sum over the lit cells {want:.6f}); "
      f"through the lattice the floor 1.5 m beside the shaft takes {glow[0]:.4f} of the sun from the air, "
      f"3 m beside {glow[1]:.4f}, in the far corner {glow[2]:.4f}; the air above lets {through[0]:.3f} of the sun through")
print(f"SUN_SHAFT_OK under the hole the air keeps {v[0]:.3f} at 1 m and {v[1]:.3f} at 5 m down "
      f"({v[1] / v[0]:.3f}, exp {math.exp(-0.8):.3f}); beside it, none; in open air outside the shelter {v[5]:.3f} "
      f"(exp {math.exp(-0.65):.3f}); outside every fog region, none")


# THE TEXELS' PLACES (emission_bake.py `bake_positions`): a plane at (3, 4, 5)
# bakes its world position per texel at the bake's own 32 adaptive samples,
# where Cycles would otherwise sum the pass over them (99, 133, 160).
import emission_bake
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 32
scene.cycles.use_adaptive_sampling = True
bpy.ops.mesh.primitive_plane_add(size=2, location=(3, 4, 5))
plane = bpy.context.active_object
plane.data.uv_layers.new(name=emission_bake.UV)
mat = bpy.data.materials.new("m")
plane.data.materials.append(mat)
image = bpy.data.images.new("where", 8, 8, float_buffer=True)
image.generated_color = (0, 0, 0, 0)
emission_bake.target(mat, image)
emission_bake.bake_positions([plane], scene)
px = np.array(image.pixels[:]).reshape(8, 8, 4)
placed = px[px[:, :, 3] > .5][:, :3]
assert len(placed) and np.all(np.abs(placed - (3, 4, 5)).max(axis=0) < 1.01), placed[:3]
assert scene.cycles.samples == 32 and scene.cycles.use_adaptive_sampling
print(f"SUN_TEXELS_OK at 32 samples the texels sit at {placed.mean(axis=0).round(3).tolist()} (the plane: 3, 4, 5)")


# THE TEXELS' NORMALS (`bake_normals`, `world_normals`): a plane turned 30
# degrees about x and moved, at the bake's 32 adaptive samples, bakes its
# normal; in three's world it is Blender's (0, -sin 30, cos 30) as (x, z, -y).
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 32
scene.cycles.use_adaptive_sampling = True
bpy.ops.mesh.primitive_plane_add(size=2, location=(3, 4, 5), rotation=(math.radians(30), 0, 0))
plane = bpy.context.active_object
plane.data.uv_layers.new(name=emission_bake.UV)
mat = bpy.data.materials.new("m")
plane.data.materials.append(mat)
image = bpy.data.images.new("facing", 8, 8, float_buffer=True)
image.generated_color = (0, 0, 0, 0)
emission_bake.target(mat, image)
emission_bake.bake_normals([plane], scene)
px = np.array(image.pixels[:]).reshape(-1, 4)
n = emission_bake.world_normals(px[px[:, 3] > .5][:, :3])
want = np.array([0, math.cos(math.radians(30)), math.sin(math.radians(30))])
assert len(n) and np.abs(n - want).max() < 0.01, (n[:3], want)
print(f"SUN_NORMALS_OK at 32 samples the texels face {n.mean(axis=0).round(3).tolist()} (want {want.round(3).tolist()})")
