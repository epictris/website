"""Local fold repair, fixed surrounding geometry, and the two reported river spots.

blender -b --factory-startup --python-exit-code 1 --python tools/blender/moss_fold_check.py
Load assets-src/scenes/river.blend for the real-asset check as well.
-- --without-repair proves the checks fail with the repair disabled.
-- --adaptive checks the opt-in curvature allocation.
"""
import copy
import dataclasses
import json
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent))
import bpy
import numpy as np
from mathutils.bvhtree import BVHTree
from moss import build as B, mesh_io, ops
import moss

if '--without-repair' in sys.argv:
    B._fair_folded_patches = lambda v,*args: v


def inverted(v,t,n):
    cross = np.cross(v[t[:,1]]-v[t[:,0]],v[t[:,2]]-v[t[:,0]])
    return (cross*n[t].mean(1)).sum(1)<-B.FOLD_AREA_EPS


def crossings(v,t):
    # BVH candidates include touching neighbours. Require an edge to cross
    # the other triangle away from its endpoints; a shared vertex is not
    # enough to excuse a real crossing elsewhere in those triangles.
    bvh = BVHTree.FromPolygons(v.tolist(),t.tolist())
    pairs = np.array([(a,b) for a,b in bvh.overlap(bvh) if a<b],int).reshape(-1,2)
    if not len(pairs):
        return pairs
    shared = (t[pairs[:,0]][:,:,None]==t[pairs[:,1]][:,None,:]).sum(axis=(1,2))
    pairs = pairs[shared<2]
    result = np.zeros(len(pairs),bool)
    for side in (0,1):
        source,dest = v[t[pairs[:,side]]],v[t[pairs[:,1-side]]]
        e1,e2 = dest[:,1]-dest[:,0],dest[:,2]-dest[:,0]
        for j in range(3):
            origin = source[:,j]
            direction = source[:,(j+1)%3]-origin
            h = np.cross(direction,e2)
            det = (e1*h).sum(1)
            valid = abs(det)>1e-18
            inverse = np.divide(1.,det,out=np.zeros_like(det),where=valid)
            s = origin-dest[:,0]
            u = inverse*(s*h).sum(1)
            q = np.cross(s,e1)
            w = inverse*(direction*q).sum(1)
            f = inverse*(e2*q).sum(1)
            result |= valid&(u>=-1e-7)&(w>=-1e-7)&(u+w<=1+1e-7)&(f>1e-6)&(f<1-1e-6)
    return pairs[result]


def synthetic():
    v = np.array([(x*.04,y*.04,.05) for y in range(-5,6) for x in range(-5,6)])
    t = []
    for y in range(10):
        for x in range(10):
            a = y*11+x
            t.extend(((a,a+1,a+12),(a,a+12,a+11)))
    t = np.asarray(t)
    n = np.tile([0.,0.,1.],(len(v),1))
    rock_v = np.array([[-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1],
                       [-1,-1,0],[1,-1,0],[1,1,0],[-1,1,0]],float)
    rock_t = np.array([[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],
                       [1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]])
    rock = B._RockDistance(rock_v,rock_t)
    assert np.array_equal(B._fair_folded_patches(v,t,n,rock,.001),v)
    v[60,0] += .12
    assert inverted(v,t,n).any()
    result = B._fair_folded_patches(v,t,n,rock,.001)
    assert not inverted(result,t,n).any(), 'inverted synthetic patch remains'
    assert np.array_equal(result[B._boundary(t,len(v))],v[B._boundary(t,len(v))])
    assert np.array_equal(result[np.linalg.norm(v[:,:2],axis=1)>.19],v[np.linalg.norm(v[:,:2],axis=1)>.19])
    assert not B._meets_rock(result,t,rock).any()
    assert min(rock.query(q)[0] for q in result)>=.001-1e-6
    print('CHECK local fold repaired; clean mesh and surrounding vertices unchanged',flush=True)


def river():
    ob = bpy.data.objects.get('Terrace.003.moss')
    if ob is None:
        return
    sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'moss-prototype'))
    from edge_study import tucked_edge_dabs
    moss.register()
    hosts = ops.resolve_hosts(ob)
    inp = ops._Inputs(ob,hosts,bpy.context.evaluated_depsgraph_get())
    p = dataclasses.replace(inp.p,grass=18,print_edge=.02,adaptive_mesh='--adaptive' in sys.argv)
    raw,_ = tucked_edge_dabs(B._paint_growth_raw(inp.co,inp.tri,inp.matrix,inp.stamps,p),
                            BVHTree.FromPolygons(inp.co.tolist(),inp.tri.tolist()))
    original_read,original_fair = B.paint_cache.read,B._fair_folded_patches
    B.paint_cache.read = lambda _digest:B._pack_paint(*copy.deepcopy(raw))
    checked = []
    def inspect(v,t,sheet_n,rock,clear):
        result = original_fair(v,t,sheet_n,rock,clear)
        before,after = inverted(v,t,sheet_n),inverted(result,t,sheet_n)
        assert not (after&~before).any(), 'repair introduced a new inverted face'
        assert not B._meets_rock(result,t,rock).any()
        assert np.array_equal(result[B._boundary(t,len(v))],v[B._boundary(t,len(v))])
        pairs = crossings(result,t)
        report = []
        for point in ([9.035,-.943,-8.909],[11.108,-.965,-9.327]):
            near = ((np.linalg.norm(v[t].mean(1)-point,axis=1)<.12) |
                    (np.linalg.norm(result[t].mean(1)-point,axis=1)<.12))
            report.append({'before_inverted':int((before&near).sum()),'after_inverted':int((after&near).sum()),
                           'after_crossings':int(near[pairs].any(1).sum())})
            assert (before&near).any(), 'the reported defect was not reproduced'
            assert not (after&near).any(), 'reported patch still has an inverted face'
            assert not near[pairs].any(), 'reported patch still crosses itself'
        checked.append(report)
        print('RIVER_FOLD_CHECK',json.dumps(report),flush=True)
        return result
    B._fair_folded_patches = inspect
    try:
        result = B.finish(B.grow(inp.co,inp.tri,inp.matrix,inp.stamps,p),p,mesh_io.decimate)
        assert checked and result.in_rock==0
    finally:
        B.paint_cache.read,B._fair_folded_patches = original_read,original_fair


synthetic()
river()
print('MOSS_FOLD_CHECK_OK',flush=True)
