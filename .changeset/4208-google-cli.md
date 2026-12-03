---
"@schlessera/brain": minor
---

Adds the `brain google` command envelopes and local `status` reporting for policy and Google home placement, plus `brain doctor`'s `google-home` check. `connect` and standalone Gmail reads return `unavailable` / `connect_unavailable` until #4208 implements OAuth PKCE connect and the standalone token store. Status makes no binary, connection or scope claims. The home is `BRAIN_UI_GOOGLE_HOME` when set, otherwise `BRAIN_GOOGLE_HOME`, otherwise `$XDG_DATA_HOME/brain/google` or `~/.local/share/brain/google`. No gog binary or keyring is used.
