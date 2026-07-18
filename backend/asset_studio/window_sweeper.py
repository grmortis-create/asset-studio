"""Sweep stray automation-browser windows off the main screen (Windows only).

The Studio's own browse tool is truly headless, but project-local scripts (Playwright/
Puppeteer tests with ``headless: false`` hardcoded) can still pop a real Chrome window
onto the user's main monitor — the infamous blank grey box. This watcher detects
top-level windows belonging to AUTOMATION browsers (processes carrying
``--enable-automation`` / ``--remote-debugging`` / a ms-playwright install path — a
user's normal Chrome never has these) and immediately moves them to the LAST monitor
(screen 3 on a triple setup); with a single monitor they're minimized instead.

Zero effect on automation correctness — Playwright/Puppeteer don't care where the
window sits. Gated on the ``sweep_browser_windows`` setting (default on), checked
every tick so flipping it off stops all work instantly.
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import threading
import time

from .config import settings

_user32 = ctypes.windll.user32 if os.name == "nt" else None
_started = False
_moved: set[int] = set()          # hwnds already swept (don't fight the user dragging it back)

SWP_NOSIZE, SWP_NOZORDER, SWP_NOACTIVATE = 0x0001, 0x0004, 0x0010
SW_MINIMIZE = 6


def _monitors() -> list[tuple[int, int, int, int]]:
    """All display rects, sorted left-to-right: [(x, y, w, h), …]."""
    out: list[tuple[int, int, int, int]] = []
    MonitorEnumProc = ctypes.WINFUNCTYPE(ctypes.c_int, wt.HMONITOR, wt.HDC,
                                         ctypes.POINTER(wt.RECT), wt.LPARAM)

    def cb(_hmon, _hdc, rect, _lp):
        r = rect.contents
        out.append((r.left, r.top, r.right - r.left, r.bottom - r.top))
        return 1

    _user32.EnumDisplayMonitors(0, 0, MonitorEnumProc(cb), 0)
    out.sort(key=lambda m: m[0])
    return out


def _automation_pids() -> set[int]:
    """Browser processes launched by automation (never the user's own browsing)."""
    pids: set[int] = set()
    try:
        import psutil
        for p in psutil.process_iter(["pid", "name", "cmdline"]):
            try:
                name = (p.info.get("name") or "").lower()
                if not name.startswith(("chrome", "chromium", "msedge", "firefox")):
                    continue
                cl = " ".join(p.info.get("cmdline") or []).lower()
                if "--enable-automation" in cl or "--remote-debugging" in cl or "ms-playwright" in cl:
                    pids.add(p.info["pid"])
            except Exception:
                continue
    except Exception:
        pass
    return pids


def _sweep_once() -> int:
    pids = _automation_pids()
    if not pids:
        return 0
    mons = _monitors()
    target = mons[2] if len(mons) >= 3 else (mons[-1] if len(mons) > 1 else None)
    swept = 0
    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_int, wt.HWND, wt.LPARAM)

    def cb(hwnd, _lp):
        nonlocal swept
        try:
            if not _user32.IsWindowVisible(hwnd) or hwnd in _moved:
                return 1
            pid = wt.DWORD()
            _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value not in pids:
                return 1
            if target is not None:
                tx, ty = target[0] + 60, target[1] + 60
                _user32.SetWindowPos(hwnd, 0, tx, ty, 0, 0,
                                     SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)
            else:
                _user32.ShowWindow(hwnd, SW_MINIMIZE)
            _moved.add(hwnd)
            swept += 1
        except Exception:
            pass
        return 1

    _user32.EnumWindows(EnumWindowsProc(cb), 0)
    return swept


def _loop() -> None:
    while True:
        try:
            time.sleep(2.0)
            if not settings.get("sweep_browser_windows", True):
                continue
            n = _sweep_once()
            if n:
                print(f"[sweeper] moved {n} automation browser window(s) off the main screen")
        except Exception:
            pass


def start() -> None:
    """Idempotent; no-op off Windows."""
    global _started
    if _started or os.name != "nt" or _user32 is None:
        return
    _started = True
    threading.Thread(target=_loop, daemon=True).start()
