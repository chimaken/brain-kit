---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

A worker bind that holds a masked Google home now gets the home's mask at its place inside the worker in an agent or maintenance view (the restricted agent included), judged from the finished mount table instead of the envelope type; a `--*-try` bind whose source is missing hides nothing. A Git transport is never masked: a sync whose local remote holds a home is refused, since a mask could hide the remote's hooks or storage and change what the push does. A launch with a bind that holds a home now replaced by a symbolic link is refused in every view. Under a separate worker identity, a directory inside the bind that the identity cannot search keeps the home unmasked: a server-owned one with no search bit for the shared group or others, or another user's when the verified worker uid does not own it and neither the shared group nor others may search it. A launch is checked against the homes every brain in the process registered.
