---
"@schlessera/brain-ui-react": patch
---

Validate trust-settings list collections (`rules`, `origins`, and `repositories`) and element shapes on read so malformed host payloads degrade cleanly to the "Trust settings unavailable" state without unmounting Settings or authorizing writes, and cover strict boolean capability normalization against truthy non-boolean values.
