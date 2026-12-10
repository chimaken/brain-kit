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
import { hardMask, hardMaskProblem } from "../hard-mask.js";
import { markupProblem } from "../markup.js";
import { staticSvgProblem } from "../svg.js";
import { embedGoogleFonts } from "../svg-fonts.js";
import { INLINE_VIDEO_MAX_BYTES, isVideo, uploadVideo, type UploadedVideo } from "../video.js";
import {
  estimateUpscaleCost,
  MAX_UPSCALE_INPUTS,
  UPSCALE_MODEL,
  UPSCALE_RESOLUTIONS,
  upscaleProblem,
  type UpscaleResolution,
} from "../upscale.js";
import {
  ImageProviderError,
  STANDARD_RESOLUTIONS,
  type ImageInput,
  type Grounding,
  type ImageRequest,
  type ModelCapabilities,
  type SearchType,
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
  svgFromReferences: false,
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
      "Nano Banana 3 — the default; PNG, JPEG or layered SVG, real transparency, hard masks and markup, 14 references, 1K to 8K, ratios to 8:1",
    // `response_format.background: "transparent"` returns RGBA PNG (#5780).
    transparentBackground: true,
    // 8K is up to 8192x8192 (~67 MP), the guide's upscale input ceiling (#5781).
    maxEdgePx: 8192,
    maxTotalPixels: 67_108_864,
    maxReferenceImages: 14,
    characterConsistency: 4,
    thinkingLevels: ["minimal", "medium", "high"],
    searchTypes: ["web_search", "image_search"],
    videoReferences: true,
    resolutions: ["1K", "2K", "4K", "8K"],
    aspectRatios: NANO_BANANA_3_ASPECTS,
    // A hard mask: base image plus a binary mask, both tagged (#5786).
    maskInpainting: true,
    // A markup layer, read as a second image with an instruction (#5787).
    markupGuidance: true,
    // svg is `image_config.task: "svg_layering"`: an editable layered SVG
    // and its flattened PNG preview (#5784).
    outputFormats: ["png", "jpeg", "svg"],
    svgFromReferences: true,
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
    // Google's thinking-level table does not list Pro.
    thinkingLevels: [],
    // Web search only: the guide lists Image Search for NB3 and 3.1 Flash.
    searchTypes: ["web_search"],
    // The guide's video-to-image list does not include Pro.
    videoReferences: false,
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
    thinkingLevels: ["minimal", "high"],
    searchTypes: ["web_search", "image_search"],
    videoReferences: true,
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
    thinkingLevels: ["minimal", "high"],
    // "Grounding with Google Search is not supported" on Flash Lite.
    searchTypes: [],
    videoReferences: true,
    resolutions: STANDARD_RESOLUTIONS,
    aspectRatios: GEMINI_ASPECTS,
    outputFormats: ["jpeg"],
    defaultFormat: "jpeg",
    approxCostUsd1K: 0.0336,
  },
];

/** Marks a video block whose clip is uploaded just before the call (#5790). */
const TO_UPLOAD = Symbol("upload");

/**
 * What Nano Banana 3 is told about a markup layer (#5787). The wording is the
 * one that made the edit, drew no mark and left the rest alone in the live
 * comparison of 2026-12-10, recorded on the issue.
 */
const MARKUP_INSTRUCTION =
  "Image 2 is a transparent annotation layer the exact size of image 1; its strokes and " +
  "notes mark places in image 1. Edit image 1 as the marks indicate. Do not draw the marks " +
  "into the result.";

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

/**
 * Per-million-token rates, from Google's pricing page (read 2026-12-10): input
 * (text, image and video), text and thinking output, and image output. Only
 * Nano Banana 3's are listed; the other models keep their per-image price.
 */
const TOKEN_RATES: Record<string, { input: number; textOut: number; imageOut: number }> = {
  "gemini-nano-banana-3": { input: 1.5, textOut: 7.5, imageOut: 30 },
};

interface ModalityTokens {
  modality?: unknown;
  tokens?: unknown;
}

/**
 * What a call cost, from the token counts the response reported and the
 * published token rates (#5782). `undefined` when a count the price needs is
 * missing, or the model has no rate here: an unknown cost stays unknown, never
 * a per-image guess. List price, before any cached-input discount, so it errs
 * high.
 */
export function geminiCostFromUsage(model: string, usage: unknown): number | undefined {
  const rates = TOKEN_RATES[model];
  if (!rates || typeof usage !== "object" || usage === null) return undefined;
  const u = usage as {
    total_input_tokens?: unknown;
    total_output_tokens?: unknown;
    total_thought_tokens?: unknown;
    output_tokens_by_modality?: unknown;
  };
  const input = u.total_input_tokens;
  const output = u.total_output_tokens;
  const byModality = u.output_tokens_by_modality;
  if (typeof input !== "number" || typeof output !== "number" || !Array.isArray(byModality)) {
    return undefined;
  }
  let imageOut = 0;
  for (const entry of byModality as ModalityTokens[]) {
    if (entry?.modality !== "image") continue;
    if (typeof entry.tokens !== "number") return undefined;
    imageOut += entry.tokens;
  }
  // Thinking tokens are counted apart from `total_output_tokens` and billed
  // at the text output rate; a model that did not think reports none.
  const thought = typeof u.total_thought_tokens === "number" ? u.total_thought_tokens : 0;
  const textOut = output - imageOut + thought;
  return (input * rates.input + textOut * rates.textOut + imageOut * rates.imageOut) / 1_000_000;
}

interface InteractionContent {
  type?: string;
  data?: string;
  mime_type?: string;
  text?: string;
}

interface InteractionResponse {
  /** The interaction's ID; continuable only when the request stored it. */
  id?: string;
  status?: string;
  /** Documented in the API reference; not populated by the live endpoint. */
  output_image?: { data?: string; mime_type?: string };
  output_text?: string;
  /** What the endpoint really returns: a `thought` step, then `model_output`. */
  steps?: {
    type?: string;
    content?: InteractionContent[];
    /** A `google_search_call` step's queries (#5789). */
    arguments?: { queries?: unknown };
    /** A `google_search_result` step's `search_suggestions` HTML (#5789). */
    result?: { search_suggestions?: unknown }[];
  }[];
  usage?: Record<string, unknown>;
  errors?: { code?: string; message?: string }[];
}

/**
 * Pull the images and any commentary out of a response.
 *
 * The API reference documents a flat `output_image`, but the live endpoint
 * returns the bytes as `image` content parts inside the `model_output` steps
 * instead, alongside a `thought` step whose `signature` runs to hundreds of
 * kilobytes. Both shapes are handled — the documented one first, in case it
 * ever starts appearing, then the one that actually arrives.
 *
 * Layer decomposition, segmentation, upscale and layered SVG answer with
 * several image parts, in z-order; every one is kept, in order (#5782).
 */
type ImagePart = InteractionContent & { data: string };

function extract(body: InteractionResponse): { images: ImagePart[]; text?: string } {
  if (body.output_image?.data) {
    return {
      images: [{ data: body.output_image.data, mime_type: body.output_image.mime_type }],
      text: body.output_text,
    };
  }
  // Only the answer: a layered SVG also brings `processing_call` and
  // `processing_result` steps (seen live, #5784), and a `thought` step may
  // carry draft images. A step with no type is read as the answer.
  const parts = (body.steps ?? [])
    .filter((s) => s.type === undefined || s.type === "model_output")
    .flatMap((s) => s.content ?? []);
  const text =
    body.output_text ||
    parts
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text)
      .join(" ") ||
    undefined;
  return {
    images: parts.filter((c): c is ImagePart => c.type === "image" && Boolean(c.data)),
    text,
  };
}

export const geminiProvider: Provider = {
  id: "gemini",
  apiKeyEnv: "GEMINI_API_KEY",
  models: MODELS,

  async generate(model, req, apiKey) {
    const caps = MODELS.find((m) => m.id === model);
    // Only Nano Banana 3 reads a markup layer (#5787); routing refuses it
    // elsewhere, and a direct caller must not get an edit that silently
    // ignored its markup (#3785). The checks are the ones OpenAI's take.
    if (req.markup) {
      const problem = caps?.markupGuidance
        ? markupProblem(req.markup, req.references?.[0])
        : `${model} takes no markup layer; use gemini-nano-banana-3 or an OpenAI GPT Image 2.6 or 2.5 model.`;
      if (problem) throw new ImageProviderError(problem, { retryable: false });
    }
    // Routing keeps a mask off a model or base that cannot take it; a direct
    // caller must not get an edit that silently ignored its mask (#5786).
    if (req.mask) {
      const problem = caps?.maskInpainting
        ? hardMaskProblem(req.mask, req.references?.[0])
        : `${model} takes no mask; gemini-nano-banana-3 takes a hard mask.`;
      if (problem) throw new ImageProviderError(problem, { retryable: false });
    }
    // A video reference goes only where the guide lists it, and only as
    // context: never as the image a mask, markup, SVG or upscale works on (#5790).
    const videos = (req.references ?? []).filter(isVideo);
    if (videos.length > 0) {
      if (!caps?.videoReferences) {
        throw new ImageProviderError(
          `${model} takes no video reference; gemini-nano-banana-3 does.`,
          { retryable: false },
        );
      }
      if (req.mask || req.markup || req.format === "svg" || req.upscale) {
        throw new ImageProviderError(
          "A video reference is context for a new image; it takes no mask, markup, SVG or upscale.",
          { retryable: false },
        );
      }
    }
    // A clip over the inline limit is uploaded just before the call (#5790).
    const part = (ref: ImageInput): Record<string | symbol, unknown> =>
      !isVideo(ref)
        ? image(ref)
        : ref.data.byteLength > INLINE_VIDEO_MAX_BYTES
          ? { type: "video", mime_type: ref.mime, [TO_UPLOAD]: ref }
          : { type: "video", mime_type: ref.mime, data: Buffer.from(ref.data).toString("base64") };
    const image = (ref: ImageInput, referenceType?: "base_image" | "mask") => ({
      type: "image",
      mime_type: ref.mime,
      data: Buffer.from(ref.data).toString("base64"),
      ...(referenceType
        ? { annotations: [{ type: "image_metadata", reference_type: referenceType }] }
        : {}),
    });
    // Editing is the same call with image parts alongside the text. A hard
    // mask follows Google's guide: the base image, then the converted mask,
    // each tagged, then the instruction (#5786).
    //
    // A markup layer goes as the second image, after the one it annotates,
    // with an instruction that says so: in a live comparison this matched
    // Google's composite approach without decoding the reference (#5787).
    const [first, ...rest] = req.references ?? [];
    const upscaleTo = req.upscale ? upscaleResolution(model, req) : undefined;
    const input: Record<string, unknown>[] = upscaleTo
      ? // Images alone: the task refuses any text (#5785).
        (req.references ?? []).map((ref) => image(ref))
      : req.mask
        ? [
            image(first, "base_image"),
            image({ data: hardMask(req.mask), mime: "image/png" }, "mask"),
            { type: "text", text: req.prompt },
            ...rest.map((ref) => image(ref)),
          ]
        : req.markup
          ? [
              image(first),
              image(req.markup),
              { type: "text", text: `${MARKUP_INSTRUCTION}\n\n${req.prompt}` },
              ...rest.map((ref) => image(ref)),
            ]
          : [{ type: "text", text: req.prompt }, ...(req.references ?? []).map((ref) => part(ref))];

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
    const svg = req.format === "svg";
    // Grounding is a tool, and neither a layered SVG nor an upscale takes
    // tools; Flash Lite has no grounding at all (#5789).
    if (req.search && (svg || req.upscale || !caps?.searchTypes.length)) {
      throw new ImageProviderError(
        svg || req.upscale
          ? "Google Search grounding takes no layered SVG or upscale; drop --search."
          : `${model} takes no Google Search grounding; gemini-nano-banana-3 does.`,
        { retryable: false },
      );
    }
    // A layered SVG is single-turn, so it neither continues nor is continued.
    if (svg && (req.continueFrom || req.keep)) {
      throw new ImageProviderError(
        "A layered SVG is single-turn: it cannot continue an interaction or be kept for one.",
        { retryable: false },
      );
    }
    if (svg && !caps?.outputFormats.includes("svg")) {
      throw new ImageProviderError(
        `${model} makes no SVG; gemini-nano-banana-3 makes a layered one.`,
        { retryable: false },
      );
    }
    if (svg && req.transparent) {
      throw new ImageProviderError(
        "A layered SVG has no transparent-background option. Drop transparency, or ask for png.",
        { retryable: false },
      );
    }
    if (req.thinking && !caps?.thinkingLevels.includes(req.thinking)) {
      throw new ImageProviderError(
        `${model} does not take thinking level ${req.thinking}` +
          `${caps?.thinkingLevels.length ? ` (it takes ${caps.thinkingLevels.join(", ")})` : ""}; ` +
          `gemini-nano-banana-3 takes minimal, medium and high.`,
        { retryable: false },
      );
    }

    const responseFormat: Record<string, unknown> = upscaleTo
      ? { type: "image", mime_type: "image/png", image_size: upscaleTo }
      : { type: "image" };
    // A model whose default is not the API's own JPEG asks for it by name.
    const defaultFormat = caps?.defaultFormat;
    const format = req.format ?? (defaultFormat === "jpeg" ? undefined : defaultFormat);
    // A layered SVG is asked for as a task, not a mime type (#5784).
    if (format && format !== "svg") responseFormat.mime_type = `image/${format}`;
    if (req.transparent) responseFormat.background = "transparent";
    if (req.aspect && !upscaleTo) responseFormat.aspect_ratio = req.aspect;
    if (req.resolution && !upscaleTo) responseFormat.image_size = req.resolution;

    // Without the key, the host's metered relay adds it (#1673).
    const send = providerRelayFetch("gemini", "GEMINI_API_KEY") ?? fetch;
    const uploads: UploadedVideo[] = [];
    let res: Awaited<ReturnType<typeof providerCall>>;
    try {
      for (const block of input as Record<string | symbol, unknown>[]) {
        const clip = block[TO_UPLOAD] as ImageInput | undefined;
        if (!clip) continue;
        const uploaded = await uploadVideo(clip, resolveEnv().geminiBaseUrl, apiKey, send);
        uploads.push(uploaded);
        delete block[TO_UPLOAD];
        block.uri = uploaded.uri;
      }
      res = await sendInteraction();
    } finally {
      // Nothing this call uploaded outlives it.
      for (const uploaded of uploads) await uploaded.remove();
    }
    async function sendInteraction() {
      return providerCall("Gemini", send, `${resolveEnv().geminiBaseUrl}/interactions`, {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          input,
          response_format: responseFormat,
          // Nothing stays at Google unless --keep asked for it (#5788).
          store: req.keep === true,
          ...(req.continueFrom ? { previous_interaction_id: req.continueFrom } : {}),
          ...(req.search ? { tools: [searchTool(caps?.searchTypes ?? [])] } : {}),
          // Unset, nothing is sent and the API's own default applies (#5783).
          ...(req.thinking || svg || upscaleTo
            ? {
                generation_config: {
                  ...(req.thinking ? { thinking_level: req.thinking } : {}),
                  ...(svg ? { image_config: { task: "svg_layering" } } : {}),
                  ...(upscaleTo ? { image_config: { task: "upscale" } } : {}),
                },
              }
            : {}),
        }),
      });
    }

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
    const { images, text } = extract(body);

    // A refusal comes back as HTTP 200 with no image part, so a status-code
    // check alone silently yields nothing.
    if (images.length === 0) {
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

    const decoded: { data: Uint8Array; mime: string }[] = images.map((image) => ({
      data: Uint8Array.from(Buffer.from(image.data, "base64")),
      mime: image.mime_type ?? "image/jpeg",
    }));
    const notes = text ? [text] : [];
    for (const image of decoded) {
      if (image.mime !== "image/svg+xml") continue;
      const checked = await staticLayeredSvg(image.data);
      image.data = checked.data;
      if (checked.dropped.length) {
        notes.push(`web font not embedded, text falls back: ${checked.dropped.join("; ")}`);
      }
    }

    return {
      images: decoded,
      provider: "gemini",
      model,
      // The reported tokens price every answer they cover, thinking included:
      // measured on 2026-12-10, a 1K image thought 209 tokens at minimal and
      // 1,639 at high, a third over the per-image price (#5783). Without them
      // one image falls back to the published per-image price, and several
      // (layers, an SVG and its preview) stay unknown (#5782).
      // An upscale without them is priced at its tier, an upper bound (#5785).
      costUsd:
        geminiCostFromUsage(model, body.usage) ??
        (upscaleTo
          ? estimateUpscaleCost(images.length, upscaleTo)
          : images.length === 1
            ? estimateGeminiCost(model, req.resolution)
            : undefined),
      costIsEstimate: true,
      usage: body.usage,
      note: notes.length ? notes.join(" — ") : undefined,
      // Only a stored interaction can be continued, so only it is reported.
      interactionId: req.keep && body.id ? body.id : undefined,
      grounding: req.search ? grounding(body) : undefined,
    };
  },
};

/**
 * The Google Search tool (#5789): web search alone is the bare tool; a model
 * with Image Search asks for both, as the guide shows.
 */
function searchTool(types: readonly SearchType[]): Record<string, unknown> {
  return types.includes("image_search")
    ? { type: "google_search", search_types: [...types] }
    : { type: "google_search" };
}

/**
 * One grounded search beyond the free 5,000 a month shared across Gemini 3
 * models: $14 per 1,000, from Google's pricing page (read 2026-12-10).
 */
export const GROUNDING_USD_PER_SEARCH = 0.014;

/** A chip in Google's `search_suggestions` snippet: a link whose text is the query. */
const SUGGESTION_LINK =
  /<a\b[^>]*\bhref="(https:\/\/www\.google\.com\/search\?[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;

/** What a grounded answer searched for, what it cost in searches, and what must be shown. */
function grounding(body: InteractionResponse): Grounding {
  const queries: string[] = [];
  const suggestionsHtml: string[] = [];
  for (const step of body.steps ?? []) {
    if (step.type === "google_search_call" && Array.isArray(step.arguments?.queries)) {
      for (const q of step.arguments.queries) if (typeof q === "string") queries.push(q);
    }
    if (step.type === "google_search_result") {
      for (const r of step.result ?? []) {
        if (typeof r?.search_suggestions === "string") suggestionsHtml.push(r.search_suggestions);
      }
    }
  }
  const suggestions = suggestionsHtml.flatMap((html) =>
    [...html.matchAll(SUGGESTION_LINK)].map(([, url, text]) => ({
      query: text
        .replace(/<[^>]*>/g, "")
        .replace(/\s+/g, " ")
        .trim(),
      url: url.replace(/&amp;/g, "&"),
    })),
  );
  const counts =
    (body.usage?.grounding_tool_count as { type?: unknown; count?: unknown }[] | undefined) ??
    undefined;
  const searches = Array.isArray(counts)
    ? counts
        .filter((c) => c?.type === "google_search" && typeof c.count === "number")
        .reduce((sum, c) => sum + (c.count as number), 0)
    : null;
  return { queries, searches, suggestions, suggestionsHtml };
}

/**
 * The tier an upscale request asks for, or a refusal before any request
 * (#5785): only Nano Banana 3 upscales, 1-14 images that each pass the
 * guide's size rules, with nothing the task refuses.
 */
function upscaleResolution(model: string, req: ImageRequest): UpscaleResolution {
  const refuse = (message: string): never => {
    throw new ImageProviderError(message, { retryable: false });
  };
  if (model !== UPSCALE_MODEL) refuse(`${model} does not upscale; ${UPSCALE_MODEL} does.`);
  const resolution = req.resolution ?? "2K";
  if (!(UPSCALE_RESOLUTIONS as readonly string[]).includes(resolution)) {
    refuse(`Upscale goes to 2K, 4K or 8K, not ${resolution}.`);
  }
  const count = req.references?.length ?? 0;
  if (count === 0 || count > MAX_UPSCALE_INPUTS) {
    refuse(`Upscale takes 1 to ${MAX_UPSCALE_INPUTS} images; got ${count}.`);
  }
  if (req.aspect || req.mask || req.markup || req.transparent || req.thinking || req.format) {
    refuse(
      "Upscale keeps each image's ratio and takes no aspect, mask, markup, transparency, thinking level or format.",
    );
  }
  for (const ref of req.references ?? []) {
    const problem = upscaleProblem(ref, resolution as UpscaleResolution);
    if (problem) refuse(problem);
  }
  return resolution as UpscaleResolution;
}

/**
 * A layered SVG made safe to write, or a refusal (#5784): its Google web
 * fonts are embedded, then the whole document must pass the static check
 * every SVG in the brain passes. The call has been paid for either way.
 */
async function staticLayeredSvg(
  data: Uint8Array,
): Promise<{ data: Uint8Array; dropped: string[] }> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new ImageProviderError("Gemini returned an SVG that is not UTF-8; nothing was written.", {
      retryable: false,
    });
  }
  const fonts = await embedGoogleFonts(text);
  const problem = staticSvgProblem(fonts.svg);
  if (problem) {
    throw new ImageProviderError(
      `Gemini returned an SVG that is not static (${problem}); nothing was written. Ask again, or ask for png.`,
      { retryable: false },
    );
  }
  return { data: new TextEncoder().encode(fonts.svg), dropped: fonts.dropped };
}
