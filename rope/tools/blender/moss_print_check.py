"""Regression: two differently oriented UV charts must agree on one moss cut.

blender -b --factory-startup --python-exit-code 1 --python tools/blender/moss_print_check.py
Optional -- --reference /path/to/old/build.py checks the same bar on an old build.
"""
import importlib.util
import json
from pathlib import Path
import random
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent))
import numpy as np
from mathutils import Vector
from moss import build as B
if '--reference' in sys.argv:
    path=sys.argv[sys.argv.index('--reference')+1]
    spec=importlib.util.spec_from_file_location('moss.print_reference',path)
    B=importlib.util.module_from_spec(spec);sys.modules[spec.name]=B;spec.loader.exec_module(B)
v=np.array([[-.12,-.12,0],[.12,-.12,0],[.12,.12,0],[-.12,.12,0]])
t=np.array([[0,1,2],[0,2,3]])
def charts(v,t):
    q=[]
    for triangle,a in zip(t,[.2,1.3]):
        rot=np.array([[np.cos(a),-np.sin(a)],[np.sin(a),np.cos(a)]])
        q.append(v[triangle,:2]@rot)
    return np.array(q),np.array([0,1]),2
p=B.Params(grass=0,texel=.005,max_texture=256)
d=B.Dab(Vector((0,0,0)),Vector((0,0,1)),.085,0,random.Random(1))
d.harm=((0.,0.),)*3;d.rmax=d.r;d.tone=(.1,.2,.03)
original=B._charts;B._charts=charts
try:
    uv,img,*_=B._print(v,t,[[d]],p,sheet_n=np.tile([0,0,1.],(4,1)),pile=np.zeros(4))
finally:
    B._charts=original
s=np.linspace(.18,.82,401)
a=uv[0,0]+s[:,None]*(uv[0,2]-uv[0,0])
b=uv[1,0]+s[:,None]*(uv[1,1]-uv[1,0]);size=len(img)
aa=B._bilinear(img[...,3],a[:,0]*size,a[:,1]*size)
bb=B._bilinear(img[...,3],b[:,0]*size,b[:,1]*size)
maximum=float(abs(aa-bb).max());rms=float(np.sqrt(np.mean((aa-bb)**2)))
cuts=int(((aa>.5)!=(bb>.5)).sum())
print('PRINT_SEAM_CHECK',json.dumps({'max_alpha_difference':maximum,'rms':rms,'cut_mismatches':cuts}),flush=True)
# The old clamped gutter had 0.108 max error, 0.0295 RMS and 13 cut mismatches.
assert maximum<.02 and rms<.004 and cuts==0
print('MOSS_PRINT_CHECK_OK',flush=True)
