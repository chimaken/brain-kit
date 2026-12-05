---
"@schlessera/brain-ui-sdk": patch
---

More replies to a request that is still open keep the turn the request named (#5436).

- `BrainUiClient` keeps a request's turn in five more cases where the request is still open. A `tool_resolution` with outcome `unknown`, an ask receipt that is `closed` with reason `refused`, a reply whose explicit turn is not the request's own, and a close frame (`tool_resolution`, `tool_result` or ask receipt) that names another turn all leave the turn in place. To a host that sends ask receipts, a sent ask answer keeps its request's turn until a receipt closes the ask, so a corrected answer or a dismissal after a refused answer still names it. Before, each of these dropped the turn, and `send` refused the request's next reply.
- Until the host's first frame on a connection, other than a `pong`, has arrived, `send` treats the host as one that requires the echo: a reply whose turn the client does not know is not sent, and `send` returns `false`. Before, such a reply went out with no turn and the host discarded it. A host older than the echo rule (no hello, or rev 2) still receives the reply without a turn once its first frame has shown it is one.
