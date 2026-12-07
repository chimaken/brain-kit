import { useId, useState, type CSSProperties } from "react";

import { Button } from "../primitives/Button.js";
import { Chip } from "../primitives/Chip.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color, font } from "../tokens.js";
import { box, head, note, type GoogleReadClosure } from "./GoogleReadApprovalCard.js";
import { CAPS } from "./shared.js";

/**
 * Brain's note card (#5126; ruling 7, Nov 30 Q12). A note holds the owner's
 * content: facts, a summary, short quotes and a source line. When a write
 * would put a mail from this chat into the brain word for word, forty words
 * or more in a row, the host stops it and asks here. Presentational only: no
 * store, no fetch.
 *
 * - **Brain asks, not Google**: the card says where the write goes and how
 *   many of its words repeat the mail, and that notes are committed and
 *   pushed, so the text stays in Git history and disconnecting Google cannot
 *   remove it. It shows no mail text; the write is the tool call above it.
 * - **Write it once** lets that one write go on exactly as it is; a later
 *   write asks again. **Don't write** writes nothing, and the agent is told
 *   to keep facts, a summary and short quotes instead.
 * - **Answered, it is one line**, as the other Google cards, with the card
 *   behind it. A card settled elsewhere, or closed unanswered, says so.
 *
 * A voice conversation never shows it: voice cannot allow it.
 */

/** What the owner chose. */
export type GoogleNoteBodyAnswer = "write" | "decline";

export interface GoogleNoteBodyCardProps {
  /** Where the write goes, as the tool names it; null when it names no file. */
  path: string | null;
  /** How many of the write's words repeat the mail. */
  words: number;
  /** Present once answered here: the card collapses to one line. */
  answer?: GoogleNoteBodyAnswer;
  /** Settled without an answer from this screen, in the read card's words. `answer` wins. */
  closed?: GoogleReadClosure;
  /** Absent: the choices are drawn but cannot be tapped. */
  onAnswer?: (answer: GoogleNoteBodyAnswer) => void;
}

const CLOSED_WORDS: Record<GoogleReadClosure, string> = {
  answered: "Answered on another device",
  expired: "Ended without an answer",
  ended: "Ended with the turn",
  revoked: "No longer yours to answer",
  unlisted: "No longer waiting",
};

const QUESTION = "Write a whole mail into your brain?";
const title: CSSProperties = { margin: 0, font: `600 15px/1.35 ${font.body}`, color: color.ink, overflowWrap: "anywhere" };
const body: CSSProperties = { margin: 0, font: `400 12.5px/1.6 ${font.body}`, color: color.ink, overflowWrap: "anywhere" };
const fact: CSSProperties = { margin: 0, minWidth: 0, font: `400 12px/1.5 ${font.mono}`, color: color.ink, overflowWrap: "anywhere" };

const wordCount = (words: number) => `${words.toLocaleString("en")} words`;

/** What the card says before the choices, shared by the pending card and the answered card's details. */
function Warning({ path, words }: { path: string | null; words: number }) {
  return (
    <>
      <p style={body} data-google-note-why="">
        This write repeats a mail from this chat word for word. Notes hold facts, a summary in your words and short quotes; a whole mail goes in only if you say so.
      </p>
      <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", columnGap: 10, rowGap: 4, alignItems: "baseline" }} data-google-note-facts="">
        <dt style={CAPS}>Writes to</dt>
        <dd style={path ? fact : { ...fact, fontFamily: font.body, color: color.inkDim }} data-google-note-path="">{path ?? "A file the write does not name"}</dd>
        <dt style={CAPS}>From the mail</dt>
        <dd style={{ ...fact, fontFamily: font.body }} data-google-note-words="">{wordCount(words)}, word for word</dd>
      </dl>
      <div role="note" style={{ display: "flex", gap: 7, alignItems: "flex-start", font: `500 12px/1.5 ${font.body}`, color: accent.gold.ink }} data-google-note-ask="">
        <span style={{ flex: "none", display: "inline-flex", paddingTop: 2 }}><Icon icon="attention" size={13} color={accent.gold.ink} /></span>
        <span>Brain commits and pushes your notes, so the full text stays in your Git history. Disconnecting Google can't remove it.</span>
      </div>
    </>
  );
}

export function GoogleNoteBodyCard(p: GoogleNoteBodyCardProps) {
  const [open, setOpen] = useState(false);
  const detailsId = useId(), writeNote = useId();
  const settled = p.answer ?? p.closed;
  const where = p.path ?? "a new note";
  if (settled) {
    const written = p.answer ? p.answer === "write" : p.closed === "answered";
    const words = p.answer === "write" ? "Written" : p.answer === "decline" ? "Not written" : CLOSED_WORDS[p.closed!];
    return (
      <div style={{ ...box, gap: 8, padding: open ? 12 : "0 12px", borderWidth: 1 }} data-google-note-card="" data-answered="">
        <button
          type="button"
          className="bk-row"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen(!open)}
          style={{ display: "flex", alignItems: "center", gap: 7, minHeight: 44, width: "100%", textAlign: "start", font: `500 12px/1.4 ${font.body}`, color: color.ink, background: "transparent", border: 0, padding: 0, cursor: "pointer", minWidth: 0 }}
          data-google-note-line=""
        >
          <Icon icon={written ? "confirm" : p.answer ? "deny" : "withdrawn"} size={13} color={written ? accent.teal.ink : p.answer ? accent.red.ink : color.inkMute} />
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} data-google-note-line-text="">
            <span style={{ fontWeight: 600 }}>{words}</span>
            {" · "}Whole mail{" · "}{where}
          </span>
          <span aria-hidden="true" style={{ flex: "none", display: "inline-flex", transform: open ? "rotate(90deg)" : undefined }}>
            <Icon icon="next" size={11} color={color.inkMute} />
          </span>
        </button>
        <div id={detailsId} hidden={!open} style={{ display: open ? "flex" : undefined, flexDirection: "column", gap: 10, minWidth: 0 }}>
          {open ? (
            <>
              <h3 style={title}>{QUESTION}</h3>
              <Warning path={p.path} words={p.words} />
              {p.answer ? (
                <p style={{ ...note, color: color.inkDim }} data-google-note-answer="">
                  {p.answer === "write" ? "You let this one write go in as it was. A later write asks again." : "You chose not to write it. Nothing entered your brain."}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    );
  }

  const pick = (answer: GoogleNoteBodyAnswer) => (p.onAnswer ? () => p.onAnswer!(answer) : undefined);
  // A decision takes a 44px box, as the other Google cards' do.
  const decision: CSSProperties = { minHeight: 44 };
  return (
    <div role="group" aria-label={`Brain asks: ${QUESTION}`} style={box} data-google-note-card="">
      <div style={head}>
        <Icon icon="attention" size={14} color={accent.amber.ink} />
        <span style={{ flex: 1, minWidth: 0 }}>Gmail</span>
        <Chip label="Brain asks" tone="amber" variant="soft" mono={false} />
      </div>
      <h3 style={title}>{QUESTION}</h3>
      <Warning path={p.path} words={p.words} />
      <div style={{ display: "flex", flexDirection: "column", gap: 9 }} data-google-note-choices="">
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <Button label="Write it once" ariaLabel="Write it once: this whole mail goes into the note" ariaDescribedBy={writeNote} tone="primary" size="md" style={decision} onClick={pick("write")} />
          <p id={writeNote} style={{ ...note, paddingInline: 4 }} data-google-note-note="">
            Only this write, exactly as it is. A later write asks again.
          </p>
        </div>
        <Button label="Don't write" ariaLabel="Don't write, nothing enters your brain" tone="danger" size="md" style={decision} onClick={pick("decline")} />
      </div>
    </div>
  );
}
