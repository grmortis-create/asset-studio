"""Blender's base models (Online Essentials: bodies, heads, hands, feet...) as GLB files for the Studio engine.

    blender -b --factory-startup -P backend/tools/export_base_meshes.py -- <out_dir>

Each model is downloaded by Blender's own Online Essentials (SHA-256 checked, CC0), its modifiers are
applied as the viewport shows them (a multiresolution model gives its preview level, so a scanned
body stays a game-sized mesh), and it is written as one GLB at real-world size, Y up. index.json beside
the files names each one with its kind, style, size, triangle count, author and license.
"""
import json
import os
import re
import sys

import bpy
import studio_bl5 as b5

BUDGET = 60000                  # triangles per model: a web game's character, not a film's
OUT = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else os.path.abspath("base_meshes")
os.makedirs(OUT, exist_ok=True)


def slug(name):
    return re.sub(r"[^a-z0-9]+", "_", name.lower().replace("primitve", "primitive")).strip("_")


def kind_of(name):
    n = name.lower()
    for k in ("body", "head", "hand", "foot", "eye", "skull", "jaw", "skeleton"):
        if k in n:
            return k
    return "other"


def style_of(name):
    n = name.lower()
    if "primitive" in n or "primitve" in n:
        return "primitive"
    if "stylized" in n:
        return "stylized"
    if "realistic" in n:
        return "realistic"
    if "planar" in n or "generic" in n:
        return "generic"
    return ""


index = b5._online_index()
meta = {(a["name"], a["id_type"]): a for a in index["assets"]}
wanted = [a for a in index["assets"] if a["id_type"] in ("OBJECT", "COLLECTION")]
seen = set()
rows = []
for a in wanted:
    key = (a["name"], a["id_type"])
    if key in seen:
        continue
    seen.add(key)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    name = a["name"]
    try:
        block = b5.online_essential(name, a["id_type"])
    except Exception as ex:                                     # noqa: BLE001
        rows.append({"name": name, "error": str(ex)[:200]})
        print("FAILED", name, ex)
        continue
    objs = [o for o in (block.all_objects if a["id_type"] == "COLLECTION" else [block]) if o.type == "MESH"]
    if not objs:
        rows.append({"name": name, "error": "no mesh in it"})
        continue
    # GAME-SIZED. A scanned body at its preview level is 1.36 million triangles. Each multiresolution
    # and subdivision modifier takes the highest level that keeps the whole model at or under BUDGET.
    def count():
        dg = bpy.context.evaluated_depsgraph_get()
        n = 0
        for o in objs:
            ev = o.evaluated_get(dg)
            m = ev.to_mesh()
            m.calc_loop_triangles()
            n += len(m.loop_triangles)
            ev.to_mesh_clear()
        return n
    mods = [m for o in objs for m in o.modifiers if m.type in ("MULTIRES", "SUBSURF")]
    for m in mods:
        m.levels = 0
    for m in mods:
        top = m.total_levels if m.type == "MULTIRES" else max(m.levels, m.render_levels, 2)
        for lv in range(1, top + 1):
            m.levels = lv
            if count() > BUDGET:
                m.levels = lv - 1
                break
    dg = bpy.context.evaluated_depsgraph_get()
    tris = 0
    lo = [1e9, 1e9, 1e9]
    hi = [-1e9, -1e9, -1e9]
    for o in objs:
        ev = o.evaluated_get(dg)
        m = ev.to_mesh()
        m.calc_loop_triangles()
        tris += len(m.loop_triangles)
        for v in m.vertices:
            w = ev.matrix_world @ v.co
            for i in range(3):
                lo[i] = min(lo[i], w[i])
                hi[i] = max(hi[i], w[i])
        ev.to_mesh_clear()
    file = slug(name) + ".glb"
    bpy.ops.export_scene.gltf(filepath=os.path.join(OUT, file), export_format="GLB", use_selection=False,          # the scene holds this model only
                              export_apply=True, export_yup=True, export_materials="EXPORT",
                              export_animations=False)
    m = a.get("meta") or {}
    rows.append({
        "name": name, "file": file, "kind": kind_of(name), "style": style_of(name),
        "parts": len(objs), "triangles": tris,
        "size_m": [round(hi[i] - lo[i], 3) for i in range(3)],
        "description": m.get("description", ""), "author": m.get("author", ""),
        "license": m.get("license", ""), "source": "Blender Online Essentials",
    })
    print("OK", name, tris, "tris", round(os.path.getsize(os.path.join(OUT, file)) / 1e6, 2), "MB")

with open(os.path.join(OUT, "index.json"), "w", encoding="utf-8") as f:
    json.dump({"models": rows}, f, indent=1)
print("DONE", len([r for r in rows if "file" in r]), "of", len(rows))
