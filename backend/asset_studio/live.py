"""A live link into the running game — read it, drive it, change it while it runs.

The visual review harness answers "does this read in play". It drives a fake clock, takes the
frames you name, and hands back a contact sheet. That is the right tool for judging art and the
wrong tool for everything else: it cannot tell you WHY the mountain is black, because it returns
pixels and pixel statistics, and a picture cannot say `material.diffuse is #000000`.

This module is the other half. It keeps one tab of the game open on the REAL clock — the same
headless Chrome the review harness already runs, one more tab, no second process — and lets an
agent ask the running game questions and change it on the spot:

    curl .../api/live/open  -d '{"project":"…"}'
      -> {"engine":"playcanvas","engine_version":"PlayCanvas 2.21.4","found_at":"__game.renderer.app"}
    curl .../api/live/eval  -d '{"project":"…","js":"__game.renderer.app.scene.ambientLight"}'
      -> {"value":{"__type":"Color","r":0.604,"g":0.643,"b":0.741,"a":1}}
    curl .../api/live/eval  -d '{"project":"…","js":"__game.renderer.app.scene.ambientLight.set(1,0,0)"}'

The last one is the point. An agent can try a value in the live game in 200ms, look at it, and
only then write it to the file — instead of editing, rebuilding, screenshotting and guessing.

`found_at` is not decoration. A game built with a bundler has no `window.pc` and no `window.THREE`:
the engine is an ES module and its app object lives in module scope, unreachable from outside. So
the shim hunts it — it diffs the page's globals against a blank iframe's and walks what is left.
On the game this was built against that lands on `__game.renderer.app`, a path no list of likely
names would ever have held.

Nothing here holds a socket open between calls. The TAB is what persists; every request opens its
own short-lived connection to the browser, does one job and closes. That is why a backend restart,
a crashed request or a stalled agent can never leak a connection, and why the game keeps running
through all of it.
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import re
from urllib.parse import quote
import threading
import time
from pathlib import Path
from typing import Any, Optional

from .config import DATA_DIR, settings
from .live_shim import SHIM

try:
    import websockets
except Exception:                                    # pragma: no cover - optional at import time
    websockets = None                                # type: ignore

_LIVE_DIR = DATA_DIR / "live"

# project key -> {"target": id, "url": str, "device": str, "opened": ts, "seen": ts, "project": str}
_tabs: dict[str, dict] = {}
_lock = threading.Lock()

_DEVICES = {
    "desktop": {"width": 1280, "height": 720, "dpr": 1, "mobile": False, "touch": False},
    "phone": {"width": 390, "height": 844, "dpr": 3, "mobile": True, "touch": True},
    "tablet": {"width": 820, "height": 1180, "dpr": 2, "mobile": True, "touch": True},
}
_MOBILE_UA = ("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/126.0.0.0 Mobile Safari/537.36")

_NAV_SETTLE = 1.2          # seconds before we even ask the page what it is
_MAX_VALUE = 120_000       # characters of one answer; past this an agent is reading noise


def _engine_pref(key: str, default=None):
    """One of the Studio engine settings (Settings → Studio engine): a nested dict under `engine`."""
    try:
        v = (settings.get("engine") or {}).get(key)
    except Exception:
        v = None
    return default if v is None else v


def enabled() -> bool:
    return bool(settings.get("cc_live", True))


def available() -> tuple[bool, str]:
    """Can this machine hold a live tab at all? Same browser, same answer as the review harness."""
    if websockets is None:
        return False, "the websockets package is missing"
    try:
        from . import review
        return review.available()
    except Exception as e:                           # pragma: no cover - defensive
        return False, str(e)


def key_for(project: str) -> str:
    try:
        return str(Path(project).resolve()).lower()
    except Exception:
        return str(project).lower()


def _slug(project: str) -> str:
    """A short readable folder name — the project's own name, plus enough of a hash to be unique."""
    import hashlib
    name = "".join(c if c.isalnum() or c in "-_" else "-" for c in Path(project).name)[:40]
    return "%s-%s" % (name or "project", hashlib.sha1(key_for(project).encode()).hexdigest()[:8])


# ---------------------------------------------------------------------------
# Where the game is served from
# ---------------------------------------------------------------------------
def origin_for(project: Path, start_dev: bool = True) -> tuple[str, str]:
    """A live session wants the project's own dev server, not a built snapshot.

    `dist/` is a photograph: the agent edits a file, the page does not change, and it concludes
    the edit did nothing. The dev server hot-reloads, so an edit shows up in the tab it is already
    looking at. Only when there is no dev script do we fall back to serving the folder.
    """
    from . import dev_server
    try:
        url = dev_server.running_url(project)
        if url:
            return url.rstrip("/"), "the project's running dev server"
    except Exception:
        pass
    if start_dev:
        try:
            if dev_server.script_for(project):
                # Bounded: an HTTP call an agent is waiting on must not sit for the module default.
                got = dev_server.start(project, timeout=25.0)
                if got.get("url"):
                    return str(got["url"]).rstrip("/"), "a dev server this call started"
        except Exception:
            pass
    from . import review
    return review.origin_for(project)


# ---------------------------------------------------------------------------
# One short connection per call
# ---------------------------------------------------------------------------
class _Live:
    """A CDP session bound to one live tab, for the length of one request."""

    def __init__(self, cdp, sid: str):
        self.cdp = cdp
        self.sid = sid

    async def call(self, method: str, params: Optional[dict] = None) -> dict:
        return await self.cdp.call(method, params or {}, self.sid)

    async def raw(self, expr: str, wait: bool = True) -> Any:
        return await self.cdp.js(expr, self.sid, wait=wait)

    async def ask(self, expr: str, depth: int = 6) -> Any:
        """Evaluate and bring the answer back as data, however tangled the value is.

        `returnByValue` on a live engine object either fails or returns a megabyte, so the page
        flattens it first with `__live.json` and hands over a string.

        The depth is a parameter because a scene dump is already bounded by its own tree depth and
        width — flattening it a second time at 6 turned the leaves of a depth-2 tree into the
        string "[Array]", which is not an answer.

        Wrapped in an async IIFE so an expression that returns a PROMISE is awaited. Without it
        `awaitPromise` only ever saw the finished string from `JSON.stringify`, so an async call
        like `__forge.ensure()` came back as a flattened Promise object and read as a failure.
        Awaiting a non-promise is free, so every caller can share one path.
        """
        out = await self.raw("(async()=>JSON.stringify(__live.json(await (%s), %d)))()"
                             % (expr, int(depth)))
        if not out:
            return None
        return json.loads(out)


async def _connect(ws_url: str):
    return await websockets.connect(ws_url, max_size=32 * 1024 * 1024)


async def _shim_present(live: _Live) -> bool:
    try:
        return bool(await live.raw("!!window.__live"))
    except Exception:
        return False


async def _install_shim(live: _Live, for_future_loads: bool = True) -> None:
    """Put the instrumentation in, and keep it in across reloads.

    Registering for new documents is what makes the shim see the FIRST error and the first frame,
    which is the whole reason it is worth having. Evaluating it now is what makes it work on the
    page that is already open — a reattach after a backend restart, say.
    """
    if for_future_loads:
        try:
            await live.call("Page.addScriptToEvaluateOnNewDocument", {"source": SHIM})
        except Exception:
            pass
    if not await _shim_present(live):
        await live.raw(SHIM, wait=False)


# Runs on the array queryObjects hands back, inside the page, and pins the first live instance.
_PICK = ("function (kind) { for (var i = 0; i < this.length; i++) { try { "
         "if (window.__live && window.__live.pin(this[i], kind)) return true; } catch (e) {} } "
         "return false; }")


async def _bridge(s: "_Live", entry: dict) -> dict:
    """When the page cannot find its own engine, find it in the heap instead.

    Phaser and PixiJS are the common case and they defeat the in-page hunt completely: the UMD
    build puts the CLASS on `window` (`Phaser`, `PIXI`) but the INSTANCE is a local inside the
    game's own closure, so nothing reachable from `window` points at it. No amount of walking the
    page's globals will ever reach it.

    The debugger can. `Runtime.queryObjects` returns every live object in the heap with a given
    prototype, and `Phaser.Game.prototype` IS reachable. Measured on a real Phaser 3.90 build:
    one instance, found in a few milliseconds. The instance is then pinned back into the page as
    `__live.pinned`, so every later call is an ordinary evaluate with no debugger involved.

    Once per tab, because the query forces a major garbage collection first — that is documented
    Chrome behaviour, not a surprise, and it is why this is not on the fast path.
    """
    reach = await s.ask("__live.reach()") or {}
    if reach.get("reachable") or entry.get("bridged"):
        return reach
    entry["bridged"] = True
    try:
        probes = await s.ask("__live.probes()") or []
    except Exception:
        return reach
    for probe in probes:
        try:
            kind, expr = probe[0], probe[1]
            r = await s.call("Runtime.evaluate", {"expression": expr, "returnByValue": False})
            oid = (r.get("result") or {}).get("objectId")
            if not oid:
                continue
            q = await s.call("Runtime.queryObjects", {"prototypeObjectId": oid})
            arr = (q.get("objects") or {}).get("objectId")
            if not arr:
                continue
            got = await s.call("Runtime.callFunctionOn", {
                "objectId": arr, "returnByValue": True,
                "arguments": [{"value": kind}], "functionDeclaration": _PICK})
            if (got.get("result") or {}).get("value"):
                return await s.ask("__live.reach()") or reach
        except Exception:
            continue
    return reach


async def _open_target(cdp, url: str, dev: dict) -> str:
    # `newWindow`: a current Chrome refuses a size on a plain tab ("Target position can only be set
    # for new windows"). The one on this machine was old enough not to mind; a fresh PC's is not.
    t = await cdp.call("Target.createTarget",
                       {"url": "about:blank", "width": dev["width"], "height": dev["height"], "newWindow": True})
    return t["targetId"]


async def _attach(cdp, target_id: str) -> _Live:
    sid = (await cdp.call("Target.attachToTarget", {"targetId": target_id, "flatten": True}))["sessionId"]
    live = _Live(cdp, sid)
    await live.call("Page.enable", {})
    await live.call("Runtime.enable", {})
    return live


async def _apply_device(live: _Live, dev: dict) -> None:
    await live.call("Emulation.setDeviceMetricsOverride", {
        "width": dev["width"], "height": dev["height"],
        "deviceScaleFactor": dev["dpr"], "mobile": bool(dev["mobile"]),
    })
    try:
        await live.call("Emulation.setTouchEmulationEnabled",
                        {"enabled": bool(dev["touch"]), "maxTouchPoints": 5 if dev["touch"] else 1})
    except Exception:
        pass
    if dev["mobile"]:
        try:
            await live.call("Emulation.setUserAgentOverride", {"userAgent": _MOBILE_UA})
        except Exception:
            pass


async def _targets_alive(cdp) -> set:
    got = await cdp.call("Target.getTargets", {})
    return {t.get("targetId") for t in got.get("targetInfos", []) if t.get("type") == "page"}


def _device_of(name: str, width: int = 0, height: int = 0) -> dict:
    """The viewport to judge in. An explicit size wins; then a named device; then the shared one.

    `cc_engine_view` is what the engine window is set to, so an agent that names nothing looks at
    the game at the same resolution the user is looking at it. Judging a 1920x1080 game in a 900px
    pane is judging a different layout — the HUD reflows and text that fits stops fitting.
    """
    key = str(name or "").lower()
    if not key and not width and not height:
        try:
            view = settings.get("cc_engine_view") or {}
            w, h = int(view.get("w") or 0), int(view.get("h") or 0)
            if w and h:
                return {"width": max(200, min(3840, w)), "height": max(200, min(2160, h)),
                        "dpr": 1, "mobile": h > w, "touch": h > w}
        except Exception:
            pass
    dev = dict(_DEVICES.get(key or "desktop") or _DEVICES["desktop"])
    if width:
        dev["width"] = max(200, min(3840, int(width)))
    if height:
        dev["height"] = max(200, min(2160, int(height)))
    return dev


async def _boot(cdp, entry: dict, url: str, dev: dict, wait_ms: int) -> _Live:
    """Make a tab that is showing the game, whatever state we were in before."""
    target = await _open_target(cdp, url, dev)
    live = await _attach(cdp, target)
    await _apply_device(live, dev)
    await _install_shim(live)
    await live.call("Page.navigate", {"url": url})
    await asyncio.sleep(max(_NAV_SETTLE, wait_ms / 1000.0))
    entry["target"] = target
    entry["bridged"] = False        # a new document has a new heap; the old pin did not survive
    return live


async def _session(entry: dict, want_url: str = "", wait_ms: int = 0) -> tuple[Any, _Live]:
    """Attach to this project's tab, or make one. Self-healing on purpose.

    The browser is reaped after ten idle minutes, and a user can close it from the pill. An agent
    that calls `/eval` an hour later should get its answer, not a lecture about a dead tab.
    """
    from . import review
    ws_url = review._ensure_browser()
    ws = await _connect(ws_url)
    cdp = review._Cdp(ws)
    dev = _device_of(entry.get("device") or "desktop",
                     entry.get("width") or 0, entry.get("height") or 0)
    url = want_url or entry.get("url") or "about:blank"
    try:
        target = entry.get("target") or ""
        if target and target in await _targets_alive(cdp):
            live = await _attach(cdp, target)
            if not await _shim_present(live):
                await _install_shim(live)
            if want_url and want_url != entry.get("url"):
                await live.call("Page.navigate", {"url": want_url})
                await asyncio.sleep(max(_NAV_SETTLE, wait_ms / 1000.0))
                entry["url"] = want_url
            return ws, live
        live = await _boot(cdp, entry, url, dev, wait_ms or 1500)
        entry["url"] = url
        return ws, live
    except Exception:
        await ws.close()
        raise


def _run(fn):
    """Run one coroutine that needs a live session, and always close the socket."""
    return asyncio.run(fn())


def _entry(project: str, create: bool = True) -> Optional[dict]:
    k = key_for(project)
    with _lock:
        e = _tabs.get(k)
        if e is None and create:
            e = {"project": str(Path(project)), "target": "", "url": "", "device": "desktop",
                 "width": 0, "height": 0, "opened": time.time(), "seen": time.time(), "how": ""}
            _tabs[k] = e
        if e is not None:
            e["seen"] = time.time()
        return e


def _guard(project: str, forge: bool = False) -> Optional[dict]:
    """The two refusals worth making before anything touches a browser.

    The forge has a switch of its own (cc_forge): it is how an asset gets MADE, and a person may
    want it with the live link off — or, the other way round, want the forge gone entirely, in
    which case the agent is not told about it and this refuses as well."""
    if forge:
        if not settings.get("cc_forge", True):
            return {"ok": False, "error": "The forge is off. Turn it on in Settings → Studio engine → Forge."}
    elif not enabled():
        return {"ok": False, "error": "Live game link is off. Turn it on in Settings → Planning."}
    ok, why = available()
    if not ok:
        return {"ok": False, "error": why}
    if not project or not Path(project).exists():
        return {"ok": False, "error": f"no such folder: {project}"}
    return None


# ---------------------------------------------------------------------------
# The operations
# ---------------------------------------------------------------------------
def open_(project: str, url: str = "", device: str = "", width: int = 0, height: int = 0,
          reload: bool = False, start_dev: bool = True, wait_ms: int = 1500) -> dict:
    bad = _guard(project)
    if bad:
        return bad
    root = Path(project)
    how = ""
    if not url:
        try:
            origin, how = origin_for(root, start_dev=start_dev)
        except Exception as e:
            return {"ok": False, "error": f"could not find a way to serve the project: {e}"}
        url = origin.rstrip("/") + "/"
    e = _entry(project)
    if device:
        e["device"] = device
    if width:
        e["width"] = width
    if height:
        e["height"] = height
    if how:
        e["how"] = how
    if reload:
        e["target"] = ""

    async def go():
        ws, live = await _session(e, want_url=url, wait_ms=wait_ms)
        try:
            await _bridge(live, e)
            # The editor's sidecar, when the project has one: the shim applies it to every three.js
            # scene it finds, now and as they appear, so a game opened live carries the edits made
            # in the Edit tab without a line of code. (Named by URL; the shim fetches it itself.)
            try:
                sidecar = root / "studio.edits.json"
                if sidecar.is_file() and _engine_pref("live_sidecar", True):
                    sc_url = "http://127.0.0.1:8777/api/workspace/file?path=" + quote(str(sidecar))
                    await live.raw("__live.sidecar && __live.sidecar(%s)" % json.dumps(sc_url), wait=False)
            except Exception:
                pass
            return await live.ask("__live.ready()")
        finally:
            await ws.close()

    try:
        ready = _run(go) or {}
    except Exception as ex:
        return {"ok": False, "error": str(ex)}
    e["url"] = url
    e["engine"] = ready.get("engine") or "?"
    return {"ok": True, "url": url, "served_by": e.get("how") or "",
            "device": e.get("device") or "desktop", **ready}


def evaluate(project: str, js: str, depth: int = 6) -> dict:
    """Run an expression, or a block of statements, and bring the value back.

    Expression first, statements second, because `pc.app.scene.ambientLight` is what an agent
    types nine times out of ten and wrapping it in a function body would make it return nothing.
    A block only has to say `return` if it wants an answer.
    """
    bad = _guard(project)
    if bad:
        return bad
    if not str(js).strip():
        return {"ok": False, "error": "nothing to run"}
    e = _entry(project)
    d = max(1, min(12, int(depth or 6)))
    # One round trip carries both answers, and the console half is read back from a MARK rather
    # than drained. Draining here was the first version, and it quietly emptied /api/live/console
    # forever: every eval swallowed the records before the endpoint that owns them could report.
    env = ("(async()=>{const m=__live.mark();const v=await (%s);"
           "return JSON.stringify({v:__live.cap(v,%d,%d),c:__live.since(m)});})()")
    as_expr = env % (js, d, _MAX_VALUE)
    as_body = env % ("(async()=>{%s})()" % js, d, _MAX_VALUE)

    async def go():
        ws, live = await _session(e)
        try:
            try:
                return await live.raw(as_expr), "expression"
            except Exception as first:
                if "SyntaxError" not in str(first):
                    raise
                return await live.raw(as_body), "statements"
        finally:
            await ws.close()

    try:
        out, form = _run(go)
    except Exception as ex:
        return {"ok": False, "error": str(ex).strip()[:1200]}
    try:
        env_out = json.loads(out) if out else {}
    except Exception:
        return {"ok": False, "error": "the page returned something that is not JSON",
                "raw": str(out)[:2000]}
    value = env_out.get("v")
    res: dict = {"ok": True, "value": value, "form": form}
    if isinstance(value, dict) and value.get("__truncated"):
        res["note"] = ("the answer was %d chars and the limit is %d — ask for one field, not the "
                       "whole object" % (value["__truncated"], value.get("__limit", _MAX_VALUE)))
    errs = env_out.get("c") or []
    if errs:
        res["console"] = errs[:40]
    return res


def scene(project: str, depth: int = 3, wide: int = 40, root: str = "", index: int = 0) -> dict:
    bad = _guard(project)
    if bad:
        return bad
    e = _entry(project)
    opts = json.dumps({"depth": int(depth), "wide": int(wide),
                       "root": root or None, "index": int(index)})

    async def go():
        ws, live = await _session(e)
        try:
            await _bridge(live, e)
            # 14, not the default: the tree is already bounded by `depth` and `wide`, so the only
            # thing a low serialisation depth can do here is hide the leaves.
            return await live.ask("__live.scene(%s)" % opts, depth=14)
        finally:
            await ws.close()

    try:
        return {"ok": True, **(_run(go) or {})}
    except Exception as ex:
        return {"ok": False, "error": str(ex)}


def find(project: str, query: str, limit: int = 25) -> dict:
    bad = _guard(project)
    if bad:
        return bad
    e = _entry(project)

    async def go():
        ws, live = await _session(e)
        try:
            await _bridge(live, e)
            return await live.ask("__live.find(%s,%d)" % (json.dumps(str(query)), int(limit)))
        finally:
            await ws.close()

    try:
        return {"ok": True, **(_run(go) or {})}
    except Exception as ex:
        return {"ok": False, "error": str(ex)}


def console(project: str, level: str = "all", drain: bool = True) -> dict:
    """What the page said. Draining by default, so two calls do not report the same error twice."""
    bad = _guard(project)
    if bad:
        return bad
    e = _entry(project)

    async def go():
        ws, live = await _session(e)
        try:
            return await live.ask("__live.%s()" % ("drain" if drain else "peek"))
        finally:
            await ws.close()

    try:
        rows = _run(go) or []
    except Exception as ex:
        return {"ok": False, "error": str(ex)}
    lvl = str(level or "all").lower()
    if lvl in ("warn", "error", "bad"):
        keep = {"error", "warn", "promise", "resource", "net"} if lvl != "error" \
            else {"error", "promise", "resource"}
        rows = [r for r in rows if r.get("kind") in keep]
    counts: dict[str, int] = {}
    for r in rows:
        counts[r.get("kind", "?")] = counts.get(r.get("kind", "?"), 0) + 1
    return {"ok": True, "counts": counts, "records": rows[:200],
            "more": max(0, len(rows) - 200)}


def perf(project: str, ms: int = 1500) -> dict:
    """What a frame of this game COSTS. Read `frame_ms_median`, not `fps`.

    The review harness drives the clock by hand so every run matches, which is exactly why it can
    never report timing: that clock is ours. Here the clock is real — but headless Chrome does not
    wait for a monitor, so `requestAnimationFrame` runs as fast as the work allows and the fixture
    here measured 360fps. That number is a CEILING, not what a player sees.

    The useful number survives that: 16.7ms is the whole 60fps budget, and a frame that costs 2.8ms
    of work has room while one that costs 24ms cannot hit 60 anywhere. So `budget_60_pct` is
    reported beside the raw figures, and the ceiling is labelled as one.
    """
    bad = _guard(project)
    if bad:
        return bad
    e = _entry(project)
    span = max(200, min(20_000, int(ms or 1500)))

    async def go():
        ws, live = await _session(e)
        try:
            await live.raw("__live.resetPerf()")
            await asyncio.sleep(span / 1000.0)
            return await live.ask("__live.perf()")
        finally:
            await ws.close()

    try:
        got = _run(go) or {}
    except Exception as ex:
        return {"ok": False, "error": str(ex)}
    out = {"ok": True, "window_ms": span, "vsync": False, **got}
    med = float(got.get("frame_ms_median") or 0)
    p95 = float(got.get("frame_ms_p95") or 0)
    if med > 0:
        out["budget_60_pct"] = round(med / 16.67 * 100, 1)
        out["budget_60_pct_p95"] = round(p95 / 16.67 * 100, 1)
    if got.get("hidden"):
        out["note"] = ("the tab was backgrounded, so Chrome throttled rAF — these numbers are the "
                       "throttle, not the game")
    elif got.get("frames", 0) < 5:
        out["note"] = "almost no frames in the window: this page may not animate at all"
    elif med > 16.67:
        out["note"] = ("a frame costs %.1fms and the 60fps budget is 16.7ms — this cannot hit 60 "
                       "on this machine. `fps` is a headless ceiling; read frame_ms." % med)
    else:
        out["note"] = ("a frame costs %.1fms of the 16.7ms 60fps budget (%.0f%%). `fps` is a "
                       "headless ceiling — there is no monitor to wait for — so judge cost, not "
                       "that number." % (med, out.get("budget_60_pct", 0)))
    return out


# ---------------------------------------------------------------------------
# Driving it
# ---------------------------------------------------------------------------
def _pair(ev: dict, name: str, dev: dict) -> tuple[float, float]:
    """Pixels by default; `n`-prefixed keys are fractions of the viewport.

    Guessing "a value under 1 must be a fraction" was the first version, and it makes x=1 mean
    two different things. Two names, one rule each: `x`/`y` are pixels, `nx`/`ny` are 0..1.
    """
    W, H = float(dev["width"]), float(dev["height"])
    if name == "point":
        if "nx" in ev or "ny" in ev:
            return float(ev.get("nx", 0)) * W, float(ev.get("ny", 0)) * H
        return float(ev.get("x", 0) or 0), float(ev.get("y", 0) or 0)
    npt = ev.get("n" + name)
    if isinstance(npt, (list, tuple)) and len(npt) >= 2:
        return float(npt[0]) * W, float(npt[1]) * H
    pt = ev.get(name)
    if isinstance(pt, (list, tuple)) and len(pt) >= 2:
        return float(pt[0]), float(pt[1])
    return _pair(ev, "point", dev)


async def _one_input(live: _Live, ev: dict, dev: dict) -> None:
    kind = str(ev.get("type") or "").lower()
    W, H = dev["width"], dev["height"]
    x, y = _pair(ev, "point", dev)

    if kind == "wait":
        await asyncio.sleep(max(0.0, min(10.0, float(ev.get("ms", 100)) / 1000.0)))
        return
    if kind == "js":
        await live.raw(str(ev.get("js") or ""), wait=False)
        return
    if kind in ("key", "keydown", "keyup", "press"):
        k = str(ev.get("key") or "")
        code = str(ev.get("code") or "")
        vk = int(ev.get("keyCode") or 0)
        base = {"key": k, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk}
        down = dict(base, type="keyDown")
        if len(k) == 1:
            down["text"] = k
        if kind != "keyup":
            await live.call("Input.dispatchKeyEvent", down)
        if kind in ("key", "press", "keyup"):
            hold = float(ev.get("ms", 60)) / 1000.0
            if kind != "keyup" and hold > 0:
                await asyncio.sleep(min(2.0, hold))
            await live.call("Input.dispatchKeyEvent", dict(base, type="keyUp"))
        return
    if kind == "text":
        await live.call("Input.insertText", {"text": str(ev.get("text") or "")})
        return
    if kind in ("move", "mousemove"):
        await live.call("Input.dispatchMouseEvent",
                        {"type": "mouseMoved", "x": x, "y": y, "button": "none"})
        return
    if kind in ("click", "mouse", "down", "up"):
        btn = str(ev.get("button") or "left")
        base = {"x": x, "y": y, "button": btn, "clickCount": 1, "buttons": 1}
        await live.call("Input.dispatchMouseEvent", {**base, "type": "mouseMoved", "buttons": 0})
        if kind != "up":
            await live.call("Input.dispatchMouseEvent", {**base, "type": "mousePressed"})
        if kind in ("click", "mouse", "up"):
            await asyncio.sleep(min(2.0, float(ev.get("ms", 40)) / 1000.0))
            await live.call("Input.dispatchMouseEvent", {**base, "type": "mouseReleased", "buttons": 0})
        return
    if kind == "wheel":
        await live.call("Input.dispatchMouseEvent",
                        {"type": "mouseWheel", "x": x, "y": y, "button": "none",
                         "deltaX": float(ev.get("dx", 0)), "deltaY": float(ev.get("dy", -120))})
        return
    if kind in ("tap", "touch"):
        pt = [{"x": x, "y": y, "id": 1, "radiusX": 4, "radiusY": 4, "force": 1}]
        await live.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": pt})
        await asyncio.sleep(min(2.0, float(ev.get("ms", 60)) / 1000.0))
        await live.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        return
    if kind == "swipe":
        ax, ay = _pair(ev, "from", dev)
        bx, by = _pair(ev, "to", dev)
        steps = max(2, min(40, int(ev.get("steps", 12))))
        total = max(0.05, min(5.0, float(ev.get("ms", 300)) / 1000.0))
        pt = lambda X, Y: [{"x": X, "y": Y, "id": 1, "radiusX": 4, "radiusY": 4, "force": 1}]
        await live.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": pt(ax, ay)})
        for i in range(1, steps + 1):
            f = i / steps
            await live.call("Input.dispatchTouchEvent",
                            {"type": "touchMove",
                             "touchPoints": pt(ax + (bx - ax) * f, ay + (by - ay) * f)})
            await asyncio.sleep(total / steps)
        await live.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        return
    raise ValueError("unknown input type %r" % kind)


def send_input(project: str, events: list) -> dict:
    """Keys, mouse, wheel, touch taps and swipes — in the order given, with waits between.

    Touch is here because half of this user's game is a phone layout, and a mouse click is not a
    touch: a game that listens for `touchstart` never hears `mousedown`.
    """
    bad = _guard(project)
    if bad:
        return bad
    evs = [e for e in (events or []) if isinstance(e, dict)]
    if not evs:
        return {"ok": False, "error": "no events"}
    if len(evs) > 200:
        return {"ok": False, "error": "at most 200 events in one call"}
    e = _entry(project)
    dev = _device_of(e.get("device") or "desktop", e.get("width") or 0, e.get("height") or 0)

    async def go():
        ws, live = await _session(e)
        try:
            mark = await live.raw("__live.mark()")
            done = 0
            for ev in evs:
                await _one_input(live, ev, dev)
                done += 1
            # What THIS input caused, and nothing older. Not a drain: /api/live/console owns that.
            errs = await live.ask("__live.since(%d)" % int(mark or 0)) or []
            return done, errs
        finally:
            await ws.close()

    try:
        done, errs = _run(go)
    except Exception as ex:
        return {"ok": False, "error": str(ex)}
    out = {"ok": True, "sent": done}
    if errs:
        out["console"] = errs[:40]
    return out


def shot(project: str, path: str = "", full: bool = False) -> dict:
    """One frame, right now. Not a substitute for the review harness — a way to look after a poke."""
    bad = _guard(project)
    if bad:
        return bad
    e = _entry(project)
    out = Path(path) if path else (_LIVE_DIR / _slug(project) / ("shot-%d.png" % int(time.time())))

    async def go():
        ws, live = await _session(e)
        try:
            params: dict = {"format": "png"}
            if full:
                params["captureBeyondViewport"] = True
            got = await live.call("Page.captureScreenshot", params)
            return got.get("data") or ""
        finally:
            await ws.close()

    try:
        data = _run(go)
    except Exception as ex:
        return {"ok": False, "error": str(ex)}
    if not data:
        return {"ok": False, "error": "the browser returned no image"}
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(base64.b64decode(data))
    return {"ok": True, "path": str(out), "bytes": out.stat().st_size}


# ---------------------------------------------------------------------------
# The forge — write asset code, see the asset
# ---------------------------------------------------------------------------
_VIEWS = ("3q", "front", "back", "side", "left", "top", "bottom", "low", "hero", "back3q")
# A PRESET IS A SHORTCUT, NOT THE SET OF ALLOWED ANGLES. Ten names cannot contain the angle a
# particular photograph was taken from, and an agent asked to match a picture needs exactly that
# angle. So a view is a name OR a spec: `az=35`, `az=35,el=12`, `az=35,el=12,zoom=2`. Azimuth 0
# looks at the subject's front, 90 at its right side; elevation lifts the camera; zoom divides the
# framing margin, so zoom=3 is a close-up of the whole subject.
_SPEC_RE = re.compile(r"^\s*(?:(?:az|azimuth|el|elev|elevation|zoom|z)\s*=\s*-?\d+(?:\.\d+)?"
                      r"\s*[,;\s]*)+$", re.I)


def _view_ok(v: str) -> str:
    """The view string to send to the page, or '' if it is neither a preset nor a spec."""
    t = str(v or "").strip()
    if t in _VIEWS:
        return t
    if "=" in t and _SPEC_RE.match(t) and len(t) <= 60:
        return t.replace(" ", "")
    return ""
# `faces` and `matcap` are Blender's two most useful overlays, and both answer a question a lit
# render cannot. `faces` shows an inverted winding as a red surface — an asset here shipped built
# inside out and it took a signed-volume check in Node to find. `matcap` drops colour and lighting
# so what is left is form, which is what a silhouette does in two dimensions.
_PASSES = ("silhouette", "wireframe", "normals", "faces", "matcap")
# A sheet is read by a vision model at a fixed budget. Past a dozen panels each one is too small
# to judge, so the picture stops being evidence and becomes a mosaic.
_MAX_PANELS = 12


def _label_params(params: dict, i: int) -> str:
    """A caption a variant can be told apart by: only the values, shortest first."""
    if not isinstance(params, dict) or not params:
        return "#%d" % (i + 1)
    bits = []
    for k, v in list(params.items())[:3]:
        if isinstance(v, float):
            v = round(v, 4)
        bits.append("%s=%s" % (k, v))
    return " ".join(bits)[:38]


# The target picture, remembered per project.
#
# "Check the result against the reference" is not a step an agent should have to remember, and
# comparing a render on screen against an image it read twenty tool calls ago is comparing against
# a memory. So the reference is composited INTO the sheet, first panel, every run -- and the path
# is kept, so it is passed once and then it is simply always there.
_REF_MAX = 4_000_000            # bytes; a reference is a picture, not a texture atlas


def _ref_file(project: str):
    return _LIVE_DIR / _slug(project) / "reference.txt"


def reference(project: str, path: str = "") -> dict:
    """Set or read this project's reference image."""
    f = _ref_file(project)
    if path:
        p = Path(path)
        if not p.is_file():
            return {"ok": False, "error": "no such image: %s" % path}
        try:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(str(p.resolve()), encoding="utf-8")
        except OSError as e:
            return {"ok": False, "error": str(e)}
        return {"ok": True, "reference": str(p.resolve()), "remembered": True}
    try:
        got = f.read_text(encoding="utf-8").strip()
    except OSError:
        got = ""
    return {"ok": True, "reference": got if got and Path(got).is_file() else ""}


def _ref_frame(project: str, ref: str, size):
    """The reference, letterboxed to the render's own panel size so the sheet lays out evenly."""
    path = ""
    if ref:
        got = reference(project, ref)
        if not got.get("ok"):
            return None, got.get("error", "")
        path = got.get("reference") or ""
    else:
        path = reference(project).get("reference") or ""
    if not path:
        return None, ""
    try:
        if Path(path).stat().st_size > _REF_MAX:
            return None, "reference is larger than %d bytes" % _REF_MAX
        from PIL import Image
        im = Image.open(path).convert("RGB")
    except Exception as e:
        return None, "could not read the reference: %s" % str(e)[:120]
    w, h = size
    out = Image.new("RGB", (w, h), (18, 21, 28))
    thumb = im.copy()
    thumb.thumbnail((w, h), Image.LANCZOS)
    out.paste(thumb, ((w - thumb.width) // 2, (h - thumb.height) // 2))
    _rule(out)
    return out, ""


def _rule(im) -> None:
    """Rule the reference in the same 0..1 the part positions are reported in.

    Without it the two halves of the loop speak different languages: the model's parts come back
    as exact numbers, and the target can only be described in words like "a bit left of centre".
    With it, both are coordinates and the correction is a subtraction. x runs 0 at the left edge
    to 1 at the right; y runs 0 at the TOP to 1 at the bottom, which is the picture's own order
    and the one `F.where` uses.

    Drawn faint on purpose. A grid that competes with the artwork has replaced one reading problem
    with another.
    """
    try:
        from PIL import ImageDraw
    except Exception:                                # pragma: no cover - Pillow is a hard dep
        return
    w, h = im.size
    d = ImageDraw.Draw(im, "RGBA")
    for i in range(1, 4):
        x, y = round(w * i / 4.0), round(h * i / 4.0)
        d.line([(x, 0), (x, h)], fill=(255, 255, 255, 34), width=1)
        d.line([(0, y), (w, y)], fill=(255, 255, 255, 34), width=1)
    # Only the quarter marks are labelled. Ticks every tenth would be more precise and less
    # readable, and the agent can interpolate between two labels perfectly well.
    for i in range(1, 4):
        t = "%.2f" % (i / 4.0)
        d.text((round(w * i / 4.0) + 3, 3), t, fill=(150, 150, 150))
        d.text((3, round(h * i / 4.0) + 2), t, fill=(150, 150, 150))
    # A flat grey, not white-with-alpha: PIL draws text fill opaque whatever the alpha
    # says, and a label at full white is a label that competes with the artwork.
    d.text((3, 3), "0,0", fill=(150, 150, 150))


# How small a part has to be before it is honestly unchecked. Below this a feature is a smudge:
# the claws that came out pointing the wrong way measured about ten pixels on the sheet that
# passed them, twelve times.
_TOO_SMALL_PX = 24


def _findings(stats: dict, has_ref: bool, focused: list) -> list:
    """The short lines an agent reads before it opens the picture."""
    out: list = []
    parts = [p for p in (stats.get("parts") or []) if isinstance(p, dict)]
    # `px` is the size of ONE of them. The union of all twelve claws is 101px and tells you
    # nothing; a single claw is 12px, and that is the number that decides whether it was seen.
    small = [p for p in parts
             if isinstance(p.get("px"), (int, float)) and p.get("tris")
             and p["px"] < _TOO_SMALL_PX
             and str(p.get("name", "")).lower() not in [f.lower() for f in focused]]
    if small:
        small.sort(key=lambda p: p.get("px") or 0)
        names = ", ".join("%s (%dpx x%d)" % (p.get("name") or "?", p.get("px") or 0,
                                             p.get("meshes") or 1)
                          for p in small[:5])
        more = "" if len(small) <= 5 else " and %d more" % (len(small) - 5)
        out.append("NOT CHECKED: %d part%s render under %dpx at this framing, so nothing in the "
                   "sheet says whether they are right - %s%s. Re-run with "
                   "--focus %s to actually see %s."
                   % (len(small), "s" if len(small) > 1 else "", _TOO_SMALL_PX, names, more,
                      ",".join(str(p.get("name") or "") for p in small[:3]),
                      "them" if len(small) > 1 else "it"))
    sol = stats.get("solidity") or {}
    n = int(sol.get("surfaces") or 0)
    if n >= 8:
        pairs = int(sol.get("overlapping_pairs") or 0)
        line = ("BUILD: %d separate surfaces, %d pair%s of them interpenetrating; the largest "
                "holds %d%% of the triangles."
                % (n, pairs, "" if pairs == 1 else "s", int(sol.get("largest_share") or 0)))
        if pairs >= max(4, n // 4):
            # Said as a description, never as a rule. A kitbash is the right build for a rifle
            # and the wrong one for a creature that has to read as one soft skin, and no tool can
            # know which of those is being made. What it CAN do is say what was built, early
            # enough that changing method still costs less than patching every seam by hand.
            line += (" Where a subject has to read as one continuous skin, that is usually one "
                     "implicit surface (blobs joined by a smooth minimum) or a weld - "
                     "ops.skin(root) in the mesh tools. For hard-surface work this is fine.")
        out.append(line)
    st = stats.get("stance") or {}
    if st.get("count"):
        out.append("STANCE: %d point%s touch the ground - %d in front of the body centre, %d "
                   "behind it. The tool cannot read the reference's pose; compare this against "
                   "the first panel, and remember a raised limb is a pose decision the geometry "
                   "will not make for you."
                   % (st["count"], "s" if st["count"] > 1 else "", st.get("front", 0),
                      st.get("rear", 0)))
    if not has_ref:
        out.append("NO REFERENCE: pass ref=<image path> once and it is remembered for this "
                   "project, then every sheet carries the target beside the render.")
    return out


def forge(project: str, js: str, views: Optional[list] = None, width: int = 640,
          height: int = 480, background: str = "#1a1e26", ground: bool = False,
          engine: str = "", clear: bool = True, margin: float = 0.0,
          label: str = "", quality: str = "", sky: bool = False,
          variants: Optional[list] = None, turntable: int = 0,
          passes: Optional[list] = None, ref: str = "",
          focus: Optional[list] = None, tags: Optional[list] = None, category: str = "",
          numbers: bool = False, edits: Optional[list] = None) -> dict:
    """Run code that makes an asset, and hand back a picture of what it made.

    This is the loop the Blender MCP gives a modelling agent, for a project whose assets are
    written instead of modelled: run a script, look at the result, change it, look again. The
    parts an agent should never have to write are the parts that make the picture worth anything
    — a neutral backdrop, a three-point rig, and a camera framed on the subject's bounding box so
    the same code frames identically every run and two versions can actually be compared.

    It builds with the project's OWN engine, imported from the module URL the page already
    loaded, so what is judged is what will ship. `import()` works inside the code, which is the
    part that matters most: an agent can preview the game's real `buildMeshes()` rather than a
    copy of it that has already drifted.
    """
    bad = _guard(project, forge=True)
    if bad:
        return bad
    if not str(js).strip():
        return {"ok": False, "error": "nothing to build"}
    # A 35% margin was a third of every panel spent on empty backdrop, which is a third of
    # the resolution the subject could have had. The framing loop below already widens
    # whenever the subject touches the border, so a tight default cannot clip anything.
    margin = float(margin or _engine_pref("forge_margin") or 1.06)
    want = [w for w in (_view_ok(v) for v in
                        (views or _engine_pref("forge_views") or ["3q"])) if w] or ["3q"]
    variant_list = [v for v in (variants or []) if isinstance(v, dict)]
    pass_list = [p for p in (passes or []) if p in _PASSES]
    focus_list = [str(f).strip() for f in (focus or []) if str(f).strip()][:_MAX_PANELS]
    # Grab a part by name and move it, with no rebuild and nothing written to disk. See
    # `__forge.apply` for the shape of one edit.
    edit_list = [e for e in (edits or []) if isinstance(e, dict) and e.get("target")][:40]
    turn_steps = max(0, min(_MAX_PANELS, int(turntable or 0)))
    if turn_steps == 1:
        turn_steps = 0                      # one step is just a view; say so by ignoring it
    if variant_list:
        # Variants own the sheet: a grid of parameter sets crossed with a grid of angles is
        # unreadable at any panel size worth rendering.
        variant_list = variant_list[:_MAX_PANELS]
        want, turn_steps, pass_list = want[:1], 0, []
    elif turn_steps:
        pass_list = pass_list[:max(0, _MAX_PANELS - turn_steps)]
    else:
        want = want[:_MAX_PANELS]
        pass_list = pass_list[:max(0, _MAX_PANELS - len(want))]
    _doing(project, "building", ", ".join(want) + (" · %d edits" % len(edit_list) if edit_list else ""),
           label or "")
    e = _entry(project)
    # Never opened on the live link — or the live link is off, which on a fresh install it is: the
    # forge opens the project's own page itself, because that page is where the engine comes from.
    # The forge's switch is the permission here, not the live link's.
    want_url = ""
    if not e.get("url"):
        try:
            origin, how = origin_for(Path(project), start_dev=True)
            want_url = origin.rstrip("/") + "/"
            if how:
                e["how"] = how
        except Exception as ex:
            return {"ok": False, "error": f"could not find a way to serve the project: {ex}"}
    opts = json.dumps({"width": int(width), "height": int(height), "background": background,
                       "ground": bool(ground), "engine": engine or "", "sky": bool(sky)})
    # Resolved BEFORE the browser is touched, because it decides whether the extra silhouette
    # capture is worth taking. No reference, no score, nothing to capture.
    score_ref = "" if numbers else (
        (reference(project, ref) if ref else reference(project)).get("reference") or "")
    # Destructured, not injected with `new Function`: a page with a content-security policy
    # blocks the latter, and the names an agent writes against have to be plain identifiers.
    body = ("(async()=>{const __c=__forge.ctx();"
            "const {pc,THREE,engine,app,device,renderer,scene,camera,root,forge,add,clear,log,"
            "params}=__c;"
            "const __m=__live.mark();"
            "let __v,__e;try{__v=await (async()=>{%s})();}catch(err){__e=String(err&&err.stack||err);}"
            "return JSON.stringify({v:__live.cap(__v,4,%d),e:__e,c:__live.since(__m)});})()"
            % (js, _MAX_VALUE))

    async def go():
        ws, live = await _session(e, want_url=want_url, wait_ms=1500 if want_url else 0)
        try:
            if want_url:
                await _bridge(live, e)
                e["url"] = want_url
            from .live_forge import FORGE
            if not await live.raw("!!window.__forge"):
                await live.raw(FORGE, wait=False)
            built = await live.ask("__forge.ensure(%s)" % opts)
            if not (built or {}).get("ok"):
                return {"built": built}
            # WHERE EACH PART LANDED IN THE FRAME, filled in while the first view's camera is
            # still set. A screen position measured after the camera has moved on describes a
            # picture nobody was shown.
            placement: dict = {}

            async def run_once(params: Optional[dict]) -> dict:
                if clear:
                    await live.raw("__forge.clear()")
                await live.raw("__forge.params = %s" % json.dumps(params or {}))
                try:
                    got_run = json.loads(await live.raw(body) or "{}")
                except Exception as ex:
                    return {"e": str(ex)[:600]}
                # AFTER the build, BEFORE the camera. An edit is a nudge to what the code made,
                # so it has to happen once the code has made it, and it has to be in place before
                # anything is measured or framed — otherwise the numbers describe the asset the
                # agent has just decided to change.
                if edit_list:
                    got_run["edits"] = await live.ask("__forge.apply(%s)" % json.dumps(edit_list),
                                                      depth=6)
                return got_run

            shots, ran, stats = [], {}, {}
            # The scoring silhouette. Never added to `shots`, so it never reaches the sheet.
            score_shot = ""

            if variant_list:
                # Two passes, and the first one is why this is worth having.
                #
                # Framed independently, every variant fills its panel — so a blade 60% wider is
                # DRAWN THE SAME SIZE as a narrow one and the sheet compares nothing. The framing
                # cancels out exactly the quantity being swept. Measured on the first real sweep:
                # width 0.10 and 0.24 looked the same width on the sheet.
                #
                # So: build each variant and record its radius, take the largest, then rebuild and
                # render them all at that one distance. A build is a few milliseconds; a sheet
                # that silently compares nothing costs a wrong decision.
                radii = []
                for params in variant_list:
                    await run_once(params)
                    b = await live.ask("__forge.bounds()") or {}
                    radii.append(float(b.get("radius") or 0) if isinstance(b, dict) else 0.0)
                hold = max([r for r in radii if r > 0] or [0.0])
                for i, params in enumerate(variant_list):
                    ran = await run_once(params)
                    img = await live.raw("__forge.view(%s,%s,%s)"
                                         % (json.dumps(want[0]), float(margin), hold))
                    shots.append((_label_params(params, i), img))
                    if i == 0:
                        stats = await live.ask("__forge.stats()", depth=8) or {}
                if hold:
                    # Say it, so a reader knows the panels are comparable and why.
                    stats["framing"] = "held at radius %.3f for all %d variants" % (
                        hold, len(variant_list))
            else:
                ran = await run_once(None)
                if turn_steps:
                    # Frame ONCE, then rotate the subject. The fit comes from the bounding
                    # sphere, which does not change as it turns, so no step clips or drifts.
                    first = await live.raw("__forge.view(%s,%s)"
                                           % (json.dumps(want[0]), float(margin)))
                    shots.append(("0°", first))
                    for i in range(1, turn_steps):
                        deg = round(360.0 * i / turn_steps)
                        await live.raw("__forge.turn(%d)" % deg)
                        shots.append(("%d°" % deg, await live.raw("__forge.shot()")))
                    await live.raw("__forge.turn(0)")
                else:
                    for v in want:
                        shots.append((v, await live.raw("__forge.view(%s,%s)"
                                                        % (json.dumps(v), float(margin)))))
                        if v == want[0] and not placement:
                            placement.update({
                                "view": v,
                                "parts": await live.ask("__forge.where()", depth=6) or [],
                            })
                stats = await live.ask("__forge.stats()", depth=8) or {}
                if placement:
                    stats["placement"] = dict(placement)
                # The passes reuse whatever framing the last view left, so they line up with it.
                for p in pass_list:
                    if await live.ask("__forge.setPass(%s)" % json.dumps(p)):
                        shots.append((p, await live.raw("__forge.shot()")))
                await live.raw("__forge.clearPass()")
                # ONE MORE FRAME, NEVER SHOWN: the silhouette the score is measured on.
                #
                # `aim` sweeps with no sky, no floor and the silhouette override, and reports an
                # overlap from that. A render reports one taken off the lit colour picture, where
                # the subject has to be told apart from its own backdrop by brightness. The two
                # numbers then disagree — measured at 0.899 against 0.916 on the same chest at the
                # same angle — and an agent that has both cannot tell which to believe. One of
                # them lost a shot to exactly this.
                #
                # So the render's number now comes from the same kind of picture aim's does, at
                # the SAME camera the placement was measured through, and the two agree by
                # construction. It costs one offscreen capture and no image tokens.
                # THE PASS GOES ON FIRST, THEN THE FRAMING — the order `aim` uses, and the order
                # matters. `__forge.view()` does not only fit the bounding sphere: it renders,
                # looks at the pixels, and backs off if the subject touches the border, because a
                # skinned mesh or a displacing shader draws outside its own box. That check reads
                # the drawn image, so framing under the beauty pass and then swapping to the
                # silhouette lands the camera somewhere `aim` never puts it. Measured on one
                # chest: the bottom band came out 215px against aim's 263.
                if score_ref:
                    if await live.ask("__forge.setPass('silhouette')"):
                        score_shot = await live.raw("__forge.view(%s,%s)"
                                                    % (json.dumps(want[0]), float(margin)))
                    await live.raw("__forge.clearPass()")
                # LAST, deliberately. `stats` is already taken, so the pixel sizes it reports are
                # the ones from the whole-subject framing -- which is the framing whose blind
                # spots the findings are about. Measuring them after a close-up would report that
                # everything is perfectly visible, which is true and useless.
                for fname in focus_list:
                    img = await live.raw("__forge.view(%s,%s,0,%s)"
                                         % (json.dumps(want[0]), float(margin),
                                            json.dumps(fname)))
                    shots.append(("focus: %s" % fname, img))

            if not stats:
                stats = await live.ask("__forge.stats()", depth=8) or {}
            nodes = []
            if numbers:
                # Only in the cheap mode, and deliberately. This is the list an agent picks a
                # target from, and it is worth its few hundred tokens exactly when there is no
                # picture to point at.
                nodes = await live.ask("__forge.nodes(60)", depth=6) or []
            return {"built": built, "ran": ran, "shots": shots, "stats": stats, "nodes": nodes,
                    "score_shot": score_shot,
                    # Where the camera finished, so a window that is following can stand there.
                    "at": await live.ask("__forge.at()", depth=4) or {}}
        finally:
            await ws.close()

    try:
        got = _run(go)
    except Exception as ex:
        return {"ok": False, "error": str(ex).strip()[:1200]}
    built = got.get("built") or {}
    if not built.get("ok"):
        return {"ok": False,
                "error": built.get("error") or ("the forge could not start: %s"
                                                % json.dumps(built)[:400])}

    ran = got.get("ran") or {}
    stats = got.get("stats") or {}
    res: dict = {"ok": True, "engine": built.get("engine"),
                 "engine_url": built.get("engine_url", ""), "stats": stats,
                 # Where the camera ended up, so the next call can orbit from here rather than
                 # start again from a preset.
                 "at": got.get("at") or {}}
    if focus_list:
        res["focus"] = focus_list
    if ran.get("v") is not None:
        res["value"] = ran["v"]
    if ran.get("c"):
        res["console"] = ran["c"][:40]
    if ran.get("edits"):
        # Echoed, never saved. The transform an agent liked belongs in the builder that made the
        # asset; a viewer that quietly became the source of truth would be a worse tool.
        res["edits"] = ran["edits"]
    if ran.get("e"):
        # The code threw. Say so and still return the sheet — a half-built asset in the picture
        # is usually the fastest way to see WHERE it threw.
        res["ok"] = False
        res["error"] = ran["e"][:1200]

    if numbers:
        # THE CHEAP HALF OF THE LOOP. A contact sheet costs a vision model about 2,300 tokens
        # every time it is read; these lines cost a few hundred. So an agent can measure after
        # every edit and spend a look only when the numbers stop moving, which is the difference
        # between eleven looks and three.
        got_ref = reference(project, ref) if ref else reference(project)
        res["findings"] = _findings(stats, bool(got_ref.get("reference")), focus_list)
        res["nodes"] = got.get("nodes") or []
        place = (stats.get("placement") or {})
        if place:
            res["placement"] = place
            pf = _placement_finding(place)
            if pf:
                res["findings"].insert(0, pf)
        res["numbers_only"] = True
        # Recorded WITHOUT a sheet, so a person watching sees this run happen. The code is here,
        # which is all the Engine window needs to rebuild it in a viewport that can be orbited.
        try:
            from . import engine as _engine
            gid = _engine.record(project, label or "", js, built.get("engine", ""), stats, want,
                                 "", bool(res.get("ok")), str(res.get("error", "")),
                                 built.get("engine_url", ""), tags=tags, category=category,
                                 extra={"numbers_only": True, "asked_views": want,
                                        "edits": ran.get("edits") or [], "margin": margin})
            if gid:
                res["generation"] = gid
        except Exception:
            pass
        _bench_put(project, js, clear, {}, stats, label)
        _done(project, "measured", "%s tris · %s meshes"
              % (stats.get("triangles", "?"), stats.get("meshes", "?")))
        return res

    frames, labels = [], []
    for name, data in (got.get("shots") or []):
        im = _decode_shot(data)
        if im is None:
            res.setdefault("notes", []).append("view %s: %s" % (name, str(data)[:160]))
            continue
        frames.append(im)
        labels.append(name)
    # THE REFERENCE GOES FIRST, in the same picture. Comparing a render on screen against an
    # image read twenty tool calls ago is comparing against a memory, and a memory is exactly
    # where proportions, colour and pose quietly drift.
    has_ref = False
    if frames:
        rf, why = _ref_frame(project, ref, frames[0].size)
        if rf is not None:
            frames.insert(0, rf)
            labels.insert(0, "REFERENCE (the target)")
            has_ref = True
        elif why:
            res.setdefault("notes", []).append(why)
    res["findings"] = _findings(stats, has_ref, focus_list)
    # THE SCORE, ON EVERY SHOT — not only in `aim`. Read before the picture is opened, and the
    # one number that says whether the last change helped or hurt.
    place = (stats.get("placement") or {})
    if place:
        res["placement"] = place
    if has_ref and len(frames) > 1:
        # frames[0] IS THE REFERENCE — it was inserted at the front three lines ago. Scoring it
        # against itself returns a perfect 1.00 and means nothing, which is the kind of number
        # that is worse than none at all. The first RENDER is frames[1].
        ref_used = score_ref
        if ref_used:
            # The hidden silhouette when there is one, the lit frame only as a fallback — a page
            # whose engine cannot do an override pass still gets a number, and `score.from` says
            # which it was.
            sil = _decode_shot(got.get("score_shot") or "")
            cmp = _score_against(ref_used, sil if sil is not None else frames[1],
                                 want[0], drawn=sil is not None)
            if cmp:
                res["score"] = cmp
                for line in reversed(_score_finding(cmp, (_last_run(project, label).get("score") or {}))):
                    res["findings"].insert(0, line)
                band = _band_finding(cmp)
                if band:
                    res["findings"].append(band)
    if place:
        # WHAT MOVED, first — ahead of everything else in the list. It is the only line that says
        # "you just made this worse", and it is worth nothing if it is read fourth.
        drift = _drift_finding(place, (_last_run(project, label).get("placement") or {}))
        if drift:
            res["drift"] = drift
            res["findings"].insert(0, drift)
        pf = _placement_finding(place)
        if pf:
            res["findings"].append(pf)

    if frames:
        from . import review as _review
        want_q = str(quality or _engine_pref("forge_quality") or settings.get("cc_review_quality") or "normal").lower()
        budget = _review.QUALITY.get(want_q, _review.QUALITY["normal"])[0]
        title = label or "forge"
        sub = "%s · %s tris · %s materials" % (built.get("engine", "?"),
                                               stats.get("triangles", "?"),
                                               stats.get("materials", "?"))
        if stats.get("flat"):
            sub = "%s · flat image %sx%s" % (built.get("engine", "?"),
                                             *(stats.get("image") or ["?", "?"]))
        sheet = _review._sheet(frames, labels, title, sub, budget)
        out = _LIVE_DIR / _slug(project) / ("forge-%d.png" % int(time.time() * 1000))
        out.parent.mkdir(parents=True, exist_ok=True)
        sheet.save(out)
        res["sheet"] = str(out)
        res["views"] = labels
        # The code, beside the picture. A sheet cannot be orbited and two of them cannot be
        # compared except by eye; with the code kept, the engine window can re-run any past
        # generation in its own renderer and turn it around. Best-effort on purpose — a forge
        # that rendered correctly must not fail because the archive could not be written.
        try:
            from . import engine as _engine
            gid = _engine.record(project, label or "", js, built.get("engine", ""), stats, labels,
                                 str(out), bool(res.get("ok")), str(res.get("error", "")),
                                 built.get("engine_url", ""), tags=tags, category=category,
                                 extra={"asked_views": want, "edits": ran.get("edits") or [],
                                        "margin": margin, "score": res.get("score") or {},
                                        "placement": res.get("placement") or {}})
            if gid:
                res["generation"] = gid
        except Exception:
            pass
    else:
        res.setdefault("notes", []).append("no view rendered")
    _bench_put(project, js, clear, got.get("at") or {}, stats, label)
    _done(project, "rendered", ", ".join(labels[1:] if has_ref else labels)[:120])
    if not stats.get("meshes") and not stats.get("flat") and res.get("ok"):
        res["hint"] = ("nothing was added to the forge. Pass what you built to `add(...)` — the "
                       "code runs with add, root, scene, camera and either THREE or pc in scope.")
    return res


def _run_pictures(e, want_url: str, opts: str, jobs: list) -> dict:
    """One visit, one picture each. `jobs` is [(record path, code)]."""

    async def go():
        ws, live = await _session(e, want_url=want_url, wait_ms=1500 if want_url else 0)
        try:
            if want_url:
                await _bridge(live, e)
                e["url"] = want_url
            from .live_forge import FORGE
            if not await live.raw("!!window.__forge"):
                await live.raw(FORGE, wait=False)
            built = await live.ask("__forge.ensure(%s)" % opts)
            if not (built or {}).get("ok"):
                return {"error": (built or {}).get("error") or "the forge would not start"}
            out = []
            for rec_path, code in jobs:
                await live.raw("__forge.clear()")
                await live.raw("__forge.params = {}")
                body = ("(async()=>{const __c=__forge.ctx();const {pc,THREE,engine,app,device,"
                        "renderer,scene,camera,root,forge,add,clear,log,params}=__c;"
                        "let __e;try{await (async()=>{%s})();}catch(err){__e=String(err&&err."
                        "message||err);}return JSON.stringify({e:__e});})()" % code)
                err = ""
                try:
                    err = (json.loads(await live.raw(body) or "{}") or {}).get("e") or ""
                except Exception as ex:
                    err = str(ex)[:200]
                img = await live.raw("__forge.view('3q',1.06)")
                out.append((rec_path, img, err))
            return {"shots": out}
        finally:
            await ws.close()

    try:
        return _run(go)
    except Exception as ex:
        return {"error": str(ex)[:300]}


def _count_tries(part: list, why: str) -> None:
    """Remember that a whole batch failed, so the next pass gets past it."""
    for rec_path, rec, _code in part:
        rec["picture_tries"] = int(rec.get("picture_tries") or 0) + 1
        rec["picture_why"] = why[:200]
        try:
            tmp = rec_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(rec, indent=1), encoding="utf-8")
            os.replace(tmp, rec_path)
        except Exception:
            pass


def pictures(project: str = "", limit: int = 40, size: int = 384) -> dict:
    """Draw and keep a picture for every recorded run that has code but no sheet.

    Safe to call again: a run that already has a picture is skipped, and a run whose code draws
    nothing is recorded as such rather than retried forever.
    """
    bad = _guard(project or str(Path.cwd()), forge=True)
    if bad:
        return bad
    todo, seen = [], 0
    roots = [_LIVE_DIR / _slug(project)] if project else sorted(_LIVE_DIR.glob("*"))
    for folder in roots:
        if not folder.is_dir():
            continue
        for rec_path in sorted(folder.glob("forge-*.json")):
            if len(todo) >= max(1, min(200, int(limit or 40))):
                break
            try:
                rec = json.loads(rec_path.read_text(encoding="utf-8"))
            except Exception:
                continue
            seen += 1
            png = rec_path.with_suffix(".png")
            if png.is_file() or (rec.get("sheet") and Path(rec["sheet"]).is_file()):
                continue
            if rec.get("no_picture"):        # already tried, and it drew nothing
                continue
            # A project whose page cannot serve an engine fails for every record it holds. Two
            # attempts and it is left alone, or the pass spends every run on the same batch and
            # never reaches the ones it could draw.
            if int(rec.get("picture_tries") or 0) >= 2:
                continue
            code = str(rec.get("code") or "").strip()
            if code:
                todo.append((rec_path, rec, code))
    if not todo:
        return {"ok": True, "drawn": 0, "looked_at": seen, "left": 0}

    # Grouped by the project each record belongs to: a record made against one game's page cannot
    # be rebuilt on another's, for the same reason asset thumbnails are grouped this way.
    by_project: dict = {}
    for rec_path, rec, code in todo:
        by_project.setdefault(str(rec.get("project") or project or ""), []).append(
            (rec_path, rec, code))

    opts = json.dumps({"width": int(size), "height": int(size), "background": "#161a22",
                       "ground": False, "engine": "", "sky": False})
    drawn, blank, errs = 0, 0, {}
    from PIL import Image
    import io as _io

    for proj, part in by_project.items():
        proj = proj or project
        if not proj:
            continue
        e = _entry(proj)
        want_url = ""
        if not e.get("url"):
            try:
                origin, how = origin_for(Path(proj), start_dev=True)
                want_url = origin.rstrip("/") + "/"
                if how:
                    e["how"] = how
            except Exception as ex:
                errs[proj] = "no way to serve it: %s" % str(ex)[:120]
                _count_tries(part, errs[proj])
                continue
        got = _run_pictures(e, want_url, opts, [(rp, c) for rp, _r, c in part])
        if got.get("error"):
            errs[proj] = got["error"][:200]
            _count_tries(part, errs[proj])
            continue
        by_path = {rp: (rp, r, c) for rp, r, c in part}
        for rec_path, img, err in got.get("shots") or []:
            rec = by_path[rec_path][1]
            ok_img = isinstance(img, str) and img.startswith("data:image")
            im = None
            if ok_img:
                try:
                    im = Image.open(_io.BytesIO(base64.b64decode(img.split(",", 1)[1]))).convert("RGB")
                except Exception:
                    im = None
            if im is None or _ink(im) < 0.004:
                # SAID ONCE, not retried forever. A measuring run that moved a part and drew
                # nothing new is a legitimate record with nothing to show.
                rec["no_picture"] = err or "this run drew nothing"
                blank += 1
            else:
                out = rec_path.with_suffix(".png")
                im.save(out)
                rec["sheet"] = str(out)
                rec["views"] = ["3q"]
                rec["drawn_later"] = True
                drawn += 1
            try:
                tmp = rec_path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(rec, indent=1), encoding="utf-8")
                os.replace(tmp, rec_path)
            except Exception:
                pass
    # Nothing to invalidate: `history()` reads the records off disk on every call, so a picture
    # written here is in the strip on its next poll.
    return {"ok": True, "drawn": drawn, "drew_nothing": blank, "looked_at": seen,
            "errors": errs}


# ---------------------------------------------------------------------------
# The bench: what the forge page is holding right now
# ---------------------------------------------------------------------------
#
# Kept in memory beside the tab, not on disk. It describes a browser that may be closed at any
# moment, and a stale copy of that on disk would be worse than none: a window would mirror a
# scene that no longer exists and show the user a lie.

_bench: dict = {}
_BENCH_MAX = 60_000          # a session's code, capped, so an append loop cannot grow forever


def _scoped(code: str) -> str:
    """One forge call's code, in a block of its own."""
    code = str(code or "").strip()
    return ("{\n" + code + "\n}") if code else ""


def _bench_put(project: str, code: str, clear: bool, at: dict, stats: dict, label: str) -> None:
    """Record what the page now holds. `clear=False` appends, because that is what it did."""
    k = key_for(project)
    with _lock:
        cur = _bench.get(k) or {}
        old = str(cur.get("code") or "")
        code = str(code or "")
        # EACH CHUNK IN ITS OWN BLOCK. The forge runs every call inside its own async function,
        # so two calls may both declare `const mat` and neither knows about the other. Pasted end
        # to end into one scope that is a SyntaxError, and a viewport rebuilding from it shows
        # nothing at all. Braces reproduce the scoping the forge already had, and `add` is still
        # in scope from outside.
        chunk = _scoped(code)
        if clear or not old:
            full = chunk
        elif chunk and chunk not in old:
            full = (old + "\n\n// ---- and then ----\n" + chunk)[-_BENCH_MAX:]
        else:
            full = old
        _bench[k] = {
            "project": str(Path(project)),
            "code": full,
            # A cheap identity for the scene. A mirror rebuilds when this changes and only then.
            "sig": "%d:%d" % (len(full), hash(full) & 0xFFFFFFF),
            "at": dict(at or cur.get("at") or {}),
            "stats": {x: (stats or {}).get(x) for x in ("triangles", "meshes", "materials")},
            "label": str(label or cur.get("label") or ""),
            "ts": time.time(),
        }


def session_code(project: str) -> str:
    """Everything the page has been given since the last clear."""
    with _lock:
        return str((_bench.get(key_for(project)) or {}).get("code") or "")


def bench(project: str) -> dict:
    """What is on the bench, for a window that wants to mirror it.

    `open` says whether a tab is actually still there. Without it a window would happily follow a
    session that was reaped ten minutes ago.
    """
    # NO PROJECT MEANS "whichever one is being worked on". The Engine window opens on
    # "All projects", and a window that could only follow a project you had named followed nothing
    # at all in the one case a person is most likely to be watching.
    if not project:
        with _lock:
            newest = max(_bench.values(), key=lambda v: v.get("ts") or 0, default=None)
        if not newest:
            return {"ok": True, "open": False, "sig": "", "code": "", "at": {}, "stats": {}}
        project = str(newest.get("project") or "")
    bad = _guard(project, forge=True)
    if bad:
        return bad
    k = key_for(project)
    with _lock:
        b = dict(_bench.get(k) or {})
        e = _tabs.get(k)
    if not b:
        return {"ok": True, "open": False, "sig": "", "code": "", "at": {}, "stats": {}}
    b["open"] = bool(e and e.get("target"))
    b["ok"] = True
    return b


def look(project: str, views: Optional[list] = None, orbit: Optional[list] = None,
         zoom: float = 0.0, focus: Optional[list] = None, edits: Optional[list] = None,
         turntable: int = 0, passes: Optional[list] = None, margin: float = 0.0,
         quality: str = "", label: str = "", ref: str = "", numbers: bool = False,
         tags: Optional[list] = None, category: str = "") -> dict:
    """Look again at what is already built. No rebuild, no page load, no code run.

    WHY THIS EXISTS. `forge` clears the scene and re-runs the code on every call, so a second
    angle cost a second build — and an agent given one picture per build takes one picture and
    stops. Measured on the chest: a build-and-shoot is about four seconds, this is well under one.
    Cheap enough that "front, side, back and three-quarter, then a close-up of the hasp" is a
    thing an agent will actually do, which is the whole point: the next generation is better
    because the last one was looked at properly.

    Everything it needs already existed. The forge's tab survives between calls and the scene
    inside it survives with it; nothing here is new state, only the decision not to throw the
    scene away.

    `orbit` is [dAz, dEl] in degrees, added to wherever the camera is now — so "turn it a bit
    further round" needs no arithmetic and no knowledge of which preset it started from.
    """
    bad = _guard(project, forge=True)
    if bad:
        return bad
    e = _entry(project, create=False)
    if not e or not e.get("target"):
        return {"ok": False, "error": "nothing is open for this project. Build it once with "
                                      "/api/live/forge, then look at it as often as you like."}
    margin = float(margin or _engine_pref("forge_margin") or 1.06)
    edit_list = [x for x in (edits or []) if isinstance(x, dict)]
    focus_list = [str(f) for f in (focus or []) if str(f).strip()][:4]
    pass_list = [p for p in (passes or []) if p in _PASSES]
    turn_steps = max(0, min(16, int(turntable or 0)))
    score_ref = "" if numbers else (
        (reference(project, ref) if ref else reference(project)).get("reference") or "")

    _doing(project, "looking", label or "another angle")

    async def go():
        ws, live = await _session(e)
        try:
            if not await live.raw("!!window.__forge"):
                return {"gone": "the page has been reloaded since it was built"}
            at = await live.ask("__forge.at()", depth=4) or {}
            stats = await live.ask("__forge.stats()", depth=8) or {}
            if not stats.get("meshes") and not stats.get("flat"):
                return {"gone": "the scene is empty"}

            # The angles to photograph. `views` wins; otherwise orbit or zoom from where the
            # camera is now, and with none of the three it is simply the same shot again.
            want = [w for w in (_view_ok(v) for v in (views or [])) if w]
            if not want:
                az = float(at.get("az") or 0) + float((orbit or [0, 0])[0] or 0)
                el = float(at.get("el") or 0) + float((orbit or [0, 0, 0])[1] or 0) \
                    if len(orbit or []) > 1 else float(at.get("el") or 0)
                z = float(zoom or at.get("zoom") or 1) or 1
                spec = "az=%g,el=%g" % (round(az % 360, 1), round(max(-89, min(89, el)), 1))
                if abs(z - 1) > 0.001:
                    spec += ",zoom=%g" % z
                want = [spec]

            shots = []
            if edit_list:
                await live.ask("__forge.apply(%s)" % json.dumps(edit_list), depth=6)
            if turn_steps:
                first = await live.raw("__forge.view(%s,%s)"
                                       % (json.dumps(want[0]), float(margin)))
                shots.append(("0deg", first))
                for i in range(1, turn_steps):
                    deg = round(360.0 * i / turn_steps)
                    await live.raw("__forge.turn(%d)" % deg)
                    shots.append(("%ddeg" % deg, await live.raw("__forge.shot()")))
                await live.raw("__forge.turn(0)")
            else:
                for v in want:
                    shots.append((v, await live.raw("__forge.view(%s,%s)"
                                                    % (json.dumps(v), float(margin)))))
            placement = {"view": want[0],
                         "parts": await live.ask("__forge.where()", depth=6) or []}
            for fname in focus_list:
                shots.append(("focus: %s" % fname,
                              await live.raw("__forge.view(%s,%s,0,%s)"
                                             % (json.dumps(want[0]), float(margin),
                                                json.dumps(fname)))))
            for pname in pass_list:
                if await live.ask("__forge.setPass(%s)" % json.dumps(pname)):
                    shots.append((pname, await live.raw("__forge.shot()")))
            await live.raw("__forge.clearPass()")

            score_shot = ""
            if score_ref:
                if await live.ask("__forge.setPass('silhouette')"):
                    score_shot = await live.raw("__forge.view(%s,%s)"
                                                % (json.dumps(want[0]), float(margin)))
                await live.raw("__forge.clearPass()")
                # Put the camera back where the pictures were taken from, so what the window
                # mirrors is what the caller was shown.
                await live.raw("__forge.view(%s,%s)" % (json.dumps(want[0]), float(margin)))
            return {"shots": shots, "stats": stats, "placement": placement,
                    "score_shot": score_shot, "at": await live.ask("__forge.at()", depth=4) or {}}
        finally:
            await ws.close()

    try:
        got = _run(go)
    except Exception as ex:
        return {"ok": False, "error": str(ex).strip()[:1200]}
    if got.get("gone"):
        return {"ok": False, "error": "%s. Build it again with /api/live/forge." % got["gone"]}

    stats = got.get("stats") or {}
    place = got.get("placement") or {}
    stats["placement"] = dict(place)
    res: dict = {"ok": True, "stats": stats, "at": got.get("at") or {}, "looked": True}

    frames, labels = [], []
    for name, data in (got.get("shots") or []):
        im = _decode_shot(data)
        if im is None:
            res.setdefault("notes", []).append("view %s: %s" % (name, str(data)[:160]))
            continue
        frames.append(im)
        labels.append(name)
    if not frames:
        return {"ok": False, "error": "nothing was drawn. Is the scene still there?"}

    has_ref = False
    rf, why = _ref_frame(project, ref, frames[0].size)
    if rf is not None:
        frames.insert(0, rf)
        labels.insert(0, "REFERENCE (the target)")
        has_ref = True
    elif why:
        res.setdefault("notes", []).append(why)

    res["findings"] = _findings(stats, has_ref, focus_list)
    if place:
        res["placement"] = place
        drift = _drift_finding(place, (_last_run(project, label).get("placement") or {}))
        if drift:
            res["drift"] = drift
            res["findings"].insert(0, drift)
        pf = _placement_finding(place)
        if pf:
            res["findings"].append(pf)
    if score_ref:
        sil = _decode_shot(got.get("score_shot") or "")
        cmp = _score_against(score_ref, sil if sil is not None else frames[1 if has_ref else 0],
                             labels[1] if has_ref else labels[0], drawn=sil is not None)
        if cmp:
            res["score"] = cmp
            for line in reversed(_score_finding(cmp, (_last_run(project, label).get("score") or {}))):
                res["findings"].insert(0, line)
            band = _band_finding(cmp)
            if band:
                res["findings"].append(band)

    from . import review as _review
    want_q = str(quality or _engine_pref("forge_quality")
                 or settings.get("cc_review_quality") or "normal").lower()
    budget = _review.QUALITY.get(want_q, _review.QUALITY["normal"])[0]
    sub = "looked again · %s tris · %s materials" % (stats.get("triangles", "?"),
                                                     stats.get("materials", "?"))
    sheet = _review._sheet(frames, labels, label or "look", sub, budget)
    out = _LIVE_DIR / _slug(project) / ("forge-%d.png" % int(time.time() * 1000))
    out.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out)
    res["sheet"] = str(out)
    res["views"] = labels

    # Recorded like any other generation, with the code the session is holding — so a look is in
    # the strip beside the build it looked at, and can be reopened in the editor.
    try:
        from . import engine as _engine
        gid = _engine.record(project, label or "look", session_code(project), stats.get("engine", ""),
                             stats, labels, str(out), True, "", "", tags=tags, category=category,
                             extra={"looked": True, "at": res.get("at") or {},
                                    "score": res.get("score") or {},
                                    "placement": res.get("placement") or {}})
        if gid:
            res["generation"] = gid
    except Exception:
        pass
    # A look changes no geometry, so only the camera moves on the bench.
    _bench_put(project, "", False, res.get("at") or {}, stats, label)
    _done(project, "looked", ", ".join(labels[1:] if has_ref else labels)[:120])
    return res


# ---------------------------------------------------------------------------
# Aiming the camera at the reference
#
# The worst thing the forge did to an agent was hand it `3q` and `side` to judge against a
# photograph taken from neither. Every proportion it then read was read across two different
# angles, and one agent wrote in its own notes: "the front view is invention."
#
# A camera angle is a search, and a search is work for a machine, not for a language model. A
# silhouette is cheap, the reference is a picture we already hold, and the overlap between two
# silhouettes is one number. So: sweep the sphere, score every angle, hand back the best one AS A
# NUMBER. No image is returned, and none is charged for.
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# What the forge is doing, while it is doing it
#
# A generation says what was MADE. This says what is being made, and it exists because the cheap
# half of the loop draws no picture: an agent can measure, move a part and measure again for a
# minute without a single sheet, and from outside that is indistinguishable from an agent that has
# stopped. One dict, written by whichever thread is running the call, read by /api/engine/state.
# ---------------------------------------------------------------------------

_ACTIVITY: dict = {}
_ACTIVITY_KEEP = 20.0        # seconds a finished action stays on screen before it fades


def _doing(project: str, phase: str, detail: str = "", label: str = "") -> None:
    _ACTIVITY[_slug(project)] = {"project": str(project), "project_name": Path(project).name,
                                 "phase": phase, "detail": detail[:200], "label": label[:80],
                                 "since": time.time()}


def _done(project: str, phase: str = "done", detail: str = "") -> None:
    row = _ACTIVITY.get(_slug(project))
    if row:
        row.update({"phase": phase, "detail": detail[:200], "ended": time.time()})


def activity() -> list:
    """Everything the forge is doing or has just finished, newest first."""
    now = time.time()
    out = []
    for k, row in list(_ACTIVITY.items()):
        if row.get("ended") and now - row["ended"] > _ACTIVITY_KEEP:
            _ACTIVITY.pop(k, None)
            continue
        r = dict(row)
        r["running"] = not row.get("ended")
        r["seconds"] = round(now - float(row.get("since") or now), 1)
        out.append(r)
    out.sort(key=lambda r: r.get("since") or 0, reverse=True)
    return out[:6]


def _mask_of_render(im):
    """The subject, as True pixels. The silhouette pass draws it black on near-white."""
    import numpy as np
    return np.asarray(im.convert("L"), dtype=np.int16) < 128


def _mask_of_reference(path: str):
    """The subject in the reference picture, read off the file."""
    from PIL import Image
    return _mask_of_photo(Image.open(path).convert("RGB"))


def _mask_of_photo(im):
    """The subject in a LIT, COLOURED picture, by distance from its own background colour.

    Not the same job as `_mask_of_render`, and the difference cost a real number. That one reads
    the SILHOUETTE pass — every mesh painted black on near-white — so it is a `< 128` threshold.
    Point it at an ordinary lit render on the forge's dark backdrop and it selects the BACKDROP
    (which is dark) and rejects the subject (which is bright): the mask comes back as the whole
    frame, every height band exactly the panel width, and the score is nonsense that looks like a
    score. An agent caught it by cross-checking a render against `aim` — 0.62 against 0.91 on the
    same chest.

    The background is read from the four corners rather than assumed: a product shot on white and
    a game render on near-black are both ordinary, and a fixed threshold would keep one and drop
    the other entirely."""
    import numpy as np
    a = np.asarray(im.convert("RGB"), dtype=np.int16)
    h, w, _ = a.shape
    ring = np.concatenate([a[0], a[-1], a[:, 0], a[:, -1]])
    bg = np.median(ring, axis=0)
    d = np.abs(a - bg).sum(axis=2)
    # The threshold is read off the border itself, not fixed. A studio backdrop is never one flat
    # colour — it has a vignette, a gradient, a soft shadow — and a fixed threshold either keeps
    # that as subject on a dark plate or loses a dark subject on a light one. The 99.5th
    # percentile of the border is "as different as the background ever gets from itself".
    thr = max(60.0, float(np.percentile(np.abs(ring - bg).sum(axis=1), 99.5)) * 1.4)
    m = d > thr
    # THE SUBJECT IS THE BIGGEST THING, AND NOTHING ELSE IS. A reference is a picture someone
    # pasted: it has a watermark, a cursor, a frame, a stray red pixel in a corner. Every one of
    # those survives the threshold, and a bounding box drawn around all of them together is a box
    # around the whole picture — so the silhouette score compared the model against the page.
    try:
        from scipy import ndimage
        lab, n = ndimage.label(m)
        if n > 1:
            sizes = ndimage.sum(m, lab, range(1, n + 1))
            m = lab == (int(np.argmax(sizes)) + 1)
    except Exception:
        # No scipy: the mask is honest, just not tidied. Better than pretending it was.
        pass
    return m


def _crop_mask(m):
    import numpy as np
    ys, xs = np.where(m)
    if not len(ys):
        return None
    return m[ys.min():ys.max() + 1, xs.min():xs.max() + 1]


def _compare_masks(model, target, bands: int = 6):
    """How alike two silhouettes are, and WHERE they differ.

    Normalised by HEIGHT, never by area or by width. Both pictures show the same creature, and
    height is the one measurement a brief fixes ("about 2.4 units tall"). Normalising by width
    would hide a tail half again too long, which is exactly the fault worth catching."""
    import numpy as np
    from PIL import Image
    A, B = _crop_mask(model), _crop_mask(target)
    if A is None or B is None:
        return None
    th = int(B.shape[0])
    tw = max(1, int(round(A.shape[1] * th / max(1, A.shape[0]))))
    A2 = np.asarray(Image.fromarray((A * 255).astype("uint8")).resize((tw, th),
                                                                      Image.NEAREST)) > 127
    W = max(int(B.shape[1]), tw) + 2
    ca = np.zeros((th, W), bool)
    cb = np.zeros((th, W), bool)
    ax, bx = (W - tw) // 2, (W - int(B.shape[1])) // 2
    ca[:, ax:ax + tw] = A2
    cb[:, bx:bx + int(B.shape[1])] = B
    union = int((ca | cb).sum())
    rows = []
    for i in range(bands):
        y0, y1 = th * i // bands, th * (i + 1) // bands
        mw = int(ca[y0:y1].any(axis=0).sum())
        rw = int(cb[y0:y1].any(axis=0).sum())
        rows.append({"from": round(i / bands, 2), "to": round((i + 1) / bands, 2),
                     "model_px": mw, "ref_px": rw,
                     "ratio": round(mw / rw, 2) if rw else None})
    return {"overlap": round(int((ca & cb).sum()) / float(union or 1), 3),
            "width_ratio": round(tw / max(1, int(B.shape[1])), 2), "bands": rows}


# How close two overlaps have to be before a silhouette is admitting it cannot tell them apart.
# Measured on the chest: the front and the back scored 0.889 and 0.887.
_MIRROR = 0.02


def _az_of(view: str):
    """The azimuth a view spec asks for, or None if it is a named preset."""
    for part in str(view or "").replace(";", ",").split(","):
        bits = part.split("=")
        if len(bits) == 2 and bits[0].strip().lower() in ("az", "azimuth"):
            try:
                return float(bits[1]) % 360.0
            except ValueError:
                return None
    return None


def _mirror_finding(scored: list) -> str:
    """A warning when the best angle has a twin about half a turn away, scoring the same.

    A silhouette has no front and no back. A chest photographed from az=150 and from az=330 casts
    almost the same outline, so the sweep ranks them within noise of each other and hands back
    whichever won by a thousandth. Picking the wrong one is not a small error: it photographs the
    back of the subject and every later judgement is made against the wrong face. It has happened
    — an agent shipped a chest showing the open end of its own lid.

    The overlap cannot break the tie. `where()` can, because it says which named part landed on
    which side of the frame.
    """
    if not scored:
        return ""
    best = scored[0]
    a0 = _az_of(best.get("view", ""))
    if a0 is None:
        return ""
    for c in scored[1:]:
        a1 = _az_of(c.get("view", ""))
        if a1 is None:
            continue
        gap = abs(((a1 - a0 + 180.0) % 360.0) - 180.0)
        if gap < 120.0:
            continue
        if abs(float(best.get("overlap") or 0) - float(c.get("overlap") or 0)) > _MIRROR:
            continue
        return ("MIRROR: %s scores %.3f and %s scores %.3f - within noise of each other, so the "
                "silhouette cannot tell the front of this subject from the back. Pick between "
                "them with the placement numbers, not this score: render one, read "
                "`placement.parts`, and check that a part you know belongs on the front is on "
                "the side of the frame the reference puts it."
                % (best["view"], float(best.get("overlap") or 0), c["view"],
                   float(c.get("overlap") or 0)))
    return ""


def _decode_shot(data: str):
    """One `data:image/...` capture as a PIL image, or None if it is not one."""
    if not isinstance(data, str) or not data.startswith("data:image"):
        return None
    try:
        from PIL import Image
        import io as _io
        return Image.open(_io.BytesIO(base64.b64decode(data.split(",", 1)[1]))).convert("RGB")
    except Exception:
        return None


def _score_against(ref_path: str, frame, view: str, drawn: bool = False) -> dict:
    """How much of the reference's silhouette this render covers, on EVERY shot.

    This used to happen only inside `aim`, the 36-angle sweep. So an agent that passed a reference
    to `forge` got the picture drawn into its sheet, got `overlap: null`, and had nothing to judge
    by except its own eyes — which is the expensive way, and the way that let a chest get worse
    between two shots without anyone noticing. The masks and the render are already in hand here;
    the compare is milliseconds.

    `drawn` says which KIND of frame this is, and getting it wrong is not a small error.
    A silhouette pass is black on near-white and is read by threshold. A lit colour render has to
    be read by distance from its own backdrop. Pointed at the wrong one, the threshold reader
    selects the dark backdrop and rejects the bright subject: measured at 0.554 where the truth
    was 0.899.
    """
    try:
        target = _mask_of_reference(ref_path)
        cmp = _compare_masks(_mask_of_render(frame) if drawn else _mask_of_photo(frame), target)
    except Exception:
        return {}
    cmp["view"] = view
    cmp["reference"] = ref_path
    cmp["from"] = "silhouette" if drawn else "lit render"
    return cmp


def _last_run(project: str, label: str) -> dict:
    """The PREVIOUS run under this label — its score and where its parts were.

    Kept in the generation records, which are already written beside every sheet. Nothing new is
    stored; this only reads what the archive holds.
    """
    if not label:
        return {}
    key = str(label).strip().lower()
    # Straight from the records on disk, not through `history()`. The history list is shaped for
    # the Engine window and carries a fixed set of fields; the score is not one of them, so
    # reading it there found the run and none of its numbers.
    folder = _LIVE_DIR / _slug(project)
    try:
        files = sorted(folder.glob("forge-*.json"), key=lambda f: f.stat().st_mtime, reverse=True)
    except OSError:
        return {}
    for f in files[:60]:
        try:
            rec = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if str(rec.get("label") or "").strip().lower() != key:
            continue
        if rec.get("score") or rec.get("placement"):
            return rec
    return {}


def _score_finding(cmp: dict, before: dict) -> list:
    """The two lines an agent should read before it opens the picture."""
    out: list = []
    if not cmp or cmp.get("overlap") is None:
        return out
    now = float(cmp["overlap"])
    line = ("MATCH: your silhouette covers %.2f of the reference's from %s, and at the same "
            "height it is %.2f as wide." % (now, cmp.get("view") or "this angle",
                                            float(cmp.get("width_ratio") or 0)))
    if now < 0.55:
        line += (" Under 0.55 the shapes are not the same shape yet — check the proportions "
                 "before any detail work.")
    out.append(line)
    was = before.get("overlap") if isinstance(before, dict) else None
    if was is not None:
        d = now - float(was)
        if d <= -0.02:
            # The OUTLINE got worse. Detail that lives inside the outline is caught by the drift
            # line instead — see `_drift_finding`, which is the one that sees a moved inset.
            out.append("WORSE THAN YOUR LAST SHOT: %.2f, down from %.2f. Something you changed "
                       "cost you the outline — proportions, or a part that reaches the edge."
                       % (now, float(was)))
        elif d >= 0.02:
            out.append("Better than your last shot: %.2f, up from %.2f." % (now, float(was)))
        else:
            out.append("The same as your last shot, within noise: %.2f against %.2f."
                       % (now, float(was)))
    return out


# How far a part may move between two shots before it is worth a line. Two hundredths of the
# frame is about six pixels on a 320px panel: below that it is a rounding difference in the
# camera framing, above it somebody moved something.
_DRIFT = 0.02


def _drift_finding(now: dict, before: dict) -> str:
    """What moved, what went missing, and what appeared — since the last shot under this label.

    THE SILHOUETTE CANNOT DO THIS JOB. An outline is an outline: slide a diamond inset across the
    front of a chest and the overlap score does not move, because nothing about the edge changed.
    Measured on a real regression here, the score went UP by 0.008 while the diamond travelled a
    tenth of the frame to the left. Positions catch what the outline is blind to.
    """
    a = {q.get("name"): q for q in (before.get("parts") or []) if isinstance(q, dict) and q.get("at")}
    b = {q.get("name"): q for q in (now.get("parts") or []) if isinstance(q, dict) and q.get("at")}
    if not a or not b:
        return ""
    if (before.get("view") or "") != (now.get("view") or ""):
        return ""                                    # two different cameras: not comparable
    moved = []
    for name, q in b.items():
        was = a.get(name)
        if not was:
            continue
        dx = float(q["at"][0]) - float(was["at"][0])
        dy = float(q["at"][1]) - float(was["at"][1])
        if max(abs(dx), abs(dy)) >= _DRIFT:
            where = []
            if abs(dx) >= _DRIFT:
                where.append("%s %.2f" % ("right" if dx > 0 else "left", abs(dx)))
            if abs(dy) >= _DRIFT:
                where.append("%s %.2f" % ("down" if dy > 0 else "up", abs(dy)))
            moved.append((max(abs(dx), abs(dy)), "%s %s (%.2f,%.2f -> %.2f,%.2f)"
                          % (name, " and ".join(where), was["at"][0], was["at"][1],
                             q["at"][0], q["at"][1])))
    gone = [n for n in a if n not in b]
    new_parts = [n for n in b if n not in a]
    if not (moved or gone or new_parts):
        return ""
    bits = []
    if moved:
        moved.sort(reverse=True)
        bits.append("moved: " + "; ".join(t for _, t in moved[:6]))
    if gone:
        bits.append("GONE: " + ", ".join(sorted(gone)[:8]))
    if new_parts:
        bits.append("new: " + ", ".join(sorted(new_parts)[:8]))
    return ("SINCE YOUR LAST SHOT — " + " | ".join(bits)
            + ". If you did not mean to change these, that is what your edit cost you.")


def _placement_finding(placement: dict) -> str:
    """Where the biggest parts sit in the frame, in the reference panel's own coordinates."""
    parts = [q for q in (placement.get("parts") or []) if isinstance(q, dict)]
    if not parts:
        return ""
    big = sorted(parts, key=lambda q: -(q.get("tris") or 0))[:6]
    bits = ", ".join("%s at (%.2f, %.2f)" % (q.get("name") or "?", q["at"][0], q["at"][1])
                     for q in big if isinstance(q.get("at"), list) and len(q["at"]) == 2)
    if not bits:
        return ""
    return ("PLACED, in the %s view: %s. The reference panel is ruled in the same 0..1 — x from "
            "the left edge, y from the top — so read the target off it and subtract. The full "
            "list is in `placement.parts`." % (placement.get("view") or "first", bits))


def _band_finding(cmp: dict) -> str:
    """The bands that miss the reference by most, named by where they are."""
    rows = [r for r in (cmp.get("bands") or []) if r.get("ratio")]
    if not rows:
        return ""
    rows.sort(key=lambda r: abs(1.0 - r["ratio"]), reverse=True)
    bits = []
    for r in rows[:2]:
        if abs(1.0 - r["ratio"]) < 0.12:
            continue
        bits.append("%d-%d%% down from the top is %d%% %s than the reference"
                    % (r["from"] * 100, r["to"] * 100, abs(round((r["ratio"] - 1) * 100)),
                       "wider" if r["ratio"] > 1 else "narrower"))
    return "; ".join(bits)


def aim(project: str, js: str, steps: int = 12, els: Optional[list] = None,
        views: Optional[list] = None, ref: str = "", width: int = 420, height: int = 420,
        engine: str = "", background: str = "#1a1e26") -> dict:
    """Find the camera angle whose silhouette matches the reference best. Numbers only.

    Pass `views` to score exactly those angles instead of sweeping. That is how a coarse sweep is
    refined: sweep once, then score a few angles either side of the winner."""
    bad = _guard(project, forge=True)
    if bad:
        return bad
    if not str(js).strip():
        return {"ok": False, "error": "nothing to build"}
    got_ref = reference(project, ref) if ref else reference(project)
    ref_path = got_ref.get("reference") or ""
    if not ref_path:
        return {"ok": False,
                "error": "no reference for this project. Pass ref=<image path> once; it is kept."}
    if views:
        cand = [w for w in (_view_ok(v) for v in views) if w]
    else:
        n = max(4, min(36, int(steps or 12)))
        el_list = [float(e) for e in (els or [-5, 10, 25])][:5]
        cand = ["az=%d,el=%g" % (round(360.0 * i / n), e) for e in el_list for i in range(n)]
    if not cand:
        return {"ok": False, "error": "no angle to score"}

    _doing(project, "aiming", "sweeping %d angles against the reference" % len(cand))
    e = _entry(project)
    want_url = ""
    if not e.get("url"):
        try:
            origin, how = origin_for(Path(project), start_dev=True)
            want_url = origin.rstrip("/") + "/"
            if how:
                e["how"] = how
        except Exception as ex:
            return {"ok": False, "error": "could not find a way to serve the project: %s" % ex}
    # No ground and no sky. The silhouette pass paints every mesh in the scene black, so a floor
    # would become part of the shape being measured.
    opts = json.dumps({"width": int(width), "height": int(height), "background": background,
                       "ground": False, "engine": engine or "", "sky": False})
    body = ("(async()=>{const __c=__forge.ctx();"
            "const {pc,THREE,engine,app,device,renderer,scene,camera,root,forge,add,clear,log,"
            "params}=__c;"
            "let __e;try{await (async()=>{%s})();}catch(err){__e=String(err&&err.stack||err);}"
            "return JSON.stringify({e:__e});})()" % js)

    async def go():
        ws, live = await _session(e, want_url=want_url, wait_ms=1500 if want_url else 0)
        try:
            if want_url:
                await _bridge(live, e)
                e["url"] = want_url
            from .live_forge import FORGE
            if not await live.raw("!!window.__forge"):
                await live.raw(FORGE, wait=False)
            built = await live.ask("__forge.ensure(%s)" % opts)
            if not (built or {}).get("ok"):
                return {"built": built}
            await live.raw("__forge.clear()")
            await live.raw("__forge.params = {}")
            ran = json.loads(await live.raw(body) or "{}")
            await live.raw("__forge.setPass('silhouette')")
            shots = []
            for v in cand:
                shots.append((v, await live.raw("__forge.view(%s,1.06)" % json.dumps(v))))
            await live.raw("__forge.clearPass()")
            stats = await live.ask("__forge.stats()", depth=8) or {}
            return {"built": built, "ran": ran, "shots": shots, "stats": stats}
        finally:
            await ws.close()

    try:
        got = _run(go)
    except Exception as ex:
        return {"ok": False, "error": str(ex).strip()[:1200]}
    built = got.get("built") or {}
    if not built.get("ok"):
        return {"ok": False, "error": built.get("error") or "the forge could not start"}
    if (got.get("ran") or {}).get("e"):
        return {"ok": False, "error": (got["ran"]["e"])[:1200]}

    try:
        target = _mask_of_reference(ref_path)
    except Exception as ex:
        return {"ok": False, "error": "could not read the reference: %s" % str(ex)[:200]}

    from PIL import Image
    import io as _io
    scored = []
    for name, data in (got.get("shots") or []):
        if not isinstance(data, str) or not data.startswith("data:image"):
            continue
        try:
            im = Image.open(_io.BytesIO(base64.b64decode(data.split(",", 1)[1])))
            cmp = _compare_masks(_mask_of_render(im), target)
        except Exception:
            continue
        if cmp:
            cmp["view"] = name
            scored.append(cmp)
    if not scored:
        return {"ok": False, "error": "nothing was drawn at any angle - is anything add()ed?"}
    scored.sort(key=lambda c: c["overlap"], reverse=True)
    best = scored[0]
    res = {"ok": True, "reference": ref_path, "scored": len(scored),
           "best": {"view": best["view"], "overlap": best["overlap"],
                    "width_ratio": best["width_ratio"]},
           "ranked": [{"view": c["view"], "overlap": c["overlap"]} for c in scored[:5]],
           "bands": best["bands"],
           "stats": {k: (got.get("stats") or {}).get(k)
                     for k in ("triangles", "meshes", "materials", "solidity")}}
    lines = ["AIM: the best angle is %s - silhouette overlap %.2f of 1.00, and at the same height "
             "the subject is %.2f times the reference's width. Render it with views=[%s]."
             % (best["view"], best["overlap"], best["width_ratio"], json.dumps(best["view"]))]
    # WHICH WAY THAT ANGLE IS FACING. The convention is written down in the forge, and an agent
    # had to go and read `live_forge.py` to find it before it dared use the number above.
    lines.append("FACING: az=0 looks at the subject's front (+Z), az=90 at its right side, "
                 "az=180 at its back, az=270 at its left. el lifts the camera above the horizon.")
    twin = _mirror_finding(scored)
    if twin:
        lines.insert(1, twin)
    band = _band_finding(best)
    if band:
        lines.append("SHAPE: %s. Both are measured on the silhouette at the matched angle, so "
                     "this is proportion, not lighting." % band)
    if best["overlap"] < 0.55:
        lines.append("The best angle still overlaps only %.2f. Either the proportions are a long "
                     "way out, or the reference holds a pose the geometry does not - a raised "
                     "limb or a turned head is a pose decision, not a shape error."
                     % best["overlap"])
    res["findings"] = lines
    _done(project, "aimed", "best %s, overlap %.2f" % (best["view"], best["overlap"]))
    return res


# ---------------------------------------------------------------------------
# Thumbnails for a project's own assets
#
# A shelf of thirty creatures that all show the same table icon is a list, not a library. The
# thing that makes it a library is seeing them, and the Studio already has everything needed to
# see them: the project's page, its engine, and its own builder functions. So a thumbnail is not a
# picture someone has to remember to make — it is the asset, built by the code that will build it
# at run time, rendered once and kept.
#
# Cached on the file's own mtime: change the builder and the picture is stale by definition, and
# nothing else needs to invalidate it.
# ---------------------------------------------------------------------------

_THUMB_VIEW = "az=32,el=14"


def _thumb_js(item: dict) -> str:
    """The lines a person would write to look at one entry.

    ALL of it lives in one module now — `asset-open.js`, the same file the editor's viewport
    imports. There used to be a copy of the convention here, written as a Python string, and it
    disagreed with the editor's copy three separate times: five thumbnails that reported success
    and drew nothing, a preview built by the wrong function, a table that could not be found
    because the game never exported it. Two implementations of one convention is not a
    convention. What is left here is the call, and the page's own way of loading a model file,
    which is the one genuinely per-page part.
    """
    try:
        port = int(settings.get("port", 8777) or 8777)
    except Exception:
        port = 8777
    ref = {k: item.get(k) for k in
           ("type", "name", "file", "root", "export", "table", "key", "index", "model", "deps")
           if item.get(k) is not None}
    return (
        "// A MODEL IS LOADED BY THE PAGE'S OWN ENGINE, so what appears is what the game will\n"
        "// show. PlayCanvas loads a container and instantiates it; three.js pulls the loader\n"
        "// from the project's own dependency, which its dev server already serves.\n"
        "const __loadModel = async (url) => {\n"
        "  const u = /^(https?:|\\/)/.test(url) ? url : '/' + String(url).replace(/^\\.?\\//, '');\n"
        "  if (typeof pc !== 'undefined' && pc && typeof app !== 'undefined' && app) {\n"
        "    const asset = await new Promise((res, rej) => {\n"
        "      app.assets.loadFromUrl(u, 'container', (e, a) => (e ? rej(new Error(String(e))) : res(a)));\n"
        "    });\n"
        "    return asset.resource.instantiateRenderEntity();\n"
        "  }\n"
        "  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');\n"
        "  const gltf = await new Promise((res, rej) => new GLTFLoader().load(u, res, undefined, rej));\n"
        "  return gltf.scene;\n"
        "};\n"
        "const __AO = await import('http://127.0.0.1:%d/asset-open.js');\n"
        "const __r = await __AO.openAsset(%s, {\n"
        "  THREE: typeof THREE !== 'undefined' ? THREE : undefined,\n"
        "  pc: typeof pc !== 'undefined' ? pc : undefined,\n"
        "  device, loadModel: __loadModel,\n"
        "  // This page IS the owning game's dev server, so its own root is the base.\n"
        "  bases: [''],\n"
        "});\n"
        "if (!__r.object) throw new Error(__r.tried.slice(0, 3).join('; ') || 'nothing built this');\n"
        "add(__r.object);\n"
        "return __r.how;" % (port, json.dumps(ref))
    )


def _ink(im) -> float:
    """How much of the frame differs from its own backdrop. The corners are the backdrop."""
    import numpy as np
    a = np.asarray(im, dtype=np.int16)
    h, w, _ = a.shape
    k = max(2, min(h, w) // 12)
    corners = np.concatenate([a[:k, :k].reshape(-1, 3), a[:k, -k:].reshape(-1, 3),
                              a[-k:, :k].reshape(-1, 3), a[-k:, -k:].reshape(-1, 3)])
    bg = np.median(corners, axis=0)
    return float((np.abs(a - bg).sum(axis=2) > 30).mean())


def _thumb_file(project: str, item: dict, size: int) -> Path:
    stamp = 0.0
    try:
        stamp = Path(str(item.get("path") or "")).stat().st_mtime
    except OSError:
        pass
    key = "%s|%s|%d|%d" % (item.get("id"), item.get("file"), size, int(stamp))
    import hashlib
    h = hashlib.sha1(key.encode("utf-8", "replace")).hexdigest()[:16]
    return _LIVE_DIR / _slug(project) / "thumbs" / (h + ".png")


def thumbs(project: str, ids: Optional[list] = None, size: int = 288,
           limit: int = 40, engine: str = "") -> dict:
    """Render one picture per asset, in one browser session, and keep them.

    Batched on purpose: opening the project's page is the expensive part and building one creature
    is milliseconds, so forty in one visit costs about what one costs on its own."""
    bad = _guard(project, forge=True)
    if bad:
        return bad
    try:
        from . import assets_index
        listing = assets_index.list_assets(project)
    except Exception as ex:
        return {"ok": False, "error": "could not read the project's assets: %s" % ex}
    want = [str(i) for i in (ids or [])][:max(1, min(200, int(limit or 40)))]
    by_id = {i["id"]: i for i in (listing.get("items") or [])}
    items = [by_id[i] for i in want
             if i in by_id and by_id[i].get("type") in ("code", "spec", "model")]
    if not items:
        return {"ok": True, "thumbs": {}, "rendered": 0, "cached": 0}

    out: dict = {}
    todo = []
    for it in items:
        f = _thumb_file(project, it, size)
        if f.is_file():
            out[it["id"]] = str(f)
        else:
            todo.append((it, f))
    if not todo:
        return {"ok": True, "thumbs": out, "rendered": 0, "cached": len(out)}

    # ONE VISIT PER GAME, not one per workspace. A workspace can hold several games, each with its
    # own package.json and its own dev server, and a file from one of them is simply not on
    # another's server — which is how thirty creatures failed to import from a path that looked
    # entirely reasonable.
    groups: dict = {}
    for it, f in todo:
        groups.setdefault(str(it.get("root") or ""), []).append((it, f))
    if len(groups) > 1:
        made_all: dict = {}
        errs_all: dict = {}
        for root, part in groups.items():
            sub = thumbs(str(Path(project) / root) if root else project,
                         [it["id"] for it, _ in part], size, limit, engine)
            made_all.update(sub.get("thumbs") or {})
            errs_all.update(sub.get("errors") or {})
        out.update(made_all)
        return {"ok": True, "thumbs": out, "rendered": len(made_all),
                "cached": len(out) - len(made_all), "errors": errs_all}

    opts = json.dumps({"width": int(size), "height": int(size), "background": "#161a22",
                       "ground": False, "engine": engine or "", "sky": False})

    # ONE VISIT PER GAME, NOT PER WORKSPACE.
    #
    # A research folder holds three games — each with its own package.json, its own engine and its
    # own dev server — and a file belonging to one of them is simply not on another's server. The
    # workspace had a single origin, so twenty creatures rendered and thirty from the game next
    # door failed to import from a path that looked entirely reasonable.
    groups: dict = {}
    for it, f in todo:
        groups.setdefault(str(it.get("root") or ""), []).append((it, f))

    made, errs = 0, {}
    from PIL import Image
    import io as _io

    for _root, _pairs in groups.items():
        _proj = str(Path(project) / _root) if _root else project
        e = _entry(_proj)
        want_url = ""
        if not e.get("url"):
            try:
                origin, how = origin_for(Path(_proj), start_dev=True)
                want_url = origin.rstrip("/") + "/"
                if how:
                    e["how"] = how
            except Exception as ex:
                for it, _f in _pairs:
                    errs[it["id"]] = "no way to serve %s: %s" % (_root or "the project", str(ex)[:120])
                continue
        got = _thumb_batch(e, want_url, opts, _pairs)
        if got.get("error"):
            for it, _f in _pairs:
                errs[it["id"]] = got["error"][:200]
            continue
        for it, f, img, err in got.get("shots") or []:
            if err or not isinstance(img, str) or not img.startswith("data:image"):
                errs[it["id"]] = (err or "no picture came back")[:200]
                continue
            try:
                im = Image.open(_io.BytesIO(base64.b64decode(img.split(",", 1)[1]))).convert("RGB")
                if _ink(im) < 0.004:
                    errs[it["id"]] = "the builders in this file drew nothing that shows"
                    continue
                f.parent.mkdir(parents=True, exist_ok=True)
                im.save(f)
                out[it["id"]] = str(f)
                made += 1
            except Exception as ex:                      # pragma: no cover - defensive
                errs[it["id"]] = str(ex)[:200]
    return {"ok": True, "thumbs": out, "rendered": made, "cached": len(out) - made, "errors": errs}


def _thumb_batch(e: dict, want_url: str, opts: str, pairs: list) -> dict:
    """One browser visit: build each asset in turn and keep the frame."""

    async def go():
        ws, live = await _session(e, want_url=want_url, wait_ms=1500 if want_url else 0)
        shots = []
        try:
            if want_url:
                await _bridge(live, e)
                e["url"] = want_url
            from .live_forge import FORGE
            if not await live.raw("!!window.__forge"):
                await live.raw(FORGE, wait=False)
            built = await live.ask("__forge.ensure(%s)" % opts)
            if not (built or {}).get("ok"):
                return {"error": "the forge could not start", "shots": []}
            for it, f in pairs:
                body = ("(async()=>{const __c=__forge.ctx();"
                        "const {pc,THREE,engine,app,device,renderer,scene,camera,root,forge,add,"
                        "clear,log,params}=__c;"
                        "let __e;try{await (async()=>{%s})();}catch(err){__e=String(err&&err.message||err);}"
                        "return JSON.stringify({e:__e});})()" % _thumb_js(it))
                await live.raw("__forge.clear()")
                ran = {}
                try:
                    ran = json.loads(await live.raw(body) or "{}")
                except Exception as ex:
                    ran = {"e": str(ex)[:200]}
                if ran.get("e"):
                    shots.append((it, f, "", ran["e"]))
                    continue
                img = await live.raw("__forge.view(%s,1.12)" % json.dumps(_THUMB_VIEW))
                shots.append((it, f, img, ""))
            return {"shots": shots}
        finally:
            await ws.close()

    try:
        return _run(go)
    except Exception as ex:
        return {"error": str(ex).strip()[:400], "shots": []}


def forge_clear(project: str, dispose: bool = False) -> dict:
    """Empty the subject, or tear the whole studio down and give the memory back."""
    bad = _guard(project, forge=True)
    if bad:
        return bad
    e = _entry(project)

    async def go():
        ws, live = await _session(e)
        try:
            if not await live.raw("!!window.__forge"):
                return {"built": False}
            return await live.ask("__forge.%s()" % ("dispose" if dispose else "clear"))
        finally:
            await ws.close()

    try:
        return {"ok": True, "disposed" if dispose else "cleared": bool(_run(go))}
    except Exception as ex:
        return {"ok": False, "error": str(ex)}


def close(project: str = "") -> dict:
    """Close one project's tab, or every one. The browser itself is not touched."""
    keys = [key_for(project)] if project else list(_tabs)
    targets = []
    with _lock:
        for k in keys:
            e = _tabs.pop(k, None)
            if e and e.get("target"):
                targets.append(e["target"])
    if not targets:
        return {"ok": True, "closed": 0}

    async def go():
        from . import review
        ws = await _connect(review._ensure_browser())
        try:
            cdp = review._Cdp(ws)
            n = 0
            for t in targets:
                try:
                    await cdp.call("Target.closeTarget", {"targetId": t})
                    n += 1
                except Exception:
                    pass
            return n
        finally:
            await ws.close()

    try:
        return {"ok": True, "closed": _run(go)}
    except Exception as ex:
        return {"ok": False, "error": str(ex), "closed": 0, "forgotten": len(targets)}


def status() -> dict:
    ok, why = available()
    with _lock:
        tabs = [{"project": e.get("project", ""), "url": e.get("url", ""),
                 "engine": e.get("engine", ""), "device": e.get("device", "desktop"),
                 "served_by": e.get("how", ""),
                 "age_s": round(time.time() - (e.get("opened") or time.time()), 1),
                 "idle_s": round(time.time() - (e.get("seen") or time.time()), 1)}
                for e in _tabs.values()]
    return {"ok": True, "enabled": enabled(), "available": ok, "why": "" if ok else why,
            "tabs": tabs}
