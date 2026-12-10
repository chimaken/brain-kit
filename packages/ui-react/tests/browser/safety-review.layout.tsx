/// <reference types="@vitest/browser-playwright" />
/**
 * Reviewing a chat's inputs from the chat policy panel (D59), in real
 * Chromium against the real owner HTTP and WS stack. The disc opens the
 * panel; a step's mark opens it at that step's inputs; every Accept is one
 * explicit verdict through the reviewer, and nothing is accepted in bulk.
 */
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { commands, page, userEvent } from "vitest/browser";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import {
  ChatPolicyControl,
  ChatPolicyProvider,
  useChatPolicyController,
} from "../../src/components/chat/chat-policy.js";
import { createSafetyClient } from "../../src/lib/safety-client.js";
import { ToolCallTimeline } from "../../src/components/chat/tool-call-timeline.js";
import { turnToolIndexBuilds } from "../../src/components/chat/turn-tool-index.js";
import { ASK_USER_CONTRACT, visibleToolName } from "@schlessera/brain-ui-sdk/client";
import { SAFETY_READ_CAPABILITIES } from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import type { ChatMessage } from "../../src/stores/chat-store.js";
import type { ClientMessage, SafetyPage, SafetyRecord } from "@schlessera/brain-ui-sdk/protocol";
let fixture: { id: string; url: string } | undefined,
  ui: BrainUiRoot | undefined,
  socket: WebSocket | undefined,
  renderer: Root | undefined,
  host: HTMLDivElement | undefined;
let safetyClient: ReturnType<typeof createSafetyClient> | undefined;
let styles: HTMLStyleElement;
const oldTheme = document.documentElement.dataset.theme,
  viewport = { width: innerWidth, height: innerHeight };
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(async () => {
  styles.remove();
  await page.viewport(viewport.width, viewport.height);
});
async function disposeView() {
  safetyClient?.dispose();
  safetyClient = undefined;
  if (renderer) flushSync(() => renderer!.unmount());
  renderer = undefined;
  ui?.dispose();
  ui = undefined;
  socket?.close();
  socket = undefined;
  host?.remove();
  host = undefined;
}
afterEach(async () => {
  statusBarrier = undefined;
  commitBarrier = undefined;
  await disposeView();
  if (fixture) await commands.safetyServer({ op: "stop", id: fixture.id });
  fixture = undefined;
  if (oldTheme === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = oldTheme;
});
const patch = (patch: Record<string, unknown> = {}) =>
  commands.safetyServer({ op: "set", id: fixture!.id, patch }) as Promise<{
    page: SafetyPage;
    commits: number;
    prepares: number;
    decisions: Array<{ occurrence_id: string }>;
  }>;
const noop = () => {};
const defaultMessage: ChatMessage = {
  id: "odysseus-answer",
  turnId: "voyage",
  role: "assistant",
  content: "Voyage notes retained.",
  isStreaming: false,
  timestamp: Date.UTC(2026, 6, 12, 10),
  toolCalls: [
    {
      id: "tool_a",
      name: "WebFetch",
      inputJson: "{}",
      input: { url: "https://example.com/odyssey" },
      output: "Odysseus voyage notes",
      status: "complete",
    },
    {
      id: "tool_c",
      name: "Grep",
      inputJson: "{}",
      input: { path: "workspaces/ithaca/voyage.md" },
      output: "Penelope voyage notes",
      status: "complete",
    },
  ],
  parts: [
    { kind: "tool", toolIndex: 0 },
    { kind: "tool", toolIndex: 1 },
    { kind: "text", text: "Voyage notes retained." },
  ],
};
let commitBarrier: ((result: { status: number; body: unknown }) => Promise<void>) | undefined;
let statusBarrier:
  | ((body: Record<string, unknown>, result: { status: number; body: unknown }) => Promise<void>)
  | undefined;

/** The disc, the panel and one message, as Chat composes them, without the rest of the page. */
function Harness({ message, phone }: { message: ChatMessage; phone: boolean }) {
  const controller = useChatPolicyController();
  const show = (_turn: string, id: string) => {
    const mark = [...document.querySelectorAll<HTMLElement>("[data-safety-indicator]")].find(
      (n) => n.dataset.occurrences?.split(" ").includes(id) && n.getClientRects().length > 0,
    );
    mark?.querySelector<HTMLElement>("button")?.focus();
  };
  return (
    <ChatPolicyProvider value={controller}>
      <div style={{ position: "relative", paddingTop: 56 }}>
        <ChatPolicyControl
          controller={controller}
          phone={phone}
          onNewChat={noop}
          canShow={() => true}
          onShow={show}
          style={{ position: "absolute", left: 16, top: 10 }}
        />
        <button type="button" style={{ position: "absolute", right: 16, top: 10 }}>
          Outside safety details
        </button>
        <MessageBubble
          message={message}
          journalVisible={false}
          onToolApproval={noop}
          onAskUserSubmit={noop}
          onAskUserCancel={noop}
          onAskUserListSubmit={noop}
        />
      </div>
    </ChatPolicyProvider>
  );
}

async function view(independentSocket = false, message = defaultMessage) {
  const f = fixture!;
  ui = createBrainUiRoot({
    storage: null,
    config: { backendUrl: f.url },
    request: async (url, init) => {
      if (!String(url).includes("/safety/reviews/")) return Response.json({ providers: [] });
      const result = (await patch({
        action: "request",
        path: new URL(url).pathname,
        body: init?.body,
      })) as unknown as { status: number; body: unknown };
      if (String(url).endsWith("/future/status") && statusBarrier)
        await statusBarrier(JSON.parse(String(init?.body)), result);
      if (String(url).endsWith("/commit") && commitBarrier) await commitBarrier(result);
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return Response.json(result.body, { status: result.status });
    },
  });
  const frames: unknown[] = [],
    sent: unknown[] = [];
  const current = ui;
  current.stores.chat.setState({
    activeSessionId: "ithaca",
    buffers: {
      ithaca: {
        messages: [message],
        isStreaming: false,
        askUser: null,
        lastTouched: message.timestamp,
      },
    },
  });
  current.stores.connection.getState().setWsStatus("connected");
  socket = new WebSocket(f.url.replace("http:", "ws:") + "/ws");
  const ws = socket;
  current.connection.send = (m: ClientMessage) => {
    sent.push(m);
    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(m));
    return true;
  };
  const client = (safetyClient = createSafetyClient(current, (m) => {
    sent.push(m);
    const target = independentSocket ? ws : socket;
    if (target?.readyState !== WebSocket.OPEN) return false;
    target.send(JSON.stringify(m));
    return true;
  }));
  ws.onopen = () =>
    ws.send(
      JSON.stringify({
        type: "client_hello",
        protocolRev: 5,
        capabilities: { sessionSafetyHistory: true, chatDeletion: true },
      }),
    );
  ws.onmessage = (e) => {
    frames.push(JSON.parse(String(e.data)));
    const parsed = parseServerMessage(String(e.data));
    if (!parsed.ok) throw new Error(parsed.error);
    client.frame(parsed.message);
  };
  host = document.createElement("div");
  host.dataset.readingColumn = "";
  host.style.maxWidth = "100%";
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={current}>
        <Harness message={message} phone={innerWidth < 480} />
      </BrainUiProvider>,
    ),
  );
  try {
    await expect
      .poll(() => current.stores.safety.getState().status, { timeout: 5000 })
      .toBe("ready");
  } catch (error) {
    throw new Error(
      `${String(error)} Frames:${JSON.stringify(frames)} Sent:${JSON.stringify(sent)} Safety:${JSON.stringify(current.stores.safety.getState())} Session:${current.stores.chat.getState().activeSessionId}`,
    );
  }
}
async function scene(
  width: number,
  theme: string,
  independentSocket = false,
  message = defaultMessage,
) {
  await page.viewport(width, 900);
  document.documentElement.dataset.theme = theme;
  fixture = (await commands.safetyServer({ op: "start" })) as typeof fixture;
  await view(independentSocket, message);
}
const message = defaultMessage;

const discIn = (root: ParentNode = host!) =>
  root.querySelector<HTMLButtonElement>('button[aria-controls="chat-policy-panel"]')!;
const panel = () => document.querySelector<HTMLElement>("[data-policy-panel]");
const rows = () => [...(panel()?.querySelectorAll<HTMLElement>("[data-safety-trigger]") ?? [])];
const rowWith = (text: string) => rows().find((e) => e.textContent?.includes(text))!;
/** The accepted history mounts its rows only while open; open it as the owner does. */
function history() {
  const d = panel()?.querySelector<HTMLDetailsElement>("[data-policy-accepted]") ?? null;
  if (d && !d.open)
    flushSync(() => {
      d.open = true;
      d.dispatchEvent(new Event("toggle"));
    });
  return d;
}
const rowById = (id: string) =>
  panel()?.querySelector<HTMLElement>(`[data-safety-trigger="${id}"]`) ??
  (history(), panel()?.querySelector<HTMLElement>(`[data-safety-trigger="${id}"]`) ?? null);
const marks = (root: ParentNode = host!) =>
  [...root.querySelectorAll<HTMLButtonElement>("[data-safety-indicator] > button")].filter(
    (b) => b.getClientRects().length > 0,
  );
const reviewCount = (b: HTMLElement) =>
  Number(/(\d+) inputs? to review/.exec(b.getAttribute("aria-label") ?? "")?.[1] ?? 0);
function markForTool() {
  return marks().find((b) => reviewCount(b) === 2)!;
}
async function openPanel(disc = discIn()) {
  await userEvent.click(disc);
  await expect.poll(() => panel(), { timeout: 5000 }).not.toBeNull();
  return panel()!;
}
async function closePanel() {
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => panel()).toBeNull();
}
/** Accept one input with the in-place confirmation, as the owner does, and
 * wait for that verdict's own fresh read. A live update can lower the count
 * before the commit response asks for the read, and a confirmation opened
 * while a read runs closes. The reviewer also cancels, sending nothing, when
 * the evidence changes under a review in flight; as the owner would, the
 * helper then refreshes and accepts once more, and says so if it fails. */
async function accept(row: HTMLElement, root: BrainUiRoot = ui!) {
  const id = row.dataset.safetyTrigger!;
  const state = () =>
    JSON.stringify({
      row: rowById(id)?.textContent,
      status: root.stores.safety.getState().status,
      reason: root.stores.safety.getState().reason,
      tick: root.stores.safety.getState().refreshTick,
      unresolved: root.stores.safety.getState().projection?.unresolvedCount,
    });
  for (let attempt = 0; ; attempt++) {
    const tick = root.stores.safety.getState().refreshTick;
    await expect
      .poll(
        () =>
          root.stores.safety.getState().status === "ready" &&
          !!rowById(id)?.querySelector("[data-accept]"),
        { timeout: watchdogMs(5000), message: `ACCEPT_AVAILABLE ${state()}` },
      )
      .toBe(true);
    await userEvent.click(rowById(id)!.querySelector<HTMLElement>("[data-accept]")!);
    await userEvent.click(page.getByRole("button", { name: "Accept this input", exact: true }));
    const settled = () =>
      root.stores.safety.getState().refreshTick > tick &&
      root.stores.safety.getState().status === "ready"
        ? "read"
        : /No decision was sent/.test(rowById(id)?.textContent ?? "")
          ? "cancelled"
          : "";
    await expect
      .poll(settled, {
        timeout: watchdogMs(20000),
        message: `ACCEPT_GETS_ITS_FRESH_READ ${state()}`,
      })
      .not.toBe("");
    if (settled() === "read") return;
    if (attempt > 0) throw new Error(`ACCEPT_CANCELLED_TWICE ${state()}`);
    // The row's own Refresh clears its result and reads the evidence again.
    await userEvent.click(
      [...rowById(id)!.querySelectorAll<HTMLElement>("button,[role=button]")].find((b) =>
        b.textContent?.includes("Refresh safety evidence"),
      )!,
    );
  }
}

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    test(`${width} ${theme}: the panel lists every input, Accept records one verdict, focus moves on, and reload`, async () => {
      await scene(width, theme);
      const disc = discIn();
      expect(disc.getAttribute("aria-label"), "DISC_NAMES_STATE_AND_COUNT").toBe(
        "Chat policy: 3 inputs to review",
      );
      const box = disc.getBoundingClientRect();
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBe(44);
      await commands.rankTap({ x: box.x + 22, y: box.y + 22 });
      await expect
        .poll(() => panel()?.dataset.policyPanel, { timeout: 5000 })
        .toBe(width < 480 ? "sheet" : "popover");
      expect(disc.getAttribute("aria-expanded")).toBe("true");
      expect(document.querySelectorAll("[data-chat-policy-live]"), "ONE_LIVE_REGION").toHaveLength(
        1,
      );
      if (width < 480)
        expect(
          panel()!.querySelector("[data-chat-policy-live]"),
          "LIVE_REGION_MOVES_INTO_THE_MODAL_SHEET",
        ).not.toBeNull();
      expect(rows(), "PANEL_LISTS_EVERY_UNRESOLVED_INPUT").toHaveLength(3);
      expect(rowWith("Network input").textContent, "INPUT_WITH_NO_STEP_IS_LISTED").toContain(
        "could not identify which tool opened it",
      );
      expect(rowWith("Workspace read").textContent, "REVIEW_NAMES_LINKED_SEARCH").toContain(
        "Local search (Grep)",
      );
      expect(panel()!.textContent).toContain("The host did not record a verified origin");
      if (width >= 480) {
        const popoverLayer = getComputedStyle(document.documentElement)
          .getPropertyValue("--bk-z-popover")
          .trim();
        expect(getComputedStyle(panel()!).zIndex, "PANEL_USES_NAMED_POPOVER_LAYER").toBe(
          popoverLayer,
        );
      }
      const order = rows().map((r) => r.dataset.safetyTrigger);
      const first = rows()[0]!;
      await userEvent.click(first.querySelector<HTMLElement>("[data-accept]")!);
      expect(first.textContent, "CONFIRMATION_IN_PLACE").toContain(
        "Its content stays in the model's context. This gives no permission to send data.",
      );
      expect(panel()!.textContent).not.toMatch(
        /Mark as safe|Marked safe|trust this origin|future repositories|Verified safe/i,
      );
      await userEvent.click(page.getByRole("button", { name: "Accept this input", exact: true }));
      await expect
        .poll(() => ui!.stores.safety.getState().projection?.unresolvedCount, { timeout: 5000 })
        .toBe(2);
      const state = await patch();
      expect(state.commits, "ONE_EXPLICIT_VERDICT").toBe(1);
      expect(state.decisions).toHaveLength(1);
      await expect
        .poll(() => rows().filter((r) => r.querySelector("[data-accept]")).length, {
          timeout: 5000,
        })
        .toBe(2);
      await expect
        .poll(
          () =>
            document.activeElement
              ?.closest("[data-safety-trigger]")
              ?.getAttribute("data-safety-trigger"),
          { message: "FOCUS_MOVES_TO_NEXT_ROW" },
        )
        .toBe(order[1]);
      expect(
        panel()!.querySelector("[data-policy-accepted] summary")?.textContent,
        "ACCEPTED_LINE",
      ).toBe("1 accepted · 1 by you");
      expect(disc.getAttribute("aria-label")).toBe("Chat policy: 2 inputs to review");
      await page.screenshot({
        element: panel()!,
        path: `../../.vitest-attachments/safety-review/${theme}-${width}.png`,
      });
      const bounds = panel()!.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      await closePanel();
      await expect
        .poll(() => document.activeElement, { message: "ESCAPE_RETURNS_FOCUS_TO_DISC" })
        .toBe(disc);
      if (width >= 480) {
        await openPanel();
        await userEvent.click(page.getByRole("button", { name: "Outside safety details" }));
        await expect.poll(() => panel(), { message: "OUTSIDE_PRESS_CLOSES" }).toBeNull();
      }
      await disposeView();
      await view();
      expect((await patch()).commits, "RELOAD_NEVER_REPLAYS_A_VERDICT").toBe(1);
      expect(ui!.stores.safety.getState().projection?.unresolvedCount).toBe(2);
    });

test("a step mark opens the panel at its inputs; a resolved step opens at its accepted rows", async () => {
  await scene(1280, "light");
  const mark = markForTool();
  expect(mark.getAttribute("aria-label"), "MARK_NAMES_ITS_INPUTS_AND_ACT").toBe(
    "2 inputs to review · Opens chat policy",
  );
  const ids = mark.parentElement!.dataset.occurrences!.split(" ");
  // Opened from the disc first: a mark pressed while the panel is open still moves focus to its input.
  await openPanel();
  await expect.poll(() => document.activeElement?.hasAttribute("data-policy-heading")).toBe(true);
  mark.focus();
  await userEvent.keyboard("{Enter}");
  const firstTarget = rows().find((r) => ids.includes(r.dataset.safetyTrigger!))!;
  await expect
    .poll(() => document.activeElement?.closest("[data-safety-trigger]"), {
      message: "MARK_FOCUSES_ITS_FIRST_UNRESOLVED_ROW",
    })
    .toBe(firstTarget);
  expect(firstTarget.dataset.highlighted).toBe("true");
  expect(document.querySelector("[data-safety-details]"), "NO_PER_STEP_DIALOG").toBeNull();
  for (const [index, id] of ids.entries()) {
    await accept(rowById(id)!);
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === 2 - index &&
          rowById(id)?.closest("[data-policy-accepted]") != null,
        { timeout: 5000 },
      )
      .toBe(true);
  }
  await expect
    .poll(() => markForToolResolved()?.getAttribute("aria-label"), {
      message: "MARK_UPDATES_WITHOUT_RELOAD",
    })
    .toBe("2 inputs accepted by you · Opens chat policy");
  await closePanel();
  await userEvent.click(markForToolResolved()!);
  await expect.poll(() => panel()).not.toBeNull();
  const accepted = panel()!.querySelector<HTMLDetailsElement>("[data-policy-accepted]")!;
  expect(accepted.open, "RESOLVED_STEP_OPENS_ACCEPTED").toBe(true);
  await expect
    .poll(
      () =>
        ids.includes(
          document.activeElement
            ?.closest("[data-safety-trigger]")
            ?.getAttribute("data-safety-trigger") ?? "",
        ),
      { message: "RESOLVED_STEP_FOCUSES_ITS_ACCEPTED_ROW" },
    )
    .toBe(true);
  function markForToolResolved() {
    return marks().find((b) => b.parentElement?.dataset.occurrences === ids.join(" "));
  }
});

/** The installed runtime can reuse one tool-use ID for two differently named
 * calls in a turn (#4513): the input still shows once, at its first step. */
const reused: ChatMessage = {
  ...defaultMessage,
  toolCalls: [
    ...defaultMessage.toolCalls,
    {
      id: "tool_c",
      name: "Bash",
      inputJson: "{}",
      input: { command: "cat workspaces/ithaca/voyage.md" },
      output: "Penelope voyage notes",
      status: "complete",
    },
  ],
  parts: [
    { kind: "tool", toolIndex: 0 },
    { kind: "tool", toolIndex: 1 },
    { kind: "tool", toolIndex: 2 },
    { kind: "text", text: "Voyage notes retained." },
  ],
};
function transcriptCounts() {
  return marks().map(reviewCount);
}
/** The rows a mark opens the panel at. */
async function details(button: HTMLButtonElement) {
  const ids = button.parentElement!.dataset.occurrences!.split(" ");
  await userEvent.click(button);
  await expect.poll(() => panel()).not.toBeNull();
  const sections = rows()
    .filter((r) => ids.includes(r.dataset.safetyTrigger!))
    .map((e) => e.textContent ?? "");
  await closePanel();
  return sections;
}
for (const width of [320, 1280])
  for (const hostSaw of ["id", "turn", false] as const)
    test(`${width}: a tool-use ID reused by differently named calls keeps one reviewable input${hostSaw === "id" ? ", unknown when the host saw both names" : hostSaw === "turn" ? ", unknown when the host could not check every ID" : ", labelled while the host saw one"}`, async () => {
      await scene(width, "light", false, reused);
      if (hostSaw) {
        await patch({ action: hostSaw === "id" ? "reuse" : "reuse-turn", id: "tool_c" });
        await expect
          .poll(() => ui!.stores.safety.getState().projection?.attributionUnknown?.length ?? 0, {
            timeout: 8000,
          })
          .toBeGreaterThan(0);
      }
      expect(transcriptCounts(), "REUSED_ID_COLLAPSED_COUNT").toEqual([2]);
      const sections = await details(marks()[0]!);
      expect(sections).toHaveLength(2);
      const search = sections.find((text) => text.includes("Workspace read"))!,
        fetch = sections.find((text) => text.includes("Web fetch"))!;
      if (hostSaw) {
        expect(search, "HOST_UNKNOWN_NAMES_NO_ACTION").not.toMatch(/(Local search|Bash|Grep)/);
        expect(search, "HOST_UNKNOWN_RENDERS_UNKNOWN").toContain(
          hostSaw === "id"
            ? "Action · Unknown. The host saw more than one tool"
            : "Action · Unknown. The host could not verify that only one tool used this call ID in this turn.",
        );
      } else expect(search, "NO_HOST_FLAG_KEEPS_THE_LABEL").toContain("Local search (Grep)");
      if (hostSaw === "turn")
        expect(fetch, "TURN_WIDE_COVERS_EVERY_INPUT").toContain(
          "Action · Unknown. The host could not verify",
        );
      else expect(fetch, "UNIQUE_ID_KEEPS_ITS_ACTION").toContain("WebFetch");
      await userEvent.click(page.getByRole("button", { name: /^3 steps/ }));
      await expect.poll(() => host!.querySelectorAll("[data-tool-call]").length).toBe(3);
      expect(
        transcriptCounts().reduce((a, b) => a + b, 0),
        "REUSED_ID_EXPANDED_COUNT",
      ).toBe(2);
      const expanded = [...host!.querySelectorAll<HTMLElement>('[data-tool-call="tool_c"]')];
      expect(
        expanded.map((row) => row.querySelectorAll("[data-safety-indicator]").length),
        "REUSED_ID_ONE_REVIEWABLE_OCCURRENCE",
      ).toEqual([1, 0]);
      const only = await details(
        expanded[0]!.querySelector<HTMLButtonElement>("[data-safety-indicator] > button")!,
      );
      expect(only).toHaveLength(1);
      expect(only[0], "EXPANDED_VIEW_USES_THE_SAME_ATTRIBUTION").toContain(
        hostSaw ? "Action · Unknown" : "Local search (Grep)",
      );
      expect(ui!.stores.safety.getState().projection?.unresolvedCount).toBe(3);
    });

/** A refresh clears the projection until its first page (#4513): the open
 * panel keeps the host verdict, including the refresh after an Accept. */
test("an open panel keeps the host attribution through a refresh", async () => {
  await scene(320, "light", false, reused);
  await patch({ action: "reuse", id: "tool_c" });
  await expect
    .poll(() => ui!.stores.safety.getState().projection?.attributionUnknown?.length ?? 0, {
      timeout: 8000,
    })
    .toBeGreaterThan(0);
  await openPanel();
  const search = () =>
    rows().find((e) => e.textContent?.includes("Workspace read"))?.textContent ?? "";
  const seen: string[] = [];
  const observer = new MutationObserver(() => seen.push(search()));
  observer.observe(panel()!, { subtree: true, childList: true, characterData: true });
  try {
    flushSync(() => ui!.stores.safety.getState().begin("odyssey_refresh"));
    expect(ui!.stores.safety.getState().projection).toBeNull();
    expect(search(), "REFRESH_KEEPS_THE_HOST_VERDICT").toContain("Action · Unknown");
    ui!.stores.safety.getState().refresh();
    await expect.poll(() => ui!.stores.safety.getState().status, { timeout: 5000 }).toBe("ready");
    await accept(rowWith("Web fetch"));
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === 2,
        { timeout: 5000 },
      )
      .toBe(true);
  } finally {
    observer.disconnect();
  }
  expect(
    seen.filter((text) => /(Local search|Bash|Grep)/.test(text)),
    "REVIEW_NEVER_NAMES_A_FLAGGED_ACTION",
  ).toEqual([]);
  expect(search()).toContain("Action · Unknown");
});

test("mounted step marks share one turn index per messages array", async () => {
  await scene(1280, "light", false, reused);
  await userEvent.click(page.getByRole("button", { name: /^3 steps/ }));
  await expect.poll(() => host!.querySelectorAll("[data-tool-call]").length).toBe(3);
  const chat = ui!.stores.chat.getState(),
    buffer = chat.buffers.ithaca!,
    before = turnToolIndexBuilds();
  flushSync(() =>
    ui!.stores.chat.setState({
      buffers: { ...chat.buffers, ithaca: { ...buffer, messages: [...buffer.messages] } },
    }),
  );
  // The panel's own index and every mark read the one cached build.
  expect(turnToolIndexBuilds() - before, "ONE_INDEX_BUILD_PER_MESSAGES_ARRAY").toBe(1);
});

/** An ask exchange draws no step: the Grep under the same ID carries the input. */
const asked: ChatMessage = {
  ...defaultMessage,
  toolCalls: [
    {
      id: "tool_c",
      name: visibleToolName(ASK_USER_CONTRACT.name, "claude"),
      inputJson: "{}",
      input: {},
      status: "complete",
    },
    ...defaultMessage.toolCalls,
  ],
  parts: [
    { kind: "tool", toolIndex: 0 },
    { kind: "tool", toolIndex: 1 },
    { kind: "tool", toolIndex: 2 },
    { kind: "text", text: "Voyage notes retained." },
  ],
  askUserExchanges: [
    {
      requestId: "tool_c",
      questions: [
        {
          question: "Sail past the sirens?",
          header: "Course",
          multiSelect: false,
          options: [
            { label: "Sail on", description: "Keep the course" },
            { label: "Turn back", description: "Return to Aeaea" },
          ],
        },
      ],
    },
  ],
};
test("an ask exchange reusing a search ID leaves the input on the search step", async () => {
  await scene(320, "light", false, asked);
  // The egress input has no step: only the panel lists it.
  expect(
    transcriptCounts().reduce((a, b) => a + b, 0),
    "EVERY_STEP_INPUT_HAS_A_MARK",
  ).toBe(ui!.stores.safety.getState().projection!.unresolvedCount - 1);
  await userEvent.click(page.getByRole("button", { name: /^2 steps/ }));
  await expect.poll(() => host!.querySelectorAll("[data-tool-call]").length).toBe(2);
  expect(
    host!.querySelector('[data-tool-call="tool_c"] [data-safety-indicator]'),
    "SEARCH_STEP_CARRIES_THE_INPUT",
  ).not.toBeNull();
  expect(transcriptCounts().reduce((a, b) => a + b, 0)).toBe(2);
});

test("calls under a reused ID and an ID that looks like a repeat keep distinct cards", async () => {
  const errors = vi.spyOn(console, "error");
  try {
    const calls = (["Grep", "Bash", "Glob"] as const).map((name, i) => ({
      id: i < 2 ? "x" : "x:1",
      name,
      inputJson: "{}",
      input: { pattern: "sirens" },
      output: "notes/loom.md",
      status: "complete" as const,
    }));
    await scene(320, "light", false, {
      ...defaultMessage,
      toolCalls: calls,
      parts: [
        ...calls.map((_, toolIndex) => ({ kind: "tool" as const, toolIndex })),
        { kind: "text", text: "Voyage notes retained." },
      ],
    });
    await userEvent.click(page.getByRole("button", { name: /^3 steps/ }));
    await expect
      .poll(() => host!.querySelectorAll("[data-tool-call]").length, {
        message: "BUBBLE_DRAWS_EVERY_CALL",
      })
      .toBe(3);
    const timeline = document.createElement("div");
    document.body.append(timeline);
    const extra = createRoot(timeline);
    try {
      flushSync(() =>
        extra.render(
          <BrainUiProvider root={ui!}>
            <ToolCallTimeline live toolCalls={calls} onApproval={noop} />
          </BrainUiProvider>,
        ),
      );
      expect(
        timeline.querySelectorAll("[data-tool-call]").length,
        "TIMELINE_DRAWS_EVERY_CALL",
      ).toBe(3);
    } finally {
      flushSync(() => extra.unmount());
      timeline.remove();
    }
    expect(
      errors.mock.calls.map((args) => String(args[0])).filter((text) => text.includes("same key")),
      "TOOL_KEYS_NEVER_COLLIDE",
    ).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});

test("open delivery, pruning, recorder loss and explicit unavailable evidence remain restrictive", async () => {
  await scene(320, "dark");
  await patch({ action: "add", id: "tool_open", finalized: false });
  await expect
    .poll(() => ui!.stores.safety.getState().projection?.unresolvedCount, { timeout: 5000 })
    .toBe(4);
  // The earlier tool call remains in chat history outside the mounted transcript.
  const chat = ui!.stores.chat.getState(),
    buffer = chat.buffers.ithaca!;
  const earlier = {
    ...message,
    id: "earlier",
    toolCalls: [{ ...message.toolCalls[0]!, id: "tool_open" }],
  };
  flushSync(() =>
    ui!.stores.chat.setState({
      buffers: { ...chat.buffers, ithaca: { ...buffer, messages: [earlier, message] } },
    }),
  );
  expect(discIn().getAttribute("aria-label"), "OPEN_DELIVERY_IS_RECORDING").toBe(
    "Chat policy: recording input, 4 inputs to review",
  );
  await openPanel();
  expect(panel()!.textContent, "OPEN_DELIVERY_EXPLAINS_REFUSAL").toContain(
    "Input is still arriving",
  );
  const id = rowWith("Input is still arriving").dataset.safetyTrigger!;
  const section = () => rowById(id)!;
  expect(section().textContent).toContain("WebFetch");
  expect(section().querySelector("[data-accept]"), "OPEN_DELIVERY_OFFERS_NO_GRANT").toBeNull();
  flushSync(() => ui!.stores.safety.getState().refresh());
  expect(section().textContent).toContain("Current evidence is unavailable or incomplete.");
  expect(section().textContent, "REFRESH_PRESERVES_DELIVERY_UNCERTAINTY").not.toContain(
    "Delivery could not be confirmed",
  );
  expect(section().textContent).not.toContain("New chat");
  await expect.poll(() => section().textContent).toContain("Input is still arriving");
  const live = ui!.stores.safety.getState().projection!;
  flushSync(() =>
    ui!.stores.safety.setState({
      projection: { ...live, reasons: [...live.reasons, "recording_failed"] },
    }),
  );
  expect(section().textContent).toContain("Recording failed. This chat stays restricted.");
  expect(section().textContent).toContain("New chat in the chat header");
  expect(section().textContent).not.toContain("Input is still arriving");
  flushSync(() => ui!.stores.safety.setState({ projection: live }));
  await closePanel();
  await patch({ action: "prune" });
  ui!.stores.safety.getState().refresh();
  await expect.poll(() => ui!.stores.safety.getState().status).toBe("ready");
  expect(host!.querySelectorAll("[data-safety-indicator]").length).toBeGreaterThan(0);
  await patch({ action: "loss" });
  await expect
    .poll(() => ui!.stores.safety.getState().projection?.reasons, { timeout: 5000 })
    .toContain("recording_failed");
  await openPanel();
  expect(discIn().getAttribute("aria-label"), "RECORDER_LOSS_OUTRANKS_RECORDING").toMatch(
    /^Chat policy: restricted for this chat/,
  );
  expect(
    panel()!.querySelector("[data-policy-reason]")!.textContent,
    "RECORDER_LOSS_IS_THE_REASON",
  ).toContain("Recording is unavailable");
  expect(panel()!.querySelector('[data-policy-slot="footer"]')!.textContent).toContain(
    "Start a new chat",
  );
  expect(discIn().getAttribute("aria-label")).not.toContain("normal policy");
  expect((await patch()).commits).toBe(0);
});

test("only a complete healthy zero-trigger read restores normal; partial state never does", async () => {
  await scene(320, "light");
  await openPanel();
  for (let remaining = 3; remaining > 0; remaining--) {
    await accept(rows().find((r) => r.querySelector("[data-accept]"))!);
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === remaining - 1,
        { timeout: 5000 },
      )
      .toBe(true);
  }
  await expect
    .poll(() => discIn().getAttribute("aria-label"), {
      message: "COMPLETE_ZERO_UNRESOLVED_RESTORES_NORMAL",
    })
    .toBe("Chat policy: normal policy");
  await expect
    .poll(() => document.activeElement?.hasAttribute("data-policy-heading"), {
      message: "LAST_ACCEPT_FOCUSES_THE_HEADER",
    })
    .toBe(true);
  expect(
    panel()!.querySelector('[data-policy-slot="effects"]'),
    "NORMAL_HAS_NO_RESTRICTION_EFFECTS",
  ).toBeNull();
  expect((await patch()).commits).toBe(3);
  flushSync(() => ui!.stores.safety.setState({ status: "partial", normal: true }));
  expect(discIn().getAttribute("aria-label"), "PARTIAL_STATE_CANNOT_PRINT_NORMAL").not.toContain(
    "normal policy",
  );
});

test("read-only clients keep evidence without grant controls and retirement purges the open panel", async () => {
  await scene(320, "dark");
  flushSync(() =>
    ui!.stores.safety.setState({
      capabilities: {
        ...ui!.stores.safety.getState().capabilities!,
        review: false,
        readOnlyReason: "owner_required",
      },
    }),
  );
  await openPanel();
  expect(panel()!.textContent).toContain("Only the authenticated owner");
  flushSync(() =>
    ui!.stores.safety.setState({
      capabilities: {
        ...ui!.stores.safety.getState().capabilities!,
        readOnlyReason: "review_unavailable",
      },
    }),
  );
  expect(panel()!.textContent).toContain("This host has not enabled safety reviews");
  expect(panel()!.querySelector("[data-accept]"), "READ_ONLY_VIEW_OFFERS_NO_GRANT").toBeNull();
  await patch({ action: "retire" });
  await expect.poll(() => ui!.stores.safety.getState().reason, { timeout: 5000 }).toBe("retired");
  expect(rows(), "RETIRED_HISTORY_PURGES_OPEN_ROWS").toHaveLength(0);
  expect(discIn().getAttribute("aria-label")).toBe("Chat policy: policy state unknown");
  expect(host!.querySelectorAll("[data-safety-indicator]").length).toBe(0);
  expect(Object.keys(ui!.stores.safety.getState().records)).toEqual([]);
});

test("same-owner disconnect and replay keep read-only evidence without resuming a decision", async () => {
  await scene(320, "dark");
  const mark = markForTool(),
    disc = discIn();
  await openPanel();
  await userEvent.click(rows()[0]!.querySelector<HTMLElement>("[data-accept]")!);
  const before = disc.getBoundingClientRect(),
    buttons = host!.querySelectorAll("[data-safety-indicator]").length,
    count = rows().length;
  const client = safetyClient!,
    current = ui!;
  socket!.close();
  flushSync(() => client.disconnected());
  expect(
    host!.querySelectorAll("[data-safety-indicator]").length,
    "DISCONNECT_RETAINS_READ_ONLY_MARKS",
  ).toBe(buttons);
  expect(rows().length, "DISCONNECT_RETAINS_READ_ONLY_ROWS").toBe(count);
  expect(disc.getBoundingClientRect(), "DISCONNECT_RETAINS_DISC_GEOMETRY").toEqual(before);
  expect(disc.getAttribute("aria-label"), "DISCONNECTED_EVIDENCE_IS_UNKNOWN").toBe(
    "Chat policy: policy state unknown, 3 inputs to review",
  );
  expect(
    current.stores.safety.getState().normal,
    "DISCONNECTED_EVIDENCE_CANNOT_RESTORE_NORMAL",
  ).toBe(false);
  expect(panel()!.textContent).toContain("It will refresh on reconnect");
  expect(panel()!.textContent).not.toContain("Only the authenticated owner");
  expect(panel()!.textContent).not.toContain("Refresh safety evidence");
  client.refresh();
  expect(current.stores.safety.getState().reason).toBe("disconnected");
  expect(panel()!.textContent).not.toContain("Accept this input");
  socket = new WebSocket(fixture!.url.replace("http:", "ws:") + "/ws");
  const next = socket;
  next.onopen = () =>
    next.send(
      JSON.stringify({
        type: "client_hello",
        protocolRev: 5,
        capabilities: { sessionSafetyHistory: true, chatDeletion: true },
      }),
    );
  next.onmessage = (e) => {
    const parsed = parseServerMessage(String(e.data));
    if (!parsed.ok) throw new Error(parsed.error);
    client.frame(parsed.message);
  };
  await expect.poll(() => current.stores.safety.getState().status, { timeout: 5000 }).toBe("ready");
  expect(mark.isConnected, "REPLAY_RETAINS_ORIGINAL_MARK_NODE").toBe(true);
  expect(panel()!.textContent, "RECONNECT_DISCARDS_UNSUBMITTED_CONFIRMATION").not.toContain(
    "Accept this input",
  );
  expect((await patch()).commits, "RECONNECT_DOES_NOT_SEND_A_DECISION").toBe(0);
});

test("two live owner views keep independent review scope and converge after every verdict", async () => {
  await scene(1280, "light", true);
  const first = {
    ui: ui!,
    socket: socket!,
    renderer: renderer!,
    host: host!,
    client: safetyClient!,
  };
  // A second root and socket, with separate caches and UI state, read the same
  // real writer. Disposal restores ownership so every resource is closed.
  ui = undefined;
  socket = undefined;
  renderer = undefined;
  host = undefined;
  safetyClient = undefined;
  try {
    await view(true);
    const second = { ui: ui!, host: host! };
    for (let remaining = 3; remaining > 0; remaining--) {
      const active = remaining % 2 === 1 ? first : second;
      await openPanel(discIn(active.host));
      await accept(
        rows().find((r) => r.querySelector("[data-accept]"))!,
        active.ui,
      );
      for (const current of [first, second]) {
        await expect
          .poll(
            () =>
              current.ui.stores.safety.getState().status === "ready" &&
              current.ui.stores.safety.getState().projection?.unresolvedCount === remaining - 1,
            { timeout: 5000 },
          )
          .toBe(true);
        await expect
          .poll(
            () => discIn(current.host).getAttribute("aria-label") === "Chat policy: normal policy",
            { message: "TWO_VIEWS_RESTORE_ONLY_AFTER_LAST_VERDICT" },
          )
          .toBe(remaining === 1);
      }
      await closePanel();
    }
    expect((await patch()).commits, "TWO_VIEWS_COMMIT_EXACTLY_ONE_VERDICT_PER_TRIGGER").toBe(3);
    await patch({ action: "add", id: "tool_d", finalized: false });
    for (const current of [first, second]) {
      await expect
        .poll(() => current.ui.stores.safety.getState().projection?.unresolvedCount, {
          timeout: 5000,
        })
        .toBe(1);
      expect(
        discIn(current.host).getAttribute("aria-label"),
        "TWO_VIEWS_FUTURE_INPUT_RESTRICTS_AGAIN",
      ).not.toContain("normal policy");
    }
  } finally {
    await disposeView();
    ui = first.ui;
    socket = first.socket;
    renderer = first.renderer;
    host = first.host;
    safetyClient = first.client;
  }
});

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    test(`${width} ${theme}: historical source admission is distinct from a human verdict`, async () => {
      await scene(width, theme);
      const initialWidth = document.documentElement.scrollWidth;
      const records = { ...ui!.stores.safety.getState().records };
      for (const [id, r] of Object.entries(records))
        if (r.kind === "occurrence")
          records[id] = {
            ...r,
            admission: {
              trusted: true as const,
              ruleId: "ithaca-source",
              policyHash: "a".repeat(64),
              trustRevision: "7",
              collectionRevision: "3",
            },
          };
      flushSync(() => ui!.stores.safety.setState({ records }));
      const mark = marks().find((b) =>
        b.getAttribute("aria-label")?.includes("trusted at admission"),
      )!;
      expect(mark, "SOURCE_DECISION_NEVER_READS_AS_UNRESOLVED_OR_HUMAN_VERDICT").toBeTruthy();
      await userEvent.click(mark);
      await expect
        .poll(() => history()?.textContent)
        .toContain("source rule ithaca-source · trust revision 7");
      expect(panel()!.textContent).toContain("grants no current recipient permission");
      expect(panel()!.querySelector("[data-accept]")).toBeNull();
      expect(panel()!.querySelector("[data-policy-accepted] summary")!.textContent).toContain(
        "from a trusted source",
      );
      const bounds = panel()!.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      expect(
        document.documentElement.scrollWidth,
        "ADMISSION_DETAILS_ADD_NO_PAGE_OVERFLOW",
      ).toBeLessThanOrEqual(initialWidth);
    });

for (const theme of ["light", "dark"])
  test(`${theme}: a mixed reviewed group names its remaining input to review`, async () => {
    await scene(320, theme);
    const mark = markForTool();
    await userEvent.click(mark);
    await expect.poll(() => panel()).not.toBeNull();
    await accept(rowWith("Web fetch"));
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === 2,
        { timeout: 5000 },
      )
      .toBe(true);
    await closePanel();
    expect(mark.getAttribute("aria-label"), "GROUP_NAMES_ITS_REMAINING_INPUT").toBe(
      "1 input to review of 2 · Opens chat policy",
    );
    await userEvent.click(mark);
    await expect.poll(() => panel()).not.toBeNull();
    await expect
      .poll(() => document.activeElement?.closest("[data-safety-trigger]")?.textContent ?? "", {
        message: "GROUP_OPENS_AT_ITS_REMAINING_INPUT",
      })
      .toContain("Workspace read");
    expect(history()!.textContent).toContain("Accepted by you");
  });

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    for (const mode of ["reviewed", "unresolved", "both"] as const)
      test(`${width} ${theme}: mixed trusted history keeps each verdict kind (${mode})`, async () => {
        await scene(width, theme);
        const state = ui!.stores.safety.getState(),
          occ = Object.values(state.records).filter((r) => r.kind === "occurrence");
        expect(occ.length).toBeGreaterThanOrEqual(3);
        const at = Date.UTC(2026, 6, 12, 10),
          hasReviewed = mode !== "unresolved",
          hasUnresolved = mode !== "reviewed";
        const base = (r: (typeof occ)[number]) => ({
          ...r,
          turnId: message.turnId!,
          entry: { kind: "tool" as const, toolUseId: "tool_a" },
          observedAt: at,
        });
        const trusted = {
          ...base(occ[0]!),
          source: "web_fetch" as const,
          admission: {
            trusted: true as const,
            ruleId: "ithaca-source",
            policyHash: "a".repeat(64),
            trustRevision: "7",
            collectionRevision: "3",
          },
        };
        const reviewed = {
          ...base(occ[1]!),
          source: "mcp_document" as const,
          admission: { trusted: false as const, policyHash: null, trustRevision: "0" },
        };
        const unresolved = {
          ...base(occ[2]!),
          source: "workspace_read" as const,
          admission: { trusted: false as const, policyHash: null, trustRevision: "0" },
        };
        const records: Record<string, SafetyRecord> = { [trusted.id]: trusted };
        if (hasReviewed) {
          records[reviewed.id] = reviewed;
          const identity = state.identity;
          if (!identity || !("sessionId" in identity)) throw new Error("Missing session");
          records.mixed_verdict = {
            id: "mixed_verdict",
            sequence: "999999",
            observedAt: at,
            turnId: message.turnId!,
            bindingId: reviewed.bindingId,
            occurrenceId: reviewed.id,
            detailPruned: false,
            kind: "safe_decision",
            session: identity,
            requestId: "mixed_request",
            principalId: "odysseus",
            verdict: "safe",
            channel: "owner_history",
          };
        }
        if (hasUnresolved) records[unresolved.id] = unresolved;
        flushSync(() =>
          ui!.stores.safety.setState({
            records,
            projection: {
              ...state.projection!,
              unresolvedCount: hasUnresolved ? 1 : 0,
              earliestUnresolvedId: hasUnresolved ? unresolved.id : null,
              restriction: hasUnresolved ? "restricted" : "normal",
              reasons: hasUnresolved ? ["unresolved"] : [],
            },
            normal: !hasUnresolved && state.projection?.coverage.state === "complete",
          }),
        );
        const mark = marks()[0]!;
        expect(mark).toBeTruthy();
        if (hasUnresolved)
          expect(
            mark.getAttribute("aria-label"),
            "MIXED_GROUP_COUNTS_ONLY_ITS_UNRESOLVED_INPUT",
          ).toMatch(/^1 input to review of [23] /);
        else
          expect(mark.getAttribute("aria-label"), "MIXED_HISTORY_IS_RESOLVED").toContain(
            "accepted, trusted or refused",
          );
        await userEvent.click(mark);
        await expect.poll(() => panel()).not.toBeNull();
        const accepted = history()!;
        expect(accepted.textContent).toContain("Trusted at admission");
        if (hasReviewed) expect(accepted.textContent).toContain("Accepted by you");
        if (hasReviewed)
          expect(
            accepted.querySelector(`[data-safety-trigger="${reviewed.id}"]`)?.textContent,
            "HISTORY_KEEPS_THE_RECORDED_SOURCE",
          ).toContain("The host did not record a verified origin");
        expect(
          accepted.querySelector("summary")!.textContent,
          "ACCEPTED_LINE_SPLITS_SOURCE_AND_HUMAN",
        ).toBe(
          hasReviewed
            ? "2 accepted · 1 from a trusted source · 1 by you"
            : "1 accepted · 1 from a trusted source",
        );
        const bounds = panel()!.getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      });

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    for (const tunnel of [false, true])
      test(`${width} ${theme}: IPv6 safety authority stays unambiguous (tunnel ${tunnel})`, async () => {
        await scene(width, theme);
        const records = { ...ui!.stores.safety.getState().records };
        for (const [id, r] of Object.entries(records))
          if (r.kind === "occurrence")
            records[id] = {
              ...r,
              admission: {
                trusted: true,
                ruleId: "ithaca-source",
                policyHash: "a".repeat(64),
                trustRevision: "7",
                collectionRevision: "3",
              },
              provenance: tunnel
                ? {
                    kind: "tunnel_authority",
                    authority: { host: "::1", port: 443 },
                    verifiedBy: "host_proxy",
                  }
                : {
                    kind: "web_origin",
                    origin: { scheme: "http", host: "::1", port: 8080 },
                    verifiedBy: "host_transport",
                  },
            };
        flushSync(() => ui!.stores.safety.setState({ records }));
        await openPanel();
        const expected = tunnel ? "[::1]:443" : "http://[::1]:8080";
        await expect
          .poll(() => history()?.textContent, {
            message: "IPV6_HISTORY_BRACKETS_THE_EXACT_AUTHORITY",
          })
          .toContain(expected);
      });

const verified = () => rowWith("https://ithaca.invalid");
for (const width of [320, 1280])
  for (const allow of [false, true])
    test(`${width}: future origin review, recipient ${allow}, exact bytes then A only and reload`, async () => {
      await scene(width, "light");
      await patch({ action: "add_verified" });
      await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
      await openPanel();
      const id = verified().dataset.safetyTrigger!,
        section = () => rowById(id)!;
      await userEvent.click(section().querySelector<HTMLElement>("[data-accept]")!);
      const future = section().querySelector<HTMLInputElement>("input[type=checkbox]")!;
      expect(future.parentElement!.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(future.checked, "COMBINED_DEFAULT_ONLY_THIS_INPUT").toBe(false);
      await userEvent.click(
        page.getByRole("checkbox", {
          name: /Also trust https:\/\/ithaca\.invalid:443 from now on/,
        }),
      );
      const recipient = page.getByRole("checkbox", { name: "Allow sending data while restricted" });
      await expect.element(recipient).not.toBeChecked();
      if (allow) await userEvent.click(recipient);
      await userEvent.click(page.getByRole("button", { name: "Review rule", exact: true }));
      await expect
        .element(page.getByRole("group", { name: "Exact future rule review" }))
        .toBeVisible();
      expect(section().textContent).toContain("ithaca.invalid");
      expect((await patch()).commits).toBe(0);
      await userEvent.click(
        page.getByRole("button", {
          name: allow
            ? "Save rule, allow sending while restricted, and accept this input"
            : "Save source rule and accept this input",
          exact: true,
        }),
      );
      await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(3);
      expect((await patch()).decisions).toHaveLength(1);
      expect(discIn().getAttribute("aria-label")).not.toContain("normal policy");
      await disposeView();
      await view();
      await openPanel();
      await expect.poll(() => rowById(id)?.textContent).toContain("Future rule: present");
      expect((await patch()).commits, "COMBINED_RELOAD_STATUS_NEVER_REPLAYS").toBe(1);
    });

async function futureReviewScene(width: number, partial = false) {
  await scene(width, "light");
  await patch({ action: "add_verified" });
  await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
  await openPanel();
  const id = verified().dataset.safetyTrigger!,
    section = () => rowById(id)!;
  await userEvent.click(section().querySelector<HTMLElement>("[data-accept]")!);
  await userEvent.click(page.getByRole("checkbox", { name: /Also trust .* from now on/ }));
  await userEvent.click(page.getByRole("button", { name: "Review rule", exact: true }));
  await expect.element(page.getByRole("group", { name: "Exact future rule review" })).toBeVisible();
  if (partial) await patch({ action: "fail_combined_verdict" });
  await userEvent.click(
    page.getByRole("button", { name: "Save source rule and accept this input", exact: true }),
  );
  await expect.poll(() => ui!.stores.safety.getState().status).toBe("ready");
  return section;
}
for (const width of [320, 1280])
  test(`${width} review F3: focus refresh replaces commit-time rule presence`, async () => {
    const section = await futureReviewScene(width);
    await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(3);
    await expect.poll(() => section().textContent).toContain("Future rule: present");
    await patch({ action: "remove_future_rule" });
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => section().textContent).toContain("Future rule: removed");
    expect(section().textContent, "F3_NO_STALE_COMMIT_TIME_PRESENCE").not.toContain(
      "currently present",
    );
    expect(section().textContent).not.toContain("Future rule: present");
  });
for (const width of [320, 1280])
  test(`${width} review F4: partial operation is distinct from another tab's acceptance`, async () => {
    const section = await futureReviewScene(width, true);
    await expect.poll(() => section().textContent).toContain("Rule publication proved");
    await patch({ action: "individual_safe" });
    await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(3);
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => section().textContent).toContain("Accepted by you");
    expect(section().textContent, "F4_PARTIAL_RECEIPT_IS_NOT_CURRENT_INPUT_STATE").not.toContain(
      "this input is still unresolved",
    );
    expect(section().textContent).not.toContain("this input remains unresolved");
  });

for (const width of [320, 1280])
  for (const older of ["success", "error"] as const)
    test(`${width} matrix CS-O ${older}: an older focus response cannot overwrite newer revocation`, async () => {
      const section = await futureReviewScene(width);
      await expect.poll(() => section().textContent).toContain("Future rule: present");
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>(),
        returned = Promise.withResolvers<void>();
      let held = false;
      const occurrenceId = section().dataset.safetyTrigger;
      statusBarrier = async (body) => {
        if (!held && body.occurrenceId === occurrenceId) {
          held = true;
          entered.resolve();
          await release.promise;
          returned.resolve();
          if (older === "error") throw new Error("Older status read failed");
        }
      };
      try {
        window.dispatchEvent(new Event("focus"));
        await entered.promise;
        await patch({ action: "remove_future_rule" });
        window.dispatchEvent(new Event("focus"));
        await expect.poll(() => section().textContent).toContain("Future rule: removed");
        release.resolve();
        await returned.promise;
        // The transport already holds a complete JSON body; drain its promise chain
        // and React's render frames after releasing the deliberately older response.
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        expect(section().textContent, "R2F2_LATE_PRESENT_CANNOT_OVERWRITE_REMOVED").toContain(
          "Future rule: removed",
        );
        expect(section().textContent).not.toContain("Future rule: present");
      } finally {
        release.resolve();
        statusBarrier = undefined;
      }
    });

for (const width of [320, 1280])
  test(`${width} matrix CS-F initial / CS-R recovery: failed first read of a partial operation is not JSON null (round 3 F3)`, async () => {
    const old = await futureReviewScene(width, true);
    await expect.poll(() => old().textContent).toContain("Rule publication proved");
    const target = old().dataset.safetyTrigger;
    await disposeView();
    await view();
    const entered = Promise.withResolvers<void>();
    statusBarrier = async (body) => {
      if (body.occurrenceId === target) {
        entered.resolve();
        throw new Error("Controlled first status-read loss");
      }
    };
    await openPanel();
    await entered.promise;
    const section = () => rowById(target!)!;
    await expect.poll(() => section().textContent).toContain("Could not verify");
    expect(section().textContent).not.toContain("Future rule: present");
    expect(ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
    statusBarrier = undefined;
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => section().textContent).toContain("Future rule: present");
    expect(section().textContent).not.toContain("Could not verify");
  });
for (const width of [320, 1280])
  test(`${width} matrix CS-M: a status response for another target cannot set presence`, async () => {
    const old = await futureReviewScene(width, true);
    await expect.poll(() => old().textContent).toContain("Rule publication proved");
    const target = old().dataset.safetyTrigger;
    await disposeView();
    await view();
    statusBarrier = async (body, result) => {
      if (body.occurrenceId === target)
        result.body = {
          ...(result.body as Record<string, unknown>),
          occurrenceId: "wrong_occurrence",
        };
    };
    await openPanel();
    const section = () => rowById(target!)!;
    await expect.poll(() => section().textContent).toContain("Could not verify");
    expect(section().textContent).not.toContain("Future rule: present");
  });

for (const width of [320, 1280])
  test(`${width} matrix CS-F later / CS-E: expired receipt null clears display without hiding read failure`, async () => {
    const section = await futureReviewScene(width, true);
    await expect.poll(() => section().textContent).toContain("Future rule: present");
    const target = section().dataset.safetyTrigger;
    statusBarrier = async (body) => {
      if (body.occurrenceId === target) throw new Error("Later read failed");
    };
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => section().textContent).toContain("Could not verify");
    await patch({ action: "expire_future_receipts" });
    statusBarrier = undefined;
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => section().textContent).not.toContain("Could not verify");
    expect(section().textContent).not.toContain("Future rule:");
    expect(ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
  });

for (const future of [false, true])
  test(
    `fable F1 browser: ${future ? "combined" : "individual"} live update precedes commit response`,
    { timeout: watchdogMs(20000) },
    async () => {
      await page.viewport(320, 900);
      fixture = (await commands.safetyServer({ op: "start" })) as typeof fixture;
      await view();
      await patch({ action: "add_verified" });
      await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
      await openPanel();
      const id = verified().dataset.safetyTrigger!,
        section = () => rowById(id)!;
      let responseObserved = false;
      commitBarrier = async (result) => {
        const receipt = result.body as {
          stage?: string;
          receipt?: { stage: string };
          currentProjection: { evidenceRevision: string };
        };
        expect(result.status).toBe(200);
        expect(receipt.stage ?? receipt.receipt?.stage).toBe("verdict_committed");
        await expect
          .poll(() => ui!.stores.safety.getState().revision, { timeout: watchdogMs(5000) })
          .toBe(receipt.currentProjection.evidenceRevision);
        responseObserved = true;
      };
      const tick = ui!.stores.safety.getState().refreshTick;
      await userEvent.click(section().querySelector<HTMLElement>("[data-accept]")!);
      if (future) {
        await userEvent.click(page.getByRole("checkbox", { name: /Also trust .* from now on/ }));
        await userEvent.click(page.getByRole("button", { name: "Review rule", exact: true }));
        await expect
          .element(page.getByRole("group", { name: "Exact future rule review" }))
          .toBeVisible();
        await userEvent.click(
          page.getByRole("button", { name: "Save source rule and accept this input", exact: true }),
        );
      } else
        await userEvent.click(page.getByRole("button", { name: "Accept this input", exact: true }));
      // Protected publication and response delivery have no one-second product deadline.
      // First await the real committed response with its own live update observed;
      // then await React's acknowledgement. Both are bounded hang watchdogs.
      await expect.poll(() => responseObserved, { timeout: watchdogMs(5000) }).toBe(true);
      // The live update already moved the input to Accepted; no cancellation is reported.
      await expect
        .poll(() => section().textContent, { timeout: watchdogMs(5000) })
        .toContain("Accepted by you");
      expect(panel()!.textContent).not.toContain("Review cancelled");
      expect(panel()!.textContent).not.toContain("result is unknown");
      // The row moved to Accepted before the response; its reviewer still checks the receipt and reads afresh.
      await expect
        .poll(() => ui!.stores.safety.getState().refreshTick > tick, {
          timeout: watchdogMs(5000),
          message: "POST_COMMIT_READ_RUNS_AFTER_THE_ROW_MOVES",
        })
        .toBe(true);
    },
  );
test("fable F2 browser: cancel future preparation then individual review is accepted", async () => {
  await page.viewport(320, 900);
  fixture = (await commands.safetyServer({ op: "start" })) as typeof fixture;
  await view();
  await patch({ action: "add_verified" });
  await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
  await openPanel();
  const id = verified().dataset.safetyTrigger!,
    section = () => rowById(id)!;
  await userEvent.click(section().querySelector<HTMLElement>("[data-accept]")!);
  await userEvent.click(page.getByRole("checkbox", { name: /Also trust .* from now on/ }));
  await userEvent.click(page.getByRole("button", { name: "Review rule", exact: true }));
  await expect.element(page.getByRole("group", { name: "Exact future rule review" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Cancel rule review", exact: true }));
  await userEvent.click(section().querySelector<HTMLElement>("[data-accept]")!);
  await userEvent.click(page.getByRole("button", { name: "Accept this input", exact: true }));
  await expect.poll(() => section().textContent, { timeout: 5000 }).toContain("Accepted by you");
  ui!.stores.safety.getState().refresh();
  await expect.poll(() => ui!.stores.safety.getState().status).toBe("ready");
  expect(panel()!.textContent).not.toContain("No decision was sent");
  expect((await patch()).decisions).toHaveLength(1);
});

for (const width of [320, 1280])
  test(`${width}: refused fetches need no verdict and ended unknown delivery explains recovery`, async () => {
    await scene(width, "light");
    const state = ui!.stores.safety.getState();
    const entry = Object.values(state.records).find(
      (r) => r.kind === "occurrence" && r.entry?.toolUseId === "tool_a",
    )!;
    const identity = state.identity!;
    const projection = { ...state.projection!, unresolvedCount: 2 };
    const exposure = {
      id: "refused_fetch",
      sequence: "999999",
      observedAt: entry.observedAt,
      turnId: entry.turnId,
      bindingId: entry.bindingId,
      occurrenceId: entry.id,
      detailPruned: false,
      kind: "exposure" as const,
      state: "not_delivered" as const,
    };
    flushSync(() =>
      ui!.stores.safety.setState({
        identity,
        records: { ...state.records, [exposure.id]: exposure },
        projection,
      }),
    );
    await openPanel();
    const section = () => rowById(entry.id)!;
    expect(section().closest("[data-policy-accepted]"), "REFUSED_FETCH_IS_HISTORY").not.toBeNull();
    expect(section().textContent).toContain("Fetch refused before delivery");
    expect(section().querySelector("[data-accept]")).toBeNull();
    expect(panel()!.querySelector("[data-policy-accepted] summary")!.textContent).toContain(
      "1 refused before delivery",
    );
    flushSync(() =>
      ui!.stores.safety.setState({
        records: { ...state.records, [exposure.id]: { ...exposure, state: "interrupted_unknown" } },
        projection: state.projection,
      }),
    );
    expect(section().textContent).toContain("Delivery could not be confirmed");
    flushSync(() =>
      ui!.stores.safety.setState({
        records: { ...state.records, [exposure.id]: { ...exposure, state: "open" } },
        projection: { ...projection, coverage: { ...projection.coverage, epochs: [] } },
      }),
    );
    expect(section().textContent).not.toContain("Input is still arriving");
    expect(section().textContent).toContain("Delivery could not be confirmed");
    expect(section().textContent).toContain(
      width === 320 ? "New chat in the chat header" : "New conversation in Sessions",
    );
  });

test("a workspace search names the known source and a live recorder can still acknowledge coverage", async () => {
  await scene(320, "light");
  const state = ui!.stores.safety.getState();
  const projection = state.projection!;
  const epoch = {
    ...projection.coverage.epochs[0]!,
    status: "incomplete" as const,
    reason: "missing_detector_acknowledgement",
    endSequence: null,
  };
  const original = Object.values(state.records).find(
    (r) => r.kind === "occurrence" && r.entry?.toolUseId === "tool_c",
  );
  if (original?.kind !== "occurrence") throw new Error("Missing search");
  flushSync(() =>
    ui!.stores.safety.setState({
      records: {
        ...state.records,
        [original.id]: { ...original, source: "workspace_read", detector: "tool_search_output" },
      },
      projection: {
        ...projection,
        coverage: { ...projection.coverage, state: "incomplete", epochs: [epoch] },
      },
    }),
  );
  expect(discIn().getAttribute("aria-label"), "STARTING_RECORDER_IS_RECORDING").toMatch(
    /^Chat policy: recording input/,
  );
  await openPanel();
  expect(panel()!.querySelector("[data-policy-reason]")!.textContent).toContain(
    "Waiting for the host to confirm input recording",
  );
  expect(
    panel()!.querySelector('[data-policy-slot="footer"]')!.textContent,
    "STARTING_RECORDER_OFFERS_NO_NEW_CHAT",
  ).not.toContain("Start a new chat");
  expect(panel()!.textContent).not.toContain("Earlier inputs were not fully recorded");
  const detail = () => rowById(original.id)!;
  expect(detail().textContent).toContain("A matched path is in the workspace");
  expect(detail().textContent).not.toContain(
    "could not identify the source of every returned match",
  );
  for (const [source, label] of [
    ["staged_share", "Shared input"],
    ["chat_attachment", "Chat attachment"],
  ] as const) {
    flushSync(() =>
      ui!.stores.safety.setState({
        records: {
          ...state.records,
          [original.id]: { ...original, source, detector: "tool_search_output" },
        },
      }),
    );
    expect(detail().textContent).toContain(`Source · ${label}`);
    expect(detail().textContent).not.toContain("could not identify the source");
  }
});

/**
 * Show in chat in the real Chat page: the input's turn is behind "Show N
 * earlier messages", so the window opens as far as that turn and its step's
 * mark is focused and in view. Evidence is set on the store directly; the
 * page's own socket is not opened.
 */
for (const width of [390, 1280])
  test(`${width}: Show in chat reaches an input outside the rendered message window`, async () => {
    await page.viewport(width, 800);
    document.documentElement.dataset.theme = "light";
    ui = createBrainUiRoot({ storage: null });
    ui.connection.connect = () => () => {};
    const at = Date.UTC(2026, 6, 12, 4, 40);
    const early: ChatMessage = {
      ...defaultMessage,
      id: "early",
      turnId: "early-turn",
      timestamp: at,
    };
    const filler: ChatMessage[] = Array.from(
      { length: 60 },
      (_, i) =>
        ({
          id: `m${i}`,
          turnId: `t${i}`,
          role: i % 2 ? "assistant" : "user",
          content: `Day ${i + 1} at sea: the crew rows on.`,
          isStreaming: false,
          timestamp: at + (i + 1) * 60_000,
          toolCalls: [],
          parts: [{ kind: "text", text: `Day ${i + 1} at sea: the crew rows on.` }],
        }) as ChatMessage,
    );
    const messages = [early, ...filler];
    ui.stores.chat.setState({
      activeSessionId: "ithaca",
      buffers: {
        ithaca: {
          messages,
          isStreaming: false,
          askUser: null,
          lastTouched: messages.at(-1)!.timestamp,
        },
      },
    });
    const session = { sessionId: "ithaca", historyOwnerId: "odysseus", historyGeneration: "1" };
    const occurrence: SafetyRecord = {
      kind: "occurrence",
      id: "occ_early",
      sequence: "1",
      observedAt: at,
      turnId: "early-turn",
      bindingId: "binding_early",
      occurrenceId: "occ_early",
      detailPruned: false,
      epochId: "epoch_1",
      source: "web_fetch",
      operationId: null,
      signalId: null,
      exposureId: null,
      exposure: "finalized",
      summary: "Sailing notice",
      entry: { kind: "tool", toolUseId: "tool_a" },
      detector: "proxy_input",
      provenance: null,
    };
    ui.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      identity: session,
      normal: false,
      revision: "1",
      records: { occ_early: occurrence },
      capabilities: { ...SAFETY_READ_CAPABILITIES, review: true },
      projection: {
        session,
        evidenceRevision: "1",
        unresolvedCount: 1,
        earliestUnresolvedId: "occ_early",
        pendingCount: 0,
        restriction: "restricted",
        reasons: ["unresolved"],
        coverage: {
          detectorVersion: 1,
          state: "complete",
          epochs: [
            {
              id: "epoch_1",
              backendId: "claude",
              startSequence: "0",
              endSequence: null,
              mandatory: [],
              acknowledged: [],
              status: "complete",
              reason: null,
            },
          ],
          exclusions: [],
        },
      },
    });
    host = document.createElement("div");
    host.style.cssText = `position:fixed;inset:0;display:flex;flex-direction:column;width:${width}px;height:800px`;
    document.body.append(host);
    renderer = createRoot(host);
    flushSync(() =>
      renderer!.render(
        <BrainUiProvider root={ui!}>
          <ChatPage />
        </BrainUiProvider>,
      ),
    );
    await expect
      .poll(() => host!.querySelector("[data-safety-indicator]"), {
        message: "EARLY_TURN_STARTS_OUTSIDE_THE_WINDOW",
      })
      .toBeNull();
    expect(host!.textContent).toMatch(/Show \d+ earlier messages?/);
    const disc = discIn();
    expect(disc.getAttribute("aria-label")).toBe("Chat policy: 1 input to review");
    // This project emulates the OS reduced-motion preference: recording draws a static ring.
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches, "REDUCED_MOTION_PREMISE").toBe(
      true,
    );
    const live = ui!.stores.safety.getState().projection!;
    flushSync(() => ui!.stores.safety.setState({ projection: { ...live, pendingCount: 1 } }));
    expect(disc.getAttribute("aria-label")).toBe("Chat policy: recording input, 1 input to review");
    expect(
      disc.firstElementChild!.getAnimations().filter((a) => a instanceof CSSAnimation),
      "OS_REDUCED_MOTION_STOPS_THE_PULSE",
    ).toHaveLength(0);
    flushSync(() => ui!.stores.safety.setState({ projection: live }));
    const discBox = disc.getBoundingClientRect(),
      area = disc.parentElement!.getBoundingClientRect();
    expect(discBox.left - area.left, "DISC_IS_TOP_LEFT").toBeLessThanOrEqual(16);
    expect(discBox.top - area.top, "DISC_IS_IN_THE_TOP_BAND").toBeLessThanOrEqual(10);
    await openPanel(disc);
    await userEvent.click(page.getByRole("button", { name: "Show Web fetch in chat" }));
    await expect.poll(() => panel(), { message: "SHOW_IN_CHAT_CLOSES_THE_PANEL" }).toBeNull();
    await expect
      .poll(
        () =>
          document.activeElement
            ?.closest("[data-safety-indicator]")
            ?.getAttribute("data-occurrences"),
        { message: "SHOW_IN_CHAT_FOCUSES_THE_STEP_MARK" },
      )
      .toBe("occ_early");
    const mark = document.activeElement!.getBoundingClientRect(),
      scroller = document.activeElement!.closest(".overflow-y-auto")!.getBoundingClientRect();
    expect(
      mark.top >= scroller.top && mark.bottom <= scroller.bottom,
      "SHOW_IN_CHAT_SCROLLS_THE_STEP_INTO_VIEW",
    ).toBe(true);
  });
