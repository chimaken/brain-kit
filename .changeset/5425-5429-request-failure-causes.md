---
"@schlessera/brain-ui-react": patch
---

A method of an api passed to the root (`BrainUiRootOptions.api`), other than `sessionRecovery`, that rejects with a reason which throws as it is examined now hands the caller that same reason, as long as the root's sign-in did not end or change while the call was out (#5425).

The Marked untrusted list, a file's untrusted mark, a managed worktree's private details and the draft indicator's Check again no longer treat an abort from the transport or the injected api, or a 401, as a sign-out while the root's sign-in is still active (#5429). They say "Couldn't load this list.", "Couldn't check the untrusted mark", "Couldn't load the details. Nothing was changed." or "Couldn't check. Try again." instead. Also:

- The draft indicator's Check again shows an error status as "Couldn't check. Try again." instead of "Couldn't reach the brain."
- When a mark or clear fails and the read that follows shows the change was not made, the dialog says "Couldn't make the change. Nothing has changed yet." instead of "Couldn't reach your brain. Nothing has changed yet.", which now stays for a change never sent because the device is offline.
- While the sign-in is active and the inbox is online, a managed worktree's private details whose read fails with a reason that throws as it is examined stop loading and say "Couldn't load the details. Nothing was changed."
