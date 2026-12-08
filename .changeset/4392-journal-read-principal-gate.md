---
"@schlessera/brain-ui-server": patch
---

Per-turn journal read routes (`GET /api/sessions/:sessionId/turns/:turnId/journal`, `GET .../journal/:sequence/preview`, and `GET .../journal/:sequence/:side`) now enforce Option B per-turn principal authorization on the host (#4392). The owner, ambient, and the delegated principal that ran the turn may read its journal details and retained versions; every other principal — including a delegated principal on an unattributed legacy turn or unknown turn — is refused with HTTP 403 and `Cache-Control: private, no-store` before any journal detail or version lookup. Turns record their executing `principal_id` in `turn_journal_turns` (`106_turn_journal_principal.journal.sql`).
