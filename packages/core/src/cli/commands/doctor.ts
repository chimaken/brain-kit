import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join, resolve, sep } from "path";

import { readEnvVar, resolveEnv } from "../../config/env.js";
import {
  openDatabase,
  loadVecSupport,
  getMeta,
  embeddingIdentityMatches,
  SCHEMA_VERSION as EXPECTED_SCHEMA_VERSION,
  vecVersion,
  vectorCount,
} from "../../lib/db.js";
import { migrateSidecarCaches } from "../../lib/indexer/caches.js";
import { indexStaleness } from "../../lib/ops/staleness.js";
import { DEFAULT_INSTRUCTIONS_MAX_TOKENS } from "../../lib/config.js";
import { measureInstructions } from "../../lib/instructions-weight.js";
import { discoverSkills, syncSkills, installBinLinks } from "../../lib/skills/index.js";
import { foreignCoreSkill } from "../../lib/skills/core-installation.js";
import { packageVersion } from "../../package-version.js";
import { missingEmbeddingKey, rerankerKeyEnv, resolveReranker } from "../../lib/registry.js";
import { JEV_MODEL } from "../../lib/llm-defaults.js";
import { relayedKey } from "@schlessera/brain-common/internal/provider-relay";
import type { CoreCommand, CliContext } from "../types.js";
import { emit, parseArgs, reindexWithProviders } from "../io.js";
import { resolveEmitters } from "../../lib/skills/resolve-emitters.js";
import {
  GIT_MISSING,
  HOOK_NAMES,
  gitInstalled,
  installGitHooks,
  isGitRepo,
  packagedHooksDir,
} from "../hooks-util.js";
import { isToolLeftover } from "../../lib/tool-leftovers.js";
import {
  formatBytes,
  indexedFiles,
  isMediaPath,
  mediaPolicy,
  type IndexedFile,
} from "../../lib/media.js";
import {
  ignoreScratch,
  SCRATCH_DIR,
  ScratchRedirectedError,
  scratchIgnored,
} from "../../lib/scratch.js";
import { WriteRefusedError } from "../../lib/safe-path.js";
import { builtFtsTokenizer, ftsTokenizer } from "../../lib/search-language.js";
import {
  cachesWithoutPortableUnionMerge,
  cachesWithoutUnionMerge,
  unionMergeCaches,
} from "../../lib/cache-attributes.js";
import { isGitWorkTree, looseObjects, originalRefs } from "../../lib/git-storage.js";
import { gitConfig } from "../../lib/sync/git.js";
import {
  INDEX_DB_PATH,
  LEGACY_INDEX_FAMILY,
} from "@schlessera/brain-common/internal/index-location";
import { CACHE_DIR, LEGACY_SIDECAR_CACHES } from "@schlessera/brain-common/internal/cache-location";
import { checkGoogleHome, standaloneGoogleHome } from "../../lib/google/home.js";

const HELP = `brain doctor — health check battery

  --fix                   Apply the auto-fixable checks (hooks, symlinks, index,
                          legacy index files, deps, mcp, scratch, cache-merge),
                          then re-run and report.

--json: { "checks": [{ "id", "status": "pass"|"warn"|"fail", "detail", "fix"? }] }`;

const MIN_BUN = [1, 3, 5];

type Status = "pass" | "warn" | "fail";
interface Check {
  id: string;
  status: Status;
  detail: string;
  fix?: string;
}

/** Whether `cmd` is on PATH. Looked up, not spawned: a shell may be missing too. */
function which(cmd: string): boolean {
  return Bun.which(cmd) !== null;
}

function cmpSemver(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  }
  return 0;
}

/** Whether `path` is a directory now; false when it is missing or vanishes mid-check. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// --- individual checks -----------------------------------------------------

function checkRuntime(): Check {
  const v = process.versions.bun;
  if (!v)
    return {
      id: "runtime",
      status: "fail",
      detail: "not running under Bun",
      fix: "install Bun (https://bun.sh)",
    };
  const parts = v.split(".").map((n) => parseInt(n, 10));
  if (cmpSemver(parts, MIN_BUN) < 0) {
    return {
      id: "runtime",
      status: "warn",
      detail: `Bun ${v} is older than ${MIN_BUN.join(".")} (CVE-2026-24910)`,
      fix: "upgrade Bun",
    };
  }
  return { id: "runtime", status: "pass", detail: `Bun ${v}` };
}

export function checkGitHooks(root: string, packaged = packagedHooksDir()): Check {
  if (!gitInstalled())
    return {
      id: "git-hooks",
      status: "warn",
      detail: GIT_MISSING,
      fix: "install git, then run `brain setup`",
    };
  if (!isGitRepo(root))
    return {
      id: "git-hooks",
      status: "warn",
      detail: "not a git repository",
      fix: "run `git init`, then `brain setup`",
    };
  const hooksPath = gitConfig(root, "core.hooksPath");
  if (!hooksPath)
    return {
      id: "git-hooks",
      status: "fail",
      detail: "core.hooksPath is not set",
      fix: "run `brain setup`",
    };
  const resolvedHooksPath = resolve(root, hooksPath);
  if (!isDirectory(resolvedHooksPath)) {
    return {
      id: "git-hooks",
      status: "fail",
      detail: `core.hooksPath points to a missing directory: ${resolvedHooksPath}`,
      fix: "run `brain setup`",
    };
  }
  const hooks = HOOK_NAMES.filter((name) => {
    const path = join(resolvedHooksPath, name);
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
  if (hooks.length === 0) {
    return {
      id: "git-hooks",
      status: "fail",
      detail: `core.hooksPath contains no hook files: ${resolvedHooksPath}`,
      fix: "run `brain setup`",
    };
  }
  // Installed hooks are copies, and nothing updates a copy when the package
  // does, so compare each with the one this package ships.
  const { missing, differing, unverified } = compareHooks(resolvedHooksPath, packaged);
  if (unverified.length > 0) {
    // Without the packaged copy there is nothing to compare with, and nothing
    // --fix could install: the package itself is incomplete.
    return {
      id: "git-hooks",
      status: "fail",
      detail: `cannot verify ${unverified.map((u) => u.name).join(", ")}: the packaged hook is missing or unreadable (${unverified.map((u) => u.reason).join("; ")})`,
      fix: "reinstall @schlessera/brain (`bun install`), then run `brain doctor --fix`",
    };
  }
  if (missing.length > 0 || differing.length > 0) {
    const parts = [
      ...(differing.length > 0 ? [`differ from the packaged ones: ${differing.join(", ")}`] : []),
      ...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []),
    ];
    return {
      id: "git-hooks",
      status: "warn",
      detail: `hooks in ${hooksPath} ${parts.join("; ")}`,
      fix: "run `brain doctor --fix` or `brain setup` to reinstall the packaged hooks",
    };
  }
  return {
    id: "git-hooks",
    status: "pass",
    detail: `core.hooksPath = ${hooksPath} (${hooks.length} hook file(s), matching the packaged ones)`,
  };
}

/**
 * Each hook the package ships (HOOK_NAMES), against the copy in `installed`:
 * missing there, different there, or unverifiable because the packaged copy
 * itself cannot be read. An unreadable installed copy counts as missing,
 * which --fix repairs by reinstalling.
 */
function compareHooks(
  installed: string,
  packaged: string,
): { missing: string[]; differing: string[]; unverified: { name: string; reason: string }[] } {
  const missing: string[] = [];
  const differing: string[] = [];
  const unverified: { name: string; reason: string }[] = [];
  for (const name of HOOK_NAMES) {
    let shipped: Buffer;
    try {
      shipped = readFileSync(join(packaged, name));
    } catch (e) {
      unverified.push({ name, reason: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
      continue;
    }
    let copy: Buffer;
    try {
      copy = readFileSync(join(installed, name));
    } catch {
      missing.push(name);
      continue;
    }
    if (!copy.equals(shipped)) differing.push(name);
  }
  return { missing, differing, unverified };
}

function checkSymlinks(root: string): Check {
  const broken: string[] = [];
  const binDir = resolveEnv().binDir;
  const binLink = join(binDir, "brain");
  try {
    if (lstatSync(binLink).isSymbolicLink() && !existsSync(binLink)) broken.push(binLink);
  } catch {
    /* not linked at all — not broken, just absent */
  }
  const foreign: string[] = [];
  const unreadable: string[] = [];
  for (const home of [".claude", ".agents"]) {
    const skillsDir = join(root, home, "skills");
    if (!existsSync(skillsDir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(skillsDir);
    } catch (e) {
      unreadable.push(`could not read ${home}/skills: ${(e as Error).message}`);
      continue;
    }
    for (const entry of entries) {
      const p = join(skillsDir, entry);
      try {
        if (!lstatSync(p).isSymbolicLink()) continue;
        if (!existsSync(p)) broken.push(`${home}/skills/${entry}`);
        else if (foreignCoreSkill(root, p)) foreign.push(`${home}/skills/${entry}`);
      } catch (e) {
        unreadable.push(`could not inspect ${home}/skills/${entry}: ${(e as Error).message}`);
      }
    }
  }
  if (unreadable.length > 0) {
    const also = broken.length > 0 ? `; also broken: ${broken.join(", ")}` : "";
    return {
      id: "symlinks",
      status: "warn",
      detail: unreadable.join("; ") + also,
      fix: "make .claude/skills a readable directory, then run `brain skills sync`",
    };
  }
  if (foreign.length > 0) {
    return {
      id: "symlinks",
      status: "warn",
      detail: `core skill link(s) into a foreign installation: ${foreign.join(", ")}${broken.length ? `; also broken: ${broken.join(", ")}` : ""}`,
      fix: "run `bun install`, then `brain skills sync` in this repository",
    };
  }
  if (broken.length > 0) {
    return {
      id: "symlinks",
      status: "warn",
      detail: `${broken.length} stale/broken symlink(s): ${broken.slice(0, 3).join(", ")}`,
      fix: "run `brain skills sync`",
    };
  }
  return { id: "symlinks", status: "pass", detail: "no broken symlinks" };
}

/**
 * `.claude/commands/<name>.md` files that a skill of the same name shadows.
 * Claude Code runs the skill, so the command file is dead but still looks
 * authoritative to whoever edits it. A command in a subdirectory is named
 * `<dir>:<name>` (`frontend/component.md` is `/frontend:component`), so only
 * a skill with that full name shadows it.
 */
function checkShadowedCommands(cli: CliContext): Check {
  const root = cli.brain.root;
  const commandsDir = join(root, ".claude", "commands");
  if (!existsSync(commandsDir)) {
    return { id: "shadowed-commands", status: "pass", detail: "no .claude/commands directory" };
  }
  const unreadable = (reason: string): Check => ({
    id: "shadowed-commands",
    status: "warn",
    detail: `could not read .claude/commands: ${reason}`,
    fix: "make .claude/commands a readable directory, or remove it",
  });
  if (!isDirectory(commandsDir)) return unreadable("it is not a directory");
  const shadowed: string[] = [];
  try {
    const skills = new Set(
      discoverSkills({ root, modules: cli.brain.modules }).skills.map((s) => s.name),
    );
    for (const rel of new Bun.Glob("**/*.md").scanSync({ cwd: commandsDir })) {
      const name = rel.replace(/\.md$/, "").split(/[\\/]/).join(":");
      if (skills.has(name)) shadowed.push(`.claude/commands/${rel.split(sep).join("/")}`);
    }
  } catch (e) {
    return unreadable((e as Error).message);
  }
  if (shadowed.length === 0) {
    return {
      id: "shadowed-commands",
      status: "pass",
      detail: "no command file shares a name with a skill",
    };
  }
  shadowed.sort();
  return {
    id: "shadowed-commands",
    status: "warn",
    detail: `${shadowed.length} command file(s) shadowed by a skill of the same name: ${shadowed.join(", ")}`,
    fix: "delete or rename each file; the skill runs, not the command",
  };
}

/**
 * What every session pays for before any work starts (see
 * lib/instructions-weight.ts), against `instructions.maxTokens`. Anything that
 * could not be measured makes the total a lower bound, so it warns even under
 * the limit.
 */
function checkInstructionsWeight(cli: CliContext): Check {
  const limit = cli.brain.config?.instructions?.maxTokens ?? DEFAULT_INSTRUCTIONS_MAX_TOKENS;
  let measured: ReturnType<typeof measureInstructions>;
  try {
    measured = measureInstructions(cli.brain.root, cli.brain.modules);
  } catch (e) {
    return {
      id: "instructions-weight",
      status: "warn",
      detail: `could not measure: ${(e as Error).message}`,
    };
  }
  const { contributors, notes, problems } = measured;

  const total = contributors.reduce((sum, c) => sum + c.tokens, 0);
  const all = contributors.map((c) => `${c.name} ${c.tokens}`).join(", ") || "nothing";
  const over = total > limit;
  const lead = over
    ? `~${total} tokens always loaded, over the ${limit} limit; largest: ${[...contributors]
        .sort((a, b) => b.tokens - a.tokens || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .slice(0, 3)
        .map((c) => `${c.name} (${c.tokens})`)
        .join(", ")}. All: ${all}`
    : `~${total} tokens always loaded (limit ${limit}): ${all}`;
  const tail = [
    ...(problems.length > 0
      ? [`not measured, so the total is a lower bound: ${problems.join("; ")}`]
      : []),
    ...notes,
  ];
  const detail = [lead, ...tail].join(". ");

  if (!over && problems.length === 0) return { id: "instructions-weight", status: "pass", detail };
  const fixes = [
    ...(problems.length > 0 ? ["fix or remove the imports and skills that could not be read"] : []),
    ...(over
      ? [
          "trim the largest files, move rules a session rarely needs into a skill, or raise `instructions.maxTokens` in brain.config",
        ]
      : []),
  ];
  return { id: "instructions-weight", status: "warn", detail, fix: fixes.join("; ") };
}

function checkConfig(cli: CliContext): Check {
  if (cli.configError)
    return {
      id: "config",
      status: "fail",
      detail: `brain.config is invalid: ${cli.configError.split("\n")[0]}`,
      fix: "fix brain.config or re-run /brain-init",
    };
  if (!cli.brain.config)
    return {
      id: "config",
      status: "warn",
      detail: "no brain.config found (using core defaults)",
      fix: "run `brain init --default` or /brain-init",
    };
  return { id: "config", status: "pass", detail: `loaded ${cli.brain.configPath}` };
}

function checkDb(cli: CliContext): Check {
  if (!existsSync(cli.brain.dbPath)) {
    const detail =
      legacyIndexFiles(cli.brain.root).length > 0
        ? `${INDEX_DB_PATH} is missing: the index moved there from the brain root and is rebuilt, not moved`
        : `${INDEX_DB_PATH} is missing`;
    return { id: "db", status: "fail", detail, fix: "run `brain index`" };
  }
  const db = openDatabase(cli.brain.dbPath, { readonly: true });
  try {
    const schema = parseInt(getMeta(db, "schema_version") ?? "0", 10);
    if (schema < EXPECTED_SCHEMA_VERSION) {
      return {
        id: "db",
        status: "warn",
        detail: `schema_version ${schema} < ${EXPECTED_SCHEMA_VERSION}`,
        fix: "run `brain index --force`",
      };
    }
    // The same staleness the MCP read tools warn about.
    const { stale, indexed } = indexStaleness(db, cli.brain.root, cli.brain.taxonomy);
    if (stale > 0)
      return {
        id: "db",
        status: "warn",
        detail: `index is stale (${stale} file(s) newer than the index)`,
        fix: "run `brain index`",
      };
    return {
      id: "db",
      status: "pass",
      detail: `schema v${schema}, ${indexed} document(s), index fresh`,
    };
  } finally {
    db.close();
  }
}

/**
 * The configured search reranker: resolved through the same registry search
 * uses, so a misspelled name fails here instead of quietly searching without
 * one. Warns on a missing key (search keeps the lifecycle ordering) and on a
 * moving model alias (the measured ordering was for a pinned version).
 */
function checkReranker(cli: CliContext): Check {
  const cfg = cli.brain.config?.reranker;
  let resolved;
  try {
    resolved = resolveReranker(cfg);
  } catch (e) {
    return {
      id: "reranker",
      status: "fail",
      detail: (e as Error).message,
      fix: "fix `reranker.provider` in brain.config",
    };
  }
  if (cfg?.enabled !== true) {
    return {
      id: "reranker",
      status: "pass",
      detail: "model reranking disabled (reranker.enabled defaults to false)",
    };
  }
  if (cfg && typeof cfg.provider === "object") {
    return {
      id: "reranker",
      status: "pass",
      detail: `custom reranker '${resolved?.id ?? "(unresolved)"}'`,
    };
  }
  if (!resolved) {
    return {
      id: "reranker",
      status: "pass",
      detail: `reranking by ${cfg?.provider === "none" ? "retrieval order (none)" : "lifecycle factors (heuristic)"}, set in config`,
    };
  }
  const keyEnv = rerankerKeyEnv(cfg);
  // A key the host withholds and relays is available through the relay (#3792).
  if (!readEnvVar(keyEnv) && !relayedKey(keyEnv)) {
    return {
      id: "reranker",
      status: "warn",
      detail: `${keyEnv} not set — search keeps the lifecycle (heuristic) ordering`,
      fix: `set ${keyEnv} for enabled jev reranking, or set reranker.enabled to false`,
    };
  }
  const model = cfg?.model ?? JEV_MODEL;
  if (/-latest$|-preview$/.test(model)) {
    return {
      id: "reranker",
      status: "warn",
      detail: `reranker model '${model}' is a moving alias — ranking was measured on ${JEV_MODEL}`,
      fix: `pin reranker.model to a version such as ${JEV_MODEL}`,
    };
  }
  const excluded = cfg?.exclude?.length ?? 0;
  return {
    id: "reranker",
    status: "pass",
    detail: `jev reranker, model ${model}${excluded ? `, ${excluded} exclusion pattern(s)` : ""}`,
  };
}

async function checkEmbeddings(cli: CliContext): Promise<Check> {
  const keyEnv = missingEmbeddingKey(cli.brain.config?.embeddings);
  if (keyEnv) {
    return {
      id: "embeddings",
      status: "warn",
      detail: `${keyEnv} not set — vector search disabled (FTS still works)`,
      fix: `set ${keyEnv} to enable semantic search`,
    };
  }
  if (!existsSync(cli.brain.dbPath))
    return {
      id: "embeddings",
      status: "warn",
      detail: "no index yet",
      fix: "run `brain index --embeddings`",
    };
  const db = openDatabase(cli.brain.dbPath, { readonly: true });
  try {
    const storedModel = getMeta(db, "embedding_model");
    if (
      cli.embeddings &&
      storedModel &&
      !embeddingIdentityMatches(storedModel, cli.embeddings.id)
    ) {
      return {
        id: "embeddings",
        status: "warn",
        detail: `stored vectors from '${storedModel}' but configured provider is '${cli.embeddings.id}'`,
        fix: "run `brain index --embeddings --force`",
      };
    }
    // `vec_chunks` is a sqlite-vec virtual table: without the extension loaded
    // into THIS connection, every query against it throws and the count reads
    // as zero — which reported "no vectors stored" for a perfectly healthy
    // index. Load the extension first. This connection is read-only and this
    // check only counts, so it must not reach for the migrating entry point.
    const vec = await loadVecSupport(db);
    if (vec.reason === "extension-unavailable") {
      return {
        id: "embeddings",
        status: "warn",
        detail: "sqlite-vec could not be loaded — vector count unknown, vector search disabled",
        fix: "reinstall dependencies (`bun install`) so sqlite-vec is available",
      };
    }

    let vecCount = 0;
    try {
      vecCount = vectorCount(db);
    } catch {
      /* vec table absent */
    }
    if (vecCount === 0)
      return {
        id: "embeddings",
        status: "warn",
        detail: "API key set but no vectors stored",
        fix: "run `brain index --embeddings`",
      };
    return {
      id: "embeddings",
      status: "pass",
      detail: `${vecCount} vector(s), model ${storedModel ?? "?"}`,
    };
  } finally {
    db.close();
  }
}

function checkMcpRegistration(
  registration: unknown,
  source: string,
  // null = only probe absolute paths. Relative args in ~/.claude.json resolve
  // against whatever cwd the MCP client uses, not the config's directory, so
  // probing them from here would produce false negatives.
  baseDir: string | null,
): Check {
  const args =
    registration &&
    typeof registration === "object" &&
    Array.isArray((registration as { args?: unknown }).args)
      ? (registration as { args: unknown[] }).args
      : [];
  for (const arg of args) {
    if (typeof arg !== "string" || !/\.(?:[cm]?[jt]s)$/.test(arg)) continue;
    const path = isAbsolute(arg) ? arg : baseDir === null ? null : resolve(baseDir, arg);
    if (path === null) continue;
    if (!existsSync(path)) {
      return {
        id: "mcp",
        status: "fail",
        detail: `registered in ${source}, but referenced MCP file does not exist: ${path}`,
        fix: "register with `brain mcp` instead of a source-file path",
      };
    }
  }
  return { id: "mcp", status: "pass", detail: `registered in ${source}` };
}

function formatSubprocessFailure(proc: ReturnType<typeof Bun.spawnSync>): string {
  const stderr = proc.stderr ? new TextDecoder().decode(proc.stderr).trim() : "";
  if (proc.signalCode) {
    return stderr
      ? `${stderr} (terminated by signal ${proc.signalCode})`
      : `terminated by signal ${proc.signalCode}`;
  }
  if (proc.exitCode !== null) {
    return stderr ? `${stderr} (exit code ${proc.exitCode})` : `exit code ${proc.exitCode}`;
  }
  return stderr || "subprocess failed to start";
}

const GH_PRIVACY_TIMEOUT_MS = 15_000;

function checkMcp(root: string): Check {
  const localMcp = join(root, ".mcp.json");
  if (existsSync(localMcp)) {
    try {
      const cfg = JSON.parse(readFileSync(localMcp, "utf-8"));
      if (cfg?.mcpServers?.brain) {
        return checkMcpRegistration(cfg.mcpServers.brain, "project .mcp.json", root);
      }
    } catch {
      /* fall through */
    }
  }
  const globalCfg = join(homedir(), ".claude.json");
  if (existsSync(globalCfg)) {
    try {
      const cfg = JSON.parse(readFileSync(globalCfg, "utf-8"));
      if (cfg?.mcpServers?.brain) {
        return checkMcpRegistration(cfg.mcpServers.brain, "~/.claude.json", null);
      }
    } catch {
      /* fall through */
    }
  }
  if (which("claude")) {
    const proc = Bun.spawnSync(["claude", "mcp", "list"], { timeout: 15_000 });
    if (proc.exitCode !== 0 || proc.signalCode) {
      return {
        id: "mcp",
        status: "warn",
        detail: `could not check MCP registration via \`claude mcp list\` (${formatSubprocessFailure(proc)})`,
      };
    }
    const out = new TextDecoder().decode(proc.stdout);
    if (/\bbrain\b/.test(out))
      return { id: "mcp", status: "pass", detail: "registered (claude mcp list)" };
    return {
      id: "mcp",
      status: "warn",
      detail: "brain MCP server not registered",
      fix: "run `claude mcp add brain -- bun node_modules/.bin/brain mcp`",
    };
  }
  return {
    id: "mcp",
    status: "warn",
    detail: "could not determine MCP registration (no .mcp.json / ~/.claude.json / claude CLI)",
    fix: "register the brain MCP server with your agent",
  };
}

function checkDeps(root: string): Check {
  const nm = join(root, "node_modules");
  if (!existsSync(nm)) {
    // Monorepo dev: node_modules may live at a workspace root above the brain.
    if (
      !existsSync(join(root, "..", "node_modules")) &&
      !existsSync(join(root, "..", "..", "node_modules"))
    ) {
      // Warn (not fail): if the CLI is running at all, @schlessera/brain resolved
      // — a locally-missing node_modules is advisory (git hooks/tests need it).
      return {
        id: "deps",
        status: "warn",
        detail: "node_modules not found in the brain repo",
        fix: "run `bun install`",
      };
    }
  }
  return { id: "deps", status: "pass", detail: "dependencies installed" };
}

function checkVersion(): Check {
  try {
    return { id: "version", status: "pass", detail: `@schlessera/brain ${packageVersion()}` };
  } catch {
    return { id: "version", status: "warn", detail: "could not read core package version" };
  }
}

/** Loose objects above this many bytes warn: `brain maintain` packs them. */
const LOOSE_OBJECTS_WARN_BYTES = 100 * 1024 * 1024;

/**
 * Git storage health, read-only. Loose objects are packed by `brain
 * maintain`. A `refs/original/` backup (left by `git filter-branch`) pins
 * everything the rewrite meant to drop; removing it cannot be undone, so the
 * command is shown as text and never run, not even by `--fix`.
 */
function checkGitStorage(root: string): Check {
  let loose;
  let backups: string[];
  try {
    if (!isGitWorkTree(root))
      return { id: "git-storage", status: "pass", detail: "not a git repository" };
    loose = looseObjects(root);
    backups = originalRefs(root);
  } catch (e) {
    return {
      id: "git-storage",
      status: "warn",
      detail: `could not read git storage: ${(e as Error).message}`,
    };
  }
  const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  const problems: string[] = [];
  const fixes: string[] = [];
  if (loose.bytes > LOOSE_OBJECTS_WARN_BYTES) {
    problems.push(`${loose.count} loose object(s) use ${mb(loose.bytes)}`);
    fixes.push("run `brain maintain` to pack them");
  }
  if (backups.length > 0) {
    problems.push(
      `${backups.length} filter-branch backup ref(s) keep rewritten history alive: ${backups.join(", ")}`,
    );
    fixes.push(
      "if the rewrite is final, delete them by hand — this cannot be undone: " +
        "`git for-each-ref --format='delete %(refname)' refs/original/ | git update-ref --stdin`",
    );
  }
  if (problems.length === 0) {
    return {
      id: "git-storage",
      status: "pass",
      detail: `${loose.count} loose object(s), ${mb(loose.bytes)}; no refs/original backups`,
    };
  }
  return { id: "git-storage", status: "warn", detail: problems.join("; "), fix: fixes.join("; ") };
}

/**
 * A stored eval baseline recorded on another `@schlessera/brain` version is
 * a reminder, not a failure: upgrades arrive by version bump, and comparing
 * the new version's ranking against the old one is a step for a person.
 */
function checkEvalBaseline(root: string): Check {
  const path = join(root, "evals", "baseline.json");
  if (!existsSync(path))
    return { id: "eval-baseline", status: "pass", detail: "no evals/baseline.json" };
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(path, "utf-8")) as { meta?: { version?: unknown } }).meta
      ?.version;
  } catch (e) {
    return {
      id: "eval-baseline",
      status: "warn",
      detail: `evals/baseline.json could not be read: ${(e as Error).message}`,
    };
  }
  const installed = packageVersion();
  if (version === installed) {
    return {
      id: "eval-baseline",
      status: "pass",
      detail: `evals/baseline.json matches the installed version (${installed})`,
    };
  }
  return {
    id: "eval-baseline",
    status: "warn",
    detail: `evals/baseline.json was recorded with ${typeof version === "string" ? version : "an unknown version"}; ${installed} is installed`,
    fix: "run `brain eval --baseline evals/baseline.json`",
  };
}

export function checkPrivacy(root: string, timeoutMs = GH_PRIVACY_TIMEOUT_MS): Check {
  if (!gitInstalled())
    return {
      id: "privacy",
      status: "warn",
      detail: `${GIT_MISSING}, so the remote's visibility was not checked`,
    };
  const hasRemoteProc = Bun.spawnSync(["git", "-C", root, "remote", "get-url", "origin"]);
  const hasRemote = hasRemoteProc.exitCode === 0 && !hasRemoteProc.signalCode;
  if (!hasRemote)
    return { id: "privacy", status: "pass", detail: "no git remote (nothing published)" };
  if (!which("gh"))
    return {
      id: "privacy",
      status: "warn",
      detail: "git remote exists but gh CLI unavailable — verify the repo is PRIVATE manually",
    };
  const proc = Bun.spawnSync(["gh", "repo", "view", "--json", "visibility"], {
    cwd: root,
    timeout: timeoutMs,
  });
  if (proc.exitCode !== 0 || proc.signalCode) {
    const detail = proc.signalCode
      ? `could not query repo visibility via gh (${formatSubprocessFailure(proc)})`
      : "could not query repo visibility via gh";
    return { id: "privacy", status: "warn", detail };
  }
  try {
    const visibility = String(
      JSON.parse(new TextDecoder().decode(proc.stdout)).visibility || "",
    ).toUpperCase();
    if (visibility === "PUBLIC") {
      return {
        id: "privacy",
        status: "fail",
        detail: "the git remote is PUBLIC — a personal brain must stay private",
        fix: "make the repository private (gh repo edit --visibility private)",
      };
    }
    return {
      id: "privacy",
      status: "pass",
      detail: `repository visibility: ${visibility.toLowerCase()}`,
    };
  } catch {
    return { id: "privacy", status: "warn", detail: "could not parse gh repo visibility" };
  }
}

async function checkSqliteVecMac(): Promise<Check> {
  if (process.platform !== "darwin")
    return { id: "sqlite-vec-macos", status: "pass", detail: "n/a (not macOS)" };
  try {
    const { load } = await import("sqlite-vec");
    const db = new Database(":memory:");
    load(db);
    vecVersion(db);
    db.close();
    return {
      id: "sqlite-vec-macos",
      status: "pass",
      detail: "sqlite-vec loads on this macOS SQLite",
    };
  } catch (e) {
    return {
      id: "sqlite-vec-macos",
      status: "warn",
      detail: `sqlite-vec cannot load: ${(e as Error).message}`,
      fix: "Apple's system SQLite blocks extensions — call Database.setCustomSQLite(<brew libsqlite3>) or `brew install sqlite`",
    };
  }
}

/**
 * `search.language` and the full-text index agree: the index was built with
 * the tokenizer the configured language names. A mismatch is repaired by the
 * next `brain index`, which rebuilds the table.
 */
function checkSearchLanguage(cli: CliContext): Check {
  const language = cli.brain.taxonomy.searchLanguage;
  const wanted = ftsTokenizer(language);
  if (!existsSync(cli.brain.dbPath)) {
    return {
      id: "search-language",
      status: "pass",
      detail: `search.language "${language}"; no index yet`,
    };
  }
  let built: string | null = null;
  try {
    const db = openDatabase(cli.brain.dbPath, { readonly: true });
    try {
      built = builtFtsTokenizer(db);
    } finally {
      db.close();
    }
  } catch (e) {
    return {
      id: "search-language",
      status: "warn",
      detail: `could not read the index: ${(e as Error).message}`,
    };
  }
  if (built === wanted) {
    return {
      id: "search-language",
      status: "pass",
      detail: `search.language "${language}", index tokenizer ${wanted}`,
    };
  }
  return {
    id: "search-language",
    status: "warn",
    detail: `search.language "${language}" wants tokenizer ${wanted}, the index was built with ${built ?? "no full-text table"}`,
    fix: "run `brain index`, which rebuilds the full-text index",
  };
}

/** `path` as one shell word: single-quoted unless it is plainly safe. */
function shellWord(path: string): string {
  return /^[\w./@+-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

/**
 * Committed tool leftovers (OS metadata, editor swap files, LaTeX
 * byproducts): the same list `brain sync assess` treats as ARTIFACT and the
 * template `.gitignore` ignores. The fix is shown as text, never run: taking
 * a file out of the index is the user's call.
 */
function checkTrackedLeftovers(root: string): Check {
  if (!gitInstalled()) return { id: "tracked-leftovers", status: "warn", detail: GIT_MISSING };
  if (!isGitRepo(root))
    return { id: "tracked-leftovers", status: "pass", detail: "not a git repository" };
  const proc = Bun.spawnSync(["git", "-C", root, "ls-files", "-z"]);
  if (proc.exitCode !== 0 || proc.signalCode) {
    return {
      id: "tracked-leftovers",
      status: "warn",
      detail: `git ls-files failed: ${formatSubprocessFailure(proc)}`,
    };
  }
  const leftovers = new TextDecoder()
    .decode(proc.stdout)
    .split("\0")
    .filter((path) => path !== "" && isToolLeftover(path))
    .sort();
  if (leftovers.length === 0)
    return { id: "tracked-leftovers", status: "pass", detail: "no committed tool leftovers" };
  const shown = leftovers.slice(0, 10);
  const more =
    leftovers.length > shown.length ? ` and ${leftovers.length - shown.length} more` : "";
  return {
    id: "tracked-leftovers",
    status: "warn",
    detail: `${leftovers.length} committed tool leftover(s): ${shown.join(", ")}${more}`,
    // --literal-pathspecs: a file named `:(exclude)cv.aux` or `*.aux` is that
    // file, not a pathspec that selects others.
    fix: `untrack them (the files stay on disk), then commit: git --literal-pathspecs rm --cached -- ${shown.map(shellWord).join(" ")}`,
  };
}

/**
 * What the tracked binaries weigh, measured on the blobs in git's index
 * (what a clone downloads), not on the work tree: the five largest media
 * files, and any tracked file over `media.maxTrackedBytes`, which warns. A
 * file in Git LFS is stored as a small pointer, so it is counted as that, and
 * named. Anything the check could not inspect makes it warn rather than pass.
 * Repository and pack size are the `git-storage` check's.
 */
function checkTrackedMedia(cli: CliContext): Check {
  const root = cli.brain.root;
  const { maxTrackedBytes } = mediaPolicy(cli.brain.config);
  if (!gitInstalled()) return { id: "tracked-media", status: "warn", detail: GIT_MISSING };
  if (!isGitRepo(root))
    return { id: "tracked-media", status: "pass", detail: "not a git repository" };
  const { files, problems } = indexedFiles(root);
  const bySize = (a: IndexedFile, b: IndexedFile) =>
    b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const list = (entries: IndexedFile[]) =>
    entries.map((f) => `${f.path} (${formatBytes(f.bytes)})`).join(", ");
  const lfs = files.filter((f) => f.lfs);
  const content = files.filter((f) => !f.lfs);
  const largest = content
    .filter((f) => isMediaPath(f.path))
    .sort(bySize)
    .slice(0, 5);
  const over = content.filter((f) => f.bytes > maxTrackedBytes).sort(bySize);
  const parts = [
    largest.length > 0 ? `largest tracked binaries: ${list(largest)}` : "no tracked binaries",
  ];
  if (lfs.length > 0) parts.push(`${lfs.length} file(s) in Git LFS`);
  if (over.length > 0) {
    parts.unshift(
      `${over.length} tracked file(s) over media.maxTrackedBytes (${formatBytes(maxTrackedBytes)}): ${list(over.slice(0, 5))}${over.length > 5 ? ` and ${over.length - 5} more` : ""}`,
    );
  }
  if (problems.length > 0) {
    parts.unshift(
      `could not inspect ${problems.length} tracked file(s), so the figures are incomplete: ${problems.slice(0, 3).join("; ")}`,
    );
  }
  if (over.length === 0 && problems.length === 0)
    return { id: "tracked-media", status: "pass", detail: parts.join("; ") };
  return {
    id: "tracked-media",
    status: "warn",
    detail: parts.join("; "),
    fix:
      over.length > 0
        ? "keep large masters out of git (a media.ignore glob, or Git LFS), or raise media.maxTrackedBytes; see docs/media.md"
        : "check the repository with `git fsck`",
  };
}

/**
 * Root-level `brain.db` files from releases before 0.44.0. The index lives in
 * `.brain-index/` now and nothing reads these, but they still hold document
 * bodies, and a hosted turn whose provider policy hides a folder must not be
 * able to read an old copy of it. Disposable, so `--fix` deletes them.
 */
function legacyIndexFiles(root: string): string[] {
  return LEGACY_INDEX_FAMILY.filter((name) =>
    lstatSync(join(root, name), { throwIfNoEntry: false }),
  );
}

function checkLegacyIndex(root: string): Check {
  const found = legacyIndexFiles(root);
  if (found.length === 0)
    return { id: "legacy-index", status: "pass", detail: "no index files left in the brain root" };
  return {
    id: "legacy-index",
    status: "warn",
    detail: `${found.join(", ")} in the brain root ${found.length === 1 ? "is an index" : "are index files"} from an earlier release; the index now lives in .brain-index/`,
    fix: "run `brain doctor --fix`, which deletes them (the index is rebuilt from Markdown, never moved)",
  };
}

/** Delete the legacy root-level index family; a directory under one of the names is left alone. */
function removeLegacyIndex(root: string): boolean {
  let removed = false;
  for (const name of legacyIndexFiles(root)) {
    const path = join(root, name);
    if (lstatSync(path).isDirectory())
      throw new Error(`${name} in the brain root is a directory; remove it by hand`);
    unlinkSync(path);
    removed = true;
  }
  return removed;
}

/**
 * Generated-text caches a release before 0.44.0 kept at the brain root. They
 * moved into `.brain-cache/` (#2725), where a hosted turn whose provider
 * policy hides a folder can have them masked as one directory. They are
 * committed and paid for, so `--fix` moves their lines; the next index run
 * would too.
 */
function legacyCacheFiles(root: string): string[] {
  return LEGACY_SIDECAR_CACHES.map((pair) => pair.legacy).filter((name) =>
    lstatSync(join(root, name), { throwIfNoEntry: false }),
  );
}

function checkLegacyCaches(root: string): Check {
  const found = legacyCacheFiles(root);
  if (found.length === 0)
    return {
      id: "legacy-caches",
      status: "pass",
      detail: `no generated-text caches left in the brain root`,
    };
  return {
    id: "legacy-caches",
    status: "warn",
    detail: `${found.join(", ")} in the brain root ${found.length === 1 ? "is a cache" : "are caches"} from an earlier release; the caches now live in ${CACHE_DIR}/`,
    fix: `run \`brain doctor --fix\` or \`brain index\`, which move every line into ${CACHE_DIR}/ and delete the old file`,
  };
}

/**
 * The scratch area must be gitignored before anything writes there (#310),
 * or a render could land in the brain's history. Fixable: `--fix` adds the
 * line to `.gitignore`.
 */
function checkScratch(root: string): Check {
  if (!gitInstalled()) {
    return {
      id: "scratch",
      status: "warn",
      detail: `${GIT_MISSING}, so whether ${SCRATCH_DIR}/ is gitignored was not checked`,
    };
  }
  try {
    if (scratchIgnored(root))
      return { id: "scratch", status: "pass", detail: `${SCRATCH_DIR}/ is gitignored` };
  } catch (error) {
    if (error instanceof ScratchRedirectedError) {
      return { id: "scratch", status: "fail", detail: error.message, fix: "remove the symlink" };
    }
    throw error;
  }
  return {
    id: "scratch",
    status: "warn",
    detail: `${SCRATCH_DIR}/ is not gitignored, so renders and image drafts cannot be written there`,
    fix: "run `brain doctor --fix`",
  };
}

/**
 * The sidecar caches and the stats history should union-merge in any git
 * merge, not only in `brain sync pull`, or a plain `git pull` conflicts on
 * them. What counts is
 * the brain's own committed `.gitattributes`, which every clone gets; `--fix`
 * appends the `merge=union` lines there. A clone-local rule
 * (`info/attributes`, `core.attributesFile`) can neither stand in for a
 * missing committed rule nor be fixed by another line in the file, so one
 * that overrides the committed rule is reported on its own, with no fix.
 */
function checkCacheMerge(root: string): Check {
  let portable: string[];
  let effective: string[];
  try {
    portable = cachesWithoutPortableUnionMerge(root);
    effective = cachesWithoutUnionMerge(root);
  } catch (error) {
    return { id: "cache-merge", status: "warn", detail: (error as Error).message };
  }
  const list = (files: string[]) =>
    files.length <= 1
      ? files.join("")
      : `${files.slice(0, -1).join(", ")} and ${files[files.length - 1]}`;
  if (portable.length > 0) {
    return {
      id: "cache-merge",
      status: "warn",
      detail: `.gitattributes gives ${list(portable)} no merge=union attribute, so a plain git merge conflicts on ${portable.length === 1 ? "it" : "them"}`,
      fix: "run `brain doctor --fix`",
    };
  }
  if (effective.length > 0) {
    return {
      id: "cache-merge",
      status: "warn",
      detail: `.gitattributes union-merges ${list(effective)}, but a rule local to this clone (.git/info/attributes or core.attributesFile) overrides it`,
      fix: "remove the overriding rule from .git/info/attributes or the file core.attributesFile names",
    };
  }
  return {
    id: "cache-merge",
    status: "pass",
    detail: "the sidecar caches and the stats history union-merge (.gitattributes)",
  };
}

/**
 * The standalone Google home (#4208, plan §10): `BRAIN_GOOGLE_HOME` or its
 * default must not lie inside, or hold, a brain repository, where its
 * credential would become part of the brain. Only its placement fails the
 * check; a placement it cannot establish (an unreadable or unsafe directory
 * above the home) warns; a home that does not exist yet passes, and its
 * owner and mode are `brain google status`'s to report.
 */
export function checkGoogleStandaloneHome(root: string): Check {
  const env = resolveEnv().google;
  const home = standaloneGoogleHome(env);
  const placed = checkGoogleHome(home.path, root, { rootUid: env.rootUid });
  const fix =
    "set BRAIN_GOOGLE_HOME to an absolute directory outside every brain repository, and move the Google home there";
  if (
    !placed.ok &&
    ["home_invalid", "home_inside_brain", "home_holds_brain"].includes(placed.reason)
  ) {
    return {
      id: "google-home",
      status: "fail",
      detail: `${home.path} (${home.source}): ${placed.detail}`,
      fix,
    };
  }
  // Where it lies could not be established: never a pass.
  if (!placed.ok && ["home_unreadable", "home_ancestor_unsafe"].includes(placed.reason)) {
    return {
      id: "google-home",
      status: "warn",
      detail: `${home.path} (${home.source}): ${placed.detail}`,
      fix,
    };
  }
  return {
    id: "google-home",
    status: "pass",
    detail: `standalone Google home ${home.path} is outside every brain repository`,
  };
}

/**
 * Run one check, and report a check that throws as a `warn` naming its error
 * instead of losing the whole battery: a doctor that crashes tells the user
 * nothing about the checks that would have passed.
 */
export async function guarded(id: string, check: () => Check | Promise<Check>): Promise<Check> {
  try {
    return await check();
  } catch (e) {
    return {
      id,
      status: "warn",
      detail: `the check itself failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** A fix `applyFixes` can attempt, named by the id of the check it repairs. */
type FixId =
  | "git-hooks"
  | "scratch"
  | "cache-merge"
  | "symlinks"
  | "deps"
  | "db"
  | "embeddings"
  | "legacy-index"
  | "legacy-caches"
  | "mcp";

/**
 * One row of the battery: the check's id, the check, and the fixes that can
 * change its result. A row without that list is affected by every fix, so a
 * missing declaration re-runs the check after `--fix` rather than reusing a
 * stale result. Declare a list only with the reason no other fix reaches what
 * the check reads; `deps` runs an arbitrary `bun install`, `symlinks` also
 * installs bin links, and the `db` fix's index run also migrates the legacy
 * caches.
 */
type BatteryRow = [id: string, check: () => Check | Promise<Check>, affectedBy?: readonly FixId[]];

async function runChecks(
  cli: CliContext,
  after?: { previous: Check[]; attempted: ReadonlySet<FixId> },
): Promise<Check[]> {
  const root = cli.brain.root;
  const battery: BatteryRow[] = [
    // The running Bun's own version.
    ["runtime", () => checkRuntime(), []],
    ["git-hooks", () => checkGitHooks(root)],
    ["symlinks", () => checkSymlinks(root)],
    ["shadowed-commands", () => checkShadowedCommands(cli)],
    ["instructions-weight", () => checkInstructionsWeight(cli)],
    ["config", () => checkConfig(cli)],
    ["db", () => checkDb(cli)],
    ["legacy-index", () => checkLegacyIndex(root)],
    ["legacy-caches", () => checkLegacyCaches(root)],
    ["embeddings", () => checkEmbeddings(cli)],
    ["reranker", () => checkReranker(cli)],
    // `claude mcp add` writes the registration; `bun install`, and the skill
    // and bin links `symlinks` restores, can create the file a registration
    // names.
    ["mcp", () => checkMcp(root), ["mcp", "deps", "symlinks"]],
    ["deps", () => checkDeps(root)],
    // The running package's own manifest. `deps` installs only into a brain
    // with no node_modules, which therefore does not hold the running package.
    ["version", () => checkVersion(), []],
    // The remote's visibility on GitHub; no fix touches a remote.
    ["privacy", () => checkPrivacy(root), []],
    ["eval-baseline", () => checkEvalBaseline(root)],
    // Loose objects and refs/original. Only `deps` can write a git object or
    // a ref: `bun install` runs the brain's own lifecycle scripts.
    ["git-storage", () => checkGitStorage(root), ["deps"]],
    // Both read git's index; only those lifecycle scripts can stage into or
    // out of it.
    ["tracked-leftovers", () => checkTrackedLeftovers(root), ["deps"]],
    ["tracked-media", () => checkTrackedMedia(cli), ["deps"]],
    ["scratch", () => checkScratch(root)],
    ["search-language", () => checkSearchLanguage(cli)],
    ["cache-merge", () => checkCacheMerge(root)],
    ["sqlite-vec-macos", () => checkSqliteVecMac()],
    ["google-home", () => checkGoogleStandaloneHome(root)],
  ];
  const checks: Check[] = [];
  for (const [i, [id, check, affectedBy]] of battery.entries()) {
    // After fixes, keep a first result no attempted fix can have changed.
    const affected =
      after &&
      (affectedBy === undefined
        ? after.attempted.size > 0
        : affectedBy.some((fix) => after.attempted.has(fix)));
    checks.push(after && !affected ? after.previous[i]! : await guarded(id, check));
  }
  return checks;
}

/**
 * Apply the auto-fixable checks currently not passing. Returns the ids of the
 * fixes that took effect (`fixesApplied`) and of every fix it attempted,
 * whether or not it succeeded.
 */
async function applyFixes(
  cli: CliContext,
  checks: Check[],
): Promise<{ applied: string[]; attempted: Set<FixId> }> {
  const root = cli.brain.root;
  const applied: string[] = [];
  const attempted = new Set<FixId>();
  const failing = new Set(checks.filter((c) => c.status !== "pass").map((c) => c.id));

  if (failing.has("git-hooks")) {
    attempted.add("git-hooks");
    // installGitHooks throws when the packaged hooks are missing (e.g. a
    // source checkout before `bun run build`) — record the failed fix and
    // keep running the rest of the battery.
    try {
      const result = installGitHooks(root);
      if (result.installed) applied.push("git-hooks");
      else if (result.skipped)
        console.error(`doctor --fix: git-hooks fix failed: ${result.skipped}`);
    } catch (e) {
      console.error(`doctor --fix: git-hooks fix failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (failing.has("scratch") && gitInstalled()) {
    attempted.add("scratch");
    // A symlinked scratch is not fixable by a line; the check already said so.
    // Without git, whether the line is needed cannot be asked.
    try {
      if (ignoreScratch(root)) applied.push("scratch");
    } catch (e) {
      // Anything else (a `.brain` that is a file, say) is reported by the check
      // too; record it and keep going rather than lose the rest of the fixes.
      const reason =
        e instanceof ScratchRedirectedError || e instanceof WriteRefusedError
          ? "refused"
          : "failed";
      console.error(
        `doctor --fix: scratch fix ${reason}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (failing.has("cache-merge")) {
    attempted.add("cache-merge");
    try {
      if (unionMergeCaches(root)) applied.push("cache-merge");
    } catch (e) {
      console.error(`doctor --fix: cache-merge fix failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (failing.has("symlinks")) {
    attempted.add("symlinks");
    // A `.claude/skills` that is not a directory makes the sync throw; the
    // check already said what to do, so record it and keep going.
    try {
      const { emitters } = resolveEmitters(cli.brain);
      syncSkills({ root, modules: cli.brain.modules }, { emitters });
      installBinLinks(root);
      applied.push("symlinks");
    } catch (e) {
      console.error(`doctor --fix: symlinks fix failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (failing.has("deps")) {
    attempted.add("deps");
    const proc = Bun.spawnSync(["bun", "install"], { cwd: root });
    if (proc.exitCode === 0 && !proc.signalCode) {
      applied.push("deps");
    } else {
      console.error(`doctor --fix: deps fix failed: ${formatSubprocessFailure(proc)}`);
    }
  }
  if (failing.has("db") || failing.has("embeddings")) {
    if (failing.has("db")) attempted.add("db");
    if (failing.has("embeddings")) attempted.add("embeddings");
    await reindexWithProviders(cli);
    if (failing.has("db")) applied.push("db");
    if (failing.has("embeddings") && cli.embeddings) applied.push("embeddings");
  }
  // After the db fix, so the rebuilt index exists before the old copy goes.
  if (failing.has("legacy-index")) {
    attempted.add("legacy-index");
    try {
      if (removeLegacyIndex(root)) applied.push("legacy-index");
    } catch (e) {
      console.error(`doctor --fix: legacy-index fix failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (failing.has("legacy-caches")) {
    attempted.add("legacy-caches");
    try {
      // The db fix's index run may already have moved them.
      migrateSidecarCaches(root);
      if (legacyCacheFiles(root).length === 0) applied.push("legacy-caches");
      else
        console.error(
          "doctor --fix: legacy-caches fix failed: the brain root could not be written",
        );
    } catch (e) {
      console.error(
        `doctor --fix: legacy-caches fix failed: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
  const mcpCheck = checks.find((c) => c.id === "mcp");
  if (mcpCheck && mcpCheck.status !== "pass" && mcpCheck.fix !== undefined && which("claude")) {
    attempted.add("mcp");
    const brainBin = resolve(root, "node_modules/.bin/brain");
    const proc = Bun.spawnSync(["claude", "mcp", "add", "brain", "--", "bun", brainBin, "mcp"], {
      cwd: root,
    });
    if (proc.exitCode === 0 && !proc.signalCode) {
      applied.push("mcp");
    } else {
      console.error(`doctor --fix: mcp fix failed: ${formatSubprocessFailure(proc)}`);
    }
  }

  return { applied, attempted };
}

export const doctorCommand: CoreCommand = {
  summary: "Run the health check battery (add --fix to auto-repair)",
  flags: { boolean: ["fix"], value: [] },
  helpBlock: HELP,
  async run(args, cli): Promise<void> {
    const { flags } = parseArgs(args);

    let checks = await runChecks(cli);
    let applied: string[] = [];
    if (flags.fix === true) {
      const fixes = await applyFixes(cli, checks);
      applied = fixes.applied;
      // Re-run what an attempted fix can have changed, to reflect the repairs.
      checks = await runChecks(cli, { previous: checks, attempted: fixes.attempted });
    }

    emit(cli.json, { checks, ...(flags.fix === true ? { fixesApplied: applied } : {}) }, () => {
      console.log("brain doctor:\n");
      for (const c of checks) {
        const mark = c.status === "pass" ? "ok  " : c.status === "warn" ? "warn" : "FAIL";
        console.log(`  [${mark}] ${c.id.padEnd(18)} ${c.detail}`);
        if (c.status !== "pass" && c.fix) console.log(`         fix: ${c.fix}`);
      }
      if (flags.fix === true)
        console.log(`\nFixes applied: ${applied.length ? applied.join(", ") : "none"}`);
    });

    // Doctor is a diagnostic report (exit 0). Failures are conveyed in the
    // `checks` array — the skill reads them and repairs with consent.
  },
};
