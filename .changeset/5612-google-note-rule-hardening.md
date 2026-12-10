---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

The Google note rule closes three gaps (#5612). Each message of a Gmail thread, message or draft read now carries Gmail's web link as `view_url`, in either view, when Google gives one that is Gmail's own and holds no address in any encoding, so a note's source line can end with it; common exports the validator (`isGmailWebLink`, `GMAIL_WEB_LINK_MAX`) and the one address check it shares with a note's source line (`holdsAddress`: every encoding the note rule reads, nested, decoded to a bound), and ui-sdk's message schema accepts the optional field. A tool a module contributes to the brain's MCP server (`mcp__brain__<module>_<tool>`) is checked like a core write: every string in its input, each object key on its own, with the same card and refusals. A chat's note record holds at most 1,000 Gmail ids and 1,000 message bodies; a full record evicts nothing, marks the chat full (a mark a withheld result takes back when it alone overflowed), and from then on every write of 40 or more words in that chat asks the owner, whose card (`record: "full"`, new in ui-sdk's note card schema and ui-kit's `GoogleNoteBodyCard`, which ui-react passes through) says the chat has read more mail than its record can hold, beside any other gap the chat has. A note card whose owner's last client leaves before it is shown is withdrawn at delivery instead of waiting for a reconnect.
