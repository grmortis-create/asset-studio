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
        "id": "kimi",
        "name": "Kimi K3",
        "color": "#6a5cff",
        "streams": True,   # full Claude-Code-style streaming: own sessions, context meter, effort low→max
        "detect": None,    # replaced below — needs the claude CLI + a Moonshot API key
        "install_cmd": "Get an API key at platform.moonshot.ai, then paste it in Settings → API Keys → 'Moonshot / Kimi'",
        "install_url": "https://platform.moonshot.ai",
        "note": "Moonshot Kimi K3 (1M context) through the Claude Code engine — separate sessions & context "
                "from Claude, same live chat/effort/permission controls. Needs the Moonshot API key.",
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

def _kimi_detect() -> Optional[str]:
    """Kimi runs through the claude CLI against Moonshot's endpoint — 'installed' means
    the claude CLI exists AND the Moonshot API key is set."""
    exe = _claude_path()
    if not exe:
        return None
    try:
        from . import keychain
        return exe if keychain.has_key("moonshot") else None
    except Exception:
        return None


_BY_ID = {a["id"]: a for a in AGENTS}
_BY_ID["kimi"]["detect"] = _kimi_detect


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


# Codex reasoning-effort values its CLI accepts (-c model_reasoning_effort=...).
_CODEX_EFFORTS = {"minimal", "low", "medium", "high"}


def _codex_effort(effort: str) -> str:
    """Map the shared effort vocabulary onto Codex's reasoning levels ('' = leave default)."""
    e = (effort or "default").lower()
    if e in _CODEX_EFFORTS:
        return e
    if e in ("xhigh", "max", "ultracode"):
        return "high"
    return ""


def _codex_approval(mode: str) -> list[str]:
    """Map an approval/permission choice onto Codex sandbox + approval flags."""
    m = (mode or "").lower()
    if m in ("read-only", "readonly", "plan"):
        return ["-s", "read-only"]
    if m in ("yolo", "bypasspermissions", "danger-full-access"):
        return ["--dangerously-bypass-approvals-and-sandbox"]
    # Default: edit files in the workspace, low friction. This is `--full-auto`'s replacement —
    # the codex CLI now warns "`--full-auto` is deprecated; use `--sandbox workspace-write`".
    return ["-s", "workspace-write"]


def build_args(agent_id: str, exe: str, message: str, cwd: str,
               model: str = "default", effort: str = "default",
               permission_mode: str = "default") -> list[str]:
    """Build a headless one-shot command for a *non-claude* agent.

    Claude's command is built in :mod:`cc_session` (it has resume/effort/etc).
    Codex gets the same controls the chat exposes: model, reasoning effort, and an
    approval/sandbox mode.
    """
    if agent_id == "codex":
        args = [exe, "exec"]
        if model and model != "default":
            args += ["-m", model]
        eff = _codex_effort(effort)
        if eff:
            args += ["-c", f'model_reasoning_effort="{eff}"']
        args += _codex_approval(permission_mode)  # sandbox/approval (default: workspace-write)
        # Codex refuses to start outside a Git repo ("Not inside a trusted directory and
        # --skip-git-repo-check was not specified"), which would break every Studio project
        # folder that isn't a repo. Harmless inside one — it still uses git when present.
        args += ["--skip-git-repo-check", "-C", cwd, message]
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
