/**
 * Audiences that receive subprocess environment variables.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
export type SubprocessEnvAudience = "cron" | "agent" | "brainCli";

const NONE = Object.freeze([]) as readonly SubprocessEnvAudience[];
const PER_CALL = Object.freeze([]) as readonly SubprocessEnvAudience[];
const AGENT = Object.freeze(["agent"]) as readonly SubprocessEnvAudience[];
const CRON = Object.freeze(["cron"]) as readonly SubprocessEnvAudience[];
const AGENT_AND_BRAIN_CLI = Object.freeze([
  "agent",
  "brainCli",
]) as readonly SubprocessEnvAudience[];
const ALL = Object.freeze(["cron", "agent", "brainCli"]) as readonly SubprocessEnvAudience[];

const SUBPROCESS_ENV_EXTRA_NAME = "BRAIN_UI_SUBPROCESS_ENV_EXTRA";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Host-only secrets no subprocess may receive (#3159; the host GitHub tools'
 * credential, #3797; the module GitHub relay's credential, #4259), and the shared Apify ledger's location (#3162): a
 * worker's own `brain apify` must find neither
 * the credential nor the accounting it would spend against. Unlike a server-only
 * descriptor entry, neither the operator escape hatch nor a per-spawn
 * addition can admit one: the host makes every request that needs it.
 *
 * The Google home, the key its token file is sealed with and the Google
 * ledger (#4206) are host-only the same way: the host calls Google itself,
 * and a worker's own `brain google` finds no home, no key and no ledger.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export const HOST_ONLY_SECRET_ENV: readonly string[] = Object.freeze([
  "APIFY_TOKEN",
  "BRAIN_APIFY_LEDGER",
  "BRAIN_UI_GITHUB_TOOLS_TOKEN",
  "BRAIN_UI_MODULE_GITHUB_TOKEN",
  "BRAIN_UI_GOOGLE_HOME",
  "BRAIN_UI_GOOGLE_TOKEN_KEY",
  "BRAIN_GOOGLE_LEDGER",
]);
/**
 * Name prefixes no subprocess may receive (#4206, plan
 * `docs/plans/google-workspace.md` §10): every `BRAIN_UI_GOOGLE_*` and
 * `BRAIN_GOOGLE_*` name, so a Google setting the host holds, named or not,
 * never reaches a worker, whatever the operator extra says.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export const HOST_ONLY_ENV_PREFIXES: readonly string[] = Object.freeze([
  "BRAIN_UI_GOOGLE_",
  "BRAIN_GOOGLE_",
]);
/**
 * Whether no subprocess may receive `name`: a host-only secret or a name with
 * a host-only prefix. Every launch path drops these from what it hands a child.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export function isHostOnlyEnv(name: string): boolean {
  return (
    HOST_ONLY_SECRET_ENV.includes(name) ||
    HOST_ONLY_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}
const admissible = (name: string) =>
  ENV_NAME.test(name) && name !== SUBPROCESS_ENV_EXTRA_NAME && !isHostOnlyEnv(name);

/**
 * Environment variables known to the UI server and its agent backends,
 * classified by the subprocess audiences that need them.
 *
 * An empty audience list means the name is never admitted statically: most
 * are server-only, while conditional capabilities are admitted explicitly for
 * the spawn that needs them. Variables absent from this descriptor likewise
 * reach a child only through an explicit per-call addition.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export const SUBPROCESS_ENV = Object.freeze({
  // Process plumbing and paths.
  PATH: ALL,
  BRAIN_PATH: ALL,
  BRAIN_ROOT: ALL,
  // Generic runtime configuration, not server material: bun picks its
  // .env.<mode> file from it in every child process.
  NODE_ENV: ALL,
  TZ: ALL,
  HOME: AGENT_AND_BRAIN_CLI,
  XDG_BIN_HOME: ALL,
  CLAUDE_CONFIG_DIR: AGENT_AND_BRAIN_CLI,
  PI_CODING_AGENT_DIR: AGENT,
  XDG_CONFIG_HOME: AGENT,
  DB_PATH: CRON,
  NO_COLOR: AGENT_AND_BRAIN_CLI,
  BRAIN_RERANK_MODE: ALL,
  // The trusted host's bound on pinned scratch paths a media inventory reads
  // (#2780); the brain CLI reads it for hygiene review and sync's count.
  BRAIN_MEDIA_PINNED_PATH_LIMIT: AGENT_AND_BRAIN_CLI,
  // Its bounds on the declared reference scan behind media fingerprints (#2781).
  BRAIN_MEDIA_REFERENCE_LIMITS: AGENT_AND_BRAIN_CLI,
  BRAIN_CHROME_NO_SANDBOX: AGENT_AND_BRAIN_CLI,
  BRAIN_UI_CHROME_NO_SANDBOX: AGENT_AND_BRAIN_CLI,
  // Names (never values) of the provider keys a turn worker's launcher held
  // back (#1666). Set by the launcher; tools inside the worker keep it.
  BRAIN_WITHHELD_KEYS: AGENT,
  // The CLI provider relay's socket (#1673). Set by the launcher, which
  // drops any host value; tools inside the worker keep it.
  BRAIN_PROVIDER_RELAY_SOCKET: AGENT,

  // Credentials and capability keys used by subprocesses.
  // `brain sync` runs the configured agent runner below the brain CLI too.
  CLAUDE_CODE_OAUTH_TOKEN: ALL,
  ANTHROPIC_API_KEY: AGENT_AND_BRAIN_CLI,
  ANTHROPIC_AUTH_TOKEN: AGENT,
  OPENROUTER_API_KEY: AGENT,
  GITHUB_TOKEN: ALL,
  BRAIN_UI_SYNC_GITHUB_TOKEN: ALL,
  GEMINI_API_KEY: ALL,
  TYPESAFE_API_KEY: ALL,
  OPENAI_API_KEY: ALL,
  OPENAI_BASE_URL: ALL,
  GEMINI_BASE_URL: ALL,
  SCRAPE_CHROME_URL: ALL,
  CHROME_CDP_URL: ALL,
  SCRAPE_CHROME_PATH: ALL,
  SCRAPE_CHROME_NO_SANDBOX: ALL,
  SCRAPE_USER_AGENT: ALL,
  SCRAPE_RESPECT_ROBOTS: ALL,
  // Admitted per spawn only when the matching web-search provider is enabled.
  EXA_API_KEY: PER_CALL,
  BRAVE_API_KEY: PER_CALL,
  JINA_API_KEY: PER_CALL,
  PERPLEXITY_API_KEY: PER_CALL,
  TAVILY_API_KEY: PER_CALL,
  FIRECRAWL_API_KEY: PER_CALL,
  KAGI_API_KEY: PER_CALL,
  // Host-only: Apify requests are made by the host (#3159). Never admitted,
  // not even by name; see HOST_ONLY_SECRET_ENV.
  APIFY_TOKEN: NONE,
  // Host-only: the shared Apify ledger (#3162). The host opens it; a worker's CLI refuses without it.
  BRAIN_APIFY_LEDGER: NONE,
  // Host-only: the host GitHub tools' own credential (#3797). The host makes
  // every GitHub tool request; no audience or operator extra admits it.
  BRAIN_UI_GITHUB_TOOLS_TOKEN: NONE,
  // Host-only: the Google home, its token file's key and the Google ledger
  // (#4206). The host calls Google itself; see HOST_ONLY_SECRET_ENV.
  BRAIN_UI_GOOGLE_HOME: NONE,
  BRAIN_UI_GOOGLE_TOKEN_KEY: NONE,
  BRAIN_GOOGLE_LEDGER: NONE,

  // Claude profile overrides built by the backend.
  ANTHROPIC_BASE_URL: AGENT,
  ANTHROPIC_DEFAULT_OPUS_MODEL: AGENT,
  ANTHROPIC_DEFAULT_SONNET_MODEL: AGENT,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: AGENT,
  CLAUDE_CODE_SUBAGENT_MODEL: AGENT,

  // Cron pricing configuration.
  BRAIN_UI_PRICING_DISCOVERY: CRON,
  BRAIN_UI_PRICING_TTL_HOURS: CRON,

  // Server process configuration: intentionally absent from child processes.
  BRAIN_UI_SUBPROCESS_ENV_EXTRA: NONE,
  BRAIN_UI_SKILLS_GITHUB_TOKEN: NONE,
  HOST: NONE,
  BRAIN_UI_CONFIRM_BASH: NONE,
  BRAIN_UI_WS_MAX_CONNECTIONS: NONE,
  BRAIN_UI_WS_RATE: NONE,
  BRAIN_UI_WS_BURST: NONE,
  BRAIN_UI_LOG_LEVEL: NONE,
  SOURCE_COMMIT: NONE,
  ALLOWED_ORIGINS: NONE,
  MAX_CONCURRENT_SESSIONS: NONE,
  BRAIN_UI_TURN_TIMEOUT_MS: NONE,
  AUTH_MODE: NONE,
  BRAIN_UI_PASSWORD_HASH: NONE,
  COOKIE_SECRET: NONE,
  TRUST_PROXY: NONE,
  TRUST_PROXY_HOPS: NONE,
  PROXY_AUTH_HEADER: NONE,
  BRAIN_UI_DANGEROUSLY_DISABLE_AUTH: NONE,
  BRAIN_UI_ALLOW_PASSWORD: NONE,
  WEBAUTHN_RP_NAME: NONE,
  WEBAUTHN_USER_NAME: NONE,
  WEBAUTHN_USER_ID: NONE,
  WEBAUTHN_RP_ID: NONE,
  WEBAUTHN_ORIGINS: NONE,
  BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: NONE,
  AGENT_BACKEND: NONE,
  CLAUDE_CODE_PATH: NONE,
  BRAIN_UI_CLAUDE_TOKEN_MINTED_AT: NONE,
  BRAIN_UI_CLAUDE_DEFAULT_MODEL: NONE,
  BRAIN_UI_CLAUDE_PROFILES: NONE,
  BRAIN_UI_PI_PROFILES: NONE,
  BRAIN_UI_MODEL_DISCOVERY: NONE,
  BRAIN_UI_MODEL_TTL_HOURS: NONE,
  DEEPGRAM_API_KEY: NONE,
  VOICE_PROVIDER: NONE,
  VOICE_KEYTERM_LIMIT: NONE,
  VOICE_CACHE_DIR: NONE,
  BRAIN_UI_REVERSE_GEOCODE: NONE,
  BRAIN_GEO_CONFIG_JSON: NONE,
  NOMINATIM_PUBLIC_SERVICE_ELIGIBLE: NONE,
  NOMINATIM_URL: NONE,
  NOMINATIM_USER_AGENT: NONE,
}) satisfies Readonly<Record<string, readonly SubprocessEnvAudience[]>>;

/**
 * Parse the operator escape hatch into valid, unique environment names.
 *
 * Empty and malformed comma-separated entries are ignored. The escape-hatch
 * variable cannot admit itself, and no entry admits a host-only secret.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
export function parseSubprocessEnvExtra(value: string | undefined): string[] {
  if (!value) return [];
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(admissible);
  return [...new Set(names)];
}

/**
 * Build a fresh allowlisted environment for one subprocess audience.
 *
 * Descriptor entries must include the requested audience. Names that cannot
 * be declared statically (for example profile-selected credential variables)
 * may be admitted explicitly for one spawn. Unknown variables never pass
 * through implicitly, and the escape-hatch control variable is always held
 * back from the child.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
export function filterSubprocessEnv(
  env: Readonly<Record<string, string | undefined>>,
  audience: SubprocessEnvAudience,
  extraNames: readonly string[] = [],
): Record<string, string | undefined> {
  const extras = new Set(extraNames.filter(admissible));
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      if (name === SUBPROCESS_ENV_EXTRA_NAME) return false;
      if (extras.has(name)) return true;
      if (!Object.prototype.hasOwnProperty.call(SUBPROCESS_ENV, name)) return false;
      return SUBPROCESS_ENV[name as keyof typeof SUBPROCESS_ENV].includes(audience);
    }),
  );
}

/**
 * Inference credentials only agent runtimes read. A worker whose inference
 * the host relays drops them (#1665).
 */
export const AGENT_INFERENCE_CREDENTIAL_ENV: readonly string[] = Object.freeze(
  Object.entries(SUBPROCESS_ENV)
    .filter(
      ([name, audience]) =>
        audience.length === 1 &&
        audience[0] === "agent" &&
        /(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$/.test(name),
    )
    .map(([name]) => name),
);
/**
 * Every provider credential an agent subprocess could be handed: the agent
 * runtimes' inference keys and the keys the `brain` CLI's own providers read.
 * A governed or strict turn worker receives none of them except its own
 * unrelayed inference credentials and the names an operator admits (#1666);
 * the CLI's providers come back through metered relays (#1673).
 */
export const WORKER_PROVIDER_CREDENTIAL_ENV: readonly string[] = Object.freeze(
  Object.entries(SUBPROCESS_ENV)
    .filter(
      ([name, audience]) =>
        audience.includes("agent") && /(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$/.test(name),
    )
    .map(([name]) => name),
);
/**
 * The provider credentials a governed or strict turn worker launched with
 * `env` keeps (`keep`, as the backend declares them) and withholds (every
 * other set one). Empty values count as unset. The launcher applies this
 * plan, and the agent's note states it, from the same call.
 */
export function workerProviderCredentials(
  env: Readonly<Record<string, string | undefined>>,
  keep: readonly string[],
): { kept: string[]; withheld: string[] } {
  const set = WORKER_PROVIDER_CREDENTIAL_ENV.filter((name) => Boolean(env[name])).sort();
  return {
    kept: set.filter((name) => keep.includes(name)),
    withheld: set.filter((name) => !keep.includes(name)),
  };
}
/** Host Git credentials belong to fixed transports/installers, never repository-evaluating workers. */
export const HOST_GIT_CREDENTIAL_ENV: readonly string[] = Object.freeze([
  "GITHUB_TOKEN",
  "BRAIN_UI_SYNC_GITHUB_TOKEN",
  "BRAIN_UI_SKILLS_GITHUB_TOKEN",
  // The host GitHub tools' credential (#3797): stripped from every worker,
  // including credentialed maintenance.
  "BRAIN_UI_GITHUB_TOOLS_TOKEN",
  // The module GitHub relay's credential (#4259): the cron runner's relay holds it, no worker does.
  "BRAIN_UI_MODULE_GITHUB_TOKEN",
]);
