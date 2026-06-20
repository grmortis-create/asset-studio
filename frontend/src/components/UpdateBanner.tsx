import { useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { api } from "../api/client";

// Watches the served build id (changes whenever the UI is rebuilt) and offers a
// one-click reload when an update lands — so updates don't need a manual restart.
export default function UpdateBanner() {
  const [stale, setStale] = useState(false);
  const initial = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    const check = () => api.sysVersion().then((v) => {
      if (!alive || !v.build) return;
      if (initial.current === null) initial.current = v.build;
      else if (v.build !== initial.current) setStale(true);
    }).catch(() => {});
    check();
    const iv = window.setInterval(check, 15000);
    return () => { alive = false; window.clearInterval(iv); };
  }, []);

  if (!stale) return null;
  return (
    <div className="fixed bottom-5 right-5 z-[200] card p-3 flex items-center gap-3 shadow-card border-brand/60 animate-in">
      <Sparkles size={16} className="text-brand shrink-0" />
      <span className="text-sm">An update is ready.</span>
      <button className="btn-primary !py-1 !px-3 text-sm" onClick={() => location.reload()}>Reload</button>
      <button className="text-muted hover:text-text text-xs" onClick={() => setStale(false)} title="dismiss">✕</button>
    </div>
  );
}
