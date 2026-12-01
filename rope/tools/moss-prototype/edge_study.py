"""Larger perimeter dabs, tucked into the painted boundary.

Run with Blender's saved river scene. Does not save the scene or level.
Exports out/real/edge-{before,after}.glb for the /real?edge=1 comparison.
The rejected half-size dab, steeper-rim and skirt experiment was removed.
"""
import copy
import dataclasses
import json
import sys
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "blender"))
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
import moss
from moss import build as B, mesh_io, ops

# Historical comparisons share the production edge treatment.
tucked_edge_dabs = B._tucked_edge_dabs


def export(ob,hosts,r,path):
    mesh_io.write_result(ob,r);mesh_io.prepare_gltf()
    bpy.ops.object.select_all(action="DESELECT")
    for o in [ob,*hosts]:
        o.hide_set(False);o.hide_viewport=False;o.hide_render=False;o.select_set(True)
    bpy.ops.export_scene.gltf(filepath=str(path),export_format="GLB",use_selection=True,export_apply=True,export_animations=False)


def main():
    moss.register()
    ob=bpy.data.objects["Terrace.003.moss"];hosts=ops.resolve_hosts(ob)
    inp=ops._Inputs(ob,hosts,bpy.context.evaluated_depsgraph_get())
    p=dataclasses.replace(inp.p,grass=18,print_edge=.02)
    out=Path(__file__).resolve().parent/"out/real";out.mkdir(parents=True,exist_ok=True)
    before=B.finish(B.grow(inp.co,inp.tri,inp.matrix,inp.stamps,p),p,mesh_io.decimate)
    export(ob,hosts,before,out/"edge-before.glb")
    raw=B._paint_growth_raw(inp.co,inp.tri,inp.matrix,inp.stamps,p)
    host=BVHTree.FromPolygons(inp.co.tolist(),inp.tri.tolist())
    raw,report=tucked_edge_dabs(raw,host)
    original_read=B.paint_cache.read
    B.paint_cache.read=lambda _digest:B._pack_paint(*copy.deepcopy(raw))
    start=time.perf_counter()
    try:
        # Original rim, floor and mound settings restored. No added side walls.
        result=B.finish(B.grow(inp.co,inp.tri,inp.matrix,inp.stamps,p),p,mesh_io.decimate)
    finally:
        B.paint_cache.read=original_read
    assert np.isfinite(result.vertices).all() and result.in_rock==0
    report.update(build_seconds=time.perf_counter()-start,triangles=len(result.triangles))
    export(ob,hosts,result,out/"edge-after.glb")
    (out/"edge-report.json").write_text(json.dumps({"before":{"triangles":len(before.triangles)},"after":report},indent=2))
    print("EDGE_STUDY",json.dumps(report),flush=True)


if __name__=="__main__":main()
