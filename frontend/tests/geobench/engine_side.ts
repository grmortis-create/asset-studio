// The engine half of the geometry comparison: the Studio engine's own tools on the inputs Blender made.
//
//   esbuild frontend/tests/geobench/engine_side.ts --bundle --platform=node --format=esm --outfile=<x>.mjs
//   node <x>.mjs <blender.json> <engine.json>
//
// The same parameters as Blender's side; each step is timed alone (the best of three runs, as a warm
// page would run it). compare.py measures both.

import { readFileSync, writeFileSync } from "node:fs";
import { booleanArrays, manifoldReady } from "../../src/components/engine/edit/ops";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { bevelArrays, remeshArrays, subdivideCC, unwrapArrays } from "../../src/components/engine/edit/model";
import { decimateArrays } from "../../src/components/engine/edit/decimate";

type M = { pos: Float32Array; idx: Uint32Array };
const [, , IN, OUT] = process.argv;
const cases = JSON.parse(readFileSync(IN, "utf8"));
const arr = (m: { pos: number[]; idx: number[] }): M => ({ pos: Float32Array.from(m.pos), idx: Uint32Array.from(m.idx) });

function best<T>(fn: () => T): { out: T; s: number } {
  let out!: T, s = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    out = fn();
    s = Math.min(s, (performance.now() - t) / 1000);
  }
  return { out, s };
}

const run: Record<string, (c: any) => any> = {
  bevel: (c) => { const m = arr(c.input); return bevelArrays(m.pos, m.idx, { width: 0.05, segments: 3 }); },
  subsurf: (c) => { const m = arr(c.input); return subdivideCC(m.pos, m.idx, 2); },
  boolean_subtract: (c) => booleanArrays(arr(c.input), arr(c.input_b), "subtract"),
  boolean_union: (c) => booleanArrays(arr(c.input), arr(c.input_b), "union"),
  decimate: (c) => { const m = arr(c.input); return decimateArrays(m.pos, m.idx, { ratio: 0.25 }); },
  unwrap: (c) => { const m = arr(c.input); return unwrapArrays(m.pos, m.idx, { angle: 66, margin: 0.02 }); },
  remesh: (c) => {
    // Blender's voxel size, as the engine's grid resolution over the same box
    const m = arr(c.input);
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < m.pos.length; i += 3) for (let k = 0; k < 3; k++) { lo = Math.min(lo, m.pos[i + k]); hi = Math.max(hi, m.pos[i + k]); }
    let big = 0;
    for (let k = 0; k < 3; k++) {
      let a = Infinity, b = -Infinity;
      for (let i = k; i < m.pos.length; i += 3) { a = Math.min(a, m.pos[i]); b = Math.max(b, m.pos[i]); }
      big = Math.max(big, b - a);
    }
    return remeshArrays(m.pos, m.idx, { res: Math.round(big / c.params.voxel) });
  },
};

// The wasm lives in node_modules; this bundle lives elsewhere, so it is named.
const WASM = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "frontend", "node_modules", "manifold-3d", "manifold.wasm");
console.log("manifold loaded:", await manifoldReady(process.env.MANIFOLD_WASM || WASM));
const out: Record<string, any> = {};
for (const [name, c] of Object.entries<any>(cases)) {
  try {
    const { out: r, s } = best(() => run[name](c));
    const res: any = { pos: Array.from(r.pos), idx: Array.from(r.idx), s };
    if (r.uv) res.uv = Array.from(r.uv);
    if (r.solver) res.solver = r.solver;
    if (r.note) res.note = r.note;
    out[name] = res;
    console.log(name.padEnd(18), (s * 1000).toFixed(1).padStart(8), "ms", (r.idx.length / 3) | 0, "triangles", r.solver || "", r.note || "");
  } catch (e) {
    out[name] = { error: String((e as Error)?.message || e) };
    console.log(name.padEnd(18), "ERROR", out[name].error);
  }
}
writeFileSync(OUT, JSON.stringify(out));
