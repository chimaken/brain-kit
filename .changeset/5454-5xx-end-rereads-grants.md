---
"@schlessera/brain-ui-react": patch
---

An End of a chat's Google read grant answered with an error status that is not a 4xx, such as a proxy's 502 or 504 or the host's own 503, now reads the grant list again once, as an End whose answer was lost does (#5454): until that read answers, the list shows as unconfirmed and offers no End, and the read then shows the grant ended when the host no longer lists it, or live with its End ready when it does. Such an End still reports `GOOGLE_READ_GRANT_END_REFUSED`, and an End turned away with a 4xx still reads nothing, for the default client and for an api passed to the root (`BrainUiRootOptions.api`).
