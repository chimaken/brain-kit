import { chargeReceivedBytes } from "./egress-accounting.js";
import type { EgressChargeFailure } from "./egress-proxy.js";
import { CREDENTIAL_HEADERS } from "@schlessera/brain-common/internal/provider-relay";

/** Request headers a worker may not choose: credentials, routing and hop-by-hop. Both relays strip them. */
export const RELAY_REQUEST_STRIPPED: ReadonlySet<string> = new Set([
  ...CREDENTIAL_HEADERS,
  "host",
  "proxy-connection",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "accept-encoding",
]);
/** Response headers neither relay hands back to the worker. */
export const RELAY_RESPONSE_STRIPPED: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
  "set-cookie",
]);

/** Counts every peer-supplied pair before any forwarding policy removes fields. */
function receivedHeadBytes(
  first: string,
  rawHeaders: readonly string[],
  allowance: number,
): number {
  let bytes = Buffer.byteLength(first + "\r\n") + 2 + allowance;
  for (let i = 0; i < rawHeaders.length; i += 2)
    bytes += Buffer.byteLength(`${rawHeaders[i]}: ${rawHeaders[i + 1] ?? ""}\r\n`);
  return bytes;
}
/** Parsed fetch headers retain all observable fields; reserve runtime framing too. */
export function relayHeaderBytes(first: string, headers: Headers): number {
  return receivedHeadBytes(first, [...headers].flat(), 1024);
}
/** Node supplies raw pairs (including duplicate and hop-by-hop fields); fetch supplies its unfiltered observable pairs. */
export function readReceivedHead(
  first: string,
  rawHeaders: readonly string[],
  options: Parameters<typeof chargeReceivedBytes>[1],
  allowance = 64,
) {
  return chargeReceivedBytes(receivedHeadBytes(first, rawHeaders, allowance), options);
}
/** One logical request head: retain received cost and cover any upstream growth. */
export function readRelayRequestHead(
  first: string,
  headers: Headers,
  options: Parameters<typeof chargeReceivedBytes>[1],
) {
  const receivedBytes = relayHeaderBytes(first, headers);
  const failure = readReceivedHead(first, [...headers].flat(), options, 1024);
  return {
    failure,
    forward(first: string, headers: Headers) {
      return (
        failure ?? options.charge(Math.max(0, relayHeaderBytes(first, headers) - receivedBytes))
      );
    },
  };
}
export class RelayResponseRefused extends Error {
  constructor(readonly failure: EgressChargeFailure) {
    super("Relay response refused");
  }
}
export class RelayResponseTooLarge extends Error {
  constructor(readonly maxBytes: number) {
    super(`Relay response too large (exceeds ${maxBytes} bytes)`);
    this.name = "RelayResponseTooLarge";
  }
}
/** Owns header-first accounting, charge-before-size ordering and the EOF fence. */
export function readRelayResponse(
  response: Response,
  options: {
    charge(count: number): EgressChargeFailure | undefined;
    remaining(): number;
    maxBytes?: number;
    pendingRecording?: () => Iterable<Promise<void>>;
  },
) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
    size = 0;
  const received = (count: number) => chargeReceivedBytes(count, options);
  const headerFailure = readReceivedHead(
    `HTTP/1.1 ${response.status} ${response.statusText}`,
    [...response.headers].flat(),
    options,
    1024,
  );
  const fence = () => options.charge(0);
  const deliver = (send: () => void) => {
    const failure = fence();
    if (failure) return failure;
    send();
    return undefined;
  };
  return {
    headerFailure,
    fence,
    deliver,
    async read(): Promise<ReadableStreamReadResult<Uint8Array> & { deliver: typeof deliver }> {
      if (headerFailure) throw new RelayResponseRefused(headerFailure);
      reader ??= response.body?.getReader();
      const next = reader ? await reader.read() : { done: true as const, value: undefined };
      for (const pending of options.pendingRecording?.() ?? []) await pending;
      const failure = next.done ? fence() : received(next.value.byteLength + 16);
      if (failure) throw new RelayResponseRefused(failure);
      if (!next.done) {
        size += next.value.byteLength;
        if (options.maxBytes !== undefined && size > options.maxBytes)
          throw new RelayResponseTooLarge(options.maxBytes);
      }
      return next.done
        ? { done: true, value: undefined, deliver }
        : { done: false, value: next.value, deliver };
    },
    async cancel() {
      try {
        if (reader) await reader.cancel();
        else await response.body?.cancel();
      } finally {
        reader?.releaseLock();
        reader = undefined;
      }
    },
    release() {
      reader?.releaseLock();
      reader = undefined;
    },
  };
}
