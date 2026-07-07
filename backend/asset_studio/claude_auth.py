"""Claude Code login state + in-app re-login for the Studio.

When the user's Claude OAuth token can't be refreshed, every Claude call fails with a 401
("Invalid authentication credentials"). Detection here is observation-based: whatever sees a
401 first — the usage poll (``usage.py``) or a live chat turn (``cc_session.py``) — reports it,
and a later success clears it. The UI polls :func:`status` and, when ``needs_login`` is true,
shows a popup whose button calls :func:`open_login` to (re)authenticate in the browser.

Auth lives in ``~/.claude/.credentials.json`` (``claudeAiOauth``): running the Claude CLI once
refreshes that file — covering both a silent token refresh and a full browser re-login — which
is exactly what the Studio's headless calls and the usage check read.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
import urllib.request
from pathlib import Path
from typing import Optional

_lock = threading.Lock()
_fail: Optional[dict] = None            # observed auth failure, or None. {"reason","source","at"}
_last_verify = [0.0]                    # throttle the background "is the token actually dead?" check
_CREDS = Path.home() / ".claude" / ".credentials.json"

# strings that mark a genuine Claude auth failure (used to classify a turn's error result)
AUTH_ERR_RE = re.compile(
    r"\b401\b|invalid authentication|invalid api key|unauthorized|please run /login"
    r"|authentication_error|oauth token (has )?expired|credentials? (expired|invalid)",
    re.I,
)


def _creds() -> dict:
    try:
        d = json.loads(_CREDS.read_text(encoding="utf-8"))
        return d.get("claudeAiOauth") or d
    except Exception:
        return {}


_USAGE_CACHE: dict = {"ts": 0.0, "data": None}


def usage_limits() -> dict:
    """The account's live rate-limit buckets (5h session, weekly all-models, weekly
    per-model e.g. Fable) from Anthropic's OAuth usage API — the same numbers the CLI's
    /usage shows. Cached 60s so UI polling costs one HTTP call a minute at most."""
    now = time.time()
    if _USAGE_CACHE["data"] is not None and now - _USAGE_CACHE["ts"] < 60:
        return _USAGE_CACHE["data"]
    out: dict = {"ok": False, "limits": []}
    tok = _creds().get("accessToken")
    if tok:
        try:
            req = urllib.request.Request(
                "https://api.anthropic.com/api/oauth/usage",
                headers={"Authorization": f"Bearer {tok}",
                         "anthropic-beta": "oauth-2025-04-20", "User-Agent": "asset-studio"})
            with urllib.request.urlopen(req, timeout=20) as r:
                d = json.loads(r.read().decode("utf-8", "ignore"))
            lims = []
            for l in d.get("limits") or []:
                kind = l.get("kind") or ""
                model = ((((l.get("scope") or {}).get("model")) or {}).get("display_name") or "")
                label = ("5h session" if kind == "session"
                         else f"{model} · week" if model
                         else "All models · week" if kind == "weekly_all" else kind)
                lims.append({"kind": kind, "label": label, "model": model,
                             "percent": int(round(float(l.get("percent") or 0))),
                             "resets_at": l.get("resets_at") or ""})
            out = {"ok": True, "limits": lims}
        except Exception as e:
            out = {"ok": False, "limits": [], "error": str(e)[:200]}
            if "401" in str(e):
                verify_soon("usage-limits")
    _USAGE_CACHE.update(ts=now, data=out)
    return out


def report_error(source: str, message: str = "") -> None:
    """A CONFIRMED 401 (a real account call returned 401) — surfaces the re-login popup. If a failure
    is already active, KEEP its original timestamp: the popup keys 'is this a new failure?' on it, so
    bumping it on every repeated 401 during one outage is what made it re-nag after 'Not now'."""
    global _fail
    with _lock:
        if _fail is None:
            _fail = {"reason": message or "Your Claude login expired (401).", "source": source, "at": time.time()}


def report_ok(source: str = "") -> None:
    """Claude auth is working again (a call just succeeded) — clears the failure + the popup."""
    global _fail
    if _fail is None:
        return
    with _lock:
        _fail = None


_last_suspect = [0.0]


def verify_soon(source: str = "") -> None:
    """A chat turn LOOKED auth-related — but a turn's text is unreliable: it routinely contains code
    or tool output that merely mentions 401 / unauthorized / authentication_error (constant in web/API
    work), and an errored turn can just be a 429, a tool failure, or a refusal. NEVER pop the login
    modal from that. Instead kick a throttled REAL account check; only a genuine 401 from it (via
    usage.compute → report_error) surfaces the popup. This is what stops the false 're-login' prompts."""
    if time.time() - _last_suspect[0] < 20:
        return
    _last_suspect[0] = time.time()
    threading.Thread(target=_bg_verify, daemon=True).start()


def _bg_verify() -> None:
    try:
        from . import usage
        usage.compute(force=True)   # a real account call → reports ok / error back here
    except Exception:
        pass


def status() -> dict:
    """Instant (no network): current login state from the observed-failure flag + the creds file.
    If the stored token is expired by timestamp, kick a throttled background check so a truly dead
    token flips ``needs_login`` on the next poll — without ever blocking this call."""
    c = _creds()
    has_token = bool(c.get("accessToken")) or bool(os.environ.get("ANTHROPIC_API_KEY"))
    exp = c.get("expiresAt")
    expired = bool(exp) and (float(exp) / 1000.0) < time.time()
    if has_token and expired and (time.time() - _last_verify[0] > 30):
        _last_verify[0] = time.time()
        threading.Thread(target=_bg_verify, daemon=True).start()
    with _lock:
        fail = dict(_fail) if _fail else None
    needs_login = (not has_token) or bool(fail)
    reason = ("You're not logged in to Claude Code." if not has_token
              else (fail.get("reason") if fail else ""))
    return {
        "ok": not needs_login,
        "needs_login": needs_login,
        "logged_in": has_token,
        "reason": reason,
        "source": (fail.get("source") if fail else ""),
        "since": (fail.get("at") if fail else None),
        "plan": c.get("subscriptionType") or "",
        "expires_at": exp,
    }


def recheck() -> dict:
    """Force a fresh, real auth check (after the user logs in) and return the new status."""
    _bg_verify_sync()
    return status()


def _bg_verify_sync() -> None:
    try:
        from . import usage
        usage.compute(force=True)
    except Exception:
        pass


# --- launch the browser re-login -------------------------------------------
def _find_claude() -> Optional[str]:
    from . import cc_session
    return cc_session.find_claude()


def open_login() -> dict:
    """Open Claude Code in a visible terminal so the user can (re)authenticate in the browser.

    Running the CLI interactively refreshes ``~/.claude/.credentials.json`` — a silent token
    refresh if the refresh token is still good, or a full browser login if not — which is what
    every Studio Claude call reads. Returns the command so the UI can show a manual fallback."""
    exe = _find_claude()
    if not exe:
        return {"ok": False, "error": "Claude Code CLI not found. Install it, then retry.",
                "command": "claude"}
    try:
        if os.name == "nt":
            flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0x00000010)
            note = ("Logging in to Claude Code. If prompted, finish the login in your browser, "
                    "then return to Asset Studio and click I have logged in.")
            inner = f'title Claude Code Login & echo {note} & echo. & "{exe}"'
            subprocess.Popen(["cmd", "/k", inner], creationflags=flags)
        elif sys_is_mac():
            subprocess.Popen(["open", "-a", "Terminal", exe])
        else:
            for term in (["x-terminal-emulator", "-e"], ["gnome-terminal", "--"], ["xterm", "-e"]):
                try:
                    subprocess.Popen([*term, exe])
                    break
                except FileNotFoundError:
                    continue
        return {"ok": True, "command": f'"{exe}"'}
    except Exception as e:
        return {"ok": False, "error": str(e), "command": f'"{exe}"'}


def sys_is_mac() -> bool:
    import sys
    return sys.platform == "darwin"
