---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

Refuse any worker launch whose mount plan would bind a masked Google home, or a path inside one, and, where the view masks nothing, a path holding one: the launcher checks every launch against the homes the host names, whichever backend binds the path (an exec helper, Claude's runtime, pi's npm resources) or a sync's local remote, and names the setting and the home, never the path. A hosted sync whose mirror's place is, lies inside or holds a masked home is refused before it creates or binds the mirror, and an autonomous inbox run refused this way records the cause.
