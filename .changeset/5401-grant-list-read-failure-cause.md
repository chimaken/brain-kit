---
"@schlessera/brain-ui-react": patch
---

A failed read of a chat's Google read grant list now reports its cause through the connection store's `reportError` (#5401): `GOOGLE_READ_GRANTS_REFUSED` when the host answered with an error status, `GOOGLE_READ_GRANTS_UNREADABLE` when its answer could not be read or was not a list Brain can trust, and `GOOGLE_READ_GRANTS_UNREACHABLE`, whose words claim no cause, for no answer or a failure Brain cannot place. Each kind is reported once per chat until a read for that chat succeeds, from Brain's own client or an api passed to the root (`BrainUiRootOptions.api`), and the list still draws exactly as before.
