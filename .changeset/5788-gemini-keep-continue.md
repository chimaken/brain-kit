---
"@schlessera/brain-module-images": minor
---

Gemini requests now send `store: false`, so Google keeps nothing by default; until now every `brain image` call on Gemini was stored, images included, for up to 55 days (#5788). `--keep` stores one answer and reports its `interactionId` in `--json` (`null` otherwise) and on the output line, and `--continue <id>` edits from a kept answer without sending the image again. Both route to Gemini only and are refused with `--format svg`, which is single-turn.
