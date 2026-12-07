export {
  createGoogleMcpClient, type GoogleMcpClient, type GoogleMcpOptions, type McpApproval, type McpReadHooks, type McpResult,
  type McpUnansweredConfirmation, type McpWriteConfirmation, type McpWriteHooks,
} from "./client.js";
export type { McpMessage, McpThread, McpSearchPage, McpDraft, McpLabel } from "./codecs.js";
export type { McpFetch, McpIssuedToken, McpServer } from "./request.js";
export type { McpInput, McpReadOperation, McpValue } from "./tools.js";
export { createGmailReads, gmailFetchFailure, gmailHiddenLabels, gmailMismatch, type GmailReadResult } from "./reads.js";
export {
  GMAIL_CONFIRMATION_NOT_SHOWN, gmailBodyLength, gmailDraftFingerprint, gmailWriteConfirmation,
  prepareGmailDraft, prepareGmailModify, prepareGmailSend, prepareGmailTrash, type GmailDraftProvenance, type GmailModifyPartial,
  type GmailPreparedSend, type GmailUndoUnavailable, type GmailWriteConfirmationState, type GmailWriteHooks,
} from "./writes.js";
