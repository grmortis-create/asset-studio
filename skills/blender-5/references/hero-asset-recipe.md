# Hero asset recipe (Blender 5.2 + MCP) - what produced the treasure chest

Proof asset: `C:\Users\Administrator\Documents\Blender\StudioAssets\treasure_chest\`
(`build_chest.py` staged build, `treasure_chest.blend`, `render_shot.py`, `treasure_chest_hero.png`,
`treasure_chest_detail.png`). 68 objects, 4,100 GN-instanced coins, all CC0 sources. Six render rounds.

## Method

1. **One build script in stages, exec'd through MCP** (`exec(compile(open(P).read(), P, "exec"))`, then
   `stage_geometry()`, `stage_materials()`, ...). Lint it first (`bl5_lint.py`). Every stage is safe to
   run again: the geometry stage deletes objects and calls `bpy.data.orphans_purge(...)`; material stages
   remap slots by name prefix. A failed half-run otherwise leaves orphan meshes that keep old materials alive.
2. **Real scale, real construction.** Separate planks with 2.5 mm gaps and +-0.2 deg jitter, curved lid
   staves (4 segments each, so a strap at R+IT sits on them), layered iron (straps at 1 x IT, rim bands
   at 2 x IT on top - never coplanar), corner brackets, rivets as half-sunk squashed domes in one mesh.
3. **Bevel modifier on everything hard**: width 1.2-3 mm, 3 segments, limit ANGLE 35 deg,
   `harden_normals=True`, `miter_outer='MITER_ARC'`, faces shaded smooth. This is what makes it read as real.
4. **UVs without edit mode**: `b5.box_uv(obj)` - metre-scaled box projection, grain along the long side.
   `b5.polyhaven_material(..., uv_scale=None)` reads Poly Haven's real texture size, so scale is right.
   `vary=True` gives each plank its own texture offset and tint (Object Info > Random).
5. **Pick textures by looking**: download thumbnails
   (`https://cdn.polyhaven.com/asset_img/thumbs/<id>.png?width=256&height=256`) into a contact sheet and
   read it. Names lie: `rough_wood` is grey driftwood; `wood_cabinet_worn_long` already contains planks.
6. **Render outside the UI**: save the .blend, render in `blender -b --factory-startup file.blend -P render_shot.py`
   (OPTIX: 960x720x96 spp in ~9 s, 1600x1200x256 in ~27 s on the RTX 2070 SUPER). Judge at full size AND a
   border crop (`render.use_border` + `use_crop_to_border`) of the hero detail - the coin pile looked fine
   small and was "crumpled foil" at 100 %.
7. Lighting: dark backdrop (cyclorama, albedo ~0.01), Poly Haven HDRI at low strength (0.2), warm key area
   light 420 W, cool rim 260 W, soft fill, small warm point light for the treasure glow, AgX Medium High
   Contrast, DOF f/5.6 on the lock, Essentials Vignette group in the compositor.

## Faults met on the way (and the fix)

| Fault | Cause | Fix |
|---|---|---|
| Coins invisible | Scatter on Surface `Density Method` defaults to `Density` (1 per m2) | set `"Density Method"="Amount"` |
| `Randomize Scale` set the wrong socket | the group has a vector AND a float input with that name | `b5.set_gn_input` picks by value type |
| Pile looked like foil | flat discs, same tilt | coin rim via two `inset_individual` (sunk field, raised centre), 2 layers, layer 2 tilt 0.7 rad |
| `KeyError 'Factor_Float'` | `node.inputs[...]` matches the NAME only | `b5.sock(node, "Factor_Float")` |
| `bmesh operators expect a single BMesh positional argument` | `create_cone(bm=x)` | `create_cone(x, ...)` |
| Iron flat orange | OE "Metal - Rusted" rust mask is driven by geometry (pointiness) - uniform on flat plates | image iron (`rusty_metal_04`) multiplied towards black |
| `Metal - Gold.001` copies, materials that never die | re-append; appended assets keep a fake user | `online_essential` reuses, loads with `clear_asset_data=True` |
| `ModuleNotFoundError: studio_bl5` | `--factory-startup` skips user script folders | `sys.path.insert(0, <skill>/scripts)` |
| Viewport showed a bare pile, render had coins | template coin had `hide_viewport=True`: the viewport drops its instances | `hide_render` only, park it at z=-2 |
| Base band end stuck out at a corner | front/back bands longer than the box, no side bands | add side bands (close every loop) |

## Export note

Image-textured parts (wood, iron) export to glTF as they are. Procedural or node-group materials
(Online Essentials gold) need a bake first. Realizing the coin instances gives ~800k faces; for a game,
export the chest and use a baked heap mesh instead.
