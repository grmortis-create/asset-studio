import React from "react";

export function cls(...xs: (string | false | null | undefined)[]) {
  return xs.filter(Boolean).join(" ");
}

// The composer's Claude send settings are saved per-agent (`cc-model-claude`, `cc-effort-claude`,
// `cc-mode-claude`). Every reader OUTSIDE the composer must use this — the un-suffixed legacy keys
// (`cc-effort` …) stopped being written when settings went per-agent, so they hold stale values
// (a leftover "max" once made the top badge — and worse, rewinds — use max while the composer said high).
export function ccClaudePref(kind: "model" | "effort" | "mode", fallback: string): string {
  if (typeof localStorage === "undefined") return fallback;
  return localStorage.getItem(`cc-${kind}-claude`) ?? localStorage.getItem(`cc-${kind}`) ?? fallback;
}

// Poll only while the window is actually visible. Every UI poll must go through this (or guard
// itself with document.hidden): when the app is minimized / in the tray, a dozen interval loops
// otherwise keep hammering the backend forever — pure waste, felt as CPU while gaming. Skipped
// ticks don't queue; on refocus it fires once immediately so the UI catches up instantly.
// Returns a cleanup fn, so it drops into useEffect as `return pollWhileVisible(load, 5000)`.
export function pollWhileVisible(fn: () => void, ms: number, opts?: { immediate?: boolean }): () => void {
  if (opts?.immediate !== false) fn();
  const iv = window.setInterval(() => { if (!document.hidden) fn(); }, ms);
  const onVis = () => { if (!document.hidden) fn(); };
  document.addEventListener("visibilitychange", onVis);
  return () => { window.clearInterval(iv); document.removeEventListener("visibilitychange", onVis); };
}

export function humanBytes(n?: number | null): string {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  let f = n,
    i = 0;
  while (f >= 1024 && i < u.length - 1) {
    f /= 1024;
    i++;
  }
  return `${i === 0 ? f.toFixed(0) : f.toFixed(1)} ${u[i]}`;
}

export function fmtCost(c?: number | null): string {
  if (!c) return "free";
  return `$${c.toFixed(c < 0.01 ? 4 : 2)}`;
}

export function fmtEta(s?: number | null): string {
  if (s == null || s <= 0) return "—";
  if (s < 60) return `${Math.ceil(s)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.ceil(s % 60)}s`;
}

export function timeAgo(ts: number): string {
  const d = Date.now() / 1000 - ts;
  if (d < 60) return `${Math.floor(d)}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}

export const STATUS_COLOR: Record<string, string> = {
  queued: "text-muted",
  running: "text-brand",
  succeeded: "text-ok",
  failed: "text-danger",
  canceled: "text-warn",
};

export function Section({
  title,
  desc,
  children,
  right,
}: {
  title: string;
  desc?: string;
  children?: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <div className="card p-4">
      <div className="flex items-start justify-between mb-3">
        <div>
          <h3 className="font-semibold">{title}</h3>
          {desc && <p className="text-xs text-muted mt-0.5">{desc}</p>}
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <span
      className="inline-block animate-spin rounded-full border-2 border-line border-t-brand"
      style={{ width: size, height: size }}
    />
  );
}

export function Bar({ value, className }: { value: number; className?: string }) {
  return (
    <div className={cls("h-2 rounded-full bg-panel2 overflow-hidden", className)}>
      <div
        className="h-full bg-brand-600 transition-all duration-300"
        style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }}
      />
    </div>
  );
}

export function Empty({ icon, label }: { icon?: React.ReactNode; label: string }) {
  return (
    <div className="flex flex-col items-center justify-center text-muted py-12 gap-2">
      {icon}
      <span className="text-sm">{label}</span>
    </div>
  );
}
