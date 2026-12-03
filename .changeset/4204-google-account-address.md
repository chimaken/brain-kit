---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
---

The governance policy's `google.account` names the connected account by one plain address (#4204), now that the account's identity comes from its token rather than a gog alias. `brain policy check` reports `auto`, an alias, `self`, `*@domain`, a display name, a list or an unparseable value at `google.account`, and the internal `@schlessera/brain-common/internal/google-operations` entry exports `isGoogleAccountAddress` in place of `GOOGLE_ACCOUNT_ALIAS_PATTERN`.
