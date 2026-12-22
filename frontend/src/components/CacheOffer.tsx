import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import type { CacheDue } from "../types";
import { cls } from "./ui";

const kTokens = (n: number) => `${Math.round(n / 1000)}k`;
const nameOf = (id: string) => id.split("-").filter(Boolean).pop() || id;

/** What the card and the desktop notice say about one chat. */
export const cacheOfferText = (c: CacheDue, name: string) =>
  `${name}: this chat holds ${kTokens(c.tokens)} tokens. In ${Math.max(1, Math.round(c.left_s / 60))} minutes its cache expires, and your next message sends all of it again.`;

/** Chats you said Ignore to, each until its cache is gone. The next pause may ask again. */
const IGNORED = "cache-offer-ignored";
function ignored(): Record<string, number> {
  try {
    const all = JSON.parse(localStorage.getItem(IGNORED) || "{}") as Record<string, number>;
    return Object.fromEntries(Object.entries(all).filter(([, until]) => until > Date.now()));
  } catch { return {}; }
}

type Bridge = { notify?: (title: string, body: string) => Promise<unknown> };

/** A big idle chat is cheap to compact until its cache expires, one hour after its last turn
 *  (backend cache_guard.py). It sits in the top bar, so it covers nothing. Offered once per pause; nothing happens unless you click, or unless
 *  "Compact idle chats by itself" is on in Settings. */
export default function CacheOffer() {
  const [due, setDue] = useState<CacheDue[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const told = useRef(new Set<string>());
  const toast = useStore((s) => s.toast);

  useEffect(() => {
    let alive = true, asking = false;
    // Not pollWhileVisible: you are away when this matters, so the window is often hidden.
    const look = async () => {
      if (asking) return;
      asking = true;
      try {
        const r = await api.cacheDue();
        if (!alive) return;
        const skip = ignored();
        const rows = r.auto ? [] : (r.due || []).filter((d) => !(d.project_id in skip)).sort((a, b) => a.left_s - b.left_s);
        for (const id of told.current) if (!rows.some((d) => d.project_id === id)) told.current.delete(id);
        const fresh = rows.filter((d) => !told.current.has(d.project_id));
        let map: Record<string, string> = {};
        if (fresh.length) {
          try { map = Object.fromEntries(((await api.mission()).projects || []).map((p) => [p.id, p.name])); } catch { /* the folder id will do */ }
          if (!alive) return;
          setNames((old) => ({ ...old, ...map }));
        }
        setDue(rows);
        const bridge = (window as unknown as { studioBridge?: Bridge }).studioBridge;
        for (const d of fresh) {
          told.current.add(d.project_id);
          if (document.hasFocus() || !bridge?.notify) continue;
          if ((await api.settings().catch(() => null))?.notify_turn_end === false) continue;
          bridge.notify("Asset Studio — compact to save tokens", cacheOfferText(d, map[d.project_id] || nameOf(d.project_id))).catch(() => {});
        }
      } catch { /* backend restarting */ } finally { asking = false; }
    };
    void look();
    const iv = window.setInterval(look, 60_000);
    return () => { alive = false; window.clearInterval(iv); };
  }, []);

  const ignore = (d: CacheDue) => {
    const next = { ...ignored(), [d.project_id]: Date.now() + d.left_s * 1000 };
    try { localStorage.setItem(IGNORED, JSON.stringify(next)); } catch { /* only this window then */ }
    setDue((rows) => rows.filter((r) => r.project_id !== d.project_id));
    setOpen(false);
  };
  async function compact(d: CacheDue, always: boolean) {
    setBusy(true);
    try {
      if (always) await api.updateSettings({ cc_auto_compact_idle: true });
      const r = await api.cacheCompact(d.project_id);
      toast(r.ok ? "Compacting the chat…" : r.error || "Could not compact the chat.", r.ok ? "ok" : "warn");
    } catch (e) { toast((e as Error).message, "danger"); }
    setBusy(false); ignore(d);
  }

  const d = due[0];
  if (!d) return null;
  const name = names[d.project_id] || nameOf(d.project_id);
  const left = Math.max(1, Math.round(d.left_s / 60));
  const tone = left <= 5 ? "text-danger" : "text-warn";
  return (
    <div className="relative shrink-0 ml-2" role="status" data-cache-offer={d.project_id}>
      <div className="h-8 flex items-center gap-2 pl-1 pr-1 rounded-full border border-line bg-bg animate-in">
        <button className="flex items-center gap-2 min-w-0 rounded-full pr-1 hover:text-text" aria-expanded={open}
          onClick={() => setOpen(!open)} title={cacheOfferText(d, name)}>
          <span className={cls("relative grid place-items-center w-6 h-6 shrink-0", tone)}>
            <svg viewBox="0 0 28 28" className="absolute inset-0 -rotate-90" aria-hidden="true">
              <circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" opacity=".2" strokeWidth="2.5" />
              <circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
                pathLength="100" strokeDasharray={`${Math.min(100, (left / 18) * 100)} 100`} />
            </svg>
            <b className="text-[10px] tabular-nums">{left}</b>
          </span>
          <span className="text-xs truncate max-w-[9rem]">{name}</span>
          <span className="hidden lg:inline text-xs text-muted tabular-nums">{kTokens(d.tokens)} tokens</span>
          {due.length > 1 && <span className="text-[10px] text-muted">+{due.length - 1}</span>}
        </button>
        <button className="h-6 px-2.5 rounded-full text-xs font-medium bg-brand-600 hover:bg-brand-700 text-white inline-flex items-center gap-1 disabled:opacity-50"
          disabled={busy} onClick={() => void compact(d, false)}>
          {busy && <Loader2 size={11} className="animate-spin" />}Compact</button>
        <button className="h-6 px-2 rounded-full text-xs text-muted hover:text-text hover:bg-panel2 disabled:opacity-50"
          disabled={busy} onClick={() => ignore(d)} title="Hide this until the chat's next pause">Ignore</button>
      </div>
      {open && <>
        <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
        <div className="absolute top-full right-0 mt-2 z-50 card p-3 w-72 text-xs leading-relaxed">
          <p>{cacheOfferText(d, name)}</p>
          <p className="text-muted mt-1.5">Compact replaces the chat with a summary now, while that is cheap. A summary loses detail.</p>
          <button className="mt-2.5 text-brand hover:underline disabled:opacity-50" disabled={busy}
            title="Change it in Settings, under What every agent is told." onClick={() => void compact(d, true)}>
            Always compact big idle chats by itself</button>
        </div>
      </>}
    </div>
  );
}
