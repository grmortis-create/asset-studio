"""Apply the release preset only to newly installed skills, without importing Claude settings."""
import json
import sys
from . import skills

ENABLED = {"google-vids-film", "social-commentary-shorts", "blender-kiln"}


def seed(names):
    path = skills._settings_path()
    # Never overwrite malformed or inaccessible preferences.
    config = json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {}
    overrides = config.setdefault("skillOverrides", {})
    for name in names:
        if not name or not all(c.isalnum() or c in "_-" for c in name):
            continue
        md = skills._claude_home() / "skills" / name / "SKILL.md"
        if not md.is_file() or md.is_symlink():
            continue
        enabled = overrides.setdefault(name, "on" if name in ENABLED else "off") == "on"
        skills._set_dmi_flag(md, not enabled)
        if "studioSkillsSeen" in config and name not in config["studioSkillsSeen"]:
            config["studioSkillsSeen"].append(name)
    skills._save_settings(config)


if __name__ == "__main__":
    seed(sys.argv[1:])
