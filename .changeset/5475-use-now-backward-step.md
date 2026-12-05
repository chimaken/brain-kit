---
"@schlessera/brain-ui-react": patch
---

Live elapsed and age labels (`useNow`) tick again on the next wake-up after the device's wall clock steps back by a cadence or more, then rejoin their cadence's beat, instead of freezing for as long as the step (#5475).
