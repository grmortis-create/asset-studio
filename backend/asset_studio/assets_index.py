"""What a project already HAS — so the Engine window shows a game's dinos and brainrots, not only
what the forge made this week.

Four kinds of thing are found, all read-only and all cheap:

    code    an exported function or class that builds something visual (buildDino, makeCrate,
            class Actors): its name says so, or its body touches meshes, geometry, materials,
            entities or textures.
    spec    one entry of an exported table of specs — SPECIES, ENEMIES, PROPS — where every
            entry has a name or an id and the first carries a visual field (color, scale, model,
            sprite…). This is where a game keeps its fifteen dinos; the builder is one function.
    model   a .glb / .gltf / .fbx / .obj / .stl / .ply file.
    image   a .png / .jpg / .webp / .svg / .gif file, outside screenshot folders.

Every item gets the same `subject` shelf the history uses (engine_tags), guessed from its own
name, its table's name and the folder it sits in. Build outputs, backups, node_modules, review
shots and the like are skipped, so a game with a deploy/ copy is listed once. Cached per project
for a short while; the window polls.
"""
from __future__ import annotations

import os
import re
import threading
import time
from pathlib import Path
from typing import Optional

from . import engine_tags

SKIP_DIRS = {"node_modules", ".git", "dist", "build", "out", "deploy", ".next", ".vite", ".cache", "coverage",
             "vendor", "third_party", "graphify-out", ".studio-uploads", "__pycache__", ".venv", "venv",
             "review", "reviews", "shots", "screenshots", "playershots", "tests", "test", "__tests__", "tools",
             "research", "reference", "references", "docs", "doc", "kiln", "meshy-out", "backup", "backups",
             "bak", "old", "tmp", "temp", "logs", "log", "insp", "_gate", "motion-src", "dont look here"}
SKIP_PREFIX = ("backup", "review", "shots", "old_", "old-", ".")
SKIP_SUFFIX = ("-legacy", "_legacy", "-old", "_old", "-bak", "_bak", "-backup", "_backup")
MODEL_EXT = {".glb", ".gltf", ".fbx", ".obj", ".stl", ".ply", ".vox"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif"}
CODE_EXT = {".js", ".mjs", ".ts", ".tsx", ".jsx"}
MAX_FILES = 6000
MAX_DEPTH = 7
MAX_CODE_BYTES = 400_000
MAX_ITEMS = 1500
_TTL = 20.0

_FN = re.compile(r"^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(", re.M)
_ARROW = re.compile(r"^export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]{0,80})?=\s*(?:async\s*)?\(?[^=\n]{0,120}?\)?\s*=>", re.M)
_CLS = re.compile(r"^export\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)", re.M)
_TABLE = re.compile(r"^export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::\s*[\w$<>\[\]. ,|]+?)?\s*=\s*\[", re.M)
_VISUAL = re.compile(r"THREE\.|\bnew\s+(?:Mesh|Group|Sprite|Points|Line|InstancedMesh|SkinnedMesh)\s*\(|BufferGeometry|Geometry\s*\("
                     r"|Material\s*\(|pc\.Entity|new\s+Entity\s*\(|addComponent\(\s*['\"](?:render|model|sprite|element|particlesystem)"
                     r"|createMesh|CanvasTexture|Texture\s*\(|StandardMaterial")
_MATERIAL_ONLY = re.compile(r"Material\s*\(")
_MESHY = re.compile(r"\bnew\s+(?:THREE\.)?(?:Mesh|Group|Sprite|InstancedMesh|SkinnedMesh)\s*\(|pc\.Entity|new\s+Entity\s*\(|addComponent\(|createMesh")
_BUILDER_PREFIX = re.compile(r"^(?:build|create|make|spawn|gen|generate|construct|assemble|forge|model|mesh)[A-Z_]")
_BUILDER_SUFFIX = re.compile(r"(?:Mesh|Model|Geometry|Factory|Asset|Character|Creature|Enemy|Monster|Prop|Dino|Brainrot|Actor|Actors|"
                             r"Vehicle|Weapon|Building|Tree|Rock|World|Level|Terrain|Fx|Effects?)$")
_NOT_BUILDER = re.compile(r"^(?:preload|load|dispose|update|tick|animate|render|init|setup|main|start|stop|resize|handle|on[A-Z]|"
                          r"use[A-Z]|get[A-Z]|set[A-Z]|is[A-Z]|has[A-Z]|to[A-Z]|from[A-Z]|parse|format|fmt|save|persist|compute|"
                          r"draw(?:Cards?)$|clamp|lerp|rand|random|noise|ease|mix|apply|register|connect|attach|detach)")
_ENTRY_KEY = re.compile(r"\b(?:id|key|kind|type|slug)\s*:\s*['\"]([^'\"]{1,60})['\"]")
_ENTRY_NAME = re.compile(r"\bname\s*:\s*['\"]([^'\"]{1,80})['\"]")
# A field that says the entry has a SHAPE. `color`, `icon` and `desc` alone do not: an upgrade card
# has those too, and an upgrade card is not an asset.
_ENTRY_VISUAL = re.compile(r"\b(?:body|accent|belly|scale|model|mesh|glb|gltf|sprite|texture|geometry|parts|"
                           r"size|bw|bh|bd|head|legs|arms|radius|height|width|shape|palette|material|mat|handle|trim|sig|"
                           r"skin|fur|eyes|limbs|wings|tail)\s*:")

_lock = threading.Lock()
_cache: dict[str, tuple[float, dict]] = {}


def _skip_dir(name: str) -> bool:
    low = name.lower()
    if low in SKIP_DIRS or low.startswith(SKIP_PREFIX) or low.endswith(SKIP_SUFFIX):
        return True
    return False


def _engine_of(text: str) -> str:
    if re.search(r"\bTHREE\b|from\s+['\"]three|import\s*\(\s*['\"]three", text):
        return "three"
    if re.search(r"\bpc\.|from\s+['\"]playcanvas|import\s*\(\s*['\"]playcanvas", text):
        return "playcanvas"
    return ""


def _span_after(text: str, start: int, limit: int = 30_000) -> str:
    """The body that follows an export, up to the next top-level export or the cap."""
    nxt = text.find("\nexport ", start)
    end = nxt if nxt != -1 else len(text)
    return text[start:min(end, start + limit)]


def _array_span(text: str, open_idx: int, limit: int = 250_000) -> str:
    """The text of a `[ … ]` array starting at open_idx, by bracket depth; strings are skipped."""
    depth = 0
    i = open_idx
    n = min(len(text), open_idx + limit)
    quote = ""
    while i < n:
        c = text[i]
        if quote:
            if c == "\\":
                i += 2
                continue
            if c == quote:
                quote = ""
        elif c in "'\"`":
            quote = c
        elif c == "[":
            depth += 1
        elif c == "]":
            depth -= 1
            if depth == 0:
                return text[open_idx:i + 1]
        i += 1
    return text[open_idx:n]


def _entries(arr: str) -> list[str]:
    """The top-level `{ … }` objects of an array literal, as text."""
    out: list[str] = []
    depth = 0
    start = -1
    quote = ""
    i = 0
    n = len(arr)
    while i < n:
        c = arr[i]
        if quote:
            if c == "\\":
                i += 2
                continue
            if c == quote:
                quote = ""
        elif c in "'\"`":
            quote = c
        elif c == "{":
            if depth == 0:
                start = i
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0 and start >= 0:
                out.append(arr[start:i + 1])
                start = -1
                if len(out) >= 200:
                    break
        i += 1
    return out


def _subject(name: str, *context: str) -> str:
    """The shelf: the item's own name first, then what surrounds it (its table, file, folder) at a
    third of the weight — so a "creatures" table shelves "Blorbo Fantanto", but "Stone Hammer" is
    a weapon whatever folder it is in."""
    subject, _score = engine_tags.guess_subject(name, context=[c for c in context if c])
    return subject


def _rel(root: Path, p: Path) -> str:
    try:
        return p.relative_to(root).as_posix()
    except ValueError:
        return p.as_posix()


def _scan_code(root: Path, p: Path, text: str, items: list[dict]) -> None:
    rel = _rel(root, p)
    folder = " ".join(Path(rel).parts[:-1])
    stem = p.stem
    eng = _engine_of(text)
    st = p.stat()
    seen: set[str] = set()

    def line_of(idx: int) -> int:
        return text.count("\n", 0, idx) + 1

    # ---- spec tables first, so a builder in the same file is known to have things to build
    for m in _TABLE.finditer(text):
        tname = m.group(1)
        arr = _array_span(text, m.end() - 1)
        ents = _entries(arr)
        if len(ents) < 2:
            continue
        if not _ENTRY_VISUAL.search(ents[0]):
            continue
        keyed = 0
        for k, e in enumerate(ents):
            km = _ENTRY_KEY.search(e)
            nm = _ENTRY_NAME.search(e)
            if not km and not nm:
                continue
            keyed += 1
            key = km.group(1) if km else ""
            name = nm.group(1) if nm else key
            items.append({
                "id": "spec:%s#%s[%s]" % (rel, tname, key or k),
                "type": "spec", "name": name, "file": rel, "path": str(p), "line": line_of(m.start()) + arr.count("\n", 0, arr.find(e)),
                "export": tname, "table": tname, "key": key, "index": k, "engine": eng,
                "subject": _subject(name or key, tname, stem, folder), "tags": [tname.lower()],
                "size": st.st_size, "mtime": st.st_mtime,
            })
            if len(items) >= MAX_ITEMS:
                return
        if keyed < 2:
            # nothing was really named; drop what was added for this table
            items[:] = [it for it in items if not (it["type"] == "spec" and it["file"] == rel and it["table"] == tname)]

    # ---- builders: functions, arrows and classes that make something visual
    for rx, kind in ((_FN, "function"), (_ARROW, "function"), (_CLS, "class")):
        for m in rx.finditer(text):
            name = m.group(1)
            if name in seen or _NOT_BUILDER.match(name):
                continue
            body = _span_after(text, m.end())
            named = bool(_BUILDER_PREFIX.match(name) or _BUILDER_SUFFIX.search(name))
            # A class that wraps a builder from the same file ("class Dino { … buildDino(spec) … }")
            # is an asset too, even when the class body itself never touches a mesh.
            visual = bool(_VISUAL.search(body)) or (kind == "class" and any(b in body for b in seen if b != name))
            if not named and not visual:
                continue
            if kind == "function" and not named and not _MESHY.search(body):
                # touches a material or a texture but never makes a thing: a helper, not an asset
                if _MATERIAL_ONLY.search(body):
                    subj = "material"
                else:
                    continue
            else:
                subj = _subject(name, stem, folder)
                if subj == "other" and _MATERIAL_ONLY.search(body) and not _MESHY.search(body):
                    subj = "material"
            seen.add(name)
            items.append({
                "id": "code:%s#%s" % (rel, name),
                "type": "code", "name": name, "file": rel, "path": str(p), "line": line_of(m.start()),
                "export": name, "table": "", "key": "", "index": -1, "engine": eng,
                "subject": subj, "tags": [kind], "size": st.st_size, "mtime": st.st_mtime,
            })
            if len(items) >= MAX_ITEMS:
                return


def scan(project: str) -> dict:
    root = Path(project)
    items: list[dict] = []
    files_seen = 0
    truncated = False
    if not root.is_dir():
        return {"ok": False, "error": "no such folder", "items": [], "files_seen": 0}
    for dirpath, dirnames, filenames in os.walk(root):
        rel_depth = len(Path(dirpath).relative_to(root).parts)
        dirnames[:] = sorted(d for d in dirnames if not _skip_dir(d)) if rel_depth < MAX_DEPTH else []
        for fn in sorted(filenames):
            files_seen += 1
            if files_seen > MAX_FILES or len(items) >= MAX_ITEMS:
                truncated = True
                break
            p = Path(dirpath) / fn
            ext = p.suffix.lower()
            low = fn.lower()
            try:
                if ext in CODE_EXT:
                    if ".min." in low or low.endswith(".d.ts") or low.endswith(".test.ts") or low.endswith(".test.js") or low.endswith(".spec.ts"):
                        continue
                    if p.stat().st_size > MAX_CODE_BYTES:
                        continue
                    text = p.read_text(encoding="utf-8", errors="replace")
                    _scan_code(root, p, text, items)
                elif ext in MODEL_EXT or ext in IMAGE_EXT:
                    st = p.stat()
                    rel = _rel(root, p)
                    folder = " ".join(Path(rel).parts[:-1])
                    items.append({
                        "id": ("model:" if ext in MODEL_EXT else "image:") + rel,
                        "type": "model" if ext in MODEL_EXT else "image",
                        "name": p.stem, "file": rel, "path": str(p), "line": 0, "export": "", "table": "", "key": "",
                        "index": -1, "engine": "", "subject": _subject(p.stem, folder), "tags": [ext.lstrip(".")],
                        "size": st.st_size, "mtime": st.st_mtime,
                    })
            except OSError:
                continue
        if truncated:
            break
    return {"ok": True, "project": str(root), "items": items, "files_seen": files_seen, "truncated": truncated,
            "scanned": time.time()}


def _cached(project: str, fresh: bool = False) -> dict:
    key = str(Path(project)).lower()
    now = time.time()
    with _lock:
        hit = _cache.get(key)
        if hit and not fresh and now - hit[0] < _TTL:
            return hit[1]
    res = scan(project)
    with _lock:
        _cache[key] = (now, res)
    return res


def rescan(project: str) -> dict:
    return _cached(project, fresh=True)


def list_assets(project: str, type: str = "", subject: str = "", q: str = "", fresh: bool = False) -> dict:
    """The project's assets on shelves, with counts per type and subject over the whole project."""
    res = _cached(project, fresh)
    if not res.get("ok"):
        return res
    rows = list(res["items"])
    needle = str(q or "").strip().lower()
    if needle:
        parts = needle.split()

        def hit(r: dict) -> bool:
            hay = " ".join([r["name"], r["file"], r.get("table", ""), r.get("key", ""), r["subject"], r["type"],
                            " ".join(r.get("tags") or [])]).lower()
            return all(pt in hay for pt in parts)
        rows = [r for r in rows if hit(r)]
    by_type: dict[str, int] = {}
    by_subject: dict[str, int] = {}
    for r in rows:
        by_type[r["type"]] = by_type.get(r["type"], 0) + 1
        by_subject[r["subject"]] = by_subject.get(r["subject"], 0) + 1
    if type and type != "all":
        rows = [r for r in rows if r["type"] == type]
    if subject and subject != "all":
        rows = [r for r in rows if r["subject"] == subject]
    # Specs and code first (they are what a person is usually after), then models, then images;
    # within a kind, by folder and name.
    order = {"spec": 0, "code": 1, "model": 2, "image": 3}
    rows.sort(key=lambda r: (order.get(r["type"], 9), r["file"].lower(), r.get("index", 0), r["name"].lower()))
    return {"ok": True, "project": res["project"], "total": len(rows), "items": rows[:MAX_ITEMS],
            "by_type": by_type, "by_subject": by_subject, "files_seen": res["files_seen"],
            "truncated": res["truncated"], "scanned": res["scanned"]}
