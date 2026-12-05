---
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": patch
---

React render and effect fixes (#5265):

- **StatusIndicator** keeps a portal target for its tooltip and details from the trigger's first mount. Before, the target was read off the trigger's ref during render, so details left open while the trigger was hidden and shown again (an `<Activity>` boundary) lost their dialog until something else re-rendered.
- **A tool step's safety mark** no longer takes its held verdict from a render React discards. Before, a render that never committed (an interrupted transition) could replace the last complete read, and a refresh's first page then showed that discarded step's inputs.
- **The tracker-seen observer** follows the transcript element without a render of its own. Before, a mounting transcript cost the chat page a second render.
- **Live ages:** the Activity queue's lease labels tick each minute and the storage history table's ages each second while it is open; before, both stayed at the time of the last unrelated render. The page and app error screens record the time of failure once, not on every redraw.
- The session drawer's "last active" labels and draft ages come from the same clock tick.
