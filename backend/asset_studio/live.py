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
    return out, ""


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
          engine: str = "", clear: bool = True, margin: float = 1.35,
          label: str = "", quality: str = "", sky: bool = False,
          variants: Optional[list] = None, turntable: int = 0,
          passes: Optional[list] = None, ref: str = "",
          focus: Optional[list] = None, tags: Optional[list] = None, category: str = "") -> dict:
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
    want = [v for v in (views or _engine_pref("forge_views") or ["3q"]) if v in _VIEWS] or ["3q"]
    variant_list = [v for v in (variants or []) if isinstance(v, dict)]
    pass_list = [p for p in (passes or []) if p in _PASSES]
    focus_list = [str(f).strip() for f in (focus or []) if str(f).strip()][:_MAX_PANELS]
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

            async def run_once(params: Optional[dict]) -> dict:
                if clear:
                    await live.raw("__forge.clear()")
                await live.raw("__forge.params = %s" % json.dumps(params or {}))
                try:
                    return json.loads(await live.raw(body) or "{}")
                except Exception as ex:
                    return {"e": str(ex)[:600]}

            shots, ran, stats = [], {}, {}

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
                stats = await live.ask("__forge.stats()", depth=8) or {}
                # The passes reuse whatever framing the last view left, so they line up with it.
                for p in pass_list:
                    if await live.ask("__forge.setPass(%s)" % json.dumps(p)):
                        shots.append((p, await live.raw("__forge.shot()")))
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
            return {"built": built, "ran": ran, "shots": shots, "stats": stats}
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
                 "engine_url": built.get("engine_url", ""), "stats": stats}
    if focus_list:
        res["focus"] = focus_list
    if ran.get("v") is not None:
        res["value"] = ran["v"]
    if ran.get("c"):
        res["console"] = ran["c"][:40]
    if ran.get("e"):
        # The code threw. Say so and still return the sheet — a half-built asset in the picture
        # is usually the fastest way to see WHERE it threw.
        res["ok"] = False
        res["error"] = ran["e"][:1200]

    frames, labels = [], []
    for name, data in (got.get("shots") or []):
        if not isinstance(data, str) or not data.startswith("data:image"):
            res.setdefault("notes", []).append("view %s: %s" % (name, str(data)[:160]))
            continue
        try:
            from PIL import Image
            import io as _io
            frames.append(Image.open(_io.BytesIO(base64.b64decode(data.split(",", 1)[1]))).convert("RGB"))
            labels.append(name)
        except Exception as ex:                      # pragma: no cover - defensive
            res.setdefault("notes", []).append("view %s could not be decoded: %s" % (name, ex))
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
                                 built.get("engine_url", ""), tags=tags, category=category)
            if gid:
                res["generation"] = gid
        except Exception:
            pass
    else:
        res.setdefault("notes", []).append("no view rendered")
    if not stats.get("meshes") and not stats.get("flat") and res.get("ok"):
        res["hint"] = ("nothing was added to the forge. Pass what you built to `add(...)` — the "
                       "code runs with add, root, scene, camera and either THREE or pc in scope.")
    return res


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
