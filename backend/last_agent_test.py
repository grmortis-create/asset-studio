"""Which agent opens with a folder: the engine at work there, and the one that spoke there last."""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
from asset_studio import cc_session, config, mission  # noqa: E402

SLUG = "c--x-game"


class LastAgent(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = {}
        for p in (patch.object(config, "DATA_DIR", self.root), patch.object(mission, "DATA_DIR", self.root),
                  patch.object(mission, "claude_projects_dir", lambda: self.root / "claude" / "projects"),
                  patch.object(mission, "alt_homes", lambda: {"river--": "river-home"}),
                  patch.object(cc_session, "live_status", lambda: {"work": self.work}),
                  patch("asset_studio.workspace._claude_id", lambda p: SLUG)):
            p.start()
            self.addCleanup(p.stop)

    def spoke(self, home, ago, file_ago=None):
        d = self.root / home / "projects" / SLUG
        d.mkdir(parents=True, exist_ok=True)
        f = d / "s.jsonl"
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - ago))
        f.write_text(json.dumps({"type": "user", "timestamp": stamp}, separators=(",", ":")) + '\n{"type":"cost-state"}\n')
        at = time.time() - (ago if file_ago is None else file_ago)
        os.utime(f, (at, at))

    def codex(self, ago):
        d = self.root / "codex" / "projects"
        d.mkdir(parents=True)
        (d / f"{SLUG}.json").write_text(json.dumps({"active": "", "threads": {"t": {"updated": time.time() - ago}}}))

    def last(self):
        return mission.last_agent_for("x")["agent"]

    def test_the_last_to_speak_wins(self):
        self.spoke("claude", 500)
        self.spoke("river-home", 900)
        self.assertEqual(self.last(), "claude")

    def test_bookkeeping_is_not_work(self):
        self.spoke("claude", 90000, file_ago=10)
        self.spoke("river-home", 900)
        self.assertEqual(self.last(), "river")

    def test_codex_by_its_turns_not_by_its_file(self):
        self.spoke("claude", 500)
        self.codex(900)                     # its index was written just now, its last turn was not
        self.assertEqual(self.last(), "claude")

    def test_codex_last(self):
        self.spoke("claude", 900)
        self.codex(500)
        self.assertEqual(self.last(), "codex")

    def test_working(self):
        self.work.update({"C--x-game": {"agent": "claude", "elapsed": 50}, "codex--c--x-game": {"agent": "codex", "elapsed": 5},
                          "river--c--x-game-2": {"agent": "river", "elapsed": 1}})
        self.assertEqual(mission.last_agent_for("x")["working"], ["codex", "claude"])

    def test_nothing_yet(self):
        self.assertEqual(mission.last_agent_for("x"), {"agent": "", "at": 0.0, "working": []})


if __name__ == "__main__":
    unittest.main()
