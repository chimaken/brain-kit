---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-sdk": patch
---

Index update receipts, index warnings and application index errors no longer carry CLI or exception text. One sanitizer builds each from structured facts: the failed check, the exit code, raw output byte lengths, at most one allowlisted error code (any other code reads `unknown`), and the error's type and failure class. `index_capacity` comes only from a capacity code, or from the `worker_state_busy` or `worker_state_exceeded` class, never from text.

A published `brain.db` must now open the way the host reads it: a supported `schema_version` in `index_metadata`, and one `documents` row read that no index can answer. A truncated, foreign or corrupt file is a miss, and a lock held by another connection is waited out briefly. An application batch succeeds only when its worker exits 0 within its deadline, answers `ok` and publishes a readable index. The success envelope must carry every documented counter as a number. The owner's own index request still returns a failed run's whole stderr.

Maintenance worker results report the raw byte count of each output stream.
