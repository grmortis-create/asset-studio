"""The engine window's API.

Read-only by design, and that is the point: the window is a viewer over what the agents are
already doing. It never starts a browser, never starts a dev server and never runs a forge. If it
did, opening a panel would quietly cost a gigabyte on a machine that is already running the game,
a build and a model.
"""
from __future__ import annotations

from pathlib import Path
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


@router.get("/games")
def games(project: str, fresh: bool = False):
    """EVERY game inside one workspace, each with its own dev server.

    One workspace here holds three games on three ports. Anything that opens one of their files
    has to know which of the three owns it, because the other two cannot serve it.
    """
    return engine.games(project, fresh)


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
def assets(project: str, type: str = "", subject: str = "", q: str = "", fresh: bool = False,
           root: str = ""):
    """What the project already HAS: builder functions and spec tables in its code, its model
    files and its images — on the same shelves as the history, so a game's dinos are findable
    whether or not the forge ever drew them."""
    from .. import assets_index
    return assets_index.list_assets(project, type, subject, q, fresh, root)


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


class ThumbsBody(BaseModel):
    project: str
    """The asset ids to render, from GET /api/engine/assets. Only code and spec entries need one:
    a model or a picture is already a picture."""
    ids: list = []
    size: int = 288


@router.post("/thumbs")
def thumbs(body: ThumbsBody):
    """Render a picture of each named asset, by calling the project's own builders.

    Batched because opening the project's page is the expensive part — forty in one visit cost
    about what one costs alone — and cached on the source file's mtime, so a builder that changes
    invalidates its own picture and nothing else has to.
    """
    from .. import live
    return live.thumbs(body.project, body.ids, body.size)


@router.get("/loader")
def loader(project: str, name: str = "GLTFLoader.js"):
    """A glTF loader that shares the project's own three.

    Not the project's copy: most of these games never install three as a package — they vendor one
    file — so there are no examples beside it to load. This is the Studio's copy, rewritten to
    import the project's three, which is the only part that has to match.
    """
    got = engine.loader_source(project, name)
    if not got:
        return PlainTextResponse("no such loader", status_code=404)
    text, media = got
    return PlainTextResponse(text, media_type=media)


@router.get("/model")
def model(project: str, file: str = "", path: str = ""):
    """A model file with nothing left in it that needs a decoder.

    A game's models are compressed for the game — Draco geometry, meshopt buffers — and every
    decoder is something the ENGINE has to be configured with at startup. The Studio's viewport is
    not that game's startup, so a compressed model arrives as a WebAssembly error about a magic
    word. Decompressing is a property of the file, so it happens once, here, and every renderer on
    the machine can then open it with nothing at all.
    """
    from .. import glb
    src = glb.resolve(project, file) if file else (Path(path) if path else None)
    if not src or not src.is_file():
        return PlainTextResponse("no such model in this project", status_code=404)
    got = glb.plain(str(src))
    if not got.get("ok"):
        return PlainTextResponse(got.get("error") or "could not decode", status_code=422)
    return FileResponse(got["path"], media_type="model/gltf-binary",
                        headers={"x-studio-decoded": "1" if got.get("decoded") else "0"})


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
