// Return only Blender window identifiers. No screen thumbnails, audio or network stream.
const { desktopCapturer } = require("electron");
const { execFile } = require("child_process");
const { promisify } = require("util");

module.exports = async function blenderWindows() {
  const sources = await desktopCapturer.getSources({
    types: ["window"], thumbnailSize: { width: 0, height: 0 },
  });
  const blender = sources.filter(s => /(?:^| - )Blender \d+\.\d+/i.test(s.name));
  if (!blender.length) return [];
  let pids = new Map();
  if (process.platform === "win32") {
    const { stdout } = await promisify(execFile)("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "Get-Process -Name blender -ErrorAction SilentlyContinue | ForEach-Object { Write-Output ($_.MainWindowHandle.ToString() + ' ' + $_.Id) }",
    ], { windowsHide: true, timeout: 5000 });
    pids = new Map(stdout.trim().split(/\r?\n/).map(line => line.split(" ")));
  }
  return blender.flatMap(s => {
    const pid = pids.get(s.id.split(":")[1]);
    if (process.platform === "win32" && !pid) return [];
    return [{ id: s.id, name: pid ? s.name + " (PID " + pid + ")" : s.name }];
  });
};
