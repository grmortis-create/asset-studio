"""Claude Code PostToolUse hook: deliver a pending /btw side-note INTO the running turn.

Writing to the CLI's stdin mid-turn only QUEUES a message for the NEXT turn — the running
agentic loop never sees it. Hooks are the real mid-turn channel: this fires after every
tool call, and its `additionalContext` lands in the model's context at that step boundary.

The Studio writes the raw note to a per-project file; this script atomically claims it
(os.replace beats the turn-end fallback in cc_session, so the note is delivered exactly
once) and emits it as additionalContext. Standalone on purpose: no package imports, runs
with any Python. The settings JSON wraps it in `cmd /c if exist ...` so the per-tool-call
cost when there is NO note is one cmd spawn, no Python.
"""
import json
import os
import sys


def main() -> int:
    p = sys.argv[1] if len(sys.argv) > 1 else ""
    if not p or not os.path.exists(p):
        return 0
    tmp = p + ".consuming"
    try:
        os.replace(p, tmp)          # atomic claim — the fallback can no longer double-send it
        with open(tmp, "r", encoding="utf-8") as fh:
            note = fh.read().strip()
        os.remove(tmp)
    except OSError:
        return 0
    if not note:
        return 0
    ctx = ("↪ LIVE side-note from the user (sent with /btw while you work — they want you to see it "
           "NOW, mid-task, not after you finish):\n" + note +
           "\n— Take it into account from this step onward. Acknowledge it in ONE short line in your "
           "final answer. Do NOT derail the current task unless the note itself asks you to.")
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse",
                                             "additionalContext": ctx}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
