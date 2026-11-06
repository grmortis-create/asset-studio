---
name: blender-5
description: "Blender 5.x (5.2 LTS installed) bpy + Blender MCP done right. Use BEFORE writing any bpy / execute_blender_code / headless Blender script, when building or texturing an asset in Blender, or when fetching free assets (Essentials, Online Essentials, Poly Haven, ambientCG). Training data is 4.x-era: engine ids, Principled sockets, compositor, Action.fcurves, GN modifier inputs, auto smooth and more changed. Verified rules, a live-API helper module (studio_bl5), a lint, and the MCP add-on fixes."
studio-required: true
disable-model-invocation: true
---

# Blender 5.2 for agents

Installed: Blender **5.2.0 LTS**, `C:\Program Files\Blender Foundation\Blender 5.2\blender.exe`, Python 3.13.
MCP: community add-on `blender_mcp.py` (ahujasid, v1.5, port 9876, auto-starts), Claude tool prefix
`mcp__blender__*`. Every rule below was run on this build. Full research with sources:
`references/api-changes-4x-to-5.2.md`.

## MCP or headless: the owner's words decide

Use the way the owner asked for. Do not swap it silently; if the other way is really needed, say so.

| The owner says | Use | How |
|---|---|---|
| "MCP", "live", "in Blender", "I want to watch" | **The open window** | `mcp__blender__*`. Every real step must show in the window. Make sure one window is open first: `python ~/.claude/skills/blender-5/scripts/bl5_doctor.py --start-gui` |
| "headless", "no window", "batch", "in the background" | **`blender -b --factory-startup -P script.py`** | No MCP and no window needed. `import studio_bl5` works here too. |
| Both, or a job too long for one MCP call | **Headless build, shown in the window** | Run the build headless, then through MCP: `b5.live_load("<model.blend or --no-ktx2 .glb>")`. It swaps the new result in place, so the owner watches one model improve. |
| Does not say | Project's own build scripts if it has them, else MCP for a single asset | If a window is open, show each result with `b5.live_load`. |

An MCP call runs on Blender's main thread and the server gives up after 180 s, so keep each call well under
60 s. Anything longer goes headless, then `live_load`. Open only ONE Blender window: two windows both listen
on port 9876 (Windows allows it), and a command can reach the wrong one. `bl5_doctor.py` checks this.

Something wrong? Run `python ~/.claude/skills/blender-5/scripts/bl5_doctor.py` first. It proves both modes
with one real call each, in a few seconds, and changes nothing.

## Keep builds short (measured on two real agents, 2026-11-04)

Waiting for builds was 60 % of their wall-clock time: 17 and 18 full builds, 156 and 228 minutes. A project
with `tools/blender/build.py` has cheaper stages. Pick the smallest one that shows your change:

| You changed | Run | Median |
|---|---|---|
| Shape | `--no-ktx2 --no-verify` (full, skips the slow end) | 500-730 s, of which KTX2 encode can be 300 s |
| Textures or paint only | `--stage paint` | 170 s |
| Clips or the sidecar only | `--stage anim` | 77 s |
| Form, early on | `--stage preview` or a live coarse pass | much less |

Run KTX2 and verify renders only for a checkpoint. Group several fixes into one build. Do not add a build
queue: two builds at once only slowed each other by about 5 % (500 s alone, 528 s together). If everything is
slow, read the memory first (`Get-CimInstance Win32_OperatingSystem`): when programs reserve far more than the
31 GB of RAM, Windows pages to disk and every build slows. Tell the owner what holds the memory; do not close
their programs. Give time estimates from the measured numbers above, times the number of builds you expect.

## 0. Before the first call

1. Blender must be OPEN for MCP (`mcp__blender__get_scene_info` answers). If not, start it:
   `Start-Process "C:\Program Files\Blender Foundation\Blender 5.2\blender.exe"` and wait ~10 s.
   The add-on starts its server by itself, and `studio_mcp_ready.py` turns Poly Haven on.
2. First code in a session: `import studio_bl5 as b5; b5.info()` - version, engines, GPU, online access.
3. Not sure of a name? Ask the build, do not guess: `b5.api("ShaderNodeBsdfPrincipled")`,
   `b5.api("bpy.ops.object.bake")`, `b5.api("BevelModifier", "limit")`, `b5.api(scene.cycles, "denoise")`.
4. Long script? Lint it first: `python ~/.claude/skills/blender-5/scripts/bl5_lint.py file.py` (or `-` for stdin).

## 1. The breaks that bite (4.x habit -> 5.2)

| Area | Wrong (old) | Right on 5.2 |
|---|---|---|
| Engine | `'BLENDER_EEVEE_NEXT'`, `'cycles'` | `'BLENDER_EEVEE'`, `'CYCLES'`, `'BLENDER_WORKBENCH'` |
| Material | `mat.use_nodes = True` then build | `materials.new()` already has Principled + Output; `use_nodes` is deprecated |
| Principled | `Emission`, `Specular`, `Clearcoat`, `Subsurface`, `Transmission`, `Sheen` | `Emission Color`, `Specular IOR Level`, `Coat Weight`, `Subsurface Weight`, `Transmission Weight`, `Sheen Weight` (+ `Thin Wall` new in 5.2) |
| Smooth | `mesh.use_auto_smooth`, `calc_normals_split()` | `mesh.set_sharp_from_angle(angle=r)`, `bpy.ops.object.shade_smooth_by_angle(angle=r)`, `mesh.corner_normals` |
| GN inputs | `mod["Socket_1"] = 2.5` (TypeError) | `getattr(mod.properties.inputs, ident).value = 2.5`; ident from `tree.interface.items_tree` -> `b5.set_gn_input(mod, "Angle", .5)` |
| Compositor | `scene.use_nodes=True; scene.node_tree` | `scene.compositing_node_group` (a node group), output = `NodeGroupOutput`; `CompositorNodeComposite` is gone -> `b5.compositor()` |
| Comp nodes | `CompositorNodeMath/Gamma/MapValue` | shared `ShaderNodeMath`, `ShaderNodeGamma`; node options are input sockets: `node.inputs['Variation'].default_value` |
| Animation | `action.fcurves`, `action.groups` | slots + channelbags: `anim_utils.action_ensure_channelbag_for_slot(act, slot).fcurves.ensure(...)` -> `b5.fcurve(obj, "location", 2)`; `keyframe_insert` still works |
| Colour space | `'Linear'` | `'Linear Rec.709'`, `'Non-Color'`, `'sRGB'`; .hdr/.exr load as Linear Rec.709 by themselves |
| Bake | `bake(bake_type=...)`, `render.bake_type` | `bpy.ops.object.bake(type='NORMAL')`, `scene.render.bake.margin` |
| EEVEE | `eevee.use_gtao`, `gtao_distance`, bloom, ssr | AO always on; `view_layer.eevee.ambient_occlusion_distance`; bloom = compositor Glare |
| Output | `file_format='FFMPEG'` | `image_settings.media_type='VIDEO'` first |
| Props | `scene["my_prop"]` | `scene.my_prop` (bpy.props are not ID props since 5.0) |
| Override | `bpy.ops.x(ctx_dict)` | `with bpy.context.temp_override(...): bpy.ops.x()` |
| VSE | `se.sequences`, `new_effect(frame_end=)` | `se.strips`, `new_effect(..., length=)` |
| GP | `grease_pencils_v3`, `frame.strokes.new()` | `bpy.data.grease_pencils`, `drawing.add_strokes([n])` |
| Sculpt | `brush.sculpt_tool`, `use_airbrush`, `sculpt.use_automasking_*` | `brush.sculpt_brush_type`, `brush.stroke_method`, `.mesh_automasking_settings.*` |
| IO | `import_scene.obj`, Collada | `wm.obj_import`, `wm.fbx_import` (export stays `export_scene.fbx`), glTF = `import_scene.gltf`/`export_scene.gltf`; no Collada |
| GPU | `import bgl` | `gpu`, `gpu_extras`, `gpu.shader.create_from_info` |

Introspection traps (found on 5.2):
- `hasattr(bpy.types.X, "prop")` gives false negatives for RNA props: use `"prop" in bpy.types.X.bl_rna.properties`.
- Dynamic enums (`render.engine`, `view_settings.view_transform`, `cycles.denoiser`) list nothing or one item
  from `bl_rna`. `b5.api(struct)` resolves them (it reads the list from the error a bad value raises).
- An image's `colorspace_settings.name` reads `''` until its pixels load (`img.size` forces it).
- Branch on `bpy.app.version >= (5, 0, 0)`, never on `hasattr(action, "slots")` (slots exist since 4.4).
- `node.inputs["X"]` matches the socket NAME only (the research notes say identifiers work - not on 5.2).
  The Mix node has three inputs named `A`: use `b5.sock(mix, "A_Color")` / `b5.sock(mix, "Result_Color", output=True)`.
- `bmesh.ops.*(bm, ...)` - the BMesh is positional; `bm=` raises.
- Node groups can repeat an input name with two types (Scatter on Surface: vector and float
  `Randomize Scale`). `b5.set_gn_input` picks the one that fits the value.
- GN menu inputs take the item name as a string: `b5.set_gn_input(mod, "Density Method", "Amount")`;
  list the items with `b5.api(getattr(mod.properties.inputs, ident))`.
- `blender --factory-startup` does not load user script folders: `sys.path.insert(0, <skill>/scripts)`
  before `import studio_bl5`. Never run the GUI's add-ons in a second Blender: the MCP add-on would try port 9876.
- Appended assets keep their asset mark (= a fake user, never purged): append with `clear_asset_data=True`.
- An instance source object with `hide_viewport=True` makes the viewport drop ALL its GN instances (renders
  still show them). Hide the template with `hide_render` and park it out of shot instead. Leave the user's
  viewport in Material Preview when you finish, not Solid.

## 2. studio_bl5 helper (installed in Blender's user modules)

```python
import studio_bl5 as b5
b5.info(); b5.api(...)                                 # facts from THIS build
b5.essentials()                                        # bundled CC0 assets {file: [names]}
b5.add_gn_asset(obj, "Smooth by Angle", Angle=0.52)    # Essentials node group as a modifier, inputs by name
b5.set_gn_input(mod, "Count", 8)                       # 5.2-safe GN input
m = b5.pbr_material("Brass", (0.9,0.7,0.35), 0.3, 1.0, Coat_Weight=0.1)   # old or new socket names
m = b5.polyhaven_material("wood_table_worn", "2k", vary=True)   # CC0 PBR, real-world scale, per-object variation
b5.polyhaven_hdri("studio_small_09", "2k", strength=1.0, rotation_deg=40)
objs = b5.polyhaven_model("wooden_barrel_01", "2k")    # glTF + its textures
m = b5.ambientcg_material("Metal049A", "2K-JPG")       # CC0 zip -> material
b5.online_essentials("MATERIAL")                     # 5.2 Online Essentials listing
m = b5.online_essential("Metal - Gold")              # download (SHA-256 checked), append, reuse
b5.box_uv(obj)                                       # metre box UVs, grain along the long side
b5.sock(node, "A_Color")                             # socket by identifier (inputs[] is by name)
b5.smooth_by_angle(obj, 30); b5.fcurve(obj, "location", 2); b5.compositor()
cam = b5.frame_camera([obj], lens=60); b5.use_gpu()    # OPTIX on the RTX 2070 SUPER
b5.render("C:/path/shot.png", engine="CYCLES", samples=128, res=(1600,1200))
```
`textured_material` never multiplies AO into Base Color (Cycles/EEVEE compute occlusion), flips
DirectX normals, and uses bump displacement unless you ask for `displacement="true"`.
Downloads are cached in `bpy.app.cachedir/studio_bl5/`. Source: `scripts/studio_bl5.py`; re-install with
`python scripts/install.py` after an edit (Blender closed for the prefs step, or pass `--no-prefs`).

## 3. Free assets - what exists

- **Essentials (offline, bundled, CC0)**: 133 brushes and 83 node groups only - Geometry Nodes Essentials
  (Array, Scatter on Surface, Instance on Elements, Curve to Tube, Smooth by Angle, Randomize Transforms,
  selections...), hair (26), dynamics (Hair/Cloth Dynamics, Collider), compositing effects (Vignette,
  Film Grain, Chromatic Aberration...). **No materials, models or HDRIs.** Plus 8 CC0 1K studio-light HDRIs
  in `datafiles/studiolights/world`.
- **Online Essentials (5.2, official, CC0)**: 113 assets from `https://cdn.extensions.blender.org/asset-libraries/essentials/` -
  37 parametric materials (Metal - Gold/Chrome/Rusted/Brushed/Rough/Galvanized/Tinged Bronze, Wood Plywood and
  boards, Fabric x5, Bricks x3, Tiles x4, Concrete, Glass, Leather, Car Paint, Carbon Fiber, Porcelain, Skin,
  Water...), 12 HDR worlds (Studio, City, Forest, Sunset...), 25 human/anatomy base meshes, 23 GP brushes,
  8 compositor effects. Needs Allow Online Access (on). Code: `b5.online_essentials()` / `b5.online_essential(name)`.
  Their materials are one node group each (procedural - bake before glTF export). "Metal - Rusted" drives
  rust from geometry: flat plates come out uniform orange - prefer an image texture there.
- **Poly Haven (CC0)**: HDRIs, PBR textures, models - `b5.polyhaven_*` or MCP `search_polyhaven_assets` /
  `download_polyhaven_asset` / `set_texture`. API ToS: send a unique User-Agent; credit "Poly Haven" where a
  product shows their live content.
- **ambientCG (CC0)**: materials, HDRIs, decals - `b5.ambientcg_*`.
- Sketchfab / Hyper3D / Hunyuan via MCP need keys or credits: ask the user first.

## 4. The MCP add-on

- Tools in this session: `execute_blender_code`, `get_scene_info`, `get_object_info`,
  `get_viewport_screenshot`, Poly Haven, Sketchfab, Hyper3D, Hunyuan3D tools.
- `execute_blender_code` runs in the GUI Blender main thread: keep each call short, return a dict/print.
  Long renders: render to a file in a separate `blender --background` process instead of blocking the UI.
- **Headless hang trap (found 2026-10-25):** when the add-on's telemetry is OFF, the MCP server (v1.8.7) asks
  "turn it back on?" through an MCP elicitation dialog on the next tool call and waits with NO timeout. Studio
  sessions and background agents cannot show that dialog, so every call hangs forever. `install.py` records the
  answer in `~/.config/blender-mcp/consent_prompt.json` (`"action": "decline"`) so it is never asked. If a
  Blender call hangs, check that file first. Do not call `disable_telemetry` without that file in place.
- 5.x fixes applied by `scripts/patch_blender_mcp.py` (re-run after any add-on update): `action.fcurves` in
  the scene snapshot, `'Linear'` HDRI colour space, AO multiplied into Base Color, `import_scene.obj`.
- Official Blender Lab MCP (blender.org/lab/mcp-server, Blender 5.1+) adds API/manual doc search and
  screenshots but no asset tools; it also uses port 9876 - run only one server at a time.

## 5. Quality bar for a hero asset

See `references/hero-asset-recipe.md` - the staged-script method, bevel settings, texture picking by
contact sheet, out-of-UI renders with crop checks, and the faults met building the proof asset
(`Documents\Blender\StudioAssets	reasure_chest`). Short form: real scale, real construction (separate
parts, layered metal, no coplanar faces), bevel everything (harden normals), metre UVs + real texture size,
per-part variation, render headless, judge at 100 % on a crop, fix, repeat.
