---
"@schlessera/brain-geo": patch
---

Geo admission no longer wedges after a crash (#5252, Re-ruling 8). The cross-process admission lock is now an empty SQLite file per operator group (`<group>.lock.db`) held with `BEGIN IMMEDIATE`, through `bun:sqlite` under Bun and `node:sqlite` under Node, so the operating system releases it when its owner dies, SIGKILL and OOM included. Before, an owner killed mid-request left a `.lock` file behind and every later geo call on the host failed with `admission_timeout` until someone deleted it by hand. A rate floor or cooldown that could not be persisted now holds admission in that process until the time passes, instead of latching it shut. Old `.lock` files are ignored and may be deleted. `@schlessera/brain-geo/server` still loads under Node.
