/**
 * The host's Gmail write factories over Google's MCP write tools, prepared by
 * the shared preparations in common and run by the write engine
 * (`./write-engine.ts`), which holds the account lock, decides, shows the
 * card, records the decision and inverse, and admits each dispatch:
 *
 * - `gmail.modify` and `gmail.draft.save` (#4213, `prepareGmailModify`,
 *   `prepareGmailDraft`), reversible, with their inverses;
 * - `gmail.draft.send` and `gmail.trash` (#4214, `prepareGmailSend`,
 *   `prepareGmailTrash`), irreversible, always on a card, with no inverse. A
 *   send's digest goes through the account's digest ledger: a recorded or
 *   pending digest refuses before any card, and a send reserves its digest
 *   synchronously at its final admission, immediately before the request
 *   that may send it.
 */
import type { Database } from "bun:sqlite";
import {
  GMAIL_CONFIRMATION_NOT_SHOWN,
  gmailHiddenLabels,
  prepareGmailDraft,
  prepareGmailModify,
  prepareGmailSend,
  prepareGmailTrash,
  type GmailDraftProvenance,
  type GmailWriteHooks,
} from "@schlessera/brain-common/internal/google-mcp";
import type { GoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import {
  GooglePreparationError,
  MCP_NOT_DISPATCHED,
  matchGoogleAllowList,
  type GoogleError,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GMAIL_TOOL_NAMES,
  GOOGLE_APPROVAL_CARD_BYTES,
  GOOGLE_MAIL_APPROVAL_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  SEND_MAY_HAVE_GONE,
  type GoogleWriteFactories,
  type PreparedGoogleWrite,
} from "./write-engine.js";

/** How long an inverse, and an update's snapshot, is kept: seven days (plan §7). */
const INVERSE_LIFETIME_MS = 604_800_000;
const NOT_ADMITTED = {
  code: "policy_denied",
  reason: "check_not_admitted",
  message: "This Google change has no admission without a dispatch; nothing was changed.",
} as const;

const STORE_UNAVAILABLE: GoogleError = {
  code: "unavailable",
  reason: "digest_store_unavailable",
  message: "Send replay protection is unavailable; the draft was not sent.",
};
/** What a recorded or pending digest answers: the same input is never sent twice, even from the draft a send left in place. */
const replay = (state: "pending" | "sent"): GoogleError =>
  state === "sent"
    ? {
        code: "already_sent",
        reason: "digest_recorded",
        message:
          "Exactly this input has already been sent, and it will not be sent again. Edit the draft to send something new.",
      }
    : {
        code: "outcome_unknown",
        reason: "digest_pending",
        message:
          "Exactly this input may already have been sent. Check Gmail's Sent folder, or edit the draft to send new input. This input will not be sent again.",
      };

/** The engine's hooks as the client's, declining what the engine does not admit when it gives none. */
function clientHooks(
  finalAdmission: () => GoogleError | null,
  hooks: Parameters<PreparedGoogleWrite["execute"]>[1],
): GmailWriteHooks {
  return {
    admit: finalAdmission,
    check: () => (hooks ? hooks.check() : NOT_ADMITTED),
    // Without the engine there is no inverse to record a change in, so a modify stops before its next call.
    changed: (messageId) =>
      hooks
        ? hooks.changed(messageId)
        : Promise.reject(new Error("No inverse records this change")),
    confirm: (request) => (hooks ? hooks.confirm(request) : GMAIL_CONFIRMATION_NOT_SHOWN),
    answer: () => (hooks ? hooks.answer() : GMAIL_CONFIRMATION_NOT_SHOWN),
    unanswered: (request) => hooks?.unanswered(request),
    unsent: (failure) => hooks?.unsent(failure),
  };
}

/** A prepared change the card schema and its byte bound accept, or a refusal before any card. */
function cardFor(
  operation: PreparedGoogleWrite["operation"],
  effect: "reversible" | "irreversible",
  payload: unknown,
  entities: string[],
) {
  const parsedCard = GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
    operation,
    effect,
    tainted: false,
    entities: [],
    offers: { allow_always: false, allow_for_session: false },
    payload,
  });
  if (!parsedCard.success)
    throw new GooglePreparationError({
      code: "draft_not_displayable",
      reason: "card_schema",
      message:
        "This change cannot be represented completely on an approval card; nothing was changed.",
    });
  const card = parsedCard.data;
  // Bound the whole eventual card, the decision's entities included: a change the policy
  // admits without a card must still be one a card could show.
  if (
    new TextEncoder().encode(JSON.stringify({ ...card, entities })).length >
    GOOGLE_APPROVAL_CARD_BYTES
  )
    throw new GooglePreparationError({
      code: "draft_not_displayable",
      reason: "card_too_large",
      message:
        "This change is too large to show completely on one approval card; nothing was changed.",
    });
  return card;
}

/**
 * What this chat's own records say about a draft: whether brain-kit created
 * it, and its last post-write fingerprint. Scoped to the chat's session, owner,
 * brain and account; a missing, unconfirmed or unreadable record is no proof,
 * so the update escalates.
 */
export function gmailDraftProvenance(
  db: Database,
  scope: { sessionId: string; principalId: string; brainId: string; account: string },
  draftId: string,
  now = Date.now(),
): GmailDraftProvenance {
  try {
    const rows = db
      .query<
        { state: string; inverse_json: string },
        [string, string, string, string, number]
      >(`SELECT state,inverse_json FROM google_inverses
      WHERE session_id=? AND principal_id=? AND brain_id=? AND account_identity=? AND operation='gmail.draft.save' AND expires_at>?
      ORDER BY decision_event_id DESC`)
      .all(scope.sessionId, scope.principalId, scope.brainId, scope.account, now);
    for (const row of rows) {
      const inverse = JSON.parse(row.inverse_json) as {
        draft_id?: unknown;
        created_by_brain_kit?: unknown;
        result?: { id?: unknown; fingerprint?: unknown };
      };
      if (inverse.draft_id !== draftId && inverse.result?.id !== draftId) continue;
      const fingerprint = inverse.result?.fingerprint;
      return {
        createdByBrainKit: inverse.created_by_brain_kit === true,
        fingerprint:
          row.state === "confirmed" &&
          typeof fingerprint === "string" &&
          /^[a-f0-9]{64}$/.test(fingerprint)
            ? fingerprint
            : null,
      };
    }
  } catch {
    /* Unreadable provenance escalates this update only. */
  }
  return { createdByBrainKit: false, fingerprint: null };
}

export function createGmailWriteFactories(options: {
  db: Database;
  brainId: string;
  now?: () => number;
  /** The account's digest ledger; without it, a send refuses `unavailable/digest_store_unavailable`. */
  ledger?: () => GoogleLedger;
}): GoogleWriteFactories {
  const now = options.now ?? Date.now;
  const factory: NonNullable<GoogleWriteFactories["gmail.modify"]> = async (
    turn,
    call,
    accountIdentity,
    io,
  ) => {
    const policy = turn.policy()!;
    const opened = await io.transport(policy.account!);
    if (!opened.ok) throw new GooglePreparationError(opened.error);
    const signal = turn.write?.signal ?? turn.signal ?? new AbortController().signal;
    const ctx = {
      client: opened.client,
      account: accountIdentity,
      hiddenLabels: gmailHiddenLabels(policy),
      signal,
    };
    let operation: "gmail.modify" | "gmail.draft.save";
    let prepared:
      | Awaited<ReturnType<typeof prepareGmailModify>>
      | Awaited<ReturnType<typeof prepareGmailDraft>>;
    if (call.tool === GMAIL_TOOL_NAMES.modify) {
      operation = "gmail.modify";
      prepared = await prepareGmailModify(ctx, call.input);
    } else if (call.tool === GMAIL_TOOL_NAMES.draft) {
      operation = "gmail.draft.save";
      const sessionId = turn.sessionId();
      const provenance =
        call.input.action === "update" && call.input.draft_id && sessionId
          ? gmailDraftProvenance(
              options.db,
              {
                sessionId,
                principalId: turn.principalId,
                brainId: options.brainId,
                account: accountIdentity,
              },
              call.input.draft_id,
              now(),
            )
          : { createdByBrainKit: false, fingerprint: null };
      prepared = await prepareGmailDraft(ctx, call.input, provenance);
    } else throw new Error("Unexpected Gmail write factory operation");
    const card = cardFor(
      operation,
      "reversible",
      prepared.payload,
      operation === "gmail.draft.save" ? ["drafts"] : [],
    );
    const at = now();
    return {
      operation,
      input: call.input,
      card,
      facts: prepared.facts,
      classificationFacts: prepared.classificationFacts,
      dispatches: prepared.dispatches,
      inverse: { ...prepared.inverse, createdAt: at, expiresAt: at + INVERSE_LIFETIME_MS },
      // Without the engine's hooks, a write that needs no call is not admitted and Google's confirmation is declined.
      execute: (finalAdmission, hooks) => prepared.execute(clientHooks(finalAdmission, hooks)),
    } satisfies PreparedGoogleWrite;
  };

  /** A trash: always a card, one `trash_message` call per message, and no inverse until one is proven (#4214 scope 3). */
  const trash: NonNullable<GoogleWriteFactories["gmail.trash"]> = async (
    turn,
    call,
    accountIdentity,
    io,
  ) => {
    if (call.tool !== GMAIL_TOOL_NAMES.trash)
      throw new Error("Unexpected Gmail trash factory operation");
    const policy = turn.policy()!;
    const opened = await io.transport(policy.account!);
    if (!opened.ok) throw new GooglePreparationError(opened.error);
    const signal = turn.write?.signal ?? turn.signal ?? new AbortController().signal;
    const prepared = await prepareGmailTrash(
      {
        client: opened.client,
        account: accountIdentity,
        hiddenLabels: gmailHiddenLabels(policy),
        signal,
      },
      call.input,
    );
    return {
      operation: "gmail.trash",
      input: call.input,
      card: cardFor("gmail.trash", "irreversible", prepared.payload, []),
      facts: prepared.facts,
      classificationFacts: prepared.classificationFacts,
      dispatches: prepared.dispatches,
      execute: (finalAdmission, hooks) => prepared.execute(clientHooks(finalAdmission, hooks)),
    } satisfies PreparedGoogleWrite;
  };

  /**
   * A send: exactly the `send_message` fields the card shows, never a
   * `draftId`. The digest of that input is checked before any card, reserved
   * at the final admission, confirmed once Google answers that it sent, and
   * released only when the transport proves Google cannot have run it. The
   * draft stays where it is: Google's server has no draft-delete tool, and the
   * recorded digest refuses to send it again unchanged.
   */
  const send: NonNullable<GoogleWriteFactories["gmail.draft.send"]> = async (
    turn,
    call,
    accountIdentity,
    io,
  ) => {
    if (call.tool !== GMAIL_TOOL_NAMES.send)
      throw new Error("Unexpected Gmail send factory operation");
    const policy = turn.policy()!;
    const opened = await io.transport(policy.account!);
    if (!opened.ok) throw new GooglePreparationError(opened.error);
    const signal = turn.write?.signal ?? turn.signal ?? new AbortController().signal;
    const prepared = await prepareGmailSend(
      {
        client: opened.client,
        account: accountIdentity,
        hiddenLabels: gmailHiddenLabels(policy),
        signal,
      },
      call.input.draft_id,
    );
    const recipients = prepared.payload.message;
    const payload = {
      ...prepared.payload,
      recipient_matches: (["to", "cc", "bcc"] as const).flatMap((field) =>
        matchGoogleAllowList(
          recipients[field].map((m) => m.address),
          policy.gmail.send_to,
          prepared.facts.self_addresses ?? [],
        ).map((match) => ({ field, address: match.input, entry: match.entry })),
      ),
    };
    const card = cardFor("gmail.draft.send", "irreversible", payload, []);
    const { digest } = prepared;
    const ledger = () => {
      if (!options.ledger) throw new GooglePreparationError(STORE_UNAVAILABLE);
      return options.ledger();
    };
    let previous: "pending" | "sent" | null;
    try {
      previous = ledger().sentDigest(accountIdentity, digest);
    } catch {
      throw new GooglePreparationError(STORE_UNAVAILABLE);
    }
    if (previous) throw new GooglePreparationError(replay(previous));
    return {
      operation: "gmail.draft.send",
      input: call.input,
      card,
      facts: prepared.facts,
      classificationFacts: prepared.classificationFacts,
      dispatches: 1,
      sendLock: prepared.sendLock,
      async execute(finalAdmission, hooks) {
        let reserved = false;
        // Synchronous and durable immediately before the request that may send: a send whose outcome is unknown keeps it pending.
        const admit = (): GoogleError | null => {
          const refusal = finalAdmission();
          if (refusal) return refusal;
          try {
            if (!ledger().reserveSentDigest(accountIdentity, digest, now())) {
              let state: "pending" | "sent" | null = "pending";
              try {
                state = ledger().sentDigest(accountIdentity, digest) ?? "pending";
              } catch {
                /* Unreadable reads as pending. */
              }
              return replay(state ?? "pending");
            }
          } catch {
            return STORE_UNAVAILABLE;
          }
          reserved = true;
          return null;
        };
        const answer = await prepared.execute(clientHooks(admit, hooks));
        if (!answer.ok) {
          // Nothing reached Google, or Google ran nothing (its confirmation was declined or never answered): release the reservation.
          if (answer.notDispatched) {
            if (reserved) {
              try {
                ledger().failSentDigest(accountIdentity, digest, MCP_NOT_DISPATCHED);
              } catch {
                return {
                  ok: false,
                  error: {
                    code: "outcome_unknown",
                    reason: "digest_failure_recording_failed",
                    message:
                      "The draft was not sent, but its send could not be released: this input will not be sent again. Edit the draft to send new input.",
                  },
                };
              }
            }
            return { ok: false, error: answer.error, notDispatched: true };
          }
          // Anything else may have reached Google: the digest stays pending, its cause and the answer say so (#4657).
          const reason = answer.error.reason ?? answer.error.code;
          if (reserved) {
            try {
              ledger().failSentDigest(accountIdentity, digest, `outcome_unknown/${reason}`);
            } catch {
              /* Without its cause the reservation stays pending, which never releases it either. */
            }
          }
          return {
            ok: false,
            error: { code: "outcome_unknown", reason, message: SEND_MAY_HAVE_GONE },
          };
        }
        // Pending already refuses a resend, including a crash here.
        try {
          ledger().confirmSentDigest(accountIdentity, digest);
        } catch {
          return {
            ok: false,
            error: {
              code: "outcome_unknown",
              reason: "digest_confirmation_failed",
              message:
                "Google answered that it sent this, but its receipt could not be finalized. This input will not be sent again.",
            },
          };
        }
        return { ok: true, result: answer.result };
      },
    } satisfies PreparedGoogleWrite;
  };
  return {
    "gmail.modify": factory,
    "gmail.draft.save": factory,
    "gmail.trash": trash,
    "gmail.draft.send": send,
  };
}
