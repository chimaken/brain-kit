---
"@schlessera/brain-ui-react": patch
---

A malformed row in a chat's Google read grant list no longer takes down the chat page (#5394). Before, a row with a missing or unreadable time replaced the chat with "Chat stopped working", and Try again failed the same way; a row whose operation Brain does not know was shown live with no title; and a `null` row left the previous list shown as current. Now the client checks every row the host lists (a string id, an operation Brain knows, times a date can hold, whole non-negative counts). An answer with any row that fails counts as a failed read: the grants last listed stay on screen as unconfirmed, with no End, until a read succeeds again.
