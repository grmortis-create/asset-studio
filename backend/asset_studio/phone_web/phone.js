// The Studio on a phone. No library and no build step: three screens and one timer.
// Text from a chat only ever becomes text nodes, never HTML, so nothing in a chat can run here.
"use strict";
const $ = (id) => document.getElementById(id);
const el = (tag, cls, ...kids) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...kids.filter((k) => k != null));
  return n;
};
const AGENTS = { claude: "Claude", codex: "GPT", deepseek: "DeepSeek", kimi: "Kimi", qwen: "Qwen" };
let open = "", limit = 200, all = [], drawn = "", timer = 0, turn = 0, waiting = null, lastSaid = "";
let rows = [], have = "", seen = "", held = null, began = 0, doing = "", last = null;
const drafts = {};
const folds = new Map();      // what the user opened or closed himself, by the step's own time

// --- talking to the PC ------------------------------------------------------------
async function call(path, body, stop = new AbortController()) {
  const t = setTimeout(() => stop.abort(), body ? 60000 : 35000);
  const sound = body instanceof Blob;
  let r;
  try {
    r = await fetch("/api/" + path, body
      ? { method: "POST", body: sound ? body : JSON.stringify(body), signal: stop.signal,
          headers: { "Content-Type": sound ? body.type || "audio/webm" : "application/json", "X-Studio-Phone": "1" } }
      : { signal: stop.signal });
    if (r.status >= 502) throw Error();       // the way in answers, but the Studio does not
  } catch (e) {
    if (stop.signal.reason === "new") throw Error("replaced");
    $("offline").hidden = false;
    throw Error("Cannot reach the PC.");
  } finally { clearTimeout(t); }
  $("offline").hidden = true;
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) show("pair");
  if (!r.ok) throw Error(d.error || (typeof d.detail === "string" ? d.detail : "The PC answered with an error."));
  return d;
}

function show(name) {
  for (const s of ["pair", "list", "chat"]) $(s).hidden = s !== name;
  if (name === "pair") clearTimeout(timer);
}

// --- connecting --------------------------------------------------------------------
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const inBrowserOnIos = ios && !navigator.standalone;
$("ioshint").hidden = !inBrowserOnIos;

$("code").oninput = () => {
  const v = $("code").value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  $("code").value = v.length > 4 ? v.slice(0, 4) + "-" + v.slice(4) : v;
};
async function connect() {
  const btn = $("pairform").querySelector("button");
  btn.disabled = true;
  $("pairerr").textContent = "";
  const kind = ios ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android phone" : "Browser";
  try {
    await call("pair", { code: $("code").value, name: kind });
    $("code").value = "";
    route();
  } catch (e) { $("pairerr").textContent = e.message; }
  btn.disabled = false;
}
$("pairform").onsubmit = (e) => { e.preventDefault(); connect(); };

// --- the list ------------------------------------------------------------------------
function ago(t) {
  const s = Date.now() / 1000 - t;
  if (!t) return "";
  if (s < 90) return "now";
  if (s < 3600) return Math.round(s / 60) + " min";
  if (s < 86400) return Math.round(s / 3600) + " h";
  return Math.round(s / 86400) + " d";
}
function drawList() {
  const q = $("find").value.trim().toLowerCase();
  const box = $("chats"), top = box.scrollTop;
  const rows = all.filter((c) => c.name.toLowerCase().includes(q));
  box.replaceChildren();
  for (const [state, title] of [["asks", "Needs your answer"], ["working", "Working"], ["idle", "Recent"]]) {
    const some = rows.filter((c) => c.state === state);
    if (!some.length) continue;
    box.append(el("div", "group", title));
    for (const c of some) {
      const b = el("button", "row", el("i", "dot " + (state === "working" ? "work" : state)),
        el("span", "grow", el("b", "", c.name), el("small", "", (state === "working" && c.doing) || c.last || " ")),
        el("time", "", state === "working" ? "" : ago(c.at)));
      b.onclick = () => { location.hash = "/c/" + encodeURIComponent(c.id); };
      box.append(b);
    }
  }
  if (!rows.length) box.append(el("div", "group", q ? "No chat with this name." : "No chats yet."));
  box.scrollTop = top;
}
$("find").oninput = drawList;

// --- text -------------------------------------------------------------------------------
function inline(into, text) {
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)|\*([^*\s][^*\n]*)\*/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    into.append(text.slice(at, m.index));
    at = re.lastIndex;
    if (m[1]) into.append(el("code", "", m[1]));
    else if (m[2]) { const b = el("b"); inline(b, m[2]); into.append(b); }
    else if (m[6]) into.append(el("i", "", m[6]));
    else {
      const url = m[4] || m[5];
      if (/^https?:\/\//i.test(url)) {
        const a = el("a", "", m[3] || url);
        a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
        into.append(a);
      } else into.append(el("code", "", m[3]));       // a file on the PC: a name, not a link
    }
  }
  into.append(text.slice(at));
  return into;
}
function markdown(text) {
  const out = el("div", "md"), lines = text.split("\n");
  const cells = (l) => l.trim().replace(/\\\|/g, "\u0001").replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/\u0001/g, "|"));
  const special = /^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/;
  for (let i = 0; i < lines.length;) {
    const l = lines[i];
    let m;
    if (!l.trim()) { i++; continue; }
    if (/^\s*```/.test(l)) {
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.append(el("pre", "", el("code", "", code.join("\n"))));
    } else if ((m = l.match(/^#{1,6}\s+(.*)/))) {
      out.append(inline(el("h3"), m[1])); i++;
    } else if (l.includes("|") && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || "") && lines[i + 1].includes("|")) {
      const t = el("table"), head = el("tr");
      cells(l).forEach((c) => head.append(inline(el("th"), c)));
      t.append(head);
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) {
        const tr = el("tr");
        cells(lines[i]).forEach((c) => tr.append(inline(el("td"), c)));
        t.append(tr);
      }
      out.append(el("div", "wide", t));
    } else if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const num = /^\s*\d/.test(l), list = el(num ? "ol" : "ul");
      if (num) list.start = parseInt(l, 10);
      for (; i < lines.length && lines[i].trim(); i++) {
        const it = lines[i].match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)/);
        if (it) list.append(inline(el("li"), it[1]));
        else if (/^\s*```/.test(lines[i])) break;
        else inline(list.lastChild, " " + lines[i].trim());
      }
      out.append(list);
    } else if (/^\s*>/.test(l)) {
      const q = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.push(lines[i].replace(/^\s*>\s?/, ""));
      out.append(inline(el("blockquote"), q.join(" ")));
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) {
      i++;
    } else {
      const p = [l];
      for (i++; i < lines.length && lines[i].trim() && !special.test(lines[i]); i++) p.push(lines[i]);
      out.append(inline(el("p"), p.join("\n")));
    }
  }
  return out;
}

// --- one chat ------------------------------------------------------------------------------
const said = (rows) => { const r = rows.filter((x) => x.kind === "user").pop(); return r ? (r.at || "") + (r.text || "") : ""; };
const secs = (s) => (s < 60 ? Math.round(s) + "s" : Math.floor(s / 60) + "m " + Math.round(s % 60) + "s");
function clock() {
  const s = began ? (Date.now() - began) / 1000 : 0;
  $("doing").textContent = doing + (s > 2 ? " · " + secs(s) : "");
}
setInterval(() => { if (!$("busy").hidden) clock(); }, 1000);

// The Studio's compact chat: one box for the steps between two answers. The newest box is open, the
// ones before it show their summary. A tap opens a box, or one step with its command and output.
function stepBox(r, newest, live) {
  const n = el("div", "steps"), key = "box" + r.from;
  const open = folds.has(key) ? folds.get(key) : newest;
  const tools = r.steps.filter((s) => !s.say).length;
  const bad = r.steps.filter((s) => s.ok === false).length, good = r.steps.filter((s) => s.ok).length;
  const took = r.to - r.from;
  const flip = (k, now) => () => { folds.set(k, !now); drawn = ""; redraw(); };
  const head = el("button", "", el("b", "", [
    r.thought ? "Thought " + (r.thought > 999 ? (r.thought / 1000).toFixed(1) + "k" : r.thought) : "",
    tools ? tools + (tools === 1 ? " step" : " steps") : "",
    took >= 1 ? secs(took) : ""].filter(Boolean).join(" · ") || "Working"),
    good ? el("span", "good", "✓ " + good) : null, bad ? el("span", "bad", "✗ " + bad) : null,
    el("span", "what"), r.steps.length ? el("span", "", open ? "⌄" : "›") : null);
  head.setAttribute("aria-expanded", open);
  head.onclick = flip(key, open);
  n.append(head);
  if (!open) return n;
  const all = folds.get(key + "all"), from = all || r.steps.length < 9 ? 0 : r.steps.length - 6;
  if (from) {
    const b = el("button", "step", from + " steps before");
    b.onclick = flip(key + "all", false);
    n.append(b);
  }
  r.steps.slice(from).forEach((s, i, a) => {
    if (s.say) return n.append(el("div", "step say", inline(el("span"), s.say)));
    const k = "step" + s.at + s.title + s.what, on = folds.get(k), box = el("div", "step");
    const b = el("button", "", el("b", "", s.title), el("span", "what", s.what || ""),
      s.add ? el("span", "good", "+" + s.add) : null, s.rem ? el("span", "bad", "−" + s.rem) : null,
      s.note && !s.diff ? el("span", "note", s.note) : null,
      s.ok === false ? el("span", "bad", "✗") : s.ok ? el("span", "good", "✓")
        : live && i === a.length - 1 ? el("i", "dot work") : null);
    b.onclick = flip(k, on);
    box.append(b);
    if (s.err) box.append(el("div", "fail", s.err));
    if (on) {
      if (s.cmd) box.append(el("pre", "", "$ " + s.cmd));
      if (s.diff && s.diff.length) {
        box.append(el("pre", "", ...s.diff.map((h) => el("div", h.t === "add" ? "add" : h.t === "del" ? "del" : "",
          h.t === "gap" ? "⋯" : (h.t === "add" ? "+ " : h.t === "del" ? "− " : "  ") + h.s))));
      } else if (s.out) box.append(el("pre", "", s.out));
      if (!s.cmd && !s.out && !(s.diff || []).length) box.append(el("pre", "", s.what || "No output yet."));
    }
    n.append(box);
  });
  return n;
}

function redraw() { if (last) drawFeed(last); }
function drawFeed(d) {
  last = d;
  if (d.rows) rows = d.rows;
  d = { ...d, rows };
  $("name").textContent = d.name;
  $("agent").textContent = AGENTS[d.agent] || d.agent;
  $("busy").hidden = !d.working;
  doing = d.doing || "Working";
  // The message just sent stays on screen until the PC's own record of it arrives.
  lastSaid = said(d.rows);
  if (waiting && (lastSaid !== waiting.had || Date.now() > waiting.until)) waiting = null;
  const look = JSON.stringify([have, d.working, d.typing, waiting, limit]);
  if (look === drawn) return;
  const box = $("feed"), first = !drawn;
  const fromEnd = box.scrollHeight - box.scrollTop;
  const atEnd = first || fromEnd - box.clientHeight < 90;
  drawn = look;
  const nodes = [];
  if (d.more) {
    const b = el("button", "", "Show older");
    b.id = "older";
    b.onclick = () => { limit = Math.min(1000, limit + 400); b.disabled = true; seen = ""; tick(); };
    nodes.push(b);
  }
  // Questions count as open until something was said after them.
  let lastUser = -1;
  d.rows.forEach((r, i) => { if (r.kind === "user") lastUser = i; });
  const openAsks = d.rows.filter((r, i) => r.kind === "question" && i > lastUser).length;
  const lastBox = d.rows.map((r) => r.kind).lastIndexOf("steps");
  for (let i = 0; i < d.rows.length; i++) {
    const r = d.rows[i];
    if (r.kind === "user") nodes.push(el("div", "me", r.text || ""));
    else if (r.kind === "text") nodes.push(markdown(r.text || ""));
    else if (r.kind === "question") nodes.push(ask(r, i > lastUser && !waiting, openAsks));
    else if (r.kind === "steps") nodes.push(stepBox(r, i === lastBox, d.working && i === d.rows.length - 1));
  }
  if (d.typing) nodes.push(markdown(d.typing));
  if (waiting) nodes.push(el("div", "me wait", waiting.text));
  if (!nodes.length) nodes.push(el("div", "group", "No messages yet."));
  box.replaceChildren(...nodes);
  box.scrollTop = atEnd ? box.scrollHeight : box.scrollHeight - fromEnd;
}
function ask(r, live, howMany) {
  const n = el("div", "ask", el("p", "", r.text || ""));
  for (const o of r.options || []) {
    const b = el("button", "", o.label, o.description ? el("small", "", o.description) : null);
    b.disabled = !live;
    // One question: the tap is the answer. Several: collect them, and the user sends once.
    b.onclick = () => {
      if (howMany === 1) return post(o.label);
      $("text").value = ($("text").value.trim() + "\n" + (r.text || "").slice(0, 80) + ": " + o.label).trim();
      grow(); b.disabled = true;
    };
    n.append(b);
  }
  return n;
}

let sending = false;
async function post(text) {
  if (sending || !text.trim()) return;
  sending = true;
  const to = open;
  $("senderr").textContent = "";
  $("sendform").querySelector("button").disabled = true;
  try {
    await call("chats/" + encodeURIComponent(to) + "/send", { text });
    if (to === open) {
      waiting = { text, had: lastSaid, until: Date.now() + 60000 };
      if ($("text").value.trim() === text.trim()) { $("text").value = ""; grow(); }
      $("feed").append(el("div", "me wait", text));
      $("feed").scrollTop = $("feed").scrollHeight;
    }
    delete drafts[to];
  } catch (e) { if (to === open) $("senderr").textContent = e.message; }
  sending = false;
  $("sendform").querySelector("button").disabled = false;
  tick();
}
$("sendform").onsubmit = (e) => { e.preventDefault(); post($("text").value); };
$("stop").onclick = async () => {
  $("stop").disabled = true;
  try { await call("chats/" + encodeURIComponent(open) + "/stop", {}); } catch (e) { $("senderr").textContent = e.message; }
  $("stop").disabled = false;
  tick();
};
function grow() { const t = $("text"); t.style.height = "auto"; t.style.height = t.scrollHeight + 2 + "px"; }
$("text").oninput = () => { drafts[open] = $("text").value; grow(); };
$("back").onclick = () => { location.hash = "/"; };

// --- one timer, and none while the phone sleeps ------------------------------------------------
async function tick() {
  clearTimeout(timer);
  if (held) held.abort("new");
  if (document.hidden) return;
  const mine = ++turn, chat = open, stop = held = new AbortController();
  // An open chat asks again at once: the PC holds the question until there is something new.
  let next = chat ? 60 : 4000;
  try {
    const d = await call(chat ? "chats/" + encodeURIComponent(chat) + "?limit=" + limit + "&have=" + have + "&seen=" + seen
      : "chats", null, stop);
    if (mine !== turn) return;
    if (chat) {
      have = d.v; seen = d.seen;
      began = d.working && d.elapsed ? Date.now() - d.elapsed * 1000 : 0;
      drawFeed(d); clock(); show("chat");
    }
    else { all = d.chats; $("pc").textContent = d.pc; drawList(); show("list"); }
  } catch (e) {
    if (mine !== turn || !$("pair").hidden) return;
    if (chat && $("offline").hidden) $("senderr").textContent = e.message;
    next = 2500;
  }
  clearTimeout(timer);
  timer = setTimeout(tick, next);
}
function route() {
  const m = location.hash.match(/^#\/c\/(.+)$/);
  const to = m ? decodeURIComponent(m[1]) : "";
  if (to !== open) {
    open = to; limit = 200; drawn = ""; waiting = null; folds.clear();
    rows = []; have = ""; seen = ""; last = null; began = 0;
    $("feed").replaceChildren(); $("senderr").textContent = ""; $("busy").hidden = true;
    $("name").textContent = (all.find((c) => c.id === to) || {}).name || "";
    $("agent").textContent = "";
    $("text").value = drafts[to] || "";
    if (to) { show("chat"); grow(); } else if (all.length) show("list");
  }
  tick();
}
window.onhashchange = route;
document.onvisibilitychange = () => { if ($("pair").hidden) tick(); };

// --- the microphone: Greek and English, written down by the PC -------------------------------------
let rec = null, lang = localStorage.getItem("lang") || (/^el/i.test(navigator.language) ? "el" : "en");
const drawLang = () => { $("lang").textContent = lang === "el" ? "ΕΛ" : "EN"; };
drawLang();
$("lang").onclick = () => { lang = lang === "el" ? "en" : "el"; localStorage.setItem("lang", lang); drawLang(); };
$("mic").onclick = async () => {
  if (rec) return rec.stop();
  $("senderr").textContent = "";
  if (!window.isSecureContext || !navigator.mediaDevices || !window.MediaRecorder) {
    $("senderr").textContent = "The microphone needs the secure address. On your PC: Settings, Phone, Use it anywhere.";
    return;
  }
  let mic;
  try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch (e) { $("senderr").textContent = "The phone does not allow the microphone for this page."; return; }
  call("voice?lang=" + lang, new Blob([])).catch(() => {});          // wake the model while the user speaks
  const parts = [], to = open, spoken = lang;
  const type = ["audio/webm;codecs=opus", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
  rec = new MediaRecorder(mic, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 32000 });
  rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  const limitTimer = setTimeout(() => rec && rec.stop(), 180000);
  rec.onstop = async () => {
    const kind = rec.mimeType;
    clearTimeout(limitTimer);
    rec = null;
    mic.getTracks().forEach((t) => t.stop());
    $("micbox").className = "busy";
    try {
      const said = (await call("voice?lang=" + spoken, new Blob(parts, { type: kind }))).text;
      if (!said) throw Error("I heard no speech.");
      // The words wait in the box, so a wrong one can be corrected before it is sent.
      const old = to === open ? $("text").value : drafts[to] || "";
      const text = (old.trim() ? old.trimEnd() + " " : "") + said;
      drafts[to] = text;
      if (to === open) { $("text").value = text; grow(); }
    } catch (e) { $("senderr").textContent = e.message; }
    $("micbox").className = "";
  };
  rec.start();
  $("micbox").className = "rec";
};
if (window.visualViewport) {
  const fit = () => document.documentElement.style.setProperty("--h", window.visualViewport.height + "px");
  window.visualViewport.onresize = fit;
  fit();
}

const scanned = location.hash.match(/^#([A-Z0-9]{4}-?[A-Z0-9]{4})$/i);
if (scanned) {
  history.replaceState(null, "", "/");
  $("code").value = scanned[1]; $("code").oninput();
  show("pair");
  if (!inBrowserOnIos) connect();
} else route();
