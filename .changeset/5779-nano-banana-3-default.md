---
"@schlessera/brain-module-images": minor
---

`brain image` adds Google's Nano Banana 3 (`gemini-nano-banana-3`) and makes it the default for every request it can serve, including text-heavy images (#5779). This replaces `gpt-image-2.6-sunburst` as the default. Nano Banana 3 writes PNG unless `--format jpeg` is passed, and costs $0.0336, $0.0504 and $0.113 per image at 1K, 2K and 4K. It takes up to 14 reference images. A request it cannot serve still goes to OpenAI, led by Sunburst: a mask, a markup layer, a transparent background, GIF, SVG, WebP, exact pixels, `--complexity` or `--no-watermark`. Without a Gemini key, Sunburst stays the default.

`--quality` is now treated as the OpenAI setting it is. Stating one sends the request to an OpenAI model, and pinning a Gemini model with it is refused before any call; before this change the setting was silently dropped on Gemini. `--resolution 512px` never reaches Nano Banana 3, which has no 512px size. Each Gemini dry run is now priced at its resolution instead of at the 1K price.
