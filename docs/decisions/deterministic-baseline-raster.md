# Chromium baselines draw grayscale text at full painted scale

**2026-12-03, maintainer ruling on [#5291](https://github.com/schlessera/brain-kit/issues/5291).**

## Decision

- **Every Chromium browser project turns LCD text off.** The projects launch
  through `chromiumProvider`, which adds `chromiumTextArgs`, that is
  `--disable-lcd-text` (`chromiumProvider`, `packages/ui-kit/vitest.config.ts`).
  The diagram parity receipts list it among the launch arguments. WebKit takes no
  Chromium flags and keeps the bare provider.
  `tests/visual-text-raster.test.ts` refuses a Chromium project without it.
- **The subject baselines are captured at full painted scale.**
  `subjects.visual.tsx` grows the outer page so Vitest never scales its
  tester iframe, and every capture helper asserts the scale first
  (`expectFullScale`, `packages/ui-kit/tests/visual/subjects.visual.tsx`).
- **The baselines were re-recorded in the pinned container**, so each one is
  taken in the one mode the browsers now draw.

The maintainer's words: force the same rendering everywhere, redo baselines as
needed, and reach a deterministic state no matter what.

## Why

`browser_determinism` repeats a changed spec in one browser process: each pass
opens a new page, and the browser, its storage and the Node-side command state
carry over. Two defects showed only from the second pass of
`subjects.visual.tsx`, measured in
`mcr.microsoft.com/playwright:v1.63.0-noble` on four CPUs with four burners.

- **Text antialiasing.** Chromium picks LCD subpixel or grayscale text per
  composited layer. The `screen: chat answer, light` and `screen: run detail,
  light` baselines were grayscale; the second pass drew the same glyphs with
  LCD fringes, 8,053 and 8,917 pixels apart against a budget of about 240
  (hosted run 47164542454, and the same 8,053 locally). A count of orange-then-
  blue fringe pairs went from 431 to 2,636. Most other baselines were LCD, so
  no single mode was already the norm.
- **A scaled capture.** Vitest fits its iframe into the outer page with
  `scale(min(1, container / frame))`. Playwright's 1280×720 page held the
  default 414×896 frame at 0.8036, so a capture ended in a partly covered pixel
  column. With LCD text off, that column blended with the white page outside in
  one pass (124–142 grey) and not in the next (the screen's own 11–14): 720
  pixels on every dark screen, which alone failed the budget.

With both fixed, five passes under load passed on main and on the #5290 tree
that first failed. Each pass ran its full 120 or 160 tests.

## What the re-recording changed

- **819 of the 850 Chromium baselines** moved when LCD text went off: 551 in
  ui-kit and 268 in ui-react. Each was compared with its predecessor: same size,
  LCD colour gone from the changed pixels, and glyph-edge-only differences
  after a 3×3 blur, except the cases below.
- **47 subject baselines are now 1:1** (for example 333×720 to 414×896); the
  other 80 subjects were already full scale.
- **Changes that are not the text mode:**
  - the dark `screen:` subjects lost the grey right-edge column above;
  - `storage-breakdown-all-1280` (both themes) now draws the header sparkline
    long and blue, as main's own configuration already did; the old baseline
    was stale inside its tolerance;
  - `tool-row-320` (both themes) caught its running icon at a different
    rotation phase. That animation is unchanged and stays within tolerance.

## Not chosen

- **Re-recording only the two failing screens.** A grayscale baseline in a
  browser free to choose LCD moves the flake to the other side.
- **Raising `TOLERANCE`.** It was measured against the noise floor
  (`subjects.visual.tsx`) and would let the defects it exists for through.
- **Reduced motion for `subjects`.** The two screens are the only ones with a
  live `breathe` dot, an infinite opacity animation, which may be what changes
  the layer. The project's isolation check pins `no-preference`, and the text
  flag removes the mode choice whatever the layer tree does, so the trigger was
  not isolated further.
