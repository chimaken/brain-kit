---
"@schlessera/brain": patch
---

`brain mcp` now closes its `brain.db` handle when the client disconnects. It used to stop only the compute driver and leave the writable handle open. The driver still stops first, and a repeated close is a no-op.
