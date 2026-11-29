---
"@schlessera/brain-ui-server": patch
---

Three recorder-reply paths now read replies through the same strict parser as the rest of egress recording (#5038). A hosted writer that answers a terminal exposure with no reply stops the turn; only a legacy recorder may answer with nothing. The tool-result collector parses its terminal record's reply, so an `{error}` reply neither completes the result nor discharges its obligation and leaves the chat a recorded gap. Every caller reads replies through one gap-aware helper: a tolerated-loss acknowledgment counts only on a turn with a recording gap, and a reply that fails after the collector's final write committed its discharge reopens the obligation so the result still gaps its chat. Egress audit replies are awaited the same way whether they are values or promise-like objects from another realm.
