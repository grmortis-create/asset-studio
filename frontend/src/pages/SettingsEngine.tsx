// Settings → Studio engine: every setting of the Engine window, the editor, the live game link,
// the forge and the headless browser, in one pane.
//
// Two kinds of key live here. The nested `engine` object (see components/engine/prefs.ts) is read
// by the window and the editor, so a change applies to an open editor at once. A handful of flat
// keys — cc_live, cc_forge, cc_ops, cc_review*, cc_engine_view, sweep_browser_windows — already
// existed and are read by the backend; they are the same setting wherever they are shown.

import { useEffect, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { api } from "../api/client";
import { Section, cls, settingSlug } from "../components/ui";
import { ENGINE_DEFAULTS, VIEW_PRESETS, mergePrefs, type EnginePrefs } from "../components/engine/prefs";

/** The forge's cameras, in step with `_VIEWS` in live.py. */
const FORGE_VIEWS: { key: string; label: string }[] = [
  { key: "3q", label: "three-quarter" }, { key: "front", label: "front" }, { key: "back", label: "back" },
  { key: "side", label: "side" }, { key: "left", label: "left" }, { key: "top", label: "top" },
  { key: "bottom", label: "bottom" }, { key: "low", label: "low" }, { key: "hero", label: "hero" },
  { key: "back3q", label: "back three-quarter" },
];

const RESTART = "The backend reads this after its next restart.";

function Row({ label, hint, children }: { label: string; hint?: string; children?: ReactNode }) {
  return (
    <div data-setting={settingSlug(label)}
      className="flex items-start justify-between gap-4 py-1.5 border-b border-line/40 last:border-0 scroll-mt-24">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint && <div className="text-xs text-muted mt-0.5 max-w-lg">{hint}</div>}
      </div>
      <div className="shrink-0 flex items-center gap-2 pt-0.5">{children}</div>
    </div>
  );
}

function Sel<T extends string>({ value, options, onChange }: { value: T; options: { v: T; l: string }[]; onChange: (v: T) => void }) {
  return (
    <select className="input !py-1 text-xs min-w-[9rem]" value={value} onChange={(e) => onChange(e.target.value as T)}>
      {options.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
    </select>
  );
}

function Num({ value, min, max, step, unit, onChange }: {
  value: number; min: number; max: number; step: number; unit?: string; onChange: (n: number) => void;
}) {
  return (
    <label className="flex items-center gap-1.5 text-xs">
      <input type="number" className="input !py-1 text-xs w-24" value={value} min={min} max={max} step={step}
        onChange={(e) => { const n = parseFloat(e.target.value); if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n))); }} />
      {unit && <span className="text-muted">{unit}</span>}
    </label>
  );
}

function Check({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={cls("flex items-center gap-1.5 select-none", disabled ? "opacity-50" : "cursor-pointer")}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="text-xs">{label}</span>
    </label>
  );
}

const onOff = (v: boolean) => (v ? "On" : "Off");

/** One capability: what it is, whether it is on, what leaving it on costs, and what stops it. */
interface Switch {
  key: string;
  label: string;
  on: boolean;
  why: string;
  /** Tokens on every turn, when this puts a paragraph in the agent's prompt. 0 = costs nothing. */
  cost?: number;
  /** Non-empty when this machine cannot do it — the row says so instead of failing later. */
  blocked?: string;
  set: (v: boolean) => void;
}

/**
 * WHAT IS ON, IN ONE PLACE.
 *
 * The pane used to open on two dropdowns, with the switches scattered three screens down among
 * the tuning — so the first question anybody has, "is the forge on?", took six sections to
 * answer. These are the switches themselves, not a summary of them: a summary beside a control
 * is a second place to be wrong.
 *
 * Everything below this section is HOW a capability behaves. This is WHETHER it exists.
 */
function Switchboard({ rows }: { rows: Switch[] }) {
  const on = rows.filter((r) => r.on && !r.blocked).length;
  const cost = rows.reduce((n, r) => n + (r.on && !r.blocked ? (r.cost || 0) : 0), 0);
  return (
    <Section title="What is on"
      desc="Every capability of the engine, with its own switch. Below this section is how each one behaves; here is whether it exists at all."
      right={<div className="text-xs text-muted text-right">
        <div><span className="text-text tabular-nums">{on}</span> of {rows.length} on</div>
        {cost > 0 && <div className="tabular-nums">~{cost.toLocaleString()} tokens a turn</div>}
      </div>}>
      <div className="-mx-1">
        {rows.map((r) => (
          <button key={r.key} type="button" disabled={!!r.blocked}
            data-setting={settingSlug(r.label)}
            onClick={() => r.set(!r.on)}
            title={r.blocked || (r.on ? "Switch off" : "Switch on")}
            className={cls("w-full text-left flex items-start gap-3 px-1 py-2 rounded-lg transition-colors scroll-mt-24",
              r.blocked ? "opacity-60 cursor-not-allowed" : "hover:bg-panel2/60 cursor-pointer")}>
            {/* The dot is the answer at a glance: lit means an agent can use this right now. */}
            <span className={cls("mt-1.5 h-2 w-2 rounded-full shrink-0",
              r.blocked ? "bg-warn" : r.on ? "bg-ok" : "bg-line")} />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2 flex-wrap">
                <span className={cls("text-sm", !r.on && !r.blocked && "text-muted")}>{r.label}</span>
                <span className={cls("text-[10px] uppercase tracking-wide tabular-nums",
                  r.blocked ? "text-warn" : r.on ? "text-ok" : "text-muted/60")}>
                  {r.blocked ? "unavailable" : r.on ? "on" : "off"}
                </span>
                {!!r.cost && !r.blocked && (
                  <span className="text-[10px] text-muted/60 tabular-nums">~{r.cost} tokens a turn</span>
                )}
              </span>
              <span className="block text-xs text-muted mt-0.5 max-w-2xl">{r.blocked || r.why}</span>
            </span>
            <span className={cls("shrink-0 mt-0.5 flex items-center h-5 w-9 rounded-full px-0.5 transition-colors",
              r.blocked ? "bg-line/50 justify-start" : r.on ? "bg-brand-600 justify-end" : "bg-line justify-start")}>
              <span className="h-4 w-4 rounded-full bg-white shadow" />
            </span>
          </button>
        ))}
      </div>
    </Section>
  );
}

export function EnginePane() {
  const [p, setP] = useState<EnginePrefs>(ENGINE_DEFAULTS);
  const [flat, setFlat] = useState<Record<string, any>>({});
  const [saved, setSaved] = useState("");
  const [liveWhy, setLiveWhy] = useState("");
  const [reviewWhy, setReviewWhy] = useState("");

  useEffect(() => {
    api.settings().then((st) => { setP(mergePrefs(st?.engine)); setFlat(st || {}); }).catch(() => {});
    // Both switches are honest about the machine: with no Chrome there is nothing to turn on.
    api.reviewStatus().then((r) => setReviewWhy(r?.ok ? "" : r?.error || "")).catch(() => {});
    api.liveGameStatus().then((r) => setLiveWhy(r?.available ? "" : r?.why || "")).catch(() => {});
  }, []);

  const fail = (e: any) => setSaved("could not save: " + String(e?.message || e));
  /** One field of the nested `engine` object. `restart` marks the keys only new backend code reads. */
  const setPref = (patch: Partial<EnginePrefs>, note: string, restart = false) => {
    setP((cur) => ({ ...cur, ...patch }));
    api.updateSettings({ engine: patch }).then(() => setSaved(note + (restart ? " " + RESTART : ""))).catch(fail);
  };
  /** A flat key the backend already reads; it takes effect at once. */
  const setKey = (key: string, value: any, note: string) => {
    setFlat((f) => ({ ...f, [key]: value }));
    api.updateSettings({ [key]: value }).then(() => setSaved(note)).catch(fail);
  };

  const view = flat.cc_engine_view || { w: 1280, h: 720, label: "720p" };
  const viewKey = `${view.w}x${view.h}`;
  const toggleView = (k: string) => {
    const has = p.forge_views.includes(k);
    const next = has ? p.forge_views.filter((v) => v !== k) : [...p.forge_views, k];
    if (!next.length) return;                       // a forge call with no camera renders nothing
    setPref({ forge_views: next }, "Forge views: " + next.join(", ") + ".", true);
  };
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

  // EVERY SWITCH IN THE PANE, in the order somebody would ask about them. The token costs are
  // the measured ones from Planning & review, where the same notes are listed; a capability that
  // adds nothing to the prompt has no number rather than a zero.
  const switches: Switch[] = [
    { key: "cc_live", label: "Live game link", on: flat.cc_live !== false, blocked: liveWhy, cost: 0,
      why: "Agents question and change the running game — its scene, its console, its frame cost — and the Edit tab mirrors it by name.",
      set: (v) => setKey("cc_live", v, "Live link " + onOff(v).toLowerCase() + ".") },
    { key: "cc_forge", label: "The forge", on: flat.cc_forge !== false,
      why: "Build an asset in code, then look at it and measure it in a lit studio. Off: agents are never told it exists, and the endpoint refuses.",
      set: (v) => setKey("cc_forge", v, "Forge note " + onOff(v).toLowerCase() + ".") },
    { key: "cc_ops", label: "Mesh tools", on: flat.cc_ops !== false,
      why: "The modelling library agents import over HTTP: skin, subsurf, bevel, unwrap, bakes, heat weights, remesh, booleans and check().",
      set: (v) => setKey("cc_ops", v, "Mesh tools note " + onOff(v).toLowerCase() + ".") },
    { key: "cc_review", label: "Visual review", on: !!flat.cc_review, blocked: reviewWhy, cost: 687,
      why: "Contact sheets of the running game on a stepped clock, with findings and metrics, so an effect is judged from the frames it actually has.",
      set: (v) => setKey("cc_review", v, "Visual review " + onOff(v).toLowerCase() + ".") },
    { key: "live_sidecar", label: "Apply saved edits when a game opens", on: p.live_sidecar,
      why: "A project's studio.edits.json, made in the Edit tab, is applied by name to the running game as it opens.",
      set: (v) => setPref({ live_sidecar: v }, v ? "Saved edits are applied when a game opens." : "Saved edits are not applied at open.", true) },
    { key: "sweep_browser_windows", label: "Sweep leaked browser windows", on: flat.sweep_browser_windows !== false,
      why: "A review browser that outlived its backend is closed at boot, rather than holding memory until somebody notices it.",
      set: (v) => setKey("sweep_browser_windows", v, "Sweep " + onOff(v).toLowerCase() + ".") },
  ];

  return (
    <>
      <Switchboard rows={switches} />

      <Section title="Engine window" desc="The Studio Engine is a window of its own: Asset, Edit and Game tabs over every project.">
        <Row label="Open on" hint="The tab the window shows when it opens. A link from an agent still opens the Edit tab.">
          <Sel value={p.open_tab}
            options={[{ v: "asset", l: "Asset" }, { v: "edit", l: "Edit" }, { v: "game", l: "Game" }, { v: "library", l: "Library" }, { v: "last", l: "Last used" }]}
            onChange={(v) => setPref({ open_tab: v }, v === "last" ? "The window opens on the last used tab." : "The window opens on the " + cap(v) + " tab.")} />
        </Row>
        <Row label="Game view size" hint="The frame the Game tab shows a game in. Agents open a game on the live link at the same size, and a phone size gives them the touch layout.">
          <select className="input !py-1 text-xs min-w-[9rem]" value={viewKey}
            onChange={(e) => { const s = VIEW_PRESETS.find((x) => `${x.w}x${x.h}` === e.target.value); if (s) setKey("cc_engine_view", s, "Game view: " + s.label + "."); }}>
            {!VIEW_PRESETS.some((x) => `${x.w}x${x.h}` === viewKey) && <option value={viewKey}>{view.label || viewKey}</option>}
            {VIEW_PRESETS.map((s) => <option key={s.label} value={`${s.w}x${s.h}`}>{s.label} · {s.w}×{s.h}</option>)}
          </select>
        </Row>
      </Section>

      <Section title="Editor" desc="How the Edit tab opens. Anything here can still be changed inside the editor for the session.">
        <Row label="Shading">
          <Sel value={p.shading}
            options={[{ v: "wire", l: "Wireframe" }, { v: "solid", l: "Solid" }, { v: "material", l: "Material preview" }, { v: "rendered", l: "Rendered" }]}
            onChange={(v) => setPref({ shading: v }, "The editor opens in " + v + " shading.")} />
        </Row>
        <Row label="Solid lighting" hint="Studio is a three-point rig. Matcap shows form without colour. Flat drops the shading and leaves the colour alone.">
          <Sel value={p.solid_light}
            options={[{ v: "studio", l: "Studio" }, { v: "matcap", l: "Matcap" }, { v: "flat", l: "Flat" }]}
            onChange={(v) => setPref({ solid_light: v }, "Solid lighting: " + v + ".")} />
        </Row>
        <Row label="Solid colour" hint="Material keeps each part's own base colour and colour map. Single paints the whole subject one grey, which is Blender's default and shows form with nothing else competing.">
          <Sel value={p.solid_color}
            options={[{ v: "material", l: "Material" }, { v: "single", l: "Single grey" }]}
            onChange={(v) => setPref({ solid_color: v }, v === "material" ? "Solid keeps each part's own colour." : "Solid paints one grey.")} />
        </Row>
        <Row label="Transform space" hint="Global moves along the world's axes; local along the part's own.">
          <Sel value={p.space} options={[{ v: "global", l: "Global" }, { v: "local", l: "Local" }]}
            onChange={(v) => setPref({ space: v }, "Transforms in " + v + " space.")} />
        </Row>
        <Row label="Skin weights" hint="Envelope is fast and rough. Bone heat follows the surface, the way Blender's automatic weights do.">
          <Sel value={p.weights} options={[{ v: "envelope", l: "Envelope" }, { v: "heat", l: "Bone heat" }]}
            onChange={(v) => setPref({ weights: v }, "Skin weights by " + (v === "heat" ? "bone heat" : "envelope") + ".")} />
        </Row>
        <Row label="Overlays at open">
          <div className="flex flex-wrap gap-x-3 gap-y-1 justify-end max-w-sm">
            <Check on={p.grid} label="Grid" onChange={(v) => setPref({ grid: v }, "Grid " + onOff(v).toLowerCase() + " at open.")} />
            <Check on={p.axes} label="Axes" onChange={(v) => setPref({ axes: v }, "Axes " + onOff(v).toLowerCase() + " at open.")} />
            <Check on={p.outline} label="Selection outline" onChange={(v) => setPref({ outline: v }, "Selection outline " + onOff(v).toLowerCase() + " at open.")} />
            <Check on={p.bones} label="Bones" onChange={(v) => setPref({ bones: v }, "Bones " + onOff(v).toLowerCase() + " at open.")} />
            <Check on={p.extras} label="Light and camera icons" onChange={(v) => setPref({ extras: v }, "Light and camera icons " + onOff(v).toLowerCase() + " at open.")} />
          </div>
        </Row>
        <Row label="Bake size" hint="The texture size of an ambient occlusion, curvature or normal bake.">
          <Sel value={String(p.bake_size)} options={[128, 256, 512, 1024, 2048].map((n) => ({ v: String(n), l: n + " px" }))}
            onChange={(v) => setPref({ bake_size: parseInt(v, 10) }, "Bakes at " + v + " px.")} />
        </Row>
        <Row label="Occlusion rays" hint="More rays give a smoother shade and a slower bake.">
          <Sel value={String(p.bake_rays)} options={[16, 24, 48, 96].map((n) => ({ v: String(n), l: String(n) }))}
            onChange={(v) => setPref({ bake_rays: parseInt(v, 10) }, v + " occlusion rays.")} />
        </Row>
        <Row label="Re-bake delay" hint="After a parameter slider settles, the maps are baked again this long after the last change.">
          <Num value={p.rebake_ms} min={0} max={10000} step={100} unit="ms"
            onChange={(n) => setPref({ rebake_ms: Math.round(n) }, "Re-bake " + Math.round(n) + " ms after the last change.")} />
        </Row>
        <Row label="Undo steps">
          <Num value={p.undo_max} min={1} max={1000} step={10}
            onChange={(n) => setPref({ undo_max: Math.round(n) }, Math.round(n) + " undo steps.")} />
        </Row>
      </Section>

      <Section title="Viewport" desc="The editor's canvas. These apply at once to an open editor.">
        <Row label="Pixel ratio" hint="Device pixels per CSS pixel, at most. Lower is faster on a 4K screen.">
          <Sel value={String(p.pixel_ratio)}
            options={[{ v: "1", l: "1×" }, { v: "1.5", l: "1.5×" }, { v: "2", l: "2× (default)" }, { v: "0", l: "The screen's own" }]}
            onChange={(v) => setPref({ pixel_ratio: parseFloat(v) }, v === "0" ? "Pixel ratio: the screen's own." : "Pixel ratio capped at " + v + "×.")} />
        </Row>
        <Row label="Shadows" hint="A scene that asks for shadows gets them. The studio rig casts none either way.">
          <Check on={p.shadows} label={onOff(p.shadows)} onChange={(v) => setPref({ shadows: v }, "Shadows " + onOff(v).toLowerCase() + ".")} />
        </Row>
        <Row label="Field of view">
          <Num value={p.fov} min={10} max={120} step={1} unit="°" onChange={(n) => setPref({ fov: n }, "Field of view " + n + "°.")} />
        </Row>
        <Row label="Orbit speed">
          <Num value={p.orbit_speed} min={0.1} max={5} step={0.1} unit="×" onChange={(n) => setPref({ orbit_speed: n }, "Orbit speed " + n + "×.")} />
        </Row>
        <Row label="Zoom speed">
          <Num value={p.zoom_speed} min={0.1} max={5} step={0.1} unit="×" onChange={(n) => setPref({ zoom_speed: n }, "Zoom speed " + n + "×.")} />
        </Row>
        <Row label="Invert orbit">
          <Check on={p.invert_orbit} label={p.invert_orbit ? "Inverted" : "Normal"} onChange={(v) => setPref({ invert_orbit: v }, v ? "Orbit inverted." : "Orbit normal.")} />
        </Row>
      </Section>

      <Section title="Live game link" desc="Agents question and change the running game through the shared headless browser; the Edit tab mirrors it by name.">
        <Row label="Both switches are at the top of this pane"
          hint="The live link, and whether a project's saved edits are applied to a game as it opens." />
      </Section>

      <Section title="Forge and mesh tools"
        desc="The forge renders asset code in a lit studio and hands back numbers. The mesh tools are the library agents import over HTTP."
        right={<a className="text-xs text-brand inline-flex items-center gap-1 hover:underline" href="/forge-ops.md" target="_blank" rel="noreferrer">the catalogue <ExternalLink size={12} /></a>}>
        <Row label="Default quality" hint="Draft is fast; high is for judging craft. A call can still ask for another.">
          <Sel value={p.forge_quality} options={[{ v: "draft", l: "Draft" }, { v: "normal", l: "Normal" }, { v: "high", l: "High" }]}
            onChange={(v) => setPref({ forge_quality: v }, "Forge quality: " + v + ".", true)} />
        </Row>
        <Row label="Framing" hint="Empty space kept around the subject. 1.0 fills the panel edge to edge; a call is widened automatically if it would clip.">
          <Num value={p.forge_margin} min={1} max={2} step={0.02} unit="×"
            onChange={(n) => setPref({ forge_margin: n }, "Forge framing " + n + "x.", true)} />
        </Row>
        <Row label="Default views" hint="The cameras a forge call renders when it names none. At least one stays on. A call can also aim anywhere: az=35,el=12,zoom=2.">
          <div className="flex flex-wrap gap-x-3 gap-y-1 justify-end max-w-sm">
            {FORGE_VIEWS.map((v) => <Check key={v.key} on={p.forge_views.includes(v.key)} label={v.label} onChange={() => toggleView(v.key)} />)}
          </div>
        </Row>
      </Section>

      <Section title="Visual review and the headless browser" desc="Contact sheets of the running game, and the one Chrome that the forge, the live link and the review share.">
        {!!flat.cc_review && (
          <Row label="Tell subagents too" hint="About 700 tokens for every agent fanned out.">
            <Check on={!!flat.cc_review_subagents} label={onOff(!!flat.cc_review_subagents)}
              onChange={(v) => setKey("cc_review_subagents", v, v ? "Subagents are told about visual review too." : "Subagents no longer carry the visual-review note.")} />
          </Row>
        )}
        <Row label="Review quality" hint="Draft is fast; high is for judging craft.">
          <Sel value={(flat.cc_review_quality || "normal") as string}
            options={[{ v: "draft", l: "Draft" }, { v: "normal", l: "Normal" }, { v: "high", l: "High" }]}
            onChange={(v) => setKey("cc_review_quality", v, "Review quality: " + v + ".")} />
        </Row>
        <Row label="Use the GPU" hint="Off renders in software: slower, but it works on a machine with no graphics driver.">
          <Check on={flat.cc_review_gpu !== false} label={onOff(flat.cc_review_gpu !== false)}
            onChange={(v) => setKey("cc_review_gpu", v, v ? "The browser uses the GPU." : "The browser renders in software.")} />
        </Row>
        <Row label="Close the browser after" hint="A browser nobody has used for this long is closed to free memory. The next call starts it again.">
          <Num value={p.browser_idle_min} min={1} max={1440} step={1} unit="min"
            onChange={(n) => setPref({ browser_idle_min: Math.round(n) }, "The browser closes after " + Math.round(n) + " idle minutes.", true)} />
        </Row>
      </Section>

      {!!saved && <div className="text-xs text-ok">{saved}</div>}
    </>
  );
}
