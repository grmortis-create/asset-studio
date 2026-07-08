import { useEffect, useState } from "react";
import { Gauge } from "lucide-react";
import { api } from "../api/client";
import type { UsageSummary } from "../types";
import { cls, pollWhileVisible } from "./ui";

const fmtDur = (s: number) => {
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
};
const shortLabel = (key: string) =>
  key === "session" ? "Session (5h)" : key === "weekly" ? "Weekly (7d)"
    : key === "weekly_opus" ? "Opus (7d)" : key === "weekly_sonnet" ? "Sonnet (7d)" : key;

// Self-contained plan-usage bar (real /api/oauth/usage data, refreshed every 60s).
export function UsageLimitsBar({ className }: { className?: string }) {
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  useEffect(() => pollWhileVisible(() => { api.missionUsage().then(setUsage).catch(() => {}); }, 60000), []);

  const wins = (usage?.windows || []).filter((w) => w.key === "session" || w.key === "weekly" || w.percent > 0);
  return (
    <div className={cls("px-3 py-1.5 bg-panel border-b border-line", className)}>
      <div className="flex items-center gap-x-5 gap-y-1 flex-wrap text-xs">
        <span className="font-semibold flex items-center gap-1.5">
          <Gauge size={14} className="text-brand" /> Plan usage
          {usage?.available && usage.plan && <span className="chip ml-0.5">{usage.plan}</span>}
          {usage?.available && usage.stale && <span className="chip text-muted/70" title={usage.error || "rate-limited — showing last known values"}>cached</span>}
        </span>
        {!usage ? (
          <span className="text-muted">loading…</span>
        ) : !usage.available ? (
          <span className="text-muted truncate" title={usage.error || ""}>
            usage temporarily unavailable — retrying in the background
          </span>
        ) : (
          wins.map((w) => {
            const pct = Math.max(0, Math.min(100, w.percent));
            const col = pct > 85 ? "bg-danger" : pct > 60 ? "bg-warn" : "bg-brand-600";
            return (
              <div key={w.key} className="flex items-center gap-2">
                <span className="text-muted whitespace-nowrap">{shortLabel(w.key)}</span>
                <div className="w-28 h-1.5 rounded bg-panel2 overflow-hidden shrink-0">
                  <div className={cls("h-full transition-all", col)} style={{ width: `${pct}%` }} />
                </div>
                <span className="font-mono text-text">{w.percent}%</span>
                {w.reset_seconds > 0 && <span className="text-muted/60 whitespace-nowrap">· resets {fmtDur(w.reset_seconds)}</span>}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
