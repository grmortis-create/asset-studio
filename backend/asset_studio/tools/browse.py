#!/usr/bin/env python
"""Asset Studio headless browser — the ONE way Claude checks pages/games in any project.

ALWAYS HEADLESS (no window ever appears on the user's desktop — the Studio shows a status
pill instead). Real rendering via Playwright's chromium-headless-shell (the lightest
full-fidelity option: real canvas/WebGL/screenshots, none of Chrome's UI weight).

Standalone + self-bootstrapping: run it with ANY Python; on first use it creates its own
venv under the Studio's data/tools, installs playwright + the headless shell (~90 MB
one-time), then re-execs itself. No effect on any project's own dependencies.

Usage:
  python browse.py URL [--out shot.png] [--html out.html|-] [--full] [--size 1280x720]
                       [--wait MS] [--until CSS] [--js CODE] [--click CSS] [--console]
                       [--timeout MS]
Examples:
  python browse.py http://localhost:8080 --out game.png --console   # screenshot + console errors
  python browse.py http://localhost:5173 --js "window.score" --wait 2000
Prints a final line:  RESULT {"title","url","shot","html","console_errors",...}
"""
import json
import os
import subprocess
import sys
from pathlib import Path

_HERE = Path(__file__).resolve()
_DATA = _HERE.parents[3] / "data"          # <repo>/backend/asset_studio/tools/browse.py -> <repo>/data
_VENV = _DATA / "tools" / "browser-venv"
_BROWSERS = _DATA / "tools" / "ms-playwright"
_VPY = _VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _ensure_ready() -> None:
    """Create the browser venv and install Chromium if missing. Idempotent."""
    env = {**os.environ, "PLAYWRIGHT_BROWSERS_PATH": str(_BROWSERS)}
    if not _VPY.exists():
        print("[browse] one-time setup: creating browser env…", flush=True)
        _VENV.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([sys.executable, "-m", "venv", str(_VENV)], check=True)
        subprocess.run([str(_VPY), "-m", "pip", "install", "--quiet", "--prefer-binary", "playwright"],
                       check=True, env=env)
    if not any(_BROWSERS.glob("chromium-*")):
        print("[browse] one-time setup: downloading headless Chromium…", flush=True)
        subprocess.run([str(_VPY), "-m", "playwright", "install", "chromium"],
                       check=True, env=env)
        print("[browse] setup done.", flush=True)


def main() -> int:
    import argparse
    ap = argparse.ArgumentParser(description="Asset Studio headless browser (always headless)")
    ap.add_argument("url")
    ap.add_argument("--out", help="screenshot PNG path")
    ap.add_argument("--html", help="dump rendered HTML to a file, or - for stdout")
    ap.add_argument("--full", action="store_true", help="full-page screenshot")
    ap.add_argument("--size", default="1280x720")
    ap.add_argument("--wait", type=int, default=0, help="extra ms to wait after load")
    ap.add_argument("--until", help="CSS selector to wait for")
    ap.add_argument("--js", help="JS to evaluate; result printed")
    ap.add_argument("--click", help="CSS selector to click before capture")
    ap.add_argument("--console", action="store_true", help="print ALL console messages (errors always shown)")
    ap.add_argument("--timeout", type=int, default=30000)
    a = ap.parse_args()

    from playwright.sync_api import sync_playwright

    w, h = (int(t) for t in a.size.lower().split("x"))
    logs: list[str] = []
    errors: list[str] = []
    out: dict = {"url": a.url}

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)      # headless is NON-NEGOTIABLE here
        page = browser.new_page(viewport={"width": w, "height": h})
        page.on("console", lambda m: (logs.append(f"[{m.type}] {m.text}"),
                                      errors.append(m.text) if m.type == "error" else None))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(a.url, timeout=a.timeout, wait_until="load")
        if a.until:
            page.wait_for_selector(a.until, timeout=a.timeout)
        if a.click:
            page.click(a.click, timeout=a.timeout)
        if a.wait:
            page.wait_for_timeout(a.wait)
        if a.js:
            try:
                out["js_result"] = page.evaluate(a.js)
            except Exception as e:
                out["js_error"] = str(e)[:300]
        out["title"] = page.title()
        out["final_url"] = page.url
        if a.out:
            shot = Path(a.out).resolve()
            shot.parent.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(shot), full_page=a.full)
            out["shot"] = str(shot)
        if a.html:
            html = page.content()
            if a.html == "-":
                print(html)
            else:
                hp = Path(a.html).resolve()
                hp.parent.mkdir(parents=True, exist_ok=True)
                hp.write_text(html, encoding="utf-8")
                out["html"] = str(hp)
        browser.close()

    if a.console and logs:
        print("--- console ---")
        for ln in logs[:200]:
            print(" ", ln[:300])
    out["console_errors"] = errors[:50]
    print("RESULT " + json.dumps(out, ensure_ascii=False, default=str))
    return 0


if __name__ == "__main__":
    os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(_BROWSERS)
    # must run under OUR venv (a system/project playwright would use the wrong browser
    # cache) — bootstrap if needed, then relaunch inside the venv. subprocess, not execv:
    # Windows execv mangles paths with spaces.
    if Path(sys.executable).resolve() != _VPY.resolve():
        _ensure_ready()
        r = subprocess.run([str(_VPY), str(_HERE), *sys.argv[1:]])
        sys.exit(r.returncode)
    _ensure_ready()
    sys.exit(main())
