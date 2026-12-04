---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-host-runtime": patch
---

Long-running servers no longer accumulate per-run and per-session state that nothing will read again (#5263). The activity stream forgets an ended run's session once 256 newer runs have ended, and every run once nobody is subscribed; a live run is never forgotten while anyone listens. The stuck-run watchdog forgets a flagged run once it ends, and the stored notice still prevents a second one. A session's retry generation and invalidation are forgotten once none of its retry writes is in flight; a session whose clear failed stays invalidated. Without a capable client, a network grant change keeps a session for the next sync only while it has grants to send or a sent grant to retract. The Claude backend keeps at most 64 idle sessions' native file observations in memory, forgetting the least recently used only when their next turn restores them exactly from host storage; `NativeFileVersions.restorable()` says whether it would.
