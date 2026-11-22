import { useEffect, useRef, useState } from "react";
import { assetFileUrl } from "../api/client";

// A FEW AT A TIME, AND ONLY WHAT CAN BE SEEN. A shelf of model cards started every download at
// once. A browser keeps six connections to one server, so a dozen models (the first ones also
// decoded on the server) took all six, and the window's own calls (the asset list, the history)
// waited behind them: the shelf read "0" with a spinner for a minute. A `queued` card waits until
// it is on screen and one of two slots is free, and gives the slot back when its model has loaded.
const SLOTS = 2;
let busy = 0;
const waiting: (() => void)[] = [];

function takeSlot(go: () => void): () => void {
  let done = false;
  let started = false;
  const start = () => { started = true; busy++; go(); };
  if (busy < SLOTS) start(); else waiting.push(start);
  return () => {
    if (done) return;
    done = true;
    if (!started) { const i = waiting.indexOf(start); if (i >= 0) waiting.splice(i, 1); return; }
    busy = Math.max(0, busy - 1);
    const next = waiting.shift();
    if (next) next();
  };
}

// Interactive GLB/GLTF preview via Google's <model-viewer> web component.
export default function ModelViewer({
  assetId,
  src,
  poster,
  className,
  queued = false,
}: {
  assetId?: string;
  src?: string;
  poster?: string;
  className?: string;
  /** A small card on a long shelf: load when seen, two at a time. */
  queued?: boolean;
}) {
  const url = src || (assetId ? assetFileUrl(assetId) : undefined);
  const host = useRef<HTMLDivElement>(null);
  const [go, setGo] = useState(!queued);
  const release = useRef<(() => void) | null>(null);

  // Wait until the card is on screen, then for a slot.
  useEffect(() => {
    if (!queued || !url) return;
    setGo(false);
    const el = host.current;
    if (!el) return;
    let cancelled = false;
    const io = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting) || release.current || cancelled) return;
      io.disconnect();
      release.current = takeSlot(() => { if (!cancelled) setGo(true); });
    }, { rootMargin: "100px" });
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
      release.current?.();
      release.current = null;
    };
  }, [queued, url]);

  // Give the slot back when the model has loaded, failed, or taken too long.
  useEffect(() => {
    if (!queued || !go) return;
    const mv = host.current?.querySelector("model-viewer");
    const free = () => { release.current?.(); release.current = null; };
    const t = window.setTimeout(free, 30000);
    mv?.addEventListener("load", free);
    mv?.addEventListener("error", free);
    return () => {
      window.clearTimeout(t);
      mv?.removeEventListener("load", free);
      mv?.removeEventListener("error", free);
    };
  }, [queued, go]);

  if (!url) return null;
  const viewer = (
    <model-viewer
      src={url}
      poster={poster}
      camera-controls
      auto-rotate
      shadow-intensity="1"
      exposure="1.1"
      reveal="auto"
      className={queued ? "h-full w-full" : className}
      style={{ width: "100%", height: "100%", background: "#0e1118", borderRadius: queued ? 0 : 12 }}
    />
  );
  if (!queued) return viewer;
  return (
    <div ref={host} className={className} style={{ width: "100%", height: "100%" }}>
      {go ? viewer : <div style={{ width: "100%", height: "100%", background: "#0e1118" }} />}
    </div>
  );
}
