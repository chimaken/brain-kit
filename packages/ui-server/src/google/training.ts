/**
 * The training gate (#5127; ruling 7, Nov 30 Q7: warn and confirm per
 * combination). Google's AI Tools Addendum forbids using user data for
 * training, and the ban covers every recipient (U5), so a Google result of
 * either view reaches a turn's model provider only once the owner has
 * confirmed that this provider does not train on their data, for this
 * Google account.
 *
 * Per call, after the policy admitted it and before anything reaches Google
 * (`createGoogleToolsHost`, `./host.ts`):
 *
 * 1. The recipient: the turn names its model provider
 *    (`GoogleToolsTurn.trainingRecipient`). A turn that cannot name one is
 *    refused (`training_recipient_unknown`); one whose relay's credential has
 *    no billing class, such as a login and a key together, names none, and
 *    the refusal says so (#5573).
 * 2. A confirmation for exactly that recipient and account lets the call
 *    run. It is read on every call, so a withdrawal applies to the next one.
 *    A store that cannot be read refuses (`training_record_unavailable`).
 * 3. Otherwise only an interactive turn with a current owner, while one of
 *    the owner's clients is connected to see it
 *    (`GoogleToolsTurn.connectedPrincipals`, #5550), asks, on a warning card
 *    naming the recipient and the account. Voice, a turn whose card could
 *    only wait for a reconnect and a turn whose authority lapsed never ask
 *    and never grant (`training_unconfirmed`, with how to confirm); a later
 *    call asks again. The card is first delivered only while an owner's
 *    client is still connected. Once delivered it is an approval like any
 *    other (#5573): it stays pending across a disconnect, is redelivered on
 *    reconnect, and expires with the turn (`training_unconfirmed`).
 * 4. Proceed records the confirmation, dated, before the call runs; a record
 *    that cannot be confirmed as committed sends nothing and is removed
 *    (`training_record_unavailable`, #5573). One recorded cleanly while the
 *    turn ended or lost the owner's authority stays: it is the owner's
 *    consent, the call is stopped (`training_unconfirmed`), and the refusal
 *    says the next call uses it (#5573).
 *    Don't send sends nothing (`training_declined`), and a card that closes
 *    unanswered sends nothing (`training_unconfirmed`).
 * 5. The admission is bound to the recipient's generation
 *    (`GoogleToolsTurn.trainingGeneration`, #5550). When the recipient
 *    changes or is lost, an open warning is withdrawn, a Proceed records
 *    nothing, and a call still waiting or admitted refuses
 *    (`training_recipient_unknown`): the host checks again immediately before
 *    the Google request, before each request leaves the transport, and after
 *    each await on the way to the model (#5573). A confirmation written while
 *    its recipient went stale, or whose write or read-back failed, is removed,
 *    exactly that attempt's row. A removal that throws may still have
 *    committed, so the row is read back: one still there is named in the
 *    refusal as recorded for the recipient the warning named, which is the
 *    only one it covers; one gone is not; and one that cannot be read back,
 *    or whose write itself failed, is named as possibly recorded.
 *
 * Calls for the same recipient and account wait for each other's card, so
 * one answer serves them, and a sibling call never shows a second card.
 *
 * Retained history (#5547): Google text a chat already holds reaches a model
 * as ordinary history, with no new Google call. So before a turn's
 * inference (a new turn, a resume, a retry, a handoff's destination; the
 * handoff's summary run), `retained` runs the same check for each Google
 * account the chat's marker names (`google_chat_markers`): the turn's
 * recipient must hold a confirmation for that account, or an interactive
 * turn gets the same warning, before anything is sent, and any other turn is
 * refused with the same reasons. An account the host did not record is
 * covered by no confirmation. Nothing earlier in the provider history
 * changes: the check admits or refuses the request, it never rewrites it.
 */
import { randomUUID } from "node:crypto";
import {
  parseGoogleMailbox,
  type GoogleError,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_TRAINING_ANSWER_SCHEMA,
  GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA,
  GOOGLE_TRAINING_VOICE_PROVIDERS,
  GOOGLE_TRAINING_WARNING_SCHEMA,
  googleTrainingRecipientKey,
  type GmailToolName,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleCallAudit, GoogleToolsTurn } from "./host.js";
import type { GoogleTrainingConfirmations } from "./training-confirmations.js";

/**
 * One call's training admission (#5550). A refusal sends Google nothing. An
 * admission holds for the recipient generation it was decided under:
 * `recheck` answers null while that still stands, and otherwise the refusal
 * for that stage: `dispatch` before a Google request leaves, immediately
 * before the read and inside the transport before each request (#5573),
 * nothing sent; `release` after each await on the way to the model,
 * withheld. A refusal for a credential with no billing class names that
 * cause for the call's audit line (#5573 review Q7); the model-facing reason
 * stays `training_recipient_unknown`.
 */
type GoogleTrainingAdmission =
  | { ok: false; error: GoogleError; cause?: "credential_unclassified" }
  | { ok: true; recheck(stage: "dispatch" | "release"): GoogleError | null };

/**
 * Why a training refusal's reason holds, for the audit line only (#5573 review Q7, #5547): a relay credential with no
 * billing class, or a turn's inference refused because its chat already holds Google results.
 */
export type GoogleTrainingCause = "credential_unclassified" | "retained_google_data";

export interface GoogleTrainingGate {
  /** Never throws. A Gmail write is admitted as a read is, before its pre-reads (#5756). */
  admit(
    turn: GoogleToolsTurn,
    account: string,
    tool: GmailToolName,
  ): Promise<GoogleTrainingAdmission>;
  /**
   * Before a turn's inference (#5547): whether the turn's recipient may receive the Google results its chat already
   * holds, from each of `accounts` (the chat's marker). Null admits; otherwise the refusal, decided as a call's would be:
   * an interactive turn is asked on the same warning card first. Never throws.
   */
  retained(turn: GoogleToolsTurn, accounts: readonly string[]): Promise<GoogleError | null>;
  /**
   * The same decision, synchronously and without asking (#5547 review F4): whether the turn's recipient, as it
   * stands now, holds a confirmation for every one of `accounts`. Read at the last boundary before a request is
   * dispatched, so a confirmation withdrawn after `retained` admitted it stops the request. Never throws.
   */
  holds(turn: GoogleToolsTurn, accounts: readonly string[]): GoogleError | null;
}

/** The recipient a call is admitted for, with the generation it was named under. */
interface Admitted {
  recipient: GoogleTrainingModelRecipient;
  key: string;
  generation: number;
}

/** The model-facing name of a recipient: its origin, backend and billing, never a label someone chose. */
function named(recipient: GoogleTrainingModelRecipient): string {
  return `the model provider at ${recipient.origin} (${recipient.backend}, ${recipient.billing === "unknown" ? "billing unknown" : recipient.billing})`;
}

const RECIPIENT_UNKNOWN: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The host could not establish which model provider this turn sends to, so no Google result may reach it. Nothing was sent to Google.",
};
const RECIPIENT_CHANGED: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The model provider this turn sends to changed while this call waited, so the host cannot say which provider a Google result would reach. Nothing was recorded or sent to Google.",
};
const RECIPIENT_CHANGED_WITHHELD: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The model provider this turn sends to changed while Google answered, so the host cannot say which provider the result would reach. The result was withheld.",
};
/** Why an open warning was withdrawn, shown where the card was. */
const WITHDRAWN_CHANGED =
  "The model provider this turn sends to changed, so this warning no longer applies. Nothing was sent to Google.";
const RECORD_UNAVAILABLE: GoogleError = {
  code: "unavailable",
  reason: "training_record_unavailable",
  message:
    "The host could not read or record the owner's confirmation that this model provider does not train on their data, so nothing was sent to Google. The next call checks again.",
};
const unconfirmed = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_unconfirmed",
  message: `Google results reach ${named(recipient)} only after the owner confirms on screen that it does not train on their data, and there is no such confirmation for this Google account. Nothing was sent to Google. Ask for this in a typed conversation, where Brain shows the owner that warning.`,
});
/**
 * A Proceed recorded cleanly, for a recipient that stood, while the turn ended or lost the owner's authority (#5573
 * review F6): the confirmation is the owner's and stays, and this call is stopped.
 */
const recordedButStopped = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_unconfirmed",
  message: `The owner's confirmation that it does not train on their data was recorded for ${named(recipient)} and this Google account, but this call was stopped because the turn ended or no longer holds the owner's authority. Nothing was sent to Google. The next call uses it.`,
});
/** A Proceed recorded while its recipient went stale, whose removal failed with its row read back as still there (#5573). */
const recordedForChanged = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message: `The model provider this turn sends to changed while the owner's confirmation was recorded. The confirmation was recorded for ${named(recipient)}, the provider the warning named, and stays recorded: the host could not remove it. It covers only that provider. Nothing was sent to Google.`,
});
/**
 * A Proceed recorded while its recipient went stale, whose removal threw and whose row could not be read back (#5573
 * review F7): the removal may have committed or not, so the refusal says it may remain.
 */
const removalUnknown = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message: `The model provider this turn sends to changed while the owner's confirmation was recorded, and the host could not confirm that it was removed. A confirmation may remain recorded for ${named(recipient)}, the provider the warning named; it covers only that provider. Nothing was sent to Google.`,
});
/**
 * A Proceed whose write or read-back failed, so it may have committed, and whose removal threw, so it may or may not
 * have committed either (#5573 review F1, F7): the refusal says it may remain, for the recipient the warning named.
 */
const mayRemain = (recipient: GoogleTrainingModelRecipient, changed: boolean): GoogleError =>
  changed
    ? {
        code: "policy_denied",
        reason: "training_recipient_unknown",
        message: `The model provider this turn sends to changed while the owner's confirmation was being recorded, and the host could confirm neither the record nor its removal. A confirmation may remain recorded for ${named(recipient)}, the provider the warning named; it covers only that provider. Nothing was sent to Google.`,
      }
    : {
        code: "unavailable",
        reason: "training_record_unavailable",
        message: `The host could confirm neither that the owner's confirmation was recorded nor that it was removed, so nothing was sent to Google. A confirmation may remain recorded for ${named(recipient)}, the provider the warning named; it covers only that provider. The next call checks again.`,
      };
/**
 * The turn's relay sends a credential with no billing class, such as a login and a key together (#5573 review
 * F3): the turn runs, and no Google result may reach it.
 */
const RECIPIENT_UNCLASSIFIED: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The credential this turn sends its model provider has no single billing class (it carries a login and a key together, or no credential the host recognises), so the host cannot tell which recipient a Google result would reach. Nothing was sent to Google. The owner can configure one credential for this provider.",
};
const declined = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "approval_declined",
  reason: "training_declined",
  message: `The owner chose not to send Google results to ${named(recipient)}. Nothing was sent to Google.`,
});
/** The chat holds Google results from an account the host did not record (#5547): no confirmation can name it. */
const UNRECORDED_ACCOUNT: GoogleError = {
  code: "policy_denied",
  reason: "training_unconfirmed",
  message:
    "This chat holds Google results from an account the host did not record, so no owner's confirmation can cover them and no model provider may receive them. Nothing was sent.",
};
/** The tool name of a warning raised before a turn's inference, which no tool call caused, and of its audit line (#5547). */
const RETAINED_HISTORY_TOOL = "google_retained_history";

export function createGoogleTrainingGate(options: {
  store: Pick<GoogleTrainingConfirmations, "find" | "confirm" | "withdraw">;
  brainId: string;
  principal(principalId: string): GooglePrincipalKind;
  now(): number;
  /** Where a store failure is recorded; a failing report changes nothing. */
  report?: (message: string) => void;
}): GoogleTrainingGate {
  const report = (message: string) => {
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  const failure = (error: unknown) => (error instanceof Error ? error.name : typeof error);
  // One card at a time per recipient and account: a later call waits for the earlier one, then reads again.
  const queues = new Map<string, Promise<unknown>>();
  const current = (turn: GoogleToolsTurn): boolean => {
    try {
      return (
        !turn.signal?.aborted &&
        turn.isCurrent?.() === true &&
        options.principal(turn.principalId) === "owner"
      );
    } catch {
      return false;
    }
  };
  // An owner's client is connected to show the card now; otherwise it would only wait for a reconnect.
  const ownerSurface = (turn: GoogleToolsTurn): boolean => {
    try {
      return (turn.connectedPrincipals?.() ?? []).some(
        (principalId) => options.principal(principalId) === "owner",
      );
    } catch {
      return false;
    }
  };

  /** The recipient the turn names now, with its generation; null when it names none. The generation is read first, so a change in between lapses the admission. */
  const recipientOf = (turn: GoogleToolsTurn): Admitted | null => {
    try {
      const generation = turn.trainingGeneration?.() ?? 0;
      const raw = turn.trainingRecipient?.();
      if (!raw || typeof generation !== "number") return null;
      const recipient = GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA.parse(raw);
      return { recipient, key: googleTrainingRecipientKey(recipient), generation };
    } catch {
      return null;
    }
  };
  /** Whether the turn names no recipient because its relay's credential has no billing class (#5573 review F3). */
  const unclassified = (turn: GoogleToolsTurn): boolean => {
    try {
      return turn.trainingRecipientUnclassified?.() === true;
    } catch {
      return false;
    }
  };
  /** Whether the recipient a call was admitted for still stands: the same generation, naming the same recipient. */
  const stands = (turn: GoogleToolsTurn, admitted: Admitted): boolean => {
    const now = recipientOf(turn);
    return now !== null && now.generation === admitted.generation && now.key === admitted.key;
  };

  async function decide(
    turn: GoogleToolsTurn,
    admitted: Admitted,
    account: string,
    toolName: () => string,
  ): Promise<GoogleError | null> {
    const { recipient } = admitted;
    // A call that waited for a sibling's warning is decided for the recipient it was admitted for, or not at all.
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    const confirmed = () => options.store.find(options.brainId, recipient, account) !== null;
    try {
      if (confirmed()) return null;
    } catch (error) {
      report(
        `Google training confirmations could not be read (${failure(error)}); the call was refused.`,
      );
      return RECORD_UNAVAILABLE;
    }
    // Voice never shows the warning and never grants it, and nor does a turn no owner can see now.
    if (
      turn.posture !== "interactive" ||
      !turn.requestPermission ||
      !current(turn) ||
      !ownerSurface(turn)
    )
      return unconfirmed(recipient);
    const input = GOOGLE_TRAINING_WARNING_SCHEMA.parse({ request: "training", recipient, account });
    // The warning holds only while its recipient stands (#5550): it is withdrawn when that stops, and first
    // delivered only while an owner's client can see it. Once delivered, a disconnect leaves it pending (#5573).
    const withdraw = new AbortController();
    const holds = () => {
      if (!withdraw.signal.aborted && !stands(turn, admitted)) withdraw.abort(WITHDRAWN_CHANGED);
    };
    let unwatch: (() => void) | undefined;
    try {
      unwatch = turn.watch?.(holds);
    } catch {
      unwatch = undefined;
    }
    holds();
    let decision: Awaited<ReturnType<NonNullable<GoogleToolsTurn["requestPermission"]>>> | null;
    try {
      const asked = turn.requestPermission({
        kind: "google",
        toolUseId: `google-training-${randomUUID()}`,
        ...(turn.sourceToolUseId ? { sourceToolUseId: turn.sourceToolUseId } : {}),
        toolName: toolName(),
        input,
        description: "Send Google results to this model provider?",
        withdrawal: {
          signal: withdraw.signal,
          deliverable: () => stands(turn, admitted) && ownerSurface(turn),
        },
      });
      // A withdrawn warning answers the call at once, whatever the card's own settlement does.
      decision = await Promise.race([asked, whenAborted(withdraw.signal)]);
    } catch {
      decision = null;
    } finally {
      try {
        unwatch?.();
      } catch {
        /* Released with the turn. */
      }
    }
    // The recipient changed while the warning was open: nothing is recorded, whatever the answer.
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    if (!decision) return unconfirmed(recipient);
    if (decision.behavior === "deny")
      return decision.userDenied ? declined(recipient) : unconfirmed(recipient);
    // Only Proceed, from the owner who still holds the turn, records anything.
    if (
      !GOOGLE_TRAINING_ANSWER_SCHEMA.safeParse(decision.updatedInput).success ||
      decision.forSession ||
      decision.always ||
      !current(turn)
    )
      return unconfirmed(recipient);
    const id = randomUUID();
    let failed = false;
    try {
      await options.store.confirm({
        id,
        brainId: options.brainId,
        recipient,
        account,
        principalId: turn.principalId,
        at: options.now(),
      });
      // The record is read back: a write whose reply said nothing proves nothing.
      if (!confirmed()) throw new Error("The confirmation was not found after it was recorded.");
    } catch (error) {
      report(
        `An accepted Google training warning could not be recorded (${failure(error)}); nothing was sent.`,
      );
      failed = true;
    }
    const stale = !stands(turn, admitted);
    // Recorded for the recipient that stood: the owner's consent stays, even when this call can no longer use it.
    if (!failed && !stale) return current(turn) ? null : recordedButStopped(recipient);
    // This attempt's row is reconciled by its id (#5573): a write that failed may still have committed, and
    // one whose recipient went stale while it was written must not stay. Only this attempt's row goes, so the
    // refusal can say nothing stays recorded; one whose removal failed is named as recorded only when it reads
    // back as still there, and as possibly recorded when that, or the write itself, cannot be known.
    try {
      await options.store.withdraw(options.brainId, id);
    } catch (error) {
      report(
        `A Google training confirmation ${failed ? "whose recording failed" : "recorded while its recipient changed"} could not be removed (${failure(error)}).`,
      );
      if (failed) return mayRemain(recipient, stale);
      // A removal that threw may still have committed (#5573 review F7): the row is read back, by this attempt's id.
      let remains: boolean | null = null;
      try {
        remains = options.store.find(options.brainId, recipient, account)?.id === id;
      } catch (readBack) {
        report(
          `A Google training confirmation whose removal failed could not be read back (${failure(readBack)}).`,
        );
      }
      return remains === null
        ? removalUnknown(recipient)
        : remains
          ? recordedForChanged(recipient)
          : RECIPIENT_CHANGED;
    }
    return stale ? RECIPIENT_CHANGED : RECORD_UNAVAILABLE;
  }

  /** Every account as a confirmation can name it, or the refusal for one that no confirmation can name. */
  const addressesOf = (accounts: readonly string[]): string[] | GoogleError => {
    const addresses = new Set<string>();
    for (const account of [...new Set(accounts)].sort()) {
      const mailbox = parseGoogleMailbox(account);
      if (!mailbox.ok) return UNRECORDED_ACCOUNT;
      addresses.add(mailbox.mailbox.address);
    }
    return [...addresses];
  };
  /**
   * Whether the admitted recipient still stands and holds a confirmation for every address now (#5547 review F4):
   * read after every warning wait, since a confirmation that passed before a later account's card may have been
   * withdrawn while that card waited.
   */
  const standing = (
    turn: GoogleToolsTurn,
    admitted: Admitted,
    addresses: readonly string[],
  ): GoogleError | null => {
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    try {
      for (const address of addresses)
        if (options.store.find(options.brainId, admitted.recipient, address) === null)
          return unconfirmed(admitted.recipient);
    } catch (error) {
      report(
        `Google training confirmations could not be read (${failure(error)}); the request was refused.`,
      );
      return RECORD_UNAVAILABLE;
    }
    return null;
  };

  /** Decides one recipient and account after the earlier decision for the same pair, so one card serves both. */
  async function queued(
    turn: GoogleToolsTurn,
    admitted: Admitted,
    address: string,
    toolName: () => string,
  ): Promise<GoogleError | null> {
    const key = JSON.stringify([admitted.key, address]);
    const before = queues.get(key) ?? Promise.resolve();
    const run = () => decide(turn, admitted, address, toolName);
    const mine = before.then(run, run).catch(() => RECORD_UNAVAILABLE);
    queues.set(key, mine);
    try {
      return await mine;
    } finally {
      if (queues.get(key) === mine) queues.delete(key);
    }
  }

  return {
    async admit(turn, account, tool) {
      const admitted = recipientOf(turn);
      if (!admitted)
        return unclassified(turn)
          ? { ok: false, error: RECIPIENT_UNCLASSIFIED, cause: "credential_unclassified" }
          : { ok: false, error: RECIPIENT_UNKNOWN };
      const mailbox = parseGoogleMailbox(account);
      if (!mailbox.ok) return { ok: false, error: RECORD_UNAVAILABLE };
      const error = await queued(
        turn,
        admitted,
        mailbox.mailbox.address,
        () => turn.toolName?.(tool) ?? tool,
      );
      if (error) return { ok: false, error };
      return {
        ok: true,
        recheck: (stage) =>
          stands(turn, admitted)
            ? null
            : stage === "dispatch"
              ? RECIPIENT_CHANGED
              : RECIPIENT_CHANGED_WITHHELD,
      };
    },

    async retained(turn, accounts) {
      try {
        const held = [...new Set(accounts)].sort();
        if (held.length === 0) return null;
        // A recipient the host cannot name may receive none of it, whichever account it came from.
        const admitted = recipientOf(turn);
        if (!admitted) return unclassified(turn) ? RECIPIENT_UNCLASSIFIED : RECIPIENT_UNKNOWN;
        // Every account must be one a confirmation can name before any is asked about.
        const addresses = addressesOf(held);
        if (!Array.isArray(addresses)) return addresses;
        // One account at a time, each as a call for it would be decided: confirmed, or asked, or refused.
        for (const address of addresses) {
          const error = await queued(turn, admitted, address, () => RETAINED_HISTORY_TOOL);
          if (error) return error;
        }
        // After every wait, the whole set again (#5547 review F4): an account confirmed before a later account's card
        // may have been withdrawn while it waited. Nothing is awaited between this and the answer.
        return standing(turn, admitted, addresses);
      } catch {
        return RECORD_UNAVAILABLE;
      }
    },

    holds(turn, accounts) {
      try {
        if (accounts.length === 0) return null;
        const admitted = recipientOf(turn);
        if (!admitted) return unclassified(turn) ? RECIPIENT_UNCLASSIFIED : RECIPIENT_UNKNOWN;
        const addresses = addressesOf(accounts);
        return Array.isArray(addresses) ? standing(turn, admitted, addresses) : addresses;
      } catch {
        return RECORD_UNAVAILABLE;
      }
    },
  };
}

/** The host's one check before any model receives a chat's history (#5547): the chat's marker, then the gate. */
export interface GoogleHistoryAdmission {
  /**
   * Every Google account whose data the chat holds, from its marker (`google_chat_markers`): an address as the
   * training gate normalizes it, or an empty one the host did not record. Throws when the marker cannot be read.
   */
  accounts(sessionId: string): readonly string[];
  /**
   * Before inference that carries the history of `sessions` (a turn's chat, and on a handoff's first turn its
   * source): null admits; otherwise the refusal, recorded as a `google_call` audit line with the cause
   * `retained_google_data`. An unreadable marker refuses. Never throws.
   */
  admit(turn: GoogleToolsTurn, sessions: readonly string[]): Promise<GoogleError | null>;
  /**
   * The same check, synchronously and without asking (#5547 review F4), at the last boundary before a request
   * leaves: the marks and confirmations as they are now. A refusal is audited as `admit`'s is. Never throws.
   */
  holds(turn: GoogleToolsTurn, sessions: readonly string[]): GoogleError | null;
}

/** The marker could not be read, so which accounts' results the chat holds is unknown (#5547). */
const MARKER_UNAVAILABLE: GoogleError = {
  code: "unavailable",
  reason: "training_record_unavailable",
  message:
    "The host could not read which Google accounts' results this chat holds, so nothing was sent to the model provider. The next request checks again.",
};

export function createGoogleHistoryAdmission(options: {
  gate: Pick<GoogleTrainingGate, "retained" | "holds">;
  accounts(sessionId: string): readonly string[];
  /** Records the refusal's audit line; a failure is reported and changes nothing. */
  audit?: (
    scope: { turnId: string | null; sessionId: string | null; actor: "interactive" | "voice" },
    event: GoogleCallAudit,
  ) => Promise<void> | void;
  report?: (message: string) => void;
}): GoogleHistoryAdmission {
  const report = (message: string) => {
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  /** Reports and audits one refusal; the audit's own failure is reported and changes nothing. */
  async function refused(
    turn: GoogleToolsTurn,
    sessions: readonly string[],
    refusal: GoogleError,
  ): Promise<void> {
    report(
      `A model request carrying Google results this chat holds was refused (${refusal.reason ?? refusal.code}).`,
    );
    try {
      let actor: "interactive" | "voice" = "interactive";
      try {
        actor = turn.posture === "voice" ? "voice" : "interactive";
      } catch {
        /* Unknown is interactive. */
      }
      await options.audit?.(
        { turnId: turn.turnId, sessionId: sessions[0] ?? null, actor },
        {
          callId: randomUUID(),
          tool: RETAINED_HISTORY_TOOL,
          operation: null,
          view: null,
          outcome: "refused",
          code: refusal.code,
          reason: refusal.reason,
          cause: "retained_google_data",
        },
      );
    } catch (error) {
      report(
        `A refused model request's Google audit line was not recorded (${failureName(error)}).`,
      );
    }
  }
  return {
    accounts: (sessionId) => options.accounts(sessionId),
    async admit(turn, sessions) {
      let refusal: GoogleError | null;
      try {
        const accounts = sessions.flatMap((sessionId) => options.accounts(sessionId));
        refusal = accounts.length === 0 ? null : await options.gate.retained(turn, accounts);
      } catch {
        refusal = MARKER_UNAVAILABLE;
      }
      if (refusal) await refused(turn, sessions, refusal);
      return refusal;
    },
    holds(turn, sessions) {
      let refusal: GoogleError | null;
      try {
        const accounts = sessions.flatMap((sessionId) => options.accounts(sessionId));
        refusal = accounts.length === 0 ? null : options.gate.holds(turn, accounts);
      } catch {
        refusal = MARKER_UNAVAILABLE;
      }
      // The request is refused now; its record follows.
      if (refusal) void refused(turn, sessions, refusal);
      return refusal;
    },
  };
}

const failureName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/** Settles null once `signal` aborts; never rejects. */
function whenAborted(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", () => resolve(null), { once: true });
  });
}

/**
 * Whether a voice provider may receive a chat's Google results (#5127): a
 * confirmation for that provider and the policy's Google account. Voice never
 * shows the warning, so the confirmation comes from elsewhere; without one,
 * or when anything cannot be read, the answer is no and the text is withheld.
 */
export function googleVoiceConfirmed(
  store: Pick<GoogleTrainingConfirmations, "find">,
  brainId: string,
  providerId: string,
  account: string | null | undefined,
): boolean {
  try {
    if (!account || !(GOOGLE_TRAINING_VOICE_PROVIDERS as readonly string[]).includes(providerId))
      return false;
    const mailbox = parseGoogleMailbox(account);
    if (!mailbox.ok) return false;
    return (
      store.find(
        brainId,
        { kind: "voice", provider: providerId as (typeof GOOGLE_TRAINING_VOICE_PROVIDERS)[number] },
        mailbox.mailbox.address,
      ) !== null
    );
  } catch {
    return false;
  }
}
