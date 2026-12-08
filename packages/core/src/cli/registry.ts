/**
 * The command registry: core commands plus one namespaced word per module.
 *
 * Refactors the reference brain's 976-line dispatch switch into a data-driven
 * Map. Every command registers a lazy loader, so a command's code is only
 * imported when that command runs or `brain <cmd> --help` resolves its usage
 * block. A core command's summary comes from the core command table without
 * loading anything; a module command's summary is resolved by importing it
 * (`brain --help`). A module word colliding with a core name (or another
 * module's word) is a load error surfaced by the bin entry.
 */

import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import type { BrainContext } from "../lib/context.js";
import type { CommandModule } from "../lib/module-types.js";
import { CORE_COMMANDS } from "./commands/index.js";
import type { CliContext } from "./types.js";
import { UsageError } from "./io.js";
import {
  isReadOnlyFileSystemError,
  moduleStateDir,
  readOnlyBoundaryMessage,
} from "../lib/module-state.js";
import { realpathSync } from "fs";
import { maintenanceConfigRoots } from "../config/env.js";
import { sep } from "path";

/**
 * A module command's write to a read-only path outside the brain (#3380).
 * Inside a worker that is the host execution boundary; the error names it
 * and the module's state area instead of surfacing a bare `EROFS`. A write
 * the brain itself refused keeps core's `read_only_brain` refusal.
 */
export class ModuleReadOnlyPathError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = "ModuleReadOnlyPathError";
  }
}

function outsideBrain(root: string, path: string | undefined): boolean {
  if (!path) return true;
  let brain = root;
  try {
    brain = realpathSync(root);
  } catch {
    /* compare lexically */
  }
  return !(isWithin(brain, path, { separator: sep }) || isWithin(root, path, { separator: sep }));
}

export interface RegisteredCommand {
  name: string;
  /** From the core command table for core commands; a placeholder for modules until describe() runs. */
  summary: string;
  helpBlock?: string;
  /** Dormant namespace help still answers a nonzero status without importing code. */
  helpExitCode?: number;
  source: "core" | "module";
  run(args: string[], cli: CliContext): Promise<number | void>;
  /** Resolves the real summary/helpBlock lazily (imports the command). */
  describe?(): Promise<{ summary: string; helpBlock?: string }>;
}

export interface Registry {
  commands: Map<string, RegisteredCommand>;
  /** Module collision/load errors, surfaced by the bin as warnings. */
  errors: string[];
}

type Loader = () => Promise<{ default: CommandModule } | CommandModule>;

async function loadModuleCommand(loader: Loader): Promise<CommandModule> {
  const mod = await loader();
  return ((mod as { default?: CommandModule }).default ?? mod) as CommandModule;
}

export function buildRegistry(brain: BrainContext): Registry {
  const commands = new Map<string, RegisteredCommand>();
  const errors: string[] = [];

  for (const [name, entry] of Object.entries(CORE_COMMANDS)) {
    commands.set(name, {
      name,
      summary: entry.summary,
      source: "core",
      async run(args, cli) {
        return (await entry.load()).run(args, cli);
      },
      async describe() {
        const cmd = await entry.load();
        return { summary: cmd.summary, helpBlock: cmd.helpBlock };
      },
    });
  }

  for (const mod of brain.modules) {
    const dormantMessage =
      mod.state === "dormant"
        ? `module ${mod.manifest.name} is dormant — brain module enable ${mod.manifest.name}`
        : undefined;
    for (const [word, loader] of Object.entries(mod.manifest.commands ?? {})) {
      const existing = commands.get(word);
      if (existing) {
        errors.push(
          `module "${mod.manifest.name}" command "${word}" collides with ` +
            (existing.source === "core" ? "a core command" : `module command "${existing.name}"`),
        );
        continue;
      }
      commands.set(word, {
        name: word,
        summary: dormantMessage ?? "(module command)",
        ...(dormantMessage ? { helpBlock: dormantMessage, helpExitCode: 1 } : {}),
        source: "module",
        async run(args, cli) {
          if (dormantMessage) {
            throw new UsageError(dormantMessage);
          }
          const cmd = await loadModuleCommand(loader as Loader);
          const root = cli.brain.root;
          const moduleName = mod.manifest.name;
          try {
            return await cmd.run(args, {
              root,
              json: cli.json,
              // The module's own validated config + the merged taxonomy, so a
              // module command never re-loads brain.config (the old reload path
              // silently fell back to schema defaults on error).
              config: mod.config,
              taxonomy: cli.brain.taxonomy,
              completions: cli.brain.config?.completions,
              stateDir: () => moduleStateDir(root, moduleName),
            });
          } catch (error) {
            if (!isReadOnlyFileSystemError(error) || !outsideBrain(root, error.path)) throw error;
            throw new ModuleReadOnlyPathError(
              readOnlyBoundaryMessage({
                moduleName,
                command: [word, ...args].join(" "),
                path: error.path,
                worker: Boolean(maintenanceConfigRoots().data),
              }),
              { cause: error },
            );
          }
        },
        async describe() {
          if (dormantMessage) return { summary: dormantMessage };
          const cmd = await loadModuleCommand(loader as Loader);
          return { summary: cmd.summary, helpBlock: cmd.helpBlock };
        },
      });
    }
  }

  return { commands, errors };
}

/**
 * Generate `brain --help`. Header from `profile.cliTitle` (fallback is the
 * generic, non-personal title), then the sorted command list with summaries
 * (module summaries resolved lazily), then the global flags.
 */
export async function helpText(brain: BrainContext, registry: Registry): Promise<string> {
  const title = brain.config?.profile?.cliTitle || "brain — file-first knowledge base";
  const names = [...registry.commands.keys()].sort();

  const rows: Array<[string, string]> = [];
  for (const name of names) {
    const cmd = registry.commands.get(name)!;
    let summary = cmd.summary;
    if (cmd.source === "module" && cmd.describe) {
      try {
        summary = (await cmd.describe()).summary;
      } catch {
        summary = "(module command — failed to load)";
      }
    }
    rows.push([name, summary]);
  }

  const pad = rows.reduce((m, [n]) => Math.max(m, n.length), 0);
  const lines = [
    title,
    "",
    "Usage: brain <command> [args] [flags]",
    "",
    "Commands:",
    ...rows.map(([name, summary]) => `  ${name.padEnd(pad)}  ${summary}`),
    "",
    "Global flags:",
    "  --json      Force JSON output",
    "  --human     Force human-readable output",
    "  --help      Show help (append to a command for its usage)",
    "  --version   Show the installed @schlessera/brain version",
  ];
  return lines.join("\n");
}
