/**
 * A runner stop that lands in real Chrome (#5043).
 *
 * The CI runner stops a test worker when its sibling fails (`runCommands`,
 * scripts/ci-runner.ts). Here the worker is a real `bun test` file whose live
 * case waits on a browser it launched through the shared helper
 * (tests/helpers/browser-launch.ts), as a navigation waits for its page to
 * load, and the sibling fails once that case is live. The stop must end the
 * worker: no `(fail)` line for the live case or the next one, and no Chrome
 * left running after it. With the libraries' default signal handlers, the
 * worker lived on with its browser closed, and both cases failed with
 * "Target page, context or browser has been closed" or "Target closed".
 * The job output carries the runner's stop receipt, naming the worker and
 * the sibling whose failure stopped it, before the worker's end.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDirs } from "../../tests/helpers/temp";
import { until } from "../../tests/helpers/until";

const ROOT = resolve(import.meta.dir, "../..");
const executablePath = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((path) => path && existsSync(path));
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("The runner's browser stop proof requires real Chrome");
if (!executablePath) console.warn("SKIPPING the runner's browser stop proof: no Chrome.");

const tempDir = tempDirs();
const leftovers: string[] = [];
afterEach(() => {
  for (const marker of leftovers.splice(0))
    for (const pid of chromeWith(marker)) process.kill(pid, "SIGKILL");
});

/** Processes whose command line carries `marker`: the browser this run launched, and nothing else. */
function chromeWith(marker: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(marker)) pids.push(Number(entry));
    } catch {
      /* The process exited while it was read. */
    }
  }
  return pids;
}

/** A browser test file: its live case waits on the browser until the stop ends it, and the next case opens a page. */
function workerFile(dir: string): string {
  const file = join(dir, "browser-worker.ts");
  const path = (specifier: string) => JSON.stringify(Bun.resolveSync(specifier, ROOT));
  writeFileSync(
    file,
    `import { afterAll, beforeAll, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { chromium } from ${path("playwright")};
import puppeteer from ${path("puppeteer-core")};
import { launchTestBrowser, launchTestPuppeteer } from ${path("./tests/helpers/browser-launch.ts")};
import { watchdogMs } from ${path("./scripts/test-deadlines.ts")};

const { STOP_LIBRARY: library, STOP_CHROME: executablePath, STOP_READY: ready, STOP_MARKER: marker } = process.env;
const options = { executablePath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", \`--brain-stop-marker=\${marker}\`] };
const timeout = watchdogMs(30_000);
let wait: () => Promise<unknown>, next: () => Promise<unknown>, close: () => Promise<void>;
beforeAll(async () => {
  if (library === "puppeteer") {
    const browser = await launchTestPuppeteer(puppeteer, options);
    const page = await browser.newPage();
    wait = () => page.waitForFunction(() => false, { timeout }); next = () => browser.newPage(); close = () => browser.close();
  } else {
    const browser = await launchTestBrowser(chromium, options);
    const page = await (await browser.newContext()).newPage();
    wait = () => page.waitForFunction(() => false, undefined, { timeout }); next = async () => (await browser.newContext()).newPage(); close = () => browser.close();
  }
});
afterAll(() => close?.());

test("the live case", async () => {
  writeFileSync(ready!, "live");
  await wait();
});
test("the next case", async () => { await next(); });
`,
  );
  return file;
}

/** Runs the two commands as the unit job runs its two workers, with the runner's default cleanup grace. */
function runner(dir: string, library: "playwright" | "puppeteer", marker: string) {
  const ready = join(dir, "ready");
  const commands = [
    {
      name: "browser worker",
      argv: [process.execPath, "test", "--timeout", "60000", workerFile(dir)],
      env: {
        STOP_LIBRARY: library,
        STOP_CHROME: executablePath!,
        STOP_READY: ready,
        STOP_MARKER: marker,
      },
    },
    {
      name: "failing sibling",
      argv: [
        process.execPath,
        "-e",
        `
      import { existsSync, watch } from "node:fs";
      watch(${JSON.stringify(dir)}, () => { if (existsSync(${JSON.stringify(ready)})) process.exit(1); });
      if (existsSync(${JSON.stringify(ready)})) process.exit(1);`,
      ],
    },
  ];
  const script = join(dir, "coordinator.ts");
  writeFileSync(
    script,
    `import { runCommands } from ${JSON.stringify(join(ROOT, "scripts/ci-runner.ts"))};
    try { await runCommands(${JSON.stringify(commands)}, ${JSON.stringify(ROOT)}); }
    catch (error) { console.error((error as Error).message); process.exitCode = 1; }`,
  );
  return {
    ready,
    child: Bun.spawn([process.execPath, script], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CI_COMMAND_RECEIPTS: join(dir, "receipts.jsonl") },
    }),
  };
}

describe.skipIf(!executablePath || process.platform !== "linux")(
  "a worker the runner stops mid-case in real Chrome",
  () => {
    for (const library of ["playwright", "puppeteer"] as const) {
      test(`${library}: the stop ends the worker without a failure line, and its browser with it`, async () => {
        const dir = tempDir("ci-runner-browser-"),
          marker = crypto.randomUUID();
        leftovers.push(marker);
        const { ready, child } = runner(dir, library, marker);
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        const output = `${stdout}\n${stderr}`;
        expect(existsSync(ready), `the worker reached its live case\n${output}`).toBe(true);
        expect(code, output).toBe(1);
        expect(stderr, "the sibling's failure stays the job's failure").toContain(
          "failing sibling failed (1)",
        );
        expect(
          output.split("\n").filter((line) => /\(fail\)|has been closed|Target closed/.test(line)),
          "STOPPED_WORKER_FALLOUT",
        ).toEqual([]);
        type Printed = { event: string; name: string; failed?: string; signal?: string | null };
        const printed: Printed[] = stdout
          .split("\n")
          .filter((line) => line.startsWith("BRAIN_CHECK_COMMAND "))
          .map((line) => JSON.parse(line.slice("BRAIN_CHECK_COMMAND ".length)));
        expect(
          printed.map(({ event, name, failed, signal }): Printed => ({
            event,
            name,
            failed,
            signal,
          })),
          "STOP_RECEIPT_IN_JOB_OUTPUT",
        ).toEqual([
          { event: "start", name: "browser worker" },
          { event: "start", name: "failing sibling" },
          { event: "finish", name: "failing sibling", signal: null },
          { event: "stop", name: "browser worker", failed: "failing sibling", signal: "SIGTERM" },
          {
            event: "interrupted",
            name: "browser worker",
            signal: library === "playwright" ? "SIGTERM" : null,
          },
        ]);
        const worker = readFileSync(join(dir, "receipts.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((receipt) => receipt.name === "browser worker");
        expect(
          worker.map((receipt) => receipt.event),
          "the runner stopped the worker before it finished",
        ).toEqual(["start", "stop", "interrupted"]);
        await until(
          () => chromeWith(marker).length === 0,
          () => `Chrome outlived its stopped worker: ${chromeWith(marker).join(", ")}`,
          10_000,
        );
      }, 120_000);
    }
  },
);
