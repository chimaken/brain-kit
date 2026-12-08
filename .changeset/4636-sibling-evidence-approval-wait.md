---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

Account for eligible pending sibling safety evidence across the bounded host approval wait (#4636):

- `createCausalAdmissionSafety.pendingRecording` now observes eligible in-scope sibling taint reservations throughout the active wait rather than only at yield boundaries, and verifies settlement proof under a consistent read snapshot so a second sibling reserved during an active wait and settled last does not cause a false refusal when final policy permits dispatch.
- Claude `canUseTool` now awaits `pendingRecording` before checking a cached outward approval card, and Claude `canUseTool`, `fenced` PreToolUse hooks, and Pi `decidePiToolPermission` refresh their admission baseline to the settled post-wait snapshot when recording was already pending before the first wait.
- Independent non-awaited revisions, authority/policy/trust/scope changes, pending evidence at the unchanged deadline, and tainted recipients rejected by final policy continue to refuse.
