"""Keep the user's mouse: a page in the Studio's hidden browser must never capture the real cursor.

PROVED 2026-10-13 (data/tmp/uifix/pointer_lock_probe.py): Chrome --headless=new on Windows still has
hidden native windows, and a page that calls requestPointerLock() - every first-person or mouse-look
game does, on its first click - makes Windows confine the REAL cursor to that hidden window's
rectangle (GetClipCursor went from the whole desktop to 23,154-942,1009: about a third of the main
screen). The user could not leave that box until Alt+Tab took the focus away. Agents click into
games all the time (live input, reviews, forge), so it happened whenever one was working.

The guard replaces the page's pointer-lock API before any of its scripts run (it rides
Page.addScriptToEvaluateOnNewDocument with the other shims, so it covers every frame): the lock is
granted in the page's own eyes - pointerLockElement, the pointerlockchange event, exitPointerLock all
behave - so a game that waits for the lock starts as it would for a player, but the browser itself is
never asked, so Windows never clips the cursor. Mouse input the agent sends through CDP still arrives.
"""

NO_POINTER_LOCK = r"""
;(() => {
  if (window.__studioNoPointerLock) return;
  window.__studioNoPointerLock = true;
  let locked = null;
  const fire = (type) => { try { document.dispatchEvent(new Event(type)); } catch (e) {} };
  try {
    Element.prototype.requestPointerLock = function () {
      locked = this;
      Promise.resolve().then(() => fire('pointerlockchange'));
      return Promise.resolve();
    };
  } catch (e) {}
  try {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      configurable: true, get() { return locked && locked.isConnected ? locked : null; },
    });
  } catch (e) {}
  try {
    Document.prototype.exitPointerLock = function () {
      if (!locked) return;
      locked = null;
      Promise.resolve().then(() => fire('pointerlockchange'));
    };
  } catch (e) {}
})();
"""


# ---------------------------------------------------------------------------------------------
# THE PC-LEVEL GUARD: release a cursor trap that does not belong to the window in front.
#
# The page shim above covers the Studio's own browser only. An agent can start ANY browser of its
# own - a project's Playwright QA harness, Puppeteer, a test runner - and none of them carries the
# shim. 2026-11-21: the "steal an EGG" agent recorded its game with tools/qa/harness.py (Playwright
# Chromium, headless); a click into the game asked for pointer lock, and Windows confined the
# user's real cursor to that hidden window: 0,0 - 1238,652, the top left of the main screen. The
# user could get out only with Alt+Tab, and the next click trapped it again.
#
# So the backend watches the clip itself. Four times a second it reads GetClipCursor. A clip is
# fine when it lies inside the FOREGROUND window: that is a game the user is playing, which owns
# the mouse on purpose. A clip that lies outside the foreground window was set by a window the user
# is not looking at - a hidden browser - and is released at once with ClipCursor(NULL).
# ---------------------------------------------------------------------------------------------
import os as _os
import threading as _threading
import time as _time

_watch: dict = {"started": False, "released": 0, "last": ""}


def _clip_check_once() -> str:
    """One check. Returns "" when nothing was done, else a line describing the release."""
    import ctypes
    from ctypes import wintypes
    u = ctypes.windll.user32
    r = wintypes.RECT()
    if not u.GetClipCursor(ctypes.byref(r)):
        return ""
    # The whole virtual desktop = not clipped.
    vx, vy = u.GetSystemMetrics(76), u.GetSystemMetrics(77)
    vw, vh = u.GetSystemMetrics(78), u.GetSystemMetrics(79)
    if r.left <= vx and r.top <= vy and r.right >= vx + vw and r.bottom >= vy + vh:
        return ""
    fg = u.GetForegroundWindow()
    if fg:
        # A game the user plays traps the mouse to ITS OWN window: the client area, the whole
        # window, or the whole monitor in full screen. A trap that is only a part of the front
        # window - 0,0 - 1238,652 inside a maximized Studio window - came from somewhere else.
        # (A first version accepted any trap INSIDE the front window, and so kept exactly that one.)
        tol = 16

        def same(a) -> bool:
            return (abs(r.left - a[0]) <= tol and abs(r.top - a[1]) <= tol
                    and abs(r.right - a[2]) <= tol and abs(r.bottom - a[3]) <= tol)
        w = wintypes.RECT()
        rects = []
        if u.GetWindowRect(fg, ctypes.byref(w)):
            rects.append((w.left, w.top, w.right, w.bottom))
        c = wintypes.RECT()
        if u.GetClientRect(fg, ctypes.byref(c)):
            p0 = wintypes.POINT(c.left, c.top)
            p1 = wintypes.POINT(c.right, c.bottom)
            u.ClientToScreen(fg, ctypes.byref(p0))
            u.ClientToScreen(fg, ctypes.byref(p1))
            rects.append((p0.x, p0.y, p1.x, p1.y))
        mon = u.MonitorFromWindow(fg, 2)          # MONITOR_DEFAULTTONEAREST
        if mon:
            class MONITORINFO(ctypes.Structure):
                _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT),
                            ("rcWork", wintypes.RECT), ("dwFlags", wintypes.DWORD)]
            mi = MONITORINFO()
            mi.cbSize = ctypes.sizeof(MONITORINFO)
            if u.GetMonitorInfoW(mon, ctypes.byref(mi)):
                m = mi.rcMonitor
                # full screen: the front window covers its whole monitor
                if rects and abs(rects[0][0] - m.left) <= tol and abs(rects[0][2] - m.right) <= tol \
                        and abs(rects[0][1] - m.top) <= tol and abs(rects[0][3] - m.bottom) <= tol:
                    rects.append((m.left, m.top, m.right, m.bottom))
        if any(same(a) for a in rects):
            return ""          # the window in front owns the mouse: a game the user plays
    u.ClipCursor(None)
    title = ctypes.create_unicode_buffer(200)
    if fg:
        u.GetWindowTextW(fg, title, 200)
    return "released a cursor trap %d,%d-%d,%d (front window: %s)" % (r.left, r.top, r.right, r.bottom,
                                                                       title.value or "?")


def _clip_loop() -> None:
    try:
        import ctypes
        # Per-monitor DPI aware, so the clip and the window rectangles are in the same pixels.
        try:
            ctypes.windll.user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
        except Exception:
            pass
    except Exception:
        return
    while True:
        try:
            msg = _clip_check_once()
            if msg:
                _watch["released"] += 1
                _watch["last"] = _time.strftime("%H:%M:%S ") + msg
                if _watch["released"] <= 20 or _watch["released"] % 50 == 0:
                    print("[pointer_guard] " + msg, flush=True)
        except Exception:
            pass
        _time.sleep(0.25)


def start_clip_watch() -> bool:
    """Start the watcher once, on Windows only. Cheap: one Win32 call four times a second."""
    if _os.name != "nt" or _watch["started"]:
        return False
    _watch["started"] = True
    _threading.Thread(target=_clip_loop, name="pointer-guard", daemon=True).start()
    return True


def clip_watch_status() -> dict:
    return {"running": _watch["started"], "released": _watch["released"], "last": _watch["last"]}
