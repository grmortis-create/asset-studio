// DRAG A PICTURE OUT OF THE STUDIO, INTO ANOTHER PROGRAM.
//
// A browser drags an <img> as a link to its URL, and an address on 127.0.0.1 means nothing to
// Photoshop, Explorer, Discord or Blender. Only the desktop shell can hand the OS a real file, so
// a picture's drag is passed across: the shell drags the original file when the picture is one on
// disk, and a copy of the picture's bytes when it is not (a thumbnail, a generated sheet).
//
// One listener for every picture in the app, so no image component has to remember to opt in.
// A picture inside something the app itself drags (a tab, a pane, a tree row) is left alone: those
// drags carry their own data and must keep working.

type Bridge = { startDrag?: (info: { url: string; name: string }) => void };

function nameOf(img: HTMLImageElement): string {
  try {
    const u = new URL(img.currentSrc || img.src, location.href);
    const p = u.searchParams.get("path") || u.searchParams.get("name") || "";
    const base = (p || decodeURIComponent(u.pathname)).split(/[\\/]/).pop() || "";
    if (base && /\.[A-Za-z0-9]{2,5}$/.test(base)) return base;
    return (img.alt && /\.[A-Za-z0-9]{2,5}$/.test(img.alt) ? img.alt.split(/[\\/]/).pop() : "") || base || "image";
  } catch {
    return "image";
  }
}

export function installNativeImageDrag(): void {
  if (typeof document === "undefined") return;
  document.addEventListener("dragstart", (ev) => {
    const t = ev.target as Element | null;
    if (!t || !(t instanceof HTMLImageElement)) return;
    if (t.closest('[draggable="true"]') && t.getAttribute("draggable") !== "true") return;
    if (t.closest("[data-no-native-drag]")) return;
    const url = t.currentSrc || t.src;
    if (!url || url.startsWith("blob:")) return;
    const name = nameOf(t);
    const bridge = (window as unknown as { studioBridge?: Bridge }).studioBridge;
    if (bridge && typeof bridge.startDrag === "function") {
      ev.preventDefault();
      bridge.startDrag({ url: new URL(url, location.href).href, name });
      return;
    }
    // A plain browser window: Chrome saves a drag with DownloadURL to the folder it is dropped on.
    try {
      const abs = new URL(url, location.href).href;
      ev.dataTransfer?.setData("DownloadURL", `application/octet-stream:${name}:${abs}`);
    } catch { /* the default link drag stays */ }
  }, true);
}
