"""Export the current generator at the two reported interior folds.

Run on river.blend. Retains out/real/fold-before.glb for comparison; never saves
changes to the scene. The normal map remains a browser material experiment.
"""
import copy
import dataclasses
import json
import time
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import edge_study as E


def main():
    E.moss.register()
    ob = E.bpy.data.objects['Terrace.003.moss']
    hosts = E.ops.resolve_hosts(ob)
    inp = E.ops._Inputs(ob, hosts, E.bpy.context.evaluated_depsgraph_get())
    p = dataclasses.replace(inp.p, grass=18, print_edge=.02)
    raw, _ = E.tucked_edge_dabs(E.B._paint_growth_raw(inp.co,inp.tri,inp.matrix,inp.stamps,p),
                               E.BVHTree.FromPolygons(inp.co.tolist(),inp.tri.tolist()))
    original = E.B.paint_cache.read
    E.B.paint_cache.read = lambda _digest: E.B._pack_paint(*copy.deepcopy(raw))
    start = time.perf_counter()
    try:
        result = E.B.finish(E.B.grow(inp.co,inp.tri,inp.matrix,inp.stamps,p),p,E.mesh_io.decimate)
    finally:
        E.B.paint_cache.read = original
    assert result.in_rock == 0
    report = {'build_seconds':time.perf_counter()-start,'triangles':len(result.triangles)}
    out = Path(__file__).resolve().parent/'out/real'
    E.export(ob,hosts,result,out/'fold-after.glb')
    (out/'fold-report.json').write_text(json.dumps(report,indent=2))
    print('FOLD_STUDY',json.dumps(report),flush=True)


if __name__ == '__main__':
    main()
