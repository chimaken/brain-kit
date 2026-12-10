import { useId, type CSSProperties, type ReactNode } from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { Chip } from "../primitives/Chip.js";
import { Icon } from "../primitives/Icon.js";
import { StatusDot } from "../primitives/StatusDot.js";
import { Surface } from "../primitives/Surface.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font } from "../tokens.js";
import {
  scopeWords,
  serviceWords,
  type GoogleAccountView,
  type GoogleEndpointView,
  type GoogleScopeView,
} from "./google-settings.js";
import { CAPS, Command } from "./shared.js";

/**
 * Settings › Google (#4218; plan §9 "Settings"): the connected account and
 * what its grant allows, the Workspace MCP endpoints and whether they answer,
 * the restricted state after Google revoked access, and, as `children`, the
 * rest of the section (policy controls, remembered approvals, training
 * confirmations). The disconnect flow, while it is open, comes as
 * `disconnect` and is drawn in their place.
 *
 * - **The account** names the address and when it was connected, then every
 *   scope the grant holds or the policy needs: granted, missing although the
 *   policy needs it, or granted beyond what the policy uses. A separate line
 *   names the grant's write permission (granted, or read only) and what that
 *   means for the policy; it never says a change is allowed, which is the
 *   policy's to say.
 * - **Restricted** (#5124): when Google refused the grant as revoked, a red
 *   notice says so, with its cause and date, that no Google call runs and
 *   that the data stays until the owner confirms the purge. The section then
 *   offers only the purge: "Purge and disconnect…" is its one control, and it
 *   opens the disconnect flow (`disconnect`), which is where the purge is
 *   confirmed. Neither Check again, which would contact Google, nor
 *   `children` is drawn. A revoked grant's scopes and write permission are
 *   not claimed.
 * - **Unavailable** for any other reason shows the host's own detail, which
 *   names the setting to fix, and its reason code.
 * - **Not connected** only when the host found no token. Restricted and
 *   unavailable are drawn first, so an address the host can't read (a
 *   revoked account whose token doesn't open) is never called not connected.
 *
 * Words never rest on colour: the state chip, each scope's status and each
 * endpoint's state are written out. Presentational only: no fetch, no store;
 * the host checks the endpoints and formats every time.
 */
export interface GoogleSettingsSectionProps {
  state: "ready" | "loading" | "failed";
  /** Ready only. */
  account?: GoogleAccountView | null;
  endpoints?: readonly GoogleEndpointView[];
  /** Check the endpoints again. Absent: no control. */
  onCheckEndpoints?: () => void;
  /** An endpoint check is in flight. */
  checking?: boolean;
  /** Opens the disconnect flow. Absent: no disconnect control. */
  onOpenDisconnect?: () => void;
  /** Failed only: read again. */
  onRetry?: () => void;
  /** The section's title level. Defaults to 2. */
  headingLevel?: 2 | 3 | 4;
  /** The rest of the section: policy controls, remembered approvals, training confirmations. Never drawn while restricted. */
  children?: ReactNode;
  /** The disconnect flow while it is open (`GoogleDisconnectFlow`), drawn in place of `children`; while restricted, it is how the purge is confirmed. */
  disconnect?: ReactNode;
}

const text: CSSProperties = {
  margin: 0,
  font: `400 12.5px/1.55 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const note: CSSProperties = {
  margin: 0,
  font: `400 11.5px/1.5 ${font.body}`,
  color: color.inkMute,
  overflowWrap: "anywhere",
};
const mono: CSSProperties = {
  font: `500 11px/1.45 ${font.mono}`,
  color: color.inkDim,
  overflowWrap: "anywhere",
};
const sub: CSSProperties = { margin: 0, font: `600 12.5px/1.35 ${font.body}`, color: color.ink };

type Status = { label: string; tone: "teal" | "red" | "gold" | "neutral" };

function statusOf(account: GoogleAccountView): Status {
  if (account.revocation) return { label: "Restricted", tone: "red" };
  if (account.state === "available") return { label: "Connected", tone: "teal" };
  if (account.reason === "token_missing") return { label: "Not connected", tone: "neutral" };
  return { label: "Unavailable", tone: "gold" };
}

const CAUSE_WORDS: Record<NonNullable<GoogleAccountView["revocation"]>["cause"], string> = {
  refresh_refused: "Google refused to renew Brain's access: it was revoked at Google.",
  record_unreadable:
    "Brain kept a record that Google revoked its access, and can't read that record now.",
};

export function GoogleSettingsSection(p: GoogleSettingsSectionProps) {
  const id = useId();
  const Title = `h${p.headingLevel ?? 2}` as "h2";
  const account = p.state === "ready" ? (p.account ?? null) : null;
  const status = account ? statusOf(account) : null;
  // Restricted offers only the purge: no endpoint check, no children.
  const restricted = Boolean(account?.revocation);
  return (
    <section
      aria-labelledby={`${id}-title`}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 18,
        boxSizing: "border-box",
        width: "100%",
        minWidth: 0,
      }}
      data-google-settings={p.state}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <Icon icon="mail" size={16} color={accent.amber.ink} />
        <Title
          id={`${id}-title`}
          style={{
            margin: 0,
            flex: 1,
            minWidth: 0,
            font: `600 16px/1.3 ${font.body}`,
            color: color.ink,
          }}
        >
          Google
        </Title>
        {status ? (
          <Chip label={status.label} tone={status.tone} variant="soft" mono={false} />
        ) : null}
      </div>

      {p.state === "loading" ? <Placeholder variant="loading" lines={3} /> : null}
      {p.state === "failed" ? (
        <div
          style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8 }}
          data-google-settings-failed=""
        >
          <div role="alert" style={{ alignSelf: "stretch" }}>
            <Callout
              tone="red"
              variant="banner"
              icon="failed"
              text="Couldn't load Google settings. Nothing has changed."
            />
          </div>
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
        </div>
      ) : null}

      {p.state === "ready" ? (
        <>
          <AccountCard account={account} onOpenDisconnect={p.onOpenDisconnect} />
          <Endpoints
            level={((p.headingLevel ?? 2) + 1) as 3 | 4 | 5}
            endpoints={p.endpoints ?? []}
            checking={p.checking === true}
            onCheck={restricted ? undefined : p.onCheckEndpoints}
          />
          {p.disconnect || (restricted ? null : p.children)}
        </>
      ) : null}
    </section>
  );
}

/** No token at all: the one state that means no account is connected. A revocation or any other reason is drawn as itself. */
const notConnected = (account: GoogleAccountView): boolean =>
  !account.revocation && account.state === "unavailable" && account.reason === "token_missing";

function AccountCard({
  account,
  onOpenDisconnect,
}: {
  account: GoogleAccountView | null;
  onOpenDisconnect?: () => void;
}) {
  if (!account || notConnected(account)) {
    return (
      <Surface emphasis="hairline" pad={13}>
        <div
          style={{ display: "flex", flexDirection: "column", gap: 6 }}
          data-google-account-card="none"
        >
          <p style={text}>No Google account is connected.</p>
          <p style={note}>
            Connect one on the host with <Command>brain google connect</Command>, then name it in
            your policy.
          </p>
          {account?.detail ? (
            <p style={note} data-google-account-detail="">
              {account.detail}
            </p>
          ) : null}
        </div>
      </Surface>
    );
  }
  const restricted = account.revocation;
  return (
    <Surface emphasis="hairline" pad={13}>
      <div
        style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}
        data-google-account-card={restricted ? "restricted" : account.state}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <span style={{ ...CAPS, display: "block" }}>Account</span>
          {account.email !== null ? (
            <span
              style={{
                font: `600 13.5px/1.4 ${font.mono}`,
                color: color.ink,
                overflowWrap: "anywhere",
              }}
              data-google-account-email=""
            >
              {account.email}
            </span>
          ) : (
            <span style={text} data-google-account-unknown="">
              Brain can't tell which account this is.
            </span>
          )}
          {account.connectedAt ? (
            <span style={note} data-google-account-connected="">
              Connected <time title={account.connectedAt.full}>{account.connectedAt.short}</time>
            </span>
          ) : null}
        </div>

        {restricted ? (
          <div
            role="note"
            aria-label="Access revoked"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: 12,
              borderRadius: 10,
              border: `1px solid ${accent.red.ink}`,
            }}
            data-google-restricted={restricted.cause}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 7,
                font: `600 12.5px/1.4 ${font.body}`,
                color: accent.red.ink,
              }}
            >
              <Icon icon="policy-restricted" size={14} color={accent.red.ink} />
              <span>
                Google revoked Brain's access
                {restricted.at ? (
                  <>
                    {" "}
                    on <time title={restricted.at.full}>{restricted.at.short}</time>
                  </>
                ) : null}
              </span>
            </div>
            <p style={text} data-google-restricted-cause="">
              {CAUSE_WORDS[restricted.cause]}
            </p>
            <p style={text}>
              No Google call runs for this account. Its data stays on this host until you confirm
              the purge. Reconnecting clears this.
            </p>
            {!restricted.kept ? (
              <p style={note} data-google-restricted-unkept="">
                Brain couldn't save this record, so after a restart it learns it from Google again.
              </p>
            ) : null}
            {onOpenDisconnect ? (
              <div>
                <Button
                  label="Purge and disconnect…"
                  tone="danger"
                  size="sm"
                  block={false}
                  reach
                  onClick={onOpenDisconnect}
                />
              </div>
            ) : null}
          </div>
        ) : account.state === "unavailable" ? (
          <div data-google-unavailable={account.reason ?? ""}>
            <Callout tone="gold" variant="boxed" icon="unverified">
              <span style={{ display: "block" }}>
                {account.detail ?? "Google can't be used on this host right now."}
              </span>
              {account.reason ? (
                <span style={{ ...mono, display: "block", marginTop: 2 }}>{account.reason}</span>
              ) : null}
            </Callout>
          </div>
        ) : null}

        {!restricted && account.scopes ? <Scopes scopes={account.scopes} /> : null}
        {!restricted ? (
          <WriteLine write={account.write} policyWrites={account.policyWrites} />
        ) : null}

        {onOpenDisconnect && !restricted ? (
          <div>
            <Button
              label="Disconnect…"
              tone="quiet"
              size="sm"
              block={false}
              reach
              ariaLabel={`Disconnect ${account.email ?? "Google"}…`}
              onClick={onOpenDisconnect}
            />
          </div>
        ) : null}
      </div>
    </Surface>
  );
}

function scopeStatus(scope: GoogleScopeView): { words: string; color: string; weight: number } {
  if (!scope.granted)
    return scope.needed
      ? { words: "Not granted · your policy needs it", color: accent.red.ink, weight: 600 }
      : { words: "Not granted", color: color.inkMute, weight: 400 };
  return scope.needed
    ? { words: "Granted", color: accent.teal.ink, weight: 600 }
    : { words: "Granted · your policy doesn't use it", color: color.inkMute, weight: 400 };
}

function Scopes({ scopes }: { scopes: readonly GoogleScopeView[] }) {
  const id = useId();
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
      data-google-scopes=""
    >
      <span id={`${id}-title`} style={{ ...CAPS, display: "block" }}>
        Access
      </span>
      <ul
        role="list"
        aria-labelledby={`${id}-title`}
        style={{
          margin: 0,
          padding: 0,
          listStyle: "none",
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {scopes.map((scope) => {
          const words = scopeWords(scope.scope);
          const status = scopeStatus(scope);
          return (
            <li
              key={scope.scope}
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "baseline",
                columnGap: 10,
                rowGap: 1,
                minWidth: 0,
              }}
              data-google-scope={
                scope.granted
                  ? scope.needed
                    ? "granted"
                    : "broader"
                  : scope.needed
                    ? "missing"
                    : "absent"
              }
            >
              <span
                style={{
                  flex: "999 1 160px",
                  minWidth: 0,
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <span
                  style={{
                    font: `500 12.5px/1.4 ${font.body}`,
                    color: color.ink,
                    overflowWrap: "anywhere",
                  }}
                  data-google-scope-name=""
                >
                  {words ?? scope.scope}
                </span>
                {words ? <span style={mono}>{scope.scope}</span> : null}
              </span>
              <span
                style={{
                  flex: "1 1 auto",
                  font: `${status.weight} 11.5px/1.4 ${font.body}`,
                  color: status.color,
                }}
                data-google-scope-status=""
              >
                {status.words}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The grant's write permission, named as the grant holds it: whether a change
 * is allowed is the policy's to say, and the line only says what the grant
 * means for it.
 */
function WriteLine({ write, policyWrites }: { write: boolean | null; policyWrites: boolean }) {
  if (write === null) return null;
  let words: ReactNode;
  let tone: string = color.inkDim;
  if (write) {
    words = policyWrites
      ? "Brain uses it only for the changes your policy allows."
      : "Your policy allows no changes, so Brain doesn't use it.";
  } else if (policyWrites) {
    tone = accent.gold.ink;
    words = (
      <>
        Without write permission, every change your policy allows is refused. Reconnect with{" "}
        <Command>brain google connect --write</Command> to grant it.
      </>
    );
  } else {
    words = "Your policy allows no changes, so nothing is missing.";
  }
  return (
    <p
      style={{ ...text, display: "flex", gap: 7, alignItems: "flex-start", color: tone }}
      data-google-write={write ? "granted" : "read_only"}
    >
      <span aria-hidden="true" style={{ flex: "none", display: "inline-flex", paddingTop: 3 }}>
        <Icon icon={write ? "edit" : "secure"} size={12} color={tone} />
      </span>
      <span style={{ minWidth: 0 }}>
        <span style={{ fontWeight: 600 }}>
          {write ? "Write permission granted. " : "Read only. "}
        </span>
        {words}
      </span>
    </p>
  );
}

const ENDPOINT_WORDS: Record<
  GoogleEndpointView["state"],
  { words: string; tone: "teal" | "red" | "gold" | "neutral" }
> = {
  answering: { words: "Answering", tone: "teal" },
  not_answering: { words: "Not answering", tone: "red" },
  refused: { words: "Refused Brain's request", tone: "gold" },
  unchecked: { words: "Not checked yet", tone: "neutral" },
};

function Endpoints({
  level,
  endpoints,
  checking,
  onCheck,
}: {
  level: 3 | 4 | 5;
  endpoints: readonly GoogleEndpointView[];
  checking: boolean;
  onCheck?: () => void;
}) {
  const id = useId();
  const Heading = `h${level}` as "h3";
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
      data-google-endpoints=""
    >
      <Heading id={`${id}-title`} style={sub}>
        Google's MCP endpoints
      </Heading>
      <p style={note}>
        The Google services Brain calls from this host, and whether each answered its last check.
      </p>
      {endpoints.length === 0 ? (
        <p style={{ ...note, color: color.inkDim }}>
          No endpoint is in use: no Google service is turned on in your policy.
        </p>
      ) : (
        <Surface pad={0}>
          <ul className="bk-google-list" role="list" aria-labelledby={`${id}-title`}>
            {endpoints.map((endpoint, i) => {
              const state = ENDPOINT_WORDS[endpoint.state];
              return (
                <li
                  key={endpoint.url}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    columnGap: 12,
                    rowGap: 4,
                    padding: "11px 13px",
                    borderBottom: i === endpoints.length - 1 ? "none" : `1px solid ${color.line}`,
                    minWidth: 0,
                  }}
                  data-google-endpoint={endpoint.state}
                >
                  <span
                    style={{
                      flex: "999 1 200px",
                      minWidth: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: 1,
                    }}
                  >
                    <span style={{ font: `600 12.5px/1.35 ${font.body}`, color: color.ink }}>
                      {serviceWords(endpoint.service)}
                    </span>
                    <span style={mono}>{endpoint.url}</span>
                  </span>
                  <span
                    style={{
                      flex: "1 1 auto",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      font: `500 11.5px/1.4 ${font.body}`,
                      color: accent[state.tone].ink,
                    }}
                    data-google-endpoint-state=""
                  >
                    <StatusDot tone={state.tone} />
                    <span>
                      {state.words}
                      {endpoint.checkedAt ? (
                        <span style={{ color: color.inkMute, fontWeight: 400 }}>
                          {" · checked "}
                          <time title={endpoint.checkedAt.full}>{endpoint.checkedAt.short}</time>
                        </span>
                      ) : null}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </Surface>
      )}
      {onCheck && endpoints.length > 0 ? (
        <div>
          <Button
            label={checking ? "Checking…" : "Check again"}
            icon="retry"
            tone="ghost"
            size="sm"
            block={false}
            reach
            ariaDisabled={checking}
            onClick={() => {
              if (!checking) onCheck();
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
