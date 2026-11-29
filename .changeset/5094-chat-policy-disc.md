---
"@schlessera/brain-ui-kit": minor
---

The kit gains the chat policy disc and panel (D59, #5094). `PolicyDisc` draws a chat's policy state as a disc for the top-left of the transcript: each state has its own glyph, a count badge (capped at `99+`) prints inputs waiting for review, a lock pip marks Strict, recording pulses (static under reduced motion) and an unknown state has a dashed edge. Hover or focus expands "Chat policy" rightward, and the accessible name carries the full state. `ChatPolicyPanel` is the panel it opens: a bottom sheet below 480px, a popover anchored to the disc from 480px, with a header and ordered slots for the consumer's content. `ChatProfileGroup` is the This chat profile group and Limits disclosure, now shared by `ModelPicker` and the panel. `DiscButton` gains optional `amber` tone, `start` anchor, badge, pip, ring and expanded/controls props, and forwards its ref; existing discs are unchanged.
