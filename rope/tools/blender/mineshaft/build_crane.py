"""Build the reference-led painted wooden crane and its independent sling platform.

blender -b -noaudio --factory-startup --python-exit-code 1 --python rope/tools/blender/mineshaft/build_crane.py
Metres, Z up, -Y front. Original geometry and packed, code-painted textures.
"""
from pathlib import Path
import math
import random
import sys
import json
import subprocess

import bpy
import numpy as np
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parents[3]
MODELS = ROOT / 'assets-src/models'
OUT = ROOT / 'assets-src/studies/mineshaft'
MODELS.mkdir(parents=True, exist_ok=True)
OUT.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version = 0
scene = bpy.context.scene
rng = random.Random(61203)
TAU = math.tau
# Match the 0.6 authoring-to-game scale used by the mineshaft track prefabs.
# Bake this into geometry: the new assets are placed at scale 1 in the editor.
MODEL_SCALE = .6
CRANE_HEIGHT_M = 3.0
PLATFORM_LENGTH_M = 2.1
PLATFORM_WIDTH_M = 2.1
# Preserve the hanging height and timber gauge when narrowing the deck.
PLATFORM_SCALE = 2.5 / 4.1
# Game depth (Z) is Blender Y.
PLATFORM_WIDTH_SCALE = PLATFORM_WIDTH_M / (1.82 * PLATFORM_SCALE)
PLATFORM_RIM_Y = .82 * PLATFORM_WIDTH_SCALE
scene.unit_settings.system = 'METRIC'
scene.unit_settings.scale_length = 1
sys.path.insert(0, str(Path(__file__).resolve().parent))
from edge_weathering import bake_object


def mat(name, color, texture=None, metallic=0, rough=.85):
    m = bpy.data.materials.new(name)
    m.diffuse_color = (*color,1)
    m.use_nodes = True
    p = m.node_tree.nodes.get('Principled BSDF')
    p.inputs['Base Color'].default_value = (*color,1)
    p.inputs['Roughness'].default_value = rough
    p.inputs['Metallic'].default_value = metallic
    p.inputs['Specular IOR Level'].default_value = .22
    if texture:
        tex = m.node_tree.nodes.new('ShaderNodeTexImage')
        tex.image = texture
        m.node_tree.links.new(tex.outputs['Color'], p.inputs['Base Color'])
    return m


# Use the actual authoring shaders retained in the kit's existing support.
# Their packed maps, low-contrast grain, end rings and convex wear stay identical.
with bpy.data.libraries.load(str(MODELS / 'mine-support.blend'), link=False) as (source, dest):
    wanted = ['Timber • smoked ochre 0', 'Timber • scraped honey edges',
              'Timber • cut end rings']
    missing = set(wanted) - set(source.materials)
    if missing:
        raise RuntimeError(f'Missing support authoring materials: {sorted(missing)}')
    dest.materials = wanted
wood, edgewood, endwood = dest.materials
darkwood = mat('Oak • worn recessed joints', (.10,.060,.025))
iron = mat('Iron • charcoal forged bands', (.075,.085,.087), metallic=.45, rough=.73)
ironedge = mat('Iron • worn warm edges', (.20,.18,.135), metallic=.55, rough=.62)
# Export the actual runtime fibre maps and lay constants, avoiding a second
# approximation of the game's rope material in Python.
rope_maps = OUT / 'rope-material'
subprocess.run(['bun', 'run', str(ROOT / 'scripts/export-rope-material.ts'),
                str(rope_maps)], cwd=ROOT, check=True)
rope_style = json.loads((rope_maps / 'material.json').read_text())
rope_color = bpy.data.images.load(str(rope_maps / 'color.png'), check_existing=True)
rope_color['generated_by'] = 'scripts/export-rope-material.ts'
rope_color.pack()
rope_normal = bpy.data.images.load(str(rope_maps / 'normal.png'), check_existing=True)
rope_normal['generated_by'] = 'scripts/export-rope-material.ts'
rope_normal.colorspace_settings.name = 'Non-Color'
rope_normal.pack()
rope_mat = mat('Manila • game rope fibres', (1, 1, 1), texture=rope_color,
               rough=rope_style['roughness'])
rope_shader = rope_mat.node_tree.nodes.get('Principled BSDF')
rope_shader.inputs['Specular IOR Level'].default_value = .5
normal_tex = rope_mat.node_tree.nodes.new('ShaderNodeTexImage')
normal_tex.image = rope_normal
normal_map = rope_mat.node_tree.nodes.new('ShaderNodeNormalMap')
rope_mat.node_tree.links.new(normal_tex.outputs['Color'], normal_map.inputs['Color'])
rope_mat.node_tree.links.new(normal_map.outputs['Normal'], rope_shader.inputs['Normal'])
kit = None


def collection(name):
    global kit
    kit = bpy.data.collections.new(name)
    scene.collection.children.link(kit)
    kit.asset_mark()
    return kit


def mesh(name, verts, faces, materials, indices=None, uv=None):
    data = bpy.data.meshes.new(name)
    data.from_pydata(verts, [], faces)
    data.update()
    o = bpy.data.objects.new(name, data)
    kit.objects.link(o)
    for m in materials:
        data.materials.append(m)
    if indices:
        for p, idx in zip(data.polygons, indices):
            p.material_index = idx
    if uv:
        layer = data.uv_layers.new(name='PaintUV')
        for poly, coords in zip(data.polygons, uv):
            for idx, co in zip(poly.loop_indices, coords):
                layer.data[idx].uv = co
    return o


def timber_coordinates(o, coordinates, width, depth):
    """The same board-local attributes used by build.py's timber, in metres."""
    paint = o.data.attributes.new('paint_coords', 'FLOAT_VECTOR', 'POINT')
    ends = o.data.attributes.new('end_coords', 'FLOAT_VECTOR', 'POINT')
    seed = o.data.attributes.new('sleeper_seed', 'FLOAT', 'POINT')
    variation = rng.uniform(0, 4)
    for i, (x, y, z) in enumerate(coordinates):
        paint.data[i].vector = (x*MODEL_SCALE, y*.35/width, z*.35/depth)
        ends.data[i].vector = (x*MODEL_SCALE, y*.35/width, (z/depth+.5)*.13)
        seed.data[i].value = variation
    o['timber_finish_source'] = 'mine-support.blend / original Timber authoring materials'


def beam(name, a, b, width, depth=None):
    """Slightly hewn octagonal timber; grain always follows the board length."""
    depth = depth or width
    a,b = Vector(a),Vector(b)
    length = (b-a).length
    q = (b-a).to_track_quat('X','Z')
    bevel = min(width,depth)*.13
    cross = [(-width/2+bevel,-depth/2), (width/2-bevel,-depth/2),
             (width/2,-depth/2+bevel), (width/2,depth/2-bevel),
             (width/2-bevel,depth/2), (-width/2+bevel,depth/2),
             (-width/2,depth/2-bevel),(-width/2,-depth/2+bevel)]
    verts=[]
    stations=[0,.18,.48,.77,1]
    for k,t in enumerate(stations):
        scale=1+rng.uniform(-.045,.045)
        shift=rng.uniform(-.012,.012)
        for y,z in cross:
            verts.append((t*length,y*scale+shift,z*scale+shift*.5))
    faces=[];indices=[];uv=[]
    phase=rng.uniform(0,.35)
    span=max(.55,length/(max(width,depth)*3))*rng.uniform(.90,1.10)
    for k in range(len(stations)-1):
        for j in range(8):
            faces.append((k*8+j,k*8+(j+1)%8,(k+1)*8+(j+1)%8,(k+1)*8+j))
            indices.append(2 if j%2 else 0)
            lo,hi=(.01,.07) if j%2 else (.02,.98)
            uv.append([(phase+stations[k]*span,lo),(phase+stations[k]*span,hi),
                       (phase+stations[k+1]*span,hi),(phase+stations[k+1]*span,lo)])
    for k,inds in [(0,tuple(reversed(range(8)))),(4,tuple(32+j for j in range(8)))]:
        faces.append(inds);indices.append(1)
        uv.append([(verts[i][1]/width+.5,verts[i][2]/depth+.5) for i in inds])
    o=mesh(name,verts,faces,[wood,endwood,edgewood],indices,uv)
    timber_coordinates(o, [(x-length/2,y,z) for x,y,z in verts], width, depth)
    o.location=a;o.rotation_mode='QUATERNION';o.rotation_quaternion=q
    return o


def solid(name,loc,size,material,bevel=.012):
    bpy.ops.mesh.primitive_cube_add(size=1,location=loc)
    o=bpy.context.object;o.name=name
    for c in list(o.users_collection):c.objects.unlink(o)
    kit.objects.link(o)
    o.dimensions=size
    bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
    o.data.materials.append(material)
    if bevel:
        o.data.materials.append(ironedge if material==iron else material)
        mod=o.modifiers.new('Worn corners','BEVEL');mod.width=bevel;mod.segments=1;mod.material=1
        bpy.ops.object.modifier_apply(modifier=mod.name)
    return o


def cylinder(name,a,b,radius,material,vertices=16):
    a,b=Vector(a),Vector(b)
    bpy.ops.mesh.primitive_cylinder_add(vertices=vertices,radius=radius,depth=(b-a).length,location=(a+b)/2)
    o=bpy.context.object;o.name=name
    for c in list(o.users_collection):c.objects.unlink(o)
    kit.objects.link(o);o.data.materials.append(material)
    o.rotation_mode='QUATERNION';o.rotation_quaternion=(b-a).to_track_quat('Z','Y')
    if material==wood:
        timber_coordinates(o, [(v.co.z,v.co.x,v.co.y) for v in o.data.vertices], radius*2,radius*2)
        o.data.materials.append(endwood)
        for p in o.data.polygons:
            if abs(p.normal.z)>.9:p.material_index=1
    return o


def bolt(x,y,z,r=.035):
    cylinder('Hand-forged round pin',(x,y+.016,z),(x,y-.025,z),r,ironedge,10)


def tube(name, points, radius, materials, sides=6, crowns=None, fibre_tile=None):
    points=[Vector(p) for p in points]
    verts=[];faces=[];uv=[];distances=[0.]
    previous=None
    for i,p in enumerate(points):
        tangent=(points[min(i+1,len(points)-1)]-points[max(0,i-1)]).normalized()
        if i: distances.append(distances[-1] + (p-points[i-1]).length)
        if crowns is not None:
            normal=(crowns[i]-tangent*crowns[i].dot(tangent)).normalized()
        elif previous is None:
            axis=Vector((0,1,0)) if abs(tangent.y)<.9 else Vector((1,0,0))
            normal=tangent.cross(axis).normalized()
        else:
            normal=(previous-tangent*previous.dot(tangent)).normalized()
        side=tangent.cross(normal).normalized();previous=normal
        for j in range(sides):
            verts.append(p+radius*(normal*math.cos(TAU*j/sides)+side*math.sin(TAU*j/sides)))
    for i in range(len(points)-1):
        for j in range(sides):
            faces.append((i*sides+j,i*sides+(j+1)%sides,(i+1)*sides+(j+1)%sides,(i+1)*sides+j))
            if fibre_tile:
                v0,v1=distances[i]/fibre_tile,distances[i+1]/fibre_tile
                uv.append([(j/sides,v0),((j+1)/sides,v0),((j+1)/sides,v1),(j/sides,v1)])
    faces.extend([tuple(reversed(range(sides))),tuple((len(points)-1)*sides+j for j in range(sides))])
    if fibre_tile:
        uv.extend([[(.5,.5)]*sides,[(.5,.5)]*sides])
    o=mesh(name,verts,faces,materials,uv=uv)
    for p in o.data.polygons:p.use_smooth=p.index < (len(points)-1)*sides
    return o


def rope(name, points, radius=.033):
    """Runtime rope proportions, crown-oriented UVs and shared fibre maps."""
    strand_radius = radius / (1 + rope_style['strandOffsetRatio'])
    offset = strand_radius * rope_style['strandOffsetRatio']
    lay = radius * rope_style['layRadiusRatio']
    path=[]
    for a,b in zip(points,points[1:]):
        a,b=Vector(a),Vector(b)
        n=max(1,math.ceil((b-a).length/(lay/24)))
        path.extend(a+(b-a)*i/n for i in range(n))
    path.append(Vector(points[-1]))
    frames=[];distance=0;normal=None
    for i,p in enumerate(path):
        t=(path[min(i+1,len(path)-1)]-path[max(0,i-1)]).normalized()
        if normal is None:
            normal=t.cross(Vector((0,1,0)) if abs(t.y)<.9 else Vector((1,0,0))).normalized()
        else:normal=(normal-t*normal.dot(t)).normalized()
        side=t.cross(normal).normalized()
        if i:distance+=(p-path[i-1]).length
        frames.append((normal.copy(),side,distance))
    for strand in range(3):
        centers=[];crowns=[]
        for p,(n,s,d) in zip(path,frames):
            ang=TAU*(d/lay+strand/3)
            crown=n*math.cos(ang)+s*math.sin(ang)
            centers.append(p+offset*crown)
            crowns.append(crown)
        tube(name+' / strand '+str(strand+1),centers,strand_radius,[rope_mat],
             sides=16,crowns=crowns,fibre_tile=strand_radius*rope_style['fibreTileRadiusRatio'])


def coil(name, center, radius, turns, rise, axis='Z', thickness=.029):
    x,y,z=center
    points=[]
    for i in range(math.ceil(turns*40)+1):
        t=i/math.ceil(turns*40);a=t*TAU*turns
        if axis=='Z':points.append((x+radius*math.cos(a),y+radius*math.sin(a),z+rise*(t-.5)))
        else:points.append((x+radius*math.cos(a),y+rise*(t-.5),z+radius*math.sin(a)))
    rope(name,points,thickness)


def ring(name, center, radius, thickness, material):
    x,y,z=center
    points=[(x+radius*math.cos(TAU*i/48),y,z+radius*math.sin(TAU*i/48)) for i in range(49)]
    return tube(name,points,thickness,[material],8)


def wheel(name,x,y,z,r,width):
    cylinder(name+' recessed rim',(x,y-width/2,z),(x,y+width/2,z),r,darkwood,32)
    # Individual radial wooden cheeks leave narrow dark seams between sectors.
    for side in [-1,1]:
        yy=y+side*(width/2+.006)
        for j in range(12):
            a,b=TAU*j/12+.014,TAU*(j+1)/12-.014
            coords=[(.075,a),(r-.018,a),(r-.018,b),(.075,b)]
            verts=[(x+rr*math.cos(t),yy,z+rr*math.sin(t)) for rr,t in coords]
            face=(0,1,2,3) if side==-1 else (3,2,1,0)
            tex=[(.15,.15),(.9,.15),(.9,.85),(.15,.85)]
            if side==1:tex=list(reversed(tex))
            o=mesh(name+' radial oak cheek',verts,[face],[wood],uv=[tex])
            mid=(a+b)/2
            coords=[((vx-x)*math.cos(mid)+(vz-z)*math.sin(mid),
                     -(vx-x)*math.sin(mid)+(vz-z)*math.cos(mid),vy-y)
                    for vx,vy,vz in verts]
            timber_coordinates(o,coords,r*.52,width)
    cylinder(name+' hub',(x,y-width/2-.035,z),(x,y+width/2+.035,z),.095,wood)


crane=collection('mine-wooden-crane')
crane.asset_data.description='Muted painted oak crane with braced mast, hand winch, grooved pulley and modeled manila rope. Ground pivot beneath mast; Z up, -Y front.'
crane['pivot']='Ground beneath mast'
# Foot skids, cross sill, mast and four sturdy triangular foot braces.
for y in [-.48,.48]:
    beam('Long hewn base skid',(-1.22,y,.14),(.95,y,.14),.28,.28)
for x in [-.97,.68]:
    beam('Cross sill',(x,-.69,.29),(x,.69,.29),.23,.25)
beam('Tall square oak mast',(0,0,.24),(0,0,4.82),.54,.56)
for y in [-.44,.44]:
    beam('Raking mast foot brace',(.79,y,.30),(.18,y*.55,1.03),.23,.24)
    beam('Rear mast foot brace',(-.78,y,.30),(-.19,y*.55,1.03),.19,.21)
beam('Long cantilever boom',(-.46,0,4.25),(5.15,0,4.38),.39,.40)
beam('Large diagonal knee brace',(.20,-.025,2.01),(2.20,-.025,4.09),.27,.33)
for x,z in [(.30,2.17),(1.96,3.88)]:bolt(x,-.205,z,.059)
# Pegged mortise blocks across the boom.
for x in [-.31,.27,2.29]:
    beam('Square boom joinery key',(x,-.245,4.10),(x,-.245,4.48),.17,.105)
    bolt(x,-.31,4.28,.042)
for z in [1.18,3.29]:
    for y in [-.294,.294]:
        solid('Forged mast band',(0,y,z),(.59,.045,.18),iron)
        for x in [-.20,0,.20]:bolt(x,y-.025 if y<0 else y+.03,z,.033)
    for x in [-.295,.295]:solid('Band return',(x,0,z),(.045,.59,.18),iron)
for x in [-.98,.68]:
    for y in [-.63,.63]:
        solid('Bolted skid shoe',(x,y,.18),(.22,.065,.31),iron)
        bolt(x,y-.045,.2,.043)
# Winch drum runs in the depth direction; the crank is clear on the front.
wx,wz=-.85,1.18
for y in [-.49,.49]:
    beam('Winch trestle',(wx-.19,y,.39),(wx+.02,y,1.32),.22,.19)
    bolt(wx,y-.12,1.18,.055)
beam('Winch trestle cross tie',(wx,-.5,.51),(wx,.5,.51),.18,.16)
cylinder('Wooden windlass axle',(wx,-.79,wz),(wx,.65,wz),.10,wood)
cylinder('Windlass barrel',(wx,-.35,wz),(wx,.35,wz),.205,wood,20)
for y in [-.39,.39]:wheel('Winch flange',wx,y,wz,.32,.08)
coil('Wound winch rope',(wx,0,wz),.246,10,.64,axis='Y',thickness=.031)
beam('Crank arm',(wx,-.77,wz),(wx-.22,-.77,wz+.48),.09,.11)
cylinder('Turned crank grip',(wx-.22,-.80,wz+.48),(wx-.22,-1.10,wz+.48),.067,wood)
bolt(wx,-.84,wz,.075)
# Tip sheave sits below the boom; parallel cheek straps carry its axle.
px,pz=4.72,4.04
wheel('Tip sheave',px,0,pz,.365,.19)
for y in [-.195,.195]:
    beam('Hanging pulley cheek',(px,y,3.98),(px,y,4.56),.17,.105)
    bolt(px,y-.065,pz,.068)
    bolt(px,y-.065,4.43,.045)
# Continuous rope route: drum, mast guide, upper boom, then clockwise over sheave.
path=[(wx-.22,0,wz+.05),(-.40,0,4.50),(-.33,0,4.65),(-.18,0,4.72),(.02,0,4.69),(.38,0,4.62),(2.6,0,4.54),(4.20,0,4.47),(px,0,pz+.39)]
path += [(px+.39*math.cos(a),0,pz+.39*math.sin(a)) for a in np.linspace(math.pi/2,0,18)[1:]]
DROP_X=px+.39
rope('Continuous hoisting line',path,.033)
# The live hoist starts at this exit from the sheave; no baked dangling tail.
socket=bpy.data.objects.new('socket.load',None);crane.objects.link(socket)
socket.location=(DROP_X,0,pz);socket.empty_display_type='ARROWS';socket.empty_display_size=.18

platform=collection('mine-wooden-platform')
platform.asset_data.description='Painted oak lifting platform with four twisted manila slings and forged suspension ring. Pivot at ring crown; 2.1 x 2.1 m square deck. Z up, -Y front.'
platform['pivot']='Top of suspension ring'
platform['deck_size_m']=[PLATFORM_LENGTH_M,PLATFORM_WIDTH_M]
# Model is authored at the hanging pivot, so it can swing as one independent asset.
DECK=-2.0
ring('Forged suspension ring',(0,0,-.17),.17,.037,ironedge)
deck_start=set(platform.objects)
for y in [-PLATFORM_RIM_Y,PLATFORM_RIM_Y]:
    beam('Heavy long platform rim',(-2.04,y,DECK-.12),(2.04,y,DECK-.12),.19,.24)
for x in [-1.97,1.97]:
    beam('Platform end bearer',(x,-.90*PLATFORM_WIDTH_SCALE,DECK-.12),(x,.90*PLATFORM_WIDTH_SCALE,DECK-.12),.20,.24)
for x in [-1.0,1.0]:
    beam('Under-deck cross batten',(x,-PLATFORM_RIM_Y,DECK-.245),(x,PLATFORM_RIM_Y,DECK-.245),.15,.14)
for i in range(12):
    x=-1.80+i*3.60/11
    beam('Individual deck plank %02d'%(i+1),(x,-PLATFORM_RIM_Y+.06,DECK-.034),(x,PLATFORM_RIM_Y-.06,DECK-.034+rng.uniform(-.008,.008)),.315,.12)
    for y in [-PLATFORM_RIM_Y+.18,PLATFORM_RIM_Y-.18]:
        cylinder('Recessed deck nail',(x,y,DECK+.023),(x,y,DECK+.030),.018,iron,6)
# Fit the actual hewn deck bounds, including the end bearers, to a square.
# Transform the timber before constructing ropes so their sections stay round.
bpy.context.view_layer.update()
deck_objects=set(platform.objects)-deck_start
points=[o.matrix_world @ v.co for o in deck_objects for v in o.data.vertices]
deck_scale=[size / PLATFORM_SCALE / (max(p[k] for p in points)-min(p[k] for p in points))
            for k,size in enumerate((PLATFORM_LENGTH_M,PLATFORM_WIDTH_M))]
deck_transform=Matrix.Diagonal((*deck_scale,1,1))
for o in deck_objects:
    world=o.matrix_world.copy()
    o.data.transform(world.inverted() @ deck_transform @ world)
platform_rope_radius=rope_style['radiusM']/PLATFORM_SCALE
platform['rope_diameter_m']=2*rope_style['radiusM']
for x in [-1.92*deck_scale[0],1.92*deck_scale[0]]:
    for y in [-.83*PLATFORM_WIDTH_SCALE*deck_scale[1],.83*PLATFORM_WIDTH_SCALE*deck_scale[1]]:
        beam('Corner timber binding post',(x,y,DECK-.28),(x,y,DECK+.22),.20,.20)
        bolt(x,y-.11,DECK-.1,.042)
        # All four load ropes attach at the ring rather than floating above it.
        top=(math.copysign(.13,x),math.copysign(.025,y),-.25)
        endp=(x,y,DECK+.16)
        rope('Four-point sling', [top,((top[0]+x)*.5,y*.50,(top[2]+endp[2])*.5-.022),endp],platform_rope_radius)
        coil('Corner lashing',(x,y,DECK+.08),.17,2.5,.27,thickness=platform_rope_radius)
        rope('Lashing tucked tail',[(x,y-.17,DECK+.13),(x+.065,y-.21,DECK-.02),(x+.04,y-.18,DECK-.13)],platform_rope_radius)
        coil('Ring sling whipping',(math.copysign(.155,x),math.copysign(.027,y),-.28),.046,2,.07,thickness=.019)
socket=bpy.data.objects.new('socket.deck',None);platform.objects.link(socket)
socket.location=(0,0,DECK);socket.empty_display_type='ARROWS';socket.empty_display_size=.16


# Keep transforms clean and pivots unchanged: dimensions live in mesh vertices.
for col in (crane, platform):
    for o in col.objects:
        o.location *= MODEL_SCALE
        if o.type == 'MESH':
            for v in o.data.vertices:
                v.co *= MODEL_SCALE
    col['authored_scale'] = MODEL_SCALE
    col['placement_scale'] = 1.0

# Bake the exact existing kit shaders for Material Preview and game export.
# Join only coplanar wheel sectors; named structural timbers remain editable.
for col in (crane, platform):
    sectors = {}
    for o in list(col.objects):
        if 'radial oak cheek' in o.name:
            sectors.setdefault(o.name.split(' radial oak cheek')[0], []).append(o)
    for name, pieces in sectors.items():
        bpy.ops.object.select_all(action='DESELECT')
        for o in pieces: o.select_set(True)
        bpy.context.view_layer.objects.active = pieces[0]
        bpy.ops.object.join()
        pieces[0].name = name + ' - painted radial cheeks'
    for o in list(col.objects):
        if o.type == 'MESH' and any(m in (wood, endwood, edgewood) for m in o.data.materials):
            bake_object(o, 512 if max(o.dimensions) > 1.5 else 256)


# Final agreed physical dimensions, with the crane's feet exactly on the ground.
bpy.context.view_layer.update()
points=[o.matrix_world @ v.co for o in crane.objects if o.type=='MESH' for v in o.data.vertices]
bottom=min(v.z for v in points)
factor=CRANE_HEIGHT_M/(max(v.z for v in points)-bottom)
for o in crane.objects:
    o.location.z-=bottom
    o.location*=factor
    if o.type=='MESH':
        for v in o.data.vertices:v.co*=factor
crane['height_m']=CRANE_HEIGHT_M
factor=PLATFORM_SCALE/MODEL_SCALE
for o in platform.objects:
    o.location*=factor
    if o.type=='MESH':
        for v in o.data.vertices:v.co*=factor
platform['deck_size_m']=[PLATFORM_LENGTH_M,PLATFORM_WIDTH_M]
platform['deck_below_pivot_m']=2*MODEL_SCALE*factor


def save_model(col):
    # Save just this collection; packed images stay with the native editable mesh.
    others=[c for c in list(scene.collection.children) if c!=col]
    for c in others:scene.collection.children.unlink(c)
    scene.world=None
    scene['asset_units']='metres; Z up; -Y front'
    bpy.data.libraries.write(str(MODELS/(col.name+'.blend')), {scene}, fake_user=False, compress=True)
    for c in others:scene.collection.children.link(c)


save_model(crane)
save_model(platform)
# Compose an inspection scene, separate from the two reusable source assets.
for o in platform.objects:o.location+=bpy.data.objects['socket.load'].location
guide=collection('guide.presentation')
floor_mat=mat('Review • blue slate',(.038,.065,.073),rough=.95)
solid('Review ground',(2.5,0,-.10),(200,200,.20),floor_mat,0)
world=bpy.data.worlds.new('Cool cave studio');world.use_nodes=True
world.node_tree.nodes['Background'].inputs[0].default_value=(.15,.22,.28,1)
world.node_tree.nodes['Background'].inputs[1].default_value=.5
scene.world=world
target=Vector((2.5,0,2.35))*MODEL_SCALE
for loc,power,size,color in [((0,-5,9),1800,7,(1,.95,.87)),((6,2,7),1300,6,(.76,.86,1)),((-4,-1,4),650,5,(.63,.78,1))]:
    bpy.ops.object.light_add(type='AREA',location=loc)
    o=bpy.context.object;o.data.energy=power;o.data.shape='DISK';o.data.size=size;o.data.color=color
    o.rotation_euler=(target-o.location).to_track_quat('-Z','Y').to_euler()
    for c in list(o.users_collection):c.objects.unlink(o)
    guide.objects.link(o)
bpy.ops.object.camera_add(location=(8.5,-18,8.0))
cam=bpy.context.object
cam.location*=MODEL_SCALE
for c in list(cam.users_collection):c.objects.unlink(cam)
guide.objects.link(cam)
cam.rotation_euler=(target-cam.location).to_track_quat('-Z','Y').to_euler()
cam.data.type='ORTHO';cam.data.ortho_scale=11.6*MODEL_SCALE;scene.camera=cam
scene.render.engine='CYCLES';scene.cycles.samples=48
scene.cycles.use_denoising=True
scene.render.threads_mode='FIXED';scene.render.threads=12
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.render.resolution_x=1800;scene.render.resolution_y=1200
scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG'
scene.render.filepath=str(OUT/'wooden-crane-and-platform.png')
bpy.ops.wm.save_as_mainfile(filepath=str(OUT/'wooden-crane-and-platform.blend'),compress=True)
bpy.ops.render.render(write_still=True)
print('BUILT mine-wooden-crane and mine-wooden-platform',flush=True)
