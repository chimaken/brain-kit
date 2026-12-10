---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
---

The Google training recipient's billing class is the credential each request actually sends (#5573). The Claude and pi relays classify the credential their requests carry after configured header precedence, from each credential resolution: a stored login that a configured authorization header replaces with a key is `api`, and a login sent only as a header (pi's `ANTHROPIC_AUTH_TOKEN`, a Claude profile's `authTokenEnv`) is `subscription`. A credential that would send a login and a key together has no class: its turn runs, and its Google calls are refused. Pi's primary and web-model relays refuse a request whose credential changed shape or class during the turn, such as a login replaced by a stored key or removed to expose an environment key. The Gmail tools host checks a call's training admission inside the transport before each Google request leaves, after its token loaded, so a recipient change before a request sends that request nothing (the transport gains an internal `admitRequest` hook), and again after every await on the way to the model, the audit line included; a result withheld after its audit line was written records that line's correction, `withheld`, under the same call id. A confirmation written while its recipient changed is removed, or the refusal says it was recorded for the recipient the warning named. A training warning already delivered is again an approval like any other across a disconnect: it stays pending, is redelivered on reconnect and expires with the turn, instead of being withdrawn when the owner's last client leaves.
