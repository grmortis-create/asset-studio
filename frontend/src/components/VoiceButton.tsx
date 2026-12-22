import { useEffect, useRef, useState } from "react";
import { Download, Loader2, Mic, Square } from "lucide-react";
import { api } from "../api/client";
import { cls } from "./ui";

type St = "idle" | "setup" | "recording" | "transcribing";

// The engine select, here and in Settings: one value per engine, and what each one saves.
export type VoiceProfile = "fast" | "small" | "local" | "groq" | "openai";
export const voiceProfile = (s: { engine?: string; model?: string }): VoiceProfile =>
  s.engine === "openai" || s.engine === "groq" || s.engine === "fast" ? s.engine : s.model === "small" ? "small" : "local";
export const voiceSettings = (v: string) => v === "groq" || v === "openai" || v === "fast" ? { voice_engine: v }
  : { voice_engine: "local", voice_model: v === "small" ? "small" : "large-v3" };

// On-device voice input: click once to start recording, click again to stop & transcribe. The first
// use installs the chosen local engine and downloads its model — the button shows that progress.
// task="translate" → English (any spoken language, incl. Greek); "transcribe" → keep the spoken language.
export function VoiceButton({ onText, task, className, onPreview, onTask }: {
  onPreview: (s:string)=>void; onTask: (s:string)=>void;
  onText: (t: string) => void; task: string; className?: string;
}) {
  const [st, setSt] = useState<St>("idle");
  const [ready, setReady] = useState(false);
  const [hint, setHint] = useState("");
  // Which engine is answering. "ready" means two different things: for the local engine it is
  // "the worker has the model loaded", for Groq it is "a key is saved". Reading only the local
  // flag left the button showing the Download icon forever on Groq — nothing was missing, and
  // clicking it started installing faster-whisper, which the cloud engine never uses.
  const [engine, setEngine] = useState("local");
  const cloud=engine==="groq"||engine==="openai";
  const [menu,setMenu]=useState(false);
  const [profile,setProfile]=useState("local");
  const [lang,setLang]=useState("en");
  const [live,setLive]=useState(()=>localStorage.getItem("voice-preview")!=="off");
  const previewReady=useRef(false);
  const fastPreview=useRef(false);     // the fast engine writes the drafts, so they can come sooner
  const finishPreview=useRef<()=>void>(()=>{});
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const stream = useRef<MediaStream | null>(null);
  const poll = useRef<number | null>(null);

  /** Is this engine usable right now? Local needs a loaded worker; Groq needs a saved key. */
  function usable(s: Awaited<ReturnType<typeof api.voiceStatus>>) {
    return s.engine==="openai"?!!s.openai_key:(s.engine || "local").toLowerCase() === "groq" ? !!s.groq_key : !!s.ready && (!s.loaded_model || s.loaded_model===s.model);
  }

  function sync() {
    return api.voiceStatus().then(s=>{
      setEngine(s.engine||"local");
      setProfile(voiceProfile(s));
      fastPreview.current=!!s.fast?.installed;
      setLang(s.language??"en");
      setReady(usable(s));
      previewReady.current=!!s.preview && s.installed;
    }).catch(()=>{});
  }
  useEffect(() => {
    // Re-read on focus as well as on mount: switching the engine in Settings happens in another
    // pane, and without this the button kept the readiness it was born with until a reload.
    sync();
    window.addEventListener("focus", sync);
    const iv = window.setInterval(sync, 10000);
    return () => {
      window.removeEventListener("focus", sync);
      window.clearInterval(iv);
      if (poll.current) window.clearInterval(poll.current);
      finishPreview.current();
      if(rec.current) rec.current.onstop=null;
      stream.current?.getTracks().forEach((t) => t.stop());
      onPreview("");
    };
  }, []);

  function stopPoll() { if (poll.current) { window.clearInterval(poll.current); poll.current = null; } }
  function pollReady() {
    if (poll.current) return;
    const tick = async () => {
      const s = await api.voiceStatus().catch(() => null);
      if (!s) return;
      setEngine((s.engine || "local").toLowerCase());
      if (s.engine==="openai"||(s.engine || "local").toLowerCase() === "groq") {
        // Nothing installs for the cloud engine — it is ready or it is missing a key.
        if (usable(s)) { setReady(true); setHint(""); setSt("idle"); }
        else setHint("Missing voice API key — add one in Settings → General → Voice input.");
        stopPoll();
        return;
      }
      if (s.installing) setHint((s.engine==="fast" && s.fast?.step) || "installing voice…");
      else if (s.loading) setHint("downloading model (one-time)…");
      if (s.install_error || s.worker_error) { setHint(s.install_error || s.worker_error); setSt("idle"); stopPoll(); return; }
      if (usable(s)) { previewReady.current=!!s.preview; setReady(true); setHint(""); setSt("idle"); stopPoll(); }
    };
    tick();
    poll.current = window.setInterval(tick, 2500);
  }

  // Keep the full recording independent of the provisional transcript. Each
  // snapshot starts with the WebM header and includes the words so far, so a
  // slow response never drops intervening audio or splits every word at a tick.
  function preview(stream: MediaStream) {
    if (!live) { onPreview("Recording · Live preview is off"); return; }
    if (!previewReady.current) {
      onPreview("Recording · Local preview unavailable. Check Voice input in Settings.");
      return;
    }
    let active = true;
    let busy = false;
    let committed = "";
    let current = "";
    let recorder: MediaRecorder;
    let timer: number;
    let parts: Blob[] = [];
    let started = 0;
    let pending = false;
    const show = (hint = "") => {
      if (active) onPreview([committed, current, hint].filter(Boolean).join(" ") || "Listening…");
    };
    const start = () => {
      recorder = new MediaRecorder(stream);
      parts = [];
      started = performance.now();
      recorder.ondataavailable = e => {
        if (active && e.data.size) parts.push(e.data);
      };
      recorder.onstop = () => {
        if (!active || !stream.active) return;
        const segment = new Blob(parts, {type:recorder.mimeType});
        start();
        void update(segment, true);
      };
      recorder.onerror = () => show("· Preview unavailable");
      recorder.start(200);
    };
    const update = async (blob: Blob, commit: boolean) => {
      busy = true;
      const r = await api.voiceTranscribe(blob, task, true).catch(()=>null);
      busy = false;
      if (!active) return;
      if (r?.text?.trim()) current = r.text.trim();
      if (commit) {
        committed = [committed, current].filter(Boolean).join(" ");
        current = "";
      }
      show(!r || r.error ? "· Preview unavailable, retrying…" : "");
      if (pending) tick();
    };
    const tick = () => {
      pending = true;
      if (!active || busy || !parts.length || recorder.state !== "recording") return;
      pending = false;
      if (performance.now() - started >= 10000) {
        busy = true;
        recorder.stop();
      } else {
        void update(new Blob(parts, {type:recorder.mimeType}), false);
      }
    };
    start();
    timer = window.setInterval(tick, fastPreview.current ? 700 : 1050);
    finishPreview.current = () => {
      active = false;
      clearInterval(timer);
      if (recorder.state === "recording") recorder.stop();
    };
  }

  async function startRec() {
    try {
      if (live && !previewReady.current) await sync();
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.current = s; chunks.current = [];
      const mr = new MediaRecorder(s);
      mr.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
      mr.onstop = async () => {
        finishPreview.current();
        stream.current?.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks.current, { type: mr.mimeType || "audio/webm" });
        setSt("transcribing");
        const r = await api.voiceTranscribe(blob, task).catch(() => null);
        setSt("idle");
        onPreview("");
        if (r?.text) onText(r.text.trim());
        else setHint(r?.error||"No speech detected. Try again.");
      };
      rec.current = mr; mr.start(); setSt("recording"); setHint("");
      onPreview("Listening…");
      try { preview(s); } catch { onPreview("Recording · Live preview unavailable on this device"); }
    } catch {
      stream.current?.getTracks().forEach(t=>t.stop());
      setSt("idle"); setHint("microphone blocked — allow mic access");
    }
  }

  function click() {
    setMenu(false);
    if (st === "recording") { if(rec.current?.state==="recording") rec.current.stop(); return; }
    if (st === "transcribing" || st === "setup") return;
    if (!ready) {
      // Only the local engine has anything to install. Calling voiceEnable() on Groq would start
      // a multi-GB faster-whisper download to fix a missing API key — the opposite of the point.
      if (cloud) {
        setHint("Missing voice API key — add one in Settings → General → Voice input.");
        return;
      }
      setSt("setup"); setHint("setting up voice…"); api.voiceEnable().catch(() => {}); pollReady(); return;
    }
    startRec();
  }

  const title = st === "recording" ? "Recording — click to stop & transcribe"
    : st === "transcribing" ? "Transcribing…"
    : st === "setup" ? (hint || "Setting up voice…")
    : ready ? `Voice input via ${engine==="openai"?"OpenAI API":engine === "groq" ? "Groq" : engine === "fast" ? "the fast local model" : "local Whisper"} — click to record `
              + `(${task === "translate" ? "→ English" : "as spoken"})`
    : cloud ? (hint || "Missing voice API key — add one in Settings → General → Voice input")
    : (hint || "Enable voice input (installs the local engine on first use)");

  const Icon = st === "recording" ? Square
    : (st === "transcribing" || st === "setup") ? Loader2
    // Download only ever makes sense for the local engine. On Groq a missing key is a settings
    // problem, so keep the mic and let the tooltip say what is wrong.
    : (ready || cloud) ? Mic : Download;

  return (
    <>
    {menu && <>
      <div className="fixed inset-0 z-40" onClick={()=>setMenu(false)} onContextMenu={e=>{e.preventDefault();setMenu(false)}}/>
      <div role="dialog" aria-label="Voice options" className="absolute right-2 bottom-12 z-50 card p-3 w-64 max-w-full max-h-[60vh] overflow-auto space-y-3 text-xs" onKeyDown={e=>{if(e.key==="Escape")setMenu(false)}}>
        <div className="flex items-center justify-between"><strong>Voice input</strong><button onClick={()=>setMenu(false)}>Done</button></div>
        <label className="block">Engine<select autoFocus className="input !text-xs mt-1" value={profile} onChange={async e=>{
          const v=e.target.value;
          try {
            await api.updateSettings(voiceSettings(v));
            if(v!=="groq"&&v!=="openai") await api.voiceEnable();
            setHint("");await sync();
            if(v==="fast") {setSt("setup");pollReady()}
          } catch {setHint("Could not change voice engine")}
        }}>
          <option value="fast">Local · Fast (no GPU)</option><option value="small">Local · Whisper Small</option><option value="local">Local · Whisper Large v3</option><option value="groq">Groq · Cloud</option><option value="openai">OpenAI · Paid API</option>
        </select></label>
        <label className="block">Spoken language<select className="input !text-xs mt-1" value={lang} onChange={async e=>{
          const v=e.target.value;await api.updateSettings({voice_language:v});setLang(v)
        }}>
          <option value="en">English</option><option value="el">Greek</option><option value="">Auto-detect</option>
        </select></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={task==="translate"} onChange={e=>onTask(e.target.checked?"translate":"transcribe")}/> Translate to English</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={live} onChange={e=>{setLive(e.target.checked);localStorage.setItem("voice-preview",e.target.checked?"on":"off")}}/> Live local preview</label>
        <p className="text-muted text-[11px]">Local previews are made on this PC. Cloud engines receive the final recording. Set up live previews and keys in Settings → General → Voice input.</p>
      </div>
    </>}
    <button type="button" onClick={click}
      onPointerEnter={()=>{if(engine==="fast"&&ready&&st==="idle") api.voiceEnable().catch(()=>{})}} onContextMenu={e=>{e.preventDefault();e.stopPropagation();if(st==="idle"){sync();setMenu(true)}}}
      title={(hint||title)+" · Right-click for voice options"} aria-label="voice input"
      className={cls(className,
        st === "recording" && "!text-danger !border-danger/50 !bg-danger/10",
        (st === "transcribing" || st === "setup") && "!text-brand")}>
      <Icon size={15} className={cls(
        (st === "transcribing" || st === "setup") && "animate-spin",
        st === "recording" && "animate-pulse")} />
    </button>
    </>
  );
}
