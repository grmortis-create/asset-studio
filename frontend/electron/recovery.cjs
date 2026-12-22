// THE WINDOW BRINGS ITSELF BACK.
//
// When Windows ran out of memory, the page's process and the graphics process were both ended.
// The backend had a supervisor and the page had none, so the window stayed black until somebody
// pressed Ctrl+R — and a Ctrl+R while the backend was also down gave an empty error page instead.
//
//   page process gone   → reload the same page, waiting longer each time it happens again
//   page failed to load → say so on screen, wait for the backend, then open the same page
//
// No Electron import: everything it needs is passed in, so it can be tested with plain Node.
const DELAYS = [500, 3000, 10000, 30000];     // never gives up, and never spins while memory is full
const WINDOW_MS = 120000;                     // crashes older than this no longer count
const ABORTED = -3;                           // a load replaced by another load, not a failure

const WAIT_HTML = "data:text/html;charset=utf-8," + encodeURIComponent(
  `<title>Asset Studio</title><body style="margin:0;height:100vh;background:#0b0d12;color:#e6e9f0;font-family:'Segoe UI',system-ui,sans-serif;display:flex;align-items:center;justify-content:center">
   <div style="text-align:center"><div style="font-size:20px;font-weight:600">Waiting for the Studio backend</div>
   <div style="margin-top:10px;color:#8b93a7">The page opens again by itself when it answers. Your chats are safe.</div></div></body>`);

function attachRecovery(contents, { origins, healthy, isQuitting, log = () => {}, setTimer = setTimeout, now = Date.now }) {
  let crashes = [];
  let pending = "";          // the page to go back to while the waiting text is on screen
  const ours = (url) => origins.some((o) => o && (url === o || String(url || "").startsWith(o + "/")));
  const gone = () => isQuitting() || contents.isDestroyed();

  contents.on("render-process-gone", (_e, details) => {
    const reason = (details && details.reason) || "unknown";
    if (gone() || reason === "clean-exit") return;
    const url = pending || contents.getURL();
    if (!ours(url)) return;
    crashes = crashes.filter((t) => now() - t < WINDOW_MS);
    const delay = DELAYS[Math.min(crashes.length, DELAYS.length - 1)];
    crashes.push(now());
    log(`page process gone (${reason}, code ${details && details.exitCode}); reload in ${delay} ms`);
    setTimer(() => {
      if (gone()) return;
      Promise.resolve(contents.loadURL(url)).catch(() => { /* did-fail-load takes it from here */ });
    }, delay);
  });

  contents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === ABORTED || gone() || !ours(url)) return;
    const waiting = !!pending;
    pending = url;
    if (waiting) return;                       // one waiting loop is enough
    log(`page failed to load (${code} ${desc}); waiting for the backend`);
    Promise.resolve(contents.loadURL(WAIT_HTML)).catch(() => {});
    const look = async () => {
      if (gone()) return;
      let up = false;
      try { up = !!(await healthy()); } catch { /* still down */ }
      if (gone()) return;
      if (!up) { setTimer(look, 1000); return; }
      const back = pending;
      pending = "";
      Promise.resolve(contents.loadURL(back)).catch(() => {});
    };
    setTimer(look, 1000);
  });

  return { pendingUrl: () => pending };
}

// Tell the user BEFORE programs start to fail. Windows ends whichever program asks for memory next,
// so the one that is closed is hardly ever the one that used it up: name the biggest one.
function memoryWatch({ details, notify, now = Date.now, lowGb = 4, clearGb = 8, againMs = 600000 }) {
  let low = false, last = -Infinity, asking = false;
  return async (health) => {
    const free = health && health.commit_free_gb;
    if (typeof free !== "number") return;
    if (free >= clearGb) { low = false; return; }
    if (free >= lowGb || asking || (low && now() - last < againMs)) return;
    low = true; last = now(); asking = true;
    try {
      const top = (((await details()) || {}).top || [])[0];
      notify("Your PC is almost out of memory",
        (top ? `${top.name} uses ${Math.round(top.gb)} GB. ` : "")
        + `Only ${free.toFixed(1)} GB is left. Close a large program, or Windows can close others.`);
    } catch { /* a warning must never break the health check */ } finally { asking = false; }
  };
}

module.exports = { attachRecovery, memoryWatch, WAIT_HTML, DELAYS };
