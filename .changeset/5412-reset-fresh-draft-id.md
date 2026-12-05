---
"@schlessera/brain-ui-react": patch
---

A sign-out's reset of the draft store now gives the new-chat view a new draft id, in the same update that gives chats a new seed (#5412). Before, the reset brought back the page's first new-chat id; when a new chat had been sent from that draft, the host held a tombstone for it, so the first save after the next sign-in was refused and the draft moved to another id. Nothing was lost, but one save was refused on every such sign-in.

A warm resume after the sign-in still gives an empty new-chat composer back its caret and focus, under the new id; a reload keeps matching the saved caret by draft id, as before.
