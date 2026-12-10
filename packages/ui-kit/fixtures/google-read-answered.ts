/**
 * Google's read requests the host answered without a card, and the chat's
 * read grants (#5215, #4207), in the Odysseus world on the pinned
 * 2026-07-12. Every Google string here is invented for the stories: the
 * shapes follow the elicitation guide, and no live Google text is copied
 * (#5122, rule 6). Times arrive formatted, as the kit takes them.
 */
import type { GoogleReadAnsweredEntry } from "../src/google/GoogleReadAnsweredLine.js";
import type { GoogleReadGrant } from "../src/google/GoogleReadGrantList.js";
import type { GmailDate } from "../src/google/shared.js";
import { draftRead, messageHostile, messageLong, messageRead, threadRead } from "./google-read-approvals.js";

const WITH_RESOURCE = ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
const LABELS = ["Allow", "Always allow this thread", "Always allow", "Don't allow"];

/** One thread read the session grant answered. */
export const answeredThread: GoogleReadAnsweredEntry = { id: "answered-loom", request: threadRead, choice: "ALLOW_ONCE" };

/** A search's own thread reads: the search's operation, Google's `get_thread`, one per hit. */
const hit = (id: string, threadId: string, subject: string, from: string, day: string): GoogleReadAnsweredEntry => ({
  id,
  choice: "ALLOW_ONCE",
  request: {
    operation: "gmail.search",
    tool: "get_thread",
    arguments: { threadId, messageFormat: "metadata" },
    choices: WITH_RESOURCE,
    labels: LABELS,
    message: `Read the thread **${subject}** · ${from} · ${day}`,
    question: "Allow Brain to run get_thread?",
    sessionGrant: false,
  },
});

export const searchHits: GoogleReadAnsweredEntry[] = [
  hit("answered-hit-1", "19a1c0de0f2b4a01", "The loom, again", "Penelope", "12 Jul"),
  hit("answered-hit-2", "19a1b2c94e7d3302", "Wool for the shroud", "Eurycleia", "11 Jul"),
  hit("answered-hit-3", "19a1a07733bd1c03", "Suitors at supper, a count", "Penelope", "9 Jul"),
];

/**
 * A change's own reads (#5517): an archive's re-preparation reading again the
 * two messages its first preparation read under the owner's cards, then a
 * draft save's read-back of the draft it just saved.
 */
export const changeReads: GoogleReadAnsweredEntry[] = [
  { id: "answered-change-1", choice: "ALLOW_ONCE", request: { ...messageRead, sessionGrant: false } },
  { id: "answered-change-2", choice: "ALLOW_ONCE", request: { ...messageRead, sessionGrant: false, arguments: { messageId: "19a1b97e44c0aa13", messageFormat: "full" },
    message: "Read the message **The bow of Eurytus** · Telemachus · 11 Jul" } },
];
export const draftReadBack: GoogleReadAnsweredEntry = { id: "answered-change-draft", choice: "ALLOW_ONCE", request: { ...draftRead, sessionGrant: false } };

/**
 * A thread read the session grant chose Allow once for, whose answer never
 * left (#5576): the chat's routing turned away while the request carrying it
 * waited for its token, so Google never received it.
 */
export const answeredWithheld: GoogleReadAnsweredEntry = { ...answeredThread, id: "answered-loom-withheld", withheld: { reason: "recipient_restricted" } };

/** A change's two reads, the second withheld: the policy changed before its answer left (#5576). */
export const changeReadsPartlyWithheld: GoogleReadAnsweredEntry[] = [changeReads[0]!, { ...changeReads[1]!, withheld: { reason: "policy_changed" } }];

/** A thread read whose dialog runs past three lines. */
export const answeredLong: GoogleReadAnsweredEntry = { id: "answered-long", request: messageLong, choice: "ALLOW_ONCE" };

/** A thread read whose dialog carries a link, an image, a tag and direction-changing characters: all of it stays text. */
export const answeredHostile: GoogleReadAnsweredEntry = { id: "answered-hostile", request: messageHostile, choice: "ALLOW_ONCE" };

const at = (short: string, full: string, iso: string): GmailDate => ({ short, full, iso });
const GRANTED = at("Sun 12 Jul 09:14", "Sunday 12 July 2026, 09:14", "2026-07-12T09:14:00+03:00");
const LAPSES = at("Mon 13 Jul 09:14", "Monday 13 July 2026, 09:14", "2026-07-13T09:14:00+03:00");

/** A thread grant early in its life. */
export const threadGrant: GoogleReadGrant = { id: "grant-threads", operation: "gmail.thread.get", grantedAt: GRANTED, expiresAt: LAPSES, answeredCount: 12, limit: 100 };

/** A search grant four requests from its limit. */
export const searchGrantNearLimit: GoogleReadGrant = {
  id: "grant-search",
  operation: "gmail.search",
  grantedAt: at("Sun 12 Jul 07:40", "Sunday 12 July 2026, 07:40", "2026-07-12T07:40:00+03:00"),
  expiresAt: at("Mon 13 Jul 07:40", "Monday 13 July 2026, 07:40", "2026-07-13T07:40:00+03:00"),
  answeredCount: 96,
  limit: 100,
};

/** A message grant the owner has just ended. */
export const messageGrantEnded: GoogleReadGrant = {
  id: "grant-messages",
  operation: "gmail.message.get",
  grantedAt: at("Sun 12 Jul 08:02", "Sunday 12 July 2026, 08:02", "2026-07-12T08:02:00+03:00"),
  expiresAt: at("Mon 13 Jul 08:02", "Monday 13 July 2026, 08:02", "2026-07-13T08:02:00+03:00"),
  answeredCount: 31,
  limit: 100,
  state: "ended",
};
