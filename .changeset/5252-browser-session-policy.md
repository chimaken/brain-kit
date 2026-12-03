---
"@schlessera/brain-scrape": minor
---

`BrowserSession` gains an address policy and a draining `close()` (#5252).

- `BrowserSessionOptions.addressPolicy` (`"any" | "public-only"`, default `"any"`) and `lookup`. With `"public-only"`, every HTTP(S) request a page makes, navigations and subresources alike, is checked against the HTTP client's address rules, and other schemes except `data:`, `blob:` and `about:` are refused. A refused main-frame navigation rejects `load` with `NonPublicAddressError`; any other refused request is blocked and the page carries on. A supplied `robots` cache must carry the same policy. `runAdapters` gives the browser it builds its client's policy. Chrome resolves names itself, so the check cannot pin the approved address.
- `close()` lets loads already running finish, each within its page budget, before it closes or disconnects the browser. Before, it closed the browser under them. Queued and new loads are still refused at once.
