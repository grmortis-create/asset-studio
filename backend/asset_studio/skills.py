"""Claude Code skills — list what's installed, toggle each on/off, track when added.

Personal skills (~/.claude/skills/<name>/SKILL.md) are available in EVERY project
and in the studio's headless `claude -p` runs. Enable/disable is enforced two ways:

* ``disable-model-invocation: true`` in the SKILL.md frontmatter — the Claude-native
  way to keep a skill from auto-loading (so it costs no context until enabled), and
* the ``skillOverrides`` map in ~/.claude/settings.json ("on" | "off") for the studio UI.

NEW skills start DISABLED: the studio remembers which skill ids it has already seen
(``studioSkillsSeen``); anything that appears later defaults to off so the user opts
it in from the Skills tab. Existing skills are seeded as "seen" on first run so they
keep their current state.

EXCEPT a skill marked ``studio-required: true`` in its frontmatter: a rule depends on it (for
example a CLAUDE.md line "invoke blender-5 before any Blender call"). Defaulting one of those off
makes the Skill tool refuse every agent, and the agents then work without it (2026-11-03). So it
starts ON and a stray disable flag is removed. Only the user's own switch can turn it off.
"""
from __future__ import annotations

import datetime
import hashlib
import tempfile
import json
import os
from pathlib import Path


def _claude_home() -> Path:
    base = os.environ.get("CLAUDE_CONFIG_DIR")
    return Path(base) if base else (Path.home() / ".claude")


def _settings_path() -> Path:
    return _claude_home() / "settings.json"


def _load_settings() -> dict:
    try:
        return json.loads(_settings_path().read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def _save_settings(data: dict) -> None:
    p = _settings_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(p)


def _fmt_ts(ts: float) -> str:
    if not ts:
        return ""
    try:
        return datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")
    except (OverflowError, OSError, ValueError):
        return ""


def _frontmatter(text: str) -> dict:
    """Pull fields from a SKILL.md YAML frontmatter block (no yaml dep). Works for both
    top-level keys and ones nested under ``metadata:`` (indentation is stripped first)."""
    out: dict = {}
    if not text.lstrip().startswith("---"):
        return out
    body = text.lstrip()[3:]
    end = body.find("\n---")
    block = body[:end] if end != -1 else body
    keys = ("name", "description", "created", "updated", "category", "disable-model-invocation",
            "studio-required")
    for line in block.splitlines():
        s = line.strip()
        for key in keys:
            if s.lower().startswith(key + ":") and key not in out:
                out[key] = s.split(":", 1)[1].strip().strip("\"'")
    return out


def _dmi_disabled(fm: dict) -> bool:
    """True if the frontmatter marks the skill user-invoked-only (not auto-loaded)."""
    return str(fm.get("disable-model-invocation", "")).strip().lower() in ("true", "yes", "1")


def _required(fm: dict) -> bool:
    """True if a rule depends on this skill, so the new-skill default must not turn it off."""
    return str(fm.get("studio-required", "")).strip().lower() in ("true", "yes", "1")


def _set_dmi_flag(md: Path, disabled: bool) -> bool:
    """Add/remove `disable-model-invocation: true` inside a SKILL.md frontmatter block.
    This is what actually keeps a skill from auto-loading (zero context cost) until the
    user enables it. Returns True on a successful write."""
    try:
        text = md.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False
    lines = text.splitlines(keepends=True)
    start = end = None
    for i, ln in enumerate(lines):
        if ln.strip() == "---":
            if start is None:
                start = i
            else:
                end = i
                break
    if start is None or end is None:
        return False
    block = [ln for ln in lines[start + 1:end]
             if not ln.strip().lower().startswith("disable-model-invocation:")]
    if disabled:
        block.append("disable-model-invocation: true\n")
    try:
        md.write_text("".join(lines[:start + 1] + block + lines[end:]), encoding="utf-8")
        return True
    except OSError:
        return False


def _entry(sk_dir: Path, md: Path, scope: str) -> dict:
    fm: dict = {}
    try:
        fm = _frontmatter(md.read_text(encoding="utf-8", errors="ignore"))
    except OSError:
        pass
    try:
        ctime = md.stat().st_ctime   # creation time on Windows
    except OSError:
        ctime = 0.0
    return {
        "id": sk_dir.name, "name": fm.get("name") or sk_dir.name,
        "description": fm.get("description", ""), "scope": scope,
        "category": fm.get("category", ""),
        "created": fm.get("created") or _fmt_ts(ctime),
        "created_ts": ctime,
        "updated": fm.get("updated", ""),
        "_dmi": _dmi_disabled(fm),
        "required": _required(fm),
        "_md": str(md),
    }


def _scan_dir(dir_path: Path, scope: str) -> list[dict]:
    out: list[dict] = []
    if not dir_path.exists():
        return out
    try:
        children = sorted(dir_path.iterdir(), key=lambda x: x.name.lower())
    except OSError:
        return out
    for sk in children:
        md = sk / "SKILL.md"
        if sk.is_dir() and md.exists():
            out.append(_entry(sk, md, scope))
    return out


def _project_cwd(project_id: str) -> str:
    try:
        from . import cc_session
        cwd, _ = cc_session._resolve(project_id)
        return cwd or ""
    except Exception:
        return ""


_LIST_CACHE: dict = {}          # project_id -> (expires_at, result)
_LIST_TTL = 20.0


def invalidate() -> None:
    """Skills changed (a toggle, an install) — drop the cache so the next read is honest."""
    _LIST_CACHE.clear()


def list_skills(project_id: str = "", *, cwd: str = "") -> list[dict]:
    """Cached briefly. Building this walks ~/.claude/plugins for SKILL.md and parses the
    frontmatter of every hit — measured ~400 ms — and it is fetched whenever the composer or the
    Skills panel mounts. Skills change when the user toggles one, which invalidates the cache,
    so the only staleness is a file edited by hand outside the Studio."""
    import time as _t
    key = ("", cwd) if cwd else (project_id, "")
    hit = _LIST_CACHE.get(key)
    if hit and hit[0] > _t.monotonic():
        return hit[1]
    out = _list_skills_uncached(project_id, cwd)
    _LIST_CACHE[key] = (_t.monotonic() + _LIST_TTL, out)
    return out


def _list_skills_uncached(project_id: str = "", cwd: str = "") -> list[dict]:
    home = _claude_home()
    data = _load_settings()
    overrides = dict(data.get("skillOverrides") or {})
    items = _scan_dir(home / "skills", "personal")
    # plugin skills (best-effort, bounded)
    plugins = home / "plugins"
    if plugins.exists():
        try:
            for md in list(plugins.rglob("SKILL.md"))[:300]:
                items.append(_entry(md.parent, md, "plugin"))
        except OSError:
            pass
    if project_id or cwd:
        cwd = cwd or _project_cwd(project_id)
        if cwd:
            items += _scan_dir(Path(cwd) / ".claude" / "skills", "project")

    # NEW skills default to OFF. Seed "seen" with everything present on first run so
    # existing skills keep their state; only ids that appear later default disabled.
    seen = set(data.get("studioSkillsSeen") or [])
    first_run = "studioSkillsSeen" not in data
    changed = False
    if first_run:
        seen = {it["id"] for it in items}
        data["studioSkillsSeen"] = sorted(seen)
        changed = True
    else:
        for it in items:
            if it["id"] in seen:
                continue
            seen.add(it["id"])
            changed = True
            if it["required"]:                                # a rule needs it: never default it off
                overrides[it["id"]] = "on"
                continue
            overrides[it["id"]] = "off"                       # default the newcomer off
            if it["scope"] == "personal" and not it["_dmi"]:  # real enforcement on our skills
                if _set_dmi_flag(Path(it["_md"]), True):
                    it["_dmi"] = True
            changed = True
        if changed:
            data["studioSkillsSeen"] = sorted(seen)
    if changed:
        data["skillOverrides"] = overrides
        _save_settings(data)

    # de-dupe by id; disabled if the frontmatter flag is set OR the override is "off"
    out: list[dict] = []
    dedupe: set[str] = set()
    for it in items:
        if it["id"] in dedupe:
            continue
        dedupe.add(it["id"])
        # A required skill with the flag but no "off" from the user: the flag is not their choice.
        if it["required"] and it["_dmi"] and it["scope"] == "personal" and overrides.get(it["id"]) != "off":
            if _set_dmi_flag(Path(it["_md"]), False):
                it["_dmi"] = False
        choice = overrides.get(it["id"])
        disabled = choice == "off" or (it["_dmi"] and choice != "on")
        # make a disabled choice REAL on our own skills: a frontmatter flag actually keeps
        # Claude from auto-loading it (token savings), vs. the studio-only override map.
        if disabled and not it["_dmi"] and it["scope"] == "personal" and it.get("_md"):
            if _set_dmi_flag(Path(it["_md"]), True):
                it["_dmi"] = True
        it["enabled"] = not disabled
        it["state"] = "off" if disabled else "on"
        it.pop("_dmi", None)
        it["path"] = it.pop("_md")
        out.append(it)
    out.sort(key=lambda x: x.get("created_ts") or 0, reverse=True)  # newest added first
    return out


def set_skill(skill_id: str, enabled: bool) -> dict:
    invalidate()          # a toggle must show up immediately, not after the cache expires
    data = _load_settings()
    ov = dict(data.get("skillOverrides") or {})
    ov[skill_id] = "on" if enabled else "off"
    data["skillOverrides"] = ov
    seen = set(data.get("studioSkillsSeen") or [])
    seen.add(skill_id)                       # a user decision counts as "seen"
    data["studioSkillsSeen"] = sorted(seen)
    _save_settings(data)
    # real enforcement: flip the frontmatter flag on the personal SKILL.md if present
    md = _claude_home() / "skills" / skill_id / "SKILL.md"
    if md.exists():
        _set_dmi_flag(md, not enabled)
    return {"ok": True, "id": skill_id, "enabled": enabled, "state": ov[skill_id]}


def agent_note(cwd: str) -> str:
    """One current, workspace-specific catalog for every agent. Bodies are loaded on demand."""
    if not cwd:
        return ""
    from .config import DATA_DIR
    try:
        active = [{k: row[k] for k in ("id", "name", "description", "path")}
                  for row in list_skills(cwd=cwd) if row["enabled"]]
        folder = DATA_DIR / "skill-index"
        folder.mkdir(parents=True, exist_ok=True)
        key = hashlib.sha256(os.path.normcase(os.path.abspath(cwd)).encode()).hexdigest()[:20]
        dest = folder / (key + ".json")
        payload = json.dumps(active, ensure_ascii=False, indent=2)
        if not dest.exists() or dest.read_text(encoding="utf-8") != payload:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder, delete=False) as f:
                f.write(payload)
            try:
                os.replace(f.name, dest)
            finally:
                Path(f.name).unlink(missing_ok=True)
        if not active:
            return "Asset Studio skills are off for this workspace. Ignore earlier Studio skill lists."
        names = ", ".join(a["id"] for a in active)
        revision = hashlib.sha256(payload.encode()).hexdigest()[:10]
        return ("Asset Studio skills enabled for this workspace: " +
                (names if len(names) <= 1500 else str(len(active)) + " skills") +
                ". The current catalog (" + revision + ") with descriptions and exact SKILL.md paths is " + str(dest) +
                ". Check the catalog for relevant skills, read their SKILL.md before using them, "
                "and resolve supporting files relative to each skill folder. Only use enabled Studio "
                "skills. Share this catalog path with any delegated agents.")
    except (OSError, ValueError, KeyError, TypeError):
        return ""
