"""End the Explorer processes that Windows leaves behind when an elevated program opens a folder.

FOUND 2026-11-22: 113 processes `explorer.exe /factory,{75dff2b7-6936-4c06-a8bb-676a7b00b24b}
-Embedding`, the oldest a month old, none with a window. Windows starts one each time a program that
runs as administrator asks the shell to open a folder - the Studio's "Open the folder" and "Show in
folder" do that, and so does any agent - and this machine never closed them. Together they held
4.4 GB of RAM (14.6 GB committed) and one graphics context each. With the RAM at 89%, Legion TD 2
stopped responding three times in four minutes and the desktop restarted: a black screen, then the
game was gone. Ending them freed 2 GB at once.

Once a minute this ends the ones that are (1) that exact factory kind, (2) without any visible
window, and (3) older than two minutes, so one that is just opening a window is never touched. The
user's own Explorer (the desktop and taskbar) is never a factory process, and an open folder window
always has a visible window, so neither can match.
"""
from __future__ import annotations

import os
import threading
import time

FACTORY = "/factory,{75dff2b7-6936-4c06-a8bb-676a7b00b24b}"
MIN_AGE_S = 120.0
EVERY_S = 60.0

_state: dict = {"started": False, "ended": 0, "last": ""}


def visible_window_pids() -> set:
    """The process ids that own at least one visible top-level window."""
    import ctypes
    from ctypes import wintypes
    u = ctypes.windll.user32
    pids: set = set()
    proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(h, _l):
        if u.IsWindowVisible(h):
            pid = wintypes.DWORD()
            u.GetWindowThreadProcessId(h, ctypes.byref(pid))
            pids.add(int(pid.value))
        return True
    u.EnumWindows(proc(cb), 0)
    return pids


def leftovers(procs: list, visible: set, now: float) -> list:
    """Which of these processes to end. `procs`: dicts with pid, name, cmdline, created.
    Pure, so the rule can be tested without a single real Explorer."""
    out = []
    for p in procs:
        if str(p.get("name", "")).lower() != "explorer.exe":
            continue
        if FACTORY not in str(p.get("cmdline", "")).lower():
            continue
        if int(p.get("pid", 0)) in visible:
            continue
        if now - float(p.get("created", now)) < MIN_AGE_S:
            continue
        out.append(int(p["pid"]))
    return out


def sweep_once() -> int:
    """One pass. Returns how many leftovers were ended."""
    import psutil
    procs = []
    for p in psutil.process_iter(["pid", "name", "create_time"]):
        try:
            if (p.info["name"] or "").lower() != "explorer.exe":
                continue
            procs.append({"pid": p.info["pid"], "name": p.info["name"],
                          "cmdline": " ".join(p.cmdline()), "created": p.info["create_time"]})
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    if not procs:
        return 0
    ended = 0
    for pid in leftovers(procs, visible_window_pids(), time.time()):
        try:
            psutil.Process(pid).kill()
            ended += 1
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    if ended:
        _state["ended"] += ended
        _state["last"] = time.strftime("%H:%M:%S ") + "ended %d leftover Explorer process(es)" % ended
        print("[explorer_janitor] " + _state["last"], flush=True)
    return ended


def _loop() -> None:
    while True:
        try:
            sweep_once()
        except Exception:
            pass
        time.sleep(EVERY_S)


def start() -> bool:
    """Start the cleaner once, on Windows only."""
    if os.name != "nt" or _state["started"]:
        return False
    _state["started"] = True
    threading.Thread(target=_loop, name="explorer-janitor", daemon=True).start()
    return True


def status() -> dict:
    return {"running": _state["started"], "ended": _state["ended"], "last": _state["last"]}
