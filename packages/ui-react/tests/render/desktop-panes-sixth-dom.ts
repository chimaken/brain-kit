// happy-dom registration for the sixth-pass desktop-pane render tests, a sibling of
// `dom.ts` on purpose: that module's body runs once per process, so a second
// test file importing it after another render file has unregistered would get no
// DOM. This module is imported by `desktop-panes-sixth.test.tsx` alone, so its body runs
// exactly when that file loads, and the file's `afterAll` unregisters again
// before the next test file — the same containment contract, kept per file.
// Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

/** Registers happy-dom; runs on import, and again when a repeated evaluation of the test file calls it (./dom.ts, point 3). */
export function registerDesktopPanesDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  enterActEnvironment();
}

registerDesktopPanesDom();

export async function unregisterDesktopPanesDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) {
      // Drain React callbacks before removing the globals they still read.
      await act(async () => {});
      await GlobalRegistrator.unregister();
    }
  } finally {
    restoreActEnvironment();
  }
}
