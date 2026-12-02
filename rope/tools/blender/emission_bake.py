"""Emission-only diffuse lighting, exported inside the scene GLB.

Static receivers carry a separate UV lightmap through glTF's emissive slot;
the loader moves it to lightMap. Actual emitters keep their emission and use
the probe field as receivers. Probes are tiny diffuse cards baked together,
then projected into nine real spherical harmonics of outgoing white radiance
(irradiance / pi). No authored point lights are involved but the level's
BAKED lights (light_bake.py `add_lamps`, tagged `game_baked_lamp`), which
light the bake as they would the game; every other lamp is hidden.
"""

import json
import importlib.util
import math
import struct
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector

UV = "GameLightmap"
KEY = "gameBakedLighting"
# Cast lighting gain; visible emitter materials retain their authored strength.
from emission_strength import GAIN as EMISSION_GAIN


def basis(n):
    x, y, z = np.moveaxis(np.asarray(n), -1, 0)
    return np.stack((np.full_like(x, .282095), .488603*y, .488603*z, .488603*x,
                     1.092548*x*y, 1.092548*y*z, .315392*(3*z*z-1),
                     1.092548*x*z, .546274*(x*x-y*y)), axis=-1)


def emits(mat):
    if not mat or not mat.node_tree:
        return False
    for n in mat.node_tree.nodes:
        if n.type == "EMISSION":
            return True
        if n.type == "BSDF_PRINCIPLED":
            c, s = n.inputs["Emission Color"], n.inputs["Emission Strength"]
            if (s.is_linked or s.default_value > 0) and (c.is_linked or max(c.default_value[:3]) > 0):
                return True
    return False


def mobile(ob, names):
    import re
    while ob:
        name = re.sub(r"[\[\]\.:/]", "", re.sub(r"\s", "_", ob.name))
        if name in names or ob.get("game_dynamic"):
            return True
        ob = ob.parent
    return False


def field_grid(objects, scene):
    """Concentrate samples around emissive geometry, not the distant backdrop.

    Levels may have kilometre-deep kill floors or scenery. Including those
    makes a capped grid too sparse precisely where the player needs it.
    """
    points = []
    for ob in objects:
        if ob.hide_render:
            continue
        if not any(emits(m) for m in getattr(ob.data, "materials", [])):
            continue
        corners = [ob.matrix_world @ Vector(c) for c in ob.bound_box]
        points.extend((c.x, c.z, -c.y) for c in corners)
    if not points and "game_probe_min" in scene and "game_probe_max" in scene:
        # Nothing glows but the box was given (light_bake.py: round the baked
        # lamps and the sun's lit air).
        points = [tuple(scene["game_probe_min"]), tuple(scene["game_probe_max"])]
    if not points:
        return None
    p = np.asarray(points)
    lo = np.array((p[:, 0].min()-8, p[:, 1].min()-8, -2.0))
    hi = np.array((p[:, 0].max()+8, p[:, 1].max()+8, 2.0))
    # Load the shared pure helper without importing Game's registration code.
    spec = importlib.util.spec_from_file_location("emission_bounds", Path(__file__).parent / "game/emission_bounds.py")
    bounds = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bounds)
    a, b = bounds.clip_to_camera(Vector((lo[0],-hi[2],lo[1])), Vector((hi[0],-lo[2],hi[1])), scene)
    lo, hi = np.array((a.x,a.z,-b.y)), np.array((b.x,b.z,-a.y))
    if "game_probe_min" in scene and "game_probe_max" in scene:
        lo, hi = np.array(scene["game_probe_min"], float), np.array(scene["game_probe_max"], float)
    if not np.all(np.isfinite([lo, hi])) or np.any(hi <= lo):
        raise ValueError("game_probe_min/max must define a finite, positive game-space volume")
    spacing = max(.1, float(scene.get("game_probe_spacing", 2)))
    # The most probes the grid may have; the spacing grows until it fits.
    cap = int(scene.get("game_probe_cap", 4096))
    dims = np.maximum(2, np.ceil((hi-lo)/spacing).astype(int)+1)
    while np.prod(dims) > cap:
        spacing *= 1.2
        dims = np.maximum(2, np.ceil((hi-lo)/spacing).astype(int)+1)
    positions = np.array([(x, y, z) for z in np.linspace(lo[2], hi[2], dims[2])
                          for y in np.linspace(lo[1], hi[1], dims[1])
                          for x in np.linspace(lo[0], hi[0], dims[0])])
    return lo, hi, dims, positions


def select(objects):
    bpy.ops.object.select_all(action="DESELECT")
    for ob in objects:
        ob.hide_set(False)
        ob.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]


class SunOnly:
    """Within it, the bake's only light is the level's sun (light_bake.py,
    sun_bake.py `add_sun`): the sun lamp lit, every baked lamp hidden, every
    emitter's emission held at zero (it still occludes and bounces). Outside
    it, the other way round: the sun hidden, as every lamp but the baked ones
    is in this bake."""

    def __init__(self, scene, sources):
        self.scene = scene
        self.sources = sources
        self.undo = []

    def __enter__(self):
        for ob in self.scene.objects:
            if ob.type != "LIGHT":
                continue
            if ob.get("game_baked_sun") or ob.get("game_baked_lamp"):
                self.undo.append(("hide", ob, ob.hide_render))
                ob.hide_render = not ob.get("game_baked_sun")
        for mat in {m for ob in self.sources for m in ob.data.materials if m and m.node_tree}:
            nt = mat.node_tree
            for node in list(nt.nodes):
                key = "Emission Strength" if node.type == "BSDF_PRINCIPLED" else "Strength" if node.type == "EMISSION" else None
                if key is None:
                    continue
                socket = node.inputs[key]
                if socket.is_linked:
                    link = socket.links[0]
                    zero = nt.nodes.new("ShaderNodeMath")
                    zero.operation = "MULTIPLY"
                    zero.inputs[1].default_value = 0.0
                    source = link.from_socket
                    nt.links.new(source, zero.inputs[0])
                    nt.links.new(zero.outputs[0], socket)
                    self.undo.append(("link", nt, socket, source, zero))
                else:
                    self.undo.append(("value", socket, socket.default_value))
                    socket.default_value = 0.0
        return self

    def __exit__(self, *exc):
        for entry in reversed(self.undo):
            if entry[0] == "hide":
                entry[1].hide_render = entry[2]
            elif entry[0] == "link":
                _, nt, socket, source, zero = entry
                nt.links.new(source, socket)
                nt.nodes.remove(zero)
            else:
                entry[1].default_value = entry[2]
        self.undo.clear()
        return False


def target(mat, image, uv=UV):
    nt = mat.node_tree
    node = nt.nodes.new("ShaderNodeTexImage")
    node.image = image
    uv_node = nt.nodes.new("ShaderNodeUVMap")
    uv_node.uv_map = uv
    nt.links.new(uv_node.outputs["UV"], node.inputs["Vector"])
    nt.nodes.active = node
    return node


class Joined:
    """`objects` as ONE temporary mesh in Blender's world space for the time
    of a bake: Cycles builds its whole scene again for every object a bake
    selects (a second or two in a level's cave, each time), so a bake of 31
    rocks, 31 syncs, is a bake of one. Each object is copied as it is drawn
    (its modifiers applied, `new_from_object`) and joined into a mesh at the
    origin, so its object space is the world's (`bake_normals`); each
    material keeps its own target image and the copies keep the UVs, so each
    rock's texels land in its own map. The originals are hidden from the
    render meanwhile, or every ray would meet each rock twice."""

    def __init__(self, objects):
        self.objects = list(objects)
        self.hidden = {}
        self.made = []
        self.meshes = []

    def __enter__(self):
        if (len(self.objects) == 1 and not self.objects[0].modifiers
                and self.objects[0].matrix_world == Matrix.Identity(4)):
            # Already one mesh in world space (the probe field's cards).
            self.joined = self.objects[0]
            return self.joined
        try:
            return self._join()
        except BaseException:
            # Half made: the originals shown again, the copies gone.
            self.__exit__(None, None, None)
            raise

    def _join(self):
        depsgraph = bpy.context.evaluated_depsgraph_get()
        copies = []
        for ob in self.objects:
            if ob.modifiers:
                mesh = bpy.data.meshes.new_from_object(ob.evaluated_get(depsgraph), preserve_all_data_layers=True,
                                                       depsgraph=depsgraph)
            else:
                mesh = ob.data.copy()
            # Materials linked to the object, not its mesh, go with the copy.
            for i, slot in enumerate(ob.material_slots):
                if i < len(mesh.materials) and slot.material is not None:
                    mesh.materials[i] = slot.material
            self.meshes.append(mesh.name)
            to_world(mesh, ob.matrix_world)
            copy = bpy.data.objects.new("game.lightmap-batch", mesh)
            bpy.context.scene.collection.objects.link(copy)
            copies.append(copy)
            self.made.append(copy.name)
            self.hidden[ob] = ob.hide_render
            ob.hide_render = True
        select(copies)
        if len(copies) > 1:
            bpy.ops.object.join()
        self.joined = bpy.context.view_layer.objects.active
        self.made = [self.joined.name]
        return self.joined

    def __exit__(self, *exc):
        for name in self.made:
            ob = bpy.data.objects.get(name)
            if ob is not None:
                mesh = ob.data
                bpy.data.objects.remove(ob, do_unlink=True)
                if mesh is not None and mesh.users == 0:
                    bpy.data.meshes.remove(mesh)
        # The copies' own meshes, orphaned by the join.
        for name in self.meshes:
            mesh = bpy.data.meshes.get(name)
            if mesh is not None and mesh.users == 0:
                bpy.data.meshes.remove(mesh)
        for ob, visibility in self.hidden.items():
            ob.hide_render = visibility
        return False


def to_world(mesh, matrix):
    """`mesh` moved into Blender's world by `matrix`, its shading kept: each
    corner's normal as it shades now (custom normals, which keep a chunked
    rock's seams smooth, included) turned by the inverse transpose and set
    as the custom normal, since a mesh's own transform carries custom normals
    by the matrix itself, wrong under a scale that is not uniform."""
    m = np.array(matrix)
    normals = np.empty(len(mesh.loops) * 3, np.float32)
    mesh.corner_normals.foreach_get("vector", normals)
    normals = normals.reshape(-1, 3) @ np.linalg.inv(m[:3, :3])
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
    mesh.transform(matrix)
    if np.linalg.det(m[:3, :3]) < 0:
        # A mirror turns the faces inside out; their winding back.
        mesh.flip_normals()
    mesh.normals_split_custom_set(normals)


def diffuse_bake(objects):
    with Joined(objects) as joined:
        select([joined])
        bpy.ops.object.bake(type="DIFFUSE", pass_filter={"DIRECT", "INDIRECT"},
                            target="IMAGE_TEXTURES", uv_layer=UV, margin=0, use_clear=False,
                            use_selected_to_active=False)


def unwrap_receiver(ob, scene, log=print):
    """Pack welded islands, retaining the export mesh and its shading seams.

    Export meshes split vertices at normal/UV seams. Projecting those directly
    makes every triangle an island and spends almost the entire image on gaps.
    Reuse the surface export's welded-copy unwrap and pixel-based packer.
    """
    import scene_export

    mesh = ob.data
    mesh.calc_loop_triangles()
    co = np.empty(len(mesh.vertices) * 3, np.float64)
    mesh.vertices.foreach_get("co", co)
    world = co.reshape(-1, 3) @ np.asarray(ob.matrix_world)[:3, :3].T
    tri = np.empty(len(mesh.loop_triangles) * 3, np.int32)
    mesh.loop_triangles.foreach_get("vertices", tri)
    points = world[tri.reshape(-1, 3)]
    area = np.linalg.norm(np.cross(points[:, 1]-points[:, 0], points[:, 2]-points[:, 0]), axis=1).sum() / 2
    override = ob.get("game_lightmap_size", scene.get("game_lightmap_size"))
    if override is not None:
        size = int(override)
        if size not in (128, 256, 512, 1024, 2048, 4096, 8192):
            raise ValueError("game_lightmap_size must be 128, 256, 512, 1024, 2048, 4096 or 8192")
    else:
        # 32 texels/metre for diffuse illumination, allowing for typical 70%
        # coverage. Fine surface detail remains in the separate normal map.
        # Disconnected pieces (moss mounds, ivy) also need room for island
        # padding, even when their combined physical area is small.
        needed = max(32 * math.sqrt(area / .7), 4 * math.sqrt(len(mesh.polygons)))
        size = min(2048, max(128, 2 ** math.ceil(math.log2(max(1, needed)))))
    active = mesh.uv_layers.active.name if mesh.uv_layers.active else None
    render = next((uv.name for uv in mesh.uv_layers if uv.active_render), None)
    if UV in mesh.uv_layers:
        mesh.uv_layers.remove(mesh.uv_layers[UV])
    # Surface unwrap uses a two-pixel gap. A half-sized packing grid gives
    # the lightmap four pixels between islands, without percentage margins.
    # Spend the atlas on surfaces visible to the game camera, using
    # the same visibility weighting as the colour/normal bake. Hidden backs
    # still receive texels, but no longer consume foreground resolution.
    if scene_export.BAKE_UV in mesh.uv_layers:
        # Surface export already welded, visibility-weighted and repaired
        # these charts. Repack them at lightmap padding instead of repeating
        # visibility rays, Smart Project and its overlap repair from scratch.
        import native
        uv = np.empty((len(mesh.loops), 2), np.float64)
        mesh.uv_layers[scene_export.BAKE_UV].data.foreach_get("uv", uv.ravel())
        weld = np.unique(co.reshape(-1, 3), axis=0, return_inverse=True)[1]
        vertices = np.empty(len(mesh.loops), np.int32)
        mesh.loops.foreach_get("vertex_index", vertices)
        # Different surface atlases may use identical UV coordinates.
        slots = np.repeat([p.material_index for p in mesh.polygons],
                          [p.loop_total for p in mesh.polygons])
        vertices = (weld[vertices] + slots * len(mesh.vertices)).astype(np.int32)
        loops = np.empty((len(mesh.loop_triangles), 3), np.int32)
        mesh.loop_triangles.foreach_get("loops", loops.ravel())
        grid = min(scene_export.PACK_GRID, size // 2)
        gap = max(1, math.ceil(scene_export.PACK_GAP_PX * grid / (size // 2)))
        packed, share = native.pack_islands(uv, vertices, loops, grid, gap)
        if share < 0:
            raise ValueError(f"{ob.name}: surface charts do not fit lightmap")
        mesh.uv_layers.new(name=UV).data.foreach_set("uv", packed.astype(np.float32).ravel())
        log(f"emission lightmap: {ob.name}: reused surface charts; coverage {share:.2f}")
    else:
        seen = scene_export.seen_faces(mesh, ob.matrix_world)
        scene_export.unwrap(ob, seen, [size], [size // 2])
        mesh.uv_layers[-1].name = UV
    repair_lightmap_overlap(ob, size, log)
    if active and active in mesh.uv_layers:
        mesh.uv_layers.active = mesh.uv_layers[active]
    if render and render in mesh.uv_layers:
        mesh.uv_layers[render].active_render = True
    log(f"emission lightmap: {ob.name}: {area:.1f} m², {size}x{size}")
    return size


def repair_lightmap_overlap(ob, size, log=print):
    """Separate self-overlapping projected faces before baking illumination.

    Smart Project can fold an island over itself. Packing that island as a
    unit retains the overlap, allowing hidden faces to overwrite visible ones.
    Only the affected faces become independent charts; geometry stays intact.
    """
    import native
    import scene_export

    mesh = ob.data
    mesh.uv_layers.active = mesh.uv_layers[UV]
    tool = bpy.context.scene.tool_settings
    sync, mode = tool.use_uv_select_sync, tuple(tool.mesh_select_mode)
    select([ob])
    try:
        tool.use_uv_select_sync = True
        tool.mesh_select_mode = (False, False, True)
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="DESELECT")
        bpy.ops.uv.select_overlap()
        bpy.ops.object.mode_set(mode="OBJECT")
        overlap = np.empty(len(mesh.polygons), dtype=bool)
        mesh.polygons.foreach_get("select", overlap)
        if not overlap.any():
            return
        uv = np.empty((len(mesh.loops), 2), dtype=np.float64)
        mesh.uv_layers[UV].data.foreach_get("uv", uv.ravel())
        co = np.empty((len(mesh.vertices), 3), dtype=np.float64)
        mesh.vertices.foreach_get("co", co.ravel())
        # Export vertices are split at shading seams; packing must still see
        # the same continuous charts as the welded unwrap.
        weld = np.unique(co, axis=0, return_inverse=True)[1].ravel()
        vert = np.empty(len(mesh.loops), dtype=np.int32)
        mesh.loops.foreach_get("vertex_index", vert)
        vert = weld[vert].astype(np.int32)
        total = np.empty(len(mesh.polygons), dtype=np.int32)
        mesh.polygons.foreach_get("loop_total", total)
        separate = np.flatnonzero(np.repeat(overlap, total))
        vert[separate] = len(mesh.vertices) + np.arange(len(separate))
        mesh.calc_loop_triangles()
        tri = np.empty((len(mesh.loop_triangles), 3), dtype=np.int32)
        mesh.loop_triangles.foreach_get("loops", tri.ravel())
        grid = min(scene_export.PACK_GRID, size // 2)
        gap = max(1, math.ceil(scene_export.PACK_GAP_PX * grid / (size // 2)))
        out, share = native.pack_islands(uv, vert, tri, grid, gap)
        if share < 0:
            raise ValueError(f"{ob.name}: repaired lightmap islands do not fit")
        mesh.uv_layers[UV].data.foreach_set("uv", out.astype(np.float32).ravel())
        log(f"emission lightmap: {ob.name}: separated {overlap.sum()} overlapping faces; coverage {share:.2f}")
    finally:
        if ob.mode != "OBJECT":
            bpy.ops.object.mode_set(mode="OBJECT")
        tool.use_uv_select_sync, tool.mesh_select_mode = sync, mode


def receiver_targets(ob, scene, log=print):
    """Separate lightmaps for existing spatial colour-atlas sections."""
    sizes = ob.get("game_lightmap_chunk_sizes")
    # A uniform per-section budget follows the surface export's atlas count.
    # Explicit lists remain available for sections with different budgets.
    if sizes is None and "game_lightmap_section_size" in ob:
        sizes = [ob["game_lightmap_section_size"]] * len(ob.material_slots)
    if sizes is None:
        return [(unwrap_receiver(ob, scene, log), list(range(len(ob.material_slots))))]
    if len(sizes) != len(ob.material_slots):
        raise ValueError(f"{ob.name}: game_lightmap_chunk_sizes must match its {len(ob.material_slots)} surface atlas materials")
    mesh = ob.data
    active = mesh.uv_layers.active.name if mesh.uv_layers.active else None
    render = next((uv.name for uv in mesh.uv_layers if uv.active_render), None)
    if UV in mesh.uv_layers:
        mesh.uv_layers.remove(mesh.uv_layers[UV])
    output = mesh.uv_layers.new(name=UV)
    coords = np.asarray([v.co[:] for v in mesh.vertices])
    uv = np.zeros((len(mesh.loops), 2), dtype=np.float32)
    groups = []
    for slot, side in enumerate(sizes):
        faces = [p for p in mesh.polygons if p.material_index == slot]
        if not faces:
            continue
        vertices = np.concatenate([p.vertices[:] for p in faces])
        unique, inverse = np.unique(vertices, return_inverse=True)
        starts = np.cumsum([0, *[len(p.vertices) for p in faces]])
        part = bpy.data.meshes.new("game.lightmap-section")
        part.from_pydata(coords[unique].tolist(), [],
                         [inverse[a:b].tolist() for a, b in zip(starts[:-1], starts[1:])])
        import scene_export
        loops = np.concatenate([p.loop_indices[:] for p in faces])
        if scene_export.BAKE_UV in mesh.uv_layers:
            source_uv = np.empty((len(mesh.loops), 2), np.float32)
            mesh.uv_layers[scene_export.BAKE_UV].data.foreach_get("uv", source_uv.ravel())
            part.uv_layers.new(name=scene_export.BAKE_UV).data.foreach_set("uv", source_uv[loops].ravel())
        temp = bpy.data.objects.new(f"{ob.name} lightmap section {slot}", part)
        scene.collection.objects.link(temp)
        temp.matrix_world = ob.matrix_world.copy()
        temp["game_lightmap_size"] = side
        try:
            size = unwrap_receiver(temp, scene, log)
            values = np.empty(len(part.loops) * 2, dtype=np.float32)
            part.uv_layers[UV].data.foreach_get("uv", values)
            uv[loops] = values.reshape(-1, 2)
            groups.append((size, [slot]))
        finally:
            bpy.data.objects.remove(temp, do_unlink=True)
            bpy.data.meshes.remove(part)
    output.data.foreach_set("uv", uv.ravel())
    if active and active in mesh.uv_layers:
        mesh.uv_layers.active = mesh.uv_layers[active]
    if render and render in mesh.uv_layers:
        mesh.uv_layers[render].active_render = True
    return groups


def fibonacci_directions(count):
    """`count` directions spread evenly over the sphere, in game space."""
    i = np.arange(count)
    y = 1 - 2*(i+.5)/count
    angle = i * math.pi * (3-math.sqrt(5))
    return np.column_stack((np.sqrt(1-y*y)*np.cos(angle), y, np.sqrt(1-y*y)*np.sin(angle)))


# A probe is INSIDE the solid it was put in when more than this share of the
# rays it casts first meet the back of a face: DDGI's probe classification.
INSIDE_BACKFACE_SHARE = .25
VALIDITY_RAYS = 32
# Texels the sun pass bakes at once (`bake_sun`): each rock holds three
# float maps beside its lightmap while it is worked on (16 bytes a texel,
# a 2048 map 64 MB), and numpy copies of them; a Draft's quarter-side maps
# all go in one batch, a Final's 2048s four at a time.
SUN_TEXELS = 1 << 24
# Texels the emitters' pass bakes in one call (`bake`): one Cycles scene for
# all of them (`Joined`), its maps a float target each on the device. Twice
# the sun pass's, since a rock here holds one map, not three beside it: a
# Draft's maps all at once, a Final's 2048s eight at a time, as before.
EMISSION_TEXELS = 1 << 25


def probes_inside(solids, positions):
    """Which game-space `positions` stand inside one of the closed `solids`
    (Blender objects; a rock is closed, a plant is not and is not asked). A
    probe inside a rock sees only its inside, bakes black, and would darken
    everything interpolated from it: it is not baked, and is filled from its
    neighbours (`dilate`)."""
    from mathutils.bvhtree import BVHTree
    verts, tris, offset = [], [], 0
    for ob in solids:
        me = ob.data
        me.calc_loop_triangles()
        co = np.empty(len(me.vertices) * 3, np.float64)
        me.vertices.foreach_get("co", co)
        m = np.asarray(ob.matrix_world)
        co = co.reshape(-1, 3) @ m[:3, :3].T + m[:3, 3]
        t = np.empty(len(me.loop_triangles) * 3, np.int32)
        me.loop_triangles.foreach_get("vertices", t)
        verts.append(co)
        tris.append(t.reshape(-1, 3) + offset)
        offset += len(co)
    inside = np.zeros(len(positions), bool)
    if not verts:
        return inside
    bvh = BVHTree.FromPolygons(np.concatenate(verts).tolist(), np.concatenate(tris).tolist())
    rays = [Vector((d[0], -d[2], d[1])) for d in fibonacci_directions(VALIDITY_RAYS)]
    limit = VALIDITY_RAYS * INSIDE_BACKFACE_SHARE
    for j, p in enumerate(positions):
        origin = Vector((p[0], -p[2], p[1]))
        back = 0
        for r in rays:
            _, normal, _, _ = bvh.ray_cast(origin, r)
            if normal is not None and normal.dot(r) > 0:
                back += 1
                if back > limit:
                    inside[j] = True
                    break
    return inside


def dilate(coefficients, valid, dims, passes=8):
    """Every probe not `valid`, the mean of its valid face neighbours, pass by
    pass outward from the valid ones; one with none in reach stays dark."""
    c = coefficients.reshape(dims[2], dims[1], dims[0], -1).copy()
    v = valid.reshape(dims[2], dims[1], dims[0]).copy()
    for _ in range(passes):
        if v.all():
            break
        total = np.zeros_like(c)
        count = np.zeros(v.shape, np.float64)
        for axis in range(3):
            for shift in (1, -1):
                cs = np.roll(c, shift, axis)
                vs = np.roll(v, shift, axis)
                # np.roll wraps; the wrapped edge is no neighbour.
                edge = [slice(None)] * 3
                edge[axis] = 0 if shift == 1 else -1
                vs[tuple(edge)] = False
                total += cs * vs[..., None]
                count += vs
        fill = ~v & (count > 0)
        c[fill] = total[fill] / count[fill][:, None]
        v |= fill
    return c.reshape(coefficients.shape)


def bake_field(objects, scene, solids=None, log=print, sun=None):
    """The probe field over the emitters (`field_grid`): each probe the
    irradiance of 48 tiny diffuse cards facing every way, projected onto nine
    SH coefficients. With `solids` (closed meshes), a probe inside one is not
    baked but filled from its neighbours. With `sun` (`bake`'s), the cards are
    baked again with the sun alone, and each probe takes the share of that the
    bake carries where it stands (sun_bake.py `shelter_mask`), dimmed by the
    air toward the sky, and the sunlit air's light on each card. Its
    coefficients come back as a float32 array (`version`, `min`, `max`,
    `size` beside them)."""
    grid = field_grid(objects, scene)
    if grid is None:
        return None
    lo, hi, dims, all_positions = grid
    started = time.monotonic()
    inside = probes_inside(solids or [], all_positions)
    log(f"emission lighting: {math.prod(dims)} probes ({'x'.join(map(str, dims))}, "
        f"{float(np.max((hi-lo)/(np.asarray(dims)-1))):.2f} m apart), {int(inside.sum())} inside rock, "
        f"{time.monotonic()-started:.1f}s to sort")
    positions = all_positions[~inside]
    count = 48
    directions = fibonacci_directions(count)
    total = len(positions)*count
    width = 1024
    height = max(1, math.ceil(total/width))
    # The cards, made as arrays: a dense field is a million of them, which a
    # Python list of vertices cannot build in reasonable time.
    centres = np.column_stack((positions[:, 0], -positions[:, 2], positions[:, 1]))
    corners = []
    for d in directions:
        n = Vector((d[0], -d[2], d[1]))
        a = n.orthogonal().normalized() * .003
        b = n.cross(a)
        corners.append([tuple(a*s + b*t) for s, t in ((-1,-1),(1,-1),(1,1),(-1,1))])
    corners = np.asarray(corners)  # (count, 4, 3)
    co = (centres[:, None, None, :] + corners[None]).reshape(-1, 3)
    mesh = bpy.data.meshes.new("game.probe-bake")
    mesh.vertices.add(len(co))
    mesh.vertices.foreach_set("co", co.astype(np.float32).ravel())
    mesh.loops.add(len(co))
    mesh.loops.foreach_set("vertex_index", np.arange(len(co), dtype=np.int32))
    mesh.polygons.add(total)
    mesh.polygons.foreach_set("loop_start", np.arange(0, len(co), 4, dtype=np.int32))
    mesh.polygons.foreach_set("loop_total", np.full(total, 4, np.int32))
    mesh.update(calc_edges=True)
    pixel = np.arange(total)
    x, row = pixel % width, pixel // width
    corner_uv = np.array(((0, 0), (1, 0), (1, 1), (0, 1)), np.float64)
    uvs = (np.stack((x, row), 1)[:, None, :] + corner_uv[None]) / (width, height)
    uv = mesh.uv_layers.new(name=UV)
    uv.data.foreach_set("uv", uvs.astype(np.float32).ravel())
    ob = bpy.data.objects.new(mesh.name, mesh)
    scene.collection.objects.link(ob)
    # Cards receive rays for their bake but never occlude or bounce onto one another.
    ob.visible_diffuse = ob.visible_glossy = ob.visible_shadow = ob.visible_transmission = False
    mat = bpy.data.materials.new("game.probe-bake")
    mat.node_tree.nodes.clear()
    diffuse = mat.node_tree.nodes.new("ShaderNodeBsdfDiffuse")
    diffuse.inputs["Color"].default_value = (1,1,1,1)
    out = mat.node_tree.nodes.new("ShaderNodeOutputMaterial")
    mat.node_tree.links.new(diffuse.outputs[0], out.inputs["Surface"])
    mesh.materials.append(mat)
    image = bpy.data.images.new("game.probe-bake", width, height, float_buffer=True)
    image.generated_color = (0, 0, 0, 0)
    target(mat, image)
    # A dense field is millions of texels: the GPU, as the surfaces bake.
    # The prepared scene's textures can exhaust VRAM, and Cycles then reports
    # FINISHED with the image unwritten: that is retried on the CPU.
    device = scene.cycles.device
    try:
        from scene_export import bake_device
        scene.cycles.device = "CPU" if bake_device() == "CPU" else "GPU"
        started = time.monotonic()

        def read():
            values = np.empty(width * height * 4, np.float32)
            image.pixels.foreach_get(values)
            return values.reshape(-1, 4)[:total]

        diffuse_bake([ob])
        rgba = read()
        if not np.all(rgba[:, 3] > 0) and scene.cycles.device != "CPU":
            log("emission lighting: probe bake left samples unwritten on the GPU; again on the CPU")
            scene.cycles.device = "CPU"
            diffuse_bake([ob])
            rgba = read()
        if not np.all(rgba[:, 3] > 0):
            raise RuntimeError("Probe bake left unwritten samples; refusing to export an empty lighting field")
        pixels = rgba[:, :3].copy()
        if sun is not None:
            import sun_bake
            share = sun_bake.shelter_mask(positions, sun["shelters"])
            if (share > 0).any():
                sun_started = time.monotonic()
                # Cleared first, so an unwritten re-bake reads as one rather
                # than as the emitters' light a second time.
                image.pixels.foreach_set(np.zeros(width * height * 4, np.float32))
                with SunOnly(scene, sun["sources"]):
                    diffuse_bake([ob])
                rgba = read()
                if not np.all(rgba[:, 3] > 0) and scene.cycles.device != "CPU":
                    log("emission lighting: the probes' sun bake left samples unwritten on the GPU; again on the CPU")
                    scene.cycles.device = "CPU"
                    with SunOnly(scene, sun["sources"]):
                        diffuse_bake([ob])
                    rgba = read()
                if not np.all(rgba[:, 3] > 0):
                    raise RuntimeError("the probes' sun bake left unwritten samples")
                lit = rgba[:, :3]
                # Less what the air between the probe and the sky takes.
                taken = share.copy()
                taken[share > 0] *= sun_bake.fog_transmittance(positions[share > 0], sun.get("toward", (0, 1, 0)), sun.get("fog", []))
                pixels += lit * np.repeat(taken, count)[:, None]
                log(f"emission timing: probe cards in the sun {time.monotonic()-sun_started:.1f}s "
                    f"({int((share > 0).sum())} probes take it)")
            air = sun.get("air")
            if air is not None:
                # The lit air's light on each card, wherever the probe is:
                # the cards face `directions`, which are the faces' normals.
                air_started = time.monotonic()
                glow, _ = sun_bake.air_irradiance(positions, directions, air.tree, air.air, sun_bake.position_seeds(positions))
                pixels = (pixels.reshape(-1, count, 3) + glow[:, :, None]
                          * (np.asarray(sun["light"], np.float32) / math.pi)[None, None]).reshape(-1, 3)
                log(f"emission timing: probes in the lit air {time.monotonic()-air_started:.1f}s ({len(positions)} probes)")
        if not np.isfinite(pixels).all():
            raise ValueError("non-finite probe bake")
        log(f"emission timing: probe cards {time.monotonic()-started:.1f}s ({total:,} cards)")
        # Least-squares projection avoids the finite Fibonacci set's integration bias.
        baked = np.einsum("kn,pnc->pkc", np.linalg.pinv(basis(directions)),
                          pixels.reshape(-1,count,3)).reshape(len(positions), 27)
        coefficients = np.zeros((len(all_positions), 27))
        coefficients[~inside] = baked
        if inside.any():
            coefficients = dilate(coefficients, ~inside, dims)
        return {"version": 1, "min": lo.tolist(), "max": hi.tolist(), "size": dims.tolist(),
                "coefficients": coefficients.astype(np.float32).ravel()}
    finally:
        scene.cycles.device = device
        bpy.data.objects.remove(ob, do_unlink=True)
        bpy.data.meshes.remove(mesh)
        bpy.data.materials.remove(mat)
        bpy.data.images.remove(image)


def bake(objects, dynamic_names, log=print, *, surface_only=False, prepare_receiver=None, checkpoint=None, receivers=None, solids=None, sun=None):
    """`receivers`, when given, are the only objects that get a lightmap (the
    level light bake's rocks, light_bake.py); every other object of `objects`
    still occludes, bounces and, if it emits, lights. `solids` are the closed
    meshes a probe can stand inside (`probes_inside`).

    `sun`, when given (light_bake.py: "shelters", "receivers", "toward",
    "fog", "light", "air"), is the level's sun baked behind its shelters
    (sun_bake.py): the sun lamp is in the scene, hidden through every pass
    but its own. The probe field and each of the sun's `receivers` are baked
    once more with the sun alone (`SunOnly`), and take the share of it the
    bake carries where they are (`shelter_mask`, per probe and per texel by
    its baked world position) times what the air between there and the sky
    lets through (`fog_transmittance`), and the light the sunlit air throws
    on them (`sun["air"]`, sun_bake.py `AirLight`)."""
    scene = bpy.context.scene
    sources = [ob for ob in objects if not mobile(ob, dynamic_names)
               and any(emits(m) for m in getattr(ob.data, "materials", []))]
    # The level's BAKED lights (light_bake.py `add_lamps`): the one kind of
    # lamp this bake lights with; every other lamp stays hidden.
    lamps = [ob for ob in scene.objects if ob.type == "LIGHT" and ob.get("game_baked_lamp")]
    if sun is not None:
        sun = {**sun, "sources": sources}
    if not (sources or lamps or sun) or not scene.get("game_bake_emission", True):
        return {}, None
    noise_threshold = float(scene.get("game_light_noise_threshold", .001))
    if not math.isfinite(noise_threshold) or not 0 <= noise_threshold <= 1:
        raise ValueError("game_light_noise_threshold must be between 0 and 1 (0 disables early stopping)")
    log(f"emission lighting: {len(sources)} emissive meshes, {len(lamps)} baked lamps")
    saved_world, saved_engine = scene.world, scene.render.engine
    hidden = {ob: ob.hide_render for ob in scene.objects
              if (ob.type == "LIGHT" and not ob.get("game_baked_lamp"))
              or (ob not in objects and ob.type in {"MESH", "CURVE", "SURFACE", "FONT"})
              or mobile(ob, dynamic_names)}
    dark = bpy.data.worlds.new("game.emission-only")
    dark.color = (0,0,0)
    dark.node_tree.nodes.get("Background").inputs["Strength"].default_value = 0
    scene.world = dark
    scene.render.engine = "CYCLES"
    samples, saved_device = scene.cycles.samples, scene.cycles.device
    sampling_keys = ("use_adaptive_sampling", "adaptive_threshold", "adaptive_min_samples", "time_limit")
    saved_sampling = {key: getattr(scene.cycles, key) for key in sampling_keys}
    saved_layer_samples = [(layer, layer.samples) for layer in scene.view_layers]
    saved_clamps = (scene.cycles.sample_clamp_direct, scene.cycles.sample_clamp_indirect, scene.cycles.use_fast_gi)
    saved_simplify = (scene.render.use_simplify, scene.cycles.texture_limit_render)
    # The irradiance bake needs the normal maps and broad surface colours,
    # not every full-size colour atlas resident on the GPU at once. This
    # matches the isolated high-quality bakes; output maps keep their own size.
    scene.render.use_simplify = True
    scene.cycles.texture_limit_render = "2048"
    scene.cycles.sample_clamp_direct = scene.cycles.sample_clamp_indirect = 0
    scene.cycles.use_fast_gi = False
    scene.cycles.samples = int(scene.get("game_light_samples", 64))
    for ob in hidden:
        ob.hide_render = True
    maps, field = {}, None
    boosted = []
    denoiser = None
    try:
        # Camera-render convergence is too loose for irradiance textures that
        # are magnified and brightened by the game. Raising the maximum alone
        # still lets Cycles stop early and the denoiser leaves broad blotches.
        scene.cycles.use_adaptive_sampling = noise_threshold > 0
        if noise_threshold > 0:
            scene.cycles.adaptive_threshold = noise_threshold
        scene.cycles.adaptive_min_samples = 0
        scene.cycles.time_limit = 0
        for layer, _ in saved_layer_samples:
            layer.samples = 0
        log(f"emission lighting: noise threshold {noise_threshold:g} (0 = fixed samples)")
        if EMISSION_GAIN != 1:
            log(f"emission lighting: Cycles source strength x{EMISSION_GAIN:g}")
            for mat in {m for ob in sources for m in ob.data.materials if m and m.node_tree}:
                nt = mat.node_tree
                for node in list(nt.nodes):
                    key = "Emission Strength" if node.type == "BSDF_PRINCIPLED" else "Strength" if node.type == "EMISSION" else None
                    if key is None:
                        continue
                    socket = node.inputs[key]
                    if socket.is_linked:
                        original = socket.links[0].from_socket
                        scale = nt.nodes.new("ShaderNodeMath")
                        scale.operation = "MULTIPLY"
                        scale.inputs[1].default_value = EMISSION_GAIN
                        nt.links.new(original, scale.inputs[0])
                        nt.links.new(scale.outputs[0], socket)
                        boosted.append((nt,socket,original,scale))
                    else:
                        boosted.append((nt,socket,socket.default_value,None))
                        socket.default_value *= EMISSION_GAIN
        started = time.monotonic()
        field = None if surface_only else bake_field(objects, scene, solids, log, sun)
        log(f"emission lighting: {math.prod(field['size']) if field else 0} probes")
        log(f"emission timing: probes {time.monotonic()-started:.1f}s")
        started = time.monotonic()
        allowed = None if receivers is None else set(receivers)
        receivers = []
        images = []
        for ob in objects:
            if ob.type != "MESH" or ob in sources or mobile(ob, dynamic_names) or ob.hide_render:
                continue
            if allowed is not None and ob not in allowed:
                continue
            if not ob.data.polygons or not ob.data.materials:
                continue
            # Cards, water and animated foliage use the field; no static card shadows.
            if ob.get("grown_by") == "foliage" or any(m and m.surface_render_method == "BLENDED" for m in ob.data.materials):
                continue
            if not all(m and any(n.type == "BSDF_PRINCIPLED" for n in m.node_tree.nodes) for m in ob.data.materials):
                continue
            ob.data = ob.data.copy()
            sections = (prepare_receiver or receiver_targets)(ob, scene, log)
            # glTF treats the last dot as a file extension and would truncate
            # e.g. "Cube.002 baked light" to "Cube", losing the encoder rule.
            for slot in ob.material_slots:
                slot.material = slot.material.copy()
            for section, (size, slots) in enumerate(sections):
                suffix = f"-{section}" if len(sections) > 1 else ""
                image = bpy.data.images.new(f"{ob.name.replace('.', '-')}{suffix} baked light", size, size, float_buffer=True)
                image.generated_color = (0, 0, 0, 0)
                materials = [ob.material_slots[i].material for i in slots]
                for mat in materials:
                    target(mat, image)
                images.append((ob, image, materials))
            receivers.append(ob)
        log(f"emission timing: UV preparation {time.monotonic()-started:.1f}s")
        if receivers:
            targets = {}
            for ob, image, _ in images:
                targets.setdefault(ob, []).append(image)
            resumed = set()
            if checkpoint is not None:
                for ob, targets_for_object in targets.items():
                    if all([checkpoint.restore(image) for image in targets_for_object]):
                        resumed.add(ob)
                log(f"emission checkpoint: reused {len(resumed)}/{len(receivers)} receivers")
            # A prominent receiver can need cleaner lighting without making
            # every distant rock and the probe field pay for its sample count.
            groups = {}
            for ob in receivers:
                if ob in resumed:
                    continue
                count = int(ob.get("game_light_samples", scene.get("game_light_samples", 64)))
                if count < 1:
                    raise ValueError(f"{ob.name}: game_light_samples must be positive")
                groups.setdefault(count, []).append(ob)
            for count, group in sorted(groups.items()):
                # Keep sibling chunks adjacent so each batch shares a bake.
                group.sort(key=lambda ob: ob.name)
                scene.cycles.samples = count
                log(f"emission lighting: baking {len(group)} receivers at {count} samples")
                started = time.monotonic()
                # Bound the active bake targets as spatial chunks multiply.
                # All scene geometry stays visible to rays; only the selected
                # receivers change between batches. This also exposes progress
                # instead of one silent operation over hundreds of receivers.
                from scene_export import bake_device
                device = bake_device()
                scene.cycles.device = "CPU" if device == "CPU" else "GPU"
                log(f"emission lighting: surface device {device}")
                chunks, texels = [[]], 0
                for ob in group:
                    size = sum(image.size[0] * image.size[1] for image in targets[ob])
                    if chunks[-1] and texels + size > EMISSION_TEXELS:
                        chunks.append([])
                        texels = 0
                    chunks[-1].append(ob)
                    texels += size
                done = 0
                for batch in chunks:
                    done += len(batch)
                    diffuse_bake(batch)
                    for ob in batch:
                        # Cycles can report FINISHED without writing a target.
                        # Detect that here, before spending time on later maps.
                        values = [lightmap_pixels(image) for image in targets[ob]]
                        if any(not np.any(px[:, :, 3] > .5) for px in values):
                            log(f"emission lighting: {ob.name}: unwritten target; retrying on CPU")
                            previous_device = scene.cycles.device
                            try:
                                scene.cycles.device = "CPU"
                                diffuse_bake([ob])
                            finally:
                                scene.cycles.device = previous_device
                            values = [lightmap_pixels(image) for image in targets[ob]]
                        for image, px in zip(targets[ob], values):
                            if not np.any(px[:, :, 3] > .5):
                                raise ValueError(f"empty lightmap bake after CPU retry: {ob.name}")
                            if not np.isfinite(px).all():
                                raise ValueError(f"non-finite lightmap: {ob.name}")
                            if checkpoint is not None:
                                checkpoint.save(image, px)
                    log(f"emission lighting: {done}/{len(group)} receivers "
                        f"at {count} samples, {time.monotonic()-started:.1f}s")
                log(f"emission timing: {count}-sample bake {time.monotonic()-started:.1f}s")
            if sun is not None:
                bake_sun(images, sun, scene, log)
            from lightmap_denoise import LightmapDenoiser
            denoiser = LightmapDenoiser()
        started = time.monotonic()
        # Wire only after ALL baking: a lightmap must never illuminate another bake.
        for ob, image, materials in images:
            import native
            values = np.empty(image.size[1] * image.size[0] * 4, dtype=np.float32)
            image.pixels.foreach_get(values)
            values = values.reshape(image.size[1], image.size[0], 4)
            # Fill only unbaked background, never genuine zero-light samples.
            # This extends island edges into the gaps for texture filtering.
            if not native.fill_background(values):
                raise ValueError(f"empty lightmap bake: {ob.name}")
            denoiser.apply(values)
            log(f"emission lightmap denoised: {ob.name}")
            values = values.reshape(-1, 4)
            if not np.isfinite(values).all():
                raise ValueError(f"non-finite lightmap: {ob.name}")
            strength = max(1., float(values[:,:3].max()))
            if surface_only:
                linear = np.maximum(0, values[:,:3] / strength)
                values[:,:3] = np.where(linear <= .0031308, linear*12.92, 1.055*linear**(1/2.4)-.055)
            else:
                from lightmap_encoding import encode_lightmap
                values[:,:3] = encode_lightmap(values[:,:3], strength)
            name = image.name
            image.name = name + " linear"
            encoded = bpy.data.images.new(name, image.size[0], image.size[1], alpha=False)
            encoded.colorspace_settings.name = "sRGB"
            encoded["generated_by"] = "tools/blender/emission_bake.py"
            encoded.pixels.foreach_set(values.ravel())
            encoded.pack()
            for mat in materials:
                node = next(n for n in mat.node_tree.nodes if n.type == "TEX_IMAGE" and n.image == image)
                node.image = encoded
                if surface_only:
                    mat["game_preview_lightmap"] = encoded
                    mat["game_preview_lightmap_strength"] = strength
                else:
                    for bsdf in (n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"):
                        mat.node_tree.links.new(node.outputs["Color"], bsdf.inputs["Emission Color"])
                        bsdf.inputs["Emission Strength"].default_value = 1
                maps[mat.name] = {"version": 1} if surface_only else {
                    "version": 1, "encoding": "log1p", "range": strength}
            bpy.data.images.remove(image)
        log(f"emission timing: denoise and encode {time.monotonic()-started:.1f}s")
        log(f"emission lighting: {len(images)} static lightmaps")
        return maps, field
    finally:
        if denoiser is not None:
            denoiser.close()
        for nt,socket,original,scale in boosted:
            if scale is None:
                socket.default_value = original
            else:
                nt.links.new(original,socket)
                nt.nodes.remove(scale)
        scene.world, scene.render.engine, scene.cycles.samples = saved_world, saved_engine, samples
        scene.cycles.device = saved_device
        for key, value in saved_sampling.items():
            setattr(scene.cycles, key, value)
        for layer, count in saved_layer_samples:
            layer.samples = count
        scene.cycles.sample_clamp_direct, scene.cycles.sample_clamp_indirect, scene.cycles.use_fast_gi = saved_clamps
        scene.render.use_simplify, scene.cycles.texture_limit_render = saved_simplify
        for ob, state in hidden.items():
            ob.hide_render = state
        bpy.data.worlds.remove(dark)
        if objects:
            select(objects)


def bake_positions(objects, scene, uv=UV):
    """Each of `objects`' world position into the image its materials' active
    image node holds, per texel of `uv`. At ONE sample: Cycles sums a data
    pass over its samples rather than averaging it, so at the bake's 32 a
    rock 50 m along read 1,600 m, and with adaptive sampling a different
    multiple texel by texel (2026-12-01, test_sun_bake.py)."""
    bake_data(objects, scene, uv, type="POSITION")


def bake_normals(objects, scene, uv=UV):
    """Each of `objects`' shading normal in Blender's world (the object space
    of the joined copy, `Joined`), encoded 0.5 + 0.5 n, into the image its
    materials' active image node holds, per texel of `uv`; at one sample, as
    `bake_positions`."""
    bake_data(objects, scene, uv, type="NORMAL", normal_space="OBJECT",
              normal_r="POS_X", normal_g="POS_Y", normal_b="POS_Z")


def bake_data(objects, scene, uv, **kind):
    saved = (scene.cycles.samples, scene.cycles.use_adaptive_sampling)
    try:
        scene.cycles.samples = 1
        scene.cycles.use_adaptive_sampling = False
        with Joined(objects) as joined:
            select([joined])
            bpy.ops.object.bake(target="IMAGE_TEXTURES", uv_layer=uv, margin=0,
                                use_clear=False, use_selected_to_active=False, **kind)
    finally:
        scene.cycles.samples, scene.cycles.use_adaptive_sampling = saved


def world_normals(encoded):
    """`bake_normals`' texels (n x 3, encoded, Blender's world) as unit
    normals in three's world: Blender's (x, y, z) is three's (x, z, -y)."""
    n = encoded * 2 - 1
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)
    return np.column_stack((n[:, 0], n[:, 2], -n[:, 1]))


def bake_sun(images, sun, scene, log=print):
    """The sun's pass over the lightmaps already baked (`images`, `bake`'s),
    in batches of `sun["receivers"]` up to SUN_TEXELS: each baked again with
    the sun alone (`SunOnly`), and its world position and normal per texel,
    into maps of their own. To each texel then: the sun Cycles carried, by
    the share of it the bake carries there (sun_bake.py `shelter_mask`) and
    by what of it the air between there and the sky lets through; and the
    light the lit air puts on it (`sun["air"]`, an `AirLight`), wherever the
    texel is, since the game draws no light from its air but the shafts."""
    import sun_bake
    wanted = set(sun["receivers"])
    todo = [(ob, image, materials) for ob, image, materials in images if ob in wanted]
    if not todo:
        return
    started = time.monotonic()
    air = sun.get("air")
    colour = np.asarray(sun.get("light", (0, 0, 0)), np.float32)

    def retarget(nodes, image):
        for node in nodes:
            node.image = image
            node.id_data.nodes.active = node

    def blank(name, size):
        image = bpy.data.images.new(name, size[0], size[1], float_buffer=True)
        image.generated_color = (0, 0, 0, 0)
        return image

    def unwritten_share(light, where):
        placed = lightmap_pixels(where)[:, :, 3] > .5
        return float((lightmap_pixels(light)[:, :, 3][placed] <= 0).mean()) if placed.any() else 0.0

    lit_texels = 0
    # The rocks a shelter covers take the sun itself (`sun["sunlit"]`, a
    # Cycles pass); the rest only the lit air's light, so they are batched
    # apart and skip that pass.
    sunlit = sun.get("sunlit", wanted)
    batches = []
    for takes_sun in (True, False):
        group = [item for item in todo if (item[0] in sunlit) == takes_sun]
        texels = 0
        for item in group:
            size = item[1].size[0] * item[1].size[1]
            if not batches or batches[-1][0] != takes_sun or texels + size > SUN_TEXELS:
                batches.append((takes_sun, []))
                texels = 0
            batches[-1][1].append(item)
            texels += size
    log(f"sun: {len(todo)} rocks in {len(batches)} batch{'es' if len(batches) > 1 else ''}, "
        f"{sum(len(c) for t, c in batches if t)} of them in the sun's own pass")
    for takes_sun, chunk in batches:
        batch = []
        for ob, image, materials in chunk:
            nodes = [n for mat in materials for n in mat.node_tree.nodes if n.type == "TEX_IMAGE" and n.image == image]
            extra = {k: blank(f"{image.name} {k}", image.size) for k in ("sun", "position", "normal")}
            batch.append((ob, image, nodes, extra))
        # One world-space copy of the batch for all three bakes (`Joined`):
        # each bake below is handed it alone and bakes it as it is.
        joined = Joined(list(dict.fromkeys(ob for ob, *_ in batch)))
        try:
            obs = [joined.__enter__()]
            for ob, image, nodes, extra in batch:
                retarget(nodes, extra["position"])
            bake_positions(obs, scene)
            for ob, image, nodes, extra in batch:
                retarget(nodes, extra["sun"])
            if takes_sun:
                with SunOnly(scene, sun["sources"]):
                    diffuse_bake(obs)
            if takes_sun and any(unwritten_share(extra["sun"], extra["position"]) > 0.01 for *_, extra in batch) and scene.cycles.device != "CPU":
                log("sun: the sun bake left texels unwritten on the GPU; again on the CPU")
                previous_device = scene.cycles.device
                try:
                    scene.cycles.device = "CPU"
                    for ob, image, nodes, extra in batch:
                        extra["sun"].pixels.foreach_set(np.zeros(len(extra["sun"].pixels), np.float32))
                        retarget(nodes, extra["sun"])
                    with SunOnly(scene, sun["sources"]):
                        diffuse_bake(obs)
                finally:
                    scene.cycles.device = previous_device
            for ob, image, nodes, extra in batch:
                retarget(nodes, extra["normal"])
            bake_normals(obs, scene)
            for ob, image, nodes, extra in batch:
                base, at = lightmap_pixels(image), lightmap_pixels(extra["position"])
                written = (at[:, :, 3] > .5).ravel()
                if not written.any():
                    log(f"sun: {ob.name}: the position bake placed no texel")
                    retarget(nodes, image)
                    continue
                # Blender's position is (x, y, z) with z up and y away; three's
                # world is (x, z, -y).
                p = at[:, :, :3].reshape(-1, 3)[written]
                p = np.column_stack((p[:, 0], p[:, 2], -p[:, 1]))
                share = sun_bake.shelter_mask(p, sun["shelters"]).astype(np.float32)
                flat = base.reshape(-1, 4)
                if takes_sun:
                    px = lightmap_pixels(extra["sun"]).reshape(-1, 4)[written]
                    missed = float((px[:, 3] <= 0).mean())
                    if missed > 0.01:
                        raise RuntimeError(f"the sun bake left {missed:.0%} of {ob.name}'s texels unwritten")
                    lit = px[:, :3]
                else:
                    if (share > 0).any():
                        raise RuntimeError(f"{ob.name} stands behind a shelter but was not given the sun's pass")
                    lit = np.zeros((len(p), 3), np.float32)
                if air is not None:
                    n = world_normals(lightmap_pixels(extra["normal"]).reshape(-1, 4)[written, :3])
                    glow, through = np.zeros(len(p), np.float32), np.ones(len(p), np.float32)
                    for a in range(0, len(p), 1 << 20):
                        glow[a:a + (1 << 20)], through[a:a + (1 << 20)] = air.at(p[a:a + (1 << 20)], n[a:a + (1 << 20)])
                else:
                    glow, through = np.zeros(len(p), np.float32), np.ones(len(p), np.float32)
                # The bake writes irradiance over π (a sun of 1 bakes 1/π).
                flat[written, :3] += lit * (share * through)[:, None] + glow[:, None] * colour[None] / math.pi
                baked = through[share > 0]
                log(f"sun: {ob.name}: {int(written.sum()):,} texels, sun up to {float(lit.max()):.3g}"
                    + (f", the air lets {float(baked.min()):.2f}..{float(baked.max()):.2f} of the sun through where it is baked"
                       if len(baked) else ", none of it baked here")
                    + f", the lit air lights it up to {float(glow.max() * colour.max() / math.pi):.3g}")
                lit_texels += int((share > 0).sum())
                if not np.isfinite(base).all():
                    raise ValueError(f"non-finite sunlit lightmap: {ob.name}")
                image.pixels.foreach_set(base.ravel())
                retarget(nodes, image)
        finally:
            joined.__exit__(None, None, None)
            for ob, image, nodes, extra in batch:
                retarget(nodes, image)
                for img in extra.values():
                    bpy.data.images.remove(img)
    log(f"emission timing: sun pass {time.monotonic()-started:.1f}s ({len(todo)} rocks, {lit_texels:,} texels take it"
        + (f", the lit air {air.seconds:.1f}s" if air is not None else "") + ")")


def lightmap_pixels(image):
    values = np.empty(image.size[1] * image.size[0] * 4, dtype=np.float32)
    image.pixels.foreach_get(values)
    return values.reshape(image.size[1], image.size[0], 4)


def _mark(doc, maps, field):
    for mat in doc.get("materials", []):
        if mat.get("name") in maps:
            mat.setdefault("extras", {})[KEY] = maps[mat["name"]]
    if field:
        # `bake_field` hands its coefficients over as an array; JSON wants a list.
        out = dict(field)
        if "coefficients" in out:
            out["coefficients"] = np.round(np.asarray(out["coefficients"], np.float64), 6).tolist()
        doc["scenes"][doc.get("scene", 0)].setdefault("extras", {})[KEY] = out


def embed(path, maps, field):
    """Keep only our metadata, without exporting all Blender custom properties."""
    if not maps and field is None:
        return
    if path.lower().endswith(".gltf"):
        # Beside its buffer and images (scene_export.py): the JSON is the file.
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
        _mark(doc, maps, field)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, separators=(",", ":"))
        return
    with open(path, "rb") as f:
        data = f.read()
    length = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20:20+length])
    _mark(doc, maps, field)
    raw = json.dumps(doc, separators=(",", ":")).encode()
    raw += b" " * (-len(raw) % 4)
    tail = data[20+length:]
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546c67, 2, 20+len(raw)+len(tail)))
        f.write(struct.pack("<II", len(raw), 0x4e4f534a))
        f.write(raw)
        f.write(tail)
