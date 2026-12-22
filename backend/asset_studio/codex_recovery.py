"""Opt-in recovery of recent Codex turns after a backend or worker crash."""
import json
import os
import threading
import time
from pathlib import Path

closing = threading.Event()
PROMPT = ("Studio recovered this interrupted task. Continue the latest unfinished user request in this thread. "
          "Check saved changes, running processes, receipts and remote state first. Do not replay prior commands, "
          "uploads, purchases, sends, scheduling or destructive operations. If an external effect is uncertain, "
          "report it instead of attempting it again. Respect all earlier limits and approvals.")


def eligible(rows, now, since):
    start = None
    attempted = False
    for row in rows:
        kind = row.get("t")
        if kind == "user" and not row.get("steer"):
            start = None
            attempted = bool(row.get("recovery")) or row.get("text") == PROMPT
        elif kind == "turn_start":
            start = row
        elif kind in ("turn_end", "error", "ask", "recovery_stop", "recovery_claim"):
            start = None
        elif kind == "item" and (row.get("item") or {}).get("phase") == "final_answer":
            start = None
    if attempted or not start or not start.get("turn") or start.get("at", 0) < since:
        return None
    if not 0 <= now - rows[-1].get("at", 0) <= 900:
        return None
    return start


def settings(api):
    try:
        return json.loads((api._DIR / "auto-continue.json").read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}


def pending(api, pid):
    cfg = settings(api)
    if not pid or pid != cfg.get("project") or closing.is_set():
        return
    idx = api._index(pid)
    tid = idx.get("active")
    cwd = idx.get("threads", {}).get(tid, {}).get("cwd")
    if not tid or not cwd or not Path(cwd).is_dir() or os.path.normcase(cwd) != os.path.normcase(cfg.get("cwd", "")):
        return
    rows = api._read_log(tid)
    row = eligible(rows, time.time(), cfg["since"])
    if row and row.get("mode") in api.MODES:
        return tid, cwd, row


def resume(api, pid):
    candidate = pending(api, pid)
    if not candidate:
        return
    tid, cwd, turn = candidate
    conv = api._conv(pid)
    def valid():
        return (not conv.working and not conv.dispatching and not conv.approvals and not conv.queue
                and conv.thread_id in ("", tid) and pending(api, pid) == candidate)
    if not valid():
        return
    srv = api.server()
    if not srv or not api.ready_to_chat(api._read_account(srv)):
        return
    with conv.send_lock:
        if not valid():
            return
        from . import skills
        inputs = api._inputs(PROMPT, None)
        note = skills.agent_note(cwd)
        if note:
            inputs += api._inputs(note, None)
        with conv.lock:
            if not valid():
                return
            api._log(tid, {"t":"recovery_claim", "turn":turn["turn"]})
            conv.cwd = cwd
        rec = {"t":"user", "text":PROMPT, "images":[], "id":api.uuid.uuid4().hex, "recovery":True}
        result = api._start_turn(conv, srv, inputs, rec, turn.get("model") or "default",
                                 turn.get("effort") or "default", turn["mode"], False, session=tid)
        if not result.get("ok"):
            api._log(tid, {"t":"error", "message":result.get("error") or "Automatic continuation failed"})


def low_commit():
    if os.name != "nt":
        return False
    import ctypes
    class Status(ctypes.Structure):
        _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32)] + [
            (field, ctypes.c_uint64) for field in
            ("ram", "free_ram", "commit", "available", "virtual", "free_virtual", "extended")]
    status = Status()
    status.length = ctypes.sizeof(status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        return False
    return status.available < 2 * 1024**3


def schedule(pid=None):
    from . import codex_app as api
    pid = pid or settings(api).get("project")
    if not pid or closing.is_set() or pid != settings(api).get("project"):
        return
    def worker():
        if closing.wait(6):
            return
        try:
            candidate = pending(api, pid)
            if not candidate:
                return
            for _ in range(12):
                if not low_commit():
                    resume(api, pid)
                    return
                if closing.wait(5) or pending(api, pid) != candidate:
                    return
            api._log(candidate[0], {"t":"error", "message":"Recovery paused after one minute of low Windows commit headroom. Free memory before continuing."})
        except Exception as exc:
            print("[codex recovery]", type(exc).__name__, flush=True)
    threading.Thread(target=worker, daemon=True, name="codex-recovery").start()
