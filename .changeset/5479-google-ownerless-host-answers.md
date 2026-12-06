---
"@schlessera/brain-ui-server": patch
---

A `WsHost` built without `googleOwner` now lets the turn's own principal answer every Google card: deny a card it cannot read, and answer a Google read card. Before, it refused every answer except to a readable mail card. Another principal still cannot answer, and an approval of a card that is neither shape is still refused. `createApp` always passes `googleOwner`, so the app host does not change.
