/**
 * Google's read approvals as the host relays them (#5208, #4207), in the
 * Odysseus world. Every Google string here (a label, a message, a question)
 * is invented for the stories: the shapes follow the elicitation guide, and
 * no live Google text is copied (#5122, rule 6).
 */
import type { GoogleReadItem, GoogleReadRequest } from "../src/google/GoogleReadApprovalCard.js";

const BASE = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"] as const;
const WITH_RESOURCE = ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"] as const;

/** A mail search: the query is the model's, and Google's message repeats it. */
export const searchRead: GoogleReadRequest = {
  operation: "gmail.search",
  tool: "search_threads",
  arguments: { query: "from:penelope after:2026/07/01", pageSize: 10 },
  choices: [...BASE],
  labels: ["Allow", "Always allow", "Don't allow"],
  message: "Search mail for **from:penelope after:2026/07/01**",
  question: "Allow Brain to run search_threads?",
  sessionGrant: true,
};

/** A thread read whose message names the thread: subject, sender and date. */
export const threadRead: GoogleReadRequest = {
  operation: "gmail.thread.get",
  tool: "get_thread",
  arguments: { threadId: "19a1c0de0f2b4a01", messageFormat: "full" },
  choices: [...WITH_RESOURCE],
  labels: ["Allow", "Always allow this thread", "Always allow", "Don't allow"],
  message: "Read the thread **The loom, again** · Penelope · 12 Jul",
  question: "Allow Brain to run get_thread?",
  sessionGrant: true,
};

/** The same read without the resource choice: Allow once, the tool-wide Always, and Deny. */
export const threadReadNoResource: GoogleReadRequest = {
  ...threadRead,
  choices: [...BASE],
  labels: ["Allow", "Always allow", "Don't allow"],
};

export const messageRead: GoogleReadRequest = {
  operation: "gmail.message.get",
  tool: "get_message",
  arguments: { messageId: "19a1b97e44c0aa12", messageFormat: "full" },
  choices: [...WITH_RESOURCE],
  labels: ["Allow", "Always allow this message", "Always allow", "Don't allow"],
  message: "Read the message **Pigs, and a stranger at the hut** · Eumaeus · 10 Jul",
  question: "Allow Brain to run get_message?",
  sessionGrant: true,
};

export const draftRead: GoogleReadRequest = {
  operation: "gmail.draft.get",
  tool: "get_draft",
  arguments: { draftId: "r-4471902215" },
  choices: [...BASE],
  labels: ["Allow", "Always allow", "Don't allow"],
  message: "Read the draft **Leaving for Sparta**",
  question: "Allow Brain to run get_draft?",
  sessionGrant: true,
};

export const labelsList: GoogleReadRequest = {
  operation: "gmail.labels.list",
  tool: "list_labels",
  arguments: {},
  choices: [...BASE],
  labels: ["Allow", "Always allow", "Don't allow"],
  message: "List the labels in this mailbox",
  question: "Allow Brain to run list_labels?",
  sessionGrant: true,
};

/** A value Brain does not know, with Google's own label: shown under that label, inert, hidden characters drawn. */
export const unknownChoiceLabelled: GoogleReadRequest = {
  ...threadRead,
  choices: ["ALLOW_ONCE", "ALLOW_DOMAIN_ALWAYS", "DENY_ONCE"],
  labels: ["Allow", "Always allow mail from \u202Eexample.ithaca", "Don't allow"],
};

/** A value Brain does not know and Google sent no labels at all: the raw value is the label. */
export const unknownChoiceBare: GoogleReadRequest = {
  ...threadRead,
  choices: ["ALLOW_ONCE", "ALLOW_TEAM_ALWAYS", "DENY_ONCE"],
  labels: undefined,
};

/** A raw value carrying a zero-width space, with no labels: drawn with its marker on the button and in the request. */
export const unknownChoiceHostileValue: GoogleReadRequest = {
  ...threadRead,
  choices: ["ALLOW_ONCE", "ALLOW_\u200BDOMAIN_ALWAYS", "DENY_ONCE"],
  labels: undefined,
};

/** Google's label at its 256-character bound with no break opportunity. */
export const unknownChoiceLongLabel: GoogleReadRequest = {
  ...threadRead,
  choices: ["ALLOW_ONCE", "ALLOW_DOMAIN_ALWAYS", "DENY_ONCE"],
  labels: ["Allow", `Alwaysallow${"ithaca".repeat(40)}`, "Don't allow"],
};

/** The host cannot record a grant here, so Brain's session choice is absent. */
export const noSessionGrant: GoogleReadRequest = { ...threadRead, sessionGrant: false };

/** A long query, with operators, that has to wrap at 320px. */
export const longQuery: GoogleReadRequest = {
  ...searchRead,
  arguments: {
    query:
      "from:(penelope OR telemachus OR eumaeus) to:odysseus subject:(\"the loom\" OR shroud OR suitors) after:2026/06/01 before:2026/07/12 -label:archived has:attachment larger:2M filename:shroud-pattern.pdf",
    pageSize: 25,
  },
  message: "Search mail for **from:(penelope OR telemachus OR eumaeus) to:odysseus subject:(\"the loom\" OR shroud OR suitors) after:2026/06/01**",
};

/** Google's message only repeats the question: the tool has no preview of its own. */
export const messageRepeatsQuestion: GoogleReadRequest = { ...threadRead, message: "Allow Brain to run get_thread?" };

/** A message past three lines: it folds behind "Show all". */
export const messageLong: GoogleReadRequest = {
  ...threadRead,
  message: [
    "Read the thread **The loom, again** · Penelope · 12 Jul",
    "Participants: Penelope, Eurycleia, Antinous, Eurymachus, Amphinomus",
    "Messages: 14 · Attachments: shroud-pattern.pdf, suitors-list.ods",
    "Labels: Household, Suitors, Follow up",
    "Last message: The shroud for Laertes is unpicked again tonight; the suitors suspect nothing yet.",
  ].join("\n"),
};

/** A message carrying a link, an image, a tag, a right-to-left override in bold and a right-to-left mark outside it: all of it stays text. */
export const messageHostile: GoogleReadRequest = {
  ...threadRead,
  message:
    "Read the thread **Invoice for the shroud wool \u202Etxt.exe** · see\u200F [the ledger](https://ithaca-steward.example/ledger) ![seal](https://ithaca-steward.example/seal.png) <img src=\"https://ithaca-steward.example/pixel.png\">",
};

/** No message from Google at all. */
export const noMessage: GoogleReadRequest = { ...threadRead, message: undefined };

/** A message read whose Google message only repeats the question, as the #5122 spike saw on every read. */
export const messageReadRepeatsQuestion: GoogleReadRequest = { ...messageRead, message: "Allow Brain to run get_message?" };

// The mail a read is for, as Brain recorded it from this chat's own earlier results (#5268).
// Dates arrive formatted, as ui-react formats them: the kit never computes a time.

/** A record that names its mail. */
type Named = Extract<GoogleReadItem, { known: true }>;

/** The loom thread, named from an earlier search in this chat. */
export const itemThread: Named = {
  known: true,
  subject: "The loom, again",
  sender: "Penelope",
  date: { short: "Sun 12 Jul 18:02", full: "Sunday 12 July 2026, 18:02", iso: "2026-07-12T18:02:00Z" },
};

/** Eumaeus's message, named from an earlier thread read in this chat. */
export const itemMessage: Named = {
  known: true,
  subject: "Pigs, and a stranger at the hut",
  sender: "Eumaeus",
  date: { short: "Fri 10 Jul 07:40", full: "Friday 10 July 2026, 07:40", iso: "2026-07-10T07:40:00Z" },
};

/** An id none of this chat's results returned: Brain cannot name it. */
export const itemUnknown: GoogleReadItem = { known: false, reason: "not_returned" };

/** Brain cannot be sure: this chat's record of its results is incomplete, so it neither names the mail nor says it is not from here. */
export const itemUnavailable: GoogleReadItem = { known: false, reason: "unavailable" };

/** A subject far longer than a line, with an unbroken file name in it, that has to wrap at 320px. */
export const itemLongSubject: Named = {
  ...itemThread,
  subject:
    "Re: Re: Fwd: The shroud for Laertes is unpicked again tonight, the suitors suspect nothing yet, and Eurycleia asks whether the loom should move to the upper chamber before Antinous comes back from the harbour; attached: shroud-pattern-final-v12-laertes-burial-cloth-ithaca-household-2026-07-12.pdf",
};

/** A subject and a sender carrying a link, an image, a tag and direction-changing characters: all of it stays text. */
export const itemHostile: Named = {
  known: true,
  subject: "Invoice for the shroud wool \u202Etxt.exe [the ledger](https://ithaca-steward.example/ledger) ![seal](https://ithaca-steward.example/seal.png)",
  sender: "Antinous \u2067[the steward](https://ithaca-steward.example/)\u2069 <img src=\"https://ithaca-steward.example/pixel.png\"> \u200F",
  date: { short: "Sat 11 Jul 23:50", full: "Saturday 11 July 2026, 23:50", iso: "2026-07-11T23:50:00Z" },
};

/** A record with no subject and no sender display name: only the date is known. */
export const itemMissing: Named = { known: true, subject: null, sender: null, date: itemThread.date };

/** A subject and a sender the host cut to fit. */
export const itemCut: Named = { ...itemThread, subjectTruncated: true, senderTruncated: true };
