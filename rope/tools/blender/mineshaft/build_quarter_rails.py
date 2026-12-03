"""Build left/right quarter-circle tracks using the mineshaft kit's surfaces.

blender -b -noaudio --factory-startup --python-exit-code 1 --python rope/tools/blender/mineshaft/build_quarter_rails.py

The quarter arc is one sleeper pitch long (centre radius 2 x 1.3 / pi, 0.83 m),
so its one sleeper sits at 45 degrees, 1.3 m along the centre line from the
nearest sleeper of a straight segment butted to either end. That sleeper is
broken away (broken_sleeper.py): every whole slat stays square to the play
plane or along it, so the slats the ball can grab are unambiguous.
+X is entry travel; left bends toward +Y.
"""
import math
import sys
from pathlib import Path

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from broken_sleeper import broken_sleeper
from edge_weathering import bake_object
from rail_profile import HALF_GAUGE, rail_geometry

ROOT = Path(__file__).resolve().parents[3]
MODELS = ROOT / 'assets-src/models'
PREVIEW = ROOT / 'assets-src/studies/mineshaft'
SPACING = 1.3
ANGLE = math.pi / 2
RADIUS = 2 * SPACING / math.pi
LENGTH = RADIUS * ANGLE
# The splinter pattern of each hand's broken sleeper, so the two differ.
VARIANT = {'left': 'b', 'right': 'c'}


def build(hand, sign):
    name = f'mine-rail-curve-90-{hand}'
    bpy.ops.wm.open_mainfile(filepath=str(MODELS / 'mine-rail-segment-bare.blend'))
    scene = bpy.context.scene
    kit = bpy.data.collections['mine-rail-segment-bare']
    kit.name = name
    kit.asset_data.description = (
        f'90 degree {hand} minecart track; {RADIUS:.3f} m centre radius, 1.14 m gauge, '
        'one broken-away sleeper at 45 degrees: chairs, clips and nails over torn oak. '
        f'Entry at origin along +X; exit at ({RADIUS:.3f}, {sign * RADIUS:.3f}, 0), '
        f'heading {sign * 90} degrees. Metres, Z up, -Y front.')

    def center(t):
        a = t * ANGLE
        return Vector((RADIUS * math.sin(a), sign * RADIUS * (1 - math.cos(a)), 0))

    def tangent(t):
        a = t * ANGLE
        return Vector((math.cos(a), sign * math.sin(a), 0))

    materials = [bpy.data.materials[n] for n in (
        'Track • aged warm iron', 'Track • burnished olive steel', 'Track • worn lip')]
    for ob in list(kit.objects):
        if ob.type == 'MESH':
            bpy.data.objects.remove(ob, do_unlink=True)
    rails = []
    for side in (-1, 1):
        verts, faces = rail_geometry(center, tangent, side, 0, 1,
                                     steps=64, bite_waves=9 * LENGTH / 4)
        mesh = bpy.data.meshes.new(f'{name} • continuous I section')
        mesh.from_pydata(verts, [], faces)
        mesh.update()
        ob = bpy.data.objects.new(f'Rail • {hand} • side {side:+d}', mesh)
        kit.objects.link(ob)
        for mat in materials:
            mesh.materials.append(mat)
        for face in mesh.polygons:
            face.material_index = 1 if face.normal.z > .6 else 0
        bevel = ob.modifiers.new('Worn rail lips', 'BEVEL')
        bevel.width, bevel.segments, bevel.material = .007, 1, 2
        rails.append(ob)
    bpy.context.view_layer.update()
    for ob in rails:
        bake_object(ob, 1024)

    # Both pieces are built across the X axis at the origin, as a sleeper of
    # the straight track, then turned onto the curve's midpoint together.
    for ob in broken_sleeper(kit, VARIANT[hand]):
        ob.location = center(.5)
        ob.rotation_euler.z = sign * ANGLE / 2
    bpy.context.view_layer.update()
    bake_object(kit.objects['Splintered sleeper remnants • two fastening seats'], 1024)

    for label, t in (('start', 0), ('end', 1)):
        socket = next(ob for ob in kit.objects if ob.name.startswith(f'socket.{label}'))
        socket.location = center(t)
        socket.rotation_euler.z = sign * t * ANGLE
    kit['snap_length_m'] = LENGTH
    kit['curve_radius_m'] = RADIUS
    kit['gauge_centres_m'] = HALF_GAUGE * 2
    kit['sleeper_spacing_m'] = SPACING
    kit['end_translation_m'] = list(center(1))
    kit['end_heading_degrees'] = sign * 90
    kit['turn'] = hand
    bpy.data.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(MODELS / f'{name}.blend'), compress=True)
    print('BUILT', name, flush=True)

    # Presentation is added after saving, so no lights or ground enter the model.
    world = bpy.data.worlds.new('Review slate world')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs[0].default_value = (.12, .15, .23, 1)
    world.node_tree.nodes['Background'].inputs[1].default_value = .65
    scene.world = world
    target = Vector((RADIUS * .9, sign * RADIUS * .1, .12))
    for offset, power, size in [((0, -3, 6), 1000, 5), ((-2, 4, 4), 700, 4)]:
        bpy.ops.object.light_add(type='AREA', location=target + Vector(offset))
        light = bpy.context.object
        light.data.energy, light.data.shape, light.data.size = power, 'DISK', size
        light.rotation_euler = (target - light.location).to_track_quat('-Z', 'Y').to_euler()
    bpy.ops.object.camera_add(location=target + Vector((0, -3, 5)))
    scene.camera = bpy.context.object
    scene.camera.rotation_euler = (target - scene.camera.location).to_track_quat('-Z', 'Y').to_euler()
    scene.camera.data.type = 'ORTHO'
    scene.camera.data.ortho_scale = 3.6
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 32
    scene.render.resolution_x, scene.render.resolution_y = 1200, 1000
    scene.render.resolution_percentage = 100
    scene.render.filepath = str(PREVIEW / f'{name}-overview.png')
    bpy.ops.render.render(write_still=True)


for hand, sign in (('left', 1), ('right', -1)):
    build(hand, sign)
