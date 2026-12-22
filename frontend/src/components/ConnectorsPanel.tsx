import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Cpu, FileText, HardDrive, Loader2, Mail, Plug, Plus, Presentation, RefreshCw, Search, Table2, Trash2, Video, X } from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import type { McpServerRow } from "../types";
import { checkConnectors, closeConnectors, connectorState, connectorTitle, loadConnectors, switchConnector, toServerJson, useConnectors } from "./connectors";
import { cls } from "./ui";

/** Every connector of one project: does it work, what can it do, and does this project use it.
 *  Opened by /mcp, by the plug in the message box and by the plug in the icon bar. */
export function ConnectorsHost() {
  const open = useConnectors((s) => s.open);
  return open ? <ConnectorsPanel key={open.id} id={open.id} name={open.name} /> : null;
}

type Entry = { name: string; enabled: boolean; type: string };
type Bridge = { connectors?: (action: string, value?: string) => Promise<Entry[]> };
const bridge = () => (window as Window & { studioBridge?: Bridge }).studioBridge?.connectors;

const DOT = { ok: "bg-ok", warn: "bg-warn", bad: "bg-danger", quiet: "bg-muted/50" };
const GROUPS: [string, string][] = [["claudeai", "From your Claude account"], ["pc", "On this PC"], ["studio", "Added in the Studio"]];

function iconOf(name: string) {
  const n = name.toLowerCase();
  return /mail/.test(n) ? Mail : /sheet/.test(n) ? Table2 : /slide/.test(n) ? Presentation : /drive/.test(n) ? HardDrive
    : /doc/.test(n) ? FileText : /vid|flow/.test(n) ? Video : /studio|blender/.test(n) ? Cpu : Plug;
}

function Toggle({ on, busy, label, onClick }: { on: boolean; busy?: boolean; label: string; onClick: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} disabled={busy} onClick={onClick}
      className={cls("flex items-center h-5 w-9 rounded-full transition-colors px-0.5 shrink-0 disabled:opacity-60",
        on ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
      <span className="h-4 w-4 rounded-full bg-white shadow" />
    </button>
  );
}

function ConnectorsPanel({ id, name }: { id: string; name: string }) {
  const data = useConnectors((s) => s.by[id]);
  const checking = useConnectors((s) => s.checking);
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState("");
  const [busy, setBusy] = useState("");
  const [adding, setAdding] = useState(false);
  // Added here earlier and switched off for every project: Claude never sees those, so only the app knows.
  const [asleep, setAsleep] = useState<Entry[]>([]);
  const manage = async (action: string, value?: string) => {
    try { setAsleep(((await bridge()?.(action, value)) || []).filter((e) => !e.enabled)); }
    catch (e) { useStore.getState().toast((e as Error).message, "warn"); }
    if (action !== "list") void loadConnectors(id);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void manage("list"); }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") closeConnectors(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  const rows = data?.rows;
  const hits = rows?.filter((r) => connectorTitle(r.name).toLowerCase().includes(query.trim().toLowerCase()));
  const on = rows?.filter((r) => r.on).length || 0;
  const flip = async (r: McpServerRow) => { setBusy(r.name); await switchConnector(id, r.name, !r.on); setBusy(""); };

  return createPortal(
    <div className="fixed inset-0 z-[150] grid place-items-center bg-black/60" onMouseDown={(e) => { if (e.target === e.currentTarget) closeConnectors(); }}>
      <div role="dialog" aria-label="Connectors" className="card w-[560px] max-w-[94vw] max-h-[86vh] flex flex-col text-sm shadow-card">
        <div className="flex items-center gap-2 px-4 pt-3.5 pb-2.5">
          <Plug size={16} className="text-brand shrink-0" />
          <div className="min-w-0">
            <div className="font-semibold truncate">Connectors{name ? ` in ${name}` : ""}</div>
            <div className="text-[11px] text-muted">{!rows ? "Reading…" : `${on} of ${rows.length} on in this project`}</div>
          </div>
          <button type="button" className="ml-auto flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-muted hover:text-text hover:bg-panel2 disabled:opacity-60"
            disabled={checking} title="Connect to each one and read its tools. Uses no tokens." onClick={() => void checkConnectors(id)}>
            <RefreshCw size={13} className={cls(checking && "animate-spin")} />{checking ? "Checking…" : "Check"}</button>
          <button type="button" title="Close" className="p-1 rounded text-muted hover:text-text" onClick={closeConnectors}><X size={16} /></button>
        </div>
        {(rows?.length || 0) > 6 && (
          <div className="px-4 pb-2 relative">
            <Search size={13} className="absolute left-6 top-[9px] text-muted/60 pointer-events-none" />
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a connector" className="input !py-1.5 !pl-7 text-xs" />
          </div>
        )}
        <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-2">
          {data?.error && <p className="mx-2 my-1 text-xs text-warn break-words">{data.error}</p>}
          {rows && !hits?.length && <p className="px-2 py-3 text-xs text-muted">{rows.length ? `Nothing matches “${query}”.` : "No connectors yet. Add the first one below."}</p>}
          {GROUPS.map(([source, title]) => {
            const mine = hits?.filter((r) => (r.source || "pc") === source) || [];
            return !!mine.length && (
              <section key={source} aria-label={title}>
                <h3 className="px-2 pt-2.5 pb-1 text-[11px] text-muted">{title}</h3>
                {mine.map((r) => (
                  <ConnectorRow key={r.name} r={r} open={shown === r.name} busy={busy === r.name}
                    onOpen={() => setShown((s) => s === r.name ? "" : r.name)} onFlip={() => void flip(r)}
                    onRemove={() => void manage("remove", r.name)} />
                ))}
              </section>
            );
          })}
          {!query && !!asleep.length && (
            <section aria-label="Off in every project">
              <h3 className="px-2 pt-2.5 pb-1 text-[11px] text-muted">Added in the Studio, off in every project</h3>
              {asleep.map((e) => (
                <div key={e.name} className="flex items-center gap-2.5 px-2 py-1.5">
                  <Tile name={e.name} on={false} />
                  <span className="min-w-0 flex-1 truncate text-muted">{e.name}</span>
                  <button type="button" className="text-xs text-muted hover:text-danger" onClick={() => void manage("remove", e.name)}>Remove</button>
                  <button type="button" className="text-xs text-brand hover:underline" onClick={() => void manage("toggle", e.name)}>Turn on</button>
                </div>
              ))}
            </section>
          )}
          {!query && !!data?.builtIn.length && (
            <section aria-label="Part of the Studio">
              <h3 className="px-2 pt-2.5 pb-1 text-[11px] text-muted">Part of the Studio, for every project</h3>
              {data.builtIn.map((r) => (
                <div key={r.name} className="flex items-center gap-2.5 px-2 py-1.5">
                  <Tile name={r.name} on={r.on} />
                  <span className="min-w-0 flex-1 truncate">{r.name === "studio" ? "Studio tools" : connectorTitle(r.name)}</span>
                  <button type="button" className="text-xs text-muted hover:text-text underline decoration-line underline-offset-2"
                    onClick={() => { closeConnectors(); useStore.getState().setTab("settings"); }}>{r.on ? "On" : "Off"}, change in Settings</button>
                </div>
              ))}
            </section>
          )}
        </div>
        <div className="border-t border-line px-4 py-2.5">
          {adding ? <AddConnector onDone={() => { setAdding(false); void checkConnectors(id); }} onCancel={() => setAdding(false)} /> : (
            <div className="flex items-center gap-3">
              <p className="text-[11px] leading-snug text-muted min-w-0 flex-1">
                A switch counts from your next message. It is for Claude and the engines that run on Claude Code. Codex always gets the ones on this PC.</p>
              <button type="button" className="btn !py-1.5 !px-2.5 text-xs shrink-0" onClick={() => setAdding(true)}><Plus size={13} />Add</button>
            </div>
          )}
        </div>
      </div>
    </div>, document.body);
}

function Tile({ name, on }: { name: string; on: boolean }) {
  const Icon = iconOf(name);
  return <span className={cls("grid place-items-center h-8 w-8 rounded-lg shrink-0 bg-panel2 border border-line", on ? "text-text" : "text-muted/60")}><Icon size={15} /></span>;
}

function ConnectorRow({ r, open, busy, onOpen, onFlip, onRemove }: {
  r: McpServerRow; open: boolean; busy: boolean; onOpen: () => void; onFlip: () => void; onRemove: () => void;
}) {
  const st = connectorState(r);
  const title = connectorTitle(r.name);
  const bad = r.status === "needs-auth" || r.status === "missing" || r.status === "failed";
  return (
    <div className={cls("rounded-lg", open && "bg-panel2/60")}>
      <div className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-panel2/60">
        <button type="button" aria-expanded={open} onClick={onOpen} className="flex items-center gap-2.5 min-w-0 flex-1 text-left">
          <Tile name={r.name} on={r.on} />
          <span className="min-w-0">
            <span className={cls("block truncate", r.on ? "font-medium" : "text-muted")}>{title}</span>
            <span className="flex items-center gap-1.5 text-[11px] text-muted">
              <span className={cls("h-1.5 w-1.5 rounded-full shrink-0", DOT[st.tone])} />{st.text}</span>
          </span>
          <ChevronRight size={14} className={cls("ml-auto shrink-0 text-muted/60 transition-transform", open && "rotate-90")} />
        </button>
        {busy ? <span className="w-9 grid place-items-center"><Loader2 size={14} className="animate-spin text-muted" /></span>
          : <Toggle on={r.on} label={`${r.on ? "Turn off" : "Turn on"} ${title} in this project`} onClick={onFlip} />}
      </div>
      {open && (
        <div className="px-3 pb-3 pl-[52px] text-xs space-y-2">
          {r.error && <p className="text-danger break-words">{r.error}</p>}
          {bad && (r.source === "claudeai"
            ? <button type="button" className="btn !py-1 !px-2 text-xs" onClick={() => {
                void api.wsOpenUrl("https://claude.ai/settings/connectors").catch((e) => useStore.getState().toast(e.message, "danger"));
              }}>Connect it on claude.ai</button>
            : r.status === "needs-auth" && <p className="text-muted">Open this chat in a terminal and type <code className="font-mono text-text">/mcp</code> to sign in.</p>)}
          {r.tools?.length ? (
            <div className="flex flex-wrap gap-1 max-h-40 overflow-y-auto">
              {r.tools.map((t) => <span key={t} className="rounded-md bg-panel border border-line px-1.5 py-0.5 font-mono text-[11px] text-muted">{t}</span>)}
            </div>
          ) : !bad && <p className="text-muted">Press Check to read its tools.</p>}
          {r.source === "studio" && bridge() && (
            <button type="button" className="flex items-center gap-1 text-muted hover:text-danger" onClick={onRemove}><Trash2 size={12} />Remove from the Studio</button>
          )}
        </div>
      )}
    </div>
  );
}

function AddConnector({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const install = bridge();
  if (!install)
    return <div className="flex items-center gap-3 text-xs"><p className="flex-1 text-muted">Open the Studio desktop app to add a connector.</p>
      <button type="button" className="btn !py-1.5 !px-2.5 text-xs" onClick={onCancel}>Back</button></div>;
  return (
    <div className="space-y-2">
      <label className="block text-xs">Paste a web address, a command, a <code className="font-mono">claude mcp add</code> line or JSON
        <textarea autoFocus spellCheck={false} rows={3} className="input mt-1.5 text-xs font-mono" value={draft}
          placeholder={"https://mcp.example.com/mcp\nnpx -y @modelcontextprotocol/server-github"} onChange={(e) => { setDraft(e.target.value); setError(""); }} /></label>
      {error && <p className="text-danger text-xs break-words">{error}</p>}
      <div className="flex items-center gap-2">
        <p className="text-[11px] leading-snug text-muted flex-1">It starts on in every project. Only add servers you trust. Keys are stored on this PC in plain text.</p>
        <button type="button" className="btn-ghost !py-1.5 !px-2.5 text-xs" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn-primary !py-1.5 !px-2.5 text-xs" disabled={busy || !draft.trim()} onClick={async () => {
          setBusy(true); setError("");
          try { await install("install", toServerJson(draft)); onDone(); }
          catch (e) { setError((e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, "")); }
          setBusy(false);
        }}>Add connector</button>
      </div>
    </div>
  );
}
