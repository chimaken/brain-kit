/**
 * Provider routing.
 *
 * The rules below are capability rules, not taste. Each one exists because a
 * model either *cannot* do the thing (the API rejects it) or because the vendor
 * documents a guarantee the other side does not make. Where neither is true —
 * "draw me a nice picture" — there is no defensible automatic answer, so the
 * router says so and the caller asks the user rather than quietly spending
 * their money on a coin flip.
 *
 * Quality is the default bias: when a rule admits several models, the most
 * capable one wins, not the cheapest. Cost is reported, never optimised for
 * behind the user's back.
 */

import { DEFAULT_PREFERENCE, DRAFT_MODEL, POLICY_PREFERENCE } from "./evidence.js";
import { hardMaskProblem } from "./hard-mask.js";
import { isRetiredModel, retiredModelMessage } from "./retired.js";
import {
  GEMINI_ASPECTS,
  isValidOpenAiSize,
  NANO_BANANA_3_ASPECTS,
  OPENAI_LIMITS,
  parseAspect,
} from "./shape.js";
import type { ImageRequest, ModelCapabilities, ProviderId } from "./types.js";

interface RoutingInput {
  request: ImageRequest;
  /** Models whose provider has an API key present. */
  available: ModelCapabilities[];
  /** Caller pinned a provider or model explicitly. */
  pinnedProvider?: ProviderId;
  pinnedModel?: string;
  /** Configured tie-break order; wins over the evidence-based default. */
  preferredModels?: string[];
  /** Hints the caller extracted from the user's intent. */
  intent?: {
    /** The image is mostly type — a poster, a diagram, a menu. */
    textInImage?: boolean;
    /** Recurring characters must look the same across images. */
    characterConsistency?: boolean;
    /** Output must not carry a provider watermark. */
    noWatermark?: boolean;
    /** A draft; cost matters more than fidelity. */
    draft?: boolean;
  };
}

export type RoutingDecision =
  | { kind: "resolved"; model: ModelCapabilities; reason: string }
  | { kind: "ambiguous"; candidates: ModelCapabilities[]; reason: string }
  | { kind: "impossible"; reason: string };

function byCapability(models: ModelCapabilities[], pred: (m: ModelCapabilities) => boolean) {
  return models.filter(pred);
}

/** Most capable first: documented guarantees, then price as the tie-break. */
function strongestFirst(models: ModelCapabilities[]): ModelCapabilities[] {
  return [...models].sort((a, b) => {
    const score = (m: ModelCapabilities) =>
      (m.characterConsistency > 0 ? 2 : 0) + (m.strongTextRendering ? 1 : 0);
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    // Pricier ≈ stronger tier within a family; an unknown price ranks as neither.
    return (b.approxCostUsd1K ?? 0) - (a.approxCostUsd1K ?? 0);
  });
}

/**
 * The pool in the order a free choice takes it: the configured preference,
 * then the default policy, then anything neither names. Every branch that
 * picks from a pool of several goes through this, so a mask or a transparent
 * background still lands on the default model rather than on whichever model
 * a capability filter happened to leave first.
 */
function inPreferenceOrder(
  pool: ModelCapabilities[],
  preferred: readonly string[],
): ModelCapabilities[] {
  const order = [...preferred, ...DEFAULT_PREFERENCE];
  const rank = (m: ModelCapabilities) => {
    const i = order.indexOf(m.id);
    return i === -1 ? order.length : i;
  };
  const unranked = strongestFirst(pool.filter((m) => rank(m) === order.length));
  return [
    ...pool.filter((m) => rank(m) < order.length).sort((a, b) => rank(a) - rank(b)),
    ...unranked,
  ];
}

const money = (usd: number | null) =>
  usd === null ? "an unpublished per-image price" : `about $${usd.toFixed(3)}`;

export function route(input: RoutingInput): RoutingDecision {
  const { request: req, available, intent = {} } = input;

  if (available.length === 0) {
    return {
      kind: "impossible",
      reason:
        "No image provider is configured. Set OPENAI_API_KEY or GEMINI_API_KEY " +
        "(both are optional; each unlocks its own models).",
    };
  }

  let pool = available;
  const preferred = input.preferredModels ?? [];

  // A retired model named anywhere is a migration error, never a silent
  // substitute: the caller chose it on purpose and should choose again.
  if (input.pinnedModel && isRetiredModel(input.pinnedModel)) {
    return { kind: "impossible", reason: retiredModelMessage(input.pinnedModel, "--model") };
  }
  const retiredPreference = preferred.find(isRetiredModel);
  if (retiredPreference) {
    return {
      kind: "impossible",
      reason: retiredModelMessage(retiredPreference, "preferredModels"),
    };
  }

  if (input.pinnedModel) {
    const picked = pool.find((m) => m.id === input.pinnedModel);
    if (!picked) {
      return {
        kind: "impossible",
        reason: `Model "${input.pinnedModel}" is not available. Available: ${pool.map((m) => m.id).join(", ")}`,
      };
    }
    // A pin chooses the model; it does not exempt the request from what the
    // model can do. The hard filters below still run on the one-model pool, so
    // a pinned model with an impossible request fails here, not at the API.
    pool = [picked];
  }
  if (input.pinnedProvider) {
    pool = pool.filter((m) => m.provider === input.pinnedProvider);
    if (pool.length === 0) {
      return {
        kind: "impossible",
        reason: `Provider "${input.pinnedProvider}" has no API key set.`,
      };
    }
  }

  // --- Hard capability filters. Each removes models that would fail outright.

  // A size that is not WIDTHxHEIGHT would otherwise skip the size rules below
  // and reach the provider as-is, to fail there after routing said yes.
  if (req.size && req.size !== "auto" && !/^\d+x\d+$/.test(req.size)) {
    return {
      kind: "impossible",
      reason: `--size "${req.size}" is not WIDTHxHEIGHT in pixels (e.g. 1536x864), or auto.`,
    };
  }

  // Nano Banana 3 takes a hard mask on a base image it can edit (#5786); the
  // OpenAI models take any mask their own checks accept. A base Nano Banana 3
  // cannot take keeps the request on OpenAI rather than failing at the API.
  if (req.mask) {
    const hardMaskIssue = hardMaskProblem(req.mask, req.references?.[0]);
    const masked = byCapability(
      pool,
      (m) => m.maskInpainting && (m.provider !== "gemini" || hardMaskIssue === null),
    );
    if (masked.length === 0) {
      const onlyHardMask = pool.some((m) => m.maskInpainting) && hardMaskIssue !== null;
      return {
        kind: "impossible",
        reason: onlyHardMask
          ? `${hardMaskIssue}${
              (req.references?.length ?? 0) === 0
                ? ""
                : input.pinnedModel
                  ? " Pin an OpenAI GPT Image model instead; they take other sizes."
                  : " The OpenAI GPT Image models take other sizes (set OPENAI_API_KEY)."
            }`
          : "Masked inpainting needs gemini-nano-banana-3 or an OpenAI image model — the other " +
            "Gemini models have no mask concept, only prompt-described edits. Set GEMINI_API_KEY " +
            "or OPENAI_API_KEY, or drop the mask and describe the change in words.",
      };
    }
    pool = masked;
  }

  // A markup layer annotates the first reference image and replaces a mask
  // rather than joining one (#3785). Only OpenAI's 2.5 and 2.6 models take it.
  if (req.markup) {
    if (req.mask) {
      return {
        kind: "impossible",
        reason:
          "--markup and --mask are exclusive: the markup layer guides the whole edit. Drop one of them.",
      };
    }
    if ((req.references?.length ?? 0) === 0) {
      return {
        kind: "impossible",
        reason: "--markup annotates the first --ref image; add one with --ref.",
      };
    }
    const marked = byCapability(pool, (m) => m.markupGuidance);
    if (marked.length === 0) {
      return {
        kind: "impossible",
        reason:
          "Markup-guided edits need gemini-nano-banana-3 or an OpenAI GPT Image 2.6 or 2.5 model — " +
          "the other Gemini models take no annotation layer. Set GEMINI_API_KEY or OPENAI_API_KEY, " +
          "or drop --markup and describe the change in words.",
      };
    }
    pool = marked;
  }

  // Complexity is a GPT Image 2.6 parameter. A stated one on any other model
  // would be dropped or rejected by the API, so it narrows or refuses here.
  if (req.complexity) {
    const capable = byCapability(pool, (m) => m.complexityControl);
    if (capable.length === 0) {
      const named = available.filter((m) => m.complexityControl).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `--complexity is a GPT Image 2.6 setting, and no model in this request takes it` +
          `${input.pinnedModel ? ` (${input.pinnedModel} does not)` : ""}. Use ` +
          `${named.length ? named.join(" or ") : "gpt-image-2.6-sunburst or gpt-image-2.6-flare (set OPENAI_API_KEY)"}, ` +
          `or drop --complexity.`,
      };
    }
    pool = capable;
  }

  // A quality tier is an OpenAI parameter. Gemini has none, so a stated one
  // narrows to the models that take it rather than being dropped (#5779).
  if (req.quality) {
    const capable = byCapability(pool, (m) => m.qualityControl);
    if (capable.length === 0) {
      const named = available.filter((m) => m.qualityControl).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `--quality is an OpenAI GPT Image setting, and no model in this request takes it` +
          `${input.pinnedModel ? ` (${input.pinnedModel} does not)` : ""}. Use ` +
          `${named.length ? named.join(" or ") : "gpt-image-2.6-sunburst or gpt-image-2.6-flare (set OPENAI_API_KEY)"}, ` +
          `or drop --quality.`,
      };
    }
    pool = capable;
  }

  // A video reference is context on the models the guide lists (#5790); it is
  // never the image a mask, markup or SVG works on.
  if (req.references?.some((ref) => ref.mime.startsWith("video/"))) {
    if (req.mask || req.markup || req.format === "svg") {
      return {
        kind: "impossible",
        reason:
          "A video reference is context for a new image: it takes no mask, markup or SVG. Use an image --ref for those.",
      };
    }
    const watching = byCapability(pool, (m) => m.videoReferences);
    if (watching.length === 0) {
      const named = available.filter((m) => m.videoReferences).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `A video --ref needs a model that takes video` +
          `${input.pinnedModel ? ` (${input.pinnedModel} does not)` : ""}. Use ` +
          `${named.length ? named.join(" or ") : "gemini-nano-banana-3 (set GEMINI_API_KEY)"}.`,
      };
    }
    pool = watching;
  }

  // Google Search grounding is a Gemini tool, on the models that list it
  // (#5789); a layered SVG takes no tools.
  if (req.search) {
    if (req.format === "svg") {
      return {
        kind: "impossible",
        reason: "A layered SVG takes no Google Search grounding: drop --search, or ask for png.",
      };
    }
    const grounded = byCapability(pool, (m) => m.searchTypes.length > 0);
    if (grounded.length === 0) {
      const named = available.filter((m) => m.searchTypes.length > 0).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `--search grounds a Gemini image in Google Search, and no model in this request takes it` +
          `${input.pinnedModel ? ` (${input.pinnedModel} does not)` : ""}. Use ` +
          `${named.length ? named.join(" or ") : "gemini-nano-banana-3 (set GEMINI_API_KEY)"}, ` +
          `or drop --search.`,
      };
    }
    pool = grounded;
  }

  // A kept or continued interaction is a Gemini API feature (#5788); a layered
  // SVG is single-turn, so it takes neither.
  if (req.keep || req.continueFrom) {
    const flag = req.continueFrom ? "--continue" : "--keep";
    if (req.format === "svg") {
      return {
        kind: "impossible",
        reason: `A layered SVG is single-turn: drop ${flag}, or ask for png.`,
      };
    }
    const gemini = byCapability(pool, (m) => m.provider === "gemini");
    if (gemini.length === 0) {
      return {
        kind: "impossible",
        reason:
          `${req.continueFrom ? "--continue continues" : "--keep keeps"} a Gemini interaction, and no model in this request is a Gemini model` +
          `${input.pinnedModel ? ` (${input.pinnedModel} is not)` : ""}. Set GEMINI_API_KEY, ` +
          `or drop ${flag}.`,
      };
    }
    pool = gemini;
  }

  // A thinking level is a Gemini setting, and each model takes its own set of
  // them (#5783): a stated one narrows to the models that take that level.
  if (req.thinking) {
    const level = req.thinking;
    const capable = byCapability(pool, (m) => m.thinkingLevels.includes(level));
    if (capable.length === 0) {
      const named = available.filter((m) => m.thinkingLevels.includes(level)).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `--thinking ${level} is a Gemini setting, and no model in this request takes it` +
          `${input.pinnedModel ? ` (${input.pinnedModel} does not)` : ""}. Use ` +
          `${named.length ? named.join(" or ") : "gemini-nano-banana-3 (set GEMINI_API_KEY)"}, ` +
          `or drop --thinking.`,
      };
    }
    pool = capable;
  }

  // GPT Image 2.6 GIF output has no masks, and transparency is documented
  // for png and webp only (#3783): refuse rather than let the API decide.
  if (req.format === "gif" && req.mask) {
    return {
      kind: "impossible",
      reason:
        "GIF output takes no mask. Drop --mask and describe the change in the prompt, or ask for png or webp.",
    };
  }
  if (req.format === "gif" && req.transparent) {
    return {
      kind: "impossible",
      reason:
        "A transparent background is documented for png and webp only, not GIF. Drop --transparent, or ask for png or webp.",
    };
  }

  // SVG takes no mask and no transparency on any model. GPT Image 2.6
  // authors it on new images only, with n 1 (#3784); Nano Banana 3 layers a
  // reference image too (#5784), so a --ref narrows to the models that do.
  if (req.format === "svg" && req.mask) {
    return {
      kind: "impossible",
      reason: "SVG takes no mask. Drop --mask and describe the change, or ask for png or webp.",
    };
  }
  if (req.format === "svg" && req.transparent) {
    return {
      kind: "impossible",
      reason:
        "A transparent background is documented for png and webp only, not SVG. Drop --transparent, or ask for png or webp.",
    };
  }
  if (req.format === "svg" && (req.references?.length ?? 0) > 0) {
    const layering = byCapability(pool, (m) => m.svgFromReferences);
    if (layering.length === 0) {
      return {
        kind: "impossible",
        reason:
          `An SVG from a reference image needs gemini-nano-banana-3, which layers it` +
          `${input.pinnedModel ? ` (${input.pinnedModel} authors SVG on new images only)` : ""}. ` +
          `Set GEMINI_API_KEY, drop --ref, or ask for png or webp.`,
      };
    }
    pool = layering;
  }
  if (req.format === "svg" && (req.n ?? 1) > 1) {
    return { kind: "impossible", reason: "SVG is authored one image at a time." };
  }

  if (req.transparent && req.format === "jpeg") {
    return {
      kind: "impossible",
      reason: "JPEG has no alpha channel — ask for png or webp with --transparent.",
    };
  }

  if (req.transparent) {
    const transparent = byCapability(pool, (m) => m.transparentBackground);
    if (transparent.length === 0) {
      return {
        kind: "impossible",
        reason:
          `A transparent background needs gemini-nano-banana-3 or an OpenAI GPT Image 2.6 or 2.5 ` +
          `model${input.pinnedModel ? ` (${input.pinnedModel} returns none)` : ""} — the other ` +
          `Gemini models document no transparency. Set GEMINI_API_KEY or OPENAI_API_KEY, or ` +
          `render on a solid background and cut it out afterwards.`,
      };
    }
    pool = transparent;
  }

  if (req.format) {
    const supported = byCapability(pool, (m) => m.outputFormats.includes(req.format!));
    if (supported.length === 0 && (req.format === "gif" || req.format === "svg")) {
      const format = req.format;
      const named = available.filter((m) => m.outputFormats.includes(format)).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `${format === "gif" ? "Animated GIF is a GPT Image 2.6 output" : "SVG comes from Nano Banana 3 (layered) or GPT Image 2.6 (static)"}, and no model in this request returns it` +
          `${input.pinnedModel ? ` (${input.pinnedModel} does not)` : ""}. Use ` +
          `${named.length ? named.join(" or ") : format === "gif" ? "gpt-image-2.6-sunburst or gpt-image-2.6-flare (set OPENAI_API_KEY)" : "gemini-nano-banana-3 (set GEMINI_API_KEY) or gpt-image-2.6-sunburst (set OPENAI_API_KEY)"}, ` +
          `or ask for png, jpeg or webp.`,
      };
    }
    if (supported.length === 0) {
      return {
        kind: "impossible",
        reason:
          `No model in this request returns ${req.format.toUpperCase()}` +
          `${input.pinnedModel ? ` (${input.pinnedModel} does not)` : ""}. Nano Banana 3 ` +
          `serves png and jpeg, the other Gemini models jpeg only; OpenAI covers png, jpeg ` +
          `and webp. Ask for another format, or set OPENAI_API_KEY.`,
      };
    }
    pool = supported;
  }

  const refCount = req.references?.length ?? 0;
  if (refCount > 0) {
    const enough = byCapability(pool, (m) => m.maxReferenceImages >= refCount);
    if (enough.length === 0) {
      const best = Math.max(...pool.map((m) => m.maxReferenceImages));
      return {
        kind: "impossible",
        reason: `${refCount} reference images exceeds every available model (best takes ${best}).`,
      };
    }
    pool = enough;
  }

  if (req.size) {
    const dims = /^(\d+)x(\d+)$/.exec(req.size);
    if (dims) {
      const [w, h] = [Number(dims[1]), Number(dims[2])];
      const fits = byCapability(
        pool,
        (m) =>
          m.presetSizes.includes(req.size!) ||
          (m.arbitraryDimensions &&
            isValidOpenAiSize(w, h) &&
            Math.max(w, h) <= m.maxEdgePx &&
            w * h <= m.maxTotalPixels),
      );
      if (fits.length === 0) {
        return {
          kind: "impossible",
          reason:
            `No available model takes an exact ${req.size}. Gemini only offers fixed aspect ` +
            `ratios and resolution buckets; OpenAI's GPT Image 2.6 and 2.5 models take custom sizes ` +
            `with both edges multiples of 16, neither over 3840px, a ratio no wider than 3:1, ` +
            `and 0.65-8.3MP in total.`,
        };
      }
      pool = fits;
    }
  }

  // A model takes a ratio from its own fixed list (each Gemini model) or as
  // exact pixels within the size rules (OpenAI, up to 3:1). Nano Banana 3's
  // list adds 1:4, 4:1, 1:8 and 8:1 (#5781).
  if (req.aspect) {
    const aspect = req.aspect.trim();
    const ratio = parseAspect(aspect);
    const wide = ratio ? Math.max(ratio.w, ratio.h) / Math.min(ratio.w, ratio.h) : Infinity;
    const takes = (m: ModelCapabilities) =>
      m.aspectRatios.includes(aspect) ||
      (m.arbitraryDimensions && wide <= OPENAI_LIMITS.maxAspectRatio);
    const fits = byCapability(pool, takes);
    if (fits.length === 0) {
      const named = available.filter(takes).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `Aspect ratio ${req.aspect} is not one ${input.pinnedModel ?? "any model in this request"} ` +
          `takes. Gemini takes ${GEMINI_ASPECTS.join(" ")} (Nano Banana 3 also ` +
          `${NANO_BANANA_3_ASPECTS.slice(GEMINI_ASPECTS.length).join(" ")}); OpenAI's custom sizes ` +
          `stop at 3:1 (or 1:3)` +
          `${named.length ? `. ${named.join(", ")} ${named.length === 1 ? "takes" : "take"} it` : ""}. ` +
          `Pick another ratio${named.length ? " or model" : ""}.`,
      };
    }
    pool = fits;
  }

  if (req.resolution) {
    // Each model takes its own buckets: Nano Banana 3 has no 512px (#5779).
    const resolution = req.resolution;
    const offered = byCapability(pool, (m) => m.resolutions.includes(resolution));
    if (offered.length === 0) {
      const named = available.filter((m) => m.resolutions.includes(resolution)).map((m) => m.id);
      return {
        kind: "impossible",
        reason:
          `${input.pinnedModel ? `${input.pinnedModel} does not offer` : "No model in this request offers"} ` +
          `${resolution}${named.length ? `; ${named.join(", ")} ${named.length === 1 ? "does" : "do"}` : ""}.`,
      };
    }
    pool = offered;
  }

  if (req.resolution && req.resolution !== "512px") {
    const needed =
      req.resolution === "8K"
        ? 7680
        : req.resolution === "4K"
          ? 3840
          : req.resolution === "2K"
            ? 2048
            : 1024;
    const fits = byCapability(pool, (m) => m.maxEdgePx >= needed);
    if (fits.length === 0) {
      return {
        kind: "impossible",
        reason: `No available model reaches ${req.resolution}.`,
      };
    }
    pool = fits;
  }

  // --- Documented-strength preferences. These narrow, they never empty the pool.

  if (intent.noWatermark) {
    const clean = byCapability(pool, (m) => !m.watermarked);
    if (clean.length === 0) {
      return {
        kind: "impossible",
        reason:
          "Watermark-free output needs an OpenAI model — every Gemini image carries SynthID " +
          "with no documented opt-out.",
      };
    }
    pool = clean;
  }

  if (input.pinnedModel)
    return { kind: "resolved", model: pool[0], reason: "pinned by the caller" };

  // Character consistency intentionally does NOT pick a winner: no independent
  // benchmark for identity preservation exists, and Google's own card scores
  // character editing as a tie inside the error bars. It only narrows to models
  // that document the capability at all, and lets the default order decide.
  if (intent.characterConsistency) {
    const consistent = byCapability(pool, (m) => m.characterConsistency > 0);
    if (consistent.length > 0) pool = consistent;
  }

  // `textInImage` used to route to Gemini, reasoning from vendor documentation.
  // That was backwards: arena.ai's dedicated text-rendering board put
  // gpt-image-2 ~130 Elo clear, its widest margin of any category. It is not
  // special-cased either way: the maintainer chose Nano Banana 3 as the default
  // for text-heavy images too (2026-12-10, #5779), so the default order decides.

  // A mask or a transparent background narrows the pool; it does not choose
  // within it. The preference order does, so an explicit Flare preference
  // stays Flare and everything else stays on the default.
  const ordered = inPreferenceOrder(pool, preferred);
  if (req.mask) {
    return {
      kind: "resolved",
      model: ordered[0],
      reason:
        ordered[0].provider === "gemini"
          ? "a mask: Nano Banana 3 takes it as a hard mask (#5786)"
          : "a mask: an OpenAI image model takes it as an alpha mask",
    };
  }
  if (req.markup) {
    return {
      kind: "resolved",
      model: ordered[0],
      reason:
        ordered[0].provider === "gemini"
          ? "a markup layer: Nano Banana 3 reads it as a second image (#5787)"
          : "a markup layer: a GPT Image 2.6 or 2.5 model takes it as `markup`",
    };
  }
  if (req.transparent) {
    return {
      kind: "resolved",
      model: ordered[0],
      reason: `a transparent background needs a model that returns alpha — ${ordered[0].id} does, on ${ordered[0].outputFormats.filter((f) => f === "png" || f === "webp").join(" or ")}`,
    };
  }

  // A throwaway illustration has a named model rather than a price search: the
  // cheapest thing that survived the capability filters might be cheap for
  // reasons that have nothing to do with being a good quick sketch.
  if (intent.draft) {
    const lite = pool.find((m) => m.id === DRAFT_MODEL);
    // Cheapest KNOWN price; a model with no published per-image price is not
    // cheap by default. With no known price left, the preference order decides.
    const priced = pool
      .filter((m) => m.approxCostUsd1K !== null)
      .sort((a, b) => a.approxCostUsd1K! - b.approxCostUsd1K!);
    const pick = lite ?? priced[0] ?? ordered[0];
    return {
      kind: "resolved",
      model: pick,
      reason: lite
        ? `quick illustration — ${money(pick.approxCostUsd1K)} per image`
        : `quick illustration — ${DRAFT_MODEL} unavailable, ${priced[0] ? "cheapest that fits" : "first in preference order"} at ${money(pick.approxCostUsd1K)}`,
    };
  }

  // Exactly one model survived the filters: that IS the answer.
  if (pool.length === 1) {
    return {
      kind: "resolved",
      model: pool[0],
      reason: "the only available model that fits the request",
    };
  }

  // Nothing measurable decides between what is left. A stated preference wins;
  // otherwise fall back to what the public arenas measure. Both sit ABOVE the
  // strongest-model shortcut — someone who prefers the cheap workhorse should
  // get it, not the flagship of whichever provider happened to survive — and
  // BELOW every capability rule, because preference cannot make a model do
  // something it cannot do.
  const byPreference = (order: readonly string[], why: string): RoutingDecision | null => {
    for (const id of order) {
      const match = pool.find((m) => m.id === id);
      if (match) return { kind: "resolved", model: match, reason: why };
    }
    return null;
  };

  const configured = byPreference(
    preferred,
    "no capability signal either way — using the configured preference",
  );
  if (configured) return configured;

  const policy = byPreference(
    POLICY_PREFERENCE,
    "the default image model (override with --model or `preferredModels`)",
  );
  if (policy) return policy;

  const measured = byPreference(
    DEFAULT_PREFERENCE,
    "neither Nano Banana 3 nor an OpenAI model fits — highest-ranked available model in the " +
      "public preference arenas (as of 2026-08-17; override with `preferredModels`)",
  );
  if (measured) return measured;

  // Only reachable if the pool holds a model this file has never heard of.
  const providers = new Set(pool.map((m) => m.provider));
  if (providers.size === 1) {
    const best = strongestFirst(pool)[0];
    return { kind: "resolved", model: best, reason: `strongest available ${best.provider} model` };
  }

  return {
    kind: "ambiguous",
    candidates: strongestFirst(pool),
    reason:
      "Nothing in the request favours one model on capability grounds, and no ranking covers " +
      "the models available here. Ask which to use.",
  };
}
