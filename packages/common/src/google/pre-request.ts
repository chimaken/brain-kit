/**
 * The send-digest causes that release a reservation (`sent_digests`): a
 * failure proven to have happened before Google could run the send. Two are
 * historical pairs, retained for existing ledger rows. A new transport must
 * prove a failure happened before dispatch before adding one.
 */
/**
 * The Workspace MCP transport's proof (#4214): its write answered
 * `dispatched: false`, so nothing was sent, or Google was asked to confirm
 * and executed nothing, because the confirmation was declined or its answer
 * never left. Not a `code/reason` pair any error carries, so no other
 * failure can be recorded as it.
 */
export const MCP_NOT_DISPATCHED = "mcp/not_dispatched";
export const PRE_REQUEST_FAILURES: readonly string[] = Object.freeze([
  "transport_incompatible/spawn_failed",
  "unavailable/config",
  MCP_NOT_DISPATCHED,
]);
