"""Project dev servers (Vite, Next, CRA…) — find one that is already running, or start it.

A built ``dist/`` page is what a static server can run, so the localhost button prefers it. But a
build is a snapshot: once the source moves on, opening it shows an old version of the game with
no hint that anything is wrong. The live answer is the project's own dev server, which serves the
current source and hot-reloads it.

This module never guesses a port. Starting a server means reading the URL the tool itself prints
(Vite, Next and CRA all print one), and finding an existing server means asking the OS which
ports are listening and which of those belong to a process running inside this project.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Optional

_URL_RE = re.compile(rb"https?://(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)[^\s\x1b]*")
_DEV_SCRIPTS = ("dev", "start", "serve", "dev:web")

# project path -> {"proc": Popen, "url": str, "started": float, "log": [str]}
_running: dict[str, dict] = {}
_lock = threading.Lock()


def script_for(project: Path) -> Optional[str]:
    """The npm script that runs this project's dev server, or None if it has none."""
    try:
        pkg = json.loads((project / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    scripts = pkg.get("scripts") or {}
    if not isinstance(scripts, dict):
        return None
    for name in _DEV_SCRIPTS:
        if name in scripts:
            return name
    return None


def _listening() -> dict[int, int]:
    """{pid: port} for every locally-listening socket we can attribute to a process."""
    out: dict[int, int] = {}
    try:
        import psutil
        for c in psutil.net_connections(kind="inet"):
            if c.status == "LISTEN" and c.pid and c.laddr:
                port = c.laddr.port
                # keep the LOWEST port per pid: Vite's extra sockets (HMR, preview) sit above it
                if c.pid not in out or port < out[c.pid]:
                    out[c.pid] = port
    except Exception:
        pass
    return out


def running_url(project: Path) -> str:
    """The URL of a dev server already serving this project, or "".

    Covers one the Studio started AND one the user started in their own terminal — the check is
    "a node process whose working directory is inside this project is listening on a port".
    """
    key = str(project.resolve()).lower()
    with _lock:
        rec = _running.get(key)
        if rec and rec["proc"].poll() is None and rec.get("url"):
            return str(rec["url"])
    try:
        import psutil
    except Exception:
        return ""
    root = str(project.resolve()).lower()
    for pid, port in _listening().items():
        try:
            p = psutil.Process(pid)
            if "node" not in (p.name() or "").lower():
                continue
            cwd = (p.cwd() or "").lower()
        except Exception:
            continue
        if cwd == root or cwd.startswith(root + os.sep):
            return f"http://127.0.0.1:{port}/"
    return ""


def describe(project: Path) -> dict:
    """{"url": ..., "script": ...} for the UI — what is live now and what could be started."""
    url = running_url(project)
    return {"url": url, "script": script_for(project) or ""} if (url or script_for(project)) else {}


def start(project: Path, timeout: float = 60.0) -> dict:
    """Start the project's dev server and return once it prints its URL.

    Returns {"ok", "url", "script", "error", "log"}. Never raises — a project that cannot start
    (no node_modules, port taken by --strictPort) must degrade to the static build, not break
    the button."""
    project = Path(project).resolve()
    key = str(project).lower()
    live = running_url(project)
    if live:
        return {"ok": True, "url": live, "script": "", "reused": True}
    script = script_for(project)
    if not script:
        return {"ok": False, "error": f"{project.name} has no dev script in package.json"}
    if not (project / "node_modules").exists():
        return {"ok": False, "error": f"{project.name} has no node_modules — run `npm install` there first"}

    npm = "npm.cmd" if os.name == "nt" else "npm"
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0  # type: ignore[attr-defined]
    try:
        proc = subprocess.Popen([npm, "run", script], cwd=str(project),
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, creationflags=flags)
    except OSError as e:
        return {"ok": False, "error": f"could not run `npm run {script}`: {e}"}

    log: list[str] = []
    found: dict[str, str] = {}

    def pump() -> None:
        assert proc.stdout is not None
        for raw in proc.stdout:
            line = raw.decode("utf-8", "replace").rstrip()
            if len(log) < 200:
                log.append(line)
            if "url" not in found:
                m = _URL_RE.search(raw)
                if m:
                    found["url"] = m.group(0).decode("utf-8", "replace").rstrip("/") + "/"

    threading.Thread(target=pump, daemon=True).start()
    deadline = time.time() + timeout
    while time.time() < deadline:
        if "url" in found:
            with _lock:
                _running[key] = {"proc": proc, "url": found["url"], "started": time.time(), "log": log}
            return {"ok": True, "url": found["url"], "script": script, "log": log[-12:]}
        if proc.poll() is not None:
            return {"ok": False, "error": f"`npm run {script}` exited immediately",
                    "script": script, "log": log[-25:]}
        time.sleep(0.25)
    # still alive but silent — leave it running, the port may appear shortly
    with _lock:
        _running[key] = {"proc": proc, "url": "", "started": time.time(), "log": log}
    late = running_url(project)
    if late:
        return {"ok": True, "url": late, "script": script, "log": log[-12:]}
    return {"ok": False, "error": f"`npm run {script}` did not report a URL within {int(timeout)}s",
            "script": script, "log": log[-25:]}


def stop(project: Path) -> bool:
    key = str(Path(project).resolve()).lower()
    with _lock:
        rec = _running.pop(key, None)
    if not rec:
        return False
    try:
        rec["proc"].kill()
    except Exception:
        return False
    return True


def stop_all() -> int:
    with _lock:
        recs = list(_running.values())
        _running.clear()
    n = 0
    for rec in recs:
        try:
            rec["proc"].kill()
            n += 1
        except Exception:
            pass
    return n
