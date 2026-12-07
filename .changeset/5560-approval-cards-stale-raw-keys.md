---
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": patch
---

Approval cards are harder to answer by mistake. On the Actions pane, an answer that lands after its card was answered, while its answer is on its way, or after the request changed now sends nothing, so a double press sends one denial and an Allow never reaches a request it was not drawn for. A Google approval the app cannot read shows its raw input as plain text, in the chat and on the pane: no value becomes a file link, the first 12 fields are shown with a count of the rest, and the input scrolls inside the card past 256px instead of pushing Don't allow away. Single-key answers ignore a held key's repeats and keys typed into an input method's composition, so holding `d` answers only the focused card, once. The pane's Google mail card now answers to the keys it prints, as in the chat, and prints them only with a fine pointer.
