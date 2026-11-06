"""The game profile: what must hold with no browser (a bad profile, a foreign server), then one real start.
Run: ASSET_STUDIO_SECONDARY=1, so it has its own Chrome and leaves the running Studio alone."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

os.environ["ASSET_STUDIO_SECONDARY"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.stdout.reconfigure(encoding="utf-8", errors="replace")

from asset_studio.config import Settings  # noqa: E402

_get = Settings.get
Settings.get = lambda self, k, d=None: True if k in {"cc_live", "live_pick"} else _get(self, k, d)

from asset_studio import live, live_start as S, review  # noqa: E402

K = r"C:\Users\Administrator\Downloads\kappow 2"
fails = 0


def check(label, ok, extra=""):
    global fails
    fails += 0 if ok else 1
    print(("PASS " if ok else "FAIL ") + label, "" if ok else str(extra)[:500], flush=True)


# two copies of one game are one game
a, b = tempfile.mkdtemp(), tempfile.mkdtemp()
try:
    for d in (a, b):
        with open(os.path.join(d, "package.json"), "w", encoding="utf-8") as fh:
            json.dump({"name": "same-game"}, fh)
    check("copies of a game share a key", S.game_key(a) == S.game_key(b) == "same-game")
finally:
    shutil.rmtree(a)
    shutil.rmtree(b)
check("the Studio ships the KAPOW! profile, and it is valid",
      S._problem(json.loads((S._BUILT_IN / "kapow.json").read_text(encoding="utf-8"))) == "")
check("kappow 2 finds the KAPOW! profile", S.game_key(K) == "kapow" and "three-for-all" in (S.profile_of(K) or {}).get("starts", {}))

# a profile that could send a test account anywhere is refused
good = {"dev": {"cmd": ["node", "x", "{port}"]}, "starts": {"a": {"steps": []}}}
check("a good profile passes", S._problem(good) == "")
check("a dev command with no port is refused", "{port}" in S._problem({**good, "dev": {"cmd": ["node"]}}))
check("a helper with no guard is refused", "guard" in S._problem({**good, "helper": {"cmd": ["n"], "prints": "(x)"}}))
check("a start going on from nothing is refused", "no such start" in S._problem({**good, "starts": {"a": {"from": "b"}}}))
check("an unknown place names the known ones", "three-for-all" in S._plan(S.profile_of(K), "nowhere")[1])

# the guard reads what the server really hands the page
srv = subprocess.Popen([sys.executable, "-m", "http.server", "8794", "--bind", "127.0.0.1", "--directory", os.path.dirname(os.path.abspath(__file__))],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
try:
    prof = {"guard": {"fetch": "/live_start_test.py", "contains": "{helper_ws}"}}
    rec = {"url": "http://127.0.0.1:8794/", "helper_ws": "ws://127.0.0.1:1/never-in-this-file" + "-x"}
    check("a server that points elsewhere is refused", "refused" in S._guard_ok(prof, rec), S._guard_ok(prof, rec))
    rec["helper_ws"] = "the guard reads"
    check("a server that points at the helper passes", S._guard_ok(prof, rec) == "", S._guard_ok(prof, rec))
finally:
    subprocess.run(["taskkill", "/PID", str(srv.pid), "/T", "/F"], capture_output=True)

# one real start on the real game: cold, then warm, and each answer is small
try:
    r = S.start(K, "three-for-all", crop=".hud--p1", zoom=3)
    print("cold", json.dumps(r, ensure_ascii=False)[:700], flush=True)
    check("cold start arrives with a photo", r.get("ok") and os.path.exists(r.get("photo", "")), r)
    r2 = S.start(K, "three-for-all", crop=".hud--p1", zoom=3)
    print("warm", json.dumps(r2, ensure_ascii=False)[:700], flush=True)
    check("warm start reuses the server", r2.get("ok") and r2.get("server") == "reused", r2)
    check("the answer is small", len(json.dumps(r2)) < 900, len(json.dumps(r2)))
    check("no console errors", r2.get("console_errors") == 0, r2)
    r3 = S.start(K, "three-for-all", crop=".nothing-like-this")
    check("a crop that finds nothing fails, and says so", not r3.get("ok") and "nothing to crop" in str(r3.get("error")), r3)
finally:
    print(S.stop(K), flush=True)
    p = review._state.get("proc")
    if p is not None:
        subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)
print("failed:", fails)
sys.exit(1 if fails else 0)
