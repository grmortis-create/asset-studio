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
        for key, value in [("_DIR", Path(tmp.name)), ("_hosts", {}), ("_jobs", {}), ("_edit_access", {})]:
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

    def test_opus_work(self):
        from asset_studio import agents
        self.start(patch.object(team, "active", return_value="s"))
        self.start(patch.object(agents, "detect", return_value="fake"))
        self.start(patch.object(cc, "_resolve_node_shim", return_value=None))
        self.start(patch.object(cc, "alt_agent", return_value=None))
        stream = self.start(patch.object(team, "_stream_answer", return_value="done"))
        token = team.register("folder", self.root, permission="plan")
        self.assertFalse(team.delegate(token, "Opus 5.5 High", "edit", mode="work")["ok"])
        stream.assert_not_called()
        team.register("folder", self.root, permission="acceptEdits")
        job = team.delegate(token, "Opus 5.5 High", "edit")
        self.assertTrue(job["ok"], job)
        self.wait("folder", "s")
        args = stream.call_args.args[0]
        self.assertEqual(args[args.index("--model")+1], "claude-opus-5-5")
        self.assertEqual(args[args.index("--effort")+1], "high")
        self.assertIn("Edit", args[args.index("--tools")+1])
        self.assertEqual(team.cards("folder", "s")[0]["effort"], "high")
        team.register("folder", self.root, permission="plan")
        self.assertTrue(team.delegate(token, "claude", "review")["ok"])
        self.wait("folder", "s")
        args = stream.call_args.args[0]
        self.assertNotIn("Edit", args[args.index("--tools")+1])

    def test_gpt_work(self):
        self.start(patch.object(team, "active", return_value="s"))
        run = self.start(patch.object(codex_app, "run_once", return_value="ok"))
        token = team.register("folder", self.root, permission="acceptEdits")
        job = team.delegate(token, "GPT", "change file", model="GPT-6.3 Astra High")
        self.assertTrue(job["ok"], job)
        self.wait("folder", "s")
        self.assertEqual(run.call_args.args[2:4], ("gpt-6.3-astra", "high"))
        self.assertTrue(run.call_args.kwargs["work"])
        self.assertFalse(team.routing_hint("review file"))
        for on in (True, False):        # name the tools only where the chat has them
            with patch.object(cc, "_mcp_on", return_value=on):
                for text in (team.routing_hint("spawn GPT"), team.note("folder", self.root)):
                    self.assertEqual("delegate_agent" in text, on)
                    self.assertIn("/api/mcp/team", text)

    def test_codex_parent_inherits_edits(self):
        from types import SimpleNamespace
        from asset_studio.routers.mcp import TeamRequest, team_request
        self.start(patch.object(team, "active", return_value="s"))
        parent = SimpleNamespace(thread_id="s", mode="full")
        self.start(patch.object(codex_app, "_CONVS", {"folder": parent}))
        answer = self.start(patch.object(team, "_answer", return_value="done"))
        token = team.register("codex--folder", self.root)
        request = TeamRequest(token=token, agent="Opus 5.5 High", task="fix it")
        self.assertEqual(team_request(request)["mode"], "work")
        self.wait("codex--folder", "s")
        self.assertTrue(answer.call_args.kwargs["work"])
        parent.mode = "read-only"
        self.assertEqual(team_request(request)["mode"], "review")
        self.wait("codex--folder", "s")
        self.assertFalse(answer.call_args.kwargs.get("work"))

    def test_ask_existing(self):
        from asset_studio.routers import mission as api
        rows = [{"id":"old", "active":False}, {"id":"current", "active":True}]
        sessions = self.start(patch.object(api.mission, "list_sessions", return_value=rows))
        self.start(patch.object(cc, "alt_agent", return_value=None))
        send = self.start(patch.object(cc, "send", return_value={"ok":True}))
        body = api.SendBody(agent="codex", message="review", new_session=True, fork=True, companions=[{"id":"claude"}])
        self.assertTrue(api.ask_chat("folder", body)["ok"])
        sessions.assert_called_once_with("codex--folder")
        self.assertEqual(send.call_args.kwargs["session"], "current")
        self.assertNotIn("companions", send.call_args.kwargs)
        body.agent, body.session = "claude", "old"
        self.assertTrue(api.ask_chat("folder", body)["ok"])
        self.assertEqual(send.call_args.kwargs["session"], "old")
        body.session = "missing"
        self.assertFalse(api.ask_chat("folder", body)["ok"])
        body.session = ""
        sessions.return_value = []
        self.assertFalse(api.ask_chat("folder", body)["ok"])
        self.assertEqual(send.call_count, 2)

    def test_ask_busy_codex(self):
        from asset_studio import skills
        self.start(patch.object(skills, "agent_note", return_value=""))
        self.start(patch.object(codex_app, "_CONVS", {}))
        for name in ("find_codex", "server", "_read_account", "ready_to_chat"):
            self.start(patch.object(codex_app, name, return_value=True))
        conv = codex_app._conv("folder")
        conv.working, conv.thread_id, conv.turn_id = True, "open", "turn"
        def ask(sid):
            return codex_app.send("folder", "help", self.root, session=sid, direct=True)
        self.assertFalse(ask("other")["ok"])
        self.assertTrue(ask("open")["queued"])
        self.assertEqual(len(conv.queue), 1)
        self.assertEqual(conv.queue[0]["rec"]["text"], "help")

    def test_delegation(self):
        self.start(patch.object(team, "active", return_value="s"))
        self.start(patch.object(team, "_answer", return_value="review result"))
        token = team.register("folder", self.root)
        self.assertFalse(team.delegate("wrong", "codex", "task")["ok"])
        job = team.delegate(token, "codex", "task")
        self.assertTrue(job["ok"])
        self.assertEqual(team.delegate(token, job_id=job["job_id"])["text"], "review result")
        self.assertFalse(team.delegate(team.register("other", self.root), job_id=job["job_id"])["ok"])

    def test_timer_runs_are_one_chat(self):
        """A timer that asks GPT and DeepSeek the same thing: one line each in the chat, one pane each."""
        self.start(patch.object(team, "active", return_value="s"))
        self.start(patch.object(cc, "alt_agent", return_value=None))
        ask = "You look after one robot. " * 20
        reply = '{"diagnosis": "Run %d was fine.", "plans": [{"why": "' + "x" * 5000 + '"}]}'
        n = iter(range(9))
        def answer(agent, model, effort, cwd, task, images, report, **kw):
            text = reply % next(n)
            report("", text)
            return text
        self.start(patch.object(team, "_answer", side_effect=answer))
        ids = []
        for i in range(3):
            for agent in ("codex", "claude"):
                ids.append(team.launch("folder", "s", self.root, agent, ask + f"Data of round {i}", delegated=True))
                self.wait("folder", "s")
        rows = team.state("folder", "s")
        self.assertEqual(len(rows), 6)
        self.assertNotIn("prompt", str(rows.values()).replace("prompts", ""))
        small = team.brief(rows)
        self.assertEqual([(k, r["agent"], r["runs"], r["text"]) for k, r in small.items()],
                         [(ids[0], "codex", 3, "Run 4 was fine."), (ids[1], "claude", 3, "Run 5 was fine.")])
        self.assertLess(len(str(small)), 2500)
        cards = team.cards("folder", "s")
        self.assertEqual([(c["agent_id"], c["runs"]) for c in cards], [("team-" + ids[0], 3), ("team-" + ids[1], 3)])
        for aid in (ids[0], ids[2], ids[4]):                    # every run opens the whole chat
            lines = team.detail("folder", "team-" + aid)["lines"]
            self.assertEqual([l["kind"] for l in lines], ["user", "text", "turn"] * 2 + ["user", "text"])
            self.assertTrue(lines[-2]["text"].endswith("Data of round 2"))       # the whole request
            self.assertEqual(lines[-1]["text"], reply % 4)                       # whole, and once
        with team._lock:                                        # the first run is pruned: its pane goes on
            del team._jobs[("folder", "s")][ids[0]]
        self.assertEqual(len(team.detail("folder", "team-" + ids[0])["lines"]), 5)

    def test_jobs_side_by_side_stay_apart(self):
        gate = threading.Event()
        self.start(patch.object(cc, "alt_agent", return_value=None))
        self.start(patch.object(team, "_answer", side_effect=lambda *a, **k: gate.wait(5) and "ok"))
        same = "Read the notes of this project and then check one part of it. " * 4
        for part in "abc":
            team.launch("folder", "s", self.root, "codex", same + part, delegated=True)
        self.assertEqual(len(team.brief(team.state("folder", "s"))), 3)
        gate.set()
        self.wait("folder", "s")
        for part in "abc":              # a user's own co-runs are never joined
            team.launch("folder", "s", self.root, "codex", "continue")
            self.wait("folder", "s")
        self.assertEqual(len(team.brief(team.state("folder", "s"))), 6)

    def test_older_stored_jobs(self):
        full = '{"diagnosis": "All good here."' + " " * 5000 + "}"
        old = dict(agent="river", model="m", effort="default", task="t" * 400, running=False, mode="work",
                   delegated=True, error=False, text=full, steps=[dict(kind="text", ts="", at=2, text=full[:4000])])
        team._DIR.mkdir(exist_ok=True)
        import json
        team._path("p", "s").write_text(json.dumps({"a": {**old, "ts": 1, "ended": 5}, "b": {**old, "ts": 9, "ended": 12}}))
        self.assertEqual(list(team.brief(team.state("p", "s"))), ["a"])
        out = team.detail("p", "team-b")
        self.assertEqual([l["kind"] for l in out["lines"]], ["user", "text", "turn", "user", "text"])
        self.assertEqual(out["lines"][-1]["text"], full.strip())
        self.assertIn("only the start", out["lines"][0]["text"])
        self.assertTrue(out["agent"]["description"].startswith("DeepSeek"))

    def test_gist(self):
        self.assertEqual(team.gist('```json\n{"n": 1, "a": [{"b": "x", "c": "Two words"}]}\n```'), "Two words")
        self.assertEqual(team.gist("## **Done** with `it`\nmore"), "Done with it")
        self.assertEqual(team.gist(""), "")

    def test_steps_look_like_the_main_chat(self):
        import json, sys
        out = [{"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "Edit",
                    "input": {"file_path": "a.py", "old_string": "x", "new_string": "y"}}]}},
               {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "saved"}]}},
               {"type": "result", "result": "done"}]
        steps = {}
        def report(tool, value): self.fail("a step without its row")
        report.rows = lambda key, events: steps.update({key: events})
        code = "import sys; sys.stdin.read(); print(sys.argv[1])"
        self.assertEqual(team._stream_answer([sys.executable, "-c", code, "\n".join(map(json.dumps, out))],
                                             self.root, None, "hi", report), "done")
        edit, result = steps["t1"]
        self.assertEqual((edit["title"], edit["subtitle"], edit["diff"]["added"]), ("Edit", "a.py", 1))
        self.assertEqual((result["text"], result["ok"]), ("saved", True))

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
            self.assertEqual(status["agent_feeds"]["codex--folder"]["providers"], ["river"])
            job, = status["agent_feeds"]["codex--folder"]["jobs"]      # enough to open it from its icon
            self.assertEqual((job["id"], job["agent"], job["task"]), ("team-" + jid, "river", "review"))
            with patch.object(cc.team, "running_counts", return_value={"codex--folder": ["river"]}):    # an older worker
                self.assertEqual(cc.live_status()["agent_feeds"]["codex--folder"]["jobs"], [{"id": "", "agent": "river"}])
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
            mcp_engine._call("delegate_agent",dict(agent="claude",task="task",token="bad",effort="high",mode="work"))
            self.assertEqual(http.call_args.args[2]["token"], "bound")
            self.assertEqual(http.call_args.args[2]["effort"], "high")
            self.assertEqual(http.call_args.args[2]["mode"], "work")


if __name__ == "__main__":
    patch("asset_studio.phone.note_send").start()     # these sends are fake: keep them out of the user's data
    unittest.main()
