// The entry of forge-ops.js, the operations an agent imports into the forge or into node.
//
// Everything in ops.ts, plus ONE thing ops.ts cannot do for itself: wait for manifold (the boolean
// library, geomwasm.ts) to load before the import finishes. Then an agent's first ops.boolean is
// already the solver that matched Blender, not the fallback. manifold.wasm is copied beside the bundle
// by `npm run build:ops`; in node, the bundle is a file and so is the .wasm.

import { manifoldReady } from "./geomwasm";

export * from "./ops";

const here = import.meta.url;
const wasm = here.replace(/[^/]*$/, "manifold.wasm");
// Emscripten reads a file path in node and fetches a URL in a page.
const where = wasm.startsWith("file:///") ? decodeURIComponent(wasm.slice(8)) : wasm;
await manifoldReady(where);
