---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

A Gmail write's pre-reads are now checked again at the request itself (#5563). The check before each pre-read (#5519) ran before the MCP transport's own waits: catalog discovery, the account's concurrency slot and the access token. A routing, policy, safety or authority change during those waits still sent that read. The read path of the MCP client now takes a synchronous admission hook, as a write's final admission does, called immediately before each request that may complete the read: the read, its retry, and an approval answer other than a denial. The host re-runs the check there on the turn's state as it is now, with routing as the turn reads it synchronously, and a refusal sends nothing. An approval answer that completes a pre-read is checked again after the answer is recorded and selected, and after a session grant is stored, so a change during those waits sends no answer and shows no answered item.

A draft's read-back is now bound to the credential its write request's token was issued under, which the access token reports to the request's admission. It is no longer the credential read before the request. A reconnect after the call began and before the write request no longer sends the read-back to the owner's card, and no longer leaves a voice write unconfirmed. A token that names no credential binds nothing, and its read-back goes to the owner.

A write refusal that can follow a pre-read now says nothing was changed, and a send's says the draft was not sent, instead of saying nothing was sent. This covers a policy, safety or posture change, cancellation, a declined card, a lost write scope and the decision's own write refusals. A read's refusals still say nothing was sent. The refusal codes and reasons are unchanged. The common MCP entry point adds the `McpReadHooks` and `McpIssuedToken` types.
