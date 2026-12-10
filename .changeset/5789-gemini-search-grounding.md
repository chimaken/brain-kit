---
"@schlessera/brain-module-images": minor
---

`brain image --search` grounds a Gemini image in Google Search (#5789): Nano Banana 3 and 3.1 Flash search the web and images, Pro the web only, and Flash Lite, the OpenAI models, a layered SVG and an upscale take no grounding, so `--search` routes around or refuses them before any request. `--json` adds `grounding`: the queries the model ran, the searches it reported, their cost as a range from 0 (inside Google's free 5,000 a month) to $14 per 1,000 (`null` when unreported), and the Google Search suggestions Google's terms require be shown, which the human output prints. `costUsd` remains the image alone.
