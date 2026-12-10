import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { watchdogMs } from "../test-deadlines";

const script = resolve(import.meta.dir, "../ci-seed-build.sh");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A checkout whose `bun` is a stand-in recording its pid, its child's pid and its arguments. */
function checkout(build: string) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-seed-build-"));
  roots.push(root);
  mkdirSync(join(root, "bin"));
  writeFileSync(
    join(root, "bin/bun"),
    `#!/usr/bin/env bash\necho "$$" > "${root}/build.pid"\necho "$*" > "${root}/build.args"\n${build}\n`,
    { mode: 0o755 },
  );
  const run = (phase: string, env: Record<string, string> = {}) => {
    const child = Bun.spawnSync(["bash", script, phase], {
      cwd: root,
      env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: child.exitCode, out: new TextDecoder().decode(child.stdout) };
  };
  return { root, run };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("the build beside setup runs `bun run build --jobs=2` and its wait reports the exit and log (#5808)", () => {
  const { root, run } = checkout('echo "Building packages/ithaca..."\nexit 3');
  expect(run("start").code).toBe(0);
  const waited = run("wait");
  expect(waited.code, "A_FAILED_SEED_NEVER_FAILS_THE_JOB").toBe(0);
  expect(waited.out).toContain("Building packages/ithaca...");
  expect(waited.out, "EXIT_REPORTED").toContain("Workspace build beside setup exited 3");
  expect(readFileSync(join(root, "build.args"), "utf8").trim()).toBe("run build --jobs=2");
});

test("a build that outlives its wait is stopped with everything it started (#5808)", () => {
  const { root, run } = checkout(
    `sleep 300 &\necho "$!" > "${"$"}(dirname "$0")/../sleep.pid"\nwait`,
  );
  expect(run("start").code).toBe(0);
  const until = performance.now() + watchdogMs(10_000);
  while (!existsSync(join(root, "sleep.pid")) && performance.now() < until) Bun.sleepSync(10);
  const build = Number(readFileSync(join(root, "build.pid"), "utf8")),
    sleeper = Number(readFileSync(join(root, "sleep.pid"), "utf8"));
  expect(alive(build) && alive(sleeper)).toBe(true);
  const waited = run("wait", { SEED_BUILD_WAIT_SECONDS: "1" });
  expect(waited.code).toBe(0);
  expect(waited.out).toContain("did not finish");
  const stopped = performance.now() + watchdogMs(10_000);
  while ((alive(build) || alive(sleeper)) && performance.now() < stopped) Bun.sleepSync(10);
  expect(alive(build), "BUILD_STOPPED").toBe(false);
  expect(alive(sleeper), "WHOLE_SESSION_STOPPED").toBe(false);
});
