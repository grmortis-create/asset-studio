// The Windows notifications. Each one remembers the project it is about, so a click opens that
// project and not only the window. Electron comes in as arguments: tests/turnendnotice.test.ts
// runs this file without it.
const KEEP = 30;

function noticeBoard({ Notification, icon, open }) {
  // Held here on purpose: a Notification that nothing points to can be garbage collected while it
  // is still on the screen, and then its click does nothing.
  const live = new Set();
  return ({ title, body, path }) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: String(title).slice(0, 120),
      body: String(body || "").slice(0, 400),
      icon,
      silent: false,
    });
    n.on("click", () => { live.delete(n); open(typeof path === "string" ? path : ""); });
    live.add(n);
    if (live.size > KEEP) live.delete(live.values().next().value);
    n.show();
  };
}

module.exports = { noticeBoard };
