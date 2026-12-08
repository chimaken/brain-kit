---
"@schlessera/brain-backend-pi": patch
---

Re-qualify `@earendil-works/pi-coding-agent` 1.8.0 internals: cover `settleCredentialWrites` and all public `ModelRuntime` methods in `createWebModelScope`, settle in-flight OAuth credential writes during host-relay and auth cleanup, and verify symlink locking, extension cache invalidation, `CacheWarmer` pinning, and offline OpenRouter catalog isolation.
