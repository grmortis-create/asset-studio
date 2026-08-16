"""Central configuration & path management for Asset Studio.

All runtime configuration lives in a single JSON file under the data directory so
the whole app is portable and local-first. API keys are *not* stored here — they go
in the OS keychain (see :mod:`asset_studio.keychain`).
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

load_dotenv()

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
# Repo root = .../STUDIO ; backend pkg = .../STUDIO/backend/asset_studio
PKG_DIR = Path(__file__).resolve().parent
BACKEND_DIR = PKG_DIR.parent
ROOT_DIR = BACKEND_DIR.parent

DATA_DIR = Path(os.environ.get("ASSET_STUDIO_DATA", ROOT_DIR / "data")).resolve()
ASSETS_DIR = DATA_DIR / "assets"
JOBS_DIR = DATA_DIR / "jobs"
DB_PATH = DATA_DIR / "catalog.db"
SETTINGS_PATH = DATA_DIR / "settings.json"
FRONTEND_DIST = ROOT_DIR / "frontend" / "dist"

for _p in (DATA_DIR, ASSETS_DIR, JOBS_DIR):
    _p.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------------------
# Defaults — written to settings.json on first run; user-editable from the UI.
# ---------------------------------------------------------------------------
DEFAULT_SETTINGS: dict[str, Any] = {
    "host": "127.0.0.1",
    "port": 8777,
    "default_providers": {
        "image2d": "placeholder-image",
        "process2d": "rembg",
        "gen3d": "placeholder-3d",
        "texture": "tripo-texture",
        "rig": "blender-rig",
        "optimize": "gltf-transform",
        "qa": "turntable",
    },
    # local tool locations / endpoints — override to point at your installs
    "tools": {
        "comfyui_url": "http://127.0.0.1:8188",
        "blender_path": "blender",            # on PATH, or absolute path to blender.exe
        "gltf_transform_cmd": "gltf-transform",  # npm i -g @gltf-transform/cli
        "trellis_url": "http://127.0.0.1:7860",
        "trellis_space": "",   # HuggingFace TRELLIS Space id for hosted mode, e.g. "JeffreyXiang/TRELLIS"
        "hunyuan_url": "http://127.0.0.1:8080",
        "unirig_path": "",
        "claude_path": "",   # auto-detected from the VSCode extension if blank
    },
    # defaults for sending messages to Claude Code sessions from Mission Control
    "session_defaults": {"model": "default", "permission_mode": "acceptEdits", "fork": False},
    # extra folders opened in the Workspace that aren't Claude Code projects (yet)
    "workspace_roots": [],
    # tell Claude (on studio sends) it can call the 2D/3D generator API
    "studio_tools_prompt": True,
    # keep one live `claude` process per project so messages stream in instantly
    # (fire several back-to-back without waiting, like the VS Code extension)
    "cc_streaming": True,
    # when the session model is Fable, append a compact token-efficiency directive to the system
    # prompt (act-don't-resurvey, outcome-first, no unrequested refactors, route subagents cheaply
    # via the ai-token-routing skill). Style-only — it never caps Fable's reasoning power.
    "cc_fable_efficient": True,
    # always request Claude's 1M-token context window via the `[1m]` model suffix.
    # Opus 1M is included on Max/Team/Enterprise at no extra cost (Sonnet 1M costs
    # usage credits, so only Opus is auto-upgraded). Set false for the standard 200k window.
    "cc_1m": True,
    # auto-capture reusable build knowledge as personal skills (studio-ui/game/backend/integrations/
    # general) while you work — ON by default; toggle off from the chat box (🎓) to save tokens.
    "cc_autolearn": True,
    # inject the persistent auto-memory (MEMORY.md) on sends; OFF = tell Claude not to read/use/update it.
    "cc_memory": True,
    # Fast mode: Claude Opus with faster output (it does NOT drop to a smaller model). Applies to
    # the Opus models only — Fable/Sonnet/Haiku ignore it. Headless sessions must opt in, so the
    # Studio writes the opt-in into the per-session settings file it already passes.
    "cc_fast_mode": False,
    # active output style — a system-prompt overlay that changes HOW Claude writes, never what it may
    # do. Claude Code's own ~/.claude/output-styles/<id>.md format, so a style set here is the same one
    # `/output-style` uses in a terminal. "" = off (Claude's default voice). Bundled: "asd-ste100".
    "cc_output_style": "",
    # surface graphify: when ON, Claude is told a queryable knowledge graph exists for the project and to
    # prefer `graphify query` over broad grep/read (self-heals: installs graphifyy on first use if missing).
    # ON by default — re-discovery (re-grepping what's already mapped) is the #1 token sink on code
    # projects; toggle off per taste from the chat box.
    "cc_graphify": True,
    # optional token budgets (per rolling window) to turn usage into a % gauge
    "usage_budgets": {},  # e.g. {"session": 1500000, "daily": 5000000, "weekly": 20000000}
    # fraction of the model context window at which Claude Code auto-compacts
    "auto_compact_at": 0.92,
    # context window in tokens; 0 = auto (200k, or 1M if a session exceeds 200k)
    "context_window": 0,
    # browser used by the workspace "open in browser" button. Blank = auto-detect Chrome on any
    # drive, then fall back to the OS default. May be the exe or the folder that holds it.
    "chrome_path": "",
    # feature toggles from Settings → Plugins: {tab_id: bool}. Absent = on, so a tab added by a
    # newer build never disappears because an older settings file has not heard of it.
    # Background helpers keep their own keys (cc_graphify, cc_autolearn…) and are listed there too.
    "plugins": {},
    # microphone button in the chat box (local Whisper). Off = the button is hidden and the
    # model is never loaded, so it holds no GPU memory.
    "voice_enabled": True,
    # move automation browser windows that open themselves off the main screen (the sweeper
    # re-reads this every tick, so the toggle takes effect without a restart)
    "sweep_browser_windows": True,
    # cost tracking ledger settings
    "currency": "USD",
    "web_size_budget_kb": 5000,
    "telemetry": False,
    # drop cached GPU models after this many idle seconds so idle VRAM ~= 0 (0 = never release)
    "gpu_idle_release_seconds": 90,
    # local model servers Asset Studio can launch on demand (user fills in commands)
    "auto_start_services": True,
    "services": {},          # per-service overrides: {id: {command, cwd, autostart, health_url, port}}
    # voice input (local Whisper via faster-whisper — installed self-contained on first use).
    # voice_task: "translate" = any spoken language → English (incl. Greek); "transcribe" = keep spoken.
    "voice_model": "large-v3",     # best accuracy; switchable (small/medium/large-v3) — bigger = slower on CPU
    "voice_task": "translate",
    "voice_idle_unload_seconds": 180,   # free the Whisper model's GPU VRAM after this idle; 0 = keep loaded
    # safety guards
    "min_free_gb": 3.0,             # block jobs when disk free below this
    "monthly_spend_cap_usd": 0.0,   # 0 = disabled; blocks paid jobs past the cap
}


class Settings:
    """Lazy JSON-backed settings store. Reloads from disk; writes atomically."""

    def __init__(self, path: Path = SETTINGS_PATH):
        self.path = path
        self._cache: dict[str, Any] | None = None

    def _load(self) -> dict[str, Any]:
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                data = {}
        else:
            data = {}
        # deep-merge defaults so new keys appear after upgrades
        merged = _deep_merge(DEFAULT_SETTINGS, data)
        return merged

    def all(self) -> dict[str, Any]:
        if self._cache is None:
            self._cache = self._load()
        return self._cache

    def get(self, key: str, default: Any = None) -> Any:
        return self.all().get(key, default)

    def update(self, patch: dict[str, Any]) -> dict[str, Any]:
        cur = self.all()
        merged = _deep_merge(cur, patch)
        self._cache = merged
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(merged, indent=2), encoding="utf-8")
        tmp.replace(self.path)
        return merged

    def reload(self) -> dict[str, Any]:
        self._cache = None
        return self.all()


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    out = dict(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


settings = Settings()
