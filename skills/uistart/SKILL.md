---
name: uistart
description: "/uistart — start (or convert) a game or web app UI that scales itself to every resolution from ONE design: one reference frame, one scale number, rem units, anchored HUD, one menu frame, fixed-size ad slots, and an automatic size sweep with real scrollbars. Use at the start of a new project, or to move an existing UI off per-resolution media queries."
disable-model-invocation: true
metadata:
  category: ui-ux
  created: 2026-11-19
  updated: 2026-11-19
  confidence: verified
  source: experience
---

# /uistart — one UI design for every resolution

The goal: design every menu ONE time, and let the UI scale itself to any window, so a
review at 825x419, 1091x570, 125% browser zoom or 2560x1440 finds nothing to fix.

Where this comes from: a CrazyGames game whose UI used fixed pixel sizes plus a media query
for each size range. Every new menu needed new rules per size, every fix for one size broke
another, and four review rounds failed on cropped menus, needless scrollbars and overlaps.
The method below removes that class of work.

## The method in one paragraph

Design the whole UI at a reference frame (landscape 1280x720; portrait 432x768, a phone held
upright). A small script (`template/ui-scale.js`) computes ONE number,
`s = min(width / 1280, height / 720)` (times 1.4 on a touch screen held sideways), and sets the
root font size to `16 * s` px. Every UI size is written in `rem`
(1rem = 16 design px). When the window changes, only `s` changes, and everything grows or
shrinks together, so proportions never break. A menu that fits at 1280x720 fits at every size.

## The rules (all of them are MUSTs)

1. **One reference frame per orientation.** Landscape 1280x720, portrait 432x768 (a phone held
   upright). Never design at the developer's own monitor size. A phone held sideways uses the
   landscape design with the touch boost (x1.4), so its keys still take a thumb.
2. **All UI sizes in `rem`.** Text, buttons, gaps, borders, radii, icons, menu widths and
   heights, HUD offsets. `px` is allowed ONLY for: 1-2 px hairlines, ad banner slots
   (rule 9), and the minimum text floor (rule 8).
3. **No size media queries.** No `@media (max-width: …)` or `(max-height: …)` for sizes. The
   ONE switch is orientation: the classes `ui-portrait` / `ui-landscape` on `<html>`, set by
   the script, for a different ARRANGEMENT (not different sizes). `(pointer: coarse)` /
   a `ui-touch` class may change hit-target sizes only.
4. **Anchor every HUD element to a corner or an edge** (`.ui-tl .ui-tr .ui-bl .ui-br .ui-tc
   .ui-bc .ui-cl .ui-cr` in `template/ui-scale.css`), with the safe margin
   `--ui-pad` plus `env(safe-area-inset-*)`. Elements in one anchor stack in a flex row or
   column, never absolutely positioned against each other, so two can never overlap. On a
   wider screen than the reference, the extra space stays in the middle for the game.
5. **One menu frame for every menu** (`.ui-menu`): head, scrolling body, foot, optional ad
   slot. Width `min(<N>rem, 100%)`, height capped by the layer. ONLY the body scrolls; the
   head, the close button and the foot are always visible. All menus use the same frame
   sizes, so one banner container fits all of them (CrazyGames asks for that).
6. **Scale limits.** `s` is clamped (default 0.6 to 2.5). Below the floor, the menu body
   scrolls instead of shrinking further.
7. **Boxes grow with their words.** A key or chip has a `min-width`, not a fixed `width`, and
   padding in rem, so a longer label widens it instead of spilling out (the sweep reports SPILL).
8. **A text floor.** Body text and key labels are at least 1rem (9.6 px at the smallest scale).
   Smaller text uses `font-size: max(0.75rem, 11px)` (`.ui-small`). No text under 9.5 CSS px at
   any size: the sweep reports it.
9. **Ads never scale.** Banner sizes are fixed (728x90, 468x60, 320x50, 300x250). Give them a
   fixed `px` slot that the scaled menu leaves free (`.ui-menu-ad`), pick the largest
   banner that fits the frame's width, and draw NOTHING of our own round it (no background,
   no "advertisement" label: CrazyGames rejects both). Keep 10-15 px between a banner and
   any clickable key.
10. **The 3D view is not the UI.** The scale changes UI only. Never lower the canvas pixel
   ratio or the 3D resolution to make the UI fit.
11. **Touch targets** at least `max(2.75rem, 40px)` high on touch (`.ui-touch`).
12. **A test hook** in dev builds: `window.__ui = { menus: [...], open(name), close() }`, so
    the sweep can open every menu by itself.
13. **The sweep runs after every UI change**, not after a review (below).

## What /uistart does

When the user types `/uistart`:

1. **Read the project.** Stack (plain HTML, Vite + TS, React, PlayCanvas/Three over a
   canvas), where the UI lives, the target platform (CrazyGames, Poki, a website, mobile).
   For an existing UI, list its px sizes and size media queries: that is the migration list.
2. **Copy the templates** into the project (paths to suit it):
   - `template/ui-scale.js` + `template/ui-scale.d.ts` -> e.g. `src/ui/ui-scale.js`
   - `template/ui-scale.css` -> e.g. `src/ui/ui-scale.css`
   - `template/dev-frames.html` -> the project root as a DEV page (not in the build;
     Vite builds only `index.html` unless told otherwise)
   - `scripts/ui_sweep.py` -> e.g. `tools/ui_sweep.py`
   - `template/demo.html` shows every piece working; use it as the reference example.
3. **Start the scale before the first UI render:** `import { startUiScale } from './ui-scale.js'; startUiScale();`
4. **Build the HUD in anchors and every menu in `.ui-menu`.** Sizes in rem only.
5. **Add the test hook** (rule 12).
6. **Run the sweep** and fix every report until it is clean:
   `python -I tools/ui_sweep.py --url http://localhost:5173/ --out ui-sweep`
7. **For an existing project:** convert one screen at a time (HUD first, then the menu frame,
   then each menu), and run the sweep after each one. Delete each old size media query as
   its screen moves to rem.

## The sizes to test (the sweep's default list)

| Frame | Why |
|---|---|
| 825x419 | CrazyGames' smallest game frame |
| 896x463 at 125% | CrazyGames page on a 1366x768 Chromebook at 125% zoom |
| 1091x570 | the same Chromebook at 100% |
| 1241x657 | CrazyGames' QA page frame on a 1920x1080 screen |
| 1280x720, 1366x768, 1920x1080, 2560x1440 | common full-screen desktops |
| 844x390 and 390x844 (pixel ratio 3, touch) | a phone in landscape and portrait |
| 1024x768 (touch) | a tablet |

Browser zoom is a different CSS size at a different pixel ratio. The script handles it
because it reads CSS px. Test 125% as 896x463 at device scale 1.25.

## Traps found the hard way

- **Playwright hides scrollbars by default** (`--hide-scrollbars`). Every check that passed
  there missed real scrollbars that a reviewer saw. The sweep launches Chromium with
  `ignore_default_args=["--hide-scrollbars"]`. Do the same in every UI test.
- **A sideways scroller's own bar adds height.** A horizontal strip with a 14 px scrollbar
  pushed its parent 11 px over, and a second, upright bar appeared beside it. Give such a
  strip `scrollbar-gutter`/padding room for its bar, or a `flex: 1; min-height: 0` slot.
- **A body that overflows by no more than its bottom padding** must not show a bar: only
  empty padding is out of sight. The sweep reports it as NEEDLESS.
- **`100vh` on phones** includes the hidden address bar. The script reads
  `visualViewport` and writes `--ui-h`; use `var(--ui-h)` for full-height layers.
- **`transform: scale()` on a fixed-size UI box** blurs text at non-integer scales and
  leaves dead margins on wide screens. Use rem scaling, not a scaled box.
- **Two absolutely positioned keys will collide** the day one gets a longer label. Stack
  them in one anchor.
- **Z-order:** short-lived messages (toasts) stand above hints and keys, not under them.
- **A menu's own keyboard shortcuts** must not switch to another menu while a menu is open
  (pointer lock and focus get confused); the open menu's own key and Esc close it.

## Files in this skill

- `template/ui-scale.js`, `template/ui-scale.d.ts` — the scale script (no dependencies).
- `template/ui-scale.css` — anchors, the menu frame, the ad slot, text floor, touch sizes.
- `template/demo.html` — a working page with a HUD and a menu, to copy from.
- `template/dev-frames.html` — the game in a frame of each review size, plus real full screen.
- `scripts/ui_sweep.py` — the automatic size sweep (needs Python + Playwright Chromium).
