---
"@schlessera/brain-module-images": minor
---

`brain image --thinking minimal|medium|high` sets how long a Gemini image model thinks before it renders, sent as `generation_config.thinking_level` (#5783). Nano Banana 3 takes all three levels; the 3.1 Flash and Flash Lite models take `minimal` or `high`. A stated level routes to a model that takes it, and pinning a model that does not (Nano Banana Pro, any OpenAI model, or `medium` on Flash) is refused before any request. Without the flag nothing is sent, so the API's own default applies.

A Nano Banana 3 answer is now priced from the token counts the API reports, thinking included, whenever they are complete. The per-image price alone under-reported a 1K image by about $0.002 at `minimal` and $0.012 at `high`. Without those counts, one image keeps its per-image price.
