---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

A directory now counts as a barrier that keeps a Google home out of the separate worker identity's reach only where its access ACL denies that identity search too: a directory whose mode bits read `0710` because an ACL grants a named user or group search no longer leaves the home unmasked. A home whose path now passes through a symbolic link, the home itself or a directory above it, refuses every launch with a bind that is, lies inside or holds its registered place or wherever it now resolves, so a restricted read path or a sync's local remote that names the home's old place or leads to where it moved is refused rather than bound. A `--*-try` bind whose source is missing no longer refuses a launch.
