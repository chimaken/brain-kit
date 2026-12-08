/**
 * CLI I/O primitives shared by every command: argument parsing, output-mode
 * selection, the JSON/human emitter, and the db-open helpers.
 *
 * Ported from the reference brain's brain-cli.ts (:22-97): the same output-mode
 * rule (JSON when stdout is not a TTY; `--json`/`--human` override), the same
 * "boolean flags never consume the following argument" parser, and the same
 * "database not found" guard. New here: an explicit known-flag set so a
 * genuinely unknown `--flag` is a usage error (exit 1) rather than silently
 * ignored, and NO_COLOR is honored (human output is plain text, so this is a
 * guarantee rather than a transformation).
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { resolveEnv } from "../config/env.js";
import type { BrainContext } from "../lib/context.js";
import { migrateVecSchema, openDatabase, storedVectorWidth } from "../lib/db.js";
import type { IndexStats } from "../lib/indexer.js";
import { EMBEDDING_DIMENSIONS } from "../lib/llm-defaults.js";
import type { EmbeddingProvider } from "../lib/seams.js";
import type { CliContext } from "./types.js";

/** Thrown for user/usage errors → exit code 1. Any other error → exit code 2. */
export class UsageError extends Error {}

/** True when ANSI color must be suppressed (honored by any colorized output). */
export function noColor(): boolean {
  return resolveEnv().noColor;
}

export type Flags = Record<string, string | boolean>;

/**
 * Flags that never take a value. Without this set, `--flag <arg>` would swallow
 * the next positional (e.g. `search --include-archived agentic` loses the
 * query). Superset across all core commands.
 */
export const BOOLEAN_FLAGS = new Set([
  "json",
  "human",
  "help",
  "include-archived",
  "assets-only",
  "chunks",
  "smart",
  "incremental",
  "embeddings",
  "force",
  "quiet",
  "compact",
  "on-commit",
  "fix",
  "keep-note",
  "all",
  "dry-run",
  "rerank-dry-run",
  "check",
  "default",
  "no-assets",
  "no-isolates",
  "scratch",
  "upcoming",
  "no-git",
  "strict",
  "context",
  "lint",
  "allow-set-change",
  "redact",
  "apply",
  "groups",
  "redundant",
  "scaffold",
  "blocks",
  "no-running-title",
  "plan",
  "record",
  "history",
  "no-background",
  "migrate",
  "preview",
  "stdin",
  "notify-success",
  "approve",
  "overview",
]);

/** Flags that take a value. Used together with BOOLEAN_FLAGS to reject typos. */
export const VALUE_FLAGS = new Set([
  "mode",
  "rerank",
  "type",
  "tag",
  "relevance",
  "status",
  "limit",
  "max-tokens",
  "limit-reviews",
  "section",
  "title",
  "tags",
  "stamp",
  "path",
  "root",
  "name",
  "out",
  "include",
  "exclude",
  "center",
  "depth",
  "direction",
  "stale-days",
  "community",
  "format",
  "as",
  "width",
  "allow-host",
  "extra",
  "fixed",
  "state",
  "only",
  "forget-cache",
  "set",
  "k",
  "now",
  "budgets",
  "baseline",
  "max-net-loss",
  "must-pass",
  "updated-since",
  "updated-before",
  "deadline-from",
  "deadline-to",
  "sort",
  "kind",
  "plan-file",
  "since",
  "server",
  "key",
  "credential-file",
  "text",
  "url",
  "reverse",
  "near",
  "along",
  "radius-m",
  "compare",
  "tolerance-m",
  "sample-spacing-m",
  "pin",
  "point",
  "bbox",
  "revision",
  "action",
  "prompt",
  "at",
  "cron",
  "time-zone",
  "client-time-zone",
  "end-at",
  "scope-file",
  "attempt-timeout-ms",
  "max-operations",
  "id",
  "cursor",
  "pins-file",
  "finding",
  "expect-fingerprint",
  "until",
  "reason",
  "handler",
  "input",
  "expect-preview",
  "defer",
  "copy",
  "copy-sha256",
  "journal",
  "to",
  "expect-premise",
  "expect-sha",
  "expect-approval",
  "pattern",
  "ignore-adjust",
  "session",
  "max-charge-usd",
  "max-total-chars",
  "max-item-chars",
  "path-prefix",
]);

const KNOWN_FLAGS = new Set<string>([...BOOLEAN_FLAGS, ...VALUE_FLAGS]);

/**
 * Parse the argv remainder (everything after the command word) into positional
 * args and flags. Boolean flags never consume the next argument. An unknown
 * `--flag` is a usage error, unless `validate` is false (module commands parse
 * their own flags and pass the raw args through untouched). A bare `--` ends
 * flag parsing; every following value is positional verbatim.
 */
export function parseArgs(rest: string[], validate = true): { args: string[]; flags: Flags } {
  const args: string[] = [];
  const flags: Flags = {};

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") {
      args.push(...rest.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (validate && key && !KNOWN_FLAGS.has(key)) {
        throw new UsageError(`Unknown flag: --${key}`);
      }
      const next = rest[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      args.push(arg);
    }
  }

  return { args, flags };
}

/** Output mode; `--json`/`--human` only force it before a bare `--`. */
export function computeJson(argv: string[]): boolean {
  const separator = argv.indexOf("--");
  const options = separator === -1 ? argv : argv.slice(0, separator);
  if (options.includes("--json")) return true;
  if (options.includes("--human")) return false;
  return !(process.stdout.isTTY ?? false);
}

/** Global CLI routing signals, considering only arguments before `--`. */
export function scanCliArgs(argv: string[]): {
  command: string | undefined;
  wantsHelp: boolean;
} {
  const separator = argv.indexOf("--");
  const options = separator === -1 ? argv : argv.slice(0, separator);
  return {
    command: options[0] && !options[0].startsWith("-") ? options[0] : undefined,
    wantsHelp: options.includes("--help") || options.includes("-h"),
  };
}

/**
 * Emit `data` as JSON (pretty) in JSON mode, else run `human`. Falls back to
 * JSON when no human formatter is supplied — the reference behaviour.
 */
export function emit(json: boolean, data: unknown, human?: () => void): void {
  if (json) {
    console.log(JSON.stringify(data, null, 2));
  } else if (human) {
    human();
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

/** Today's date as YYYY-MM-DD (UTC), matching the frontmatter date convention. */
export function today(): string {
  return new Date().toISOString().split("T")[0];
}

/** Embedding dimensions for the configured provider, or the core default. */
export function embeddingDims(embeddings?: EmbeddingProvider): number {
  return embeddings?.dimensions ?? EMBEDDING_DIMENSIONS;
}

/**
 * Open the brain database read-only, refusing (usage error) when it does not
 * exist yet — the read commands cannot operate without an index.
 */
export function openReadonlyDb(brain: BrainContext): Database {
  if (!existsSync(brain.dbPath)) {
    throw new UsageError("Database not found. Run `brain index` first.");
  }
  return openDatabase(brain.dbPath, { readonly: true });
}

/** Open (creating if needed) the brain database read-write. */
export function openWritableDb(brain: BrainContext, dims = EMBEDDING_DIMENSIONS): Database {
  return openDatabase(brain.dbPath, { embeddingDimensions: dims });
}

/**
 * Bring the index up to date for `maintain`, `doctor --fix` and `sync`: open
 * with the configured embedding width, migrate the vector schema, run an
 * incremental index (with embeddings when a provider is configured), and close
 * the handle before the result or the error reaches the caller. The indexer is
 * imported here, not at the top, because every command imports this file.
 */
export async function reindexWithProviders(cli: CliContext): Promise<IndexStats> {
  const { indexAll } = await import("../lib/indexer.js");
  const dims = embeddingDims(cli.embeddings);
  const db = openDatabase(cli.brain.dbPath, { embeddingDimensions: dims });
  try {
    await migrateVecSchema(db, storedVectorWidth(db, dims));
    const wantEmbeddings = !!cli.embeddings;
    return await indexAll(db, {
      root: cli.brain.root,
      taxonomy: cli.brain.taxonomy,
      force: false,
      quiet: true,
      embeddings: wantEmbeddings,
      provider: wantEmbeddings ? cli.embeddings : undefined,
      enrichment: wantEmbeddings ? cli.enrichment : undefined,
    });
  } finally {
    db.close();
  }
}
