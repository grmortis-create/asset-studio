// Where a name in a chat answer points, checked on the cases that failed in real chats.
//
// A link audit over 290 links in 30 real chats found 52 that a click could not open. The causes:
// a path written from the user's own folder (`Downloads\KAPOW-gifs\x.mp4`), a folder named in
// backticks that was not a link at all, a bare name for a file a tool call above had written
// (`vlad-boots.png` after `cd /c/Users/.../KAPOW-3d`), and "(Node.js" read as a file. These are
// the rules that fix them, checked without a browser.
//
// Run: npm run test:feedlinks

import { localHtmlPath, localLink, splitLink, peelFileUrl, withoutLine, seenFor, longerNames, MD_LINK, FILE_URL, ABS_FILE_RE, FOLDER_ONE, foldersNamed, HOME_DIR, NAME_ONE, pathsSeen, spacedFile, spacedFolder } from "../src/components/feedLinks";
import type { FeedEvent } from "../src/types";

let pass = 0;
const fails: string[] = [];
function ok(name: string, cond: boolean, extra = "") {
  if (cond) pass++;
  else fails.push(name + (extra ? " :: " + extra : ""));
}

// ---- folders in backticks -----------------------------------------------------------------
for (const f of ["C:\\Users\\Administrator\\Downloads\\KAPOW-trailer-parts", "D:/renders/out/",
                 "Downloads/KAPOW-3d", "Desktop\\CARD GAME STEAM\\public", "~/Downloads/x"]) {
  ok("a folder is a link: " + f, FOLDER_ONE.test(f));
}
for (const f of ["C:\\tools\\ffmpeg.exe -i a.mp4 b.mp4", "npm run dev", "src/App.tsx is fine",
                 "C:\\x\\y.png\" --flag"]) {
  ok("not a folder link: " + f, !FOLDER_ONE.test(f));
}
ok("home folder: Downloads/KAPOW-3d", HOME_DIR.test("Downloads/KAPOW-3d"));
ok("home folder: desktop\\x", HOME_DIR.test("desktop\\x"));
ok("not a home folder: docs/x", !HOME_DIR.test("docs/x"));

// ---- short names that may be a folder under a named folder --------------------------------
for (const n of ["1-shots", "4-final", "README", "crazygames-upload", "shots/v1-old/"]) {
  ok("may be a name: " + n, NAME_ONE.test(n));
}
for (const n of ["42", "npm run dev", "a", "x = 1", "http://localhost:5173"]) {
  ok("not a name: " + n, !NAME_ONE.test(n));
}

// ---- names with spaces (2026-12-15: two finished Shorts in a table, and no way to click them) --
for (const n of ["Top 5 Cats Who Hated The Kiss.mp4", "Top 5 Cats Who Smelled It.mp4", "START HERE.txt",
                 "pins - part 1 AGAIN (ONLY if Scheduled shows about 30).csv", "Workout Studio - Quick Start.pdf",
                 "Concept, Sound Prompts and Upload Plan.md", "That Went Sideways/Top 5 Cats.mp4", "Τα βίντεό μου.mp4"]) {
  ok("may be a file: " + n, spacedFile(n));
}
for (const n of ["python main.py", "node x.js", "git checkout nodes.py", "pip install -r requirements.txt", "npm run a.js",
                 "selftest.py --launch a.py", "x = y.py", "a.mp4", "C:\\x y\\a b.mp4", "GET seg.ts"]) {
  ok("never asked as a file: " + n, !spacedFile(n));
}
for (const n of ["That Went Sideways", "CARD GAME STEAM", "brainrot 3d game", "Youtube  optimizer"])
  ok("may be a folder: " + n, spacedFolder(n));
for (const n of ["git add", "npm run dev", "blender -b", "x = 1", "isScene === true", "That", "0, 0", "2.073, 4.076, 6.272",
                 "min(len, max_bytes)", "a b.mp4", "const SAIL_HEIGHT = 0.9;", "trace_add('write', ...)"])
  ok("never asked as a folder: " + n, !spacedFolder(n));
ok("the folder a message names", foldersNamed("ready in the `That Went Sideways` folder: `Top 5 Cats.mp4`, run `npm test`, see `out/`")
  === "That Went Sideways\nout", JSON.stringify(foldersNamed("ready in the `That Went Sideways` folder: `Top 5 Cats.mp4`, run `npm test`, see `out/`")));

// ---- absolute file paths in tool calls ----------------------------------------------------
const hits = (s: string) => [...s.matchAll(ABS_FILE_RE)].map((m) => m[0]);
ok("Windows path", hits("wrote C:\\tmp\\forge\\q\\hh167.glb ok")[0] === "C:\\tmp\\forge\\q\\hh167.glb",
   JSON.stringify(hits("wrote C:\\tmp\\forge\\q\\hh167.glb ok")));
ok("Git Bash path", hits("ls /c/Users/Administrator/Downloads/KAPOW-3d/vlad-boots.png")[0]
   === "/c/Users/Administrator/Downloads/KAPOW-3d/vlad-boots.png");
ok("a folder with spaces", hits("C:\\Users\\Administrator\\Desktop\\CARD GAME STEAM\\public\\a.png")[0]
   === "C:\\Users\\Administrator\\Desktop\\CARD GAME STEAM\\public\\a.png");
ok("not inside a relative path", hits("src/a/b.png").length === 0, JSON.stringify(hits("src/a/b.png")));

// ---- what the feed has touched ------------------------------------------------------------
const ev = (o: Partial<FeedEvent>): FeedEvent => ({ kind: "tool", ts: "", ...o } as FeedEvent);
const seen = pathsSeen([
  ev({ command: "cd /c/Users/Administrator/Downloads/KAPOW-3d && blender -b -P rig.py" }),
  ev({ subtitle: "C:\\tmp\\forge\\q\\hh167.glb" }),
  ev({ kind: "result", text: "saved C:/Users/Administrator/Downloads/KAPOW-gifs/KAPOW-trailer.mp4." }),
]);
ok("cd target is a folder", seen.dirs.some((d) => /KAPOW-3d$/i.test(d)), JSON.stringify(seen.dirs));
ok("a file's folder is a folder", seen.dirs.some((d) => /forge[\\/]q$/i.test(d)), JSON.stringify(seen.dirs));
ok("a file is kept, newest first", seen.files[0].endsWith("KAPOW-trailer.mp4") && seen.files[1].endsWith("hh167.glb"),
   JSON.stringify(seen.files));
ok("a trailing full stop is not part of the path", !seen.files[0].endsWith("."));
ok("Git Bash becomes a drive", seen.dirs.some((d) => d.startsWith("C:/Users/Administrator/Downloads/KAPOW-3d")),
   JSON.stringify(seen.dirs));

const spacedSeen = pathsSeen([
  ev({ command: 'ffmpeg -i "C:/Users/me/My Shorts/Top 5 Cats.mp4" -y out.mp4' }),
  ev({ subtitle: "C:\\Users\\me\\My Notes\\Edit Notes.md" }),
  ev({ command: "python -c \"open('C:\\\\Users\\\\me\\\\A B\\\\c d.png')\"" }),
]).files;
for (const f of ["C:/Users/me/My Shorts/Top 5 Cats.mp4", "C:\\Users\\me\\My Notes\\Edit Notes.md", "C:\\Users\\me\\A B\\c d.png"])
  ok("a tool call's file with spaces is seen: " + f, spacedSeen.includes(f), JSON.stringify(spacedSeen));

// ---- no control characters in the source ---------------------------------------------------
// A patch written through a shell lost a backslash, and `\b` (a word boundary) became a real
// backspace character inside a regex: the pattern could never match, and nothing said so. It
// happened in four files (the location rewrite, /subtask and /fork, a code hint).
{
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const bad: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) { if (n !== "node_modules") walk(p); continue; }
      if (!/\.(tsx?|cjs|mjs|js)$/.test(n)) continue;
      // eslint-disable-next-line no-control-regex
      const m = readFileSync(p, "utf8").match(/[\x00-\x08\x0B\x0C\x0E-\x1F]/);
      if (m) bad.push(p + " (char " + m[0].charCodeAt(0) + ")");
    }
  };
  for (const d of ["src", "electron", "tests"]) { try { walk(d); } catch { /* no such folder */ } }
  ok("no control characters in the frontend source", bad.length === 0, bad.join(", "));
}

ok("Seren file link", localHtmlPath("<file:///C:/Users/Administrator/Downloads/Seren%20Rig/Seren-Viewer.html>") === "C:/Users/Administrator/Downloads/Seren Rig/Seren-Viewer.html");
ok("HTML with spaces and parentheses", localHtmlPath("C:\\My Files\\test (2).HTM") === "C:/My Files/test (2).HTM");
ok("relative HTML", localHtmlPath("reports/a.html") === "reports/a.html");
for (const path of ["file://other/share/a.html", "file:///C:/test.exe", "//other/report.html", "javascript:a.html", "https://example.com/a.html", "x%00.html"])
  ok("reject " + path, localHtmlPath(path) === null);
// ---- one rule for a link to a file, in every form agents really wrote ------------------------
{
  const md = (t: string) => Array.from(t.matchAll(new RegExp(MD_LINK, "gi"))).map((m) => {
    const { label, target } = splitLink(m[0]);
    return [label, localLink(target, label)];
  });
  const one = (name: string, text: string, label: string, path: string | null) => {
    const r = md(text);
    ok(name, r.length === 1 && r[0][0] === label && r[0][1] === path, JSON.stringify(r));
  };
  one("the 4K film", "[4K master — 9.53 GB](./redraw/film/v4/Doom%20-%20Full%20Edition%20-%204K.mp4)", "4K master — 9.53 GB", "./redraw/film/v4/Doom - Full Edition - 4K.mp4");
  one("spaces in <>", "see [csv](<C:/Users/me/Youtube  optimizer/Shorts Scout/Bench mark.csv>).", "csv", "C:/Users/me/Youtube  optimizer/Shorts Scout/Bench mark.csv");
  one("</C:/ folder/>", "[folder](</C:/Users/me/That Went Sideways/>)", "folder", "C:/Users/me/That Went Sideways/");
  one("folder, no slash", "[out](<C:/Users/me/glam-stars-crazygames-2026-12-10>)", "out", "C:/Users/me/glam-stars-crazygames-2026-12-10");
  one("file:/// and brackets", "[glb](<file:///C:/Users/me/2026_d89%20(1)_Game.glb>)", "glb", "C:/Users/me/2026_d89 (1)_Game.glb");
  one("file:/// without <>", "[glb](file:///C:/Users/me/2026_d89%20(1)_Game.glb)", "glb", "C:/Users/me/2026_d89 (1)_Game.glb");
  one("/C:/ path", "[t](/C:/Temp/work/edit-check.txt)", "t", "C:/Temp/work/edit-check.txt");
  one("line number", "[main](<C:/a game/src/main.js:35>)", "main", "C:/a game/src/main.js");
  one("#L lines", "[main](src/main.js#L35-L40)", "main", "src/main.js");
  one("heading in a page", "[setup](docs/notes.md#setup)", "setup", "docs/notes.md");
  one("# in the name", "[ep](<out/Episode #3.mp4>)", "ep", "out/Episode #3.mp4");
  one("title", '[film](out/film.mp4 "The film")', "film", "out/film.mp4");
  one("percent in the name", "[f](<out/100% done.mp4>)", "f", "out/100% done.mp4");
  one("backslashes", "[f](C:\\My Files\\a b.zip)", "f", "C:\\My Files\\a b.zip");
  one("Git Bash path", "[f](/c/tmp/a.blend)", "f", "C:/tmp/a.blend");
  one("unknown kind of file", "[patch](Veilspire.patch)", "patch", "Veilspire.patch");
  one("Greek name", "[βίντεο](./έξοδος/ταινία%204K.mp4)", "βίντεο", "./έξοδος/ταινία 4K.mp4");
  one("label in code", "[`a.mp4`](out/a.mp4)", "a.mp4", "out/a.mp4");
  one("brackets in the label", "[Shot [2]](out/s2.mp4)", "Shot [2]", "out/s2.mp4");
  one("a picture", "![shot](out/a%20b.png)", "shot", "out/a b.png");
  ok("two on one line", md("[a](a.mp4) and [b](b.mp4)").length === 2);
  for (const [t, l] of [["#setup", ""], ["javascript:alert.html", ""], ["//server/share/a.mp4", ""], ["\\\\server\\share\\a.mp4", ""],
    ["file://server/a.mp4", ""], ["%5C%5Cserver%5Ca.mp4", ""], ["example.com/guide", ""], ["google.com", ""], ["x", "a"], ["foo, bar", ""], ["smb:a.mp4", ""], ["a%00.mp4", ""]])
    ok("not a file: " + t, localLink(t, l) === null, String(localLink(t, l)));
  ok("a web link is not a file link", md("[x](https://a.com/b.mp4) [y](mailto:a@b.co)").length === 0);
  const url = (t: string) => Array.from(t.matchAll(new RegExp(FILE_URL, "gi"))).map((m) => m[0][0] === "<" ? localLink(m[0]) : localLink(peelFileUrl(m[0])[0]));
  ok("bare file:///", url("Open file:///C:/a%20b/c.mp4.")[0] === "C:/a b/c.mp4");
  ok("bare file:/// in brackets", url("(file:///C:/a/c%20(1).mp4)")[0] === "C:/a/c (1).mp4", String(url("(file:///C:/a/c%20(1).mp4)")[0]));
  ok("autolink", url("<C:/a b/c.mp4>")[0] === "C:/a b/c.mp4");
  ok("line off", withoutLine("src/a.ts:42") === "src/a.ts" && withoutLine("src/a.ts:42:7") === "src/a.ts" && withoutLine("C:/a.ts") === "C:/a.ts");
  // two pictures with one name: each message means the one before it
  const seen = pathsSeen([ev({ subtitle: "C:\\p\\a\\preview.png", at: 100 }), ev({ subtitle: "C:\\p\\b\\preview.png", at: 200 })]);
  ok("early message, first picture", seenFor(seen, "preview.png", 150)[0] === "C:\\p\\a\\preview.png");
  ok("late message, second picture", seenFor(seen, "preview.png", 250)[0] === "C:\\p\\b\\preview.png");
}

{
  const l = longerNames("Name   Length\nDoom - Full Edition - ", "4K.mp4");
  ok("the whole name from a table", l.includes("Doom - Full Edition - 4K.mp4") && l.length === 5, JSON.stringify(l));
  ok("nothing in front", longerNames("", "a.mp4").length === 0 && longerNames("x/", "a.mp4").length === 0);
}
console.log(`${pass} checks passed${fails.length ? `, ${fails.length} FAILED:\n  ` + fails.join("\n  ") : ""}`);
if (fails.length) process.exit(1);
