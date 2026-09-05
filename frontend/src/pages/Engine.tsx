import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Box, Image as ImageIcon, Loader2, PanelBottomClose, PanelBottomOpen, PanelLeftClose,
  PanelLeftOpen, PanelRight, Radio,
} from "lucide-react";
import { api } from "../api/client";
import type { EngineGen, EngineProject } from "../types";
import { cls, pollWhileVisible, useSticky } from "../components/ui";
import { fmtTok } from "../components/SubAgentCard";
import { GameRail, normPath } from "../components/engine/GameRail";
import { AssetViewport, type LiveInfo, type Replay } from "../components/engine/Viewport";
import { GameFrame, type ProjectDetail } from "../components/engine/GameFrame";
import { Inspector, type GenDetail } from "../components/engine/Inspector";
import { HistoryStrip, keyOf, type TypeFilter } from "../components/engine/HistoryStrip";
import { MODULE_FILES, type EngineKind } from "../components/engine/studio";
import Editor, { type EditorSource } from "../components/engine/edit/Editor";
import { FilePicker, type Picked } from "../components/engine/edit/FilePicker";
import { cachePrefs, mergePrefs, readCachedPrefs, watchPrefs, type EnginePrefs } from "../components/engine/prefs";
import { Library } from "../components/engine/Library";

// The Studio Engine window: a viewer over what the agents are making, in its own native window.
//
// It is read-only by design. Nothing here starts a browser, a dev server or a forge — the window
// polls what exists and re-runs recorded code in its own renderer. That is also why every failure
// mode is spelled out in place: a viewer that can do nothing about a problem must at least name it.

type EngineState = Awaited<ReturnType<typeof api.engineState>>;
type Mode = "asset" | "edit" | "game" | "library";

const RESTART = "Restart the backend to use this — the engine endpoints are newer than the running process.";
const is404 = (e: any) => /\b404\b/.test(String(e?.message || ""));
const slug = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
/** How long a generation made while this window was open stays marked as news. */
const JUST_MADE_S = 600;

// Forge records carry the project path; review sheets carry only the folder name the reviewer
// slugged from it. Match whichever the item has — path against path and root, name against name
// and the game's subfolder (a review of `arena` belongs to "fight strength brainrots").
function projectOf(g: { project: string; project_name: string }, projects: EngineProject[]): EngineProject | undefined {
  if (g.project) {
    const k = normPath(g.project);
    return projects.find((p) => normPath(p.path) === k || normPath(p.root) === k);
  }
  const s = slug(g.project_name);
  if (!s) return undefined;
  return projects.find((p) => slug(p.name) === s || (!!p.sub && slug(p.sub) === s));
}

export default function Engine() {
  const [state, setState] = useState<EngineState | null>(null);
  const [apiErr, setApiErr] = useState("");
  const [projects, setProjects] = useState<EngineProject[]>([]);
  const [projLoading, setProjLoading] = useState(true);
  const [items, setItems] = useState<EngineGen[]>([]);
  const [total, setTotal] = useState(0);
  const [limit, setLimit] = useState(200);
  const [histLoading, setHistLoading] = useState(true);

  // The tab the window opens on is a setting (Settings → Studio engine), read from the cached
  // copy because the first render cannot wait for a request. A deep link overrides it below.
  const [mode, setMode] = useState<Mode>(() => {
    const p = readCachedPrefs();
    let last = "";
    try { last = localStorage.getItem("engine.lastMode") || ""; } catch { /* first visit */ }
    const want = p.open_tab === "last" ? last : p.open_tab;
    return want === "edit" || want === "game" || want === "asset" || want === "library" ? want : "asset";
  });
  const [prefs, setPrefs] = useState<EnginePrefs>(() => readCachedPrefs());
  const [selProject, setSelProject] = useState("");
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [selected, setSelected] = useState<EngineGen | null>(null);
  const [gen, setGen] = useState<GenDetail | null>(null);
  const [genLoading, setGenLoading] = useState(false);
  const [genErr, setGenErr] = useState("");
  /** The dev URL of the generation's project; null until looked up, so a replay never starts twice. */
  const [genDev, setGenDev] = useState<string | null>(null);
  // The shelves: what kind of thing (3D asset, scene, picture, review sheet), what it depicts, and
  // a search. The backend answers all of them over the whole history, so a chip counts everything
  // ever made, not only the page that happens to be loaded.
  const [typeF, setTypeF] = useState<TypeFilter>("");
  const [subjectF, setSubjectF] = useState("");
  const [query, setQuery] = useState("");
  const [dq, setDq] = useState("");
  const [facets, setFacets] = useState<{ by_type: Record<string, number>; by_subject: Record<string, number>; by_project: Record<string, number> }>(
    { by_type: {}, by_subject: {}, by_project: {} });
  useEffect(() => { const t = window.setTimeout(() => setDq(query), 250); return () => window.clearTimeout(t); }, [query]);
  const [follow, setFollow] = useState(true);
  const [inspector, setInspector] = useState(true);
  const [live, setLive] = useState<LiveInfo | null>(null);
  /** An asset opened from its own source file. Only this can be written back to. */
  const [editFile, setEditFile] = useState<Picked | null>(null);
  /** A RUNNING game opened in the editor through the live link: its scene mirrored by name. */
  const [liveProject, setLiveProject] = useState("");
  const [liveNote, setLiveNote] = useState("");
  const [railOpen, setRailOpen] = useSticky("engine.rail", true);
  const [stripOpen, setStripOpen] = useSticky("engine.strip", true);

  // `/engine?edit=<path>` opens a file in the editor straight away. An agent that has just
  // written a scene can hand the person that link, and the review harness can open it too.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    // `/engine?live=<project>` mirrors a running game straight away — the link an agent hands over
    // after it has opened the game on the live link.
    const lp = q.get("live");
    if (lp) { setLiveProject(lp); setSelProject(lp); setMode("edit"); return; }
    const p = q.get("edit");
    if (!p) return;
    const proj = q.get("project");
    if (proj) setSelProject(proj);
    let dead = false;
    api.wsFile(p)
      .then((f) => { if (dead) return; setEditFile({ path: p, code: f.text || "" }); setMode("edit"); })
      .catch(() => { /* a bad path leaves the picker to say so */ });
    return () => { dead = true; };
  }, []);

  // The settings themselves: fetched once, cached for the next boot, and fetched again whenever
  // another window saves settings or this one comes back into focus.
  useEffect(() => {
    let dead = false;
    const load = () => api.settings()
      .then((st) => { if (dead) return; const p = mergePrefs(st?.engine); cachePrefs(p); setPrefs(p); })
      .catch(() => { /* the cached copy stands */ });
    load();
    const stop = watchPrefs(load);
    return () => { dead = true; stop(); };
  }, []);
  useEffect(() => { try { localStorage.setItem("engine.lastMode", mode); } catch { /* ignore */ } }, [mode]);

  const openedAt = useRef(Date.now() / 1000);
  /** Set once the first run has been picked; the window's first automatic pick must not change the tab. */
  const picked = useRef(false);
  const seenLatest = useRef<string | null>(null);
  const genReq = useRef(0);
  const detailReq = useRef(0);
  const limitRef = useRef(limit);
  limitRef.current = limit;
  const followRef = useRef(follow);
  followRef.current = follow;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const selProjectRef = useRef(selProject);
  selProjectRef.current = selProject;
  const devCache = useRef(new Map<string, { url: string; at: number }>());

  // ---- polling ---------------------------------------------------------------------------
  const fail = useCallback((e: any, what: string) => {
    setApiErr(is404(e) ? RESTART : (e?.message || `could not read ${what}`));
  }, []);
  const loadState = useCallback(async () => {
    try { setState(await api.engineState()); setApiErr(""); } catch (e) { fail(e, "the engine state"); }
  }, [fail]);
  const loadProjects = useCallback(async () => {
    try { setProjects((await api.engineProjects()).projects || []); } catch (e) { fail(e, "the project list"); }
    finally { setProjLoading(false); }
  }, [fail]);
  const loadHistory = useCallback(async () => {
    try {
      const r = await api.engineHistory(selProject, limitRef.current, "", { type: typeF, subject: subjectF, q: dq });
      setItems(r.items || []);
      setTotal(r.total || 0);
      setFacets({ by_type: r.by_type || {}, by_subject: r.by_subject || {}, by_project: r.by_project || {} });
    } catch (e) { fail(e, "the history"); }
    finally { setHistLoading(false); }
  }, [fail, selProject, typeF, subjectF, dq]);
  // A file from the Library opens in the Edit tab, the same way a deep link does.
  const openInEditor = useCallback(async (p: string) => {
    try {
      const f = await api.wsFile(p);
      setEditFile({ path: p, code: f.text || "" });
      setMode("edit");
    } catch (e) { fail(e, "the file"); }
  }, [fail]);
  // The person corrected a shelf in the Inspector: show it in the strip at once, then let the
  // next load bring the counts in line.
  const onTagged = useCallback((row: EngineGen) => {
    setItems((is) => is.map((g) => (g.id === row.id ? { ...g, ...row } : g)));
    setSelected((s) => (s && s.id === row.id ? { ...s, ...row } : s));
    loadHistory();
  }, [loadHistory]);

  useEffect(() => pollWhileVisible(loadState, 2000), [loadState]);
  useEffect(() => pollWhileVisible(loadProjects, 20000), [loadProjects]);
  useEffect(() => pollWhileVisible(loadHistory, 10000), [loadHistory]);
  const firstLimit = useRef(true);
  useEffect(() => {
    if (firstLimit.current) { firstLimit.current = false; return; }
    loadHistory();
  }, [limit, loadHistory]);

  // ---- the selected project (rail) ---------------------------------------------------------
  const loadDetail = useCallback(async (path: string) => {
    const my = ++detailReq.current;
    if (!path) { setDetail(null); setDetailLoading(false); return; }
    setDetailLoading(true);
    try {
      const d = await api.engineProject(path);
      if (my !== detailReq.current) return;
      setDetail(d);
      devCache.current.set(normPath(path), { url: d.dev_url || "", at: Date.now() });
    } catch (e) {
      if (my !== detailReq.current) return;
      setDetail(null);
      if (is404(e)) setApiErr(RESTART);
    } finally {
      if (my === detailReq.current) setDetailLoading(false);
    }
  }, []);
  useEffect(() => { setDetail(null); loadDetail(selProject); }, [selProject, loadDetail]);
  // Dev servers start and stop under the window; while the game is on screen, ask again.
  useEffect(() => {
    if (mode !== "game" || !selProject) return;
    return pollWhileVisible(() => loadDetail(selProject), 15000, { immediate: false });
  }, [mode, selProject, loadDetail]);

  // ---- the selected generation ---------------------------------------------------------------
  const selectItem = useCallback(async (g: EngineGen, manual = true) => {
    if (manual) setFollow(false);
    setSelected(g);
    setLive(null);
    // Picking a run while editing swaps what is being edited; it must not throw you back to the
    // viewer. A sheet-only item has nothing to edit, so that one does go back.
    // The first automatic pick is the window opening on its newest run; it must not override the
    // tab the person chose to open on. Every later follow, and every click, behaves as before.
    const first = !picked.current;
    picked.current = true;
    if (manual || !first) setMode((m) => (m === "edit" && g.kind === "forge" && g.replayable ? "edit" : "asset"));
    const my = ++genReq.current;
    if (g.kind !== "forge" || !g.replayable) { setGen(null); setGenErr(""); setGenLoading(false); return; }
    setGenLoading(true);
    setGenErr("");
    try {
      const d = await api.engineGeneration(g.id);
      if (my !== genReq.current) return;
      if (!d.ok) throw new Error(d.error || "no such generation");
      setGen(d);
    } catch (e: any) {
      if (my !== genReq.current) return;
      setGen(null);
      setGenErr(is404(e) ? RESTART : (e?.message || "could not read the generation"));
    } finally {
      if (my === genReq.current) setGenLoading(false);
    }
  }, []);

  // The dev URL of the generation's OWN project, looked up once per generation. It is what lets
  // a split three.js build load and what `import()` inside the code is pointed back at.
  useEffect(() => {
    if (!gen) { setGenDev(null); return; }
    setGenDev(null);
    const p = projectOf({ project: gen.project, project_name: "" }, projectsRef.current);
    const path = p?.path || gen.project;
    const key = normPath(path);
    const hit = devCache.current.get(key);
    if (hit && Date.now() - hit.at < 20000) { setGenDev(hit.url); return; }
    let stale = false;
    api.engineProject(path)
      .then((d) => {
        if (stale) return;
        devCache.current.set(key, { url: d.dev_url || "", at: Date.now() });
        setGenDev(d.dev_url || "");
      })
      .catch(() => { if (!stale) setGenDev(""); });
    return () => { stale = true; };
  }, [gen?.id, gen?.project]);  // eslint-disable-line react-hooks/exhaustive-deps

  // A selection made from the live pill is a stub until the next history load brings the record.
  useEffect(() => {
    if (!selected) return;
    const k = keyOf(selected);
    const real = items.find((g) => keyOf(g) === k);
    if (real && real !== selected) setSelected(real);
  }, [items]);  // eslint-disable-line react-hooks/exhaustive-deps

  // ---- live: a new generation appears while the window is open ------------------------------
  useEffect(() => {
    if (!state) return;
    const l = state.latest;
    const id = l?.id || "";
    // What existed when the window opened is history, not news.
    if (seenLatest.current === null) { seenLatest.current = id; return; }
    if (!id || id === seenLatest.current) return;
    seenLatest.current = id;
    loadHistory();
    if (!followRef.current || !l) return;
    const stub: EngineGen = {
      id, kind: "forge", ts: l.ts, project: "", project_name: l.project_name, label: l.label,
      engine: l.engine, sheet: l.sheet, ok: l.ok, views: [], replayable: true,
    };
    // A project filter that would hide the new one is dropped, otherwise "show it immediately"
    // shows a strip in which it does not appear.
    const p = projectOf(stub, projectsRef.current);
    if (selProjectRef.current && (!p || normPath(p.path) !== normPath(selProjectRef.current))) setSelProject("");
    selectItem(stub, false);
  }, [state?.latest?.id]);  // eslint-disable-line react-hooks/exhaustive-deps

  // ---- derived -----------------------------------------------------------------------------
  const selP = useMemo(() => projects.find((p) => normPath(p.path) === normPath(selProject)) || null, [projects, selProject]);
  // The backend already filtered by project, type, subject and search; the strip shows what came back.
  const visible = items;
  // Per-project counts come from the backend too, over everything ever made. Forge runs are
  // counted under the project's folder name; review sheets under the slug they were rendered as.
  const railCounts = useMemo(() => {
    const m: Record<string, number> = {};
    const bp = facets.by_project;
    for (const p of projects) {
      const s = slug(p.name);
      const n = (bp[p.name] || 0) + (s !== p.name ? (bp[s] || 0) : 0);
      if (n) m[normPath(p.path)] = n;
    }
    return m;
  }, [projects, facets.by_project]);
  const openPaths = useMemo(() => new Set((state?.tabs || []).map((t) => normPath(t.project))), [state?.tabs]);
  const isJustMade = useCallback((g: EngineGen) =>
    g.kind === "forge" && g.ts > openedAt.current && Date.now() / 1000 - g.ts < JUST_MADE_S, []);

  const replay = useMemo<Replay | null>(() => gen
    ? { id: gen.id, label: gen.label, code: gen.code, engine: gen.engine, project: gen.project }
    : null, [gen]);
  const moduleUrls = useMemo(() => {
    if (!gen) return [];
    const k: EngineKind | "" = gen.engine === "three" || gen.engine === "playcanvas" ? gen.engine : "";
    const urls: string[] = [];
    const push = (p?: string) => {
      if (!p) return;
      const u = api.engineModuleUrl(p, k);
      if (!urls.includes(u)) urls.push(u);
    };
    // The record's own path first; then the game root the rail knows, because a forge called
    // with the workspace path has its node_modules one folder down.
    push(gen.project);
    const p = projectOf({ project: gen.project, project_name: "" }, projects);
    push(p?.root);
    push(p?.path);
    // Vite rewrites three's `./three.core.js` to a URL on its own origin, which is why a running
    // dev server can serve a split build that the backend endpoint cannot.
    if (genDev && k) urls.push(`${genDev.replace(/\/+$/, "")}/node_modules/${MODULE_FILES[k]}`);
    return urls;
  }, [gen, projects, genDev]);

  // What the Edit tab is pointed at. A source FILE wins over the last recorded run, because only
  // a file can be written back to — and the two can come from different projects, so the engine
  // for a file is looked for beside the file rather than beside the generation.
  const editSource = useMemo<EditorSource | null>(() => {
    if (liveProject) {
      const p = projects.find((x) => x.path === liveProject);
      const name = p?.name || liveProject.split(/[\\/]/).filter(Boolean).pop() || "game";
      // The viewport is three whatever the game is, so a three.js build must be found: the game's
      // own when it has one, else any three.js project the Studio knows. The game's scene itself
      // crosses over as data, snapshotted inside its page.
      const urls = [api.engineModuleUrl(liveProject, "three")];
      if (p?.root && p.root !== p.path) urls.push(api.engineModuleUrl(p.root, "three"));
      for (const q of projects) if (q.module === "three" || /three/i.test(q.engine)) { const u = api.engineModuleUrl(q.path, "three"); if (!urls.includes(u)) urls.push(u); break; }
      return {
        kind: "live", code: "", path: "", project: liveProject, label: name + " · live",
        devUrl: p?.dev_url || "", moduleUrls: urls, engine: "three",
      };
    }
    if (editFile) {
      const file = editFile.path.replace(/\\/g, "/");
      const lower = file.toLowerCase();
      // The project the file sits in, whatever the rail points at.
      const home = projects.find((p) => lower.startsWith(p.path.replace(/\\/g, "/").toLowerCase() + "/"));
      const proj = selP?.path || home?.path || gen?.project || "";
      const urls: string[] = [];
      const push = (p?: string) => {
        if (!p) return;
        const u = api.engineModuleUrl(p, "three");
        if (!urls.includes(u)) urls.push(u);
      };
      push(proj);
      push(selP?.root);
      push(home?.path);
      push(home?.root);
      // A build kept beside the file itself: the A/B harness keeps three.module.js next to its page.
      push(file.replace(/\/[^/]*$/, ""));
      if (detail?.dev_url) urls.push(`${detail.dev_url.replace(/\/+$/, "")}/node_modules/${MODULE_FILES.three}`);
      // Last, any three.js project's engine. A file that takes THREE as an argument is not tied to
      // one install, and refusing to open it because the rail happens to point at a PlayCanvas game
      // would be refusing for no reason the person can see.
      for (const p of projects) if (p.module === "three" || /three/i.test(p.engine)) { push(p.path); break; }
      // And PlayCanvas, for an asset that takes pc: its own project's build first, then any.
      const isPc = (p?: EngineProject | null) => !!p && (p.module === "playcanvas" || /playcanvas/i.test(p.engine));
      const pcProject = isPc(home) ? home : isPc(selP) ? selP : null;
      const pcUrls: string[] = [];
      if (pcProject) pcUrls.push(api.engineModuleUrl(pcProject.path, "playcanvas"));
      for (const p of projects) if (isPc(p) && p !== pcProject) { pcUrls.push(api.engineModuleUrl(p.path, "playcanvas")); break; }
      for (const u of pcUrls) if (!urls.includes(u)) urls.push(u);
      return {
        kind: "file", code: editFile.code, path: editFile.path, project: proj,
        label: editFile.path.replace(/\\/g, "/").split("/").pop() || editFile.path,
        devUrl: detail?.dev_url || "", moduleUrls: urls, engine: pcProject ? "playcanvas" : "three",
      };
    }
    if (gen?.code) {
      return {
        kind: "generation", code: gen.code, path: "", project: gen.project,
        label: gen.label || gen.id, devUrl: genDev || "", moduleUrls, engine: gen.engine,
      };
    }
    return null;
  }, [editFile, gen, genDev, moduleUrls, selP, detail, projects, liveProject]);

  // The Game tab into the Edit tab: open the game in the shared live tab, and if it is a three.js
  // game whose scene the shim can reach, mirror that scene in the editor.
  const editLive = async () => {
    if (!selP) return;
    setLiveNote("opening " + selP.name + " for editing…");
    try {
      const r = await api.liveOpen(selP.path);
      if (r.error) { setLiveNote(r.error); return; }
      if (r.engine !== "three" && r.engine !== "playcanvas") {
        setLiveNote("Live editing mirrors a three.js or PlayCanvas scene; " + selP.name + " is " + (r.engine || "neither") + ". The live link still reads it.");
        return;
      }
      if (!r.reachable) { setLiveNote(r.hint || "the game's scene is not reachable from the page"); return; }
      setEditFile(null);
      setLiveProject(selP.path);
      setMode("edit");
      setLiveNote("");
    } catch (e: any) {
      setLiveNote(String(e?.message || e).slice(0, 200));
    }
  };

  const notReplayable = !!selected && (selected.kind !== "forge" || !selected.replayable);
  const notice = genLoading ? { text: "reading the generation…" }
    : genErr ? { text: genErr, error: true }
    : gen && genDev === null ? { text: "finding the project's dev server…" }
    : null;
  const games = projects.filter((p) => p.game).length;
  const busy = !!state?.busy;
  const tabNames = (state?.tabs || []).map((t) => t.project.split(/[\\/]/).filter(Boolean).pop() || t.project);

  return (
    <div className="h-full w-full flex flex-col bg-bg text-text">
      <header className="h-11 shrink-0 flex items-center gap-3 px-3 border-b border-line bg-panel">
        <Box size={16} className="text-brand" />
        <span className="font-semibold text-sm">Studio Engine</span>
        <div className="flex items-center gap-0.5 ml-1">
          <button className={cls("tab", mode === "asset" && "tab-active")} onClick={() => setMode("asset")}>Asset</button>
          <button className={cls("tab", mode === "edit" && "tab-active")} onClick={() => setMode("edit")}
            title="Move around it, change its parameters, rig it and pose it">Edit</button>
          <button className={cls("tab", mode === "game" && "tab-active")} onClick={() => setMode("game")}>Game</button>
          <button className={cls("tab", mode === "library" && "tab-active")} onClick={() => setMode("library")}
            title="What the project already has: its species and props in code, its model files, its images">Library</button>
        </div>
        {mode === "edit" && (
          <FilePicker project={selP?.path || gen?.project || ""} current={editFile?.path || ""}
            onPick={(p) => { setEditFile(p); if (p) setLiveProject(""); }} />
        )}
        {mode === "edit" && liveProject && (
          <button onClick={() => setLiveProject("")} className="chip text-ok border-ok/40 bg-ok/10"
            title="The editor mirrors the running game. Click to stop.">
            ● live · {projects.find((x) => x.path === liveProject)?.name || "game"} ×
          </button>
        )}
        {mode === "game" && selP?.game && (
          <button onClick={editLive} className="chip" title="Open this running game in the Edit tab: its objects by name, its lights and camera, edits pushed back live">
            Edit live
          </button>
        )}
        {liveNote && <span className="chip text-warn border-warn/40 max-w-[28rem] truncate" title={liveNote}>{liveNote}</span>}

        {state && !apiErr && (
          busy ? (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] text-ok bg-ok/10 ring-1 ring-ok/30"
              title="An agent is using the engine now">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full rounded-full bg-ok opacity-70 animate-ping" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-ok" />
              </span>
              in use{tabNames.length ? ` · ${tabNames.join(", ")}` : ""}
              {state.recent_generations > 0 && ` · ${state.recent_generations} made in the last 5 min`}
            </span>
          ) : !state.available ? (
            <span className="chip" title={state.why}>engine unavailable</span>
          ) : (
            <span className="chip">idle</span>
          )
        )}

        {/* WHO IS WORKING. The window used to show only what had been rendered, so an agent
            modelling for half an hour — in Blender, or thinking through a long turn — left it
            looking completely idle. `moving` is "it wrote in the last 90 seconds"; quiet is not
            stopped, because a long turn writes nothing until the whole message lands. */}
        {(state?.agents || []).map((a) => (
          <span key={a.agent_id}
            className={cls("chip flex items-center gap-1.5 max-w-[24rem]",
              a.moving ? "text-brand border-brand/40 bg-brand/10" : "text-muted")}
            title={`${a.description}\n${a.model || ""}\n${a.tools} tool calls · ${fmtTok(a.tokens)} tokens`}>
            <Loader2 size={11} className={a.moving ? "animate-spin" : ""} />
            <span className="truncate">{a.description || a.agent_id.slice(0, 8)}</span>
            <span className="text-muted/60 font-mono shrink-0">
              {a.phase === "generating" ? "writing" : (a.tool ? a.tool.replace(/^mcp__\w+__/, "") : "")}
            </span>
          </span>
        ))}

        <div className="ml-auto flex items-center gap-2 text-[11px] text-muted">
          <span className="chip">{games} game{games === 1 ? "" : "s"}</span>
          <span className="chip">{total} generation{total === 1 ? "" : "s"}</span>
          <button onClick={() => setFollow((v) => !v)}
            title="Show each new generation the moment an agent makes it"
            className={cls("chip transition-colors", follow ? "text-ok border-ok/40 bg-ok/10" : "hover:text-text")}>
            <Radio size={11} /> {follow ? "following" : "follow new"}
          </button>
          <button onClick={() => setInspector((v) => !v)} title={inspector ? "Hide the inspector" : "Show the inspector"}
            className={cls("p-1 rounded-md hover:bg-panel2", inspector ? "text-text" : "text-muted")}>
            <PanelRight size={14} />
          </button>
        </div>
      </header>

      {apiErr && <div className="px-3 py-1.5 text-xs text-warn bg-warn/10 border-b border-warn/30 shrink-0">{apiErr}</div>}
      {state && !state.enabled && (
        <div className="px-3 py-1.5 text-xs text-warn bg-warn/10 border-b border-warn/30 shrink-0">
          The live link is switched off (cc_live), and the engine rides it — nothing new will appear here until it is on.
        </div>
      )}

      <div className="flex-1 min-h-0 flex">
        {railOpen ? (
          <aside className="w-60 shrink-0 border-r border-line bg-panel overflow-y-auto relative">
            <button onClick={() => setRailOpen(false)} title="Fold the project list away"
              className="absolute top-1.5 right-1.5 z-10 p-0.5 rounded text-muted hover:text-text hover:bg-panel2">
              <PanelLeftClose size={13} />
            </button>
            <GameRail projects={projects} selected={selProject} onSelect={setSelProject} counts={railCounts}
              openPaths={openPaths} total={total} loading={projLoading} />
          </aside>
        ) : (
          <button onClick={() => setRailOpen(true)} title="Show the project list"
            className="w-6 shrink-0 border-r border-line bg-panel text-muted hover:text-text flex items-start justify-center pt-2">
            <PanelLeftOpen size={13} />
          </button>
        )}

        <main className="flex-1 min-w-0 relative bg-bg">
          {mode === "game" ? (
            <GameFrame project={selP} detail={detail} loading={detailLoading} onRefresh={() => loadDetail(selProject)} />
          ) : mode === "library" ? (
            <Library project={selP} onOpenFile={openInEditor} />
          ) : mode === "edit" ? (
            <Editor source={editSource} prefs={prefs} notice={editSource?.kind === "generation"
              ? "Editing a recorded run: it has no file, so parameter changes are live only. Open the source to save them."
              : ""} />
          ) : notReplayable && selected ? (
            <SheetView item={selected} />
          ) : (
            <AssetViewport replay={genDev === null ? null : replay} moduleUrls={moduleUrls} devUrl={genDev || ""}
              justMade={selected ? isJustMade(selected) : false} notice={notice} onLive={setLive} />
          )}
        </main>

        {inspector && mode !== "edit" && mode !== "library" && (
          <aside className="w-[22rem] shrink-0 border-l border-line bg-panel overflow-y-auto">
            <Inspector item={selected} gen={gen} live={live} loading={genLoading} error={genErr} onTagged={onTagged}
              justMade={selected ? isJustMade(selected) : false} />
          </aside>
        )}
      </div>

      {/* The strip is a lot of screen. In the editor most of it is in the way, so it folds — and
          stays folded, because the choice is remembered. */}
      <footer className={cls("shrink-0 border-t border-line bg-panel relative", stripOpen ? "h-52" : "h-7")}>
        <button onClick={() => setStripOpen(!stripOpen)}
          title={stripOpen ? "Fold the history away" : "Show the history"}
          className="absolute top-1 right-2 z-10 p-0.5 rounded text-muted hover:text-text hover:bg-panel2">
          {stripOpen ? <PanelBottomClose size={13} /> : <PanelBottomOpen size={13} />}
        </button>
        {stripOpen ? (
          <HistoryStrip items={visible} total={total} selectedKey={selected ? keyOf(selected) : ""}
            onSelect={(g) => selectItem(g, true)} type={typeF} onType={setTypeF} typeCounts={facets.by_type}
            subject={subjectF} onSubject={setSubjectF} subjectCounts={facets.by_subject} query={query} onQuery={setQuery}
            projectName={selP?.name || ""} onClearProject={() => setSelProject("")} isJustMade={isJustMade}
            canMore={items.length < total && limit < 500} onMore={() => setLimit(500)} loading={histLoading} />
        ) : (
          <button onClick={() => setStripOpen(true)}
            className="h-full w-full flex items-center gap-2 px-3 text-[11px] text-muted hover:text-text">
            <span className="font-semibold tracking-wide">HISTORY</span>
            <span>{visible.length} of {total}</span>
            {selected && <span className="truncate opacity-70">· {selected.label}</span>}
          </button>
        )}
      </footer>
    </div>
  );
}

// A review sheet, or a forge run recorded without its code: a picture is what there is, so the
// viewport shows the picture rather than failing to replay it.
function SheetView({ item }: { item: EngineGen }) {
  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="h-8 shrink-0 flex items-center gap-2 px-3 border-b border-line bg-panel text-[11px] text-muted">
        <ImageIcon size={12} className="shrink-0" />
        <span className="truncate">
          {item.kind === "review"
            ? "A review is a picture of the running game, not code — it cannot be replayed. This is its sheet."
            : "This forge run was recorded without its code, so it cannot be replayed. This is its sheet."}
        </span>
      </div>
      <div className="flex-1 min-h-0 flex items-center justify-center p-3 bg-black/30">
        {item.sheet
          ? <img src={api.engineSheetUrl(item.sheet)} alt={item.label} className="max-w-full max-h-full object-contain rounded-lg border border-line" />
          : <span className="text-xs text-muted">No sheet was kept for this one.</span>}
      </div>
    </div>
  );
}
