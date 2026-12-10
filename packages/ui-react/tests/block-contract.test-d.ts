/**
 * The `show_block` schema's tone lists are the kit's unions, in both
 * directions (D41 §4). The kit exports types and the schema needs runtime
 * lists, so a member added to one and not the other would otherwise drift
 * silently: the schema would admit a colour the kit cannot draw, or the kit
 * would grow a tone the model is never offered. `BlockCard` is typed by the
 * payload, which catches the field shapes; this file catches the enums.
 */

import type {
  ContactKind,
  ContactTone,
  DeltaTone,
  QuoteTone,
  StepListVariant,
  StepState,
  SuggestionChipsProps,
  SuggestionItem,
  Tone,
  TrackerAction,
  TrackerEvent,
  ValueTone,
} from "@schlessera/brain-ui-kit";
import type { Block } from "@schlessera/brain-ui-sdk/client";
import type {
  BLOCK_CONTACT_KINDS,
  BLOCK_CONTACT_TONES,
  BLOCK_DELTA_TONES,
  BLOCK_QUOTE_TONES,
  BLOCK_STEP_STATES,
  BLOCK_STEP_VARIANTS,
  BLOCK_TONES,
  BLOCK_TRACKER_ACTIONS,
  BLOCK_VALUE_TONES,
} from "../../ui-sdk/src/tool-contracts/blocks.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

type Member<L extends readonly string[]> = L[number];

type TonesMatch = Assert<Equal<Member<typeof BLOCK_TONES>, Tone>>;
type ValueTonesMatch = Assert<Equal<Member<typeof BLOCK_VALUE_TONES>, ValueTone>>;
type DeltaTonesMatch = Assert<Equal<Member<typeof BLOCK_DELTA_TONES>, DeltaTone>>;
type StepVariantsMatch = Assert<Equal<Member<typeof BLOCK_STEP_VARIANTS>, StepListVariant>>;
type StepStatesMatch = Assert<Equal<Member<typeof BLOCK_STEP_STATES>, StepState>>;
type QuoteTonesMatch = Assert<Equal<Member<typeof BLOCK_QUOTE_TONES>, QuoteTone>>;
type ContactKindsMatch = Assert<Equal<Member<typeof BLOCK_CONTACT_KINDS>, ContactKind>>;
type ContactTonesMatch = Assert<Equal<Member<typeof BLOCK_CONTACT_TONES>, ContactTone>>;
type TrackerActionsMatch = Assert<Equal<Member<typeof BLOCK_TRACKER_ACTIONS>, TrackerAction>>;

/*
 * `tracker` (#1001): an event's keys equal the kit's `TrackerEvent` keys in
 * both directions, so neither side can grow an identity field (a repository,
 * a number) the other does not know about.
 */
type TrackerEventKeysMatch = Assert<
  Equal<keyof Extract<Block, { kind: "tracker" }>["events"][number], keyof TrackerEvent>
>;

/*
 * `suggestions` (#40, D50) is the one block not drawn by the kit component it
 * mirrors — the app's closing row draws it — so `BlockCard`'s typing cannot
 * catch a drift. Its payload is the DATA projection of `SuggestionChips`: the
 * item carries every `SuggestionItem` field except `onClick` (a callback) and
 * `tone` (a suggestion never carries an effect, so it is never amber), and the
 * block carries the row's `label`. Keys equal in both directions, so a field
 * added to the kit fails here until it is carried or excluded by name.
 *
 * `cost`, `disabled` and `why` (#945, D52 §2) are excluded by name: they are
 * the app's own truth about a command's spend and availability. A model-offered
 * chip only fills the composer and never sends (D50), so it has no cost to
 * print, and a model cannot declare a command unavailable.
 */
type SuggestionsBlock = Extract<Block, { kind: "suggestions" }>;
type SuggestionItemKeysMatch = Assert<
  Equal<
    keyof SuggestionsBlock["items"][number],
    keyof Omit<SuggestionItem, "onClick" | "tone" | "cost" | "disabled" | "why">
  >
>;
type SuggestionRowKeysMatch = Assert<
  Equal<
    Exclude<keyof SuggestionsBlock, "kind" | "items">,
    keyof Pick<SuggestionChipsProps, "label">
  >
>;
// The label is the prompt itself, so the kit's string is the payload's string.
type SuggestionLabelMatches = Assert<
  Equal<SuggestionsBlock["items"][number]["label"], SuggestionItem["label"]>
>;

export type {
  SuggestionItemKeysMatch,
  SuggestionRowKeysMatch,
  SuggestionLabelMatches,
  TonesMatch,
  ValueTonesMatch,
  DeltaTonesMatch,
  StepVariantsMatch,
  StepStatesMatch,
  QuoteTonesMatch,
  ContactKindsMatch,
  ContactTonesMatch,
  TrackerActionsMatch,
  TrackerEventKeysMatch,
};
