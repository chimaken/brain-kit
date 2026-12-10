/**
 * What the independent evidence says about relative image quality.
 *
 * The first version of this module refused to choose between providers on the
 * grounds that "no vendor publishes a head-to-head". That is true of vendors
 * and false of the field: there are public human-preference arenas with
 * millions of votes, and they agree more than they disagree.
 *
 * Everything encoded here is a preference ordering, not a capability. Nothing
 * in this file may override what a model can physically do — masks, formats,
 * transparency and dimensions are decided before any of this is consulted.
 *
 * ---------------------------------------------------------------------------
 * AS OF 2026-08-17. Re-check before trusting: this board moved materially in
 * the week before it was written (MAI-Image-2.6 entered at #2 on 2026-08-10).
 *
 * Sources:
 *   arena.ai text-to-image        https://arena.ai/leaderboard/text-to-image
 *   arena.ai text-rendering       https://arena.ai/leaderboard/text-to-image/text-rendering
 *   arena.ai image-edit           https://arena.ai/leaderboard/image-edit
 *   Artificial Analysis T2I       https://artificialanalysis.ai/image/leaderboard/text-to-image
 *   Artificial Analysis editing   https://artificialanalysis.ai/image/leaderboard/editing
 *   Gemini 3.1 Flash-Lite card    https://storage.googleapis.com/deepmind-media/Model-Cards/Gemini-3-1-Flash-Lite-Image-Model-Card.pdf
 *
 * Every figure in this file was measured on gpt-image-2, retired on 2026-09-29.
 * None of them is a measurement of any GPT Image 2.5 or 2.6 model.
 *
 * Read the caveats before extending this: the three sources each measure a
 * DIFFERENT quality tier of gpt-image-2 (arena.ai medium, Artificial Analysis
 * high, Google's card low), arena.ai's Gemini entry runs with web search on,
 * and roughly 43% of arena prompts are photorealism, so the "overall" board is
 * substantially a photorealism board.
 */

/**
 * The routing policy, in two named cases and a fallback chain.
 *
 *   everything Nano Banana 3 can serve  → gemini-nano-banana-3
 *   everything else                     → gpt-image-2.6-sunburst
 *   quick throwaway work                → gemini-3.1-flash-lite-image  (`--draft`)
 *
 * Nano Banana 3 leads for every request it can serve, text-heavy images
 * included: a MAINTAINER DECISION (2026-12-10, #5779), not a measurement. It
 * was taken knowing that Google's own model card calls small and page-length
 * text a weakness, and that GPT Image led the text-to-image arenas at launch.
 * A request it cannot serve (a mask, a markup layer, GIF, WebP, exact pixels,
 * `--quality`, `--complexity`, no watermark) falls to the OpenAI models, led by
 * 2.6 Sunburst.
 *
 * gpt-image-2.6-flare and the 2.5 pair are supported and chosen by name
 * (`--model`, or `preferredModels`); they are reached automatically only when
 * 2.6 Sunburst is not available. Everything else is fallback.
 *
 * The OpenAI order is a MAINTAINER DECISION too (2026-09-29, #586; moved to 2.6
 * on 2026-11-09, #3782), not a measurement. The arena figures in this file were all
 * taken on gpt-image-2, which is retired; none of them is a score for a 2.5 or
 * 2.6 model, and nothing here may
 * be quoted as one. They still order the Gemini fallbacks among themselves,
 * which is what they measured.
 *
 * The Gemini fallback order follows the same arenas, with one deliberate
 * departure: flash-lite sits last despite outscoring Pro on the text-to-image
 * board, because its role here is the throwaway tier. When it is wanted, it is
 * asked for by name or by `--draft`, not arrived at while looking for quality.
 */
export const POLICY_PREFERENCE = [
  "gemini-nano-banana-3",
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
] as const;

/** Gemini fallbacks, in the order the public arenas put them (as of 2026-08-17). */
const MEASURED_FALLBACK = [
  "gemini-3.1-flash-image",
  "gemini-3-pro-image",
  "gemini-3.1-flash-lite-image",
] as const;

export const DEFAULT_PREFERENCE: readonly string[] = [...POLICY_PREFERENCE, ...MEASURED_FALLBACK];

/**
 * The quick-illustration tier: a throwaway picture where fidelity is not the
 * point and ~$0.03 is. Selected by `--draft`, by name, or never.
 */
export const DRAFT_MODEL = "gemini-3.1-flash-lite-image";

/**
 * There was one measured case where gemini-3-pro-image beat gpt-image-2 (now
 * retired): stylization, in Google's own evaluation, 1054 vs 1030 — a 24-point
 * margin on a vendor's own board. It says nothing about the 2.5 or 2.6 models.
 *
 * It is deliberately NOT encoded. The policy above makes Pro a fallback model,
 * and a 24-point edge on one row of one vendor's self-published table is not
 * enough to override a stated preference. Recorded here so the finding is not
 * lost, and so re-adding it is a decision rather than a rediscovery.
 *
 * Claims that did NOT survive checking, kept so they are not re-introduced:
 *
 * - "Gemini is better at text inside images." This module shipped that rule,
 *   reasoning from vendor documentation: Google documents text rendering as a
 *   strength and OpenAI documents nothing. Vendor silence is not weakness —
 *   arena.ai has a dedicated text-rendering board and gpt-image-2 leads it by
 *   ~130-155 Elo, its LARGEST category margin. The rule was backwards.
 *   (The contrary figure circulating — "Nano Banana Pro 1198 beats GPT-Image
 *   1150" — is Google's own eval against GPT-Image **1**, five months before
 *   gpt-image-2 existed.)
 *   The `strongTextRendering` flag carried this direction rather than the
 *   vendor's: gpt-image-2 true, every Gemini model false. Retracting the ROUTING
 *   rule alone left the flag and the model `summary` strings still asserting the
 *   old version to anyone running `brain image models`, which is where a
 *   retracted claim survives a release. `tests/providers.test.ts` guards both.
 *   With gpt-image-2 retired, no model carries the flag: the lead was measured
 *   on it, and a successor's name is not a measurement.
 *
 * - "Gemini keeps characters consistent across edits." No independent
 *   benchmark for identity preservation exists. Google's own card puts
 *   character editing at 1054 / 1049 / 1044 — a tie inside the error bars.
 *   Only MULTI-character (up to 5) shows Pro ahead, 1135 vs 1122, and that is
 *   inside overlapping confidence intervals too. Not encoded as a winner.
 *
 * - "gpt-image-2 is best at editing." True on arena.ai (+74), NOT true on
 *   Artificial Analysis, which ranks Reve 2.1 first and puts gpt-image-2 13
 *   Elo over Nano Banana Pro. Two credible arenas, opposite verdicts: treated
 *   as roughly tied, which is why editing gets no exception entry.
 */
