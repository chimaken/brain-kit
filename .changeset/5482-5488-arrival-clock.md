---
"@schlessera/brain-ui-react": patch
---

Labels that read the shared clock now read data that arrived since its last beat against the moment it arrived (#5482, #5488). The Storage pane's measurement table shows a fresh observation's age and its provisional bucket at once instead of "Clock ordering unknown" for up to a second, and the Activity queue reads a fresh claim's lease as "lease 5m left" instead of a minute high until the next minute.
