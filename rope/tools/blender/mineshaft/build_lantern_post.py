"""Build a 4 m braced timber lantern post, without the lantern.

blender -b -noaudio --factory-startup --python-exit-code 1 --python rope/tools/blender/mineshaft/build_lantern_post.py
Uses the mineshaft kit's actual timber and forged-iron authoring materials.
"""
from pathlib import Path
import random
import sys

import bpy
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parents[3]
MODELS = ROOT / 'assets-src/models'
OUT = ROOT / 'assets-src/studies/mineshaft'
NAME = 'mine-lantern-post'
HEIGHT = 4.0
OUT.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(Path(__file__).resolve().parent))
from edge_weathering import bake_object

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version = 0
scene = bpy.context.scene
scene.unit_settings.system = 'METRIC'
scene.unit_settings.scale_length = 1
rng = random.Random(1204)


def load_materials(filename, names):
    with bpy.data.libraries.load(str(MODELS / filename), link=False) as (src, dst):
        missing = set(names) - set(src.materials)
        if missing:
            raise RuntimeError(f'{filename}: missing materials {missing}')
        dst.materials = names
    return dst.materials


wood, edge, end = load_materials('mine-support.blend', [
    'Timber • smoked ochre 0', 'Timber • scraped honey edges',
    'Timber • cut end rings'])
iron, ironedge = load_materials('mine-wooden-crane.blend', [
    'Iron • charcoal forged bands', 'Iron • worn warm edges'])
kit = bpy.data.collections.new(NAME)
scene.collection.children.link(kit)
kit.asset_mark()
kit.asset_data.description = '4 m painted oak post with cantilever, knee brace, stepped foot and forged bands. No lantern. Ground pivot; metres, Z up, -Y front.'
kit['height_m'] = HEIGHT
kit['pivot'] = 'Ground directly beneath upright'


def put(obj, name):
    obj.name = name
    for col in list(obj.users_collection):
        col.objects.unlink(obj)
    kit.objects.link(obj)
    return obj


def timber(name, a, b, width, depth):
    """Hewn chamfered section with longitudinal grain and separate cut ends."""
    a, b = Vector(a), Vector(b)
    length = (b-a).length
    bevel = min(width, depth)*.105
    cross = [(-width/2+bevel,-depth/2), (width/2-bevel,-depth/2),
             (width/2,-depth/2+bevel), (width/2,depth/2-bevel),
             (width/2-bevel,depth/2), (-width/2+bevel,depth/2),
             (-width/2,depth/2-bevel), (-width/2,-depth/2+bevel)]
    stations = [0,.23,.55,.81,1]
    verts = []
    for t in stations:
        wobble = 1+rng.uniform(-.025,.025)
        for y,z in cross:
            verts.append((t*length,y*wobble,z*wobble))
    faces, indices = [], []
    for k in range(len(stations)-1):
        for j in range(8):
            faces.append((k*8+j,k*8+(j+1)%8,(k+1)*8+(j+1)%8,(k+1)*8+j))
            indices.append(j % 2)
    faces.extend([tuple(reversed(range(8))),tuple(32+j for j in range(8))])
    indices.extend([2,2])
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    kit.objects.link(obj)
    for mat in [wood,edge,end]:
        mesh.materials.append(mat)
    for poly, index in zip(mesh.polygons, indices):
        poly.material_index = index
    paint = mesh.attributes.new('paint_coords','FLOAT_VECTOR','POINT')
    ends = mesh.attributes.new('end_coords','FLOAT_VECTOR','POINT')
    seed = mesh.attributes.new('sleeper_seed','FLOAT','POINT')
    variation = rng.uniform(0,4)
    for i,(x,y,z) in enumerate(verts):
        paint.data[i].vector = (x-length/2,y*.35/width,z*.35/depth)
        ends.data[i].vector = (x-length/2,y*.35/width,(z/depth+.5)*.13)
        seed.data[i].value = variation
    obj.location = a
    obj.rotation_mode = 'QUATERNION'
    obj.rotation_quaternion = (b-a).to_track_quat('X','Z')
    obj['material_source'] = 'mine-support.blend / original Timber authoring materials'
    return obj


def metal(name, location, size, bevel=.008):
    bpy.ops.mesh.primitive_cube_add(size=1, location=location)
    obj = put(bpy.context.object, name)
    obj.dimensions = size
    bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
    obj.data.materials.append(iron)
    obj.data.materials.append(ironedge)
    mod = obj.modifiers.new('Rubbed forged edges','BEVEL')
    mod.width = bevel
    mod.segments = 1
    mod.material = 1
    bpy.ops.object.modifier_apply(modifier=mod.name)
    return obj


def pin(x,y,z, radius=.033):
    side = -1 if y < 0 else 1
    a,b = Vector((x,y,z)),Vector((x,y+side*.025,z))
    bpy.ops.mesh.primitive_cylinder_add(vertices=10,radius=radius,depth=(b-a).length,location=(a+b)/2)
    obj = put(bpy.context.object,'Forged rivet')
    obj.rotation_mode = 'QUATERNION'
    obj.rotation_quaternion = (b-a).to_track_quat('Z','Y')
    obj.data.materials.append(ironedge)


# The head rises a little above the boom, as in the reference. The arm is
# horizontal in world space; its apparent downward slope comes from perspective.
timber('Tall hewn oak upright',(0,0,.24),(.045,0,HEIGHT),.34,.37)
timber('Cantilever oak arm',(-3.19,0,3.77),(.23,0,3.77),.31,.27)
timber('Diagonal knee brace',(-.08,0,2.59),(-.98,0,3.64),.16,.19)
# Three square steps, leaving a broad stable silhouette at the ground.
metal('Iron sole plate',(0,0,.045),(.77,.68,.09),.018)
timber('Broad oak foot',(-.335,0,.145),(.335,0,.145),.58,.15)
timber('Upper oak plinth',(-.26,0,.265),(.26,0,.265),.46,.11)
metal('Upright iron shoe front',(0,-.196,.405),(.40,.035,.23))
metal('Upright iron shoe rear',(0,.196,.405),(.40,.035,.23))
for x in [-.192,.192]:
    metal('Upright iron shoe return',(x,0,.405),(.035,.39,.23))

# A prominent low strap and narrow joinery plates at the head.
for z,height in [(1.48,.24),(3.75,.38)]:
    cx = .045*(z-.24)/(HEIGHT-.24)
    for y in [-.193,.193]:
        metal('Forged post strap' if z<2 else 'Head joint plate',(cx,y,z),(.36,.035,height))
        for zz in [z-height*.29,z+height*.29]:
            pin(cx,y+(-.019 if y<0 else .019),zz)
    if z<2:
        for x in [cx-.184,cx+.184]:
            metal('Strap side return',(x,0,z),(.032,.38,height))
for x,z in [(-.14,2.68),(-.89,3.55)]:
    for y in [-.101,.101]:
        pin(x,y,z,.027)
for y in [-.22,.22]:
    for x in [-.115,.115]:
        pin(x,y,.405,.026)

# An editor-only socket identifies where a separate lantern can hang.
socket = bpy.data.objects.new('socket.lantern', None)
kit.objects.link(socket)
socket.location = (-3.01,0,3.635)
socket.empty_display_type = 'ARROWS'
socket.empty_display_size = .12

bpy.context.view_layer.update()
points = [o.matrix_world @ v.co for o in kit.objects if o.type=='MESH' for v in o.data.vertices]
fit = Matrix.Diagonal((1,1,HEIGHT/max(p.z for p in points),1))
for obj in kit.objects:
    if obj.type=='MESH':
        world_matrix = obj.matrix_world.copy()
        obj.data.transform(world_matrix.inverted() @ fit @ world_matrix)
    else:
        obj.location = fit @ obj.location
points = [o.matrix_world @ v.co for o in kit.objects if o.type=='MESH' for v in o.data.vertices]
assert abs(max(p.z for p in points)-HEIGHT)<1e-5
assert abs(min(p.z for p in points))<1e-5
for obj in list(kit.objects):
    if obj.type=='MESH' and wood in list(obj.data.materials):
        bake_object(obj, 1024 if max(obj.dimensions)>1 else 512)
scene['asset_units'] = 'metres; Z up; -Y front'
scene['asset_height_m'] = HEIGHT
scene.world = None
bpy.data.libraries.write(str(MODELS/(NAME+'.blend')), {scene}, fake_user=False, compress=True)
print('SAVED',MODELS/(NAME+'.blend'),flush=True)

# Presentation scene lives separately; it never enters the game model.
guide = bpy.data.collections.new('guide.presentation')
scene.collection.children.link(guide)
def presentation(obj):
    for col in list(obj.users_collection):
        col.objects.unlink(obj)
    guide.objects.link(obj)
    return obj

floor_mat = bpy.data.materials.new('Review slate')
floor_mat.diffuse_color = (.045,.058,.068,1)
floor_mat.use_nodes = True
floor_mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = floor_mat.diffuse_color
floor_mat.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = .95
bpy.ops.mesh.primitive_plane_add(size=200,location=(0,0,-.005))
presentation(bpy.context.object).data.materials.append(floor_mat)
world = bpy.data.worlds.new('Soft cool studio')
world.use_nodes = True
world.node_tree.nodes['Background'].inputs[0].default_value = (.20,.25,.30,1)
world.node_tree.nodes['Background'].inputs[1].default_value = .45
scene.world = world
target = Vector((-1.25,0,2.05))
for loc,power,size,color in [((-3,-4,7),1100,4,(1,.90,.76)),((3,2,6),900,3,(.65,.80,1)),((1,-3,2),160,3,(.8,.87,1))]:
    bpy.ops.object.light_add(type='AREA',location=loc)
    obj = presentation(bpy.context.object)
    obj.data.energy=power; obj.data.shape='DISK'; obj.data.size=size; obj.data.color=color
    obj.rotation_euler=(target-obj.location).to_track_quat('-Z','Y').to_euler()
bpy.ops.object.camera_add(location=(6,-12,6.1))
cam = presentation(bpy.context.object)
cam.rotation_euler=(target-cam.location).to_track_quat('-Z','Y').to_euler()
cam.data.type='ORTHO'; cam.data.ortho_scale=5.2
scene.camera=cam
scene.render.engine='CYCLES'; scene.cycles.samples=32; scene.cycles.use_denoising=True
scene.render.threads_mode='FIXED'; scene.render.threads=12
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.render.resolution_x=1200; scene.render.resolution_y=1100; scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG'
scene.render.filepath=str(OUT/(NAME+'.png'))
bpy.ops.wm.save_as_mainfile(filepath=str(OUT/(NAME+'-review.blend')),compress=True)
bpy.ops.render.render(write_still=True)
print('BUILT',NAME,'height',HEIGHT,'m',flush=True)
