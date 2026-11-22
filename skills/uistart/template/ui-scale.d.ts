/** Types for `ui-scale.js` (the /uistart skill). */

export interface UiFrame {
  w: number;
  h: number;
}

export interface UiScaleOptions {
  /** The landscape reference frame, CSS px. Default 1280 x 720. */
  landscape: UiFrame;
  /** The portrait reference frame, CSS px: a phone held upright. Default 432 x 768. */
  portrait: UiFrame;
  /** The smallest scale. Below it, menus scroll instead of shrinking. Default 0.6 (1rem = 9.6 px). */
  min: number;
  /** The scale's factor on a touch screen held sideways (a phone in landscape). Default 1.4. */
  touchBoost: number;
  /** The largest scale. Default 2.5. */
  max: number;
  /** Design px in one rem. Default 16. */
  base: number;
}

export interface UiScaleDetail {
  s: number;
  w: number;
  h: number;
  portrait: boolean;
}

/** Start the scale; call once before the first UI render. Returns a function that stops it. */
export function startUiScale(options?: Partial<UiScaleOptions>): () => void;

/** The largest banner that fits `room` CSS px of width in a window `winH` px high, or null. */
export function pickBanner(
  room: number,
  winH: number,
  choices?: { w: number; h: number; minWinH?: number }[],
): { w: number; h: number } | null;

declare global {
  interface WindowEventMap {
    uiscale: CustomEvent<UiScaleDetail>;
  }
}
