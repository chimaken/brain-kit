/**
 * A handoff destination's link to its source (#61), and with it what the
 * destination inherited: the source's Google marks (#5547) and note record
 * (#5126), read once when the handoff starts (`handoffProvenance`), so a
 * write or its retry never depends on the source's rows by then (#5612 part
 * A2's review F3). It is written once the runtime names the destination
 * (`recordHandoff`, `./session-catalog-writes.ts`). Until a write records it,
 * the destination holds what its summary may quote with no Google mark, so
 * its retained Google text would skip the training admission (#5612 item 16).
 *
 * Fail closed for that destination only. Every entry point that hands its
 * history to a provider applies one rule (`refuseUnlinkedHandoff`): its slot
 * turns, a summary or a new handoff from it (`./handoff.ts`), and opening the
 * live provider (`./conversation.ts`). Each waits, bounded and cancellable
 * with its caller, for the write in flight, retries one that failed or
 * stalled, and is refused, with a stable reason, only while no write has
 * recorded the link; it recovers by itself. Meanwhile the destination counts
 * as holding what it inherited (`handoffInherits`). The hold lives in the
 * process; after a restart the destination is found again from what is
 * durable (its first message's recorded `handoff` source with no link,
 * `unlinkedHandoff` in `./session-catalog.ts`), and with no snapshot left it
 * is marked as holding Google data from an unknown account, never as clean.
 * The source and every other chat run as before.
 */
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import type { WsHost } from "./host.js";
import type { HandoffProvenance } from "./session-catalog-writes.js";
import type { HandoffLink } from "./turns.js";

/** Why a handoff destination's turn is refused while its link is not recorded. */
const HANDOFF_UNLINKED_REASON =
  "The server couldn't record which chat this one was handed off from, and that record carries what the earlier chat holds, so this chat can't continue yet. Send your message again to retry.";

/** Why a turn is refused when the host cannot tell whether its chat is such a destination. */
const HANDOFF_UNCHECKED_REASON =
  "The server couldn't check whether this chat was handed off from another one, so it can't continue yet. Send your message again to retry.";

/**
 * The longest a caller waits for a destination's link write before it is
 * refused (#5612 part A2's review F4), unless the host's turn timeout is
 * shorter. The write may still land; the next caller retries.
 */
const HANDOFF_LINK_WAIT_MS = 10_000;

/** Links whose last wait ran out while their write was still pending: the next caller writes again. */
const stalled = new WeakSet<HandoffLink>();

/** What a destination inherits when nothing says what its source held: an account the host did not record. */
function unknownProvenance(at = Date.now()): HandoffProvenance {
  return { marks: [{ account: "", markedAt: at }], prints: [] };
}

/** What a handoff from `sourceSessionId` inherits now; a read that fails inherits an unknown account. */
export function handoffProvenance(
  host: Pick<WsHost, "catalog">,
  sourceSessionId: string,
): HandoffProvenance {
  try {
    const read = host.catalog.handoffProvenance?.(sourceSessionId);
    if (read) return read;
  } catch {
    /* Unknown: never clean. */
  }
  return unknownProvenance();
}

/**
 * The accounts a chat holds Google data from that no mark of its own records
 * yet: a held link's inheritance, or an unknown one for a destination found
 * again after a restart. Empty for every other chat. Throws when the durable
 * check cannot be read.
 */
export function handoffInherits(
  host: Pick<WsHost, "catalog" | "coordinator">,
  sessionId: string,
): readonly string[] {
  const link = host.coordinator.handoffLinks.get(sessionId);
  if (link) return link.inherited.marks.map((mark) => mark.account);
  return host.catalog.unlinkedHandoff?.(sessionId) === true ? [""] : [];
}

/** One write of a destination's link; a write that throws counts as not recorded. */
export function writeHandoffLink(
  host: Pick<WsHost, "catalog">,
  sessionId: string,
  link: Pick<HandoffLink, "handoffId" | "sourceSessionId" | "sourceTurns" | "inherited">,
): Promise<boolean> {
  try {
    if (link.sourceSessionId === null) {
      const unknown = host.catalog.recordUnknownHandoff;
      return unknown
        ? unknown.call(host.catalog, sessionId).catch(() => false)
        : Promise.resolve(false);
    }
    const record = host.catalog.recordHandoff;
    if (!record) return Promise.resolve(false);
    return record
      .call(
        host.catalog,
        sessionId,
        link.handoffId,
        link.sourceSessionId,
        link.sourceTurns,
        link.inherited,
      )
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/** `recorded`, or undefined once `ms` pass or `signal` aborts. */
async function within(
  recorded: Promise<boolean>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean | undefined> {
  if (signal?.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    onAbort = () => resolve(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([recorded, expired]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Before `sessionId`'s history is handed to a provider: undefined once its
 * link is recorded (or it is no handoff destination waiting for one),
 * otherwise the refusal. A write in flight is waited for, at most
 * `HANDOFF_LINK_WAIT_MS` (or the host's turn timeout, if shorter) and never
 * past `signal`; one that failed, or stalled past an earlier wait, is retried.
 */
export async function refuseUnlinkedHandoff(
  host: Pick<WsHost, "catalog" | "coordinator" | "log"> & Partial<Pick<WsHost, "turnTimeoutMs">>,
  sessionId: string | null | undefined,
  signal?: AbortSignal,
): Promise<Error | undefined> {
  if (!sessionId) return undefined;
  let link = host.coordinator.handoffLinks.get(sessionId);
  if (!link) {
    // After a restart: found again from what is durable, with no snapshot left.
    let unlinked: boolean;
    try {
      unlinked = host.catalog.unlinkedHandoff?.(sessionId) === true;
    } catch {
      return new BackendRequestError(HANDOFF_UNCHECKED_REASON);
    }
    if (!unlinked) return undefined;
    link = {
      handoffId: "",
      sourceSessionId: null,
      sourceTurns: null,
      inherited: unknownProvenance(),
      recorded: Promise.resolve(false),
    };
    host.coordinator.holdHandoffLink(sessionId, link);
  }
  const ms = Math.min(HANDOFF_LINK_WAIT_MS, host.turnTimeoutMs ?? HANDOFF_LINK_WAIT_MS);
  const deadline = Date.now() + ms;
  let recorded = stalled.has(link) ? false : await within(link.recorded, ms, signal);
  if (recorded === false) {
    const retried: HandoffLink = { ...link, recorded: writeHandoffLink(host, sessionId, link) };
    host.coordinator.holdHandoffLink(sessionId, retried);
    link = retried;
    recorded = await within(retried.recorded, Math.max(0, deadline - Date.now()), signal);
  }
  if (recorded !== true) {
    if (recorded === undefined) stalled.add(link);
    host.log.emit({
      severityText: "WARN",
      body:
        recorded === undefined
          ? "handoff link write still pending; the destination's turn was refused"
          : "handoff link still not recorded; the destination's turn was refused",
      attributes: { "session.id": sessionId, "handoff.id": link.handoffId },
    });
    return new BackendRequestError(HANDOFF_UNLINKED_REASON);
  }
  host.coordinator.releaseHandoffLink(sessionId, link);
  link.onRecorded?.();
  return undefined;
}
