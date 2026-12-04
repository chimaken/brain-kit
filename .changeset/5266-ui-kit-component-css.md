---
"@schlessera/brain-ui-kit": patch
---

The kit's source keeps its component rules apart from its design tokens (#5266): `src/tokens.css` now holds the token values and the theme switch, and the new `src/components.css` holds every global `.bk-*` rule, the shared `breathe` keyframe, the reduced-motion policy and the interaction states. The published output is unchanged in effect: the `tokens.css` export is the two joined, tokens first, and `styles.css` and `theme.css` resolve to the same rules in the same cascade order. The one rule that moves is the `:root` block of `--bk-z-*` stacking tokens, which now sits with the other tokens ahead of the component rules; those properties are declared nowhere else, so nothing computes differently.
