/**
 * The host's reversible Gmail write factories (#4213): `gmail.modify` and
 * `gmail.draft.save` over Google's MCP write tools, prepared by the shared
 * preparation in common (`prepareGmailModify`, `prepareGmailDraft`) and run by
 * the write engine (`./write-engine.ts`), which holds the account lock, decides,
 * shows the card, records the decision and inverse, and admits each dispatch.
 * Send, draft delete and trash have no factory yet (#4214): the engine refuses
 * them `transport_incompatible/writes_unavailable`.
 */
import type { Database } from "bun:sqlite";
import { GMAIL_CONFIRMATION_NOT_SHOWN, gmailHiddenLabels, prepareGmailDraft, prepareGmailModify, type GmailDraftProvenance } from "@schlessera/brain-common/internal/google-mcp";
import { GooglePreparationError } from "@schlessera/brain-common/internal/google-operations";
import { GMAIL_TOOL_NAMES, GOOGLE_APPROVAL_CARD_BYTES, GOOGLE_MAIL_APPROVAL_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleWriteFactories, PreparedGoogleWrite } from "./write-engine.js";

/** How long an inverse, and an update's snapshot, is kept: seven days (plan §7). */
const INVERSE_LIFETIME_MS = 604_800_000;
const NOT_ADMITTED = { code: "policy_denied", reason: "check_not_admitted", message: "This Google change has no admission without a dispatch; nothing was sent." } as const;

/**
 * What this chat's own records say about a draft: whether brain-kit created
 * it, and its last post-write fingerprint. Scoped to the chat's session, owner,
 * brain and account; a missing, unconfirmed or unreadable record is no proof,
 * so the update escalates.
 */
export function gmailDraftProvenance(db: Database, scope: { sessionId: string; principalId: string; brainId: string; account: string }, draftId: string, now = Date.now()): GmailDraftProvenance {
  try {
    const rows = db.query<{ state: string; inverse_json: string }, [string, string, string, string, number]>(`SELECT state,inverse_json FROM google_inverses
      WHERE session_id=? AND principal_id=? AND brain_id=? AND account_identity=? AND operation='gmail.draft.save' AND expires_at>?
      ORDER BY decision_event_id DESC`).all(scope.sessionId, scope.principalId, scope.brainId, scope.account, now);
    for (const row of rows) {
      const inverse = JSON.parse(row.inverse_json) as { draft_id?: unknown; created_by_brain_kit?: unknown; result?: { id?: unknown; fingerprint?: unknown } };
      if (inverse.draft_id !== draftId && inverse.result?.id !== draftId) continue;
      const fingerprint = inverse.result?.fingerprint;
      return { createdByBrainKit: inverse.created_by_brain_kit === true,
        fingerprint: row.state === "confirmed" && typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : null };
    }
  } catch { /* Unreadable provenance escalates this update only. */ }
  return { createdByBrainKit: false, fingerprint: null };
}

export function createGmailWriteFactories(options: { db: Database; brainId: string; now?: () => number }): GoogleWriteFactories {
  const now = options.now ?? Date.now;
  const factory: NonNullable<GoogleWriteFactories["gmail.modify"]> = async (turn, call, accountIdentity, io) => {
    const policy = turn.policy()!;
    const opened = await io.transport(policy.account!);
    if (!opened.ok) throw new GooglePreparationError(opened.error);
    const signal = turn.write?.signal ?? turn.signal ?? new AbortController().signal;
    const ctx = { client: opened.client, account: accountIdentity, hiddenLabels: gmailHiddenLabels(policy), signal };
    let operation: "gmail.modify" | "gmail.draft.save";
    let prepared: Awaited<ReturnType<typeof prepareGmailModify>> | Awaited<ReturnType<typeof prepareGmailDraft>>;
    if (call.tool === GMAIL_TOOL_NAMES.modify) {
      operation = "gmail.modify";
      prepared = await prepareGmailModify(ctx, call.input);
    } else if (call.tool === GMAIL_TOOL_NAMES.draft) {
      operation = "gmail.draft.save";
      const sessionId = turn.sessionId();
      const provenance = call.input.action === "update" && call.input.draft_id && sessionId
        ? gmailDraftProvenance(options.db, { sessionId, principalId: turn.principalId, brainId: options.brainId, account: accountIdentity }, call.input.draft_id, now())
        : { createdByBrainKit: false, fingerprint: null };
      prepared = await prepareGmailDraft(ctx, call.input, provenance);
    } else throw new Error("Unexpected Gmail write factory operation");
    const parsedCard = GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({ operation, effect: "reversible", tainted: false, entities: [],
      offers: { allow_always: false, allow_for_session: false }, payload: prepared.payload });
    if (!parsedCard.success) throw new GooglePreparationError({ code: "draft_not_displayable", reason: "card_schema",
      message: "This change cannot be represented completely on an approval card; nothing was changed." });
    const card = parsedCard.data;
    // Bound the whole eventual card, the decision's entities included: a change the policy
    // admits without a card must still be one a card could show.
    if (new TextEncoder().encode(JSON.stringify({ ...card, entities: operation === "gmail.draft.save" ? ["drafts"] : [] })).length > GOOGLE_APPROVAL_CARD_BYTES)
      throw new GooglePreparationError({ code: "draft_not_displayable", reason: "card_too_large", message: "This change is too large to show completely on one approval card; nothing was changed." });
    const at = now();
    return { operation, input: call.input, card, facts: prepared.facts, classificationFacts: prepared.classificationFacts, dispatches: prepared.dispatches,
      inverse: { ...prepared.inverse, createdAt: at, expiresAt: at + INVERSE_LIFETIME_MS },
      // Without the engine's hooks, a write that needs no call is not admitted and Google's confirmation is declined.
      execute: (finalAdmission, _cleanup, hooks) => prepared.execute({ admit: finalAdmission,
        check: () => hooks ? hooks.check() : NOT_ADMITTED,
        confirm: request => hooks ? hooks.confirm(request) : GMAIL_CONFIRMATION_NOT_SHOWN,
        answer: () => hooks ? hooks.answer() : GMAIL_CONFIRMATION_NOT_SHOWN,
        unanswered: request => hooks?.unanswered(request),
        unsent: failure => hooks?.unsent(failure) }) } satisfies PreparedGoogleWrite;
  };
  return { "gmail.modify": factory, "gmail.draft.save": factory };
}
