---
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-backend-pi": patch
---

Stop the inference relay from scrubbing non-secret pi headers out of model output. A literal `models.json` header under a name that is not credential-like (for example `x-title: pi`) now passes through in model text, tool-call JSON and response headers. The key, credential-named headers and environment-fed headers are still scrubbed, and the headers sent upstream are unchanged.
