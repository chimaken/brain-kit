// Render test for labels that read the shared clock against data that
// arrived between two of its beats (#5482, #5488): the data owner records the
// device clock when the data arrives, and the view formats against the later
// of that reading and its tick, on the first render. Timers and `Date.now`
// are a clock the test moves. Queries come from `render()`, never `screen`
// (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import type {
  InboxQueueItem,
  StorageHistoryObservation,
  StorageHistoryResponse,
} from "@schlessera/brain-ui-sdk/protocol";

import { QueueView } from "../../src/components/activity/queue-view.js";
import { StorageHistoryTable } from "../../src/components/settings/storage/storage-history-table.js";
import { useStorageGuidance } from "../../src/components/settings/storage/use-storage-guidance.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const saved = (["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
);
const savedNow = Object.getOwnPropertyDescriptor(Date, "now")!;
const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  for (const [key, descriptor] of saved) Object.defineProperty(globalThis, key, descriptor);
  Object.defineProperty(Date, "now", savedNow);
});

// A whole multiple of every cadence used here (one second, one minute).
const START = 60_000_000;
function controlledClock() {
  // Timers run on elapsed time; `Date.now` reads it plus a wall offset that a step moves.
  let now = START;
  let wall = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; every?: number; run: () => void }>();
  Object.defineProperty(globalThis, "setTimeout", {
    ...saved[0]![1],
    value: (run: () => void, delay = 0) => {
      timers.set(++seq, { at: now + delay, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...saved[1]![1],
    value: (id: number) => {
      timers.delete(id);
    },
  });
  Object.defineProperty(globalThis, "setInterval", {
    ...saved[2]![1],
    value: (run: () => void, every = 0) => {
      timers.set(++seq, { at: now + every, every, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearInterval", {
    ...saved[3]![1],
    value: (id: number) => {
      timers.delete(id);
    },
  });
  Object.defineProperty(Date, "now", { ...savedNow, value: () => now + wall });
  return {
    /** Time passes and every timer fires when it is due. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        now = Math.max(now, next[1].at);
        if (next[1].every) next[1].at += next[1].every;
        else timers.delete(next[0]);
        act(() => next[1].run());
      }
      now = end;
    },
    /** The wall clock steps (a manual change, a time sync); pending timers keep their own time. */
    stepWall(ms: number) {
      wall += ms;
    },
  };
}

// Storage history (#5482): the evidence store reads it from the host.
const IDENTITY = "ithaca-volume";
function observation(at: number): StorageHistoryObservation {
  const owner = { logical: 1_000, allocated: 4_096 };
  return {
    tier: "six-hour",
    gap: false,
    at,
    startedAt: at - 500,
    source: "refresh",
    collector: "ithaca",
    scope: "a".repeat(32),
    basis: "storage-v1",
    coverage: "complete",
    reason: "none",
    capacities: [
      {
        identity: IDENTITY,
        rootScope: "b".repeat(32),
        total: 1_000_000,
        used: 400_000,
        free: 600_000,
        available: 600_000,
        coverage: "complete",
        owners: { brain: owner, app: owner, operator: owner },
        union: owner,
      },
    ],
  };
}
function history(at: number): StorageHistoryResponse {
  return {
    version: 1,
    state: "available",
    paused: null,
    pending: false,
    lastObservedAt: at,
    payloadBytes: null,
    limits: { sixHour: 64, daily: 90, weekly: 32, capacities: 4, payloadBytes: 262144 },
    observations: [observation(at)],
  };
}
function StorageProbe({ root }: { root: BrainUiRoot }) {
  const evidence = useStorageGuidance(root, true);
  return evidence.history ? (
    <StorageHistoryTable
      history={evidence.history}
      receivedAt={evidence.historyReceivedAt}
      identity={IDENTITY}
      tier="six-hour"
    />
  ) : null;
}
async function storage(observedAt: number) {
  let served = history(observedAt);
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) =>
      url.endsWith("/storage/history")
        ? Response.json(served)
        : url.endsWith("/storage/guidance")
          ? Response.json({ version: 1, capacities: [] })
          : Response.json({}, { status: 404 }),
  });
  roots.push(root);
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <BrainUiProvider root={root}>
        <StorageProbe root={root} />
      </BrainUiProvider>,
    );
    await settled();
  });
  return {
    view,
    /** The host's history now carries an observation at `at`, and the pane's refocus reads it again. */
    async observe(at: number) {
      served = history(at);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await settled();
      });
    },
  };
}
// The store's reads resolve on a real macrotask; the controlled clock does not move meanwhile.
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const text = (view: ReturnType<typeof render>) => view.container.textContent ?? "";

test("an observation that arrives between two beats shows its age and its provisional bucket on the first render (#5482)", async () => {
  const clock = controlledClock();
  const { view, observe } = await storage(START - 60_000);
  expect(text(view)).toContain("1 minute ago");
  // Six tenths of a second after the beat, a refresh reads an observation taken half a second after it.
  clock.advance(600);
  await observe(START + 500);
  expect(text(view), "the new observation's age, read against its arrival").toContain(
    "0 seconds ago",
  );
  expect(
    text(view),
    "no clock disagreement for an observation older than its arrival",
  ).not.toContain("Clock ordering unknown");
  expect(text(view), "the current bucket is provisional").toContain("Current bucket · provisional");
  clock.advance(1400);
  expect(text(view), "the next beat moves the age on").toContain("1 second ago");
});

test("an observation dated after the device's clock at arrival still says its clock ordering is unknown (#5482)", async () => {
  const clock = controlledClock();
  const { view, observe } = await storage(START - 60_000);
  clock.advance(600);
  await observe(START + 5_000);
  expect(text(view), "a future observation is a clock disagreement").toContain(
    "Clock ordering unknown",
  );
  expect(text(view), "a future observation is not the current bucket's").not.toContain(
    "provisional",
  );
});

test("after the wall clock steps back, a fresh observation's age keeps ticking on each beat (#5482, #5475)", async () => {
  const clock = controlledClock();
  const { view, observe } = await storage(START - 60_000);
  clock.advance(600);
  await observe(START + 500);
  expect(text(view)).toContain("0 seconds ago");
  clock.stepWall(-30_000);
  clock.advance(400);
  expect(text(view), "the beat after the step reads the stepped clock, not the arrival").toContain(
    "Clock ordering unknown",
  );
  clock.advance(30_000);
  expect(text(view), "and the age moves on with the clock").toContain("0 seconds ago");
  clock.advance(1000);
  expect(text(view)).toContain("1 second ago");
});

// Queue leases (#5488): the inbox store mirrors the server's queue.
const T = START;
function claim(leaseUntil: number): InboxQueueItem {
  return {
    id: "ithaca-triage",
    dedupKey: "ithaca-triage",
    threadId: "ithaca",
    queue: "queue",
    type: "triage",
    status: "claimed",
    version: 1,
    attempts: 1,
    maxAttempts: 3,
    createdAt: T,
    updatedAt: T,
    expiresAt: T + 86_400_000,
    claimedAt: leaseUntil - 300_000,
    leaseUntil,
    payload: { stagingId: "ithaca-notice" },
  };
}
function queue() {
  const root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  roots.push(root);
  const inbox = root.stores.inbox.getState();
  inbox.setSupported(true);
  inbox.applySnapshot({
    type: "inbox_snapshot",
    view: "actions",
    threads: [],
    items: [],
    highWaterSeq: {},
    cursor: 1,
  });
  inbox.applySnapshot({
    type: "inbox_snapshot",
    view: "queue",
    threads: [],
    items: [],
    highWaterSeq: {},
    cursor: 1,
  });
  const view = render(
    <BrainUiProvider root={root}>
      <QueueView focusId={null} onBack={() => {}} onOpenAction={() => {}} onOpenItem={() => {}} />
    </BrainUiProvider>,
  );
  let seq = 0;
  return {
    view,
    /** The server's delta: the item is claimed with a lease until `leaseUntil`. */
    claimed(leaseUntil: number) {
      const item = claim(leaseUntil);
      act(() =>
        root.stores.inbox.getState().applyDelta({
          type: "inbox_delta",
          view: "queue",
          change: {
            changeId: ++seq,
            threadId: "ithaca",
            seq,
            kind: "upsert_item",
            itemId: item.id,
            item,
          },
        }),
      );
    },
  };
}
const lease = (view: ReturnType<typeof render>) => /lease \d+m left/.exec(text(view))?.[0];

test("a five-minute lease claimed forty seconds after a minute beat reads five minutes on its first render (#5488)", () => {
  const clock = controlledClock();
  const { view, claimed } = queue();
  clock.advance(40_000);
  claimed(Date.now() + 300_000);
  expect(lease(view), "the lease reads against its arrival, not the last beat").toBe(
    "lease 5m left",
  );
});

test("a lease label counts down on each minute beat with no other render (#5488)", () => {
  const clock = controlledClock();
  const { view, claimed } = queue();
  clock.advance(40_000);
  claimed(Date.now() + 300_000);
  clock.advance(20_000);
  expect(lease(view), "4m40s left at the first beat").toBe("lease 5m left");
  clock.advance(60_000);
  expect(lease(view), "3m40s left at the next").toBe("lease 4m left");
  clock.advance(60_000);
  expect(lease(view), "2m40s left at the one after").toBe("lease 3m left");
});

test("after the wall clock steps back, a fresh lease keeps counting on each minute beat (#5488, #5475)", () => {
  const clock = controlledClock();
  const { view, claimed } = queue();
  clock.advance(40_000);
  claimed(Date.now() + 300_000);
  clock.stepWall(-600_000);
  clock.advance(20_000);
  expect(lease(view), "14m40s left on the stepped clock at the first beat").toBe("lease 15m left");
  clock.advance(60_000);
  expect(lease(view), "and a minute less at the next").toBe("lease 14m left");
});
