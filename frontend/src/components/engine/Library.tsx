import { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Code2, ExternalLink, FolderOpen, Image as ImageIcon, Loader2, RefreshCw, Search, Table2, X } from "lucide-react";
import { api } from "../../api/client";
import type { EngineProject, LibraryAsset } from "../../types";
import { cls } from "../ui";
import { EngineChip } from "./EngineChip";
import ModelViewer from "../ModelViewer";
import { SUBJECT_ORDER } from "./HistoryStrip";

// What a game already HAS — its dinos, its brainrots, its hammers, its GLBs, its textures — on
// the same shelves the history uses. The history is what the forge made; this is what is in the
// project, whether or not the forge ever drew it. Four kinds: a builder in code, one entry of a
// spec table (where a game keeps its fifteen species), a model file, an image.

const TYPE_LABEL: Record<string, string> = { spec: "Specs", code: "Builders", model: "Models", image: "Images" };
const TYPE_HINT: Record<string, string> = {
  spec: "One entry of a spec table in the code — a species, a hammer, an enemy. The builder next to it turns the entry into a thing.",
  code: "An exported function or class that builds something visual.",
  model: "A model file: glb, gltf, fbx, obj, stl, ply.",
  image: "An image or texture, outside screenshot folders.",
};
const fmtSize = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n} B`;

function Chip({ on, label, count, onClick, title }: { on: boolean; label: string; count?: number; onClick: () => void; title?: string }) {
  return (
    <button onClick={onClick} title={title}
      className={cls("px-2 py-0.5 rounded-full border transition-colors whitespace-nowrap text-[11px]",
        on ? "border-brand/50 bg-brand/10 text-brand" : "border-transparent text-muted hover:text-text")}>
      {label}{count != null && <span className="font-mono opacity-70"> {count}</span>}
    </button>
  );
}

function Icon({ a, size = 14 }: { a: LibraryAsset; size?: number }) {
  if (a.type === "image") return <ImageIcon size={size} />;
  if (a.type === "model") return <Box size={size} />;
  if (a.type === "spec") return <Table2 size={size} />;
  return <Code2 size={size} />;
}

interface Props {
  project: EngineProject | null;
  /** Open a source file in the Edit tab. */
  onOpenFile: (path: string) => void;
}

export function Library({ project, onOpenFile }: Props) {
  const [items, setItems] = useState<LibraryAsset[]>([]);
  const [byType, setByType] = useState<Record<string, number>>({});
  const [bySubject, setBySubject] = useState<Record<string, number>>({});
  const [type, setType] = useState("");
  const [subject, setSubject] = useState("");
  const [query, setQuery] = useState("");
  const [dq, setDq] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [meta, setMeta] = useState<{ files: number; truncated: boolean }>({ files: 0, truncated: false });
  const [sel, setSel] = useState<LibraryAsset | null>(null);
  useEffect(() => { const t = window.setTimeout(() => setDq(query), 250); return () => window.clearTimeout(t); }, [query]);

  const load = useCallback(async (fresh = false) => {
    if (!project) { setItems([]); setByType({}); setBySubject({}); return; }
    setLoading(true);
    setErr("");
    try {
      const r = await api.engineAssets(project.path, { type, subject, q: dq, fresh });
      if (!r.ok) throw new Error(r.error || "could not scan the project");
      setItems(r.items || []);
      setByType(r.by_type || {});
      setBySubject(r.by_subject || {});
      setMeta({ files: r.files_seen || 0, truncated: !!r.truncated });
    } catch (e: any) {
      setErr(/\b404\b/.test(String(e?.message)) ? "The backend is older than the Library; restart it to scan projects." : String(e?.message || e));
    } finally { setLoading(false); }
  }, [project, type, subject, dq]);
  useEffect(() => { load(); }, [load]);
  // A different project: the selection and the search belong to the old one.
  useEffect(() => { setSel(null); setQuery(""); setType(""); setSubject(""); }, [project?.path]);

  const subjects = useMemo(() => {
    const s = SUBJECT_ORDER.filter((k) => (bySubject[k] || 0) > 0 || k === subject);
    for (const k of Object.keys(bySubject)) if (!s.includes(k) && bySubject[k] > 0) s.push(k);
    return s;
  }, [bySubject, subject]);
  const all = Object.values(byType).reduce((a, b) => a + b, 0);
  const groups = useMemo(() => {
    // Shelved by folder, then by table: "src/economy.js · SPECIES" reads as the drawer it is.
    const out: { key: string; label: string; items: LibraryAsset[] }[] = [];
    const idx: Record<string, number> = {};
    for (const a of items) {
      const key = a.type === "spec" ? `${a.file} · ${a.table}` : a.type === "code" ? a.file : a.file.split("/").slice(0, -1).join("/") || "(root)";
      if (idx[key] === undefined) { idx[key] = out.length; out.push({ key, label: key, items: [] }); }
      out[idx[key]].items.push(a);
    }
    return out;
  }, [items]);

  if (!project) {
    return (
      <div className="h-full flex items-center justify-center text-center text-sm text-muted px-8">
        <div>
          <div className="text-text">Pick a game in the rail.</div>
          <div className="mt-1 max-w-md">The Library lists what that project already has: the species and props in its code,
            its model files and its images, on the same shelves as the history.</div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex min-w-0">
      <div className="flex-1 min-w-0 flex flex-col">
        <div className="shrink-0 border-b border-line">
          <div className="h-9 flex items-center gap-2 px-3">
            <span className="text-[10px] uppercase tracking-wide text-muted">Library</span>
            <span className="text-xs text-brand truncate max-w-[14rem]" title={project.path}>{project.name}</span>
            <div className="flex items-center gap-0.5 ml-1">
              <Chip on={type === ""} label="all" count={all} onClick={() => setType("")} />
              {(["spec", "code", "model", "image"] as const).map((t) => ((byType[t] || 0) > 0 || type === t) && (
                <Chip key={t} on={type === t} label={TYPE_LABEL[t]} count={byType[t] || 0} title={TYPE_HINT[t]}
                  onClick={() => setType(type === t ? "" : t)} />
              ))}
            </div>
            <label className="ml-2 flex items-center gap-1 text-muted text-[11px]">
              <Search size={11} />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="find by name, table, file…"
                className="bg-transparent outline-none border-b border-transparent focus:border-line text-text placeholder:text-muted/60 w-48" />
              {query && <button onClick={() => setQuery("")} className="hover:text-text" title="Clear"><X size={10} /></button>}
            </label>
            <span className="ml-auto text-[11px] text-muted font-mono" title={`${meta.files} files looked at${meta.truncated ? " (stopped early: a very large project)" : ""}`}>
              {loading ? <Loader2 size={11} className="animate-spin inline" /> : `${items.length}${meta.truncated ? "+" : ""}`}
            </span>
            <button onClick={() => load(true)} className="text-muted hover:text-text" title="Scan the project again"><RefreshCw size={12} /></button>
          </div>
          {subjects.length > 0 && (
            <div className="h-7 flex items-center gap-0.5 px-3 overflow-x-auto">
              <span className="text-[10px] uppercase tracking-wide text-muted mr-1">Shows</span>
              <Chip on={subject === ""} label="anything" onClick={() => setSubject("")} />
              {subjects.map((s) => <Chip key={s} on={subject === s} label={s} count={bySubject[s] || 0} onClick={() => setSubject(subject === s ? "" : s)} />)}
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-4">
          {err && <div className="text-xs text-danger">{err}</div>}
          {!err && !loading && !items.length && (
            <div className="text-xs text-muted">
              {all ? "Nothing on this shelf. Clear a chip or the search." : "Nothing found in this project: no builder functions, spec tables, model files or images outside build and screenshot folders."}
            </div>
          )}
          {groups.map((g) => (
            <div key={g.key}>
              <div className="text-[10px] text-muted mb-1.5 flex items-center gap-1.5">
                <span className="font-mono truncate">{g.label}</span>
                <span className="opacity-70">{g.items.length}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {g.items.map((a) => {
                  const active = sel?.id === a.id;
                  return (
                    <button key={a.id} onClick={() => setSel(a)} onDoubleClick={() => (a.type === "code" || a.type === "spec") && onOpenFile(a.path)}
                      title={`${a.name}\n${a.file}${a.line ? ":" + a.line : ""}\n${a.subject}`}
                      className={cls("w-36 text-left rounded-lg border bg-panel2 overflow-hidden transition-colors",
                        active ? "border-brand ring-1 ring-brand/50" : "border-line hover:border-muted/60")}>
                      <div className="h-20 bg-black/40 flex items-center justify-center text-muted overflow-hidden">
                        {a.type === "image"
                          ? <img src={api.wsRaw(a.path)} loading="lazy" decoding="async" alt="" className="w-full h-full object-contain" />
                          : <Icon a={a} size={22} />}
                      </div>
                      <div className="px-1.5 py-1">
                        <div className="truncate text-[11px] text-text">{a.name}</div>
                        <div className="flex items-center gap-1 text-[10px] text-muted mt-0.5 min-h-[1rem]">
                          {a.subject !== "other" && <span className="truncate rounded-full bg-panel px-1.5 text-[9px] leading-4 text-text/80">{a.subject}</span>}
                          {a.engine && <EngineChip kind={a.engine} size="xs" />}
                          <span className="ml-auto font-mono opacity-70">{a.type === "spec" ? a.key || `#${a.index + 1}` : a.type === "code" ? a.tags[0] : fmtSize(a.size)}</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {sel && (
        <aside className="w-[22rem] shrink-0 border-l border-line bg-panel overflow-y-auto p-3 text-xs space-y-3">
          <div className="flex items-start gap-2">
            <span className="text-muted mt-0.5"><Icon a={sel} /></span>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold text-text break-words">{sel.name}</div>
              <div className="text-muted mt-0.5 flex items-center gap-1.5 flex-wrap">
                <span className="chip !py-0 text-[10px]">{TYPE_LABEL[sel.type] || sel.type}</span>
                {sel.subject !== "other" && <span className="chip !py-0 text-[10px]">{sel.subject}</span>}
                {sel.engine && <EngineChip kind={sel.engine} size="xs" />}
              </div>
            </div>
            <button onClick={() => setSel(null)} className="text-muted hover:text-text" title="Close"><X size={12} /></button>
          </div>

          {sel.type === "image" && (
            <a href={api.wsRaw(sel.path)} target="_blank" rel="noopener" className="block rounded-lg border border-line bg-black/40 overflow-hidden" title="Open at full size">
              <img src={api.wsRaw(sel.path)} alt="" className="w-full max-h-64 object-contain" />
            </a>
          )}
          {sel.type === "model" && (
            <div className="rounded-lg border border-line bg-black/40 overflow-hidden h-56">
              <ModelViewer src={/\.(glb|gltf)$/i.test(sel.file) ? api.wsRaw(sel.path) : api.wsModel(sel.path)} className="h-full w-full" />
            </div>
          )}

          <div className="space-y-1">
            <div className="flex justify-between gap-2"><span className="text-muted">file</span><span className="font-mono text-right break-all">{sel.file}{sel.line ? `:${sel.line}` : ""}</span></div>
            {sel.table && <div className="flex justify-between gap-2"><span className="text-muted">table</span><span className="font-mono">{sel.table}{sel.key ? ` · ${sel.key}` : ` · #${sel.index + 1}`}</span></div>}
            {sel.export && !sel.table && <div className="flex justify-between gap-2"><span className="text-muted">export</span><span className="font-mono">{sel.export}</span></div>}
            {sel.size > 0 && (sel.type === "image" || sel.type === "model") && <div className="flex justify-between gap-2"><span className="text-muted">size</span><span className="font-mono">{fmtSize(sel.size)}</span></div>}
          </div>

          <div className="flex flex-wrap gap-2">
            {(sel.type === "code" || sel.type === "spec") && (
              <button onClick={() => onOpenFile(sel.path)} className="btn btn-sm inline-flex items-center gap-1.5" title="Open this file in the Edit tab">
                <ExternalLink size={12} /> Open in Edit
              </button>
            )}
            <button onClick={() => api.wsReveal(sel.path).catch(() => {})} className="btn btn-sm inline-flex items-center gap-1.5" title="Show the file in its folder">
              <FolderOpen size={12} /> Reveal
            </button>
          </div>
          {sel.type === "spec" && (
            <div className="text-[11px] text-muted leading-relaxed">
              One entry of <span className="font-mono">{sel.table}</span>. Open in Edit shows the file; the builder beside the table
              (a <span className="font-mono">build…</span> function) is what turns this entry into a thing.
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
