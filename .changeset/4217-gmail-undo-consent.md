---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-server": minor
---

The owner's Undo click is the consent for exactly that undo (#4217). When Google asks to confirm the undo's own write, with the same tool and arguments the undo sent, the host answers Allow once, once for that request; when Google asks to approve a precondition read of the undo's own targets (its messages or its draft, and a target's own thread while the policy hides labels), it answers Allow once, once each, while the undo reads its precondition. Anything else Google asks during the undo is declined. Nothing read this way reaches a model, and the undo's `google_call` audit event records each answer with `answeredBy` `undo`. Google's confirmation of a write now names the request's own arguments to the caller (`McpWriteConfirmation.arguments` in `@schlessera/brain-common/internal/google-mcp`). Migration 114 adds the undo's `undoing` and `undone` states to `google_inverses`, rebuilding the table with every row, index and key kept, so a database that already applied 111 upgrades.
