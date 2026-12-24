"""Mission Control endpoints — a command center for all Claude Code projects."""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import cc_session, mission, side_question, usage

router = APIRouter(prefix="/api/mission", tags=["mission"])


@router.get("/overview")
def overview(force: bool = False):
    """Projects + active agents + running localhost servers + headline counts."""
    return mission.overview(force=force)


@router.get("/rail")
def rail():
    """Two facts per project for the workspace list's colours: when it last did anything, and
    whether its last turn ended on a question to you. Read from the cached overview (which
    refreshes itself in the background), so a poll of this costs nothing. Keys are lower-case:
    the overview names a project by its transcript folder, whose drive letter can be either case."""
    ov = mission.overview()
    out = {str(p.get("id", "")).lower(): {
        "last": p.get("last_activity") or 0,
        "awaiting": bool(p.get("awaiting_input")),
        "elapsed": 0.0,
    } for p in (ov.get("projects") or []) if p.get("id")}
    # How long the running turn has run, for the working rows' timer. In memory, no file read.
    for pid in list(cc_session._live.keys()):
        try:
            st = cc_session.live_state(pid)
        except Exception:
            continue
        if st.get("working") and st.get("elapsed"):
            pfx = mission.alt_prefix(pid)
            key = (pid[len(pfx):] if pfx else pid).lower()
            row = out.setdefault(key, {"last": 0, "awaiting": False, "elapsed": 0.0})
            row["elapsed"] = max(row["elapsed"], float(st["elapsed"]))
    return {"projects": out}


@router.get("/projects/{project_id}/feed")
def project_feed(project_id: str, limit: int = 50, session: str = "", kinds: str = ""):
    """Terminal-style live tail of a project's transcript (default newest, or a
    specific `session`), plus live status and any non-claude agent stdout."""
    return {"id": project_id, **mission.project_feed(project_id, limit, session, kinds)}


@router.get("/projects/{project_id}/prompts")
def project_prompts(project_id: str, session: str = "", known: str = ""):
    """Every message the user wrote in one conversation (default: the one the chat shows)."""
    from .. import prompts
    return {"id": project_id, **prompts.listing(project_id, session, known)}


@router.get("/projects/{project_id}/prompts/one")
def project_prompt(project_id: str, prompt: str, session: str = ""):
    from .. import prompts
    return prompts.full(project_id, session, prompt)


@router.get("/projects/{project_id}/sessions")
def project_sessions(project_id: str):
    """All conversations for a project (newest first) — for clear/new + reopen."""
    return {"id": project_id, "sessions": mission.list_sessions(project_id)}


@router.get("/usage/river")
def river_usage():
    from .. import speed
    return speed.river_usage()


@router.get("/usage")
def usage_summary(force: bool = False):
    """Session/Daily/Weekly token usage computed from local transcripts."""
    return usage.compute(force=force)


@router.get("/cache")
def cache_due():
    """Big idle chats whose prompt cache expires soon (cache_guard.py)."""
    from .. import cache_guard
    from ..config import settings
    return {"ok": True, "due": cache_guard.due(), "auto": bool(settings.get("cc_auto_compact_idle", False))}


@router.post("/projects/{project_id}/cache/compact")
def cache_compact(project_id: str):
    from .. import cache_guard
    return cache_guard.compact(project_id)


@router.get("/projects/{project_id}/context")
def project_context(project_id: str):
    """Context-window fill (% used / % until auto-compact) for a session."""
    return mission.project_context(project_id)


@router.get("/projects/{project_id}/todos")
def project_todos(project_id: str):
    """The standing phase list (TodoWrite) behind the "3/9" counter, in full."""
    return mission.project_todos(project_id)


@router.get("/projects/{project_id}/subagents")
def project_subagents(project_id: str, session: str = "", files: bool = False):
    """Every subagent this project has run: its bill, its footprint and whether it is still going."""
    from .. import subagents
    from ..agent_runtime import team
    native = subagents.list_for(project_id, session=session, with_files=files)
    peers = team.cards(project_id, session)
    return {**native, "agents": [*reversed(peers), *native["agents"]],
            "running": native.get("running", 0) + sum(a["running"] for a in peers)}


@router.get("/projects/{project_id}/subagents/collisions")
def project_subagent_collisions(project_id: str, root: str = ""):
    """Files that more than one RUNNING subagent has edited — parallel work about to go wrong."""
    from .. import subagents
    return {"collisions": subagents.collisions(project_id, root)}


@router.get("/projects/{project_id}/subagents/{agent_id}")
def project_subagent(project_id: str, agent_id: str, limit: int = 400):
    """One subagent in full: its own timeline, drawn by the same builder as the main feed."""
    from .. import subagents
    if agent_id.startswith("team-"):
        from ..agent_runtime import team
        return team.detail(project_id, agent_id)
    return subagents.detail(project_id, agent_id, limit=limit)


@router.get("/projects/{project_id}/phase-history")
def project_phase_history(project_id: str):
    """Earlier phase sets, newest first.

    The agent rewrites its phase file whole, so without this the steps of a finished build vanish
    the moment the next set is written — exactly when you would want to look at what it did.
    """
    return mission.phase_history(project_id)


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


@router.get("/spend")
def agent_spend():
    """What the agent work has cost, banked from each turn's own `total_cost_usd`.

    Separate from the catalog's generation cost on purpose: they are different orders of
    magnitude and adding them would hide the larger one inside the smaller one's card."""
    from .. import spend
    return spend.totals()


@router.get("/claude/version")
def claude_version():
    """The version of the binary the Studio resolved, and what is published. Cached and
    refreshed on a worker thread — see cli_version for why PATH's answer is not the answer."""
    from .. import cli_version
    d = cli_version.info()
    d["busy"] = cli_version.busy_sessions()
    return d


class InstallBody(BaseModel):
    target: str = ""          # a dist-tag or an exact version; empty = the newest published


@router.post("/claude/install")
def claude_install(body: InstallBody):
    """Run the CLI's own installer. User-initiated only: it replaces the binary that every NEW
    session will start from. Processes already running keep the image they loaded."""
    from .. import cli_version
    return cli_version.install(body.target)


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


@router.get("/last-agent")
def last_agent(path: str = ""):
    """The engine last used in this folder, so switching workspace can restore it."""
    return mission.last_agent_for(path)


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


@router.post("/projects/{project_id}/ask")
def ask_chat(project_id: str, body: SendBody):
    """Resolve the recipient in the same project. Never borrow the sender's session or co-runners."""
    from .. import agent_runtime
    if not body.message.strip() or body.message.lstrip().startswith("/"):
        return {"ok": False, "error": "Send a message, not a slash command, after the agent name."}
    if mission.alt_prefix(project_id) or project_id.startswith("codex--"):
        return {"ok": False, "error": "Choose a workspace first."}
    alt = cc_session.alt_agent(body.agent)
    if body.agent not in ("codex", "claude") and not alt:
        return {"ok": False, "error": "Choose an agent with a Studio conversation."}
    prefix = "codex--" if body.agent == "codex" else alt[0] if alt else ""
    feed = prefix + project_id
    if body.agent == "codex":
        agent_runtime.ensure_delegation_support()
    sessions = mission.list_sessions(feed)
    target = next((s for s in sessions if (s["id"] == body.session if body.session else s["active"])), None)
    if not target or not target["id"]:
        return {"ok": False, "error": "Open an existing chat for that agent in this workspace first."}
    if body.agent != "codex" and cc_session.is_sending(feed):
        live = cc_session._live.get(feed)
        if not live or live.session_id != target["id"]:
            return {"ok": False, "error": "That agent is busy in another conversation. Try again when it finishes."}
    return cc_session.send(project_id, body.message, body.model, body.permission_mode,
                           images=body.images, effort=body.effort, agent=body.agent,
                           session=target["id"], path=body.path, direct=True)


class BtwBody(BaseModel):
    question: str
    id: str = ""                 # made by the window, so it can cancel a question it still waits for
    agent: str = "claude"
    model: str = "default"
    effort: str = "default"
    permission_mode: str = "default"
    session: str = ""
    path: str = ""


@router.post("/projects/{project_id}/btw")
def btw_ask(project_id: str, body: BtwBody):
    """/btw: one question on the side. Answers when the answer is there; the main turn goes on."""
    return side_question.ask(project_id, body.question, body.id, body.agent, body.model, body.effort,
                             body.permission_mode, body.session, body.path)


@router.get("/projects/{project_id}/btw")
def btw_earlier(project_id: str, agent: str = "claude", session: str = ""):
    return side_question.earlier(project_id, agent, session)


@router.delete("/projects/{project_id}/btw")
def btw_clear(project_id: str, agent: str = "claude", session: str = ""):
    return side_question.clear(project_id, agent, session)


@router.post("/btw/{qid}/cancel")
def btw_cancel(qid: str):
    return side_question.cancel(qid)


@router.get("/attention")
def attention():
    """Who needs you, across every project — the one line at the top of the workspace.

    Off by the switch means an EMPTY answer, not a 404: the bar draws nothing and stops polling,
    and a backend that predates the switch is told apart from one that has it turned off.
    """
    from ..config import settings
    if settings.get("needs_you", True) is False:
        return {"ok": True, "off": True, "at": 0.0, "rows": [],
                "counts": {"blocked": 0, "working": 0, "idle": 0, "agents": 0}}
    return mission.attention()


@router.get("/live-status")
def live_status():
    """Busy state for every live streaming session — drives per-project working indicators."""
    return cc_session.live_status()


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
    from ..agent_runtime import codex_app
    codex = codex_app.is_sending(project_id)
    return {"sending": cc_session.is_sending(project_id) or codex,
            "pending": cc_session.pending(project_id) or (1 if codex else 0)}


@router.post("/projects/{project_id}/cancel-send")
def cancel_send(project_id: str, agent: str = ""):
    """Stop the turn. `agent=codex` stops only Codex; a caller that names no agent stops the
    Claude session as it always did, and a Codex turn in the same folder with it."""
    from ..agent_runtime import codex_app
    if agent == "codex":
        return codex_app.cancel(project_id)
    out = cc_session.cancel(project_id)
    if not agent and codex_app.is_sending(project_id):
        codex_app.cancel(project_id)
    return out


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
    # Recurrence. Empty weekdays = fire once, which is what every job created before this
    # existed looks like, so old callers and old rows keep their old behaviour untouched.
    # Monday is 0, matching datetime.weekday(). repeat_time is local "HH:MM".
    repeat_weekdays: list[int] = []
    repeat_time: str = ""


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
