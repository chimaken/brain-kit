/** Shared Gmail visibility and projections for host tools and the standalone CLI. */
import type { GoogleMcpClient } from "./client.js";
import type { McpLabel, McpSearchPage } from "./codecs.js";
import { isTargetIndependentFailure } from "./request.js";
import {
  contentGmailSearch,
  structuredGmailSearch,
  contentGmailDraft,
  contentGmailMessageResult,
  contentGmailThread,
  decideGoogleCall,
  gmailLabelDirectory,
  gmailThreadLabelIds,
  isGmailThreadId,
  structuredGmailDraft,
  structuredGmailLabels,
  structuredGmailMessageResult,
  structuredGmailThread,
  GOOGLE_NOT_FOUND_MESSAGE,
  type GmailLabelDirectory,
  type GmailReadInput,
  type GmailSearchInput,
  type GoogleDecision,
  type GoogleDecisionFacts,
  type GoogleError,
  type GoogleOperation,
  type GooglePolicy,
} from "../index.js";

type Projected<F extends (...args: never[]) => unknown, K extends string> = {
  kind: K;
} & NonNullable<ReturnType<F>>;
export type GmailReadResult =
  | Projected<typeof structuredGmailLabels, "labels">
  | Projected<typeof structuredGmailThread | typeof contentGmailThread, "thread">
  | Projected<typeof structuredGmailMessageResult | typeof contentGmailMessageResult, "message">
  | Projected<typeof structuredGmailDraft | typeof contentGmailDraft, "draft">;
const SHAPE: GoogleError = {
  code: "transport_incompatible",
  reason: "unexpected_shape",
  message: "The Google transport answered in a shape brain-kit does not read.",
};
const NOT_FOUND: GoogleError = {
  code: "not_found",
  reason: null,
  message: GOOGLE_NOT_FOUND_MESSAGE,
};
/** Use the same normalized label list for transport failures and successful result filtering. */
export const gmailHiddenLabels = (policy: GooglePolicy): readonly string[] =>
  Array.isArray(policy.gmail?.hidden_labels) ? policy.gmail.hidden_labels : [];

/**
 * A target's fetch that failed before its labels were seen. While anything is
 * hidden it reads as a miss unless the failure says nothing about the target,
 * so no answer tells a hidden target from a missing one.
 */
export function gmailFetchFailure(policy: GooglePolicy, failure: GoogleError): GoogleError {
  return failure.code === "not_found" ||
    (gmailHiddenLabels(policy).length > 0 && !isTargetIndependentFailure(failure))
    ? NOT_FOUND
    : failure;
}

/** An answer for another id: a miss while anything is hidden, else a shape the host does not read. */
export const gmailMismatch = (policy: GooglePolicy): GoogleError =>
  gmailHiddenLabels(policy).length > 0 ? NOT_FOUND : SHAPE;

export function createGmailReads(now: () => number = Date.now, labelTtl = 5 * 60_000) {
  const labelCache = new WeakMap<GoogleMcpClient, { at: number; labels: McpLabel[] }>();
  /**
   * The account's label list, reused for a while; null when the policy does
   * not admit reading it (`names`) or it cannot be read, and then every name
   * is null.
   */
  async function labelsOf(
    transport: GoogleMcpClient,
    names: boolean,
    signal?: AbortSignal,
  ): Promise<McpLabel[] | null> {
    if (!names) return null;
    const cached = labelCache.get(transport);
    if (cached && now() - cached.at < labelTtl) return cached.labels;
    const read = await transport.execute("gmail.labels.list", {}, signal);
    if (!read.ok) return null;
    labelCache.set(transport, { at: now(), labels: read.value.labels });
    return read.value.labels;
  }

  /** Names for label ids from the account's list, without the hidden labels; none when the list could not be read. */
  const named = (
    labels: readonly McpLabel[] | null,
    hidden: readonly string[],
  ): { labels?: GmailLabelDirectory } =>
    labels
      ? { labels: gmailLabelDirectory(labels.filter((label) => !hidden.includes(label.labelId))) }
      : {};

  /**
   * Every label id in the thread of a read target: its own labels and, when
   * `hidden_labels` is not empty, those of every message of its thread. A
   * thread whose labels cannot be established is never clean: it reads as a
   * miss, as a hidden one does.
   */
  async function targetLabels(
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    own: readonly string[],
    threadId: string | null,
    signal?: AbortSignal,
  ): Promise<string[] | GoogleError> {
    if (gmailHiddenLabels(policy).length === 0) return [...own];
    if (!isGmailThreadId(threadId)) return NOT_FOUND;
    const thread = await transport.execute(
      "gmail.thread.get",
      { threadId, messageFormat: "MINIMAL" },
      signal,
    );
    if (!thread.ok) return gmailFetchFailure(policy, thread.error);
    // An incomplete thread, or a message without label ids, leaves the labels unknown: a miss.
    const labels =
      thread.value.id === threadId && thread.value.messages.length > 0
        ? gmailThreadLabelIds(thread.value)
        : null;
    return labels === null ? NOT_FOUND : [...new Set([...own, ...labels])];
  }

  /** The final decision, once the read gave the targets' labels: anything but admitted refuses. */
  function finalDecision(
    policy: GooglePolicy,
    operation: GoogleOperation,
    input: unknown,
    facts: GoogleDecisionFacts,
    labels: string[],
  ): GoogleDecision {
    return decideGoogleCall(policy, { operation, input }, { ...facts, target_label_ids: labels });
  }

  async function read(
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    input: GmailReadInput,
    facts: GoogleDecisionFacts,
    operation: GoogleOperation,
    names: boolean,
    signal?: AbortSignal,
  ): Promise<GmailReadResult | GoogleError> {
    const hidden = gmailHiddenLabels(policy);
    if (input.target === "labels") {
      const list = await transport.execute("gmail.labels.list", {}, signal);
      if (!list.ok) return list.error;
      labelCache.set(transport, { at: now(), labels: list.value.labels });
      // The label list is the owner's configuration (ruling 5): structured, whatever the view; hidden labels are not in it.
      return {
        kind: "labels",
        ...structuredGmailLabels(
          list.value.labels.filter((label) => !hidden.includes(label.labelId)),
        ),
      };
    }
    const decide = (labels: string[]) => {
      const decision = finalDecision(policy, operation, input, facts, labels);
      return decision.outcome === "admitted"
        ? null
        : decision.outcome === "refused"
          ? decision.error
          : {
              code: "policy_denied" as const,
              reason: "needs_card",
              message: "This read needs an approval the host cannot ask for.",
            };
    };
    const id = input.id!;
    const structured = input.view === "structured";
    if (input.target === "thread") {
      const [thread, labels] = await Promise.all([
        transport.execute(
          "gmail.thread.get",
          { threadId: id, messageFormat: "FULL_CONTENT" },
          signal,
        ),
        labelsOf(transport, names, signal),
      ]);
      if (!thread.ok) return gmailFetchFailure(policy, thread.error);
      if (thread.value.id !== id) return gmailMismatch(policy);
      const established =
        thread.value.messages.length > 0 ? gmailThreadLabelIds(thread.value) : null;
      if (hidden.length > 0 && established === null) return NOT_FOUND;
      const refused = decide(
        established ?? [
          ...new Set(thread.value.messages.flatMap((message) => message.labelIds ?? [])),
        ],
      );
      if (refused) return refused;
      const context = named(labels, hidden);
      const projected = structured
        ? structuredGmailThread(thread.value, context)
        : contentGmailThread(thread.value, context);
      return projected ? ({ kind: "thread", ...projected } as GmailReadResult) : SHAPE;
    }
    if (input.target === "message") {
      const [message, labels] = await Promise.all([
        transport.execute(
          "gmail.message.get",
          { messageId: id, messageFormat: "FULL_CONTENT" },
          signal,
        ),
        labelsOf(transport, names, signal),
      ]);
      if (!message.ok) return gmailFetchFailure(policy, message.error);
      if (message.value.id !== id) return gmailMismatch(policy);
      const targets = await targetLabels(
        transport,
        policy,
        message.value.labelIds ?? [],
        message.value.threadId ?? null,
        signal,
      );
      if (!Array.isArray(targets)) return targets;
      const refused = decide(targets);
      if (refused) return refused;
      const context = named(labels, hidden);
      const projected = structured
        ? structuredGmailMessageResult(message.value, context)
        : contentGmailMessageResult(message.value, context);
      return projected ? ({ kind: "message", ...projected } as GmailReadResult) : SHAPE;
    }
    const [draft, labels] = await Promise.all([
      transport.execute("gmail.draft.get", { draftId: id, messageFormat: "FULL_CONTENT" }, signal),
      labelsOf(transport, names, signal),
    ]);
    if (!draft.ok) return gmailFetchFailure(policy, draft.error);
    const record = draft.value;
    if (record.id !== id) return gmailMismatch(policy);
    // A draft with no message has no labels to establish: with anything hidden, it is not shown.
    if (!record.messageId && hidden.length > 0) return NOT_FOUND;
    const targets = record.messageId
      ? await targetLabels(
          transport,
          policy,
          record.labelIds ?? [],
          record.threadId ?? null,
          signal,
        )
      : [];
    if (!Array.isArray(targets)) return targets;
    const refused = decide(targets);
    if (refused) return refused;
    const context = named(labels, hidden);
    const projected = structured
      ? structuredGmailDraft(record, context)
      : contentGmailDraft(record, context);
    return projected ? ({ kind: "draft", ...projected } as GmailReadResult) : SHAPE;
  }

  /** Search visibility and projection; cursor ownership stays with the calling surface. */
  function searchResult(
    policy: GooglePolicy,
    input: GmailSearchInput,
    page: McpSearchPage,
    labels: McpLabel[] | null,
    cursor: string | null,
  ) {
    const hidden = gmailHiddenLabels(policy);
    // Enforced on results, never on the query (plan §5): a hit whose thread carries a hidden label is absent.
    // A hit whose thread is incomplete or carries a message without label ids has unknown labels: absent too.
    const filtered =
      hidden.length === 0
        ? page
        : {
            threads: page.threads.filter((hit) => {
              const ids = hit.messages?.length ? gmailThreadLabelIds(hit) : null;
              return ids !== null && !ids.some((label) => hidden.includes(label));
            }),
          };
    const context = { ...named(labels, hidden), cursor };
    // Google's counts include hidden threads, on this page or another, so no page carries one while anything is hidden.
    return {
      kind: "search" as const,
      ...(input.view === "structured"
        ? structuredGmailSearch(filtered, context)
        : contentGmailSearch(filtered, context)),
    };
  }
  return { read, labelsOf, targetLabels, finalDecision, searchResult };
}
