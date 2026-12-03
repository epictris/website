"""Build one single-sleeper variant: intact rails, retained chairs, torn stubs.

blender -b -noaudio --factory-startup --python-exit-code 1 --python rope/tools/blender/mineshaft/build_missing_sleepers.py
Append -- b or -- c for the alternate splinter patterns.
"""
import sys
from pathlib import Path

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from broken_sleeper import broken_sleeper
from edge_weathering import bake_object

ROOT = Path(__file__).resolve().parents[3]
VARIANT = sys.argv[sys.argv.index('--') + 1] if '--' in sys.argv[:-1] else 'a'
assert VARIANT in ('a', 'b', 'c'), 'Variant must be a, b or c'
NAME = f'mine-rail-missing-sleepers-{VARIANT}'
MODELS = ROOT / 'assets-src/models'
PREVIEW = ROOT / 'assets-src/studies/mineshaft'
bpy.ops.wm.open_mainfile(filepath=str(MODELS / 'mine-rail-segment-bare.blend'))
scene = bpy.context.scene
kit = bpy.data.collections['mine-rail-segment-bare']
kit.name = NAME
kit.asset_data.description = f'1.3 m intact rails with one missing sleeper: original iron chairs, clips and nails holding jagged oak remnants. Variant {VARIANT.upper()}.'
kit['sleeper_spacing_m'] = 1.3
kit['snap_length_m'] = 1.3
kit['end_translation_m'] = [1.3, 0.0, 0.0]
for rail in kit.objects:
    if rail.name.startswith('Rail •'):
        for vertex in rail.data.vertices:
            vertex.co.x *= .5
        rail.data.update()
    elif rail.name.startswith('socket.end'):
        rail.location.x = 1.3
_, ob = broken_sleeper(kit, VARIANT, .65)
bake_object(ob, 1024)
assert len([o for o in kit.objects if o.name.startswith('Rail •')]) == 2
bpy.ops.wm.save_as_mainfile(filepath=str(MODELS / f'{NAME}.blend'), compress=True)

# Presentation is created after saving so it cannot enter the model export.
world = bpy.data.worlds.new('Review slate world')
world.use_nodes = True
world.node_tree.nodes['Background'].inputs[0].default_value = (.12, .15, .23, 1)
world.node_tree.nodes['Background'].inputs[1].default_value = .65
scene.world = world
for loc, power, size in [((1, -3, 5), 650, 4), ((0, 3, 3), 450, 3)]:
    bpy.ops.object.light_add(type='AREA', location=loc)
    light = bpy.context.object
    light.data.energy, light.data.shape, light.data.size = power, 'DISK', size
    light.rotation_euler = (Vector((.65, 0, .1))-light.location).to_track_quat('-Z', 'Y').to_euler()
bpy.ops.object.camera_add()
scene.camera = bpy.context.object
scene.camera.data.type = 'ORTHO'
scene.camera.data.ortho_scale = 2.3
scene.render.engine = 'CYCLES'
scene.cycles.samples = 40
scene.render.resolution_x, scene.render.resolution_y = 1400, 850
scene.render.resolution_percentage = 100
for suffix, loc in [('overview', (1.95, -3.8, 3.3)), ('low-angle', (.65, -4, 2))]:
    scene.camera.location = loc
    scene.camera.rotation_euler = (Vector((.65, 0, .12))-scene.camera.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = str(PREVIEW / f'{NAME}-{suffix}.png')
    bpy.ops.render.render(write_still=True)
print('BUILT', NAME, flush=True)
