import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { History, Loader2, X } from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import type { PromptRow } from "../types";
import { cls } from "./ui";
import { answerJump, promptJump, whenOf } from "./promptJump";

const nameOf = (id: string) => ({ claude: "Claude", codex: "GPT", river: "DeepSeek" } as Record<string, string>)[id] || id;
const summarize = (t: string, max = 170) => {
  const s = t.replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
};

/** Every message you wrote in ONE conversation: the one the chat beside it shows.
 *
 *  The caller gives it a `key` made of the feed and the session, so another project, another agent
 *  or another conversation is another panel. Nothing of the previous one can stay on screen. */
export default function PromptHistory({ feed, session, fresh, project, agent, inChat }: {
  feed: string; session: string; fresh: boolean; project: string; agent: string;
  /** a chat pane shows this conversation, so a click has somewhere to go */
  inChat: boolean;
}) {
  const [prompts, setPrompts] = useState<PromptRow[] | null>(fresh ? [] : null);
  const [error, setError] = useState("");
  // a /btw already sent but not yet picked up by the hook — listed at once, so a side-note is
  // never invisible between the moment you send it and the moment Claude reaches a tool boundary
  const [btwPending, setBtwPending] = useState("");
  const [showAnswers, setShowAnswers] = useState(() => localStorage.getItem("ph-answers") === "1");
  const [open, setOpen] = useState<{ id: string; text: string; answer: string } | null>(null);
  const jumpToPrompt = useStore((s) => s.jumpToPrompt);
  const feedMiss = useStore((s) => s.feedMiss);
  const asked = useRef<{ nonce: number; id: string } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);

  useEffect(() => {
    if (fresh || !feed) return;
    let alive = true, busy = false, rev = "";
    const load = () => {
      if (busy) return;
      busy = true;
      api.prompts(feed, session, rev).then((r) => {
        if (!alive) return;
        setBtwPending((r.btw_pending || "").trim());
        setError("");
        if (r.same) return;
        rev = r.rev;
        setPrompts(r.prompts || []);
      }).catch((e: any) => {
        if (alive) setError(/^404\b/.test(e?.message || "") ? "Press Restart at the top of the Studio to finish the update."
          : e?.message || "Could not load your prompts.");
      }).finally(() => { busy = false; });
    };
    load();
    const iv = window.setInterval(() => { if (!document.hidden) load(); }, 5000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [feed, session, fresh]);

  // The newest prompt is the one you look for: open at the end, and stay there while you are there.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [prompts, showAnswers]);

  const read = (id: string) => {
    api.promptFull(feed, session, id).then((r) => {
      if (r.ok) setOpen({ id, text: r.text || "", answer: r.answer || "" });
      else setError(r.error || "Could not load this prompt.");
    }).catch((e: any) => setError(e?.message || "Could not load this prompt."));
  };
  const go = (p: PromptRow, key: string) => {
    setOpen(null);
    if (!inChat) { read(p.id); return; }
    jumpToPrompt(feed, key, session);
    asked.current = { nonce: useStore.getState().feedJump?.nonce || 0, id: p.id };
  };
  // Older than the chat loads: a click that does nothing reads as broken, so the text opens here.
  useEffect(() => {
    if (!feedMiss || asked.current?.nonce !== feedMiss) return;
    const id = asked.current.id;
    asked.current = null;
    read(id);
  }, [feedMiss]);

  function toggleAnswers() {
    setShowAnswers((v) => { const n = !v; localStorage.setItem("ph-answers", n ? "1" : "0"); return n; });
  }
  const rows = prompts || [];
  const count = rows.filter((p) => !p.btw).length;
  const latest = rows.filter((p) => !p.btw).pop();
  let n = 0;

  return (
    <div className="h-full flex flex-col bg-bg" data-prompts={`${feed}|${session}`}>
      <div className="shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-line text-xs bg-panel">
        <History size={13} className="text-brand shrink-0" />
        <span className="font-semibold shrink-0">Your prompts</span>
        <span className="text-muted truncate min-w-0" title="The project and the agent of the chat you are looking at">
          · {prompts ? count : "…"} · {project} · {nameOf(agent)}{session ? " · older conversation" : ""}
        </span>
        <button className={cls("ml-auto shrink-0 chip hover:text-text", showAnswers && "border-brand text-brand")}
          onClick={toggleAnswers} title="Show a summary of my answer under each prompt">
          {showAnswers ? "Answers: on" : "Show answers"}
        </button>
        {latest && (
          <button className="shrink-0 chip hover:border-brand hover:text-brand"
            onClick={() => go(latest, promptJump(latest))} title="Jump to your latest prompt">
            ↓ latest
          </button>
        )}
      </div>
      {error && <div className="shrink-0 px-2 py-1 text-[11px] text-danger border-b border-line">{error}</div>}
      <div ref={listRef} className="flex-1 min-h-0 overflow-auto p-2 space-y-1"
        onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
        {!prompts && !error && <div className="text-muted/70 text-xs px-1 py-3 flex items-center gap-1.5">
          <Loader2 size={12} className="animate-spin" /> Reading the whole conversation…</div>}
        {prompts && !rows.length && !btwPending && <div className="text-muted/60 text-xs px-1 py-3">No prompts in this conversation yet.</div>}
        {rows.map((p) => {
          if (p.btw) return (
            // a side-note: not a prompt of its own, so it carries no number and no answer
            <div key={p.id} className="rounded-md border border-accent/40 bg-accent/5 px-2 py-1.5">
              <div className="flex items-center gap-2 text-[10px] text-accent/90">
                <span>↪ side-note</span><span className="font-mono text-muted">{whenOf(p.at)}</span>
                <span className="ml-auto text-muted/70">delivered</span>
              </div>
              <div className="text-text/85 text-[12px] mt-0.5 leading-snug">{summarize(p.text, 200)}</div>
            </div>
          );
          n++;
          const full = open?.id === p.id ? open : null;
          return (
            <div key={p.id} className="group rounded-md border border-line bg-panel/40 hover:border-warn/50 transition-colors overflow-hidden">
              {/* your prompt — click to jump to it (gold) */}
              <button onClick={() => go(p, promptJump(p))} className="w-full text-left px-2 py-1.5 hover:bg-panel2">
                <div className="flex items-center gap-2 text-[10px] text-muted">
                  <span className="font-mono text-warn">#{n}</span>
                  <span className="font-mono">{whenOf(p.at)}</span>
                  {p.steer && <span title="You sent this while the agent was working">↪ while it worked</span>}
                  <span className="ml-auto opacity-0 group-hover:opacity-100 text-warn">→ your prompt</span>
                </div>
                {!full && <div className="text-text/90 text-[13px] mt-0.5 leading-snug">{summarize(p.text)}</div>}
              </button>
              {full && (
                <div className="px-2 pb-2 text-[12px] leading-snug" data-prompt-full>
                  <div className="flex items-center text-[10px] text-muted mb-1">
                    {inChat ? "Too old for the chat window. The full text is here." : "The full text."}
                    <button className="ml-auto p-0.5 rounded hover:text-text" title="Close" onClick={() => setOpen(null)}><X size={12} /></button>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-text/90">{full.text}</div>
                  {full.answer && <div className="mt-2 pl-2 border-l-2 border-brand/60 whitespace-pre-wrap break-words text-muted">{full.answer}</div>}
                </div>
              )}
              {/* my answer — click to jump to it (blue line) */}
              {showAnswers && !full && (p.answer ? (
                <button onClick={() => go(p, answerJump(p))}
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
          );
        })}
        {btwPending && (
          <div className="rounded-md border border-warn/50 bg-warn/10 px-2 py-1.5">
            <div className="flex items-center gap-2 text-[10px] text-warn">
              <span>↪ side-note</span>
              <span className="ml-auto">waiting — goes in at the next tool step</span>
            </div>
            <div className="text-text/85 text-[12px] mt-0.5 leading-snug whitespace-pre-wrap">{btwPending}</div>
          </div>
        )}
      </div>
      <div className="shrink-0 px-2 py-1 border-t border-line text-[10px] text-muted/70">
        Click a prompt to scroll the chat to that point.
      </div>
    </div>
  );
}
