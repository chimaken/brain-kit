---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain": minor
---

Retain the Gmail send approval contract, exact message previews, card-only draft deletion and trash, account-scoped digest replay ledger, draft locks and truthful cleanup receipts for the MCP port (#4214). The engine and cards are present, but every real-host and standalone Gmail write refuses with `transport_incompatible/writes_unavailable` until #4213 and #4214 port writes to MCP. No card, decision, inverse, digest, journal effect or Google request is produced by that refusal.

The send port must bind the approved explicit `send_message` fields, keep uncertain sends reserved, and report incomplete draft cleanup after a confirmed send. The retired raw-byte transport is not available.
