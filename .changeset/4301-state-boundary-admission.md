---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-host-runtime": patch
---

Qualify governed turn admission's private-state isolation via filesystem and Btrfs subvolume boundary identity (`stateBoundary.mode: "boundary"`) when operational state roots live on a distinct supported filesystem or sibling Btrfs subvolume from a verified native brain subvolume, skipping warm directory walks while preserving symlink/containment checks, mount-topology requalification, monotonic symlink-retarget pinning, fail-closed fallback to `"walk"`, and full walks for synchronous maintenance launches (#4301).
