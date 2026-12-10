/**
 * The one way a test launches a real browser (#5043).
 *
 *   import { launchTestBrowser, launchTestPuppeteer } from "../../../tests/helpers/browser-launch";
 *   browser = await launchTestBrowser(chromium, { executablePath, headless: true, args });
 *   chrome = await launchTestPuppeteer(puppeteer, { executablePath, headless: true, args });
 *
 * By default Playwright and Puppeteer handle SIGTERM and SIGHUP by closing
 * every browser the process launched, and they do not exit. When the CI runner
 * stops a test worker because its sibling failed (`runCommands`,
 * `scripts/ci-runner.ts`), the worker lives on with its browser closed under
 * the live case. The case and the next one fail with "Target page, context or
 * browser has been closed", which is fallout of the stop, not a finding. Both
 * helpers turn those two handlers off, so a stop signal ends the worker
 * instead. SIGINT keeps the libraries' own handler, which closes the browser
 * and exits.
 *
 * Chrome does not outlive the worker either. Playwright talks to it over a
 * pipe, and Chrome exits when the pipe closes. Puppeteer talks over a port and
 * starts Chrome in its own process group, so Chrome would keep running after
 * the worker died. A Puppeteer launch therefore makes SIGTERM and SIGHUP exit
 * the worker at once: `process.exit` runs Puppeteer's exit listener, which
 * kills each browser's process group, and no test code runs in between.
 *
 * Both take the launcher the test imports, so this file loads neither library.
 * `scripts/checks/check-test-helpers.ts` refuses a direct launch in a test file.
 */
import type { Browser, BrowserType, LaunchOptions } from "playwright";
import type {
  Browser as PuppeteerBrowser,
  LaunchOptions as PuppeteerLaunchOptions,
  PuppeteerNode,
} from "puppeteer-core";

/** The library handlers a test launch turns off. */
const STOP_HANDLERS_OFF = { handleSIGTERM: false, handleSIGHUP: false } as const;

/** Launches a Playwright browser (`chromium`, `firefox` or `webkit`) whose stop signals end the worker. */
export function launchTestBrowser(
  launcher: BrowserType,
  options: LaunchOptions = {},
): Promise<Browser> {
  return launcher.launch({ ...options, ...STOP_HANDLERS_OFF });
}

/** Launches a Puppeteer browser whose stop signals end the worker and its browser. */
export function launchTestPuppeteer(
  launcher: PuppeteerNode,
  options: PuppeteerLaunchOptions = {},
): Promise<PuppeteerBrowser> {
  exitOnStop();
  return launcher.launch({ ...options, ...STOP_HANDLERS_OFF });
}

// One pair of listeners per process, however often a file is evaluated.
const EXIT_ON_STOP = Symbol.for("brain-kit.test-browser-launch.exit-on-stop");

function exitOnStop(): void {
  const state = globalThis as { [EXIT_ON_STOP]?: true };
  if (state[EXIT_ON_STOP]) return;
  state[EXIT_ON_STOP] = true;
  // 128 plus the signal number, as a shell reports a process the signal ended.
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGHUP", () => process.exit(129));
}
