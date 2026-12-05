export {
  createGoogleMcpClient, type GoogleMcpClient, type GoogleMcpOptions, type McpApproval, type McpResult,
  type McpWriteConfirmation, type McpWriteHooks,
} from "./client.js";
export type { McpMessage, McpThread, McpSearchPage, McpDraft, McpLabel } from "./codecs.js";
export type { McpFetch, McpServer } from "./request.js";
export type { McpInput, McpReadOperation, McpValue } from "./tools.js";
export { createGmailReads, gmailFetchFailure, gmailHiddenLabels, gmailMismatch, type GmailReadResult } from "./reads.js";
export {
  GMAIL_CONFIRMATION_NOT_SHOWN, gmailBodyLength, gmailDraftFingerprint, gmailReplyStoredBody, gmailWriteConfirmation,
  prepareGmailDraft, prepareGmailModify, type GmailDraftProvenance, type GmailModifyPartial, type GmailWriteConfirmationState,
} from "./writes.js";
