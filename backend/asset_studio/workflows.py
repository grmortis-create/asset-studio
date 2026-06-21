"""Workflow runs — the Workflow tool's multi-agent orchestration — for the Studio dashboard.

Claude Code journals every workflow run to disk; the Studio reads those journals so it can show
agents working through phases, live. Layout:

    <project>/<session>/workflows/wf_<runId>.json                       ← the journal (this file)
    <project>/<session>/subagents/workflows/wf_<runId>/agent-<id>.jsonl ← each agent's transcript

The journal carries: ``workflowName``, ``status``, ``args`` (the task), ``phases[]``,
``workflowProgress[]`` (a snapshot of every phase + agent with state / tokens / tool activity),
``logs[]`` (the narrator lines), ``totalTokens`` / ``totalToolCalls`` / ``durationMs`` /
``agentCount``, plus ``summary`` and ``result``. That's everything we need to visualise a run.
"""
from __future__ import annotations

import datetime
import json
import time
from pathlib import Path
from typing import Optional

from . import mission

LIVE_WINDOW = 90.0                      # journal touched within this & not finished ⇒ treat as live
_DONE_STATUS = {"completed", "killed", "error", "failed", "canceled", "cancelled"}

# parse caches: a journal is re-read only when its mtime changes (most are finished & static)
_sum_cache: dict[str, tuple[float, dict]] = {}
_name_cache: dict[str, str] = {}


# --- paths ------------------------------------------------------------------
def _projects_root() -> Path:
    return mission.claude_projects_dir()


def _project_name(pid: str, pdir: Path) -> str:
    """Friendly project name (the working-dir basename), cached per project id."""
    if pid in _name_cache:
        return _name_cache[pid]
    name = pid
    try:
        jsonls = list(pdir.glob("*.jsonl"))
        if jsonls:
            newest = max(jsonls, key=lambda f: f.stat().st_mtime)
            cwd = mission._meta_from_head(newest).get("cwd")
            if cwd:
                name = Path(cwd).name or pid
    except Exception:
        pass
    _name_cache[pid] = name
    return name


def _iter_journal_paths():
    """Yield (project_id, project_dir, journal_path) for every workflow journal on disk."""
    root = _projects_root()
    if not root.exists():
        return
    for pdir in root.iterdir():
        if not pdir.is_dir():
            continue
        for jp in pdir.glob("*/workflows/wf_*.json"):   # <session>/workflows/wf_<id>.json
            yield pdir.name, pdir, jp


# --- parsing ----------------------------------------------------------------
def _norm_state(s: Optional[str]) -> str:
    s = (s or "").lower()
    if s in ("done", "complete", "completed", "success", "succeeded"):
        return "done"
    if s in ("error", "failed", "fail"):
        return "error"
    if s in ("queued", "pending"):
        return "queued"
    return "running"   # start / progress / running / anything in-flight


def _start_ms(d: dict) -> int:
    st = d.get("startTime")
    if isinstance(st, (int, float)):
        return int(st) if st > 1e11 else int(st * 1000) if st > 1e9 else 0
    ts = d.get("timestamp")
    if isinstance(ts, str):
        try:
            return int(datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp() * 1000)
        except Exception:
            pass
    return 0


def _agents_from_progress(wp: list) -> list[dict]:
    """Flatten workflowProgress agent entries → one clean record per agent (latest state).

    workflowProgress is a snapshot list mixing ``workflow_phase`` and ``workflow_agent`` entries;
    we keep the LAST entry per agentId so an append-only log collapses to the current state."""
    by_id: dict[str, dict] = {}
    order: list[str] = []
    for e in wp or []:
        if not isinstance(e, dict) or e.get("type") != "workflow_agent":
            continue
        aid = e.get("agentId") or f"i{e.get('index')}"
        if aid not in by_id:
            order.append(aid)
        by_id[aid] = e
    agents = []
    for aid in order:
        e = by_id[aid]
        agents.append({
            "index": e.get("index"),
            "agentId": aid,
            "label": e.get("label") or "",
            "phaseIndex": e.get("phaseIndex") or 0,
            "phaseTitle": e.get("phaseTitle") or "",
            "model": e.get("model") or "",
            "state": _norm_state(e.get("state")),
            "rawState": e.get("state") or "",
            "tokens": int(e.get("tokens") or 0),
            "toolCalls": int(e.get("toolCalls") or 0),
            "durationMs": int(e.get("durationMs") or 0),
            "lastTool": e.get("lastToolName") or "",
            "lastToolSummary": e.get("lastToolSummary") or "",
            "promptPreview": e.get("promptPreview") or "",
            "resultPreview": e.get("resultPreview") or "",
            "startedAt": e.get("startedAt"),
            "queuedAt": e.get("queuedAt"),
            "lastProgressAt": e.get("lastProgressAt"),
            "attempt": e.get("attempt") or 1,
        })
    return agents


def _phases(d: dict, agents: list[dict]) -> list[dict]:
    """Phase rows (title + detail + roll-up of their agents' state) for the pipeline view.

    Uses the script's declared ``phases`` when present; otherwise synthesises them from the
    distinct phases the agents reported (single-phase scripts declare none)."""
    raw = d.get("phases") or []
    rows: list[dict] = []
    if raw:
        defs = [(i + 1, (p.get("title") if isinstance(p, dict) else str(p)),
                 (p.get("detail") if isinstance(p, dict) else "")) for i, p in enumerate(raw)]
    else:
        seen: dict[int, str] = {}
        for a in agents:
            pi = a.get("phaseIndex") or 0
            if pi and pi not in seen:
                seen[pi] = a.get("phaseTitle") or f"Phase {pi}"
        defs = [(pi, seen[pi], "") for pi in sorted(seen)] or [(0, "Run", "")]
    for idx, title, detail in defs:
        mine = [a for a in agents if (a.get("phaseIndex") or 0) == idx]
        done = sum(1 for a in mine if a["state"] == "done")
        err = sum(1 for a in mine if a["state"] == "error")
        run = sum(1 for a in mine if a["state"] == "running")
        if run:
            state = "running"
        elif mine and (done + err) == len(mine):
            state = "done"
        elif mine:
            state = "running"
        else:
            state = "pending"
        rows.append({"index": idx, "title": title, "detail": detail,
                     "agentCount": len(mine), "done": done, "error": err,
                     "running": run, "state": state})
    return rows


def _task_str(d: dict, limit: int = 0) -> str:
    a = d.get("args")
    s = a if isinstance(a, str) else (json.dumps(a, ensure_ascii=False) if a not in (None, "") else "")
    return s[:limit] if limit else s


def _summarize(pid: str, pdir: Path, jp: Path, full: bool = False) -> Optional[dict]:
    try:
        d = json.loads(jp.read_text(encoding="utf-8"))
    except Exception:
        return None
    run_id = d.get("runId") or jp.stem
    status = (d.get("status") or "").lower()
    try:
        mtime = jp.stat().st_mtime
    except OSError:
        mtime = 0.0
    now = time.time()
    agents = _agents_from_progress(d.get("workflowProgress") or [])
    phases = _phases(d, agents)
    done = sum(1 for a in agents if a["state"] == "done")
    err = sum(1 for a in agents if a["state"] == "error")
    running = sum(1 for a in agents if a["state"] == "running")
    live = (status == "running") or (status not in _DONE_STATUS and (now - mtime) < LIVE_WINDOW)
    cur_phase = max([a.get("phaseIndex") or 0 for a in agents], default=0)
    out = {
        "runId": run_id,
        "project_id": pid,
        "project_name": _project_name(pid, pdir),
        "name": d.get("workflowName") or "workflow",
        "task": _task_str(d, 320),
        "description": (d.get("summary") or "")[:220],
        "status": status or ("running" if live else "done"),
        "live": bool(live),
        "agentCount": int(d.get("agentCount") or len(agents)),
        "done": done, "error": err, "running": running,
        "phaseCount": len(phases), "curPhase": cur_phase,
        "totalTokens": int(d.get("totalTokens") or 0),
        "totalToolCalls": int(d.get("totalToolCalls") or 0),
        "durationMs": int(d.get("durationMs") or 0),
        "startMs": _start_ms(d),
        "updatedMs": int(mtime * 1000),
        "errorMsg": (d.get("error") or "")[:300] if d.get("error") else "",
    }
    if full:
        res = d.get("result")
        out["phases"] = phases
        out["agents"] = agents
        out["logs"] = [(l if isinstance(l, str) else json.dumps(l, ensure_ascii=False))
                       for l in (d.get("logs") or [])][-300:]
        out["defaultModel"] = d.get("defaultModel") or ""
        out["scriptName"] = Path(d.get("scriptPath") or "").name
        out["taskFull"] = _task_str(d)
        out["summary"] = d.get("summary") or ""
        out["result"] = (res if isinstance(res, str) else json.dumps(res, ensure_ascii=False, indent=1))[:12000] if res else ""
    return out


# --- public api -------------------------------------------------------------
def list_workflows(limit: int = 80) -> dict:
    """Every workflow run (live first, then most-recent). Cheap: a journal is only re-parsed
    when its mtime changes, so polling this is fine even with a big run history."""
    items: list[dict] = []
    for pid, pdir, jp in _iter_journal_paths():
        try:
            mt = jp.stat().st_mtime
        except OSError:
            continue
        key = str(jp)
        cached = _sum_cache.get(key)
        if cached and cached[0] == mt:
            s = cached[1]
        else:
            s = _summarize(pid, pdir, jp, full=False)
            if s is None:
                continue
            _sum_cache[key] = (mt, s)
        items.append(s)
    items.sort(key=lambda x: (not x["live"], -(x.get("updatedMs") or 0)))
    return {"workflows": items[:limit], "live": sum(1 for x in items if x["live"]), "total": len(items)}


def _find_journal(project_id: str, run_id: str) -> Optional[Path]:
    root = _projects_root()
    pdir = (root / project_id)
    if not pdir.exists():
        return None
    safe = "".join(c for c in run_id if c.isalnum() or c in "-_")
    for jp in pdir.glob("*/workflows/wf_*.json"):
        if jp.stem in (safe, f"wf_{safe}") or jp.stem.endswith(safe):
            return jp
    return None


def get_workflow(project_id: str, run_id: str) -> Optional[dict]:
    jp = _find_journal(project_id, run_id)
    if jp is None:
        return None
    return _summarize(project_id, jp.parent.parent.parent, jp, full=True)


# --- peek into a single agent's transcript ---------------------------------
_TOOL_VERB = {"Edit": "Edited", "MultiEdit": "Edited", "Write": "Wrote", "Read": "Read",
              "Bash": "Ran", "Grep": "Searched", "Glob": "Globbed", "WebSearch": "Web search",
              "WebFetch": "Fetched", "Task": "Spawned agent", "TodoWrite": "Planned",
              "StructuredOutput": "Returned result"}


def _agent_dir(jp: Path, run_id: str) -> Path:
    return jp.parent.parent / "subagents" / "workflows" / run_id


def agent_tail(project_id: str, run_id: str, agent_id: str, kb: int = 80) -> dict:
    """A compact, human-readable timeline of what one workflow agent actually did
    (thinking snippets, tool calls, and its text) — for the click-to-expand agent view."""
    jp = _find_journal(project_id, run_id)
    if jp is None:
        return {"events": [], "error": "workflow not found"}
    safe = "".join(c for c in agent_id if c.isalnum() or c in "-_")
    d = _agent_dir(jp, jp.stem)
    af = None
    for cand in (d / f"agent-{safe}.jsonl", d / f"{safe}.jsonl"):
        if cand.exists():
            af = cand
            break
    if af is None:
        for f in d.glob("agent-*.jsonl"):
            if safe in f.stem:
                af = f
                break
    if af is None:
        return {"events": [], "error": "agent transcript not found"}
    try:
        raw = af.read_bytes()[-kb * 1024:].decode("utf-8", "ignore")
    except OSError as e:
        return {"events": [], "error": str(e)}
    events: list[dict] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        if o.get("type") != "assistant":
            continue
        for b in ((o.get("message") or {}).get("content") or []):
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "thinking":
                t = (b.get("thinking") or "").strip()
                if t:
                    events.append({"kind": "thinking", "text": t[:600]})
            elif bt == "text":
                t = (b.get("text") or "").strip()
                if t:
                    events.append({"kind": "text", "text": t[:1200]})
            elif bt == "tool_use":
                name = b.get("name") or "tool"
                inp = b.get("input") or {}
                detail = ""
                if name in ("WebSearch",):
                    detail = inp.get("query") or ""
                elif name in ("WebFetch", "Read"):
                    detail = inp.get("url") or inp.get("file_path") or ""
                elif name in ("Bash",):
                    detail = (inp.get("command") or "").splitlines()[0] if inp.get("command") else ""
                elif name in ("Grep", "Glob"):
                    detail = inp.get("pattern") or ""
                events.append({"kind": "tool", "tool": name,
                               "verb": _TOOL_VERB.get(name, name), "text": str(detail)[:160]})
    return {"events": events[-80:], "file": af.name}
