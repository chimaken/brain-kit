---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

`IconButton` takes an opt-in `reach`, as `Button` does: a reaching small button keeps its 28px paint under a coarse pointer and its target reaches 44px past it. A chat timeline step's safety mark uses it, so a step with a mark is no longer 16px taller than its neighbours and the mark no longer reserves 44px at the end of the row.
