/**
 * Host-held credentials for an ordinary governed or strict pi turn (#1665).
 *
 * The worker's pi talks to a loopback forwarder inside the worker and holds a
 * placeholder shaped like its credential type. On every dispatch the host
 * runs pi's own `ModelRuntime.getAuth(model)` over the server-selected agent
 * directory, so refresh and writeback, changed credentials and the native
 * credential precedence stay pi's. The relay replaces the credential headers
 * and sends the request only to an origin the provider's built-in catalog
 * names or `BRAIN_UI_PI_CREDENTIAL_ORIGINS` lists for that provider.
 *
 * Maintainer rulings 2026-10-23 (docs/decisions/pi-endpoint-routing.md): the
 * qualified matrix is API keys on anthropic-messages, openai-completions and
 * openai-responses, and OAuth for openai-codex and anthropic. A command-sourced
 * key or header, or anything outside the matrix, is refused before launch. The
 * host never runs a credential command.
 */
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { AuthResult, CredentialStore } from "@earendil-works/pi-ai";
import { AGENT_INFERENCE_CREDENTIAL_ENV } from "@schlessera/brain-ui-sdk/server";
import {
  INFERENCE_PLACEHOLDER,
  startInferenceRelay,
  WORKER_EGRESS_DIR,
  type InferenceRelay,
} from "@schlessera/brain-host-runtime/internal";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import type { BillingMode } from "@schlessera/brain-ui-sdk/protocol";
import { operatorAdmittedEnvNames, readEnvVar } from "./config/env.js";

/** What the worker's trusted entry needs to reach the relay. Never a credential. */
export interface PiRelayedInference {
  provider: string;
  /** The configured endpoint's path, which the worker keeps after its loopback origin. */
  basePath: string;
  /** The relay socket inside the worker. */
  socket: string;
  /** The provider's auth.json entry: a placeholder of the host credential's shape. */
  credential: Record<string, unknown>;
  /** The provider's models.json entry without its key, headers or endpoints. */
  providerConfig: Record<string, unknown>;
  /** Codex SSE only: the relay carries no WebSocket upgrade. */
  transport?: "sse";
}

export interface PiHostInference {
  worker: PiRelayedInference;
  /** The one exact origin the relay forwards to (#5550). */
  origin: string;
  /**
   * The billing class of what the relay sends (#5550, #5573): the credential
   * its requests carry after configured header precedence, `subscription` for
   * a login and `api` for a key, or null when it has no class, such as a login
   * and a key together. The turn still runs, and the host names no Google
   * training recipient for it. Every request is classified from its own
   * resolution, and one of another class or shape is refused, so the class
   * holds for the relay's life.
   */
  billing: BillingMode | null;
  /** Environment variables naming this provider's key; the worker must not inherit them. */
  credentialEnv: readonly string[];
  /** pi's host credential files, masked in the worker wherever the host masks do not already hide them. */
  maskPaths: readonly string[];
  stop(): void;
  /** Wait for any in-flight OAuth credential writeback to finish (bounded, never throws). */
  settle(): Promise<void>;
}

type Shape = "api_key" | "anthropic_oauth" | "codex_oauth";
type CredentialType = "api_key" | "oauth";
/** What marks an Anthropic login token, which pi and Anthropic treat as a login wherever it travels. */
const ANTHROPIC_LOGIN = "sk-ant-oat";
const API_ROUTES: Partial<Record<Api, readonly string[]>> = {
  "anthropic-messages": ["/v1/messages", "/v1/messages/count_tokens"],
  "openai-completions": ["/chat/completions"],
  "openai-responses": ["/responses"],
};
const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const ANTHROPIC_OAUTH_PLACEHOLDER = `sk-ant-oat01-${INFERENCE_PLACEHOLDER}`;
/** A Codex token's shape: pi reads the account from it before dispatch; the relay replaces both. */
const CODEX_PLACEHOLDER =
  [
    '{"alg":"none","typ":"JWT"}',
    JSON.stringify({ [JWT_CLAIM_PATH]: { chatgpt_account_id: INFERENCE_PLACEHOLDER } }),
  ]
    .map((part) => Buffer.from(part).toString("base64").replace(/=+$/, ""))
    .join(".") + `.${INFERENCE_PLACEHOLDER}`;

function refuse(reason: string): never {
  throw new BackendRequestError(`This pi turn cannot run on the host inference relay: ${reason}`);
}
const isCommand = (value: unknown): boolean =>
  typeof value === "string" && value.trimStart().startsWith("!");
type Entry = Record<string, unknown>;
const record = (value: unknown): Entry | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Entry)
    : undefined;
/** The objects pi reads a key, headers or an endpoint from: the provider, its model definitions and its model overrides. */
function credentialSites(provider: Entry | undefined): Entry[] {
  if (!provider) return [];
  const models = Array.isArray(provider.models) ? provider.models.map(record) : [];
  const overrides = Object.values(record(provider.modelOverrides) ?? {}).map(record);
  return [provider, ...models, ...overrides].filter((site): site is Entry => site !== undefined);
}
/** The values pi resolves as configuration values, where a command or a credential can live. */
const credentialValues = (site: Entry): unknown[] => [
  site.apiKey,
  ...Object.values(record(site.headers) ?? {}),
];
/** Fields that carry a credential or select where it goes; the worker never receives them. */
const PROVIDER_DROPPED = ["apiKey", "headers", "baseUrl", "authHeader", "oauth"],
  MODEL_DROPPED = ["headers", "baseUrl"];
const without = (entry: Entry, names: readonly string[]): Entry =>
  Object.fromEntries(Object.entries(entry).filter(([name]) => !names.includes(name)));
export function sanitized(provider: Entry | undefined): Entry {
  if (!provider) return {};
  const result = without(provider, PROVIDER_DROPPED);
  if (Array.isArray(provider.models))
    result.models = provider.models.map((model) =>
      record(model) ? without(model as Entry, MODEL_DROPPED) : model,
    );
  const overrides = record(provider.modelOverrides);
  if (overrides)
    result.modelOverrides = Object.fromEntries(
      Object.entries(overrides).map(([id, entry]) => [
        id,
        record(entry) ? without(entry as Entry, MODEL_DROPPED) : entry,
      ]),
    );
  return result;
}
const ENV_REFERENCE = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/g;
/**
 * Whether a configuration value carries literal secret material. Only pi's
 * own environment references are safe; an escape (`$$`, `$!`) or an invalid
 * reference stays literal in pi, so it counts as literal here. An
 * authorization scheme word alone is not a secret.
 */
export function literalValue(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  if (value.includes("$$") || value.includes("$!")) return true;
  const rest = value.replace(ENV_REFERENCE, "");
  return rest.includes("$") || !/^\s*(?:Bearer|Basic|Token)?\s*$/i.test(rest);
}
/** A configured header name that can carry a credential. */
const CREDENTIAL_HEADER = /auth|key|token|secret|cookie/i;
/**
 * How one resolution holds its credential (#5573): a login only when pi
 * resolved it from a stored login, which pi's resolver tags `OAuth`, as its
 * own `checkAuth` does; anything else is a key.
 */
const resolvedType = (resolution: AuthResult | undefined): CredentialType =>
  resolution?.source === "OAuth" ? "oauth" : "api_key";
/**
 * The billing class of what one request sends (#5573), after header
 * precedence: each header that can carry a credential is a login when it
 * carries the login pi resolved or an Anthropic login token, and a key
 * otherwise. Headers of both classes, or none, have no class (null).
 */
function sentBilling(
  headers: Readonly<Record<string, string>>,
  login: string | undefined,
): BillingMode | null {
  const classes = new Set(
    Object.entries(headers)
      .filter(([name]) => CREDENTIAL_HEADER.test(name))
      .map(([, value]): BillingMode =>
        (login && value.includes(login)) || value.includes(ANTHROPIC_LOGIN)
          ? "subscription"
          : "api",
      ),
  );
  return classes.size === 1 ? [...classes][0]! : null;
}
/** A billing class as a refusal names it. */
const credentialKind = (billing: BillingMode | null): string =>
  billing === "api"
    ? "an API key"
    : billing === "subscription"
      ? "a login"
      : "a login and a key together, or no credential the relay recognises";
/** A literal key, or a literal value in a credential-like header, anywhere a provider's credential can live. */
const literalCredential = (provider: unknown): boolean =>
  credentialSites(record(provider)).some(
    (site) =>
      literalValue(site.apiKey) ||
      Object.entries(record(site.headers) ?? {}).some(
        ([name, value]) => CREDENTIAL_HEADER.test(name) && literalValue(value),
      ),
  );
/**
 * The resolved headers that cannot carry a secret (#5284): a configured header
 * under a name that is not credential-like, sent exactly as its configured
 * literal, with no environment reference or command. The relay keeps these in
 * the model's answer; every other header value, the key's included, stays a
 * secret it scrubs.
 */
export function publicHeaders(
  provider: Entry | undefined,
): (name: string, value: string) => boolean {
  const literal = new Set<string>();
  for (const site of credentialSites(provider)) {
    for (const [name, value] of Object.entries(record(site.headers) ?? {})) {
      if (
        typeof value === "string" &&
        !CREDENTIAL_HEADER.test(name) &&
        !value.includes("$") &&
        !isCommand(value)
      ) {
        literal.add(JSON.stringify([name.toLowerCase(), value]));
      }
    }
  }
  return (name, value) => literal.has(JSON.stringify([name.toLowerCase(), value]));
}
/** Environment variables a `$NAME` or `${NAME}` template reads. */
const templateNames = (value: unknown): string[] =>
  typeof value === "string"
    ? [...value.matchAll(ENV_REFERENCE)].map((match) => match[0].replace(/^\$\{?|\}$/g, ""))
    : [];
const inside = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Exact canonical origin: scheme, host and port, nothing else. */
export function canonicalOrigin(value: string): string {
  const url = new URL(value);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.hostname.includes("*") ||
    value.trim() !== value ||
    !/^https?:\/\/[^/?#\s]+\/?$/i.test(value)
  ) {
    throw new Error("Not an exact origin");
  }
  return url.origin;
}

/**
 * `BRAIN_UI_PI_CREDENTIAL_ORIGINS`: `provider=origin[,origin];...`. The
 * trusted host list of non-first-party origins each provider's credential may
 * reach. A malformed entry refuses every relayed turn rather than guessing.
 */
export function piCredentialOrigins(
  value = readEnvVar("BRAIN_UI_PI_CREDENTIAL_ORIGINS"),
): ReadonlyMap<string, readonly string[]> {
  const origins = new Map<string, string[]>();
  for (const entry of (value ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const at = entry.indexOf("=");
    const provider = entry.slice(0, at).trim();
    if (at < 1 || !/^[a-z0-9][a-z0-9._-]*$/i.test(provider))
      refuse("BRAIN_UI_PI_CREDENTIAL_ORIGINS has an entry without a provider id");
    const list = entry
      .slice(at + 1)
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
    if (!list.length) refuse(`BRAIN_UI_PI_CREDENTIAL_ORIGINS lists no origin for ${provider}`);
    try {
      origins.set(provider, [...(origins.get(provider) ?? []), ...list.map(canonicalOrigin)]);
    } catch {
      refuse(
        `BRAIN_UI_PI_CREDENTIAL_ORIGINS lists something other than an exact origin for ${provider}`,
      );
    }
  }
  return origins;
}

/** The provider's built-in catalog origins: the only implicit recipients. */
function firstPartyOrigins(provider: string): ReadonlySet<string> {
  try {
    return new Set(
      getBuiltinModels(provider as never).map((model) => new URL(model.baseUrl).origin),
    );
  } catch {
    return new Set();
  }
}

/** Same algorithm as pi's Codex transport. */
function codexAccount(token: string): string {
  const parts = token.split(".");
  const account =
    parts.length === 3
      ? (JSON.parse(atob(parts[1]!)) as Record<string, { chatgpt_account_id?: unknown }>)[
          JWT_CLAIM_PATH
        ]?.chatgpt_account_id
      : undefined;
  if (typeof account !== "string" || !account)
    throw new Error("No account in the Codex credential");
  return account;
}

/** The request path the relay must accept, relative to the configured endpoint. */
function routesFor(model: Model<Api>): readonly string[] | undefined {
  if (model.api !== "openai-codex-responses") return API_ROUTES[model.api];
  // pi's resolveCodexUrl: an endpoint may already end in /codex or /codex/responses.
  const base = model.baseUrl.replace(/\/+$/, "");
  return [
    base.endsWith("/codex/responses")
      ? ""
      : base.endsWith("/codex")
        ? "/responses"
        : "/codex/responses",
  ];
}

function shapeOf(model: Model<Api>, type: CredentialType, key: string | undefined): Shape {
  // Copilot derives its endpoint and request shape from its own token.
  if (model.provider === "github-copilot") {
    // Refused below.
  } else if (model.api === "openai-codex-responses") {
    if (type === "oauth" && model.provider === "openai-codex") return "codex_oauth";
  } else if (model.api === "anthropic-messages") {
    // Native Anthropic Messages treats any sk-ant-oat key as a login, whatever the provider.
    if (type === "oauth" ? model.provider === "anthropic" : key?.includes(ANTHROPIC_LOGIN))
      return "anthropic_oauth";
    if (type === "api_key") return "api_key";
  } else if (API_ROUTES[model.api] && type === "api_key") return "api_key";
  return refuse(
    `${model.provider}/${model.id} uses ${type === "oauth" ? "an OAuth login" : "an API key"} on the ${model.api} API, ` +
      "which the relay does not carry. Use an API key on an Anthropic Messages or OpenAI-compatible model, or the openai-codex or anthropic login.",
  );
}

/**
 * Whether an Anthropic Messages request the relay sends with a key's shape
 * carries a login all the same (#5587): one that only a configured header
 * supplies, such as `ANTHROPIC_AUTH_TOKEN`, with no stored login. pi's
 * Anthropic client chooses its request shape from the key it holds, so the
 * worker then holds a login-shaped placeholder and builds the login's request;
 * the relay still sends the header. The shape the relay checks each request
 * against stays the credential's own.
 */
const sendsAnthropicLogin = (
  model: Model<Api>,
  shape: Shape,
  billing: BillingMode | null,
): boolean =>
  model.api === "anthropic-messages" && shape === "api_key" && billing === "subscription";

/**
 * What one resolution sends (#5573): the credential's shape, the headers a
 * request carries after native precedence, and their billing class, from
 * that resolution and the type it was resolved as.
 */
function outgoing(
  model: Model<Api>,
  auth: AuthResult["auth"] | undefined,
  type: CredentialType,
): { shape: Shape; headers: Record<string, string>; billing: BillingMode | null } {
  if (!auth?.apiKey && !auth?.headers) throw new Error("No credential");
  const key = auth.apiKey;
  const shape = shapeOf(model, type, key);
  // Native precedence: configured headers override the key's own header,
  // and a null removes it; Codex sets its bearer and account last.
  const headers: Record<string, string> = {};
  const configured = (into: Record<string, string>) => {
    for (const [name, value] of Object.entries(auth.headers ?? {})) {
      if (typeof value === "string") into[name.toLowerCase()] = value;
      else delete into[name.toLowerCase()];
    }
  };
  if (shape === "codex_oauth") {
    configured(headers);
    if (key) {
      headers.authorization = `Bearer ${key}`;
      headers["chatgpt-account-id"] = codexAccount(key);
    }
  } else {
    if (key && shape === "api_key" && model.api === "anthropic-messages")
      headers["x-api-key"] = key;
    else if (key) headers.authorization = `Bearer ${key}`;
    configured(headers);
  }
  return { shape, headers, billing: sentBilling(headers, type === "oauth" ? key : undefined) };
}

/**
 * pi's own file-locked credential store, limited to the selected provider and
 * refusing a command-sourced key before pi could run it. The check and the
 * read are one locked operation, so no edit can slip a command in between.
 * Neither module is a public export; the backend pins the installed pi version.
 */
async function guardedCredentials(authPath: string, provider: string): Promise<CredentialStore> {
  const core = join(
    dirname(Bun.resolveSync("@earendil-works/pi-coding-agent", import.meta.dir)),
    "core",
  );
  const { AuthStorage } = (await import(join(core, "auth-storage.js"))) as {
    AuthStorage: { create(path: string): CredentialStore };
  };
  const { resolveConfigValue } = (await import(join(core, "resolve-config-value.js"))) as {
    resolveConfigValue(value: string, env?: Record<string, string>): string | undefined;
  };
  const inner = AuthStorage.create(authPath);
  const ownProvider = (id: string) => {
    if (id !== provider) throw new Error("Only the turn's provider is resolved on the host");
  };
  return {
    async read(id, options) {
      if (id !== provider || !existsSync(authPath)) return undefined;
      // Returning nothing leaves the store unchanged and yields the locked credential.
      const credential = await inner.modify(
        id,
        async (current) => {
          if (current?.type === "api_key" && isCommand(current.key))
            refuse("its stored key runs a command, which the host never runs");
          return undefined;
        },
        options,
      );
      return credential?.type === "api_key" && credential.key !== undefined
        ? {
            ...credential,
            key: resolveConfigValue(
              credential.key,
              credential.env as Record<string, string> | undefined,
            ),
          }
        : credential;
    },
    async list(options) {
      return (await inner.list(options)).filter((info) => info.providerId === provider);
    },
    async modify(id, fn, options) {
      ownProvider(id);
      return inner.modify(id, fn, options);
    },
    async delete(id) {
      ownProvider(id);
      throw new Error("A turn never logs out");
    },
  };
}

/**
 * The pi model a relayed turn would use, resolved as the relay resolves it:
 * from a private snapshot of the provider's own `models.json` entry over
 * pi's built-in catalog. No credential is read.
 */
async function relayModel(
  provider: string,
  modelId: string,
  configured: Record<string, unknown> | undefined,
  scratch: string,
  credentials: CredentialStore | undefined,
  signal: AbortSignal | undefined,
): Promise<{ runtime: ModelRuntime; model: Model<Api> | undefined }> {
  writeFileSync(
    join(scratch, "models.json"),
    JSON.stringify({ providers: configured ? { [provider]: configured } : {} }),
    { mode: 0o600 },
  );
  const runtime = await ModelRuntime.create({
    ...(credentials ? { credentials } : { authPath: join(scratch, "auth.json") }),
    modelsPath: join(scratch, "models.json"),
    modelsStorePath: join(scratch, "models-store.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
    ...(signal ? { signal } : {}),
  });
  return { runtime, model: runtime.getModel(provider, modelId) };
}

/**
 * The exact origin a relayed turn on this provider and model would reach
 * (#2695): what turn admission names the recipient from. Undefined when it
 * cannot be resolved, which leaves the turn's provider folders masked.
 */
export async function piRelayOrigin(options: {
  provider: string;
  modelId: string;
  agentDir: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const scratch = mkdtempSync(join(tmpdir(), "brain-pi-origin-"));
  chmodSync(scratch, 0o700);
  try {
    const modelsPath = join(options.agentDir, "models.json");
    const models = existsSync(modelsPath)
      ? (JSON.parse(readFileSync(modelsPath, "utf8")) as {
          providers?: Record<string, Record<string, unknown>>;
        })
      : {};
    const { model } = await relayModel(
      options.provider,
      options.modelId,
      models.providers?.[options.provider],
      scratch,
      undefined,
      options.signal,
    );
    return model ? new URL(model.baseUrl).origin : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function preparePiHostInference(options: {
  provider: string;
  modelId: string;
  agentDir: string;
  brainPath: string;
  /** The origin turn admission proved the recipient from (#2695); any other endpoint refuses before a credential is read. */
  recipientOrigin?: string;
  /**
   * The credential class the recipient was named with (#5550), null for a credential with no class (#5573);
   * a credential of another class refuses before the relay starts.
   */
  recipientBilling?: BillingMode | null;
  /** The turn proxy's private directory; the relay socket is linked into it. */
  egress: { dir: string } & NonNullable<Parameters<typeof startInferenceRelay>[0]["egress"]>;
  environment: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  received?: Parameters<typeof startInferenceRelay>[0]["received"];
}): Promise<PiHostInference> {
  const { provider, agentDir } = options;
  const brain = realpathSync(options.brainPath);
  const authPath = join(agentDir, "auth.json"),
    modelsPath = join(agentDir, "models.json");
  // The host reads and refreshes this file; the brain must not be able to supply it.
  if (existsSync(authPath) && inside(brain, realpathSync(authPath)))
    refuse("pi's auth.json is linked into the brain; keep it outside");
  let models: { providers?: Record<string, Record<string, unknown>> } = {};
  try {
    if (existsSync(modelsPath)) models = JSON.parse(readFileSync(modelsPath, "utf8"));
  } catch {
    refuse("pi's models.json is not valid JSON");
  }
  const configured = models.providers?.[provider];
  // Anywhere in the provider's entry: its key, headers, models and model overrides.
  if (credentialSites(configured).flatMap(credentialValues).some(isCommand)) {
    refuse(
      `pi's models.json runs a command for ${provider}, which the host never runs. Use a literal, an environment variable or a stored key`,
    );
  }
  if (configured?.oauth !== undefined)
    refuse(
      `pi's models.json gives ${provider} its own login implementation, which the relay does not carry`,
    );
  const modelsInBrain = existsSync(modelsPath) && inside(brain, realpathSync(modelsPath));
  // The whole file is the worker's to read, so every provider's entry counts.
  if (modelsInBrain && Object.values(models.providers ?? {}).some(literalCredential)) {
    refuse(
      "pi's models.json is linked into the brain and holds a credential; reference it as $NAME or store it with pi instead",
    );
  }
  const authorized = new Set([
    ...firstPartyOrigins(provider),
    ...(piCredentialOrigins().get(provider) ?? []),
  ]);

  // A private snapshot: only this provider, so the host runtime can never
  // reach another provider's command, and no edit during the turn reroutes it.
  const scratch = mkdtempSync(join(tmpdir(), "brain-pi-host-"));
  chmodSync(scratch, 0o700);
  let relay: InferenceRelay | undefined;
  let hostRuntime: ModelRuntime | undefined;
  const link = join(options.egress.dir, "inference.sock");
  try {
    const { runtime, model } = await relayModel(
      provider,
      options.modelId,
      configured,
      scratch,
      await guardedCredentials(authPath, provider),
      options.signal,
    );
    hostRuntime = runtime;
    if (!model) refuse(`${provider}/${options.modelId} is not a configured pi model`);
    const routes = routesFor(model);
    if (!routes)
      refuse(`${provider}/${model.id} uses the ${model.api} API, which the relay does not carry`);
    const endpoint = new URL(model.baseUrl);
    // Refused before any credential is read: the configured route must be authorized.
    if (!authorized.has(endpoint.origin)) {
      refuse(
        `${endpoint.origin} may not receive ${provider}'s credential; list it as ${provider}=${endpoint.origin} in BRAIN_UI_PI_CREDENTIAL_ORIGINS`,
      );
    }
    // Provider folders were admitted for the recipient at one origin (#2695).
    if (options.recipientOrigin !== undefined && endpoint.origin !== options.recipientOrigin) {
      refuse(
        `${provider}/${model.id} now reaches ${endpoint.origin}, not ${options.recipientOrigin}, the recipient this turn's provider folders were admitted for; retry the turn`,
      );
    }
    const stored = readStoredCredential(provider, authPath) as
      | { type?: string; key?: unknown }
      | undefined;
    if (stored?.type === "api_key" && isCommand(stored.key))
      refuse(`pi's stored key for ${provider} runs a command, which the host never runs`);
    const check = await runtime.checkAuth(
      provider,
      options.signal ? { signal: options.signal } : undefined,
    );
    if (!check) refuse(`pi has no credential for ${provider}`);
    const resolution = await runtime.getAuth(
      model,
      options.signal ? { signal: options.signal } : {},
    );
    // What the first request would send, classified as every later one is (#5573): never a type observed apart from it.
    const type = resolvedType(resolution);
    let first: ReturnType<typeof outgoing>;
    try {
      first = outgoing(model, resolution?.auth, type);
    } catch (error) {
      if (error instanceof BackendRequestError) throw error;
      refuse(`pi has no credential it can send for ${provider}`);
    }
    // A credential with no class (#5573) is no reason to refuse the turn: the relay reports none, and the host
    // then names no Google training recipient for it. A request of another class is still refused below.
    const { shape, billing } = first;
    if (options.recipientBilling !== undefined && billing !== options.recipientBilling) {
      refuse(
        `${provider}'s credential is now ${credentialKind(billing)}, not the ${options.recipientBilling ?? "unclassified"} credential this turn's model provider was named with; retry the turn`,
      );
    }
    const basePath = endpoint.pathname.replace(/\/+$/, "");
    relay = startInferenceRelay({
      upstream: model.baseUrl,
      routes,
      egress: options.egress,
      received: options.received,
      publicHeader: publicHeaders(configured),
      ...(options.recipientOrigin !== undefined
        ? { recipientOrigin: options.recipientOrigin }
        : {}),
      credentials: async (signal, target) => {
        const resolved = await runtime.getAuth(model, { signal });
        const auth = resolved?.auth;
        // Native precedence: an auth-supplied endpoint wins, and the matrix has none.
        if (
          auth?.baseUrl &&
          new URL(auth.baseUrl).href.replace(/\/+$/, "") !==
            new URL(model.baseUrl).href.replace(/\/+$/, "")
        ) {
          throw new Error("The credential selects another endpoint");
        }
        if (!authorized.has(target.origin)) throw new Error("Unauthorized recipient");
        // Each request is classified from its own resolution, after header precedence (#5573): a credential
        // that changed shape, or that would send another class than the turn reported, is refused here.
        const sent = outgoing(model, auth, resolvedType(resolved));
        if (sent.shape !== shape) throw new Error("The credential changed shape during the turn");
        if (sent.billing !== billing)
          throw new Error("The credential would send another billing class than the turn reported");
        return sent.headers;
      },
    });
    linkSync(relay.socketPath, link);
    const placeholder =
      shape === "codex_oauth"
        ? CODEX_PLACEHOLDER
        : shape === "anthropic_oauth" || sendsAnthropicLogin(model, shape, billing)
          ? ANTHROPIC_OAUTH_PLACEHOLDER
          : INFERENCE_PLACEHOLDER;
    const credential =
      type === "oauth"
        ? // Far from expiry, so the worker never tries to refresh a placeholder.
          {
            type: "oauth",
            access: placeholder,
            refresh: INFERENCE_PLACEHOLDER,
            expires: Date.now() + 365 * 86_400_000,
          }
        : { type: "api_key", key: placeholder };
    // The worker keeps native model settings but no key, headers, endpoints or
    // login implementation, at any depth (models and model overrides included).
    const providerConfig = sanitized(configured);
    const stoppable = relay;
    // Every variable that names or feeds this provider's credential stays on
    // the host, and so does any agent-only inference key. Keys the brain
    // CLI's own providers read stay until those are relayed (#1673).
    const credentialEnv = new Set([
      ...(findEnvKeys(provider, options.environment as Record<string, string>) ?? []),
      ...credentialSites(configured).flatMap(credentialValues).flatMap(templateNames),
      ...templateNames(stored?.key),
      // An operator who admits one of these to tools explicitly keeps it.
      ...AGENT_INFERENCE_CREDENTIAL_ENV.filter(
        (name) => !operatorAdmittedEnvNames().includes(name),
      ),
    ]);
    return {
      origin: endpoint.origin,
      billing,
      worker: {
        provider,
        basePath,
        socket: `${WORKER_EGRESS_DIR}/inference.sock`,
        credential,
        providerConfig,
        ...(shape === "codex_oauth" ? { transport: "sse" as const } : {}),
      },
      credentialEnv: [...credentialEnv],
      // A models.json linked into the brain stays visible: the brain is the worker's to read.
      maskPaths: [authPath, modelsPath]
        .filter((path) => existsSync(path))
        .map((path) => realpathSync(path))
        .filter((path) => !inside(brain, path)),
      stop() {
        cleanup(link, stoppable, scratch);
        void settleCredentialWrites(runtime);
      },
      settle() {
        return settleCredentialWrites(runtime);
      },
    };
  } catch (error) {
    await settleCredentialWrites(hostRuntime);
    cleanup(link, relay, scratch);
    throw error;
  }
}

/**
 * A relayed turn's admitted model, lent to the host web executor (#3688) for
 * subscription and current-model search. Each `open` starts this relay for
 * exactly that model into the executor's egress route, with every check a
 * turn's relay makes: the same credential store, refresh on the host, the
 * same authorized origins and the same admitted recipient. It is always
 * bound to what the turn's own relay reported (#5550): the same origin and
 * the same credential class, or that web-model call refuses before anything
 * is sent, whatever the provider folders. The executor is told the
 * credential's kind and where the relay is, never the credential.
 */
export function piWebModelAccess(options: {
  provider: string;
  modelId: string;
  agentDir: string;
  brainPath: string;
  /** The turn's own relay, from the configuration snapshot it started with: the recipient the host named. */
  primary: Pick<PiHostInference, "origin" | "billing">;
  environment: Readonly<Record<string, string | undefined>>;
}): import("@schlessera/brain-ui-sdk/tool-contracts").WebModelAccess {
  const { primary, ...relayed } = options;
  return {
    provider: options.provider,
    model: options.modelId,
    async open(egress, signal) {
      // The executor host passes its egress proxy's own operation, which the relay expects.
      const route = egress as Parameters<typeof preparePiHostInference>[0]["egress"];
      const prepared = await preparePiHostInference({
        ...relayed,
        recipientOrigin: primary.origin,
        recipientBilling: primary.billing,
        egress: route,
        ...(signal ? { signal } : {}),
      });
      const { worker } = prepared;
      return {
        grant: {
          provider: worker.provider,
          model: options.modelId,
          credential: worker.credential.type === "oauth" ? "oauth" : "api_key",
          basePath: worker.basePath,
          socket: worker.socket,
        },
        stop: () => prepared.stop(),
      };
    },
  };
}

const CREDENTIAL_SETTLE_TIMEOUT_MS = 5_000;

/**
 * Drain any in-flight OAuth credential writeback (pi-coding-agent 1.8.0's
 * `ModelRuntime.settleCredentialWrites`) without ever hanging or throwing past
 * the remaining relay cleanup steps.
 */
async function settleCredentialWrites(runtime: ModelRuntime | undefined): Promise<void> {
  if (!runtime || typeof runtime.settleCredentialWrites !== "function") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      runtime.settleCredentialWrites(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CREDENTIAL_SETTLE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    // Best-effort settlement: never mask the primary turn error or block cleanup.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Every step runs even when an earlier one fails; the first failure is rethrown. */
function cleanup(link: string, relay: InferenceRelay | undefined, scratch: string): void {
  const failures: unknown[] = [];
  for (const step of [
    () => rmSync(link, { force: true }),
    () => relay?.stop(),
    () => rmSync(scratch, { recursive: true, force: true }),
  ]) {
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
}
