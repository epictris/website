"""Moss coverage, native queries and persistent paint reuse.

blender -b -noaudio --factory-startup --python-exit-code 1 --python tools/blender/moss_build_check.py
Add assets-src/scenes/river.blend before --python for a real build/cache check.
Optional -- --export DIR writes the original-look and updated GLBs for review.
Add --grass N to preview a different tuft density on the updated mesh.
Add --blend-edge METRES to export a feathered-paint comparison as blended.glb.
Never saves the input .blend or changes level files.
"""
import dataclasses
import json
import os
import random
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
import moss
from moss import build as B, mesh_io, ops, paint_cache


def native_queries():
    rng = np.random.default_rng(39)
    dabs = []
    for i in range(40):
        n = Vector(rng.normal(size=3)).normalized()
        dabs.append(B.Dab(Vector(rng.normal(size=3)), n, float(rng.uniform(.02, .3)), 0, random.Random(i)))
    shapes = B._Shapes(dabs)
    pts = rng.normal(size=(500, 3))
    for which in (np.arange(40), np.arange(0, 40, 3), np.array([], dtype=np.int64)):
        expected = np.zeros(len(pts), bool)
        for i in which:
            expected |= dabs[i].u(pts)[0] < 1
        assert np.array_equal(shapes.covers(which, pts), expected)
    q, refs = rng.normal(size=(83, 3)), rng.normal(size=(57, 3))
    expected = np.sqrt(((q[:, None] - refs[None]) ** 2).sum(2)).min(1)
    np.testing.assert_allclose(B.native.moss_distance3(q, refs), expected, atol=1e-14, rtol=0)
    for radius in (.01, .3, 10):
        expected = (((q[:, None, :2] - refs[None, :, :2]) ** 2).sum(2) < radius ** 2).any(1)
        assert np.array_equal(B.native.moss_near2(q[:, :2], refs[:, :2], radius), expected)
    assert not B.native.moss_near2(q[:, :2], np.zeros((0, 2)), 1).any()
    assert np.isinf(B.native.moss_distance3(q, np.zeros((0, 3)))).all()
    print("CHECK native predicates match independent dab/array queries", flush=True)


def coverage():
    # All coarse vertices are covered, but the small dabs leave holes between
    # them: the former vertex-component fill cannot see those holes.
    v = np.array([(x*.05, y*.05, 0) for y in range(-6, 7) for x in range(-6, 7)])
    t = []
    for y in range(12):
        for x in range(12):
            a = y*13+x
            t.extend(((a,a+1,a+13), (a+1,a+14,a+13)))
    t = np.asarray(t)
    n = np.tile([0., 0., 1.], (len(v), 1))
    graph = B._Graph(v, t)
    bvh = BVHTree.FromPolygons(v.tolist(), t.tolist())
    p = B.Params(volume=1, drape=0, dab_min=.012, dab_max=.012, min_patch=0, grass=0)
    sample = np.array([[.025, .025, 0.], [.29, .29, 0.]])
    answers = {}
    for erased in (False, True):
        painted = (np.abs(v[:, :2]) < .21).all(1)
        if erased:
            painted &= np.linalg.norm(v[:, :2], axis=1) > .09
        dabs = []
        for i in np.flatnonzero(painted):
            d = B.Dab(Vector(v[i]), Vector((0,0,1)), .012, 0, random.Random(int(i)))
            d.harm = ((0.,0.),)*3
            d.rmax = d.r
            d.t, d.tone = .5, (.1,.2,.05)
            dabs.append(d)
        for solid in (False, True):
            q = dataclasses.replace(p, solid=solid)
            result = B._mound(q, v, t, n, np.where(painted,.5,np.nan), [dabs], [], .05, graph, painted, bvh)
            mv, _mt, _lip, pin, _sn, _pile = result
            # The four corners enclose the sub-resolution sample gap.
            pins = np.array([pin[np.argsort(np.linalg.norm(mv[:,:2]-pt[:2],axis=1))[:4]].min() for pt in sample])
            sd = B.outline_texels(dabs, q, sample, np.tile([0.,0.,1.],(2,1)), pinned=pins)
            answers[erased,solid] = sd
    assert answers[False,False][0] < 0, answers  # regression genuinely fails before continuous coverage
    assert answers[False,True][0] > 0, answers
    assert answers[True,True][0] < 0, answers  # explicit erasure stays open
    assert all(value[1] < 0 for value in answers.values())  # perimeter unchanged
    print("CHECK sub-resolution packing hole filled; authored erasure and outside preserved", flush=True)
    # A fill mark interpolated from the interior must not draw a triangle
    # outside an isolated dab. Before the enclosure guard this returned +2 cm.
    dab = B.Dab(Vector((0,0,0)),Vector((0,0,1)),.08,0,random.Random(1))
    dab.harm = ((0.,0.),)*3; dab.rmax = dab.r
    outside = np.array([[.1,0.,0.]])
    sd = B.outline_texels([dab],p,outside,np.array([[0.,0.,1.]]),pinned=np.ones(1))
    assert sd[0] < 0, sd
    print("CHECK coarse fill mark cannot create a polygon outside the dab outline", flush=True)


def export_result(ob, hosts, result, path):
    mesh_io.write_result(ob, result)
    mesh_io.prepare_gltf()
    bpy.ops.object.select_all(action="DESELECT")
    for o in [ob, *hosts]:
        o.hide_set(False)
        o.hide_viewport = False
        o.hide_render = False
        o.select_set(True)
    bpy.ops.export_scene.gltf(filepath=str(path), export_format="GLB", use_selection=True,
                              export_apply=True, export_animations=False)


def river():
    ob = bpy.data.objects.get("Terrace.003.moss")
    if ob is None:
        return
    moss.register()
    hosts = ops.resolve_hosts(ob)
    inputs = ops._Inputs(ob, hosts, bpy.context.evaluated_depsgraph_get())
    co, tri, matrix, stamps = inputs.co, inputs.tri, inputs.matrix, inputs.stamps
    p = inputs.p
    if "--grass" in sys.argv:
        p = dataclasses.replace(p, grass=float(sys.argv[sys.argv.index("--grass")+1]))
    out = None
    if "--export" in sys.argv:
        out = Path(sys.argv[sys.argv.index("--export")+1]); out.mkdir(parents=True, exist_ok=True)
    report = {}
    with tempfile.TemporaryDirectory(prefix="moss-paint-check-") as cache:
        os.environ["MOSS_PAINT_CACHE"] = cache
        start = time.perf_counter()
        g = B.grow(co, tri, matrix, stamps, p)
        r = B.finish(g, p, mesh_io.decimate)
        report["cold_s"] = time.perf_counter()-start
        assert r.in_rock == 0, r.in_rock
        assert np.isfinite(r.vertices).all() and np.isfinite(r.image).all()
        digest = paint_cache.key(co,tri,np.asarray(matrix),stamps,p,B.FINISH_PARAMS)
        raw = paint_cache.read(digest)
        assert raw is not None and len(raw["strays"]) == 0
        old_grow = B._paint_growth
        def unexpected(*args, **kwargs):
            raise AssertionError("paint regenerated despite a valid persistent cache")
        B._paint_growth = unexpected
        try:
            start = time.perf_counter()
            repeated = B.grow(co,tri,matrix,stamps,p)
            rr = B.finish(repeated,p,mesh_io.decimate)
            report["cached_s"] = time.perf_counter()-start
            for name in ("vertices","triangles","uvs","image"):
                assert np.array_equal(getattr(r,name),getattr(rr,name)), name
            # A volume edit must use the same paint cache even in a fresh worker.
            thinner = dataclasses.replace(p,volume=1.0)
            assert paint_cache.key(co,tri,np.asarray(matrix),stamps,thinner,B.FINISH_PARAMS) == digest
            thin = B.grow(co,tri,matrix,stamps,thinner)
            assert not np.array_equal(g.vertices,thin.vertices)
        finally:
            B._paint_growth = old_grow
        altered = dataclasses.replace(p,seed=p.seed+1)
        assert paint_cache.key(co,tri,np.asarray(matrix),stamps,altered,B.FINISH_PARAMS) != digest
        # Compare the actual painterly growth, not screenshots of a different material.
        legacy = dataclasses.replace(p,solid=False,volume=1.,strays=4.,grass=inputs.p.grass)
        before_raw = B._paint_growth(co,tri,matrix,stamps,legacy)
        old_data = B._pack_paint(*before_raw)
        for k in range(len(raw["offsets"])-1):
            start_,end = raw["offsets"][k:k+2]
            old_start = old_data["offsets"][k]
            current = raw["dabs"][start_:end]
            original = old_data["dabs"][old_start:old_start+end-start_]
            if k == 0:
                # Approved perimeter treatment moves/resizes some base dabs;
                # their orientation, tone, harmonics and all upper layers stay.
                assert np.array_equal(current[:,3:12], original[:,3:12])
                assert np.array_equal(current[:,14:], original[:,14:])
                ratio = current[:,12] / original[:,12]
                assert np.all(np.isclose(ratio,1) | np.isclose(ratio,1.5))
                assert np.any(np.isclose(ratio,1.5))
            else:
                assert np.array_equal(current, original), k
        report.update(dabs=len(raw["dabs"]), removed_stray_dabs=len(old_data["dabs"])-len(raw["dabs"]),
                      triangles=len(r.triangles), in_rock_m2=r.in_rock, grass=p.grass)
        if out:
            export_result(ob,hosts,r,out/"after.glb")
            old = B.grow(co,tri,matrix,stamps,legacy)
            before = B.finish(old,legacy,mesh_io.decimate)
            export_result(ob,hosts,before,out/"before.glb")
            if "--blend-edge" in sys.argv:
                edge = float(sys.argv[sys.argv.index("--blend-edge")+1])
                soft = dataclasses.replace(p, print_edge=edge)
                blended = B.finish(B.grow(co,tri,matrix,stamps,soft),soft,mesh_io.decimate)
                for name in ("vertices", "triangles", "uvs"):
                    assert np.array_equal(getattr(r,name),getattr(blended,name)), name
                assert np.array_equal(r.image[...,3],blended.image[...,3])
                assert not np.array_equal(r.image[...,:3],blended.image[...,:3])
                export_result(ob,hosts,blended,out/"blended.glb")
                report["blend_edge"] = edge
            (out/"benchmark.json").write_text(json.dumps(report,indent=2))
    print("RIVER_CHECK",json.dumps(report),flush=True)


native_queries()
coverage()
river()
print("MOSS_BUILD_CHECK_OK",flush=True)
