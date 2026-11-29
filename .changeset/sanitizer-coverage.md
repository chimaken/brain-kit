---
"@schlessera/brain-ui-server": patch
---

Every response, row and log line that carries a safety cause now comes from the one sanitizer (#5100): the owner recovery response and an owed result's rewrite of an existing chat cause included. Error classes in a stored or logged cause are limited to known classes, so a backend's writable error `name` never reaches them. Every bound is measured in the serialized UTF-8 bytes the cause is stored or logged as, JSON escapes included, and each turn-teardown log line is bounded whole. A lost-obligation refusal is pinned by its class alone, found before any older history is trimmed, and kept through recovery when a durable latch exists. A refused backend report keeps its schema field names and the host's own fixed refusal texts.
