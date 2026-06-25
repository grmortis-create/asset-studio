"""System telemetry + app info + restart/version (for in-app updates)."""
from __future__ import annotations

import hashlib
import os
import sys
import threading
import time

from fastapi import APIRouter

from .. import __version__, keychain
from ..config import FRONTEND_DIST, settings
from ..providers.registry import LOAD_ERRORS
from ..system_stats import collect

router = APIRouter(prefix="/api/system", tags=["system"])


@router.get("/stats")
def stats():
    return collect()


@router.get("/version")
def version():
    """A build id that changes whenever the served UI is rebuilt, so the frontend
    can detect 'an update landed' and offer to reload without a manual restart."""
    build = ""
    try:
        build = hashlib.md5((FRONTEND_DIST / "index.html").read_bytes()).hexdigest()[:12]
    except Exception:
        pass
    return {"version": __version__, "build": build}


@router.post("/restart")
def restart():
    """Re-exec the backend so new code/dependencies take effect (one-click restart)."""
    def _do():
        time.sleep(0.4)  # let this response flush first
        os.execv(sys.executable, [sys.executable, "-m", "asset_studio.main"])
    threading.Thread(target=_do, daemon=True).start()
    return {"ok": True, "restarting": True}


@router.get("/info")
def info():
    return {
        "version": __version__,
        "keychain_backend": keychain.backend_name(),
        "data_dir": str(settings.path.parent),
        "provider_load_errors": LOAD_ERRORS,
        "host": settings.get("host"),
        "port": settings.get("port"),
    }


@router.get("/gpu")
def gpu_status():
    """Live VRAM usage + how long until idle models are auto-released."""
    from .. import gpu_memory
    return gpu_memory.vram_status()


@router.post("/free-gpu")
def free_gpu():
    """Drop cached GPU models now and empty the CUDA allocator (manual reclaim)."""
    from .. import gpu_memory
    return gpu_memory.free_now("manual", force=True)
