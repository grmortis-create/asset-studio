"""bl5_lint - find Blender 4.x habits that break or misbehave on Blender 5.2, before the code runs.

    python bl5_lint.py script.py [more.py ...]      lint files
    python bl5_lint.py -                            lint stdin (paste the execute_blender_code body)

Exit code 1 when an ERROR is found. Every rule below was checked on Blender 5.2.0 LTS.
No Blender needed: it is a text scan, so a hit inside a version branch (if bpy.app.version < (5,0,0))
is still reported - read the line before you change it.
"""
import re
import sys

E, W = "ERROR", "WARN"
RULES = [
    # render / engine
    (E, r"BLENDER_EEVEE_NEXT", "engine id is 'BLENDER_EEVEE' on 5.x"),
    (E, r"""engine\s*=\s*['"](cycles|eevee|workbench)['"]""", "engine enums are upper case: 'CYCLES', 'BLENDER_EEVEE', 'BLENDER_WORKBENCH'"),
    (E, r"\.use_gtao\b|\.gtao_quality\b", "removed in 5.0 (EEVEE AO is always on)"),
    (E, r"eevee\.gtao_distance", "moved: view_layer.eevee.ambient_occlusion_distance"),
    (E, r"\buse_bloom\b|\bbloom_(intensity|threshold|radius|color)\b", "EEVEE bloom removed in 4.2: use the compositor Glare node"),
    (E, r"\.use_ssr\b|\bssr_\w+|\.use_soft_shadows\b|\bgi_diffuse_bounces\b", "legacy EEVEE property removed in 4.2/4.3"),
    (E, r"\.shadow_method\b|use_contact_shadow\b", "legacy EEVEE property removed in 4.3"),
    (E, r"fast_gi_thickness_far", "removed in 5.2"),
    (E, r"render\.bake_type|\.use_bake_\w+|render\.bake_margin\b", "use scene.render.bake.<prop> (5.0)"),
    (E, r"bake\(\s*bake_type\s*=", "operator argument is type=, e.g. bpy.ops.object.bake(type='NORMAL')"),
    (E, r"cycles\.feature_set", "CyclesRenderSettings.feature_set removed in 5.0"),
    (E, r"cycles\.(dicing_rate|use_adaptive_subdivision)", "adaptive subdivision moved to SubsurfModifier.use_adaptive_subdivision (5.0)"),
    (W, r"file_format\s*=\s*['\"](FFMPEG|AVI_JPEG|AVI_RAW)['\"]", "set image_settings.media_type = 'VIDEO' first (5.0)"),
    (E, r"colorspace_settings\.name\s*=\s*['\"]Linear['\"]", "no 'Linear' colour space: use 'Linear Rec.709' (or leave Blender's default)"),
    (E, r"cast_shadow", "light.cycles.cast_shadow -> light.use_shadow (4.2)"),
    (E, r"user_motion_blur", "typo from the 4.2 notes: render.use_motion_blur"),
    # compositor
    (E, r"scene\.node_tree\b|context\.scene\.node_tree\b", "compositor tree is scene.compositing_node_group (5.0)"),
    (W, r"scene\.use_nodes\s*=", "Scene.use_nodes is deprecated (5.0): create/assign scene.compositing_node_group"),
    (E, r"CompositorNodeComposite\b", "Composite node removed (5.0): use NodeGroupOutput with a Color socket"),
    (E, r"CompositorNode(Math|Gamma|MapValue|Texture|SunBeams|MixRGB|ValToRGB|Invert|CurveRGB)\b", "compositor uses the shared ShaderNode* node now, or the node was removed (5.0)"),
    (E, r"\.file_slots\b|\.layer_slots\b|\bbase_path\b", "File Output node: directory / file_name / file_output_items (5.0)"),
    # materials / shading
    (E, r"""inputs\[\s*['"](Emission|Specular|Clearcoat|Clearcoat Roughness|Clearcoat Normal|Subsurface|Subsurface Color|Transmission|Transmission Roughness|Sheen)['"]\s*\]""",
     "Principled BSDF v2 names (4.0): Emission Color, Specular IOR Level, Coat Weight, Coat Roughness, Coat Normal, Subsurface Weight, Transmission Weight, Sheen Weight"),
    (W, r"\b(mat|material|world|light)\w*\.use_nodes\s*=\s*True", "use_nodes is deprecated and always True on 5.x: delete the line (keep only under a < (5,0,0) branch)"),
    (W, r"ShaderNodeMixRGB", "legacy node; prefer ShaderNodeMix with data_type='RGBA' (inputs 'A_Color'/'B_Color', 'Factor_Float')"),
    (E, r"""(inputs|outputs)\[\s*['"]\w+_(Float|Vector|Color|Rotation|Int)['"]\s*\]""", "node.inputs[...] matches socket NAMES; for identifiers like 'A_Color' use studio_bl5.sock(node, 'A_Color')"),
    (E, r"bmesh\.ops\.\w+\(\s*bm\s*=", "bmesh operators take the BMesh positionally: bmesh.ops.create_cone(bm, ...)"),
    (W, r"blend_method\s*=", "renamed surface_render_method (4.2): 'DITHERED' | 'BLENDED'"),
    (E, r"show_transparent_back|use_screen_refraction", "renamed use_transparency_overlap / use_raytrace_refraction (4.2)"),
    (E, r"ShaderNodeTexPointDensity|\.sun_direction\b|\.turbidity\b|\.ground_albedo\b|\.dust_density\b", "removed in 5.0 (sky: aerosol_density)"),
    # mesh
    (E, r"use_auto_smooth|auto_smooth_angle|calc_normals_split|create_normals_split|free_normals_split", "auto smooth removed (4.1): mesh.set_sharp_from_angle(angle=...) or bpy.ops.object.shade_smooth_by_angle()"),
    (E, r"\.calc_normals\(\)", "Mesh.calc_normals removed (4.0): normals are always up to date"),
    (E, r"\bface_maps\b", "face maps removed (4.0): use a boolean face attribute"),
    (E, r"\bedges\[[^\]]*\]\.(bevel_weight|crease)\b|\.use_edge_sharp\b", "edge bevel_weight/crease are attributes now: 'bevel_weight_edge', 'crease_edge' (4.0)"),
    (E, r"sculpt_vertex_colors|vertex_colors\.new", "use mesh.color_attributes.new(name, 'FLOAT_COLOR'|'BYTE_COLOR', 'POINT'|'CORNER')"),
    (E, r"uv_layers[^\n]*\.data\[[^\]]*\]\.select\b|\.select_edge\b|vertex_selection|edge_selection", "UV selection is shared (5.0): uv_select_vert / uv_select_edge / uv_select_face"),
    (E, r"use_freestyle_mark", "Freestyle marks are attributes (5.0): freestyle_edge / freestyle_face"),
    # animation
    (E, r"action\w*\.fcurves\b", "Action.fcurves removed (5.0): anim_utils.action_ensure_channelbag_for_slot(action, slot).fcurves"),
    (E, r"action\w*\.groups\b|\.id_root\b", "Action.groups / id_root removed (5.0): channelbag.groups, slot.target_id_type"),
    (E, r"action_group\s*=", "fcurves.new(..., group_name=...) (5.0)"),
    (E, r"bone\w*\.select_(head|tail)\b|\bbones\[[^\]]*\]\.select\b", "Bone.select* removed (5.0): PoseBone.select or EditBone.select"),
    # properties / context
    (E, r"bpy\.ops\.\w+\.\w+\(\s*(ctx|context|override|bpy\.context\.copy\(\))", "operator context dicts removed (4.0): with bpy.context.temp_override(...): bpy.ops..."),
    (W, r"""(scene|obj|ob|object|mod)\[['"](cycles|my_\w+)['"]\]""", "bpy.props values are not ID properties (5.0): use attribute access"),
    (E, r"""\bmod\w*\[\s*['"](Input_\d+|Socket_\d+)['"]\s*\]\s*=""", "GN modifier inputs (5.2): getattr(mod.properties.inputs, ident).value = v"),
    (E, r"^\s*\w+\s*=\s*bpy\.props\.\w+Property\(", "class properties use annotations: name: bpy.props.FloatProperty(...)"),
    (E, r"timers\.register\([^,()]+,\s*\d", "second positional arg is not the interval: register(fn, first_interval=1.0)"),
    # sequencer
    (E, r"\.sequences(_all)?\b|active_sequence_strip|selected_sequences", "VSE: .strips / .strips_all / active_strip (5.0)"),
    (E, r"new_effect\([^)]*frame_end\s*=", "new_effect(..., length=N) (5.0)"),
    (E, r"new_effect\([^)]*seq[12]\s*=", "new_effect(input1=, input2=) (4.5)"),
    (W, r"frame_final_(duration|start|end)|frame_offset_(start|end)", "deprecated (5.1): duration / left_handle / right_handle / left_handle_offset / right_handle_offset"),
    # grease pencil
    (E, r"grease_pencils_v3|GreasePencilv3", "renamed bpy.data.grease_pencils / bpy.types.GreasePencil (5.0)"),
    (E, r"bpy\.ops\.gpencil\.|'GPENCIL'|\"GPENCIL\"", "Grease Pencil v3: bpy.ops.grease_pencil.*, object type 'GREASEPENCIL' (4.3)"),
    (E, r"layer\.info\b", "GP layer.info -> layer.name (4.3)"),
    # sculpt / paint
    (E, r"\.sculpt_tool\b|\.image_tool\b|\.vertex_tool\b|\.weight_tool\b", "brush.<mode>_brush_type (5.0), e.g. sculpt_brush_type"),
    (E, r"tool_settings\.unified_paint_settings", "moved: tool_settings.sculpt.unified_paint_settings (or the paint mode) (5.0)"),
    (E, r"\.use_(airbrush|anchor|space|line|curve|restore_mesh)\b", "brush.stroke_method = 'AIRBRUSH'|'ANCHORED'|'SPACE'|'LINE'|'CURVE'|'DOTS'|'DRAG_DOT' (5.1)"),
    (E, r"(sculpt|brush)\w*\.use_automasking_\w+|automasking_cavity_factor", "automasking lives in .mesh_automasking_settings (5.2)"),
    # gpu / io
    (E, r"^\s*import bgl|\bbgl\.", "bgl removed (5.0): gpu / gpu_extras"),
    (E, r"from_builtin\(\s*['\"](2D_|3D_)", "builtin shader prefixes removed (4.0): 'UNIFORM_COLOR', 'SMOOTH_COLOR', ..."),
    (E, r"blf\.size\([^)]*,[^)]*,[^)]*\)", "blf.size(font_id, size) - no dpi argument (4.0)"),
    (E, r"\.bindcode\b", "Image.bindcode removed: gpu.texture.from_image(image)"),
    (E, r"import_scene\.obj|export_scene\.obj|import_mesh\.ply|export_mesh\.ply|import_mesh\.stl|export_mesh\.stl", "use bpy.ops.wm.obj_import / obj_export / ply_* / stl_*"),
    (E, r"collada", "Collada import/export removed (5.0)"),
    (W, r"import_scene\.fbx", "5.0 default FBX importer is bpy.ops.wm.fbx_import (export stays export_scene.fbx)"),
    (E, r"import_subdiv\b|attr_import_mode|export_textures\s*=", "USD 5.0: import_subdivision / property_import_mode / export_textures_mode"),
    (W, r"export_apply\s*=\s*True", "export_apply applies modifiers (not object scale); Array/Mirror can balloon a GLB"),
    (E, r"context\.space_data\.action\b", "context.active_action (5.0)"),
    (E, r"asset_file_handle|selected_asset_files", "context.asset / context.selected_assets (4.0)"),
]


def lint(text, name="<stdin>"):
    hits = 0
    errors = 0
    for n, line in enumerate(text.splitlines(), 1):
        code = line.split("#", 1)[0] if "#" in line and "'" not in line and '"' not in line else line
        for level, pat, msg in RULES:
            if re.search(pat, code):
                print(f"{name}:{n}: {level}: {msg}\n    {line.strip()[:140]}")
                hits += 1
                errors += level == E
    return hits, errors


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    total_e = total = 0
    for p in argv:
        text = sys.stdin.read() if p == "-" else open(p, encoding="utf-8", errors="replace").read()
        h, e = lint(text, p)
        total += h
        total_e += e
    print(f"bl5_lint: {total} finding(s), {total_e} error(s)")
    return 1 if total_e else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
