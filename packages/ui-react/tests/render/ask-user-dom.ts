// happy-dom registration for the ask-user render tests, a sibling of
// `dom.ts` on purpose: that module's body runs once per process, so a second
// test file importing it after `render-smoke` has unregistered would get no
// DOM. This module is imported by `ask-user.test.tsx` alone, so its body runs
// exactly when that file loads, and the file's `afterAll` unregisters again
// before the next test file — the same containment contract, kept per file.
// Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

/** Registers happy-dom; called at import and again by a repeated evaluation of the test file. */
export function registerAskUserDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  enterActEnvironment();
}

registerAskUserDom();

export async function unregisterAskUserDom(): Promise<void> {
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
