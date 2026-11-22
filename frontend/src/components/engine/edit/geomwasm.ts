// BLENDER'S BOOLEANS, IN THE ENGINE. manifold-3d (Apache-2.0) is the library behind Blender's own
// "Manifold" boolean solver; here it runs as WebAssembly in the page, in a test under node, anywhere.
//
// Measured against Blender's exact solver on the same inputs (frontend/tests/geobench): the engine's
// own BSP boolean left 411 and 3,212 open edges and missed parts of a union by up to 36 cm. This one is
// what replaces it. The BSP stays as the fallback for the moments manifold cannot take: before the
// module has loaded, or a part that is not a closed solid. The answer says which one ran.
//
// Loading is asynchronous (a WebAssembly module), the ops are not: `manifoldReady()` starts it, and the
// forge awaits it before an agent's code runs. Until it resolves, booleans use the fallback.

import Module from "manifold-3d";
import { weldArrays } from "./ops";

type Arr = { pos: Float32Array; idx: Uint32Array };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let M: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let loading: Promise<any> | null = null;
let loadError = "";

/** Start loading (once). `wasmUrl` when the .wasm is not beside the script that imports this. */
export function manifoldReady(wasmUrl?: string): Promise<boolean> {
  if (!loading) {
    loading = Module(wasmUrl ? { locateFile: () => wasmUrl } : undefined)
      .then((m) => { m.setup(); M = m; return true; })
      .catch((e) => { loadError = String(e?.message || e).slice(0, 200); return false; });
  }
  return loading.then(() => !!M);
}

export function manifoldLoaded(): boolean { return !!M; }
export function manifoldError(): string { return loadError; }

function toManifold(a: Arr) {
  // Welded first: three's meshes split vertices along seams, and to manifold a split is a hole.
  const w = weldArrays(a.pos, a.idx, 1e-5);
  const mesh = new M.Mesh({ numProp: 3, vertProperties: Float32Array.from(w.pos), triVerts: Uint32Array.from(w.idx) });
  mesh.merge();
  return new M.Manifold(mesh);
}

export type BoolOp = "union" | "subtract" | "intersect";

/** The boolean, or null when manifold cannot do it (not loaded, or an input is not a closed solid). */
export function manifoldBoolean(A: Arr, B: Arr, op: BoolOp): (Arr & { why?: string }) | { error: string } | null {
  if (!M) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const made: any[] = [];
  try {
    const a = toManifold(A); made.push(a);
    const b = toManifold(B); made.push(b);
    const r = op === "union" ? M.Manifold.union(a, b) : op === "subtract" ? a.subtract(b) : a.intersect(b);
    made.push(r);
    const st = r.status();
    if (st && st !== "NoError" && st.value !== 0) return { error: "manifold: " + String(st?.constructor?.name || st) };
    const g = r.getMesh();
    const np = g.numProp, vp = g.vertProperties as Float32Array, n = vp.length / np;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { pos[i * 3] = vp[i * np]; pos[i * 3 + 1] = vp[i * np + 1]; pos[i * 3 + 2] = vp[i * np + 2]; }
    return { pos, idx: Uint32Array.from(g.triVerts) };
  } catch (e) {
    return { error: "manifold: " + String((e as Error)?.message || e).slice(0, 160) };
  } finally {
    for (const m of made) { try { m.delete(); } catch { /* already freed */ } }
  }
}
