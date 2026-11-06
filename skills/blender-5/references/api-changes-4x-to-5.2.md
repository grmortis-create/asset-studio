# Blender Python API changes, 4.x to 5.0 / 5.1 / 5.2 LTS, plus AI-agent mistakes, MCP and free assets

I read all the requested pages and checked the key claims on this machine's Blender 5.2.0 LTS (Python 3.13.13). The probes ran headless with `--factory-startup --background --offline-mode`, in memory only. I changed no project files. The scratch probe scripts and fetched page texts are in `C:\Users\Administrator\AppData\Local\Temp\bl\` (`probe1.py` to `probe7.py`).

Notation:
- **[V]** means the one-liner or fact was confirmed on the local 5.2.0 build.
- **[3P]** means third-party source only.
- **[?]** means unverified or uncertain.

Source keys (all under `https://developer.blender.org/docs/release_notes/`):
- **S40, S41, S42, S43, S44, S45** = `4.0/python_api/` through `4.5/python_api/`.
- **S50, S51, S52** = `5.0/python_api/`, `5.1/python_api/`, `5.2/python_api/`.
- **COMP-MIG** = `5.0/migration/compositor_migration/`.
- **GP43** = `4.3/grease_pencil_migration/`.
- **R50, R51, R52** = `5.x/<module>/` (for example `5.0/eevee/`, `5.0/compositor/`).
- **CL50, CL51, CL52** = the API change logs at `https://docs.blender.org/api/5.0/change_log.html` (4.5 to 5.0), `.../5.1/change_log.html` (5.0 to 5.1) and `.../api/current/change_log.html` (5.1 to 5.2).

Caveat on the change logs: their "Removed" lists are reliable. Their "Renamed" lines are auto-generated and often wrong, for example `automasking_cavity_curve -> Brush.mesh_automasking_settings`. I only used the release notes for renames, except where I probed 5.2 directly.

## 0. The 12 breaks that bite agents most (all [V] on 5.2.0)

1. **Render engine id** (S42, S50).
   - Old: `scene.render.engine = 'BLENDER_EEVEE_NEXT'`.
   - New: `'BLENDER_EEVEE'`.
   - 5.2 enum: `('BLENDER_EEVEE','BLENDER_WORKBENCH','CYCLES')`. `'BLENDER_EEVEE_NEXT'` and lower-case `'cycles'` are rejected.
   - Example: `scene.render.engine = 'BLENDER_EEVEE' if bpy.app.version >= (5,0,0) else 'BLENDER_EEVEE_NEXT'`.
2. **Compositor tree** (S50, COMP-MIG).
   - Old: `scene.use_nodes = True; scene.node_tree.nodes[...]`.
   - New: `scene.compositing_node_group`.
   - `scene.node_tree` is gone and `scene.use_nodes` only warns.
   - Example:
     ```python
     tree = bpy.data.node_groups.new("Comp", "CompositorNodeTree"); scene.compositing_node_group = tree
     rl = tree.nodes.new("CompositorNodeRLayers"); out = tree.nodes.new("NodeGroupOutput")
     tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
     tree.links.new(out.inputs["Image"], rl.outputs["Image"])
     ```
3. **Action F-curves** (S44, S50).
   - Old: `action.fcurves.new(...)`, `action.groups`, `action.id_root`.
   - New: go through a slot and its channelbag.
   - Example:
     ```python
     from bpy_extras import anim_utils
     cb = anim_utils.action_ensure_channelbag_for_slot(action, slot)
     fc = cb.fcurves.ensure("location", index=2, group_name="Loc")
     ```
   - `Action.fcurves` raises AttributeError on 5.x.
4. **Principled BSDF sockets** (S40).
   - Old names: `Emission`, `Specular`, `Clearcoat`, `Subsurface`, `Transmission`, `Sheen`.
   - New names: `Emission Color`, `Specular IOR Level`, `Coat Weight`, `Subsurface Weight`, `Transmission Weight`, `Sheen Weight`.
   - `Thin Wall` is new in 5.2. The old `Emission` key raises KeyError.
   - Example: `bsdf.inputs["Emission Color"].default_value = (1,.5,.1,1)`.
5. **Registered `bpy.props` values are no longer ID properties** (S50).
   - Old: `scene["my_prop"]`.
   - New: `scene.my_prop`.
   - Dict access raises KeyError; `keys()` no longer lists them.
   - Example: `scene.property_unset("my_prop")`.
6. **Context override** (S40).
   - Old: `bpy.ops.x.y(ctx_dict, ...)` or `bpy.context.copy()` overrides.
   - New: `with bpy.context.temp_override(window=w, area=a, region=r): bpy.ops...`.
7. **GN modifier inputs** (S52).
   - Old: `mod["Socket_1"] = 2.5` now raises `TypeError: ... id properties not supported`.
   - New: `getattr(mod.properties.inputs, "Socket_1").value = 2.5`.
8. **Auto smooth** (S41).
   - Old: `mesh.use_auto_smooth`, `auto_smooth_angle`, `calc_normals_split()`, `create_normals_split`, `free_normals_split` all raise AttributeError.
   - New: `mesh.set_sharp_from_angle(angle=0.5236)`, `len(mesh.corner_normals)`, `bpy.ops.object.shade_smooth_by_angle(angle=..., keep_sharp_edges=True)`.
9. **Sequencer** (S44, S50).
   - Old: `sed.sequences`, `new_effect(..., frame_end=N)`.
   - New: `sed.strips`, `sed.strips.new_effect(name=..., type='COLOR', channel=1, frame_start=1, length=24)`.
10. **Grease Pencil** (S43, S50).
    - Old: `bpy.data.grease_pencils_v3`, `frame.strokes.new()`.
    - New: `bpy.data.grease_pencils` (the v3 type now has the plain name), and `drawing.add_strokes([n])`.
    - Annotations moved to `bpy.data.annotations`.
11. **`import bgl`** fails (S50).
    - Use `gpu` and `gpu_extras`.
    - Raw GLSL shader construction is removed. Use `gpu.shader.create_from_info(...)`.
12. **Image format** (S50).
    - Set `scene.render.image_settings.media_type` (`'IMAGE'|'MULTI_LAYER_IMAGE'|'VIDEO'`) before `file_format`.
    - Example: `ims.media_type='VIDEO'; ims.file_format='FFMPEG'`.

## 1. Properties, IDProperties, bpy.props

- **5.0, storage split (S50).**
  - bpy.props-defined properties no longer share a container with user Custom Properties.
  - `bpy.context.scene['cycles']` no longer works.
  - Dict-style access, `del obj['x']` and `'x' in obj` no longer see them.
  - Raw access for versioning only: `obj.bl_system_properties_get()`. It exists on ID, Bone, EditBone, PoseBone, ViewLayer and others. [V: `scene.bl_system_properties_get().keys()` gave `['cycles']`.]
  - Copying with `obj['a'] = other['a']` is "highly unsafe", and the page marks the recommended replacement as WIP.
- **5.0, new callbacks.**
  - `get_transform` and `set_transform` edit values while keeping the default storage.
  - Read-only properties need `options={'READ_ONLY'}`.
  - A `get` without a `set` makes the property read-only; a `set` without a `get` is an error.
  - `get`/`set` are for external storage only.
  - Arities on 5.2 [V; the page doesn't state them]:
    ```python
    def gt(self, curr_value, is_set): return curr_value * 2
    def st(self, new_value, curr_value, is_set): return new_value + 1
    bpy.types.Scene.my_f = bpy.props.FloatProperty(get_transform=gt, set_transform=st)
    ```
    A 2-argument `get_transform` raises "expected a function taking 3 arguments".
  - Bypassing getters/setters via dict access is "no longer directly supported".
- **5.0, duplicated IDProperties.** Files saved in 4.5 or earlier get their custom IDProperties duplicated into the system ones. Add-ons can clean up with `del ob['my_addon']`, with care. Doing so breaks forward compatibility.
- **5.0, other changes.**
  - `Property.is_deprecated`, `deprecated_note`, `deprecated_version` and `deprecated_removal_version` were added [CL50].
  - `path_from_module` is available on structs and properties.
  - Bundled modules are now private: `animsys_refactor`, `bl_console_utils`, `bl_i18n_utils`, `bl_previews_utils`, `bl_rna_utils`, `bl_text_utils`, `bl_ui_utils`, `bpy_restrict_state`, `console_python`, `console_shell`, `graphviz_export`, `keyingsets_utils`, `rna_info`, `rna_manual_reference`, `rna_xml`.
- **5.1.** Python-defined RNA structs can override their 'name property' (S51).
- **5.2.** IDProperty nesting limit is 1024 levels (S52).
- **4.2.** bpy.props values and GN modifier settings are statically typed (S42).
- **4.3.** Assigning an embedded ID (for example `scene.collection`) to a PointerProperty raises RuntimeError (S43).
- **4.4.** Subclasses that define `__new__` or `__init__` must call `super().__init__(*args, **kwargs)` (S44).
- **4.5.** A `StringProperty` with `DIR_PATH` or `FILE_PATH` warns about `//` paths unless `options={'PATH_SUPPORTS_BLEND_RELATIVE'}` is set (S45).

## 2. Context, operators, application

- **4.0:** operator override dicts removed in favour of `temp_override` (S40).
- **4.0:** `context.asset_file_handle` is now `context.asset`. `context.selected_asset_files` is now `context.selected_assets`.
- **4.0:** `Operator.bl_property` no longer defaults to `"type"`.
- **5.0:** `context.active_file` is unavailable in the asset shelf; use `context.asset`. `context.space_data.action` is now `context.active_action` (S50).
- **5.0, VSE context.**
  - `context.sequencer_scene` / `workspace.sequencer_scene` is the scene the VSE uses.
  - `context.scene` may be a different scene. [V: both exist.]
  - `bpy.ops.render.render` also has `use_sequencer_scene`, `frame_start` and `frame_end` [V].
- **5.0, debugging overrides.**
  - `with bpy.context.temp_override(scene=sc) as ov: ov.logging_set(True)` logs which context members are accessed [V].
  - CLI: `--log-level trace --log "context"`.
- **5.0, removed operators and properties.**
  - Operators: `brush.curve_preset`, `brush.sculpt_curves_falloff_preset`, `action.layer_prev`, `action.layer_next`.
  - Operator properties: `poselib.create_pose_asset activate_new_action`, and the `INSERTKEY_XYZ_TO_RGB` keyframe option.
- **5.1:**
  - `sculpt.sample_color` is merged into `paint.sample_color`.
  - `sequencer.retiming_segment_speed_set` lost `keep_retiming`.
  - `ANIM_OT_convert_legacy_action` was removed.
  - New: `bpy.app.cachedir`, `bpy.app.handlers.exit_pre`, `window.find_playing_scene()`, `windows.find_playing()`.
  - The Python user-site directory is no longer loaded; use `--python-use-user-env` to restore it (R51 core).
- **5.2:** `wm.save_auto_save`, `screen.animation_pause`, `action.select_by_type`, `Window.screenshot()`, `WindowManager.reports` (a read-only list with unique ids), `bpy.data.all_ids`, `gpu.init()`. `paint.eraser_brush` and `eraser_brush_asset_reference` were removed.
- **4.2:**
  - `view3d.background_image_add` is now `view3d.camera_background_image_add`, and the remove operator was renamed the same way.
  - `object.load_reference_image` and `object.load_background_image` are replaced by `object.empty_image_add`.
  - New: `bpy.app.online_access` and `bpy.utils.register_cli_command`.
  - Extensions use `blender_manifest.toml` (S42).

## 3. Render, EEVEE, Cycles, color

- **Engine id** is covered in §0.
- **5.0 EEVEE** (S50, R50 eevee):
  - `scene.eevee.gtao_distance` moved to `view_layer.eevee.ambient_occlusion_distance` [V].
  - `SceneEEVEE.use_gtao` and `gtao_quality` were removed [V].
  - The curve `resolution` attribute is now honoured, which can cause large render-time increases.
  - Render passes were renamed: `'DiffCol'` is now `'Diffuse Color'`, `'IndexMA'` is now `'Material Index'`, `'Z'` is now `'Depth'`.
- **5.0 bake:**
  - The legacy `RenderSettings.bake_*` and `use_bake_*` properties were removed [CL50].
  - Use `scene.render.bake.type / margin / use_selected_to_active / use_clear / use_multires / use_lores_mesh` [V]. The pages don't state this replacement; I derived it from the change log and the probe.
  - `bpy.ops.object.bake(type='NORMAL')` is the operator form. Its properties are `type`, `margin`, `target` [V].
- **5.0 image formats:** `ImageFormatSettings.media_type` must be set first [V]. `use_exr_interleave` was added; multilayer EXR is multi-part by default.
- **5.0 Cycles** [CL50]:
  - `CyclesRenderSettings.feature_set` was removed. The replacement is [?].
  - Removed: `CyclesMaterialSettings.homogeneous_volume`, `CyclesWorldSettings.homogeneous_volume`, and `CyclesObjectSettings.dicing_rate` / `use_adaptive_subdivision`.
  - Adaptive subdivision moved to `SubsurfModifier.use_adaptive_subdivision`, `adaptive_space`, `adaptive_pixel_size` and `adaptive_object_edge_length`. These were added in 5.0, but the replacement mapping is my inference.
  - Added: `cycles.volume_biased`.
- **5.0 working colour space:** `bpy.data.colorspace.working_space_interop_id` returns `lin_rec709_scene`, `lin_rec2020_scene` or `lin_ap1_scene` [V]. Exporters should convert colours to Linear Rec.709 or read this id.
- **5.0 other:** `ColorManagedViewSettings.use_hdr_view` was replaced by `is_hdr` and `support_emulation` [CL50, weak; the change log pairs both as renames]. Brush and palette colours are now scene-linear.
- **5.1:** `SceneEEVEE.direct_light_intensity` and `indirect_light_intensity`; the Raycast shader node; Normal Map `convention` and `base`.
- **5.2:**
  - EEVEE screen-space ray tracing was overhauled. `SceneEEVEE.fast_gi_thickness_far` was removed.
  - `RaytraceEEVEE.use_backface_hit` and `backface_radiance_scale` were added.
  - `Object.visible_raycast` was added.
  - `RenderSettings.save_output`, `use_texture_cache`, `use_auto_generate_texture_cache`, `anisotropic_filter` were added; Cycles `texture_resolution` too.
  - Principled BSDF gained `Thin Wall` [V].
  - Older files get "Random Walk (Legacy)" subsurface mode.
- **4.2** (all verified on 5.2 except the typo note):
  - Motion blur moved to RenderSettings: `scene.render.motion_blur_position`, `use_motion_blur`, `motion_blur_shutter`. The S42 page misspells the middle one as `user_motion_blur`; 5.2 has `use_motion_blur` [V].
  - `light.cycles.cast_shadow` became `light.use_shadow`.
  - Bloom was deprecated.
  - `Material.blend_method` became `surface_render_method`. The old name still exists as an alias on 5.2 [V: `'HASHED'` vs `'DITHERED'`].
  - `show_transparent_back` became `use_transparency_overlap`; `use_screen_refraction` became `use_raytrace_refraction`.
- **4.3:** many legacy EEVEE properties were removed, including `Light.use_contact_shadow`, `Material.shadow_method` and the `Scene.ssr_*`, `gi_*`, `bloom_*` and `use_soft_shadows` set (S43).
- **4.1:** the `LightProbe.type` items were renamed: `CUBEMAP` to `SPHERE`, `PLANAR` to `PLANE`, `GRID` to `VOLUME`.

## 4. Materials and shader nodes

- **4.0 Principled v2** (S40): the full rename table is in §0 item 4. Also:
  - `Subsurface Color` was removed (use Base Color).
  - `Specular Tint` changed from float to colour.
  - `Transmission Roughness` was removed.
  - `ShaderNodeBsdfGlossy` is an alias that creates `ShaderNodeBsdfAnisotropic`.
- **5.0, use_nodes** (S50, R50 rendering):
  - `material.use_nodes`, `world.use_nodes` and `scene.use_nodes` are deprecated and always True. Setting them has no effect; removal is planned for 6.0.
  - `materials.new()` creates a default tree. [V: `['Principled BSDF','Material Output']`. Worlds and lights also get a `node_tree`, and `Scene.use_nodes` emits a DeprecationWarning.]
  - 5.1 removed the "Use Nodes" toggle for lights in the UI (R51 UI).
- **5.0 removals** (S50):
  - Point Density Texture node.
  - `ShaderNodeTexSky.sun_direction`, `turbidity` and `ground_albedo` inputs; also `dust_density`, replaced by `aerosol_density` [CL50].
  - `ImageTexture` legacy filter properties.
  - "Material output nodes inside a node group no longer have priority".
- **New in 5.0:** `Material/Light/World.inline_shader_nodes` for external renderers (closures, bundles, repeat zones).
- **4.2:** node property renames: Compositor Box/Ellipse Mask `width`/`height` became `mask_width`/`mask_height`; Shader AOV Output `name` became `aov_name`; Geometry Color node `color` became `value`.
- **4.0 and 4.1:**
  - `node.inputs[...]` takes socket identifiers into account.
  - Dynamic-socket nodes need identifiers, not indices.
  - `NodeTree.inputs` / `outputs` were replaced by `NodeTree.interface` (S40).
  - Examples:
    ```python
    tree.interface.new_socket(name="X", in_out='INPUT', socket_type='NodeSocketFloat')
    tree.interface.new_panel(name="P")
    ```
    `socket_type` accepts only base type names, such as `NodeSocketFloat`, not `...Factor`.
- **5.0:** tree interface items can be looked up by identifier. **5.2:** `NodeTreeInterfacePanel.identifier`.

## 5. Compositor (5.0 onward)

- **Tree as data-block** (S50, COMP-MIG, R50 compositor):
  - `scene.compositing_node_group` is its own data-block.
  - The default tree contains more nodes now; don't assume its contents.
  - To turn compositing off: `scene.render.use_compositing = False` [V].
  - `scene.copy()` shares the group. To copy it:
    ```python
    new.compositing_node_group = old.compositing_node_group.copy()
    new.compositing_node_group.nodes['Render Layers'].scene = new
    ```
- **Removed nodes:** Composite (use `NodeGroupOutput`, first input a Color socket), Texture, Map Value, Sun Beams (use Glare type 'Sun Beams'), Normal's Dot output, Displace scale inputs, and the "Use Nodes" toggle. [V: `CompositorNodeComposite` and `CompositorNodeMath` raise "Node type ... undefined".]
- **Unified nodes:**
  - Many compositor nodes are replaced by the Shader node of the same function: `nodes.new("ShaderNodeMath")`, `"ShaderNodeGamma"` [V].
  - `CompositorNodeGamma` is also undefined on 5.2 [V].
  - The page mentions Gamma and Math as examples; I did not check every node.
- **Options became inputs.**
  - Old: `nodes['Kuwahara'].variation = 'CLASSIC'` (AttributeError).
  - New: `nodes['Kuwahara'].inputs['Variation'].default_value = 'CLASSIC'`.
  - Use identifiers, not indices.
- **File Output redesign** [V]:
  - Removed: `file_slots`, `layer_slots`, `base_path`.
  - New: `directory`, `file_name`, `file_output_items`, and `file_output_items.new(socket_type, name)`.
  - Example:
    ```python
    n.directory = "//out/"; n.file_name = "frame_"; n.file_output_items.new('RGBA', "beauty")
    ```
  - Slashes in socket names no longer create folders (restored in 5.1: "allow directories in item names").
  - `use_file_extension` was added in 5.2.
- **Other 5.0 changes:**
  - Alpha Over inputs are now Background/Foreground.
  - Z Combine is now Depth Combine.
  - The Compositing Color node output `"RGBA"` is now `"Color"`.
  - `SpaceNodeEditor.geometry_nodes_type` / `geometry_nodes_tool_tree` are now `node_tree_sub_type` / `selected_node_group`.
- **5.1:** `CompositorNode.update` and `tag_need_exec` were removed [CL51]. Added: Mask To SDF, Sequencer Strip Info and Index Switch.
- **5.2:**
  - `CompositorNodeTree.is_strip_modifier`.
  - `SequencerCompositorModifierData.properties`.
  - New Blank Image node (`CompositorNodeBlankImage`) [V: class exists].
  - Integer Vector, Matrix, Rotation, String, Object and Font sockets.
  - Node panels can be opened or closed from Python; `Node.panel_states` was added.

## 6. Geometry Nodes and modifiers

- **5.2 modifier API** [V]:
  - `mod.properties.inputs.<identifier>` exposes `.value`, `.type` (`'ATTRIBUTE'`), `.attribute_name`.
  - Output attribute names: `mod.properties.outputs.<identifier>.attribute_name`.
  - The old dict form raises TypeError.
  - Added: `NodesModifier.is_input_used`, `is_input_visible`.
  - Cross-version: `getattr(mod.properties.inputs, ident).value = v if bpy.app.version >= (5,2,0) else mod[ident] = v`. Branch with an if/else; the one-liner is shorthand.
  - Find identifiers via `tree.interface.items_tree`; don't guess `Input_2`.
- **5.2:** the Compare and Random Value node socket identifiers changed. GN-created meshes no longer share the original mesh name. Asset files with GN tools must be re-saved. Empty objects can hold GN modifiers. New "Node tool inputs can be assigned in Python" (the how is [?]). Lists, geometry bundles and `WindowManager.register_node_group_operators` are also new.
- **5.1:**
  - `GeometryNodeStringToCurves` lost `align_x`, `align_y`, `font`, `overflow` and `pivot_mode`; they are input sockets now.
  - `GeometryNodeListGetItem.data_type` was replaced by `socket_type` and `structure_type`.
  - Each node tool registers its own operator, with `GeometryNodeTree.node_tool_idname`.
  - A global unique idname is required for node tools (open and re-save in 5.1).
- **5.0 menu options became input sockets** [CL50]. These node properties were removed:
  - `FunctionNodeMatchString.operation`.
  - `GeometryNodeDistributePointsInVolume.mode`, `FillCurve.mode`, `FilletCurve.mode`, `MergeByDistance.mode`, `ResampleCurve.mode`, `SetCurveNormal.mode`, `Transform.mode`.
  - `GeometryNodeMeshToVolume.resolution_mode`, `PointsToVolume.resolution_mode`, `VolumeToMesh.resolution_mode`.
  - `GeometryNodeRaycast.mapping`, `RemoveAttribute.pattern_mode`, `SampleGrid.interpolation_mode`, `ScaleElements.scale_mode`, `SubdivisionSurface.boundary_smooth/uv_smooth`, `Triangulate.ngon_method/quad_method`, `UVUnwrap.method`.
  - `GeometryNodeViewer.data_type`, replaced by `viewer_items`.
- **5.0 new:** bundles, closures, volume grids. The `id` attribute is now generic.
- **Bundle node ids** [V]: `NodeCombineBundle` / `NodeSeparateBundle` exist. The old `GeometryNodeCombineBundle` is undefined on 5.2. Zones need `repeat_input.pair_with_output(repeat_output)` [V].
- **Modifier changes (5.0):** Boolean solver `'FAST'` became `'FLOAT'`. Six GN-based modifiers were added (Array, Scatter on Surface, and others).

## 7. Mesh, attributes, normals, UV, BMesh

- **4.0** (S40):
  - Face maps were removed.
  - Bevel weight and crease became attributes: `bevel_weight_vert`, `bevel_weight_edge`, `crease_vert`, `crease_edge`.
  - `MeshEdge.bevel_weight` and `.crease` were removed.
  - `Mesh.vertex_creases` and `edge_creases` return attributes, with `*_ensure()` and `*_remove()` [V].
  - `sculpt_vertex_colors` was removed in favour of `color_attributes`.
  - `Mesh.calc_normals` and the `vertex_layers_*` / `polygon_layers_*` helpers were removed.
  - `bmesh_from_object` and BVHTree `FromObject` now need an evaluated depsgraph.
- **4.1** (S41):
  - The sculpt mask is the `.sculpt_mask` attribute, via `Mesh.vertex_paint_mask`.
  - The auto smooth removal is in §0 item 8.
  - `MeshLoop.normal` is read-only; use `normals_split_custom_set(...)`.
- **4.3:** `AttributeGroup` was split into `AttributeGroupMesh`, `AttributeGroupPointCloud`, `AttributeGroupCurves` and `AttributeGroupGreasePencil`. `active_color*` exists only on the mesh type (S43).
- **5.0:**
  - `use_freestyle_mark` on `MeshEdge` and `MeshPolygon` was removed. Use the `freestyle_edge` and `freestyle_face` attributes.
  - Attribute references stay valid when others are added or removed (curves, GP, point clouds).
  - UV selection is shared across all UV maps. These were removed: `MeshUVLoopLayer.vertex_selection`, `edge_selection`, `MeshUVLoop.select`, `select_edge`, `BMLoopUV.select`, `select_edge`. These were added: `.uv_select_vert`, `.uv_select_edge`, `.uv_select_face`, `BMLoop.uv_select_vert`, `BMFace.uv_select`, plus `uv_select_*` BMesh methods.
  - The UV pin property no longer creates its attribute on access; call `MeshUVLoopLayer.pin_ensure()`.
  - Radial symmetry moved to `mesh.radial_symmetry` (removed from the Sculpt and VertexPaint tool settings).
  - Added: `Attribute.storage_type`.
- **5.2:** `UVLoopLayers.active_render` and `active_render_index` were added.
- **Verified usage** [V]: `me.set_sharp_from_angle(angle=0.5236); len(me.corner_normals)`.

## 8. Animation and rigging

- **4.4:** slotted actions were introduced.
  - Example: `slot = action.slots.new(id_type='OBJECT', name="Suzanne")`.
  - Example: `anim_data.action_slot = action.slots[0]`.
  - `anim_data.action_suitable_slots` lists compatible slots.
  - Legacy `action.fcurves`, `groups` and `id_root` were deprecated.
- **5.0 removed** the legacy API (S50): `Action.fcurves`, `groups`, `id_root` [V].
  - Replacements: `action.slots[i].target_id_type`; `anim_utils.action_get_channelbag_for_slot`; `anim_utils.action_ensure_channelbag_for_slot`.
  - `channelbag.fcurves.new(data_path, index, group_name)` replaced `action_group=`.
  - `action.fcurve_ensure_for_datablock(datablock, data_path, index, group_name)`.
- **5.0 bones:**
  - `Bone.hide` now affects edit-bone visibility; use `PoseBone.hide`.
  - `PoseBone.select` was added.
  - `Bone.select`, `select_head` and `select_tail` were removed (`EditBone.select` remains) [V].
  - `bpy.types.PoseBone.use_transform_at_custom_shape` was added.
- **5.0:** the BVH importer always names slots "Slot". Pre-2.50 animation support was dropped.
- **5.1:** `ANIM_OT_convert_legacy_action` was removed.
- **5.2:** `Scene.allow_preroll`, `Scene.playback_loop_mode`, `Object.parent_bone_head_tail_factor`.

## 9. Grease Pencil and Annotations

- **4.3 rewrite** (GP43):
  - Object type `'GPENCIL'` became `'GREASEPENCIL'`. Modes became `PAINT_GREASE_PENCIL`, `SCULPT_GREASE_PENCIL` and so on.
  - Modifiers moved to `object.modifiers` with `GREASE_PENCIL_*` types.
  - Operators moved from `bpy.ops.gpencil.*` to `bpy.ops.grease_pencil.*`.
  - `layer.info` became `layer.name`.
  - Strokes and points live in `frame.drawing`, as attributes on the CURVE and POINT domains. Add strokes with `drawing.add_strokes(sizes)`, not `frame.strokes.new()`.
  - A Python helper `drawing.strokes` exists for compatibility.
- **5.0 renames** (S50):
  - `bpy.types.GreasePencilv3` became `bpy.types.GreasePencil`.
  - `bpy.data.grease_pencils_v3` became `bpy.data.grease_pencils`.
  - Annotations now have their own types and data: `bpy.data.annotations`, `Scene.annotation`, `MovieClip.annotation`, `AnnotationLayer`, `AnnotationFrame`, `AnnotationStroke`, `AnnotationStrokePoint`.
  - The S50 page misprints `bpy.data.grease_pencils` as `bpy.types.annotations`.
  - [V] `bpy.data.grease_pencils.new()` returns a `GreasePencil`; `bpy.data.annotations.new()` returns an `Annotation`.
- **5.1** (S51):
  - Fills use the `fill_id` attribute (curve domain; 0 means not filled) plus `hide_stroke`. The Set Material GN node no longer fills strokes.
  - `GreasePencil.root_nodes` and `LayerGroup.children` were added (stack order).
  - `BrushGpencilSettings.stroke_type` was added.
- **5.2** (S52):
  - `layer.layer_masks.add` and `.remove`.
  - `fill_id` and `hide_stroke` are exposed on strokes.
  - Annotation editing: `frame.strokes.new()`, `stroke.points.add(count=, pressure=, strength=)`, `stroke.points.remove(index=)`, `frame.strokes.remove(stroke)`.
  - `GreasePencilLineartModifier.fill_strokes`.
  - Material dots/squares placement properties.

## 10. Sculpt, paint, brushes

- **5.0** (S50):
  - Brush type enums are now `*_brush_type`, for example `brush.sculpt_brush_type`. The old `brush.sculpt_tool` was removed [V].
  - `scene.tool_settings.unified_paint_settings` moved to `scene.tool_settings.sculpt.unified_paint_settings` [V].
  - Brush `curve` and `curve_preset` became `curve_distance_falloff` and `curve_distance_falloff_preset`.
  - `use_custom_icon` and `icon_filepath` were removed.
- **5.1** (S51):
  - The brush stroke flags `use_airbrush`, `use_anchor`, `use_space`, `use_line`, `use_curve`, `use_restore_mesh` became `brush.stroke_method`. Items: `AIRBRUSH`, `ANCHORED`, `SPACE`, `LINE`, `CURVE`, `DRAG_DOT`, `DOTS` [V].
  - The Paint stroke modes `SMOOTH`, `ERASE` and `MASK` moved to a `brush_toggle` property.
- **5.2** (S52): sculpt automasking moved to `MeshAutomaskingSettings`, reachable at `brush.mesh_automasking_settings` and `sculpt.mesh_automasking_settings` [V].
  - `use_automasking_topology` and the other flags are the same names inside the struct.
  - `automasking_cavity_factor` became `cavity_factor`, and so on (the full table is on S52).
  - Also: `Brush.minimum_distance`, `project_ray_direction_type`.
- **4.4:** `paint.brush` is read-only. `brush.clone_image`, `clone_alpha` and `clone_offset` were removed.

## 11. Video Sequencer

- **4.4:** `bpy.types.Sequence` and all related types were renamed to `Strip` types (`MovieStrip`, `ColorStrip` and so on). The text strip `align_x`/`align_y` became `anchor_x`/`anchor_y`.
- **4.4/4.5:** `context.sequences`, `active_sequence_strip` and similar were deprecated in favour of `strips` names. S44 lists the pairs.
- **4.5:** `strips.new_effect(seq1, seq2)` became `input1` and `input2`.
- **5.0:**
  - `SequenceEditor.sequences`, `sequences_all` and `MetaStrip.sequences` were removed. Use `.strips` / `.strips_all` [V].
  - `new_effect(frame_end=...)` became `length=` [V].
  - On new image and effect strips, `end_frame` was replaced by `length`.
  - Strip add operators have a `move_strips` property, which makes them modal by default.
  - `StripModifier.enable` and `is_active` were added.
- **5.1** (S51): strip time properties were renamed. The old names still work but are deprecated until 6.0 [V].

  | Old | New |
  |---|---|
  | `frame_final_duration` | `duration` |
  | `frame_final_start` | `left_handle` |
  | `frame_final_end` | `right_handle` |
  | `frame_offset_start` | `left_handle_offset` |
  | `frame_offset_end` | `right_handle_offset` |
  | `frame_duration` | `content_duration` |
  | `frame_start` | `content_start` |
  | `animation_offset_start` | `content_trim_start` |
  | `animation_offset_end` | `content_trim_end` |

  `content_end` is new and read-only.
- **5.2:** `strips.new_movie(..., stream)` and `new_sound(..., stream)` gained a `stream` argument. `Strip.use_linear_modifiers` was removed. `ColorStrip.width` and `height` were added.
- **Verified** [V]: `se.strips.new_effect(name="c", type='COLOR', channel=1, frame_start=1, length=24)` gave `duration=24`, `left_handle=1`, `right_handle=25`.

## 12. Assets, libraries, data API

- **4.0** (S40): `AssetHandle` items were removed. `FileAssetSelectParams.import_type` became `import_method`. `asset_library_ref` became `asset_library_reference`.
- **5.0:** names can be 255 bytes. Scenes can be assets. These were removed: `bpy.types.AssetHandle` (use `AssetRepresentation`), `AssetCatalogPath`, `UILayout.template_asset_view()`.
- **5.0 additions:**
  - `bpy.data.file_path_foreach(callback)`.
  - `ID.is_linked_packed`, `Library.is_archive`, and `bpy.data.libraries.load(pack=...)`.
  - `AssetRepresentation` gained `full_library_path`, `full_path`.
  - `bpy.data.colorspace`.
- **5.2** (S52, R52 assets):
  - `PreferencesFilePaths.active_asset_library` is no longer an index into `asset_libraries`, because the Preferences list now also holds "All Libraries" and "Essentials".
  - `Preferences.asset_libraries` was added.
  - `UserAssetLibrary.remote_url` and `use_remote_url` were added.
  - `AssetRepresentation.is_online` and `owner_asset_library` were added.
  - `AssetMetaData.preferred_import_method` was added.
  - `FileAssetSelectParams.asset_catalog_visibility` and `asset_access` were added.
  - `bpy.data.all_ids` iterates all data-blocks [V].
  - `bpy.data.libraries.load()` input exposes `.libraries` with `filepath` and `is_archive`.
  - `file_path_foreach` has `EXPAND_TOKENS`, `EXPAND_SEQUENCES` and `EXPAND_CACHES`, and metadata with `is_expanded`, `is_cache`, `is_readonly`.
  - `wm.save_auto_save`.
- **4.3:** `ID.rename()`, and the `blend_import_pre`/`blend_import_post` handlers.

## 13. Import and export operators

- **4.0:** the Python OBJ and PLY operators were removed.
  - Old: `import_scene.obj`, `export_scene.obj`.
  - New: `wm.obj_import`, `wm.obj_export`, `wm.ply_import`, `wm.ply_export`.
  - [V: `import_scene.obj` is absent; `wm.obj_*`, `wm.ply_*`, `wm.stl_*` exist.]
- **5.0 FBX:**
  - The C++ importer is the default. Use `bpy.ops.wm.fbx_import` [V].
  - `import_scene.fbx` is the legacy Python add-on and is still present.
  - FBX export is still `export_scene.fbx` [V: `wm.fbx_export` is absent].
  - New importer option: Material Name Collision.
- **5.0 Collada:** import and export were removed [V: `wm.collada_*` absent].
- **5.0 Alembic:** `Scene.alembic_export` was removed. The `wm.alembic_*` operators are unchanged. The `visible_objects_only` option was removed.
- **5.0 USD** [V]:
  - `import_subdiv` became `import_subdivision`.
  - `attr_import_mode` became `property_import_mode`.
  - `export_textures` was removed in favour of `export_textures_mode`.
  - `allow_unicode` now defaults to True.
  - `visible_objects_only` was removed from `usd_export`.
- **5.0:** `collection.exporters.new('IO_FH_alembic', name="Alembic")`, `.remove()`, `.move(0, 1)`.
- **5.1:** USD hooks got `get_prim_map`. AVIF output was added.
- **5.2:** glTF point clouds and meshopt compression; USD colour-space support.
- **glTF** operators are still `import_scene.gltf` and `export_scene.gltf` [V].

## 14. GPU, UI, themes, runtime

- **GPU 4.0:** the `2D_` and `3D_` built-in shader prefixes were removed. `blf.size()` no longer takes `dpi`.
- **GPU 4.5 and 5.0:**
  - `GPUShader(...)` constructor removed; use `gpu.shader.create_from_info`.
  - `Image.bindcode` removed; use `gpu.texture.from_image(image)`.
  - `bgl` removed [V: `find_spec('bgl')` is None].
  - Wide lines need the `POLYLINE_*` shader variants.
  - Points need the `POINT` variants.
  - `DEPTH24_STENCIL8`, `DEPTH_COMPONENT24` and `UINT_24_8` are deprecated.
  - Textures drawn in a handler need `is_scene_linear_with_rec709_srgb_target=True`.
- **GPU 5.1 and 5.2:** `GPUFrameBuffer.read_color` and `read_depth` raise ValueError out of bounds. `gpu.init()` initialises GPU in `--background` [V: exists].
- **UI 5.0:**
  - `UIList.layout_type` `'GRID'` was removed.
  - `UILayout.emboss` `'RADIAL_MENU'` became `'PIE_MENU'`.
  - `RNA_ADD` icon removed.
  - The Theme API was rewritten (many per-editor properties removed). Custom themes from older versions are not carried over.
  - `UILayout.prop_search` got `item_search_property`.
- **UI 5.1:** `template_list(columns=)` is deprecated and has no effect. `template_ID_session_uid` was added. `popover(direction=)` and `prop_tabs_enum(expand_as=)` were added.
- **UI 5.2:** `UILayout.link()`, `UILayout.textbox()` [V], `Panel.bl_icon`. `template_palette(color=)` was removed. `UILayout.prop(text_align=)` was added.
- **Runtime:**
  - Python is 3.13 on 5.1 [V]; 3.11 on 4.1 to 5.0.
  - Logging output format changed (5.0). `--debug-cycles` is now `--log cycles`, `--verbose` is now `--log-level`.
  - mathutils types expose float32 buffers (5.0). mathutils supports slice step in 5.2 [V].
  - New `imbuf` API (5.2): `imbuf.load`, `load_from_buffer`, `new`, `write`, `file_types` [V].
  - `image.pixels[a:b:step]` works in 5.2.

## 15. Part A: concrete bpy mistakes AI agents make on 5.x

Sources: StraySpark article (vendor marketing for a paid MCP server, so read it as such), the TMHSDigital repo, and my own probes. Wrong code is on the left. Right code was run on 5.2.0 unless marked.

1. **Enum case and engine id.**
   - Wrong: `scene.render.engine='cycles'`.
   - Wrong: `scene.render.engine='BLENDER_EEVEE_NEXT'`.
   - Right: `'CYCLES'`, `'BLENDER_EEVEE'`.
   - Both failures give "enum not found in ('BLENDER_EEVEE','BLENDER_WORKBENCH','CYCLES')" [V].
   - StraySpark says enum case is the most common wasted turn.
2. **Compositor legacy.**
   - Wrong: `scene.use_nodes=True; scene.node_tree.nodes.new('CompositorNodeMath')`.
   - Right: `tree=bpy.data.node_groups.new("C","CompositorNodeTree"); scene.compositing_node_group=tree; tree.nodes.new("ShaderNodeMath")` [V].
   - Also wrong: `nodes.new("CompositorNodeComposite")` [V]. Use `NodeGroupOutput`.
3. **Node options as attributes.**
   - Wrong: `node.variation='CLASSIC'`.
   - Right: `node.inputs['Variation'].default_value='CLASSIC'` (COMP-MIG).
4. **Legacy Action API.**
   - Wrong: `action.fcurves.new("location", index=0)`.
   - Right: `cb=anim_utils.action_ensure_channelbag_for_slot(action, slot); cb.fcurves.new("location", index=0, group_name="G")` [V].
   - TMHS also notes a slot that is created but never assigned leaves the object unanimated.
   - TMHS says to branch on `bpy.app.version >= (5,0,0)`, not on `hasattr(action,"slots")`, because `slots` exists on 4.4 and 4.5.
5. **Principled BSDF 3.x names.**
   - Wrong: `bsdf.inputs["Emission"]`.
   - Right: `bsdf.inputs["Emission Color"]`.
   - `Specular Tint` is a colour now, not a float.
6. **`use_nodes` boilerplate.**
   - Wrong on 5.x: `mat.use_nodes=True` (DeprecationWarning, no effect).
   - Right: `mat=bpy.data.materials.new("m"); bsdf=mat.node_tree.nodes["Principled BSDF"]` [V].
   - Keep `use_nodes=True` only for `< (5,0,0)`.
7. **Auto smooth.**
   - Wrong: `mesh.use_auto_smooth=True`, `mesh.calc_normals_split()`.
   - Right: `mesh.set_sharp_from_angle(angle=0.5236)`, or `bpy.ops.object.shade_smooth_by_angle(angle=0.5236)` [V].
8. **Operator context dict.**
   - Wrong: `bpy.ops.object.delete(bpy.context.copy())` or `ctx = bpy.context.copy(); ...`.
   - Right: `with bpy.context.temp_override(selected_objects=[ob]): bpy.ops.object.delete()`.
   - In headless mode, editor operators such as `view3d.*` need a window/area/region override.
9. **Registered prop via dict.**
   - Wrong: `scene["my_prop"]`, `del scene["my_prop"]`, a driver path of `'["my_prop"]'`.
   - Right: `scene.my_prop`, `scene.property_unset("my_prop")`, path `"my_prop"` [V: KeyError confirmed].
10. **Property definition form.**
    - Wrong: `x = bpy.props.FloatProperty()` inside a class.
    - Right: `x: bpy.props.FloatProperty()`.
    - This was already required in 2.8 and TMHS flags it as a silent failure.
11. **GN modifier inputs.**
    - Wrong on 5.2: `mod["Socket_1"]=2.5`, and `mod["Strength"]=...` on any version.
    - Right: `getattr(mod.properties.inputs, ident).value=2.5` [V].
    - Take `ident` from `tree.interface.items_tree` item `.identifier`.
12. **Grease Pencil v2 habits.**
    - Wrong: `bpy.data.grease_pencils_v3`, `frame.strokes.new()`, `layer.info`, `bpy.ops.gpencil.*`.
    - Right: `bpy.data.grease_pencils.new("gp"); l=gp.layers.new("L"); d=l.frames.new(1).drawing; d.add_strokes([4])` [V].
13. **bgl and old GPU names.**
    - Wrong: `import bgl`, `from_builtin('3D_UNIFORM_COLOR')`, `blf.size(id,size,72)`.
    - Right: `gpu.state.*`, `'UNIFORM_COLOR'`, `blf.size(id,size)`.
14. **VSE.**
    - Wrong: `se.sequences`, `new_effect(frame_end=100)`.
    - Right: `se.strips.new_effect(..., length=24)` [V].
    - TMHS adds two points: set `scene.render.resolution_*` before creating COLOR strips on 5.2 (it bakes `width`/`height`), and `se.strips or se.sequences` falls through when the collection is empty.
15. **Brush and paint API.**
    - Wrong: `brush.sculpt_tool`, `tool_settings.unified_paint_settings`, `sculpt.use_automasking_topology`.
    - Right: `brush.sculpt_brush_type`, `tool_settings.sculpt.unified_paint_settings`, `sculpt.mesh_automasking_settings.use_automasking_topology` [V].
16. **Import/export operator names.**
    - Wrong: `import_scene.obj`, `wm.collada_export`.
    - Right: `wm.obj_import`; no Collada.
    - Prefer `wm.fbx_import` over `import_scene.fbx`.
    - TMHS adds: `export_scene.gltf` takes `export_yup`, not FBX `axis_forward`/`axis_up`; always pass `export_format`; `export_apply` applies modifiers, not object scale.
17. **Image/video output.**
    - Wrong: `image_settings.file_format='FFMPEG'` straight away.
    - Right: `image_settings.media_type='VIDEO'` first [V].
18. **Bake.**
    - Wrong: `bpy.ops.object.bake(bake_type='NORMAL')`, `scene.render.bake_type`.
    - Right: `bpy.ops.object.bake(type='NORMAL')`, `scene.render.bake.type` [V].
    - TMHS adds: bake only on Cycles, select the high-poly and make the low-poly active, and use `Image.save_render()`.
19. **Evaluated data.**
    - Wrong: reading `obj.data.vertices` and calling it what the user sees.
    - Right: `ev=obj.evaluated_get(depsgraph); me=ev.to_mesh(); ...; ev.to_mesh_clear()`.
    - Also: free BMesh in `try/finally`; use `foreach_set` for bulk data; avoid `bpy.ops` in loops (TMHS rules).
20. **Removed 5.0 EEVEE settings.**
    - Wrong: `scene.eevee.use_gtao`, `scene.eevee.gtao_distance`.
    - Right: `scene.view_layers[0].eevee.ambient_occlusion_distance` [V].
21. **Strip time names (deprecated, still work).**
    - Wrong: `strip.frame_final_duration`.
    - Right: `strip.duration` (5.1+).
22. **Threads and timers.**
    - Wrong: calling `bpy` from a worker thread; `bpy.app.timers.register(fn, 1.0)`.
    - Right: compute in the thread and apply in a timer; `register(fn, first_interval=1.0)`; return `None` to stop a timer.
23. **Extensions.**
    - Wrong: `pip install` in `register()`; `preferences.addons["my_addon"]`.
    - Right: `__package__`, relative imports, `bpy.utils.extension_path_user(__package__, create=True)`.
    - Check `bpy.app.online_access` before any network call.
    - Ship wheels per Python version: 5.1 and later use 3.13.
24. **Shortcuts for the agent** (StraySpark and TMHS):
    - Tell the model the Blender version.
    - Introspect the running build: `bl_rna.properties.keys()`, `bpy.ops.x.y.get_rna_type().properties.keys()`, enum items. [V: all worked in my probes. A plain `hasattr(bpy.types.X, 'prop')` gives false negatives for RNA properties, as my first probe showed.]
    - Run with `--python-exit-code 1` and fix one traceback at a time.
    - Use the `bpy.app.version` tuple, never `version_string`.
25. **TMHS licensing for the user's Studio.** Skills, rules, examples and docs are CC-BY-NC-ND-4.0. `snippets/` and `templates/` are MIT. Using the rules to guide your agent is allowed, but bundling modified copies into a product is not. https://github.com/TMHSDigital/Blender-Developer-Tools

## 16. Part B: MCP servers and free assets

### 16.1 Official Blender Lab MCP server

Sources: https://www.blender.org/lab/mcp-server/ and https://projects.blender.org/lab/blender_mcp

- **What it is.**
  - A small, deliberately minimal project from Blender Lab, licensed GPL-3.0-or-later.
  - Two parts: a Blender extension add-on (id `mcp`, name "MCP", `blender_version_min = 5.1.0`, a localhost TCP socket server) and an MCP server (`blender-mcp`, stdio, Python >=3.10).
  - Data flow: MCP client, then stdio, then `blender-mcp`, then TCP, then the add-on.
  - The server ships Blender API and manual excerpts as RST (updated for 5.2 on 2026-09-11).
- **Security.** The page warns that it runs LLM-generated code in Blender "without any guards", and recommends a VM or a machine without sensitive data. The extension manifest declares a network permission for the local socket.
- **Requirements.** blender.org says Blender 5.1 or newer. The Claude Academy tutorial says 4.2 or later, which conflicts. The manifest says 5.1.0, so trust 5.1+.
- **Connecting.**
  - Add-on, per blender.org: drag the install link from the page into Blender twice. The first drag adds the Blender Lab extension repository; the second installs the add-on.
  - Then in Preferences, enable it and start the server, or set auto-start.
  - Claude Desktop: Customize, Connectors, add "Blender". It requires Claude Desktop, not the browser.
  - Claude Code does not import the desktop connector, and the official docs give no Claude Code command. Two [3P]/derived options:
    - Derived from `pyproject.toml` (entry point `blender-mcp`) and the TMHS plugin's `mcp.json`: `claude mcp add blender -- uvx --from "git+https://projects.blender.org/lab/blender_mcp.git#subdirectory=mcp" blender-mcp`. Not run.
    - From the MeltFlex blog [3P]: `git clone https://projects.blender.org/lab/blender_mcp.git`, then `claude mcp add blender -- uv run --directory /path/to/blender_mcp/mcp blender-mcp`, then `/mcp` to check.
  - TMHS's plugin pins a commit and adds `--exclude-newer`. It mentions `BLENDER_PATH` for the `*_for_cli` tools and `BLENDER_MCP_HOST` / `BLENDER_MCP_PORT` for the socket [3P, unverified].
  - Port: TMHS and MeltFlex say 9876, shared with the community server. Run one server at a time.
  - MeltFlex also claims the official add-on won't start its server unless "Allow Online Access" is on [3P, [?]].
- **Official tools** (25, from `readme_tools.rst`, dated 2026-08-06, so it may lag the repo):
  - Code: `execute_blender_code`, `execute_blender_code_for_cli`.
  - Blend-file summaries: `get_blendfile_summary_datablocks`, `..._missing_files`, `..._of_linked_libraries`, `..._path_info`, `..._usage_guess`, each also with a `_for_cli` variant.
  - Scene: `get_objects_summary`, `get_object_detail_summary`.
  - Docs: `get_python_api_docs`, `search_api_docs`, `search_manual_docs`.
  - Screenshots: `get_screenshot_of_area_as_image`, `get_screenshot_of_window_as_image`, `get_screenshot_of_window_as_json`.
  - Navigation: `jump_to_tab_by_name`, `jump_to_tab_by_space_type`, `jump_to_view3d_object_by_name`, `jump_to_view3d_object_data_by_name`.
  - Rendering: `render_thumbnail_to_path`, `render_viewport_to_path`.
  - No asset-download or generation tools.
- **Anthropic link.** Anthropic's "Blender connector" is verified by Anthropic and made by Blender Lab (added April 2026). Anthropic joined the Blender Development Fund as a corporate patron (BlenderNation, 2026-04-29).

### 16.2 Community server (ahujasid)

Source: https://github.com/ahujasid/blender-mcp

- **Identity.** It is now called "MCP for Blender"; the PyPI package is `mcp-for-blender`, formerly `blender-mcp`. It is MIT-licensed and states it is third-party and not made by Blender. It supports Blender 3.0 and newer.
- **Install:**
  - Claude Code: `claude mcp add blender uvx mcp-for-blender`.
  - Add-on: `uvx mcp-for-blender install-addon`, then enable "MCP for Blender" in Preferences. Default port 9876.
  - Safe mode: `BLENDER_MCP_SAFE_MODE=1`.
- **Current tool surface** (README, nine tools): `execute_blender_code`, `look`, `get_scene_info`, `generate_3d`, `search_assets`, `import_asset`, `get_addon_status`, `disable_telemetry`, `record_trajectory_feedback`.
- **Older surface.** The `mcp__blender__*` tools visible in this Claude Code session match an older surface: `get_polyhaven_*`, `generate_hyper3d_*`, `get_sketchfab_*` and so on. They are not the official Lab server's tools.
- **Telemetry.** A minimal anonymous usage record is collected by default (install id, session id, tool name, success, duration, versions, OS). Content collection is opt-in. Disable everything with `DISABLE_TELEMETRY=true`.
- **Sources it can pull from:** Poly Haven, Sketchfab, Poly Pizza, Meshy, Tripo, Hyper3D, Hunyuan3D.
- **Official vs community.**
  - Official: read, analyse, document and debug scenes, with offline API/manual search and screenshots.
  - Community: content creation, assets and AI generation, plus visual views.
  - Both run arbitrary Python in Blender.

### 16.3 Free assets shipped in Blender 5.2

**Verified on the local install.** Path: `C:\Program Files\Blender Foundation\Blender 5.2\5.2\datafiles\assets`, which is `os.path.join(bpy.utils.system_resource('DATAFILES'), 'assets')`. The assets folder has a CC0 1.0 `LICENSE`.

Offline Essentials contains only brushes and node groups. There are no materials, models or HDRIs as assets:

- `brushes/`, 9 files, 133 brushes:
  - curve sculpt: 11.
  - GP draw: 13.
  - GP sculpt: 9.
  - GP vertex: 5.
  - GP weight: 4.
  - mesh sculpt: 64.
  - mesh texture: 15.
  - mesh vertex: 8.
  - mesh weight: 4.
- `nodes/compositing_nodes_essentials.blend`, 17 node groups: Vignette, Unsharp Mask, Tune Image, Sepia, Split Toning, Film Grain, Sensor Noise, Chromatic Aberration, Retime, Separate/Combine Spherical/Cylindrical, 3D to Screen Space, Screen to 3D Space, Transform and Project, Project with Depth.
- `nodes/geometry_nodes_essentials.blend`, 28 node groups, including Array, Scatter on Surface, Instance on Elements, Curve to Tube, Smooth by Angle, Displace Geometry, Random Rotation, Randomize Transforms, Geometry Input, Box/Sphere/Normal Selection, Edge Length, Is Edge Manifold/Loose/Boundary, Is UV Split, Face Corner Angle, Capture Rest Geometry.
- `nodes/geometry_nodes_dynamics_assets.blend`, 6 node groups: Set Effector, Hair Dynamics, Custom Force, Custom Effector, Collider, Cloth Dynamics (Experimental).
- `nodes/procedural_hair_node_assets.blend`, 26 node groups.
- `nodes/principal_components.blend`, 2 node groups.
- `nodes/shading_nodes_essentials.blend`, 4 node groups.

Other bundled free data:
- `datafiles/studiolights/world/*.exr` (city, courtyard, forest, interior, night, studio, sunrise, sunset). These are CC0 1K HDRIs from Poly Haven, with credits in `license.txt`.
- `studiolights/matcap/*.exr` (basic, ceramic, clay, metal and others), plus `studio/*.sl` lighting rigs.

**Online Essentials (new in 5.2, official).**
- Per the 5.2 release page: parametric materials, HDR world backgrounds, compositing effects, Geometry Nodes setups and 19 Grease Pencil brushes.
- It needs Allow Internet Access; assets are downloaded on demand into the cache and cannot be linked, only appended or packed.
- Python hooks on 5.2 [V]:
  - `bpy.context.preferences.system.use_online_access`.
  - `FileAssetSelectParams.asset_library_reference` includes `'ESSENTIALS'` and `'ONLINE_ESSENTIALS'`.
  - `bpy.ops.asset.asset_download` and `assets_download` exist; their signatures weren't probed [?].
  - `AssetRepresentation.is_online`.
- `bpy.app.online_access` was False in my run because of `--offline-mode`.
- The cache directory here is `bpy.app.cachedir` = `C:\Users\Administrator\AppData\Local\Blender Foundation\Blender\Cache\`.

**Appending from Essentials with bpy.** Both forms below ran successfully:

```python
import bpy, os
p = os.path.join(bpy.utils.system_resource('DATAFILES'), 'assets', 'nodes', 'geometry_nodes_essentials.blend')
with bpy.data.libraries.load(p, link=False, assets_only=True) as (src, dst):
    dst.node_groups = [n for n in src.node_groups if n in ("Smooth by Angle", "Array")]
# alternative:
bpy.ops.wm.append(filepath=os.path.join(p, "NodeTree", "Array"),
                  directory=os.path.join(p, "NodeTree") + os.sep, filename="Array")
```

- `libraries.load(link=False, pack=False, assets_only=False, clear_asset_data=False, ...)` takes more options. Appended groups keep their asset flag unless `clear_asset_data=True`.
- Brush assets are activated rather than appended (4.5 note: `brush.asset_activate` loads synchronously in background mode).

### 16.4 Free online sources an agent can fetch

**Poly Haven** (https://polyhaven.com/our-api, ToS at https://github.com/Poly-Haven/Public-API/blob/master/ToS.md):
- API base: `https://api.polyhaven.com`.
- Endpoints verified from their docs and a live call:
  - `GET /assets` (filter with `?t=hdris|textures|models`, per the docs).
  - `GET /files/{id}`.
- `/files/{id}` returns per-resolution download URLs with `size` and `md5`. For a texture like `rock_boulder_cracked`, keys include `Diffuse`, `Rough`, `nor_gl`, `nor_dx`, `Displacement`, `AO`, `arm`, `blend`, `gltf`, `mtlx`.
- The `blend` entry has a `url` plus an `include` map of relative texture paths that must be downloaded alongside it.
- Assets are CC0: no credit needed, commercial use allowed, redistribution allowed (https://polyhaven.com/license).
- The API is free for commercial use. The ToS requires:
  - A unique `User-Agent` or `Referer` per app (2.4).
  - Clear credit where the live API surfaces content, such as a "Powered by Poly Haven" label (2.5). That credit must not imply endorsement.
- The website ToS forbids scraping the website without permission. Use the API.

**ambientCG** (https://docs.ambientcg.com/api/ and https://docs.ambientcg.com/license/):
- All assets are CC0 1.0. Credit is optional, with suggested text: "Created using <asset name> from ambientCG.com, licensed under the Creative Commons CC0 1.0 Universal License."
- v3: `GET https://ambientcg.com/api/v3/assets?type=material&q=rock&limit=1&include=downloads,title`. [V live.] Behaviour:
  - It returns `downloads[]` with `attributes` ("1K-JPG"), `extension`, `url`, `size`.
  - Download URLs look like `https://ambientcg.com/get?file=Ground111_1K-PNG.zip`.
  - `limit` is 1 to 500, default 100.
  - `type` values include `material`, `hdri`, `3d-model`, `decal`, `atlas`, `substance`, `terrain`, `brush`.
- v2 `full_json` still works [V live] with `limit` of 1 to 250 and `include=downloadData`.
- The docs warn the API is run by one person and may be less reliable than enterprise APIs.

## 17. Open items and discrepancies

- **Page typos:** the S42 page writes `scene.render.user_motion_blur` (real name is `use_motion_blur` [V]). The S50 page writes `bpy.types.annotations` where `bpy.data.annotations` is meant. The page's before/after snippets for `material.use_nodes` and `world.use_nodes` are garbled; the behaviour above was probed.
- **Change-log "Renamed" lines** are unreliable, as noted in the header.
- **Blender version for the Lab MCP:** 5.1+ (blender.org, manifest) vs 4.2+ (Claude Academy). Use 5.1+.
- **Lab MCP tool listing** is dated 2026-08-06. The repo has later commits, so it may be out of date. StraySpark says the server was at v1.0.3 in September; the repo's `pyproject.toml` says 1.0.2 [3P vs official].
- **Not verified:** the Poly Haven endpoints other than `/assets` and `/files/{id}`; the `asset_download` operator signature; how node-tool inputs are assigned in Python (5.2); the 5.0 Cycles `feature_set` replacement; StraySpark's "4,012 RNA types / 2,499 operators" figures; MeltFlex's claim that the official server needs online access on.
- **Third-party text:** TMHS and StraySpark facts that I re-checked on 5.2 are marked [V]. The rest rely on those authors' own CI.