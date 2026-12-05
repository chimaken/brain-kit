// Register before component imports; contain globals like the other render suites.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

/** Registers happy-dom; called at import and again by a repeated evaluation of the test file. */
export function registerDurableActionsDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}

registerDurableActionsDom();

export async function unregisterDurableActionsDom(): Promise<void> {
  if (GlobalRegistrator.isRegistered) {
    await act(async () => {});
    await GlobalRegistrator.unregister();
  }
}
