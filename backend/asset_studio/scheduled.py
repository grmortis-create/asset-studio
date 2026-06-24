"""Scheduled (delayed) messages to Claude Code sessions.

The user writes a prompt in the composer, picks a delay + target workspace, and the studio fires
it via :func:`cc_session.send` at that moment. Jobs persist to ``DATA_DIR/scheduled.json`` so they
survive a backend restart, and a single daemon thread checks every few seconds for due jobs.
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from typing import Optional

from .config import DATA_DIR

_LOCK = threading.Lock()
_FILE = DATA_DIR / "scheduled.json"
_started = False
_KEEP_FINISHED = 24 * 3600.0   # keep sent/failed records this long for the UI, then prune


def _load() -> list[dict]:
    try:
        return json.loads(_FILE.read_text(encoding="utf-8"))
    except Exception:
        return []


def _save(jobs: list[dict]) -> None:
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = _FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(jobs, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(_FILE)
    except Exception:
        pass


def list_jobs() -> list[dict]:
    with _LOCK:
        jobs = _load()
    jobs.sort(key=lambda j: (j.get("status") != "pending", j.get("send_at", 0)))
    return jobs


def create_job(data: dict) -> dict:
    now = time.time()
    job = {
        "id": uuid.uuid4().hex[:12],
        "project_id": data.get("project_id", ""),
        "path": data.get("path", ""),
        "root_name": data.get("root_name", ""),
        "message": data.get("message", ""),
        "send_at": float(data.get("send_at") or now),
        "created_at": now,
        "model": data.get("model", "default"),
        "permission_mode": data.get("permission_mode", "acceptEdits"),
        "effort": data.get("effort", "default"),
        "fork": bool(data.get("fork", False)),
        "thinking": bool(data.get("thinking", False)),
        "agent": data.get("agent", "claude"),
        "new_session": bool(data.get("new_session", False)),
        "session": data.get("session", ""),
        "images": list(data.get("images") or []),
        "status": "pending",
        "error": "",
        "sent_at": None,
    }
    with _LOCK:
        jobs = _load()
        jobs.append(job)
        _save(jobs)
    _ensure_started()
    return job


def cancel_job(job_id: str) -> bool:
    """Cancel a pending job (or clear a finished record) by id."""
    with _LOCK:
        jobs = _load()
        kept = [j for j in jobs if j.get("id") != job_id]
        if len(kept) == len(jobs):
            return False
        _save(kept)
        return True


def _fire(job: dict) -> None:
    from . import cc_session
    try:
        res = cc_session.send(
            job["project_id"], job["message"],
            model=job.get("model", "default"),
            permission_mode=job.get("permission_mode", "acceptEdits"),
            fork=bool(job.get("fork", False)),
            images=list(job.get("images") or []) or None,
            effort=job.get("effort", "default"),
            agent=job.get("agent", "claude"),
            new_session=bool(job.get("new_session", False)),
            session=job.get("session", ""),
            path=job.get("path", ""),
            thinking=bool(job.get("thinking", False)),
        )
        ok = bool(res.get("ok"))
        job["status"] = "sent" if ok else "failed"
        job["error"] = "" if ok else (res.get("error") or "send failed")
    except Exception as e:  # never let one bad job kill the loop
        job["status"] = "failed"
        job["error"] = str(e)
    job["sent_at"] = time.time()


def _loop() -> None:
    while True:
        time.sleep(5.0)
        now = time.time()
        due: list[dict] = []
        # claim due jobs under the lock so we never double-fire, even if the file is edited
        with _LOCK:
            jobs = _load()
            changed = False
            for j in jobs:
                if j.get("status") == "pending" and float(j.get("send_at", 0)) <= now:
                    j["status"] = "sending"
                    due.append(dict(j))
                    changed = True
            if changed:
                _save(jobs)
        if not due:
            continue
        for j in due:        # fire OUTSIDE the lock (send() launches a process)
            _fire(j)
        # write results back + prune old finished records
        with _LOCK:
            jobs = _load()
            res_by_id = {j["id"]: j for j in due}
            for j in jobs:
                r = res_by_id.get(j.get("id"))
                if r is not None:
                    j.update(status=r["status"], error=r["error"], sent_at=r["sent_at"])
            cutoff = time.time() - _KEEP_FINISHED
            jobs = [j for j in jobs if j.get("status") in ("pending", "sending") or (j.get("sent_at") or 0) > cutoff]
            _save(jobs)


def _ensure_started() -> None:
    global _started
    if _started:
        return
    _started = True
    threading.Thread(target=_loop, daemon=True).start()


# Start on import so jobs persisted before a restart still fire on time.
_ensure_started()
