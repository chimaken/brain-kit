import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maintenanceLaunch } from "../src/server/maintenance-worker.js";
import { workerCommand } from "../src/server/worker-launcher.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const hostEnv = {
  PATH: "/usr/bin:/bin",
  GITHUB_TOKEN: "odysseus-generic-git-token",
  BRAIN_UI_SYNC_GITHUB_TOKEN: "odysseus-sync-git-token",
  BRAIN_UI_SKILLS_GITHUB_TOKEN: "odysseus-skills-git-token",
  BRAIN_UI_GITHUB_TOOLS_TOKEN: "odysseus-github-tools-token",
  BRAIN_UI_MODULE_GITHUB_TOKEN: "odysseus-module-github-token",
  OPENAI_API_KEY: "odysseus-provider-key",
};

for (const credentials of [true, false]) {
  test(`${credentials ? "credentialed" : "credential-free"} SDK maintenance strips every host Git credential`, () => {
    const env = { ...hostEnv };
    const launch = maintenanceLaunch({
      brainPath: "/odysseus/brain",
      command: ["/bin/true"],
      env,
      credentials,
    });
    expect(
      launch.env.BRAIN_UI_SKILLS_GITHUB_TOKEN,
      "SDK_MAINTENANCE_SKILLS_TOKEN_ABSENT",
    ).toBeUndefined();
    expect(launch.env.GITHUB_TOKEN).toBeUndefined();
    expect(launch.env.BRAIN_UI_SYNC_GITHUB_TOKEN).toBeUndefined();
    expect(
      launch.env.BRAIN_UI_GITHUB_TOOLS_TOKEN,
      "SDK_MAINTENANCE_GITHUB_TOOLS_TOKEN_ABSENT",
    ).toBeUndefined();
    expect(
      launch.env.BRAIN_UI_MODULE_GITHUB_TOKEN,
      "SDK_MAINTENANCE_MODULE_GITHUB_TOKEN_ABSENT",
    ).toBeUndefined();
    if (credentials) expect(launch.env.OPENAI_API_KEY).toBe(hostEnv.OPENAI_API_KEY);
    else expect(launch.env.OPENAI_API_KEY).toBeUndefined();
    expect(env).toEqual(hostEnv);
  });
}

for (const maintenance of [false, true]) {
  test(`direct ${maintenance ? "maintenance" : "agent"} worker launch strips host Git credentials`, () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-worker-git-credentials-"));
    roots.push(root);
    const brain = join(root, "brain");
    mkdirSync(brain);
    const program = `console.log(JSON.stringify({ skills: process.env.BRAIN_UI_SKILLS_GITHUB_TOKEN ?? null,
      generic: process.env.GITHUB_TOKEN ?? null, sync: process.env.BRAIN_UI_SYNC_GITHUB_TOKEN ?? null,
      tools: process.env.BRAIN_UI_GITHUB_TOOLS_TOKEN ?? null, provider: process.env.OPENAI_API_KEY }));`;
    const argv = workerCommand({
      brainPath: brain,
      command: [process.execPath, "--config=/dev/null", "--no-env-file", "-e", program],
      env: hostEnv,
      ...(maintenance
        ? { maintenance: { credentials: true, network: true, readPaths: [process.execPath] } }
        : {}),
    });
    const result = Bun.spawnSync(argv, {
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(
      JSON.parse(result.stdout.toString()),
      "DIRECT_WORKER_HAS_ONLY_ITS_PROVIDER_CREDENTIAL",
    ).toEqual({
      skills: null,
      generic: null,
      sync: null,
      tools: null,
      provider: hostEnv.OPENAI_API_KEY,
    });
  });
}

test("every host-view worker covers /etc/environment, where a container keeps the cron runner's credentials (#4259)", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-worker-etc-environment-"));
  roots.push(root);
  const brain = join(root, "brain");
  mkdirSync(brain);
  for (const maintenance of [
    undefined,
    { credentials: false, network: false, readPaths: [process.execPath] },
  ]) {
    const argv = workerCommand({
      brainPath: brain,
      command: ["/bin/true"],
      env: { PATH: "/usr/bin:/bin" },
      ...(maintenance ? { maintenance } : {}),
    });
    const covered = argv.some(
      (arg, i) =>
        arg === "--ro-bind" && argv[i + 1] === "/dev/null" && argv[i + 2] === "/etc/environment",
    );
    // A host without the file has nothing to cover.
    expect(covered, `ETC_ENVIRONMENT_COVERED: ${maintenance ? "maintenance" : "agent"}`).toBe(
      existsSync("/etc/environment"),
    );
  }
});

test("a runtime or read path cannot take the module GitHub relay's mount point (#4259)", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-worker-relay-mount-"));
  roots.push(root);
  const brain = join(root, "brain");
  mkdirSync(brain);
  expect(
    () =>
      workerCommand({
        brainPath: brain,
        command: ["/bin/true"],
        env: { PATH: "/usr/bin:/bin" },
        maintenance: {
          credentials: false,
          network: false,
          readPaths: [process.execPath, "/run/brain-github"],
        },
      }),
    "RELAY_MOUNT_RESERVED",
  ).toThrow();
});
