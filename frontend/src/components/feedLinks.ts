// The chat's link rules that need no React: which written paths are links, and where a bare
// name written in an answer can be. Kept apart from SessionFeed.tsx so tests/feedlinks.test.ts
// can check them on real examples.

import type { FeedEvent } from "../types";

export const FILE_EXTS = "png|jpe?g|gif|webp|svg|ico|bmp|glb|gltf|fbx|obj|stl|blend|mp4|webm|mp3|wav|ogg|md|json|jsonl|tsx|ts|jsx|js|mjs|cjs|py|css|scss|html?|txt|ya?ml|toml|ps1|bat|sh|csv|sql|gd|cs|cpp|hpp|glsl|vue|svelte|zip|pdf|docx|xlsx|pptx|psd|mov|mkv|avi|m4a|flac|srt|vtt|avif|7z|rar|gz|tgz|xml|ini|tsv|aiff|opus|m4v|heic|exr|hdr|ply|usdz|ttf|otf|woff2|apk|tiff?";
export const ABS_FILE_RE = new RegExp(String.raw`(?<![\w.\\/-])(?:[A-Za-z]:[\\/]|/[a-z]/)(?:[^\\/:*?"<>|\r\n\x60']+[\\/])*[^\\/:*?"<>|\r\n\x60'\s]+\.(?:${FILE_EXTS})\b`, "gi");
export const HOME_DIR = /^(?:~[\\/])?(?:downloads|desktop|documents|pictures|videos|music|onedrive)(?:[\\/]|$)/i;
export const FOLDER_ONE = /^(?!.*\s[-/][A-Za-z])(?:[A-Za-z]:[\\/]|(?:~[\\/])?(?:downloads|desktop|documents|pictures|videos|music|onedrive)[\\/])[^:*?"<>|\r\n]*$/i;
export const NAME_ONE = /^(?!\d+$)[\w.\-()&]{2,60}(?:[\\/][\w.\-()& ]{1,60}){0,3}[\\/]?$/;

// A NAME WITH SPACES, alone in backticks: `Top 5 Cats Who Hated The Kiss.mp4`, `That Went Sideways`.
// No shape tells such a name from `python main.py` or `git add`, so these two say only "worth one look
// on the disk" - the chat makes it a link when the thing is there. They leave out what can never be a
// name: a command, a flag, code, a path that the rules above already take.
const COMMAND = /^(?:npm|npx|pnpm|yarn|bun|node|deno|python3?|py|pip3?|uv|git|gh|cd|ls|cat|cp|mv|rm|mkdir|find|grep|rg|sed|curl|wget|docker|claude|codex|rtk|blender|ffmpeg|ffprobe|cargo|go|dotnet|powershell|pwsh|bash|sh|cmd|start|sudo|const|let|var|return|import|export|from|def|class|function|new|GET|POST|PUT|DELETE|SELECT)\s/;
const hasSpace = (s: string) => /\S\s+\S/.test(s);
const FILE_END = new RegExp(String.raw`^(?![\\/])[^:*?"<>|=;{}\r\n\x60]{1,200}\.(?:${FILE_EXTS})$`, "i");
const FOLDER_WORDS = /^[\p{L}\p{N}_][\p{L}\p{N}_ .,'!&+()#-]{2,78}[\p{L}\p{N}_)!]$/u;
export const spacedFile = (s: string) => hasSpace(s) && !COMMAND.test(s) && !/\s--?[A-Za-z]/.test(s) && FILE_END.test(s);
export const spacedFolder = (s: string) => hasSpace(s) && !COMMAND.test(s) && !/\s--?[A-Za-z]|\w\(|\(\)|^[\d\s.,]+$|\.\w{1,5}$/.test(s)
  && s.split(/\s+/).length <= 10 && FOLDER_WORDS.test(s);

/** The folders a message names without saying where they are ("in the `That Went Sideways` folder:").
 *  The names listed under such a line are looked for there first. */
export function foldersNamed(text: string): string {
  const out: string[] = [];
  for (const m of (text || "").matchAll(/`([^`\n]+)`/g)) {
    const t = m[1].trim().replace(/[\\/]+$/, "");
    const folder = spacedFolder(t) || (NAME_ONE.test(t) && /[\\/]$/.test(m[1].trim()));
    if (folder && !out.includes(t) && out.length < 4) out.push(t);
  }
  return out.join("\n");
}

// `cd "C:\x\y"`, `cd /c/x/y && ...`: the folder a command worked in. An agent that renders into a
// folder after a cd names its files bare; this is the folder they are in.
export const CD_RE = /(?:^|[;&|\n]\s*|\s)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
// "C:\x\My Shorts\Top 5.mp4": inside quotes a path is exact, so its file name may have spaces. Without
// them ABS_FILE_RE has to stop at a space, and a video with a spaced name was never "seen".
const QUOTED_FILE = new RegExp(String.raw`"((?:[A-Za-z]:[\\/]|/[a-z]/)[^"*?<>|\r\n]{1,240}?\.(?:${FILE_EXTS}))"|'((?:[A-Za-z]:[\\/]|/[a-z]/)[^'*?<>|\r\n]{1,240}?\.(?:${FILE_EXTS}))'`, "gi");
const WHOLE_FILE = new RegExp(String.raw`^(?:[A-Za-z]:[\\/]|/[a-z]/)[^:*?"<>|\r\n]{1,240}\.(?:${FILE_EXTS})$`, "i");
export const gitBash = (p: string) => p.replace(/^\/([a-z])\//i, (_s, d: string) => d.toUpperCase() + ":/");
export interface SeenPaths { files: string[]; dirs: string[]; times?: Map<string, number[]> }
const pathKey = (p: string) => p.replace(/\\/g, "/").toLowerCase();
export function pathsSeen(events: FeedEvent[]): SeenPaths {
  const times = new Map<string, number[]>();
  const files: string[] = [];
  const dirs: string[] = [];
  const seenF = new Set<string>();
  const seenD = new Set<string>();
  const addDir = (d: string) => {
    const k = d.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (k.length > 3 && !seenD.has(k) && dirs.length < 40) { seenD.add(k); dirs.push(d.replace(/[\\/]+$/, "")); }
  };
  for (let i = events.length - 1; i >= 0 && files.length < 600; i--) {
    const e = events[i];
    if (e.kind !== "tool" && e.kind !== "result" && e.kind !== "text") continue;
    const src = [e.subtitle, e.command, e.title, e.kind === "text" ? e.text : (e.text || "").slice(0, 8000)]
      .filter(Boolean).join("\n");
    for (const m of src.matchAll(CD_RE)) {
      const d = gitBash((m[1] || m[2] || m[3] || "").trim());
      if (/^[A-Za-z]:[\\/]/.test(d)) addDir(d);
    }
    const addFile = (raw: string) => {
      // Git Bash writes C:\x as /c/x; a path inside a Python or JSON string has its backslashes doubled.
      const p = gitBash(raw.replace(/\\\\/g, "\\")).replace(/[.,;:)\]]+$/, "");
      const k = pathKey(p);
      if (e.at) { const t = times.get(k); if (t) t.push(e.at); else times.set(k, [e.at]); }
      if (!seenF.has(k)) { seenF.add(k); files.push(p); addDir(p.replace(/[\\/][^\\/]*$/, "")); }
    };
    if (e.subtitle && WHOLE_FILE.test(e.subtitle.trim())) addFile(e.subtitle.trim());   // Read, Write, Edit
    for (const m of src.matchAll(QUOTED_FILE)) addFile(m[1] || m[2]);
    for (const m of src.matchAll(ABS_FILE_RE)) addFile(m[0]);
  }
  return { files, dirs, times };
}

/** The files above whose path ends with `name`, the one a message written at `at` means first: the
 *  last one the chat touched BEFORE that message. Two `preview.png` in two folders are two pictures,
 *  and an old message must not change to the newer one. */
export function seenFor(seen: SeenPaths, name: string, at = 0): string[] {
  const tail = "/" + pathKey(name).replace(/^\.\//, "");
  const hits = seen.files.filter((f) => ("/" + pathKey(f)).endsWith(tail));
  if (!at || !seen.times) return hits;
  const before = (f: string) => Math.max(0, ...(seen.times!.get(pathKey(f)) || []).filter((t) => t <= at + 2));
  return hits.map((f) => ({ f, t: before(f) })).sort((a, b) => b.t - a.t).map((x) => x.f);
}

// Accept local HTML documents only. Never pass a URI authority or another scheme to the shell.
export function localHtmlPath(raw: string): string | null {
  let path = raw.trim().replace(/^<([^<>]+)>$/, "$1");
  if (/^file:/i.test(path)) {
    if (!/^file:\/\/\/[a-z]:\//i.test(path)) return null;
    path = path.slice(8);
  }
  path = path.split(/[?#]/, 1)[0];
  try { path = decodeURIComponent(path); } catch { return null; }
  path = path.replace(/\\/g, "/");
  if (!/\.html?$/i.test(path) || /^(?:\/|[a-z]:\/\/)/i.test(path)) return null;
  if (/[:<>|?*"\x00-\x1f]/.test(path.replace(/^[a-z]:\//i, ""))) return null;
  return path;
}

// ONE RULE FOR A LINK TO A FILE, whatever agent wrote it. There were two narrow rules (pictures,
// HTML), so `[4K master](./film/Doom%20-%204K.mp4)` was drawn as its brackets and the click asked the
// disk for a name with "%20" in it. All of these are links in real answers on this PC:
//   [x](./film/a%20b.mp4)   [x](<C:/My Files/a.csv>)   [x](</C:/My Files/out/>)   [x](/C:/t/a.txt)
//   [x](file:///C:/a%20(1).glb)   [x](src/main.js:35)   [x](src/main.js#L35-L40)   [x](out.mp4 "title")
const LABEL = String.raw`!?\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\]`;
const TARGET = String.raw`(?:\s*<[^<>\n]+>(?:\s+"[^"\n]*")?\s*|(?:[^()\n]|\([^()\n]*\))+)`;
/** `[label](target)` for any target that is not a web address; `localLink` says if it is a file. */
export const MD_LINK = LABEL + String.raw`\((?!https?:|mailto:|data:)` + TARGET + String.raw`\)`;
/** `<file:///C:/a b.mp4>`, `<C:/a b.mp4>` and a bare `file:///C:/a%20b.mp4`. */
export const FILE_URL = String.raw`<(?:file:\/\/\/|\/)?[a-z]:[\\/][^<>\n]+>|file:\/\/\/[a-z]:\/[^\s<>"\x60|]+`;
const KNOWN_EXT = new RegExp(String.raw`\.(?:${FILE_EXTS})$`, "i");
const LINE_REF = /(?::\d+(?:[:-]\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
// `[docs](example.com/guide)`: an address somebody wrote without its scheme, not a folder.
const BARE_HOST = /^(?:[\w-]+\.)+(?:com|org|net|io|dev|ai|app|gg|co|me|tv|eu|uk|gr|de|gov|edu)(?:[/?#]|$)/i;

/** A path without the line it points at: `src/main.js:35` -> `src/main.js`. */
export const withoutLine = (p: string) => p.replace(LINE_REF, "");

/** The path a link target means, or null when the target is not a file or folder on this PC.
 *  Never another scheme and never a network share: a click must not reach a server. */
export function localLink(raw: string, label = ""): string | null {
  let p = (raw || "").trim();
  const angled = p.match(/^<([^<>]+)>(?:\s+"[^"]*")?$/);
  p = (angled ? angled[1] : p.replace(/\s+"[^"]*"$/, "")).trim();
  if (/^file:/i.test(p)) {
    if (!/^file:\/\/\/[a-z]:\//i.test(p)) return null;
    p = p.slice(8);
  }
  p = withoutLine(p.split("?", 1)[0]);
  // `notes.md#setup`: the heading goes. `Episode #3.mp4`: the # is part of the name.
  const hash = p.indexOf("#");
  if (hash === 0) return null;
  if (hash > 0 && !KNOWN_EXT.test(p)) p = p.slice(0, hash);
  try { p = decodeURIComponent(p); } catch { /* `100% done.mp4`: a percent sign in the name */ }
  p = gitBash(p.replace(/^\/(?=[a-z]:[\\/])/i, ""));
  const abs = /^[a-z]:[\\/]/i.test(p);
  if (!p || /^(?:\\\\|\/\/)/.test(p)) return null;
  if (/[:*?"<>|\x00-\x1f]/.test(abs ? p.slice(2) : p)) return null;      // also refuses every `scheme:`
  if (abs || KNOWN_EXT.test(p) || /^(?:\.{1,2}|~)[\\/]/.test(p) || HOME_DIR.test(p)) return p;
  if (BARE_HOST.test(p)) return null;
  if (/^[^\\/\s][^\\/]*[\\/]/.test(p)) return p;                           // a path inside the project
  return /^[^\\/]+\.[a-z][a-z0-9]{0,9}$/i.test(p) || (!/[\\/]/.test(p) && p === label.trim()) ? p : null;
}

/** `[label](target)` in its two parts. */
export function splitLink(tok: string): { label: string; target: string } {
  const cut = tok.indexOf("](");
  return { label: tok.slice(tok.indexOf("[") + 1, cut).replace(/^(`|\*\*)(.+)\1$/, "$2"), target: tok.slice(cut + 2, -1) };
}

/** A bare `file:///C:/a.mp4).` in a sentence: the path, and the punctuation that is not part of it. */
export function peelFileUrl(u: string): [string, string] {
  let end = u.length;
  for (;;) {
    const c = u[end - 1];
    const s = u.slice(0, end);
    if (".,;:!?'*".includes(c) || (c === ")" && s.split("(").length < s.split(")").length)) end--;
    else break;
  }
  return [u.slice(0, end), u.slice(end)];
}

/** `Doom - Full Edition - 4K.mp4` in a table of names: only `4K.mp4` can be seen as the file, because
 *  a space ends a name in ordinary text. The longer names it can be, longest last. */
export function longerNames(before: string, name: string): string[] {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if (/[\\/]/.test(name) || !/\s$/.test(line)) return [];
  const words = line.replace(/^.*[:*?"<>|\\/\t]/, "").match(/\S+\s+/g) || [];
  return words.slice(-9).map((_w, i, all) => all.slice(all.length - 1 - i).join("") + name);
}
