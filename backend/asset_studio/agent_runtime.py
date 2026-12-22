"""The primary Windows backend is a client of an independent chat worker.

Only the worker owns Codex's pipes, pending approvals and side tasks. Each call
uses a fresh authenticated local pipe. A broken response is never replayed.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import threading
import time
from functools import lru_cache, partial
from multiprocessing import AuthenticationError
from multiprocessing.connection import Client, Listener

from . import codex_app as _codex, team as _team
from .config import DATA_DIR, BACKEND_DIR, settings

_METHODS = {
    "codex": (_codex, frozenset("""
        send cancel known_cwd is_sending live_rows live_state command_state
        feed sessions context todos subagents subagent_detail live_children
        status recheck login login_cancel logout models account_usage account_sessions install sandbox_setup
        side_question side_cancel
    """.split())),
    "team": (_team, frozenset("register note state launch delegate delegation_version running_counts cards detail".split())),
}
_lock = threading.Lock()
_connected = False
_halt = threading.Event()


@lru_cache(maxsize=1)
def _endpoint():
    # Keep the key out of the workspace, logs, command line and process environment.
    home = Path(os.environ["LOCALAPPDATA"]) / "AssetStudio" / "runtime"
    home.mkdir(parents=True, exist_ok=True)
    tag = hashlib.sha256(str(DATA_DIR).casefold().encode()).hexdigest()[:24]
    path = home / (tag + ".key")
    if not path.exists():
        tmp = path.with_suffix("." + secrets.token_hex(8))
        tmp.write_bytes(secrets.token_bytes(32))
        try:
            tmp.rename(path)
        except FileExistsError:
            tmp.unlink()
    key = path.read_bytes()
    if len(key) != 32:
        raise RuntimeError("Invalid Studio worker key")
    name = hashlib.sha256(key + tag.encode()).hexdigest()[:32]
    return r"\\.\pipe\studio-agents-" + name, key


def _connect():
    address, key = _endpoint()
    with _lock:
        try:
            return Client(address, family="AF_PIPE", authkey=key)
        except FileNotFoundError:
            pass
        opts = dict(cwd=BACKEND_DIR, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, close_fds=True,
                    env={**os.environ, "ASSET_STUDIO_DATA": str(DATA_DIR)})
        args = [sys.executable, "-m", "asset_studio.agent_runtime"]
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        try:
            proc = subprocess.Popen(args, creationflags=flags | subprocess.CREATE_BREAKAWAY_FROM_JOB, **opts)
        except OSError:
            proc = subprocess.Popen(args, creationflags=flags, **opts)
        for _ in range(150):
            time.sleep(.05)
            try:
                return Client(address, family="AF_PIPE", authkey=key)
            except FileNotFoundError:
                if proc.poll() is not None:
                    break
        raise RuntimeError("Studio chat worker could not start")


def _call(module, method, *args, **kwargs):
    payload = json.dumps([module, method, args, kwargs], ensure_ascii=False).encode()
    with _connect() as conn:
        conn.send_bytes(payload)
        if not conn.poll(180 if method in ("send", "side_question") else 90):
            raise TimeoutError("Chat worker did not answer. Check the conversation before retrying.")
        reply = json.loads(conn.recv_bytes())
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply["value"]


class _API:
    def __init__(self, module):
        self.module = module

    def __getattr__(self, method):
        impl, allowed = _METHODS[self.module]
        if _connected and method in allowed:
            return partial(_call, self.module, method)
        return getattr(impl, method)


codex_app = _API("codex")
team = _API("team")


def _relay():
    from .events import bus
    from .models import ProgressEvent, WSEventType
    last = {}
    while not _halt.is_set():
        try:
            snapshots = _call("runtime", "snapshots")
            for pid in last.keys() | snapshots.keys():
                state = snapshots.get(pid, {"working": False, "text": "", "tokens": 0, "activity": ""})
                if state != last.get(pid):
                    bus.publish_threadsafe(ProgressEvent(type=WSEventType.cc_live,
                        data={"project_id": pid, **state}))
            last = snapshots
        except Exception:
            _halt.wait(2)
        _halt.wait(.12 if last else .85)


def attach():
    global _connected
    if os.name != "nt" or _connected:
        return
    _connected = True
    _halt.clear()
    threading.Thread(target=_relay, name="studio-chat-relay", daemon=True).start()


def detach():
    _halt.set()
    if not _connected:
        _codex.shutdown()


def ensure_delegation_support():
    """Only check on a cross-provider request. Leave an active older worker intact."""
    if not _connected:
        return
    try:
        if _call("team", "delegation_version") < _team.delegation_version():
            renew_if_idle()
    except RuntimeError as err:
        if "Unknown agent operation" not in str(err):
            raise
        renew_if_idle()


def renew_if_old():
    """The startup check. A worker that cannot answer now is checked again at the next delegation."""
    try:
        ensure_delegation_support()
    except Exception as err:
        print(f"[startup] agent worker check: {err}")


def renew_if_idle() -> bool:
    """Stop a worker that has nothing to do, so the next call starts one with today's code. Its
    conversations are on disk. False when it works on something: that is never cut off."""
    if not _connected:
        return False
    if _call("runtime", "snapshots") or _call("team", "running_counts"):
        return False
    from . import cc_session
    cc_session._force_kill_tree(int(_call("runtime", "pid")))
    time.sleep(.5)
    return True


def _dispatch(module, method, args, kwargs):
    if module == "runtime":
        if method == "pid":
            return os.getpid()
        if method == "snapshots":
            return {"codex--" + pid: {**_codex.live_state(pid), "command": _codex.command_state(pid)}
                    for pid, busy, n in _codex.live_rows() if busy or n}
        raise ValueError("Unknown runtime call")
    impl, allowed = _METHODS[module]
    if method not in allowed:
        raise ValueError("Unknown agent operation")
    if method in ("send", "launch", "delegate", "note", "status", "recheck", "install"):
        settings.reload()
    return getattr(impl, method)(*args, **kwargs)


def serve():
    address, key = _endpoint()
    touched = time.monotonic()
    active = set()
    guard = threading.Lock()

    def handle(conn):
        nonlocal touched
        try:
            with conn:
                try:
                    if not conn.poll(10):
                        return
                    request = json.loads(conn.recv_bytes(16 * 1024 * 1024))
                    value = _dispatch(*request)
                    reply = json.dumps({"value": value}, ensure_ascii=False).encode()
                except Exception as exc:
                    reply = json.dumps({"error": str(exc)}).encode()
                conn.send_bytes(reply)
        except (OSError, EOFError):
            pass  # The UI restarted. The turn still belongs to this process.
        finally:
            with guard:
                active.discard(conn)
                touched = time.monotonic()

    def idle_exit():
        while True:
            time.sleep(10)
            with guard:
                if active or time.monotonic() - touched < 1800:
                    continue
                if _codex._busy() or _codex.live_rows() or _team.running_counts():
                    continue
                _codex.shutdown()
                os._exit(0)

    with Listener(address, family="AF_PIPE", authkey=key) as listener:
        # Only the pipe owner may resume a turn. A web backend reconnect must not replay it.
        from . import codex_recovery
        codex_recovery.schedule()
        threading.Thread(target=idle_exit, daemon=True).start()
        while True:
            try:
                conn = listener.accept()
            except (OSError, EOFError, AuthenticationError):
                continue
            with guard:
                active.add(conn)
            threading.Thread(target=handle, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    serve()
