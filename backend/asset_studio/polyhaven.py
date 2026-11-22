"""Poly Haven's free models in the Studio engine: 521 props, furniture, plants, rocks, tools... (CC0).

The second source the Blender MCP pulls from, used here without Blender: Poly Haven's own API lists the
models, and one is downloaded only when it is asked for, at the texture size asked for (1k by default:
a game's prop, not a film's), then packed into ONE .glb with gltf-transform so it copies into a project
as one file. Downloads are kept in data/polyhaven/, so a second request is instant.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

from .config import DATA_DIR

DIR = DATA_DIR / "polyhaven"
API = "https://api.polyhaven.com"
UA = {"User-Agent": "AssetStudio/1.0 (+local game tools)"}
_index: dict = {"at": 0.0, "data": {}}
_lock = threading.Lock()


def _get(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def _models() -> dict:
    with _lock:
        if _index["data"] and time.time() - _index["at"] < 24 * 3600:
            return _index["data"]
    cache = DIR / "_index.json"
    try:
        data = json.loads(_get(API + "/assets?t=models"))
        DIR.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(data), encoding="utf-8")
    except Exception:                                            # noqa: BLE001
        try:
            data = json.loads(cache.read_text(encoding="utf-8"))  # offline: the last list
        except (OSError, ValueError):
            data = {}
    with _lock:
        _index.update(at=time.time(), data=data)
    return data


def search(q: str = "", category: str = "", limit: int = 40) -> dict:
    data = _models()
    if not data:
        return {"ok": False, "error": "Poly Haven did not answer, and there is no saved list yet"}
    words = [w for w in q.lower().split() if w]
    rows = []
    for aid, a in data.items():
        cats = [c.lower() for c in a.get("categories") or []]
        text = " ".join([aid, a.get("name", "")] + cats + [t.lower() for t in a.get("tags") or []]).lower()
        if category and category.lower() not in cats:
            continue
        if words and not all(w in text for w in words):
            continue
        rows.append({"id": aid, "name": a.get("name", aid), "categories": a.get("categories") or [],
                     "triangles": a.get("polycount"), "downloaded": (DIR / aid).is_dir()})
    rows.sort(key=lambda r: (not r["downloaded"], r["name"].lower()))
    return {"ok": True, "total": len(rows), "models": rows[:max(1, min(int(limit), 200))],
            "license": "CC0 - Public Domain", "source": "polyhaven.com"}


def fetch(aid: str, res: str = "1k") -> dict:
    """Download one model's glTF and its textures, pack them into one GLB, and answer with its path."""
    res = res if res in ("1k", "2k", "4k", "8k") else "1k"
    if not aid or "/" in aid or "\\" in aid or ".." in aid:
        return {"ok": False, "error": "a Poly Haven id, for example Barrel_01"}
    out = DIR / aid
    glb = out / ("%s_%s.glb" % (aid, res))
    if glb.is_file():
        return {"ok": True, "id": aid, "path": str(glb), "cached": True, "license": "CC0 - Public Domain"}
    try:
        files = json.loads(_get("%s/files/%s" % (API, aid)))
        entry = ((files.get("gltf") or {}).get(res) or {}).get("gltf")
        if not entry:
            return {"ok": False, "error": "no glTF at %s for %s; sizes: %s" % (res, aid, list((files.get("gltf") or {}).keys()))}
        info = json.loads(_get("%s/info/%s" % (API, aid)))
        tmp = out.with_name(aid + ".part")
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True)
        main = tmp / Path(entry["url"]).name
        main.write_bytes(_get(entry["url"]))
        for rel, f in (entry.get("include") or {}).items():
            p = (tmp / rel).resolve()
            if tmp.resolve() not in p.parents:
                continue                                         # a path that leaves the folder: refused
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(_get(f["url"], timeout=120))
        packed = tmp / glb.name
        cmd = ["gltf-transform", "copy", str(main), str(packed)]
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0  # type: ignore[attr-defined]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=300, shell=(os.name == "nt"), creationflags=flags)
        meta = {"id": aid, "name": info.get("name"), "categories": info.get("categories"),
                "authors": list((info.get("authors") or {}).keys()), "triangles": info.get("polycount"),
                "dimensions_mm": info.get("dimensions"), "license": "CC0 - Public Domain",
                "source": "https://polyhaven.com/a/%s" % aid}
        (tmp / "info.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
        if os.path.exists(out):
            shutil.rmtree(out, ignore_errors=True)
        os.replace(tmp, out)
        if r.returncode != 0 or not glb.is_file():
            # gltf-transform missing or failed: the .gltf with its textures still works, as a folder
            return {"ok": True, "id": aid, "path": str(out / main.name), "packed": False,
                    "note": "kept as .gltf + textures (gltf-transform: %s)" % (r.stderr or r.stdout)[-200:], **meta}
        return {"ok": True, "id": aid, "path": str(glb), "packed": True, **meta}
    except Exception as ex:                                      # noqa: BLE001
        return {"ok": False, "error": "%s: %s" % (aid, str(ex)[:300])}
