---
"@schlessera/brain-ui-react": patch
---

A GitHub card's on-demand part that fails to load now reports its cause through the connection store's `reportError`, with one code per kind, so a `not_found` and a `forbidden` that both draw as gone report `GITHUB_DETAIL_NOT_FOUND` and `GITHUB_DETAIL_FORBIDDEN` (#5457). Each kind reports once per part of an object in a chat until a page of that part loads, whatever case the repository is spelled in. An answer that arrives after its card is gone reports nothing, a report that throws changes nothing on the card, and what the card draws is unchanged.
