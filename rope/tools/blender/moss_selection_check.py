"""Bounded host selection preserves the former conservative brush test.

blender -b --factory-startup --python-exit-code 1 --python tools/blender/moss_selection_check.py
"""
import sys,tracemalloc
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
import numpy as np
from stampbrush.geometry import stamp_triangles
rng=np.random.default_rng(26)
co=(rng.uniform(-20,20,(12000,1,3))+rng.uniform(-.1,.1,(12000,3,3))).reshape(-1,3)
# A brush touches this enormous triangle's interior, not any vertex.
co[:3]=[[-20,-20,0],[20,-20,0],[0,20,0]]
co[3:6]=[[0,0,0],[.1,0,0],[0,.1,0]]
tri=np.arange(len(co)).reshape(-1,3)
centres=rng.uniform(-.5,.5,(97,3));radii=rng.uniform(.1,.8,97)
c=co[tri].mean(1);rb=np.linalg.norm(co[tri]-c[:,None,:],axis=2).max(1)
expected=np.zeros(len(tri),bool)
for i in range(0,len(centres),64):
 d=np.linalg.norm(c[:,None,:]-centres[None,i:i+64,:],axis=2)
 expected|=(d-rb[:,None]-radii[None,i:i+64]<0).any(1)
tracemalloc.start()
actual=stamp_triangles(co,tri,centres,radii)
peak=tracemalloc.get_traced_memory()[1];tracemalloc.stop()
assert np.array_equal(actual,expected)
assert actual[:2].all()
assert not actual[2:].all()
assert peak < 6*1024**2, peak
assert not stamp_triangles(co,tri,np.empty((0,3)),np.empty(0)).any()
assert len(stamp_triangles(co,tri[:0],centres,radii))==0
print('MOSS_SELECTION_CHECK_OK', int(actual.sum()), 'faces; peak temporary MiB',peak/1024**2,flush=True)
