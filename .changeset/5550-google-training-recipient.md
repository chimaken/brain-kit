---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
---

The Google training warning names what a turn actually runs (#5550). The recipient's billing is the backend's own class for the profile the turn runs, never the owner's billing override, so a subscription profile billed as API no longer shares an API profile's confirmation. A turn whose pinned profile left the roster now runs the backend's own first profile, named to the backend, and is billed and identified as it, instead of whatever the preferred default was. The recipient's origin is the one the turn's host inference relay reports forwarding to, whatever the provider folders: `StartTurnRequest` gains the internal `inferenceRelayOrigin` callback, which the Claude and pi backends call once their relay has started, and a turn whose relay reports no origin, or two, answers its Google calls `training_recipient_unknown`. With no owner's client connected, the warning is no longer parked for a reconnect: the call answers `training_unconfirmed`, and a later call asks again.
