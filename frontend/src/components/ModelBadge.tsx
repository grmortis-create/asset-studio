import { useEffect, useState } from "react";
import { Cpu } from "lucide-react";
import { api } from "../api/client";
import { ccClaudePref, cls, pollWhileVisible } from "./ui";

function friendlyModel(id: string): string {
  const m = (id || "").toLowerCase();
  if (!m) return "";
  if (m.includes("opus-5")) return "Opus 5";
  if (m.includes("opus-4-8") || m.includes("opus-4.8")) return "Opus 4.8";
  if (m.includes("opus")) return "Opus";
  if (m.includes("sonnet-4-6") || m.includes("sonnet-4.6")) return "Sonnet 4.6";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku")) return "Haiku";
  if (m.includes("fable-5-1") || m.includes("fable-5.1")) return "Fable 5.1";
  if (m.includes("mythos-5-1")) return "Mythos 5.1";
  if (m.includes("mythos")) return "Mythos 5";
  if (m.includes("fable")) return "Fable 5";
  if (m.includes("kimi-k3")) return "Kimi K3";
  if (m.includes("kimi-k2")) return "Kimi K2";
  if (m.includes("kimi")) return "Kimi";
  return id.replace(/^claude-/, "").replace(/-/g, " ");
}

const EFFORT_LABEL: Record<string, string> = {
  low: "low", medium: "medium", high: "high", xhigh: "x-high", max: "max",
  ultracode: "ultracode · x-high",
};

// Shows the model (and the selected effort/ultracode) for a Claude Code session —
// e.g. "Opus 4.8 · ultracode". Model comes from the transcript (what actually ran);
// effort comes from the composer's current selection. Pass `model` (mission card)
// or `projectId` to self-poll (Workspace header).
export function ModelBadge({ model: modelProp, projectId, className, cli }: {
  model?: string; projectId?: string; className?: string;
  /** the console look: monospace, a ✻ instead of a chip icon, the id rather than a title */
  cli?: boolean;
}) {
  const [model, setModel] = useState(modelProp || "");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (modelProp !== undefined) { setModel(modelProp); return; }
    if (!projectId) return;
    let alive = true;
    const stop = pollWhileVisible(() => api.missionContext(projectId).then((c) => alive && setModel(c.model || "")).catch(() => {}), 10000);
    return () => { alive = false; stop(); };
  }, [modelProp, projectId]);

  // re-read the composer's effort/model selection periodically (no store dependency)
  useEffect(() => {
    const iv = window.setInterval(() => { if (!document.hidden) setTick((t) => t + 1); }, 3000);
    return () => window.clearInterval(iv);
  }, []);

  // agent-aware: with the composer set to Kimi, read Kimi's saved prefs and default the name
  const agentSel = typeof localStorage !== "undefined" ? (localStorage.getItem("cc-agent") || "claude") : "claude";
  const pref = (k: string, fb: string) =>
    agentSel === "kimi" ? (localStorage.getItem(`cc-${k}-kimi`) || fb) : ccClaudePref(k as "model" | "effort", fb);
  const selModel = pref("model", "default");
  const fallbackName = agentSel === "kimi" ? "Kimi K3" : "Claude";
  const name = friendlyModel(model) || (selModel !== "default" ? friendlyModel(selModel) || selModel : fallbackName);
  const eff = pref("effort", "default");
  const effLabel = EFFORT_LABEL[eff] || "";
  void tick; // forces re-read of localStorage every few seconds

  return (
    <span className={cls("inline-flex items-center gap-1 text-[11px] whitespace-nowrap",
      cli && "font-mono", className)}
      title={`Model: ${name}${effLabel ? ` · effort: ${effLabel}` : ""}`}>
      {/* the console prints the star, not a chip icon */}
      {cli ? <span className="text-brand shrink-0 select-none">✻</span>
           : <Cpu size={11} className="text-brand shrink-0" />}
      <span className={cls(cli ? "text-text/85" : "text-text/85 font-medium")}>
        {cli ? name.toLowerCase().replace(/\s+/g, "-") : name}
      </span>
      {effLabel && <span className="text-muted/70">· {cli ? effLabel.toLowerCase() : effLabel}</span>}
    </span>
  );
}
