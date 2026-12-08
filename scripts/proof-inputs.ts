/** Checkout identities and browser spec discovery shared by the planner, the
 * proof jobs and the merge path. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { git } from "./lib/git";
import { parse } from "./lib/source";

export interface Spec {
  project: string;
  file: string;
}
export interface Checkout {
  sha: string;
  tree: string;
  parents: string[];
}
/** Read the default projects from the runner without executing it. */
export function defaultBrowserProjects(root: string): string[] {
  const runner = "scripts/visual.mjs";
  const source = parse(runner, readFileSync(join(root, runner), "utf8"));
  const selection = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find(
      (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === "projects",
    )?.initializer;
  const defaults =
    selection &&
    ts.isConditionalExpression(selection) &&
    ts.isArrayLiteralExpression(selection.whenFalse)
      ? selection.whenFalse.elements
      : undefined;
  if (!defaults?.length) throw new Error("Unknown browser project selection");
  return defaults.map((project) => {
    if (!ts.isStringLiteral(project)) throw new Error("Unknown browser project selection");
    return project.text;
  });
}

export function checkout(root: string, ref = "HEAD"): Checkout {
  const [sha, tree, ...parents] = git(root, ["show", "-s", "--format=%H %T %P", ref], {
    error: "Cannot inspect proof Git inputs: ",
  })
    .trim()
    .split(" ");
  if (!sha || !tree) throw new Error("Missing immutable checkout identity");
  return { sha, tree, parents };
}
export function normalizeInventory(value: unknown, root?: string): Spec[] {
  if (!Array.isArray(value) || !value.length || value.length > 5000)
    throw new Error("Missing or unbounded browser discovery");
  const specs = value
    .map((item: { project?: unknown; projectName?: unknown; file?: unknown }) => {
      const project = String(item.project ?? item.projectName ?? "").replace(
        / \((?:chromium|webkit)\)$/,
        "",
      );
      const file = root
        ? relative(root, String(item.file)).replaceAll("\\", "/")
        : String(item.file);
      if (
        !project ||
        !file.startsWith("packages/") ||
        file.includes("..") ||
        /[\r\n\0]/.test(file + project)
      )
        throw new Error("Invalid browser discovery identity");
      return { project, file };
    })
    .sort((a, b) =>
      a.project < b.project
        ? -1
        : a.project > b.project
          ? 1
          : a.file < b.file
            ? -1
            : a.file > b.file
              ? 1
              : 0,
    );
  if (new Set(specs.map((s) => `${s.project}::${s.file}`)).size !== specs.length)
    throw new Error("Duplicate browser discovery");
  if (JSON.stringify(specs).length > 60000)
    throw new Error("Unbounded browser discovery inventory");
  return specs;
}
/** Drain both native pipes without retaining arbitrarily large warning output. */
async function discoveryOutput(stream: ReadableStream<Uint8Array>) {
  let bytes = 0,
    tail = Buffer.alloc(0);
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    tail = Buffer.concat([tail, chunk.subarray(Math.max(0, chunk.byteLength - 1000))]).subarray(
      -1000,
    );
  }
  return { bytes, tail: tail.toString("utf8") };
}
function inventoryPublication(output: string) {
  try {
    const stat = statSync(output);
    return {
      present: true,
      bytes: stat.size,
      // Identify a published inventory without logging its paths or retaining an unbounded file.
      ...(stat.isFile() && stat.size <= 1024 * 1024
        ? { sha256: createHash("sha256").update(readFileSync(output)).digest("hex") }
        : {}),
    };
  } catch {
    return { present: false };
  }
}

/** --filesOnly reaches Vitest's glob API without importing/collecting test suites.
 * The fixed 30 s wall-clock cap covers local/hosted child exit and pipe drains.
 * #2326 measured cold discovery at 14,811 ms in the pinned offline two-CPU image:
 * approximately 2x that observation, not a guarantee under arbitrary starvation.
 * #2380's option A keeps this hard maximum; tests inject short native deadlines.
 */
export async function browserInventory(root: string, deadlineMs = 30000): Promise<Spec[]> {
  const output = join(root, "tmp", `proof-browser-inventory-${process.pid}.json`);
  mkdirSync(dirname(output), { recursive: true });
  rmSync(output, { force: true });
  const started = performance.now();
  let timedOut = false;
  const p = Bun.spawn(
    ["node", "../../node_modules/vitest/vitest.mjs", "list", "--filesOnly", `--json=${output}`],
    {
      cwd: join(root, "packages/ui-kit"),
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
      // The supported opt-out avoids unawaited Storybook telemetry retry timers
      // retaining this file-only child after JSON publication. It changes no projects.
      env: { ...process.env, CI: "true", STORYBOOK_DISABLE_TELEMETRY: "1" },
    },
  );
  // Own just this discovery session: retry/worker descendants may retain its pipes
  // after the leader exits. Killing only the leader would leave the drain unbounded.
  let completed = false,
    stopped = false,
    cleanupError: string | undefined;
  const stopDiscovery = () => {
    if (completed || stopped) return;
    stopped = true;
    if (process.platform !== "win32") {
      try {
        process.kill(-p.pid, "SIGKILL");
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH")
          cleanupError = String(error).slice(-1000);
      }
    }
    if (p.exitCode === null && !p.signalCode) {
      try {
        p.kill("SIGKILL");
      } catch (error) {
        cleanupError = String(error).slice(-1000);
      }
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stopDiscovery();
  }, deadlineMs);
  let stdout = { bytes: 0, tail: "" },
    stderr = { bytes: 0, tail: "" };
  try {
    const results = await Promise.all([
      discoveryOutput(p.stdout),
      discoveryOutput(p.stderr),
      p.exited,
    ]);
    completed = true; // Reaped leader and EOF on both pipes: the owned lifetime has ended.
    [stdout, stderr] = results;
    const code = results[2];
    clearTimeout(timer);
    if (timedOut || code || p.signalCode)
      throw new Error("Native discovery process did not complete successfully");
    // Vitest's file channel is JSON.stringify + writeFileSync. Console output
    // may contain colored diagnostics; it is not the machine envelope.
    const inventory = normalizeInventory(await Bun.file(output).json(), root);
    const defaults = defaultBrowserProjects(root);
    const expected = [...defaults, "ui-react-layout", "ui-react-endurance"].sort();
    const actual = [...new Set(inventory.map((spec) => spec.project))].sort();
    if (
      new Set(expected).size !== expected.length ||
      JSON.stringify(actual) !== JSON.stringify(expected)
    )
      throw new Error("Unknown or missing browser project discovery");
    return inventory;
  } catch (error) {
    stopDiscovery();
    await p.exited;
    // The leader's CPU time against wall time names the starved phase (#4149):
    // CPU near the deadline is slow discovery; far below it, the host withheld
    // CPU or I/O. Involuntary switches and load average corroborate contention.
    // Bun reports these as BigInt despite its `number` types; reading them never
    // replaces the discovery failure this receipt explains.
    let cpu: { userMs: number; systemMs: number; involuntarySwitches: number } | null = null;
    try {
      const usage = p.resourceUsage();
      if (usage)
        cpu = {
          userMs: Math.round(Number(usage.cpuTime.user) / 1000),
          systemMs: Math.round(Number(usage.cpuTime.system) / 1000),
          involuntarySwitches: Number(usage.contextSwitches.involuntary),
        };
    } catch {
      cpu = null;
    }
    const receipt = {
      elapsedMs: Math.round(performance.now() - started),
      deadlineMs,
      timedOut,
      exitCode: p.exitCode,
      signal: p.signalCode ?? null,
      ...(cleanupError ? { cleanupError } : {}),
      cpu,
      host: {
        parallelism: availableParallelism(),
        loadavg: loadavg().map((load) => Math.round(load * 100) / 100),
      },
      stdout,
      stderr,
      inventory: inventoryPublication(output),
    };
    throw new Error(
      `Vitest file discovery failed: ${JSON.stringify(receipt)}\n${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
    stopDiscovery();
    await p.exited;
    rmSync(output, { force: true });
  }
}
