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

import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Optional

_LOCK = threading.Lock()
_state: dict[str, dict] = {}        # workspace -> {"running": bool, "last": float}
_GPY: Optional[str] = None
_MIN_INTERVAL = 12.0                 # never rebuild one workspace more often than this
_DEBOUNCE = 3.0                      # coalesce a burst of triggers/edits before building
_NF = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

# The whole code-only pipeline as a single script run by the graphifyy interpreter:
# detect -> AST extract (cached) -> build -> cluster -> graph.json + GRAPH_REPORT.md.
_BUILD_SRC = r"""
import sys
from pathlib import Path
from graphify.detect import detect
from graphify.extract import collect_files, extract
from graphify.build import build_from_json
from graphify.cluster import cluster, score_all
from graphify.analyze import god_nodes, surprising_connections, suggest_questions
from graphify.report import generate
from graphify.export import to_json

root = Path(sys.argv[1]).resolve()
out = root / "graphify-out"
out.mkdir(parents=True, exist_ok=True)
det = detect(root)
code = []
for f in det.get("files", {}).get("code", []):
    p = Path(f)
    code.extend(collect_files(p) if p.is_dir() else [p])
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
to_json(G, comm, str(out / "graph.json"))
rep = generate(G, comm, coh, labels, gods, surp, det, {"input": 0, "output": 0},
               str(root), suggested_questions=qs)
(out / "GRAPH_REPORT.md").write_text(rep, encoding="utf-8")
print("ok", G.number_of_nodes(), "nodes", G.number_of_edges(), "edges")
"""


def _graphify_python() -> Optional[str]:
    """Locate an interpreter that can ``import graphify`` (the pipx venv). Cached."""
    global _GPY
    if _GPY and Path(_GPY).exists():
        return _GPY
    home = Path.home()
    local = Path(os.environ.get("LOCALAPPDATA", "") or (home / "AppData" / "Local"))
    cands = [
        home / "pipx" / "venvs" / "graphifyy" / "Scripts" / "python.exe",
        home / ".local" / "pipx" / "venvs" / "graphifyy" / "Scripts" / "python.exe",
        local / "pipx" / "pipx" / "venvs" / "graphifyy" / "Scripts" / "python.exe",
        home / "pipx" / "venvs" / "graphifyy" / "bin" / "python",
        home / ".local" / "pipx" / "venvs" / "graphifyy" / "bin" / "python",
    ]
    for c in cands:
        if c.exists():
            _GPY = str(c)
            return _GPY
    # last resort: a `graphify` on PATH means it's installed somewhere we can probe
    g = shutil.which("graphify")
    if g:
        venv_py = Path(g).resolve().parent / ("python.exe" if os.name == "nt" else "python")
        if venv_py.exists():
            _GPY = str(venv_py)
            return _GPY
    return None


def is_available() -> bool:
    return _graphify_python() is not None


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
    if not Path(ws).is_dir() or not is_available():
        return False
    now = time.time()
    with _LOCK:
        st = _state.setdefault(ws, {"running": False, "last": 0.0})
        if st["running"] or (now - st["last"]) < _MIN_INTERVAL:
            return False
        st["running"] = True
    threading.Thread(target=_run, args=(ws,), daemon=True).start()
    return True
