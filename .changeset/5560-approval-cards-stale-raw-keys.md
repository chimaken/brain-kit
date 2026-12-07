---
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": patch
---

Approval cards are harder to answer by mistake. In the chat and on the Actions pane, an answer goes only to the request its card showed: one that lands after the card was answered, while its answer is on its way, or after the request changed in any way (its revision, its tool, its kind or its input) sends nothing, so a double press sends one answer, and neither an Allow nor a refusal reaches a request it was not shown for. The chat's network approvals follow the same rule. The same request raised again is still answered, whatever order its input's fields arrive in. When a refused press's card is redrawn as a different request, focus stays on the card instead of falling to the page.

A Google approval the app cannot read shows its raw input as plain text, in the chat and on the pane, and so does a Google tool's row once its request is answered or closed, including a row restored from history: no value becomes a file link, the first 12 fields are shown with a count of the rest, each value is cut at 4,000 characters with a count of the rest, and a card's input scrolls inside it past 256px instead of pushing Don't allow away.

Single-key answers, and Enter and Space on an approval card's buttons and on a remembered Google approval's Revoke, ignore a held key's repeats and keys typed into an input method's composition, so holding a key answers only the focused card, once. The pane's Google mail card now answers to the keys it prints, as in the chat, and prints them only with a fine pointer. A pane network card's printed `a` hint names the choice `a` makes.
