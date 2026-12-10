import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { Icon } from "../primitives/Icon.js";
import { Toggle } from "../primitives/Toggle.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font } from "../tokens.js";
import {
  HOME_PURGE,
  TOKEN_FILE,
  purgeWords,
  unreachableWords,
  type GoogleDisconnectAnswer,
  type GoogleDisconnectChoice,
  type GoogleDisconnectPreview,
  type GoogleMarkedChatView,
} from "./google-settings.js";
import { CAPS, RequestScope, counted, useRequestHold } from "./shared.js";

/**
 * Disconnect, for Settings (#4218, #5124; ruling 7 with the owner's Q13
 * exception): what it removes, every chat it deletes, what it cannot reach,
 * a confirmation step, the running state and the answer.
 *
 * - **Review.** The preview's marked chats, oldest mark first, each with a
 *   Keep switch (off by default: a chat is deleted unless the owner keeps
 *   it), what Brain removes and the places it cannot reach. A kept chat still
 *   holds its Google data, and the list says so.
 * - **Confirm.** Continue never disconnects: it opens a second step that
 *   restates what happens, with the exact counts, and only that step's
 *   Disconnect calls `onConfirm` with `{ reviewed, keep }`: every chat the
 *   preview listed and those of them kept, both in the preview's order. Back
 *   returns to the review with every choice as it was. The token and the
 *   account's other files are counted apart from the stores, as the answer
 *   reports them.
 * - **Submitted.** One gesture calls `onConfirm` once, and the flow then
 *   holds until the promise it returned settles, fulfilled or rejected
 *   (`useRequestHold`); no prop releases it. What was sent can't be edited
 *   meanwhile: Disconnect, Back and Cancel hold, so the Keep switches can't
 *   be reached, and the confirmation step keeps drawing exactly the preview
 *   and the choice that were sent, even when a new preview arrives; that
 *   preview starts its new review once the request has settled. Disconnect
 *   reads Disconnecting… with its accessible name unchanged, the flow is
 *   busy, and its one status region announces Disconnecting…
 *   (`RequestScope`), as it does for as long as the host's state is running.
 * - **Running** offers nothing to press; **done** draws the host's answer:
 *   complete, partial (naming what did not finish and offering Preview
 *   again), or revocation failed; whenever the revocation failed, whatever
 *   else did, the manual step shows in the host's words. A token that
 *   could not be removed is drawn once, as the token, even though the
 *   answer also names its file among the home's failures.
 *
 * Each step's heading takes focus when it appears, an answer that arrives
 * after the done state included, so a keyboard or screen-reader user always
 * lands on what changed. Each Keep switch is a 44px button that draws the
 * kit's switch, never the 22px switch alone. Chat titles are drawn as
 * text, isolated and wrapping anywhere. Presentational only: the host
 * previews, disconnects and formats every time.
 */
export interface GoogleDisconnectFlowProps {
  state: "loading" | "preview" | "running" | "done" | "failed";
  /** The preview: required to review, and names the chats while running and in the answer. */
  preview?: GoogleDisconnectPreview | null;
  /** Done only: what confirm answered. */
  answer?: GoogleDisconnectAnswer | null;
  /** Failed only: why the preview or the confirm was refused, in the host's words. */
  error?: string | null;
  /** Disconnects. Disconnect, Back and Cancel hold until the promise settles, fulfilled or rejected; the host draws the outcome through `state`. */
  onConfirm(choice: GoogleDisconnectChoice): Promise<void>;
  /** Leave without disconnecting. Absent while running; held while a submitted disconnect is unsettled. */
  onCancel?: () => void;
  /** Read a fresh preview: after a failure, or after a partial answer. */
  onRetry?: () => void;
  /** Done: close the flow. */
  onClose?: () => void;
}

const box: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 14,
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
  padding: 14,
  border: `1px solid ${color.edge}`,
  borderRadius: 12,
  background: color.surface,
};
const h: CSSProperties = {
  margin: 0,
  outline: "none",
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
const note: CSSProperties = {
  margin: 0,
  font: `400 11.5px/1.5 ${font.body}`,
  color: color.inkMute,
  overflowWrap: "anywhere",
};
const sub: CSSProperties = { margin: 0, font: `600 12.5px/1.35 ${font.body}`, color: color.ink };
const bullets: CSSProperties = {
  margin: 0,
  paddingInlineStart: 18,
  display: "flex",
  flexDirection: "column",
  gap: 3,
  font: `400 12px/1.5 ${font.body}`,
  color: color.ink,
};
const actions: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 16 };

/** The account's name in a heading, or "Google" when no token names one. */
const who = (account: string | null | undefined) => account ?? "Google";

/** What a submitted disconnect sent: the preview its confirmation showed, and the chats kept. */
interface Sent {
  preview: GoogleDisconnectPreview;
  keep: ReadonlySet<string>;
}

const RUNNING = "Disconnecting…";

export function GoogleDisconnectFlow(p: GoogleDisconnectFlowProps) {
  const [step, setStep] = useState<"review" | "confirm">("review");
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const [seen, setSeen] = useState<GoogleDisconnectPreview | null | undefined>(p.preview);
  const request = useRequestHold<Sent>();
  const sent = request.held;
  // A new preview starts a new review: no chat kept, the first step. Adjusted
  // during render, React's pattern for state that follows a prop. Not while a
  // submitted disconnect is unsettled: what was sent stays drawn until then.
  if (seen !== p.preview && sent === null) {
    setSeen(p.preview);
    setStep("review");
    setKeep(new Set());
  }
  const root = useRef<HTMLDivElement>(null);
  // The preview the steps draw: the one that was sent, while it is unsettled.
  const shown = sent?.preview ?? p.preview;
  const view = p.state === "preview" && shown ? step : p.state;
  const answered = p.state === "done" && Boolean(p.answer);

  // Each step's heading takes focus when the step appears, and the answer's
  // when the answer arrives, however late after the done state.
  useLayoutEffect(() => {
    root.current?.querySelector<HTMLElement>("[data-google-disconnect-heading]")?.focus();
  }, [view, answered]);

  let content: ReactNode;
  if (p.state === "loading" || (p.state === "preview" && !shown)) {
    content = (
      <>
        <Heading>Disconnect Google</Heading>
        <Placeholder variant="loading" lines={3} />
      </>
    );
  } else if (p.state === "failed") {
    content = (
      <>
        <Heading>Disconnect didn't start</Heading>
        <div role="alert">
          <Callout
            tone="red"
            variant="banner"
            icon="failed"
            text={p.error ?? "Brain couldn't prepare the disconnect. Nothing has changed."}
          />
        </div>
        <div style={actions}>
          {p.onRetry ? (
            <Button
              label="Try again"
              icon="retry"
              tone="ghost"
              size="sm"
              block={false}
              reach
              onClick={p.onRetry}
            />
          ) : null}
          {p.onCancel ? <CancelButton held={sent !== null} onCancel={p.onCancel} /> : null}
        </div>
      </>
    );
  } else if (p.state === "running") {
    content = <Running preview={p.preview ?? null} />;
  } else if (p.state === "done") {
    content = p.answer ? (
      <Answer
        answer={p.answer}
        preview={p.preview ?? null}
        onRetry={p.onRetry}
        onClose={p.onClose}
      />
    ) : (
      <Placeholder variant="loading" lines={2} />
    );
  } else if (step === "review") {
    content = (
      <Review
        preview={p.preview!}
        keep={keep}
        onToggle={(sessionId) => {
          const next = new Set(keep);
          if (next.has(sessionId)) next.delete(sessionId);
          else next.add(sessionId);
          setKeep(next);
        }}
        onContinue={() => setStep("confirm")}
        onCancel={p.onCancel}
      />
    );
  } else {
    const choice = sent ?? { preview: shown!, keep };
    const reviewed = choice.preview.chats.map((chat) => chat.sessionId);
    content = (
      <Confirm
        preview={choice.preview}
        keep={choice.keep}
        disconnecting={sent !== null}
        onConfirm={() =>
          request.hold(choice, () =>
            p.onConfirm({ reviewed, keep: reviewed.filter((id) => choice.keep.has(id)) }),
          )
        }
        onBack={() => setStep("review")}
      />
    );
  }

  return (
    <div
      ref={root}
      role="group"
      aria-label="Disconnect Google"
      style={box}
      data-google-disconnect={view}
    >
      <RequestScope running={sent !== null || p.state === "running" ? RUNNING : null} gap={14}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, ...CAPS }}>
          <Icon icon="unreachable" size={13} color={accent.red.ink} />
          <span>Disconnect</span>
        </div>
        {content}
      </RequestScope>
    </div>
  );
}

/** Leave without disconnecting; `held` while a submitted disconnect is unsettled, which leaving would not stop. */
function CancelButton({ held, onCancel }: { held: boolean; onCancel(): void }) {
  return (
    <Button
      label="Cancel"
      tone="quiet"
      size="sm"
      block={false}
      reach
      ariaDisabled={held}
      onClick={() => {
        if (!held) onCancel();
      }}
    />
  );
}

function Heading({ children }: { children: ReactNode }) {
  return (
    <h3 tabIndex={-1} style={h} data-google-disconnect-heading="">
      {children}
    </h3>
  );
}

/** A chat title: owner or agent text, drawn as text, isolated, wrapping anywhere. */
function Title({ title }: { title: string }) {
  return <bdi style={{ overflowWrap: "anywhere" }}>{title}</bdi>;
}

function Review({
  preview,
  keep,
  onToggle,
  onContinue,
  onCancel,
}: {
  preview: GoogleDisconnectPreview;
  keep: ReadonlySet<string>;
  onToggle(sessionId: string): void;
  onContinue(): void;
  onCancel?: () => void;
}) {
  const id = useId();
  const count = preview.chats.length;
  return (
    <>
      <Heading>
        {preview.revoked
          ? `Purge ${who(preview.account)}'s Google data?`
          : `Disconnect ${who(preview.account)}?`}
      </Heading>
      <p style={body} data-google-disconnect-intro="">
        {preview.revoked
          ? "Google already revoked Brain's access, so nothing is sent to Google. Brain removes what it holds from this account on this host."
          : "Brain revokes its access at Google, then removes what it holds from this account on this host, even if Google doesn't answer."}
      </p>

      <section
        aria-labelledby={`${id}-chats`}
        style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
        data-google-disconnect-chats=""
      >
        <h4 id={`${id}-chats`} style={sub}>
          Chats that hold Google data · {count}
        </h4>
        {count === 0 ? (
          <p style={note}>No chat holds Google data.</p>
        ) : (
          <>
            <p style={note}>
              Each one is deleted unless you keep it. A kept chat still holds its Google data after
              you disconnect.
            </p>
            <ul
              className="bk-google-list"
              role="list"
              style={{ border: `1px solid ${color.line}`, borderRadius: 10 }}
            >
              {preview.chats.map((chat, i) => (
                <ChatRow
                  key={chat.sessionId}
                  chat={chat}
                  kept={keep.has(chat.sessionId)}
                  last={i === count - 1}
                  onToggle={() => onToggle(chat.sessionId)}
                />
              ))}
            </ul>
          </>
        )}
      </section>

      <section
        aria-labelledby={`${id}-purges`}
        style={{ display: "flex", flexDirection: "column", gap: 6 }}
        data-google-disconnect-purges=""
      >
        <h4 id={`${id}-purges`} style={sub}>
          What Brain removes
        </h4>
        <ul style={bullets}>
          {preview.purges.map((store) => (
            <li key={store}>{purgeWords(store)}</li>
          ))}
        </ul>
      </section>

      <section
        aria-labelledby={`${id}-unreachable`}
        style={{ display: "flex", flexDirection: "column", gap: 6 }}
        data-google-disconnect-unreachable=""
      >
        <h4 id={`${id}-unreachable`} style={sub}>
          What Brain can't reach
        </h4>
        <ul style={bullets}>
          {preview.unreachable.map((place) => (
            <li key={place}>{unreachableWords(place)}</li>
          ))}
        </ul>
        <p style={note}>
          Disconnect can't remove Google data from these. Remove it yourself where you need to.
        </p>
      </section>

      <div style={actions}>
        <Button
          label="Continue"
          tone="primary"
          size="sm"
          block={false}
          reach
          onClick={onContinue}
        />
        {onCancel ? (
          <Button label="Cancel" tone="quiet" size="sm" block={false} reach onClick={onCancel} />
        ) : null}
      </div>
    </>
  );
}

function ChatRow({
  chat,
  kept,
  last,
  onToggle,
}: {
  chat: GoogleMarkedChatView;
  kept: boolean;
  last: boolean;
  onToggle(): void;
}) {
  return (
    <li
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "11px 12px",
        borderBottom: last ? "none" : `1px solid ${color.line}`,
        minWidth: 0,
      }}
      data-google-disconnect-chat={chat.sessionId}
      data-kept={kept ? "" : undefined}
    >
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <span
          style={{
            font: `600 12.5px/1.35 ${font.body}`,
            color: color.ink,
            overflowWrap: "anywhere",
          }}
          data-google-title=""
        >
          <Title title={chat.title} />
        </span>
        <span style={note}>
          Google data since <time title={chat.markedAt.full}>{chat.markedAt.short}</time>
          {" · "}
          <span
            style={{ fontWeight: 600, color: kept ? accent.teal.ink : accent.red.ink }}
            data-google-disconnect-fate=""
          >
            {kept ? "kept" : "deleted"}
          </span>
        </span>
      </span>
      {/* The switch is the whole 44px button around the word and the drawing:
          the kit's Toggle paints 38x22, under the 24px box a target needs. */}
      <button
        type="button"
        role="switch"
        aria-checked={kept}
        aria-label={`Keep “${chat.title}”`}
        className="bk-google-keep"
        onClick={onToggle}
      >
        <span aria-hidden="true">Keep</span>
        <Toggle on={kept} tone="teal" />
      </button>
    </li>
  );
}

/** `disconnecting`: the confirm request runs, so Disconnect and Back hold. */
function Confirm({
  preview,
  keep,
  disconnecting,
  onConfirm,
  onBack,
}: {
  preview: GoogleDisconnectPreview;
  keep: ReadonlySet<string>;
  disconnecting: boolean;
  onConfirm(): void;
  onBack(): void;
}) {
  const kept = preview.chats.filter((chat) => keep.has(chat.sessionId));
  const deleted = preview.chats.length - kept.length;
  // The token and the account's other files are not a store: the answer reports them apart.
  const stores = counted(
    preview.purges.filter((store) => store !== HOME_PURGE).length,
    "store",
    "stores",
  );
  // The control's name, which stays while it reads Disconnecting….
  const name =
    deleted === 0 ? "Disconnect" : `Disconnect and delete ${counted(deleted, "chat", "chats")}`;
  return (
    <>
      <Heading>
        {preview.revoked
          ? `Purge ${who(preview.account)}'s Google data now?`
          : `Disconnect ${who(preview.account)} now?`}
      </Heading>
      <ul style={bullets} data-google-disconnect-summary="">
        <li>
          {preview.revoked
            ? "Nothing is sent to Google: access is already revoked."
            : "Revokes Brain's access at Google."}
        </li>
        <li>
          {preview.purges.includes(HOME_PURGE)
            ? `Removes the token and the account's other Google files, and empties ${stores} on this host.`
            : `Removes the token and empties ${stores} on this host.`}
        </li>
        <li data-google-disconnect-deletes="">
          {deleted === 0 ? "Deletes no chats." : `Deletes ${counted(deleted, "chat", "chats")}.`}
        </li>
        {kept.length > 0 ? (
          <li data-google-disconnect-keeps="">
            Keeps {counted(kept.length, "chat", "chats")}, which still{" "}
            {kept.length === 1 ? "holds its" : "hold their"} Google data:{" "}
            {kept.map((chat, i) => (
              <span key={chat.sessionId}>
                {i > 0 ? ", " : null}“<Title title={chat.title} />”
              </span>
            ))}
          </li>
        ) : null}
      </ul>
      <Callout tone="red" variant="boxed" icon="attention" text="This can't be undone." />
      <div style={actions}>
        <Button
          label={disconnecting ? RUNNING : name}
          ariaLabel={name}
          tone="danger"
          size="sm"
          block={false}
          reach
          ariaDisabled={disconnecting}
          onClick={() => {
            if (!disconnecting) onConfirm();
          }}
        />
        <Button
          label="Back"
          tone="quiet"
          size="sm"
          block={false}
          reach
          ariaDisabled={disconnecting}
          onClick={() => {
            if (!disconnecting) onBack();
          }}
        />
      </div>
    </>
  );
}

/** Busy with the rest of the flow; the flow's status region says Disconnecting…, and the heading takes focus. */
function Running({ preview }: { preview: GoogleDisconnectPreview | null }) {
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 8 }}
      data-google-disconnect-running=""
    >
      <Heading>Disconnecting {who(preview?.account)}…</Heading>
      <p style={body}>
        {preview?.revoked
          ? "Removing what Brain holds from this account."
          : "Revoking access at Google and removing what Brain holds from this account."}{" "}
        This can take a moment.
      </p>
    </div>
  );
}

const REVOCATION_WORDS: Record<GoogleDisconnectAnswer["revocation"]["state"], string> = {
  revoked: "Brain's access was revoked at Google.",
  already_invalid: "Google no longer accepted Brain's access.",
  already_revoked: "Google had already revoked Brain's access; nothing was sent.",
  no_token: "There was no token to revoke.",
  failed: "Brain couldn't revoke its access at Google.",
};

const CHAT_FAILURE_WORDS: Record<string, string> = {
  unauthorized: "not yours to delete",
  unavailable: "deletion unavailable",
  busy: "busy",
  unsupported: "can't be deleted here",
  stale: "changed meanwhile",
  partial: "cleanup not finished",
  unknown: "outcome unknown",
  pending: "cleanup still running",
  deletion_failed: "deletion failed",
};

function Answer({
  answer,
  preview,
  onRetry,
  onClose,
}: {
  answer: GoogleDisconnectAnswer;
  preview: GoogleDisconnectPreview | null;
  onRetry?: () => void;
  onClose?: () => void;
}) {
  const title = (sessionId: string) =>
    preview?.chats.find((chat) => chat.sessionId === sessionId)?.title ?? sessionId;
  const failedStores = answer.stores.filter((store) => store.outcome === "failed");
  // A token that couldn't be removed is drawn as the token; #5124's answer names its file in `home.failed` too.
  const failedFiles =
    answer.token === "failed"
      ? answer.home.failed.filter((file) => file.name !== TOKEN_FILE)
      : answer.home.failed;
  const purged = answer.stores.length - failedStores.length;
  const heading =
    answer.status === "complete"
      ? `Disconnected ${who(preview?.account)}`
      : answer.status === "revocation_failed"
        ? "Disconnected here, but Google may still allow access"
        : "Disconnect didn't finish";
  const tone =
    answer.status === "complete" ? "teal" : answer.status === "revocation_failed" ? "gold" : "red";
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}
      data-google-disconnect-answer={answer.status}
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <span style={{ flex: "none", display: "inline-flex", paddingTop: 3 }} aria-hidden="true">
          <Icon
            icon={answer.status === "complete" ? "confirm" : "attention"}
            size={14}
            color={accent[tone].ink}
          />
        </span>
        <Heading>{heading}</Heading>
      </div>
      <ul style={bullets} data-google-disconnect-outcomes="">
        <li data-google-disconnect-revocation={answer.revocation.state}>
          {REVOCATION_WORDS[answer.revocation.state]}
        </li>
        <li>
          {answer.token === "failed"
            ? "The token couldn't be removed."
            : "The token is gone from this host."}
        </li>
        <li>
          {failedFiles.length === 0
            ? "The account's other Google files are gone from this host."
            : `${counted(failedFiles.length, "Google file", "Google files")} on this host couldn't be removed.`}
        </li>
        <li>
          {failedStores.length === 0
            ? `Emptied ${counted(purged, "store", "stores")}.`
            : `Emptied ${purged} of ${counted(answer.stores.length, "store", "stores")}.`}
        </li>
        <li>
          {answer.chats.deleted.length === 0
            ? "Deleted no chats."
            : `Deleted ${counted(answer.chats.deleted.length, "chat", "chats")}.`}
        </li>
      </ul>
      {answer.revocation.state === "failed" && answer.revocation.manualStep ? (
        <div data-google-disconnect-manual="">
          <Callout tone="gold" variant="boxed" icon="attention">
            <span style={{ display: "block", fontWeight: 600 }}>End Brain's access yourself</span>
            <span style={{ display: "block", overflowWrap: "anywhere" }}>
              {answer.revocation.manualStep}
            </span>
          </Callout>
        </div>
      ) : null}
      {answer.chats.kept.length > 0 ? (
        <section
          aria-label="Kept chats"
          style={{ display: "flex", flexDirection: "column", gap: 4 }}
          data-google-disconnect-kept=""
        >
          <p style={sub}>
            Kept {counted(answer.chats.kept.length, "chat", "chats")}. Each still holds its Google
            data.
          </p>
          <ul style={bullets}>
            {answer.chats.kept.map((chat) => (
              <li key={chat.sessionId}>
                <Title title={title(chat.sessionId)} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {answer.status === "partial" ? (
        <section
          aria-label="What didn't finish"
          style={{ display: "flex", flexDirection: "column", gap: 4 }}
          data-google-disconnect-retry=""
        >
          <p style={sub}>What didn't finish</p>
          <ul style={bullets}>
            {answer.token === "failed" ? <li>The token</li> : null}
            {failedFiles.map((file) => (
              <li key={file.name}>
                A Google file on this host{" "}
                <span style={{ font: `500 11px/1.4 ${font.mono}` }}>{file.name}</span> ({file.code})
              </li>
            ))}
            {failedStores.map((store) => (
              <li key={store.store}>{purgeWords(store.store)}</li>
            ))}
            {answer.chats.failed.map((chat) => (
              <li key={chat.sessionId}>
                “<Title title={title(chat.sessionId)} />” ·{" "}
                {CHAT_FAILURE_WORDS[chat.reason] ?? chat.reason}
              </li>
            ))}
          </ul>
          <p style={note}>Preview again to see what is left, then confirm again.</p>
        </section>
      ) : null}
      <div style={actions}>
        {answer.status === "partial" && onRetry ? (
          <Button
            label="Preview again"
            icon="retry"
            tone="ghost"
            size="sm"
            block={false}
            reach
            onClick={onRetry}
          />
        ) : null}
        {onClose ? (
          <Button label="Done" tone="quiet" size="sm" block={false} reach onClick={onClose} />
        ) : null}
      </div>
    </div>
  );
}
