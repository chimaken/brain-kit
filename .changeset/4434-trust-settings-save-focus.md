---
"@schlessera/brain-ui-react": patch
---

Restore keyboard focus after a proved trust-settings save reload to the returning Add or Edit control when it exists, rather than moving focus prematurely to the trust heading while the policy list is cleared (#4434). Removals and failed reloads still move focus to the trust heading, and focus moved deliberately away while the save or reload is pending is never stolen.
