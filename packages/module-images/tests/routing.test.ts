import { describe, expect, test } from "bun:test";

import { route } from "../src/routing";
import { availableModels } from "../src/providers/index";
import { configSchema } from "../src/module";
import type { ImageInput, ModelCapabilities } from "../src/types";
import { png, rgbaMask } from "./image-bytes";

const cfg = configSchema.parse({});
const ALL = availableModels(cfg, { OPENAI_API_KEY: "x", GEMINI_API_KEY: "y" } as NodeJS.ProcessEnv);
const OPENAI_ONLY = availableModels(cfg, { OPENAI_API_KEY: "x" } as NodeJS.ProcessEnv);
const GEMINI_ONLY = availableModels(cfg, { GEMINI_API_KEY: "y" } as NodeJS.ProcessEnv);

const img = (): ImageInput => ({ data: new Uint8Array([1]), mime: "image/png" });
const ids = (models: ModelCapabilities[]) => models.map((m) => m.id);
const picked = (d: ReturnType<typeof route>) => {
  expect(d.kind).toBe("resolved");
  return d as { model: ModelCapabilities; reason: string };
};
const SUNBURST = "gpt-image-2.6-sunburst";
const FLARE = "gpt-image-2.6-flare";
const NB3 = "gemini-nano-banana-3";
/** Both keys, with some models disabled in the module config. */
const allBut = (...disabledModels: string[]) =>
  availableModels(configSchema.parse({ disabledModels }), {
    OPENAI_API_KEY: "x",
    GEMINI_API_KEY: "y",
  } as NodeJS.ProcessEnv);

describe("availability", () => {
  test("no key means no models", () => {
    expect(availableModels(cfg, {} as NodeJS.ProcessEnv)).toEqual([]);
  });

  test("each key unlocks only its own provider", () => {
    expect(new Set(OPENAI_ONLY.map((m) => m.provider))).toEqual(new Set(["openai"]));
    expect(new Set(GEMINI_ONLY.map((m) => m.provider))).toEqual(new Set(["gemini"]));
  });

  test("disabledModels hides a model that would otherwise be available", () => {
    const limited = availableModels(configSchema.parse({ disabledModels: [SUNBURST] }), {
      OPENAI_API_KEY: "x",
    } as NodeJS.ProcessEnv);
    expect(ids(limited)).toEqual([FLARE, "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"]);
  });

  test("OpenAI offers exactly the 2.6 and 2.5 pairs, and neither retired one", () => {
    expect(ids(OPENAI_ONLY)).toEqual([
      SUNBURST,
      FLARE,
      "gpt-image-2.5-sunburst",
      "gpt-image-2.5-flare",
    ]);
    expect(ids(ALL)).not.toContain("gpt-image-2");
    expect(ids(ALL)).not.toContain("gpt-image-1.5");
  });

  test("with no provider at all, routing explains rather than throwing", () => {
    const d = route({ request: { prompt: "x" }, available: [] });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toContain("OPENAI_API_KEY");
  });
});

describe("hard capability rules", () => {
  test("a mask on a base Nano Banana 3 cannot read goes to OpenAI", () => {
    const d = route({ request: { prompt: "x", mask: img(), references: [img()] }, available: ALL });
    expect(d.kind).toBe("resolved");
    expect((d as { model: ModelCapabilities }).model.provider).toBe("openai");
  });

  test("a mask with only the Gemini models without masks is impossible, and says why", () => {
    const d = route({
      request: { prompt: "x", mask: img(), references: [img()] },
      available: GEMINI_ONLY.filter((m) => m.id !== NB3),
    });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toMatch(/no mask concept/i);
  });

  test("transparency stays on the default model", () => {
    const d = picked(route({ request: { prompt: "x", transparent: true }, available: ALL }));
    expect(d.model.id).toBe(NB3);
    expect(d.reason).toContain(`${NB3} does, on png`);
    const openAi = picked(
      route({ request: { prompt: "x", transparent: true }, available: OPENAI_ONLY }),
    );
    expect(openAi.model.id).toBe(SUNBURST);
    expect(openAi.reason).toContain(`${SUNBURST} does, on png or webp`);
  });

  test("transparency with an explicit Flare stays Flare — pinned or preferred", () => {
    const pinned = route({
      request: { prompt: "x", transparent: true },
      available: ALL,
      pinnedModel: FLARE,
    });
    expect(picked(pinned).model.id).toBe(FLARE);
    const preferred = route({
      request: { prompt: "x", transparent: true, format: "webp" },
      available: ALL,
      preferredModels: [FLARE],
    });
    expect(picked(preferred).model.id).toBe(FLARE);
  });

  test("a mask, a custom size or a draft cannot move transparency off the selected model", () => {
    const masked = route({
      request: { prompt: "x", transparent: true, mask: img(), references: [img()] },
      available: ALL,
    });
    expect(picked(masked).model.id).toBe(SUNBURST);
    const sized = route({
      request: { prompt: "x", transparent: true, size: "1360x768" },
      available: ALL,
    });
    expect(picked(sized).model.id).toBe(SUNBURST);
    const draft = route({
      request: { prompt: "x", transparent: true },
      available: ALL,
      intent: { draft: true },
    });
    expect(picked(draft).model.id).toBe(NB3);
    const flareMask = route({
      request: { prompt: "x", transparent: true, mask: img(), references: [img()] },
      available: ALL,
      preferredModels: [FLARE],
    });
    expect(picked(flareMask).model.id).toBe(FLARE);
  });

  test("with Nano Banana 3 and Sunburst disabled, transparency goes to Flare — never to a retired model", () => {
    const d = route({
      request: { prompt: "x", transparent: true },
      available: allBut(NB3, SUNBURST),
    });
    expect(picked(d).model.id).toBe(FLARE);
  });

  test("transparency plus JPEG is refused — JPEG has no alpha channel", () => {
    const d = route({
      request: { prompt: "x", transparent: true, format: "jpeg" },
      available: ALL,
    });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toMatch(/no alpha channel/i);
  });

  test("transparent JPEG is refused on an explicit Flare too", () => {
    const d = route({
      request: { prompt: "x", transparent: true, format: "jpeg" },
      available: ALL,
      preferredModels: [FLARE],
    });
    expect(d.kind).toBe("impossible");
  });

  test("transparency plus PNG resolves to the model that supports both", () => {
    const d = route({ request: { prompt: "x", transparent: true, format: "png" }, available: ALL });
    expect(d.kind).toBe("resolved");
    const m = (d as { model: ModelCapabilities }).model;
    expect(m.transparentBackground).toBe(true);
    expect(m.outputFormats).toContain("png");
  });

  test("transparency with only Gemini goes to Nano Banana 3 (#5780)", () => {
    const d = route({ request: { prompt: "x", transparent: true }, available: GEMINI_ONLY });
    expect(picked(d).model.id).toBe(NB3);
  });

  test("a Gemini model without alpha is refused, naming the models that have it", () => {
    for (const pinnedModel of ["gemini-3.1-flash-image", "gemini-3-pro-image"]) {
      const d = route({ request: { prompt: "x", transparent: true }, available: ALL, pinnedModel });
      expect(d.kind).toBe("impossible");
      const reason = (d as { reason: string }).reason;
      expect(reason).toContain(`${pinnedModel} returns none`);
      expect(reason).toContain(NB3);
      expect(reason).toMatch(/OpenAI GPT Image 2\.6 or 2\.5/);
    }
    const withoutNb3 = availableModels(configSchema.parse({ disabledModels: [NB3] }), {
      GEMINI_API_KEY: "y",
    } as NodeJS.ProcessEnv);
    expect(route({ request: { prompt: "x", transparent: true }, available: withoutNb3 }).kind).toBe(
      "impossible",
    );
  });

  test("an exact custom pixel size forces a model that takes arbitrary dimensions", () => {
    const d = picked(route({ request: { prompt: "x", size: "1360x768" }, available: ALL }));
    expect(d.model.arbitraryDimensions).toBe(true);
    expect(d.model.id).toBe(SUNBURST);
  });

  test("a size that breaks OpenAI's custom-size rules is refused before any call", () => {
    for (const size of [
      "1234x768", // not on the 16px grid
      "3840x1072", // wider than 3:1
      "512x512", // under the 655,360-pixel floor
      "3840x3840", // over the 8.3MP ceiling
    ]) {
      const d = route({ request: { prompt: "x", size }, available: ALL });
      expect(d.kind).toBe("impossible");
    }
  });

  test("an aspect ratio wider than 3:1 that no Gemini list holds is refused rather than sent", () => {
    const d = route({ request: { prompt: "x", aspect: "5:1" }, available: ALL });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toMatch(/3:1/);
    // 4:1 is Nano Banana 3's; without it, OpenAI's 3:1 limit decides.
    const openAi = route({ request: { prompt: "x", aspect: "4:1" }, available: OPENAI_ONLY });
    expect(openAi.kind).toBe("impossible");
    expect((openAi as { reason: string }).reason).toMatch(/3:1/);
  });

  test("a size beyond every model's limits is impossible", () => {
    const d = route({ request: { prompt: "x", size: "6000x6000" }, available: ALL });
    expect(d.kind).toBe("impossible");
  });

  test("more references than any model accepts is impossible, and reports the best available", () => {
    const many = Array.from({ length: 20 }, img);
    const d = route({ request: { prompt: "x", references: many }, available: ALL });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toContain("16");
  });

  test("twelve references drops OpenAI, which tops out lower", () => {
    const twelve = Array.from({ length: 12 }, img);
    const d = route({ request: { prompt: "x", references: twelve }, available: GEMINI_ONLY });
    expect(d.kind).toBe("resolved");
    expect((d as { model: ModelCapabilities }).model.maxReferenceImages).toBeGreaterThanOrEqual(12);
  });
});

describe("documented-strength preferences", () => {
  test("in-image text takes the default model — no text rule either way", () => {
    // This module originally routed text to Gemini, reasoning that Google
    // documents text rendering as a strength and OpenAI documents nothing.
    // arena.ai's dedicated text-rendering board said the opposite for
    // gpt-image-2. Neither vendor claim is a rule here: the maintainer chose
    // Nano Banana 3 as the default for text-heavy images too (#5779), so the
    // intent changes nothing and the default order decides.
    const text = { textInImage: true };
    expect(
      picked(route({ request: { prompt: "a poster" }, available: ALL, intent: text })).model.id,
    ).toBe(NB3);
    expect(
      picked(route({ request: { prompt: "a poster" }, available: OPENAI_ONLY, intent: text })).model
        .id,
    ).toBe(SUNBURST);
  });

  test("character consistency narrows to models that claim it, but picks no winner", () => {
    // No independent benchmark for identity preservation exists, and Google's
    // own card scores character editing as a tie inside the error bars. So the
    // rule filters and then defers, rather than asserting a winner.
    const d = route({
      request: { prompt: "the same knight again" },
      available: ALL,
      intent: { characterConsistency: true },
    });
    expect(d.kind).toBe("resolved");
    const resolved = d as { model: ModelCapabilities };
    expect(resolved.model.characterConsistency).toBeGreaterThan(0);
    // Nano Banana 3 documents up to four characters and leads the default.
    expect(resolved.model.id).toBe(NB3);
    // Without it, Flash outranks Pro on both public arenas at a fraction of the cost.
    const withoutNb3 = route({
      request: { prompt: "the same knight again" },
      available: allBut(NB3),
      intent: { characterConsistency: true },
    });
    expect(picked(withoutNb3).model.id).toBe("gemini-3.1-flash-image");
  });

  test("no-watermark routes to OpenAI", () => {
    const d = route({ request: { prompt: "x" }, available: ALL, intent: { noWatermark: true } });
    expect(d.kind).toBe("resolved");
    expect((d as { model: ModelCapabilities }).model.watermarked).toBe(false);
  });

  test("no-watermark with only Gemini is impossible — SynthID has no opt-out", () => {
    const d = route({
      request: { prompt: "x" },
      available: GEMINI_ONLY,
      intent: { noWatermark: true },
    });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toMatch(/SynthID/);
  });

  test("draft takes the named quick-illustration model", () => {
    const d = route({ request: { prompt: "x" }, available: ALL, intent: { draft: true } });
    expect(d.kind).toBe("resolved");
    expect((d as { model: ModelCapabilities }).model.id).toBe("gemini-3.1-flash-lite-image");
  });

  test("draft falls back to the cheapest that fits when the lite model cannot serve", () => {
    // Lite is 1K-only, so a 2K request removes it before routing gets here.
    const d = route({
      request: { prompt: "x", resolution: "2K" },
      available: ALL,
      intent: { draft: true },
    });
    expect(d.kind).toBe("resolved");
    const picked = (d as { model: ModelCapabilities }).model;
    expect(picked.id).not.toBe("gemini-3.1-flash-lite-image");
    expect((d as { reason: string }).reason).toMatch(/unavailable/);
  });

  test("draft with no priced model left takes the preference order, not a guessed price", () => {
    // Only the 2.5 models take a mask; neither has a published per-image price.
    const d = picked(
      route({
        request: { prompt: "x", mask: img(), references: [img()] },
        available: ALL,
        intent: { draft: true },
      }),
    );
    expect(d.model.id).toBe(SUNBURST);
  });

  test("the named cases each land on their model", () => {
    // The policy in one test: Nano Banana 3 by default, OpenAI for what it
    // cannot serve, and the throwaway tier.
    const quality = route({ request: { prompt: "a precise product shot" }, available: ALL });
    expect((quality as { model: ModelCapabilities }).model.id).toBe(NB3);

    const transparent = route({ request: { prompt: "a logo", transparent: true }, available: ALL });
    expect((transparent as { model: ModelCapabilities }).model.id).toBe(NB3);

    const quick = route({
      request: { prompt: "a doodle" },
      available: ALL,
      intent: { draft: true },
    });
    expect((quick as { model: ModelCapabilities }).model.id).toBe("gemini-3.1-flash-lite-image");
  });
});

describe("ambiguity", () => {
  test("a plain prompt resolves to Nano Banana 3, as the default — not as an arena ranking", () => {
    const d = picked(route({ request: { prompt: "a nice landscape" }, available: ALL }));
    expect(d.model.id).toBe(NB3);
    expect(d.reason).toMatch(/default image model/);
    // The arena figures were measured on gpt-image-2; they are not quoted
    // as the reason for choosing a 2.5 model.
    expect(d.reason).not.toMatch(/arena/);
  });

  test("with Nano Banana 3 and Sunburst disabled, an ordinary request gets Flare", () => {
    expect(
      picked(route({ request: { prompt: "x" }, available: allBut(NB3, SUNBURST) })).model.id,
    ).toBe(FLARE);
  });

  test("with Gemini only, the default is still Nano Banana 3", () => {
    const d = picked(route({ request: { prompt: "a nice landscape" }, available: GEMINI_ONLY }));
    expect(d.model.id).toBe(NB3);
    expect(d.reason).toMatch(/default image model/);
  });

  test("with Gemini only and Nano Banana 3 disabled, Flash beats the pricier Pro", () => {
    // Pro is the more expensive model, not the better-scoring one: Flash is
    // ahead on both arenas (1264 vs 1246 text-to-image).
    const geminiWithoutNb3 = availableModels(configSchema.parse({ disabledModels: [NB3] }), {
      GEMINI_API_KEY: "y",
    } as NodeJS.ProcessEnv);
    const d = picked(
      route({ request: { prompt: "a nice landscape" }, available: geminiWithoutNb3 }),
    );
    expect(d.model.id).toBe("gemini-3.1-flash-image");
    expect(d.reason).toMatch(/arenas/);
  });

  test("a configured preference beats the evidence-based default", () => {
    const d = route({
      request: { prompt: "a nice landscape" },
      available: ALL,
      preferredModels: ["gemini-3-pro-image"],
    });
    expect(d.kind).toBe("resolved");
    const resolved = d as { model: ModelCapabilities; reason: string };
    expect(resolved.model.id).toBe("gemini-3-pro-image");
    expect(resolved.reason).toMatch(/configured preference/);
  });

  test("a preference never overrides a capability rule", () => {
    const d = route({
      request: { prompt: "x", mask: img(), references: [img()] },
      available: ALL,
      preferredModels: ["gemini-3-pro-image"],
    });
    expect(d.kind).toBe("resolved");
    expect((d as { model: ModelCapabilities }).model.provider).toBe("openai");
  });

  test("with only OpenAI, the default is still Sunburst", () => {
    expect(picked(route({ request: { prompt: "x" }, available: OPENAI_ONLY })).model.id).toBe(
      SUNBURST,
    );
  });
});

describe("pinning", () => {
  test("an explicit model wins over every heuristic", () => {
    const d = route({
      request: { prompt: "x" },
      available: ALL,
      pinnedModel: "gemini-3-pro-image",
      intent: { draft: true, textInImage: true },
    });
    expect(d.kind).toBe("resolved");
    expect((d as { model: ModelCapabilities }).model.id).toBe("gemini-3-pro-image");
  });

  test("a pin does not exempt the request from what the pinned model can do", () => {
    // Pinning used to return before any capability rule, so these reached
    // the provider: Gemini would have ignored the transparency, and OpenAI
    // would have rejected the size after the request was sent.
    const cases: [Parameters<typeof route>[0]["request"], string][] = [
      [{ prompt: "x", transparent: true }, "gemini-3-pro-image"],
      [{ prompt: "x", size: "1234x768" }, FLARE],
      [{ prompt: "x", transparent: true, format: "jpeg" }, FLARE],
      [{ prompt: "x", aspect: "4:1" }, SUNBURST],
      [{ prompt: "x", mask: img(), references: [img()] }, "gemini-3.1-flash-image"],
    ];
    for (const [request, pinnedModel] of cases) {
      expect(route({ request, available: ALL, pinnedModel }).kind).toBe("impossible");
    }
  });

  test("an unknown pinned model lists what is available", () => {
    const d = route({ request: { prompt: "x" }, available: ALL, pinnedModel: "dall-e-2" });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toContain(SUNBURST);
  });

  test("an explicit Flare stays Flare", () => {
    expect(
      picked(route({ request: { prompt: "x" }, available: ALL, pinnedModel: FLARE })).model.id,
    ).toBe(FLARE);
  });

  for (const retired of ["gpt-image-2", "gpt-image-1.5"]) {
    test(`pinning retired ${retired} is a migration error naming both replacements`, () => {
      const d = route({
        request: { prompt: "x", transparent: true },
        available: ALL,
        pinnedModel: retired,
      });
      expect(d.kind).toBe("impossible");
      const reason = (d as { reason: string }).reason;
      expect(reason).toMatch(/retired/);
      expect(reason).toContain(SUNBURST);
      expect(reason).toContain(FLARE);
    });

    test(`${retired} in preferredModels is a migration error, not a silent skip`, () => {
      const d = route({
        request: { prompt: "x" },
        available: ALL,
        preferredModels: [retired, FLARE],
      });
      expect(d.kind).toBe("impossible");
      expect((d as { reason: string }).reason).toMatch(
        /retired.*preferredModels|preferredModels.*retired/s,
      );
    });
  }

  test("pinning a provider with no key is impossible", () => {
    const d = route({ request: { prompt: "x" }, available: GEMINI_ONLY, pinnedProvider: "openai" });
    expect(d.kind).toBe("impossible");
  });
});

test("a key the host withholds but relays keeps its provider's models available (#1673)", () => {
  const relayed = availableModels(cfg, {
    BRAIN_PROVIDER_RELAY_SOCKET: "/run/brain-egress/providers.sock",
    BRAIN_WITHHELD_KEYS: "OPENAI_API_KEY",
  } as NodeJS.ProcessEnv);
  expect(
    relayed.map((model) => model.id),
    "RELAYED_IMAGE_PROVIDER_AVAILABLE",
  ).toEqual(OPENAI_ONLY.map((model) => model.id));
  expect(
    availableModels(cfg, { BRAIN_WITHHELD_KEYS: "OPENAI_API_KEY" } as NodeJS.ProcessEnv),
  ).toEqual([]);
});

describe("markup layer (#3785)", () => {
  test("markup with both providers routes to Nano Banana 3 (#5787), with OpenAI alone to Sunburst", () => {
    const marked = { prompt: "x", markup: img(), references: [img()] };
    const d = picked(route({ request: marked, available: ALL }));
    expect(d.model.id, "ROUTE_MARKUP_NB3").toBe(NB3);
    expect(d.reason).toMatch(/markup/);
    expect(picked(route({ request: marked, available: OPENAI_ONLY })).model.id).toBe(SUNBURST);
    expect(picked(route({ request: marked, available: ALL, pinnedModel: SUNBURST })).model.id).toBe(
      SUNBURST,
    );
  });

  test("markup with only the Gemini models that take none is impossible", () => {
    const d = route({
      request: { prompt: "x", markup: img(), references: [img()] },
      available: GEMINI_ONLY.filter((m) => m.id !== NB3),
    });
    expect(d.kind).toBe("impossible");
    expect((d as { reason: string }).reason).toContain("gemini-nano-banana-3");
  });

  test("markup without a reference, or with a mask, is impossible", () => {
    expect(route({ request: { prompt: "x", markup: img() }, available: ALL }).kind).toBe(
      "impossible",
    );
    expect(
      route({
        request: { prompt: "x", markup: img(), mask: img(), references: [img()] },
        available: ALL,
      }).kind,
    ).toBe("impossible");
  });

  test("every OpenAI model and Nano Banana 3 take markup; no other Gemini model does", () => {
    for (const m of ALL)
      expect(m.markupGuidance, m.id).toBe(m.provider === "openai" || m.id === NB3);
  });
});

describe("Nano Banana 3 is the default (#5779)", () => {
  test("a Gemini key makes it available", () => {
    expect(ids(GEMINI_ONLY)).toContain(NB3);
    expect(ids(OPENAI_ONLY)).not.toContain(NB3);
  });

  test("it is the default with both keys and with Gemini alone; Sunburst with OpenAI alone", () => {
    const plain = { prompt: "Odysseus's ship at dawn" };
    expect(picked(route({ request: plain, available: ALL })).model.id).toBe(NB3);
    expect(picked(route({ request: plain, available: GEMINI_ONLY })).model.id).toBe(NB3);
    expect(picked(route({ request: plain, available: OPENAI_ONLY })).model.id).toBe(SUNBURST);
  });

  test("png output stays on it; what it cannot serve still goes to OpenAI", () => {
    expect(
      picked(route({ request: { prompt: "x", format: "png" }, available: ALL })).model.id,
    ).toBe(NB3);
    const openAiOnly: [string, Parameters<typeof route>[0]][] = [
      [
        "a mask on a base it cannot read",
        { request: { prompt: "x", mask: img(), references: [img()] }, available: ALL },
      ],
      ["GIF", { request: { prompt: "x", format: "gif" }, available: ALL }],
      ["WebP", { request: { prompt: "x", format: "webp" }, available: ALL }],
      [
        "transparent WebP",
        { request: { prompt: "x", transparent: true, format: "webp" }, available: ALL },
      ],
      ["exact pixels", { request: { prompt: "x", size: "1360x768" }, available: ALL }],
      ["complexity", { request: { prompt: "x", complexity: "high" }, available: ALL }],
      ["quality", { request: { prompt: "x", quality: "high" }, available: ALL }],
      ["no watermark", { request: { prompt: "x" }, available: ALL, intent: { noWatermark: true } }],
    ];
    for (const [label, input] of openAiOnly) {
      expect(picked(route(input)).model.provider, label).toBe("openai");
    }
  });

  test("a stated quality is an OpenAI setting: it narrows, or refuses a Gemini pin", () => {
    expect(
      picked(route({ request: { prompt: "x", quality: "max" }, available: ALL })).model.id,
    ).toBe(SUNBURST);
    const pinned = route({
      request: { prompt: "x", quality: "high" },
      available: ALL,
      pinnedModel: NB3,
    });
    expect(pinned.kind).toBe("impossible");
    expect((pinned as { reason: string }).reason).toContain(`${NB3} does not`);
    expect((pinned as { reason: string }).reason).toContain(SUNBURST);
    const geminiOnly = route({ request: { prompt: "x", quality: "low" }, available: GEMINI_ONLY });
    expect(geminiOnly.kind).toBe("impossible");
    expect((geminiOnly as { reason: string }).reason).toContain("OPENAI_API_KEY");
  });

  test("512px never reaches it: routed elsewhere, refused when pinned", () => {
    expect(
      picked(route({ request: { prompt: "x", resolution: "512px" }, available: ALL })).model.id,
    ).not.toBe(NB3);
    expect(
      picked(route({ request: { prompt: "x", resolution: "512px" }, available: GEMINI_ONLY })).model
        .id,
    ).toBe("gemini-3.1-flash-image");
    const pinned = route({
      request: { prompt: "x", resolution: "512px" },
      available: ALL,
      pinnedModel: NB3,
    });
    expect(pinned.kind).toBe("impossible");
    expect((pinned as { reason: string }).reason).toMatch(
      new RegExp(`${NB3} does not offer 512px; .*gemini-3\\.1-flash-image`),
    );
  });

  test("1K, 2K and 4K stay on it", () => {
    for (const resolution of ["1K", "2K", "4K"] as const) {
      expect(picked(route({ request: { prompt: "x", resolution }, available: ALL })).model.id).toBe(
        NB3,
      );
    }
  });
});

describe("8K and Nano Banana 3's extra aspect ratios (#5781)", () => {
  test("8K goes to Nano Banana 3, and a pin to any other model is refused naming it", () => {
    expect(
      picked(route({ request: { prompt: "x", resolution: "8K" }, available: ALL })).model.id,
    ).toBe(NB3);
    for (const pinnedModel of ["gemini-3.1-flash-image", SUNBURST]) {
      const d = route({ request: { prompt: "x", resolution: "8K" }, available: ALL, pinnedModel });
      expect(d.kind).toBe("impossible");
      expect((d as { reason: string }).reason).toBe(
        `${pinnedModel} does not offer 8K; ${NB3} does.`,
      );
    }
    expect(route({ request: { prompt: "x", resolution: "8K" }, available: OPENAI_ONLY }).kind).toBe(
      "impossible",
    );
  });

  test("1:4, 4:1, 1:8 and 8:1 go to Nano Banana 3 with both keys", () => {
    for (const aspect of ["1:4", "4:1", "1:8", "8:1"]) {
      expect(picked(route({ request: { prompt: "x", aspect }, available: ALL })).model.id).toBe(
        NB3,
      );
    }
  });

  test("an extreme ratio pinned to a model without it is refused, naming the one that has it", () => {
    const d = route({
      request: { prompt: "x", aspect: "1:8" },
      available: ALL,
      pinnedModel: "gemini-3.1-flash-image",
    });
    expect(d.kind).toBe("impossible");
    const reason = (d as { reason: string }).reason;
    expect(reason).toContain("is not one gemini-3.1-flash-image takes");
    expect(reason).toContain(`${NB3} takes it`);
  });

  test("the ten shared ratios still leave every provider in play", () => {
    const d = route({
      request: { prompt: "x", aspect: "21:9" },
      available: ALL,
      pinnedModel: "gemini-3.1-flash-image",
    });
    expect(picked(d).model.id).toBe("gemini-3.1-flash-image");
    expect(
      picked(route({ request: { prompt: "x", aspect: "21:9" }, available: OPENAI_ONLY })).model.id,
    ).toBe(SUNBURST);
  });
});

describe("--thinking is a Gemini setting each model takes its own levels of (#5783)", () => {
  const reason = (d: ReturnType<typeof route>) => {
    expect(d.kind).toBe("impossible");
    return (d as { reason: string }).reason;
  };

  test("a stated level stays on Nano Banana 3, and medium narrows to it alone", () => {
    for (const thinking of ["minimal", "medium", "high"] as const) {
      expect(
        picked(route({ request: { prompt: "x", thinking }, available: ALL })).model.id,
        `ROUTE_THINKING_${thinking}`,
      ).toBe(NB3);
    }
    // Without Nano Banana 3, minimal and high fall to the Flash fallback,
    // never to OpenAI or to Pro, which list no levels.
    expect(
      picked(route({ request: { prompt: "x", thinking: "high" }, available: allBut(NB3) })).model
        .id,
    ).toBe("gemini-3.1-flash-image");
    expect(
      reason(route({ request: { prompt: "x", thinking: "medium" }, available: allBut(NB3) })),
    ).toContain("--thinking medium is a Gemini setting");
  });

  test("a pin to a model without the level is refused and names one that has it", () => {
    const flash = reason(
      route({
        request: { prompt: "x", thinking: "medium" },
        available: ALL,
        pinnedModel: "gemini-3.1-flash-image",
      }),
    );
    expect(flash, "ROUTE_THINKING_PIN_REFUSED").toContain("gemini-3.1-flash-image does not");
    expect(flash).toContain(NB3);
    expect(
      reason(
        route({
          request: { prompt: "x", thinking: "high" },
          available: ALL,
          pinnedModel: "gemini-3-pro-image",
        }),
      ),
    ).toContain("gemini-3-pro-image does not");
    expect(
      reason(
        route({
          request: { prompt: "x", thinking: "high" },
          available: ALL,
          pinnedModel: SUNBURST,
        }),
      ),
    ).toContain(`${SUNBURST} does not`);
  });

  test("without a Gemini key it is refused and says which key unlocks it", () => {
    expect(
      reason(route({ request: { prompt: "x", thinking: "minimal" }, available: OPENAI_ONLY })),
    ).toContain("gemini-nano-banana-3 (set GEMINI_API_KEY)");
  });

  test("unset, routing is unchanged", () => {
    expect(picked(route({ request: { prompt: "x" }, available: ALL })).model.id).toBe(NB3);
  });
});

describe("SVG: layered on Nano Banana 3, static on GPT Image 2.6 (#5784)", () => {
  const reason = (d: ReturnType<typeof route>) => {
    expect(d.kind).toBe("impossible");
    return (d as { reason: string }).reason;
  };

  test("with both keys or Gemini alone it goes to Nano Banana 3; with OpenAI alone, to Sunburst", () => {
    const svg = { prompt: "x", format: "svg" } as const;
    expect(picked(route({ request: svg, available: ALL })).model.id, "ROUTE_SVG_NB3").toBe(NB3);
    expect(picked(route({ request: svg, available: GEMINI_ONLY })).model.id).toBe(NB3);
    expect(picked(route({ request: svg, available: OPENAI_ONLY })).model.id).toBe(SUNBURST);
    expect(picked(route({ request: svg, available: ALL, pinnedModel: SUNBURST })).model.id).toBe(
      SUNBURST,
    );
  });

  test("an SVG from a reference narrows to Nano Banana 3, and a GPT Image pin is refused", () => {
    const fromRef = { prompt: "x", format: "svg", references: [img()] } as const;
    expect(picked(route({ request: fromRef, available: ALL })).model.id, "ROUTE_SVG_REF").toBe(NB3);
    expect(reason(route({ request: fromRef, available: ALL, pinnedModel: SUNBURST }))).toContain(
      `${SUNBURST} authors SVG on new images only`,
    );
    expect(reason(route({ request: fromRef, available: OPENAI_ONLY }))).toContain("GEMINI_API_KEY");
  });

  test("a mask or transparency with SVG is refused on every model", () => {
    expect(
      reason(
        route({
          request: { prompt: "x", format: "svg", mask: img(), references: [img()] },
          available: ALL,
        }),
      ),
    ).toContain("SVG takes no mask");
    expect(
      reason(route({ request: { prompt: "x", format: "svg", transparent: true }, available: ALL })),
    ).toContain("not SVG");
  });

  test("a Gemini model without SVG is refused, naming the ones with it", () => {
    expect(
      reason(
        route({
          request: { prompt: "x", format: "svg" },
          available: ALL,
          pinnedModel: "gemini-3.1-flash-image",
        }),
      ),
    ).toContain("SVG comes from Nano Banana 3 (layered) or GPT Image 2.6 (static)");
  });
});

describe("hard masks on Nano Banana 3 (#5786)", () => {
  const base = (w: number, h: number): ImageInput => ({
    data: png(w, h),
    mime: "image/png",
    label: "photos/ithaca.png",
  });
  const mask = (w: number, h: number): ImageInput => ({
    data: rgbaMask(w, h, (x) => x < 10),
    mime: "image/png",
    label: "photos/ithaca-mask.png",
  });
  const reason = (d: ReturnType<typeof route>) => {
    expect(d.kind).toBe("impossible");
    return (d as { reason: string }).reason;
  };

  test("with both keys, a mask on a base it can edit goes to Nano Banana 3", () => {
    const d = picked(
      route({
        request: { prompt: "x", references: [base(512, 512)], mask: mask(512, 512) },
        available: ALL,
      }),
    );
    expect(d.model.id, "ROUTE_MASK_NB3").toBe(NB3);
    expect(d.reason).toContain("hard mask");
    expect(
      picked(
        route({
          request: { prompt: "x", references: [base(512, 512)], mask: mask(512, 512) },
          available: GEMINI_ONLY,
        }),
      ).model.id,
    ).toBe(NB3);
  });

  test("a base Nano Banana 3 cannot edit stays on OpenAI, and is refused with only Gemini", () => {
    const small = { prompt: "x", references: [base(256, 256)], mask: mask(256, 256) };
    expect(
      picked(route({ request: small, available: ALL })).model.id,
      "ROUTE_MASK_SMALL_OPENAI",
    ).toBe(SUNBURST);
    expect(reason(route({ request: small, available: GEMINI_ONLY }))).toMatch(
      /is 256x256; Nano Banana 3 edits under a mask only between 512x512 and 2048x2048.*OPENAI_API_KEY/,
    );
    expect(reason(route({ request: small, available: ALL, pinnedModel: NB3 }))).toContain(
      "Pin an OpenAI GPT Image model instead",
    );
  });

  test("a mask pinned to GPT Image stays there", () => {
    const d = picked(
      route({
        request: { prompt: "x", references: [base(512, 512)], mask: mask(512, 512) },
        available: ALL,
        pinnedModel: SUNBURST,
      }),
    );
    expect(d.model.id).toBe(SUNBURST);
  });
});

describe("--keep and --continue stay on Gemini (#5788)", () => {
  const reason = (d: ReturnType<typeof route>) => {
    expect(d.kind).toBe("impossible");
    return (d as { reason: string }).reason;
  };

  test("a kept or continued request goes to Nano Banana 3 with both keys", () => {
    for (const request of [
      { prompt: "x", keep: true },
      { prompt: "x", continueFrom: "v1_a" },
    ]) {
      expect(picked(route({ request, available: ALL })).model.id, "ROUTE_CONTINUE_GEMINI").toBe(
        NB3,
      );
    }
  });

  test("without a Gemini model, or with SVG, it is refused", () => {
    expect(
      reason(route({ request: { prompt: "x", continueFrom: "v1_a" }, available: OPENAI_ONLY })),
    ).toContain("GEMINI_API_KEY");
    expect(
      reason(
        route({ request: { prompt: "x", keep: true }, available: ALL, pinnedModel: SUNBURST }),
      ),
    ).toContain(`--keep keeps a Gemini interaction`);
    expect(
      reason(route({ request: { prompt: "x", format: "svg", keep: true }, available: ALL })),
    ).toContain("single-turn");
  });
});

describe("--search narrows to the models with Google Search grounding (#5789)", () => {
  const reason = (d: ReturnType<typeof route>) => {
    expect(d.kind).toBe("impossible");
    return (d as { reason: string }).reason;
  };

  test("it stays on Nano Banana 3, falls to Flash without it, and never reaches Lite or OpenAI", () => {
    expect(
      picked(route({ request: { prompt: "x", search: true }, available: ALL })).model.id,
      "ROUTE_SEARCH_NB3",
    ).toBe(NB3);
    expect(
      picked(route({ request: { prompt: "x", search: true }, available: allBut(NB3) })).model.id,
    ).toBe("gemini-3.1-flash-image");
    expect(
      reason(
        route({
          request: { prompt: "x", search: true },
          available: ALL,
          pinnedModel: "gemini-3.1-flash-lite-image",
        }),
      ),
    ).toContain("gemini-3.1-flash-lite-image does not");
    expect(
      reason(route({ request: { prompt: "x", search: true }, available: OPENAI_ONLY })),
    ).toContain("GEMINI_API_KEY");
    expect(
      reason(route({ request: { prompt: "x", search: true, format: "svg" }, available: ALL })),
    ).toContain("takes no Google Search grounding");
  });

  test("each model's search types match Google's guide", () => {
    const types = Object.fromEntries(ALL.map((m) => [m.id, m.searchTypes]));
    expect(types).toMatchObject({
      [NB3]: ["web_search", "image_search"],
      "gemini-3.1-flash-image": ["web_search", "image_search"],
      "gemini-3-pro-image": ["web_search"],
      "gemini-3.1-flash-lite-image": [],
      [SUNBURST]: [],
    });
  });
});
