---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

CONTRACT: Gmail write availability now refuses with `transport_incompatible/writes_unavailable` instead of `unavailable/writes_unavailable`, and the refusal records no `google_call` event, including when the retained engine has no factory for the operation. All five real-host and standalone write operations refuse before a card, decision, inverse, digest, journal effect or request until #4213 and #4214 port writes to MCP.

Retain the transport-neutral engine, ledger, mail cards, approvals, allowances and journal contracts, combine read and mail approvals under one strict `google` kind, and preserve the MCP read and PKCE command paths. This pre-1.0 refusal-code contract change ships in a minor.
