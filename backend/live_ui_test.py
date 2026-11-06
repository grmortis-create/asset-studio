# -*- coding: utf-8 -*-
"""The live link for HTML games: find, replicate, photograph, on a game with seeded bugs.

Starts its own small server and its own headless Chrome, and the switches are on only in this
process's memory, so it can run beside a working Studio.

Run:  python live_ui_test.py     (from backend/)
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ["ASSET_STUDIO_SECONDARY"] = "1"

from asset_studio.config import Settings  # noqa: E402

_get = Settings.get
_ON = {"cc_live", "cc_scene_edit", "cc_debugger", "live_pick", "cc_review"}
Settings.get = lambda self, k, d=None: True if k in _ON else _get(self, k, d)

from asset_studio import live, live_debug, live_scene, live_ui, review  # noqa: E402

ok = fail = 0


def check(name, cond, got=None):
    global ok, fail
    if cond:
        ok += 1
        print("  PASS  " + name)
    else:
        fail += 1
        print("  FAIL  " + name + ("   got: %s" % str(got)[:500] if got is not None else ""))


HTML = """<!doctype html><meta charset="utf-8"><title>seeded ui game</title>
<link rel="stylesheet" href="style.css">
<body><div id="app"></div><script src="game.js"></script>
"""
CSS = """.title__play { position:absolute; left:40px; top:40px; width:200px; height:60px; }
.reward__claim { position:absolute; left:40px; top:140px; width:200px; height:60px; }
.reward__shade { position:absolute; left:0; top:120px; width:400px; height:120px; background:rgba(0,0,0,.4); }
.hud__ghost { position:absolute; left:40px; top:260px; opacity:0; }
.hud__tiny { position:absolute; left:40px; top:300px; width:30px; overflow:hidden; white-space:nowrap; }
.card { position:absolute; left:500px; top:40px; width:120px; height:160px; background:#c33; animation: card-spin 2s linear infinite; }
@keyframes card-spin { from { transform: translateX(0); } to { transform: translateX(300px); } }
.flash { position:absolute; left:500px; top:300px; width:80px; height:80px; background:#3c3; }
"""
JS = """// Capacitor's plugins answer every property with a function; calling one rejects. KAPOW! has this.
window.Capacitor = { Plugins: { WebView: new Proxy({}, { get(t, k) { if (k === 'then') return undefined;
  return () => Promise.reject(new Error('"WebView" plugin is not implemented on web')); } }) } };
const listeners = new Set();
let s = { phase: 'TITLE', coins: 5, setPhase(p) { s = { ...s, phase: p }; render(); } };
window.__mygame = { useGame: { getState: () => s, setState: (x) => { s = { ...s, ...x }; render(); }, subscribe: (f) => listeners.add(f) } };
function claimReward(reward) { const total = reward.coins * 2; return total; }
function render() {
  const a = document.getElementById('app');
  if (s.phase === 'TITLE') {
    a.innerHTML = '<button class="title__play">PLAY</button>';
    a.querySelector('button').onclick = () => s.setPhase('REWARD');
  } else {
    a.innerHTML = '<h1 class="round">ROUND 1</h1><button class="reward__claim">CLAIM</button><div class="reward__shade"></div>' +
      '<p class="hud__ghost">SECRET SCORE</p><p class="hud__tiny">A VERY LONG LABEL</p><div class="card">card</div><div class="flash" style="display:none"></div>' +
      '<button class="crash-me" style="position:absolute;left:40px;top:340px;width:120px;height:40px">CRASH</button>' +
      '<button class="flash-me" style="position:absolute;left:180px;top:340px;width:120px;height:40px">FLASH</button>';
    a.querySelector('.crash-me').onclick = () => { const armour = 7; claimReward(undefined, armour); };
    a.querySelector('.flash-me').onclick = () => { const f = a.querySelector('.flash'); f.style.display = 'block';
      let n = 0; const go = () => { f.style.left = (500 + n * 8) + 'px'; if (n++ < 60) requestAnimationFrame(go); }; go(); };
  }
}
render();
"""
THREE_HTML = """<!doctype html><meta charset="utf-8"><title>many scenes</title><body style="margin:0"><script type="module">
import * as THREE from './three.module.js';
const r = new THREE.WebGLRenderer(); r.setSize(800, 450); document.body.appendChild(r.domElement);
new THREE.Scene().name = 'first'; const empty = new THREE.Scene(); empty.name = 'empty_portrait';
if (window.__THREE_DEVTOOLS__) window.__THREE_DEVTOOLS__.dispatchEvent(new CustomEvent('observe', { detail: empty }));
const s = new THREE.Scene(); s.name = 'arena'; const cam = new THREE.PerspectiveCamera(50, 800/450, .1, 100); cam.position.set(0, 2, 8);
s.add(new THREE.HemisphereLight(0xffffff, 0x222222, 2));
const m = (name, x) => { const o = new THREE.Mesh(new THREE.BoxGeometry(1,1,1), new THREE.MeshStandardMaterial()); o.name = name; o.position.x = x; s.add(o); return o; };
m('hero', -2); const boss = m('boss_eye', 2); boss.material.transparent = true; boss.material.opacity = 0;
const lost = m('lost_one', 0); lost.position.x = NaN; const flat = m('flat_one', 1); flat.scale.set(0, 1, 1);
r.setAnimationLoop(() => r.render(s, cam));
</script>
"""

TMP = Path(tempfile.mkdtemp(prefix="live-ui-test-"))
(TMP / "index.html").write_text(HTML, encoding="utf-8")
(TMP / "style.css").write_text(CSS, encoding="utf-8")
(TMP / "game.js").write_text(JS, encoding="utf-8")
(TMP / "many.html").write_text(THREE_HTML, encoding="utf-8")
FRONT = Path(__file__).resolve().parent.parent / "frontend" / "node_modules" / "three" / "build"
for f in ("three.module.js", "three.core.js"):
    shutil.copy(FRONT / f, TMP / f)
P = str(TMP)
with socket.socket() as _s:
    _s.bind(("127.0.0.1", 0))
    PORT = _s.getsockname()[1]
srv = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1", "--directory", P],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
URL = "http://127.0.0.1:%d/index.html" % PORT

try:
    print("\n-- a Proxy that answers every name is not an engine (Capacitor, KAPOW!)")
    o = live.open_(P, URL, "", 1280, 720, False, False, 800)
    check("opens", o.get("ok"), o)
    check("not reported as three.js", o.get("engine") != "three", o.get("engine"))
    check("no found_at inside the plugin", "Capacitor" not in str(o.get("found_at")), o.get("found_at"))
    check("and it caused no error in the page", o.get("errors") == 0, o.get("errors"))

    print("\n-- the screen, and finding things on it")
    m = live_ui.ui(P)
    check("the screen lists what can be pressed", any(b.get("text") == "PLAY" for b in m.get("can_press", [])), m)
    r = live_ui.state(P)
    st = next((x for x in r.get("stores", []) if x["path"] == "__mygame.useGame"), None)
    check("finds the game's store with no name given", bool(st), r)
    check("...its values", st and st["values"].get("phase") == "TITLE", st)
    check("...and its actions", st and "setPhase" in st["actions"], st)
    check("reads one value", live_ui.state(P, "__mygame.useGame.getState().coins").get("value") == 5)

    print("\n-- replicate: steps, real clicks, photos")
    r = live_ui.repro(P, [{"click": "PLAY"}, {"see": "ROUND 1"}, {"shot": "reward"}], save="to-reward", note="reach the reward")
    check("a run of steps passes", r.get("ok"), r)
    check("makes one photo sheet", r.get("sheet") and Path(r["sheet"]).exists(), r)
    check("is saved under its name", any(x["name"] == "to-reward" for x in live_ui.saved(P)))
    check("the page got there", live_ui.state(P, "__mygame.useGame.getState().phase").get("value") == "REWARD")
    r2 = live_ui.repro(P, run="to-reward")
    check("runs again from a fresh page", r2.get("ok"), r2)

    r = live_ui.repro(P, [{"run": "to-reward"}, {"click": "CLAIM", "timeout": 500}])
    check("a covered button fails, as a finger would", not r.get("ok") and r.get("failed_step") == 4, r)
    check("...and says what covers it", "reward__shade" in str(r["steps"][-1].get("error")), r["steps"][-1])
    check("...with a photo of the failure", r.get("sheet") and Path(r["sheet"]).exists(), r)
    r = live_ui.repro(P, [{"click": "NO SUCH THING", "timeout": 300}], keep_going=True)
    check("a missing target lists what can be pressed", "PLAY" in str(r["steps"][0].get("error")), r["steps"][0])

    r = live_ui.repro(P, [{"run": "to-reward"}, {"click": "CRASH"}, {"wait": 150}], keep_going=True)
    errs = [e for s in r["steps"] for e in (s.get("errors") or [])]
    check("a step reports the error it caused", any("coins" in e["msg"] for e in errs), r["steps"])

    r = live_ui.repro(P, [{"run": "to-reward"}, {"expect": "__mygame.useGame.getState().coins === 99", "says": "coins not paid", "show": "__mygame.useGame.getState().coins"}])
    check("an expect step fails with its own words", not r.get("ok") and "coins not paid" in str(r["steps"][-1].get("error")), r["steps"][-1])
    check("...and shows the value", r["steps"][-1].get("value") == 5, r["steps"][-1])
    r = live_ui.repro(P, [{"run": "to-reward"}, {"expect": "__mygame.useGame.getState().coins === 5"}], fresh=True)
    check("the same run passes when it is true", r.get("ok"), r)

    print("\n-- why it cannot be seen, and which lines made it (the page is on the reward screen)")
    r = live_ui.ui(P, "CLAIM")
    row = (r.get("rows") or [{}])[0]
    check("finds it by its text", row.get("text") == "CLAIM", r)
    check("says what covers it", "reward__shade" in str(row.get("covered_by")), row)
    check("the stylesheet line", any("style.css:2" in h for h in row.get("code", {}).get("class_styled", [])), row.get("code"))
    check("the source line of the text", any("game.js" in h and "CLAIM" in h for h in row.get("code", {}).get("text_written", [])), row.get("code"))
    check("the rules that apply, with the selector", any(x.get("selector") == ".reward__claim" for x in row.get("rules", [])), row.get("rules"))
    r = live_ui.ui(P, "SECRET SCORE")
    row = (r.get("rows") or [{}])[0]
    check("hidden text: found and not seen", row.get("seen") is False, row)
    check("...with the reason", "opacity:0" in str(row.get("why")), row)
    r = live_ui.ui(P, "A VERY LONG")
    check("cut-off text is reported", "text cut off" in str((r.get("rows") or [{}])[0].get("why")), r)
    r = live_ui.ui(P, ".title__play")
    check("a selector with no match says so", r.get("total") == 0 and r.get("note"), r)
    r = live_ui.ui(P, at="60,160")
    check("what is at a point", "reward__shade" in str((r.get("rows") or [{}])[0].get("classes")), r)

    print("\n-- animations")
    r = live_ui.anims(P)
    row = next((x for x in r.get("rows", []) if x.get("name") == "card-spin"), None)
    check("lists the running animation", bool(row), r)
    check("...its timing", row and row["duration"] == 2000 and row["iterations"] == "endless", row)
    check("...what it moves", row and "transform" in row["props"], row)
    check("...and the @keyframes line", row and any("style.css:7" in h for h in row.get("code", [])), row)
    r = live_ui.moments(P, "card", [0, 1000, 1999])
    check("freezes and photographs exact times", r.get("ok") and r.get("times") == [0, 1000, 1999], r)
    from PIL import Image, ImageChops
    a, b = Image.open(r["frames"][0]).convert("RGB"), Image.open(r["frames"][1]).convert("RGB")
    check("...and the frames differ", ImageChops.difference(a, b).getbbox() is not None)
    aa = live_ui.anims(P, "card")["rows"][0]
    check("...and the animation runs again afterwards", aa["state"] == "running", aa)
    r = live_ui.moments(P, "no-such-animation")
    check("nothing to freeze says what to do", not r.get("ok") and "film" in r.get("error", ""), r)

    r = live_ui.repro(P, [{"film": {"seconds": 1.2, "frames": 6, "then": [{"click": "FLASH"}], "label": "flash"}}], fresh=False)
    fr = r["steps"][0]
    check("film around a trigger", r.get("ok") and Path(fr["sheet"]).exists(), r)
    check("...the trigger ran", fr["trigger"][0].get("ok"), fr)
    check("...and the frames show motion driven from JavaScript", max(fr["changes"]) > 0.05, fr)

    r = live_ui.try_css(P, ".card { background: #00f !important; animation: none !important; }")
    check("try a style: before and after", r.get("ok") and r.get("changed_pct", 0) > 0.1 and Path(r["sheet"]).exists(), r)
    live_ui.try_css(P, clear=True)
    check("...and take it away", live.evaluate(P, "!!document.getElementById('__studio_try')").get("value") is False)

    print("\n-- stop where the game throws")
    live_ui.repro(P, run="to-reward")
    r = live_debug.crash(P, [{"click": "CRASH"}], seconds=1)
    check("a click's crash stops the debugger", r.get("caught", 0) >= 1, r)
    s0 = (r.get("stops") or [{}])[0]
    check("...in the game's function", s0.get("where", {}).get("fn") == "claimReward", s0.get("where"))
    check("...with the variable that was wrong", "undefined" in str(s0.get("locals", {}).get("reward", "?")) or s0.get("locals", {}).get("reward") is None, s0.get("locals"))
    check("...the caller's variables", any(c.get("locals", {}).get("armour") == 7 or str(c.get("locals", {}).get("armour")) == "7" for c in s0.get("callers", [])), s0.get("callers"))
    check("...the file", s0.get("file") == "game.js", s0.get("file"))
    check("...and the line itself", any(">" in x and "reward.coins" in x for x in s0.get("source", [])), s0.get("source"))
    check("the page is let go afterwards", live.evaluate(P, "1+1").get("value") == 2)
    r = live_debug.debug(P, "claimReward(undefined)", "uncaught")
    check("the debugger on a game page stops in the game", r.get("stops") and r["stops"][0]["where"]["fn"] == "claimReward", r)
    check("...and reports the failure", not r.get("ok") and "coins" in str(r.get("error")), r)
    r = live_debug.debug(P, "1 + 2", "uncaught")
    check("...and a clean run returns its value", r.get("ok") and r.get("value") == 3, r)
    live.close(P)

    print("\n-- 3D: the scene on screen, and why a visible thing draws nothing")
    P3 = P
    o = live.open_(P3, "http://127.0.0.1:%d/many.html" % PORT, "", 800, 450, False, False, 1500)
    check("a real three.js game is still three.js", o.get("engine") == "three", o)
    r = live_scene.objects(P3, "", None, None, False, "", 20)
    names = [x.get("name") for x in r.get("rows", [])]
    check("the objects tool picks the scene being drawn, not the empty one", "hero" in names, r)
    check("...and has its camera on the first call", r.get("camera") is not None, r.get("notes"))
    row = lambda n: next((x for x in r["rows"] if x["name"] == n), {})
    check("opacity 0 is explained", "opacity 0" in str(row("boss_eye").get("why")), row("boss_eye"))
    check("a broken position is explained", "not a number" in str(row("lost_one").get("why")), row("lost_one"))
    check("a zero scale is explained", "scale is zero" in str(row("flat_one").get("why")), row("flat_one"))
    check("a healthy object has no such note", not row("hero").get("why"), row("hero"))
    live.close(P3)
finally:
    p = review._state.get("proc")
    if p is not None:
        subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)
    subprocess.run(["taskkill", "/PID", str(srv.pid), "/T", "/F"], capture_output=True)
    shutil.rmtree(TMP, ignore_errors=True)

print("\n  %d passed, %d failed" % (ok, fail))
raise SystemExit(0 if not fail else 2)
