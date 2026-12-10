import type { CSSProperties } from "react";

import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { Meter } from "../primitives/Meter.js";
import { accent, color, font } from "../tokens.js";
import { box, head, note, type GoogleReadOperation } from "./GoogleReadApprovalCard.js";
import { GRANT_WORDS } from "./GoogleReadAnsweredLine.js";
import {
  META,
  QUIET_REGION,
  RunningWords,
  When,
  useRequestHold,
  type GmailDate,
} from "./shared.js";

/**
 * The chat's live Google read grants (#5215; the 2026-12-02 session-grant
 * amendment of ruling 8), beside the chat's other grants.
 *
 * A grant is the owner's "Allow for this session" on a read card: Brain
 * answers Google's requests for that one operation with Allow once, for up
 * to 24 hours or 100 requests. Each row says which operation, when it was
 * granted, when it lapses and how many of its requests it has answered, and
 * ends it in one press. A row the consumer could not confirm with the host
 * (`unverified`) is shown as what the host last said, offers no end, and the
 * list says its check failed. Presentational only: times arrive formatted, as
 * every Gmail component's do; the kit never computes a time.
 *
 * One end at a time (`useRequestHold`, #5584), as the other Google lists
 * revoke: a gesture calls `onEnd` once, so a click followed by Enter ends
 * once, and every End then holds until the promise it returned settles,
 * fulfilled or rejected, whatever the host draws meanwhile. A row the host
 * marks `ending` holds every End too, for as long as it is so marked. A held
 * End stays focusable and announces itself as disabled; the one being ended
 * reads Ending…, and its name stays what it was.
 *
 * The list keeps one status region for its whole life, outside its rows,
 * which are one subtree marked busy while an end runs. It says Ending… while
 * an end runs, and holds the failed check's notice, drawn where it always
 * was, when a row is unverified; both, the running words first, when both
 * apply. So either reaching the list while it is on screen is announced
 * once, politely.
 */

/** One grant, as the host lists it. */
export interface GoogleReadGrant {
  id: string;
  operation: GoogleReadOperation;
  grantedAt: GmailDate;
  expiresAt: GmailDate;
  /** Requests answered so far. */
  answeredCount: number;
  /** The most it answers: the host's 100. */
  limit: number;
  /**
   * Absent means live. `ending` while the end is on its way; `ended` once it
   * is; `unverified` when the latest check with the host failed, so the row is
   * only what the host last said: it offers no end and claims nothing live.
   */
  state?: "live" | "ending" | "ended" | "unverified";
}

export interface GoogleReadGrantListProps {
  grants: readonly GoogleReadGrant[];
  /**
   * Ends one grant by id. Every End holds until the promise settles, fulfilled
   * or rejected. Absent: no row offers the control.
   */
  onEnd?: (id: string) => Promise<void>;
}

/** A grant within a tenth of its limit is near it. */
const NEAR = 0.9;
/** What the list's status region says while an end runs, as the End being ended reads. */
const RUNNING = "Ending…";
/** The status region while it draws the failed check: in flow, where the notice always was. */
const STATUS: CSSProperties = { minWidth: 0 };

const SENTENCE: Record<GoogleReadOperation, string> = {
  "gmail.search": "Searching your mail",
  "gmail.thread.get": "Reading threads",
  "gmail.message.get": "Reading emails",
  "gmail.draft.get": "Reading drafts",
  "gmail.labels.list": "Listing your labels",
};

const rowTitle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  font: `600 13px/1.35 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};

interface RowProps {
  grant: GoogleReadGrant;
  /** This row's end runs: its End reads Ending…. */
  ending: boolean;
  /** Some end runs: the End holds. */
  held: boolean;
  onEnd?: (id: string) => void;
}

function Row({ grant, ending, held, onEnd }: RowProps) {
  const state = grant.state ?? "live";
  const ended = state === "ended";
  const unverified = state === "unverified";
  const left = Math.max(0, grant.limit - grant.answeredCount);
  const near =
    state === "live" || state === "ending"
      ? grant.limit > 0 && grant.answeredCount >= grant.limit * NEAR
      : false;
  const pct = grant.limit > 0 ? Math.round((grant.answeredCount / grant.limit) * 100) : 0;
  return (
    <li
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 5,
        minWidth: 0,
        paddingBlock: 8,
        borderTop: `1px solid ${color.line}`,
      }}
      data-google-read-grant={grant.id}
      data-state={state}
      data-near={near ? "" : undefined}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, minHeight: 28 }}>
        <span style={{ ...rowTitle, color: ended || unverified ? color.inkMute : color.ink }}>
          {SENTENCE[grant.operation]}
        </span>
        {ended ? (
          <span style={{ ...META, flex: "none" }} data-google-grant-ended="">
            Ended
          </span>
        ) : unverified ? (
          <span style={{ ...META, flex: "none" }} data-google-grant-unverified="">
            Unconfirmed
          </span>
        ) : onEnd ? (
          <Button
            label={ending ? RUNNING : "End"}
            ariaLabel={`End this chat's grant for ${GRANT_WORDS[grant.operation]}`}
            tone="ghost"
            size="sm"
            block={false}
            reach
            ariaDisabled={held}
            onClick={() => {
              if (!held) onEnd(grant.id);
            }}
            style={{ flex: "none" }}
          />
        ) : null}
      </div>
      <p style={{ ...META, margin: 0, overflowWrap: "anywhere" }} data-google-grant-times="">
        {"Granted "}
        <When date={grant.grantedAt} />
        {ended ? null : (
          <>
            {" · lapses "}
            <When date={grant.expiresAt} />
          </>
        )}
      </p>
      <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0, flexWrap: "wrap" }}>
        <span
          style={{
            ...META,
            color: near ? accent.gold.ink : color.inkDim,
            fontWeight: near ? 600 : 400,
          }}
          data-google-grant-count=""
        >
          {`${grant.answeredCount} of ${grant.limit} requests answered`}
          {near ? ` · ${left} left` : ""}
        </span>
        {ended || unverified ? null : (
          <span aria-hidden="true" style={{ flex: "1 1 80px", minWidth: 60, display: "flex" }}>
            <Meter value={pct} tone={near ? "gold" : "teal"} height={4} />
          </span>
        )}
      </div>
    </li>
  );
}

export function GoogleReadGrantList(p: GoogleReadGrantListProps) {
  const request = useRequestHold<string>();
  const unverified = p.grants.some((grant) => grant.state === "unverified");
  // One end at a time: this list's, or one the host says is on its way.
  const held = request.held !== null || p.grants.some((grant) => grant.state === "ending");
  const running = held ? RUNNING : null;
  const onEnd = p.onEnd;
  const end = onEnd
    ? (id: string) => {
        request.hold(id, () => onEnd(id));
      }
    : undefined;
  return (
    <section
      aria-label="Google read grants for this chat"
      style={{ ...box, gap: 6, borderWidth: 1 }}
      data-google-read-grants=""
    >
      <div style={head}>
        <Icon icon="repeat" size={14} color={accent.amber.ink} />
        <span style={{ flex: 1, minWidth: 0 }}>Gmail · read grants</span>
      </div>
      <div role="status" data-google-status="" style={unverified ? STATUS : QUIET_REGION}>
        <RunningWords words={running} />
        {unverified ? (
          <p
            style={{
              ...note,
              display: "flex",
              gap: 6,
              alignItems: "flex-start",
              color: accent.gold.ink,
            }}
            data-google-grants-unverified=""
          >
            <span style={{ flex: "none", display: "inline-flex", paddingTop: 2 }}>
              <Icon icon="attention" size={12} color={accent.gold.ink} />
            </span>
            <span>
              Brain couldn't check these grants with the host just now. Any of them may have ended;
              none can be ended from here until the check succeeds.
            </span>
          </p>
        ) : null}
      </div>
      {p.grants.length === 0 ? (
        <div
          style={{ display: "flex", flexDirection: "column", gap: 4 }}
          data-google-grants-empty=""
        >
          <p style={{ margin: 0, font: `500 12.5px/1.5 ${font.body}`, color: color.inkDim }}>
            No read grants in this chat.
          </p>
          <p style={note}>
            Choosing "Allow for this session" on a Google read card adds one, for up to 24 hours or
            100 requests.
          </p>
        </div>
      ) : (
        <ul
          style={{
            margin: 0,
            padding: 0,
            listStyle: "none",
            display: "flex",
            flexDirection: "column",
          }}
          aria-busy={running !== null || undefined}
        >
          {p.grants.map((grant) => (
            <Row
              key={grant.id}
              grant={grant}
              ending={grant.state === "ending" || request.held === grant.id}
              held={held}
              onEnd={end}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
