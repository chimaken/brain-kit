---
"@schlessera/brain-module-images": minor
---

`brain image` can ask Nano Banana 3 for 8K output ($0.3402 an image) and for its four extra aspect ratios: 1:4, 4:1, 1:8 and 8:1 (#5781). Each model now declares the ratios it takes. A ratio only Nano Banana 3 has goes to it. Pinning another model with that ratio, or with 8K, is refused before any call, and the message names the model that can serve it. `--resolution` is checked against `512px`, `1K`, `2K`, `4K` and `8K` before routing, so a value such as `3K` or a lower-case `8k` is refused with the list instead of reaching the API.
