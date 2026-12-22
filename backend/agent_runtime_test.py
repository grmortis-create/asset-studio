"""Exercise Windows chat survival with two short-lived backend clients and a local provider."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

def run():
    from asset_studio import agent_runtime as rt
    from asset_studio import codex_app as cx, team
    root = Path(os.environ["ASSET_STUDIO_DATA"])
    if sys.argv[-1] == "provider":
        sys.stdin.read()
        print('{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"private"},{"type":"tool_use","name":"Read","input":{"file_path":"demo.py"}}]}}', flush=True)
        for _ in range(300):
            if (root / "finish").exists():
                break
            time.sleep(.05)
        print('{"type":"result","result":"finished"}')
        return
    if sys.argv[-1] == "worker":
        def answer(*args, work=False):
            assert work, "DeepSeek should inherit Codex workspace edit access"
            return team._stream_answer([sys.executable, __file__, "provider"], root, os.environ, "test", args[-1])
        from asset_studio import cc_session as cc
        cc.alt_agent = lambda agent: ("river--", "", "")
        cc._alt_model = lambda prefix, model: model
        team._answer = answer
        team._resolve = lambda agent, model: ("river", "deepseek-test")
        def send(pid, text, cwd):
            conv = cx._CONVS.setdefault(pid, cx._Conv(pid))
            cx._log("session", {"t":"user", "text":text})
            cx._on_main_note(conv, "session", "turn/started", {"turn":{"id":"a"}})
            cx._on_main_note(conv, "session", "item/completed", {"item":{"type":"agentMessage",
                "text":"Studio plan\n- [x] first\n- [-] second\n- [ ] third"}})
            return {"ok":True}
        cx.send = send
        (root / "ready").write_text(str(os.getpid()))
        rt.serve()
        return
    rt.attach()
    if sys.argv[-1] == "client":
        assert rt.codex_app.send("folder", "start", str(root))["ok"]
        token = rt.team.register("codex--folder", str(root))
        job = rt.team.delegate(token, "deepseek", "review")
        assert job["ok"], job
        (root / "job").write_text(job["job_id"])
        rt.detach()
        return
    raise AssertionError("Unexpected client mode")


def test_survival():
    from unittest.mock import patch
    with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, ASSET_STUDIO_DATA=d, LOCALAPPDATA=d):
        root = Path(d)
        from asset_studio import agent_runtime as rt
        assert rt.DATA_DIR == root.resolve()
        assert not rt._codex._checklist("Answer\n- [ ] x\n- [ ] y")
        args = [sys.executable, __file__]
        worker = subprocess.Popen(args + ["worker"], creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            for _ in range(100):
                if (root / "ready").exists():
                    break
                time.sleep(.05)
            assert (root / "ready").exists()
            time.sleep(.2)
            client = subprocess.run(args + ["client"], capture_output=True, timeout=15, creationflags=subprocess.CREATE_NO_WINDOW)
            assert not client.returncode, client.stderr.decode()
            rt.attach()
            assert rt._call("runtime","pid") == int((root / "ready").read_text())
            assert rt._call("runtime","snapshots")["codex--folder"]["working"]
            feed = rt.codex_app.feed("folder")
            assert [i["status"] for i in feed["plan"]] == ["completed","in_progress","pending"], feed
            assert len([r for r in feed["lines"] if r["kind"] == "user"]) == 1
            jid = (root / "job").read_text()
            def detail():
                return rt.team.detail("codex--folder", "team-" + jid)
            for _ in range(100):
                if len(detail()["lines"]) > 1:
                    break
                time.sleep(.05)
            first = detail()
            assert first["working"] and first["lines"][-1]["subtitle"] == "demo.py", first
            assert "private" not in str(first)
            (root / "finish").touch()
            for _ in range(100):
                if not detail()["working"]:
                    break
                time.sleep(.05)
            assert detail()["lines"][-1]["text"] == "finished", detail()
            assert not rt.team.running_counts()
            print("PASS reconnect, single delivery, plan, delegated DeepSeek stand-in, live tool and result")
        finally:
            rt.detach()
            (root / "finish").touch()
            time.sleep(.25)
            if worker.poll() is None:
                os.kill(int((root / "ready").read_text()), 15)
            worker.wait()

if __name__ == "__main__" and os.name == "nt":
    if len(sys.argv) > 1:
        run()
    else:
        test_survival()
