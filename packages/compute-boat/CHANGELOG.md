# @schlessera/brain-compute-boat

## 0.45.1

## 0.45.0

### Minor Changes

- 4549834: Ship Boat as the first external compute provider (#3106). The new `@schlessera/brain-compute-boat` package implements the `ComputeProvider` seam over Boat's public API with plain `fetch`, no vendor SDK and no install script, and passes both shared conformance suites against a fake transport. Core declares it as an optional peer and loads it only when a `compute.providers` instance names `provider: "boat"`; without it installed the instance is `provider_unavailable` with the install it needs. A `boat` instance reads `BRAIN_COMPUTE_BOAT_API_KEY` unless it names `apiKeyEnv`, accepts the options `machine`, `from`, `environment` and `org`, creates credential-free (`noEnv`) sandboxes unless an environment is named, treats readiness apart from setup, never represents a stop as a pause, reports retention of at most 14 days and takes actual cost from Boat's usage report, unknown otherwise.

### Patch Changes

- 82b4117: Provider and scrape HTTP answers are read within a deadline and a byte bound (#5252).

  - **`@schlessera/brain-common`** gains the internal entry `./internal/bounded-http`: scrape's bounded body reader, moved here unchanged, and `fetchBounded`, which sends one request and reads its body under one deadline over headers and body and one byte cap, cancelling a late or oversized answer.
  - **`@schlessera/brain-scrape`** reads bodies through that shared reader. No behaviour change.
  - **`@schlessera/brain-module-images`**: OpenAI and Gemini calls, error answers included, are read within ten minutes and 512 MiB. Before, a provider that stalled mid-answer held the call forever and an answer of any size was buffered whole. A stalled answer now fails with `response not complete within 600000 ms` (retryable); an oversized one with `response body exceeds 536870912 bytes`.
  - **`@schlessera/brain-compute-boat`**: a successful JSON answer is read up to 16 MiB; past it the read fails and its effect is unknown, where before it was buffered whole. A body that stalls is cancelled when the call's signal fires, even through a transport that does not tie the body to it.

- 65bb1e4: Apply mechanical formatting to workspace source files.
