---
"@schlessera/brain-ui-react": patch
---

Live clocks, pollers and three silent failures behave as they say (#5264). `useNow()` runs one shared timer and ticks each consumer at the cadence it asked for, so a once-a-minute row mounted first no longer slows a once-a-second label to once a minute; consumers of one cadence tick together. A history operation's receipt poll waits for a slow read instead of starting another every half second, and transcribing recordings share one transcription poll however many rows wait on it. An unreadable progress frame of a streamed job, a refused inbox acknowledgement (after which the inbox is read again, so an item the host still holds comes back) and a speech service failing while a silence stop finishes are now logged to the console instead of dropped. Empty blocks across the repository now carry a reason comment, enforced by lint; this changes no behaviour.
