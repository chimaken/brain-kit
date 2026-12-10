// happy-dom registration for the image markup render test, a sibling of
// `ask-user-dom.ts` on purpose: a registration module's body runs once per
// process, so a second test file sharing one gets no DOM when an earlier file
// in the same worker has already unregistered it. This module is imported by
// `image-markup.test.tsx` alone, so its body runs exactly when that file
// loads, and the file's `afterAll` unregisters again before the next file.
// A repeated run of the test file (`--rerun-each`) evaluates the file again
// but not this module, so the file calls `registerImageMarkupDom` itself too.
// Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

/** Registers happy-dom; called at import and again by a repeated evaluation of the test file. */
export function registerImageMarkupDom(): void {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
  enterActEnvironment();
}

registerImageMarkupDom();

export async function unregisterImageMarkupDom(): Promise<void> {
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
