---
"@schlessera/brain-ui-server": minor
---

**A chat that holds Google data keeps no runtime failure text in Activity, and no subagent output in its roadblocks (#5537); an unreadable Google mark records its cause (#5537, #5553).** In a chat that holds Google data, a run whose runtime reported a failure keeps the fixed reason "The runtime reported an error. Activity keeps no runtime error text in a chat that holds Google data." on its root span and in its rollup, and its `auth_failure` event keeps only its `errorClass`; a reason the host gives itself is kept as it is. A failed subagent call there reaches the roadblock classifier only as its fixed reason, so it still counts, as a `tool_error` with the detail `error`. When the host marks a chat during a turn, that turn's Activity withholds model text from the mark on, even when no Google tool frame names the call that caused it.

A mark that cannot be read still restricts the chat as before: the turn's Activity keeps no model text, or a Google disconnect's deletion of the chat is refused. It now also records the governance event `google_mark_unreadable` (`read`, `sessionId`, `errorClass`, `message`), which `GOVERNANCE_EVENT_SCHEMAS` gains. A disconnect's deletion no longer reads an unreadable mark as an absent one.
