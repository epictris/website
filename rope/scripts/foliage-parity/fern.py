"""The Blender half of the fern parity check (src/foliage/fern.ts against
tools/blender/foliage/fern.py). On demand, not part of the suite:

    blender -b public/generated/<host>/rock.blend --factory-startup --python-exit-code 1 \
        --python scripts/foliage-parity/fern.py -- OUT_DIR
    bun scripts/foliage-parity/fern.ts OUT_DIR

Grows a few ferns on the rock's evaluated triangles with the add-on's own
`fern.grow`, and writes the triangles, each case's inputs (meta.json) and
what it grew (raw float64/int32 arrays) into OUT_DIR, for fern.ts to grow the
same ferns from and compare. The roots are three of `levels/ball.json`'s ferns
on formation 7abb5848 (their `onRock`, in centimetres, to Blender metres) and
landed on the rock as decoration_prepare.py lands them."""

import json
import math
import sys
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

ROPE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROPE / "tools" / "blender"))

from foliage import fern, library  # noqa: E402
from foliage.ops import frame  # noqa: E402
from foliage.stampbrush import lod  # noqa: E402
from foliage.surface import FORWARD, Surface  # noqa: E402

SCHEMA = json.loads((ROPE / "src" / "level" / "decorationSchema.json").read_text())
DEFAULTS = {k: v["default"] for k, v in SCHEMA["fields"]["foliage"].items()}
DEFAULTS["shades"] = [True] * 6
DEFAULTS["frond_pieces"] = [True] * len(library.FRONDS)

# ball.json's three ferns on 7abb5848: (seed, onRock p in centimetres, its normal), three's axes.
FERNS = (
    (42673, (-853.2087905723872, 201.08937026135666, 35.46756952544741), (0.08926643740839962, 0.8658267491761886, 0.4923165075065082)),
    (99257, (-798.5438237611394, 188.7412283766464, -32.480360565402265), (0.2864086920621321, 0.9466142111686896, -0.1479580897576683)),
    (60529, (-774.8082764577343, 167.65374693009318, 106.93282860446283), (0.09227501130629834, 0.9758025765658714, 0.19822879169240068)),
)


def variety(v, **more):
    d = dict(fern.VARIETY_DEFAULTS[v])
    d = {{"length": "fern_length", "leaf_size": "fern_leaf_size"}.get(k, k): x for k, x in d.items()}
    d["variety"] = v
    d.update(more)
    return d


# (name, fern, settings over the defaults, seed or None for the fern's, rock offset (Blender y: behind the plane))
CASES = (
    ("painted", 0, variety("PAINTED"), None, 0.0),
    ("leaflet", 1, variety("LEAFLET"), None, 0.0),
    ("sprig", 2, variety("SPRIG"), None, 0.0),
    ("leaflet-twice", 0, variety("LEAFLET", leaflets=4, leaf_form="CREASED", mirror_pairs=False, pinnae=10), 7, 0.0),
    ("painted-lod", 1, variety("PAINTED", twist=0.8, croziers=4, frond_pieces=[i % 2 == 0 for i in range(len(library.FRONDS))]), 1234, 6.0),
    ("leaflet-lod", 2, variety("LEAFLET", leaflets=3, fronds=12), 555, 4.0),
    ("sprig-lod", 0, variety("SPRIG", lean=0.9, droop=0.8), 99, 5.0),
    ("painted-wide", 2, variety("PAINTED", fern_length=0.9, spread=80.0, length_var=0.6, shades=[True, False, True, False, False, True]), 31337, 0.0),
    ("leaflet-free", 1, variety("LEAFLET", mirror_pairs=False, leaf_variation=0.8), 2024, 0.0),
    ("leaflet-twice2", 2, variety("LEAFLET", leaflets=2, leaf_curve=0.9, paint_tint=0.2), 4, 0.0),
    ("painted-one", 0, variety("PAINTED", fronds=1, croziers=0), 5, 0.0),
    ("sprig-free", 1, variety("SPRIG", mirror_pairs=False, fold=0.9, pinnae=12), 77, 0.0),
    ("off-host", 0, variety("PAINTED"), None, 0.0),
)


def to_blender(v):
    return Vector((v[0], -v[2], v[1]))


def params(v, seed, texel):
    """settings.py `fern_params(scale=1)` over a dict of the add-on's property values."""
    return fern.FernParams(variety=v["variety"], fronds=v["fronds"], length=v["fern_length"], length_var=v["length_var"],
                           droop=v["droop"], spread=v["spread"], lean=v["lean"], fold=v["fold"], twist=v["twist"],
                           croziers=v["croziers"], paint_tint=v["paint_tint"], seed=seed, pinnae=v["pinnae"],
                           leaflets=v["leaflets"], leaf_size=v["fern_leaf_size"], leaf_curve=v["leaf_curve"],
                           leaf_form=v["leaf_form"], mirror_pairs=v["mirror_pairs"], leaf_variation=v["leaf_variation"],
                           pieces=tuple(p for p, on in zip(library.FRONDS, v["frond_pieces"]) if on), shades=tuple(v["shades"]),
                           lod_texel=texel)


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

    cases = []
    for i, (name, which, over, seed, offset) in enumerate(CASES):
        values = dict(DEFAULTS)
        values.update(over)
        fseed, p_cm, n3 = FERNS[which]
        seed = fseed if seed is None else seed
        p, n = land(to_blender([x / 100.0 for x in p_cm]), to_blender(n3).normalized())
        if name == "off-host":
            p = p + n * 0.5
        # The rock stood `offset` behind the play plane; points rounded to
        # float32 here, so both sides build their rock from the same numbers.
        shifted = (co + np.array([0.0, offset, 0.0])).astype(np.float32).astype(np.float64)
        surface = Surface(shifted, tri)
        root = p + Vector((0.0, offset, 0.0))
        turn = frame(root, n, FORWARD)
        normal = n.normalized()
        direction = (turn @ Vector((0.0, 1.0, 0.0))).normalized()
        reach = values["fern_length"] * (1.0 + values["length_var"]) * 1.3 + 0.1
        depth = max(0.0, root.y - reach - lod.FOCUS_BAND)
        texel = lod.HIGH_BLUR * lod.DEFAULT_SLOPE * depth / 2
        case = {"name": name, "settings": values, "seed": seed, "offset": offset, "root": list(root), "normal": list(normal),
                "direction": list(direction), "texel": texel}
        t0 = time.perf_counter()
        try:
            b, stats = fern.grow(surface, root, normal, direction, params(values, seed, texel))
            pos, nrm, uv, col, tr = b.arrays()
        except fern.FernError as e:
            case["error"] = str(e)
            cases.append(case)
            print("PARITY", name, "error:", e, flush=True)
            continue
        ms = (time.perf_counter() - t0) * 1000.0
        # The Python again, for a steadier time.
        t1 = time.perf_counter()
        fern.grow(surface, root, normal, direction, params(values, seed, texel))[0].arrays()
        ms = min(ms, (time.perf_counter() - t1) * 1000.0)
        for key, a, dt in (("pos", pos, np.float64), ("nrm", nrm, np.float64), ("uv", uv, np.float64), ("col", col, np.float64), ("tri", tr, np.int32)):
            np.ascontiguousarray(a, dtype=dt).tofile(out / f"case{i}.{key}")
        case.update(stats=stats, vertices=len(pos), triangles=len(tr), ms=ms)
        cases.append(case)
        print("PARITY", name, stats, len(pos), "vertices", len(tr), "triangles", f"{ms:.1f} ms", flush=True)
    (out / "meta.json").write_text(json.dumps({"cases": cases}, indent=1))


main()
