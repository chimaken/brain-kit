/**
 * The send-digest causes that release a reservation (`sent_digests`): a
 * failure proven to have happened before Google could run the send.
 * Re-derived for the Workspace MCP transport (#4657): only its proof below
 * releases. The retired process transport's pre-request pairs no longer do,
 * so a row that carries one stays pending. A new transport must prove a
 * failure happened before dispatch before adding one.
 */
/**
 * The Workspace MCP transport's proof (#4214): its write answered
 * `dispatched: false`, so nothing was sent, or Google was asked to confirm
 * and executed nothing, because the confirmation was declined or its answer
 * never left. Not a `code/reason` pair any error carries, so no other
 * failure can be recorded as it.
 */
export const MCP_NOT_DISPATCHED = "mcp/not_dispatched";
export const PRE_REQUEST_FAILURES: readonly string[] = Object.freeze([MCP_NOT_DISPATCHED]);
