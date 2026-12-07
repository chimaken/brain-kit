---
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

A chat's Gmail allowances and its Google read grants revoke and end one at a time, as remembered approvals already do: `GoogleAllowanceList`'s `onRevoke` and `GoogleReadGrantList`'s `onEnd` return a promise, a click followed by Enter sends one request, and every Revoke or End holds, still focusable and with its name unchanged, until that promise settles or while the host says one runs (`busy`, or a grant marked `ending`, which now reads Ending…). Each of the three lists says Revoking… or Ending… in its one status region while a request runs, before a failed read or a failed check when both apply, so neither is lost. The chat passes each revoke's and each end's own promise.
