import { expect, test } from "bun:test";
import { resolve } from "node:path";

// Chromium picks LCD or grayscale text per composited layer, so a baseline
// taken in one mode fails a later pass drawn in the other (#5291). Every
// Chromium browser turns LCD text off; WebKit takes no Chromium flags.
test("every Chromium browser instance draws text without LCD antialiasing", () => {
  // Load the runner's real config in its own runtime; importing it into the
  // root compiler would add the separately owned Vite config to that graph.
  // An instance's own provider overrides its project's, so each instance is
  // read with the provider it actually launches.
  const probe = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
    import config from "./packages/ui-kit/vitest.config.ts";
    console.log(JSON.stringify(config.test.projects.flatMap(project => (project.test.browser?.instances ?? []).map(instance => ({
      project: project.test.name,
      browser: instance.browser,
      args: (instance.provider ?? project.test.browser.provider)?.options?.launchOptions?.args ?? [],
    })))));
  `,
    ],
    { cwd: resolve(import.meta.dir, ".."), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  expect(probe.exitCode, probe.stderr.toString()).toBe(0);
  const instances = JSON.parse(probe.stdout.toString()) as Array<{
    project: string;
    browser: string;
    args: string[];
  }>;
  const chromium = instances.filter((instance) => instance.browser === "chromium");
  const webkit = instances.filter((instance) => instance.browser === "webkit");
  // Fourteen today: two story themes, three rail pointers and nine named
  // projects. A listing that lost them would pass the loop below with nothing in it.
  expect(chromium.length).toBeGreaterThanOrEqual(14);
  expect(webkit.length).toBeGreaterThanOrEqual(1);
  for (const instance of chromium)
    expect(instance.args, `${instance.project} launches Chromium with LCD text off`).toContain(
      "--disable-lcd-text",
    );
  for (const instance of webkit)
    expect(instance.args, `${instance.project} passes no Chromium flag to WebKit`).not.toContain(
      "--disable-lcd-text",
    );
});
