---
"@schlessera/brain": patch
"@schlessera/brain-apify": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-common": patch
"@schlessera/brain-compute-boat": patch
"@schlessera/brain-geo": patch
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-module-diagrams": patch
"@schlessera/brain-module-finance": patch
"@schlessera/brain-module-images": patch
"@schlessera/brain-module-jobs": patch
"@schlessera/brain-module-speaking": patch
"@schlessera/brain-module-travel": patch
"@schlessera/brain-module-video": patch
"@schlessera/brain-render-puppeteer": patch
"@schlessera/brain-render-template": patch
"@schlessera/brain-scrape": patch
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": patch
---

Clean up internal package exports, React ref/effect patterns, and workspace manifest metadata without changing any public API surface or runtime contract:

- Remove unused internal exports and dead declarations across all 22 workspace packages and enroll every package in the unused-exports gate.
- Resolve all grandfathered `react/refs` and `react/set-state-in-effect` diagnostics in `@schlessera/brain-ui-kit` and `@schlessera/brain-ui-react` (burning the React ratchet baseline to zero and enabling both rules in `.oxlintrc.json`) while keeping public component signatures unchanged.
- Normalize package manifests (`keywords`, `engines`) and align drifted `@types/bun`, `@modelcontextprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `@types/react`, and `micromark-util-decode-string` dependency ranges.
