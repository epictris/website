"""A level's baked light (docs/lighting-and-surfaces.md, "Baked emission").

    blender -b --factory-startup --python light_bake.py -- <input.json> <out dir>

`input.json` (scripts/light-bake.ts) is the level's static look, piece by
piece, as the renderer draws it: each piece a plain GLB (light-bake-prep.mjs)
and three's world matrix for it (`src/formation/lightBake.ts`). This builds
that scene, lights it with nothing but its own emission (emission_bake.py:
a black world, every lamp hidden, the emitters at the export gain) and bakes

- a lightmap for each rock, laid in the rock's paint UV, the first UV map of
  every look of it, so one map serves the iteration mesh and every tier;
- the probe field the moving things and the plants are lit by.

Writes `<out>/<id>.png` per lit rock (8-bit, the log encoding of
lightmap_encoding.py) and `<out>/result.json`: {lightmaps: [{id, file, range,
side}], field, emitters, warnings}. A rock the light does not reach gets no
map.
"""

import json
import math
import sys
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
import emission_bake  # noqa: E402
import sun_bake  # noqa: E402

TAG = "[light-blender]"

# glTF (and three) is y up, z toward the viewer; Blender is z up, y away. The
# importer turns every node by this; a matrix in three's world is carried
# across by it on both sides.
GLTF_TO_BLENDER = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))

# The iteration mesh has no material: the slate's colours (formationSlate.ts
# COOL and WARM, halfway), as linear RGB, for what bounces off it.
SLATE_ALBEDO = (0.0287, 0.0331, 0.0478, 1.0)


# Metres from an emitter's bounds that a rock is given a lightmap within.
LIGHTMAP_REACH = 8
# The probe field: metres round the emitters it covers, the spacing it is
# baked at, and the most probes it may have (the spacing grows to fit).
FIELD_REACH = 3
FIELD_SPACING = .3
FIELD_CAP = 32768
FIELD_FILE = "field.bin"
# The sun in the air, for the game's shafts (sun_bake.py `shaft_volume`): one
# byte a sample, sampled half the probe field's spacing apart, at most this
# many samples.
SUN_FILE = "sun.bin"
SUN_CAP = 2_000_000
# Metres round the air the sun lights that a rock is given a lightmap within
# for it: what the sun bounces onto, and the lit air lights most.
SUN_REACH = 4
# The lattice the lit air's light on the rock is worked out on (sun_bake.py
# `AirLight`): twice the probe field's spacing, never finer than this.
AIR_SPACING = 0.5
# The lightmap's side is the paint UV's over this (the quality's `mapScale`),
# and never under MIN_MAP.
MAP_SCALE = 1
MIN_MAP = 128


# The most triangles a glowing mesh keeps in the bake (`simplify_emitters`).
EMITTER_TRIANGLES = 2000


def add_lamps(lamps):
    """The level's BAKED lights (src/formation/lightBake.ts `LightBakeLamp`),
    each a Cycles point lamp standing where the game's light rig would hang
    it, as bright and as far-reaching as three draws it:

    - 4 pi `intensity` watts: a Cycles point lamp of P watts puts P / (4 pi
      d^2) on a surface d away, three's point light of I candela I / d^2, and
      the diffuse pass this bake writes is that irradiance over pi, which the
      game multiplies back (bakedLighting.ts `wearLightmap`). No emission gain:
      the gain is what glowing surfaces cast over what they show, and a lamp
      shows nothing;
    - three's range window, (1 - (d / range)^4)^2 clamped to 0..1, on its
      strength, d the lamp's ray length (none at range 0, three's "no
      cutoff");
    - a point (radius 0): the game's light is one.

    Measured (test_light_bake.py `lamp_calibration`): 1 cd at 1 m bakes 1 / pi,
    and at a 1.5 m range 0.644 of it. Returns the lamp objects; each is tagged
    `game_baked_lamp`, which emission_bake.py's every-lamp-hidden rule
    leaves lit, and `light_piece` for the rock cache."""
    out = []
    for lamp in lamps:
        data = bpy.data.lights.new(f"lamp {lamp['id']}", "POINT")
        data.energy = 4 * np.pi * float(lamp["intensity"])
        data.color = tuple(float(c) for c in lamp["color"])
        data.shadow_soft_size = 0
        data.use_soft_falloff = False
        reach = float(lamp["range"])
        if reach > 0:
            window_falloff(data, reach)
        ob = bpy.data.objects.new(f"lamp {lamp['id']}", data)
        x, y, z = (float(v) for v in lamp["position"])
        ob.location = GLTF_TO_BLENDER @ Vector((x, y, z))
        ob["game_baked_lamp"] = True
        ob["light_piece"] = lamp["id"]
        ob["light_range"] = reach
        bpy.context.scene.collection.objects.link(ob)
        out.append(ob)
    return out


def window_falloff(light, reach):
    """Multiply `light`'s strength by three's distance window,
    clamp(1 - (d / reach)^4, 0, 1)^2, d its ray length (Light Path), so the
    lamp ends where the game's light does."""
    light.use_nodes = True
    nt = light.node_tree
    emission = next(n for n in nt.nodes if n.type == "EMISSION")
    path = nt.nodes.new("ShaderNodeLightPath")

    def math(op, a=None, b=None, clamp=False):
        n = nt.nodes.new("ShaderNodeMath")
        n.operation = op
        n.use_clamp = clamp
        for socket, v in ((n.inputs[0], a), (n.inputs[1], b)):
            if isinstance(v, (int, float)):
                socket.default_value = v
            elif v is not None:
                nt.links.new(v, socket)
        return n.outputs[0]

    ratio = math("DIVIDE", path.outputs["Ray Length"], reach)
    fourth = math("POWER", ratio, 4)
    inside = math("SUBTRACT", 1, fourth, clamp=True)
    nt.links.new(math("POWER", inside, 2), emission.inputs["Strength"])


def lamp_boxes(lamps, margin=None):
    """A Blender-space box per lamp: `margin` metres round it, or (None) as
    far as it lights (`lamp_reach`)."""
    out = []
    for ob in lamps:
        p = np.array(tuple(ob.location))
        m = lamp_reach(ob) if margin is None else margin
        out.append((p - m, p + m))
    return out


def lamp_reach(ob):
    """How far a baked lamp lights, metres: its range, or LIGHTMAP_REACH for
    one with none."""
    reach = ob.get("light_range", 0)
    return float(reach) if reach and reach > 0 else LIGHTMAP_REACH


def simplify_emitters(emitters, log, budget=EMITTER_TRIANGLES):
    """Every glowing mesh of the bake's scene - a bouncy mushroom, a patch of
    glowing decoration, an emissive model - cut down to `budget` triangles
    (Blender's collapse decimation, which carries the UVs and vertex colours
    the emission is read through across), in place of its own mesh.

    Cycles samples a glowing mesh's light triangle by triangle (its light
    tree), so what an emitter costs the bake goes with its triangles, not
    with how much light it gives: the river's 25 bouncy mushrooms are some
    42,000 each, about a million glowing triangles for what is, from a rock a
    metre off, 25 small lamps. Decimated, each keeps its shape and its spread
    of emission, and stands in the scene, blocking and bouncing, as before.
    The game draws the full mesh; only the bake's light comes from this one.

    What decimation does lose is some glowing area where the surface is
    finely folded - a bouncy mushroom's gills, bright ridges between dark
    troughs, kept 95% of their power (2026-11-29), and the maps came out 2-5%
    dim. So each material's emission is scaled by the power its faces
    emitted before over what they emit after (`emitted_power`), and every
    emitter lights the bake with the power it has in the game."""
    before = after = 0
    for ob in emitters:
        me = ob.data
        me.calc_loop_triangles()
        tris = len(me.loop_triangles)
        before += tris
        if tris <= budget:
            after += tris
            continue
        power = emitted_power(ob)
        mod = ob.modifiers.new("light emitter", "DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = budget / tris
        mod.use_collapse_triangulate = True
        bpy.context.view_layer.update()
        simple = bpy.data.meshes.new_from_object(ob.evaluated_get(bpy.context.evaluated_depsgraph_get()))
        ob.modifiers.remove(mod)
        ob.data = simple
        if me.users == 0:
            bpy.data.meshes.remove(me)
        kept = emitted_power(ob)
        for slot_index, slot in enumerate(ob.material_slots):
            if slot.material and power.get(slot_index, 0) > 0 and kept.get(slot_index, 0) > 0:
                # A copy: an imported file's materials may be another's too.
                slot.material = slot.material.copy()
                scale_emission(slot.material, power[slot_index] / kept[slot_index])
        simple.calc_loop_triangles()
        after += len(simple.loop_triangles)
    log(f"emitters: {len(emitters)} glowing meshes, {before:,} triangles, {after:,} as the bake lights with")


def emitted_power(ob):
    """What each material of `ob` emits, up to its own emission colour and
    strength, by material index: the area of its faces, times the vertex
    colour or attribute the emission follows (`emission_follows`). A map
    read through the UVs is carried across by the decimation and taken as it
    is."""
    me = ob.data
    me.calc_loop_triangles()
    n = len(me.loop_triangles)
    if not n:
        return {}
    tri = np.empty(n * 3, np.int32)
    me.loop_triangles.foreach_get("vertices", tri)
    tri = tri.reshape(-1, 3)
    loops = np.empty(n * 3, np.int32)
    me.loop_triangles.foreach_get("loops", loops)
    loops = loops.reshape(-1, 3)
    mat = np.empty(n, np.int32)
    me.loop_triangles.foreach_get("material_index", mat)
    co = np.empty(len(me.vertices) * 3, np.float64)
    me.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)
    area = np.linalg.norm(np.cross(co[tri[:, 1]] - co[tri[:, 0]], co[tri[:, 2]] - co[tri[:, 0]]), axis=1) / 2
    paints = {}

    def paint_of(follows):
        """Each triangle's mean of the attribute (its channels averaged)."""
        if follows not in paints:
            kind, name = follows
            attr = me.color_attributes[name] if kind == "colour" else me.attributes[name]
            width = 4 if kind == "colour" else len(attr.data[0].vector) if len(attr.data) else 3
            col = np.empty(len(attr.data) * width, np.float32)
            attr.data.foreach_get("color" if kind == "colour" else "vector", col)
            col = col.reshape(-1, width)[:, :3].mean(axis=1)
            paints[follows] = col[loops if attr.domain == "CORNER" else tri].mean(axis=1)
        return paints[follows]

    out = {}
    for i, slot in enumerate(ob.material_slots):
        sel = mat == i
        if not sel.any():
            continue
        follows = emission_follows(ob, slot.material)
        out[i] = float((area[sel] * (paint_of(follows)[sel] if follows else 1)).sum())
    return out


def scale_emission(mat, k):
    """Multiply `mat`'s emission strength by `k`, linked or not."""
    nt = mat.node_tree
    for node in list(nt.nodes):
        key = "Emission Strength" if node.type == "BSDF_PRINCIPLED" else "Strength" if node.type == "EMISSION" else None
        if key is None:
            continue
        socket = node.inputs[key]
        if socket.is_linked:
            scale = nt.nodes.new("ShaderNodeMath")
            scale.operation = "MULTIPLY"
            scale.inputs[1].default_value = k
            nt.links.new(socket.links[0].from_socket, scale.inputs[0])
            nt.links.new(scale.outputs[0], socket)
        else:
            socket.default_value *= k


def emission_follows(ob, mat):
    """The attribute `mat`'s emission is multiplied by on `ob`, or None: the
    mesh's colour attribute where the export marked the material
    `emissionByVertexColor` (a bouncy mushroom's gills and stem), or the float
    attribute it names in `emissionByAttribute` (a glow plant's `_GLOW`,
    scripts/grownGlb.ts), as ("colour" | "attribute", name)."""
    if not mat:
        return None
    if mat.get("emissionByVertexColor") and len(ob.data.color_attributes):
        return ("colour", ob.data.color_attributes[0].name)
    name = mat.get("emissionByAttribute")
    if name and name in ob.data.attributes:
        return ("attribute", name)
    return None


def emit_by_vertex_colour(meshes):
    """A bouncy mushroom's gills and stem glow by their vertex paint
    (proceduralMushroom.ts `patch`), and a glow plant by its per-vertex glow
    (render3d/glowFlora.ts), which glTF cannot say: the emission is multiplied
    by the attribute here, as the game's shader does, on every material the
    export marked (`emission_follows`)."""
    for ob in meshes:
        for slot in ob.material_slots:
            mat = slot.material
            follows = emission_follows(ob, mat)
            if follows is None or not mat.node_tree:
                continue
            nt = mat.node_tree
            bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if bsdf is None or any(n.type in ("VERTEX_COLOR", "ATTRIBUTE") and n.get("light_bake") for n in nt.nodes):
                continue
            kind, name = follows
            if kind == "colour":
                paint = nt.nodes.new("ShaderNodeVertexColor")
                paint.layer_name = name
            else:
                paint = nt.nodes.new("ShaderNodeAttribute")
                paint.attribute_type = "GEOMETRY"
                paint.attribute_name = name
            paint["light_bake"] = True
            socket = bsdf.inputs["Emission Color"]
            mix = nt.nodes.new("ShaderNodeMix")
            mix.data_type = "RGBA"
            mix.blend_type = "MULTIPLY"
            mix.inputs["Factor"].default_value = 1
            if socket.is_linked:
                nt.links.new(socket.links[0].from_socket, mix.inputs["A"])
            else:
                mix.inputs["A"].default_value = socket.default_value
            nt.links.new(paint.outputs["Color"], mix.inputs["B"])
            nt.links.new(mix.outputs["Result"], socket)


def log(msg):
    print(f"{TAG} {msg}", flush=True)


def phase(name, note=""):
    """scripts/light-bake.ts turns these into its own steps."""
    print(f"{TAG} phase {name}: {note}", flush=True)


def clear_scene():
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)


def import_piece(piece):
    """The piece's objects, placed, and its meshes."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=piece["glb"], import_shading="NORMALS", merge_vertices=False)
    new = [ob for ob in bpy.data.objects if ob not in before]
    three = Matrix([piece["matrix"][i::4] for i in range(4)])
    world = GLTF_TO_BLENDER @ three @ GLTF_TO_BLENDER.inverted()
    for ob in new:
        if ob.parent is None:
            ob.matrix_world = world @ ob.matrix_world
        ob["light_piece"] = piece["id"]
        ob["light_kind"] = piece["kind"]
    bpy.context.view_layer.update()
    return [ob for ob in new if ob.type == "MESH"]


def share_images():
    """One image for every copy of the same one: each piece's file carries its
    own maps, and every grown fern or ivy carries the whole leaf atlas
    (scripts/grownGlb.ts), which Blender and Cycles would otherwise hold once
    per plant. Images are the same when their packed bytes and the way they
    are read (colour space, alpha) are."""
    import hashlib
    first = {}
    shared = 0
    for image in list(bpy.data.images):
        if image.packed_file is None:
            continue
        key = (hashlib.sha256(image.packed_file.data).hexdigest(), image.colorspace_settings.name, image.alpha_mode)
        if key not in first:
            first[key] = image
            continue
        image.user_remap(first[key])
        bpy.data.images.remove(image)
        shared += 1
    return shared


def slate_material():
    mat = bpy.data.materials.get("light.slate")
    if mat:
        return mat
    mat = bpy.data.materials.new("light.slate")
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = SLATE_ALBEDO
    bsdf.inputs["Roughness"].default_value = 0.8
    return mat


def quiet(meshes):
    """A piece a waking light drives: dark in the bake, as it is until the
    ball comes near. It still occludes and bounces."""
    for ob in meshes:
        for slot in ob.material_slots:
            mat = slot.material
            if not mat or not mat.node_tree:
                continue
            for node in mat.node_tree.nodes:
                if node.type == "BSDF_PRINCIPLED":
                    socket = node.inputs["Emission Strength"]
                    for link in list(socket.links):
                        mat.node_tree.links.remove(link)
                    socket.default_value = 0
                elif node.type == "EMISSION":
                    node.inputs["Strength"].default_value = 0


def rock(meshes, piece):
    """One receiver for a rock: its meshes joined (one lightmap per rock), a
    Principled material on every slot, its paint UV first. None for a rock
    generated before the paint UV, which has nowhere to lay a map: it still
    stands in the bake and takes the probe field."""
    if not all(ob.data.uv_layers for ob in meshes):
        return None
    for ob in meshes:
        if not ob.material_slots:
            ob.data.materials.append(slate_material())
        for slot in ob.material_slots:
            if not slot.material or not slot.material.node_tree or not any(n.type == "BSDF_PRINCIPLED" for n in slot.material.node_tree.nodes):
                slot.material = slate_material()
    if len(meshes) > 1:
        emission_bake.select(meshes)
        bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active if len(meshes) > 1 else meshes[0]
    ob.name = f"rock {piece['id']}"
    ob["light_rock"] = piece["id"]
    # The paint UV's side, over the quality's scale.
    ob["light_side"] = max(MIN_MAP, paint_side(piece) // MAP_SCALE)
    return ob


def paint_side(piece):
    """The paint UV's map side: the build's record (meta.json `paintMap`), or,
    for a rock built before it was recorded, `paint_unwrap`'s own rule
    (render.colour_maps) asked of the rock it was made on, the saved rock in
    the store, which carries the caps the export set on it."""
    if piece.get("side"):
        return int(piece["side"])
    from formations import render
    with bpy.data.libraries.load(piece["rock"]) as (src, dst):
        dst.objects = [n for n in src.objects if n == "SceneryRock"]
    if not dst.objects:
        raise ValueError(f"{piece['rock']} holds no SceneryRock")
    host = dst.objects[0]
    try:
        area = np.empty(len(host.data.polygons))
        host.data.polygons.foreach_get("area", area)
        return int(render.colour_maps(host, float(area.sum()))[0])
    finally:
        mesh = host.data
        bpy.data.objects.remove(host)
        bpy.data.meshes.remove(mesh)


def paint_uv_target(ob, scene, log=print):
    """emission_bake's receiver preparation, laid in the paint UV instead of
    a fresh unwrap: the lightmap UV is a copy of the first map, its side the
    paint UV's own (`paint_unwrap`), whose packing gap is sized for it."""
    mesh = ob.data
    paint = mesh.uv_layers[0]
    if emission_bake.UV in mesh.uv_layers:
        mesh.uv_layers.remove(mesh.uv_layers[emission_bake.UV])
    data = np.empty(2 * len(mesh.loops), np.float32)
    paint.data.foreach_get("uv", data)
    mesh.uv_layers.new(name=emission_bake.UV).data.foreach_set("uv", data)
    side = int(ob["light_side"])
    log(f"lightmap: {ob.name}: paint UV, {side}x{side}")
    return [(side, list(range(len(ob.material_slots))))]


def main():
    argv = sys.argv[sys.argv.index("--") + 1:]
    spec = json.loads(Path(argv[0]).read_text())
    out = Path(argv[1])
    out.mkdir(parents=True, exist_ok=True)
    t0 = time.monotonic()
    scene = bpy.context.scene
    settings = spec.get("settings", {})
    for key in ("samples", "noise_threshold"):
        if key in settings:
            scene["game_light_" + key] = settings[key]
    # The quality's (src/formation/lightBake.ts LIGHT_BAKE_QUALITIES).
    global MAP_SCALE
    MAP_SCALE = int(settings.get("map_scale", 1))
    field_spacing = float(settings.get("field_spacing", FIELD_SPACING))
    settings["air"] = {k: spec.get(k) for k in ("sun", "shelters", "fog")}
    clear_scene()

    phase("scene", f"{len(spec['pieces'])} pieces")
    # `solids`: every rock, closed, which a probe may stand inside.
    objects, rocks, solids, warnings = [], [], [], []
    for piece in spec["pieces"]:
        meshes = import_piece(piece)
        if not meshes:
            continue
        if piece.get("vertex_colour_emission"):
            emit_by_vertex_colour(meshes)
        if not piece["glow"]:
            quiet(meshes)
        ob = rock(meshes, piece) if piece["kind"] == "formation" else None
        if ob is not None:
            objects.append(ob)
            rocks.append(ob)
            solids.append(ob)
            continue
        if piece["kind"] == "formation":
            warnings.append(f"rock {piece['id']} has no paint UV (generated before it): Generate it again to light it")
            for m in meshes:
                if not m.material_slots:
                    m.data.materials.append(slate_material())
            solids.extend(meshes)
        objects.extend(meshes)
    log(f"{share_images()} images shared with an identical one")
    emitters = [ob for ob in objects if any(emission_bake.emits(m) for m in ob.data.materials)]
    lamps = add_lamps(spec.get("lamps", []))
    log(f"{len(objects)} meshes, {len(rocks)} rocks, {len(emitters)} emitting, {len(lamps)} baked lamps, {time.monotonic() - t0:.1f}s")

    # The sun behind the shelters (sun_bake.py): the shelters' walls stand in
    # the scene for every pass, as the cave's front does; the sun lights only
    # its own. The air is not in the scene: Cycles cannot carry a bake ray
    # that starts inside a volume, so sun_bake.py marches it (`AirLight`).
    sun, shafts = None, None
    walls = sun_bake.add_shelter_walls(spec.get("shelters", []))
    fog = spec.get("fog", [])
    scene_lo, scene_hi = scene_bounds(objects)
    objects.extend(walls)
    # A wall is closed: a probe inside one is filled from its neighbours.
    solids.extend(walls)
    # The sun in the AIR is every fog region's (`shaft_volume`); ON the rock
    # it is baked behind the shelters alone, where the game's live sun is off,
    # fog or none (`sheltered_sunlit_box`).
    shelters = spec.get("shelters") or []
    if spec.get("sun") and (fog or shelters):
        sun_lamp = sun_bake.add_sun(spec["sun"])
        toward = -np.asarray(spec["sun"]["direction"], float)
        toward /= np.linalg.norm(toward)
        started = time.monotonic()
        occluders = [ob for ob in objects if ob.type == "MESH"
                     # A plant's leaves are cut from cards by their alpha, which a ray
                     # through the BVH cannot see: they shade the lightmaps, not the air.
                     and ob.get("light_kind") != "grown"]
        tree = sun_bake.occluder_tree(occluders)
        shafts = None
        if fog:
            shafts = sun_bake.shaft_volume(tree, toward, fog, *fog_box(fog, scene_lo, scene_hi),
                                           field_spacing / 2, SUN_CAP, log)
        covered = shelter_box(shelters, scene_lo, scene_hi) if shelters else None
        sheltered = sun_bake.sheltered_sunlit_box(tree, toward, shelters, *covered) if covered else None
        log(f"sun timing: shaft volume {time.monotonic() - started:.1f}s")
        if shafts is None and sheltered is None:
            log("sun: no air sees the sun, in a fog region or behind a shelter")
            sun_lamp.hide_render = True
        else:
            box = (np.asarray(shafts["min"]), np.asarray(shafts["max"])) if shafts is not None else None
            sun = {"shelters": shelters, "box": box, "sheltered": sheltered, "covered": covered,
                   "toward": toward, "fog": fog,
                   # The sun's irradiance, colour by colour (three's linear).
                   "light": (np.asarray(spec["sun"]["color"], float) * float(spec["sun"]["intensity"])).tolist(),
                   "air": (sun_bake.AirLight(tree, sun_bake.AirVolume(shafts, fog), toward, fog,
                                             max(2 * field_spacing, AIR_SPACING), log) if shafts is not None else None)}

    if not emitters and not lamps and sun is None:
        (out / "result.json").write_text(json.dumps({"lightmaps": [], "field": None, "emitters": 0, "warnings": warnings}))
        log("nothing glows: no light to bake")
        return

    # Only rocks the light can reach are worth a map: within LIGHTMAP_REACH of
    # an emitter's bounds, or within a baked lamp's reach of it, or within
    # SUN_REACH of the air the sun lights, in a fog region or behind a shelter.
    boxes = ([emitter_box(emitters, LIGHTMAP_REACH)] if emitters else []) + lamp_boxes(lamps)
    sun_boxes = (([blender_box(*sun["box"], SUN_REACH)] if sun and sun["box"] is not None else [])
                 + ([blender_box(*sun["sheltered"], SUN_REACH)] if sun and sun["sheltered"] is not None else []))
    reached = [ob for ob in rocks if any(overlaps(ob, lo, hi) for lo, hi in boxes + sun_boxes)]
    if sun:
        sun["receivers"] = [ob for ob in reached if any(overlaps(ob, lo, hi) for lo, hi in sun_boxes)]
        # Only these take the sun itself (a Cycles pass); the rest of the
        # receivers take the lit air's light alone.
        edge = sun_bake.SHELTER_EDGE
        sun["sunlit"] = ({ob for ob in sun["receivers"] if overlaps(ob, *blender_box(*sun["covered"], edge))}
                         if sun["covered"] is not None else set())
    log(f"{len(reached)} of {len(rocks)} rocks in reach of the light"
        + (f", {len(sun['receivers'])} of them in the sun's" if sun else ""))

    # The probe field: FIELD_REACH round the emitters and the lamps in every
    # direction (the ball, a plant at depth), FIELD_SPACING apart as far as
    # FIELD_CAP allows. Two metres apart over a fixed slab (the scene
    # export's) missed a mushroom's light at the ball entirely (2026-11-29:
    # E 0.011 under a glowing ledge whose rock read 40).
    # The field covers the sun's air behind the shelters, not every fog
    # region's: spread over the level, its spacing would grow past what the
    # glow round the emitters needs (FIELD_CAP).
    field_boxes = (([emitter_box(emitters, FIELD_REACH)] if emitters else []) + lamp_boxes(lamps, FIELD_REACH)
                   + ([blender_box(*sun["sheltered"], 0)] if sun and sun["sheltered"] is not None else []))
    if not field_boxes and sun and sun["box"] is not None:
        # Nothing glows and no shelter: the field lights what stands in the
        # lit air.
        field_boxes = [blender_box(*sun["box"], 0)]
    a = np.min([lo for lo, _ in field_boxes], axis=0)
    b = np.max([hi for _, hi in field_boxes], axis=0)
    scene["game_probe_min"] = [float(a[0]), float(a[2]), float(-b[1])]
    scene["game_probe_max"] = [float(b[0]), float(b[2]), float(-a[1])]
    scene["game_probe_spacing"] = field_spacing
    scene["game_probe_cap"] = FIELD_CAP

    # A rock whose surroundings are as they were at an earlier bake takes
    # that bake's map (`RockCache`); it still stands in this one.
    cache = RockCache(settings["cache"], spec["pieces"] + spec.get("lamps", []), objects + lamps, settings,
                      daylit=sun["receivers"] if sun else ()) if settings.get("cache") else None
    cached = {}
    if cache is not None:
        for ob in reached:
            hit = cache.get(ob)
            if hit is not None:
                cached[ob.name] = hit
        log(f"{len(cached)} of {len(reached)} rocks from the cache")
    receivers = [ob for ob in reached if ob.name not in cached]

    # What glows, made light enough to light with (`simplify_emitters`):
    # after the cache's keys, which name the pieces as the level has them.
    started = time.monotonic()
    simplify_emitters(emitters, log, int(settings.get("emitter_triangles", EMITTER_TRIANGLES)))
    log(f"emission timing: simplify the emitters {time.monotonic() - started:.1f}s")

    phase("bake", f"{len(receivers)} rocks")
    if sun is not None:
        sun["receivers"] = [ob for ob in sun["receivers"] if ob in receivers]
    maps, field = emission_bake.bake(objects, set(), log, prepare_receiver=paint_uv_target, receivers=receivers,
                                     solids=solids, sun=sun)

    phase("write")
    lightmaps = []
    for ob in reached:
        if ob.name in cached:
            hit = cached[ob.name]
            if hit.get("map"):
                name = f"map-{len(lightmaps)}.png"
                import shutil
                shutil.copyfile(hit["map"], out / name)
                lightmaps.append({"id": ob["light_rock"], "file": name, "range": hit["range"], "side": hit["side"]})
            continue
        image, mat = lightmap_of(ob) if ob in receivers else (None, None)
        px = None
        if image is not None:
            px = np.empty(image.size[0] * image.size[1] * 4, np.float32)
            image.pixels.foreach_get(px)
        # All but black: the light never reached it (a dark side, a far rock).
        if px is None or float(px.reshape(-1, 4)[:, :3].max()) < 1 / 255:
            log(f"{ob.name}: unlit, no map")
            if cache is not None:
                cache.put(ob)
            continue
        # By place, not id: an id inside a prefab instance holds a slash.
        name = f"map-{len(lightmaps)}.png"
        image.filepath_raw = str(out / name)
        image.file_format = "PNG"
        image.save()
        lightmaps.append({"id": ob["light_rock"], "file": name, "range": maps[mat.name]["range"], "side": image.size[0]})
        if cache is not None:
            cache.put(ob, out / name, maps[mat.name]["range"], image.size[0])
    header = None
    if field is not None:
        # Binary: a dense field is tens of thousands of probes, 27 numbers each.
        np.asarray(field["coefficients"], "<f4").tofile(out / FIELD_FILE)
        header = {k: v for k, v in field.items() if k != "coefficients"} | {"file": FIELD_FILE}
    sun_header = None
    if shafts is not None:
        np.round(np.clip(shafts["values"], 0, 1) * 255).astype(np.uint8).tofile(out / SUN_FILE)
        sun_header = {"version": 1, "min": shafts["min"], "max": shafts["max"], "size": shafts["size"], "file": SUN_FILE}
    (out / "result.json").write_text(json.dumps({"lightmaps": lightmaps, "field": header, "sun": sun_header,
                                                 # The sun baked on the rock behind the shelters, so the
                                                 # game takes its live sun off there, shafts or none.
                                                 "sunOnRock": bool(sun is not None and sun["sheltered"] is not None),
                                                 "emitters": len(emitters), "warnings": warnings}))
    log(f"{len(lightmaps)} lightmaps, {'a' if field else 'no'} probe field; {time.monotonic() - t0:.1f}s")


class RockCache:
    """Each rock's map, kept by what it was baked from, so a bake re-bakes
    only the rocks whose surroundings changed (docs/lighting-and-surfaces.md
    "Baked emission").

    A rock's key: the bake's code (these files, and Blender's version), the
    quality's samples and map scale, the rock's map side, and every
    piece of the scene - itself included - whose bounds come within
    LIGHTMAP_REACH of the rock's: what lights it from within the reach that
    gives it a map at all, and what stands between. A change farther away does not re-bake it;
    light from past the reach is the bake's own approximation already.
    The sun behind the shelters (the sun, the shelters and the fog) is in
    the key of the rocks it lights (`daylit`) alone: a fog
    edited in a cave does not re-bake every rock of the level.

    An entry is a folder named by its key, written whole or not at all: a map
    and its range and side, or a rock the light did not reach (no map).
    Nothing in it is ever wrong for its key, so the folder can be cleared at
    any time, and only costs bakes."""

    CODE = ("light_bake.py", "emission_bake.py", "sun_bake.py", "lightmap_encoding.py", "lightmap_denoise.py", "emission_strength.py",
            "emission_gain.json", "native/src/fill.cpp")

    def __init__(self, root, pieces, objects, settings, daylit=()):
        import hashlib
        self.root = Path(root)
        here = Path(__file__).resolve().parent
        digest = hashlib.sha256(bpy.app.version_string.encode())
        for name in self.CODE:
            digest.update(name.encode())
            digest.update((here / name).read_bytes())
        self.code = digest.hexdigest()
        self.settings = {"samples": settings.get("samples"), "map_scale": settings.get("map_scale", 1),
                         "emitter_triangles": int(settings.get("emitter_triangles", EMITTER_TRIANGLES))}
        self.air = settings.get("air") or {}
        self.daylit = {ob.name for ob in daylit}
        # The shelters' walls stand in every pass, in the way of the lamps
        # and the glow too: in the key of every rock near one.
        self.walls = [np.array([tuple(ob.matrix_world @ Vector(c)) for c in ob.bound_box]) for ob in objects
                      if ob.get("game_shelter_wall")]
        self.walls = [(w.min(axis=0), w.max(axis=0)) for w in self.walls]
        # What a piece is, without where its files were unpacked to.
        self.pieces = {p["id"]: {k: v for k, v in p.items() if k not in ("glb", "rock")} for p in pieces}
        by_piece = {}
        for ob in objects:
            pid = ob.get("light_piece")
            if pid is None:
                continue
            if ob.get("game_baked_lamp"):
                # A lamp is as big as it reaches: a rock it lights from past
                # LIGHTMAP_REACH is still near it.
                (lo, hi), = lamp_boxes([ob])
            else:
                pts = np.array([tuple(ob.matrix_world @ Vector(c)) for c in ob.bound_box])
                lo, hi = pts.min(axis=0), pts.max(axis=0)
            was = by_piece.get(pid)
            by_piece[pid] = (lo, hi) if was is None else (np.minimum(was[0], lo), np.maximum(was[1], hi))
        self.bounds = by_piece

    def key(self, ob):
        import hashlib
        lo, hi = self.bounds[ob["light_piece"]]
        lo, hi = lo - LIGHTMAP_REACH, hi + LIGHTMAP_REACH
        near = sorted(pid for pid, (a, b) in self.bounds.items() if np.all(b >= lo) and np.all(a <= hi))
        payload = {"code": self.code, "settings": self.settings, "side": int(ob["light_side"]), "rock": ob["light_rock"],
                   "near": [self.pieces[pid] for pid in near if pid in self.pieces]}
        if ob.name in self.daylit:
            payload["air"] = self.air
        elif any(np.all(b >= lo) and np.all(a <= hi) for a, b in self.walls):
            payload["shelters"] = self.air.get("shelters")
        return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()

    def get(self, ob):
        """The entry for `ob` as it is now, or None: {"map": path or None,
        "range", "side"}."""
        entry = self.root / self.key(ob)
        try:
            meta = json.loads((entry / "meta.json").read_text())
        except (OSError, ValueError):
            return None
        if meta.get("map"):
            meta["map"] = str(entry / meta["map"])
            if not Path(meta["map"]).exists():
                return None
        return meta

    def put(self, ob, image_path=None, range_=None, side=None):
        import os
        import shutil
        key = self.key(ob)
        entry = self.root / key
        if entry.exists():
            return
        self.root.mkdir(parents=True, exist_ok=True)
        stage = self.root / f".{key}.{os.getpid()}"
        shutil.rmtree(stage, ignore_errors=True)
        stage.mkdir()
        meta = {"map": None}
        if image_path is not None:
            shutil.copyfile(image_path, stage / "map.png")
            meta = {"map": "map.png", "range": range_, "side": side}
        (stage / "meta.json").write_text(json.dumps(meta))
        try:
            os.replace(stage, entry)
        except OSError:
            # Another bake put the same entry first.
            shutil.rmtree(stage, ignore_errors=True)


def scene_bounds(objects):
    """Three's-world box round every object of the scene."""
    pts = np.array([tuple(ob.matrix_world @ Vector(c)) for ob in objects for c in ob.bound_box])
    lo, hi = pts.min(axis=0), pts.max(axis=0)
    # Blender (x, y, z) is three's (x, z, -y).
    return np.array((lo[0], lo[2], -hi[1])), np.array((hi[0], hi[2], -lo[1]))


def fog_box(fog, scene_lo, scene_hi):
    """Three's-world box round every fog region's air, within the scene: its
    outline's extent on the plane (a turned rectangle's corners), from its
    `begin` to its `end`."""
    def extent(r):
        if r["circle"]:
            return r["hw"], r["hw"]
        c, s = abs(math.cos(r["rot"])), abs(math.sin(r["rot"]))
        return r["hw"] * c + r["hh"] * s, r["hw"] * s + r["hh"] * c
    reach = [extent(r) for r in fog]
    # As deep as the deepest region's air goes: no further where every region
    # ends (`depth`), which is what keeps the sun's air from being worked out
    # past it.
    deepest = scene_lo[2] if any(r.get("end") is None for r in fog) else min(float(r["end"]) for r in fog)
    lo = np.array((min(r["x"] - e[0] for r, e in zip(fog, reach)), min(-r["y"] - e[1] for r, e in zip(fog, reach)), deepest))
    hi = np.array((max(r["x"] + e[0] for r, e in zip(fog, reach)), max(-r["y"] + e[1] for r, e in zip(fog, reach)),
                   max(r["begin"] if r.get("begin") is not None else scene_hi[2] for r in fog)))
    return np.maximum(lo, scene_lo), np.minimum(hi, scene_hi)


def shelter_box(shelters, scene_lo, scene_hi):
    """Three's-world box where the sun may be baked: behind the shelters'
    outlines, within the scene."""
    pts = np.concatenate([np.asarray(s["outline"], float) for s in shelters])
    front = max(float(s["front"]) for s in shelters)
    lo = np.maximum(np.array((pts[:, 0].min(), pts[:, 1].min(), scene_lo[2])), scene_lo)
    hi = np.minimum(np.array((pts[:, 0].max(), pts[:, 1].max(), front)), scene_hi)
    return lo, hi


def blender_box(lo, hi, margin):
    """A three's-world box as a Blender-space one, `margin` metres out."""
    a, b = sun_bake.to_blender(lo), sun_bake.to_blender(hi)
    return np.minimum(a, b) - margin, np.maximum(a, b) + margin


def emitter_box(emitters, margin):
    """Blender-space box around the emitters, `margin` metres out."""
    pts = np.array([tuple(ob.matrix_world @ Vector(c)) for ob in emitters for c in ob.bound_box])
    return pts.min(axis=0) - margin, pts.max(axis=0) + margin


def overlaps(ob, lo, hi):
    pts = np.array([tuple(ob.matrix_world @ Vector(c)) for c in ob.bound_box])
    return bool(np.all(pts.max(axis=0) >= lo) and np.all(pts.min(axis=0) <= hi))


def lightmap_of(ob):
    """The encoded map emission_bake wired into the rock's materials, and the
    material its range is recorded under."""
    for slot in ob.material_slots:
        mat = slot.material
        if not mat or not mat.node_tree:
            continue
        for node in mat.node_tree.nodes:
            if node.type == "TEX_IMAGE" and node.image and node.image.get("generated_by") == "tools/blender/emission_bake.py":
                return node.image, mat
    return None, None


if __name__ == "__main__":
    main()
