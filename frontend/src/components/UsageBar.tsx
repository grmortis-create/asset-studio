import { useEffect, useState } from "react";
import { Gauge } from "lucide-react";
import { api } from "../api/client";
import type { UsageSummary } from "../types";
import { JobProgress } from "./TopJobProgress";
import { cls, Meter, meterFill, meterTone, pollWhileVisible } from "./ui";

const fmtDur = (s: number) => {
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
};
const shortLabel = (key: string) =>
  key === "session" ? "Session (5h)" : key === "weekly" ? "Weekly (7d)"
    : key === "weekly_opus" ? "Opus (7d)" : key === "weekly_sonnet" ? "Sonnet (7d)" : key;
const tinyLabel = (key: string) =>
  key === "session" ? "5h" : key === "weekly" ? "wk" : shortLabel(key);

/** One meter, whichever list it came from. */
interface Row { key: string; label: string; short: string; percent: number; reset_seconds: number }

/** Every limit this account has, in one list.
 *
 *  `windows` carries the shared buckets — the 5h session and the weekly total. The PER-MODEL
 *  ones are only in `limits`, and a Fable allowance is exactly that: a separate weekly pot,
 *  half the plan's usage on some accounts, which the bar never showed at all.
 *
 *  It used to be readable only from a pill in the far top-right corner, and that pill did not
 *  show Fable either — it took whichever bucket was FULLEST, so with the session at 9% and
 *  Fable at 0% it read "5h 9%". A meter named after one thing and showing another is worse than
 *  no meter. The scoped buckets are drawn here instead, beside the two they belong with.
 *
 *  A scoped bucket is kept even at 0%: an untouched allowance is a fact worth seeing, and
 *  hiding it is how it became invisible in the first place. */
function rowsOf(usage: UsageSummary | null): Row[] {
  const wins = (usage?.windows || []).filter((w) => w.key === "session" || w.key === "weekly" || w.percent > 0);
  const out: Row[] = wins.map((w) => ({
    key: w.key, label: shortLabel(w.key), short: tinyLabel(w.key),
    percent: w.percent, reset_seconds: w.resets_at
      ? Math.max(0, (Date.parse(w.resets_at) - Date.now()) / 1000)
      : w.reset_seconds,
  }));
  const seen = new Set(out.map((r) => r.label.toLowerCase()));
  for (const l of usage?.limits || []) {
    if (!l.model) continue;                       // shared buckets are already above
    const label = `${l.model} (7d)`;
    if (seen.has(label.toLowerCase())) continue;  // the window list already had this model
    seen.add(label.toLowerCase());
    // `windows` gets its countdown from the backend; a scoped bucket carries only the timestamp.
    const secs = l.resets_at ? Math.max(0, (new Date(l.resets_at).getTime() - Date.now()) / 1000) : 0;
    out.push({ key: `scoped:${l.model}`, label, short: l.model.toLowerCase(),
               percent: l.percent, reset_seconds: secs });
  }
  return out;
}

type UsageProvider = "claude" | "codex";

export function UsageLimitsBar({ className, cli, provider }: {
  className?: string;
  cli?: boolean;
  provider: UsageProvider;
}) {
  const [result, setResult] = useState<{ provider: UsageProvider; usage: UsageSummary } | null>(null);
  const codex = provider === "codex";
  useEffect(() => {
    let active = true;
    const fetchUsage = codex ? api.codexUsage : api.missionUsage;
    const stop = pollWhileVisible(() => fetchUsage()
      .then((usage) => { if (active) setResult({ provider, usage }); })
      .catch(() => {
        if (active && codex) {
          setResult({ provider, usage: { available: false, windows: [], error: "Codex plan usage temporarily unavailable." } });
        }
      }), 60000);
    return () => { active = false; stop(); };
  }, [provider, codex]);

  const usage = result?.provider === provider ? result.usage : null;
  const wins = rowsOf(usage);
  const unavailable = codex ? usage?.error || "Codex plan usage unavailable." : null;

  // The console rendering: one row of characters, no chrome. A shaded <div> in a terminal is the
  // one thing that gives the skin away, and this is the same information without it.
  if (cli) {
    return (
      <div className={cls("px-3 py-1 bg-panel border-b border-line text-[11px] font-mono", className)}>
        <div className="flex items-center gap-x-4 gap-y-0.5 flex-wrap">
          <span className="text-brand shrink-0">{codex ? "✻ codex usage" : "✻ usage"}</span>
          {usage?.available && usage.plan && <span className="text-muted/70">{usage.plan.toLowerCase()}</span>}
          {!usage ? <span className="text-muted">reading…</span>
            : !usage.available ? (
              <span className="text-muted truncate" title={usage.error || ""}>{unavailable || "unavailable — retrying"}</span>
            ) : wins.map((w) => {
              const pct = Math.max(0, Math.min(100, w.percent));
              return (
                <span key={w.key} className="whitespace-nowrap"
                  title={`${w.label} — ${w.percent}% used${w.reset_seconds > 0 ? `, resets in ${fmtDur(w.reset_seconds)}` : ""}`}>
                  <span className="text-muted">{w.short} </span>
                  <Meter pct={pct} tone={meterTone(pct)} />
                  <span className="text-text"> {w.percent}%</span>
                  {w.reset_seconds > 0 && <span className="text-muted/60"> · {fmtDur(w.reset_seconds)}</span>}
                </span>
              );
            })}
          {usage?.stale && <span className="text-muted/60" title={usage.error || ""}>[cached]</span>}
          <JobProgress cli showIdle className="ml-auto" />
        </div>
      </div>
    );
  }

  return (
    <div className={cls("px-3 py-1.5 bg-panel border-b border-line", className)}>
      <div className="flex items-center gap-x-5 gap-y-1 flex-wrap text-xs">
        <span className="font-semibold flex items-center gap-1.5">
          <Gauge size={14} className="text-brand" /> {codex ? "Codex plan usage" : "Plan usage"}
          {usage?.available && usage.plan && <span className="chip ml-0.5">{usage.plan}</span>}
          {usage?.available && usage.stale && <span className="chip text-muted/70" title={usage.error || "rate-limited — showing last known values"}>cached</span>}
        </span>
        {!usage ? (
          <span className="text-muted">loading…</span>
        ) : !usage.available ? (
          <span className="text-muted truncate" title={usage.error || ""}>
            {unavailable || "usage temporarily unavailable — retrying in the background"}
          </span>
        ) : (
          wins.map((w) => {
            const pct = Math.max(0, Math.min(100, w.percent));
            return (
              <div key={w.key} className="flex items-center gap-2">
                <span className="text-muted whitespace-nowrap">{w.label}</span>
                {/* Shorter and chunkier than it was (112x6 -> 64x10), which is how the console
                    look draws it: at six pixels tall a bar reads as a hairline and its colour
                    barely registers, and 112px of track for a two-digit number was width the
                    row could not spare once there were three of them. */}
                <div className="w-16 h-2.5 rounded-sm bg-panel2 overflow-hidden shrink-0">
                  <div className={cls("h-full transition-all", meterFill(pct))} style={{ width: `${pct}%` }} />
                </div>
                <span className="font-mono text-text">{w.percent}%</span>
                {w.reset_seconds > 0 && <span className="text-muted/60 whitespace-nowrap">· resets {fmtDur(w.reset_seconds)}</span>}
              </div>
            );
          })
        )}
        <JobProgress showIdle className="ml-auto" />
      </div>
    </div>
  );
}
