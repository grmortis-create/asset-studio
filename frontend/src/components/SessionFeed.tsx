import { createContext, memo, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot, Brain, Copy, CornerDownRight, FileText, FolderOpen, Globe, HelpCircle, Image as ImageIcon, ListChecks, Loader2, Pencil, Play, RotateCcw, Search, Terminal, Wrench, X } from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import type { FeedDiffLine, FeedEvent, FeedTodo } from "../types";
import { ccClaudePref, cls } from "./ui";
import { WorkingPulse } from "./WorkingPulse";

const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

// stable empty ref — a fresh [] from a zustand selector loops useSyncExternalStore
const EMPTY_INFLIGHT: { full: string; images: string[] }[] = [];
// keep byte-identical with STEER_PREFIX in cc_session.py — a message sent mid-turn is
// tagged so Claude treats it as steering; we strip the tag from the visible bubble.
const STEER_PREFIX = "↪ Steering update (sent while you were working)";
const BTW_PREFIX = "↪ Side-note (by the way — sent while you work)";   // keep byte-identical with cc_session.py
const isSteer = (t: string) => t.startsWith(STEER_PREFIX) || t.startsWith(BTW_PREFIX);
function stripSteer(t: string): string {
  if (isSteer(t)) { const nl = t.indexOf("\n\n"); t = nl >= 0 ? t.slice(nl + 2) : t; }
  return t.replace(/^\/btw\b[ \t]*/i, "");   // also hide a bare "/btw " the user typed (idle send)
}
const firstLine = (s: string) => (s.split("\n").find((l) => l.trim()) || "").trim().slice(0, 120);

// Has the just-streamed live answer now LANDED as a persisted transcript message? If so we swap
// from the live overlay to the real message in ONE frame — no blink, no content shrink (the shrink
// is what made the answer flash out for ~2s AND jerked the pinned view upward at the end of a turn).
function _answerLanded(eventText: string, live: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const e = norm(eventText), l = norm(live);
  if (!l) return true;
  if (!e) return false;                       // nothing persisted yet → keep showing the live answer
  if (e === l) return true;
  // the persisted message is the COMPLETED answer; the streamed text is a growing prefix of it,
  // so it has "landed" once the persisted answer starts with (or contains) the streamed text.
  const key = l.length > 60 ? l.slice(0, 60) : l;
  return e.startsWith(key) || e.includes(key);
}

// Live Claude Code conversation timeline (thinking, messages, edits w/ diffs,
// commands, todos, results, questions). Shared by Mission Control + Workspace.
export function SessionFeed({ id, active, fast, onAnswer, className, session = "", fresh = false, font: fontProp }: {
  id: string; active?: boolean; fast?: boolean; onAnswer?: (t: string) => void; className?: string;
  session?: string; fresh?: boolean; font?: number;
}) {
  const [events, setEvents] = useState<FeedEvent[]>([]);
  const [working, setWorking] = useState(false);
  const [agents, setAgents] = useState(0);
  // the answer Claude is typing RIGHT NOW, streamed live from the session (not the transcript,
  // which only lands when a message COMPLETES) — so you watch it being written, token by token.
  const [liveText, setLiveText] = useState("");
  const [liveWorking, setLiveWorking] = useState(false);
  const [agent, setAgent] = useState("");
  const [agentOut, setAgentOut] = useState("");
  const [companions, setCompanions] = useState<Record<string, { text: string; ts: number; running: boolean }>>({});
  const [limit, setLimit] = useState(150);
  const missionFont = useStore((s) => s.missionFont);
  const font = fontProp ?? missionFont;
  const feedJump = useStore((s) => s.feedJump);
  // messages already fired into the live session but not yet echoed back by the
  // transcript — render them as optimistic "sent/queued" bubbles so you can SEE a
  // 2nd message landed. Dedupe against real user events so they don't double up.
  const inflight = useStore((s) => s.inflight[id] || EMPTY_INFLIGHT);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const programmatic = useRef(false);   // true while WE auto-scroll, so onScroll doesn't mistake it for the user
  const lastUp = useRef(0);             // last time the user wheeled UP — blocks snap-back re-engagement
  const restore = useRef<number | null>(null);
  const rowEls = useRef<Record<string, HTMLDivElement | null>>({});
  const [hlKey, setHlKey] = useState<string | null>(null);
  const handledJump = useRef<number>(-1);
  const rewinding = useRef(false);   // suppress feed reloads while a rewind truncates + restarts
  const loadRef = useRef<() => void>(() => {});   // lets the live-stream poll pull the transcript NOW
  const prevLiveWorking = useRef(false);          // detect the working→done edge of a turn
  const handoffTimer = useRef<number | null>(null);
  const burstUntil = useRef(0);                   // send-burst window: poll the live state HOT until this ts
  const pokeLive = useRef<() => void>(() => {});  // forces the live loop to run an iteration right now
  const toast = useStore((s) => s.toast);
  // live state PUSHED over WS as Claude streams — zero polling latency. While pushes are
  // fresh the HTTP live poll below stands down entirely (it stays as the fallback).
  const ccPush = useStore((s) => s.ccLive[id]);
  const wsAt = useRef(0);                         // when the last WS push for this project landed
  const prevHadText = useRef(false);              // detect a mid-turn message completing (text resets)

  // Apply a live-state snapshot (same shape from WS push or HTTP poll) to the overlay.
  // GOLDEN RULE: never blank the streamed answer to "" while a turn is live. The overlay stays
  // visible (sticky) until its persisted twin renders and _answerLanded() hides it in the SAME
  // frame — otherwise the answer vanishes for a beat and then pops back in whole (the "lag").
  function applyLive(s: any) {
    if (s.working) {
      if (handoffTimer.current) { window.clearTimeout(handoffTimer.current); handoffTimer.current = null; }
      if (s.text) {
        setLiveText(s.text);                 // only ever SET a non-empty value while streaming
      } else if (prevHadText.current) {
        // a message just completed mid-turn (backend cleared its live text): keep the streamed
        // text on screen and pull the transcript so the saved copy lands and the overlay swaps
        // to it seamlessly — do NOT blank here (that was the disappear/reappear flicker)
        loadRef.current();
      }
      setLiveWorking(true);
    } else {
      // Turn ended: KEEP the streamed answer visible and pull the transcript NOW so the persisted
      // message replaces it in one frame — no blink, no upward scroll jump. The render hides the
      // overlay the instant the message lands; this timer is only a safety net.
      if (prevLiveWorking.current) {
        loadRef.current();
        if (handoffTimer.current) window.clearTimeout(handoffTimer.current);
        handoffTimer.current = window.setTimeout(() => setLiveText(""), 5000);
      }
      setLiveWorking(false);
    }
    prevLiveWorking.current = !!s.working;
    prevHadText.current = !!s.text;
  }
  const applyLiveRef = useRef(applyLive);
  applyLiveRef.current = applyLive;

  // WS push → apply instantly (the moment Claude types, not a poll-interval later)
  useEffect(() => {
    if (!id || fresh || !ccPush) return;
    wsAt.current = ccPush.at;
    applyLiveRef.current(ccPush.state);
  }, [ccPush, id, fresh]);

  // edit a past prompt & restart from there (like editing a message on the web): truncate
  // the conversation at that message and resume from the edited text. Optionally roll files back.
  async function rewindFrom(uuid: string, text: string, restoreFiles: boolean) {
    if (!uuid) { toast("This message can't be rewound (no id yet — try again in a moment)", "danger"); return; }
    const model = ccClaudePref("model", "default");
    const effort = ccClaudePref("effort", "default");
    const mode = ccClaudePref("mode", "acceptEdits");
    const fork = localStorage.getItem("cc-fork") === "1";
    const thinking = localStorage.getItem("cc-thinking") === "1";
    stick.current = true;
    rewinding.current = true;   // hold reloads so the poll can't flash the old (full) transcript
    setEvents((evs) => { const i = evs.findIndex((x) => x.kind === "user" && x.id === uuid); return i >= 0 ? evs.slice(0, i) : evs; });
    setWorking(true);
    try {
      const r = await api.sessionRewind(id, { uuid, message: text, model, permission_mode: mode, fork, effort, thinking, session, restore_files: restoreFiles });
      if (!r.ok) { toast(r.error || "rewind failed", "danger"); setWorking(false); rewinding.current = false; return; }
      const rev = r.reverted_files;
      toast(rev && rev.restored != null ? `Rewound · reverted ${rev.restored} file(s)` : "Rewound — restarting from your edit", "ok");
    } catch (e: any) { toast(e.message || "rewind failed", "danger"); setWorking(false); rewinding.current = false; return; }
    rewinding.current = false;   // success → resume polling, which now loads the truncated convo + new turn
  }

  // jump to a prompt picked in the Prompt History panel. ONE-SHOT per click: once we
  // land on the target we record the nonce and stop, so later feed polls don't keep
  // yanking the view back (which would fight the user scrolling away). If the prompt
  // isn't loaded yet we pull more history and retry on the next events update.
  useEffect(() => {
    if (!feedJump || feedJump.id !== id) return;
    if (handledJump.current === feedJump.nonce) return; // already landed — leave scroll alone
    stick.current = false;                              // don't auto-stick to bottom while seeking
    const k = feedJump.key;                             // already prefixed (u:prompt / a:answer)
    const el = rowEls.current[k];
    if (el) {
      handledJump.current = feedJump.nonce;
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      setHlKey(k);
      const t = window.setTimeout(() => setHlKey(null), 2200);
      return () => window.clearTimeout(t);
    }
    if (limit < 2000) setLimit(2000);  // older prompt not loaded — fetch more, retry on update
  }, [feedJump, events, id, limit]);

  useEffect(() => {
    if (!id || fresh) { setEvents([]); setWorking(false); setAgents(0); setAgentOut(""); setCompanions({}); return; }
    let alive = true;
    const load = () => api.missionFeed(id, limit, session).then((r) => {
      if (!alive || rewinding.current) return;   // don't overwrite the optimistic rewind state
      setEvents(r.lines || []);
      setWorking(!!r.working);
      setAgents(r.agents_active || 0);
      setAgent(r.agent || "");
      // non-claude agents (Codex/Gemini/…) stream raw stdout — show it inline,
      // correctly attributed to whichever agent actually last ran in this project.
      setAgentOut((r.agent_log || "").trim());
      setCompanions(r.companions || {});
    }).catch(() => {});
    loadRef.current = load;
    load();
    // as close to instant as polling allows while generating; back off when idle/deep history
    // liveWorking counts too: the in-memory stream flags a turn ~seconds before the transcript's
    // own `working` flips, so without it the first tool events of a fresh turn poll at idle cadence.
    // With WS push live (message completions force an instant transcript pull via applyLive) the
    // hot cadence can relax 300→900ms — fewer transcript re-parses, and nothing feels slower.
    const hotMs = useStore.getState().wsConnected ? 900 : 300;
    const delay = limit > 800 ? 8000 : (working || liveWorking) ? hotMs : fast ? 900 : active ? 2500 : 12000;
    // skip ticks while the window is hidden (minimized/tray); catch up the instant it's visible
    const iv = window.setInterval(() => { if (!document.hidden) load(); }, delay);
    const onVis = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { alive = false; window.clearInterval(iv); document.removeEventListener("visibilitychange", onVis); };
  }, [id, active, fast, limit, working, liveWorking, session, fresh]);

  // Live stream poll: the visible answer being written THIS instant + whether a turn is live.
  // Reads the in-memory session (not the transcript) so the text appears as Claude types it,
  // and keeps polling while idle so a new turn's first words show up the moment they start.
  useEffect(() => {
    if (!id || fresh) { setLiveText(""); setLiveWorking(false); prevLiveWorking.current = false; return; }
    let alive = true;
    let timer = 0;
    let gen = 0;   // a poke() supersedes any in-flight iteration so two chains never run at once
    const loop = async () => {
      const g = ++gen;
      // hidden window → no HTTP at all; WS pushes still land via the store when they matter
      if (document.hidden) { timer = window.setTimeout(loop, 1500); return; }
      // WS is streaming this session right now → stand down (the push effect renders it with
      // zero latency); this loop silently takes over again the moment pushes stop coming.
      if (Date.now() - wsAt.current < 2500) { timer = window.setTimeout(loop, 1200); return; }
      const s = await api.liveState(id).catch(() => null);
      if (!alive || g !== gen) return;
      if (s) applyLiveRef.current(s);
      // cadence: writing → 5 fps; just sent (burst window) → hot, so the first words of the answer
      // appear the instant they exist; idle → snappy enough that a turn started elsewhere shows fast
      // (relaxed when WS is connected, since a new turn announces itself with a pushed event).
      const hot = Date.now() < burstUntil.current;
      timer = window.setTimeout(loop, s && s.working ? 200 : hot ? 150 : useStore.getState().wsConnected ? 2000 : 700);
    };
    pokeLive.current = () => { window.clearTimeout(timer); loop(); };
    loop();
    return () => { alive = false; gen++; window.clearTimeout(timer); if (handoffTimer.current) window.clearTimeout(handoffTimer.current); };
  }, [id, fresh]);

  // The instant a message is fired from the composer, go HOT: pull the transcript now (your bubble
  // lands immediately) and burst-poll the live stream so Claude's first tokens show with no lag.
  useEffect(() => {
    if (!inflight.length || fresh) return;
    burstUntil.current = Date.now() + 4000;
    loadRef.current();
    pokeLive.current();
  }, [inflight.length, fresh]);

  // a freshly-opened conversation (switched workspace/session) starts pinned to the bottom
  useEffect(() => { stick.current = true; }, [id, session, fresh]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (restore.current != null) {
      el.scrollTop = el.scrollHeight - restore.current;
      restore.current = null;
    } else if (stick.current) {
      programmatic.current = true;
      const pin = () => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; };
      pin();
      requestAnimationFrame(pin);                                  // after layout
      window.setTimeout(() => { pin(); programmatic.current = false; }, 120);   // after late content/images
    }
  }, [events, agentOut, working, inflight, liveText]);

  function loadEarlier() {
    const el = ref.current;
    restore.current = el ? el.scrollHeight - el.scrollTop : 0;
    setLimit((l) => Math.min(l + 500, 8000));
  }
  function loadAll() {
    const el = ref.current;
    restore.current = el ? el.scrollHeight - el.scrollTop : 0;
    setLimit(8000); // the studio keeps the whole transcript — pull the full conversation
  }
  const mightHaveMore = events.length >= limit && limit < 8000;

  // optimistic bubbles: inflight messages whose text hasn't shown up in the
  // transcript yet (compare on first line, with any steering tag stripped).
  const landed = new Set(events.filter((e) => e.kind === "user").map((e) => firstLine(stripSteer(e.text || ""))));
  const pending = inflight.filter((q) => !landed.has(firstLine(stripSteer(q.full))));
  const nothing = events.length === 0 && pending.length === 0 && !agentOut && !working;

  // Keep the streamed answer visible until its persisted transcript message replaces it (same
  // frame), so the answer never blinks out and the pinned view never jumps up at turn-end.
  let lastAnswer = "";
  for (let i = events.length - 1; i >= 0; i--) { const e = events[i]; if (e.kind === "text" && e.text) { lastAnswer = e.text; break; } }
  // Show the streamed overlay whenever we have live text that hasn't landed in the transcript yet.
  // (Dropping the old `liveWorking ||` is what lets a completed mid-turn message hand off to its
  // persisted copy WITHOUT a blank gap, while a still-streaming next message shows normally since
  // it isn't a prefix of the last saved answer.)
  const showLive = !!liveText && !_answerLanded(lastAnswer, liveText);

  if (!id)
    return <div className="flex-1 flex items-center justify-center text-muted/60 text-sm">No Claude Code session for this folder yet.</div>;

  return (
    <FeedProject.Provider value={id}>
    <div
      ref={ref}
      // Wheel fires ONLY for real user input (never our auto-scroll), so an upward wheel
      // reliably means "I'm reading back — stop following" even mid-stream when the scroll
      // event would be swallowed by our own auto-pin. This is what keeps the view where you
      // left it while a new answer is still growing below.
      onWheel={(e) => { if (e.deltaY < 0) { stick.current = false; lastUp.current = Date.now(); } }}
      onScroll={(e) => {
        if (programmatic.current) return;   // ignore our own auto-scroll; only the user unsticks the view
        const el = e.currentTarget;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        if (!atBottom) { stick.current = false; return; }
        // re-engage auto-follow only once you've settled at the bottom (not mid up-scroll),
        // so a small wheel-up near the bottom doesn't immediately snap you back down
        if (Date.now() - lastUp.current > 500) stick.current = true;
      }}
      // translateZ(0) keeps the scroller on one stable GPU layer so text AA doesn't
      // flip subpixel↔grayscale mid-scroll (the "letters get darker" flicker on a
      // monitor with a custom DPI scale); backfaceVisibility hardens it further.
      data-feed-scroll
      style={{ fontSize: font, lineHeight: 1.5, transform: "translateZ(0)", backfaceVisibility: "hidden" }}
      className={cls("flex-1 min-h-0 overflow-y-auto bg-bg p-2", className)}
    >
      {mightHaveMore && (
        // break out of the container's p-2 so the strip sits flush under the header bar,
        // full-width, with the two controls merged into one seamless bar (no gaps)
        <div className="sticky -top-2 z-10 -mx-2 -mt-2 mb-2 flex border-b border-line bg-panel">
          <button onClick={loadEarlier}
            className="flex-1 py-1 text-[10px] text-muted hover:text-text hover:bg-panel2/70 transition-colors">↑ load earlier</button>
          <button onClick={loadAll} title="Load the entire conversation (kept on disk — VS Code can't show this)"
            className="px-3 py-1 text-[10px] text-muted hover:text-text hover:bg-panel2/70 border-l border-line transition-colors">full history</button>
        </div>
      )}
      {fresh && pending.length === 0 ? (
        <div className="text-muted/60 flex items-center gap-2 text-sm py-2"><Terminal size={13} /> New conversation — send a message below to start.</div>
      ) : nothing ? (
        <div className="text-muted/50 flex items-center gap-1"><Terminal size={12} /> no recent activity</div>
      ) : (
        <div className="relative">
          <div className="absolute left-[4px] top-1 bottom-1 w-px bg-line/70" />
          {events.map((e, i) => {
            const k = e.kind === "user" ? `u:${(e.text || "").slice(0, 120)}`
              : e.kind === "text" ? `a:${(e.text || "").slice(0, 120)}` : "";
            return (
              <div key={i} ref={k ? (el) => { rowEls.current[k] = el; } : undefined}
                className={cls(k && hlKey === k && "rounded-md ring-2 ring-brand/70 bg-brand/5 transition-all")}>
                <EventRow e={e} onAnswer={onAnswer} onRewind={rewindFrom} />
              </div>
            );
          })}
          {/* your just-sent messages, confirmed in the chat before Claude echoes them */}
          {pending.map((q, i) => (
            <PendingRow key={`p:${i}`} text={firstLine(stripSteer(q.full))} queued={i > 0 || working} />
          ))}
        </div>
      )}
      {agentOut && (
        <div className="mt-2 rounded-lg border border-accent/40 bg-accent/5 overflow-hidden">
          <div className="px-2.5 py-1.5 text-[0.82em] text-accent font-semibold uppercase tracking-wide flex items-center gap-1.5 border-b border-accent/20 bg-accent/10">
            <Bot size={13} /> {agent || "agent"}
            {working ? (
              <span className="flex items-center gap-1 normal-case font-normal text-accent/80">
                <Loader2 size={11} className="animate-spin" /> working live…
              </span>
            ) : (
              <span className="normal-case font-normal text-muted">· finished</span>
            )}
          </div>
          <pre className="px-2.5 py-2 max-h-[60vh] overflow-auto whitespace-pre-wrap break-words text-text/85 font-mono text-[0.92em] leading-relaxed">{agentOut}</pre>
        </div>
      )}
      {/* co-agents (dual-agent mode): each one's review of Claude's turn, in the same chat */}
      {Object.entries(companions).map(([cid, c]) => (c && c.text ? (
        <div key={cid} className="mt-2 rounded-md border border-accent/40 bg-accent/5">
          <div className="px-2 py-1 text-[0.82em] text-accent font-semibold uppercase tracking-wide flex items-center gap-1">
            <Bot size={12} /> {cid} · co-agent {c.running && <Loader2 size={11} className="animate-spin" />}
          </div>
          <pre className="px-2 pb-2 overflow-x-auto whitespace-pre-wrap break-words text-text/85 font-mono">{c.text}</pre>
        </div>
      ) : null))}
      {/* the answer being written THIS moment — streamed live, before it lands in the transcript.
          (Thinking stays hidden: the CLI redacts it; you still see its live token count below.) */}
      {showLive && (
        <div className="relative pl-5 py-[3px]">
          <span className={cls("absolute left-0 top-[7px] h-2.5 w-2.5 rounded-full ring-2 ring-bg bg-brand", liveWorking && "animate-pulse")} />
          <div className="border-l-2 border-brand/60 pl-2 text-text/90" title={liveWorking ? "Answer being written live" : "Answer"}>
            <Markdown text={liveText} />
            {liveWorking && <span className="inline-block w-[3px] h-[1.05em] bg-brand/80 ml-0.5 align-text-bottom animate-pulse" />}
          </div>
        </div>
      )}
      {(working || liveWorking || agents >= 1) && (
        <div className="mt-1.5 pl-1 flex items-center gap-2 flex-wrap">
          {/* projectId → real-time activity + live tokens (ticks DURING thinking) + elapsed + agents */}
          <WorkingPulse working={working || liveWorking} projectId={id} />
        </div>
      )}
    </div>
    </FeedProject.Provider>
  );
}

// A "watch live" command Claude mentions (e.g. `/workflows`). You can't type slash-commands in
// the Studio like a terminal, so clicking this scrolls the feed to the work running now — where
// the live tokens, the answer being written, and the active-agent count all update in real time.
function WatchChip({ label }: { label: string }) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        const sc = e.currentTarget.closest("[data-feed-scroll]") as HTMLElement | null;
        sc?.scrollTo({ top: sc.scrollHeight, behavior: "smooth" });
      }}
      title="Watch live — jump to the work running now (live tokens, the answer being written, and active agents update below)"
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-brand/15 hover:bg-brand/25 ring-1 ring-brand/30 text-brand font-mono text-[0.9em] align-baseline transition-colors"
    >
      <span className="relative flex h-1.5 w-1.5 shrink-0">
        <span className="absolute inline-flex h-full w-full rounded-full bg-brand opacity-60 animate-ping" />
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-brand" />
      </span>
      {label}
    </button>
  );
}

const URL_RE = /(https?:\/\/[^\s<>")]+)/g;

// A URL in prose swallows trailing sentence punctuation ("open http://127.0.0.1:3888." → the "."
// lands inside the href and it won't load). Peel trailing .,;:!?'… and unbalanced ] } back out as
// plain text. (`) " >` already terminate URL_RE, so in practice this fixes the trailing dot/comma.)
function peelUrl(u: string): [string, string] {
  let end = u.length;
  while (end > 0 && ".,;:!?'’…".includes(u[end - 1])) end--;
  for (const [open, close] of [["[", "]"], ["{", "}"]] as const) {
    while (end > 0 && u[end - 1] === close &&
      u.slice(0, end).split(open).length <= u.slice(0, end).split(close).length) end--;
  }
  return [u.slice(0, end), u.slice(end)];
}

// A clickable URL that keeps trailing sentence punctuation OUT of the link (rendered as text after).
function UrlAnchor({ url }: { url: string }) {
  const [href, tail] = peelUrl(url);
  return (
    <>
      <a href={href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
        className="text-brand underline decoration-brand/40 hover:decoration-brand break-all">{href}</a>
      {tail}
    </>
  );
}

// which project this feed belongs to — file links resolve relative paths against it
const FeedProject = createContext("");

// path-looking tokens with a known file extension (".studio-uploads/x.png", "src/App.tsx",
// "C:\proj\file.md", bare "package.json") become clickable → open in the Workspace editor
const FILE_EXTS = "png|jpe?g|gif|webp|svg|ico|bmp|glb|gltf|fbx|obj|stl|blend|mp4|webm|mp3|wav|ogg|md|json|jsonl|tsx|ts|jsx|js|mjs|cjs|py|css|scss|html?|txt|ya?ml|toml|ps1|bat|sh|csv|sql|gd|cs|cpp|hpp|glsl|vue|svelte|zip";
const FILE_RE = new RegExp(String.raw`(?:[A-Za-z]:[\\/])?(?:\.{1,2}[\\/])?(?:[\w.\-()&]+[\\/])*[\w.\-()&]+\.(?:${FILE_EXTS})\b`, "g");
const FILE_ONE = new RegExp(`^${FILE_RE.source}$`);

// extensions "Run" knows how to launch (keep in sync with RUNNABLE_EXTS in workspace.py). HTML is
// served on a local http server + opened (so ES-module imports work); scripts run in a console.
const RUNNABLE = new Set(["bat", "cmd", "ps1", "py", "pyw", "exe", "msi", "com", "lnk", "html", "htm", "sh"]);
const runLabel = (ext: string) =>
  ext === "html" || ext === "htm" ? "Run (serve & open in browser)"
    : ext === "ps1" || ext === "py" || ext === "pyw" || ext === "sh" ? "Run in a console"
      : "Run";

function FileLink({ path }: { path: string }) {
  const pid = useContext(FeedProject);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const ext = (path.split(/[\\/]/).pop() || "").split(".").pop()?.toLowerCase() || "";
  const runnable = RUNNABLE.has(ext);
  const isImage = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "tiff", "tif"].includes(ext);

  // relative paths (".studio-uploads/x.png") → absolute, resolved against this feed's project root
  async function resolve(): Promise<string> {
    const p = path.replace(/\\/g, "/");
    if (/^([A-Za-z]:\/|\/)/.test(p)) return p;
    const roots = await api.wsRoots().catch(() => [] as { id: string; path: string }[]);
    const r = roots.find((x) => x.id === pid);
    return r ? `${r.path.replace(/\\/g, "/")}/${p.replace(/^\.\//, "")}` : p;
  }
  const toast = (m: string, k?: "ok" | "danger") => useStore.getState().toast(m, k);
  const openIt = () => { setMenu(null); useStore.getState().openFileInWorkspace(path, pid || undefined); };
  const openImageIt = async () => {
    setMenu(null);
    // OS default viewer via the backend — works for images ANYWHERE, incl. renders/outputs that
    // live outside the project (the in-editor path is browse-root-bound and rejects those).
    try { await api.wsOpen(await resolve()); }
    catch (e: any) { toast(`Open failed: ${e.message}`, "danger"); }
  };
  const revealIt = async () => {
    setMenu(null);
    try { await api.wsReveal(await resolve()); }
    catch (e: any) { toast(`Show in folder failed: ${e.message}`, "danger"); }
  };
  const runIt = async () => {
    setMenu(null);
    try {
      const r = await api.wsRun(await resolve());
      if (r.url) toast(`Serving → ${r.url}`, "ok");
      else toast(`Running ${path.split(/[\\/]/).pop()}…`, "ok");
    } catch (e: any) { toast(`Run failed: ${e.message}`, "danger"); }
  };
  const copyIt = async (v: string) => {
    setMenu(null);
    try { await navigator.clipboard.writeText(v); toast("Path copied", "ok"); } catch { /* ignore */ }
  };
  const item = "w-full text-left px-2 py-1.5 rounded text-xs flex items-center gap-2 hover:bg-panel2 text-text/90";

  return (
    <>
      <button
        onClick={(ev) => { ev.stopPropagation(); (isImage ? openImageIt() : openIt()); }}
        onContextMenu={(ev) => { ev.preventDefault(); ev.stopPropagation(); setMenu({ x: ev.clientX, y: ev.clientY }); }}
        title={isImage
          ? `${path} · left-click: open image · right-click: show in folder / copy`
          : runnable
            ? `${path} · left-click: open in editor · right-click: run / show in folder / copy`
            : `Open ${path} in the editor · right-click for more (show in folder, copy path)`}
        className="text-accent underline decoration-accent/40 hover:decoration-accent break-all font-mono text-[0.95em] align-baseline">
        {path}
      </button>
      {menu && createPortal(
        // Portal to <body> so the fixed menu escapes the feed's `translateZ(0)` container
        // (a transformed ancestor makes `position:fixed` resolve against IT, not the viewport —
        // which put the menu off-screen right and spawned a horizontal scrollbar).
        <>
          <div className="fixed inset-0 z-[1200]" onClick={() => setMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div className="fixed z-[1210] card p-1 w-60 shadow-card"
            style={{ left: Math.min(menu.x, window.innerWidth - 250), top: Math.min(menu.y, window.innerHeight - 230) }}>
            <div className="px-2 py-1 text-[10px] text-muted/70 font-mono truncate border-b border-line mb-1" title={path}>{path}</div>
            {runnable && (
              <button className={cls(item, "text-ok font-medium")} onClick={runIt}>
                <Play size={13} /> {runLabel(ext)}
              </button>
            )}
            {isImage
              ? <button className={cls(item, "text-ok font-medium")} onClick={openImageIt}><ImageIcon size={13} /> Open image</button>
              : <button className={item} onClick={openIt}><FileText size={13} /> Open in editor</button>}
            <button className={item} onClick={revealIt}><FolderOpen size={13} /> Show in folder (Explorer)</button>
            <button className={item} onClick={async () => copyIt(await resolve())}><Copy size={13} /> Copy full path</button>
            <button className={item} onClick={() => copyIt(path)}><Copy size={13} /> Copy as written</button>
          </div>
        </>,
        document.body,
      )}
    </>
  );
}

// "Node.js" / "three.js" in prose are library names, not files — don't linkify bare mentions
const LIB_NOT_FILE = /^(node|three|pdf|vue|next|nuxt|p5|d3|chart|fabric|konva|babylon|matter|howler|tone|socket\.io|angular|react|ember|backbone)\.js$/i;

// split plain text into [string | <FileLink/>] nodes; `prefix` keeps keys unique in the parent array
function fileLinkNodes(text: string, prefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let last = 0, j = 0;
  FILE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_RE.exec(text)) !== null) {
    const tok = m[0];
    if (!/[\\/]/.test(tok) && LIB_NOT_FILE.test(tok)) continue;   // plain library name in prose
    if (m.index > last) nodes.push(text.slice(last, m.index));
    nodes.push(<FileLink key={`${prefix}-${j++}`} path={tok} />);
    last = FILE_RE.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function Linkify({ text }: { text: string }) {
  const parts = (text || "").split(URL_RE);
  return (
    <>
      {parts.map((p, i) =>
        /^https?:\/\//.test(p) ? (
          <UrlAnchor key={i} url={p} />
        ) : (
          <span key={i}>{fileLinkNodes(p, `f${i}`)}</span>
        )
      )}
    </>
  );
}

function parseInline(text: string): React.ReactNode[] {
  const re = /(`[^`]+`)|(\*\*[^*]+?\*\*)|(https?:\/\/[^\s<>")]+)|(\*[^*\n]+?\*|_[^_\n]+?_)/g;
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(...fileLinkNodes(text.slice(last, m.index), `p${k++}`));
    const tok = m[0];
    if (m[1]) {
      const inner = tok.slice(1, -1);
      // a backticked "watch live" command (e.g. `/workflows`) becomes a real clickable chip that
      // jumps to the running work below — since in the Studio you can't type it like in a terminal.
      if (/^\/(workflows?|agents)\b/i.test(inner.trim()))
        nodes.push(<WatchChip key={k++} label={inner} />);
      else if (FILE_ONE.test(inner.trim()))
        // a backticked file path (`.studio-uploads/x.png`) opens right in the editor
        nodes.push(<code key={k++} className="px-1 py-0.5 rounded bg-panel2 font-mono text-[0.92em]"><FileLink path={inner.trim()} /></code>);
      else
        nodes.push(<code key={k++} className="px-1 py-0.5 rounded bg-panel2 text-accent font-mono text-[0.92em]">{inner}</code>);
    }
    else if (m[2]) nodes.push(<strong key={k++} className="font-semibold text-text">{parseInline(tok.slice(2, -2))}</strong>);
    else if (m[3]) nodes.push(<UrlAnchor key={k++} url={tok} />);
    else if (m[4]) nodes.push(<em key={k++}>{tok.slice(1, -1)}</em>);
    last = re.lastIndex;
  }
  if (last < text.length) nodes.push(...fileLinkNodes(text.slice(last), `p${k++}`));
  return nodes;
}

const Markdown = memo(function Markdown({ text }: { text: string }) {
  const lines = (text || "").split("\n");
  return (
    <div className="space-y-0.5">
      {lines.map((line, i) => {
        const head = line.match(/^(#{1,6})\s+(.*)/);
        const bullet = line.match(/^\s*[-*+]\s+(.*)/);
        const num = line.match(/^\s*(\d+)[.)]\s+(.*)/);
        if (head) return <div key={i} className="font-bold text-text mt-1">{parseInline(head[2])}</div>;
        if (bullet)
          return <div key={i} className="flex gap-1.5"><span className="text-accent select-none">•</span><span className="flex-1">{parseInline(bullet[1])}</span></div>;
        if (num)
          return <div key={i} className="flex gap-1.5"><span className="text-accent select-none font-mono">{num[1]}.</span><span className="flex-1">{parseInline(num[2])}</span></div>;
        if (line.trim() === "") return <div key={i} className="h-1" />;
        return <div key={i}>{parseInline(line)}</div>;
      })}
    </div>
  );
});

function Expandable({ text, max = 240, className }: { text: string; max?: number; className?: string }) {
  const [open, setOpen] = useState(false);
  const long = (text || "").length > max;
  const shown = open || !long ? text : text.slice(0, max).trimEnd() + "…";
  return (
    <span className={cls("whitespace-pre-wrap break-words", className)}>
      <Linkify text={shown} />
      {long && (
        <button className="text-[0.82em] text-muted hover:text-text ml-1 align-baseline"
          onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>{open ? "less" : "more"}</button>
      )}
    </span>
  );
}

function kindColor(e: FeedEvent): string {
  if (e.kind === "question") return "rgb(var(--c-warn))";
  if (e.kind === "thinking") return "rgb(var(--c-accent))";
  if (e.kind === "user") return "rgb(var(--c-warn))";
  if (e.kind === "result") return e.ok === false ? "rgb(var(--c-danger))" : "rgb(var(--c-muted))";
  if (e.kind === "tool")
    return e.icon === "edit" ? "rgb(var(--c-ok))" : e.icon === "terminal" ? "rgb(var(--c-warn))" : "rgb(var(--c-accent))";
  return "rgb(var(--c-brand))";
}

function toolIcon(icon?: string) {
  return icon === "edit" ? Pencil : icon === "terminal" ? Terminal : icon === "search" ? Search
    : icon === "check" ? ListChecks : icon === "bot" ? Bot : icon === "globe" ? Globe : Wrench;
}

// Your prompt — hover to reveal a ✎ that opens an inline editor. Submitting rewinds the
// conversation to this message and restarts from the edited text (everything below is removed).
function UserEvent({ e, onRewind }: { e: FeedEvent; onRewind?: (uuid: string, text: string, restoreFiles: boolean) => void }) {
  const steered = isSteer(e.text || "");
  const clean = stripSteer(e.text || "");   // hide the steering tag from the visible bubble
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(clean);
  const [revert, setRevert] = useState(false);
  const canEdit = !!e.id && !!onRewind;
  const cancel = () => { setEditing(false); setDraft(clean); setRevert(false); };
  const submit = () => { const t = draft.trim(); if (!t || !e.id) return; onRewind?.(e.id, t, revert); setEditing(false); setRevert(false); };

  if (editing)
    return (
      <div className="rounded-md border border-warn/60 bg-warn/[0.07] px-2 py-1.5 my-0.5">
        <div className="flex items-center gap-1 mb-1 text-[10px] text-warn/90 font-medium uppercase tracking-wide">
          <Pencil size={10} /> edit &amp; retry from here
        </div>
        <textarea autoFocus value={draft} onChange={(ev) => setDraft(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); submit(); }
            else if (ev.key === "Escape") { ev.preventDefault(); cancel(); }
          }}
          className="w-full resize-y min-h-[56px] rounded bg-bg border border-line px-2 py-1 text-sm text-text/90 focus:border-warn/60 outline-none font-sans" />
        <div className="flex items-center gap-2 mt-1.5 flex-wrap">
          <button onClick={submit} disabled={!draft.trim()}
            className="inline-flex items-center gap-1 rounded bg-warn/90 hover:bg-warn text-bg px-2 py-1 text-xs font-medium disabled:opacity-50">
            <RotateCcw size={12} /> Retry from here</button>
          <button onClick={cancel} className="inline-flex items-center gap-1 rounded border border-line hover:bg-panel2 text-muted px-2 py-1 text-xs">
            <X size={12} /> Cancel</button>
          <label className="flex items-center gap-1 text-[11px] text-muted cursor-pointer ml-auto"
            title="Also roll the project's files back to how they were when you first sent this message">
            <input type="checkbox" checked={revert} onChange={(ev) => setRevert(ev.target.checked)} /> also undo file changes
          </label>
        </div>
        <p className="text-[10px] text-muted/60 mt-1 leading-snug">Removes every message below this one and restarts from your edit. Ctrl/⌘+Enter to submit · Esc to cancel · the old transcript is backed up first.</p>
      </div>
    );

  return (
    <div className="group rounded-md border border-warn/45 bg-warn/[0.06] px-2 py-1 my-0.5 flex gap-1.5">
      <span className="text-warn font-bold shrink-0" title="Your prompt">›</span>
      <div className="flex-1 min-w-0 text-text/90">
        {steered && (
          <span className="inline-flex items-center gap-1 text-[10px] text-accent/90 mb-0.5"
            title="You sent this while I was working — I picked it up as a correction/refinement">
            <CornerDownRight size={10} /> steering · folded into the work
          </span>
        )}
        <Markdown text={clean} />
      </div>
      {canEdit && (
        <button onClick={() => { setDraft(clean); setEditing(true); }}
          className="opacity-0 group-hover:opacity-100 shrink-0 self-start mt-0.5 text-muted/70 hover:text-warn transition-opacity"
          title="Edit & retry from here — removes everything below and restarts from your edit">
          <Pencil size={12} />
        </button>
      )}
    </div>
  );
}

// Your message after you hit send, before the transcript echoes it back — so a 2nd
// (queued) message is visibly confirmed in the chat. Replaced by the real bubble on arrival.
function PendingRow({ text, queued }: { text: string; queued: boolean }) {
  return (
    <div className="relative pl-5 py-[3px]">
      <span className="absolute left-0 top-[7px] h-2.5 w-2.5 rounded-full ring-2 ring-bg bg-warn/50" />
      <div className="rounded-md border border-warn/25 bg-warn/[0.04] px-2 py-1 my-0.5 flex gap-1.5 items-center">
        <span className="text-warn/60 font-bold shrink-0" title="Your prompt">›</span>
        <div className="flex-1 min-w-0 text-text/70 truncate">{text}</div>
        <span className="shrink-0 inline-flex items-center gap-1 text-[10px] text-muted/70">
          <Loader2 size={10} className="animate-spin" />
          {queued ? "queued · I'll pick this up next" : "sending…"}
        </span>
      </div>
    </div>
  );
}

const EventRow = memo(function EventRow({ e, onAnswer, onRewind }: { e: FeedEvent; onAnswer?: (t: string) => void; onRewind?: (uuid: string, text: string, restoreFiles: boolean) => void }) {
  return (
    <div className="relative pl-5 py-[3px]">
      <span className="absolute left-0 top-[7px] h-2.5 w-2.5 rounded-full ring-2 ring-bg" style={{ background: kindColor(e) }} />
      <Ts ts={e.ts} />
      <EventBody e={e} onAnswer={onAnswer} onRewind={onRewind} />
    </div>
  );
}, (a, b) => {
  // Skip re-rendering a row whose content is unchanged — the feed replaces the WHOLE events array
  // every ~300ms poll while Claude works, which was re-parsing every message's markdown each time.
  // diff/todos/options are fresh objects per poll so those rows still update; the heavy text/answer
  // rows (the bulk) are skipped. Callbacks are behaviourally stable within a session, so ignore them.
  const x = a.e, y = b.e;
  return x.kind === y.kind && x.ts === y.ts && x.text === y.text && x.tokens === y.tokens
    && x.ok === y.ok && x.id === y.id && x.tool === y.tool && x.title === y.title
    && x.subtitle === y.subtitle && x.command === y.command && x.icon === y.icon
    && x.diff === y.diff && x.todos === y.todos && x.options === y.options;
});

function Ts({ ts }: { ts: string }) {
  return <span className="text-muted/40 text-[0.82em] mr-1 select-none font-mono">{ts}</span>;
}

function EventBody({ e, onAnswer, onRewind }: { e: FeedEvent; onAnswer?: (t: string) => void; onRewind?: (uuid: string, text: string, restoreFiles: boolean) => void }) {
  if (e.kind === "question")
    return <QuestionEvent e={e} onAnswer={onAnswer} />;
  if (e.kind === "thinking")
    return (
      <span className="text-muted italic">
        <Brain size={12} className="inline mr-1 -mt-0.5 text-accent" />
        {e.text ? <Expandable text={e.text} max={200} className="text-muted" /> : <span className="text-muted/70">Thinking{!e.tokens && "…"}</span>}
        {e.tokens ? <span className="text-muted/60 not-italic ml-1 font-mono text-[0.85em]">· {fmtTokens(e.tokens)} tokens</span> : null}
      </span>
    );
  if (e.kind === "user")
    return <UserEvent e={e} onRewind={onRewind} />;
  if (e.kind === "text")
    return (
      <div className="border-l-2 border-brand/60 pl-2 text-text/90" title="My answer">
        <Markdown text={e.text || ""} />
      </div>
    );
  if (e.kind === "result")
    return (
      <span className={cls(e.ok === false ? "text-danger" : "text-muted")}>
        <CornerDownRight size={11} className="inline mr-1 -mt-0.5 opacity-60" /><Expandable text={e.text || ""} max={180} />
      </span>
    );
  return <ToolEvent e={e} />;
}

// Question card with the option buttons AND an "Other…" free-text answer, so you can
// always type a custom reply right where the question is (like this very chat does).
function QuestionEvent({ e, onAnswer }: { e: FeedEvent; onAnswer?: (t: string) => void }) {
  const [other, setOther] = useState("");
  const [showOther, setShowOther] = useState(false);
  const submit = () => { const t = other.trim(); if (t) { onAnswer?.(t); setOther(""); setShowOther(false); } };
  const opts = e.options || [];
  const hasDesc = opts.some((o) => o.description);
  return (
    <div className="rounded-md border border-warn/50 bg-warn/10 p-2 my-0.5 space-y-1.5">
      <div className="flex items-center gap-1.5 text-warn font-semibold"><HelpCircle size={13} /> Needs your answer</div>
      <div className="text-text/90"><Markdown text={e.text || ""} /></div>
      <div className={cls("pt-0.5", hasDesc ? "flex flex-col gap-1" : "flex flex-wrap gap-1.5")}>
        {opts.map((o, i) => (
          <button key={i} title={hasDesc ? undefined : o.description} onClick={() => onAnswer?.(o.label)}
            className={cls("rounded-md border border-warn/50 bg-panel2 hover:bg-warn/20 transition-colors text-text",
              hasDesc ? "text-left px-2.5 py-1.5" : "px-2 py-1 text-xs font-medium")}>
            <div className={hasDesc ? "text-xs font-medium" : ""}>{o.label}</div>
            {hasDesc && o.description && <div className="text-muted text-[11px] mt-0.5 leading-snug">{o.description}</div>}
          </button>
        ))}
        <button onClick={() => setShowOther((v) => !v)}
          className={cls("rounded-md border border-warn/50 bg-panel2 hover:bg-warn/20 text-text text-xs font-medium inline-flex items-center gap-1",
            hasDesc ? "px-2.5 py-1.5 self-start" : "px-2 py-1")}>
          <Pencil size={11} /> Other…
        </button>
      </div>
      {showOther ? (
        <div className="flex items-end gap-1.5">
          <textarea autoFocus rows={2} value={other} onChange={(ev) => setOther(ev.target.value)}
            onKeyDown={(ev) => { if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); submit(); } }}
            placeholder="Type your own answer… (Enter to send)"
            className="input text-xs flex-1 resize-none" />
          <button className="btn-primary !px-2 !py-1 text-xs shrink-0" onClick={submit}>Send</button>
        </div>
      ) : (
        <div className="text-[10px] text-muted/70">click an option, “Other…”, or type in the chat box below ↓</div>
      )}
    </div>
  );
}

function ToolEvent({ e }: { e: FeedEvent }) {
  const Icon = toolIcon(e.icon);
  return (
    <div className="inline-block align-top w-full">
      <span className="inline-flex items-center gap-1.5 flex-wrap">
        <Icon size={12} className="text-muted shrink-0" />
        <span className="font-semibold text-text/90">{e.title}</span>
        {e.subtitle && (FILE_ONE.test(e.subtitle.trim())
          ? <FileLink path={e.subtitle.trim()} />
          : <span className="text-muted font-mono break-all" title={e.subtitle}>{e.subtitle}</span>)}
        {e.diff && (e.diff.added > 0 || e.diff.removed > 0) && (
          <span className="font-mono text-[0.82em]">
            {e.diff.added > 0 && <span className="text-ok">+{e.diff.added}</span>}
            {e.diff.removed > 0 && <span className="text-danger ml-1">−{e.diff.removed}</span>}
          </span>
        )}
      </span>
      {e.command && (
        <pre className="mt-1 bg-panel2 border border-line rounded px-2 py-1 overflow-x-auto font-mono text-text/90 whitespace-pre-wrap break-words">
          <span className="text-ok select-none">$ </span><Linkify text={e.command} />
        </pre>
      )}
      {e.diff && e.diff.hunks && e.diff.hunks.length > 0 && <DiffView hunks={e.diff.hunks} total={e.diff.added + e.diff.removed} />}
      {e.todos && e.todos.length > 0 && <TodoView todos={e.todos} />}
    </div>
  );
}

// Shows a PREVIEW of the change inline (enough to see what happened) and expands to
// the rest on click — like the BridgeMind/Claude feed. Not collapsed-to-nothing, not
// the whole file dumped. PREVIEW lines are shown by default; the rest is one click away.
const DIFF_PREVIEW = 8;
function DiffView({ hunks, total }: { hunks: FeedDiffLine[]; total: number }) {
  const [open, setOpen] = useState(false);
  const shown = open ? hunks : hunks.slice(0, DIFF_PREVIEW);
  const moreLoaded = hunks.length - shown.length;          // sent but hidden in preview
  const truncated = Math.max(0, total - hunks.length);     // beyond what the backend sent
  return (
    <div className="mt-1 rounded border border-line overflow-hidden font-mono">
      {shown.map((h, i) => (
        <div key={i} className={cls("px-2 whitespace-pre-wrap break-words", h.t === "add" ? "bg-ok/10 text-ok" : "bg-danger/10 text-danger")}>
          <span className="select-none opacity-50">{h.t === "add" ? "+" : "−"} </span>{h.s || " "}
        </div>
      ))}
      {!open && (moreLoaded > 0 || truncated > 0) && (
        <button className="w-full text-left px-2 py-0.5 text-[0.82em] text-muted hover:text-text bg-panel2 border-t border-line"
          onClick={(e) => { e.stopPropagation(); setOpen(true); }}>
          … show {moreLoaded + truncated} more {moreLoaded + truncated === 1 ? "line" : "lines"}
        </button>
      )}
      {open && hunks.length > DIFF_PREVIEW && (
        <button className="w-full text-left px-2 py-0.5 text-[0.82em] text-muted hover:text-text bg-panel2 border-t border-line"
          onClick={(e) => { e.stopPropagation(); setOpen(false); }}>collapse</button>
      )}
      {open && truncated > 0 && <div className="px-2 py-0.5 text-muted/60 bg-panel2">… {truncated} more lines (truncated)</div>}
    </div>
  );
}

function TodoView({ todos }: { todos: FeedTodo[] }) {
  const ic = (s: string) => (s === "completed" ? "✓" : s === "in_progress" ? "◐" : "○");
  const col = (s: string) => (s === "completed" ? "text-ok" : s === "in_progress" ? "text-brand" : "text-muted");
  return (
    <div className="mt-1 space-y-0.5">
      {todos.map((t, i) => (
        <div key={i} className={cls("flex gap-1.5", col(t.status))}>
          <span className="select-none shrink-0">{ic(t.status)}</span>
          <span className={cls(t.status === "completed" && "line-through opacity-70")}>{t.content}</span>
        </div>
      ))}
    </div>
  );
}
