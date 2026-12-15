// Where a name in a chat answer points, checked on the cases that failed in real chats.
//
// A link audit over 290 links in 30 real chats found 52 that a click could not open. The causes:
// a path written from the user's own folder (`Downloads\KAPOW-gifs\x.mp4`), a folder named in
// backticks that was not a link at all, a bare name for a file a tool call above had written
// (`vlad-boots.png` after `cd /c/Users/.../KAPOW-3d`), and "(Node.js" read as a file. These are
// the rules that fix them, checked without a browser.
//
// Run: npm run test:feedlinks

import { localHtmlPath, ABS_FILE_RE, FOLDER_ONE, HOME_DIR, NAME_ONE, pathsSeen } from "../src/components/feedLinks";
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
console.log(`${pass} checks passed${fails.length ? `, ${fails.length} FAILED:\n  ` + fails.join("\n  ") : ""}`);
if (fails.length) process.exit(1);
