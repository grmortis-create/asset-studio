import { useEffect, useState } from "react";
import { Cpu } from "lucide-react";
import { api } from "../api/client";
import { cls } from "./ui";

function friendlyModel(id: string): string {
  const m = (id || "").toLowerCase();
  if (!m) return "";
  if (m.includes("opus-4-8") || m.includes("opus-4.8")) return "Opus 4.8";
  if (m.includes("opus")) return "Opus";
  if (m.includes("sonnet-4-6") || m.includes("sonnet-4.6")) return "Sonnet 4.6";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku")) return "Haiku";
  if (m.includes("fable")) return "Fable 5";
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
export function ModelBadge({ model: modelProp, projectId, className }: {
  model?: string; projectId?: string; className?: string;
}) {
  const [model, setModel] = useState(modelProp || "");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (modelProp !== undefined) { setModel(modelProp); return; }
    if (!projectId) return;
    let alive = true;
    const f = () => api.missionContext(projectId).then((c) => alive && setModel(c.model || "")).catch(() => {});
    f();
    const iv = window.setInterval(f, 10000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [modelProp, projectId]);

  // re-read the composer's effort/model selection periodically (no store dependency)
  useEffect(() => {
    const iv = window.setInterval(() => setTick((t) => t + 1), 3000);
    return () => window.clearInterval(iv);
  }, []);

  const selModel = (typeof localStorage !== "undefined" && localStorage.getItem("cc-model")) || "default";
  const name = friendlyModel(model) || (selModel !== "default" ? selModel[0].toUpperCase() + selModel.slice(1) : "Claude");
  const eff = (typeof localStorage !== "undefined" && localStorage.getItem("cc-effort")) || "default";
  const effLabel = EFFORT_LABEL[eff] || "";
  void tick; // forces re-read of localStorage every few seconds

  return (
    <span className={cls("inline-flex items-center gap-1 text-[11px] whitespace-nowrap", className)}
      title={`Model: ${name}${effLabel ? ` · effort: ${effLabel}` : ""}`}>
      <Cpu size={11} className="text-brand shrink-0" />
      <span className="text-text/85 font-medium">{name}</span>
      {effLabel && <span className="text-muted/70">· {effLabel}</span>}
    </span>
  );
}
