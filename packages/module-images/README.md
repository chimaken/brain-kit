# @schlessera/brain-module-images

Image generation and editing for brain-kit. Adds `brain image` and an
`image-gen` skill, and routes between OpenAI and Google image models **by
capability rather than preference**.

```sh
brain image "a cutaway diagram of a heat pump, labelled" --text-in-image
brain image models
```

Enable it in `brain.config.ts`:

```ts
modules: {
  "@schlessera/brain-module-images": { imagesDir: "assets/images" },
}
```

Set `OPENAI_API_KEY`, `GEMINI_API_KEY`, or both. Each unlocks its own models;
neither is bundled, and the command reports what is reachable rather than
failing at the call.

## Why routing, not a default model

The two families are not interchangeable. Some requests only one of them can
serve at all:

| Request | Routes to | Reason |
|---|---|---|
| Masked inpainting | Nano Banana 3, or OpenAI | Nano Banana 3 takes a hard mask on a 512x512 to 2048x2048 base; OpenAI takes other sizes; the other Gemini models have no mask concept |
| Markup-guided edit (`--markup`) | Nano Banana 3, or OpenAI GPT Image 2.6 or 2.5 | Nano Banana 3 reads the layer as a second image; the GPT Image models take it as `markup`; the other Gemini models take none |
| Transparent background | Nano Banana 3 or OpenAI, on the selected model | Nano Banana 3 returns real alpha on png; every GPT Image 2.6 and 2.5 model on png or webp; the other Gemini models document none |
| WebP | OpenAI | Nano Banana 3 serves PNG or JPEG; the other Gemini models JPEG only |
| A stated `--quality` | OpenAI | Only the GPT Image models have quality tiers |
| Exact custom pixels | OpenAI | Gemini has fixed ratios; the 2.6 and 2.5 models take any size on a 16px grid up to 3840px, 3:1 and 8.3MP |
| `--complexity` | OpenAI GPT Image 2.6 | Only the 2.6 models take it; it is refused anywhere else |
| `--thinking` | Gemini | `medium` only on Nano Banana 3; `minimal` or `high` also on the 3.1 Flash models; refused on Pro and OpenAI |
| Animated GIF (`--format gif`) | OpenAI GPT Image 2.6 | Only the 2.6 models return GIF; it is refused anywhere else |
| SVG (`--format svg`) | Nano Banana 3, or OpenAI GPT Image 2.6 | Nano Banana 3 makes a layered SVG and can layer a `--ref`; the 2.6 models author a static one on new images only |
| Character consistency | Gemini | Narrows to models that claim it; no benchmark picks a winner |
| >6 reference images | Gemini | 14 (Nano Banana 3, Lite) / 10 (Flash) vs OpenAI's practical 8 |
| Watermark-free | OpenAI | Gemini always applies SynthID |

The policy is three named cases — everything Nano Banana 3
(`gemini-nano-banana-3`) can serve to it, text-heavy images and transparency
included; everything it cannot to `gpt-image-2.6-sunburst`; and throwaway
work to `gemini-3.1-flash-lite-image` via `--draft` — and everything else as
fallback. Nano Banana 3 writes PNG unless `--format jpeg` asks otherwise, and
has no `512px` bucket. `gpt-image-2.6-flare`,
`gpt-image-2.5-sunburst` and `gpt-image-2.5-flare` are supported and chosen by
name (`--model` or `preferredModels`); an explicit choice stays put,
transparency included. Both defaults are maintainer
decisions, not benchmark results: `src/evidence.ts` carries the Gemini fallback
ordering, its sources and date, and the claims that did not survive checking,
all measured on models this module no longer uses for OpenAI. Set
`preferredModels` in the module config to override it.

`--quality` takes `low | medium | high | xhigh | max | auto` and is sent as
given. It is an OpenAI setting, so stating one routes to OpenAI and a Gemini pin
with it is refused. Without it, every OpenAI request sends `max`, the highest and most
expensive tier. `--complexity low | medium | high` sets how much a GPT Image
2.6 model plans before it renders. It has no separate fee, and without it the
2.6 models are sent `high`. The 2.5 models and Gemini do not take it, so naming
it with them is refused. `--thinking minimal | medium | high` sets how long a
Gemini model thinks before it renders. Nano Banana 3 takes all three and
defaults to `medium`; the 3.1 Flash models take `minimal` or `high`. Without
it nothing is sent and the API's default applies. `minimal` is the fastest;
`high` is what Google recommends for dense layouts and layer splits. A
transparent JPEG, an unknown quality, complexity, thinking level or
format, a `--size` that is not `WIDTHxHEIGHT`, and a custom size outside
OpenAI's rules are refused before any request.

`--format gif` asks a GPT Image 2.6 model for an animated GIF, for a new image
or an edit with `--ref`. `--frames` (2-16) and `--frame-duration` (20-2000 ms)
set its frame count and timing; without them the API uses its own defaults of 9
frames at 200 ms. The frame flags need `--format gif`. A GIF takes no `--mask`
and no `--transparent`, and the 2.5 models and Gemini cannot return one; each of
these is refused before any request. OpenAI serves GIF only to organizations
with GIF preview access, and the refusal says so. A dry run reports a GIF's cost
as unknown, because OpenAI publishes no per-frame token count.

`--format svg` goes to Nano Banana 3 by default, which sends
`image_config.task: "svg_layering"`. The answer is a layered SVG, with editable
`<text>` and named `<g>` groups, and a flattened PNG preview; the module writes
both, the preview as the `-2` sibling. It can also layer an existing image
given with `--ref`. Its title fonts come from Google Fonts: the module fetches
each one once, from `fonts.googleapis.com` and `fonts.gstatic.com` only, and
embeds it in the SVG as an `@font-face` with a `data:` source, so the file
fetches nothing when it is opened. A font that cannot be fetched is dropped and
named in the output, and the text falls back. Google bills the task by tokens
without splitting text from image output, so its cost is unknown.

With `--model gpt-image-2.6-sunburst` or `-flare`, the 2.6 model authors a
static SVG on new images only. `--mask`, `--transparent` and the 2.5 models are
refused before any request on either provider.

Neither provider's output is trusted. An SVG that is not UTF-8 or not an SVG
document, or that contains a DOCTYPE, `<script>`, `<foreignObject>`, an
embedding element, an event-handler attribute, an `@import`, or any `href`,
`src` or `url()` that is not a `#fragment`, is refused and nothing is written.
Two things are admitted: an `@font-face` whose every source is a `data:` font,
and a PNG, JPEG or WebP `data:` raster as the `href` of an `<image>` (Nano
Banana 3 paints some layers that way). The call has still been paid for. GPT
Image SVG authoring tokens are billed at a rate this module does not know, so
that cost is reported as unknown too. The `svg` authoring-model option is
never sent.

`--markup <path>` sends an annotation layer with an edit: a transparent PNG,
the same width and height as the first `--ref`, whose circles, arrows and notes
show the model what to change. It needs at least one `--ref` and cannot be
combined with `--mask`. The layer is checked from the file headers before any
request: it must be a PNG with an alpha channel, it must match the first
reference's size (a JPEG reference is measured after its EXIF orientation), the
reference and the layer may hold at most 16,777,216 pixels each, and the layer
file at most 50 MB. With a Gemini key, the edit goes to Nano Banana 3, which takes the
layer as a second image after the one it annotates, with a fixed instruction
naming it as the annotation layer; a live comparison found that as good as
drawing the marks onto a copy. The other Gemini models take no layer, so
markup there is refused.
OpenAI charges nothing extra for it.

### Retired models

`gpt-image-2` and `gpt-image-1.5` are no longer supported. Naming either in
`--model`, `preferredModels` or `disabledModels` fails with an error naming the
replacements, and nothing falls back to them. To migrate:

- `gpt-image-2` → `gpt-image-2.6-sunburst` (the default), or
  `gpt-image-2.6-flare` for speed.
- `gpt-image-1.5` (kept only for transparency) → drop the pin. Transparent
  requests now stay on Sunburst, or on Flare if you pick it.
- A retired ID in `disabledModels` no longer hides anything. Replace it with
  the model you mean to hide, or remove it.

Quality is the default bias. Cost is always reported; `--draft` opts into the
cheapest model that fits, and `--dry-run` prices a decision without spending.
The 2.6 and 2.5 models are billed per token, so they have no per-image price in
`brain image models`. A dry run with a size (`--size`, or an `--aspect` the
command turns into pixels) is priced at the request's quality, `max` unless
stated, from the output-token calculator in OpenAI's image generation guide,
which covers all four models. Prompt and reference-image input tokens come on
top. Without a size, or with `--quality auto`, the estimate reads `null`
(unknown). After a call, the cost is computed from the
token usage the API reported, when it reports any.

Every provider call, the error answer included, is sent and read within ten
minutes and 512 MiB. A provider that stops sending mid-answer fails the call
with `response not complete within 600000 ms`, worth retrying; an answer past
the cap is cancelled as it arrives and fails with `response body exceeds
536870912 bytes`. Both bounds sit well above any real image answer.

## Shape

`--aspect` and `--resolution` work on every model. Gemini takes ten fixed
ratios and 512px/1K/2K/4K directly. Nano Banana 3 adds 1:4, 4:1, 1:8, 8:1 and
8K, and has no 512px; `--resolution` is checked against these buckets before
anything else. OpenAI has no aspect parameter, so a ratio
is converted to exact pixels on its 16-pixel grid inside the 0.65-8.3MP band, up to 3:1.
`--size WxH` is OpenAI-only and routes accordingly.

## Iterating on a Gemini answer

Every Gemini request sends `store: false`, so nothing stays at Google: by
default the Interactions API stores each request and answer, images included,
for 55 days on the paid tier and 1 day on the free tier
([Google's retention rules](https://aistudio.google.com/docs/interactions#data-storage-retention)).
`--keep` stores one answer and reports its `interactionId` in `--json` and on
the output line; `--continue <id>` then edits from it without sending the image
again. A turn that continues is not stored either, unless it also says
`--keep`. Both route to Gemini only, and a layered SVG, being single-turn,
takes neither. A kept interaction can be deleted early through Google's
`delete` method or in AI Studio's logs. `interactionId` is `null` whenever the
answer was not kept.

## A video clip as a reference

`--ref` also takes a video clip (`.mp4`, `.mov`, `.webm`) on Nano Banana 3 and
the 3.1 Flash and Flash Lite models, which Google's guide lists for
video-to-image; Pro and the OpenAI models take none, so routing keeps a clip
off them. The model reads the clip as context for a new image: a thumbnail, a
poster, a still of a moment. A clip up to 12 MB is sent inline; a larger one is
uploaded through the Gemini Files API, sent by its URI and deleted once the
call is over. A clip cannot be the image a mask, a markup layer, an SVG or an
upscale works on.

## Grounding in Google Search

`--search` sends Gemini's `google_search` tool, so the image can use current
facts (a forecast, a score, a recent event). Nano Banana 3 and 3.1 Flash also
search images (`search_types: ["web_search", "image_search"]`); Pro searches
the web only; Flash Lite, the OpenAI models, a layered SVG and an upscale take
no grounding, and `--search` routes around or refuses them. Google bills the
searches apart from the image: the first 5,000 a month (shared across Gemini 3
models) are free, then $14 per 1,000, with a cap of 1,500 a day. The module
cannot know where an account stands in that allowance, so `--json` reports
`grounding.costUsd` as a range from 0 to the full price of the searches the
answer reported (`grounding.searches`), and as `null` when it reported none;
`costUsd` itself is the image alone. `grounding.queries` lists what was
searched, and `grounding.suggestions` the Google Search links Google's terms
require be shown with the result; the human output prints them.

## Upscale

`brain image upscale --ref <path> [--ref …] [--resolution 2K|4K|8K]` sends 1-14
images to Nano Banana 3's direct upsampling (`image_config.task: "upscale"`)
and writes each result beside its image as `<name>-<tier>.png`: `--out` names
the one output when there is one `--ref`, and `--scratch` writes drafts. It
takes no prompt, keeps each image's ratio, and defaults to 2K. Every input is
checked from its header before anything is paid for: 16 to 16,384 px a side,
at most 8192x8192 in all, between 1:8 and 8:1. 8K needs an input of the 2K
tier or more (a long side of 4,096 px, or about 2.1 MP); the API has no 1K to
8K step, so upscale to 2K first. A dry run prices it from Google's token
table: $1.50/M for 1,120 input tokens an image, and $30/M for 1,680, 3,780 or
11,340 output tokens at 2K, 4K or 8K. That is the most it costs, because a
small input reaches a lower tier. After the call the cost comes from the
reported tokens. No OpenAI model upscales.

## Live tests

Unit tests stub `fetch`. The real APIs are exercised by an opt-in suite. The
repository's test preload refuses real network access, and Bun reads
`bunfig.toml` from the working directory, so run the suite from a directory
outside the repository:

```sh
repo="$PWD"; cd "$(mktemp -d)" && \
  BRAIN_IMAGES_LIVE=1 bun test --timeout 30000 "$repo/packages/module-images/tests/live.test.ts"
```

Add `-t gemini-nano-banana-3` to run only one model's cases.

It spends real money and must never run in CI. Every model is tested
separately because they do not share a schema — that suite is what established
that the Nano Banana 2 and Pro models reject `image/png`, and that their bytes arrive in
`steps[].content[]` rather than the documented `output_image`. Neither is in
the vendor documentation. For Nano Banana 3 and the 2.6 and 2.5 models it decodes a transparent PNG and
requires both fully transparent and visible pixels, not just an alpha channel.
It does not require fully opaque pixels, which antialiased renders may lack.

## Environment

Every variable this package reads, and what happens when it is unset. This
table is generated from the package's env chokepoint — the single file allowed
to touch `process.env`.

<!-- env:begin -->

| Variable | What it controls | Unset |
| --- | --- | --- |
| `GEMINI_API_KEY` | API key for Google's image models (the gemini provider's declared apiKeyEnv). Absent key hides that provider's models. | — |
| `GEMINI_BASE_URL` | Override for the Gemini Interactions API endpoint. | https://generativelanguage.googleapis.com/v1beta |
| `OPENAI_API_KEY` | API key for the OpenAI image models (the openai provider's declared apiKeyEnv). Absent key hides that provider's models. | — |
| `OPENAI_BASE_URL` | Override for the OpenAI REST endpoint. | https://api.openai.com/v1 |

Generated from `packages/module-images/src/config/env.ts` by `bun run env-docs`. Edit the descriptor, not this table.
<!-- env:end -->
