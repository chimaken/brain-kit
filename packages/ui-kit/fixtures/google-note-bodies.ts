/** Brain's note card (#5126): writes that would put a whole mail from the chat into the Odysseus brain, as the host's card payloads carry them. */

/** Odysseus's letter to Telemachus, as a note would copy it. */
export const VOYAGE_LETTER = [
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light. Take the twenty oars from the storehouse behind the palace, and leave the bronze ones for Eumaeus.",
  "",
  "Mentor will meet you at the harbour with the charts of the coast toward Pylos. Do not tell the suitors where you are going, and do not let your mother see you leave; she will only worry, and her weaving is not done.",
  "",
  "Nestor keeps an old friendship with our house and will receive you at his table. Ask him about your father, and listen to every story, even the long ones.",
].join("\n");

/** A note about the voyage that copies the letter whole: where it goes, how many of its words repeat the mail, and the write itself. */
export const voyageNote = {
  check: "copy" as const, path: "notes/voyage-to-pylos.md", words: 112,
  preview: [{ field: "content", text: `# Voyage to Pylos\n\n${VOYAGE_LETTER}` }], omitted: 0,
};

/** An update that spreads the letter over its fields: each field is shown under its own name, in the order it is written. */
export const updateNote = {
  check: "copy" as const, path: "notes/voyage-to-pylos.md", words: 96,
  preview: [
    { field: "tags", text: "voyage\nletters" },
    { field: "summary", text: "Odysseus's orders for the voyage to Pylos." },
    { field: "append_content", text: VOYAGE_LETTER },
  ],
  omitted: 0,
};

/** A deep path that has to wrap at 320px, and a long letter the card shows only the start of. */
export const deepNote = {
  check: "copy" as const, path: "workspaces/ithaca/household/correspondence/2026/07/penelope-on-the-suitors-and-the-shroud.md", words: 1840,
  preview: [{ field: "content", text: Array.from({ length: 12 }, (_, day) => `Day ${day + 1}. ${VOYAGE_LETTER}`).join("\n\n") }], omitted: 9_412,
};

/** A capture that names no file: Brain chooses where it goes. */
export const capture = {
  check: "copy" as const, path: null, words: 64,
  preview: [{ field: "title", text: "Orders for Telemachus" }, { field: "content", text: VOYAGE_LETTER }], omitted: 0,
};

/** A write Brain cannot check: the chat's record of the mail it read is incomplete, so a long write asks whatever it holds. */
export const unverifiedNote = {
  check: "unverified" as const, path: "notes/raft-plans.md", words: 58,
  preview: [{ field: "content", text: "Day 1 of planning: the raft needs pitch, the sail needs mending, the water jars need filling, and the crew needs rest. Calypso's island has timber enough for twenty raft logs, and the winds turn east after the new moon." }],
  omitted: 0,
};

/** The source line a note ends with (#5126; ruling 7, Nov 30 Q15), Gmail's web link last, as a read result's `view_url` gives it (#5612). */
export const SOURCE_LINE =
  'Source: Gmail, Odysseus, 2026-07-12, "Orders for the voyage", thread 19a0c3d2e4f50601, message 19a0c3d2e4f50602, https://mail.google.com/mail/u/0/#inbox/FMfcgzQbgRnJtKXcHlBzwXqPjBkDcLxV';

/** The letter copied whole, ending with its source line: the card shows the line, its link too, as the text it is. */
export const sourcedNote = {
  check: "copy" as const, path: "notes/voyage-to-pylos.md", words: 112,
  preview: [{ field: "content", text: `# Voyage to Pylos\n\n${VOYAGE_LETTER}\n\n${SOURCE_LINE}` }], omitted: 0,
};

/** A write Brain cannot check because the chat has read more mail than its record holds (#5612): the card says so. */
export const fullRecordNote = { ...unverifiedNote, record: "full" as const };
