---
"@schlessera/brain": patch
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

**A reconnect keeps a Google disconnect in force until it completes (#5571).** `brain google connect` now stores the new token, checks the home again and publishes the new connection marker before it removes a kept revocation and, last, the kept disconnect. A connect that fails at any of those steps, or is interrupted, leaves the host and `brain google` refusing `unavailable` / `disconnected` (or `revoked` for the old grant) instead of reopening the old grant, and the next connect completes it. A record connect cannot remove still refuses `revocation_record` or `disconnect_record`, but the new token was stored by then, and the message now says so.

A disconnect whose record could not be kept in the Google home (`intent: "failed"`) now answers `partial`, on the host and in `brain google disconnect`, which exits `1`. The token session's forget now also covers the moment between a load or refresh answering and the access operation resuming: an operation a forget overtook there starts no refresh, reads nothing more and hands out no token, and a rejected token's forced refresh gets no answer.
