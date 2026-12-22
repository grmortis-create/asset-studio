"""Fast local dictation: Cohere Transcribe 2 Nano on transcribe.cpp, on the CPU.

WHY. The idea and the engine come from T3 Code (MIT, github.com/pingdotgg/t3code), which runs its
dictation this way. Measured on this PC (2026-12-22, 12 public FLEURS clips per language):

    engine                      English errors   Greek errors   time per 8 s clip
    this one, CPU, 0 MB VRAM         3.7 %            5.7 %       0.20 - 0.28 s
    Whisper large-v3, GPU            4.2 %            7.9 %       0.68 - 1.36 s
    Whisper small, GPU               7.9 %           23.8 %       0.22 - 0.42 s

So it is at least as good as the big Whisper, faster, and it leaves the video memory to the 3D work.

WHAT IT CANNOT DO. It writes the language it hears; it has no translate task. voice.py therefore
keeps Whisper for "Greek speech -> English text": `transcribe()` returns None when a clip needs that.

HOW. Its own small venv (av + numpy + transcribe-cpp, prebuilt wheels, no compiler) and two model
files from Hugging Face, each pinned to a revision and checked against its SHA-256. One worker process
keeps the model loaded and answers JSON lines, like the Whisper worker in voice.py. Audio never leaves
the PC.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Optional

from .config import DATA_DIR, settings

_NF = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
_VENV_DIR = DATA_DIR / "tools" / "voice-fast-venv"
_MODEL_DIR = DATA_DIR / "tools" / "voice-fast-models"
_LOG = DATA_DIR / "voice.log"
PACKAGES = ("transcribe-cpp==0.6.0", "av", "numpy")
NAME = "Cohere Transcribe 2 Nano"

# (file, repository, revision, bytes, sha256). Apache-2.0 and MIT.
MODEL = ("cohere-transcribe-2.0-nano-Q8_0.gguf", "handy-computer/cohere-transcribe-2.0-nano-gguf",
         "e964315c3683c5c767418452ccce0819f455ac11", 527_797_280,
         "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89")
VAD = ("silero-vad-v6.2-F32.gguf", "handy-computer/silero-vad-v6.2-gguf",
       "97bbd75179f535e4708bccdf61e9278b8b60dfc7", 1_241_056,
       "0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6")
LANGUAGES = frozenset(("en", "fr", "de", "it", "es", "pt", "el", "nl", "pl", "zh", "ja", "ko", "vi", "ar"))

_lock = threading.Lock()      # install state
_wlock = threading.Lock()     # one request at a time
_INSTALL: dict = {"installing": False, "error": "", "step": ""}
_W: dict = {"proc": None, "error": "", "last_use": 0.0}
_reaper = False

# The marker lets voice.reap_orphans find a worker that a crashed backend left behind.
_WORKER_SRC = r'''# ASSET_STUDIO_VOICE_WORKER fast
import sys, json, os
import av, numpy as np
import transcribe_cpp as t

def out(o):
    sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()

RATE = 16000
def decode(path):
    res = av.AudioResampler(format="flt", layout="mono", rate=RATE); parts = []
    with av.open(path) as c:
        try:
            for f in c.decode(audio=0):
                parts += [x.to_ndarray().reshape(-1) for x in res.resample(f)]
        except av.error.FFmpegError:
            pass                      # a live preview is a cut-off recording: keep what decoded
    parts += [x.to_ndarray().reshape(-1) for x in res.resample(None)] if parts else []
    return np.concatenate(parts).astype(np.float32) if parts else np.zeros(0, np.float32)

def speech(pcm):
    """The clip without its long silences. The model invents words for silence, so a clip with no
    speech must never reach it."""
    pad, keep = RATE // 4, []
    for s in vad.run(pcm).segments:
        a, b = max(0, s.start_sample - pad), min(len(pcm), s.end_sample + pad)
        if keep and a <= keep[-1][1] + RATE // 2:
            keep[-1][1] = b           # a short pause stays: it is where the punctuation comes from
        else:
            keep.append([a, b])
    return np.concatenate([pcm[a:b] for a, b in keep]) if keep else None

try:
    # 8 threads: more only burns CPU (measured: 8 -> 0.24 s, 16 -> 0.26 s at twice the CPU time)
    n = max(1, min(8, (os.cpu_count() or 4) // 2))
    model = t.Model(sys.argv[1], backend="cpu"); asr = model.session(n_threads=n)
    vadm = t.Model(sys.argv[2], backend="cpu"); vad = vadm.vad_session(n_threads=1)
except Exception as e:
    out({"ready": False, "error": str(e)[:300]}); sys.exit(1)
out({"ready": True})

for line in sys.stdin:
    try:
        req = json.loads(line)
    except Exception:
        continue
    try:
        pcm = speech(decode(req["audio"]))
        if pcm is None:
            out({"text": ""}); continue
        out({"text": asr.run(pcm, language=req.get("language") or None).text.strip()})
    except Exception as e:
        out({"error": str(e)[:300]})
'''


def _py() -> Path:
    return _VENV_DIR / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _file(spec: tuple) -> Path:
    return _MODEL_DIR / spec[0]


def installed() -> bool:
    """Cheap enough for a poll: the files are there with their full size. A file only gets its real
    name after its checksum was right (see _download)."""
    try:
        return (_py().exists() and (_VENV_DIR / "ok").exists()
                and all(_file(s).stat().st_size == s[3] for s in (MODEL, VAD)))
    except OSError:
        return False


def status() -> dict:
    p = _W["proc"]
    return {"installed": installed(), "installing": bool(_INSTALL["installing"]), "step": _INSTALL["step"],
            "install_error": _INSTALL["error"], "worker_error": _W["error"], "name": NAME,
            "running": p is not None and p.poll() is None}


# --- install -----------------------------------------------------------------
def ensure_installed() -> bool:
    """True when it is ready to use; otherwise starts the install in the background."""
    if installed():
        return True
    with _lock:
        if not _INSTALL["installing"]:
            _INSTALL.update(installing=True, error="", step="starting")
            threading.Thread(target=_do_install, daemon=True).start()
    return False


def _run(args: list[str], timeout: int) -> None:
    r = subprocess.run(args, timeout=timeout, creationflags=_NF, capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout or "command failed").strip()[-400:])


def _do_install() -> None:
    try:
        ok = _VENV_DIR / "ok"
        if not (_py().exists() and ok.exists()):
            _INSTALL["step"] = "installing the speech engine"
            _VENV_DIR.parent.mkdir(parents=True, exist_ok=True)
            if not _py().exists():
                _run([sys.executable, "-m", "venv", str(_VENV_DIR)], 180)
            _run([str(_py()), "-m", "pip", "install", "--quiet", "--disable-pip-version-check",
                  "--only-binary=:all:", *PACKAGES], 900)
            _run([str(_py()), "-c", "import av, numpy, transcribe_cpp"], 120)
            ok.write_text("\n".join(PACKAGES), encoding="utf-8")
        for spec in (VAD, MODEL):
            _download(spec)
        _INSTALL.update(error="", step="")
    except Exception as e:
        _INSTALL.update(error=(str(e) or type(e).__name__)[:400], step="")
    finally:
        _INSTALL["installing"] = False


def _download(spec: tuple) -> None:
    name, repo, rev, size, sha = spec
    dest = _file(spec)
    if dest.exists() and dest.stat().st_size == size:
        return
    import httpx
    _MODEL_DIR.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(".part")
    h, got = hashlib.sha256(), 0
    try:
        with httpx.stream("GET", f"https://huggingface.co/{repo}/resolve/{rev}/{name}",
                          follow_redirects=True, timeout=httpx.Timeout(60.0, connect=20.0)) as r:
            r.raise_for_status()
            with open(part, "wb") as f:
                for block in r.iter_bytes(1 << 20):
                    got += len(block)
                    if got > size:
                        break
                    h.update(block)
                    f.write(block)
                    _INSTALL["step"] = f"downloading the speech model {got * 100 // size}%"
        if got != size or h.hexdigest() != sha:
            raise RuntimeError("The speech model did not download correctly. Try again.")
        os.replace(part, dest)
    finally:
        if part.exists():
            part.unlink()


# --- worker --------------------------------------------------------------------
def _start() -> Optional[subprocess.Popen]:
    """The running worker, started if necessary (about half a second). Call with _wlock held."""
    global _reaper
    p = _W["proc"]
    if p is not None and p.poll() is None:
        return p
    log = open(_LOG, "ab", buffering=0)
    try:
        p = subprocess.Popen([str(_py()), "-u", "-c", _WORKER_SRC, str(_file(MODEL)), str(_file(VAD))],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                             creationflags=_NF, text=True, encoding="utf-8")
    finally:
        log.close()
    o = _read(p)
    if not o.get("ready"):
        _W.update(proc=None, error=o.get("error") or "The speech engine did not start.")
        return None
    _W.update(proc=p, error="", last_use=time.time())
    if not _reaper:
        _reaper = True
        threading.Thread(target=_reap_idle, daemon=True).start()
    return p


def _read(p: subprocess.Popen) -> dict:
    """The next JSON line; {} when the worker ended."""
    while True:
        line = p.stdout.readline()
        if not line:
            return {}
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if isinstance(o, dict):
            return o


def warm() -> None:
    """Load the model ahead of the first words. Does nothing when it is not installed."""
    if installed():
        def go() -> None:
            with _wlock:
                _start()
        threading.Thread(target=go, daemon=True).start()


def _ask(path: str, language: str) -> dict:
    with _wlock:
        p = _start()
        if p is None:
            return {"error": "Voice model failed to load: " + _W["error"]}
        _W["last_use"] = time.time()
        try:
            p.stdin.write(json.dumps({"audio": path, "language": language}) + "\n")
            p.stdin.flush()
            o = _read(p)
        except OSError:
            o = {}
        if not o:
            _W["proc"] = None
            return {"error": "Voice worker stopped unexpectedly. Try again."}
        return o


def is_greek(text: str) -> bool:
    """Is most of this text in Greek letters?"""
    letters = [c for c in text if c.isalpha()]
    return bool(letters) and sum("\u0370" <= c <= "\u03ff" or "\u1f00" <= c <= "\u1fff"
                                 for c in letters) * 2 > len(letters)


def transcribe(audio: bytes, filename: str, task: str, language: str, preview: bool = False) -> Optional[dict]:
    """{'text','language'} or {'error'}; None when only Whisper can do this clip.

    "translate" with English as the spoken language needs no translation, so it runs here. The clip
    is first heard with no language set: Greek letters mean that this one was spoken in Greek after
    all, and Whisper translates it, as before. Then it is written with English pinned, because an
    accent can push an unpinned model into another language."""
    if language and language not in LANGUAGES:
        return None
    if task == "translate" and language != "en":
        return None
    fd, tmp = tempfile.mkstemp(suffix=os.path.splitext(filename)[1] or ".webm", dir=str(DATA_DIR))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(audio)
        if task == "translate":
            heard = _ask(tmp, "")
            if heard.get("error"):
                return heard
            if is_greek(heard["text"]):
                return None
            if preview or not heard["text"]:
                return _answer(heard, "en")
        return _answer(_ask(tmp, language), language)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def _answer(o: dict, language: str) -> dict:
    return o if o.get("error") else {"text": o.get("text") or "", "language": language}


def _stop() -> None:
    p, _W["proc"] = _W["proc"], None
    if p is None:
        return
    for end in (p.stdin.close, p.terminate):
        try:
            end()
        except OSError:
            pass


def _reap_idle() -> None:
    """Free the ~600 MB of RAM after voice has been idle; the next use loads it again."""
    while True:
        time.sleep(20)
        try:
            secs = float(settings.get("voice_idle_unload_seconds", 180) or 0)
        except (TypeError, ValueError):
            secs = 180.0
        if secs > 0 and _W["proc"] is not None and time.time() - _W["last_use"] > secs:
            with _wlock:
                if time.time() - _W["last_use"] > secs:
                    _stop()


def worker_pid() -> int:
    p = _W["proc"]
    return p.pid if p is not None else -1


def shutdown() -> None:
    _stop()
