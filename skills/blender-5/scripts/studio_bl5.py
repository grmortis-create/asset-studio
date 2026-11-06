"""studio_bl5 - verified Blender 5.2 helpers for agents (import inside Blender: `import studio_bl5 as b5`).

Every call here was run on Blender 5.2.0 LTS. It exists so an agent does not have to remember which
4.x name broke: the engine id, the Principled socket names, Geometry Nodes modifier inputs, the
compositor data-block, the slotted Action API, colour-space names, and so on.

Installed into  %APPDATA%/Blender Foundation/Blender/5.2/scripts/modules/  by install.py, so every
Blender session (GUI with the MCP add-on, or --background) can import it.

    import studio_bl5 as b5
    b5.info()                                  # version, engines, online access, essentials, GPU
    b5.api("ShaderNodeBsdfPrincipled")         # live socket names / identifiers from THIS build
    b5.api("bpy.ops.object.bake")              # operator properties
    b5.api("Scene", "eevee")                   # RNA properties (with enum items) matching a filter
    b5.essentials()                            # the free assets bundled with Blender
    b5.add_gn_asset(obj, "Smooth by Angle", Angle=0.5236)
    mat = b5.polyhaven_material("rock_boulder_cracked", "2k")   # CC0, full PBR set
    b5.polyhaven_hdri("studio_small_09", "2k")
    b5.render("C:/tmp/shot.png", engine="CYCLES", samples=128)
"""
import json
import math
import os
import urllib.parse
import urllib.request
import zipfile

import bpy

UA = {"User-Agent": "studio-bl5/1.0 (Blender asset agent)"}

# --------------------------------------------------------------------------------------------
# Version facts
# --------------------------------------------------------------------------------------------

V5 = bpy.app.version >= (5, 0, 0)
V52 = bpy.app.version >= (5, 2, 0)

ENGINES = {"eevee": "BLENDER_EEVEE" if V5 else "BLENDER_EEVEE_NEXT",
           "cycles": "CYCLES", "workbench": "BLENDER_WORKBENCH"}

# Principled BSDF: the 3.x names agents still write -> the 4.0+ names
PRINCIPLED_ALIASES = {
    "Emission": "Emission Color", "Specular": "Specular IOR Level", "Clearcoat": "Coat Weight",
    "Clearcoat Roughness": "Coat Roughness", "Clearcoat Normal": "Coat Normal",
    "Subsurface": "Subsurface Weight", "Transmission": "Transmission Weight", "Sheen": "Sheen Weight",
    "Sheen Tint Color": "Sheen Tint", "Coat": "Coat Weight", "Specular Level": "Specular IOR Level",
}


def _cache(*parts):
    d = os.path.join(bpy.app.cachedir, "studio_bl5", *parts)
    os.makedirs(d, exist_ok=True)
    return d


def _get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def _download(url, path):
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path
    tmp = path + ".part"
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=300) as r, open(tmp, "wb") as f:
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)
    os.replace(tmp, path)
    return path


# --------------------------------------------------------------------------------------------
# Introspection: ask THIS build, never guess
# --------------------------------------------------------------------------------------------

def _enum_items(prop, owner=None):
    try:
        items = [i.identifier for i in prop.enum_items]
    except Exception:
        items = []
    if owner is not None and not prop.is_readonly and not prop.is_enum_flag:
        # dynamic enums (render.engine, view_transform, denoiser, ...) report a partial or empty
        # static list; the error message for a bad value lists the real items
        try:
            setattr(owner, prop.identifier, "__probe__")
        except TypeError as e:
            msg = str(e)
            if "(" in msg:
                inner = msg[msg.find("(") + 1:msg.rfind(")")]
                live = [s.strip().strip("'") for s in inner.split(",") if s.strip()]
                if len(live) > len(items):
                    items = live
        except Exception:
            pass
    return items


def _props(rna, owner=None, flt=None):
    out = {}
    for p in rna.properties:
        if p.identifier == "rna_type" or (flt and flt.lower() not in p.identifier.lower()):
            continue
        d = p.type.lower()
        if p.type == "ENUM":
            d += " " + "|".join(_enum_items(p, owner))
        elif p.type == "POINTER":
            d += " -> " + p.fixed_type.identifier
        elif p.type == "COLLECTION":
            d += " of " + p.fixed_type.identifier
        if p.is_readonly:
            d += " (read-only)"
        out[p.identifier] = d
    return out


def api(target, flt=None):
    """Live API facts from this Blender build.

    api("ShaderNodeBsdfPrincipled")  -> inputs/outputs (name, identifier, type) and node properties
    api("bpy.ops.object.bake")       -> operator properties
    api("Scene") / api("BevelModifier", "limit") -> RNA properties of a type (filter is a substring)
    api(bpy.context.scene.cycles, "denoise") -> properties of a live struct (dynamic enums resolved)
    """
    if not isinstance(target, str):
        return _props(target.bl_rna, target, flt)
    if target.startswith("bpy.ops."):
        mod, op = target[len("bpy.ops."):].split(".", 1)
        return _props(getattr(getattr(bpy.ops, mod), op).get_rna_type(), None, flt)
    name = target.split(".")[-1]
    cls = getattr(bpy.types, name, None)
    if cls is None:
        return {"error": f"bpy.types.{name} does not exist in {bpy.app.version_string}"}
    if issubclass(cls, bpy.types.Node):
        for tree_type in ("ShaderNodeTree", "GeometryNodeTree", "CompositorNodeTree"):
            tree = bpy.data.node_groups.new("__api_probe__", tree_type)
            try:
                node = tree.nodes.new(name)
            except RuntimeError:
                bpy.data.node_groups.remove(tree)
                continue
            res = {
                "tree": tree_type,
                "inputs": [(s.name, s.identifier, s.type) for s in node.inputs],
                "outputs": [(s.name, s.identifier, s.type) for s in node.outputs],
                "props": _props(node.bl_rna, node, flt),
            }
            bpy.data.node_groups.remove(tree)
            for k in [k for k in res["props"] if k in _props(bpy.types.Node.bl_rna)]:
                res["props"].pop(k)
            return res
    return _props(cls.bl_rna, None, flt)


def info():
    """One-glance facts an agent needs before it writes any bpy."""
    prefs = bpy.context.preferences
    cyc = prefs.addons.get("cycles")
    devices = []
    if cyc:
        try:
            cyc.preferences.refresh_devices()
            devices = [(d.name, d.type, d.use) for d in cyc.preferences.devices]
        except Exception:
            pass
    return {
        "version": bpy.app.version, "python": __import__("sys").version.split()[0],
        "engines": _enum_items(bpy.context.scene.render.bl_rna.properties["engine"], bpy.context.scene.render),
        "online_access": bpy.app.online_access,
        "essentials_dir": essentials_dir(),
        "cycles_compute": getattr(cyc.preferences, "compute_device_type", None) if cyc else None,
        "cycles_devices": devices,
        "background": bpy.app.background,
        "mcp_server": bool(getattr(getattr(bpy.types, "blendermcp_server", None), "running", False)),
    }


# --------------------------------------------------------------------------------------------
# Free bundled assets (Essentials, CC0)
# --------------------------------------------------------------------------------------------

def essentials_dir():
    return os.path.join(bpy.utils.system_resource("DATAFILES"), "assets")


def essentials(kind=None):
    """{file: [asset names]} for the bundled Essentials. kind: 'nodes' | 'brushes' | None (both)."""
    out = {}
    root = essentials_dir()
    for sub in ("nodes", "brushes"):
        if kind and kind != sub:
            continue
        d = os.path.join(root, sub)
        for fn in sorted(os.listdir(d)) if os.path.isdir(d) else []:
            if not fn.endswith(".blend"):
                continue
            with bpy.data.libraries.load(os.path.join(d, fn), assets_only=True) as (src, _dst):
                names = list(src.node_groups) + list(getattr(src, "brushes", []))
            out[f"{sub}/{fn}"] = names
    return out


def append_essential(name, collection="node_groups"):
    """Append one bundled Essentials asset by name (default: a node group). Returns the data-block."""
    have = getattr(bpy.data, collection).get(name)
    if have:
        return have
    root = essentials_dir()
    for sub in ("nodes", "brushes"):
        d = os.path.join(root, sub)
        for fn in os.listdir(d) if os.path.isdir(d) else []:
            if not fn.endswith(".blend"):
                continue
            path = os.path.join(d, fn)
            with bpy.data.libraries.load(path, link=False, assets_only=True) as (src, dst):
                if name in getattr(src, collection, []):
                    setattr(dst, collection, [name])
                    found = True
                else:
                    found = False
            if found:
                return getattr(bpy.data, collection)[name]
    raise KeyError(f"{name!r} is not in the bundled Essentials ({collection})")


# --------------------------------------------------------------------------------------------
# Online Essentials (5.2, official, CC0): parametric materials, HDR worlds, base meshes, brushes
# --------------------------------------------------------------------------------------------

_ID_COLL = {"MATERIAL": "materials", "WORLD": "worlds", "OBJECT": "objects", "COLLECTION": "collections",
            "NODETREE": "node_groups", "BRUSH": "brushes"}


def _online_base():
    try:
        return bpy.types.AssetLibrary.online_assets_url()
    except Exception:
        return "https://cdn.extensions.blender.org/asset-libraries/essentials/"


def _online_index():
    """The Online Essentials listing: Blender's own synced cache, else fetched from the CDN."""
    try:
        cache = bpy.types.AssetLibrary.online_assets_cache_path()
        page = os.path.join(cache, "_v1", "assets-00000.json")
        if os.path.exists(page):
            with open(page, encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    base = _online_base()
    meta = _get_json(base + "_asset-library-meta.json")
    index = _get_json(base + meta["api_versions"]["v1"]["url"])
    data = {"assets": [], "files": []}
    for p in index["pages"]:
        pg = _get_json(base + p["url"])
        data["assets"] += pg["assets"]
        data["files"] += pg["files"]
    return data


def online_essentials(id_type=None):
    """[(name, id_type, description)] in Blender 5.2's Online Essentials. id_type: MATERIAL | WORLD |
    OBJECT | COLLECTION | NODETREE | BRUSH."""
    seen, out = set(), []
    for a in _online_index()["assets"]:
        if id_type and a["id_type"] != id_type.upper():
            continue
        key = (a["name"], a["id_type"])
        if key in seen:
            continue
        seen.add(key)
        out.append((a["name"], a["id_type"], a.get("meta", {}).get("description", "")))
    return out


def online_essential(name, id_type=None, link_to_scene=True):
    """Download (SHA-256 checked, cached) and append one Online Essentials asset. Returns the data-block.
    Objects/collections are linked into the scene; a WORLD becomes the scene world."""
    import hashlib
    data = _online_index()
    cand = [a for a in data["assets"] if a["name"] == name and (not id_type or a["id_type"] == id_type.upper())]
    if not cand:
        raise KeyError(f"{name!r} not in Online Essentials; see online_essentials()")
    a = cand[0]
    have = getattr(bpy.data, _ID_COLL[a["id_type"]]).get(name)
    if have is not None and not have.library:
        return have                      # already in this file: reuse, do not append a .001 copy
    rel = a["files"][0]
    finfo = next((f for f in data["files"] if f["path"] == rel), {})
    path = os.path.join(_cache("online_essentials"), *rel.split("/"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    _download(_online_base() + rel, path)
    want = finfo.get("hash", "").split(":", 1)[-1].lower()
    if want:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        if h.hexdigest() != want:
            os.remove(path)
            raise IOError(f"hash mismatch for {rel}; deleted, try again")
    coll = _ID_COLL[a["id_type"]]
    before = set(getattr(bpy.data, coll))
    with bpy.data.libraries.load(path, link=False, clear_asset_data=True) as (src, dst):
        setattr(dst, coll, [name])
    new = [x for x in getattr(bpy.data, coll) if x not in before]
    block = new[0] if new else getattr(bpy.data, coll)[name]
    if link_to_scene:
        sc = bpy.context.scene
        if a["id_type"] == "OBJECT" and block.name not in sc.collection.all_objects:
            sc.collection.objects.link(block)
        elif a["id_type"] == "COLLECTION" and block not in sc.collection.children_recursive:
            sc.collection.children.link(block)
        elif a["id_type"] == "WORLD":
            sc.world = block
    return block


# --------------------------------------------------------------------------------------------
# Geometry Nodes modifier inputs (5.2 changed the access path)
# --------------------------------------------------------------------------------------------

def gn_inputs(mod):
    """{interface name: identifier} for a NODES modifier's group inputs."""
    tree = mod.node_group
    return {it.name: it.identifier for it in tree.interface.items_tree
            if it.item_type == "SOCKET" and it.in_out == "INPUT"}


def set_gn_input(mod, name, value):
    """Set a GN modifier input by its interface NAME (or identifier). Works on 5.2 and older.
    Some Essentials groups repeat a name with two socket types (Scatter on Surface has a vector and a
    float 'Randomize Scale'): the socket whose type fits the value wins."""
    items = [it for it in mod.node_group.interface.items_tree
             if it.item_type == "SOCKET" and it.in_out == "INPUT" and name in (it.name, it.identifier)]
    if not items:
        raise KeyError(f"{name!r} not in {list(gn_inputs(mod))}")
    if len(items) > 1:
        vec = hasattr(value, "__len__") and not isinstance(value, str)
        items.sort(key=lambda it: (("Vector" in it.socket_type or "Color" in it.socket_type) != vec))
    ident = items[0].identifier
    if V52:
        getattr(mod.properties.inputs, ident).value = value
    else:
        mod[ident] = value
    mod.id_data.update_tag()


def add_gn_asset(obj, group_name, **inputs):
    """Add a NODES modifier that runs a bundled Essentials node group, with inputs by name."""
    group = append_essential(group_name)
    mod = obj.modifiers.new(group_name, "NODES")
    mod.node_group = group
    for k, v in inputs.items():
        set_gn_input(mod, k.replace("_", " ") if k.replace("_", " ") in gn_inputs(mod) else k, v)
    return mod


# --------------------------------------------------------------------------------------------
# Shading
# --------------------------------------------------------------------------------------------

def sock(node, key, output=False):
    """A node socket by IDENTIFIER or name. node.inputs["..."] matches the NAME only, and the Mix
    node has three inputs named 'A' (float, vector, colour) - sock(mix, "A_Color") gets the right
    one; the enabled socket wins when a name repeats."""
    socks = node.outputs if output else node.inputs
    for s in socks:
        if s.identifier == key:
            return s
    named = [s for s in socks if s.name == key]
    if not named:
        raise KeyError(f"{node.bl_idname} has no {'output' if output else 'input'} {key!r}: "
                       f"{[(s.name, s.identifier) for s in socks]}")
    return next((s for s in named if s.enabled), named[0])


def principled(mat):
    for n in mat.node_tree.nodes:
        if n.bl_idname == "ShaderNodeBsdfPrincipled":
            return n
    raise KeyError(f"{mat.name} has no Principled BSDF")


def pin(bsdf, name):
    """A Principled input by name, accepting the 3.x names (Emission -> Emission Color, ...)."""
    name = PRINCIPLED_ALIASES.get(name, name)
    return bsdf.inputs[name]


def pbr_material(name, base_color=(0.8, 0.8, 0.8, 1.0), roughness=0.5, metallic=0.0, **inputs):
    """A new material (5.x creates the Principled tree itself; do not set use_nodes).

    Extra Principled inputs by name, old or new: pbr_material("Gold", (1,.77,.34,1), .25, 1,
    Coat_Weight=0.2, Emission_Color=(1,.5,.1,1), Emission_Strength=2)
    """
    mat = bpy.data.materials.new(name)
    if not V5:
        mat.use_nodes = True
    b = principled(mat)
    b.inputs["Base Color"].default_value = base_color if len(base_color) == 4 else (*base_color, 1.0)
    b.inputs["Roughness"].default_value = roughness
    b.inputs["Metallic"].default_value = metallic
    for k, v in inputs.items():
        pin(b, k.replace("_", " ")).default_value = v
    return mat


def _img(path, non_color):
    img = bpy.data.images.load(path, check_existing=True)
    img.colorspace_settings.name = "Non-Color" if non_color else "sRGB"
    return img


def textured_material(name, maps, uv_scale=1.0, displacement="bump", disp_scale=0.05, normal_strength=1.0,
                      vary=False):
    """A full PBR material from image files.

    maps keys: color, roughness, metallic, normal (OpenGL), normal_dx, arm (AO/Rough/Metal packed),
    displacement, alpha. AO is NOT multiplied into Base Color (Cycles/EEVEE compute occlusion).
    displacement: 'bump' (default, cheap), 'true' (needs Cycles + subdivision), or None.
    uv_scale: tiles per UV unit - a number or (u, v) for non-square textures.
    vary=True: every object that uses the material gets its own texture offset and a small
    brightness/hue change (Object Info > Random), so 20 planks do not look like one board copied.
    """
    mat = bpy.data.materials.new(name)
    if not V5:
        mat.use_nodes = True
    nt = mat.node_tree
    N, L = nt.nodes, nt.links
    b = principled(mat)
    out = next(n for n in N if n.bl_idname == "ShaderNodeOutputMaterial")
    tc = N.new("ShaderNodeTexCoord"); tc.location = (-1200, 0)
    mp = N.new("ShaderNodeMapping"); mp.location = (-1000, 0); mp.name = "Mapping"
    su, sv = (uv_scale, uv_scale) if not hasattr(uv_scale, "__len__") else uv_scale
    mp.inputs["Scale"].default_value = (su, sv, 1.0)
    L.new(tc.outputs["UV"], mp.inputs["Vector"])
    oi = None
    if vary:
        oi = N.new("ShaderNodeObjectInfo"); oi.location = (-1400, -300)
        off = N.new("ShaderNodeVectorMath"); off.operation = "SCALE"; off.location = (-1200, -300)
        off.inputs["Scale"].default_value = 37.0
        L.new(oi.outputs["Random"], off.inputs[0])
        L.new(off.outputs["Vector"], mp.inputs["Location"])
    y = 400

    def tex(path, non_color):
        nonlocal y
        t = N.new("ShaderNodeTexImage"); t.location = (-700, y); y -= 280
        t.image = _img(path, non_color)
        L.new(mp.outputs["Vector"], t.inputs["Vector"])
        return t

    if maps.get("color"):
        col = tex(maps["color"], False).outputs["Color"]
        if vary:
            hsv = N.new("ShaderNodeHueSaturation"); hsv.location = (-400, 500); hsv.name = "Vary"
            rv = N.new("ShaderNodeMapRange"); rv.location = (-650, 650)
            rv.inputs["To Min"].default_value, rv.inputs["To Max"].default_value = 0.8, 1.15
            rh = N.new("ShaderNodeMapRange"); rh.location = (-650, 850)
            rh.inputs["To Min"].default_value, rh.inputs["To Max"].default_value = 0.485, 0.515
            fr = N.new("ShaderNodeMath"); fr.operation = "FRACT"; fr.location = (-850, 850)
            mul = N.new("ShaderNodeMath"); mul.operation = "MULTIPLY"; mul.inputs[1].default_value = 7.31
            L.new(oi.outputs["Random"], rv.inputs["Value"])
            L.new(oi.outputs["Random"], mul.inputs[0]); L.new(mul.outputs[0], fr.inputs[0])
            L.new(fr.outputs[0], rh.inputs["Value"])
            L.new(rv.outputs["Result"], hsv.inputs["Value"]); L.new(rh.outputs["Result"], hsv.inputs["Hue"])
            L.new(col, hsv.inputs["Color"]); col = hsv.outputs["Color"]
        L.new(col, b.inputs["Base Color"])
    if maps.get("arm") and not maps.get("roughness"):
        t = tex(maps["arm"], True)
        sep = N.new("ShaderNodeSeparateColor"); sep.location = (-400, y + 280)
        L.new(t.outputs["Color"], sep.inputs["Color"])
        L.new(sep.outputs["Green"], b.inputs["Roughness"])
        L.new(sep.outputs["Blue"], b.inputs["Metallic"])
    if maps.get("roughness"):
        L.new(tex(maps["roughness"], True).outputs["Color"], b.inputs["Roughness"])
    if maps.get("metallic"):
        L.new(tex(maps["metallic"], True).outputs["Color"], b.inputs["Metallic"])
    nrm = maps.get("normal") or maps.get("normal_dx")
    if nrm:
        t = tex(nrm, True)
        nm = N.new("ShaderNodeNormalMap"); nm.location = (-300, y + 280)
        nm.inputs["Strength"].default_value = normal_strength
        src = t.outputs["Color"]
        if not maps.get("normal") and maps.get("normal_dx"):   # DirectX map: flip green
            sep = N.new("ShaderNodeSeparateColor"); comb = N.new("ShaderNodeCombineColor")
            inv = N.new("ShaderNodeMath"); inv.operation = "SUBTRACT"; inv.inputs[0].default_value = 1.0
            L.new(src, sep.inputs["Color"])
            L.new(sep.outputs["Red"], comb.inputs["Red"])
            L.new(sep.outputs["Green"], inv.inputs[1]); L.new(inv.outputs[0], comb.inputs["Green"])
            L.new(sep.outputs["Blue"], comb.inputs["Blue"])
            src = comb.outputs["Color"]
        L.new(src, nm.inputs["Color"])
        L.new(nm.outputs["Normal"], b.inputs["Normal"])
    if maps.get("alpha"):
        L.new(tex(maps["alpha"], True).outputs["Color"], b.inputs["Alpha"])
    if maps.get("displacement") and displacement:
        t = tex(maps["displacement"], True)
        d = N.new("ShaderNodeDisplacement"); d.location = (-200, -500)
        d.inputs["Scale"].default_value = disp_scale
        d.inputs["Midlevel"].default_value = 0.5
        L.new(t.outputs["Color"], d.inputs["Height"])
        L.new(d.outputs["Displacement"], out.inputs["Displacement"])
        mat.displacement_method = "BOTH" if displacement == "true" else "BUMP"
    return mat


# --------------------------------------------------------------------------------------------
# Free online assets: Poly Haven (CC0) and ambientCG (CC0)
# --------------------------------------------------------------------------------------------

def polyhaven_search(asset_type="textures", categories=None, query=None, limit=30):
    """Poly Haven assets. asset_type: hdris | textures | models. Returns [(id, name, categories)]."""
    url = f"https://api.polyhaven.com/assets?t={asset_type}"
    if categories:
        url += "&c=" + urllib.parse.quote(categories)
    data = _get_json(url)
    rows = []
    for aid, a in data.items():
        text = (aid + " " + a.get("name", "") + " " + " ".join(a.get("tags", [])) + " "
                + " ".join(a.get("categories", []))).lower()
        if query and not all(w in text for w in query.lower().split()):
            continue
        rows.append((aid, a.get("name"), a.get("categories", []), a.get("download_count", 0)))
    rows.sort(key=lambda r: -r[3])
    return [r[:3] for r in rows[:limit]]


def _ph_pick(files, key, res, fmts):
    entry = files.get(key, {}).get(res) or next(iter(files.get(key, {}).values()), None)
    if not entry:
        return None
    for f in fmts:
        if f in entry:
            return entry[f]["url"]
    return None


def polyhaven_material(asset_id, res="2k", uv_scale=None, displacement="bump", disp_scale=0.05, name=None,
                       vary=False):
    """Download a Poly Haven texture set (CC0) and build a correct 5.x PBR material.
    uv_scale=None: real-world size from Poly Haven (/info dimensions, mm), so with metre-sized UVs
    (box_uv) a 0.5 m texture repeats every 0.5 m. vary: see textured_material."""
    files = _get_json(f"https://api.polyhaven.com/files/{asset_id}")
    d = _cache("polyhaven", asset_id, res)
    want = {
        "color": ("Diffuse", ("jpg", "png")), "roughness": ("Rough", ("jpg", "png")),
        "metallic": ("Metal", ("jpg", "png")), "normal": ("nor_gl", ("jpg", "png")),
        "displacement": ("Displacement", ("png", "jpg")), "alpha": ("Alpha", ("png", "jpg")),
    }
    maps = {}
    for k, (key, fmts) in want.items():
        url = _ph_pick(files, key, res, fmts)
        if url:
            maps[k] = _download(url, os.path.join(d, url.rsplit("/", 1)[-1]))
    if "roughness" not in maps:
        url = _ph_pick(files, "arm", res, ("jpg", "png"))
        if url:
            maps["arm"] = _download(url, os.path.join(d, url.rsplit("/", 1)[-1]))
    if uv_scale is None:
        try:
            dx, dy = _get_json(f"https://api.polyhaven.com/info/{asset_id}")["dimensions"][:2]
            uv_scale = (1000.0 / dx, 1000.0 / dy)
        except Exception:
            uv_scale = 1.0
    return textured_material(name or f"PH_{asset_id}", maps, uv_scale, displacement, disp_scale, vary=vary)


def polyhaven_hdri(asset_id, res="2k", strength=1.0, rotation_deg=0.0, world_name=None):
    """Download a Poly Haven HDRI (CC0) and make it the scene world. Blender tags .hdr/.exr linear."""
    files = _get_json(f"https://api.polyhaven.com/files/{asset_id}")
    hdri = files["hdri"].get(res) or next(iter(files["hdri"].values()))
    url = (hdri.get("hdr") or hdri.get("exr"))["url"]
    path = _download(url, os.path.join(_cache("polyhaven", asset_id), url.rsplit("/", 1)[-1]))
    world = bpy.data.worlds.new(world_name or f"PH_{asset_id}")
    nt = world.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    tc = nt.nodes.new("ShaderNodeTexCoord"); tc.location = (-900, 0)
    mp = nt.nodes.new("ShaderNodeMapping"); mp.location = (-700, 0)
    mp.inputs["Rotation"].default_value[2] = math.radians(rotation_deg)
    env = nt.nodes.new("ShaderNodeTexEnvironment"); env.location = (-450, 0)
    env.image = bpy.data.images.load(path, check_existing=True)
    bg = nt.nodes.new("ShaderNodeBackground"); bg.location = (-150, 0)
    bg.inputs["Strength"].default_value = strength
    out = nt.nodes.new("ShaderNodeOutputWorld"); out.location = (100, 0)
    nt.links.new(tc.outputs["Generated"], mp.inputs["Vector"])
    nt.links.new(mp.outputs["Vector"], env.inputs["Vector"])
    nt.links.new(env.outputs["Color"], bg.inputs["Color"])
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])
    bpy.context.scene.world = world
    return world


def polyhaven_model(asset_id, res="2k"):
    """Download a Poly Haven model (CC0) as glTF with its textures and import it. Returns new objects."""
    files = _get_json(f"https://api.polyhaven.com/files/{asset_id}")
    g = files["gltf"].get(res) or next(iter(files["gltf"].values()))
    g = g["gltf"]
    d = _cache("polyhaven", asset_id, res)
    main = _download(g["url"], os.path.join(d, g["url"].rsplit("/", 1)[-1]))
    for rel, inc in g.get("include", {}).items():
        p = os.path.join(d, *rel.split("/"))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        _download(inc["url"], p)
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=main)
    return [o for o in bpy.data.objects if o not in before]


def ambientcg_search(query, asset_type="material", limit=10):
    """ambientCG assets (CC0). Returns [(id, title, [download attributes])]."""
    url = ("https://ambientcg.com/api/v3/assets?" + urllib.parse.urlencode(
        {"type": asset_type, "q": query, "limit": limit, "include": "downloads,title"}))
    data = _get_json(url)
    items = data.get("assets") or data.get("data") or []
    out = []
    for a in items:
        aid = a.get("id") or a.get("assetId")
        out.append((aid, a.get("title"), [x.get("attributes") for x in a.get("downloads", [])]))
    return out


def ambientcg_material(asset_id, res="2K-JPG", uv_scale=1.0, displacement="bump", disp_scale=0.05):
    """Download an ambientCG material zip (CC0) and build a 5.x PBR material."""
    zurl = f"https://ambientcg.com/get?file={asset_id}_{res}.zip"
    d = _cache("ambientcg", asset_id, res)
    z = _download(zurl, os.path.join(d, f"{asset_id}_{res}.zip"))
    with zipfile.ZipFile(z) as zf:
        for m in zf.namelist():
            if "/" in m or "\\" in m or m.startswith(".."):
                continue
            if not os.path.exists(os.path.join(d, m)):
                zf.extract(m, d)
    maps = {}
    for fn in os.listdir(d):
        low = fn.lower()
        p = os.path.join(d, fn)
        if low.endswith(".zip") or low.endswith(".usdc") or low.endswith(".mtlx"):
            continue
        if "_color" in low: maps["color"] = p
        elif "_roughness" in low: maps["roughness"] = p
        elif "_metalness" in low: maps["metallic"] = p
        elif "_normalgl" in low: maps["normal"] = p
        elif "_normaldx" in low: maps["normal_dx"] = p
        elif "_displacement" in low: maps["displacement"] = p
        elif "_opacity" in low: maps["alpha"] = p
    return textured_material(f"ACG_{asset_id}", maps, uv_scale, displacement, disp_scale)


# --------------------------------------------------------------------------------------------
# Mesh, animation, compositor, render
# --------------------------------------------------------------------------------------------

def smooth_by_angle(obj, angle_deg=30.0, keep_sharp=True):
    """5.x replacement for use_auto_smooth. Applies to the mesh data (no modifier)."""
    me = obj.data
    me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
    me.set_sharp_from_angle(angle=math.radians(angle_deg))
    me.update()


def box_uv(obj, scale=1.0, grain_axis=None, uv_name="UVMap"):
    """World-size box-projection UVs (1 UV unit = 1/scale metres) with no operator or edit mode.
    The texture's U runs along grain_axis (0/1/2 = local X/Y/Z; default: the mesh's longest side),
    so wood grain follows each plank. For variation between planks, offset in the shader
    (Object Info > Random -> Mapping Location) so the UVs stay clean for export."""
    import bmesh
    me = obj.data
    bm = bmesh.new()
    bm.from_mesh(me)
    if grain_axis is None:
        xs = [[v.co[i] for v in bm.verts] for i in range(3)]
        grain_axis = max(range(3), key=lambda i: max(xs[i]) - min(xs[i]) if xs[i] else 0)
    uv = bm.loops.layers.uv.get(uv_name) or bm.loops.layers.uv.new(uv_name)
    for f in bm.faces:
        n = f.normal
        a = max(range(3), key=lambda i: abs(n[i]))
        rest = [i for i in range(3) if i != a]
        u_ax = grain_axis if grain_axis in rest else rest[0]
        v_ax = rest[1] if u_ax == rest[0] else rest[0]
        for lp in f.loops:
            lp[uv].uv = (lp.vert.co[u_ax] * scale, lp.vert.co[v_ax] * scale)
    bm.to_mesh(me)
    bm.free()
    me.update()


def fcurve(obj, data_path, index=0, group=None):
    """The F-curve for obj.data_path[index] on 5.x slotted actions (Action.fcurves is gone)."""
    from bpy_extras import anim_utils
    ad = obj.animation_data_create()
    if ad.action is None:
        ad.action = bpy.data.actions.new(f"{obj.name}Action")
    act = ad.action
    if ad.action_slot is None:
        slot = act.slots.new(id_type="OBJECT", name=obj.name)
        ad.action_slot = slot
    cb = anim_utils.action_ensure_channelbag_for_slot(act, ad.action_slot)
    return cb.fcurves.ensure(data_path, index=index, group_name=group or "")


def action_fcurves(action, slot=None):
    """All F-curves of an action (5.x: through slot channelbags)."""
    if not V5:
        return list(action.fcurves)
    from bpy_extras import anim_utils
    out = []
    for s in ([slot] if slot else action.slots):
        cb = anim_utils.action_get_channelbag_for_slot(action, s)
        if cb:
            out.extend(cb.fcurves)
    return out


def compositor(scene=None):
    """The scene's compositor node group (5.x data-block); creates Render Layers -> Group Output."""
    scene = scene or bpy.context.scene
    tree = scene.compositing_node_group
    if tree is None:
        tree = bpy.data.node_groups.new(f"{scene.name} Compositor", "CompositorNodeTree")
        scene.compositing_node_group = tree
        rl = tree.nodes.new("CompositorNodeRLayers"); rl.location = (-300, 0)
        out = tree.nodes.new("NodeGroupOutput"); out.location = (300, 0)
        tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        tree.links.new(rl.outputs["Image"], out.inputs["Image"])
    return tree


def use_gpu(scene=None):
    """Cycles on the GPU if one exists (OPTIX > CUDA > HIP > ONEAPI > METAL). Returns the backend."""
    scene = scene or bpy.context.scene
    cyc = bpy.context.preferences.addons["cycles"].preferences
    for backend in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
        try:
            cyc.compute_device_type = backend
        except TypeError:
            continue
        cyc.refresh_devices()
        gpus = [d for d in cyc.devices if d.type == backend]
        if gpus:
            for d in cyc.devices:
                d.use = d.type == backend
            scene.cycles.device = "GPU"
            return backend
    scene.cycles.device = "CPU"
    return "CPU"


def render(path, engine="CYCLES", samples=128, res=(1600, 1200), camera=None, transparent=False,
           view="AgX", look="AgX - Medium High Contrast", gpu=True):
    """Render one still to path with 5.x-correct settings. Returns the path."""
    sc = bpy.context.scene
    sc.render.engine = ENGINES.get(engine.lower(), engine)
    sc.render.resolution_x, sc.render.resolution_y = res
    sc.render.resolution_percentage = 100
    sc.render.film_transparent = transparent
    ims = sc.render.image_settings
    ims.media_type = "IMAGE"
    ims.file_format = "PNG"
    ims.color_mode = "RGBA" if transparent else "RGB"
    sc.view_settings.view_transform = view
    try:
        sc.view_settings.look = look
    except TypeError:
        pass
    if sc.render.engine == "CYCLES":
        if gpu:
            use_gpu(sc)
        sc.cycles.samples = samples
        sc.cycles.use_adaptive_sampling = True
        sc.cycles.use_denoising = True
    elif sc.render.engine == "BLENDER_EEVEE":
        sc.eevee.taa_render_samples = samples
        sc.eevee.use_raytracing = True
    if camera:
        sc.camera = camera if not isinstance(camera, str) else bpy.data.objects[camera]
    sc.render.filepath = path
    bpy.ops.render.render(write_still=True)
    return path


def live_load(path, collection="LIVE", scene=None, frame=True, keep=("MESH", "ARMATURE", "EMPTY", "CURVE")):
    """Show a file in the open window: the bridge from a headless build to the MCP view.

    Replaces what the collection held, so each new build swaps in place and the owner watches one
    model improve. .blend, .glb/.gltf, .fbx and .obj. A game GLB with KTX2 textures does not import
    in Blender: load the build's model.blend or a --no-ktx2 GLB. Returns {objects, tris, collection}.
    """
    sc = scene or bpy.context.scene
    path = os.path.abspath(path)
    if not os.path.exists(path):
        raise FileNotFoundError(path)
    col = bpy.data.collections.get(collection)
    if col is None:
        col = bpy.data.collections.new(collection)
    if col not in sc.collection.children_recursive:
        sc.collection.children.link(col)
    for ob in list(col.objects):
        bpy.data.objects.remove(ob)
    before = set(bpy.data.objects)
    ext = os.path.splitext(path)[1].lower()
    if ext == ".blend":
        with bpy.data.libraries.load(path, link=False) as (src, dst):
            dst.objects = list(src.objects)
    elif ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".fbx":
        bpy.ops.wm.fbx_import(filepath=path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    else:
        raise ValueError(f"live_load cannot read {ext}")
    new = [o for o in bpy.data.objects if o not in before]
    tris = 0
    for ob in new:
        if ob.type not in keep:
            bpy.data.objects.remove(ob)
            continue
        for c in list(ob.users_collection):
            c.objects.unlink(ob)
        col.objects.link(ob)
        if ob.type == "MESH":
            ob.data.calc_loop_triangles()
            tris += len(ob.data.loop_triangles)
    shown = list(col.objects)
    if frame and not bpy.app.background:
        for win in bpy.context.window_manager.windows:
            if win.scene != sc:
                continue
            for area in win.screen.areas:
                if area.type != "VIEW_3D":
                    continue
                area.spaces[0].shading.type = "MATERIAL"
                region = next((r for r in area.regions if r.type == "WINDOW"), None)
                if region is None:
                    continue
                vl = win.view_layer
                for ob in vl.objects:
                    ob.select_set(False)
                for ob in shown:
                    if ob.name in vl.objects:
                        ob.select_set(True, view_layer=vl)
                with bpy.context.temp_override(window=win, area=area, region=region):
                    bpy.ops.view3d.view_selected()
                area.tag_redraw()
    return {"objects": len(shown), "tris": tris, "collection": col.name}


def frame_camera(objs, cam_name="Cam", lens=60, direction=(1.0, -1.2, 0.7), margin=1.15):
    """A camera that frames objs from direction. Returns the camera object."""
    from mathutils import Vector
    pts = [o.matrix_world @ Vector(c) for o in objs for c in o.bound_box]
    lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    center, radius = (lo + hi) / 2, (hi - lo).length / 2
    cam = bpy.data.objects.get(cam_name)
    if cam is None:
        cam = bpy.data.objects.new(cam_name, bpy.data.cameras.new(cam_name))
        bpy.context.scene.collection.objects.link(cam)
    cam.data.lens = lens
    fov = 2 * math.atan(cam.data.sensor_width / (2 * lens))
    dist = radius * margin / math.sin(fov / 2)
    dirv = Vector(direction).normalized()
    cam.location = center + dirv * dist
    cam.rotation_euler = (center - cam.location).to_track_quat("-Z", "Y").to_euler()
    bpy.context.scene.camera = cam
    return cam
