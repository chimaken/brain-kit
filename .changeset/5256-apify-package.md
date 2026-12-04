---
"@schlessera/brain-apify": minor
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

The Apify control plane moves out of `@schlessera/brain-common` into the new internal lockstep package `@schlessera/brain-apify` (#5256, maintainer Re-ruling 7). `@schlessera/brain-common/internal/apify` is now `@schlessera/brain-apify/internal`, and `@schlessera/brain-common/internal/apify-operations` is now `@schlessera/brain-apify/internal/catalog`; both were `/internal` entry points with no compatibility promise. Core, the SDK and the UI server depend on the new package. Apify behaviour, the `brain apify` CLI, the `brain_apify_*` tools and the SDK's re-exported tool contracts are unchanged.
