import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ExternalLink, Gamepad2, Loader2, Monitor, RefreshCw, RotateCw } from "lucide-react";
import { api } from "../../api/client";
import { cls } from "../ui";
import type { EngineProject } from "../../types";
import { VIEW_PRESETS, type ViewSize } from "./prefs";

// The game itself, in an iframe of its dev server. This never starts one: opening a viewer must
// not cost a build, so a project without a server running says so and stays put.
//
// THE IFRAME IS SIZED AT THE TARGET RESOLUTION AND THEN SCALED DOWN TO FIT.
//
// It used to be `flex-1 w-full`, so the game's viewport was whatever the pane happened to be —
// about 900px in this window. That is not the game. A layout built for 1920x1080 reflows at 900:
// the HUD stacks, text that fits stops fitting, and an agent judging that frame is judging a
// screen no player will ever see, while a real fault at the shipping size never appears. Setting
// the iframe's own width and height is what the game reads as `innerWidth`; the CSS transform
// only changes what WE see. So the game renders 1920 wide and is displayed at 38%.
//
// The chosen size is written back to `cc_engine_view`, which `live._device_of` reads — so an
// agent that names no size opens the game at the resolution this window is set to. One number,
// both sides.

export type ProjectDetail = Awaited<ReturnType<typeof api.engineProject>>;

interface Props {
  project: EngineProject | null;
  detail: ProjectDetail | null;
  loading: boolean;
  onRefresh: () => void;
}

// The sizes live with the engine settings, so Settings → Studio engine offers the same list.
type Size = ViewSize;
const PRESETS: Size[] = VIEW_PRESETS;

export function GameFrame({ project, detail, loading, onRefresh }: Props) {
  const [n, setN] = useState(0);
  const [size, setSize] = useState<Size>({ w: 1280, h: 720, label: "720p" });
  const [fit, setFit] = useState(true);
  const [pane, setPane] = useState({ w: 0, h: 0 });
  const boxRef = useRef<HTMLDivElement | null>(null);

  // Start from the shared setting, so the window opens on whatever was last agreed with agents.
  useEffect(() => {
    api.engineState()
      .then((s) => { if (s?.view?.w && s?.view?.h) setSize({ w: s.view.w, h: s.view.h, label: s.view.label || "" }); })
      .catch(() => { /* the endpoint is newer than the backend; the default stands */ });
  }, []);

  const choose = useCallback((s: Size) => {
    setSize(s);
    // Written, not just held: an agent reads this to open the game at the same resolution.
    api.updateSettings({ cc_engine_view: { w: s.w, h: s.h, label: s.label } }).catch(() => {});
  }, []);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setPane({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setPane({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [project?.path, detail?.dev_url]);

  if (!project) {
    return (
      <Centre>
        <Gamepad2 size={28} className="text-muted" />
        <div className="text-text/80">Pick a game on the left to see it running.</div>
      </Centre>
    );
  }
  if (!project.game) {
    return (
      <Centre>
        <div className="text-text/80"><span className="text-brand">{project.name}</span> is not a game.</div>
        <div className="text-muted text-xs max-w-md text-center">
          No three.js, PlayCanvas, Babylon, Phaser or Pixi build in its node_modules, and no dev script to serve it.
        </div>
      </Centre>
    );
  }
  const url = detail?.dev_url || "";
  if (!url) {
    return (
      <Centre>
        {loading && !detail ? (
          <span className="flex items-center gap-2 text-muted"><Loader2 size={14} className="animate-spin" /> looking for its dev server…</span>
        ) : (
          <>
            <Gamepad2 size={28} className="text-muted" />
            <div className="text-text/80">No dev server is running for <span className="text-brand">{project.name}</span>.</div>
            <div className="text-muted text-xs max-w-md text-center leading-relaxed">
              This window never starts one. Run{" "}
              {project.dev_script
                ? <code className="font-mono text-text/80">npm run {project.dev_script}</code>
                : "the dev server"}
              {" "}in <code className="font-mono text-text/80 break-all">{project.root}</code> and it appears here.
            </div>
            <button className="btn mt-2 pointer-events-auto" onClick={onRefresh} disabled={loading}>
              {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Check again
            </button>
          </>
        )}
      </Centre>
    );
  }

  // Never scale UP: a 390px phone layout blown up to fill the pane is a lie about legibility.
  const k = fit && pane.w > 0
    ? Math.min(1, pane.w / size.w, pane.h / size.h)
    : 1;
  const pct = Math.round(k * 100);

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="h-8 shrink-0 flex items-center gap-2 px-2 border-b border-line bg-panel text-[11px]">
        <span className="h-1.5 w-1.5 rounded-full bg-ok shrink-0" />
        <span className="font-mono text-muted truncate">{url}</span>
        <button className="ml-auto btn-ghost !px-1.5 !py-0.5 text-[11px] shrink-0" onClick={() => setN((v) => v + 1)} title="Reload the game">
          <RefreshCw size={12} /> reload
        </button>
        <button className="btn-ghost !px-1.5 !py-0.5 text-[11px] shrink-0" onClick={() => window.open(url, "_blank", "noopener")} title="Open in a browser">
          <ExternalLink size={12} /> open
        </button>
      </div>

      {/* The resolution bar. The figure on the right is the honest one: what the game renders at,
          and how much of that you are actually seeing. */}
      <div className="h-8 shrink-0 flex items-center gap-1 px-2 border-b border-line bg-panel/60 text-[11px] overflow-x-auto">
        <Monitor size={12} className="text-muted shrink-0" />
        {PRESETS.map((p) => (
          <button key={p.label} onClick={() => choose(p)}
            title={`${p.w} x ${p.h}`}
            className={cls("px-1.5 py-0.5 rounded shrink-0 font-mono",
              size.w === p.w && size.h === p.h ? "bg-brand/15 text-brand" : "text-muted hover:text-text hover:bg-panel2")}>
            {p.label}
          </button>
        ))}
        <button onClick={() => choose({ w: size.h, h: size.w, label: size.label })}
          title="Swap orientation" className="px-1 py-0.5 rounded text-muted hover:text-text hover:bg-panel2 shrink-0">
          <RotateCw size={12} />
        </button>
        <span className="mx-1 h-3 w-px bg-line shrink-0" />
        <input type="number" value={size.w} min={200} max={3840} aria-label="width"
          onChange={(e) => choose({ ...size, w: Math.max(200, Math.min(3840, +e.target.value || 0)), label: "custom" })}
          className="input !py-0 !px-1 w-16 text-[11px] font-mono shrink-0" />
        <span className="text-muted/60 shrink-0">×</span>
        <input type="number" value={size.h} min={200} max={2160} aria-label="height"
          onChange={(e) => choose({ ...size, h: Math.max(200, Math.min(2160, +e.target.value || 0)), label: "custom" })}
          className="input !py-0 !px-1 w-16 text-[11px] font-mono shrink-0" />
        <button onClick={() => setFit((v) => !v)}
          title={fit ? "Showing it scaled to fit — click for 1:1" : "Showing it 1:1 — click to fit"}
          className={cls("ml-auto px-1.5 py-0.5 rounded shrink-0 font-mono",
            fit ? "text-muted hover:text-text hover:bg-panel2" : "bg-brand/15 text-brand")}>
          {fit ? `fit ${pct}%` : "1:1"}
        </button>
        <span className="font-mono text-muted/70 shrink-0 tabular-nums">
          {size.w}×{size.h}
        </span>
      </div>

      <div ref={boxRef} className="flex-1 min-h-0 relative overflow-auto bg-black/40 grid place-items-center">
        {/* The wrapper carries the SCALED footprint so the scrollbars and centring are right; the
            iframe inside keeps its true pixel size, which is what the game reads. */}
        <div style={{ width: size.w * k, height: size.h * k }} className="shrink-0">
          <iframe key={`${n}-${size.w}x${size.h}`} src={url} title={project.name}
            width={size.w} height={size.h}
            style={{ width: size.w, height: size.h, transform: `scale(${k})`, transformOrigin: "top left" }}
            className="bg-black border-0 block"
            allow="fullscreen; pointer-lock; gamepad; autoplay; xr-spatial-tracking" />
        </div>
      </div>
    </div>
  );
}

function Centre({ children }: { children: React.ReactNode }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm">
      {children}
    </div>
  );
}
