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
    await click(named("Deny", group("irreversible")));
    expect(proposed(p)[1]).toEqual({ modes: { read: "allow", reversible: "ask", irreversible: "deny" } });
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
    expect(document.activeElement, "→ moves focus").toBe(allow);
    await key(allow, "ArrowRight");
    expect(document.activeElement, "→ wraps").toBe(deny);
    await key(deny, "End");
    expect(document.activeElement).toBe(allow);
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
      expect(document.activeElement, "POLICY_REFUSAL_FOCUS").toBe(input);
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
    await click(named("Unhide Label_7"));
    expect(proposed(p), "POLICY_LIST_REMOVE").toEqual([{ send_to: ["self", "penelope@example.com"] }, { hidden_labels: ["Label_31"] }]);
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
    expect(document.activeElement, "POLICY_FOCUS_NEXT_ENTRY").toBe(named("Remove penelope@example.com"));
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
    await click(named(`Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`));
    await click(named(`Withdraw the confirmation for Anthropic (Claude · subscription) and ${fx.ODYSSEUS}`));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_ID").toEqual([["conf-pi-openai"]]);
  });

  test("a withdrawn row's focus goes to the next row's Withdraw", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await act(async () => named(`Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`).focus());
    await render(<GoogleTrainingConfirmations {...p} confirmations={[fx.claudeSubscription, fx.piGateway]} />);
    expect(document.activeElement, "TRAINING_FOCUS_NEXT").toBe($("[data-google-target='conf-pi-gateway'] [role='button']"));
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
    expect(document.activeElement, "the question takes focus").toBe(question);
    expect(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`).getAttribute("aria-disabled"), "one question at a time").toBe("true");
    await click(named("Cancel"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_CANCEL_GIVES_NOTHING").toHaveLength(0);
    expect(document.activeElement, "TRAINING_VOICE_CANCEL_FOCUS").toBe(named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`));
    await click(named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`));
    await click(named("Confirm: GPT-Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_PAYLOAD").toEqual([[{ provider: "gpt-live", account: fx.ODYSSEUS }]]);
  });

  test("while giving, the question cannot be answered twice; once recorded, focus goes to the new row's Withdraw", async () => {
    const onGiveVoice = mock(() => {});
    const p = trainingProps({ voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }, onGiveVoice });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    await click(named("Confirm: Gemini Live does not train on my data"));
    await render(<GoogleTrainingConfirmations {...p} giving="gemini-live" />);
    await click(named("Confirm: Gemini Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_ONCE").toHaveLength(1);
    await act(async () => named("Confirm: Gemini Live does not train on my data").focus());
    await render(<GoogleTrainingConfirmations {...p} giving={null} confirmations={[...fx.confirmations(), fx.geminiLive]} />);
    expect($$("[data-google-voice-provider]").map((row) => row.getAttribute("data-google-voice-provider")), "a confirmed provider is no longer offered").toEqual(["gpt-live"]);
    expect(document.activeElement, "TRAINING_VOICE_FOCUS_NEW_ROW").toBe($("[data-google-training-provider='gemini-live'] [role='button']"));
  });

  test("a voice provider confirmed for another account is still offered for the policy's", async () => {
    const other = { ...fx.geminiLive, id: "conf-other", account: "penelope@example.com" };
    await render(<GoogleTrainingConfirmations {...trainingProps({ confirmations: [other], voice: { account: fx.ODYSSEUS, providers: ["gemini-live"] }, onGiveVoice: () => {} })} />);
    expect($$("[data-google-voice-provider]").map((row) => row.getAttribute("data-google-voice-provider")), "TRAINING_VOICE_PER_ACCOUNT").toEqual(["gemini-live"]);
  });

  test("empty, loading and failed", async () => {
    await render(<GoogleTrainingConfirmations {...trainingProps({ confirmations: [] })} />);
    expect(document.body.textContent).toContain("None yet. Brain asks the first time a Gmail result would reach a model provider.");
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
    expect(document.activeElement, "the review's heading takes focus").toBe(heading());
    await click(named("Continue"));
    expect(calls(p.onConfirm), "DISCONNECT_NEEDS_CONFIRM_STEP").toHaveLength(0);
    expect(heading().textContent).toBe(`Disconnect ${fx.ODYSSEUS} now?`);
    expect(document.activeElement, "the confirmation's heading takes focus").toBe(heading());
    expect($("[data-google-disconnect-deletes]").textContent).toBe("Deletes 3 chats.");
    await click(named("Disconnect and delete 3 chats"));
    expect(calls(p.onConfirm), "DISCONNECT_CHOICE_DEFAULT_DELETE").toEqual([[{ reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia"], keep: [] }]]);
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

  test("the account row says whether the grant allows writes, against what the policy needs", async () => {
    await render(<GoogleSettingsSection state="ready" account={fx.readOnly()} endpoints={fx.answering()} />);
    expect($("[data-google-write]").getAttribute("data-google-write"), "SECTION_WRITE_READ_ONLY").toBe("read_only");
    expect($("[data-google-write]").textContent).toContain("brain google connect --write");
    expect($$("[data-google-scope]").map((li) => li.getAttribute("data-google-scope"))).toEqual(["granted", "missing", "granted", "granted"]);
    expect($("[data-google-scope='missing'] [data-google-scope-status]").textContent, "SECTION_SCOPE_MISSING").toBe("Not granted · your policy needs it");
    await render(<GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()} />);
    expect($("[data-google-write]").getAttribute("data-google-write"), "SECTION_WRITE_ALLOWED").toBe("allowed");
    await render(<GoogleSettingsSection state="ready" account={fx.broader()} endpoints={fx.answering()} />);
    expect($$("[data-google-scope]").map((li) => li.getAttribute("data-google-scope")), "SECTION_SCOPE_BROADER").toEqual(["granted", "broader", "granted", "granted"]);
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
