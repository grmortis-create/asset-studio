import SentMessages, { useSentList } from "./SentMessages";
import { MemoryPanel } from "./MemoryPanel";
import { friendlyModel } from "./modelLabel";
import { ConnectorSwitches } from "./ConnectorSwitches";
import { connectorHits, connectorSlug, connectorTitle, loadConnectors, openConnectors, switchConnector, useConnectors } from "./connectors";
import { ClaudeAccountList } from "./ClaudeAccounts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  Bot,
  Brain,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Database,
  ExternalLink,
  FileText,
  Hash,
  Languages,
  Loader2,
  MessageSquarePlus,
  Network,
  Plug,
  Scissors,
  Send,
  SlidersHorizontal,
  Square,
  SquareTerminal,
  Terminal,
  X,
  Zap, Globe,} from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import { askTarget, askSession, type AskPane } from "./askChat";
import { btwQuestion, useBtw } from "./btw";
import { notesToPrompt } from "./diffNotes";
import { FEED_DETAILS } from "./feedDetail";
import { AgentMark, ExplorerAgents, orderedAgents, agentLabel } from "./ExplorerAgents";
import type { AgentInfo, McpServerRow, ScheduledJob, SearchEntry, SlashCommand, WorkspaceRoot } from "../types";
import { cls, pollWhileVisible } from "./ui";
import { agentKey, folderAgent, modeFallback, notePick, pinnedAgent, readEffort, readPref, writeEffort, writePref } from "./sendPrefs";
import { VoiceButton } from "./VoiceButton";
import { viewImage } from "./ImageView";
import { CODEX_ACCESS, CodexSettings, CodexSignIn, codexEffortRows, codexModeOf, codexModelRows, refreshCodex, useCodex } from "./CodexPanel";

// Every version we name is pinned by FULL id, never by a bare alias, so a label can't start lying when
// a newer model ships. (`opus`/`sonnet`/`haiku` are *moving* aliases — `opus` resolves to claude-opus-4-8
// today, verified via `claude -p --output-format json`, and will silently move later; that is why the
// version-labelled rows below don't use them.) "Opus (auto)" keeps the alias available on purpose, for
// anyone who wants to ride whatever Anthropic considers current — the header badge always reports the
// model that actually ran, so the auto row is self-documenting. An id your Claude CLI doesn't know is
// simply rejected (harmless); update it with `npm i -g @anthropic-ai/claude-code`.
// Fable 5.1 arrived with CLI 2.1.257 (1M native, June 2026 cutoff, cache reads at a quarter of
// Fable 5's). It is rolling out per account, so a pick can still be refused — the backend records
// that from the turn and the option below says so instead of the pick costing a message.
// Opus 5.5 arrived with CLI 2.1.280, and its catalog entry (read out of the binary, not recalled)
// says: 1M native, June 2026 cutoff, 128k max output where Opus 5 defaults to 64k, every effort
// level, fast mode, and $4/$20 per million with cache reads at $0.20 — against Opus 5's $5/$25 and
// $0.50. Its own default effort is medium, not high. Opus 5 stays on the list beside it.
// Opus 5.6 and Sonnet 5.6 arrived with CLI 2.1.354 (2026-12-21). The account's model catalog: 1M
// native, 128k output, every effort level, medium by default, thinking always on, and no fast mode.
// Prices as 5.5. The `opus` alias, and so "Default", now run Opus 5.6.
// Since 2026-12-22 this list is only the fallback: the picker shows the account's own catalog, which
// the CLI keeps up to date (agent_profiles.picker), so a new model appears without an update here.
const MODELS: [string, string][] = [["default", "Default"], ["claude-opus-5-6", "Opus 5.6"], ["claude-opus-5-5", "Opus 5.5"], ["claude-opus-5", "Opus 5"], ["claude-opus-4-8", "Opus 4.8"], ["opus", "Opus (auto)"], ["claude-fable-5-2", "Fable 5.2"], ["claude-fable-5-1", "Fable 5.1"], ["claude-fable-5", "Fable 5"], ["claude-sonnet-5-6", "Sonnet 5.6"], ["claude-sonnet-5-5", "Sonnet 5.5"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];
// Kimi runs through the same Claude Code engine (Moonshot endpoint) — model rides the spawn env
const KIMI_MODELS: [string, string][] = [["default", "Kimi K3"], ["kimi-k3", "Kimi K3 (pinned)"], ["kimi-k2-turbo-preview", "Kimi K2 Turbo"]];
// Qwen rides the SAME Claude Code engine (DashScope's Anthropic-compatible endpoint), so the model
// travels via ANTHROPIC_MODEL in the spawn env — these are DashScope ids, not Anthropic ones.
// Every id below was verified live against the endpoint before being listed here.
const QWEN_MODELS: [string, string][] = [["default", "Qwen3.8 Max"], ["qwen3.8-max", "Qwen3.8 Max (pinned)"], ["qwen3-max", "Qwen3 Max"], ["qwen3-coder-plus", "Qwen3 Coder Plus"], ["qwen3-max-preview", "Qwen3 Max Preview"]];
const EFFORTS: [string, string][] = [["default", "Default"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "X-High"], ["max", "Max"], ["ultracode", "Ultracode"]];
// The reading name of each tier, for the per-engine effort menu an OpenAI-protocol provider drives
// (see effortOptions): a provider names tiers by id, and the menu needs the human word for each.
const EFFORT_LABEL: Record<string, string> = {
  none: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "X-High", max: "Max", ultracode: "Ultracode",
};
const MODES = ["default", "plan", "acceptEdits", "bypassPermissions"];
// Models where fast mode actually engages. Checked against the CLI: opus-5, opus-5[1m] and
// opus-4-8 report fast_mode_state "on"; the Fable models, sonnet and haiku stay "off" —
// and the catalog agrees, listing `fast_mode` as an Opus-only capability. Opus 5.5 carries it
// too (2.1.280 catalog). Opus 5.6 does NOT (its catalog entry has no fast_mode, and the CLI says
// "Opus 5.6 runs at standard speed"), and the `opus` alias and "Default" now run 5.6 - so the
// pattern names the Opus versions that have it instead of matching every Opus id. Fallback only,
// like MODELS: the account's catalog says which models have fast mode.
const FAST_MODELS = /^claude-opus-(5-5|5|4-\d)(\[|-\d{8}|$)/i;
// An engine the user added in Settings → Models. It runs the same Claude Code loop, so it gets the
// same effort / mode / thinking controls; only the model list comes from the provider.
const isAltEngine = (a: AgentInfo | null) => !!a && (a.custom || a.id === "kimi" || a.id === "qwen");
// Codex (OpenAI) lists its own models, and each model its own efforts (low … ultra on GPT-6.1 Sol),
// read from the installed CLI through /api/codex/models (CodexPanel.tsx). A fixed list here went
// stale: it offered gpt-5-codex and o3, which Codex no longer has, and none of the GPT-6 models.
// stable empty reference — returning a fresh [] from a zustand selector makes
// useSyncExternalStore loop forever (blank screen). Always fall back to this.
const EMPTY_INFLIGHT: { full: string; images: string[] }[] = [];
const SCHED_PRESETS: [number, string][] = [[5, "5m"], [15, "15m"], [30, "30m"], [60, "1h"], [120, "2h"], [240, "4h"]];
// Monday-first, matching datetime.weekday() on the backend (Mon = 0). Pick no days and a
// scheduled prompt stays the one-shot it has always been.
const DAY_LABELS = ["M", "T", "W", "T", "F", "S", "S"];
const FULL_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

type Trigger = { type: "file" | "slash"; query: string; start: number } | null;

// An unsent message must survive leaving the tab — the composer unmounts with the page, so the
// draft and its undo stack are kept per project instead of in component state.
// The chosen agent is remembered PER WORKSPACE. It used to be one global key, so picking Ox
// Alpha in one project silently switched every other project to it -- and switching back left you
// talking to the wrong model without noticing.
// The keys and the reading rules are in sendPrefs.ts, so that every OTHER sender (edit-and-resend,
// answering a question, /compact, the terminal) reads them exactly the way this box does.
const initialAgent = (pid: string) => folderAgent(pid);
// The global key survives as the default for a workspace nobody has chosen for yet.
// Writing it is also what tells the REST of the app: the Workspace page keeps its own copy of the
// agent (the feed, model badge and context meter are all keyed on it), and it learns about a
// change only from this key plus the "cc-agent" event. Setting agent state without going through
// here leaves the chat on one engine and the feed showing another.
const rememberAgent = (pid: string, a: string) => {
  localStorage.setItem("cc-agent", a);
  if (pid) localStorage.setItem(agentKey(pid), a);
  window.dispatchEvent(new Event("cc-agent"));
};

// Model / effort / approval are bound to the FOLDER as well as the agent, so "Opus at high effort
// in STUDIO" survives a trip to another workspace. The per-agent key stays as the fallback: an
// existing setup carries over, and a workspace you have never configured starts from your usual
// choice rather than from nothing.
// readPref / writePref / modeFallback: sendPrefs.ts.

// Effort is saved per MODEL as well, matching what CLI 2.1.251 changed `/effort` to do. The right
// effort is a property of the model, not of the person: Opus 5 multiplies its cost 1.6x from high
// to max, Fable 1.91x, Sonnet 5.59x — so a level carried over from the last model is the wrong
// level. The plain per-agent key stays as the fallback, so your existing choice is inherited by
// the first model you use it on instead of being reset. Opus 5.5 publishes NO cost index at all
// and asks for medium by default, so its levels are its own; keeping them per model is the point.
// readEffort / writeEffort: sendPrefs.ts.

function readDraft(projectId: string): { msg: string; files: string[]; images: string[]; undo: string[] } {
  const out = { msg: "", files: [] as string[], images: [] as string[], undo: [] as string[] };
  try {
    const d = JSON.parse(localStorage.getItem(`cc-draft-${projectId}`) || "null");
    if (typeof d?.msg === "string") out.msg = d.msg;
    if (Array.isArray(d?.files)) out.files = d.files;
    if (Array.isArray(d?.images)) out.images = d.images;
  } catch { /* corrupt entry — start clean rather than block the composer */ }
  try {
    const u = JSON.parse(localStorage.getItem(`cc-undo-${projectId}`) || "[]");
    if (Array.isArray(u)) out.undo = u.filter((x) => typeof x === "string");
  } catch { /* ignore */ }
  return out;
}

/** The highest `composerInsert` nonce any composer on this page has already taken. */
let takenInsert = 0;

function Grip({ onPointerDown, title, className }: { onPointerDown: (e: React.PointerEvent) => void; title: string; className: string }) {
  return (
    <div onPointerDown={onPointerDown} title={title}
      className={cls("absolute left-1/2 -translate-x-1/2 z-20 h-3 w-12 flex items-center justify-center cursor-ns-resize touch-none group/grip", className)}>
      <div className="h-1 w-9 rounded-full bg-line group-hover/grip:bg-brand transition-colors" />
    </div>
  );
}

export function ChatComposer({
  projectId, paneAgent, paneFeed, askPanes, onPaneAgent, acceptInsert=true, rootPath, rootName, variant = "panel", disabled, onSendingChange,
  session = "", newSession = false, onSent, onClear, cliLook, onTerminalCommand,
}: {
  projectId: string;
  paneAgent?: string;
  paneFeed?: string;
  askPanes?: (agent: string) => AskPane[];
  onPaneAgent?: (agent:string)=>void;
  acceptInsert?: boolean;
  rootPath?: string;
  rootName?: string;
  variant?: "card" | "panel";
  disabled?: boolean;
  onSendingChange?: (v: boolean) => void;
  session?: string;
  newSession?: boolean;
  onSent?: () => void;
  onClear?: () => void;
  /** The look of the pane this composer sits in. Passing it is also what puts the per-project
   *  Look toggle in the settings menu — a pane that does not paint the look must not offer it,
   *  or the switch would do nothing you can see. */
  cliLook?: boolean;
  /** Run a command in the real CLI on this session. `/subtask` and `/fork` are drawn by the
   *  interactive interface and the headless stream answers "isn't available in this
   *  environment", so the composer hands them over rather than sending them into a refusal. */
  onTerminalCommand?: (command: string) => void;
}) {
  const compact = variant === "card";
  const toast = useStore((s) => s.toast);
  const setTab = useStore((s) => s.setTab);
  // The CLI look moves the prompt marker into the box and puts the mode line under it; every
  // control, key and shortcut below is the one it always was.
  const studioCli = useStore((s) => s.skin) === "cli";
  const cli = cliLook ?? studioCli;
  const projectCli = useStore((s) => !!s.projectCli[projectId]);
  const setProjectCli = useStore((s) => s.setProjectCli);
  const feedDetail = useStore((s) => s.feedDetail);
  const setFeedDetail = useStore((s) => s.setFeedDetail);

  const [msg, setMsg] = useState("");
  const [sending, setSending] = useState(false);
  const [cfg, setCfg] = useState(false);
  const [agentMenu, setAgentMenu] = useState(false);
  const [model, setModel] = useState(() => readPref("model", projectId, (paneAgent || initialAgent(projectId)), "default"));
  const [effort, setEffort] = useState(() => {
    const a = (paneAgent || initialAgent(projectId));
    return readEffort(projectId, a, readPref("model", projectId, a, "default"));
  });
  const [mode, setMode] = useState(() => { const a = (paneAgent || initialAgent(projectId)); return readPref("mode", projectId, a, modeFallback(a)); });
  const [fork, setFork] = useState(() => localStorage.getItem("cc-fork") === "1");
  const [thinking, setThinking] = useState(() => localStorage.getItem("cc-thinking") === "1");
  const [autolearn, setAutolearn] = useState(() => localStorage.getItem("cc-autolearn") !== "0");
  const [memory, setMemory] = useState(() => localStorage.getItem("cc-memory") !== "0");
  const [graphify, setGraphify] = useState(() => localStorage.getItem("cc-graphify") === "1");
  const [webTools, setWebTools] = useState(() => localStorage.getItem("cc-web-tools") !== "0");
  const [webStatus, setWebStatus] = useState<{ available: boolean; installing: boolean; error: string } | null>(null);
  // Fast mode — Opus with faster output (NOT a smaller model). Opus-only: the CLI reports it
  // off for Fable/Sonnet/Haiku, so the row says so rather than pretending it applies.
  const [fastMode, setFastMode] = useState(false);
  // Settings -> Planning -> "Force plan mode". The backend applies it, so without this the
  // selector would keep showing acceptEdits while every message ran in plan mode.
  const [forcePlan, setForcePlan] = useState(false);
  // graphify install/health — the Studio installs it itself (self-contained venv), so show the real
  // state (installing… / ready / failed) instead of the old "enable it and hope" with no feedback.
  const [gpyStatus, setGpyStatus] = useState<{ available: boolean; installing: boolean; error: string } | null>(null);
  // RTK: shorter test, build and git-push output for the agent (backend rtk_tool.py). On by default.
  const [rtk, setRtk] = useState(() => localStorage.getItem("cc-rtk") !== "0");
  const [rtkStatus, setRtkStatus] = useState<Awaited<ReturnType<typeof api.rtkStatus>> | null>(null);
  const [alStatus, setAlStatus] = useState<Awaited<ReturnType<typeof api.autolearnStatus>> | null>(null);
  // output style — a system-prompt overlay that changes HOW Claude writes ("" = off, Claude's own
  // voice). Same ~/.claude/output-styles/*.md files `/output-style` uses, so the list is whatever
  // is installed there; the Studio ships ASD-STE100 (Simplified Technical English).
  const [ostyle, setOstyle] = useState(() => localStorage.getItem("cc-output-style") || "");
  const [ostyles, setOstyles] = useState<Awaited<ReturnType<typeof api.outputStyles>>["styles"]>([]);
  // voice input mode: "translate" = any speech → English (incl. Greek); "transcribe" = keep spoken language
  const [voicePreview,setVoicePreview]=useState("");
  const [voiceTask, setVoiceTask] = useState(() => localStorage.getItem("cc-voice-task") || "translate");
  useEffect(() => {
    if (paneAgent) return;
    const sync = () => { const agent = pinnedAgent(projectId); if (agent) setAgentId(agent); };
    window.addEventListener("cc-agent", sync);
    return () => window.removeEventListener("cc-agent", sync);
  }, [projectId,paneAgent]);
  const [localAgent, setAgentId] = useState(() => (paneAgent || initialAgent(projectId)));
  // Co-run sends this request to each selected peer after the lead accepts it.
  const [companions, setCompanions] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem("cc-companions") || "[]"); } catch { return []; } });
  const [compNonce, setCompNonce] = useState(0);
  const toggleCompanion = (cid: string) => setCompanions((cs) => { const next = cs.includes(cid) ? cs.filter((x) => x !== cid) : [...cs, cid]; try { localStorage.setItem("cc-companions", JSON.stringify(next)); } catch { /* ignore */ } return next; });
  const compGet = (cid: string, key: string, def: string) => localStorage.getItem(`cc-${key}-${cid}`) || def;
  const compSet = (cid: string, key: string, v: string) => { localStorage.setItem(`cc-${key}-${cid}`, v); setCompNonce((n) => n + 1); };
  const agentId = paneAgent || localAgent;
  const channel = paneFeed || projectId;
  const changeAgent = (id:string) => {
    if (onPaneAgent) onPaneAgent(id);
    else { setAgentId(id); notePick(projectId); rememberAgent(projectId,id); }
  };
  const [sharedOpen,setSharedOpen]=useState(false);
  const [explorerAgents,setExplorerAgents] = useState(false);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  // Codex: installed? signed in? its models. Polled only while Codex is the agent or a co-agent.
  const codex = useCodex(agentId === "codex" || companions.includes("codex"));
  const codexReady = !!codex.status?.installed && !!codex.status?.ready;
  const [codexFast, setCodexFast] = useState(false);
  // CLIs that draw their own full-screen interface. They are NOT in `agents`: that list is
  // for engines the chat can render, and putting a terminal-only CLI in it would offer the
  // user a send that nothing can receive.
  const [termAgents, setTermAgents] = useState<{ id: string; name: string; color: string; installed: boolean; note: string }[]>([]);
  const [slash, setSlash] = useState<SlashCommand[]>([]);
  const [images, setImages] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [dropping, setDropping] = useState(false);

  // scheduled (delayed) send
  const [schedOpen, setSchedOpen] = useState(false);
  const [schedMin, setSchedMin] = useState(30);
  const [repeatDays, setRepeatDays] = useState<number[]>([]);
  const [repeatTime, setRepeatTime] = useState("09:00");
  const [schedTarget, setSchedTarget] = useState("");   // "" = current workspace
  const [roots, setRoots] = useState<WorkspaceRoot[]>([]);
  const [sched, setSched] = useState<ScheduledJob[]>([]);
  const pendingCount = sched.filter((j) => j.status === "pending").length;

  // autocomplete (@file / /slash)
  const [trigger, setTrigger] = useState<Trigger>(null);
  const [fileHits, setFileHits] = useState<SearchEntry[]>([]);
  const [mi, setMi] = useState(0);

  // messages already fired into the live session, draining as Claude works through them.
  // Kept per-project in the store so they persist across workspace/tab switches.
  const inflight = useStore((s) => s.inflight[channel] || EMPTY_INFLIGHT);
  const sentList = useSentList();
  const pushInflight = useStore((s) => s.pushInflight);
  const dropInflight = useStore((s) => s.dropInflight);
  const clearInflight = useStore((s) => s.clearInflight);
  const ta = useRef<HTMLTextAreaElement>(null);

  // TEXT THE USER ASSEMBLED BY POINTING: a clicked page element, a batch of diff comments. It
  // arrives in the box rather than being sent, so it can still be read and added to.
  //
  // `takenInsert` is a MODULE variable, not store state, and that is the whole trick. Two panes
  // on the same project have two composers; clearing a store field from inside one effect does
  // not stop the sibling's effect for the same commit, so both would append. A module variable
  // is written synchronously and read by whichever effect runs second.
  const composerInsert = useStore((s) => s.composerInsert);
  const insertIntoComposer = useStore((s) => s.insertIntoComposer);
  const clearDiffNotes = useStore((s) => s.clearDiffNotes);
  const allNotes = useStore((s) => s.diffNotes);
  const myNotes = useMemo(() => allNotes.filter((n) => n.projectId === projectId), [allNotes, projectId]);
  useEffect(() => {
    const ins = composerInsert;
    if (!acceptInsert || !ins || ins.projectId !== projectId || ins.nonce <= takenInsert) return;
    takenInsert = ins.nonce;
    if (ins.image) setImages(current => [...current, ins.image!]);
    setMsg((m) => (m.trim() ? m.replace(/\s*$/, "\n\n") : "") + ins.text + "\n\n");
    // The caret goes to the end, so what the user types next follows what was pasted in.
    requestAnimationFrame(() => {
      const el = ta.current;
      if (!el) return;
      el.focus();
      el.selectionStart = el.selectionEnd = el.value.length;
      el.scrollTop = el.scrollHeight;
    });
  }, [composerInsert, projectId, acceptInsert]);

  const poll = useRef<number | null>(null);
  const searchTimer = useRef<number | null>(null);
  const lastSend = useRef(0);
  const setLS = (k: string, v: string, f: (v: string) => void) => {
    if (k === "cc-agent") return changeAgent(v);
    f(v); localStorage.setItem(k, v);
  };

  const agent = agents.find((a) => a.id === agentId) || null;
  // The effort menu offers exactly the tiers this engine really has. An Anthropic endpoint takes
  // the CLI's whole scale (low…max…ultracode). An OpenAI-protocol provider (River's DeepSeek) takes
  // `reasoning_effort`, whose vocabulary the provider names — so a DeepSeek chat shows none/low/high/
  // max and never an `xhigh` or `ultracode` the model would reject.
  const effortOptions: [string, string][] = (() => {
    const list = agent?.efforts;
    if (!list || !list.length) return EFFORTS;
    return [["default", "Default"], ...list.map((e) => [e, EFFORT_LABEL[e] || e] as [string, string])];
  })();
  // Codex needs a sign-in as well as the CLI; until the status is in, "installed" is the answer
  const agentAvail = agentId === "codex" && codex.status ? codexReady
    : agent ? agent.available : agentId === "claude" ? !disabled : true;
  // Model list per agent. A user-added provider supplies its own; an id that is not listed can
  // still be typed into the provider and sent, so this is a convenience, not a limit.
  const [customModels, setCustomModels] = useState<Record<string, [string, string][]>>({});
  const modelsFor = (id: string): [string, string][] =>
    customModels[id] || (id === "codex" ? codexModelRows(codex.models, codex.def) : id === "kimi" ? KIMI_MODELS
      : id === "qwen" ? QWEN_MODELS : claudeRows);
  // The live model list. A model that was chosen earlier and is no longer offered stays visible, or
  // the select would show another model than the one the next message uses.
  const [picker, setPicker] = useState<{ id: string; name: string; fast: boolean }[]>([]);
  const claudeRows: [string, string][] = picker.length ? picker.map((m) => [m.id, m.name]) : [...MODELS];
  if (agentId === "claude" && model && !claudeRows.some(([v]) => v === model)) claudeRows.push([model, friendlyModel(model) || model]);
  const hasFast = (v: string) => picker.length ? !!picker.find((m) => m.id === v.split("[")[0])?.fast : FAST_MODELS.test(v);
  const loadModels = () => api.claudeStatus().then((s) => { setNoAccess(s.model_access || {}); setPicker(s.picker || []); }).catch(() => {});

  // Models this account was refused on a real turn — learned by the backend from the CLI's own
  // message, never probed. A model the CLI knows about can still be unreachable here while it
  // rolls out, and picking it silently loses the message; the option carries the reason instead.
  const [noAccess, setNoAccess] = useState<Record<string, { reason: string }>>({});
  const blockedModel = (v: string) => noAccess[v.split("[")[0].toLowerCase()];

  // Switching model brings that model's own saved effort with it (readEffort, sendPrefs.ts).
  const pickModel = (v: string) => {
    writePref("model", projectId, agentId, v);
    setModel(v);
    setEffort(readEffort(projectId, agentId, v));
  };
  const pickEffort = (v: string) => { writeEffort(projectId, agentId, model, v); setEffort(v); };

  useEffect(() => {
    api.settings().then((st) => {
      setFastMode(!!st?.cc_fast_mode);
      setCodexFast(!!st?.codex_fast);
      setForcePlan(!!st?.cc_force_plan);
      // These four are the BACKEND's settings - that is what the agent gets - and Settings ->
      // Agent notes switches them there without touching this browser's copy, so a switch changed
      // there looked unchanged here. The copy only paints the first frame; the backend wins.
      const own = (k: string, lsKey: string, set: (v: boolean) => void) => {
        if (typeof st?.[k] !== "boolean") return;
        set(st[k]);
        localStorage.setItem(lsKey, st[k] ? "1" : "0");
      };
      own("cc_autolearn", "cc-autolearn", setAutolearn);
      own("cc_memory", "cc-memory", setMemory);
      own("cc_graphify", "cc-graphify", setGraphify);
      own("cc_rtk", "cc-rtk", setRtk);
      own("cc_web_tools", "cc-web-tools", setWebTools);
    }).catch(() => {});
    api.missionAgents().then((r) => setAgents(r.agents)).catch(() => {});
    loadModels();
    api.terminalAgents().then((r) => setTermAgents(r.agents || [])).catch(() => {});
    api.chatProviders().then((r) => {
      const m: Record<string, [string, string][]> = {};
      for (const p of r.providers) {
        m[p.id] = [["default", p.default_model || "Provider default"] as [string, string],
          ...p.models.map((x) => [x, x] as [string, string])];
      }
      setCustomModels(m);
    }).catch(() => {});
  }, []);
  useEffect(() => {
    api.missionSlash(projectId).then((r) => setSlash(r.commands)).catch(() => {});
  }, [projectId]);
  useEffect(() => () => { [poll, searchTimer].forEach((r) => r.current && window.clearInterval(r.current)); }, []);
  // Switching workspace switches the agent with it. A stored choice wins. Failing that the
  // transcripts say which engine actually ran in that folder, so a workspace you have used before
  // lands on the right agent the first time rather than after you re-pick in every one.
  useEffect(() => {
    if (!projectId || paneAgent) return;
    const stored = pinnedAgent(projectId);
    if (stored) { setAgentId(stored); rememberAgent(projectId, stored); return; }
    if (!rootPath) return;
    let alive = true;
    api.lastAgent(rootPath).then((r) => {
      const found = r?.agent;
      if (!alive || !found) return;
      if (agents.length && !agents.some((x) => x.id === found)) return;   // engine since removed
      if (pinnedAgent(projectId)) return;                                 // user picked meanwhile
      setAgentId(found);
      rememberAgent(projectId, found);
    }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, rootPath, agents.length,paneAgent]);

  // model / effort / approval follow BOTH the agent and the workspace
  useEffect(() => {
    const m = readPref("model", projectId, agentId, "default");
    setModel(m);
    setEffort(readEffort(projectId, agentId, m));
    setMode(readPref("mode", projectId, agentId, modeFallback(agentId)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, projectId]);

  // auto-grow the textarea with its content, up to a user-adjustable cap (drag the grip)
  const toolbar = useStore(s => s.composerLayout) === "toolbar" && !compact;
  const minH = compact ? 34 : toolbar ? 42 : 56;
  const [maxH, setMaxH] = useState(() =>
    Number(localStorage.getItem(compact ? "cc-maxh-card" : "cc-maxh-panel")) || (compact ? 150 : 220));
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    // Measuring needs the box short for a moment, and reading scrollHeight lays the whole page out
    // against that moment: the chat above grew, the browser clamped its scroll position, and the
    // box then grew back — so every key typed on a second line moved the conversation. The wrapper
    // is held at its current height while the box is measured, so nothing outside it moves; only a
    // real change of size reaches the page, once. The box is collapsed to 0px (clamped up to minH by
    // its own min-height), not to "auto": an auto height in a flex row stretches to the held wrapper
    // and would read back the old height, so the box could never shrink.
    const wrap = el.parentElement;
    if (!wrap) return;
    let width = wrap.clientWidth;
    const fit = () => {
      const held = wrap.style.minHeight;
      wrap.style.minHeight = `${wrap.offsetHeight}px`;
      el.style.overflowY = "hidden";
      el.style.height = "0px";
      const needed = el.scrollHeight + el.offsetHeight - el.clientHeight;
      el.style.height = `${Math.max(minH, Math.min(needed, maxH))}px`;
      el.style.overflowY = needed > maxH ? "auto" : "hidden";
      wrap.style.minHeight = held;
    };
    fit();
    const observer = new ResizeObserver(() => {
      if (width === wrap.clientWidth) return;
      width = wrap.clientWidth;
      fit();
    });
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [msg, maxH, minH, cli, !!voicePreview]);
  function startComposerResize(e: React.PointerEvent) {
    e.preventDefault();
    const startY = e.clientY, start = maxH, cap = Math.round(window.innerHeight * 0.7);
    const move = (ev: PointerEvent) => setMaxH(Math.max(72, Math.min(cap, start + (startY - ev.clientY))));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setMaxH((m) => { localStorage.setItem(compact ? "cc-maxh-card" : "cc-maxh-panel", String(m)); return m; });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // ---- autocomplete trigger detection ----
  function recompute(value: string, caret: number) {
    // slash: a leading "/word" with no space yet
    if (value.startsWith("/") && !value.slice(0, caret).includes(" ")) {
      setTrigger({ type: "slash", query: value.slice(1, caret), start: 0 });
      return;
    }
    // @file: token under caret starting with @
    const upto = value.slice(0, caret);
    const at = upto.lastIndexOf("@");
    if (at >= 0 && !/\s/.test(value.slice(at + 1, caret)) && (at === 0 || /\s/.test(value[at - 1]))) {
      setTrigger({ type: "file", query: value.slice(at + 1, caret), start: at });
      return;
    }
    setTrigger(null);
  }
  function onChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    snapshot(msg);            // remember the text BEFORE this keystroke, so Ctrl+Z returns to it
    setMsg(e.target.value);
    recompute(e.target.value, e.target.selectionStart || e.target.value.length);
    setMi(0);
  }

  // fetch file hits when @-typing
  useEffect(() => {
    if (trigger?.type !== "file" || !rootPath) { setFileHits([]); return; }
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      api.wsSearch(rootPath, trigger.query, 12).then((r) => setFileHits(r.entries)).catch(() => setFileHits([]));
    }, 120) as unknown as number;
  }, [trigger, rootPath]);

  // The connectors of this project: the count on the plug, and "/gmail" in the menu below.
  const usesConnectors = !!projectId && (agentId === "claude" || isAltEngine(agent));
  const connectors = useConnectors((s) => s.by[projectId]?.rows);
  useEffect(() => { if (usesConnectors) void loadConnectors(projectId); }, [projectId, usesConnectors]);
  const LOCAL_AGENT_SLASH: SlashCommand[] = [
    { name: "/mcp", desc: "Connectors: see them and choose which ones this project uses", scope: "builtin" },
    { name: "/ask", desc: "Send to an existing chat here · /ask codex, claude or deepseek + message", scope: "builtin" },
    { name: "/codex", desc: "Run this prompt with Codex — Claude stays idle, watch it live", scope: "builtin" },
    { name: "/claude", desc: "Run this prompt with Claude", scope: "builtin" },
    { name: "/btw", desc: "Ask a side question without interrupting the agent", scope: "builtin" },
    { name: "/SE", desc: "Studio engine: give this conversation the forge, modelling tools and live game link", scope: "builtin" },
  ];
  type SlashHit = Omit<SlashCommand, "scope"> & { scope: string; connector?: McpServerRow };
  const slashConnectors: SlashHit[] = trigger?.type === "slash" && usesConnectors
    ? connectorHits(connectors, trigger.query).map((r) => ({ name: "/" + connectorSlug(r.name), connector: r, scope: r.on ? "on" : "off",
        desc: r.on ? `Use ${connectorTitle(r.name)} in this message` : `Turn on ${connectorTitle(r.name)} in this project and use it` })) : [];
  const slashNamed: SlashHit[] = [...LOCAL_AGENT_SLASH, ...slash].filter((c) => c.name.slice(1).toLowerCase().startsWith((trigger?.query || "").toLowerCase()));
  const slashHits = [...slashNamed.slice(0, 10), ...slashConnectors];
  const menuOpen = !!trigger && (trigger.type === "file" ? fileHits.length > 0 : slashHits.length > 0);
  const menuItems: { label: string; sub: string; tag?: string }[] = trigger?.type === "file"
    ? fileHits.map((f) => ({ label: f.name, sub: f.rel }))
    : slashHits.map((c) => ({ label: c.name, sub: c.desc, tag: c.scope }));

  function accept(idx: number) {
    if (!trigger) return;
    if (trigger.type === "slash") {
      const c = slashHits[idx]; if (!c) return;
      if (c.name === "/mcp") {
        setMsg(""); setTrigger(null); openConnectors(projectId, rootName);
        return;
      }
      if (c.connector) {
        const { name, on } = c.connector, title = connectorTitle(name);
        setMsg(`Use the ${title} connector: `);
        if (!on) void switchConnector(projectId, name, true).then((ok) =>
          ok ? toast(`${title} is on in this project from your next message`, "ok") : toast(`${title} could not be turned on`, "danger"));
      } else setMsg(c.name + " ");
    } else {
      const f = fileHits[idx]; if (!f) return;
      const before = msg.slice(0, trigger.start);
      const after = msg.slice((ta.current?.selectionStart) || msg.length);
      setMsg(`${before}@${f.rel} ${after}`);
      setFiles((xs) => (xs.includes(f.path) ? xs : [...xs, f.path]));
    }
    setTrigger(null);
    setTimeout(() => ta.current?.focus(), 0);
  }

  // ---- undo / redo for the message box ----
  // A controlled <textarea> loses the browser's own undo stack (React re-writes `value`, and
  // clearing it on send wipes what is left), so Ctrl+Z did nothing and a sent message was gone for
  // good. Keep our own stack: snapshots while you type, plus a snapshot of the text at send — so
  // Ctrl+Z right after sending brings the message back to edit or re-send.
  const undoRef = useRef<string[]>([]);
  const redoRef = useRef<string[]>([]);
  const lastSnap = useRef(0);

  // ---- draft survival across tab switches ----
  // Moving to another tab UNMOUNTS this composer (pages are lazy-loaded per tab), so an unsent
  // message died with it — and Ctrl+Z could not bring back something that no longer existed.
  // Both the draft and the undo stack live in localStorage, per project, so leaving and coming
  // back restores exactly what was there. Attachments ride along: losing those is the same bug.
  const draftKey = `cc-draft-${channel}`;
  const undoKey = `cc-undo-${channel}`;
  function persistUndo() {
    if (!channel) return;
    try { localStorage.setItem(undoKey, JSON.stringify(undoRef.current.slice(-30))); } catch { /* quota */ }
  }
  // Restore DURING render, not in an effect. React's sanctioned "adjust state when a prop changes"
  // pattern: it discards this render and re-runs with the restored values, so effects below never
  // observe the previous project's text. An effect here would run AFTER the save effect had already
  // seen the old text paired with the new project's key, and written one project's draft onto another.
  const draftFor = useRef("");
  if (channel && draftFor.current !== channel) {
    draftFor.current = channel;
    const d = readDraft(channel);
    setMsg(d.msg); setFiles(d.files); setImages(d.images);
    undoRef.current = d.undo;
    redoRef.current = [];
  }
  const pendingDraft = useRef<(()=>void)|null>(null);
  useEffect(()=>()=>{pendingDraft.current?.();},[channel]);
  useEffect(() => {                                  // save, debounced — this fires per keystroke
    if (!channel || draftFor.current !== channel) return;
    const saveDraft = () => {
      try {
        if (msg || files.length || images.length) localStorage.setItem(draftKey, JSON.stringify({ msg, files, images }));
        else localStorage.removeItem(draftKey);
      } catch { /* out of quota — a lost draft beats a broken composer */ }
    };
    pendingDraft.current = saveDraft;
    const t = window.setTimeout(()=>{saveDraft();pendingDraft.current=null;}, 250);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [msg, files, images, channel]);

  function snapshot(text: string, force = false) {
    const stack = undoRef.current;
    if (stack[stack.length - 1] === text) return;
    const now = Date.now();
    // coalesce a burst of typing into one step; a forced snapshot (send) always gets its own
    if (!force && now - lastSnap.current < 500 && stack.length) stack[stack.length - 1] = text;
    else stack.push(text);
    lastSnap.current = now;
    if (stack.length > 100) stack.shift();
    redoRef.current = [];
    persistUndo();
  }
  function undo() {
    const stack = undoRef.current;
    while (stack.length && stack[stack.length - 1] === msg) stack.pop();
    const prev = stack.pop();
    if (prev === undefined) return;
    redoRef.current.push(msg);
    setMsg(prev);
    persistUndo();
  }
  function redo() {
    const next = redoRef.current.pop();
    if (next === undefined) return;
    undoRef.current.push(msg);
    setMsg(next);
    persistUndo();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "y" || e.key === "Y")) { e.preventDefault(); redo(); return; }
    if (menuOpen) {
      if (e.key === "ArrowDown") { e.preventDefault(); setMi((i) => (i + 1) % menuItems.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setMi((i) => (i - 1 + menuItems.length) % menuItems.length); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); accept(mi); return; }
      if (e.key === "Escape") { e.preventDefault(); setTrigger(null); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  }

  // ---- attachments ----
  async function uploadBlob(blob: Blob, filename: string) {
    if (!rootPath) { toast("No project folder to attach into.", "warn"); return; }
    try { const r = await api.wsUploadImage(rootPath, blob, filename); setImages((im) => [...im, r.path]); toast("Image attached", "ok"); }
    catch (e: any) { toast(`Attach failed: ${e.message}`, "danger"); }
  }
  async function onPaste(e: React.ClipboardEvent) {
    const img = Array.from(e.clipboardData.items).find((i) => i.type.startsWith("image/"));
    if (img) { e.preventDefault(); const b = img.getAsFile(); if (b) await uploadBlob(b, `paste.${img.type.split("/")[1] || "png"}`); }
  }
  async function onDrop(e: React.DragEvent) {
    e.preventDefault(); setDropping(false);
    let attached = 0;
    for (const f of Array.from(e.dataTransfer.files)) {
      if (f.type.startsWith("image/")) { await uploadBlob(f, f.name); continue; }
      // Any other file (3D, txt, json, glb, …): resolve its real OS path via the Electron bridge
      // (webUtils.getPathForFile — newer Electron dropped File.path) and reference it in place;
      // in browser mode upload the bytes into the project so Claude can read it.
      const p = ((window as unknown as { studioBridge?: { getPathForFile?: (f: File) => string } })
        .studioBridge?.getPathForFile?.(f) || (f as unknown as { path?: string }).path || "");
      if (p) { setFiles((fs) => (fs.includes(p) ? fs : [...fs, p])); attached++; }
      else if (rootPath) {
        try { const r = await api.wsUploadFile(rootPath, f); setFiles((fs) => [...fs, r.path]); attached++; }
        catch (err: any) { toast(`Couldn't attach ${f.name}: ${err.message}`, "danger"); }
      } else { toast("Open a project folder first to attach files.", "warn"); }
    }
    if (attached) toast(`Attached ${attached} file${attached > 1 ? "s" : ""}`, "ok");
  }

  // ---- send (messages stream into the live session right away, like VS Code) ----
  function checkSending() {
    return paneFeed ? api.liveStatus().then(r=>({sending:!!r.work?.[channel]})) : api.sessionSending(projectId);
  }
  function done() { setSending(false); onSendingChange?.(false); clearInflight(channel); if (poll.current) { window.clearInterval(poll.current); poll.current = null; } }
  function startPoll() {
    if (poll.current) window.clearInterval(poll.current);
    poll.current = window.setInterval(async () => {
      if (document.hidden) return;   // resume on refocus; the next tick settles the chips
      const s = await checkSending().catch(() => null);
      if (!s) return;
      if (s.sending) { setSending(true); onSendingChange?.(true); }
      else if (Date.now() - lastSend.current > 1500) { done(); }   // settled → idle: clear the chips
    }, 600);
  }
  // Per-agent saved settings — so "/codex …" uses Codex's own model/effort/approval, not Claude's.
  function agentCfg(a: string) {
    return {
      model: readPref("model", projectId, a, "default"),
      effort: readEffort(projectId, a, readPref("model", projectId, a, "default")),
      mode: readPref("mode", projectId, a, modeFallback(a)),
    };
  }
  // Persist before clearing the editor. Network failure does not tell us whether
  // the agent accepted the message, so only restore on an explicit click.
  const deliveryKey = JSON.stringify([channel, agentId, session]);
  const [recoveries, setRecoveries] = useState<Delivery[]>([]);
  useEffect(() => {
    const refresh = () => setRecoveries(deliveries().filter(d => d.key === deliveryKey && !sendingIds.has(d.id)));
    refresh();
    window.addEventListener("studio-delivery", refresh);
    return () => window.removeEventListener("studio-delivery", refresh);
  }, [deliveryKey]);
  async function dispatch(payload: { full: string; images: string[]; deliveryId: string }, ov?: { agent: string; model: string; effort: string; mode: string }) {
    lastSend.current = Date.now();
    setSending(true); onSendingChange?.(true);
    startPoll();
    const useAgent = ov?.agent || agentId;
    try {
      const r = await api.sessionSend(projectId, { message: payload.full, model: ov?.model ?? model, permission_mode: ov?.mode ?? mode, fork, effort: ov?.effort ?? effort, thinking, images: payload.images, agent: useAgent, new_session: newSession, session, path: rootPath || "",
        companions: companions.filter((c) => c !== useAgent).map((cid) => ({ id: cid, model: compGet(cid, "model", "default"), effort: compGet(cid, "effort", "default"), permission_mode: compGet(cid, "mode", cid === "codex" ? "full" : "default") })) });
      if (!r.ok) {
        toast(r.error || "send failed", "danger");
        // Codex's own banner above the box says what is missing and fixes it; the agent menu
        // only has a command to copy
        if (r.agent === "codex" && (r.needs_login || r.needs_install)) refreshCodex(true);
        else if (r.needs_install) setAgentMenu(true);
        dropInflight(channel, payload);   // pull the failed one back out
        return;
      }
      forgetDelivery(payload.deliveryId);
      if ((r as any).btw_live) {
        // delivered INTO the running turn via the hook (not stdin) — it never echoes back as a
        // user message in the transcript, so drop the optimistic bubble and confirm instead
        dropInflight(channel, payload);
        toast("Side-note delivered live — Claude sees it at its next step (watch for the acknowledgment)", "ok");
      } else if ((r as any).btw) {
        // queued path (idle chat, or the hook file couldn't be written): it DOES echo back as a
        // bubble, but confirm it landed AS a side-note so a lost one can never be mistaken for a
        // delivered one — that ambiguity is what made /btw feel like it "wasn't noted".
        toast("Side-note queued — Claude picks it up on its next turn", "ok");
      }
      onSent?.();
    } catch (e: any) {
      toast(e.message, "danger");
      dropInflight(channel, payload);
    } finally {
      sendingIds.delete(payload.deliveryId);
      window.dispatchEvent(new Event("studio-delivery"));
    }
  }
  function send() {
    let text = msg.trim();
    if (/^\/(mcp|connectors)$/i.test(text)) { snapshot(msg, true); setMsg(""); setTrigger(null); openConnectors(projectId, rootName); return; }
    if (/^\/ask(?:\s|$)/i.test(text)) {
      try {
        const target = askTarget(text, agents, agentId);
        if (!target) return;
        const {id, name} = target.agent;
        const destination = askSession(askPanes?.(id) || []);
        const cfg = agentCfg(id);
        const message = target.message + (files.length ? "\n\nReferenced files — please Read:\n" + files.join("\n") : "");
        const deliveryId = Date.now() + "-" + Math.random();
        sendingIds.add(deliveryId);
        saveDeliveries([...deliveries(), {id: deliveryId, key: deliveryKey, msg, files, images}]);
        snapshot(msg, true);
        setMsg(""); setImages([]); setFiles([]); setTrigger(null);
        // Keep the source pane, its pending messages and any co-run selection untouched.
        void api.askChat(projectId, {agent:id, session:destination, message, images:[...images], path:rootPath || "",
          model:cfg.model, effort:cfg.effort, permission_mode:cfg.mode}).then(r => {
          if (!r.ok) throw Error(r.error || "Could not reach that chat.");
          forgetDelivery(deliveryId);
          toast((r.queued ? "Queued in " : "Sent to ") + name + " · " + (rootName || "this workspace"), "ok");
        }).catch(e => toast(e.message, "danger")).finally(() => {
          sendingIds.delete(deliveryId);
          window.dispatchEvent(new Event("studio-delivery"));
        });
      } catch (e: any) { toast(e.message, "warn"); }
      return;
    }
    // "/codex …" or "/claude …" runs THIS prompt on that agent (one-shot). For /codex, Claude
    // stays idle — Codex does the work and you watch it stream live in the feed below.
    let ov: { agent: string; model: string; effort: string; mode: string } | undefined;
    const am = text.match(/^\/(codex|claude)\b[ \t]*/i);
    if (am) {
      const a = am[1].toLowerCase();
      text = text.slice(am[0].length).trim();
      if (a !== agentId) ov = { agent: a, ...agentCfg(a) };
      // bare "/codex" (no prompt) → just switch the active agent
      if (!text && images.length === 0 && files.length === 0) {
        changeAgent(a);
        setMsg(""); setTrigger(null);
        return;
      }
    }
    if (!text && images.length === 0 && files.length === 0) return;
    const effAgent = ov?.agent || agentId;
    const effAvail = effAgent === "claude" ? !disabled
      : effAgent === "codex" && codex.status ? codexReady
      : !!agents.find((x) => x.id === effAgent)?.available;
    if (!effAvail) {
      if (effAgent === "codex") {
        toast(codex.status?.installed ? "Sign in to Codex first — the box above the chat does it in one click"
          : "Install Codex first — the box above the chat does it in one click", "warn");
        if (agentId !== "codex") { changeAgent("codex"); }
        refreshCodex(true);
        return;
      }
      toast(`${effAgent} isn't ready — set it up in the agent menu first`, "warn");
      setAgentMenu(true);
      return;
    }
    // /btw: a question on the side, in its own popup. It is not a message, so nothing is sent to
    // the agent, the turn goes on, and attachments stay for the next real message.
    const side = btwQuestion(text);
    if (side !== null) {
      const cfg = ov ?? { agent: agentId, model, effort, mode };
      const chat = { projectId, agent: cfg.agent, agentName: agents.find((a) => a.id === cfg.agent)?.name || cfg.agent,
        rootName: rootName || "", path: rootPath || "", model: cfg.model, effort: cfg.effort, mode: cfg.mode,
        session: ov ? "" : session, fresh: newSession };
      snapshot(msg, true);
      setMsg(""); setTrigger(null);
      if (side) useBtw.getState().ask(chat, side, ta.current);
      else useBtw.getState().reopen(chat, ta.current).then((ok) => { if (!ok) toast("Usage: /btw <your question>", "info"); });
      return;
    }
    // /clear: start a fresh conversation instead of round-tripping the command.
    // This used to be gated to Claude, so on any other agent the words "/clear" were sent to the
    // model as an ordinary message — the one command you reach for when a chat has grown too big
    // to answer did nothing on exactly the agents most likely to need it.
    // Commands the stream cannot run. Verified against the CLI: sent headlessly, /subtask comes
    // back "/subtask isn't available in this environment." — so sending it would spend a turn to
    // be told no. Hand it to the terminal, which runs the same session and can.
    if (onTerminalCommand && /^\/(subtask|fork)\b/.test(text)) {
      setMsg(""); setImages([]); setFiles([]); setTrigger(null);
      onTerminalCommand(text);
      return;
    }
    if ((text === "/clear" || text === "/new") && onClear) {
      setMsg(""); setImages([]); setFiles([]); setTrigger(null);
      onClear();
      return;
    }
    let full = text || "(see attached)";
    if (files.length) full += "\n\nReferenced files — please Read:\n" + files.map((f, i) => `  ${i + 1}. ${f}`).join("\n");
    const deliveryId = Date.now() + "-" + Math.random();
    sendingIds.add(deliveryId);
    saveDeliveries([...deliveries(), { id: deliveryId, key: deliveryKey, msg, files, images }]);
    const payload = { full, images: [...images], deliveryId };
    snapshot(msg, true);      // Ctrl+Z after sending brings the message back to edit or re-send
    setMsg(""); setImages([]); setFiles([]); setTrigger(null);   // clear instantly — keep typing
    pushInflight(channel, payload);
    dispatch(payload, ov);   // fire now — Claude queues it; no waiting for the previous turn
  }
  // Is a CLI process alive for this workspace, whoever started it? `sending` only knows about
  // turns THIS tab sent, so after a reload — or when a turn has wedged and stopped reporting
  // itself as working — the Stop button vanished exactly when it was needed. The backend knows.
  // WORKING, not merely alive (2026-11-22): an idle session is a live process too, and asking
  // "is there a process" turned the send button into a red Stop between turns, with nothing to stop.
  const [liveSession, setLiveSession] = useState(false);
  useEffect(() => {
    if (!projectId) { setLiveSession(false); return; }
    let alive = true;
    const tick = () => api.liveStatus()
      .then((r) => { if (alive) setLiveSession(paneFeed ? !!r.work?.[channel] : !!r.statuses?.[projectId]); })
      .catch(() => {});
    const stop = pollWhileVisible(tick, 2000);
    return () => { alive = false; stop(); };
  }, [projectId,channel,paneFeed]);

  async function stop() { await api.sessionCancel(agentId === "codex" ? projectId : channel, agentId).catch(() => {}); done(); }

  // ---- scheduled (delayed) send ----
  const loadSched = () => api.scheduledList().then((r) => setSched(r.jobs || [])).catch(() => {});
  const loadRoots = () => api.wsRoots().then(setRoots).catch(() => {});
  function scheduleSend() {
    const text = msg.trim();
    if (!text) { toast("Write a prompt first, then schedule it.", "warn"); return; }
    let full = text;
    if (files.length) full += "\n\nReferenced files — please Read:\n" + files.map((f, i) => `  ${i + 1}. ${f}`).join("\n");
    const tgt = schedTarget ? roots.find((r) => r.id === schedTarget) : null;
    const send_at = Date.now() / 1000 + Math.max(1, schedMin) * 60;
    api.scheduleCreate({
      project_id: tgt ? tgt.id : projectId, path: tgt ? tgt.path : (rootPath || ""),
      root_name: tgt ? tgt.name : (rootName || "this workspace"),
      message: full, send_at, model, permission_mode: mode, effort, fork, thinking,
      agent: agentId, new_session: newSession, session, images: [...images],
      repeat_weekdays: repeatDays, repeat_time: repeatDays.length ? repeatTime : "",
    }).then(() => {
      const where = tgt ? tgt.name : (rootName || "this workspace");
      toast(repeatDays.length
        ? `Repeating ${repeatDays.map((d) => DAY_LABELS[d]).join("/")} at ${repeatTime} → ${where}`
        : `Scheduled for ${fmtClock(send_at * 1000)} → ${where}`, "ok");
      setMsg(""); setImages([]); setFiles([]); setSchedOpen(false);
      loadSched();
    }).catch((e: any) => toast(e.message || "schedule failed", "danger"));
  }
  function cancelSched(id: string) { api.scheduleCancel(id).then(() => loadSched()).catch(() => {}); }

  // keep the scheduled badge fresh (jobs fire on their own on the backend)
  useEffect(() => { loadSched(); const iv = window.setInterval(() => { if (!document.hidden) loadSched(); }, 30000); return () => window.clearInterval(iv); }, []);
  function toggleAutolearn() {
    const v = !autolearn;
    setAutolearn(v); localStorage.setItem("cc-autolearn", v ? "1" : "0");
    api.updateSettings({ cc_autolearn: v }).catch(() => {});
    toast(v ? "Auto-learn on — mining your sessions for validated learnings (zero tokens, local LLM); new skills land under learned-* in the Skills tab"
            : "Auto-learn off — mining, installs and the local model all stop", v ? "ok" : "info");
  }
  function toggleMemory() {
    const v = !memory;
    setMemory(v); localStorage.setItem("cc-memory", v ? "1" : "0");
    api.updateSettings({ cc_memory: v }).catch(() => {});
    toast(v ? "Memory ON — I'll read & update the project memory" : "Memory OFF — I won't read or update memory.md (takes effect next message)", v ? "ok" : "info");
  }
  function toggleGraphify() {
    const v = !graphify;
    setGraphify(v); localStorage.setItem("cc-graphify", v ? "1" : "0");
    api.updateSettings({ cc_graphify: v }).catch(() => {});
    toast(v ? "Graphify ON — I'll use the code knowledge-graph for search (takes effect next message)" : "Graphify OFF", v ? "ok" : "info");
  }
  function toggleRtk() {
    const v = !rtk;
    setRtk(v); localStorage.setItem("cc-rtk", v ? "1" : "0");
    api.updateSettings({ cc_rtk: v }).catch(() => {});
    toast(v ? "RTK ON — shorter test, build and git-push output (takes effect next message)" : "RTK OFF", v ? "ok" : "info");
  }
  function toggleWebTools() {
    const v = !webTools;
    setWebTools(v); localStorage.setItem("cc-web-tools", v ? "1" : "0");
    api.updateSettings({ cc_web_tools: v }).catch(() => {});
    toast(v ? "Studio web tools enabled for the next message" : "Studio web tools off", v ? "ok" : "info");
  }
  function toggleCodexFast(v: boolean) {
    setCodexFast(v);
    api.updateSettings({ codex_fast: v }).catch(() => {});
    toast(v ? "Codex Fast on: faster answers, more usage. Applies from your next message." : "Codex Fast off", v ? "ok" : "info");
  }
  function toggleFastMode() {
    const v = !fastMode;
    setFastMode(v);
    api.updateSettings({ cc_fast_mode: v }).catch(() => {});
    toast(v ? "Fast mode ON — Opus answers faster (same model). Applies from your next message."
            : "Fast mode OFF", v ? "ok" : "info");
  }
  function applyStyle(id: string) {
    setOstyle(id); localStorage.setItem("cc-output-style", id);
    api.updateSettings({ cc_output_style: id }).catch(() => {});
    const nm = ostyles.find((s) => s.id === id)?.name || id;
    toast(id ? `Output style: ${nm} — applies from your next message` : "Output style off — my normal voice", id ? "ok" : "info");
  }
  function toggleOutputStyle() {
    if (ostyle) { applyStyle(""); return; }
    // ON picks the last style you used, else the bundled ASD-STE100, else whatever is installed
    const last = localStorage.getItem("cc-output-style-last") || "";
    const pick = ostyles.find((s) => s.id === last)?.id || ostyles.find((s) => s.id === "asd-ste100")?.id || ostyles[0]?.id;
    if (!pick) { toast("No output styles installed — drop a .md into ~/.claude/output-styles/", "warn"); return; }
    localStorage.setItem("cc-output-style-last", pick);
    applyStyle(pick);
  }
  // Load the installed styles when the settings popover opens, and re-sync from the backend —
  // it owns what actually gets injected, so it wins over a stale localStorage value.
  useEffect(() => {
    if (!cfg) return;
    let alive = true;
    api.outputStyles().then((r) => {
      if (!alive) return;
      setOstyles(r.styles || []);
      if ((r.active || "") !== ostyle) { setOstyle(r.active || ""); localStorage.setItem("cc-output-style", r.active || ""); }
      if (r.active) localStorage.setItem("cc-output-style-last", r.active);
    }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg]);
  // Same for the web tools: show installing…/ready/failed rather than a switch with no feedback.
  useEffect(() => {
    if (!webTools) { setWebStatus(null); return; }
    let alive = true; let iv = 0;
    const f = async () => {
      const s = await api.webStatus().catch(() => null);
      if (!alive || !s) return;
      setWebStatus(s);
      if (s.available && !s.installing) window.clearInterval(iv);
    };
    f(); iv = window.setInterval(() => { if (!document.hidden) f(); }, 4000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [webTools]);
  // While RTK is on, read whether it is installed (the backend installs it if not) and what it saved.
  useEffect(() => {
    if (!rtk || !cfg) { if (!rtk) setRtkStatus(null); return; }
    let alive = true;
    const f = () => api.rtkStatus().then((s) => { if (alive) setRtkStatus(s); }).catch(() => {});
    f();
    const iv = window.setInterval(() => { if (!document.hidden) f(); }, 5000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [rtk, cfg]);
  // While Graphify is on, poll its real install/health so the toggle can show installing…/ready/failed.
  // Stops polling once it's settled (available and not installing).
  useEffect(() => {
    if (!graphify) { setGpyStatus(null); return; }
    let alive = true; let iv = 0;
    const f = async () => {
      const s = await api.graphifyStatus().catch(() => null);
      if (!alive || !s) return;
      setGpyStatus(s);
      if (s.available && !s.installing) window.clearInterval(iv);
    };
    f(); iv = window.setInterval(() => { if (!document.hidden) f(); }, 4000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [graphify]);
  // While auto-learn is on, poll the zero-token miner's status (pending candidates, local-LLM
  // install progress, skills written) so the toggle can show what it's doing.
  useEffect(() => {
    if (!autolearn) { setAlStatus(null); return; }
    let alive = true;
    const f = async () => {
      const s = await api.autolearnStatus().catch(() => null);
      if (alive && s) setAlStatus(s);
    };
    f();
    const iv = window.setInterval(() => { if (!document.hidden) f(); }, 8000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [autolearn]);

  // switching projects (the Workspace reuses one composer) — reset & re-derive real state
  useEffect(() => {
    if (poll.current) { window.clearInterval(poll.current); poll.current = null; }
    setSending(false); onSendingChange?.(false);   // keep inflight chips — they live per-project in the store
    let alive = true;
    checkSending().then((s) => {
      if (!alive) return;
      if (s.sending) { setSending(true); onSendingChange?.(true); startPoll(); }
      else if ((useStore.getState().inflight[channel] || []).length) startPoll();   // drain leftover chips
    }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId,channel,paneFeed]);

  const btn = compact
    ? "inline-flex items-center justify-center h-[34px] w-8 rounded-lg border border-line bg-panel2 hover:bg-line text-muted shrink-0"
    : "btn !px-2 shrink-0";
  const sendBtn = compact ? "h-[34px] px-3 rounded-lg shrink-0" : "btn-primary !px-3 shrink-0";
  // The agent and settings buttons, half height and stacked: both stay one click away, and the
  // pair takes one button's width instead of two (2026-11-22, the owner's layout).
  const btnSmall = "inline-flex items-center justify-center h-[23px] w-9 rounded-md border border-line bg-panel2 hover:bg-line text-muted shrink-0";
  // ONE button for send and stop. While a turn runs and the box is empty it is Stop; as soon as
  // there is something to send it is Send again (a message sent mid-turn is picked up next).
  // To stop with text in the box, clear the box: the button turns back into Stop.
  const draft = !!msg.trim() || images.length > 0 || files.length > 0;
  const stopMode = (sending || liveSession) && !draft;
  const effortLabel = agentId === "codex"
    ? codexEffortRows(codex.models, codex.def, model, effort).find(([v]) => v === effort)?.[1]
    : agentId === "claude" || isAltEngine(agent) ? effortOptions.find(([v]) => v === effort)?.[1] : "";

  return (
    <div className={cls("composer-box relative shrink-0", compact ? "" : "border-t border-line bg-panel/70 p-2")}
      onDragOver={(e) => { if (rootPath && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDropping(true); } }}
      onDragLeave={() => setDropping(false)} onDrop={onDrop}>

      {/* drag to set how tall the input can grow - or, with a list of sent messages on top, that list */}
      {inflight.length > 1
        ? <Grip onPointerDown={sentList.startResize} title="Drag to resize the list of sent messages" className="top-0 -mt-1" />
        : <Grip onPointerDown={startComposerResize} title="Drag to resize the message box" className="top-0 -mt-1" />}

      {dropping && (
        <div className="absolute inset-1 z-30 rounded-lg border-2 border-dashed border-brand bg-brand/10 flex items-center justify-center text-brand text-xs pointer-events-none">
          Drop image to attach
        </div>
      )}

      {/* COMMENTS WAITING ON A DIFF. They are written on the lines, up in the feed, and collected
          here — one batch, one message, instead of one interruption per remark. "Send" puts them
          in the box rather than firing them, so a sentence can still be added on top. */}
      {myNotes.length > 0 && (
        <div className="mb-1.5 flex items-center gap-2 rounded border border-brand/40 bg-brand/5 px-2 py-1 text-[11px]">
          <MessageSquarePlus size={12} className="text-brand shrink-0" />
          <span className="text-text/85 tabular-nums shrink-0">
            {myNotes.length} comment{myNotes.length === 1 ? "" : "s"} on the diff
          </span>
          <span className="text-muted truncate min-w-0">{myNotes[myNotes.length - 1].note}</span>
          <button className="ml-auto chip shrink-0 hover:border-brand hover:text-brand"
            onClick={() => { insertIntoComposer(projectId, notesToPrompt(myNotes)); clearDiffNotes(projectId); }}>
            Put in the message
          </button>
          <button className="chip shrink-0 hover:text-text" title="Throw the comments away"
            onClick={() => clearDiffNotes(projectId)}><X size={11} /></button>
        </div>
      )}

      {/* autocomplete menu */}
      {menuOpen && (
        <div className="absolute bottom-12 left-2 right-2 z-50 card p-1 max-h-56 overflow-auto shadow-card">
          <div className="px-2 py-1 text-[10px] text-muted flex items-center gap-1">
            {trigger?.type === "file" ? <><AtSign size={10} /> add file as context</> : <><Hash size={10} /> slash commands</>}
          </div>
          {menuItems.map((it, i) => (
            <button key={it.label + i} ref={i === mi ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
              className={cls("w-full text-left px-2 py-1 rounded flex items-center gap-2 text-xs", i === mi ? "bg-brand/15" : "hover:bg-panel2")}
              onMouseEnter={() => setMi(i)} onClick={() => accept(i)}>
              {trigger?.type === "file" ? <FileText size={12} className="text-muted shrink-0" /> : <Terminal size={12} className="text-brand shrink-0" />}
              <span className="font-mono shrink-0">{it.label}</span>
              <span className="text-muted truncate">{it.sub}</span>
              {it.tag && <span className="chip ml-auto shrink-0 text-[9px]">{it.tag}</span>}
            </button>
          ))}
        </div>
      )}

      {/* settings popover */}
      {cfg && (
        // Anchored to the BOTTOM of the composer, not the top.
        //
        // `bottom-full` put every one of these menus above the whole box — and the box grows
        // upward as you type, so the same menu opened in a different place depending on how much
        // you had written. With a long draft it opened near the top of the window, far from the
        // button that opens it. Measuring from the bottom edge, which does not move, means it
        // opens in the same place every time; a long menu now overlays the draft instead of
        // running away from the cursor.
        //
        // It also grows upward and had already outgrown a 900px-tall window: the Model select was
        // clipped behind the nav with no way to reach it. Cap it and scroll.
        <div role="dialog" aria-label="Agent settings" className="agent-config absolute bottom-12 left-2 z-40 rounded-xl border border-line bg-panel p-3 text-xs shadow-card overflow-y-auto">
          <div className="flex items-center gap-2 pb-3">
            <AgentMark id={agentId} color={agent?.color}/>
            <strong className="text-sm">{agent?.name || agentId}</strong>
            <button title="Close settings" className="ml-auto text-muted hover:text-text" onClick={()=>setCfg(false)}><X size={16}/></button>
          </div>
          <div>
            <select aria-label="Model" className="input !py-2 !text-xs font-medium" value={model} onChange={(e) => pickModel(e.target.value)}>
              {modelsFor(agentId).map(([v, l]) => {
                const b = blockedModel(v);
                return <option key={v} value={v} title={b?.reason}>{l}{b ? " — no access yet" : ""}</option>;
              })}</select>
            {blockedModel(model) && (
              <p className="text-[10px] text-warn/90 leading-snug mt-1">
                {blockedModel(model)!.reason} The Studio found that out from the last turn and will
                try again by itself once a day.
              </p>)}</div>
          {(agentId === "codex" || agentId === "claude" || isAltEngine(agent)) && <div className="py-2">
            <div className="font-semibold mb-1.5">Reasoning effort</div>
            <div role="group" aria-label="Reasoning effort" className="flex flex-wrap rounded-md border border-line overflow-hidden bg-panel2">
              {(agentId === "codex" ? codexEffortRows(codex.models,codex.def,model,effort) : effortOptions).map(([v,label]) =>
                <button key={v} title={label} aria-pressed={effort===v} onClick={()=>pickEffort(v)}
                  className={cls("grow px-1 py-1.5 text-[11px]",effort===v?"bg-brand-600 text-white":"hover:bg-line")}>{label.split(" (")[0]}</button>)}
            </div>
          </div>}
          {agentId==="codex" && codex.models.find(m=>m.id===(model==="default"?codex.def:model))?.fast &&
            <button className="config-line" onClick={()=>toggleCodexFast(!codexFast)} title="Priority processing uses more quota">
              <Zap size={14}/> Fast mode <span className="text-muted text-[11px]">Higher usage</span>
              <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full px-0.5",codexFast?"bg-brand-600 justify-end":"bg-line")}><span className="h-4 w-4 rounded-full bg-white"/></span>
            </button>}
          {agentId === "claude" && (
            <label className="flex items-center gap-1.5 cursor-pointer text-muted"
              title={alStatus
                ? `${alStatus.pending} queued · ${alStatus.skills_written} saved this run · ${alStatus.llm.available ? "local LLM ready" : alStatus.llm.installing ? "local LLM installing" : "local LLM not set up"}`
                : "Mine your sessions for validated learnings and save them as skills (zero tokens: local harvester + local LLM)"}>
              <input type="checkbox" checked={autolearn} onChange={toggleAutolearn} /> auto-learn skills
            </label>
          )}
          {(agentId === "claude" || isAltEngine(agent)) && <>
            {/* extended-thinking toggle — maps to Claude Code's `ultrathink` (max thinking budget per message) */}
            <button className="w-full flex items-center gap-2 rounded-md border border-line bg-panel2/40 px-2 py-1.5 hover:bg-panel2"
              onClick={() => { const v = !thinking; setThinking(v); localStorage.setItem("cc-thinking", v ? "1" : "0"); }}>
              <Brain size={14} className={cls("shrink-0", thinking ? "text-brand" : "text-muted/60")} />
              <span className="text-left">
                <span className={cls("block text-xs font-medium", !thinking && "text-muted")}>Thinking</span>
                <span className="block text-[10px] text-muted/70 leading-tight">force max thinking each message</span>
              </span>
              <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0", thinking ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                <span className="h-4 w-4 rounded-full bg-white shadow" />
              </span>
            </button>
            {/* memory.md on/off — when off, I'm told not to read/use/update the persistent memory */}
            <button className="w-full flex items-center gap-2 rounded-md border border-line bg-panel2/40 px-2 py-1.5 hover:bg-panel2" onClick={toggleMemory}>
              <Database size={14} className={cls("shrink-0", memory ? "text-brand" : "text-muted/60")} />
              <span className="text-left">
                <span className={cls("block text-xs font-medium", !memory && "text-muted")}>Memory.md</span>
                <span className="block text-[10px] text-muted/70 leading-tight">read &amp; update persistent memory</span>
              </span>
              <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0", memory ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                <span className="h-4 w-4 rounded-full bg-white shadow" />
              </span>
            </button>
            {/* fast mode — Opus, faster output. Opus-only, so the row states which models it covers. */}
            <button className="w-full flex items-center gap-2 rounded-md border border-line bg-panel2/40 px-2 py-1.5 hover:bg-panel2"
              onClick={toggleFastMode}
              title={"Fast mode gives faster output — it does NOT swap to a smaller model.\n"
                + "Applies to: " + (picker.length ? picker.filter((m) => m.fast).map((m) => m.name).join(", ") || "no model of this account" : "Opus 5.5, Opus 5, Opus 4.8")
                + ".\nThe other models run at standard speed."}>
              <Zap size={14} className={cls("shrink-0", fastMode ? "text-brand" : "text-muted/60")} />
              <span className="text-left min-w-0">
                <span className={cls("block text-xs font-medium", !fastMode && "text-muted")}>Fast mode</span>
                <span className={cls("block text-[10px] leading-tight",
                  fastMode && !hasFast(model) ? "text-warn/90" : "text-muted/70")}>
                  {fastMode && !hasFast(model)
                    ? `on — but ${model === "default" ? "the default model" : model} ignores it`
                    : "faster output · same model"}
                </span>
              </span>
              <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0", fastMode ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                <span className="h-4 w-4 rounded-full bg-white shadow" />
              </span>
            </button>
          </>}
          {(agentId === "claude" || agentId === "codex" || isAltEngine(agent)) && <>
            <h4>Tools</h4>
            {/* graphify — prefer the code knowledge-graph over broad grep (cheaper context) */}
            <button className="w-full flex items-center gap-2 rounded-md border border-line bg-panel2/40 px-2 py-1.5 hover:bg-panel2" onClick={toggleGraphify}>
              <Network size={14} className={cls("shrink-0", graphify ? "text-brand" : "text-muted/60")} />
              <span className="text-left">
                <span className={cls("block text-xs font-medium", !graphify && "text-muted")}>Graphify</span>
                <span className={cls("block text-[10px] leading-tight",
                  graphify && gpyStatus?.error ? "text-danger/80"
                  : graphify && gpyStatus?.installing ? "text-warn/90" : "text-muted/70")}>
                  {graphify && gpyStatus?.installing ? "installing graphify…"
                    : graphify && gpyStatus?.error ? `install failed — ${gpyStatus.error.slice(0, 42)}`
                    : graphify && gpyStatus?.available ? "Code navigation"
                    : "search via the code knowledge-graph"}
                </span>
              </span>
              <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0", graphify ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                <span className="h-4 w-4 rounded-full bg-white shadow" />
              </span>
            </button>
            {/* RTK — compresses test / build / git-push output before the agent reads it. Never a
                read, a search, a diff or a status: those stay exact (backend rtk_tool.py). */}
            <button className="w-full flex items-center gap-2 rounded-md border border-line bg-panel2/40 px-2 py-1.5 hover:bg-panel2" onClick={toggleRtk}
              title={agentId === "codex" ? "Ask Codex to use RTK for verbose tests and builds. It can still request raw output." : "RTK shortens the output of test runs, builds, type checks, linters, installs and git add/commit/push/pull. Failures stay in full. File reads, searches, diffs and git status are never touched."}>
              <Scissors size={14} className={cls("shrink-0", rtk ? "text-brand" : "text-muted/60")} />
              <span className="text-left">
                <span className={cls("block text-xs font-medium", !rtk && "text-muted")}>RTK</span>
                <span className={cls("block text-[10px] leading-tight",
                  rtk && rtkStatus?.error ? "text-danger/80"
                  : rtk && rtkStatus?.installing ? "text-warn/90" : "text-muted/70")}>
                  {rtk && rtkStatus?.installing ? "installing RTK…"
                    : rtk && rtkStatus?.error ? `install failed — ${rtkStatus.error.slice(0, 42)}`
                    : rtk && rtkStatus?.installed && agentId === "codex" ? "Compact output"
                    : rtk && rtkStatus?.installed && (rtkStatus.saved?.tokens_saved || 0) > 0
                      ? `saved ${(rtkStatus.saved.tokens_saved! / 1000).toFixed(1)}k tokens · ${rtkStatus.saved.commands} commands`
                    : rtk && rtkStatus?.installed ? "ready · shorter test & build output"
                    : "shorter test & build output"}
                </span>
              </span>
              <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0", rtk ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                <span className="h-4 w-4 rounded-full bg-white shadow" />
              </span>
            </button>
            <button className="w-full flex items-center gap-2 rounded-md border border-line bg-panel2/40 px-2 py-1.5 hover:bg-panel2" onClick={toggleWebTools}>
              <Globe size={14} className={cls("shrink-0", webTools ? "text-brand" : "text-muted/60")} />
              <span className="text-left">
                <span className={cls("block text-xs font-medium", !webTools && "text-muted")}>Web tools</span>
                <span className={cls("block text-[10px] leading-tight",
                  webTools && webStatus?.error ? "text-danger/80"
                  : webTools && webStatus?.installing ? "text-warn/90" : "text-muted/70")}>
                  {webTools && webStatus?.installing ? "installing the fetcher…"
                    : webTools && webStatus?.error ? `install failed — ${webStatus.error.slice(0, 42)}`
                    : webTools && webStatus?.available ? "Search & read"
                    : "read pages that block robots"}
                </span>
              </span>
              <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0", webTools ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                <span className="h-4 w-4 rounded-full bg-white shadow" />
              </span>
            </button>
            {agentId !== "codex" && projectId && <ConnectorSwitches projectId={projectId} name={rootName} />}
          </>}
          <h4>Chat</h4>
          {rootPath && <button className="config-line" onClick={()=>{setCfg(false);setSharedOpen(true)}}><Brain size={14}/> Shared memory & handoff</button>}
          {cliLook !== undefined && <button className="config-line" disabled={studioCli}
            title={studioCli ? "Enabled for all projects in Settings" : "Console style for this workspace"}
            onClick={()=>setProjectCli(projectId,!projectCli)}>
            <SquareTerminal size={14}/> CLI look
            <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full px-0.5",cli?"bg-brand-600 justify-end":"bg-line")}><span className="h-4 w-4 rounded-full bg-white"/></span>
          </button>}
          <div className="config-line"><Terminal size={14}/> Command output
            <div className="ml-auto flex rounded-md overflow-hidden border border-line">
              {FEED_DETAILS.map(d=><button key={d.id} title={d.hint} onClick={()=>setFeedDetail(d.id)}
                className={cls("px-1.5 py-1 text-[11px]",feedDetail===d.id?"bg-brand-600 text-white":"hover:bg-line text-muted")}>{d.label}</button>)}
            </div>
          </div>
          <label className="config-line"><Languages size={14}/> Voice language
            <select className="ml-auto bg-panel2 border border-line rounded-md p-1" value={voiceTask}
              onChange={e=>{setVoiceTask(e.target.value);localStorage.setItem("cc-voice-task",e.target.value)}}>
              <option value="transcribe">As spoken</option><option value="translate">To English</option>
            </select>
          </label>
          {(agentId === "claude" || isAltEngine(agent)) && <>
            {/* output style — swaps my writing voice for a controlled one (ASD-STE100 &c.) */}
            <div className="rounded-md border border-line bg-panel2/40 overflow-hidden">
              <button className="w-full flex items-center gap-2 px-2 py-1.5 hover:bg-panel2" onClick={toggleOutputStyle}
                title="A system-prompt overlay that changes HOW I write — never what I can do. Same ~/.claude/output-styles/*.md files as /output-style. Costs a few hundred tokens per message while on.">
                <Languages size={14} className={cls("shrink-0", ostyle ? "text-brand" : "text-muted/60")} />
                <span className="text-left min-w-0">
                  <span className={cls("block text-xs font-medium", !ostyle && "text-muted")}>Output style</span>
                  <span className="block text-[10px] text-muted/70 leading-tight truncate">
                    {ostyle ? (ostyles.find((s) => s.id === ostyle)?.name || ostyle) : "my normal voice"}
                  </span>
                </span>
                <span className={cls("ml-auto flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0", ostyle ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
                  <span className="h-4 w-4 rounded-full bg-white shadow" />
                </span>
              </button>
              {/* The style's own description used to print here, in full. It is a paragraph of
                  prose about a setting you have already turned on, and the row above it already
                  names the style — so it said nothing new and pushed everything below it down.
                  The description still lives in the style file, where the CLI reads it. */}
              {ostyle && ostyles.length > 1 && (
                <div className="px-2 pb-1.5">
                  <select className="input !py-1 text-xs" value={ostyle}
                    onChange={(e) => { localStorage.setItem("cc-output-style-last", e.target.value); applyStyle(e.target.value); }}>
                    {ostyles.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
              )}
            </div>
            <div><label className="label !mb-0.5">Permission mode</label>
              <select className="input !py-1 text-xs" value={forcePlan ? "plan" : mode} disabled={forcePlan}
                title={forcePlan ? "Settings \u2192 Planning forces plan mode for every message" : ""}
                onChange={(e) => { writePref("mode", projectId, agentId, e.target.value); setMode(e.target.value); }}>
                {MODES.map((m) => <option key={m} value={m}>{m}</option>)}</select>
              {forcePlan && <div className="text-[10px] text-muted/70 mt-0.5">forced in Settings &rarr; Planning</div>}</div>
            <label className="flex items-center gap-1.5 cursor-pointer text-muted">
              <input type="checkbox" checked={fork} onChange={(e) => { setFork(e.target.checked); localStorage.setItem("cc-fork", e.target.checked ? "1" : "0"); }} /> new session (fork)
            </label>
          </>}
          {agentId === "codex" && (
            <CodexSettings status={codex.status} models={codex.models} def={codex.def} model={model}
              mode={mode} fast={codexFast} rootPath={rootPath} hideFast
              onFast={toggleCodexFast}
              onMode={(v) => { writePref("mode", projectId, agentId, v); setMode(v); }} />
          )}
          {agentId !== "claude" && agentId !== "codex" && <p className="text-[10px] text-muted/70 leading-snug">{agent?.note}</p>}
          {companions.filter((c) => c !== agentId).length > 0 && (
            <div className="border-t border-line pt-1.5 mt-0.5 space-y-2" key={`comp-${compNonce}`}>
              <div className="text-[10px] text-muted uppercase tracking-wide">Co-agents · answer in parallel in this chat</div>
              {companions.filter((c) => c !== agentId).map((cid) => { const ca = agents.find((a) => a.id === cid); return (
                <div key={cid} className="space-y-1">
                  <div className="text-[11px] font-medium text-text flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full shrink-0" style={{ background: ca?.color || "#888" }} /> {ca?.name || cid}
                    {ca && !ca.available && <span className="chip text-[9px] text-muted ml-1">not installed</span>}
                  </div>
                  <select className="input !py-1 text-xs w-full" value={compGet(cid, "model", "default")} onChange={(e) => compSet(cid, "model", e.target.value)}>
                    {modelsFor(cid).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                  {cid === "codex" && (
                    <div className="flex gap-1">
                      <select className="input !py-1 text-xs flex-1" title="reasoning effort" value={compGet(cid, "effort", "default")} onChange={(e) => compSet(cid, "effort", e.target.value)}>
                        {codexEffortRows(codex.models, codex.def, compGet(cid, "model", "default"), compGet(cid, "effort", "default")).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                      <span className="text-[10px] text-muted self-center">Read only</span>
                    </div>
                  )}
                </div>
              ); })}
            </div>
          )}
        </div>
      )}

      {explorerAgents && <ExplorerAgents agents={agents} onClose={()=>setExplorerAgents(false)}/>}
      {sharedOpen && rootPath && <MemoryPanel key={rootPath} path={rootPath} agents={agents} current={agentId}
        onClose={()=>setSharedOpen(false)} switchTo={id=>{setSharedOpen(false);changeAgent(id)}}/>}
      {/* agent picker menu */}
      {agentMenu && (
        <div className="absolute bottom-12 left-2 z-40 card p-1.5 w-80 max-h-[72vh] overflow-y-auto space-y-0.5 text-xs shadow-card">
          <div className="px-1.5 py-1 text-[10px] text-muted">
            <button type="button" className="float-right text-brand hover:underline" onClick={()=>{setAgentMenu(false);setExplorerAgents(true);}}>Explorer agents</button>
            Send this chat with…</div>
          {rootPath && <button className="px-1.5 py-1 text-brand flex items-center gap-2" onClick={()=>{setAgentMenu(false);setSharedOpen(true)}}><Brain size={14}/> Project memory & handoff</button>}
          {orderedAgents(agents).map((a) => (
            <div key={a.id} className={cls("rounded px-1.5 py-1.5", a.id === agentId && "bg-panel2")}>
              <div className="flex items-center gap-2">
                <AgentMark id={a.id} color={a.color} size={14}/>
                <button className="font-medium hover:text-brand disabled:opacity-50" disabled={!a.available}
                  onClick={() => { setLS("cc-agent", a.id, setAgentId); setAgentMenu(false); }} title={a.name}>{agentLabel(a)}</button>
                <div className="ml-auto flex items-center gap-1.5 shrink-0">
                  {a.id !== agentId && (
                    <label className="flex items-center gap-1 text-[10px] text-muted cursor-pointer"
                      title="Send the same request to both agents in parallel. Each replies in this chat.">
                      <input type="checkbox" disabled={!a.available && !companions.includes(a.id)} checked={companions.includes(a.id)} onChange={() => toggleCompanion(a.id)} /> co-run
                    </label>
                  )}
                  {a.available
                    ? <span className="chip text-ok text-[9px]"><Check size={9} /> installed</span>
                    : <span className="chip text-muted text-[9px]">not installed</span>}
                </div>
              </div>
              {a.id !== agentId && companions.includes(a.id) && a.streams && (
                <select aria-label={a.name + " co-run model"} className="input w-full mt-1 !py-1 text-[11px]"
                  value={compGet(a.id, "model", "default")} onChange={e => compSet(a.id, "model", e.target.value)}>
                  {modelsFor(a.id).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              )}
              {!a.available && (
                <div className="mt-1 flex items-center gap-1 pl-4">
                  <code className="flex-1 truncate bg-bg rounded px-1.5 py-1 text-[10px] text-muted font-mono">{a.install_cmd}</code>
                  <button className="p-1 rounded hover:bg-line text-muted" title="Copy install command"
                    onClick={() => { navigator.clipboard?.writeText(a.install_cmd); toast("Install command copied", "ok"); }}><Copy size={12} /></button>
                  <a className="p-1 rounded hover:bg-line text-muted" title="Open docs" href={a.install_url} target="_blank" rel="noreferrer"><ExternalLink size={12} /></a>
                </div>
              )}
              {a.id === "claude" && a.available && <div className="mt-1 pl-4"><ClaudeAccountList compact /></div>}
            </div>
          ))}
          <p className="px-1.5 pt-1 text-[10px] text-muted/70 leading-snug">Co-run sends the same message and attachments to each selected agent. Replies appear together in this chat. Each agent uses its own quota.</p>

          {/* Terminal-only CLIs. Picking one turns this pane INTO that agent: its own
              full-screen interface, no composer. Stored under a "term:" prefix so no code
              path that expects a streaming engine can ever pick it up by accident. */}
          {termAgents.length > 0 && (
            <>
              <div className="px-1.5 pt-2 pb-1 text-[10px] text-muted uppercase tracking-wide border-t border-line mt-1">
                Or open this in a terminal
              </div>
              {termAgents.map((t) => {
                // Claude Code is the one that keeps the conversation. It was hidden here until
                // the backend learned to resume: a bare `claude` opens a BLANK chat, which is
                // the one thing you never want from a button sitting next to your history.
                const mine = t.id === "claude";
                return (
                  <div key={t.id} className="rounded px-1.5 py-1.5 flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: t.color }} />
                    <button className="font-medium hover:text-brand disabled:opacity-50 truncate"
                      disabled={!t.installed}
                      title={mine ? "Open THIS conversation in a real Claude Code terminal — same session, same project. Real slash commands and the real plan dialog. Everything you type there is back in this feed when you return."
                                  : t.note}
                      onClick={() => { setLS("cc-agent", "term:" + t.id, setAgentId); setAgentMenu(false); }}>
                      {t.name}
                    </button>
                    <span className={cls("ml-auto chip text-[9px] shrink-0", mine && t.installed ? "text-brand" : "text-muted")}>
                      {!t.installed ? "not installed" : mine ? "same conversation" : "own terminal"}
                    </span>
                  </div>
                );
              })}
              <p className="px-1.5 pt-1 text-[10px] text-muted/70 leading-snug">
                These replace this chat with their own interface. Claude Code carries this
                conversation across and brings it back; the others start their own. Install any
                missing one in Settings &rarr; Coding agents.
              </p>
            </>
          )}
        </div>
      )}

      {/* schedule popover — set a delay + target workspace; the backend fires it via send() */}
      {schedOpen && (
        <div className="absolute bottom-12 right-2 z-40 card p-2.5 w-72 space-y-2 text-xs shadow-card">
          <div className="flex items-center gap-1.5 font-semibold text-text"><Clock size={13} className="text-brand" /> Schedule this prompt</div>
          <div>
            <label className="label !mb-1">Send in</label>
            <div className="flex flex-wrap gap-1">
              {SCHED_PRESETS.map(([m, l]) => (
                <button key={m} onClick={() => setSchedMin(m)}
                  className={cls("px-2 py-1 rounded-md border text-[11px]", schedMin === m ? "border-brand bg-brand/15 text-brand" : "border-line hover:bg-panel2 text-muted")}>{l}</button>
              ))}
            </div>
            <div className="flex items-center gap-1.5 mt-1.5">
              <input type="number" min={1} value={schedMin}
                onChange={(e) => setSchedMin(Math.max(1, Number(e.target.value) || 1))}
                className="input !py-1 w-16 text-xs" />
              <span className="text-muted">minutes from now</span>
            </div>
            <div className="text-[11px] text-muted mt-1">&rarr; sends at <b className="text-text">{fmtClock(Date.now() + schedMin * 60000)}</b></div>
          </div>
          <div>
            {/* Pick no days and this stays exactly the one-shot it has always been. */}
            <label className="label !mb-1">Repeat on</label>
            <div className="flex gap-1">
              {DAY_LABELS.map((lbl, i) => {
                const on = repeatDays.includes(i);
                return (
                  <button key={i} title={FULL_DAYS[i]}
                    onClick={() => setRepeatDays((d) => on ? d.filter((x) => x !== i) : [...d, i].sort((a, b) => a - b))}
                    className={cls("w-7 py-1 rounded-md border text-[11px]",
                      on ? "border-brand bg-brand/15 text-brand" : "border-line hover:bg-panel2 text-muted")}>
                    {lbl}
                  </button>
                );
              })}
            </div>
            {repeatDays.length > 0 ? (
              <div className="flex items-center gap-1.5 mt-1.5">
                <span className="text-[11px] text-muted">at</span>
                <input type="time" value={repeatTime} onChange={(e) => setRepeatTime(e.target.value)}
                  className="input !py-1 w-24 text-xs" />
                <span className="text-[11px] text-muted">every week</span>
              </div>
            ) : (
              <div className="text-[10px] text-muted/70 mt-1">No days picked — sends once.</div>
            )}
          </div>
          <div>
            <label className="label !mb-1">Workspace</label>
            <select className="input !py-1 text-xs w-full" value={schedTarget} onChange={(e) => setSchedTarget(e.target.value)}>
              <option value="">{rootName || "Current"} (current)</option>
              {roots.filter((r) => r.id !== projectId).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </div>
          <button className="btn-primary w-full !py-1.5 text-xs inline-flex items-center justify-center gap-1" onClick={scheduleSend} disabled={!msg.trim()}>
            <Clock size={13} /> Schedule send
          </button>
          {pendingCount > 0 && (
            <div className="border-t border-line pt-1.5 space-y-1 max-h-44 overflow-auto">
              <div className="text-[10px] text-muted uppercase tracking-wide">Scheduled ({pendingCount})</div>
              {sched.filter((j) => j.status === "pending").map((j) => (
                <div key={j.id} className="flex items-center gap-1.5 bg-panel2/50 rounded px-1.5 py-1">
                  <Clock size={10} className="text-brand shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-text/85">{j.message.split("\n")[0]}</div>
                    <div className="text-[10px] text-muted/70 truncate">{j.root_name || "workspace"} &middot; {fmtClock(j.send_at * 1000)}</div>
                  </div>
                  <button onClick={() => cancelSched(j.id)} className="text-muted hover:text-danger shrink-0" title="Cancel"><X size={11} /></button>
                </div>
              ))}
            </div>
          )}
          {!msg.trim() && <p className="text-[10px] text-muted/70">Type a prompt above first, then schedule it.</p>}
        </div>
      )}

      {/* in-flight messages — ALL already delivered into the live session; these drain as Claude answers */}
      <SentMessages items={inflight} state={sentList} />
      {/* with the list above it, the message box keeps its own grip right on its own edge */}
      {inflight.length > 1 && (
        <div className="relative">
          <Grip onPointerDown={startComposerResize} title="Drag to resize the message box" className="-top-1.5" />
        </div>
      )}

      {companions.some(id => id !== agentId) && (
        <div className="flex items-center flex-wrap gap-1 mb-1 text-[10px] text-muted">
          <span>Co-run with</span>
          {companions.filter(id => id !== agentId).map(id => {
            const peer = agents.find(a => a.id === id);
            const selected = compGet(id, "model", "default");
            const label = customModels[id]?.find(([v]) => v === selected)?.[1]?.split("/").pop();
            return <button type="button" className="chip max-w-[220px] hover:text-danger" key={id}
              title={"Remove " + id + " from co-run"} onClick={() => toggleCompanion(id)}>
              <span className="truncate">{peer?.name || id}{label ? " / " + label : ""}</span><X size={10} />
            </button>;
          })}
        </div>
      )}
      {/* attachment chips */}
      {(images.length > 0 || files.length > 0) && (
        <div className="flex gap-1.5 flex-wrap mb-2">
          {images.map((p, i) => (
            <div key={p} className="relative">
              <button type="button" className="block cursor-zoom-in" title="Click to view it full size" aria-label="View this picture full size"
                onClick={() => {
                  const failed = (e: any) => useStore.getState().toast(`Open failed: ${e.message}`, "danger");
                  viewImage({ src: api.wsRaw(p, rootPath), name: p.split(/[\\/]/).pop() || p,
                    onOpen: () => { api.wsOpen(p, rootPath).catch(failed); },
                    onReveal: () => { api.wsReveal(p, rootPath).catch(failed); } });
                }}>
                <img src={api.wsRaw(p, rootPath)} alt="" className="h-12 w-12 object-cover rounded border border-line hover:border-accent/60" />
              </button>
              <button className="absolute -top-1 -right-1 bg-panel border border-line rounded-full p-0.5 text-muted hover:text-danger"
                onClick={() => setImages((im) => im.filter((_, j) => j !== i))}><X size={10} /></button>
            </div>
          ))}
          {files.map((p, i) => (
            <span key={p} className="chip gap-1 max-w-[180px]">
              <FileText size={11} className="shrink-0" />
              <span className="truncate">{p.split(/[\\/]/).pop()}</span>
              <button className="hover:text-danger" onClick={() => setFiles((fs) => fs.filter((_, j) => j !== i))}><X size={10} /></button>
            </span>
          ))}
        </div>
      )}

      {/* Codex that cannot answer yet says why, and fixes it: install, or sign in */}
      {agentId === "codex" && codex.status && (!codex.status.installed || !codex.status.ready) && (
        <CodexSignIn status={codex.status} />
      )}

      {recoveries.map(d => <div key={d.id} className="flex items-center gap-2 px-2 py-1 text-xs text-warn">
        <span className="min-w-0 flex-1 truncate" title={d.msg}>Delivery unconfirmed. Check chat before resending. {d.msg}</span>
        <button className="hover:underline disabled:opacity-50" disabled={!!(msg || images.length || files.length)}
          title="Restore into an empty message box" onClick={() => {
            setMsg(d.msg); setFiles(d.files); setImages(d.images); forgetDelivery(d.id); ta.current?.focus();
          }}>Restore</button>
        <button className="text-muted hover:underline" onClick={() => forgetDelivery(d.id)}>Dismiss</button>
      </div>)}
      <div className={cls("composer-row flex items-end gap-1.5", !compact && (toolbar ? "composer-toolbar" : "composer-classic"))}>
        <div className="composer-pickers flex flex-col gap-[3px] shrink-0 self-end">
        {/* agent picker button */}
        <button className={cls(btnSmall, "relative")} title={`Agent: ${agent?.name || agentId}${companions.filter((c) => c !== agentId).length ? ` + ${companions.filter((c) => c !== agentId).join(", ")} (co-run)` : ""}`} onClick={() => { setAgentMenu((v) => !v); setCfg(false); }}>
          <AgentMark id={agentId} color={agent?.color}/>
          {companions.filter((c) => c !== agentId).length > 0 && <span className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-0.5 rounded-full bg-accent text-[9px] text-white flex items-center justify-center font-semibold">+{companions.filter((c) => c !== agentId).length}</span>}
        </button>
        {/* (the Claude|Codex quick-switch lived here — removed: the agent button above already
            picks the agent, and it cost the input ~90px of width for a duplicate control) */}
        {/* settings */}
        <button className={cls(btnSmall, "relative", autolearn && "!text-brand/90")}
          title={`${model}${(agentId === "claude" || isAltEngine(agent)) ? ` · ${effort} · ${mode}` : ""}${autolearn ? " · auto-learn on" : ""}`}
          onClick={() => { if (!cfg) loadModels(); setCfg((v) => !v); setAgentMenu(false); }}>
          <SlidersHorizontal size={14} />
          {toolbar && effortLabel && <span className="composer-effort inline-flex gap-1 items-center text-xs">
            {effortLabel.split(" (")[0]} <ChevronDown size={12} />
          </span>}
          {/* auto-learn moved into this popover; its live "working" pulse rides the settings
              button so the signal survives without costing a permanent slot in the row */}
          {autolearn && (alStatus?.llm?.installing || alStatus?.distilling || alStatus?.scanning) && (
            <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-warn animate-pulse" />
          )}
        </button>
        </div>
        {toolbar && usesConnectors && (
          <button className="composer-plug" title={connectors ? `Connectors: ${connectors.filter((r) => r.on).map((r) => connectorTitle(r.name)).join(", ") || "none"} on in this project (/mcp)` : "Connectors (/mcp)"}
            aria-label="Connectors of this project" onClick={() => { setCfg(false); setAgentMenu(false); openConnectors(projectId, rootName); }}>
            <Plug size={14} />{!!connectors?.some((r) => r.on) && <span className="tabular-nums">{connectors.filter((r) => r.on).length}</span>}
          </button>
        )}
        {/* the CLI draws a "> " inside the prompt box; the wrapper only positions that glyph —
            the textarea keeps its own auto-grow height, so nothing about typing changes */}
        <div className="composer-field relative flex-1 min-w-0 flex flex-col">
        {cli && (
          <span className="absolute left-3 top-2 text-brand select-none pointer-events-none leading-[1.45]">&gt;</span>
        )}
        <textarea ref={ta} rows={1}
          className={cls("input w-full resize-none", cli ? "!pl-7 cli-prompt-box" : "font-sans", compact ? "text-xs !py-2" : "text-sm")}
          style={{ minHeight: minH, maxHeight: maxH, ...(voicePreview && !msg ? {position:"absolute",inset:0,height:"100%",opacity:0} : {}) }}
          // the full hint wraps to three lines in a Mission-Control card and eats the chat area,
          // so the compact variant gets a short one (the long form stays in the Workspace panel)
          placeholder={voicePreview ? "" : sending
            ? "Working… Press Enter to queue a message"
            : toolbar ? `Message ${agentId === "codex" ? "Codex" : agent?.name || agentId}…`
            : (compact ? `Message ${rootName || "this session"}…` : menuHint(agentId, agent?.name, rootName, isAltEngine(agent) || agentId === "codex"))}
          value={msg} onPaste={onPaste} onChange={onChange} onKeyDown={onKeyDown}
          onFocus={() => { setCfg(false); setAgentMenu(false); setSchedOpen(false); }} />
        {voicePreview && <div role="status" aria-label="Live dictation"
          className={cls("flex items-start gap-2 text-sm text-muted leading-5 py-2",toolbar?"px-1":"px-3 bg-panel2 rounded-lg",cli && "!pl-7")}
          style={{minHeight:msg ? undefined : minH}}>
          <span className="shrink-0 h-2 w-2 mt-1.5 rounded-full bg-brand motion-safe:animate-pulse"/>
          <span className="min-w-0 break-words max-h-24 overflow-auto" ref={el=>{if(el)el.scrollTop=el.scrollHeight}}>{voicePreview}</span>
        </div>}
        </div>
        {/* voice input — click to record, click again to stop & transcribe (local Whisper; Greek→English) */}
        <VoiceButton className={btn} task={voiceTask} onPreview={setVoicePreview}
          onTask={v=>{setVoiceTask(v);localStorage.setItem("cc-voice-task",v)}}
          onText={(t) => { setMsg((m) => (m && !/\s$/.test(m) ? m + " " : m) + t); setTimeout(() => ta.current?.focus(), 0); }} />
        {/* (the →EN / raw voice-language toggle moved into the settings popover — it is a
            preference you set once, not a per-message action worth a permanent slot) */}
        {/* (the attach button is gone: pictures arrive by drag & drop or paste, which both still
            work — the owner never used the button, and it was one more slot on a crowded row) */}
        {/* schedule this prompt to send later */}
        <button className={cls(btn, "relative", schedOpen && "!text-brand !border-brand/50 !bg-brand/10")} title="Schedule this prompt to send later"
          onClick={() => { setSchedOpen((v) => !v); setCfg(false); setAgentMenu(false); if (!schedOpen) { loadRoots(); loadSched(); } }}>
          <Clock size={15} />
          {pendingCount > 0 && <span className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-0.5 rounded-full bg-brand text-[9px] text-white flex items-center justify-center font-semibold">{pendingCount}</span>}
        </button>
        {stopMode ? (
          <button className={cls(sendBtn, "composer-send !bg-danger hover:!bg-danger/85 !border-danger text-white")}
            onClick={stop}
            title={sending ? "Stop the current turn (type something and this becomes Send again)"
                           : "Stop the session running in this workspace"}><Square size={15} className="fill-current" />{toolbar && <span>Stop</span>}</button>
        ) : (
          <button className={cls(sendBtn, "composer-send")} onClick={send} disabled={!draft}
            title={!agentAvail ? `Install ${agent?.name} first` : sending ? "Send now (Claude picks it up after the current step)" : "Send"}><Send size={15} />{toolbar && <span>Send</span>}</button>
        )}
      </div>

      {/* The console keeps a status line under its prompt box — "⏵⏵ bypass permissions on ·
          Opus 5 · high · STUDIO" — and this used to copy it. In a terminal that line is the only
          place those four facts exist. Here they are all in the pane header a few centimetres
          above it, so the copy was a second answer to a question already answered, taking a row
          from the feed on every pane. The settings button beside the box opens the same popover
          the line used to open. */}

      {!agentAvail && agentId !== "codex" && (
        <div className="text-[10px] text-warn mt-1 flex items-center gap-1">
          {agent?.name} not installed · <button className="underline" onClick={() => setAgentMenu(true)}>install</button>
          {agentId !== "claude" && <>· <button className="underline" onClick={() => setLS("cc-agent", "claude", setAgentId)}>use Claude</button></>}
          {agentId === "claude" && <>· <button className="underline" onClick={() => setTab("settings")}>configure path</button></>}
        </div>
      )}
    </div>
  );
}

// (cliModeLabel lived here — it spelled the permission mode the way the console does, for the
//  status line under the prompt box. That line is gone, and it had no other caller.)

function fmtClock(ms: number) {
  const d = new Date(ms);
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const sameDay = ms >= start.getTime() && ms < start.getTime() + 86400000;
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function menuHint(agentId: string, name?: string, rootName?: string, alt?: boolean) {
  // An alternate engine works inside the project like Claude does, so the placeholder must say
  // "Message <project>" — naming the engine only when it isn't Claude.
  const inProject = agentId === "claude" || alt;
  const who = inProject
    ? (rootName ? `Message ${rootName}${agentId === "claude" ? "" : ` (${name || agentId})`}` : "Message this session")
    : `Ask ${name || agentId}`;
  return `${who}…  (@ files · / commands · Ctrl+V image · Enter to send)`;
}

type Delivery = { id: string; key: string; msg: string; files: string[]; images: string[] };
const sendingIds = new Set<string>();
let backup: Delivery[] | undefined;
function deliveries(): Delivery[] {
  if (backup) return backup;
  try { return JSON.parse(sessionStorage.getItem("studio-delivery") || "[]"); } catch { return []; }
}
function saveDeliveries(rows: Delivery[]) {
  try { sessionStorage.setItem("studio-delivery", JSON.stringify(rows)); backup = undefined; }
  catch { backup = rows; }
}
function forgetDelivery(id: string) {
  saveDeliveries(deliveries().filter(d => d.id !== id));
  window.dispatchEvent(new Event("studio-delivery"));
}
