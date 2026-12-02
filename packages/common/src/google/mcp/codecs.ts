import { z } from "zod";

// The public Gmail MCP read shapes. Object schemas strip undocumented fields at every level.
// Fields populated only for some views, labels or messages must still have their declared type.
const text = z.string();
const strings = z.array(text);
const integer = z.int();
const attachment = z.object({ id: text, mimeType: text.optional(), filename: text.optional(), partId: text.optional() });
const addresses = z.object({ emailAddress: text, displayName: text.optional() });
const mail = {
  id: text.min(1), subject: text.optional(), threadId: text.optional(), sender: text.optional(),
  toRecipients: strings.optional(), ccRecipients: strings.optional(), bccRecipients: strings.optional(),
  date: text.optional(), snippet: text.optional(), plaintextBody: text.optional(), htmlBody: text.optional(),
  labelIds: strings.optional(), raw: text.optional(), viewUrl: text.optional(),
};
const message = z.object({
  ...mail, historyId: text.optional(), internalDate: text.optional(), sizeEstimate: integer.optional(),
  attachmentIds: strings.optional(), attachments: z.array(attachment).optional(),
  addressDisplayNames: z.array(addresses).optional(), originalMessageId: text.optional(),
});
const searchThread = z.object({
  id: text.min(1), messages: z.array(message).optional(), viewUrl: text.optional(), messageCount: integer.optional(),
});
const thread = searchThread.extend({ messages: z.array(message) });
const draft = z.object({ ...mail, messageId: text.optional() });
const omission = z.object({
  reason: z.enum(["OMISSION_REASON_UNSPECIFIED", "SPAM", "CONFIDENTIAL", "ENCRYPTED", "SUSPICIOUS_SENDER",
    "SUSPICIOUS_CONTENT", "PROMPT_INJECTION_SUSPECTED", "DATA_PROTECTION_POLICY"]),
  omittedCount: integer,
});
const search = z.object({
  threads: z.array(searchThread), nextPageToken: text.optional(), resultCountEstimate: text.regex(/^\d+$/).optional(),
  omittedContent: z.object({ omittedReasonCounts: z.array(omission) }).optional(),
});
const palette = ["UNSPECIFIED", "BLACK", "DARK_GRAY", "GRAY", "LIGHT_GRAY", "WHITE", "RED", "ORANGE",
  "YELLOW", "GREEN", "MINT", "TEAL", "BLUE", "PURPLE", "PINK", "DARK_RED", "DARK_ORANGE", "DARK_GREEN",
  "DARK_BLUE", "DARK_PURPLE", "DARK_PINK", "BROWN"];
const label = z.object({
  labelId: text.min(1), name: text, color: z.object({ textColor: text.optional(), backgroundColor: text.optional() }).optional(),
  threadsTotal: integer.optional(), threadsUnread: integer.optional(), messagesTotal: integer.optional(), messagesUnread: integer.optional(),
  colorPreset: z.enum(palette.map(name => `LABEL_COLOR_PRESET_${name}`)).optional(),
  labelType: z.enum(["LABEL_TYPE_UNSPECIFIED", "SYSTEM", "USER"]).optional(),
  messageListVisibility: z.enum(["MESSAGE_LIST_VISIBILITY_UNSPECIFIED", "SHOW", "HIDE"]).optional(),
  labelListVisibility: z.enum(["LABEL_LIST_VISIBILITY_UNSPECIFIED", "LABEL_SHOW", "LABEL_SHOW_IF_UNREAD", "LABEL_HIDE"]).optional(),
});
export const outputs = { search_threads: search, get_thread: thread, get_message: message, get_draft: draft, list_labels: z.object({ labels: z.array(label) }) };
export type McpMessage = z.infer<typeof message>;
export type McpThread = z.infer<typeof thread>;
export type McpSearchPage = z.infer<typeof search>;
export type McpDraft = z.infer<typeof draft>;
export type McpLabel = z.infer<typeof label>;
