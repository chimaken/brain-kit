---
"@schlessera/brain": patch
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

**Google stays closed until a reconnect completes, whatever the home keeps (#5594).** From the moment `brain google connect` starts replacing the token until it publishes the new connection marker, the host, a restarted host and `brain google` use no grant: status reports `connect_incomplete` (unless another reason already closes Google) and every call refuses `unavailable` / `connect_incomplete` before any request. Before, with only an earlier revocation kept and no disconnect, a connect whose marker could not be published let the new grant through. The next connect completes it. A home that fails its check after the token is stored now says the new token was stored, as the kept records' refusals do.

A token file read that disconnect forgets while it decrypts now answers nothing (`token_changed`) and neither looks at the file again nor opens and decrypts it once more.
