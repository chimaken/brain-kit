// happy-dom registration for the answer-suggestions render tests; a sibling
// of `dom.ts` for the reason `ask-user-dom.ts` states: that module's body runs
// once per process, so each render test file registers its own DOM and
// unregisters it in `afterAll`. Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

/** Registers happy-dom; runs on import, and again when a repeated evaluation of the test file calls it (./dom.ts, point 3). */
export function registerAnswerSuggestionsDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  enterActEnvironment();
}

registerAnswerSuggestionsDom();

export async function unregisterAnswerSuggestionsDom(): Promise<void> {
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
