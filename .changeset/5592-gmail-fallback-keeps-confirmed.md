---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

A Gmail write's fallback record keeps every change Google confirmed, and one unreadable record blocks no other write (#5592). When a modify's last per-message record and then its confirmation both failed, the `unknown` record the write fell back to dropped that last message's undo and listed it as unknown; on the host and in `brain google` it now keeps the undo of every message Google confirmed changed. Host start and the next `brain google` write settle an interrupted write whose record is unreadable `unknown`, with its record kept exactly as stored, name its id once in the host log or on stderr, and go on: the other interrupted writes are settled, Google writes become ready, and the `brain google` write runs. A host write whose confirmation committed before its reply was lost reads its record back and answers the success it is, a draft keeping its fingerprint, instead of saying its undo record could not be kept.
