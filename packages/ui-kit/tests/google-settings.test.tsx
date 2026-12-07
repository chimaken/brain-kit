/**
 * Settings › Google (#4218) as a live tree: each control's exact callback
 * payload (the proposed policy edit, the disconnect `{ reviewed, keep }`, the
 * withdrawn id, the voice confirmation), that nothing reaches a write
 * callback without its confirmation step, that held and read-only controls
 * propose nothing, and where focus goes after each action. What only a
 * browser can answer (both widths, both themes, real targets, the a11y gate)
 * is the stories' in `stories/google/`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import * as fx from "../fixtures/google-settings.js";
import { GoogleApprovalList } from "../src/google/GoogleApprovalList.js";
import { GoogleDisconnectFlow, type GoogleDisconnectFlowProps } from "../src/google/GoogleDisconnectFlow.js";
import { GooglePolicyControls, type GooglePolicyControlsProps } from "../src/google/GooglePolicyControls.js";
import { GoogleSettingsSection } from "../src/google/GoogleSettingsSection.js";
import { GoogleTrainingConfirmations, type GoogleTrainingConfirmationsProps } from "../src/google/GoogleTrainingConfirmations.js";
import type { GooglePolicyEdit } from "../src/google/google-settings.js";

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root | undefined;
let host: HTMLDivElement;
beforeAll(() => {
  win = new Window();
  for (const [key, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  win.document.body.innerHTML = "";
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function render(element: ReactElement) {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(element));
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string, scope: ParentNode = document) => {
  const found = scope.querySelector<T>(selector);
  if (!found) throw new Error(`nothing matches ${selector}`);
  return found;
};
const $$ = <T extends HTMLElement = HTMLElement>(selector: string, scope: ParentNode = document) => [...scope.querySelectorAll<T>(selector)];
/** The control whose accessible name is `name`: its aria-label, else its text. */
function named(name: string, scope: ParentNode = document): HTMLElement {
  const found = $$("button, [role='button'], [role='radio'], [role='switch'], input", scope).find(
    (el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name,
  );
  if (!found) throw new Error(`no control named ${name}`);
  return found;
}
async function click(el: HTMLElement) {
  await act(async () => el.click());
}
async function key(el: HTMLElement, key: string) {
  await act(async () => {
    el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event);
  });
}
/**
 * What the owner typed. The entry field is uncontrolled and read when an
 * entry is added, so setting its value is typing as far as the component
 * reads it. (React's change events never fire here: react-dom loads before
 * the test installs a DOM, so it takes its no-DOM input path.)
 */
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    input.value = value;
  });
}
const calls = (fn: unknown) => (fn as ReturnType<typeof mock>).mock.calls;
/**
 * An element as a failure prints it, never the whole DOM: its place in the
 * document (so two alike are never equal), its tag, its name and its row.
 */
function who(el: Element | null | undefined): string {
  if (!el) return String(el);
  const at = el.isConnected ? `#${[...el.ownerDocument.querySelectorAll("*")].indexOf(el)}` : "(detached)";
  const row = el.closest("[data-google-target]")?.getAttribute("data-google-target");
  return `${at} <${el.tagName.toLowerCase()}> ${el.getAttribute("aria-label") ?? el.textContent?.trim() ?? ""}${row ? ` in ${row}` : ""}`;
}
/** The kit's stylesheet without its comments, for the rules a control's size rests on. */
const css = readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** The declarations of the one rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) throw new Error(`no rule for ${selector}`);
  return css.slice(at, css.indexOf("}", at));
}

/* ── Policy controls ────────────────────────────────────────────────────── */

function policyProps(over: Partial<GooglePolicyControlsProps> = {}): GooglePolicyControlsProps {
  return { policy: fx.policy(), checkSendTo: fx.checkSendTo, checkHiddenLabel: fx.checkHiddenLabel, onPropose: mock(() => {}), ...over };
}
const group = (effect: string) => $(`[data-google-class="${effect}"] [role="radiogroup"]`);
const radios = (scope: HTMLElement) => $$<HTMLButtonElement>("[role='radio']", scope);
const proposed = (p: GooglePolicyControlsProps) => calls(p.onPropose).map((call) => call[0] as GooglePolicyEdit);

async function openOperations() {
  await click($("[data-google-operations-toggle]"));
}

/**
 * The host answers the last proposal: it marks it pending, as a container
 * does the moment it sends it, and then the owner settles the review. Only
 * an answer lets the next gesture propose.
 */
async function hostAnswers(p: GooglePolicyControlsProps, field: GooglePolicyControlsProps["pending"] = "modes") {
  await render(<GooglePolicyControls {...p} pending={field} />);
  await render(<GooglePolicyControls {...p} pending={null} />);
}

describe("GooglePolicyControls: modes", () => {
  test("each class offers only the modes its policy allows", async () => {
    await render(<GooglePolicyControls {...policyProps()} />);
    const words = (effect: string) => radios(group(effect)).map((radio) => radio.textContent);
    expect(words("read"), "POLICY_CLASS_CHOICES read").toEqual(["Deny", "Allow"]);
    expect(words("reversible"), "POLICY_CLASS_CHOICES reversible").toEqual(["Deny", "Ask", "Allow"]);
    expect(words("irreversible"), "POLICY_CLASS_CHOICES irreversible").toEqual(["Deny", "Ask"]);
  });

  test("choosing a mode proposes the complete modes object and leaves the host's value checked", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    expect(proposed(p), "POLICY_MODES_EDIT").toEqual([{ modes: { read: "allow", reversible: "allow", irreversible: "ask" } }]);
    expect(radios(group("reversible")).map((radio) => radio.getAttribute("aria-checked")), "POLICY_HOST_VALUE_STAYS").toEqual(["false", "true", "false"]);
    await hostAnswers(p);
    await click(named("Deny", group("irreversible")));
    expect(proposed(p)[1]).toEqual({ modes: { read: "allow", reversible: "ask", irreversible: "deny" } });
  });

  test("one gesture, one proposal: a second press before the host answers proposes nothing, whatever it renders meanwhile", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    await click(named("Allow", group("reversible")));
    expect(calls(p.onPropose), "POLICY_LATCH_DOUBLE_MODE").toHaveLength(1);
    // The host draws the same props again before it answers: still one.
    await render(<GooglePolicyControls {...p} />);
    await click(named("Deny", group("irreversible")));
    expect(calls(p.onPropose), "POLICY_LATCH_HOLDS_ACROSS_RENDERS").toHaveLength(1);
    await hostAnswers(p);
    await click(named("Deny", group("irreversible")));
    expect(proposed(p), "POLICY_LATCH_RESETS_ON_ANSWER").toEqual([
      { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
      { modes: { read: "allow", reversible: "ask", irreversible: "deny" } },
    ]);
  });

  test("a changed policy is an answer too: the next gesture proposes from it", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    await render(<GooglePolicyControls {...p} policy={{ ...fx.policy(), modes: { read: "allow", reversible: "allow", irreversible: "ask" } }} />);
    await click(named("Deny", group("irreversible")));
    expect(proposed(p)[1], "POLICY_LATCH_RESETS_ON_NEW_POLICY").toEqual({ modes: { read: "allow", reversible: "allow", irreversible: "deny" } });
  });

  test("the checked mode proposes nothing; the arrows move focus and propose nothing", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const [deny, ask, allow] = radios(group("reversible")) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
    await click(ask);
    expect(calls(p.onPropose), "POLICY_CHECKED_IS_INERT").toHaveLength(0);
    expect([deny.tabIndex, ask.tabIndex, allow.tabIndex], "one tab stop, on the checked mode").toEqual([-1, 0, -1]);
    await act(async () => ask.focus());
    await key(ask, "ArrowRight");
    expect(who(document.activeElement), "→ moves focus").toBe(who(allow));
    await key(allow, "ArrowRight");
    expect(who(document.activeElement), "→ wraps").toBe(who(deny));
    await key(deny, "End");
    expect(who(document.activeElement)).toBe(who(allow));
    expect(calls(p.onPropose), "POLICY_ARROWS_DONT_PROPOSE").toHaveLength(0);
  });
});

describe("GooglePolicyControls: per operation", () => {
  test("an override proposes the complete map; Default removes the operation's override", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await openOperations();
    const row = (id: string) => $(`[data-google-operation="${id}"]`);
    expect(radios(row("gmail.draft.send")).map((radio) => radio.textContent), "an irreversible operation is never offered Allow").toEqual(["Default", "Deny", "Ask"]);
    expect(radios(row("gmail.search")).map((radio) => radio.textContent), "a read is never offered Ask").toEqual(["Default", "Deny", "Allow"]);
    expect($("[data-google-operation-now]", row("gmail.modify")).textContent).toBe("Now: Allow, set here");
    expect($("[data-google-operation-now]", row("gmail.draft.save")).textContent).toBe("Now: Ask, from its class");
    await click(named("Allow", row("gmail.draft.save")));
    await hostAnswers(p, "operations");
    await click(named("Default: Ask, as its class", row("gmail.trash")));
    expect(proposed(p), "POLICY_OPERATIONS_EDIT").toEqual([
      { operations: { "gmail.modify": "allow", "gmail.trash": "deny", "gmail.draft.save": "allow" } },
      { operations: { "gmail.modify": "allow" } },
    ]);
  });
});

const field = (list: string) => $<HTMLInputElement>(`[data-google-entries="${list}"] input`);
const refusal = (list: string) => $(`[data-google-entries="${list}"] [data-google-refusal]`);

describe("GooglePolicyControls: lists", () => {

  test("adding a recipient proposes the whole new list, trimmed", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "  telemachus@example.com ");
    await click(named("Add recipient"));
    expect(proposed(p), "POLICY_SEND_TO_ADD").toEqual([{ send_to: ["self", "*@ithaca.example", "penelope@example.com", "telemachus@example.com"] }]);
  });

  // Enter in the field is the story's (`GooglePolicyControls.stories.tsx`,
  // AddByEnter): react-dom here never sees a text input's keydown.
  test("hiding a label proposes the whole new list", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("hidden_labels"), "Label_40");
    await click(named("Hide label"));
    expect(proposed(p), "POLICY_HIDDEN_LABELS_ADD").toEqual([{ hidden_labels: ["Label_7", "Label_31", "Label_40"] }]);
  });

  test("invalid, duplicate and empty input is refused in place: the text stays, the field says why, nothing is proposed", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const input = field("send_to");
    for (const [text, why] of [
      ["Telemachus <telemachus@example.com>", "Use self, *@domain for exactly one domain, or one plain address."],
      ["penelope@example.com", "Already on the list."],
      ["   ", "Type self, *@domain or one address."],
    ] as const) {
      await type(input, text);
      await click(named("Add recipient"));
      expect(calls(p.onPropose), "POLICY_INVALID_PROPOSES_NOTHING").toHaveLength(0);
      expect(refusal("send_to").textContent, `POLICY_REFUSED_IN_PLACE ${text}`).toBe(why);
      expect(refusal("send_to").getAttribute("role")).toBe("alert");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")).toBe(refusal("send_to").id);
      expect(input.value, "the typed text stays").toBe(text);
      expect(who(document.activeElement), "POLICY_REFUSAL_FOCUS").toBe(who(input));
    }
    await type(field("hidden_labels"), "Suitors");
    await click(named("Hide label"));
    expect(refusal("hidden_labels").textContent).toBe("Use a Gmail label id (INBOX, Label_123, …), never a label name.");
    expect(calls(p.onPropose), "POLICY_INVALID_PROPOSES_NOTHING").toHaveLength(0);
  });

  test("the container's check sees the entry and the host's list", async () => {
    const check = mock((_entry: string, _list: readonly string[]) => "No more room." as string | null);
    const p = policyProps({ checkSendTo: check });
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    expect(calls(check)[0], "POLICY_CHECK_ARGS").toEqual(["telemachus@example.com", ["self", "*@ithaca.example", "penelope@example.com"]]);
    expect(refusal("send_to").textContent).toBe("No more room.");
    expect(calls(p.onPropose), "POLICY_CHECK_REFUSAL_PROPOSES_NOTHING").toHaveLength(0);
  });

  test("Remove and Unhide propose the list without the entry", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Remove *@ithaca.example"));
    await hostAnswers(p, "send_to");
    await click(named("Unhide Label_7"));
    expect(proposed(p), "POLICY_LIST_REMOVE").toEqual([{ send_to: ["self", "penelope@example.com"] }, { hidden_labels: ["Label_31"] }]);
  });

  test("Add and Remove pressed twice before the host answers propose once", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    await click(named("Add recipient"));
    expect(calls(p.onPropose), "POLICY_LATCH_DOUBLE_ADD").toHaveLength(1);
    const q = policyProps();
    await render(<GooglePolicyControls key="remount" {...q} />);
    await click(named("Remove self"));
    await click(named("Remove self"));
    expect(proposed(q), "POLICY_LATCH_DOUBLE_REMOVE").toEqual([{ send_to: ["*@ithaca.example", "penelope@example.com"] }]);
  });

  test("the entry field is the kit's 44px input", () => {
    expect(rule(".bk-google-input"), "POLICY_INPUT_REACHES_44").toContain("min-height: 44px;");
  });

  test("what was typed stays while proposed and empties once the host's list holds it, unless the owner typed something else", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    await render(<GooglePolicyControls {...p} pending="send_to" />);
    expect(field("send_to").value, "kept while the owner reviews").toBe("telemachus@example.com");
    await render(<GooglePolicyControls {...p} pending={null} policy={{ ...fx.policy(), sendTo: [...fx.policy().sendTo, "telemachus@example.com"] }} />);
    expect(field("send_to").value, "POLICY_DRAFT_CLEARS_ON_APPROVAL").toBe("");
    // The owner typed something else while the proposal waited: the approval leaves it.
    await type(field("send_to"), "argos@example.com");
    await click(named("Add recipient"));
    await type(field("send_to"), "eumaeus@example.com");
    await render(<GooglePolicyControls {...p} policy={{ ...fx.policy(), sendTo: [...fx.policy().sendTo, "telemachus@example.com", "argos@example.com"] }} />);
    expect(field("send_to").value, "POLICY_NEW_TEXT_STAYS").toBe("eumaeus@example.com");
  });

  test("an approved removal hands focus to the next entry's Remove, else the heading", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const remove = named("Remove *@ithaca.example");
    await act(async () => remove.focus());
    await render(<GooglePolicyControls {...p} policy={{ ...fx.policy(), sendTo: ["self", "penelope@example.com"] }} />);
    expect(who(document.activeElement), "POLICY_FOCUS_NEXT_ENTRY").toBe(who(named("Remove penelope@example.com")));
    // The last entry goes: focus has nowhere left in the list but its heading.
    await act(async () => named("Unhide Label_31").focus());
    await render(<GooglePolicyControls {...p} policy={{ ...fx.policy(), sendTo: ["self", "penelope@example.com"], hiddenLabels: ["Label_7"] }} />);
    expect(who(document.activeElement), "POLICY_FOCUS_PREVIOUS_ENTRY").toBe(who(named("Unhide Label_7")));
    await render(<GooglePolicyControls {...p} policy={{ ...fx.policy(), sendTo: ["self", "penelope@example.com"], hiddenLabels: [] }} />);
    expect(document.activeElement?.textContent, "POLICY_FOCUS_HEADING_WHEN_EMPTY").toBe("Hidden labels");
    expect(who(document.activeElement), "the list's own heading").toBe(who($("[data-google-entries='hidden_labels'] > span[tabindex='-1']")));
  });
});

describe("GooglePolicyControls: one proposal at a time", () => {
  test("while a proposal is pending, no control proposes, and the review is drawn under its key", async () => {
    const p = policyProps({ pending: "modes", review: <div data-test-review="">the exact diff</div> });
    await render(<GooglePolicyControls {...p} />);
    expect($("[data-google-policy-pending='modes'] [data-test-review]").textContent, "POLICY_REVIEW_UNDER_KEY").toBe("the exact diff");
    expect($("[data-google-policy-pending='modes'] [role='status']").textContent).toBe("Proposed. Nothing changes until you approve it.");
    await click(named("Allow", group("reversible")));
    await click(named("Remove self"));
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    await openOperations();
    await click(named("Allow", $("[data-google-operation='gmail.draft.save']")));
    expect(calls(p.onPropose), "POLICY_HELD_WHILE_PENDING").toHaveLength(0);
    expect(radios(group("reversible")).every((radio) => radio.getAttribute("aria-disabled") === "true"), "held segments say so").toBe(true);
    expect(named("Remove self").getAttribute("aria-disabled")).toBe("true");
  });

  test("read-only: nothing proposes, and the reason is shown", async () => {
    const p = policyProps({ editable: false, readOnlyReason: "Your policy file has errors. Fix it, then change these here." });
    await render(<GooglePolicyControls {...p} />);
    expect($("[data-google-policy-readonly]").textContent).toContain("Your policy file has errors.");
    await click(named("Deny", group("read")));
    await click(named("Unhide Label_31"));
    expect(calls(p.onPropose), "POLICY_READ_ONLY_PROPOSES_NOTHING").toHaveLength(0);
  });
});

/* ── Training confirmations ─────────────────────────────────────────────── */

function trainingProps(over: Partial<GoogleTrainingConfirmationsProps> = {}): GoogleTrainingConfirmationsProps {
  return { state: "ready", confirmations: fx.confirmations(), onWithdraw: mock(() => {}), ...over };
}

describe("GoogleTrainingConfirmations", () => {
  test("each row names the recipient as the warning does, how it receives the mail, the account and the date", async () => {
    await render(<GoogleTrainingConfirmations {...trainingProps({ confirmations: [...fx.confirmations(), fx.geminiLive] })} />);
    const rows = $$("[data-google-training-row]");
    expect(rows.map((row) => $("[data-google-title]", row).textContent), "TRAINING_RECIPIENT_WORDS").toEqual([
      "Anthropic",
      "OpenAI",
      "inference-gateway.harbour-of-phorcys.ithaca.example:8443",
      "Gemini Live",
    ]);
    expect(rows.map((row) => $("[data-google-training-route]", row).textContent)).toEqual(["Claude · subscription", "Pi · API key", "Pi", "Voice"]);
    expect(rows[0]!.textContent).toContain("https://api.anthropic.com");
    expect(rows[0]!.textContent).toContain(fx.ODYSSEUS);
    expect(rows[0]!.textContent).toContain("Confirmed Wed 8 Jul");
    expect(named(`Withdraw the confirmation for Gemini Live (Voice) and ${fx.ODYSSEUS}`).textContent).toBe("Withdraw");
  });

  test("Withdraw sends exactly that confirmation's id; a busy row sends nothing", async () => {
    const p = trainingProps({ busy: "conf-claude" });
    await render(<GoogleTrainingConfirmations {...p} />);
    // The busy row first, while nothing else has been pressed: only `busy` can hold it.
    await click(named(`Withdraw the confirmation for Anthropic (Claude · subscription) and ${fx.ODYSSEUS}`));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_BUSY_SENDS_NOTHING").toEqual([]);
    await click(named(`Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_ID").toEqual([["conf-pi-openai"]]);
  });

  test("Withdraw pressed twice before the host answers sends its id once; an answer lets the next one through", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    const openai = `Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`;
    await click(named(openai));
    await click(named(openai));
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(openai));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_ONCE").toEqual([["conf-pi-openai"]]);
    // The withdrawal failed: the host says so, and the owner may press again.
    await render(<GoogleTrainingConfirmations {...p} error="Couldn't withdraw OpenAI." />);
    await click(named(openai));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_RESETS_ON_ANSWER").toEqual([["conf-pi-openai"], ["conf-pi-openai"]]);
  });

  test("a withdrawn row's focus goes to the next row's Withdraw", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await act(async () => named(`Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`).focus());
    await render(<GoogleTrainingConfirmations {...p} confirmations={[fx.claudeSubscription, fx.piGateway]} />);
    expect(who(document.activeElement), "TRAINING_FOCUS_NEXT").toBe(who($("[data-google-target='conf-pi-gateway'] [role='button']")));
  });

  test("a voice provider is confirmed only through its own question: Confirm… asks, Confirm gives, Cancel returns", async () => {
    const onGiveVoice = mock((_choice: { provider: string; account: string }) => {});
    const p = trainingProps({ voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }, onGiveVoice });
    await render(<GoogleTrainingConfirmations {...p} />);
    const opener = named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`);
    await click(opener);
    expect(calls(onGiveVoice), "TRAINING_VOICE_NEEDS_QUESTION").toHaveLength(0);
    const question = $("[data-google-voice-question]");
    expect(question.textContent).toBe("Send your Gmail results to GPT-Live?");
    expect(who(document.activeElement), "the question takes focus").toBe(who(question));
    expect(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`).getAttribute("aria-disabled"), "one question at a time").toBe("true");
    await click(named("Cancel"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_CANCEL_GIVES_NOTHING").toHaveLength(0);
    expect(who(document.activeElement), "TRAINING_VOICE_CANCEL_FOCUS").toBe(who(named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`)));
    await click(named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`));
    await click(named("Confirm: GPT-Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_PAYLOAD").toEqual([[{ provider: "gpt-live", account: fx.ODYSSEUS }]]);
  });

  test("the question is answered once: a second press before the host answers gives nothing; once recorded, focus goes to the new row's Withdraw", async () => {
    const onGiveVoice = mock(() => {});
    const p = trainingProps({ voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }, onGiveVoice });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    const confirm = named("Confirm: Gemini Live does not train on my data");
    await click(confirm);
    await click(confirm);
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named("Confirm: Gemini Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_ONCE").toHaveLength(1);
    await render(<GoogleTrainingConfirmations {...p} giving="gemini-live" />);
    await click(named("Confirm: Gemini Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_ONCE_WHILE_GIVING").toHaveLength(1);
    await act(async () => named("Confirm: Gemini Live does not train on my data").focus());
    await render(<GoogleTrainingConfirmations {...p} giving={null} confirmations={[...fx.confirmations(), fx.geminiLive]} />);
    expect($$("[data-google-voice-provider]").map((row) => row.getAttribute("data-google-voice-provider")), "a confirmed provider is no longer offered").toEqual(["gpt-live"]);
    expect(who(document.activeElement), "TRAINING_VOICE_FOCUS_NEW_ROW").toBe(who($("[data-google-training-provider='gemini-live'] [role='button']")));
  });

  test("focus after a voice confirmation lands goes to the Withdraw of that provider for that account, not another account's", async () => {
    const onGiveVoice = mock((_choice: { provider: string; account: string }) => {});
    const penelopes = { ...fx.geminiLive, id: "conf-gemini-penelope", account: "penelope@example.com" };
    const p = trainingProps({ confirmations: [penelopes, fx.claudeSubscription], voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }, onGiveVoice });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    await click(named("Confirm: Gemini Live does not train on my data"));
    await render(<GoogleTrainingConfirmations {...p} giving="gemini-live" />);
    await act(async () => named("Confirm: Gemini Live does not train on my data").focus());
    await render(<GoogleTrainingConfirmations {...p} giving={null} confirmations={[penelopes, fx.claudeSubscription, fx.geminiLive]} />);
    expect(who(document.activeElement), "TRAINING_VOICE_FOCUS_MATCHES_ACCOUNT").toBe(who($("[data-google-target='conf-gemini-live'] [role='button']")));
  });

  test("the question is bound to the provider and the account it names: a new account closes it, gives nothing and returns focus", async () => {
    const onGiveVoice = mock((_choice: { provider: string; account: string }) => {});
    const p = trainingProps({ voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }, onGiveVoice });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    expect($("[data-google-voice-question]").closest("[role='group']")!.textContent).toContain(fx.ODYSSEUS);
    await act(async () => named("Confirm: Gemini Live does not train on my data").focus());
    const penelope = "penelope@example.com";
    await render(<GoogleTrainingConfirmations {...p} voice={{ account: penelope, providers: fx.VOICE_PROVIDERS }} />);
    expect($$("[data-google-voice-question]"), "TRAINING_VOICE_ACCOUNT_CLOSES").toHaveLength(0);
    expect(who(document.activeElement), "TRAINING_VOICE_ACCOUNT_FOCUS_OPENER").toBe(who(named(`Confirm Gemini Live for ${penelope}…`)));
    expect(calls(onGiveVoice), "TRAINING_VOICE_ACCOUNT_GIVES_NOTHING").toHaveLength(0);
    // The policy's account comes back: the question it closed stays closed.
    await render(<GoogleTrainingConfirmations {...p} />);
    expect($$("[data-google-voice-question]"), "TRAINING_VOICE_STAYS_CLOSED").toHaveLength(0);
    // Asked again, for the account on screen, it names that account.
    await render(<GoogleTrainingConfirmations {...p} voice={{ account: penelope, providers: fx.VOICE_PROVIDERS }} />);
    await click(named(`Confirm Gemini Live for ${penelope}…`));
    await click(named("Confirm: Gemini Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_NAMES_SHOWN_ACCOUNT").toEqual([[{ provider: "gemini-live", account: penelope }]]);
  });

  test("a provider the host stops offering closes its question and gives nothing", async () => {
    const onGiveVoice = mock((_choice: { provider: string; account: string }) => {});
    const p = trainingProps({ voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }, onGiveVoice });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    await render(<GoogleTrainingConfirmations {...p} voice={{ account: fx.ODYSSEUS, providers: ["gpt-live"] }} />);
    await render(<GoogleTrainingConfirmations {...p} />);
    expect($$("[data-google-voice-question]"), "TRAINING_VOICE_PROVIDER_CLOSES").toHaveLength(0);
    expect(calls(onGiveVoice)).toHaveLength(0);
  });

  test("a voice provider confirmed for another account is still offered for the policy's", async () => {
    const other = { ...fx.geminiLive, id: "conf-other", account: "penelope@example.com" };
    await render(<GoogleTrainingConfirmations {...trainingProps({ confirmations: [other], voice: { account: fx.ODYSSEUS, providers: ["gemini-live"] }, onGiveVoice: () => {} })} />);
    expect($$("[data-google-voice-provider]").map((row) => row.getAttribute("data-google-voice-provider")), "TRAINING_VOICE_PER_ACCOUNT").toEqual(["gemini-live"]);
  });

  test("empty, loading and failed", async () => {
    await render(<GoogleTrainingConfirmations {...trainingProps({ confirmations: [] })} />);
    expect(document.body.textContent).toContain("None yet. Brain asks the first time a Gmail result would reach a model provider.");
    await render(<GoogleTrainingConfirmations {...trainingProps({ state: "loading" })} />);
    expect($$("[data-google-training-confirmations='loading'] [aria-busy='true']"), "TRAINING_LOADING").toHaveLength(1);
    expect($$("[data-google-training-row]"), "loading draws no rows").toHaveLength(0);
    expect(document.body.textContent, "loading claims nothing").not.toContain("None yet");
    await render(<GoogleTrainingConfirmations {...trainingProps({ state: "failed", onRetry: () => {} })} />);
    expect($("[data-google-failed]").textContent).toContain("Couldn't load your confirmations.");
    expect($$("[data-google-training-row]"), "a failed read draws no rows").toHaveLength(0);
  });
});

/* ── Disconnect ─────────────────────────────────────────────────────────── */

function flowProps(over: Partial<GoogleDisconnectFlowProps> = {}): GoogleDisconnectFlowProps {
  return { state: "preview", preview: fx.preview(), onConfirm: mock(() => {}), onCancel: mock(() => {}), onRetry: mock(() => {}), onClose: mock(() => {}), ...over };
}
const keepSwitch = (title: string) => named(`Keep “${title}”`);
const heading = () => $("[data-google-disconnect-heading]");

describe("GoogleDisconnectFlow", () => {
  test("Continue never disconnects; only the confirmation step's button does, with every listed chat and none kept", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    expect(heading().textContent).toBe(`Disconnect ${fx.ODYSSEUS}?`);
    expect(who(document.activeElement), "the review's heading takes focus").toBe(who(heading()));
    await click(named("Continue"));
    expect(calls(p.onConfirm), "DISCONNECT_NEEDS_CONFIRM_STEP").toHaveLength(0);
    expect(heading().textContent).toBe(`Disconnect ${fx.ODYSSEUS} now?`);
    expect(who(document.activeElement), "the confirmation's heading takes focus").toBe(who(heading()));
    expect($("[data-google-disconnect-deletes]").textContent).toBe("Deletes 3 chats.");
    await click(named("Disconnect and delete 3 chats"));
    expect(calls(p.onConfirm), "DISCONNECT_CHOICE_DEFAULT_DELETE").toEqual([[{ reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia"], keep: [] }]]);
  });

  test("Disconnect pressed twice before the host answers disconnects once; Back and Continue let it ask again", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Continue"));
    const disconnect = named("Disconnect and delete 3 chats");
    await click(disconnect);
    await click(disconnect);
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Disconnect and delete 3 chats"));
    expect(calls(p.onConfirm), "DISCONNECT_CONFIRM_ONCE").toHaveLength(1);
    // The step changes: a new confirmation is a new gesture.
    await click(named("Back"));
    await click(named("Continue"));
    await click(named("Disconnect and delete 3 chats"));
    expect(calls(p.onConfirm), "DISCONNECT_LATCH_RESETS_ON_STEP").toHaveLength(2);
  });

  test("the confirmation counts the stores apart from the token and the account's other files, as the answer does", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Continue"));
    const summary = $$("[data-google-disconnect-summary] li").map((li) => li.textContent);
    expect(summary[1], "DISCONNECT_STORES_COUNTED_APART").toBe("Removes the token and the account's other Google files, and empties 5 stores on this host.");
    await render(<GoogleDisconnectFlow {...p} state="done" answer={fx.complete()} />);
    expect($$("[data-google-disconnect-outcomes] li").map((li) => li.textContent), "DISCONNECT_ANSWER_COUNTS_AGREE").toEqual([
      "Brain's access was revoked at Google.",
      "The token is gone from this host.",
      "The account's other Google files are gone from this host.",
      "Emptied 5 stores.",
      "Deleted 2 chats.",
    ]);
  });

  test("each Keep switch is a full target: a 44px button, not the 22px switch it draws", async () => {
    await render(<GoogleDisconnectFlow {...flowProps()} />);
    const toggle = keepSwitch("Sort the suitors' letters");
    expect([toggle.tagName, toggle.getAttribute("role"), toggle.classList.contains("bk-google-keep")], "DISCONNECT_KEEP_IS_A_TARGET").toEqual(["BUTTON", "switch", true]);
    expect(rule(".bk-google-keep"), "DISCONNECT_KEEP_REACHES_44").toContain("min-height: 44px;");
    expect($$("[role='switch'] [role='switch']", $("[data-google-disconnect-chats]")), "the switch it draws is not a second control").toHaveLength(0);
  });

  test("kept chats go in keep, in the preview's order, and Back keeps every choice", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(keepSwitch("Voyage receipts from Phaeacia"));
    await click(keepSwitch("Sort the suitors' letters"));
    await click(keepSwitch("Reply to Penelope about the loom"));
    await click(keepSwitch("Reply to Penelope about the loom"));
    expect(keepSwitch("Sort the suitors' letters").getAttribute("aria-checked")).toBe("true");
    expect($("[data-google-disconnect-chat='chat-loom'] [data-google-disconnect-fate]").textContent).toBe("deleted");
    await click(named("Continue"));
    expect($("[data-google-disconnect-keeps]").textContent).toContain("Keeps 2 chats, which still hold their Google data");
    await click(named("Back"));
    expect(keepSwitch("Voyage receipts from Phaeacia").getAttribute("aria-checked"), "DISCONNECT_BACK_KEEPS_CHOICES").toBe("true");
    await click(named("Continue"));
    await click(named("Disconnect and delete 1 chat"));
    expect(calls(p.onConfirm), "DISCONNECT_CHOICE_KEEP").toEqual([[{ reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia"], keep: ["chat-suitors", "chat-phaeacia"] }]]);
  });

  test("Cancel leaves without disconnecting", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Cancel"));
    expect(calls(p.onCancel)).toHaveLength(1);
    expect(calls(p.onConfirm), "DISCONNECT_CANCEL_CONFIRMS_NOTHING").toHaveLength(0);
  });

  test("a new preview starts a new review: no chat kept, the first step", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(keepSwitch("Reply to Penelope about the loom"));
    await click(named("Continue"));
    await render(<GoogleDisconnectFlow {...p} preview={fx.longTitlePreview()} />);
    expect(heading().textContent, "DISCONNECT_NEW_PREVIEW_RESETS").toBe(`Disconnect ${fx.ODYSSEUS}?`);
    expect(keepSwitch("Reply to Penelope about the loom").getAttribute("aria-checked")).toBe("false");
    await click(named("Continue"));
    await click(named("Disconnect and delete 4 chats"));
    expect(calls(p.onConfirm)[0]).toEqual([{ reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia", "chat-accounts"], keep: [] }]);
  });

  test("after a revocation, the flow purges and says nothing is sent to Google", async () => {
    await render(<GoogleDisconnectFlow {...flowProps({ preview: fx.revokedPreview() })} />);
    expect(heading().textContent).toBe(`Purge ${fx.ODYSSEUS}'s Google data?`);
    expect($("[data-google-disconnect-intro]").textContent).toContain("nothing is sent to Google");
  });

  test("the review lists what Brain removes and what it can't reach", async () => {
    await render(<GoogleDisconnectFlow {...flowProps()} />);
    expect($$("[data-google-disconnect-purges] li").map((li) => li.textContent)).toEqual([
      "The token and the account's other Google files on this host",
      "Chats' read grants",
      "Google's read requests and how they were answered",
      "Mail details kept to name read requests",
      "Notes of where those details are incomplete",
      "The record of each Google call",
    ]);
    expect($$("[data-google-disconnect-unreachable] li").map((li) => li.textContent), "DISCONNECT_UNREACHABLE_LISTED").toEqual([
      "Copies your model and voice providers hold",
      "Backups of this host",
      "Exports you made",
      "Notes in your brain's git history",
    ]);
  });

  test("running offers nothing to press", async () => {
    await render(<GoogleDisconnectFlow {...flowProps({ state: "running" })} />);
    expect($$("button, [role='button'], [role='switch']"), "DISCONNECT_RUNNING_INERT").toHaveLength(0);
    expect($("[data-google-disconnect-running]").getAttribute("role")).toBe("status");
  });

  test("the answers: complete, revocation failed with its manual step, partial with what to retry", async () => {
    const p = flowProps({ state: "done", answer: fx.complete() });
    await render(<GoogleDisconnectFlow {...p} />);
    expect(heading().textContent).toBe(`Disconnected ${fx.ODYSSEUS}`);
    expect($("[data-google-disconnect-kept]").textContent, "DISCONNECT_KEPT_HOLDS_DATA").toContain("Kept 1 chat. Each still holds its Google data.Reply to Penelope about the loom");
    await click(named("Done"));
    expect(calls(p.onClose)).toHaveLength(1);

    await render(<GoogleDisconnectFlow {...p} answer={fx.revocationFailed()} />);
    expect(heading().textContent).toBe("Disconnected here, but Google may still allow access");
    expect($("[data-google-disconnect-manual]").textContent, "DISCONNECT_MANUAL_STEP").toContain("Remove brain-kit's access by hand at https://myaccount.google.com/connections.");
    expect($$("[data-google-disconnect-retry]")).toHaveLength(0);

    await render(<GoogleDisconnectFlow {...p} answer={fx.partial()} />);
    expect(heading().textContent).toBe("Disconnect didn't finish");
    expect($$("[data-google-disconnect-retry] li").map((li) => li.textContent), "DISCONNECT_PARTIAL_NAMES_WHAT_FAILED").toEqual([
      "The record of each Google call",
      "“Voyage receipts from Phaeacia” · busy",
    ]);
    await click(named("Preview again"));
    expect(calls(p.onRetry)).toHaveLength(1);
    expect(calls(p.onConfirm), "DISCONNECT_ANSWER_CONFIRMS_NOTHING").toHaveLength(0);
  });

  test("the manual step shows whenever the revocation failed, even when cleanup is partial too", async () => {
    const both = { ...fx.partial(), revocation: fx.revocationFailed().revocation };
    await render(<GoogleDisconnectFlow {...flowProps({ state: "done", answer: both })} />);
    expect($$("[data-google-disconnect-manual]").map((el) => el.textContent), "DISCONNECT_MANUAL_STEP_WHEN_REVOCATION_FAILED").toEqual([
      "End Brain's access yourselfRemove brain-kit's access by hand at https://myaccount.google.com/connections.",
    ]);
    expect($$("[data-google-disconnect-retry]"), "and what didn't finish").toHaveLength(1);
    await render(<GoogleDisconnectFlow {...flowProps({ state: "done", answer: fx.partial() })} />);
    expect($$("[data-google-disconnect-manual]"), "no manual step when Google revoked").toHaveLength(0);
  });

  test("an answer that arrives after done takes focus as its heading appears", async () => {
    const p = flowProps({ state: "done", answer: null });
    await render(<GoogleDisconnectFlow {...p} />);
    expect($$("[data-google-disconnect-heading]"), "nothing to land on yet").toHaveLength(0);
    await render(<GoogleDisconnectFlow {...p} answer={fx.complete()} />);
    expect(who(document.activeElement), "DISCONNECT_LATE_ANSWER_FOCUS").toBe(who(heading()));
  });

  test("a refused preview says why and offers Try again and Cancel", async () => {
    const p = flowProps({ state: "failed", error: "A chat was marked since the preview. Preview again." });
    await render(<GoogleDisconnectFlow {...p} />);
    expect($("[role='alert']").textContent).toBe("A chat was marked since the preview. Preview again.");
    await click(named("Try again"));
    expect(calls(p.onRetry)).toHaveLength(1);
    expect(calls(p.onConfirm)).toHaveLength(0);
  });
});

/* ── The section ────────────────────────────────────────────────────────── */

describe("GoogleSettingsSection", () => {
  test("the restricted state shows its cause and date, and its one control opens disconnect", async () => {
    const onOpenDisconnect = mock(() => {});
    await render(<GoogleSettingsSection state="ready" account={fx.restricted()} endpoints={fx.answering()} onOpenDisconnect={onOpenDisconnect} />);
    const notice = $("[data-google-restricted='refresh_refused']");
    expect(notice.textContent, "SECTION_RESTRICTED_CAUSE").toContain("Google revoked Brain's access on Sat 11 Jul");
    expect($("[data-google-restricted-cause]").textContent).toBe("Google refused to renew Brain's access: it was revoked at Google.");
    expect(notice.textContent).toContain("Its data stays on this host until you confirm the purge.");
    expect($$("[data-google-settings] [role='button']").map((button) => button.textContent), "no plain Disconnect beside the purge").not.toContain("Disconnect…");
    await click(named("Purge and disconnect…"));
    expect(calls(onOpenDisconnect), "SECTION_RESTRICTED_OPENS_DISCONNECT").toHaveLength(1);
    await render(<GoogleSettingsSection state="ready" account={fx.restrictedUnreadable()} endpoints={[]} />);
    expect($("[data-google-restricted-cause]").textContent).toContain("can't read that record now");
    expect($$("[data-google-restricted-unkept]")).toHaveLength(1);
  });

  test("restricted and unavailable are drawn before an unknown address can mean nothing is connected", async () => {
    const onOpenDisconnect = mock(() => {});
    await render(<GoogleSettingsSection state="ready" account={{ ...fx.restricted(), email: null }} endpoints={fx.answering()} onOpenDisconnect={onOpenDisconnect} />);
    expect($$("[data-google-restricted='refresh_refused']"), "SECTION_RESTRICTED_WITHOUT_ADDRESS").toHaveLength(1);
    expect($$("[data-google-account-card='none']"), "a revoked account is never called not connected").toHaveLength(0);
    expect($("[data-google-account-unknown]").textContent).toBe("Brain can't tell which account this is.");
    await click(named("Purge and disconnect…"));
    expect(calls(onOpenDisconnect), "SECTION_PURGE_WITHOUT_ADDRESS").toHaveLength(1);
    await render(<GoogleSettingsSection state="ready" account={{ ...fx.unavailable(), email: null }} endpoints={fx.unchecked()} />);
    expect($$("[data-google-unavailable='token_key_mismatch']"), "SECTION_UNAVAILABLE_WITHOUT_ADDRESS").toHaveLength(1);
    expect(document.body.textContent).not.toContain("No Google account is connected.");
    await render(<GoogleSettingsSection state="ready" account={fx.notConnected()} endpoints={[]} />);
    expect($$("[data-google-account-card='none']"), "no token is still not connected").toHaveLength(1);
  });

  test("the account row says whether the grant allows writes, against what the policy needs", async () => {
    await render(<GoogleSettingsSection state="ready" account={fx.readOnly()} endpoints={fx.answering()} />);
    expect($("[data-google-write]").getAttribute("data-google-write"), "SECTION_WRITE_READ_ONLY").toBe("read_only");
    expect($("[data-google-write]").textContent).toContain("brain google connect --write");
    expect($$("[data-google-scope]").map((li) => li.getAttribute("data-google-scope"))).toEqual(["granted", "missing", "granted", "granted"]);
    expect($("[data-google-scope='missing'] [data-google-scope-status]").textContent, "SECTION_SCOPE_MISSING").toBe("Not granted · your policy needs it");
    await render(<GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()} />);
    expect($("[data-google-write]").getAttribute("data-google-write"), "SECTION_WRITE_GRANTED").toBe("granted");
    await render(<GoogleSettingsSection state="ready" account={fx.broader()} endpoints={fx.answering()} />);
    expect($$("[data-google-scope]").map((li) => li.getAttribute("data-google-scope")), "SECTION_SCOPE_BROADER").toEqual(["granted", "broader", "granted", "granted"]);
  });

  test("the write line names what the grant holds, never that changes are allowed", async () => {
    const line = async (account: Parameters<typeof GoogleSettingsSection>[0]["account"]) => {
      await render(<GoogleSettingsSection state="ready" account={account} endpoints={fx.answering()} />);
      return $("[data-google-write]").textContent;
    };
    const words = [await line(fx.connected()), await line(fx.broader()), await line(fx.readOnly()), await line({ ...fx.readOnly(), policyWrites: false })];
    expect(words, "SECTION_WRITE_NAMES_GRANT").toEqual([
      "Write permission granted. Brain uses it only for the changes your policy allows.",
      "Write permission granted. Your policy allows no changes, so Brain doesn't use it.",
      "Read only. Without write permission, every change your policy allows is refused. Reconnect with brain google connect --write to grant it.",
      "Read only. Your policy allows no changes, so nothing is missing.",
    ]);
    // Google revoked the grant: nothing it held is claimed, the notice says what holds.
    await render(<GoogleSettingsSection state="ready" account={fx.restricted()} endpoints={fx.answering()} />);
    expect([$$("[data-google-write]").length, $$("[data-google-scopes]").length], "SECTION_RESTRICTED_CLAIMS_NO_GRANT").toEqual([0, 0]);
  });

  test("the endpoints say only what the section shows", async () => {
    await render(<GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()} />);
    expect($("[data-google-endpoints] > p").textContent, "SECTION_ENDPOINTS_SAY_WHAT_THEY_SHOW").toBe("The Google services Brain calls from this host, and whether each answered its last check.");
  });

  test("an account, a scope or an operation the kit has no words for wraps anywhere at 320px", async () => {
    const odd = "https://www.googleapis.com/auth/gmail.settings.sharing.delegated-mailboxes-of-the-household";
    await render(<GoogleSettingsSection state="ready" account={{ ...fx.connected(), scopes: [{ scope: odd, granted: true, needed: false }] }} endpoints={fx.answering()} />);
    expect($("[data-google-scope-name]").style.overflowWrap, "OVERFLOW_UNKNOWN_SCOPE").toBe("anywhere");
    await render(<GooglePolicyControls {...policyProps({ policy: { ...fx.policy(), operations: [{ id: "gmail.settings.delegates.create-for-the-household", base: "reversible", override: null }] } })} />);
    await openOperations();
    expect($("[data-google-operation-name]").style.overflowWrap, "OVERFLOW_UNKNOWN_OPERATION").toBe("anywhere");
    await render(<GoogleTrainingConfirmations {...trainingProps({ voice: { account: fx.ODYSSEUS, providers: ["gemini-live"] }, onGiveVoice: () => {} })} />);
    expect($("[data-google-voice-give] > p").style.overflowWrap, "OVERFLOW_VOICE_ACCOUNT").toBe("anywhere");
  });

  test("endpoints say whether they answer; Check again asks the host, once", async () => {
    const onCheckEndpoints = mock(() => {});
    await render(<GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.notAnswering()} onCheckEndpoints={onCheckEndpoints} />);
    expect($("[data-google-endpoint-state]").textContent).toBe("Not answering · checked 18:02");
    await click(named("Check again"));
    expect(calls(onCheckEndpoints), "SECTION_CHECK_ENDPOINTS").toHaveLength(1);
    await render(<GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.notAnswering()} onCheckEndpoints={onCheckEndpoints} checking />);
    await click(named("Checking…"));
    expect(calls(onCheckEndpoints), "SECTION_CHECKING_IS_INERT").toHaveLength(1);
  });

  test("unavailable shows the host's detail and reason; no account says how to connect", async () => {
    await render(<GoogleSettingsSection state="ready" account={fx.unavailable()} endpoints={fx.unchecked()} />);
    expect($("[data-google-unavailable='token_key_mismatch']").textContent).toContain("BRAIN_UI_GOOGLE_TOKEN_KEY");
    expect($$("[data-google-write]"), "an unknown grant says nothing about writes").toHaveLength(0);
    await render(<GoogleSettingsSection state="ready" account={fx.notConnected()} endpoints={[]} />);
    expect($("[data-google-account-card='none']").textContent).toContain("brain google connect");
  });

  test("the section composes the remembered approvals list unchanged: its Revoke reaches the container", async () => {
    const onRevoke = mock((_id: string) => {});
    await render(
      <GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()}>
        <GoogleApprovalList state="ready" accounts={[{ address: fx.ODYSSEUS, approvals: [{ id: "appr-archive", action: { kind: "archive" }, since: fx.SAT_11 }] }]} onRevoke={onRevoke} />
      </GoogleSettingsSection>,
    );
    await click(named(`Revoke Archive for ${fx.ODYSSEUS}`));
    expect(calls(onRevoke), "SECTION_COMPOSES_APPROVALS").toEqual([["appr-archive"]]);
  });
});
