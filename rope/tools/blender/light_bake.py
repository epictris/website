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
import sys
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
import emission_bake  # noqa: E402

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


def emit_by_vertex_colour(meshes):
    """A bouncy mushroom's gills and stem glow by their vertex paint
    (proceduralMushroom.ts `patch`), which glTF cannot say: the emission is
    multiplied by the mesh's colour attribute here, as the game's shader does,
    on every material the export marked (`emissionByVertexColor`)."""
    for ob in meshes:
        attrs = ob.data.color_attributes
        if not len(attrs):
            continue
        name = attrs[0].name
        for slot in ob.material_slots:
            mat = slot.material
            if not mat or not mat.node_tree or not mat.get("emissionByVertexColor"):
                continue
            nt = mat.node_tree
            bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if bsdf is None or any(n.type == "VERTEX_COLOR" and n.get("light_bake") for n in nt.nodes):
                continue
            paint = nt.nodes.new("ShaderNodeVertexColor")
            paint.layer_name = name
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
    bpy.context.view_layer.update()
    return [ob for ob in new if ob.type == "MESH"]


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
    ob["light_side"] = paint_side(piece)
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
    for key in ("samples", "noise_threshold"):
        if key in spec.get("settings", {}):
            scene["game_light_" + key] = spec["settings"][key]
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
    emitters = [ob for ob in objects if any(emission_bake.emits(m) for m in ob.data.materials)]
    log(f"{len(objects)} meshes, {len(rocks)} rocks, {len(emitters)} emitting, {time.monotonic() - t0:.1f}s")
    if not emitters:
        (out / "result.json").write_text(json.dumps({"lightmaps": [], "field": None, "emitters": 0, "warnings": warnings}))
        log("nothing glows: no light to bake")
        return

    # Only rocks the light can reach are worth a map: within LIGHTMAP_REACH of
    # an emitter's bounds.
    lo, hi = emitter_box(emitters, LIGHTMAP_REACH)
    reached = [ob for ob in rocks if overlaps(ob, lo, hi)]
    log(f"{len(reached)} of {len(rocks)} rocks in reach of the light")

    # The probe field: FIELD_REACH round the emitters in every direction (the
    # ball, a plant at depth), FIELD_SPACING apart as far as FIELD_CAP allows.
    # Two metres apart over a fixed slab (the scene export's) missed a
    # mushroom's light at the ball entirely (2026-11-29: E 0.011 under a
    # glowing ledge whose rock read 40).
    a, b = emitter_box(emitters, FIELD_REACH)
    scene["game_probe_min"] = [float(a[0]), float(a[2]), float(-b[1])]
    scene["game_probe_max"] = [float(b[0]), float(b[2]), float(-a[1])]
    scene["game_probe_spacing"] = FIELD_SPACING
    scene["game_probe_cap"] = FIELD_CAP

    phase("bake", f"{len(reached)} rocks")
    maps, field = emission_bake.bake(objects, set(), log, prepare_receiver=paint_uv_target, receivers=reached, solids=solids)

    phase("write")
    lightmaps = []
    for ob in reached:
        image, mat = lightmap_of(ob)
        if image is None:
            continue
        px = np.empty(image.size[0] * image.size[1] * 4, np.float32)
        image.pixels.foreach_get(px)
        # All but black: the light never reached it (a dark side, a far rock).
        if float(px.reshape(-1, 4)[:, :3].max()) < 1 / 255:
            log(f"{ob.name}: unlit, no map")
            continue
        # By place, not id: an id inside a prefab instance holds a slash.
        name = f"map-{len(lightmaps)}.png"
        image.filepath_raw = str(out / name)
        image.file_format = "PNG"
        image.save()
        lightmaps.append({"id": ob["light_rock"], "file": name, "range": maps[mat.name]["range"], "side": image.size[0]})
    header = None
    if field is not None:
        # Binary: a dense field is tens of thousands of probes, 27 numbers each.
        np.asarray(field["coefficients"], "<f4").tofile(out / FIELD_FILE)
        header = {k: v for k, v in field.items() if k != "coefficients"} | {"file": FIELD_FILE}
    (out / "result.json").write_text(json.dumps({"lightmaps": lightmaps, "field": header, "emitters": len(emitters), "warnings": warnings}))
    log(f"{len(lightmaps)} lightmaps, {'a' if field else 'no'} probe field; {time.monotonic() - t0:.1f}s")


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
