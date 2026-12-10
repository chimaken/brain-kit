import {
  GOOGLE_OUTWARD_UNDO_NOTE,
  GOOGLE_UNDO_WORDS,
  GoogleJournalCalls,
  GoogleOutwardReceipt,
  GoogleUndoScope,
  GoogleUnknownChanges,
  type GoogleCallUndo,
  type GoogleJournalCall,
  type GoogleUndoReason,
} from "@schlessera/brain-ui-kit";
import type { JournalOutwardAction, TurnJournalDetails } from "@schlessera/brain-ui-sdk/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiRequestError } from "../../lib/api-client.js";
import { useBrainUiRoot } from "../../root-context.js";

/*
 * The turn journal's Google block (#4216, #4217): the reversible calls, the
 * Gmail changes that may have happened, and the outward receipts, the Google
 * ones drawn by the kit. For a journal with Google rows it reads the chat's
 * recorded inverses (`GET /api/sessions/:id/google/inverses`) and joins each
 * to its row by `callId`: a reversible call's `callId`, or a Google receipt's
 * `google.callId` (an update of a draft Brain did not create is irreversible
 * on its card, yet keeps the draft's earlier text). Availability is the
 * listing's word only; `JournalGoogleAction.undoAvailable` stays false. Every
 * Undo in the block shares one hold (`GoogleUndoScope`), so one undo runs at
 * a time across both lists.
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
/** What the journal takes from the host's listing; anything else in it is ignored. */
const LISTING = z.object({
  inverses: z.array(
    z.object({
      inverseId: z.string().min(1),
      callId: z.string().min(1),
      undo: z.object({ available: z.boolean(), reason: z.string().nullable() }),
    }),
  ),
  unknown: z.object({ changes: z.array(UNKNOWN_CHANGE) }),
});
const RESULT = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.object({ message: z.string().min(1) }) }),
]);
type Listing = z.infer<typeof LISTING>;

/** An answer that does not parse, or throws as it is read, is no answer (#5394). */
function parsed<T>(schema: z.ZodType<T>, answer: unknown): T | null {
  try {
    const result = schema.safeParse(answer);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

const KNOWN_REASONS = new Set<string>(Object.keys(GOOGLE_UNDO_WORDS));
/** A reason this kit has no words for (a newer host's) reads as a plain "No undo.". */
const reasonOf = (reason: string | null): GoogleUndoReason | null =>
  reason !== null && KNOWN_REASONS.has(reason) ? (reason as GoogleUndoReason) : null;

/** Shown on the row when the undo's answer never arrived or could not be read: it may have run. */
export const UNDO_ANSWER_LOST =
  "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";
/** Shown once a read after an undo failed: nothing offers Undo until a read succeeds. */
export const UNDO_LIST_UNVERIFIED =
  "Brain couldn't check which Gmail changes can be undone, so none offers Undo. Close and reopen the journal to try again.";

interface UndoView {
  /** The host's latest listing, or null: not read, failed, or unreadable. */
  listing: Listing | null;
  /** A read after an undo failed: the last word is in doubt. */
  unverified: boolean;
  /** Each inverse's last refusal on this screen, by inverse id. */
  refusals: Readonly<Record<string, string>>;
}

/**
 * The listing and the undo for one journal. The listing is read when the
 * journal shows Google rows, and again after every undo, whatever it
 * answered: an undo changes availability, and a partial or uncertain one
 * shows in the listing. Each read takes the next revision, and only the
 * latest read's answer is applied. An initial read that fails leaves the
 * journal without Undo (not the Google owner, a host without Gmail write
 * state, storage down). A read after an undo that fails leaves nothing
 * offering Undo until a read succeeds.
 */
function useJournalUndo(sessionId: string, wanted: boolean) {
  const root = useBrainUiRoot();
  const [view, setView] = useState<UndoView>({ listing: null, unverified: false, refusals: {} });
  const revision = useRef(0),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    const mine = ++revision.current;
    const apply = (listing: Listing | null) => {
      if (controller.signal.aborted || revision.current !== mine) return;
      setView((current) => ({ ...current, listing, unverified: false }));
    };
    root.api.listGoogleInverses(sessionId, controller.signal).then(
      (answer: unknown) => apply(parsed(LISTING, answer)),
      () => apply(null),
    );
    return () => controller.abort();
  }, [root, sessionId, wanted]);

  /**
   * Posts one undo and settles once its outcome is drawn: the refusal on its
   * row (`ok: false`, the host's words; a request turned away with a 4xx,
   * which ran nothing; or an answer lost or unreadable, which may have run),
   * and the listing read again.
   */
  const undo = useCallback(
    async (inverseId: string) => {
      let refusal: string | null;
      try {
        const result = parsed(RESULT, await root.api.undoGoogleInverse(sessionId, inverseId));
        refusal = result === null ? UNDO_ANSWER_LOST : result.ok ? null : result.error.message;
      } catch (reason) {
        refusal =
          reason instanceof ApiRequestError && reason.status >= 400 && reason.status < 500
            ? reason.message
            : UNDO_ANSWER_LOST;
      }
      const mine = ++revision.current;
      let listing: Listing | null;
      try {
        listing = parsed(LISTING, await root.api.listGoogleInverses(sessionId));
      } catch {
        listing = null;
      }
      if (!alive.current) return;
      const latest = revision.current === mine;
      setView((current) => {
        const refusals = { ...current.refusals };
        if (refusal === null) delete refusals[inverseId];
        else refusals[inverseId] = refusal;
        return latest
          ? { listing, unverified: listing === null, refusals }
          : { ...current, refusals };
      });
    },
    [root, sessionId],
  );

  const byCall = new Map(view.listing?.inverses.map((entry) => [entry.callId, entry]) ?? []);
  const undoFor = (callId: string): GoogleCallUndo | undefined => {
    const entry = byCall.get(callId);
    if (!entry) return undefined;
    const refusal = view.refusals[entry.inverseId];
    return {
      inverseId: entry.inverseId,
      available: entry.undo.available,
      reason: reasonOf(entry.undo.reason),
      ...(refusal ? { refusal } : {}),
    };
  };
  return {
    undoFor,
    onUndo: view.listing !== null || view.unverified ? undo : undefined,
    unknown: view.listing?.unknown.changes ?? [],
    unverified: view.unverified,
  };
}

const OUTWARD_WORDS: Record<JournalOutwardAction["action"], string> = {
  git_push: "Git push",
  gh_write: "GitHub write",
  mcp_tool: "Outward tool",
  http_write: "HTTP write",
  outward_host_connect: "Outward connection",
  compute_run: "External compute job",
  google_write: "Google write",
};
const DECISION_WORDS: Record<JournalOutwardAction["decision"], string> = {
  policy_allowed: "Allowed by policy",
  approved: "Approved",
  declined: "Declined",
  refused: "Refused",
};

/** Whether a journal's details carry a Google row the listing can join. */
const hasGoogleRows = (details: TurnJournalDetails) =>
  !!details.googleActions?.length || !!details.outwardActions?.some((action) => action.google);

/** The journal's Google block and outward receipts; the journal's grid gap is 12px. */
export function JournalGoogle({ details }: { details: TurnJournalDetails }) {
  const google = hasGoogleRows(details);
  const { undoFor, onUndo, unknown, unverified } = useJournalUndo(details.sessionId, google);
  const calls: GoogleJournalCall[] = (details.googleActions ?? []).map((action) => {
    const undo = undoFor(action.callId);
    return {
      id: action.id,
      operation: action.operation,
      target: action.target,
      tainted: action.tainted,
      decision: action.decision,
      admission: action.admission,
      ...(undo ? { undo } : {}),
    };
  });
  const outward = details.outwardActions ?? [];
  const receiptUndo = (action: JournalOutwardAction) =>
    action.google ? undoFor(action.google.callId) : undefined;
  const outwardSection = outward.length > 0 && (
    <section className="min-w-0">
      <h3 className="font-medium">Outward actions</h3>
      <p className="mt-2">
        These receipts record approval, not external completion. External actions are irreversible
        here; restoring local files cannot undo them.
        {onUndo && outward.some(receiptUndo) ? ` ${GOOGLE_OUTWARD_UNDO_NOTE}` : ""}
      </p>
      <ul className="grid gap-2 mt-2">
        {outward.map((action) => (
          <li key={action.id} className="break-all min-w-0">
            {action.google ? (
              <GoogleOutwardReceipt
                operation={action.google.operation}
                target={action.target}
                decision={action.decision}
                undo={receiptUndo(action)}
                onUndo={onUndo}
              />
            ) : (
              <>
                {OUTWARD_WORDS[action.action]} · {DECISION_WORDS[action.decision]}
                {` · ${action.target ?? "Destination unresolved"}`}
                {action.historyRewrite ? " · Remote history rewrite" : ""}
              </>
            )}
          </li>
        ))}
      </ul>
      {details.outwardActionsTruncated && (
        <p className="mt-2">
          Showing the first 1,000 outward receipts. More remain in the retained governance records.
        </p>
      )}
    </section>
  );
  if (!google) return outwardSection || null;
  return (
    <GoogleUndoScope gap={12}>
      {unverified && <p data-journal-google-unverified="">{UNDO_LIST_UNVERIFIED}</p>}
      <GoogleJournalCalls
        calls={calls}
        truncated={details.googleActionsTruncated}
        onUndo={onUndo}
      />
      <GoogleUnknownChanges
        changes={unknown.map((change) => ({
          id: change.inverseId,
          operation: change.operation,
          cause: change.cause,
          expired: change.expired,
          messageIds: change.messageIds,
          draftIds: change.draftIds,
          unnamedDraft: change.unnamedDraft,
        }))}
      />
      {outwardSection}
    </GoogleUndoScope>
  );
}
