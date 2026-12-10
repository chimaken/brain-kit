import { useId, useState, type CSSProperties } from "react";

import { Button } from "../primitives/Button.js";
import { Chip } from "../primitives/Chip.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color, font } from "../tokens.js";
import { box, head, note, type GoogleReadClosure } from "./GoogleReadApprovalCard.js";
import { CAPS } from "./shared.js";

/**
 * Brain's training warning (#5127; ruling 7, Nov 30 Q7: warn and confirm per
 * combination). Google's terms forbid using the owner's mail for training,
 * and that covers every service it reaches. The first time a Gmail result
 * would reach a model provider the owner has not confirmed for this Google
 * account, the host stops the read and asks on this card. Presentational
 * only: no store, no fetch.
 *
 * - **Brain asks, not Google**: the card names the recipient (the provider,
 *   the backend that sends to it, how that account is billed and the exact
 *   address it sends to) and the Google account whose results would go.
 * - **Proceed** records the owner's confirmation that this provider does not
 *   train on their data, for this account, and the read goes on; later reads
 *   to the same provider and account don't ask again. **Don't send** sends
 *   nothing. Brain cannot check the provider's setting itself, and says so.
 * - **Answered, it is one line**, as the read card's, with the card behind it.
 *   A card settled elsewhere, or closed unanswered, says so.
 *
 * A voice conversation never shows it: voice cannot confirm.
 */

/** The model provider a result would reach, as the host's payload names it. */
export interface GoogleTrainingRecipientView {
  /** The backend that sends to it: `claude`, `pi`. */
  backend: string;
  /** The provider's policy name, for an address Brain knows that provider runs itself; null for any other. */
  vendor: string | null;
  /** The exact address (`https://host[:port]`) the backend sends to. */
  origin: string;
  /** How the account that sends is billed. */
  billing: "subscription" | "api" | "unknown";
}

/** What the owner chose. */
export type GoogleTrainingAnswer = "proceed" | "decline";

export interface GoogleTrainingWarningCardProps {
  recipient: GoogleTrainingRecipientView;
  /** The Google account whose results would be sent. */
  account: string;
  /** Present once answered here: the card collapses to one line. */
  answer?: GoogleTrainingAnswer;
  /** Settled without an answer from this screen, in the read card's words. `answer` wins. */
  closed?: GoogleReadClosure;
  /** Absent: the choices are drawn but cannot be tapped. */
  onAnswer?: (answer: GoogleTrainingAnswer) => void;
}

const VENDORS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  groq: "Groq",
  cerebras: "Cerebras",
  fireworks: "Fireworks",
  together: "Together AI",
  moonshotai: "Moonshot AI",
  minimax: "MiniMax",
  zai: "Z.ai",
};
const BACKENDS: Record<string, string> = { claude: "Claude", pi: "Pi" };
const BILLING: Record<GoogleTrainingRecipientView["billing"], string | null> = {
  subscription: "subscription",
  api: "API key",
  unknown: null,
};

/** The host of an address, or the address itself when it does not parse. */
function hostOf(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/** The recipient as a reader names it: the provider Brain knows runs that address, or the address's host. */
export function trainingRecipientName(recipient: GoogleTrainingRecipientView): string {
  return recipient.vendor
    ? (VENDORS[recipient.vendor] ?? recipient.vendor)
    : hostOf(recipient.origin);
}

/** How it sends: "Claude · subscription". */
function route(recipient: GoogleTrainingRecipientView): string {
  return [BACKENDS[recipient.backend] ?? recipient.backend, BILLING[recipient.billing]]
    .filter(Boolean)
    .join(" · ");
}

const CLOSED_WORDS: Record<GoogleReadClosure, string> = {
  answered: "Answered on another device",
  expired: "Ended without an answer",
  ended: "Ended with the turn",
  revoked: "No longer yours to answer",
  unlisted: "No longer waiting",
};

const title: CSSProperties = {
  margin: 0,
  font: `600 15px/1.35 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const body: CSSProperties = {
  margin: 0,
  font: `400 12.5px/1.6 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const fact: CSSProperties = {
  margin: 0,
  minWidth: 0,
  font: `400 12px/1.5 ${font.mono}`,
  color: color.ink,
  overflowWrap: "anywhere",
};

/** Who would receive it, and from which account. */
function Facts({
  recipient,
  account,
}: {
  recipient: GoogleTrainingRecipientView;
  account: string;
}) {
  return (
    <dl
      style={{
        margin: 0,
        display: "grid",
        gridTemplateColumns: "auto minmax(0, 1fr)",
        columnGap: 10,
        rowGap: 4,
        alignItems: "baseline",
      }}
      data-google-training-facts=""
    >
      <dt style={CAPS}>Recipient</dt>
      <dd
        style={{ ...fact, fontFamily: font.body, fontWeight: 600 }}
        data-google-training-recipient=""
      >
        {trainingRecipientName(recipient)}
      </dd>
      <dt style={CAPS}>Through</dt>
      <dd style={{ ...fact, fontFamily: font.body }} data-google-training-route="">
        {route(recipient)}
      </dd>
      <dt style={CAPS}>Sends to</dt>
      <dd style={fact} data-google-training-origin="">
        {recipient.origin}
      </dd>
      <dt style={CAPS}>Google account</dt>
      <dd style={fact} data-google-training-account="">
        {account}
      </dd>
    </dl>
  );
}

/** What the card says before the choices, shared by the pending card and the answered card's details. */
function Warning({
  recipient,
  account,
}: {
  recipient: GoogleTrainingRecipientView;
  account: string;
}) {
  const name = trainingRecipientName(recipient);
  return (
    <>
      <p style={body} data-google-training-why="">
        Mail this chat reads goes to {name} with the rest of the chat. Google's terms don't allow
        any service that receives your mail to train on it.
      </p>
      <Facts recipient={recipient} account={account} />
      <div
        role="note"
        style={{
          display: "flex",
          gap: 7,
          alignItems: "flex-start",
          font: `500 12px/1.5 ${font.body}`,
          color: accent.gold.ink,
        }}
        data-google-training-ask=""
      >
        <span style={{ flex: "none", display: "inline-flex", paddingTop: 2 }}>
          <Icon icon="attention" size={13} color={accent.gold.ink} />
        </span>
        <span>
          Proceed only if this {name} account does not train on your data. Brain can't check that
          setting for you.
        </span>
      </div>
    </>
  );
}

export function GoogleTrainingWarningCard(p: GoogleTrainingWarningCardProps) {
  const name = trainingRecipientName(p.recipient);
  const question = `Send your Gmail results to ${name}?`;
  const [open, setOpen] = useState(false);
  const detailsId = useId(),
    proceedNote = useId();
  const settled = p.answer ?? p.closed;
  if (settled) {
    const proceeded = p.answer ? p.answer === "proceed" : p.closed === "answered";
    const words =
      p.answer === "proceed"
        ? "Confirmed"
        : p.answer === "decline"
          ? "Not sent"
          : CLOSED_WORDS[p.closed!];
    return (
      <div
        style={{ ...box, gap: 8, padding: open ? 12 : "0 12px", borderWidth: 1 }}
        data-google-training-warning=""
        data-answered=""
      >
        <button
          type="button"
          className="bk-row"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen(!open)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            minHeight: 44,
            width: "100%",
            textAlign: "start",
            font: `500 12px/1.4 ${font.body}`,
            color: color.ink,
            background: "transparent",
            border: 0,
            padding: 0,
            cursor: "pointer",
            minWidth: 0,
          }}
          data-google-training-line=""
        >
          <Icon
            icon={proceeded ? "confirm" : p.answer ? "deny" : "withdrawn"}
            size={13}
            color={proceeded ? accent.teal.ink : p.answer ? accent.red.ink : color.inkMute}
          />
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            data-google-training-line-text=""
          >
            <span style={{ fontWeight: 600 }}>{words}</span>
            {" · "}Gmail to {name}
            {" · "}
            {p.account}
          </span>
          <span
            aria-hidden="true"
            style={{
              flex: "none",
              display: "inline-flex",
              transform: open ? "rotate(90deg)" : undefined,
            }}
          >
            <Icon icon="next" size={11} color={color.inkMute} />
          </span>
        </button>
        <div
          id={detailsId}
          hidden={!open}
          style={{
            display: open ? "flex" : undefined,
            flexDirection: "column",
            gap: 10,
            minWidth: 0,
          }}
        >
          {open ? (
            <>
              <h3 style={title}>{question}</h3>
              <Warning recipient={p.recipient} account={p.account} />
              {p.answer ? (
                <p style={{ ...note, color: color.inkDim }} data-google-training-answer="">
                  {p.answer === "proceed"
                    ? `You confirmed that ${name} does not train on your data, for this Google account.`
                    : "You chose not to send it. Nothing reached Google."}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    );
  }

  const pick = (answer: GoogleTrainingAnswer) =>
    p.onAnswer ? () => p.onAnswer!(answer) : undefined;
  // A decision takes a 44px box, as the read card's do.
  const decision: CSSProperties = { minHeight: 44 };
  return (
    <div
      role="group"
      aria-label={`Brain asks: ${question}`}
      style={box}
      data-google-training-warning=""
    >
      <div style={head}>
        <Icon icon="attention" size={14} color={accent.amber.ink} />
        <span style={{ flex: 1, minWidth: 0 }}>Gmail</span>
        <Chip label="Brain asks" tone="amber" variant="soft" mono={false} />
      </div>
      <h3 style={title}>{question}</h3>
      <Warning recipient={p.recipient} account={p.account} />
      <div
        style={{ display: "flex", flexDirection: "column", gap: 9 }}
        data-google-training-choices=""
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <Button
            label="Proceed"
            ariaLabel={`Proceed: ${name} does not train on my data`}
            ariaDescribedBy={proceedNote}
            tone="primary"
            size="md"
            style={decision}
            onClick={pick("proceed")}
          />
          <p id={proceedNote} style={{ ...note, paddingInline: 4 }} data-google-training-note="">
            Brain remembers this for {name} and {p.account}, and won't ask again for them. You can
            withdraw it.
          </p>
        </div>
        <Button
          label="Don't send"
          ariaLabel="Don't send, nothing reaches Google"
          tone="danger"
          size="md"
          style={decision}
          onClick={pick("decline")}
        />
      </div>
    </div>
  );
}
