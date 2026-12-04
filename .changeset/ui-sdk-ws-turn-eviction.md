---
"@schlessera/brain-ui-sdk": patch
---

Release `BrainUiClient` tracked-request entries on explicit-`turnId` replies and host-closed requests (`tool_resolution`, `tool_result`, non-pending `ask_answer_receipt`), and refuse to send turnless replies on `PROTOCOL_REV_CLIENT_ECHO` connections when a request's turn is unknown instead of letting the host silently discard them (#5391).
