import { useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, EyeOff, Eye, Layers, Search } from "lucide-react";
import type { EngineProject } from "../../types";
import { cls } from "../ui";
import { EngineChip } from "./EngineChip";

// The games, as the backend ranks them, with the ones in use first. A search narrows the list; a
// right-click hides a project, and a hidden project's models leave the whole window (the parent
// filters the shelf and the Live page by the same list). "Show hidden" brings one back.

/** Windows paths arrive with either slash and either case; compare them as one thing. */
export const normPath = (s: string) => (s || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

interface Props {
  projects: EngineProject[];
  selected: string;
  onSelect: (path: string) => void;
  /** Generations per project, keyed by normPath(path). */
  counts: Record<string, number>;
  /** Projects with a live tab right now, by normPath — fresher than the cached project list. */
  openPaths: Set<string>;
  total: number;
  loading: boolean;
  /** Hidden projects, by normPath. */
  hidden: Set<string>;
  onHide: (path: string, hide: boolean) => void;
}

export function GameRail({ projects, selected, onSelect, counts, openPaths, total, loading, hidden, onHide }: Props) {
  const [showAll, setShowAll] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [q, setQ] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; p: EngineProject } | null>(null);
  const isOpen = (p: EngineProject) => p.open || openPaths.has(normPath(p.path)) || openPaths.has(normPath(p.root));
  const isHidden = (p: EngineProject) => hidden.has(normPath(p.path));
  const match = (p: EngineProject) => !q.trim() || `${p.name} ${p.sub || ""} ${p.root}`.toLowerCase().includes(q.trim().toLowerCase());
  // In use first, then the backend's own order.
  const order = (list: EngineProject[]) => [...list].sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)));
  const games = order(projects.filter((p) => p.game && !isHidden(p) && match(p)));
  const rest = order(projects.filter((p) => !p.game && !isHidden(p) && match(p)));
  const gone = projects.filter((p) => isHidden(p) && match(p));
  const row = (p: EngineProject, dim = false) => (
    <Row key={p.path} name={p.name} sub={p.sub ? `/${p.sub}` : ""} script={p.dev_script} engine={p.engine}
      open={isOpen(p)} count={counts[normPath(p.path)] || 0} dim={dim}
      active={!!selected && normPath(p.path) === normPath(selected)} onClick={() => onSelect(p.path)}
      onContext={(x, y) => setMenu({ x, y, p })} title={`${p.root}\nright-click to hide or show`} />
  );
  return (
    <div className="flex flex-col py-1">
      <div className="px-2 pt-1 pb-1.5">
        <div className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-bg/60 ring-1 ring-line focus-within:ring-brand/50">
          <Search size={12} className="text-muted shrink-0" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="find a project"
            className="bg-transparent outline-none text-[12px] w-full placeholder:text-muted/60" />
        </div>
      </div>
      <div className="px-1.5 space-y-0.5">
        <button onClick={() => onSelect("")}
          className={cls("w-full text-left px-2.5 py-2 rounded-lg flex items-center gap-2 transition-colors hover:bg-panel2",
            !selected && "bg-panel2 ring-1 ring-line")}>
          <Layers size={13} className="text-muted shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] truncate">All projects</span>
            <span className="block text-[10px] text-muted">{total} model{total === 1 ? "" : "s"} and pictures</span>
          </span>
        </button>
        {games.map((p) => row(p))}
        {!games.length && !loading && !q && (
          <div className="px-2.5 py-3 text-xs text-muted leading-relaxed">
            No pinned workspace has a game in it — none has a three.js, PlayCanvas, Babylon, Phaser or Pixi
            build in node_modules, or a dev script.
          </div>
        )}
        {!games.length && !rest.length && q && <div className="px-2.5 py-2 text-xs text-muted">No project matches.</div>}
      </div>
      {rest.length > 0 && (
        <button onClick={() => setShowAll((v) => !v)}
          className="mt-2 mx-1.5 px-2.5 py-1.5 text-[11px] text-muted hover:text-text flex items-center gap-1 rounded-lg hover:bg-panel2">
          {showAll ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {showAll ? "fewer" : "other folders"} · {rest.length}
        </button>
      )}
      {showAll && <div className="px-1.5 space-y-0.5 opacity-75">{rest.map((p) => row(p))}</div>}
      {gone.length > 0 && (
        <button onClick={() => setShowHidden((v) => !v)}
          className="mt-1 mx-1.5 px-2.5 py-1.5 text-[11px] text-muted hover:text-text flex items-center gap-1 rounded-lg hover:bg-panel2">
          {showHidden ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          hidden · {gone.length}
        </button>
      )}
      {showHidden && <div className="px-1.5 space-y-0.5">{gone.map((p) => row(p, true))}</div>}
      {menu && createPortal(
        <>
          <div className="fixed inset-0 z-[1200]" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div className="fixed z-[1210] card p-1 w-56 shadow-card" style={{ left: Math.min(menu.x, window.innerWidth - 230), top: Math.min(menu.y, window.innerHeight - 90) }}>
            <div className="px-2 py-1 text-[10px] text-muted/70 truncate border-b border-line mb-1">{menu.p.name}</div>
            {isHidden(menu.p) ? (
              <button className="w-full text-left px-2 py-1.5 rounded text-xs flex items-center gap-2 hover:bg-panel2"
                onClick={() => { onHide(menu.p.path, false); setMenu(null); }}>
                <Eye size={13} /> Show this project again
              </button>
            ) : (
              <button className="w-full text-left px-2 py-1.5 rounded text-xs flex items-center gap-2 hover:bg-panel2"
                onClick={() => { onHide(menu.p.path, true); setMenu(null); }}>
                <EyeOff size={13} /> Hide this project and its models
              </button>
            )}
          </div>
        </>,
        document.body,
      )}
    </div>
  );
}

function Row({ name, sub, script, engine, open, count, active, onClick, onContext, title, dim }: {
  name: string; sub: string; script: string; engine: string; open: boolean; count: number;
  active: boolean; onClick: () => void; onContext: (x: number, y: number) => void; title: string; dim?: boolean;
}) {
  return (
    <button onClick={onClick} title={title}
      onContextMenu={(e) => { e.preventDefault(); onContext(e.clientX, e.clientY); }}
      className={cls("w-full text-left px-2.5 py-2 rounded-lg flex items-center gap-2 transition-colors hover:bg-panel2",
        active && "bg-panel2 ring-1 ring-line", dim && "opacity-50")}>
      <span className="relative flex h-1.5 w-1.5 shrink-0" title={open ? "in use now" : ""}>
        {open && <span className="absolute inline-flex h-full w-full rounded-full bg-ok opacity-70 animate-ping" />}
        <span className={cls("relative inline-flex h-1.5 w-1.5 rounded-full", open ? "bg-ok" : "bg-line")} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] truncate">{name}</span>
        <span className="block text-[10px] text-muted truncate font-mono">
          {sub}{sub && script ? " · " : ""}{script ? `npm run ${script}` : ""}{!sub && !script ? " " : ""}
        </span>
      </span>
      <span className="flex flex-col items-end gap-0.5 shrink-0">
        <EngineChip kind={engine} size="xs" />
        {count > 0 && <span className="text-[10px] font-mono text-muted">{count}</span>}
      </span>
    </button>
  );
}
