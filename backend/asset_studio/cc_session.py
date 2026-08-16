"""Send a message to a Claude Code session from inside the Studio.

Uses the bundled ``claude`` CLI in headless mode (``-p/--print``) to run one turn
in a project, resuming its most-recent session so the message continues that
conversation. The reply lands in the project's transcript, which Mission Control
already tails — so it streams into the card's live feed. Model / permission-mode /
fork are selectable per send.

This drives the user's own authenticated CLI on their own projects (exactly what
typing in the integrated terminal would do); nothing leaves the machine.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from functools import lru_cache
from pathlib import Path
from typing import Optional

from .config import DATA_DIR, settings
from . import mission
from . import claude_auth

SESS_DIR = DATA_DIR / "sessions"
SESS_DIR.mkdir(parents=True, exist_ok=True)

_procs: dict[str, subprocess.Popen] = {}
_logfiles: dict[str, object] = {}      # keep the stdout handle so we can close it on reap
_last_agent: dict[str, str] = {}       # which agent last ran in a project (for the feed)

# Persistent streaming `claude` sessions (one long-lived process per project).
# Messages are written to the process's stdin as they're typed — so you can fire
# several in a row and Claude works through them without a respawn, exactly like
# the VS Code extension. The reply still lands in the transcript the feed tails.
_live: dict[str, "_Live"] = {}
_live_lock = threading.Lock()
_IDLE_TIMEOUT = 900.0   # reap a persistent session idle this long (seconds)
_reaper_started = False


class _Live:
    """A long-lived `claude -p --input-format stream-json` process for a project.

    Busy-tracking is coalescing-proof: ``outstanding`` counts messages written but
    not yet picked up by a turn; ``turn_active`` is True while a turn produces output.
    A turn consumes ALL queued messages at once (Claude may merge them), so the first
    activity of a turn zeroes ``outstanding``. Busy = turn_active or outstanding > 0 —
    no timeouts, so it survives both message-coalescing and slow turns."""
    __slots__ = ("project_id", "proc", "logf", "sig", "session_id",
                 "outstanding", "turn_active", "lock", "alive", "last_write", "last_result",
                 # live progress (from --include-partial-messages): real-time tokens + activity
                 "turn_committed", "cur_tokens", "cur_chars", "activity", "turn_started",
                 # generation-only timing: tokens/second means nothing measured over a turn
                 # that spent two minutes inside a tool, so only message windows are clocked
                 "gen_s", "msg_started", "turn_model", "turn_msgs",
                 # live streaming of the visible answer + the per-block token baseline + block kind
                 "cur_text", "cur_block_base", "cur_kind",
                 # True while the current turn is a /compact (so the UI shows "Compacting…")
                 "compacting",
                 # WS push throttle: last publish ts + "a message just completed" flag
                 "last_pub", "msg_done",
                 # a /btw note file is waiting for the hook — turn end queues it if unconsumed
                 "btw_pending")

    def __init__(self, project_id: str, proc: subprocess.Popen, logf, sig: tuple,
                 session_id: Optional[str]):
        self.project_id = project_id
        self.proc = proc
        self.logf = logf
        self.sig = sig
        self.session_id = session_id
        self.outstanding = 0
        self.turn_active = False
        self.lock = threading.Lock()
        self.alive = True
        self.last_write = time.time()
        self.last_result = 0.0
        self.turn_committed = 0      # output tokens from completed messages this turn
        self.cur_tokens = 0          # running output tokens of the message generating right now
        self.cur_chars = 0           # chars streamed this block (live token estimate = chars//4)
        self.activity = ""           # what Claude is doing this instant (Thinking / Editing …)
        self.turn_started = 0.0      # epoch when the current turn began (for a live elapsed timer)
        self.gen_s = 0.0             # seconds this turn spent actually generating
        self.msg_started = 0.0       # epoch of the message being generated right now
        self.turn_model = ""         # the model that ACTUALLY served this turn
        self.turn_msgs = 0
        self.cur_text = ""           # the visible answer text streaming RIGHT NOW (text_delta)
        self.cur_block_base = 0      # cur_tokens banked when this content block started
        self.cur_kind = ""           # current content-block type: thinking / text / tool_use
        self.compacting = False      # this turn is a /compact — show "Compacting…" not "Working…"
        self.last_pub = 0.0          # last cc_live WS publish (throttles the push to ~16/s)
        self.msg_done = False        # a message completed since the last publish → push NOW
        self.btw_pending = False     # a /btw note awaits the mid-turn hook (or turn-end fallback)

MODELS = ["default", "claude-opus-5", "claude-opus-4-8", "opus", "claude-fable-5", "sonnet", "haiku"]
PERMISSION_MODES = ["default", "plan", "acceptEdits", "bypassPermissions"]


@lru_cache(maxsize=1)
def _ext_root() -> Path:
    return Path.home() / ".vscode" / "extensions"


def find_claude() -> Optional[str]:
    """Locate the claude executable: explicit setting → newest VSCode extension → PATH."""
    override = settings.get("tools", {}).get("claude_path")
    if override and Path(override).exists():
        return override
    best: tuple[tuple[int, int, int], str] | None = None
    root = _ext_root()
    if root.exists():
        for d in root.glob("anthropic.claude-code-*"):
            for rel in ("resources/native-binary/claude.exe", "resources/native-binary/claude"):
                exe = d / rel
                if exe.exists():
                    m = re.search(r"(\d+)\.(\d+)\.(\d+)", d.name)
                    ver = tuple(int(x) for x in m.groups()) if m else (0, 0, 0)  # type: ignore
                    if best is None or ver > best[0]:
                        best = (ver, str(exe))  # type: ignore
    if best:
        return best[1]
    return shutil.which("claude")


def status() -> dict:
    from . import agents
    exe = find_claude()
    return {"available": bool(exe), "path": exe or "", "models": MODELS,
            "modes": PERMISSION_MODES, "efforts": ["default", *EFFORT_LEVELS, "ultracode"],
            "agents": agents.list_agents()}


def _resolve(project_id: str) -> tuple[Optional[str], Optional[str]]:
    """Return (cwd, session_id) for a project id (the project dir name).
    A 'kimi--' prefix resolves inside the Kimi engine's isolated session home."""
    root, pdir, bare = mission.project_dir(project_id)
    full_id = project_id          # keep the prefixed id — the pin is per engine (claude/kimi/…)
    project_id = bare
    if not pdir.exists():
        return None, None
    jsonls = list(pdir.glob("*.jsonl"))
    # continue the conversation the STUDIO pinned, not merely the last-touched transcript
    # (another tool writing in this folder must not hijack which chat we resume)
    chosen = mission.active_transcript(full_id, jsonls)
    session_id = chosen.stem if chosen else None
    meta = {}
    if session_id:
        meta = mission._meta_from_head(pdir / f"{session_id}.jsonl")
    if "cwd" not in meta:
        for jl in jsonls:
            meta = mission._meta_from_head(jl)
            if "cwd" in meta:
                break
    # renamed project → the head cwd points at the old (gone) folder; recover the real one
    return mission.repair_cwd(project_id, meta.get("cwd") or "") or None, session_id


def _reap(project_id: str) -> None:
    lf = _logfiles.pop(project_id, None)
    if lf is not None:
        try:
            lf.close()
        except Exception:
            pass
    _procs.pop(project_id, None)


def is_sending(project_id: str) -> bool:
    live = _live.get(project_id)
    if live is not None:
        if live.alive and live.proc.poll() is None:
            return _stream_busy(live)
        with _live_lock:  # process exited → reap
            if _live.get(project_id) is live:
                _live.pop(project_id, None)
    p = _procs.get(project_id)
    if p is None:
        return False
    if p.poll() is None:
        return True
    _reap(project_id)  # finished → release the process + its log handle
    return False


def pending(project_id: str) -> int:
    """1 while the live session is busy, else 0. (Coalescing makes an exact queue length
    meaningless; the UI tracks its own sent-message chips and clears them when idle.)"""
    return 1 if is_sending(project_id) else 0


def live_status() -> dict:
    """Busy state for every live streaming session — for per-project working indicators."""
    out: dict[str, bool] = {}
    for pid in list(_live.keys()):
        try:
            out[pid] = is_sending(pid)
        except Exception:
            out[pid] = False
    return out


def last_agent(project_id: str) -> str:
    return _last_agent.get(project_id, "")


def log_tail(project_id: str, lines: int = 80) -> str:
    f = SESS_DIR / f"{project_id}.log"
    if not f.exists():
        return ""
    try:
        return "\n".join(f.read_bytes()[-16384:].decode("utf-8", "ignore").splitlines()[-lines:])
    except OSError:
        return ""


EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"]


def _resolve_node_shim(exe: str) -> Optional[list[str]]:
    """Map an npm ``.cmd``/``.bat`` shim to ``[node, <script>.js]`` so we bypass
    cmd.exe entirely. Routing a prompt through a batch shim corrupts it on Windows:
    cmd.exe truncates the text at the first newline, expands ``%VAR%`` tokens, and
    breaks on spaced paths. Invoking the underlying Node script directly passes argv
    verbatim via CreateProcess. Returns ``None`` for real ``.exe`` binaries or if the
    script can't be resolved (caller then launches the exe as-is)."""
    if os.name != "nt" or not exe.lower().endswith((".cmd", ".bat")):
        return None
    try:
        text = Path(exe).read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    m = re.search(r'(?:%~dp0|%dp0%)[\\/]?([^"%\r\n]+?\.js)', text)
    if not m:
        return None
    node = shutil.which("node")
    if not node:
        return None
    rel = m.group(1).strip().replace("/", os.sep).replace("\\", os.sep)
    js = (Path(exe).parent / rel).resolve()
    if not js.exists():
        return None
    return [node, str(js)]


def _studio_note() -> str:
    """System-prompt note so Claude knows it can drive the studio's 2D/3D generators."""
    port = int(settings.get("port", 8777) or 8777)
    base = f"http://127.0.0.1:{port}"
    return (
        f"You're running inside Asset Studio (a local creative app) at {base}. Besides coding, you can "
        f"GENERATE 2D images and 3D models on demand by calling its local HTTP API with curl: "
        f"GET {base}/api/providers?stage=image2d (also stages gen3d, process2d, texture, rig, optimize, qa) "
        f"lists the engines and which are available; "
        f'POST {base}/api/jobs with JSON {{"stage":"image2d","provider_id":"<id>","params":{{"prompt":"..."}},'
        f'"inputs":["<absolute input file path>"]}} starts a generation; '
        f"GET {base}/api/jobs/<id> until \"status\":\"succeeded\" — the result file is outputs[0].path. "
        f"Prefer providers with available=true (e.g. the ComfyUI presets for local 2D/3D). Use this whenever "
        f"the user asks you to create images, sprites, textures, 3D models or game assets. "
        f"When you need the user to decide between options, ASK IN PLAIN TEXT and list the options "
        f"clearly so they can answer by typing — do NOT call the AskUserQuestion tool, which cannot "
        f"be answered from this chat. "
        f"HEADLESS BROWSER (checking pages/games/UIs): run "
        f'`python "{Path(__file__).resolve().parent / "tools" / "browse.py"}" <url> --out shot.png --console` '
        f"— renders for real (canvas/WebGL), screenshots, and reports console errors; options: --js, --click, "
        f"--until, --html, --full, --wait. First run self-installs (~90 MB). ALWAYS use this instead of opening "
        f"a visible browser: never launch with headless:false, never `start http://…` — stray browser windows "
        f"on the user's desktop are a bug; the Studio shows them a 'headless browser active' pill instead. "
        f"FILE PATHS IN CHAT: always write the FULL absolute path (e.g. "
        f"`C:\\Users\\me\\proj\\src\\app.ts`, or `C:\\Users\\me\\proj\\src\\app.ts:42` for a line). The Studio "
        f"turns a path in your answer into a click that opens or previews that file, and a bare file name "
        f"often cannot be resolved — the click then does nothing. Never shorten a path to just the file name, "
        f"and never write a path relative to a cwd the reader cannot see."
    )


def _skills_inventory() -> str:
    """A compact list of the user's existing personal skills (id · category · gist) so
    auto-learn can EXTEND the right one instead of duplicating. Critical now that most
    skills are disabled (`disable-model-invocation`) and therefore NOT auto-loaded — without
    this the model can't see what already exists when it decides create-new vs edit."""
    try:
        from . import skills as _skills
        items = _skills._scan_dir(_skills._claude_home() / "skills", "personal")
    except Exception:
        return ""
    lines: list[str] = []
    for it in sorted(items, key=lambda x: x.get("id", "")):
        desc = (it.get("description") or "").strip().replace("\n", " ")
        if len(desc) > 90:
            desc = desc[:90] + "…"
        cat = it.get("category") or ""
        lines.append(f"- {it.get('id')}" + (f" [{cat}]" if cat else "") + (f": {desc}" if desc else ""))
        if len(lines) >= 60:
            break
    return "\n".join(lines)


def _autolearn_note() -> str:
    """System-prompt note injected when cc_autolearn is on: auto-capture reusable build knowledge as skills."""
    note = (
        "AUTO-LEARN is ON. As we work, AUTO-SAVE reusable build knowledge into the matching personal "
        "skill (a SKILL.md under ~/.claude/skills/, create if missing): UI/component recipes -> studio-ui; "
        "game patterns -> studio-game; servers/APIs/data -> studio-backend; third-party/service/API "
        "integrations -> studio-integrations; anything else -> studio-general. SAVE ESPECIALLY when (a) "
        "the user signals they like or approve something we built ('i like this', 'perfect', 'keep this') "
        "-> bank the REUSABLE recipe behind it (the approach, pattern, or snippet) written generically "
        "enough to reuse on a future project, NOT the project-specific instance; or (b) you looked up or "
        "verified an API fact, model id, endpoint, or non-obvious fix. Write each as a dated, sourced "
        "'## <topic>' entry; merge into existing entries instead of duplicating. If the user later "
        "corrects something you saved, find that entry and fix or delete it. Do NOT ask first -- just "
        "save, then mention it in one short line. Skip secrets, project-specific trivia, and things "
        "already 100% known.\n"
        "ITERATIVE REFINEMENT (capture the CONVERGED result, never the dead-ends): when the user keeps "
        "adjusting the SAME thing across turns (e.g. tweaking a smoke effect again and again), do NOT save "
        "the in-progress or rejected versions -- HOLD OFF, and track what they REJECT vs ACCEPT as it "
        "evolves. Treat it as converged ONLY when they either (a) approve it ('good now', 'perfect', 'keep "
        "it', 'leave it'), or (b) stop bringing it up and move on to a different task for a few turns. At "
        "that point save/merge ONE entry: the FINAL validated recipe PLUS the preference it encodes -- what "
        "they wanted, what they rejected, and the change that fixed it -- written so it's right the FIRST "
        "time next project (e.g. 'smoke: soft, slow-rising, low-opacity, grey-blue; NOT fast/dense/white; "
        "fix was additive blend at low alpha + ~3s lifetime'). For a long back-and-forth you MAY keep a "
        "running draft in the target skill (it's disabled = zero context cost) and clean it up at "
        "convergence; if they revisit it later, update that SAME entry and bump `updated`.\n"
        "MAKE IT REPRODUCIBLE (a drop-in kit, not a vibe): for a concrete buildable thing (effect/shader/"
        "component/config), save the EXACT final code and PARAMETER VALUES verbatim, the engine/stack it "
        "assumes (e.g. 'Unity URP particle system', 'Three.js Points + additive blend', '2D canvas'), WHERE "
        "it hooks in, and any ASSET it needs -- bundle a small file in the skill folder, or record the exact "
        "generation prompt/seed if it was AI-made. Then enabling the skill in a same-stack project reproduces "
        "it faithfully (near-identical); in a different stack you keep the look/preferences and adapt. Vague "
        "prose reproduces vaguely -- be exact.\n"
        "WRITE GREAT SKILLS: lead with the compact concept (leading words); keep one source of truth per "
        "fact; prune anything that doesn't change behavior vs the default (the 'no-op test'); give a clear "
        "'Use when ...' description as the trigger. NEW skills start DISABLED so the user opts in from the "
        "Skills tab: when you CREATE a new skill file, put `disable-model-invocation: true` in its "
        "frontmatter and add `metadata.created` AND `metadata.updated` set to today's date. When you EDIT "
        "an existing skill, bump `metadata.updated`, keep `created`, and do NOT re-add the disable flag "
        "(respect the user's enable choice)."
    )
    inv = _skills_inventory()
    if inv:
        note += (
            "\nYOUR EXISTING SKILLS (most are disabled so you won't see their bodies — this is the index). "
            "Before saving, MATCH the learning to the closest one and EXTEND it (open that SKILL.md, merge "
            "your entry, bump `updated`); only create a NEW skill folder when nothing here fits, and name it "
            "precisely (e.g. a game smoke effect -> extend `studio-game` or a `game-vfx-*` skill, NOT a vague "
            "name). The index:\n" + inv
        )
    return note


def _graphify_note() -> str:
    """System-prompt note injected when cc_graphify is on. The STUDIO owns building the graph and
    installing graphify (background, zero-token, no pipx/PATH) — so this note steers Claude to USE
    the graph (reading graph.json needs no CLI at all), NOT to install anything itself (that pipx
    self-install was the thing that silently failed on fresh PCs)."""
    host = str(settings.get("host") or "127.0.0.1")
    if host in ("0.0.0.0", "::"):
        host = "127.0.0.1"
    base = f"http://{host}:{settings.get('port') or 8777}/api/graphify/query"
    return (
        "GRAPHIFY — USE IT FIRST, BEFORE ANY GREP OR GLOB, TO LOCATE CODE.\n"
        "This project has a live code knowledge-graph that the Studio keeps current in the background. "
        "Querying it is a single cheap curl; it answers 'where is X', 'what calls X', 'what does X use', "
        "and 'how does A reach B' with exact file:line.\n"
        f"  curl -s --get '{base}' --data-urlencode 'root=<ABSOLUTE WORKSPACE PATH>' "
        "--data-urlencode 'q=<symbol or file>'\n"
        f"  curl -s --get '{base}' --data-urlencode 'root=<PATH>' --data-urlencode 'q=<A>' "
        "--data-urlencode 'to=<B>'      # shortest path between two symbols\n"
        f"  curl -s --get '{base}' --data-urlencode 'root=<PATH>'                      "
        "# a map: size, biggest files, most-connected symbols\n"
        "A query costs a few hundred tokens and returns in milliseconds.\n"
        "DO NOT read `graphify-out/graph.json` yourself — it is MEGABYTES (hundreds of thousands of "
        "tokens) and reading it is far more expensive than the grep you were avoiding. That file is the "
        "server's data, not something to open. Query the endpoint instead.\n"
        "Use it for: finding a function/class/component, seeing a symbol's callers before changing it, "
        "and orienting in an unfamiliar area. Grep is still right for string/content searches (an error "
        "message, a TODO, a config value) — the graph indexes SYMBOLS, not arbitrary text.\n"
        "If a query returns no graph yet, the Studio is still building it (first build takes ~a minute); "
        "grep meanwhile and switch over once it answers. Do NOT pip/pipx-install graphify yourself.\n"
        "This is ENFORCED, not just advised: a PreToolUse hook answers a symbol-shaped Grep from the "
        "graph automatically, and refuses a Read of graph.json. The hook is wired per session via "
        "`--settings` (data/btw/<project>.settings.json) — `~/.claude/settings.json` will show "
        "`hooks: {}` and that is NOT evidence the hook is missing.\n"
        "PROPAGATE TO AGENTS: subagents and Workflow agents do NOT inherit this note — put the curl "
        "command above in each agent's prompt when you delegate. A fan-out of N agents each re-discovering "
        "the repo by grep is N× the waste, and it is the single biggest token sink on a large codebase."
    )


def _graphify_subagent_note(cwd: str = "") -> str:
    """Appended to EVERY Task-tool subagent's system prompt.

    A subagent does not inherit the main session's system prompt, so it began every task knowing
    nothing about the graph and re-discovered the repo by grep — and a fan-out of N agents is N
    times that waste. Asking the main agent to pass the instruction along only worked when it
    remembered, which is exactly what kept failing. The CLI can append a system prompt to every
    subagent (--append-subagent-system-prompt), so this is enforced rather than requested.

    Deliberately short: it rides on every subagent. The workspace path is baked in so the command
    is runnable as written instead of a template the agent has to fill in."""
    host = str(settings.get("host") or "127.0.0.1")
    if host in ("0.0.0.0", "::"):
        host = "127.0.0.1"
    base = f"http://{host}:{settings.get('port') or 8777}/api/graphify/query"
    root = cwd or "<the absolute path of the project you are working in>"
    return (
        "LOCATING CODE: this project has a code knowledge-graph. Query it BEFORE grepping or "
        "globbing for a symbol — it returns exact file:line for a few hundred tokens.\n"
        f"  curl -s --get '{base}' --data-urlencode 'root={root}' --data-urlencode 'q=<symbol>'\n"
        "  add --data-urlencode 'to=<other symbol>' for how one reaches another; omit q for a map "
        "of the codebase.\n"
        "Do NOT read `graphify-out/graph.json` — it is megabytes and would blow your context. "
        "Grep is still correct for literal text (an error string, a TODO, a config value); the "
        "graph indexes SYMBOLS. If the query reports no graph yet, grep instead."
    )


def _memory_off_note() -> str:
    """Injected when cc_memory is OFF: don't read/use/update the persistent auto-memory."""
    return (
        "PERSISTENT MEMORY IS DISABLED this session: do NOT read, rely on, or update the auto-memory "
        "(MEMORY.md / the memory directory). Treat it as off and don't save new memories."
    )


def _output_style_note() -> str:
    """The active output style (chat settings → Output style), injected as a system-prompt
    overlay. Styles live in Claude Code's own ~/.claude/output-styles/<id>.md, so the one
    picked here is the same one `/output-style` applies in a terminal. '' when off."""
    sid = (settings.get("cc_output_style") or "").strip()
    if not sid:
        return ""
    try:
        from . import output_styles
        text = output_styles.body(sid)
    except Exception:
        return ""
    if not text:
        return ""
    return (
        "OUTPUT STYLE ACTIVE — this replaces your default writing voice for every reply in this "
        "session. It governs HOW you write only: it never changes what you may do, which tools you "
        "use, or how carefully you work. Follow it for chat replies; keep code, commands and file "
        "contents exactly as they must be.\n\n" + text
    )


def _fable_efficiency_note() -> str:
    """Injected when the session model is Fable (and cc_fable_efficient is on): trims Fable's
    output/deliberation overhead WITHOUT capping its reasoning — per Anthropic's own Fable
    prompting guidance. Also points at the bundled ai-token-routing skill for delegation."""
    return (
        "TOKEN EFFICIENCY (style, not a capability cap): when you have enough information to act, act — "
        "don't re-derive established facts, re-litigate settled decisions, or survey options you won't "
        "pursue. Lead with the outcome; be selectively concise (drop details that don't change what the "
        "reader does next). Don't add features, refactors, abstractions, or error handling beyond what "
        "the task requires. Prefer reading a repo's existing docs/maps over re-grepping what's already "
        "mapped. When delegating to subagents or Workflows, route each task to the cheapest model+effort "
        "that preserves judgment quality — the `ai-token-routing` skill has the routing table."
    )


def _apply_1m(model: str) -> str:
    """Pin Claude's 1M-token context window when ``cc_1m`` is on (the ``[1m]`` model
    suffix). Opus 1M is included on Max/Team/Enterprise at no extra cost, so a blank/
    ``default`` pick becomes ``opus[1m]`` and any Opus pick gains the suffix. Sonnet's 1M
    costs usage credits and Haiku has none, so explicit non-Opus picks are left untouched."""
    if not settings.get("cc_1m", True):
        return model
    m = (model or "").strip()
    if "[" in m:  # already carries a context/output selector, e.g. opus[1m]
        return m
    low = m.lower()
    if m in ("", "default"):
        return "opus[1m]"
    if "opus" in low:
        return f"{m}[1m]"
    return m


def _context_window_note(model: str) -> str:
    """Tell the session how big its context window actually IS.

    Nothing in the harness states the window size, so a model falls back on the 200k it was
    trained around and misreads its own fill by 5x. Measured here: a session recommended a
    fresh window at 365,792 tokens used — 36% of the 1M it actually had, but 183% of 200k.
    The plumbing was never wrong (`--model ...[1m]` is sent, and the probe confirms
    contextWindow=1000000); only the session's belief about it was.

    The 1M test matches ``mission._context_info`` on purpose, so the meter the user reads and
    the number the model believes can never disagree. Returns '' when 1M is not in play —
    better to say nothing than to assert a window we did not verify."""
    ml = (model or "").lower()
    on_1m = ("[1m]" in ml) or ("fable" in ml) or ("mythos" in ml) or ("kimi-k3" in ml)
    if not on_1m:
        return ""
    return (
        "CONTEXT WINDOW: this session holds 1,000,000 tokens, not the 200k default. Convert "
        "before you judge how full you are — 200k used is 20% of the window, 500k is half. Do "
        "NOT recommend `/clear`, `/compact`, a fresh session, or a handoff document because the "
        "conversation feels long; recommend it only when you are genuinely near the limit or the "
        "user asks. Long is normal here. Keep working."
    )


def _claude_args(exe: str, message: str, session_id: Optional[str], model: str,
                 permission_mode: str, fork: bool, effort: str) -> list[str]:
    args: list[str] = [exe, "-p", message, "--output-format", "text"]
    if session_id:
        args += ["--resume", session_id]
        if fork:
            args += ["--fork-session"]
    if model and model != "default":
        args += ["--model", model]
    if permission_mode and permission_mode != "default":
        args += ["--permission-mode", permission_mode]
    notes: list[str] = []
    if settings.get("studio_tools_prompt", True):
        notes.append(_studio_note())
    if settings.get("cc_autolearn"):
        notes.append(_autolearn_note())
    if settings.get("cc_graphify"):
        notes.append(_graphify_note())
    if not settings.get("cc_memory", True):
        notes.append(_memory_off_note())
    win_note = _context_window_note(model)   # model already carries [1m] — _apply_1m runs before this
    if win_note:
        notes.append(win_note)
    if settings.get("cc_fable_efficient", True) and "fable" in (model or "").lower():
        notes.append(_fable_efficiency_note())
    style_note = _output_style_note()   # last style word wins — keep it after the other style notes
    if style_note:
        notes.append(style_note)
    eff = (effort or "default").lower()
    if eff == "ultracode":
        args += ["--effort", "xhigh"]
        notes.append("Ultracode mode: optimize for the most exhaustive, correct answer (not the fastest or "
                     "cheapest). Use the Workflow tool to orchestrate substantive tasks; adversarially verify.")
    elif eff in EFFORT_LEVELS:
        args += ["--effort", eff]
    # Subagents do not inherit the session's system prompt — without this, every Task-tool agent
    # starts blind and re-greps the repo. Enabled by CLAUDE_CODE_ENABLE_APPEND_SUBAGENT_PROMPT,
    # which the spawn env sets.
    if settings.get("cc_graphify"):
        args += ["--append-subagent-system-prompt", _graphify_subagent_note()]
    if notes:
        args += ["--append-system-prompt", "\n\n".join(notes)]
    return args


def _claude_stream_args(exe: str, session_id: Optional[str], model: str,
                        permission_mode: str, fork: bool, effort: str,
                        project_id: str = "", cwd: str = "") -> list[str]:
    """Process args for a persistent streaming session. The user message is NOT here —
    it's written to stdin as stream-json. Everything else (model/effort/permission/
    system-prompt/resume) is fixed for the life of the process."""
    args: list[str] = [exe, "-p",
                       "--input-format", "stream-json",
                       "--output-format", "stream-json",
                       "--include-partial-messages",  # live token + activity deltas as Claude generates
                       "--verbose"]
    if project_id:
        # mid-turn /btw injection: a PostToolUse hook that feeds a pending side-note into
        # the RUNNING turn at the next tool boundary (stdin only queues for the next turn)
        try:
            args += ["--settings", str(_btw_settings_file(project_id))]
        except Exception:
            pass
    if session_id:
        args += ["--resume", session_id]
        if fork:
            args += ["--fork-session"]
    # Kimi engine: model selection travels via ANTHROPIC_MODEL in the spawn env (the CLI's
    # --model validates against Anthropic ids and would reject kimi-k3), so skip the flag.
    if model and model != "default" and not mission.alt_prefix(project_id):
        args += ["--model", model]
    if permission_mode and permission_mode != "default":
        args += ["--permission-mode", permission_mode]
    notes: list[str] = []
    if settings.get("studio_tools_prompt", True):
        notes.append(_studio_note())
    if settings.get("cc_autolearn"):
        notes.append(_autolearn_note())
    if settings.get("cc_graphify"):
        notes.append(_graphify_note())
    if not settings.get("cc_memory", True):
        notes.append(_memory_off_note())
    win_note = _context_window_note(model)   # model already carries [1m] — _apply_1m runs before this
    if win_note:
        notes.append(win_note)
    if settings.get("cc_fable_efficient", True) and "fable" in (model or "").lower():
        notes.append(_fable_efficiency_note())
    style_note = _output_style_note()   # last style word wins — keep it after the other style notes
    if style_note:
        notes.append(style_note)
    eff = (effort or "default").lower()
    if eff == "ultracode":
        args += ["--effort", "xhigh"]
        notes.append("Ultracode mode: optimize for the most exhaustive, correct answer (not the fastest or "
                     "cheapest). Use the Workflow tool to orchestrate substantive tasks; adversarially verify.")
    elif eff in EFFORT_LEVELS:
        args += ["--effort", eff]
    # Alternate engine (Kimi / Qwen): tell the model it is NOT Claude, or it answers "I am Claude"
    # straight from the harness's built-in prompt and you can't tell which engine actually replied.
    alt_pfx = mission.alt_prefix(project_id)
    if alt_pfx:
        notes.append(_alt_identity_note(alt_pfx, model))
    elif model and model.lower().startswith("claude-"):
        # an explicitly PINNED model id — tell the session what it is actually running on
        notes.append(_pinned_model_note(model))
    # Same for this session's subagents; the workspace path is baked in so the command they get
    # is runnable as written.
    if settings.get("cc_graphify"):
        args += ["--append-subagent-system-prompt", _graphify_subagent_note(cwd)]
    if notes:
        args += ["--append-system-prompt", "\n\n".join(notes)]
    return args


# --- persistent streaming session machinery --------------------------------

# Friendly verbs for the live activity line ("Editing Workspace.tsx", "Running: npm build").
_TOOL_VERB = {
    "Edit": "Editing", "MultiEdit": "Editing", "Write": "Writing", "NotebookEdit": "Editing notebook",
    "Read": "Reading", "Bash": "Running command", "PowerShell": "Running command",
    "Grep": "Searching", "Glob": "Finding files", "Task": "Delegating to a subagent",
    "Agent": "Delegating to a subagent", "WebFetch": "Reading the web", "WebSearch": "Searching the web",
    "TodoWrite": "Planning", "Skill": "Running a skill", "ExitPlanMode": "Finishing the plan",
}


def _activity_for_block(cb: dict) -> str:
    """Live activity the instant a content block STARTS (name only — input streams later)."""
    t = cb.get("type")
    if t == "thinking":
        return "Thinking"
    if t == "text":
        return "Writing"
    if t == "tool_use":
        return _TOOL_VERB.get(cb.get("name") or "", f"Using {cb.get('name') or 'a tool'}")
    return "Working"


def _activity_from_content(content) -> str:
    """A richer activity from a COMPLETED assistant message (enriched with file/command)."""
    if not isinstance(content, list):
        return ""
    for b in reversed(content):
        if not isinstance(b, dict):
            continue
        bt = b.get("type")
        if bt == "tool_use":
            name = b.get("name") or "tool"
            verb = _TOOL_VERB.get(name, f"Using {name}")
            inp = b.get("input") or {}
            if name in ("Bash", "PowerShell"):
                cmd = inp.get("command")
                if isinstance(cmd, str) and cmd.strip():
                    return f"Running: {cmd.strip().splitlines()[0][:42]}"
            detail = inp.get("file_path") or inp.get("path") or inp.get("pattern") or inp.get("notebook_path")
            if isinstance(detail, str) and detail:
                base = os.path.basename(detail.rstrip("/\\")) or detail
                return f"{verb} {base}"[:52]
            return verb
        if bt == "thinking":
            return "Thinking"
        if bt == "text":
            return "Writing"
    return ""


def _live_progress(live: "_Live", typ: str, ev: dict) -> None:
    """Update the live token count, the streaming answer text, and the current activity from
    one stream event (lock held).

    Tokens — the per-message FINAL count lives in `message_delta.usage.output_tokens` (the
    `assistant` event's usage is only a partial snapshot), so we track `cur_tokens` live and BANK
    it into `turn_committed` on `message_stop` — accumulating across a multi-message turn
    (think → tool → text …). LIVE estimates while a block streams:
      • thinking — the CLI REDACTS the prose (`thinking` is ""), but every `thinking_delta`
        carries `estimated_tokens` (a running estimate for the block), so the counter ticks up
        DURING the think instead of jumping only at the end.
      • text / tool input — estimate as chars//4 from the streamed bytes.
    `cur_block_base` locks in earlier blocks' tokens so each block's estimate ADDS on top.

    Text — `text_delta` carries the real visible answer; we append it to `cur_text` so the UI can
    show the answer being written live (thinking stays hidden because the CLI doesn't expose it)."""
    try:
        if typ == "assistant":
            act = _activity_from_content((ev.get("message") or {}).get("content"))
            if act:
                live.activity = act          # use the assistant entry for ACTIVITY only
        elif typ == "stream_event":
            e = ev.get("event") or {}
            et = e.get("type")
            if et == "message_start":
                live.msg_started = time.time()          # a generation window opens
                m = (e.get("message") or {}).get("model")
                if m:
                    live.turn_model = str(m)            # what the endpoint really served
                live.cur_chars = 0
                live.cur_text = ""
                live.cur_kind = ""
                live.cur_tokens = int(((e.get("message") or {}).get("usage") or {}).get("output_tokens", 0) or 0)
                live.cur_block_base = live.cur_tokens
            elif et == "content_block_start":
                cb = e.get("content_block") or {}
                live.cur_kind = cb.get("type") or ""
                live.activity = _activity_for_block(cb)
                live.cur_block_base = live.cur_tokens   # subsequent estimates add on top of prior blocks
                live.cur_chars = 0
            elif et == "content_block_delta":
                d = e.get("delta") or {}
                dt = d.get("type")
                if dt == "thinking_delta":
                    # thinking prose is REDACTED in headless (`thinking` is ""), but each delta carries
                    # a PER-DELTA `estimated_tokens` (~50–150), so SUM them for a live thinking-token
                    # count that climbs as it reasons (≈ the exact count, snapped at message_delta).
                    est = d.get("estimated_tokens")
                    if est:
                        live.cur_tokens += int(est)
                    th = d.get("thinking") or ""         # usually "" in headless; stream it if ever present
                    if th:
                        live.cur_text += th
                elif dt == "text_delta":
                    t = d.get("text") or ""
                    if t:
                        live.cur_text += t               # the visible answer, live
                        live.cur_chars += len(t)
                        live.cur_tokens = max(live.cur_tokens, live.cur_block_base + live.cur_chars // 4)
                elif dt == "input_json_delta":
                    pj = d.get("partial_json") or ""     # tool args (counts toward tokens, not shown)
                    if pj:
                        live.cur_chars += len(pj)
                        live.cur_tokens = max(live.cur_tokens, live.cur_block_base + live.cur_chars // 4)
            elif et == "message_delta":
                u = e.get("usage") or {}
                if u.get("output_tokens") is not None:
                    live.cur_tokens = int(u.get("output_tokens") or 0)   # snap to the EXACT count
            elif et == "message_stop":
                if live.msg_started:
                    live.gen_s += time.time() - live.msg_started
                    live.msg_started = 0.0
                live.turn_msgs += 1
                live.turn_committed += live.cur_tokens   # message done → bank the exact count
                live.cur_tokens = 0
                live.cur_chars = 0
                live.cur_block_base = 0
                live.cur_text = ""    # the completed message now lands in the transcript the feed tails
                live.cur_kind = ""
                live.msg_done = True  # → force the next WS push so the feed pulls the transcript NOW
    except Exception:
        pass


def live_state(project_id: str) -> dict:
    """Instant live progress (real-time tokens + current activity + elapsed) read straight
    from the live session — no transcript parse, so it updates the moment Claude does."""
    live = _live.get(project_id)
    if live is None or not live.alive:
        return {"working": False, "tokens": 0, "activity": "", "elapsed": 0.0, "text": "", "kind": ""}
    with live.lock:
        busy = bool(live.turn_active or live.last_write > live.last_result)
        compacting = bool(live.compacting) and busy
        tokens = live.turn_committed + live.cur_tokens
        # while compacting, the label is fixed ("Compacting…") — it's one long internal op, not the
        # usual Thinking/Editing/Writing steps — so the UI can show a clear "this isn't frozen" state
        activity = ("Compacting the conversation" if compacting else live.activity) if busy else ""
        elapsed = (time.time() - live.turn_started) if (busy and live.turn_started) else 0.0
        # the answer being typed right now — cap to the tail so a long reply stays a small payload
        # (the full text lands in the transcript when the message completes)
        text = "" if compacting else (live.cur_text[-6000:] if busy else "")
        kind = live.cur_kind if busy else ""
        # Generation-only seconds: banked windows plus the one open right now. Dividing by
        # `elapsed` instead would rate a model by how slow its TOOLS were.
        gen = live.gen_s + ((time.time() - live.msg_started) if live.msg_started else 0.0)
        model = live.turn_model
    tps = round(tokens / gen, 1) if (busy and gen > 0.4 and tokens > 0) else 0.0
    return {"working": busy, "tokens": int(tokens), "activity": activity, "compacting": compacting,
            "elapsed": round(elapsed, 1), "text": text, "kind": kind,
            # live output speed — what the model is actually producing per second right now
            "tps": tps, "gen_s": round(gen, 1), "model": model}


def _publish_live(live: "_Live", force: bool = False) -> None:
    """Push this session's live state to WS clients so the chat updates the instant Claude
    does — no polling latency. Throttled to ~7/s per project (forced on turn start/end and
    message completion). MUST be called OUTSIDE live.lock: live_state() re-acquires it.
    Nobody connected → skip; the HTTP polling fallback still works."""
    now = time.time()
    if not force and (now - live.last_pub) < 0.06:   # ~16/s: smooth token streaming, still light
        return
    live.last_pub = now
    try:
        from .events import bus
        from .models import ProgressEvent, WSEventType
        if bus.subscriber_count() > 0:
            bus.publish_threadsafe(ProgressEvent(
                type=WSEventType.cc_live,
                data={"project_id": live.project_id, **live_state(live.project_id)}))
    except Exception:
        pass


def _live_reader(live: "_Live") -> None:
    """Drain the process's stream-json stdout: capture the real session id and track
    turn boundaries (``result`` ends a turn; the first activity line starts one) to
    keep the busy state accurate even when Claude coalesces queued messages."""
    stdout = live.proc.stdout
    if stdout is None:
        return
    try:
        for raw in stdout:
            try:
                live.logf.write(raw if isinstance(raw, (bytes, bytearray)) else str(raw).encode())
            except Exception:
                pass
            line = (raw.decode("utf-8", "ignore") if isinstance(raw, (bytes, bytearray)) else str(raw)).strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            typ = ev.get("type")
            if typ == "system" and ev.get("subtype") == "init":
                sid = ev.get("session_id")
                if sid:
                    live.session_id = sid
                    # pin it: this is the conversation the Studio is really running, so a
                    # restart resumes THIS one even if something else touched the folder
                    mission.remember_active_session(live.project_id, sid)
            elif typ == "result":
                with live.lock:
                    live.turn_active = False   # turn finished
                    live.last_result = time.time()   # busy clears unless a newer write is pending
                    live.turn_committed += live.cur_tokens   # bank any uncommitted live tokens
                    if live.msg_started:                     # a window left open by an aborted message
                        live.gen_s += time.time() - live.msg_started
                        live.msg_started = 0.0
                    turn = {"tokens": live.turn_committed, "gen_s": live.gen_s,
                            "wall_s": max(0.0, live.last_result - live.turn_started),
                            "model": live.turn_model or (live.sig[2] if len(live.sig) > 2 else ""),
                            "effort": (live.sig[5] if len(live.sig) > 5 else "default"),
                            "msgs": live.turn_msgs, "compacting": bool(live.compacting)}
                    live.cur_tokens = 0
                    live.cur_text = ""
                    live.cur_kind = ""
                    live.compacting = False
                    live.activity = ""
                # how fast this model/effort really is — recorded per turn so the numbers can be
                # compared later. A /compact is excluded: it is one long internal op, not a reply.
                if not turn["compacting"]:
                    try:
                        from . import speed
                        speed.record(live.project_id, str(turn["model"]), str(turn["effort"]),
                                     int(turn["tokens"]), float(turn["gen_s"]),
                                     float(turn["wall_s"]), int(turn["msgs"]))
                    except Exception:
                        pass
                # A turn error MIGHT be auth — but it's just as likely a 429, a tool failure, a refusal,
                # or code the user is writing that merely mentions "401"/"unauthorized". NEVER pop the
                # login modal from turn text; if it looks auth-ish, VERIFY against the real account and
                # let only a genuine 401 surface the popup. A clean result means auth works → clear flag.
                try:
                    if ev.get("is_error") or str(ev.get("subtype") or "").startswith("error"):
                        blob = json.dumps(ev.get("result") or ev.get("errors") or ev.get("error") or "")
                        if claude_auth.AUTH_ERR_RE.search(blob):
                            claude_auth.verify_soon("session")
                    else:
                        claude_auth.report_ok("session")
                except Exception:
                    pass
                _publish_live(live, force=True)   # turn ended → clients update instantly
                # /btw turn-end fallback: the turn finished before any tool boundary consumed the
                # note (e.g. it was pure text generation) → deliver it now as a queued message.
                # The hook claims the file atomically (os.replace), so this can't double-send.
                if live.btw_pending:
                    live.btw_pending = False
                    try:
                        nf = _btw_note_file(live.project_id)
                        if nf.exists():
                            note = nf.read_text(encoding="utf-8").strip()
                            nf.unlink()
                            if note:
                                _write_msg(live, _btw_wrap(note))
                    except OSError:
                        pass
            elif typ in ("assistant", "user", "tool_use", "stream_event"):
                with live.lock:
                    if not live.turn_active:    # first output of a turn → it consumed the queue
                        live.turn_active = True
                        live.outstanding = 0    # (live token/timer counters were set at write time)
                    _live_progress(live, typ, ev)
                    push_now = live.msg_done
                    live.msg_done = False
                _publish_live(live, force=push_now)
    except Exception:
        pass
    finally:
        with live.lock:
            live.alive = False
            live.outstanding = 0
            live.turn_active = False
        try:
            live.logf.close()
        except Exception:
            pass


# Alternate engines: the SAME claude CLI pointed at a vendor's Anthropic-compatible endpoint.
# Adding one is data, not code — the streaming/feed/live/btw pipeline is reused verbatim.
_ALT_ENGINES = {
    mission.KIMI_PREFIX: {
        "key": "moonshot", "base": "https://api.moonshot.ai/anthropic", "vendor": "Moonshot AI",
        "setting": "kimi_model", "default_model": "kimi-k3", "home": mission.kimi_home,
    },
    mission.QWEN_PREFIX: {
        "key": "dashscope", "base": "https://dashscope-intl.aliyuncs.com/apps/anthropic",
        "vendor": "Alibaba Cloud", "setting": "qwen_model",
        "default_model": "qwen3.8-max", "home": mission.qwen_home,
    },
}


def _alt_engine(prefix: str) -> dict:
    """Engine spec for a prefix — built-in first, then whatever the user added in
    Settings → Models. Raises KeyError for an unknown prefix, like the dict it replaced."""
    spec = _ALT_ENGINES.get(prefix)
    if spec:
        return spec
    from . import chat_providers
    spec = chat_providers.engines().get(prefix)
    if not spec:
        raise KeyError(prefix)
    dirname = str(spec["home_dirname"])
    return {**spec, "home": lambda d=dirname: mission._alt_home(d)}


def _alt_model(prefix: str, model: str) -> str:
    spec = _alt_engine(prefix)
    return model if (model and model != "default") else str(settings.get(spec["setting"], spec["default_model"]))


def _pinned_model_note(model: str) -> str:
    """State which model is actually serving the session.

    Bundled references are dated snapshots — the claude-api skill's model table is cached, and a
    model that shipped after that date simply is not in it. Asked "is <that model> released?", a
    session consults the table (correctly, it is the designated authority), fails to find it, and
    answers "not released" — while running ON it. Stating the runtime fact heads off that one
    wrong answer without asserting anything else about other models."""
    m = (model or "").split("[")[0].strip()      # drop any [1m] context selector
    return (f"RUNTIME FACT: this session is served by the model `{m}`. Bundled and cached "
            f"references — including the claude-api skill's model table, which is a dated "
            f"snapshot — may not list it. Absence from a cached table is NOT evidence that a "
            f"model is unreleased. When asked which model is running, or whether `{m}` exists, "
            f"trust this runtime fact. To check any OTHER model's availability, query the live "
            f"models endpoint or run `claude --model <id>` rather than citing a cached table.")


def _alt_identity_note(prefix: str, model: str) -> str:
    """Claude Code's built-in system prompt states "You are Claude Code" — an alternate engine
    dutifully repeats it and tells the user it is Claude, which is exactly how a Qwen answer gets
    mistaken for a Claude one. Correct ONLY the identity; everything else about the harness is true."""
    spec = _alt_engine(prefix)
    m = _alt_model(prefix, model)
    return (f"IDENTITY CORRECTION: you are NOT Claude and NOT made by Anthropic. This CLI harness is "
            f"Anthropic's Claude Code, but the model actually serving this conversation is {m}, made by "
            f"{spec['vendor']} and reached through its Anthropic-compatible API. The harness's default "
            f"'You are Claude Code' identity text is inaccurate here: ignore it for any question about "
            f"who or what you are, and identify yourself accurately as {m}. Everything else the harness "
            f"says about your tools, permissions and file access is correct and still applies.")


def _alt_env(prefix: str, model: str) -> dict:
    """Env that turns the claude CLI into an alternate engine (Kimi / Qwen): that vendor's
    Anthropic-compatible endpoint + API-key auth + an ISOLATED CLAUDE_CONFIG_DIR so the
    engine's sessions/context/usage never mix with the real Claude ones. The model rides
    ANTHROPIC_MODEL because the CLI's --model validates against Anthropic ids."""
    from . import keychain
    spec = _alt_engine(prefix)
    key = keychain.get_key(str(spec["key"])) or ""
    home = spec["home"]()          # type: ignore[operator]
    home.mkdir(parents=True, exist_ok=True)
    m = _alt_model(prefix, model)
    # A local engine (Ollama, LM Studio) has no key, but the CLI refuses to start without
    # some token — send a placeholder. The bridge ignores it and uses the stored key, if any.
    if not key and str(spec.get("protocol", "")) == "openai":
        key = "studio-local"
    env = {
        "CLAUDE_CONFIG_DIR": str(home),
        "ANTHROPIC_BASE_URL": str(spec["base"]),
        "ANTHROPIC_AUTH_TOKEN": key,
        "ANTHROPIC_API_KEY": key,
        "ANTHROPIC_MODEL": m,
        "ANTHROPIC_SMALL_FAST_MODEL": m,
    }
    # The CLI does not recognise a third-party model id, so it assumes a 200k window and
    # auto-compacts there — throwing away context a 1M-window model could still hold.
    # Telling it the real number is the documented fix for exactly this warning.
    window = int(spec.get("context_window") or 0)
    if window > 0:
        env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = str(window)
    return env


def _kimi_env(model: str) -> dict:   # kept for existing call sites
    return _alt_env(mission.KIMI_PREFIX, model)


# chat-agent id -> (session-universe prefix, keychain key, message when that key is missing)
_ALT_AGENTS = {
    "kimi": (mission.KIMI_PREFIX, "moonshot",
             "Kimi K3 needs a Moonshot API key — add it in Settings → API Keys → "
             "'Moonshot / Kimi' (get one at platform.moonshot.ai)."),
    "qwen": (mission.QWEN_PREFIX, "dashscope",
             "Qwen needs a DashScope API key — add it in Settings → API Keys → "
             "'Alibaba DashScope / Qwen' (get one at dashscope-intl.console.aliyun.com)."),
}


def alt_agent(agent_id: str) -> Optional[tuple[str, str, str]]:
    """(session-universe prefix, keychain key, 'add a key' message) for an alternate
    engine — built-in or user-added — or None if this id is not one.

    A local OpenAI-protocol engine needs no key at all, so it reports no requirement.
    """
    built = _ALT_AGENTS.get(agent_id)
    if built:
        return built
    from . import chat_providers
    p = chat_providers.get(agent_id)
    if not p:
        return None
    local = str(p.get("base_url", "")).startswith(("http://127.0.0.1", "http://localhost", "http://0.0.0.0"))
    need = "" if local else (
        f"{p.get('name') or agent_id} needs an API key — add it in Settings → Models → "
        f"{p.get('name') or agent_id}" + (f" (get one at {p['key_url']})" if p.get("key_url") else "."))
    return (chat_providers.prefix(agent_id), chat_providers.key_name(agent_id), need)


_BTW_CARRY_MAX_AGE = 1800.0   # don't resurrect a note older than 30 min (stale crash leftover)


def _claim_pending_btw(project_id: str) -> str:
    """Take (and clear) a /btw note that was written but never consumed.

    A pending note sits in a file until the PostToolUse hook injects it mid-turn, or the turn-end
    fallback queues it. If the session respawns inside that window (settings change, idle reap,
    write-retry) the note used to be DELETED here — the user's side-note silently vanished. Now we
    claim it so the caller can re-deliver it to the new process. A genuinely stale note (crash
    leftover older than _BTW_CARRY_MAX_AGE) is still dropped so it can't fire into an unrelated turn."""
    note = ""
    try:
        nf = _btw_note_file(project_id)
        if nf.exists():
            if (time.time() - nf.stat().st_mtime) <= _BTW_CARRY_MAX_AGE:
                note = nf.read_text(encoding="utf-8").strip()
            nf.unlink(missing_ok=True)
    except OSError:
        pass
    return note


def _spawn_live(project_id: str, args: list[str], cwd: str, sig: tuple) -> "_Live":
    # A /btw note still pending from the OLD process must survive the respawn (it used to be
    # deleted here and lost). Claim it now, re-deliver it into the new session below.
    carried_btw = _claim_pending_btw(project_id)
    node_cmd = _resolve_node_shim(args[0])
    if node_cmd:
        args = [*node_cmd, *args[1:]]
    logf = open(SESS_DIR / f"{project_id}.log", "wb", buffering=0)
    flags = 0
    if os.name == "nt":
        flags = subprocess.CREATE_NO_WINDOW  # type: ignore[attr-defined]
    # Private marker so cleanup_orphans() can recognise OUR live streams (and never the user's IDE
    # or hand-run `claude`) and reap ones left behind by a crashed/killed previous backend.
    # --append-subagent-system-prompt is gated behind this flag in the CLI; without it the
    # subagent instruction is silently ignored.
    env = {**os.environ, "ASSET_STUDIO_CC": "1", "CLAUDE_CODE_ENABLE_APPEND_SUBAGENT_PROMPT": "1"}
    alt = mission.alt_prefix(project_id)
    if alt:
        env.update(_alt_env(alt, str(sig[2]) if len(sig) > 2 else "default"))
    proc = subprocess.Popen(
        args, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, creationflags=flags, bufsize=0,
    )
    live = _Live(project_id, proc, logf, sig, None)
    threading.Thread(target=_live_reader, args=(live,), daemon=True).start()
    _start_reaper()
    if carried_btw:
        # first thing the new session sees — the note the old process never got to deliver
        if not _write_msg(live, _btw_wrap(carried_btw)):
            # the fresh process died before it could take it → put the note BACK so the next
            # spawn (or the next turn's hook) still delivers it. A note is never dropped silently.
            try:
                _btw_note_file(project_id).write_text(carried_btw, encoding="utf-8")
            except OSError:
                pass
    return live


def _is_compact_cmd(message: str) -> bool:
    """The studio runs /compact by sending it as a normal message, so a turn whose prompt is
    /compact is a compaction — flag it so the UI can show 'Compacting…' (it can take minutes)."""
    return (message or "").strip().lower().startswith("/compact")


def _write_msg(live: "_Live", text: str, compact: bool = False) -> bool:
    """Queue a user message into the live session's stdin. Returns False if the
    process has died (caller should respawn)."""
    payload = {"type": "user", "message": {"role": "user",
               "content": [{"type": "text", "text": text}]}}
    data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    try:
        with live.lock:
            if not live.alive or live.proc.stdin is None or live.proc.poll() is not None:
                live.alive = False
                return False
            live.proc.stdin.write(data)
            live.proc.stdin.flush()
            live.outstanding += 1
            live.last_write = time.time()
            if not live.turn_active:                 # starting a turn → begin the live timer NOW,
                live.turn_started = live.last_write   # so "Thinking… 3s" shows during the pre-output
                live.activity = "Thinking"            # load phase, before any tokens stream
                live.turn_committed = 0
                live.gen_s = 0.0
                live.msg_started = 0.0
                live.turn_model = ""
                live.turn_msgs = 0
                live.cur_tokens = 0
                live.cur_chars = 0
                live.cur_block_base = 0
                live.cur_text = ""
                live.cur_kind = ""
                live.compacting = compact             # show "Compacting…" for the whole /compact turn
        _publish_live(live, force=True)   # turn start ("Thinking…") shows the instant it's queued
        return True
    except Exception:
        with live.lock:
            live.alive = False
        return False


def _stream_busy(live: "_Live") -> bool:
    """Busy iff a turn is producing output, OR a message was written after the last
    `result` (a turn is pending/in-progress). Self-clearing: when the result arrives,
    last_result advances past last_write so it reads idle — no stuck 'working', while
    slow pre-output thinking still reads busy. Coalescing-proof."""
    if not live.alive or live.proc.poll() is not None:
        return False
    return live.turn_active or live.last_write > live.last_result


def _force_kill_tree(pid: int) -> None:
    """Kill a process AND its whole child tree WITHOUT depending on psutil. On Windows
    `taskkill /F /T` walks the tree natively, so the real `claude`/node workers die — not just
    the launcher. On POSIX, kill the process group. This is the guarantee that Stop actually
    stops: an install missing psutil would otherwise kill only the top process and leave Claude
    generating (and billing) in the background — which is how repeated send/stop can pile up
    several orphaned turns running in parallel."""
    if not pid:
        return
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                           capture_output=True,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=10)
        else:
            import signal as _sig
            try:
                os.killpg(os.getpgid(pid), _sig.SIGKILL)
            except Exception:
                os.kill(pid, _sig.SIGKILL)
    except Exception:
        pass


def _kill_proc_tree(proc) -> None:
    """Best-effort clean kill via psutil (if present) ALWAYS followed by a native tree-kill,
    so the entire Claude process tree dies regardless of environment or a child-enumeration race."""
    pid = getattr(proc, "pid", 0) or 0
    try:
        import psutil
        pr = psutil.Process(pid)
        for ch in pr.children(recursive=True):
            try:
                ch.kill()
            except Exception:
                pass
        pr.kill()
    except Exception:
        pass
    _force_kill_tree(pid)            # the guarantee — native, no dependency
    try:
        proc.terminate()
    except Exception:
        pass


def _kill_live(live: "_Live") -> None:
    with live.lock:
        live.alive = False
        live.outstanding = 0
        live.turn_active = False
    proc = live.proc
    try:
        if proc and proc.poll() is None:
            _kill_proc_tree(proc)
    finally:
        try:
            live.logf.close()
        except Exception:
            pass


def _has_recent_agent_activity(project_id: str, window: float = 300.0) -> bool:
    """True if a subagent/workflow journal for this project was written within `window` seconds —
    i.e. a background fan-out (the Workflow tool, Task subagents) is STILL running even though the
    foreground chat turn ended and the stream went quiet. The reaper and the settings-respawn use
    this so long background work is never killed just because the chat looks idle. Cheap in the
    common case: it's only consulted for a process that ALREADY tripped the 15-min idle check."""
    cutoff = time.time() - window

    def _fresh(root: Path, pattern: str) -> bool:
        try:
            if not root.is_dir():
                return False
            for f in root.rglob(pattern):
                try:
                    if f.is_file() and f.stat().st_mtime >= cutoff:
                        return True
                except OSError:
                    continue
        except Exception:
            pass
        return False

    # 1) subagent + Workflow journals live beside the transcript
    try:
        from . import mission
        _root, pdir, _bare = mission.project_dir(project_id)
        if pdir.exists():
            for sd in pdir.iterdir():
                if sd.is_dir() and sd.name != "memory" and _fresh(sd / "subagents", "*.jsonl"):
                    return True
    except Exception:
        pass
    # 2) BACKGROUND TASKS live somewhere else entirely: %TEMP%/claude/<slug>/<session>/tasks/*.output
    # A long-running background task/agent writes ONLY there — never into subagents/*.jsonl — so
    # checking (1) alone still let the reaper call the session "idle" and kill it mid-run (which is
    # how agents ended up dead with 0-byte .output files). Checked independently of (1).
    try:
        import tempfile
        if _fresh(Path(tempfile.gettempdir()) / "claude" / project_id, "*"):
            return True
    except Exception:
        pass
    return False


def _start_reaper() -> None:
    global _reaper_started
    if _reaper_started:
        return
    _reaper_started = True

    def loop() -> None:
        while True:
            time.sleep(60.0)
            now = time.time()
            for pid, live in list(_live.items()):
                dead = (not live.alive) or live.proc.poll() is not None
                idle = (not _stream_busy(live)) and (now - live.last_write) > _IDLE_TIMEOUT
                if dead or idle:
                    # A Workflow/subagent fan-out keeps running after the chat turn ends and never
                    # touches the stream — reaping the "idle" process would kill the whole workflow
                    # (this is what killed an 84-agent deep-research run). Keep it alive while its
                    # journals are still being written.
                    if idle and not dead and _has_recent_agent_activity(live.project_id):
                        continue
                    with _live_lock:
                        if _live.get(pid) is live:
                            _live.pop(pid, None)
                    if not dead:
                        _kill_live(live)

    threading.Thread(target=loop, daemon=True).start()


def shutdown_all() -> None:
    """Close every live session's stdin so the child claude processes exit cleanly."""
    for live in list(_live.values()):
        _kill_live(live)
    _live.clear()


def cleanup_orphans() -> int:
    """Kill live-session claude streams left over from a PREVIOUS backend (a crash or a hard
    supervisor-kill skips the graceful shutdown, so on Windows the child claude processes orphan).
    A duplicate stream on the same project doubles its API calls — that's what burned the rate
    limit (429) and broke a workspace after a restart. Matched by our private env marker so the
    user's own IDE / hand-run `claude` are never touched. Called once on startup, before any new
    session is spawned."""
    killed = 0
    try:
        import psutil
    except Exception:
        return 0
    me = os.getpid()
    for p in psutil.process_iter(["pid", "name", "cmdline"]):
        try:
            if p.pid == me:
                continue
            cl = " ".join(p.info.get("cmdline") or [])
            if "stream-json" not in cl:        # only the persistent live-stream claude processes
                continue
            if p.environ().get("ASSET_STUDIO_CC") == "1":   # ...and only OURS
                p.kill()
                killed += 1
        except Exception:
            continue
    if killed:
        print(f"[cc_session] reaped {killed} orphaned live session(s) from a previous backend run")
    return killed


# Marker prepended to a message that arrives WHILE Claude is mid-turn. When Claude
# consumes it at the next step boundary it knows the user is steering/correcting and
# should adjust course instead of blindly finishing the old plan. The frontend strips
# this leading line from the visible bubble so the user's transcript stays clean —
# keep STEER_PREFIX byte-identical with the copy in SessionFeed.tsx.
STEER_PREFIX = "↪ Steering update (sent while you were working)"


def _steer_wrap(message: str) -> str:
    note = (f"{STEER_PREFIX} — if it corrects or refines my previous request, adjust "
            "course now and prioritize it; otherwise fold it into what you're doing.")
    return note + "\n\n" + message


# "/btw <note>" — a live SIDE-NOTE sent while Claude works. Unlike a bare mid-turn message (treated
# as a course-correction above), this is FYI/awareness: keep the main task going, just be aware.
# Frontend strips this leading line from the visible bubble — keep BTW_PREFIX byte-identical there.
BTW_PREFIX = "↪ Side-note (by the way — sent while you work)"


def _btw_wrap(message: str) -> str:
    note = (f"{BTW_PREFIX} — FYI/awareness while you keep going. Note it, and answer briefly if it's "
            "a question, but do NOT drop, restart, or reprioritize the main task unless this directly "
            "blocks it.")
    return note + "\n\n" + message


# --- LIVE /btw delivery (hook injection) -------------------------------------
# Writing to the CLI's stdin mid-turn only QUEUES for the NEXT turn. To make /btw visible
# WHILE Claude works, each session is spawned with --settings registering a PostToolUse
# hook: after every tool call it checks a per-project note file and, if present, injects
# the note into the RUNNING turn as additionalContext (btw_hook.py). Cost with no note:
# one `cmd /c if exist` per tool call — no Python spawn.
_BTW_DIR = DATA_DIR / "btw"


def _btw_note_file(project_id: str) -> Path:
    return _BTW_DIR / f"{project_id}.note"


def _btw_settings_file(project_id: str) -> Path:
    """(Re)write the per-project session settings JSON wiring the mid-turn hook."""
    _BTW_DIR.mkdir(parents=True, exist_ok=True)
    note = _btw_note_file(project_id)
    hook_py = Path(__file__).resolve().parent / "btw_hook.py"
    # direct python invocation, shell-agnostic (a `cmd /c if exist` wrapper broke under the
    # CLI's hook runner); matcher must be "" — "*" is parsed as a REGEX and never matches
    cmd = f'"{sys.executable}" "{hook_py}" "{note}"'
    # BOTH events. PostToolUse alone means a note written while the model decides its next action
    # waits out that whole action (measured: 9.1s, note already on disk 2.1s before the tool began)
    # — so a "stop, do it this way" note only lands AFTER the thing it was meant to prevent.
    # PreToolUse delivers it first instead. btw_hook.py claims the note file with an atomic
    # os.replace, so exactly one of the two boundaries can ever win it.
    entry = [{"matcher": "", "hooks": [{"type": "command", "command": cmd, "timeout": 20}]}]
    pre = list(entry)
    # Grep for a SYMBOL → hand back what the graph already knows, before the grep runs. This is
    # the enforcement the system-prompt note could not provide: the note is advice the model may
    # skip, this is executed by the harness. It never blocks — the graph misses local closures,
    # CSS and dynamic dispatch, where grep is the correct tool — and it stays silent unless it
    # has a real answer. Subagents fire hooks too, so they get it as well.
    if settings.get("cc_graphify"):
        gh = Path(__file__).resolve().parent / "graph_hook.py"
        pre.append({"matcher": "Grep|Read", "hooks": [
            {"type": "command", "command": f'"{sys.executable}" "{gh}"', "timeout": 8}]})
    cfg: dict = {"hooks": {"PreToolUse": pre, "PostToolUse": entry}}
    # Fast mode. A headless/SDK session is refused with "sdk_opt_in_required" unless
    # flagSettings.fastMode is set, and BOTH keys are needed — verified against the CLI:
    # flagSettings alone still reports off, the pair reports fast_mode_state="on".
    if settings.get("cc_fast_mode"):
        cfg["flagSettings"] = {"fastMode": True}
        cfg["fastMode"] = True
    sf = _BTW_DIR / f"{project_id}.settings.json"
    sf.write_text(json.dumps(cfg), encoding="utf-8")
    return sf


_BTW_SWEEP_SECS = 20.0
_btw_sweeper: Optional[threading.Thread] = None


def start_btw_sweeper() -> None:
    """Last line of defence so a /btw is never lost.

    The hook delivers it at the next tool boundary, and the turn-end fallback catches a turn that
    finished without one. Neither survives a BACKEND restart mid-turn: the note file is then left
    with nobody watching, and it waits for the user's next message — which reads as "my note
    vanished". This sweeps every _BTW_SWEEP_SECS and delivers any note left sitting on an IDLE
    session. It claims the file with the same atomic os.replace btw_hook.py uses, so the hook and
    the sweeper can never both send the same note."""
    global _btw_sweeper
    if _btw_sweeper is not None:
        return

    def loop() -> None:
        while True:
            time.sleep(_BTW_SWEEP_SECS)
            try:
                _btw_sweep_once()
            except Exception:  # noqa: BLE001 — a sweeper must never die
                pass

    _btw_sweeper = threading.Thread(target=loop, name="btw-sweeper", daemon=True)
    _btw_sweeper.start()


def _btw_sweep_once() -> None:
    if not _BTW_DIR.exists():
        return
    now = time.time()
    for nf in list(_BTW_DIR.glob("*.note")):
        try:
            if now - nf.stat().st_mtime < _BTW_SWEEP_SECS:
                continue                      # just written — let the hook have it first
        except OSError:
            continue
        project_id = nf.name[:-len(".note")]  # not .stem: a project id may contain a dot
        with _live_lock:
            live = _live.get(project_id)
        if live is None or not live.alive or live.proc.poll() is not None:
            continue                          # no session: _claim_pending_btw carries it on respawn
        if _stream_busy(live):
            continue                          # a turn owns it (hook / turn-end fallback)
        tmp = nf.parent / (nf.name + ".consuming")
        try:
            os.replace(nf, tmp)               # atomic claim, byte-identical to btw_hook.py
            note = tmp.read_text(encoding="utf-8").strip()
            tmp.unlink(missing_ok=True)
        except OSError:
            continue
        if not note:
            continue
        if _write_msg(live, _btw_wrap(note)):
            with live.lock:
                live.btw_pending = False
        else:
            try:                              # write failed — put it back, never drop it
                nf.write_text(note, encoding="utf-8")
            except OSError:
                pass


def _send_streaming(project_id: str, message: str, cwd: str, model: str,
                    permission_mode: str, fork: bool, effort: str, exe: str,
                    new_session: bool, session: str, newest_session: Optional[str]) -> dict:
    want_sig = (exe, cwd, model or "default", permission_mode or "default",
                bool(fork), (effort or "default").lower(), bool(settings.get("cc_autolearn")),
                # the style rides the system prompt, which is fixed for the life of the process —
                # so changing it has to respawn (at the next idle send, never mid-turn)
                (settings.get("cc_output_style") or "").strip(),
                # fast mode is read from the settings file at startup, so the same applies:
                # without this the toggle would appear to do nothing until something else respawned
                bool(settings.get("cc_fast_mode")))
    spawned = False
    resume: Optional[str] = None
    with _live_lock:
        live = _live.get(project_id)
        if live is not None and (not live.alive or live.proc.poll() is not None):
            _live.pop(project_id, None)
            live = None
        need_new = (
            live is None
            or new_session
            or (bool(session) and session != (live.session_id or ""))
            # a settings (sig) change respawns — but NOT mid-turn, so an in-progress answer
            # is never killed (the new settings apply on the next idle send). Also NOT while a
            # background workflow/subagent fan-out is running — respawning would kill it.
            or (live.sig != want_sig and not _stream_busy(live)
                and not _has_recent_agent_activity(project_id))
        )
        if need_new:
            if new_session:
                resume = None
            elif session:
                resume = session
            elif live is not None and live.session_id:
                resume = live.session_id
            else:
                resume = newest_session
            if live is not None:
                _kill_live(live)
                _live.pop(project_id, None)
            args = _claude_stream_args(exe, resume, model, permission_mode, fork, effort, project_id, cwd)
            try:
                live = _spawn_live(project_id, args, cwd, want_sig)
            except Exception as e:
                return {"ok": False, "error": f"failed to launch claude: {e}"}
            _live[project_id] = live
            _last_agent[project_id] = "claude"
            spawned = True

    # "/btw <note>" = a live side-note (see it while working, keep the main task going). Detect and
    # strip the prefix here so both the steering and idle paths carry the clean text.
    ms = message.strip()
    btw = ms.lower().startswith("/btw") and (len(ms) == 4 or ms[4] in " \t")
    core = ms[4:].lstrip() if btw else message
    # If this lands while a turn is already running, inject it live: /btw uses the soft "just be aware,
    # keep going" framing; a bare mid-turn message uses the "adjust course / prioritize" one.
    steering = (not spawned) and _stream_busy(live)
    if steering and btw and core:
        # TRUE mid-turn delivery: stdin would only queue this for the NEXT turn. Write the note
        # file instead — the session's PostToolUse hook injects it into the RUNNING turn at the
        # very next tool boundary. If the turn ends first, the reader queues it normally
        # (turn-end fallback below), so it's delivered exactly once either way.
        try:
            _BTW_DIR.mkdir(parents=True, exist_ok=True)
            nf = _btw_note_file(project_id)
            prev = (nf.read_text(encoding="utf-8") + "\n\n") if nf.exists() else ""
            nf.write_text(prev + core, encoding="utf-8")
            with live.lock:
                live.btw_pending = True
            return {
                "ok": True, "agent": "claude", "streams": True, "session_id": live.session_id,
                "forked": False, "model": model, "permission_mode": permission_mode,
                "pid": live.proc.pid, "cwd": cwd, "steering": True, "btw_live": True,
                "btw": True, "btw_mode": "live",   # UI confirms "delivered mid-task"
                "pending": live.outstanding + (1 if live.turn_active else 0), "respawned": False,
            }
        except OSError:
            pass    # can't write the note file — fall through to the queued path
    if steering:
        msg_out = _btw_wrap(core) if btw else _steer_wrap(core)
    else:
        # idle: nothing to run alongside — but a /btw is still a SIDE-NOTE, so keep its framing.
        # (Without this it arrived as an ordinary instruction and read like a fresh task, which is
        # why an idle /btw looked like it "wasn't noted".)
        msg_out = _btw_wrap(core) if btw else core
    is_compact = _is_compact_cmd(core) and not steering

    if not _write_msg(live, msg_out, compact=is_compact):
        # process died at write time — respawn (resuming the same conversation) and retry once,
        # so a queued message is never silently lost (e.g. after switching projects).
        old_sid = live.session_id
        _force_kill_tree(getattr(live.proc, "pid", 0))  # ensure the old (presumed-dead) one can't linger
        with _live_lock:
            if _live.get(project_id) is live:
                _live.pop(project_id, None)
            resume2 = session or old_sid or newest_session
            r_args = _claude_stream_args(exe, resume2, model, permission_mode, fork, effort, project_id, cwd)
            try:
                live = _spawn_live(project_id, r_args, cwd, want_sig)
            except Exception as e:
                return {"ok": False, "error": f"failed to relaunch claude: {e}"}
            _live[project_id] = live
            spawned = True
        # fresh process ⇒ nothing in-flight to steer; send the clean (prefix-stripped) message
        if not _write_msg(live, core, compact=_is_compact_cmd(core)):
            with _live_lock:
                if _live.get(project_id) is live:
                    _live.pop(project_id, None)
            return {"ok": False, "error": "claude session restarting — send again"}
        steering = False

    return {
        "ok": True, "agent": "claude", "streams": True, "session_id": live.session_id,
        "forked": bool(fork and resume), "model": model, "permission_mode": permission_mode,
        "pid": live.proc.pid, "cwd": cwd, "steering": steering,
        # a /btw that went down the queued path (idle chat, or the hook file couldn't be written)
        "btw": bool(btw and core), "btw_mode": ("queued" if (btw and core) else ""),
        "pending": live.outstanding + (1 if live.turn_active else 0), "respawned": spawned,
    }


# --- multi-agent ("both agents in one chat") companions ----------------------
_companion_out: dict[str, dict] = {}   # project_id -> {agent_id: {"text","ts","running"}}


def set_companion(project_id: str, agent: str, text: str, running: bool) -> None:
    _companion_out.setdefault(project_id, {})[agent] = {"text": text, "ts": time.time(), "running": running}


def companion_state(project_id: str) -> dict:
    """Latest output of each co-agent (Codex/…) for this project — shown in the feed."""
    return _companion_out.get(project_id, {})


def _companion_context(project_id: str, companion_ids: list[str]) -> str:
    """The co-agents' last outputs, appended to the primary's prompt so it 'sees' them."""
    prev = companion_state(project_id)
    chunks = []
    for c in companion_ids:
        t = ((prev.get(c) or {}).get("text") or "").strip()
        if t and not t.startswith("("):
            chunks.append(f"\n\n[{c} (your co-agent) wrote last turn — take it into account]:\n{t[:4000]}")
    return "".join(chunks)


def _last_assistant_text(project_id: str) -> str:
    try:
        from . import mission
        fb = mission.project_feed(project_id, limit=40)
        for e in reversed(fb.get("lines", []) or []):
            if e.get("kind") == "text" and (e.get("text") or "").strip():
                return e["text"]
    except Exception:
        pass
    return ""


def _companion_prompt(user_message: str, peer_resp: str, comp: str) -> str:
    parts = [f"You are {comp}, collaborating with Claude in the SAME workspace and chat — you are peers "
             f"(not a fallback). The user's message:\n{user_message}\n"]
    if peer_resp:
        parts.append(f"\nClaude (your co-agent) just responded:\n---\n{peer_resp[:6000]}\n---")
    parts.append("\nReview Claude's response and the task: confirm what's correct, catch mistakes or gaps, and "
                 "add your own perspective or a better approach. Be concise and complementary — build on it, "
                 "don't just repeat it.")
    return "".join(parts)


def _run_one_companion(project_id: str, cwd: str, user_message: str, peer_resp: str,
                       comp: str, model: str, effort: str, permission_mode: str) -> None:
    from . import agents
    set_companion(project_id, comp, "(reviewing…)", running=True)
    # An alternate engine (Kimi, Qwen, a user-added provider) IS the claude CLI, pointed at
    # another endpoint — build_args has no entry for it, so route it explicitly.
    alt = alt_agent(comp)
    env = None
    if alt:
        prefix, keyname, need_key = alt
        from . import keychain
        if need_key and not keychain.has_key(keyname):
            set_companion(project_id, comp, f"[{need_key}]", running=False)
            return
        exe = agents.detect("claude")
        env = {**os.environ, **_alt_env(prefix, model)}
    else:
        exe = agents.detect(comp)
    if not exe:
        sp = agents.spec(comp) or {}
        set_companion(project_id, comp,
                      f"[{sp.get('name', comp)} isn't installed/logged-in here. Install it to enable review: "
                      f"{sp.get('install_cmd', '')}]", running=False)
        return
    prompt = _companion_prompt(user_message, peer_resp, comp)
    if alt:
        args = [exe, "--print", "--permission-mode", permission_mode or "default"]
        # A co-agent used to get NO system-prompt notes at all, so it grepped the repo blind while
        # the primary agent had the graph. Give it the same instruction.
        if settings.get("cc_graphify"):
            args += ["--append-system-prompt", _graphify_note()]
        args += [prompt]
    else:
        # codex / gemini / cursor run a different harness with no system-prompt flag — the only
        # channel is the prompt itself, so the instruction rides in front of it.
        if settings.get("cc_graphify"):
            prompt = _graphify_note() + "\n\n---\n\n" + prompt
        args = agents.build_args(comp, exe, prompt, cwd, model=model, effort=effort,
                                 permission_mode=permission_mode)
    nf = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        # stdin MUST be closed: codex reads the prompt from stdin when one is attached
        # ("Reading additional input from stdin..."), so an inherited stdin hangs the
        # co-run until the 15-minute timeout instead of answering.
        r = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=900,
                           stdin=subprocess.DEVNULL, creationflags=nf, env=env)
        text = (r.stdout or "").strip()
        if r.returncode != 0 and (r.stderr or "").strip():
            text = (text + "\n\n[stderr] " + r.stderr.strip()).strip()
        set_companion(project_id, comp, text or "[no output]", running=False)
    except subprocess.TimeoutExpired:
        set_companion(project_id, comp, "[timed out after 15 min]", running=False)
    except Exception as e:  # noqa: BLE001
        set_companion(project_id, comp, f"[error running {comp}: {e}]", running=False)


def _run_companions(project_id: str, cwd: str, user_message: str, companions: list[dict]) -> None:
    """After Claude finishes its turn, run each co-agent to review/complement that turn."""
    t0 = time.time()
    while not is_sending(project_id) and time.time() - t0 < 8:
        time.sleep(0.3)                       # wait for Claude's turn to actually start
    t0 = time.time()
    while is_sending(project_id) and time.time() - t0 < 900:
        time.sleep(0.5)                       # …then for it to finish
    time.sleep(1.0)                           # let the transcript flush
    peer = _last_assistant_text(project_id)
    for comp in companions:
        cid = comp.get("id")
        if not cid or cid == "claude":
            continue
        _run_one_companion(project_id, cwd, user_message, peer, cid,
                           comp.get("model", "default"), comp.get("effort", "default"),
                           comp.get("permission_mode", "default"))


def send(
    project_id: str,
    message: str,
    model: str = "default",
    permission_mode: str = "acceptEdits",
    fork: bool = False,
    images: Optional[list[str]] = None,
    effort: str = "default",
    agent: str = "claude",
    new_session: bool = False,
    session: str = "",
    path: str = "",
    thinking: bool = False,
    companions: Optional[list[dict]] = None,
) -> dict:
    from . import agents
    if images:
        refs = "\n".join(f"  {i + 1}. {p}" for i, p in enumerate(images))
        message = (message.strip() + "\n\nAttached screenshot(s) — please Read these image files:\n" + refs).strip()
    if thinking and (agent == "claude" or alt_agent(agent)):
        message = (message.strip() + "\n\nultrathink").strip()  # max extended-thinking budget
    if not message.strip():
        return {"ok": False, "error": "empty message"}

    # Kimi K3 / Qwen = the SAME Claude Code engine pointed at that vendor's Anthropic-compatible
    # API, in an isolated session universe (the "<engine>--" id prefix). After this remap the whole
    # streaming/feed/live/effort/btw pipeline below is reused verbatim — which is why an alternate
    # engine's messages render in the feed exactly like Claude's.
    alt = alt_agent(agent)
    if alt:
        from . import keychain
        prefix, keyname, need_key_err = alt
        if need_key_err and not keychain.has_key(keyname):
            return {"ok": False, "needs_install": True, "agent": agent, "error": need_key_err}
        project_id = prefix + project_id
        agent = "claude"

    sp = agents.spec(agent)
    if sp is None:
        return {"ok": False, "error": f"unknown agent {agent!r}", "agent": agent}
    exe = agents.detect(agent)
    if not exe:
        return {"ok": False, "needs_install": True, "agent": agent,
                "error": f"{sp['name']} not found. Install it: {sp['install_cmd']}"}

    if agent == "claude" and not mission.alt_prefix(project_id):
        model = _apply_1m(model)  # request the 1M context window (Opus on Max) when cc_1m is on
                                  # (kimi/qwen: model rides ANTHROPIC_MODEL in the spawn env instead)

    resolved_cwd, newest_session = _resolve(project_id)
    if resolved_cwd and not Path(resolved_cwd).exists() and path and Path(path).exists():
        resolved_cwd = path   # renamed project: the UI's root path is the live truth
    # for a freshly-opened folder with no Claude project yet, start a session in it
    cwd = resolved_cwd or (path if (path and Path(path).exists()) else None)
    if not cwd or not Path(cwd).exists():
        return {"ok": False, "error": "could not resolve this project's folder on disk"}
    if not resolved_cwd:
        # brand-new folder → begin a fresh Claude session here, BUT if we already have a
        # live session for it, keep streaming into that (the transcript just hasn't been
        # written yet) instead of respawning and dropping the in-flight queue
        live_now = _live.get(project_id)
        if not (live_now is not None and live_now.alive):
            new_session = True

    # which conversation to continue: new (none), a chosen one, or the pinned one
    session_id = None if new_session else (session or newest_session)
    if session_id and not new_session:
        # the user picking a conversation (or us resuming the pinned one) makes it THE
        # active chat for this project, so later plain sends stay on it
        mission.remember_active_session(project_id, session_id)

    # snapshot the project before the turn — in the background so the send stays snappy
    try:
        from . import checkpoints
        threading.Thread(target=checkpoints.create, args=(project_id,),
                         kwargs={"label": (message or "").strip()[:80], "kind": "turn"}, daemon=True).start()
    except Exception:
        pass

    # Graphify toggle: keep this workspace's code knowledge-graph fresh in the background so
    # Claude can query it instead of grepping. Code-only (AST) → zero tokens/Claude usage;
    # debounced + rate-limited + non-blocking, so it never delays the send.
    if agent == "claude" and settings.get("cc_graphify"):
        try:
            from . import graphify_index
            graphify_index.refresh(cwd)
        except Exception:
            pass

    # dual-agent: run the enabled co-agents too. Prepend their last outputs so the primary
    # 'sees' them, then after the primary's turn run each co-agent to review/complement it.
    comps = [c for c in (companions or []) if isinstance(c, dict) and c.get("id") and c.get("id") != agent]
    if agent == "claude" and comps:
        user_msg = message
        ctx = _companion_context(project_id, [c["id"] for c in comps])
        if ctx:
            message = message + ctx
        threading.Thread(target=_run_companions, args=(project_id, cwd, user_msg, comps), daemon=True).start()

    # Claude: stream the message into a persistent session so several can be fired
    # back-to-back without a respawn (VS Code-style). Other CLIs run one-shot.
    if agent == "claude" and settings.get("cc_streaming", True):
        return _send_streaming(project_id, message, cwd, model, permission_mode, fork,
                               effort, exe, new_session, session, newest_session)

    # one-shot path (non-claude agents, or streaming disabled) — reject if busy
    if is_sending(project_id):
        return {"ok": False, "error": "a turn is already running for this project"}

    if agent == "claude":
        args = _claude_args(exe, message, session_id, model, permission_mode, fork, effort)
    else:
        # Codex / Gemini / Cursor have no --append-system-prompt, so the graph instruction has to
        # ride in the message. Without this, switching agent silently dropped it and that agent
        # re-discovered the repo by grep — the exact waste the graph exists to remove.
        msg = (_graphify_note() + "\n\n---\n\n" + message) if settings.get("cc_graphify") else message
        args = agents.build_args(agent, exe, msg, cwd, model=model, effort=effort, permission_mode=permission_mode)

    # Bypass npm .cmd batch shims on Windows (they mangle newlines/%VARS%/spaces).
    node_cmd = _resolve_node_shim(args[0])
    if node_cmd:
        args = [*node_cmd, *args[1:]]

    logf = open(SESS_DIR / f"{project_id}.log", "wb", buffering=0)
    flags = 0
    if os.name == "nt":
        flags = subprocess.CREATE_NO_WINDOW  # type: ignore[attr-defined]
    try:
        proc = subprocess.Popen(
            args, cwd=cwd, stdout=logf, stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL, creationflags=flags,
            # same gate as the streaming path, or the subagent instruction is dropped here
            env={**os.environ, "CLAUDE_CODE_ENABLE_APPEND_SUBAGENT_PROMPT": "1"},
        )
    except Exception as e:
        try:
            logf.close()
        except Exception:
            pass
        return {"ok": False, "error": f"failed to launch {sp['name']}: {e}"}
    _procs[project_id] = proc
    _logfiles[project_id] = logf
    _last_agent[project_id] = agent
    return {
        "ok": True, "agent": agent, "streams": sp.get("streams", False),
        "session_id": session_id, "forked": bool(fork and session_id),
        "model": model, "permission_mode": permission_mode, "pid": proc.pid, "cwd": cwd,
    }


def cancel(project_id: str) -> dict:
    live = _live.pop(project_id, None)
    if live is not None:
        _kill_live(live)   # killing ends the turn; next send resumes the same conversation
        return {"ok": True, "killed": "live"}
    p = _procs.get(project_id)
    if p and p.poll() is None:
        _kill_proc_tree(p)
    _reap(project_id)
    return {"ok": True}


def _parse_iso_epoch(s: str) -> Optional[float]:
    """ISO-8601 → epoch seconds, tolerant of the 'Z' suffix and fractional seconds that
    Python 3.10's strict fromisoformat rejects."""
    import datetime
    s = (s or "").strip()
    if not s:
        return None
    try:
        return datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except Exception:
        pass
    m = re.match(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})", s)   # drop fractional secs / odd tz
    if m:
        try:
            return datetime.datetime.fromisoformat(m.group(1)).replace(
                tzinfo=datetime.timezone.utc).timestamp()
        except Exception:
            return None
    return None


def _revert_to_before(project_id: str, msg_ts_iso: str) -> Optional[dict]:
    """Restore the studio checkpoint taken just before the given message's turn, so
    the files go back to how they were when that prompt was originally asked."""
    from . import checkpoints
    epoch = _parse_iso_epoch(msg_ts_iso)
    if epoch is None:
        return None
    best = None
    for ck in checkpoints.list_checkpoints(project_id):   # newest-first
        if float(ck.get("ts", 0) or 0) <= epoch + 2:      # first one at/just-before the turn
            best = ck
            break
    if not best:
        return None
    res = checkpoints.restore(project_id, best["id"])
    return {"checkpoint": best["id"], "label": best.get("label", ""), **res}


def rewind(project_id: str, msg_uuid: str, message: str, model: str = "default",
           permission_mode: str = "acceptEdits", fork: bool = False, effort: str = "default",
           thinking: bool = False, session: str = "", path: str = "",
           restore_files: bool = False) -> dict:
    """Rewind the conversation to a past user message and resume from an edited version
    of it — everything after that message is removed (like editing a message on the web).
    The original transcript is backed up first; optionally also revert file changes."""
    if not message.strip():
        return {"ok": False, "error": "empty message"}
    _, pdir, _ = mission.project_dir(project_id)
    if not pdir.exists():
        return {"ok": False, "error": "no conversation to rewind for this project"}
    jsonls = list(pdir.glob("*.jsonl"))
    if not jsonls:
        return {"ok": False, "error": "no conversation to rewind"}
    target = None
    if session:
        cand = pdir / f"{os.path.basename(session)}.jsonl"
        if cand.exists() and cand.parent == pdir:
            target = cand
    if target is None:
        target = max(jsonls, key=lambda f: f.stat().st_mtime)

    try:
        lines = target.read_text(encoding="utf-8").splitlines()
    except OSError as e:
        return {"ok": False, "error": f"could not read transcript: {e}"}
    cut, msg_ts = None, None
    for i, ln in enumerate(lines):
        if not ln.strip():
            continue
        try:
            o = json.loads(ln)
        except Exception:
            continue
        if o.get("uuid") == msg_uuid and o.get("type") == "user":
            cut, msg_ts = i, o.get("timestamp")
            break
    if cut is None:
        return {"ok": False, "error": "could not find that message in the transcript"}

    # kill the live session so the respawn re-reads the file from disk
    live = _live.pop(project_id, None)
    if live is not None:
        _kill_live(live)

    def _is_turn(s: str) -> bool:
        try:
            return json.loads(s).get("type") in ("user", "assistant")
        except Exception:
            return False

    prefix = lines[:cut]
    has_context = any(_is_turn(s) for s in prefix if s.strip())
    reverted = _revert_to_before(project_id, msg_ts) if (restore_files and msg_ts) else None

    if has_context:
        # real conversation precedes this message → back up, truncate, and resume from here
        try:
            bdir = DATA_DIR / "rewind_backups" / project_id
            bdir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, bdir / f"{target.stem}-{int(time.time())}.jsonl")
            target.write_text("\n".join(prefix) + "\n", encoding="utf-8")
        except OSError as e:
            return {"ok": False, "error": f"failed to rewind transcript: {e}"}
        res = send(project_id, message, model=model, permission_mode=permission_mode, fork=fork,
                   images=None, effort=effort, agent="claude", new_session=False,
                   session=session, path=path, thinking=thinking)
    else:
        # editing the very first message → nothing to resume; start a fresh conversation
        # (non-destructive: the original session is left intact as an earlier branch)
        res = send(project_id, message, model=model, permission_mode=permission_mode, fork=fork,
                   images=None, effort=effort, agent="claude", new_session=True,
                   session="", path=path, thinking=thinking)

    res["rewound"] = True
    res["removed_from_line"] = cut
    res["reverted_files"] = reverted
    return res
