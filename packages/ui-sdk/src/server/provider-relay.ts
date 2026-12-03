import { chargeReceivedBytes, relayAllowance } from "./egress-accounting.js";
import {
  readRelayResponse,
  readRelayRequestHead,
  relayHeaderBytes,
  RelayResponseRefused,
  RelayResponseTooLarge,
  RELAY_REQUEST_STRIPPED,
  RELAY_RESPONSE_STRIPPED,
} from "./relay-response.js";
/**
 * The metered host relay for the `brain` CLI's paid providers (#1673).
 *
 * A governed or strict turn worker, and a relayed maintenance worker, holds no
 * provider key. A built-in Gemini, Anthropic or OpenAI image provider, or the
 * `jev` reranker (#3792), in it sends its native request to this Unix socket
 * instead, naming its request
 * family, the key variable and the origin it would have called
 * (`@schlessera/brain-common/internal/provider-relay`). The relay:
 *
 * - forwards only fixed first-party POST routes, never a redirect, plus the
 *   Gemini Files lifecycle a video needs (#2738): an upload start, the bytes to
 *   an upload URL the host validated and registered, and a poll or delete of a
 *   handle this relay's own uploads created. A worker-chosen upload URL or a
 *   foreign handle is refused, and the files a turn leaves behind are deleted
 *   when its relay stops;
 * - releases a host key only to a recipient it authorizes: the key's own
 *   first-party origin, or an exact origin the operator lists for that key in
 *   `BRAIN_UI_CLI_PROVIDER_ORIGINS`. A worker-chosen origin, key name, model or
 *   header never selects anything else;
 * - strips every credential the worker sent and adds the host's;
 * - refuses each request once a budget scope is blocked, with
 *   `budget_exceeded`, before any byte leaves the host;
 * - reports one receipt per dispatched attempt with the raw usage the provider
 *   reported, read before any SDK converts the response. Missing usage stays
 *   unknown.
 *
 * Nothing is reserved in advance: requests already in flight when a scope
 * becomes blocked complete and are counted, so a budget can be overshot by
 * those requests (docs/decisions/governed-writable-workers.md, "Cost and
 * budgets").
 */
import { rmSync } from "node:fs";
import { createPrivateSocketDirectory, securePrivateSocket } from "./private-socket-dir.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_RELAY_FAMILY_HEADER,
  PROVIDER_RELAY_KEY_HEADER,
  PROVIDER_RELAY_ORIGIN_HEADER,
  type ProviderRelayFamily,
} from "@schlessera/brain-common/internal/provider-relay";
import { workerIdentityHelper } from "./worker-identity.js";
import {
  captureEgressFailure,
  egressChargeRefusal,
  type EgressChargeFailure,
  WORKER_EGRESS_DIR,
  type EgressRefusal,
  type startEgressProxy,
} from "./egress-proxy.js";
import { hostProviderCredential } from "../config/env.js";

/** The relay's socket name inside the turn's egress directory. */
export const PROVIDER_RELAY_SOCKET_NAME = "providers.sock";
/**
 * Beside it, the server writes the names (never values) of the operator-listed
 * custom keys it holds, one per line, so the launcher can name them withheld.
 */
export const PROVIDER_RELAY_KEYS_NAME = "providers.keys";
/** Where a governed or strict turn worker reaches the relay. */
export const WORKER_PROVIDER_RELAY_SOCKET = `${WORKER_EGRESS_DIR}/${PROVIDER_RELAY_SOCKET_NAME}`;
/** A request body larger than this is refused before anything is forwarded. */
export const MAX_PROVIDER_REQUEST_BYTES = 32 * 1024 * 1024;
/** Response bytes kept to read usage from; a larger response is forwarded with usage unknown. */
const MAX_USAGE_CAPTURE_BYTES = 64 * 1024 * 1024;
/** Requests one relay serves at once, and the request bytes it holds across them: host memory a worker cannot grow. */
export const MAX_PROVIDER_CONCURRENT_REQUESTS = 8;
export const MAX_PROVIDER_BUFFERED_BYTES = 64 * 1024 * 1024;
/** A request body must arrive within this; only the provider's own answer may take longer. */
export const PROVIDER_REQUEST_UPLOAD_MS = 120_000;
/** How long `stop()` waits for in-flight attempts to settle and report. */
const STOP_SETTLE_MS = 5_000;
/** A Files lifecycle answer is small JSON; a larger one is refused rather than held. */
const MAX_FILES_RESPONSE_BYTES = 1024 * 1024;
/** A turn's leftover files are deleted with this fresh deadline when its relay stops. */
const FILES_CLEANUP_MS = 10_000;

/** Each built-in's key variable, the only origin that key goes to by default, and where the key is placed. */
export const FIRST_PARTY_PROVIDER_RECIPIENTS: Readonly<
  Record<ProviderRelayFamily, { key: string; origin: string }>
> = Object.freeze({
  gemini: { key: "GEMINI_API_KEY", origin: "https://generativelanguage.googleapis.com" },
  anthropic: { key: "ANTHROPIC_API_KEY", origin: "https://api.anthropic.com" },
  openai: { key: "OPENAI_API_KEY", origin: "https://api.openai.com" },
  // TypeSafe's System One API, which the `jev` reranker calls (#3792).
  typesafe: { key: "TYPESAFE_API_KEY", origin: "https://api.typesafe.ai" },
});
const PLACEMENT: Readonly<Record<ProviderRelayFamily, (key: string) => Record<string, string>>> = {
  gemini: (key) => ({ "x-goog-api-key": key }),
  anthropic: (key) => ({ "x-api-key": key }),
  openai: (key) => ({ authorization: `Bearer ${key}` }),
  typesafe: (key) => ({ authorization: `Bearer ${key}` }),
};

/**
 * `files`: a Gemini Files lifecycle request (upload, poll, delete), which the Files API does not charge for.
 * `extraction_judge`: the host's own Jev question about a tainted session's outgoing call (#4089). No worker
 * request has it; the host meters that call beside the relayed ones, never through this relay's routes.
 */
export type ProviderOperation =
  | "embeddings"
  | "completions"
  | "image"
  | "files"
  | "reranking"
  | "extraction_judge";
/** The fixed routes of each family: the request the first-party CLI provider sends, and nothing else. */
const ROUTES: Readonly<
  Record<ProviderRelayFamily, readonly { path: RegExp; operation: ProviderOperation }[]>
> = {
  gemini: [
    {
      path: /^\/v1beta\/models\/([A-Za-z0-9._-]{1,128}):(?:embedContent|batchEmbedContents)$/,
      operation: "embeddings",
    },
    {
      path: /^\/v1beta\/models\/([A-Za-z0-9._-]{1,128}):generateContent$/,
      operation: "completions",
    },
    { path: /^\/v1beta\/interactions$/, operation: "image" },
  ],
  anthropic: [{ path: /^\/v1\/messages$/, operation: "completions" }],
  openai: [{ path: /^\/v1\/images\/(?:generations|edits)$/, operation: "image" }],
  // The one request the `jev` reranker sends: a Choice question over the candidates (#3792).
  typesafe: [{ path: /^\/v1\/systemone$/, operation: "reranking" }],
};

/** A step of the Gemini Files lifecycle (#2738). */
type FilesStep =
  | { step: "start" }
  | { step: "upload"; token: string }
  | { step: "poll" | "delete"; name: string };
const FILE_HANDLE = /^\/v1beta\/(files\/[a-z0-9-]{1,64})$/;
const UPLOAD_PATH = "/upload/v1beta/files";
/** The upload URL the relay hands the worker names a registration, never the provider's own URL. */
const UPLOAD_TOKEN =
  /^\?brain_upload=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * The Files step a request is, or undefined. Exactly the requests the Gemini
 * SDK's `files.upload`, `files.get` and `files.delete` send: a resumable
 * upload start, its byte upload, and a GET or DELETE of one named handle.
 */
function filesStep(
  method: string,
  path: string,
  search: string,
  headers: Headers,
): FilesStep | undefined {
  const command = headers.get("x-goog-upload-command")?.trim().toLowerCase();
  if (method === "POST" && path === UPLOAD_PATH) {
    if (
      !search &&
      command === "start" &&
      headers.get("x-goog-upload-protocol")?.trim().toLowerCase() === "resumable"
    )
      return { step: "start" };
    const token = UPLOAD_TOKEN.exec(search)?.[1];
    if (token && (command === "upload" || command === "upload, finalize"))
      return { step: "upload", token };
    return undefined;
  }
  const name = search ? undefined : FILE_HANDLE.exec(path)?.[1];
  if (name && (method === "GET" || method === "DELETE"))
    return { step: method === "GET" ? "poll" : "delete", name };
  return undefined;
}

/**
 * The Files handle a `fileUri` names, or undefined for anything that is not
 * one (a public video URL). A Files path this relay does not recognise is
 * returned whole, so it can never match an owned handle.
 */
function fileHandleOf(uri: string): string | undefined {
  let path: string;
  try {
    path = new URL(uri).pathname;
  } catch {
    return uri.startsWith("files/") ? uri : undefined;
  }
  return /\/files\//.test(path) ? (FILE_HANDLE.exec(path)?.[1] ?? uri) : undefined;
}

/** Every Files handle a Gemini request body names in a `fileData` part, or null when the body is not JSON. */
function namedFileHandles(body: Uint8Array): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  const found: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (!value || typeof value !== "object" || depth > 64) return;
    for (const [name, item] of Object.entries(value)) {
      const handle =
        (name === "fileUri" || name === "file_uri") && typeof item === "string"
          ? fileHandleOf(item)
          : undefined;
      if (handle !== undefined) found.push(handle);
      else visit(item, depth + 1);
    }
  };
  visit(parsed, 0);
  return found;
}

/** Provider-reported units, as reported. Absent classes were not reported. */
export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Input tokens by modality (`TEXT`, `IMAGE`, `DOCUMENT`, ...), when the provider splits them. */
  inputByModality?: Record<string, number>;
}

/** One physical attempt the relay dispatched. Never carries prompts, media, credentials or response content. */
export interface ProviderRelayReceipt {
  /** Host-generated; one per upstream attempt, so a retry is a second receipt. */
  attemptId: string;
  family: ProviderRelayFamily;
  operation: ProviderOperation;
  /** The authorized recipient. */
  origin: string;
  /** The key variable released. A name, never a value. */
  key: string;
  /** The requested model, when the request names one. An observation, never authority. */
  model: string | null;
  /**
   * `dispatched` is reported just before the upstream request is sent, so an
   * attempt a crash interrupts stays recorded as unknown spend; its settled
   * outcome follows under the same `attemptId`.
   */
  outcome: "dispatched" | "completed" | "failed" | "cancelled";
  status: number;
  /** Null when the provider reported no usable usage: unknown spend, not zero. */
  usage: ProviderUsage | null;
  /** Whether the request carried inline media, for pricing by modality when the provider does not split it. */
  inlineMedia: boolean;
}

/** A request refused before anything was sent upstream. */
export interface ProviderRelayRefusal {
  family: string | null;
  path: string;
  status: number;
  reason:
    | "method_not_allowed"
    | "unknown_family"
    | "route_not_allowed"
    | "recipient_not_authorized"
    | "credential_unavailable"
    | "budget_exceeded"
    | "egress_refused"
    | "request_too_large"
    | "cancelled"
    | "upstream_unreachable"
    | "upstream_redirected"
    | "streaming_not_relayed"
    | "relay_busy"
    | "upload_timeout"
    /** A Files upload to a URL this relay did not register (#2738). */
    | "upload_not_registered"
    /** A Files poll, delete or generation naming a handle this relay's uploads did not create (#2738). */
    | "file_not_owned"
    /** The provider named an upload URL off the authorized origin or upload path; nothing was registered (#2738). */
    | "upload_url_rejected"
    /** A Files lifecycle response exceeded the relay's response byte limit (#5136). */
    | "response_too_large";
}

type ProviderAdmission =
  | { allowed: true }
  | { allowed: false; message: string; cause?: "egress_unavailable" | "safety_changed" };

export interface ProviderRelayOptions {
  /** Exact recipients the operator added: key variable → origins (`BRAIN_UI_CLI_PROVIDER_ORIGINS`). */
  origins?: ReadonlyMap<string, readonly string[]>;
  /** Host credential lookup by name. Default: the server's own environment. */
  credential?(name: string): string | undefined;
  /** The concrete turn proxy: share its destination admission, byte ceiling and connection records. */
  egress?: Pick<Awaited<ReturnType<typeof startEgressProxy>>, "relayed"> &
    Partial<Pick<Awaited<ReturnType<typeof startEgressProxy>>, "remainingBytes">>;
  /**
   * Called before dispatch. Host recording refusals keep their egress cause.
   */
  admit?(): ProviderAdmission | Promise<ProviderAdmission>;
  /** One receipt per dispatched attempt. A throw is reported through `failed`, never to the worker. */
  observe?(receipt: ProviderRelayReceipt): void;
  preparing?(attempt: Omit<ProviderRelayReceipt, "outcome">): void;
  refused?(refusal: ProviderRelayRefusal): void;
}

export interface ProviderRelay {
  /** Host directory holding the socket. */
  dir: string;
  socketPath: string;
  /**
   * Closes the socket, cancels what is in flight and resolves once every
   * dispatched attempt has reported (or after a short bound), so a turn's
   * accounting is complete before its budgets close.
   */
  stop(): Promise<void>;
}

/** The operator-listed custom keys (not a built-in's own) the server holds, by name. */
export function heldCustomProviderKeys(origins?: ReadonlyMap<string, readonly string[]>): string[] {
  const builtIn = new Set(
    Object.values(FIRST_PARTY_PROVIDER_RECIPIENTS).map((recipient) => recipient.key),
  );
  return [...(origins?.keys() ?? [])]
    .filter((name) => !builtIn.has(name) && Boolean(hostProviderCredential(name)))
    .sort();
}
/** Every key variable the relay may release: the built-ins' own and those the operator lists. */
export function relayedProviderKeys(origins?: ReadonlyMap<string, readonly string[]>): string[] {
  return [
    ...new Set([
      ...Object.values(FIRST_PARTY_PROVIDER_RECIPIENTS).map((recipient) => recipient.key),
      ...(origins?.keys() ?? []),
    ]),
  ].sort();
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** An exact `https:` origin, or an `http:` loopback origin for a local endpoint. */
export function isExactProviderOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
    );
  } catch {
    return false;
  }
}

/**
 * `BRAIN_UI_CLI_PROVIDER_ORIGINS`: `KEY=origin[,origin];...`, each origin exact.
 * Unset or empty: only the built-in first-party recipients. Throws on anything
 * malformed, naming the entry but never a value from the environment.
 */
export function parseCliProviderOrigins(
  value: string | undefined,
): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>();
  for (const entry of (value ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const separator = entry.indexOf("=");
    const key = entry.slice(0, separator).trim();
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
      throw new Error(
        "BRAIN_UI_CLI_PROVIDER_ORIGINS entries are KEY=origin[,origin], separated by semicolons",
      );
    }
    const origins = entry
      .slice(separator + 1)
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
    if (!origins.length)
      throw new Error(`BRAIN_UI_CLI_PROVIDER_ORIGINS lists no origin for ${key}`);
    for (const origin of origins) {
      if (!isExactProviderOrigin(origin)) {
        throw new Error(
          `BRAIN_UI_CLI_PROVIDER_ORIGINS lists something other than an exact https origin (or http loopback origin) for ${key}`,
        );
      }
    }
    result.set(key, [...new Set([...(result.get(key) ?? []), ...origins])]);
  }
  return result;
}

/** The relays' shared strip list plus this relay's own routing headers, which name the key and recipient. */
const PROVIDER_REQUEST_STRIPPED: ReadonlySet<string> = new Set([
  ...RELAY_REQUEST_STRIPPED,
  PROVIDER_RELAY_FAMILY_HEADER,
  PROVIDER_RELAY_KEY_HEADER,
  PROVIDER_RELAY_ORIGIN_HEADER,
]);

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function defined(usage: ProviderUsage): ProviderUsage | null {
  const entries = Object.entries(usage).filter(([, value]) => value !== undefined);
  return entries.length ? (Object.fromEntries(entries) as ProviderUsage) : null;
}
function modalities(details: unknown): Record<string, number> | undefined {
  if (!Array.isArray(details)) return undefined;
  const result: Record<string, number> = {};
  for (const item of details) {
    const modality = (item as { modality?: unknown })?.modality;
    const tokens = count((item as { tokenCount?: unknown })?.tokenCount);
    if (typeof modality !== "string" || !/^[A-Z_]{1,32}$/.test(modality) || tokens === undefined)
      return undefined;
    result[modality] = (result[modality] ?? 0) + tokens;
  }
  return Object.keys(result).length ? result : undefined;
}

/** Raw usage from a provider's JSON response body, or null: never estimated from bytes or vectors. */
export function providerUsage(
  family: ProviderRelayFamily,
  operation: ProviderOperation,
  body: unknown,
): ProviderUsage | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (family === "gemini" && operation !== "image") {
    const meta = record.usageMetadata as Record<string, unknown> | undefined;
    if (!meta || typeof meta !== "object") return null;
    const prompt = count(meta.promptTokenCount);
    const cached = count(meta.cachedContentTokenCount);
    const candidates = count(meta.candidatesTokenCount);
    const thoughts = count(meta.thoughtsTokenCount);
    const output =
      candidates === undefined && thoughts === undefined
        ? undefined
        : (candidates ?? 0) + (thoughts ?? 0);
    return defined({
      ...(prompt !== undefined ? { inputTokens: Math.max(0, prompt - (cached ?? 0)) } : {}),
      ...(cached ? { cacheReadTokens: cached } : {}),
      ...(output !== undefined ? { outputTokens: output } : {}),
      ...(prompt !== undefined && modalities(meta.promptTokenDetails ?? meta.promptTokensDetails)
        ? { inputByModality: modalities(meta.promptTokenDetails ?? meta.promptTokensDetails)! }
        : {}),
    });
  }
  const usage = record.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;
  if (family === "anthropic") {
    return defined({
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      cacheReadTokens: count(usage.cache_read_input_tokens),
      cacheCreationTokens: count(usage.cache_creation_input_tokens),
    });
  }
  return defined({
    inputTokens: count(usage.input_tokens ?? usage.total_input_tokens),
    outputTokens: count(usage.output_tokens ?? usage.total_output_tokens),
  });
}

export function startProviderRelay(options: ProviderRelayOptions = {}): ProviderRelay {
  const credential = options.credential ?? hostProviderCredential;
  const authorized = (family: ProviderRelayFamily, key: string, origin: string): boolean => {
    const own = FIRST_PARTY_PROVIDER_RECIPIENTS[family];
    return (
      (own.key === key && own.origin === origin) ||
      (options.origins?.get(key) ?? []).includes(origin)
    );
  };
  // Private to this server user; a worker sees only the bound socket.
  const separateIdentity = Boolean(workerIdentityHelper());
  const dir = createPrivateSocketDirectory(join(tmpdir(), "brain-providers-"), separateIdentity);
  const socketPath = join(dir, "relay.sock");
  let server: ReturnType<typeof Bun.serve>;
  let active = 0,
    buffered = 0;
  const idle = new Set<() => void>();
  // Private to this relay, so to its turn (#2738): the upload URLs the provider
  // issued, by the token the worker holds instead, and the Files handles this
  // relay's own uploads created, by key variable and name.
  const uploads = new Map<string, { key: string; origin: string; url: URL }>();
  const owned = new Map<string, { key: string; origin: string; name: string }>();
  const ownedId = (key: string, name: string): string => `${key}\n${name}`;
  const owns = (key: string, origin: string, name: string): boolean =>
    owned.get(ownedId(key, name))?.origin === origin;
  const leave = () => {
    active--;
    if (active === 0) for (const wake of idle) wake();
  };
  try {
    server = Bun.serve({
      unix: socketPath,
      // Image generation can take minutes, and a started response may pause
      // for longer than Bun's 10s default; the request body has its own
      // deadline below. Bun 1.4 does not honour a per-request
      // `timeout(request, 0)` once the response streams, so disable it here.
      // bun-types declares idleTimeout only for hostname servers; the runtime
      // honours it on a Unix socket too (#3441 regression tests prove it).
      ...({ idleTimeout: 0 } as object),
      async fetch(request) {
        if (active >= MAX_PROVIDER_CONCURRENT_REQUESTS) {
          try {
            options.refused?.({
              family: null,
              path: new URL(request.url).pathname,
              status: 503,
              reason: "relay_busy",
            });
          } catch {
            /* Diagnostics only. */
          }
          return Response.json(
            {
              type: "error",
              error: { type: "brain_provider_refused", message: "Provider relay busy" },
            },
            { status: 503 },
          );
        }
        active++;
        let held = 0,
          left = false;
        const done = () => {
          if (left) return;
          left = true;
          buffered -= held;
          held = 0;
          leave();
        };
        try {
          const response = await handle(
            request,
            (bytes) => {
              if (buffered + bytes > MAX_PROVIDER_BUFFERED_BYTES) return false;
              buffered += bytes;
              held += bytes;
              return true;
            },
            () => {
              buffered -= held;
              held = 0;
            },
            done,
          );
          return response;
        } catch (error) {
          done();
          throw error;
        }
      },
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  /**
   * One request. `reserve` holds request bytes against the relay's aggregate
   * cap and `free` releases them once the upstream has the body; `done` runs
   * exactly once, when the attempt has reported or was refused.
   */
  async function handle(
    request: Request,
    reserve: (bytes: number) => boolean,
    free: () => void,
    done: () => void,
  ): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const familyName = request.headers.get(PROVIDER_RELAY_FAMILY_HEADER);
    /**
     * `error.reason` names the cause (#3431): the turn proxy's for an egress
     * refusal, so the worker's tool can say why; the relay's own otherwise.
     */
    const refuse = (
      status: number,
      reason: ProviderRelayRefusal["reason"],
      message: string,
      egress?: EgressRefusal,
    ): Response => {
      done();
      try {
        options.refused?.({
          family: familyName && familyName in ROUTES ? familyName : null,
          path,
          status,
          reason,
        });
      } catch {
        /* Diagnostics never answer for the relay. */
      }
      return Response.json(
        {
          type: "error",
          error: {
            type: reason === "budget_exceeded" ? "budget_exceeded" : "brain_provider_refused",
            message: egress?.message ?? message,
            reason: egress?.cause ?? reason,
          },
        },
        { status },
      );
    };
    if (!["POST", "GET", "DELETE"].includes(request.method))
      return refuse(405, "method_not_allowed", "Only provider requests are relayed");
    if (!familyName || !Object.hasOwn(ROUTES, familyName))
      return refuse(403, "unknown_family", "Not a relayed provider");
    const family = familyName as ProviderRelayFamily;
    // A GET or DELETE is relayed only as a step of the Files lifecycle, never as a general route.
    const files =
      family === "gemini"
        ? filesStep(request.method, path, url.search, request.headers)
        : undefined;
    if (request.method !== "POST" && !files)
      return refuse(405, "method_not_allowed", "Only provider requests are relayed");
    const route: { operation: ProviderOperation } | undefined = files
      ? { operation: "files" }
      : url.search
        ? undefined
        : ROUTES[family].find((candidate) => candidate.path.test(path));
    if (!route)
      return refuse(403, "route_not_allowed", "This path is not a relayed provider route");
    const key =
      request.headers.get(PROVIDER_RELAY_KEY_HEADER) ?? FIRST_PARTY_PROVIDER_RECIPIENTS[family].key;
    const origin =
      request.headers.get(PROVIDER_RELAY_ORIGIN_HEADER) ??
      FIRST_PARTY_PROVIDER_RECIPIENTS[family].origin;
    if (!isExactProviderOrigin(origin) || !authorized(family, key, origin)) {
      return refuse(
        403,
        "recipient_not_authorized",
        `${origin} may not receive ${key}; list it as ${key}=${origin} in BRAIN_UI_CLI_PROVIDER_ORIGINS`,
      );
    }
    // Header placement trims surrounding whitespace: redact and send the same value.
    const secret = credential(key)?.trim();
    if (!secret || /[\r\n]/.test(secret))
      return refuse(403, "credential_unavailable", `The host has no ${key} to relay`);
    let target = new URL(path, origin);
    // The bytes go only where the provider said, for the upload this relay
    // registered under the same key and origin; a handle only to its creator.
    if (files?.step === "upload") {
      const registered = uploads.get(files.token);
      if (!registered || registered.key !== key || registered.origin !== origin) {
        return refuse(
          403,
          "upload_not_registered",
          "This upload URL was not issued by the provider relay",
        );
      }
      target = new URL(registered.url);
    }
    if ((files?.step === "poll" || files?.step === "delete") && !owns(key, origin, files.name)) {
      return refuse(
        403,
        "file_not_owned",
        "This file was not uploaded through this provider relay",
      );
    }
    // Polling is free and deletion is cleanup: neither waits on a budget.
    const budgeted = files?.step !== "poll" && files?.step !== "delete";
    const admissionRefused = (decision: Extract<ProviderAdmission, { allowed: false }>) =>
      decision.cause
        ? refuse(
            decision.cause === "egress_unavailable" ? 503 : 403,
            "egress_refused",
            decision.message,
            { cause: decision.cause, message: decision.message },
          )
        : refuse(403, "budget_exceeded", decision.message);
    const budget = budgeted
      ? ((await options.admit?.()) ?? { allowed: true as const })
      : { allowed: true as const };
    if (!budget.allowed) return admissionRefused(budget);
    const operation = options.egress?.relayed(request.method, target, request.signal);
    const signal = operation ? AbortSignal.any([request.signal, operation.signal]) : request.signal;
    const allowance = relayAllowance(
      operation,
      options.egress?.remainingBytes?.bind(options.egress),
      MAX_PROVIDER_REQUEST_BYTES,
    );
    const chargeFailure = allowance.charge;
    const receivedFailure = (count: number) =>
      chargeReceivedBytes(count, { charge: chargeFailure, remaining: allowance.remaining });
    const chargeDenied = (failure: EgressChargeFailure) => {
      const detail = egressChargeRefusal(failure, "Provider");
      return refuse(
        detail.status,
        failure.reason === "cancelled" ? "cancelled" : "egress_refused",
        detail.message,
        operation?.refusal(),
      );
    };
    const waitPreDispatchRecording = async (): Promise<boolean> => {
      try {
        for (const pending of operation?.pendingRecording?.() ?? []) await pending;
        return true;
      } catch {
        operation?.finish("denied", "egress_unavailable");
        return false;
      }
    };
    if (operation && !(await operation.admit()))
      return chargeDenied(operation.failure() ?? { ok: false, reason: "unavailable" });
    if (!(await waitPreDispatchRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const initialDecision = operation?.charge(0);
    if (initialDecision && !initialDecision.ok) return chargeDenied(initialDecision);
    const denied = (reason: string, status = 403): Response => {
      operation?.finish("denied", reason);
      return refuse(
        status,
        reason === "provider_request_too_large" ? "request_too_large" : "egress_refused",
        reason === "max_bytes_per_turn"
          ? "Provider egress limit exceeded"
          : "Provider request refused",
        operation?.refusal(),
      );
    };
    const requestHead = readRelayRequestHead(
      `${request.method} ${url.pathname}${url.search} HTTP/1.1`,
      request.headers,
      { charge: chargeFailure, remaining: allowance.remaining },
    );
    if (requestHead.failure) return chargeDenied(requestHead.failure);
    if (Number(request.headers.get("content-length") ?? "0") > MAX_PROVIDER_REQUEST_BYTES)
      return denied("provider_request_too_large", 413);
    // Charge each received chunk before retaining or forwarding it, against
    // this request's ceiling, the turn's byte ceiling and the relay's
    // aggregate buffer. The whole body must arrive before its deadline.
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = request.body?.getReader();
    const uploadDeadline = AbortSignal.timeout(PROVIDER_REQUEST_UPLOAD_MS);
    const cancelBody = () => {
      void reader?.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancelBody, { once: true });
    uploadDeadline.addEventListener("abort", cancelBody, { once: true });
    if (signal.aborted) cancelBody();
    try {
      if (reader)
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          if (!(await waitPreDispatchRecording())) {
            await reader.cancel().catch(() => {});
            return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
          }
          length += next.value.byteLength;
          const failure = receivedFailure(next.value.byteLength + 16);
          if (length > MAX_PROVIDER_REQUEST_BYTES || failure) {
            await reader.cancel().catch(() => {});
            return failure ? chargeDenied(failure) : denied("provider_request_too_large", 413);
          }
          if (!reserve(next.value.byteLength)) {
            await reader.cancel().catch(() => {});
            operation?.finish("denied", "relay_busy");
            return refuse(503, "relay_busy", "Provider relay busy");
          }
          chunks.push(next.value);
        }
      if (uploadDeadline.aborted) throw new Error("upload deadline");
    } catch {
      const late = uploadDeadline.aborted && !signal.aborted,
        cause = captureEgressFailure(signal, operation);
      operation?.finish(
        late ? "denied" : cause.outcome,
        late ? "provider_upload_timeout" : "request_body_failed",
      );
      if (late)
        return refuse(408, "upload_timeout", "Provider request body did not arrive in time");
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(cause.status, "upstream_unreachable", "Provider request interrupted");
    } finally {
      signal.removeEventListener("abort", cancelBody);
      uploadDeadline.removeEventListener("abort", cancelBody);
      reader?.releaseLock();
    }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const headers = new Headers();
    for (const [name, value] of request.headers)
      if (!PROVIDER_REQUEST_STRIPPED.has(name.toLowerCase())) headers.set(name, value);
    for (const [name, value] of Object.entries(PLACEMENT[family](secret))) headers.set(name, value);
    const { model, streaming } = files
      ? { model: null, streaming: false }
      : await requestFacts(family, path, headers.get("content-type"), body);
    // Streamed answers carry usage in events this relay does not read: refuse
    // them rather than count their spend as unknown (#1673).
    if (streaming) {
      operation?.finish("denied", "streaming_not_relayed");
      return refuse(403, "streaming_not_relayed", "Streaming provider requests are not relayed");
    }
    // A Gemini request may name only the Files handles this relay's uploads created.
    if (
      family === "gemini" &&
      !files &&
      (namedFileHandles(body) ?? []).some((name) => !owns(key, origin, name))
    ) {
      operation?.finish("denied", "file_not_owned");
      return refuse(
        403,
        "file_not_owned",
        "This file was not uploaded through this provider relay",
      );
    }
    const inlineMedia =
      family === "gemini" &&
      !files &&
      /"inlineData"|"inline_data"/.test(
        new TextDecoder().decode(body.subarray(0, Math.min(body.byteLength, 8 * 1024 * 1024))),
      );
    if (signal.aborted) {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "client_disconnected");
      return chargeDenied(cause.failure ?? { ok: false, reason: "cancelled" });
    }
    if (!(await waitPreDispatchRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const requestChargeFailure = requestHead.forward(
      `${request.method} ${target.pathname}${target.search} HTTP/1.1`,
      headers,
    );
    if (requestChargeFailure) return chargeDenied(requestChargeFailure);
    // Admission again, after every wait: a scope may have blocked meanwhile.
    const now = budgeted
      ? ((await options.admit?.()) ?? { allowed: true as const })
      : { allowed: true as const };
    if (!now.allowed) {
      operation?.finish("denied", now.cause ?? "budget_exceeded");
      return admissionRefused(now);
    }
    if (!(await waitPreDispatchRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const dispatchDecision = operation?.prepare();
    if (dispatchDecision && !dispatchDecision.ok) return chargeDenied(dispatchDecision);
    const attemptId = crypto.randomUUID();
    let reported = false,
      started = false,
      dispatched = false;
    let upstreamStatus = 0;
    const observe = (
      outcome: ProviderRelayReceipt["outcome"],
      usage: ProviderUsage | null,
    ): void => {
      if (outcome === "dispatched") {
        if (dispatched) return;
        dispatched = true;
      }
      try {
        options.observe?.({
          attemptId,
          family,
          operation: route.operation,
          origin,
          key,
          model,
          outcome,
          status: upstreamStatus,
          usage,
          inlineMedia,
        });
      } catch {
        /* The host's own accounting reports its failure; the worker's answer is unaffected. */
      }
    };
    // Receipts belong to attempts that left the host (#4370): one refused
    // before its upstream request started has only the caller's refusal.
    const report = (
      outcome: Exclude<ProviderRelayReceipt["outcome"], "dispatched">,
      usage: ProviderUsage | null,
    ): void => {
      if (reported) return;
      reported = true;
      if (started) {
        observe("dispatched", null);
        observe(outcome, usage);
      }
      done();
    };
    let recordingLost = false;
    const waits = recordingWaits(operation?.pendingRecording, () => {
      recordingLost = true;
    });
    /** A lost recording wait settles the attempt with one terminal receipt, if it started, and a 503 (#4370). */
    const recordingLoss = (): Response => {
      operation?.finish("denied", "egress_unavailable");
      report("cancelled", null);
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    };
    try {
      options.preparing?.({
        attemptId,
        family,
        operation: route.operation,
        origin,
        key,
        model,
        status: 0,
        usage: null,
        inlineMedia,
      });
    } catch {
      /* Diagnostics do not authorize a send. */
    }
    let response: Response;
    try {
      // Never follow a redirect: the upstream must not choose another host.
      // Before the send, a lost recording wait keeps its upstream-failure answer.
      for (const pending of operation?.pendingRecording?.() ?? []) await pending;
      const finalFailure = chargeFailure(0) ?? captureEgressFailure(signal).failure;
      if (finalFailure) {
        report("cancelled", null);
        return chargeDenied(finalFailure);
      }
      let pending!: Promise<Response>;
      // A dispatch that fails after the send aborts this request unawaited;
      // its rejection is the attempt's failure, reported below, not a crash.
      const send = () => {
        pending = fetch(target, {
          method: request.method,
          headers,
          ...(request.method === "POST" ? { body } : {}),
          redirect: "manual",
          signal,
        });
        pending.catch(() => {});
        started = true;
      };
      const decision = operation ? operation.dispatch(send) : (send(), { ok: true as const });
      if (!decision.ok) {
        report("cancelled", null);
        return chargeDenied(decision);
      }
      observe("dispatched", null);
      response = await pending;
      upstreamStatus = response.status;
    } catch {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "upstream_unreachable");
      // No upstream HTTP status or usage was observed for a transport failure.
      report(cause.outcome, null);
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(cause.status, "upstream_unreachable", "Provider upstream unreachable");
    }
    free();
    try {
      for (const pending of waits()) await pending;
    } catch {
      const refused = recordingLoss();
      await response.body?.cancel().catch(() => {});
      return refused;
    }
    const incoming = readRelayResponse(response, {
      charge: chargeFailure,
      remaining: allowance.remaining,
      pendingRecording: waits,
      maxBytes: files ? MAX_FILES_RESPONSE_BYTES : undefined,
    });
    if (incoming.headerFailure) {
      await incoming.cancel().catch(() => {});
      report("cancelled", null);
      return chargeDenied(incoming.headerFailure);
    }
    if (response.status >= 300 && response.status < 400) {
      operation?.finish("failed", "upstream_redirected");
      await response.body?.cancel().catch(() => {});
      report("failed", null);
      return refuse(
        502,
        "upstream_redirected",
        "Provider upstream redirected; redirects are not followed",
      );
    }
    const out = new Headers();
    // An upstream that echoes the key (a gateway's diagnostics) must not hand it to the worker.
    // The provider's own upload URL never reaches the worker either; the Files start below hands it a token.
    for (const [name, value] of response.headers) {
      if (
        !RELAY_RESPONSE_STRIPPED.has(name.toLowerCase()) &&
        name.toLowerCase() !== "x-goog-upload-url" &&
        !value.includes(secret)
      )
        out.set(name, value);
    }
    const scrub = keyScrubber(secret);
    if (files) {
      // A Files answer is small JSON, read whole: whatever it registers is in
      // place before the worker sees the answer.
      const chunks: Uint8Array[] = [];
      let failure: "large" | EgressChargeFailure | "read" | undefined;
      let readCause: ReturnType<typeof captureEgressFailure> | undefined;
      try {
        for (;;) {
          const next = await incoming.read();
          if (next.done) break;
          chunks.push(next.value);
        }
      } catch (error) {
        if (!recordingLost) {
          if (error instanceof RelayResponseTooLarge) {
            failure = "large";
          } else if (error instanceof RelayResponseRefused) {
            failure = error.failure;
          } else {
            readCause = captureEgressFailure(signal, operation);
            failure = readCause.failure ?? "read";
          }
        }
      } finally {
        incoming.release();
      }
      if (recordingLost) {
        const refused = recordingLoss();
        await response.body?.cancel().catch(() => {});
        return refused;
      }
      if (failure) {
        await response.body?.cancel().catch(() => {});
        if (typeof failure === "object") {
          report("cancelled", null);
          return chargeDenied(failure);
        }
        if (failure === "large") {
          operation?.finish("failed", "response_too_large");
          report("failed", null);
          return refuse(
            502,
            "response_too_large",
            "Provider Files response exceeded the relay size limit",
          );
        }
        const cause = readCause ?? captureEgressFailure(signal, operation);
        operation?.finish(cause.outcome, "upstream_response_failed");
        report(cause.outcome, null);
        return cause.failure
          ? chargeDenied(cause.failure)
          : refuse(cause.status, "upstream_unreachable", "Provider response interrupted");
      }
      try {
        for (const pending of waits()) await pending;
      } catch {
        return recordingLoss();
      }
      const finalFailure = incoming.fence();
      if (finalFailure) {
        report("cancelled", null);
        return chargeDenied(finalFailure);
      }
      const answer = Buffer.concat(chunks);
      if (files.step === "start" && response.ok) {
        let issued: URL | undefined;
        try {
          issued = new URL(response.headers.get("x-goog-upload-url") ?? "");
        } catch {
          issued = undefined;
        }
        // Only the authorized origin's own upload path, with no credentials of its own.
        if (
          !issued ||
          issued.origin !== target.origin ||
          !issued.pathname.startsWith("/upload/") ||
          issued.username ||
          issued.password
        ) {
          operation?.finish("failed", "upload_url_rejected");
          report("failed", null);
          return refuse(
            502,
            "upload_url_rejected",
            "The provider named an upload URL the relay does not send bytes to",
          );
        }
        const token = crypto.randomUUID();
        uploads.set(token, { key, origin, url: issued });
        out.set("x-goog-upload-url", `${origin}${UPLOAD_PATH}?brain_upload=${token}`);
      }
      if (files.step === "upload") {
        // A finished or abandoned session takes no more bytes; an active one continues.
        const state = response.headers.get("x-goog-upload-status")?.trim().toLowerCase();
        if (state === "final" || state === "cancelled") uploads.delete(files.token);
        let name: unknown;
        try {
          name = (JSON.parse(answer.toString("utf8")) as { file?: { name?: unknown } }).file?.name;
        } catch {
          name = undefined;
        }
        if (response.ok && typeof name === "string" && FILE_HANDLE.test(`/v1beta/${name}`))
          owned.set(ownedId(key, name), { key, origin, name });
      }
      if (files.step === "delete" && (response.ok || response.status === 404))
        owned.delete(ownedId(key, files.name));
      const result = new Response(scrub(new Uint8Array(answer), true) as Uint8Array<ArrayBuffer>, {
        status: response.status,
        headers: out,
      });
      operation?.finish("completed");
      report(response.ok ? "completed" : "failed", null);
      return result;
    }
    const json = /\bjson\b/i.test(response.headers.get("content-type") ?? "");
    const captured: Uint8Array[] = [];
    let capturedBytes = 0,
      capturing = json;
    const settle = (): void => {
      let usage: ProviderUsage | null = null;
      if (capturing && capturedBytes <= MAX_USAGE_CAPTURE_BYTES) {
        try {
          usage = providerUsage(
            family,
            route.operation,
            JSON.parse(Buffer.concat(captured).toString("utf8")),
          );
        } catch {
          usage = null;
        }
      }
      report(response.ok ? "completed" : "failed", usage);
    };
    if (!response.body) {
      try {
        for (const pending of waits()) await pending;
      } catch {
        return recordingLoss();
      }
      const finalFailure = incoming.fence();
      if (finalFailure) {
        report("cancelled", null);
        return chargeDenied(finalFailure);
      }
      operation?.finish("completed");
      settle();
      return new Response(null, { status: response.status, headers: out });
    }
    const upstreamReader = incoming;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        upstreamReader.release();
      }
    };
    const streamRecordingLoss = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      operation?.finish("denied", "egress_unavailable");
      report("cancelled", null);
      release();
      controller.error(new Error("Provider response recording unavailable"));
    };
    const output = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // Read until something is enqueued, the upstream ends or fails: a chunk
        // the scrubber holds back whole must not leave this pull empty.
        for (;;) {
          let next: Awaited<ReturnType<typeof upstreamReader.read>>;
          try {
            next = await upstreamReader.read();
          } catch {
            if (recordingLost) {
              streamRecordingLoss(controller);
              return;
            }
            const cause = captureEgressFailure(signal, operation);
            operation?.finish(cause.outcome, "upstream_response_failed");
            report(cause.outcome, null);
            release();
            controller.error(
              new Error(
                cause.failure
                  ? egressChargeRefusal(cause.failure, "Provider").message
                  : "Provider response interrupted",
              ),
            );
            return;
          }
          try {
            for (const pending of waits()) await pending;
          } catch {
            streamRecordingLoss(controller);
            return;
          }
          let delivered = false;
          const failure = next.deliver(() => {
            if (next.done) {
              const tail = scrub(new Uint8Array(0), true);
              if (tail.byteLength) controller.enqueue(tail);
              controller.close();
              operation?.finish("completed");
              settle();
              release();
              return;
            }
            capturedBytes += next.value.byteLength;
            if (capturing && capturedBytes <= MAX_USAGE_CAPTURE_BYTES) captured.push(next.value);
            else if (capturing) {
              capturing = false;
              captured.length = 0;
            }
            const clean = scrub(next.value, false);
            if (clean.byteLength) {
              controller.enqueue(clean);
              delivered = true;
            }
          });
          if (failure) {
            report("cancelled", null);
            release();
            controller.error(new Error(egressChargeRefusal(failure, "Provider").message));
            return;
          }
          if (next.done || delivered) return;
        }
      },
      async cancel() {
        operation?.finish("cancelled", "client_disconnected");
        report("cancelled", null);
        await upstreamReader.cancel().catch(() => {});
        release();
      },
    });
    return new Response(output, { status: response.status, headers: out });
  }
  /**
   * Delete one owned Files handle while the turn still authorizes it, with
   * the host's key and a fresh deadline, recorded as its own attempt.
   * Turn cancellation revokes that authority and interrupts the DELETE.
   */
  async function cleanup(entry: { key: string; origin: string; name: string }): Promise<void> {
    const secret = credential(entry.key)?.trim();
    if (!secret || /[\r\n]/.test(secret)) return;
    const target = new URL(`/v1beta/${entry.name}`, entry.origin);
    const timeout = AbortSignal.timeout(FILES_CLEANUP_MS);
    const operation = options.egress?.relayed("DELETE", target, timeout);
    const signal = operation ? AbortSignal.any([timeout, operation.signal]) : timeout;
    const attemptId = crypto.randomUUID();
    let upstreamStatus = 0,
      started = false,
      dispatched = false,
      recordingLost = false;
    const waits = recordingWaits(operation?.pendingRecording, () => {
      recordingLost = true;
    });
    // As for a worker's attempt (#4370): a DELETE refused before its request
    // started leaves no receipt; one that started reports once it settles.
    const observe = (outcome: ProviderRelayReceipt["outcome"]): void => {
      if (!started) return;
      if (outcome === "dispatched") {
        if (dispatched) return;
        dispatched = true;
      } else if (!dispatched) observe("dispatched");
      try {
        options.observe?.({
          attemptId,
          family: "gemini",
          operation: "files",
          origin: entry.origin,
          key: entry.key,
          model: null,
          outcome,
          status: upstreamStatus,
          usage: null,
          inlineMedia: false,
        });
      } catch {
        /* The host's own accounting reports its failure. */
      }
    };
    if (operation && !(await operation.admit())) {
      observe("cancelled");
      return;
    }
    const headers = new Headers(PLACEMENT.gemini(secret));
    const allowance = relayAllowance(
      operation,
      options.egress?.remainingBytes?.bind(options.egress),
      MAX_PROVIDER_REQUEST_BYTES,
    );
    // Before the send, fail closed if recording waits reject rather than escaping unhandled.
    try {
      for (const pending of operation?.pendingRecording?.() ?? []) await pending;
    } catch {
      operation?.finish("denied", "egress_unavailable");
      observe("cancelled");
      return;
    }
    const cleanupCharge = allowance.charge(
      relayHeaderBytes(`DELETE ${target.pathname} HTTP/1.1`, headers),
    );
    if (cleanupCharge) {
      observe("cancelled");
      return;
    }
    const cleanupDecision = operation?.prepare();
    if (cleanupDecision && !cleanupDecision.ok) {
      observe("cancelled");
      return;
    }
    try {
      options.preparing?.({
        attemptId,
        family: "gemini",
        operation: "files",
        origin: entry.origin,
        key: entry.key,
        model: null,
        status: 0,
        usage: null,
        inlineMedia: false,
      });
    } catch {
      /* Diagnostics only. */
    }
    try {
      for (const pending of operation?.pendingRecording?.() ?? []) await pending;
      const finalFailure = allowance.charge(0) ?? captureEgressFailure(signal).failure;
      if (finalFailure) {
        observe("cancelled");
        return;
      }
      let pending!: Promise<Response>;
      const send = () => {
        pending = fetch(target, { method: "DELETE", headers, redirect: "manual", signal });
        pending.catch(() => {});
        started = true;
      };
      const decision = operation ? operation.dispatch(send) : (send(), { ok: true as const });
      if (!decision.ok) {
        observe("cancelled");
        return;
      }
      observe("dispatched");
      const response = await pending;
      upstreamStatus = response.status;
      for (const pending of waits()) await pending;
      const incoming = readRelayResponse(response, {
        charge: allowance.charge,
        remaining: allowance.remaining,
        pendingRecording: waits,
      });
      if (incoming.headerFailure) {
        await incoming.cancel().catch(() => {});
        observe("cancelled");
        return;
      }
      try {
        for (;;) {
          const next = await incoming.read();
          if (!next.done) continue;
          for (const pending of waits()) await pending;
          const failure = next.deliver(() => {
            operation?.finish("completed");
            observe(response.ok ? "completed" : "failed");
          });
          if (failure) observe("cancelled");
          break;
        }
      } finally {
        incoming.release();
      }
    } catch {
      // A lost recording wait is not an upstream failure (#4370).
      if (recordingLost) {
        operation?.finish("denied", "egress_unavailable");
        observe("cancelled");
        return;
      }
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "upstream_unreachable");
      observe(cause.outcome);
    }
  }
  try {
    securePrivateSocket(dir, socketPath, separateIdentity);
  } catch (error) {
    void server.stop(true);
    throw error;
  }
  let stopping: Promise<void> | undefined;
  return {
    dir,
    socketPath,
    stop() {
      return (stopping ??= (async () => {
        // Closing every connection cancels each in-flight attempt, which then reports.
        void server.stop(true);
        rmSync(dir, { recursive: true, force: true });
        if (active > 0) {
          let wake!: () => void;
          const settled = new Promise<void>((resolve) => {
            wake = resolve;
            idle.add(wake);
          });
          await Promise.race([settled, Bun.sleep(STOP_SETTLE_MS)]);
          idle.delete(wake);
        }
        const left = [...owned.values()];
        owned.clear();
        uploads.clear();
        await Promise.allSettled(left.map(cleanup));
      })());
    },
  };
}

/**
 * Replace every occurrence of `secret` in a byte stream, including one split
 * across chunks: the tail that could start a match is held for the next chunk.
 */
/**
 * The host's recording waits for one attempt, each rejection marked as a
 * recording loss (#4370). Callers wait on them inline, never through another
 * async call: the last check and the charge after it then run in one
 * synchronous segment, so no sibling reservation can slip between them.
 */
function recordingWaits(
  source: (() => Iterable<Promise<void>>) | undefined,
  lost: () => void,
): () => Generator<Promise<void>> {
  return function* () {
    for (const pending of source?.() ?? [])
      yield pending.catch((error: unknown) => {
        lost();
        throw error;
      });
  };
}
function keyScrubber(secret: string): (chunk: Uint8Array, final: boolean) => Uint8Array {
  const needle = Buffer.from(secret),
    redacted = Buffer.from("[redacted]");
  let carry = Buffer.alloc(0);
  return (chunk, final) => {
    const data = carry.byteLength
      ? Buffer.concat([carry, chunk])
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const parts: Buffer[] = [];
    let start = 0;
    for (let found = data.indexOf(needle); found !== -1; found = data.indexOf(needle, start)) {
      parts.push(data.subarray(start, found), redacted);
      start = found + needle.byteLength;
    }
    const rest = data.subarray(start);
    const keep = final ? 0 : Math.min(rest.byteLength, needle.byteLength - 1);
    parts.push(rest.subarray(0, rest.byteLength - keep));
    carry = Buffer.from(rest.subarray(rest.byteLength - keep));
    return new Uint8Array(Buffer.concat(parts));
  };
}

/**
 * What the request names: its model (in the path for Gemini, the JSON or
 * multipart `model` field otherwise) and whether it asks for a streamed answer.
 */
async function requestFacts(
  family: ProviderRelayFamily,
  path: string,
  contentType: string | null,
  body: Uint8Array,
): Promise<{ model: string | null; streaming: boolean }> {
  const valid = (value: unknown): string | null =>
    typeof value === "string" && /^[A-Za-z0-9._:/-]{1,128}$/.test(value) ? value : null;
  const fromPath = family === "gemini" ? /^\/v1beta\/models\/([^:]+):/.exec(path)?.[1] : undefined;
  try {
    if (/multipart\/form-data/i.test(contentType ?? "")) {
      const form = await new Response(body as Uint8Array<ArrayBuffer>, {
        headers: { "content-type": contentType! },
      }).formData();
      return {
        model: fromPath ? valid(fromPath) : valid(form.get("model")),
        streaming: form.get("stream") === "true",
      };
    }
    const parsed = JSON.parse(new TextDecoder().decode(body)) as {
      model?: unknown;
      stream?: unknown;
    };
    return {
      model: fromPath ? valid(fromPath) : valid(parsed.model),
      streaming: parsed.stream === true,
    };
  } catch {
    return { model: fromPath ? valid(fromPath) : null, streaming: false };
  }
}
