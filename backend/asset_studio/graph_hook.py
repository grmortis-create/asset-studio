"""PreToolUse hook: when a Grep looks for a SYMBOL, hand back the graph's answer.

The instruction in the system prompt is advisory, and advisory loses — dozens of greps went by
this session without anything noticing. This is the part the harness executes rather than the
model chooses.

It does not block. Blocking would be wrong: the graph is AST-derived, so it holds declarations
and misses local closures inside a function, CSS classes and dynamic dispatch — and in a file
built largely from local closures, grep is the correct tool. So the grep always runs, and this
just adds what the graph already knows, which costs ~60 tokens and often saves a read.

It stays quiet unless it can actually help: only for identifier-shaped patterns (a real regex is
a text search, not a symbol lookup), only when a graph exists, and only when the graph has a hit.
"""
from __future__ import annotations

import json
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

# A symbol lookup, not a text search. Anything with regex metacharacters, spaces or quotes is
# someone searching CONTENT (an error string, a TODO), which the graph cannot answer.
_SYMBOL = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{2,63}$")
_TIMEOUT = 2.5          # a hook sits in front of a tool call; never make the user wait


def _settings_port() -> tuple[str, int, bool]:
    """(host, port, graphify_enabled) from the Studio's settings file."""
    try:
        data = json.loads((Path(__file__).resolve().parents[2] / "data" / "settings.json")
                          .read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "127.0.0.1", 8777, True
    host = str(data.get("host") or "127.0.0.1")
    if host in ("0.0.0.0", "::"):
        host = "127.0.0.1"
    return host, int(data.get("port") or 8777), bool(data.get("cc_graphify", True))


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return 0
    if str(payload.get("tool_name") or "") != "Grep":
        return 0
    ti = payload.get("tool_input") or {}
    pattern = str(ti.get("pattern") or "").strip()
    if not _SYMBOL.match(pattern):
        return 0

    root = str(payload.get("cwd") or "").strip()
    if not root or not (Path(root) / "graphify-out" / "graph.json").exists():
        return 0                      # no graph for this project — say nothing
    host, port, enabled = _settings_port()
    if not enabled:
        return 0

    qs = urllib.parse.urlencode({"root": root, "q": pattern, "limit": 4})
    try:
        with urllib.request.urlopen(f"http://{host}:{port}/api/graphify/query?{qs}",
                                    timeout=_TIMEOUT) as r:
            res = json.loads(r.read())
    except Exception:
        return 0
    hits = res.get("matches") or []
    if not hits:
        return 0                      # a local/CSS/text symbol — grep is the right tool, be quiet

    where = "; ".join(f"{h['name']} at {h['at']}" for h in hits[:3])
    more = f" (+{len(hits) - 3} more)" if len(hits) > 3 else ""
    msg = (f"[code graph] '{pattern}' is declared at: {where}{more}. "
           f"That came from the project's symbol graph, not this grep. For callers/callees: "
           f"curl -s --get 'http://{host}:{port}/api/graphify/query' "
           f"--data-urlencode 'root={root}' --data-urlencode 'q={pattern}'. "
           f"The graph holds declarations only — keep grepping for local variables, CSS or strings.")
    print(json.dumps({
        "suppressOutput": True,
        "hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": msg},
    }))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)          # a hook must never break the tool call it sits in front of
