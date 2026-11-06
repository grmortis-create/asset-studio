# -*- coding: utf-8 -*-
"""The live link for what a game draws with HTML: menus, cards, HUDs and their animations.

The 3D side can answer "where is it, why can it not be seen, which line made it" (`find`, `objects`,
code hints). A card game is mostly DOM, and its bug reports sound like "the reward card flickers when
I press CLAIM". Answering that took an agent many round trips: find the file, guess the state, reach
the screen, screenshot at the wrong moment. Measured on KAPOW! on 2026-11-05: a full-page check had to
be written by hand each time, and a match "played" with no error behind the sign-in screen, because
nothing looked at what was really on screen.

Five answers, each one call:

  ui()       What is on screen right now, or where one thing is: why it cannot be seen, what covers
             it, which component rendered it, which CSS rule applies, and the lines of source.
  state()    The game's own stores and dev hooks, found without knowing their names.
  repro()    A bug as a list of steps with photos. Clicks are real and refuse a covered button, as a
             player's finger would be refused. Saved by name, run again after the fix; `expect` steps
             turn it into the proof that the fix worked.
  anims()    Every running CSS and Web animation, with its source lines. `moments()` freezes them and
             photographs exact times; `film` photographs real time around a trigger, for animation
             driven from JavaScript, which no pause can reach.
  try_css()  Try a style change on the running page, before and after, with no rebuild.

Nothing here changes the project. A try lives in the page until it reloads.
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

from . import code_hints
from . import live as L
from . import live_view as LV
from .live_scene import page

_V = 4
MAX_STEPS = 80
MAX_DEPTH = 3                 # a saved repro may run another (a sign-in, say); this stops a loop
STEP_WAIT_MS = 4000           # how long a click or a `see` waits for its target to be there
CSS_EXT = (".css", ".scss", ".sass", ".less", ".styl")
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$")

UI_JS = r"""
(() => {
  if (window.__ui && window.__ui.v === __V__) return true;
  const U = { v: __V__, frozen: [] };
  const short = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const clsOf = (e) => { const c = e.getAttribute && e.getAttribute('class'); return c ? c.split(/\s+/).filter(Boolean) : []; };

  /* A selector you can paste: an id ends the walk, a class that is unique ends it, else position. */
  const sel = (n) => {
    const parts = []; let cur = n, hops = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && hops++ < 6) {
      if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      const cs = clsOf(cur); let bit = cur.tagName.toLowerCase();
      if (cs.length) {
        bit += '.' + CSS.escape(cs[0]);
        try { if (document.querySelectorAll(bit).length === 1) { parts.unshift(bit); break; } } catch (e) {}
      }
      const p = cur.parentElement;
      if (p) { const same = [...p.children].filter((k) => k.tagName === cur.tagName); if (same.length > 1) bit += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')'; }
      parts.unshift(bit); cur = p;
    }
    return parts.join(' > ');
  };

  const ownText = (e) => { let t = ''; for (const k of e.childNodes) if (k.nodeType === 3) t += k.nodeValue; return t.trim(); };

  /* WHY a person cannot see this, in words. The answer an agent otherwise reaches by four screenshots. */
  const whyNot = (e) => {
    const why = []; const r = e.getBoundingClientRect(); let vis = true;
    const W = innerWidth, H = innerHeight;
    if (r.width < 1 || r.height < 1) { why.push('zero size (' + Math.round(r.width) + 'x' + Math.round(r.height) + ')'); vis = false; }
    let op = 1;
    for (let a = e; a && a.nodeType === 1; a = a.parentElement) {
      const c = getComputedStyle(a);
      if (c.display === 'none') { why.push('display:none on ' + sel(a)); vis = false; break; }
      if (a === e && c.visibility !== 'visible') { why.push('visibility:' + c.visibility); vis = false; }
      op *= parseFloat(c.opacity);
      if (parseFloat(c.opacity) === 0) { why.push('opacity:0 on ' + sel(a)); vis = false; }
      if (/matrix\(0, 0, 0, 0/.test(c.transform)) { why.push('scaled to nothing on ' + sel(a)); vis = false; }
      if (a !== e && c.overflow !== 'visible' && r.width >= 1) {
        const b = a.getBoundingClientRect();
        const ix = Math.min(r.right, b.right) - Math.max(r.left, b.left), iy = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
        if (ix <= 0 || iy <= 0) { why.push('cut off completely by the overflow of ' + sel(a)); vis = false; }
        else if (ix < r.width - 1 || iy < r.height - 1) why.push('partly cut off by the overflow of ' + sel(a));
      }
    }
    if (op > 0 && op < 0.15) why.push('nearly transparent (opacity ' + op.toFixed(2) + ')');
    if (r.right <= 0 || r.bottom <= 0 || r.left >= W || r.top >= H) { why.push('off screen at ' + Math.round(r.left) + ',' + Math.round(r.top)); vis = false; }
    else if (r.left < -1 || r.top < -1 || r.right > W + 1 || r.bottom > H + 1) why.push('partly off screen');
    if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== 'visible' && ownText(e)) why.push('text cut off: needs ' + e.scrollWidth + 'px, has ' + e.clientWidth + 'px');
    let covered = null;
    if (vis) {
      const cx = Math.max(0, Math.min(W - 1, r.left + r.width / 2)), cy = Math.max(0, Math.min(H - 1, r.top + r.height / 2));
      const top = document.elementFromPoint(cx, cy);
      if (top && top !== e && !e.contains(top) && !top.contains(e)) covered = sel(top);
      else if (top && top !== e && top.contains(e) && getComputedStyle(e).pointerEvents === 'none') why.push('pointer-events:none, so a click goes through it');
    }
    return { seen: vis, why, covered_by: covered, opacity: +op.toFixed(3) };
  };

  /* Which component rendered it. React keeps its tree on the DOM node; Vue and Svelte mark theirs. */
  const nameOfType = (t) => { if (!t) return ''; if (typeof t === 'function') return t.displayName || t.name || ''; if (typeof t === 'object') return t.displayName || nameOfType(t.type) || nameOfType(t.render) || ''; return ''; };
  const srcOfFiber = (f) => {
    const d = f._debugSource; if (d && d.fileName) return { file: d.fileName, line: d.lineNumber };
    const st = f._debugStack && f._debugStack.stack; if (!st) return null;
    for (const ln of String(st).split('\n')) { if (/node_modules|react-stack|react_jsx|react-dom/.test(ln)) continue; const m = /(https?:\/\/[^\s)]+?|\/[^\s):]+?\.[jt]sx?)(?:\?[^\s):]*)?:(\d+):\d+/.exec(ln); if (m) return { file: m[1].replace(/^https?:\/\/[^/]+/, ''), line: +m[2] }; }
    return null;
  };
  const comps = (e) => {
    const out = [];
    const fk = Object.keys(e).find((k) => k.startsWith('__reactFiber$'));
    if (fk) {
      for (let f = e[fk], n = 0; f && n < 60 && out.length < 6; f = f.return, n++) {
        if (typeof f.type === 'string' || !f.type) continue;
        const nm = nameOfType(f.type); if (!nm || /^(Provider|Consumer|Suspense|Fragment|StrictMode|Context)/.test(nm)) continue;
        if (out.length && out[out.length - 1].name === nm) continue;
        const row = { name: nm, via: 'react' }; const s = srcOfFiber(f); if (s) { row.file = s.file; row.line = s.line; } out.push(row);
      }
      return out;
    }
    let v = e.__vueParentComponent;
    if (!v) for (let a = e; a && !v; a = a.parentElement) v = a.__vueParentComponent;
    for (let n = 0; v && n < 6; v = v.parent, n++) { const t = v.type || {}; const nm = t.name || t.__name || (t.__file ? t.__file.split('/').pop().replace(/\.\w+$/, '') : ''); if (nm) out.push({ name: nm, via: 'vue', file: t.__file || undefined }); }
    if (out.length) return out;
    for (let a = e, n = 0; a && n < 8; a = a.parentElement, n++) { const m = a.__svelte_meta; if (m && m.loc) { out.push({ name: String(m.loc.file || '').split('/').pop().replace(/\.\w+$/, ''), via: 'svelte', file: m.loc.file, line: m.loc.line }); break; } }
    return out;
  };

  /* The rules that really match, last first, with the file vite says each came from. */
  const rulesOf = (e, limit) => {
    const hits = [];
    const scan = (list, file) => {
      for (const r of list) {
        if (r.selectorText) { try { if (e.matches(r.selectorText)) hits.push({ file, selector: short(r.selectorText, 90), css: short(r.style.cssText, 140) }); } catch (x) {} }
        else if (r.cssRules && (!r.media || matchMedia(r.media.mediaText).matches)) scan(r.cssRules, file);
      }
    };
    for (const s of document.styleSheets) {
      let list; try { list = s.cssRules; } catch (x) { continue; }
      const own = s.ownerNode; scan(list, (own && own.dataset && own.dataset.viteDevId) || s.href || 'inline');
    }
    return hits.slice(-limit).reverse();
  };

  const describe = (e, deep) => {
    const r = e.getBoundingClientRect(); const w = whyNot(e);
    const row = { selector: sel(e), tag: e.tagName.toLowerCase(), text: short(e.textContent, 70), classes: clsOf(e).slice(0, 6),
      box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], seen: w.seen };
    if (w.why.length) row.why = w.why;
    if (w.covered_by) row.covered_by = w.covered_by;
    if (w.opacity < 1) row.opacity = w.opacity;
    const c = comps(e); if (c.length) row.components = c;
    if (deep) { row.rules = rulesOf(e, 6);
      const an = e.getAnimations ? e.getAnimations() : []; if (an.length) row.animations = an.slice(0, 5).map(animRow); }
    return row;
  };

  const looksCss = (q) => /^[.#\[]|[>:]|^[a-z][a-z0-9]*\.[\w-]+/i.test(q) && !/\s{2}/.test(q);
  /* Text first, because that is how a person names a thing: "the CLAIM button". */
  const search = (q) => {
    q = String(q || '').trim(); if (!q) return [];
    let m;
    if ((m = /^css:(.*)$/s.exec(q))) { try { return [...document.querySelectorAll(m[1])].map((e) => ({ e, score: 100 })); } catch (x) { return []; } }
    const comp = (m = /^comp:(.*)$/s.exec(q)) ? m[1].toLowerCase() : '';
    const low = q.toLowerCase(); const out = [];
    if (!comp && looksCss(q)) { try { for (const e of document.querySelectorAll(q)) out.push({ e, score: 95 }); } catch (x) {} if (out.length) return out; }
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    for (let i = 0; i < all.length && i < 12000; i++) {
      const e = all[i]; if (e.tagName === 'SCRIPT' || e.tagName === 'STYLE') continue;
      if (comp) { const c = comps(e); if (c[0] && c[0].name.toLowerCase().includes(comp) && !(e.parentElement && (comps(e.parentElement)[0] || {}).name === c[0].name)) out.push({ e, score: 90 }); continue; }
      let s = 0; const own = ownText(e).toLowerCase();
      if (own === low) s = 100; else if (own && own.includes(low)) s = 70;
      if (!s) for (const a of ['aria-label', 'title', 'alt', 'placeholder', 'data-testid', 'name', 'id', 'value']) { const v = e.getAttribute(a); if (v && v.toLowerCase().includes(low)) { s = 55; break; } }
      if (!s && clsOf(e).some((c) => c.toLowerCase().includes(low))) s = 45;
      if (!s && [...e.attributes].some((a) => a.name.startsWith('data-') && a.value.toLowerCase().includes(low))) s = 30;
      if (s) out.push({ e, score: s });
    }
    return out;
  };
  const clickable = (e) => {
    for (let a = e, n = 0; a && n < 5; a = a.parentElement, n++) if (/^(BUTTON|A|INPUT|SELECT|TEXTAREA|LABEL|SUMMARY)$/.test(a.tagName) || a.getAttribute('role') === 'button' || getComputedStyle(a).cursor === 'pointer') return a;
    return null;
  };
  const ranked = (q) => {
    const hits = search(q);
    for (const h of hits) { const w = whyNot(h.e); h.w = w; h.vis = w.seen && !w.covered_by; }
    hits.sort((a, b) => (Number(b.vis) - Number(a.vis)) || (b.score - a.score));
    /* A parent and its child both hold the text: keep the one a person means, the innermost. */
    return hits.filter((h, i) => !hits.some((o, j) => j !== i && o.score >= h.score && o.e !== h.e && h.e.contains(o.e) && o.vis >= h.vis));
  };

  U.find = (q, limit, deep) => {
    const hits = ranked(q); const lim = Math.max(1, Math.min(40, limit || 8));
    const rows = hits.slice(0, lim).map((h, i) => describe(h.e, deep && i < 2));
    return { ok: true, total: hits.length, rows };
  };
  U.at = (x, y) => { const e = document.elementFromPoint(x, y); return e ? { ok: true, total: 1, rows: [describe(e, true)] } : { ok: true, total: 0, rows: [] }; };

  /* The screen, as a person reads it: what can be pressed, what is written big, what is on top. */
  U.map = (limit) => {
    const lim = Math.max(1, Math.min(120, limit || 40)); const press = []; const seen = new Set();
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    for (let i = 0; i < all.length && i < 12000 && press.length < lim; i++) {
      const e = all[i]; const isC = /^(BUTTON|A|INPUT|SELECT|TEXTAREA|SUMMARY)$/.test(e.tagName) || e.getAttribute('role') === 'button' || e.hasAttribute('onclick');
      if (!isC || seen.has(e)) continue; seen.add(e);
      const w = whyNot(e); if (!w.seen) continue;
      const r = e.getBoundingClientRect();
      const row = { text: short(e.textContent || e.getAttribute('aria-label') || e.getAttribute('title') || e.value, 46), selector: sel(e), box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] };
      if (e.disabled) row.disabled = true; if (w.covered_by) row.covered_by = w.covered_by; press.push(row);
    }
    const cx = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    return { ok: true, url: location.href, title: document.title, size: [innerWidth, innerHeight], elements: all.length, canvases: document.getElementsByTagName('canvas').length,
      centre: cx ? sel(cx) : '', focus: document.activeElement && document.activeElement !== document.body ? sel(document.activeElement) : '',
      running_animations: document.getAnimations ? document.getAnimations().length : 0, can_press: press };
  };

  /* The game's own handles: anything on window the page added, that holds a store or looks like a dev hook. */
  const own = () => {
    const f = document.createElement('iframe'); f.style.display = 'none'; document.documentElement.appendChild(f);
    const base = new Set(Object.getOwnPropertyNames(f.contentWindow)); f.remove();
    return Object.getOwnPropertyNames(window).filter((k) => !base.has(k) && !k.startsWith('__live') && !k.startsWith('__ui') && !k.startsWith('__scene') && !k.startsWith('__THREE') && !k.startsWith('__vite') && !k.startsWith('webpack') && k !== '$RefreshReg$' && k !== '$RefreshSig$');
  };
  const isStore = (v) => { try { return !!v && typeof v.getState === 'function'; } catch (x) { return false; } };
  const scalars = (o) => { const out = {}; let n = 0; for (const k of Object.keys(o)) { let v; try { v = o[k]; } catch (x) { continue; } if (['string', 'number', 'boolean'].includes(typeof v) && n++ < 24) out[k] = typeof v === 'string' ? short(v, 40) : v; else if (v && typeof v === 'object' && typeof v.t === 'string' && n++ < 24) out[k + '.t'] = v.t; } return out; };
  U.state = () => {
    const stores = [], hooks = [];
    for (const k of own().slice(0, 300)) {
      let v; try { v = window[k]; } catch (x) { continue; }
      if (v == null || (typeof v !== 'object' && typeof v !== 'function') || v === window || v.nodeType) continue;
      if (isStore(v)) { const s = v.getState(); stores.push({ path: k, keys: Object.keys(s).length, values: scalars(s), actions: Object.keys(s).filter((x) => typeof s[x] === 'function').slice(0, 60) }); continue; }
      let keys = []; try { keys = Object.keys(v); } catch (x) {}
      let any = false;
      for (const c of keys.slice(0, 40)) { let x; try { x = v[c]; } catch (y) { continue; } if (isStore(x)) { any = true; const s = x.getState(); stores.push({ path: k + '.' + c, keys: Object.keys(s).length, values: scalars(s), actions: Object.keys(s).filter((a) => typeof s[a] === 'function').slice(0, 60) }); } }
      if (any || k.startsWith('__') || /debug|dev|game|store/i.test(k)) hooks.push({ path: k, keys: keys.slice(0, 30) });
    }
    return { ok: true, stores, hooks: hooks.slice(0, 12) };
  };

  /* ---- animations ---- */
  const animTarget = (a) => a.effect && a.effect.target;
  /* getKeyframes() leaves out registered custom properties, which is how a game keeps text sharp.
     The @keyframes rule itself names them. */
  const ruleProps = (name) => {
    const found = new Set();
    const scan = (list) => { for (const r of list) { if (r.type === 7 && r.name === name) { for (const k of r.cssRules) for (const p of k.style) found.add(p); } else if (r.cssRules && r.type !== 7) scan(r.cssRules); } };
    for (const s of document.styleSheets) { try { scan(s.cssRules); } catch (x) {} }
    return [...found];
  };
  const animRow = (a) => {
    const t = a.effect ? a.effect.getComputedTiming() : {}; const tg = animTarget(a);
    let props = []; try { props = [...new Set(a.effect.getKeyframes().flatMap((k) => Object.keys(k)))].filter((k) => !['offset', 'computedOffset', 'easing', 'composite'].includes(k)); } catch (x) {}
    const name = a.animationName || a.transitionProperty || a.id || '';
    if (!props.length && a.animationName) props = ruleProps(a.animationName);
    return { kind: a.constructor.name.replace('Animation', '').replace('Transition', 'transition') || 'web', name, target: tg ? sel(tg) : '', text: tg ? short(tg.textContent, 30) : '', state: a.playState,
      duration: Math.round(+t.duration || 0), delay: Math.round(t.delay || 0), iterations: t.iterations === Infinity ? 'endless' : t.iterations, now: Math.round(a.currentTime || 0), easing: t.easing || '', props: props.slice(0, 8) };
  };
  const animsOf = (q) => {
    const all = document.getAnimations ? document.getAnimations() : [];
    if (!q) return all;
    const low = String(q).toLowerCase(); const set = search(q).map((h) => h.e);
    return all.filter((a) => { const tg = animTarget(a); const nm = String(a.animationName || a.transitionProperty || a.id || '').toLowerCase(); return nm.includes(low) || (tg && set.some((e) => e === tg || e.contains(tg) || tg.contains(e))); });
  };
  U.anims = (q, limit) => { const all = animsOf(q); return { ok: true, total: all.length, rows: all.slice(0, Math.max(1, Math.min(60, limit || 30))).map(animRow) }; };
  U.freeze = (q) => {
    U.thaw();
    U.frozen = animsOf(q).map((a) => ({ a, t: a.currentTime, st: a.playState }));
    for (const f of U.frozen) { try { f.a.pause(); } catch (x) {} }
    let longest = 0; for (const f of U.frozen) { const t = f.a.effect ? f.a.effect.getComputedTiming() : {}; const one = (+t.delay || 0) + (+t.duration || 0); if (one > longest) longest = one; }
    return { count: U.frozen.length, longest: Math.round(longest), rows: U.frozen.slice(0, 12).map((f) => animRow(f.a)) };
  };
  U.seek = (ms) => { for (const f of U.frozen) { try { f.a.currentTime = ms; } catch (x) {} } return new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => res(true)))); };
  U.thaw = () => { for (const f of U.frozen || []) { try { f.a.currentTime = f.t; if (f.st === 'running') f.a.play(); } catch (x) {} } U.frozen = []; return true; };

  /* ---- what a step needs ---- */
  /* The point a finger would land on, and whether the thing is really there to be pressed. */
  U.locate = (q, nth) => {
    const hits = ranked(q); const h = hits[nth || 0];
    if (!h) {
      const near = []; const low = String(q).toLowerCase().slice(0, 4);
      for (const b of U.map(60).can_press) if (b.text && b.text.toLowerCase().includes(low)) near.push(b.text);
      return { ok: false, found: false, like: near.slice(0, 5), can_press: U.map(25).can_press.map((b) => b.text).filter(Boolean).slice(0, 25) };
    }
    const tgt = clickable(h.e) || h.e; const r = tgt.getBoundingClientRect(); const w = whyNot(tgt);
    return { ok: w.seen && !w.covered_by && !tgt.disabled, found: true, selector: sel(tgt), text: short(tgt.textContent, 40), x: r.left + r.width / 2, y: r.top + r.height / 2,
      box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], why: w.why, covered_by: w.covered_by, disabled: !!tgt.disabled, seen: w.seen };
  };
  U.visible = (q) => { const h = ranked(q)[0]; return !!(h && h.w.seen); };
  window.__ui = U;
  return true;
})()
""".replace("__V__", str(_V))


async def ready(live) -> None:
    await live.raw(UI_JS)


def _out_dir(project: str) -> Path:
    d = L._LIVE_DIR / L._slug(project) / "ui"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _repro_dir(project: str) -> Path:
    d = L._LIVE_DIR / L._slug(project) / "repro"
    d.mkdir(parents=True, exist_ok=True)
    return d


# ------------------------------------------------------------------------------- source lookups
_CSS_CACHE: dict = {}


def _css_index(project: str) -> list:
    """[(relative path, text)] of the stylesheets. code_hints indexes code; a class lives in both."""
    key = str(project)
    hit = _CSS_CACHE.get(key)
    if hit and time.time() - hit[0] < 2.0:
        return hit[1]
    out, root, n = [], str(project), 0
    for folder, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if not code_hints._skip(d)]
        for f in files:
            if not f.lower().endswith(CSS_EXT):
                continue
            n += 1
            if n > 800:
                break
            p = os.path.join(folder, f)
            try:
                if os.path.getsize(p) > 1_500_000:
                    continue
                with open(p, encoding="utf-8", errors="replace") as fh:
                    text = fh.read()
            except OSError:
                continue
            # A build's copy: one enormous line, and not the file to change.
            if len(text) > 4000 and len(text) / (text.count("\n") + 1) > 400:
                continue
            out.append((os.path.relpath(p, root).replace("\\", "/"), text))
    _CSS_CACHE[key] = (time.time(), out)
    return out


def css_lines(project: str, needle: str, limit: int = 3, keyframes: bool = False) -> list:
    """`file:line: source` where a class is styled, or where @keyframes of that name is written."""
    pat = (re.compile(r"@(?:-\w+-)?keyframes\s+" + re.escape(needle) + r"(?![\w-])") if keyframes
           else re.compile(r"\." + re.escape(needle) + r"(?![\w-])"))
    out: list = []
    for rel, text in _css_index(project):
        for m in pat.finditer(text):
            line = text.count("\n", 0, m.start()) + 1
            start = text.rfind("\n", 0, m.start()) + 1
            end = text.find("\n", m.end())
            src = text[start:end if end >= 0 else None].strip()
            out.append("%s:%d: %s" % (rel, line, src[:120]))
            if len(out) >= limit:
                return out
    return out


def _code_for_row(project: str, row: dict, prefer: str) -> None:
    """Which lines to open. Component first: it is where the element is written."""
    code: dict = {}
    names = [c.get("name") for c in (row.get("components") or []) if c.get("name")][:2]
    if names:
        try:
            got = code_hints.hints_for(project, names, 2, prefer=prefer)
        except Exception:                                    # noqa: BLE001
            got = {}
        comp = [h for n in names for h in got.get(n, [])][:3]
        if comp:
            code["component"] = comp
    classes = [c for c in (row.get("classes") or []) if len(c) > 2][:3]
    if classes:
        try:
            got = code_hints.hints_for(project, classes, 1, prefer=prefer)
        except Exception:                                    # noqa: BLE001
            got = {}
        written = [h for c in classes for h in got.get(c, [])][:2]
        if written:
            code["class_used"] = written
        styled = [h for c in classes for h in css_lines(project, c, 2)][:3]
        if styled:
            code["class_styled"] = styled
    text = str(row.get("text") or "").strip()
    if 3 <= len(text) <= 60:
        said = code_hints.literal(project, text, 2)
        if said:
            code["text_written"] = said
    if code:
        row["code"] = code


def _rel_rule_files(project: str, row: dict) -> None:
    root = str(Path(project).resolve()).replace("\\", "/").lower()
    for r in row.get("rules") or []:
        f = str(r.get("file") or "").replace("\\", "/")
        if f.lower().startswith(root):
            r["file"] = f[len(root):].lstrip("/")


# ------------------------------------------------------------------------------------ the tools
def _call(project: str, fn):
    """One short-lived session on the project's tab, with the UI script in place."""
    bad = L._guard(project)
    if bad:
        return bad
    e = L._entry(project)
    if not e.get("url"):
        return {"ok": False, "error": "no game is open for this project: POST /api/live/open first"}

    async def go():
        ws, live = await L._session(e)
        try:
            await ready(live)
            return await fn(live, e)
        finally:
            await ws.close()

    try:
        return L._run(go)
    except Exception as ex:                                  # noqa: BLE001
        return {"ok": False, "error": str(ex).strip()[:600]}


def ui(project: str, q: str = "", limit: int = 8, code: bool = True, at: str = "") -> dict:
    """With no `q`: the screen as a person reads it. With `q` (text, a class, a selector, `css:...`,
    `comp:Name`): where that thing is, why it cannot be seen, what covers it, and which lines made it."""
    q, at = str(q or "").strip(), str(at or "").strip()

    async def fn(live, e):
        if at:
            x, y = [float(v) for v in at.split(",")[:2]]
            return await page(live, "__ui.at(%f,%f)" % (x, y)), e
        if not q:
            return await page(live, "__ui.map(%d)" % max(limit, 40)), e
        return await page(live, "__ui.find(%s,%d,true)" % (json.dumps(q), int(limit))), e

    got = _call(project, fn)
    if isinstance(got, dict):
        return got
    res, e = got
    if q or at:
        prefer = L._serving_root(project, str(e.get("url") or ""))
        for i, row in enumerate(res.get("rows") or []):
            _rel_rule_files(project, row)
            if code and i < 3:
                _code_for_row(project, row, prefer)
        if q and not res.get("rows"):
            res["note"] = "nothing on this page matches. GET /api/live/ui with no q lists what is on screen."
    return res


def state(project: str, read: str = "") -> dict:
    """The game's stores and dev hooks, with no need to know their names; `read` returns one value."""
    async def fn(live, e):
        if read:
            return {"ok": True, "path": read, "value": await live.ask(str(read))}
        return await page(live, "__ui.state()")

    return _call(project, fn)


def anims(project: str, q: str = "", limit: int = 30, code: bool = True) -> dict:
    """Every running CSS and Web animation, or those on one thing. Those driven from JavaScript are not
    listed by the browser: for those, a `film` step shows the motion."""
    async def fn(live, e):
        return await page(live, "__ui.anims(%s,%d)" % (json.dumps(str(q or "")), int(limit)))

    res = _call(project, fn)
    if code and isinstance(res, dict) and res.get("rows"):
        seen: dict = {}
        for r in res["rows"]:
            nm = str(r.get("name") or "")
            if nm and r.get("kind") == "CSS":
                if nm not in seen:
                    seen[nm] = css_lines(project, nm, 2, keyframes=True)
                if seen[nm]:
                    r["code"] = seen[nm]
    if isinstance(res, dict) and res.get("ok") and not res.get("rows"):
        res["note"] = ("no CSS or Web animation is running now. One that ends fast is over by the time you "
                       "ask: use a `film` step with its trigger. Motion driven from JavaScript is never listed.")
    return res


def _im(data: bytes):
    from PIL import Image
    return Image.open(io.BytesIO(data)).convert("RGB")


async def _png(live, q: str = "", pad: int = 10, fmt: str = "jpeg", zoom: float = 1.0) -> bytes:
    params: dict = {"format": fmt}
    if fmt == "jpeg":
        params["quality"] = 88
    if q:
        box = await page(live, "__ui.locate(%s,0)" % json.dumps(q))
        if box and box.get("box") and box["box"][2] > 0 and box["box"][3] > 0:
            x, y, w, h = box["box"]
            params["clip"] = {"x": max(0, x - pad), "y": max(0, y - pad), "width": w + 2 * pad,
                              "height": h + 2 * pad, "scale": max(1.0, min(4.0, float(zoom or 1.0)))}
    got = await live.call("Page.captureScreenshot", params)
    return base64.b64decode(got.get("data") or "")


def moments(project: str, q: str = "", times: Optional[list] = None, frames: int = 8, crop: str = "") -> dict:
    """Freeze the running CSS and Web animations and photograph them at exact times. The animation is
    put back as it was. A pause cannot reach motion driven from JavaScript: a `film` step can."""
    frames = max(2, min(16, int(frames or 8)))

    async def fn(live, e):
        info = await page(live, "__ui.freeze(%s)" % json.dumps(str(q or "")))
        if not info or not info.get("count"):
            return {"ok": False, "error": "no CSS or Web animation matches that right now. If it ends fast, "
                                          "use a `film` step with its trigger.", "frozen": 0}
        want = [float(t) for t in times] if times else [info["longest"] * i / (frames - 1) for i in range(frames)]
        want = want[:16]
        caps = []
        try:
            for t in want:
                await page(live, "__ui.seek(%f)" % t)
                caps.append((t, await _png(live, crop)))
        finally:
            await live.raw("__ui.thaw()")
        return {"ok": True, "info": info, "caps": caps}

    got = _call(project, fn)
    if not got.get("ok"):
        return got
    d, stamp = _out_dir(project), int(time.time() * 1000)
    imgs, paths, labels = [], [], []
    for i, (t, data) in enumerate(got["caps"]):
        p = d / ("moment-%d-%02d.jpg" % (stamp, i))
        p.write_bytes(data)
        paths.append(str(p))
        imgs.append(_im(data))
        labels.append("t=%d ms" % round(t))
    sheet = LV.compose_grid(imgs, labels, "%d animation(s) frozen: %s" % (
        got["info"]["count"], q or "everything on screen"))
    sp = d / ("moments-%d.jpg" % stamp)
    sheet.save(sp, quality=90)
    return {"ok": True, "sheet": str(sp), "frames": paths, "times": [round(t) for t, _ in got["caps"]],
            "animations": got["info"]["rows"], "frozen": got["info"]["count"]}


def try_css(project: str, css: str = "", q: str = "", clear: bool = False) -> dict:
    """Put a style on the running page, before and after in one picture. No rebuild; gone on reload."""
    async def fn(live, e):
        if clear:
            await live.raw("document.getElementById('__studio_try')?.remove()")
            return {"ok": True, "cleared": True}
        before = await _png(live, q)
        await live.raw("(()=>{let s=document.getElementById('__studio_try');if(!s){s=document.createElement('style');"
                       "s.id='__studio_try';document.head.appendChild(s);}s.textContent+=%s;})()" % json.dumps(str(css) + "\n"))
        await asyncio.sleep(0.12)
        after = await _png(live, q)
        return {"ok": True, "caps": (before, after)}

    got = _call(project, fn)
    if not got.get("ok") or got.get("cleared"):
        return got
    a, b = _im(got["caps"][0]), _im(got["caps"][1])
    d, stamp = _out_dir(project), int(time.time() * 1000)
    pct, box = LV.motion(a, b)
    sheet = LV.compose_grid([a, b], ["before", "after, %.1f%% of the picture changed" % pct], "try: %s" % str(css)[:90])
    sp = d / ("try-%d.jpg" % stamp)
    sheet.save(sp, quality=90)
    ans = {"ok": True, "sheet": str(sp), "changed_pct": round(pct, 1), "note": "only in this page, until it reloads. Put the rule in the file once it is right."}
    if pct < 0.01:
        ans["warning"] = "the picture did not change: the rule may not match, or a stronger rule wins. GET /api/live/ui?q=... lists the rules that apply."
    return ans


# ---------------------------------------------------------------------------- steps: replicate
def saved(project: str) -> list:
    out = []
    for f in sorted(_repro_dir(project).glob("*.json")):
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
            out.append({"name": f.stem, "steps": len(d.get("steps") or []), "note": d.get("note", ""), "updated": int(f.stat().st_mtime)})
        except (OSError, ValueError):
            continue
    return out


def _load(project: str, name: str) -> Optional[dict]:
    if not _NAME.match(str(name or "")):
        return None
    f = _repro_dir(project) / (str(name) + ".json")
    try:
        return json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _expand(project: str, steps: list, depth: int = 0) -> tuple[list, str]:
    """`{"run":"sign-in"}` becomes that repro's steps, so a shared start is written once."""
    out: list = []
    for st in steps or []:
        if not isinstance(st, dict):
            return [], "a step is an object, got %r" % (st,)
        if "run" in st:
            if depth >= MAX_DEPTH:
                return [], "repros run each other too deep: %s" % st["run"]
            d = _load(project, st["run"])
            if d is None:
                return [], "no saved repro called %r. Saved: %s" % (st["run"], [x["name"] for x in saved(project)])
            sub, err = _expand(project, d.get("steps") or [], depth + 1)
            if err:
                return [], err
            out.extend(sub)
        else:
            out.append(st)
    return out[:MAX_STEPS + 1], ""


async def _mouse(live, kind: str, x: float, y: float, button: str = "left", clicks: int = 1) -> None:
    await live.call("Input.dispatchMouseEvent", {"type": kind, "x": x, "y": y, "button": button, "clickCount": clicks,
                                                 "buttons": 1 if kind == "mousePressed" else 0})


async def _press(live, x: float, y: float, clicks: int = 1, button: str = "left") -> None:
    await live.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y, "button": "none"})
    for n in range(1, clicks + 1):
        await _mouse(live, "mousePressed", x, y, button, n)
        await asyncio.sleep(0.03)
        await _mouse(live, "mouseReleased", x, y, button, n)


_KEYS = {"enter": ("Enter", "Enter", 13), "escape": ("Escape", "Escape", 27), "esc": ("Escape", "Escape", 27), "space": (" ", "Space", 32),
         " ": (" ", "Space", 32), "tab": ("Tab", "Tab", 9), "backspace": ("Backspace", "Backspace", 8), "delete": ("Delete", "Delete", 46),
         "arrowup": ("ArrowUp", "ArrowUp", 38), "arrowdown": ("ArrowDown", "ArrowDown", 40), "arrowleft": ("ArrowLeft", "ArrowLeft", 37), "arrowright": ("ArrowRight", "ArrowRight", 39)}


async def _key(live, key: str) -> None:
    k = str(key)
    name, code, vk = _KEYS.get(k.lower(), (k, ("Key" + k.upper()) if len(k) == 1 and k.isalpha() else k, ord(k.upper()) if len(k) == 1 else 0))
    base = {"key": name, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk}
    down = dict(base, type="keyDown")
    if len(name) == 1:
        down["text"] = name
    await live.call("Input.dispatchKeyEvent", down)
    await live.call("Input.dispatchKeyEvent", dict(base, type="keyUp"))


async def _reload(live, e: dict, url: str = "") -> None:
    """A fresh document, with the instrumentation in it from its first line."""
    if url:
        await live.call("Page.addScriptToEvaluateOnNewDocument", {"source": L.SHIM})
        await live.raw("window.__studioOldDoc = 1", wait=False)
        await live.call("Page.navigate", {"url": url})
        end = time.time() + 20
        while time.time() < end:
            await asyncio.sleep(0.15)
            try:
                if await live.raw("window.__studioOldDoc ? 'old' : document.readyState") == "complete":
                    break
            except Exception:                                # noqa: BLE001
                continue
        e["url"], e["bridged"] = url, False
    else:
        await L._reload_tab(live, e)
    await ready(live)


async def _poll(fn, timeout_ms: float, every: float = 0.08):
    """fn() until it answers truthy, or the time is up. A UI step waits, as a player does."""
    end = time.time() + timeout_ms / 1000.0
    last = None
    while True:
        try:
            last = await fn()
        except Exception as ex:                              # noqa: BLE001
            last = {"error": str(ex)[:200]} if "is not defined" not in str(ex) else None
        if last and (last.get("ok") if isinstance(last, dict) else True):
            return last, True
        if time.time() >= end:
            return last, False
        await asyncio.sleep(every)


async def _target(live, what, nth: int, timeout_ms: float, force: bool) -> tuple[Optional[dict], str]:
    if isinstance(what, (list, tuple)) and len(what) >= 2:
        return {"x": float(what[0]), "y": float(what[1]), "ok": True}, ""
    got, ok = await _poll(lambda: page(live, "__ui.locate(%s,%d)" % (json.dumps(str(what)), nth)), timeout_ms)
    got = got or {}
    if ok or (force and got.get("found")):
        return got, ""
    if got.get("error"):
        return None, str(got["error"])
    if not got.get("found"):
        return None, "%r is not on screen. Can press: %s" % (what, got.get("can_press"))
    bits = []
    if got.get("covered_by"):
        bits.append("covered by %s, so a real click would hit that instead" % got["covered_by"])
    if got.get("disabled"):
        bits.append("disabled")
    if got.get("why"):
        bits.append("; ".join(got["why"]))
    return None, "%r is there but cannot be pressed: %s" % (what, "; ".join(bits) or "not visible")


def _errs(records) -> list:
    return [r for r in (records or []) if isinstance(r, dict) and r.get("kind") in ("error", "promise", "resource", "net")]


async def _film(project, e, live, st: dict, shots: list, d: Path, stamp: int, idx: int) -> dict:
    """Real time around a trigger: frames start, then the trigger runs on a second connection, because
    one CDP socket answers one call at a time and a click must not hold up the camera."""
    spec = st["film"] if isinstance(st["film"], dict) else {}
    seconds = max(0.2, min(15.0, float(spec.get("seconds") or st.get("seconds") or 2.0)))
    frames = max(2, min(16, int(spec.get("frames") or st.get("frames") or 8)))
    crop = str(spec.get("crop") or st.get("crop") or "")
    then = spec.get("then") or st.get("then") or []
    if isinstance(then, dict):
        then = [then]
    label = str(spec.get("label") or st.get("label") or "film")
    vp = await live.raw("[innerWidth,innerHeight,devicePixelRatio||1]") or [1280, 720, 1]
    scale = min(1.0, 720.0 / max(1.0, float(vp[0]) * float(vp[2])))
    params: dict = {"format": "jpeg", "quality": 82, "optimizeForSpeed": True}
    if crop:
        box = await page(live, "__ui.locate(%s,0)" % json.dumps(crop))
        if box and box.get("box") and box["box"][2] > 0:
            x, y, w, h = box["box"]
            pad = max(40, int(max(w, h) * 0.3))
            params["clip"] = {"x": max(0, x - pad), "y": max(0, y - pad), "width": w + 2 * pad, "height": h + 2 * pad, "scale": 1}
    else:
        params["clip"] = {"x": 0, "y": 0, "width": float(vp[0]), "height": float(vp[1]), "scale": scale}
    caps: list = []
    trig: dict = {"steps": []}
    # The first capture of a heavy page took 0.5 s, so the trigger went in before any frame: there
    # was no "before". It is taken first, and the clock starts after it.
    warm = await live.call("Page.captureScreenshot", params)
    t0 = time.monotonic()
    caps.append((0.0, base64.b64decode(warm.get("data") or "")))
    times_want = [seconds * i / (frames - 1) for i in range(1, frames)]

    async def shoot():
        for t in times_want:
            wait = t0 + t - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            got = await live.call("Page.captureScreenshot", params)
            caps.append((time.monotonic() - t0, base64.b64decode(got.get("data") or "")))

    async def fire():
        if not then:
            return
        ws2, live2 = await L._session(e)
        try:
            await ready(live2)
            await asyncio.sleep(max(0.0, float(spec.get("at_ms") or st.get("at_ms") or 100) / 1000.0))
            trig["at"] = time.monotonic() - t0
            for sub in then:
                trig["steps"].append(await _one(project, e, live2, sub, shots, d, stamp, idx))
            trig["done"] = time.monotonic() - t0
        finally:
            await ws2.close()

    await asyncio.gather(shoot(), fire())
    imgs = [_im(c[1]) for c in caps]
    labels, changes = [], [0.0]
    mboxes: list = [None]
    for i in range(1, len(imgs)):
        pct, mb = LV.motion(imgs[i - 1], imgs[i])
        changes.append(pct)
        mboxes.append(mb)
    mark = -1
    if trig.get("at") is not None:
        after = [i for i, c in enumerate(caps) if c[0] >= trig["at"]]
        mark = after[0] if after else len(caps) - 1
    for i, c in enumerate(caps):
        labels.append("t=%.2f s%s%s" % (c[0], " · %.1f%%" % changes[i] if i else "", " · trigger" if i == mark else ""))
    sheet = LV.compose_grid(imgs, labels, "%s: %.1f s, %d frames. Magenta: changed since the frame before" % (label, seconds, len(imgs)), None, mboxes, mark)
    sp = d / ("film-%d-%02d.jpg" % (stamp, idx))
    sheet.save(sp, quality=90)
    still = sum(1 for c in changes[1:] if c < 0.02)
    ans = {"ok": all(s.get("ok", True) for s in trig["steps"]), "did": "film", "sheet": str(sp), "changes": [round(c, 1) for c in changes], "times": [round(c[0], 2) for c in caps]}
    if trig["steps"]:
        ans["trigger"] = trig["steps"]
    if still == len(changes) - 1:
        ans["finding"] = "nothing moved in these frames"
    elif max(changes) > 25 and sum(1 for c in changes[1:] if c > 25) == 1:
        ans["finding"] = "one big jump and little else: this may be a cut, not an animation"
    gaps = [b[0] - a[0] for a, b in zip(caps, caps[1:])]
    if gaps and max(gaps) > 0.25:
        ans["note"] = ("frames came %d ms apart at worst on this page, so a short animation falls between them. "
                       "For CSS and Web animations, /api/live/moments gives exact times." % int(max(gaps) * 1000))
    return ans


async def _one(project: str, e: dict, live, st: dict, shots: list, d: Path, stamp: int, idx: int) -> dict:
    """One step. The answer always says what it did; `ok: false` stops the run."""
    wait = float(st.get("timeout") or STEP_WAIT_MS)
    force = bool(st.get("force"))
    nth = int(st.get("nth") or 0)
    for word, n in (("click", 1), ("double", 2)):
        if word in st:
            t, err = await _target(live, st[word], nth, wait, force)
            if err:
                return {"ok": False, "did": word, "error": err}
            await _press(live, t["x"], t["y"], n, str(st.get("button") or "left"))
            return {"ok": True, "did": word, "on": t.get("text") or t.get("selector") or [t["x"], t["y"]]}
    if "hover" in st:
        t, err = await _target(live, st["hover"], nth, wait, True)
        if err:
            return {"ok": False, "did": "hover", "error": err}
        await live.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": t["x"], "y": t["y"], "button": "none"})
        return {"ok": True, "did": "hover", "on": t.get("text") or t.get("selector")}
    if "drag" in st:
        a, err = await _target(live, st["drag"], nth, wait, force)
        if err:
            return {"ok": False, "did": "drag", "error": err}
        b, err = await _target(live, st.get("to"), 0, wait, True)
        if err:
            return {"ok": False, "did": "drag", "error": "to: " + err}
        await live.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": a["x"], "y": a["y"], "button": "none"})
        await _mouse(live, "mousePressed", a["x"], a["y"])
        for i in range(1, 9):
            x, y = a["x"] + (b["x"] - a["x"]) * i / 8, a["y"] + (b["y"] - a["y"]) * i / 8
            await live.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y, "button": "left", "buttons": 1})
            await asyncio.sleep(0.02)
        await _mouse(live, "mouseReleased", b["x"], b["y"])
        return {"ok": True, "did": "drag"}
    if "key" in st:
        await _key(live, st["key"])
        return {"ok": True, "did": "key", "key": st["key"]}
    if "type" in st:
        if st.get("into"):
            t, err = await _target(live, st["into"], 0, wait, force)
            if err:
                return {"ok": False, "did": "type", "error": err}
            await _press(live, t["x"], t["y"])
        await live.call("Input.insertText", {"text": str(st["type"])})
        return {"ok": True, "did": "type"}
    if "wait" in st:
        await asyncio.sleep(max(0.0, min(30.0, float(st["wait"]) / 1000.0)))
        return {"ok": True, "did": "wait", "ms": st["wait"]}
    if "settle" in st:
        limit = float(st["settle"] or 3000)
        js = ("!document.getAnimations().some(a=>{if(a.playState!=='running')return false;"
              "const t=a.effect&&a.effect.getComputedTiming();return t&&isFinite(t.endTime)})")
        _got, calm = await _poll(lambda: live.raw(js), limit)
        return {"ok": True, "did": "settle", "calm": bool(calm)}
    if "until" in st:
        js = "!!(%s)" % st["until"]
        got, ok = await _poll(lambda: live.raw(js), float(st.get("timeout") or 15000))
        return {"ok": bool(ok), "did": "until", "js": str(st["until"])[:120], **({} if ok else {"error": "still false after %d ms" % float(st.get("timeout") or 15000)})}
    for word, want in (("see", True), ("gone", False)):
        if word in st:
            js = "__ui.visible(%s)" % json.dumps(str(st[word]))

            async def check(js=js, want=want):
                return (await live.raw(js)) is want
            got, ok = await _poll(check, float(st.get("timeout") or STEP_WAIT_MS * 2))
            ans: dict = {"ok": bool(ok), "did": word, "q": st[word]}
            if not ok:
                ans["error"] = ("%r did not appear" % st[word]) if want else ("%r is still on screen" % st[word])
                if want:
                    ans["on_screen_now"] = (await page(live, "__ui.map(25)") or {}).get("can_press")
            return ans
    if "eval" in st:
        got = await live.ask(str(st["eval"]))
        return {"ok": True, "did": "eval", "value": got}
    if "expect" in st:
        js = str(st["expect"])
        passed = bool(await live.raw("!!(%s)" % js))
        ans = {"ok": passed, "did": "expect", "js": js[:160], "passed": passed}
        if not passed:
            ans["error"] = str(st.get("says") or "expected true: %s" % js[:160])
            if st.get("show"):
                ans["value"] = await live.ask(str(st["show"]))
        return ans
    if "reload" in st:
        await _reload(live, e)
        return {"ok": True, "did": "reload"}
    if "open" in st:
        await _reload(live, e, str(st["open"]))
        return {"ok": True, "did": "open", "url": st["open"]}
    if "css" in st:
        await live.raw("(()=>{let s=document.getElementById('__studio_try');if(!s){s=document.createElement('style');"
                       "s.id='__studio_try';document.head.appendChild(s);}s.textContent+=%s;})()" % json.dumps(str(st["css"]) + "\n"))
        return {"ok": True, "did": "css"}
    if "anims" in st:
        return {"ok": True, "did": "anims", **(await page(live, "__ui.anims(%s,20)" % json.dumps(str(st["anims"] or ""))))}
    if "shot" in st:
        label = str(st["shot"] or "shot")
        crop = str(st.get("crop") or "")
        if crop:
            box = await page(live, "__ui.locate(%s,0)" % json.dumps(crop))
            if not (box and box.get("box") and box["box"][2] > 0 and box["box"][3] > 0):
                return {"ok": False, "did": "shot", "label": label, "error": "nothing to crop: %r is not on the screen" % crop}
        data = await _png(live, crop, zoom=float(st.get("zoom") or 1.0))
        p = d / ("shot-%d-%02d.jpg" % (stamp, idx))
        p.write_bytes(data)
        shots.append((label, data))
        return {"ok": True, "did": "shot", "label": label, "path": str(p)}
    if "film" in st:
        return await _film(project, e, live, st, shots, d, stamp, idx)
    if "ui" in st:
        return {"ok": True, "did": "ui", **(await page(live, "__ui.find(%s,3,false)" % json.dumps(str(st["ui"]))))}
    if "note" in st:
        return {"ok": True, "did": "note", "note": st["note"]}
    return {"ok": False, "did": "?", "error": "unknown step %s. Words: click double hover drag key type wait settle until see gone eval expect "
                                              "reload open css anims shot film ui run note" % sorted(st.keys())}


def repro(project: str, steps: Optional[list] = None, run: str = "", save: str = "", note: str = "", fresh: bool = True,
          keep_going: bool = False, ignore: Optional[list] = None, sheet: bool = True) -> dict:
    """A bug as steps with photos. New console errors are read after every step, an error stops the
    run unless keep_going, and a photo is taken at the failure. `save` keeps it under a name; `run`
    plays it again. With `expect` steps, the same run is the proof that a fix worked."""
    bad = L._guard(project)
    if bad:
        return bad
    e = L._entry(project)
    if not e.get("url"):
        return {"ok": False, "error": "no game is open for this project: POST /api/live/open first"}
    if run:
        d = _load(project, run)
        if d is None:
            return {"ok": False, "error": "no saved repro called %r" % run, "saved": saved(project)}
        steps = d.get("steps") or []
    plan, err = _expand(project, list(steps or []))
    if err:
        return {"ok": False, "error": err}
    if not plan:
        return {"ok": False, "error": "no steps", "saved": saved(project)}
    if len(plan) > MAX_STEPS:
        return {"ok": False, "error": "at most %d steps" % MAX_STEPS}
    noise = [str(x) for x in (ignore or [])]
    outdir, stamp = _out_dir(project), int(time.time() * 1000)
    t_all = time.time()

    async def go():
        ws, live = await L._session(e)
        out: dict = {"rows": [], "shots": [], "failed": None}
        try:
            await L._bridge(live, e)
            await ready(live)
            if fresh:
                await _reload(live, e)
                await L._bridge(live, e)
            for i, st in enumerate(plan):
                t = time.time()
                try:
                    mark = await live.raw("__live.mark()")
                except Exception:                            # noqa: BLE001
                    mark = 0
                try:
                    row = await asyncio.wait_for(_one(project, e, live, st, out["shots"], outdir, stamp, i), 90.0)
                except asyncio.TimeoutError:
                    row = {"ok": False, "did": "?", "error": "the step took over 90 s"}
                except Exception as ex:                      # noqa: BLE001
                    row = {"ok": False, "did": "?", "error": str(ex).strip()[:400]}
                row = {"step": i + 1, "ms": int((time.time() - t) * 1000), **row}
                try:
                    await ready(live)
                    new = _errs(await live.ask("__live.since(%d)" % int(mark or 0)))
                except Exception:                            # noqa: BLE001
                    new = []
                new = [r for r in new if not any(n in str(r.get("msg")) for n in noise)]
                if new:
                    row["errors"] = [{"msg": str(r.get("msg"))[:300], "at": r.get("at")} for r in new[:6]]
                out["rows"].append(row)
                if not row.get("ok") or (st.get("no_errors") and new):
                    out["failed"] = i + 1
                    if not keep_going:
                        break
            try:
                data = await _png(live)
                out["last"] = data
                try:
                    out["stale"] = await LV.stale_async(live, project, e)
                except Exception:                            # noqa: BLE001
                    pass
                out["screen"] = await page(live, "__ui.map(12)")
            except Exception:                                # noqa: BLE001
                pass
        finally:
            await ws.close()
        return out

    from .live_scene import _lock_for
    try:
        with _lock_for(project):
            raw = L._run(go)
    except Exception as ex:                                  # noqa: BLE001
        return {"ok": False, "error": str(ex).strip()[:600]}
    ans: dict = {"ok": raw.get("failed") is None, "steps": raw["rows"], "ms": int((time.time() - t_all) * 1000)}
    if raw.get("failed") is not None:
        ans["failed_step"] = raw["failed"]
    pics = list(raw.get("shots") or [])
    if raw.get("failed") is not None and raw.get("last"):
        pics.append(("at the failure: step %d" % raw["failed"], raw["last"]))
    elif not pics and raw.get("last"):
        pics.append(("end", raw["last"]))
    # `sheet=False` is the caller who wants its one photo. A failure still gets the picture of why.
    if pics and (sheet or raw.get("failed") is not None):
        grid = LV.compose_grid([_im(p[1]) for p in pics], [p[0] for p in pics], (run or save or "repro") + (" FAILED" if raw.get("failed") else ""))
        sp = outdir / ("repro-%d.jpg" % stamp)
        grid.save(sp, quality=90)
        ans["sheet"] = str(sp)
    all_errors = [er for r in raw["rows"] for er in (r.get("errors") or [])]
    ans["console_errors"] = len(all_errors)
    s = raw.get("screen") or {}
    if s:
        ans["screen"] = {"centre": s.get("centre"), "can_press": [b.get("text") for b in (s.get("can_press") or []) if b.get("text")][:12], "running_animations": s.get("running_animations")}
    if raw.get("stale"):
        ans["stale"] = raw["stale"]
    if save:
        if not _NAME.match(str(save)):
            ans["save_error"] = "a name is letters, numbers, dot, dash and underscore"
        else:
            f = _repro_dir(project) / (str(save) + ".json")
            tmp = f.with_suffix(".tmp")
            tmp.write_text(json.dumps({"steps": steps, "note": note}, indent=1), encoding="utf-8")
            os.replace(tmp, f)
            ans["saved"] = str(save)
    return ans
