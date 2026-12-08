---
"@schlessera/brain-ui-server": patch
---

Retain conservative unknown safety coverage when an unhooked turn receives empty or display-only search tool results (`Grep`, `Glob`, and `grep`), because display bytes cannot establish a supported complete empty search result (#4619). Ready structured hook collection continues to disable display fallback and keeps complete structured empty search results clean.
