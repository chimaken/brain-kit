---
"@schlessera/brain-backend-pi": patch
---

A pi turn whose Anthropic login comes only from a configured header (`ANTHROPIC_AUTH_TOKEN`), with no stored login, now gives the worker a login-shaped placeholder, so the worker's pi builds the login's request (its OAuth headers and betas) for the login the host relay sends, instead of an API key's request. A stored login and an API key keep their placeholders.
