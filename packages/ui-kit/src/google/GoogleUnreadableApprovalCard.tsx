import type { CSSProperties, ReactNode } from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { guardApprovalActivation } from "../internal/approval-activation.js";
import { Chip } from "../primitives/Chip.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color, font } from "../tokens.js";
import { box, head } from "./GoogleReadApprovalCard.js";

/**
 * A Google approval this app cannot read (#5471): a request that is neither
 * a mail read nor a mail write the app knows. The host refuses any approval
 * of such a request, so the card offers only Don't allow, and nothing on it
 * allows. Presentational only: no store, no fetch.
 *
 * - **The words claim only what the app knows**: it cannot read what the
 *   tool would do. They name no sender and no cause.
 * - **The raw input is the caller's** (`children`), drawn as it is, under the
 *   words. The card never reads it. Input wider than the card scrolls
 *   sideways inside it, as `CodeBlock`'s unwrapped code does, and input taller
 *   than `RAW_INPUT_HEIGHT` scrolls down inside it (#5560), so no request can
 *   push Don't allow off the screen. Both scroll from the keyboard.
 * - **One decision**: Don't allow, the kit's danger `Button` at the 96 x 44
 *   floor every approval card's refusal has. A printed key is a hint and
 *   leaves its accessible name "Don't allow". What the caller puts in the
 *   raw input is its own.
 * - **A restored card says so**, as `ApprovalCard`'s badge does: a "restored"
 *   chip in the head, when the caller passes `restored`.
 * - **An answer that never left says why** (#5599): when the caller passes
 *   `unsent`, the card says, under Don't allow, that the request came without
 *   the turn it belongs to, so the host could not take the answer, and that
 *   Brain asked the host to send it again. Don't allow stays pressable.
 *
 * The shell is the Google family's (`box`, `head` in `GoogleReadApprovalCard`).
 */
export interface GoogleUnreadableApprovalCardProps {
  /** The request's raw input, as the caller draws it. */
  children?: ReactNode;
  /** The caller marks the card restored: the head carries a "restored" chip. */
  restored?: boolean;
  /** The key the caller binds to Don't allow, printed after its label. */
  shortcuts?: { deny: string };
  /** Absent: Don't allow is drawn but cannot be pressed. */
  onDeny?: () => void;
  /**
   * The last Don't allow never reached the host: the request came without
   * the turn it belongs to, and the caller has asked the host to send it
   * again. The card says so, in an alert under Don't allow, and stays
   * answerable.
   */
  unsent?: boolean;
}

/** What the card says when its answer never left (#5599). */
const GOOGLE_UNREADABLE_UNSENT =
  "Your answer wasn't sent: this request came without the turn it belongs to, so the host could not take it. Brain asked the host to send the request again. Press Don't allow again.";

const MESSAGE: CSSProperties = {
  margin: 0,
  font: `400 12.5px/1.5 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const DENY: CSSProperties = { flex: "0 0 auto", minWidth: 96, minHeight: 44, width: "auto" };
/** The tallest the raw input is drawn before it scrolls inside the card. */
const RAW_INPUT_HEIGHT = 256;

export function GoogleUnreadableApprovalCard(p: GoogleUnreadableApprovalCardProps) {
  return (
    <div style={box} data-google-unreadable-approval="" onKeyDownCapture={guardApprovalActivation}>
      <div style={head}>
        <Icon icon="approval" size={14} color={accent.amber.ink} />
        <span style={{ flex: 1, minWidth: 0 }}>Google</span>
        {p.restored ? <Chip label="restored" tone="amber" variant="soft" mono={false} /> : null}
      </div>
      <p style={MESSAGE}>
        Approval needed. This app cannot read what this Google tool would do, so you can only refuse
        it.
      </p>
      {p.children ? (
        <div
          className="bk-scroll-x"
          tabIndex={0}
          role="region"
          aria-label="Raw input"
          style={{ minWidth: 0, maxHeight: RAW_INPUT_HEIGHT, overflowX: "auto", overflowY: "auto" }}
          data-google-unreadable-input=""
        >
          {p.children}
        </div>
      ) : null}
      <div style={{ display: "flex" }} data-google-unreadable-actions="">
        <Button
          label={`Don't allow${p.shortcuts ? ` ${p.shortcuts.deny}` : ""}`}
          ariaLabel="Don't allow"
          tone="danger"
          size="md"
          center
          block={false}
          style={DENY}
          onClick={p.onDeny}
        />
      </div>
      {p.unsent ? (
        <div role="alert" data-google-unreadable-unsent="">
          <Callout tone="red" variant="banner" icon="failed" text={GOOGLE_UNREADABLE_UNSENT} />
        </div>
      ) : null}
    </div>
  );
}
