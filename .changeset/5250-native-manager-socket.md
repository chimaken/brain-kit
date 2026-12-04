---
"@schlessera/brain-ui-sdk": patch
---

The native brain manager's Unix endpoint no longer cuts a `btrfs send` delta that pauses for more than 10 seconds (#5250). Bun closed such a response at its default idle timeout and the app saw the operation as an unknown outcome; the endpoint now disables that timer, as the provider and inference relays already do, and the client's operation deadline bounds the wait instead. A boot whose socket ownership step (`chown` or `chmod`) fails now stops the server and removes the socket it bound, so the next boot starts instead of refusing with "Native manager socket already exists".
