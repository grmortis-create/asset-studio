"""Pre-turn checkpoints for AI edits — Cline-style "see what changed & revert".

Before an agent turn (and on demand) we snapshot the project's text files, so you
can later review exactly what the agent changed and roll any of it back. Snapshots
are bounded (skip noise dirs, per-file & total caps), pruned to the last few per
project, and stored gzipped under ``DATA_DIR/checkpoints/<project_id>/``.

Restore is intentionally non-destructive: it overwrites snapshotted files back to
their captured content but never deletes files the agent created.
"""
from __future__ import annotations

import gzip
import json
import os
import time
from pathlib import Path
from typing import Optional

from .config import DATA_DIR
from . import mission, workspace

CKPT_DIR = (DATA_DIR / "checkpoints").resolve()
CKPT_DIR.mkdir(parents=True, exist_ok=True)

_SKIP = workspace._SKIP_DIRS
_MAX_FILE = 512 * 1024            # per-file cap
_MAX_TOTAL = 30 * 1024 * 1024    # total snapshot cap
_MAX_FILES = 4000
_KEEP = 12                       # checkpoints retained per project
_BIN_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".pdf", ".zip", ".gz",
    ".exe", ".dll", ".so", ".bin", ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4",
    ".mov", ".wasm", ".db", ".sqlite", ".pyc", ".class", ".jar", ".7z", ".rar", ".tar",
}


def _proj_root(project_id: str) -> Optional[Path]:
    # The light index, not the overview: this only needs id -> folder, and the overview costs a
    # full scan of every project when its three-second cache has expired.
    for p in mission.project_index():
        if p.get("id") == project_id and p.get("path"):
            try:
                rp = Path(p["path"]).resolve()
                if rp.exists() and rp.is_dir():
                    return rp
            except Exception:
                return None
    return None


def _snapshot_files(root: Path) -> tuple[dict, bool]:
    files: dict[str, str] = {}
    total = 0
    partial = False
    for cur, dirs, fs in os.walk(root):
        # prune noise dirs and our own checkpoint store
        dirs[:] = [d for d in dirs if d not in _SKIP and not d.startswith(".")
                   and (Path(cur) / d).resolve() != CKPT_DIR]
        for f in fs:
            if Path(f).suffix.lower() in _BIN_EXT:
                continue
            full = Path(cur) / f
            try:
                sz = full.stat().st_size
            except OSError:
                continue
            if sz > _MAX_FILE:
                continue
            if len(files) >= _MAX_FILES or total + sz > _MAX_TOTAL:
                partial = True
                break
            try:
                text = full.read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                continue
            files[str(full.relative_to(root)).replace("\\", "/")] = text
            total += sz
        if partial:
            break
    return files, partial


def _dir(project_id: str) -> Path:
    safe = "".join(c for c in project_id if c.isalnum() or c in "-_. ")
    return CKPT_DIR / (safe or "x")


def _prune(d: Path) -> None:
    for old in sorted(d.glob("*.json.gz"), key=lambda f: f.stat().st_mtime, reverse=True)[_KEEP:]:
        try:
            old.unlink()
        except OSError:
            pass


def create(project_id: str, label: str = "", kind: str = "manual") -> dict:
    root = _proj_root(project_id)
    if not root:
        return {"ok": False, "error": "no project folder for this session"}
    files, partial = _snapshot_files(root)
    ts = time.time()
    cid = str(int(ts * 1000))
    d = _dir(project_id)
    d.mkdir(parents=True, exist_ok=True)
    payload = {"id": cid, "ts": ts, "label": (label or "").strip()[:200], "kind": kind,
               "root": str(root), "partial": partial, "file_count": len(files), "files": files}
    try:
        with gzip.open(d / f"{cid}.json.gz", "wt", encoding="utf-8") as fh:
            json.dump(payload, fh)
    except OSError as e:
        return {"ok": False, "error": str(e)}
    _prune(d)
    return {"ok": True, "id": cid, "file_count": len(files), "partial": partial}


def _load(project_id: str, cid: str) -> Optional[dict]:
    f = _dir(project_id) / f"{os.path.basename(cid)}.json.gz"
    if not f.exists():
        return None
    try:
        with gzip.open(f, "rt", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError):
        return None


def list_checkpoints(project_id: str) -> list[dict]:
    d = _dir(project_id)
    out = []
    if not d.exists():
        return out
    for f in sorted(d.glob("*.json.gz"), key=lambda x: x.stat().st_mtime, reverse=True):
        try:
            with gzip.open(f, "rt", encoding="utf-8") as fh:
                p = json.load(fh)
            out.append({"id": p["id"], "ts": p["ts"], "label": p.get("label", ""),
                        "kind": p.get("kind", ""), "file_count": p.get("file_count", 0),
                        "partial": p.get("partial", False)})
        except Exception:
            continue
    return out


def diff(project_id: str, cid: str) -> dict:
    ck = _load(project_id, cid)
    if not ck:
        return {"ok": False, "error": "checkpoint not found"}
    root = Path(ck["root"])
    cur, _ = _snapshot_files(root)
    old = ck["files"]
    changes = []
    for rel, oldtext in old.items():
        newtext = cur.get(rel)
        if newtext is None:
            changes.append({"path": rel, "status": "deleted", "added": 0,
                            "removed": oldtext.count("\n") + 1, "hunks": []})
        elif newtext != oldtext:
            a, r, hunks = mission._diff_stat(oldtext, newtext, cap=40)
            changes.append({"path": rel, "status": "modified", "added": a, "removed": r, "hunks": hunks})
    for rel, newtext in cur.items():
        if rel not in old:
            changes.append({"path": rel, "status": "added", "added": newtext.count("\n") + 1,
                            "removed": 0, "hunks": []})
    changes.sort(key=lambda c: (c["status"] != "modified", c["path"]))
    return {"ok": True, "id": cid, "ts": ck["ts"], "label": ck.get("label", ""),
            "changed": len(changes), "changes": changes}


def restore(project_id: str, cid: str, only: Optional[list[str]] = None) -> dict:
    ck = _load(project_id, cid)
    if not ck:
        return {"ok": False, "error": "checkpoint not found"}
    root = Path(ck["root"]).resolve()
    if not workspace._within(root, workspace._project_roots()):
        return {"ok": False, "error": "checkpoint root is outside any known project"}
    sel = set(only) if only else None
    restored = []
    for rel, text in ck["files"].items():
        if sel is not None and rel not in sel:
            continue
        dest = (root / rel).resolve()
        if root != dest and root not in dest.parents:   # guard against path escape
            continue
        try:
            try:
                if dest.read_text(encoding="utf-8") == text:
                    continue  # unchanged — skip
            except (OSError, UnicodeDecodeError):
                pass
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(text, encoding="utf-8")
            restored.append(rel)
        except OSError:
            continue
    return {"ok": True, "restored": len(restored), "files": restored}
