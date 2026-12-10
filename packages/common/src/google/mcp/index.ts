export {
  createGoogleMcpClient,
  type GoogleMcpClient,
  type GoogleMcpOptions,
  type McpApproval,
  type McpReadHooks,
  type McpResult,
  type McpUnansweredConfirmation,
  type McpWriteConfirmation,
  type McpWriteHooks,
} from "./client.js";
export type { McpMessage, McpThread, McpSearchPage, McpDraft, McpLabel } from "./codecs.js";
export type { McpFetch, McpIssuedToken, McpServer } from "./request.js";
export { GOOGLE_MCP_ENDPOINTS } from "./request.js";
export type { McpInput, McpReadOperation, McpValue } from "./tools.js";
export {
  createGmailReads,
  gmailFetchFailure,
  gmailHiddenLabels,
  gmailMismatch,
  type GmailReadResult,
} from "./reads.js";
export {
  GMAIL_CONFIRMATION_NOT_SHOWN,
  GMAIL_UNDO_CONFIRMATION_DECLINED,
  gmailBodyLength,
  gmailDraftFingerprint,
  gmailUndoCall,
  gmailWriteConfirmation,
  prepareGmailDraft,
  prepareGmailModify,
  prepareGmailSend,
  prepareGmailTrash,
  prepareGmailUndo,
  type GmailDraftProvenance,
  type GmailDraftSnapshot,
  type GmailModifyPartial,
  type GmailPreparedSend,
  type GmailPreparedUndo,
  type GmailUndoChange,
  type GmailUndoOutcome,
  type GmailUndoTarget,
  type GmailUndoUnavailable,
  type GmailWriteConfirmationState,
  type GmailWriteHooks,
} from "./writes.js";
