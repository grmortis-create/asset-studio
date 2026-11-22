"""The Dashboard's dev-server list: what each process is called, and which launcher a stop reaches.
Pure: no real process is touched.

Run: backend/.venv/Scripts/python.exe backend/dev_servers_test.py
"""
import os
import sys

os.environ["ASSET_STUDIO_SECONDARY"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_studio.dev_servers import classify, project_name, tree_root  # noqa: E402

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("  PASS  " + name)
    else:
        failed += 1
        print("  FAIL  " + name + (("  :: " + str(extra)) if extra else ""))


r = classify(["node", "C:/x/arena/node_modules/.bin/../vite/bin/vite.js", "--mode", "dino", "--port", "5241"],
             "C:/x/arena", "node.exe")
check("a Vite with its mode", r["kind"] == "Vite" and r["detail"] == "mode dino" and r["project"] == "arena", r)
r = classify(["node", "C:/x/arena/node_modules/.bin/../vite/bin/vite.js", "preview", "--port", "5243"],
             "C:/x/arena", "node.exe")
check("a Vite preview", r["kind"] == "Vite preview", r)
r = classify(["node", "C:/U/AppData/Local/npm-cache/_npx/3ff/node_modules/wrangler/wrangler-dist/cli.js", "dev"],
             "C:/T/kapow-wt/resize", "node.exe")
check("wrangler is named by its folder, not by the npx cache hash",
      r["kind"] == "Wrangler" and r["project"] == "kapow-wt / resize", r)
r = classify(["python", "-m", "http.server", "8901"], "C:/D/Dino Smash", "python.exe")
check("python -m http.server", r["kind"] == "Static files" and r["project"] == "Dino Smash", r)
r = classify(["python", "-I", "C:/s/_tools/serve.py", "C:/s/site", "5520"], "C:/s", "python.exe")
check("a serve.py names the folder it serves", r["kind"] == "Static files" and r["folder"] == "C:/s/site", r)
r = classify(["python", "-m", "asset_studio.main"], "C:/S/backend", "python.exe")
check("the Studio is marked, so it is never stopped from the list", r["kind"] == "Studio", r)
r = classify(["node", "--disable-warning=ExperimentalWarning", "server/index.js"], "C:/D/platform", "node.exe")
check("a plain node server", r["kind"] == "Node server" and r["detail"] == "index.js" and r["project"] == "platform", r)

check("a server in a subfolder of a repo", project_name("C:/D/yt", "C:/D/yt/web") == "yt / web")
check("a hash-like subfolder is left out", project_name("C:/D/yt", "C:/D/yt/dist/data/x/src-224830361501") == "yt")
check("an agent's worktree copy keeps its parent", project_name("C:/T/kapow-wt/demo", "C:/T/kapow-wt/demo") == "kapow-wt / demo")

bp = {1: {"pid": 1, "ppid": 0, "name": "bash.exe", "listens": False},
      2: {"pid": 2, "ppid": 1, "name": "node.exe", "listens": False},     # npx-cli
      3: {"pid": 3, "ppid": 2, "name": "node.exe", "listens": True}}      # vite
check("a stop reaches the npx launcher but never the agent's bash", tree_root(3, bp) == 2)
bp[4] = {"pid": 4, "ppid": 2, "name": "node.exe", "listens": False}
check("a parent that runs two things is never climbed", tree_root(3, bp) == 3)
bp2 = {10: {"pid": 10, "ppid": 0, "name": "python.exe", "listens": True},     # the Studio
       11: {"pid": 11, "ppid": 10, "name": "cmd.exe", "listens": False},
       12: {"pid": 12, "ppid": 11, "name": "node.exe", "listens": True}}
check("a server the Studio started never climbs into the Studio", tree_root(12, bp2) == 11)

print("\n  %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
