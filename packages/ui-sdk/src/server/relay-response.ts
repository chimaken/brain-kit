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

/** One request's place in a relay: its request bytes held against the aggregate cap, and its exit. */
export interface RelaySlot {
  /** Hold `bytes` more; false, holding nothing more, when the relay's aggregate cap would be passed. */
  reserve(bytes: number): boolean;
  /** Release this request's held bytes once the upstream has its body. */
  free(): void;
  /** Leave the relay; runs once, later calls do nothing. */
  leave(): void;
}

/**
 * The requests one relay serves at once and the request bytes it holds across
 * them: host memory a worker cannot grow. Both relays enforce theirs this way.
 */
export function relayCapacity(maxRequests: number, maxBufferedBytes: number) {
  let active = 0,
    buffered = 0;
  const idle = new Set<() => void>();
  return {
    /** A slot, or undefined when `maxRequests` are already in flight. */
    enter(): RelaySlot | undefined {
      if (active >= maxRequests) return undefined;
      active++;
      let held = 0,
        left = false;
      const free = () => {
        buffered -= held;
        held = 0;
      };
      return {
        reserve(bytes) {
          if (buffered + bytes > maxBufferedBytes) return false;
          buffered += bytes;
          held += bytes;
          return true;
        },
        free,
        leave() {
          if (left) return;
          left = true;
          free();
          active--;
          if (active === 0) for (const wake of idle) wake();
        },
      };
    },
    /** Resolves once no request is in flight, or after `ms`, whichever comes first. */
    async settled(ms: number): Promise<void> {
      if (active === 0) return;
      let wake!: () => void;
      const settled = new Promise<void>((resolve) => {
        wake = resolve;
        idle.add(wake);
      });
      await Promise.race([settled, Bun.sleep(ms)]);
      idle.delete(wake);
    },
  };
}

/**
 * Replace every occurrence of `secret` in a byte stream with `[redacted]`,
 * including one split across chunks. Only a chunk's tail that could still
 * start a match is held for the next chunk, so a stream whose chunks end
 * elsewhere (an SSE event's blank line) is never delayed.
 */
export function keyScrubber(secret: string): (chunk: Uint8Array, final: boolean) => Uint8Array {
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
    let keep = final ? 0 : Math.min(rest.byteLength, needle.byteLength - 1);
    while (keep > 0 && !needle.subarray(0, keep).equals(rest.subarray(rest.byteLength - keep)))
      keep--;
    parts.push(rest.subarray(0, rest.byteLength - keep));
    carry = Buffer.from(rest.subarray(rest.byteLength - keep));
    return new Uint8Array(Buffer.concat(parts));
  };
}
