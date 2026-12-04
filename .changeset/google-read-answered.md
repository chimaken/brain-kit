---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

Add `GoogleReadAnsweredLine` and `GoogleReadGrantList`, the Google read card's
quieter siblings: a line for a mail read the host answered without a card (or
for a run of reads that name one call), opening to Google's dialog rendered
inert, and the chat's read grants with their times and counts, unconfirmed
when the host could not be asked. The transcript draws each answered read as
its own line, once, at the end of its turn, lists the chat's grants beside its
network grants, reads that list again whenever it may have changed, and ends a
grant from its line or its row with one call per press.
