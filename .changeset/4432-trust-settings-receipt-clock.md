---
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-server": minor
---

Add host-clock `review.expired` to `/api/trust-settings/*` operation responses (`TrustOperation["review"]["expired"]`) and stop trusting browser `Date.now()` to classify trust-settings reviews as expired (#4432). A dispatched save now stays uncertain when the browser clock is ahead of the host or when an older host omits `review.expired`, until host evidence proves expiry or publication. Readable owner downgrades (`mutationAllowed !== true`) during `committing`, `uncertain`, or `receipt-lost` now drop private review bytes while preserving the receipt request ID so "Check save receipt" becomes available again when owner authority returns without replaying the save.
