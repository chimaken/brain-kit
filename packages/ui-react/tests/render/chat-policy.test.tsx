/**
 * The chat policy panel (D59), rendered: it lists every unresolved input,
 * including one no tool step draws; Accept records exactly one verdict
 * through the existing reviewer with the unchanged request body, and is
 * unavailable wherever review was unavailable before; one live region
 * announces a settled state change once.
 */
import { registerChatPolicyDom, unregisterChatPolicyDom } from "./chat-policy-dom.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { SAFETY_READ_CAPABILITIES, type SafetyHistoryProjection, type SafetyRecord } from "@schlessera/brain-ui-sdk/protocol";
import { ChatPolicyControl, ChatPolicyProvider, useChatPolicyController } from "../../src/components/chat/chat-policy.js";
import { ToolSafetyIndicator } from "../../src/components/chat/safety-indicator.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";

const session = { sessionId: "ithaca", historyOwnerId: "odysseus", historyGeneration: "1" };
const at = Date.UTC(2026, 6, 12, 4, 40);
const epoch = { id: "epoch_1", backendId: "claude", startSequence: "0", endSequence: null, mandatory: [], acknowledged: [], status: "complete" as const, reason: null };
function occurrence(id: string, patch: Partial<Extract<SafetyRecord, { kind: "occurrence" }>> = {}): SafetyRecord {
  return { kind: "occurrence", id, sequence: String(id.length), observedAt: at, turnId: "voyage", bindingId: "binding_1", occurrenceId: id, detailPruned: false,
    epochId: "epoch_1", source: "web_fetch", operationId: null, signalId: null, exposureId: null, exposure: "finalized", summary: "Sailing notice",
    detector: "proxy_input", provenance: null, ...patch } as SafetyRecord;
}
function projection(patch: Partial<SafetyHistoryProjection> = {}): SafetyHistoryProjection {
  return { session, evidenceRevision: "7", unresolvedCount: 2, earliestUnresolvedId: "occ_fetch", pendingCount: 0, restriction: "restricted", reasons: ["unresolved"],
    coverage: { detectorVersion: 1, state: "complete", epochs: [epoch], exclusions: [] }, ...patch };
}

let root: BrainUiRoot;
let requests: { path: string; body: unknown }[];
/** Holds the prepare response until released; makes the commit fail in transit. */
let holdPrepare: Promise<void> | undefined;
let commitLost = false;
let holdCommit: Promise<void> | undefined;
beforeAll(registerChatPolicyDom);
afterAll(unregisterChatPolicyDom);
afterEach(cleanup);
afterEach(() => root.dispose());
beforeEach(() => {
  requests = [];
  holdPrepare = undefined;
  commitLost = false;
  holdCommit = undefined;
  root = createBrainUiRoot({ storage: null, request: async (url, init) => {
    const path = new URL(String(url), "http://fixture.invalid").pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path, body });
    if (path.endsWith("/safety/reviews/prepare") && holdPrepare) await holdPrepare;
    if (path.endsWith("/commit") && holdCommit) await holdCommit;
    if (path.endsWith("/commit") && commitLost) throw new TypeError("Network connection lost");
    if (path.endsWith("/safety/reviews/prepare")) return Response.json({ version: 1, currentProjection: null,
      receipt: { version: 1, requestId: "req_ogygia", operationId: null, session, occurrenceId: body.occurrenceId, stage: "prepared", verdict: "unresolved", projection: null, reason: null } });
    if (path.endsWith("/commit")) return Response.json({ version: 1, currentProjection: null,
      receipt: { version: 1, requestId: "req_ogygia", operationId: "op_1", session, occurrenceId: body.occurrenceId, stage: "verdict_committed", verdict: "committed", projection: null, reason: null } });
    return Response.json({});
  } });
  root.stores.chat.setState({ activeSessionId: "ithaca", buffers: { ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at } } });
  root.authLock.state.setState({ phase: "active" } as never);
});

/** Two inputs: a fetch under a tool call, and a connection no tool step draws. */
function evidence(patch: { records?: Record<string, SafetyRecord>; projection?: Partial<SafetyHistoryProjection>; review?: boolean; readOnlyReason?: "owner_required" | "review_unavailable" | null } = {}) {
  const records = patch.records ?? {
    occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    occ_network: occurrence("occ_network_conn", { id: "occ_network", occurrenceId: "occ_network", source: "egress_connection", observedAt: at + 1000 }),
  };
  act(() => root.stores.safety.setState({ supported: true, status: "ready", reason: null, identity: session, normal: false, revision: "7", records,
    capabilities: { ...SAFETY_READ_CAPABILITIES, review: patch.review ?? true, readOnlyReason: patch.readOnlyReason ?? null },
    projection: projection(patch.projection) }));
}

function Panel() {
  const controller = useChatPolicyController();
  return <ChatPolicyProvider value={controller}><ChatPolicyControl controller={controller} phone={false} onNewChat={() => {}} canShow={() => false} onShow={() => {}} /></ChatPolicyProvider>;
}
function mount() {
  const view = render(<BrainUiProvider root={root}><Panel /></BrainUiProvider>);
  const disc = () => view.container.querySelector<HTMLButtonElement>('button[aria-controls="chat-policy-panel"]')!;
  const open = () => act(() => { fireEvent.click(disc()); });
  const row = (id: string) => view.container.querySelector<HTMLElement>(`[data-safety-trigger="${id}"]`);
  return { view, disc, open, row };
}
const flush = () => act(() => new Promise(resolve => setTimeout(resolve, 0)));

test("the panel lists an input that no tool step draws, oldest first", () => {
  evidence();
  const p = mount();
  p.open();
  const rows = [...p.view.container.querySelectorAll<HTMLElement>('[data-policy-slot="review"] [data-safety-trigger]')].map(r => r.dataset.safetyTrigger);
  expect(rows, "PANEL_LISTS_EVERY_UNRESOLVED_INPUT_OLDEST_FIRST").toEqual(["occ_fetch", "occ_network"]);
  expect(p.row("occ_network")!.textContent).toContain("Network input");
  expect(p.row("occ_network")!.textContent).toContain("could not identify which tool opened it");
});

test("Accept commits exactly one verdict through the reviewer, with the request body unchanged", async () => {
  evidence();
  const p = mount();
  p.open();
  act(() => { fireEvent.click(p.row("occ_fetch")!.querySelector<HTMLElement>("[data-accept]")!); });
  expect(p.row("occ_fetch")!.textContent).toContain("Its content stays in the model's context. This gives no permission to send data.");
  expect(requests, "CONFIRMATION_SENDS_NOTHING").toEqual([]);
  const confirm = [...p.row("occ_fetch")!.querySelectorAll<HTMLElement>("button,[role=button]")].find(b => b.textContent?.includes("Accept this input"))!;
  act(() => { fireEvent.click(confirm); });
  await flush(); await flush();
  const body = { version: 1, session, occurrenceId: "occ_fetch", expectedEvidenceRevision: "7", verdict: "safe" };
  expect(requests, "ONE_PREPARE_ONE_COMMIT_SAME_BODY").toEqual([
    { path: "/api/sessions/ithaca/safety/reviews/prepare", body },
    { path: "/api/sessions/ithaca/safety/reviews/req_ogygia/commit", body },
  ]);
});

const unavailable: [string, Parameters<typeof evidence>[0], string][] = [
  ["an open exposure", { records: { occ_fetch: occurrence("occ_fetch", { exposure: "open" }) }, projection: { unresolvedCount: 1 } }, "Input is still arriving"],
  ["pending recording", { projection: { pendingCount: 1 } }, "Input is still being recorded. Accept will be available when recording finishes."],
  ["a failed recorder", { projection: { reasons: ["unresolved", "recording_failed"] } }, "Recording failed. This chat stays restricted."],
  ["a reader who is not the owner", { review: false, readOnlyReason: "owner_required" }, "Only the authenticated owner can accept this input."],
  ["a host with review disabled", { review: false, readOnlyReason: "review_unavailable" }, "This host has not enabled safety reviews."],
];
for (const [name, patch, why] of unavailable) test(`Accept is unavailable with ${name}`, () => {
  evidence(patch);
  const p = mount();
  p.open();
  const row = p.row("occ_fetch")!;
  expect(row.querySelector("[data-accept]"), "NO_ACCEPT").toBeNull();
  expect(row.textContent).toContain(why);
});

test("the control row offers Accept when review is available", () => {
  evidence();
  const p = mount();
  p.open();
  expect(p.row("occ_fetch")!.querySelector("[data-accept]"), "ACCEPT_AVAILABLE_CONTROL").not.toBeNull();
});

test("one live region announces a settled state change once, and the UI never says Mark as safe", async () => {
  evidence();
  const p = mount();
  const live = () => p.view.container.querySelectorAll('[role="status"][aria-live="polite"][data-chat-policy-live]');
  expect(live()).toHaveLength(1);
  expect(live()[0]!.textContent, "NO_ANNOUNCEMENT_ON_MOUNT").toBe("");
  // A refresh passes through unknown and back; only the settled state is spoken, once.
  const announced: string[] = [];
  const observer = new MutationObserver(() => { const text = live()[0]!.textContent ?? ""; if (announced.at(-1) !== text) announced.push(text); });
  observer.observe(live()[0]!, { childList: true, characterData: true, subtree: true });
  act(() => root.stores.safety.setState({ status: "loading", projection: null, records: {} }));
  await act(() => new Promise(resolve => setTimeout(resolve, 100)));
  evidence({ records: { occ_network: occurrence("occ_network", { source: "egress_connection" }) }, projection: { unresolvedCount: 1 } });
  await act(() => new Promise(resolve => setTimeout(resolve, 1600)));
  observer.disconnect();
  expect(announced, "ANNOUNCES_THE_SETTLED_STATE_ONCE").toEqual(["Chat policy: 1 input to review"]);
  p.open();
  expect(p.view.container.textContent).not.toMatch(/Mark(ed)? (as )?safe/i);
});

const confirmAccept = (p: ReturnType<typeof mount>, id: string) => {
  act(() => { fireEvent.click(p.row(id)!.querySelector<HTMLElement>("[data-accept]")!); });
  const confirm = [...p.row(id)!.querySelectorAll<HTMLElement>("button,[role=button]")].find(b => b.textContent?.includes("Accept this input"))!;
  act(() => { fireEvent.click(confirm); });
};

test("a review in flight survives closing the panel: the row drawn again offers no second Accept", async () => {
  evidence();
  let release!: () => void;
  holdPrepare = new Promise(resolve => { release = resolve; });
  const p = mount();
  p.open();
  confirmAccept(p, "occ_fetch");
  await flush();
  expect(requests.map(r => r.path), "PREPARE_SENT").toEqual(["/api/sessions/ithaca/safety/reviews/prepare"]);
  p.open(); // close
  expect(p.row("occ_fetch")).toBeNull();
  p.open(); // reopen while the prepare is held
  expect(p.row("occ_fetch")!.querySelector("[data-accept]"), "NO_SECOND_ACCEPT_WHILE_IN_FLIGHT").toBeNull();
  expect(p.row("occ_fetch")!.textContent).toContain("Recording your decision");
  release();
  await flush(); await flush();
  expect(requests.map(r => r.path), "ONE_PREPARE_ONE_COMMIT").toEqual(["/api/sessions/ithaca/safety/reviews/prepare", "/api/sessions/ithaca/safety/reviews/req_ogygia/commit"]);
});

test("an unknown result stays visible on the accepted input when a live verdict moved it first", async () => {
  evidence();
  let release!: () => void;
  holdCommit = new Promise(resolve => { release = resolve; });
  commitLost = true;
  const p = mount();
  p.open();
  confirmAccept(p, "occ_fetch");
  await flush(); await flush();
  expect(requests.map(r => r.path).at(-1), "COMMIT_IN_FLIGHT").toBe("/api/sessions/ithaca/safety/reviews/req_ogygia/commit");
  // The live verdict arrives while the commit's own response is in flight.
  const state = root.stores.safety.getState();
  act(() => root.stores.safety.setState({ records: { ...state.records, verdict_1: { kind: "safe_decision", id: "verdict_1", sequence: "9", observedAt: at, turnId: "voyage", bindingId: "binding_1",
    occurrenceId: "occ_fetch", detailPruned: false, session, requestId: "req_other", principalId: "odysseus", verdict: "safe", channel: "owner_history" } as SafetyRecord },
    projection: projection({ unresolvedCount: 1 }), revision: "9" }));
  release();
  await flush(); await flush();
  const accepted = p.view.container.querySelector<HTMLDetailsElement>("[data-policy-accepted]")!;
  act(() => { accepted.open = true; accepted.dispatchEvent(new Event("toggle")); });
  const row = p.row("occ_fetch")!;
  expect(row.closest("[data-policy-accepted]"), "MOVED_TO_ACCEPTED").not.toBeNull();
  expect(row.textContent, "UNKNOWN_RESULT_STAYS_VISIBLE").toContain("The result is unknown");
  expect([...row.querySelectorAll<HTMLElement>("button,[role=button]")].some(b => b.textContent?.includes("Refresh safety evidence"))).toBe(true);
});

test("focus moves to the next input and comes back to it after the commit's own refresh redraws the rows", async () => {
  evidence();
  let release!: () => void;
  holdCommit = new Promise(resolve => { release = resolve; });
  const p = mount();
  p.open();
  confirmAccept(p, "occ_fetch");
  await flush(); await flush();
  // The live verdict lands first: the input leaves the queue and focus moves on.
  const state = root.stores.safety.getState();
  act(() => root.stores.safety.setState({ records: { ...state.records, verdict_1: { kind: "safe_decision", id: "verdict_1", sequence: "9", observedAt: at, turnId: "voyage", bindingId: "binding_1",
    occurrenceId: "occ_fetch", detailPruned: false, session, requestId: "req_ogygia", principalId: "odysseus", verdict: "safe", channel: "owner_history" } as SafetyRecord },
    projection: projection({ unresolvedCount: 1 }), revision: "9" }));
  const next = () => p.row("occ_network")!.querySelector<HTMLElement>("[data-accept]");
  expect(document.activeElement, "FOCUS_MOVES_TO_THE_NEXT_INPUT").toBe(next());
  // Then the commit response asks for a fresh read, which redraws the rows.
  const tick = root.stores.safety.getState().refreshTick;
  release();
  await flush(); await flush();
  expect(root.stores.safety.getState().refreshTick, "POST_COMMIT_READ_REQUESTED").toBeGreaterThan(tick);
  const live = root.stores.safety.getState();
  act(() => root.stores.safety.setState({ status: "loading", projection: null, records: {} }));
  expect(next(), "THE_READ_REDRAWS_THE_ROW_WITHOUT_ACCEPT").toBeNull();
  act(() => root.stores.safety.setState({ status: "ready", projection: live.projection, records: live.records }));
  expect(document.activeElement, "FOCUS_RETURNS_TO_THE_NEXT_INPUT_AFTER_THE_READ").toBe(next());
});

test("an open delivery trusted at admission is recording, though the host leaves it out of the count", () => {
  evidence({ records: { occ_fetch: occurrence("occ_fetch", { exposure: "open", detector: "proxy_input",
    provenance: { kind: "web_origin", origin: { scheme: "https", host: "harbour.ogygia.example", port: 443 }, verifiedBy: "host_transport" },
    admission: { trusted: true, ruleId: "ogygia_board", policyHash: "a".repeat(64), trustRevision: "3", collectionRevision: "2" } }) },
    projection: { unresolvedCount: 0, earliestUnresolvedId: null, restriction: "normal", reasons: [] } });
  act(() => root.stores.safety.setState({ normal: true }));
  const p = mount();
  expect(p.disc().getAttribute("aria-label"), "TRUSTED_OPEN_DELIVERY_IS_RECORDING").toBe("Chat policy: recording input");
});

test("a refresh's first page does not bring an accepted input back to review", () => {
  const decided = { occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    verdict_1: { kind: "safe_decision", id: "verdict_1", sequence: "9", observedAt: at, turnId: "voyage", bindingId: "binding_1", occurrenceId: "occ_fetch",
      detailPruned: false, session, requestId: "req_ogygia", principalId: "odysseus", verdict: "safe", channel: "owner_history" } as SafetyRecord };
  evidence({ records: decided, projection: { unresolvedCount: 0, earliestUnresolvedId: null, restriction: "normal", reasons: [] } });
  const p = mount();
  p.open();
  expect(p.view.container.querySelector('[data-policy-slot="review"] [data-safety-trigger]')).toBeNull();
  // The refresh's first page holds the input but not yet its verdict.
  act(() => root.stores.safety.setState({ status: "partial", records: { occ_fetch: decided.occ_fetch } }));
  expect(p.view.container.querySelector('[data-policy-slot="review"] [data-safety-trigger="occ_fetch"]'), "PARTIAL_PAGE_KEEPS_THE_COMPLETE_HISTORY").toBeNull();
});

test("an open exposure in an ended epoch is not recording: no delivery is left to wait for", () => {
  evidence({ records: { occ_fetch: occurrence("occ_fetch", { exposure: "open" }) }, projection: { unresolvedCount: 1,
    coverage: { detectorVersion: 1, state: "complete", epochs: [{ ...epoch, endSequence: "8" }], exclusions: [] } } });
  const p = mount();
  expect(p.disc().getAttribute("aria-label"), "ENDED_EPOCH_IS_NOT_RECORDING").toBe("Chat policy: 1 input to review");
});

test("a step mark keeps its accepted state through a refresh's first page", () => {
  const call = { id: "tool_a", name: "WebFetch", inputJson: "{}", input: {}, output: "notice", status: "complete" as const };
  act(() => root.stores.chat.setState({ activeSessionId: "ithaca", buffers: { ithaca: { messages: [{ id: "m1", turnId: "voyage", role: "assistant", content: "", isStreaming: false, timestamp: at, toolCalls: [call], parts: [{ kind: "tool", toolIndex: 0 }] }] as never, isStreaming: false, askUser: null, lastTouched: at } } }));
  const decided = { occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    verdict_1: { kind: "safe_decision", id: "verdict_1", sequence: "9", observedAt: at, turnId: "voyage", bindingId: "binding_1", occurrenceId: "occ_fetch",
      detailPruned: false, session, requestId: "req_ogygia", principalId: "odysseus", verdict: "safe", channel: "owner_history" } as SafetyRecord };
  evidence({ records: decided, projection: { unresolvedCount: 0, earliestUnresolvedId: null, restriction: "normal", reasons: [] } });
  const view = render(<BrainUiProvider root={root}><ToolSafetyIndicator turnId="voyage" toolCalls={[call]} /></BrainUiProvider>);
  const mark = () => view.container.querySelector("[data-safety-indicator] button")!;
  expect(mark().getAttribute("aria-label")).toBe("Input accepted by you · Opens chat policy");
  act(() => root.stores.safety.setState({ status: "partial", records: { occ_fetch: decided.occ_fetch } }));
  expect(mark().getAttribute("aria-label"), "PARTIAL_PAGE_KEEPS_THE_MARK").toBe("Input accepted by you · Opens chat policy");
});

test("before any complete read, each page of the first read is shown, so a disconnect mid-read keeps the newest evidence", () => {
  const first = { occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }) };
  act(() => root.stores.safety.setState({ supported: true, status: "partial", reason: null, identity: session, normal: false, revision: "9", records: first,
    capabilities: { ...SAFETY_READ_CAPABILITIES, review: true, readOnlyReason: null }, projection: projection({ unresolvedCount: 1 }) }));
  const p = mount();
  p.open();
  // Page two adds the fetch's verdict and a new input, then the socket drops before the last page.
  act(() => root.stores.safety.setState({ records: { ...first,
    verdict_1: { kind: "safe_decision", id: "verdict_1", sequence: "9", observedAt: at, turnId: "voyage", bindingId: "binding_1", occurrenceId: "occ_fetch",
      detailPruned: false, session, requestId: "req_ogygia", principalId: "odysseus", verdict: "safe", channel: "owner_history" } as SafetyRecord,
    occ_network: occurrence("occ_network", { source: "egress_connection" }) } }));
  act(() => root.stores.safety.setState({ status: "unavailable", reason: "disconnected" }));
  const queue = [...p.view.container.querySelectorAll<HTMLElement>('[data-policy-slot="review"] [data-safety-trigger]')].map(r => r.dataset.safetyTrigger);
  expect(queue, "FIRST_READ_SHOWS_ITS_NEWEST_PAGE").toEqual(["occ_network"]);
});
