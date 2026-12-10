# @schlessera/brain-apify

## 0.45.1

### Patch Changes

- @schlessera/brain-common@0.45.1

## 0.45.0

### Minor Changes

- ad56343: The Apify control plane moves out of `@schlessera/brain-common` into the new internal lockstep package `@schlessera/brain-apify` (#5256, maintainer Re-ruling 7). `@schlessera/brain-common/internal/apify` is now `@schlessera/brain-apify/internal`, and `@schlessera/brain-common/internal/apify-operations` is now `@schlessera/brain-apify/internal/catalog`; both were `/internal` entry points with no compatibility promise. Core, the SDK and the UI server depend on the new package. Apify behaviour, the `brain apify` CLI, the `brain_apify_*` tools and the SDK's re-exported tool contracts are unchanged.

### Patch Changes

- 65bb1e4: Apply mechanical formatting to workspace source files.
- Updated dependencies [86003b2]
- Updated dependencies [ee55de1]
- Updated dependencies [141c243]
- Updated dependencies [8688349]
- Updated dependencies [8f56a3e]
- Updated dependencies [c5b1e88]
- Updated dependencies [b26ba78]
- Updated dependencies [82b4117]
- Updated dependencies [ad56343]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [4e6a2d8]
- Updated dependencies [d6da8bf]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [c2b42d7]
- Updated dependencies [a3395c4]
- Updated dependencies [e40cd41]
- Updated dependencies [70970e4]
  - @schlessera/brain-common@0.45.0
