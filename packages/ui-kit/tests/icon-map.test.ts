/**
 * The icon map is the one place in the kit that names an icon, and a wrong
 * name there fails silently: lucide renders nothing and the component still
 * lays out a correctly-sized empty box. Three assertions turn that whole class
 * of failure into a red build.
 *
 * It also pins the key and glyph counts (the port shipped 78 over 76, then 79 over 77; D52 added
 * eight session-state keys, 87 over 85; Discovery adds loading, 88 over 86; framed diagrams add enlarge, 89 over 87; the voice surface adds speaker, mic-off and interrupt, 92 over 90; Discard draft adds backspace, 93 over 91; the markup editor adds pen, arrow, ellipse, text, undo, redo, erase, zoom-in, zoom-out and fit, 103 over 101; the GitHub components add ten object and review keys, six of them new glyphs, 113 over 107; the Gmail components add star, 114 over 108; the Gmail approval cards add mail, trash and hidden-copy, 117 over 111; the chat policy disc adds two, 119 over 113) — so a key lost in a merge is caught, and the
 * two deprecated aliases stay repointed at their canonical exports.
 */

import { describe, expect, test } from "bun:test";
import * as lucide from "lucide-react";

import { ICONS } from "../src/primitives/Icon.js";

describe("icon map", () => {
  const entries = Object.entries(ICONS);

  test("every semantic key resolves to a real lucide-react export", () => {
    const exported = new Set(Object.values(lucide as Record<string, unknown>));
    const unresolved = entries.filter(([, glyph]) => !exported.has(glyph)).map(([key]) => key);
    expect(unresolved).toEqual([]);
  });

  test("all 119 keys survive, over 113 distinct glyphs", () => {
    // Two pairs are aliases — deny/dismiss and settings/filter — and four
    // GitHub keys reuse a session-state glyph (pr-closed/cancel,
    // issue-closed/finished, not-planned/unreachable, review-pending/unproven).
    // They render identically today but mean different things, and collapsing
    // them would leave a future icon set unable to tell them apart.
    expect(entries.length).toBe(119);
    expect(new Set(entries.map(([, glyph]) => glyph)).size).toBe(113);
    expect(ICONS.loading).toBe(lucide.LoaderCircle);
    expect(ICONS.enlarge).toBe(lucide.Expand);
    expect(ICONS.backspace).toBe(lucide.Delete);
    expect(ICONS.deny).toBe(ICONS.dismiss);
    expect(ICONS.settings).toBe(ICONS.filter);
  });

  test("the two deprecated aliases point at canonical exports", () => {
    // `more-horizontal` and `bar-chart-3` still resolve in 0.460, but only
    // through aliases lucide has deprecated. Mapping to the canonical exports
    // is what stops a future lucide major silently blanking two icons.
    expect(ICONS.more).toBe(lucide.Ellipsis);
    expect(ICONS.health).toBe(lucide.ChartColumn);
    expect(lucide.Ellipsis).not.toBe(lucide.ChartColumn);
  });
});
