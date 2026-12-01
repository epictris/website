"""Bounded, process-independent cache of paint growth, before mound displacement.

NPZ arrays only (no pickle); the key includes the source, host, strokes and all
paint-affecting parameters. The editor starts a Blender worker for each build,
so an in-memory cache alone does not help when adjusting the mound's volume.
"""
import hashlib
import os
import tempfile
import zipfile
from pathlib import Path

import numpy as np
import bpy

HERE = Path(__file__).resolve().parent
SHAPE_ONLY = {"volume", "lift", "up_floor", "height_blur", "rim", "drape"}
_code = None


def key(co, tri, matrix, stamps, params, finish_params):
    global _code
    if _code is None:
        h = hashlib.sha256()
        h.update(repr((bpy.app.version, np.__version__)).encode())
        for path in (HERE / "build.py", Path(__file__), HERE / "stampbrush/geometry.py"):
            h.update(path.read_bytes())
        _code = h.digest()
    h = hashlib.sha256(_code)
    for array in (co, tri, matrix, stamps.position, stamps.normal, stamps.radius, stamps.strength):
        a = np.ascontiguousarray(array)
        h.update(str((a.shape, a.dtype)).encode())
        h.update(a.tobytes())
    ignored = SHAPE_ONLY | set(finish_params)
    h.update(repr([(k, getattr(params, k)) for k in params.__dataclass_fields__ if k not in ignored]).encode())
    return h.hexdigest()


def directory():
    override = os.environ.get("MOSS_PAINT_CACHE")
    if override == "off":
        return None
    return Path(override) if override else HERE.parents[2] / ".cache/moss-paint"


def read(digest):
    root = directory()
    if root is None:
        return None
    path = root / (digest + ".npz")
    try:
        with np.load(path, allow_pickle=False) as archive:
            data = {name: archive[name] for name in ("v", "t", "hull", "painted", "tval", "dabs", "offsets", "strays")}
        n = len(data["v"])
        if (data["v"].shape != (n, 3) or data["hull"].shape != (n, 3)
                or data["painted"].shape != (n,) or data["tval"].shape != (n,)
                or data["t"].ndim != 2 or data["t"].shape[1] != 3
                or data["dabs"].ndim != 2 or data["dabs"].shape[1] != 26
                or len(data["offsets"]) < 2 or data["offsets"][0] != 0
                or data["offsets"][-1] != len(data["dabs"])):
            return None
        os.utime(path, None)
        return data
    except (OSError, ValueError, KeyError, EOFError, zipfile.BadZipFile):
        return None


def write(digest, data):
    root = directory()
    if root is None:
        return
    temporary = None
    try:
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=root, suffix=".tmp", delete=False) as f:
            temporary = Path(f.name)
            np.savez_compressed(f, **data)
        os.replace(temporary, root / (digest + ".npz"))
        # A paint stroke must not leave an unbounded history of generated data.
        for old in sorted(root.glob("*.npz"), key=lambda p: p.stat().st_mtime, reverse=True)[32:]:
            old.unlink(missing_ok=True)
    except OSError as e:
        print(f"[moss] paint cache unavailable: {e}", flush=True)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
