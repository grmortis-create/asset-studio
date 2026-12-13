"""Shared chat and delegation tests with local stand-ins for every provider."""
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from asset_studio import cc_session as cc, codex_app, team, mcp_engine


class TeamTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name
        for key, value in [("_DIR", Path(tmp.name)), ("_hosts", {}), ("_jobs", {})]:
            self.start(patch.object(team, key, value))

    def start(self, obj):
        self.addCleanup(obj.stop)
        return obj.start()

    def wait(self, pid, sid):
        for _ in range(100):
            rows = team.state(pid, sid)
            if rows and not any(r["running"] for r in rows.values()):
                return rows
            time.sleep(.02)
        self.fail("worker did not finish")

    def test_parallel_and_history(self):
        ready = threading.Barrier(2, timeout=1)
        def answer(agent, *args):
            ready.wait()
            return "answer from " + agent
        self.start(patch.object(team, "_answer", side_effect=answer))
        self.start(patch.object(cc, "_send_primary", return_value={"ok": True, "session_id": "s"}))
        self.start(patch.object(cc, "alt_agent", return_value=None))
        cc.send("folder", "test", agent="codex", path=self.root,
                companions=[{"id": a} for a in ["codex", "claude", "claude", "gemini"]])
        rows = self.wait("codex--folder", "s")
        self.assertEqual({r["text"] for r in rows.values()}, {"answer from claude", "answer from gemini"})
        team._jobs.clear()
        self.assertEqual(team.state("codex--folder", "s"), rows)
        self.assertFalse(team.state("codex--folder", "different"))
        self.assertFalse(team.state("folder", "s"))
        self.assertEqual(codex_app.feed("folder", session="s")["companions"], rows)

    def test_delegation(self):
        self.start(patch.object(team, "active", return_value="s"))
        self.start(patch.object(team, "_answer", return_value="review result"))
        token = team.register("folder", self.root)
        self.assertFalse(team.delegate("wrong", "codex", "task")["ok"])
        job = team.delegate(token, "codex", "task")
        self.assertTrue(job["ok"])
        self.assertEqual(team.delegate(token, job_id=job["job_id"])["text"], "review result")
        self.assertFalse(team.delegate(team.register("other", self.root), job_id=job["job_id"])["ok"])

    def test_mixed_agents_live_list_and_details(self):
        from asset_studio import subagents, mission
        from asset_studio.routers import mission as api
        self.start(patch.object(cc, "_live", {"folder": object(), "river--folder": object()}))
        self.start(patch.object(cc, "is_sending", return_value=False))
        self.start(patch.object(cc, "live_state", return_value={}))
        self.start(patch.object(mission, "alt_prefix", side_effect=lambda pid: "river--" if pid.startswith("river--") else ""))
        self.start(patch.object(subagents, "working", return_value=[{"moving":True}]))
        self.start(patch.object(team, "active", return_value="s"))
        for key, value in [("_CONVS", {}), ("_PARENT", {}), ("_OWNER", {"parent": "folder"}),
                           ("_index", lambda pid: {}), ("_read_log", lambda sub: []),
                           ("_log", lambda *a: None), ("_publish", lambda *a, **k: None)]:
            self.start(patch.object(codex_app, key, value))
        conv = codex_app._conv("folder")
        conv.thread_id = "parent"
        codex_app._on_main_note(conv,"parent","item/completed",{"item":{
            "type":"collabAgentToolCall","tool":"spawnAgent","receiverThreadIds":["kid"],
            "prompt":"Check tests","model":"small-test-model"}})
        codex_app._on_sub_note(conv,"kid","item/started",{"item":{"type":"commandExecution","id":"c","command":"echo hello"}})
        gate = threading.Event()
        self.start(patch.object(team, "_answer", side_effect=lambda *a: gate.wait(5) and "reviewed"))
        self.start(patch.object(team, "_resolve", return_value=("river", "deepseek-test")))
        self.start(patch.object(cc, "alt_agent", return_value=("river--","key","")))
        self.start(patch.object(cc, "_alt_model", return_value="deepseek-test"))
        jid = team.launch("codex--folder","s",self.root,"deepseek","review",delegated=True)
        try:
            status = cc.live_status()
            self.assertEqual(status["running_agents_total"],4)
            self.assertEqual(status["running_agents"]["folder"],4)
            self.assertEqual({k:v["count"] for k,v in status["agent_feeds"].items()},
                             {"folder":1,"river--folder":1,"codex--folder":2})
            rows = api.project_subagents("codex--folder")
            self.assertEqual(rows["running"],2)
            cards = {c["agent_id"]:c for c in rows["agents"]}
            self.assertEqual(cards["kid"]["model"],"small-test-model")
            self.assertTrue(cards["kid"]["activity"]["tool"])
            self.assertEqual(cards["team-"+jid]["model"],"deepseek-test")
            self.assertFalse(api.project_subagent("folder","team-"+jid)["ok"])
        finally:
            gate.set()
            self.wait("codex--folder","s")
        self.assertEqual(api.project_subagent("codex--folder","team-"+jid)["lines"][-1]["text"],"reviewed")
        codex_app._on_sub_note(conv,"kid","thread/closed",{})
        self.assertEqual(cc.live_status()["running_agents_total"],2)

    def test_failed_primary_skips_peers(self):
        launch = self.start(patch.object(team, "launch"))
        for result in [{"ok":False}, {"ok":True,"approval":True}, {"ok":True,"compacting":True}]:
            with patch.object(cc, "_send_primary", return_value=result):
                cc.send("folder", "test", agent="codex", companions=[{"id":"claude"}])
        launch.assert_not_called()

    def test_deepseek_alias_and_provider_routing(self):
        from asset_studio import chat_providers
        self.start(patch.object(chat_providers, "all_providers", return_value=[
            dict(id="river",default_model="deepseek-ai/DeepSeek-Flash")]))
        self.start(patch.object(cc, "alt_agent", side_effect=lambda a: ("river--","","") if a=="river" else None))
        self.assertEqual(team._resolve("deepseek","default"), ("river","deepseek-ai/DeepSeek-Flash"))
        self.start(patch.object(cc, "_send_primary", return_value={"ok":True,"session_id":"s","cwd":self.root}))
        self.start(patch.object(team, "_answer", return_value="done"))
        cc.send("folder", "test", agent="river", companions=[{"id":"claude"}])
        self.assertEqual(next(iter(self.wait("river--folder","s").values()))["agent"], "claude")

    def test_mcp_and_fallback(self):
        import os
        with patch.object(cc, "_mcp_on", return_value=False):
            params = codex_app._thread_params(self.root, "read-only", "default", "folder")
            self.assertIn("/api/mcp/team", params["developerInstructions"])
            self.assertNotIn("config", params)
        with patch.dict(os.environ, STUDIO_TEAM="bound"), patch.object(mcp_engine,"_catalog",None), patch.object(
                mcp_engine, "_http",return_value=(200,'{"tools":[]}')) as http:
            self.assertIn("delegate_agent",[t["name"] for t in mcp_engine._get_catalog()["tools"]])
            mcp_engine._call("delegate_agent",dict(agent="claude",task="task",token="bad"))
            self.assertEqual(http.call_args.args[2]["token"], "bound")


if __name__ == "__main__":
    unittest.main()
