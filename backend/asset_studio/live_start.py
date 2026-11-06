"""One game, added one time. After that an agent writes no script to reach it.

A profile says how to serve the game (its dev command, and a fake account if it needs one) and
names the places to go ("three-for-all"), each a list of the steps live_ui.repro already runs.
`start` makes one answer of all that: the server is running, the page is there, the arrival is
PROVEN by the profile's own `expect`, and one photo comes back. It is small on purpose: the answer
of a call an agent makes all day is paid for all day.

The profile is keyed by the package name, so two copies of one game share it. Each copy still gets
its OWN server, because the point of a copy is that its files differ.

THE TEST ACCOUNT MUST NEVER REACH THE REAL SERVER. So a start runs only on a server this file started
itself, and `guard` reads what that server really hands the page before any sign-in step runs: a
restart can leave somebody else's server on the same port.
"""
from __future__ import annotations

import json
import os
import re
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Optional

from . import live as L
from . import live_ui as U

_DIR = L._LIVE_DIR.parent / "game_profiles"
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$")
_IDLE_S = 30 * 60             # a server nobody started anything on for this long is stopped
_lock = threading.Lock()


# ---------------------------------------------------------------------------- the profile
def game_key(project: str) -> str:
    root = Path(project)
    try:
        name = json.loads((root / "package.json").read_text(encoding="utf-8")).get("name")
        if isinstance(name, str) and name.strip():
            return re.sub(r"[^A-Za-z0-9_.-]+", "-", name.strip()).strip("-.") or root.name
    except (OSError, ValueError):
        pass
    return re.sub(r"[^A-Za-z0-9_.-]+", "-", root.name).strip("-.") or "game"


_BUILT_IN = Path(__file__).resolve().parent / "game_profiles"


def profile_of(project: str) -> Optional[dict]:
    """This PC's own profile first (data/, written by POST /profile); else the one the Studio ships,
    so a new PC starts a game the team already added with no setup."""
    key = game_key(project)
    for f in (_DIR / (key + ".json"), _BUILT_IN / (key + ".json")):
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
    return None


def _problem(prof: dict) -> str:
    if not isinstance(prof, dict):
        return "a profile is an object"
    dev = prof.get("dev")
    if not isinstance(dev, dict) or not isinstance(dev.get("cmd"), list) or not dev["cmd"]:
        return 'a profile needs "dev": {"cmd": ["node", "...", "--port", "{port}"]}'
    if not any("{port}" in str(x) for x in dev["cmd"]):
        return 'dev.cmd must use "{port}": the engine picks the port'
    helper = prof.get("helper")
    if helper is not None:
        if not isinstance(helper, dict) or not isinstance(helper.get("cmd"), list) or not helper.get("prints"):
            return 'a helper needs "cmd" and "prints", a regex whose group 1 is its URL'
        if not isinstance(prof.get("guard"), dict) or not prof["guard"].get("fetch") or not prof["guard"].get("contains"):
            return 'a profile with a helper needs "guard": {"fetch": "<path>", "contains": "{helper_ws}"}, so a test account cannot reach a real server'
    starts = prof.get("starts")
    if not isinstance(starts, dict) or not starts:
        return 'a profile needs "starts": {"title": {"steps": [...]}}'
    for name, s in starts.items():
        if not _NAME.match(str(name)) or not isinstance(s, dict):
            return "a bad start: %r" % (name,)
        if not isinstance(s.get("steps", []), list):
            return "the steps of %r are not a list" % name
        if s.get("from") and s["from"] not in starts:
            return "%r goes on from %r, and there is no such start" % (name, s["from"])
    return ""


def save_profile(project: str, profile: dict) -> dict:
    bad = L._guard(project)
    if bad:
        return bad
    why = _problem(profile)
    if why:
        return {"ok": False, "error": why}
    _DIR.mkdir(parents=True, exist_ok=True)
    key = game_key(project)
    f = _DIR / (key + ".json")
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps(profile, indent=1), encoding="utf-8")
    os.replace(tmp, f)
    return {"ok": True, "game": key, "starts": sorted(profile["starts"])}


def starts(project: str) -> dict:
    prof = profile_of(project)
    if not prof:
        return {"ok": True, "game": game_key(project), "starts": [], "note": "no profile yet: POST /api/live/profile once this game's start is known"}
    return {"ok": True, "game": game_key(project), "starts": sorted(prof.get("starts") or {}),
            "targets": ["desktop"] + sorted(prof.get("targets") or {})}


def _plan(prof: dict, at: str) -> tuple[list, str]:
    table = prof.get("starts") or {}
    chain: list = []
    name: Optional[str] = at
    while name:
        if name in chain:
            return [], "the start %r goes on from itself" % name
        if name not in table:
            return [], "no start called %r. This game has: %s" % (name, sorted(table))
        chain.insert(0, name)
        name = table[name].get("from")
    steps = list(prof.get("prepare") or [])
    for n in chain:
        steps.extend(table[n].get("steps") or [])
        if table[n].get("expect"):
            steps.append({"expect": table[n]["expect"], "says": "did not arrive at %s" % n})
    return steps, ""


# ---------------------------------------------------------------------------- its servers
def _state_file() -> Path:
    return _DIR / "servers.json"


def _state() -> dict:
    try:
        return json.loads(_state_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write_state(st: dict) -> None:
    _DIR.mkdir(parents=True, exist_ok=True)
    tmp = _state_file().with_suffix(".tmp")
    tmp.write_text(json.dumps(st, indent=1), encoding="utf-8")
    os.replace(tmp, _state_file())


def _kill(pid) -> None:
    """Only a pid this file started, with what it started."""
    if pid:
        subprocess.run(["taskkill", "/PID", str(int(pid)), "/T", "/F"], capture_output=True)


def _stop_rec(rec: dict) -> None:
    _kill(rec.get("dev_pid"))
    _kill(rec.get("helper_pid"))


def _answers(url: str, timeout: float = 2.0) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=timeout):
            return True
    except urllib.error.HTTPError:
        return True                  # it answered; a 404 at "/" is still a server
    except OSError:
        return False


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _fill(text: str, vals: dict) -> str:
    for k, v in vals.items():
        text = text.replace("{%s}" % k, str(v))
    return text


def _spawn(cmd: list, cwd: str, env: dict, log: Path) -> subprocess.Popen:
    fh = open(log, "wb")
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0  # type: ignore[attr-defined]
    return subprocess.Popen(cmd, cwd=cwd, env=env, stdout=fh, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, creationflags=flags)


def _tail(log: Path) -> str:
    try:
        return log.read_text(encoding="utf-8", errors="replace")[-500:]
    except OSError:
        return ""


def _guard_ok(prof: dict, rec: dict) -> str:
    """What the server hands the page, read back. Empty means it is safe to sign in."""
    guard = prof.get("guard")
    if not guard:
        return ""
    want = _fill(str(guard["contains"]), {"helper": rec.get("helper", ""), "helper_ws": rec.get("helper_ws", "")})
    try:
        with urllib.request.urlopen(rec["url"].rstrip("/") + "/" + str(guard["fetch"]).lstrip("/"), timeout=20) as r:
            body = r.read(2_000_000).decode("utf-8", "replace")
    except OSError as ex:
        return "could not read %s: %s" % (guard["fetch"], ex)
    if want not in body:
        return "refused: %s does not point at this game's test server %s. No test account was sent." % (guard["fetch"], want)
    return ""


def _server(project: str, prof: dict, target: str) -> tuple[Optional[dict], str, bool]:
    root = str(Path(project).resolve())
    key = root.lower() + "|" + target
    state = _state()
    now = time.time()
    for k in [k for k, r in state.items() if k != key and now - float(r.get("used") or 0) > _IDLE_S]:
        _stop_rec(state.pop(k))
    rec = state.get(key)
    if rec and _answers(rec["url"]) and (not rec.get("helper") or _answers(rec["helper"])):
        rec["used"] = now
        _write_state(state)
        return rec, "", True
    if rec:
        _stop_rec(rec)
        state.pop(key, None)

    _DIR.mkdir(parents=True, exist_ok=True)
    logs = _DIR / "logs"
    logs.mkdir(exist_ok=True)
    stem = L._slug(project) + "-" + target
    vals: dict = {"root": root}
    rec = {"root": root, "target": target}
    env = dict(os.environ)
    helper = prof.get("helper")
    if helper:
        log = logs / (stem + "-helper.log")
        hp = _spawn([_fill(str(x), vals) for x in helper["cmd"]], root, env, log)
        rec["helper_pid"] = hp.pid
        got = None
        for _ in range(100):
            m = re.search(str(helper["prints"]), _tail(log))
            if m:
                got = m.group(1)
                break
            if hp.poll() is not None:
                break
            time.sleep(0.2)
        if not got:
            _kill(hp.pid)
            return None, "the helper did not start: %s" % _tail(log), False
        rec["helper"] = got
        rec["helper_ws"] = re.sub(r"^http", "ws", got)
        vals.update(helper=rec["helper"], helper_ws=rec["helper_ws"])
    port = _free_port()
    vals["port"] = port
    dev = prof["dev"]
    extra = (prof.get("targets") or {}).get(target, {}) if target != "desktop" else {}
    cmd = [_fill(str(x), vals) for x in list(dev["cmd"]) + list(extra.get("args") or [])]
    env.update({k: _fill(str(v), vals) for k, v in (dev.get("env") or {}).items()})
    log = logs / (stem + "-dev.log")
    dp = _spawn(cmd, root, env, log)
    rec.update(dev_pid=dp.pid, port=port, url="http://127.0.0.1:%d/" % port, used=now)
    for _ in range(int(float(dev.get("timeout_s") or 90) / 0.25)):
        if _answers(rec["url"], 1.0):
            break
        if dp.poll() is not None:
            _stop_rec(rec)
            return None, "the dev server stopped: %s" % _tail(log), False
        time.sleep(0.25)
    else:
        _stop_rec(rec)
        return None, "the dev server did not answer: %s" % _tail(log), False
    state[key] = rec
    _write_state(state)
    return rec, "", False


def stop(project: str = "") -> dict:
    """Stop what this file started: for one project, or all of it."""
    state = _state()
    prefix = str(Path(project).resolve()).lower() + "|" if project else ""
    gone = [k for k in state if k.startswith(prefix)]
    for k in gone:
        _stop_rec(state.pop(k))
    _write_state(state)
    return {"ok": True, "stopped": len(gone)}


# ---------------------------------------------------------------------------- the call
def start(project: str, at: str = "", target: str = "desktop", crop: str = "", zoom: float = 0,
          steps: Optional[list] = None, ignore: Optional[list] = None) -> dict:
    """Serve the game, go to a named place in it, prove it arrived, and answer with one photo."""
    bad = L._guard(project)
    if bad:
        return bad
    prof = profile_of(project)
    if not prof:
        return {"ok": False, "error": "this game has no profile yet. POST /api/live/profile once its start is known", "game": game_key(project)}
    at = at or str(prof.get("default") or "") or sorted(prof["starts"])[0]
    target = target or "desktop"
    if target != "desktop" and target not in (prof.get("targets") or {}):
        return {"ok": False, "error": "no target %r. This game has: %s" % (target, ["desktop"] + sorted(prof.get("targets") or {}))}
    plan, err = _plan(prof, at)
    if err:
        return {"ok": False, "error": err}
    t0 = time.time()
    with _lock:
        rec, err, reused = _server(project, prof, target)
    if not rec:
        return {"ok": False, "error": err}
    err = _guard_ok(prof, rec)
    if err:
        return {"ok": False, "error": err, "url": rec["url"]}
    t_server = time.time()

    extra = (prof.get("targets") or {}).get(target, {}) if target != "desktop" else {}
    url = rec["url"] + (("?" + str(prof["query"])) if prof.get("query") else "")
    w, h = int(extra.get("width") or prof.get("width") or 0), int(extra.get("height") or prof.get("height") or 0)
    tab = L._entry(project)
    # Another size is another tab; the same size keeps the one that is warm.
    resize = bool((w and int(tab.get("width") or 0) != w) or (h and int(tab.get("height") or 0) != h))
    opened = L.open_(project, url, "", w, h, resize, False, 0)
    if not opened.get("ok"):
        return {"ok": False, "error": opened.get("error") or "the tab did not open", "url": rec["url"]}
    t_open = time.time()

    level = zoom if zoom else (2 if crop else 1)
    shot: dict = {"shot": at, "zoom": max(1.0, min(4.0, float(level)))}
    if crop:
        shot["crop"] = crop
    full = plan + list(steps or []) + [shot]
    # The same start each time. A profile's `prepare` normally ends with its own reload.
    if not any("reload" in st for st in (prof.get("prepare") or [])):
        full = [{"reload": True}] + full
    r = U.repro(project, full, fresh=False, ignore=ignore, sheet=False)
    ans: dict = {"ok": bool(r.get("ok")), "game": game_key(project), "at": at, "target": target, "url": rec["url"],
                 "server": "reused" if reused else "started",
                 "ms": int((time.time() - t0) * 1000),
                 "ms_parts": {"server": int((t_server - t0) * 1000), "tab": int((t_open - t_server) * 1000), "steps": r.get("ms")},
                 "console_errors": r.get("console_errors", 0)}
    rows = r.get("steps") or []
    photo = next((x.get("path") for x in reversed(rows) if x.get("did") == "shot" and x.get("path")), None)
    if photo and r.get("ok"):
        ans["photo"] = photo
    errs = [e for x in rows for e in (x.get("errors") or [])]
    if errs:
        ans["errors"] = errs[:6]
    if r.get("stale"):
        ans["stale"] = r["stale"]
    if not r.get("ok"):
        bad_row = next((x for x in rows if not x.get("ok")), {})
        ans["error"] = bad_row.get("error") or r.get("error") or "a step failed"
        ans["failed_step"] = {k: bad_row.get(k) for k in ("step", "did", "error") if bad_row.get(k) is not None}
        ans["sheet"] = r.get("sheet")
        ans["screen"] = r.get("screen")
    return ans
