import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Check, Clock, Copy, FolderOpen, Globe, Loader2, Pin, Power, RefreshCw, Server, Terminal } from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import type { DevServer } from "../types";
import { cls, pollWhileVisible } from "./ui";

/** Every local dev server on the PC, on the Dashboard.
 *
 *  WHY: on 2026-11-22 the RAM was at 24 of 31 GB and 22 servers were running, some for a month —
 *  a Vite on 5179 since 21 October. Task Manager shows each one as "Node.js JavaScript Runtime",
 *  with no folder and no port. This lists what each serves, from where, on which port, since
 *  when and with how much memory, and ends one (and its launchers) with two clicks. */

const KIND_TONE: Record<string, string> = {
  "Vite": "text-accent bg-accent/10 border-accent/30",
  "Vite preview": "text-accent bg-accent/5 border-accent/20",
  "Next": "text-text bg-panel2 border-line",
  "Wrangler": "text-warn bg-warn/10 border-warn/30",
  "Workerd": "text-warn bg-warn/5 border-warn/20",
  "Node server": "text-ok bg-ok/10 border-ok/30",
  "Static files": "text-muted bg-panel2 border-line",
  "Python app": "text-brand bg-brand/10 border-brand/30",
  "Studio": "text-brand bg-brand/15 border-brand/40",
};

const OLD_S = 7 * 86400;

function age(s: number): string {
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

function mem(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}

async function openFolder(folder: string) {
  const bridge = (window as any).studioBridge;
  if (bridge?.openPath && /^[A-Za-z]:[\\/]/.test(folder)) {
    try {
      const r = await bridge.openPath(folder.replace(/\//g, "\\"), false);
      if (r && r.ok) return;
    } catch { /* fall through to the backend */ }
  }
  await api.wsOpen(folder);
}

type Sort = "memory" | "age" | "port";

/** A server you keep: never in the bulk stop. Kept by folder and port, so it survives a restart
 *  of that server (a new PID) and of the Studio. */
const KEEP_KEY = "dev-servers-keep";
const keepId = (r: DevServer) => `${r.folder.toLowerCase()}|${r.port}`;
function readKeep(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(KEEP_KEY) || "[]")); } catch { return new Set(); }
}

export default function DevServers() {
  const toast = useStore((s) => s.toast);
  const [rows, setRows] = useState<DevServer[] | null>(null);
  const [err, setErr] = useState("");
  const [sort, setSort] = useState<Sort>("memory");
  const [onlyOld, setOnlyOld] = useState(false);
  const [arm, setArm] = useState<number | "old" | null>(null);     // a stop needs a second click
  const [busy, setBusy] = useState<Set<number>>(new Set());
  const [open, setOpen] = useState<number | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  const [keep, setKeep] = useState<Set<string>>(readKeep);
  const toggleKeep = (r: DevServer) => setKeep((k) => {
    const n = new Set(k);
    if (n.has(keepId(r))) n.delete(keepId(r)); else n.add(keepId(r));
    try { localStorage.setItem(KEEP_KEY, JSON.stringify([...n])); } catch { /* private mode */ }
    return n;
  });

  const load = () => api.devServers()
    .then((r) => { setRows(r.servers); setErr(""); })
    .catch((e) => setErr(/404/.test(e?.message || "") ? "Restart the backend to show the dev servers." : "Not available."));
  useEffect(() => pollWhileVisible(load, 8000), []);
  useEffect(() => {
    if (arm === null) return;
    const t = window.setTimeout(() => setArm(null), 4000);
    return () => window.clearTimeout(t);
  }, [arm]);

  const list = useMemo(() => {
    const all = (rows || []).filter((r) => !onlyOld || (r.age_s > OLD_S && !r.studio));
    const by = {
      memory: (a: DevServer, b: DevServer) => b.mem_mb - a.mem_mb,
      age: (a: DevServer, b: DevServer) => b.age_s - a.age_s,
      port: (a: DevServer, b: DevServer) => a.port - b.port,
    }[sort];
    return [...all].sort((a, b) => Number(b.studio) - Number(a.studio) || by(a, b));
  }, [rows, sort, onlyOld]);

  const others = (rows || []).filter((r) => !r.studio);
  const totalMb = others.reduce((n, r) => n + r.mem_mb, 0);
  const old = others.filter((r) => r.age_s > OLD_S && !keep.has(keepId(r)));
  const oldMb = old.reduce((n, r) => n + r.mem_mb, 0);

  async function stop(rs: DevServer[]) {
    setArm(null);
    setBusy((b) => new Set([...b, ...rs.map((r) => r.pid)]));
    let freed = 0, ended = 0;
    for (const r of rs) {
      try {
        const res = await api.stopDevServer(r.pid);
        if (res.ok) { ended += 1; freed += res.freed_mb || 0; }
        else toast(`${r.project}: ${res.error || "not stopped"}`, "danger");
      } catch (e: any) {
        toast(`${r.project}: ${e.message}`, "danger");
      }
    }
    if (ended) toast(rs.length === 1 ? `Stopped ${rs[0].project} :${rs[0].port} · ${mem(freed)} freed`
                                     : `Stopped ${ended} servers · ${mem(freed)} freed`, "ok");
    await load();
    setBusy(new Set());
  }

  return (
    <div className="card overflow-hidden">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-line bg-gradient-to-r from-panel2/70 to-transparent">
        <span className="rounded-lg bg-ok/10 text-ok p-2"><Server size={18} /></span>
        <div className="min-w-0">
          <div className="font-semibold leading-tight">Dev servers</div>
          <div className="text-[11px] text-muted">
            {rows === null ? (err || "Looking for servers…")
              : `${others.length} running on this PC · ${mem(totalMb)} memory`}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {old.length > 0 && (
            <button
              className={cls("btn text-xs py-1 px-2.5", arm === "old" ? "bg-danger/20 border-danger/50 text-danger"
                                                                    : "hover:border-danger/40")}
              title={`Stop the ${old.length} servers that started more than 7 days ago. Pinned servers are kept.`}
              disabled={busy.size > 0}
              onClick={() => (arm === "old" ? stop(old) : setArm("old"))}
            >
              <Power size={12} />
              {arm === "old" ? `Click again to stop ${old.length}` : `Stop ${old.length} older than 7 d · ${mem(oldMb)}`}
            </button>
          )}
          <div className="flex rounded-lg border border-line bg-panel2 p-0.5 text-[11px]">
            {(["memory", "age", "port"] as Sort[]).map((s) => (
              <button key={s} onClick={() => setSort(s)}
                className={cls("px-2 py-0.5 rounded-md capitalize", sort === s ? "bg-panel text-text shadow" : "text-muted hover:text-text")}>
                {s}
              </button>
            ))}
          </div>
          <button
            className={cls("chip cursor-pointer", onlyOld && "text-warn border-warn/40")}
            onClick={() => setOnlyOld((v) => !v)}
            title="Show only the servers older than 7 days"
          >
            <Clock size={11} /> old only
          </button>
          <button className="btn-ghost text-xs p-1.5" title="Refresh" onClick={load}><RefreshCw size={13} /></button>
        </div>
      </div>

      {/* Rows */}
      {rows === null ? (
        <div className="p-6 text-center text-sm text-muted">{err || "…"}</div>
      ) : list.length === 0 ? (
        <div className="p-6 text-center text-sm text-muted">{onlyOld ? "No server is older than 7 days." : "No dev server is running."}</div>
      ) : (
        <div className="divide-y divide-line/70 max-h-[520px] overflow-y-auto">
          {list.map((r) => {
            const isOld = r.age_s > OLD_S && !r.studio;
            const kept = keep.has(keepId(r));
            const heavy = r.mem_mb >= 1024;
            const gone = busy.has(r.pid);
            return (
              <div key={r.pid} className={cls("group px-4 py-2.5 transition-colors hover:bg-panel2/50", gone && "opacity-40",
                                             r.studio && "bg-brand/[0.04]")}>
                <div className="flex items-center gap-3">
                  {/* Port: the thing you type in the browser */}
                  {r.url ? (
                    <a href={r.url} target="_blank" rel="noreferrer" title={`Open ${r.url}`}
                      className="shrink-0 w-[68px] text-center font-mono text-sm font-semibold rounded-lg border border-line bg-panel2 py-1 hover:border-brand hover:text-brand transition-colors">
                      :{r.port}
                    </a>
                  ) : <span className="shrink-0 w-[68px]" />}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-medium truncate" title={r.project}>{r.project}</span>
                      <span className={cls("shrink-0 text-[10px] px-1.5 py-[1px] rounded-md border font-medium", KIND_TONE[r.kind] || KIND_TONE["Static files"])}>
                        {r.kind}
                      </span>
                      {r.detail && <span className="shrink-0 text-[11px] text-muted truncate hidden md:inline">{r.detail}</span>}
                      {r.studio && <span className="shrink-0 text-[10px] text-brand">this app</span>}
                      {r.started_by_studio && <span className="shrink-0 text-[10px] text-brand/80">started by the Studio</span>}
                      {r.public && <span className="shrink-0 inline-flex items-center gap-0.5 text-[10px] text-warn" title="Listens on every network address, not only this PC"><Globe size={10} /> network</span>}
                    </div>
                    <button onClick={() => openFolder(r.folder).catch((e) => toast(e.message, "danger"))}
                      className="flex items-center gap-1 text-[11px] text-muted hover:text-text truncate max-w-full" title={`Open ${r.folder}`}>
                      <FolderOpen size={11} className="shrink-0" /> <span className="truncate">{r.folder_short}</span>
                    </button>
                  </div>

                  <div className="shrink-0 hidden sm:flex items-center gap-4 text-xs tabular-nums">
                    <span className={cls("inline-flex items-center gap-1 w-[58px] justify-end", isOld ? "text-warn" : "text-muted")}
                      title={`Started ${new Date(r.started * 1000).toLocaleString()}`}>
                      <Clock size={11} /> {age(r.age_s)}
                    </span>
                    <span className={cls("w-[62px] text-right", heavy ? "text-text font-medium" : "text-muted")}
                      title={`${r.procs} process${r.procs === 1 ? "" : "es"}, committed memory`}>
                      {mem(r.mem_mb)}
                    </span>
                  </div>

                  <div className="shrink-0 flex items-center gap-0.5">
                    <button className="btn-ghost p-1.5" title="Show the command" onClick={() => setOpen(open === r.pid ? null : r.pid)}>
                      <Terminal size={13} />
                    </button>
                    {r.url && (
                      <a className="btn-ghost p-1.5" href={r.url} target="_blank" rel="noreferrer" title="Open in the browser">
                        <ArrowUpRight size={13} />
                      </a>
                    )}
                    {!r.studio && (
                      <button className={cls("btn-ghost p-1.5", kept ? "text-brand" : "text-muted/50 hover:text-text")}
                        title={kept ? "Kept: never in the bulk stop. Click to unpin." : "Keep this server: never in the bulk stop"}
                        onClick={() => toggleKeep(r)}>
                        <Pin size={13} className={cls(kept && "fill-current")} />
                      </button>
                    )}
                    {r.studio ? (
                      <span className="w-[60px]" />
                    ) : (
                      // The first click arms it and SAYS so: an armed button that only changed
                      // colour read as "nothing happened" (2026-11-22, the resize server).
                      <button
                        className={cls("btn-ghost transition-colors",
                          arm === r.pid ? "text-white bg-danger hover:bg-danger/90 px-2 py-1 text-[11px] font-semibold"
                            : gone ? "p-1.5 text-muted" : "p-1.5 text-muted hover:text-danger")}
                        title={arm === r.pid ? "Click again to stop it" : `Stop ${r.project} (PID ${r.pid}, ${r.procs} process${r.procs === 1 ? "" : "es"})`}
                        disabled={gone}
                        onClick={() => (arm === r.pid ? stop([r]) : setArm(r.pid))}
                      >
                        {gone ? <Loader2 size={13} className="animate-spin" />
                          : arm === r.pid ? <><Power size={12} /> Stop?</> : <Power size={13} />}
                      </button>
                    )}
                  </div>
                </div>

                {open === r.pid && (
                  <div className="mt-2 ml-[80px] rounded-lg bg-bg border border-line p-2 text-[11px] font-mono text-muted space-y-1">
                    <div className="flex items-start gap-2">
                      <span className="break-all flex-1 text-text/80">{r.command}</span>
                      <button className="btn-ghost p-1 shrink-0" title="Copy"
                        onClick={() => { navigator.clipboard?.writeText(r.command); setCopied(r.pid); window.setTimeout(() => setCopied(null), 1200); }}>
                        {copied === r.pid ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                      </button>
                    </div>
                    <div>PID {r.pid}{r.server_pid !== r.pid ? ` → ${r.server_pid}` : ""} · ports {r.ports.join(", ")} · {r.folder}</div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
