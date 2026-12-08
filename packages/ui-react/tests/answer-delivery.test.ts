/**
 * The answer queue (#910) against the approved policies: Recovery B, Lifetime
 * B and Queue A. It drives the real queue and the real chat store; the
 * transport is a recording fake, so every frame the queue would put on the
 * socket is visible, and time is a hand-moved clock with hand-fired timers.
 *
 * The real socket, browser storage and two real tabs are exercised by
 * scripts/probes/answer-delivery/ in Chromium against the real host.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { ClientMessage, ServerAskAnswerReceipt } from "@schlessera/brain-ui-sdk/protocol";

import { createBrainUiRoot } from "../src/root";
import { createAnswerDelivery, type SubmitAnswer } from "../src/lib/answer-delivery/manager";
import { createMemoryAnswerStorage, type AnswerStorage } from "../src/lib/answer-delivery/storage";
import type { TabCoordinator, TabMessage } from "../src/lib/answer-delivery/tabs";
import { createTabHub } from "../src/lib/answer-delivery/tabs";
import {
  MAX_QUEUED_ANSWERS,
  type AnswerPayload,
  type QueuedAnswer,
} from "../src/lib/answer-delivery/types";

const T0 = Date.UTC(2026, 6, 12, 7, 41);
// Independent policy oracle from the answer-delivery decision: changing the
// implementation bounds must not move the admission, expiry or timer inputs.
const BYTE_LIMIT = 16 * 1024 * 1024;
const REPLAY_AGE = 24 * 60 * 60 * 1000;
const RECEIPT_WAIT = 5_000;

/** One nonempty, multibyte answer per kind. */
const PAYLOADS: Record<AnswerPayload["kind"], AnswerPayload> = {
  ask_user: { kind: "ask_user", answers: { "Which harbour first?": "Ithaca — Ἰθάκη" } },
  ask_user_list: {
    kind: "ask_user_list",
    answers: { oars: "Aboard" },
    notes: { wine: "Maron’s gift \u{1F377}" },
  },
  ask_user_rank: { kind: "ask_user_rank", order: ["scheria", "aeolia"], unchanged: false },
  ask_user_form: {
    kind: "ask_user_form",
    answers: { course: { value: "Coast → Scheria" } },
    visibleNodes: ["course"],
  },
};
const WIRE_PAYLOADS = {
  ask_user: { answers: { "Which harbour first?": "Ithaca — Ἰθάκη" } },
  ask_user_list: { answers: { oars: "Aboard" }, notes: { wine: "Maron’s gift \u{1F377}" } },
  ask_user_rank: { order: ["scheria", "aeolia"], unchanged: false },
  ask_user_form: { answers: { course: { value: "Coast → Scheria" } } },
};
const KINDS = Object.keys(PAYLOADS) as AnswerPayload["kind"][];

async function harness(
  options: {
    storage?: AnswerStorage | null;
    tabs?: ReturnType<ReturnType<typeof createTabHub>["tab"]> | null;
    now?: { t: number };
    start?: boolean;
  } = {},
) {
  const root = createBrainUiRoot({ storage: null });
  const clock = options.now ?? { t: T0 };
  const timers: Array<{ at: number; fn: () => void; cleared: boolean }> = [];
  const sent: ClientMessage[] = [];
  const net = {
    ready: false,
    receipts: true,
    principal: "principal-odysseus" as string | null,
    open: true,
    probes: 0,
  };
  const storage = options.storage === undefined ? createMemoryAnswerStorage() : options.storage;
  // This device has met its principal before, so an answer submitted while
  // offline knows whose it is.
  if (storage) await storage.setPrincipalKey("principal-odysseus").catch(() => {});
  const queue = createAnswerDelivery({
    chat: root.stores.chat,
    storage,
    tabs: options.tabs ?? null,
    transport: {
      send: (m) => {
        if (!net.ready || !net.open) return false;
        sent.push(m);
        return true;
      },
      ready: () => net.ready,
      supportsReceipts: () => net.receipts,
      principalKey: () => (net.ready ? net.principal : null),
      checkLiveness: () => {
        net.probes++;
      },
    },
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { at: clock.t + ms, fn, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (h) => {
      if (h) (h as { cleared: boolean }).cleared = true;
    },
  });
  /** Move the clock and fire whatever came due. */
  const advance = (ms: number) => {
    clock.t += ms;
    for (const timer of [...timers]) {
      if (!timer.cleared && timer.at <= clock.t) {
        timer.cleared = true;
        timer.fn();
      }
    }
  };
  const connect = () => {
    net.ready = true;
    queue.connected();
  };
  const disconnect = () => {
    net.ready = false;
    queue.disconnected();
  };
  const receipt = (r: Omit<ServerAskAnswerReceipt, "type">) =>
    queue.receipt({ type: "ask_answer_receipt", ...r });
  const delivery = (requestId = "req-1") => root.stores.chat.getState().deliveries[requestId];
  const answers = () => sent.filter((m) => m.type.endsWith("_response"));
  const statuses = () => sent.filter((m) => m.type === "ask_answer_status");
  /** A session buffer whose last assistant message holds the four kinds of request. */
  const chat = root.stores.chat.getState();
  chat.setActiveSession("s1");
  chat.startAssistantMessage("s1");
  chat.setAskUserRequest(
    "s1",
    "req-1",
    [
      {
        question: "Which harbour first?",
        header: "Harbour",
        multiSelect: false,
        options: [{ label: "Ithaca", description: "Home" }],
      },
    ],
    "turn-1",
  );
  const submit = (kind: AnswerPayload["kind"] = "ask_user", extra: Partial<SubmitAnswer> = {}) =>
    queue.submit({
      requestId: "req-1",
      sessionId: "s1",
      turnId: "turn-1",
      payload: PAYLOADS[kind],
      ...extra,
    });
  if (options.start !== false) await queue.start();
  return {
    root,
    queue,
    sent,
    net,
    storage,
    clock,
    advance,
    connect,
    disconnect,
    receipt,
    delivery,
    answers,
    statuses,
    submit,
    timers,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("a host hello overtakes the stored principal read", () => {
  test("logout during the principal read cannot restore an offline admission key", async () => {
    const storage = createMemoryAnswerStorage();
    let finishRead!: (key: string | null) => void;
    const read = new Promise<string | null>((resolve) => {
      finishRead = resolve;
    });
    const h = await harness({ storage: { ...storage, getPrincipalKey: () => read }, start: false });
    try {
      const started = h.queue.start();
      h.connect();
      await h.queue.logout();
      finishRead("principal-penelope");
      await started;
      h.disconnect();
      expect(await h.submit()).toBe("refused");
      expect(h.delivery()?.state).toBe("notSaved");
      expect(storage.records.size).toBe(0);
      expect(h.sent).toEqual([]);
    } finally {
      h.queue.dispose();
      h.root.dispose();
    }
  });

  for (const kind of KINDS) {
    for (const oldPrincipal of [null, "principal-penelope"]) {
      test(`${kind}: a late ${oldPrincipal ?? "empty"} read cannot replace the connected principal for offline Submit`, async () => {
        const storage = createMemoryAnswerStorage();
        let finishRead!: (key: string | null) => void;
        const read = new Promise<string | null>((resolve) => {
          finishRead = resolve;
        });
        const h = await harness({
          storage: { ...storage, getPrincipalKey: () => read },
          start: false,
        });
        try {
          const started = h.queue.start();
          h.connect();
          finishRead(oldPrincipal);
          await started;
          h.disconnect();
          expect(await h.submit(kind)).toBe("admitted");
          expect(h.delivery()?.state).toBe("queued");
          expect(storage.records.size).toBe(1);
          expect([...storage.records.values()][0]).toMatchObject({
            principalKey: "principal-odysseus",
            requestId: "req-1",
            sessionId: "s1",
            payload: PAYLOADS[kind],
            sent: false,
          });
          expect(h.sent).toEqual([]);
        } finally {
          h.queue.dispose();
          h.root.dispose();
        }
      });
    }
  }
});

describe("takeover continuation authority", () => {
  for (const outcome of ["read", "fallback"] as const) {
    for (const invalidate of ["removed", "replaced", "disposed", "logout", "none"] as const) {
      test(`${outcome}: ${invalidate} while takeover reads storage`, async () => {
        const storage = createMemoryAnswerStorage();
        let listener!: (message: TabMessage) => void;
        const grants: Array<() => void> = [];
        const posted: TabMessage[] = [];
        const tabs: TabCoordinator = {
          post: (message) => {
            posted.push(message);
          },
          subscribe(fn) {
            listener = fn;
            return () => {};
          },
          claim(_id, onOwned) {
            grants.push(onOwned);
            return () => {};
          },
          exclusive: (_name, fn) => fn(),
          dispose() {},
        };
        let finish!: (records: unknown[]) => void, fail!: (error: Error) => void;
        const read = new Promise<unknown[]>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        });
        let hold = false;
        const h = await harness({
          storage: { ...storage, load: () => (hold ? read : storage.load()) },
          tabs,
        });
        const item: QueuedAnswer = {
          v: 1,
          submissionId: "submission-odysseus",
          principalKey: "principal-odysseus",
          requestId: "req-1",
          sessionId: "s1",
          turnId: "turn-1",
          payload: PAYLOADS.ask_user,
          submittedAt: T0,
          sent: true,
        };
        try {
          h.connect();
          listener({ type: "item", item });
          hold = true;
          const completed = Promise.resolve(grants[0]!());
          expect(h.queue.held()).toHaveLength(1);
          expect(h.queue.held()[0]?.owned).toBe(false);
          if (invalidate === "disposed") h.queue.dispose();
          else if (invalidate === "logout") await h.queue.logout();
          else if (invalidate !== "none") {
            listener({
              type: "removed",
              submissionId: item.submissionId,
              requestId: item.requestId,
              delivery: {
                requestId: item.requestId,
                submissionId: item.submissionId,
                sessionId: item.sessionId,
                payload: item.payload,
                submittedAt: T0,
                state: "answered",
              },
            });
            if (invalidate === "replaced")
              listener({ type: "item", item: { ...item, sent: false } });
          }
          const before = {
            view: h.delivery(),
            posted: posted.length,
            sent: h.sent.length,
            timers: h.timers.length,
          };
          // Both successful snapshot and failed-read fallback must obey the
          // same authority boundary. Join the real async claim continuation.
          if (outcome === "fallback") fail(new Error("Storage read refused"));
          else finish([item]);
          await completed;
          if (invalidate === "none") {
            expect(h.queue.held()[0]?.owned).toBe(true);
            expect(h.statuses()).toHaveLength(1);
            expect(h.delivery()?.state).toBe("awaiting");
          } else {
            expect(h.delivery()).toEqual(before.view);
            expect(posted).toHaveLength(before.posted);
            expect(h.sent).toHaveLength(before.sent);
            expect(h.timers).toHaveLength(before.timers);
            expect(h.queue.held()).toEqual(
              invalidate === "replaced" ? [{ ...item, sent: false, owned: false }] : [],
            );
          }
          h.advance(RECEIPT_WAIT);
          if (invalidate !== "none") expect(h.sent).toHaveLength(before.sent);
          expect(h.answers()).toEqual([]);
        } finally {
          finish([]);
          h.queue.dispose();
          h.root.dispose();
          tabs.dispose();
        }
      });
    }
  }
});

describe("submitting online", () => {
  for (const kind of KINDS) {
    test(`${kind}: saved, sent with its binding, and answered only on the receipt`, async () => {
      const h = await harness();
      h.connect();
      const pending = h.submit(kind);
      expect(h.delivery()?.state).toBe("saving");
      await pending;
      expect(h.answers()).toHaveLength(1);
      const frame = h.answers()[0] as ClientMessage & { submissionId: string };
      expect(frame).toMatchObject({
        type: `${kind}_response`,
        requestId: "req-1",
        turnId: "turn-1",
        sessionId: "s1",
        ...WIRE_PAYLOADS[kind],
      });
      expect(frame.submissionId).toBeTruthy();
      // Sent is not accepted.
      expect(h.delivery()?.state).toBe("awaiting");
      expect((h.storage as ReturnType<typeof createMemoryAnswerStorage>).records.size).toBe(1);
      h.receipt({ requestId: "req-1", submissionId: frame.submissionId, state: "accepted" });
      expect(h.delivery()?.state).toBe("answered");
      expect(h.delivery()?.payload).toEqual(PAYLOADS[kind]);
      expect((h.storage as ReturnType<typeof createMemoryAnswerStorage>).records.size).toBe(0);
    });
  }

  test("a second tap while the first is saving is not a second answer", async () => {
    const h = await harness();
    h.connect();
    await Promise.all([h.submit(), h.submit(), h.submit()]);
    expect(h.answers()).toHaveLength(1);
  });

  test("no receipt in 5 s: probe the socket and ask again, same submission", async () => {
    const h = await harness();
    h.connect();
    await h.submit();
    const id = (h.answers()[0] as { submissionId: string }).submissionId;
    h.advance(RECEIPT_WAIT - 1);
    expect(h.net.probes).toBe(0);
    h.advance(1);
    expect(h.net.probes).toBe(1);
    expect(h.statuses()).toEqual([
      { type: "ask_answer_status", requestId: "req-1", submissionId: id, sessionId: "s1" },
    ]);
    expect(h.delivery()?.state).toBe("awaiting");
  });

  test("a card that does not know its turn asks the host before answering", async () => {
    const h = await harness();
    h.connect();
    await h.submit("ask_user", { turnId: undefined });
    expect(h.answers()).toEqual([]);
    const id = (h.statuses()[0] as { submissionId: string }).submissionId;
    h.receipt({
      requestId: "req-1",
      submissionId: id,
      state: "pending",
      turnId: "turn-1",
      sessionId: "s1",
    });
    await flush();
    expect(h.answers()[0]).toMatchObject({ submissionId: id, turnId: "turn-1" });
  });

  test("a closed receipt is final and visible, and nothing is replayed", async () => {
    const h = await harness();
    h.connect();
    await h.submit();
    const id = (h.answers()[0] as { submissionId: string }).submissionId;
    h.receipt({ requestId: "req-1", submissionId: id, state: "closed", reason: "ended" });
    expect(h.delivery()).toMatchObject({ state: "closed", reason: "ended" });
    h.disconnect();
    h.connect();
    expect(h.sent).toHaveLength(1);
  });
});

describe("submitting offline", () => {
  test("the answer is committed before it is shown as queued", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let committed = false;
    const put = storage.put;
    storage.put = async (item) => {
      await put(item);
      committed = true;
    };
    const pending = h.submit();
    expect(h.delivery()?.state).toBe("saving");
    expect(committed).toBe(false);
    await pending;
    expect(committed).toBe(true);
    expect(h.delivery()?.state).toBe("queued");
    expect(h.sent).toEqual([]);
  });

  test("a storage failure shows Not saved, sends nothing, and keeps the card editable", async () => {
    const storage = createMemoryAnswerStorage();
    storage.put = async () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    };
    const h = await harness({ storage });
    h.connect();
    await h.submit();
    expect(h.delivery()?.state).toBe("notSaved");
    expect(h.sent).toEqual([]);
    const exchange = h.root.stores.chat.getState().buffers.s1!.messages.at(-1)!
      .askUserExchanges![0]!;
    expect(exchange.answers).toBeUndefined();
  });

  test("no storage at all: Not saved", async () => {
    const h = await harness({ storage: null });
    h.connect();
    await h.submit();
    expect(h.delivery()?.state).toBe("notSaved");
  });

  test("reconnecting asks for status first, then sends only while the host waits", async () => {
    const h = await harness();
    await h.submit();
    h.connect();
    expect(h.answers()).toEqual([]);
    const id = (h.statuses()[0] as { submissionId: string }).submissionId;
    h.receipt({
      requestId: "req-1",
      submissionId: id,
      state: "pending",
      turnId: "turn-1",
      sessionId: "s1",
    });
    await flush();
    expect(h.answers()).toHaveLength(1);
    expect((h.answers()[0] as { submissionId: string }).submissionId).toBe(id);
  });

  test("an answer the host already took, whose receipt was lost, is answered without sending it again", async () => {
    const h = await harness();
    h.connect();
    await h.submit();
    const id = (h.answers()[0] as { submissionId: string }).submissionId;
    h.disconnect();
    h.connect();
    expect(h.statuses()).toHaveLength(1);
    h.receipt({ requestId: "req-1", submissionId: id, state: "accepted" });
    expect(h.delivery()?.state).toBe("answered");
    expect(h.answers()).toHaveLength(1);
  });

  test("Cancel sending stops replay; the host's status decides whether Edit is offered", async () => {
    const h = await harness();
    await h.submit();
    await h.queue.cancel("req-1");
    expect(h.delivery()?.state).toBe("cancelled");
    expect(h.delivery()?.editable).toBeUndefined();
    expect((h.storage as ReturnType<typeof createMemoryAnswerStorage>).records.size).toBe(0);
    h.connect();
    // Nothing is replayed; the host is only asked whether Edit is honest.
    expect(h.answers()).toEqual([]);
    expect(h.statuses()).toHaveLength(1);
    const id = (h.statuses()[0] as { submissionId: string }).submissionId;
    h.receipt({ requestId: "req-1", submissionId: id, state: "pending", turnId: "turn-1" });
    expect(h.delivery()).toMatchObject({ state: "cancelled", editable: true });
    expect(h.answers()).toEqual([]);
  });

  test("dismissing a question drops an answer that was never admitted", async () => {
    const h = await harness({ storage: null });
    h.connect();
    await h.submit();
    expect(h.delivery()?.state).toBe("notSaved");
    h.queue.dismissed("req-1");
    expect(h.delivery()).toBeUndefined();
    await h.queue.retry("req-1");
    expect(h.delivery()).toBeUndefined();
  });

  test("Cancel asks the host; still waiting allows Edit, which reopens the card", async () => {
    const h = await harness();
    await h.submit();
    h.connect();
    const id = (h.statuses()[0] as { submissionId: string }).submissionId;
    h.sent.length = 0;
    // The status reply has not come back yet; the answer was never sent.
    await h.queue.cancel("req-1");
    const query = h.statuses()[0] as { submissionId: string };
    expect(query.submissionId).toBe(id);
    h.receipt({ requestId: "req-1", submissionId: id, state: "pending", turnId: "turn-1" });
    expect(h.delivery()).toMatchObject({ state: "cancelled", editable: true });
    expect(h.answers()).toEqual([]);
    h.queue.edit("req-1");
    expect(h.delivery()).toBeUndefined();
    const exchange = h.root.stores.chat.getState().buffers.s1!.messages.at(-1)!
      .askUserExchanges![0]!;
    expect(exchange.answers).toBeUndefined();
  });

  test("a cancel the host already accepted shows Answered, never Cancelled", async () => {
    const h = await harness();
    await h.submit();
    const id = h.queue.held()[0]!.submissionId;
    await h.queue.cancel("req-1");
    h.net.ready = true;
    h.receipt({ requestId: "req-1", submissionId: id, state: "accepted" });
    expect(h.delivery()?.state).toBe("answered");
  });

  test("a possibly delivered answer cannot be cancelled", async () => {
    const h = await harness();
    h.connect();
    await h.submit();
    h.disconnect();
    await h.queue.cancel("req-1");
    expect(h.delivery()?.state).toBe("awaiting");
    expect(h.queue.held()).toHaveLength(1);
  });
});

describe("cancellation continuation authority", () => {
  for (const deletion of ["success", "failure"] as const) {
    for (const principalChange of [false, true]) {
      test(`${deletion}: cancellation deletion across ${principalChange ? "a different" : "the same"} principal connection`, async () => {
        const storage = createMemoryAnswerStorage();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered!: () => void;
        const deleting = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const remove = storage.remove;
        let first = true;
        storage.remove = async (id) => {
          if (first) {
            first = false;
            entered();
            await gate;
            if (deletion === "failure") throw new Error("device deletion refused");
          }
          await remove(id);
        };
        const h = await harness({ storage });
        let completed: Promise<void> | undefined;
        try {
          expect(await h.submit()).toBe("admitted");
          const id = h.queue.held()[0]!.submissionId;
          completed = h.queue.cancel("req-1");
          await deleting;
          expect(h.queue.held()).toHaveLength(1);
          expect(storage.records.size).toBe(1);
          if (principalChange) h.net.principal = "principal-penelope";
          h.connect();
          const connectedDelivery = h.delivery();
          expect(connectedDelivery?.state).toBe(principalChange ? "signedOut" : "queued");
          expect(h.queue.held()).toHaveLength(principalChange ? 0 : 1);
          expect(h.sent).toEqual([]);
          h.clock.t += 100;
          release();
          await completed;
          if (principalChange) {
            // Preserve the exact newer outcome, including its settlement time.
            // The failed-delete fallback must not settle the forgotten entry again.
            expect(h.delivery()).toBe(connectedDelivery);
            expect(h.delivery()?.state).toBe("signedOut");
            expect(h.queue.held()).toEqual([]);
            expect(storage.records.size).toBe(0);
            expect(h.sent).toEqual([]);
            h.receipt({ requestId: "req-1", submissionId: id, state: "accepted" });
            expect(h.delivery()).toBe(connectedDelivery);
          } else {
            expect(h.delivery()?.state).toBe(deletion === "success" ? "cancelled" : "queued");
            expect(h.queue.held()).toHaveLength(deletion === "success" ? 0 : 1);
            expect(storage.records.size).toBe(deletion === "success" ? 0 : 1);
            expect(h.statuses()).toEqual([
              {
                type: "ask_answer_status",
                requestId: "req-1",
                submissionId: id,
                sessionId: "s1",
              },
            ]);
            expect(h.answers()).toEqual([]);
          }
        } finally {
          release();
          await completed;
          h.queue.dispose();
          h.root.dispose();
        }
      });
    }
  }
});

describe("Lifetime B: reload", () => {
  for (const kind of KINDS) {
    test(`${kind}: a reloaded page restores the full answer and settles it once`, async () => {
      const storage = createMemoryAnswerStorage();
      const clock = { t: T0 };
      const first = await harness({ storage, now: clock });
      await first.submit(kind);
      const stored = [...storage.records.values()][0] as QueuedAnswer;
      first.queue.dispose();

      clock.t += 60_000;
      const second = await harness({ storage, now: clock });
      await second.queue.start();
      expect(second.delivery()).toMatchObject({
        state: "queued",
        payload: PAYLOADS[kind],
        submittedAt: T0,
        submissionId: stored.submissionId,
      });
      second.connect();
      second.receipt({
        requestId: "req-1",
        submissionId: stored.submissionId,
        state: "pending",
        turnId: "turn-1",
        sessionId: "s1",
      });
      await flush();
      expect(second.answers()).toHaveLength(1);
      expect(second.answers()[0]).toMatchObject({
        submissionId: stored.submissionId,
        turnId: "turn-1",
      });
      second.receipt({ requestId: "req-1", submissionId: stored.submissionId, state: "accepted" });
      second.receipt({ requestId: "req-1", submissionId: stored.submissionId, state: "accepted" });
      expect(second.delivery()?.state).toBe("answered");
      expect(storage.records.size).toBe(0);
      expect(second.answers()).toHaveLength(1);
    });
  }

  test("a restored answer for a request the host no longer knows is closed, not resurrected", async () => {
    const storage = createMemoryAnswerStorage();
    const first = await harness({ storage });
    await first.submit();
    const id = first.queue.held()[0]!.submissionId;
    const second = await harness({ storage });
    await second.queue.start();
    second.connect();
    second.receipt({
      requestId: "req-1",
      submissionId: id,
      state: "closed",
      reason: "not_recognized",
    });
    expect(second.delivery()).toMatchObject({ state: "closed", reason: "not_recognized" });
    expect(second.answers()).toEqual([]);
  });

  test("a corrupt record is dropped and reported, never sent", async () => {
    const storage = createMemoryAnswerStorage();
    storage.records.set("bad", {
      v: 1,
      submissionId: "bad",
      payload: { kind: "ask_user", answers: "not a map" },
    });
    let corrupt = 0;
    const root = createBrainUiRoot({ storage: null });
    const sent: ClientMessage[] = [];
    const queue = createAnswerDelivery({
      chat: root.stores.chat,
      storage,
      tabs: null,
      onCorruptRecord: () => corrupt++,
      transport: {
        send: (m) => (sent.push(m), true),
        ready: () => true,
        supportsReceipts: () => true,
        principalKey: () => "p",
        checkLiveness: () => {},
      },
    });
    await queue.start();
    queue.connected();
    expect(corrupt).toBe(1);
    expect(storage.records.size).toBe(0);
    expect(sent).toEqual([]);
  });

  test("storage that cannot be read restores nothing and refuses to promise durability", async () => {
    const storage = createMemoryAnswerStorage();
    storage.load = async () => {
      throw new Error("unavailable");
    };
    const h = await harness({ storage });
    h.connect();
    await h.submit();
    expect(h.delivery()?.state).toBe("notSaved");
  });
});

describe("Queue A bounds", () => {
  async function filled(count: number, sessionPrefix = "req-q") {
    const h = await harness();
    for (let i = 0; i < count; i++) {
      await h.queue.submit({
        requestId: `${sessionPrefix}${i}`,
        sessionId: "s1",
        turnId: "turn-1",
        payload: PAYLOADS.ask_user,
      });
    }
    return h;
  }

  test("the 17th answer is refused visibly; the 16 queued are unchanged", async () => {
    const h = await filled(MAX_QUEUED_ANSWERS);
    expect(h.queue.held()).toHaveLength(16);
    const before = JSON.stringify(h.queue.held());
    await h.submit();
    expect(h.delivery()).toMatchObject({ state: "full", full: "count" });
    expect(JSON.stringify(h.queue.held())).toBe(before);
    // Nothing was admitted, so the card is still editable.
    const exchange = h.root.stores.chat.getState().buffers.s1!.messages.at(-1)!
      .askUserExchanges![0]!;
    expect(exchange.answers).toBeUndefined();
  });

  test("Try again admits it once there is room", async () => {
    const h = await filled(MAX_QUEUED_ANSWERS);
    await h.submit();
    expect(h.delivery()?.state).toBe("full");
    h.connect();
    const first = h.queue.held()[0]!;
    h.receipt({ requestId: first.requestId, submissionId: first.submissionId, state: "accepted" });
    await h.queue.retry("req-1");
    expect(h.delivery()?.state).toBe("awaiting");
  });

  test("the byte budget is independent of the count, and exact", async () => {
    const h = await harness();
    // Large multibyte answers that are still valid frames: up to 64 answers
    // of up to 20,000 characters each, every theta two UTF-8 bytes.
    const big = (chars: number): AnswerPayload => {
      const answers: Record<string, string> = {};
      for (let i = 0; chars > 0; i++) {
        const n = Math.min(chars, 20_000);
        answers[`Question ${i}`] = "\u03B8".repeat(n);
        chars -= n;
      }
      return { kind: "ask_user", answers };
    };
    const probe = (payload: AnswerPayload, requestId: string) =>
      Buffer.byteLength(
        JSON.stringify({
          v: 1,
          submissionId: "00000000-0000-4000-8000-000000000000",
          principalKey: "principal-odysseus",
          requestId,
          sessionId: "s1",
          turnId: "turn-1",
          payload,
          submittedAt: T0,
          sent: false,
        }),
        "utf8",
      );
    const FULL = 1_200_000; // 2.4 MB of thetas per answer, 60 keys of 64
    let used = 0;
    let n = 0;
    while (BYTE_LIMIT - used > probe(big(FULL), `big-${n}`)) {
      used += probe(big(FULL), `big-${n}`);
      await h.queue.submit({
        requestId: `big-${n}`,
        sessionId: "s1",
        turnId: "turn-1",
        payload: big(FULL),
      });
      n++;
    }
    // The last one fills the budget to the byte: thetas for the bulk, then
    // single-byte characters for the odd remainder, in a key with room.
    const last = `big-${n}`;
    const target = BYTE_LIMIT - used;
    let chars = Math.floor((target - probe(big(0), last)) / 2);
    let payload: AnswerPayload = big(chars);
    for (;;) {
      payload = big(chars);
      const answers = (payload as { answers: Record<string, string> }).answers;
      const keys = Object.keys(answers);
      const gap = target - probe(payload, last);
      const tail = keys[keys.length - 1]!;
      if (gap >= 0 && answers[tail]!.length + gap <= 20_000) {
        answers[tail] += "a".repeat(gap);
        break;
      }
      chars -= 500;
    }
    expect(probe(payload, last)).toBe(BYTE_LIMIT - used);
    await h.queue.submit({ requestId: last, sessionId: "s1", turnId: "turn-1", payload });
    expect(h.queue.held()).toHaveLength(n + 1);
    expect(n + 1).toBeLessThan(MAX_QUEUED_ANSWERS);
    const total = h.queue
      .held()
      .reduce(
        (sum, { owned: _o, ...item }) => sum + Buffer.byteLength(JSON.stringify(item), "utf8"),
        0,
      );
    expect(total).toBe(BYTE_LIMIT);
    // One more small answer does not fit, though fewer than 16 are queued.
    await h.submit();
    expect(h.delivery()).toMatchObject({ state: "full", full: "bytes" });
  });

  test("replay stops at exactly 24 hours from the original Submit; a reload does not reset it", async () => {
    const storage = createMemoryAnswerStorage();
    const clock = { t: T0 };
    const first = await harness({ storage, now: clock });
    await first.submit();
    first.queue.dispose();
    clock.t = T0 + REPLAY_AGE - 1;
    const second = await harness({ storage, now: clock });
    await second.queue.start();
    expect(second.delivery()?.state).toBe("queued");
    expect(second.delivery()?.submittedAt).toBe(T0);
    second.advance(1);
    expect(second.delivery()?.state).toBe("expired");
    expect(storage.records.size).toBe(0);
    second.connect();
    expect(second.sent).toEqual([]);
  });

  test("an answer already past 24 hours at load is expired, not replayed", async () => {
    const storage = createMemoryAnswerStorage();
    const clock = { t: T0 };
    await (await harness({ storage, now: clock })).submit();
    clock.t = T0 + REPLAY_AGE;
    const later = await harness({ storage, now: clock });
    await later.queue.start();
    later.connect();
    expect(later.delivery()?.state).toBe("expired");
    expect(later.sent).toEqual([]);
  });
});

describe("review fixes (#910)", () => {
  test("two Submits racing for the last place: one is admitted, one is Full", async () => {
    const h = await harness();
    for (let i = 0; i < MAX_QUEUED_ANSWERS - 1; i++) {
      await h.queue.submit({
        requestId: `req-q${i}`,
        sessionId: "s1",
        turnId: "turn-1",
        payload: PAYLOADS.ask_user,
      });
    }
    await Promise.all([
      h.queue.submit({
        requestId: "race-a",
        sessionId: "s1",
        turnId: "turn-1",
        payload: PAYLOADS.ask_user,
      }),
      h.queue.submit({
        requestId: "race-b",
        sessionId: "s1",
        turnId: "turn-1",
        payload: PAYLOADS.ask_user,
      }),
    ]);
    expect(h.queue.held()).toHaveLength(MAX_QUEUED_ANSWERS);
    expect([h.delivery("race-a")?.state, h.delivery("race-b")?.state].sort()).toEqual([
      "full",
      "queued",
    ]);
    expect((h.storage as ReturnType<typeof createMemoryAnswerStorage>).records.size).toBe(
      MAX_QUEUED_ANSWERS,
    );
  });

  test("two tabs racing for the last place: one is admitted", async () => {
    const hub = createTabHub();
    const storage = createMemoryAnswerStorage();
    const a = await harness({ storage, tabs: hub.tab() });
    const b = await harness({ storage, tabs: hub.tab() });
    for (let i = 0; i < MAX_QUEUED_ANSWERS - 1; i++) {
      await a.queue.submit({
        requestId: `req-q${i}`,
        sessionId: "s1",
        turnId: "turn-1",
        payload: PAYLOADS.ask_user,
      });
    }
    await Promise.all([
      a.queue.submit({
        requestId: "race-a",
        sessionId: "s1",
        turnId: "turn-1",
        payload: PAYLOADS.ask_user,
      }),
      b.queue.submit({
        requestId: "race-b",
        sessionId: "s1",
        turnId: "turn-1",
        payload: PAYLOADS.ask_user,
      }),
    ]);
    expect(storage.records.size).toBe(MAX_QUEUED_ANSWERS);
    expect(
      [a.delivery("race-a")?.state, b.delivery("race-b")?.state].filter((s) => s === "full"),
    ).toHaveLength(1);
  });

  test("a host without receipts says Update needed even before this device knows its principal", async () => {
    const h = await harness({ storage: createMemoryAnswerStorage() });
    await h.storage!.setPrincipalKey("");
    h.net.receipts = false;
    h.net.principal = null;
    h.connect();
    await h.submit();
    expect(h.delivery()?.state).toBe("update");
    expect(h.sent).toEqual([]);
  });

  test("a page that wakes past the 24-hour bound expires the answer before anything is sent", async () => {
    const storage = createMemoryAnswerStorage();
    const clock = { t: T0 };
    const first = await harness({ storage, now: clock });
    await first.submit();
    first.queue.dispose();
    clock.t = T0 + REPLAY_AGE - 10;
    const second = await harness({ storage, now: clock });
    expect(second.delivery()?.state).toBe("queued");
    // Frozen: the clock moves, no timer fires, then the socket comes back.
    clock.t = T0 + REPLAY_AGE;
    second.connect();
    expect(second.delivery()?.state).toBe("expired");
    expect(second.sent).toEqual([]);
  });

  test("an answer restored after the hello, under another principal, is signed out", async () => {
    const storage = createMemoryAnswerStorage();
    const first = await harness({ storage });
    await first.submit();
    first.queue.dispose();
    // The hello arrives while the second page is still reading storage.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const load = storage.load;
    storage.load = async () => {
      await gate;
      return load();
    };
    const root = createBrainUiRoot({ storage: null });
    const sent: ClientMessage[] = [];
    const queue = createAnswerDelivery({
      chat: root.stores.chat,
      storage,
      tabs: null,
      now: () => T0,
      transport: {
        send: (m) => (sent.push(m), true),
        ready: () => true,
        supportsReceipts: () => true,
        principalKey: () => "principal-penelope",
        checkLiveness: () => {},
      },
    });
    const started = queue.start();
    queue.connected();
    release();
    await started;
    expect(root.stores.chat.getState().deliveries["req-1"]?.state).toBe("signedOut");
    expect(sent).toEqual([]);
    expect(storage.records.size).toBe(0);
  });
});

describe("second review pass (#910)", () => {
  test("signing out while an answer is being written takes it back", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const put = storage.put;
    storage.put = async (item) => {
      await gate;
      await put(item);
    };
    const pending = h.submit();
    await flush();
    const out = h.queue.logout();
    release();
    expect(await pending).toBe("refused");
    await out;
    expect(storage.records.size).toBe(0);
    expect(h.delivery()?.state).toBe("signedOut");
    h.connect();
    expect(h.sent).toEqual([]);
  });

  test("an answer for a host without receipts is kept, so Reload app does not lose it", async () => {
    const storage = createMemoryAnswerStorage();
    const old = await harness({ storage });
    old.net.receipts = false;
    old.connect();
    expect(await old.submit()).toBe("admitted");
    expect(old.delivery()?.state).toBe("update");
    expect(old.sent).toEqual([]);
    expect(storage.records.size).toBe(1);
    old.queue.dispose();
    // Reloaded against an updated host: status first, then the same answer.
    const fresh = await harness({ storage });
    fresh.connect();
    const id = (fresh.statuses()[0] as { submissionId: string }).submissionId;
    fresh.receipt({
      requestId: "req-1",
      submissionId: id,
      state: "pending",
      turnId: "turn-1",
      sessionId: "s1",
    });
    await flush();
    expect(fresh.answers()).toHaveLength(1);
  });

  test("a refused admission says so to its caller, so a composer can keep the text", async () => {
    const h = await harness({ storage: null });
    h.connect();
    expect(
      await h.submit("ask_user", {
        payload: { kind: "ask_user", answers: { q: "typed" }, typed: true },
      }),
    ).toBe("refused");
  });
});

describe("third review pass (#910)", () => {
  test("a cancel whose deletion fails is not reported as cancelled and is not dropped", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    await h.submit();
    storage.remove = async () => {
      throw new DOMException("busy", "UnknownError");
    };
    await h.queue.cancel("req-1");
    expect(h.delivery()?.state).toBe("queued");
    expect(storage.records.size).toBe(1);
    expect(h.queue.held()).toHaveLength(1);
  });

  test("a restore that read storage before a logout does not bring the answers back", async () => {
    const storage = createMemoryAnswerStorage();
    const first = await harness({ storage });
    await first.submit();
    first.queue.dispose();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const load = storage.load;
    storage.load = async () => {
      const snapshot = await load();
      await gate;
      return snapshot;
    };
    const root = createBrainUiRoot({ storage: null });
    const sent: ClientMessage[] = [];
    const queue = createAnswerDelivery({
      chat: root.stores.chat,
      storage,
      tabs: null,
      now: () => T0,
      transport: {
        send: (m) => (sent.push(m), true),
        ready: () => true,
        supportsReceipts: () => true,
        principalKey: () => "principal-odysseus",
        checkLiveness: () => {},
      },
    });
    const started = queue.start();
    await flush();
    const out = queue.logout();
    release();
    await started;
    await out;
    expect(queue.held()).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a storage read that fails once is retried on the next connection", async () => {
    const storage = createMemoryAnswerStorage();
    const first = await harness({ storage });
    await first.submit();
    first.queue.dispose();
    const load = storage.load;
    let failing = true;
    storage.load = async () => {
      if (failing) throw new Error("transient");
      return load();
    };
    const second = await harness({ storage });
    expect(second.queue.held()).toEqual([]);
    failing = false;
    second.connect();
    await flush();
    await flush();
    expect(second.queue.held()).toHaveLength(1);
    expect(second.statuses()).toHaveLength(1);
  });
});

describe("principals and peers", () => {
  test("a connection with another principal signs the queued answer out, unsent", async () => {
    const h = await harness();
    await h.submit();
    h.net.principal = "principal-penelope";
    h.connect();
    expect(h.delivery()?.state).toBe("signedOut");
    expect(h.sent).toEqual([]);
    expect((h.storage as ReturnType<typeof createMemoryAnswerStorage>).records.size).toBe(0);
  });

  test("logout clears the queue and its replay authority", async () => {
    const h = await harness();
    await h.submit();
    await h.queue.logout();
    expect(h.delivery()?.state).toBe("signedOut");
    h.connect();
    expect(h.sent).toEqual([]);
  });

  test("a host without receipt support shows Update needed and settles nothing", async () => {
    const h = await harness();
    h.net.receipts = false;
    h.connect();
    await h.submit();
    expect(h.delivery()?.state).toBe("update");
    expect(h.sent).toEqual([]);
  });
});

describe("two tabs", () => {
  test("one tab owns a submission; the other mirrors it read-only and takes over when it closes", async () => {
    const hub = createTabHub();
    const storage = createMemoryAnswerStorage();
    const a = await harness({ storage, tabs: hub.tab() });
    const b = await harness({ storage, tabs: hub.tab() });
    await a.submit();
    await flush();
    expect(a.delivery()?.mirror).toBeUndefined();
    expect(b.delivery()).toMatchObject({ state: "queued", mirror: true });
    // Both tabs connect; only the owner talks to the host about it.
    a.connect();
    b.connect();
    expect(a.statuses()).toHaveLength(1);
    expect(b.sent).toEqual([]);
    // B cannot submit a second answer to the same request.
    await b.submit();
    expect(b.sent).toEqual([]);
    a.queue.dispose();
    await flush();
    await flush();
    expect(b.delivery()?.mirror).toBeUndefined();
    expect(b.statuses()).toHaveLength(1);
    expect((b.statuses()[0] as { submissionId: string }).submissionId).toBe(
      (a.statuses()[0] as { submissionId: string }).submissionId,
    );
  });

  test("the owner's outcome reaches the mirror", async () => {
    const hub = createTabHub();
    const storage = createMemoryAnswerStorage();
    const a = await harness({ storage, tabs: hub.tab() });
    const b = await harness({ storage, tabs: hub.tab() });
    a.connect();
    await a.submit();
    await flush();
    const id = (a.answers()[0] as { submissionId: string }).submissionId;
    a.receipt({ requestId: "req-1", submissionId: id, state: "accepted" });
    expect(b.delivery()).toMatchObject({ state: "answered", mirror: true });
  });
});

beforeEach(() => {});

for (const operation of ["cancel", "failed admission"] as const)
  test(`${operation} completing after disposal cannot publish old answer payloads`, async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let release!: () => void;
    const gate = new Promise<void>((yes) => (release = yes));
    let pending: Promise<unknown>;
    if (operation === "cancel") {
      await h.submit();
      expect(h.delivery()?.payload, "queued protected payload is nonempty").toEqual(
        PAYLOADS.ask_user,
      );
      const remove = storage.remove;
      storage.remove = async (id) => {
        await gate;
        await remove(id);
      };
      pending = h.queue.cancel("req-1");
    } else {
      storage.put = async () => {
        await gate;
        throw new Error("device write refused");
      };
      pending = h.submit();
      await flush();
      expect(h.delivery()?.payload, "pending protected payload is nonempty").toEqual(
        PAYLOADS.ask_user,
      );
    }
    h.queue.dispose();
    h.root.stores.chat.setState(h.root.stores.chat.getInitialState(), true);
    release();
    await pending;
    expect(
      h.root.stores.chat.getState().deliveries,
      "disposed continuation cannot repopulate protected answers",
    ).toEqual({});
    h.root.dispose();
  });

describe("durable sent-flag and turnId persistence before transport.send (#5144)", () => {
  test("awaits storage.put(sent: true) before transmitting on online submit", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseSentPut!: () => void;
    let putCount = 0;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      putCount++;
      if (item.sent) {
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      }
      await originalPut(item);
    };

    h.connect();
    const submitting = h.submit();
    await flush();

    // Initial admission succeeded (put #1), sent:true write (put #2) is in flight:
    // transport.send must NOT have fired yet.
    expect(putCount, "ADMISSION_AND_SENT_PUT_STARTED").toBe(2);
    expect(h.answers(), "TRANSPORT_WAITS_FOR_SENT_PUT").toEqual([]);
    expect(([...storage.records.values()][0] as QueuedAnswer).sent).toBe(false);

    releaseSentPut();
    expect(await submitting).toBe("admitted");
    expect(
      ([...storage.records.values()][0] as QueuedAnswer).sent,
      "SENT_COMMITTED_IN_STORAGE",
    ).toBe(true);
    expect(h.answers(), "SENT_ONCE_AFTER_STORAGE_COMMITS").toHaveLength(1);
    expect(h.delivery()?.state).toBe("awaiting");
    h.queue.dispose();
    h.root.dispose();
  });

  test("awaits storage.put(turnId + sent: true) before transmitting after pending receipt", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseUpdatePut!: () => void;
    let updatePutStarted = false;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      if (item.sent || item.turnId) {
        updatePutStarted = true;
        await new Promise<void>((resolve) => {
          releaseUpdatePut = resolve;
        });
      }
      await originalPut(item);
    };

    h.connect();
    await h.submit("ask_user", { turnId: undefined });
    expect(h.answers()).toEqual([]);
    const id = (h.statuses()[0] as { submissionId: string }).submissionId;

    h.receipt({
      requestId: "req-1",
      submissionId: id,
      state: "pending",
      turnId: "turn-1",
      sessionId: "s1",
    });
    await flush();

    expect(updatePutStarted, "TURN_ID_SENT_PUT_STARTED").toBe(true);
    expect(h.answers(), "TRANSPORT_WAITS_FOR_TURN_ID_AND_SENT_PUT").toEqual([]);

    releaseUpdatePut();
    await flush();
    expect(h.answers(), "SENT_AFTER_TURN_ID_AND_SENT_PUT").toHaveLength(1);
    expect(h.answers()[0]).toMatchObject({ submissionId: id, turnId: "turn-1" });
    expect([...storage.records.values()][0]).toMatchObject({
      submissionId: id,
      turnId: "turn-1",
      sent: true,
    });
    h.queue.dispose();
    h.root.dispose();
  });

  test("falls through to transport.send if the sent: true storage.put rejects after admission", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      if (item.sent) throw new DOMException("Quota exceeded", "QuotaExceededError");
      await originalPut(item);
    };

    h.connect();
    expect(await h.submit()).toBe("admitted");
    expect(h.answers(), "ALREADY_ADMITTED_ANSWER_STILL_TRANSMITS").toHaveLength(1);
    expect(h.delivery()?.state).toBe("awaiting");
    h.queue.dispose();
    h.root.dispose();
  });

  for (const interruption of ["cancel", "logout", "dispose"] as const) {
    test(`${interruption} while sent: true storage.put is pending prevents transmitting the answer`, async () => {
      const storage = createMemoryAnswerStorage();
      const h = await harness({ storage });
      let releaseSentPut!: () => void;
      const originalPut = storage.put.bind(storage);
      storage.put = async (item) => {
        if (item.sent) {
          await new Promise<void>((resolve) => {
            releaseSentPut = resolve;
          });
        }
        await originalPut(item);
      };

      h.connect();
      const submitting = h.submit();
      await flush();
      const id = h.queue.held()[0]!.submissionId;
      expect(h.answers(), "NOT_SENT_BEFORE_INTERRUPTION").toEqual([]);

      let finishInterrupt: Promise<unknown> = Promise.resolve();
      if (interruption === "cancel") finishInterrupt = h.queue.cancel("req-1");
      else if (interruption === "logout") finishInterrupt = h.queue.logout();
      else h.queue.dispose();

      releaseSentPut();
      await Promise.all([submitting, finishInterrupt]);
      await flush();

      expect(h.answers(), `NO_TRANSMIT_AFTER_${interruption.toUpperCase()}`).toEqual([]);
      if (interruption === "cancel" || interruption === "logout") {
        expect(storage.records.size, `STORAGE_CLEAN_AFTER_${interruption.toUpperCase()}`).toBe(0);
      } else {
        expect(
          (storage.records.get(id) as QueuedAnswer | undefined)?.sent,
          "STORAGE_RESTORED_SENT_FALSE_AFTER_DISPOSE",
        ).toBe(false);
      }
      h.queue.dispose();
      h.root.dispose();
    });
  }

  test("settling an entry while send() waits for the admission lock does not resurrect it in storage (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseLockHolder!: () => void;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      if (item.requestId === "req-2" && !item.sent) {
        await new Promise<void>((resolve) => {
          releaseLockHolder = resolve;
        });
      }
      await originalPut(item);
    };

    // Offline-admit req-1 first, then hold exclusive() with req-2's admission write.
    await h.submit("ask_user", { requestId: "req-1" });
    const id1 = h.queue.held()[0]!.submissionId;
    h.connect();
    const submit2 = h.submit("ask_user", { requestId: "req-2" });
    await flush();

    // Pending receipt for req-1 queues send(req-1) behind exclusive().
    h.receipt({
      requestId: "req-1",
      submissionId: id1,
      state: "pending",
      turnId: "turn-1",
      sessionId: "s1",
    });
    // Before exclusive() opens, req-1 settles as accepted and deletes itself from storage.
    h.receipt({ requestId: "req-1", submissionId: id1, state: "accepted" });
    expect(storage.records.has(id1)).toBe(false);

    releaseLockHolder();
    await submit2;
    await flush();

    expect(storage.records.has(id1), "SETTLED_RECORD_NOT_RESURRECTED_FROM_LOCK_QUEUE").toBe(false);
    expect(
      h.answers().filter((m) => "requestId" in m && m.requestId === "req-1"),
      "SETTLED_ANSWER_NOT_SENT",
    ).toEqual([]);
    h.queue.dispose();
    h.root.dispose();
  });

  test("settling an entry while its sent: true storage.put is in flight does not leave it resurrected in storage (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseSentPut!: () => void;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      if (item.sent) {
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      }
      await originalPut(item);
    };

    h.connect();
    const submitting = h.submit();
    await flush();
    const id = h.queue.held()[0]!.submissionId;

    // Host closes the question while sent: true put is mid-flight: settle() runs storage.remove() first.
    h.receipt({ requestId: "req-1", submissionId: id, state: "closed", reason: "ended" });
    expect(storage.records.has(id)).toBe(false);

    releaseSentPut();
    await submitting;
    await flush();

    expect(storage.records.has(id), "SETTLED_RECORD_NOT_RESURRECTED_AFTER_INFLIGHT_PUT").toBe(
      false,
    );
    expect(h.answers(), "CLOSED_ANSWER_NOT_SENT").toEqual([]);
    h.queue.dispose();
    h.root.dispose();
  });

  test("disconnecting while send() waits for the admission lock does not persist sent: true for an unsent answer (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseLockHolder!: () => void;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      if (item.requestId === "req-2" && !item.sent) {
        await new Promise<void>((resolve) => {
          releaseLockHolder = resolve;
        });
      }
      await originalPut(item);
    };

    // Offline-admit req-1, then hold exclusive() with req-2's admission write.
    await h.submit("ask_user", { requestId: "req-1" });
    const id1 = h.queue.held()[0]!.submissionId;
    h.connect();
    const submit2 = h.submit("ask_user", { requestId: "req-2" });
    await flush();

    // Pending receipt for req-1 queues send(req-1) behind exclusive().
    h.receipt({
      requestId: "req-1",
      submissionId: id1,
      state: "pending",
      turnId: "turn-1",
      sessionId: "s1",
    });
    // Socket drops before send(req-1) acquires exclusive().
    h.disconnect();

    releaseLockHolder();
    await submit2;
    await flush();

    expect(
      (storage.records.get(id1) as QueuedAnswer | undefined)?.sent,
      "UNSENT_ANSWER_STAYS_SENT_FALSE_IN_STORAGE",
    ).toBe(false);
    expect(
      h.answers().filter((m) => "requestId" in m && m.requestId === "req-1"),
      "DISCONNECTED_ANSWER_NOT_SENT",
    ).toEqual([]);
    expect(h.delivery("req-1")?.state).toBe("queued");
    h.queue.dispose();
    h.root.dispose();
  });

  test("disconnecting and reconnecting during rollback put() aborts send() instead of transmitting with sent: false on disk (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseSentPut!: () => void;
    let releaseRollbackPut!: () => void;
    let putCalls = 0;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      putCalls++;
      if (putCalls === 2) {
        // sent: true write
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      } else if (putCalls === 3) {
        // rollback put(item) restoring sent: false after disconnect
        await new Promise<void>((resolve) => {
          releaseRollbackPut = resolve;
        });
      }
      await originalPut(item);
    };

    h.connect();
    const submitting = h.submit();
    await flush();
    const id = h.queue.held()[0]!.submissionId;

    // Socket drops while sent: true put is in flight -> triggers rollback put().
    h.disconnect();
    releaseSentPut();
    await flush();
    expect(putCalls, "ROLLBACK_PUT_STARTED").toBe(3);

    // Socket reconnects while rollback put() is still pending (connected() asks status first).
    h.connect();
    releaseRollbackPut();
    await submitting;
    await flush();

    // send() must have aborted rather than transmitting with sent: false on disk!
    expect(h.answers(), "ABORTED_SEND_DOES_NOT_TRANSMIT_WITH_SENT_FALSE").toEqual([]);
    expect(
      (storage.records.get(id) as QueuedAnswer | undefined)?.sent,
      "STORAGE_REMAINS_SENT_FALSE_UNTIL_REPLAY",
    ).toBe(false);
    expect(h.statuses(), "RECONNECT_USES_STATUS_FIRST_REPLAY").toHaveLength(1);
    h.queue.dispose();
    h.root.dispose();
  });

  test("a pending receipt arriving while rollback put() is in flight does not strand the answer in queued state (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseSentPut!: () => void;
    let releaseRollbackPut!: () => void;
    let putCalls = 0;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      putCalls++;
      if (putCalls === 2) {
        // Persist sent: true to storage before resolving put(updated), mirroring
        // IDB committing the write before the promise resolves or while rollback runs.
        await originalPut(item);
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      } else if (putCalls === 3) {
        await new Promise<void>((resolve) => {
          releaseRollbackPut = resolve;
        });
        await originalPut(item);
      } else {
        await originalPut(item);
      }
    };

    h.connect();
    const submitting = h.submit();
    await flush();
    const id = h.queue.held()[0]!.submissionId;

    // Socket drops while sent: true put is in flight -> triggers rollback put().
    h.disconnect();
    releaseSentPut();
    await flush();
    expect(putCalls, "ROLLBACK_PUT_STARTED").toBe(3);

    // Reconnect and receive a pending receipt while rollback put() is STILL in flight:
    // receipt() clears the watchdog and calls send(), which sees entry.sending === true.
    h.connect();
    h.receipt({
      requestId: "req-1",
      submissionId: id,
      state: "pending",
      turnId: "turn-1",
      sessionId: "s1",
    });

    releaseRollbackPut();
    await submitting;
    await flush();

    // Deferred retry must persist sent: true, transmit the answer, and arm the watchdog.
    expect(h.answers(), "PENDING_RECEIPT_DURING_ROLLBACK_IS_NOT_STRANDED").toHaveLength(1);
    expect(
      (storage.records.get(id) as QueuedAnswer | undefined)?.sent,
      "RETRIED_SEND_PERSISTS_SENT_TRUE",
    ).toBe(true);
    expect(h.delivery()?.state).toBe("awaiting");
    // Watchdog must be armed so another 5 s without receipt probes again.
    const statusesBefore = h.statuses().length;
    h.advance(RECEIPT_WAIT);
    expect(h.statuses().length, "WATCHDOG_ARMED_AFTER_DEFERRED_SEND").toBe(statusesBefore + 1);
    h.queue.dispose();
    h.root.dispose();
  });

  test("cancel() during in-flight sent: true put rolls back sent: false so a failed remove() or reload keeps Cancel sending (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseSentPut!: () => void;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      if (item.sent) {
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      }
      await originalPut(item);
    };
    storage.remove = async () => {
      throw new DOMException("IndexedDB write failed", "UnknownError");
    };

    h.connect();
    const submitting = h.submit();
    await flush();
    const id = h.queue.held()[0]!.submissionId;

    const cancelling = h.queue.cancel("req-1");
    releaseSentPut();
    await Promise.all([submitting, cancelling]);
    await flush();

    // Neither transmitted nor deleted: storage must have rolled back sent: false so
    // reload/takeover restores queued (with Cancel sending), not awaiting.
    expect(h.answers(), "CANCELLED_ANSWER_NOT_SENT").toEqual([]);
    expect(
      (storage.records.get(id) as QueuedAnswer | undefined)?.sent,
      "STORAGE_ROLLED_BACK_TO_SENT_FALSE_ON_CANCEL",
    ).toBe(false);
    expect(h.delivery()?.state).toBe("queued");

    // Simulate reload from storage: must restore queued, not awaiting.
    h.queue.dispose();
    const h2 = await harness({ storage });
    await h2.queue.start();
    expect(h2.delivery()?.state, "RELOAD_RESTORES_QUEUED_WITH_CANCEL_SENDING").toBe("queued");
    h2.queue.dispose();
    h2.root.dispose();
    h.root.dispose();
  });

  test("settling an entry and then disposing while sent: true put is in flight does not resurrect it (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseSentPut!: () => void;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      if (item.sent) {
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      }
      await originalPut(item);
    };

    h.connect();
    const submitting = h.submit();
    await flush();
    const id = h.queue.held()[0]!.submissionId;

    // Host settles the submission, and the tab disposes before put(updated) finishes.
    h.receipt({ requestId: "req-1", submissionId: id, state: "accepted" });
    h.queue.dispose();

    releaseSentPut();
    await submitting;
    await flush();

    expect(storage.records.has(id), "SETTLED_AND_DISPOSED_RECORD_NOT_RESURRECTED").toBe(false);
    expect(h.answers(), "SETTLED_AND_DISPOSED_ANSWER_NOT_SENT").toEqual([]);
    h.root.dispose();
  });

  test("settling an entry while rollback put(item) is in flight does not resurrect it in storage (#5144)", async () => {
    const storage = createMemoryAnswerStorage();
    const h = await harness({ storage });
    let releaseSentPut!: () => void;
    let releaseRollbackPut!: () => void;
    let putCalls = 0;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      putCalls++;
      if (putCalls === 2) {
        // Persist sent: true to storage before resolving put(updated), mirroring
        // IDB committing the write before the promise resolves or while rollback runs.
        await originalPut(item);
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      } else if (putCalls === 3) {
        await new Promise<void>((resolve) => {
          releaseRollbackPut = resolve;
        });
        await originalPut(item);
      } else {
        await originalPut(item);
      }
    };

    h.connect();
    const submitting = h.submit();
    await flush();
    const id = h.queue.held()[0]!.submissionId;

    // Socket drops while sent: true put is in flight -> enters rollback put(item).
    h.disconnect();
    releaseSentPut();
    await flush();
    expect(putCalls, "ROLLBACK_PUT_STARTED").toBe(3);

    // Host settles the submission while rollback put(item) is still in flight.
    h.receipt({ requestId: "req-1", submissionId: id, state: "closed", reason: "ended" });

    releaseRollbackPut();
    await submitting;
    await flush();

    expect(storage.records.has(id), "SETTLED_DURING_ROLLBACK_NOT_RESURRECTED").toBe(false);
    expect(h.answers(), "SETTLED_DURING_ROLLBACK_NOT_SENT").toEqual([]);
    h.queue.dispose();
    h.root.dispose();
  });

  test("tab takeover during dispose() waits for rollback under the admission lock and sees queued, not awaiting (#5144)", async () => {
    const hub = createTabHub();
    const storage = createMemoryAnswerStorage();
    let releaseSentPut!: () => void;
    let releaseRollbackPut!: () => void;
    let putCalls = 0;
    const originalPut = storage.put.bind(storage);
    storage.put = async (item) => {
      putCalls++;
      if (putCalls === 2) {
        // Persist sent: true to storage before resolving put(updated), mirroring
        // IDB committing the write before the promise resolves or while rollback runs.
        await originalPut(item);
        await new Promise<void>((resolve) => {
          releaseSentPut = resolve;
        });
      } else if (putCalls === 3) {
        await new Promise<void>((resolve) => {
          releaseRollbackPut = resolve;
        });
        await originalPut(item);
      } else {
        await originalPut(item);
      }
    };

    const h1 = await harness({ storage, tabs: hub.tab() });
    const h2 = await harness({ storage, tabs: hub.tab() });
    h1.connect();
    h2.connect();

    const submitting = h1.submit();
    await flush();
    const id = h1.queue.held()[0]!.submissionId;

    // Tab 1 disposes while its sent: true put is in flight, releasing its claim to Tab 2.
    h1.queue.dispose();
    // Release sent: true put -> Tab 1 enters rollback put(item) while still holding exclusive().
    releaseSentPut();
    await flush();
    expect(putCalls, "DISPOSED_TAB_STARTED_ROLLBACK").toBe(3);

    // Tab 2's takeover must wait for rollback instead of reading transient sent: true.
    releaseRollbackPut();
    await submitting;
    await flush();

    expect(h1.answers(), "DISPOSED_TAB_DID_NOT_SEND").toEqual([]);
    expect(
      (storage.records.get(id) as QueuedAnswer | undefined)?.sent,
      "STORAGE_ROLLED_BACK_BEFORE_TAKEOVER",
    ).toBe(false);
    expect(h2.queue.held()[0]?.sent, "TAKEOVER_ADOPTS_SENT_FALSE").toBe(false);
    expect(h2.delivery()?.state, "TAKEOVER_SEES_QUEUED_NOT_AWAITING").toBe("queued");
    expect(h2.statuses(), "TAKEOVER_ASKS_STATUS_FIRST").toHaveLength(1);
    h2.queue.dispose();
    h2.root.dispose();
    h1.root.dispose();
  });
});
