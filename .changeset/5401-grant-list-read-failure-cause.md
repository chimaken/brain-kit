---
"@schlessera/brain-ui-react": patch
---

A failed read of a chat's Google read grant list now reports its cause through the connection store's `reportError` (#5401): `GOOGLE_READ_GRANTS_REFUSED` when the host answered with an error status, `GOOGLE_READ_GRANTS_UNREADABLE` when its answer could not be read or was not a list Brain can trust, and `GOOGLE_READ_GRANTS_UNREACHABLE` for no answer or a failure Brain cannot place. Each is reported once per chat until a read for that chat succeeds, from Brain's own client or an api passed to the root (`BrainUiRootOptions.api`), and the list still draws exactly as before. A read the sign-in ended (a 401, or a read the root cancels once the sign-in lapses or the account changes) reports nothing: the sign-in prompt is its record.
