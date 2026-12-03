import { expect, test } from "bun:test";
import { resolve } from "node:path";

// Chromium picks LCD or grayscale text per composited layer, so a baseline
// taken in one mode fails a later pass drawn in the other (#5291). Every
// Chromium project turns LCD text off; WebKit takes no Chromium flags.
test("every Chromium browser project draws text without LCD antialiasing", () => {
  // Load the runner's real config in its own runtime; importing it into the
  // root compiler would add the separately owned Vite config to that graph.
  const probe = Bun.spawnSync([process.execPath, "-e", `
    import config from "./packages/ui-kit/vitest.config.ts";
    console.log(JSON.stringify(config.test.projects.map(project => ({
      name: project.test.name ?? project.test.browser?.instances?.[0]?.browser,
      browsers: (project.test.browser?.instances ?? []).map(instance => instance.browser),
      args: project.test.browser?.provider?.options?.launchOptions?.args ?? [],
    }))));
  `], { cwd: resolve(import.meta.dir, ".."), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(probe.exitCode, probe.stderr.toString()).toBe(0);
  const projects = JSON.parse(probe.stdout.toString()) as Array<{ name: string; browsers: string[]; args: string[] }>;
  const chromium = projects.filter(project => project.browsers.includes("chromium"));
  const webkit = projects.filter(project => project.browsers.includes("webkit"));
  // Two story themes, three rail pointers and the named projects: a listing
  // that lost them would pass the check below with nothing in it.
  expect(chromium.length).toBeGreaterThanOrEqual(12);
  expect(webkit.length).toBeGreaterThanOrEqual(1);
  for (const project of chromium) expect(project.args, `${project.name} launches Chromium with LCD text off`).toContain("--disable-lcd-text");
  for (const project of webkit) expect(project.args, `${project.name} passes no Chromium flag to WebKit`).not.toContain("--disable-lcd-text");
});
