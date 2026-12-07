// happy-dom registration for the dictation wake-lock render tests; each render
// test file registers and unregisters its own DOM in beforeAll/afterAll so
// `--rerun-each` repetitions re-register cleanly after afterAll unregisters.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

export function registerDictationWakeLockDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  enterActEnvironment();
}

registerDictationWakeLockDom();

export async function unregisterDictationWakeLockDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) {
      await act(async () => {});
      await GlobalRegistrator.unregister();
    }
  } finally {
    restoreActEnvironment();
  }
}
