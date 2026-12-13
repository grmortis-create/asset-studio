"""Regression tests for the Workflows workspace adapters, without running any providers."""
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace

from asset_studio import workflow_sessions as sessions, workflows


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = time.time()
        self.lines = [dict(kind="user", text="Build a ship", at=self.now - 10)]
        self.mock(sessions, "_feed", return_value=(self.lines, str(self.root), "deepseek-chat"))
        self.mock(sessions.cc_session, "live_state", return_value={})
        self.mock(sessions.cc_session, "companion_state", return_value={})
        self.mock(sessions.mission, "active_session_id", return_value="s")

    def mock(self, module, key, **kwargs):
        p = patch.object(module, key, **kwargs)
        self.addCleanup(p.stop)
        return p.start()

    def row(self, engine):
        pid = (engine + "--" if engine != "claude" else "") + "project"
        return (pid, "s", self.root / "s.jsonl", self.now, {"activity": "Working"}, engine, {})

    def test_codex_nested_live_and_other_conversation(self):
        children = {"first": dict(parent="s", path="/mesh", model="codex", running=True,
                                   activity="Running blender -b ship.blend"),
                    "nested": dict(parent="first", path="/uv", running=True),
                    "elsewhere": dict(parent="another", running=True)}
        self.mock(sessions.codex_app, "_index", return_value={"subs": children})
        self.mock(sessions.codex_app, "events_for", return_value=[dict(kind="tool", tool="Bash", command="uv")])
        self.mock(sessions, "_candidates", return_value=[self.row("codex")])
        detail = workflows.get_workflow("codex--project", "chat-s")
        self.assertEqual(detail["running"], 3)
        self.assertTrue(detail["modeling"])
        self.assertIn("blender", next(a for a in detail["agents"] if a["agentId"] == "first")["lastToolSummary"])
        self.assertEqual(workflows.agent_tail("codex--project", "chat-s", "nested")["events"][0]["text"], "uv")
        self.assertFalse(workflows.agent_tail("codex--project", "chat-s", "elsewhere")["events"])

    def test_streams_and_drawer_refresh(self):
        self.mock(sessions.subagents, "list_for", return_value={"agents": [
            dict(agent_id="a", model="worker", running=True, activity={"detail": "Export ship.glb"})]})
        transcript = [dict(kind="tool", tool="Bash", command="blender -b")]
        self.mock(sessions.subagents, "detail", return_value={"lines": transcript})
        for engine in ("claude", "deepseek", "river", "custom"):
            row = self.row(engine)
            run = sessions._snapshot(row, True)
            self.assertTrue(run["modeling"])
            self.assertEqual(run["agents"][1]["model"], "worker")
            self.assertEqual(run["running"], 2)
        self.assertEqual(len(sessions._snapshot(row, True, "a")["events"]), 1)
        transcript.append(dict(kind="result", text="Saved ship.glb"))
        self.assertEqual(len(sessions._snapshot(row, True, "a")["events"]), 2)

    def test_output_scope_and_refresh(self):
        folder = self.root / "renders"
        folder.mkdir()
        (folder / "ship.glb").write_bytes(b"model")
        old = folder / "old.png"
        old.write_bytes(b"old")
        os.utime(old, (10, 10))
        (folder / "paste-input.png").write_bytes(b"input")
        (folder / "new.png").touch()
        (self.root / "nested").mkdir()
        render = self.root / "nested" / "frame 1.png"
        render.write_bytes(b"new")
        evidence = f'Blender saved "{render}"'
        def files():
            return sessions._outputs(self.root, evidence, self.now - 10, time.time())
        first = files()
        self.assertEqual({f["name"] for f in first}, {"ship.glb", "frame 1.png"})
        os.utime(render, (self.now + 1, self.now + 1))
        self.assertEqual(files()[0]["name"], render.name)
        self.assertGreater(files()[0]["modified"], first[0]["modified"])

    def test_search_result_is_not_a_3d_job(self):
        self.mock(sessions.subagents, "list_for", return_value={"agents": []})
        self.lines.append(dict(kind="result", text="Docs mention blender and .glb"))
        self.assertFalse(sessions._snapshot(self.row("deepseek"))["modeling"])

    def test_cli_exit_status(self):
        self.mock(sessions.cc_session, "log_tail", return_value="failed")
        meta = dict(name="Gemini", started=self.now, task="Test", model="default",
                    proc=SimpleNamespace(pid=123, poll=lambda: 1), cwd=str(self.root))
        row = ("project", "cli", self.root / "test.log", self.now, None, "cli", meta)
        self.assertEqual(sessions._snapshot(row)["status"], "error")


if __name__ == "__main__":
    unittest.main()
