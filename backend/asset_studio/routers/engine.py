"""The engine window's API.

Read-only by design, and that is the point: the window is a viewer over what the agents are
already doing. It never starts a browser, never starts a dev server and never runs a forge. If it
did, opening a panel would quietly cost a gigabyte on a machine that is already running the game,
a build and a model.
"""
from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import FileResponse, PlainTextResponse
from pydantic import BaseModel

from .. import engine

router = APIRouter(prefix="/api/engine", tags=["engine"])


@router.get("/state")
def state():
    """One poll for the status pill: in use or not, by which games, and what was made last."""
    return engine.state()


@router.get("/projects")
def projects(fresh: bool = False):
    """The pinned workspaces that are games, with engine, dev server and what is installed."""
    return engine.projects(fresh)


@router.get("/project")
def project(path: str):
    """One project in full, including its dev-server URL — the slow lookup, on demand only."""
    return engine.project_detail(path)


@router.get("/history")
def history(project: str = "", limit: int = 80, kind: str = "", type: str = "", subject: str = "", q: str = ""):
    """Everything made so far, newest first, with counts per project, type and subject."""
    return engine.history(project, limit, kind, type, subject, q)


class TagBody(BaseModel):
    id: str
    subject: str = ""
    tags: list = []


@router.post("/tag")
def tag(body: TagBody):
    """The one write in this API: a person's word on what a generation depicts. Metadata only —
    the sheet and the code are untouched — and it sticks over any later guess."""
    return engine.retag(body.id, body.subject, body.tags)


@router.get("/assets")
def assets(project: str, type: str = "", subject: str = "", q: str = "", fresh: bool = False):
    """What the project already HAS: builder functions and spec tables in its code, its model
    files and its images — on the same shelves as the history, so a game's dinos are findable
    whether or not the forge ever drew them."""
    from .. import assets_index
    return assets_index.list_assets(project, type, subject, q, fresh)


@router.get("/generation")
def generation(id: str):
    """One generation in full, including the code — which is what makes it replayable."""
    return engine.generation(id)


@router.get("/sheet")
def sheet(path: str):
    """A rendered sheet, confined to the Studio's data directory."""
    p = engine.sheet_path(path)
    if not p:
        return PlainTextResponse("not a sheet", status_code=404)
    return FileResponse(p, media_type="image/png")


@router.get("/module")
def module(project: str, engine_kind: str = "", file: str = ""):
    """The project's own engine build, so the window renders with what the game renders with.

    `file` fetches a sibling of a split package — three.js since r163 ships `three.module.js`
    plus `three.core.js`. The text comes back with its relative imports rewritten to point at
    this same endpoint, because a bare `./three.core.js` would otherwise resolve against
    `/api/engine/` and 404.
    """
    got = engine.module_source(project, engine_kind, file)
    if not got:
        return PlainTextResponse(
            "no three.js or PlayCanvas build found for this project", status_code=404)
    text, media = got
    return PlainTextResponse(text, media_type=media)
