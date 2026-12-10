---
"@schlessera/brain-module-images": minor
---

`brain image --transparent` now stays on Nano Banana 3 (#5780). The module sends `background: "transparent"` and writes a PNG with real alpha, and a PNG reference with alpha keeps it on a transparent edit. A transparent request needs Nano Banana 3 or an OpenAI GPT Image 2.6 or 2.5 model. Pinning one of the other Gemini models with `--transparent` is refused before any call, and the message names the models that can do it. A transparent JPEG is still refused. A direct caller of the Gemini provider that asks a model without alpha for transparency now gets an error instead of an opaque image.
