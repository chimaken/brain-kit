// happy-dom registration for the load failure report tests (#5464); a
// sibling of `dom.ts` for the reason `ask-user-dom.ts` states: that module's
// body runs once per process, so each render test file registers its own DOM
// and unregisters it in `afterAll`. Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

const ACT_FLAG = "IS_REACT_ACT_ENVIRONMENT";
/**
 * React's act flag as the first registration found it, until the fixture is
 * unregistered: its whole property descriptor, or `undefined` when there was
 * none. A second registration keeps what the first one found.
 */
let found: { descriptor: PropertyDescriptor | undefined } | null = null;

export function registerLoadReportsDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost/" });
  }
  found ??= { descriptor: Object.getOwnPropertyDescriptor(globalThis, ACT_FLAG) };
  Object.defineProperty(globalThis, ACT_FLAG, {
    value: true,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

registerLoadReportsDom();

export async function unregisterLoadReportsDom(): Promise<void> {
  if (GlobalRegistrator.isRegistered) {
    // Drain React callbacks before removing the globals they still read.
    await act(async () => {});
    await GlobalRegistrator.unregister();
  }
  if (!found) return;
  // The flag goes back exactly as it was found, or goes if it was not there.
  if (found.descriptor) Object.defineProperty(globalThis, ACT_FLAG, found.descriptor);
  else delete (globalThis as Record<string, unknown>)[ACT_FLAG];
  found = null;
}
