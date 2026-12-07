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
 *    refused (`training_recipient_unknown`).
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
 *    that does not commit sends nothing (`training_record_unavailable`).
 *    Don't send sends nothing (`training_declined`), and a card that closes
 *    unanswered sends nothing (`training_unconfirmed`).
 * 5. The admission is bound to the recipient's generation
 *    (`GoogleToolsTurn.trainingGeneration`, #5550). When the recipient
 *    changes or is lost, an open warning is withdrawn, a Proceed records
 *    nothing, and a call still waiting or admitted refuses
 *    (`training_recipient_unknown`): the host checks again immediately before
 *    the Google request, before each request leaves the transport, and after
 *    each await on the way to the model (#5573). A confirmation written while
 *    its recipient went stale is removed, exactly that attempt's row; one
 *    that cannot be removed is named in the refusal as recorded for the
 *    recipient the warning named, which is the only one it covers.
 *
 * Calls for the same recipient and account wait for each other's card, so
 * one answer serves them, and a sibling call never shows a second card.
 */
import { randomUUID } from "node:crypto";
import { parseGoogleMailbox, type GoogleError, type GooglePrincipalKind } from "@schlessera/brain-common/internal/google-operations";
import { GOOGLE_TRAINING_ANSWER_SCHEMA, GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA, GOOGLE_TRAINING_VOICE_PROVIDERS, GOOGLE_TRAINING_WARNING_SCHEMA, googleTrainingRecipientKey,
  type GmailReadToolName, type GoogleTrainingModelRecipient } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleToolsTurn } from "./host.js";
import type { GoogleTrainingConfirmations } from "./training-confirmations.js";

/**
 * One call's training admission (#5550). A refusal sends Google nothing. An
 * admission holds for the recipient generation it was decided under:
 * `recheck` answers null while that still stands, and otherwise the refusal
 * for that stage: `dispatch` before a Google request leaves, immediately
 * before the read and inside the transport before each request (#5573),
 * nothing sent; `release` after each await on the way to the model,
 * withheld.
 */
type GoogleTrainingAdmission =
  | { ok: false; error: GoogleError }
  | { ok: true; recheck(stage: "dispatch" | "release"): GoogleError | null };

export interface GoogleTrainingGate {
  /** Never throws. */
  admit(turn: GoogleToolsTurn, account: string, tool: GmailReadToolName): Promise<GoogleTrainingAdmission>;
}

/** The recipient a call is admitted for, with the generation it was named under. */
interface Admitted { recipient: GoogleTrainingModelRecipient; key: string; generation: number }

/** The model-facing name of a recipient: its origin, backend and billing, never a label someone chose. */
function named(recipient: GoogleTrainingModelRecipient): string {
  return `the model provider at ${recipient.origin} (${recipient.backend}, ${recipient.billing === "unknown" ? "billing unknown" : recipient.billing})`;
}

const RECIPIENT_UNKNOWN: GoogleError = { code: "policy_denied", reason: "training_recipient_unknown",
  message: "The host could not establish which model provider this turn sends to, so no Google result may reach it. Nothing was sent to Google." };
const RECIPIENT_CHANGED: GoogleError = { code: "policy_denied", reason: "training_recipient_unknown",
  message: "The model provider this turn sends to changed while this call waited, so the host cannot say which provider a Google result would reach. Nothing was recorded or sent to Google." };
const RECIPIENT_CHANGED_WITHHELD: GoogleError = { code: "policy_denied", reason: "training_recipient_unknown",
  message: "The model provider this turn sends to changed while Google answered, so the host cannot say which provider the result would reach. The result was withheld." };
/** Why an open warning was withdrawn, shown where the card was. */
const WITHDRAWN_CHANGED = "The model provider this turn sends to changed, so this warning no longer applies. Nothing was sent to Google.";
const RECORD_UNAVAILABLE: GoogleError = { code: "unavailable", reason: "training_record_unavailable",
  message: "The host could not read or record the owner's confirmation that this model provider does not train on their data, so nothing was sent to Google. The next call checks again." };
const unconfirmed = (recipient: GoogleTrainingModelRecipient): GoogleError => ({ code: "policy_denied", reason: "training_unconfirmed",
  message: `Google results reach ${named(recipient)} only after the owner confirms on screen that it does not train on their data, and there is no such confirmation for this Google account. Nothing was sent to Google. Ask for this in a typed conversation, where Brain shows the owner that warning.` });
/** A Proceed recorded while its recipient went stale, whose row could not be removed (#5573). */
const recordedForChanged = (recipient: GoogleTrainingModelRecipient): GoogleError => ({ code: "policy_denied", reason: "training_recipient_unknown",
  message: `The model provider this turn sends to changed while the owner's confirmation was recorded. The confirmation was recorded for ${named(recipient)}, the provider the warning named, and could not be removed; it covers only that provider. Nothing was sent to Google.` });
const declined = (recipient: GoogleTrainingModelRecipient): GoogleError => ({ code: "approval_declined", reason: "training_declined",
  message: `The owner chose not to send Google results to ${named(recipient)}. Nothing was sent to Google.` });

export function createGoogleTrainingGate(options: {
  store: Pick<GoogleTrainingConfirmations, "find" | "confirm" | "withdraw">;
  brainId: string;
  principal(principalId: string): GooglePrincipalKind;
  now(): number;
  /** Where a store failure is recorded; a failing report changes nothing. */
  report?: (message: string) => void;
}): GoogleTrainingGate {
  const report = (message: string) => { try { options.report?.(message); } catch { /* Dropped. */ } };
  const failure = (error: unknown) => error instanceof Error ? error.name : typeof error;
  // One card at a time per recipient and account: a later call waits for the earlier one, then reads again.
  const queues = new Map<string, Promise<unknown>>();
  const current = (turn: GoogleToolsTurn): boolean => {
    try { return !turn.signal?.aborted && turn.isCurrent?.() === true && options.principal(turn.principalId) === "owner"; }
    catch { return false; }
  };
  // An owner's client is connected to show the card now; otherwise it would only wait for a reconnect.
  const ownerSurface = (turn: GoogleToolsTurn): boolean => {
    try { return (turn.connectedPrincipals?.() ?? []).some(principalId => options.principal(principalId) === "owner"); }
    catch { return false; }
  };

  /** The recipient the turn names now, with its generation; null when it names none. The generation is read first, so a change in between lapses the admission. */
  const recipientOf = (turn: GoogleToolsTurn): Admitted | null => {
    try {
      const generation = turn.trainingGeneration?.() ?? 0;
      const raw = turn.trainingRecipient?.();
      if (!raw || typeof generation !== "number") return null;
      const recipient = GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA.parse(raw);
      return { recipient, key: googleTrainingRecipientKey(recipient), generation };
    } catch { return null; }
  };
  /** Whether the recipient a call was admitted for still stands: the same generation, naming the same recipient. */
  const stands = (turn: GoogleToolsTurn, admitted: Admitted): boolean => {
    const now = recipientOf(turn);
    return now !== null && now.generation === admitted.generation && now.key === admitted.key;
  };

  async function decide(turn: GoogleToolsTurn, admitted: Admitted, account: string, tool: GmailReadToolName): Promise<GoogleError | null> {
    const { recipient } = admitted;
    // A call that waited for a sibling's warning is decided for the recipient it was admitted for, or not at all.
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    const confirmed = () => options.store.find(options.brainId, recipient, account) !== null;
    try { if (confirmed()) return null; }
    catch (error) { report(`Google training confirmations could not be read (${failure(error)}); the call was refused.`); return RECORD_UNAVAILABLE; }
    // Voice never shows the warning and never grants it, and nor does a turn no owner can see now.
    if (turn.posture !== "interactive" || !turn.requestPermission || !current(turn) || !ownerSurface(turn)) return unconfirmed(recipient);
    const input = GOOGLE_TRAINING_WARNING_SCHEMA.parse({ request: "training", recipient, account });
    // The warning holds only while its recipient stands (#5550): it is withdrawn when that stops, and first
    // delivered only while an owner's client can see it. Once delivered, a disconnect leaves it pending (#5573).
    const withdraw = new AbortController();
    const holds = () => {
      if (!withdraw.signal.aborted && !stands(turn, admitted)) withdraw.abort(WITHDRAWN_CHANGED);
    };
    let unwatch: (() => void) | undefined;
    try { unwatch = turn.watch?.(holds); } catch { unwatch = undefined; }
    holds();
    let decision: Awaited<ReturnType<NonNullable<GoogleToolsTurn["requestPermission"]>>> | null;
    try {
      const asked = turn.requestPermission({ kind: "google", toolUseId: `google-training-${randomUUID()}`,
        ...(turn.sourceToolUseId ? { sourceToolUseId: turn.sourceToolUseId } : {}),
        toolName: turn.toolName?.(tool) ?? tool, input, description: "Send Google results to this model provider?",
        withdrawal: { signal: withdraw.signal, deliverable: () => stands(turn, admitted) && ownerSurface(turn) } });
      // A withdrawn warning answers the call at once, whatever the card's own settlement does.
      decision = await Promise.race([asked, whenAborted(withdraw.signal)]);
    } catch { decision = null; }
    finally { try { unwatch?.(); } catch { /* Released with the turn. */ } }
    // The recipient changed while the warning was open: nothing is recorded, whatever the answer.
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    if (!decision) return unconfirmed(recipient);
    if (decision.behavior === "deny") return decision.userDenied ? declined(recipient) : unconfirmed(recipient);
    // Only Proceed, from the owner who still holds the turn, records anything.
    if (!GOOGLE_TRAINING_ANSWER_SCHEMA.safeParse(decision.updatedInput).success || decision.forSession || decision.always || !current(turn)) return unconfirmed(recipient);
    const id = randomUUID();
    try {
      await options.store.confirm({ id, brainId: options.brainId, recipient, account, principalId: turn.principalId, at: options.now() });
      // The record is read back: a write whose reply said nothing proves nothing.
      if (!confirmed()) throw new Error("The confirmation was not found after it was recorded.");
    } catch (error) {
      report(`An accepted Google training warning could not be recorded (${failure(error)}); nothing was sent.`);
      return RECORD_UNAVAILABLE;
    }
    if (!stands(turn, admitted)) {
      // The recipient went stale while the confirmation was written (#5573): only this attempt's row goes, so
      // nothing stays recorded; a row that cannot be removed is reported as recorded for the recipient it names.
      try { await options.store.withdraw(options.brainId, id); }
      catch (error) {
        report(`A Google training confirmation recorded while its recipient changed could not be removed (${failure(error)}).`);
        return recordedForChanged(recipient);
      }
      return RECIPIENT_CHANGED;
    }
    return current(turn) ? null : unconfirmed(recipient);
  }

  return {
    async admit(turn, account, tool) {
      const admitted = recipientOf(turn);
      if (!admitted) return { ok: false, error: RECIPIENT_UNKNOWN };
      const mailbox = parseGoogleMailbox(account);
      if (!mailbox.ok) return { ok: false, error: RECORD_UNAVAILABLE };
      const address = mailbox.mailbox.address;
      const key = JSON.stringify([admitted.key, address]);
      const before = queues.get(key) ?? Promise.resolve();
      const mine = before.then(() => decide(turn, admitted, address, tool), () => decide(turn, admitted, address, tool))
        .catch(() => RECORD_UNAVAILABLE);
      queues.set(key, mine);
      let error: GoogleError | null;
      try { error = await mine; }
      finally { if (queues.get(key) === mine) queues.delete(key); }
      if (error) return { ok: false, error };
      return { ok: true, recheck: stage => stands(turn, admitted) ? null : stage === "dispatch" ? RECIPIENT_CHANGED : RECIPIENT_CHANGED_WITHHELD };
    },
  };
}

/** Settles null once `signal` aborts; never rejects. */
function whenAborted(signal: AbortSignal): Promise<null> {
  return new Promise(resolve => {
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
export function googleVoiceConfirmed(store: Pick<GoogleTrainingConfirmations, "find">, brainId: string, providerId: string,
  account: string | null | undefined): boolean {
  try {
    if (!account || !(GOOGLE_TRAINING_VOICE_PROVIDERS as readonly string[]).includes(providerId)) return false;
    const mailbox = parseGoogleMailbox(account);
    if (!mailbox.ok) return false;
    return store.find(brainId, { kind: "voice", provider: providerId as typeof GOOGLE_TRAINING_VOICE_PROVIDERS[number] }, mailbox.mailbox.address) !== null;
  } catch { return false; }
}
