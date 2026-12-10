// happy-dom registration for the policy voice-receipt render test, a sibling of
// `dom.ts` for the reason `slide-panel-dom.ts` states: that module's body
// runs once per process, so each render test file registers its own DOM and
// unregisters it in `afterAll`. Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

/** Whether this fixture created the DOM, and so may remove it. */
let ownsDom = false;

/**
 * Register the DOM and React's act environment. The module body does it
 * once, for the component imports that follow; a repeated run of the file
 * (`--rerun-each`, the determinism job) reuses the loaded modules, so the
 * file registers again before its tests through this.
 */
export function registerPolicyVoiceDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
    ownsDom = true;
  }
  enterActEnvironment();
}
registerPolicyVoiceDom();

/** Remove the DOM this fixture created and restore the act environment's exact descriptor. */
export async function unregisterPolicyVoiceDom(): Promise<void> {
  try {
    if (ownsDom && GlobalRegistrator.isRegistered) {
      // Drain React callbacks before removing the globals they still read.
      await act(async () => {});
      await GlobalRegistrator.unregister();
      ownsDom = false;
    }
  } finally {
    restoreActEnvironment();
  }
}
