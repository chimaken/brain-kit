/**
 * Why the host refused a model request because the chat holds Google results
 * (#5547): one reviewed sentence per refusal reason the turn's inference check
 * gives, so every surface that reports such a refusal says why in the same
 * words (#5612 items 17 and 21): Claude's relay refusal (`hostRefusal`,
 * `packages/ui-backend-claude/src/host-refusal.ts`) and the refusal of the
 * turn's model lent to pi's web search (`createWebAccess`,
 * `packages/ui-server/src/ws/bridge-capabilities/web.ts`). Each says what
 * happened in plain words and names the next step; none names a code.
 */
import type { GOOGLE_TRAINING_REFUSAL_REASONS } from "../tool-contracts/google.js";

/** The training refusal reasons, and the check's own failure (`inference_admission_unavailable`). */
type GoogleHistoryRefusalReason =
  | (typeof GOOGLE_TRAINING_REFUSAL_REASONS)[number]
  | "inference_admission_unavailable";

const GOOGLE_HISTORY_REFUSALS: Readonly<Record<GoogleHistoryRefusalReason, string>> = Object.freeze(
  {
    training_unconfirmed:
      "This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat.",
    training_declined:
      "This chat holds Google results the owner chose not to send to this model provider, so nothing was sent; continue in a new chat, or choose Proceed when Brain asks again.",
    training_recipient_unknown:
      "This chat holds Google results, and the host could not tell which model provider this request would reach, so nothing was sent; try again, or continue in a new chat.",
    training_record_unavailable:
      "This chat may hold Google results, and the host could not read its record of them or the owner's confirmations, so nothing was sent; try again.",
    inference_admission_unavailable:
      "The host could not check whether this request carries Google results this chat holds, so nothing was sent; try again.",
  },
);

/** The reviewed sentence for a refusal reason, or undefined for any reason that is not one of the check's. */
export function googleHistoryRefusal(reason: string | undefined): string | undefined {
  return reason !== undefined && Object.hasOwn(GOOGLE_HISTORY_REFUSALS, reason)
    ? GOOGLE_HISTORY_REFUSALS[reason as GoogleHistoryRefusalReason]
    : undefined;
}
