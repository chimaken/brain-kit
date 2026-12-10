---
"@schlessera/brain-module-images": minor
---

`brain image upscale --ref <path> [--ref …] [--resolution 2K|4K|8K]` upscales 1-14 images with Nano Banana 3's direct upsampling and writes each beside its image as `<name>-<tier>.png`, or to `--out` (one image) or `--scratch` (#5785). It takes no prompt and keeps each image's ratio; 2K is the default. Every input is checked from its header before any request: 16 to 16,384 px a side, at most 8192x8192, between 1:8 and 8:1, and at least the 2K tier for 8K (upscale to 2K first). A dry run prices it from Google's token table, as the most it can cost; after the call the cost comes from the reported tokens.
