"""Curved moss retains its shape without blanket crease locks.

Load /tmp/moss-budget.blend (prepared moss-2d3t8) for the real-asset check.
-- --legacy verifies that the detector rejects the previous allocation.
"""
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
import bpy,numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
import moss
from moss import build as B,mesh_io,ops
moss.register()
# Flat space needs no new vertices. A curved crown receives shared midpoints
# without moving old vertices, opening seams, or inverting faces.
grid=np.array([(x*.05,y*.05,-(x*.05)**2-(y*.05)**2)
               for y in range(-4,5) for x in range(-4,5)])
faces=[]
for y in range(8):
 for x in range(8):
  i=y*9+x;faces.extend(((i,i+1,i+10),(i,i+10,i+9)))
faces=np.array(faces)
flat=grid.copy();flat[:,2]=0
q,f,_=B._refine_curvature(flat,faces,[],.0003)
assert np.array_equal(q,flat) and np.array_equal(f,faces)
q,f,_=B._refine_curvature(grid,faces,[],.0003)
assert len(q)>len(grid) and np.array_equal(q[:len(grid)],grid)
assert np.array_equal(B._open_edges(q,f),B._open_edges(grid,faces))
edges=np.sort(np.concatenate((f[:,[0,1]],f[:,[1,2]],f[:,[2,0]])),axis=1)
assert np.unique(edges,axis=0,return_counts=True)[1].max()==2
assert (np.cross(q[f[:,1]]-q[f[:,0]],q[f[:,2]]-q[f[:,0]])[:,2]>0).all()
# New points should approach the analytic paraboloid, not merely subdivide
# the same flat facets. Compare each point with its source chord projection.
ref=BVHTree.FromPolygons(grid.tolist(),faces.tolist())
new=q[len(grid):]
projected=np.array([ref.find_nearest(Vector(p))[0] for p in new])
error=lambda p: np.abs(p[:,2]+p[:,0]**2+p[:,1]**2)
assert error(new).mean()<error(projected).mean()*.5
print('CHECK curvature refinement: flat mesh unchanged; crown rounded; boundary and winding preserved',flush=True)
ob=next((o for o in bpy.data.objects if o.name=='formation.moss'),None)
assert ob is not None, 'Load a prepared decoration scene'
inp=ops._Inputs(ob,ops.resolve_hosts(ob),bpy.context.evaluated_depsgraph_get())
g=B.grow(inp.co,inp.tri,inp.matrix,inp.stamps,inp.p)
v,t=g.vertices,g.triangles
attrs=[g.pin,*g.sheet_n.T,g.pile]
# A low requested budget exposes the old concentration of collapse.
ratio=.085
if '--legacy' in sys.argv:
 q,f,a=mesh_io.decimate(v,t,ratio,attrs,B._boundary(t,len(v))|B._crease_vertices(v,t))
else:
 v,t,attrs=B._refine_curvature(v,t,attrs,.002)
 q,f,a=B._simplify_surface(v,t,ratio,attrs,mesh_io.decimate,.002)
ref=BVHTree.FromPolygons(v.tolist(),t.tolist());out=BVHTree.FromPolygons(q.tolist(),f.tolist())
loss=max(out.find_nearest(Vector(p))[3] for p in v)
chord=max(ref.find_nearest(Vector(p))[3] for p in q[f].mean(1))
assert max(loss,chord)<=.002, ('shape loss',loss,'chord error',chord)
assert len(f)<len(t)*.75, 'error bound should still allow substantial simplification'
assert len(a)==len(attrs) and all(len(x)==len(q) and np.isfinite(x).all() for x in a)
print('MOSS_BUDGET_CHECK_OK',len(t),'->',len(f),'triangles; sampled error mm',max(loss,chord)*1000,flush=True)
