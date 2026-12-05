---
"@schlessera/brain-ui-react": patch
---

An image original's frame, a track card, an SVG file's source, a chat's profile facts and the persona settings now report why a load failed through the connection store's `reportError`, with one code per kind (such as `TRACK_NOT_FOUND`, `TRACK_SERVER_ERROR`, and `TRACK_HTTP_ERROR` for a status such as 408 or 429 that is only "answered with an error"), once per object and kind until that object loads or is no longer among the root's 256 most recently failed objects, and nothing once the view is gone (#5464). What each view draws is unchanged, except that a track the host does not return now says "The original track could not be loaded." instead of guessing that the original expired.
