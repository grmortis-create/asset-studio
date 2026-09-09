// Opening a .glb in the editor.
//
// This is held as a test because the failure was silent and the symptom named the wrong thing.
// `/api/workspace/file` answers a model with `{"kind": "model", "size": 144652}` and NO `text`
// field, because a model is not text. The Engine window wrote `f.text || ""`, so the editor
// opened on an empty source: the header named the file, the viewport was empty, and the one
// message on screen was "the asset did not build" — true, and about the wrong thing entirely.
// Underneath it the loader, the model endpoint and the three build were all healthy.
//
// The rules below are what stop it coming back by another door. Two of them are about the shape
// of code rather than its behaviour, because the fault was a MISSING branch: there is nothing to
// call, so there is nothing to assert on except that the branch is written.
//
// Run: npm run test:openmodel

import { readFileSync } from "node:fs";
import { join } from "node:path";

// Run from `frontend/`, the way every other test in this folder is. The bundle lands in
// data/tmp, so a path relative to the FILE would point somewhere else entirely.
const src = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");

let pass = 0;
const fails: string[] = [];
function ok(name: string, cond: boolean, extra = "") {
  if (cond) { pass++; return; }
  fails.push(name + (extra ? "  <- " + extra : ""));
}

const engine = src("pages/Engine.tsx");
const library = src("components/engine/Library.tsx");
const client = src("api/client.ts");

// ---------------------------------------------------------------- the fault itself

console.log("A model is not text");

ok("nothing defaults a file's text to an empty string",
   !/code:\s*f\.text\s*\|\|\s*""/.test(engine),
   "the empty-string default is back in Engine.tsx — that is the whole fault");

ok("the opener asks what the file IS before it asks for its text",
   engine.indexOf('f.kind === "model"') > 0
   && engine.indexOf('f.kind === "model"') < engine.indexOf("setEditFile({ path: p, code: f.text })"),
   "the model branch must come first");

ok("a file with no text says so rather than opening blank",
   /typeof f\.text !== "string"/.test(engine) && /has nothing to edit/.test(engine));

// ---------------------------------------------------------------- one writer

console.log("\nThe snippet that opens a model is written once");

ok("there is a modelCode()", /function modelCode\(/.test(engine));
ok("...that the Library's route uses", /code: modelCode\(a\.name, modelFile, url\)/.test(engine));
ok("...and the file route uses too", /code: modelCode\(name, name,/.test(engine));
ok("nobody writes the loadGLB line by hand any more",
   (engine.match(/await loadGLB\(/g) || []).length === 1,
   "found " + (engine.match(/await loadGLB\(/g) || []).length);

// ---------------------------------------------------------------- every way in

console.log("\nEvery way a path becomes an editor source");

ok("the ?edit= deep link goes through the same opener",
   /openRef\.current\(p\)/.test(engine) && /openRef\.current = openInEditor/.test(engine));

ok("a model addressed only by its absolute path can still be fetched",
   /engineModelPath:/.test(client) && /project=&path=\$\{encodeURIComponent\(path\)\}/.test(client),
   "the file picker and the deep link have a path and no project");

ok("a mesh that is not glTF goes to the endpoint that converts it",
   /f\.convert \? api\.wsModel\(p\)/.test(engine),
   ".obj and .stl need trimesh, not the glTF path");

// ---------------------------------------------------------------- the Library

console.log("\nThe Library offers a model the same doors as a spec");

ok("openable() is named once", /function openable\(a: LibraryAsset\): boolean/.test(library));
ok("...and a model is openable", /a\.type === "model"/.test(library) && /!!a\.model/.test(library));
ok("a double-click asks openable(), not a hardcoded pair",
   /onDoubleClick=\{\(\) => \(onOpenAsset && openable\(a\)/.test(library));
ok("the inspector's buttons ask openable() too",
   /\{openable\(sel\) && \(/.test(library));
// Three: the declaration and the two decisions. A fourth place deciding this for itself is how
// the model was left out the first time.
ok("openable() is the ONLY thing that decides it",
   (library.match(/openable\(/g) || []).length === 3,
   "found " + (library.match(/openable\(/g) || []).length + " mentions, want 3");

// ---------------------------------------------------------------- the engine field

console.log("\nA file belongs to no engine");

ok("a model opens as three whatever the game is built with",
   /\(asset && \(asset\.model \|\| asset\.type === "model"\)\) \? "three"/.test(engine),
   "a .glb built in a hidden PlayCanvas studio cannot even call loadGLB");

// ----------------------------------------------------------------

console.log("\n  " + pass + " passed, " + fails.length + " failed");
for (const f of fails) console.log("  FAIL  " + f);
process.exit(fails.length ? 1 : 0);
