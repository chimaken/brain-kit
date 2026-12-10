/**
 * The Gmail writes over Google's Workspace MCP server (plan §4, §7): the
 * reversible `gmail.modify` through `update_message_labels`, one call per
 * message, and `gmail.draft.save` through `create_draft` and `update_draft`
 * (#4213); the irreversible `gmail.draft.send` through `send_message` and
 * `gmail.trash` through `trash_message`, one call per message (#4214).
 * Shared by the host's write factories and the standalone CLI, which runs
 * only the reversible ones.
 *
 * Callers hold the account's write lock across preparation and execution,
 * decide the call with the facts a preparation returns, record its inverse
 * durably, and only then execute. Preparation reads (labels, messages, the
 * draft) go through the read operations, so Google's read approval answers
 * them as it answers any read (plan §6 step 3).
 *
 * The write tools' live shapes are NOT-CHECKED: every input and result here
 * follows Google's public reference until a disposable account exists. So
 * does the quote of the original Google appends to a reply draft: brain-kit
 * never predicts its format. A reply's card shows what the host composes and,
 * apart, the original's text as read; the read-back must start with the
 * composed body, and the fingerprint covers whatever Google stored.
 */
import { parseGoogleMailbox, type GoogleMailbox } from "../address.js";
import {
  GMAIL_LIMITS,
  type GmailDraftInput,
  type GmailModifyInput,
  type GmailTrashInput,
  type GoogleError,
} from "../catalog.js";
import type { GoogleCallFacts } from "../classify.js";
import { GOOGLE_NOT_FOUND_MESSAGE } from "../decision.js";
import {
  GMAIL_REVERSIBLE_SYSTEM_LABELS,
  gmailLabelKind,
  isGmailDraftId,
  isGmailMessageId,
  isGmailThreadId,
} from "../ids.js";
import { gmailThreadLabelIds } from "../projection.js";
import { GooglePreparationError } from "../write-preparation.js";
import type { GoogleMcpClient, McpResult, McpWriteHooks } from "./client.js";
import type { McpDraft, McpMessage } from "./codecs.js";
import { isTargetIndependentFailure } from "./request.js";
import { inputFor } from "./tools.js";

/** Where a preparation reads and writes: the account's client, its address, the policy's hidden labels and the turn's signal. */
interface GmailWriteContext {
  client: GoogleMcpClient;
  /** The connected account's address: a draft's From. */
  account: string;
  hiddenLabels: readonly string[];
  signal: AbortSignal;
}

/** A draft field `update_draft` can overwrite. */
type GmailDraftField = "to" | "cc" | "bcc" | "subject" | "body";

/**
 * Why an update cannot be undone (#4213). Undo restores the draft it
 * overwrites through `update_draft`: `undo_would_clear` names fields the draft
 * held empty, which `update_draft` cannot clear again; `snapshot_not_restorable`
 * names fields the draft held that `update_draft` would not take back (text
 * outside its input rules, a body over its limit, too many recipients). The
 * first applies when both do. Shown on the card and in the result; the
 * update's inverse carries it too, so it is never executable.
 */
export interface GmailUndoUnavailable {
  reason: "undo_would_clear" | "snapshot_not_restorable";
  fields: GmailDraftField[];
}

/** The caller's decisions on a prepared write: the client's on each call, and the live checks alone for a write that needs no call. */
export interface GmailWriteHooks extends McpWriteHooks {
  /**
   * The live checks of a final admission, with nothing dispatched and nothing
   * charged: a write that turns out to need no request (a modify whose messages
   * already hold the change) still passes them once, synchronously, before it answers.
   */
  check(): GoogleError | null;
  /**
   * A modify's message whose call Google confirmed: the caller records it as
   * changed, durably, before the modify makes its next call (#5520), so a
   * process that dies between calls keeps the undo of what it changed. A
   * record that fails stops the modify before its next call.
   */
  changed(messageId: string): Promise<void>;
}

/** Body-free operation intent; the identity and fingerprint follow at confirmation. */
interface GmailPreparedInverse {
  inverse: Record<string, unknown>;
  precondition: Record<string, unknown>;
  /** The draft an update overwrites, for undo (#4217). */
  snapshot: Uint8Array<ArrayBuffer> | null;
}

/** A draft card's message: exactly what the draft will hold once Google stores it. */
interface GmailComposedMessage {
  digest: string;
  bytes: number;
  from: GoogleMailbox;
  to: GoogleMailbox[];
  cc: GoogleMailbox[];
  bcc: GoogleMailbox[];
  reply_to: GoogleMailbox[];
  subject: string | null;
  in_reply_to: string[];
  references: string[];
  body_text: string;
}

/** What a modify changed before its first failed call, and what it did not. */
export interface GmailModifyPartial {
  changed_message_ids: string[];
  /** Not changed: the failed call was refused, or no call was made. */
  unchanged_message_ids: string[];
  /** The failed call may have changed it. */
  unknown_message_ids: string[];
}

type GmailWriteOutcome<R> =
  | { ok: true; result: R; inverseResult?: { id: string; fingerprint: string } }
  | {
      ok: false;
      error: GoogleError;
      notDispatched?: true;
      /** A modify or trash that stopped at a failed call; a modify adds the inverse of exactly what changed, a trash has none. */
      partial?: { result: GmailModifyPartial; inverse?: Record<string, unknown> };
      /** The draft Google answered with, though what it holds could not be verified: a known target, never executable. */
      unverified?: { id: string };
    };

interface GmailModifyResult {
  message_ids: string[];
  add_label_ids: string[];
  remove_label_ids: string[];
}
interface GmailDraftResult {
  draft_id: string;
  fingerprint: string;
  undo_unavailable?: GmailUndoUnavailable;
}

/** A prepared write: what its card shows, the decision's facts, and how it runs. */
interface GmailPreparedCall<P, R> {
  payload: P;
  /** A send adds its recipients and what `self` matches, read from the draft, never from model input. */
  facts: {
    items: number;
    target_label_ids: string[];
    recipients?: string[];
    self_addresses?: string[];
  };
  classificationFacts: GoogleCallFacts;
  /**
   * How many write calls `execute` may make, each with its own final
   * admission and each acting on one item. Zero for a write that needs no
   * call, which passes `check` once instead.
   */
  dispatches: number;
  execute(hooks: GmailWriteHooks): Promise<GmailWriteOutcome<R>>;
}

/** A reversible write also carries the inverse its caller records before it runs. */
interface GmailPrepared<P, R> extends GmailPreparedCall<P, R> {
  inverse: GmailPreparedInverse;
}

/** What brain-kit's own records say about the draft an update targets. */
export interface GmailDraftProvenance {
  createdByBrainKit: boolean;
  fingerprint: string | null;
}

// ------------------------------------------------------------------ Google's confirmation

/** How the call was admitted, and the owner's answer on its own card if it had one. */
export interface GmailWriteConfirmationState {
  admission: "card" | "policy" | "remembered_approval" | "session_allowance";
  card: { answer: "allow" | "deny"; edited: boolean } | null;
}

/**
 * Whether the host answers Google's confirmation of a write with Allow once
 * (#4211 scope 6): only when this call's own card was approved by the owner,
 * unedited. A card-less admission, a declined card and an edited approval
 * are denied.
 */
export function gmailWriteConfirmation(
  state: GmailWriteConfirmationState,
): { allow: true } | { allow: false; reason: "card_less" | "declined" | "edited" } {
  if (state.admission !== "card" || !state.card) return { allow: false, reason: "card_less" };
  if (state.card.answer !== "allow") return { allow: false, reason: "declined" };
  if (state.card.edited) return { allow: false, reason: "edited" };
  return { allow: true };
}

/** A write Google asked to confirm that brain-kit had not shown the owner. Google's own text never reaches this. */
export const GMAIL_CONFIRMATION_NOT_SHOWN: GoogleError = {
  code: "approval_denied",
  reason: "confirmation_not_shown",
  message:
    "Google required a confirmation of this change that brain-kit did not show the owner, so brain-kit declined it. Nothing was changed.",
};

// ------------------------------------------------------------------ helpers

const fail = (code: GoogleError["code"], reason: string | null, message: string): never => {
  throw new GooglePreparationError({ code, reason, message });
};
const missing = (): never => fail("not_found", null, GOOGLE_NOT_FOUND_MESSAGE);
const undisplayable = (
  reason = "draft_not_displayable",
  message = "The draft cannot be represented completely as plain text; nothing was changed.",
): never => fail("draft_not_displayable", reason, message);
const shape = (): never =>
  fail(
    "transport_incompatible",
    "unexpected_shape",
    "The Google pre-read did not match its target.",
  );
const UNCONFIRMED: GoogleError = {
  code: "outcome_unknown",
  reason: "write_unconfirmed",
  message:
    "The write may have happened, but its result could not be confirmed. Check before trying again.",
};
/** A modify's changed message whose record failed: no further call goes without one (#5520). */
const UNRECORDED: GoogleError = {
  code: "unavailable",
  reason: "state_unavailable",
  message:
    "Google write state is unavailable, so this change stopped before its next message. The partial result lists what changed.",
};
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A draft body's length in Unicode code points: the unit `GMAIL_LIMITS.draftBodyChars` and the tool schema count (#4920). */
export function gmailBodyLength(text: string): number {
  let length = 0;
  for (const _ of text) length++;
  return length;
}

/** Line breaks as the card shows them. */
const lines = (text: string) => text.replace(/\r\n?/g, "\n");
/** Stored and composed bodies compare without trailing line breaks. */
const comparable = (text: string | null | undefined) => lines(text ?? "").replace(/\n+$/, "");

/** The quote a forward composes under its body, in the body the host sends: a blank line, then every line of the original after `> `. */
function forwardQuote(original: string): string {
  return `\n\n${lines(original)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}`;
}

/** Plain addresses: `create_draft` and `update_draft` take nothing else, so the card shows exactly what is sent. */
function plain(address: string): GoogleMailbox {
  const parsed = parseGoogleMailbox(address);
  if (!parsed.ok) return undisplayable();
  return { ...parsed.mailbox, display_name: null };
}
const addressesOf = (values: readonly string[] | undefined) => (values ?? []).map(plain);
const sameAddresses = (
  stored: readonly string[] | undefined,
  expected: readonly GoogleMailbox[],
) => {
  const parsed = (stored ?? []).map((value) => parseGoogleMailbox(value));
  if (!parsed.every((item) => item.ok)) return false;
  return (
    JSON.stringify(
      sorted(
        parsed.map((item) => (item as { mailbox: GoogleMailbox }).mailbox.address.toLowerCase()),
      ),
    ) === JSON.stringify(sorted(expected.map((mailbox) => mailbox.address.toLowerCase())))
  );
};

async function compose(
  fields: Omit<
    GmailComposedMessage,
    "digest" | "bytes" | "reply_to" | "in_reply_to" | "references"
  >,
): Promise<GmailComposedMessage> {
  // MCP drafts carry no Reply-To and no threading headers brain-kit can read or write (plan §8).
  const message = { ...fields, reply_to: [], in_reply_to: [], references: [] };
  const serialized = JSON.stringify(message);
  return {
    ...message,
    digest: await sha256(serialized),
    bytes: new TextEncoder().encode(serialized).length,
  };
}

/** The fingerprint of a draft as Google answers it: every field a later update would overwrite or must not lose. */
export function gmailDraftFingerprint(draft: McpDraft): Promise<string> {
  return sha256(
    JSON.stringify({
      messageId: draft.messageId ?? null,
      threadId: draft.threadId ?? null,
      sender: draft.sender ?? null,
      to: sorted(draft.toRecipients ?? []),
      cc: sorted(draft.ccRecipients ?? []),
      bcc: sorted(draft.bccRecipients ?? []),
      subject: draft.subject ?? null,
      body: draft.plaintextBody ?? null,
      html: draft.htmlBody ?? null,
    }),
  );
}

/** The failure modes of a call that leave nothing changed: refused before or by Google, or never sent. */
const definite = (error: GoogleError) =>
  error.code !== "outcome_unknown" && error.code !== "upstream_error";

/**
 * A failed call after earlier calls of the same write changed messages
 * (#5563): the caller's refusals between calls (a policy, authority, safety
 * or decision check, or a declined confirmation) say nothing was changed,
 * which holds only before the first change. Here they say no further changes
 * were made, and the partial result says what did change.
 */
const noFurtherChanges = (error: GoogleError): GoogleError => {
  const message = error.message.replace(
    /\b([Nn])othing was changed\b/g,
    (_said, n: string) => `${n}o further changes were made`,
  );
  return message === error.message ? error : { ...error, message };
};

function reader(ctx: GmailWriteContext) {
  const hidden = (labels: readonly string[]) => {
    if (labels.some((id) => ctx.hiddenLabels.includes(id))) missing();
  };
  /** A target's failed pre-read cannot tell hidden mail from a miss while anything is hidden. */
  const value = <T>(answer: McpResult<T>): T => {
    if (answer.ok) return answer.value;
    if (
      answer.error.code === "not_found" ||
      (ctx.hiddenLabels.length > 0 && !isTargetIndependentFailure(answer.error))
    )
      missing();
    throw new GooglePreparationError(answer.error);
  };
  const mismatch = (): never => (ctx.hiddenLabels.length > 0 ? missing() : shape());
  async function thread(id: string) {
    if (!isGmailThreadId(id)) return missing();
    const found = value(
      await ctx.client.execute(
        "gmail.thread.get",
        { threadId: id, messageFormat: "MINIMAL" },
        ctx.signal,
      ),
    );
    if (found.id !== id) return mismatch();
    const labels = gmailThreadLabelIds(found);
    if (labels === null) return ctx.hiddenLabels.length > 0 ? missing() : shape();
    hidden(labels);
    return { thread: found, labels };
  }
  async function message(
    id: string,
    format: "MINIMAL" | "FULL_CONTENT",
  ): Promise<McpMessage & { labelIds: string[] }> {
    if (!isGmailMessageId(id)) return missing();
    const found = value(
      await ctx.client.execute(
        "gmail.message.get",
        { messageId: id, messageFormat: format },
        ctx.signal,
      ),
    );
    if (found.id !== id) return mismatch();
    if (!Array.isArray(found.labelIds)) return mismatch();
    hidden(found.labelIds);
    return found as McpMessage & { labelIds: string[] };
  }
  /** A target's own labels and, while anything is hidden, its whole thread's. */
  async function targetLabels(
    own: readonly string[],
    threadId: string | undefined,
  ): Promise<string[]> {
    if (ctx.hiddenLabels.length === 0) return [...own];
    if (!threadId) return missing();
    return sorted([...own, ...(await thread(threadId)).labels]);
  }
  return { hidden, value, mismatch, thread, message, targetLabels };
}

// ------------------------------------------------------------------ modify

const REVERSIBLE = new Set<string>(GMAIL_REVERSIBLE_SYSTEM_LABELS);

/**
 * A modify (plan §4): the message ids (a thread resolved to its messages),
 * each message's labels pre-read, and one `update_message_labels` call per
 * message the change applies to. The inverse is the opposite delta on
 * exactly the messages that change. A failed call stops the rest: the
 * messages already changed keep their inverses, and the rest are reported
 * unchanged, or unknown when the failed call may have run. Each message a
 * call changed is recorded (`hooks.changed`) before the next call (#5520).
 */
export async function prepareGmailModify(
  ctx: GmailWriteContext,
  input: GmailModifyInput,
): Promise<GmailPrepared<GmailModifyResult, GmailModifyResult>> {
  const read = reader(ctx);
  const add = [...(input.add_label_ids ?? [])],
    remove = [...(input.remove_label_ids ?? [])];
  const requested = [...add, ...remove];
  if (requested.some((id) => gmailLabelKind(id) !== "user" && !REVERSIBLE.has(id)))
    fail(
      "policy_denied",
      "unsupported_label",
      "Only INBOX, UNREAD, STARRED and user label ids can be changed; nothing was changed.",
    );
  // A hidden or missing label reads as a miss. The label list asks Google for no approval.
  read.hidden(requested);
  const users = requested.filter((id) => gmailLabelKind(id) === "user");
  if (users.length > 0) {
    const listed = await ctx.client.execute("gmail.labels.list", {}, ctx.signal);
    if (!listed.ok) throw new GooglePreparationError(listed.error);
    if (users.some((id) => !listed.value.labels.some((label) => label.labelId === id))) missing();
  }
  let ids = [...(input.message_ids ?? [])];
  const threadLabels = new Map<string, string[]>();
  if (input.thread_ids) {
    ids = [];
    for (const id of input.thread_ids) {
      const { thread, labels } = await read.thread(id);
      threadLabels.set(id, labels);
      ids = sorted([...ids, ...thread.messages.map((message) => message.id)]);
      if (ids.length > GMAIL_LIMITS.idsPerCall)
        fail(
          "policy_denied",
          "items_per_call",
          "A modify can change at most 25 messages; split it. Nothing was changed.",
        );
    }
  }
  if (ids.length === 0 || !ids.every(isGmailMessageId)) shape();
  const messages: { id: string; labels: string[] }[] = [];
  const targetLabels: string[] = [];
  for (const id of ids) {
    const found = await read.message(id, "MINIMAL");
    const thread = found.threadId ? threadLabels.get(found.threadId) : undefined;
    targetLabels.push(...(thread ?? (await read.targetLabels(found.labelIds, found.threadId))));
    messages.push({ id, labels: [...found.labelIds] });
  }
  const changes = messages.flatMap((message) => {
    const added = add.filter((id) => !message.labels.includes(id));
    const removed = remove.filter((id) => message.labels.includes(id));
    return added.length || removed.length
      ? [{ message_id: message.id, add_label_ids: removed, remove_label_ids: added }]
      : [];
  });
  const payload = { message_ids: ids, add_label_ids: add, remove_label_ids: remove };
  return {
    payload,
    classificationFacts: {},
    dispatches: changes.length,
    facts: { items: ids.length, target_label_ids: sorted(targetLabels) },
    inverse: {
      inverse: { kind: "gmail.modify", changes },
      snapshot: null,
      precondition: {
        before: messages.map((message) => ({
          message_id: message.id,
          label_ids: sorted(message.labels),
        })),
      },
    },
    async execute(hooks) {
      if (changes.length === 0) {
        // Nothing to change makes no request and is admitted for none, but still passes the live checks once.
        const refusal = hooks.check();
        return refusal
          ? { ok: false, error: refusal, notDispatched: true }
          : { ok: true, result: { ...payload, message_ids: [] } };
      }
      const changed: string[] = [];
      for (const change of changes) {
        const answer = await ctx.client.write(
          "update_message_labels",
          {
            messageId: change.message_id,
            ...(add.length ? { addLabelIds: [...add] } : {}),
            ...(remove.length ? { removeLabelIds: [...remove] } : {}),
          },
          ctx.signal,
          hooks,
        );
        const now = answer.ok ? (answer.value.labelIds ?? []) : [];
        if (
          answer.ok &&
          answer.value.messageId === change.message_id &&
          add.every((id) => now.includes(id)) &&
          !remove.some((id) => now.includes(id))
        ) {
          changed.push(change.message_id);
          // Durable before the next call (#5520). After the last one, the caller's confirmation records the whole inverse.
          const recorded = await hooks.changed(change.message_id).then(
            () => true,
            () => false,
          );
          if (!recorded && changed.length < changes.length)
            return {
              ok: false,
              error: UNRECORDED,
              partial: {
                result: {
                  changed_message_ids: changed,
                  unchanged_message_ids: ids.filter((id) => !changed.includes(id)),
                  unknown_message_ids: [],
                },
                inverse: {
                  kind: "gmail.modify",
                  changes: changes.filter((item) => changed.includes(item.message_id)),
                  unknown_message_ids: [],
                },
              },
            };
          continue;
        }
        const error = answer.ok ? UNCONFIRMED : answer.error;
        if (changed.length === 0 && !answer.ok && !answer.dispatched)
          return { ok: false, error, notDispatched: true };
        const unknown =
          answer.ok || (answer.dispatched && !definite(answer.error)) ? [change.message_id] : [];
        return {
          ok: false,
          error: changed.length > 0 ? noFurtherChanges(error) : error,
          partial: {
            result: {
              changed_message_ids: changed,
              unchanged_message_ids: ids.filter(
                (id) => !changed.includes(id) && !unknown.includes(id),
              ),
              unknown_message_ids: unknown,
            },
            inverse: {
              kind: "gmail.modify",
              changes: changes.filter((item) => changed.includes(item.message_id)),
              unknown_message_ids: unknown,
            },
          },
        };
      }
      return { ok: true, result: { ...payload, message_ids: changed } };
    },
  };
}

// ------------------------------------------------------------------ drafts

interface GmailDraftPayload {
  action: "create" | "reply" | "update";
  draft_id: string | null;
  thread_id: string | null;
  /** Exactly what the host composes and sends. */
  message: GmailComposedMessage;
  /**
   * A reply only: the original message's text as read, which Google appends
   * a quote of to the stored draft in a format of its own, never predicted.
   */
  quoted_original?: { appended_by: "google"; message_id: string; body_text: string };
  /** An update only, when its undo cannot restore the draft it overwrites. */
  undo_unavailable?: GmailUndoUnavailable;
}

/**
 * The post-write read of the draft Google answered with: the stored draft must
 * hold what the card showed, and its fingerprint covers what Google stored. A
 * reply's stored body must start with the composed body; what Google appends
 * after it is never predicted. Whatever fails here, the id Google returned is
 * kept, unverified.
 */
async function confirmDraft(
  ctx: GmailWriteContext,
  id: string,
  expected: {
    to: GoogleMailbox[];
    cc: GoogleMailbox[];
    bcc: GoogleMailbox[];
    subject: string | null;
    body: string;
    appended: boolean;
    undo?: GmailUndoUnavailable;
  },
): Promise<GmailWriteOutcome<GmailDraftResult>> {
  const unconfirmed = { ok: false as const, error: UNCONFIRMED, unverified: { id } };
  const after = await ctx.client.execute(
    "gmail.draft.get",
    { draftId: id, messageFormat: "FULL_CONTENT" },
    ctx.signal,
  );
  if (!after.ok || after.value.id !== id) return unconfirmed;
  const stored = after.value;
  const body = expected.appended
    ? lines(stored.plaintextBody ?? "").startsWith(expected.body)
    : comparable(stored.plaintextBody) === comparable(expected.body);
  if (
    !sameAddresses(stored.toRecipients, expected.to) ||
    !sameAddresses(stored.ccRecipients, expected.cc) ||
    !sameAddresses(stored.bccRecipients, expected.bcc) ||
    (stored.subject ?? "") !== (expected.subject ?? "") ||
    !body
  )
    return unconfirmed;
  const fingerprint = await gmailDraftFingerprint(stored);
  return {
    ok: true,
    result: {
      draft_id: id,
      fingerprint,
      ...(expected.undo ? { undo_unavailable: expected.undo } : {}),
    },
    inverseResult: { id, fingerprint },
  };
}

const blank = (): never =>
  fail(
    "invalid_input",
    "draft_body_blank",
    "A plain-text draft body must not be blank; nothing was changed.",
  );
const tooLarge = (): never =>
  undisplayable(
    "composed_body_too_large",
    `The draft body brain-kit composes, a forward's quote included, exceeds ${GMAIL_LIMITS.draftBodyChars} characters (Unicode code points); nothing was changed.`,
  );
const fits = (body: string) => gmailBodyLength(body) <= GMAIL_LIMITS.draftBodyChars;

/**
 * A draft save (plan §4): create, reply or update. The card shows exactly what
 * the host composes; a reply's card also shows, apart, the original Google
 * quotes. The post-write fingerprint covers the stored draft. An update
 * escalates unless brain-kit created the draft, it is unchanged since
 * brain-kit last wrote it, and its undo can restore what it overwrites; it
 * keeps the draft it overwrites as the undo snapshot when it can.
 */
export async function prepareGmailDraft(
  ctx: GmailWriteContext,
  input: GmailDraftInput,
  provenance: GmailDraftProvenance,
): Promise<GmailPrepared<GmailDraftPayload, GmailDraftResult>> {
  const from = plain(ctx.account);
  return input.action === "update"
    ? prepareUpdate(ctx, input, provenance, from)
    : prepareCreate(ctx, input, from);
}

async function prepareCreate(
  ctx: GmailWriteContext,
  input: GmailDraftInput,
  from: GoogleMailbox,
): Promise<GmailPrepared<GmailDraftPayload, GmailDraftResult>> {
  const read = reader(ctx);
  let to = addressesOf(input.to),
    cc = addressesOf(input.cc);
  const bcc = addressesOf(input.bcc);
  let subject = input.subject ?? null,
    threadId: string | null = null;
  const body = lines(input.body ?? "");
  // A blank body refuses before any read, card or write.
  if (!body.trim()) blank();
  let sent = body,
    labels: string[] = [],
    sourceFingerprint: string | null = null;
  let quoted: GmailDraftPayload["quoted_original"];
  const sourceId = input.action === "reply" ? input.message_id! : input.quote_message_id;
  if (sourceId) {
    const source = await read.message(sourceId, "FULL_CONTENT");
    labels = await read.targetLabels(source.labelIds, source.threadId);
    const original = source.plaintextBody;
    if (typeof original !== "string") return undisplayable();
    sourceFingerprint = await sha256(
      JSON.stringify({
        id: source.id,
        threadId: source.threadId ?? null,
        sender: source.sender ?? null,
        to: source.toRecipients ?? [],
        cc: source.ccRecipients ?? [],
        subject: source.subject ?? null,
        body: original,
      }),
    );
    if (input.action === "reply") {
      if (!isGmailThreadId(source.threadId)) return shape();
      threadId = source.threadId;
      const sender = source.sender ? [plain(source.sender)] : [];
      if (!sender.length) undisplayable();
      const others = input.reply_all
        ? [...addressesOf(source.toRecipients), ...addressesOf(source.ccRecipients)]
        : [];
      const seen = new Set<string>([from.address.toLowerCase()]);
      const unique = [...sender, ...others].filter((mailbox) => {
        const key = mailbox.address.toLowerCase();
        return !seen.has(key) && !!seen.add(key);
      });
      if (!unique.length)
        fail(
          "invalid_input",
          "reply_no_recipient",
          "The reply has no recipient once this account is left out; nothing was changed.",
        );
      const direct = new Set(
        [...sender, ...addressesOf(source.toRecipients)].map((mailbox) =>
          mailbox.address.toLowerCase(),
        ),
      );
      to = input.reply_all
        ? unique.filter((mailbox) => direct.has(mailbox.address.toLowerCase()))
        : unique;
      cc = unique.filter((mailbox) => !to.includes(mailbox));
      const topic = (source.subject ?? "").trim();
      subject = /^re:/i.test(topic) ? topic : `Re: ${topic}`.trim();
      // Google appends a quote of the original to what brain-kit sends, in its own format: the card shows the original apart.
      quoted = { appended_by: "google", message_id: source.id, body_text: lines(original) };
    } else {
      // A forward quotes the original in the body brain-kit composes and sends.
      sent = `${body}${forwardQuote(original)}`;
    }
  }
  // Only what the host composes counts: Google's quote of a reply's original is not composed here.
  if (!fits(sent)) tooLarge();
  const outbound = inputFor("create_draft").safeParse({
    to: to.map((m) => m.address),
    ...(cc.length ? { cc: cc.map((m) => m.address) } : {}),
    ...(bcc.length ? { bcc: bcc.map((m) => m.address) } : {}),
    ...(subject ? { subject } : {}),
    body: sent,
    ...(input.action === "reply" ? { replyToMessageId: sourceId } : {}),
    includeSignature: false,
  });
  if (!outbound.success) undisplayable();
  const message = await compose({ from, to, cc, bcc, subject, body_text: sent });
  return {
    payload: {
      action: input.action as "create" | "reply",
      draft_id: null,
      thread_id: threadId,
      message,
      ...(quoted ? { quoted_original: quoted } : {}),
    },
    classificationFacts: {},
    dispatches: 1,
    facts: { items: 1, target_label_ids: sorted(labels) },
    inverse: {
      inverse: { kind: "gmail.draft.delete", created_by_brain_kit: true },
      snapshot: null,
      precondition: { before_fingerprint: null, source_fingerprint: sourceFingerprint },
    },
    async execute(hooks) {
      const answer = await ctx.client.write("create_draft", outbound.data!, ctx.signal, hooks);
      if (!answer.ok)
        return {
          ok: false,
          error: answer.error,
          ...(answer.dispatched ? {} : { notDispatched: true as const }),
        };
      if (!isGmailDraftId(answer.value.id)) return { ok: false, error: UNCONFIRMED };
      return confirmDraft(ctx, answer.value.id, {
        to,
        cc,
        bcc,
        subject,
        body: sent,
        appended: quoted !== undefined,
      });
    },
  };
}

const CLEARS: GoogleError = {
  code: "invalid_input",
  reason: "update_would_clear",
  message:
    "Gmail keeps a draft field an update leaves empty, so an update cannot clear To, Cc, Bcc, the subject or the body. Nothing was changed.",
};

async function prepareUpdate(
  ctx: GmailWriteContext,
  input: GmailDraftInput,
  provenance: GmailDraftProvenance,
  from: GoogleMailbox,
): Promise<GmailPrepared<GmailDraftPayload, GmailDraftResult>> {
  const read = reader(ctx);
  const draftId = input.draft_id!;
  const current = read.value(
    await ctx.client.execute(
      "gmail.draft.get",
      { draftId, messageFormat: "FULL_CONTENT" },
      ctx.signal,
    ),
  );
  if (current.id !== draftId) read.mismatch();
  read.hidden(current.labelIds ?? []);
  const labels = await read.targetLabels(current.labelIds ?? [], current.threadId);
  // `update_draft` merges (#4213 F4): it drops an HTML part when a plain body is
  // sent and drops every attachment it is not sent, so such a draft is refused.
  // Any HTML part, even one of only whitespace: the update keeps it, and the card draws only text.
  if (current.htmlBody)
    undisplayable(
      "update_draft_has_html",
      "This draft has an HTML part, which a plain-text update would drop; nothing was changed.",
    );
  if (!isGmailMessageId(current.messageId)) return undisplayable();
  // The draft read names no attachments; its message read does.
  const stored = await read.message(current.messageId, "FULL_CONTENT");
  // The message read can show an HTML part the draft read did not, after an edit in between.
  if (stored.htmlBody)
    undisplayable(
      "update_draft_has_html",
      "This draft has an HTML part, which a plain-text update would drop; nothing was changed.",
    );
  if ((stored.attachments?.length ?? 0) > 0 || (stored.attachmentIds?.length ?? 0) > 0)
    undisplayable(
      "update_draft_has_attachments",
      "This draft has attachments, which an update would remove; nothing was changed.",
    );
  // A compose update cannot keep a send-as address other than the account's own.
  if (!current.sender || plain(current.sender).address.toLowerCase() !== from.address.toLowerCase())
    undisplayable();
  const before = {
    to: addressesOf(current.toRecipients),
    cc: addressesOf(current.ccRecipients),
    bcc: addressesOf(current.bccRecipients),
    subject: current.subject ?? "",
    body: lines(current.plaintextBody ?? ""),
  };
  // An empty field is kept, not cleared: refuse before any card or write.
  for (const key of ["to", "cc", "bcc"] as const)
    if (input[key] !== undefined && input[key]!.length === 0 && before[key].length > 0)
      throw new GooglePreparationError(CLEARS);
  if (input.subject !== undefined && !input.subject.trim() && before.subject.trim())
    throw new GooglePreparationError(CLEARS);
  if (input.body !== undefined && input.body === "" && before.body !== "")
    throw new GooglePreparationError(CLEARS);
  if (input.body && !input.body.trim()) blank();
  const to = input.to?.length ? addressesOf(input.to) : before.to,
    cc = input.cc?.length ? addressesOf(input.cc) : before.cc;
  const bcc = input.bcc?.length ? addressesOf(input.bcc) : before.bcc;
  const subject = input.subject?.trim() ? input.subject : before.subject,
    body = input.body ? lines(input.body) : before.body;
  if (!fits(body)) tooLarge();
  // The undo restores the snapshot through `update_draft`: an update that fills a field the draft holds
  // empty cannot be undone, since `update_draft` cannot clear it again, and neither can one whose snapshot
  // holds a field `update_draft` would refuse to take back. It escalates, and its inverse never executes.
  const fields = ["to", "cc", "bcc", "subject", "body"] as const;
  const sets = {
    to: !!input.to?.length,
    cc: !!input.cc?.length,
    bcc: !!input.bcc?.length,
    subject: !!input.subject?.trim(),
    body: !!input.body,
  };
  // Empty as Gmail's merge keeps it: a whitespace-only subject is not empty, so it must be sendable back like any held field.
  const empty = {
    to: before.to.length === 0,
    cc: before.cc.length === 0,
    bcc: before.bcc.length === 0,
    subject: before.subject === "",
    body: before.body === "",
  };
  const restore = {
    to: before.to.map((m) => m.address),
    cc: before.cc.map((m) => m.address),
    bcc: before.bcc.map((m) => m.address),
    subject: before.subject,
    body: before.body,
  };
  const unrestorable = fields.filter((field) => sets[field] && empty[field]);
  // Every field the snapshot holds is sent back, each through the same codec as any update.
  const unsendable = fields.filter(
    (field) =>
      !empty[field] &&
      !inputFor("update_draft").safeParse({ draftId, [field]: restore[field] }).success,
  );
  const undo: GmailUndoUnavailable | undefined = unrestorable.length
    ? { reason: "undo_would_clear", fields: unrestorable }
    : unsendable.length
      ? { reason: "snapshot_not_restorable", fields: unsendable }
      : undefined;
  const outbound = inputFor("update_draft").safeParse({
    draftId,
    ...(input.to?.length ? { to: to.map((m) => m.address) } : {}),
    ...(input.cc?.length ? { cc: cc.map((m) => m.address) } : {}),
    ...(input.bcc?.length ? { bcc: bcc.map((m) => m.address) } : {}),
    ...(input.subject?.trim() ? { subject } : {}),
    ...(input.body ? { body } : {}),
  });
  if (!outbound.success)
    fail(
      "invalid_input",
      "update_no_change",
      "The update changes nothing the draft does not already hold; nothing was changed.",
    );
  const currentFingerprint = await gmailDraftFingerprint(current);
  const message = await compose({ from, to, cc, bcc, subject: subject || null, body_text: body });
  // No snapshot is kept for an undo that cannot run.
  const snapshot = undo ? null : new TextEncoder().encode(JSON.stringify(restore));
  return {
    payload: {
      action: "update",
      draft_id: draftId,
      thread_id: isGmailThreadId(current.threadId) ? current.threadId : null,
      message,
      ...(undo ? { undo_unavailable: undo } : {}),
    },
    dispatches: 1,
    facts: { items: 1, target_label_ids: sorted(labels) },
    classificationFacts: {
      gmail: {
        draft: {
          draft_id: draftId,
          created_by_brain_kit: provenance.createdByBrainKit,
          current_fingerprint: currentFingerprint,
          recorded_fingerprint: provenance.fingerprint,
          snapshot_restorable: !undo,
        },
      },
    },
    inverse: {
      inverse: {
        kind: "gmail.draft.restore",
        draft_id: draftId,
        created_by_brain_kit: provenance.createdByBrainKit,
        ...(undo ? { undo_unavailable: undo } : {}),
      },
      snapshot,
      precondition: { before_fingerprint: currentFingerprint, source_fingerprint: null },
    },
    async execute(hooks) {
      const answer = await ctx.client.write("update_draft", outbound.data!, ctx.signal, hooks);
      if (!answer.ok)
        return {
          ok: false,
          error: answer.error,
          ...(answer.dispatched ? {} : { notDispatched: true as const }),
        };
      if (answer.value.id !== draftId) return { ok: false, error: UNCONFIRMED };
      return confirmDraft(ctx, draftId, {
        to,
        cc,
        bcc,
        subject: subject || null,
        body,
        appended: false,
        ...(undo ? { undo } : {}),
      });
    },
  };
}

// ------------------------------------------------------------------ send

/** A draft `send_message` cannot carry exactly as the card would show it: refused before any card, nothing sent. */
const unsendable = (reason: string, message: string): never =>
  fail("draft_not_displayable", reason, message);

/** Sorted-key JSON: the one serialization a send's digest and size are taken over. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  );
}

interface GmailSendPayload {
  /** The draft the fields were read from. It is never sent by id, and it stays in Drafts after the send. */
  draft_id: string;
  /** The `replyThreadId` sent: the conversation the draft replies in, or null for a new one. */
  thread_id: string | null;
  /**
   * Exactly the `send_message` fields: To, Cc, Bcc, the subject and the
   * plain-text body; From is the connected account, and there is no Reply-To
   * and no threading header. `digest` and `bytes` cover the exact input sent.
   */
  message: GmailComposedMessage;
  /** Gmail's signature is never appended. */
  include_signature: false;
}
interface GmailSendResult {
  draft_id: string;
  message_id: string;
  thread_id: string | null;
}

/** A prepared send: its digest, for the caller's ledger, and the draft its card locks. */
export interface GmailPreparedSend extends GmailPreparedCall<GmailSendPayload, GmailSendResult> {
  digest: string;
  sendLock: string;
}

/**
 * A send (plan §4, #4214). The draft is read, with its message for the
 * attachments the draft read does not name, and its thread when it has one.
 * The `send_message` input is derived from the draft's fields: To, Cc, Bcc,
 * the subject, the plain-text body and, when the draft's thread holds any
 * other message, that thread as `replyThreadId`. It never carries the
 * `draftId` (which sends the draft as it is at send time, not as the card
 * showed it) or a `replyToMessageId`, and it always says
 * `includeSignature: false`. The card shows exactly that input, From as the
 * connected account, and its digest covers exactly that input.
 *
 * Refused before any card (`draft_not_displayable`): an HTML part, an
 * attachment, a body over the card's bound, a header or body the input could
 * not carry as read, an address that is not plain, a draft with no To, and a
 * sender other than the account. The draft's recipients go to the decision,
 * which checks them against `gmail.send_to` and `max_recipients`.
 *
 * NOT-CHECKED: no MCP read returns a draft's Reply-To (plan §8), so a draft
 * that has one cannot be told apart here; `send_message` has no Reply-To
 * field, so none is ever sent.
 */
export async function prepareGmailSend(
  ctx: GmailWriteContext,
  draftId: string,
): Promise<GmailPreparedSend> {
  const read = reader(ctx);
  if (!isGmailDraftId(draftId)) return missing();
  const draft = read.value(
    await ctx.client.execute(
      "gmail.draft.get",
      { draftId, messageFormat: "FULL_CONTENT" },
      ctx.signal,
    ),
  );
  if (draft.id !== draftId) read.mismatch();
  read.hidden(draft.labelIds ?? []);
  if (!isGmailMessageId(draft.messageId))
    return unsendable(
      "send_draft_unreadable",
      "The draft's message could not be read, so it cannot be shown exactly. The draft was not sent.",
    );
  // The draft read names no attachments; its message read does.
  const stored = await read.message(draft.messageId, "FULL_CONTENT");
  let labels = [...(draft.labelIds ?? []), ...stored.labelIds];
  let replyThreadId: string | undefined;
  if (draft.threadId !== undefined) {
    if (!isGmailThreadId(draft.threadId)) return shape();
    // The draft replies in its thread when the thread holds any message but the draft's own.
    const { thread, labels: threadLabels } = await read.thread(draft.threadId);
    labels = [...labels, ...threadLabels];
    if (thread.messages.some((message) => message.id !== draft.messageId))
      replyThreadId = draft.threadId;
  } else if (ctx.hiddenLabels.length > 0) missing();
  // Any HTML part, even one of only whitespace: Gmail shows that part, and the send carries only text.
  if (draft.htmlBody || stored.htmlBody)
    unsendable(
      "send_draft_has_html",
      "This draft has an HTML part, which a plain-text send would drop. The draft was not sent.",
    );
  if ((stored.attachments?.length ?? 0) > 0 || (stored.attachmentIds?.length ?? 0) > 0)
    unsendable(
      "send_draft_has_attachments",
      "This draft has attachments, which brain-kit does not send. The draft was not sent.",
    );
  // From is always the account: `send_message` has no send-as field.
  const sender = draft.sender ?? stored.sender;
  const from = sender === undefined ? null : parseGoogleMailbox(sender);
  if (!from?.ok)
    return unsendable(
      "send_header_unreadable",
      "The draft's sender could not be read. The draft was not sent.",
    );
  if (from.mailbox.address.toLowerCase() !== plain(ctx.account).address.toLowerCase())
    unsendable(
      "send_from_not_account",
      "This draft is from another address than the connected account, and brain-kit sends only as the account. The draft was not sent.",
    );
  const field = (values: readonly string[] | undefined): GoogleMailbox[] =>
    (values ?? []).map((value) => {
      const parsed = parseGoogleMailbox(value);
      if (!parsed.ok)
        return unsendable(
          "send_header_unreadable",
          "A recipient of this draft could not be read. The draft was not sent.",
        );
      if (parsed.mailbox.display_name !== null || parsed.mailbox.address !== value)
        unsendable(
          "send_address_not_plain",
          "A recipient of this draft is not a plain email address, which is all a send can carry. The draft was not sent.",
        );
      return parsed.mailbox;
    });
  const to = field(draft.toRecipients),
    cc = field(draft.ccRecipients),
    bcc = field(draft.bccRecipients);
  if (to.length === 0)
    unsendable(
      "send_draft_no_to",
      "This draft has no To recipient, which a send needs. The draft was not sent.",
    );
  const subject = draft.subject ?? "";
  if (subject !== "" && !inputFor("send_message").shape.subject.safeParse(subject).success)
    unsendable(
      "send_header_unreadable",
      "The draft's subject cannot be sent exactly as one plain line. The draft was not sent.",
    );
  const body = lines(draft.plaintextBody ?? stored.plaintextBody ?? "");
  if (!fits(body))
    unsendable(
      "send_body_too_large",
      `The draft's body exceeds ${GMAIL_LIMITS.draftBodyChars} characters (Unicode code points), more than its card can show. The draft was not sent.`,
    );
  if (!inputFor("send_message").shape.body.safeParse(body).success)
    unsendable(
      "send_body_not_plain",
      "The draft's body holds characters a plain-text send cannot carry as shown. The draft was not sent.",
    );
  const outbound = inputFor("send_message").safeParse({
    to: to.map((m) => m.address),
    ...(cc.length ? { cc: cc.map((m) => m.address) } : {}),
    ...(bcc.length ? { bcc: bcc.map((m) => m.address) } : {}),
    ...(subject ? { subject } : {}),
    body,
    ...(replyThreadId ? { replyThreadId } : {}),
    includeSignature: false,
  });
  if (!outbound.success)
    return unsendable(
      "send_draft_unreadable",
      "This draft cannot be sent exactly as it is. The draft was not sent.",
    );
  const input = outbound.data;
  const serialized = canonicalJson(input);
  const digest = await sha256(serialized);
  const message: GmailComposedMessage = {
    digest,
    bytes: new TextEncoder().encode(serialized).length,
    from: plain(ctx.account),
    to,
    cc,
    bcc,
    reply_to: [],
    subject: subject || null,
    in_reply_to: [],
    references: [],
    body_text: body,
  };
  return {
    payload: {
      draft_id: draftId,
      thread_id: replyThreadId ?? null,
      message,
      include_signature: false,
    },
    digest,
    sendLock: draftId,
    classificationFacts: {},
    dispatches: 1,
    facts: {
      items: 1,
      target_label_ids: sorted(labels),
      recipients: [...to, ...cc, ...bcc].map((m) => m.address),
      self_addresses: [plain(ctx.account).address],
    },
    async execute(hooks) {
      const answer = await ctx.client.write("send_message", input, ctx.signal, hooks);
      if (!answer.ok)
        return {
          ok: false,
          error: answer.error,
          ...(answer.dispatched ? {} : { notDispatched: true as const }),
        };
      // Google answered that it sent: a message id it did not give back leaves only that it may have.
      if (!isGmailMessageId(answer.value.id)) return { ok: false, error: UNCONFIRMED };
      return {
        ok: true,
        result: {
          draft_id: draftId,
          message_id: answer.value.id,
          thread_id: isGmailThreadId(answer.value.threadId) ? answer.value.threadId : null,
        },
      };
    },
  };
}

// ------------------------------------------------------------------ trash

/**
 * A trash (plan §4, #4214): the message ids (a thread resolved to its
 * messages, at most 25), each pre-read like a modify's, with the same
 * hidden-label and hidden-thread refusals, and one `trash_message` call per
 * message. Irreversible until an inverse is proven (#4214 scope 3), so it
 * records none. A failed call stops the rest: the messages already trashed
 * are reported changed, and the rest unchanged, or unknown when the failed
 * call may have run.
 */
export async function prepareGmailTrash(
  ctx: GmailWriteContext,
  input: GmailTrashInput,
): Promise<GmailPreparedCall<{ message_ids: string[] }, { message_ids: string[] }>> {
  const read = reader(ctx);
  let ids = [...(input.message_ids ?? [])];
  const threadLabels = new Map<string, string[]>();
  if (input.thread_ids) {
    ids = [];
    for (const id of input.thread_ids) {
      const { thread, labels } = await read.thread(id);
      threadLabels.set(id, labels);
      ids = sorted([...ids, ...thread.messages.map((message) => message.id)]);
      if (ids.length > GMAIL_LIMITS.idsPerCall)
        fail(
          "policy_denied",
          "items_per_call",
          "A trash can move at most 25 messages; split it. Nothing was changed.",
        );
    }
  }
  if (ids.length === 0 || !ids.every(isGmailMessageId)) shape();
  const targetLabels: string[] = [];
  let draft = false;
  for (const id of ids) {
    const found = await read.message(id, "MINIMAL");
    const thread = found.threadId ? threadLabels.get(found.threadId) : undefined;
    targetLabels.push(...(thread ?? (await read.targetLabels(found.labelIds, found.threadId))));
    draft ||= found.labelIds.includes("DRAFT");
  }
  // After every hidden-label check, so a hidden draft still reads as missing. Whether trashing a
  // draft's message deletes the draft is unproven, and draft deletion left the catalog (#4214).
  if (draft)
    fail(
      "policy_denied",
      "draft_message",
      "A target is a draft's message, and trash takes no drafts: whether it would delete the draft is not proven. Trash the other messages by id. Nothing was changed.",
    );
  const payload = { message_ids: ids };
  return {
    payload,
    classificationFacts: {},
    dispatches: ids.length,
    facts: { items: ids.length, target_label_ids: sorted(targetLabels) },
    async execute(hooks) {
      const trashed: string[] = [];
      for (const id of ids) {
        const answer = await ctx.client.write(
          "trash_message",
          { messageId: id },
          ctx.signal,
          hooks,
        );
        if (answer.ok) {
          trashed.push(id);
          continue;
        }
        if (trashed.length === 0 && !answer.dispatched)
          return { ok: false, error: answer.error, notDispatched: true };
        const unknown = answer.dispatched && !definite(answer.error) ? [id] : [];
        return {
          ok: false,
          error: trashed.length > 0 ? noFurtherChanges(answer.error) : answer.error,
          partial: {
            result: {
              changed_message_ids: trashed,
              unchanged_message_ids: ids.filter(
                (item) => !trashed.includes(item) && !unknown.includes(item),
              ),
              unknown_message_ids: unknown,
            },
          },
        };
      }
      return { ok: true, result: { message_ids: trashed } };
    },
  };
}

// ------------------------------------------------------------------ undo

/** The draft fields an update overwrote, as the host's snapshot keeps them (#4213). */
export interface GmailDraftSnapshot {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
}

/** One message's opposite label delta, as a modify's inverse records it. */
export interface GmailUndoChange {
  message_id: string;
  add_label_ids: string[];
  remove_label_ids: string[];
}

/**
 * What an undo restores (#4217, plan §7), read from the host's inverse
 * record: the opposite label delta on exactly the messages a modify changed,
 * or the snapshot of the draft an update overwrote, with the fingerprint the
 * update left (its precondition). A draft create has no undo: Google's Gmail
 * MCP server has no draft-delete tool.
 */
export type GmailUndoTarget =
  | { kind: "gmail.modify"; changes: GmailUndoChange[] }
  | {
      kind: "gmail.draft.restore";
      draft_id: string;
      created_by_brain_kit: boolean;
      fingerprint: string;
      snapshot: GmailDraftSnapshot;
    };

/**
 * How an undo ended. `unchanged`: nothing it sent can have run, so the inverse
 * stands as it was. `partial`: some targets were restored and the call that
 * failed cannot have run. `unknown`: a call that may have run lost its
 * answer, or what Google stored could not be confirmed.
 */
export type GmailUndoOutcome =
  | { ok: true; restored: string[] }
  | {
      ok: false;
      error: GoogleError;
      state: "unchanged" | "partial" | "unknown";
      restored: string[];
      unchanged: string[];
      unknown: string[];
    };

/** One write request an undo sends: the tool and its arguments, exactly as they go to Google. */
interface GmailUndoRequest {
  tool: "update_message_labels" | "update_draft";
  arguments: Readonly<Record<string, unknown>>;
}

/** A prepared undo: the call the policy decides, the facts its reads gave, and how it runs. */
export interface GmailPreparedUndo {
  facts: { items: number; target_label_ids: string[] };
  classificationFacts: GoogleCallFacts;
  /** The messages or the draft it restores. */
  targets: string[];
  /** One write call per target, each with its own final admission. */
  dispatches: number;
  /** Its write requests, in the order `execute` sends them, one per dispatch: what Google's confirmation of each must name (#4217). */
  requests: readonly GmailUndoRequest[];
  execute(hooks: McpWriteHooks): Promise<GmailUndoOutcome>;
}

/**
 * The undo as the decision function reads it (#4217): a modify of exactly the
 * changed messages, adding what the modify removed and removing what it
 * added, or a draft update that sends the snapshot's non-empty fields back.
 */
export function gmailUndoCall(
  target: GmailUndoTarget,
):
  | { operation: "gmail.modify"; input: GmailModifyInput }
  | { operation: "gmail.draft.save"; input: GmailDraftInput } {
  if (target.kind === "gmail.modify") {
    const add = sorted(target.changes.flatMap((change) => change.add_label_ids)),
      remove = sorted(target.changes.flatMap((change) => change.remove_label_ids));
    return {
      operation: "gmail.modify",
      input: {
        message_ids: target.changes.map((change) => change.message_id),
        ...(add.length ? { add_label_ids: add } : {}),
        ...(remove.length ? { remove_label_ids: remove } : {}),
      },
    };
  }
  const { to, cc, bcc, subject, body } = target.snapshot;
  return {
    operation: "gmail.draft.save",
    input: {
      action: "update",
      draft_id: target.draft_id,
      ...(to.length ? { to } : {}),
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(subject ? { subject } : {}),
      ...(body ? { body } : {}),
    },
  };
}

const UNDO_UNCONFIRMED: GoogleError = {
  code: "outcome_unknown",
  reason: "undo_unconfirmed",
  message:
    "The undo may have run, but its result could not be confirmed. Check Gmail before trying anything else.",
};
/**
 * Google asked to confirm a write that is not exactly the undo's own request,
 * or offered no Allow once: declined. The owner's Undo click confirms only its
 * own request, once (#4217).
 */
export const GMAIL_UNDO_CONFIRMATION_DECLINED: GoogleError = {
  code: "approval_denied",
  reason: "undo_confirmation_declined",
  message:
    "Google asked to confirm a change Brain cannot confirm for this undo: it confirms only the undo's own change, with Allow once. Nothing was changed.",
};

/** Words for one label a message holds again, or lost, since the change an undo would reverse. */
function drift(label: string, present: boolean): string {
  switch (label) {
    case "INBOX":
      return present ? "is in the Inbox again" : "left the Inbox";
    case "UNREAD":
      return present ? "is unread again" : "was read";
    case "STARRED":
      return present ? "is starred again" : "lost its star";
    default:
      return present ? `has label ${label} again` : `lost label ${label}`;
  }
}

/** "Nothing was changed. Since this change, message A …; message B …." At most five, then a count. */
function explainDrift(lines: string[]): string {
  const shown = lines.slice(0, 5),
    more = lines.length - shown.length;
  return `Gmail changed since this change, so the undo would not restore it as it was. Nothing was changed. Since then, ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** Plain addresses, compared as sets regardless of case; anything unreadable never matches. */
function sameSet(stored: readonly string[] | undefined, expected: readonly string[]): boolean {
  const read = (values: readonly string[]) => {
    const parsed = values.map((value) => parseGoogleMailbox(value));
    return parsed.every((item) => item.ok)
      ? JSON.stringify(
          sorted(
            parsed.map((item) =>
              (item as { mailbox: GoogleMailbox }).mailbox.address.toLowerCase(),
            ),
          ),
        )
      : null;
  };
  const a = read(stored ?? []),
    b = read(expected);
  return a !== null && a === b;
}

/** Whether a draft as Google answers it holds exactly a snapshot's fields. */
function holdsSnapshot(draft: McpDraft, snapshot: GmailDraftSnapshot): boolean {
  return (
    sameSet(draft.toRecipients, snapshot.to) &&
    sameSet(draft.ccRecipients, snapshot.cc) &&
    sameSet(draft.bccRecipients, snapshot.bcc) &&
    (draft.subject ?? "") === snapshot.subject &&
    comparable(draft.plaintextBody) === comparable(snapshot.body) &&
    !draft.htmlBody
  );
}

/**
 * Prepares an undo (#4217, plan §7): reads its precondition through the
 * account's client, refusing (`GooglePreparationError`) and saying what
 * changed when it fails, with nothing written.
 *
 * - A modify's undo reads each changed message: it must still carry every
 *   label the modify added and none it removed, and be in neither Trash nor
 *   Spam. Only the labels the modify changed are compared, so a later change
 *   to any other label (the message read since an archive, say) is kept.
 *   It runs one `update_message_labels` call per message, the opposite delta.
 * - A draft update's undo reads the draft: its fingerprint must equal the one
 *   the update left. Messages are immutable and every draft update replaces
 *   the draft's message, whose id the fingerprint covers, so an unchanged
 *   fingerprint also means no attachment or HTML part was added since. It runs
 *   one `update_draft` call with the snapshot's non-empty fields, the fields
 *   #4213 recorded as representable, and reads the draft back.
 *
 * Every read is as hidden-label aware as a write's pre-read: a target in a
 * hidden thread reads as gone. The caller decides the undo with the facts
 * returned, holds the account's lock, records it, and admits each request.
 */
export async function prepareGmailUndo(
  ctx: GmailWriteContext,
  target: GmailUndoTarget,
): Promise<GmailPreparedUndo> {
  const read = reader(ctx);
  const gone = (what: string): never =>
    fail(
      "not_found",
      "undo_target_missing",
      `${what} is no longer in Gmail, or the policy hides it now. Nothing was changed.`,
    );
  /**
   * A target's read: a miss, or a hidden target, reads as gone. A read Google
   * asked approval for that was not approved (the caller approves only its
   * own targets' reads, once each) refuses; any other failure of the target's
   * own says it could not be read. A failure of the credential or the
   * transport keeps its own error.
   */
  const readTarget = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof GooglePreparationError) || isTargetIndependentFailure(error.error))
        throw error;
      if (error.error.code === "not_found") return gone(what);
      if (error.error.code === "approval_denied")
        return fail(
          "approval_denied",
          "undo_read_not_approved",
          `Google asked to approve reading ${what.toLowerCase()} before the undo, and that read was not approved. Nothing was changed.`,
        );
      return fail(
        error.error.code,
        "undo_target_unreadable",
        `${what} could not be read in Gmail: it may be gone, or Gmail refused the read. Nothing was changed.`,
      );
    }
  };
  if (target.kind === "gmail.modify") {
    const changes = target.changes;
    if (
      changes.length === 0 ||
      changes.length > GMAIL_LIMITS.idsPerCall ||
      !changes.every((change) => isGmailMessageId(change.message_id))
    )
      fail(
        "invalid_input",
        "undo_record_unreadable",
        "This undo's record cannot be read, so it cannot run. Nothing was changed.",
      );
    const labels: string[] = [],
      drifted: string[] = [];
    let restoredAlready = 0;
    for (const change of changes) {
      const found = await readTarget(`Message ${change.message_id}`, () =>
        read.message(change.message_id, "MINIMAL"),
      );
      labels.push(
        ...(await readTarget(`Message ${change.message_id}`, () =>
          read.targetLabels(found.labelIds, found.threadId),
        )),
      );
      const now = found.labelIds;
      const back = change.add_label_ids.filter((id) => now.includes(id)),
        lost = change.remove_label_ids.filter((id) => !now.includes(id));
      const binned = now.filter((id) => id === "TRASH" || id === "SPAM");
      if (
        back.length === change.add_label_ids.length &&
        lost.length === change.remove_label_ids.length &&
        binned.length === 0
      )
        restoredAlready++;
      const words = [
        ...back.map((id) => drift(id, true)),
        ...lost.map((id) => drift(id, false)),
        ...binned.map((id) => (id === "TRASH" ? "is in Trash" : "is in Spam")),
      ];
      if (words.length) drifted.push(`message ${change.message_id} ${joinWords(words)}`);
    }
    if (restoredAlready === changes.length)
      fail(
        "invalid_input",
        "already_restored",
        "These messages already hold the labels this undo would restore. Nothing was changed.",
      );
    if (drifted.length) fail("invalid_input", "precondition_failed", explainDrift(drifted));
    const inputs = changes.map((change) => ({
      messageId: change.message_id,
      ...(change.add_label_ids.length ? { addLabelIds: [...change.add_label_ids] } : {}),
      ...(change.remove_label_ids.length ? { removeLabelIds: [...change.remove_label_ids] } : {}),
    }));
    return {
      facts: { items: changes.length, target_label_ids: sorted(labels) },
      classificationFacts: {},
      targets: changes.map((change) => change.message_id),
      dispatches: changes.length,
      requests: inputs.map((input) => ({
        tool: "update_message_labels",
        arguments: structuredClone(input),
      })),
      async execute(hooks) {
        const restored: string[] = [];
        for (const [index, change] of changes.entries()) {
          const answer = await ctx.client.write(
            "update_message_labels",
            structuredClone(inputs[index]!),
            ctx.signal,
            hooks,
          );
          const now = answer.ok ? (answer.value.labelIds ?? []) : [];
          // The precondition was read for the whole batch before any write, and Google offers no
          // conditional write, so a target can change between its read and its own write (#5599).
          // What Google answers must be the state the inverse restores: the labels it puts back,
          // none it takes away, and, as the precondition required, neither Trash nor Spam unless the
          // inverse itself puts it back. Anything else is not confirmed: the outcome is unknown.
          if (
            answer.ok &&
            answer.value.messageId === change.message_id &&
            change.add_label_ids.every((id) => now.includes(id)) &&
            !change.remove_label_ids.some((id) => now.includes(id)) &&
            !now.some(
              (id) => (id === "TRASH" || id === "SPAM") && !change.add_label_ids.includes(id),
            )
          ) {
            restored.push(change.message_id);
            continue;
          }
          const error = answer.ok ? UNDO_UNCONFIRMED : answer.error;
          const unknown =
            answer.ok || (answer.dispatched && !definite(answer.error)) ? [change.message_id] : [];
          const unchanged = changes
            .map((item) => item.message_id)
            .filter((id) => !restored.includes(id) && !unknown.includes(id));
          return {
            ok: false,
            error: restored.length > 0 ? noFurtherChanges(error) : error,
            state: unknown.length > 0 ? "unknown" : restored.length > 0 ? "partial" : "unchanged",
            restored,
            unchanged,
            unknown,
          };
        }
        return { ok: true, restored };
      },
    };
  }
  const draftId = target.draft_id;
  if (!isGmailDraftId(draftId) || !/^[a-f0-9]{64}$/.test(target.fingerprint))
    fail(
      "invalid_input",
      "undo_record_unreadable",
      "This undo's record cannot be read, so it cannot run. Nothing was changed.",
    );
  const { to, cc, bcc, subject, body } = target.snapshot;
  // Exactly the fields #4213 checked `update_draft` takes back; an empty one is not sent, and the update left it empty.
  const outbound = inputFor("update_draft").safeParse({
    draftId,
    ...(to.length ? { to } : {}),
    ...(cc.length ? { cc } : {}),
    ...(bcc.length ? { bcc } : {}),
    ...(subject ? { subject } : {}),
    ...(body ? { body } : {}),
  });
  if (!outbound.success)
    fail(
      "invalid_input",
      "snapshot_not_restorable",
      "Gmail would not take this draft's earlier text back, so the undo cannot run. Nothing was changed.",
    );
  const current = await readTarget("The draft", async () => {
    const found = read.value(
      await ctx.client.execute(
        "gmail.draft.get",
        { draftId, messageFormat: "FULL_CONTENT" },
        ctx.signal,
      ),
    );
    if (found.id !== draftId) read.mismatch();
    read.hidden(found.labelIds ?? []);
    return found;
  });
  const labels = await readTarget("The draft", () =>
    read.targetLabels(current.labelIds ?? [], current.threadId),
  );
  const fingerprint = await gmailDraftFingerprint(current);
  if (fingerprint !== target.fingerprint) {
    if (holdsSnapshot(current, target.snapshot))
      fail(
        "invalid_input",
        "already_restored",
        "The draft already holds the text this undo would restore. Nothing was changed.",
      );
    fail(
      "invalid_input",
      "precondition_failed",
      "The draft was edited after this change: it no longer holds what Brain saved, so restoring the earlier text would overwrite those edits. Nothing was changed.",
    );
  }
  return {
    facts: { items: 1, target_label_ids: sorted(labels) },
    targets: [draftId],
    dispatches: 1,
    requests: [{ tool: "update_draft", arguments: structuredClone(outbound.data!) }],
    classificationFacts: {
      gmail: {
        draft: {
          draft_id: draftId,
          created_by_brain_kit: target.created_by_brain_kit,
          current_fingerprint: fingerprint,
          recorded_fingerprint: target.fingerprint,
          snapshot_restorable: true,
        },
      },
    },
    async execute(hooks) {
      const answer = await ctx.client.write(
        "update_draft",
        structuredClone(outbound.data!),
        ctx.signal,
        hooks,
      );
      const unknown = {
        ok: false as const,
        error: UNDO_UNCONFIRMED,
        state: "unknown" as const,
        restored: [],
        unchanged: [],
        unknown: [draftId],
      };
      if (!answer.ok)
        return answer.dispatched && !definite(answer.error)
          ? {
              ...unknown,
              error: answer.error.code === "outcome_unknown" ? answer.error : UNDO_UNCONFIRMED,
            }
          : {
              ok: false,
              error: answer.error,
              state: "unchanged",
              restored: [],
              unchanged: [draftId],
              unknown: [],
            };
      if (answer.value.id !== draftId) return unknown;
      // The read-back: the draft must hold exactly the snapshot now.
      const after = await ctx.client.execute(
        "gmail.draft.get",
        { draftId, messageFormat: "FULL_CONTENT" },
        ctx.signal,
      );
      if (!after.ok || after.value.id !== draftId || !holdsSnapshot(after.value, target.snapshot))
        return unknown;
      return { ok: true, restored: [draftId] };
    },
  };
}

/** "A", "A and B", "A, B and C". */
function joinWords(parts: readonly string[]): string {
  return parts.length < 2
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
