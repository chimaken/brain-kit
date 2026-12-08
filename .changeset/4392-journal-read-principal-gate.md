---
"@schlessera/brain-ui-server": minor
---

**Breaking:** Per-turn journal read routes (`GET /api/sessions/:sessionId/turns/:turnId/journal`, `GET .../journal/:sequence/preview`, and `GET .../journal/:sequence/:side`) now enforce Option B per-turn principal authorization on the host (#4392). Previously permitted non-owning delegated and system principals — including a delegated principal requesting an unattributed legacy turn or unknown turn — are now refused with HTTP 403 and `Cache-Control: private, no-store` before any journal detail or version lookup. The human owner, ambient caller, and the delegated principal that ran the turn retain read access.

**Additive:** `TurnJournal` (`createTurnJournal`) accepts optional `principalId?: string | null` on `begin` and `reserveRevert`, exposes `turnPrincipal(sessionId, turnId): string | null`, and persists `principal_id` on `turn_journal_turns` (`106_turn_journal_principal.journal.sql`).
