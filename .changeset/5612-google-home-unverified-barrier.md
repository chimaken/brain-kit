---
"@schlessera/brain-ui-server": minor
---

The Google home's check now refuses with `home_unverified_barrier` where every worker launch whose bind holds the home refuses `unverified_barrier`: the home lies behind a directory the separate worker identity may not search, on a filesystem the server cannot verify enforces that, and that directory also holds the brain or a place workers need, so no worker mask can be laid. Before, Google's status said the home was fine while those launches refused. `GET /api/status` and Google tool errors report the new reason; Google becomes available again once the directory is on a credited filesystem, or after the home moves and the server restarts.
