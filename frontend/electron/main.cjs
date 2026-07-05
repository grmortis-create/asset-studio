// Asset Studio — desktop launcher (localhost backend + native window + system tray).
// Keeps the local FastAPI server architecture, but wraps it in a real program:
//   • starts the Python backend on launch (no terminal)
//   • shows it in a native window + a system-tray icon
//   • close → hides to tray (keeps running); Quit from the tray stops everything
//   • optional LAN access so other devices can reach the studio
//   • optional start-on-login
const { app, BrowserWindow, Tray, Menu, shell, dialog, nativeImage, Notification } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const http = require("http");
const os = require("os");
const fs = require("fs");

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
let restarting = false;      // true during an intentional restart (tray / LAN toggle)
let downSince = 0;           // when the watchdog first saw the backend unreachable
let watchdog = null;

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
      setTimeout(() => { if (!isQuitting && !restarting && !backendProc) { spawnBackend(); reloadWhenHealthy(); } }, delay);
    });
  } catch (e) {
    console.error("Failed to spawn backend:", e);
  }
}

async function reloadWhenHealthy() {
  // Wait for the (re)spawned backend to answer, then refresh the window so the SPA reconnects
  // cleanly. The conversation lives on disk, so this is just your Ctrl+R — automated.
  for (let i = 0; i < 60; i++) {
    if (await ping(`${BACKEND_ORIGIN}/api/health`)) {
      if (win && !win.isDestroyed()) {
        try { await win.webContents.session.clearCache(); } catch { /* ignore */ }
        try { await win.loadURL(BACKEND_ORIGIN); } catch { /* ignore */ }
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
    if (await ping(`${BACKEND_ORIGIN}/api/health`)) { downSince = 0; return; }
    if (!downSince) { downSince = Date.now(); return; }
    if (Date.now() - downSince >= 6000) {
      downSince = 0;
      if (backendProc) { try { backendProc.kill(); } catch { /* ignore */ } backendProc = null; }
      spawnBackend();
      reloadWhenHealthy();
    }
  }, 3000);
}

async function ensureBackend() {
  if (await ping(`${BACKEND_ORIGIN}/api/health`)) return true; // already up (maybe started elsewhere)
  spawnBackend();
  for (let i = 0; i < 50; i++) {
    if (await ping(`${BACKEND_ORIGIN}/api/health`)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function killBackend() {
  if (backendProc) { try { backendProc.kill(); } catch { /* ignore */ } backendProc = null; }
}

async function restartBackend() {
  restarting = true;
  killBackend();
  await new Promise((r) => setTimeout(r, 600));
  await ensureBackend();
  restarting = false;
  if (win) win.reload();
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
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 1240, height: 840, minWidth: 820, minHeight: 560,
          backgroundColor: "#0b0d12", title: "Asset Studio", autoHideMenuBar: true,
          icon: fs.existsSync(ICON_ICO) ? ICON_ICO : ICON_PNG,
          webPreferences: { contextIsolation: true, preload: path.join(__dirname, "preload.cjs") },
        },
      };
    }
    shell.openExternal(url); return { action: "deny" };
  });
  win.on("close", (e) => { if (!isQuitting) { e.preventDefault(); win.hide(); } });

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
    await win.loadURL(ok ? BACKEND_ORIGIN : ERROR_HTML);
    startWatchdog();   // keep the backend alive for the whole session — never let it stay down
  }
  if (!win.isVisible() || win.isMinimized()) focusFront();
}

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  focusFront();
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: "Open Asset Studio", click: showWindow },
    { label: "Open in browser", click: () => shell.openExternal(BACKEND_ORIGIN) },
    { type: "separator" },
    {
      label: "Allow access from my network (LAN)", type: "checkbox", checked: cfg.lan,
      click: async (item) => {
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
    { label: "Restart backend", click: () => restartBackend() },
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
  app.on("web-contents-created", (_e, contents) => {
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
