// Register before component imports; contain globals like the other render suites.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";

/** Registers happy-dom; called at import and again by a repeated evaluation of the test file. */
export function registerRefusedRepliesDom(): void {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
  enterActEnvironment();
}

registerRefusedRepliesDom();

export async function unregisterRefusedRepliesDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) await GlobalRegistrator.unregister();
  } finally {
    restoreActEnvironment();
  }
}
