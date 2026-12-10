---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

A Google read answer that never left no longer reads as answered (#5576). When the host answers Google's read approval without a card (a session grant, a search's own reads, a Gmail write's own reads) it shows the answered item before the request carrying the answer leaves. If that request is then refused at its last check (routing, policy or authority changed while it waited) or fails before it (the call was cancelled, or its token failed), the record is now marked `withheld: { reason }`, sent again under its id and replayed with the mark, and the chat's answered line says "withheld" in red, with the host's cause in its details. The `google_call` audit entry for such an answer, or for an allowing card answer whose request never left, records `withheld: true` with `choice` null and the cause as `reason`. A mark the host cannot save is logged and kept in memory until the host restarts.

An answered or closed Google read card in the chat is now a group named by its outcome and what was read ("Google read approval: allowed once, read thread"), not by the question it asked (#5588).
