"""The Blender half of the glow flora parity check (src/foliage/glow.ts against
tools/blender/foliage/glowgrow.py). On demand, not part of the suite:

    blender -b public/generated/<host>/rock.blend --factory-startup --python-exit-code 1 \
        --python scripts/foliage-parity/glow.py -- OUT_DIR [CASE ...]
    bun scripts/foliage-parity/glow.ts OUT_DIR

Plants glow patches on the rock the way decoration_prepare.py does
(`ops.create_plant("GLOW", ...)`, the settings, `ops.rebuild`), each at a
root found by a ray straight down onto the rock's top, with the rock stood at
a depth behind the play plane (so the detail budget is not zero for every
case), and writes into OUT_DIR the rock's triangles as the add-on's BVH held
them (float32), each case's inputs and timing (meta.json), and what it grew:
the mesh's vertices in the world, its triangles, `Col`, the corner normals
and the `_GLOW/_GILL/_SWAY/_EXTRA` attributes (raw float64/int32 arrays).
CASE names pick a subset."""

import json
import sys
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

ROPE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROPE / "tools" / "blender"))

import foliage  # noqa: E402
from foliage import ops  # noqa: E402
from foliage.surface import Surface  # noqa: E402

SCHEMA = json.loads((ROPE / "src" / "level" / "decorationSchema.json").read_text())
GLOW_KEYS = [k for k in SCHEMA["fields"]["foliage"] if k.startswith("glow_") and k not in ("glow_color", "glow_strength")]

# (name, rock depth behind the plane in metres (Blender +y), root offset from
# the rock's top centre as fractions of its half extents, seed, settings)
CASES = [
    ("grove-pastel", 0.0, (0.0, 0.0), 7, {"glow_kind": "GROVE", "glow_palette": "PASTEL"}),
    ("grove-toxic-mid", 0.0, (0.3, -0.2), 12345, {"glow_kind": "GROVE", "glow_palette": "TOXIC", "glow_detail": "1"}),
    ("grove-deep", 6.0, (-0.2, 0.25), 2053778603, {"glow_kind": "GROVE", "glow_palette": "PASTEL"}),
    ("grove-edge", 0.0, (0.75, 0.0), 135470907, {"glow_kind": "GROVE", "glow_palette": "EMBER", "glow_grove_width": 1.6}),
    ("grove-edits", 0.0, (0.0, 0.0), 7, {"glow_kind": "GROVE", "glow_palette": "PASTEL",
                                         "glow_edits": json.dumps({"0": {"height": 0.4, "capRadius": 0.12}, "3": {"glow": 2.0}})}),
    ("mushroom-pastel", 0.0, (0.1, 0.1), 42, {"glow_kind": "MUSHROOM", "glow_palette": "PASTEL"}),
    ("mushroom-moon-low-free", 0.0, (-0.3, 0.0), 99, {"glow_kind": "MUSHROOM", "glow_palette": "MOONLIGHT", "glow_detail": "2",
                                                     "glow_collisions": False, "glow_mushroom_count": 22}),
    ("mushroom-deep", 9.0, (0.0, -0.3), 5, {"glow_kind": "MUSHROOM", "glow_palette": "EMBER", "glow_mushroom_size": 0.9}),
    ("lantern-ember", 0.0, (0.2, 0.0), 3, {"glow_kind": "LANTERN", "glow_palette": "EMBER"}),
    ("lantern-pastel-mid-free", 0.0, (0.0, 0.3), 8, {"glow_kind": "LANTERN", "glow_palette": "PASTEL", "glow_detail": "1",
                                                     "glow_collisions": False}),
    ("fern-moon", 0.0, (-0.1, -0.1), 5, {"glow_kind": "FERN", "glow_palette": "MOONLIGHT", "glow_fern_count": 3}),
    ("fern-toxic-low", 0.0, (0.25, 0.25), 77, {"glow_kind": "FERN", "glow_palette": "TOXIC", "glow_detail": "2"}),
    ("reed-pastel", 0.0, (0.0, 0.0), 11, {"glow_kind": "REED", "glow_palette": "PASTEL", "glow_reed_count": 5}),
    ("reed-ember-mid-free", 0.0, (-0.25, 0.1), 2024, {"glow_kind": "REED", "glow_palette": "EMBER", "glow_detail": "1",
                                                      "glow_collisions": False}),
]


def main():
    argv = sys.argv[sys.argv.index("--") + 1:]
    out = Path(argv[0])
    pick = set(argv[1:])
    out.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    host = bpy.data.objects["SceneryRock"]
    foliage.register()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    meta = {"cases": [], "surfaces": {}}
    surfaces = {}
    for name, depth, (fx, fy), seed, settings in CASES:
        if pick and name not in pick:
            continue
        host.matrix_world = Matrix.Translation((0.0, depth, 0.0))
        bpy.context.view_layer.update()
        key = f"{depth:g}"
        if key not in surfaces:
            surf = Surface.from_object(host, depsgraph)
            surfaces[key] = surf
            co = np.asarray(surf.co, dtype=np.float32).astype(np.float64)
            co.tofile(out / f"surface-{key}.co.f64")
            np.asarray(surf.tri, dtype=np.int32).tofile(out / f"surface-{key}.tri.i32")
            meta["surfaces"][key] = {"points": len(co), "triangles": len(surf.tri)}
        surf = surfaces[key]
        lo, hi = surf.co.min(axis=0), surf.co.max(axis=0)
        cx, cy = (lo[0] + hi[0]) / 2 + fx * (hi[0] - lo[0]) / 2, (lo[1] + hi[1]) / 2 + fy * (hi[1] - lo[1]) / 2
        bvh = BVHTree.FromPolygons(surf.co.tolist(), surf.tri.tolist(), all_triangles=True)
        loc, nrm, _i, _d = bvh.ray_cast(Vector((cx, cy, hi[2] + 1.0)), Vector((0.0, 0.0, -1.0)), 1e4)
        case = {"name": name, "surface": key, "seed": seed, "settings": settings}
        if loc is None:
            case["error"] = "no rock under the root"
            meta["cases"].append(case)
            continue
        if nrm.z < 0:
            nrm = -nrm
        ob = ops.create_plant("GLOW", host, scene, loc, nrm, Vector((0.0, -1.0, 0.0)))
        s = ob.foliage
        s.live = False
        for k, v in settings.items():
            setattr(s, k, v)
        s.seed = seed
        case["settings"] = {k: getattr(s, k) for k in GLOW_KEYS + ["glow_edits"]}
        t0 = time.perf_counter()
        stats = ops.rebuild(ob, depsgraph, {host.name: surf}, [ob])
        case["ms"] = (time.perf_counter() - t0) * 1000.0
        case["matrix"] = [v for row in ob.matrix_world for v in row]
        if stats is None:
            case["error"] = s.status
        else:
            me = ob.data
            n = len(me.vertices)
            co = np.empty(n * 3, dtype=np.float32)
            me.vertices.foreach_get("co", co)
            m = np.array(ob.matrix_world, dtype=np.float64)
            world = co.reshape(-1, 3).astype(np.float64) @ m[:3, :3].T + m[:3, 3]
            world.tofile(out / f"{name}.position.f64")
            me.calc_loop_triangles()
            tri = np.empty(len(me.loop_triangles) * 3, dtype=np.int32)
            me.loop_triangles.foreach_get("vertices", tri)
            tri.tofile(out / f"{name}.index.i32")
            col = np.empty(n * 4, dtype=np.float32)
            me.color_attributes["Col"].data.foreach_get("color", col)
            col.reshape(-1, 4)[:, :3].astype(np.float64).tofile(out / f"{name}.color.f64")
            # The corner normals, one vertex's from its first corner.
            cn = np.empty(len(me.loops) * 3, dtype=np.float32)
            me.corner_normals.foreach_get("vector", cn)
            corner_vert = np.empty(len(me.loops), dtype=np.int32)
            me.loops.foreach_get("vertex_index", corner_vert)
            vn = np.zeros((n, 3))
            vn[corner_vert[::-1]] = cn.reshape(-1, 3)[::-1]
            (vn @ m[:3, :3].T).tofile(out / f"{name}.normal.f64")
            for attr, size in (("_GLOW", 3), ("_GILL", 3), ("_SWAY", 3), ("_EXTRA", 2)):
                a = np.empty(n * size, dtype=np.float32)
                me.attributes[attr].data.foreach_get("vector", a)
                a.astype(np.float64).tofile(out / f"{name}.{attr.lower()}.f64")
            case.update(vertices=n, triangles=len(tri) // 3, parts=s.parts, remaining=s.glow_remaining, dropped=s.glow_dropped,
                        build_ms=s.build_ms)
        meta["cases"].append(case)
        print(f"{name}: {case.get('vertices')} vertices, {case.get('triangles')} triangles, {case['ms']:.0f} ms {case.get('error', '')}",
              flush=True)
        bpy.data.objects.remove(ob)
    (out / "meta.json").write_text(json.dumps(meta, indent=1))


main()
