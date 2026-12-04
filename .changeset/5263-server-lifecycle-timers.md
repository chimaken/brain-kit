---
"@schlessera/brain-ui-server": patch
---

Server shutdown and background timers no longer leave work behind (#5263). `close()` now closes the trust settings reader, which stops its policy watch and any pending recovery retry, and a closed reader starts no further reconciliation. The activity stream poll, the cron heartbeat, the brain sync keepalive, the autonomous turn principal check and the storage revocation polls no longer keep the process alive on their own. A scheduled job's tracking failures (a heartbeat, span-sink, event or `job_output` write, a database close after a failed start), a sync report that could not be written and a span sink that could not be removed are now reported on the job's stderr as `[cron-run]` lines, each once per stage and message; none of them changes the job's exit code or how its run is recorded.
