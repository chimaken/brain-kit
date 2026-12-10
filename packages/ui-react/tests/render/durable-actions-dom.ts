// Register before component imports; contain globals like the other render suites.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

/** Registers happy-dom; called at import and again by a repeated evaluation of the test file. */
export function registerDurableActionsDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  enterActEnvironment();
}

registerDurableActionsDom();

export async function unregisterDurableActionsDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) {
      await act(async () => {});
      await GlobalRegistrator.unregister();
    }
  } finally {
    restoreActEnvironment();
  }
}
