---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

The Gmail message-body display route can now show a body Google asks to approve (#5278). When Google asks, the chat's session grant for reading emails answers it, exactly as it would a turn's read: the same live checks, one of the grant's 100 answers, a `google_read_answered` record and a `google_call` audit entry with `answeredBy: "grant"`. The route still raises no card, so without such a grant Google gets no answer and the route refuses 403 `approval_denied` with the new reason `no_session_grant` and a message saying how to make one; while any label is hidden it answers 404 `not_found`, as before. When Google asks nothing, the route reads as before.

Each answered Google read record now carries the optional `sourceToolUseId` of the tool call whose read Google asked about (#5343), and the chat draws one call's answered reads as one line, such as "Google asked to read 3 threads: allowed with the search". Only that id groups records: two calls' records never share a line, and a record without it stays a line of its own.
