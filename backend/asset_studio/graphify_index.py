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
import sys
import threading
import time
from pathlib import Path
from typing import Optional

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
              ".nuxt", ".svelte-kit", ".output", "coverage", "minified", "__pycache__"}
_SKIP_NAME = re.compile(r"\.(min|bundle|chunk|vendor)\.(js|mjs|cjs|css)$", re.I)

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
    if size > 30000 and _minified(p):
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
        st = _state.setdefault(ws, {"running": False, "last": 0.0})
        if st["running"] or (now - st["last"]) < _MIN_INTERVAL:
            return False
        st["running"] = True
    threading.Thread(target=_run, args=(ws,), daemon=True).start()
    return True
