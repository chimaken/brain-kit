# Repository cleanup archive — 2026-12-09

Historical measurement outputs, unreferenced review captures and eval run dumps
with no active test, script or CI consumer were copied unchanged from `main`
`801259f5d90fe8f2a13ca81484e013240da05639`:

- 35 files from `docs/process/evidence/` (retaining the 8 files read by `tests/test-wait-review-partition.test.ts`)
- 32 unreferenced PNGs from `docs/assets/durable-dialogue-3177/` (retaining the 4 linked from `docs/decisions/live-conversation.md`)
- 31 dated `results-*.json` run dumps from `evals/` (retaining `evals/3434-extraction-classifier/`, which production and experiment tests read)

Verify bytes with `sha256sum -c scripts/measurements/repo-cleanup-2026-12-09/SHA256SUMS`.
