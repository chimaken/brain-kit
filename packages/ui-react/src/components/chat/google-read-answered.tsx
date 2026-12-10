/**
 * Google read requests the host answered without a card, and the chat's read
 * grants (#5215; #4207's records and routes, the 2026-12-02 session-grant
 * ruling).
 *
 * While a session grant holds, or once a search has run, the host answers
 * Google's read requests with Allow once and records each answer. Google's
 * elicitation guide still wants every request shown, so each record is a line
 * in the transcript, or an entry in one, at the end of the turn it belongs
 * to. A record that names its causing call (`sourceToolUseId`, #5343) shares
 * the kit's grouped line with that call's other records ("Google asked to
 * read 3 threads: allowed with the search"); the id alone decides, so records
 * of two calls never share a line however alike they are. One call's records
 * that the kit cannot draw as one line (another tool, or another answerer)
 * are a line of their own, and a record that names no call is a line by
 * itself: this client never infers a call. The records are session-only
 * display data: they live beside the transcript's messages, never in one, so
 * nothing this client sends the host can carry Google's dialog.
 *
 * The chat's live grants are listed beside its network grants, and each
 * grant ends from its list row or from a line it answered: one press, one
 * call to the host's end route. Only the host's latest successful list is
 * shown as live; after a failed read, or an End the host may have acted on
 * although its answer was lost or was an error other than a 4xx, the rows
 * say they are unconfirmed until a read succeeds.
 */
import { useEffect, useMemo, useRef } from "react";
import { z } from "zod";
import {
  GoogleReadAnsweredLine,
  GoogleReadGrantList,
  type GoogleReadGrant,
  type GoogleReadGrantState,
} from "@schlessera/brain-ui-kit";
import {
  GOOGLE_READ_OPERATIONS,
  type GoogleReadAnswered,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import type { BrainUiRoot } from "../../root.js";
import type { ActivityState } from "../../stores/activity-store-types.js";
import {
  activeChat,
  useChatStore,
  type GoogleReadGrantRow,
  type SessionChat,
} from "../../stores/chat-store.js";
import { gmailDate } from "./renderers/gmail-mapping.js";

/**
 * Ends one grant, once: a press while that end is on its way, or after it
 * was answered, sends nothing and reports nothing. An End turned away with a
 * 4xx did not end the grant: it is live again, with the control there to
 * press again. An End whose answer was lost (unreadable or unreachable), or
 * that was answered with any other error status (`turnedAway`), may have
 * ended it, so the list is read again, and until a read succeeds nothing in
 * it shows as live or offers an end (#5439, #5454). Either way the failure
 * reports its kind (#5424).
 */
async function endGoogleReadGrant(
  root: BrainUiRoot,
  sessionId: string,
  grantId: string,
): Promise<void> {
  const chat = root.stores.chat;
  const view = chat.getState().googleReadGrants[sessionId];
  if (view?.ending.includes(grantId) || view?.ended.some((row) => row.id === grantId)) return;
  chat.getState().markGoogleReadGrant(sessionId, grantId, "ending");
  try {
    // `ended: false` is a grant that had already lapsed: ended all the same.
    await root.api.endGoogleReadGrant(sessionId, grantId);
  } catch (reason) {
    const failure = readFailure(reason);
    const lost = failure !== "refused" || !turnedAway(reason);
    if (lost) {
      doubtedEnds(root, sessionId).add(grantId);
      chat.getState().markGoogleReadGrantsUnverified(sessionId);
    }
    chat.getState().markGoogleReadGrant(sessionId, grantId, "live");
    reportEndFailure(root, failure);
    if (lost) refreshGoogleReadGrants(root, sessionId);
    return;
  }
  chat.getState().markGoogleReadGrant(sessionId, grantId, "ended");
  refreshGoogleReadGrants(root, sessionId);
}

/**
 * Whether a refused End was turned away before the host acted on it (#5454).
 * Only a 4xx says so. A 5xx can come from a proxy that gave up waiting while
 * the host ended the grant, and this client cannot tell it from the host's
 * own. Any other status, or one that throws as it is read, says nothing
 * either way. `readFailure` still sorts each of them as refused, so its
 * report is the same.
 */
function turnedAway(reason: unknown): boolean {
  try {
    const { status } = reason as { status?: unknown };
    return typeof status === "number" && status >= 400 && status < 500;
  } catch {
    return false;
  }
}

/** The latest read issued per root and session: only its answer may change the list. */
const latestReads = new WeakMap<BrainUiRoot, Map<string, number>>();

/**
 * The grants per root and session whose End lost its answer (#5439) or was
 * answered with a status other than a 4xx (#5454): the host may have ended
 * each one, or may still hold it. The next list applied decides. A grant it
 * still names is live; one it no longer names is ended.
 */
const endsInDoubt = new WeakMap<BrainUiRoot, Map<string, Set<string>>>();

function doubtedEnds(root: BrainUiRoot, sessionId: string): Set<string> {
  const sessions = endsInDoubt.get(root) ?? new Map<string, Set<string>>();
  endsInDoubt.set(root, sessions);
  const doubted = sessions.get(sessionId) ?? new Set<string>();
  sessions.set(sessionId, doubted);
  return doubted;
}

/**
 * Ends each grant in doubt that a list the host answered no longer names. It
 * runs before that list is applied, so an ended row keeps what the host last
 * listed for it.
 */
function settleEndsInDoubt(
  root: BrainUiRoot,
  sessionId: string,
  grants: readonly GoogleReadGrantRow[],
): void {
  const doubted = endsInDoubt.get(root)?.get(sessionId);
  if (!doubted) return;
  endsInDoubt.get(root)!.delete(sessionId);
  for (const id of doubted)
    if (!grants.some((g) => g.id === id))
      root.stores.chat.getState().markGoogleReadGrant(sessionId, id, "ended");
}

/**
 * How a list read (#5401) or an End (#5424) failed, by the shape of the
 * failure, not its cause: an error with a status (refused); an answer that is
 * not a list this client can trust, or a `SyntaxError` (unreadable); any
 * other rejection (unreachable). Unreachable is the fallback, so its words
 * claim no cause. An `AbortError` lands there without this client knowing
 * why the request was cancelled.
 */
type ReadFailure = "refused" | "unreadable" | "unreachable";

/** What each kind of failure reports through the connection store, worded as the composer's `CHAT_NOT_SENT` is (`composer.tsx`). */
const READ_FAILURE_REPORTS: Record<ReadFailure, { code: string; message: string }> = {
  refused: {
    code: "GOOGLE_READ_GRANTS_REFUSED",
    message: "The request for this chat's Google read grants was answered with an error.",
  },
  unreadable: {
    code: "GOOGLE_READ_GRANTS_UNREADABLE",
    message: "The list of this chat's Google read grants could not be read.",
  },
  unreachable: {
    code: "GOOGLE_READ_GRANTS_UNREACHABLE",
    message: "This chat's Google read grants could not be checked.",
  },
};

/**
 * The failures already reported per root and session, beside `latestReads`:
 * each kind is reported once, until a read for that session succeeds.
 */
const reportedReadFailures = new WeakMap<BrainUiRoot, Map<string, Set<ReadFailure>>>();

/**
 * Sorts a rejected read or End. `requestResponse` (`lib/api-client.ts`) throws
 * `ApiRequestError` for an error status and lets a network failure through
 * as it is. A 2xx body that is not JSON fails in `Response.json()` with a
 * `SyntaxError`: what came back could not be read. An api passed to the root
 * can throw a `SyntaxError` for its own reasons; it is sorted the same way,
 * and the words claim no more than that. A reason that throws as
 * it is examined is one this client cannot place. An error status is
 * recognised by its name and status, as `createRoot` (`root.ts`) recognises
 * a 401, so one from another copy of this client is still refused.
 */
function readFailure(reason: unknown): ReadFailure {
  try {
    if (reason instanceof Error && reason.name === "ApiRequestError" && "status" in reason)
      return "refused";
    if (reason instanceof SyntaxError) return "unreadable";
  } catch {
    /* fall through */
  }
  return "unreachable";
}

/**
 * Reports a failed latest read once per root, session and kind, the way
 * `ToolRendererBoundary` (`tool-renderer-boundary.tsx`) reports a failed
 * renderer once. It runs after the list is marked unverified, and the report
 * is guarded as the read is: a report that throws can never undo that mark
 * or escape the handler. A report that threw still counts as made.
 */
function reportReadFailure(root: BrainUiRoot, sessionId: string, failure: ReadFailure): void {
  const sessions = reportedReadFailures.get(root) ?? new Map<string, Set<ReadFailure>>();
  reportedReadFailures.set(root, sessions);
  const reported = sessions.get(sessionId) ?? new Set<ReadFailure>();
  sessions.set(sessionId, reported);
  if (reported.has(failure)) return;
  reported.add(failure);
  const { code, message } = READ_FAILURE_REPORTS[failure];
  try {
    root.stores.connection.getState().reportError(code, message);
  } catch {
    /* the list already says it could not check */
  }
}

/**
 * What each kind of failed End reports. An End's 2xx answer is unreadable
 * only when its body is not JSON: what it decodes to is not checked.
 */
const END_FAILURE_REPORTS: Record<ReadFailure, { code: string; message: string }> = {
  refused: {
    code: "GOOGLE_READ_GRANT_END_REFUSED",
    message: "The request to end this chat's Google read grant was answered with an error.",
  },
  unreadable: {
    code: "GOOGLE_READ_GRANT_END_UNREADABLE",
    message: "The answer to ending this chat's Google read grant could not be read.",
  },
  unreachable: {
    code: "GOOGLE_READ_GRANT_END_UNREACHABLE",
    message: "Ending this chat's Google read grant could not be confirmed.",
  },
};

/**
 * Reports a failed End on every press, as the composer reports each failed
 * send (`CHAT_NOT_SENT`, `composer.tsx`). It runs after the grant is no longer
 * marked ending, and before any read of the list it starts, and is guarded: a
 * report that throws can never undo that, stop that read or escape the press.
 * The failure was sorted by `readFailure`, which is guarded too. It leaves the
 * list's own reports (`reportedReadFailures`) alone.
 */
function reportEndFailure(root: BrainUiRoot, failure: ReadFailure): void {
  const { code, message } = END_FAILURE_REPORTS[failure];
  try {
    root.stores.connection.getState().reportError(code, message);
  } catch {
    /* the End is ready to press again, or the list is read again */
  }
}

/** An epoch-millisecond time a `Date` can hold: the list formats each one it draws. */
const grantTime = z.number().min(-8.64e15).max(8.64e15);

/**
 * A list answer this client applies (#5394). It is checked here, where it is
 * used, so it holds for whatever a root's api answers: the default client, or
 * one an embedder passed in. Every row is checked, and one that fails fails
 * the whole answer: dropping only the bad row would confirm the rest while a
 * grant the host holds went unshown. Fields this client does not know are
 * ignored, so a newer host may add one.
 */
const GRANT_LIST = z.object({
  grants: z.array(
    z.object({
      id: z.string(),
      operation: z.enum(GOOGLE_READ_OPERATIONS),
      grantedAt: grantTime,
      expiresAt: grantTime,
      answeredCount: z.number().int().nonnegative(),
      limit: z.number().int().nonnegative(),
    }) satisfies z.ZodType<GoogleReadGrantRow>,
  ),
});

/**
 * Reads the host's list. Every trigger (the panel's, the lapse timer's, the
 * one after an End or after an End in doubt) comes through
 * here, and each read takes the next revision for its root and session: an
 * answer is applied only while its read is still the latest one issued, so
 * an older answer arriving late never undoes a newer one. A success is the
 * host's current word, and decides each End in doubt (`endsInDoubt`); a
 * failure (not the Google owner, an older host, storage down, the network,
 * or an answer that is not a list of well-formed rows or throws as it is
 * read, #5394) leaves what the list last said as unverified evidence:
 * nothing in it shows as live or offers an end until a read succeeds again.
 * A failed latest read also reports its kind once (#5401); a success lets
 * each kind report again. An older answer reports nothing and resets nothing.
 */
function refreshGoogleReadGrants(root: BrainUiRoot, sessionId: string): void {
  const reads = latestReads.get(root) ?? new Map<string, number>();
  latestReads.set(root, reads);
  const revision = (reads.get(sessionId) ?? 0) + 1;
  reads.set(sessionId, revision);
  const latest = () => reads.get(sessionId) === revision;
  const failed = (failure: ReadFailure) => {
    root.stores.chat.getState().markGoogleReadGrantsUnverified(sessionId);
    reportReadFailure(root, sessionId, failure);
  };
  void root.api.listGoogleReadGrants(sessionId).then(
    (answer: unknown) => {
      // An older answer is dropped unread. Reading this one can run an embedder's own getters, so an answer
      // that throws as it is read is a failed read too; only the read is guarded, never the store's update.
      if (!latest()) return;
      let list: ReturnType<typeof GRANT_LIST.safeParse> | undefined;
      try {
        list = GRANT_LIST.safeParse(answer);
      } catch {
        list = undefined;
      }
      if (list?.success) {
        reportedReadFailures.get(root)?.delete(sessionId);
        settleEndsInDoubt(root, sessionId, list.data.grants);
        root.stores.chat.getState().setGoogleReadGrants(sessionId, list.data.grants);
      } else failed("unreadable");
    },
    (reason: unknown) => {
      if (latest()) failed(readFailure(reason));
    },
  );
}

/**
 * Where a grant stands for its lines: an end on its way or answered from this
 * screen, live in the host's latest successful list, or not known (not
 * listed: lapsed, ended elsewhere or newer than the list; or the latest read
 * failed). Only a live grant offers an end.
 */
function useGrantState(
  sessionId: string,
  answeredBy: GoogleReadAnswered["answeredBy"],
): GoogleReadGrantState | null {
  const grantId = answeredBy.kind === "grant" ? answeredBy.id : null;
  return useChatStore((s) => {
    if (grantId === null) return null;
    const view = s.googleReadGrants[sessionId];
    if (!view) return "unknown";
    if (view.ending.includes(grantId)) return "ending";
    if (view.ended.some((row) => row.id === grantId)) return "ended";
    return view.verified && view.grants?.some((g) => g.id === grantId) ? "live" : "unknown";
  });
}

/**
 * The lines a turn's records are drawn as, in the order of each line's first
 * record. Records that name the same causing call share a line when they are
 * for the same tool and were answered by the same grant, by the search or by
 * the call's own write (#5517): the kit's grouped line holds one tool and one
 * answerer. Nothing but that id puts two records on one line; a record that
 * names no call is a line of its own.
 */
function answeredLines(
  answers: readonly GoogleReadAnswered[],
): { key: string; answers: GoogleReadAnswered[] }[] {
  const lines: { key: string; answers: GoogleReadAnswered[] }[] = [];
  const calls = new Map<string, GoogleReadAnswered[]>();
  for (const answer of answers) {
    if (answer.sourceToolUseId === undefined) {
      lines.push({ key: JSON.stringify(["record", answer.id]), answers: [answer] });
      continue;
    }
    const by =
      answer.answeredBy.kind === "grant"
        ? ["grant", answer.answeredBy.id]
        : [answer.answeredBy.kind];
    const key = JSON.stringify(["call", answer.sourceToolUseId, answer.tool, ...by]);
    const line = calls.get(key);
    if (line) line.push(answer);
    else {
      const next = [answer];
      calls.set(key, next);
      lines.push({ key, answers: next });
    }
  }
  return lines;
}

/** One line: a record, or a run of one call's records, oldest first. */
function AnsweredLine({ answers }: { answers: readonly GoogleReadAnswered[] }) {
  const root = useBrainUiRoot();
  const first = answers[0]!;
  const grant = useGrantState(first.sessionId, first.answeredBy);
  // A record whose answer never left carries its mark (#5576), and the line says it was withheld.
  const entries = useMemo(
    () =>
      answers.map((answer) => ({
        id: answer.id,
        request: answer.approval,
        choice: answer.choice,
        ...(answer.withheld ? { withheld: answer.withheld } : {}),
      })),
    [answers],
  );
  const grantId = first.answeredBy.kind === "grant" ? first.answeredBy.id : null;
  return (
    <div data-google-read-answered-record={answers.map((answer) => answer.id).join(" ")}>
      <GoogleReadAnsweredLine
        entries={entries}
        answeredBy={
          first.answeredBy.kind === "grant"
            ? { kind: "grant", grant: grant ?? "unknown" }
            : { kind: first.answeredBy.kind }
        }
        onEndGrant={
          grantId === null
            ? undefined
            : () => {
                void endGoogleReadGrant(root, first.sessionId, grantId);
              }
        }
      />
    </div>
  );
}

function AnsweredRecords({
  answers,
  turnId,
}: {
  answers: readonly GoogleReadAnswered[];
  turnId?: string;
}) {
  const lines = useMemo(() => answeredLines(answers), [answers]);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 pt-2" data-google-read-answered-turn={turnId ?? ""}>
      {lines.map((line) => (
        <AnsweredLine key={line.key} answers={line.answers} />
      ))}
    </div>
  );
}

const NO_ANSWERS: GoogleReadAnswered[] = [];

/** The open chat's records for one turn, as their lines, drawn by that turn's last message. */
export function GoogleReadAnsweredTurn({ turnId }: { turnId: string | undefined }) {
  const answers = useChatStore((s) => activeChat(s).googleReadAnswers ?? NO_ANSWERS);
  const mine = useMemo(
    () => (turnId ? answers.filter((a) => a.turnId === turnId) : NO_ANSWERS),
    [answers, turnId],
  );
  return <AnsweredRecords answers={mine} turnId={turnId} />;
}

/**
 * The open chat's records whose turn has no message in the transcript yet (a
 * read answered before the turn's first output), or never will (the display
 * route's body read under a grant, #5278, which names no turn), after the
 * transcript: every record is drawn, and once.
 */
export function GoogleReadAnsweredOrphans() {
  const answers = useChatStore((s) => activeChat(s).googleReadAnswers ?? NO_ANSWERS);
  const messages = useChatStore((s) => activeChat(s).messages);
  const orphans = useMemo(() => {
    if (answers.length === 0) return NO_ANSWERS;
    const turns = new Set(
      messages.flatMap((m) =>
        m.role === "assistant" && (m.turnId ?? m.streamTurnId) ? [m.turnId ?? m.streamTurnId] : [],
      ),
    );
    return answers.filter((a) => !turns.has(a.turnId));
  }, [answers, messages]);
  return <AnsweredRecords answers={orphans} />;
}

/** A host time, formatted in the reader's zone: the kit never computes a time. */
const when = (ms: number) => gmailDate(new Date(ms).toISOString(), { time: true })!;

function kitGrant(row: GoogleReadGrantRow, state: GoogleReadGrant["state"]): GoogleReadGrant {
  return {
    id: row.id,
    operation: row.operation,
    grantedAt: when(row.grantedAt),
    expiresAt: when(row.expiresAt),
    answeredCount: row.answeredCount,
    limit: row.limit,
    state,
  };
}

/** How many Google cards in the chat were answered "Allow for this session". */
const sessionGrantAnswers = (chat: SessionChat) =>
  chat.messages.reduce(
    (n, m) =>
      n +
      m.toolCalls.filter((t) => t.approvalKind === "google" && t.googleAnswer?.forSession).length,
    0,
  );

/**
 * The calls whose results the list waits for, one per line: each card
 * answered "Allow for this session" names the call that caused it (#5288's
 * `approvalSourceToolUseId`, a flat call or a subagent's step), else its own
 * id. The host stores the grant before it answers Google, so the causing
 * call's result is the first moment the list is sure to name it. The card
 * keeps its own id for its answer; this only watches.
 */
const grantCauses = (chat: SessionChat) =>
  chat.messages
    .flatMap((m) =>
      m.toolCalls
        .filter((t) => t.approvalKind === "google" && t.googleAnswer?.forSession)
        .map((t) => t.approvalSourceToolUseId ?? t.id),
    )
    .join("\n");

/** Sorted ids, one per line: a stable primitive for a selector, so equal sets never re-render. */
const idKey = (list: Iterable<string>) => [...new Set(list)].sort().join("\n");
const splitIds = (key: string) => (key ? key.split("\n") : []);

/**
 * Whether the activity store holds this session's own closed span for `id`.
 * Its reverse index is keyed by id alone, and the last run applied wins, so
 * the runs are searched for a span of this session: another chat's span
 * under a reused id never counts.
 */
function closedInSession(state: ActivityState, sessionId: string, id: string): boolean {
  for (const run of Object.values(state.spans)) {
    const span = run[id];
    if (span && span.sessionId === sessionId && span.outcome !== undefined) return true;
  }
  return false;
}

/** Which of those calls have a result in the chat: a flat call's output, or a subagent step's result the chat remembered. */
function causesSettledInChat(chat: SessionChat, causes: string): string {
  if (!causes) return "";
  const watched = new Set(splitIds(causes));
  const settled: string[] = [];
  for (const m of chat.messages)
    for (const t of m.toolCalls)
      if (watched.has(t.id) && t.output !== undefined) settled.push(t.id);
  for (const id of chat.googleGrantCallsSettled ?? []) if (watched.has(id)) settled.push(id);
  return idKey(settled);
}

/**
 * For a card that names no causing call (an older host, or a backend that
 * gives none): while its turn runs, how many of that turn's flat tool calls
 * have their result; -1 otherwise.
 */
function resultsAfterUnnamedSessionGrant(chat: SessionChat): number {
  if (!chat.isStreaming) return -1;
  const turn = chat.messages.findLast((m) => m.role === "assistant");
  if (
    !turn?.toolCalls.some(
      (t) =>
        t.approvalKind === "google" && t.googleAnswer?.forSession && !t.approvalSourceToolUseId,
    )
  )
    return -1;
  // A result, not a finished input: `complete` also marks a call whose input arrived and that still runs.
  return turn.toolCalls.filter((t) => t.output !== undefined).length;
}

/** A clock past a grant's lapse never asks again faster than this. */
const LAPSED_RECHECK_MS = 60_000;
/** The largest delay a timer takes. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The open chat's Google read grants, beside its network grants. The list is
 * read again whenever what it says may have changed: a new answered record
 * (by identity, not count), an authoritative history (a resume), a new
 * socket (a reconnect), a turn's start and end, a card answered "Allow for
 * this session" and the result of the call that caused it (a subagent's step
 * included), the earliest listed lapse,
 * and after an end. The grants this screen ended stay as ended rows. Drawn
 * only when there is a row: a chat with no grants shows nothing here.
 */
export function GoogleReadGrantsPanel() {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const view = useChatStore((s) =>
    s.activeSessionId ? s.googleReadGrants[s.activeSessionId] : undefined,
  );
  const records = useChatStore((s) => activeChat(s).googleReadAnswers);
  const histories = useChatStore((s) =>
    s.activeSessionId ? (s.historyLoads[s.activeSessionId] ?? 0) : 0,
  );
  const sockets = useRootStore("connection", (s) => s.socketOpens);
  const running = useChatStore((s) => activeChat(s).isStreaming);
  const granted = useChatStore((s) => sessionGrantAnswers(activeChat(s)));
  const causes = useChatStore((s) => grantCauses(activeChat(s)));
  const inChat = useChatStore((s) => causesSettledInChat(activeChat(s), causes));
  // A subagent's step may be known only to the activity store: this chat's own span closes when it settles.
  const inActivity = useRootStore("activity", (s) =>
    sessionId ? idKey(splitIds(causes).filter((id) => closedInSession(s, sessionId, id))) : "",
  );
  // One signal per cause, by identity. A cause a second source also reports (its result, then its
  // closed span) is already in the set and changes nothing.
  const settled = useMemo(
    () => idKey([...splitIds(inChat), ...splitIds(inActivity)]),
    [inChat, inActivity],
  );
  const results = useChatStore((s) => resultsAfterUnnamedSessionGrant(activeChat(s)));
  // The causes seen settled, per session, and the other triggers as last seen. One read per commit: when
  // any other trigger changed, or when a cause joined the settled set. A cause that leaves the set (its run
  // pruned from the activity store, a history replaced) triggers nothing, and one that comes back is not
  // new. A session's first sight of its settled causes is covered by the read its own change starts.
  const seen = useRef(new Map<string, Set<string>>());
  const last = useRef<readonly unknown[] | null>(null);
  useEffect(() => {
    if (!sessionId) {
      // No chat open: the next chat opened, the same one included, reads its list. Its seen causes stay.
      last.current = null;
      return;
    }
    const triggers = [
      root,
      sessionId,
      records,
      histories,
      sockets,
      running,
      granted,
      results,
    ] as const;
    const changed =
      !last.current || triggers.some((value, i) => !Object.is(value, last.current![i]));
    last.current = triggers;
    let known = seen.current.get(sessionId);
    const first = !known;
    if (!known) seen.current.set(sessionId, (known = new Set()));
    const joined = splitIds(settled).filter((id) => !known.has(id));
    for (const id of joined) known.add(id);
    // A newer read supersedes this one by revision; nothing else cancels it.
    if (changed || (!first && joined.length > 0)) refreshGoogleReadGrants(root, sessionId);
  }, [root, sessionId, records, histories, sockets, running, granted, results, settled]);
  // The host lists only live grants: past the earliest lapse, ask again.
  const lapse =
    view?.verified && view.grants?.length ? Math.min(...view.grants.map((g) => g.expiresAt)) : null;
  useEffect(() => {
    if (!sessionId || lapse === null) return;
    const wait = lapse - Date.now();
    const timer = setTimeout(
      () => refreshGoogleReadGrants(root, sessionId),
      Math.min(wait > 0 ? wait + 250 : LAPSED_RECHECK_MS, MAX_TIMER_MS),
    );
    return () => clearTimeout(timer);
  }, [root, sessionId, lapse, view]);
  const rows = useMemo(() => {
    if (!view) return [];
    const listed = (view.grants ?? []).map((g) =>
      kitGrant(g, !view.verified ? "unverified" : view.ending.includes(g.id) ? "ending" : "live"),
    );
    const ended = view.ended.flatMap((r) =>
      r.operation === null ? [] : [kitGrant({ ...r, operation: r.operation }, "ended")],
    );
    return [...listed, ...ended];
  }, [view]);
  if (!sessionId || rows.length === 0) return null;
  return (
    <div
      className="py-2"
      data-google-read-grants-panel=""
      data-verified={view?.verified ? "" : undefined}
    >
      {/* The end's own promise: the kit holds every End until it settles, after the host's answer (#5584). */}
      <GoogleReadGrantList grants={rows} onEnd={(id) => endGoogleReadGrant(root, sessionId, id)} />
    </div>
  );
}
