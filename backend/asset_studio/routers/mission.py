"""Mission Control endpoints — a command center for all Claude Code projects."""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import cc_session, mission, usage

router = APIRouter(prefix="/api/mission", tags=["mission"])


@router.get("/overview")
def overview(force: bool = False):
    """Projects + active agents + running localhost servers + headline counts."""
    return mission.overview(force=force)


@router.get("/projects/{project_id}/feed")
def project_feed(project_id: str, limit: int = 50, session: str = "", kinds: str = ""):
    """Terminal-style live tail of a project's transcript (default newest, or a
    specific `session`), plus live status and any non-claude agent stdout."""
    return {"id": project_id, **mission.project_feed(project_id, limit, session, kinds)}


@router.get("/projects/{project_id}/sessions")
def project_sessions(project_id: str):
    """All conversations for a project (newest first) — for clear/new + reopen."""
    return {"id": project_id, "sessions": mission.list_sessions(project_id)}


@router.get("/usage")
def usage_summary(force: bool = False):
    """Session/Daily/Weekly token usage computed from local transcripts."""
    return usage.compute(force=force)


@router.get("/projects/{project_id}/context")
def project_context(project_id: str):
    """Context-window fill (% used / % until auto-compact) for a session."""
    return mission.project_context(project_id)


@router.get("/projects/{project_id}/todos")
def project_todos(project_id: str):
    """The standing phase list (TodoWrite) behind the "3/9" counter, in full."""
    return mission.project_todos(project_id)


class OpenBody(BaseModel):
    path: str
    target: str = "vscode"  # "vscode" | "folder"


@router.post("/open")
def open_project(body: OpenBody):
    return mission.open_in_editor(body.path, body.target)


# --- send a message to a Claude Code session -------------------------------
@router.get("/claude")
def claude_status():
    return cc_session.status()


@router.get("/projects/{project_id}/speed")
def project_speed(project_id: str, limit: int = 400, all_projects: bool = False):
    """Output tokens per second: live for the current turn, plus every finished turn grouped by
    model and effort — so 'is Fable faster than Opus at max?' is a number, not a guess."""
    from .. import speed
    live = cc_session.live_state(project_id)
    return {"live": {"working": bool(live.get("working")), "tps": live.get("tps", 0.0),
                     "tokens": live.get("tokens", 0), "gen_s": live.get("gen_s", 0.0),
                     "elapsed": live.get("elapsed", 0.0), "model": live.get("model", "")},
            **speed.summary("" if all_projects else project_id, limit)}


@router.get("/agents")
def agents_list():
    """Installed/available AI coding agents (Claude, Codex, Gemini, Cursor…)."""
    from .. import agents
    return {"agents": agents.list_agents()}


@router.get("/slash-commands")
def slash_commands(project_id: str = ""):
    return {"commands": mission.slash_commands(project_id)}


class SendBody(BaseModel):
    message: str
    model: str = "default"
    permission_mode: str = "acceptEdits"
    fork: bool = False
    images: list[str] = []
    effort: str = "default"
    agent: str = "claude"
    new_session: bool = False
    session: str = ""
    path: str = ""
    thinking: bool = False
    companions: list[dict] = []   # co-agents to run alongside (each: {id, model, effort, permission_mode})


@router.post("/projects/{project_id}/send")
def send_message(project_id: str, body: SendBody):
    return cc_session.send(project_id, body.message, body.model, body.permission_mode,
                           body.fork, body.images, body.effort, body.agent,
                           body.new_session, body.session, body.path, body.thinking,
                           companions=body.companions)


@router.get("/live-status")
def live_status():
    """Busy state for every live streaming session — drives per-project working indicators."""
    return {"statuses": cc_session.live_status()}


@router.get("/projects/{project_id}/live")
def project_live(project_id: str):
    """Instant live progress for the working indicator: real-time output tokens + the current
    activity (Thinking / Editing X / Running …) + elapsed seconds this turn. Reads the live
    session directly so it ticks the moment Claude generates — no transcript-poll lag."""
    return {"id": project_id, **cc_session.live_state(project_id)}


@router.get("/projects/{project_id}/agent-log")
def agent_log(project_id: str, lines: int = 120):
    """Tail of the headless agent's stdout (for non-claude agents whose output
    doesn't land in the Claude transcript)."""
    return {"id": project_id, "log": cc_session.log_tail(project_id, lines),
            "sending": cc_session.is_sending(project_id)}


# --- checkpoints (review & revert AI edits) --------------------------------
@router.get("/projects/{project_id}/checkpoints")
def checkpoints_list(project_id: str):
    from .. import checkpoints
    return {"id": project_id, "checkpoints": checkpoints.list_checkpoints(project_id)}


class CheckpointBody(BaseModel):
    label: str = ""


@router.post("/projects/{project_id}/checkpoints")
def checkpoint_create(project_id: str, body: CheckpointBody):
    from .. import checkpoints
    return checkpoints.create(project_id, label=body.label, kind="manual")


@router.get("/projects/{project_id}/checkpoints/{cid}/diff")
def checkpoint_diff(project_id: str, cid: str):
    from .. import checkpoints
    return checkpoints.diff(project_id, cid)


class RestoreBody(BaseModel):
    files: Optional[list[str]] = None


@router.post("/projects/{project_id}/checkpoints/{cid}/restore")
def checkpoint_restore(project_id: str, cid: str, body: RestoreBody):
    from .. import checkpoints
    return checkpoints.restore(project_id, cid, only=body.files)


@router.get("/projects/{project_id}/sending")
def sending(project_id: str):
    return {"sending": cc_session.is_sending(project_id),
            "pending": cc_session.pending(project_id)}


@router.post("/projects/{project_id}/cancel-send")
def cancel_send(project_id: str):
    return cc_session.cancel(project_id)


# --- scheduled (delayed) messages -------------------------------------------
class ScheduleBody(BaseModel):
    project_id: str
    path: str = ""
    root_name: str = ""
    message: str
    send_at: float                 # epoch seconds at which to send
    model: str = "default"
    permission_mode: str = "acceptEdits"
    effort: str = "default"
    fork: bool = False
    thinking: bool = False
    agent: str = "claude"
    new_session: bool = False
    session: str = ""
    images: list[str] = []


@router.get("/scheduled")
def scheduled_list():
    from .. import scheduled
    return {"jobs": scheduled.list_jobs()}


@router.post("/scheduled")
def scheduled_create(body: ScheduleBody):
    from .. import scheduled
    return scheduled.create_job(body.model_dump())


@router.delete("/scheduled/{job_id}")
def scheduled_cancel(job_id: str):
    from .. import scheduled
    return {"ok": scheduled.cancel_job(job_id)}


class RewindBody(BaseModel):
    uuid: str
    message: str
    model: str = "default"
    permission_mode: str = "acceptEdits"
    fork: bool = False
    effort: str = "default"
    thinking: bool = False
    session: str = ""
    path: str = ""
    restore_files: bool = False


@router.post("/projects/{project_id}/rewind")
def rewind(project_id: str, body: RewindBody):
    return cc_session.rewind(project_id, body.uuid, body.message, model=body.model,
                             permission_mode=body.permission_mode, fork=body.fork,
                             effort=body.effort, thinking=body.thinking, session=body.session,
                             path=body.path, restore_files=body.restore_files)
