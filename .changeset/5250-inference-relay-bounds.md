---
"@schlessera/brain-ui-sdk": patch
---

The inference relay a restricted worker reaches its model through now has the provider relay's host-memory and secrecy bounds (#5250). It serves at most 16 requests at once and holds at most 64 MiB of request bodies across them, refusing more with 503 "Inference relay busy" (a model client retries a 503); a request body must arrive within 120 seconds or is refused with 408; and a response header or body bytes that echo the server-held credential reach the worker as `[redacted]` or not at all. A dispatch that fails after its request started no longer leaves an unhandled rejection. Both relays now share one implementation of these bounds, and their credential scrubber holds back only a chunk's tail that could still begin the credential, so a streamed event is no longer delayed until the next one arrives.
