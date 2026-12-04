---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

Retain governed Gmail label-change and draft contracts, exact approval payloads, inverse storage and draft snapshots for the MCP port (#4213). The write engine, cards, remembered approvals and session allowances remain present. Every real-host and standalone Gmail write refuses with `transport_incompatible/writes_unavailable` before any card, decision, inverse, digest, journal effect or request until #4213 and #4214 provide MCP writes.

Standalone modify and draft-create grammar remains recognized; it does not dispatch writes. The future reversible port must restore per-message label inverses, draft preparation and standalone admission over MCP.
