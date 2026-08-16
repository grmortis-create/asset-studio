import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { ContextInfo } from "../types";
import { cls, pollWhileVisible } from "./ui";

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n));

// Context-window fill for a Claude Code session: % used + headroom until
// auto-compact. Pass `data` (from the mission overview) or `projectId` to self-fetch.
export function ContextMeter({ data, projectId, className, onCompact, refreshSignal }: {
  data?: ContextInfo; projectId?: string; className?: string; onCompact?: () => void;
  // bump to force an immediate refetch (e.g. right after firing /compact)
  refreshSignal?: number;
}) {
  const [ctx, setCtx] = useState<ContextInfo | null>(data || null);
  useEffect(() => {
    if (data) { setCtx(data); return; }
    if (!projectId) return;
    let alive = true;
    const stop = pollWhileVisible(() => api.missionContext(projectId).then((c) => alive && setCtx(c)).catch(() => {}), 6000);
    return () => { alive = false; stop(); };
  }, [data, projectId]);

  // instant refresh + a short follow-up burst so the bar catches the drop the
  // moment a /compact lands (the summary takes a few seconds to be written).
  useEffect(() => {
    if (!refreshSignal || data || !projectId) return;
    let alive = true;
    const f = () => api.missionContext(projectId).then((c) => alive && setCtx(c)).catch(() => {});
    const ts = [200, 2500, 6000, 11000, 18000].map((d) => window.setTimeout(f, d));
    return () => { alive = false; ts.forEach(window.clearTimeout); };
  }, [refreshSignal, data, projectId]);

  // Which agent the chat is sending to. Codex's top-right indicator differs from Claude's — it
  // runs each message statelessly here, so there's no growing session/context window to compact.
  const [agentSel, setAgentSel] = useState(() => localStorage.getItem("cc-agent") || "claude");
  useEffect(() => {
    const read = () => setAgentSel(localStorage.getItem("cc-agent") || "claude");
    read();
    const onEvt = () => read();
    window.addEventListener("cc-agent", onEvt);
    const iv = window.setInterval(() => { if (!document.hidden) read(); }, 2000);
    return () => { window.removeEventListener("cc-agent", onEvt); window.clearInterval(iv); };
  }, []);

  // Kimi streams through the same engine with its own sessions → it gets the REAL context
  // meter (the parent passes the kimi-- prefixed project id); only one-shot agents are stateless.
  if (agentSel && agentSel !== "claude" && agentSel !== "kimi") {
    const model = localStorage.getItem(`cc-model-${agentSel}`) || "default";
    const name = agentSel.charAt(0).toUpperCase() + agentSel.slice(1);
    return (
      <div className={cls("flex items-center gap-1.5 text-[11px] whitespace-nowrap", className)}
        title={`You're sending to ${name}. It runs each message statelessly here — there's no growing session to auto-compact like Claude's, so no context-fill % to show.`}>
        <span className="text-muted">agent</span>
        <span className="font-medium text-text/85">{name}</span>
        {model !== "default" && <span className="font-mono text-muted/70">· {model}</span>}
        <span className="text-muted/50">· stateless</span>
      </div>
    );
  }

  if (!ctx || !ctx.ctx_max || !ctx.ctx_used) return null;
  const pct = Math.min(100, ctx.ctx_pct || 0);
  const rem = ctx.ctx_remaining ?? 0;
  const est = !!ctx.just_compacted; // value is an estimate until the next real turn
  const col = est ? "bg-ok" : rem < 8 ? "bg-danger" : rem < 25 ? "bg-warn" : "bg-brand-600";
  const txt = est ? "text-ok" : rem < 8 ? "text-danger" : rem < 25 ? "text-warn" : "text-muted";
  return (
    <div className={cls("flex items-center gap-1.5 text-[11px] whitespace-nowrap", className)}
      title={`Context: ${k(ctx.ctx_used)} / ${k(ctx.ctx_max)} tokens (${ctx.ctx_pct}% used) · ${rem}% left until auto-compact${ctx.model ? ` · ${ctx.model}` : ""}${est ? " · just compacted (estimate until next message)" : ""}`}>
      <span className="text-muted">ctx</span>
      <div className="w-16 h-1.5 rounded bg-panel2 overflow-hidden shrink-0">
        <div className={cls("h-full transition-all", col)} style={{ width: `${pct}%` }} />
      </div>
      <span className={cls("font-mono", txt)}>{est ? "~" : ""}{ctx.ctx_pct}%</span>
      {ctx.compacting ? (
        <span className="text-warn font-medium" title="Compacting the conversation now — this can take a few minutes.">· Compacting…</span>
      ) : est ? (
        <span className="text-ok/70">· compacted</span>
      ) : onCompact && rem < 25 ? (
        // only nag when it's actually close (the warn/danger band). Below that the passive
        // read-out is enough — a permanent "compact now" button reads as "you must clear",
        // which is exactly the pressure a 1M window is supposed to remove.
        <button onClick={onCompact} title="Run /compact now to summarize & free up the context window"
          className="text-muted/60 hover:text-brand underline decoration-dotted decoration-muted/40">· {rem}% — compact now</button>
      ) : (
        <span className="text-muted/60">· {rem}% to compact</span>
      )}
    </div>
  );
}
