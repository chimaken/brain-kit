/// <reference types="@vitest/browser-playwright" />
import { expect, test, vi, type TestContext } from "vitest";
import { userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createLocalWork } from "../../src/lib/local-work.js";
import { createRecordingStore, type Recording } from "../../src/lib/recordings.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { ACCEPT_FAILED } from "../../src/components/voice/recordings-tray.js";
import { LocalRecordingSheet } from "../../src/components/voice/local-recording-sheet.js";
import { failIndexedDbWrites, holdIndexedDbWrite } from "./offline/indexeddb-faults.ts";
import { generateWav, AUDIO_FIXTURES } from "./offline/audio-fixtures.ts";
import { installConsumerStyles, sizeViewport } from "./harness.js";
import { TEXT, wait, settled, fixture, tap, button, expand } from "./recordings-tray-scene.js";

// The recordings tray's durability suite: draft commit before audio deletion,
// acceptance receipts, retries and failure recovery. Capture termination,
// other tabs and ownership are in recordings-tray-capture.offline.tsx; the tray
// and sheet at every width in recordings-tray-sheet.offline.tsx.

installConsumerStyles();

test("draft commit stays ahead of audio deletion; failure keeps audio and retry never duplicates text", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const drafts = c.root.stores.drafts.getState();
  const id = drafts.idFor(null);
  drafts.edit(id, null, { text: "Odysseus checks the harbour." });
  await c.root.localWork!.snapshotNow();
  c.renderTray();
  await expand(c);
  const hold = holdIndexedDbWrite(
    (key) => Array.isArray(key) && String(key[1]).includes("/draft/"),
  );
  ctx.onTestFinished(() => hold.restore());
  const deletes = vi.spyOn(IDBObjectStore.prototype, "delete");
  const accepts = vi.spyOn(IDBObjectStore.prototype, "put");
  await tap(button(c.host, "Add transcript"));
  await hold.started;
  // A separate readonly transaction queues behind the held writer. Observe
  // the writer itself: no audio delete and no accepted index before commit.
  expect(
    deletes.mock.calls.filter(
      ([key]) => Array.isArray(key) && String(key[1]).startsWith("recording:"),
    ),
    "audio exists while draft transaction is open",
  ).toEqual([]);
  expect(
    accepts.mock.calls.some(([v]) => (v as Recording)?.state === "accepted"),
    "no accepted marker before draft commit",
  ).toBe(false);
  const recordInside = c.partitions.open(row.partition).get(`recording:index:${row.id}`);
  hold.release();
  await expect(recordInside).resolves.toMatchObject({ id: row.id, transcript: TEXT });
  await expect.poll(async () => c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
  expect(c.root.stores.drafts.getState().drafts[id]?.text).toBe(
    `Odysseus checks the harbour.\n${TEXT}`,
  );
  expect(
    ((await c.partitions.open(row.partition).get(`root:ithaca/draft/${id}`)) as { text: string })
      .text,
  ).toBe(`Odysseus checks the harbour.\n${TEXT}`);
  expect(c.host.textContent).toContain(
    "Added to your draft. The recording was deleted from this device.",
  );
  hold.restore();
  deletes.mockRestore();
  accepts.mockRestore();
  const failed = await c.seed();
  await expand(c);
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  await tap(button(c.host, "Add transcript"));
  await expect.poll(() => c.host.textContent).toContain(ACCEPT_FAILED);
  expect(fault.failures).toBeGreaterThan(0);
  expect(await c.root.recordings!.get(failed.partition, failed.id)).toMatchObject({
    state: "transcript-ready",
    transcript: TEXT,
  });
  expect(
    (await c.partitions.open(failed.partition).list(`recording:chunk:${failed.id}:`)).length,
    "audio survives failed draft write",
  ).toBeGreaterThan(0);
  fault.restore();
  await tap(button(c.host, "Add transcript"));
  await expect
    .poll(async () => c.root.recordings!.get(failed.partition, failed.id))
    .toBeUndefined();
  expect(c.root.stores.drafts.getState().drafts[id]?.text?.split(TEXT)).toHaveLength(3); // exactly two distinct recordings
});

test("acceptance receipt prevents duplicate append after accepted-index failure and a new root", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const id = c.root.stores.drafts.getState().idFor(null);
  const original = IDBObjectStore.prototype.put;
  const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    if ((value as Recording)?.state === "accepted")
      throw new DOMException("Full", "QuotaExceededError");
    return original.call(this, value, key);
  });
  await expect(c.root.recordings!.accept(row.partition, row.id, id, null)).rejects.toThrow("Full");
  spy.mockRestore();
  expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({ transcript: TEXT });
  c.root.localWork!.dispose();
  c.root.stores.drafts.setState({ drafts: {} });
  c.root.localWork = createLocalWork({
    stores: c.root.stores,
    partitions: c.partitions,
    scope: "root:ithaca",
    onAccountSwitch: () => {},
    tracks: () => [],
    watchTracks: () => () => {},
  });
  await c.root.localWork.restoring();
  await c.root.recordings!.accept(row.partition, row.id, id, null);
  expect(c.root.stores.drafts.getState().drafts[id]?.text, "receipt prevents replay append").toBe(
    TEXT,
  );
  expect(await c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
});

test("editing a transcript commits input; unaccepted transcript holds updates when tray unmounts", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  c.renderTray();
  await expand(c);
  const field = c.host.querySelector<HTMLTextAreaElement>("textarea:not([data-composer])")!;
  await userEvent.fill(field, "Penelope confirms the loom order.");
  await expect
    .poll(async () => (await c.root.recordings!.get(row.partition, row.id))?.transcript)
    .toBe("Penelope confirms the loom order.");
  const { updateHeld } = await import("../../src/lib/update-holds.js");
  flushSync(() => c.react.render(null));
  expect(updateHeld(c.root), "unaccepted transcript keeps a root reload held without Chat").toBe(
    true,
  );
});

test("accept focuses the composer at the end without sending or answering a tool approval", async (ctx) => {
  await sizeViewport(390, 900);
  const c = fixture(ctx);
  await c.ready();
  const drafts = c.root.stores.drafts.getState();
  const id = drafts.idFor(null);
  drafts.edit(id, null, { text: "Check the harbour." });
  await c.root.localWork!.snapshotNow();
  const row = await c.seed();
  c.root.stores.chat.getState().startAssistantMessage(null);
  c.root.stores.chat
    .getState()
    .requestToolApproval(
      null,
      "loom-approval",
      "write_file",
      { path: "notes/loom.md" },
      "Keep the loom order",
      "tool",
    );
  expect(
    c.root.stores.chat
      .getState()
      .draft?.messages.flatMap((m) => m.toolCalls ?? [])
      .find((t) => t.id === "loom-approval")?.status,
  ).toBe("pending_approval");
  c.mountChat();
  await expand(c);
  await expect
    .poll(() => c.root.stores.connection.getState().wsStatus, {
      message: "acceptance has a live fixture transport to observe",
    })
    .toBe("connected");
  const requests = c.net.requests.length,
    frames = c.net.frames.length;
  await tap(button(c.host, "Add transcript"));
  await expect.poll(async () => c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
  const field = c.host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  await expect
    .poll(() => document.activeElement, { message: "accept focuses editable composer" })
    .toBe(field);
  expect(field.value, "accepted text remains an unsent draft").toBe(`Check the harbour.\n${TEXT}`);
  expect(field.selectionStart, "caret follows accepted text").toBe(field.value.length);
  expect(field.selectionEnd).toBe(field.value.length);
  expect(
    c.net.requests
      .slice(requests)
      .filter((r) => !(r.method === "GET" && /\/voice\/(capabilities|providers)$/.test(r.url))),
    "accept sends no HTTP beyond read-only speech discovery",
  ).toEqual([]);
  expect(c.net.frames.slice(frames), "accept sends no socket action or approval").toEqual([]);
  expect(
    c.root.stores.chat
      .getState()
      .draft?.messages.flatMap((m) => m.toolCalls ?? [])
      .find((t) => t.id === "loom-approval")?.status,
    "pending approval stays unanswered",
  ).toBe("pending_approval");
});

test("retry after deleting the uncommitted append saves the transcript again before audio deletion", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const drafts = c.root.stores.drafts.getState(),
    id = drafts.idFor(null);
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  await expect(c.root.recordings!.accept(row.partition, row.id, id, null)).rejects.toThrow();
  expect(
    c.root.stores.drafts.getState().drafts[id]?.text ?? "",
    "failed commit publishes no pending append",
  ).toBe("");
  drafts.edit(id, null, { text: "Review the fleet." });
  fault.restore();
  await c.root.localWork!.snapshotNow();
  await c.root.recordings!.accept(row.partition, row.id, id, null);
  expect(
    ((await c.partitions.open(row.partition).get(`root:ithaca/draft/${id}`)) as { text: string })
      .text,
    "removed uncommitted text has no acceptance receipt",
  ).toBe(`Review the fleet.\n${TEXT}`);
});

test("discard focuses the next row or the header while another recording remains", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  await c.seed("saved");
  await c.seed("saved");
  await c.seed("saved");
  c.renderTray();
  await expand(c);
  const [first, second, third] = [
    ...c.host.querySelectorAll<HTMLElement>("[data-recording-focus]"),
  ].map((el) => ({ id: el.dataset.recordingFocus! }));
  const discard = async (id: string) => {
    const row = c.host.querySelector<HTMLElement>(`[data-recording-focus="${id}"]`)!;
    await tap(button(row, "Discard recording"));
    await settled();
    await tap(button(row, "Delete recording"));
    await expect.poll(async () => c.root.recordings!.get("account:odysseus", id)).toBeUndefined();
  };
  await discard(first.id);
  await expect
    .poll(() => (document.activeElement as HTMLElement)?.dataset.recordingFocus, {
      message: "discard focuses the next row",
    })
    .toBe(second.id);
  await discard(third.id);
  await expect
    .poll(() => document.activeElement?.getAttribute("aria-expanded"), {
      message: "last row discard focuses tray header",
    })
    .toBe("true");
});

test("Strict Mode replay keeps Play usable and releases its busy state", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  await c.seed("saved");
  c.renderTray(true);
  await expand(c);
  await tap(button(c.host, "Play recording"));
  await expect
    .poll(() => c.host.querySelector("audio")?.getAttribute("src"), {
      message: "Strict Mode Play produces a local audio player",
    })
    .toMatch(/^blob:/);
  await expect
    .poll(() => button(c.host, "Play recording")?.getAttribute("aria-disabled"), {
      message: "Strict Mode Play releases busy state",
    })
    .not.toBe("true");
});

test("a failed transcript input still allows local playback and confirmed discard", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  c.renderTray();
  await expand(c);
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  await userEvent.fill(
    c.host.querySelector<HTMLTextAreaElement>("textarea:not([data-composer])")!,
    "Ask Penelope about the fleet.",
  );
  await expect.poll(() => c.host.textContent).toContain("Couldn't save the transcript");
  await tap(button(c.host, "Play recording"));
  await expect
    .poll(() => c.host.querySelector("audio")?.getAttribute("src"), {
      message: "input write failure cannot disable playback",
    })
    .toMatch(/^blob:/);
  expect(
    c.host.querySelector("[role=alert]")?.textContent,
    "playback cannot hide the unsaved transcript warning",
  ).toBe("Couldn\u0027t save the transcript on this device. The recording is kept.");
  fault.restore();
  const hold = holdIndexedDbWrite(
    (key) => Array.isArray(key) && String(key[1]) === `recording:index:${row.id}`,
  );
  ctx.onTestFinished(() => hold.restore());
  const field = c.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")!;
  await expect.poll(() => field.disabled).toBe(false);
  await userEvent.fill(field, "Penelope confirms the fleet.");
  await hold.started;
  expect(
    c.host.querySelector("[role=alert]")?.textContent,
    "an input retry preserves its warning until the correction commits",
  ).toBe("Couldn\u0027t save the transcript on this device. The recording is kept.");
  hold.release();
  await expect
    .poll(() => c.host.querySelector("[role=alert]"), {
      message: "a committed correction clears its save warning",
    })
    .toBeNull();
  expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({
    transcript: "Penelope confirms the fleet.",
    chunkCount: 1,
  });
  hold.restore();
  await tap(button(c.host, "Discard recording"));
  await settled();
  await tap(button(c.host, "Delete recording"));
  await expect
    .poll(async () => c.root.recordings!.get(row.partition, row.id), {
      message: "input write failure cannot disable explicit discard",
    })
    .toBeUndefined();
});

test("Add keeps its activation draft when a pending transcript edit delays acceptance", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  c.root.stores.chat.getState().setActiveSession("ithaca");
  const id = c.root.stores.drafts.getState().idFor("ithaca");
  c.renderTray();
  await expand(c);
  const hold = holdIndexedDbWrite(
    (key) => Array.isArray(key) && String(key[1]).startsWith("recording:index:"),
  );
  ctx.onTestFinished(() => hold.restore());
  await userEvent.fill(
    c.host.querySelector<HTMLTextAreaElement>("textarea:not([data-composer])")!,
    "Penelope confirms the fleet.",
  );
  await hold.started;
  await tap(button(c.host, "Add transcript"));
  c.root.stores.chat.getState().setActiveSession("fleet");
  hold.release();
  await expect.poll(async () => c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
  expect(
    c.root.stores.drafts.getState().drafts[id]?.text,
    "acceptance stays in the draft activated by the user",
  ).toBe("Penelope confirms the fleet.");
  expect(
    c.root.stores.drafts.getState().drafts[c.root.stores.drafts.getState().idFor("fleet")]?.text ??
      "",
  ).toBe("");
});

test("editing the transcript after a failed draft write accepts the current text", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const id = c.root.stores.drafts.getState().idFor(null);
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  await expect(c.root.recordings!.accept(row.partition, row.id, id, null)).rejects.toThrow();
  fault.restore();
  await c.root.recordings!.saveTranscript(row.partition, row.id, "Penelope confirms the fleet.");
  await c.root.recordings!.accept(row.partition, row.id, id, null);
  expect(
    ((await c.partitions.open(row.partition).get(`root:ithaca/draft/${id}`)) as { text: string })
      .text,
    "current edited transcript precedes deletion",
  ).toBe("Penelope confirms the fleet.");
});

test("audio loss preserves a surviving transcript for editing and acceptance", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const h = c.partitions.open(row.partition);
  await h.write((await h.list(`recording:chunk:${row.id}:`)).map((r) => ({ delete: r.key })));
  const recovered = await c.root.recordings!.recover(row.partition);
  expect(recovered.recordings, "audio recovery cannot erase surviving transcript").toMatchObject([
    { transcript: TEXT, chunkCount: 0 },
  ]);
  c.renderTray();
  await expand(c);
  expect(c.host.textContent).toContain(
    "Audio is no longer available on this device. Your transcript is kept.",
  );
  expect(button(c.host, "Play recording").getAttribute("aria-disabled")).toBe("true");
  await userEvent.fill(
    c.host.querySelector<HTMLTextAreaElement>("textarea:not([data-composer])")!,
    "Penelope confirms the fleet.",
  );
  await tap(button(c.host, "Add transcript"));
  await expect.poll(async () => c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
  const id = c.root.stores.drafts.getState().idFor(null);
  expect(((await h.get(`root:ithaca/draft/${id}`)) as { text: string }).text).toBe(
    "Penelope confirms the fleet.",
  );
});

test("a failed acceptance in one root cannot flush a duplicate after another root accepts", async (ctx) => {
  const a = fixture(ctx),
    b = fixture(ctx);
  await a.ready();
  await b.ready();
  b.root.recordings!.dispose();
  b.root.localWork!.dispose();
  b.root.partitions = a.partitions;
  b.root.localWork = createLocalWork({
    stores: b.root.stores,
    partitions: a.partitions,
    scope: "root:fleet",
    onAccountSwitch: () => {},
    tracks: () => [],
    watchTracks: () => () => {},
  });
  ctx.onTestFinished(() => {
    sessionStorage.removeItem("brain-ui:work-tab:root:fleet");
  });
  b.root.recordings = createRecordingStore({
    root: b.root,
    partitions: a.partitions,
    heldAccountKey: () => b.root.stores.connection.getState().accountKey,
  });
  await b.root.localWork.restoring();
  const row = await a.seed(),
    idA = a.root.stores.drafts.getState().idFor(null),
    idB = b.root.stores.drafts.getState().idFor(null);
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  await expect(a.root.recordings!.accept(row.partition, row.id, idA, null)).rejects.toThrow();
  fault.restore();
  await b.root.recordings.accept(row.partition, row.id, idB, null);
  await a.root.localWork!.snapshotNow();
  expect(
    (
      (await a.partitions.open(row.partition).get(`root:ithaca/draft/${idA}`)) as
        | { text: string }
        | undefined
    )?.text ?? "",
    "failed root never leaves a deferred duplicate append",
  ).toBe("");
  expect(
    ((await a.partitions.open(row.partition).get(`root:fleet/draft/${idB}`)) as { text: string })
      .text,
  ).toBe(TEXT);
});

test("accepted metadata failure makes the committed transcript read-only until cleanup", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const id = c.root.stores.drafts.getState().idFor(null);
  const original = IDBObjectStore.prototype.put;
  const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    if ((value as Recording)?.state === "accepted")
      throw new DOMException("Full", "QuotaExceededError");
    return original.call(this, value, key);
  });
  await expect(c.root.recordings!.accept(row.partition, row.id, id, null)).rejects.toThrow();
  spy.mockRestore();
  expect(
    await c.root.recordings!.get(row.partition, row.id),
    "committed receipt makes review immutable",
  ).toMatchObject({ state: "accepted", transcript: TEXT });
  await expect(
    c.root.recordings!.saveTranscript(row.partition, row.id, "A different transcript"),
  ).rejects.toThrow("not available for review");
  await c.root.recordings!.accept(row.partition, row.id, id, null);
  expect(
    ((await c.partitions.open(row.partition).get(`root:ithaca/draft/${id}`)) as { text: string })
      .text,
  ).toBe(TEXT);
  expect(
    await c.partitions.open(row.partition).get(`recording:accepted:${row.id}`),
    "cleanup removes receipt as well as recording",
  ).toBeUndefined();
});

test("accept stays on this device even when host draft autosave is supported", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const drafts = c.root.stores.drafts.getState();
  drafts.setSupport(true);
  c.root.stores.connection.getState().setWsStatus("connected");
  const id = drafts.idFor(null);
  const before = c.net.requests.length;
  await c.root.recordings!.accept(row.partition, row.id, id, null);
  await wait(800);
  expect(
    c.net.requests
      .slice(before)
      .filter((r) => !(r.method === "GET" && /\/voice\/(capabilities|providers)$/.test(r.url))),
    "acceptance never schedules an automatic host draft upload",
  ).toEqual([]);
  drafts.edit(id, null, { text: `${TEXT} Bring the wax tablet.` });
  await expect
    .poll(() => c.net.requests.slice(before).filter((r) => r.method !== "GET").length, {
      message: "a later user edit resumes ordinary host draft save",
    })
    .toBeGreaterThan(0);
});

test("local sheet renders the store's warning, limit and storage outcomes", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  c.host.style.cssText += ";position:relative;overflow:visible;margin-top:500px;height:0";
  const timers = new Map<number, () => void>();
  const original = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: TimerHandler,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (typeof fn === "function" && (ms === 540000 || ms === 599750))
      timers.set(ms, () => fn(...args));
    return original(fn, ms, ...args);
  }) as typeof setTimeout);
  const sink = c.root.recordings!.sink();
  await sink.begin!({ mimeType: "audio/webm;codecs=opus" });
  const audio = new Blob([new Uint8Array(generateWav(AUDIO_FIXTURES.note10s))], {
    type: "audio/wav",
  });
  await sink.chunk({ index: 0, startMs: 0, endMs: 10000, data: audio });
  c.root.stores.voice.getState().setLocal("recording");
  flushSync(() =>
    c.react.render(
      <BrainUiProvider root={c.root}>
        <LocalRecordingSheet open onStop={async () => {}} onDiscard={async () => {}} />
      </BrainUiProvider>,
    ),
  );
  await settled();
  expect(timers.get(540000), "store supplies the nine-minute warning timer").toBeTypeOf("function");
  timers.get(540000)!();
  await expect
    .poll(() => c.host.querySelector("[role=status]")?.textContent, {
      message: "store warning reaches local sheet",
    })
    .toBe("1 minute left in this recording");
  expect(
    timers.get(599750),
    "store supplies the audio-limit timer with its final-flush margin",
  ).toBeTypeOf("function");
  timers.get(599750)!();
  await expect
    .poll(() => c.host.querySelector("[role=status]")?.textContent, {
      message: "store limit outcome reaches local sheet",
    })
    .toBe("Stopped at the 10-minute limit. Your recording is saved.");
  await navigator.locks.request("brain-ui:recording", async () => {});
  const next = c.root.recordings!.sink();
  await next.begin!({ mimeType: "audio/webm;codecs=opus" });
  await next.chunk({ index: 0, startMs: 0, endMs: 10000, data: audio });
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  await expect(
    next.chunk({ index: 1, startMs: 10000, endMs: 20000, data: audio }),
  ).rejects.toThrow();
  fault.restore();
  await next.end!("storage");
  await expect
    .poll(() => c.host.querySelector("[role=status]")?.textContent, {
      message: "write failure reports only the committed prefix",
    })
    .toBe(
      "Stopped: this device couldn't save more audio. Saved up to 0:10; the end may be missing.",
    );
  // The budget is read at begin and again only close to running out (#4745):
  // begin with room for 30 s of audio and one chunk, so each chunk reads it.
  const estimate = vi
    .spyOn(navigator.storage, "estimate")
    .mockResolvedValue({ quota: 1024 * 1024 + 30 * 16_000 + audio.size, usage: 0 });
  const full = c.root.recordings!.sink();
  await full.begin!({ mimeType: "audio/webm;codecs=opus" });
  await full.chunk({ index: 0, startMs: 0, endMs: 10000, data: audio });
  estimate.mockResolvedValue({ quota: 1, usage: 1 });
  await expect(full.chunk({ index: 1, startMs: 10000, endMs: 20000, data: audio })).rejects.toThrow(
    "storage is full",
  );
  await full.end!("storage");
  await expect
    .poll(() => c.host.querySelector("[role=status]")?.textContent, {
      message: "budget outcome reports committed audio",
    })
    .toBe("Stopped: storage for recordings is full. Saved up to 0:10.");
});

test("auth expiry at draft commit preserves the accepted transcript through same-account recovery", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const id = c.root.stores.drafts.getState().idFor(null);
  const hold = holdIndexedDbWrite(
    (key) => Array.isArray(key) && String(key[1]).startsWith("root:ithaca/draft/"),
  );
  ctx.onTestFinished(() => hold.restore());
  const accepting = c.root.recordings!.accept(row.partition, row.id, id, null).then(
    () => null,
    (error) => error,
  );
  await hold.started;
  c.root.stores.connection.getState().setVpnStatus("unauthorized");
  hold.release();
  expect(await accepting, "expired auth refuses audio cleanup").toBeInstanceOf(Error);
  hold.restore();
  c.root.stores.connection.getState().setVpnStatus("connected", "odysseus");
  await c.root.localWork!.snapshotNow();
  expect(
    (
      (await c.partitions.open(row.partition).get(`root:ithaca/draft/${id}`)) as
        | { text: string }
        | undefined
    )?.text,
    "same-account snapshot cannot erase the committed acceptance",
  ).toBe(TEXT);
  expect(
    c.root.stores.drafts.getState().drafts[id]?.text,
    "committed transcript reaches its original live draft",
  ).toBe(TEXT);
  expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({
    state: "accepted",
    transcript: TEXT,
  });
  await c.root.recordings!.accept(row.partition, row.id, id, null);
  expect(
    c.root.stores.drafts.getState().drafts[id]?.text,
    "cleanup retry never appends again",
  ).toBe(TEXT);
  expect(await c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
});

test("partial audio loss keeps the surviving transcript editable and acceptable", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const h = c.partitions.open(row.partition);
  const index = (await h.get(`recording:index:${row.id}`)) as Recording;
  await h.put(`recording:index:${row.id}`, {
    ...index,
    chunkCount: 2,
    durationMs: 2000,
    savedThroughMs: 2000,
  });
  const recovered = await c.root.recordings!.recover(row.partition);
  expect(
    recovered.recordings.find((r) => r.id === row.id),
    "partial loss preserves transcript reviewability",
  ).toMatchObject({
    state: "transcript-ready",
    transcript: TEXT,
    chunkCount: 1,
    savedThroughMs: 1000,
  });
  c.renderTray();
  await expand(c);
  expect(c.host.textContent).toContain("saved up to 0:01 — the end may be missing");
  expect(
    c.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")?.disabled,
  ).toBe(false);
  await tap(button(c.host, "Add transcript"));
  await expect
    .poll(
      () =>
        c.root.stores.drafts.getState().drafts[c.root.stores.drafts.getState().idFor(null)]?.text,
    )
    .toBe(TEXT);
});

function externalStore(c: ReturnType<typeof fixture>, ctx: TestContext) {
  const store = createRecordingStore({
    root: c.root,
    partitions: c.partitions,
    heldAccountKey: () => "odysseus",
  });
  ctx.onTestFinished(() => store.dispose());
  return store;
}

test("external transcript edits update a clean visible review", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const other = externalStore(c, ctx);
  c.renderTray();
  await expand(c);
  const field = c.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")!;
  expect(field.value, "the visible initial review is non-empty").toBe(TEXT);
  await other.saveTranscript(row.partition, row.id, "Penelope confirms the loom order.");
  await expect
    .poll(() => field.value, { message: "external stored revision reaches the clean editor" })
    .toBe("Penelope confirms the loom order.");
});

test("a transcript changed in another tab during Add cannot silently replace the reviewed text", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const other = externalStore(c, ctx);
  c.renderTray();
  await expand(c);
  const original = c.root.recordings!.accept;
  vi.spyOn(c.root.recordings!, "accept").mockImplementation(async (...args) => {
    await other.saveTranscript(row.partition, row.id, "Telemachus changed the route.");
    return original(...args);
  });
  await tap(button(c.host, "Add transcript"));
  await expect
    .poll(() => c.host.querySelector("[role=alert]")?.textContent, {
      message: "changed revision requires another review",
    })
    .toBe("Transcript changed in another tab. Review it before adding it to your draft.");
  expect(
    c.root.stores.drafts.getState().drafts[c.root.stores.drafts.getState().idFor(null)]?.text ?? "",
    "unreviewed revision is never appended",
  ).toBe("");
  expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({
    state: "transcript-ready",
    chunkCount: 1,
  });
});

test("a stale Add cannot announce acceptance after another root discarded the recording", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  c.renderTray();
  await expand(c);
  const original = c.partitions.open.bind(c.partitions);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi.spyOn(c.partitions, "open").mockImplementation((partition) => {
    const handle = original(partition);
    return {
      ...handle,
      async list(prefix) {
        if (prefix === "recording:index:") {
          entered();
          await waiting;
        }
        return handle.list(prefix);
      },
    };
  });
  ctx.onTestFinished(() => {
    release();
    spy.mockRestore();
  });
  const peer = createRecordingStore({
    root: c.root,
    partitions: c.partitions,
    heldAccountKey: () => "odysseus",
  });
  ctx.onTestFinished(() => peer.dispose());
  await peer.discard(row.partition, row.id);
  await started;
  expect(
    button(c.host, "Add transcript"),
    "the real row remains stale while its inventory refresh is held",
  ).toBeTruthy();
  await tap(button(c.host, "Add transcript"));
  await expect
    .poll(() => c.host.querySelector("[role=alert]")?.textContent, {
      message: "a missing recording cannot report a committed draft append",
    })
    .toBe("This recording is no longer available on this device.");
  expect(c.host.querySelector("[data-recording-live]")?.textContent).not.toContain(
    "Added to your draft",
  );
  expect(
    Object.values(c.root.stores.drafts.getState().drafts)
      .map((d) => d.text)
      .filter(Boolean),
  ).toEqual([]);
  release();
});

test("a committed acceptance with failed cleanup renders a read-only review", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  await c.seed();
  c.renderTray();
  await expand(c);
  const original = IDBObjectStore.prototype.put;
  const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    if ((value as Recording)?.state === "accepted")
      throw new DOMException("Full", "QuotaExceededError");
    return original.call(this, value, key);
  });
  await tap(button(c.host, "Add transcript"));
  await expect.poll(() => c.host.querySelector("[role=alert]")?.textContent).toBe(ACCEPT_FAILED);
  await expect
    .poll(
      () => c.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")?.disabled,
      { message: "durable acceptance makes the rendered review read-only" },
    )
    .toBe(true);
  spy.mockRestore();
  await tap(button(c.host, "Add transcript"));
  await expect.poll(() => c.host.querySelector("[data-recording-row]")).toBeNull();
});
