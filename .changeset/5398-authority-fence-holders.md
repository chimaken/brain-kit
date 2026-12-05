---
"@schlessera/brain-ui-server": patch
---

Reference sources no longer keep an in-process authority fence for every source key ever fenced (#5398). Each key now counts what holds it: a lease, a managed GitHub acquisition, or a fence whose durable generation has not committed yet. The key is forgotten when the last of these releases. A request that captured a key before its fence is still refused. A released lease that is checked again later is refused by the durable generation it captured, and fence values are compared by order, so a key that is forgotten and fenced again is always newer than any earlier capture. If a release is missed, the only cost is a leaked entry; a fenced request is never let through.
