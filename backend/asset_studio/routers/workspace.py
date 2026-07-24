"""Workspace explorer/editor endpoints — VSCode-style file access for projects."""
from __future__ import annotations

import mimetypes
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .. import workspace

router = APIRouter(prefix="/api/workspace", tags=["workspace"])


def _guard(fn, *a, **k):
    try:
        return fn(*a, **k)
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except FileNotFoundError as e:
        raise HTTPException(404, str(e))
    except FileExistsError as e:
        raise HTTPException(409, str(e))
    except (IsADirectoryError, NotADirectoryError, ValueError) as e:
        raise HTTPException(400, str(e))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, str(e))


@router.get("/roots")
def roots():
    return workspace.roots()


@router.get("/tree")
def tree(path: str = Query(...)):
    return _guard(workspace.list_dir, path)


@router.get("/file")
def file(path: str = Query(...)):
    return _guard(workspace.read_file, path)


@router.get("/stat")
def stat(path: str = Query(...)):
    return _guard(workspace.stat_file, path)


@router.get("/changes")
def changes(root: str = Query(""), since: int = 0):
    """Live filesystem change-feed for the explorer: ensures we're watching `root`
    and returns the global version + paths changed since the client's last version."""
    from .. import fswatch
    if root and workspace._within(Path(root), workspace._browse_roots()):
        fswatch.ensure_watching(str(Path(root).resolve()))
    return fswatch.changes_since(since)


@router.get("/search")
def search(root: str = Query(...), q: str = Query("", alias="q"), limit: int = 40):
    return _guard(workspace.search, root, q, limit)


@router.get("/raw")
def raw(path: str = Query(...)):
    rp = _guard(workspace._check_browse, path)
    mt = mimetypes.guess_type(rp.name)[0] or "application/octet-stream"
    return FileResponse(rp, media_type=mt)


class WriteBody(BaseModel):
    path: str
    text: str = ""


@router.put("/file")
def write(body: WriteBody):
    return _guard(workspace.write_file, body.path, body.text)


class PathBody(BaseModel):
    path: str


@router.post("/mkdir")
def mkdir(body: PathBody):
    return _guard(workspace.mkdir, body.path)


@router.post("/newfile")
def newfile(body: PathBody):
    return _guard(workspace.write_file, body.path, "")


@router.post("/delete")
def delete(body: PathBody):
    return _guard(workspace.delete, body.path)


class RenameBody(BaseModel):
    path: str
    name: str


@router.post("/rename")
def rename(body: RenameBody):
    return _guard(workspace.rename, body.path, body.name)


@router.post("/rename-root")
def rename_root(body: RenameBody):
    """Rename a PROJECT folder + migrate its Claude Code transcripts so the conversation
    context survives the rename (a bare rename would orphan ~/.claude/projects/<slug>)."""
    return _guard(workspace.rename_root, body.path, body.name)


class DestBody(BaseModel):
    path: str
    dest_dir: str


@router.post("/move")
def move(body: DestBody):
    return _guard(workspace.move, body.path, body.dest_dir)


@router.post("/copy")
def copy(body: DestBody):
    return _guard(workspace.copy, body.path, body.dest_dir)


@router.post("/reveal")
def reveal(body: PathBody):
    return _guard(workspace.reveal, body.path)


@router.post("/run")
def run(body: PathBody):
    """Launch a file the right way for its type (html→serve+open, scripts→console, exe/bat→run)."""
    return _guard(workspace.run, body.path)


@router.post("/open")
def open_file(body: PathBody):
    """Open a chat-referenced file in the OS default app (image viewer, etc.) — works out-of-project."""
    return _guard(workspace.open_file, body.path)


class ImportBody(BaseModel):
    src: str
    dest_dir: str


@router.post("/import")
def import_external(body: ImportBody):
    return _guard(workspace.import_external, body.src, body.dest_dir)


@router.post("/upload-file")
async def upload_file(dest_dir: str = Form(...), file: UploadFile = File(...)):
    data = await file.read()
    return _guard(workspace.upload_file, dest_dir, file.filename or "file", data)


class NewProjectBody(BaseModel):
    parent: str
    name: str


@router.post("/new-project")
def new_project(body: NewProjectBody):
    return _guard(workspace.new_project, body.parent, body.name)


@router.post("/add-root")
def add_root(body: PathBody):
    """Open an existing folder in the workspace."""
    return _guard(workspace.add_root, body.path)


@router.post("/remove-root")
def remove_root(body: PathBody):
    return _guard(workspace.remove_root, body.path)


@router.post("/upload-image")
async def upload_image(project_path: str = Form(...), file: UploadFile = File(...)):
    data = await file.read()
    ext = Path(file.filename or "paste.png").suffix or ".png"
    return _guard(workspace.save_upload, project_path, data, ext)
