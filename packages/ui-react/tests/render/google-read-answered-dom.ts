// happy-dom registration for the Google answered-read render tests (#5215); a
// sibling of `dom.ts` for the reason `ask-user-dom.ts` states. Import it
// FIRST, before any component module.
//
// The file also runs the host's Google read path in-process, whose loopback
// MCP fixture is a `Bun.serve` that must answer with Bun's own `Response`:
// happy-dom's fetch and abort classes are put back to Bun's after registration, and the
// host's own calls use Bun's fetch (`nativeFetch`).
// `unregister` restores whatever registration replaced.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";

const native = {
  Response: globalThis.Response,
  Request: globalThis.Request,
  Headers: globalThis.Headers,
  AbortController: globalThis.AbortController,
  AbortSignal: globalThis.AbortSignal,
};
/** Bun's own fetch, for the host's loopback calls; the page keeps happy-dom's. */
export const nativeFetch = globalThis.fetch;

export function registerGoogleReadAnsweredDom(): void {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: "http://localhost/" });
  Object.assign(globalThis, native);
  enterActEnvironment();
}

registerGoogleReadAnsweredDom();

export async function unregisterGoogleReadAnsweredDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) await GlobalRegistrator.unregister();
  } finally {
    restoreActEnvironment();
  }
}
