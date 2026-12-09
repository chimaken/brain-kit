---
"@schlessera/brain-ui-kit": patch
---

The composer's Send and Stop reach a 44px touch target under a coarse pointer (#5719). Both still paint a 28px disc and carry the kit's `.bk-hit` utility, as other small controls do. A fine pointer and a disabled Send are unchanged.
