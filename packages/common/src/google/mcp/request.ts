import { GoogleTokenError } from "../credential-error.js";
import { bytesToBinary } from "../encoding.js";
import type { GoogleError, GoogleErrorCode } from "../catalog.js";
import { object, type HeaderParameter } from "./tools.js";

export type McpServer = "gmail" | "calendar";
export type McpFetch = (url: string, init: RequestInit) => Promise<Response>;
/**
 * A bearer token with the credential it was issued under (#5563): an opaque
 * identity the request's `admit` receives, never a secret. Null names none.
 */
export interface McpIssuedToken {
  token: string;
  credential: string | null;
}
export interface McpConnection {
  server: McpServer;
  /**
   * Obtain a bearer token before each HTTP request, including discovery and
   * continuations, optionally naming the credential it was issued under.
   */
  accessToken: (signal: AbortSignal) => string | McpIssuedToken | Promise<string | McpIssuedToken>;
  /**
   * Google rejected the token (HTTP 401, Bearer `error="invalid_token"`). That
   * covers an expired token as well as a revoked one (RFC 6750 §3.1), so the
   * credential decides: resolve true when it confirms revocation (its refresh
   * is refused), false when it holds a fresh token. A read then retries once.
   */
  onInvalidToken: (signal: AbortSignal) => boolean | Promise<boolean>;
  /**
   * Asked immediately before each HTTP request leaves, after its token loaded
   * (#5573). A reason refuses that request, which sends nothing, and fails the
   * call `unavailable` with that reason; a throw refuses it the same way.
   */
  admitRequest?: () => string | null;
  fetch?: McpFetch;
  /** Deadline per request, including receiving its body. Defaults to 30 s for reads and 60 s for writes. */
  timeoutMs?: number;
  /** Maximum bytes read from one response body. Defaults to 8 MiB. */
  maxResponseBytes?: number;
}

const messages = {
  approval_denied: "Google approval was denied.",
  forbidden: "Google refused access.",
  invalid_input: "The call is outside the Google operation catalog or has invalid arguments.",
  outcome_unknown: "The write may have happened. Check before trying again.",
  rate_limited: "Google is rate limiting this account.",
  transport_incompatible: "The Google transport returned an incompatible shape.",
  unavailable: "The Google credential is unavailable.",
  upstream_error: "Google did not complete the request.",
} satisfies Partial<Record<GoogleErrorCode, string>>;

export class Failure extends Error {
  readonly detail: GoogleError;
  constructor(
    code: keyof typeof messages,
    reason: string,
    readonly transient = false,
  ) {
    super(messages[code]);
    this.detail = { code, reason, message: this.message };
  }
}
/** The caller's own refusal at the last moment before a request, which then never leaves. */
export class AdmissionRefusal extends Error {
  constructor(readonly detail: GoogleError) {
    super(detail.message);
  }
}
export const cancelled = () => new Failure("upstream_error", "cancelled");
export const incompatible = (reason: string) => new Failure("transport_incompatible", reason);
export const denied = () => new Failure("approval_denied", "approval");

/** Failures of the credential, endpoint or local call, never of an individual target. */
export function isTargetIndependentFailure(failure: GoogleError): boolean {
  return (
    failure.code === "unavailable" ||
    failure.code === "rate_limited" ||
    failure.code === "invalid_input" ||
    (failure.code === "transport_incompatible" &&
      ["catalog_shape", "catalog_pagination", "catalog_mismatch", "http_404"].includes(
        failure.reason ?? "",
      ))
  );
}

// Also bounds host callbacks that have not yet settled when the turn ends.
export function untilAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const version = "2026-07-28";
const meta = {
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "brain-kit", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};
function headerValue(value: string) {
  const plain =
    /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value) &&
    !(value.startsWith("=?base64?") && value.endsWith("?="));
  return plain ? value : `=?base64?${btoa(bytesToBinary(new TextEncoder().encode(value)))}?=`;
}

// A quoted realm or error_description may contain commas. Only the Bearer challenge's
// error parameter names a rejected token; any other 401 is an unauthenticated call.
function invalidToken(challenge: string | null): boolean {
  const bearer = challenge?.match(/^\s*Bearer\s+(.+)$/i);
  if (!bearer) return false;
  const parameters = /\s*([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))\s*(?:,|$)/gy;
  for (let match = parameters.exec(bearer[1]!); match; match = parameters.exec(bearer[1]!)) {
    if (match[1]!.toLowerCase() === "error") return (match[2] ?? match[3]) === "invalid_token";
  }
  return false;
}

async function bodyJson(response: Response, cap: number) {
  if (Number(response.headers.get("content-length")) > cap) throw incompatible("output_too_large");
  const reader = response.body?.getReader();
  if (!reader) throw incompatible("empty_body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) throw incompatible("output_too_large");
      try {
        parts.push(decoder.decode(value, { stream: true }));
      } catch {
        throw incompatible("invalid_utf8");
      }
    }
    try {
      parts.push(decoder.decode());
    } catch {
      throw incompatible("invalid_utf8");
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(parts.join("")) as unknown;
  } catch {
    throw incompatible("invalid_json");
  }
}

type Effect = "read" | "write";
interface RpcRequest {
  method: "tools/list" | "tools/call";
  params: {
    name?: string;
    arguments?: Record<string, unknown>;
    cursor?: string;
    requestState?: string;
    inputResponses?: unknown;
  };
  headers?: HeaderParameter[];
  /**
   * Called synchronously immediately before the request is sent, after every
   * wait (the token included), with the credential that token was issued
   * under (null when the connection named none). An error ends the call with
   * nothing sent.
   */
  admit?: (credential: string | null) => GoogleError | null;
}
/**
 * Google's hosted Workspace MCP endpoint for each server: fixed, never
 * configuration. A test reaches its loopback fake through `fetch` instead.
 * Settings › Google lists the ones the policy turns on (#4218).
 */
export const GOOGLE_MCP_ENDPOINTS: Readonly<Record<McpServer, string>> = Object.freeze({
  gmail: "https://gmailmcp.googleapis.com/mcp/v1",
  calendar: "https://calendarmcp.googleapis.com/mcp/v1",
});

export function createRequester(connection: McpConnection) {
  const endpoint = GOOGLE_MCP_ENDPOINTS[connection.server];
  let nextId = 0;
  async function once(call: RpcRequest, effect: Effect, signal: AbortSignal) {
    const id = ++nextId;
    const controller = new AbortController();
    const timeout = connection.timeoutMs ?? (effect === "read" ? 30_000 : 60_000);
    const cap = connection.maxResponseBytes ?? 8 * 1024 * 1024;
    if (
      !endpoint ||
      !Number.isSafeInteger(cap) ||
      cap <= 0 ||
      !Number.isSafeInteger(timeout) ||
      timeout <= 0 ||
      timeout > 2_147_483_647
    ) {
      throw new Failure("unavailable", "configuration");
    }
    const timer = setTimeout(() => controller.abort(), timeout);
    const deadline = AbortSignal.any([signal, controller.signal]);
    let response: Response | undefined;
    let sent = false;
    let verdict: Failure | undefined;
    try {
      if (signal.aborted) throw cancelled();
      const issued = await untilAbort(Promise.resolve(connection.accessToken(deadline)), deadline);
      if (deadline.aborted) throw cancelled();
      const token = typeof issued === "string" ? issued : issued?.token;
      if (typeof token !== "string" || !token || /[\s\p{Cc}]/u.test(token))
        throw new Failure("unavailable", "credential");
      const credential =
        typeof issued !== "string" && typeof issued.credential === "string"
          ? issued.credential
          : null;
      let refused: string | null;
      try {
        refused = connection.admitRequest?.() ?? null;
      } catch {
        refused = "request_refused";
      }
      if (refused) throw new Failure("unavailable", refused);
      const headers = new Headers({
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "MCP-Protocol-Version": version,
        "Mcp-Method": call.method,
      });
      if (call.params.name) headers.set("Mcp-Name", call.params.name);
      for (const { field, header } of call.headers ?? []) {
        const value = call.params.arguments?.[field];
        if (value !== undefined) headers.set(`Mcp-Param-${header}`, headerValue(String(value)));
      }
      const refusal = call.admit?.(credential) ?? null;
      if (refusal) throw new AdmissionRefusal(refusal);
      sent = true;
      response = await (connection.fetch ?? globalThis.fetch)(endpoint, {
        method: "POST",
        redirect: "error",
        headers,
        signal: deadline,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: call.method,
          params: { ...call.params, _meta: meta },
        }),
      });
      const { status } = response;
      if (status === 401 && invalidToken(response.headers.get("www-authenticate"))) {
        let revoked: boolean | undefined;
        try {
          revoked = await untilAbort(
            Promise.resolve(connection.onInvalidToken(deadline)),
            deadline,
          );
        } catch (error) {
          // The credential's own refusal settles the call with its reason, like the verdict below.
          if (error instanceof GoogleTokenError)
            throw (verdict = new Failure("unavailable", error.reason));
          // Without the credential's answer this call fails, and nothing is retried.
        }
        verdict =
          revoked === true
            ? new Failure("unavailable", "revoked")
            : new Failure("unavailable", "token_rejected", revoked === false);
        throw verdict;
      }
      if (status === 401) throw new Failure("unavailable", "unauthenticated");
      if (status === 403) throw new Failure("forbidden", "http_403");
      // A stateless endpoint has no session to expire: a 404 means the endpoint itself is gone.
      if (status === 404) throw incompatible("http_404");
      if (status === 429) throw new Failure("rate_limited", "http_429");
      if (status === 408 || status >= 500)
        throw new Failure(
          effect === "write" ? "outcome_unknown" : "upstream_error",
          "transient_http",
          true,
        );
      if (!response.ok) throw incompatible("http_status");
      const envelope = await bodyJson(response, cap);
      if (
        !object(envelope) ||
        envelope.jsonrpc !== "2.0" ||
        envelope.id !== id ||
        !object(envelope.result) ||
        "error" in envelope
      ) {
        throw incompatible("rpc_response");
      }
      return envelope.result;
    } catch (error) {
      if (error instanceof AdmissionRefusal) throw error;
      if (signal.aborted)
        throw effect === "write" && sent
          ? new Failure("outcome_unknown", "cancelled")
          : cancelled();
      // The 401 settled this call, even if asking the credential used up the deadline.
      if (verdict) throw verdict;
      if (error instanceof Failure && !controller.signal.aborted) {
        // A write answered 2xx whose body cannot be read may have happened; a refused status did not.
        if (effect === "write" && response?.ok && error.detail.code === "transport_incompatible")
          throw new Failure("outcome_unknown", error.detail.reason!);
        throw error;
      }
      if (error instanceof GoogleTokenError) throw new Failure("unavailable", error.reason);
      if (!sent) throw new Failure("unavailable", "credential");
      throw new Failure(
        effect === "write" ? "outcome_unknown" : "upstream_error",
        controller.signal.aborted ? "timeout" : "connection",
        true,
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
      void response?.body?.cancel().catch(() => {});
    }
  }
  return async (
    call: RpcRequest,
    effect: Effect,
    signal: AbortSignal,
    approvalContinuation = false,
  ) => {
    try {
      return await once(call, effect, signal);
    } catch (error) {
      if (
        effect !== "read" ||
        approvalContinuation ||
        !(error instanceof Failure) ||
        !error.transient ||
        signal.aborted
      )
        throw error;
      return once(call, effect, signal);
    }
  };
}
