---
"@schlessera/brain-ui-kit": patch
---

Settings › Google's request controls hold until the host's request settles: `onPropose`, `onWithdraw`, `onGiveVoice` and `onConfirm` return a promise, and a gesture calls the host once and holds every request control of its component, busy and announced, until that promise is fulfilled or rejected, whatever the props do meanwhile. In the restricted state the section offers only "Purge and disconnect…", with the open flow passed as `disconnect`.
