---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

Retain governed Gmail label-change and draft contracts, exact approval payloads, inverse storage and draft snapshots, which the MCP writes (#4213) run on. The write engine, cards, remembered approvals and session allowances remain present. A Gmail write on a host without Google write state refuses with `transport_incompatible/writes_unavailable` before any card, decision, inverse, digest, journal effect or request.

Standalone modify and draft-create grammar remains recognized; they run card-less where the policy allows (#4213), with per-message label inverses, draft preparation and standalone admission over MCP.
