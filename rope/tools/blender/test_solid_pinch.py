"""A pinched guide builds: two boxes touching along an edge, as manifold-3d
hands such a solid over (one vertex per sheet at the same spot, closed by
its indices), through the real worker and assemble.py.

Red with a weld by distance in `solidfit.build_from_recipe`: the touching
edge's copies fuse into one edge of four faces, "the guide is not a closed
mesh" (formation23 in ball.json, 2026-11-29).

blender -b --factory-startup -t 8 --python-exit-code 1 \
  --python tools/blender/test_solid_pinch.py
"""
import json
from pathlib import Path
import runpy
import sys
import tempfile

import bpy

HERE = Path(__file__).parent
sys.path[:0] = [str(HERE), str(HERE / 'boulders')]
from formations import worker

# A box's corners and its outward triangles, Blender's frame (z up).
CORNERS = [(x, y, z) for x in (0, 1) for y in (0, 1) for z in (0, 1)]
QUADS = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]


def box(origin, size, base):
    verts = [[origin[k] + c[k] * size[k] for k in range(3)] for c in CORNERS]
    faces = []
    for a, b, c, d in QUADS:
        faces += [[base + a, base + b, base + c], [base + a, base + c, base + d]]
    return verts, faces


# Two 1.2 m boxes meeting along the edge x = 1.2, y = 0.6.
a_verts, a_faces = box((0, -0.6, 0), (1.2, 1.2, 1.2), 0)
b_verts, b_faces = box((1.2, 0.6, 0), (1.2, 1.2, 1.2), 8)
verts, faces = a_verts + b_verts, a_faces + b_faces
coincident = sum(1 for i in range(len(verts)) for j in range(i + 1, len(verts)) if verts[i] == verts[j])
assert coincident == 2, f"expected the touching edge's two corners twice, got {coincident}"

bpy.ops.wm.read_factory_settings(use_empty=True)
recipe = {'generator': 'solid', 'variant': 'boulder',
          'guide': {'verts': verts, 'faces': faces},
          'params': {'seed': 31, 'stoneSize': 0.6}}
with tempfile.TemporaryDirectory(prefix='solid-pinch-') as folder:
    worker.prepare(recipe, Path(folder))
    sys.argv = ['assemble.py', '--', folder]
    runpy.run_path(str(HERE / 'formations/assemble.py'), run_name='__main__')
    health = json.loads((Path(folder) / 'health.json').read_text())
rock = bpy.data.objects['SceneryRock']
assert len(rock.data.polygons) > 0, "the pinched guide built no rock"
print(f"OK: a guide pinched along an edge builds ({len(rock.data.polygons)} faces; health {health})")
