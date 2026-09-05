import { useEffect, useRef, useState } from "react";
import { Download, Loader2, Mic, Square } from "lucide-react";
import { api } from "../api/client";
import { cls } from "./ui";

type St = "idle" | "setup" | "recording" | "transcribing";

// On-device voice input: click once to start recording, click again to stop & transcribe. The first
// use installs faster-whisper (local Whisper) and downloads the model — the button shows that progress.
// task="translate" → English (any spoken language, incl. Greek); "transcribe" → keep the spoken language.
export function VoiceButton({ onText, task, className }: {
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
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const stream = useRef<MediaStream | null>(null);
  const poll = useRef<number | null>(null);

  /** Is this engine usable right now? Local needs a loaded worker; Groq needs a saved key. */
  function usable(s: { engine?: string; ready?: boolean; groq_key?: boolean }) {
    return (s.engine || "local").toLowerCase() === "groq" ? !!s.groq_key : !!s.ready;
  }

  useEffect(() => {
    // Re-read on focus as well as on mount: switching the engine in Settings happens in another
    // pane, and without this the button kept the readiness it was born with until a reload.
    const sync = () => api.voiceStatus().then((s) => {
      setEngine((s.engine || "local").toLowerCase());
      setReady(usable(s));
    }).catch(() => {});
    sync();
    window.addEventListener("focus", sync);
    const iv = window.setInterval(sync, 10000);
    return () => {
      window.removeEventListener("focus", sync);
      window.clearInterval(iv);
      if (poll.current) window.clearInterval(poll.current);
      stream.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  function stopPoll() { if (poll.current) { window.clearInterval(poll.current); poll.current = null; } }
  function pollReady() {
    if (poll.current) return;
    const tick = async () => {
      const s = await api.voiceStatus().catch(() => null);
      if (!s) return;
      setEngine((s.engine || "local").toLowerCase());
      if ((s.engine || "local").toLowerCase() === "groq") {
        // Nothing installs for the cloud engine — it is ready or it is missing a key.
        if (s.groq_key) { setReady(true); setHint(""); setSt("idle"); }
        else setHint("No Groq key — add one in Settings → General → Voice input.");
        stopPoll();
        return;
      }
      if (s.installing) setHint("installing voice…");
      else if (s.loading) setHint("downloading model (one-time)…");
      if (s.install_error || s.worker_error) { setHint(s.install_error || s.worker_error); setSt("idle"); stopPoll(); return; }
      if (s.ready) { setReady(true); setHint(""); setSt("idle"); stopPoll(); }
    };
    tick();
    poll.current = window.setInterval(tick, 2500);
  }

  async function startRec() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.current = s; chunks.current = [];
      const mr = new MediaRecorder(s);
      mr.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
      mr.onstop = async () => {
        stream.current?.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks.current, { type: mr.mimeType || "audio/webm" });
        setSt("transcribing");
        const r = await api.voiceTranscribe(blob, task).catch(() => null);
        setSt("idle");
        if (r?.text) onText(r.text.trim());
        else if (r?.error) setHint(r.error);
      };
      rec.current = mr; mr.start(); setSt("recording"); setHint("");
    } catch {
      setSt("idle"); setHint("microphone blocked — allow mic access");
    }
  }

  function click() {
    if (st === "recording") { rec.current?.stop(); return; }
    if (st === "transcribing" || st === "setup") return;
    if (!ready) {
      // Only the local engine has anything to install. Calling voiceEnable() on Groq would start
      // a multi-GB faster-whisper download to fix a missing API key — the opposite of the point.
      if (engine === "groq") {
        setHint("No Groq key — add one in Settings → General → Voice input.");
        return;
      }
      setSt("setup"); setHint("setting up voice…"); api.voiceEnable().catch(() => {}); pollReady(); return;
    }
    startRec();
  }

  const title = st === "recording" ? "Recording — click to stop & transcribe"
    : st === "transcribing" ? "Transcribing…"
    : st === "setup" ? (hint || "Setting up voice…")
    : ready ? `Voice input via ${engine === "groq" ? "Groq" : "local Whisper"} — click to record `
              + `(${task === "translate" ? "→ English" : "as spoken"})`
    : engine === "groq" ? (hint || "No Groq key — add one in Settings → General → Voice input")
    : (hint || "Enable voice input (installs local Whisper on first use)");

  const Icon = st === "recording" ? Square
    : (st === "transcribing" || st === "setup") ? Loader2
    // Download only ever makes sense for the local engine. On Groq a missing key is a settings
    // problem, so keep the mic and let the tooltip say what is wrong.
    : (ready || engine === "groq") ? Mic : Download;

  return (
    <button type="button" onClick={click} title={title} aria-label="voice input"
      className={cls(className,
        st === "recording" && "!text-danger !border-danger/50 !bg-danger/10",
        (st === "transcribing" || st === "setup") && "!text-brand")}>
      <Icon size={15} className={cls(
        (st === "transcribing" || st === "setup") && "animate-spin",
        st === "recording" && "animate-pulse")} />
    </button>
  );
}
