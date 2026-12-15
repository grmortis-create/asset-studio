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

from .config import settings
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


_TITLE_RE = re.compile(rb"<title[^>]*>(.*?)</title>", re.I | re.S)
_probe_cache: dict[tuple, tuple[float, tuple]] = {}


def _probe(host: str, port: int, owner: tuple):
    """Probe only a workspace-owned loopback socket. Never follow redirects or use a proxy."""
    import http.client
    import ssl
    key = (host, port, owner)
    now = time.monotonic()
    cached = _probe_cache.get(key)
    if cached and cached[0] > now:
        return cached[1]
    result = None
    for scheme in ("http", "https"):
        conn = (http.client.HTTPConnection(host, port, timeout=1.2) if scheme == "http" else
                http.client.HTTPSConnection(host, port, timeout=1.2, context=ssl.create_default_context()))
        try:
            conn.request("GET", "/", headers={"Accept": "text/html", "Connection": "close"})
            response = conn.getresponse()
            mime = response.getheader("Content-Type", "").lower()
            html = "html" in mime
            body = response.read1(8192) if html and response.status == 200 else b""
            match = _TITLE_RE.search(body)
            title = " ".join(match[1].decode("utf-8", "replace").split())[:70] if match else ""
            rank = (3 if title.lower().startswith("directory listing") else
                    0 if html and response.status < 400 else 1 if response.status < 400 else 2)
            result = (scheme, title, rank)
            break
        except (OSError, http.client.HTTPException):
            pass
        finally:
            conn.close()
    if len(_probe_cache) > 256:
        _probe_cache.clear()
    _probe_cache[key] = (now + (6 if result else 1), result)
    return result


def _serving_root(cwd: str, args: list[str]) -> Path:
    """An explicit document directory can differ from the shell that launched Python."""
    folder = Path(cwd)
    if "http.server" in args:
        for i, arg in enumerate(args):
            if arg in ("--directory", "-d") and i+1 < len(args):
                return (folder / args[i+1]).resolve()
            if arg.startswith("--directory="):
                return (folder / arg.split("=", 1)[1]).resolve()
    for arg in args[1:]:
        if arg.startswith("-"):
            continue
        if arg.endswith((".js", ".cjs", ".mjs", ".py")) and Path(arg).is_absolute():
            script = Path(arg)
            if "node_modules" not in script.parts and script.is_file():
                return script.resolve().parent
        break
    return folder.resolve()


def running_servers(project: Path) -> list[dict]:
    """Verified HTTP listeners for this workspace, with browser pages ranked ahead of APIs."""
    out: list[dict] = []
    # The home folder is registered as a workspace on this machine, and EVERY project sits
    # inside it — so a plain "is the cwd under the root" test handed it every server running
    # anywhere, including three belonging to PowderPeaks. A folder that contains all your
    # projects is not one of them. Same rule the graph builder uses, imported rather than
    # restated, so the two can never drift apart.
    try:
        from .graphify_index import absurd_root
        if absurd_root(str(project)):
            return out
    except Exception:
        pass
    root = project.resolve()
    try:
        import psutil
    except Exception:
        return out
    try:
        mine = int(os.environ.get("ASSET_STUDIO_PORT") or settings.get("port", 8777) or 8777)
    except Exception:
        mine = 8777
    seen: set[int] = set()
    try:
        conns = psutil.net_connections(kind="inet")
    except Exception:
        return out
    for c in conns:
        if c.status != "LISTEN" or not c.pid or not c.laddr:
            continue
        # Never offer a server the STUDIO itself is running. Its configured port is the obvious
        # one, but `open_in_browser` also spins up ad-hoc file servers on random high ports from
        # inside this very process — and their working directory is the Studio folder, so they
        # looked exactly like the user's app when the Studio folder was the open workspace.
        # Matching on our own pid catches all of them, present and future.
        if c.pid == os.getpid():
            continue
        port = int(c.laddr.port)
        if port == mine or port in seen:
            continue
        host = str(c.laddr.ip or "")
        if host not in ("127.0.0.1", "0.0.0.0", "::", "::1"):
            continue
        try:
            proc = psutil.Process(c.pid)
            cwd = proc.cwd()
            if not cwd:
                continue
            try:
                args = proc.cmdline()
            except psutil.Error:
                args = []
            folder = _serving_root(cwd, args)
            if not folder.is_relative_to(root):
                continue
            name = proc.name() or ""
            started = proc.create_time()
        except Exception:
            continue
        address = "::1" if host in ("::1", "::") else "127.0.0.1"
        probe = _probe(address, port, (c.pid, started))
        if not probe:
            continue
        scheme, title, rank = probe
        seen.add(port)
        browser_host = "[::1]" if address == "::1" else address
        url = f"{scheme}://{browser_host}:{port}/"
        out.append({"url": url, "port": port, "proc": name, "title": title,
                    "static": "http.server" in args or any("http-server/bin" in x.replace("\\", "/") for x in args),
                    "started": started, "rank": rank, "instance": f"{c.pid}-{started}"})
    out.sort(key=lambda d: (d["rank"], -d["started"], d["port"]))
    return out


def running_url(project: Path) -> str:
    """The URL of a dev server already serving this project, or "".

    Covers one the Studio started AND one the user started in their own terminal.
    """
    servers = running_servers(project)
    return servers[0]["url"] if servers else ""


def describe(project: Path) -> dict:
    """What is live now and what could be started — for the localhost menu."""
    servers = running_servers(project)
    url = servers[0]["url"] if servers else ""
    script = script_for(project) or ""
    if not (url or script or servers):
        return {}
    return {"url": url, "script": script, "servers": servers}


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
        if proc.poll() is not None:
            return {"ok": False, "error": f"`npm run {script}` exited immediately",
                    "script": script, "log": log[-25:]}
        if "url" in found:
            from urllib.parse import urlsplit
            port = urlsplit(found["url"]).port
            matches = [row for row in running_servers(project) if row["port"] == port]
            if not matches:
                time.sleep(0.35)
                continue
            found["url"] = matches[0]["url"].rstrip("/") + urlsplit(found["url"]).path
            with _lock:
                _running[key] = {"proc": proc, "url": found["url"], "started": time.time(), "log": log}
            return {"ok": True, "url": found["url"], "script": script, "log": log[-12:]}
        time.sleep(0.25)
    # still alive but silent — leave it running, the port may appear shortly
    with _lock:
        _running[key] = {"proc": proc, "url": "", "started": time.time(), "log": log}
    late = running_url(project)
    if late:
        return {"ok": True, "url": late, "script": script, "log": log[-12:]}
    return {"ok": False, "error": f"`npm run {script}` did not report a URL within {int(timeout)}s",
            "script": script, "log": log[-25:]}


def _kill_tree(proc) -> bool:
    """Our dev server and everything it started, leaf first. By PID only, never by name.

    On Windows a started dev server is a TREE: cmd.exe (npm.cmd) -> node npm-cli -> cmd.exe ->
    node serve.mjs. Killing the top cmd.exe alone left the node that holds the port running, so
    the port stayed taken and the next start moved to port+1 (measured on a new game)."""
    pid = int(getattr(proc, "pid", 0) or 0)
    if pid:
        try:
            import psutil
            kids = psutil.Process(pid).children(recursive=True)
            for k in reversed(kids):
                try:
                    k.kill()
                except Exception:
                    pass
            psutil.wait_procs(kids, timeout=3)
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        return False
    return True


def stop(project: Path) -> bool:
    key = str(Path(project).resolve()).lower()
    with _lock:
        rec = _running.pop(key, None)
    if not rec:
        return False
    return _kill_tree(rec["proc"])


def stop_all() -> int:
    with _lock:
        recs = list(_running.values())
        _running.clear()
    n = 0
    for rec in recs:
        if _kill_tree(rec["proc"]):
            n += 1
    return n
