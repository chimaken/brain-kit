---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

The Google note rule checks the write that will actually happen and shows it to the owner (#5126 review). Every text a brain write persists is checked, joined as one write: the path, the body, and every frontmatter field (title, type, summary, tags, deadline, next review and any other). On Claude, a permission answer or rewrite hook that replaces a call's input is checked again before the call is allowed, and `MultiEdit` is in the mutating hook's matcher; the owner's consent binds to the exact input the card showed. List syntax (numbered, lettered, roman, nested, bracketed and task markers) and every HTML character reference (named, decimal and hex, closed or not, doubly encoded) normalise away before words are compared. A chat marked as holding Google data whose record is missing or damaged, or that held Google results before the record began (migration 110 marks these), has unknown coverage: every write of 40 or more words there asks the owner on the card, now with `check: "unverified"`, and the cause is recorded and logged once. A result's record is committed only once nothing can withhold it, and one the disconnect fence takes takes back exactly its own rows. Gmail metadata refuses only as a field, never in prose that names it. The note card (`GoogleNoteBody`) gains `check`, a bounded plain-text `preview` of the write and `omitted`; `GoogleNoteBodyCard` shows it in a scrolling, keyboard-reachable region in the transcript, a step's drill-in and the Actions pane. `BackendBridge.applyBrain` takes the originating tool call's id as an optional second argument, so a card raised on the application route names that call. `@schlessera/brain-ui-sdk/internal` adds `decodeCharacterReferences`.
