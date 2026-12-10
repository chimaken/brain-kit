/** Read-only, data-only governance policy input. Enforcement belongs to its owning siblings. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseFrontmatter } from "./frontmatter-parse.js";
import { TrustedSourcesSchema, type TrustRule } from "./taint-trust.js";
export * from "./taint-trust.js";
import { PROTECTED_TIER_B } from "./protected-paths.js";
import {
  GooglePolicySchema,
  resolveGooglePolicy,
  type GooglePolicyInput,
} from "./google/policy.js";

export const GOVERNANCE_POLICY_PATH = "context/policies/governance.md";
/** Bound the data-only host read, including the ignored prose body. */
export const GOVERNANCE_POLICY_MAX_BYTES = 1024 * 1024;
const amount = z.number().finite().nonnegative();
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().min(1);
const strings = z.array(text);
const relativePath = text.refine(
  (value) =>
    !value.startsWith("/") &&
    !value.startsWith("~") &&
    !/^[A-Za-z]:/.test(value) &&
    !value.includes("\\") &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  "Use a canonical brain-relative path without empty, dot or parent segments",
);
const budget = z.strictObject({
  warn_usd: amount.optional(),
  block_usd: amount.optional(),
  warn_tokens: count.optional(),
  block_tokens: count.optional(),
});
const command = z.strictObject({ pattern: text, reason: z.string().optional() });
/** Anchored policy sources use the existing case-insensitive regex compiler semantics. */
const commands = z.array(command).transform((entries, ctx) => {
  const valid = entries.filter((entry) => {
    try {
      new RegExp(entry.pattern, "i");
      return true;
    } catch {
      return false;
    }
  });
  if (entries.length && !valid.length)
    ctx.addIssue({
      code: "custom",
      message:
        "Nonempty command list contains no valid regular expression; repair it or explicitly use []",
    });
  return valid;
});

const outwardRules = z
  .array(z.strictObject({ command: text, remotes: strings }))
  .transform((entries, ctx) => {
    const valid = entries.filter((entry) => {
      try {
        new RegExp(entry.command, "i");
        return true;
      } catch {
        return false;
      }
    });
    if (entries.length && !valid.length)
      ctx.addIssue({
        code: "custom",
        message:
          "Nonempty outward allow list contains no valid regular expression; repair it or explicitly use []",
      });
    return valid;
  });

/** GitHub's owner and repository name grammar, as the host GitHub tools check it (#3797). */
const GITHUB_OWNER = "[A-Za-z0-9-]{1,39}";
const GITHUB_REPO = "[A-Za-z0-9._-]{1,100}";
const GITHUB_WRITE_ENTRY = new RegExp(`^${GITHUB_OWNER}/(?:\\*|${GITHUB_REPO})$`, "u");
/** The most entries one `outward.github.repositories` list may hold. */
export const GITHUB_WRITE_REPOSITORIES_MAX = 256;
/**
 * The repositories open to the host GitHub write tools (#3798): `owner/repo`
 * exactly, or every repository of one owner as `owner/*`. Nothing else is a
 * pattern, and a malformed entry invalidates the policy rather than being
 * skipped, so a typo never widens or silently narrows the list.
 */
const githubWriteRepositories = z
  .array(
    z
      .string()
      .regex(GITHUB_WRITE_ENTRY, "Use owner/repo or owner/* with GitHub's name rules")
      .refine((entry) => !/\/\.{1,2}$/u.test(entry), "A repository cannot be named . or .."),
  )
  .max(GITHUB_WRITE_REPOSITORIES_MAX);

/**
 * The first `outward.github.repositories` entry that opens `repository`
 * (`owner/repo`) to GitHub writes, with its index, or null. Owner and
 * repository compare without case, as GitHub's names do. An absent or empty
 * list opens nothing.
 */
export function githubWriteAllowance(
  repositories: readonly string[],
  repository: string,
): { index: number; entry: string } | null {
  const [owner, repo, ...rest] = repository.toLowerCase().split("/");
  if (!owner || !repo || repo === "*" || rest.length) return null;
  for (const [index, entry] of repositories.entries()) {
    const [allowedOwner, allowedRepo] = entry.toLowerCase().split("/");
    if (allowedOwner === owner && (allowedRepo === "*" || allowedRepo === repo))
      return { index, entry };
  }
  return null;
}

/** Each Apify consent family independently refuses, asks per operation, or admits what policy names (#3160). */
const apifyMode = z.enum(["deny", "ask", "allow"]);
export const APIFY_MAX_ACTOR_GRANTS = 64;
/**
 * The largest single-run cap a grant may name; keeps integer microdollars exact.
 * The Apify operation catalog (`@schlessera/brain-apify/internal/catalog`)
 * states the same bound for its input schemas; it cannot import it from here,
 * because the catalog stays free of Node built-ins for the browser, and a
 * test in packages/apify holds the two equal.
 */
export const APIFY_MAX_RUN_USD = 1_000_000;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u, "Use a lowercase hex SHA-256 digest");
/** YAML reads an unquoted timestamp as a Date; either form names one instant, kept as ISO 8601. */
const instant = z.union([z.iso.datetime({ offset: true }), z.date()]).transform((value, ctx) => {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(time)) {
    ctx.addIssue({ code: "custom", message: "Use a valid ISO 8601 instant" });
    return z.NEVER;
  }
  return new Date(time).toISOString();
});
const exactHttpsOrigin = text.refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}, "Use an exact https origin such as https://example.org, without path or trailing slash");
/**
 * One standing concrete Actor grant (#3160, the selected contract's shape).
 * It matches only this account, immutable Actor id, build, qualified profile,
 * input-schema and pricing fingerprint, every target origin and a run cap no
 * larger than `max_run_usd`, until `expires_at`. Written only through the
 * existing policy approval; an approved operation never creates one.
 */
const apifyActorGrant = z.strictObject({
  account_id: z.string().regex(/^[A-Za-z0-9]{1,64}$/u, "Use the Apify account id"),
  actor_id: z
    .string()
    .regex(/^[A-Za-z0-9]{1,64}$/u, "Use the immutable Apify Actor id, not its name"),
  build_number: z
    .string()
    .regex(
      /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/u,
      "Use an exact build number such as 1.2.3, not a tag",
    ),
  profile_id: z.string().regex(/^[a-z0-9][a-z0-9._@-]{0,127}$/u, "Use a qualified profile id"),
  schema_sha256: sha256,
  pricing_sha256: sha256,
  origins: z.array(exactHttpsOrigin).max(64),
  expires_at: instant,
  max_run_usd: z.number().finite().positive().max(APIFY_MAX_RUN_USD),
});

/** Upper bounds that keep every Apify limit an exact integer in microdollars, bytes or seconds. */
export const APIFY_LIMIT_BOUNDS = Object.freeze({
  usd: APIFY_MAX_RUN_USD,
  count: 1_000_000,
  runtime_seconds: 7 * 86_400,
  result_items: 1_000_000,
  result_bytes: 1024 ** 3,
  retention_seconds: 30 * 86_400,
});
const apifyUsd = z.number().finite().nonnegative().max(APIFY_LIMIT_BOUNDS.usd);
const apifyCount = (max: number) => z.number().int().nonnegative().max(max);
/**
 * Independent Apify limits (#3161). Every field is required once the block is
 * present: a missing, negative, nonfinite or overflowing limit invalidates the
 * policy, which disables Apify. A zero limit refuses the operation it bounds.
 * Absent, there is no spending entitlement and no paid run is admitted. These
 * intersect the global `budgets` and the Actor grant and proposal caps; they
 * never enlarge any of them. `day_usd` and `max_concurrent_runs` are
 * account-wide: they count every brain and principal using the same account.
 */
const apifyLimits = z.strictObject({
  run_usd: apifyUsd,
  turn_usd: apifyUsd,
  session_usd: apifyUsd,
  day_usd: apifyUsd,
  max_runs_per_turn: apifyCount(APIFY_LIMIT_BOUNDS.count),
  max_requests_per_turn: apifyCount(APIFY_LIMIT_BOUNDS.count),
  max_concurrent_runs: apifyCount(APIFY_LIMIT_BOUNDS.count),
  max_runtime_seconds: apifyCount(APIFY_LIMIT_BOUNDS.runtime_seconds),
  max_result_items: apifyCount(APIFY_LIMIT_BOUNDS.result_items),
  max_result_bytes: apifyCount(APIFY_LIMIT_BOUNDS.result_bytes),
  max_retention_seconds: apifyCount(APIFY_LIMIT_BOUNDS.retention_seconds),
});
export type ApifyLimits = z.output<typeof apifyLimits>;

export const GovernancePolicySchema = z.strictObject({
  schema_version: z.literal(1),
  profiles: z
    .strictObject({
      interactive: z.enum(["governed", "strict"]).optional(),
      voice: z.enum(["governed", "strict"]).optional(),
    })
    .optional(),
  protect: z.array(relativePath).optional(),
  release: z
    .array(
      relativePath.refine(
        (path) => (PROTECTED_TIER_B as readonly string[]).includes(path),
        "Only exact built-in tier B paths can be released",
      ),
    )
    .optional(),
  budgets: z
    .strictObject({ turn: budget.optional(), session: budget.optional(), day: budget.optional() })
    .optional(),
  scope: z
    .strictObject({
      max_files_changed: count.optional(),
      max_minutes: amount.optional(),
      max_tool_calls: count.optional(),
      max_bytes_written: count.optional(),
    })
    .optional(),
  commands: z.strictObject({ deny: commands.optional(), confirm: commands.optional() }).optional(),
  egress: z
    .strictObject({
      mode: z.enum(["record", "allowlist"]).optional(),
      allow: strings.optional(),
      deny: strings.optional(),
      max_bytes_per_turn: count.optional(),
    })
    .optional(),
  outward: z
    .strictObject({
      allow: outwardRules.optional(),
      hosts: strings.optional(),
      /** Additive (#3798): the repositories the host GitHub write tools may write to; absent or empty, none. */
      github: z.strictObject({ repositories: githubWriteRepositories.optional() }).optional(),
    })
    .optional(),
  taint: z
    .strictObject({
      egress: z.strictObject({ allow: strings }).optional(),
      trusted_sources: TrustedSourcesSchema.optional(),
      /**
       * Additive (#4088): the extraction classifier for a tainted session's
       * outgoing calls. `heuristics` runs the deterministic #3434 heuristics at
       * admission; `off`, the default, keeps the #3430 behaviour.
       */
      classifier: z.enum(["off", "heuristics"]).optional(),
      /**
       * Additive (#4089): a judge for the heuristics' ambiguous band. `jev`
       * asks Jev about a call whose score falls in that band, and only while
       * `classifier` is `heuristics`; `off`, the default, leaves the band on the
       * card. `floor` is the confidence an answer needs before it allows or
       * refuses, 0.9 as #3434 calibrated it.
       */
      judge: z
        .strictObject({
          mode: z.enum(["off", "jev"]).optional(),
          floor: z.number().min(0.5).max(1).optional(),
        })
        .optional(),
    })
    .optional(),
  providers: z
    .array(
      z
        .strictObject({
          paths: z.array(relativePath).optional(),
          types: strings.optional(),
          allow: strings,
        })
        .refine(
          (rule) => rule.paths !== undefined || rule.types !== undefined,
          "A provider rule needs paths or types",
        )
        .transform((rule) => ({ ...rule, paths: rule.paths ?? [] })),
    )
    .optional(),
  /**
   * Explicit Apify provider enablement (#3159). Absent or `enabled: false`
   * keeps the provider off whatever host credential exists. Catalog discovery
   * and concrete Actor consent are independent modes (#3160); enablement
   * grants neither, discovery grants no Actor, and `actors: allow` admits only
   * an exact unexpired `actor_grants` entry, never every Actor. `limits`
   * (#3161) is the only spending entitlement; without it no run is admitted.
   */
  apify: z
    .strictObject({
      enabled: z.boolean().optional(),
      discovery: apifyMode.optional(),
      actors: apifyMode.optional(),
      actor_grants: z.array(apifyActorGrant).max(APIFY_MAX_ACTOR_GRANTS).optional(),
      limits: apifyLimits.optional(),
    })
    .optional(),
  /**
   * Additive (#4204): the Google block (plan §5), strict at every depth.
   * Absent, or without `enabled: true`, Google is disabled. Its schema lives
   * with the decision function in `./google/policy.ts`, which the pure
   * Google operations module shares with the browser.
   */
  google: GooglePolicySchema.optional(),
});
export type GovernancePolicyInput = z.input<typeof GovernancePolicySchema>;

/** Approved 2026-10-12 defaults; file/byte scope caps are explicitly provisional. */
export const BUILTIN_GOVERNANCE_POLICY = {
  schema_version: 1 as const,
  profiles: { interactive: "governed" as const, voice: "governed" as const },
  protect: [] as string[],
  release: [] as string[],
  budgets: {
    turn: { warn_usd: 100, block_usd: 200, block_tokens: 512_000_000 },
    session: { warn_usd: 2_000, block_usd: 4_000, block_tokens: 8_000_000_000 },
    day: { warn_usd: 2_000, block_usd: 4_000, block_tokens: 8_000_000_000 },
  },
  scope: {
    max_files_changed: 1_000,
    max_minutes: 120,
    max_tool_calls: 500,
    max_bytes_written: 4 * 1024 ** 3,
  },
  commands: {
    deny: [] as Array<{ pattern: string; reason?: string }>,
    confirm: [] as Array<{ pattern: string; reason?: string }>,
  },
  egress: { mode: "record" as "record" | "allowlist", allow: [] as string[], deny: [] as string[] },
  outward: {
    allow: [] as Array<{ command: string; remotes: string[] }>,
    hosts: [] as string[],
    github: { repositories: [] as string[] },
  },
  taint: {
    egress: { allow: [] as string[] },
    trusted_sources: [] as TrustRule[],
    classifier: "off" as "off" | "heuristics",
    judge: { mode: "off" as "off" | "jev", floor: 0.9 },
  },
  providers: [] as Array<{ paths: string[]; types?: string[]; allow: string[] }>,
  apify: {
    enabled: false as boolean,
    discovery: "ask" as "deny" | "ask" | "allow",
    actors: "ask" as "deny" | "ask" | "allow",
    actor_grants: [] as Array<z.output<typeof apifyActorGrant>>,
    limits: null as ApifyLimits | null,
  },
  google: resolveGooglePolicy(),
};

export function resolveGovernancePolicy(policy: GovernancePolicyInput) {
  const defaults = structuredClone(BUILTIN_GOVERNANCE_POLICY);
  return {
    ...defaults,
    ...policy,
    providers: (policy.providers ?? defaults.providers).map((rule) => ({
      ...rule,
      paths: rule.paths ?? [],
    })),
    profiles: { ...defaults.profiles, ...policy.profiles },
    budgets: {
      turn: { ...defaults.budgets.turn, ...policy.budgets?.turn },
      session: { ...defaults.budgets.session, ...policy.budgets?.session },
      day: { ...defaults.budgets.day, ...policy.budgets?.day },
    },
    scope: { ...defaults.scope, ...policy.scope },
    commands: { ...defaults.commands, ...policy.commands },
    egress: { ...defaults.egress, ...policy.egress },
    outward: {
      ...defaults.outward,
      ...policy.outward,
      github: { ...defaults.outward.github, ...policy.outward?.github },
    },
    taint: {
      egress: { ...defaults.taint.egress, ...policy.taint?.egress },
      trusted_sources: TrustedSourcesSchema.parse(
        policy.taint?.trusted_sources ?? defaults.taint.trusted_sources,
      ),
      classifier: policy.taint?.classifier ?? defaults.taint.classifier,
      judge: { ...defaults.taint.judge, ...policy.taint?.judge },
    },
    // Callers pass parsed output, whose grant instants are already ISO strings.
    apify: { ...defaults.apify, ...(policy.apify as Partial<typeof defaults.apify> | undefined) },
    google: resolveGooglePolicy(policy.google as GooglePolicyInput | undefined),
  };
}
export type EffectiveGovernancePolicy = ReturnType<typeof resolveGovernancePolicy>;
export interface GovernanceCommandRuleIndices {
  deny: number[];
  confirm: number[];
}
export interface GovernancePolicyCheck {
  /** Internal provenance; non-enumerable so the existing CLI envelope is unchanged. */
  readonly commandRuleIndices?: GovernanceCommandRuleIndices;
  readonly outwardRuleIndices?: number[];
  schema_version: 1;
  ok: boolean;
  status: "valid" | "invalid" | "missing";
  content_hash: string | null;
  errors: string[];
  warnings: string[];
  effective: EffectiveGovernancePolicy;
}

/** SHA-256 of exact UTF-8 file bytes, including ignored body, identifies the version read. */
export function parseGovernancePolicy(bytes: Uint8Array): GovernancePolicyCheck {
  const content_hash = createHash("sha256").update(bytes).digest("hex");
  try {
    if (bytes.byteLength > GOVERNANCE_POLICY_MAX_BYTES)
      throw new Error("Policy exceeds the 1 MiB input bound");
    const input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const data = parseFrontmatter(input, { dataOnly: true }).data;
    const warnings: string[] = [];
    const commandRuleIndices: GovernanceCommandRuleIndices = { deny: [], confirm: [] };
    for (const list of ["deny", "confirm"] as const) {
      const entries = data?.commands?.[list];
      if (Array.isArray(entries))
        for (const [index, entry] of entries.entries()) {
          if (typeof entry?.pattern !== "string") continue; // Structural schema reports this as an error.
          try {
            new RegExp(entry.pattern, "i");
            commandRuleIndices[list].push(index);
          } catch (error) {
            warnings.push(
              `commands.${list}[${index}]: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
    }
    const outwardRuleIndices: number[] = [];
    if (Array.isArray(data?.outward?.allow))
      for (const [index, entry] of data.outward.allow.entries()) {
        if (typeof entry?.command !== "string") continue;
        try {
          new RegExp(entry.command, "i");
          outwardRuleIndices.push(index);
        } catch (error) {
          warnings.push(
            `outward.allow[${index}]: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    const parsed = GovernancePolicySchema.safeParse(data);
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    if (parsed.data.providers?.length)
      warnings.push("Applying provider restrictions to a turn requires masking its git history.");
    const result: GovernancePolicyCheck = {
      schema_version: 1,
      ok: true,
      status: "valid",
      content_hash,
      errors: [],
      warnings,
      effective: resolveGovernancePolicy(parsed.data),
    };
    Object.defineProperty(result, "commandRuleIndices", {
      value: commandRuleIndices,
      enumerable: false,
    });
    Object.defineProperty(result, "outwardRuleIndices", {
      value: outwardRuleIndices,
      enumerable: false,
    });
    return result;
  } catch (error) {
    return {
      schema_version: 1,
      ok: false,
      status: "invalid",
      content_hash,
      errors: [error instanceof Error ? error.message : String(error)],
      warnings: [],
      effective: resolveGovernancePolicy({ schema_version: 1 }),
    };
  }
}

/**
 * Why the anchored reader refused the policy. Each has one message here;
 * the policy writer maps them onto its own review states and wording.
 * - `not_regular`: not an ordinary file, or a file with hardlink aliases.
 * - `oversize`: the file reports more than {@link GOVERNANCE_POLICY_MAX_BYTES}.
 * - `changed`: size, timestamps or the bytes read disagree within one read.
 * - `ancestry`: a held directory no longer has its name, or is not a directory.
 * - `mismatch`: a re-check read bytes other than the expected hash.
 */
export type GovernancePolicyReadRefusal =
  | "not_regular"
  | "oversize"
  | "changed"
  | "ancestry"
  | "mismatch";
const READ_REFUSALS: Record<GovernancePolicyReadRefusal, string> = {
  not_regular: "Policy must be a regular file without hardlink aliases",
  oversize: "Policy exceeds the 1 MiB input bound",
  changed: "Policy changed while it was read; retry the check or repair the edit",
  ancestry: "Policy ancestry changed while it was read",
  mismatch: "Policy changed since it was read",
};
export class GovernancePolicyReadError extends Error {
  constructor(readonly refusal: GovernancePolicyReadRefusal) {
    super(READ_REFUSALS[refusal]);
    this.name = "GovernancePolicyReadError";
  }
}

/** One held directory of the policy's ancestry: the brain root, `context`, `context/policies`. */
export interface GovernancePolicyDirectory {
  readonly fd: number;
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}
/**
 * The policy as read through held directory descriptors. `at` names the file
 * relative to the innermost held directory (`/proc/self/fd/<fd>/governance.md`
 * on Linux), so a write staged beside it lands in the directory that was checked.
 * `bytes` is null when the file does not exist. Close it exactly once.
 */
export interface AnchoredGovernancePolicy {
  readonly directories: readonly GovernancePolicyDirectory[];
  readonly at: string;
  readonly bytes: Buffer | null;
  /** Permission bits of the file read; absent when there is none. */
  readonly mode?: number;
  close(): void;
}

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const anchoredName = (parent: GovernancePolicyDirectory, name: string, visible: string) =>
  process.platform === "linux" ? `/proc/self/fd/${parent.fd}/${name}` : visible;

/**
 * Bounded read of the file at `at`, never following a link or blocking on a
 * FIFO. Null when it does not exist. Allocates at most one byte past the bound,
 * so a file growing after its size check is caught without loading it.
 */
function readAnchoredFile(at: string): { bytes: Buffer | null; mode?: number } {
  let fd: number;
  try {
    fd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes: null };
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new GovernancePolicyReadError("not_regular");
    if (info.size > GOVERNANCE_POLICY_MAX_BYTES) throw new GovernancePolicyReadError("oversize");
    const bytes = Buffer.alloc(GOVERNANCE_POLICY_MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    const after = fstatSync(fd);
    // A short or long read is a change even when the timestamps did not move.
    if (
      length !== info.size ||
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      after.ctimeMs !== info.ctimeMs
    )
      throw new GovernancePolicyReadError("changed");
    return { bytes: Buffer.from(bytes.subarray(0, length)), mode: info.mode & 0o7777 };
  } finally {
    closeSync(fd);
  }
}

/** Every held directory still has its name, as a directory, with the identity it was opened with. */
function checkAncestry(directories: readonly GovernancePolicyDirectory[]) {
  for (const directory of directories) {
    // A removed ancestor is a change, not a missing policy: bytes were already read.
    const named = lstatSync(directory.path, { throwIfNoEntry: false });
    if (!named?.isDirectory() || named.dev !== directory.dev || named.ino !== directory.ino)
      throw new GovernancePolicyReadError("ancestry");
  }
}

/**
 * Opens the policy's ancestry under `root` without following links, holding
 * each directory, and reads the policy through the innermost one. `root` is
 * used as given (callers resolve it once) and must itself not be a link.
 * On Linux every open after the root is relative to the held parent
 * descriptor; elsewhere each component is opened by name and the ancestry
 * check below rejects a swap.
 *
 * With `create`, missing ancestor directories are made (mode 0755) and their
 * visible paths appended to `created`, so a caller can remove them again.
 * Without it, a missing ancestor throws `ENOENT`. A missing file is
 * `bytes: null`. Other refusals throw {@link GovernancePolicyReadError};
 * errors of the system calls (a link: `ELOOP`/`ENOTDIR`) propagate as they are.
 * The ancestry is checked after the read, so a directory swapped while the
 * bytes were read is refused.
 */
export function openGovernancePolicyAnchored(
  root: string,
  options: { create?: boolean; created?: string[] } = {},
): AnchoredGovernancePolicy {
  const directories: GovernancePolicyDirectory[] = [];
  const release = () => {
    for (const directory of directories.splice(0).reverse()) closeSync(directory.fd);
  };
  try {
    const parts = GOVERNANCE_POLICY_PATH.split("/"),
      name = parts.pop()!;
    let visible = root,
      at = root;
    for (let i = 0; i <= parts.length; i++) {
      if (i > 0) {
        visible = join(visible, parts[i - 1]!);
        at = anchoredName(directories.at(-1)!, parts[i - 1]!, visible);
        if (options.create) {
          try {
            mkdirSync(at, { mode: 0o755 });
            options.created?.push(visible);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
      }
      const fd = openSync(at, DIRECTORY_FLAGS);
      try {
        const info = fstatSync(fd);
        directories.push({ fd, path: visible, dev: info.dev, ino: info.ino });
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    }
    const file = anchoredName(directories.at(-1)!, name, join(visible, name));
    const read = readAnchoredFile(file);
    checkAncestry(directories);
    let closed = false;
    return {
      directories,
      at: file,
      ...read,
      close() {
        if (!closed) {
          closed = true;
          release();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Re-checks a held policy: the ancestry still has its names, and the file
 * now at `handle.at` reads (with the same bounds) to `expectedHash`, the
 * SHA-256 of its bytes, or is absent when `expectedHash` is null. Returns the
 * bytes read; throws {@link GovernancePolicyReadError} otherwise.
 */
export function verifyGovernancePolicyAnchored(
  handle: AnchoredGovernancePolicy,
  expectedHash: string | null,
): Buffer | null {
  checkAncestry(handle.directories);
  const current = readAnchoredFile(handle.at).bytes;
  if (
    (current === null ? null : createHash("sha256").update(current).digest("hex")) !== expectedHash
  )
    throw new GovernancePolicyReadError("mismatch");
  return current;
}

/** Descriptor-anchored, no links or FIFO reads; never loads brain configuration or executes code. */
export function checkGovernancePolicy(brainPath: string): GovernancePolicyCheck {
  let handle: AnchoredGovernancePolicy | undefined;
  try {
    handle = openGovernancePolicyAnchored(realpathSync(brainPath));
    if (handle.bytes === null) return missingGovernancePolicy();
    return parseGovernancePolicy(handle.bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingGovernancePolicy();
    return {
      schema_version: 1,
      ok: false,
      status: "invalid",
      content_hash: null,
      errors: [error instanceof Error ? error.message : String(error)],
      warnings: [],
      effective: resolveGovernancePolicy({ schema_version: 1 }),
    };
  } finally {
    handle?.close();
  }
}
function missingGovernancePolicy(): GovernancePolicyCheck {
  return {
    schema_version: 1,
    ok: true,
    status: "missing",
    content_hash: null,
    errors: [],
    warnings: [],
    effective: resolveGovernancePolicy({ schema_version: 1 }),
  };
}

/** Matching rules intersect their allowlists; unknown recipients never authorize a match. */
export function providerAllows(
  rules: EffectiveGovernancePolicy["providers"],
  path: string,
  type: string,
  recipient: string | undefined,
): boolean {
  return rules.every((rule) => {
    const matches =
      rule.types?.includes(type) ||
      rule.paths?.some((pattern) => new Bun.Glob(pattern).match(path));
    return !matches || (recipient !== undefined && rule.allow.includes(recipient));
  });
}
