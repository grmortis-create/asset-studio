# forge-ops — the modelling toolbox, and which tool to use when

One import, both engines, no build step:

```js
const m = await import('http://127.0.0.1:8777/forge-ops.js');
const ops = m.makeOps(THREE);            // three.js: every op takes and returns a BufferGeometry
const ops = m.makeOpsPc(pc, app.graphicsDevice);   // PlayCanvas: takes and returns a pc.Mesh
```

Every op takes a geometry (or, where it says *object*, a whole Object3D / Entity tree, which it merges
first) and returns a new geometry. Nothing is mutated. `check(object)` returns the defects as
numbers — read it after every step; a render shows none of them.

## The recipe

Most game assets go through the same six steps. Do them in this order.

| step | call | what it gives you |
| --- | --- | --- |
| 1 build | your code: primitives, lofts, `blobs([...])`, `hull(points)`, `boolean(a, b, 'subtract')` | the rough form, usually a pile of pieces |
| 2 one surface | `skin(object, { tol, angle })` | merge + weld + smooth by angle. A pile becomes ONE surface. `check` should now say `holes: 0` |
| 3 smooth it | `subsurf(geo, levels, { creaseAngle })` | Catmull-Clark. Set `creaseAngle` (e.g. 40) to keep hard edges hard; leave it 0 for an organic body |
| 4 round the edges | `bevel(geo, { width, segments, angle })` | rounded edges catch light; `angle` picks which edges (default sharper than 30°) |
| 5 unwrap | `unwrap(geo, { angle, margin })` | UVs: islands by facing, packed with a margin, uniform texel density. Sets `uv` and `uv1` |
| 6 bake | `bakeAO(geo, 256)`, `bakeCurvature(geo, 256)`, `bakeNormalMap(low, high, 512)` | maps in those UVs; `texture(baked)` makes an engine texture to put on the material |

Skip steps that do not apply: a stylized low-poly prop wants 1, 2, 5 and maybe 6; a smooth creature wants
1, 2, 3 (no crease), 5, 6; a hard-surface machine wants 1, 2, 3 (creased), 4, 5, 6.

## Which tool, for what

**Making form**
- `blobs([{p:[x,y,z], r}], { res })` — spheres blended into one organic body (metaballs skinned by
  surface nets, the table-free marching cubes). The fastest way to a creature's mass.
- `hull(points | object)` — the convex wrapping. Collision shapes, crystals, low-poly rocks.
- `boolean(a, b, 'union' | 'subtract' | 'intersect')` — cut a window, join a handle. Both closed.
- `isosurface(field, min, max, res)` — any scalar field (< 0 inside) as a skin.
- `mirror(geo, axis)`, `array(geo, count, offset)`, `deform(geo, 'twist' | 'bend' | 'taper' | 'bulge', amount)`,
  `displace(geo, amp, freq)`, `solidify(geo, thickness)` — the usual modifiers.

**Making it clean**
- `weld(geo, tol)` — vertices on top of each other become one. Needed before anything that walks the surface.
- `skin(object)` — weld + merge + smooth, in one call.
- `remesh(geo, { res })` — one even closed surface from the shape alone; every seam gone. The sculptor's reset after booleans or blobs.
- `relax(geo, { iterations })` — jaggedness out, volume kept, boundary fixed.
- `simplify(geo, cell)` — fewer triangles.
- `flip(geo)` — when `check` says `inverted: true`.
- `smooth(geo, angle)` — shading only: soft below the angle, hard above.

**Making it smooth or sharp**
- `subsurf(geo, levels, { creaseAngle, sharpness })` — Catmull-Clark on recovered quads. Boundaries keep
  their outline. `sharpness` is how many levels a crease holds (default: always).
- `subdivide(geo, levels)` — Loop, on triangles. Rounder; use `subsurf` for quads and creases.
- `bevel(geo, { width, segments, angle })` — closed meshes; width is clamped so no face turns inside out.

**Textures**
- `unwrap(geo, { angle: 66, seamAngle: 66, margin: 0.02 })` — Smart projection. Splits vertices at island borders.
- `bakeAO(geo, size, { rays, distance })` — sky visibility. Onto `material.aoMap` (uses `uv1`).
- `bakeCurvature(geo, size)` — convex bright, concave dark. The mask for edge wear and dirt in your shader.
- `bakeNormalMap(low, high, size, { distance })` — `high` may be `subsurf(low, 2)`: the smooth look at the low-poly price. Onto `material.normalMap`.
- `texture(baked, { srgb })` — a DataTexture (three) or pc.Texture from a bake. `uv(geo, 'box' | 'planar' | 'cylinder', scale)` is the quick projection when no unwrap is needed.

**Rigging**
- `heatWeights(geo, bones, { maxBones: 4 })` — bone-heat skin weights (Blender's automatic weights):
  smooth over the surface, and a limb's skin stays off the other limb. Returns `skinIndex`/`skinWeight` arrays.
- `ik(joints, target)` — FABRIK on a chain of points.

**Judging**
- `check(object)` — `holes` (open edges that survive a weld: a real hole), `inverted`, `volume`, `duplicates`, `nonManifoldEdges`, `degenerate`, and plain-sentence `notes`.
- `sceneReport(root)` — lights, cameras, shadows, names used twice, what sits below the floor, what floats, what is paper-thin.

## Saving edits made in the Studio's editor

The Edit tab writes a sidecar beside the asset (`<asset>.edits.json`, or `studio.edits.json` at a
game's root). Apply it after you build, and the moves, hides, colours, lights, world and modifier
stack made by hand come back:

```js
const root = build(THREE);
m.applyEdits(root, await (await fetch('./scene.edits.json')).json(), ops, THREE);   // three.js
m.pcApply(entity, edits, m.makeOpsPc(pc, device), pc);                              // PlayCanvas
```

Keys are object NAMES (`stableKeys`), so name every part you might want to grab later.

## Limits worth knowing

- `boolean` is a BSP: correct, not pretty at the cuts — follow with `weld` and `smooth`, and keep inputs under a few thousand faces each.
- `bevel` and `subsurf` recover quads from triangle pairs first; on a mesh that was never quads they still work, less regularly.
- The isosurface is surface nets, not the marching-cubes table algorithm: same job, smoother output, no tables.
- Bakes run on the CPU: 256² AO with 24 rays takes about a second; 512² about four.
