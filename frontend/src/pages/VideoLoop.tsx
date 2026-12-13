import { useEffect, useRef, useState } from "react";
import {
  ArrowRight, Bot, CheckCircle2, CircleAlert, Clapperboard, Eye, FileVideo, FolderOpen, Hammer, Loader2, Lock,
  Play, RotateCcw, ShieldCheck, Sparkles, Square, Stamp, UserX, XCircle,
} from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import { cls } from "../components/ui";

/** Video Loop: every shot goes build -> fresh critics -> fix -> critics again until it passes.
 *  Nothing reaches the director before that, and every new version starts from the last one the
 *  director approved. The rules live in backend/asset_studio/video_loop.py and in the guard it
 *  installs into the film folder; this page only shows and drives them. */

const STATUS: Record<string, { label: string; tone: string }> = {
  "waiting": { label: "waiting", tone: "text-muted border-line bg-panel2" },
  "in review": { label: "critics looking", tone: "text-brand border-brand/40 bg-brand/10" },
  "fixing": { label: "fixing", tone: "text-accent border-accent/40 bg-accent/10" },
  "passed": { label: "passed", tone: "text-ok border-ok/40 bg-ok/10" },
  "approved": { label: "approved by you", tone: "text-ok border-ok/60 bg-ok/20" },
  "needs you": { label: "needs you", tone: "text-warn border-warn/50 bg-warn/10" },
  "stopped": { label: "safety limit reached", tone: "text-warn border-warn/50 bg-warn/10" },
  "no builder": { label: "no builder set", tone: "text-warn border-warn/50 bg-warn/10" },
  "builder error": { label: "builder error", tone: "text-danger border-danger/50 bg-danger/10" },
  "refused": { label: "refused: old version", tone: "text-danger border-danger/50 bg-danger/10" },
  "no version": { label: "no file yet", tone: "text-muted border-line bg-panel2" },
};

const LS = "videoloop-root";

export default function VideoLoop() {
  const toast = useStore((s) => s.toast);
  // ?root=<folder> opens a film directly (a link from a chat or a note); else the last one opened.
  const [root, setRoot] = useState(() => new URLSearchParams(location.search).get("root") || localStorage.getItem(LS) || "");
  const [input, setInput] = useState(root);
  const [st, setSt] = useState<any>(null);
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [backFor, setBackFor] = useState<string | null>(null);
  const [backNote, setBackNote] = useState("");
  const wasRunning = useRef(false);
  const [films, setFilms] = useState<{ root: string; name: string; shots: number; passed: number }[]>([]);
  // The films this Studio knows. With none opened in this window yet, the newest one opens itself:
  // an empty tab said nothing about the films that were already there (2026-11-23).
  useEffect(() => {
    api.vlFilms().then((r) => {
      setFilms(r.films || []);
      if (!root && r.films?.length) { setRoot(r.films[0].root); setInput(r.films[0].root); }
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  const load = () => {
    if (!root) return;
    api.vlStatus(root).then((s) => {
      setSt(s);
      // The ONE message: when a job ends, and never before.
      if (wasRunning.current && !s.running) {
        const n = s.job?.passed ?? 0, total = (s.job?.shots || []).length;
        toast(n === total ? `${s.name}: all ${total} shots passed the critics` : `${s.name}: ${n} of ${total} shots passed; the rest need you`,
          n === total ? "ok" : "warn");
      }
      wasRunning.current = !!s.running;
    }).catch((e) => setSt({ ok: false, error: String(e?.message || e) }));
  };
  useEffect(() => {
    load();
    const iv = window.setInterval(() => { if (!document.hidden) load(); }, st?.running ? 2000 : 8000);
    return () => window.clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, st?.running]);

  const openFilm = (p: string) => { const v = p.trim(); setRoot(v); localStorage.setItem(LS, v); setSt(null); };
  async function act(kind: string, fn: () => Promise<any>, ok?: string) {
    setBusy(kind);
    try {
      const r = await fn();
      if (r && r.ok === false) toast(r.error || `${kind} failed`, "danger");
      else if (ok) toast(ok, "ok");
    } catch (e: any) { toast(e.message, "danger"); }
    setBusy("");
    load();
  }

  const shots: any[] = st?.shots || [];
  const passed = shots.filter((s) => s.status === "passed" || s.status === "approved").length;

  return (
    <div className="space-y-4 max-w-[1500px] mx-auto">
      {/* Header */}
      <div className="card relative overflow-hidden p-5">
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-accent/15 via-brand/5 to-transparent" />
        <div className="relative flex flex-wrap items-center gap-4">
          <span className="rounded-2xl bg-gradient-to-br from-accent to-brand p-3 text-white"><Clapperboard size={22} /></span>
          <div className="min-w-0">
            <h1 className="text-xl font-semibold">Video Loop</h1>
            <p className="text-sm text-muted">Build → fresh critics → fix → critics again. Nothing reaches you before every shot passes.</p>
          </div>
          <div className="ml-auto flex flex-1 min-w-[320px] max-w-[640px] items-center gap-2">
            <input className="input text-xs font-mono flex-1" placeholder="Film folder, e.g. C:\Films\LEGO" value={input}
              onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && openFilm(input)} />
            <button className="btn text-xs" onClick={() => openFilm(input)}><FolderOpen size={13} /> Open</button>
            <button className="btn text-xs" disabled={!input.trim() || !!busy}
              title="Make a small test film in this folder: 4 shots, two with defects, a trap frame and a builder that fixes what the critics name"
              onClick={() => act("demo", async () => { const r = await api.vlDemo(input.trim()); openFilm(input); return r; }, "Demo film made")}>
              {busy === "demo" ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />} Demo film
            </button>
          </div>
        </div>
      </div>

      {films.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted">Films:</span>
          {films.map((f) => (
            <button key={f.root} onClick={() => { openFilm(f.root); setInput(f.root); }}
              className={cls("chip cursor-pointer hover:border-brand/60", f.root.toLowerCase() === root.toLowerCase() && "!text-brand !border-brand/60 bg-brand/10")}
              title={f.root}>
              <Clapperboard size={11} /> {f.name} <span className="text-muted/70">{f.passed}/{f.shots}</span>
            </button>
          ))}
        </div>
      )}

      {!root ? (
        <div className="card p-8 text-center text-sm text-muted">Open a film folder, or make the demo film to see the loop work.</div>
      ) : !st ? (
        <div className="card p-8 text-center text-sm text-muted"><Loader2 size={16} className="inline animate-spin" /> reading the film…</div>
      ) : st.ok === false ? (
        <div className="card p-6 text-sm text-danger">{st.error}</div>
      ) : (
        <>
          {/* Locks and the run bar */}
          <div className="card p-4 flex flex-wrap items-center gap-3">
            <div className="min-w-0">
              <div className="font-semibold">{st.name}</div>
              <div className="text-[11px] text-muted font-mono truncate">{st.root}</div>
            </div>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <span className={cls("chip", st.guard ? "text-ok border-ok/40" : "text-warn border-warn/50")}
                title="Stop hook: the agent cannot end its turn while a shot has no pass. PreToolUse hook: nothing but the loop writes approved/ or deliver/.">
                {st.guard ? <ShieldCheck size={11} /> : <CircleAlert size={11} />} {st.guard ? "guard on" : "guard missing"}
              </span>
              <span className="chip" title="Fresh critic agents, each must report on every frame"><Lock size={11} /> critics: {st.critics.join(", ")}</span>
              <span className={cls("chip", st.traps ? "text-ok border-ok/40" : "text-warn border-warn/50")}
                title="Hidden trap frames with a known defect. A critic that passes one is thrown away and replaced.">
                trap frames: {st.traps}
              </span>
              <span className="chip font-mono">{st.model}</span>
              <span className={cls("chip", st.builder ? "" : "text-warn border-warn/50")}>{st.builder ? "auto-fix on" : "no builder: fails wait for you"}</span>
            </div>
            <div className="ml-auto flex items-center gap-2">
              {!st.guard && (
                <button className="btn text-xs" disabled={!!busy} onClick={() => act("install", () => api.vlInstall(root), "Guard installed in the film folder")}>
                  <ShieldCheck size={13} /> Install guard
                </button>
              )}
              <span className="text-sm tabular-nums">
                <span className="text-ok font-semibold">{passed}</span><span className="text-muted">/{shots.length} passed</span>
              </span>
              {st.running ? (
                <button className="btn text-xs !bg-danger !border-danger text-white" onClick={() => act("stop", () => api.vlStop(root))}>
                  <Square size={12} className="fill-current" /> Stop
                </button>
              ) : (
                <button className="btn-primary text-xs" disabled={!!busy || !shots.length} onClick={() => act("run", () => api.vlRun(root))}>
                  <Play size={13} /> Run the loop
                </button>
              )}
            </div>
          </div>

          {/* DIRECTOR VIEW: what the person who ordered the film sees. Nothing while the loop works;
              the film only when every shot passed with every critic agreeing. */}
          <div className={cls("card overflow-hidden border-2",
            st.running ? "border-brand/40" : st.result ? "border-ok/60" : st.job?.finished ? "border-warn/50" : "border-line")}>
            <div className="px-4 py-2 text-[10px] uppercase tracking-wider text-muted border-b border-line bg-panel2/40">
              Director view: what the client sees
            </div>
            {st.running ? (
              <div className="p-5 flex items-center gap-4">
                <Lock size={28} className="text-brand shrink-0" />
                <div>
                  <div className="text-base font-semibold">Nothing to see yet</div>
                  <div className="text-sm text-muted">The loop is working on the film. No shot is shown and no message is sent until
                    every shot has passed and all critics agree.</div>
                </div>
                <Loader2 size={20} className="ml-auto animate-spin text-brand" />
              </div>
            ) : st.result ? (
              <div className="p-5">
                <div className="flex flex-wrap items-center gap-3">
                  <CheckCircle2 size={30} className="text-ok shrink-0" />
                  <div>
                    <div className="text-lg font-semibold text-ok">Film ready: {st.result.film}</div>
                    <div className="text-sm text-muted">
                      Delivered {String(st.result.delivered).slice(11, 16)} on {String(st.result.delivered).slice(0, 10)}
                      {st.result.started ? ` · loop started ${String(st.result.started).slice(11, 16)}` : ""}
                      {" "}· {st.result.shots.length} of {st.result.shots.length} shots passed, every critic agreeing
                    </div>
                  </div>
                  <button className="btn text-xs ml-auto" onClick={() => api.wsOpen(st.root + "\deliver").catch(() => {})}>
                    <FolderOpen size={13} /> Open the delivered film
                  </button>
                </div>
                {!!st.deliver_files?.length && (
                  <div className="mt-3 rounded-lg border border-line bg-bg/60 p-2">
                    <div className="text-[10px] uppercase tracking-wider text-muted mb-1">Delivered files · {st.root}\deliver</div>
                    <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-2 text-[11px] font-mono">
                      {st.deliver_files.map((f: any) => (
                        <div key={f.path} className="flex items-center gap-1.5 min-w-0">
                          <FileVideo size={11} className={cls("shrink-0", /\.(mp4|mov|webm|png|jpg)$/i.test(f.path) ? "text-accent" : "text-muted")} />
                          <span className="truncate">{f.path}</span><span className="text-muted/60 shrink-0">{f.kb} KB</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="mt-3 grid gap-1.5 sm:grid-cols-2 xl:grid-cols-4">
                  {st.result.shots.map((x: any) => (
                    <div key={x.shot} className="rounded-lg border border-ok/30 bg-ok/5 px-3 py-2 text-xs">
                      <div className="flex items-center gap-1.5 font-medium"><ShieldCheck size={12} className="text-ok" /> {x.shot}
                        <span className="font-mono text-muted">{x.version}</span></div>
                      <div className="text-[11px] text-muted mt-0.5">
                        {Object.entries((x.critics as string[]).reduce((m: any, c) => ({ ...m, [c]: (m[c] || 0) + 1 }), {}))
                          .map(([c, n]) => `${c}${(n as number) > 1 ? ` ×${n}` : ""}`).join(" + ")} agreed
                        {x.rounds > 1 ? ` · fixed in ${x.rounds - 1} round${x.rounds > 2 ? "s" : ""}` : " · first try"}
                      </div>
                      <div className="text-[10px] font-mono text-muted/60 truncate" title={x.hash}>sha256 {x.hash.slice(0, 16)}…</div>
                    </div>
                  ))}
                </div>
              </div>
            ) : st.job?.finished ? (
              <div className="p-5 flex items-center gap-4">
                <CircleAlert size={28} className="text-warn shrink-0" />
                <div>
                  <div className="text-base font-semibold text-warn">Not delivered</div>
                  <div className="text-sm text-muted">{st.job.passed} of {(st.job.shots || []).length} shots passed. The others could not pass, so
                    nothing was shown to the client. They wait for a person.</div>
                </div>
              </div>
            ) : (
              <div className="p-5 text-sm text-muted">No job has run yet. Press <b>Run the loop</b>.</div>
            )}
          </div>

          <AgentsPanel live={st.live} running={st.running} total={shots.length} />

          <div className="grid gap-4 xl:grid-cols-3">
            {/* Shots */}
            <div className="xl:col-span-2 grid gap-3 sm:grid-cols-2">
              {shots.map((s) => {
                const t = STATUS[s.status] || STATUS.waiting;
                return (
                  <div key={s.id} className="card overflow-hidden">
                    <div className="relative aspect-video bg-bg border-b border-line">
                      {s.sheet ? (
                        <img src={api.vlSheetUrl(s.sheet) + `&t=${s.round}-${s.current}`} className="absolute inset-0 h-full w-full object-contain" />
                      ) : (
                        <div className="absolute inset-0 flex items-center justify-center text-xs text-muted">no frames checked yet</div>
                      )}
                      <span className={cls("absolute left-2 top-2 rounded-md border px-2 py-0.5 text-[11px] font-medium", t.tone)}>
                        {(s.status === "in review" || s.status === "fixing") && <Loader2 size={10} className="inline animate-spin mr-1" />}
                        {t.label}{s.round && s.status !== "passed" && s.status !== "approved" ? ` · round ${s.round}` : ""}
                      </span>
                    </div>
                    <div className="p-3 space-y-2">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">{s.id}</span>
                        <span className="font-mono text-[11px] text-muted">{s.current || "—"}</span>
                        {s.approved && <span className="text-[10px] text-ok">approved: {s.approved.version}</span>}
                        <span className="ml-auto flex gap-1">
                          {s.status === "passed" && (
                            <button className="btn text-[11px] px-2 py-1" disabled={!!busy}
                              title="Approve the version the critics passed. Every later version must start from it."
                              onClick={() => act("approve", () => api.vlApprove(root, s.id), `${s.id} approved`)}>
                              <Stamp size={12} /> Approve
                            </button>
                          )}
                          {(s.status === "passed" || s.status === "approved") && !st.running && (
                            <button className="btn text-[11px] px-2 py-1" disabled={!!busy}
                              title="Not right for the client? Write what should change: the loop makes a new version and runs until every critic passes again"
                              onClick={() => { setBackFor(backFor === s.id ? null : s.id); setBackNote(""); }}>
                              <RotateCcw size={12} /> Send back
                            </button>
                          )}
                          {s.approved && (
                            <button className="btn text-[11px] px-2 py-1" disabled={!!busy}
                              title="Start the next change from your last approved version, never from older work"
                              onClick={() => act("next", () => api.vlNext(root, s.id), `${s.id}: new version from the approved one`)}>
                              <RotateCcw size={12} /> New version
                            </button>
                          )}
                        </span>
                      </div>
                      {backFor === s.id && (
                        <div className="flex items-center gap-1.5">
                          <input className="input text-xs flex-1" autoFocus placeholder="What should change? e.g. make the shirt green"
                            value={backNote} onChange={(e) => setBackNote(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && backNote.trim())
                                act("send", () => api.vlSendBack(root, s.id, backNote.trim()), `${s.id} sent back: the loop runs until every critic passes`).then(() => setBackFor(null));
                            }} />
                          <button className="btn-primary text-xs" disabled={!backNote.trim() || !!busy}
                            onClick={() => act("send", () => api.vlSendBack(root, s.id, backNote.trim()), `${s.id} sent back: the loop runs until every critic passes`).then(() => setBackFor(null))}>
                            Send
                          </button>
                        </div>
                      )}
                      {s.brief && <div className="text-[11px] text-muted leading-snug">{s.brief}</div>}
                      {s.why && <div className="text-[11px] text-warn leading-snug">{s.why}</div>}
                      {!!s.verdicts?.length && (
                        <div className="space-y-1">
                          {s.verdicts.map((v: any, i: number) => (
                            <div key={i} className="text-[11px]">
                              <button className="flex items-center gap-1.5 w-full text-left" onClick={() => setOpen(open === s.id + i ? null : s.id + i)}>
                                {!v.valid ? <CircleAlert size={12} className="text-warn" /> : v.pass ? <CheckCircle2 size={12} className="text-ok" /> : <XCircle size={12} className="text-danger" />}
                                <span className="font-medium">{v.critic}</span>
                                <span className="text-muted">{!v.valid ? v.why : v.pass ? `passed · ${v.frames} frames${v.trap ? " + trap caught" : ""}` : `${v.issues?.length || 0} problem(s)`}</span>
                              </button>
                              {open === s.id + i && !!v.issues?.length && (
                                <ul className="mt-1 ml-5 list-disc text-muted space-y-0.5">
                                  {v.issues.map((x: any, k: number) => <li key={k}><span className="font-mono">{x.frame}</span> {x.note}</li>)}
                                </ul>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Event log */}
            <div className="card p-4">
              <div className="font-semibold mb-2">What the loop did</div>
              <div className="space-y-1 max-h-[640px] overflow-y-auto text-[11px]">
                {[...(st.events || [])].reverse().map((e: any, i: number) => (
                  <div key={i} className="flex gap-2">
                    <span className="font-mono text-muted/60 shrink-0">{String(e.at).slice(11)}</span>
                    <span className={cls("shrink-0 font-medium",
                      e.kind === "passed" || e.kind === "approved" ? "text-ok"
                        : e.kind === "refused" || e.kind === "needs_you" || e.kind === "build_failed" ? "text-warn"
                        : e.kind === "critic" && !e.valid ? "text-warn" : e.kind === "critic" && !e.passed ? "text-danger" : "text-text/80")}>
                      {e.kind.replace("_", " ")}
                    </span>
                    <span className="text-muted min-w-0">
                      {e.shot ? `${e.shot} ` : ""}{e.version || e.dst || ""}{e.round ? ` · round ${e.round}` : ""}
                      {e.critic ? ` · ${e.critic}${e.attempt > 1 ? ` (fresh critic #${e.attempt})` : ""}` : ""}
                      {e.kind === "critic" && !e.valid ? ` · ${e.why}` : e.kind === "critic" && !e.passed && e.issues?.length ? ` · ${e.issues[0].note}` : ""}
                      {e.kind === "job_done" ? ` · ${e.passed}/${e.total} passed` : ""}
                      {e.why && e.kind !== "critic" ? ` · ${e.why}` : ""}
                    </span>
                  </div>
                ))}
                {!st.events?.length && <div className="text-muted">Nothing yet.</div>}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}


/** Who is working right now: the loop, each critic of the current round, the builder, the gate.
 *  Read from .loop/live.json, which the loop rewrites as it moves. */
const AGENT_STATE: Record<string, { label: string; ring: string; text: string }> = {
  waiting: { label: "waiting", ring: "border-line", text: "text-muted" },
  looking: { label: "looking", ring: "border-brand", text: "text-brand" },
  passed: { label: "passed", ring: "border-ok", text: "text-ok" },
  failed: { label: "failed", ring: "border-danger", text: "text-danger" },
  replaced: { label: "missed a trap → replaced", ring: "border-warn", text: "text-warn" },
  skipped: { label: "not needed", ring: "border-line", text: "text-muted/50" },
};

function AgentCard({ icon: Icon, title, sub, state, note, active }: {
  icon: typeof Bot; title: string; sub?: string; state: string; note?: string; active?: boolean;
}) {
  const t = AGENT_STATE[state] || AGENT_STATE.waiting;
  return (
    <div className={cls("relative w-[180px] shrink-0 rounded-xl border bg-panel2/40 p-3 transition-all",
      active ? "border-brand/60 shadow-[0_0_0_3px_rgba(110,168,254,0.12)]" : "border-line")}>
      <div className="flex items-center gap-2">
        <span className={cls("relative flex h-9 w-9 items-center justify-center rounded-full border-2", t.ring)}>
          {active && <span className="absolute inset-[-4px] rounded-full border-2 border-transparent border-t-brand animate-spin" />}
          <Icon size={16} className={t.text} />
        </span>
        <div className="min-w-0">
          <div className="text-xs font-semibold truncate">{title}</div>
          <div className={cls("text-[10px] font-medium", t.text)}>{t.label}</div>
        </div>
      </div>
      {sub && <div className="mt-1.5 text-[10px] text-muted">{sub}</div>}
      {note && <div className="mt-1 text-[10px] text-muted leading-snug line-clamp-3" title={note}>{note}</div>}
    </div>
  );
}

function AgentsPanel({ live, running, total }: { live: any; running: boolean; total: number }) {
  if (!live || !live.phase) return null;
  const critics: any[] = live.critics || [];
  const phase = String(live.phase);
  const looking = critics.filter((c) => c.state === "looking").length;
  const mainNote = !running ? (phase === "delivered" ? "every shot passed: result posted" : "stopped")
    : phase === "review" ? `reviewing ${live.shot} ${live.version} · round ${live.round}`
    : phase === "fixing" ? `${live.shot}: critics failed it, builder at work`
    : phase === "passed" ? `${live.shot} passed, moving on` : "starting";
  return (
    <div className="card p-4">
      <div className="flex items-center gap-2 mb-3">
        <span className="font-semibold">Agents at work</span>
        {running ? (
          <span className="chip text-brand border-brand/40"><Loader2 size={11} className="animate-spin" />
            {1 + looking + (live.builder === "working" ? 1 : 0)} active · shot {live.index || "?"} of {total}</span>
        ) : <span className="chip">idle</span>}
        <span className="ml-auto text-[10px] text-muted">updated {String(live.at || "").slice(11)}</span>
      </div>
      <div className="flex items-stretch gap-2 overflow-x-auto pb-1">
        <AgentCard icon={Bot} title="Loop director" sub="decides the order; the model cannot skip a step"
          state={running ? "looking" : phase === "delivered" ? "passed" : "waiting"} note={mainNote} active={running} />
        <ArrowRight size={16} className="self-center shrink-0 text-muted/50" />
        {critics.length ? critics.map((c) => (
          <AgentCard key={c.key} icon={c.state === "replaced" ? UserX : Eye} title={c.title}
            sub={c.state === "looking" ? `fresh agent #${c.attempt} · ${c.frames || "?"} frames + ${c.traps || 0} traps` :
                 c.seconds ? `${c.seconds}s · agent #${c.attempt}` : undefined}
            state={c.state} note={c.note} active={c.state === "looking"} />
        )) : (
          <div className="self-center text-[11px] text-muted px-2">critics spawn for each shot</div>
        )}
        <ArrowRight size={16} className="self-center shrink-0 text-muted/50" />
        <AgentCard icon={Hammer} title="Builder" sub={live.builder_made ? `made ${live.builder_made}` : "fixes what critics name"}
          state={live.builder === "working" ? "looking" : live.builder === "failed" ? "failed" : live.builder === "done" ? "passed" : "waiting"}
          note={live.builder === "working" ? live.builder_note : undefined} active={live.builder === "working"} />
        <ArrowRight size={16} className="self-center shrink-0 text-muted/50" />
        <AgentCard icon={ShieldCheck} title="Gate → deliver/" sub="only a hash every critic passed"
          state={phase === "passed" || phase === "delivered" ? "passed" : "waiting"}
          note={phase === "delivered" ? "result posted to the director" : undefined} />
      </div>
    </div>
  );
}
