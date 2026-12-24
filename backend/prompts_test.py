"""Prompt History: every message of the conversation the chat shows, and of no other one.
Run: .venv/Scripts/python.exe prompts_test.py
"""
import atexit
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

TMP = Path(tempfile.mkdtemp())
atexit.register(shutil.rmtree, TMP, True)
os.environ["ASSET_STUDIO_DATA"] = str(TMP / "data")      # before the Studio is imported
os.environ["CLAUDE_CONFIG_DIR"] = str(TMP / "claude")

from asset_studio import codex_app, mission, prompts  # noqa: E402
from asset_studio.cc_session import _btw_wrap, _steer_wrap  # noqa: E402

N = 0


def row(kind, **kw):
    global N
    N += 1
    return {"type": kind, "uuid": f"u{N}", "timestamp": f"2026-12-24T01:{N // 60 % 60:02d}:{N % 60:02d}.000Z", **kw}


def user(text, **kw):
    return row("user", message={"role": "user", "content": [{"type": "text", "text": text}]}, **kw)


def said(text):
    return row("assistant", message={"role": "assistant", "content": [{"type": "text", "text": text}]})


def queued(text, **kw):
    return row("attachment", attachment={"type": "queued_command", "commandMode": "prompt",
                                         "prompt": [{"type": "text", "text": text}], **kw})


def tool(text):
    return row("user", message={"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": text}]})


class Prompts(unittest.TestCase):
    def setUp(self):
        global N
        N = 0
        self.dir = Path(tempfile.mkdtemp(dir=TMP))
        self.pid = "c--" + self.dir.name
        self.home = mission.claude_projects_dir() / self.pid
        self.home.mkdir(parents=True)
        prompts._INDEX.clear()

    def write(self, *rows, session="s1", mode="ab", pid=""):
        d = mission.claude_projects_dir() / (pid or self.pid)
        d.mkdir(parents=True, exist_ok=True)
        with open(d / f"{session}.jsonl", mode) as fh:
            for r in rows:
                fh.write(json.dumps(r, separators=(",", ":"), ensure_ascii=False).encode("utf-8") + b"\n")

    def texts(self, session="", pid=""):
        return [p["text"] for p in prompts.listing(pid or self.pid, session)["prompts"]]

    def test_all_of_a_long_conversation(self):
        for i in range(40):                 # more tool output than the chat feed ever reads back
            self.write(user(f"prompt {i}"), tool("x" * 700_000), said(f"answer {i}"))
        got = prompts.listing(self.pid)["prompts"]
        self.assertEqual([p["text"] for p in got], [f"prompt {i}" for i in range(40)])
        self.assertEqual(got[0]["answer"], "answer 0")

    def test_only_what_the_user_wrote(self):
        self.write(user("one"), user("[Image: original 10x10, displayed at 5x5]", isMeta=True),
                   user("This session is being continued from a previous conversation that ran out", isCompactSummary=True),
                   user("<task-notification> <task-id>b</task-id>"), user("[Request interrupted by user]"),
                   user("<command-name>/compact</command-name>"), user("why is <task-notification> in my log?"),
                   user("two\n\n[Asset Studio delegation] Only if this is a real request"))
        self.assertEqual(self.texts(), ["one", "why is <task-notification> in my log?", "two"])

    def test_sent_while_it_worked(self):
        self.write(user("build it"), queued(_steer_wrap("make it blue")), said("blue now"),
                   queued(_btw_wrap("fyi")), queued("<agent-message from=\"a\">hi", origin={"kind": "peer"}),
                   queued("hello from another chat", origin={"kind": "peer"}),
                   row("attachment", attachment={"type": "queued_command", "commandMode": "task-notification", "prompt": "x"}))
        got = prompts.listing(self.pid)["prompts"]
        self.assertEqual([(p["text"], bool(p.get("steer"))) for p in got],
                         [("build it", False), ("make it blue", True), ("fyi", True)])
        self.assertEqual(got[1]["answer"], "blue now")
        # ...and it stays in the chat, without an id: that would offer a rewind there is no row for
        rows = [e for e in mission.project_feed(self.pid)["lines"] if e["kind"] == "user"]
        self.assertEqual([bool(e.get("ref")) for e in rows], [False, True, True])
        self.assertIn("make it blue", rows[1]["text"])
        self.assertNotIn("id", rows[1])
        # the phone draws the same rows, without the label the agent reads
        from asset_studio import phone
        mine = [r for r in phone.compact(mission.project_feed(self.pid)["lines"]) if r["kind"] == "user"]
        self.assertEqual([r["text"] for r in mine], ["build it", "make it blue", "fyi"])

    def test_every_conversation_is_its_own(self):
        other = self.pid + "-b"
        self.write(user("old"), session="old")
        self.write(user("new"), session="new")
        self.write(user("theirs"), pid=other)
        self.assertEqual(self.texts("old"), ["old"])
        self.assertEqual(self.texts("new"), ["new"])
        self.assertEqual(self.texts(pid=other), ["theirs"])
        self.assertEqual(self.texts("no-such"), [])
        self.assertEqual(self.texts("../" + other + "/s1"), [])
        self.assertEqual(self.texts(pid="../.."), [])

    def test_grows_and_is_rewound(self):
        self.write(user("one"), said("a"))
        rev = prompts.listing(self.pid)["rev"]
        self.assertTrue(prompts.listing(self.pid, known=rev)["same"])
        self.write(said("a, corrected"))
        r = prompts.listing(self.pid, known=rev)
        self.assertEqual(r["prompts"][0]["answer"], "a, corrected")
        half = json.dumps(user("two"), separators=(",", ":")).encode()
        f = self.home / "s1.jsonl"
        with open(f, "ab") as fh:
            fh.write(half[:30])
        self.assertEqual(self.texts(), ["one"])
        with open(f, "ab") as fh:
            fh.write(half[30:] + b"\n")
        self.assertEqual(self.texts(), ["one", "two"])
        self.write(user("one, edited, and much longer than what was here before " * 20), mode="wb")
        self.assertEqual(len(self.texts()), 1)
        self.assertTrue(self.texts()[0].startswith("one, edited"))

    def test_saved_for_the_next_start(self):
        self.write(user("one"), said("a"))
        prompts._SAVE_AFTER, old = 0, prompts._SAVE_AFTER
        self.addCleanup(setattr, prompts, "_SAVE_AFTER", old)
        self.texts()
        prompts._INDEX.clear()
        self.write(user("two"))
        ix = prompts._index(self.home.resolve() / "s1.jsonl")
        self.assertGreater(ix.at, 0)
        self.assertEqual(self.texts(), ["one", "two"])

    def test_whole_text_on_request(self):
        self.write(user("long " * 500), said("answer " * 500))
        p = prompts.listing(self.pid)["prompts"][0]
        self.assertTrue(p["more"])
        r = prompts.full(self.pid, "", p["id"])
        self.assertEqual((r["text"], len(r["answer"])), (("long " * 500).strip(), 3500))
        self.assertFalse(prompts.full(self.pid, "", "nope")["ok"])

    def test_gpt_chats(self):
        codex_app._THREADS.mkdir(parents=True, exist_ok=True)
        for tid, word in (("t1", "first"), ("t2", "second")):
            for r in ({"t": "user", "at": 1.0, "text": word + "\n\n[Asset Studio delegation] Only if"},
                      {"t": "user", "at": 2.0, "text": "steer", "steer": True}):
                codex_app._log(tid, r)
        got = prompts.listing("codex--" + self.pid, "t1")
        self.assertEqual([p["text"] for p in got["prompts"]], ["first", "steer"])
        self.assertEqual(got["prompts"][0]["key"], "first")
        self.assertTrue(prompts.listing("codex--" + self.pid, "t1", got["rev"])["same"])
        self.assertNotIn("same", prompts.listing("codex--" + self.pid, "t2", got["rev"]))
        self.assertEqual(self.texts(), [])           # Claude's chat of the same project


if __name__ == "__main__":
    unittest.main()
