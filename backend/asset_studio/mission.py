"""Mission Control — a live command center for all your Claude Code projects.

Reads Claude Code's on-disk session data (``~/.claude/projects/*``) READ-ONLY and
inspects OS processes/ports to answer:
  * which projects exist, when each was last worked on, and is it active now
  * how many agents are running right now and what each is doing
  * the latest "upgrades" (git branch + last commit + dirty file count)
  * each project's running localhost dev server (mapped by process cwd)

Everything is best-effort and heavily guarded — Claude Code's transcript format is
internal, so parsing never raises; missing data just degrades gracefully. Parsing
is head/tail-bounded so multi-hundred-MB transcripts stay cheap, results are
computed in parallel, and the whole overview is cached for a few seconds.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Optional

from pydantic import BaseModel

from .config import DATA_DIR, settings

PROJECT_ACTIVE_WINDOW = 600   # s — project counted "active" if touched within
AGENT_ACTIVE_WINDOW = 180     # s — agent transcript counted "running" if written within
WORKING_WINDOW = 14           # s — transcript written this recently → likely generating now
_CACHE: dict[str, Any] = {"ts": 0.0, "data": None}
_CACHE_TTL = 3.0
# Scanning every project takes ~2s here (30+ folders, each read for its cwd, summary and todos).
# With a plain 3s TTL practically every workspace switch paid that in full, because a person takes
# longer than 3s between clicks — which is exactly what "changing workspaces is slow" was.
# So a stale result is SERVED IMMEDIATELY and refreshed in the background: the switch is instant
# and the data catches up within one scan. Only the very first call after boot blocks.
_CACHE_HARD_TTL = 90.0            # older than this and we would rather wait than mislead
_refresh_lock = threading.Lock()
_refreshing = False


def _refresh_overview_async() -> None:
    """Recompute the overview off the request path. Single-flight: extra callers do nothing."""
    global _refreshing
    with _refresh_lock:
        if _refreshing:
            return
        _refreshing = True

    def work() -> None:
        global _refreshing
        try:
            overview(force=True)
        except Exception:
            pass
        finally:
            with _refresh_lock:
                _refreshing = False

    threading.Thread(target=work, daemon=True).start()


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------
class CCProject(BaseModel):
    id: str
    path: str = ""
    name: str
    exists: bool = False
    last_activity: float = 0.0
    active: bool = False
    sessions: int = 0
    size_bytes: int = 0
    cc_version: str = ""
    git_branch: str = ""
    git_last_commit: str = ""
    git_last_commit_rel: str = ""
    git_dirty: int = 0
    last_summary: str = ""
    awaiting_input: bool = False     # session ended on a question, waiting for the user
    working: bool = False            # transcript is actively being written → "Generating…" now
    model: str = ""
    ctx_used: int = 0                # tokens in the current context window
    ctx_max: int = 0                 # model context window size
    ctx_pct: float = 0.0             # % of context window used
    ctx_remaining: float = 0.0       # % of headroom left until auto-compact
    just_compacted: bool = False     # ctx is an estimate right after /compact (no real turn yet)
    todos_total: int = 0
    todo_done: int = 0
    todo_in_progress: str = ""
    agents_active: int = 0
    agents_top: int = 0        # spawns made by the main session (what you actually asked for)
    agents_nested: int = 0     # spawns made BY those agents (children spawning their own)
    port: Optional[int] = None
    url: Optional[str] = None


class CCAgent(BaseModel):
    project_id: str
    project_name: str
    session: str
    agent_id: str
    last_update: float
    age_seconds: float
    label: str = ""


class CCPort(BaseModel):
    port: int
    pid: int = 0
    process: str = ""
    cwd: Optional[str] = None
    project_id: Optional[str] = None
    project_name: Optional[str] = None
    is_self: bool = False
    url: str


# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
def claude_projects_dir() -> Path:
    base = os.environ.get("CLAUDE_CONFIG_DIR")
    home = Path(base) if base else (Path.home() / ".claude")
    return home / "projects"


# --- Alternate engines: parallel Claude-Code universes ------------------------
# Kimi K3 and Qwen run through the SAME claude CLI (each vendor's Anthropic-compatible
# endpoint) with their own CLAUDE_CONFIG_DIR, so their sessions/context/usage are fully
# isolated from the real Claude ones AND from each other. An "<engine>--" project-id prefix
# routes every feed/live/context/rewind lookup into that universe — which is exactly what
# makes an alternate engine's chat render identically to a Claude chat.
# Providers the user adds in Settings → Models join this map at runtime, so a custom
# engine gets the same isolation without a single extra line in the feed code.
KIMI_PREFIX = "kimi--"
QWEN_PREFIX = "qwen--"
BUILTIN_ALT_HOMES = {KIMI_PREFIX: "kimi-home", QWEN_PREFIX: "qwen-home"}
ALT_HOMES = BUILTIN_ALT_HOMES      # kept for callers that only need the built-ins


def alt_homes() -> dict[str, str]:
    """{prefix: home dir name} for every alternate engine — built-in and user-added."""
    out = dict(BUILTIN_ALT_HOMES)
    try:
        from . import chat_providers
        for p in chat_providers.all_providers():
            pid = str(p.get("id", ""))
            if pid:
                out[chat_providers.prefix(pid)] = chat_providers.home_dirname(pid)
    except Exception:
        pass
    return out


def _alt_home(dirname: str) -> Path:
    from .config import DATA_DIR
    return DATA_DIR / dirname


def kimi_home() -> Path:
    return _alt_home(BUILTIN_ALT_HOMES[KIMI_PREFIX])


def qwen_home() -> Path:
    return _alt_home(BUILTIN_ALT_HOMES[QWEN_PREFIX])


def alt_prefix(project_id: str) -> str:
    """The alternate-engine prefix carried by this id ('' for a normal Claude project).
    Longest match wins so an id like 'glm-air--' can never be swallowed by 'glm--'."""
    best = ""
    for p in alt_homes():
        if project_id.startswith(p) and len(p) > len(best):
            best = p
    return best


def project_dir(project_id: str) -> tuple[Path, Path, str]:
    """(projects_root, this_project_dir, bare_id) — prefix-aware. The bare id is the dir
    name inside whichever engine universe (claude / kimi / qwen / a custom one) the
    prefix selects."""
    p = alt_prefix(project_id)
    if p:
        root = _alt_home(alt_homes()[p]) / "projects"
        bare = project_id[len(p):]
        return root, root / bare, bare
    root = claude_projects_dir()
    return root, root / project_id, project_id


# ---------------------------------------------------------------------------
# Transcript parsing (bounded)
# ---------------------------------------------------------------------------
def _iter_head(jsonl: Path, maxlines: int = 400):
    try:
        with open(jsonl, encoding="utf-8", errors="ignore") as fh:
            for i, line in enumerate(fh):
                if i > maxlines:
                    break
                line = line.strip()
                if line:
                    try:
                        yield json.loads(line)
                    except Exception:
                        continue
    except OSError:
        return


# Weight limits for one transcript line. A big line is almost always a tool_result carrying a
# base64 screenshot the agent Read: the feed renders NOTHING for those (``_result_text`` returns
# "" for an image block), so they are pure weight. Measured on a real project: 128 such lines held
# 125.7 MB of a 133.5 MB transcript — 94% — and the remaining 6% carried every prompt and answer.
# Size ALONE is not the test, because a large Read of a real file is genuine content the feed does
# show. So a big line is only dropped when it actually looks like an image payload.
_MAX_ENTRY_BYTES = 192 * 1024            # under this, always keep
_HARD_ENTRY_BYTES = 4 * 1024 * 1024      # over this, drop whatever it is (nothing renders it)
_IMG_MARKS = (b'"type": "image"', b'"type":"image"', b"base64")


def _is_ballast(raw: bytes) -> bool:
    """Is this oversized line an embedded image rather than readable content?
    A substring scan over a megabyte is a C-level memchr — cheap next to parsing it."""
    n = len(raw)
    if n <= _MAX_ENTRY_BYTES:
        return False
    if n > _HARD_ENTRY_BYTES:
        return True
    return any(m in raw for m in _IMG_MARKS)

_LINE_IDX: dict[str, dict] = {}      # path -> {"at": bytes indexed, "lines": [(offset, length)]}
_LINE_IDX_MAX = 8


def _useful_lines(p: Path, size: int) -> list[tuple[int, int]]:
    """(offset, length) of every line worth parsing, built ONCE per file and then extended.

    Only the bytes appended since the last call are scanned, so an active session costs the size
    of its new messages, not the size of its transcript."""
    key = str(p)
    st = _LINE_IDX.get(key)
    if st is None or st["at"] > size:            # new file, or rotated/truncated → start over
        st = {"at": 0, "lines": []}
    if size > st["at"]:
        try:
            with open(p, "rb") as fh:
                fh.seek(st["at"])
                pos = st["at"]
                for raw in fh:
                    if not raw.endswith(b"\n"):
                        break                    # half-written final line — re-read it next time
                    n = len(raw)
                    if raw.strip() and not _is_ballast(raw):
                        st["lines"].append((pos, n))
                    pos += n
                st["at"] = pos
        except OSError:
            return st["lines"]
    if key not in _LINE_IDX and len(_LINE_IDX) >= _LINE_IDX_MAX:
        _LINE_IDX.clear()
    _LINE_IDX[key] = st
    return st["lines"]


def _tail_entries(jsonl: Path, kb: int = 96) -> list[dict]:
    """The newest entries, budgeting on USEFUL bytes instead of raw file bytes.

    Seeking back `kb` raw kilobytes assumed a transcript is mostly conversation. It is not: one
    screenshot the agent Read is a single ~1.2 MB line, and a project with a few dozen of them is
    almost entirely image payload. The old budget therefore bought almost no history — a 133 MB
    transcript holding 10 prompts showed ONE, and the rest looked deleted. Skipping the oversized
    lines (which display as nothing anyway) makes the same budget reach far further back."""
    try:
        size = jsonl.stat().st_size
    except OSError:
        return []
    idx = _useful_lines(jsonl, size)
    budget = kb * 1024
    want: list[tuple[int, int]] = []
    total = 0
    for off, n in reversed(idx):
        want.append((off, n))
        total += n
        if total >= budget:
            break
    want.reverse()
    out: list[dict] = []
    try:
        with open(jsonl, "rb") as fh:
            for off, n in want:
                fh.seek(off)
                line = fh.read(n).strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except Exception:
                    pass
    except OSError:
        pass
    return out


def _text_of(o: dict) -> str:
    m = o.get("message") or {}
    c = m.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        for b in c:
            if isinstance(b, dict) and b.get("type") == "text":
                return b.get("text", "")
    return ""


def _meta_from_head(jsonl: Path) -> dict:
    out: dict = {}
    for o in _iter_head(jsonl):
        if o.get("cwd") and "cwd" not in out:
            out["cwd"] = o["cwd"]
            out["gitBranch"] = o.get("gitBranch", "")
            out["version"] = o.get("version", "")
            break
    return out


def _summary_and_todos(entries: list[dict]) -> dict:
    res = {"summary": "", "todos_total": 0, "todo_done": 0, "todo_in_progress": ""}
    for o in reversed(entries):
        t = _text_of(o)
        if t and o.get("type") in ("assistant", "user"):
            res["summary"] = " ".join(t.split())[:160]
            break
    for o in reversed(entries):
        m = o.get("message") or {}
        c = m.get("content")
        if not isinstance(c, list):
            continue
        for b in c:
            if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") == "TodoWrite":
                todos = (b.get("input") or {}).get("todos", []) or []
                res["todos_total"] = len(todos)
                res["todo_done"] = sum(1 for x in todos if x.get("status") == "completed")
                ip = [x for x in todos if x.get("status") == "in_progress"]
                if ip:
                    res["todo_in_progress"] = ip[0].get("content", "")[:120]
                return res
    return res


# ---------------------------------------------------------------------------
# git
# ---------------------------------------------------------------------------
def _git(path: str, args: list[str], timeout: float = 4.0) -> str:
    try:
        r = subprocess.run(
            ["git", "-C", path, *args],
            capture_output=True, text=True, timeout=timeout,
        )
        return r.stdout.strip() if r.returncode == 0 else ""
    except Exception:
        return ""


# --- which conversation is "the" one for a project ---------------------------
# The Studio used to continue whichever transcript was touched LAST. That means any
# other tool working in the same folder (e.g. the VS Code Claude panel used to rescue
# the app after a crash) silently hijacks which conversation the Studio resumes — the
# user then lands in an old thread with none of their recent history. So we pin the
# conversation the STUDIO itself is using and prefer it; newest is only the fallback
# (first ever run, or the pinned conversation was deleted).
_ACTIVE_F = DATA_DIR / "sessions" / "active_session.json"
_active_lock = threading.Lock()
_active_cache: dict = {"mtime": -1.0, "map": {}}


def _load_active() -> dict:
    try:
        mt = _ACTIVE_F.stat().st_mtime
        if mt != _active_cache["mtime"]:
            data = json.loads(_ACTIVE_F.read_text(encoding="utf-8"))
            _active_cache["map"] = data if isinstance(data, dict) else {}
            _active_cache["mtime"] = mt
    except Exception:
        pass
    return _active_cache["map"]


def remember_active_session(project_id: str, session_id: str) -> None:
    """Pin the conversation the Studio is actually running for this project."""
    if not project_id or not session_id:
        return
    with _active_lock:
        m = dict(_load_active())
        if m.get(project_id) == session_id:
            return
        m[project_id] = session_id
        try:
            _ACTIVE_F.parent.mkdir(parents=True, exist_ok=True)
            tmp = _ACTIVE_F.with_suffix(".tmp")
            tmp.write_text(json.dumps(m), encoding="utf-8")
            tmp.replace(_ACTIVE_F)
            _active_cache["map"] = m
            _active_cache["mtime"] = _ACTIVE_F.stat().st_mtime
        except OSError:
            pass


def active_session_id(project_id: str) -> Optional[str]:
    """The pinned conversation id — only if its transcript still exists."""
    sid = _load_active().get(project_id)
    if not sid:
        return None
    _, pdir, _ = project_dir(project_id)
    return sid if (pdir / f"{sid}.jsonl").exists() else None


def active_transcript(project_id: str, jsonls: list) -> Optional[Path]:
    """The transcript the Studio should read/continue: pinned when valid, else newest."""
    if not jsonls:
        return None
    sid = active_session_id(project_id)
    if sid:
        for f in jsonls:
            if f.stem == sid:
                return f
    return max(jsonls, key=lambda f: f.stat().st_mtime)


def _git_info(path: str) -> dict:
    if not path or not Path(path).exists() or not (Path(path) / ".git").exists():
        return {}
    branch = _git(path, ["rev-parse", "--abbrev-ref", "HEAD"])
    last = _git(path, ["log", "-1", "--format=%h|%s|%cr"])
    dirty = _git(path, ["status", "--porcelain"])
    info: dict = {"git_branch": branch}
    if last and "|" in last:
        h, msg, rel = (last.split("|", 2) + ["", "", ""])[:3]
        info["git_last_commit"] = f"{h} {msg}"[:120]
        info["git_last_commit_rel"] = rel
    info["git_dirty"] = len([l for l in dirty.splitlines() if l.strip()]) if dirty else 0
    return info


# ---------------------------------------------------------------------------
# Scanning
# ---------------------------------------------------------------------------
def repair_cwd(project_id: str, cwd: str) -> str:
    """A renamed project's transcripts carry the OLD cwd in their heads FOREVER (resumed
    sessions only append; the head never changes). When the recorded cwd is gone, recover
    the real folder from the opened-roots setting by matching the transcript-dir slug —
    rename_root migrates the transcript dir to the new slug and registers the new path."""
    if cwd and Path(cwd).exists():
        return cwd
    try:
        from .config import settings
        from .workspace import _claude_id
        for r in (settings.get("workspace_roots") or []):
            if _claude_id(str(r)).lower() == (project_id or "").lower() and Path(r).exists():
                return str(r)
    except Exception:
        pass
    return cwd


def _scan_one_project(pdir: Path) -> Optional[CCProject]:
    jsonls = list(pdir.glob("*.jsonl"))
    sess_dirs = [d for d in pdir.iterdir() if d.is_dir() and d.name != "memory"]

    # discover real cwd (from main jsonl head, else any agent transcript)
    meta: dict = {}
    newest = max(jsonls, key=lambda f: f.stat().st_mtime) if jsonls else None
    if newest:
        meta = _meta_from_head(newest)
    if "cwd" not in meta:
        for sd in sess_dirs:
            for ag in sd.rglob("agent-*.jsonl"):
                meta = _meta_from_head(ag)
                if "cwd" in meta:
                    break
            if "cwd" in meta:
                break

    cwd = repair_cwd(pdir.name, meta.get("cwd", ""))
    last_mtime = max((f.stat().st_mtime for f in jsonls), default=0.0)
    # also consider session-dir activity (agents) for last_activity
    for sd in sess_dirs:
        try:
            last_mtime = max(last_mtime, sd.stat().st_mtime)
        except OSError:
            pass

    name = Path(cwd).name if cwd else pdir.name
    proj = CCProject(
        id=pdir.name,
        path=cwd,
        name=name or pdir.name,
        exists=bool(cwd) and Path(cwd).exists(),
        last_activity=last_mtime,
        active=(time.time() - last_mtime) < PROJECT_ACTIVE_WINDOW,
        sessions=len(jsonls),
        size_bytes=sum((f.stat().st_size for f in jsonls), 0),
        cc_version=meta.get("version", ""),
    )

    if newest:
        tail = _tail_entries(newest)
        st = _summary_and_todos(tail)
        proj.last_summary = st["summary"]
        proj.todos_total = st["todos_total"]
        proj.todo_done = st["todo_done"]
        proj.todo_in_progress = st["todo_in_progress"]
        proj.awaiting_input = _awaiting_input(tail)
        proj.working = _is_working(tail, last_mtime, proj.awaiting_input, proj.id)
        for k, v in _context_info(tail).items():
            setattr(proj, k, v)

    if proj.exists:
        for k, v in _git_info(cwd).items():
            setattr(proj, k, v)

    return proj


def _scan_agents(pdirs: list[Path], proj_by_id: dict[str, CCProject]) -> list[CCAgent]:
    now = time.time()
    agents: list[CCAgent] = []
    for pdir in pdirs:
        for sd in pdir.iterdir():
            if not sd.is_dir() or sd.name == "memory":
                continue
            for ag in sd.rglob("agent-*.jsonl"):
                try:
                    mt = ag.stat().st_mtime
                except OSError:
                    continue
                if now - mt > AGENT_ACTIVE_WINDOW:
                    continue
                label = ""
                for o in _iter_head(ag, 30):
                    if o.get("type") == "user":
                        label = " ".join(_text_of(o).split())[:120]
                        if label:
                            break
                pj = proj_by_id.get(pdir.name)
                agents.append(CCAgent(
                    project_id=pdir.name,
                    project_name=pj.name if pj else pdir.name,
                    session=sd.name[:8],
                    agent_id=ag.stem.replace("agent-", "")[:12],
                    last_update=mt,
                    age_seconds=now - mt,
                    label=label,
                ))
    agents.sort(key=lambda a: a.last_update, reverse=True)
    return agents


_DEV_SERVER_HINTS = (
    "node", "python", "deno", "bun", "php", "ruby", "dotnet", "go.exe",
    "cargo", "caddy", "nginx", "http-server", "vite", "next", "uvicorn", "gunicorn",
)


def _broad_dirs() -> set[Path]:
    h = Path.home()
    dirs = {h, Path(h.anchor)} if h.anchor else {h}
    for sub in ("Downloads", "Desktop", "Documents", "Music", "Pictures", "Videos"):
        dirs.add(h / sub)
    return {d.resolve() for d in dirs}


def _scan_ports(projects: list[CCProject], self_port: int = 8777) -> list[CCPort]:
    try:
        import psutil
    except Exception:
        return []
    broad = _broad_dirs()
    resolved = []
    for p in projects:
        if p.path:
            try:
                rp = Path(p.path).resolve()
                resolved.append((p, rp, rp in broad))
            except Exception:
                pass

    def match(cwd: Optional[str]) -> Optional[CCProject]:
        if not cwd:
            return None
        try:
            c = Path(cwd).resolve()
        except Exception:
            return None
        best, best_depth = None, -1
        for p, pp, is_broad in resolved:
            ok = c == pp or (not is_broad and pp in c.parents and _depth_below(pp, c) <= 2)
            if ok and len(pp.parts) > best_depth:  # deepest (most specific) root wins
                best, best_depth = p, len(pp.parts)
        return best

    out: list[CCPort] = []
    seen: set[int] = set()
    try:
        conns = psutil.net_connections(kind="inet")
    except Exception:
        return []
    for c in conns:
        if c.status != "LISTEN" or not c.laddr:
            continue
        port = c.laddr.port
        if port <= 1024 or port in seen:
            continue
        proc_name = ""
        cwd = None
        if c.pid:
            try:
                pr = psutil.Process(c.pid)
                proc_name = pr.name()
                cwd = pr.cwd()
            except Exception:
                pass
        pj = match(cwd)
        looks_dev = any(h in proc_name.lower() for h in _DEV_SERVER_HINTS)
        # keep project-matched servers + the studio itself + likely dev servers; drop the rest as noise
        if pj is None and port != self_port and not looks_dev:
            continue
        seen.add(port)
        out.append(CCPort(
            port=port, pid=c.pid or 0, process=proc_name, cwd=cwd,
            project_id=pj.id if pj else None,
            project_name=pj.name if pj else None,
            is_self=(port == self_port),
            url=f"http://localhost:{port}",
        ))
    out.sort(key=lambda p: (p.project_id is None, p.port))
    return out


def _depth_below(ancestor: Path, child: Path) -> int:
    try:
        return len(child.relative_to(ancestor).parts)
    except Exception:
        return 999


def overview(force: bool = False) -> dict:
    if not force and _CACHE["data"]:
        age = time.time() - _CACHE["ts"]
        if age < _CACHE_TTL:
            return _CACHE["data"]
        if age < _CACHE_HARD_TTL:
            _refresh_overview_async()      # serve what we have NOW, catch up in the background
            return _CACHE["data"]

    root = claude_projects_dir()
    if not root.exists():
        data = {"projects": [], "agents": [], "ports": [], "counts": {
            "projects": 0, "active_projects": 0, "active_agents": 0, "running_servers": 0}}
        _CACHE.update(ts=time.time(), data=data)
        return data

    pdirs = [d for d in root.iterdir() if d.is_dir()]
    with ThreadPoolExecutor(max_workers=min(16, len(pdirs) or 1)) as ex:
        scanned = [p for p in ex.map(_scan_one_project, pdirs) if p]

    # dedupe by resolved real path (capital/lowercase drive encodings collide)
    by_key: dict[str, CCProject] = {}
    for p in scanned:
        key = p.path.lower() if p.path else p.id.lower()
        cur = by_key.get(key)
        if cur is None or p.last_activity > cur.last_activity:
            if cur:
                p.sessions += cur.sessions
            by_key[key] = p
        else:
            cur.sessions += p.sessions
    projects = sorted(by_key.values(), key=lambda p: p.last_activity, reverse=True)

    proj_by_id = {p.id: p for p in projects}
    agents = _scan_agents(pdirs, proj_by_id)
    # attach active-agent counts to projects
    for a in agents:
        if a.project_id in proj_by_id:
            proj_by_id[a.project_id].agents_active += 1

    # drop empty orphan dirs (no resolvable path, no sessions, no live agents)
    projects = [p for p in projects if p.path or p.sessions > 0 or p.agents_active > 0]

    ports = _scan_ports(projects)
    for pt in ports:
        if pt.project_id and pt.project_id in proj_by_id and not proj_by_id[pt.project_id].port:
            proj_by_id[pt.project_id].port = pt.port
            proj_by_id[pt.project_id].url = pt.url

    data = {
        "projects": [p.model_dump() for p in projects],
        "agents": [a.model_dump() for a in agents],
        "ports": [pt.model_dump() for pt in ports],
        "counts": {
            "projects": len(projects),
            "active_projects": sum(1 for p in projects if p.active),
            "active_agents": len(agents),
            "running_servers": sum(1 for pt in ports if pt.project_id),
        },
        "generated_at": time.time(),
    }
    _CACHE.update(ts=time.time(), data=data)
    return data


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------
def _oneline(text: str, n: int = 280) -> str:
    return " ".join((text or "").split())[:n]


def _clean(text: str, cap: int = 8000) -> str:
    """Full message text: keep line breaks, collapse only runs of spaces/blank lines."""
    t = re.sub(r"[ \t]+", " ", (text or "").strip())
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t[:cap]


# CSI / OSC escapes + stray control chars. Without this, coloured CLI output (npm, pip, git)
# reaches the feed as literal "[32m…[39m" garbage next to an unprintable box glyph.
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _clean_out(text: str, cap: int = 4000) -> str:
    """Cleaner for tool OUTPUT (bash stdout, file reads, grep hits).

    Deliberately NOT `_clean`: that collapses every run of spaces/tabs, which flattens the
    indentation of any code it passes through — the reason file reads looked shapeless in the
    feed. Here indentation is preserved and only ANSI/control noise is removed."""
    t = _ANSI_RE.sub("", text or "")
    t = t.replace("\r\n", "\n").replace("\r", "\n")
    t = re.sub(r"[ \t]+\n", "\n", t)          # trailing whitespace only
    t = re.sub(r"\n{3,}", "\n\n", t).strip("\n")
    return t[:cap]


def _clean_md(text: str, cap: int = 24000) -> str:
    """Cleaner for MESSAGE text (mine and yours).

    Two reasons this is not `_clean`:
      * `_clean` collapses every run of spaces/tabs, which flattens fenced code blocks and the
        leading indentation that nested bullets are detected from — the markdown arrives shapeless.
      * its 8000-char cap silently swallowed the tail of long answers (19k-char replies were cut
        with no indication, so the answer merely *looked* incomplete).
    Here whitespace is preserved and an over-cap cut is announced instead of hidden."""
    t = _ANSI_RE.sub("", text or "")
    t = t.replace("\r\n", "\n").replace("\r", "\n")
    t = re.sub(r"\n{4,}", "\n\n\n", t).strip("\n")
    if len(t) > cap:
        t = t[:cap].rstrip() + "\n\n… (truncated for display — the full text is in the transcript)"
    return t


def _tool_brief(block: dict) -> str:
    name = block.get("name", "tool")
    inp = block.get("input") or {}
    for key in ("command", "file_path", "path", "pattern", "prompt", "query", "url", "description"):
        if isinstance(inp.get(key), str) and inp[key].strip():
            return f"{name}: {_oneline(inp[key], 400)}"
    for v in inp.values():
        if isinstance(v, str) and v.strip():
            return f"{name}: {_oneline(v, 400)}"
    return name


def _diff_stat(old: str, new: str, cap: int = 36, ctx: int = 3):
    """Unified-style rows: changed lines PLUS up to `ctx` unchanged lines around each change,
    so an edit reads in place instead of a wall of red followed by a wall of green.

    Every row carries line numbers — `n` = line in the OLD file, `m` = line in the NEW file —
    and a {"t": "gap"} row marks unchanged lines that were elided between hunks. `added` /
    `removed` remain exact totals even when the row list is capped."""
    import difflib

    ol = (old or "").split("\n")
    nl = (new or "").split("\n")
    added = removed = 0
    rows: list[dict] = []

    def push(row: dict) -> None:
        if len(rows) < cap:
            rows.append(row)

    ops = difflib.SequenceMatcher(a=ol, b=nl).get_opcodes()
    for k, (tag, i1, i2, j1, j2) in enumerate(ops):
        if tag == "equal":
            seg = ol[i1:i2]
            n = len(seg)
            first, last = k == 0, k == len(ops) - 1
            if first and last:
                continue                       # identical text — nothing to show

            def emit(rng) -> None:             # old/new indices advance together in an equal run
                for t in rng:
                    push({"t": "ctx", "s": seg[t][:260], "n": i1 + t + 1, "m": j1 + t + 1})

            if first:                          # only the tail of the run leads into the change
                start = max(0, n - ctx)
                if start > 0:
                    push({"t": "gap"})
                emit(range(start, n))
            elif last:                         # only the head of the run trails the change
                emit(range(0, min(ctx, n)))
                if n > ctx:
                    push({"t": "gap"})
            elif n > ctx * 2:                  # between two changes — keep both edges
                emit(range(0, ctx))
                push({"t": "gap"})
                emit(range(n - ctx, n))
            else:
                emit(range(0, n))
            continue
        if tag in ("replace", "delete"):
            for t, ln in enumerate(ol[i1:i2]):
                removed += 1
                push({"t": "del", "s": ln[:260], "n": i1 + t + 1})
        if tag in ("replace", "insert"):
            for t, ln in enumerate(nl[j1:j2]):
                added += 1
                push({"t": "add", "s": ln[:260], "m": j1 + t + 1})
    return added, removed, rows


def _tool_event(b: dict, ts: str) -> dict:
    name = b.get("name", "tool")
    inp = b.get("input") or {}
    ev: dict = {"kind": "tool", "ts": ts, "tool": name, "title": name, "icon": "tool"}
    if name in ("Edit", "MultiEdit", "Write", "NotebookEdit"):
        ev["title"] = "Write" if name == "Write" else "Edit"
        ev["subtitle"] = inp.get("file_path") or inp.get("notebook_path") or inp.get("path") or ""
        ev["icon"] = "edit"
        if name == "Write":
            lines = (inp.get("content", "") or "").split("\n")
            ev["diff"] = {"added": len(lines), "removed": 0,
                          "hunks": [{"t": "add", "s": l[:260], "m": i + 1}
                                    for i, l in enumerate(lines[:24])]}
        elif name == "MultiEdit":
            a = r = 0
            hunks: list[dict] = []
            for e in inp.get("edits", []) or []:
                da, dr, hh = _diff_stat(e.get("old_string", ""), e.get("new_string", ""))
                a += da
                r += dr
                for h in hh:
                    if len(hunks) < 20:
                        hunks.append(h)
            ev["diff"] = {"added": a, "removed": r, "hunks": hunks}
        else:
            da, dr, hh = _diff_stat(inp.get("old_string", ""), inp.get("new_string", ""))
            ev["diff"] = {"added": da, "removed": dr, "hunks": hh}
    elif name in ("Bash", "PowerShell"):
        ev["title"] = name
        ev["icon"] = "terminal"
        ev["command"] = _clean(inp.get("command", ""), 4000)
        ev["subtitle"] = _clean(inp.get("description", ""), 160)
    elif name in ("Read", "Grep", "Glob"):
        ev["title"] = name
        ev["icon"] = "search"
        ev["subtitle"] = inp.get("file_path") or inp.get("path") or inp.get("pattern") or ""
    elif name == "TodoWrite":
        ev["title"] = "Todos"
        ev["icon"] = "check"
        ev["todos"] = [{"content": t.get("content", ""), "status": t.get("status", "")}
                       for t in (inp.get("todos") or [])][:14]
    elif name in ("Task", "Agent"):
        ev["title"] = "Task"
        ev["icon"] = "bot"
        ev["subtitle"] = _clean(inp.get("description") or inp.get("prompt", ""), 220)
    elif name in ("WebFetch", "WebSearch"):
        ev["title"] = name
        ev["icon"] = "globe"
        ev["subtitle"] = inp.get("url") or inp.get("query") or ""
    else:
        ev["subtitle"] = _tool_brief(b)
    return ev


def _question_event(b: dict, ts: str) -> dict:
    """Render AskUserQuestion / ExitPlanMode as a first-class 'question' event."""
    name = b.get("name", "")
    inp = b.get("input") or {}
    if name == "ExitPlanMode":
        return {"kind": "question", "ts": ts, "tool": name,
                "text": _clean(inp.get("plan", "") or "Plan ready — approve to proceed?", 2000),
                "options": [{"label": "Approve", "description": "proceed with the plan"},
                            {"label": "Keep planning", "description": "revise the plan"}]}
    parts: list[str] = []
    options: list[dict] = []
    for q in inp.get("questions", []) or []:
        if isinstance(q, dict):
            if q.get("question"):
                parts.append(q["question"])
            for o in q.get("options", []) or []:
                if isinstance(o, dict):
                    options.append({"label": o.get("label", ""), "description": o.get("description", "")})
                elif isinstance(o, str):
                    options.append({"label": o, "description": ""})
    return {"kind": "question", "ts": ts, "tool": name,
            "text": _clean("  •  ".join(p for p in parts if p) or "(question)", 1200),
            "options": options[:8]}


def _awaiting_input(entries: list[dict]) -> bool:
    """True if the latest conversational turn is an unanswered question."""
    last = None
    for o in entries:
        typ = o.get("type")
        c = (o.get("message") or {}).get("content")
        if typ == "user":
            last = "user"  # a real answer or a tool_result both clear the wait
        elif typ == "assistant":
            if isinstance(c, list):
                if any(isinstance(x, dict) and x.get("type") == "tool_use"
                       and x.get("name") in ("AskUserQuestion", "ExitPlanMode") for x in c):
                    last = "question"
                else:
                    txts = [x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text"]
                    if txts and txts[-1].strip().endswith("?"):
                        last = "question"
                    elif txts or any(isinstance(x, dict) and x.get("type") == "tool_use" for x in c):
                        last = "assistant"
            elif isinstance(c, str) and c.strip():
                last = "question" if c.strip().endswith("?") else "assistant"
    return last == "question"


def _is_working(entries: list[dict], last_mtime: float, awaiting: bool, project_id: str = "") -> bool:
    """Best-effort 'generating right now' signal.

    Uses the *shape* of the latest turn rather than only file mtime, so the
    indicator doesn't flicker off during a long think or a slow tool call:
      • a turn we launched from the Studio → definitely working
      • last entry is an assistant ``tool_use`` → a tool is running
      • last entry is a user row (tool_result or a fresh prompt) → assistant is replying
      • last entry is an assistant ``end_turn`` → just finished (brief tail only)
    A session parked on a question is *not* working (it's waiting on the user)."""
    if project_id:
        try:
            from . import cc_session
            if cc_session.is_sending(project_id):
                return True
        except Exception:
            pass
    if awaiting:
        return False
    age = time.time() - last_mtime
    if age > 180:  # nothing written in 3 min → idle
        return False
    # last *conversational* entry — skip metadata rows (ai-title, queue-operation…)
    last = None
    for o in reversed(entries):
        if isinstance(o, dict) and o.get("type") in ("user", "assistant"):
            last = o
            break
    if last is not None:
        typ = last.get("type")
        if typ == "assistant":
            sr = (last.get("message") or {}).get("stop_reason")
            if sr == "end_turn":
                return age < 6         # finished — keep it on only for a brief tail
            return True                # tool_use / mid-stream → still generating
        if typ == "user":
            return True                # assistant is generating its reply
    return age < WORKING_WINDOW


def _turn_tokens(entries: list[dict]) -> int:
    """Output tokens generated in the current/last turn (sum of assistant message
    usage back to the user prompt that started it) — a live-ish counter like the
    VS Code extension's 'N tokens'."""
    total = 0
    for o in reversed(entries):
        typ = o.get("type")
        m = o.get("message") or {}
        if typ == "assistant":
            total += int((m.get("usage") or {}).get("output_tokens", 0) or 0)
        elif typ == "user":
            c = m.get("content")
            is_tr = isinstance(c, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c)
            if not is_tr:
                break  # reached the user prompt that began this turn
    return total


def _context_info(entries: list[dict]) -> dict:
    """Context-window fill from the latest assistant turn's token usage.

    Compaction-aware: right after a /compact the newest *assistant* turn in the
    transcript is still the pre-compact one (huge), while the live context has
    been reset to ~the summary size. Claude Code marks the boundary with a
    `isCompactSummary` user entry. So we only trust assistant usage recorded
    *after* the most recent boundary; if none exists yet (compact just ran, no
    new turn), we estimate the fresh fill from the summary + re-read attachments
    + a base overhead so the meter drops immediately instead of showing the
    stale high-water mark until the user happens to send another message."""
    # most recent compaction boundary, if any (a user entry flagged compact-summary)
    boundary = -1
    for i in range(len(entries) - 1, -1, -1):
        if entries[i].get("isCompactSummary"):
            boundary = i
            break
    model = ""
    used = 0
    # newest assistant usage that lands *after* the boundary (boundary=-1 ⇒ all)
    for i in range(len(entries) - 1, boundary, -1):
        o = entries[i]
        if o.get("type") != "assistant":
            continue
        m = o.get("message") or {}
        u = m.get("usage") or {}
        if u:
            used = (int(u.get("input_tokens", 0) or 0)
                    + int(u.get("cache_read_input_tokens", 0) or 0)
                    + int(u.get("cache_creation_input_tokens", 0) or 0))
            model = m.get("model", "") or ""
            break
    just_compacted = False
    if used <= 0 and boundary >= 0:
        # compaction just ran and no real turn has reported usage yet — estimate
        # the post-compact fill (summary + re-read files + fixed system/tools base)
        just_compacted = True
        base = int(settings.get("compact_base_tokens", 25000) or 25000)
        body = 0
        for o in entries[boundary:]:
            if o.get("type") == "assistant":
                continue
            try:
                body += len(json.dumps(o, ensure_ascii=False))
            except Exception:
                pass
        used = base + body // 4
        for o in reversed(entries):  # best-effort model for the window sizing below
            mm = o.get("message") or {}
            if mm.get("model"):
                model = mm["model"]
                break
    if used <= 0:
        return {}
    ml = model.lower()
    cw = int(settings.get("context_window", 0) or 0)
    if cw > 0:
        mx = cw
    else:  # auto-detect the window: Fable/Mythos 5 are 1M-native (the max IS the default, no suffix);
           # Opus reaches 1M via the [1m] suffix when cc_1m is on; a [1m] suffix or >200k usage also imply it.
        on_1m = (
            ("1m" in ml)
            or ("fable" in ml) or ("mythos" in ml)     # 1M-native — always the big window
            or ("kimi-k3" in ml)                       # Kimi K3 is 1M-context too
            or (used > 200_000)
            or (bool(settings.get("cc_1m", True)) and "opus" in ml)
        )
        mx = 1_000_000 if on_1m else 200_000
    compact_at = float(settings.get("auto_compact_at", 0.92) or 0.92)
    frac = used / mx
    return {
        "model": model, "ctx_used": used, "ctx_max": mx,
        "ctx_pct": round(100 * frac, 1),
        "ctx_remaining": round(max(0.0, 100 * (compact_at - frac) / compact_at), 1),
        "just_compacted": just_compacted,
    }


def project_todos(project_id: str) -> dict:
    """The CURRENT phase list (Claude Code's TodoWrite) for a project, complete.

    The feed already renders a TodoWrite event as it happens, but it scrolls away, so "3/9" in the
    header has nothing behind it. This is the standing list. It reads a bigger tail than the context
    meter does, because the newest TodoWrite is often many tool calls back."""
    root, pdir, _ = project_dir(project_id)
    try:
        pdir = pdir.resolve()
        if root.resolve() not in pdir.parents:
            return {"todos": []}
    except Exception:
        return {"todos": []}
    jsonls = list(pdir.glob("*.jsonl")) if pdir.exists() else []
    if not jsonls:
        return {"todos": []}
    newest = active_transcript(project_id, jsonls)   # todos come from the pinned chat
    for o in reversed(_tail_entries(newest, kb=512)):
        m = o.get("message") or {}
        c = m.get("content")
        if not isinstance(c, list):
            continue
        for b in c:
            if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") == "TodoWrite":
                items = (b.get("input") or {}).get("todos") or []
                todos = [{"content": str(t.get("content", "")),
                          "status": str(t.get("status", "")),
                          "active_form": str(t.get("activeForm", "") or "")}
                         for t in items if isinstance(t, dict)]
                return {"todos": todos, "ts": o.get("timestamp", ""),
                        "done": sum(1 for t in todos if t["status"] == "completed"),
                        "total": len(todos)}
    return {"todos": [], "done": 0, "total": 0}


def project_context(project_id: str) -> dict:
    root, pdir, _ = project_dir(project_id)
    try:
        pdir = pdir.resolve()
        if root.resolve() not in pdir.parents:
            return {}
    except Exception:
        return {}
    jsonls = list(pdir.glob("*.jsonl")) if pdir.exists() else []
    if not jsonls:
        return {}
    newest = active_transcript(project_id, jsonls)   # context meter follows the pinned chat
    tail = _tail_entries(newest, kb=128)
    info = _context_info(tail)
    awaiting = _awaiting_input(tail)
    info["awaiting_input"] = awaiting
    info["working"] = _is_working(tail, newest.stat().st_mtime, awaiting, project_id)
    info["agents_active"] = _active_agent_count(pdir)
    info["agents_top"], info["agents_nested"] = _spawn_origin(pdir)
    info["tokens"] = _turn_tokens(tail)
    try:   # lazy (cc_session imports mission) — flag a /compact in progress for the meter
        from . import cc_session
        info["compacting"] = bool(cc_session.live_state(project_id).get("compacting"))
    except Exception:
        info["compacting"] = False
    return info


# ---------------------------------------------------------------------------
# Slash commands — built-ins + custom commands discovered on disk
# ---------------------------------------------------------------------------
_BUILTIN_SLASH = [
    ("/clear", "Clear the conversation history"),
    ("/compact", "Summarize & compact the context now"),
    ("/model", "Switch the model"),
    ("/config", "Open settings"),
    ("/cost", "Show token cost for this session"),
    ("/context", "Show context-window usage"),
    ("/review", "Review the current changes"),
    ("/agents", "Manage subagents"),
    ("/memory", "Edit CLAUDE.md memory"),
    ("/init", "Generate a CLAUDE.md for the project"),
    ("/help", "List commands"),
]


def _commands_in(dir_path: Path, scope: str) -> list[dict]:
    out: list[dict] = []
    if not dir_path.exists():
        return out
    try:
        for md in sorted(dir_path.rglob("*.md")):
            rel = md.relative_to(dir_path).with_suffix("")
            name = "/" + ":".join(rel.parts)
            desc = ""
            try:
                for line in md.read_text(encoding="utf-8", errors="ignore").splitlines()[:8]:
                    s = line.strip()
                    if s.lower().startswith("description:"):
                        desc = s.split(":", 1)[1].strip().strip("\"'")
                        break
                    if s and not s.startswith(("---", "#")):
                        desc = s[:80]
                        break
            except OSError:
                pass
            out.append({"name": name, "desc": desc, "scope": scope})
    except OSError:
        pass
    return out


def slash_commands(project_id: str = "") -> list[dict]:
    """Built-in slash commands + custom commands from ~/.claude/commands and the
    project's .claude/commands. Note: in headless sends, custom (skill) commands
    run; some built-ins are interactive-only."""
    cmds = [{"name": n, "desc": d, "scope": "builtin"} for n, d in _BUILTIN_SLASH]
    home = os.environ.get("CLAUDE_CONFIG_DIR")
    cc_home = Path(home) if home else (Path.home() / ".claude")
    cmds += _commands_in(cc_home / "commands", "personal")
    # project-scoped commands live in <cwd>/.claude/commands
    try:
        root, pdir, _ = project_dir(project_id)
        if project_id and pdir.exists():
            cwd = _meta_from_head(max(pdir.glob("*.jsonl"), key=lambda f: f.stat().st_mtime)).get("cwd")
            if cwd:
                cmds += _commands_in(Path(cwd) / ".claude" / "commands", "project")
    except (ValueError, OSError):
        pass
    return cmds


def list_sessions(project_id: str) -> list[dict]:
    """All conversations (transcripts) for a project, newest first — so the user can
    clear to a fresh one and reopen previous ones. The active (newest) is flagged."""
    root, pdir, _ = project_dir(project_id)
    try:
        pdir = pdir.resolve()
        if pdir != root.resolve() and root.resolve() not in pdir.parents:
            return []
    except Exception:
        return []
    if not pdir.exists():
        return []
    jsonls = sorted(pdir.glob("*.jsonl"), key=lambda f: f.stat().st_mtime, reverse=True)
    out: list[dict] = []
    for jl in jsonls[:50]:
        try:
            st = jl.stat()
        except OSError:
            continue
        title = ""
        for o in _iter_head(jl, 80):
            if o.get("type") == "user":
                t = _text_of(o)
                if t and not t.lstrip().startswith(("<", "Caveat:")):
                    title = " ".join(t.split())[:90]
                    break
        out.append({"id": jl.stem, "ts": st.st_mtime, "size": st.st_size,
                    "title": title or "(empty conversation)", "active": False})
    # flag the conversation the Studio is actually continuing (pinned), not just the
    # most recently touched file — those differ when another tool wrote to this folder
    sid = active_session_id(project_id)
    marked = False
    if sid:
        for o in out:
            if o["id"] == sid:
                o["active"] = marked = True
                break
    if out and not marked:
        out[0]["active"] = True
    return out


def _result_text(block: dict):
    c = block.get("content")
    ok = not block.get("is_error", False)
    if isinstance(c, str):
        return c, ok
    if isinstance(c, list):
        return "\n".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text"), ok
    return "", ok


def _active_agent_count(pdir: Path) -> int:
    """How many subagents (Task tool) are writing transcripts right now."""
    now = time.time()
    n = 0
    try:
        for sd in pdir.iterdir():
            if not sd.is_dir() or sd.name == "memory":
                continue
            for ag in sd.rglob("agent-*.jsonl"):
                try:
                    if now - ag.stat().st_mtime <= AGENT_ACTIVE_WINDOW:
                        n += 1
                except OSError:
                    pass
    except OSError:
        pass
    return n


def _count_spawns(path: Path) -> int:
    """Agent/Task spawn calls recorded in one transcript. Pre-filters on raw bytes so only the
    handful of lines that could hold a tool_use are ever JSON-parsed — these files run to
    hundreds of KB each and this is called from the overview poll."""
    n = 0
    try:
        with open(path, "rb") as fh:
            for raw in fh:
                if b'"tool_use"' not in raw or (b'"Agent"' not in raw and b'"Task"' not in raw):
                    continue
                try:
                    o = json.loads(raw.decode("utf-8", "replace"))
                except Exception:
                    continue
                c = (o.get("message") or {}).get("content")
                if isinstance(c, list):
                    n += sum(1 for b in c if isinstance(b, dict) and b.get("type") == "tool_use"
                             and b.get("name") in ("Agent", "Task"))
    except OSError:
        pass
    return n


_SPAWN_CACHE: dict = {}


def _spawn_origin(pdir: Path) -> "tuple[int, int]":
    """(top_level, nested) agent spawns for this project's newest session.

    Transcripts carry NO parent->child link — an agent file records its own agentId and its TYPE
    ("general-purpose"), never who spawned it — so attribution is done by ORIGIN: spawn calls made
    by the main session are top-level; spawn calls made from inside an agent transcript are nested.
    That is what explains "I asked for 5 agents and 16 appeared": 5 top-level, and those 5 spawned
    11 more between them. Flat counting makes obedient fan-out look like a runaway."""
    try:
        sessions = list(pdir.glob("*.jsonl"))
        if not sessions:
            return 0, 0
        newest = max(sessions, key=lambda f: f.stat().st_mtime)
        sdir = pdir / newest.stem
        agents = list(sdir.rglob("agent-*.jsonl")) if sdir.is_dir() else []
        key = (str(newest), newest.stat().st_mtime_ns, len(agents),
               max((a.stat().st_mtime_ns for a in agents), default=0))
    except OSError:
        return 0, 0
    hit = _SPAWN_CACHE.get(key)
    if hit is not None:
        return hit
    val = (_count_spawns(newest), sum(_count_spawns(a) for a in agents))
    if len(_SPAWN_CACHE) > 8:
        _SPAWN_CACHE.clear()
    _SPAWN_CACHE[key] = val
    return val


_EMPTY_FEED = {"lines": [], "working": False, "tokens": 0, "agents_active": 0, "agent": "", "agent_log": ""}


_TAIL_CACHE: dict = {}          # (path, mtime_ns, size, kb) -> parsed entries
_TAIL_CACHE_MAX = 6


def _tail_entries_cached(p: Path, kb: int) -> list:
    """`_tail_entries` memoised on the file's exact identity (mtime_ns + size). The feed polls
    every ~300-900ms while a turn runs; between two polls the transcript is usually byte-identical,
    and re-reading + json-parsing megabytes of tail for an unchanged file is pure waste. Any write
    changes mtime_ns or size, so a stale hit is not possible."""
    try:
        st = p.stat()
        key = (str(p), st.st_mtime_ns, st.st_size, kb)
    except OSError:
        return _tail_entries(p, kb=kb)
    hit = _TAIL_CACHE.get(key)
    if hit is not None:
        return hit
    val = _tail_entries(p, kb=kb)
    if len(_TAIL_CACHE) >= _TAIL_CACHE_MAX:
        _TAIL_CACHE.clear()         # tiny, whole-file keyed — simplest correct eviction
    _TAIL_CACHE[key] = val
    return val


# the first line btw_hook.py writes into `additionalContext`; matched case-insensitively because
# the marker has been retyped more than once and a case slip silently hides every note again
_BTW_HOOK_MARK = "live side-note from the user"


def _btw_from_hook(entry: dict) -> str:
    """The user's own words out of a delivered /btw hook attachment, or ''.

    Shape (verified against a real transcript — the hook fields are NESTED, not top level):
        {"type":"attachment", "attachment":{"hookEvent":"PostToolUse", "toolUseID":…,
          "stdout":"{\\"hookSpecificOutput\\":{\\"additionalContext\\":\\"↪ LIVE side-note …\\"}}"}}
    The wrapper text around the note is instruction for the model, not something to show, so
    only the middle — between the marker line and the trailing "— Take it into account" — is kept."""
    att = entry.get("attachment")
    if not isinstance(att, dict) or str(att.get("hookEvent") or "") != "PostToolUse":
        return ""
    raw = att.get("stdout")
    if not isinstance(raw, str) or _BTW_HOOK_MARK not in raw.lower():
        return ""
    try:
        ctx = ((json.loads(raw) or {}).get("hookSpecificOutput") or {}).get("additionalContext") or ""
    except (json.JSONDecodeError, TypeError):
        return ""
    if _BTW_HOOK_MARK not in ctx.lower():
        return ""
    body = ctx.split("\n", 1)[1] if "\n" in ctx else ""
    cut = body.find("\n— Take it into account")
    if cut >= 0:
        body = body[:cut]
    return body.strip()


def _filter_kinds(events: list[dict], kinds: str) -> list[dict]:
    """Optional kind filter for the feed.

    The Prompts panel needs only `user` and `text` lines, but asked for the whole timeline —
    a 1.4 MB response every few seconds to display ~50 KB. Filtering server-side keeps the
    read window (and therefore how far back it reaches) exactly the same."""
    if not kinds:
        return events
    want = {k.strip() for k in kinds.split(",") if k.strip()}
    return [e for e in events if e.get("kind") in want] if want else events


def project_feed(project_id: str, limit: int = 150, session: str = "", kinds: str = "") -> dict:
    """Rich, Claude-Code-style event timeline from a project transcript: thinking
    (with token counts), messages, edits (with diffs), commands, todos, and tool
    results — plus live status (working now / active subagents) and any non-claude
    agent's stdout. ``session`` selects a specific conversation; default = newest."""
    root, pdir, _ = project_dir(project_id)
    try:
        pdir = pdir.resolve()
        if root.resolve() not in pdir.parents:
            return dict(_EMPTY_FEED)
    except Exception:
        return dict(_EMPTY_FEED)
    if not pdir.exists():
        return dict(_EMPTY_FEED)
    jsonls = list(pdir.glob("*.jsonl"))
    if not jsonls:
        return dict(_EMPTY_FEED)
    newest = None
    if session:
        cand = pdir / f"{os.path.basename(session)}.jsonl"
        if cand.exists() and cand.parent == pdir:
            newest = cand
    if newest is None:
        newest = active_transcript(project_id, jsonls)   # pinned conversation, not "last touched"
    kb = min(24576, 200 + limit * 8)  # up to ~24MB tail so "full history" gets the whole convo
    entries = _tail_entries_cached(newest, kb)
    events: list[dict] = []
    for o in entries:
        typ = o.get("type")
        ts = (o.get("timestamp") or "")[11:19]
        # A LIVE /btw is delivered by the PostToolUse hook, so the transcript records it as an
        # `attachment` carrying the hook's stdout — NOT as a `user` message. Every consumer that
        # filters on kind=="user" (the prompt history, above all) therefore dropped it forever.
        # Unwrap it back into a user line so the note appears where the user looks for it.
        if typ == "attachment":
            note = _btw_from_hook(o)
            if note:
                events.append({"kind": "user", "ts": ts, "text": note, "btw": True,
                               "id": o.get("uuid") or ""})
            continue
        m = o.get("message") or {}
        c = m.get("content")
        usage = m.get("usage") or {}
        out_tok = int(usage.get("output_tokens", 0) or 0)
        if typ == "user":
            uid = o.get("uuid") or ""   # lets the UI rewind the conversation to this message
            if isinstance(c, str) and c.strip():
                events.append({"kind": "user", "ts": ts, "text": _clean(c), "id": uid})
            elif isinstance(c, list):
                for b in c:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "text" and (b.get("text") or "").strip():
                        events.append({"kind": "user", "ts": ts, "text": _clean_md(b["text"]), "id": uid})
                    elif b.get("type") == "tool_result":
                        txt, ok = _result_text(b)
                        if txt.strip():
                            events.append({"kind": "result", "ts": ts, "ok": ok, "text": _clean_out(txt)})
        elif typ == "assistant" and isinstance(c, list):
            thought = False
            for b in c:
                if not isinstance(b, dict):
                    continue
                bt = b.get("type")
                if bt in ("thinking", "redacted_thinking"):
                    txt = _clean(b.get("thinking") or "")
                    # Claude redacts its chain of thought, so its blocks arrive EMPTY — collapse
                    # those into ONE "Thinking…" marker per turn (otherwise the feed fills with
                    # blank markers). Engines that DO return reasoning text (Qwen via DashScope)
                    # get every block through, or only the first slice would ever be visible.
                    if txt or not thought:
                        thought = True
                        ev = {"kind": "thinking", "ts": ts, "text": txt}
                        if out_tok:
                            ev["tokens"] = out_tok
                        events.append(ev)
                elif bt == "text" and (b.get("text") or "").strip():
                    ev = {"kind": "text", "ts": ts, "text": _clean_md(b["text"])}
                    # the MODEL stopped at its output limit — surface it, otherwise a genuinely
                    # cut-off answer is indistinguishable from a Studio display problem
                    if (m.get("stop_reason") or "") == "max_tokens":
                        ev["cut"] = True
                    events.append(ev)
                elif bt == "tool_use":
                    if b.get("name") in ("AskUserQuestion", "ExitPlanMode"):
                        events.append(_question_event(b, ts))
                    else:
                        events.append(_tool_event(b, ts))
        elif typ == "assistant" and isinstance(c, str) and c.strip():
            events.append({"kind": "text", "ts": ts, "text": _clean_md(c)})

    awaiting = _awaiting_input(entries)
    try:
        from . import cc_session
        last_ag = cc_session.last_agent(project_id)
        agent_log = cc_session.log_tail(project_id) if (last_ag and last_ag != "claude") else ""
        companions = cc_session.companion_state(project_id)
    except Exception:
        last_ag, agent_log, companions = "", "", {}
    # A /btw written but not yet consumed by the hook. Surfacing it makes the note visible the
    # INSTANT it is sent, instead of only at the next tool boundary. It disappears from here the
    # moment it is delivered, and reappears above as a real feed line — never both at once.
    btw_pending = ""
    try:
        from . import cc_session
        nf = cc_session._btw_note_file(project_id)
        if nf.exists():
            btw_pending = nf.read_text(encoding="utf-8").strip()
    except Exception:
        btw_pending = ""
    return {
        "btw_pending": btw_pending,
        "lines": _filter_kinds(events, kinds)[-limit:],
        "working": _is_working(entries, newest.stat().st_mtime, awaiting, project_id),
        "tokens": _turn_tokens(entries),
        "agents_active": _active_agent_count(pdir),
        "agent": last_ag,
        "agent_log": agent_log,
        "companions": companions,
    }


def open_in_editor(path: str, target: str = "vscode") -> dict:
    p = Path(path)
    if not p.exists():
        return {"ok": False, "error": f"path does not exist: {path}"}
    try:
        if target == "folder":
            if os.name == "nt":
                os.startfile(str(p))  # type: ignore[attr-defined]
            elif sys_is_mac():
                subprocess.Popen(["open", str(p)])
            else:
                subprocess.Popen(["xdg-open", str(p)])
            return {"ok": True, "opened": "folder"}
        # vscode
        import shutil
        code = shutil.which("code") or shutil.which("code.cmd")
        if not code and os.name == "nt":
            cand = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Microsoft VS Code" / "bin" / "code.cmd"
            if cand.exists():
                code = str(cand)
        if not code:
            # fall back to opening the folder
            if os.name == "nt":
                os.startfile(str(p))  # type: ignore[attr-defined]
            return {"ok": True, "opened": "folder", "note": "VS Code 'code' CLI not found; opened folder instead"}
        subprocess.Popen([code, str(p)], shell=(os.name == "nt"))
        return {"ok": True, "opened": "vscode"}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def sys_is_mac() -> bool:
    import sys
    return sys.platform == "darwin"
