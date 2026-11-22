/*
 * UI SCALE: one design, every resolution (the /uistart skill).
 *
 * Design the UI at a reference frame (landscape 1280x720; portrait 432x768, a phone held upright) and write every UI size
 * in rem. This script sets the root font size so that 1rem = 16 design px in the current window:
 *
 *   s = clamp(min(width / ref.w, height / ref.h) * boost, min, max)      root font-size = 16 * s px
 *
 * `boost` is `touchBoost` on a touch screen held sideways (a phone in landscape is a desktop-shaped frame at half the
 * size, and its keys must still take a thumb), else 1.
 *
 * It also writes, on <html>:
 *   --ui-s   the scale number (for a canvas or 3D layer that wants it)
 *   --ui-w   the visible width in CSS px
 *   --ui-h   the visible height in CSS px (use it for full-height layers: 100vh lies on phones)
 *   classes  ui-portrait or ui-landscape (an arrangement switch, never a size switch)
 *            ui-touch when the main pointer is coarse
 * and sends a `uiscale` event on window with { s, w, h, portrait } after each change.
 *
 * No dependencies. Plain ES module; `ui-scale.d.ts` gives TypeScript its types.
 */

const DEFAULTS = {
  landscape: { w: 1280, h: 720 },
  portrait: { w: 432, h: 768 },
  /* At 0.6, 1rem is 9.6 px: the smallest body text a game frame (CrazyGames' 825x419) should draw. */
  min: 0.6,
  max: 2.5,
  touchBoost: 1.4,
  base: 16,
};

/**
 * Start the scale. Call once, before the first UI render. Returns a function that stops it.
 * @param {Partial<typeof DEFAULTS>} [options]
 * @returns {() => void}
 */
export function startUiScale(options = {}) {
  const o = { ...DEFAULTS, ...options };
  const root = document.documentElement;
  let last = '';

  const apply = () => {
    const vv = window.visualViewport;
    const w = Math.max(1, Math.round(vv ? vv.width : window.innerWidth));
    const h = Math.max(1, Math.round(vv ? vv.height : window.innerHeight));
    const portrait = h > w;
    const ref = portrait ? o.portrait : o.landscape;
    let coarse = false;
    try {
      coarse = window.matchMedia('(pointer: coarse)').matches;
    } catch {
      /* no matchMedia: a fine pointer */
    }
    const boost = coarse && !portrait ? o.touchBoost : 1;
    const s = Math.min(o.max, Math.max(o.min, Math.min(w / ref.w, h / ref.h) * boost));
    const sig = `${w}x${h}|${coarse}`;
    if (sig === last) return;
    last = sig;
    root.style.fontSize = `${(o.base * s).toFixed(3)}px`;
    root.style.setProperty('--ui-s', s.toFixed(4));
    root.style.setProperty('--ui-w', `${w}px`);
    root.style.setProperty('--ui-h', `${h}px`);
    root.classList.toggle('ui-portrait', portrait);
    root.classList.toggle('ui-landscape', !portrait);
    root.classList.toggle('ui-touch', coarse);
    window.dispatchEvent(new CustomEvent('uiscale', { detail: { s, w, h, portrait } }));
  };

  apply();
  const on = () => apply();
  window.addEventListener('resize', on);
  window.addEventListener('orientationchange', on);
  document.addEventListener('fullscreenchange', on);
  window.visualViewport?.addEventListener('resize', on);
  return () => {
    window.removeEventListener('resize', on);
    window.removeEventListener('orientationchange', on);
    document.removeEventListener('fullscreenchange', on);
    window.visualViewport?.removeEventListener('resize', on);
  };
}

/**
 * The largest banner that fits a slot `room` CSS px wide in a window `winH` px high, or null.
 * Banners never scale: their sizes are the ad network's. Order: largest first.
 * @param {number} room
 * @param {number} winH
 * @param {{ w: number, h: number, minWinH?: number }[]} [choices]
 */
export function pickBanner(room, winH, choices = [
  { w: 728, h: 90, minWinH: 700 },
  { w: 468, h: 60, minWinH: 560 },
  { w: 320, h: 50, minWinH: 0 },
]) {
  for (const c of choices) if (c.w <= room && winH >= (c.minWinH ?? 0)) return { w: c.w, h: c.h };
  return null;
}
