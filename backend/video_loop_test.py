"""Video Loop rules, with a FAKE critic (no tokens): the loop runs until a shot passes, a failure
sticks to the file, an unchanged "fix" is not a pass, a critic that misses a trap is replaced,
old versions are refused, only passed files reach deliver/, and the Stop hook holds the agent.

Run: backend/.venv/Scripts/python.exe backend/video_loop_test.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

os.environ["ASSET_STUDIO_SECONDARY"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_studio import video_loop as vl  # noqa: E402

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("  PASS  " + name)
    else:
        failed += 1
        print("  FAIL  " + name + (("  :: " + str(extra)) if extra else ""))


def shot_file(d: Path, content: bytes):
    d.mkdir(parents=True, exist_ok=True)
    (d / "frame.png").write_bytes(content)


tmp = Path(tempfile.mkdtemp(prefix="vloop-test-"))
try:
    root = tmp / "film"
    film = vl.Film(root)
    shot_file(film.vdir("s1", "v001"), b"GOOD")
    shot_file(film.vdir("s2", "v001"), b"BAD-extra-hand")
    shot_file(film.vdir("s3", "v001"), b"BAD-stubborn")
    (root / "loop.json").write_text(json.dumps({"critics": [{"id": "anatomy", "title": "A", "check": "x"}],
                                                "build_cmd": "fake", "max_rounds": 6}))
    vl.install_guard(str(root))

    # A fake builder: "fixes" s2 by writing GOOD; s3 it copies unchanged (a fix that changes nothing).
    seen_notes = []

    def fake_build(film_, cfg, shot, src, notes):
        seen_notes.append((shot, " ".join(n.get("note", "") for n in notes)))
        dst = vl._next_version(film_, shot)
        d = film_.vdir(shot, dst)
        said = " ".join(n.get("note", "") for n in notes)
        data = (b"GOOD-green" if "CLIENT" in said else b"GOOD" if shot == "s2"
                else (film_.vdir(shot, src) / "frame.png").read_bytes())
        shot_file(d, data)
        vl._write(d / "version.json", {"parent": src})
        return dst

    calls = {"n": 0}

    def fake_critic(film_, critic, brief, frames, traps, model):
        calls["n"] += 1
        data = Path(frames[0]).read_bytes()
        # Every 4th critic "does not look": it misses the trap and must be replaced.
        if calls["n"] % 4 == 0:
            return {"critic": critic["id"], "valid": False, "pass": False, "why": "passed a hidden trap frame", "issues": []}
        bad = data.startswith(b"BAD")
        return {"critic": critic["id"], "valid": True, "pass": not bad,
                "issues": [{"frame": "f01.png", "note": "extra hand"}] if bad else [], "frames": 1, "trap": True}

    vl._build, vl.run_critic = fake_build, fake_critic
    vl.extract_frames = lambda f, s, v, n: [f.vdir(s, v) / "frame.png"]
    vl.contact_sheet = lambda frames, dst, **k: ""

    # The Stop hook while the job is open
    vl._write(film.job_path, {"active": True, "shots": ["s1", "s2", "s3"]})
    r = subprocess.run([sys.executable, str(root / ".claude" / "hooks" / "loop_guard.py")],
                       input=json.dumps({"hook_event_name": "Stop"}), capture_output=True, text=True)
    check("Stop hook refuses to end the turn while shots have no pass", '"decision": "block"' in r.stdout, r.stdout)
    r = subprocess.run([sys.executable, str(root / ".claude" / "hooks" / "loop_guard.py")],
                       input=json.dumps({"hook_event_name": "PreToolUse", "tool_name": "Write",
                                         "tool_input": {"file_path": str(root / "deliver" / "s1" / "x.png")}}),
                       capture_output=True, text=True)
    check("PreToolUse hook refuses an agent write into deliver/", '"deny"' in r.stdout, r.stdout)

    res = vl.run_job(film)
    st = film.state()["shots"]
    check("a good shot passes at once", st["s1"]["status"] == "passed" and st["s1"]["passed"]["version"] == "v001", st["s1"])
    check("a bad shot is fixed in the loop and then passes", st["s2"]["status"] == "passed" and st["s2"]["passed"]["version"] == "v002", st["s2"])
    check("a builder that never changes the file: the shot never passes, it stops only at the safety limit",
          st["s3"]["status"] == "stopped" and "passed" not in st["s3"], st["s3"])
    check("...the unchanged file was reviewed once, then sent back to the builder each round",
          sum(1 for e in film.events(500) if e["kind"] == "review" and e.get("shot") == "s3") == 1
          and any(sh == "s3" and "identical" in nt for sh, nt in seen_notes), seen_notes[-2:])
    check("the job reports 2 of 3, and the Stop hook is released", res == {"passed": 2, "total": 3}
          and not json.loads(film.job_path.read_text())["active"], res)
    ev = film.events()
    check("a critic that missed a trap was replaced by a fresh one",
          any(e["kind"] == "critic" and not e["valid"] for e in ev) and any(e["kind"] == "critic" and e.get("attempt", 1) > 1 for e in ev))
    check("only passed files are in deliver/", (root / "deliver" / "s1").exists() and (root / "deliver" / "s2").exists()
          and not (root / "deliver" / "s3").exists())

    check("approve works only on a passed version", vl.approve(str(root), "s3")["ok"] is False)
    check("approve s2", vl.approve(str(root), "s2")["ok"] and (root / "approved" / "s2").exists())
    nv = vl.new_version_from_approved(str(root), "s2")
    check("a new version starts from the approved one", nv["ok"] and vl.lineage_ok(film, "s2", nv["version"])[0], nv)
    old = film.vdir("s2", "v009")
    shot_file(old, b"BAD-extra-hand")
    vl._write(old / "version.json", {"parent": "v001"})
    ok, why = vl.lineage_ok(film, "s2", "v009")
    check("a version made from older work is refused", not ok and "last approved" in why, why)
    try:
        vl.promote(film, "s2", "v009", "deliver")
        check("promote refuses a file with no pass", False)
    except PermissionError:
        check("promote refuses a file with no pass", True)
    s = vl.status(str(root))
    s2 = next(x for x in s["shots"] if x["id"] == "s2")
    check("the newest unchecked version shows as waiting, not approved", s2["status"] == "waiting", s2["status"])

    # The client sends a delivered shot back: his note joins the brief and the loop runs again.
    r = vl.send_back(str(root), "s1", "make the shirt green")
    th = vl._RUNS[str(root.resolve()).lower()]["thread"]
    th.join(timeout=30)
    st = film.state()["shots"]["s1"]
    check("send back: a new version is built from the delivered one and passes the loop again",
          r.get("ok") and st["status"] == "passed" and st["passed"]["version"] == "v002", (r, st.get("status"), st.get("passed")))
    check("send back: the client's note is part of the brief the critics check",
          "make the shirt green" in vl._brief(film.config(), "s1"))

    # Turning the feature off: stop_all() ends a loop whose critic is a real process that would
    # run for a minute, by its PID, and the job is released.
    import time as _t
    root2 = tmp / "film2"
    film2 = vl.Film(root2)
    shot_file(film2.vdir("s1", "v001"), b"BAD-slow")
    (root2 / "loop.json").write_text(json.dumps({"critics": [{"id": "anatomy", "title": "A", "check": "x"}],
                                                 "build_cmd": "fake"}))
    started = {}

    def slow_critic(film_, critic, brief, frames, traps, model):
        r = vl._run([sys.executable, "-c", "import time; time.sleep(60)"], text=True)
        started["rc"] = r.returncode
        return {"critic": critic["id"], "valid": False, "pass": False, "why": "stopped", "issues": []}

    vl.run_critic = slow_critic
    vl.start(str(root2))
    for _ in range(50):
        if vl._PROCS:
            break
        _t.sleep(0.1)
    check("the slow critic process is running", bool(vl._PROCS))
    t0 = _t.time()
    res = vl.stop_all()
    took = _t.time() - t0
    check("stop_all() ends the loop and its critic process at once",
          res["stopped"] == 1 and res["ended_processes"] == 1 and res["still_running"] == 0 and took < 10,
          (res, round(took, 1)))
    check("...the critic process is gone, and the job is released",
          not vl._PROCS and not json.loads(film2.job_path.read_text())["active"], vl._PROCS)
    check("...and the stopped critic is not saved as a failure of the file",
          not film2.state()["shots"].get("s1", {}).get("failed_hashes"), film2.state()["shots"].get("s1"))
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print("\n  %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
