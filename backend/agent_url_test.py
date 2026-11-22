"""The pane's localhost button opens the address the agent last gave, if its server answers.
Pure: no socket is opened, no transcript is read.

Run: backend/.venv/Scripts/python.exe backend/agent_url_test.py
"""
import os
import sys

os.environ["ASSET_STUDIO_SECONDARY"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_studio.agent_url import pick, port_of, urls_in  # noqa: E402

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("  PASS  " + name)
    else:
        failed += 1
        print("  FAIL  " + name + (("  :: " + str(extra)) if extra else ""))


def said(text, kind="assistant", ts=""):
    return {"type": kind, "timestamp": ts, "message": {"content": [{"type": "text", "text": text}]}}


check("a URL with a query string, trailing full stop removed",
      urls_in("Open http://localhost:5199/?mode=demo.") == ["http://localhost:5199/?mode=demo"])
check("markdown link and backticks", urls_in("[game](http://127.0.0.1:5241/) and `http://localhost:3000`")
      == ["http://127.0.0.1:5241/", "http://localhost:3000"])
check("0.0.0.0 is opened as localhost", urls_in("on http://0.0.0.0:8080/") == ["http://localhost:8080/"])
check("a remote site is never picked", urls_in("see https://example.com:5173/") == [])
check("the port of a URL", port_of("http://localhost:5199/x") == 5199 and port_of("http://localhost/") == 80)

up = {5199, 5241}.__contains__
entries = [said("Started on http://localhost:5241/"), said("Now the demo: http://localhost:5199/?mode=demo")]
check("the newest message wins", pick(entries, up, set())["url"] == "http://localhost:5199/?mode=demo")

entries = [said("old http://localhost:5241/"), said("new http://localhost:5300/ (stopped since)")]
check("a dead newer address is skipped for a live older one", pick(entries, up, set())["url"] == "http://localhost:5241/")

entries = [said("game http://localhost:5241/"), said("the Studio http://127.0.0.1:8777/api/x")]
check("the Studio's own port is never the answer", pick(entries, lambda p: True, {8777})["url"] == "http://localhost:5241/")

entries = [said("game http://localhost:5241/"), said("try http://localhost:5199/", kind="user")]
check("only what the AGENT wrote counts, not the user", pick(entries, up, set())["url"] == "http://localhost:5241/")

tool = {"type": "assistant", "message": {"content": [{"type": "tool_use", "input": {"command": "curl http://localhost:5199/"}}]}}
check("a URL inside a tool call is not 'given'", pick([said("x http://localhost:5241/"), tool], up, set())["url"] == "http://localhost:5241/")
check("nothing alive: no answer", pick([said("http://localhost:5300/")], up, set()) == {})

print("\n  %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
