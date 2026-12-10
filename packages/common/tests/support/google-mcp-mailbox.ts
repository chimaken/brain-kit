/**
 * A stateful Odysseus mailbox behind the fake MCP server, for the write tools
 * (#4213, #4214). Message labels change on `update_message_labels`; drafts are
 * kept by id, with `update_draft`'s merge semantics, and a thread lists its
 * drafts' messages as Gmail's does. `send_message` keeps each input it is
 * sent (`sent`) and files the message it sends; `trash_message` moves a
 * message to TRASH. Every shape follows Google's public reference by hand;
 * live shapes are NOT-CHECKED. A reply draft stores the body it is sent with a
 * quote of the original appended in this fake's own style ({@link googleQuote}),
 * never one the host composes.
 */
import type { McpDraft, McpMessage } from "../../src/google/mcp/index.js";
import type { Step } from "./google-mcp.js";

export const ACCOUNT = "odysseus@example.com";
export const HALL = "19a0c3d2e4f50601";
export const LOOM = "19a0c3d2e4f50602";
export const SWINE = "19a0c3d2e4f50603";
export const BOW = "19a0c3d2e4f50604";

/**
 * This fake's stand-in for the quote Google appends to a reply draft
 * (`create_draft` with `replyToMessageId`). Google's real format is
 * NOT-CHECKED; this one is fixed, uses CRLF, and differs on purpose from the
 * `> ` quote the host composes for a forward, so a test that passes proves the
 * host does not depend on how Google quotes.
 */
export function googleQuote(body: string, original: McpMessage): string {
  const quoted = (original.plaintextBody ?? "")
    .split(/\r?\n/)
    .map((line) => `| ${line}`)
    .join("\r\n");
  return `${body}\r\n\r\nOn 2026-07-12, ${original.sender} wrote:\r\n${quoted}`;
}

export function ithacaMailbox() {
  const messages = new Map<string, McpMessage>([
    [
      HALL,
      {
        id: HALL,
        threadId: HALL,
        labelIds: ["INBOX", "UNREAD"],
        sender: "penelope@example.com",
        toRecipients: [ACCOUNT],
        subject: "The suitors",
        plaintextBody: "The suitors are still at the hall.",
      },
    ],
    [
      LOOM,
      {
        id: LOOM,
        threadId: LOOM,
        labelIds: ["INBOX", "Label_12"],
        sender: "Penelope <penelope@example.com>",
        toRecipients: [ACCOUNT, "telemachus@example.com"],
        ccRecipients: ["eurycleia@example.com"],
        subject: "The loom",
        plaintextBody: "The loom is ready.\r\nI weave by day.",
      },
    ],
    [
      SWINE,
      {
        id: SWINE,
        threadId: SWINE,
        labelIds: ["INBOX", "STARRED"],
        sender: "eumaeus@example.com",
        toRecipients: [ACCOUNT],
        subject: "The swine are fed",
        plaintextBody: "The swine are safe.",
      },
    ],
    [
      BOW,
      {
        id: BOW,
        threadId: BOW,
        labelIds: ["INBOX"],
        sender: "telemachus@example.com",
        toRecipients: [ACCOUNT],
        subject: "The bow",
        plaintextBody: "Nobody strings the bow.",
      },
    ],
  ]);
  const drafts = new Map<string, McpDraft & { attachmentIds?: string[] }>();
  /** Every `send_message` input, as sent. */
  const sent: Record<string, unknown>[] = [];
  const labels = [
    { labelId: "INBOX", name: "INBOX", labelType: "SYSTEM" },
    { labelId: "Label_12", name: "Ithaca/Household", labelType: "USER" },
    { labelId: "Label_13", name: "Ithaca/Voyage", labelType: "USER" },
  ];
  let next = 1;
  /** One-off answers by `<tool>` or `<tool> <id>`, consumed in order before the mailbox answers. */
  const scripted = new Map<string, Step[]>();
  const draftMessage = (draft: McpDraft & { attachmentIds?: string[] }): McpMessage => ({
    id: draft.messageId!,
    threadId: draft.threadId,
    labelIds: draft.labelIds ?? ["DRAFT"],
    sender: draft.sender,
    subject: draft.subject,
    plaintextBody: draft.plaintextBody,
    ...(draft.attachmentIds ? { attachmentIds: draft.attachmentIds } : {}),
  });
  function respond(name: string, args: Record<string, unknown>): Step | undefined {
    const id = String(args.messageId ?? args.threadId ?? args.draftId ?? "");
    const queue = scripted.get(`${name} ${id}`) ?? scripted.get(name);
    const step = queue?.shift();
    if (step) return step;
    switch (name) {
      case "list_labels":
        return { data: { labels } };
      case "get_message": {
        const draft = [...drafts.values()].find((item) => item.messageId === id);
        const found = messages.get(id) ?? (draft ? draftMessage(draft) : undefined);
        return found ? { data: structuredClone(found) } : { result: { isError: true } };
      }
      case "get_thread": {
        const thread = [...messages.values(), ...[...drafts.values()].map(draftMessage)].filter(
          (message) => message.threadId === id,
        );
        return thread.length
          ? { data: { id, messages: structuredClone(thread), messageCount: thread.length } }
          : { result: { isError: true } };
      }
      case "get_draft": {
        const draft = drafts.get(id);
        if (!draft) return { result: { isError: true } };
        // The draft read names no attachments (plan §8); its message read does.
        const data: Record<string, unknown> = structuredClone(draft);
        delete data.attachmentIds;
        return { data };
      }
      case "update_message_labels": {
        const message = messages.get(id);
        if (!message) return { result: { isError: true } };
        const add = (args.addLabelIds ?? []) as string[],
          remove = (args.removeLabelIds ?? []) as string[];
        message.labelIds = [
          ...new Set([
            ...(message.labelIds ?? []).filter((label) => !remove.includes(label)),
            ...add,
          ]),
        ];
        return { data: { messageId: id, labelIds: [...message.labelIds] } };
      }
      case "create_draft": {
        const draftId = `r-${String(1_000_000_000_000_000_000n + BigInt(next)).slice(1)}`;
        const messageId = `19a0c3d2e4f5${(0x0d00 + next++).toString(16)}`;
        const reply =
          typeof args.replyToMessageId === "string"
            ? messages.get(args.replyToMessageId)
            : undefined;
        drafts.set(draftId, {
          id: draftId,
          messageId,
          threadId: reply?.threadId ?? messageId,
          sender: ACCOUNT,
          labelIds: ["DRAFT"],
          toRecipients: (args.to ?? []) as string[],
          ccRecipients: (args.cc ?? []) as string[],
          bccRecipients: (args.bcc ?? []) as string[],
          subject: (args.subject as string | undefined) ?? "",
          plaintextBody: reply
            ? googleQuote(String(args.body ?? ""), reply)
            : String(args.body ?? ""),
        });
        return {
          data: {
            id: draftId,
            threadId: drafts.get(draftId)!.threadId,
            viewUrl: "https://example.com/ithaca",
          },
        };
      }
      case "update_draft": {
        const draft = drafts.get(id);
        if (!draft) return { result: { isError: true } };
        // Merge semantics: a field sent non-empty overwrites; one omitted or empty is kept.
        for (const [field, key] of [
          ["to", "toRecipients"],
          ["cc", "ccRecipients"],
          ["bcc", "bccRecipients"],
        ] as const) {
          const value = args[field] as string[] | undefined;
          if (value?.length) draft[key] = [...value];
        }
        if (typeof args.subject === "string" && args.subject) draft.subject = args.subject;
        if (typeof args.body === "string" && args.body) {
          draft.plaintextBody = args.body;
          delete draft.htmlBody;
        }
        // Attachments are not merged: an update that does not send them removes them.
        delete draft.attachmentIds;
        draft.messageId = `19a0c3d2e4f5${(0x0d00 + next++).toString(16)}`;
        return { data: { id, threadId: draft.threadId } };
      }
      case "send_message": {
        // Explicit fields only: this fake never sends a draft by id.
        if (args.draftId !== undefined) return { result: { isError: true } };
        sent.push(structuredClone(args));
        const messageId = `19a0c3d2e4f5${(0x0f00 + next++).toString(16)}`;
        const threadId = typeof args.replyThreadId === "string" ? args.replyThreadId : messageId;
        messages.set(messageId, {
          id: messageId,
          threadId,
          labelIds: ["SENT"],
          sender: ACCOUNT,
          toRecipients: (args.to ?? []) as string[],
          ccRecipients: (args.cc ?? []) as string[],
          bccRecipients: (args.bcc ?? []) as string[],
          subject: (args.subject as string | undefined) ?? "",
          plaintextBody: String(args.body ?? ""),
        });
        return { data: { id: messageId, threadId } };
      }
      case "trash_message": {
        const message = messages.get(id);
        if (!message) return { result: { isError: true } };
        message.labelIds = [
          ...new Set([...(message.labelIds ?? []).filter((label) => label !== "INBOX"), "TRASH"]),
        ];
        return { data: {} };
      }
    }
    return undefined;
  }
  return {
    messages,
    drafts,
    sent,
    respond,
    labels,
    /** Answer the next calls of `key` (`<tool>` or `<tool> <id>`) with these steps first. */
    script: (key: string, ...steps: Step[]) => {
      scripted.set(key, [...(scripted.get(key) ?? []), ...steps]);
    },
    /** A draft the owner wrote outside brain-kit. */
    seedDraft: ({
      attachmentIds,
      ...draft
    }: Partial<McpDraft> & { attachmentIds?: readonly string[] } = {}) => {
      const draftId = `r-${String(1_000_000_000_000_000_000n + 900n + BigInt(next)).slice(1)}`;
      drafts.set(draftId, {
        id: draftId,
        messageId: `19a0c3d2e4f5${(0x0e00 + next++).toString(16)}`,
        threadId: HALL,
        sender: ACCOUNT,
        labelIds: ["DRAFT"],
        toRecipients: ["penelope@example.com"],
        ccRecipients: [],
        bccRecipients: [],
        subject: "Ithaca",
        plaintextBody: "The ship is ready.",
        ...draft,
        ...(attachmentIds ? { attachmentIds: [...attachmentIds] } : {}),
      });
      return draftId;
    },
  };
}
