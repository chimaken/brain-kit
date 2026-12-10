import { useCallback, useEffect, useSyncExternalStore } from "react";
import { z } from "zod";
import type { BrainUiRoot } from "../root.js";
import { useBrainUiRoot } from "../root-context.js";
import { ApiRequestError } from "./api-client.js";

/*
 * A chat's recorded Gmail inverses as this screen knows them (#4217, #5599):
 * one record per chat and root, shared by every turn journal of the chat and
 * by the chat's list of changes that may have happened, and kept while they
 * unmount and mount again. It holds the host's latest readable listing, each
 * inverse's last refusal on this screen, and the undos this screen has
 * running, so a journal opened while an undo's request is in flight shows it
 * running instead of offering it again. Every read takes the next revision,
 * and only the latest read's answer is applied.
 *
 * No request strands the record (#5599). A read is cancelled at its deadline
 * and counts as failed; one in flight when the last component showing the
 * chat's undo goes is abandoned, so the next one reads afresh. An undo whose
 * answer does not come in time may have run, and is never posted again from
 * here. An undo's hold (its running entry) is released only once a read
 * started after its answer came, or was given up on, has settled (as a
 * listing, or as the failed check that holds every Undo back), or by any
 * listing that shows it finished: a read a newer one overtook releases
 * nothing.
 *
 * The listing is read when a journal with Google rows or the chat's list
 * appears, after every undo whatever it answered, just after the earliest
 * live inverse's `expiresAt`, and, while the host lists an undo running that
 * this screen did not start, again after a growing pause until it has
 * finished. Nothing is read while nothing on screen shows the chat's undo.
 */

const ids = z.array(z.string());
const UNKNOWN_CHANGE = z.object({
  inverseId: z.string(),
  operation: z.string(),
  cause: z.enum(["write", "undo"]),
  expired: z.boolean(),
  messageIds: ids,
  draftIds: ids,
  unnamedDraft: z.boolean(),
});
/** What this screen takes from the host's listing; anything else in it is ignored. */
const LISTING = z.object({
  inverses: z.array(
    z.object({
      inverseId: z.string().min(1),
      callId: z.string().min(1),
      expiresAt: z.number().optional(),
      undo: z.object({ available: z.boolean(), reason: z.string().nullable() }),
    }),
  ),
  unknown: z.object({ changes: z.array(UNKNOWN_CHANGE) }),
});
const RESULT = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.object({ message: z.string().min(1) }) }),
]);
type GoogleUndoListingView = z.infer<typeof LISTING>;

/** An answer that does not parse, or throws as it is read, is no answer (#5394). */
function parsed<T>(schema: z.ZodType<T>, answer: unknown): T | null {
  try {
    const result = schema.safeParse(answer);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** Shown on the row when the undo's answer never arrived or could not be read: it may have run. */
const UNDO_ANSWER_LOST =
  "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";

/** Not the Google owner, not this chat's, or a host without the routes: undo is not offered here. */
const NOT_OFFERED = new Set([401, 403, 404]);
/** How long after the earliest live inverse's `expiresAt` the listing is read again: the host's clock may run behind. */
const EXPIRY_GRACE_MS = 250;
/** The first pause before reading again while the host lists an undo running that this screen did not start; it doubles. */
const RUNNING_RECHECK_MS = 1_000;
const MAX_RUNNING_RECHECK_MS = 30_000;
/** The largest delay a timer takes. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * How long a listing read may take before it is cancelled and counts as
 * failed: a read of the host's own records, given the deadline of the
 * tracker's recovery read (`RECOVERY_READ_TIMEOUT_MS`,
 * `lib/tracker-client.ts`). A watchdog, not a timing the screen promises.
 */
const READ_DEADLINE_MS = 10_000;
/**
 * How long an undo's answer is waited for before it may have run: a request
 * the host answers by calling Gmail, given the deadline of a Gmail message's
 * detail request (`DETAIL_CALL_TIMEOUT_MS`, `lib/gmail-details.ts`). A
 * watchdog, not a timing the screen promises.
 */
const UNDO_DEADLINE_MS = 20_000;
/** What a request that outlived its deadline answers: nothing waits for it any more. */
const LATE = Symbol("late");

/** The request `start` makes, or `LATE` once `ms` have passed; `onLate` runs first. A throw is its rejection. */
function within<T>(
  start: () => Promise<T>,
  ms: number,
  onLate: () => void = () => {},
): { answer: Promise<T | typeof LATE>; stop: () => void } {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    deadline = setTimeout(() => {
      onLate();
      resolve(LATE);
    }, ms);
  });
  const answer = Promise.race([new Promise<T>((resolve) => resolve(start())), late]);
  return { answer, stop: () => clearTimeout(deadline) };
}

interface GoogleUndoView {
  /** The host's latest readable listing, kept when a later read fails; null until one is read. */
  listing: GoogleUndoListingView | null;
  /**
   * Whether the host offers undo here: false while the latest read, before
   * any listing, was turned away as not this owner's, not this chat's, or not
   * a route it has (401, 403, 404); null until a read says, and again once a
   * later read before any listing fails for another reason.
   */
  offered: boolean | null;
  /** The latest read failed for any other reason: the last word is in doubt, and nothing offers Undo. */
  unverified: boolean;
  /** Each inverse's last refusal on this screen, by inverse id. */
  refusals: Readonly<Record<string, string>>;
  /**
   * The inverses whose undo this screen has running: its request is in
   * flight, or no listing read since its answer has settled yet.
   */
  running: readonly string[];
}

const EMPTY: GoogleUndoView = Object.freeze({
  listing: null,
  offered: null,
  unverified: false,
  refusals: Object.freeze({}),
  running: Object.freeze([]) as readonly string[],
});

/** One listing read in flight. */
interface Read {
  revision: number;
  /** Cancels its request: overtaken, abandoned, or past its deadline. */
  controller: AbortController;
  stop: () => void;
}

/** One undo this screen has running, held until a listing says where it stands. */
interface Hold {
  /** Settles every press of it once the hold is released. */
  done: Promise<void>;
  release: () => void;
  /** The revision of the read started once its answer came or was given up on; null until then. */
  after: number | null;
  /** What its answer said, drawn on its row once the hold is released: null once it ran. */
  refusal: string | null;
}

interface ChatUndo {
  root: BrainUiRoot;
  sessionId: string;
  view: GoogleUndoView;
  listeners: Set<() => void>;
  revision: number;
  reading: Read | null;
  undos: Map<string, Hold>;
  timer: ReturnType<typeof setTimeout> | null;
  /** Consecutive reads that found an undo running which this screen did not start. */
  runningChecks: number;
  /** Expiries already past when read again: each is read again once, whatever the host's clock says. */
  expiriesChecked: Set<number>;
}

const chats = new WeakMap<BrainUiRoot, Map<string, ChatUndo>>();

function chatUndo(root: BrainUiRoot, sessionId: string): ChatUndo {
  let byChat = chats.get(root);
  if (!byChat) chats.set(root, (byChat = new Map()));
  let chat = byChat.get(sessionId);
  if (!chat) {
    chat = {
      root,
      sessionId,
      view: EMPTY,
      listeners: new Set(),
      revision: 0,
      reading: null,
      undos: new Map(),
      timer: null,
      runningChecks: 0,
      expiriesChecked: new Set(),
    };
    byChat.set(sessionId, chat);
  }
  return chat;
}

function update(chat: ChatUndo, patch: Partial<GoogleUndoView>) {
  chat.view = { ...chat.view, ...patch };
  schedule(chat);
  for (const listener of [...chat.listeners]) listener();
}

/** The next read this chat's listing waits for, while anything shows it: an expiry, or an undo running elsewhere. */
function schedule(chat: ChatUndo) {
  if (chat.timer) clearTimeout(chat.timer);
  chat.timer = null;
  const inverses = chat.view.listing?.inverses ?? [];
  if (chat.listeners.size === 0 || inverses.length === 0) return;
  const now = Date.now();
  const expiries = inverses
    .filter((entry) => entry.undo.available && typeof entry.expiresAt === "number")
    .map((entry) => entry.expiresAt!)
    .filter((at) => at > now || !chat.expiriesChecked.has(at));
  const elsewhere = inverses.some(
    (entry) => entry.undo.reason === "undo_running" && !chat.undos.has(entry.inverseId),
  );
  if (!elsewhere) chat.runningChecks = 0;
  let wait = expiries.length ? Math.max(0, Math.min(...expiries) - now) + EXPIRY_GRACE_MS : null;
  if (elsewhere) {
    const recheck = Math.min(RUNNING_RECHECK_MS * 2 ** chat.runningChecks, MAX_RUNNING_RECHECK_MS);
    wait = wait === null ? recheck : Math.min(wait, recheck);
  }
  if (wait === null) return;
  chat.timer = setTimeout(
    () => {
      chat.timer = null;
      const at = Date.now();
      for (const expiry of expiries) if (expiry <= at) chat.expiriesChecked.add(expiry);
      if (elsewhere) chat.runningChecks++;
      void readGoogleUndo(chat.root, chat.sessionId, { fresh: true });
    },
    Math.min(wait, MAX_TIMER_MS),
  );
}

/**
 * Cancels the read in flight, if any. Its answer is never applied: a read
 * that overtakes it takes the next revision, and one that abandons it moves
 * the revision on.
 */
function endRead(chat: ChatUndo) {
  const read = chat.reading;
  if (!read) return;
  chat.reading = null;
  read.stop();
  read.controller.abort();
}

/** Whether the listing shows the inverse's undo over: it lists it, offers no Undo, and is not running it. */
function finished(listing: GoogleUndoListingView, inverseId: string): boolean {
  const entry = listing.inverses.find((candidate) => candidate.inverseId === inverseId);
  return entry !== undefined && !entry.undo.available && entry.undo.reason !== "undo_running";
}

/**
 * Applies the latest read's outcome. A listing replaces the last; a read
 * turned away before any listing says undo is not offered here; any other
 * failure keeps the last listing and marks it unverified, and replaces an
 * earlier "not offered" with the failed check. Each undo's hold is released
 * once a read started after its answer has settled, or when the listing shows
 * it finished, which wins over a request still in flight.
 */
function applyRead(
  chat: ChatUndo,
  revision: number,
  listing: GoogleUndoListingView | null,
  error: unknown,
) {
  const patch: Partial<GoogleUndoView> = listing
    ? { listing, offered: true, unverified: false }
    : chat.view.listing === null &&
        error instanceof ApiRequestError &&
        NOT_OFFERED.has(error.status)
      ? { offered: false, unverified: false }
      : { offered: chat.view.listing === null ? null : true, unverified: true };
  const refusals = { ...chat.view.refusals };
  const released: Hold[] = [];
  for (const [inverseId, hold] of chat.undos) {
    const fresh = hold.after !== null && hold.after <= revision;
    if (!fresh && !(listing && finished(listing, inverseId))) continue;
    if (fresh && hold.refusal !== null) refusals[inverseId] = hold.refusal;
    else delete refusals[inverseId];
    chat.undos.delete(inverseId);
    released.push(hold);
  }
  update(chat, { ...patch, refusals, running: [...chat.undos.keys()] });
  for (const hold of released) hold.release();
}

/**
 * Reads the chat's listing and returns the read's revision. A read already
 * in flight answers for this one unless `fresh`, which an undo and a timer ask
 * for: what they wait for may have changed since that read left, so the read
 * in flight is cancelled. A read past its deadline is cancelled and counts as
 * failed. It never throws.
 */
function readGoogleUndo(
  root: BrainUiRoot,
  sessionId: string,
  { fresh = false }: { fresh?: boolean } = {},
): number {
  const chat = chatUndo(root, sessionId);
  if (!fresh && chat.reading) return chat.reading.revision;
  endRead(chat);
  const revision = ++chat.revision;
  const controller = new AbortController();
  const { answer, stop } = within(
    () => root.api.listGoogleInverses(sessionId, controller.signal),
    READ_DEADLINE_MS,
    () => controller.abort(),
  );
  const read: Read = { revision, controller, stop };
  chat.reading = read;
  void answer
    .then(
      (value) =>
        value === LATE
          ? { listing: null, error: LATE }
          : { listing: parsed(LISTING, value), error: null as unknown },
      (error: unknown) => ({ listing: null, error }),
    )
    .then(({ listing, error }) => {
      stop();
      if (chat.reading === read) chat.reading = null;
      // Overtaken by a newer read, or abandoned: no answer, and it releases no hold.
      if (chat.revision !== revision) return;
      applyRead(chat, revision, listing, error);
    });
  return revision;
}

/**
 * The undo's refusal for its row, or null once it ran: the host's words for
 * `ok: false`, a 4xx's message (it ran nothing), and for an answer lost,
 * unreadable or not in by its deadline, that it may have run. Never rejects.
 */
async function undoAnswer(
  root: BrainUiRoot,
  sessionId: string,
  inverseId: string,
): Promise<string | null> {
  const { answer, stop } = within(
    () => root.api.undoGoogleInverse(sessionId, inverseId),
    UNDO_DEADLINE_MS,
  );
  try {
    const result = await answer;
    // No answer in time: it may have run, and it is never posted again from here.
    if (result === LATE) return UNDO_ANSWER_LOST;
    const read = parsed(RESULT, result);
    return read === null ? UNDO_ANSWER_LOST : read.ok ? null : read.error.message;
  } catch (reason) {
    return reason instanceof ApiRequestError && reason.status >= 400 && reason.status < 500
      ? reason.message
      : UNDO_ANSWER_LOST;
  } finally {
    stop();
  }
}

/**
 * Posts one undo and settles once its hold is released: once a listing read
 * after its answer came (or was given up on) has settled, its refusal then
 * kept for its row, or once any listing shows it finished, the listing's word
 * then standing for it and a later answer ignored. While it runs, every
 * journal of the chat shows the inverse running; a second press anywhere joins
 * it rather than posting again.
 */
export function undoGoogleInverse(
  root: BrainUiRoot,
  sessionId: string,
  inverseId: string,
): Promise<void> {
  const chat = chatUndo(root, sessionId);
  const running = chat.undos.get(inverseId);
  if (running) return running.done;
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold: Hold = { done, release, after: null, refusal: null };
  chat.undos.set(inverseId, hold);
  update(chat, { running: [...chat.undos.keys()] });
  void undoAnswer(root, sessionId, inverseId).then((refusal) => {
    // A listing already showed it finished: that word stands.
    if (chat.undos.get(inverseId) !== hold) return;
    hold.refusal = refusal;
    hold.after = readGoogleUndo(root, sessionId, { fresh: true });
  });
  return done;
}

/**
 * The chat's undo as this screen knows it, read when `wanted` first holds for
 * this component and whenever `trigger` changes while it does. Subscribing
 * keeps its timers running; the last component to unsubscribe stops them.
 */
export function useGoogleUndo(
  sessionId: string | null,
  wanted: boolean,
  trigger?: unknown,
): GoogleUndoView {
  const root = useBrainUiRoot();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!sessionId || !wanted) return () => {};
      const chat = chatUndo(root, sessionId);
      chat.listeners.add(listener);
      if (chat.listeners.size === 1) schedule(chat);
      return () => {
        chat.listeners.delete(listener);
        if (chat.listeners.size > 0) return;
        if (chat.timer) clearTimeout(chat.timer);
        chat.timer = null;
        // Nothing shows the chat's undo now: a read in flight is abandoned, so
        // whatever shows it next reads afresh instead of joining it.
        if (chat.reading) {
          endRead(chat);
          chat.revision++;
        }
      };
    },
    [root, sessionId, wanted],
  );
  const view = useSyncExternalStore(subscribe, () =>
    sessionId && wanted ? chatUndo(root, sessionId).view : EMPTY,
  );
  useEffect(() => {
    if (sessionId && wanted) void readGoogleUndo(root, sessionId);
  }, [root, sessionId, wanted, trigger]);
  return view;
}
