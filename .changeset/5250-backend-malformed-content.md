---
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-backend-claude": patch
---

A pi follow-up the session refuses now fails its turn with the refusal's message instead of crashing the worker with an unhandled rejection (#5250). A transcript entry whose message content is not an array, or holds something other than objects, no longer throws while pi receipts are anchored and saved or while a Claude conversation's history is replayed: such entries name no tool call and their stray blocks are skipped, and every well-formed transcript replays exactly as before.
