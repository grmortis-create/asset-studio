from contextlib import ExitStack
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from asset_studio import game_review as review, project_memory as memory, cc_session, mission
from asset_studio.agent_runtime import codex_app


class ProjectTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.root = base / "game"
        self.root.mkdir()
        self.options = {}
        stack = ExitStack()
        self.addCleanup(stack.close)
        for module in (memory, review, cc_session):
            stack.enter_context(patch.object(module, "settings", self.options))
        stack.enter_context(patch.object(memory, "_DIR", base / "memory"))
        stack.enter_context(patch.object(review, "_DIR", base / "review"))
        self.feed = stack.enter_context(patch.object(mission, "project_feed", return_value={"lines": []}))

    def test_handoff(self):
        root = self.root
        memory.edit(root, notes={"goal":"Launch"})
        memory.accepted(root, "claude", "game", "s", 10)
        self.feed.return_value["lines"] = [
            dict(at=9, todos=[dict(content="private")]),
            dict(at=12, kind="user", text="private"),
            dict(at=13, kind="tool", diff="private", subtitle="game.py"),
            dict(at=14, kind="tool", command="pytest private"),
            dict(at=15, kind="result", ok=True, text="private")]
        for provider in ("codex", "deepseek"):
            note = memory.prepare(root, provider, "go")
            for value in ("Launch", "game.py", "pytest exited successfully"):
                self.assertIn(value, note)
            self.assertNotIn("private", note)
        self.assertFalse(memory.prepare(root.parent, "codex", "go"))
        self.assertFalse(memory.prepare(root, "claude", "go"))
        self.assertTrue(memory.prepare(root, "claude", "go", True))
        memory.edit(root, enabled=False)
        self.assertFalse(memory.prepare(root, "codex", "go"))
        memory.edit(root, enabled=True)
        self.options["shared_project_memory"] = False
        memory.accepted(root, "codex", "game", "other", 20)
        self.assertFalse(memory.view(root)["source"])
        self.assertFalse(memory.prepare(root, "codex", "go"))

    def test_prompt(self):
        root = self.root
        with patch.object(cc_session.threading, "Thread"), patch.object(codex_app, "send", return_value={"ok":True,"session_id":"abc"}) as send:
            def prompt():
                cc_session.send("game", "draw", path=str(root), agent="codex")
                return send.call_args.args[1]
            self.assertEqual(prompt(), "draw")
            self.assertEqual(memory.view(root)["source"], "codex")
            review.decide(root, manual=True)
            self.assertIn("studio-review/", prompt())
            self.options["game_dashboard"] = False
            self.assertEqual(prompt(), "draw")
            self.options.clear()
            review.decide(root, manual=False)
            self.assertEqual(prompt(), "draw")

    def test_streaming_providers(self):
        from asset_studio import agents, keychain, chat_providers
        root = str(self.root)
        with ExitStack() as stack:
            stack.enter_context(patch.object(chat_providers, "get", side_effect=lambda key: {"name":"DeepSeek"} if key=="deepseek" else None))
            for obj, attr, result in [
                (cc_session.threading, "Thread", None), (mission, "remember_active_session", None),
                (cc_session, "_resolve", (root, "s")), (agents, "detect", "mock"),
                (keychain, "has_key", True)]:
                stack.enter_context(patch.object(obj, attr, return_value=result))
            stream = stack.enter_context(patch.object(cc_session, "_send_streaming",
                return_value={"ok":True,"cwd":root,"session_id":"s"}))
            for provider in ("claude", "deepseek"):
                review.decide(self.root, manual=False)
                result = cc_session.send("game", "draw", path=root, agent=provider)
                self.assertTrue(result.get("ok"),result)
                self.assertEqual(stream.call_args.args[1], "draw")
                self.assertEqual(memory.view(root)["source"], provider)
                review.decide(self.root, manual=True)
                result = cc_session.send("game", "draw", path=root, agent=provider)
                self.assertTrue(result.get("ok"),result)
                self.assertIn("studio-review/", stream.call_args.args[1])

    def test_review(self):
        root = self.root
        for ext in ("wav", "glb", "png", "mp4"):
            (root / ("sample."+ext)).write_bytes(b"sample")
        def assets():
            return review.inventory(root)["assets"]
        self.assertEqual({a["kind"] for a in assets()}, {"Audio","Models","Art","Video"})
        self.assertTrue(all(a["status"]=="approved" for a in assets()))
        review.decide(root, manual=True)
        self.assertTrue(all(a["status"]=="pending" for a in assets()))
        a = assets()[0]
        for status in ("rejected","approved"):
            review.decide(root, file=a["file"], version=a["version"], decision=status)
            self.assertEqual(assets()[0]["status"],status)
        (root / a["file"]).write_bytes(b"changed")
        self.assertTrue(all(a["status"]=="pending" for a in assets()))
        with self.assertRaises(ValueError):
            review.decide(root, file=a["file"], version=a["version"], decision="approved")


if __name__ == "__main__":
    unittest.main()
