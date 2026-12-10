/// <reference types="@vitest/browser-playwright" />
/**
 * The Gmail standing-permission lists' targets under each native pointer
 * (#4212), Settings › Google's (#4218), and the turn journal's Undo (#4217).
 *
 * Every story's play measures every control's visible box and touch target
 * from real geometry, the `::after` that `.bk-hit` draws included, and probes
 * 1px inside each edge of the target. The Storybook projects run Chromium
 * with a fine pointer, where a reaching control gains no reach (#3252), so the
 * allowance list's Revoke shows its 44px touch target only here: rail-coarse
 * and rail-mixed launch Chromium with a native coarse pointer, and rail-fine
 * keeps the fine one. Each story runs as written, play included, after the
 * pointer premise is asserted.
 */
import { clearAllMocks } from "storybook/test";
import { beforeEach, expect, inject, test } from "vitest";

import * as allowances from "../../stories/google/GoogleAllowanceList.stories.js";
import * as approvals from "../../stories/google/GoogleApprovalList.stories.js";
import * as disconnect from "../../stories/google/GoogleDisconnectFlow.stories.js";
import * as journalUndo from "../../stories/google/GoogleJournalUndo.stories.js";
import * as policy from "../../stories/google/GooglePolicyControls.stories.js";
import * as settings from "../../stories/google/GoogleSettingsSection.stories.js";
import * as training from "../../stories/google/GoogleTrainingConfirmations.stories.js";

declare module "vitest" {
  interface ProvidedContext {
    railPointer: "fine" | "coarse" | "mixed";
  }
}

interface Runnable {
  run: (context?: { globals?: Record<string, unknown> }) => Promise<void>;
}

const stories = (module: Record<string, unknown>) =>
  Object.entries(module).filter(
    (entry): entry is [string, Runnable] =>
      typeof (entry[1] as Runnable | undefined)?.run === "function",
  );

beforeEach(() => {
  // A play asserts its own calls; Storybook clears the spies between stories,
  // and `run()` alone does not.
  clearAllMocks();
});

for (const [family, module] of [
  ["approvals", approvals],
  ["allowances", allowances],
  // Settings › Google (#4218): its Remove, Withdraw, Confirm… and disconnect controls reach under each pointer too.
  ["settings", settings],
  ["policy", policy],
  ["training", training],
  ["disconnect", disconnect],
  // The turn journal's Undo (#4217, #5599): its 44px reach measured under each native pointer.
  ["journal undo", journalUndo],
] as const) {
  for (const [name, story] of stories(module)) {
    test(`google ${family}: ${name}`, async () => {
      const mode = inject("railPointer");
      expect(matchMedia("(any-pointer: coarse)").matches, "native coarse pointer premise").toBe(
        mode !== "fine",
      );
      await story.run();
    });
  }
}
