"""The localhost address the agent last gave in the chat, if that server still answers.

WHY (2026-11-22): the pane's "localhost" button found the project's dev server or its newest
built page by itself. The agent often runs something else: a Vite on another port, a `--mode
demo` build, a page with a query string ("http://localhost:5199/?mode=demo"). The agent writes
that address in its answer, and the button opened a different, older one.

`last_url()` reads the tail of the conversation the Studio shows for this project, newest
message first, and returns the last loopback URL an ASSISTANT message wrote whose port still
accepts a connection. The Studio's own port is never the answer.
"""
from __future__ import annotations

import json
import re
import socket
from pathlib import Path

URL_RE = re.compile(r"https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d{2,5}))?(?:/[^\s<>\"'`\])}]*)?",
                    re.IGNORECASE)
_TAIL = 768 * 1024
_SCAN = 400           # assistant messages, newest first


def _studio_port() -> int:
    import os
    try:
        from .config import settings
        return int(os.environ.get("ASSET_STUDIO_PORT") or settings.get("port") or 8777)
    except Exception:
        return 8777


def urls_in(text: str) -> list:
    """Every loopback URL in a text, in order, trailing punctuation removed. Pure."""
    out = []
    for m in URL_RE.finditer(text or ""):
        u = m.group(0).rstrip(".,;:!?*_")
        u = u.replace("0.0.0.0", "localhost")
        out.append(u)
    return out


def port_of(url: str) -> int:
    m = re.match(r"https?://(?:\[::1\]|[^/:]+)(?::(\d+))?", url, re.I)
    if m and m.group(1):
        return int(m.group(1))
    return 443 if url.lower().startswith("https") else 80


def alive(port: int, timeout: float = 0.35) -> bool:
    for host in ("127.0.0.1", "::1"):
        try:
            with socket.create_connection((host, port), timeout=timeout):
                return True
        except OSError:
            continue
    return False


def _texts(entry: dict) -> list:
    """The text an assistant message wrote. Tool calls and tool results are not "given"."""
    if entry.get("t") == "item":
        item = entry.get("item") or {}
        return [item.get("text", "")] if item.get("type") == "agentMessage" else []
    if entry.get("type") != "assistant":
        return []
    msg = entry.get("message") or {}
    content = msg.get("content")
    if isinstance(content, str):
        return [content]
    return [b.get("text", "") for b in (content or []) if isinstance(b, dict) and b.get("type") == "text"]


def pick(entries: list, is_alive, skip_ports: set) -> dict:
    """The newest URL in the newest assistant messages whose port answers. Pure (is_alive is
    passed in). `entries` are transcript lines, oldest first."""
    checked: dict = {}
    seen = 0
    for e in reversed(entries):
        texts = _texts(e)
        if not texts:
            continue
        seen += 1
        if seen > _SCAN:
            break
        for u in reversed(urls_in("\n".join(texts))):
            p = port_of(u)
            if p in skip_ports:
                continue
            if p not in checked:
                checked[p] = bool(is_alive(p))
            if checked[p]:
                return {"url": u, "port": p, "at": e.get("timestamp", "")}
    return {}


def _tail_entries(path: Path) -> list:
    try:
        size = path.stat().st_size
        with open(path, "rb") as fh:
            if size > _TAIL:
                fh.seek(size - _TAIL)
                fh.readline()                     # drop the partial first line
            raw = fh.read().decode("utf-8", errors="ignore")
    except OSError:
        return []
    out = []
    for line in raw.splitlines():
        if "http" not in line or ('"assistant"' not in line and '"agentMessage"' not in line):
            continue
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return out


def last_url(project_id: str, ports=None) -> dict:
    """{url, port, at} or {} — see the module note."""
    if not project_id:
        return {}
    from . import mission
    check = alive if ports is None else ports.__contains__
    if project_id.startswith("codex--"):
        from . import codex_app
        tid = codex_app._active_thread(codex_app.bare(project_id))
        return pick(_tail_entries(codex_app._log_path(tid)), check, {_studio_port()}) if tid else {}
    try:
        _root, pdir, _bare = mission.project_dir(project_id)
    except Exception:
        return {}
    if not pdir.exists():
        return {}
    jsonls = list(pdir.glob("*.jsonl"))
    t = mission.active_transcript(project_id, jsonls)
    if not t:
        return {}
    return pick(_tail_entries(t), check, {_studio_port()})
