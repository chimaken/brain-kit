---
"@schlessera/brain-ui-react": patch
---

A failed End of a chat's Google read grant now reports its cause through the connection store's `reportError` on every press (#5424): `GOOGLE_READ_GRANT_END_REFUSED` when the host answered with an error status, `GOOGLE_READ_GRANT_END_UNREADABLE` when its answer could not be decoded, and `GOOGLE_READ_GRANT_END_UNREACHABLE`, whose words claim no cause, for any other failure. The grant still goes back to live with its End ready, from the default client or an api passed to the root (`BrainUiRootOptions.api`).
