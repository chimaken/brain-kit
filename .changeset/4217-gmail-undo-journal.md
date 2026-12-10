---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
---

The turn journal offers Undo for a reversible Gmail write (#4217). For a journal with Google rows, ui-react reads the chat's recorded inverses and joins each to its row by `callId`, on the reversible calls and on the Google outward receipts (an update of a draft Brain did not create is irreversible on its card, yet keeps the draft's earlier text, and its receipt now offers Undo beside a sentence saying so). Undo shows only while the host lists it as available; a refusal shows the host's words under its row; the listing is read again after every undo; the Gmail changes whose outcome is unknown are listed with their count. One undo runs at a time across both lists. ui-kit adds `GoogleUndoControl`, `GoogleUndoScope` (one request hold and one status region for every Undo inside it), `GoogleOutwardReceipt` and `GOOGLE_OUTWARD_UNDO_NOTE`. ui-sdk's protocol adds the routes' shapes (`GoogleUndoListing`, `GoogleUndoEntry`, `GoogleUndoUnknownChange`, `GoogleUndoResult`, `GoogleUndoReason`), and ui-react's `BrainApi` adds `listGoogleInverses` and `undoGoogleInverse`.
