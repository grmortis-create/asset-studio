// Minimal, safe bridge for the renderer. Electron 32+ removed File.path, so we expose
// webUtils.getPathForFile to resolve a dropped file/folder's real disk path — that lets
// the Workspace drag-and-drop do an efficient server-side copy (folders included).
const { contextBridge, webUtils } = require("electron");

contextBridge.exposeInMainWorld("studioBridge", {
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
});
