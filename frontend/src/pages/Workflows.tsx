import { GameDashboard } from "../components/GameDashboard";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  Bot, Box, Check, ExternalLink, Eye, FolderOpen, Images,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Cpu,
  FileText,
  Hash,
  Layers,
  Loader2,
  Network,
  ScrollText,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Telescope,
  Workflow as WorkflowIcon,
  Wrench,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import BlenderWatch from "../components/BlenderWatch";
import ModelViewer from "../components/ModelViewer";
import { api } from "../api/client";
import { cls, useSetting } from "../components/ui";
import { useStore } from "../store/useStore";
import type { WorkflowAgent, WorkflowAgentEvent, WorkflowDetail, WorkflowPhase, WorkflowRun } from "../types";

// ───────── formatting helpers ─────────
const fmtTok = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k` : String(n || 0);
const fmtDur = (ms: number) => {
  const s = (ms || 0) / 1000;
  if (s < 60) return `${s.toFixed(0)}s`;
  const m = s / 60;
  if (m < 60) return `${Math.floor(m)}m ${Math.floor(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${Math.floor(m % 60)}m`;
};
const timeAgo = (ms: number) => {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
const modelShort = (m: string) =>
  (m || "")
    .replace(/\[1m\]/, "").replace(/-\d{8}$/, "")
    .replace(/^(anthropic|openai|google|meta-llama|deepseek|qwen)\//, "")
    .replace(/^claude-/, "").replace(/-/g, " ").trim();

// ───────── stalled-agent detection ─────────
// A workflow phase waits for EVERY agent in it, so ONE wedged agent stalls the entire run while its
// siblings keep reporting normally — which reads as "the workflow is just slow" instead of "one agent
// is stuck", and the chat never gets a result even though almost all the work finished. Claude Code's
// Workflow harness owns the agent loop and exposes no per-agent timeout, so the Studio cannot PREVENT
// this; what it can do is make the wedge obvious instead of invisible.
// 5 min matches the backend's agent-activity window, and it separates cleanly in practice: healthy
// agents were observed writing 0–17s apart while a wedged one had been silent for 8m+.
const STALL_MS = 300_000;

/** How long a *running* agent has been silent, or 0 when it's reporting normally / not running. */
function stalledFor(a: WorkflowAgent, now: number): number {
  if (a.state !== "running" || !a.lastProgressAt) return 0;
  const idle = now - a.lastProgressAt;
  return idle >= STALL_MS ? idle : 0;
}

// ───────── state visuals ─────────
// Tailwind purges interpolated class names (`bg-${x}`), so every colour is a COMPLETE static
// string here — that's the only way the JIT compiler emits them (no safelist in this project).
type Tone = "ok" | "warn" | "danger" | "muted" | "brand" | "accent";
const TONE: Record<Tone, { text: string; bar: string; soft: string; ring: string; border: string }> = {
  ok:     { text: "text-ok",     bar: "bg-ok",     soft: "bg-ok/15",     ring: "ring-ok/30",     border: "border-ok/40" },
  warn:   { text: "text-warn",   bar: "bg-warn",   soft: "bg-warn/15",   ring: "ring-warn/30",   border: "border-warn/50" },
  danger: { text: "text-danger", bar: "bg-danger", soft: "bg-danger/15", ring: "ring-danger/30", border: "border-danger/40" },
  muted:  { text: "text-muted",  bar: "bg-muted",  soft: "bg-muted/15",  ring: "ring-muted/30",  border: "border-line" },
  brand:  { text: "text-brand",  bar: "bg-brand",  soft: "bg-brand/15",  ring: "ring-brand/30",  border: "border-brand/50" },
  accent: { text: "text-accent", bar: "bg-accent", soft: "bg-accent/15", ring: "ring-accent/30", border: "border-accent/40" },
};

const AG = {
  running: { c: "warn", label: "running" },
  done: { c: "ok", label: "done" },
  error: { c: "danger", label: "failed" },
  queued: { c: "muted", label: "queued" },
} as const;
type AgState = keyof typeof AG;

function statusMeta(status: string, live: boolean) {
  if (live || status === "running") return { c: "ok", label: "Running", live: true };
  if (status === "completed") return { c: "brand", label: "Completed", live: false };
  if (status === "killed" || status === "canceled" || status === "cancelled") return { c: "muted", label: "Stopped", live: false };
  if (status === "error" || status === "failed") return { c: "danger", label: "Failed", live: false };
  return { c: "muted", label: status || "done", live: false };
}

function phaseIcon(title: string) {
  const t = (title || "").toLowerCase();
  if (/scope|plan|decompose/.test(t)) return Telescope;
  if (/search|find|discover/.test(t)) return Search;
  if (/fetch|read|gather|collect|map|inventor/.test(t)) return Network;
  if (/verif|review|audit|check|vote|test|qa|certif/.test(t)) return ShieldCheck;
  if (/synth|merge|report|final|summar|build|fix/.test(t)) return Sparkles;
  return Layers;
}

// a number that smoothly counts up to its target (for the big header stats)
function useCountUp(value: number, dur = 650) {
  const [disp, setDisp] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = performance.now();
    const a = from.current;
    const b = value;
    if (a === b) { setDisp(b); return; }
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      const v = a + (b - a) * e;
      setDisp(v);
      from.current = v;
      if (p < 1) raf = requestAnimationFrame(tick);
      else { from.current = b; setDisp(b); }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, dur]);
  return disp;
}

// re-render every 250ms so live elapsed timers tick
function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const iv = window.setInterval(() => { if (!document.hidden) set((n) => n + 1); }, 250);
    return () => window.clearInterval(iv);
  }, [on]);
}

// ───────── main ─────────
export default function Workflows() {
  const gameEnabled = useSetting("game_dashboard",true);
  const [game,setGame] = useState(false);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [liveCount, setLiveCount] = useState(0);
  const [total, setTotal] = useState(0);
  const [sel, setSel] = useState<{ pid: string; rid: string } | null>(null);
  const [detail, setDetail] = useState<WorkflowDetail | null>(null);
  const [q, setQ] = useState("");
  const [onlyLive, setOnlyLive] = useState(false);
  const [agent, setAgent] = useState<WorkflowAgent | null>(null);
  const [focus, setFocus] = useState(() => localStorage.getItem("workflow-3d") === "1");
  const [failed, setFailed] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const pinned = useRef(false);

  // poll the run list (fast when something is live)
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const loop = async () => {
      if (document.hidden) { timer = window.setTimeout(loop, 2000); return; }
      const r = await api.workflows(120).catch(() => null);
      if (!alive) return;
      setFailed(!r);
      if (r) {
        setRuns(r.workflows || []);
        setLiveCount(r.live || 0);
        setTotal(r.total || 0);
      }
      timer = window.setTimeout(loop, r && r.live ? 2500 : 6000);
    };
    loop();
    return () => { alive = false; window.clearTimeout(timer); };
  }, []);

  const selectedLive = runs.find(r => r.runId === sel?.rid && r.project_id === sel.pid)?.live;
  // poll the selected run's detail (fast while it's live, lazy when finished)
  useEffect(() => {
    setDetail(prev => prev?.project_id === sel?.pid && prev?.runId === sel?.rid ? prev : null);
    setDetailFailed(false);
    if (!sel) return;
    let alive = true;
    let timer = 0;
    const loop = async () => {
      if (document.hidden) { timer = window.setTimeout(loop, 2000); return; }
      const d = await api.workflow(sel.pid, sel.rid).catch(() => null);
      if (!alive) return;
      setDetailFailed(!d);
      if (d) setDetail(d);
      timer = window.setTimeout(loop, d && d.live ? 1200 : 12000);
    };
    loop();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [sel?.pid, sel?.rid, selectedLive]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return runs.filter((r) =>
      (!focus || r.modeling) && (!onlyLive || r.live) &&
      (!needle || `${r.name} ${r.defaultModel || ""} ${r.task} ${r.project_name}`.toLowerCase().includes(needle)));
  }, [runs, q, onlyLive, focus]);

  useEffect(() => {
    const current = filtered.find(r => sel?.pid === r.project_id && sel.rid === r.runId);
    if (current && (game || pinned.current || agent || current.live || !filtered[0]?.live)) return;
    if (agent) setAgent(null);
    const first = filtered[0];
    pinned.current = false;
    setSel(first ? { pid: first.project_id, rid: first.runId } : null);
  }, [filtered, sel, agent, game]);

  const selected = detail?.runId === sel?.rid && detail?.project_id === sel?.pid ? detail : null;
  const opened = selected?.agents.find(a => a.agentId === agent?.agentId);


  return (
    <div className="h-full flex bg-bg text-text overflow-hidden">
      {/* ── left: run list ── */}
      <aside className="w-[300px] shrink-0 border-r border-line bg-panel/40 flex flex-col min-h-0">
        <div className="p-3 border-b border-line">
          <div className="flex items-center gap-2">
            <WorkflowIcon size={17} className="text-brand" />
            <h1 className="font-semibold text-[15px]">Workflows</h1>
            {(focus ? filtered.some(r => r.live) : liveCount > 0) && (
              <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-ok font-medium">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-ok opacity-60 animate-ping" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-ok" />
                </span>{focus ? filtered.filter(r => r.live).length : liveCount} live
              </span>
            )}
          </div>
          <div className="mt-3 grid grid-cols-2 gap-1 rounded-lg bg-bg border border-line p-1">
            {[false, true].map(mode => (
              <button key={String(mode)} aria-pressed={!game && focus === mode} onClick={() => {
                setGame(false); setFocus(mode); setAgent(null); pinned.current = false;
                localStorage.setItem("workflow-3d", mode ? "1" : "0");
              }} className={cls("rounded-md text-xs py-1.5 flex items-center justify-center gap-1.5",
                !game && focus === mode ? "bg-brand/15 text-brand font-medium" : "text-muted hover:text-text")}>
                {mode ? <Box size={14} /> : <Layers size={14} />}{mode ? "3D models" : "All work"}
              </button>
            ))}
          </div>
          {gameEnabled && <button className={cls("mt-1.5 w-full rounded-lg border py-2 text-xs flex items-center justify-center gap-2",game?"border-brand/50 bg-brand/10 text-brand":"border-line hover:bg-panel2")}
            onClick={()=>{setFocus(false);setGame(true);setAgent(null);pinned.current=true;setOnlyLive(false);setQ("")}}>
            <Layers size={14}/> Game dashboard</button>}
          {failed && <p className="text-xs text-warn mt-2">Could not refresh runs. Retrying...</p>}
          <div className="mt-2 flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted/60" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${total} runs…`}
                className="input w-full !pl-6 !py-1.5 text-xs" />
            </div>
            <button onClick={() => setOnlyLive((v) => !v)} title="Show only live runs"
              className={cls("px-2 py-1.5 rounded-md text-[11px] border transition-colors",
                onlyLive ? "border-ok/60 bg-ok/10 text-ok" : "border-line text-muted hover:text-text")}>
              live
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto min-h-0 p-1.5 space-y-1">
          {filtered.length === 0 ? (
            <div className="text-muted/60 text-xs text-center mt-8 px-3">
              {focus ? "No matching 3D runs." : runs.length === 0 ? "Workspace activity will appear here." : "No runs match."}
            </div>
          ) : filtered.map((r) => (
            <RunRow key={`${r.project_id}/${r.runId}`} run={r}
              active={sel?.rid === r.runId && sel?.pid === r.project_id}
              onClick={() => { pinned.current = true; setSel({ pid: r.project_id, rid: r.runId }); setAgent(null); }} />
          ))}
        </div>
      </aside>

      {/* ── right: detail ── */}
      <main className="flex-1 min-w-0 relative overflow-hidden flex flex-col">
        {focus && <BlenderWatch />}
        <div className="flex-1 min-h-0 relative">
        {detailFailed && <p className="absolute top-2 right-3 z-10 rounded bg-panel p-2 text-xs text-warn">Could not refresh this run. Retrying...</p>}
        {game && gameEnabled ? <GameDashboard selected={selected} runs={runs} open={r=>{setSel({pid:r.project_id,rid:r.runId});pinned.current=true}} onAgent={setAgent}/> : !selected ? (
          <div className="h-full flex flex-col items-center justify-center text-muted gap-3 text-center px-6">
            {focus ? <Box size={40} /> : <Network size={40} />}
            <p className="text-sm">{sel ? "Loading workflow..." : focus ? "Blender activity, model exports and renders will appear here." : "Workflow runs will appear here."}</p>
          </div>
        ) : focus ? (
          <ModelWork key={selected.project_id + selected.runId} d={selected} onAgent={setAgent} />
        ) : (
          <WorkflowView key={selected.project_id + selected.runId} d={selected} onAgent={setAgent} />
        )}
        {opened && selected && (
          <AgentDrawer key={selected.project_id + selected.runId + opened.agentId} agent={opened} pid={selected.project_id} rid={selected.runId} onClose={() => setAgent(null)} />
        )}
        </div>
      </main>
    </div>
  );
}

// ───────── left list row ─────────
function RunRow({ run, active, onClick }: { run: WorkflowRun; active: boolean; onClick: () => void }) {
  const sm = statusMeta(run.status, run.live);
  const pct = run.agentCount ? Math.round((run.done / run.agentCount) * 100) : 0;
  return (
    <button onClick={onClick}
      className={cls("w-full text-left rounded-lg px-2.5 py-2 border transition-all group",
        active ? "border-brand/50 bg-brand/10" : "border-transparent hover:border-line hover:bg-panel2/50")}>
      <div className="flex items-center gap-1.5">
        {sm.live ? (
          <span className="relative flex h-2 w-2 shrink-0">
            <span className="absolute inline-flex h-full w-full rounded-full bg-ok opacity-60 animate-ping" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-ok" />
          </span>
        ) : <span className={cls("h-2 w-2 rounded-full shrink-0", TONE[sm.c as Tone].bar)} />}
        <span className="font-medium text-[13px] truncate flex-1">{run.name}</span>
        <span className="text-[10px] text-muted/70 shrink-0">{timeAgo(run.updatedMs)}</span>
      </div>
      {run.defaultModel && <p className="pl-3.5 text-[11px] text-brand truncate">{modelShort(run.defaultModel)}</p>}
      {run.task && <p className="text-[11px] text-muted mt-0.5 line-clamp-1 pl-3.5">{run.task}</p>}
      <div className="mt-1.5 pl-3.5 flex items-center gap-2 text-[10px] text-muted/80">
        <span className="inline-flex items-center gap-0.5"><Bot size={10} />{run.agentCount}</span>
        <span className="inline-flex items-center gap-0.5"><Hash size={10} />{fmtTok(run.totalTokens)}</span>
        <span className="truncate opacity-70">{run.project_name}</span>
      </div>
      {/* mini phase progress */}
      <div className="mt-1.5 pl-3.5 h-1 rounded-full bg-panel2 overflow-hidden">
        <div className={cls("h-full rounded-full transition-all", sm.live ? "bg-ok" : TONE[sm.c as Tone].bar)} style={{ width: `${pct}%` }} />
      </div>
    </button>
  );
}

// ───────── detail view ─────────
function WorkflowView({ d, onAgent }: { d: WorkflowDetail; onAgent: (a: WorkflowAgent) => void }) {
  useTick(d.live);
  const sm = statusMeta(d.status, d.live);
  const elapsed = d.live && d.startMs ? Date.now() - d.startMs : d.durationMs;
  const tok = useCountUp(d.totalTokens);
  const tools = useCountUp(d.totalToolCalls);
  const agentsDone = useCountUp(d.done);
  // useTick(d.live) above re-renders while the run is live, so this age stays current on its own.
  const stalledCount = d.agents.reduce((n, a) => n + (stalledFor(a, Date.now()) ? 1 : 0), 0);

  const openInWorkspace = useStore((s) => s.openInWorkspace);
  // Which of the two agent views to draw. Kept per PC, not per run: it is how you like to read.
  const [view, setView] = useState<AgentView>(() => {
    const v = localStorage.getItem("workflow-agent-view");
    return v === "cards" || v === "timeline" ? v : "both";
  });
  const pickView = (v: AgentView) => { setView(v); localStorage.setItem("workflow-agent-view", v); };
  const started = d.startMs ? new Date(d.startMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const outputs = d.outputs || [];

  return (
    <div className="h-full overflow-y-auto">
      {/* header: what was asked, who runs it, and the two things you can do about it */}
      <div className="px-4 pt-3.5 pb-3 border-b border-line flex items-start gap-3">
        <div className="mt-0.5 h-9 w-9 rounded-xl bg-panel2 flex items-center justify-center ring-1 ring-line shrink-0">
          <WorkflowIcon size={18} className="text-brand" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold leading-snug line-clamp-2" title={d.taskFull || d.task || d.name}>
            {d.name}
          </h2>
          <div className="mt-1 flex items-center gap-2 flex-wrap text-[12px] text-muted">
            <StatusBadge status={d.status} live={d.live} />
            {d.defaultModel && <span>{modelShort(d.defaultModel)}</span>}
            <span className="text-muted/50">·</span>
            <span className="inline-flex items-center gap-1"><FolderOpen size={12} />{d.project_name}</span>
            {started && <><span className="text-muted/50">·</span><span>started {started}</span></>}
          </div>
          {(d.taskFull || d.task) && d.name !== (d.taskFull || d.task) && (
            <p className="text-[12.5px] text-text/75 mt-1.5 line-clamp-2 leading-snug">{d.taskFull || d.task}</p>
          )}
        </div>
        {d.path && (
          <button className="btn !py-1.5 !px-3 !text-xs shrink-0 inline-flex items-center gap-1.5"
            onClick={() => openInWorkspace(d.path!)} title={`Open ${d.path} in the Workspace`}>
            <Eye size={13} /> Open in Workspace
          </button>
        )}
      </div>

      <div className="p-3 space-y-3">
        {/* the steps, the way version 1 drew them: one line, the time each one took */}
        {d.phases.length > 0 && <PhaseSteps phases={d.phases} agents={d.agents} live={d.live} />}

        {/* the numbers, one strip */}
        <div className="flex rounded-xl border border-line bg-panel overflow-hidden">
          <StatCell icon={Bot} label="agents" value={`${Math.round(agentsDone)}/${d.agentCount}`}
            note={d.running > 0 ? `${d.running} working` : ""} />
          <StatCell icon={Zap} label="new tokens" value={fmtTok(Math.round(tok))}
            title={"New tokens: the input each agent had not sent before, and what it wrote. Every API call counted once; the cache reads (the same context sent again on each call) are not in it."} />
          <StatCell icon={Wrench} label="tool calls" value={String(Math.round(tools))} />
          <StatCell icon={Clock} label={d.live ? "elapsed" : "took"} value={fmtDur(elapsed)} />
          {outputs.length > 0 && <StatCell icon={Images} label="outputs" value={String(outputs.length)} />}
          {stalledCount > 0 && (
            <StatCell icon={AlertTriangle} label="stalled" value={String(stalledCount)} danger
              title={`${stalledCount} agent${stalledCount > 1 ? "s have" : " has"} reported no progress for over `
                + `${Math.round(STALL_MS / 60000)} min. A phase waits for every agent in it, so a wedged agent `
                + `holds up the whole run — that's why it can look "slow" when it is actually stuck.`} />
          )}
        </div>

        {/* agents: the timeline of version 2, the cards, or both */}
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold">Agents</span>
          <span className="text-[12px] text-muted">{d.agentCount}</span>
          {d.running > 0 && <Loader2 size={12} className="text-warn animate-spin" />}
          <div className="ml-auto flex p-0.5 rounded-lg bg-bg border border-line" role="group" aria-label="Agent view">
            {([["both", "Timeline + cards"], ["cards", "Cards only"], ["timeline", "Timeline only"]] as const).map(([id, label]) => (
              <button key={id} type="button" aria-pressed={view === id} onClick={() => pickView(id)}
                className={cls("px-2.5 py-1 rounded-md text-[11.5px] font-medium transition-colors inline-flex items-center gap-1.5",
                  view === id ? "bg-panel2 text-text" : "text-muted hover:text-text")}>
                {id === "both" && <Clock size={12} />}{label}
              </button>
            ))}
          </div>
        </div>

        {view !== "cards" && d.agents.length > 0 && <AgentTimeline d={d} onAgent={onAgent} />}

        {view !== "timeline" && (
          <div className="flex gap-3 items-start">
            <div className="flex-1 min-w-0">
              <AgentBoard agents={d.agents} phases={d.phases} onAgent={onAgent} />
            </div>
            {d.logs.length > 0 && (
              <div className="w-72 shrink-0 hidden xl:block sticky top-2">
                <LogStream logs={d.logs} live={d.live} />
              </div>
            )}
          </div>
        )}

        {/* what the run saved: pictures and models, the same viewer the 3D view uses */}
        {outputs.length > 0 && (
          <Section title={`Outputs · ${outputs.length}`} icon={Images} defaultOpen>
            <OutputsGallery files={outputs} live={d.live} />
          </Section>
        )}

        {/* result (finished runs) */}
        {d.result && (
          <Section title="Result" icon={Sparkles} defaultOpen={!d.live}>
            <pre className="text-[12px] text-text/85 whitespace-pre-wrap break-words font-mono bg-panel/50 rounded-lg p-3 border border-line max-h-[420px] overflow-auto">{d.result}</pre>
          </Section>
        )}
      </div>
    </div>
  );
}

type AgentView = "both" | "cards" | "timeline";

function StatCell({ icon: Icon, label, value, note, title, danger }: {
  icon: any; label: string; value: string; note?: string; title?: string; danger?: boolean;
}) {
  return (
    <div title={title} className="flex-1 min-w-0 px-3.5 py-2 border-r border-line last:border-r-0">
      <div className={cls("flex items-center gap-1.5 text-[10.5px] uppercase tracking-wide font-semibold",
        danger ? "text-danger" : "text-muted")}>
        <Icon size={12} />{label}
      </div>
      <div className="mt-0.5 font-semibold text-[16px] tabular-nums truncate">
        {value}{note && <span className="ml-1.5 text-[11.5px] font-medium text-muted">{note}</span>}
      </div>
    </div>
  );
}

// ───────── when each agent ran ─────────
// A journal agent knows when it started. An agent seen in a chat knows only when it last moved
// and how long it ran, so it is placed back from its last move. Neither is ever guessed further.
function agentSpan(a: WorkflowAgent, d: WorkflowDetail, now: number): [number, number] | null {
  // Last resort, the run's own start and end: a chat's main agent carries no times of its own.
  const runEnd = d.live ? now : (d.startMs ? d.startMs + (d.durationMs || 0) : 0);
  const end = a.state === "running"
    ? (d.live ? now : (a.lastProgressAt || now))
    : (a.startedAt && a.durationMs ? a.startedAt + a.durationMs : (a.lastProgressAt || runEnd));
  const start = a.startedAt || (end && a.durationMs ? end - a.durationMs : 0) || d.startMs || 0;
  if (!start || !end) return null;
  return [start, Math.max(end, start)];
}

function clock(ms: number) {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

// ───────── the steps, on one line ─────────
function PhaseSteps({ phases, agents, live }: { phases: WorkflowPhase[]; agents: WorkflowAgent[]; live: boolean }) {
  const now = Date.now();
  // How long a step took: its first agent's start to its last agent's end.
  const took = (p: WorkflowPhase) => {
    let a0 = 0, a1 = 0;
    for (const a of agents) {
      if ((a.phaseIndex || 0) !== p.index || !a.startedAt) continue;
      const end = a.state === "running" ? (live ? now : a.lastProgressAt || now) : a.startedAt + (a.durationMs || 0);
      a0 = a0 ? Math.min(a0, a.startedAt) : a.startedAt;
      a1 = Math.max(a1, end);
    }
    return a0 && a1 > a0 ? a1 - a0 : 0;
  };
  return (
    <div className="flex items-center rounded-xl border border-line bg-panel px-4 py-2.5 overflow-x-auto">
      {phases.map((p, i) => {
        const ms = took(p);
        const next = phases[i + 1];
        return (
          <Fragment key={p.index}>
            <div className={cls("flex items-center gap-2 text-[12.5px] whitespace-nowrap shrink-0",
              p.state === "pending" && "text-muted")} title={p.detail || p.title}>
              <span className={cls("h-[22px] w-[22px] rounded-full grid place-items-center text-[11px] font-bold border-[1.5px]",
                p.state === "done" ? "bg-ok/15 border-ok text-ok"
                  : p.state === "running" ? "border-brand text-brand ring-4 ring-brand/15"
                  : "border-line text-muted")}>
                {p.state === "done" ? <Check size={12} strokeWidth={3} /> : i + 1}
              </span>
              <span className={cls(p.state === "running" && "font-medium")}>{p.title}</span>
              <span className="text-[11px] text-muted/80">
                {p.state === "running" ? `running${ms ? " " + fmtDur(ms) : ""}` : p.state === "done" && ms ? fmtDur(ms) : ""}
                {p.agentCount > 1 ? ` · ${p.done}/${p.agentCount}` : ""}
                {p.error ? <span className="text-danger"> · {p.error} failed</span> : null}
              </span>
            </div>
            {next && (
              <span className={cls("flex-1 h-[2px] mx-3 rounded-full min-w-[24px]",
                p.state === "done" && next.state !== "pending" ? "bg-ok"
                  : p.state === "done" ? "bg-gradient-to-r from-ok to-line"
                  : p.state === "running" ? "bg-gradient-to-r from-brand from-50% to-line to-50%"
                  : "bg-line")} />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

// ───────── the timeline: one lane per agent ─────────
function AgentTimeline({ d, onAgent }: { d: WorkflowDetail; onAgent: (a: WorkflowAgent) => void }) {
  const now = Date.now();
  const spans = d.agents.map((a) => agentSpan(a, d, now));
  const known = spans.filter(Boolean) as [number, number][];
  if (!known.length) return null;
  const t0 = Math.min(d.startMs || Infinity, ...known.map((s) => s[0]));
  const t1 = Math.max(d.live ? now : 0, ...known.map((s) => s[1]), t0 + 60_000);
  const pct = (t: number) => ((t - t0) / (t1 - t0)) * 100;
  const ticks = Array.from({ length: 6 }, (_, i) => t0 + ((t1 - t0) * i) / 5);
  return (
    <div className="rounded-xl border border-line bg-panel overflow-hidden">
      <div className="flex text-[10.5px] text-muted/80 font-mono border-b border-line">
        <div className="w-[190px] shrink-0 px-3 py-1.5">agent</div>
        <div className="flex-1 relative py-1.5 mr-3">
          {ticks.map((t, i) => (
            <span key={i} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${(i / 5) * 100}%` }}>
              {i === 0 ? <span className="translate-x-1/2 inline-block">{clock(t)}</span> : i === 5 ? <span className="-translate-x-1/2 inline-block">{clock(t)}</span> : clock(t)}
            </span>
          ))}
          &nbsp;
        </div>
      </div>
      <div className="max-h-[300px] overflow-y-auto">
        {d.agents.map((a, i) => {
          const s = spans[i];
          const stalled = stalledFor(a, now);
          const bar = stalled || a.state === "error" ? "bg-danger/25 border-danger/60 text-danger"
            : a.state === "running" ? "bg-brand/20 border-brand/60 text-brand wf-stripes"
            : a.state === "done" ? "bg-ok/15 border-ok/45 text-ok"
            : "bg-panel2 border-line border-dashed text-muted";
          const left = s ? pct(s[0]) : d.live ? pct(now) : 0;
          const width = s ? Math.max(pct(s[1]) - pct(s[0]), 0.8) : 0;
          return (
            <button key={a.agentId} type="button" onClick={() => onAgent(a)}
              className="w-full flex items-center text-left border-b border-line/50 last:border-b-0 hover:bg-panel2/40 h-9">
              <div className="w-[190px] shrink-0 px-3 flex items-center gap-2 min-w-0">
                <AgentDot state={a.state} />
                <span className="min-w-0">
                  <span className="block text-[12px] font-medium truncate">{a.label || `agent ${a.index}`}</span>
                  {a.model && <span className="block text-[10px] text-muted truncate -mt-0.5">{modelShort(a.model)}</span>}
                </span>
              </div>
              <div className="flex-1 relative h-full mr-3">
                {ticks.slice(1, 5).map((_, k) => (
                  <span key={k} className="absolute top-0 bottom-0 w-px bg-line/40" style={{ left: `${((k + 1) / 5) * 100}%` }} />
                ))}
                {s ? (
                  <span className={cls("absolute top-1.5 bottom-1.5 rounded-md border px-1.5 text-[10.5px] leading-[22px] truncate", bar)}
                    style={{ left: `${left}%`, width: `${width}%`, minWidth: 6 }}
                    title={`${a.label} · ${clock(s[0])}–${clock(s[1])} · ${fmtDur(s[1] - s[0])}`}>
                    {width > 9 ? (a.state === "running" ? (a.lastTool || "working") : fmtDur(s[1] - s[0])) : ""}
                  </span>
                ) : (
                  <span className={cls("absolute top-1.5 bottom-1.5 rounded-md border px-1.5 text-[10.5px] leading-[22px]", bar)}
                    style={{ left: `${Math.min(left, 88)}%` }}>queued</span>
                )}
                {d.live && <span className="absolute top-0 bottom-0 w-[2px] bg-danger/80" style={{ left: `${pct(now)}%` }} />}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ───────── saved pictures and models ─────────
type OutputFile = NonNullable<WorkflowDetail["outputs"]>[number];
function OutputsGallery({ files, live, big }: { files: OutputFile[]; live: boolean; big?: boolean }) {
  const [picked, setPicked] = useState("");
  const file = files.find(f => f.path === picked) || files[0];
  const model = file?.kind === "model";
  const canOrbit = model && /\.(glb|obj|stl|ply)$/i.test(file.name);
  const url = file && (/\.(obj|stl|ply)$/i.test(file.name) ? api.wsModel(file.path) : api.wsRaw(file.path)) + "&v=" + file.modified;
  return (
    <div className="space-y-2">
      <section className="rounded-xl border border-line bg-panel/40 overflow-hidden">
        <div className={cls("flex items-center justify-center bg-black/30", big ? "h-[clamp(240px,49vh,740px)]" : "h-[clamp(220px,40vh,520px)]")}>
          {!file ? (
            <div className="text-center text-muted text-xs space-y-2 px-4">
              <Images className="mx-auto text-brand/70" size={30} />
              <p>{live ? "Waiting for a saved render or model export..." : "No saved previews found for this run."}</p>
              <p>Previews update when the agent saves a file.</p>
            </div>
          ) : !model ? <img key={url} alt={file.name} src={url} className="object-contain w-full h-full" />
            : canOrbit ? <ModelViewer src={url} />
            : <button className="text-sm text-brand hover:underline" onClick={() => api.wsOpen(file.path)}>Open {file.name} in its desktop app</button>}
        </div>
        {file && <div className="flex items-center gap-3 text-xs px-3 py-2 border-t border-line">
          <span className="truncate" title={file.path}>{file.name}</span>
          <span className="text-muted shrink-0">{timeAgo(file.modified)}</span>
          <button onClick={() => setPicked("")} className={cls("ml-auto shrink-0", picked ? "text-muted hover:text-text" : "text-brand")}>
            {picked ? "Follow latest" : "Following latest"}
          </button>
          <button title="Open in its program" onClick={() => api.wsOpen(file.path)} className="text-muted hover:text-text"><ExternalLink size={15} /></button>
          <button title="Show in folder" onClick={() => api.wsReveal(file.path)} className="text-muted hover:text-text"><FolderOpen size={15} /></button>
        </div>}
      </section>
      {files.length > 1 && (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {files.map(f => (
            <button key={f.path} onClick={() => setPicked(f.path)} title={f.path}
              className={cls("w-32 shrink-0 rounded-lg border bg-panel overflow-hidden text-xs",
                file === f ? "border-brand text-brand" : "border-line text-muted hover:text-text")}>
              {f.kind === "image" ? <img src={api.wsRaw(f.path) + "&w=256&v=" + f.modified} loading="lazy"
                alt="" className="h-20 w-full object-cover" /> : <Box className="mx-auto h-20" />}
              <div className="truncate px-2 py-1">{f.name}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function StatusBadge({ status, live }: { status: string; live: boolean }) {
  const sm = statusMeta(status, live);
  return (
    <span className={cls("inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ring-1",
      TONE[sm.c as Tone].text, TONE[sm.c as Tone].soft, TONE[sm.c as Tone].ring)}>
      {sm.live
        ? <span className="relative flex h-1.5 w-1.5"><span className="absolute inline-flex h-full w-full rounded-full bg-ok opacity-70 animate-ping" /><span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-ok" /></span>
        : status === "completed" ? <CheckCircle2 size={12} /> : status === "killed" ? <Square size={11} /> : <XCircle size={12} />}
      {sm.label}
    </span>
  );
}

// ───────── agent board (grouped by phase) ─────────
function AgentBoard({ agents, phases, onAgent }: { agents: WorkflowAgent[]; phases: WorkflowPhase[]; onAgent: (a: WorkflowAgent) => void }) {
  // group agents by phaseIndex, ordered by phase
  const groups = useMemo(() => {
    const byPhase = new Map<number, WorkflowAgent[]>();
    for (const a of agents) {
      const k = a.phaseIndex || 0;
      if (!byPhase.has(k)) byPhase.set(k, []);
      byPhase.get(k)!.push(a);
    }
    const order = phases.length ? phases.map((p) => p.index) : [...byPhase.keys()].sort((a, b) => a - b);
    for (const k of byPhase.keys()) if (!order.includes(k)) order.push(k);
    return order.filter((k) => byPhase.has(k)).map((k) => ({
      index: k,
      title: phases.find((p) => p.index === k)?.title || byPhase.get(k)?.[0]?.phaseTitle || (k ? `Phase ${k}` : "Agents"),
      agents: byPhase.get(k)!,
    }));
  }, [agents, phases]);

  if (agents.length === 0)
    return <div className="text-muted/60 text-sm text-center py-12"><Loader2 size={18} className="inline animate-spin mr-2" />waiting for the first agent to spawn…</div>;

  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <AgentGroup key={g.index} title={g.title} agents={g.agents} onAgent={onAgent} />
      ))}
    </div>
  );
}

function AgentGroup({ title, agents, onAgent }: { title: string; agents: WorkflowAgent[]; onAgent: (a: WorkflowAgent) => void }) {
  const running = agents.some((a) => a.state === "running");
  const [open, setOpen] = useState(true);
  const done = agents.filter((a) => a.state === "done").length;
  const Icon = phaseIcon(title);
  return (
    <div>
      <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 w-full text-left mb-1.5 group">
        {open ? <ChevronDown size={13} className="text-muted" /> : <ChevronRight size={13} className="text-muted" />}
        <Icon size={13} className={running ? "text-warn" : "text-brand"} />
        <span className="font-semibold text-[13px]">{title}</span>
        <span className="text-[11px] text-muted">{done}/{agents.length}</span>
        {running && <Loader2 size={11} className="text-warn animate-spin" />}
        <span className="flex-1 h-px bg-line ml-1 group-hover:bg-line/80" />
      </button>
      {open && (
        <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]">
          {agents.map((a, i) => <AgentCard key={a.agentId} a={a} idx={i} onClick={() => onAgent(a)} />)}
        </div>
      )}
    </div>
  );
}

function AgentCard({ a, idx, onClick }: { a: WorkflowAgent; idx: number; onClick: () => void }) {
  const st = AG[a.state as AgState] || AG.queued;
  const running = a.state === "running";
  const stalled = stalledFor(a, Date.now());
  const doing = stalled
    ? `no progress for ${fmtDur(stalled)} — looks wedged`
    : running
      ? (a.lastToolSummary || (a.lastTool ? `${a.lastTool}…` : "working…"))
      : (a.resultPreview || a.lastToolSummary || "");
  return (
    <button onClick={onClick}
      style={{ animationDelay: `${Math.min(idx, 36) * 22}ms` }}
      className={cls("wf-spawn text-left rounded-xl p-2.5 border bg-panel/50 hover:bg-panel2/60 transition-colors relative overflow-hidden group",
        stalled ? "border-danger/60" : running ? "border-warn/50 wf-glow" : a.state === "error" ? "border-danger/40" : "border-line")}>
      <span className={cls("absolute left-0 top-0 bottom-0 w-[3px]", stalled ? TONE.danger.bar : TONE[st.c as Tone].bar)} />
      <div className="flex items-center gap-1.5 pl-1">
        <AgentDot state={a.state} />
        <span className="font-semibold text-[12.5px] truncate flex-1">{a.label || `agent ${a.index}`}</span>
        {stalled > 0 && (
          <span className="text-[9px] text-danger bg-danger/15 px-1 rounded inline-flex items-center gap-0.5 shrink-0"
            title={`No progress for ${fmtDur(stalled)}. This agent looks wedged — its phase cannot finish until it `
              + `returns, so the whole run stays "running". Open it to see where it stopped.`}>
            <AlertTriangle size={9} /> stalled {fmtDur(stalled)}
          </span>
        )}
        {a.attempt > 1 && <span className="text-[9px] text-warn bg-warn/15 px-1 rounded">retry {a.attempt}</span>}
      </div>
      {doing && (
        <p className={cls("text-[11px] mt-1 pl-1 line-clamp-2 leading-snug",
          stalled ? "text-danger/90" : running ? "text-warn/90" : "text-muted")}>
          {running && !stalled && a.lastTool && <span className="font-mono text-[10px] text-warn mr-1">{a.lastTool}</span>}
          {doing}
        </p>
      )}
      <div className="flex items-center gap-2 mt-1.5 pl-1 text-[10px] text-muted/80">
        <span className="inline-flex items-center gap-0.5" title={"New tokens: the input each agent had not sent before, and what it wrote. Every API call counted once; the cache reads (the same context sent again on each call) are not in it."}><Zap size={9} />{fmtTok(a.tokens)}</span>
        <span className="inline-flex items-center gap-0.5"><Wrench size={9} />{a.toolCalls}</span>
        {a.durationMs > 0 && <span className="inline-flex items-center gap-0.5"><Clock size={9} />{fmtDur(a.durationMs)}</span>}
        {a.model && <span className="ml-auto truncate opacity-60 max-w-[80px]">{modelShort(a.model)}</span>}
      </div>
    </button>
  );
}

function AgentDot({ state }: { state: string }) {
  if (state === "running")
    return (
      <span className="relative flex h-3.5 w-3.5 items-center justify-center shrink-0">
        <span className="absolute inset-0 rounded-full" style={{ background: "conic-gradient(rgb(var(--c-warn)), transparent 75%)" }} />
        <span className="wf-spin absolute inset-0 rounded-full" style={{ background: "conic-gradient(transparent, rgb(var(--c-warn)) 80%, transparent)" }} />
        <span className="relative h-1.5 w-1.5 rounded-full bg-warn" />
      </span>
    );
  if (state === "done") return <CheckCircle2 size={14} className="text-ok shrink-0" />;
  if (state === "error") return <XCircle size={14} className="text-danger shrink-0" />;
  return <Circle size={13} className="text-muted shrink-0" />;
}

// ───────── narrator / logs ─────────
function LogStream({ logs, live }: { logs: string[]; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [logs.length]);
  return (
    <div className="rounded-xl border border-line bg-panel/40 overflow-hidden">
      <div className="px-2.5 py-1.5 border-b border-line flex items-center gap-1.5 text-[11px] font-semibold text-muted uppercase tracking-wide">
        <ScrollText size={12} /> Narrator
        {live && <Activity size={11} className="text-ok animate-pulse ml-auto" />}
      </div>
      <div ref={ref} className="max-h-[440px] overflow-y-auto p-2 space-y-1 text-[11px] font-mono">
        {logs.map((l, i) => (
          <div key={i} className={cls("wf-rise leading-snug break-words", i === logs.length - 1 ? "text-text" : "text-muted/85")}>
            <span className="text-muted/40 select-none mr-1">›</span>{l}
          </div>
        ))}
      </div>
    </div>
  );
}

// ───────── collapsible section ─────────
function Section({ title, icon: Icon, defaultOpen, children }: { title: string; icon: any; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(!!defaultOpen);
  return (
    <div className="rounded-xl border border-line bg-panel/30 overflow-hidden">
      <button onClick={() => setOpen((o) => !o)} className="w-full flex items-center gap-1.5 px-3 py-2 text-[13px] font-semibold hover:bg-panel2/40">
        {open ? <ChevronDown size={14} className="text-muted" /> : <ChevronRight size={14} className="text-muted" />}
        <Icon size={14} className="text-accent" />{title}
      </button>
      {open && <div className="px-3 pb-3">{children}</div>}
    </div>
  );
}

// ───────── agent drawer (click an agent) ─────────
function AgentDrawer({ agent, pid, rid, onClose }: { agent: WorkflowAgent; pid: string; rid: string; onClose: () => void }) {
  const [events, setEvents] = useState<WorkflowAgentEvent[] | null>(null);
  // the COMPLETE prompt this agent was given — the card and the journal only carry a preview
  const [fullPrompt, setFullPrompt] = useState("");
  const [showFull, setShowFull] = useState(false);
  const [tools, setTools] = useState<{ name: string; count: number }[]>([]);
  const [files, setFiles] = useState<{ path: string; count: number }[]>([]);
  const [tab, setTab] = useState<"timeline" | "tools" | "prompt">("timeline");
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(agent.state === "running");
  useEffect(() => {
    if (scroll.current && tab === "timeline" && follow.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [events, tab]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    // The drawer is keyed by agent. A final refresh keeps the current tab and scroll position.
    let timer = 0;
    const refresh = () => api.workflowAgent(pid, rid, agent.agentId).then((r) => {
      if (!alive) return;
      setEvents(r.events || []);
      setFullPrompt(r.prompt || "");
      setTools(r.toolCounts || []);
      setFiles(r.files || []);
      setLoading(false);
    }).catch(() => { if (alive) setLoading(false); }).finally(() => {
      if (alive && agent.state === "running") timer = window.setTimeout(refresh, 1500);
    });
    refresh();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [pid, rid, agent.agentId, agent.state]);
  const st = AG[agent.state as AgState] || AG.queued;

  return (
    <>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px] z-20 animate-[fadeIn_0.15s_ease]" onClick={onClose} />
      <div className="absolute inset-y-0 right-0 w-full max-w-[440px] bg-panel border-l border-line z-30 flex flex-col shadow-2xl"
        style={{ animation: "slideInRight 0.22s cubic-bezier(0.22,1,0.36,1)" }}>
        <div className="p-3 border-b border-line flex items-start gap-2">
          <AgentDot state={agent.state} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h3 className="font-bold text-[14px] truncate">{agent.label || `agent ${agent.index}`}</h3>
              <span className={cls("text-[10px] px-1.5 py-0.5 rounded-full font-medium shrink-0", TONE[st.c as Tone].text, TONE[st.c as Tone].soft)}>{st.label}</span>
            </div>
            <div className="text-[11px] text-muted mt-0.5 flex flex-wrap gap-x-2">
              {agent.phaseTitle && <span>{agent.phaseTitle}</span>}
              {agent.model && <span>· {modelShort(agent.model)}</span>}
              <span title={"New tokens: the input each agent had not sent before, and what it wrote. Every API call counted once; the cache reads (the same context sent again on each call) are not in it."}>· {fmtTok(agent.tokens)} new tok</span>
              <span>· {agent.toolCalls} tools</span>
              {agent.durationMs > 0 && <span>· {fmtDur(agent.durationMs)}</span>}
            </div>
          </div>
          <button onClick={onClose} className="text-muted hover:text-text p-0.5"><X size={16} /></button>
        </div>
        <div className="flex items-center gap-1 px-3 pt-2 border-b border-line">
          {([["timeline", "Timeline"], ["tools", "Tools"], ["prompt", "Prompt"]] as const).map(([id, label]) => (
            <button key={id} onClick={() => setTab(id)}
              className={cls("px-2.5 py-1.5 text-[11px] font-medium border-b-2 -mb-px transition-colors",
                tab === id ? "border-brand text-text" : "border-transparent text-muted hover:text-text")}>
              {label}
              {id === "tools" && tools.length > 0 && (
                <span className="ml-1 text-[9px] text-muted/70">{agent.toolCalls}</span>
              )}
            </button>
          ))}
        </div>
        <div ref={scroll} className="flex-1 overflow-y-auto p-3 space-y-3"
          onScroll={e => {
            const el = e.currentTarget;
            if (tab === "timeline") follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}>
          {tab === "timeline" && (
            <>
              {loading ? (
                <div className="text-muted/60 text-xs flex items-center gap-2 py-3"><Loader2 size={13} className="animate-spin" /> reading agent transcript…</div>
              ) : events && events.length ? (
                <div className="space-y-1.5">{events.map((e, i) => <AgentEventRow key={i} e={e} />)}</div>
              ) : (
                <div className="text-muted/50 text-xs py-2">No transcript captured for this agent.</div>
              )}
              {agent.resultPreview && (
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted/70 mb-1 flex items-center gap-1"><Sparkles size={11} /> result</div>
                  <pre className="text-[11px] text-text/80 whitespace-pre-wrap break-words font-mono bg-panel2/50 rounded-lg p-2 border border-line max-h-52 overflow-auto">{agent.resultPreview}</pre>
                </div>
              )}
            </>
          )}

          {tab === "tools" && (() => {
            const top = tools[0]?.count || 1;
            return (
              <>
                <div className="grid grid-cols-2 gap-1.5">
                  {[["model", agent.model ? modelShort(agent.model) : "—"],
                    ["new tokens", fmtTok(agent.tokens)],
                    ["tool calls", String(agent.toolCalls)],
                    ["active for", agent.durationMs > 0 ? fmtDur(agent.durationMs) : "—"]].map(([k, v]) => (
                    <div key={k} className="rounded-lg border border-line bg-panel2/40 px-2 py-1.5">
                      <div className="text-[9px] uppercase tracking-wide text-muted/70">{k}</div>
                      <div className="text-[12px] font-mono truncate">{v}</div>
                    </div>
                  ))}
                </div>

                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted/70 mb-1 flex items-center gap-1">
                    <Wrench size={11} /> tools used
                  </div>
                  {tools.length ? (
                    <div className="space-y-1">
                      {tools.map((t) => (
                        <div key={t.name} className="flex items-center gap-2">
                          <span className="text-[11px] font-mono w-24 shrink-0 truncate">{t.name}</span>
                          <span className="flex-1 h-1.5 rounded-full bg-panel2 overflow-hidden">
                            <span className="block h-full rounded-full bg-brand-600"
                              style={{ width: `${Math.max(4, (t.count / top) * 100)}%` }} />
                          </span>
                          <span className="text-[11px] font-mono text-muted w-8 text-right">{t.count}</span>
                        </div>
                      ))}
                    </div>
                  ) : <div className="text-muted/50 text-xs">No tool calls recorded.</div>}
                </div>

                {!!files.length && (
                  <div>
                    <div className="text-[10px] uppercase tracking-wide text-muted/70 mb-1 flex items-center gap-1">
                      <FileText size={11} /> files it changed
                    </div>
                    <div className="space-y-0.5">
                      {files.map((f) => (
                        <div key={f.path} className="flex items-center gap-2 text-[11px]">
                          <span className="font-mono text-muted w-8 shrink-0 text-right">{f.count}×</span>
                          <span className="font-mono truncate text-text/85" title={f.path}>
                            {f.path.split(/[\\/]/).slice(-2).join("/")}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            );
          })()}

          {tab === "prompt" && (
            fullPrompt || agent.promptPreview ? (() => {
              const text = fullPrompt || agent.promptPreview;
              const long = text.length > 1200;
              const shown = long && !showFull ? text.slice(0, 1200).trimEnd() + "…" : text;
              return (
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted/70 mb-1 flex items-center gap-1">
                    <Cpu size={11} /> what it was told to do
                    <span className="ml-auto normal-case tracking-normal text-muted/60">{text.length.toLocaleString()} chars</span>
                  </div>
                  <p className="text-[12px] text-text/85 whitespace-pre-wrap break-words bg-panel2/50 rounded-lg p-2 border border-line">{shown}</p>
                  <div className="flex items-center gap-2 mt-1">
                    {long && (
                      <button className="text-[11px] text-brand hover:underline" onClick={() => setShowFull((v) => !v)}>
                        {showFull ? "see less" : "see more"}
                      </button>
                    )}
                    <button className="text-[11px] text-muted hover:text-text"
                      onClick={() => { navigator.clipboard?.writeText(text); }}>copy</button>
                  </div>
                </div>
              );
            })() : <div className="text-muted/50 text-xs py-2">No prompt captured.</div>
          )}
        </div>
      </div>
    </>
  );
}

function AgentEventRow({ e }: { e: WorkflowAgentEvent }) {
  if (e.kind === "thinking")
    return <div className="text-[11px] text-muted/80 italic border-l-2 border-accent/40 pl-2 line-clamp-4">{e.text}</div>;
  if (e.kind === "tool")
    return (
      <div className="text-[11px] flex items-start gap-1.5">
        <Wrench size={11} className="text-brand mt-0.5 shrink-0" />
        <span><span className="font-semibold text-text/90">{e.verb || e.tool}</span>{e.text && <span className="text-muted font-mono ml-1 break-all">{e.text}</span>}</span>
      </div>
    );
  return <div className="text-[12px] text-text/85 whitespace-pre-wrap break-words border-l-2 border-brand/50 pl-2">{e.text}</div>;
}

function ModelWork({ d, onAgent }: { d: WorkflowDetail; onAgent: (a: WorkflowAgent) => void }) {
  const files = d.outputs || [];
  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      <div className="flex items-center gap-2">
        <Box className="text-brand" size={19} />
        <h2 className="font-semibold truncate">{d.project_name}</h2>
        <StatusBadge status={d.status} live={d.live} />
        <span className="ml-auto text-xs text-muted">{files.length} saved outputs</span>
      </div>
      <div className="grid gap-2 grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))]">
        {d.agents.filter(a => a.modeling || a.agentId === "main" || !d.agents.some(x => x.modeling)).map(a => (
          <button key={a.agentId} onClick={() => onAgent(a)}
            className="rounded-xl border border-line bg-panel p-3 text-left min-w-0 hover:border-brand/50">
            <div className="flex items-center gap-2 text-sm"><AgentDot state={a.state} />
              <b className="truncate">{a.label}</b>
              <span className="ml-auto truncate text-xs text-brand" title={a.model}>{modelShort(a.model)}</span>
            </div>
            <p className="text-xs mt-1.5 text-muted truncate" title={a.lastToolSummary}>
              {a.lastTool} {a.lastToolSummary || a.resultPreview || a.promptPreview}
            </p>
          </button>
        ))}
      </div>
      <OutputsGallery files={files} live={d.live} big />
    </div>
  );
}
