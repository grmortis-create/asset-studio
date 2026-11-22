"""Blender's base models in the Studio engine: bodies, heads, hands, feet, eyes, skulls, a skeleton.

The 25 models of Blender 5.2's Online Essentials (CC0, by the Blender Foundation), exported once per PC
by this PC's own Blender (backend/tools/export_base_meshes.py) into data/base_meshes/ as game-sized
GLB files. They are not in git: 44 MB of binaries that would grow with every export.

WHY. An organic model built from primitives in code is where an agent is weakest, and hands most of
all. Starting from a real hand or body and changing it is far more reliable than building one.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

from .config import DATA_DIR

DIR = DATA_DIR / "base_meshes"
SCRIPT = Path(__file__).resolve().parent.parent / "tools" / "export_base_meshes.py"
_state = {"building": False, "started": 0.0, "error": "", "log": ""}
_lock = threading.Lock()


def _blender() -> str:
    from .cc_session import _blender_exe
    return _blender_exe()


def listing(base_url: str = "http://127.0.0.1:8777") -> dict:
    out: dict = {"ok": True, "folder": str(DIR), "building": _state["building"]}
    if _state["error"]:
        out["last_error"] = _state["error"]
    try:
        models = json.loads((DIR / "index.json").read_text(encoding="utf-8")).get("models") or []
    except (OSError, ValueError):
        models = []
    rows = []
    for m in models:
        f = m.get("file")
        if not f or not (DIR / f).is_file():
            continue
        rows.append(dict(m, path=str(DIR / f), url="%s/api/engine/base-meshes/file/%s" % (base_url, f)))
    out["models"] = rows
    if not rows:
        out["note"] = ("not built on this PC yet: POST /api/engine/base-meshes/build (needs Blender 5.2 with the "
                       "blender-5 skill's helper installed: python skills/blender-5/scripts/install.py)")
    return out


def file_path(name: str) -> Path | None:
    p = (DIR / name).resolve()
    if p.parent != DIR.resolve() or p.suffix.lower() != ".glb" or not p.is_file():
        return None
    return p


def build() -> dict:
    """Export the models with this PC's Blender, in the background. A second call while one runs waits."""
    with _lock:
        if _state["building"]:
            return {"ok": True, "building": True, "note": "already building"}
        exe = _blender()
        if not exe or not Path(exe).is_file():
            return {"ok": False, "error": "Blender was not found on this PC (Settings → tools → blender_path)"}
        _state.update(building=True, started=time.time(), error="", log="")

    def run():
        tmp = DIR.with_name("base_meshes.new")
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True, exist_ok=True)
        try:
            flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0  # type: ignore[attr-defined]
            r = subprocess.run([exe, "-b", "--factory-startup", "-P", str(SCRIPT), "--", str(tmp)],
                               capture_output=True, text=True, encoding="utf-8", errors="replace",
                               timeout=1800, creationflags=flags)
            log = (r.stdout or "") + (r.stderr or "")
            _state["log"] = log[-4000:]
            if not (tmp / "index.json").is_file():
                hint = " (the studio_bl5 helper is missing: run python skills/blender-5/scripts/install.py)" \
                    if "studio_bl5" in log else ""
                _state["error"] = "the export wrote no index%s: %s" % (hint, log[-400:])
                return
            old = DIR.with_name("base_meshes.old")
            shutil.rmtree(old, ignore_errors=True)
            if DIR.exists():
                os.replace(DIR, old)
            os.replace(tmp, DIR)
            shutil.rmtree(old, ignore_errors=True)
        except Exception as ex:                                  # noqa: BLE001
            _state["error"] = str(ex)[:400]
        finally:
            _state["building"] = False

    threading.Thread(target=run, name="base-meshes", daemon=True).start()
    return {"ok": True, "building": True, "note": "exporting with Blender; GET /api/engine/base-meshes shows the result"}
