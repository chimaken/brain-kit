---
"@schlessera/brain-ui-server": patch
---

Close a native checkpoint's metadata reader before releasing the checkpoint when the turn journal's boot or idle preparation pass is aborted (`createNativeJournalObserver` in `native-journal-observer.ts`). Shutting down during that pass no longer waits for the native manager's 30 s operation timeout, because the checkpoint's release no longer waits for a handle this process still holds inside it (#5722).
