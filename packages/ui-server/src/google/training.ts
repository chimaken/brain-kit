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
 *    call asks again.
 * 4. Proceed records the confirmation, dated, before the call runs; a record
 *    that does not commit sends nothing (`training_record_unavailable`).
 *    Don't send sends nothing (`training_declined`), and a card that closes
 *    unanswered sends nothing (`training_unconfirmed`).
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

export interface GoogleTrainingGate {
  /** Null lets the call run; an error refuses it, with nothing sent to Google. Never throws. */
  admit(turn: GoogleToolsTurn, account: string, tool: GmailReadToolName): Promise<GoogleError | null>;
}

/** The model-facing name of a recipient: its origin, backend and billing, never a label someone chose. */
function named(recipient: GoogleTrainingModelRecipient): string {
  return `the model provider at ${recipient.origin} (${recipient.backend}, ${recipient.billing === "unknown" ? "billing unknown" : recipient.billing})`;
}

const RECIPIENT_UNKNOWN: GoogleError = { code: "policy_denied", reason: "training_recipient_unknown",
  message: "The host could not establish which model provider this turn sends to, so no Google result may reach it. Nothing was sent to Google." };
const RECORD_UNAVAILABLE: GoogleError = { code: "unavailable", reason: "training_record_unavailable",
  message: "The host could not read or record the owner's confirmation that this model provider does not train on their data, so nothing was sent to Google. The next call checks again." };
const unconfirmed = (recipient: GoogleTrainingModelRecipient): GoogleError => ({ code: "policy_denied", reason: "training_unconfirmed",
  message: `Google results reach ${named(recipient)} only after the owner confirms on screen that it does not train on their data, and there is no such confirmation for this Google account. Nothing was sent to Google. Ask for this in a typed conversation, where Brain shows the owner that warning.` });
const declined = (recipient: GoogleTrainingModelRecipient): GoogleError => ({ code: "approval_declined", reason: "training_declined",
  message: `The owner chose not to send Google results to ${named(recipient)}. Nothing was sent to Google.` });

export function createGoogleTrainingGate(options: {
  store: Pick<GoogleTrainingConfirmations, "find" | "confirm">;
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

  async function decide(turn: GoogleToolsTurn, recipient: GoogleTrainingModelRecipient, account: string, tool: GmailReadToolName): Promise<GoogleError | null> {
    const confirmed = () => options.store.find(options.brainId, recipient, account) !== null;
    try { if (confirmed()) return null; }
    catch (error) { report(`Google training confirmations could not be read (${failure(error)}); the call was refused.`); return RECORD_UNAVAILABLE; }
    // Voice never shows the warning and never grants it, and nor does a turn no owner can see now.
    if (turn.posture !== "interactive" || !turn.requestPermission || !current(turn) || !ownerSurface(turn)) return unconfirmed(recipient);
    const input = GOOGLE_TRAINING_WARNING_SCHEMA.parse({ request: "training", recipient, account });
    let decision: Awaited<ReturnType<NonNullable<GoogleToolsTurn["requestPermission"]>>>;
    try {
      decision = await turn.requestPermission({ kind: "google", toolUseId: `google-training-${randomUUID()}`,
        ...(turn.sourceToolUseId ? { sourceToolUseId: turn.sourceToolUseId } : {}),
        toolName: turn.toolName?.(tool) ?? tool, input, description: "Send Google results to this model provider?" });
    } catch { return unconfirmed(recipient); }
    if (decision.behavior === "deny") return decision.userDenied ? declined(recipient) : unconfirmed(recipient);
    // Only Proceed, from the owner who still holds the turn, records anything.
    if (!GOOGLE_TRAINING_ANSWER_SCHEMA.safeParse(decision.updatedInput).success || decision.forSession || decision.always || !current(turn)) return unconfirmed(recipient);
    try {
      await options.store.confirm({ id: randomUUID(), brainId: options.brainId, recipient, account, principalId: turn.principalId, at: options.now() });
      // The record is read back: a write whose reply said nothing proves nothing.
      if (!confirmed()) throw new Error("The confirmation was not found after it was recorded.");
    } catch (error) {
      report(`An accepted Google training warning could not be recorded (${failure(error)}); nothing was sent.`);
      return RECORD_UNAVAILABLE;
    }
    return current(turn) ? null : unconfirmed(recipient);
  }

  return {
    async admit(turn, account, tool) {
      let recipient: GoogleTrainingModelRecipient | null = null;
      try {
        const raw = turn.trainingRecipient?.();
        recipient = raw ? GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA.parse(raw) : null;
      } catch { recipient = null; }
      if (!recipient) return RECIPIENT_UNKNOWN;
      const mailbox = parseGoogleMailbox(account);
      if (!mailbox.ok) return RECORD_UNAVAILABLE;
      const address = mailbox.mailbox.address;
      const key = JSON.stringify([googleTrainingRecipientKey(recipient), address]);
      const before = queues.get(key) ?? Promise.resolve();
      const mine = before.then(() => decide(turn, recipient, address, tool), () => decide(turn, recipient, address, tool))
        .catch(() => RECORD_UNAVAILABLE);
      queues.set(key, mine);
      try { return await mine; }
      finally { if (queues.get(key) === mine) queues.delete(key); }
    },
  };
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
