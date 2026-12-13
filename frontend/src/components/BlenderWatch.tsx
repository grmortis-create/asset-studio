import { useEffect, useRef, useState } from "react";
import { MonitorPlay, RefreshCw, X } from "lucide-react";

type Source = { id: string; name: string };
const list = (window as Window & { studioBridge?: { blenderWindows?: () => Promise<Source[]> } }).studioBridge?.blenderWindows;

export default function BlenderWatch() {
  const [sources, setSources] = useState<Source[]>([]);
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const video = useRef<HTMLVideoElement>(null);

  async function refresh() {
    if (!list) return;
    setLoading(true);
    setError("");
    try {
      const rows = await list();
      setSources(rows);
      if (!rows.length) setError("Open a Blender window, then refresh.");
    } catch { setError("Could not list Blender windows. Try refreshing."); }
    finally { setLoading(false); }
  }
  useEffect(() => { refresh(); }, []);
  useEffect(() => {
    if (!source) return;
    let disposed = false;
    let stream: MediaStream | undefined;
    const player = video.current!;
    const stop = () => stream?.getTracks().forEach(track => track.stop());
    const fail = () => {
      if (disposed) return;
      setSource(undefined);
      setError("Blender preview unavailable. Restore its window and refresh.");
    };
    // Electron's window-only desktop source. The chosen window is independent of the run.
    const constraints = { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: source.id,
      maxFrameRate: 12, maxWidth: 1600 } } as MediaTrackConstraints;
    navigator.mediaDevices.getUserMedia({ audio: false, video: constraints }).then(s => {
      stream = s;
      if (disposed) { stop(); return; }
      s.getVideoTracks()[0].onended = fail;
      player.srcObject = s;
      return player.play();
    }).catch(fail);
    const hide = () => { if (document.hidden) setSource(undefined); };
    document.addEventListener("visibilitychange", hide);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", hide);
      stop();
      player.srcObject = null;
    };
  }, [source]);

  if (!list) return null;
  return (
    <section className="shrink-0 border-b border-line bg-panel/40">
      <div className="px-4 py-2 flex items-center gap-2 text-xs">
        <MonitorPlay size={16} className={source ? "text-ok" : "text-brand"} />
        <span className="font-medium">{source ? "Watching Blender" : "Blender"}</span>
        <select className="input min-w-0 max-w-[55%] !py-1 text-xs" aria-label="Blender window"
          value={source?.id || ""} onChange={e => {
            setSource(sources.find(s => s.id === e.target.value)); setError("");
          }}>
          <option value="">{loading ? "Finding windows..." : "Select window to watch"}</option>
          {sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        {source ? <button className="flex items-center gap-1 text-muted hover:text-text" onClick={() => setSource(undefined)}>
          <X size={14} />Stop preview</button> :
          <button onClick={refresh} disabled={loading} title="Refresh Blender windows"><RefreshCw size={14} /></button>}
        {error && <span className="text-muted">{error}</span>}
      </div>
      {source && <video ref={video} muted playsInline controls className="w-full h-[44vh] bg-black object-contain" />}
    </section>
  );
}
