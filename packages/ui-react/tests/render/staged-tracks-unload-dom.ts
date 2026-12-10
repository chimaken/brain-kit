// happy-dom registration for the staged-tracks leave-guard test; a sibling of
// `dom.ts` for the reason `ask-user-dom.ts` states: that module's body runs
// once per process, so each render test file registers its own DOM and
// unregisters it in `afterAll`. Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";

/** Registers happy-dom; called at import and again by a repeated evaluation of the test file. */
export function registerStagedTracksUnloadDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  enterActEnvironment();
}

registerStagedTracksUnloadDom();

export async function unregisterStagedTracksUnloadDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) {
      await GlobalRegistrator.unregister();
    }
  } finally {
    restoreActEnvironment();
  }
}
