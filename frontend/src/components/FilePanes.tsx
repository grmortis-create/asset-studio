import { useState } from "react";
import { ExternalLink, FileWarning, FolderOpen, Music } from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";

/** Video, sound and the files the editor cannot hold, in the file panel. Video and sound stream
 *  from /raw, which answers range requests: a 9 GB film starts at once and seeks without being
 *  read whole. */

export function fmtSize(n?: number) {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

async function onPc(path: string, reveal: boolean) {
  const bridge = (window as any).studioBridge;
  try {
    if (bridge?.openPath) {
      const r = await bridge.openPath(path.replace(/\//g, "\\"), reveal);
      if (r?.ok) return;
    }
    await (reveal ? api.wsReveal(path) : api.wsOpen(path));
  } catch (e: any) {
    useStore.getState().toast(`${reveal ? "Show in folder" : "Open"} failed: ${e.message}`, "danger");
  }
}

function Actions({ path }: { path: string }) {
  return (
    <div className="flex items-center gap-2">
      <button className="btn !py-1 !px-2.5 text-xs" onClick={() => onPc(path, false)} title="Open it in its own Windows program">
        <ExternalLink size={13} /> Open in its program</button>
      <button className="btn !py-1 !px-2.5 text-xs" onClick={() => onPc(path, true)} title="Show it selected in Explorer">
        <FolderOpen size={13} /> Show in folder</button>
    </div>
  );
}

function Bar({ path, size, note }: { path: string; size?: number; note?: string }) {
  return (
    <div className="flex items-center gap-3 px-3 py-2 border-t border-line text-xs text-muted shrink-0">
      <span className="truncate min-w-0" title={path}>{path.split(/[\\/]/).pop()}</span>
      {size ? <span className="shrink-0">{fmtSize(size)}</span> : null}
      {note && <span className="shrink-0 text-warn">{note}</span>}
      <span className="ml-auto shrink-0"><Actions path={path} /></span>
    </div>
  );
}

export function MediaPane({ path, kind, size, mtime }: { path: string; kind: "video" | "audio"; size?: number; mtime?: number }) {
  const [failed, setFailed] = useState(false);
  // mtime in the address: a video written over by the agent plays as it is now, not as cached
  const src = api.wsRaw(path) + (mtime ? `&v=${Math.round(mtime)}` : "");
  return (
    <div className="h-full flex flex-col min-h-0 bg-bg">
      <div className="flex-1 min-h-0 flex items-center justify-center p-3">
        {failed ? (
          <div className="text-center text-sm text-muted max-w-sm">
            <FileWarning size={28} className="mx-auto mb-2 text-warn" />
            The Studio cannot play this {kind === "video" ? "video" : "sound"} format here
            (for example HEVC or some MKV files). Open it in its own program.
          </div>
        ) : kind === "video" ? (
          <video key={src} src={src} controls preload="metadata" onError={() => setFailed(true)}
            className="max-w-full max-h-full rounded-xl border border-line bg-black shadow-card" />
        ) : (
          <div className="w-full max-w-xl card p-5 flex flex-col items-center gap-4">
            <div className="h-16 w-16 rounded-2xl bg-accent/15 text-accent grid place-items-center"><Music size={28} /></div>
            <div className="text-sm font-medium truncate max-w-full">{path.split(/[\\/]/).pop()}</div>
            <audio key={src} src={src} controls preload="metadata" onError={() => setFailed(true)} className="w-full" />
          </div>
        )}
      </div>
      <Bar path={path} size={size} />
    </div>
  );
}

/** A text file over the editor's cap shows its start, read-only. A binary file says what it is. */
export function BigFilePane({ path, size, head, binary }: { path: string; size?: number; head?: string; binary?: boolean }) {
  if (head) {
    return (
      <div className="h-full flex flex-col min-h-0">
        <pre className="flex-1 min-h-0 overflow-auto m-0 px-3 py-2 font-mono text-[12px] leading-snug text-text/90 whitespace-pre">{head}</pre>
        <Bar path={path} size={size} note={`Start only (${fmtSize(head.length)}), read-only: the whole file is too big to edit here`} />
      </div>
    );
  }
  return (
    <div className="h-full flex flex-col items-center justify-center gap-3 text-sm text-muted p-6 text-center">
      <FileWarning size={28} className="text-muted" />
      <div>
        <div className="text-text font-medium">{path.split(/[\\/]/).pop()}</div>
        <div>{binary ? "A binary file: the editor cannot show it." : "This file is too big for the editor."} {fmtSize(size)}</div>
      </div>
      <Actions path={path} />
    </div>
  );
}
