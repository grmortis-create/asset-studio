"""A session with a command running in the background is not idle.

The idle reaper ends a session whose stream has been quiet for 15 minutes. A background shell
command (a wait-then-restart loop, a long build, a Monitor) writes nothing to the stream while it
waits, so the reaper ended the session and the command died with it. `_open_background` now counts
a running shell under the session's CLI as open work, which also defers a respawn after a model or
settings change.

Run: backend/.venv/Scripts/python.exe backend/reaper_shell_test.py
"""
import os
import shutil
import subprocess
import sys
import time
import types

os.environ["ASSET_STUDIO_SECONDARY"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_studio import cc_session as C  # noqa: E402

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("  PASS  " + name)
    else:
        failed += 1
        print("  FAIL  " + name + (("  :: " + str(extra)) if extra else ""))


bash = shutil.which("bash") or r"C:\Program Files\Git\bin\bash.exe"
# A parent like the CLI, with a shell child that runs for a few seconds: a background command.
child = "import subprocess, sys; subprocess.run([sys.argv[1], '-c', 'sleep 6'])"
parent = subprocess.Popen([sys.executable, "-c", child, bash])
time.sleep(2.0)
pid = "reaper-shell-test"
C._live[pid] = types.SimpleNamespace(proc=parent, last_write=time.time(), project_id=pid)
try:
    check("a running background command counts as work", C._running_shell(pid))
    check("...and defers a reap or a respawn", bool(C._open_background(pid)), C._open_background(pid))
    C._live[pid].last_write = time.time() - 8000
    check("silent for over 2 hours: no longer counted", not C._running_shell(pid))
    C._live[pid].last_write = time.time()
    parent.wait(timeout=30)
    check("the command has ended: idle again", not C._running_shell(pid))
    check("no session: nothing to count", not C._running_shell("no-such-project"))
finally:
    C._live.pop(pid, None)
    if parent.poll() is None:
        parent.kill()

print("\n  %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
