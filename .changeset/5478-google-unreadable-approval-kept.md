---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": patch
---

A Google approval request whose input the client reads as neither a Gmail read nor a Gmail write, for example from a host of a later release, now reaches the chat instead of being dropped at the socket. `BrainUiClient` takes a new `onUnreadableGoogleApproval` option: with it, the client keeps only the request's id, tool name, raw input, session, turn and revision (`UnreadableGoogleApproval`), and remembers the turn so the denial echoes it. Without it, the frame is dropped and reported as before. The chat shows the request as a card with its raw input and only Don't allow, which sends one denial that the host accepts.
