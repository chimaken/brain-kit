---
"@schlessera/brain": patch
---

`brain google connect --remote --auth-url` now finishes a connect from a redirected URL pasted with shell escapes (#5512). zsh's paste helpers put a backslash before `?`, `=` and `&`, and inside single quotes those backslashes reached the CLI, which refused the URL as `redirect_invalid` and spent the attempt. Every backslash is now removed before the URL is parsed; a real redirect holds none, and the origin, path, state and code checks are unchanged.
