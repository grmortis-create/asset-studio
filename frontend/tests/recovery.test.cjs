// The window brings itself back after a crash or an unreachable backend.
const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { attachRecovery, memoryWatch, WAIT_HTML, DELAYS } = require("../electron/recovery.cjs");

const ORIGIN = "http://127.0.0.1:8777";
function setup({ up = true, url = ORIGIN + "/workspace" } = {}) {
  const c = new EventEmitter(), s = { url, loads: [], timers: [], up, quitting: false, t: 0 };
  c.getURL = () => s.url; c.isDestroyed = () => false;
  c.loadURL = async (u) => { s.loads.push(u); s.url = u; };
  const r = attachRecovery(c, { origins: [ORIGIN, undefined], healthy: async () => s.up, isQuitting: () => s.quitting,
    setTimer: (fn, ms) => s.timers.push([fn, ms]), now: () => s.t });
  return { c, s, r, tick: async () => { const [fn, ms] = s.timers.shift(); await fn(); return ms; } };
}
const crash = (x, reason = "oom") => x.c.emit("render-process-gone", {}, { reason, exitCode: 1 });
const fail = (x, code = -102, main = true, url = x.s.url) => x.c.emit("did-fail-load", {}, code, "ERR", url, main);

test("a dead page opens again at the same address", async () => {
  const x = setup(); crash(x); await x.tick();
  assert.deepEqual(x.s.loads, [ORIGIN + "/workspace"]);
});
test("repeated crashes wait longer, never stop, and old ones are forgotten", async () => {
  const x = setup(), seen = [];
  for (let i = 0; i < 6; i++) { crash(x); seen.push(await x.tick()); }
  assert.deepEqual(seen, [...DELAYS, 30000, 30000]);
  x.s.t = 200000; crash(x); assert.equal(await x.tick(), DELAYS[0]);
});
test("a normal close, quitting and a foreign page are left alone", () => {
  const a = setup(); crash(a, "clean-exit"); assert.equal(a.s.timers.length, 0);
  const b = setup(); b.s.quitting = true; crash(b); assert.equal(b.s.timers.length, 0);
  const d = setup({ url: "http://127.0.0.1:87770/x" }); crash(d); assert.equal(d.s.timers.length, 0);
});
test("a refresh while the backend is down waits, then returns to the same page", async () => {
  const x = setup({ up: false }); fail(x);
  assert.equal(x.s.loads[0], WAIT_HTML); assert.equal(x.r.pendingUrl(), ORIGIN + "/workspace");
  await x.tick(); assert.equal(x.s.loads.length, 1);
  x.s.up = true; await x.tick();
  assert.equal(x.s.loads[1], ORIGIN + "/workspace"); assert.equal(x.r.pendingUrl(), "");
});
test("a replaced load and a failed frame are not failures", () => {
  const x = setup(); fail(x, -3); fail(x, -102, false); assert.equal(x.s.loads.length, 0);
});
test("the memory warning names the biggest program, once", async () => {
  const said = []; let t = 0;
  const w = memoryWatch({ details: async () => ({ top: [{ name: "Resolve.exe", gb: 48.1 }] }), notify: (a, b) => said.push(b), now: () => t });
  await w({ commit_free_gb: 20 }); await w({}); await w(null); assert.equal(said.length, 0);
  await w({ commit_free_gb: 1.2 }); await w({ commit_free_gb: 1 }); await w({ commit_free_gb: 5 }); await w({ commit_free_gb: 1 });
  assert.equal(said.length, 1); assert.match(said[0], /Resolve\.exe uses 48 GB.*1\.2 GB/);
  await w({ commit_free_gb: 12 }); await w({ commit_free_gb: 2 }); assert.equal(said.length, 2);
});
