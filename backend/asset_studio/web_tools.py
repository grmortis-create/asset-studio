"""Read a page that blocks you, and search the web without an API key.

WHY THIS EXISTS. An agent doing research kept hitting pages it could not read. Neither route
available to it worked: the model's own WebFetch is refused by any site that blocks datacentre
traffic, and the Studio's headless browser is plain Playwright with no evasion at all, which
every bot wall recognises on sight. So the research was quietly built out of whatever happened
not to be blocked.

Measured here against real sites before any of this was written:

    plain urllib               g2.com 403   crunchbase.com 403
    scrapling Fetcher          g2.com 403   crunchbase.com 403
    scrapling StealthyFetcher  g2.com 403   crunchbase.com 403   ← got the challenge page
    + solve_cloudflare         demo   200   crunchbase.com 200   ← 15,368 characters of real page

Search is the same wall from the other side: html.duckduckgo.com answers a scraper with a CAPTCHA
("select all squares containing a duck") and mojeek with "your network appears to be sending
automated queries". Getting over that wall is exactly what this module does, so search comes free
with the fetch — no key, no account, no quota.

SHAPE. Scrapling lives in its OWN venv under data/tools with its own browsers, and is driven as a
subprocess — the same arrangement graphify and the headless browser already use, so a bad release
there can never take the backend with it.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Optional

from .config import settings

_NF = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_DATA = Path(__file__).resolve().parent.parent.parent / "data"
_VENV = _DATA / "tools" / "scrapling-venv"
_WORKER = Path(__file__).resolve().parent / "tools" / "web_worker.py"

# Install state, read by the Settings pane the same way graphify's is.
_INSTALL: dict = {"installing": False, "error": ""}
_lock = threading.Lock()


def _py() -> Optional[str]:
    p = _VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    return str(p) if p.exists() else None


def available() -> bool:
    return _py() is not None


def status() -> dict:
    return {"available": available(), "installing": _INSTALL["installing"],
            "error": _INSTALL["error"], "venv": str(_VENV)}


def ensure_installed() -> dict:
    """Create the venv, install scrapling, and pull its browsers. Safe to call repeatedly.

    Never raises: a failure is recorded so the UI can show it, rather than the feature silently
    doing nothing — which is how a missing install reads to somebody who just wanted a web page.
    """
    with _lock:
        if available() or _INSTALL["installing"]:
            return status()
        _INSTALL["installing"] = True
        _INSTALL["error"] = ""

    def _work() -> None:
        try:
            _VENV.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run([sys.executable, "-m", "venv", str(_VENV)],
                           timeout=300, creationflags=_NF, capture_output=True)
            py = _py()
            if not py:
                raise RuntimeError("could not create the scrapling venv")
            subprocess.run([py, "-m", "pip", "install", "--upgrade", "--quiet", "pip"],
                           timeout=300, creationflags=_NF, capture_output=True)
            r = subprocess.run([py, "-m", "pip", "install", "--prefer-binary", "--quiet",
                                "scrapling[fetchers]"],
                               timeout=1800, creationflags=_NF, capture_output=True, text=True)
            chk = subprocess.run([py, "-c", "from scrapling.fetchers import StealthyFetcher"],
                                 timeout=120, creationflags=_NF, capture_output=True, text=True)
            if chk.returncode != 0:
                raise RuntimeError((r.stderr or chk.stderr or "").strip()[:400] or "install failed")
            # The browsers. Reuse the ones the headless browser already downloaded rather than
            # fetching a second copy of Chromium.
            env = dict(os.environ, PLAYWRIGHT_BROWSERS_PATH=str(_DATA / "tools" / "ms-playwright"))
            subprocess.run([py, "-m", "scrapling", "install"],
                           timeout=1800, creationflags=_NF, capture_output=True, env=env)
        except Exception as e:                      # noqa: BLE001 — recorded, never raised
            _INSTALL["error"] = str(e)[:400]
        finally:
            _INSTALL["installing"] = False

    threading.Thread(target=_work, name="scrapling-install", daemon=True).start()
    return status()


def _run(req: dict, timeout: float) -> dict:
    py = _py()
    if not py:
        return {"ok": False, "error": "the web tool is not installed yet — turn on cc_web_tools "
                                      "in Settings, or wait for the install to finish"}
    try:
        p = subprocess.run([py, str(_WORKER)], input=json.dumps(req), text=True,
                           capture_output=True, timeout=timeout, creationflags=_NF,
                           encoding="utf-8", errors="replace")
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "timed out after %ds" % int(timeout)}
    except Exception as e:
        return {"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:200])}
    out = (p.stdout or "").strip()
    if not out:
        return {"ok": False, "error": (p.stderr or "the web tool returned nothing").strip()[-300:]}
    try:
        return json.loads(out.splitlines()[-1])
    except Exception:
        return {"ok": False, "error": "unreadable answer: " + out[:200]}


def fetch(url: str, mode: str = "auto", chars: int = 20000, timeout: float = 120.0) -> dict:
    """One page, as readable text. `mode` is auto | http | stealth.

    `chars` is a TOKEN budget, not a display limit. A long page is 100k characters, which is
    ~25k tokens landing in an agent's context for one read — so the default trims hard and says
    it did. An agent that genuinely needs the rest asks for more.
    """
    if not (url or "").strip().startswith(("http://", "https://")):
        return {"ok": False, "error": "give an http(s) URL"}
    t0 = time.time()
    res = _run({"op": "fetch", "url": url, "mode": mode, "timeout": int(min(timeout, 90))},
               timeout=timeout)
    text = res.get("text") or ""
    if chars and len(text) > chars:
        res["text"] = text[:chars]
        res["truncated_at"] = chars
        res["total_chars"] = len(text)
    res["seconds"] = round(time.time() - t0, 1)
    res["url"] = url
    return res


def search(query: str, n: int = 8, timeout: float = 120.0) -> dict:
    """Web search with no API key. Returns title, url and snippet per hit."""
    if not (query or "").strip():
        return {"ok": False, "error": "give a query"}
    t0 = time.time()
    res = _run({"op": "search", "query": query, "n": int(n), "timeout": int(min(timeout, 90))},
               timeout=timeout)
    res["seconds"] = round(time.time() - t0, 1)
    return res


def enabled() -> bool:
    """The Studio setting, defaulting ON once the tool is installed."""
    return bool(settings.get("cc_web_tools", True)) and available()
