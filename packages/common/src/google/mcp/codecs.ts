import { z } from "zod";

// The public Gmail MCP read shapes. Object schemas strip undocumented fields at every level.
// Fields populated only for some views, labels or messages must still have their declared type.
// Google answers zero matching items with an empty object, so a list may be absent.
// Enumerations nothing here reads stay strings, so a value Google adds fails no read.
const text = z.string();
const strings = z.array(text);
const integer = z.int();
const attachment = z.object({
  id: text,
  mimeType: text.optional(),
  filename: text.optional(),
  partId: text.optional(),
});
const addresses = z.object({ emailAddress: text, displayName: text.optional() });
const mail = {
  id: text.min(1),
  subject: text.optional(),
  threadId: text.optional(),
  sender: text.optional(),
  toRecipients: strings.optional(),
  ccRecipients: strings.optional(),
  bccRecipients: strings.optional(),
  date: text.optional(),
  snippet: text.optional(),
  plaintextBody: text.optional(),
  htmlBody: text.optional(),
  labelIds: strings.optional(),
  raw: text.optional(),
  viewUrl: text.optional(),
};
const message = z.object({
  ...mail,
  historyId: text.optional(),
  internalDate: text.optional(),
  sizeEstimate: integer.optional(),
  attachmentIds: strings.optional(),
  attachments: z.array(attachment).optional(),
  addressDisplayNames: z.array(addresses).optional(),
  originalMessageId: text.optional(),
});
const searchThread = z.object({
  id: text.min(1),
  messages: z.array(message).optional(),
  viewUrl: text.optional(),
  messageCount: integer.optional(),
});
const thread = searchThread.extend({ messages: z.array(message) });
const draft = z.object({ ...mail, messageId: text.optional() });
const omission = z.object({ reason: text, omittedCount: integer });
const search = z.object({
  threads: z.array(searchThread).default([]),
  nextPageToken: text.optional(),
  resultCountEstimate: text.regex(/^\d+$/).optional(),
  omittedContent: z.object({ omittedReasonCounts: z.array(omission) }).optional(),
});
const label = z.object({
  labelId: text.min(1),
  name: text,
  color: z.object({ textColor: text.optional(), backgroundColor: text.optional() }).optional(),
  threadsTotal: integer.optional(),
  threadsUnread: integer.optional(),
  messagesTotal: integer.optional(),
  messagesUnread: integer.optional(),
  colorPreset: text.optional(),
  labelType: text.optional(),
  messageListVisibility: text.optional(),
  labelListVisibility: text.optional(),
});
// The write results (#4213, #4214), from the public reference: a label update echoes its message and the
// labels it now has, a draft write answers the Draft, a send answers the Message it sent, and a trash
// answers an empty response. Live shapes are NOT-CHECKED.
const labelUpdate = z.object({ messageId: text.min(1), labelIds: strings.optional() });
export const outputs = {
  search_threads: search,
  get_thread: thread,
  get_message: message,
  get_draft: draft,
  list_labels: z.object({ labels: z.array(label).default([]) }),
  update_message_labels: labelUpdate,
  create_draft: draft,
  update_draft: draft,
  send_message: message,
  trash_message: z.object({}),
};
export type McpMessage = z.infer<typeof message>;
export type McpThread = z.infer<typeof thread>;
export type McpSearchPage = z.infer<typeof search>;
export type McpDraft = z.infer<typeof draft>;
export type McpLabel = z.infer<typeof label>;
