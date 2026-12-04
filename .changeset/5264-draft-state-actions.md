---
"@schlessera/brain-ui-react": patch
---

The draft store keeps what it knows about drafts beside their content in its own state (#5264): the ids handed to chats, where a rotated or forgotten draft's late work goes, and which previews and send targets belong to whom. Naming a chat's draft (`idFor`) is now a read that changes nothing, so a selector can call it during render; a chat with no stored draft is handed an id derived from its session id until one is minted for it. A reset of the store to its initial state, as at sign-out, now clears these links too, and Send again no longer leaves the replaced request's target behind.

The draft client changes the stores only through their actions: new `abandonSend`, `showNewChat` and `hostHolds` on the draft store, `rekeyRequest` on the tracker store, `withdrawQueued`, `noteAttachmentCount` and `settleAnnouncement` on the chat store, `setAccountKey` on the connection store, and `setDictationFlow`, `setDiscovery` and `patchDictationSave` on the voice store replace direct `setState` calls from components, the follow-up placement and dictation. A change made while the client is handling another (adopting restored outgoing messages) is handled after it, so each restored message is taken in once, and a refresh reads up to four changed drafts at once instead of one at a time, applying them in the host's order.
