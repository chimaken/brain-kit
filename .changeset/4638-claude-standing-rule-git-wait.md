---
"@schlessera/brain-backend-claude": patch
---

Re-validate standing-rule outward admissions at the Claude backend's final dispatch and hook fence boundaries. If an out-of-lock `.git/config` change or settled restriction during dispatch preparation, pending safety recording, or a parallel hook wait causes a formerly rule-admitted `git push` to require per-use approval, the stale admission is rejected with `STALE_SAFETY_ADMISSION` instead of dispatching, while preserving explicit-card authority and the O2 settled-recording ruling.
