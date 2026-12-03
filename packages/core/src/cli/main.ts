/**
 * The brain CLI: output-mode detection, dispatch, and the 0/1/2 exit-code
 * contract (0 success, 1 usage error, 2 internal failure). New here, compared
 * with the earlier brain-cli.ts: a config-driven command registry
 * (registry.ts), provider resolution from brain.config (registry.ts library)
 * with keyless degradation, and tolerance for a missing/invalid config so
 * init/doctor/setup/config still run.
 *
 * Importing this module runs nothing. The bin (brain.ts) calls
 * `runBrainCli` once with its arguments and owns the process: the console it
 * writes through, stdio completion and the exit.
 */

import { join } from "path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { isReadOnlyBrainMount, readOnlyBrainError, writeTarget } from "./read-only.js";

import { buildTaxonomy } from "../lib/taxonomy.js";
import { resolveRoot } from "../lib/config.js";
import { CONFIG_FILENAMES } from "../lib/config.js";
import { existsSync } from "fs";
import { initContext } from "../lib/context.js";
import type { BrainContext } from "../lib/context.js";
import { createEnrichment } from "../lib/enrichment.js";
import type { Enrichment } from "../lib/enrichment.js";
import { packageVersion } from "../package-version.js";
import { resolveProviders, type ResolvedProviders } from "../lib/registry.js";

import { logMcpStaticPhase, timeMcpStartup } from "./mcp-startup-timing.js";
import { buildRegistry, helpText } from "./registry.js";
import type { CliContext } from "./types.js";
import { computeJson, parseArgs, scanCliArgs, UsageError } from "./io.js";

// Commands that must still run when brain.config is missing or invalid — they
// either report the config problem or operate on core-default taxonomy.
const TOLERATE_CONFIG_ERROR = new Set([
  "queue", "schedule", "policy", "init", "doctor", "setup", "config", "validate", "module", "skills", "mcp", "okf",
]);

// Commands that write to the brain tree or its database. They refuse to run
// when no brain.config was found: resolveRoot's .git-ancestor/cwd fallbacks
// would otherwise let e.g. `brain index` create an index in any directory
// the CLI happens to be invoked from.
const MUTATING_COMMANDS = new Set([
  "add", "import", "index", "archive", "accept-mtime", "process", "maintain", "sync",
  // skills sync writes/deletes under .agents/.claude; setup writes git hooks,
  // skill links, and a ~/.local/bin symlink. Both stay in TOLERATE_CONFIG_ERROR
  // (that list is about an INVALID config); with NO config they must refuse
  // like every other writer. `brain init` writes the config before setup runs.
  "skills", "setup",
  // graph compute rebuilds the derived tables through a writable open.
  "graph",
  // render writes the rendered file into the repo.
  "render",
  // scratch removes files from the brain's scratch area.
  "scratch", "storage",
]);

/**
 * Commands from the set above that only write in ONE subcommand form; the rest
 * of their surface is read-only and must keep working in an uninitialized
 * directory (`skills lint`, `graph export`, `graph stats`).
 */
const MUTATING_SUBCOMMAND: Record<string, string> = {
  skills: "sync",
  graph: "compute",
  storage: "pack",
};

/**
 * The arguments that can be flags: everything before a `--`. After it every
 * argument is positional, as `parseArgs` reads them, so `brain registry --
 * --check` is not a check and must be classified as the write it runs as.
 */
function beforeTerminator(args: string[]): string[] {
  const end = args.indexOf("--");
  return end === -1 ? args : args.slice(0, end);
}

// Commands that write only under a flag, or only without one: `brain tags`
// reports, and rewrites frontmatter only with --apply and no --dry-run;
// `brain doctor` writes only with --fix;
// `brain hygiene` writes under `reconcile` and `media` without --dry-run,
// and under `dismiss`, `snooze`, `keep-copy`, and `unkeep`;
// `brain registry` rewrites index tables unless --check;
// `brain config media` edits the config unless --dry-run.
const MUTATING_WITH_FLAGS: Record<string, (args: string[]) => boolean> = {
  config: (args) => args[0] === "media" && !args.includes("--dry-run"),
  doctor: (args) => args.includes("--fix"),
  geo: (args) => args[0] === "map",
  tags: (args) => args.includes("--apply") && !args.includes("--dry-run"),
  hygiene: (args) =>
    ((args[0] === "reconcile" || args[0] === "media") && !args.includes("--dry-run")) ||
    args[0] === "dismiss" ||
    args[0] === "snooze" ||
    args[0] === "keep-copy" ||
    args[0] === "unkeep",
  registry: (args) => !args.includes("--check"),
};

/**
 * Providers for a command, with availability decided by the registry. Each
 * unresolvable seam is reported on stderr rather than crashing the CLI.
 */
function cliProviders(brain: BrainContext): Omit<ResolvedProviders, "warnings"> & { enrichment?: Enrichment } {
  const { warnings, ...providers } = resolveProviders(brain.config);
  for (const warning of [warnings.embeddings, warnings.completions, warnings.agentRunner]) {
    if (warning) console.error(`Warning: ${warning}`);
  }
  return { ...providers, enrichment: providers.completions ? createEnrichment(providers.completions) : undefined };
}

function detectConfigPath(root: string): string | null {
  for (const name of CONFIG_FILENAMES) {
    if (existsSync(join(root, name))) return join(root, name);
  }
  return null;
}

/** Build a degraded context (core-default taxonomy) when initContext throws. */
function degradedContext(): BrainContext {
  const root = resolveRoot();
  return {
    root,
    dbPath: indexDbPath(root),
    config: null,
    configPath: detectConfigPath(root),
    modules: [],
    taxonomy: buildTaxonomy({}),
  };
}

async function main(argv: string[]): Promise<number> {
  // Everything the bin imports statically has evaluated by now.
  const staticLoaded = performance.now();
  if (argv[0] === "--version" || argv[0] === "-v") {
    console.log(packageVersion());
    return 0;
  }
  const json = computeJson(argv);
  const { command, wantsHelp } = scanCliArgs(argv);
  if (command === "mcp") logMcpStaticPhase(staticLoaded);

  // Storage observes host-selected roots without executing repository config.
  if (command === "storage" && argv[1] !== "pack") {
    const { storageCommand, runStorageInventory } = await import("./commands/storage.js");
    if (wantsHelp) { console.log(storageCommand.helpBlock); return 0; }
    await runStorageInventory(argv.slice(1), json);
    return 0;
  }

  // Policy is host-parsed data, never a reason to evaluate repository code.
  if (command === "policy") {
    const brain = degradedContext();
    const { policyCommand } = await import("./commands/policy.js");
    if (wantsHelp) { console.log(policyCommand.helpBlock); return 0; }
    return (await policyCommand.run(argv.slice(1), { brain, json })) ?? 0;
  }

  // Apify reads the same host-parsed policy; it never evaluates repository config either (#3162).
  if (command === "apify") {
    const brain = degradedContext();
    const { apifyCommand } = await import("./commands/apify.js");
    if (wantsHelp) { console.log(apifyCommand.helpBlock); return 0; }
    return (await apifyCommand.run(argv.slice(1), { brain, json })) ?? 0;
  }

  // Google reads the same host-parsed policy; it never evaluates repository config either (#4208).
  if (command === "google") {
    const brain = degradedContext();
    const { googleCommand } = await import("./commands/google.js");
    if (wantsHelp) { console.log(googleCommand.helpBlock); return 0; }
    return (await googleCommand.run(argv.slice(1), { brain, json })) ?? 0;
  }

  // Load the brain context, tolerating a missing/invalid config.
  let brain: BrainContext;
  let configError: string | undefined;
  let configCause: unknown;
  const contextReady = command === "mcp" ? timeMcpStartup("context") : undefined;
  try {
    brain = await initContext();
  } catch (e) {
    configError = (e as Error).message;
    configCause = e;
    brain = degradedContext();
  }

  contextReady?.();
  const registry = buildRegistry(brain);
  for (const err of registry.errors) {
    console.error(`Warning: ${err}`);
  }

  // No command → global help.
  if (!command) {
    console.log(await helpText(brain, registry));
    return 0;
  }

  const entry = registry.commands.get(command);
  if (!entry) {
    // Invalid module settings prevent its namespace from being registered.
    // Preserve the loader's corrective diagnostic instead of hiding it.
    if (configError) {
      console.error(`Invalid brain.config:\n${configError}`);
      return 1;
    }
    console.error(`Unknown command: ${command}`);
    console.error("Run `brain --help` for usage information.");
    return 1;
  }

  // `brain <cmd> --help` → that command's usage block. A core command that
  // fails to load is an internal failure, not a reason to print its summary.
  if (wantsHelp) {
    let help = entry.helpBlock;
    if (!help && entry.describe && entry.source === "core") {
      help = (await entry.describe()).helpBlock;
    } else if (!help && entry.describe) {
      try {
        help = (await entry.describe()).helpBlock;
      } catch {
        /* fall back to summary */
      }
    }
    console.log(help ?? entry.summary);
    return entry.helpExitCode ?? 0;
  }

  // Read the actual positional subcommand, including one after `--`.
  const hygieneArgs = command === "hygiene" ? parseArgs(argv.slice(1)) : null;
  const hygienePositionals = hygieneArgs?.args ?? [];
  const hygieneNext = hygienePositionals[0] === "next";
  // An invalid config blocks commands that depend on a correct taxonomy.
  const configBlockerCheck = hygienePositionals[0] === "check" && hygienePositionals[1] === "configuration-blocker";
  const hygieneRepairWrite = (["resolve", "undo", "propagation", "media"].includes(hygienePositionals[0]) && hygieneArgs?.flags["dry-run"] !== true) ||
    ["keep-copy", "unkeep"].includes(hygienePositionals[0]) ||
    (hygienePositionals[0] === "check" && !configBlockerCheck);
  if (configError && !TOLERATE_CONFIG_ERROR.has(command) && !hygieneNext && !configBlockerCheck) {
    console.error(`Invalid brain.config:\n${configError}`);
    return 1;
  }

  // No config found at all → refuse anything that writes.
  const mutatingSub = MUTATING_SUBCOMMAND[command];
  const mutates = hygieneNext || hygieneRepairWrite ||
    (MUTATING_COMMANDS.has(command) && (mutatingSub === undefined || argv[1] === mutatingSub)) ||
    (MUTATING_WITH_FLAGS[command]?.(beforeTerminator(argv.slice(1))) ?? false);
  if (brain.configPath === null && mutates) {
    console.error(
      `No ${CONFIG_FILENAMES.join(" or ")} found from ${process.cwd()} — ` +
        `refusing to modify an uninitialized directory.\n` +
        `Run \`brain init\` to create a brain here, or point BRAIN_ROOT at an existing brain.`
    );
    return 1;
  }

  // Render source mistakes must reach the caller before a sandbox refusal.
  if (command === "render") {
    const { validateRenderInput } = await import("./commands/render.js");
    validateRenderInput(argv.slice(1), brain.root);
  }

  // Refuse known write forms before handlers which intentionally collect
  // per-file errors; those loops cannot surface EROFS to main's catch.
  // A scratch write asks about the scratch area, its own writable mount in a
  // hosted worker (#1626).
  const target = writeTarget(command, beforeTerminator(argv.slice(1)), brain.root);
  if (mutates && !beforeTerminator(argv.slice(1)).includes("--dry-run") && isReadOnlyBrainMount(target)) {
    const refusal = readOnlyBrainError(command, { code: "EROFS" }, brain.root)!;
    if (json) console.log(JSON.stringify(refusal));
    else console.error(refusal.error.message);
    return 2;
  }

  const providers = cliProviders(brain);
  const cli: CliContext = { brain, json, configError, configCause, ...providers };

  try {
    const code = await entry.run(argv.slice(1), cli);
    return typeof code === "number" ? code : 0;
  } catch (error) {
    const refusal = readOnlyBrainError(command, error, brain.root);
    if (!refusal) throw error;
    if (json) console.log(JSON.stringify(refusal));
    else console.error(refusal.error.message);
    return 2;
  }
}

/**
 * Run one `brain` invocation and resolve to its exit code. A thrown
 * `UsageError` is a usage error (1); any other failure is an internal one
 * (2). Either way its message goes to stderr.
 */
export async function runBrainCli(argv: string[]): Promise<number> {
  try {
    return await main(argv);
  } catch (err) {
    console.error((err as Error | undefined)?.message || err);
    // Exit 2 distinguishes internal failures from usage errors (exit 1).
    return err instanceof UsageError ? 1 : 2;
  }
}
