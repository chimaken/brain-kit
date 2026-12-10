---
"@schlessera/brain-module-images": minor
---

`brain image --format svg` now goes to Nano Banana 3 by default and returns a layered SVG, with editable text and named groups, plus a flattened PNG preview written as the `-2` sibling (#5784). It can also layer an existing image given with `--ref`. Its Google Fonts are fetched once, from `fonts.googleapis.com` and `fonts.gstatic.com` only, and embedded as `data:` fonts, so the SVG fetches nothing when it is opened; a font that cannot be fetched is dropped and named in the output. Its cost is unknown, because Google does not split the task's output tokens. `--model gpt-image-2.6-sunburst` or `-flare` still authors a static SVG of a new image, as before.

The static-SVG check now admits two things it used to refuse, on both providers: an `@font-face` whose every source is a `data:` font, and a PNG, JPEG or WebP `data:` raster as the `href` of an `<image>`. Scripts, handlers, an embedded SVG, remote references and every other `data:` use are still refused.
