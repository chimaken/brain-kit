/**
 * Google's image models ("Nano Banana") over the Interactions API.
 *
 * POST /v1beta/interactions is what Google's image documentation now teaches;
 * the older `models/{id}:generateContent` path still works but has a live bug
 * where `imageConfig.imageSize` is ignored.
 *
 * Two things here come from calling the endpoint rather than reading the docs:
 * the Nano Banana 2 and Pro models reject `image/png` and serve JPEG only, and
 * the bytes arrive inside `steps[].content[]` rather than in the flat
 * `output_image` the API reference describes. Nano Banana 3 serves PNG or JPEG.
 *
 * Auth is the `x-goog-api-key` header, not a query parameter — a key in a URL
 * ends up in logs and proxy history.
 */

import { resolveEnv } from "../config/env.js";
import { providerRelayFetch } from "@schlessera/brain-common/internal/provider-relay";
import { GEMINI_ASPECTS, NANO_BANANA_3_ASPECTS } from "../shape.js";
import {
  ImageProviderError,
  STANDARD_RESOLUTIONS,
  type ModelCapabilities,
  type Provider,
} from "../types.js";
import { jsonBody, providerCall } from "./bounded.js";

/** What every Gemini image model shares: no OpenAI-only parameter, always SynthID. */
const GEMINI_IMAGE = {
  provider: "gemini",
  maskInpainting: false,
  markupGuidance: false,
  complexityControl: false,
  qualityControl: false,
  arbitraryDimensions: false,
  presetSizes: [],
  strongTextRendering: false,
  watermarked: true,
} satisfies Partial<ModelCapabilities>;

const MODELS: ModelCapabilities[] = [
  {
    // The default for every request it can serve: a maintainer decision
    // (2026-12-10, #5779), recorded in `evidence.ts`. Google's image-generation
    // guide and pricing page, read 2026-12-10: PNG or JPEG, up to 14 reference
    // images (at most 4 of them characters), 1K/2K/4K and no 512px.
    id: "gemini-nano-banana-3",
    ...GEMINI_IMAGE,
    summary:
      "Nano Banana 3 — the default; PNG or JPEG, real transparency, 14 references, 1K to 8K, ratios to 8:1",
    // `response_format.background: "transparent"` returns RGBA PNG (#5780).
    transparentBackground: true,
    // 8K is up to 8192x8192 (~67 MP), the guide's upscale input ceiling (#5781).
    maxEdgePx: 8192,
    maxTotalPixels: 67_108_864,
    maxReferenceImages: 14,
    characterConsistency: 4,
    resolutions: ["1K", "2K", "4K", "8K"],
    aspectRatios: NANO_BANANA_3_ASPECTS,
    outputFormats: ["png", "jpeg"],
    // The API answers JPEG for an opaque image unless asked otherwise; the
    // maintainer chose PNG as the default output (2026-12-10, #5779), so a
    // request that states no format asks for it explicitly.
    defaultFormat: "png",
    approxCostUsd1K: 0.0336,
  },
  {
    id: "gemini-3-pro-image",
    ...GEMINI_IMAGE,
    summary:
      "Nano Banana Pro — fallback; 4K and up to 5 characters, but below Flash at twice the price",
    transparentBackground: false,
    maxEdgePx: 3840,
    maxTotalPixels: 8_294_400,
    maxReferenceImages: 6,
    characterConsistency: 5,
    resolutions: STANDARD_RESOLUTIONS,
    aspectRatios: GEMINI_ASPECTS,
    outputFormats: ["jpeg"],
    defaultFormat: "jpeg",
    approxCostUsd1K: 0.134,
  },
  {
    id: "gemini-3.1-flash-image",
    ...GEMINI_IMAGE,
    summary: "Nano Banana 2 — the first Gemini fallback; 10 references, 4 characters, up to 4K",
    transparentBackground: false,
    maxEdgePx: 3840,
    maxTotalPixels: 8_294_400,
    maxReferenceImages: 10,
    characterConsistency: 4,
    resolutions: STANDARD_RESOLUTIONS,
    aspectRatios: GEMINI_ASPECTS,
    outputFormats: ["jpeg"],
    defaultFormat: "jpeg",
    approxCostUsd1K: 0.067,
  },
  {
    id: "gemini-3.1-flash-lite-image",
    ...GEMINI_IMAGE,
    summary: "Nano Banana 2 Lite — the `--draft` tier; cheapest, 1K only, 14 references",
    transparentBackground: false,
    maxEdgePx: 1024,
    maxTotalPixels: 1024 * 1024,
    maxReferenceImages: 14,
    characterConsistency: 0,
    resolutions: STANDARD_RESOLUTIONS,
    aspectRatios: GEMINI_ASPECTS,
    outputFormats: ["jpeg"],
    defaultFormat: "jpeg",
    approxCostUsd1K: 0.0336,
  },
];

/** Per-image price by model and resolution bucket, from Google's pricing page. */
const PRICE: Record<string, Partial<Record<string, number>>> = {
  "gemini-nano-banana-3": { "1K": 0.0336, "2K": 0.0504, "4K": 0.113, "8K": 0.3402 },
  "gemini-3-pro-image": { "1K": 0.134, "2K": 0.134, "4K": 0.24 },
  "gemini-3.1-flash-image": { "512px": 0.045, "1K": 0.067, "2K": 0.101, "4K": 0.151 },
  "gemini-3.1-flash-lite-image": { "1K": 0.0336 },
};

/** The per-image price of a Gemini model at a resolution bucket (1K when unstated). */
export function estimateGeminiCost(
  model: string,
  resolution: string | undefined,
): number | undefined {
  return PRICE[model]?.[resolution ?? "1K"] ?? PRICE[model]?.["1K"];
}

interface InteractionContent {
  type?: string;
  data?: string;
  mime_type?: string;
  text?: string;
}

interface InteractionResponse {
  status?: string;
  /** Documented in the API reference; not populated by the live endpoint. */
  output_image?: { data?: string; mime_type?: string };
  output_text?: string;
  /** What the endpoint really returns: a `thought` step, then `model_output`. */
  steps?: { type?: string; content?: InteractionContent[] }[];
  usage?: Record<string, unknown>;
  errors?: { code?: string; message?: string }[];
}

/**
 * Pull the image and any commentary out of a response.
 *
 * The API reference documents a flat `output_image`, but the live endpoint
 * returns the bytes as an `image` content part inside the `model_output` step
 * instead, alongside a `thought` step whose `signature` runs to hundreds of
 * kilobytes. Both shapes are handled — the documented one first, in case it
 * ever starts appearing, then the one that actually arrives.
 */
function extract(body: InteractionResponse): { image?: InteractionContent; text?: string } {
  if (body.output_image?.data) {
    return {
      image: { data: body.output_image.data, mime_type: body.output_image.mime_type },
      text: body.output_text,
    };
  }
  const parts = (body.steps ?? [])
    .filter((s) => s.type !== "thought")
    .flatMap((s) => s.content ?? []);
  const text =
    body.output_text ||
    parts
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text)
      .join(" ") ||
    undefined;
  return { image: parts.find((c) => c.type === "image" && c.data), text };
}

export const geminiProvider: Provider = {
  id: "gemini",
  apiKeyEnv: "GEMINI_API_KEY",
  models: MODELS,

  async generate(model, req, apiKey) {
    // No annotation layer here (#3785): routing refuses it, and a direct
    // caller must not get an edit that silently ignored its markup.
    if (req.markup) {
      throw new ImageProviderError(
        "Gemini takes no markup layer; use an OpenAI GPT Image 2.6 or 2.5 model.",
        {
          retryable: false,
        },
      );
    }
    const input: Record<string, unknown>[] = [{ type: "text", text: req.prompt }];
    // Editing is the same call with image parts alongside the text. There is no
    // mask concept in this API — routing sends masked work to OpenAI.
    for (const ref of req.references ?? []) {
      input.push({
        type: "image",
        mime_type: ref.mime,
        data: Buffer.from(ref.data).toString("base64"),
      });
    }

    const caps = MODELS.find((m) => m.id === model);
    // Routing refuses these; a direct caller must not get an opaque image, or
    // a 400 from the API, for a transparency it asked for (#5780).
    if (req.transparent && !caps?.transparentBackground) {
      throw new ImageProviderError(
        `${model} returns no transparency; use gemini-nano-banana-3 or an OpenAI GPT Image 2.6 or 2.5 model.`,
        { retryable: false },
      );
    }
    if (req.transparent && req.format === "jpeg") {
      throw new ImageProviderError("JPEG has no alpha channel — ask for png with transparency.", {
        retryable: false,
      });
    }

    const responseFormat: Record<string, unknown> = { type: "image" };
    // A model whose default is not the API's own JPEG asks for it by name.
    const defaultFormat = caps?.defaultFormat;
    const format = req.format ?? (defaultFormat === "jpeg" ? undefined : defaultFormat);
    if (format) responseFormat.mime_type = `image/${format}`;
    if (req.transparent) responseFormat.background = "transparent";
    if (req.aspect) responseFormat.aspect_ratio = req.aspect;
    if (req.resolution) responseFormat.image_size = req.resolution;

    // Without the key, the host's metered relay adds it (#1673).
    const res = await providerCall(
      "Gemini",
      providerRelayFetch("gemini", "GEMINI_API_KEY") ?? fetch,
      `${resolveEnv().geminiBaseUrl}/interactions`,
      {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ model, input, response_format: responseFormat }),
      },
    );

    if (!res.ok) {
      let message = `${res.status} ${res.statusText}`;
      try {
        const body = jsonBody(res) as { error?: { message?: string; status?: string } };
        if (body.error?.message) message = body.error.message;
      } catch {
        /* non-JSON error body */
      }
      throw new ImageProviderError(
        `Gemini: ${message}${res.status === 429 ? " (rate limit or quota — RESOURCE_EXHAUSTED)" : ""}`,
        { retryable: res.status === 429 || res.status >= 500, status: res.status },
      );
    }

    const body = jsonBody(res) as InteractionResponse;
    const { image, text } = extract(body);

    // A refusal comes back as HTTP 200 with no image part, so a status-code
    // check alone silently yields nothing.
    if (!image?.data) {
      const why = body.errors
        ?.map((e) => e.message ?? e.code)
        .filter(Boolean)
        .join("; ");
      throw new ImageProviderError(
        `Gemini returned no image${body.status ? ` (status: ${body.status})` : ""}` +
          `${why ? ` — ${why}` : ""}${text ? ` — model said: ${text}` : ""}`,
        { retryable: false },
      );
    }

    return {
      images: [
        {
          data: Uint8Array.from(Buffer.from(image.data, "base64")),
          mime: image.mime_type ?? "image/jpeg",
        },
      ],
      provider: "gemini",
      model,
      costUsd: estimateGeminiCost(model, req.resolution),
      costIsEstimate: true,
      usage: body.usage,
      note: text,
    };
  },
};
