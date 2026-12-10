---
name: image-gen
description: Use when a pictorial image needs making or changing — an illustration or labelled cutaway, a poster with legible text, a mockup, a logo, a shareable graphic, or an image edit (replace part, restyle, compose references). Use the diagram skill for structured relationship figures authored as brain-kit specs.
compatibility: Requires an API key for at least one image provider — OPENAI_API_KEY or GEMINI_API_KEY. Neither is bundled; each unlocks its own models.
---

# Image generation

**This skill orchestrates; `brain image` does the work.** It picks the model,
calls the API, prices the call and writes the file. Do not hand-roll HTTP
requests to an image API, and do not reach for a Python or Node image library —
a deployment may have neither.

```sh
brain image "a cutaway diagram of a heat pump, labelled" --text-in-image
brain image models        # what is available here, and what each is for
```

## The one thing to get right

**Routing is by capability, not by preference.** Some requests only one family
can serve, and the command enforces that. When nothing in the request settles
it, the default is `gemini-nano-banana-3` (Nano Banana 3), or
`gpt-image-2.6-sunburst` without a Gemini key. Pass `--model` or `--provider`
only when the user asked for something else.

| The request involves | Goes to | Because |
|---|---|---|
| A mask — change *this* region | Nano Banana 3, or OpenAI | Nano Banana 3 takes it as a hard mask on a base from 512x512 to 2048x2048; other sizes go to OpenAI |
| A markup layer — circles and notes on the image | Nano Banana 3, or OpenAI GPT Image 2.6 or 2.5 | These read an annotation layer; the other Gemini models do not |
| A transparent background | Nano Banana 3, or OpenAI, on the selected model | Nano Banana 3 returns real alpha on png; every GPT Image 2.6 and 2.5 model on png or webp — never jpeg. The other Gemini models document none |
| An exact odd pixel size | OpenAI | Gemini offers fixed ratios and resolution buckets only |
| 8K, or a ratio of 1:4, 4:1, 1:8 or 8:1 | `gemini-nano-banana-3` | Only Nano Banana 3 has them; OpenAI's exact pixels stop at 3840px and 3:1 |
| Legible text inside the image | `gemini-nano-banana-3` | The default, by the maintainer's choice. Google's own card calls small and page-length text a weakness: if it comes out blurred, offer a retry with `--model gpt-image-2.6-sunburst` |
| Recurring characters staying consistent | Gemini | Only models that document it — but no benchmark picks a winner, so the default decides |
| More than 6 reference images | Gemini | Up to 14 (Nano Banana 3, Lite) or 10 (Flash); OpenAI's practical ceiling is 8 |
| Output that must carry no watermark | OpenAI | Every Gemini image carries SynthID, with no documented opt-out |
| WebP output | OpenAI | Nano Banana 3 serves PNG or JPEG; the other Gemini models serve JPEG only — verified against the live API, the docs do not say so |
| A stated `--quality` | OpenAI | Only the GPT Image models have quality tiers; Gemini has none |
| An animated GIF | `gpt-image-2.6-sunburst` or `-flare` | Only the 2.6 models return GIF |
| A vector SVG | `gemini-nano-banana-3`, or `gpt-image-2.6-sunburst` by name | Nano Banana 3 makes an editable layered SVG and can layer a `--ref`; the 2.6 models author a static SVG of a new image |

### The cases worth knowing

| Want | Gets | |
|---|---|---|
| Anything Nano Banana 3 can serve | `gemini-nano-banana-3` | the default whenever a Gemini key is set; PNG unless `--format jpeg` |
| Anything it cannot | `gpt-image-2.6-sunburst` | GIF, WebP, exact pixels, `--quality`, `--complexity` or no watermark |
| Faster generation | `gpt-image-2.6-flare` | only when asked: `--model gpt-image-2.6-flare` |
| The previous generation | `gpt-image-2.5-sunburst`, `gpt-image-2.5-flare` | only when asked by name; no `--complexity` |
| A quick throwaway illustration | `gemini-3.1-flash-lite-image` | pass `--draft`; about $0.03 |

A transparent background stays on whichever model was selected: Nano Banana 3
by default, or an OpenAI model named with `--model`. Everything else is fallback — reached when one of those cannot serve
the request, never chosen ahead of them.

`gpt-image-2` and `gpt-image-1.5` are retired. Naming either one — in
`--model`, `preferredModels` or `disabledModels` — is an error that names the
replacements; the command never substitutes one silently. If you see that
error, update the config the user wrote rather than working around it.

Pass the intent flags when the user's words imply them — `--text-in-image`,
`--characters`, `--no-watermark`, `--draft` — because they are what turns a
coin flip into a decision. **`--draft` is the one to reach for often**: a
sketch to think with, a placeholder, an illustration nobody will keep. Paying
seven times more for those is waste, and asking first is friction.

When nothing in the request decides, the command takes Nano Banana 3 and says
so; without a Gemini key, Sunburst. If neither fits, it takes the
highest-ranked Gemini model in the public preference arenas. If the user
prefers something else, set `preferredModels` in the module config and it wins.

## Shape

`--aspect` and `--resolution` work on every model, so ask for the shape you
want and let routing sort out how to express it:

```sh
brain image "a wide banner" --aspect 16:9 --resolution 2K
```

Gemini takes ten fixed ratios (1:1 2:3 3:2 3:4 4:3 4:5 5:4 9:16 16:9 21:9) and
the buckets directly. Nano Banana 3 adds 1:4, 4:1, 1:8 and 8:1 and the `8K`
bucket (~$0.34 an image; say so before asking for it), and has no `512px`, so
that bucket routes to another model. OpenAI has no aspect parameter at all —
the module converts the ratio into exact pixels on OpenAI's 16-pixel grid,
inside its 0.65-8.3MP band, up to 3:1. Asking for a ratio outside the Gemini
lists therefore routes to OpenAI on its own.

`--size WxH` is the escape hatch for an exact pixel count, and is OpenAI-only:
both edges multiples of 16, neither over 3840, no wider than 3:1, and
0.65-8.3MP in total. A size outside those rules is refused before any call.
Note that Gemini's buckets are pixel budgets rather than dimensions: `1K` with
no aspect came back 1408x768, not square.

## Cost

Quality is the default; cost is reported, never quietly optimised. Note that
price does not track quality here: `gemini-3-pro-image` costs twice
`gemini-3.1-flash-image` and scores below it on both public arenas. Rough per
image at ~1K:

| | |
|---|---|
| `gemini-nano-banana-3` | ~$0.034 (2K ~$0.050, 4K ~$0.113, 8K ~$0.340), plus thinking |
| `gemini-3.1-flash-lite-image` | ~$0.034 |
| `gemini-3.1-flash-image` | ~$0.067 |
| `gemini-3-pro-image` | ~$0.134 |
| `gpt-image-2.6-*`, `gpt-image-2.5-*` | depends on quality and size |

Nano Banana 3 also bills its thinking, at $7.50 per million tokens: about
$0.002 an image at `--thinking minimal` and $0.012 at `high` (measured
2026-12-10). A dry run shows the per-image price alone; after a call, the cost
comes from the tokens the API reported.

The OpenAI models are billed per token, so `brain image models` shows no price
for them. To price a request first, pass `--size` (or `--aspect`) with
`--dry-run`. The estimate is at the request's quality, `max` unless stated, and
comes from OpenAI's published output-token calculator for all four models. At
1024x1024 it runs from about $0.006 at `low` to about $0.21 at `max`, plus the
prompt and any reference images. Without a size, or with `--quality auto`, the
dry run reports the cost as unknown. After a call, the cost comes
from the token counts the API reported, when it reports them. Never quote an
old per-image price for them.

`--quality` takes `low`, `medium`, `high`, `xhigh`, `max` or `auto`. It is an
OpenAI setting: stating one sends the request to an OpenAI model, and a
Gemini pin with it is refused. The command sends it as given. **Without it, an
OpenAI request is sent `max`**,
the highest and most expensive tier, because the user wants the best result
unless they say otherwise. Pass a lower quality only when the user asks for
cheaper or faster output; for a throwaway picture, `--draft` is the better
choice.

`--complexity` takes `low`, `medium` or `high` and sets how much a GPT Image
2.6 model plans before it renders. Higher complexity helps dense text and
layouts but can add latency and unwanted changes. It costs nothing extra.
Without it, the 2.6 models are sent `high`. Lower it only when the user asks,
or when an edit at `high` keeps changing things it should leave alone. The 2.5
models and Gemini do not take it, so naming it with them is refused.

`--thinking` takes `minimal`, `medium` or `high` and sets how long a Gemini
model thinks before it renders. Leave it out unless there is a reason: the API
default (`medium` on Nano Banana 3) is right for most pictures. Pass `minimal`
when the user wants speed over care, such as quick iterations on a layout;
pass `high` for a crowded scene, a dense layout or a layer split that came out
muddled. Nano Banana 3 takes all three; the 3.1 Flash models take only
`minimal` or `high`. Pro and the OpenAI models take none, so naming it with
them is refused.

For a moving picture, pass `--format gif`. It works for a new image and for an
edit with `--ref`. `--frames` (2-16) and `--frame-duration` (20-2000 ms) set the
loop; leave them out unless the user asks for a length or speed, and the API
uses 9 frames at 200 ms. A GIF cannot take a mask or a transparent background,
and the dry run cannot price it, so say the cost is unknown. If OpenAI answers
that the organization lacks GIF preview access, tell the user that; retrying
will not help.

For a scalable vector picture, such as an icon, a logo or a flat illustration,
pass `--format svg`. Nano Banana 3 answers with a layered SVG, its text and
groups editable, and writes a PNG preview beside it; tell the user both paths.
To turn an existing picture into layers, add `--ref`. It takes no mask and no
transparent background. Its web fonts are embedded for it; if one could not
be, the output says which, and the text falls back to a standard font. The
command refuses an SVG with scripts, event handlers or outside references and
writes nothing; if that happens, say so, and offer to ask again or to make a
png. The cost of an SVG is always unknown, and a layered one takes about a
minute, so say both before running it.

`--draft` takes the cheapest model that fits. `--dry-run` prints the decision
and the price without spending anything — use it when the user is likely to
want a different model, and when a request is large or repeated.

## Writing the file

Output lands under the configured images directory (`assets/images` by
default) unless `--out` says otherwise, and must stay inside the brain repo —
an image written elsewhere is invisible to anyone reading the brain, and to
the file viewer. A draft that should not become part of the brain goes to the
scratch area with `--scratch` (`.brain/scratch/`): the reader can open it, it
is never committed, and it is pruned after 7 days. Its name is unique to that
draft, so link to the path the command prints. Move it out to keep it.

Name it for what it is, not for the prompt: `heat-pump-cutaway.png` beats
`a-cutaway-diagram-of-a-heat.png`. Pass `--out` rather than renaming afterwards.

## Editing

```sh
brain image "replace the sky with heavy storm clouds" \
  --ref photos/house.png --mask photos/house-mask.png --out photos/house-storm.png
```

- `--ref` is repeatable; the first reference is the one a mask applies to.
- A mask is a PNG the same size as the image whose **fully transparent pixels
  mark what may change**, on every model; the command converts it for Nano
  Banana 3, which keeps everything outside it. On OpenAI masking is guidance,
  not a stencil — the model may soften the boundary.
- Nano Banana 3 takes a mask only on a base image from 512x512 to 2048x2048,
  at most 8:1; anything else goes to OpenAI, or is refused without an OpenAI
  key. Say so if the user pinned Nano Banana 3.
- No mask? Describe the change instead. It is often the better choice for
  restyling a whole image.

When pointing is easier than describing, use a markup layer instead of a mask:

```sh
brain image "move the boat to where the arrow points; recolour the circled sail red" \
  --ref photos/ithaca-harbour.png --markup photos/ithaca-harbour-notes.png \
  --out photos/ithaca-harbour-edit.png
```

- The layer is a separate **transparent PNG, exactly the size of the first
  `--ref`**, with the strokes and notes drawn on it. Never flatten it onto the
  photo; a layer with no alpha channel is refused.
- `--markup` needs a `--ref` and cannot go with `--mask`. Pick one: a mask
  fences off a region, markup explains the change.
- A size mismatch is refused before anything is paid for. Say which sizes
  differ and offer to resize the layer.

## From a video

For a thumbnail, a poster or a still of a moment in a clip, pass the clip as a
reference:

```sh
brain image "a poster of the moment the ship leaves the harbour" --ref clips/departure.mp4
```

It goes to Nano Banana 3; `.mp4`, `.mov` and `.webm` work. A large clip takes
longer, because it is uploaded to Google first, and is deleted after the call.

## Grounding in current facts

When the picture depends on something current (today's weather, a recent
result, a building as it looks now), pass `--search`:

```sh
brain image "today's weather in Athens as a flat poster" --search
```

- **Show the user the Google Search links the command prints** (`grounding.
  suggestions` in `--json`) with the image: Google's terms require it.
- The searches cost extra: free within the account's 5,000 a month, then about
  $0.014 each. The cost line gives the range; say so.
- It goes to Nano Banana 3 (web and image search). It cannot go with
  `--format svg`, `upscale`, Flash Lite or an OpenAI model.

## Iterating

To refine a Gemini picture over several turns without sending it again, keep
the first answer and continue from it:

```sh
brain image "a fishing boat in the harbour of Ithaca at noon" --keep
brain image "the same scene at dusk, lanterns lit" --continue <interactionId> --keep
```

- **Ask before using `--keep`.** It stores that request and answer, images
  included, at Google for up to 55 days on the paid tier (1 day on the free
  tier; a paid project can shorten it to 7, 14 or 28 days in AI Studio).
  Without it, nothing is stored. Source: Google's Interactions guide, "Data
  storage and retention" (https://aistudio.google.com/docs/interactions).
- `--continue` takes the `interactionId` a kept answer reported. Add `--keep`
  again only if there will be another turn.
- Gemini only, and not with `--format svg`. A plain `--ref` edit works on every
  model and stores nothing.

## Upscaling

To make an existing image bigger and sharper without changing what it shows,
upscale it rather than regenerating it:

```sh
brain image upscale --ref photos/ithaca-harbour.png --resolution 4K
```

- It writes `photos/ithaca-harbour-4k.png` beside the original; pass `--out`
  for one image, or several `--ref` (up to 14) to upscale a set in one call.
- It takes no prompt, and keeps the image's composition and ratio.
- 2K is the default. 8K needs a 2K-or-larger input, so take a 1K image to 2K
  first, then upscale that to 8K; the command says so when it refuses.
- About $0.05 at 2K, $0.11 at 4K and $0.34 at 8K per image. Run `--dry-run`
  first for a set, and say the price before an 8K run.

## Nano Banana 3 recipes

Several of Nano Banana 3's abilities have no flag: they are prompts on top of
the flags above. Each recipe below names when to reach for it, the command,
and the limits worth telling the user. All of them need Nano Banana 3, which
is the default; name it with `--model gemini-nano-banana-3` only if the user
pinned something else.

### Split an image into layers

When the user wants to move, swap or animate parts of a picture separately.

```sh
brain image "Decompose this image into 4 separate full-canvas registered layers, keeping every element at its exact original pixel coordinates and scale (do not re-center, enlarge, or crop any layer): (1) the clean, fully inpainted background with <subjects> removed, (2) <subject A> isolated on a transparent background, (3) <subject B> …, (4) <subject C> …" \
  --ref photos/ithaca-harbour.png --aspect <the image's ratio> --thinking high --out photos/ithaca-layers.png
```

- Name every layer; "split into layers" gives muddier boundaries. 3 to 6
  layers work. Leave out `--transparent`, or layer 0 loses its background.
- Layer 0 (the `.png` itself) is the background, repainted where the subjects
  were; `-2`, `-3`, … are the subjects, in the order named, as transparent
  full-canvas PNGs. Stack them in that order to rebuild the picture.
- Layers are raster: text in a layer is not editable (use `--format svg` for
  that). Layer 0 is regenerated across the whole frame, so untouched areas can
  shift slightly. Treat alpha below 16 as empty when cropping a layer.
- It is slow and costly: a 4-layer split at `--thinking high` took 3.5 minutes
  and about $0.36. Say so first.

### Cut out one object, or several

When the user wants a subject on a transparent background: a sticker, a
product shot, an element to reuse.

```sh
brain image "Segment and extract only <the object> onto a transparent background. Keep the object at its original canvas position, scale, lighting, and edge detail. Remove all other objects and the background." \
  --ref photos/ithaca-harbour.png --transparent --out photos/boat-cutout.png
brain image "Extract 2 separate full-canvas transparent cutouts from this image, returning one image per object in order: (1) <object>, (2) <object>. Keep each object at its original position and scale on a transparent background." \
  --ref photos/ithaca-harbour.png --transparent --out photos/cutouts.png
```

- Ask for "original canvas position" to re-composite later, or "centred" for
  a standalone cutout.
- In a crowded scene, point at the object: draw a box around it on a
  transparent layer and pass it as `--markup`, with "the object marked in
  image 2" in the prompt.

### Colour every instance

When the user wants each of many similar things told apart: houses, boats,
people in a crowd.

```sh
brain image "Segment each <thing> in a distinct solid color, the other pixels will be solid black. No gradients, no borders, just solid colors." \
  --ref photos/ithaca-harbour.png --thinking high --out photos/houses-segmented.png
```

### A depth map

When the user wants to know how far things are, or a depth pass for compositing.

```sh
brain image "Produce a metric depth map of this image using a continuous rainbow gradient: black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Blend depth smoothly without original colors, textures, or shadows." \
  --ref photos/ithaca-harbour.png --out photos/ithaca-depth.png
```

- The prompt defines the scale; keep it as given so the colours can be read
  back as metres. The map is an estimate from one picture, not a measurement.

### A surface-normal map

When the user wants the shape of surfaces for relighting or 3D work.

```sh
brain image "Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), blending smoothly across curves while stripping away all lighting, shadows, and textures." \
  --ref photos/ithaca-harbour.png --out photos/ithaca-normals.png
```

### Exact colours, a named font, translated text

These are plain prompts; say what you want precisely.

```sh
brain image "A flat poster for the Ithaca harbour festival using exactly these colours and no others: background #0B3C5D, sun #F2B134, boat #D9534F, title text #FFFFFF." --aspect 3:4
brain image "A minimal poster with the word 'ITHACA' set large in the Cinzel typeface, bold, dark navy on cream." --aspect 3:4
brain image "Translate every piece of text in this image into Greek. Keep the layout, fonts, colours and everything else exactly as they are." --ref photos/athens-poster.png
```

- Hex colours land close, not exact: #0B3C5D came back as #0E3C5C. If an exact
  value matters, say so and offer to correct it afterwards.
- A named font is followed in style; the model does not load the font file.
- Translation keeps the layout; check the result before calling it right.

## When it fails

The command explains failures rather than dumping a status code, and says
whether a retry is worth it. Two that look like bugs but are not:

- **A refusal is not an error code.** Both APIs can return success with no
  image when a prompt trips moderation. The command surfaces the reason; relay
  it plainly and offer a rephrasing rather than retrying the same prompt.
- **GPT-image models need API Organization Verification.** Without it the
  OpenAI models fail no matter how valid the request is. That is an account
  setting, not something a different prompt fixes.
