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
import {
  createRef,
  startTransition,
  Suspense,
  use,
  useImperativeHandle,
  useState,
  type Ref,
} from "react";
import {
  SAFETY_READ_CAPABILITIES,
  type SafetyHistoryProjection,
  type SafetyRecord,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  ChatPolicyControl,
  ChatPolicyProvider,
  useChatPolicyController,
} from "../../src/components/chat/chat-policy.js";
import { ToolSafetyIndicator } from "../../src/components/chat/safety-indicator.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";

const session = { sessionId: "ithaca", historyOwnerId: "odysseus", historyGeneration: "1" };
const at = Date.UTC(2026, 6, 12, 4, 40);
const epoch = {
  id: "epoch_1",
  backendId: "claude",
  startSequence: "0",
  endSequence: null,
  mandatory: [],
  acknowledged: [],
  status: "complete" as const,
  reason: null,
};
function occurrence(
  id: string,
  patch: Partial<Extract<SafetyRecord, { kind: "occurrence" }>> = {},
): SafetyRecord {
  return {
    kind: "occurrence",
    id,
    sequence: String(id.length),
    observedAt: at,
    turnId: "voyage",
    bindingId: "binding_1",
    occurrenceId: id,
    detailPruned: false,
    epochId: "epoch_1",
    source: "web_fetch",
    operationId: null,
    signalId: null,
    exposureId: null,
    exposure: "finalized",
    summary: "Sailing notice",
    detector: "proxy_input",
    provenance: null,
    ...patch,
  } as SafetyRecord;
}
function projection(patch: Partial<SafetyHistoryProjection> = {}): SafetyHistoryProjection {
  return {
    session,
    evidenceRevision: "7",
    unresolvedCount: 2,
    earliestUnresolvedId: "occ_fetch",
    pendingCount: 0,
    restriction: "restricted",
    reasons: ["unresolved"],
    coverage: { detectorVersion: 1, state: "complete", epochs: [epoch], exclusions: [] },
    ...patch,
  };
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
  root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      // A restricted chat's panel also reads its Gmail allowances (#4212), which
      // google-standing.test.tsx covers: none here, and not review traffic.
      if (path.endsWith("/google/allowances")) return Response.json({ allowances: [] });
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path, body });
      if (path.endsWith("/safety/reviews/prepare") && holdPrepare) await holdPrepare;
      if (path.endsWith("/commit") && holdCommit) await holdCommit;
      if (path.endsWith("/commit") && commitLost) throw new TypeError("Network connection lost");
      if (path.endsWith("/safety/reviews/future/status")) return Response.json(null);
      if (path.endsWith("/safety/reviews/prepare"))
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: "req_ogygia",
            operationId: null,
            session,
            occurrenceId: body.occurrenceId,
            stage: "prepared",
            verdict: "unresolved",
            projection: null,
            reason: null,
          },
        });
      if (path.endsWith("/commit"))
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: "req_ogygia",
            operationId: "op_1",
            session,
            occurrenceId: body.occurrenceId,
            stage: "verdict_committed",
            verdict: "committed",
            projection: null,
            reason: null,
          },
        });
      return Response.json({});
    },
  });
  root.stores.chat.setState({
    activeSessionId: "ithaca",
    buffers: { ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at } },
  });
  root.authLock.state.setState({ phase: "active" } as never);
});

/** Two inputs: a fetch under a tool call, and a connection no tool step draws. */
function evidence(
  patch: {
    records?: Record<string, SafetyRecord>;
    projection?: Partial<SafetyHistoryProjection>;
    review?: boolean;
    originRules?: boolean;
    recipientRules?: boolean;
    readOnlyReason?: "owner_required" | "review_unavailable" | null;
  } = {},
) {
  const records = patch.records ?? {
    occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    occ_network: occurrence("occ_network_conn", {
      id: "occ_network",
      occurrenceId: "occ_network",
      source: "egress_connection",
      observedAt: at + 1000,
    }),
  };
  act(() =>
    root.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      identity: session,
      normal: false,
      revision: "7",
      records,
      capabilities: {
        ...SAFETY_READ_CAPABILITIES,
        review: patch.review ?? true,
        originRules: patch.originRules ?? false,
        recipientRules: patch.recipientRules ?? false,
        readOnlyReason: patch.readOnlyReason ?? null,
      },
      projection: projection(patch.projection),
    }),
  );
}

function Panel() {
  const controller = useChatPolicyController();
  return (
    <ChatPolicyProvider value={controller}>
      <ChatPolicyControl
        controller={controller}
        phone={false}
        onNewChat={() => {}}
        canShow={() => false}
        onShow={() => {}}
      />
    </ChatPolicyProvider>
  );
}
function mount() {
  const view = render(
    <BrainUiProvider root={root}>
      <Panel />
    </BrainUiProvider>,
  );
  const disc = () =>
    view.container.querySelector<HTMLButtonElement>('button[aria-controls="chat-policy-panel"]')!;
  const open = () =>
    act(() => {
      fireEvent.click(disc());
    });
  const row = (id: string) =>
    view.container.querySelector<HTMLElement>(`[data-safety-trigger="${id}"]`);
  return { view, disc, open, row };
}
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

test("the panel lists an input that no tool step draws, oldest first", () => {
  evidence();
  const p = mount();
  p.open();
  const rows = [
    ...p.view.container.querySelectorAll<HTMLElement>(
      '[data-policy-slot="review"] [data-safety-trigger]',
    ),
  ].map((r) => r.dataset.safetyTrigger);
  expect(rows, "PANEL_LISTS_EVERY_UNRESOLVED_INPUT_OLDEST_FIRST").toEqual([
    "occ_fetch",
    "occ_network",
  ]);
  expect(p.row("occ_network")!.textContent).toContain("Network input");
  expect(p.row("occ_network")!.textContent).toContain("could not identify which tool opened it");
});

test("Accept commits exactly one verdict through the reviewer, with the request body unchanged", async () => {
  evidence();
  const p = mount();
  p.open();
  act(() => {
    fireEvent.click(p.row("occ_fetch")!.querySelector<HTMLElement>("[data-accept]")!);
  });
  expect(p.row("occ_fetch")!.textContent).toContain(
    "Its content stays in the model's context. This gives no permission to send data.",
  );
  expect(requests, "CONFIRMATION_SENDS_NOTHING").toEqual([]);
  const confirm = [
    ...p.row("occ_fetch")!.querySelectorAll<HTMLElement>("button,[role=button]"),
  ].find((b) => b.textContent?.includes("Accept this input"))!;
  act(() => {
    fireEvent.click(confirm);
  });
  await flush();
  await flush();
  const body = {
    version: 1,
    session,
    occurrenceId: "occ_fetch",
    expectedEvidenceRevision: "7",
    verdict: "safe",
  };
  expect(requests, "ONE_PREPARE_ONE_COMMIT_SAME_BODY").toEqual([
    { path: "/api/sessions/ithaca/safety/reviews/prepare", body },
    { path: "/api/sessions/ithaca/safety/reviews/req_ogygia/commit", body },
  ]);
});

const unavailable: [string, Parameters<typeof evidence>[0], string][] = [
  [
    "an open exposure",
    {
      records: { occ_fetch: occurrence("occ_fetch", { exposure: "open" }) },
      projection: { unresolvedCount: 1 },
    },
    "Input is still arriving",
  ],
  [
    "pending recording",
    { projection: { pendingCount: 1 } },
    "Input is still being recorded. Accept will be available when recording finishes.",
  ],
  [
    "a failed recorder",
    { projection: { reasons: ["unresolved", "recording_failed"] } },
    "Recording failed. This chat stays restricted.",
  ],
  [
    "a reader who is not the owner",
    { review: false, readOnlyReason: "owner_required" },
    "Only the authenticated owner can accept this input.",
  ],
  [
    "a host with review disabled",
    { review: false, readOnlyReason: "review_unavailable" },
    "This host has not enabled safety reviews.",
  ],
];
for (const [name, patch, why] of unavailable)
  test(`Accept is unavailable with ${name}`, () => {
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
  expect(
    p.row("occ_fetch")!.querySelector("[data-accept]"),
    "ACCEPT_AVAILABLE_CONTROL",
  ).not.toBeNull();
});

test("one live region announces a settled state change once, and the UI never says Mark as safe", async () => {
  evidence();
  const p = mount();
  const live = () =>
    p.view.container.querySelectorAll('[role="status"][aria-live="polite"][data-chat-policy-live]');
  expect(live()).toHaveLength(1);
  expect(live()[0]!.textContent, "NO_ANNOUNCEMENT_ON_MOUNT").toBe("");
  // A refresh passes through unknown and back; only the settled state is spoken, once.
  const announced: string[] = [];
  const observer = new MutationObserver(() => {
    const text = live()[0]!.textContent ?? "";
    if (announced.at(-1) !== text) announced.push(text);
  });
  observer.observe(live()[0]!, { childList: true, characterData: true, subtree: true });
  act(() => root.stores.safety.setState({ status: "loading", projection: null, records: {} }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  evidence({
    records: { occ_network: occurrence("occ_network", { source: "egress_connection" }) },
    projection: { unresolvedCount: 1 },
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 1600)));
  observer.disconnect();
  expect(announced, "ANNOUNCES_THE_SETTLED_STATE_ONCE").toEqual(["Chat policy: 1 input to review"]);
  p.open();
  expect(p.view.container.textContent).not.toMatch(/Mark(ed)? (as )?safe/i);
});

const confirmAccept = (p: ReturnType<typeof mount>, id: string) => {
  act(() => {
    fireEvent.click(p.row(id)!.querySelector<HTMLElement>("[data-accept]")!);
  });
  const confirm = [...p.row(id)!.querySelectorAll<HTMLElement>("button,[role=button]")].find((b) =>
    b.textContent?.includes("Accept this input"),
  )!;
  act(() => {
    fireEvent.click(confirm);
  });
};

test("a review in flight survives closing the panel: the row drawn again offers no second Accept", async () => {
  evidence();
  let release!: () => void;
  holdPrepare = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  p.open();
  confirmAccept(p, "occ_fetch");
  await flush();
  expect(
    requests.map((r) => r.path),
    "PREPARE_SENT",
  ).toEqual(["/api/sessions/ithaca/safety/reviews/prepare"]);
  p.open(); // close
  expect(p.row("occ_fetch")).toBeNull();
  p.open(); // reopen while the prepare is held
  expect(
    p.row("occ_fetch")!.querySelector("[data-accept]"),
    "NO_SECOND_ACCEPT_WHILE_IN_FLIGHT",
  ).toBeNull();
  expect(p.row("occ_fetch")!.textContent).toContain("Recording your decision");
  release();
  await flush();
  await flush();
  expect(
    requests.map((r) => r.path),
    "ONE_PREPARE_ONE_COMMIT",
  ).toEqual([
    "/api/sessions/ithaca/safety/reviews/prepare",
    "/api/sessions/ithaca/safety/reviews/req_ogygia/commit",
  ]);
});

test("an unknown result stays visible on the accepted input when a live verdict moved it first", async () => {
  evidence();
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  commitLost = true;
  const p = mount();
  p.open();
  confirmAccept(p, "occ_fetch");
  await flush();
  await flush();
  expect(requests.map((r) => r.path).at(-1), "COMMIT_IN_FLIGHT").toBe(
    "/api/sessions/ithaca/safety/reviews/req_ogygia/commit",
  );
  // The live verdict arrives while the commit's own response is in flight.
  const state = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: {
        ...state.records,
        verdict_1: {
          kind: "safe_decision",
          id: "verdict_1",
          sequence: "9",
          observedAt: at,
          turnId: "voyage",
          bindingId: "binding_1",
          occurrenceId: "occ_fetch",
          detailPruned: false,
          session,
          requestId: "req_other",
          principalId: "odysseus",
          verdict: "safe",
          channel: "owner_history",
        } as SafetyRecord,
      },
      projection: projection({ unresolvedCount: 1 }),
      revision: "9",
    }),
  );
  release();
  await flush();
  await flush();
  const accepted = p.view.container.querySelector<HTMLDetailsElement>("[data-policy-accepted]")!;
  act(() => {
    accepted.open = true;
    accepted.dispatchEvent(new Event("toggle"));
  });
  const row = p.row("occ_fetch")!;
  expect(row.closest("[data-policy-accepted]"), "MOVED_TO_ACCEPTED").not.toBeNull();
  expect(row.textContent, "UNKNOWN_RESULT_STAYS_VISIBLE").toContain("The result is unknown");
  expect(
    [...row.querySelectorAll<HTMLElement>("button,[role=button]")].some((b) =>
      b.textContent?.includes("Refresh safety evidence"),
    ),
  ).toBe(true);
});

test("focus moves to the next input and comes back to it after the commit's own refresh redraws the rows", async () => {
  evidence();
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  p.open();
  confirmAccept(p, "occ_fetch");
  await flush();
  await flush();
  // The live verdict lands first: the input leaves the queue and focus moves on.
  const state = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: {
        ...state.records,
        verdict_1: {
          kind: "safe_decision",
          id: "verdict_1",
          sequence: "9",
          observedAt: at,
          turnId: "voyage",
          bindingId: "binding_1",
          occurrenceId: "occ_fetch",
          detailPruned: false,
          session,
          requestId: "req_ogygia",
          principalId: "odysseus",
          verdict: "safe",
          channel: "owner_history",
        } as SafetyRecord,
      },
      projection: projection({ unresolvedCount: 1 }),
      revision: "9",
    }),
  );
  const next = () => p.row("occ_network")!.querySelector<HTMLElement>("[data-accept]");
  expect(document.activeElement, "FOCUS_MOVES_TO_THE_NEXT_INPUT").toBe(next());
  // Then the commit response asks for a fresh read, which redraws the rows.
  const tick = root.stores.safety.getState().refreshTick;
  release();
  await flush();
  await flush();
  expect(root.stores.safety.getState().refreshTick, "POST_COMMIT_READ_REQUESTED").toBeGreaterThan(
    tick,
  );
  const live = root.stores.safety.getState();
  act(() => root.stores.safety.setState({ status: "loading", projection: null, records: {} }));
  expect(next(), "THE_READ_REDRAWS_THE_ROW_WITHOUT_ACCEPT").toBeNull();
  act(() =>
    root.stores.safety.setState({
      status: "ready",
      projection: live.projection,
      records: live.records,
    }),
  );
  expect(document.activeElement, "FOCUS_RETURNS_TO_THE_NEXT_INPUT_AFTER_THE_READ").toBe(next());
});

test("an open delivery trusted at admission is recording, though the host leaves it out of the count", () => {
  evidence({
    records: {
      occ_fetch: occurrence("occ_fetch", {
        exposure: "open",
        detector: "proxy_input",
        provenance: {
          kind: "web_origin",
          origin: { scheme: "https", host: "harbour.ogygia.example", port: 443 },
          verifiedBy: "host_transport",
        },
        admission: {
          trusted: true,
          ruleId: "ogygia_board",
          policyHash: "a".repeat(64),
          trustRevision: "3",
          collectionRevision: "2",
        },
      }),
    },
    projection: {
      unresolvedCount: 0,
      earliestUnresolvedId: null,
      restriction: "normal",
      reasons: [],
    },
  });
  act(() => root.stores.safety.setState({ normal: true }));
  const p = mount();
  expect(p.disc().getAttribute("aria-label"), "TRUSTED_OPEN_DELIVERY_IS_RECORDING").toBe(
    "Chat policy: recording input",
  );
});

test("a refresh's first page does not bring an accepted input back to review", () => {
  const decided = {
    occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    verdict_1: {
      kind: "safe_decision",
      id: "verdict_1",
      sequence: "9",
      observedAt: at,
      turnId: "voyage",
      bindingId: "binding_1",
      occurrenceId: "occ_fetch",
      detailPruned: false,
      session,
      requestId: "req_ogygia",
      principalId: "odysseus",
      verdict: "safe",
      channel: "owner_history",
    } as SafetyRecord,
  };
  evidence({
    records: decided,
    projection: {
      unresolvedCount: 0,
      earliestUnresolvedId: null,
      restriction: "normal",
      reasons: [],
    },
  });
  const p = mount();
  p.open();
  expect(
    p.view.container.querySelector('[data-policy-slot="review"] [data-safety-trigger]'),
  ).toBeNull();
  // The refresh's first page holds the input but not yet its verdict.
  act(() =>
    root.stores.safety.setState({ status: "partial", records: { occ_fetch: decided.occ_fetch } }),
  );
  expect(
    p.view.container.querySelector('[data-policy-slot="review"] [data-safety-trigger="occ_fetch"]'),
    "PARTIAL_PAGE_KEEPS_THE_COMPLETE_HISTORY",
  ).toBeNull();
});

test("an open exposure in an ended epoch is not recording: no delivery is left to wait for", () => {
  evidence({
    records: { occ_fetch: occurrence("occ_fetch", { exposure: "open" }) },
    projection: {
      unresolvedCount: 1,
      coverage: {
        detectorVersion: 1,
        state: "complete",
        epochs: [{ ...epoch, endSequence: "8" }],
        exclusions: [],
      },
    },
  });
  const p = mount();
  expect(p.disc().getAttribute("aria-label"), "ENDED_EPOCH_IS_NOT_RECORDING").toBe(
    "Chat policy: 1 input to review",
  );
});

test("a step mark keeps its accepted state through a refresh's first page", () => {
  const call = {
    id: "tool_a",
    name: "WebFetch",
    inputJson: "{}",
    input: {},
    output: "notice",
    status: "complete" as const,
  };
  act(() =>
    root.stores.chat.setState({
      activeSessionId: "ithaca",
      buffers: {
        ithaca: {
          messages: [
            {
              id: "m1",
              turnId: "voyage",
              role: "assistant",
              content: "",
              isStreaming: false,
              timestamp: at,
              toolCalls: [call],
              parts: [{ kind: "tool", toolIndex: 0 }],
            },
          ] as never,
          isStreaming: false,
          askUser: null,
          lastTouched: at,
        },
      },
    }),
  );
  const decided = {
    occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    verdict_1: {
      kind: "safe_decision",
      id: "verdict_1",
      sequence: "9",
      observedAt: at,
      turnId: "voyage",
      bindingId: "binding_1",
      occurrenceId: "occ_fetch",
      detailPruned: false,
      session,
      requestId: "req_ogygia",
      principalId: "odysseus",
      verdict: "safe",
      channel: "owner_history",
    } as SafetyRecord,
  };
  evidence({
    records: decided,
    projection: {
      unresolvedCount: 0,
      earliestUnresolvedId: null,
      restriction: "normal",
      reasons: [],
    },
  });
  const view = render(
    <BrainUiProvider root={root}>
      <ToolSafetyIndicator turnId="voyage" toolCalls={[call]} />
    </BrainUiProvider>,
  );
  const mark = () => view.container.querySelector("[data-safety-indicator] button")!;
  expect(mark().getAttribute("aria-label")).toBe("Input accepted by you · Opens chat policy");
  act(() =>
    root.stores.safety.setState({ status: "partial", records: { occ_fetch: decided.occ_fetch } }),
  );
  expect(mark().getAttribute("aria-label"), "PARTIAL_PAGE_KEEPS_THE_MARK").toBe(
    "Input accepted by you · Opens chat policy",
  );
});

test("a step mark rendered and then discarded never becomes the held verdict (#5265)", async () => {
  const call = (id: string) => ({
    id,
    name: "WebFetch",
    inputJson: "{}",
    input: {},
    output: "notice",
    status: "complete" as const,
  });
  const decided = {
    occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    verdict_1: {
      kind: "safe_decision",
      id: "verdict_1",
      sequence: "9",
      observedAt: at,
      turnId: "voyage",
      bindingId: "binding_1",
      occurrenceId: "occ_fetch",
      detailPruned: false,
      session,
      requestId: "req_ogygia",
      principalId: "odysseus",
      verdict: "safe",
      channel: "owner_history",
    } as SafetyRecord,
  };
  const open = occurrence("occ_cyclops", { entry: { kind: "tool", toolUseId: "tool_b" } });
  evidence({ records: { ...decided, occ_cyclops: open }, projection: { unresolvedCount: 1 } });
  const never = new Promise<never>(() => {});
  /** Suspends the render it is in, so React discards that render and keeps the committed one. */
  function Hold({ hold }: { hold: boolean }) {
    if (hold) use(never);
    return null;
  }
  type Show = (next: { calls: ReturnType<typeof call>[]; hold: boolean }) => void;
  function Step({ handle }: { handle: Ref<Show> }) {
    const [state, set] = useState({ calls: [call("tool_a")], hold: false });
    useImperativeHandle(handle, () => set, []);
    return (
      <>
        <ToolSafetyIndicator turnId="voyage" toolCalls={state.calls} />
        <Hold hold={state.hold} />
      </>
    );
  }
  const show = createRef<Show>();
  const view = render(
    <BrainUiProvider root={root}>
      <Suspense fallback={null}>
        <Step handle={show} />
      </Suspense>
    </BrainUiProvider>,
  );
  const mark = () => view.container.querySelector<HTMLElement>("[data-safety-indicator]")!;
  expect(mark().dataset.occurrences).toBe("occ_fetch");
  // A transition draws tool_b's step under a complete read, then suspends: the render is discarded.
  await act(async () =>
    startTransition(() => show.current!({ calls: [call("tool_b")], hold: true })),
  );
  expect(mark().dataset.occurrences).toBe("occ_fetch");
  // A refresh's first page: the committed step keeps its own complete read, not the discarded one.
  await act(async () =>
    root.stores.safety.setState({ status: "partial", records: { occ_fetch: decided.occ_fetch } }),
  );
  expect(mark().dataset.occurrences, "DISCARDED_RENDER_IS_NOT_HELD").toBe("occ_fetch");
  expect(mark().querySelector("button")!.getAttribute("aria-label")).toBe(
    "Input accepted by you · Opens chat policy",
  );
});

test("before any complete read, each page of the first read is shown, so a disconnect mid-read keeps the newest evidence", () => {
  const first = {
    occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
  };
  act(() =>
    root.stores.safety.setState({
      supported: true,
      status: "partial",
      reason: null,
      identity: session,
      normal: false,
      revision: "9",
      records: first,
      capabilities: { ...SAFETY_READ_CAPABILITIES, review: true, readOnlyReason: null },
      projection: projection({ unresolvedCount: 1 }),
    }),
  );
  const p = mount();
  p.open();
  // Page two adds the fetch's verdict and a new input, then the socket drops before the last page.
  act(() =>
    root.stores.safety.setState({
      records: {
        ...first,
        verdict_1: {
          kind: "safe_decision",
          id: "verdict_1",
          sequence: "9",
          observedAt: at,
          turnId: "voyage",
          bindingId: "binding_1",
          occurrenceId: "occ_fetch",
          detailPruned: false,
          session,
          requestId: "req_ogygia",
          principalId: "odysseus",
          verdict: "safe",
          channel: "owner_history",
        } as SafetyRecord,
        occ_network: occurrence("occ_network", { source: "egress_connection" }),
      },
    }),
  );
  act(() => root.stores.safety.setState({ status: "unavailable", reason: "disconnected" }));
  const queue = [
    ...p.view.container.querySelectorAll<HTMLElement>(
      '[data-policy-slot="review"] [data-safety-trigger]',
    ),
  ].map((r) => r.dataset.safetyTrigger);
  expect(queue, "FIRST_READ_SHOWS_ITS_NEWEST_PAGE").toEqual(["occ_network"]);
});

test("a safety review settling after switching chats preserves session B's outcomes and retains session A's outcomes on return (#5142)", async () => {
  const sessionB = { sessionId: "scheria", historyOwnerId: "odysseus", historyGeneration: "1" };
  let releaseSessionA!: () => void;
  const holdSessionA = new Promise<void>((resolve) => {
    releaseSessionA = resolve;
  });
  let failSessionBCommit = false;
  root.dispose();
  root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path, body });
      const reqSession = body?.session ?? session;
      if (path.endsWith("/safety/reviews/prepare")) {
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: `req_${reqSession.sessionId}`,
            operationId: null,
            session: reqSession,
            occurrenceId: body.occurrenceId,
            stage: "prepared",
            verdict: "unresolved",
            projection: null,
            reason: null,
          },
        });
      }
      if (path.endsWith("/commit")) {
        if (reqSession.sessionId === "ithaca") {
          await holdSessionA;
          throw new TypeError("Network connection lost in Ithaca");
        }
        if (failSessionBCommit) throw new TypeError("Network connection lost in Scheria");
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: `req_${reqSession.sessionId}`,
            operationId: "op_b",
            session: reqSession,
            occurrenceId: body.occurrenceId,
            stage: "verdict_committed",
            verdict: "committed",
            projection: null,
            reason: null,
          },
        });
      }
      return Response.json({});
    },
  });
  const setSessionA = (records?: Record<string, SafetyRecord>, unresolvedCount = 2) => {
    act(() => {
      root.stores.chat.setState({
        activeSessionId: "ithaca",
        buffers: {
          ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
          scheria: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
        },
      });
      root.stores.safety.setState({
        supported: true,
        status: "ready",
        reason: null,
        identity: session,
        normal: false,
        revision: "7",
        historyScopeKey: "ithaca:1",
        records: records ?? {
          occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
          occ_network: occurrence("occ_network", {
            source: "egress_connection",
            observedAt: at + 1000,
          }),
        },
        capabilities: { ...SAFETY_READ_CAPABILITIES, review: true, readOnlyReason: null },
        projection: projection({ unresolvedCount }),
      });
    });
  };
  const setSessionB = () => {
    act(() => {
      root.stores.chat.setState({ activeSessionId: "scheria" });
      root.stores.safety.setState({
        supported: true,
        status: "ready",
        reason: null,
        identity: sessionB,
        normal: false,
        revision: "3",
        historyScopeKey: "scheria:1",
        records: {
          // Same occurrence id as session A plus a distinct id: tests both
          // cross-scope reuse of ReviewRow and isolated scope outcome maps.
          occ_fetch: occurrence("occ_fetch", { turnId: "phaiakia", observedAt: at + 2000 }),
          occ_scheria: occurrence("occ_scheria", { turnId: "phaiakia", observedAt: at + 3000 }),
        },
        capabilities: { ...SAFETY_READ_CAPABILITIES, review: true, readOnlyReason: null },
        projection: projection({
          session: sessionB,
          evidenceRevision: "3",
          unresolvedCount: 2,
          earliestUnresolvedId: "occ_fetch",
        }),
      });
    });
  };

  root.authLock.state.setState({ phase: "active" } as never);
  setSessionA();
  const p = mount();
  p.open();

  // Start a review in session A (commit held in flight).
  confirmAccept(p, "occ_fetch");
  await flush();
  await flush();
  expect(requests.map((r) => r.path).at(-1)).toBe(
    "/api/sessions/ithaca/safety/reviews/req_ithaca/commit",
  );

  // Switch to session B while session A's review is in flight, then record a
  // real outcome in session B on occ_scheria and on occ_fetch.
  setSessionB();
  failSessionBCommit = true;
  confirmAccept(p, "occ_scheria");
  await flush();
  await flush();
  expect(p.row("occ_scheria")!.textContent, "SESSION_B_OUTCOME_RECORDED").toContain(
    "The result is unknown",
  );

  // Also test session B's occ_fetch row (same occurrence id as session A): its
  // reviewer must report into session B's scope, not session A's stale scope.
  confirmAccept(p, "occ_fetch");
  await flush();
  await flush();
  expect(p.row("occ_fetch")!.textContent, "SESSION_B_SAME_ID_OUTCOME_VISIBLE").toContain(
    "The result is unknown",
  );
  expect(p.row("occ_scheria")!.textContent, "SESSION_B_OTHER_OUTCOME_PRESERVED").toContain(
    "The result is unknown",
  );

  // Release session A's held commit and verify session B's outcomes stay intact.
  releaseSessionA();
  await flush();
  await flush();
  expect(p.row("occ_scheria")!.textContent, "SESSION_B_OUTCOME_INTACT_AFTER_A_SETTLES").toContain(
    "The result is unknown",
  );
  expect(
    p.row("occ_fetch")!.textContent,
    "SESSION_B_FETCH_OUTCOME_INTACT_AFTER_A_SETTLES",
  ).toContain("The result is unknown");

  // Switch back to session A: session A's outcome recorded when its review
  // cancelled/settled must still be preserved for session A.
  setSessionA();
  expect(p.row("occ_fetch")!.textContent, "SESSION_A_OUTCOME_RETAINED_ON_RETURN").toContain(
    "the result is unknown",
  );
});

test("prepareFuture resolving after scope change does not leak prepared rule state into the new scope (#5142)", async () => {
  const sessionB = { sessionId: "scheria", historyOwnerId: "odysseus", historyGeneration: "1" };
  let releaseFuture!: () => void;
  const holdFuture = new Promise<void>((resolve) => {
    releaseFuture = resolve;
  });
  root.dispose();
  root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path, body });
      if (path.endsWith("/safety/reviews/future/prepare")) {
        await holdFuture;
        return Response.json({
          version: 1,
          requestId: "req_future_ithaca",
          session,
          occurrenceId: body.occurrenceId,
          rule: { requestId: "req_future_ithaca", operationId: null, currentRule: "absent" },
          review: {
            reviewId: "rev_ithaca",
            reviewedBytesHash: "a".repeat(64),
            diff: "+ allow https://harbour.ogygia.example:443",
          },
        });
      }
      return Response.json({});
    },
  });
  const originProv = {
    kind: "web_origin" as const,
    origin: { scheme: "https" as const, host: "harbour.ogygia.example", port: 443 },
    verifiedBy: "host_transport" as const,
  };
  root.authLock.state.setState({ phase: "active" } as never);
  act(() => {
    root.stores.chat.setState({
      activeSessionId: "ithaca",
      buffers: {
        ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
        scheria: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
      },
    });
    root.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      identity: session,
      normal: false,
      revision: "7",
      historyScopeKey: "ithaca:1",
      records: { occ_fetch: occurrence("occ_fetch", { provenance: originProv }) },
      capabilities: {
        ...SAFETY_READ_CAPABILITIES,
        review: true,
        originRules: true,
        readOnlyReason: null,
      },
      projection: projection({ unresolvedCount: 1 }),
    });
  });

  const p = mount();
  p.open();
  act(() => {
    fireEvent.click(p.row("occ_fetch")!.querySelector<HTMLElement>("[data-accept]")!);
  });
  const checkbox = p.row("occ_fetch")!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  act(() => {
    fireEvent.click(checkbox);
  });
  const reviewRule = [
    ...p.row("occ_fetch")!.querySelectorAll<HTMLElement>("button,[role=button]"),
  ].find((b) => b.textContent?.includes("Review rule"))!;
  act(() => {
    fireEvent.click(reviewRule);
  });
  await flush();

  // Switch to session B with the same occurrence id while future prepare is in flight.
  act(() => {
    root.stores.chat.setState({ activeSessionId: "scheria" });
    root.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      identity: sessionB,
      normal: false,
      revision: "3",
      historyScopeKey: "scheria:1",
      records: {
        occ_fetch: occurrence("occ_fetch", { turnId: "phaiakia", provenance: originProv }),
      },
      capabilities: {
        ...SAFETY_READ_CAPABILITIES,
        review: true,
        originRules: true,
        readOnlyReason: null,
      },
      projection: projection({ session: sessionB, evidenceRevision: "3", unresolvedCount: 1 }),
    });
  });
  releaseFuture();
  await flush();
  await flush();

  // Session B's row must stay clean and still offer Accept (not Ithaca's prepared diff).
  expect(p.row("occ_fetch")!.textContent).not.toContain(
    "+ allow https://harbour.ogygia.example:443",
  );
  expect(
    p.row("occ_fetch")!.querySelector("[data-accept]"),
    "SESSION_B_ROW_NOT_POLLUTED_BY_STALE_PREPARE",
  ).not.toBeNull();
});

test("an in-flight ReviewRow settling asynchronously after a scope change does not overwrite the active scope's outcomes and retains its own scope's outcome on return (#5142)", async () => {
  let releaseScopeA!: () => void;
  const holdScopeA = new Promise<void>((resolve) => {
    releaseScopeA = resolve;
  });
  root.dispose();
  root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path.endsWith("/safety/reviews/prepare")) {
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: `req_${body.occurrenceId}`,
            operationId: null,
            session,
            occurrenceId: body.occurrenceId,
            stage: "prepared",
            verdict: "unresolved",
            projection: null,
            reason: null,
          },
        });
      }
      if (path.endsWith("/commit")) {
        if (body.occurrenceId === "occ_ithaca") await holdScopeA;
        throw new TypeError("Network connection lost");
      }
      return Response.json({});
    },
  });
  const openScope = (historyScopeKey: string, occId: string) => {
    act(() => {
      root.stores.chat.setState({
        activeSessionId: "ithaca",
        buffers: { ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at } },
      });
      root.stores.safety.setState({
        supported: true,
        status: "ready",
        reason: null,
        identity: session,
        normal: false,
        revision: "7",
        historyScopeKey,
        records: { [occId]: occurrence(occId) },
        capabilities: { ...SAFETY_READ_CAPABILITIES, review: true, readOnlyReason: null },
        projection: projection({ unresolvedCount: 1, earliestUnresolvedId: occId }),
      });
    });
  };
  root.authLock.state.setState({ phase: "active" } as never);
  openScope("ithaca:1", "occ_ithaca");
  const p = mount();
  p.open();

  // Start commit on occ_ithaca in scope A and hold it in flight.
  confirmAccept(p, "occ_ithaca");
  await flush();
  await flush();

  // Switch to scope B (historyScopeKey changes; activeSessionId/identity/revision
  // stay ready so scope A's unmounted busy reviewer stays alive until releaseScopeA).
  openScope("ithaca:2", "occ_scheria");
  confirmAccept(p, "occ_scheria");
  await flush();
  await flush();
  expect(p.row("occ_scheria")!.textContent, "SCOPE_B_OUTCOME_RECORDED").toContain(
    "The result is unknown",
  );

  // NOW release scope A's in-flight commit: its reviewer settles into scope A's
  // report closure and must NOT overwrite scope B's active outcome. Close and
  // reopen the panel so ReviewRow reads outcomes from ChatPolicyControl state
  // (not only its mounted local state).
  releaseScopeA();
  await flush();
  await flush();
  p.open(); // close
  p.open(); // reopen
  expect(
    p.row("occ_scheria")!.textContent,
    "SCOPE_B_OUTCOME_PRESERVED_WHEN_SCOPE_A_SETTLES",
  ).toContain("The result is unknown");
  expect(
    p.row("occ_scheria")!.querySelector("[data-accept]"),
    "SCOPE_B_OFFERS_NO_SECOND_ACCEPT",
  ).toBeNull();

  // Switching back to scope A retains scope A's settled outcome.
  openScope("ithaca:1", "occ_ithaca");
  expect(p.row("occ_ithaca")!.textContent, "SCOPE_A_OUTCOME_RETAINED_ON_RETURN").toContain(
    "The result is unknown",
  );
});

test("switching from session B to session A and back to session B while session A's review cancels preserves session B's outcomes (#5142)", async () => {
  const sessionB = { sessionId: "scheria", historyOwnerId: "odysseus", historyGeneration: "1" };
  let releaseSessionA!: () => void;
  const holdSessionA = new Promise<void>((resolve) => {
    releaseSessionA = resolve;
  });
  root.dispose();
  root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const reqSession = body?.session ?? session;
      if (path.endsWith("/safety/reviews/prepare")) {
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: `req_${reqSession.sessionId}`,
            operationId: null,
            session: reqSession,
            occurrenceId: body.occurrenceId,
            stage: "prepared",
            verdict: "unresolved",
            projection: null,
            reason: null,
          },
        });
      }
      if (path.endsWith("/commit")) {
        if (reqSession.sessionId === "ithaca") await holdSessionA;
        throw new TypeError("Network connection lost");
      }
      return Response.json({});
    },
  });
  const openSessionA = () => {
    act(() => {
      root.stores.chat.setState({
        activeSessionId: "ithaca",
        buffers: {
          ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
          scheria: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
        },
      });
      root.stores.safety.setState({
        supported: true,
        status: "ready",
        reason: null,
        identity: session,
        normal: false,
        revision: "7",
        historyScopeKey: "ithaca:1",
        records: { occ_ithaca: occurrence("occ_ithaca") },
        capabilities: { ...SAFETY_READ_CAPABILITIES, review: true, readOnlyReason: null },
        projection: projection({ unresolvedCount: 1, earliestUnresolvedId: "occ_ithaca" }),
      });
    });
  };
  const openSessionB = () => {
    act(() => {
      root.stores.chat.setState({
        activeSessionId: "scheria",
        buffers: {
          ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
          scheria: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
        },
      });
      root.stores.safety.setState({
        supported: true,
        status: "ready",
        reason: null,
        identity: sessionB,
        normal: false,
        revision: "3",
        historyScopeKey: "scheria:1",
        records: { occ_scheria: occurrence("occ_scheria", { turnId: "phaiakia" }) },
        capabilities: { ...SAFETY_READ_CAPABILITIES, review: true, readOnlyReason: null },
        projection: projection({
          session: sessionB,
          evidenceRevision: "3",
          unresolvedCount: 1,
          earliestUnresolvedId: "occ_scheria",
        }),
      });
    });
  };
  root.authLock.state.setState({ phase: "active" } as never);
  openSessionB();
  const p = mount();
  p.open();
  confirmAccept(p, "occ_scheria");
  await flush();
  await flush();
  expect(p.row("occ_scheria")!.textContent, "SESSION_B_INITIAL_OUTCOME").toContain(
    "The result is unknown",
  );

  // Switch to session A, start a review, then switch back to session B (cancelling
  // session A's review into session A's scope as the active session becomes B).
  openSessionA();
  confirmAccept(p, "occ_ithaca");
  await flush();
  await flush();
  openSessionB();
  releaseSessionA();
  await flush();
  await flush();

  expect(p.row("occ_scheria")!.textContent, "SESSION_B_PRESERVED_AFTER_A_CANCEL_SETTLES").toContain(
    "The result is unknown",
  );
  openSessionA();
  expect(p.row("occ_ithaca")!.textContent, "SESSION_A_PRESERVED_ON_RETURN").toContain(
    "the result is unknown",
  );
});

test("a streamed flush that rebuilds a step's tool list renders its mark once, setting no state (#5265)", async () => {
  const call = {
    id: "tool_a",
    name: "WebFetch",
    inputJson: "{}",
    input: {},
    output: "notice",
    status: "complete" as const,
  };
  evidence({
    records: {
      occ_fetch: occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } }),
    },
    projection: { unresolvedCount: 1 },
  });
  type Flush = () => void;
  function Step({ handle }: { handle: Ref<Flush> }) {
    // Each flush hands the step a new array of the same calls, as a streamed transcript does.
    const [calls, set] = useState([call]);
    useImperativeHandle(handle, () => () => set([call]), []);
    return <ToolSafetyIndicator turnId="voyage" toolCalls={calls} />;
  }
  const flush = createRef<Flush>();
  const view = render(
    <BrainUiProvider root={root}>
      <Step handle={flush} />
    </BrainUiProvider>,
  );
  expect(view.container.querySelector("[data-safety-indicator]")).not.toBeNull();
  // The mark reads the auth epoch once per render of its body.
  const epoch = root.authLock.epoch;
  let renders = 0;
  root.authLock.epoch = () => {
    renders++;
    return epoch();
  };
  try {
    for (let i = 0; i < 10; i++) await act(async () => flush.current!());
    expect(renders, "ONE_RENDER_PER_FLUSH").toBe(10);
  } finally {
    root.authLock.epoch = epoch;
  }
});

test("when future rules are unavailable, Accept shows only single-input confirmation (#4436)", async () => {
  const proxied = {
    occ_fetch: occurrence("occ_fetch", {
      detector: "proxy_input",
      provenance: {
        kind: "web_origin",
        origin: { scheme: "https", host: "ithaca.invalid", port: 443 },
        verifiedBy: "host_transport",
      },
    }),
  };
  evidence({
    records: proxied,
    projection: { unresolvedCount: 1 },
    originRules: false,
    recipientRules: false,
  });
  const unavailable = mount();
  unavailable.open();
  act(() => {
    fireEvent.click(unavailable.row("occ_fetch")!.querySelector<HTMLElement>("[data-accept]")!);
  });
  expect(unavailable.row("occ_fetch")!.textContent).toContain("Accept this input");
  expect(
    unavailable.row("occ_fetch")!.textContent,
    "NO_FUTURE_RULE_OPTION_WHEN_UNAVAILABLE",
  ).not.toContain("Also trust");
  cleanup();

  evidence({
    records: proxied,
    projection: { unresolvedCount: 1 },
    originRules: true,
    recipientRules: true,
  });
  const available = mount();
  available.open();
  await flush();
  act(() => {
    fireEvent.click(available.row("occ_fetch")!.querySelector<HTMLElement>("[data-accept]")!);
  });
  expect(available.row("occ_fetch")!.textContent).toContain(
    "Also trust https://ithaca.invalid:443 from now on",
  );
});
