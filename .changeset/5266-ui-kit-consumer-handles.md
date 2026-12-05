---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

Kit components give a consumer explicit handles for moving focus into them (#5266), instead of the consumer reaching for the kit's own `.bk-*` classes and `[data-bk-*]` attributes. New optional props: `StatusIndicator` `triggerRef` (the trigger button while one is rendered, null while the slot is empty), `Button` `buttonRef`, `StartCard` `startRef` (the Start button) and `VoiceField` `controlsRef` (the element holding `controls`). `TurnErrorCard` marks its actions row with `data-kit-turn-error-actions`, one child element per action in order. ui-react's draft indicator, Start card, live conversation field and chat page use them; focus moves exactly as before.
