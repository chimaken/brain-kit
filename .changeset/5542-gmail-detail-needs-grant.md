---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

The rest of a cut Gmail message no longer says "Gmail didn't answer" when the display route refuses for want of the chat's session grant (#5542). `GmailDetailState` gains `"needs-grant"`: the detail section says the rest of the message shows once this chat holds a session grant for reading emails, given by "Allow for this session" on a Google read card for an email in the chat, and keeps Try again. ui-react draws the route's 403 `approval_denied` with reason `no_session_grant` as that state; every other `approval_denied`, and every other failure, keeps its state.
