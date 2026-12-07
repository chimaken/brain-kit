---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

CONTRACT: A Gmail write no longer asks the owner again for the reads its own re-preparation repeats (#5517). The reads of a write's first preparation are still answered on the owner's read card or under a session grant. After its card, a re-preparation read that repeats one the first preparation had answered Allow once (the same operation, tool and arguments, under the same credential) is answered Allow once without a card, and so is the read-back of the draft the call's own request created or updated, under the credential the draft was written with. A read of anything the first preparation did not read, a read from another call, a read under a credential reconnected since and a read after the call ended still go to the owner. Each such answer passes the same live checks as a search's own thread reads and is recorded and shown as an answered line: the `google_read_answered` frame's `answeredBy` adds the kind `write`, and the `google_call` audit's `approvals[].answeredBy` adds `write`. A host without session read-answer storage keeps asking the owner. The chat draws a write's answered reads as a line that says "allowed with the change", with no grant to end.
