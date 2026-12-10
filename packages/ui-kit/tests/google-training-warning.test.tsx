/**
 * Brain's training warning as markup (#5127): a pure function of props. A
 * tap's answer and geometry are the stories' play functions under
 * `stories/google/GoogleTrainingWarningCard.stories.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GoogleTrainingWarning } from "@schlessera/brain-ui-sdk/tool-contracts";

import {
  claudeSubscription,
  piGateway,
  trainingAccount,
} from "../fixtures/google-training-warnings.js";
import {
  GoogleTrainingWarningCard,
  trainingRecipientName,
  type GoogleTrainingRecipientView,
} from "../src/google/GoogleTrainingWarningCard.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}
const text = (doc: Document, name: string) =>
  doc.querySelector(`[data-google-training-${name}]`)?.textContent ?? null;

test("compile-time proof (tsc, not this runner): the host's warning payload type-checks as the card's recipient", () => {
  const payload: GoogleTrainingWarning = {
    request: "training",
    recipient: { kind: "model", ...claudeSubscription },
    account: trainingAccount,
  };
  const recipient: GoogleTrainingRecipientView = payload.recipient;
  expect(recipient.origin).toBe("https://api.anthropic.com");
});

describe("the pending warning", () => {
  const doc = draw(
    <GoogleTrainingWarningCard
      recipient={claudeSubscription}
      account={trainingAccount}
      onAnswer={() => {}}
    />,
  );
  test("names the recipient, how it sends, where to, and the Google account", () => {
    expect(doc.querySelector("h3")?.textContent, "TRAINING_CARD_QUESTION").toBe(
      "Send your Gmail results to Anthropic?",
    );
    expect(text(doc, "recipient"), "TRAINING_CARD_NAMES_RECIPIENT").toBe("Anthropic");
    expect(text(doc, "route")).toBe("Claude · subscription");
    expect(text(doc, "origin")).toBe("https://api.anthropic.com");
    expect(text(doc, "account"), "TRAINING_CARD_NAMES_ACCOUNT").toBe("odysseus@example.com");
  });
  test("says what Proceed confirms, and offers exactly Proceed and Don't send", () => {
    expect(text(doc, "ask")).toBe(
      "Proceed only if this Anthropic account does not train on your data. Brain can't check that setting for you.",
    );
    expect(
      [...doc.querySelectorAll("[data-google-training-choices] [data-bk-button]")].map((b) =>
        b.getAttribute("aria-label"),
      ),
      "TRAINING_CARD_TWO_CHOICES",
    ).toEqual([
      "Proceed: Anthropic does not train on my data",
      "Don't send, nothing reaches Google",
    ]);
  });
});

test("an address Brain does not know is named by its host, with no billing claimed", () => {
  expect(trainingRecipientName(piGateway)).toBe(
    "inference-gateway.harbour-of-phorcys.ithaca.example:8443",
  );
  const doc = draw(<GoogleTrainingWarningCard recipient={piGateway} account={trainingAccount} />);
  expect(text(doc, "route")).toBe("Pi");
});

describe("answered, it is one line with no choices", () => {
  for (const [answer, words] of [
    ["proceed", "Confirmed"],
    ["decline", "Not sent"],
  ] as const)
    test(answer, () => {
      const doc = draw(
        <GoogleTrainingWarningCard
          recipient={claudeSubscription}
          account={trainingAccount}
          answer={answer}
        />,
      );
      expect(text(doc, "line")).toBe(`${words} · Gmail to Anthropic · odysseus@example.com`);
      expect(
        doc.querySelector("[data-google-training-choices]"),
        "TRAINING_ANSWERED_NO_CHOICES",
      ).toBeNull();
    });
  test("closed elsewhere names no choice", () => {
    const doc = draw(
      <GoogleTrainingWarningCard
        recipient={claudeSubscription}
        account={trainingAccount}
        closed="expired"
      />,
    );
    expect(text(doc, "line")).toBe(
      "Ended without an answer · Gmail to Anthropic · odysseus@example.com",
    );
  });
});
