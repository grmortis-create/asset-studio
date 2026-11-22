"""The PC-level cursor guard: a trap set by a hidden window is released, a trap inside the window in
front (a game the user plays) is left alone. Windows only; touches the real cursor for a moment and
always releases it.

Run: backend/.venv/Scripts/python.exe backend/pointer_guard_test.py
"""
import ctypes
import os
import sys
from ctypes import wintypes

os.environ["ASSET_STUDIO_SECONDARY"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_studio import pointer_guard as G  # noqa: E402

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("  PASS  " + name)
    else:
        failed += 1
        print("  FAIL  " + name + (("  :: " + str(extra)) if extra else ""))


if os.name != "nt":
    print("  skipped: Windows only")
    sys.exit(0)

u = ctypes.windll.user32
try:
    u.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass


def clip_now():
    r = wintypes.RECT()
    u.GetClipCursor(ctypes.byref(r))
    return (r.left, r.top, r.right, r.bottom)


def full():
    vx, vy, vw, vh = (u.GetSystemMetrics(i) for i in (76, 77, 78, 79))
    c = clip_now()
    return c[0] <= vx and c[1] <= vy and c[2] >= vx + vw and c[3] >= vy + vh


try:
    check("not trapped: nothing to do", G._clip_check_once() == "" or full())

    fg = u.GetForegroundWindow()
    w = wintypes.RECT()
    u.GetWindowRect(fg, ctypes.byref(w))

    # THE REAL CASE (2026-11-21): a hidden browser's small window at the top left, INSIDE the
    # maximized window in front (0,0 - 1238,652 in a full-screen Studio window).
    box = wintypes.RECT(w.left + 10, w.top + 10, w.left + 10 + min(400, max(60, (w.right - w.left) // 3)),
                        w.top + 10 + min(250, max(40, (w.bottom - w.top) // 3)))
    u.ClipCursor(ctypes.byref(box))
    check("the trap is set (test setup)", not full(), clip_now())
    msg = G._clip_check_once()
    check("a trap that is only part of the front window is released", full() and msg.startswith("released"),
          (clip_now(), msg))

    # Somewhere the front window does not reach at all, if the desktop has such a place.
    vx, vy = u.GetSystemMetrics(76), u.GetSystemMetrics(77)
    vw, vh = u.GetSystemMetrics(78), u.GetSystemMetrics(79)
    for (x, y) in ((vx, vy), (vx + vw - 200, vy), (vx, vy + vh - 120), (vx + vw - 200, vy + vh - 120)):
        if x + 200 <= w.left or x >= w.right or y + 120 <= w.top or y >= w.bottom:
            u.ClipCursor(ctypes.byref(wintypes.RECT(x, y, x + 200, y + 120)))
            msg = G._clip_check_once()
            check("a trap outside the front window is released", full() and msg.startswith("released"),
                  (clip_now(), msg))
            break

    # A game the user plays: the trap is the front window's own client area.
    c = wintypes.RECT()
    u.GetClientRect(fg, ctypes.byref(c))
    p0, p1 = wintypes.POINT(c.left, c.top), wintypes.POINT(c.right, c.bottom)
    u.ClientToScreen(fg, ctypes.byref(p0))
    u.ClientToScreen(fg, ctypes.byref(p1))
    u.ClipCursor(ctypes.byref(wintypes.RECT(p0.x, p0.y, p1.x, p1.y)))
    trapped = not full()
    msg = G._clip_check_once()
    check("a trap that is the front window's whole area (a game) is left alone",
          (not trapped) or (msg == "" and not full()), (clip_now(), msg))
finally:
    u.ClipCursor(None)
    check("the cursor is free at the end", full(), clip_now())

print("\n  %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
