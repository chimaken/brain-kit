/**
 * Failing-first regression tests for #5146:
 * - `doctor --fix` omitting `"deps"` / `"mcp"` from `fixesApplied` when `bun install` or `claude mcp add` fails.
 * - `doctor` distinguishing a failing/timed-out `claude mcp list` from `"brain MCP server not registered"`.
 * - `doctor` bounding `gh repo view --json visibility` with a watchdog timeout.
 * - `installGitHooks` checking `git config core.hooksPath` exit status before returning `{ installed: true }`.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { checkPrivacy, doctorCommand } from "../src/cli/commands/doctor";
import { installGitHooks } from "../src/cli/hooks-util";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness";
import { git } from "./git-fixture";

const REAL_GIT = Bun.which("git")!;
const ORIGINAL_PATH = process.env.PATH ?? "";
const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  while (temps.length > 0) cleanup(temps.pop()!);
});

describe("doctor --fix and installGitHooks subprocess exit codes (#5146)", () => {
  test("doctor --fix omits deps from fixesApplied when bun install exits non-zero", async () => {
    const root = makeTempBrain();
    temps.push(root);
    rmSync(join(root, "node_modules"));
    const config = join(root, "brain.config.ts");
    const source = readFileSync(config, "utf8");
    const importLine = 'import { defineConfig } from "@schlessera/brain";\n';
    writeFileSync(
      config,
      `const defineConfig = <T,>(value: T): T => value;\n${source.slice(importLine.length)}`,
    );
    writeFileSync(
      join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: { brain: { command: "bun", args: ["node_modules/.bin/brain", "mcp"] } },
      }),
    );
    git(root, "init", "-q", "-b", "main");

    const bin = tempDir("odysseus-failing-bun-");
    writeFileSync(
      join(bin, "bun"),
      [
        "#!/bin/sh",
        "for last; do :; done",
        'if [ "$last" = install ]; then echo "simulated bun install failure" >&2; exit 1; fi',
        `exec '${process.execPath}' "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "bun"), 0o755);

    const env = { PATH: `${bin}:${keylessEnv(root).PATH}` };
    const fixed = await runCli(root, ["doctor", "--fix", "--json"], env);
    expect(fixed.code, fixed.stderr).toBe(0);
    const body = JSON.parse(fixed.stdout) as { fixesApplied?: string[] };
    expect(body.fixesApplied ?? []).not.toContain("deps");
    expect(fixed.stderr).toContain("deps fix failed");
  }, 60_000);

  test("doctor --fix omits mcp from fixesApplied when claude mcp add exits non-zero", async () => {
    const root = makeTempBrain();
    temps.push(root);
    git(root, "init", "-q", "-b", "main");

    const home = tempDir("odysseus-doctor-home-");
    const bin = tempDir("odysseus-failing-claude-");
    writeFileSync(
      join(bin, "claude"),
      [
        "#!/bin/sh",
        'if [ "$1 $2" = "mcp list" ]; then exit 0; fi',
        'if [ "$1 $2" = "mcp add" ]; then echo "simulated mcp add failure" >&2; exit 1; fi',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "claude"), 0o755);

    const env = { HOME: home, PATH: `${bin}:${keylessEnv(root).PATH}` };
    const fixed = await runCli(root, ["doctor", "--fix", "--json"], env);
    expect(fixed.code, fixed.stderr).toBe(0);
    const body = JSON.parse(fixed.stdout) as { fixesApplied?: string[] };
    expect(body.fixesApplied ?? []).not.toContain("mcp");
    expect(fixed.stderr).toContain("mcp fix failed");
  }, 60_000);

  test("doctor distinguishes a failing claude mcp list probe from 'brain MCP server not registered' and doctor --fix does not run claude mcp add", async () => {
    const root = makeTempBrain();
    temps.push(root);
    const home = tempDir("odysseus-mcp-probe-home-");
    const bin = tempDir("odysseus-mcp-probe-bin-");
    const log = join(bin, "claude-calls.log");
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho "daemon crashed" >&2\nexit 2\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);

    const env = { HOME: home, PATH: `${bin}:${keylessEnv(root).PATH}` };
    const res = await runCli(root, ["doctor", "--json"], env);
    expect(res.code, res.stderr).toBe(0);
    const body = JSON.parse(res.stdout) as {
      checks: Array<{ id: string; status: string; detail: string; fix?: string }>;
    };
    const mcp = body.checks.find((c) => c.id === "mcp");
    expect(mcp).toBeDefined();
    expect(mcp!.status).toBe("warn");
    expect(mcp!.detail).not.toBe("brain MCP server not registered");
    expect(mcp!.detail).toContain("could not check MCP registration");
    expect(mcp!.fix).toBeUndefined();

    // Indeterminate probe failure must not cause `doctor --fix` to mutate MCP registration or re-probe.
    rmSync(log, { force: true });
    const fixed = await runCli(root, ["doctor", "--fix", "--json"], env);
    expect(fixed.code, fixed.stderr).toBe(0);
    const fixedBody = JSON.parse(fixed.stdout) as { fixesApplied?: string[] };
    expect(fixedBody.fixesApplied ?? []).not.toContain("mcp");
    const recorded = readFileSync(log, "utf8").trim().split("\n");
    expect(recorded).toEqual(["mcp list"]);
  });

  test("installGitHooks does not report installed=true when git config core.hooksPath exits non-zero", () => {
    const root = makeTempBrain();
    temps.push(root);
    git(root, "init", "-q", "-b", "main");

    const bin = tempDir("odysseus-failing-git-config-");
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/sh",
        'case " $* " in',
        '  *" config core.hooksPath .githooks "*)',
        '    echo "error: could not lock config file" >&2',
        "    exit 4",
        "    ;;",
        "esac",
        `exec "${REAL_GIT}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);

    process.env.PATH = `${bin}:${ORIGINAL_PATH}`;
    const result = installGitHooks(root);
    expect(result.installed).toBe(false);
    expect(result.hooksPath).toBeNull();
    expect(result.skipped).toContain("could not lock config file");
  });

  test("doctor privacy check bounds gh repo view with a watchdog timeout", async () => {
    const root = makeTempBrain();
    temps.push(root);
    writeFileSync(
      join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: { brain: { command: "bun", args: ["node_modules/.bin/brain", "mcp"] } },
      }),
    );
    git(root, "init", "-q", "-b", "main");
    git(root, "remote", "add", "origin", "https://example.invalid/ithaca/voyage.git");

    const bin = tempDir("odysseus-hanging-gh-");
    writeFileSync(join(bin, "gh"), '#!/bin/sh\nsleep 2\nprintf \'{"visibility":"PRIVATE"}\\n\'\n');
    chmodSync(join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}:${ORIGINAL_PATH}`;

    // Verify doctor passes a bounded timeout to Bun.spawnSync for `gh repo view`.
    let seenTimeout: unknown;
    const orig = Bun.spawnSync;
    const spy = spyOn(Bun, "spawnSync").mockImplementation(((
      cmd: unknown,
      opts?: Record<string, unknown>,
    ) => {
      if (Array.isArray(cmd) && cmd[0] === "gh") {
        seenTimeout = opts?.timeout;
        return {
          exitCode: 0,
          signalCode: null,
          success: true,
          stdout: Buffer.from('{"visibility":"PRIVATE"}\n'),
          stderr: Buffer.alloc(0),
        } as unknown as ReturnType<typeof Bun.spawnSync>;
      }
      return orig(
        cmd as Parameters<typeof Bun.spawnSync>[0],
        opts as Parameters<typeof Bun.spawnSync>[1],
      );
    }) as typeof Bun.spawnSync);
    const logs: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      await doctorCommand.run(["--json"], {
        brain: {
          root,
          dbPath: join(root, ".brain-index", "brain.db"),
          config: null,
          configPath: join(root, "brain.config.ts"),
          modules: [],
          taxonomy: buildTaxonomy({}),
        },
        json: true,
      });
    } finally {
      logSpy.mockRestore();
      spy.mockRestore();
    }
    expect(typeof seenTimeout).toBe("number");
    expect(seenTimeout as number).toBeGreaterThan(0);
    const report = JSON.parse(logs.join("\n")) as { checks: Array<{ id: string; status: string }> };
    expect(report.checks.find((c) => c.id === "privacy")?.status).toBe("pass");

    // And verify an actual hanging `gh` subprocess terminates within the watchdog timeout.
    const start = performance.now();
    const timedOut = checkPrivacy(root, 150);
    const elapsed = performance.now() - start;
    expect(timedOut.status).toBe("warn");
    expect(timedOut.detail).toContain("SIGTERM");
    expect(elapsed).toBeLessThan(1_500);
  });
});
