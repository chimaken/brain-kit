---
"@schlessera/brain-ui-server": minor
---

Activity keeps no host Google tool's input or output, and deletes a Google tool span once it started more than 30 days ago (#5125). A Google tool call's `tool_input` event now holds `{ withheld: "google", operation, bytes }` (the catalog operation its input names, or null, and the serialized input's size in UTF-8 bytes) and its `tool_output` event, a failed call's included, `{ withheld: "google", bytes }`. A failed Google call's span records a fixed reason instead of the output, and a run's rollup never takes its failure reason from a Google tool span. The hourly Activity prune deletes a Google tool span and its events once the span started more than 30 days ago (up to 1,000 spans a pass), whatever the detail retention and the digest floor; the rest of the run keeps its own retention. A tool is a Google tool when its name, as either backend gives it, is in the catalog's `GOOGLE_TOOL_NAMES`, so tools added to the catalog are covered too.
