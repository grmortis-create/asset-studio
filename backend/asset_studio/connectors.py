"""Additional desktop-approved MCP servers for interactive agent sessions."""
import hashlib
import json
import re

from . import config


def active(*, codex=False):
    try:
        data = json.loads((config.DATA_DIR / "connectors.json").read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return {}
    result = {}
    for name, item in (data.items() if isinstance(data, dict) else ()):
        if not isinstance(item, dict) or item.get("enabled") is not True:
            continue
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", name) or name.lower() in {
            "studio", "blender", "__proto__", "prototype", "constructor"
        }:
            continue
        server = item.get("server")
        if not isinstance(server, dict):
            continue
        kind = server.get("type")
        if kind == "http" and str(server.get("url")).startswith(("https://", "http://")):
            entry = {"url": server["url"]}
        elif kind == "stdio" and isinstance(server.get("command"), str) and server["command"].strip():
            args, env = server.get("args", []), server.get("env", {})
            if not isinstance(args, list) or not all(isinstance(v, str) for v in args):
                continue
            if not isinstance(env, dict) or not all(isinstance(v, str) for v in env.values()):
                continue
            entry = {"command": server["command"], "args": args, "env": env}
        else:
            continue
        result[name] = entry if codex else {"type": kind, **entry}
    return result


def signature():
    return hashlib.sha256(json.dumps(active(), sort_keys=True).encode()).hexdigest()
