---
"@schlessera/brain-ui-server": patch
---

`server_hello.capabilities.sessionSafetyFutureRules` now reflects whether the host can both prepare a protected Settings rule and enforce origin/recipient rules (#4436). Hosts where Settings preparation is unavailable (such as non-Linux hosts) or runtime origin enforcement is disabled advertise `sessionSafetyFutureRules: false`, so the UI offers only single-input review while legacy `safetyCapabilities` fields and individual review remain unchanged. Combined future-rule preparation now checks availability and completes Settings preparation validation before creating a single-verdict request, leaving no unbound prepared row in `safety_review_requests` on refusal.
