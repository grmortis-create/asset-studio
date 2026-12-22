"""Compact a big idle chat BEFORE its prompt cache expires, not after.

The cache of a Claude chat lives one hour from its last request. Measured on this PC over two weeks:
27 of 27 chats that went on after 15-45 minutes still had it, 0 of 34 after more than 60. The first
message after that pays for the whole conversation again, about 210,000 tokens each time, and that
was the largest avoidable cost in the Studio (12% of two days' use). Compacting while the cache is
warm reads the conversation at a tenth of the price or less, and the next message sends a summary.

So the Studio keeps the time of every chat's last turn, OFFERS to compact a big one shortly before
the hour is over, and does it by itself only when the user switched that on (`cc_auto_compact_idle`):
a summary loses detail, so that is not a choice to make for somebody.

The time is kept here and not read from `cc_session._live`, because an idle process is ended after
15 minutes; the chat is still warm for another 45.
"""
from __future__ import annotations

import json
import threading
import time

from .config import DATA_DIR, settings

_FILE = DATA_DIR / "cache_guard.json"
_LOCK = threading.RLock()
_chats: dict | None = None        # project id -> {at, session, cwd, model, mode, effort, tokens?, tried?}

HOUR = 3600.0
OFFER_FROM = 42 * 60.0            # early enough to be seen, late enough that you are really away
AUTO_FROM = 50 * 60.0             # after the offer, so there is time to say no
LAST_CALL = 57 * 60.0             # a compaction that starts later can find the cache gone
MIN_TOKENS = 120_000              # below this the summary saves too little to be worth the detail


def _load() -> dict:
    global _chats
    if _chats is None:
        try:
            raw = json.loads(_FILE.read_text(encoding="utf-8"))
            _chats = {k: v for k, v in raw.items() if isinstance(v, dict)} if isinstance(raw, dict) else {}
        except (OSError, ValueError):
            _chats = {}
    return _chats


def _save() -> None:
    try:
        tmp = _FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(_chats or {}), encoding="utf-8")
        tmp.replace(_FILE)
    except OSError:
        pass                      # kept in memory; a lost file costs one missed offer


def turn_ended(live) -> None:
    """A turn of this chat just finished: its cache is good for an hour from now."""
    from . import mission
    pid = live.project_id
    sig = live.sig or ()
    if mission.alt_prefix(pid) or len(sig) < 6 or not live.session_id:
        return                    # another engine has other cache rules
    now = at = time.time()
    try:
        at = min(now, live.log_path.stat().st_mtime)   # after a restart, an older turn's end is read now
    except (OSError, AttributeError):
        pass
    with _LOCK:
        chats = _load()
        for k in [k for k, v in chats.items() if now - float(v.get("at") or 0) > HOUR]:
            del chats[k]
        chats[pid] = {"at": at, "session": live.session_id, "cwd": str(sig[1]), "model": str(sig[2]),
                      "mode": str(sig[3]), "effort": str(sig[5]), "account": _account()}
        _save()


def _account() -> str:
    """Whose cache it is. A chat has none on another account, whichever way the login changed."""
    from . import claude_accounts
    return str(claude_accounts.current().get("id") or "")


def _tokens(pid: str, row: dict) -> int:
    """The size of the chat, worked out once per turn. 0 when its cache does not live an hour."""
    if "tokens" not in row:
        from . import mission
        info = mission.project_context(pid)
        row["tokens"] = int(info.get("ctx_used") or 0) if info.get("cache_hour", True) else 0
    return row["tokens"]


def _idle(pid: str, row: dict) -> bool:
    from . import cc_session, mission
    return (mission.active_session_id(pid) == row["session"] and not cc_session.is_sending(pid)
            and not cc_session._open_background(pid))


def warm(now: float | None = None) -> list[dict]:
    """Every chat that still has its cache."""
    now = now or time.time()
    with _LOCK:
        rows = [(k, v) for k, v in _load().items() if 0 <= now - v["at"] < HOUR]
    if rows:
        me = _account()
        rows = [(k, v) for k, v in rows if v.get("account") == me]
    out = []
    for pid, row in rows:
        try:
            out.append({"project_id": pid, "tokens": _tokens(pid, row), "idle_s": int(now - row["at"]),
                        "left_s": int(HOUR - (now - row["at"]))})
        except Exception:
            continue
    return out


def due(now: float | None = None) -> list[dict]:
    """The big idle chats whose cache expires soon — what the window offers to compact."""
    out = []
    for r in warm(now):
        row = _load().get(r["project_id"]) or {}
        if (r["tokens"] >= MIN_TOKENS and OFFER_FROM <= r["idle_s"] < LAST_CALL
                and not row.get("tried") and _idle(r["project_id"], row)):
            out.append(r)
    return out


def compact(pid: str) -> dict:
    """/compact with exactly the settings of the last turn: another model or effort has another cache."""
    from . import cc_session
    with _LOCK:
        row = _load().get(pid)
        if not row or row.get("tried"):
            return {"ok": False, "error": "This chat was already compacted, or it is in use again."}
        if time.time() - row["at"] >= LAST_CALL:
            return {"ok": False, "error": "The cache of this chat has expired, so there is nothing left to save."}
        if row.get("account") != _account():
            return {"ok": False, "error": "Another Claude account is in use, so this chat has no cache to use."}
        if not _idle(pid, row):
            return {"ok": False, "error": "This chat is working now."}
        row["tried"] = True       # once per pause, also when it fails: never a loop that spends tokens
        _save()
    return cc_session.send(pid, "/compact", model=row["model"], permission_mode=row["mode"],
                           effort=row["effort"], session=row["session"], path=row["cwd"])


def tick(now: float | None = None) -> list[str]:
    if not settings.get("cc_auto_compact_idle", False):
        return []
    done = []
    for r in due(now):
        if r["idle_s"] >= AUTO_FROM and compact(r["project_id"]).get("ok"):
            done.append(r["project_id"])
    return done


_started = False


def start() -> None:
    global _started
    if _started:
        return
    _started = True

    def loop() -> None:
        while True:
            time.sleep(60.0)
            try:
                tick()
            except Exception:
                pass
    threading.Thread(target=loop, daemon=True, name="cache-guard").start()
