/** The fixed system brief sends Gmail through the host tools (#4207, plan §9). */
import { expect, test } from "bun:test";
import { buildSystemPromptAppend } from "../src/server/index.js";
import { GOOGLE_NOTE_SOURCE_LINE } from "../src/tool-contracts/index.js";

const PI = {
  search: "brain_google_gmail_search",
  read: "brain_google_gmail_read",
  modify: "brain_google_gmail_modify",
  trash: "brain_google_gmail_trash",
  draft: "brain_google_gmail_draft",
  send: "brain_google_gmail_send",
};
const CLAUDE = Object.fromEntries(
  Object.entries(PI).map(([key, name]) => [key, `mcp__brain-ui__${name}`]),
) as typeof PI;
// Typed loosely, so the option a brief does not know yet is an assertion, not a type error.
const brief = (googleTools?: typeof PI) =>
  buildSystemPromptAppend({ ...(googleTools ? { googleTools } : {}) } as Parameters<
    typeof buildSystemPromptAppend
  >[0]);

test("the brief names the host Gmail tools under the backend's visible names, the structured view and the refusals", () => {
  for (const [label, tools] of [
    ["claude", CLAUDE],
    ["pi", PI],
  ] as const) {
    const text = brief(tools);
    expect(text, `GOOGLE_BRIEF_HEADING ${label}`).toContain(
      "**Gmail goes through the host tools.**",
    );
    for (const name of Object.values(tools))
      expect(text, `GOOGLE_BRIEF_NAMES_TOOLS ${label}`).toContain(`\`${name}\``);
    expect(text, "GOOGLE_BRIEF_NO_CREDENTIAL").toContain(
      "so `curl`, WebFetch and shell commands cannot act as the user on Google.",
    );
    expect(text.replace(/\s+/g, " "), "GOOGLE_BRIEF_STRUCTURED_UNTAINTED").toContain(
      "ask for view structured when ids, labels and dates are enough to act on, which keeps this session untainted, and content only to read what was written.",
    );
    expect(text, "GOOGLE_BRIEF_REFUSALS").toContain(
      "If these tools answer unavailable, policy_denied or approval_denied, report\n  what they said and stop.",
    );
    expect(text, "GOOGLE_BRIEF_READ_APPROVAL").toContain(
      "A read may wait for the owner's approval.",
    );
    expect(text, "GOOGLE_BRIEF_NOTE_RULE").toContain(
      "and short quotes from mail into notes; copy a whole mail only when the owner\n  asks for it and approves its card.",
    );
    expect(text.replace(/\s+/g, " "), "GOOGLE_BRIEF_SOURCE_LINE").toContain(
      'To name the mail, end the note with `Source: Gmail, <sender\'s display name>, <YYYY-MM-DD>, "<subject>", thread <threadId>, message <message id>`; Gmail ids go only in that line.',
    );
    expect(text.replace(/\s+/g, " "), "GOOGLE_BRIEF_STATES_THE_RULE_FORMAT").toContain(
      `\`${GOOGLE_NOTE_SOURCE_LINE}\``,
    );
    expect(text, "GOOGLE_BRIEF_NO_GOG").not.toContain("`gog`");
    // Fixed text: the same inputs give the same bytes, whatever the policy says.
    expect(brief(tools), `GOOGLE_BRIEF_FIXED ${label}`).toBe(text);
  }
  expect(brief(), "GOOGLE_BRIEF_ONLY_WITH_TOOLS").not.toContain(
    "Gmail goes through the host tools.",
  );
});
