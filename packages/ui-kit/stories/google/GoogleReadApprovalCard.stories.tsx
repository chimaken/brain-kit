import preview from "#.storybook/preview";
import { expect, fn, waitFor } from "storybook/test";

import {
  draftRead, labelsList, longQuery, messageHostile, messageLong, messageRead, messageRepeatsQuestion, noMessage, noSessionGrant, searchRead,
  threadRead, threadReadNoResource, unknownChoiceBare, unknownChoiceHostileValue, unknownChoiceLabelled, unknownChoiceLongLabel,
} from "../../fixtures/google-read-approvals.js";
import { GoogleReadApprovalCard } from "../../src/google/GoogleReadApprovalCard.js";
import { stage } from "../_stage.js";
import { card, containment, desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * Google's approval of one mail read (#5208; ruling 8, the session-grant
 * amendment, card design D1–D7). Brain's question is the title; Google's
 * message sits under it, inert; every choice Google offers is one tap, in
 * Google's order, with Brain's "Allow for this session" right after Allow
 * once; the rest of Google's request is collapsed; answered, the card is
 * one line.
 */
const meta = preview.meta({
  title: "Gmail/GoogleReadApprovalCard",
  component: GoogleReadApprovalCard,
  decorators: [stage],
  args: { request: threadRead, onAnswer: fn() },
});

/** The choice buttons' visible labels, in order. */
const choiceNames = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("[data-google-choices] [data-bk-button]")].map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "");

/** A thread read whose message names the thread, with both Always choices and the session choice. */
export const ThreadRead = meta.story({
  args: { request: threadRead },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 6 });
    await expect(canvas.getByRole("heading", { name: "Read this email thread?" })).toBeVisible();
    await expect(choiceNames(canvasElement)).toEqual([
      "Allow once",
      "Allow for this session, Brain",
      "Always allow this thread, Google account",
      "Always allow reading any thread, Google account",
      "Don't allow",
    ]);
    const strings = ["The loom, again", "Penelope"];
    const where = containment(canvasElement, strings);
    await expect(where.unguarded, "nothing Google wrote sits outside an untrusted field").toEqual([]);
    await expect(where.guarded, "each one is on screen, inside one").toEqual(strings);
    await expect(canvasElement.textContent, "the raw tool name and the id stay collapsed").not.toContain("get_thread");
    await expect(canvasElement.textContent).not.toContain("19a1c0de0f2b4a01");
  },
});
export const ThreadReadNarrow = ThreadRead.extend({ ...narrow });

/** A mail search: the query is shown inert, with the page size. */
export const Search = meta.story({
  args: { request: searchRead },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    await expect(canvas.getByRole("heading", { name: "Search your mail?" })).toBeVisible();
    await expect(choiceNames(canvasElement)).toEqual(["Allow once", "Allow for this session, Brain", "Always allow searching your mail, Google account", "Don't allow"]);
    const query = canvasElement.querySelector("[data-google-arguments] [data-untrusted-field]");
    await expect(query?.textContent).toBe("from:penelope after:2026/07/01");
    await expect(canvasElement.querySelector("[data-google-arguments]")!.textContent).toContain("Up to 10 threads");
  },
});
export const SearchNarrow = Search.extend({ ...narrow });

export const MessageRead = meta.story({
  args: { request: messageRead },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 6 });
    await expect(canvas.getByRole("heading", { name: "Read this email?" })).toBeVisible();
    await expect(choiceNames(canvasElement)).toContain("Always allow this email, Google account");
  },
});
export const MessageReadNarrow = MessageRead.extend({ ...narrow });

export const DraftRead = meta.story({
  args: { request: draftRead },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    await expect(canvas.getByRole("heading", { name: "Read this draft?" })).toBeVisible();
  },
});
export const DraftReadNarrow = DraftRead.extend({ ...narrow });

export const LabelsList = meta.story({
  args: { request: labelsList },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    await expect(canvas.getByRole("heading", { name: "List your mail labels?" })).toBeVisible();
    await expect(canvasElement.querySelector("[data-google-arguments]"), "a label list has no arguments to show").toBeNull();
  },
});
export const LabelsListNarrow = LabelsList.extend({ ...narrow });

/** The other choice set: no resource choice, so one Always. */
export const WithoutResourceChoice = meta.story({
  args: { request: threadReadNoResource },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    await expect(choiceNames(canvasElement)).toEqual(["Allow once", "Allow for this session, Brain", "Always allow reading any thread, Google account", "Don't allow"]);
  },
});
export const WithoutResourceChoiceNarrow = WithoutResourceChoice.extend({ ...narrow });

/** A value Brain does not know, with Google's label: shown, inert, its hidden character drawn as a marker. */
export const UnknownChoiceLabelled = meta.story({
  args: { request: unknownChoiceLabelled },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    const names = choiceNames(canvasElement);
    await expect(names[2], "Google's label, its override said in words, marked as Google's").toBe(
      "Always allow mail from hidden character: right-to-left override example.ithaca, Google's words",
    );
    const button = [...canvasElement.querySelectorAll<HTMLElement>("[data-google-choices] [data-bk-button]")][2]!;
    await expect(button.textContent).toContain("‹U+202E›");
    await expect(button.textContent).not.toContain("\u202E");
  },
});
export const UnknownChoiceLabelledNarrow = UnknownChoiceLabelled.extend({ ...narrow });

/** A value Brain does not know, and no labels from Google: the raw value is its label. */
export const UnknownChoiceBare = meta.story({
  args: { request: unknownChoiceBare },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    await expect(choiceNames(canvasElement)).toEqual(["Allow once", "Allow for this session, Brain", "ALLOW_TEAM_ALWAYS, Google's words", "Don't allow"]);
  },
});
export const UnknownChoiceBareNarrow = UnknownChoiceBare.extend({ ...narrow });

/** The host cannot record a grant: no session choice. */
export const SessionAbsent = meta.story({
  args: { request: noSessionGrant },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    await expect(canvasElement.querySelector("[data-google-session-choice]")).toBeNull();
    await expect(choiceNames(canvasElement)[0]).toBe("Allow once");
  },
});
export const SessionAbsentNarrow = SessionAbsent.extend({ ...narrow });

/** A tainted chat: the card carries the banner. */
export const Tainted = meta.story({
  args: { request: threadRead, tainted: true },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 6 });
    const banner = canvasElement.querySelector("[data-google-taint]");
    await expect(banner?.textContent).toBe("This chat may have read text you didn't write, and that text can steer this read. Allow it only if you asked for it.");
  },
});
export const TaintedNarrow = Tainted.extend({ ...narrow });

/** A long query wraps inside the card at 320px. */
export const LongQuery = meta.story({
  args: { request: longQuery },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
    await expect(canvasElement.querySelector("[data-google-arguments]")!.textContent).toContain("filename:shroud-pattern.pdf");
  },
});
export const LongQueryNarrow = LongQuery.extend({ ...narrow });

/** Google's message only repeats the question. */
export const MessageRepeatsQuestion = meta.story({
  args: { request: messageRepeatsQuestion },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 6 });
    await expect(canvasElement.querySelector("[data-google-message] [data-untrusted-text]")!.textContent).toBe("Allow Brain to run get_thread?");
  },
});
export const MessageRepeatsQuestionNarrow = MessageRepeatsQuestion.extend({ ...narrow });

/** Past three lines, Google's message folds behind "Show all", and opens in place. */
export const MessageLong = meta.story({
  args: { request: messageLong },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    const body = canvasElement.querySelector<HTMLElement>("[data-google-message] [data-untrusted-text]")!;
    const lineHeight = parseFloat(getComputedStyle(body).lineHeight);
    await waitFor(() => expect(canvas.getByRole("button", { name: "Show all" })).toBeVisible());
    await expect(body.getBoundingClientRect().height, "three lines show").toBeLessThanOrEqual(3 * lineHeight + 1);
    await expect(body.hasAttribute("data-cut"), "the cut fades").toBe(true);
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 7 });
    await userEvent.click(canvas.getByRole("button", { name: "Show all" }));
    await expect(body.getBoundingClientRect().height, "all five lines show").toBeGreaterThan(4 * lineHeight);
    await expect(canvas.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  },
});
export const MessageLongNarrow = MessageLong.extend({ ...narrow });

/** A link, an image, a tag and a right-to-left override in Google's message: all of it stays text. */
export const MessageHostile = meta.story({
  args: { request: messageHostile },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 6 });
    const message = canvasElement.querySelector<HTMLElement>("[data-google-message]")!;
    await expect(message.querySelectorAll("a, img, button[data-link], [role='link']").length, "no link, no image").toBe(0);
    await expect(message.textContent).toContain("[the ledger](https://ithaca-steward.example/ledger)");
    await expect(message.textContent).toContain("![seal](https://ithaca-steward.example/seal.png)");
    await expect(message.textContent).toContain("<img src=");
    await expect([...message.querySelectorAll("[data-hidden-char]")].map((el) => el.getAttribute("data-hidden-char"))).toEqual(["‹U+202E›", "‹U+200F›"]);
    await expect(message.textContent).not.toContain("\u202E");
    await expect(message.textContent).not.toContain("\u200F");
    await expect(message.querySelector("strong")?.textContent, "bold is kept").toContain("Invoice for the shroud wool");
  },
});
export const MessageHostileNarrow = MessageHostile.extend({ ...narrow });

/** No message from Google: no quoted block. */
export const NoMessage = meta.story({
  args: { request: noMessage },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 6 });
    await expect(canvasElement.querySelector("[data-google-message]")).toBeNull();
  },
});
export const NoMessageNarrow = NoMessage.extend({ ...narrow });

/** "Google's request", opened: Google's question, each raw value beside Google's label, the tool and the ids. */
export const GoogleRequestOpen = meta.story({
  args: { request: threadRead },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    const toggle = canvas.getByRole("button", { name: "Google's request" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(canvasElement.textContent, "Google's question is not on the card until opened").not.toContain("Allow Brain to run get_thread?");
    await userEvent.click(toggle);
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const details = canvasElement.querySelector<HTMLElement>("[data-google-request-details]")!;
    await expect(details.textContent).toContain("Allow Brain to run get_thread?");
    await expect([...details.querySelectorAll("[data-google-raw-choices] li")].map((li) => li.textContent)).toEqual([
      "ALLOW_ONCE · Allow",
      "ALLOW_RESOURCE_ALWAYS · Always allow this thread",
      "ALLOW_TOOL_ALWAYS · Always allow",
      "DENY_ONCE · Don't allow",
    ]);
    await expect(details.textContent).toContain("get_thread");
    await expect(details.textContent).toContain("19a1c0de0f2b4a01");
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 6 });
  },
});
export const GoogleRequestOpenNarrow = GoogleRequestOpen.extend({ ...narrow });

/** Each choice answers with exactly its value; the session choice answers Allow once and asks for the grant. */
export const Answers = meta.story({
  args: { request: threadRead },
  ...desktop,
  play: async ({ canvas, args, userEvent }) => {
    const onAnswer = args.onAnswer as ReturnType<typeof fn>;
    for (const [name, answer] of [
      ["Allow once", { choice: "ALLOW_ONCE" }],
      ["Allow for this session, Brain", { choice: "ALLOW_ONCE", forSession: true }],
      ["Always allow this thread, Google account", { choice: "ALLOW_RESOURCE_ALWAYS" }],
      ["Always allow reading any thread, Google account", { choice: "ALLOW_TOOL_ALWAYS" }],
      ["Don't allow", { choice: "DENY_ONCE" }],
    ] as const) {
      await userEvent.click(canvas.getByRole("button", { name }));
      await expect(onAnswer).toHaveBeenLastCalledWith(answer);
    }
    await expect(onAnswer).toHaveBeenCalledTimes(5);
  },
});

/** An unknown choice answers with its raw value, unchanged. */
export const AnswersUnknown = meta.story({
  args: { request: unknownChoiceBare },
  ...desktop,
  play: async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "ALLOW_TEAM_ALWAYS, Google's words" }));
    await expect(args.onAnswer).toHaveBeenLastCalledWith({ choice: "ALLOW_TEAM_ALWAYS" });
  },
});

/** A hidden character in a raw choice value: a marker on the button and in the opened request, never the character. */
export const UnknownChoiceHostileValue = meta.story({
  args: { request: unknownChoiceHostileValue },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Google's request" }));
    const raw = canvasElement.querySelector<HTMLElement>("[data-google-raw-choices]")!;
    await expect(raw.querySelector("[data-hidden-char]")?.getAttribute("data-hidden-char"), "RAW_VALUE_MARKED").toBe("‹U+200B›");
    await expect(raw.textContent).not.toContain("\u200B");
    const button = [...canvasElement.querySelectorAll<HTMLElement>("[data-google-choices] [data-bk-button]")].at(-2)!;
    await expect(button.textContent).toContain("‹U+200B›");
    await expect(button.textContent).not.toContain("\u200B");
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
  },
});
export const UnknownChoiceHostileValueNarrow = UnknownChoiceHostileValue.extend({ ...narrow });

/** Google's label at its 256-character bound, unbroken: it wraps inside its button at 320px. */
export const UnknownChoiceLongLabel = meta.story({
  args: { request: unknownChoiceLongLabel },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 5 });
  },
});
export const UnknownChoiceLongLabelNarrow = UnknownChoiceLongLabel.extend({ ...narrow });

/** Answered: one line with the choice, the operation and the first line of Google's message (D7). */
export const AnsweredOnce = meta.story({
  args: { request: messageLong, answer: { choice: "ALLOW_ONCE" } },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const line = canvasElement.querySelector<HTMLElement>("[data-google-answered-line]")!;
    await expect(line.textContent).toBe("Allowed once · Read thread · Read the thread The loom, again · Penelope · 12 Jul");
    const text = line.querySelector<HTMLElement>("[data-google-answered-text]")!;
    // Half a line of slack: two lines measure a hair under twice the line height.
    await expect(text.getBoundingClientRect().height, "ANSWERED_ONE_LINE").toBeLessThan(1.5 * parseFloat(getComputedStyle(text).lineHeight));
    await expect(card(canvasElement).querySelector("[data-google-choices]"), "no choice is offered again").toBeNull();
  },
});
export const AnsweredOnceNarrow = AnsweredOnce.extend({ ...narrow });

export const AnsweredSession = meta.story({
  args: { request: searchRead, answer: { choice: "ALLOW_ONCE", forSession: true } },
  ...desktop,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("[data-google-answered-line]")!.textContent).toMatch(/^Allowed for this session · Mail search · /);
  },
});
export const AnsweredSessionNarrow = AnsweredSession.extend({ ...narrow });

export const AnsweredDenied = meta.story({
  args: { request: messageRead, answer: { choice: "DENY_ONCE" } },
  ...desktop,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("[data-google-answered-line]")!.textContent).toMatch(/^Not allowed · Read email · /);
  },
});
export const AnsweredDeniedNarrow = AnsweredDenied.extend({ ...narrow });

/** The answered line opens to the whole card, with the choice made and no buttons. */
export const AnsweredOpen = meta.story({
  args: { request: threadRead, answer: { choice: "ALLOW_RESOURCE_ALWAYS" } },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    const line = canvas.getByRole("button", { name: /^Always allowed this thread · Read thread/ });
    await userEvent.click(line);
    await expect(line).toHaveAttribute("aria-expanded", "true");
    await expect(canvas.getByRole("heading", { name: "Read this email thread?" })).toBeVisible();
    await expect(canvasElement.querySelector("[data-google-answer]")!.textContent).toBe("You chose: Always allow this thread");
    await expect(canvasElement.querySelector("[data-google-choices]")).toBeNull();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
  },
});
export const AnsweredOpenNarrow = AnsweredOpen.extend({ ...narrow });

/** Settled without an answer from this screen: answered on another, or closed by the host. No choice is named. */
export const ClosedElsewhere = meta.story({
  args: { request: threadRead, closed: "answered" },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(canvasElement.querySelector("[data-google-answered-line]")!.textContent).toMatch(/^Answered on another device · Read thread · /);
  },
});
export const ClosedElsewhereNarrow = ClosedElsewhere.extend({ ...narrow });

export const ClosedUnanswered = meta.story({
  args: { request: searchRead, closed: "expired" },
  ...desktop,
  play: async ({ canvas, canvasElement, userEvent }) => {
    await expect(canvasElement.querySelector("[data-google-answered-line]")!.textContent).toMatch(/^Ended without an answer · Mail search · /);
    await userEvent.click(canvas.getByRole("button", { name: /^Ended without an answer/ }));
    await expect(canvasElement.querySelector("[data-google-answer]"), "no choice is claimed").toBeNull();
    await expect(canvasElement.querySelector("[data-google-choices]")).toBeNull();
  },
});
export const ClosedUnansweredNarrow = ClosedUnanswered.extend({ ...narrow });
