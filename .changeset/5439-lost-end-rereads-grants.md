---
"@schlessera/brain-ui-react": patch
---

An End of a chat's Google read grant whose answer could not be read or never arrived now reads the grant list again once, and until a read succeeds the list shows as unconfirmed and offers no End; that read then shows the grant ended when the host no longer lists it, or live with its End ready when it does (#5439). An End refused with a 4xx status still reads nothing, and a failed reread is reported as the list's own failure, for the default client and for an api passed to the root (`BrainUiRootOptions.api`).
