"""Asset Studio FastAPI application — REST + WebSocket control plane.

Run:  python -m asset_studio.main      (or)   uvicorn asset_studio.main:app
Serves the built frontend from ``frontend/dist`` when present, so the whole app
is one local origin.
"""
from __future__ import annotations

import asyncio
import contextlib

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from .config import FRONTEND_DIST, settings
from .events import bus
from .jobs.queue import queue
from .models import ProgressEvent, WSEventType
from .routers import agent, catalog, jobs, mission, providers, system
from .routers import auth as auth_router
from .routers import autolearn as autolearn_router
from .routers import chat as chat_router
from .routers import chat_models as models_router
from .routers import plans as plans_router
from .routers import services as services_router
from .routers import settings as settings_router
from .routers import setup as setup_router
from .routers import skills as skills_router
from .routers import uploads as uploads_router
from .routers import voice as voice_router
from .routers import workspace as workspace_router
from .routers import workflows as workflows_router
from .routers import ws
from .system_stats import collect

app = FastAPI(title="Asset Studio", version=__version__)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # local-first single-user; Electron + Vite dev server
    allow_methods=["*"],
    allow_headers=["*"],
)

for r in (system.router, providers.router, jobs.router, catalog.router,
          settings_router.router, agent.router, mission.router,
          services_router.router, setup_router.router, skills_router.router,
          uploads_router.router, workspace_router.router, chat_router.router,
          workflows_router.router, auth_router.router, voice_router.router,
          autolearn_router.router, models_router.router, models_router.bridge,
          plans_router.router, ws.router):
    app.include_router(r)


@app.get("/api/health")
def health():
    return {"ok": True, "version": __version__, "active_jobs": len(queue.active())}


async def _stats_broadcaster():
    """Push live system stats to all WS clients on an interval. collect() shells out to
    nvidia-smi, which can stall for seconds under GPU load — so it MUST run OFF the event
    loop. Calling it inline (as before) blocked every request and made the backend look
    'offline' until a manual restart, exactly under heavy GPU use."""
    loop = asyncio.get_running_loop()
    while True:
        try:
            # Nobody connected (window closed / minimized to tray) → skip entirely: no
            # nvidia-smi shell-out, no publish. ~43k GPU-driver wakeups/day saved while
            # idle, and nothing competing with a running game.
            if bus.subscriber_count() > 0:
                stats = await loop.run_in_executor(None, collect)
                await bus.publish(ProgressEvent(type=WSEventType.stats, data=stats.model_dump()))
        except Exception:
            pass
        await asyncio.sleep(2.0)


async def _availability_warmer():
    """Keep provider availability cached & current (local model servers may come
    up after launch). Runs the parallel checks off the event loop."""
    from .providers import registry

    loop = asyncio.get_running_loop()
    while True:
        try:
            await loop.run_in_executor(None, registry.warm_availability)
        except Exception:
            pass
        # UI open → keep availability snappy; nobody watching → a slow heartbeat is
        # plenty (REST calls still get the cached result on demand).
        await asyncio.sleep(25.0 if bus.subscriber_count() > 0 else 120.0)


@app.on_event("startup")
async def _startup():
    # Reap live claude streams orphaned by a previous backend (crash / hard restart) BEFORE serving:
    # a leftover duplicate on a project doubles its API calls and burns the rate limit (429), which
    # is what broke a workspace after a restart. Off the loop — it scans processes.
    try:
        from . import cc_session
        await asyncio.get_running_loop().run_in_executor(None, cc_session.cleanup_orphans)
    except Exception:
        pass
    # If Graphify is on, make sure it's actually installed (self-contained, off the loop) so the
    # graph is ready to build — covers the fresh-PC case where setup's pipx install silently failed.
    try:
        from .config import settings as _s
        if _s.get("cc_graphify"):
            from . import graphify_index
            await asyncio.get_running_loop().run_in_executor(None, graphify_index.ensure_installed)
    except Exception:
        pass
    # Deliver any /btw side-note stranded by a previous backend (written, never consumed by the
    # hook because this process replaced the one that was running the turn).
    try:
        from . import cc_session as _cc
        _cc.start_btw_sweeper()
    except Exception:
        pass
    # Install the bundled output styles (ASD-STE100) into ~/.claude/output-styles/ if absent, so the
    # chat toggle has something to pick and `/output-style` finds it in a plain terminal too. One
    # small write, and it never overwrites a style the user has edited. Off the loop.
    try:
        from . import output_styles
        await asyncio.get_running_loop().run_in_executor(None, output_styles.ensure_installed)
    except Exception:
        pass
    # Reap any leftover Whisper voice worker orphaned by a previous backend — it holds GPU VRAM.
    try:
        from . import voice
        await asyncio.get_running_loop().run_in_executor(None, voice.reap_orphans)
    except Exception:
        pass
    # Zero-token auto-learn: reap leftover distiller workers, then start the loop. The loop
    # gates itself on the cc_autolearn toggle every tick — OFF costs one settings read per 20s.
    try:
        from . import autolearn
        await asyncio.get_running_loop().run_in_executor(None, autolearn.reap_orphans)
        autolearn.start_loop()
    except Exception:
        pass
    # Sweep stray automation-browser windows (headless:false test scripts) off the main screen.
    # Settings → Plugins can turn this off; the threads also re-read the setting every tick.
    try:
        if settings.get("sweep_browser_windows", True):
            from . import window_sweeper
            window_sweeper.start()
    except Exception:
        pass
    # Keep the code graph current for every project being worked in — not only the one the
    # Workspace tab happens to be showing. Without this, an agent running live in one project
    # while the user reads another leaves the BUSIEST project's graph stale.
    try:
        from . import graph_watch
        graph_watch.start()
    except Exception:
        pass
    await queue.start()
    # mark jobs left 'running'/'queued' by a previous process as failed
    try:
        from . import db

        fixed = db.reconcile_orphans({j.id for j in queue.active()})
        if fixed:
            print(f"[startup] reconciled {fixed} orphaned job(s) from a previous run")
    except Exception:
        pass
    app.state._stats_task = asyncio.create_task(_stats_broadcaster())
    app.state._avail_task = asyncio.create_task(_availability_warmer())


@app.on_event("shutdown")
async def _shutdown():
    for attr in ("_stats_task", "_avail_task"):
        task = getattr(app.state, attr, None)
        if task:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    try:
        from .services import manager
        manager.stop_all_managed()
    except Exception:
        pass
    try:
        from . import cc_session
        cc_session.shutdown_all()  # close live claude stdin pipes so children exit
    except Exception:
        pass
    try:
        from . import voice
        voice.shutdown()  # stop the Whisper worker if it's running
    except Exception:
        pass
    await queue.stop()


# Serve the built SPA with client-side-routing fallback: deep URLs like
# /workspace or /mission return index.html so a refresh stays on that tab.
# Registered last so /api/* and /ws (added above) win.
if FRONTEND_DIST.exists():
    app.mount("/assets", StaticFiles(directory=str(FRONTEND_DIST / "assets")), name="assets")

    # index.html must NEVER be cached, or Electron/the browser keeps loading an OLD bundle after a
    # rebuild (the hashed files under /assets are content-addressed, so those stay cacheable).
    # Without this, freshly built UI (e.g. the Workflows / Ask AI tabs) only showed after a Ctrl+R.
    _NO_CACHE = {"Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache", "Expires": "0"}

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str):
        if full_path.startswith("api") or full_path.startswith("ws"):
            raise HTTPException(404, "not found")
        candidate = FRONTEND_DIST / full_path
        if full_path and full_path != "index.html" and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(FRONTEND_DIST / "index.html", headers=_NO_CACHE)


def main():
    import os
    import uvicorn

    # env overrides let the desktop launcher flip LAN access on/off without editing settings
    host = os.environ.get("ASSET_STUDIO_HOST") or settings.get("host", "127.0.0.1")
    port = int(os.environ.get("ASSET_STUDIO_PORT") or settings.get("port", 8777))
    uvicorn.run("asset_studio.main:app", host=host, port=port, reload=False)


if __name__ == "__main__":
    main()
