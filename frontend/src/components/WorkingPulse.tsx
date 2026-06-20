import { useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { api } from "../api/client";
import { cls } from "./ui";

// Cycling gerunds, like the Claude Code CLI spinner ("Generating…", "Pondering…").
const WORDS = ["Working", "Generating", "Thinking", "Determining", "Pondering", "Crafting", "Computing", "Reasoning"];

// Shows a live "it's actively generating right now" pulse for a Claude Code
// session — including sessions you started in VS Code (detected from the
// transcript being written this second) — plus the number of subagents running.
// Pass `working` directly (card), or a `projectId` to self-poll (Workspace header).
export function WorkingPulse({ working, projectId, className }: {
  working?: boolean; projectId?: string; className?: string;
}) {
  const [live, setLive] = useState<boolean>(!!working);
  const [agents, setAgents] = useState(0);
  const [tokens, setTokens] = useState(0);
  const [wi, setWi] = useState(0);
  const [spawn, setSpawn] = useState(0);          // bumped when a new subagent appears
  const prevAgents = useRef(0);
  const seed = useRef(Math.floor((projectId || "x").length * 1.7));

  useEffect(() => {
    if (projectId === undefined) { setLive(!!working); return; }
    let alive = true;
    const f = () => api.missionContext(projectId).then((c) => {
      if (!alive) return;
      setLive(!!c.working);
      const n = c.agents_active || 0;
      if (n > prevAgents.current) setSpawn((s) => s + 1);  // an agent just spawned
      prevAgents.current = n;
      setAgents(n);
      setTokens(c.tokens || 0);
    }).catch(() => {});
    f();
    const iv = window.setInterval(f, 4000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [working, projectId]);

  useEffect(() => {
    if (!live) return;
    const iv = window.setInterval(() => setWi((i) => i + 1), 1600);
    return () => window.clearInterval(iv);
  }, [live]);

  if (!live && agents < 1) return null;
  const word = WORDS[(seed.current + wi) % WORDS.length];
  return (
    <span className={cls("inline-flex items-center gap-2 text-[11px] whitespace-nowrap", className)}
      title="This session is generating right now">
      {live && (
        <span className="inline-flex items-center gap-1.5 text-brand">
          <span className="relative flex h-2 w-2 shrink-0">
            <span className="absolute inline-flex h-full w-full rounded-full bg-brand opacity-60 animate-ping" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-brand" />
          </span>
          {word}<span className="animate-pulse">…</span>
          {tokens > 0 && <span className="text-muted font-mono">· {tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tokens</span>}
        </span>
      )}
      {agents >= 1 && (
        <span className="relative inline-flex items-center gap-1 text-brand">
          {spawn > 0 && (
            <span key={spawn} className="agent-spawn-fly absolute -left-3 -bottom-3 pointer-events-none text-ok"><Bot size={12} /></span>
          )}
          <Bot size={11} />
          <span key={`c${spawn}`} className="agent-count-pop inline-block font-medium">{agents}</span>
          <span>{agents === 1 ? "agent" : "agents"}</span>
        </span>
      )}
    </span>
  );
}
