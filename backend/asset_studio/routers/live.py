"""The live game, over HTTP.

Same contract as /api/graphify/query and /api/web/fetch: one curl, a compact JSON answer, nothing
to install in the project. An agent does not need to know that a headless Chrome is involved,
only that it can ask the running game a question and get a real value back.

`eval` is the whole feature and the rest are shortcuts. `scene`, `find`, `perf` and `console`
exist because writing that traversal by hand is where an agent burns three round trips and still
gets a circular-structure error.
"""
from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from .. import live

router = APIRouter(prefix="/api/live", tags=["live"])


@router.get("/status")
def status():
    return live.status()


class OpenBody(BaseModel):
    project: str
    url: str = ""
    device: str = ""          # desktop | phone | tablet
    width: int = 0
    height: int = 0
    reload: bool = False
    start_dev: bool = True
    wait_ms: int = 1500


@router.post("/open")
def open_(body: OpenBody):
    """Put the game in a tab and keep it there. Prefers the project's dev server, so edits show."""
    return live.open_(body.project, body.url, body.device, body.width, body.height,
                      body.reload, body.start_dev, body.wait_ms)


class EvalBody(BaseModel):
    project: str
    js: str
    depth: int = 6


@router.post("/eval")
def evaluate(body: EvalBody):
    """Run it in the live game and bring the value back — including what the value is made of."""
    return live.evaluate(body.project, body.js, body.depth)


@router.get("/scene")
def scene(project: str, depth: int = 3, wide: int = 40, root: str = "", index: int = 0):
    return live.scene(project, depth, wide, root, index)


@router.get("/find")
def find(project: str, q: str, limit: int = 25):
    return live.find(project, q, limit)


@router.get("/console")
def console(project: str, level: str = "all", drain: bool = True):
    return live.console(project, level, drain)


@router.get("/perf")
def perf(project: str, ms: int = 1500):
    return live.perf(project, ms)


class InputBody(BaseModel):
    project: str
    events: list


@router.post("/input")
def send_input(body: InputBody):
    return live.send_input(body.project, body.events)


class ShotBody(BaseModel):
    project: str
    path: str = ""
    full: bool = False


@router.post("/shot")
def shot(body: ShotBody):
    return live.shot(body.project, body.path, body.full)


class ForgeBody(BaseModel):
    project: str
    js: str
    views: list = ["3q"]      # 3q front back side left top bottom low hero back3q
    width: int = 640
    height: int = 480
    background: str = "#1a1e26"
    ground: bool = False
    engine: str = ""          # "" = whichever the page already loaded
    clear: bool = True
    margin: float = 1.35
    label: str = ""
    quality: str = ""
    sky: bool = False
    # A procedural asset IS its parameters: render the neighbours side by side and the choice is
    # compared instead of guessed. Each entry lands in `params` for that run.
    variants: list = []
    # N steps around the subject, one framing. Judges form, which four fixed angles do not.
    turntable: int = 0
    # "silhouette" | "wireframe" | "normals". Silhouette is the readability test a game asset
    # lives or dies by; wireframe shows the topology a triangle count only hints at.
    passes: list = []
    # The target image. Sent ONCE per project and remembered, so every later sheet carries it as
    # the first panel — checking a render against a picture read twenty tool calls ago is checking
    # it against a memory.
    ref: str = ""
    # Part or material names to frame the camera on, instead of the whole subject. Every ordinary
    # view fits the entire asset, which prices small features down to a few pixels and out of the
    # review entirely; `findings` names the ones that happened to.
    focus: list = []
    # The shelves in the Engine window: what the asset depicts (character, creature, building, prop,
    # vehicle, environment, weapon, ui, effect) and any other words worth finding it by later.
    tags: list = []
    category: str = ""
    # Numbers and no picture. Everything the sheet cannot say - what is too small to have been
    # judged, what the asset stands on, how many surfaces it is built from, and whether it matches
    # the reference - for a few hundred tokens instead of a few thousand. Measure after every
    # edit; spend a look only when the numbers stop moving.
    numbers: bool = False
    # Move what the code built, without rebuilding it and without writing anything:
    #   [{"target":"wing","rotate":[0,-20,0]}, {"target":"head","move":[0,0.1,0]},
    #    {"target":"tail","scale":1.2}, {"target":"backSpike","visible":false}]
    # The answer echoes the transform each target ended up with, to be written into the builder.
    edits: list = []


@router.post("/forge")
def forge(body: ForgeBody):
    """Run code that makes an asset, in a lit studio, and get a picture of it back.

    The point is the loop, not the endpoint: write, look, change, look. It builds with the
    project's own engine and `import()` works, so an agent can preview the game's real asset
    functions instead of a copy.
    """
    return live.forge(body.project, body.js, body.views, body.width, body.height,
                      body.background, body.ground, body.engine, body.clear, body.margin,
                      body.label, body.quality, body.sky,
                      body.variants, body.turntable, body.passes, body.ref, body.focus,
                      body.tags, body.category, body.numbers, body.edits)


class LookBody(BaseModel):
    project: str
    # Any set of angles: presets, or `az=..,el=..,zoom=..`. With none given the camera stays where
    # it is and `orbit` / `zoom` move it from there.
    views: list = []
    # [dAz, dEl] in degrees, ADDED to wherever the camera is now. "A bit further round" needs no
    # arithmetic and no memory of which preset the last call used.
    orbit: list = []
    zoom: float = 0.0
    focus: list = []
    turntable: int = 0
    passes: list = []
    # Move parts before shooting, exactly as `forge` does. Nothing is written to the file.
    edits: list = []
    margin: float = 0.0
    quality: str = ""
    label: str = ""
    ref: str = ""
    numbers: bool = False
    tags: list = []
    category: str = ""


@router.post("/look")
def look(body: LookBody):
    """Photograph what is already built, from anywhere, without building it again.

    `forge` clears and re-runs on every call, so a second angle used to cost a second build. This
    reuses the scene the page is already holding: front, side, back, three-quarter and a close-up
    of one part, in about the time one build takes.
    """
    return live.look(body.project, body.views, body.orbit, body.zoom, body.focus, body.edits,
                     body.turntable, body.passes, body.margin, body.quality, body.label,
                     body.ref, body.numbers, body.tags, body.category)


class PicturesBody(BaseModel):
    project: str = ""
    limit: int = 40
    size: int = 384


@router.post("/pictures")
def pictures(body: PicturesBody):
    """Draw and keep a picture for every recorded run that has code but no sheet.

    The cheap half of the loop measures without spending a sheet, which is why it exists — but it
    left a run in the history with nothing to show. The code was always kept, so the picture can
    be taken afterwards.
    """
    return live.pictures(body.project, body.limit, body.size)


@router.get("/bench")
def bench(project: str = ""):
    """What the forge page is holding right now: the code, a signature for it, and the camera.

    This is what a window follows to watch an agent work. It describes a live browser, so it is
    never read from disk and `open` says whether the tab is still there.
    """
    return live.bench(project)


class AimBody(BaseModel):
    project: str
    js: str
    # How many azimuths to try, and at which elevations. The default sweep is 36 angles, which is
    # about seven seconds and costs no image tokens at all.
    steps: int = 12
    els: list = []
    # Score exactly these angles instead of sweeping. This is how a coarse sweep is refined.
    views: list = []
    ref: str = ""
    width: int = 420
    height: int = 420
    engine: str = ""


@router.post("/aim")
def aim(body: AimBody):
    """Find the camera angle whose silhouette matches the reference best.

    A camera angle is a search, and a search is work for a machine. This renders the subject's
    silhouette from every angle in the sweep, scores each against the reference picture, and
    answers with the winner as a number. No image comes back, so nothing is charged for looking.
    """
    return live.aim(body.project, body.js, body.steps, body.els, body.views, body.ref,
                    body.width, body.height, body.engine)


class ForgeClearBody(BaseModel):
    project: str
    dispose: bool = False


@router.post("/forge/clear")
def forge_clear(body: ForgeClearBody):
    return live.forge_clear(body.project, body.dispose)


class CloseBody(BaseModel):
    project: str = ""


@router.post("/close")
def close(body: CloseBody):
    return live.close(body.project)
