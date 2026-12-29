// Asset Studio — desktop launcher (localhost backend + native window + system tray).
// Keeps the local FastAPI server architecture, but wraps it in a real program:
//   • starts the Python backend on launch (no terminal)
//   • shows it in a native window + a system-tray icon
//   • close → hides to tray (keeps running); Quit from the tray stops everything
//   • optional LAN access so other devices can reach the studio
//   • optional start-on-login
const { app, BrowserWindow, Tray, Menu, shell, dialog, nativeImage, Notification, ipcMain } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const http = require("http");
const os = require("os");
const fs = require("fs");
const { attachRecovery, memoryWatch } = require("./recovery.cjs");
const { noticeBoard } = require("./notices.cjs");

const BACKEND_PORT = process.env.ASSET_STUDIO_PORT || 8777;
const BACKEND_ORIGIN = `http://127.0.0.1:${BACKEND_PORT}`;
const DEV_URL = process.env.ELECTRON_START_URL;
const ICON_PNG = path.join(__dirname, "icon.png");
const ICON_ICO = path.join(__dirname, "icon.ico");
const TRAY_PNG = path.join(__dirname, "tray.png");

let backendProc = null;
let win = null;
let tray = null;
let isQuitting = false;
let restarting = false;      // true during an intentional restart (tray / LAN toggle / in-app)
let backendPid = 0;          // the pid that really serves — NOT always backendProc.pid
let backendPidAt = 0;        // when that pid was last confirmed, so a stale one is never killed
let downSince = 0;           // when the watchdog first saw the backend unreachable
let watchdog = null;
let winRecovery = null;      // see recovery.cjs: brings a dead or unreachable page back

// Stable Windows app identity. The taskbar groups a running window under a pinned
// shortcut ONLY when their AppUserModelIDs match — so we set the same id here that the
// shortcut carries (see "Create Desktop Shortcut.ps1"). Without it, Windows spawns a
// separate, un-pinnable electron.exe button; with it, "Pin to taskbar" works and the
// pin relaunches the full app.
const APP_ID = "AssetStudio";
if (process.platform === "win32") app.setAppUserModelId(APP_ID);

// ---- persisted launcher prefs (LAN / start-on-login) ----------------------
function cfgPath() { return path.join(app.getPath("userData"), "launcher.json"); }
function loadCfg() {
  try { return JSON.parse(fs.readFileSync(cfgPath(), "utf-8")); } catch { return { lan: false, openAtLogin: false }; }
}
function saveCfg(c) { try { fs.writeFileSync(cfgPath(), JSON.stringify(c)); } catch { /* ignore */ } }
let cfg = { lan: false, openAtLogin: false };

function ping(url) {
  return new Promise((resolve) => {
    const r = http.get(url, () => resolve(true));
    r.on("error", () => resolve(false));
    r.setTimeout(800, () => { r.destroy(); resolve(false); });
  });
}

// WHICH PROCESS IS REALLY SERVING — and why we have to ask.
//
// On Windows `.venv/Scripts/python.exe` is a virtualenv REDIRECTOR. It launches the real
// interpreter as a child and lives on as its parent. We spawn the redirector, so `backendProc`
// holds the STUB's pid, and the process that owns port 8777 is one level down. Killing the stub
// left the real backend running: /api/health still answered — the survivor answered it — so
// ensureBackend() concluded "already up" and started nothing. Restart was a no-op that reported
// success, and the old code kept serving. /api/health now names the pid that is really serving.
function backendHealth() {
  return new Promise((resolve) => {
    const r = http.get(`${BACKEND_ORIGIN}/api/health`, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try {
          const j = JSON.parse(body);
          if (j && j.pid) { backendPid = j.pid; backendPidAt = Date.now(); }
          resolve(j || null);
        } catch { resolve(null); }
      });
    });
    r.on("error", () => resolve(null));
    // 3 s, not 0.8. A backend catching up after a restart, or under a burst of requests, answered
    // in about 2 s; read as "down", it was killed, and the next one was killed the same way.
    r.setTimeout(3000, () => { r.destroy(); resolve(null); });
  });
}

// Signal ONE process. Never a tree kill: the Claude sessions are children of the backend, and
// they are meant to outlive it — spawned breakaway, with their stdout on a log file rather than
// a pipe, so the next start-up adopts them still running. `taskkill /T` here would end every
// agent the user has going, which is the one thing a restart must not do.
function killPid(pid) {
  if (!pid) return;
  try { process.kill(pid); } catch { /* already gone */ }
}

function backendDir() { return path.join(path.resolve(__dirname, "..", ".."), "backend"); }
function pythonExe() {
  const b = backendDir();
  return process.platform === "win32"
    ? path.join(b, ".venv", "Scripts", "python.exe")
    : path.join(b, ".venv", "bin", "python");
}

function backendLogFd() {
  // Capture the backend's stdout+stderr so a crash is actually diagnosable (it used to be
  // discarded with stdio:"ignore", so we never knew WHY it died).
  try {
    const dir = path.join(path.resolve(__dirname, "..", ".."), "data");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "backend.log");
    try { if (fs.statSync(p).size > 2_000_000) fs.truncateSync(p, 0); } catch { /* ignore */ }
    return fs.openSync(p, "a");
  } catch { return null; }
}

function spawnBackend() {
  if (backendProc) return;                        // never double-spawn
  const env = { ...process.env, ASSET_STUDIO_PORT: String(BACKEND_PORT) };
  if (cfg.lan) env.ASSET_STUDIO_HOST = "0.0.0.0"; // serve to the local network
  try {
    const fd = backendLogFd();
    const proc = spawn(pythonExe(), ["-m", "asset_studio.main"], {
      cwd: backendDir(), env,
      stdio: fd != null ? ["ignore", fd, fd] : "ignore",
      windowsHide: true,
    });
    backendProc = proc;
    const startedAt = Date.now();
    proc.on("exit", () => {
      if (backendProc === proc) backendProc = null;   // only clear if it's still the current one
      if (isQuitting || restarting) return;
      // It stopped on its own → bring it straight back. Back off if it died almost instantly so a
      // genuinely broken build doesn't hot-loop.
      const delay = Date.now() - startedAt < 4000 ? 4000 : 500;
      setTimeout(async () => {
        if (isQuitting || restarting || backendProc) return;
        // NEVER ADD A BACKEND TO ONE THAT IS ALREADY SERVING.
        //
        // Our child can die while a DIFFERENT backend holds the port and is perfectly healthy —
        // it happens whenever a restart is started from somewhere else, and the virtualenv stub
        // makes it likelier still, because the stub can exit while the interpreter beneath it
        // lives on. Respawning then produced a process that could only ever fail to bind, whose
        // exit brought us straight back here: a loop that ran twenty-six times, and reloaded the
        // window on every pass. If something healthy is answering, there is nothing to do.
        if (await backendHealth()) return;
        spawnBackend();
        reloadWhenHealthy();
      }, delay);
    });
  } catch (e) {
    console.error("Failed to spawn backend:", e);
  }
}

// One line per window failure, so the next black screen says why. Kept small.
function windowLog(line) {
  try {
    const p = path.join(path.resolve(__dirname, "..", ".."), "data", "window.log");
    try { if (fs.statSync(p).size > 500_000) fs.truncateSync(p, 0); } catch { /* not there yet */ }
    fs.appendFileSync(p, `${new Date().toISOString()} ${line}\n`);
  } catch { /* a log must never break the window */ }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const r = http.get(url, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    r.on("error", reject);
    r.setTimeout(8000, () => r.destroy(new Error("timeout")));
  });
}

const checkMemory = memoryWatch({
  details: () => getJson(`${BACKEND_ORIGIN}/api/system/memory`),
  notify: (title, body) => {
    windowLog(`${title}: ${body}`);
    if (Notification.isSupported()) new Notification({ title, body, icon: ICON_PNG }).show();
  },
});

async function reloadWhenHealthy() {
  // Wait for the (re)spawned backend to answer, then refresh the window so the SPA reconnects
  // cleanly. The conversation lives on disk, so this is just your Ctrl+R — automated.
  //
  // RELOAD THE PAGE, DO NOT NAVIGATE TO THE ORIGIN. `loadURL(BACKEND_ORIGIN)` goes to "/", and
  // the tab is read from the path — so every recovery threw the user from wherever they were
  // back to the Dashboard. With a backend flapping, that happened again and again, which is
  // precisely how it looked: taken to the Dashboard repeatedly, for no reason on screen.
  for (let i = 0; i < 60; i++) {
    if (await backendHealth()) {
      // A page that is waiting for the backend goes back to its own address by itself.
      if (winRecovery && winRecovery.pendingUrl()) return true;
      if (win && !win.isDestroyed()) {
        try { await win.webContents.session.clearCache(); } catch { /* ignore */ }
        try {
          const url = win.webContents.getURL() || "";
          if (url.startsWith(BACKEND_ORIGIN)) win.reload();     // keeps /workspace, /mission, …
          else await win.loadURL(BACKEND_ORIGIN);               // splash or error page → go home
        } catch { /* ignore */ }
      }
      return true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function startWatchdog() {
  if (watchdog) return;
  // Catch HANGS too (process alive but the event loop is blocked, so on('exit') never fires):
  // if /api/health is unreachable for ~6s, hard-recover. With on('exit') auto-respawn, the
  // backend can never stay down on its own — no manual restart, no Ctrl+R.
  watchdog = setInterval(async () => {
    if (isQuitting || restarting) return;
    // backendHealth rather than ping: the same 3s poll keeps the real serving pid current, so a
    // restart always has an up-to-date target and never has to guess.
    const health = await backendHealth();
    if (health) { downSince = 0; checkMemory(health); return; }
    if (!downSince) { downSince = Date.now(); return; }
    // 20 s of no answer, not 6: long enough that a busy backend is never taken for a dead one,
    // short enough that a real hang still comes back by itself.
    if (Date.now() - downSince >= 20000) {
      downSince = 0;
      if (backendProc) { try { backendProc.kill(); } catch { /* ignore */ } backendProc = null; }
      spawnBackend();
      reloadWhenHealthy();
    }
  }, 3000);
}

async function ensureBackend() {
  // backendHealth, not ping: answering is not enough — we also need to know WHO answered, or a
  // later restart has no target. stopBackend() has already made sure nothing is left serving,
  // so "already up" here means someone else legitimately started it.
  if (await backendHealth()) return true;
  spawnBackend();
  for (let i = 0; i < 50; i++) {
    if (await backendHealth()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function killBackend() {
  const stub = backendProc ? backendProc.pid : 0;
  if (backendProc) { try { backendProc.kill(); } catch { /* ignore */ } backendProc = null; }
  // Only a pid confirmed in the last 30s. Windows recycles pids, and killing a number we last
  // saw an hour ago could end something else entirely. stopBackend() re-reads health anyway, so
  // the fresh answer is what does the real work; this is the head start.
  const fresh = backendPid && Date.now() - backendPidAt < 30000;
  if (fresh && backendPid !== stub) killPid(backendPid);        // the one that owns the port
  backendPid = 0;
  backendPidAt = 0;
}

// Stop it, and KEEP GOING UNTIL NOTHING ANSWERS. Whoever is still serving names itself in
// /api/health, so a survivor cannot hide: it is asked, then ended, then asked again.
async function stopBackend(maxMs = 8000) {
  killBackend();
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const h = await backendHealth();
    if (!h) return true;                       // the port is quiet — it is really down
    if (h.pid) killPid(h.pid);                 // still answering: end that one too
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function restartBackend() {
  restarting = true;                           // suppresses BOTH the exit-respawn and the watchdog
  let ok = false;
  try {
    await stopBackend();
    await new Promise((r) => setTimeout(r, 400));   // let Windows release the listening socket
    ok = await ensureBackend();
  } catch { /* fall through to the reload decision */ } finally {
    restarting = false;
  }
  // Only reload on success. Reloading onto a backend that never came back just replaces one
  // confusing screen with a blank one.
  if (ok && win && !win.isDestroyed()) win.reload();
  return ok;
}

function lanAddress() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return null;
}

// ---- window + tray --------------------------------------------------------
const SPLASH = "data:text/html," + encodeURIComponent(
  `<body style="margin:0;height:100vh;background:#0b0d12;color:#e6e9f0;font-family:'Segoe UI',system-ui,sans-serif;display:flex;align-items:center;justify-content:center">
   <div style="text-align:center"><div style="font-size:24px;font-weight:600;letter-spacing:.3px">Asset Studio</div>
   <div style="margin-top:12px;color:#8b93a7">Starting…</div></div></body>`);
const ERROR_HTML = "data:text/html," + encodeURIComponent(
  `<body style="background:#0b0d12;color:#e6e9f0;font-family:sans-serif;padding:40px">
   <h2>Backend didn't start</h2><p style="color:#8b93a7">Check that backend/.venv exists (run setup.ps1).</p></body>`);

// force the window to the FOREGROUND — a background-launched process can't normally
// steal focus on Windows, so briefly pin always-on-top to pull it up un-minimized.
function focusFront() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.setAlwaysOnTop(true);
  win.focus();
  win.setAlwaysOnTop(false);
  win.moveTop();
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 940, minWidth: 1100, minHeight: 700,
    backgroundColor: "#0b0d12", title: "Asset Studio",
    icon: fs.existsSync(ICON_ICO) ? ICON_ICO : ICON_PNG,
    autoHideMenuBar: true, show: false,
    webPreferences: { contextIsolation: true, preload: path.join(__dirname, "preload.cjs") },
  });
  // Local single-user app on its own origin — grant permissions (microphone for voice input, etc.).
  try {
    const ses = win.webContents.session;
    ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(true));
    if (ses.setPermissionCheckHandler) ses.setPermissionCheckHandler(() => true);
  } catch { /* ignore */ }
  win.webContents.setWindowOpenHandler(({ url }) => {
    // same-origin app routes (e.g. a detached Workspace) open as a real native window;
    // anything external goes to the system browser.
    const internal = url.startsWith(BACKEND_ORIGIN) || (DEV_URL && url.startsWith(DEV_URL));
    if (internal) {
      // The engine is a viewport with a project rail, an inspector and a history strip beside it.
      // At the detached-Workspace size those four columns have nowhere to go, so it gets its own
      // geometry and its own name in the taskbar — it reads as a separate program, which is what
      // it is.
      const isEngine = /\/engine(\?|#|$)/.test(url);
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: isEngine ? 1560 : 1240, height: isEngine ? 980 : 840,
          minWidth: isEngine ? 980 : 820, minHeight: isEngine ? 640 : 560,
          backgroundColor: "#0b0d12",
          title: isEngine ? "Studio Engine" : "Asset Studio",
          autoHideMenuBar: true,
          icon: fs.existsSync(ICON_ICO) ? ICON_ICO : ICON_PNG,
          webPreferences: { contextIsolation: true, preload: path.join(__dirname, "preload.cjs") },
        },
      };
    }
    shell.openExternal(url); return { action: "deny" };
  });
  win.on("close", (e) => { if (!isQuitting) { e.preventDefault(); win.hide(); } });
  clearFlashOnFocus();

  // show the full window immediately (maximized + focused) with a splash, THEN load
  await win.loadURL(SPLASH);
  win.maximize();
  focusFront();

  if (DEV_URL) {
    await win.loadURL(DEV_URL);
    win.webContents.openDevTools({ mode: "detach" });
  } else {
    const ok = await ensureBackend();
    // flush any stale HTTP cache so a rebuilt UI loads immediately (no manual Ctrl+R needed)
    try { await win.webContents.session.clearCache(); } catch { /* ignore */ }
    // A failed load rejects here; recovery.cjs already handles it, and the watchdog must still start.
    try { await win.loadURL(ok ? BACKEND_ORIGIN : ERROR_HTML); } catch { /* recovery.cjs */ }
    startWatchdog();   // keep the backend alive for the whole session — never let it stay down
  }
  if (!win.isVisible() || win.isMinimized()) focusFront();
}

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  focusFront();
}

// Keep capture local to the Studio main frame. Embedded games have no bridge.
function studioFrame(event) {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return false;
  return [BACKEND_ORIGIN, DEV_URL].filter(Boolean).some(url => new URL(url).origin === new URL(frame.url).origin);
}

ipcMain.handle("studio:connectors", (event,action,value) => {
  if (!studioFrame(event)) throw Error("Desktop Studio only");
  return require("./connectors.cjs")(action,value,async (label,name,detail)=>{
    const choice=await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender),{
      type:"warning",message:label+" MCP connector "+name+"?",
      detail:"This affects all Studio projects. Local commands can run with your permissions. Only enable servers you trust.\n\n"+detail,
      buttons:["Cancel",label],defaultId:0,cancelId:0
    });
    return choice.response===1;
  });
});

ipcMain.handle("studio:blender-windows", event => studioFrame(event) ? require("./blender.cjs")() : []);

ipcMain.handle("studio:inspect-window", async event => {
  if (!studioFrame(event)) return null;
  const owner = BrowserWindow.fromWebContents(event.sender);
  if (!owner) return null;
  const sources = await require("electron").desktopCapturer.getSources({
    types: ["window"], thumbnailSize: { width: 0, height: 0 },
  });
  const choices = sources.filter(s => s.name && s.id !== owner.getMediaSourceId());
  if (!choices.length) return null;
  // Only the window chosen in the native menu crosses the bridge.
  return new Promise(resolve => {
    const menu = Menu.buildFromTemplate(choices.map(s => ({
      label: s.name.replace(/&/g, "&&"), click: () => resolve({ id: s.id, name: s.name }),
    })));
    menu.popup({ window: owner, callback: () => setTimeout(() => resolve(null), 100) });
  });
});

ipcMain.handle("studio:inspect-frame", async (event, rect) => {
  if (!studioFrame(event)) return "";
  const wc = event.sender;
  const factor = wc.getZoomFactor();
  const [x, y, width, height] = ["x", "y", "width", "height"].map(k => Math.round(rect[k] * factor));
  if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1) return "";
  return (await wc.capturePage({ x, y, width, height })).toDataURL();
});

// --- turn-end notifications -------------------------------------------------
// A run can take ten minutes and the whole point of the app is that you go and do something
// else. In-app toasts (Toasts.tsx) only exist while you are looking at the window, which is
// exactly when you did not need telling. This reaches the OS instead.
//
// The renderer decides WHETHER to notify (it owns the setting and the busy->idle edge); this
// side only decides HOW, because Notification and flashFrame are main-process APIs.
// The in-app "Restart backend" button. It used to POST to the backend, which re-exec'd ITSELF —
// and that fought this supervisor: the real process ending made the virtualenv stub exit, the
// exit handler respawned a backend with `restarting` false, and the 6s health watchdog could add
// a third. Several processes then raced for port 8777 and the card sat on its spinner. Going
// through here instead sets `restarting`, which silences both recovery paths for the duration.
ipcMain.handle("studio:restart-backend", async () => {
  try {
    const ok = await restartBackend();
    return { ok, error: ok ? "" : "The backend did not come back." };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// A PICTURE DRAGGED OUT OF THE APP, as a file another program can take. The original file when
// the picture is one on disk (the chat's `?path=` links), so a drop gets its real name and every
// byte; otherwise the picture's bytes, saved once to a temp folder. Only this backend's own URLs.
const DRAG_DIR = path.join(os.tmpdir(), "AssetStudio-drag");
const EXT_OF = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/svg+xml": ".svg", "image/bmp": ".bmp" };

function dragIcon(file) {
  try {
    const im = nativeImage.createFromPath(file);
    if (!im.isEmpty()) return im.resize({ width: 96 });
  } catch { /* fall through */ }
  return nativeImage.createFromPath(ICON_PNG).resize({ width: 48 });
}

function dropOldDrags() {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(DRAG_DIR)) {
      const p = path.join(DRAG_DIR, f);
      if (now - fs.statSync(p).mtimeMs > 24 * 3600 * 1000) fs.rmSync(p, { force: true });
    }
  } catch { /* the folder may not exist yet */ }
}

ipcMain.on("studio:start-drag", async (evt, info) => {
  try {
    const url = new URL(String((info && info.url) || ""));
    if (url.origin !== BACKEND_ORIGIN) return;
    const asked = url.searchParams.get("path") || "";
    let file = "";
    if (asked && path.isAbsolute(asked) && fs.existsSync(asked) && fs.statSync(asked).isFile()) file = asked;
    if (!file) {
      const r = await fetch(url.href);
      if (!r.ok) return;
      const type = (r.headers.get("content-type") || "").split(";")[0].trim();
      let name = String((info && info.name) || "image").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120) || "image";
      if (!path.extname(name) && EXT_OF[type]) name += EXT_OF[type];
      fs.mkdirSync(DRAG_DIR, { recursive: true });
      dropOldDrags();
      const sub = path.join(DRAG_DIR, String(Date.now()));
      fs.mkdirSync(sub, { recursive: true });
      file = path.join(sub, name);
      fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    }
    evt.sender.startDrag({ file, icon: dragIcon(file) });
  } catch { /* no drag; the app goes on */ }
});

// OPEN A FILE OR FOLDER STRAIGHT THROUGH WINDOWS. A chat link went click -> HTTP -> backend
// threadpool -> os.startfile, and while an agent kept the backend busy the click waited in that
// queue: 2 to 6 seconds before Explorer or the viewer appeared. The main process asks the shell
// itself. Only an ABSOLUTE path that EXISTS is accepted, so this opens nothing the user did not
// click; anything else answers { ok: false } and the page falls back to the backend, which can
// still resolve a bare name inside the project.
ipcMain.handle("studio:open-path", async (_evt, payload) => {
  const p = String((payload && payload.path) || "");
  const reveal = !!(payload && payload.reveal);
  try {
    if (!p || !path.isAbsolute(p) || !fs.existsSync(p)) return { ok: false, error: "not an existing absolute path" };
    if (reveal && !fs.statSync(p).isDirectory()) { shell.showItemInFolder(p); return { ok: true }; }
    const err = await shell.openPath(p);   // "" on success, otherwise the shell's message
    return err ? { ok: false, error: err } : { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// Clicking one lands you back in the app, on the project it was about. The page opens the project
// (App -> useTurnEndNotifier): it knows its panes and tabs, this side does not.
const showNotice = noticeBoard({
  Notification, icon: fs.existsSync(ICON_PNG) ? ICON_PNG : undefined,
  open: (project) => {
    try {
      showWindow();
      if (project && win && !win.isDestroyed()) win.webContents.send("studio:open-project", project);
    } catch { /* window went away */ }
  },
});

ipcMain.handle("studio:notify", (_evt, payload) => {
  const { title, body, path: project } = payload || {};
  if (!title) return false;
  const focused = !!win && !win.isDestroyed() && win.isFocused();
  try {
    showNotice({ title, body, path: project });
  } catch { /* a failed toast must never break the caller's turn */ }
  try {
    // Only flash when the window is NOT focused. Flashing a window the user is already
    // looking at is pure noise, and on Windows it keeps blinking until focus changes.
    if (!focused && win && !win.isDestroyed()) win.flashFrame(true);
  } catch { /* ignore */ }
  return true;
});

// Stop the taskbar blinking the moment the user actually looks at the window.
function clearFlashOnFocus() {
  if (!win || win.isDestroyed()) return;
  win.on("focus", () => { try { win.flashFrame(false); } catch { /* ignore */ } });
}

async function confirmTrayRestart() {
  const busy = await new Promise(resolve => {
    const req = http.get(BACKEND_ORIGIN + "/api/system/version", res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("error", () => resolve(null));
      res.on("end", () => {
        try { resolve(JSON.parse(body).busy); } catch { resolve(null); }
      });
    });
    req.setTimeout(4000, () => req.destroy());
    req.on("error", () => resolve(null));
  });
  if (busy && !busy.stranded?.length && !busy.unkeepered?.length) return true;
  const {response} = await dialog.showMessageBox({
    type: "warning", title: "Restart backend",
    message: busy ? "Restarting may interrupt unprotected chats." : "Studio could not check for active chats.",
    detail: "Wait for active work to finish or restart now.",
    buttons: ["Wait", "Restart now"], defaultId: 0, cancelId: 0
  });
  return response === 1;
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: "Open Asset Studio", click: showWindow },
    { label: "Open in browser", click: () => shell.openExternal(BACKEND_ORIGIN) },
    { type: "separator" },
    {
      label: "Allow access from my network (LAN)", type: "checkbox", checked: cfg.lan,
      click: async (item) => {
        if (!await confirmTrayRestart()) { item.checked = cfg.lan; return; }
        cfg.lan = item.checked; saveCfg(cfg);
        await restartBackend();
        const ip = lanAddress();
        if (cfg.lan && ip) {
          dialog.showMessageBox({
            type: "info", title: "Network access on",
            message: "Other devices on your network can now open the studio at:",
            detail: `http://${ip}:${BACKEND_PORT}`,
          });
        }
        refreshTray();
      },
    },
    {
      label: "Start when I log in", type: "checkbox", checked: cfg.openAtLogin,
      click: (item) => {
        cfg.openAtLogin = item.checked; saveCfg(cfg);
        app.setLoginItemSettings({ openAtLogin: cfg.openAtLogin });
      },
    },
    { type: "separator" },
    { label: "Restart backend", click: async () => { if (await confirmTrayRestart()) await restartBackend(); } },
    { label: "Quit Asset Studio", click: () => { isQuitting = true; killBackend(); app.quit(); } },
  ]);
}
function refreshTray() {
  if (tray) tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  const img = nativeImage.createFromPath(fs.existsSync(TRAY_PNG) ? TRAY_PNG : ICON_PNG);
  tray = new Tray(img);
  tray.setToolTip("Asset Studio");
  tray.setContextMenu(buildTrayMenu());
  tray.on("click", showWindow);
  tray.on("double-click", showWindow);
}

// ---- app lifecycle (single instance) --------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", showWindow); // launching again just focuses the window

  // native right-click menu (cut/copy/paste/select-all) in any text field — the chat
  // box, rename inputs, search, etc. Applies to the main window AND every detached one.
  // The graphics process restarts by itself, but a window can keep its last black frame.
  app.on("child-process-gone", (_e, details) => {
    if (details.type !== "GPU" || details.reason === "clean-exit") return;
    windowLog(`graphics process gone (${details.reason}, code ${details.exitCode})`);
    setTimeout(() => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.invalidate();
    }, 1000);
  });

  app.on("web-contents-created", (_e, contents) => {
    if (contents.getType() === "window") {
      const recovery = attachRecovery(contents, {
        origins: [BACKEND_ORIGIN, DEV_URL], healthy: backendHealth,
        isQuitting: () => isQuitting, log: windowLog,
      });
      // The main window's contents are created first, inside `new BrowserWindow`.
      if (!winRecovery) {
        winRecovery = recovery;
        contents.once("destroyed", () => { winRecovery = null; });
      }
    }
    contents.on("context-menu", (_ev, params) => {
      const f = params.editFlags || {};
      const tmpl = [];
      if (params.isEditable) {
        tmpl.push(
          { role: "cut", enabled: !!f.canCut },
          { role: "copy", enabled: !!f.canCopy },
          { role: "paste", enabled: !!f.canPaste },
          { type: "separator" },
          { role: "selectAll" },
        );
      } else if (params.selectionText && params.selectionText.trim()) {
        tmpl.push({ role: "copy" }, { type: "separator" }, { role: "selectAll" });
      }
      if (tmpl.length) {
        const w = BrowserWindow.fromWebContents(contents);
        Menu.buildFromTemplate(tmpl).popup(w ? { window: w } : {});
      }
    });
  });

  app.whenReady().then(() => {
    cfg = loadCfg();
    if (process.platform === "win32" || process.platform === "darwin") {
      app.setLoginItemSettings({ openAtLogin: !!cfg.openAtLogin });
    }
    createTray();
    createWindow();
    if (Notification.isSupported()) {
      new Notification({ title: "Asset Studio is running", body: "It lives in your system tray — click the icon anytime." }).show();
    }
  });

  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); else showWindow(); });
  app.on("before-quit", () => { isQuitting = true; killBackend(); });
  app.on("window-all-closed", () => { /* keep running in tray; quit only from the tray */ });
}
