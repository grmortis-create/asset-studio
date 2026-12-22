"""The three token savings: compact before the cache expires, wait for connectors, connectors per project.
Runs on temp files and a fake session; it sends nothing and never touches real settings."""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
from asset_studio import cache_guard as g, cc_session as cc, claude_accounts, connectors, mcp_switches as m, mission, team  # noqa: E402

MIN = 60.0


class Settings(dict):
    def update(self, patch):                       # merges, like the real one
        for k, v in patch.items():
            self[k] = {**self[k], **v} if isinstance(v, dict) and isinstance(self.get(k), dict) else v
        return self


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.settings = Settings()
        self.sent, self.tokens, self.busy, self.session, self.account = [], 210_000, False, "s1", "acc-1"
        self.context = lambda pid: {"ctx_used": self.tokens}

        def send(pid, message, **kw):
            self.sent.append((pid, message, kw))
            return {"ok": True}
        for p in (patch.object(g, "_FILE", self.tmp / "guard.json"), patch.object(g, "_chats", None),
                  patch.object(g, "settings", self.settings), patch.object(m, "settings", self.settings),
                  patch.object(m, "_SEEN", self.tmp / "seen.json"),
                  patch.object(m, "claude_json", lambda: self.tmp / "claude.json"),
                  patch.object(connectors, "active", lambda **k: {}),
                  patch.object(claude_accounts, "current", lambda: {"id": self.account}),
                  patch.object(mission, "project_context", lambda pid: self.context(pid)),
                  patch.object(mission, "active_session_id", lambda pid: self.session),
                  patch.object(cc, "is_sending", lambda pid: self.busy),
                  patch.object(cc, "_open_background", lambda pid: []), patch.object(cc, "send", send)):
            p.start()
            self.addCleanup(p.stop)

    def turn(self, ago_min, pid="proj"):
        g.turn_ended(SimpleNamespace(project_id=pid, session_id="s1",
                                     sig=("claude.exe", "C:/x", "opus[1m]", "bypassPermissions", False, "high", "more")))
        g._load()[pid]["at"] = time.time() - ago_min * MIN


class Guard(Base):
    def test_offered_only_shortly_before_the_hour(self):
        for ago, want in ((5, 0), (41, 0), (43, 1), (56, 1), (58, 0), (90, 0)):
            self.turn(ago)
            self.assertEqual(len(g.due()), want, ago)

    def test_small_busy_moved_on_or_other_account_is_not_offered(self):
        self.turn(45); self.tokens = 60_000
        self.assertEqual(g.due(), [])
        self.tokens = 210_000
        self.turn(45); self.busy = True
        self.assertEqual(g.due(), [])
        self.busy = False; self.session = "another"
        self.assertEqual(g.due(), [])
        self.session = "s1"; self.assertEqual(len(g.due()), 1)
        self.account = "acc-2"
        self.assertEqual((g.due(), g.warm(), g.compact("proj")["ok"]), ([], [], False))

    def test_a_five_minute_cache_is_not_offered(self):
        self.context = lambda pid: {"ctx_used": 210_000, "cache_hour": False}
        self.turn(45)
        self.assertEqual(g.due(), [])

    def test_compact_repeats_the_settings_of_the_last_turn_once(self):
        self.turn(45)
        self.assertTrue(g.compact("proj")["ok"])
        self.assertEqual(self.sent, [("proj", "/compact", {"model": "opus[1m]", "permission_mode": "bypassPermissions",
                                                         "effort": "high", "session": "s1", "path": "C:/x"})])
        self.assertFalse(g.compact("proj")["ok"])
        self.assertEqual((len(self.sent), g.due()), (1, []))
        self.turn(45)                                              # a new turn, so a new pause
        self.assertEqual(len(g.due()), 1)

    def test_nothing_happens_by_itself_until_it_is_switched_on(self):
        self.turn(52)
        self.assertEqual((g.tick(), self.sent), ([], []))
        self.settings["cc_auto_compact_idle"] = True
        self.assertEqual((g.tick(), g.tick(), len(self.sent)), (["proj"], [], 1))
        self.turn(45)                                              # still time to say no
        self.assertEqual(g.tick(), [])

    def test_too_late_costs_nothing(self):
        self.turn(59)
        self.assertFalse(g.compact("proj")["ok"])
        self.assertEqual(self.sent, [])

    def test_it_survives_a_restart_and_leaves_other_engines_alone(self):
        self.turn(45); g._save(); g._chats = None
        self.assertEqual(len(g.due()), 1)
        with patch.object(mission, "alt_prefix", lambda pid: "kimi--"):
            self.turn_ok = g.turn_ended(SimpleNamespace(project_id="kimi--p", session_id="s", sig=(1,) * 7))
        self.assertNotIn("kimi--p", g._load())

    def test_context_reports_a_five_minute_cache(self):
        def info(**made):
            return mission._context_info([{"type": "assistant", "message": {"model": "claude-opus-5-6", "usage": {
                "input_tokens": 1, "cache_read_input_tokens": 9, "cache_creation_input_tokens": 5, "cache_creation": made}}}])
        self.assertIs(info(ephemeral_5m_input_tokens=5, ephemeral_1h_input_tokens=0).get("cache_hour"), False)
        self.assertNotIn("cache_hour", info(ephemeral_5m_input_tokens=0, ephemeral_1h_input_tokens=5))


class Connectors(Base):
    def test_a_project_switches_one_off_and_on(self):
        (self.tmp / "claude.json").write_text(json.dumps({"mcpServers": {"flow": {}, "vids": {}}}))
        m.note_servers([{"name": "claude.ai Gmail"}, {"name": "studio"}, {"name": "flow"}])
        self.assertEqual([r["name"] for r in m.listing("p")["servers"]], ["claude.ai Gmail", "flow", "vids"])
        self.assertEqual(m.session_settings("p"), {})
        r = m.switch("p", "claude.ai Gmail", False)
        self.assertEqual([x["name"] for x in r["servers"] if not x["on"]], ["claude.ai Gmail"])
        self.assertEqual(m.session_settings("p"), {"deniedMcpServers": [{"serverName": "claude.ai Gmail"}]})
        self.assertEqual(m.session_settings("other"), {})
        m.switch("p", "claude.ai Gmail", True)
        self.assertEqual((m.off("p"), m.session_settings("p")), ([], {}))

    def test_unused_connectors_are_off_by_default(self):
        home = self.tmp / "projects"
        for project, tool in (("C--Vid", "mcp__flow__flow_wait"), ("C--Web", "Bash")):
            (home / project / "s" / "subagents").mkdir(parents=True)
            text = json.dumps({"message": {"content": [{"type": "tool_use", "name": tool}]}})
            offered = json.dumps({"names": ["mcp__vids__x"], "text": '"name": "mcp__claude_ai_Gmail__x"'})
            (home / project / "s" / "subagents" / "a.jsonl").write_text(text + "\n" + offered + "\n")
        self.assertEqual((m.count_use(), m.note()), ({}, ""))              # nothing known yet, nothing counted
        m.note_servers([{"name": "claude.ai Gmail"}, {"name": "flow"}, {"name": "vids"}, {"name": "studio"}])
        with patch.object(mission, "claude_projects_dir", lambda: home), patch.object(mission, "alt_homes", lambda: {}):
            m.count_use()
        self.assertEqual(m.off("c--Vid"), ["claude.ai Gmail", "vids"])
        self.assertEqual(m.off("C--Web"), m.off("brand-new"))
        self.assertEqual(m.off("C--Web"), ["claude.ai Gmail", "flow", "vids"])
        text = m.note()
        self.assertIn("Gmail, flow, vids", text)
        m.switch("C--Web", "vids", True)                                   # the user's switch wins, both ways
        m.switch("c--Vid", "flow", False)
        self.assertEqual((m.off("C--Web"), "flow" in m.off("c--Vid")), (["claude.ai Gmail", "flow"], True))
        m.switch("c--Vid", "flow", True)
        self.assertNotIn("flow", m.off("c--Vid"))
        m.note_servers([{"name": "brand new server"}])                     # added later: starts on
        self.assertNotIn("brand new server", m.off("C--Web"))
        self.assertEqual(m.note(), text)                                   # a switch never changes the prompt

    def test_a_check_shows_state_and_tools_but_no_keys(self):
        (self.tmp / "claude.json").write_text(json.dumps({"mcpServers": {"flow": {}}}))
        m.note_servers([{"name": "claude.ai Old"}])
        servers = [{"name": "claude.ai Gmail", "status": "connected", "tools": [{"name": "read"}, {"name": "send"}]},
                   {"name": "flow", "status": "failed", "error": "no such file", "config": {"env": {"KEY": "s3cret"}}},
                   {"name": "studio", "status": "connected"}]
        with patch.object(m, "_ask_claude", lambda: servers):
            r = m.check("p")
        rows = {s["name"]: s for s in r["servers"]}
        self.assertEqual(sorted(rows), ["claude.ai Gmail", "claude.ai Old", "flow"])
        self.assertEqual((rows["claude.ai Gmail"]["tools"], rows["claude.ai Gmail"]["source"]), (["read", "send"], "claudeai"))
        self.assertEqual((rows["flow"]["status"], rows["flow"]["error"], rows["flow"]["source"]), ("failed", "no such file", "pc"))
        self.assertEqual(rows["claude.ai Old"]["status"], "missing")
        self.assertNotIn("s3cret", json.dumps(r) + "".join(p.read_text() for p in self.tmp.rglob("info.json")))

        def broken():
            raise RuntimeError("Claude Code is not installed.")
        with patch.object(m, "_ask_claude", broken):                       # a failed check keeps what was known
            r = m.check("p")
        self.assertIn("not installed", r["error"])
        self.assertEqual(len(r["servers"]), 3)

    def test_the_link_between_agents_cannot_be_switched_off(self):
        self.assertFalse(m.switch("p", "studio", False)["ok"])
        self.settings["cc_mcp_off"] = {"p": ["studio", "vids"]}     # not even by hand
        self.assertEqual(m.off("p"), ["vids"])
        with patch.object(team, "register", lambda *a: "tok"):
            text = team.note("p", "C:/x")
        for want in ("/api/mcp/team", "GPT/OpenAI=codex", "DeepSeek=deepseek", "GPT also makes images"):
            self.assertIn(want, text)

    def test_a_poll_always_ends_and_stays_small(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from asset_studio import agent_runtime
        from asset_studio.routers import mcp
        app = FastAPI()
        app.include_router(mcp.router)
        web, calls = TestClient(app), []
        job = {"ok": True, "job_id": "j", "running": False, "text": "A" * 5000, "task": "T" * 9000}

        def delegate(token, agent="", task="", model="default", job_id="", history=False, effort="default", mode="inherit"):
            calls.append((token, task, job_id))
            if token != "tok":
                return {"ok": False, "error": "Reopen the primary chat to reconnect Studio tools."}
            return {"ok": True, "replies": [job]} if history else job
        with patch.object(agent_runtime._team, "delegate", delegate):
            got = web.get("/api/mcp/team", params={"token": "tok", "job_id": "j"})
            self.assertEqual(got.json(), web.post("/api/mcp/team", json={"token": "tok", "job_id": "j"}).json())
            self.assertIn('"running":false', got.text)
            self.assertEqual((len(got.json()["text"]), len(got.json()["task"])), (5000, 123))
            wrong = web.post("/api/mcp/team", json={"token": "old", "job_id": "j"}).json()
            self.assertEqual((wrong["ok"], wrong["running"]), (False, False))
            self.assertEqual(len(web.get("/api/mcp/team", params={"token": "tok", "history": True}).json()["replies"][0]["task"]), 123)
            calls.clear()       # reading can never start a paid task
            self.assertFalse(web.get("/api/mcp/team", params={"token": "tok", "agent": "codex", "task": "x"}).json()["ok"])
            self.assertEqual(calls, [])

    def test_a_restart_does_not_read_the_last_turn_again(self):
        log = self.tmp / "s.log"
        ends = [json.dumps({"type": "result", "total_cost_usd": c}) for c in (1.0000004, 3)]
        log.write_bytes(("\n".join(['{"type":"system"}', ends[0], '{"type":"assistant"}', ends[1]]) + "\n").encode())

        def read(start, total):
            live = cc._Live("p", SimpleNamespace(poll=lambda: 0), None, (), "s1")
            live.log_path, live.read_from, live.adopted, live.cost_total = log, start, True, total
            return [(json.loads(x)["type"], live.read_from) for x in cc._tail_lines(live)], live
        lines, live = read(0, 0.0)
        self.assertEqual(lines[-1], ("result", log.stat().st_size))
        self.assertEqual([k for k, _ in read(lines[1][1], None)[0]], ["assistant", "result"])   # stopped mid-turn
        self.assertEqual(read(lines[-1][1], None)[0], [])
        live.cost_total = 1.000001
        self.assertEqual(cc._turn_cost(live, 1.0000004), 0)
        os.utime(log, (time.time() - 50 * MIN,) * 2)
        live.sig = (1, "C:/x", "m", "default", 0, "low")
        g.turn_ended(live)
        self.assertGreater(time.time() - g._load()["p"]["at"], 49 * MIN)

    def test_a_turn_costs_only_its_own_step(self):
        from asset_studio import spend, turns
        live = cc._Live("p", None, None, (), None)
        self.assertEqual([round(cc._turn_cost(live, t), 2) for t in (2, 2.5, 0, None, 2.5, 6)], [2, .5, 0, 0, 0, 3.5])
        with patch.object(turns, "STORE", self.tmp / "turns.jsonl"), patch.object(turns, "_cache", (0, 0, [])), \
                patch.object(spend, "_FILE", self.tmp / "spend.json"), patch.object(spend, "_state", None):
            old = [("p", 2), ("q", 9), ("p", 5), ("p", 5), ("p", 1)]         # running totals; p restarted once
            turns.STORE.write_text("".join(json.dumps({"ts": 1e9 + i, "project": p, "model": "m[1m]", "tokens": 1,
                                                        "cost": c}) + "\n" for i, (p, c) in enumerate(old)))
            turns.record("p", "m", "low", 1, 1, 1, cost=.5, total=1.5)
            self.assertEqual([r["cost"] for r in turns.for_project("p")], [2, 3, 0, 1, .5])
            self.assertEqual((turns.last_total("p"), turns.last_total("none")), (1.5, 0))
            live = cc._Live("p", None, None, (), None)
            live.cost_total = None                                            # adopted, total not known
            self.assertEqual(cc._turn_cost(live, 2.0), .5)
            spend._FILE.write_text(json.dumps({"projects": {"p": {"total": 999}}, "days": {}}))
            spend.record("p", "m", 1.0)
            self.assertEqual(spend.totals()["total"], 2 + 3 + 1 + .5 + 9 + 1)
            self.assertIn("999", (self.tmp / "spend.before-per-turn.json").read_text())
            spend._state = None                                               # rebuilt once only
            self.assertEqual(spend.totals()["total"], 16.5)

    def test_a_session_waits_for_its_connectors(self):
        with patch.dict(os.environ):
            os.environ.pop("MCP_CONNECTION_NONBLOCKING", None)
            self.assertEqual(cc.session_env("p")["MCP_CONNECTION_NONBLOCKING"], "0")
            os.environ["MCP_CONNECTION_NONBLOCKING"] = "1"          # the user's own value wins
            self.assertEqual(cc.session_env("p")["MCP_CONNECTION_NONBLOCKING"], "1")


if __name__ == "__main__":
    unittest.main()
