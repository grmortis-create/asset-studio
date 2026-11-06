"""Keep the user's mouse: a page in the Studio's hidden browser must never capture the real cursor.

PROVED 2026-10-13 (data/tmp/uifix/pointer_lock_probe.py): Chrome --headless=new on Windows still has
hidden native windows, and a page that calls requestPointerLock() - every first-person or mouse-look
game does, on its first click - makes Windows confine the REAL cursor to that hidden window's
rectangle (GetClipCursor went from the whole desktop to 23,154-942,1009: about a third of the main
screen). The user could not leave that box until Alt+Tab took the focus away. Agents click into
games all the time (live input, reviews, forge), so it happened whenever one was working.

The guard replaces the page's pointer-lock API before any of its scripts run (it rides
Page.addScriptToEvaluateOnNewDocument with the other shims, so it covers every frame): the lock is
granted in the page's own eyes - pointerLockElement, the pointerlockchange event, exitPointerLock all
behave - so a game that waits for the lock starts as it would for a player, but the browser itself is
never asked, so Windows never clips the cursor. Mouse input the agent sends through CDP still arrives.
"""

NO_POINTER_LOCK = r"""
;(() => {
  if (window.__studioNoPointerLock) return;
  window.__studioNoPointerLock = true;
  let locked = null;
  const fire = (type) => { try { document.dispatchEvent(new Event(type)); } catch (e) {} };
  try {
    Element.prototype.requestPointerLock = function () {
      locked = this;
      Promise.resolve().then(() => fire('pointerlockchange'));
      return Promise.resolve();
    };
  } catch (e) {}
  try {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      configurable: true, get() { return locked && locked.isConnected ? locked : null; },
    });
  } catch (e) {}
  try {
    Document.prototype.exitPointerLock = function () {
      if (!locked) return;
      locked = null;
      Promise.resolve().then(() => fire('pointerlockchange'));
    };
  } catch (e) {}
})();
"""
