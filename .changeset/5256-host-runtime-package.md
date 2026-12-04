---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
---

**Breaking (#5256, maintainer Re-ruling 7 and the option A ruling on #5256):** the Linux worker sandbox and launcher, the maintenance worker, the egress proxy, the provider and inference relays and the root-owned native Btrfs storage service move out of `@schlessera/brain-ui-sdk` into the new lockstep package `@schlessera/brain-host-runtime`. Their behaviour is unchanged.

- **`handleRequestImageMask` and `ImageMaskHandlerOptions`** leave `@schlessera/brain-ui-sdk/server`; import them from `@schlessera/brain-host-runtime`.
- **The `brain-native-store` bin** now ships in `@schlessera/brain-host-runtime`; a host install that runs the storage service must install that package instead of `@schlessera/brain-ui-sdk`.
- The runtime's first-party names move from `@schlessera/brain-ui-sdk/internal` to `@schlessera/brain-host-runtime/internal` (no compatibility promise). The type declarations the SDK's own `@internal` and `@experimental` fields name stay in the SDK and are re-exported by the host runtime.
- The hosted server and both backends depend on the new package; the `brain` CLI and core do not.
