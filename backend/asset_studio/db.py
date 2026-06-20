"""SQLite-backed catalog + job history.

Uses the stdlib ``sqlite3`` driver with a single shared connection guarded by a
lock — simple, dependency-free, and plenty fast for a local single-user studio.
Rows store the full Pydantic JSON plus a few indexed columns for filtering.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from typing import Any, Optional

from .config import DB_PATH
from .models import Asset, Job, JobStatus

_lock = threading.RLock()
_conn: Optional[sqlite3.Connection] = None


def _connect() -> sqlite3.Connection:
    global _conn
    if _conn is None:
        _conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
        _conn.row_factory = sqlite3.Row
        _conn.execute("PRAGMA journal_mode=WAL;")
        _init(_conn)
    return _conn


def _init(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS assets (
            id TEXT PRIMARY KEY,
            name TEXT,
            stage TEXT,
            type TEXT,
            provider_id TEXT,
            target_game TEXT,
            commercial_ok INTEGER,
            cost REAL,
            created_at REAL,
            tags TEXT,
            json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_assets_stage ON assets(stage);
        CREATE INDEX IF NOT EXISTS idx_assets_game ON assets(target_game);
        CREATE INDEX IF NOT EXISTS idx_assets_created ON assets(created_at);

        CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY,
            stage TEXT,
            provider_id TEXT,
            status TEXT,
            cost REAL,
            created_at REAL,
            json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
        CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
        """
    )
    conn.commit()


# ---------------------------------------------------------------------------
# Assets
# ---------------------------------------------------------------------------
def save_asset(asset: Asset) -> Asset:
    with _lock:
        conn = _connect()
        conn.execute(
            """INSERT OR REPLACE INTO assets
               (id,name,stage,type,provider_id,target_game,commercial_ok,cost,created_at,tags,json)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (
                asset.id,
                asset.name,
                asset.stage.value,
                asset.type.value,
                asset.provider_id,
                asset.target_game,
                None if asset.commercial_ok is None else int(asset.commercial_ok),
                asset.cost,
                asset.created_at,
                json.dumps(asset.tags),
                asset.model_dump_json(),
            ),
        )
        conn.commit()
    return asset


def get_asset(asset_id: str) -> Optional[Asset]:
    with _lock:
        row = _connect().execute("SELECT json FROM assets WHERE id=?", (asset_id,)).fetchone()
    return Asset.model_validate_json(row["json"]) if row else None


def list_assets(
    stage: Optional[str] = None,
    target_game: Optional[str] = None,
    tag: Optional[str] = None,
    search: Optional[str] = None,
    limit: int = 500,
    offset: int = 0,
) -> list[Asset]:
    q = "SELECT json FROM assets WHERE 1=1"
    args: list[Any] = []
    if stage:
        q += " AND stage=?"
        args.append(stage)
    if target_game:
        q += " AND target_game=?"
        args.append(target_game)
    if tag:
        q += " AND tags LIKE ?"
        args.append(f'%"{tag}"%')
    if search:
        q += " AND (name LIKE ? OR json LIKE ?)"
        args += [f"%{search}%", f"%{search}%"]
    q += " ORDER BY created_at DESC LIMIT ? OFFSET ?"
    args += [limit, offset]
    with _lock:
        rows = _connect().execute(q, args).fetchall()
    return [Asset.model_validate_json(r["json"]) for r in rows]


def delete_asset(asset_id: str) -> bool:
    with _lock:
        conn = _connect()
        cur = conn.execute("DELETE FROM assets WHERE id=?", (asset_id,))
        conn.commit()
    return cur.rowcount > 0


# ---------------------------------------------------------------------------
# Jobs
# ---------------------------------------------------------------------------
def save_job(job: Job) -> Job:
    with _lock:
        conn = _connect()
        conn.execute(
            """INSERT OR REPLACE INTO jobs (id,stage,provider_id,status,cost,created_at,json)
               VALUES (?,?,?,?,?,?,?)""",
            (
                job.id,
                job.stage.value,
                job.provider_id,
                job.status.value,
                job.cost,
                job.created_at,
                job.model_dump_json(),
            ),
        )
        conn.commit()
    return job


def get_job(job_id: str) -> Optional[Job]:
    with _lock:
        row = _connect().execute("SELECT json FROM jobs WHERE id=?", (job_id,)).fetchone()
    return Job.model_validate_json(row["json"]) if row else None


def list_jobs(status: Optional[str] = None, limit: int = 200, offset: int = 0) -> list[Job]:
    q = "SELECT json FROM jobs WHERE 1=1"
    args: list[Any] = []
    if status:
        q += " AND status=?"
        args.append(status)
    q += " ORDER BY created_at DESC LIMIT ? OFFSET ?"
    args += [limit, offset]
    with _lock:
        rows = _connect().execute(q, args).fetchall()
    return [Job.model_validate_json(r["json"]) for r in rows]


# ---------------------------------------------------------------------------
# Aggregates (dashboard / cost tracking)
# ---------------------------------------------------------------------------
def month_to_date_cost() -> float:
    import datetime

    now = datetime.datetime.now()
    month_start = datetime.datetime(now.year, now.month, 1).timestamp()
    with _lock:
        row = _connect().execute(
            "SELECT COALESCE(SUM(cost),0) s FROM jobs WHERE created_at>=?", (month_start,)
        ).fetchone()
    return float(row["s"] or 0.0)


def reconcile_orphans(active_ids: set[str]) -> int:
    """Mark jobs left 'running'/'queued' in the DB (from a previous process) as
    failed — they can't resume after a restart. Returns how many were fixed."""
    fixed = 0
    for job in list_jobs(limit=1000):
        if job.status.value in ("running", "queued") and job.id not in active_ids:
            job.status = JobStatus.failed
            job.error = "interrupted by a backend restart"
            job.error_hint = "This job was interrupted when the studio restarted. Re-run it."
            save_job(job)
            fixed += 1
    return fixed


def stats_summary() -> dict[str, Any]:
    with _lock:
        conn = _connect()
        total_assets = conn.execute("SELECT COUNT(*) c FROM assets").fetchone()["c"]
        total_cost = conn.execute("SELECT COALESCE(SUM(cost),0) s FROM assets").fetchone()["s"]
        by_stage = {
            r["stage"]: r["c"]
            for r in conn.execute("SELECT stage, COUNT(*) c FROM assets GROUP BY stage").fetchall()
        }
        by_provider_cost = {
            r["provider_id"]: r["s"]
            for r in conn.execute(
                "SELECT provider_id, COALESCE(SUM(cost),0) s FROM assets GROUP BY provider_id"
            ).fetchall()
        }
        non_commercial = conn.execute(
            "SELECT COUNT(*) c FROM assets WHERE commercial_ok=0"
        ).fetchone()["c"]
        jobs_running = conn.execute(
            "SELECT COUNT(*) c FROM jobs WHERE status IN ('queued','running')"
        ).fetchone()["c"]
    return {
        "total_assets": total_assets,
        "total_cost": round(total_cost, 4),
        "by_stage": by_stage,
        "by_provider_cost": {k: round(v, 4) for k, v in by_provider_cost.items()},
        "non_commercial_assets": non_commercial,
        "jobs_running": jobs_running,
        "generated_at": time.time(),
    }
