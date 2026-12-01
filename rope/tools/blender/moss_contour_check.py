"""The cut and rolled lip must use the same surface contour, even off a dab plane.

blender -b --factory-startup --python-exit-code 1 --python tools/blender/moss_contour_check.py
Optional -- --reference /path/to/old/build.py proves the regression on old code.
"""
import importlib.util
import inspect
import json
from pathlib import Path
import random
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
from mathutils import Vector
from moss import build as B

if '--reference' in sys.argv:
    spec = importlib.util.spec_from_file_location('moss.contour_reference', sys.argv[sys.argv.index('--reference')+1])
    B = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = B
    spec.loader.exec_module(B)

# A curved/decimated sheet can sit off the dab plane with a differing normal.
# Coverage still projects to this analytic circle, so its distance must too.
p = B.Params(grass=0, texel=.005)
d = B.Dab(Vector((0,0,0)), Vector((0,0,1)), .085, 0, random.Random(1))
d.harm = ((0.,0.),)*3
d.rmax = d.r
size = 61
y,x = np.mgrid[:size,:size]
points = np.c_[(x.ravel()-30)*p.texel, (y.ravel()-30)*p.texel, np.full(size*size,.03)]
normals = np.tile([.6,0,.8], (len(points),1))
kwargs = {'raster': (y.ravel(),x.ravel(),size)} if 'raster' in inspect.signature(B.outline_texels).parameters else {}
sd = B.outline_texels([d],p,points,normals,texel=p.texel,**kwargs)
expected = np.clip(d.r-np.linalg.norm(points[:,:2],axis=1), -B.SDF_RANGE, B.SDF_RANGE)
band = abs(expected)<.015
error = abs(sd[band]-expected[band])
print('SURFACE_CONTOUR_CHECK',json.dumps({'max_error_mm':float(error.max()*1000),
      'rms_mm':float(np.sqrt(np.mean(error**2))*1000)}),flush=True)
assert error.max()<.0003  # old: 20 mm; sub-texel reconstruction: 0.0732 mm
away = abs(expected)>1e-8  # exact-circle boundary roundoff is not a coverage change
assert np.array_equal(sd[away]>0, expected[away]>0)

# Spatial bin boundaries and normal filtering must match brute-force segment
# distances; zero-length segments and an empty outline are valid inputs.
rng = np.random.default_rng(59)
points = rng.uniform(-.1,.1,(300,3))
normals = B.normalize(rng.normal(size=points.shape))
a = rng.uniform(-.1,.1,(40,3)); b = a+rng.uniform(-.025,.025,(40,3)); b[0]=a[0]
n = B.normalize(rng.normal(size=a.shape))
segments = np.c_[a,b,n]
expected = np.full(len(points),.02)
for i in range(len(points)):
    for j in range(len(a)):
        if normals[i]@n[j] <= .2:
            continue
        delta = b[j]-a[j]
        t = np.clip((points[i]-a[j])@delta / max(delta@delta,1e-24),0,1)
        expected[i] = min(expected[i],np.linalg.norm(points[i]-(a[j]+t*delta)))
np.testing.assert_allclose(B.native.moss_contour_distance(points,normals,segments,.02),expected,atol=1e-14,rtol=0)
assert (B.native.moss_contour_distance(points,normals,np.empty((0,9)),.02)==.02).all()
print('MOSS_CONTOUR_CHECK_OK',flush=True)
