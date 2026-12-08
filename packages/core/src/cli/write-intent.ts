/**
 * Whether one core CLI invocation writes the brain (#1460). The bin asks this
 * once, before dispatch, and both write guards read the same answer: the
 * refusal to modify a directory with no brain.config, and the refusal on a
 * read-only brain mount (`runBrainCli`, `packages/core/src/cli/main.ts`).
 *
 * Each row reads the arguments the way its command's handler does. A command
 * that parses with `parseArgs` takes flags before its subcommand and treats
 * everything after `--` as literal positionals, so its row reads the same
 * parse: `brain hygiene --json -- reconcile` is the reconcile it runs, and
 * `brain hygiene reconcile -- --dry-run` is not a dry run. A command that
 * reads its subcommand by position (`skills`, `graph`, `storage`) is read by
 * position, because that is what it runs.
 *
 * A preview counts as no write only where the handler really suppresses its
 * writes under that flag. A flag the vocabulary accepts and the handler
 * ignores proves nothing (#4933): `brain index --dry-run` indexes.
 */

import { parseArgs, type Flags } from "./io.js";

/** One invocation, as the command's handler reads it. */
export interface Invocation {
  /** Positionals from `parseArgs`: flags may come first; everything after `--` is literal. */
  readonly args: readonly string[];
  /** Flags from `parseArgs`, from before any `--` only. */
  readonly flags: Flags;
  /** The raw argument list, for a command that reads its subcommand by position. */
  readonly raw: readonly string[];
}

/**
 * The core commands that can write, each with the forms that do. A command
 * not listed never writes the brain. Hygiene's previews (`--dry-run` on
 * `reconcile`, `next`, `media`, `resolve`, `undo`, `propagation`) write no
 * Markdown and refresh only the disposable index, so they count as reads;
 * `check` writes even with `--dry-run`. The bin still refuses every `next`
 * form in a directory with no brain.config, as it always has.
 */
export const WRITE_INTENT: Readonly<Record<string, (call: Invocation) => boolean>> = {
  "accept-mtime": () => true,
  // brain add has no preview; it refuses --dry-run (#5249).
  add: () => true,
  archive: ({ flags }) => flags["dry-run"] !== true,
  config: ({ args, flags }) => args[0] === "media" && flags["dry-run"] !== true,
  doctor: ({ flags }) => flags.fix === true,
  geo: ({ args }) => args[0] === "map",
  // graph compute rebuilds the derived tables through a writable open; export and stats read.
  graph: ({ raw }) => raw[0] === "compute",
  hygiene: ({ args, flags }) =>
    (["reconcile", "next", "media", "resolve", "undo", "propagation"].includes(args[0]!) &&
      flags["dry-run"] !== true) ||
    ["dismiss", "snooze", "keep-copy", "unkeep"].includes(args[0]!) ||
    (args[0] === "check" && !(args[1] === "configuration-blocker")),
  import: () => true,
  index: () => true,
  maintain: () => true,
  process: () => true,
  registry: ({ flags }) => flags.check !== true,
  // render writes the rendered file into the repo (or the scratch area).
  render: () => true,
  // scratch removes files from the brain's scratch area.
  scratch: () => true,
  // setup writes git hooks, skill links and a ~/.local/bin symlink. It and
  // skills tolerate an INVALID config, but with NO config they refuse like
  // every other writer; `brain init` writes the config before setup runs.
  setup: () => true,
  // `skills lint` reads; `skills sync` writes .agents/ and the agent dirs.
  skills: ({ raw }) => raw[0] === "sync",
  // Its own parser: `pack` must come first, and only --dry-run, --json and --human may follow.
  storage: ({ raw }) => raw[0] === "pack" && !raw.includes("--dry-run"),
  sync: ({ args, flags }) => !(args[0] === "stash" && flags["dry-run"] === true),
  tags: ({ flags }) => flags.apply === true && flags["dry-run"] !== true,
};

/** True when `brain <command> <rest…>` writes the brain tree or its index. */
export function writesBrain(command: string, rest: readonly string[]): boolean {
  const row = WRITE_INTENT[command];
  if (!row) return false;
  // Unvalidated: an unknown flag is the handler's usage error to raise, after the guards.
  const { args, flags } = parseArgs([...rest], false);
  return row({ args, flags, raw: rest });
}
