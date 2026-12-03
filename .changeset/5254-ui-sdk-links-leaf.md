---
"@schlessera/brain-ui-sdk": patch
---

`@schlessera/brain-ui-sdk` no longer depends on `@schlessera/brain-ui-kit` (#5254). The `show_block` handler imports `classifyLink` and `refusalSentence` from their leaf, `@schlessera/brain-render-template/links`, which `@schlessera/brain-ui-kit/links` keeps re-exporting unchanged. Installing the SDK no longer pulls in the design kit, and the workspace graph between the two packages has no cycle. Link classification and refusal copy are unchanged.
