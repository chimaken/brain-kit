---
"@schlessera/brain-ui-server": minor
---

A turn is now priced by the class of the credential its inference relay reports sending, not by the profile its turn names, on both backends: a resumed pi session that runs its saved model on an API key is priced as API though its turn names a subscription profile, and the reverse, and an Anthropic login in pi is priced as a subscription. The owner's billing override still prices runs on its profile, a credential with no class leaves the run unclassified, and a turn whose relay never reports keeps its profile's class. `BackendRegistry` gains optional `profileBilling(profileId)`, which gives the billing a run on a profile starts with and whether the owner overrides it, from one read of the overrides.
