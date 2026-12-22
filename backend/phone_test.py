"""The phone door: who gets in, what they reach, and which settings a message from the phone uses.

No agent runs and no real chat is read: the Studio's side is faked.
Run: .venv/Scripts/python.exe phone_test.py
"""
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from asset_studio import cc_session, mission, phone, phone_away, voice_fast
from asset_studio.routers import phone as phone_router
from asset_studio.workspace import _claude_id

HOME = r"C:\Games\Test game"
PID = _claude_id(HOME)
POST = {"X-Studio-Phone": "1"}
AWAY = "studio-ab12cd.example.com"


def coming_from(app, ip):
    """The same app, asked from another address."""
    async def asked(scope, receive, send):
        await app({**scope, "client": (ip, 5000)}, receive, send)
    return asked


class Phone(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = Path(tmp.name)
        self.sent = []

        def send(pid, text, model="default", mode="acceptEdits", **k):
            self.sent.append((pid, text, model, mode, k))
            return {"ok": True}
        over = {"projects": [{"id": "x", "path": HOME, "name": "Test game", "exists": True, "last_activity": 5,
                              "awaiting_input": True, "last_summary": "Which colour?"}]}
        for p in (patch.object(phone, "_DEVICES", d / "devices.json"), patch.object(phone, "_LAST", d / "last.json"),
                  patch.object(mission, "overview", lambda: over),
                  patch.object(mission, "last_agent_for", lambda path: {"agent": "claude", "working": []}),
                  patch.object(mission, "project_feed", lambda pid, limit: {"working": False, "lines": [
                      {"kind": "user", "text": "hi"}, {"kind": "thinking", "text": "secret"},
                      {"kind": "tool", "title": "Read", "result": "file body", "command": "cat .env"}]}),
                  patch.object(cc_session, "live_status", lambda: {"work": {}}),
                  patch.object(cc_session, "send", send), patch.object(phone.time, "sleep", lambda s: None)):
            p.start()
            self.addCleanup(p.stop)
        phone.drop_code()
        self.prefs = {}                      # never the user's own settings file
        fake = type("S", (), {"get": lambda _, k, d=None: self.prefs.get(k, d), "update": lambda _, d: self.prefs.update(d)})()
        for p in (patch.object(phone_away, "settings", fake), patch.object(phone_away, "_CF", d / "cf")):
            p.start()
            self.addCleanup(p.stop)

    def web(self, ip="192.168.1.9", host="192.168.1.5:8778"):
        return TestClient(coming_from(phone.app, ip), base_url="http://" + host)

    def paired(self):
        c = self.web()
        r = c.post("/api/pair", json={"code": phone.new_code()["code"], "name": "My phone"}, headers=POST)
        self.assertEqual(r.status_code, 200)
        return c, r

    # --- the code
    def test_a_code_works_once(self):
        code = phone.new_code()["code"]
        self.assertRegex(code, r"^[A-Z2-9]{4}-[A-Z2-9]{4}$")
        self.assertTrue(phone.pair(code.lower(), "", ""))
        self.assertIsNone(phone.pair(code, "", ""))

    def test_an_old_code_is_dead(self):
        code = phone.new_code()["code"]
        now = time.time()
        with patch.object(phone.time, "time", lambda: now + phone.CODE_LIFE + 1):
            self.assertIsNone(phone.pair(code, "", ""))

    def test_wrong_guesses_kill_the_code(self):
        code = phone.new_code()["code"]
        for _ in range(phone.CODE_TRIES):
            self.assertIsNone(phone.pair("AAAAAAAA", "", ""))
        self.assertIsNone(phone.pair(code, "", ""))

    def test_no_code_means_nobody_pairs(self):
        self.assertIsNone(phone.pair("", "", ""))

    # --- the key
    def test_only_a_hash_is_kept_and_a_removed_phone_is_out(self):
        c, r = self.paired()
        cookie = r.headers["set-cookie"]
        for word in ("HttpOnly", "SameSite=strict"):
            self.assertIn(word, cookie)
        key = c.cookies[phone.COOKIE]
        self.assertNotIn(key, phone._DEVICES.read_text())
        self.assertEqual(c.get("/api/chats").status_code, 200)
        self.assertTrue(phone.forget(phone.devices()[0]["id"]))
        self.assertEqual(c.get("/api/chats").status_code, 401)

    def test_nothing_without_a_key(self):
        c = self.web()
        self.assertEqual(c.get("/api/chats").status_code, 401)
        self.assertEqual(c.get(f"/api/chats/{PID}").status_code, 401)
        self.assertEqual(c.post(f"/api/chats/{PID}/send", json={"text": "x"}, headers=POST).status_code, 401)
        self.assertEqual(self.sent, [])

    # --- the door
    def test_only_private_addresses(self):
        for ip, ok in (("192.168.1.9", 1), ("10.0.0.4", 1), ("172.20.1.1", 1), ("100.101.1.2", 1), ("127.0.0.1", 1),
                       ("8.8.8.8", 0), ("100.128.0.1", 0), ("0.0.0.0", 0), ("", 0), ("::ffff:8.8.8.8", 0)):
            self.assertEqual(phone.private_ip(ip), bool(ok), ip)
        self.assertEqual(self.web(ip="8.8.8.8").get("/").status_code, 403)

    def test_a_foreign_name_is_refused(self):
        self.assertEqual(self.web(host="evil.example:8778").get("/").status_code, 403)
        self.assertEqual(self.web().get("/").status_code, 200)

    def test_a_post_needs_the_header_and_a_sane_size(self):
        c, _ = self.paired()
        self.assertEqual(c.post(f"/api/chats/{PID}/send", json={"text": "x"}).status_code, 403)
        big = {"text": "x" * (phone.MAX_BODY + 1)}
        self.assertEqual(c.post(f"/api/chats/{PID}/send", json=big, headers=POST).status_code, 413)
        self.assertEqual(self.sent, [])

    def test_the_public_address_works_only_while_it_is_on(self):
        c = self.web(ip="127.0.0.1", host=AWAY)
        with patch.dict(phone_away._state, host=AWAY):
            self.assertEqual(c.get("/").status_code, 403)
            self.prefs["phone_away"] = "cloudflare"
            self.assertEqual(c.get("/").status_code, 200)
            self.assertEqual(c.get("/api/chats").status_code, 401)                    # still locked
            self.assertEqual(self.web(ip="127.0.0.1", host="other.example.com").get("/").status_code, 403)
            self.assertEqual(self.web(ip="8.8.8.8", host=AWAY).get("/").status_code, 403)  # not through the tunnel
            r = c.post("/api/pair", json={"code": phone.new_code()["code"]},
                       headers={**POST, "X-Forwarded-For": "6.6.6.6, 9.9.9.9"})
        self.assertIn("Secure", r.headers["set-cookie"])
        self.assertEqual(phone.devices()[0]["ip"], "9.9.9.9")       # the last hop wrote it; the first is a claim

    def test_the_door_leads_to_six_rooms_only(self):
        api = sorted(r.path for r in phone.app.routes if r.path.startswith("/api"))
        self.assertEqual(api, ["/api/chats", "/api/chats/{pid}", "/api/chats/{pid}/send",
                               "/api/chats/{pid}/stop", "/api/pair", "/api/voice"])
        c, _ = self.paired()
        for path in ("/api/settings", "/api/phone", "/api/keys", "/phone.py", "/..%2fphone.py", "/docs"):
            self.assertEqual(c.get(path).status_code, 404, path)

    # --- chats
    def test_the_list_and_a_chat(self):
        c, _ = self.paired()
        row = c.get("/api/chats").json()["chats"][0]
        self.assertEqual((row["id"], row["state"]), (PID, "asks"))
        d = c.get(f"/api/chats/{PID}").json()
        self.assertEqual([x["kind"] for x in d["rows"]], ["user", "steps"])
        self.assertEqual(d["rows"][1]["steps"][0]["say"], "secret")   # its words between two steps, in full
        self.assertEqual(c.get("/api/chats/C--Windows").status_code, 404)

    def test_an_open_chat_waits_for_news(self):
        c, _ = self.paired()
        d = c.get(f"/api/chats/{PID}").json()
        ask = f"/api/chats/{PID}?have={d['v']}&seen={d['seen']}"
        with patch.object(phone, "HOLD", 0.2):
            quiet = c.get(ask).json()
        self.assertEqual((quiet["seen"], "rows" in quiet), (d["seen"], False))
        news = {"on": False}
        with patch.object(mission, "project_feed", lambda pid, limit: {
                "working": True, "lines": [{"kind": "user", "text": "hi"}] + [{"kind": "text", "text": "new"}] * news["on"]}), \
                patch.object(cc_session, "live_state", lambda pid: {}):
            d = c.get(f"/api/chats/{PID}").json()
            threading.Timer(0.5, lambda: news.update(on=True)).start()
            t = time.monotonic()
            got = c.get(f"/api/chats/{PID}?have={d['v']}&seen={d['seen']}").json()
        self.assertEqual(got["rows"][-1]["text"], "new")
        self.assertTrue(0.4 < time.monotonic() - t < 1.5)

    def test_the_steps_between_two_answers_are_one_box(self):
        T = lambda n, **k: {"kind": "tool", "title": n, **k}
        R = lambda t, ok=True: {"kind": "result", "text": t, "ok": ok}
        rows = phone.compact([{"kind": "user", "text": "go"}, {"kind": "thinking", "tokens": 7}, T("Grep"), T("Glob"), R("a"), R("b"),
                              T("Read"), T("Bash"), R("x\nKeyError: 'q'\ny", False), {"kind": "text", "text": "done"}, T("Edit")])
        self.assertEqual([x["kind"] for x in rows], ["user", "steps", "text", "steps"])
        grep, glob, read, bash = rows[1]["steps"]
        self.assertEqual((grep["note"], glob["note"], rows[1]["thought"]), ("a", "b", 7))
        self.assertNotIn("ok", read)                                # its output was never recorded
        self.assertEqual((bash["ok"], bash["err"]), (False, "KeyError: 'q'"))

    def test_speech_is_written_in_the_language_spoken(self):
        c, _ = self.paired()
        with patch.object(voice_fast, "ensure_installed", lambda: True), patch.object(voice_fast, "warm"), \
                patch.object(voice_fast, "transcribe", return_value={"text": "Καλημέρα"}) as heard:
            sound = b"x" * (phone.MAX_BODY + 9)
            r = c.post("/api/voice?lang=el", content=sound, headers={**POST, "Content-Type": "audio/mp4"})
            self.assertEqual(r.json(), {"text": "Καλημέρα"})
            heard.assert_called_once_with(sound, "phone.mp4", "transcribe", "el")
            self.assertEqual(c.post("/api/voice?lang=xx", content=b"x", headers=POST).status_code, 400)
        self.assertEqual(self.web().post("/api/voice", content=b"x", headers=POST).status_code, 401)

    # --- the address outside
    def test_cloudflare_makes_everything_in_the_account_that_signed_in(self):
        asked = []

        def api(key, method, path, body=None, kind=""):
            asked.append((key, method, path.replace("/accounts/acc1", "")))
            if path == "/accounts":
                return [{"id": "acc1"}]
            if path.endswith("/workers/subdomain") and method == "PUT":
                return body
            if path.endswith("/cfd_tunnel"):
                return {"id": "tun1"}
            if path.endswith("/token"):
                return "tunnel-only-key"
            if path.endswith("/services"):
                self.assertEqual((body["host"]["ipv4"], body["http_port"]), ("127.0.0.1", phone.port()))
                self.assertEqual(body["host"]["network"], {"tunnel_id": "tun1"})
                return {"service_id": "svc1"}
            if method == "PUT":
                self.assertIn(b'"service_id": "svc1"', body)
        with patch.object(phone_away, "_cf_api", api):
            d = phone_away._cf_setup("wide-key")
        self.assertRegex(d["host"], r"^studio-[a-z0-9]{8}\.s[a-z0-9]{11}\.workers\.dev$")
        self.assertEqual({k for k, _, _ in asked}, {"wide-key"})
        self.assertEqual(phone_away._cf_saved(), d)                 # the next start asks nobody
        self.assertNotIn("wide-key", (phone_away._CF / "address.json").read_text())

    def test_no_account_is_written_in_the_code(self):
        for f in (phone_away.__file__, phone.__file__, phone_router.__file__):
            self.assertNotRegex(Path(f).read_text(encoding="utf-8"), r"\b[0-9a-f]{32}\b|[a-z0-9]{6,}\.workers\.dev")

    def test_tailscale_leaves_the_users_other_ports_alone(self):
        mine = {"TCP": {"443": {}}, "Web": {"pc.x.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}},
                "AllowFunnel": {"pc.x.ts.net:443": True}}
        self.assertIsNone(phone_away._published(mine, "pc.x.ts.net", "8778"))
        self.assertEqual(phone_away._free_port(mine), 8443)
        mine["Web"]["pc.x.ts.net:443"]["Handlers"]["/"]["Proxy"] = "http://127.0.0.1:8778"
        self.assertEqual(phone_away._published(mine, "pc.x.ts.net", "8778"), 443)

    def test_a_message_uses_the_settings_the_pc_last_used(self):
        c, _ = self.paired()
        phone.note_send(PID.upper(), "claude", "claude-opus-5-6", "plan", "high")
        self.assertEqual(c.post(f"/api/chats/{PID}/send", json={"text": " go "}, headers=POST).status_code, 200)
        pid, text, model, mode, k = self.sent[0]
        self.assertEqual((pid, text, model, mode, k["effort"], k["path"]),
                         (PID, "go", "claude-opus-5-6", "plan", "high", HOME))

    def test_a_refused_message_says_why(self):
        c, _ = self.paired()
        with patch.object(cc_session, "send", lambda *a, **k: {"ok": False, "error": "Install it first."}):
            r = c.post(f"/api/chats/{PID}/send", json={"text": "x"}, headers=POST)
        self.assertEqual((r.status_code, r.json()["error"]), (409, "Install it first."))

    def test_stop_stops_the_agent_of_this_chat(self):
        c, _ = self.paired()
        for agent, want in (("claude", (PID, "")), ("codex", (PID, "codex")), ("deepseek", ("deepseek--" + PID, ""))):
            with patch.object(mission, "last_agent_for", lambda path: {"agent": agent, "working": [agent]}), \
                    patch("asset_studio.routers.mission.cancel_send") as cancel:
                self.assertEqual(c.post(f"/api/chats/{PID}/stop", json={}, headers=POST).status_code, 200)
            cancel.assert_called_once_with(*want)

    # --- the Settings side answers this PC only
    def test_codes_are_for_this_pc_only(self):
        app = FastAPI()
        app.include_router(phone_router.router)
        def ask(ip="127.0.0.1", host="127.0.0.1:8777", **h):
            return TestClient(coming_from(app, ip), base_url="http://" + host).post("/api/phone/code", headers=h).status_code
        with patch.object(phone, "running", lambda: True):
            self.assertEqual(ask(), 200)
            self.assertEqual(ask(origin="http://127.0.0.1:8777"), 200)
            self.assertEqual(ask(origin="https://evil.example"), 403)
            self.assertEqual(ask(origin="null"), 403)
            self.assertEqual(ask(host="evil.example:8777"), 403)
            self.assertEqual(ask(ip="192.168.1.9", host="192.168.1.5:8777"), 403)


if __name__ == "__main__":
    unittest.main()
