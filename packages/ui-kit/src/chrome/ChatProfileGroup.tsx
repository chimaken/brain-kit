import { useId } from "react";
import type { CSSProperties } from "react";
import { Disclosure } from "../blocks/Disclosure.js";
import { accent, color, font } from "../tokens.js";

/** Host-confirmed facts for one chat. Selection changes the next turn only. */
export interface ChatProfileFacts {
  profile: "governed" | "strict" | null;
  disabledReason?: string;
  saving?: boolean;
  error?: string;
  running?: boolean;
  /** Already resolved by the enforcing host; absent facts remain unknown. */
  limits: readonly { name: string; value: string; onHit?: string }[] | null;
  onProfile?: (profile: "governed" | "strict") => void;
}

export interface ChatProfileGroupProps {
  chat: ChatProfileFacts;
}

const row: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  minHeight: 44,
  padding: "0 8px",
  cursor: "pointer",
  font: `400 12px/1.5 ${font.body}`,
  color: color.ink,
};
const group: CSSProperties = { margin: 0, padding: 0, border: 0, minWidth: 0 };
const heading: CSSProperties = {
  padding: "10px 8px 4px",
  font: `500 11px/1.5 ${font.mono}`,
  color: color.inkDim,
};

/**
 * The chat's profile (Governed or Strict, from the next turn) and its limits.
 *
 * `ModelPicker` draws it under `chat`, and the chat policy panel draws it as
 * its "This chat" slot (D59 P5). It is one radio group with roving tab stops:
 * only the checked radio is a tab stop, the arrows move the selection, and a
 * save in flight holds the selection where it is. The picker's own focus and
 * Tab handling find its radios by `input[data-profile]`.
 */
export function ChatProfileGroup({ chat }: ChatProfileGroupProps) {
  const profileName = useId();
  const profileDescription = useId();
  return (
    <section aria-label="This chat" style={{ borderTop: `1px solid ${color.edge}`, marginTop: 8 }}>
      <fieldset
        style={group}
        aria-describedby={profileDescription}
        aria-busy={chat.saving || undefined}
      >
        <legend style={heading}>This chat · from the next turn</legend>
        {(["governed", "strict"] as const).map((profile) => {
          const disabled = Boolean(chat.disabledReason || !chat.onProfile || chat.profile === null);
          const description =
            profile === "governed"
              ? "Edits the brain directly within its policy."
              : "Read-only brain; edits go through server tools.";
          return (
            <label
              key={profile}
              style={{
                ...row,
                alignItems: "flex-start",
                padding: "8px",
                cursor: disabled ? "default" : "pointer",
              }}
            >
              <input
                data-profile=""
                type="radio"
                name={profileName}
                value={profile}
                checked={chat.profile === profile}
                disabled={disabled}
                aria-disabled={chat.saving || undefined}
                aria-describedby={`${profileName}-${profile}`}
                tabIndex={chat.profile === profile ? 0 : -1}
                style={{ accentColor: accent.amber.fill, flex: "none", marginTop: 3 }}
                onChange={() => {
                  if (!chat.saving && !disabled) chat.onProfile?.(profile);
                }}
                onKeyDown={(event) => {
                  if (
                    chat.saving &&
                    ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(event.key)
                  )
                    event.preventDefault();
                }}
              />
              <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                <span style={{ display: "block" }}>
                  {profile === "governed" ? "Governed" : "Strict"}
                </span>
                <span
                  id={`${profileName}-${profile}`}
                  style={{ display: "block", color: color.inkDim }}
                >
                  {description}
                </span>
              </span>
            </label>
          );
        })}
        <p
          id={profileDescription}
          style={{
            margin: "4px 8px",
            font: `400 11px/1.55 ${font.body}`,
            color: color.inkDim,
            overflowWrap: "anywhere",
          }}
        >
          {chat.disabledReason ??
            (chat.profile === null
              ? "Profile facts are unknown."
              : chat.running
                ? "This turn keeps its profile. The change applies to the next one."
                : "Applies from the next turn.")}
        </p>
        <p
          role="status"
          style={{ margin: "4px 8px", font: `400 11px/1.55 ${font.body}`, color: color.inkDim }}
        >
          {chat.saving ? "Saving profile…" : ""}
        </p>
        {chat.error ? (
          <p
            role="alert"
            style={{
              margin: "4px 8px",
              font: `400 11px/1.55 ${font.body}`,
              color: color.ink,
              overflowWrap: "anywhere",
            }}
          >
            {chat.error}
          </p>
        ) : null}
      </fieldset>
      <div
        className="bk-model-chat-limits"
        style={{ padding: "0 8px 4px", font: `400 11px/1.55 ${font.body}`, color: color.inkDim }}
      >
        <Disclosure label="Limits for this chat">
          {chat.limits?.length ? (
            <dl style={{ margin: 0 }}>
              {chat.limits.map((limit) => (
                <div key={limit.name} style={{ marginBottom: 8, overflowWrap: "anywhere" }}>
                  <dt style={{ color: color.ink }}>{limit.name}</dt>
                  <dd style={{ margin: 0 }}>
                    {limit.value}
                    {limit.onHit ? ` · ${limit.onHit}` : ""}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p style={{ margin: 0 }}>Limits are unknown until the host reports them.</p>
          )}
        </Disclosure>
      </div>
    </section>
  );
}
