"""The Blender half of the ivy parity check (src/foliage/ivy.ts against
tools/blender/ivy). On demand, not part of the suite:

    bun scripts/foliage-parity/ivy.ts <decoration hash | request.json> OUT_DIR [--detail CLUMPS] [--z METRES]

runs this as

    blender -b public/generated/<host>/rock.blend --factory-startup --python-exit-code 1 \
        --python scripts/foliage-parity/ivy.py -- request.json OUT_DIR

It prepares the rock and the ivy exactly as scripts/decoration-build.ts does
(tools/blender/decoration_prepare.py's own `main`, run in this Blender), then
grows the ivy as the scene exporter grows it (ivy.ops `build_job` and
`grow_job`), and writes into OUT_DIR what ivy.ts needs to grow the same ivy
and compare: the surface the add-on grew on, the stamps as it read them, the
detail budget's parameters, the deterministic intermediates (the refined
mesh, the mask, the noise threshold, the hull, the growth and rim fields, the
candidates, the underlay, the shadow) and the result. Arrays are raw float64
or int32 files, named in meta.json."""

import json
import runpy
import sys
import time
from dataclasses import asdict
from pathlib import Path

import bpy
import numpy as np

ROPE = Path(__file__).resolve().parents[2]
BLENDER = ROPE / "tools" / "blender"
sys.path.insert(0, str(BLENDER))

argv = sys.argv[sys.argv.index("--") + 1:]
request_path, out = Path(argv[0]), Path(argv[1])
out.mkdir(parents=True, exist_ok=True)

# Prepare as decoration-build.ts does: decoration_prepare.py's main, with its
# own arguments, in this Blender (it saves a copy and leaves the scene as is).
sys.argv = [sys.argv[0], "--", str(request_path), str(out / "prepared.blend")]
runpy.run_path(str(BLENDER / "decoration_prepare.py"), run_name="decoration_prepare")

from ivy import build, ops  # noqa: E402
from ivy.stampbrush import geometry, hosts  # noqa: E402

arrays = {}


def put(name, a):
    a = np.ascontiguousarray(a)
    if a.dtype.kind in "iub":
        a = a.astype(np.int32)
        ext = "i32"
    else:
        a = a.astype(np.float64)
        ext = "f64"
    path = f"{name}.{ext}"
    a.tofile(out / path)
    arrays[name] = {"file": path, "shape": list(a.shape)}


# Every intermediate the build makes, in the order it makes them.
calls = {"geodesic": [], "smooth": [], "refine": []}


def spy(name, fn):
    def wrapped(*a, **k):
        r = fn(*a, **k)
        calls.setdefault(name, []).append((a, k, r))
        return r

    setattr(build, name, wrapped)


for name in ("_refine", "_mask", "_fbm", "_smooth_field", "_geodesic", "_rim", "_underlay", "_shadow", "_field", "_sample", "_crowd"):
    spy(name, getattr(build, name))

ob = bpy.data.objects["formation.ivy"]
depsgraph = bpy.context.evaluated_depsgraph_get()
job = ops.build_job(ob, depsgraph)
co, tri = hosts.surface_of(job["parts"])
shells = len(hosts.shells(*job["parts"][0])) if len(job["parts"]) == 1 else -1
t0 = time.perf_counter()
result = ops.grow_job(job)
grow_ms = (time.perf_counter() - t0) * 1000.0
# Again, for a steadier time (the first run pays for imports and caches).
t0 = time.perf_counter()
ops.grow_job(job)
grow_ms2 = (time.perf_counter() - t0) * 1000.0

p = job["p"]
stamps = job["stamps"]
M = np.array(job["matrix"], dtype=np.float64)
centres, snormals = geometry.stamps_world(stamps, M)
put("surface.co", co)
put("surface.tri", tri)
# The rock as the game draws it: its own frame, float32, not welded.
host = bpy.data.objects[ob.ivy.host]
ev = host.evaluated_get(depsgraph)
me = ev.to_mesh()
me.calc_loop_triangles()
lco = np.empty(len(me.vertices) * 3, np.float32)
me.vertices.foreach_get("co", lco)
ltri = np.empty(len(me.loop_triangles) * 3, np.int32)
me.loop_triangles.foreach_get("vertices", ltri)
ev.to_mesh_clear()
put("rock.local.co", lco.astype(np.float64))
put("rock.local.tri", ltri)
put("stamps.local.p", stamps.position)
put("stamps.local.n", stamps.normal)
put("stamps.world.p", centres)
put("stamps.world.n", snormals)
put("stamps.r", stamps.radius)
put("stamps.s", stamps.strength)

# The intermediates. The second refine is the mesh everything grows on.
(_a, _k, (v, t)) = calls["_refine"][-1]
put("refined.v", v)
put("refined.t", t)
put("first.v", calls["_refine"][0][2][0])
put("mask", calls["_mask"][0][2])
put("fbm", calls["_fbm"][0][2])
# The hull: the first smoothing (of the raw normals), normalised as build() does.
put("hull", geometry.normalize(calls["_smooth_field"][0][2]))
info = {}
if calls.get("_field"):
    fa, _fk, fl = calls["_field"][0]
    put("sorted.t", fa[1])
    put("f", fa[3])
    put("n_raw", fa[5])
    # The growth (the first geodesic, from the origin) and the rim, smoothed.
    put("growth.raw", calls["_geodesic"][0][2])
    put("rim.raw", calls["_rim"][0][2])
    if fl is not None:
        for k in ("P", "HN", "F", "Mn", "T", "R", "RIM", "GROW", "OUTd", "tones"):
            put(f"field.{k}", getattr(fl, k))
        put("field.grown", fl.grown.astype(np.int32))
        put("field.idx", np.array(fl.idx, dtype=np.int32))
        info["area"] = fl.area
    sa = calls["_sample"][0][2]
    info["samples"] = len(sa[0])
if calls.get("_underlay") and calls["_underlay"][0][2] is not None:
    uv_, ut, uh, ucol = calls["_underlay"][0][2]
    put("underlay.v", uv_)
    put("underlay.t", ut)
    put("underlay.n", uh)
    put("underlay.c", ucol)
put("result.v", result.vertices)
put("result.t", result.triangles)
put("result.c", result.colors)
put("result.uv", result.uvs)
put("result.n", result.normals)
if result.shadow is not None:
    put("shadow.v", result.shadow.vertices)
    put("shadow.t", result.shadow.triangles)
    put("shadow.c", result.shadow.colors)
    put("shadow.n", result.shadow.normals)

params = {k: (list(x) if isinstance(x, tuple) else x) for k, x in asdict(p).items()}
meta = {
    "request": json.loads(request_path.read_text()),
    "matrix": M.tolist(),
    "shells": shells,
    "params": params,
    "settings": {k: (list(getattr(ob.ivy, k)) if hasattr(getattr(ob.ivy, k), "__len__") and not isinstance(getattr(ob.ivy, k), str) else getattr(ob.ivy, k))
                 for k in build.Params.__dataclass_fields__ if hasattr(ob.ivy, k)},
    "slope": bpy.data.objects["guide.camera"].data.sensor_height / bpy.data.objects["guide.camera"].data.lens,
    "stats": {"leaves": result.leaves, "vines": result.vines, "triangles": len(result.triangles),
              "shadow_triangles": 0 if result.shadow is None else len(result.shadow.triangles)},
    "info": info,
    "ms": [grow_ms, grow_ms2],
    "arrays": arrays,
}
(out / "meta.json").write_text(json.dumps(meta, indent=1))
print(f"IVY_PARITY {len(result.triangles)} triangles, {result.leaves} {'clumps' if p.detail == 'CLUMPS' else 'leaves'}, grow {grow_ms:.0f} / {grow_ms2:.0f} ms", flush=True)
