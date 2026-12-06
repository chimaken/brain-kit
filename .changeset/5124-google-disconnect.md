---
"@schlessera/brain": minor
"@schlessera/brain-common": minor
"@schlessera/brain-ui-server": minor
---

**Google disconnect and definite revocation (#5124, additive).** `brain google disconnect [--yes]` revokes the stored grant at Google's OAuth revocation endpoint, then deletes the token file and every other Google file in the standalone home, even when Google cannot be reached; the answer says `revocation_failed` and names the page where the access is removed by hand. It asks on the controlling terminal unless `--yes` is given, refuses without a terminal (`confirmation_required`), and refuses a host home (`host_home`). Its `--json` data is `{ status, account, home, revocation, token, removed, failed, unreachable }`, and it exits 1 unless `status` is `complete`.

The host gains the owner's server action: `GET /api/google/disconnect` previews the credential's state, every chat marked as holding Google data, the stores it purges and what it cannot reach; `POST /api/google/disconnect` with `{ reviewed, keep }` revokes the grant, removes the home's Google files, empties the read grants, answered reads, named items, item gaps and `google_call` audit events, and deletes every marked chat the owner does not keep through the chat-deletion lifecycle. A kept chat is never rewritten and the answer says it still holds Google data. Each chat is marked, content-free, before its first Google result of either view reaches the turn (migration `108_google_chat_markers.sql`, which also marks the chats that received a Google result before it); a result whose chat cannot be marked is withheld (`recording_unavailable` / `chat_not_marked`), and chat deletion removes the mark.

When Google refuses the stored grant's refresh as revoked, the restriction is now kept beside the token file (`revocation.json`, a digest of the grant), so it survives a restart: no Google call runs with that grant until the owner disconnects or connects again, which clears it. `brain google status` and, for the Google owner, `GET /api/status` (`google`) report the cause as `revocation: { cause, at, kept }`. Connect removes the record, and refuses before storing anything when it cannot.
