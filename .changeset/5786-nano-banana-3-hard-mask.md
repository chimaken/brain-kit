---
"@schlessera/brain-module-images": minor
---

`--mask` no longer forces OpenAI: with a Gemini key, a masked edit goes to Nano Banana 3 as a hard mask, which keeps everything outside the mask (#5786). `--mask` keeps meaning one thing on every model, a PNG whose fully transparent pixels mark what may change; the module converts it into the binary PNG Nano Banana 3 reads (white where it was transparent) and sends it beside the first `--ref`, each tagged as Google's guide describes. Nano Banana 3 takes a base image from 512x512 to 2048x2048, at most 8:1. A base outside that stays on OpenAI, or is refused before any request when only Gemini is available or Nano Banana 3 is pinned. So are a mask that is not a PNG, one of another size, and one with no transparent pixel. With `--model gpt-image-2.6-sunburst` or another OpenAI model, the mask is sent exactly as before.
