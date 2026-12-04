---
"@schlessera/brain-scrape": patch
---

`ScrapeClient.getJson`, `getPage` and `getText` keep the request's `timeoutMs` deadline running while they read the body (#1817). A server that sends headers and then stalls the body, on a 2xx or on a non-2xx whose body becomes the error's diagnostic, no longer holds the call (and a sequential adapter run) indefinitely: the body is cancelled, its connection closed, and the call rejects with `response body not read within N ms`, without a retry. `get` still returns its `Response` with an unread body that has no deadline.
