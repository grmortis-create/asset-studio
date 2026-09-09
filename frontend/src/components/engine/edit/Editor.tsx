// The editor: a Blender-shaped window over a procedural asset.
//
// The thing to be clear about, because it decides the whole design: for a procedural asset the
// editable object is NOT the vertices. Drag a vertex and the next run of the code overwrites it.
// Blender's own answer to that problem is Geometry Nodes, which is parametric rather than
// push-and-pull — and for an asset that IS code, the parametric editor is the stronger tool,
// because a slider changes the source rather than a copy of the output.
//
// So three things are editable here, in order of how well they round-trip:
//
//   PARAMETERS  A top-level constant in the file becomes a slider, and moving it rewrites that
//               one number in the source. Exact, reviewable in a diff, no new file format.
//   PARTS       Move, rotate, scale or hide a named part. Kept in a sidecar and re-applied BY
//               NAME after every rebuild, so a parameter change does not throw the edit away.
//   RIG & POSE  An armature, a pose, and keyframes — data, applied the same way.
//
// Vertex editing is deliberately absent. It would fight the medium and lose.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X, Image as ImageIcon, Boxes, Trash2, CopyPlus, Plus,
  AlertTriangle, Box, Bone as BoneIcon, CircleHelp, Diamond, Eye, EyeOff, FileCode, Focus, Grid3x3, Link2, Loader2,
  Maximize2, Move, MousePointer2, PanelRight, PersonStanding, Radio, RefreshCw, RotateCw, Ruler, Save, Scaling,
  Shapes, Sliders, Sparkles, Sun, Undo2, Video,
} from "lucide-react";
import { api } from "../../../api/client";
import { cls, useSticky as useLocal } from "../../ui";
import { buildStudio, loadEngine, runGeneration, type EngineKind, type Studio } from "../studio";
import { placedIdOf, PRIMITIVES, pcSnapshot } from "./ops";
import { type PlacedRef, type PlacedItem,
  applyParams, countEdits, emptyEdits, insertKey, keyFrames, normaliseEdits, removeKeysAt,
  scanCallParams, scanParams, sidecarFor, type Clip, type Edits, type Mod, type ParamSpec, type ParamValue,
  type PartOverride, type V3, type WorldOverride,
} from "./kit";
import { dirOf, joinPath, loadFileAsset, mergeSpecs, type FileAsset, type PcEngine } from "./load";
import { boneFromObject, uniqueBoneName } from "./rig";
import { DEFAULT_OVERLAYS, EditWorld, type Mode, type Overlays, type PartInfo, type Shading, type SolidColor, type SolidLight, type Stats } from "./world";
import { ENGINE_DEFAULTS, worldOptions, type EnginePrefs } from "../prefs";
import type { Axis, GizmoMode } from "./gizmo";
import {
  BakePanel, CameraPanel, Check, Choice, KEYMAP, LightPanel, NavGizmo, NumField, Outliner, ParamsPanel, Popover, RigPanel, Section,
  MeshPanel, StatsBar, Timeline, Toolbar, Vec3Field, WorldPanel, type BakeKind, type Tool,
} from "./panels";
import type { Defects } from "./ops";

export interface EditorSource {
  /** A file can be written back to; a recorded run cannot; a live game is mirrored through the
   *  live link and its edits are pushed back into it and saved as a sidecar at the project root. */
  /** `asset` is one row of the game's own asset index — a spec in a table, a builder function.
   *  It is a snippet that CALLS the game's code, not the game's code, so it runs the way a
   *  recorded run does and saves a sidecar of its own beside the file it came from. */
  kind: "file" | "generation" | "live" | "asset";
  label: string;
  code: string;
  path: string;
  project: string;
  devUrl: string;
  moduleUrls: string[];
  engine: string;
  /** The asset index row this came from, for `asset` sources: what the sidecar is named after. */
  assetKey?: string;
  /** Which GAME inside the workspace this came from — `rot-rush`. Its own server is the only one
   *  that can serve its files, and a workspace here holds three. */
  assetRoot?: string;
  /** Every place the game's own code can be fetched from, best first. */
  bases?: string[];
}

interface Props {
  source: EditorSource | null;
  notice?: string;
  /** The Studio engine settings: how the editor opens, and the viewport's behaviour. */
  prefs?: EnginePrefs;
  /** The angle a forge call rendered from, e.g. "az=90,el=-5". When set, the viewport opens on
   *  that angle instead of its own default, so a person watching an agent sees what it saw. */
  aim?: string;
}

type Phase = "idle" | "engine" | "build" | "ready" | "error";
const BACKDROP = "#1a1e26";
const UNDO_MAX = 60;

export default function Editor({ source, notice, prefs, aim }: Props) {
  const P = prefs || ENGINE_DEFAULTS;
  // Held in a ref as well as a prop: the scene loads asynchronously and frames itself when it
  // lands, so the angle has to be re-applied at that moment, not only when the prop changes.
  const aimRef = useRef<string>("");
  // The resolver is defined further down and the build path runs above it; a ref keeps the
  // two in the same order they execute rather than the order they are written.
  const resolveRefRef = useRef<(ref: any) => Promise<any>>(async () => null);
  aimRef.current = aim || "";
  // Callbacks made once (undo, bakes) read the settings through this, so they see today's values.
  const prefsRef = useRef(P);
  prefsRef.current = P;
  const host = useRef<HTMLDivElement>(null);
  const canvasBox = useRef<HTMLDivElement>(null);
  const world = useRef<EditWorld | null>(null);

  // The agent moved its camera; move ours. Only when a scene is already up — a fresh load frames
  // itself and applies the same angle on the way in, so this is the case where the person is
  // watching one asset and the agent renders it again from somewhere else.
  useEffect(() => {
    if (aim && world.current) world.current.aimSpec(aim);
  }, [aim]);
  const raf = useRef(0);
  const rebuildTimer = useRef(0);
  /** The engine URL the file was imported against, kept so a changed constant can be imported again. */
  const engineUrl = useRef("");
  /** Which text-level values the current module was imported with; see `rebuild`. */
  const importedSig = useRef("");

  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const [parts, setParts] = useState<PartInfo[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [active, setActive] = useState("");
  const [activeBoneTick, force] = useState(0);
  const bump = useCallback(() => force((n) => n + 1), []);

  const [shading, setShading] = useState<Shading>(P.shading);
  const [solidLight, setSolidLight] = useState<SolidLight>(P.solid_light);
  const [solidColor, setSolidColor] = useState<SolidColor>(P.solid_color);
  const [sceneLights, setSceneLights] = useState(true);
  const [sceneWorld, setSceneWorld] = useState(true);
  const [overlays, setOverlays] = useState<Overlays>({
    ...DEFAULT_OVERLAYS, grid: P.grid, axes: P.axes, outline: P.outline, bones: P.bones, extras: P.extras,
  });
  const [mode, setMode] = useState<Mode>("object");
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>("move");
  const [space, setSpace] = useState<"global" | "local">(P.space);
  const [filter, setFilter] = useState("");
  const [readout, setReadout] = useState("");
  const [toolsOpen, setToolsOpen] = useLocal("edit.tools", true);
  const [sideOpen, setSideOpen] = useLocal("edit.side", true);
  /** The gizmo is off while the select tool is active, the way Blender's Tweak tool works. */
  const [gizmoOn, setGizmoOn] = useState(true);
  /** Inverse kinematics reach in pose mode; 0 is off. */
  const [ikDepth, setIkDepth] = useState(0);
  /** How a skin binding weighs its vertices. */
  const [weights, setWeights] = useState<"envelope" | "heat">(P.weights);
  const [bakeSize, setBakeSize] = useState(P.bake_size);
  const [baking, setBaking] = useState<BakeKind | "">("");
  const [bakePreviews, setBakePreviews] = useState<Record<string, string>>({});
  const [bakeNote, setBakeNote] = useState("");
  const [liveNote, setLiveNote] = useState("");
  /** The last snapshot of a live game, so a modifier change can rebuild without asking again. */
  const liveSnap = useRef<any>(null);
  const livePending = useRef<{ parts: Record<string, PartOverride>; world?: WorldOverride | null } | null>(null);
  const liveTimer = useRef(0);
  /** Which engine the live game runs, and where its app object was found; both from the open. */
  const liveInfo = useRef<{ engine: string; at: string }>({ engine: "three", at: "" });
  /** A PlayCanvas asset is built by PlayCanvas, in a hidden studio, and mirrored into the viewport. */
  const pcStudio = useRef<Studio | null>(null);
  const pcHost = useRef<HTMLDivElement | null>(null);
  const pcMod = useRef<any>(null);
  const pcUrl = useRef("");
  const [report, setReport] = useState<Defects | null>(null);
  const [modErrors, setModErrors] = useState<string[]>([]);

  const [specs, setSpecs] = useState<ParamSpec[]>([]);
  const [edits, setEdits] = useState<Edits>(() => emptyEdits(""));
  const [saved, setSaved] = useState<string>("");

  // A setting changed in the Settings page while the editor is open: apply the fields that
  // changed, and only those, so a choice made in this session is not undone by an unrelated switch.
  const prevPrefs = useRef(P);
  useEffect(() => {
    const a = prevPrefs.current, b = P;
    prevPrefs.current = b;
    if (a === b) return;
    if (a.shading !== b.shading) setShading(b.shading);
    if (a.solid_light !== b.solid_light) setSolidLight(b.solid_light);
    if (a.solid_color !== b.solid_color) setSolidColor(b.solid_color);
    if (a.space !== b.space) setSpace(b.space);
    if (a.weights !== b.weights) setWeights(b.weights);
    if (a.bake_size !== b.bake_size) setBakeSize(b.bake_size);
    const ov: Partial<Overlays> = {};
    for (const k of ["grid", "axes", "outline", "bones", "extras"] as const) if (a[k] !== b[k]) ov[k] = b[k];
    if (Object.keys(ov).length) setOverlays((o) => ({ ...o, ...ov }));
    world.current?.applyOptions(worldOptions(b));
  }, [P]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  const undo = useRef<Edits[]>([]);

  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [clipIdx, setClipIdx] = useState(0);
  const [showTimeline, setShowTimeline] = useState(false);

  const box = useRef({
    dragging: false, mode: "" as "" | "nav" | "gizmo" | "box" | "click",
    x0: 0, y0: 0, x1: 0, y1: 0, moved: false, shift: false,
  });
  const [rect, setRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  const clip: Clip | null = edits.clips[clipIdx] || null;
  const canWrite = ((source?.kind === "file" || source?.kind === "asset") && !!source.path)
    || source?.kind === "live";
  const dirtyParams = useMemo(() => new Set(Object.keys(edits.params)), [edits.params]);
  const dirty = useMemo(() => JSON.stringify(edits) !== saved, [edits, saved]);

  // ---- the edit document ---------------------------------------------------------------
  const push = useCallback((next: Edits | ((e: Edits) => Edits)) => {
    setEdits((prev) => {
      undo.current.push(JSON.parse(JSON.stringify(prev)));
      if (undo.current.length > Math.max(1, prefsRef.current.undo_max || UNDO_MAX)) undo.current.shift();
      return typeof next === "function" ? next(prev) : next;
    });
  }, []);

  const stepBack = useCallback(() => {
    const prev = undo.current.pop();
    if (prev) setEdits(prev);
  }, []);

  // Live: every edit also goes into the RUNNING game, through the same applyEdits the game itself
  // would call at startup, imported into its page from the Studio. Coalesced over a short beat,
  // because a drag commits once but a colour picker fires on every pixel.
  const liveApply = useCallback((patch: { parts?: Record<string, PartOverride>; world?: WorldOverride | null }) => {
    if (source?.kind !== "live") return;
    const p = livePending.current || (livePending.current = { parts: {} });
    if (patch.parts) Object.assign(p.parts, patch.parts);
    if (patch.world !== undefined) p.world = patch.world;
    window.clearTimeout(liveTimer.current);
    liveTimer.current = window.setTimeout(() => {
      const body = livePending.current;
      livePending.current = null;
      if (!body) return;
      const li = liveInfo.current;
      const js = li.engine === "playcanvas"
        ? "(async () => { const m = await import(" + JSON.stringify(window.location.origin + "/forge-ops.js") + ");"
          + " const app = " + PC_APP_JS(li.at) + "; if (!app) return { error: 'no PlayCanvas app' };"
          + " return m.pcApply(app.root, " + JSON.stringify(body) + "); })()"
        : "(async () => { const m = await import(" + JSON.stringify(window.location.origin + "/forge-ops.js") + ");"
          + " const s = (window.__live && __live.scenes && __live.scenes()[0]) || null; if (!s) return { error: 'no scene' };"
          + " return m.applyEdits(s, " + JSON.stringify(body) + "); })()";
      api.liveEval(source.project, js)
        .then((r) => {
          const v = r?.value;
          if (!r?.ok || v?.error) setLiveNote("the game did not take the edit: " + (r?.error || v?.error || ""));
          else if (v?.missing?.length) setLiveNote("not in the game: " + v.missing.slice(0, 4).join(", "));
          else setLiveNote("");
        })
        .catch((e) => setLiveNote(String(e?.message || e).slice(0, 160)));
    }, 120);
  }, [source]);

  // ---- build ---------------------------------------------------------------------------
  const fileAsset = useRef<FileAsset | null>(null);

  const pcOpts = (): PcEngine | undefined =>
    pcStudio.current ? { pc: pcMod.current, app: (pcStudio.current as any).app, pcUrl: pcUrl.current } : undefined;

  /**
   * Build a PlayCanvas asset. PlayCanvas runs the code in the hidden studio — a file through its
   * build function, a recorded run through the forge's own wrapper — then the entity tree is
   * snapshotted and mirrored into the three viewport. The mirror is what gets edited; the sidecar
   * it produces is applied to the real entities by `pcApply`, keyed the same way.
   */
  const buildPc = useCallback(async (vals: Record<string, ParamValue>, code?: string): Promise<{ error: string }> => {
    const w = world.current, s: any = pcStudio.current;
    if (!w || !s) return { error: "no PlayCanvas studio to build in" };
    s.clear();
    try {
      if (code !== undefined) {
        const r = await runGeneration(s, code, source?.devUrl || "");
        if (r.error) return { error: r.error };
      } else if (fileAsset.current) {
        const out = await fileAsset.current.build(pcMod.current, vals);
        const c = s.ctx();
        for (const o of Array.isArray(out) ? out : [out]) if (o) c.add(o);
      }
      s.app?.root?.syncHierarchy?.();
      const snap = pcSnapshot(s.root, { app: s.app });
      return w.loadPcSnapshot(snap);
    } catch (e: any) {
      return { error: String(e?.stack || e?.message || e).slice(0, 2000) };
    }
  }, [source]);

  const rebuild = useCallback(async (vals: Record<string, ParamValue>, why: string) => {
    const w = world.current;
    if (!w || !source) return;
    setPhase(why === "params" ? "ready" : "build");
    // A DETECTED value lives in the text, not in `params`: the module was imported once, with
    // the constants it had then. So when one changes, the source is rewritten in memory — the
    // same one-number edit a save makes — and imported again. The signature says which values
    // the current module carries, so putting a slider back also imports back.
    const sig = spanSig(specs, vals);
    let r: { error: string };
    if (source.kind === "live") {
      const snap = liveSnap.current;
      r = !snap ? { error: "no snapshot of the game yet" } : snap.engine === "playcanvas" ? w.loadPcSnapshot(snap) : await w.loadJSON(snap);
    } else if (source.kind === "file") {
      if (sig !== importedSig.current || !fileAsset.current) {
        const code = applyParams(source.code, vals, specs).source;
        try {
          const asset = await loadFileAsset(code, engineUrl.current, relResolver(source), pcOpts());
          fileAsset.current?.dispose();
          fileAsset.current = asset;
          importedSig.current = sig;
        } catch (e: any) {
          setError(String(e?.message || e));
          setPhase("error");
          return;
        }
      }
      r = pcStudio.current ? await buildPc(vals) : await w.runFile(fileAsset.current.build, vals);
    } else {
      const code = sig !== spanSig(specs, {}) ? applyParams(source.code, vals, specs).source : source.code;
      r = pcStudio.current ? await buildPc(vals, code) : await w.run(code, source.devUrl, vals);
    }
    if (r.error) { setError(r.error); setPhase("error"); return; }
    setError("");
    if ("log" in r) setLog((r as { log: string[] }).log.slice(0, 20));
    // Overrides are transforms and go on FIRST, because a merge bakes world transforms and a
    // modifier that runs before them would weld the model in the wrong pose. Then the stack,
    // then the rig, which has to bind to whatever meshes the stack left behind.
    w.applyOverrides(edits);
    setModErrors(w.applyMods(edits.mods).errors);
    if (edits.bones.length) w.buildRigFrom(edits.bones, w.rig?.mode || "parts", edits.pose);
    if (why !== "params") {
      // A mirrored game opens through its own camera: what the player sees is the view to edit
      // in, not a frame around the whole island that makes every dino a dot. Orbit out of it, or
      // press Numpad 0, and the orbit continues from where the camera stood.
      if (!(source.kind === "live" && w.lookThroughGameCamera())) {
        if (!(aimRef.current && w.aimSpec(aimRef.current))) w.frameAll();
      }
    }
    // The placements go on LAST: they are positioned in the world the code just made, and a
    // clone can only be made once the thing it copies exists.
    if (edits.placed?.length) {
      const put = await w.applyPlacedDoc(edits.placed, resolveRefRef.current);
      if (put.errors.length) setPlaceNote(put.errors[0]);
    }
    setParts(w.parts());
    setStats(w.stats());
    setPhase("ready");
  }, [source, edits, specs, buildPc]);

  // The parameter values a build should use: what the file says, then what the user changed.
  const values = useMemo(() => {
    const v: Record<string, ParamValue> = {};
    for (const s of specs) v[s.key] = s.value;
    return { ...v, ...edits.params };
  }, [specs, edits.params]);

  // ---- boot ----------------------------------------------------------------------------
  useEffect(() => {
    if (!source) return;
    let dead = false;
    const el = canvasBox.current;
    if (!el) return;
    setPhase("engine");
    setError("");
    setLog([]);

    (async () => {
      const want: EngineKind | "" = source.engine === "three" ? "three" : "";
      let mod: any;
      let threeUrl = "";
      try {
        const eng = await loadEngine(source.moduleUrls, want);
        if (eng.kind !== "three") throw new Error("kind:" + eng.kind);
        mod = eng.mod;
        threeUrl = eng.url;
        engineUrl.current = eng.url;
      } catch (e: any) {
        if (dead) return;
        setError(String(e?.message || e).startsWith("kind:")
          ? "The editor is three.js only. This project's engine is " + String(e.message).slice(5)
            + ", which has no scene graph shaped like this one — the read-only Asset tab still shows it."
          : "Could not load the project's own engine. The editor builds with the same three.js the "
            + "asset was made with, and looks for it in node_modules and beside the page.\n\n"
            // The loader's own account, one line per place it looked. Without it this message
            // was true and useless: it named no URL and no reason.
            + String(e?.message || e).slice(0, 1200));
        setPhase("error");
        return;
      }
      if (dead) return;

      // A PlayCanvas asset needs PlayCanvas as well: the viewport stays three, the building
      // happens in a hidden PlayCanvas studio, and the result is mirrored across.
      let pcEng: Awaited<ReturnType<typeof loadEngine>> | null = null;
      if (source.kind !== "live" && isPcSource(source)) {
        try { pcEng = await loadEngine(source.moduleUrls, "playcanvas"); }
        catch (e: any) {
          if (dead) return;
          setError("This asset is PlayCanvas, and no PlayCanvas build was found to run it with. The editor looks in "
            + "the project's node_modules and beside its page, then in any PlayCanvas project the Studio knows.\n\n"
            + String(e?.message || e).slice(0, 800));
          setPhase("error");
          return;
        }
        if (dead) return;
      }

      const canvas = document.createElement("canvas");
      canvas.className = "block w-full h-full";
      el.appendChild(canvas);
      const w = new EditWorld(mod, canvas, BACKDROP, {
        onSelect: (keys, a) => { setSelection(keys); setActive(a); },
        onEdit: (kind, key, value) => {
          if (kind === "part") {
            push((e) => ({ ...e, parts: { ...e.parts, [key]: value } }));
            liveApply({ parts: { [key]: value } });
          } else push((e) => ({ ...e, pose: { ...e.pose, [key]: value } }));
        },
        onNav: () => bump(),
      }, worldOptions(prefsRef.current));
      // A glTF loader that shares this three, for any code in the editor that wants to place
      // a model file. The server binds it to the same engine module the viewport loaded.
      w.loaderUrl = api.engineLoaderUrl(source.project || "");
      // WHICH SERVER THE GAME'S CODE COMES FROM. Not the workspace's — the OWNING game's. A
      // workspace here holds rot-haul on 5178 and rot-rush on 5179, and asking 5178 for one of
      // rot-rush's four hundred files returns a 404 that reads exactly like a missing file.
      w.bases = (source.bases && source.bases.length ? source.bases
        : [source.devUrl].filter(Boolean)) as string[];
      w.assetRoot = source.assetRoot || "";
      w.modelUrl = (file: string) => api.engineModelUrl(source.project || "", file);
      world.current = w;
      // The live world, reachable from the page: what lets the review harness and an agent on the
      // live link drive the editor — select a part, look through a camera, read the stats —
      // instead of guessing at pixel coordinates.
      (window as any).__edit = w;
      w.isLive = source.kind === "live";
      pcStudio.current?.dispose();
      pcStudio.current = null;
      if (pcEng && pcHost.current) {
        try {
          pcStudio.current = buildStudio(pcEng, pcHost.current, { background: BACKDROP, ground: false, sky: false });
          pcMod.current = pcEng.mod;
          pcUrl.current = pcEng.url;
        } catch (e: any) {
          setError("PlayCanvas could not start a hidden application here: " + String(e?.message || e).slice(0, 300));
          setPhase("error");
          return;
        }
      }
      const r = el.getBoundingClientRect();
      w.resize(r.width, r.height);
      setPhase("build");

      // A file is a MODULE and is imported; a recorded run is a function body and is inlined.
      // Running a file the second way is a syntax error on its first `export`, which reads as a
      // broken asset rather than as the loader being handed the wrong shape.
      // Constants at the top of the file, then what each placed asset was handed at its call.
      const detected = [...scanParams(source.code), ...scanCallParams(source.code)];
      let found = detected;
      fileAsset.current?.dispose();
      fileAsset.current = null;
      if (source.kind === "file") {
        try {
          const asset = await loadFileAsset(source.code, threeUrl, relResolver(source), pcOpts());
          if (dead) { asset.dispose(); return; }
          fileAsset.current = asset;
          found = mergeSpecs(asset.specs, detected);
        } catch (e: any) {
          if (dead) return;
          setError(String(e?.message || e));
          setPhase("error");
          return;
        }
      }
      setSpecs(found);

      const first = Object.fromEntries(found.map((s) => [s.key, s.value]));
      importedSig.current = spanSig(found, first);
      const run = source.kind === "live"
        ? await snapshotLive(w, source.project, liveSnap, liveInfo)
        : pcStudio.current
          ? await buildPc(first, source.kind === "generation" ? source.code : undefined)
          : fileAsset.current
            ? await w.runFile(fileAsset.current.build, first)
            : await w.run(source.code, source.devUrl, first);
      if (dead) return;
      if (run.error) { setError(run.error); setPhase("error"); }
      else {
        if ("log" in run) setLog((run as { log: string[] }).log.slice(0, 20));
        setModErrors(w.applyMods(edits.mods).errors);
        if (!(source.kind === "live" && w.lookThroughGameCamera())) {
        if (!(aimRef.current && w.aimSpec(aimRef.current))) w.frameAll();
      }
        setParts(w.parts());
        setStats(w.stats());
        setPhase("ready");
      }
    })();

    return () => {
      dead = true;
      // NOT cancelAnimationFrame here. The frame loop is owned by its own effect below and runs
      // for the life of the component; cancelling its pending frame from this cleanup killed it
      // for good the first time the source changed — a black viewport with a working outliner.
      world.current?.dispose();
      if ((window as any).__edit === world.current) delete (window as any).__edit;
      world.current = null;
      pcStudio.current?.dispose();
      pcStudio.current = null;
      while (el.firstChild) el.removeChild(el.firstChild);
    };
    // Only a change of asset rebuilds the world; everything else edits the one already open.
  }, [source?.code, source?.path, source?.moduleUrls?.join("|")]);   // eslint-disable-line react-hooks/exhaustive-deps

  // ---- the sidecar ---------------------------------------------------------------------
  useEffect(() => {
    if (!source || source.kind === "generation" || (source.kind === "file" && !source.path)) {
      // A recorded run has no sidecar, but it still starts CLEAN. Leaving `saved` empty made the
      // status bar say "unsaved" the moment the editor opened, before anything had been touched.
      const e = emptyEdits("");
      setEdits(e);
      setSaved(JSON.stringify(e));
      undo.current = [];
      return;
    }
    let dead = false;
    const p = sidecarPathOf(source);
    api.wsFile(p)
      .then((f) => {
        if (dead) return;
        const e = normaliseEdits(JSON.parse(f.text || "{}"), source.path || source.project);
        setEdits(e);
        setSaved(JSON.stringify(e));
        undo.current = [];
        // A live game gets its saved edits back the moment the editor opens on it, so the tab
        // and the sidecar agree from the first frame.
        if (source.kind === "live" && (Object.keys(e.parts).length || e.world)) liveApply({ parts: e.parts, world: e.world });
      })
      .catch(() => {
        if (dead) return;
        const e = emptyEdits(source.path);
        setEdits(e);
        setSaved(JSON.stringify(e));
      });
    return () => { dead = true; };
  }, [source?.path, source?.kind, source?.project]);   // eslint-disable-line react-hooks/exhaustive-deps

  // ---- the frame loop ------------------------------------------------------------------
  useEffect(() => {
    const tick = () => {
      raf.current = requestAnimationFrame(tick);
      const w = world.current;
      if (!w) return;
      w.render();
    };
    raf.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf.current);
  }, []);

  useEffect(() => {
    const el = canvasBox.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      world.current?.resize(r.width, r.height);
      setParts((p) => (world.current ? world.current.parts() : p));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Stats and the on-screen part sizes are read on a slow beat rather than on every frame. Both
  // depend on the CAMERA — a part is 9 px until you lean in — so a value taken once at build time
  // is stale the moment anyone orbits, and the frame rate would have read zero for ever.
  useEffect(() => {
    if (phase !== "ready") return;
    const id = window.setInterval(() => {
      const w = world.current;
      if (!w || document.hidden) return;
      setStats(w.stats());
      if (overlays.sizes || w.selection.size) setParts(w.parts());
    }, 500);
    return () => window.clearInterval(id);
  }, [phase, overlays.sizes]);

  // The defect report is expensive — it welds a copy of the mesh to count duplicates — so it is
  // taken when the thing being looked at changes, not on a timer.
  useEffect(() => {
    const w = world.current;
    if (!w || phase !== "ready") { setReport(null); return; }
    const id = window.setTimeout(() => { try { setReport(w.inspect(active)); } catch { setReport(null); } }, 120);
    return () => window.clearTimeout(id);
  }, [phase, active, JSON.stringify(edits.mods), stats?.triangles]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the world's flags in step with the panel.
  useEffect(() => { world.current?.setShading(shading); }, [shading]);
  // Blender's defaults per shading mode, for the same reason: solid is for working, under a rig
  // that keeps every part readable; material shows the scene lit as the code lit it; rendered is
  // the whole world, fog and all. The two checks in the popover override this until the mode changes.
  useEffect(() => {
    setSceneLights(shading === "material" || shading === "rendered");
    setSceneWorld(shading === "rendered");
  }, [shading]);
  useEffect(() => { if (world.current) world.current.solidLight = solidLight; }, [solidLight]);
  useEffect(() => { if (world.current) world.current.solidColor = solidColor; }, [solidColor]);
  useEffect(() => {
    const w = world.current;
    if (!w) return;
    w.sceneLights = sceneLights;
    w.sceneWorld = sceneWorld;
  }, [sceneLights, sceneWorld, phase]);
  useEffect(() => {
    const w = world.current;
    if (!w) return;
    w.setOverlays(overlays);
    w.refreshNormals();
    w.refreshOrigins();
  }, [overlays]);
  useEffect(() => { world.current?.setMode(mode); bump(); }, [mode, bump]);
  useEffect(() => { world.current?.setGizmoMode(gizmoMode); }, [gizmoMode]);
  useEffect(() => {
    const w = world.current;
    if (!w) return;
    w.gizmo.enabled = gizmoOn;
    w.gizmo.show(gizmoOn && (mode === "pose" ? !!w.activeBone : w.selection.size > 0));
  }, [gizmoOn, mode, selection, activeBoneTick]);
  useEffect(() => { world.current?.setGizmoSpace(space); }, [space]);
  useEffect(() => {
    const w = world.current;
    if (!w) return;
    w.ikDepth = ikDepth;
    // Re-place the gizmo: with IK on it sits on the bone's tail, otherwise on its head.
    if (w.activeBone) w.selectBone(w.activeBone);
  }, [ikDepth]);
  useEffect(() => { if (world.current) world.current.worldEdit = edits.world ?? null; }, [edits.world]);

  // A parameter change rebuilds the asset. Debounced while a slider is being dragged, because
  // running the whole asset on every pointer move is what turns a live editor into a slideshow.
  useEffect(() => {
    if (phase !== "ready" && phase !== "error") return;
    if (!Object.keys(edits.params).length && !specs.length) return;
    window.clearTimeout(rebuildTimer.current);
    rebuildTimer.current = window.setTimeout(() => { rebuild(values, "params"); }, 70);
    return () => window.clearTimeout(rebuildTimer.current);
    // On the VALUES and the STACK, not on the whole document. Moving a part must not re-run the
    // code; changing a modifier must, because a modifier is destructive to the live geometry and
    // the only honest way to remove one is to build again from the source and re-apply the rest.
  }, [JSON.stringify(values), JSON.stringify(edits.mods)]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Playback.
  useEffect(() => {
    if (!playing || !clip) return;
    let last = performance.now();
    let f = frame;
    let id = 0;
    const step = () => {
      id = requestAnimationFrame(step);
      const now = performance.now();
      f += ((now - last) / 1000) * clip.fps;
      last = now;
      if (f > clip.end) f = clip.loop ? clip.start + (f - clip.end) : clip.end;
      const rounded = Math.round(f);
      world.current?.setFrame(rounded, edits.pose);
      setFrame(rounded);
      if (!clip.loop && f >= clip.end) setPlaying(false);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [playing, clipIdx]);   // eslint-disable-line react-hooks/exhaustive-deps

  // ---- pointer -------------------------------------------------------------------------
  const ndcOf = (e: React.PointerEvent | PointerEvent) => {
    const el = canvasBox.current!;
    const r = el.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: -(((e.clientY - r.top) / r.height) * 2 - 1), px: e.clientX - r.left, py: e.clientY - r.top };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const w = world.current;
    if (!w) return;
    host.current?.focus();
    const n = ndcOf(e);
    const el = canvasBox.current!;
    const r = el.getBoundingClientRect();
    try { el.setPointerCapture(e.pointerId); } catch { /* a nicety */ }

    // A modal transform started with G/R/S is confirmed by a click and cancelled by the right.
    if (w.gizmo.dragging && w.gizmo.isModal) {
      w.gizmo.end(e.button === 0);
      setReadout("");
      return;
    }
    if (w.nav.down(e.nativeEvent, true)) { box.current.mode = "nav"; return; }
    if (e.button !== 0) return;

    const axis = w.gizmo.hover(n, w.camera);
    if (axis) {
      w.beginDrag();
      w.gizmo.begin(n, w.camera, { w: r.width, h: r.height });
      box.current.mode = "gizmo";
      return;
    }
    box.current = { dragging: true, mode: "click", x0: n.px, y0: n.py, x1: n.px, y1: n.py, moved: false, shift: e.shiftKey };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const w = world.current;
    if (!w) return;
    const n = ndcOf(e);
    const el = canvasBox.current!;
    const r = el.getBoundingClientRect();
    const b = box.current;

    if (b.mode === "nav") { w.nav.move(e.nativeEvent, r.height); return; }
    if (b.mode === "gizmo" || (w.gizmo.dragging && w.gizmo.isModal)) {
      const d = w.gizmo.drag(n, w.camera, { w: r.width, h: r.height }, { snap: e.ctrlKey, fine: e.shiftKey });
      setReadout(d?.text || "");
      return;
    }
    if (b.dragging) {
      b.x1 = n.px; b.y1 = n.py;
      if (!b.moved && Math.hypot(b.x1 - b.x0, b.y1 - b.y0) > 4) { b.moved = true; b.mode = "box"; }
      if (b.mode === "box") setRect({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
      return;
    }
    w.gizmo.hover(n, w.camera);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const w = world.current;
    if (!w) return;
    const el = canvasBox.current!;
    try { el.releasePointerCapture(e.pointerId); } catch { /* never held */ }
    const b = box.current;

    if (b.mode === "nav") { w.nav.up(); box.current.mode = ""; return; }
    if (b.mode === "gizmo") { w.gizmo.end(true); setReadout(""); box.current.mode = ""; return; }
    if (b.mode === "box") {
      w.boxSelect({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }, b.shift);
      setRect(null);
      setParts(w.parts());
    } else if (b.mode === "click") {
      const n = ndcOf(e);
      if (mode === "pose") {
        w.selectBone(w.pickBone(n), b.shift);
        bump();
      } else {
        const key = w.pick(n);
        if (key) w.select([key], b.shift);
        else if (!b.shift) w.deselectAll();
      }
    }
    box.current = { ...b, dragging: false, mode: "", moved: false };
  };

  // The wheel zooms; with Shift it pans up and down, with Alt sideways, and a trackpad's
  // sideways scroll pans sideways on its own. Ctrl is left to mean zoom too, because a pinch on
  // a trackpad arrives as Ctrl+wheel and a pinch that panned would feel broken.
  const onWheel = (e: React.WheelEvent) => {
    const w = world.current;
    if (!w) return;
    const h = canvasBox.current?.getBoundingClientRect().height || 600;
    if (e.shiftKey) w.nav.pan(0, e.deltaY * 0.6, h);
    else if (e.altKey) w.nav.pan(e.deltaY * 0.6, 0, h);
    else {
      if (e.deltaX) w.nav.pan(-e.deltaX * 0.6, 0, h);
      if (e.deltaY) w.nav.zoom(e.deltaY);
    }
  };

  // ---- keyboard ------------------------------------------------------------------------
  const onKeyDown = (e: React.KeyboardEvent) => {
    const w = world.current;
    if (!w) return;
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    const k = e.key;
    const stop = () => { e.preventDefault(); e.stopPropagation(); };

    // A live modal transform swallows almost everything: that is the point of a modal.
    if (w.gizmo.dragging) {
      if (k === "Escape") { w.gizmo.end(false); setReadout(""); return stop(); }
      if (k === "Enter") { w.gizmo.end(true); setReadout(""); return stop(); }
      if (/^[xyz]$/i.test(k)) {
        const el = canvasBox.current!;
        const r = el.getBoundingClientRect();
        w.gizmo.reaim(k.toLowerCase() as Axis, lastNdc.current, w.camera, { w: r.width, h: r.height });
        return stop();
      }
      if (w.gizmo.key(k)) return stop();
      return;
    }

    // Blender's modal transform: press the key, then move the mouse.
    const modal = (m: GizmoMode, axis: Axis) => {
      if (mode === "pose" ? !w.activeBone : !w.selection.size) return;
      const el = canvasBox.current!;
      const r = el.getBoundingClientRect();
      setGizmoMode(m);
      w.setGizmoMode(m);
      w.beginDrag();
      w.gizmo.begin(lastNdc.current, w.camera, { w: r.width, h: r.height }, axis);
      stop();
    };
    if (k === "g" || k === "G") return modal("move", "view");
    if (k === "r" || k === "R") return modal("rotate", "view");
    if (k === "s" || k === "S") return modal("scale", "all");

    if (k === "Home") { w.frameAll(); return stop(); }
    if (k === "Delete" || k === "x" || k === "X") { deleteSelected(); return stop(); }
    if (e.shiftKey && (k === "d" || k === "D")) { duplicateSelected(); return stop(); }
    if (e.shiftKey && (k === "a" || k === "A")) { setPaletteOpen((v) => !v); return stop(); }
    if (k === "." && e.code === "NumpadDecimal") { w.frameSelected(); return stop(); }
    if (e.code === "Numpad1") { w.setView(e.ctrlKey ? "back" : "front"); return stop(); }
    if (e.code === "Numpad3") { w.setView(e.ctrlKey ? "left" : "right"); return stop(); }
    if (e.code === "Numpad7") { w.setView(e.ctrlKey ? "bottom" : "top"); return stop(); }
    if (e.code === "Numpad9") { w.nav.nudge(Math.PI, 0); return stop(); }
    if (e.code === "Numpad5") { w.nav.ortho = !w.nav.ortho; w.syncCamera(); bump(); return stop(); }
    if (e.code === "Numpad0") { w.lookThrough(); bump(); return stop(); }
    if (e.code === "Numpad4") { w.nav.nudge(0.2618, 0); return stop(); }
    if (e.code === "Numpad6") { w.nav.nudge(-0.2618, 0); return stop(); }
    if (e.code === "Numpad8") { w.nav.nudge(0, -0.2618); return stop(); }
    if (e.code === "Numpad2") { w.nav.nudge(0, 0.2618); return stop(); }
    if (e.code === "NumpadAdd") { w.nav.zoom(-120); return stop(); }
    if (e.code === "NumpadSubtract") { w.nav.zoom(120); return stop(); }

    if ((k === "a" || k === "A") && e.altKey) { w.deselectAll(); return stop(); }
    if (k === "a" || k === "A") { w.selectAll(); setParts(w.parts()); return stop(); }
    if ((k === "h" || k === "H") && e.altKey) {
      push((ed) => {
        const parts = { ...ed.parts };
        for (const key of Object.keys(parts)) if (parts[key].hidden) { const c = { ...parts[key] }; delete c.hidden; parts[key] = c; }
        return { ...ed, parts };
      });
      for (const p of w.parts()) w.setVisible(p.key, true);
      setParts(w.parts());
      return stop();
    }
    if (k === "h" || k === "H") {
      for (const key of w.selection) { w.setVisible(key, false); }
      push((ed) => {
        const parts = { ...ed.parts };
        for (const key of w.selection) parts[key] = { ...(parts[key] || {}), hidden: true };
        return { ...ed, parts };
      });
      setParts(w.parts());
      return stop();
    }
    if ((k === "z" || k === "Z") && e.shiftKey) { setOverlays((o) => ({ ...o, wireframe: !o.wireframe })); return stop(); }
    if (k === "z" || k === "Z") {
      setShading((s) => (s === "solid" ? "material" : s === "material" ? "rendered" : s === "rendered" ? "wire" : "solid"));
      return stop();
    }
    if ((k === "z" || k === "Z") && (e.ctrlKey || e.metaKey)) { stepBack(); return stop(); }
    if (k === "i" || k === "I") { insertKeyHere(); return stop(); }
    if (k === " ") { setPlaying((p) => !p); return stop(); }
    if (k === "Tab" && e.ctrlKey) { setMode((m) => (m === "object" ? "pose" : "object")); return stop(); }
    if (k === "Escape") { w.deselectAll(); return stop(); }
  };

  const lastNdc = useRef({ x: 0, y: 0 });
  useEffect(() => {
    const el = canvasBox.current;
    if (!el) return;
    const track = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      lastNdc.current = { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: -(((e.clientY - r.top) / r.height) * 2 - 1) };
    };
    el.addEventListener("pointermove", track);
    return () => el.removeEventListener("pointermove", track);
  }, []);

  // ---- actions -------------------------------------------------------------------------
  const setParam = (key: string, v: ParamValue) => {
    const spec = specs.find((s) => s.key === key);
    setEdits((e) => {
      const params = { ...e.params };
      if (spec && String(spec.value) === String(v)) delete params[key];
      else params[key] = v;
      return { ...e, params };
    });
  };
  const commitParam = () => { push((e) => e); };
  const resetParam = (key: string) => push((e) => { const p = { ...e.params }; delete p[key]; return { ...e, params: p }; });

  const addBone = () => {
    const w = world.current;
    if (!w || !w.active) return;
    const obj = w.objectOf(w.active);
    const spec = boneFromObject(w.T, obj, uniqueBoneName(edits.bones, obj?.name || "bone"));
    if (!spec) return;
    const bones = [...edits.bones, spec];
    push((e) => ({ ...e, bones }));
    w.buildRigFrom(bones, "parts", edits.pose);
    setParts(w.parts());
  };
  const removeBone = (name: string) => {
    const bones = edits.bones.filter((b) => b.name !== name);
    const pose = { ...edits.pose };
    delete pose[name];
    push((e) => ({ ...e, bones, pose }));
    world.current?.buildRigFrom(bones, world.current.rig?.mode || "parts", pose);
  };
  const rebind = (m: "parts" | "skin", method: "envelope" | "heat" = weights) => {
    world.current?.buildRigFrom(edits.bones, m, edits.pose, method);
    setParts(world.current?.parts() || []);
    bump();
  };
  const changeWeights = (wm: "envelope" | "heat") => {
    setWeights(wm);
    if (world.current?.rig?.mode === "skin") rebind("skin", wm);
  };

  // ---- baking ---------------------------------------------------------------------------
  const runBake = (kind: BakeKind, part = active, size = bakeSize) => {
    const w = world.current;
    if (!w || !part) return;
    setBaking(kind);
    setBakeNote("");
    // A beat later, so the button can say "baking…" before the main thread goes quiet.
    window.setTimeout(() => {
      try {
        const rays = prefsRef.current.bake_rays || 24;
        const baked = w.bakePart(part, kind, size, rays);
        if (!baked) { setBakeNote("no mesh under " + part); return; }
        setBakePreviews((p) => ({ ...p, [part + ":" + kind]: bakedToUrl(baked) }));
        push((e) => ({ ...e, bakes: [...(e.bakes || []).filter((b) => !(b.part === part && b.kind === kind)), { part, kind, size, rays }] }));
      } catch (e: any) {
        setBakeNote(String(e?.message || e).slice(0, 160));
      } finally {
        setBaking("");
      }
    }, 30);
  };
  // The recipe, not the pixels, is what the sidecar keeps: after a rebuild the maps are baked
  // again, once the parameter sliders have settled.
  const rebakeTimer = useRef(0);
  useEffect(() => {
    window.clearTimeout(rebakeTimer.current);
    const bakes = edits.bakes;
    if (phase !== "ready" || !bakes?.length) return;
    rebakeTimer.current = window.setTimeout(() => {
      const w = world.current;
      if (!w) return;
      for (const b of bakes) {
        try {
          const baked = w.bakePart(b.part, b.kind, b.size, b.rays || 24);
          if (baked) setBakePreviews((p) => ({ ...p, [b.part + ":" + b.kind]: bakedToUrl(baked) }));
        } catch { /* a manual bake shows the reason */ }
      }
    }, prefsRef.current.rebake_ms);
    return () => window.clearTimeout(rebakeTimer.current);
  }, [phase, JSON.stringify(edits.bakes), stats?.triangles]);   // eslint-disable-line react-hooks/exhaustive-deps
  const clearPose = () => {
    push((e) => ({ ...e, pose: {} }));
    world.current?.buildRigFrom(edits.bones, world.current.rig?.mode || "parts", {});
  };

  const MOD_ARGS: Record<Mod["op"], Record<string, number>> = {
    skin: { tol: 0.001, angle: 40, levels: 0 },
    weld: { tol: 0.001 },
    smooth: { angle: 40 },
    subdivide: { levels: 1 },
    mirror: { axis: 0 },
    solidify: { thickness: 0.05 },
    displace: { amp: 0.05, freq: 3, octaves: 3, seed: 1 },
    simplify: { cell: 0.05 },
    flip: {},
    // Catmull-Clark: `crease` is the angle above which an edge stays sharp (0 = none), `sharp`
    // for how many levels (99 = always). Bevel width is in world units.
    subsurf: { levels: 1, crease: 0, sharp: 99 },
    bevel: { width: 0.05, segments: 3, angle: 30 },
    unwrap: { angle: 66, margin: 0.02 },
    remesh: { res: 48 },
    relax: { iterations: 5 },
  };
  const addMod = (op: Mod["op"]) => {
    // `skin` merges the whole asset by nature, so it never takes a part as its target.
    const target = op === "skin" ? "" : active;
    push((e) => ({ ...e, mods: [...e.mods, { op, target, args: { ...MOD_ARGS[op] } }] }));
  };
  const removeMod = (i: number) => push((e) => ({ ...e, mods: e.mods.filter((_, k) => k !== i) }));
  const toggleMod = (i: number) => push((e) => ({
    ...e, mods: e.mods.map((m, k) => (k === i ? { ...m, off: !m.off } : m)),
  }));
  const setModArg = (i: number, key: string, v: number) => setEdits((e) => ({
    ...e, mods: e.mods.map((m, k) => (k === i ? { ...m, args: { ...m.args, [key]: v } } : m)),
  }));

  const ensureClip = (): Clip => {
    if (clip) return clip;
    const c: Clip = { name: "action", fps: 24, start: 0, end: 48, loop: true, tracks: [] };
    push((e) => ({ ...e, clips: [...e.clips, c] }));
    setShowTimeline(true);
    return c;
  };

  const insertKeyHere = () => {
    const w = world.current;
    if (!w) return;
    const c = ensureClip();
    const next: Clip = JSON.parse(JSON.stringify(c));
    if (mode === "pose" && w.activeBone) {
      const pose = w.posedNow()[w.activeBone] || [0, 0, 0];
      for (const ax of [0, 1, 2] as const) insertKey(next, w.activeBone, "rot", ax, frame, pose[ax]);
    } else {
      for (const key of w.selection) {
        const o = w.objectOf(key);
        if (!o) continue;
        for (const ax of [0, 1, 2] as const) {
          insertKey(next, key, "pos", ax, frame, [o.position.x, o.position.y, o.position.z][ax]);
          insertKey(next, key, "rot", ax, frame, [o.rotation.x, o.rotation.y, o.rotation.z][ax]);
        }
      }
    }
    push((e) => ({ ...e, clips: e.clips.map((x, i) => (i === clipIdx ? next : x)) }));
    if (w) w.clip = next;
    setShowTimeline(true);
  };

  const deleteKeyHere = () => {
    if (!clip) return;
    const next: Clip = JSON.parse(JSON.stringify(clip));
    const target = mode === "pose" ? active || world.current?.activeBone || "" : active;
    removeKeysAt(next, target, frame);
    push((e) => ({ ...e, clips: e.clips.map((x, i) => (i === clipIdx ? next : x)) }));
    if (world.current) world.current.clip = next;
  };

  useEffect(() => { if (world.current) world.current.clip = clip; }, [clip]);

  const gotoFrame = (f: number) => {
    setFrame(f);
    world.current?.setFrame(f, edits.pose);
  };

  // ---- placing, duplicating and removing ------------------------------------------------
  //
  // This is the half of an editor that a viewer is not, and the reason it did not exist before is
  // that a procedural game has nowhere to put the answer: the world is a function, it runs again
  // on the next reload, and anything added to the scene is gone. So a placement lives in the
  // sidecar beside "move this part, hide that one", and is put back after the code has built.
  const [placeNote, setPlaceNote] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);

  /** A project-relative path, as a URL this window can actually fetch: through the game's own dev
   *  server when there is one, and through the Studio's file proxy when there is not. */
  const projUrl = useCallback((rel: string) => {
    if (!source) return "";
    const root = (source.project || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const dev = (source.devUrl || "").replace(/\/+$/, "");
    const clean = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
    return dev ? dev + "/" + clean : api.wsRaw(root + "/" + clean, source.project);
  }, [source]);

  const resolveRef = useCallback(async (ref: PlacedRef): Promise<any> => {
    const w = world.current;
    if (!w) return null;
    if (ref.kind === "code" && ref.file) {
      // The game's OWN builder, called in the editor's scene. Not a copy of it — the module the
      // game loads, so what you place is what will ship. Which server has that module, which
      // entry in it this is, which function builds it and what that function needs handed to it
      // are all one question, answered in one place: see assetOpen.ts.
      const got = await w.openRef({
        type: ref.spec ? "spec" : "code",
        file: ref.file, export: ref.export, key: ref.key || "",
        table: ref.table || "", index: ref.index ?? -1,
        root: ref.root || "", deps: ref.deps || [],
      });
      if (got.object) return got.object;
      throw new Error(got.tried.slice(0, 3).join("; ") || `${ref.export || "default"} built nothing`);
    }
    if (ref.kind === "model" && ref.url) {
      // Through the Studio, not through the game's own server: the file comes back with its
      // compression already taken out, and the loader comes back bound to this three. Neither
      // needs anything of the game, which is the point — a Draco model in a PlayCanvas project
      // used to be unopenable here, and it is a file like any other.
      return await w.loadGLB(api.engineModelUrl(source?.project || "", ref.url));
    }
    return null;
  }, [projUrl]);

  resolveRefRef.current = resolveRef;

  const placeRef = useCallback(async (ref: PlacedRef, name: string) => {
    const w = world.current;
    if (!w) return;
    const id = "p" + Math.random().toString(36).slice(2, 9);
    const item: PlacedItem = { id, name, ref, pos: w.dropPoint(), rot: [0, 0, 0], scale: [1, 1, 1] };
    const r = await w.applyPlacedDoc([item], resolveRef);
    if (!r.added) { setPlaceNote(r.errors[0] || "could not place that"); return; }
    setPlaceNote("");
    push((e) => ({ ...e, placed: [...(e.placed || []), item] }));
    setParts(w.parts());
    setStats(w.stats());
  }, [resolveRef, push]);

  /** Delete means delete for something the editor put there, and HIDE for something the game's
   *  own code built — because the code will build it again next run, and a sidecar that claimed
   *  otherwise would be lying to you every reload. */
  const deleteSelected = useCallback(() => {
    const w = world.current;
    if (!w || !selection.length) return;
    const gone: string[] = [];
    const hid: string[] = [];
    for (const k of selection) {
      const o = w.objectOf(k);
      const pid = o ? placedIdOf(o) : "";
      const r = w.removeKey(k);
      if (r.removed && pid) gone.push(pid);
      else if (r.hidden) hid.push(k);
    }
    if (!gone.length && !hid.length) return;
    push((e) => {
      const parts = { ...e.parts };
      for (const k of hid) parts[k] = { ...(parts[k] || {}), hidden: true };
      return { ...e, parts, placed: (e.placed || []).filter((x) => !gone.includes(x.id)) };
    });
    setPlaceNote(hid.length ? `${hid.length} hidden — the game builds those, so they cannot be removed, only hidden`
                            : `${gone.length} removed`);
    setParts(w.parts());
  }, [selection, push]);

  const duplicateSelected = useCallback(() => {
    const w = world.current;
    if (!w || !active) return;
    const src = w.objectOf(active);
    const srcId = src ? placedIdOf(src) : "";
    const origin = srcId ? (edits.placed || []).find((x) => x.id === srcId) : null;
    const made = w.duplicateKey(active);
    if (!made) return;
    const o = made.object;
    const item: PlacedItem = {
      id: String(o.userData.studioPlaced), name: o.name || "copy",
      // A copy of something the editor placed repeats its recipe. A copy of something the GAME
      // built cannot — there is no recipe here — so it is stored as "another one of that", and
      // the applier clones it after the game has built the original.
      ref: origin ? origin.ref : { kind: "clone", of: active },
      pos: [o.position.x, o.position.y, o.position.z],
      rot: [o.rotation.x, o.rotation.y, o.rotation.z],
      scale: [o.scale.x, o.scale.y, o.scale.z],
    };
    push((e) => ({ ...e, placed: [...(e.placed || []), item] }));
    setPlaceNote("");
    setParts(w.parts());
    setStats(w.stats());
  }, [active, edits.placed, push]);

  // ---- saving --------------------------------------------------------------------------
  const save = async () => {
    if (!source || !canWrite) return;
    setSaving(true);
    setSaveNote("");
    try {
      const notes: string[] = [];
      // Parameters go back into the source as one changed number each; overrides go beside it.
      if (Object.keys(edits.params).length) {
        const file = await api.wsFile(source.path);
        const r = applyParams(file.text || "", edits.params, specs);
        if (r.changed.length) {
          await api.wsWrite(source.path, r.source);
          notes.push(r.changed.length + " parameter" + (r.changed.length === 1 ? "" : "s") + " written to the file");
        }
        if (r.skipped.length) {
          notes.push(r.skipped.length + " skipped — the file changed under the editor; reopen it");
        }
      }
      const doc: Edits = { ...edits, asset: source.kind === "live" ? source.project : source.path, updated: Date.now() / 1000 };
      const body = countEdits(doc) - Object.keys(doc.params).length > 0 || doc.clips.length
        ? JSON.stringify(doc, null, 2) : "";
      if (body) {
        await api.wsWrite(sidecarPathOf(source), body);
        notes.push(source.kind === "live"
          ? "saved as studio.edits.json at the game's root — it applies them with applyEdits(scene, edits) from forge-ops.js"
          : "edits saved beside the asset");
      }
      setSaved(JSON.stringify(edits));
      setSaveNote(notes.join(" · ") || "nothing to write");
    } catch (e: any) {
      setSaveNote("could not save: " + String(e?.message || e).slice(0, 120));
    } finally {
      setSaving(false);
      window.setTimeout(() => setSaveNote(""), 6000);
    }
  };

  // ---- derived -------------------------------------------------------------------------
  const w = world.current;
  const activeObj = w && active ? w.objectOf(active) : null;
  const activeBone = w?.activeBone || "";
  const extra = w && active ? w.extraOf(active) : null;
  const cameraKeys = w ? w.cameras() : [];
  const camFrame = w?.cameraFrame() || null;
  // Blender's corner text: what you are looking through, and how.
  const viewLabel = camFrame
    ? "Camera · " + camFrame.name
    : (w?.nav.axisView ? VIEW_LABEL[w.nav.axisView] || w.nav.axisView : "User") + (w?.nav.ortho ? " orthographic" : " perspective");
  const selSet = useMemo(() => new Set(selection), [selection]);
  const boneSel = w ? w.boneSelection : new Set<string>();
  const smallParts = parts.filter((p) => p.px > 0 && p.px < 24).length;

  const pickTool = (m: GizmoMode | "select") => {
    if (m === "select") { setGizmoOn(false); return; }
    setGizmoOn(true);
    setGizmoMode(m);
  };
  const tools: Tool[] = [
    { id: "select", icon: <MousePointer2 size={14} />, label: "Select — click a part, drag a box", key: "click",
      active: !gizmoOn, onClick: () => pickTool("select") },
    { id: "move", icon: <Move size={14} />, label: "Move", key: "G", active: gizmoOn && gizmoMode === "move", onClick: () => pickTool("move") },
    { id: "rotate", icon: <RotateCw size={14} />, label: "Rotate", key: "R", active: gizmoOn && gizmoMode === "rotate", onClick: () => pickTool("rotate") },
    { id: "scale", icon: <Scaling size={14} />, label: "Scale", key: "S", active: gizmoOn && gizmoMode === "scale", onClick: () => pickTool("scale") },
    { id: "add", icon: <Plus size={14} />, label: "Add — a shape, a light, or one of this project's own assets",
      key: "Shift+A", sep: true, active: paletteOpen, onClick: () => setPaletteOpen((v) => !v) },
    { id: "dup", icon: <CopyPlus size={14} />, label: "Duplicate the selection", key: "Shift+D",
      disabled: !active, onClick: duplicateSelected },
    { id: "del", icon: <Trash2 size={14} />, label: "Remove — or hide, when the game's code made it",
      key: "X", disabled: !selection.length, onClick: deleteSelected },
    { id: "frameSel", icon: <Focus size={14} />, label: "Frame the selection", key: "numpad .", sep: true,
      disabled: !selection.length, onClick: () => w?.frameSelected() },
    { id: "frameAll", icon: <Maximize2 size={14} />, label: "Frame everything", key: "Home", onClick: () => w?.frameAll() },
    { id: "xray", icon: overlays.xray ? <EyeOff size={14} /> : <Eye size={14} />, sep: true,
      label: "X-ray — see through the surface", active: overlays.xray,
      onClick: () => setOverlays((o) => ({ ...o, xray: !o.xray })) },
    { id: "wire", icon: <Grid3x3 size={14} />, label: "Wireframe over the surface", key: "Shift+Z",
      active: overlays.wireframe, onClick: () => setOverlays((o) => ({ ...o, wireframe: !o.wireframe })) },
    { id: "faces", icon: <Shapes size={14} />, label: "Face orientation — blue is front, red is back",
      active: overlays.faces, onClick: () => setOverlays((o) => ({ ...o, faces: !o.faces })) },
    { id: "sizes", icon: <Ruler size={14} />, label: "Sizes on screen — what is too small to judge",
      active: overlays.sizes, onClick: () => setOverlays((o) => ({ ...o, sizes: !o.sizes })) },
    { id: "bone", icon: <BoneIcon size={14} />, label: "Bone from the selected part", sep: true,
      disabled: !active, onClick: addBone },
    { id: "pose", icon: <PersonStanding size={14} />, label: "Pose mode", key: "Ctrl+Tab",
      active: mode === "pose", disabled: !edits.bones.length,
      onClick: () => setMode(mode === "pose" ? "object" : "pose") },
    { id: "ik", icon: <Link2 size={14} />, label: "Inverse kinematics — move a bone's tip and the chain above it follows (reach in the Rig panel)",
      active: ikDepth > 0, disabled: mode !== "pose",
      onClick: () => { setIkDepth(ikDepth > 0 ? 0 : 2); setGizmoMode("move"); setGizmoOn(true); } },
    { id: "key", icon: <Diamond size={14} />, label: "Insert a keyframe here", key: "I",
      disabled: !active && !activeBone, onClick: insertKeyHere },
  ];

  if (!source) {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-muted">
        <Box size={26} className="opacity-40" />
        <div className="text-sm">Pick an asset to edit.</div>
        <div className="text-[11px] max-w-md text-center leading-relaxed opacity-80">
          Choose a generation from the strip below, or open a source file — a file can be written
          back to, so its constants become sliders that save.
        </div>
      </div>
    );
  }

  return (
    <div ref={host} tabIndex={0} onKeyDown={onKeyDown}
      className="absolute inset-0 flex flex-col outline-none bg-bg">
      {/* ---------------------------------------------------------------- header */}
      <div className="h-9 shrink-0 flex items-center gap-1.5 px-2 border-b border-line bg-panel">
        <Choice value={mode} onChange={(m) => setMode(m)}
          options={[
            { v: "object" as Mode, label: "Object", hint: "Move, rotate and scale the parts" },
            { v: "pose" as Mode, label: "Pose", hint: "Pose the armature (Ctrl+Tab)" },
          ]} />

        <div className="flex items-center gap-0.5 ml-1">
          {([["move", Move], ["rotate", RotateCw], ["scale", Scaling]] as const).map(([m, Icon]) => (
            <button key={m} onClick={() => setGizmoMode(m)} title={m + "  (" + m[0].toUpperCase() + ")"}
              className={cls("p-1.5 rounded-md", gizmoMode === m ? "bg-brand/20 text-text" : "text-muted hover:bg-panel2")}>
              <Icon size={13} />
            </button>
          ))}
        </div>
        <button onClick={() => setSpace(space === "global" ? "local" : "global")}
          title="The frame the gizmo uses" className="chip">{space}</button>

        <span className={cls("text-[11px] truncate max-w-[16rem] ml-1", source.kind === "live" ? "text-ok" : "text-muted")} title={source.path || source.label}>
          {source.kind === "file" ? <FileCode size={11} className="inline mr-1 -mt-0.5" />
            : source.kind === "live" ? <Radio size={11} className="inline mr-1 -mt-0.5" />
            : <Sparkles size={11} className="inline mr-1 -mt-0.5" />}
          {source.label}
        </span>
        {source.kind === "live" && (
          <button onClick={resnap} title="Take the game's scene again. The game keeps running while you edit; this catches up with it."
            className="chip flex items-center gap-1"><RefreshCw size={11} /> refresh</button>
        )}
        {liveNote && <span className="chip text-warn border-warn/40 max-w-[22rem] truncate" title={liveNote}>{liveNote}</span>}

        <div className="ml-auto flex items-center gap-1.5">
          {readout && <span className="chip text-brand border-brand/40 bg-brand/10 font-mono">{readout}</span>}
          {dirty && (
            <button onClick={save} disabled={saving || !canWrite}
              title={canWrite ? "Write the parameters into the file and the edits beside it"
                : "A recorded run has no file to write to. Open the source to save."}
              className={cls("chip flex items-center gap-1",
                canWrite ? "text-ok border-ok/40 bg-ok/10 hover:bg-ok/20" : "opacity-50")}>
              {saving ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
              save
            </button>
          )}
          <button onClick={stepBack} disabled={!undo.current.length} title="Undo (Ctrl+Z)"
            className={cls("chip", undo.current.length ? "" : "opacity-40")}><Undo2 size={11} /></button>
          <button onClick={() => setSideOpen(!sideOpen)} title={sideOpen ? "Hide the side panel" : "Show the side panel"}
            className={cls("chip", sideOpen ? "" : "text-muted/60")}><PanelRight size={11} /></button>

          <Popover label="keys" icon={<CircleHelp size={11} />} width={360}>
            <div className="text-[10px] uppercase tracking-wide text-muted/70 px-1.5 pt-0.5 pb-1">How to move around</div>
            {KEYMAP.map(([k, v]) => (
              <div key={k} className="grid grid-cols-[5.2rem_1fr] gap-2 px-1.5 py-[3px] text-[11px] leading-snug">
                <span className="text-text">{k}</span>
                <span className="text-muted">{v}</span>
              </div>
            ))}
          </Popover>

          <Popover label="Overlays" icon={<Grid3x3 size={11} />} active={overlays.wireframe || overlays.faces || overlays.normals}>
            <div className="text-[10px] uppercase tracking-wide text-muted/70 px-1.5 pt-0.5">Guides</div>
            <Check label="Floor grid" on={overlays.grid} onChange={(v) => setOverlays((o) => ({ ...o, grid: v }))} />
            <Check label="Axes" on={overlays.axes} onChange={(v) => setOverlays((o) => ({ ...o, axes: v }))} />
            <Check label="Origins" on={overlays.origins} onChange={(v) => setOverlays((o) => ({ ...o, origins: v }))} />
            <div className="text-[10px] uppercase tracking-wide text-muted/70 px-1.5 pt-1.5">Geometry</div>
            <Check label="Wireframe" on={overlays.wireframe} onChange={(v) => setOverlays((o) => ({ ...o, wireframe: v }))}
              hint="Shift+Z. The edges over the shaded surface." />
            <Check label="Face orientation" on={overlays.faces} onChange={(v) => setOverlays((o) => ({ ...o, faces: v }))}
              hint="Blue is the front of a face, red is the back. Inverted winding shows in no other pass." />
            <Check label="Normals" on={overlays.normals} onChange={(v) => setOverlays((o) => ({ ...o, normals: v }))}
              hint="A short line out of every face." />
            <Check label="X-ray" on={overlays.xray} onChange={(v) => setOverlays((o) => ({ ...o, xray: v }))}
              hint="See through the surface, to reach a bone or check a limb inside a body." />
            <div className="text-[10px] uppercase tracking-wide text-muted/70 px-1.5 pt-1.5">Objects</div>
            <Check label="Outline selected" on={overlays.outline} onChange={(v) => setOverlays((o) => ({ ...o, outline: v }))} />
            <Check label="Bones" on={overlays.bones} onChange={(v) => setOverlays((o) => ({ ...o, bones: v }))} />
            <Check label="Bones in front" on={overlays.bonesInFront} onChange={(v) => setOverlays((o) => ({ ...o, bonesInFront: v }))} />
            <Check label="Sizes on screen" on={overlays.sizes} onChange={(v) => setOverlays((o) => ({ ...o, sizes: v }))}
              hint="The pixel size of each part. Under about 24 px nothing about a part can honestly be judged." />
            <Check label="Lights and cameras" on={overlays.extras} onChange={(v) => setOverlays((o) => ({ ...o, extras: v }))}
              hint="Icons for what has no surface, so it can be seen, picked and moved." />
          </Popover>

          <Popover label={shading} icon={<Eye size={11} />} width={210}>
            <Choice value={shading} onChange={(v) => setShading(v)}
              options={[
                { v: "wire" as Shading, label: "Wire" },
                { v: "solid" as Shading, label: "Solid" },
                { v: "material" as Shading, label: "Material" },
                { v: "rendered" as Shading, label: "Render" },
              ]} />
            {(w?.hasSceneLights || w?.hasSceneWorld) && (
              <>
                <div className="text-[10px] uppercase tracking-wide text-muted/70 px-1.5 pt-1.5">Scene</div>
                {w?.hasSceneLights && (
                  <Check label="Scene lights" on={sceneLights} onChange={setSceneLights}
                    hint="Light it with the lights the code made, instead of the studio rig." />
                )}
                {w?.hasSceneWorld && (
                  <Check label="Scene world" on={sceneWorld} onChange={setSceneWorld}
                    hint="The background, fog and environment the code set." />
                )}
              </>
            )}
            {shading === "solid" && (
              <>
                <div className="text-[10px] uppercase tracking-wide text-muted/70 px-1.5 pt-1.5">Lighting</div>
                <Choice value={solidLight} onChange={(v) => setSolidLight(v)}
                  options={[
                    { v: "studio" as SolidLight, label: "Studio", hint: "The three-point rig the forge photographs with" },
                    { v: "matcap" as SolidLight, label: "Matcap", hint: "Colour and light stop competing with shape" },
                    { v: "flat" as SolidLight, label: "Flat", hint: "No shading at all, so only the colour is left" },
                  ]} />
                {solidLight !== "matcap" && (
                  <>
                    <div className="text-[10px] uppercase tracking-wide text-muted/70 px-1.5 pt-1.5">Colour</div>
                    <Choice value={solidColor} onChange={(v) => setSolidColor(v)}
                      options={[
                        { v: "material" as SolidColor, label: "Material", hint: "Each part's own base colour and colour map" },
                        { v: "single" as SolidColor, label: "Single", hint: "One grey over everything, so only form is left" },
                      ]} />
                  </>
                )}
              </>
            )}
          </Popover>
        </div>
      </div>

      {notice && <div className="px-3 py-1 text-[11px] text-warn bg-warn/10 border-b border-warn/30 shrink-0">{notice}</div>}
      {saveNote && <div className="px-3 py-1 text-[11px] text-ok bg-ok/10 border-b border-ok/30 shrink-0">{saveNote}</div>}

      {/* ---------------------------------------------------------------- body */}
      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 flex flex-col">
          <div className="flex-1 min-h-0 relative overflow-hidden">
            <div ref={canvasBox} className="absolute inset-0"
              onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp} onWheel={onWheel} onContextMenu={(e) => e.preventDefault()} />

            {/* The hidden PlayCanvas studio lives here when the asset is PlayCanvas: a real
                application on a real (invisible) canvas, because a mesh needs a graphics device. */}
            <div ref={pcHost} aria-hidden className="absolute left-0 top-0 w-16 h-16 opacity-0 pointer-events-none overflow-hidden" />

            <Toolbar tools={tools} open={toolsOpen} onOpen={setToolsOpen} />

            {paletteOpen && (
              <Palette project={source.project} root={source.assetRoot || ""} onClose={() => setPaletteOpen(false)}
                onPlace={(ref, name) => { void placeRef(ref, name); }} note={placeNote} />
            )}

            {/* box select */}
            {rect && (
              <div className="absolute border border-brand/80 bg-brand/10 pointer-events-none"
                style={{
                  left: Math.min(rect.x0, rect.x1), top: Math.min(rect.y0, rect.y1),
                  width: Math.abs(rect.x1 - rect.x0), height: Math.abs(rect.y1 - rect.y0),
                }} />
            )}

            {/* the pixel size of each part, where the forge would have measured it */}
            {overlays.sizes && parts.filter((p) => !p.at.behind && p.px > 0).map((p) => (
              <div key={p.key} className={cls("absolute -translate-x-1/2 -translate-y-full px-1 rounded text-[9px] tabular-nums pointer-events-none",
                p.px < 24 ? "bg-warn/80 text-bg" : "bg-black/55 text-white/80")}
                style={{ left: p.at.x, top: p.at.y - 2 }}>
                {p.px}px
              </div>
            ))}

            {/* Blender's passepartout: the camera's frame, and everything outside it dimmed. */}
            {camFrame && (
              <div className="absolute pointer-events-none border border-white/45"
                style={{ left: camFrame.x, top: camFrame.y, width: camFrame.w, height: camFrame.h, boxShadow: "0 0 0 4000px rgba(8,10,14,0.58)" }} />
            )}
            <div className={cls("absolute top-2 text-[11px] text-white/75 pointer-events-none select-none", toolsOpen ? "left-12" : "left-10")}
              style={{ textShadow: "0 1px 2px rgba(0,0,0,.8)" }}>
              {viewLabel}
            </div>

            <div className="absolute top-2 right-2">
              <NavGizmo theta={w?.nav.theta ?? 0} phi={w?.nav.phi ?? 1} view={w?.nav.axisView || ""}
                ortho={!!w?.nav.ortho} hasCamera={cameraKeys.length > 0} cameraOn={!!camFrame}
                onOrbit={(dx, dy) => w?.nav.orbit(dx, dy)}
                onPick={(n) => { w?.setView(n); bump(); }}
                onZoom={(dy) => w?.nav.zoom(dy)}
                onPan={(dx, dy) => w?.nav.pan(dx, dy, canvasBox.current?.getBoundingClientRect().height || 600)}
                onCamera={() => { w?.lookThrough(); bump(); }}
                onOrtho={() => { if (w) { w.nav.ortho = !w.nav.ortho; w.syncCamera(); bump(); } }} />
            </div>

            {(phase === "engine" || phase === "build") && (
              <div className="absolute inset-0 flex items-center justify-center gap-2 text-muted text-xs bg-bg/70">
                <Loader2 size={14} className="animate-spin" />
                {phase === "engine" ? "loading the project's engine…" : "running the asset…"}
              </div>
            )}
            {phase === "error" && (
              <div className="absolute inset-0 flex items-start justify-center p-6 bg-bg/85 overflow-auto">
                <div className="max-w-2xl">
                  <div className="flex items-center gap-2 text-danger text-sm mb-2">
                    <AlertTriangle size={15} /> the asset did not build
                  </div>
                  <pre className="text-[11px] text-muted whitespace-pre-wrap font-mono leading-relaxed">{error}</pre>
                </div>
              </div>
            )}

            {/* a small honest note when most of the model is too small to judge */}
            {phase === "ready" && smallParts > 0 && !overlays.sizes && (
              <button onClick={() => setOverlays((o) => ({ ...o, sizes: true }))}
                className="absolute bottom-2 left-2 chip text-warn border-warn/40 bg-warn/10">
                {smallParts} part{smallParts === 1 ? "" : "s"} under 24px — too small to judge
              </button>
            )}
            {log.length > 0 && (
              <div className="absolute bottom-2 right-2 max-w-[22rem] text-[10px] text-muted/70 font-mono text-right leading-snug pointer-events-none">
                {log.slice(-3).map((l, i) => <div key={i} className="truncate">{l}</div>)}
              </div>
            )}
          </div>

          {showTimeline && (
            <div className="h-24 shrink-0 border-t border-line">
              <Timeline clip={clip} frame={frame} playing={playing} onFrame={gotoFrame} onPlay={setPlaying}
                onKey={insertKeyHere} onDeleteKey={deleteKeyHere}
                target={mode === "pose" ? activeBone : active}
                onRange={(s, en) => push((e) => ({
                  ...e, clips: e.clips.map((c, i) => (i === clipIdx ? { ...c, start: s, end: en } : c)),
                }))} />
            </div>
          )}
        </div>

        {/* ---------------------------------------------------------------- right */}
        {sideOpen && (
        <aside className="w-[19rem] shrink-0 border-l border-line bg-panel flex flex-col min-h-0">
          <div className="h-[42%] min-h-0 border-b border-line">
            <Outliner parts={parts} selection={selSet} active={active} filter={filter} onFilter={setFilter}
              onSelect={(k, add) => { w?.select([k], add); }}
              onFocus={(k) => { w?.select([k]); w?.frameSelected(); }}
              onToggle={(k, on) => {
                w?.setVisible(k, on);
                push((e) => ({ ...e, parts: { ...e.parts, [k]: { ...(e.parts[k] || {}), hidden: !on } } }));
                setParts(w?.parts() || []);
              }} />
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto">
            <Section title="Transform" defaultOpen>
              {activeObj ? (
                <>
                  <Vec3Field label="Location" value={[activeObj.position.x, activeObj.position.y, activeObj.position.z]}
                    onChange={(v) => { activeObj.position.set(v[0], v[1], v[2]); bump(); }}
                    onCommit={() => commitTransform()} />
                  <Vec3Field label="Rotation" unit="rad"
                    value={[activeObj.rotation.x, activeObj.rotation.y, activeObj.rotation.z]}
                    onChange={(v) => { activeObj.rotation.set(v[0], v[1], v[2]); bump(); }}
                    onCommit={() => commitTransform()} />
                  <Vec3Field label="Scale" value={[activeObj.scale.x, activeObj.scale.y, activeObj.scale.z]}
                    onChange={(v) => { activeObj.scale.set(v[0], v[1], v[2]); bump(); }}
                    onCommit={() => commitTransform()} />
                  {edits.parts[active] && (
                    <button onClick={() => { w?.resetPart(active); push((e) => { const p = { ...e.parts }; delete p[active]; return { ...e, parts: p }; }); }}
                      className="w-full h-6 rounded border border-line bg-panel2 text-[11px] text-muted hover:text-text">
                      Back to what the code built
                    </button>
                  )}
                </>
              ) : (
                <div className="text-[11px] text-muted">Nothing selected.</div>
              )}
            </Section>

            {extra?.light && (
              <Section title="Light" defaultOpen right={<Sun size={11} className="text-muted" />}>
                <LightPanel light={extra.light}
                  onChange={(p, v) => { w?.setProp(active, p, v); bump(); }}
                  onCommit={() => commitProps(["color", "intensity", "distance", "decay", "angle", "penumbra", "shadow"])} />
              </Section>
            )}
            {extra?.camera && (
              <Section title="Camera" defaultOpen right={<Video size={11} className="text-muted" />}>
                <CameraPanel camera={extra.camera} looking={w?.nav.through === active}
                  onChange={(p, v) => { w?.setProp(active, p, v); bump(); }}
                  onCommit={() => commitProps(["fov", "zoom", "near", "far"])}
                  onLook={() => { w?.lookThrough(active); bump(); }} />
              </Section>
            )}

            <Section title={"World" + (edits.world ? " ·" : "")} defaultOpen={false}>
              <WorldPanel base={w?.assetWorldSpec() || null} world={edits.world}
                onChange={(wd) => {
                  push((e) => { const n = { ...e }; if (wd) n.world = wd; else delete n.world; return n; });
                  if (w) w.worldEdit = wd || null;
                  // The world shows only under the scene's own world, so switch that on rather
                  // than let a change land on nothing visible.
                  setSceneWorld(true);
                  if (wd) liveApply({ world: wd });
                }} />
            </Section>

            <Section title={"Parameters" + (specs.length ? " (" + specs.length + ")" : "")} defaultOpen
              right={<Sliders size={11} className="text-muted" />}>
              <div className="-mx-2">
                <ParamsPanel specs={specs} values={values} dirty={dirtyParams} canSave={canWrite}
                  onChange={setParam} onCommit={commitParam} onReset={resetParam}
                  note={canWrite ? "" : "Opened from a recorded run: parameter changes are live only."} />
              </div>
            </Section>

            <Section title={"Mesh" + (edits.mods.length ? " (" + edits.mods.length + ")" : "")} defaultOpen={false}
              right={<Shapes size={11} className="text-muted" />}>
              <div className="-mx-2">
                <MeshPanel report={report} mods={edits.mods} target={active} errors={modErrors}
                  onAdd={addMod} onRemove={removeMod} onToggle={toggleMod} onArg={setModArg} />
              </div>
            </Section>

            <Section title={"Bake" + (edits.bakes?.length ? " (" + edits.bakes.length + ")" : "")} defaultOpen={false}>
              <BakePanel part={active} size={bakeSize} onSize={setBakeSize} busy={baking} note={bakeNote}
                previews={{ ao: bakePreviews[active + ":ao"], curvature: bakePreviews[active + ":curvature"], normal: bakePreviews[active + ":normal"] }}
                onBake={(k) => runBake(k)} />
            </Section>

            <Section title="Rig" defaultOpen={false} right={<BoneIcon size={11} className="text-muted" />}>
              <div className="-mx-2">
                <RigPanel bones={edits.bones} selected={boneSel} active={activeBone}
                  mode={w?.rig?.mode || "parts"} canAdd={!!active} hasPose={!!Object.keys(edits.pose).length}
                  onSelect={(n, add) => { w?.selectBone(n, add); bump(); }}
                  onAdd={addBone} onRemove={removeBone} onBind={(m) => rebind(m)}
                  weights={weights} onWeights={changeWeights}
                  onMode={(m) => setMode(m)} onClearPose={clearPose} />
              </div>
              {mode === "pose" && (
                <div className="flex items-center gap-1.5 pt-1.5">
                  <span className="w-[42%] shrink-0 text-[11px] text-muted" title="How many bones above the selected one may move when its tip is dragged. 0 turns inverse kinematics off.">IK reach</span>
                  <div className="flex-1 min-w-0">
                    <NumField value={ikDepth} min={0} max={6} step={1} decimals={0} bar
                      onChange={(v) => setIkDepth(Math.max(0, Math.min(6, Math.round(v))))} />
                  </div>
                </div>
              )}
            </Section>

            <Section title="Animation" defaultOpen={false}>
              <div className="flex items-center gap-1">
                <button onClick={() => { ensureClip(); setShowTimeline(true); }}
                  className="flex-1 h-6 rounded border border-line bg-panel2 text-[11px] hover:border-brand/50">
                  {clip ? "Show timeline" : "New clip"}
                </button>
                {edits.clips.length > 1 && (
                  <select value={clipIdx} onChange={(e) => setClipIdx(Number(e.target.value))}
                    className="h-6 rounded bg-panel2 border border-line text-[11px] px-1">
                    {edits.clips.map((c, i) => <option key={i} value={i}>{c.name}</option>)}
                  </select>
                )}
              </div>
              {clip && (
                <div className="grid grid-cols-2 gap-1">
                  <NumField label="fps" value={clip.fps} step={1} decimals={0}
                    onChange={(v) => push((e) => ({ ...e, clips: e.clips.map((c, i) => (i === clipIdx ? { ...c, fps: Math.max(1, Math.round(v)) } : c)) }))} />
                  <button onClick={() => push((e) => ({ ...e, clips: e.clips.map((c, i) => (i === clipIdx ? { ...c, loop: !c.loop } : c)) }))}
                    className={cls("h-6 rounded border text-[11px]", clip.loop ? "border-brand/50 bg-brand/15 text-text" : "border-line bg-panel2 text-muted")}>
                    {clip.loop ? "loop" : "once"}
                  </button>
                  <div className="col-span-2 text-[10px] text-muted">
                    {keyFrames(clip).length} keyframe{keyFrames(clip).length === 1 ? "" : "s"} on {clip.tracks.length} track{clip.tracks.length === 1 ? "" : "s"}
                  </div>
                </div>
              )}
            </Section>
          </div>
        </aside>
        )}
      </div>

      <StatsBar stats={stats} gridCell={w?.gridCell ?? 1} mode={mode} note={dirty ? "unsaved" : ""}
        hint="orbit: drag the axes, or middle-drag · pan: Shift+middle · zoom: wheel · every key under ? keys" />
    </div>
  );

  /** Take the running game's scene again, and put the edits back on top of it. */
  async function resnap() {
    const w = world.current;
    if (!w || !source || source.kind !== "live") return;
    setPhase("build");
    const r = await snapshotLive(w, source.project, liveSnap, liveInfo);
    if (r.error) { setError(r.error); setPhase("error"); return; }
    w.applyOverrides(edits);
    setModErrors(w.applyMods(edits.mods).errors);
    setParts(w.parts());
    setStats(w.stats());
    setPhase("ready");
  }

  /** Record what a light or camera panel just changed, read back off the live object. */
  function commitProps(fields: string[]) {
    const o = activeObj;
    if (!o || !active) return;
    const patch: Record<string, number | string | boolean> = {};
    for (const f of fields) {
      if (f === "color") { if (o.color?.getHexString) patch.color = "#" + o.color.getHexString(); }
      else if (f === "shadow") patch.shadow = !!o.castShadow;
      else if (typeof o[f] === "number") patch[f] = r5(o[f]);
    }
    push((e) => ({ ...e, parts: { ...e.parts, [active]: { ...(e.parts[active] || {}), ...patch } } }));
    liveApply({ parts: { [active]: patch as PartOverride } });
  }

  function commitTransform() {
    const o = activeObj;
    if (!o || !active) return;
    const xf: PartOverride = {
      pos: [r5(o.position.x), r5(o.position.y), r5(o.position.z)] as V3,
      rot: [r5(o.rotation.x), r5(o.rotation.y), r5(o.rotation.z)] as V3,
      scale: [r5(o.scale.x), r5(o.scale.y), r5(o.scale.z)] as V3,
    };
    push((e) => ({ ...e, parts: { ...e.parts, [active]: { ...(e.parts[active] || {}), ...xf } } }));
    liveApply({ parts: { [active]: xf } });
  }
}

/** THE PALETTE — what you can put into the scene.
 *
 *  Two shelves, and the order is the point. The primitives first, because blocking a level out
 *  with boxes and getting a light on it is the first thing anyone does and it needs nothing from
 *  the project at all. Then the project's OWN assets: the builders its code exports, the models it
 *  ships, the sprites it draws. That list is the game's, not ours — placing from it puts the real
 *  thing in the scene, built by the same function that will build it at run time.
 */
function Palette({ project, root = "", onPlace, onClose, note }: {
  project: string;
  /** The game inside the workspace whose assets to offer. A workspace with three games in it
   *  offers four hundred things otherwise, most of which the open game cannot even load. */
  root?: string;
  onPlace: (ref: PlacedRef, name: string) => void;
  onClose: () => void;
  note?: string;
}) {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"spec" | "code" | "model" | "image">("spec");
  const [rows, setRows] = useState<any[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!project) return;
    let dead = false;
    setBusy(true);
    api.engineAssets(project, { type: kind, q, root })
      .then((r: any) => { if (!dead) { setRows(r.items || []); setCounts(r.by_type || {}); } })
      .catch(() => { if (!dead) setRows([]); })
      .finally(() => { if (!dead) setBusy(false); });
    return () => { dead = true; };
  }, [project, kind, q, root]);

  const shelf = (t: "spec" | "code" | "model" | "image", label: string) => (
    <button key={t} onClick={() => setKind(t)}
      className={cls("chip", kind === t ? "text-brand border-brand/50 bg-brand/10" : "hover:text-text")}>
      {label}{counts[t] ? ` ${counts[t]}` : ""}
    </button>
  );

  return (
    <div className="absolute left-2 top-12 bottom-2 w-72 z-20 flex flex-col rounded-lg border border-line bg-panel/95 backdrop-blur shadow-xl">
      <div className="h-8 shrink-0 flex items-center gap-1.5 px-2 border-b border-line text-xs">
        <Plus size={12} className="text-brand" />
        <span className="text-text">Add</span>
        <span className="text-muted/70 text-[10px]">click to drop it where you are looking</span>
        <button onClick={onClose} className="ml-auto p-0.5 rounded hover:bg-panel2 text-muted"><X size={12} /></button>
      </div>

      <div className="p-2 border-b border-line">
        <div className="text-[10px] uppercase tracking-wide text-muted/70 mb-1">Shapes and lights</div>
        <div className="flex flex-wrap gap-1">
          {PRIMITIVES.map((sh) => (
            <button key={sh} onClick={() => onPlace({ kind: "primitive", shape: sh }, sh)}
              className="chip hover:text-text" title={`Place a ${sh}`}>{sh.replace("Light", " light")}</button>
          ))}
        </div>
      </div>

      <div className="p-2 pb-1 flex items-center gap-1">
        {/* SPECS FIRST. This is where a game actually keeps its content: thirty brainrots in one
            table, fifty-five props in another. A palette that offered only exported functions
            offered the scaffolding and hid the game. */}
        {shelf("spec", "Specs")}
        {shelf("code", "Builders")}
        {shelf("model", "Models")}
        {shelf("image", "Sprites")}
        {busy && <Loader2 size={11} className="animate-spin text-muted ml-auto" />}
      </div>
      <div className="px-2 pb-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="search this project…"
          className="w-full bg-panel2 border border-line rounded px-2 py-1 text-xs outline-none focus:border-brand/60" />
      </div>

      <div className="flex-1 min-h-0 overflow-auto px-1 pb-2">
        {!rows.length && !busy && (
          <div className="px-2 py-3 text-[11px] text-muted">
            Nothing of that kind in this project.
          </div>
        )}
        {rows.map((a: any) => (
          <button key={a.id} title={`${a.file}${a.export ? " · " + a.export : ""}`}
            onClick={() => onPlace(
              a.model ? { kind: "model", url: a.model }
                : a.type === "spec" ? { kind: "code", spec: true, file: a.file, root: a.root || "",
                                        table: a.table || "", key: a.key || "",
                                        index: typeof a.index === "number" ? a.index : -1,
                                        export: a.export, deps: a.deps || [] }
                  : a.type === "code" ? { kind: "code", file: a.file, root: a.root || "",
                                          export: a.export, deps: a.deps || [] }
                    : a.type === "model" ? { kind: "model", url: a.file }
                      : { kind: "image", url: a.file },
              a.name)}
            className="w-full text-left px-2 py-1 rounded hover:bg-panel2 flex items-center gap-2">
            <span className="text-muted">{a.type === "code" || a.type === "spec" ? <Boxes size={12} /> : a.type === "model" ? <Box size={12} /> : <ImageIcon size={12} />}</span>
            <span className="truncate text-xs text-text">{a.name}</span>
            <span className="ml-auto truncate text-[10px] text-muted/70 max-w-[8rem]">{a.file.split("/").slice(-1)[0]}</span>
          </button>
        ))}
      </div>

      {note && <div className="px-2 py-1 text-[10px] text-warn border-t border-line">{note}</div>}
    </div>
  );
}

/** Where the sidecar of a source lives. A file's sits beside it. A live game's sits at the root of
 *  the project as studio.edits.json — the name the live shim looks for, and the one to fetch in the
 *  game's own startup: `applyEdits(scene, await (await fetch('./studio.edits.json')).json())`. */
function sidecarPathOf(source: EditorSource): string {
  if (source.kind === "live") return source.project.replace(/\\/g, "/").replace(/\/+$/, "") + "/studio.edits.json";
  return sidecarFor(source.path);
}

// The game serialises its own scene with three's toJSON, which is faithful down to the materials.
// A texture from another origin cannot be read back into a data URL, so on that failure the scene
// is taken again with every image blanked rather than not at all.
//
// TRANSPORT. The live link flattens every answer and clips a string at two thousand characters,
// which is right for an agent reading a value and hopeless for a scene of megabytes. So the page
// does not hand the JSON back through the link at all: it PUTs the text to the Studio's own
// workspace endpoint (CORS is open, the project is a registered root), the editor reads that file
// back whole on its own origin, and deletes it. Three calls, any size.
const SNAP_JS = (path: string, studio: string, at: string) => `(async () => {
  const find = () => {
    try { const s = window.__live && __live.scenes && __live.scenes()[0]; if (s) return s; } catch (e) {}
    try { const r = window.__live && __live.reach && __live.reach(); const p = (r && r.at) || ${JSON.stringify(at)}; if (p) { const v = eval(p); if (v && v.isScene) return v; if (v && v.scene && v.scene.isScene) return v.scene; } } catch (e) {}
    return null;
  };
  const s = find();
  if (!s) return { error: "no three.js scene is reachable in the game yet" };
  // The game's own camera rides along, so the mirror opens on what the player sees instead of a
  // frame around the whole world that makes every creature a dot. Three does not require the
  // camera to be in the scene, so it is hunted: on the engine object, in the scene, on window.
  const findCam = () => {
    try {
      const r = window.__live && __live.reach && __live.reach(); const p = (r && r.at) || ${JSON.stringify(at)};
      if (p) { const v = eval(p); if (v && v.isCamera) return v; for (const k of ["camera", "cam", "activeCamera", "mainCamera", "playerCamera"]) { const c = v && v[k]; if (c && c.isCamera) return c; } }
    } catch (e) {}
    try { let c = null; s.traverse((o) => { if (!c && o.isCamera) c = o; }); if (c) return c; } catch (e) {}
    try { for (const k of Object.keys(window)) { const v = window[k]; if (v && v.isPerspectiveCamera) return v; if (v && typeof v === "object" && v.camera && v.camera.isCamera) return v.camera; } } catch (e) {}
    return null;
  };
  const cam = findCam();
  let inScene = false;
  if (cam) { try { s.traverse((o) => { if (o === cam) inScene = true; }); } catch (e) {} }
  if (cam && inScene) { cam.userData = Object.assign({}, cam.userData || {}, { studioGameCamera: true }); }
  const withCam = (out) => {
    try {
      if (!cam || inScene || !out || !out.object) return out;
      cam.updateMatrixWorld(true);
      const cj = cam.toJSON().object;
      cj.name = cj.name || "Game camera";
      cj.matrix = cam.matrixWorld.toArray();
      cj.userData = Object.assign({}, cj.userData || {}, { studioGameCamera: true });
      delete cj.children;
      out.object.children = (out.object.children || []).concat([cj]);
    } catch (e) {}
    return out;
  };
  let str;
  try { str = JSON.stringify(withCam(s.toJSON())); }
  catch (e) {
    const meta = { geometries: {}, materials: {}, textures: {}, images: {}, shapes: {}, skeletons: {}, animations: {}, nodes: {} };
    s.traverse((o) => { for (const m of [].concat(o.material || [])) if (m) for (const k in m) { const t = m[k]; if (t && t.isTexture && t.image) { if (!t.image.uuid) t.image.uuid = "img-" + Math.random().toString(36).slice(2); meta.images[t.image.uuid] = { uuid: t.image.uuid, url: "" }; } } });
    const out = s.toJSON(meta);
    for (const k of Object.keys(meta)) out[k] = Object.values(meta[k]);
    str = JSON.stringify(withCam(out));
  }
  const res = await fetch(${JSON.stringify(studio + "/api/workspace/file")}, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: ${JSON.stringify(path)}, text: str }) });
  return { length: str.length, wrote: res.ok, status: res.status, objects: s.children.length };
})()`;

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** The game's scene as three's own JSON, carried through a file on the Studio, loaded into the world. */
async function snapshotLive(w: EditWorld, project: string, keep: { current: any },
  info: { current: { engine: string; at: string } }): Promise<{ error: string }> {
  const root = project.replace(/\\/g, "/").replace(/\/+$/, "");
  // Open (or re-open) the game in the live tab first: the tab may have moved on since the game
  // was last looked at, and a game builds its scene a moment after its page loads.
  let at = "";
  let engine = "three";
  try {
    const o = await api.liveOpen(project);
    if (o?.error) return { error: o.error };
    engine = String(o?.engine || "three");
    if (engine !== "three" && engine !== "playcanvas") return { error: "live editing mirrors a three.js or PlayCanvas scene; this game is " + engine };
    at = String((o as any)?.found_at || o?.at || "");
    for (let i = 0; i < 8 && !o?.reachable; i++) {
      await sleep(1000);
      const r = await api.liveEval(project, "__live.reach()");
      if (r?.value?.reachable) { at = String(r.value.at || at); engine = String(r.value.engine || engine); break; }
    }
  } catch (e: any) {
    return { error: "the live link did not answer: " + String(e?.message || e).slice(0, 200) };
  }
  info.current = { engine, at };
  const snapPath = root + "/.studio/live-snapshot.json";
  try { await api.wsMkdir(root + "/.studio"); } catch { /* it is there already, or the write below will say */ }
  let head: Awaited<ReturnType<typeof api.liveEval>>;
  const js = engine === "playcanvas" ? SNAP_JS_PC(snapPath, window.location.origin, at) : SNAP_JS(snapPath, window.location.origin, at);
  try { head = await api.liveEval(project, js); }
  catch (e: any) { return { error: "the live link did not answer: " + String(e?.message || e).slice(0, 200) }; }
  if (!head?.ok) return { error: "the live link refused: " + (head?.error || "no reason given") };
  const v = head.value;
  if (!v || v.error) return { error: v?.error || "the game returned nothing for its scene" };
  if (!v.wrote) return { error: "the game could not hand its scene over (HTTP " + v.status + " writing " + snapPath + ")" };
  let json: any;
  try {
    const res = await fetch(api.wsRaw(snapPath) + "&t=" + Date.now());
    if (!res.ok) return { error: "the snapshot could not be read back (HTTP " + res.status + ")" };
    json = await res.json();
  } catch (e: any) {
    return { error: "the snapshot is not whole: " + String(e?.message || e).slice(0, 160) };
  } finally {
    api.wsDelete(snapPath).catch(() => { /* a leftover file, nothing worse */ });
  }
  keep.current = json;
  return json?.engine === "playcanvas" ? w.loadPcSnapshot(json) : w.loadJSON(json);
}

/** The PlayCanvas app inside the game page: at the path the shim found it, else `pc.app`. */
const PC_APP_JS = (at: string) => "(() => { try { const v = " + (at ? "eval(" + JSON.stringify(at) + ")" : "null")
  + "; if (v && v.root && v.scene) return v; if (v && v.app && v.app.root) return v.app; } catch (e) {}"
  + " return (window.pc && window.pc.app) || null; })()";

// The PlayCanvas twin of SNAP_JS: the page imports the ops library, snapshots its own app's root
// with pcSnapshot, and hands the JSON over through the same file.
const SNAP_JS_PC = (path: string, studio: string, at: string) => `(async () => {
  const m = await import(${JSON.stringify(studio + "/forge-ops.js")});
  const app = ${PC_APP_JS(at)};
  if (!app) return { error: "no PlayCanvas application is reachable in the game" };
  const snap = m.pcSnapshot(app.root, { app });
  const str = JSON.stringify(snap);
  const res = await fetch(${JSON.stringify(studio + "/api/workspace/file")}, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: ${JSON.stringify(path)}, text: str }) });
  return { length: str.length, wrote: res.ok, status: res.status, objects: snap.counts.entities };
})()`;

/** Is this asset PlayCanvas? By the project it lives in, or by what the code plainly calls. */
function isPcSource(source: EditorSource): boolean {
  // A MODEL OPEN IS NEVER PLAYCANVAS. `loadGLB` is the Studio's own name — it appears only in a
  // snippet the Studio itself wrote for a .glb — and what it returns is a three object. Built in
  // the hidden PlayCanvas studio it cannot even be called, so every model in every PlayCanvas
  // game opened to an empty grid. Checked before the engine field, because that field describes
  // the GAME and a file belongs to no engine.
  if (/loadGLB\s*\(/.test(source.code || "")) return false;
  if (source.engine === "playcanvas") return true;
  return /\bpc\.(create[A-Z]\w*|Entity|StandardMaterial|MeshInstance|Application|Color)\b/.test(source.code);
}

const r5 = (n: number) => Math.round(n * 1e5) / 1e5;

/** A baked map as a PNG data URL, for the thumbnail. */
function bakedToUrl(b: { width: number; height: number; data: Uint8ClampedArray }): string {
  const c = document.createElement("canvas");
  c.width = b.width; c.height = b.height;
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(b.data), b.width, b.height), 0, 0);
  return c.toDataURL("image/png");
}

const VIEW_LABEL: Record<string, string> = {
  front: "Front", back: "Back", right: "Right", left: "Left", top: "Top", bottom: "Bottom", "3q": "User", low: "User",
};

/** The values that live in the TEXT of the source, as one string, so a change to any of them is
 *  one comparison. Declared parameters are absent on purpose: they reach the build as arguments. */
function spanSig(specs: ParamSpec[], vals: Record<string, ParamValue>): string {
  return JSON.stringify(specs.filter((s) => s.span).map((s) => [s.key, vals[s.key] ?? s.value]));
}

/**
 * Where `./parts.js` beside the asset actually lives, as a URL this window can import.
 *
 * The dev server of the project is preferred whenever the file sits under it, because then a
 * nested import inside THAT file resolves on its own — the workspace endpoint is a query string,
 * so an import chain through it only survives one hop.
 */
function relResolver(source: EditorSource): (rel: string) => string {
  const dir = dirOf(source.path);
  const root = (source.project || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const dev = (source.devUrl || "").replace(/\/+$/, "");
  return (rel: string) => {
    const abs = joinPath(dir, rel);
    if (dev && root && abs.toLowerCase().startsWith(root.toLowerCase() + "/")) {
      return dev + "/" + abs.slice(root.length + 1);
    }
    return api.wsRaw(abs, source.project);
  };
}
