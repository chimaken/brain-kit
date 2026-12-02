---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-backend-claude": patch
"@schlessera/brain-ui-backend-pi": patch
---

Harden `ui-server` SQLite write-worker isolation, safety consistency, shutdown draining, and asynchronous turn-worker termination:

- Export write-proof `readSnapshot(db, fn)` and remove `Database.prototype.transaction.call` bypasses (#5130).
- Type `procedureCaller` RPCs against each module's `setup()` and centralize wire error revival (#5133).
- Share one safety-projection overlay reader across enforcement and safety history reads (#5134).
- Route serving-phase automatic and owner safety recovery through the write worker with retry and zero serving-phase app writes (#5135).
- Skip `WsHost.syncNetworkGrants` SQLite reads when no `networkGrants`-capable subscriber is connected, eliminate double reads, and scope safety-change notifications (#5131).
- Contain malformed historical JSON columns per record in journal startup recovery, Activity orphan sweeps, and reference worktree reads/reconciliation (#5132).
- Drain in-flight `exposing`, `withdrawals`, `revalidations`, and post-operation `settle()` work inside `referenceSources.close()` bounded by the shutdown grace signal (#5129).
- Switch remaining turn-worker stop paths in `ui-backend-claude`, `ui-backend-pi`, and `ui-server/turn-scope` to `killAsync` (#5140).
