import { Fragment, useId, useRef, type CSSProperties } from "react";

import { guardApprovalActivation } from "../internal/approval-activation.js";
import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { Label } from "../primitives/Label.js";
import { Surface } from "../primitives/Surface.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font } from "../tokens.js";
import {
  ADDRESS,
  ActionWords,
  EXPLAINER,
  FailedRead,
  HEADING,
  LIST_ROOT,
  TARGET_ATTR,
  UnshownNotice,
  actionText,
  counted,
  joinAnd,
  titleStyle,
  unshownCount,
  useFocusAfterRemoval,
  useFocusAfterRetry,
  useRequestHold,
  type GoogleHostTime,
  type GoogleStandingAction,
} from "./shared.js";

/**
 * A restricted chat's Gmail allowances (#4212): what the owner allowed on a
 * card in this chat, one row per card, each with its own Revoke.
 *
 * The rows of one card share the card's change budget, so a row shows what is
 * left of it and when the allowance ends. Revoke is a visible quiet `Button`
 * with `reach`, not a whole-row tap: in a chat the row sits among other
 * controls. Under a coarse pointer it reaches 44px past its paint; the row's
 * 12px padding holds that reach inside the card.
 *
 * Ten changes left or fewer turns the count amber; the count itself says it,
 * so the colour is never the only signal. A used-up allowance says so, dims,
 * and can still be revoked. When the grants span two or more accounts, each
 * row also names its account, in its text and in its Revoke's name. The
 * rows are a real list, one item per card.
 *
 * With no row to draw (loading, empty, unavailable, failed, or only
 * allowances the host cannot name) the explainer keeps only its first
 * sentence: the rest describes rows that are not there.
 *
 * `failed` is a read that finished without a list: it says so and claims
 * neither that nothing is allowed nor that anything is still loading, with
 * Try again when the host passes `onRetry`. The failure is drawn inside a
 * status region the list keeps for its whole life, so reaching it while the
 * list is on screen (a Try again that fails again, say) is announced once,
 * politely; loading is not. `unshown` counts allowances the host holds but
 * cannot name; while it is above zero the list never says "Nothing is
 * allowed", and a notice under the rows says how many and that they still
 * apply.
 *
 * One revoke at a time (`useRequestHold`, #5584), as `GoogleApprovalList`:
 * a gesture calls `onRevoke` once, so a click followed by Enter revokes once,
 * and every Revoke then holds until the promise it returned settles,
 * fulfilled or rejected, whatever the host draws meanwhile. The host's `busy`
 * holds every Revoke too, for as long as it is set. A held Revoke stays
 * focusable and announces itself as disabled; the one being revoked reads
 * Revoking… and its row dims. While a revoke runs the rows are one subtree
 * marked busy, and the list's one status region, outside it, says Revoking…,
 * before a failed read's words when both apply; Revoke's name stays what it
 * was.
 *
 * When the host drops a revoked row, focus goes to the next row's Revoke,
 * else the previous one, else the heading. Enter and Space on a Revoke act
 * once per press: a held or composing one revokes nothing (#5579).
 */
export interface GoogleAllowanceListProps {
  state: "ready" | "loading" | "unavailable" | "failed";
  grants: {
    id: string;
    address: string;
    actions: GoogleStandingAction[];
    remaining: number;
    limit: number;
    until: GoogleHostTime;
  }[];
  /** Ready only: allowances that exist in this chat but cannot be shown here. */
  unshown?: number;
  /** The grant whose revoke is in flight. */
  busy?: string | null;
  /** The last revoke failure, shown as a banner under the list. */
  error?: string | null;
  /** Revokes one allowance. Every Revoke holds until the promise settles, fulfilled or rejected. */
  onRevoke(id: string): Promise<void>;
  /** Failed only: read again. Without it the failed state offers no Try again. */
  onRetry?: () => void;
}

const HEADING_TEXT = "Allowed in this chat";
const EXPLAINER_LEAD = "This chat is restricted, so remembered approvals are off.";
const EXPLAINER_TEXT = `${EXPLAINER_LEAD} You allowed these on a card here. They end at the time shown, when the chat returns to normal, when the policy changes or when Brain restarts.`;
const EMPTY_TEXT = "Nothing is allowed in this chat. Each Gmail change asks.";
const UNAVAILABLE_TEXT =
  "Allowances for this chat can't be read right now, so each Gmail change asks until they can.";
const FAILED_TEXT = "Couldn't load this chat's allowances.";
const FAILED_DETAIL = "Any you allowed here may still apply.";
/** What the list's status region says while a revoke runs, as the Revoke being revoked reads. */
const RUNNING = "Revoking…";

/** At or under this many changes left, the count turns amber. */
const LOW = 10;

export function GoogleAllowanceList(p: GoogleAllowanceListProps) {
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const grants = p.state === "ready" ? p.grants : [];
  const ids = grants.map((grant) => grant.id);
  const accounts = new Set(grants.map((grant) => grant.address)).size;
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
      data-google-allowances={p.state}
      style={LIST_ROOT}
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      <div ref={heading} role="heading" aria-level={3} tabIndex={-1} style={HEADING}>
        <Label text={HEADING_TEXT} icon="capability" />
      </div>
      <p style={EXPLAINER}>{grants.length > 0 ? EXPLAINER_TEXT : EXPLAINER_LEAD}</p>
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
      {p.state === "ready" && grants.length === 0 && unshown === 0 ? (
        <Placeholder variant="empty" message={EMPTY_TEXT} />
      ) : null}
      {grants.length > 0 ? (
        <Surface pad={0}>
          {/* `role="list"` restates the list a `list-style: none` can strip in WebKit. */}
          <ul className="bk-google-list" role="list" aria-busy={running !== null || undefined}>
            {grants.map((grant, i) => (
              <GrantRow
                key={grant.id}
                grant={grant}
                showAddress={accounts > 1}
                busy={revoking === grant.id}
                held={held}
                last={i === grants.length - 1}
                onRevoke={revoke}
              />
            ))}
          </ul>
        </Surface>
      ) : null}
      {unshown > 0 ? (
        <UnshownNotice count={unshown}>
          {counted(unshown, "allowance", "allowances")} in this chat can't be shown here.{" "}
          {unshown === 1 ? "It still applies." : "They still apply."}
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

interface GrantRowProps {
  grant: GoogleAllowanceListProps["grants"][number];
  showAddress: boolean;
  /** This row's revoke runs: its Revoke reads Revoking… and the row dims. */
  busy: boolean;
  /** Some revoke runs: the Revoke holds. */
  held: boolean;
  last: boolean;
  onRevoke(id: string): void;
}

function GrantRow({ grant, showAddress, busy, held, last, onRevoke }: GrantRowProps) {
  const untilId = useId();
  const used = grant.remaining <= 0;
  const low = grant.remaining <= LOW;
  const name = `Revoke ${joinAnd(grant.actions.map(actionText))}${showAddress ? ` for ${grant.address}` : ""}`;
  const meta = used
    ? `All ${grant.limit} used · each change asks again`
    : `${grant.remaining} of ${grant.limit} changes left · until ${grant.until.short}`;
  const box: CSSProperties = {
    display: "flex",
    alignItems: "flex-end",
    gap: 11,
    boxSizing: "border-box",
    width: "100%",
    padding: "12px 13px",
    borderBottom: last ? "none" : `1px solid ${color.line}`,
  };
  const metaStyle: CSSProperties = {
    display: "block",
    font: `${low ? 500 : 400} 10.5px/1.4 ${font.body}`,
    color: low ? accent.amber.ink : color.inkMute,
  };
  // A held Enter or Space repeats, and after a revoke focus moves to the next row's Revoke, so a
  // repeat could revoke row after row; the row stops one before its Revoke sees it (#5579).
  return (
    <li
      {...{ [TARGET_ATTR]: grant.id }}
      data-google-grant={used ? "used" : low ? "low" : "open"}
      data-busy={busy ? "" : undefined}
      style={box}
      onKeyDownCapture={guardApprovalActivation}
    >
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <span style={titleStyle(busy || used)} data-google-title="">
          {grant.actions.map((action, i) => (
            <Fragment key={i}>
              {i > 0 ? " · " : null}
              <ActionWords action={action} />
            </Fragment>
          ))}
        </span>
        {showAddress ? (
          <span style={ADDRESS} data-google-address="">
            {grant.address}
          </span>
        ) : null}
        <span style={metaStyle} data-google-meta="">
          {meta}
        </span>
      </span>
      <span id={untilId} hidden>
        until {grant.until.full}
      </span>
      <Button
        label={busy ? RUNNING : "Revoke"}
        tone="quiet"
        size="sm"
        block={false}
        reach
        ariaLabel={name}
        ariaDescribedBy={untilId}
        ariaDisabled={held}
        onClick={() => {
          if (!held) onRevoke(grant.id);
        }}
      />
    </li>
  );
}
