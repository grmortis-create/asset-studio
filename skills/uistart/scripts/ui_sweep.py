"""THE UI SIZE SWEEP (the /uistart skill): every menu at every review size, with REAL scrollbars.

Playwright hides scrollbars by default (--hide-scrollbars); a reviewer's browser does not. This launches Chromium with
them shown and reports, for the HUD and for each menu the page's test hook opens (window.__ui = { menus, open(name),
close() }):

  OUT       an element of the UI that reaches outside the frame
  OVERLAP   two [data-ui-key] elements (HUD keys, anchors, menus) that cover each other
  TEXT      text drawn under 9.5 CSS px (1rem at the smallest scale is 9.6)
  SPILL     text wider or taller than its own box (it spills out, or is cut off)
  NEEDLESS  a scrollbar shown for an overflow no bigger than the box's bottom padding (or under 4 px)
  PAGE      the page itself scrolls sideways or down
  BARS      (info) every box that shows a scrollbar, and by how much its content overflows

Usage (needs Python 3 and Playwright with its Chromium: pip install playwright; python -m playwright install chromium):

  python -I ui_sweep.py --url http://localhost:5173/ [--out ui-sweep] [--sizes 1091x570,896x463@1.25] [--wait 2.5]

Exit code 0 when nothing but BARS was found, 1 otherwise. Screenshots of every size and menu go to --out.
"""
import argparse
import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

SIZES = [
    # (name, width, height, device scale, touch)
    ("825x419", 825, 419, 1, False),
    ("896x463@1.25", 896, 463, 1.25, False),
    ("1091x570", 1091, 570, 1, False),
    ("1241x657", 1241, 657, 1, False),
    ("1280x720", 1280, 720, 1, False),
    ("1366x768", 1366, 768, 1, False),
    ("1920x1080", 1920, 1080, 1, False),
    ("2560x1440", 2560, 1440, 1, False),
    ("phone-844x390", 844, 390, 3, True),
    ("phone-390x844", 390, 844, 3, True),
    ("tablet-1024x768", 1024, 768, 2, True),
]

PROBE = r"""() => {
  const W = innerWidth, H = innerHeight, out = [];
  const shown = (e) => {
    const cs = getComputedStyle(e);
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) return false;
    const r = e.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const scroller = (e) => {
    for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (/(auto|scroll|hidden|clip)/.test(cs.overflowY + cs.overflowX)) return p;
    }
    return null;
  };
  const name = (e) => (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).slice(0, 3).join('.') : '') || e.tagName.toLowerCase();
  const all = [...document.body.querySelectorAll('*')].filter((e) => !['SCRIPT', 'STYLE', 'CANVAS', 'IFRAME'].includes(e.tagName));
  for (const e of all) {
    if (!shown(e)) continue;
    const r = e.getBoundingClientRect();
    /* OUT: outside the frame, unless a scrolling or clipping box holds it (a list's lower cards are not out). */
    if (!scroller(e) && (r.left < -1 || r.top < -1 || r.right > W + 1 || r.bottom > H + 1)) {
      out.push({ kind: 'OUT', el: name(e), box: [r.left, r.top, r.right, r.bottom].map(Math.round) });
    }
    /* TEXT: own text drawn small. */
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (own) {
      const fs = parseFloat(getComputedStyle(e).fontSize);
      if (fs < 9.5) out.push({ kind: 'TEXT', el: name(e), px: Math.round(fs * 10) / 10, text: e.textContent.trim().slice(0, 30) });
      /* SPILL: its text runs past its own box, sideways or down (a box that scrolls on purpose is not this). */
      const ecs = getComputedStyle(e);
      if (!/(auto|scroll)/.test(ecs.overflowX + ecs.overflowY) && ecs.textOverflow !== 'ellipsis'
        && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 2) && e.clientWidth > 0) {
        out.push({ kind: 'SPILL', el: name(e), text: e.textContent.trim().slice(0, 30), by: [e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight] });
      }
    }
    /* BARS and NEEDLESS. */
    const cs = getComputedStyle(e);
    const vy = /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 1 && e.offsetWidth - e.clientWidth > 2;
    const vx = /(auto|scroll)/.test(cs.overflowX) && e.scrollWidth > e.clientWidth + 1 && e.offsetHeight - e.clientHeight > 2;
    if (vy) {
      const over = e.scrollHeight - e.clientHeight, pad = parseFloat(cs.paddingBottom) || 0;
      out.push({ kind: over <= Math.max(4, pad) ? 'NEEDLESS' : 'BARS', el: name(e), axis: 'y', over });
    }
    if (vx) {
      const over = e.scrollWidth - e.clientWidth, pad = parseFloat(cs.paddingRight) || 0;
      out.push({ kind: over <= Math.max(4, pad) ? 'NEEDLESS' : 'BARS', el: name(e), axis: 'x', over });
    }
  }
  /* OVERLAP between marked keys (not one inside the other). */
  const keys = [...document.querySelectorAll('[data-ui-key]')].filter(shown);
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) {
    const a = keys[i], b = keys[j];
    if (a.contains(b) || b.contains(a)) continue;
    const p = a.getBoundingClientRect(), q = b.getBoundingClientRect();
    const x = Math.min(p.right, q.right) - Math.max(p.left, q.left), y = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
    if (x > 2 && y > 2) {
      /* A menu over the HUD is a menu doing its job: only keys of one layer are compared. */
      const la = a.closest('.ui-modal, .ui-layer'), lb = b.closest('.ui-modal, .ui-layer');
      if (la === lb) out.push({ kind: 'OVERLAP', el: name(a) + ' x ' + name(b), by: [Math.round(x), Math.round(y)] });
    }
  }
  /* PAGE scroll. */
  const se = document.scrollingElement;
  if (se && (se.scrollWidth > W + 1 || se.scrollHeight > H + 1)) out.push({ kind: 'PAGE', w: se.scrollWidth, h: se.scrollHeight });
  return out;
}"""


def parse_sizes(arg):
    if not arg:
        return SIZES
    res = []
    for s in arg.split(","):
        s = s.strip()
        touch = s.endswith("t")
        s = s.rstrip("t")
        dpr = 1.0
        if "@" in s:
            s, d = s.split("@")
            dpr = float(d)
        w, h = (int(v) for v in s.split("x"))
        res.append((f"{w}x{h}" + (f"@{dpr:g}" if dpr != 1 else "") + ("-touch" if touch else ""), w, h, dpr, touch))
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--out", default="ui-sweep")
    ap.add_argument("--sizes", default="", help="e.g. 1091x570,896x463@1.25,390x844@3t (t = touch)")
    ap.add_argument("--wait", type=float, default=2.5, help="seconds after load before the first probe")
    ap.add_argument("--menu-wait", type=float, default=0.8)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    problems = 0
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader", "--mute-audio"],
                              ignore_default_args=["--hide-scrollbars"])
        try:
            for name, w, h, dpr, touch in parse_sizes(a.sizes):
                ctx = b.new_context(viewport={"width": w, "height": h}, device_scale_factor=dpr, is_mobile=touch, has_touch=touch)
                pg = ctx.new_page()
                errs = []
                pg.on("pageerror", lambda e: errs.append(str(e)))
                pg.goto(a.url)
                time.sleep(a.wait)
                menus = pg.evaluate("() => (window.__ui && window.__ui.menus) || []")
                for menu in [None] + list(menus):
                    if menu:
                        pg.evaluate("(m) => { try { window.__ui.close(); } catch (e) {} window.__ui.open(m); }", menu)
                        time.sleep(a.menu_wait)
                    found = pg.evaluate(PROBE)
                    where = f"{name} {menu or 'HUD'}"
                    bad = [f for f in found if f["kind"] != "BARS"]
                    problems += len(bad)
                    for f in found:
                        print(f"{'  ' if f['kind'] == 'BARS' else '! '}{where}: {f['kind']} {json.dumps({k: v for k, v in f.items() if k != 'kind'})}")
                    pg.screenshot(path=os.path.join(a.out, f"{name}-{menu or 'hud'}.png"))
                if menus:
                    pg.evaluate("() => { try { window.__ui.close(); } catch (e) {} }")
                if errs:
                    problems += 1
                    print(f"! {name}: page errors {errs[:2]}")
                ctx.close()
        finally:
            b.close()
    print(f"\n{problems} problem(s). Screenshots in {os.path.abspath(a.out)}")
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
