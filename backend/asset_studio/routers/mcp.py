"""GET /api/mcp/catalog — the Studio engine as MCP tools, for the stdio server in mcp_engine.py.

The server asks once per session, with the session's folder, and gets back exactly the tools
whose notes that session would get (see mcp_catalog). Nothing here runs a tool: each call goes
to the ordinary endpoint, so the MCP tools and the curl calls are the same calls.
"""
from __future__ import annotations

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from .. import mcp_catalog, mcp_switches
from ..config import settings

router = APIRouter(prefix="/api/mcp", tags=["mcp"])


@router.get("/catalog")
def catalog(request: Request, cwd: str = "") -> dict:
    if settings.get("cc_mcp", True) is False:
        return {"ok": True, "instructions": "", "tools": [], "off": True}
    return mcp_catalog.catalog(request.app, cwd)


class ServerSwitch(BaseModel):
    project_id: str
    name: str
    on: bool


@router.get("/servers")
def servers(project_id: str) -> dict:
    """The connectors of the Claude chats in one project, and which of them it uses."""
    return mcp_switches.listing(project_id)


@router.post("/servers/check")
def check_servers(project_id: str) -> dict:
    """Which connectors work right now. Starts Claude Code for a few seconds; no message, no tokens."""
    return mcp_switches.check(project_id)


@router.post("/servers")
def switch_server(body: ServerSwitch) -> dict:
    return mcp_switches.switch(body.project_id, body.name, body.on)


class TeamRequest(BaseModel):
    token: str
    task: str = Field("", max_length=32000)
    agent: str = Field("", max_length=120)
    model: str = Field("default", max_length=250)
    effort: str = Field("default", max_length=20)
    mode: str = Field("inherit", max_length=10)
    job_id: str = ""
    history: bool = False


@router.post("/team")
def team_request(body: TeamRequest) -> dict:
    from ..agent_runtime import team
    return _team_answer(team.delegate(**body.model_dump()))


@router.get("/team")
def team_result(token: str, job_id: str = "", history: bool = False) -> dict:
    """Read a result the way many agents try first. A task can only be started with POST."""
    if not job_id and not history:
        return {"ok": False, "running": False, "error": "Start a task with POST and a JSON body."}
    from ..agent_runtime import team
    return _team_answer(team.delegate(token, job_id=job_id, history=history))


def _team_answer(answer: dict) -> dict:
    """An agent polls until running is false, so every error says it too. The task goes back as a
    short label only: the agent wrote it, and each poll would add the whole text to its chat."""
    def short(job: dict) -> dict:
        task = str(job.get("task") or "")
        return {**job, "task": task[:120] + "..."} if len(task) > 120 else job
    if isinstance(answer.get("replies"), list):
        return {**answer, "replies": [short(job) for job in answer["replies"]]}
    return short({"running": False, **answer})
