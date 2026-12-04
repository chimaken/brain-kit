---
"@schlessera/brain-common": patch
"@schlessera/brain-scrape": patch
"@schlessera/brain-module-images": patch
"@schlessera/brain-compute-boat": patch
---

Provider and scrape HTTP answers are read within a deadline and a byte bound (#5252).

- **`@schlessera/brain-common`** gains the internal entry `./internal/bounded-http`: scrape's bounded body reader, moved here unchanged, and `fetchBounded`, which sends one request and reads its body under one deadline over headers and body and one byte cap, cancelling a late or oversized answer.
- **`@schlessera/brain-scrape`** reads bodies through that shared reader. No behaviour change.
- **`@schlessera/brain-module-images`**: OpenAI and Gemini calls, error answers included, are read within ten minutes and 512 MiB. Before, a provider that stalled mid-answer held the call forever and an answer of any size was buffered whole. A stalled answer now fails with `response not complete within 600000 ms` (retryable); an oversized one with `response body exceeds 536870912 bytes`.
- **`@schlessera/brain-compute-boat`**: a successful JSON answer is read up to 16 MiB; past it the read fails and its effect is unknown, where before it was buffered whole. A body that stalls is cancelled when the call's signal fires, even through a transport that does not tie the body to it.
