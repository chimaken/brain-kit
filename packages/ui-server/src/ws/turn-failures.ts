import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import type { SessionHistoryMessage, TurnFailure } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { turnFailureSchema } from "@schlessera/brain-ui-sdk/internal";
import type { SessionCatalog } from "./session-catalog.js";

export interface RecordedTurnFailure {
  turnId: string;
  assistantOrdinal: number;
  prefixDigest: string;
  failure: TurnFailure;
}

/** Position is among backend-normalized assistants, before local exchanges are inserted. */
function assistantCount(messages: SessionHistoryMessage[]): number {
  return messages.filter((message) => message.role === "assistant").length;
}

/** Guard against an edited/truncated/rebranched transcript reusing an old position. */
export function updatePrefix(hash: Bun.CryptoHasher, message: SessionHistoryMessage): void {
  // A runtime notice was replayed as the message's closing text before #3356;
  // hashing it there keeps positions recorded before then.
  const notice = message.runtimeNotice?.message;
  const content = notice
    ? message.content
      ? `${message.content}\n\n${notice}`
      : notice
    : message.content;
  hash.update(
    JSON.stringify([
      message.role,
      content,
      message.thinking ?? null,
      message.toolCalls,
      message.attachmentCount ?? 0,
      message.failure?.message ?? null,
    ]),
  );
  hash.update("\n");
}

export function prefixDigest(messages: SessionHistoryMessage[], end: number): string {
  const hash = new Bun.CryptoHasher("sha256");
  for (const message of messages.slice(0, end + 1)) updatePrefix(hash, message);
  return hash.digest("hex");
}

export function saveTurnFailure(
  db: Database,
  sessionId: string,
  backendId: string,
  record: RecordedTurnFailure,
): boolean {
  db.query(`INSERT INTO turn_failures (session_id, backend_id, assistant_ordinal, turn_id, prefix_digest, failure_json)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, backend_id, assistant_ordinal, prefix_digest) DO NOTHING`).run(
    sessionId,
    backendId,
    record.assistantOrdinal,
    record.turnId,
    record.prefixDigest,
    JSON.stringify(record.failure),
  );
  const stored = db
    .query(
      "SELECT turn_id,failure_json FROM turn_failures WHERE session_id=? AND backend_id=? AND assistant_ordinal=? AND prefix_digest=?",
    )
    .get(sessionId, backendId, record.assistantOrdinal, record.prefixDigest) as {
    turn_id: string;
    failure_json: string;
  } | null;
  return (
    stored?.turn_id === record.turnId &&
    isDeepStrictEqual(JSON.parse(stored.failure_json), JSON.parse(JSON.stringify(record.failure)))
  );
}

export function attachTurnFailures(
  db: Database,
  sessionId: string,
  backendId: string,
  messages: SessionHistoryMessage[],
): SessionHistoryMessage[] {
  const rows = db
    .query(
      "SELECT assistant_ordinal, prefix_digest, failure_json FROM turn_failures WHERE session_id = ? AND backend_id = ?",
    )
    .all(sessionId, backendId) as Array<{
    assistant_ordinal: number;
    prefix_digest: string;
    failure_json: string;
  }>;
  if (rows.length === 0) return messages;
  const stored = new Map(rows.map((row) => [`${row.assistant_ordinal}:${row.prefix_digest}`, row]));
  let ordinal = 0;
  const hash = new Bun.CryptoHasher("sha256");
  return messages.map((message) => {
    updatePrefix(hash, message);
    if (message.role !== "assistant") return message;
    const row = stored.get(`${ordinal++}:${hash.copy().digest("hex")}`);
    if (!row || !message.failure) return message;
    try {
      const parsed = turnFailureSchema.safeParse(JSON.parse(row.failure_json));
      return parsed.success && parsed.data.message === message.failure.message
        ? { ...message, failure: parsed.data }
        : message;
    } catch {
      return message;
    }
  });
}

/** How long a turn-boundary read may hold the session's next turn. */
const BOUNDARY_READ_MS = 10_000;

type RecordingState = { failed: boolean; pending: number; settling: Promise<void>[] };
/** Inspect existing writes without introducing a new close-path wait. */
function recordingCompletion(
  result: boolean | void | Promise<boolean | void>,
  state: RecordingState,
): void {
  if (result instanceof Promise) {
    state.pending++;
    state.settling.push(
      result.then(
        (stored) => {
          state.failed ||= stored !== true;
          state.pending--;
        },
        () => {
          state.failed = true;
          state.pending--;
        },
      ),
    );
  } else state.failed ||= result !== true;
}

/** One concrete host's in-flight writes; never shared across apps or sessions. */
export class FailureReplay {
  private readonly pending = new Map<string, Set<Promise<void>>>();
  /** `boundaryReadMs` bounds a boundary read and a result-to-finish hold; tests shorten it. */
  constructor(
    private readonly catalog: SessionCatalog,
    private readonly log: Logger,
    private readonly boundaryReadMs = BOUNDARY_READ_MS,
  ) {}

  async wait(sessionId: string): Promise<void> {
    for (;;) {
      const writes = this.pending.get(sessionId);
      if (!writes) return;
      await Promise.all(writes);
    }
  }

  private report(sessionId: string | undefined, err: unknown): void {
    this.log.emit({
      severityText: "WARN",
      body: "turn failure could not be recorded for replay",
      attributes: {
        ...(sessionId ? { "session.id": sessionId } : {}),
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }

  private async history(
    backend: AgentBackend,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<SessionHistoryMessage[]> {
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new Error("Turn aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([backend.getHistory(sessionId), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private track(sessionId: string, write: Promise<void>): void {
    const writes = this.pending.get(sessionId) ?? new Set<Promise<void>>();
    writes.add(write);
    this.pending.set(sessionId, writes);
    void write.then(() => {
      writes.delete(write);
      if (writes.size === 0) this.pending.delete(sessionId);
    });
  }

  /**
   * After a turn: if the transcript gained an assistant answer during it,
   * record that answer's position as the turn's boundary (#964). Waits on
   * the turn's failure write first, so both describe one transcript.
   */
  private boundary(
    backend: AgentBackend,
    sessionId: string,
    turnId: string,
    before: number | null,
    state: RecordingState,
  ): Promise<boolean> {
    const write = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // The turn's own signal may be aborted (a cancel or timeout ends it),
        // so the read is bounded by its own timer instead.
        const messages = await Promise.race([
          backend.getHistory(sessionId),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("history read timed out")),
              this.boundaryReadMs,
            );
          }),
        ]);
        if (this.catalog.recordScratchPins)
          recordingCompletion(
            this.catalog.recordScratchPins(sessionId, backend.id, messages),
            state,
          );
        const count = assistantCount(messages);
        // Nothing answered during the turn: no message is this turn's.
        if (before === null || count <= before || messages.at(-1)?.role !== "assistant")
          return true;
        if (this.catalog.recordTurnBoundary)
          recordingCompletion(
            this.catalog.recordTurnBoundary(sessionId, backend.id, {
              turnId,
              assistantOrdinal: count - 1,
              prefixDigest: prefixDigest(messages, messages.length - 1),
            }),
            state,
          );
        return true;
      } catch (err) {
        this.report(sessionId, err);
        return false;
      } finally {
        clearTimeout(timer);
      }
    })();
    this.track(
      sessionId,
      write.then(() => {}),
    );
    return write;
  }

  async begin(
    backend: AgentBackend,
    sessionId: string | undefined,
    turnId: string,
    signal: AbortSignal,
  ): Promise<{
    observe: (sessionId: string, failure: TurnFailure) => void;
    /** The turn's own result went out: history reads of its session wait for its end (`finish`). */
    resulted: (sessionId: string) => void;
    /**
     * `sessionId` is the session the turn ran in, when it ran; boundaries are
     * recorded only then. Resolves whether every write is confirmed now.
     * `confirmed` runs once every write is confirmed, now or after this
     * resolves; it never runs when one failed. Nothing here waits for it.
     */
    finish: (sessionId?: string | null, confirmed?: () => void) => Promise<boolean>;
  }> {
    let before: number | null = null,
      complete = true;
    const recording: RecordingState = { failed: false, pending: 0, settling: [] };
    if (this.catalog.recordTurnFailure || this.catalog.recordTurnBoundary) {
      try {
        if (sessionId) await this.wait(sessionId);
        before = sessionId ? assistantCount(await this.history(backend, sessionId, signal)) : 0;
      } catch (err) {
        complete = false;
        this.report(sessionId, err);
      }
    }
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let write: Promise<void> | undefined;
    let closed = false;
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    let held = false;
    let finishing: Promise<void> | undefined;
    return {
      observe: (sid, failure) => {
        if (closed || before === null || write) return;
        const live = { ...failure };
        write = (async () => {
          await settled;
          try {
            const messages = await this.history(backend, sid, signal);
            const last = messages.at(-1);
            const count = assistantCount(messages);
            // A refused prompt/no persisted answer must never relabel an older failure.
            if (
              count <= before! ||
              last?.role !== "assistant" ||
              last.failure?.message !== live.message
            )
              return;
            if (this.catalog.recordTurnFailure)
              recordingCompletion(
                this.catalog.recordTurnFailure(sid, backend.id, {
                  turnId,
                  assistantOrdinal: count - 1,
                  prefixDigest: prefixDigest(messages, messages.length - 1),
                  failure: live,
                }),
                recording,
              );
          } catch (err) {
            complete = false;
            this.report(sid, err);
          }
        })();
        this.track(sid, write);
      },
      resulted: (sid) => {
        // A client may read the history again the moment the result
        // arrives, while host teardown still runs. Its replay must wait for
        // this turn's boundary, or the answer it ends replays without its
        // turn id and nothing replays it again (#3155). Bounded like the
        // boundary read, so a teardown that never finishes cannot hold
        // the session's history.
        if (closed || held || before === null || !this.catalog.recordTurnBoundary) return;
        held = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const hold = Promise.race([
          ended,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.boundaryReadMs);
          }),
        ]).finally(() => clearTimeout(timer));
        this.track(sid, hold);
      },
      finish: async (sid, confirmed) => {
        closed = true;
        release();
        // Every call observes the first call's writes and boundary, so an
        // overlapping call cannot decide before that boundary has run.
        finishing ??= (async () => {
          await write;
          if (
            sid &&
            ((before !== null && this.catalog.recordTurnBoundary) || this.catalog.recordScratchPins)
          ) {
            complete = (await this.boundary(backend, sid, turnId, before, recording)) && complete;
          }
        })();
        try {
          await finishing;
          const now = complete && !recording.failed && recording.pending === 0;
          // The catalog commits off the event loop, so a turn that answered
          // always has a write in flight here (#4520). Confirm it late.
          if (now) confirmed?.();
          else if (confirmed && complete && !recording.failed) {
            void Promise.all(recording.settling).then(() => {
              if (!recording.failed && recording.pending === 0) confirmed();
            });
          }
          return now;
        } finally {
          end();
        }
      },
    };
  }
}
