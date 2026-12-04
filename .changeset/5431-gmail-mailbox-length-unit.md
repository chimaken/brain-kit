---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-sdk": patch
---

The Gmail draft tool now refuses a recipient over 512 UTF-16 code units, which a display name of emoji reaches before the 320-code-point limit, for its length, not as an address it cannot read (#5431). The comment on `GOOGLE_READ_APPROVAL_LIMITS` (`packages/ui-sdk/src/tool-contracts/google.ts`) now says the host cuts in UTF-16 code units and the schema checks Unicode code points.
