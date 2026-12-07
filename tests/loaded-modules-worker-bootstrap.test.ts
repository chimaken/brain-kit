/**
 * What the trusted worker bootstraps load before they refuse or `execve`
 * (#4796). Every worker launch starts `worker-entry.ts`, every egress launch
 * `egress-worker-entry.ts`, and every SSH connection a worker opens
 * `egress-connect.ts`: none of them may load the protocol module, the safety
 * schemas, the host-side egress proxy or zod. Observed with
 * `tests/helpers/loaded-modules.ts`; each case first proves a module the run
 * must have loaded is listed, so an absence is evidence.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runLoadedModules } from "./helpers/loaded-modules";

const cwd = `${import.meta.dir}/..`;
const env = { PATH: process.env.PATH ?? "" };
const SDK = "packages/ui-sdk/src/";
// The bootstraps and the egress proxy moved to the host runtime (#5256).
const HOST = "packages/host-runtime/src/";

const zod = (modules: string[]) => modules.filter((path) => path.includes("node_modules/zod/"));
const run = (argv: string[]) => runLoadedModules(argv, { cwd, env });
const imported = (file: string) => run(["-e", `await import(${JSON.stringify(`./${file}`)})`]);

describe("worker bootstraps load no protocol, safety schema or zod", () => {
  test("worker-entry.ts refuses a launch without a payload having loaded none of them", async () => {
    // The helper's standard streams are not FIFOs, so the bootstrap refuses at
    // its descriptor check, after its static imports, and writes nothing.
    const result = await run([`${HOST}server/worker-entry.ts`]);
    expect(result.code).toBe(1);
    expect(result.modules).toContain(`${SDK}config/env.ts`);
    for (const file of ["protocol.ts", "schemas.ts", "safety.ts", "server/backend.ts"])
      expect(result.modules).not.toContain(`${SDK}${file}`);
    expect(result.modules).not.toContain(`${HOST}server/egress-proxy.ts`);
    expect(zod(result.modules)).toEqual([]);
  });

  test("egress-worker-entry.ts and egress-connect.ts refuse without arguments having loaded no proxy, safety schema or zod", async () => {
    const entry = await run([`${HOST}server/egress-worker-entry.ts`]);
    expect(entry.code).toBe(1);
    expect(entry.stderr).toContain("Egress bootstrap requires an absolute executable");
    const connect = await run([`${HOST}server/egress-connect.ts`]);
    expect(connect.code).toBe(2);
    expect(connect.stderr).toContain("usage: egress-connect <host> <port>");
    for (const result of [entry, connect]) {
      expect(result.modules).not.toContain(`${HOST}server/egress-proxy.ts`);
      expect(result.modules).not.toContain(`${SDK}safety.ts`);
      expect(zod(result.modules)).toEqual([]);
      expect(result.modules).toContain(`${HOST}server/egress-paths.ts`);
    }
  });

  test("the module that defines attachMaintenanceTemp loads no protocol, safety schema or zod", async () => {
    const result = await imported(`${HOST}server/maintenance-temp-budget.ts`);
    expect(result.code).toBe(0);
    expect(result.modules).toContain(`${HOST}server/maintenance-temp-budget.ts`);
    for (const file of ["protocol.ts", "schemas.ts", "safety.ts"])
      expect(result.modules).not.toContain(`${SDK}${file}`);
    expect(zod(result.modules)).toEqual([]);
  });

  test("protocol.ts loads neither the safety schemas nor zod", async () => {
    const result = await imported(`${SDK}protocol.ts`);
    expect(result.code).toBe(0);
    expect(result.modules).toContain(`${SDK}protocol.ts`);
    expect(result.modules).not.toContain(`${SDK}safety.ts`);
    expect(zod(result.modules)).toEqual([]);
  });
});

describe("the legacy-workspaces helper child loads no SDK barrel (#5307)", () => {
  // The module `prepareWorkerSandboxSteps` hands its helper child, read from
  // the launcher itself so a change of target is what this test measures.
  const launcher = readFileSync(`${cwd}/${HOST}server/worker-launcher.ts`, "utf8");
  const targets = [
    ...launcher.matchAll(
      /Bun\.resolveSync\("(\.\/[^"]+)", import\.meta\.dir\);\s*const program = `[^`]*resolveWorkspacesMount/g,
    ),
  ].map((match) => match[1]);

  test("the child's import chain stays narrow and still answers", async () => {
    expect(targets).toHaveLength(1);
    const module = Bun.resolveSync(targets[0]!, `${cwd}/${HOST}server`);
    const brain = realpathSync(mkdtempSync(join(tmpdir(), "brain-legacy-workspaces-")));
    try {
      // The child's own program, argv, working directory and empty environment.
      const program = `import {resolveWorkspacesMount} from ${JSON.stringify(module)}; console.log(JSON.stringify(resolveWorkspacesMount(process.argv[1],undefined,true)));`;
      const result = await runLoadedModules(["--no-env-file", "--eval", program, brain], {
        cwd: "/",
        env: {},
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        writable: false,
        reason: "workspaces/ does not exist",
        missing: true,
      });
      expect(result.modules).toContain(relative(realpathSync(cwd), module));
      for (const file of ["internal.ts", "server/index.ts"])
        expect(result.modules).not.toContain(`${SDK}${file}`);
      // 165 modules before the runtime left the SDK (#5299); the leaf loads 4.
      expect(result.modules.length).toBeLessThanOrEqual(165);
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });
});
