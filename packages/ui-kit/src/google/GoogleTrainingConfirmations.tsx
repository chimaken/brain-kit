import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { Icon } from "../primitives/Icon.js";
import { Label } from "../primitives/Label.js";
import { Surface } from "../primitives/Surface.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font } from "../tokens.js";
import {
  trainingRecipientWords,
  trainingRouteWords,
  voiceProviderName,
  type GoogleTrainingConfirmation,
  type GoogleTrainingRecipientView,
} from "./google-settings.js";
import {
  ADDRESS,
  CAPS,
  EXPLAINER,
  FailedRead,
  HEADING,
  LIST_ROOT,
  RequestScope,
  TARGET_ATTR,
  titleStyle,
  useFocusAfterRemoval,
  useFocusAfterRetry,
  useRequestHold,
} from "./shared.js";

/**
 * The owner's "does not train on my data" confirmations, for Settings
 * (#4218, #5127; ruling 7, Nov 30 Q7: warn and confirm per combination).
 *
 * Each row is one confirmation: the recipient as the training warning names
 * it, how it receives the mail, the exact address a model provider is sent to,
 * the Google account and the date it was given, and Withdraw. Withdrawing
 * applies to the next Google call; it needs no further step, because it only
 * makes Brain ask again. When the host drops the withdrawn row, focus goes to
 * the next row's Withdraw, else the previous one, else the heading.
 *
 * A model provider is confirmed only on its warning card, the first time a
 * Gmail result would reach it, so the list offers no way to add one. A voice
 * provider never shows that card (voice cannot confirm), so `voice` offers it
 * here, on screen, for the policy's account: Confirm… opens the warning's
 * words and facts in place, focus moves to its question, and only its own
 * Confirm calls `onGiveVoice`, naming the provider and the account the
 * question showed. The question is bound to both: when the host changes the
 * account or stops offering the provider while it is open, it closes and
 * gives nothing. Cancel, or that closing, returns focus to the provider's
 * Confirm…. Once the host records the confirmation, focus goes to the
 * Withdraw of that provider for that account. Nothing here is spoken or can
 * be given by voice.
 *
 * One request at a time (`useRequestHold`): Withdraw and the question's
 * Confirm call the host once per gesture, and every Withdraw and Confirm
 * holds until the promise the call returned settles, fulfilled or rejected,
 * whatever the host draws meanwhile (a new error, an equal one, rows
 * arriving, leaving or moving, the providers reordered). The host's own
 * `busy` and `giving` hold them all too. Meanwhile the list is busy, the
 * held controls say they are unavailable and stay focusable, the pressed one
 * reads Withdrawing… or Confirming… with its accessible name unchanged, and
 * the list's one status region announces those words (`RequestScope`).
 *
 * Presentational only: the host lists, withdraws, records and formats every
 * time.
 */
export interface GoogleTrainingConfirmationsProps {
  state: "ready" | "loading" | "failed";
  confirmations: readonly GoogleTrainingConfirmation[];
  /** The confirmation whose withdrawal is in flight. */
  busy?: string | null;
  /** The last withdraw or give failure, shown as a banner under the list. */
  error?: string | null;
  /** Withdraws one confirmation. Every Withdraw and Confirm holds until the promise settles, fulfilled or rejected. */
  onWithdraw(id: string): Promise<void>;
  /** Failed only: read again. */
  onRetry?: () => void;
  /** The voice providers this host offers, and the policy's Google account. Absent: no voice control. */
  voice?: { account: string; providers: readonly string[] } | null;
  /** The voice provider whose confirmation is being recorded. */
  giving?: string | null;
  /** Records a voice confirmation. Every Withdraw and Confirm holds until the promise settles, fulfilled or rejected. */
  onGiveVoice?: (choice: { provider: string; account: string }) => Promise<void>;
}

/** What a confirmation request is for: one row's withdrawal, or one voice provider's confirmation. */
type TrainingRequest = { kind: "withdraw"; id: string } | { kind: "give"; provider: string };

const HEADING_TEXT = "Doesn't train on your data";
const RUNNING: Record<TrainingRequest["kind"], string> = {
  withdraw: "Withdrawing…",
  give: "Confirming…",
};
const EXPLAINER_TEXT =
  "Google's terms don't allow any service that receives your mail to train on it. Gmail results go only to providers you confirmed, for that Google account. Withdraw one and Brain asks again before its next result.";
const EXPLAINER_LEAD =
  "Google's terms don't allow any service that receives your mail to train on it.";
const EMPTY_TEXT =
  "None yet. Brain asks the first time a Gmail result would reach a model provider.";
const FAILED_TEXT = "Couldn't load your confirmations.";
const FAILED_DETAIL = "Brain still checks them before every Google result.";

const fact: CSSProperties = {
  margin: 0,
  minWidth: 0,
  font: `400 11.5px/1.5 ${font.mono}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const line: CSSProperties = {
  display: "block",
  font: `400 11px/1.45 ${font.body}`,
  color: color.inkMute,
  overflowWrap: "anywhere",
};

/** "Anthropic (Claude · subscription)", "Gemini Live (Voice)". */
const recipientName = (recipient: GoogleTrainingRecipientView) =>
  `${trainingRecipientWords(recipient)} (${trainingRouteWords(recipient)})`;

export function GoogleTrainingConfirmations(p: GoogleTrainingConfirmationsProps) {
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const rows = p.state === "ready" ? p.confirmations : [];
  const focus = useFocusAfterRemoval(
    rows.map((row) => row.id),
    root,
    heading,
  );
  const retry = useFocusAfterRetry(p.state, root, heading, p.onRetry);
  const confirmedVoice = new Set(
    rows
      .filter((row) => row.recipient.kind === "voice" && row.account === p.voice?.account)
      .map((row) => (row.recipient as { provider: string }).provider),
  );
  const unconfirmedVoice =
    p.state === "ready" && p.voice
      ? p.voice.providers.filter((provider) => !confirmedVoice.has(provider))
      : [];
  const request = useRequestHold<TrainingRequest>();
  const own = request.held;
  // One request at a time: this component's, or the one the host says runs.
  const held = own !== null || Boolean(p.busy) || Boolean(p.giving);
  const withdrawing = p.busy || (own?.kind === "withdraw" ? own.id : null);
  const giving = p.giving || (own?.kind === "give" ? own.provider : null);
  // The running words: this component's request first, else the one the host says runs.
  const running =
    own !== null ? RUNNING[own.kind] : p.busy ? RUNNING.withdraw : p.giving ? RUNNING.give : null;
  const withdraw = (id: string) => request.hold({ kind: "withdraw", id }, () => p.onWithdraw(id));

  // The voice question held focus and is gone because the host recorded the
  // confirmation: focus goes to the Withdraw of that provider for that
  // account, else the heading.
  const voiceFocus = useRef(false);
  const given = useRef<{ provider: string; account: string } | null>(null);
  useLayoutEffect(() => {
    if (!voiceFocus.current) return;
    const doc = root.current?.ownerDocument;
    const active = doc?.activeElement;
    if (!doc || (active && active !== doc.body && active.isConnected)) return;
    voiceFocus.current = false;
    const choice = given.current;
    const row =
      choice === null
        ? undefined
        : rows.find(
            (r) =>
              r.recipient.kind === "voice" &&
              r.recipient.provider === choice.provider &&
              r.account === choice.account,
          );
    const target =
      row === undefined
        ? null
        : [...(root.current?.querySelectorAll<HTMLElement>(`[${TARGET_ATTR}]`) ?? [])].find(
            (el) => el.getAttribute(TARGET_ATTR) === row.id,
          );
    (target?.querySelector<HTMLElement>("[role='button']") ?? heading.current)?.focus();
  });
  const give = p.onGiveVoice
    ? (choice: { provider: string; account: string }) =>
        request.hold({ kind: "give", provider: choice.provider }, () => {
          given.current = choice;
          return p.onGiveVoice!(choice);
        })
    : undefined;

  return (
    <div
      ref={root}
      style={LIST_ROOT}
      data-google-training-confirmations={p.state}
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      <RequestScope running={running} gap={8}>
        <div ref={heading} role="heading" aria-level={3} tabIndex={-1} style={HEADING}>
          <Label text={HEADING_TEXT} icon="trust" />
        </div>
        <p style={EXPLAINER}>{rows.length > 0 ? EXPLAINER_TEXT : EXPLAINER_LEAD}</p>
        {p.state === "loading" ? <Placeholder variant="loading" lines={2} /> : null}
        <FailedRead
          failed={p.state === "failed"}
          message={FAILED_TEXT}
          detail={FAILED_DETAIL}
          onRetry={retry}
        />
        {p.state === "ready" && rows.length === 0 ? (
          <Placeholder variant="empty" message={EMPTY_TEXT} />
        ) : null}
        {rows.length > 0 ? (
          <Surface pad={0}>
            <ul className="bk-google-list" role="list">
              {rows.map((row, i) => (
                <ConfirmationRow
                  key={row.id}
                  row={row}
                  busy={withdrawing === row.id}
                  held={held}
                  last={i === rows.length - 1}
                  onWithdraw={withdraw}
                />
              ))}
            </ul>
          </Surface>
        ) : null}
        {unconfirmedVoice.length > 0 && p.voice ? (
          <div
            onFocus={() => {
              voiceFocus.current = true;
            }}
            onBlur={(event) => {
              const left = event.target;
              const wrap = event.currentTarget;
              // Still in the document: the owner moved focus away. Gone: the host's answer removed it.
              queueMicrotask(() => {
                if (left.isConnected && !wrap.contains(left.ownerDocument.activeElement))
                  voiceFocus.current = false;
              });
            }}
          >
            <VoiceGive
              account={p.voice.account}
              providers={unconfirmedVoice}
              giving={giving}
              held={held}
              onGive={give}
            />
          </div>
        ) : null}
        {p.error ? (
          <div role="alert">
            <Callout tone="red" variant="banner" icon="failed" mono text={p.error} />
          </div>
        ) : null}
      </RequestScope>
    </div>
  );
}

/** `busy`: this row's withdrawal runs. `held`: some request of the list runs, so Withdraw holds. */
function ConfirmationRow({
  row,
  busy,
  held,
  last,
  onWithdraw,
}: {
  row: GoogleTrainingConfirmation;
  busy: boolean;
  held: boolean;
  last: boolean;
  onWithdraw(id: string): void;
}) {
  const whenId = useId();
  const recipient = row.recipient;
  return (
    <li
      {...{ [TARGET_ATTR]: row.id }}
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 11,
        boxSizing: "border-box",
        width: "100%",
        padding: "12px 13px",
        borderBottom: last ? "none" : `1px solid ${color.line}`,
      }}
      data-google-training-row={recipient.kind}
      data-google-training-provider={recipient.kind === "voice" ? recipient.provider : undefined}
      data-busy={busy ? "" : undefined}
    >
      <span style={{ flex: "none", display: "inline-flex", paddingTop: 1 }} aria-hidden="true">
        <Icon
          icon={recipient.kind === "voice" ? "speaker" : "model"}
          size={16}
          color={accent.teal.ink}
        />
      </span>
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <span style={titleStyle(busy)} data-google-title="">
          {trainingRecipientWords(recipient)}
        </span>
        <span style={line} data-google-training-route="">
          {trainingRouteWords(recipient)}
        </span>
        {recipient.kind === "model" ? (
          <span style={{ ...ADDRESS, color: color.inkDim }} data-google-training-origin="">
            {recipient.origin}
          </span>
        ) : null}
        <span style={ADDRESS} data-google-address="">
          {row.account}
        </span>
        <span style={line} data-google-meta="">
          Confirmed {row.confirmedAt.short}
        </span>
        <span id={whenId} hidden>
          Confirmed {row.confirmedAt.full}
        </span>
      </span>
      <Button
        label={busy ? RUNNING.withdraw : "Withdraw"}
        tone="quiet"
        size="sm"
        block={false}
        reach
        ariaLabel={`Withdraw the confirmation for ${recipientName(recipient)} and ${row.account}`}
        ariaDescribedBy={whenId}
        ariaDisabled={held}
        onClick={() => {
          if (!held) onWithdraw(row.id);
        }}
      />
    </li>
  );
}

/* ── Voice ──────────────────────────────────────────────────────────────── */

/** `giving`: the provider whose confirmation runs. `held`: some request of the list runs, so Confirm holds. */
function VoiceGive({
  account,
  providers,
  giving,
  held,
  onGive,
}: {
  account: string;
  providers: readonly string[];
  giving: string | null;
  held: boolean;
  onGive?: (choice: { provider: string; account: string }) => void;
}) {
  const id = useId();
  const [asking, setAsking] = useState<{ provider: string; account: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // The question is bound to the provider and the account it names. When the
  // host changes the account, or stops offering the provider, it closes for
  // good: adjusted during render, React's pattern for state that follows a prop.
  const bound =
    asking !== null && asking.account === account && providers.includes(asking.provider);
  if (asking !== null && !bound) setAsking(null);
  const open = bound ? asking.provider : null;
  const was = useRef<string | null>(null);

  // Opening moves focus to the question. Closing it (Cancel, or the host
  // moving the account or the provider under it) returns focus to that
  // provider's Confirm…, when the question held it and the opener is there.
  useLayoutEffect(() => {
    const before = was.current;
    was.current = open;
    const doc = box.current?.ownerDocument;
    if (!doc) return;
    if (open !== null) {
      box.current?.querySelector<HTMLElement>("[data-google-voice-question]")?.focus();
      return;
    }
    if (before === null) return;
    const active = doc.activeElement;
    if (active && active !== doc.body && active.isConnected) return;
    const row = [
      ...(box.current?.querySelectorAll<HTMLElement>("[data-google-voice-provider]") ?? []),
    ].find((li) => li.getAttribute("data-google-voice-provider") === before);
    row?.querySelector<HTMLElement>("[role='button']")?.focus();
  }, [open]);

  return (
    <div
      ref={box}
      style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
      data-google-voice-give=""
    >
      <span id={`${id}-title`} style={{ ...CAPS, display: "block" }}>
        Voice
      </span>
      <p style={{ ...EXPLAINER, margin: 0, overflowWrap: "anywhere" }}>
        Voice can't ask, so a voice provider gets no Gmail results until you confirm it here for{" "}
        {account}.
      </p>
      <Surface pad={0}>
        <ul className="bk-google-list" role="list" aria-labelledby={`${id}-title`}>
          {providers.map((provider, i) => {
            const name = voiceProviderName(provider);
            const border = i === providers.length - 1 ? "none" : `1px solid ${color.line}`;
            if (open === provider) {
              return (
                <li
                  key={provider}
                  style={{ padding: "12px 13px", borderBottom: border }}
                  data-google-voice-provider={provider}
                  data-open=""
                >
                  <VoiceQuestion
                    provider={provider}
                    account={account}
                    giving={giving === provider}
                    held={held}
                    /* The account this render's question shows, which the binding above keeps equal to the one asked. */
                    onConfirm={onGive ? () => onGive({ provider, account }) : undefined}
                    onCancel={() => setAsking(null)}
                  />
                </li>
              );
            }
            return (
              <li
                key={provider}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 11,
                  padding: "12px 13px",
                  borderBottom: border,
                }}
                data-google-voice-provider={provider}
              >
                <span aria-hidden="true" style={{ flex: "none", display: "inline-flex" }}>
                  <Icon icon="speaker" size={16} color={color.inkMute} />
                </span>
                <span
                  style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}
                >
                  <span style={titleStyle(false)}>{name}</span>
                  <span style={line}>Not confirmed: voice gets no Gmail results.</span>
                </span>
                {onGive ? (
                  <Button
                    label="Confirm…"
                    tone="quiet"
                    size="sm"
                    block={false}
                    reach
                    ariaLabel={`Confirm ${name} for ${account}…`}
                    ariaDisabled={open !== null}
                    onClick={() => {
                      if (open === null) setAsking({ provider, account });
                    }}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      </Surface>
    </div>
  );
}

/**
 * The training warning's words, for a voice provider, answered on screen.
 * `giving`: this question's confirmation runs, so Cancel holds too. `held`:
 * some request of the list runs, so Confirm holds.
 */
function VoiceQuestion({
  provider,
  account,
  giving,
  held,
  onConfirm,
  onCancel,
}: {
  provider: string;
  account: string;
  giving: boolean;
  held: boolean;
  onConfirm?: () => void;
  onCancel(): void;
}) {
  const id = useId();
  const name = voiceProviderName(provider);
  const question = `Send your Gmail results to ${name}?`;
  return (
    <div
      role="group"
      aria-labelledby={`${id}-q`}
      style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}
    >
      <h4
        id={`${id}-q`}
        tabIndex={-1}
        style={{ margin: 0, outline: "none", font: `600 14px/1.35 ${font.body}`, color: color.ink }}
        data-google-voice-question=""
      >
        {question}
      </h4>
      <p style={{ margin: 0, font: `400 12.5px/1.6 ${font.body}`, color: color.ink }}>
        In a voice conversation, mail Brain reads goes to {name} with the rest of the conversation.
        Google's terms don't allow any service that receives your mail to train on it.
      </p>
      <dl
        style={{
          margin: 0,
          display: "grid",
          gridTemplateColumns: "auto minmax(0, 1fr)",
          columnGap: 10,
          rowGap: 4,
          alignItems: "baseline",
        }}
      >
        <dt style={CAPS}>Recipient</dt>
        <dd style={{ ...fact, fontFamily: font.body, fontWeight: 600 }}>{name}</dd>
        <dt style={CAPS}>Through</dt>
        <dd style={{ ...fact, fontFamily: font.body }}>Voice</dd>
        <dt style={CAPS}>Google account</dt>
        <dd style={fact}>{account}</dd>
      </dl>
      <div
        role="note"
        style={{
          display: "flex",
          gap: 7,
          alignItems: "flex-start",
          font: `500 12px/1.5 ${font.body}`,
          color: accent.gold.ink,
        }}
      >
        <span style={{ flex: "none", display: "inline-flex", paddingTop: 2 }}>
          <Icon icon="attention" size={13} color={accent.gold.ink} />
        </span>
        <span>
          Confirm only if this {name} account does not train on your data. Brain can't check that
          setting for you.
        </span>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
        <Button
          label={giving ? RUNNING.give : "Confirm"}
          ariaLabel={`Confirm: ${name} does not train on my data`}
          tone="primary"
          size="sm"
          block={false}
          reach
          ariaDisabled={held || !onConfirm}
          onClick={() => {
            if (!held) onConfirm?.();
          }}
        />
        <Button
          label="Cancel"
          tone="quiet"
          size="sm"
          block={false}
          reach
          ariaDisabled={giving}
          onClick={() => {
            if (!giving) onCancel();
          }}
        />
      </div>
    </div>
  );
}
