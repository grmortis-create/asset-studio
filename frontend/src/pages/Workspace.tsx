import { useEffect, useRef, useState } from "react";
import {
  AppWindow,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  File as FileIcon,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Globe,
  GripVertical,
  History,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  MessageSquare,
  Pencil,
  Pin,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import type { Checkpoint, CheckpointChange, EntryInfo, FileResult, Session, Skill, TreeEntry, WorkspaceRoot } from "../types";
import { ccClaudePref, cls, pollWhileVisible, timeAgo } from "../components/ui";

type SessMode = { type: "live" } | { type: "session"; id: string } | { type: "new" };
import { SessionFeed } from "../components/SessionFeed";
import { UsageLimitsBar } from "../components/UsageBar";
import { ContextMeter } from "../components/ContextMeter";
import { ChatComposer } from "../components/ChatComposer";
import { WorkingPulse } from "../components/WorkingPulse";
import { ModelBadge } from "../components/ModelBadge";
import { SpeedMeter } from "../components/SpeedMeter";
import { CodeEditor } from "../components/CodeEditor";
import ModelViewer from "../components/ModelViewer";

interface OpenTab { path: string; name: string; kind: FileResult["kind"] | "prompts" | "checkpoints" | "skills" | "todos"; text: string; dirty: boolean; mtime: number; diskChanged?: boolean; previewable?: boolean; convert?: boolean; }

const PROMPTS_TAB = "__prompts__";
const CKPT_TAB = "__checkpoints__";
const SKILLS_TAB = "__skills__";
const TODOS_TAB = "__todos__";

// apply the user's saved workspace order + hidden list (drag-to-reorder / removed projects)
const wsNorm = (s: string) => (s || "").replace(/\\/g, "/").toLowerCase();
function applyRootPrefs(list: WorkspaceRoot[]): WorkspaceRoot[] {
  let hidden: string[] = [], order: string[] = [];
  try { hidden = JSON.parse(localStorage.getItem("ws-hidden") || "[]"); } catch { /* ignore */ }
  try { order = JSON.parse(localStorage.getItem("ws-order") || "[]"); } catch { /* ignore */ }
  const visible = list.filter((r) => !hidden.includes(wsNorm(r.path)));
  const idx = (p: string) => { const i = order.indexOf(wsNorm(p)); return i < 0 ? 1e9 : i; };
  return visible.slice().sort((a, b) => idx(a.path) - idx(b.path));
}

// Chat agents that are the SAME Claude Code engine pointed at another vendor's endpoint. Each gets
// its own session universe, addressed by an "<id>--" project-id prefix (mission.alt_homes() on the
// backend). Built-ins are listed here; providers added in Settings → Models are learned from
// /api/mission/agents, so a new one works the moment it is saved — no code change.
const BUILTIN_ALT_AGENTS = ["kimi", "qwen"];

function altFeedPrefix(agentId: string, customIds: string[]): string {
  return (BUILTIN_ALT_AGENTS.includes(agentId) || customIds.includes(agentId)) ? `${agentId}--` : "";
}

export default function Workspace() {
  const [roots, setRoots] = useState<WorkspaceRoot[]>([]);
  const [activeRoot, setActiveRoot] = useState<WorkspaceRoot | null>(null);
  const [rootEntries, setRootEntries] = useState<TreeEntry[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [wsDrag, setWsDrag] = useState(false);   // highlight the explorer while dragging files/folders over it
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  // "3/9" for the Phases button — the counter was already parsed backend-side but had no home in
  // the Workspace, so a build plan was only visible for the one moment it scrolled past in the feed.
  const [todoCount, setTodoCount] = useState<{ done: number; total: number } | null>(null);
  // which open HTML tabs are showing the rendered page instead of the source (per path, so two
  // open files keep their own choice), and a nonce to force the iframe to re-fetch after a save.
  const [previewOn, setPreviewOn] = useState<Record<string, boolean>>({});
  const [previewNonce, setPreviewNonce] = useState(0);
  // the http URL the workspace is being served on, once the browser button has been used
  const [servedUrl, setServedUrl] = useState("");
  const [activePath, setActivePath] = useState<string | null>(null);
  const [editorW, setEditorW] = useState(() => Number(localStorage.getItem("ws-editorW")) || 580);
  const [showExplorer, setShowExplorer] = useState(() => localStorage.getItem("ws-explorer") !== "0");
  const toggleExplorer = () => setShowExplorer((v) => { const n = !v; try { localStorage.setItem("ws-explorer", n ? "1" : "0"); } catch { /* ignore */ } return n; });
  const [pinned, setPinned] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem("ws-pinned") || "[]"); } catch { return []; } });
  const [pinDrag, setPinDrag] = useState<string | null>(null);   // quick-list drag-reorder source
  // which chat agent the composer is set to (claude / kimi / …). Kimi is a full parallel
  // Claude-Code universe — its feed/live/context use a "kimi--" prefixed project id.
  const [chatAgent, setChatAgent] = useState(() => localStorage.getItem("cc-agent") || "claude");
  useEffect(() => {
    const f = () => setChatAgent(localStorage.getItem("cc-agent") || "claude");
    window.addEventListener("cc-agent", f);
    const iv = window.setInterval(() => { if (!document.hidden) f(); }, 2000);
    return () => { window.removeEventListener("cc-agent", f); window.clearInterval(iv); };
  }, []);
  // Alternate engines live in their own Claude-Code session universe behind an "<engine>--" id
  // prefix, so the feed/context/live lookups must use the prefixed id — that's what makes their
  // messages render here exactly like Claude's.
  const [customAgents, setCustomAgents] = useState<string[]>([]);
  useEffect(() => {
    api.missionAgents().then((r) => setCustomAgents(r.agents.filter((a) => a.custom).map((a) => a.id)))
      .catch(() => {});
  }, [chatAgent]);
  const feedId = activeRoot ? (altFeedPrefix(chatAgent, customAgents) + activeRoot.id) : "";
  // keep the Phases badge live while Claude works (same visibility-gated poll the context meter uses)
  useEffect(() => {
    if (!feedId) { setTodoCount(null); return; }
    let alive = true;
    const stop = pollWhileVisible(() => api.missionTodos(feedId)
      .then((r) => { if (alive) setTodoCount(r.total ? { done: r.done, total: r.total } : null); })
      .catch(() => {}), 8000);
    return () => { alive = false; stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedId]);
  const togglePin = (r: WorkspaceRoot) => setPinned((ps) => { const k = wsNorm(r.path); const next = ps.includes(k) ? ps.filter((x) => x !== k) : [...ps, k]; try { localStorage.setItem("ws-pinned", JSON.stringify(next)); } catch { /* ignore */ } return next; });
  const [showTree, setShowTree] = useState(() => localStorage.getItem("ws-showtree") !== "0");
  const toggleTree = () => setShowTree((v) => { const n = !v; try { localStorage.setItem("ws-showtree", n ? "1" : "0"); } catch { /* ignore */ } return n; });
  // per-workspace status: working (spinner) / done-unseen (green tick) / idle (grey)
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({});
  const [unseen, setUnseen] = useState<Set<string>>(() => new Set());
  const prevBusy = useRef<Record<string, boolean>>({});
  const wsStatus = (wid: string): "working" | "done" | "idle" => (busyMap[wid] ? "working" : unseen.has(wid) ? "done" : "idle");
  useEffect(() => {
    let alive = true;
    const tick = () => api.liveStatus().then((r) => {
      if (!alive) return;
      const next = r.statuses || {};
      setUnseen((u) => {
        let nu: Set<string> | null = null;
        for (const pid of Object.keys(prevBusy.current)) {
          if (prevBusy.current[pid] && !next[pid] && pid !== activeRoot?.id) { if (!nu) nu = new Set(u); nu.add(pid); }
        }
        return nu || u;
      });
      prevBusy.current = next;
      setBusyMap(next);
    }).catch(() => {});
    tick();
    const iv = window.setInterval(() => { if (!document.hidden) tick(); }, 1500);
    return () => { alive = false; window.clearInterval(iv); };
  }, [activeRoot?.id]);
  // opening a workspace clears its "unseen" → back to idle
  useEffect(() => {
    const aid = activeRoot?.id;
    if (!aid) return;
    setUnseen((u) => { if (!u.has(aid)) return u; const nu = new Set(u); nu.delete(aid); return nu; });
  }, [activeRoot?.id]);
  const splitRef = useRef<HTMLDivElement>(null);
  const editorPaneRef = useRef<HTMLDivElement>(null);   // width written directly while dragging
  const [resizing, setResizing] = useState(false);      // drives the drag overlay (see below)
  const restored = useRef(false);
  const toast = useStore((s) => s.toast);
  const wsFont = useStore((s) => s.wsFont);
  const workspaceTarget = useStore((s) => s.workspaceTarget);
  const clearWorkspaceTarget = useStore((s) => s.clearWorkspaceTarget);
  const [sessMode, setSessMode] = useState<SessMode>({ type: "live" });
  // in-app prompt (window.prompt() is unsupported in Electron, so it did nothing)
  const [ask, setAsk] = useState<{ title: string; placeholder?: string; initial: string; resolve: (v: string | null) => void } | null>(null);
  const askInput = (title: string, opts?: { placeholder?: string; initial?: string }) =>
    new Promise<string | null>((resolve) => setAsk({ title, placeholder: opts?.placeholder, initial: opts?.initial || "", resolve }));
  // right-click menu target + copy/cut clipboard for file operations
  const [menu, setMenu] = useState<{ entry: TreeEntry; x: number; y: number; isRoot?: boolean } | null>(null);
  const [clip, setClip] = useState<{ path: string; name: string; op: "copy" | "cut" } | null>(null);

  useEffect(() => {
    const norm = (s: string) => (s || "").replace(/\\/g, "/").toLowerCase();
    const qsRoot = new URLSearchParams(location.search).get("root");  // detached window preselects this
    api.wsRoots().then((r) => {
      const list = applyRootPrefs(r);
      setRoots(list);
      const saved = norm(qsRoot || localStorage.getItem("ws-root") || "");
      setActiveRoot((cur) => cur || list.find((x) => norm(x.path) === saved) || list[0] || null);
    }).catch((e) => toast(`Workspace: ${e.message}`, "danger"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!activeRoot) return;
    localStorage.setItem("ws-root", activeRoot.path);
    api.wsTree(activeRoot.path).then((t) => setRootEntries(t.entries)).catch(() => setRootEntries([]));
  }, [activeRoot, reloadKey]);

  // a file clicked in a chat feed (e.g. `.studio-uploads/x.png` in Claude's answer) →
  // open it in an editor tab on the right; switches project first when the click
  // came from another project's feed. Relative paths resolve against the project root.
  const fileTarget = useStore((s) => s.fileTarget);
  const clearFileTarget = useStore((s) => s.clearFileTarget);
  useEffect(() => {
    if (!fileTarget || roots.length === 0) return;
    if (fileTarget.projectId && activeRoot?.id !== fileTarget.projectId) {
      const r = roots.find((x) => x.id === fileTarget.projectId);
      if (r) { setActiveRoot(r); return; }   // effect re-runs with the right root; keep the target
    }
    clearFileTarget();
    const p = fileTarget.path.replace(/\\/g, "/");
    const isAbs = /^([A-Za-z]:\/|\/)/.test(p);
    if (!isAbs && !activeRoot) return;
    const full = isAbs ? p : `${activeRoot!.path.replace(/\\/g, "/")}/${p.replace(/^\.\//, "")}`;
    (async () => {
      // open the exact path when it exists; otherwise find the file BY NAME in the project
      // (chat paths are often written relative to a subfolder, shortened, or slightly off)
      let target = (await api.wsStat(full).catch(() => null)) ? full : "";
      const base = p.split("/").pop() || p;
      if (!target && activeRoot) {
        const s = await api.wsSearch(activeRoot.path, base, 8).catch(() => null);
        const hit = s?.entries?.find((en) => en.name.toLowerCase() === base.toLowerCase()) || s?.entries?.[0];
        if (hit) target = hit.path;
      }
      if (!target) {
        toast(`File not found in ${activeRoot?.name || "the project"}: ${p} (it may be an example name, or was deleted)`, "danger");
        return;
      }
      const name = target.replace(/\\/g, "/").split("/").pop() || target;
      openFile({ path: target, name, is_dir: false, size: 0 });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileTarget, roots, activeRoot?.id]);

  // jumped here from Mission Control (double-click a card title) → select that project
  useEffect(() => {
    if (!workspaceTarget || roots.length === 0) return;
    const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
    const r = roots.find((x) => norm(x.path) === norm(workspaceTarget));
    if (r) { setActiveRoot(r); toast(`Opened ${r.name} in Workspace`, "ok"); }
    clearWorkspaceTarget();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceTarget, roots]);

  // restore previously-open files across refresh
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    let paths: string[] = [];
    try { paths = JSON.parse(localStorage.getItem("ws-tabs") || "[]"); } catch { /* ignore */ }
    if (!paths.length) return;
    const act = localStorage.getItem("ws-active");
    Promise.all(paths.map((p) =>
      p === PROMPTS_TAB
        ? Promise.resolve<OpenTab>({ path: PROMPTS_TAB, name: "Prompts", kind: "prompts", text: "", dirty: false, mtime: 0 })
        : p === CKPT_TAB
        ? Promise.resolve<OpenTab>({ path: CKPT_TAB, name: "Checkpoints", kind: "checkpoints", text: "", dirty: false, mtime: 0 })
        : p === SKILLS_TAB
        ? Promise.resolve<OpenTab>({ path: SKILLS_TAB, name: "Skills", kind: "skills", text: "", dirty: false, mtime: 0 })
        : p === TODOS_TAB
        ? Promise.resolve<OpenTab>({ path: TODOS_TAB, name: "Phases", kind: "todos", text: "", dirty: false, mtime: 0 })
        : api.wsFile(p).then((f) => ({ path: p, name: p.split(/[\\/]/).pop() || p, kind: f.kind, text: f.text || "", dirty: false, mtime: f.mtime || 0, previewable: f.previewable, convert: f.convert }))
          .catch(() => null)))
      .then((loaded) => {
        const valid = loaded.filter(Boolean) as OpenTab[];
        if (valid.length) { setTabs(valid); setActivePath(act && valid.some((t) => t.path === act) ? act : valid[valid.length - 1].path); }
      });
  }, []);
  useEffect(() => {
    localStorage.setItem("ws-tabs", JSON.stringify(tabs.map((t) => t.path)));
    if (activePath) localStorage.setItem("ws-active", activePath); else localStorage.removeItem("ws-active");
  }, [tabs, activePath]);

  async function openFile(entry: TreeEntry) {
    setActivePath(entry.path);
    if (tabs.some((t) => t.path === entry.path)) return;
    try {
      const f = await api.wsFile(entry.path);
      // carry previewable/convert — without previewable the Preview button never appears, which
      // is why a big generated page could only ever say "File too large to open here"
      setTabs((ts) => [...ts, { path: entry.path, name: entry.name, kind: f.kind, text: f.text || "",
                                dirty: false, mtime: f.mtime || 0, previewable: f.previewable, convert: f.convert }]);
      // nothing else can be shown for an over-cap page, so open it rendered straight away
      if (f.kind === "toobig" && f.previewable) setPreviewOn((p) => ({ ...p, [entry.path]: true }));
    } catch (e: any) {
      toast(`Open failed: ${/404/.test(e.message || "") ? `file not found — ${entry.path}` : e.message}`, "danger");
    }
  }
  function closeTab(path: string) {
    const remaining = tabs.filter((t) => t.path !== path);
    setTabs(remaining);
    if (activePath === path) setActivePath(remaining.length ? remaining[remaining.length - 1].path : null);
  }
  function closeAll() { setTabs([]); setActivePath(null); }

  // ---- file-tree operations (right-click menu + drag-drop) ----------------
  function refreshTree() { setReloadKey((k) => k + 1); }
  async function ctxReveal(p: string) {
    try { await api.wsReveal(p); } catch (e: any) { toast(e.message, "danger"); }
  }
  async function ctxRename(entry: TreeEntry) {
    const name = await askInput("Rename", { initial: entry.name });
    if (!name || name === entry.name) return;
    try {
      const r = await api.wsRename(entry.path, name);
      setTabs((ts) => ts.map((t) => (t.path === entry.path ? { ...t, path: r.path, name } : t)));
      if (activePath === entry.path) setActivePath(r.path);
      refreshTree(); toast(`Renamed to ${name}`, "ok");
    } catch (e: any) { toast(e.message, "danger"); }
  }
  async function ctxDelete(entry: TreeEntry) {
    if (!window.confirm(`Delete "${entry.name}"?${entry.is_dir ? "\n\nThis removes the folder and everything inside it." : ""}`)) return;
    try {
      await api.wsDelete(entry.path);
      setTabs((ts) => ts.filter((t) => !(t.path === entry.path || t.path.startsWith(entry.path + "\\") || t.path.startsWith(entry.path + "/"))));
      refreshTree(); toast(`Deleted ${entry.name}`, "ok");
    } catch (e: any) { toast(e.message, "danger"); }
  }
  function ctxCopy(entry: TreeEntry) { setClip({ path: entry.path, name: entry.name, op: "copy" }); toast(`Copied "${entry.name}" — paste into a folder`, "info"); }
  function ctxCut(entry: TreeEntry) { setClip({ path: entry.path, name: entry.name, op: "cut" }); toast(`Cut "${entry.name}" — paste into a folder`, "info"); }
  async function ctxPaste(destDir: string) {
    if (!clip) return;
    try {
      if (clip.op === "cut") { await api.wsMove(clip.path, destDir); setClip(null); }
      else { await api.wsCopy(clip.path, destDir); }
      refreshTree(); toast(`Pasted "${clip.name}"`, "ok");
    } catch (e: any) { toast(e.message, "danger"); }
  }
  async function newFileIn(dir: string) {
    const name = await askInput("New file", { placeholder: "file name (e.g. index.ts)" }); if (!name) return;
    try { await api.wsNewFile(`${dir}/${name}`); refreshTree(); } catch (e: any) { toast(e.message, "danger"); }
  }
  async function newFolderIn(dir: string) {
    const name = await askInput("New folder", { placeholder: "folder name" }); if (!name) return;
    try { await api.wsMkdir(`${dir}/${name}`); refreshTree(); } catch (e: any) { toast(e.message, "danger"); }
  }
  // drop files/folders from Windows → import into a folder. Electron exposes the dragged
  // item's real path (server-side copy, works for folders too); browser falls back to byte upload.
  // Browser / no-bridge fallback: recursively upload a dropped directory entry (handles folders
  // without needing the Electron real-path bridge).
  async function uploadEntry(entry: any, destDir: string): Promise<number> {
    if (!entry) return 0;
    if (entry.isFile) {
      try {
        const file: File = await new Promise((res, rej) => entry.file(res, rej));
        await api.wsUploadFile(destDir, file);
        return 1;
      } catch { return 0; }
    }
    if (entry.isDirectory) {
      let sub = `${destDir}/${entry.name}`;
      try { const r = await api.wsMkdir(sub); sub = (r as any)?.path || sub; } catch { /* may already exist */ }
      const reader = entry.createReader();
      let n = 0;
      for (;;) {  // readEntries returns in batches; loop until an empty batch
        const batch: any[] = await new Promise((res) => reader.readEntries((e: any[]) => res(e || []), () => res([])));
        if (!batch.length) break;
        for (const e of batch) n += await uploadEntry(e, sub);
      }
      return n;
    }
    return 0;
  }
  async function importDrop(destDir: string, dt: DataTransfer) {
    const files = Array.from(dt.files || []);
    const bridge = (window as any).studioBridge?.getPathForFile;
    const hasPath = !!bridge || files.some((f) => (f as any).path);
    // Capture directory entries SYNCHRONOUSLY — the DataTransferItemList is invalid after an await.
    const entries = hasPath ? [] : Array.from(dt.items || [])
      .filter((i) => i.kind === "file").map((i) => (i as any).webkitGetAsEntry?.()).filter(Boolean);
    let ok = 0, fail = 0;
    if (hasPath) {
      // Electron: copy files AND folders server-side by their real OS path (fast, exact).
      for (const f of files) {
        const srcPath = (bridge?.(f) || (f as any).path || "") as string;
        try {
          if (srcPath) await api.wsImport(srcPath, destDir);
          else await api.wsUploadFile(destDir, f);
          ok++;
        } catch { fail++; }
      }
    } else if (entries.length) {
      for (const en of entries) { const n = await uploadEntry(en, destDir); if (n) ok += n; else fail++; }
    } else {
      for (const f of files) { try { await api.wsUploadFile(destDir, f); ok++; } catch { fail++; } }
    }
    refreshTree();
    if (ok || fail) toast(`Imported ${ok} item${ok !== 1 ? "s" : ""}${fail ? `, ${fail} failed` : ""}`, fail ? "warn" : "ok");
    else toast("Couldn't read the dropped item — try again, or use the workspace's import button.", "warn");
  }
  // open this workspace in its own window (Electron native window after the main.cjs change; browser tab otherwise)
  function detachWorkspace(rootPath?: string) {
    const u = new URL("/workspace", location.origin);
    if (rootPath) u.searchParams.set("root", rootPath);
    window.open(u.toString(), "_blank");
  }
  // right-click the root folder itself (header button / dropdown row / empty tree area)
  function openRootMenu(root: WorkspaceRoot | null, x: number, y: number) {
    if (!root) return;
    setMenu({ entry: { name: root.name, path: root.path, is_dir: true, size: 0 }, x, y, isRoot: true });
  }
  function setTabText(path: string, text: string) {
    setTabs((ts) => ts.map((t) => (t.path === path ? { ...t, text, dirty: true } : t)));
  }
  async function saveTab(path: string) {
    const t = tabs.find((x) => x.path === path);
    if (!t) return;
    try {
      const res = await api.wsWrite(path, t.text);
      setTabs((ts) => ts.map((x) => (x.path === path ? { ...x, dirty: false, mtime: res.mtime, diskChanged: false } : x)));
      toast(`Saved ${t.name}`, "ok");
    } catch (e: any) { toast(`Save failed: ${e.message}`, "danger"); }
  }
  async function reloadFromDisk(path: string) {
    try {
      const f = await api.wsFile(path);
      setTabs((ts) => ts.map((x) => (x.path === path ? { ...x, text: f.text ?? x.text, kind: f.kind, mtime: f.mtime || 0, dirty: false, diskChanged: false } : x)));
    } catch (e: any) { toast(`Reload failed: ${e.message}`, "danger"); }
  }

  // live-sync: detect external edits (VS Code etc.) and reload non-dirty tabs
  useEffect(() => {
    if (tabs.length === 0) return;
    let alive = true;
    const iv = window.setInterval(async () => {
      if (document.hidden) return;   // nothing visible to live-sync — skip the stat round
      for (const t of tabs) {
        if (t.kind !== "text") continue;
        try {
          const s = await api.wsStat(t.path);
          if (!alive || s.mtime <= (t.mtime || 0) + 0.001) continue;
          if (t.dirty) {
            setTabs((ts) => ts.map((x) => (x.path === t.path ? { ...x, diskChanged: true } : x)));
          } else {
            const f = await api.wsFile(t.path);
            if (!alive) return;
            setTabs((ts) => ts.map((x) => (x.path === t.path && !x.dirty ? { ...x, text: f.text ?? x.text, mtime: f.mtime || s.mtime } : x)));
          }
        } catch { /* deleted/locked — ignore */ }
      }
    }, 2500);
    return () => { alive = false; window.clearInterval(iv); };
  }, [tabs]);

  // live filesystem sync: a backend watcher bumps a version whenever files change on
  // disk (Claude writing/creating files, builds, external editors). Poll it cheaply and,
  // when it moves, refresh the file tree AND reload affected open editors right away —
  // so new/edited files appear instantly instead of waiting on the slow per-file poll.
  const fsVer = useRef(-1);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  useEffect(() => {
    if (!activeRoot) return;
    fsVer.current = -1;                       // prime baseline on the new root's first poll
    let alive = true;
    const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
    const tick = async () => {
      try {
        const r = await api.wsChanges(activeRoot.path, fsVer.current);
        if (!alive) return;
        const primed = fsVer.current >= 0;
        fsVer.current = r.version;
        if (!primed || r.paths.length === 0) return;   // first poll only sets the baseline
        setReloadKey((k) => k + 1);                     // refresh the file tree (root + expanded)
        const changed = new Set(r.paths.map(norm));
        for (const t of tabsRef.current) {              // instantly resync any open editors that changed
          if (t.kind !== "text" || !changed.has(norm(t.path))) continue;
          if (t.dirty) { setTabs((ts) => ts.map((x) => (x.path === t.path ? { ...x, diskChanged: true } : x))); continue; }
          try {
            const f = await api.wsFile(t.path);
            if (!alive) return;
            setTabs((ts) => ts.map((x) => (x.path === t.path && !x.dirty ? { ...x, text: f.text ?? x.text, kind: f.kind, mtime: f.mtime || 0 } : x)));
          } catch { /* deleted/locked — ignore */ }
        }
      } catch { /* backend busy — retry next tick */ }
    };
    const iv = window.setInterval(() => { if (!document.hidden) tick(); }, 1000);
    const onVis = () => { if (!document.hidden) tick(); };   // catch up instantly on refocus
    document.addEventListener("visibilitychange", onVis);
    return () => { alive = false; window.clearInterval(iv); document.removeEventListener("visibilitychange", onVis); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRoot]);

  async function newFolder() {
    if (!activeRoot) return;
    const name = await askInput("New folder", { placeholder: "folder name" }); if (!name) return;
    try { await api.wsMkdir(`${activeRoot.path}/${name}`); setReloadKey((k) => k + 1); } catch (e: any) { toast(e.message, "danger"); }
  }
  async function newFile() {
    if (!activeRoot) return;
    const name = await askInput("New file", { placeholder: "file name (e.g. index.ts)" }); if (!name) return;
    try { await api.wsNewFile(`${activeRoot.path}/${name}`); setReloadKey((k) => k + 1); } catch (e: any) { toast(e.message, "danger"); }
  }
  function openPrompts() {
    setActivePath(PROMPTS_TAB);
    setTabs((ts) => ts.some((t) => t.path === PROMPTS_TAB) ? ts
      : [...ts, { path: PROMPTS_TAB, name: "Prompts", kind: "prompts", text: "", dirty: false, mtime: 0 }]);
  }
  function openCheckpoints() {
    setActivePath(CKPT_TAB);
    setTabs((ts) => ts.some((t) => t.path === CKPT_TAB) ? ts
      : [...ts, { path: CKPT_TAB, name: "Checkpoints", kind: "checkpoints", text: "", dirty: false, mtime: 0 }]);
  }
  function openSkills() {
    setActivePath(SKILLS_TAB);
    setTabs((ts) => ts.some((t) => t.path === SKILLS_TAB) ? ts
      : [...ts, { path: SKILLS_TAB, name: "Skills", kind: "skills", text: "", dirty: false, mtime: 0 }]);
  }
  // "see it for real": serve over http (never file://, which breaks ES modules) and open Chrome.
  // Targets the open HTML file when there is one, else the whole workspace folder.
  async function openInBrowser() {
    const tab = tabs.find((t) => t.path === activePath);
    const target = tab?.previewable ? tab.path : (activeRoot?.path || "");
    if (!target) { toast("Open a workspace first.", "warn"); return; }
    try {
      const r = await api.wsOpenBrowser(target);
      setServedUrl(r.url);
      // say WHICH page opened — the folder's entry is detected, so this is how you notice
      // if a project with several games picked a different one than you expected
      const how = r.live ? "live dev server" : r.entry || "";
      if (r.ok) {
        toast(`Opened ${how ? `${how} — ` : ""}${r.url}${r.browser !== "default" ? " in Chrome" : ""}`, "ok");
        // a build older than its own source is a snapshot of the past; say so rather than
        // letting an old version of the game look like the current one
        if (r.stale && !r.live) {
          toast(r.dev_script
            ? `That build is older than your code — pick “Start dev server” in the localhost menu for the live version.`
            : `That build is older than your code — rebuild it to see your latest changes.`, "warn");
        }
      } else toast(r.error || `Serving at ${r.url}, but the browser did not launch`, "warn");
    } catch (e: any) {
      toast(e?.message || "could not open the browser", "danger");
    }
  }

  // ── the localhost menu: every page in this project that could BE the app ──────────────
  const [entries, setEntries] = useState<EntryInfo[]>([]);
  const [entryMenu, setEntryMenu] = useState(false);
  const [devBusy, setDevBusy] = useState(false);
  // A served URL belongs to ONE project. It used to persist across a workspace switch, so every
  // other project's pill showed the first project's address.
  useEffect(() => { setServedUrl(""); setEntries([]); setEntryMenu(false); }, [activeRoot?.path]);
  useEffect(() => {
    if (!entryMenu || !activeRoot?.path) return;
    api.wsEntries(activeRoot.path).then((r) => setEntries(r.entries)).catch(() => setEntries([]));
  }, [entryMenu, activeRoot?.path]);

  async function openEntry(e: EntryInfo) {
    setEntryMenu(false);
    try {
      const r = e.dev?.url ? await api.wsOpenUrl(e.dev.url) : await api.wsOpenBrowser(e.path);
      setServedUrl(r.url);
      toast(`Opened ${e.dev?.url ? "live dev server" : e.rel} — ${r.url}`, "ok");
    } catch (err: any) { toast(err?.message || "could not open it", "danger"); }
  }

  async function startDev(e: EntryInfo) {
    setEntryMenu(false);
    setDevBusy(true);
    toast(`Starting \`npm run ${e.dev?.script}\` in ${e.project_name}…`, "info");
    try {
      const r = await api.wsStartDev(e.project);
      if (r.ok && r.url) {
        const o = await api.wsOpenUrl(r.url).catch(() => null);
        setServedUrl(o?.url || r.url);
        toast(`Dev server up — ${r.url}`, "ok");
      } else {
        toast(r.error || "the dev server did not start", "danger");
      }
    } catch (err: any) { toast(err?.message || "could not start the dev server", "danger"); }
    finally { setDevBusy(false); }
  }
  function openTodos() {
    setActivePath(TODOS_TAB);
    setTabs((ts) => ts.some((t) => t.path === TODOS_TAB) ? ts
      : [...ts, { path: TODOS_TAB, name: "Phases", kind: "todos", text: "", dirty: false, mtime: 0 }]);
  }

  // conversations: reset to live when switching projects
  useEffect(() => { setSessMode({ type: "live" }); }, [activeRoot?.id]);
  // Pre-build this workspace's code graph the moment it's opened, so graphify is ready BEFORE your
  // first message (backend no-ops if the toggle is off; installs graphify if missing; rate-limited).
  useEffect(() => { if (activeRoot?.path) api.graphifyPrebuild(activeRoot.path).catch(() => {}); }, [activeRoot?.path]);
  const ccDefaults = () => {
    // agent-aware: when the composer is set to an alternate engine, sends (compact / answering a
    // question) go to THAT engine with ITS saved model/effort/mode — not Claude's. This used to
    // name Kimi only, so a Qwen or custom-provider chat quietly sent its follow-ups to Claude.
    const alt = !!altFeedPrefix(chatAgent, customAgents);
    const pref = (k: "model" | "mode" | "effort", fb: string) =>
      alt ? (localStorage.getItem(`cc-${k}-${chatAgent}`) || fb) : ccClaudePref(k, fb);
    return {
      model: pref("model", "default"),
      permission_mode: pref("mode", "acceptEdits"),
      effort: pref("effort", "default"),
      fork: false,
      agent: alt ? chatAgent : "claude",
    };
  };
  const [ctxNonce, setCtxNonce] = useState(0);
  async function compactNow() {
    if (!activeRoot?.id) return;
    try {
      const r = await api.sessionSend(activeRoot.id, { message: "/compact", ...ccDefaults() });
      if (r.ok) { toast("Sent /compact — compacting this session…", "ok"); setCtxNonce((n) => n + 1); }
      else toast(r.error || "compact failed", "danger");
    } catch (e: any) { toast(e.message, "danger"); }
  }
  async function answerQuestion(text: string) {
    if (!activeRoot?.id || !text.trim()) return;
    try {
      const r = await api.sessionSend(activeRoot.id, { message: text, ...ccDefaults(),
        session: sessMode.type === "session" ? sessMode.id : "", new_session: sessMode.type === "new" });
      if (r.ok) setSessMode({ type: "live" }); else toast(r.error || "send failed", "danger");
    } catch (e: any) { toast(e.message, "danger"); }
  }
  function selectRoot(r: WorkspaceRoot) {
    setRoots((rs) => rs.some((x) => x.path === r.path) ? rs : [...rs, r]);
    setActiveRoot(r);
  }
  async function newProject() {
    if (!activeRoot) { openFolder(); return; }
    const name = await askInput("New project", { placeholder: "folder name (created next to the current project)" }); if (!name) return;
    const parent = activeRoot.path.replace(/[\\/][^\\/]*$/, "");
    try { const r = await api.wsNewProject(parent, name); selectRoot(r); toast(`Created & opened ${r.name}`, "ok"); }
    catch (e: any) { toast(e.message, "danger"); }
  }
  async function openFolder() {
    const path = await askInput("Open folder", { placeholder: "full path inside home / Downloads / Desktop / Documents" });
    if (!path) return;
    try { const r = await api.wsAddRoot(path.trim()); selectRoot(r); toast(`Opened ${r.name}`, "ok"); }
    catch (e: any) { toast(e.message, "danger"); }
  }
  async function removeRoot(r: WorkspaceRoot) {
    try {
      if (r.opened) {
        await api.wsRemoveRoot(r.path);                 // opened folder → drop from workspace_roots
      } else {                                          // detected project → hide locally
        try {
          const h: string[] = JSON.parse(localStorage.getItem("ws-hidden") || "[]");
          if (!h.includes(wsNorm(r.path))) { h.push(wsNorm(r.path)); localStorage.setItem("ws-hidden", JSON.stringify(h)); }
        } catch { /* ignore */ }
      }
      setRoots((rs) => rs.filter((x) => x.path !== r.path));
      setTabs((ts) => ts.filter((t) => !t.path.startsWith(r.path)));
      if (activeRoot?.path === r.path) setActiveRoot(roots.find((x) => x.path !== r.path) || null);
      toast(`Removed ${r.name}`, "ok");
    } catch (e: any) { toast(e.message, "danger"); }
  }
  async function renameRoot(root: WorkspaceRoot) {
    const name = await askInput(`Rename project "${root.name}"`, { initial: root.name, placeholder: "new folder name" });
    if (!name || name.trim() === root.name) return;
    try {
      const r = await api.wsRenameRoot(root.path, name.trim());
      const oldN = wsNorm(root.path), newN = wsNorm(r.path);
      // every path-keyed preference follows the rename (order, hidden, pins, last-open)
      for (const key of ["ws-order", "ws-hidden", "ws-pinned"]) {
        try {
          const a: string[] = JSON.parse(localStorage.getItem(key) || "[]");
          localStorage.setItem(key, JSON.stringify(a.map((x) => (x === oldN ? newN : x))));
        } catch { /* ignore */ }
      }
      if (wsNorm(localStorage.getItem("ws-root") || "") === oldN) localStorage.setItem("ws-root", r.path);
      setPinned((ps) => ps.map((x) => (x === oldN ? newN : x)));
      // open editor tabs keep working inside the renamed folder
      const oldP = root.path.replace(/\\/g, "/").toLowerCase();
      const remap = (p: string) => (p.replace(/\\/g, "/").toLowerCase().startsWith(oldP) ? r.path + p.slice(root.path.length) : p);
      setTabs((ts) => ts.map((t) => ({ ...t, path: remap(t.path) })));
      setActivePath((p) => (p ? remap(p) : p));
      const list = applyRootPrefs(await api.wsRoots());
      setRoots(list);
      if (activeRoot && wsNorm(activeRoot.path) === oldN)
        setActiveRoot(list.find((x) => wsNorm(x.path) === newN) || null);
      toast(`Renamed to ${r.name} — Claude's context moved with it (${r.migrated_sessions} session folder${r.migrated_sessions === 1 ? "" : "s"} migrated)`, "ok");
    } catch (e: any) { toast(`Rename failed: ${e.message}`, "danger"); }
  }
  function reorderRoots(fromPath: string, toPath: string) {
    setRoots((rs) => {
      const from = rs.findIndex((x) => x.path === fromPath);
      const to = rs.findIndex((x) => x.path === toPath);
      if (from < 0 || to < 0 || from === to) return rs;
      const next = rs.slice();
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      try { localStorage.setItem("ws-order", JSON.stringify(next.map((x) => wsNorm(x.path)))); } catch { /* ignore */ }
      return next;
    });
  }

  // Resizing used to setState on EVERY pointermove, so each mouse pixel re-rendered the whole
  // workspace (chat feed + Monaco + 3D view) — that was the drag lag. Now the drag writes the
  // width straight to the DOM once per animation frame and commits ONE React update at the end.
  // Pointer capture keeps events coming while the cursor is over the preview iframe / 3D canvas
  // (those swallow window-level pointer events, which made the divider feel stuck).
  function startResize(e: React.PointerEvent) {
    e.preventDefault();
    const bar = e.currentTarget as HTMLElement;
    const rect = splitRef.current!.getBoundingClientRect();
    const pane = editorPaneRef.current;
    try { bar.setPointerCapture(e.pointerId); } catch { /* older engines */ }
    setResizing(true);
    let w = editorW;
    let raf = 0;
    const paint = () => { raf = 0; if (pane) pane.style.width = `${w}px`; };
    const move = (ev: PointerEvent) => {
      const raw = rect.right - ev.clientX;
      // drag past the edge to collapse it away; otherwise a small floor so it can get properly
      // narrow (the old 320px floor is why it wouldn't go smaller)
      w = raw < 120 ? 0 : Math.max(160, Math.min(raw, rect.width - 220));
      if (!raf) raf = requestAnimationFrame(paint);
    };
    const up = (ev: PointerEvent) => {
      try { bar.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", up);
      bar.removeEventListener("lostpointercapture", up);
      if (raf) cancelAnimationFrame(raf);
      setResizing(false);
      setEditorW(w);
      localStorage.setItem("ws-editorW", String(w));
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", up);
    bar.addEventListener("lostpointercapture", up);
  }

  // double-click the divider: collapse the editor away / bring it back at a sane width
  function toggleEditorPane() {
    setEditorW((w) => {
      const next = w > 0 ? 0 : Math.min(580, Math.max(320, Math.round(window.innerWidth * 0.4)));
      localStorage.setItem("ws-editorW", String(next));
      return next;
    });
  }

  const activeTab = tabs.find((t) => t.path === activePath) || null;
  const fileOpen = tabs.length > 0;

  return (
    <div className="h-full flex flex-col bg-bg text-text text-sm">
      {ask && <InputModal {...ask} onClose={() => setAsk(null)} />}
      {menu && (() => {
        const e = menu.entry;
        const isRoot = !!menu.isRoot;
        const destDir = e.is_dir ? e.path : e.path.replace(/[\\/][^\\/]*$/, "");
        const items: { label: string; icon: any; on: () => void; danger?: boolean }[] = [
          { label: "Open in File Explorer", icon: ExternalLink, on: () => ctxReveal(e.path) },
          ...(e.is_dir ? [
            { label: "New File…", icon: FilePlus, on: () => newFileIn(e.path) },
            { label: "New Folder…", icon: FolderPlus, on: () => newFolderIn(e.path) },
          ] : []),
          ...(isRoot ? [] : [
            { label: "Copy", icon: Copy, on: () => ctxCopy(e) },
            { label: "Cut", icon: Scissors, on: () => ctxCut(e) },
          ]),
          ...(clip ? [{ label: `Paste "${clip.name}"`, icon: ClipboardPaste, on: () => ctxPaste(destDir) }] : []),
          { label: "Copy Path", icon: Copy, on: () => { navigator.clipboard?.writeText(e.path); toast("Path copied", "info"); } },
          ...(isRoot ? (() => {
            const root = roots.find((r) => wsNorm(r.path) === wsNorm(e.path));
            return [
              { label: "Open in new window", icon: AppWindow, on: () => detachWorkspace(e.path) },
              ...(root ? [{ label: pinned.includes(wsNorm(root.path)) ? "Unpin from quick list" : "Pin to quick list", icon: Pin, on: () => togglePin(root) }] : []),
              ...(root ? [{ label: "Rename project…", icon: Pencil, on: () => renameRoot(root) }] : []),
              ...(root ? [{ label: "Remove from workspace", icon: X, on: () => removeRoot(root), danger: true }] : []),
            ];
          })() : []),
          ...(isRoot ? [] : [
            { label: "Rename…", icon: Pencil, on: () => ctxRename(e) },
            { label: "Delete", icon: Trash2, on: () => ctxDelete(e), danger: true },
          ]),
        ];
        const left = Math.min(menu.x, window.innerWidth - 224);
        const top = Math.min(menu.y, window.innerHeight - (items.length * 34 + 16));
        return (
          <>
            <div className="fixed inset-0 z-[90]" onClick={() => setMenu(null)} onContextMenu={(ev) => { ev.preventDefault(); setMenu(null); }} />
            <div className="fixed z-[91] card p-1 w-52 shadow-card text-sm" style={{ left, top }}>
              {items.map((it, i) => {
                const Icon = it.icon;
                return (
                  <button key={i} className={cls("w-full text-left px-2 py-1.5 rounded flex items-center gap-2 hover:bg-panel2", it.danger && "text-danger hover:bg-danger/10")}
                    onClick={() => { setMenu(null); it.on(); }}>
                    <Icon size={14} /> {it.label}
                  </button>
                );
              })}
            </div>
          </>
        );
      })()}
      <UsageLimitsBar />
      <div className="flex-1 flex min-h-0">
        {/* activity bar */}
        <div className="w-11 shrink-0 bg-panel border-r border-line flex flex-col items-center py-2 gap-1 select-none">
          <button className={cls("p-2 rounded", showExplorer ? "text-brand bg-panel2" : "text-muted hover:text-text")} title="Toggle the file explorer" onClick={toggleExplorer}><FolderTree size={20} /></button>
          {/* Phases — the TodoWrite plan behind the "3/9" counter. The badge shows it without opening. */}
          <button className={cls("p-2 rounded relative", todoCount ? "text-brand hover:text-brand-600" : "text-muted hover:text-text")}
            title={todoCount ? `Build phases — ${todoCount.done}/${todoCount.total} done. Click to read them.` : "Build phases — the plan Claude is working through"}
            onClick={openTodos}>
            <ListChecks size={20} />
            {todoCount && (
              <span className="absolute -bottom-0.5 -right-0.5 px-1 rounded bg-brand-600 text-white text-[9px] leading-[13px] font-mono tabular-nums">
                {todoCount.done}/{todoCount.total}
              </span>
            )}
          </button>
          <button className="p-2 rounded text-muted hover:text-text" title="Prompt history — list of every prompt you sent (click to jump the feed)" onClick={openPrompts}><History size={20} /></button>
          <button className="p-2 rounded text-muted hover:text-text" title="Checkpoints — review & undo what Claude changed" onClick={openCheckpoints}><RotateCcw size={20} /></button>
          <button className="p-2 rounded text-muted hover:text-text" title="Skills — enable/disable Claude skills (game-dev, UI/UX…)" onClick={openSkills}><Wand2 size={20} /></button>
          <button className="p-2 rounded text-muted hover:text-text" title="Open a folder in the workspace" onClick={openFolder}><FolderOpen size={20} /></button>
          <button className="p-2 rounded text-muted hover:text-text" title="New project (created & opened here)" onClick={newProject}><FolderPlus size={20} /></button>
        </div>

        {/* explorer */}
        {showExplorer && (
        <div className="w-60 shrink-0 bg-panel/60 border-r border-line flex flex-col min-h-0">
          <div className="px-2 py-1.5 flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-wide text-muted">EXPLORER</span>
            <div className="flex items-center gap-0.5">
              <button className="p-1 rounded hover:bg-panel2 text-muted hover:text-text" title="New file" onClick={newFile}><FilePlus size={14} /></button>
              <button className="p-1 rounded hover:bg-panel2 text-muted hover:text-text" title="New folder" onClick={newFolder}><FolderPlus size={14} /></button>
              <button className="p-1 rounded hover:bg-panel2 text-muted hover:text-text" title="Refresh" onClick={() => setReloadKey((k) => k + 1)}><RefreshCw size={14} /></button>
              <button className="p-1 rounded hover:bg-panel2 text-muted hover:text-text disabled:opacity-40" title="Open this workspace in a new window"
                onClick={() => activeRoot && detachWorkspace(activeRoot.path)} disabled={!activeRoot}><AppWindow size={14} /></button>
            </div>
          </div>
          <div className="px-2 mb-1">
            <RootPicker roots={roots} active={activeRoot} onSelect={setActiveRoot} onRemove={removeRoot} onDetach={(r) => detachWorkspace(r.path)} onContext={(r, x, y) => openRootMenu(r, x, y)} onReorder={reorderRoots} pinned={pinned} onPin={togglePin} onNew={newProject} onOpen={openFolder} />
          </div>
          {/* pinned workspaces — one click to switch, no dropdown (★ a workspace in the picker to add it).
              Drag a row above/below another to reorder (persists in ws-order, same as the picker). */}
          {roots.some((r) => pinned.includes(wsNorm(r.path))) && (
            <div className="px-1 mb-1 space-y-0.5 shrink-0">
              {roots.filter((r) => pinned.includes(wsNorm(r.path))).map((r) => {
                const st = wsStatus(r.id);
                return (
                <button key={r.path} onClick={() => setActiveRoot(r)} title={r.path}
                  draggable
                  onDragStart={(e) => { setPinDrag(r.path); e.dataTransfer.effectAllowed = "move"; }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { e.preventDefault(); if (pinDrag && pinDrag !== r.path) reorderRoots(pinDrag, r.path); setPinDrag(null); }}
                  onDragEnd={() => setPinDrag(null)}
                  onContextMenu={(e) => { e.preventDefault(); openRootMenu(r, e.clientX, e.clientY); }}
                  className={cls("w-full flex items-center gap-1.5 px-2 py-1 rounded text-xs text-left",
                    activeRoot?.path === r.path ? "bg-brand/15 text-text" : "text-muted hover:bg-panel2 hover:text-text",
                    pinDrag === r.path && "opacity-50")}>
                  <Folder size={13} className="text-warn shrink-0" />
                  <span className="truncate flex-1 min-w-0">{r.name}</span>
                  {st === "working" ? <Loader2 size={12} className="animate-spin text-brand shrink-0" />
                    : st === "done" ? <Check size={12} className="text-ok shrink-0" />
                    : <span className="w-1.5 h-1.5 rounded-full bg-muted/30 shrink-0" title="idle" />}
                </button>
              ); })}
            </div>
          )}
          <button onClick={toggleTree} title="Show / hide the file tree"
            className="px-2 py-1 flex items-center gap-1 text-[10px] uppercase tracking-wide text-muted/70 hover:text-text shrink-0">
            {showTree ? <ChevronDown size={11} /> : <ChevronRight size={11} />} Files
          </button>
          {showTree && (
          <div className={cls("flex-1 min-h-0 overflow-auto px-1 pb-2 relative", wsDrag && "ring-2 ring-inset ring-brand/60 bg-brand/5")}
            onContextMenu={(e) => { if (e.target === e.currentTarget && activeRoot) { e.preventDefault(); openRootMenu(activeRoot, e.clientX, e.clientY); } }}
            onDragOver={activeRoot ? (e) => { e.preventDefault(); if (!wsDrag) setWsDrag(true); } : undefined}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setWsDrag(false); }}
            onDrop={activeRoot ? (e) => { e.preventDefault(); setWsDrag(false); importDrop(activeRoot.path, e.dataTransfer); } : undefined}>
            {wsDrag && <div className="pointer-events-none absolute inset-x-0 bottom-1 text-center text-[10px] text-brand font-medium z-10">drop to import into {activeRoot?.name}</div>}
            {rootEntries.map((e) => <TreeNode key={e.path} entry={e} depth={0} onOpen={openFile} activePath={activePath}
              onContext={(entry, x, y) => setMenu({ entry, x, y })} onDropImport={importDrop} nonce={reloadKey} />)}
            {rootEntries.length === 0 && <div className="text-xs text-muted px-2 py-3">empty</div>}
          </div>
          )}
        </div>
        )}

        {/* claude (middle) + file (right) split */}
        <div ref={splitRef} className="flex-1 flex min-w-0">
          {/* Claude conversation + chat */}
          <div className="flex-1 min-w-0 flex flex-col border-r border-line">
            <div className="h-8 shrink-0 bg-panel border-b border-line flex items-center gap-2 px-3 text-xs">
              <Sparkles size={13} className="text-brand" /> Claude Code
              {activeRoot && <ConversationControl root={activeRoot} mode={sessMode} setMode={setSessMode} />}
              {activeRoot?.id && <ModelBadge projectId={feedId} className="ml-1" />}
              {/* feedId (not activeRoot.id) so the working indicator tracks the SAME session the
                  feed renders — in Kimi mode they are different universes */}
              {activeRoot?.id && <WorkingPulse projectId={feedId} className="ml-2" />}
              {activeRoot && (
                <div className="ml-2 relative shrink-0 flex items-center">
                  <button className="pl-1.5 pr-1 h-5 rounded-l border border-r-0 border-line bg-panel2/60 text-[10px] font-mono text-muted hover:text-brand hover:border-brand/50 flex items-center gap-1"
                    title={`Open this project's app in Chrome. A running dev server is preferred, otherwise the newest built page.${servedUrl ? `\nLast: ${servedUrl}` : ""}`}
                    onClick={openInBrowser}>
                    {devBusy ? <Loader2 size={11} className="animate-spin" /> : <Globe size={11} />}
                    {servedUrl ? servedUrl.replace(/^https?:\/\//, "").replace(/\/$/, "") : "localhost"}
                  </button>
                  <button className="px-1 h-5 rounded-r border border-line bg-panel2/60 text-muted hover:text-brand hover:border-brand/50"
                    title="Other pages in this project" onClick={() => setEntryMenu((v) => !v)}>
                    <ChevronDown size={10} />
                  </button>
                  {entryMenu && (
                    <>
                      <div className="fixed inset-0 z-[60]" onClick={() => setEntryMenu(false)} />
                      <div className="absolute top-full left-0 mt-1 z-[61] card p-1 w-[26rem] max-h-80 overflow-auto shadow-card">
                        <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-muted">
                          Pages in {activeRoot.name}
                        </div>
                        {!entries.length && <div className="px-2 py-2 text-xs text-muted">No page found in this project.</div>}
                        {entries.map((e, i) => (
                          <button key={e.path} onClick={() => openEntry(e)}
                            className="w-full text-left px-2 py-1.5 rounded hover:bg-panel2 flex items-center gap-2">
                            <span className={cls("w-1.5 h-1.5 rounded-full shrink-0",
                              e.dev?.url ? "bg-ok" : e.stale ? "bg-warn" : "bg-muted/40")} />
                            <span className="min-w-0 flex-1">
                              <span className="text-xs font-mono truncate block">{e.rel}</span>
                              <span className="text-[10px] text-muted">
                                {e.dev?.url ? `live dev server · ${e.dev.url.replace(/^https?:\/\//, "")}`
                                  : `${e.built ? "built" : "page"} · ${timeAgo(e.mtime)}${e.stale ? " · older than your code" : ""}`}
                              </span>
                            </span>
                            {i === 0 && <span className="text-[9px] text-brand shrink-0">default</span>}
                          </button>
                        ))}
                        {entries.some((e) => e.dev?.script && !e.dev?.url) && <div className="h-px bg-line my-1" />}
                        {entries.filter((e) => e.dev?.script && !e.dev?.url).map((e) => (
                          <button key={`dev-${e.project}`} onClick={() => startDev(e)}
                            className="w-full text-left px-2 py-1.5 rounded hover:bg-panel2 flex items-center gap-2 text-xs">
                            <Play size={11} className="text-ok shrink-0" />
                            Start dev server — <span className="font-mono">npm run {e.dev.script}</span> in {e.project_name}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}
              {activeRoot?.id && <SpeedMeter projectId={feedId} className="ml-auto" />}
              {activeRoot?.id && <ContextMeter projectId={feedId} className="ml-1" onCompact={compactNow} refreshSignal={ctxNonce} />}
            </div>
            {activeRoot
              ? <SessionFeed id={feedId} rootPath={activeRoot?.path || ""} active fast onAnswer={answerQuestion} font={wsFont}
                  session={sessMode.type === "session" ? sessMode.id : ""} fresh={sessMode.type === "new"} />
              : <div className="flex-1 flex items-center justify-center text-muted">pick a project</div>}
            {activeRoot && <ChatComposer projectId={activeRoot.id} rootPath={activeRoot.path} rootName={activeRoot.name} variant="panel"
              session={sessMode.type === "session" ? sessMode.id : ""} newSession={sessMode.type === "new"}
              onSent={() => setSessMode({ type: "live" })} onClear={() => setSessMode({ type: "new" })} />}
          </div>

          {/* resizer + file editor */}
          {fileOpen && (
            <>
              {/* wider grab strip (the 4px one was fiddly to catch) — the visible line stays thin */}
              <div className="w-2 -mx-0.5 shrink-0 cursor-col-resize flex justify-center group z-10 touch-none"
                onPointerDown={startResize} onDoubleClick={toggleEditorPane}
                title="Drag to resize · drag past the edge to hide · double-click to collapse/restore">
                <div className={cls("w-1 h-full transition-colors", resizing ? "bg-brand" : "bg-line group-hover:bg-brand")} />
              </div>
              {/* while dragging, this overlay stops the preview iframe / 3D canvas from eating the
                  pointer and kills text selection, so the divider tracks the cursor smoothly */}
              {resizing && <div className="fixed inset-0 z-[999] cursor-col-resize select-none" />}
              {/* width 0 collapses it (NOT display:none — the pane must stay laid out so dragging
                  the divider back out reveals it live instead of only on release) */}
              <div ref={editorPaneRef} className="shrink-0 flex flex-col min-w-0 overflow-hidden"
                style={{ width: editorW }}>
                <div className="h-8 shrink-0 bg-panel border-b border-line flex items-stretch">
                  {/* only the TABS scroll — Save / Close all stay pinned on the right, so they
                      never scroll out of reach when many files are open */}
                  <div className="flex items-stretch overflow-x-auto no-scrollbar flex-1 min-w-0">
                    {tabs.map((t) => (
                      <div key={t.path}
                        className={cls("group flex items-center gap-1.5 px-3 border-r border-line cursor-pointer text-xs whitespace-nowrap",
                          activePath === t.path ? "bg-bg text-text" : "bg-panel text-muted hover:text-text")}
                        onClick={() => setActivePath(t.path)}>
                        {t.kind === "image" ? <ImageIcon size={12} /> : t.kind === "model" ? <Box size={12} /> : t.kind === "todos" ? <ListChecks size={12} /> : t.kind === "prompts" ? <History size={12} /> : t.kind === "checkpoints" ? <RotateCcw size={12} /> : t.kind === "skills" ? <Wand2 size={12} /> : <FileIcon size={12} />}
                        {t.name}{t.dirty && <span className="text-warn">●</span>}
                        {t.diskChanged && <span className="text-accent" title="changed on disk">↻</span>}
                        <button className="opacity-0 group-hover:opacity-100 hover:text-danger" onClick={(e) => { e.stopPropagation(); closeTab(t.path); }}><X size={12} /></button>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center shrink-0 border-l border-line bg-panel">
                    {activeTab?.previewable && (
                      <>
                        <button className={cls("px-2.5 text-xs flex items-center gap-1", previewOn[activeTab.path] ? "text-brand" : "text-muted hover:text-text")}
                          title={previewOn[activeTab.path] ? "Show the source" : "Render this page (served over http, so ES modules and relative files work)"}
                          onClick={() => setPreviewOn((m) => ({ ...m, [activeTab.path]: !m[activeTab.path] }))}>
                          {previewOn[activeTab.path] ? <><Code2 size={13} /> Code</> : <><Eye size={13} /> Preview</>}
                        </button>
                        {previewOn[activeTab.path] && (
                          <button className="px-2 text-xs text-muted hover:text-text border-l border-line" title="Reload the preview"
                            onClick={() => setPreviewNonce((n) => n + 1)}><RefreshCw size={13} /></button>
                        )}
                      </>
                    )}
                    {activeTab?.kind === "text" && (
                      <button className="px-3 text-xs text-muted hover:text-text flex items-center gap-1"
                        onClick={() => saveTab(activeTab.path)} title="Save (Ctrl+S)"><Save size={13} /> Save</button>
                    )}
                    {tabs.length > 1 && (
                      <button className="px-2.5 text-xs text-muted hover:text-danger flex items-center gap-1 border-l border-line"
                        onClick={closeAll} title="Close all open files"><X size={13} /> Close all</button>
                    )}
                  </div>
                </div>
                <div className="flex-1 min-h-0 bg-bg flex flex-col">
                  {activeTab?.diskChanged && (
                    <div className="shrink-0 bg-warn/15 border-b border-warn/40 text-xs px-3 py-1 flex items-center gap-2">
                      <span className="text-warn">Changed on disk (e.g. saved in VS Code).</span>
                      <button className="underline hover:text-text" onClick={() => reloadFromDisk(activeTab.path)}>Reload from disk</button>
                      <span className="text-muted/60">· or keep editing to overwrite on save</span>
                    </div>
                  )}
                  <div className="flex-1 min-h-0">
                  {!activeTab ? null
                    /* preview wins over every kind — a too-large HTML has no editor to fall back
                       to, and serving it over http never needed to read the file in the first place */
                    : activeTab.previewable && previewOn[activeTab.path] ? (
                      <HtmlPreview path={activeTab.path} nonce={previewNonce} />
                    ) : activeTab.kind === "prompts" ? (
                      activeRoot ? <PromptHistory root={activeRoot} /> : null
                    ) : activeTab.kind === "checkpoints" ? (
                      activeRoot ? <CheckpointsPanel root={activeRoot} /> : null
                    ) : activeTab.kind === "skills" ? (
                      activeRoot ? <SkillsPanel root={activeRoot} /> : null
                    ) : activeTab.kind === "todos" ? (
                      <TodosPanel projectId={feedId} />
                    ) : activeTab.kind === "model" ? (
                      <div className="h-full p-3">
                        {/* .obj/.stl/.ply aren't glTF — serve them through the converter endpoint */}
                        <ModelViewer src={activeTab.convert ? api.wsModel(activeTab.path) : api.wsRaw(activeTab.path)} className="h-full w-full" />
                      </div>
                    ) : activeTab.kind === "image" ? (
                      <div className="h-full overflow-auto flex items-center justify-center p-4"
                        style={{ backgroundImage: "repeating-conic-gradient(#1a1e2b 0% 25%, #13161f 0% 50%)", backgroundSize: "24px 24px" }}>
                        <img src={api.wsRaw(activeTab.path)} className="max-w-full max-h-full object-contain" />
                      </div>
                    ) : activeTab.kind === "text" ? (
                      <CodeEditor value={activeTab.text}
                        ext={activeTab.name.includes(".") ? activeTab.name.split(".").pop() : ""}
                        onChange={(v) => setTabText(activeTab.path, v)}
                        onSave={() => saveTab(activeTab.path)} />
                    ) : (
                      <div className="h-full flex items-center justify-center text-muted text-sm">
                        {activeTab.kind === "toobig" ? "File too large to open here." : "Binary file — not shown."}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// The standing build plan (Claude Code's TodoWrite). The feed renders it once as it happens and
// then it scrolls away, so a long job's "3/9" had nothing behind it. This is the copy you can
// come back to. Polls only while the tab is visible.
function TodosPanel({ projectId }: { projectId: string }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.missionTodos>> | null>(null);
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    const stop = pollWhileVisible(() => api.missionTodos(projectId)
      .then((r) => { if (alive) setData(r); }).catch(() => {}), 5000);
    return () => { alive = false; stop(); };
  }, [projectId]);

  if (!data) return <div className="p-4 text-xs text-muted">Reading the session…</div>;
  if (!data.todos.length) return (
    <div className="p-6 text-sm text-muted max-w-lg">
      <div className="font-medium text-text mb-1">No build phases yet</div>
      Claude writes a phase list when it plans a job with several steps. It appears here the moment
      it does, and updates as each phase completes.
    </div>
  );
  const pct = data.total ? Math.round((100 * data.done) / data.total) : 0;
  const secs = data.ts ? Date.parse(data.ts) / 1000 : NaN;
  const ic = (s: string) => (s === "completed" ? "✓" : s === "in_progress" ? "◐" : "○");
  const col = (s: string) => (s === "completed" ? "text-ok" : s === "in_progress" ? "text-brand" : "text-muted");
  return (
    <div className="h-full overflow-auto p-4">
      <div className="flex items-center gap-2 mb-3">
        <span className="text-sm font-semibold">Build phases</span>
        <span className="font-mono text-xs text-muted tabular-nums">{data.done}/{data.total}</span>
        <div className="h-1.5 w-40 rounded bg-panel2 overflow-hidden shrink-0">
          <div className="h-full bg-brand-600 transition-all" style={{ width: `${pct}%` }} />
        </div>
        {Number.isFinite(secs) && <span className="text-[10px] text-muted/70 ml-auto">updated {timeAgo(secs)}</span>}
      </div>
      <ol className="space-y-1.5">
        {data.todos.map((t, i) => (
          <li key={i} className={cls("flex gap-2 text-sm rounded px-2 py-1.5",
            t.status === "in_progress" ? "bg-brand/10 border border-brand/30" : "border border-transparent")}>
            <span className={cls("select-none shrink-0 font-mono", col(t.status))}>{ic(t.status)}</span>
            <span className="text-[10px] text-muted/60 font-mono shrink-0 pt-0.5 tabular-nums">{i + 1}</span>
            <span className={cls("min-w-0", col(t.status), t.status === "completed" && "line-through opacity-70")}>
              {t.status === "in_progress" && t.active_form ? t.active_form : t.content}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

// Rendered HTML beside the source. Served over http (never file://) so import maps, ES modules and
// relative assets resolve exactly as they will when the page ships.
function HtmlPreview({ path, nonce }: { path: string; nonce: number }) {
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    setErr("");
    api.wsPreviewUrl(path)
      .then((r) => { if (alive) setUrl(`${r.url}${r.url.includes("?") ? "&" : "?"}_=${nonce}`); })
      .catch((e: any) => { if (alive) setErr(e?.message || "could not serve this folder"); });
    return () => { alive = false; };
  }, [path, nonce]);
  if (err) return <div className="p-4 text-sm text-danger">Preview failed: {err}</div>;
  if (!url) return <div className="p-4 text-xs text-muted">Starting the preview server…</div>;
  return <iframe src={url} title="preview" className="w-full h-full border-0 bg-white" />;
}

function TreeNode({ entry, depth, onOpen, activePath, onContext, onDropImport, nonce }: {
  entry: TreeEntry; depth: number; onOpen: (e: TreeEntry) => void; activePath: string | null;
  onContext: (entry: TreeEntry, x: number, y: number) => void;
  onDropImport: (destDir: string, dt: DataTransfer) => void;
  nonce: number;
}) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<TreeEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  async function loadChildren() {
    setLoading(true);
    try { setChildren((await api.wsTree(entry.path)).entries); } catch { setChildren([]); } finally { setLoading(false); }
  }
  async function toggle() {
    if (!entry.is_dir) { onOpen(entry); return; }
    const next = !open; setOpen(next);
    if (next && children === null) await loadChildren();
  }
  // re-fetch an open folder's children when the tree changes (rename/delete/paste/drop)
  useEffect(() => {
    if (open && entry.is_dir && children !== null) loadChildren();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);
  return (
    <div>
      <div className={cls("flex items-center gap-1 py-[2px] rounded cursor-pointer hover:bg-panel2",
          activePath === entry.path && "bg-panel2", entry.skip && "opacity-60",
          dragOver && "ring-1 ring-brand bg-brand/10")}
        style={{ paddingLeft: depth * 12 + 4 }} onClick={toggle} title={entry.name}
        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onContext(entry, e.clientX, e.clientY); }}
        onDragOver={entry.is_dir ? (e) => { e.preventDefault(); e.stopPropagation(); setDragOver(true); } : undefined}
        onDragLeave={entry.is_dir ? () => setDragOver(false) : undefined}
        onDrop={entry.is_dir ? (e) => { e.preventDefault(); e.stopPropagation(); setDragOver(false); onDropImport(entry.path, e.dataTransfer); } : undefined}>
        {entry.is_dir ? (open ? <ChevronDown size={13} className="shrink-0 text-muted" /> : <ChevronRight size={13} className="shrink-0 text-muted" />) : <span className="w-[13px] shrink-0" />}
        {entry.is_dir ? (open ? <FolderOpen size={14} className="shrink-0 text-warn" /> : <Folder size={14} className="shrink-0 text-warn" />) : <FileIcon size={14} className="shrink-0 text-muted" />}
        <span className="truncate text-[13px]">{entry.name}</span>
      </div>
      {open && entry.is_dir && (
        <div>
          {loading && <div className="text-[11px] text-muted" style={{ paddingLeft: (depth + 1) * 12 + 18 }}>…</div>}
          {children?.map((c) => <TreeNode key={c.path} entry={c} depth={depth + 1} onOpen={onOpen} activePath={activePath}
            onContext={onContext} onDropImport={onDropImport} nonce={nonce} />)}
        </div>
      )}
    </div>
  );
}

// Keep only genuine user prompts — drop tool results, slash-command wrappers, and
// system/harness injections (task-notifications, reminders, caveats) that also land
// in the transcript as "user" rows.
function isRealPrompt(text: string): boolean {
  const s = (text || "").trim();
  if (!s) return false;
  if (/^<(task-notification|system-reminder|local-command|command-name|command-message|command-args)/i.test(s)) return false;
  if (s.includes("<task-notification>") || s.includes("tool-use-id") || s.includes("</command-")) return false;
  if (s.startsWith("Caveat:") || /^\[SYSTEM/i.test(s)) return false;
  return true;
}

// Table-of-contents of every prompt you sent in this session (summarized).
// Click one to scroll the Claude feed (middle pane) to that exchange + its result.
interface PromptItem { key: string; text: string; ts: string; n: number; answer: string; btw?: boolean }

function PromptHistory({ root }: { root: WorkspaceRoot }) {
  const [prompts, setPrompts] = useState<PromptItem[]>([]);
  // a /btw already sent but not yet picked up by the hook — listed at once, so a side-note is
  // never invisible between the moment you send it and the moment Claude reaches a tool boundary
  const [btwPending, setBtwPending] = useState("");
  const [showAnswers, setShowAnswers] = useState(() => localStorage.getItem("ph-answers") === "1");
  const jumpToPrompt = useStore((s) => s.jumpToPrompt);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!root.id) { setPrompts([]); return; }
    let alive = true;
    const load = () => api.missionFeed(root.id, 2000, "", "user,text").then((r) => {
      if (!alive) return;
      setBtwPending((r.btw_pending || "").trim());
      const lines = r.lines || [];
      const items: PromptItem[] = [];
      let n = 0;
      for (let i = 0; i < lines.length; i++) {
        const e = lines[i];
        if (e.kind !== "user" || !isRealPrompt(e.text || "")) continue;
        if (e.btw) { items.push({ key: `btw-${i}`, text: e.text || "", ts: e.ts, n, answer: "", btw: true }); continue; }
        n++;
        let answer = "";
        for (let j = i + 1; j < lines.length; j++) {        // my reply = the LAST assistant text
          const a = lines[j];                               // before the next prompt (the final summary)
          if (a.kind === "user" && isRealPrompt(a.text || "")) break;
          if (a.kind === "text" && (a.text || "").trim()) answer = a.text || "";
        }
        items.push({ key: `p-${i}`, text: e.text || "", ts: e.ts, n, answer });
      }
      setPrompts(items);
    }).catch(() => {});
    load();
    const iv = window.setInterval(() => { if (!document.hidden) load(); }, 5000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [root.id]);

  function toggleAnswers() {
    setShowAnswers((v) => { const n = !v; localStorage.setItem("ph-answers", n ? "1" : "0"); return n; });
  }
  const summarize = (t: string, max = 170) => {
    const s = t.replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max) + "…" : s;
  };
  const latest = prompts[prompts.length - 1];

  return (
    <div className="h-full flex flex-col bg-bg">
      <div className="shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-line text-xs bg-panel">
        <History size={13} className="text-brand" />
        <span className="font-semibold">Your prompts</span>
        <span className="text-muted">· {prompts.length}</span>
        <button className={cls("ml-auto chip hover:text-text", showAnswers && "border-brand text-brand")}
          onClick={toggleAnswers} title="Show a summary of my answer under each prompt">
          {showAnswers ? "Answers: on" : "Show answers"}
        </button>
        {latest && (
          <button className="chip hover:border-brand hover:text-brand"
            onClick={() => jumpToPrompt(root.id, "u:" + latest.text.slice(0, 120))} title="Jump to your latest prompt">
            ↓ latest
          </button>
        )}
      </div>
      <div ref={listRef} className="flex-1 min-h-0 overflow-auto p-2 space-y-1">
        {btwPending && (
          <div className="rounded-md border border-warn/50 bg-warn/10 px-2 py-1.5">
            <div className="flex items-center gap-2 text-[10px] text-warn">
              <span>↪ side-note</span>
              <span className="ml-auto">waiting — goes in at the next tool step</span>
            </div>
            <div className="text-text/85 text-[12px] mt-0.5 leading-snug whitespace-pre-wrap">{btwPending}</div>
          </div>
        )}
        {prompts.length === 0 && !btwPending && <div className="text-muted/60 text-xs px-1 py-3">No prompts in this session yet.</div>}
        {prompts.map((p) => p.btw ? (
          // a side-note: not a prompt of its own, so it carries no number and no answer
          <div key={p.key} className="rounded-md border border-accent/40 bg-accent/5 px-2 py-1.5">
            <div className="flex items-center gap-2 text-[10px] text-accent/90">
              <span>↪ side-note</span><span className="font-mono text-muted">{p.ts}</span>
              <span className="ml-auto text-muted/70">delivered</span>
            </div>
            <div className="text-text/85 text-[12px] mt-0.5 leading-snug">{summarize(p.text, 200)}</div>
          </div>
        ) : (
          <div key={p.key} className="group rounded-md border border-line bg-panel/40 hover:border-warn/50 transition-colors overflow-hidden">
            {/* your prompt — click to jump to it (gold) */}
            <button onClick={() => jumpToPrompt(root.id, "u:" + p.text.slice(0, 120))}
              className="w-full text-left px-2 py-1.5 hover:bg-panel2">
              <div className="flex items-center gap-2 text-[10px] text-muted">
                <span className="font-mono text-warn">#{p.n}</span>
                <span className="font-mono">{p.ts}</span>
                <span className="ml-auto opacity-0 group-hover:opacity-100 text-warn">→ your prompt</span>
              </div>
              <div className="text-text/90 text-[13px] mt-0.5 leading-snug">{summarize(p.text)}</div>
            </button>
            {/* my answer — click to jump to it (blue line) */}
            {showAnswers && (p.answer ? (
              <button onClick={() => jumpToPrompt(root.id, "a:" + p.answer.slice(0, 120))}
                className="w-full text-left px-2 py-1.5 border-t border-line border-l-2 border-l-brand/60 hover:bg-panel2">
                <div className="flex items-center gap-2 text-[10px] text-muted">
                  <span className="text-brand font-medium">↳ my answer</span>
                  <span className="ml-auto opacity-0 group-hover:opacity-100 text-brand">→ jump</span>
                </div>
                <div className="text-muted text-[12px] mt-0.5 leading-snug">{summarize(p.answer, 200)}</div>
              </button>
            ) : (
              <div className="px-2 py-1.5 border-t border-line border-l-2 border-l-brand/30 text-[12px] text-muted/60 italic">↳ no text reply captured</div>
            ))}
          </div>
        ))}
      </div>
      <div className="shrink-0 px-2 py-1 border-t border-line text-[10px] text-muted/70">
        Click a prompt to scroll the Claude feed to that point.
      </div>
    </div>
  );
}

// Project / folder picker with a per-folder remove button (for folders you opened).
function RootPicker({ roots, active, onSelect, onRemove, onDetach, onContext, onReorder, pinned, onPin, onNew, onOpen }: {
  roots: WorkspaceRoot[]; active: WorkspaceRoot | null;
  onSelect: (r: WorkspaceRoot) => void; onRemove: (r: WorkspaceRoot) => void;
  onDetach: (r: WorkspaceRoot) => void;
  onContext: (r: WorkspaceRoot, x: number, y: number) => void;
  onReorder: (fromPath: string, toPath: string) => void;
  pinned: string[]; onPin: (r: WorkspaceRoot) => void;
  onNew: () => void; onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [dragPath, setDragPath] = useState<string | null>(null);
  return (
    <div className="relative">
      <button className="input !py-1 text-xs flex items-center gap-1.5 w-full text-left" onClick={() => setOpen((v) => !v)}
        onContextMenu={(e) => { e.preventDefault(); if (active) onContext(active, e.clientX, e.clientY); }}>
        <Folder size={13} className="text-warn shrink-0" />
        <span className="truncate flex-1 min-w-0" title={active?.name || ""}>{active?.name || "pick a project"}</span>
        <ChevronDown size={13} className="text-muted shrink-0" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full left-0 w-72 max-w-[80vw] mt-1 z-50 card p-1 shadow-card">
            <div className="max-h-64 overflow-auto">
            {roots.length === 0 && <div className="px-2 py-2 text-muted/60 text-xs">no workspaces yet — open or create one below ↓</div>}
            {roots.map((r) => (
              <div key={r.path} draggable
                onDragStart={(e) => { setDragPath(r.path); e.dataTransfer.effectAllowed = "move"; }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); if (dragPath && dragPath !== r.path) onReorder(dragPath, r.path); setDragPath(null); }}
                onDragEnd={() => setDragPath(null)}
                className={cls("group flex items-center gap-1 px-1.5 py-1.5 rounded text-xs cursor-pointer hover:bg-panel2",
                  active?.path === r.path && "bg-panel2 text-text", dragPath === r.path && "opacity-50")}
                onClick={() => { onSelect(r); setOpen(false); }} title={r.path}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onContext(r, e.clientX, e.clientY); setOpen(false); }}>
                <GripVertical size={12} className="text-muted/50 shrink-0 cursor-grab" />
                {r.opened ? <FolderOpen size={13} className="text-warn shrink-0" /> : <Folder size={13} className="text-warn shrink-0" />}
                <span className="truncate flex-1 min-w-0" title={r.name}>{r.name}</span>
                <button className={cls("p-0.5 rounded shrink-0 hover:bg-brand/10",
                    pinned.includes(wsNorm(r.path)) ? "text-brand" : "opacity-0 group-hover:opacity-100 text-muted hover:text-brand")}
                  title={pinned.includes(wsNorm(r.path)) ? "Unpin from the quick list" : "Pin to the quick-switch list"}
                  onClick={(e) => { e.stopPropagation(); onPin(r); }}><Pin size={12} /></button>
                <button className="p-0.5 rounded text-muted hover:text-brand hover:bg-brand/10 shrink-0"
                  title={`Open "${r.name}" in a new window`}
                  onClick={(e) => { e.stopPropagation(); onDetach(r); setOpen(false); }}><AppWindow size={13} /></button>
                <button className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-muted hover:text-danger hover:bg-danger/10 shrink-0"
                  title="Remove from the workspace list"
                  onClick={(e) => { e.stopPropagation(); onRemove(r); setOpen(false); }}><X size={12} /></button>
              </div>
            ))}
            </div>
            {/* always-visible actions to add a workspace (folder switcher = the natural place to look) */}
            <div className="mt-1 pt-1 border-t border-line flex flex-col gap-0.5">
              <button className="w-full text-left px-1.5 py-1.5 rounded hover:bg-panel2 flex items-center gap-2 text-xs text-brand font-medium"
                onClick={() => { setOpen(false); onOpen(); }}>
                <FolderOpen size={13} className="shrink-0" /> Open folder…
                <span className="text-muted/60 font-normal ml-auto">add existing</span>
              </button>
              <button className="w-full text-left px-1.5 py-1.5 rounded hover:bg-panel2 flex items-center gap-2 text-xs text-brand font-medium"
                onClick={() => { setOpen(false); onNew(); }}>
                <FolderPlus size={13} className="shrink-0" /> New workspace…
                <span className="text-muted/60 font-normal ml-auto">create new</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// In-app text prompt (replaces window.prompt, which Electron doesn't support).
function InputModal({ title, placeholder, initial, resolve, onClose }: {
  title: string; placeholder?: string; initial: string; resolve: (v: string | null) => void; onClose: () => void;
}) {
  const [v, setV] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  function done(val: string | null) { resolve(val); onClose(); }
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50" onMouseDown={() => done(null)}>
      <div className="card p-4 w-[440px] max-w-[92vw]" onMouseDown={(e) => e.stopPropagation()}>
        <div className="font-semibold mb-2">{title}</div>
        <input ref={ref} className="input" placeholder={placeholder} value={v}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); done(v.trim() || null); }
            else if (e.key === "Escape") { e.preventDefault(); done(null); }
          }} />
        <div className="flex justify-end gap-2 mt-3">
          <button className="btn" onMouseDown={(e) => { e.preventDefault(); done(null); }}>Cancel</button>
          <button className="btn-primary" onMouseDown={(e) => { e.preventDefault(); done(v.trim() || null); }}>OK</button>
        </div>
      </div>
    </div>
  );
}

// Switch conversations: start a fresh one (Clear) or reopen a previous one. Past
// conversations stay saved on disk — selecting one shows it and continues it.
function ConversationControl({ root, mode, setMode }: {
  root: WorkspaceRoot; mode: SessMode; setMode: (m: SessMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  useEffect(() => {
    if (!open || !root.id) return;
    api.missionSessions(root.id).then((r) => setSessions(r.sessions)).catch(() => {});
  }, [open, root.id]);
  const label = mode.type === "new" ? "New conversation" : mode.type === "session" ? "Past conversation" : root.name || "Latest";
  return (
    <div className="relative">
      <button className="chip hover:text-text inline-flex items-center gap-1 max-w-[200px]" onClick={() => setOpen((v) => !v)} title="Conversations — clear to start fresh, or reopen a previous one">
        <MessageSquare size={11} className="shrink-0" /> <span className="truncate">{label}</span> <ChevronDown size={10} className="shrink-0" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full left-0 mt-1 z-50 card p-1 w-80 max-h-80 overflow-auto shadow-card text-xs">
            <button className="w-full text-left px-2 py-1.5 rounded hover:bg-panel2 flex items-center gap-2 text-brand font-medium"
              onClick={() => { setMode({ type: "new" }); setOpen(false); }}>
              <Plus size={13} /> New conversation <span className="text-muted/60 font-normal">(clear &amp; start fresh)</span>
            </button>
            <button className="w-full text-left px-2 py-1.5 rounded hover:bg-panel2 flex items-center gap-2"
              onClick={() => { setMode({ type: "live" }); setOpen(false); }}>
              <Sparkles size={12} className="text-brand" /> Latest (live)
            </button>
            <div className="px-2 py-1 mt-0.5 text-[10px] text-muted uppercase tracking-wide border-t border-line">Saved conversations</div>
            {sessions.map((s) => (
              <button key={s.id} className={cls("w-full text-left px-2 py-1.5 rounded hover:bg-panel2", mode.type === "session" && mode.id === s.id && "bg-panel2 ring-1 ring-brand/40")}
                onClick={() => { setMode({ type: "session", id: s.id }); setOpen(false); }}>
                <div className="truncate text-text/90">{s.title}</div>
                <div className="text-[10px] text-muted">{timeAgo(s.ts)}{s.active ? " · current" : ""}</div>
              </button>
            ))}
            {sessions.length === 0 && <div className="px-2 py-2 text-muted/60">no saved conversations yet</div>}
          </div>
        </>
      )}
    </div>
  );
}

// Enable/disable Claude Code skills (game-dev, UI/UX, etc.). Personal skills work in
// every project; toggling writes ~/.claude/settings.json skillOverrides, applied on
// your next message.
function SkillsPanel({ root }: { root: WorkspaceRoot }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useStore((s) => s.toast);
  const load = () => api.skillsList(root.id).then((r) => setSkills(r.skills)).catch(() => {}).finally(() => setLoading(false));
  useEffect(() => { setLoading(true); load(); /* eslint-disable-next-line */ }, [root.id]);

  async function toggle(sk: Skill) {
    setBusy(sk.id);
    try {
      const r = await api.skillToggle(sk.id, !sk.enabled);
      setSkills((ss) => ss.map((x) => (x.id === sk.id ? { ...x, enabled: r.enabled, state: r.state } : x)));
      toast(`${sk.name} ${r.enabled ? "enabled" : "disabled"}`, "ok");
    } catch (e: any) { toast(e.message, "danger"); } finally { setBusy(null); }
  }
  const summarize = (t: string) => { const s = (t || "").replace(/\s+/g, " ").trim(); return s.length > 200 ? s.slice(0, 200) + "…" : s; };

  return (
    <div className="h-full flex flex-col bg-bg">
      <div className="shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-line text-xs bg-panel">
        <Wand2 size={13} className="text-brand" />
        <span className="font-semibold">Skills</span>
        <span className="text-muted">· {skills.length}</span>
        <button className="ml-auto chip hover:text-text" onClick={() => { setLoading(true); load(); }} title="Refresh"><RefreshCw size={11} /></button>
      </div>
      <div className="flex-1 min-h-0 overflow-auto p-2 space-y-1.5">
        {loading ? (
          <div className="text-muted text-xs px-1 py-3">loading…</div>
        ) : skills.length === 0 ? (
          <div className="text-muted/60 text-xs px-1 py-3 leading-relaxed">
            No skills installed. Add them under <span className="font-mono text-text">~/.claude/skills/&lt;name&gt;/SKILL.md</span> and they'll appear here, usable in every project.
          </div>
        ) : (
          skills.map((sk) => (
            <div key={sk.id} className={cls("rounded-md border p-2.5", sk.enabled ? "border-line bg-panel/40" : "border-line bg-panel2/30")}>
              <div className="flex items-center gap-2">
                <Wand2 size={13} className={cls("shrink-0", sk.enabled ? "text-brand" : "text-muted/60")} />
                <span className={cls("font-medium text-[13px] truncate", !sk.enabled && "text-muted")}>{sk.name}</span>
                {sk.category && <span className="chip text-[9px] shrink-0">{sk.category}</span>}
                <span className="chip text-[9px] shrink-0">{sk.scope}</span>
                <button className="ml-auto shrink-0 disabled:opacity-50" disabled={busy === sk.id}
                  onClick={() => toggle(sk)} title={sk.enabled ? "Disable" : "Enable"}>
                  <span className={cls("flex items-center h-5 w-9 rounded-full transition-colors px-0.5", sk.enabled ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                    <span className="h-4 w-4 rounded-full bg-white shadow" />
                  </span>
                </button>
              </div>
              <div className={cls("text-[11px] mt-1 leading-snug", sk.enabled ? "text-muted" : "text-muted/50")}>{summarize(sk.description)}</div>
              {(sk.created || sk.updated) && (
                <div className="text-[10px] text-muted/50 mt-1 flex items-center gap-2 flex-wrap">
                  {sk.created && <span title="When this skill was created">added {sk.created}</span>}
                  {sk.updated && sk.updated !== (sk.created || "").slice(0, 10) && <span title="Last edited">· updated {sk.updated}</span>}
                </div>
              )}
            </div>
          ))
        )}
      </div>
      <div className="shrink-0 px-2 py-1 border-t border-line text-[10px] text-muted/70">
        New skills arrive <span className="text-muted">off</span> — enable the ones you want. Applies to your next message, every project. Newest added first.
      </div>
    </div>
  );
}

// Review & revert AI edits — snapshots are taken before each turn you send from the
// Studio (and on demand). Expand one to see what changed; Restore rolls files back.
function CheckpointsPanel({ root }: { root: WorkspaceRoot }) {
  const [list, setList] = useState<Checkpoint[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, CheckpointChange[]>>({});
  const [busy, setBusy] = useState(false);
  const toast = useStore((s) => s.toast);

  const load = () => api.ckptList(root.id).then((r) => setList(r.checkpoints)).catch(() => {});
  useEffect(() => { if (root.id) load(); /* eslint-disable-next-line */ }, [root.id]);

  async function snapshot() {
    setBusy(true);
    try {
      const r = await api.ckptCreate(root.id, "manual snapshot");
      if (r.ok) { toast(`Checkpoint saved · ${r.file_count} files`, "ok"); load(); }
      else toast(r.error || "snapshot failed", "danger");
    } catch (e: any) { toast(e.message, "danger"); } finally { setBusy(false); }
  }
  async function toggle(cid: string) {
    if (openId === cid) { setOpenId(null); return; }
    setOpenId(cid);
    if (!diffs[cid]) {
      const r = await api.ckptDiff(root.id, cid).catch(() => null);
      if (r?.ok) setDiffs((d) => ({ ...d, [cid]: r.changes }));
    }
  }
  async function restore(cid: string) {
    if (!window.confirm("Restore project files to this checkpoint?\n\nFiles changed since will be overwritten back to this snapshot. Files created since are kept (not deleted).")) return;
    const r = await api.ckptRestore(root.id, cid).catch(() => null);
    if (r?.ok) { toast(`Restored ${r.restored} file(s)`, "ok"); setDiffs((d) => { const n = { ...d }; delete n[cid]; return n; }); if (openId === cid) toggle(cid); }
    else toast(r?.error || "restore failed", "danger");
  }

  const stColor = (s: string) => s === "added" ? "text-ok" : s === "deleted" ? "text-danger" : "text-warn";
  const stTag = (s: string) => s === "added" ? "A" : s === "deleted" ? "D" : "M";

  return (
    <div className="h-full flex flex-col bg-bg">
      <div className="shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-line text-xs bg-panel">
        <RotateCcw size={13} className="text-brand" />
        <span className="font-semibold">Checkpoints</span>
        <span className="text-muted">· {list.length}</span>
        <button className="ml-auto chip hover:border-brand hover:text-brand disabled:opacity-50" disabled={busy}
          onClick={snapshot} title="Snapshot the project now (before editing)"><Plus size={11} /> Checkpoint now</button>
        <button className="chip hover:text-text" onClick={load} title="Refresh"><RefreshCw size={11} /></button>
      </div>
      <div className="flex-1 min-h-0 overflow-auto p-2 space-y-1.5">
        {list.length === 0 && (
          <div className="text-muted/60 text-xs px-1 py-3 leading-relaxed">
            No checkpoints yet. One is taken automatically before each turn you send from the Studio —
            or hit <span className="text-text">Checkpoint now</span> to snapshot before working in VS Code.
          </div>
        )}
        {list.map((c) => (
          <div key={c.id} className="rounded-md border border-line bg-panel/40 overflow-hidden">
            <button className="w-full text-left px-2 py-1.5 hover:bg-panel2 flex items-center gap-2"
              onClick={() => toggle(c.id)}>
              <RotateCcw size={12} className={openId === c.id ? "text-brand" : "text-muted"} />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] text-text/90 truncate">{c.label || (c.kind === "turn" ? "before a turn" : "manual snapshot")}</div>
                <div className="text-[10px] text-muted flex items-center gap-2">
                  <span>{timeAgo(c.ts)}</span><span>· {c.file_count} files</span>
                  {c.kind === "turn" && <span className="chip !py-0 text-[9px]">auto</span>}
                  {c.partial && <span className="text-warn">· partial</span>}
                </div>
              </div>
            </button>
            {openId === c.id && (
              <div className="border-t border-line px-2 py-1.5 space-y-1">
                {!diffs[c.id] ? (
                  <div className="text-[11px] text-muted">comparing…</div>
                ) : diffs[c.id].length === 0 ? (
                  <div className="text-[11px] text-muted">No changes since this checkpoint.</div>
                ) : (
                  <>
                    <div className="text-[10px] text-muted uppercase tracking-wide">{diffs[c.id].length} changed</div>
                    {diffs[c.id].map((ch) => (
                      <div key={ch.path} className="flex items-center gap-2 text-[12px]">
                        <span className={cls("font-mono font-bold w-3 shrink-0", stColor(ch.status))}>{stTag(ch.status)}</span>
                        <span className="font-mono truncate flex-1" title={ch.path}>{ch.path}</span>
                        {ch.added > 0 && <span className="text-ok font-mono text-[11px]">+{ch.added}</span>}
                        {ch.removed > 0 && <span className="text-danger font-mono text-[11px]">−{ch.removed}</span>}
                      </div>
                    ))}
                    <button className="mt-1 btn-primary !py-1 !px-2 text-xs w-full" onClick={() => restore(c.id)}>
                      <RotateCcw size={12} /> Restore project to this checkpoint
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="shrink-0 px-2 py-1 border-t border-line text-[10px] text-muted/70">
        Restore overwrites changed files back to the snapshot · new files are kept.
      </div>
    </div>
  );
}

