/** Synthetic Odysseus mail on example.com, 2026-07-12, served by the loopback MCP fixture. */
import { GOOGLE_GMAIL_WRITE_SCOPE, writeGoogleTokenFile } from "@schlessera/brain-common/internal/google-token";
import type { McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import { fakeMcp, type Step } from "../../../common/tests/support/google-mcp.js";

export const HALL = "19a0c3d2e4f50601";
export const HALL_REPLY = "19a0c3d2e4f50602";
export const SWINE = "19a0c3d2e4f50700";
export const DRAFT = "r-1234567890123456789";
export const MISSING = "19a0c3d2e4f5ffff";
/** Words only the hall thread's text holds: a structured result must never carry them. */
export const HALL_TEXT = ["Suitors at the hall", "penelope@example.com"];

export function ithacaMail(): Record<string, Step> {
  const first: McpMessage = { id: HALL, threadId: HALL, labelIds: ["INBOX", "CATEGORY_PERSONAL"],
    subject: HALL_TEXT[0], sender: HALL_TEXT[1], toRecipients: ["odysseus@example.com"],
    date: "2026-07-12T08:00:00Z", internalDate: "1783843200000", plaintextBody: "The suitors are still at the hall.", snippet: "Penelope waits.",
    addressDisplayNames: [{ emailAddress: HALL_TEXT[1], displayName: "Penelope" }, { emailAddress: "odysseus@example.com", displayName: "Odysseus" }] };
  const reply: McpMessage = { id: HALL_REPLY, threadId: HALL, labelIds: ["INBOX", "UNREAD", "Label_12"],
    subject: HALL_TEXT[0], sender: "telemachus@example.com", toRecipients: ["penelope@example.com"],
    date: "2026-07-12T09:00:00Z", internalDate: "1783846800000", plaintextBody: "I will sail for Pylos.", snippet: "The ship is ready.",
    addressDisplayNames: [{ emailAddress: "telemachus@example.com", displayName: "Telemachus" }] };
  const swine: McpMessage = { id: SWINE, threadId: SWINE, labelIds: ["INBOX", "STARRED"],
    subject: "The swine are fed", sender: "eumaeus@example.com", plaintextBody: "The swine are safe." };
  const hall = { id: HALL, messages: [first, reply], messageCount: 2 };
  const yard = { id: SWINE, messages: [swine], messageCount: 1 };
  return {
    search_threads: { data: { threads: [hall, yard], nextPageToken: "09876543210987654321" } },
    [`get_thread ${HALL}`]: { data: hall }, [`get_thread ${SWINE}`]: { data: yard },
    [`get_message ${HALL_REPLY}`]: { data: reply },
    [`get_draft ${DRAFT}`]: { data: { ...reply, id: DRAFT, messageId: HALL_REPLY } },
    list_labels: { data: { labels: [{ labelId: "INBOX", name: "INBOX", labelType: "SYSTEM" },
      { labelId: "Label_12", name: "Ithaca/Household", labelType: "USER" }] } },
  };
}

export function createIthacaMcp(overrides: Record<string, Step | Step[]> = {}, onCall?: (name: string) => void) {
  const mail = { ...ithacaMail(), ...overrides };
  const fake = fakeMcp({ onCall, respond: (name, args) => {
    const step = mail[`${name} ${args.threadId ?? args.messageId ?? args.draftId}`] ?? mail[name];
    return (Array.isArray(step) ? step.shift() : step) ?? { result: { isError: true } };
  } });
  return { ...fake, callsOf: (name: string) => fake.requests.filter(request => request.method === "tools/call" && request.params.name === name) };
}

/** A governance policy file's front matter enabling Gmail for the configured account, with optional extra keys. */
export function ithacaPolicy(options: { hidden?: string[]; extra?: string } = {}): string {
  return [
    "google:",
    "  enabled: true",
    "  account: odysseus@example.com",
    "  services: [gmail]",
    ...(options.hidden ? ["  gmail:", `    hidden_labels: [${options.hidden.join(", ")}]`] : []),
    ...(options.extra ? [options.extra] : []),
  ].join("\n");
}

/** A full text body beyond the model's cap. */
export function longLetter(chars: number): { text: string; answer: Step } {
  const lines: string[] = [];
  for (let line = 1; lines.join("\n").length < chars; line++) lines.push(`Day ${line}: the ship holds its course for Pylos.`);
  const text = `${lines.join("\n").slice(0, chars - 18)}\nThe end of Pylos.`;
  const message = ithacaMail()[`get_message ${HALL_REPLY}`]!.data as McpMessage;
  return { text, answer: { data: { ...message, plaintextBody: text, sizeEstimate: text.length + 1024 } } };
}

export const GOOGLE_TEST_KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
export const googleTokenFetch = async () => Response.json({ access_token: "loom", token_type: "Bearer", expires_in: 3600 });
/** The grant `brain google connect` stores; a write needs `connect --write`'s grant, with the Gmail write scope (#5518). */
export const GOOGLE_READ_GRANT = ["https://www.googleapis.com/auth/gmail.readonly"];
export const GOOGLE_WRITE_GRANT = [...GOOGLE_READ_GRANT, GOOGLE_GMAIL_WRITE_SCOPE];
export const seedGoogleToken = (home: string, scopes: readonly string[] = GOOGLE_READ_GRANT) => writeGoogleTokenFile(home, {
  version: 1, clientId: "ithaca-client.apps.example.com", clientSecret: "loom-client", refreshToken: "loom-refresh",
  account: { email: "odysseus@example.com" }, scopes: [...scopes],
  connectedAt: "2026-07-12T09:00:00Z",
}, GOOGLE_TEST_KEY);

/**
 * A training gate (#5127) that lets every call run: for tests of what follows
 * it. The gate itself is proven in `google-training.test.ts`.
 */
export const TRAINING_CONFIRMED: import("../../src/google/training.js").GoogleTrainingGate = { admit: async () => ({ ok: true, recheck: () => null }),
  retained: async () => null, holds: () => null };
