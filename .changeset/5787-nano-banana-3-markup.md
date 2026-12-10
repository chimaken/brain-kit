---
"@schlessera/brain-module-images": minor
---

`--markup` now works on Nano Banana 3, which takes it by default when a Gemini key is set (#5787). The module sends the first `--ref`, then the transparent markup layer, then a fixed instruction naming the layer as annotations to follow and not to draw, followed by the prompt. In a live comparison this made the same edit as drawing the marks onto a copy, without decoding the reference, so a JPEG `--ref` works too. The checks on the layer are unchanged, and a pinned GPT Image 2.6 or 2.5 model still takes it as `markup`.
