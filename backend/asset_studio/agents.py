"""Pluggable AI coding-agent backends.

Claude Code is the primary agent — it writes a rich transcript that Mission
Control tails live. Other agents (OpenAI Codex, Gemini CLI, Cursor agent) are
optional: auto-detected on PATH and runnable headlessly inside a project folder.
The Studio doesn't bundle them; it detects what's installed and shows a one-line
install command for what's missing, so adding a new AI to the chat is trivial.

Adding a new agent = one entry in :data:`AGENTS` (id, name, detect, arg builder).
That's the whole "future-proof / install other AIs" surface.
"""
from __future__ import annotations

import shutil
from typing import Callable, Optional


def _claude_path() -> Optional[str]:
    # reuse the VSCode-extension-aware locator
    from . import cc_session
    return cc_session.find_claude()


def _which(*names: str) -> Callable[[], Optional[str]]:
    def f() -> Optional[str]:
        for n in names:
            p = shutil.which(n)
            if p:
                return p
        return None
    return f


# Each agent: how to detect it and how to build a one-shot headless command.
# ``streams`` = writes into a Claude-Code-style transcript the feed already tails.
AGENTS: list[dict] = [
    {
        "id": "claude",
        "name": "Claude Code",
        "color": "#d97757",
        "streams": True,
        "detect": _claude_path,
        "install_cmd": "npm install -g @anthropic-ai/claude-code",
        "install_url": "https://docs.claude.com/en/docs/claude-code",
        "note": "Primary agent — full live transcript, model/effort/permission controls.",
    },
    {
        "id": "codex",
        "name": "OpenAI Codex",
        "color": "#10a37f",
        "streams": False,
        "detect": _which("codex", "codex.cmd"),
        "install_cmd": "npm install -g @openai/codex",
        "install_url": "https://developers.openai.com/codex/cli",
        "note": "Runs `codex exec` headless in the project folder. Output shows in the agent console.",
    },
    {
        "id": "gemini",
        "name": "Gemini CLI",
        "color": "#4285f4",
        "streams": False,
        "detect": _which("gemini", "gemini.cmd"),
        "install_cmd": "npm install -g @google/gemini-cli",
        "install_url": "https://github.com/google-gemini/gemini-cli",
        "note": "Runs `gemini -p` headless in the project folder.",
    },
    {
        "id": "cursor",
        "name": "Cursor Agent",
        "color": "#9ca3af",
        "streams": False,
        "detect": _which("cursor-agent", "cursor-agent.cmd"),
        "install_cmd": "curl https://cursor.com/install -fsS | bash",
        "install_url": "https://docs.cursor.com/en/cli/overview",
        "note": "Runs `cursor-agent -p --force` headless in the project folder. Flags are best-effort (verify per CLI version).",
    },
]

_BY_ID = {a["id"]: a for a in AGENTS}


def spec(agent_id: str) -> Optional[dict]:
    return _BY_ID.get(agent_id)


def detect(agent_id: str) -> Optional[str]:
    a = _BY_ID.get(agent_id)
    if not a:
        return None
    try:
        return a["detect"]()
    except Exception:
        return None


def list_agents() -> list[dict]:
    out = []
    for a in AGENTS:
        try:
            path = a["detect"]()
        except Exception:
            path = None
        out.append({
            "id": a["id"], "name": a["name"], "color": a["color"],
            "available": bool(path), "path": path or "",
            "streams": a["streams"], "note": a.get("note", ""),
            "install_cmd": a["install_cmd"], "install_url": a["install_url"],
        })
    return out


def build_args(agent_id: str, exe: str, message: str, cwd: str,
               model: str = "default", effort: str = "default") -> list[str]:
    """Build a headless one-shot command for a *non-claude* agent.

    Claude's command is built in :mod:`cc_session` (it has resume/effort/etc).
    """
    if agent_id == "codex":
        args = [exe, "exec"]
        if model and model != "default":
            args += ["-m", model]
        # full-auto so it can actually edit files in the project, scoped to cwd
        args += ["--full-auto", "-C", cwd, message]
        return args
    if agent_id == "gemini":
        args = [exe]
        if model and model != "default":
            args += ["-m", model]
        args += ["-y", "-p", message]  # -y = auto-approve tool calls
        return args
    if agent_id == "cursor":
        args = [exe, "-p", message, "--force"]
        if model and model != "default":
            args += ["-m", model]
        return args
    # unknown → best effort: pass the prompt as the sole arg
    return [exe, message]
