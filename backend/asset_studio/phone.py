"""The Studio on your phone: a small, separate door with a lock.

THE MAIN PORT HAS NO LOGIN, so it must never face the network: whoever reaches it runs agents on this
PC. The phone therefore gets its own server on its own port, off until the user switches it on, and
that server knows only what a phone needs: list the chats, read one, send to one, stop one. Nothing
else of the Studio exists there, not even behind an error.

PAIRING. Settings -> Phone makes a code. It works once, for five minutes, and a few wrong guesses kill
it. The phone trades it for a random key of its own, kept in an HttpOnly cookie; this PC keeps only the
key's SHA-256. Every Studio makes its own codes, so a phone can only reach the PC that paired it.
Removing a phone in Settings locks it out at its next request.

WHO CAN KNOCK. Private addresses: the home network and Tailscale (100.64.0.0/10). A port that a router
forwards by accident still answers nobody from the internet. The name in the Host header must be an IP,
this PC's own name, or the one public name the user switched on (phone_away.py). That stops a web page
from reaching in through a renamed domain.

WHAT IT DOES NOT PROTECT AGAINST. At home without the public address the page is plain HTTP, like every
address on a home network, so someone on the same Wi-Fi with the right tools could listen.

WHICH SETTINGS A MESSAGE USES. The same as the last one sent in that folder from the PC (note_send): a
send with another model or approval mode restarts the session with them, so a phone must not guess.
"""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import os
import re
import secrets
import socket
import threading
import time
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from .config import DATA_DIR, settings

WEB = Path(__file__).with_name("phone_web")
_DIR = DATA_DIR / "phone"
_DEVICES = _DIR / "devices.json"
_LAST = _DIR / "last_send.json"
COOKIE = "studio_phone"
KEY_DAYS = 180
CODE_LIFE = 300.0
CODE_TRIES = 8                      # wrong guesses, from anybody, before the code dies
ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"      # nothing that reads like something else
MAX_BODY = 200_000
MAX_SOUND = 6_000_000                # three minutes of speech from any phone
LANGUAGES = ("el", "en")
HOLD = 20.0                          # how long an open chat waits for something new

_lock = threading.RLock()
_code: dict = {"value": "", "until": 0.0, "wrong": 0}
_server: dict = {"srv": None, "thread": None, "error": ""}


# --- small files -----------------------------------------------------------------
def _load(path: Path) -> dict:
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1), encoding="utf-8")
    os.replace(tmp, path)


# --- pairing -----------------------------------------------------------------------
def new_code() -> dict:
    """A fresh code; the one before it stops working."""
    with _lock:
        _code.update(value="".join(secrets.choice(ALPHABET) for _ in range(8)),
                     until=time.time() + CODE_LIFE, wrong=0)
        return {"code": _code["value"][:4] + "-" + _code["value"][4:], "seconds": int(CODE_LIFE)}


def drop_code() -> None:
    with _lock:
        _code.update(value="", until=0.0, wrong=0)


def pair(code: str, name: str, ip: str) -> Optional[str]:
    """The key for a new phone, or None. The code is gone after the first right answer."""
    given = re.sub(r"[^A-Z0-9]", "", (code or "").upper())
    with _lock:
        if not _code["value"] or time.time() > _code["until"]:
            drop_code()
            return None
        if not secrets.compare_digest(given, _code["value"]):
            _code["wrong"] += 1
            if _code["wrong"] >= CODE_TRIES:
                drop_code()
            return None
        drop_code()
        key = secrets.token_urlsafe(32)
        devices = _load(_DEVICES)
        now = time.time()
        devices[secrets.token_hex(6)] = {
            "name": re.sub(r"[^\w .()'-]", "", name or "")[:40].strip() or "Phone",
            "hash": hashlib.sha256(key.encode()).hexdigest(), "paired": now, "seen": now, "ip": ip}
        _save(_DEVICES, devices)
        return key


def device_for(key: str, ip: str = "") -> Optional[dict]:
    if not key:
        return None
    h = hashlib.sha256(key.encode()).hexdigest()
    with _lock:
        devices = _load(_DEVICES)
        for did, d in devices.items():
            if secrets.compare_digest(str(d.get("hash") or ""), h):
                now = time.time()
                if now - float(d.get("paired") or 0) > KEY_DAYS * 86400:
                    return None
                if now - float(d.get("seen") or 0) > 60 or (ip and ip != d.get("ip")):
                    d.update(seen=now, ip=ip or d.get("ip"))
                    _save(_DEVICES, devices)
                return {"id": did, "name": d.get("name") or "Phone"}
    return None


def devices() -> list[dict]:
    return sorted(({"id": i, "name": d.get("name"), "paired": d.get("paired"), "seen": d.get("seen"), "ip": d.get("ip")}
                   for i, d in _load(_DEVICES).items()), key=lambda d: -(d["seen"] or 0))


def forget(device_id: str) -> bool:
    with _lock:
        all_ = _load(_DEVICES)
        if all_.pop(device_id, None) is None:
            return False
        _save(_DEVICES, all_)
        return True


# --- which settings a message uses ---------------------------------------------------
def note_send(project_id: str, agent: str, model: str, mode: str, effort: str) -> None:
    """cc_session.send calls this for every accepted message. Never raises."""
    try:
        key = project_id.lower() + "|" + agent
        row = {"model": model or "default", "mode": mode or "acceptEdits", "effort": effort or "default"}
        with _lock:
            d = _load(_LAST)
            if d.get(key) != row:
                d.pop(key, None)
                d[key] = row
                _save(_LAST, dict(list(d.items())[-400:]))
    except Exception:
        pass


def send_settings(project_id: str, agent: str) -> dict:
    row = _load(_LAST).get(project_id.lower() + "|" + agent)
    if row:
        return row
    from . import cc_session
    live = cc_session._live.get(project_id if agent == "claude" else f"{agent}--{project_id}")
    sig = getattr(live, "sig", None)
    if isinstance(sig, tuple) and len(sig) > 5:
        return {"model": sig[2], "mode": sig[3], "effort": sig[5]}
    prefs = settings.get("ui_prefs") or {}
    return {"model": prefs.get("cc-model-" + agent) or "default",
            "mode": prefs.get("cc-mode-" + agent) or ("full" if agent == "codex" else "acceptEdits"),
            "effort": prefs.get("cc-effort-" + agent) or "default"}


# --- what the phone sees ----------------------------------------------------------------
_TAG = re.compile(r"<[^>\n]{1,80}>")


def _projects() -> dict[str, dict]:
    """Every chat the phone may name, by its canonical id. An id that is not here does not exist."""
    from . import mission, workspace
    out: dict[str, dict] = {}
    for p in mission.overview().get("projects") or []:
        if p.get("exists") and p.get("path"):
            out.setdefault(workspace._claude_id(p["path"]), p)
    return out


def chats() -> list[dict]:
    from . import cc_session
    live = {k.lower(): v for k, v in (cc_session.live_status().get("work") or {}).items()}
    rows = []
    for pid, p in _projects().items():
        work = live.get(pid.lower())
        last = str(p.get("last_summary") or "")
        rows.append({"id": pid, "name": p.get("name") or pid, "at": p.get("last_activity") or 0,
                     "state": "working" if work else "asks" if p.get("awaiting_input") else "idle",
                     "doing": str((work or {}).get("activity") or "")[:90],
                     "last": "" if _TAG.match(last) else last[:140]})
    order = {"asks": 0, "working": 1, "idle": 2}
    return sorted(rows, key=lambda r: (order[r["state"]], -r["at"]))[:80]


def _chat(pid: str) -> tuple[dict, str, str]:
    """(project, agent, feed id) of a chat, or 404."""
    from . import mission
    p = _projects().get(pid)
    if not p:
        raise HTTPException(404, "This chat does not exist.")
    agent = mission.last_agent_for(p["path"])
    agent = (agent.get("working") or [agent.get("agent")])[0] or "claude"
    return p, agent, pid if agent == "claude" else f"{agent}--{pid}"


_KEEP = {"user": ("text", "at", "btw"), "text": ("text", "at"), "question": ("text", "options", "at")}
_BAD = re.compile(r"error|exception|denied|not found|failed|cannot|no such", re.I)


def _clip(text, n: int) -> str:
    text = str(text or "").strip()
    return text if len(text) <= n else text[:n] + "…"


def _step(e: dict) -> dict:
    """One line of a step box, small enough for a phone, with the start of what a tap opens."""
    if e["kind"] == "agent":
        a = e.get("agent") or {}
        run, now = bool(a.get("running")), a.get("activity") or {}
        return {"title": "Agent", "what": _clip(a.get("description") or a.get("agent_type"), 160), "at": e.get("at"),
                "ok": None if run else a.get("status") != "failed", "out": _clip(a.get("result"), 700),
                "note": _clip(f"{now.get('tool') or ''} {now.get('detail') or ''}", 60) if run else ""}
    row = {"title": e.get("title") or e.get("tool") or "", "at": e.get("at"),
           "what": _clip(e.get("subtitle") or str(e.get("command") or "").split("\n")[0], 160),
           "cmd": _clip(e.get("command"), 500)}
    diff = e.get("diff") or {}
    if diff:
        row.update(add=diff.get("added") or 0, rem=diff.get("removed") or 0,
                   diff=[{"t": h.get("t"), "s": str(h.get("s") or "")[:160]} for h in (diff.get("hunks") or [])[:24]])
    if e.get("ok") is False:
        row["ok"] = False
    return row


def _answer(step: dict, r: dict) -> None:
    lines = [ln.strip() for ln in str(r.get("text") or "").split("\n") if ln.strip()]
    step["ok"] = r.get("ok") is not False
    step["out"] = _clip(r.get("text"), 700)
    if not step["ok"]:
        step["err"] = _clip(([ln for ln in lines if _BAD.search(ln)] or lines or ["failed"])[-1], 160)
    elif lines:
        step["note"] = lines[0] if len(lines) == 1 and len(lines[0]) <= 40 else \
            f"{len(lines)} line" + ("s" if len(lines) > 1 else "")


def compact(lines: list[dict]) -> list[dict]:
    """The Studio's compact chat: everything between two answers is one box of steps.

    Which output belongs to which step follows steps.ts: a run of N outputs answers the LAST N tools
    before it, in order. (Codex and DeepSeek record none for a Read.)"""
    rows: list[dict] = []
    box: Optional[dict] = None
    calls: list[dict] = []
    outs: list[dict] = []

    def settle() -> None:
        n = min(len(calls), len(outs))
        if n:
            for step, r in zip(calls[-n:], outs[-n:]):
                _answer(step, r)
        if outs:
            calls.clear()
            outs.clear()

    for e in lines:
        kind = e.get("kind")
        if kind == "result":
            outs.append(e)
            if box is not None:
                box["to"] = e.get("at") or box["to"]
            continue
        settle()
        if kind in _KEEP:
            calls.clear()
            box = None
            rows.append({"kind": kind, **{k: e[k] for k in _KEEP[kind] if e.get(k) not in (None, "")}})
        elif kind in ("tool", "agent", "thinking"):
            if box is None:
                box = {"kind": "steps", "steps": [], "thought": 0, "from": e.get("at") or 0, "to": 0}
                rows.append(box)
            box["to"] = e.get("at") or box["to"]
            if kind == "thinking":
                box["thought"] += int(e.get("tokens") or 0)
                if str(e.get("text") or "").strip():
                    box["steps"].append({"say": _clip(e["text"], 4000), "at": e.get("at")})
                continue
            box["steps"].append(_step(e))
            if kind == "tool":
                calls.append(box["steps"][-1])
    settle()
    return [r for r in rows if r["kind"] != "steps" or r["steps"] or r["thought"]]


def feed(pid: str, limit: int) -> dict:
    from . import cc_session, mission
    p, agent, fid = _chat(pid)
    limit = max(20, min(limit, 1000))
    d = mission.project_feed(fid, limit)
    rows = compact(d.get("lines") or [])
    live = {}
    if agent == "codex":
        work = (cc_session.live_status().get("work") or {}).get(pid) or {}
        live = {"activity": work.get("activity"), "elapsed": work.get("elapsed")}
    elif d.get("working"):
        live = cc_session.live_state(fid)
    return {"name": p.get("name"), "agent": agent, "working": bool(d.get("working")), "rows": rows,
            # Fewer rows than asked is not yet the beginning: the reader also stops at a file size.
            "more": len(d.get("lines") or []) >= limit * 0.4 and limit < 1000,
            "doing": str(live.get("activity") or "")[:120], "elapsed": live.get("elapsed") or 0,
            "typing": str(live.get("text") or "")[-6000:] if live.get("kind") == "text" else ""}


# --- the server the phone talks to ----------------------------------------------------------
_HEADERS = {
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                               "connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; "
                               "frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
}
_TAILNET = ipaddress.ip_network("100.64.0.0/10")


def private_ip(text: str) -> bool:
    try:
        ip = ipaddress.ip_address((text or "").split("%")[0])
    except ValueError:
        return False
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return ip.is_loopback or ip.is_link_local or (ip.is_private and not ip.is_unspecified) \
        or (ip.version == 4 and ip in _TAILNET)


def _away(request: Request) -> bool:
    """Through the public address: Tailscale on this PC hands it over, with the name kept."""
    from . import phone_away
    name = phone_away.host()
    return bool(name) and request.headers.get("host", "").lower() == name \
        and bool(request.client) and request.client.host == "127.0.0.1"


def _ip(request: Request) -> str:
    if _away(request):
        return (request.headers.get("x-forwarded-for") or "").split(",")[-1].strip()[:45] or "away"
    return request.client.host if request.client else ""


def _host_ok(host: str) -> bool:
    name = re.sub(r":\d+$", "", (host or "").strip().lower()).strip("[]")
    own = socket.gethostname().lower()
    return private_ip(name) or name in ("localhost", own, own + ".local")


app = FastAPI(title="Studio phone", docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(GZipMiddleware, minimum_size=800)      # a phone reads this over mobile data


@app.middleware("http")
async def _guard(request: Request, call_next):
    ip = _ip(request)
    no = None
    if not _away(request) and (not private_ip(ip) or not _host_ok(request.headers.get("host", ""))):
        no = (403, "Not allowed.")
    elif request.method not in ("GET", "HEAD"):
        size = request.headers.get("content-length", "")
        if not size.isdigit() or int(size) > (MAX_SOUND if request.url.path == "/api/voice" else MAX_BODY):
            no = (413, "Too long.")
        elif request.headers.get("x-studio-phone") != "1":     # a header no foreign page can add
            no = (403, "Not allowed.")
    if no is None and request.url.path.startswith("/api/") and request.url.path != "/api/pair":
        # Off the loop: it reads a file.
        import anyio
        who = await anyio.to_thread.run_sync(device_for, request.cookies.get(COOKIE, ""), ip)
        if who is None:
            no = (401, "Connect this phone first.")
        request.state.device = who
    res = JSONResponse({"error": no[1]}, no[0]) if no else await call_next(request)
    for k, v in _HEADERS.items():
        res.headers[k] = v
    return res


class PairBody(BaseModel):
    code: str = Field(max_length=40)
    name: str = Field("", max_length=80)


class TextBody(BaseModel):
    text: str = Field(max_length=60_000)


@app.post("/api/pair")
def _pair(body: PairBody, request: Request):
    key = pair(body.code, body.name, _ip(request))
    if not key:
        time.sleep(0.7)
        raise HTTPException(403, "This code is wrong or too old. Make a new one in Settings.")
    res = JSONResponse({"ok": True})
    res.set_cookie(COOKIE, key, max_age=KEY_DAYS * 86400, httponly=True, samesite="strict", path="/",
                   secure=_away(request))
    return res


@app.get("/api/chats")
def _chats():
    return {"pc": socket.gethostname(), "chats": chats()}


def _mark(x) -> str:
    return hashlib.sha1(json.dumps(x, default=str).encode()).hexdigest()[:16]


@app.get("/api/chats/{pid}")
async def _feed(pid: str, request: Request, limit: int = 200, have: str = "", seen: str = ""):
    """The chat, live. The phone names what it shows (`seen`) and the answer waits until that is out of
    date, so a new step is on the phone one trip after it happens instead of at the next question.
    `have` names the rows it holds: they are sent only when they changed."""
    import anyio
    end = time.monotonic() + HOLD
    while True:
        d = await anyio.to_thread.run_sync(feed, pid, limit)
        d["v"] = _mark(d["rows"])
        d["seen"] = _mark([d["v"], d["working"], d["doing"], d["typing"], d["name"], d["agent"]])
        if d["seen"] != seen or time.monotonic() > end or await request.is_disconnected():
            break
        await asyncio.sleep(0.3 if d["working"] else 1.0)
    if have == d["v"]:
        del d["rows"]
    return d


@app.post("/api/chats/{pid}/send")
def _send(pid: str, body: TextBody):
    from . import cc_session
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "Write a message first.")
    p, agent, _ = _chat(pid)
    s = send_settings(pid, agent)
    r = cc_session.send(pid, text, s["model"], s["mode"], effort=s["effort"], agent=agent, path=p["path"])
    return {"ok": True} if r.get("ok") else JSONResponse(
        {"error": str(r.get("error") or "The message was not sent.")[:400]}, 409)


@app.post("/api/chats/{pid}/stop")
def _stop(pid: str):
    from .routers.mission import cancel_send
    _, agent, fid = _chat(pid)
    cancel_send(pid if agent == "codex" else fid, "codex" if agent == "codex" else "")
    return {"ok": True}


@app.post("/api/voice")
async def _voice(request: Request, lang: str = "en"):
    """Speech to text, written in the language that was spoken. It runs on this PC, whichever engine
    the desktop uses. An empty clip only wakes the model, while the user is still talking."""
    import anyio
    from . import voice_fast
    if lang not in LANGUAGES:
        raise HTTPException(400, "Greek or English.")
    sound = await request.body()
    if not await anyio.to_thread.run_sync(voice_fast.ensure_installed):
        return JSONResponse({"error": "The voice model installs on your PC now. Try again in a minute."}, 409)
    if not sound:
        voice_fast.warm()
        return {"text": ""}
    kind = ".mp4" if "mp4" in request.headers.get("content-type", "") else ".webm"
    r = await anyio.to_thread.run_sync(voice_fast.transcribe, sound, "phone" + kind, "transcribe", lang)
    if not r or r.get("error"):
        return JSONResponse({"error": str((r or {}).get("error") or "This clip did not work.")[:300]}, 422)
    return {"text": r["text"]}


_FILES = {"": "index.html", "phone.js": "phone.js", "phone.css": "phone.css", "icon.png": "icon.png",
          "manifest.webmanifest": "manifest.webmanifest"}


@app.get("/{name}")
@app.get("/")
def _page(name: str = ""):
    if name not in _FILES:
        raise HTTPException(404)
    return FileResponse(WEB / _FILES[name])


# --- on and off -------------------------------------------------------------------------------
def port() -> int:
    return int(os.environ.get("ASSET_STUDIO_PHONE_PORT") or settings.get("phone_port", 8778) or 8778)


_VIRTUAL = re.compile(r"vethernet|docker|wsl|virtualbox|vmware|hyper-v|loopback|bluetooth|warp|npcap", re.I)


def addresses() -> list[dict]:
    """Where a phone can find this PC, best first: the network with the internet connection, the other
    real networks, then Tailscale, which also works outside the house."""
    import psutil
    main = ""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))              # sends nothing; asks Windows which way is out
            main = s.getsockname()[0]
    except OSError:
        pass
    up = psutil.net_if_stats()
    out = []
    for name, addrs in psutil.net_if_addrs().items():
        if _VIRTUAL.search(name) or not (up.get(name) and up[name].isup):
            continue
        for a in addrs:
            if a.family != socket.AF_INET or not private_ip(a.address) or a.address.startswith(("127.", "169.254.")):
                continue
            away = ipaddress.ip_address(a.address) in _TAILNET
            out.append({"ip": a.address, "network": name, "away": away, "url": f"http://{a.address}:{port()}",
                        "_rank": 2 if away else 0 if a.address == main else 1})
    return [{k: v for k, v in a.items() if k != "_rank"} for a in sorted(out, key=lambda a: a["_rank"])]


def running() -> bool:
    t, s = _server["thread"], _server["srv"]
    return bool(t and t.is_alive() and s and s.started)


def start() -> None:
    with _lock:
        if _server["thread"] and _server["thread"].is_alive():
            return
        _server["error"] = ""
        _server["thread"] = threading.Thread(target=_serve, name="phone", daemon=True)
        _server["thread"].start()


def _serve() -> None:
    import uvicorn
    sock = None
    # A backend that restarts can meet its predecessor still holding the port, so try for a while.
    for _ in range(40):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if os.name == "nt":              # without it Windows lets two programs share one port
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            sock.bind(("0.0.0.0", port()))
            break
        except OSError as e:
            sock.close()
            sock = None
            _server["error"] = f"Port {port()} is in use by another program ({e.errno})."
            time.sleep(0.5)
            if not settings.get("phone_access"):
                return
    if sock is None:
        return
    srv = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False, server_header=False,
                                        lifespan="off", ws="none", limit_concurrency=100, proxy_headers=False,
                                        timeout_graceful_shutdown=2))
    _server.update(srv=srv, error="")
    try:
        srv.run(sockets=[sock])
    except Exception as e:
        _server["error"] = str(e)[:200]
    finally:
        sock.close()


def stop() -> None:
    drop_code()
    srv, t = _server["srv"], _server["thread"]
    if srv:
        srv.should_exit = True
    if t and t is not threading.current_thread():
        t.join(4)
    _server.update(srv=None, thread=None)


def switch(on: bool) -> None:
    settings.update({"phone_access": bool(on)})
    if not on:
        from . import phone_away
        phone_away.off()                 # first the public address, then the server behind it
        stop()
        return
    start()
    end = time.time() + 3
    while time.time() < end and not running() and not _server["error"]:
        time.sleep(0.05)


def status() -> dict:
    from . import phone_away
    on = bool(settings.get("phone_access"))
    return {"on": on, "running": running(), "error": _server["error"], "port": port(),
            "addresses": addresses() if on else [], "devices": devices(), "away": phone_away.status(),
            "code_live": bool(_code["value"] and time.time() < _code["until"])}
