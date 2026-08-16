"""Background code knowledge-graph indexing for the Graphify toggle.

When ``cc_graphify`` is on, the Studio keeps each workspace's code graph
(``<workspace>/graphify-out/graph.json``) fresh so Claude can query it (explain /
path / query) instead of grepping. It is **code-only** — pure tree-sitter AST,
so **zero tokens, no API key** — and ``extract()`` caches per file, so a re-run
only re-parses the files that changed (the "only the new code" requirement).

It is fire-and-forget: ``refresh()`` returns instantly and the build runs in a
daemon thread, debounced + rate-limited so it never blocks a send and never
piles up. graphify's own detector skips ``node_modules`` / ``.venv`` / ``data`` /
``dist`` / ``.git``, so pointing it at the workspace root indexes only real source.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Optional

from .config import DATA_DIR

_LOCK = threading.Lock()
_state: dict[str, dict] = {}        # workspace -> {"running": bool, "last": float}
_GPY: Optional[str] = None
# Studio-owned, self-contained graphify install — NO pipx, NO PATH dependency — so the Graphify
# toggle actually works on a fresh PC where setup's pipx install failed. Lives under the data dir.
_VENV_DIR = DATA_DIR / "tools" / "graphify-venv"
_INSTALL: dict = {"installing": False, "done": False, "error": "", "started": 0.0}
_MIN_INTERVAL = 12.0                 # never rebuild one workspace more often than this
_DEBOUNCE = 3.0                      # coalesce a burst of triggers/edits before building
_NF = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

# The whole code-only pipeline as a single script run by the graphifyy interpreter:
# detect -> AST extract (cached) -> build -> cluster -> graph.json + GRAPH_REPORT.md.
_BUILD_SRC = r"""
import sys, re, fnmatch
from pathlib import Path
from graphify.detect import detect
from graphify.extract import collect_files, extract
from graphify.build import build_from_json
from graphify.cluster import cluster, score_all
from graphify.analyze import god_nodes, surprising_connections, suggest_questions
from graphify.report import generate
from graphify.export import to_json

# Keep the graph about the USER'S code, not vendored / minified / built junk. graphify's own
# detect() only skips node_modules/.venv/.git/dist/data, so a checked-in vendor/ folder or an
# 8 MB built bundle can be 90% of the nodes and make the god-nodes meaningless (all pdf.js
# internals). We drop third-party dirs, *.min.js, oversized files, and minified files (huge
# average line length). A workspace .graphifyignore (gitignore-ish globs) can add more.
_SKIP_DIRS = {"vendor", "vendored", "third_party", "third-party", "thirdparty", "external",
              "externals", "bower_components", "jspm_packages", "site-packages", ".next",
              ".nuxt", ".svelte-kit", ".output", "coverage", "minified", "__pycache__",
              # BUILT OUTPUT. A bundle is the same code again with the names destroyed, so it
              # both doubles the graph and poisons it: searching a real symbol returned "P", "N",
              # "I" out of deploy/public/.../brainrots-BfRVxtfb.js instead of the source.
              "dist", "build", "out", "deploy", "_site", "release", "win-unpacked", "target"}
_SKIP_NAME = re.compile(r"\.(min|bundle|chunk|vendor)\.(js|mjs|cjs|css)$"
                        # Vite/Rollup/webpack emit a content hash: brainrots-BfRVxtfb.js
                        r"|-[A-Za-z0-9_-]{8,}\.(js|mjs|cjs|css)$", re.I)

def _load_ignore(root):
    pats = []
    try:
        f = root / ".graphifyignore"
        if f.is_file():
            for ln in f.read_text(encoding="utf-8", errors="ignore").splitlines():
                ln = ln.strip().replace(chr(92), "/").rstrip("/")
                if ln and not ln.startswith("#"):
                    pats.append(ln)
    except OSError:
        pass
    return pats

def _minified(p):
    # minified / generated code has an enormous average line length; sample the head only.
    try:
        with open(p, "rb") as fh:
            chunk = fh.read(262144)
    except OSError:
        return False
    if not chunk:
        return False
    nl = chunk.count(b"\n")
    return nl == 0 or (len(chunk) / (nl + 1)) > 400.0

def _skip(p, root, ignore):
    try:
        rel = p.resolve().relative_to(root)   # only judge segments BELOW the workspace root
    except Exception:
        rel = Path(p.name)
    parts = [seg.lower() for seg in rel.parts]
    if _SKIP_DIRS.intersection(parts):
        return True
    if _SKIP_NAME.search(p.name):
        return True
    if ignore:
        rp = rel.as_posix()
        low = "/" + rp.lower() + "/"
        for pat in ignore:
            if fnmatch.fnmatch(rp, pat) or fnmatch.fnmatch(p.name, pat) or ("/" + pat.lower() + "/") in low:
                return True
    try:
        size = p.stat().st_size
    except OSError:
        return False
    if size > 1500000:                        # a >1.5 MB single source file is a built/bundled artifact
        return True
    if size > 8000 and _minified(p):
        return True
    return False

root = Path(sys.argv[1]).resolve()
out = root / "graphify-out"
out.mkdir(parents=True, exist_ok=True)
det = detect(root)
code = []
for f in det.get("files", {}).get("code", []):
    p = Path(f)
    code.extend(collect_files(p) if p.is_dir() else [p])
ignore = _load_ignore(root)
_found = code
code = [p for p in _found if not _skip(p, root, ignore)]
dropped = len(_found) - len(code)
if not code:
    print("no-code"); raise SystemExit(0)
ast = extract(code, cache_root=root)  # cached: only changed files re-parsed
G = build_from_json({"nodes": ast["nodes"], "edges": ast["edges"], "hyperedges": [],
                     "input_tokens": 0, "output_tokens": 0}, root=str(root), directed=False)
if G.number_of_nodes() == 0:
    print("empty"); raise SystemExit(0)
comm = cluster(G); coh = score_all(G, comm)
gods = god_nodes(G); surp = surprising_connections(G, comm)
labels = {c: "Community " + str(c) for c in comm}
qs = suggest_questions(G, comm, labels)
to_json(G, comm, str(out / "graph.json"), force=True)  # deterministic full rebuild; intentional shrink when we drop vendor/built files (graphify still keeps a dated backup)
rep = generate(G, comm, coh, labels, gods, surp, det, {"input": 0, "output": 0},
               str(root), suggested_questions=qs)
(out / "GRAPH_REPORT.md").write_text(rep, encoding="utf-8")
print("ok", G.number_of_nodes(), "nodes", G.number_of_edges(), "edges", "dropped", dropped, "vendored/built")
"""


# ---------------------------------------------------------------------------
# Querying the graph — the part that was missing
# ---------------------------------------------------------------------------
# The graph is only useful if ASKING it is cheap. graph.json is ~2.4 MB here, which is ~475k
# tokens: reading it costs half a context window, so "read graph.json" was the most expensive
# action available and grep beat it every time. Loading it SERVER-side costs nothing, and the
# answer to a real question ("where is find_entries, what calls it") is a few hundred tokens.
_GRAPH_CACHE: dict[str, Any] = {"key": None, "data": None}


def _graph_path(root: str) -> Path:
    return Path(root) / "graphify-out" / "graph.json"


def _load(root: str) -> Optional[dict]:
    p = _graph_path(root)
    try:
        st = p.stat()
        key = (str(p), st.st_mtime, st.st_size)
    except OSError:
        return None
    if _GRAPH_CACHE["key"] == key:
        return _GRAPH_CACHE["data"]        # type: ignore[return-value]
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    nodes = data.get("nodes") or []
    # networkx node-link format calls edges "links" — reading data["edges"] returns nothing and
    # makes a perfectly good graph look empty.
    links = data.get("links") or data.get("edges") or []
    by_id = {str(n.get("id")): n for n in nodes}
    out_e: dict[str, list] = {}
    in_e: dict[str, list] = {}
    for l in links:
        s, t = str(l.get("source")), str(l.get("target"))
        out_e.setdefault(s, []).append(l)
        in_e.setdefault(t, []).append(l)
    data = {"nodes": nodes, "links": links, "by_id": by_id, "out": out_e, "in": in_e}
    _GRAPH_CACHE["key"], _GRAPH_CACHE["data"] = key, data
    return data


def _brief(n: dict) -> dict:
    """A node in the fewest tokens that still lets you open the code."""
    return {"name": n.get("label") or n.get("id"),
            "at": f"{n.get('source_file', '')}:{str(n.get('source_location', '')).lstrip('L')}".rstrip(":"),
            "id": n.get("id")}


# A project usually holds an older copy of itself. Ranking by name alone made `buildClouds`
# resolve to rot-haul-LEGACY/src/render/world.ts ahead of the live rot-rush file — so the answer
# pointed confidently at code the user abandoned, which is worse than no answer.
_STALE_PATH = ("legacy", "backup", "archive", "deprecated", "old", "vendor", "third_party",
               "node_modules", "dist", "build", "demo", "sample", "prototype", "graybox",
               "wip", "sandbox", "scratch", "attempt", "unused", "copy", "bak")


def _rank(n: dict, root: str, ql: str) -> tuple:
    """Sort key for a match: exactness first, then the LIVE tree over a parked copy, then the
    file most recently worked on."""
    rel = str(n.get("source_file") or "").replace("\\", "/")
    segs = rel.lower().split("/")
    label = str(n.get("label") or "").lower().rstrip("()")
    score = 0
    if label == ql:
        score += 60
    elif label.startswith(ql):
        score += 25
    for s in segs[:-1]:
        if any(w in s for w in _STALE_PATH):
            score -= 45
        if s.startswith("_"):
            score -= 15
    score -= len(segs)                       # shallower slightly preferred
    try:
        mtime = (Path(root) / rel).stat().st_mtime
    except OSError:
        mtime = 0.0
    return (-score, -mtime, len(str(n.get("label") or "")))


def query(root: str, q: str = "", to: str = "", limit: int = 12, path: str = "") -> dict:
    """Answer one question about the code graph, small enough to paste into a prompt.

    ``q`` alone      → where that symbol is, what it uses, what uses it.
    ``q`` + ``to``   → a shortest path between two symbols (how A reaches B).
    ``path``         → restrict to a subtree ("rot-rush/src"), for a repo holding several apps.
    no ``q``         → a map of the codebase: size plus the most connected nodes.
    """
    g = _load(root)
    if g is None:
        # Self-healing: asking a project that has never been indexed STARTS the build instead of
        # just refusing. "Graphify should always work in every project" only holds if the first
        # question triggers it — a workspace the user never opened in the Studio would otherwise
        # answer "no graph" forever. Fire-and-forget; it is debounced and rate-limited.
        started = False
        try:
            from .config import settings
            if settings.get("cc_graphify", True) and Path(root).is_dir():
                started = bool(refresh(root))
        except Exception:
            pass
        return {"ok": False, "building": started,
                "error": ("no graph for this project yet — a build has just been started, try again "
                          "in a minute; grep in the meantime" if started else
                          "no graph yet for this project")}
    nodes, by_id, out_e, in_e = g["nodes"], g["by_id"], g["out"], g["in"]
    if not q:
        deg = sorted(nodes, key=lambda n: len(out_e.get(str(n.get("id")), []))
                     + len(in_e.get(str(n.get("id")), [])), reverse=True)
        files: dict[str, int] = {}
        for n in nodes:
            f = str(n.get("source_file") or "")
            if f:
                files[f] = files.get(f, 0) + 1
        return {"ok": True, "nodes": len(nodes), "links": len(g["links"]),
                "files": len(files),
                "biggest_files": [{"file": f, "symbols": c} for f, c in
                                  sorted(files.items(), key=lambda kv: -kv[1])[:10]],
                "most_connected": [_brief(n) for n in deg[:12]]}

    ql = q.lower().strip()
    hits = [n for n in nodes
            if ql in str(n.get("label", "")).lower() or ql in str(n.get("id", "")).lower()]
    if not hits:                                   # fall back to file-path matching
        hits = [n for n in nodes if ql in str(n.get("source_file", "")).lower()][:limit]
    if path:
        pl = path.replace("\\", "/").lower()
        hits = [n for n in hits if pl in str(n.get("source_file", "")).replace("\\", "/").lower()]
    if not hits:
        return {"ok": True, "q": q, "matches": [],
                # the boundary is worth stating: it is AST-derived, so it holds declarations,
                # not locals inside a function, not CSS classes, not dynamic dispatch
                "hint": "not in the graph — it indexes declared symbols (functions, classes, "
                        "methods, exports), NOT local variables inside a function, CSS classes or "
                        "strings. Grep for those."}
    hits.sort(key=lambda n: _rank(n, root, ql))

    if to:
        tl = to.lower().strip()
        goals = {str(n.get("id")) for n in nodes
                 if tl in str(n.get("label", "")).lower() or tl in str(n.get("id", "")).lower()}
        if not goals:
            return {"ok": True, "q": q, "to": to, "path": [], "hint": f"no node matching {to!r}"}
        from collections import deque
        start = str(hits[0].get("id"))
        prev: dict[str, Optional[str]] = {start: None}
        dq = deque([start])
        found = None
        while dq:
            cur = dq.popleft()
            if cur in goals:
                found = cur
                break
            for l in out_e.get(cur, []) + in_e.get(cur, []):
                for nxt in (str(l.get("target")), str(l.get("source"))):
                    if nxt not in prev:
                        prev[nxt] = cur
                        dq.append(nxt)
        if not found:
            return {"ok": True, "q": q, "to": to, "path": [], "hint": "no connection found"}
        chain, cur = [], found
        while cur is not None:
            chain.append(cur)
            cur = prev[cur]
        chain.reverse()
        return {"ok": True, "q": q, "to": to,
                "path": [_brief(by_id[c]) for c in chain if c in by_id]}

    top = str(hits[0].get("id"))
    uses = [by_id[str(l.get("target"))] for l in out_e.get(top, [])[:limit]
            if str(l.get("target")) in by_id]
    used_by = [by_id[str(l.get("source"))] for l in in_e.get(top, [])[:limit]
               if str(l.get("source")) in by_id]
    same_file = [n for n in nodes
                 if n.get("source_file") == hits[0].get("source_file") and n is not hits[0]][:limit]
    return {"ok": True, "q": q,
            "matches": [_brief(n) for n in hits[:limit]],
            "uses": [_brief(n) for n in uses],
            "used_by": [_brief(n) for n in used_by],
            "same_file": [_brief(n) for n in same_file]}


def _pipx_venvs_dir() -> Optional[Path]:
    """Ask pipx where it keeps its venvs on THIS machine — the location varies by OS / pipx
    version / install method, so a hardcoded path breaks on other PCs."""
    nf = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    for cmd in (["pipx", "environment", "--value", "PIPX_LOCAL_VENVS"],
                ["python", "-m", "pipx", "environment", "--value", "PIPX_LOCAL_VENVS"]):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=20, creationflags=nf)
            p = (r.stdout or "").strip()
            if p and Path(p).exists():
                return Path(p)
        except Exception:
            pass
    return None


def _graphify_python() -> Optional[str]:
    """Locate an interpreter that can ``import graphify`` (the pipx venv). Cached."""
    global _GPY
    if _GPY and Path(_GPY).exists():
        return _GPY
    home = Path.home()
    local = Path(os.environ.get("LOCALAPPDATA", "") or (home / "AppData" / "Local"))
    cands: list[Path] = [
        _VENV_DIR / "Scripts" / "python.exe", _VENV_DIR / "bin" / "python",  # Studio-owned venv first
    ]
    vd = _pipx_venvs_dir()                       # dynamic: wherever pipx actually put it here
    if vd:
        cands += [vd / "graphifyy" / "Scripts" / "python.exe", vd / "graphifyy" / "bin" / "python"]
    cands += [
        home / "pipx" / "venvs" / "graphifyy" / "Scripts" / "python.exe",
        home / ".local" / "pipx" / "venvs" / "graphifyy" / "Scripts" / "python.exe",
        local / "pipx" / "pipx" / "venvs" / "graphifyy" / "Scripts" / "python.exe",
        local / "pipx" / "venvs" / "graphifyy" / "Scripts" / "python.exe",
        home / "pipx" / "venvs" / "graphifyy" / "bin" / "python",
        home / ".local" / "pipx" / "venvs" / "graphifyy" / "bin" / "python",
    ]
    for c in cands:
        try:
            if c.exists():
                _GPY = str(c)
                return _GPY
        except OSError:
            pass
    # last resort: a `graphify` shim on PATH → walk to its pipx venv's python
    g = shutil.which("graphify")
    if g:
        gp = Path(g).resolve()
        for venv_py in (gp.parent / ("python.exe" if os.name == "nt" else "python"),
                        gp.parent.parent / "venvs" / "graphifyy" / "Scripts" / "python.exe",
                        gp.parent.parent / "venvs" / "graphifyy" / "bin" / "python"):
            if venv_py.exists():
                _GPY = str(venv_py)
                return _GPY
    return None


def is_available() -> bool:
    return _graphify_python() is not None


def install_status() -> dict:
    """For the UI / Graphify toggle: is graphify usable, and is a background install running / failed."""
    return {
        "available": is_available(),
        "installing": bool(_INSTALL["installing"]),
        "error": _INSTALL["error"],
        "venv": str(_VENV_DIR),
    }


def ensure_installed(block: bool = False, timeout: float = 900.0) -> bool:
    """Make graphifyy importable by a Studio-controlled interpreter. If it isn't, install it into a
    dedicated venv under the data dir — no pipx, no PATH — so the toggle works on a fresh PC where
    setup couldn't install it. Idempotent; runs in the background by default."""
    if is_available():
        _INSTALL["done"] = True
        return True
    start_new = False
    with _LOCK:
        if not _INSTALL["installing"]:
            _INSTALL.update(installing=True, error="", started=time.time())
            start_new = True
    if start_new:
        t = threading.Thread(target=_do_install, daemon=True)
        t.start()
        if block:
            t.join(timeout=timeout)
    elif block:
        end = time.time() + timeout
        while _INSTALL["installing"] and time.time() < end:
            time.sleep(1.0)
    return is_available()


def _do_install() -> None:
    """Create data/tools/graphify-venv and pip-install graphifyy into it (prefer wheels — the target
    may have no C/C++ compiler). Then wire the /graphify Claude skill from that venv's shim. Any
    failure is recorded in _INSTALL['error'] so the UI can show it instead of silently doing nothing."""
    global _GPY
    try:
        py = _VENV_DIR / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if not py.exists():
            _VENV_DIR.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run([sys.executable, "-m", "venv", str(_VENV_DIR)],
                           timeout=180, creationflags=_NF, capture_output=True)
        if not py.exists():
            raise RuntimeError("could not create the graphify venv")
        subprocess.run([str(py), "-m", "pip", "install", "--upgrade", "--quiet", "pip"],
                       timeout=180, creationflags=_NF, capture_output=True)
        r = subprocess.run([str(py), "-m", "pip", "install", "--prefer-binary", "--quiet", "graphifyy"],
                           timeout=900, creationflags=_NF, capture_output=True, text=True)
        chk = subprocess.run([str(py), "-c", "import graphify"], timeout=60,
                             creationflags=_NF, capture_output=True, text=True)
        if chk.returncode != 0:
            raise RuntimeError((r.stderr or chk.stderr or "").strip()[:400] or "graphify install failed")
        _GPY = str(py)
        shim = _VENV_DIR / ("Scripts/graphify.exe" if os.name == "nt" else "bin/graphify")
        if shim.exists():   # best-effort: wire the /graphify skill; never blocks success
            try:
                subprocess.run([str(shim), "install", "--platform", "claude"],
                               timeout=120, creationflags=_NF, capture_output=True)
            except Exception:
                pass
        _INSTALL.update(done=True, error="")
    except Exception as e:
        _INSTALL["error"] = str(e)[:400] or "graphify install failed"
    finally:
        _INSTALL["installing"] = False


def _run(ws: str) -> None:
    try:
        time.sleep(_DEBOUNCE)  # coalesce a burst (e.g. Claude just edited several files)
        py = _graphify_python()
        if py:
            subprocess.run([py, "-c", _BUILD_SRC, ws], capture_output=True,
                           timeout=300, creationflags=_NF)
    except Exception:
        pass
    finally:
        with _LOCK:
            st = _state.setdefault(ws, {"running": False, "last": 0.0})
            st["running"] = False
            st["last"] = time.time()


def refresh(workspace_path: str) -> bool:
    """Fire-and-forget: (re)build the workspace's code graph in the background.

    Returns True if a build was scheduled. No-op (returns False) if graphify
    isn't installed, a build for this workspace is already running, or one ran
    within the last ``_MIN_INTERVAL`` seconds.
    """
    if not workspace_path:
        return False
    try:
        ws = str(Path(workspace_path).resolve())
    except Exception:
        return False
    if not Path(ws).is_dir():
        return False
    if not is_available():
        ensure_installed()   # fresh PC / never-installed: kick off the self-contained install now;
        return False         # this build is skipped — the next refresh after install completes builds
    now = time.time()
    with _LOCK:
        st = _state.setdefault(ws, {"running": False, "last": 0.0, "pending": False})
        if st["running"] or (now - st["last"]) < _MIN_INTERVAL:
            # The rate limit used to DROP the request, so the last change in a burst never got
            # built: deleting a file right after creating one left the deleted symbol in the graph
            # until something unrelated triggered a rebuild. A graph that confidently points at a
            # file that no longer exists is worse than a slightly late one, so the request is
            # remembered and run once the interval passes. One follow-up, not a queue.
            if not st.get("pending"):
                st["pending"] = True
                delay = max(0.5, _MIN_INTERVAL - (now - st["last"]) + 0.5)
                threading.Timer(delay, _run_pending, args=(ws,)).start()
            return False
        st["running"] = True
        st["pending"] = False
    threading.Thread(target=_run, args=(ws,), daemon=True).start()
    return True


def _run_pending(ws: str) -> None:
    """Run the build that the rate limit deferred, if nothing else has run it meanwhile."""
    with _LOCK:
        st = _state.setdefault(ws, {"running": False, "last": 0.0, "pending": False})
        st["pending"] = False
        if st["running"]:
            return
        st["running"] = True
    threading.Thread(target=_run, args=(ws,), daemon=True).start()
