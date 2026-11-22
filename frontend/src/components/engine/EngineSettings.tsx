// THE ENGINE'S SETTINGS, IN THE ENGINE. One button in the header instead of a row of chips: the
// switches this window needs while you work, each with one plain line, and a link to every other
// engine setting on the Settings page. Window switches are this window's; the agent switches are
// the Studio's own settings, the same ones Settings → Studio engine shows.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Settings2 } from "lucide-react";
import { api } from "../../api/client";
import { cls } from "../ui";

export interface WindowSwitch { key: string; label: string; what: string; on: boolean; set: (v: boolean) => void }

const AGENT_SWITCHES: { key: string; label: string; what: string }[] = [
  { key: "cc_engine_on_demand", label: "Engine notes only with /SE",
    what: "On: agents are told about the engine only when your message starts with /SE, so every other chat costs no engine tokens. The switches below still decide what /SE gives." },
  { key: "cc_forge", label: "Agents build models in the engine",
    what: "Agents model in code on the engine's bench, and you watch every step here, live. Off: they use Blender, which this window cannot show." },
  { key: "cc_ops", label: "Modelling tools for agents",
    what: "Booleans, bevel, subdivision, remesh, unwrap, skin weights and hands, as Blender has them." },
  { key: "cc_live", label: "Agents can open the running game",
    what: "The live link: agents see, click and fix the game in its own page. The Game tab's agent view needs it." },
  { key: "cc_scene_edit", label: "Agents can move and place things in a game",
    what: "Move, rotate and place objects in the running game, with a picture of every change." },
];

const ENGINE_SWITCHES: { key: string; label: string; what: string }[] = [
  { key: "forge_checks", label: "Check symmetry, holes and gaps",
    what: "Say when a centred part sits to one side, a hole shows, or a part floats free." },
  { key: "forge_detail", label: "Close-ups of characters",
    what: "Face, head, hair and torso photographed close up beside the reference." },
  { key: "forge_colours", label: "Colour and size of every part", what: "Each part's colour and size against the reference." },
  { key: "scene_look", label: "A picture with every scene change", what: "An agent's move answers with a before / after picture." },
];

function Toggle({ on, onClick, label }: { on: boolean; onClick: () => void; label: string }) {
  return (
    <button role="switch" aria-checked={on} aria-label={label} onClick={onClick}
      className={cls("relative shrink-0 w-8 h-[18px] rounded-full transition-colors", on ? "bg-brand" : "bg-line")}>
      <span className={cls("absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-all", on ? "left-[16px]" : "left-[2px]")} />
    </button>
  );
}

function Row({ label, what, on, onClick }: { label: string; what: string; on: boolean; onClick: () => void }) {
  return (
    <div className="flex items-start gap-3 py-1.5">
      <div className="min-w-0 flex-1">
        <div className="text-[12px] text-text">{label}</div>
        <div className="text-[11px] text-muted leading-snug">{what}</div>
      </div>
      <Toggle on={on} onClick={onClick} label={label} />
    </div>
  );
}

export function EngineSettings({ windowSwitches }: { windowSwitches: WindowSwitch[] }) {
  const [open, setOpen] = useState(false);
  const [s, setS] = useState<Record<string, any> | null>(null);
  const [err, setErr] = useState("");
  const btn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    api.settings().then((r) => { setS(r); setErr(""); }).catch((e) => setErr(String(e?.message || e)));
  }, [open]);

  const flip = async (key: string, nested: boolean) => {
    if (!s) return;
    const now = nested ? !!(s.engine || {})[key] : !!s[key];
    const patch = nested ? { engine: { [key]: !now } } : { [key]: !now };
    setS(nested ? { ...s, engine: { ...(s.engine || {}), [key]: !now } } : { ...s, [key]: !now });
    try { await api.updateSettings(patch); } catch (e: any) { setErr(String(e?.message || e)); }
  };

  const openAll = () => {
    try { localStorage.setItem("settings-pane", "engine"); } catch { /* ignore */ }
    window.open("/settings", "_blank");
  };

  const r = btn.current?.getBoundingClientRect();
  return (
    <>
      <button ref={btn} onClick={() => setOpen((v) => !v)} title="Engine settings"
        className={cls("p-1.5 rounded-md hover:bg-panel2", open ? "text-text bg-panel2" : "text-muted")}>
        <Settings2 size={15} />
      </button>
      {open && r && createPortal(
        <>
          <div className="fixed inset-0 z-[1200]" onClick={() => setOpen(false)} />
          <div className="fixed z-[1210] w-[24rem] max-h-[80vh] overflow-y-auto card p-3 shadow-card"
            style={{ top: r.bottom + 6, left: Math.max(8, Math.min(r.right - 384, window.innerWidth - 392)) }}>
            <div className="text-[10px] uppercase tracking-wide text-muted mb-1">This window</div>
            {windowSwitches.map((w) => <Row key={w.key} label={w.label} what={w.what} on={w.on} onClick={() => w.set(!w.on)} />)}
            <div className="h-px bg-line my-2" />
            <div className="text-[10px] uppercase tracking-wide text-muted mb-1">Agents</div>
            {!s && !err && <div className="text-[11px] text-muted py-1">loading…</div>}
            {s && AGENT_SWITCHES.map((a) => <Row key={a.key} label={a.label} what={a.what} on={!!s[a.key]} onClick={() => flip(a.key, false)} />)}
            <div className="h-px bg-line my-2" />
            <div className="text-[10px] uppercase tracking-wide text-muted mb-1">What agents are shown</div>
            {s && ENGINE_SWITCHES.map((a) => <Row key={a.key} label={a.label} what={a.what} on={!!(s.engine || {})[a.key]} onClick={() => flip(a.key, true)} />)}
            {err && <div className="text-[11px] text-warn mt-1">{err}</div>}
            <button onClick={openAll} className="mt-3 w-full chip justify-center flex items-center gap-1.5 hover:text-text">
              <ExternalLink size={12} /> All engine settings
            </button>
          </div>
        </>,
        document.body,
      )}
    </>
  );
}
