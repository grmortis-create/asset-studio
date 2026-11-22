"""The Blender half of the geometry comparison: the input meshes, and Blender's own tools run on them.

    blender -b --factory-startup -P frontend/tests/geobench/blender_side.py -- <out.json> <base_meshes_dir>

Each case writes the INPUT (triangles, as the engine receives them) and Blender's RESULT (triangles, plus
UVs for the unwrap) with the time of the step alone. The engine half (engine_side.ts) runs its own tool
on the same input, and compare.py measures both.
"""
import json
import sys
import time

import bmesh
import bpy

args = sys.argv[sys.argv.index("--") + 1:]
OUT, BASE = args[0], args[1]


def clear():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def arrays(obj, uv=False):
    dg = bpy.context.evaluated_depsgraph_get()
    ev = obj.evaluated_get(dg)
    me = ev.to_mesh()
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.verts.ensure_lookup_table()
    mw = obj.matrix_world                                                     # world space, as the boolean saw it
    pos = [c for v in bm.verts for w in [mw @ v.co] for c in (w.x, w.z, -w.y)]   # Y up, as glTF and three
    idx = [v.index for f in bm.faces for v in f.verts]
    out = {"pos": pos, "idx": idx}
    if uv and bm.loops.layers.uv:
        lay = bm.loops.layers.uv.active
        out["uv_corner"] = [c for f in bm.faces for l in f.loops for c in (l[lay].uv.x, l[lay].uv.y)]
    bm.free()
    ev.to_mesh_clear()
    return out


def timed_apply(obj, mod):
    bpy.context.view_layer.objects.active = obj
    t = time.perf_counter()
    bpy.ops.object.modifier_apply(modifier=mod.name)
    return time.perf_counter() - t


def cube():
    clear()
    bpy.ops.mesh.primitive_cube_add(size=1)
    return bpy.context.active_object


def glb(name):
    clear()
    bpy.ops.import_scene.gltf(filepath=f"{BASE}/{name}.glb")
    objs = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    if len(objs) > 1:
        bpy.ops.object.join()
    o = bpy.context.active_object
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    # A GLB splits its vertices along seams. The engine welds them first; Blender gets the same.
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.remove_doubles(threshold=1e-5)
    bpy.ops.object.mode_set(mode="OBJECT")
    return o


cases = {}

# bevel: a 1 m cube, 5 cm, 3 segments, every edge
o = cube()
inp = arrays(o)
m = o.modifiers.new("b", "BEVEL")
m.width, m.segments, m.limit_method = 0.05, 3, "ANGLE"
t = timed_apply(o, m)
cases["bevel"] = {"input": inp, "blender": arrays(o), "blender_s": t, "params": {"width": 0.05, "segments": 3}}

# subdivision: the same cube, 2 levels (Blender gets its quads; the engine gets the triangles it always gets)
o = cube()
inp = arrays(o)
m = o.modifiers.new("s", "SUBSURF")
m.levels = 2
t = timed_apply(o, m)
cases["subsurf"] = {"input": inp, "blender": arrays(o), "blender_s": t, "params": {"levels": 2}}

# booleans: a cube minus a cylinder through it; a cube plus a sphere
for op, make in (("subtract", "cyl"), ("union", "sph")):
    o = cube()
    a = arrays(o)
    if make == "cyl":
        bpy.ops.mesh.primitive_cylinder_add(radius=0.3, depth=1.5, vertices=48)
    else:
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.45, location=(0.45, 0.3, 0.35), segments=48, ring_count=24)
    tool = bpy.context.active_object
    b = arrays(tool)
    m = o.modifiers.new("x", "BOOLEAN")
    m.operation, m.object, m.solver = ("DIFFERENCE" if op == "subtract" else "UNION"), tool, "EXACT"
    t = timed_apply(o, m)
    tool.hide_set(True)
    cases["boolean_" + op] = {"input": a, "input_b": b, "blender": arrays(o), "blender_s": t, "params": {"op": op}}

# decimate a real organic model to a quarter
o = glb("head_stylized")
inp = arrays(o)
m = o.modifiers.new("d", "DECIMATE")
m.ratio = 0.25
t = timed_apply(o, m)
cases["decimate"] = {"input": inp, "blender": arrays(o), "blender_s": t, "params": {"ratio": 0.25}}

# smart UV unwrap of the same head
o = glb("head_stylized")
inp = arrays(o)
bpy.context.view_layer.objects.active = o
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.mesh.select_all(action="SELECT")
t0 = time.perf_counter()
bpy.ops.uv.smart_project(angle_limit=1.152, island_margin=0.02)            # 66 degrees
t = time.perf_counter() - t0
bpy.ops.object.mode_set(mode="OBJECT")
cases["unwrap"] = {"input": inp, "blender": arrays(o, uv=True), "blender_s": t, "params": {"angle": 66, "margin": 0.02}}

# voxel remesh of the hand: closed and even, about 2 mm voxels on a 23 cm hand
o = glb("hand_stylized")
inp = arrays(o)
m = o.modifiers.new("r", "REMESH")
m.mode, m.voxel_size = "VOXEL", 0.004
t = timed_apply(o, m)
cases["remesh"] = {"input": inp, "blender": arrays(o), "blender_s": t, "params": {"voxel": 0.004}}

with open(OUT, "w", encoding="utf-8") as f:
    json.dump(cases, f)
print("BENCH", {k: round(v["blender_s"], 4) for k, v in cases.items()})
