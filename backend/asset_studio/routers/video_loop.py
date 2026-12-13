"""Video Loop over HTTP. Every route is sync (file and process work), so FastAPI runs it in the
threadpool and never on the event loop. The loop itself runs in its own thread."""
from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .. import video_loop as vl
from ..config import settings


def _remember(root: str) -> None:
    """Keep the film in the tab's list (newest first, 12 at most) once it is a real film folder."""
    try:
        r = str(Path(root).resolve())
        if not (Path(r) / "loop.json").exists():
            return
        cur = list(settings.get("videoloop_films") or [])
        if cur and str(cur[0]).lower() == r.lower():
            return                       # already first: no write (the tab polls this every few seconds)
        films = [f for f in cur if str(f).lower() != r.lower()]
        settings.update({"videoloop_films": [r] + films[:11]})
    except Exception:
        pass


_seeded = False


def _seed() -> None:
    """Films made before the list existed (the demo and showcase runs of 2026-11-23). Once, on the
    first call with the feature on - not at import, which wrote the settings with the feature off."""
    global _seeded
    if _seeded:
        return
    _seeded = True
    for _d in ("VIDEO LOOP SHOWCASE", "VIDEO LOOP DEMO 3"):
        _p = Path.home() / "Downloads" / _d
        if (_p / "loop.json").exists() and str(_p) not in (settings.get("videoloop_films") or []):
            _remember(str(_p))


def _on() -> None:
    """Settings -> Plugins -> Video Loop. Off = the whole API is gone, not only the tab: no film
    is read, no loop can start, no critic is spawned."""
    from .. import plugins
    if not plugins.enabled("videoloop"):
        raise HTTPException(404, "Video Loop is turned off in Settings -> Plugins")
    _seed()


router = APIRouter(prefix="/api/videoloop", tags=["videoloop"], dependencies=[Depends(_on)])


class FilmBody(BaseModel):
    root: str


class ShotBody(BaseModel):
    root: str
    shot: str


class RunBody(BaseModel):
    root: str
    shots: list[str] = []


@router.get("/status")
def status(root: str = Query(...)):
    r = vl.status(root)
    if r.get("ok"):
        _remember(root)
    return r


@router.get("/films")
def films():
    """The films this Studio has opened, newest first, that still exist."""
    out = []
    for f in settings.get("videoloop_films") or []:
        p = Path(f)
        if (p / "loop.json").exists():
            st = vl.status(str(p))
            out.append({"root": str(p), "name": st.get("name") or p.name, "shots": len(st.get("shots") or []),
                        "passed": sum(1 for s in st.get("shots") or [] if s["status"] in ("passed", "approved"))})
    return {"films": out}


@router.post("/demo")
def demo(body: FilmBody):
    r = vl.make_demo(body.root)
    _remember(body.root)
    return r


@router.post("/install")
def install(body: FilmBody):
    return vl.install_guard(body.root)


@router.post("/run")
def run(body: RunBody):
    return vl.start(body.root, body.shots or None)


@router.post("/stop")
def stop(body: FilmBody):
    return vl.stop_run(body.root)


@router.post("/approve")
def approve(body: ShotBody):
    return vl.approve(body.root, body.shot)


class SendBackBody(BaseModel):
    root: str
    shot: str
    note: str


@router.post("/send-back")
def send_back(body: SendBackBody):
    """The client sends a delivered shot back with a note; the loop runs it again until all critics pass."""
    return vl.send_back(body.root, body.shot, body.note)


@router.post("/next")
def next_version(body: ShotBody):
    return vl.new_version_from_approved(body.root, body.shot)


@router.get("/sheet")
def sheet(path: str = Query(...)):
    """A contact sheet the loop made - only from inside a film's .loop/sheets folder."""
    p = Path(path).resolve()
    if p.suffix.lower() != ".png" or p.parent.name != "sheets" or p.parent.parent.name != ".loop" or not p.exists():
        raise HTTPException(404, "not a contact sheet")
    return FileResponse(str(p), media_type="image/png")
