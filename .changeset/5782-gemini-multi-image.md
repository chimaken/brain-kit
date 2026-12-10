---
"@schlessera/brain-module-images": minor
---

`brain image` now writes every image a Gemini answer returns, in order, instead of only the first (#5782). Each extra image is a `-2`, `-3` sibling named for its own format, so an SVG and its PNG preview become a `.svg` and a `.png`, and `outputs` in `--json` lists them all. Draft images from the model's thinking are never written. An answer with several images is priced from the token counts the response reports, at Nano Banana 3's published rates; without those counts its cost is unknown (`null`) rather than a per-image guess. A single-image answer is unchanged.
