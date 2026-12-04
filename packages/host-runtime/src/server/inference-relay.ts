import { inferenceUsageObserver } from "@schlessera/brain-ui-sdk/internal";
import { chargeReceivedBytes, relayAllowance } from "./egress-accounting.js";
import {
  keyScrubber,
  readRelayResponse,
  readRelayRequestHead,
  relayCapacity,
  RELAY_REQUEST_STRIPPED,
  RELAY_RESPONSE_STRIPPED,
  type RelaySlot,
} from "./relay-response.js";
/**
 * The one network path out of a restricted (autonomous) worker (#676).
 *
 * A restricted worker has its own network namespace with only loopback, so
 * it reaches nothing on the host network. Its inference requests travel over
 * a Unix socket that the server owns and bind-mounts into the worker. This
 * relay forwards exactly the server-selected inference routes to the
 * server-selected upstream, replacing every credential header with the
 * server-held credential. The worker holds only a placeholder, so a hostile
 * document cannot read, print or reuse the real credential, and no other
 * method, path, host or redirect is reachable through it.
 */
import { rmSync } from "node:fs";
import { createPrivateSocketDirectory, securePrivateSocket } from "./private-socket-dir.js";
import { workerIdentityHelper } from "./worker-identity.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureEgressFailure,
  egressChargeRefusal,
  type InferenceTimingMark,
  type startEgressProxy,
  type EgressChargeFailure,
} from "./egress-proxy.js";
import { INFERENCE_RELAY_PLACEHOLDER } from "@schlessera/brain-common/internal/provider-unavailable";
import { observeDiagnostic } from "@schlessera/brain-ui-sdk/internal";

/** Where the relay directory appears inside a restricted worker. */
export const WORKER_INFERENCE_DIR = "/run/brain-inference";
export const WORKER_INFERENCE_SOCKET = `${WORKER_INFERENCE_DIR}/relay.sock`;
/** The value a worker holds where a credential would be. Never a secret; the CLI never sends it (#1673). */
export const INFERENCE_PLACEHOLDER = INFERENCE_RELAY_PLACEHOLDER;
/** A request body larger than this is refused before anything is forwarded. */
export const MAX_INFERENCE_REQUEST_BYTES = 32 * 1024 * 1024;
/**
 * Requests one relay serves at once, and the request bytes it holds across
 * them: host memory a worker cannot grow. Twice the provider relay's request
 * count, because one turn's parallel subagents each hold a live stream.
 */
export const MAX_INFERENCE_CONCURRENT_REQUESTS = 16;
export const MAX_INFERENCE_BUFFERED_BYTES = 64 * 1024 * 1024;
/** A request body must arrive within this; only the model's own answer may take longer. */
export const INFERENCE_REQUEST_UPLOAD_MS = 120_000;

/** These fixed messages also classify stored provider errors as host refusals. */
function inferenceRefusalMessage(failure: EgressChargeFailure): string {
  return failure.reason === "budget"
    ? "Inference egress limit exceeded"
    : failure.reason === "cancelled"
      ? "Inference request cancelled"
      : "Inference network admission refused";
}

export interface InferenceRelayOptions {
  /** Server-selected upstream base, e.g. `https://api.anthropic.com`. */
  upstream: string;
  /** Exact paths below the upstream base path that carry inference. */
  routes: readonly string[];
  /** Server-held headers, resolved for each dispatch after inbound credentials are removed. */
  credentials:
    | Readonly<Record<string, string>>
    | ((signal: AbortSignal, target: URL) => Promise<Readonly<Record<string, string>>>);
  /**
   * Whether a server-held header is known not to be a secret, so the relay
   * does not scrub its value from the response. Without it, every server-held
   * header value is a secret.
   */
  publicHeader?(name: string, value: string): boolean;
  /** Concrete turn proxy: share its destination admission, application-byte ceiling and audit. */
  egress?: Pick<Awaited<ReturnType<typeof startEgressProxy>>, "inference"> &
    Partial<Pick<Awaited<ReturnType<typeof startEgressProxy>>, "remainingBytes">>;
  /** Called for every request, forwarded or refused. Values are never logged. */
  observe?(event: InferenceRelayEvent): void;
  /** Host receipt of an authorized route, before egress admission or reading its body. Observability only. */
  received?(path: string): void;
  /**
   * The exact origin turn admission proved this turn's recipient from (#2695).
   * A relay whose upstream has another origin refuses to start, so a turn that
   * sees provider folders reaches no recipient but the one they were unmasked for.
   */
  recipientOrigin?: string;
}

export interface InferenceRelayEvent {
  method: string;
  path: string;
  outcome: "forwarded" | "refused";
  status: number;
  reason?: string;
  /** Host-only admission cause; the HTTP body remains unchanged. */
  denialReason?: string;
}

export interface InferenceRelay {
  /** Host directory to bind at {@link WORKER_INFERENCE_DIR}. */
  dir: string;
  /** Host path of the socket, for the server's own tests and diagnostics. */
  socketPath: string;
  stop(): void;
}

export function startInferenceRelay(options: InferenceRelayOptions): InferenceRelay {
  const upstream = new URL(options.upstream);
  if (upstream.protocol !== "https:" && upstream.protocol !== "http:") {
    throw new Error("The inference upstream must be an http(s) URL");
  }
  if (upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error("The inference upstream must not carry credentials, a query or a fragment");
  }
  if (options.recipientOrigin !== undefined && upstream.origin !== options.recipientOrigin) {
    throw new Error(
      `The inference upstream ${upstream.origin} is not the recipient this turn was admitted for (${options.recipientOrigin})`,
    );
  }
  const base = upstream.pathname.replace(/\/+$/, "");
  const routes = new Set(options.routes.map((route) => `${base}${route}`));
  const validateCredentials = (credentials: Readonly<Record<string, string>>): void => {
    for (const [name, value] of Object.entries(credentials)) {
      if (!value || /[\r\n]/.test(value) || !/^[a-z0-9-]+$/i.test(name))
        throw new Error("Invalid relay credential header");
    }
  };
  if (typeof options.credentials !== "function") validateCredentials(options.credentials);
  const capacity = relayCapacity(MAX_INFERENCE_CONCURRENT_REQUESTS, MAX_INFERENCE_BUFFERED_BYTES);
  // Private to this server user; the worker sees only the bind-mounted socket.
  const separateIdentity = Boolean(workerIdentityHelper());
  const dir = createPrivateSocketDirectory(join(tmpdir(), "brain-inference-"), separateIdentity);
  const socketPath = join(dir, "relay.sock");
  const refuse = (
    method: string,
    path: string,
    status: number,
    reason: string,
    denialReason?: string,
  ): Response => {
    observeDiagnostic(() =>
      options.observe?.({
        method,
        path,
        outcome: "refused",
        status,
        reason,
        ...(denialReason ? { denialReason } : {}),
      }),
    );
    return Response.json(
      { type: "error", error: { type: "brain_inference_refused", message: reason } },
      { status },
    );
  };
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      unix: socketPath,
      // Streaming inference can idle between events for longer than Bun's 10s
      // default, e.g. while a model writes one large tool input. Bun 1.4 does
      // not honour a per-request `timeout(request, 0)` once the response
      // streams, so disable it here.
      // bun-types declares idleTimeout only for hostname servers; the runtime
      // honours it on a Unix socket too (#3441 regression tests prove it).
      ...({ idleTimeout: 0 } as object),
      async fetch(request) {
        const slot = capacity.enter();
        if (!slot)
          return refuse(
            request.method,
            new URL(request.url).pathname,
            503,
            "Inference relay busy",
            "relay_busy",
          );
        // A streamed answer leaves the relay when its stream ends; anything else on return.
        let streaming = false;
        try {
          return await handle(request, slot, () => {
            streaming = true;
          });
        } finally {
          if (!streaming) slot.leave();
        }
      },
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  /**
   * One request. `slot` holds its request bytes against the relay's aggregate
   * cap; `streams` hands the slot to a streamed answer, which leaves it when
   * the stream ends.
   */
  async function handle(request: Request, slot: RelaySlot, streams: () => void): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method !== "POST")
      return refuse(request.method, path, 405, "Only inference requests are relayed");
    if (!routes.has(path))
      return refuse(request.method, path, 403, "This path is not an authorized inference route");
    observeDiagnostic(() => options.received?.(path));
    const target = new URL(upstream.origin);
    target.pathname = path;
    target.search = url.search;
    const operation = options.egress?.inference(request.method, target, request.signal);
    const mark = (name: InferenceTimingMark) => observeDiagnostic(() => operation?.mark(name));
    const signal = operation ? AbortSignal.any([request.signal, operation.signal]) : request.signal;
    const denied = (reason: string, status = 403): Response => {
      operation?.finish("denied", reason);
      return refuse(
        request.method,
        path,
        status,
        reason === "max_bytes_per_turn"
          ? "Inference egress limit exceeded"
          : "Inference request refused",
        operation?.reason?.() ?? reason,
      );
    };
    const allowance = relayAllowance(
      operation,
      options.egress?.remainingBytes?.bind(options.egress),
      MAX_INFERENCE_REQUEST_BYTES,
    );
    const chargeFailure = allowance.charge;
    const receivedFailure = (count: number) =>
      chargeReceivedBytes(count, { charge: chargeFailure, remaining: allowance.remaining });
    const chargeDenied = (failure: EgressChargeFailure) => {
      const detail = egressChargeRefusal(failure, "Inference");
      return refuse(
        request.method,
        path,
        detail.status,
        inferenceRefusalMessage(failure),
        operation?.reason?.() ?? detail.reason,
      );
    };
    const admitFailure = async (): Promise<EgressChargeFailure | undefined> =>
      operation && !(await operation.admit())
        ? (operation.failure() ?? { ok: false, reason: "unavailable" })
        : undefined;
    const waitRecording = async (): Promise<boolean> => {
      try {
        for (const pending of operation?.pendingRecording?.() ?? []) await pending;
        return true;
      } catch {
        operation?.finish("denied", "egress_unavailable");
        return false;
      }
    };
    const initialAdmissionFailure = await admitFailure();
    if (initialAdmissionFailure) return chargeDenied(initialAdmissionFailure);
    mark("admitMs");
    if (!(await waitRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const initialDecision = operation?.charge(0);
    if (initialDecision && !initialDecision.ok) return chargeDenied(initialDecision);
    const requestHead = readRelayRequestHead(
      `${request.method} ${url.pathname}${url.search} HTTP/1.1`,
      request.headers,
      { charge: chargeFailure, remaining: allowance.remaining },
    );
    if (requestHead.failure) return chargeDenied(requestHead.failure);
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_INFERENCE_REQUEST_BYTES) return denied("inference_request_too_large", 413);
    // Do not allocate an unbounded arrayBuffer before checking the ceiling.
    // Charge each received body chunk before retaining or forwarding it.
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = request.body?.getReader();
    const uploadDeadline = AbortSignal.timeout(INFERENCE_REQUEST_UPLOAD_MS);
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
          if (!(await waitRecording())) {
            await reader.cancel().catch(() => {});
            return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
          }
          if (next.done) break;
          length += next.value.byteLength;
          const failure = receivedFailure(next.value.byteLength + 16);
          if (length > MAX_INFERENCE_REQUEST_BYTES || failure) {
            await reader.cancel().catch(() => {});
            return failure ? chargeDenied(failure) : denied("inference_request_too_large", 413);
          }
          if (!slot.reserve(next.value.byteLength)) {
            await reader.cancel().catch(() => {});
            operation?.finish("denied", "relay_busy");
            return refuse(request.method, path, 503, "Inference relay busy", "relay_busy");
          }
          chunks.push(next.value);
        }
      if (uploadDeadline.aborted) throw new Error("upload deadline");
    } catch {
      const late = uploadDeadline.aborted && !signal.aborted,
        cause = captureEgressFailure(signal, operation);
      operation?.finish(
        late ? "denied" : cause.outcome,
        late ? "inference_upload_timeout" : "request_body_failed",
      );
      if (late)
        return refuse(
          request.method,
          path,
          408,
          "Inference request body did not arrive in time",
          "upload_timeout",
        );
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(request.method, path, cause.status, "Inference request interrupted");
    } finally {
      signal.removeEventListener("abort", cancelBody);
      uploadDeadline.removeEventListener("abort", cancelBody);
      reader?.releaseLock();
    }
    mark("bodyMs");
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const headers = new Headers();
    for (const [name, value] of request.headers)
      if (!RELAY_REQUEST_STRIPPED.has(name.toLowerCase())) headers.set(name, value);
    let credentials: Readonly<Record<string, string>>;
    if (signal.aborted) {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "client_disconnected");
      return chargeDenied(cause.failure ?? { ok: false, reason: "cancelled" });
    }
    try {
      credentials =
        typeof options.credentials === "function"
          ? await options.credentials(signal, new URL(target))
          : options.credentials;
      validateCredentials(credentials);
      mark("credentialMs");
      if (signal.aborted) {
        const cause = captureEgressFailure(signal, operation);
        operation?.finish(cause.outcome, "client_disconnected");
        return chargeDenied(cause.failure ?? { ok: false, reason: "cancelled" });
      }
      for (const [name, value] of Object.entries(credentials)) headers.set(name, value);
    } catch {
      // A resolver error may carry a provider reply, credential or host path.
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "inference_credentials_unavailable");
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(request.method, path, cause.status, "Inference credentials unavailable");
    }
    // HTTP application framing before provider TLS: never describe this as
    // measured TLS ciphertext/handshake bytes. Include every observable
    // query/header byte plus a conservative runtime framing allowance.
    if (!(await waitRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const requestChargeFailure = requestHead.forward(
      `${request.method} ${path}${url.search} HTTP/1.1`,
      headers,
    );
    if (requestChargeFailure) return chargeDenied(requestChargeFailure);
    // Body/credential waits may have crossed an input-recording failure.
    // Re-enter the concrete host admission at the last dispatch boundary.
    const finalAdmissionFailure = await admitFailure();
    if (finalAdmissionFailure) return chargeDenied(finalAdmissionFailure);
    const dispatchDecision = operation?.prepare();
    if (dispatchDecision && !dispatchDecision.ok) return chargeDenied(dispatchDecision);
    if (!(await waitRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    let response: Response;
    try {
      // Never follow a redirect: the upstream must not choose another host.
      signal.throwIfAborted();
      let pending!: Promise<Response>;
      // A dispatch that fails after the send leaves this request unawaited;
      // its rejection is the attempt's failure, reported below, not a crash.
      const send = () => {
        mark("dispatchMs");
        pending = fetch(target, { method: "POST", headers, body, redirect: "manual", signal });
        pending.catch(() => {});
      };
      const decision = operation ? operation.dispatch(send) : (send(), { ok: true as const });
      if (!decision.ok) return chargeDenied(decision);
      response = await pending;
      slot.free();
    } catch {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "upstream_unreachable");
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(request.method, path, cause.status, "Inference upstream unreachable");
    }
    mark("headersMs");
    if (!(await waitRecording())) {
      await response.body?.cancel().catch(() => {});
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    }
    let recordingLost = false;
    const responseWaits = operation?.pendingRecording
      ? function* () {
          for (const pending of operation.pendingRecording!()) {
            yield pending.catch((error) => {
              recordingLost = true;
              throw error;
            });
          }
        }
      : undefined;
    const incoming = readRelayResponse(response, {
      charge: chargeFailure,
      remaining: allowance.remaining,
      pendingRecording: responseWaits,
    });
    if (incoming.headerFailure) {
      await incoming.cancel().catch(() => {});
      return chargeDenied(incoming.headerFailure);
    }
    if (response.status >= 300 && response.status < 400) {
      operation?.finish("failed", "upstream_redirected");
      await response.body?.cancel().catch(() => {});
      return refuse(
        request.method,
        path,
        502,
        "Inference upstream redirected; redirects are not followed",
      );
    }
    observeDiagnostic(() =>
      options.observe?.({
        method: request.method,
        path,
        outcome: "forwarded",
        status: response.status,
      }),
    );
    // An upstream that echoes a credential (a gateway's diagnostics) must not hand it to the worker.
    const secrets = credentialSecrets(credentials, options.publicHeader);
    const out = new Headers();
    for (const [name, value] of response.headers)
      if (
        !RELAY_RESPONSE_STRIPPED.has(name.toLowerCase()) &&
        !secrets.some((secret) => value.includes(secret))
      )
        out.set(name, value);
    if (!response.body) {
      const failure = incoming.fence();
      if (failure) return chargeDenied(failure);
      operation?.finish("completed");
      return new Response(null, { status: response.status, headers: out });
    }
    const upstreamReader = incoming;
    let observeUsage: ((chunk: Uint8Array) => void) | undefined;
    observeDiagnostic(() => {
      observeUsage = inferenceUsageObserver((usage) =>
        observeDiagnostic(() => operation?.observeUsage(usage)),
      );
    });
    let firstReadAttempted = false;
    const scrubbers = secrets.map(keyScrubber);
    const scrub = (chunk: Uint8Array, final: boolean) =>
      scrubbers.reduce((bytes, scrubber) => scrubber(bytes, final), chunk);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        upstreamReader.release();
        slot.leave();
      }
    };
    const output = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let next: Awaited<ReturnType<typeof upstreamReader.read>>;
        try {
          next = await upstreamReader.read();
          if (!firstReadAttempted) {
            firstReadAttempted = true;
            mark("firstChunkMs");
          }
        } catch {
          if (recordingLost) {
            operation?.finish("denied", "egress_unavailable");
            release();
            controller.error(
              new Error(
                inferenceRefusalMessage(
                  operation?.failure() ?? { ok: false, reason: "unavailable" },
                ),
              ),
            );
            return;
          }
          const cause = captureEgressFailure(signal, operation);
          operation?.finish(cause.outcome, "upstream_response_failed");
          release();
          controller.error(
            new Error(
              cause.failure
                ? inferenceRefusalMessage(cause.failure)
                : "Inference response interrupted",
            ),
          );
          return;
        }
        if (!(await waitRecording())) {
          release();
          controller.error(
            new Error(
              inferenceRefusalMessage(operation?.failure() ?? { ok: false, reason: "unavailable" }),
            ),
          );
          return;
        }
        const failure = next.deliver(() => {
          if (next.done) {
            const tail = scrub(new Uint8Array(0), true);
            if (tail.byteLength) controller.enqueue(tail);
            controller.close();
            operation?.finish("completed");
            release();
          } else {
            const clean = scrub(next.value, false);
            if (clean.byteLength) controller.enqueue(clean);
            observeDiagnostic(() => observeUsage?.(next.value));
          }
        });
        if (failure) {
          release();
          controller.error(new Error(inferenceRefusalMessage(failure)));
        }
      },
      async cancel() {
        operation?.finish("cancelled", "client_disconnected");
        await upstreamReader.cancel().catch(() => {});
        release();
      },
    });
    // A client gone before its stream is read or cancelled still frees its place.
    signal.addEventListener("abort", slot.leave, { once: true });
    streams();
    return new Response(output, { status: response.status, headers: out });
  }
  try {
    securePrivateSocket(dir, socketPath, separateIdentity);
  } catch (error) {
    void server.stop(true);
    throw error;
  }
  let stopped = false;
  return {
    dir,
    socketPath,
    stop() {
      if (stopped) return;
      stopped = true;
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * The secret part of each server-held credential header: the value without an
 * authorization scheme word, which alone is not a secret. A header the caller
 * proved public is not a secret.
 */
function credentialSecrets(
  credentials: Readonly<Record<string, string>>,
  publicHeader: InferenceRelayOptions["publicHeader"],
): string[] {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(credentials)) {
    if (publicHeader?.(name, value)) continue;
    const secret = value.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, "");
    if (secret) secrets.add(secret);
  }
  return [...secrets];
}

/** Anthropic Messages routes, the only ones a Claude or pi Anthropic turn needs. */
export const ANTHROPIC_INFERENCE_ROUTES = Object.freeze([
  "/v1/messages",
  "/v1/messages/count_tokens",
]);
