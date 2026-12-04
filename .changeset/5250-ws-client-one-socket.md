---
"@schlessera/brain-ui-sdk": patch
---

The browser client keeps one live socket and never loses a reply's turn to a failed send (#5250). `connect()` now cancels a pending reconnect and closes any earlier socket, so a retry scheduled before it can no longer open a second connection beside the new one. `send()` returns `false` instead of throwing when the socket refuses the frame, and the request it answers keeps its turn id for the retry. A liveness probe the socket cannot take replaces the socket at once instead of waiting five seconds for a reply that cannot come.
