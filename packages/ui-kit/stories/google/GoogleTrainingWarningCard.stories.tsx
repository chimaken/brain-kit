import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";

import {
  claudeSubscription,
  piGateway,
  piOpenAiKey,
  trainingAccount,
} from "../../fixtures/google-training-warnings.js";
import { GoogleTrainingWarningCard } from "../../src/google/GoogleTrainingWarningCard.js";
import { stage } from "../_stage.js";
import { card, desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * Brain's training warning (#5127; ruling 7, Nov 30 Q7). The first time a
 * Gmail result would reach a model provider the owner has not confirmed for
 * this Google account, the read stops here: the card names the recipient and
 * the account, says the owner is confirming that this provider does not
 * train on their data, and offers Proceed and Don't send. Answered, it is
 * one line, as Google's read card is.
 */
const meta = preview.meta({
  title: "Gmail/GoogleTrainingWarningCard",
  component: GoogleTrainingWarningCard,
  decorators: [stage],
  args: { recipient: claudeSubscription, account: trainingAccount, onAnswer: fn() },
});

const choiceNames = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("[data-google-training-choices] [data-bk-button]")].map(
    (b) => b.getAttribute("aria-label") ?? "",
  );
const fact = (root: HTMLElement, name: string) =>
  root.querySelector<HTMLElement>(`[data-google-training-${name}]`)!.textContent;

/** Claude on the subscription, at Anthropic's address: who receives the mail, from which account, and the two choices. */
export const Subscription = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByRole("group", { name: "Brain asks: Send your Gmail results to Anthropic?" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("heading", { name: "Send your Gmail results to Anthropic?" }),
    ).toBeVisible();
    await expect(fact(canvasElement, "recipient"), "TRAINING_CARD_NAMES_RECIPIENT").toBe(
      "Anthropic",
    );
    await expect(fact(canvasElement, "route")).toBe("Claude · subscription");
    await expect(fact(canvasElement, "origin")).toBe("https://api.anthropic.com");
    await expect(fact(canvasElement, "account"), "TRAINING_CARD_NAMES_ACCOUNT").toBe(
      "odysseus@example.com",
    );
    await expect(fact(canvasElement, "ask"), "TRAINING_CARD_SAYS_WHAT_IS_CONFIRMED").toBe(
      "Proceed only if this Anthropic account does not train on your data. Brain can't check that setting for you.",
    );
    await expect(choiceNames(canvasElement), "TRAINING_CARD_TWO_CHOICES").toEqual([
      "Proceed: Anthropic does not train on my data",
      "Don't send, nothing reaches Google",
    ]);
    await expect(fact(canvasElement, "note")).toBe(
      "Brain remembers this for Anthropic and odysseus@example.com, and won't ask again for them. You can withdraw it.",
    );
  },
});
export const SubscriptionNarrow = Subscription.extend({ ...narrow });

/** Pi with an API key at OpenAI's address: the billing reads as an API key. */
export const ApiKey = meta.story({
  args: { recipient: piOpenAiKey },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByRole("heading", { name: "Send your Gmail results to OpenAI?" }),
    ).toBeVisible();
    await expect(fact(canvasElement, "route")).toBe("Pi · API key");
  },
});
export const ApiKeyNarrow = ApiKey.extend({ ...narrow });

/** An address Brain does not know: the card names its host, shows the whole address wrapped, and claims no billing. */
export const UnknownGateway = meta.story({
  args: { recipient: piGateway },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByRole("heading", {
        name: "Send your Gmail results to inference-gateway.harbour-of-phorcys.ithaca.example:8443?",
      }),
    ).toBeVisible();
    await expect(fact(canvasElement, "route"), "an unknown billing is not named").toBe("Pi");
    await expect(fact(canvasElement, "origin")).toBe(
      "https://inference-gateway.harbour-of-phorcys.ithaca.example:8443",
    );
  },
});
export const UnknownGatewayNarrow = UnknownGateway.extend({ ...narrow });

/** Proceed and Don't send each answer once, with their own value. */
export const Answers = meta.story({
  ...desktop,
  play: async ({ args, canvas }) => {
    await canvas
      .getByRole("button", { name: "Proceed: Anthropic does not train on my data" })
      .click();
    await expect(args.onAnswer, "TRAINING_CARD_PROCEED").toHaveBeenLastCalledWith("proceed");
    await canvas.getByRole("button", { name: "Don't send, nothing reaches Google" }).click();
    await expect(args.onAnswer, "TRAINING_CARD_DECLINE").toHaveBeenLastCalledWith("decline");
    await expect(args.onAnswer).toHaveBeenCalledTimes(2);
  },
});

/** Proceeded: one line, no choice offered again. */
export const Confirmed = meta.story({
  args: { answer: "proceed" },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const line = canvasElement.querySelector<HTMLElement>("[data-google-training-line]")!;
    await expect(line.textContent).toBe("Confirmed · Gmail to Anthropic · odysseus@example.com");
    const text = line.querySelector<HTMLElement>("[data-google-training-line-text]")!;
    await expect(text.getBoundingClientRect().height, "TRAINING_ANSWERED_ONE_LINE").toBeLessThan(
      1.5 * parseFloat(getComputedStyle(text).lineHeight),
    );
    await expect(
      card(canvasElement).querySelector("[data-google-training-choices]"),
      "no choice is offered again",
    ).toBeNull();
  },
});
export const ConfirmedNarrow = Confirmed.extend({ ...narrow });

/** Don't send: one line saying nothing was sent. */
export const NotSent = meta.story({
  args: { answer: "decline" },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(canvasElement.querySelector("[data-google-training-line]")!.textContent).toBe(
      "Not sent · Gmail to Anthropic · odysseus@example.com",
    );
  },
});
export const NotSentNarrow = NotSent.extend({ ...narrow });

/** Closed with no answer from this screen: its own words, no choice claimed. */
export const Expired = meta.story({
  args: { closed: "expired" },
  ...desktop,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("[data-google-training-line]")!.textContent).toBe(
      "Ended without an answer · Gmail to Anthropic · odysseus@example.com",
    );
  },
});

/** The answered line opens to the whole warning, with what was chosen and no buttons. */
export const ConfirmedOpen = meta.story({
  args: { answer: "proceed" },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    const line = canvas.getByRole("button", { name: /^Confirmed/ });
    await expect(line).toHaveAttribute("aria-expanded", "false");
    await line.click();
    await expect(line).toHaveAttribute("aria-expanded", "true");
    await expect(
      canvas.getByRole("heading", { name: "Send your Gmail results to Anthropic?" }),
    ).toBeVisible();
    await expect(fact(canvasElement, "answer")).toBe(
      "You confirmed that Anthropic does not train on your data, for this Google account.",
    );
    await expect(canvasElement.querySelector("[data-google-training-choices]")).toBeNull();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
  },
});
export const ConfirmedOpenNarrow = ConfirmedOpen.extend({ ...narrow });
