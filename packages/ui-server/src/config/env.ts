import type { InboxBudgetConfig } from "../inbox/budget.js";
import { type AskUserFormLimits } from "@schlessera/brain-ui-sdk/tool-contracts";
import { resolveAskUserFormLimits } from "@schlessera/brain-ui-sdk/internal/client";
/**
 * The package's ONLY `process.env` reader.
 *
 * Everything `@schlessera/brain-ui-server` can be configured with is declared
 * here twice: once as a runtime descriptor ({@link ENV_VARS}, the artifact the
 * env-parity gate diffs against the documentation) and once as the resolver
 * ({@link resolveServerConfig}) that turns an environment into a plain,
 * fully-resolved {@link ServerConfig}.
 *
 * `createApp()` resolves the environment ONCE, at the edge, and passes the
 * resolved object (or a slice of it) to what it builds; tests vary that
 * configuration by passing their own env record to the resolver. Some readers
 * below the edge still default to `process.env`: child environments, a few
 * credential and key sources, the Apify ledger path and the standalone
 * pricing fallback (`CreateAppOptions.config` lists them;
 * {@link DYNAMIC_ENV_READS} the call-time reads).
 */

import { join, resolve } from "path";
import {
  ATTACHMENT_POOL_DEFAULT_BYTES,
  isThinkingLevel,
  type ThinkingLevel,
} from "@schlessera/brain-ui-sdk/protocol";

import { CRON_CONTROL_ENV_NAMES } from "../cron/emit.js";
import { parseRepositoryAllowList } from "../brain/module-repositories.js";
import { parseModuleGitHubWrites, type ModuleGitHubWrite } from "../github/module-relay.js";
import { parseProviderRecipientOrigins } from "../brain/provider-recipients.js";

import { SEVERITIES, type Severity } from "../observability/types.js";
import { envFlag, type DynamicEnvReadSpec } from "@schlessera/brain-common/internal/env";
import {
  type ConfirmPatternSource,
  type ExecWrapperConfig,
  geoConfigSchema,
  type GeoConfigInput,
} from "@schlessera/brain-ui-sdk/server";
import { WEB_SEARCH_PROVIDERS } from "@schlessera/brain-ui-sdk/internal";
import {
  NATIVE_MANAGER_OPERATION_TIMEOUT_MS,
  NATIVE_MANAGER_MAX_DELTA_BYTES,
  hostOutputStagingLimits,
  parseCliProviderOrigins,
  hostMaintenanceTempLimits,
  DEFAULT_TURN_TEMP_BYTES,
  parseWorkerStateBytes,
  resolveTurnTempLimits,
  resolveWorkerStateLimits,
} from "@schlessera/brain-host-runtime/internal";
import { validateExecWrapper } from "@schlessera/brain-ui-sdk/server";
import {
  filterSubprocessEnv,
  parseSubprocessEnvExtra,
  type SubprocessEnvAudience,
} from "@schlessera/brain-ui-sdk/server";

// --- descriptor -------------------------------------------------------------

/**
 * The model the built-in Claude profile is pinned to when
 * `BRAIN_UI_CLAUDE_DEFAULT_MODEL` is unset. Written once: the descriptor
 * documents it and the resolver applies it, and they used to be two literals.
 */
const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

/** BRAIN_UI_PI_EXTENSIONS (#3658): curated tools unless discovery is explicitly chosen. */
function parsePiExtensions(raw: string | undefined): "curated" | "discover" {
  const value = raw?.trim().toLowerCase() || "curated";
  if (value !== "curated" && value !== "discover") {
    throw new Error('BRAIN_UI_PI_EXTENSIONS must be "curated" or "discover".');
  }
  return value;
}

function parseDefaultThinkingLevel(raw: string | undefined): ThinkingLevel {
  const value = raw?.trim() || "medium";
  if (!isThinkingLevel(value))
    throw new Error("BRAIN_UI_CLAUDE_DEFAULT_THINKING_LEVEL is not a thinking level.");
  return value;
}

/**
 * One environment variable the server reads.
 *
 * Deliberately LOCAL and narrower than the shared EnvVarSpec: this is the
 * package's published descriptor shape, and widening it to the shared
 * union would be a breaking change for typed consumers of ENV_VARS.
 */
export interface EnvVarDescriptor {
  /** Variable name as it appears in the environment. */
  name: string;
  /** What it controls. */
  description: string;
  /** Human-readable default applied when unset, or null when there is none. */
  default: string | null;
  required: false | string;
}

/** Optional host build token. Invalid input is unknown, never guessed. */
export function parseBuildRevision(raw: string | undefined): string | undefined {
  return raw !== undefined && /^[A-Za-z0-9._+-]{1,64}$/.test(raw) ? raw : undefined;
}

/**
 * Every environment variable this package reads. Order groups by concern.
 * The env-parity gate (G4) asserts this list equals the package's env
 * documentation in both directions — add here and to the docs together.
 */
export const ENV_VARS: readonly EnvVarDescriptor[] = [
  {
    name: "BRAIN_UI_BUILD_REVISION",
    description:
      "Optional build revision token, 1–64 ASCII letters, digits, dot, underscore, plus or hyphen. Invalid values are absent.",
    default: null,
    required: false,
  },
  {
    name: "BRAIN_UI_STORAGE_BACKUP_ROOTS",
    description:
      "JSON array of at most four absolute operator-approved local backup directories. Metadata only; no remote stores or automatic cleanup.",
    default: "[]",
    required: false,
  },
  {
    name: "BRAIN_UI_STORAGE_GIT_ROOTS",
    description:
      "JSON array of at most sixteen absolute approved external Git directories for human-only Storage inventory.",
    default: "[]",
    required: false,
  },
  {
    name: "BRAIN_WORKER_DATA_ROOT",
    description:
      "Internal application-maintenance output root supplied by the trusted launch. Not an operator configuration input.",
    default: "unset outside maintenance",
    required: false,
  },
  {
    name: "BRAIN_UI_AUTONOMOUS_SPEND_USD_PER_DAY",
    required: false,
    default: "5",
    description:
      "Admission cap for non-subscription autonomous spend, including active reservations. Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_AUTONOMOUS_TURNS_PER_DAY",
    required: false,
    default: "0",
    description:
      "Daily model-bearing autonomous operation cap. Zero pauses admission until explicitly configured. Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_AUTONOMOUS_EMERGENCY_SPEND_USD",
    required: false,
    default: "0",
    description:
      "Bounded daily emergency spend reserve for explicitly eligible server-selected work. Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_AUTONOMOUS_EMERGENCY_TURNS",
    required: false,
    default: "0",
    description:
      "Bounded daily emergency autonomous operation reserve. Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_AUTONOMOUS_TIMEZONE",
    required: false,
    default: "UTC",
    description:
      "IANA timezone for autonomous admission days; each reservation keeps its admission day. Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_AUTONOMOUS_UNPRICED_USD_PER_TOKEN",
    required: false,
    default: "0.01",
    description:
      "Positive pessimistic rate for unpriced autonomous API tokens; missing usage retains the reservation. Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_ASK_USER_FORM_MAX_DEPTH",
    required: false,
    default: "3",
    description:
      "Conditional form maximum depth (roots count as one). Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_ASK_USER_FORM_MAX_NODES",
    required: false,
    default: "12",
    description: "Conditional form maximum node count. Invalid values fail startup.",
  },
  {
    name: "BRAIN_UI_ASK_USER_FORM_MAX_OPTIONS",
    required: false,
    default: "8",
    description:
      "Conditional form maximum options per choice or scale node. Invalid values fail startup.",
  },

  {
    name: "BRAIN_UI_EXEC_KILLER",
    description:
      "Absolute path to an authorised helper that cancels a wrapped process " +
      "group, invoked as `<killer> <pgid> <TERM|KILL|INT>`. Needed only when " +
      "the wrapper changes uid: signalling then fails with EPERM however the " +
      "group is arranged, and an aborted request would keep running.",
    default: "(none — signal the group directly)",
    required: false,
  },
  {
    name: "BRAIN_UI_EXEC_WRAPPER",
    description:
      "Absolute path to an executable every agent and brain-CLI subprocess is " +
      "launched through, as `<wrapper> <program> <args…>`. Lets a host run " +
      "those children as another user without this package knowing how. It is " +
      "an argv[0], never a command line: no shell parses it. Unset, spawns are " +
      "exactly what they were.",
    default: "(none — spawn the program directly)",
    required: false,
  },
  // core paths / identity
  {
    name: "BRAIN_PATH",
    description: "Path to the brain repo the server operates on.",
    default: "$HOME/brain",
    required: false,
  },
  {
    name: "HOME",
    description: "Fallback anchor for the BRAIN_PATH default and the pi config dir (~/.pi).",
    default: "/root",
    required: false,
  },
  {
    name: "BRAIN_UI_CRON_HYGIENE",
    description:
      "Whether the generated crontab schedules the weekly `hygiene` job " +
      "(Mondays 06:00), which runs `brain hygiene reconcile` through the cron " +
      "wrapper: it refreshes the content-hygiene log's backlog and last-run " +
      "date and edits no content. Set to a false token (0, false, off, no) to " +
      "leave the job out.",
    default: "on",
    required: false,
  },
  {
    name: "BRAIN_UI_CRON_PROPAGATION",
    description:
      "Opt into the daily 05:45 credentialed hygiene-propagation prepass. It runs brain hygiene propagation through the exclusive maintenance boundary; core also requires hygiene.propagation.enabled. Interactive hygiene remains credential-free.",
    default: "off",
    required: false,
  },
  {
    name: "BRAIN_UI_SUBPROCESS_ENV_EXTRA",
    description:
      "Comma-separated environment variable names to admit to every child " +
      "audience when an operator integration needs a variable outside the " +
      "shipped allowlist. Names are trimmed; malformed entries are ignored; " +
      "the control variable itself is never forwarded.",
    default: "(empty)",
    required: false,
  },
  {
    name: "PI_CODING_AGENT_DIR",
    description:
      "pi config dir override — where the web-search settings write the " +
      "pi-web-access extension's web-search.json (same precedence the " +
      "extension itself uses).",
    default: "$XDG_CONFIG_HOME/pi, else $HOME/.pi",
    required: false,
  },
  {
    name: "XDG_CONFIG_HOME",
    description: "Second-precedence anchor for the pi config dir ($XDG_CONFIG_HOME/pi).",
    default: null,
    required: false,
  },
  {
    name: "BRAIN_UI_SKILLS_GITHUB_TOKEN",
    description:
      "GitHub token used when installing skills from a private repository " +
      "(Settings → Skills) — typically read-only Contents on the skill " +
      "repos. Falls back to GITHUB_TOKEN.",
    default: "$GITHUB_TOKEN",
    required: false,
  },
  {
    name: "BRAIN_UI_MODULE_REPOSITORIES",
    description:
      "Operator allow-list of repository URLs (comma or whitespace separated, HTTPS) " +
      "a module cron job may read. The host fetches a repository a module's " +
      "`repositories` config asks for only when this list names it too, using the " +
      "sync transport's credential (BRAIN_UI_SYNC_GITHUB_TOKEN, else GITHUB_TOKEN); " +
      "the job's worker reads a host mirror and never holds the credential. Read by " +
      "the cron runner only, never forwarded to a job. Empty refuses every request.",
    default: "(empty — no module repository is fetched)",
    required: false,
  },
  {
    name: "BRAIN_UI_MODULE_GITHUB_TOKEN",
    description:
      "GitHub token for the module GitHub relay (#4259): the GitHub API calls a module cron job makes to the repositories it was granted " +
      "(the module's `repositories` and BRAIN_UI_MODULE_REPOSITORIES). Use a fine-grained token limited to those repositories (it is the read boundary for data a GraphQL query reaches through them), with Issues read " +
      "and, only where BRAIN_UI_MODULE_GITHUB_WRITES enables a write, Issues write. No fallback: GITHUB_TOKEN, the sync token and " +
      "BRAIN_UI_GITHUB_TOOLS_TOKEN are never used, and without this one every relayed call is refused. Read by the cron runner only, " +
      "never forwarded to a job or worker, and covered in every worker's view of /etc/environment. The relay exists only where jobs run in " +
      "maintenance workers: on a host without the worker boundary, repository jobs run as host processes with the runner's own access, " +
      "like any other runner credential.",
    default: null,
    required: false,
  },
  {
    name: "BRAIN_UI_MODULE_GITHUB_WRITES",
    description:
      "Operator list of the GitHub writes a module cron job may make through the module GitHub relay (#4259), comma or whitespace separated, " +
      "each `https://github.com/<owner>/<repo>#<operation>` with operation `issue_comment` or `issue_state`. A repository must also be granted " +
      "to the job. Read by the cron runner only. Empty enables no write.",
    default: "(empty — no write)",
    required: false,
  },
  {
    name: "BRAIN_UI_SYNC_GITHUB_TOKEN",
    description:
      "GitHub HTTPS credential for the host-owned sync mirror transport. " +
      "Never passed to a maintenance worker that evaluates the brain. Falls back to GITHUB_TOKEN.",
    default: "$GITHUB_TOKEN",
    required: false,
  },
  {
    name: "GITHUB_TOKEN",
    description:
      "Generic GitHub token fallback. Used for skill installs when " +
      "BRAIN_UI_SKILLS_GITHUB_TOKEN is unset; the host sync mirror " +
      "transport falls back to it when BRAIN_UI_SYNC_GITHUB_TOKEN is unset. " +
      "These GitHub tokens never reach brain maintenance workers.",
    default: null,
    required: false,
  },
  {
    name: "DB_PATH",
    description:
      "SQLite file for the UI's own database (sessions, passkeys, settings). " +
      "The turn journal keeps its own database beside it, DB_PATH.journal.db, with the same permissions. " +
      "Must resolve outside the brain; an in-brain operational-state layout refuses boot with migration guidance. " +
      "The server factory defaults to ./brain-ui.db; brain-ui-cron defaults " +
      "to the container path /data/db/brain-ui.db.",
    default: "./brain-ui.db (server); /data/db/brain-ui.db (brain-ui-cron)",
    required: false,
  },
  {
    name: "HOST",
    description:
      "Bind host; consulted by the auth validation to decide whether AUTH_MODE=none is loopback-safe.",
    default: "(empty)",
    required: false,
  },
  {
    name: "BRAIN_UI_INBOX_POKE_TOKEN_FILE",
    description:
      "Absolute runtime token-file path for the protected internal inbox poke; must resolve outside the brain. " +
      "Provision a private directory under /run for this app instance. The server " +
      "atomically writes a new 0600 boot token; unset disables poke authorization. " +
      "Does not enable autonomous dispatch.",
    default: "(unset; poke unavailable)",
    required: false,
  },
  {
    name: "BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS",
    description:
      "Comma-separated HTTPS origins (at most 16) of the model connection scheduled work would use. " +
      "Operators review this audience with every schedule; unset refuses schedule proposals " +
      "(unsupported_capability). Does not enable dispatch.",
    default: "(unset; schedule proposals refused)",
    required: false,
  },
  {
    name: "BRAIN_UI_CLI_PROVIDER_ORIGINS",
    description:
      "Extra recipients for the brain CLI's relayed provider keys: KEY=origin[,origin], separated by semicolons. " +
      "Each origin is an exact https origin (http only for a loopback host). By default the relay sends GEMINI_API_KEY, " +
      "ANTHROPIC_API_KEY, OPENAI_API_KEY and TYPESAFE_API_KEY only to their own first-party origins; a custom endpoint or a custom key " +
      "variable is refused unless listed here. A malformed value stops the server.",
    default: "(unset; first-party origins only)",
    required: false,
  },
  {
    name: "MAX_AUTONOMOUS_RUNS",
    description:
      "Maximum in-flight autonomous operations. Interactive sessions retain their separate capacity; this does not enable dispatch.",
    default: "2",
    required: false,
  },
  {
    name: "BRAIN_UI_AUTONOMOUS_YIELD_AFTER_MS",
    description:
      "Continuous same-target interactive wait before an autonomous holder checkpoints and yields. Positive integer below 30000.",
    default: "20000",
    required: false,
  },
  {
    name: "BRAIN_UI_CONFIRM_BASH",
    description:
      'JSON array of regex sources, or {"pattern", "effect"} objects whose ' +
      "effect (what the command does, in words) is shown on the card; a Bash " +
      "command matching any of them raises a confirmation card before it runs. " +
      "Unset uses the shipped defaults " +
      "(brain archive, rm -r, git push --force, git reset --hard, git clean -f, " +
      "git checkout -- ). An empty array [] disables the confirmation. A nonempty " +
      "list with no compilable regex fails backend initialization; repair it or " +
      "explicitly use []. Mixed lists report invalid entries and keep valid ones. Not a " +
      "security boundary — an agent with Bash can reach the same effect another " +
      "way; it stops a destructive command you did not intend, not one that is " +
      "trying to get past you.",
    default: "the shipped pattern set",
    required: false,
  },
  {
    name: "BRAIN_UI_WS_MAX_CONNECTIONS",
    description: "Maximum number of WebSocket connections accepted by one server process.",
    default: "32",
    required: false,
  },
  {
    name: "BRAIN_UI_WS_RATE",
    description:
      "Sustained inbound WebSocket frames per second per connection. 0 " +
      "disables metering entirely.",
    default: "20",
    required: false,
  },
  {
    name: "BRAIN_UI_WS_BURST",
    description:
      "Inbound WebSocket frames absorbable in one burst before the sustained " +
      "rate applies. Opening the app legitimately fires several at once.",
    default: "60",
    required: false,
  },
  {
    name: "BRAIN_UI_LOG_LEVEL",
    description:
      "Minimum severity the console log consumer emits: TRACE, DEBUG, INFO, " +
      "WARN, ERROR or FATAL. Case-insensitive; an unrecognised value falls " +
      "back to the default rather than silencing the server.",
    default: "INFO",
    required: false,
  },
  {
    name: "SOURCE_COMMIT",
    description: "Git SHA reported by /api/status (baked at image build time).",
    default: "dev",
    required: false,
  },
  {
    name: "ALLOWED_ORIGINS",
    description:
      "Comma-separated cross-origin allowlist for a split client/API topology; empty means same-origin only.",
    default: "(empty)",
    required: false,
  },
  {
    name: "MAX_CONCURRENT_SESSIONS",
    description: "Cap on concurrently RUNNING agent sessions.",
    default: "3",
    required: false,
  },
  {
    name: "BRAIN_UI_ATTACHMENT_POOL_BYTES",
    description:
      "Host attachment pool in bytes: every composer original kept for drafts, sent messages, pending uploads and the seven-day grace period, plus in-flight reservations and legacy draft images. Positive integer; a value that is not one falls back to the default. At capacity new uploads are refused and nothing is purged early.",
    default: "1073741824 (1 GiB)",
    required: false,
  },
  {
    name: "BRAIN_UI_NATIVE_BRAIN_SOCKET",
    description:
      "Absolute host-only Unix socket for the managed Btrfs brain service. Hosted workers require this qualified store; unsupported storage has no full-copy fallback.",
    default: "(required)",
    required: "Hosted native storage",
  },
  {
    name: "BRAIN_UI_NATIVE_BRAIN_LEASE_PATH",
    description:
      "Persistent native checkpoint ownership ledger outside the brain. Defaults beside DB_PATH; required explicitly when the UI database is ephemeral. Keep this path across restarts so dead-owner checkpoints can be reclaimed.",
    default: "DB_PATH.native-leases.sqlite",
    required: false,
  },
  {
    name: "BRAIN_UI_NATIVE_BRAIN_TIMEOUT_MS",
    description:
      "Positive native manager transport operation deadline in milliseconds; interrupted mutations retain an identity for recovery. This is not an undo retention quota.",
    default: "30000",
    required: false,
  },
  {
    name: "BRAIN_UI_NATIVE_BRAIN_DELTA_BYTES",
    description:
      "Positive bound for one native metadata delta stream; exceeding it refuses the observation explicitly. Content and retained-history capacities are separate.",
    default: "67108864 (64 MiB)",
    required: false,
  },
  {
    name: "BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS",
    description:
      "Trusted gateway origins a provider policy may name (#2695): " +
      "`name=origin[,origin];name=origin`, for example " +
      "`anthropic=https://gateway.ithaca.invalid`. A hosted turn whose inference " +
      "relay forwards to a listed origin counts as that recipient for the " +
      "governance policy's `providers` rules. Built-in vendor origins need no " +
      "entry; every other origin, including one listed only to receive a " +
      "credential, is an unknown recipient that sees no provider folder. A " +
      "malformed entry, or one naming a built-in origin another name, refuses the boot.",
    default: "(empty)",
    required: false,
  },
  {
    name: "BRAIN_UI_REFERENCE_VALIDATION_SECONDS",
    description:
      "Lifetime of a successful reference-source authority check of one exact commit (#2429). After it, a new mount needs a fresh check; failure refuses. Independent of refresh.",
    default: "300",
    required: false,
  },
  {
    name: "BRAIN_UI_REFERENCE_REFRESH_SECONDS",
    description:
      "Minimum time since a reference source's last successful refresh before a request fetches again (#2429). Refresh only ever happens on request.",
    default: "300",
    required: false,
  },
  {
    name: "BRAIN_UI_REFERENCE_ACQUISITIONS",
    description:
      "Host-wide reference acquisitions and refreshes that may run at once (#2429). Requests for the same source join one operation; readers are not limited.",
    default: "2",
    required: false,
  },
  {
    name: "BRAIN_UI_COMPUTE_KEYS",
    description:
      "External compute credentials the host may use for hosted jobs (#3108), by built-in provider: " +
      "semicolon-separated `provider=NAME[,NAME...]` entries, such as `boat=BOAT_CI_KEY,BOAT_HEAVY_KEY`. " +
      "A listed provider's own default variable is bound too; list it alone (`boat`) to bind only that. " +
      "A brain.config instance whose apiKeyEnv is not bound here is refused as provider_unavailable. Values " +
      "are read on the host only and never reach a worker; a bound name that BRAIN_UI_SUBPROCESS_ENV_EXTRA " +
      "or a profile would forward disables hosted compute. Unset: hosted compute has no credential, not even " +
      "a provider's default variable.",
    default: "(empty)",
    required: false,
  },
  {
    name: "BRAIN_UI_COMPUTE_STATE_DIR",
    description:
      "Where hosted external compute keeps job records, leases, reservations and artifacts (#3108). Host " +
      "operational state, masked from workers. Slots and budgets are shared per directory: point " +
      "BRAIN_COMPUTE_STATE_DIR of a shell `brain compute` at the same directory to share one pool with it.",
    default: "<DB_PATH>.compute",
    required: false,
  },
  {
    name: "BRAIN_UI_WORKER_STATE_BYTES",
    description:
      "Each Claude worker's private runtime-state tmpfs, in bytes (a positive multiple of 4096): its session " +
      "files, settings and auto-memory. Reserved in full against the budget before the worker launches; " +
      "invalid values refuse the boot.",
    default: "67108864 (64 MiB)",
    required: false,
  },
  {
    name: "BRAIN_UI_WORKER_STATE_BUDGET_BYTES",
    description:
      "What all running Claude workers' runtime-state allowances may add up to, in bytes (a positive multiple " +
      "of 4096, at least one allowance). A turn that would pass it is refused as worker_state_busy. Logical " +
      "admission, not reserved RAM; invalid values refuse the boot.",
    default: "BRAIN_UI_WORKER_STATE_BYTES × MAX_CONCURRENT_SESSIONS",
    required: false,
  },
  {
    name: "BRAIN_UI_TURN_TEMP_BYTES",
    description:
      "Each agent worker's private /tmp, its turn temp, in bytes (a positive multiple of 4096): $BRAIN_WORKER_SCRATCH, " +
      "the per-turn XDG directories and whatever the turn writes to /tmp. Reserved in full against the turn-temp budget " +
      "before the worker launches; invalid values refuse the boot.",
    default: "268435456 (256 MiB)",
    required: false,
  },
  {
    name: "BRAIN_UI_TURN_TEMP_BUDGET_BYTES",
    description:
      "What all running agent workers' turn-temp allowances may add up to, in bytes (a positive multiple of 4096, at " +
      "least one allowance). A turn that would pass it is refused as worker_state_busy. Logical admission, not reserved " +
      "RAM; invalid values refuse the boot.",
    default: "BRAIN_UI_TURN_TEMP_BYTES × MAX_CONCURRENT_SESSIONS",
    required: false,
  },
  {
    name: "BRAIN_UI_OUTPUT_STAGING_BYTES",
    description:
      "Each snapshot consumer's writable copy-on-write output uses a separate bounded tmpfs, excluding immutable starting inputs, in bytes (a positive multiple of 4096). Writes past it fail with ENOSPC; invalid values refuse boot.",
    default: "268435456 (256 MiB)",
    required: false,
  },
  {
    name: "BRAIN_UI_OUTPUT_STAGING_BUDGET_BYTES",
    description:
      "Aggregate output-staging admission in the shared worker ledger, in bytes (a positive multiple of 4096, at least one allowance). Busy admission refuses as worker_state_busy with Retry; invalid values refuse boot.",
    default: "BRAIN_UI_OUTPUT_STAGING_BYTES × MAX_CONCURRENT_SESSIONS",
    required: false,
  },
  {
    name: "BRAIN_UI_MAINTENANCE_TEMP_BYTES",
    description:
      "Per-maintenance-command temporary-write allowance in bytes, covering its private /tmp, scratch and XDG directories. Positive page-aligned integer. Separate from agent turn temp, runtime state and output staging; overflow is ENOSPC.",
    default: "268435456",
    required: false,
  },
  {
    name: "BRAIN_UI_MAINTENANCE_TEMP_BUDGET_BYTES",
    description:
      "Separate aggregate maintenance temporary-write budget, shared atomically by server and cron processes. Positive page-aligned integer covering at least one command allowance. Busy admission refuses with worker_state_busy before execution. Not derived from agent session concurrency.",
    default: "268435456",
    required: false,
  },
  {
    name: "BRAIN_UI_TURN_TIMEOUT_MS",
    description:
      "Hard per-turn timeout in ms; the host aborts a turn that runs past it. Raise for agent-heavy research work (e.g. 1800000 for 30 minutes).",
    default: "600000 (10 minutes)",
    required: false,
  },
  // auth
  {
    name: "AUTH_MODE",
    description:
      "Authentication mode: password | tailscale | proxy | none. Unset auto-detects (password when a hash is set, else tailscale).",
    default: "(auto-detect)",
    required: false,
  },
  {
    name: "BRAIN_UI_PASSWORD_HASH",
    description: "Bun.password argon2id hash of the shared password.",
    default: null,
    required: "AUTH_MODE=password",
  },
  {
    name: "COOKIE_SECRET",
    description: "Secret signing the session cookie.",
    default: null,
    required: "AUTH_MODE=password",
  },
  {
    name: "TRUST_PROXY",
    description:
      'Set "1" to trust x-forwarded-for/x-real-ip and the proxy auth header; only safe behind a trusted reverse proxy.',
    default: "0",
    required: "AUTH_MODE=proxy",
  },
  {
    name: "TRUST_PROXY_HOPS",
    description: "How many trusted proxies front the app (x-forwarded-for parse depth).",
    default: "1",
    required: false,
  },
  {
    name: "PROXY_AUTH_HEADER",
    description: "Header a fronting auth proxy sets for AUTH_MODE=proxy.",
    default: "x-forwarded-user",
    required: false,
  },
  {
    name: "BRAIN_UI_DANGEROUSLY_DISABLE_AUTH",
    description:
      'Set "1" to allow AUTH_MODE=none on a non-loopback host. Every network peer gets full agent access.',
    default: "0",
    required: false,
  },
  {
    name: "BRAIN_UI_ALLOW_PASSWORD",
    description:
      'Set "1" to keep password login enabled after a passkey exists for the RP (break-glass recovery).',
    default: "0",
    required: false,
  },
  // WebAuthn / passkeys
  {
    name: "WEBAUTHN_RP_NAME",
    description: "Relying-party display name shown by authenticators.",
    default: "Brain UI",
    required: false,
  },
  {
    name: "WEBAUTHN_USER_NAME",
    description: "WebAuthn user name shown by authenticators.",
    default: "owner",
    required: false,
  },
  {
    name: "WEBAUTHN_USER_ID",
    description:
      "Stable WebAuthn user handle (wire contract — burned into every resident credential; max 64 bytes; never change it after the first passkey).",
    default: "brain-ui-owner",
    required: false,
  },
  {
    name: "WEBAUTHN_RP_ID",
    description: "Relying-party id override for proxies that rewrite Host.",
    default: "(derived from the request origin)",
    required: false,
  },
  {
    name: "WEBAUTHN_ORIGINS",
    description: "Comma-separated extra origins allowed for WebAuthn ceremonies.",
    default: "(empty)",
    required: false,
  },
  {
    name: "BRAIN_UI_ALLOW_LOOPBACK_ORIGIN",
    description:
      'Set "1" to accept loopback Origins for WebAuthn regardless of Host (dev-only, for the vite proxy).',
    default: "0",
    required: false,
  },
  // agent backend
  {
    name: "AGENT_BACKEND",
    description: 'Primary agent backend: "claude" (default) or "pi".',
    default: "claude",
    required: false,
  },
  {
    name: "TYPESAFE_API_KEY",
    description:
      "TypeSafe AI key for the classification pass that draws markdown the model typed as kit blocks (D42). Absent = pass disabled; the answer renders as markdown either way.",
    default: null,
    required: false,
  },
  {
    name: "CLAUDE_CODE_PATH",
    description:
      "Path to a Claude Code binary to run instead of the Agent SDK's built-in one. Unset runs the built-in binary, the version the lockfile pins.",
    default: null,
    required: false,
  },
  {
    name: "BRAIN_UI_CLAUDE_DEFAULT_MODEL",
    description: "Model the built-in default Claude profile is pinned to.",
    default: DEFAULT_CLAUDE_MODEL,
    required: false,
  },
  {
    name: "BRAIN_UI_CLAUDE_DEFAULT_THINKING_LEVEL",
    description:
      "Default Claude reasoning effort (off, minimal, low, medium, high, xhigh, max). Unsupported levels resolve to a supported choice.",
    default: "medium",
    required: false,
  },
  {
    name: "BRAIN_UI_CLAUDE_PROFILES",
    description:
      "JSON array of extra Anthropic-compatible inference profiles ({id,label,model?,baseUrl?,authTokenEnv?,apiKeyEnv?,modelAliases?}).",
    default: "(none)",
    required: false,
  },
  {
    name: "BRAIN_UI_PI_PROFILES",
    description:
      "JSON array of pi-backend model profiles ({id,label,vendor,model,thinkingLevel?}). " +
      "When set (and AGENT_BACKEND is claude), the pi backend runs ALONGSIDE " +
      "the Claude backend and these profiles join the picker — e.g. OpenAI " +
      'models under a ChatGPT subscription via vendor "openai-codex".',
    default: "(none)",
    required: false,
  },
  {
    name: "BRAIN_UI_PI_EXTENSIONS",
    description:
      '"curated" runs pi turns on the host\'s curated tools and leaves installed pi extensions inactive (reported at startup). ' +
      '"discover" turns pi extension discovery on; managed input-safety collection does not support loaded extensions, so with any ' +
      "installed extension pi reports its profiles as unavailable and refuses its turns before admission, while other backends keep running. " +
      "In either mode a configured pi package that is not installed, or configuration that cannot be inspected, does the same. " +
      "Any other value refuses boot.",
    default: "curated",
    required: false,
  },
  {
    name: "CLAUDE_CODE_OAUTH_TOKEN",
    description:
      "Subscription token from `claude setup-token`: authenticates every Claude " +
      "profile without its own credential, and model discovery. The Claude " +
      "backend consumes it; this package reads only whether it is set, for " +
      "/api/status. Minted off the host and rotated by redeploy (docs/hosting, " +
      '"Claude subscription login").',
    default: null,
    required: false,
  },
  {
    name: "BRAIN_UI_CLAUDE_TOKEN_MINTED_AT",
    description:
      "The date CLAUDE_CODE_OAUTH_TOKEN was minted (ISO 8601, e.g. 2026-09-23), " +
      "set next to the token in the same redeploy. The server counts the " +
      "token's one-year lifetime from it and warns 30 days before expiry. " +
      "An invalid date keeps serving with an explicit unknown-expiry warning in owner status and logs. Server-only.",
    default: "no expiry warning (one WARN at boot says so)",
    required: false,
  },
  {
    name: "ANTHROPIC_API_KEY",
    description:
      "Never used by a Claude profile without its own credential: those run " +
      "on the subscription, with this cleared before Claude Code starts. The " +
      "Claude backend uses it for model discovery only when no " +
      "CLAUDE_CODE_OAUTH_TOKEN is set.",
    default: null,
    required: false,
  },
  {
    name: "BRAIN_UI_MODEL_DISCOVERY",
    description:
      'Model discovery against the Anthropic Models API; "0"/"off"/"false" disables. Defaults ON, except under a test runner (NODE_ENV=test) where it defaults OFF.',
    default: "on (off under NODE_ENV=test)",
    required: false,
  },
  {
    name: "BRAIN_UI_MODEL_TTL_HOURS",
    description: "How long a model-discovery result stays fresh, in hours.",
    default: "24",
    required: false,
  },
  {
    name: "BRAIN_UI_PRICING_DISCOVERY",
    description:
      'Remote model-pricing refresh (LiteLLM + OpenRouter catalogs); "0"/"off"/"false" disables, and runs then roll up with unknown effective cost. Defaults ON, except under a test runner (NODE_ENV=test) where it defaults OFF.',
    default: "on (off under NODE_ENV=test)",
    required: false,
  },
  {
    name: "BRAIN_UI_PRICING_TTL_HOURS",
    description: "How long a fetched model-pricing table stays fresh, in hours.",
    default: "24",
    required: false,
  },
  {
    name: "NODE_ENV",
    description:
      "Only consulted for test-runner detection: flips the model-discovery and pricing-discovery defaults to off under bun test. Never gates any security behavior.",
    default: "(unset)",
    required: false,
  },
  // Apify (#3159)
  {
    name: "APIFY_TOKEN",
    description:
      "Apify API token, read only by the host. It authenticates nothing until the governance policy sets apify.enabled: true; " +
      "the host then binds the account the fixed Apify API reports. Never passed to any subprocess, worker, prompt, log or response.",
    default: null,
    required: false,
  },
  {
    name: "BRAIN_APIFY_LEDGER",
    description:
      "Absolute path of the shared Apify ledger (#3161, #3162): reservations, run handles and request counts, private to the host user and outside every brain. " +
      "A standalone `brain apify` or `brain mcp` process that sets the same path shares the account's day limit and concurrency bound with the server. " +
      "Never passed to a worker.",
    default:
      "DB_PATH.apify-ledger.sqlite (server); unset, which refuses Apify as accounting_unavailable (standalone CLI and MCP)",
    required: false,
  },
  // Host GitHub tools (#3797)
  {
    name: "BRAIN_UI_GITHUB_TOOLS_TOKEN",
    description:
      "GitHub token for the host GitHub tools (brain_github_issue_read, brain_github_issue_search, brain_github_issue_create, brain_github_issue_comment), read only by the host. " +
      "Use a fine-grained token limited to the repositories a turn may use, with Issues, Pull requests, Checks and Commit statuses read access, and Issues write only if outward.github.repositories admits writes. " +
      "No fallback: GITHUB_TOKEN and the other GitHub tokens are never used for these tools, and without this one they answer unavailable. " +
      "Never passed to any subprocess, worker, prompt, log or response.",
    default: null,
    required: false,
  },
  // Google (#4206): the host's own Google home and the key its token file is sealed with.
  {
    name: "BRAIN_UI_GOOGLE_HOME",
    description:
      "Absolute path of the Google home the host's Google tools use: it holds token.enc, the connected account's refresh token, OAuth client and identity, encrypted with BRAIN_UI_GOOGLE_TOKEN_KEY. " +
      "`brain google connect` writes it from the host's shell, run with the same BRAIN_UI_GOOGLE_TOKEN_KEY as the server; connect never creates the home. " +
      "It must exist before the server starts, as a directory with mode 0700 owned by the user the server runs as, neither inside nor holding the brain, the database directory, a host path workers see " +
      "(the server's HOME, the Bun runtime, the system directories and the /etc files workers bind, /proc, /dev) or a temp area (/tmp, /var/tmp, /dev/shm, TMPDIR). " +
      "It is checked at first use and on every later use, never at boot: a home that fails a check makes Google reads answer unavailable with the reason, and the server boots and serves chats as usual. " +
      "Every worker's view covers it as it resolved at boot, a cron job's included (the cron runner reads it from the emitted environment for that alone), but only where a mask is safe for every launcher to lay: " +
      "an existing directory neither inside nor holding the brain, holding none of the other areas, inside no host path workers see except the server's HOME, and below none of /tmp, /proc and /dev, so a misplaced setting never stops a worker from starting. " +
      "A home strictly inside the server's HOME (but not inside what the SSH sync transport binds, which no mask reaches), the database directory or another temp area is still covered while its check refuses it; " +
      "with a separate worker identity (BRAIN_UI_WORKER_IDENTITY_HELPER), a home behind a directory that identity cannot search gets no mask, because no worker can reach it. " +
      "A home created, replaced or moved after the server started is refused until a restart. " +
      "The standalone `brain google` default home under the server's HOME (~/.local/share/brain/google) is covered by the same rules, where it exists at boot. Never passed to any subprocess or worker.",
    default: "(unset — Google reads answer unavailable)",
    required: false,
  },
  {
    name: "BRAIN_UI_GOOGLE_TOKEN_KEY",
    description:
      "The secret the token file in BRAIN_UI_GOOGLE_HOME is encrypted with (scrypt, then AES-256-GCM), used verbatim; at least 32 characters. Generate one with `openssl rand -base64 32`, " +
      "and keep it: a token file sealed with another key does not open, and the account must be connected again. " +
      "Read once at boot and handed only to the host's Google credential; never passed to any subprocess, worker, prompt, log or response. " +
      "Unset or shorter than 32 characters, while BRAIN_UI_GOOGLE_HOME is set, Google reads answer unavailable with the reason and the server boots as usual.",
    default: "(unset — Google reads answer unavailable)",
    required: false,
  },
  {
    name: "BRAIN_GOOGLE_LEDGER",
    description:
      "Absolute path of the shared Google ledger, private to the host user and outside every brain. " +
      "Read once at boot and kept host-only. It retains remembered Google approvals and the Gmail send digests: a sent or pending digest refuses to send the same input again, so deleting or restoring it changes which sends refuse. Standalone approval management (`brain google approvals` / `revoke`) " +
      "requires this same absolute path explicitly. The file is private (0600) in a host-owned directory that is not group- or other-writable. An in-memory database requires an explicit absolute BRAIN_GOOGLE_LEDGER, otherwise remembered approvals are unavailable. Never passed to a worker.",
    default: "DB_PATH.google-ledger.sqlite; unset with an in-memory database",
    required: false,
  },
  // voice
  {
    name: "DEEPGRAM_API_KEY",
    description: "Deepgram API key for streaming ASR (short-lived tokens are minted from it).",
    default: null,
    required: "When registering built-in Deepgram dictation",
  },
  {
    name: "GEMINI_API_KEY",
    description:
      "Google Gemini API key. For dictation it registers the gemini-3.5-transcribe-live provider (id gemini): the server " +
      "mints a single-use constrained token from it per take, so the key itself never reaches the browser. A configured key " +
      "makes Gemini a selectable dictation provider; it becomes the default only through VOICE_PROVIDER=gemini, a saved " +
      "choice, or as the only registered provider.",
    default: null,
    required: "When registering built-in Gemini dictation",
  },
  {
    name: "VOICE_PROVIDER",
    description:
      'Host default dictation provider: "deepgram", "gemini", "webspeech" (explicit opt-in; Chromium streams audio to Google), or a registered by-value id. createApp({ defaultSpeechProviderId }) takes precedence. A legacy speechProvider replaces built-ins and must match this name. Unset prefers that value, otherwise registered deepgram. A configured GEMINI_API_KEY only adds a choice. A saved dictation choice overrides the host default; an unavailable saved choice never falls back.',
    default: "(auto-detect)",
    required: false,
  },
  {
    name: "VOICE_KEYTERM_LIMIT",
    description: "Maximum custom-vocabulary terms built from the brain database.",
    default: "500",
    required: false,
  },
  {
    name: "VOICE_CACHE_DIR",
    description: "Directory holding the keyterm cache JSON.",
    default: "$BRAIN_PATH/.brain-ui",
    required: false,
  },
  {
    name: "BRAIN_UI_COASTLINE",
    description:
      '"0"/"off"/"false" stops the server fetching map geometry. Maps then draw ' +
      "their graticule, pins and scale bar with no coastline, which is still an " +
      "accurate locator.",
    default: "enabled",
    required: false,
  },
  {
    name: "OVERPASS_URL",
    description: "Overpass endpoint the map geometry is fetched from.",
    default: "https://overpass-api.de/api/interpreter",
    required: false,
  },
  {
    name: "OVERPASS_USER_AGENT",
    description: "Identifying User-Agent for Overpass (usage-policy requirement).",
    default: "brain-kit-ui/1.0",
    required: false,
  },
  {
    name: "COASTLINE_CACHE_DIR",
    description: "Directory holding fetched map geometry. Cached forever; coastlines do not move.",
    default: "$BRAIN_PATH/.brain-ui/geo",
    required: false,
  },
  {
    name: "BRAIN_GEO_CONFIG_JSON",
    description:
      "Canonical geo configuration as JSON. Overrides legacy Overpass service settings; BRAIN_UI_COASTLINE=false still prevents requests. Relative response-cache paths resolve from BRAIN_PATH. Invalid JSON/configuration refuses startup.",
    default: null,
    required: false,
  },
] as const;

// --- resolved configuration --------------------------------------------------

export type AuthModeName = "password" | "tailscale" | "proxy" | "none";

export interface AuthConfig {
  /** Validated AUTH_MODE, or null to auto-detect. */
  mode: AuthModeName | null;
  /** The raw AUTH_MODE value when it did not validate (for the boot warning). */
  invalidMode: string | null;
  passwordHash: string | null;
  cookieSecret: string | null;
  trustProxy: boolean;
  trustProxyHops: number;
  /** Lowercased proxy auth header name. */
  proxyAuthHeader: string;
  dangerouslyDisableAuth: boolean;
  allowPassword: boolean;
}

export interface WebAuthnConfig {
  rpName: string;
  userName: string;
  userId: string;
  rpId: string | null;
  origins: string[];
  allowLoopbackOrigin: boolean;
}

export interface AgentConfig {
  /** Trimmed, lowercased AGENT_BACKEND; null when unset (defaults to claude). */
  backend: string | null;
  /**
   * Bash-confirmation regex sources; null means "use the backend's defaults".
   * An empty array is a deliberate opt-out and is passed through as such.
   */
  confirmBashPatterns: ConfirmPatternSource[] | null;
  /** `CLAUDE_CODE_PATH`; null runs the Agent SDK's built-in binary. */
  claudeCodePath: string | null;
  defaultModel: string;
  defaultThinkingLevel?: ThinkingLevel;
  /** Raw BRAIN_UI_CLAUDE_PROFILES JSON, parsed at boot and again by the registry. */
  profilesJson: string | null;
  /**
   * Raw BRAIN_UI_PI_PROFILES JSON, parsed at boot and again by the registry.
   * When set, the pi backend runs alongside the Claude backend and these
   * profiles join the picker.
   */
  piProfilesJson: string | null;
  /** BRAIN_UI_PI_EXTENSIONS (#3658): whether pi loads installed extensions; absent means curated. */
  piExtensions?: "curated" | "discover";
  modelDiscovery: boolean;
  modelTtlMs: number;
  /** Each Claude worker's runtime-state allowance in bytes, resolved and validated (#1625). */
  workerStateBytes: number;
  /** The aggregate runtime-state budget in bytes: explicit, or the allowance × MAX_CONCURRENT_SESSIONS. */
  workerStateBudgetBytes: number;
  /** Each agent worker's turn-temp allowance in bytes, its private /tmp, resolved and validated (#1703). */
  turnTempBytes: number;
  /** The aggregate turn-temp budget in bytes: explicit, or the allowance × MAX_CONCURRENT_SESSIONS. */
  turnTempBudgetBytes: number;
}

/**
 * Map geometry. Fetched on demand and cached permanently, because a coastline
 * does not move and the cache is the whole reason a free shared service can be
 * used politely: one request per place, ever.
 */
export interface CoastlineConfig {
  /** BRAIN_UI_COASTLINE is not falsy (0/false/off/no, case-insensitive). */
  enabled: boolean;
  /** OVERPASS_URL with the public default applied. */
  url: string;
  /** OVERPASS_USER_AGENT with the default applied. */
  userAgent: string;
  /** Resolved geometry cache directory. */
  cacheDir: string;
  /** Optional canonical service/response-cache settings; legacy privacy switch still wins. */
  geo?: GeoConfigInput;
}

export interface VoiceConfig {
  /** Trimmed, lowercased VOICE_PROVIDER; null when unset (auto-detect). */
  provider: string | null;
  deepgramApiKey: string | null;
  /** GEMINI_API_KEY; registers the Gemini Transcribe Live dictation provider. Optional so
   * hand-built configs stay valid; absent means unset. */
  geminiApiKey?: string | null;
  keytermLimit: number;
  /** Resolved keyterm cache directory. */
  cacheDir: string;
}

/** Fully-resolved server configuration. Plain data — safe to construct in tests. */
export interface ServerConfig {
  /**
   * Hosted external compute (#3108): credential variable names bound per
   * built-in provider, and the host compute state directory (null with an
   * ephemeral database, which disables hosted compute).
   */
  compute?: {
    keys: Readonly<Record<string, readonly string[]>>;
    stateDir: string | null;
    /** BRAIN_UI_SUBPROCESS_ENV_EXTRA's names: a bound credential among them would reach workers. */
    workerEnvExtra: readonly string[];
  };
  /** Trusted host roots only; never accepted from Storage HTTP requests. */
  storage?: { backupRoots: readonly string[]; gitRoots: readonly string[] };
  /** Host-only Unix service for managed native brain storage. */
  nativeBrain?: {
    socketPath: string;
    timeoutMs: number;
    maxDeltaBytes: number;
    leasePath?: string;
  };
  /** Reference-source clocks and admission (#2429); absent programmatic callers use the five-minute, two-operation defaults. */
  referenceSource?: { validationMs: number; refreshMs: number; operations: number };
  /** Operator-named gateway origins for provider policy recipients (#2695); absent names none. */
  providerRecipientOrigins?: ReadonlyMap<string, string>;
  /** Resolved by the host edge; optional for existing programmatic callers, which use SDK defaults. */
  maintenanceTemp?: { allowanceBytes: number; budgetBytes: number };
  askUserFormLimits?: AskUserFormLimits;
  brainPath: string;
  dbPath: string;
  /** Internal poke provisioning; optional for existing explicit configurations. */
  inbox?: {
    pokeTokenFile: string | null;
    budget?: InboxBudgetConfig;
    maxAutonomousRuns?: number;
    yieldAfterMs?: number;
  };
  /**
   * Scheduled tasks (BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS): the reviewed model
   * audience. Null or absent refuses schedule proposals.
   */
  schedules?: { inferenceOrigins: string[] | null };
  /**
   * BRAIN_UI_CLI_PROVIDER_ORIGINS: exact recipients the operator adds for the
   * CLI provider relay's keys (#1673), by key variable. Empty: first-party only.
   */
  cliProviderOrigins?: ReadonlyMap<string, readonly string[]>;
  /** Bind host, for the loopback check in auth validation. Empty when unset. */
  host: string;
  sourceCommit: string;
  buildRevision?: string;
  allowedOrigins: string[];
  maxConcurrentSessions: number;
  /** The host attachment pool in bytes (BRAIN_UI_ATTACHMENT_POOL_BYTES, #3153). */
  attachmentPoolBytes: number;
  /**
   * Per-turn timeout in ms (BRAIN_UI_TURN_TIMEOUT_MS), or null to use the
   * WsHost default (10 minutes). An explicit createApp option still wins.
   */
  turnTimeoutMs: number | null;
  /** Threshold for the console log consumer (BRAIN_UI_LOG_LEVEL). */
  logLevel: Severity;
  /** Inbound WebSocket frame metering, per connection. */
  wsRate: { ratePerSecond: number; burst: number };
  /** Maximum WebSocket connections accepted by one server process. */
  wsMaxConnections: number;
  auth: AuthConfig;
  webauthn: WebAuthnConfig;
  agent: AgentConfig;
  /** The classification pass (D42): enabled only with a key. */
  classification: { apiKey: string | null };
  voice: VoiceConfig;
  coastline: CoastlineConfig;
  /** Model-pricing service (BRAIN_UI_PRICING_*); inline like wsRate. */
  pricing: { enabled: boolean; ttlMs: number };
  /** The Claude subscription token, as far as the server needs to know it (#254). */
  subscription: SubscriptionConfig;
  /**
   * The exec wrapper and its cancellation helper (BRAIN_UI_EXEC_WRAPPER,
   * BRAIN_UI_EXEC_KILLER) that every brain CLI and repository-script spawn
   * goes through. `resolveServerConfig()` always sets it. Optional only so
   * that configurations built before it existed keep their wrapper: when it is
   * absent, `createApp()` resolves it from the process environment at the
   * edge rather than spawning unwrapped.
   */
  exec?: ExecWrapperConfig;
}

export interface SubscriptionConfig {
  /** CLAUDE_CODE_OAUTH_TOKEN is set. The token itself never enters the config. */
  tokenSet: boolean;
  /** BRAIN_UI_CLAUDE_TOKEN_MINTED_AT as written; validated at boot. */
  mintedAt: string | null;
}

// --- resolver ----------------------------------------------------------------

type EnvRecord = Record<string, string | undefined>;

/** Configuration resolved specifically for the standalone cron bin. */
export interface CronConfig {
  /** Fixed native manager configuration, retained by the runner only. */
  nativeBrain?: ServerConfig["nativeBrain"];
  /** Resolved by the runner edge, never forwarded as job authority; absent callers retain defaults. */
  maintenanceTemp?: { allowanceBytes: number; budgetBytes: number };
  /** Brain repository inspected by the crontab emitter. */
  brainPath: string;
  /** The deployment database; unlike createApp(), the bin defaults to the container path. */
  dbPath: string;
  /** BRAIN_UI_INBOX_POKE_TOKEN_FILE: the server's private token file, checked like the server checks it (#4498). */
  inboxPokeTokenFile: string | null;
  /** The server's compute settings, from which cron derives the same private-state layout (#4498). */
  compute: NonNullable<ServerConfig["compute"]>;
  /**
   * Model pricing for a gated job's provider-relay budget. Its cache lives
   * below `brainPath`, the brain the job runs in, whatever `BRAIN_PATH` is.
   */
  pricing: ReturnType<typeof resolveStandalonePricingConfig>;
  /** Allowlisted brain CLI environment used only to discover module cron entries. */
  moduleDiscoveryEnv: EnvRecord;
  /** Allowlisted environment for the scheduled child, before the span sink is added. */
  childEnv: EnvRecord;
  /** Valid operator-added names, also used when emitting /etc/environment. */
  subprocessEnvExtraNames: string[];
  /** Whether the crontab schedules the weekly `hygiene` job (BRAIN_UI_CRON_HYGIENE). */
  hygiene: boolean;
  /** Daily credentialed source-freshness prepass, BRAIN_UI_CRON_PROPAGATION; absent is off. */
  propagation?: boolean;
  /**
   * Control configuration the cron RUNNER itself reads — the exec wrapper and
   * its cancellation helper. Kept apart from `childEnv` on purpose: that one
   * is filtered to the cron audience and is what a scheduled job receives,
   * while these are read before anything is spawned and are not forwarded.
   * Emitting them is what stops the privilege boundary at the crontab.
   */
  controlEnv: EnvRecord;
  /** The exec wrapper resolved from `controlEnv`'s source, once, at the bin's edge. */
  exec: ExecWrapperConfig;
  /** BRAIN_UI_CLI_PROVIDER_ORIGINS, for the provider relay of a credentialed job (#1673). */
  cliProviderOrigins: ReadonlyMap<string, readonly string[]>;
  /** BRAIN_UI_MODULE_REPOSITORIES: the operator's allow-list of repositories a module job may read (#3380). */
  moduleRepositories: { allowed: string[]; invalid: string[] };
  /** The module GitHub relay's credential and enabled writes (#4259); the token is read only here. */
  moduleGitHub: {
    token: () => string | undefined;
    writes: Map<string, Set<ModuleGitHubWrite>>;
    invalid: string[];
  };
  /** BRAIN_UI_GOOGLE_HOME (#4206): covered in every job's worker view, as in the server's; never forwarded to a job. */
  googleHome?: string;
}

function scheduleInferenceOrigins(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === "") return null;
  const origins = list(raw);
  for (const origin of origins) {
    let url: URL | null = null;
    try {
      url = new URL(origin);
    } catch {
      /* reported below */
    }
    if (
      !url ||
      url.protocol !== "https:" ||
      url.origin !== origin ||
      Buffer.byteLength(origin) > 256
    )
      throw new Error("BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS must list normalized HTTPS origins.");
  }
  if (origins.length > 16 || new Set(origins).size !== origins.length)
    throw new Error("BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS must list at most 16 distinct origins.");
  return origins;
}

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A non-negative number, falling back rather than throwing on nonsense. */
function positiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Parse BRAIN_UI_CONFIRM_BASH into pattern sources.
 *
 * Unset or unparseable → null, meaning the backend's shipped defaults. An
 * explicit `[]` is honoured as "no confirmation": disabling the seatbelt is a
 * choice a deployment is allowed to make, and silently re-enabling it would be
 * worse than obeying. Malformed JSON falls back to the defaults rather than
 * throwing — a typo here must not stop the server booting, and the safe
 * direction to fail is "more confirmation", not less. Regex validation belongs
 * to backend initialization: a nonempty all-invalid regex list is rejected.
 */
function parseConfirmBash(raw: string | undefined): ConfirmPatternSource[] | null {
  const text = raw?.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return null;
    // Bare sources, or `{ pattern, effect }` — the effect is what the approval
    // card says (#112). Anything else is dropped; a list that had entries and
    // kept none falls back to the defaults, because only a literal `[]` means
    // "no confirmation".
    const kept = parsed.flatMap((entry): ConfirmPatternSource[] => {
      if (typeof entry === "string") return [entry];
      if (entry && typeof entry === "object" && typeof entry.pattern === "string") {
        return [
          typeof entry.effect === "string"
            ? { pattern: entry.pattern, effect: entry.effect }
            : entry.pattern,
        ];
      }
      return [];
    });
    return parsed.length > 0 && kept.length === 0 ? null : kept;
  } catch {
    return null;
  }
}

/**
 * A log threshold, defaulting to INFO.
 *
 * An unrecognised value falls back rather than throwing: a typo in a log level
 * must never be the reason a server refuses to boot, and silently emitting
 * nothing would be worse than emitting too much.
 */
function parseSeverity(raw: string | undefined): Severity {
  const upper = raw?.trim().toUpperCase();
  return (SEVERITIES as readonly string[]).includes(upper ?? "") ? (upper as Severity) : "INFO";
}

const AUTH_MODES: readonly AuthModeName[] = ["password", "tailscale", "proxy", "none"];

/**
 * THE derivation of the pricing config (kill switch, TTL, brain path) —
 * consumed by resolveServerConfig and used directly by the cron wrapper's
 * bare `createActivityStore(db)` path, where no ServerConfig exists. Kept
 * here so process.env reads stay in the one chokepoint the env-access gate
 * allows.
 */
export function resolveStandalonePricingConfig(env: EnvRecord = process.env): {
  brainPath: string;
  enabled: boolean;
  ttlMs: number;
} {
  const ttlHours = Number(env.BRAIN_UI_PRICING_TTL_HOURS);
  return {
    brainPath: env.BRAIN_PATH || join(env.HOME || "/root", "brain"),
    enabled: envFlag(env.BRAIN_UI_PRICING_DISCOVERY, env.NODE_ENV !== "test"),
    ttlMs:
      Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1000 : 24 * 60 * 60 * 1000,
  };
}

function autonomousBudgetConfig(env: EnvRecord): InboxBudgetConfig {
  const number = (name: string, fallback: number, integer = false, positive = false): number => {
    const raw = env[name],
      value = raw === undefined ? fallback : Number(raw);
    if (
      (raw !== undefined && raw.trim() === "") ||
      !Number.isFinite(value) ||
      value < 0 ||
      (positive && value === 0) ||
      (integer && !Number.isSafeInteger(value)) ||
      !Number.isSafeInteger(Math.ceil(value * 1_000_000))
    )
      throw new Error(`${name} is not a valid autonomous budget value.`);
    return value;
  };
  const timeZone = env.BRAIN_UI_AUTONOMOUS_TIMEZONE ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch {
    throw new Error("BRAIN_UI_AUTONOMOUS_TIMEZONE is not a valid IANA timezone.");
  }
  return {
    spendUsd: number("BRAIN_UI_AUTONOMOUS_SPEND_USD_PER_DAY", 5),
    turns: number("BRAIN_UI_AUTONOMOUS_TURNS_PER_DAY", 0, true),
    emergencySpendUsd: number("BRAIN_UI_AUTONOMOUS_EMERGENCY_SPEND_USD", 0),
    emergencyTurns: number("BRAIN_UI_AUTONOMOUS_EMERGENCY_TURNS", 0, true),
    timeZone,
    unpricedUsdPerToken: number("BRAIN_UI_AUTONOMOUS_UNPRICED_USD_PER_TOKEN", 0.01, false, true),
  };
}

function autonomousPositiveInteger(
  env: EnvRecord,
  name: string,
  fallback: number,
  upper = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name],
    value = raw === undefined ? fallback : Number(raw);
  if (raw?.trim() === "" || !Number.isSafeInteger(value) || value < 1 || value >= upper)
    throw new Error(`${name} must be a positive integer below ${upper}.`);
  return value;
}

/**
 * Resolve an environment into a {@link ServerConfig}. Defaults to the real
 * process environment; tests pass their own record instead of mutating it.
 */
export function resolveServerConfig(env: EnvRecord = process.env): ServerConfig {
  const {
    brainPath,
    enabled: pricingEnabled,
    ttlMs: pricingTtlMs,
  } = resolveStandalonePricingConfig(env);

  let geo: GeoConfigInput | undefined;
  if (env.BRAIN_GEO_CONFIG_JSON !== undefined) {
    try {
      geo = geoConfigSchema.parse(JSON.parse(env.BRAIN_GEO_CONFIG_JSON));
      if (geo.cacheDir !== undefined) geo.cacheDir = resolve(brainPath, geo.cacheDir);
    } catch {
      throw new Error("BRAIN_GEO_CONFIG_JSON must contain valid canonical geo JSON.");
    }
  }

  const rawAuthMode = env.AUTH_MODE?.trim().toLowerCase() || null;
  const validMode = AUTH_MODES.find((mode) => mode === rawAuthMode) ?? null;

  const modelDiscovery = envFlag(env.BRAIN_UI_MODEL_DISCOVERY, env.NODE_ENV !== "test");

  const maxConcurrentSessions = Math.max(1, Number(env.MAX_CONCURRENT_SESSIONS) || 3);
  // Validated here so a bad value refuses the boot with its own name (#1625).
  const workerState = resolveWorkerStateLimits({
    allowanceBytes: parseWorkerStateBytes(
      env.BRAIN_UI_WORKER_STATE_BYTES,
      "BRAIN_UI_WORKER_STATE_BYTES",
    ),
    budgetBytes: parseWorkerStateBytes(
      env.BRAIN_UI_WORKER_STATE_BUDGET_BYTES,
      "BRAIN_UI_WORKER_STATE_BUDGET_BYTES",
    ),
    maxConcurrentSessions,
  });
  // And turn temp's, its own allowance in the same admission (#1703).
  const turnTemp = resolveTurnTempLimits({
    allowanceBytes: parseWorkerStateBytes(
      env.BRAIN_UI_TURN_TEMP_BYTES,
      "BRAIN_UI_TURN_TEMP_BYTES",
      DEFAULT_TURN_TEMP_BYTES,
    ),
    budgetBytes: parseWorkerStateBytes(
      env.BRAIN_UI_TURN_TEMP_BUDGET_BYTES,
      "BRAIN_UI_TURN_TEMP_BUDGET_BYTES",
      DEFAULT_TURN_TEMP_BYTES,
    ),
    maxConcurrentSessions,
  });

  hostOutputStagingLimits(env); // Output staging refuses invalid trusted host values at boot (#1649).

  const rawTtl = Number(env.BRAIN_UI_MODEL_TTL_HOURS);
  const ttlHours = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 24;
  // A mistyped limit is the documented default, not NaN: NaN reads as "below
  // one" and would cache an empty vocabulary (#4822). A valid 0 means no terms.
  const rawKeytermLimit = Number(env.VOICE_KEYTERM_LIMIT || 500);
  const keytermLimit = Number.isFinite(rawKeytermLimit) ? rawKeytermLimit : 500;
  const dbPath = env.DB_PATH || join(process.cwd(), "brain-ui.db");

  return {
    compute: resolveComputeConfig(env, dbPath),
    nativeBrain: resolveNativeBrainConfig(env),
    referenceSource: resolveReferenceSourceConfig(env),
    providerRecipientOrigins: parseProviderRecipientOrigins(
      env.BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS,
    ),
    maintenanceTemp: hostMaintenanceTempLimits(env),
    brainPath,
    storage: {
      backupRoots: storageRoots(env.BRAIN_UI_STORAGE_BACKUP_ROOTS, 4),
      gitRoots: storageRoots(env.BRAIN_UI_STORAGE_GIT_ROOTS, 16),
    },
    askUserFormLimits: resolveAskUserFormLimits(
      Object.fromEntries(
        [
          ["maxDepth", env.BRAIN_UI_ASK_USER_FORM_MAX_DEPTH],
          ["maxNodes", env.BRAIN_UI_ASK_USER_FORM_MAX_NODES],
          ["maxOptions", env.BRAIN_UI_ASK_USER_FORM_MAX_OPTIONS],
        ]
          .filter((entry) => entry[1] !== undefined)
          .map(([name, value]) => [name, Number(value)]),
      ),
    ),
    dbPath,
    inbox: {
      pokeTokenFile: env.BRAIN_UI_INBOX_POKE_TOKEN_FILE || null,
      budget: autonomousBudgetConfig(env),
      maxAutonomousRuns: autonomousPositiveInteger(env, "MAX_AUTONOMOUS_RUNS", 2),
      yieldAfterMs: autonomousPositiveInteger(
        env,
        "BRAIN_UI_AUTONOMOUS_YIELD_AFTER_MS",
        20_000,
        30_000,
      ),
    },
    schedules: {
      inferenceOrigins: scheduleInferenceOrigins(env.BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS),
    },
    cliProviderOrigins: parseCliProviderOrigins(env.BRAIN_UI_CLI_PROVIDER_ORIGINS),
    host: env.HOST ?? "",
    buildRevision: parseBuildRevision(env.BRAIN_UI_BUILD_REVISION),
    sourceCommit: env.SOURCE_COMMIT ?? "dev",
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    maxConcurrentSessions,
    attachmentPoolBytes:
      Number.isSafeInteger(Number(env.BRAIN_UI_ATTACHMENT_POOL_BYTES)) &&
      Number(env.BRAIN_UI_ATTACHMENT_POOL_BYTES) > 0
        ? Number(env.BRAIN_UI_ATTACHMENT_POOL_BYTES)
        : ATTACHMENT_POOL_DEFAULT_BYTES,
    // Positive integer or null — 0, negatives, and garbage all mean "unset",
    // so a typo degrades to the safe default instead of an instant timeout.
    turnTimeoutMs:
      Number.isFinite(Number(env.BRAIN_UI_TURN_TIMEOUT_MS)) &&
      Number(env.BRAIN_UI_TURN_TIMEOUT_MS) > 0
        ? Math.floor(Number(env.BRAIN_UI_TURN_TIMEOUT_MS))
        : null,
    auth: {
      mode: validMode,
      invalidMode: validMode ? null : rawAuthMode,
      passwordHash: env.BRAIN_UI_PASSWORD_HASH || null,
      cookieSecret: env.COOKIE_SECRET || null,
      trustProxy: envFlag(env.TRUST_PROXY, false),
      trustProxyHops: Math.max(1, Number(env.TRUST_PROXY_HOPS) || 1),
      proxyAuthHeader: (env.PROXY_AUTH_HEADER || "x-forwarded-user").toLowerCase(),
      dangerouslyDisableAuth: envFlag(env.BRAIN_UI_DANGEROUSLY_DISABLE_AUTH, false),
      allowPassword: envFlag(env.BRAIN_UI_ALLOW_PASSWORD, false),
    },
    webauthn: {
      rpName: env.WEBAUTHN_RP_NAME || "Brain UI",
      userName: env.WEBAUTHN_USER_NAME || "owner",
      userId: env.WEBAUTHN_USER_ID || "brain-ui-owner",
      rpId: env.WEBAUTHN_RP_ID || null,
      origins: list(env.WEBAUTHN_ORIGINS),
      allowLoopbackOrigin: envFlag(env.BRAIN_UI_ALLOW_LOOPBACK_ORIGIN, false),
    },
    agent: {
      backend: env.AGENT_BACKEND?.trim().toLowerCase() || null,
      confirmBashPatterns: parseConfirmBash(env.BRAIN_UI_CONFIRM_BASH),
      claudeCodePath: env.CLAUDE_CODE_PATH || null,
      defaultModel: env.BRAIN_UI_CLAUDE_DEFAULT_MODEL?.trim() || DEFAULT_CLAUDE_MODEL,
      defaultThinkingLevel: parseDefaultThinkingLevel(env.BRAIN_UI_CLAUDE_DEFAULT_THINKING_LEVEL),
      profilesJson: env.BRAIN_UI_CLAUDE_PROFILES?.trim() || null,
      piProfilesJson: env.BRAIN_UI_PI_PROFILES?.trim() || null,
      piExtensions: parsePiExtensions(env.BRAIN_UI_PI_EXTENSIONS),
      modelDiscovery,
      modelTtlMs: ttlHours * 60 * 60 * 1000,
      workerStateBytes: workerState.allowanceBytes,
      workerStateBudgetBytes: workerState.budgetBytes,
      turnTempBytes: turnTemp.allowanceBytes,
      turnTempBudgetBytes: turnTemp.budgetBytes,
    },
    classification: { apiKey: env.TYPESAFE_API_KEY?.trim() || null },
    logLevel: parseSeverity(env.BRAIN_UI_LOG_LEVEL),
    wsMaxConnections: positiveNumber(env.BRAIN_UI_WS_MAX_CONNECTIONS, 32),
    wsRate: {
      ratePerSecond: positiveNumber(env.BRAIN_UI_WS_RATE, 20),
      burst: positiveNumber(env.BRAIN_UI_WS_BURST, 60),
    },
    voice: {
      provider: env.VOICE_PROVIDER?.trim().toLowerCase() || null,
      deepgramApiKey: env.DEEPGRAM_API_KEY || null,
      geminiApiKey: env.GEMINI_API_KEY || null,
      keytermLimit,
      cacheDir: env.VOICE_CACHE_DIR || join(brainPath, ".brain-ui"),
    },
    coastline: {
      enabled: envFlag(env.BRAIN_UI_COASTLINE, true),
      url: env.OVERPASS_URL || "https://overpass-api.de/api/interpreter",
      userAgent: env.OVERPASS_USER_AGENT || "brain-kit-ui/1.0",
      cacheDir: env.COASTLINE_CACHE_DIR || join(brainPath, ".brain-ui", "geo"),
      ...(geo === undefined ? {} : { geo }),
    },
    pricing: {
      enabled: pricingEnabled,
      ttlMs: pricingTtlMs,
    },
    subscription: {
      tokenSet: Boolean(env.CLAUDE_CODE_OAUTH_TOKEN?.trim()),
      mintedAt: env.BRAIN_UI_CLAUDE_TOKEN_MINTED_AT?.trim() || null,
    },
    exec: execConfig(env),
  };
}

function resolveNativeBrainConfig(env: EnvRecord): ServerConfig["nativeBrain"] {
  const nativeInteger = (name: string, fallback: number) => {
    const value = env[name] === undefined ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(`${name} must be a positive finite integer.`);
    return value;
  };
  return env.BRAIN_UI_NATIVE_BRAIN_SOCKET
    ? {
        socketPath: env.BRAIN_UI_NATIVE_BRAIN_SOCKET,
        ...(env.BRAIN_UI_NATIVE_BRAIN_LEASE_PATH
          ? { leasePath: env.BRAIN_UI_NATIVE_BRAIN_LEASE_PATH }
          : {}),
        timeoutMs: nativeInteger(
          "BRAIN_UI_NATIVE_BRAIN_TIMEOUT_MS",
          NATIVE_MANAGER_OPERATION_TIMEOUT_MS,
        ),
        maxDeltaBytes: nativeInteger(
          "BRAIN_UI_NATIVE_BRAIN_DELTA_BYTES",
          NATIVE_MANAGER_MAX_DELTA_BYTES,
        ),
      }
    : undefined;
}

function resolveReferenceSourceConfig(
  env: EnvRecord,
): NonNullable<ServerConfig["referenceSource"]> {
  const positive = (name: string, fallback: number, maximum: number) => {
    const value = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
      throw new Error(`${name} must be a whole number from 1 to ${maximum}.`);
    return value;
  };
  return {
    validationMs: positive("BRAIN_UI_REFERENCE_VALIDATION_SECONDS", 300, 86_400) * 1000,
    refreshMs: positive("BRAIN_UI_REFERENCE_REFRESH_SECONDS", 300, 86_400) * 1000,
    operations: positive("BRAIN_UI_REFERENCE_ACQUISITIONS", 2, 16),
  };
}

const COMPUTE_PROVIDER = /^[a-z][a-z0-9-]{0,62}$/;
const COMPUTE_KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * BRAIN_UI_COMPUTE_KEYS and BRAIN_UI_COMPUTE_STATE_DIR (#3108). A listed
 * provider binds its explicit names and its own default variable; `boat` or
 * `boat=` binds only the default. A malformed binding refuses the boot by
 * name rather than binding something unintended.
 */
export function resolveComputeConfig(
  env: EnvRecord,
  dbPath: string,
): NonNullable<ServerConfig["compute"]> {
  const keys: Record<string, string[]> = {};
  for (const entry of (env.BRAIN_UI_COMPUTE_KEYS ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const eq = entry.indexOf("=");
    const provider = (eq >= 0 ? entry.slice(0, eq) : entry).trim();
    const names =
      eq >= 0
        ? entry
            .slice(eq + 1)
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean)
        : [];
    if (!COMPUTE_PROVIDER.test(provider) || names.some((name) => !COMPUTE_KEY_NAME.test(name))) {
      throw new Error(`BRAIN_UI_COMPUTE_KEYS: "${entry}" is not provider[=NAME[,NAME...]]`);
    }
    keys[provider] = [...new Set([...(keys[provider] ?? []), ...names])];
  }
  const workerEnvExtra = parseSubprocessEnvExtra(env.BRAIN_UI_SUBPROCESS_ENV_EXTRA);
  if (env.BRAIN_UI_COMPUTE_STATE_DIR) {
    const explicit = { keys, stateDir: resolve(env.BRAIN_UI_COMPUTE_STATE_DIR), workerEnvExtra };
    computeStateDirExplicit.add(explicit);
    return explicit;
  }
  return computeBesideDatabase({ keys, stateDir: null, workerEnvExtra }, dbPath);
}

/**
 * The state directory each derived compute settings object was given, and
 * the settings BRAIN_UI_COMPUTE_STATE_DIR set. Kept out of `ServerConfig` so
 * no embedder-visible field carries them.
 */
const computeStateDirDerived = new WeakMap<object, string | null>();
const computeStateDirExplicit = new WeakSet<object>();

/** The state directory `resolveComputeConfig` derives for a database at `dbPath`. */
const stateDirBeside = (dbPath: string) =>
  dbPath === "" || dbPath === ":memory:" ? null : `${resolve(dbPath)}.compute`;

/**
 * The compute settings for a database moved from `fromDbPath` to `dbPath`: a
 * state directory derived from the database moves beside the new one
 * (`<dbPath>.compute`, or none for an ephemeral database), while an explicit
 * BRAIN_UI_COMPUTE_STATE_DIR, or a directory an embedder chose, stays as it is.
 * `createApp` calls it when `options.dbPath` replaces the resolved path (#4821).
 * "Derived" is decided by value (#4904): settings `resolveComputeConfig`
 * derived stay derived only while their directory is still the one it gave
 * them, so a directory changed in place is kept; a spread copy is derived
 * while its directory is the one `fromDbPath` derives.
 */
export function computeConfigForDbPath(
  compute: NonNullable<ServerConfig["compute"]>,
  fromDbPath: string,
  dbPath: string,
): NonNullable<ServerConfig["compute"]> {
  const derived = computeStateDirDerived.has(compute)
    ? computeStateDirDerived.get(compute) === compute.stateDir
    : compute.stateDir !== null &&
      !computeStateDirExplicit.has(compute) &&
      compute.stateDir === stateDirBeside(fromDbPath);
  return derived ? computeBesideDatabase(compute, dbPath) : compute;
}

function computeBesideDatabase(
  compute: NonNullable<ServerConfig["compute"]>,
  dbPath: string,
): NonNullable<ServerConfig["compute"]> {
  const derived = { ...compute, stateDir: stateDirBeside(dbPath) };
  computeStateDirDerived.set(derived, derived.stateDir);
  return derived;
}

/**
 * Resolve the standalone cron bin's paths and allowlisted scheduled-job
 * environment. The escape hatch is parsed here, at this package's sole env
 * chokepoint, and its control variable is held back from the child.
 */
export function resolveCronConfig(
  env: EnvRecord = process.env,
  admittedNames: readonly string[] = [],
): CronConfig {
  const subprocessEnvExtraNames = parseSubprocessEnvExtra(
    [env.BRAIN_UI_SUBPROCESS_ENV_EXTRA, ...admittedNames].join(","),
  );
  const brainPath = env.BRAIN_PATH || "/data/brain";
  return {
    nativeBrain: resolveNativeBrainConfig(env),
    maintenanceTemp: hostMaintenanceTempLimits(env),
    brainPath,
    dbPath: env.DB_PATH || "/data/db/brain-ui.db",
    inboxPokeTokenFile: env.BRAIN_UI_INBOX_POKE_TOKEN_FILE || null,
    compute: resolveComputeConfig(env, env.DB_PATH || "/data/db/brain-ui.db"),
    pricing: { ...resolveStandalonePricingConfig(env), brainPath },
    moduleDiscoveryEnv: filterPackageSubprocessEnv(env, "brainCli", subprocessEnvExtraNames),
    childEnv: filterPackageSubprocessEnv(env, "cron", subprocessEnvExtraNames),
    subprocessEnvExtraNames,
    hygiene: envFlag(env.BRAIN_UI_CRON_HYGIENE, true),
    propagation: envFlag(env.BRAIN_UI_CRON_PROPAGATION, false),
    controlEnv: Object.fromEntries(
      CRON_CONTROL_ENV_NAMES.filter((name) => env[name]).map((name) => [name, env[name]]),
    ),
    exec: execConfig(env),
    cliProviderOrigins: parseCliProviderOrigins(env.BRAIN_UI_CLI_PROVIDER_ORIGINS),
    moduleRepositories: parseRepositoryAllowList(env.BRAIN_UI_MODULE_REPOSITORIES),
    moduleGitHub: {
      token: moduleGitHubTokenSource(env),
      ...parseModuleGitHubWrites(env.BRAIN_UI_MODULE_GITHUB_WRITES),
    },
    ...(env.BRAIN_UI_GOOGLE_HOME?.trim() ? { googleHome: env.BRAIN_UI_GOOGLE_HOME.trim() } : {}),
  };
}

/**
 * Build a package-owned child environment from an environment value.
 */
function filterPackageSubprocessEnv(
  env: EnvRecord,
  audience: SubprocessEnvAudience,
  extraNames: readonly string[] = [],
  extra: Record<string, string> = {},
): EnvRecord {
  const operatorNames = parseSubprocessEnvExtra(env.BRAIN_UI_SUBPROCESS_ENV_EXTRA);
  return {
    ...filterSubprocessEnv(env, audience, [...operatorNames, ...extraNames]),
    ...extra,
  };
}

/**
 * The exec wrapper and its cancellation helper, or empty when the host
 * configured neither.
 *
 * Resolved once at an edge into {@link ServerConfig.exec} or
 * {@link CronConfig.exec} and threaded to every spawn (#1363). There is no
 * `process.env` default: a spawn site that resolved the wrapper from the
 * ambient environment would ignore the wrapper an app was configured with.
 */
export function execConfig(env: EnvRecord): ExecWrapperConfig {
  return {
    wrapper: validateExecWrapper(env.BRAIN_UI_EXEC_WRAPPER),
    killer: validateExecWrapper(env.BRAIN_UI_EXEC_KILLER),
  };
}

/**
 * Values of the fixed host credential selectors a reference grant may name
 * (#2429), read once at the edge. A value alone authorizes nothing.
 */
export function referenceCredentialValues(
  env: EnvRecord = process.env,
): Record<string, string | undefined> {
  return {
    BRAIN_UI_SYNC_GITHUB_TOKEN: env.BRAIN_UI_SYNC_GITHUB_TOKEN,
    BRAIN_UI_SKILLS_GITHUB_TOKEN: env.BRAIN_UI_SKILLS_GITHUB_TOKEN,
    GITHUB_TOKEN: env.GITHUB_TOKEN,
  };
}

/**
 * {@link execConfig} of the process environment, for the two edges that must
 * still read it: `createApp()` given a configuration without `exec`, and a
 * `createBrainClient()` an embedder builds without one. Each resolves it once.
 * An absent field must keep the ambient wrapper, never mean "unwrapped".
 */
export function ambientExecConfig(): ExecWrapperConfig {
  return execConfig(process.env);
}

/**
 * The allowlisted parent environment for a spawned subprocess, plus explicit
 * overrides. The agent default preserves this exported helper's historical
 * no-argument use; every ui-server spawn names its actual audience.
 */
export function subprocessEnv(
  audience: SubprocessEnvAudience = "agent",
  extra: Record<string, string> = {},
  extraNames: readonly string[] = [],
): EnvRecord {
  return filterPackageSubprocessEnv(process.env, audience, extraNames, extra);
}

/** The host's Apify ledger path (#3162): `BRAIN_APIFY_LEDGER`, or beside the UI database. */
export function apifyLedgerPath(dbPath: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.BRAIN_APIFY_LEDGER?.trim() || `${dbPath}.apify-ledger.sqlite`;
}

/**
 * The host-only Apify token (#3159), read once at the edge into a closure.
 * Only the host's Apify authority calls it; the value is placed on its fixed
 * upstream request alone and never enters a worker, record, log or response.
 */
export function apifyTokenSource(env: NodeJS.ProcessEnv = process.env): () => string | undefined {
  const token = env.APIFY_TOKEN?.trim() || undefined;
  return () => token;
}

/**
 * The host GitHub tools' credential (#3797), read once at the edge into a
 * closure: `BRAIN_UI_GITHUB_TOOLS_TOKEN` and nothing else. There is no
 * fallback to `GITHUB_TOKEN` or any other token.
 */
export function githubToolsTokenSource(
  env: NodeJS.ProcessEnv = process.env,
): () => string | undefined {
  const token = env.BRAIN_UI_GITHUB_TOOLS_TOKEN?.trim() || undefined;
  return () => token;
}

/**
 * The host's Google configuration (#4206), read once at the edge. The token
 * key stays in a closure, as the GitHub tools' token does, so it is in no
 * configuration object a caller can print; the home and ledger are paths.
 * Blank values are unset. Nothing here checks the home or the key: that
 * happens at first use, and a failure there never fails the boot.
 */
export interface GoogleHostEnv {
  /** BRAIN_UI_GOOGLE_HOME, trimmed. */
  home: string | undefined;
  /** BRAIN_GOOGLE_LEDGER, trimmed, or beside the UI database. */
  ledgerPath: string | undefined;
  /** BRAIN_UI_GOOGLE_TOKEN_KEY, verbatim. */
  tokenKey: () => string | undefined;
}

export function googleHostEnv(dbPath: string, env: NodeJS.ProcessEnv = process.env): GoogleHostEnv {
  const key = env.BRAIN_UI_GOOGLE_TOKEN_KEY || undefined;
  return {
    home: env.BRAIN_UI_GOOGLE_HOME?.trim() || undefined,
    ledgerPath:
      env.BRAIN_GOOGLE_LEDGER?.trim() ||
      (dbPath && dbPath !== ":memory:" ? resolve(`${dbPath}.google-ledger.sqlite`) : undefined),
    tokenKey: () => key,
  };
}

/**
 * The module GitHub relay's credential (#4259): `BRAIN_UI_MODULE_GITHUB_TOKEN`
 * and nothing else, read once into a closure.
 */
export function moduleGitHubTokenSource(
  env: NodeJS.ProcessEnv = process.env,
): () => string | undefined {
  const token = env.BRAIN_UI_MODULE_GITHUB_TOKEN?.trim() || undefined;
  return () => token;
}

/**
 * Token for private-repo skill installs, read at call time. Specialized
 * variable first, generic fallback — the deployment-wide pattern is
 * `<specialized>_GITHUB_TOKEN` falling back to `GITHUB_TOKEN`.
 */
export function resolveGitHubToken(env: EnvRecord = process.env): string | undefined {
  return env.BRAIN_UI_SKILLS_GITHUB_TOKEN || env.GITHUB_TOKEN || undefined;
}

/**
 * The pi config directory, resolved with EXACTLY the precedence pi-web-access
 * uses for its `web-search.json` (PI_CODING_AGENT_DIR, then XDG_CONFIG_HOME/pi,
 * then ~/.pi) — the settings routes write the file the extension reads, so
 * the two resolutions must never diverge.
 */
export function resolvePiConfigDir(env: EnvRecord = process.env): string {
  if (env.PI_CODING_AGENT_DIR) return env.PI_CODING_AGENT_DIR;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "pi");
  return join(env.HOME || "/root", ".pi");
}

/**
 * The environment the web-search surface reads: the variables that locate the
 * extension's `web-search.json`, plus each provider's API-key variable.
 *
 * The Settings surface checks only the PRESENCE of the key values; the host
 * web executor (#3686) receives them in its own environment, never a
 * worker's. They are never logged, returned over the API, or copied into the
 * config file. Reading them here keeps the rest of the package taking
 * configuration as a value.
 */
export function resolveWebSearchEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const names = [
    "PI_CODING_AGENT_DIR",
    "XDG_CONFIG_HOME",
    "HOME",
    ...WEB_SEARCH_PROVIDERS.map((p) => p.envVar).filter((n): n is string => Boolean(n)),
  ];
  return Object.fromEntries(names.map((name) => [name, env[name]]));
}

/** @internal Documentation-generator metadata; not a package entry-point API. */
export const DYNAMIC_ENV_READS: readonly DynamicEnvReadSpec[] = [
  {
    source: "web-search provider catalog (`WEB_SEARCH_PROVIDERS`)",
    description:
      "Presence checks for catalog-declared API-key names when reporting " +
      "web-search provider availability, and the values handed to the host " +
      "web executor's own environment (#3686). Credentials are not returned " +
      "over the API, logged, given to workers or copied into web-search.json.",
  },
  {
    source: "filtered environment snapshot (`subprocessEnv`)",
    description:
      "At call time, filters by the requested SDK agent, brainCli or cron " +
      "audience (agent when omitted), admitting valid operator names from " +
      "BRAIN_UI_SUBPROCESS_ENV_EXTRA and explicit per-spawn extraNames. " +
      "Explicit extra overrides merge last; the control variable is excluded " +
      "from the filtered snapshot. Internal transport does not make every " +
      "inherited variable supported server configuration.",
  },
];

/** @internal Trusted application-maintenance output location. */
export function maintenanceDataRoot(): string | undefined {
  return process.env.BRAIN_WORKER_DATA_ROOT;
}

/** A finite explicit root list; validation does not touch or create these paths. */
function storageRoots(raw: string | undefined, limit: number): string[] {
  if (!raw) return [];
  let values: unknown;
  try {
    values = JSON.parse(raw);
  } catch {
    throw Error("Storage root lists must be JSON arrays.");
  }
  if (
    !Array.isArray(values) ||
    values.length > limit ||
    values.some(
      (value) =>
        typeof value !== "string" ||
        !value.startsWith("/") ||
        value.length > 4096 ||
        value.includes("\0"),
    )
  )
    throw Error("Storage roots must be a bounded list of absolute paths.");
  return values;
}
