"""The Blender half of the hanging vine and biolume parity check
(src/foliage/vine.ts and src/foliage/biolume.ts against
tools/blender/foliage/vine.py and biolume.py). On demand, not part of the
suite:

    blender -b public/generated/9dadbbde129362f8124413f6cb3ec3a6256a8be3849de77db6d8b13dc7c07364/rock.blend \
        --factory-startup --python-exit-code 1 --python scripts/foliage-parity/vine_biolume.py -- OUT_DIR
    bun scripts/foliage-parity/vine_biolume.ts OUT_DIR

Grows vines, mushrooms (caps and shelves) and pendant orbs on the rock's
evaluated triangles with the add-on's own `vine.grow`, `biolume.grow` and
`biolume.material`, and writes the triangles, each case's inputs (meta.json),
what it grew (raw float64/int32 arrays) and the material's packed images (raw
RGBA bytes, Blender's rows, bottom first) into OUT_DIR, for vine_biolume.ts to
grow the same plants from and compare, with every face Blender's BVH picked
(see `Picks` below). The roots are `levels/ball.json`'s
mushrooms and orbs on formation gitpo081 (their `onRock`, in centimetres, to
Blender metres), landed on the rock as decoration_prepare.py lands them; the
vines grow from the same roots."""

import json
import math
import sys
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

ROPE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROPE / "tools" / "blender"))

from foliage import biolume, library, vine  # noqa: E402
from foliage.ops import frame  # noqa: E402
from foliage.stampbrush import lod  # noqa: E402
from foliage.surface import FORWARD, NO_AVOID, Surface  # noqa: E402

SCHEMA = json.loads((ROPE / "src" / "level" / "decorationSchema.json").read_text())
DEFAULTS = {k: v["default"] for k, v in SCHEMA["fields"]["foliage"].items()}
DEFAULTS["shades"] = [True] * 6
DEFAULTS["painted_leaves"] = [True] * len(library.PAINTED_LEAVES)
DEFAULTS["silhouette_leaves"] = [False] * len(library.SILHOUETTE_LEAVES)

# ball.json's plants on gitpo081: (seed, onRock p in centimetres, its normal), three's axes.
ROOTS = (
    (48400, (986.051114618617, -377.0073966604413, 149.04947909747645), (-0.17162928625294602, 0.0030690243759132325, 0.985156824667872)),
    (80489, (429.7181032922154, -430.3668370492712, 121.49164009518591), (0.09776102078995585, -0.5671690968052239, 0.8177786977191642)),
    (48312, (691.4175198252889, -390.73364668663964, 92.68807439022218), (0.10724761371533574, -0.7100531666670525, 0.6959327911935582)),
)

SHELF_A = {"mushroom_form": "SHELF", "cluster_radius": 0.55, "bio_size": 0.285, "glow_color": [0.9047, 1, 0.1195], "body_color": [0.1812, 0.1845, 0.0252]}
SHELF_B = {"mushroom_form": "SHELF", "cluster_radius": 0.82, "bio_size": 0.165, "glow_color": [0.8469, 1, 0.1195], "body_color": [0.1559, 0.1845, 0.0252]}
ORBS = {"glow_color": [0.9734, 1, 0.1195], "body_color": [0.1812, 0.1845, 0.0252]}

# (name, kind, root, settings over the defaults, seed or None for the root's, rock offset (Blender y: behind the plane))
CASES = (
    ("vine", "VINE", 0, {}, 1701, 0.0),
    ("vine-overhang", "VINE", 2, {"vine_length": 1.4, "cling": 0.8}, None, 0.0),
    ("vine-flat", "VINE", 1, {"natural": False, "silhouette_leaves": [i % 3 == 0 for i in range(len(library.SILHOUETTE_LEAVES))],
                              "painted_leaves": [False] * len(library.PAINTED_LEAVES), "shades": [True, False, True, False, True, False]}, 77, 0.0),
    ("vine-lod", "VINE", 0, {"vine_length": 2.0, "bend": 0.2, "variation": 0.8, "leaf_spacing": 0.09}, 4242, 6.0),
    ("vine-sparse", "VINE", 1, {"cling": 0.1, "vine_radius": 0.015, "vine_leaf_size": 0.18, "paint_tint": 0.0}, 9001, 0.0),
    ("cap", "MUSHROOM", 0, {}, None, 0.0),
    ("cap-wide", "MUSHROOM", 1, {"cluster_count": 9, "cluster_radius": 0.5, "shape_variation": 1.0, "surface_detail": 1.0}, 31337, 0.0),
    ("shelf-a", "MUSHROOM", 0, SHELF_A, None, 0.0),
    ("shelf-b", "MUSHROOM", 1, SHELF_B, None, 0.0),
    ("orbs", "ORBS", 2, ORBS, None, 0.0),
    ("orbs-many", "ORBS", 2, dict(ORBS, cluster_count=12, cluster_radius=0.6, orb_stalk=0.9, shape_variation=0.3), 555, 0.0),
    ("cap-lod", "MUSHROOM", 1, {"cluster_count": 7, "cluster_radius": 0.4}, 99, 9.0),
    ("shelf-lod", "MUSHROOM", 0, SHELF_A, 12, 10.0),
    ("orbs-lod", "ORBS", 2, ORBS, 7, 6.0),
    ("orbs-lod-far", "ORBS", 2, dict(ORBS, bio_size=0.2), 8, 12.0),
    ("orbs-on-top", "ORBS", 0, ORBS, None, 0.0),
    ("off-host", "MUSHROOM", 0, {}, None, 0.0),
)


def to_blender(v):
    return Vector((v[0], -v[2], v[1]))


def vine_params(v, seed, texel):
    """settings.py `vine_params(scale=1)` over a dict of the add-on's property values."""
    leaves = tuple(p for p, on in zip(library.PAINTED_LEAVES, v["painted_leaves"]) if on)
    leaves += tuple(p for p, on in zip(library.SILHOUETTE_LEAVES, v["silhouette_leaves"]) if on)
    return replace(vine.VineParams(length=v["vine_length"], radius=v["vine_radius"], cling=v["cling"], bend=v["bend"],
                                   leaf_spacing=v["leaf_spacing"], leaf_size=v["vine_leaf_size"], leaf_angle=v["leaf_angle"],
                                   variation=v["variation"], seed=seed, natural=v["natural"], paint_tint=v["paint_tint"],
                                   leaves=leaves, shades=tuple(v["shades"])), lod_texel=texel)


def reach(kind, v):
    """settings.py `reach(scale=1)`."""
    if kind == "VINE":
        return v["vine_length"] + 2.0 * v["vine_leaf_size"] + 0.1
    return v["cluster_radius"] + (v["bio_height"] + 7 * v["bio_size"]) * (1 + v["bio_variation"]) + 0.15


def image_bytes(name):
    img = bpy.data.images[name]
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    return w, h, np.rint(px * 255.0).astype(np.uint8)


def main():
    out = Path(sys.argv[sys.argv.index("--") + 1:][0])
    out.mkdir(parents=True, exist_ok=True)
    host = bpy.data.objects["SceneryRock"]
    dg = bpy.context.evaluated_depsgraph_get()
    ev = host.evaluated_get(dg)
    me = ev.to_mesh()
    me.calc_loop_triangles()
    co = np.empty(len(me.vertices) * 3, dtype=np.float64)
    me.vertices.foreach_get("co", co)
    tri = np.empty(len(me.loop_triangles) * 3, dtype=np.int64)
    me.loop_triangles.foreach_get("vertices", tri)
    ev.to_mesh_clear()
    m = np.array(host.matrix_world, dtype=np.float64)
    co = co.reshape(-1, 3) @ m[:3, :3].T + m[:3, 3]
    tri = tri.reshape(-1, 3)
    co.astype(np.float64).tofile(out / "rock.co.f64")
    tri.astype(np.int32).tofile(out / "rock.tri.i32")
    local = BVHTree.FromPolygons(co.tolist(), tri.tolist(), all_triangles=True)

    def land(p, n, reach=0.75):
        best = None
        for d in (-n, n):
            hit = local.ray_cast(p - d * reach, d, 2 * reach)
            if hit[0] is not None and (best is None or abs((hit[0] - p).length) < abs((best[0] - p).length)):
                best = hit
        if best is None:
            return p, n
        normal = best[1] if best[1].dot(n) >= 0 else -best[1]
        return best[0], normal.normalized()

    surfaces = {}
    cases = []
    for i, (name, kind, which, over, seed, offset) in enumerate(CASES):
        values = dict(DEFAULTS)
        values.update(over)
        rseed, p_cm, n3 = ROOTS[which]
        seed = rseed if seed is None else seed
        p, n = land(to_blender([x / 100.0 for x in p_cm]), to_blender(n3).normalized())
        if name == "orbs-on-top":
            # The middle of the face nearest the root among those facing up.
            a, b, c = co[tri[:, 0]], co[tri[:, 1]], co[tri[:, 2]]
            fn = np.cross(b - a, c - a)
            fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-30)
            mid = (a + b + c) / 3
            up = np.flatnonzero(fn[:, 2] > 0.9)
            k = up[np.argmin(np.linalg.norm(mid[up] - np.array(p), axis=1))]
            p, n = Vector(mid[k]), Vector(fn[k])
        if name == "off-host":
            p = p + n * 0.5
        if offset not in surfaces:
            # The rock stood `offset` behind the play plane; points rounded to
            # float32 here, so both sides build their rock from the same numbers.
            shifted = (co + np.array([0.0, offset, 0.0])).astype(np.float32).astype(np.float64)
            surfaces[offset] = Surface(shifted, tri)
        surface = surfaces[offset]
        root = p + Vector((0.0, offset, 0.0))
        turn = frame(root, n, FORWARD)
        normal = n.normalized()
        direction = (turn @ Vector((0.0, 1.0, 0.0))).normalized()
        depth = max(0.0, root.y - reach(kind, values) - lod.FOCUS_BAND)
        texel = lod.HIGH_BLUR * lod.DEFAULT_SLOPE * depth / 2
        case = {"name": name, "kind": kind, "settings": values, "seed": seed, "offset": offset, "root": list(root),
                "normal": list(normal), "direction": list(direction), "texel": texel}
        s = SimpleNamespace(kind=kind, seed=seed, **values)

        def run():
            if kind == "VINE":
                b, st = vine.grow(surface, root, normal, direction, vine_params(values, seed, texel))
            else:
                b, st = biolume.grow(surface, root, normal, direction, s, 1.0, NO_AVOID, texel)
            return b.arrays(), st

        # Every answer Blender's BVH gave, in order (the point asked about,
        # the nearest point, the face's normal, the distance): a nearest
        # point on an edge or a corner is a tie between the faces that meet
        # there, and two faces a hair apart in distance are one in float32;
        # Blender's BVH breaks both its own way, and the face decides
        # biolume.py's attachment normal and the sign of Surface.nearest's
        # `signed`. vine_biolume.ts grows each plant again with these ties
        # pinned.
        picked = []
        bvh = surface.bvh

        class Picks:
            def find_nearest(self, p, *args):
                r = bvh.find_nearest(p, *args)
                if r[0] is None:
                    picked.append((*p, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, -1.0))
                else:
                    picked.append((*p, *r[0], *r[1], r[3]))
                return r

        surface.bvh = Picks()
        try:
            (pos, nrm, uv, col, tr), stats = run()
        except (vine.VineError, biolume.GrowthError) as e:
            case["error"] = str(e)
            cases.append(case)
            print("PARITY", name, "error:", e, flush=True)
            continue
        finally:
            surface.bvh = bvh
        np.array(picked, dtype=np.float64).reshape(-1, 10).tofile(out / f"case{i}.picks")
        # Timed unwatched: the best of two.
        ms = math.inf
        for _ in range(2):
            t1 = time.perf_counter()
            run()
            ms = min(ms, (time.perf_counter() - t1) * 1000.0)
        for key, a, dt in (("pos", pos, np.float64), ("nrm", nrm, np.float64), ("uv", uv, np.float64), ("col", col, np.float64), ("tri", tr, np.int32)):
            np.ascontiguousarray(a, dtype=dt).tofile(out / f"case{i}.{key}")
        images = {}
        if kind != "VINE":
            ob = SimpleNamespace(name=f"parity.case{i}", foliage=s)
            mat = biolume.material(ob, texel, 1.0)
            for which_img in ("emission", "paint"):
                img_name = f"{biolume_material_name(ob)}.{which_img}"
                if img_name in bpy.data.images:
                    w, h, px = image_bytes(img_name)
                    px.tofile(out / f"case{i}.{which_img}.u8")
                    images[which_img] = [w, h]
            case["material"] = {"name": mat.name, "images": images}
        case.update(stats={k: stats[k] for k in ("leaves", "parts") if k in stats}, vertices=len(pos), triangles=len(tr), ms=ms)
        cases.append(case)
        print("PARITY", name, case["stats"], len(pos), "vertices", len(tr), "triangles", f"texel {texel:.4g}", f"{ms:.1f} ms", images, flush=True)
    (out / "meta.json").write_text(json.dumps({"cases": cases}, indent=1))


def biolume_material_name(ob):
    return f"Cave Foliage · {ob.name}"


main()
