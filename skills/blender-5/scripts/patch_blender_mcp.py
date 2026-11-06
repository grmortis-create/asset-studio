"""Fix the Blender 5.x gaps in the community Blender MCP add-on (ahujasid blender_mcp.py, v1.5).

    python patch_blender_mcp.py [path/to/blender_mcp.py]      default: the Blender 5.2 user add-on

Idempotent (safe to run again after an add-on update), keeps a .bak-studio copy once, writes a temp
file and os.replace()s it, keeps the file's own line ends. Restart Blender after it runs.

Gaps fixed (each checked on Blender 5.2.0):
  1. get_world_state snapshot read action.fcurves  -> AttributeError for any animated object on 5.x
  2. HDRI colour space 'Linear' does not exist      -> fell back to 'Non-Color'; now 'Linear Rec.709'
  3. AO multiplied into Base Color at 80%           -> double occlusion in Cycles/EEVEE; now off
  4. OBJ model import used import_scene.obj          -> removed in 4.0; now wm.obj_import
"""
import os
import sys

DEFAULT = os.path.join(os.environ.get("APPDATA", ""), "Blender Foundation", "Blender", "5.2",
                       "scripts", "addons", "blender_mcp.py")
MARK = "# studio-bl5 patch"

HELPER = '''
{mark}: Blender 5.x removed Action.fcurves (slotted actions, channelbags)
def _studio_action_fcurves(action, anim_data=None):
    if bpy.app.version < (5, 0, 0):
        return list(action.fcurves)
    from bpy_extras import anim_utils
    slots = [anim_data.action_slot] if anim_data is not None and getattr(anim_data, "action_slot", None) else list(action.slots)
    out = []
    for slot in slots:
        cb = anim_utils.action_get_channelbag_for_slot(action, slot)
        if cb:
            out.extend(cb.fcurves)
    return out

# {mark}: multiplying AO into Base Color darkens twice under path tracing; keep it off
_STUDIO_AO_INTO_BASE = False
'''


def patch(text, nl):
    done = []
    if MARK in text:
        return text, ["already patched"]
    anchor = "from bpy.app.handlers import persistent" + nl
    if anchor not in text:
        raise SystemExit("anchor import not found - add-on layout changed; patch by hand")
    text = text.replace(anchor, anchor + HELPER.format(mark=MARK).replace("\n", nl), 1)
    done.append("helper")

    old = "for fcurve in action.fcurves:"
    if old in text:
        text = text.replace(old, "for fcurve in _studio_action_fcurves(action, anim_data):  " + MARK, 1)
        done.append("1 fcurves")

    old = "env_tex.image.colorspace_settings.name = 'Linear'" + nl
    if old in text:
        text = text.replace(old, "env_tex.image.colorspace_settings.name = 'Linear Rec.709'  " + MARK + nl, 1)
        done.append("2a exr colour space")
    old = "for color_space in ['Linear', 'Linear Rec.709', 'Non-Color']:"
    if old in text:
        text = text.replace(old, "for color_space in ['Linear Rec.709', 'Linear', 'Non-Color']:  " + MARK, 1)
        done.append("2b hdr colour space")

    old = "if base_color_node:" + nl
    n = text.count(old)
    if n:
        text = text.replace(old, "if base_color_node and _STUDIO_AO_INTO_BASE:  " + MARK + nl)
        done.append(f"3 AO mix x{n}")

    old = "bpy.ops.import_scene.obj(filepath=main_file_path)"
    if old in text:
        text = text.replace(old, "(bpy.ops.wm.obj_import if bpy.app.version >= (4, 0, 0) else bpy.ops.import_scene.obj)(filepath=main_file_path)  " + MARK, 1)
        done.append("4 obj import")
    return text, done


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT
    raw = open(path, "rb").read()
    text = raw.decode("utf-8")
    nl = "\r\n" if "\r\n" in text else "\n"
    new, done = patch(text, nl)
    print(path, "->", ", ".join(done))
    if new == text:
        return
    compile(new, path, "exec")
    bak = path + ".bak-studio"
    if not os.path.exists(bak):
        with open(bak, "wb") as f:
            f.write(raw)
    tmp = path + ".tmp-studio"
    with open(tmp, "wb") as f:
        f.write(new.encode("utf-8"))
    os.replace(tmp, path)


if __name__ == "__main__":
    main()
