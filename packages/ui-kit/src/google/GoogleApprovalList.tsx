import { useId, useRef, type CSSProperties, type KeyboardEvent } from "react";

import { Button } from "../primitives/Button.js";
import { guardApprovalActivation } from "../internal/approval-activation.js";
import { Callout } from "../primitives/Callout.js";
import { Icon } from "../primitives/Icon.js";
import { Label } from "../primitives/Label.js";
import { Surface } from "../primitives/Surface.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font } from "../tokens.js";
import {
  ADDRESS,
  ActionWords,
  Command,
  EXPLAINER,
  FailedRead,
  HEADING,
  LIST_ROOT,
  TARGET_ATTR,
  UnshownNotice,
  actionText,
  counted,
  titleStyle,
  unshownCount,
  useFocusAfterRemoval,
  useFocusAfterRetry,
  useRequestHold,
  type GoogleHostTime,
  type GoogleStandingAction,
} from "./shared.js";

/**
 * Remembered Gmail approvals, for Settings (#4212): what the owner chose
 * "Allow always" for on an approval card, grouped by account, each with a
 * Revoke.
 *
 * The layout is the always-allowed tools list's (`Label`, an explainer, a
 * `Surface pad=0` of grouped rows whose trailing "Revoke" is decorative: the
 * row carries the handler and dims while its revoke is in flight). The rows are
 * drawn here rather than by `ListRow`, whose title is one truncating string
 * with no description: an approval's title can hold a label name that must
 * wrap anywhere inside `<bdi>`, or a withheld name's id in mono, and its
 * "since" line has the host's full time as its accessible description. The
 * skin, the `.bk-row` states and the keys are `ListRow`'s.
 *
 * One revoke at a time (`useRequestHold`, #5569): a gesture calls `onRevoke`
 * once, so a click followed by Enter revokes once, and every row then holds
 * until the promise it returned settles, fulfilled or rejected, whatever the
 * host draws meanwhile. The host's `busy` holds every row too, for as long
 * as it is set. A held row stays focusable and announces itself as disabled,
 * so a keyboard user who pressed Enter is not dropped while the revoke runs;
 * the row being revoked reads Revoking… and dims. While a revoke runs the
 * rows are one subtree marked busy, and the list's one status region, outside
 * it, says Revoking… (#5584); row names stay what they were. When the host
 * then drops the row, focus goes to the next row, else the previous one, else
 * the heading.
 *
 * Every account group shows its address, even when there is only one, so the
 * list reads the same at one account and at two. Each group is a named group
 * (its name is its address) holding a real list, one item per approval, so a
 * screen reader hears the account and the count. An account with no
 * approvals draws no group.
 *
 * `failed` is a read that finished without a list: it says so and claims
 * neither that there are none nor that anything is still loading, with Try
 * again when the host passes `onRetry`. The failure is drawn inside a status
 * region the list keeps for its whole life, so reaching it while the list is
 * on screen (a Try again that fails again, say) is announced once, politely;
 * loading is not. A revoke still running when a read fails keeps its
 * Revoking… there, before the failure. `unshown` counts approvals the host
 * holds but cannot name; while it is above zero the list never says "None
 * yet", and a notice under the rows says how many and where the CLI lists
 * them.
 */
export interface GoogleApprovalListProps {
  state: "ready" | "loading" | "unavailable" | "failed";
  accounts: {
    address: string;
    approvals: { id: string; action: GoogleStandingAction; since: GoogleHostTime }[];
  }[];
  /** Ready only: approvals that exist but cannot be shown here. */
  unshown?: number;
  /** The approval whose revoke is in flight. */
  busy?: string | null;
  /** The last revoke failure, shown as a banner under the list. */
  error?: string | null;
  /** Revokes one approval. Every row holds until the promise settles, fulfilled or rejected. */
  onRevoke(id: string): Promise<void>;
  /** Failed only: read again. Without it the failed state offers no Try again. */
  onRetry?: () => void;
}

const HEADING_TEXT = "Remembered Gmail approvals";
const EXPLAINER_TEXT =
  "These run without asking while a chat is normal. In a restricted chat every change asks again. Sending, trashing and deleting always ask. Revoke one to be asked again.";
const EMPTY_TEXT =
  "None yet. Every Gmail change asks first. Choose “Allow always” on a card to remember one.";
const UNAVAILABLE_TEXT =
  "Remembered approvals can't be read right now, so every Gmail change asks until they can.";
const FAILED_TEXT = "Couldn't load remembered approvals.";
const FAILED_DETAIL = "Any you have may still run without asking.";
/** What the list's status region says while a revoke runs, as the row being revoked reads. */
const RUNNING = "Revoking…";

const SUB: CSSProperties = {
  display: "block",
  font: `400 10.5px/1.4 ${font.body}`,
  color: color.inkMute,
};

export function GoogleApprovalList(p: GoogleApprovalListProps) {
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const groups =
    p.state === "ready" ? p.accounts.filter((account) => account.approvals.length > 0) : [];
  const ids = groups.flatMap((account) => account.approvals.map((approval) => approval.id));
  const unshown = unshownCount(p.state, p.unshown);
  const focus = useFocusAfterRemoval(ids, root, heading);
  const retry = useFocusAfterRetry(p.state, root, heading, p.onRetry);
  const request = useRequestHold<string>();
  // One revoke at a time: this list's, or the one the host says runs.
  const held = request.held !== null || Boolean(p.busy);
  const revoking = p.busy || request.held;
  const revoke = (id: string) => {
    request.hold(id, () => p.onRevoke(id));
  };
  const running = held ? RUNNING : null;

  return (
    <div
      ref={root}
      data-google-approvals={p.state}
      style={LIST_ROOT}
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      <div ref={heading} role="heading" aria-level={3} tabIndex={-1} style={HEADING}>
        <Label text={HEADING_TEXT} icon="capability" />
      </div>
      <p style={EXPLAINER}>{EXPLAINER_TEXT}</p>
      {p.state === "loading" ? <Placeholder variant="loading" lines={2} /> : null}
      {p.state === "unavailable" ? (
        <Callout tone="amber" variant="boxed" icon="unverified" text={UNAVAILABLE_TEXT} />
      ) : null}
      <FailedRead
        failed={p.state === "failed"}
        message={FAILED_TEXT}
        detail={FAILED_DETAIL}
        running={running}
        onRetry={retry}
      />
      {p.state === "ready" && groups.length === 0 && unshown === 0 ? (
        <Placeholder variant="empty" message={EMPTY_TEXT} />
      ) : null}
      {groups.length > 0 ? (
        <div
          className="bk-google-rows"
          aria-busy={running !== null || undefined}
          style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
          {groups.map((account) => (
            <AccountGroup
              key={account.address}
              account={account}
              revoking={revoking}
              held={held}
              onRevoke={revoke}
            />
          ))}
        </div>
      ) : null}
      {unshown > 0 ? (
        <UnshownNotice count={unshown}>
          {counted(unshown, "remembered approval", "remembered approvals")} can't be shown here.{" "}
          <Command>brain google approvals</Command> lists {unshown === 1 ? "it" : "them"}.
        </UnshownNotice>
      ) : null}
      {p.error ? (
        <div role="alert">
          <Callout tone="red" variant="banner" icon="failed" mono text={p.error} />
        </div>
      ) : null}
    </div>
  );
}

interface AccountGroupProps {
  account: GoogleApprovalListProps["accounts"][number];
  /** The approval whose revoke runs. */
  revoking: string | null;
  /** Some revoke runs, so every row holds. */
  held: boolean;
  onRevoke(id: string): void;
}

function AccountGroup({ account, revoking, held, onRevoke }: AccountGroupProps) {
  const addressId = useId();
  return (
    <div
      role="group"
      aria-labelledby={addressId}
      data-google-account=""
      style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
    >
      <span id={addressId} style={ADDRESS} data-google-address="">
        {account.address}
      </span>
      <Surface pad={0}>
        {/* `role="list"` restates the list a `list-style: none` can strip in WebKit. */}
        <ul className="bk-google-list" role="list">
          {account.approvals.map((approval, i) => (
            <li key={approval.id}>
              <ApprovalRow
                id={approval.id}
                action={approval.action}
                since={approval.since}
                address={account.address}
                busy={revoking === approval.id}
                held={held}
                last={i === account.approvals.length - 1}
                onRevoke={onRevoke}
              />
            </li>
          ))}
        </ul>
      </Surface>
    </div>
  );
}

interface ApprovalRowProps {
  id: string;
  action: GoogleStandingAction;
  since: GoogleHostTime;
  address: string;
  /** This row's revoke runs: it reads Revoking… and dims. */
  busy: boolean;
  /** Some revoke runs: the row holds. */
  held: boolean;
  last: boolean;
  onRevoke(id: string): void;
}

function ApprovalRow(p: ApprovalRowProps) {
  const sinceId = useId();
  const revoke = () => {
    if (!p.held) p.onRevoke(p.id);
  };
  // Enter and Space, as every role="button" in the kit takes both; a held or composing one is
  // stopped first (`guardApprovalActivation`, #5560).
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    revoke();
  }
  const box = {
    boxSizing: "border-box",
    width: "100%",
    padding: "12px 13px",
    borderBottom: p.last ? "none" : `1px solid ${color.line}`,
    cursor: p.held ? "default" : "pointer",
    "--hv-bg": color.raised,
  } as CSSProperties;
  return (
    <div
      {...{ [TARGET_ATTR]: p.id }}
      className="bk-row bk-google-row"
      role="button"
      tabIndex={0}
      aria-label={`Revoke ${actionText(p.action)} for ${p.address}`}
      aria-describedby={sinceId}
      aria-disabled={p.held ? true : undefined}
      data-busy={p.busy ? "" : undefined}
      style={box}
      onClick={revoke}
      onKeyDownCapture={guardApprovalActivation}
      onKeyDown={onKeyDown}
    >
      <span className="bk-google-row-icon">
        <Icon icon="capability" size={17} color={accent.amber.ink} />
      </span>
      <span className="bk-google-row-title" style={titleStyle(p.busy)} data-google-title="">
        <ActionWords action={p.action} />
      </span>
      <span className="bk-google-row-since" style={SUB}>
        since {p.since.short}
      </span>
      <span id={sinceId} hidden>
        since {p.since.full}
      </span>
      <span className="bk-google-row-action">
        <Button label={p.busy ? RUNNING : "Revoke"} tone="ghost" size="sm" block={false} />
      </span>
    </div>
  );
}
