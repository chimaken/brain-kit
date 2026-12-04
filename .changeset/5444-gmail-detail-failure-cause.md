---
"@schlessera/brain-ui-react": patch
---

A Gmail card whose "Show the rest" load fails now reports why through the connection store's `reportError` (#5444): the host's typed error as `GMAIL_DETAIL_<CODE>` with the host's own words, and a failure with no typed answer as `GMAIL_DETAIL_UNREACHABLE`, `GMAIL_DETAIL_UNREADABLE` or `GMAIL_DETAIL_REFUSED`, each reported once per message until a load of that message succeeds. What a failed load draws is unchanged, a report that throws changes nothing it draws, and no report carries the message's id or text. A card given a new root while the rest is loading cancels that request and offers the rest again.
