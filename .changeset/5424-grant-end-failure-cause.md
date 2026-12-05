---
"@schlessera/brain-ui-react": patch
---

A failed End of a chat's Google read grant now reports its cause through the connection store's `reportError` on every press (#5424): `GOOGLE_READ_GRANT_END_REFUSED` when the request was answered with an error status, which a proxy's error page can be too, `GOOGLE_READ_GRANT_END_UNREADABLE` when its answer could not be decoded, and `GOOGLE_READ_GRANT_END_UNREACHABLE`, whose words claim no cause, for any other failure. As before, an End refused with a 4xx status only clears the grant's ending mark, so a grant the list still holds as live can be ended again; this holds for the default client and for an api passed to the root (`BrainUiRootOptions.api`). A refused list read's words, `GOOGLE_READ_GRANTS_REFUSED`, no longer say the host sent the error either (#5440).
