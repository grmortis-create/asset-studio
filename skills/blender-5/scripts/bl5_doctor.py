"""bl5_doctor - prove that BOTH ways of working in Blender are ready, with a real call for each.

    python bl5_doctor.py              check everything, exit 1 if a check fails
    python bl5_doctor.py --start-gui  also open the Blender window if none is running (for MCP work)

MCP mode     = the open Blender window, driven by mcp__blender__*. The owner watches the work.
Headless mode = `blender -b --factory-startup ...`. No window, no MCP, for builds and renders.

Read-only: it never changes a scene. It does not stop anything.
"""
import json
import os
import re
import socket
import subprocess
import sys
import time

VER = "5.2"
BLENDER = rf"C:\Program Files\Blender Foundation\Blender {VER}\blender.exe"
HOME = os.path.expanduser("~")
SKILL = os.path.join(HOME, ".claude", "skills", "blender-5", "SKILL.md")
CONSENT = os.path.join(HOME, ".config", "blender-mcp", "consent_prompt.json")
PORT = 9876
fails = 0


def report(ok, name, detail=""):
    global fails
    fails += 0 if ok else 1
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({detail})" if detail else ""), flush=True)


def ask_addon(timeout=20):
    """One real command through the add-on's socket: a reply means its main-thread queue runs."""
    s = socket.create_connection(("127.0.0.1", PORT), timeout=3)
    try:
        s.sendall(json.dumps({"type": "get_scene_info", "params": {}}).encode())
        s.settimeout(timeout)
        buf = b""
        while True:
            chunk = s.recv(65536)
            if not chunk:
                raise ConnectionError("closed")
            buf += chunk
            try:
                return json.loads(buf)
            except ValueError:
                continue
    finally:
        s.close()


def listening():
    try:
        socket.create_connection(("127.0.0.1", PORT), timeout=1).close()
        return True
    except OSError:
        return False


def gui_count():
    r = subprocess.run(["powershell", "-NoProfile", "-Command",
                        "(Get-CimInstance Win32_Process -Filter \"Name='blender.exe'\" | "
                        "Where-Object { $_.CommandLine -notmatch ' -b | --background ' } | Measure-Object).Count"],
                       capture_output=True, text=True, timeout=60)
    try:
        return int(r.stdout.strip())
    except ValueError:
        return -1


def main():
    # --- shared: the rules must be reachable
    head = open(SKILL, encoding="utf-8").read().split("\n---", 1)[0] if os.path.exists(SKILL) else ""
    report(bool(head), "skill file exists", SKILL)
    report(not re.search(r"^disable-model-invocation:\s*true", head, re.M),
           "skill can be loaded by agents", "no disable-model-invocation")
    report(bool(re.search(r"^studio-required:\s*true", head, re.M)),
           "skill is protected from the new-skill default", "studio-required: true")

    # --- headless mode
    if not os.path.exists(BLENDER):
        report(False, "Blender installed", BLENDER)
        return
    t = time.time()
    code = ("import studio_bl5 as b5, bpy; print('DOCTOR', bpy.app.version_string, "
            "sorted(b5.info()['engines']), bool(bpy.app.background))")
    r = subprocess.run([BLENDER, "-b", "--factory-startup", "--python-expr", code],
                       capture_output=True, text=True, timeout=300)
    line = next((x for x in r.stdout.splitlines() if x.startswith("DOCTOR")), "")
    report(bool(line) and "CYCLES" in line, "HEADLESS: blender -b --factory-startup + studio_bl5",
           (line or (r.stdout + r.stderr)[-300:]).strip() + f", {time.time() - t:.0f}s")

    # --- MCP mode
    try:
        consent = json.load(open(CONSENT, encoding="utf-8")).get("action")
    except (OSError, ValueError):
        consent = None
    report(consent in ("accept", "decline"), "MCP: consent answered, so no hidden dialog can hang a call", str(consent))

    if not listening() and "--start-gui" in sys.argv:
        subprocess.Popen([BLENDER], creationflags=0x00000008 | 0x00000200,   # detached, own process group
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
        for _ in range(90):
            if listening():
                break
            time.sleep(1)
    if not listening():
        report(False, "MCP: window running with its server on 9876",
               "no window - run this with --start-gui before MCP work")
    else:
        count = gui_count()
        report(count == 1, "MCP: exactly one Blender window",
               f"{count} open - two windows both listen on 9876 and commands reach either one" if count != 1 else "1")
        try:
            t = time.time()
            res = ask_addon()
            report(res.get("status") == "success", "MCP: add-on runs a real command",
                   f"{res.get('result', {}).get('object_count')} objects, {time.time() - t:.2f}s")
        except Exception as e:  # noqa: BLE001 - the report is the point
            report(False, "MCP: add-on runs a real command", f"{type(e).__name__}: {e}")
    print(f"bl5_doctor: {'all ready' if not fails else str(fails) + ' problem(s)'}", flush=True)


if __name__ == "__main__":
    main()
    sys.exit(1 if fails else 0)
