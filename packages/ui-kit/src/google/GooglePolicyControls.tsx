import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { edgeFor, focusEdge, focusSibling, useRoving } from "../internal/roving.js";
import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { Callout } from "../primitives/Callout.js";
import { Label } from "../primitives/Label.js";
import { Surface } from "../primitives/Surface.js";
import { accent, color, font } from "../tokens.js";
import {
  CLASS_WORDS,
  GOOGLE_SETTINGS_CLASS_MODES,
  MODE_WORDS,
  operationWords,
  type GoogleEffectClassView,
  type GoogleOperationOverrideView,
  type GooglePolicyEdit,
  type GooglePolicyField,
  type GooglePolicyModeView,
  type GooglePolicyView,
} from "./google-settings.js";
import {
  EXPLAINER,
  HEADING,
  LIST_ROOT,
  RequestScope,
  TARGET_ATTR,
  useFocusAfterRemoval,
  useRequestHold,
} from "./shared.js";

/**
 * The Google policy controls of Settings (#4218; plan §9): the three class
 * modes, the per-operation overrides, `gmail.send_to` and
 * `gmail.hidden_labels`.
 *
 * Settings never writes policy. Every control here only collects one edit and
 * calls `onPropose` with the complete new value of the key it changes
 * (`GooglePolicyEdit`); the container turns it into a proposed
 * `governance.md`, the owner reviews the exact diff, and only an approval
 * writes it. Until the host reports the approved write, every control keeps
 * showing the host's value: choosing a mode does not move the selection, and
 * a removed entry stays on its list.
 *
 * - **Modes** are segmented radio groups with manual activation: the arrows
 *   move focus, and only Enter, Space or a tap proposes, so walking through
 *   the modes never proposes one. A class is only ever offered the modes its
 *   policy allows (`GOOGLE_SETTINGS_CLASS_MODES`), so no control can propose
 *   a read that asks or an irreversible call that is allowed.
 * - **Per operation** is folded behind a toggle that says how many are set.
 *   Each operation offers "Default" (no override) and its class's modes.
 * - **Lists** propose the whole new list. An entry is added from a typed
 *   field, trimmed, and refused in place when it is empty, already listed, or
 *   refused by the container's check (which the container wires to the
 *   policy schema's own parser): the field keeps the text, says why beside
 *   it, takes focus back and proposes nothing. What was typed stays until the host's list
 *   holds it, so a declined proposal loses nothing.
 * - **One proposal at a time.** A gesture calls `onPropose` once and holds
 *   every control until the promise it returned settles, fulfilled or
 *   rejected (`useRequestHold`): meanwhile each control stays focusable and
 *   says it is unavailable, the controls are busy, "Proposing…" shows under
 *   the key, and the controls' one status region announces it
 *   (`RequestScope`). No prop releases it, an equal policy drawn again
 *   included. While `pending` names a key, or `editable` is false, every
 *   control holds too, and the container's `review` is drawn under that key.
 *
 * When an approved removal drops the row that held focus, focus goes to the
 * next entry's Remove, else the previous one, else the list's heading.
 */
export interface GooglePolicyControlsProps {
  policy: GooglePolicyView;
  /** False when nothing can be proposed (an invalid policy file, or not the owner); `readOnlyReason` says why. */
  editable?: boolean;
  readOnlyReason?: string;
  /** The key whose proposal awaits the owner's review. */
  pending?: GooglePolicyField | null;
  /** The container's review of the pending proposal, drawn under its key. */
  review?: ReactNode;
  /** Why `entry` cannot join `gmail.send_to`, or null. The container wires the policy schema's parser. */
  checkSendTo(entry: string, list: readonly string[]): string | null;
  /** Why `id` cannot join `gmail.hidden_labels`, or null. */
  checkHiddenLabel(id: string, list: readonly string[]): string | null;
  /** Proposes one edit. Every control holds until the promise settles: fulfilled once the host has the proposal (it then names it in `pending`) or rejected when it refused it. */
  onPropose(edit: GooglePolicyEdit): Promise<void>;
}

const HEADING_TEXT = "What Brain may do in Gmail";
const EXPLAINER_TEXT =
  "Each change here is proposed as an edit to your policy file. Nothing changes until you approve it.";
const PENDING_TEXT = "Proposed. Nothing changes until you approve it.";
const PROPOSING_TEXT = "Proposing…";

const sub: CSSProperties = { margin: 0, font: `600 12.5px/1.35 ${font.body}`, color: color.ink };
const note: CSSProperties = {
  margin: 0,
  font: `400 11.5px/1.5 ${font.body}`,
  color: color.inkMute,
};
const mono: CSSProperties = {
  font: `500 10.5px/1.4 ${font.mono}`,
  color: color.inkMute,
  overflowWrap: "anywhere",
};
const block: CSSProperties = { display: "flex", flexDirection: "column", gap: 8, minWidth: 0 };

export function GooglePolicyControls(p: GooglePolicyControlsProps) {
  const editable = p.editable !== false;
  const request = useRequestHold<GooglePolicyField>();
  const held = !editable || Boolean(p.pending) || request.held !== null;
  const propose = (field: GooglePolicyField, edit: GooglePolicyEdit) =>
    request.hold(field, () => p.onPropose(edit));
  const pendingNote = (field: GooglePolicyField) =>
    p.pending === field ? (
      <div
        style={{ display: "flex", flexDirection: "column", gap: 8 }}
        data-google-policy-pending={field}
      >
        <p role="status" style={{ ...note, color: accent.amber.ink, fontWeight: 600 }}>
          {PENDING_TEXT}
        </p>
        {p.review}
      </div>
    ) : request.held === field ? (
      // Drawn here for the eye; the controls' status region says it once.
      <p
        aria-hidden="true"
        style={{ ...note, color: accent.amber.ink, fontWeight: 600 }}
        data-google-policy-proposing={field}
      >
        {PROPOSING_TEXT}
      </p>
    ) : null;

  return (
    <div style={{ ...LIST_ROOT, gap: 14 }} data-google-policy="">
      <RequestScope running={request.held !== null ? PROPOSING_TEXT : null} gap={14}>
        <div role="heading" aria-level={3} tabIndex={-1} style={HEADING}>
          <Label text={HEADING_TEXT} icon="policy" />
        </div>
        <p style={EXPLAINER}>{EXPLAINER_TEXT}</p>
        {!editable ? (
          <div data-google-policy-readonly="">
            <Callout
              tone="gold"
              variant="boxed"
              icon="policy"
              text={p.readOnlyReason ?? "The policy can't be changed from here right now."}
            />
          </div>
        ) : null}

        <div style={block} data-google-policy-modes="">
          {(["read", "reversible", "irreversible"] as const).map((effect) => (
            <ClassMode
              key={effect}
              effect={effect}
              value={p.policy.modes[effect]}
              held={held}
              onChoose={(mode) =>
                propose("modes", {
                  modes: { ...p.policy.modes, [effect]: mode } as GooglePolicyView["modes"],
                })
              }
            />
          ))}
          {pendingNote("modes")}
        </div>

        <Operations
          operations={p.policy.operations}
          modes={p.policy.modes}
          held={held}
          onChoose={(id, mode) =>
            propose("operations", { operations: nextOverrides(p.policy.operations, id, mode) })
          }
          pending={pendingNote("operations")}
        />

        <EntryList
          field="send_to"
          title="Who Brain may send to"
          text="Brain sends only to addresses this list covers, and every send still asks. self is your own address; *@example.com is anyone at that domain."
          empty="Nobody yet, so Brain can't send mail."
          inputLabel="Recipient to add"
          addName="Add recipient"
          removeLabel="Remove"
          placeholder="self, *@example.com or an address"
          emptyRefusal="Type self, *@domain or one address."
          list={p.policy.sendTo}
          held={held}
          check={p.checkSendTo}
          onPropose={(list) => propose("send_to", { send_to: list })}
          pending={pendingNote("send_to")}
        />

        <EntryList
          field="hidden_labels"
          title="Hidden labels"
          text="No Google tool sees or touches mail with these labels. Use the label's id, not its name: brain google gmail labels lists them."
          empty="No label is hidden."
          inputLabel="Label id to hide"
          addName="Hide label"
          removeLabel="Unhide"
          placeholder="Label_12"
          emptyRefusal="Type a label id, such as Label_12."
          list={p.policy.hiddenLabels}
          held={held}
          check={p.checkHiddenLabel}
          onPropose={(list) => propose("hidden_labels", { hidden_labels: list })}
          pending={pendingNote("hidden_labels")}
        />
      </RequestScope>
    </div>
  );
}

/** The complete override map after one operation's choice; "default" removes its override. */
function nextOverrides(
  operations: readonly GoogleOperationOverrideView[],
  id: string,
  mode: GooglePolicyModeView | "default",
): Record<string, GooglePolicyModeView> {
  const out: Record<string, GooglePolicyModeView> = {};
  for (const operation of operations) {
    const value = operation.id === id ? (mode === "default" ? null : mode) : operation.override;
    if (value !== null) out[operation.id] = value;
  }
  return out;
}

/* ── Modes ──────────────────────────────────────────────────────────────── */

function ClassMode({
  effect,
  value,
  held,
  onChoose,
}: {
  effect: GoogleEffectClassView;
  value: GooglePolicyModeView;
  held: boolean;
  onChoose(mode: GooglePolicyModeView): void;
}) {
  const id = useId();
  const words = CLASS_WORDS[effect];
  return (
    <div className="bk-google-setting" data-google-class={effect}>
      <div className="bk-google-setting-text">
        <span id={`${id}-title`} style={{ ...sub, display: "block" }}>
          {words.title}
        </span>
        <span id={`${id}-text`} style={{ ...note, display: "block" }}>
          {words.text}
        </span>
      </div>
      <ModeGroup
        labelledBy={`${id}-title`}
        describedBy={`${id}-text`}
        options={GOOGLE_SETTINGS_CLASS_MODES[effect].map((mode) => ({
          value: mode,
          label: MODE_WORDS[mode],
        }))}
        value={value}
        held={held}
        onChoose={(mode) => onChoose(mode as GooglePolicyModeView)}
      />
    </div>
  );
}

/**
 * The per-operation overrides, folded by default behind a 44px toggle that
 * says how many are set. Unfolded, every catalog operation is a row.
 */
function Operations({
  operations,
  modes,
  held,
  onChoose,
  pending,
}: {
  operations: readonly GoogleOperationOverrideView[];
  modes: GooglePolicyView["modes"];
  held: boolean;
  onChoose(id: string, mode: GooglePolicyModeView | "default"): void;
  pending: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const set = operations.filter((operation) => operation.override !== null).length;
  return (
    <div style={{ ...block, gap: 6 }} data-google-policy-operations="">
      <button
        type="button"
        className="bk-row"
        aria-label={`Per operation, ${set === 0 ? "none set" : `${set} set`}`}
        aria-expanded={open}
        aria-controls={open ? `${id}-body` : undefined}
        onClick={() => setOpen(!open)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          width: "100%",
          minHeight: 44,
          margin: 0,
          padding: "0 10px",
          border: `1px solid ${color.line}`,
          borderRadius: 10,
          background: "transparent",
          textAlign: "start",
          cursor: "pointer",
          ...({ "--hv-bg": color.raised } as CSSProperties),
        }}
        data-google-operations-toggle=""
      >
        <span style={{ ...sub, flex: 1, minWidth: 0 }}>Per operation</span>
        <span style={{ ...note, flex: "none" }} data-google-operations-count="">
          {set === 0 ? "none set" : `${set} set`}
        </span>
        <span
          aria-hidden="true"
          style={{
            flex: "none",
            display: "inline-flex",
            transform: open ? "rotate(90deg)" : undefined,
          }}
        >
          <Icon icon="next" size={12} color={color.inkMute} />
        </span>
      </button>
      {open ? (
        <div id={`${id}-body`} style={{ ...block, gap: 0 }}>
          <p style={{ ...note, paddingBottom: 6 }}>
            Set one operation apart from its class. A call that turns out to be a bigger change than
            its operation follows the stricter mode.
          </p>
          {operations.map((operation, i) => (
            <OperationRow
              key={operation.id}
              operation={operation}
              classMode={modes[operation.base]}
              first={i === 0}
              held={held}
              onChoose={(mode) => onChoose(operation.id, mode)}
            />
          ))}
        </div>
      ) : null}
      {pending}
    </div>
  );
}

function OperationRow({
  operation,
  classMode,
  first,
  held,
  onChoose,
}: {
  operation: GoogleOperationOverrideView;
  classMode: GooglePolicyModeView;
  first: boolean;
  held: boolean;
  onChoose(mode: GooglePolicyModeView | "default"): void;
}) {
  const id = useId();
  const words = operationWords(operation.id);
  const now =
    operation.override === null
      ? `${MODE_WORDS[classMode]}, from its class`
      : `${MODE_WORDS[operation.override]}, set here`;
  const options = [
    { value: "default", label: "Default", name: `Default: ${MODE_WORDS[classMode]}, as its class` },
    ...GOOGLE_SETTINGS_CLASS_MODES[operation.base].map((mode) => ({
      value: mode,
      label: MODE_WORDS[mode],
    })),
  ];
  return (
    <div
      className="bk-google-setting"
      style={{ paddingBlock: 10, borderTop: first ? "none" : `1px solid ${color.line}` }}
      data-google-operation={operation.id}
    >
      <div className="bk-google-setting-text">
        <span
          id={`${id}-title`}
          style={{ ...sub, display: "block", overflowWrap: "anywhere" }}
          data-google-operation-name=""
        >
          {words}
        </span>
        <span style={{ ...mono, display: "block" }}>{operation.id}</span>
        <span id={`${id}-now`} style={{ ...note, display: "block" }} data-google-operation-now="">
          Now: {now}
        </span>
      </div>
      <ModeGroup
        labelledBy={`${id}-title`}
        describedBy={`${id}-now`}
        options={options}
        value={operation.override ?? "default"}
        held={held}
        onChoose={(mode) => onChoose(mode as GooglePolicyModeView | "default")}
      />
    </div>
  );
}

const RADIO = '[role="radio"]';
const GROUP = '[role="radiogroup"]';

/**
 * A segmented radio group with manual activation: one tab stop, the arrows,
 * Home and End move focus only, and Enter, Space or a tap on another segment
 * proposes it. The checked segment is the host's value; choosing never moves
 * it. Held, every segment stays focusable and says it is unavailable.
 */
function ModeGroup({
  labelledBy,
  describedBy,
  options,
  value,
  held,
  onChoose,
}: {
  labelledBy: string;
  describedBy: string;
  options: { value: string; label: string; name?: string }[];
  value: string;
  held: boolean;
  onChoose(value: string): void;
}) {
  const selected = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const roving = useRoving(
    options.map(() => true),
    selected,
  );
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const delta =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (delta !== 0) {
      event.preventDefault();
      focusSibling(event.currentTarget, delta, RADIO, GROUP);
      return;
    }
    const edge = edgeFor(event.key);
    if (edge) {
      event.preventDefault();
      focusEdge(event.currentTarget, edge, RADIO, GROUP);
    }
  }
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-disabled={held || undefined}
      className="bk-google-modes"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      data-google-modes=""
    >
      {options.map((option, i) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={option.name}
            aria-disabled={held || undefined}
            tabIndex={roving.tabIndexFor(i)}
            className="bk-google-mode"
            data-checked={checked || undefined}
            data-mode={option.value}
            onFocus={() => roving.onItemFocus(i)}
            onKeyDown={onKeyDown}
            onClick={() => {
              if (!held && !checked) onChoose(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/* ── Lists ──────────────────────────────────────────────────────────────── */

interface EntryListProps {
  field: "send_to" | "hidden_labels";
  title: string;
  text: string;
  empty: string;
  /** The field's accessible name. */
  inputLabel: string;
  /** The Add button's accessible name. */
  addName: string;
  /** Each row's control: Remove, or Unhide. */
  removeLabel: string;
  placeholder: string;
  emptyRefusal: string;
  list: readonly string[];
  held: boolean;
  check(entry: string, list: readonly string[]): string | null;
  /** Proposes the whole new list; false when a request held it. */
  onPropose(list: string[]): boolean;
  pending: ReactNode;
}

function EntryList(p: EntryListProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLSpanElement>(null);
  // The field is uncontrolled: what the owner typed is read when they add it,
  // and nothing re-renders per keystroke.
  const input = useRef<HTMLInputElement>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  /** The entry this field last proposed, until the host's list holds it. */
  const proposed = useRef<string | null>(null);
  const focus = useFocusAfterRemoval(p.list, root, heading);
  // The host's list now holds what this field proposed: the owner approved
  // it, so the field empties, unless the owner has typed something else since.
  useLayoutEffect(() => {
    const entry = proposed.current;
    if (entry === null || !p.list.includes(entry)) return;
    if (input.current && input.current.value.trim() === entry) input.current.value = "";
    proposed.current = null;
  }, [p.list]);

  function add() {
    if (p.held) return;
    const entry = (input.current?.value ?? "").trim();
    const why =
      entry === ""
        ? p.emptyRefusal
        : p.list.includes(entry)
          ? "Already on the list."
          : p.check(entry, p.list);
    setRefusal(why);
    if (why !== null) {
      // Back to the field, so the owner can fix what was refused.
      input.current?.focus();
      return;
    }
    if (p.onPropose([...p.list, entry])) proposed.current = entry;
  }

  return (
    <div
      ref={root}
      style={block}
      data-google-entries={p.field}
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      <span
        ref={heading}
        id={`${id}-title`}
        tabIndex={-1}
        style={{ ...sub, display: "block", outline: "none" }}
      >
        {p.title}
      </span>
      <p id={`${id}-text`} style={note}>
        {p.text}
      </p>
      {p.list.length === 0 ? (
        <p style={{ ...note, color: color.inkDim }} data-google-entries-empty="">
          {p.empty}
        </p>
      ) : (
        <Surface pad={0}>
          <ul className="bk-google-list" role="list" aria-labelledby={`${id}-title`}>
            {p.list.map((entry, i) => (
              <li
                key={entry}
                {...{ [TARGET_ATTR]: entry }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "8px 8px 8px 13px",
                  borderBottom: i === p.list.length - 1 ? "none" : `1px solid ${color.line}`,
                }}
                data-google-entry=""
              >
                <bdi
                  style={{
                    flex: 1,
                    minWidth: 0,
                    font: `500 12px/1.4 ${font.mono}`,
                    color: color.ink,
                    overflowWrap: "anywhere",
                  }}
                  data-google-title=""
                >
                  {entry}
                </bdi>
                <Button
                  label={p.removeLabel}
                  tone="quiet"
                  size="sm"
                  block={false}
                  reach
                  ariaLabel={`${p.removeLabel} ${entry}`}
                  ariaDisabled={p.held}
                  onClick={() => {
                    if (!p.held) p.onPropose(p.list.filter((other) => other !== entry));
                  }}
                />
              </li>
            ))}
          </ul>
        </Surface>
      )}
      <div
        style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, minWidth: 0 }}
      >
        <div
          className="bk-field"
          style={{
            flex: "1 1 180px",
            minWidth: 0,
            display: "flex",
            background: "transparent",
            border: `1px solid ${refusal ? accent.red.ink : color.edge}`,
            borderRadius: 9,
          }}
        >
          <input
            className="bk-google-input"
            type="text"
            aria-label={p.inputLabel}
            aria-describedby={refusal ? `${id}-refusal` : `${id}-text`}
            aria-invalid={refusal ? true : undefined}
            placeholder={p.placeholder}
            autoComplete="off"
            spellCheck={false}
            ref={input}
            defaultValue=""
            onChange={() => {
              if (refusal !== null) setRefusal(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              add();
            }}
          />
        </div>
        <Button
          label="Add"
          tone="ghost"
          size="sm"
          block={false}
          reach
          ariaLabel={p.addName}
          ariaDisabled={p.held}
          onClick={add}
        />
      </div>
      <p
        id={`${id}-refusal`}
        role="alert"
        style={{
          ...note,
          color: accent.red.ink,
          fontWeight: 600,
          display: refusal ? undefined : "none",
        }}
        data-google-refusal=""
      >
        {refusal ?? ""}
      </p>
      {p.pending}
    </div>
  );
}
