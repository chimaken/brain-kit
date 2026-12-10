/// <reference types="@vitest/browser-playwright" />
import { expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { createLocalPartitions } from "../../src/lib/local-partitions.js";
import { createLocalWork } from "../../src/lib/local-work.js";
import { createRecordingStore, type Recording } from "../../src/lib/recordings.js";
import { ACCEPT_FAILED } from "../../src/components/voice/recordings-tray.js";
import { failIndexedDbWrites, holdIndexedDbWrite } from "./offline/indexeddb-faults.ts";
import { installWavMicrophone, watchMicrophone } from "./offline/fake-microphone.ts";
import { generateWav, AUDIO_FIXTURES } from "./offline/audio-fixtures.ts";
import { installConsumerStyles, sizeViewport } from "./harness.js";
import {
  TEXT,
  wait,
  settled,
  fixture,
  committedAudio,
  tap,
  button,
  expand,
} from "./recordings-tray-scene.js";

// Capture termination, other tabs, session ownership and auth in the recordings
// tray's durability suite, split from recordings-tray.offline.tsx (#5266).

installConsumerStyles();

for (const reason of ["limit", "storage", "interrupted"] as const) {
  test(`confirmed capture discard deletes its recording while an automatic ${reason} stop commits`, async (ctx) => {
    await sizeViewport(390, 900);
    const mic = installWavMicrophone(generateWav(AUDIO_FIXTURES.note10s));
    ctx.onTestFinished(() => mic.restore());
    const c = fixture(ctx);
    await c.ready();
    c.net.drop();
    c.mountChat();
    await settled();
    await expect
      .poll(() => button(c.host, "Record on this device"), {
        message: "the asynchronous microphone support probe exposes the local recording action",
      })
      .toBeTruthy();
    const audioCommitted = c.nextAudioCommit();
    await tap(button(c.host, "Record on this device"));
    await expect.poll(() => c.host.querySelector("[data-local-recording-sheet]")).toBeTruthy();
    await audioCommitted;
    const row = await committedAudio(c);
    await tap(
      button(c.host.querySelector<HTMLElement>("[data-local-recording-sheet]")!, "Discard"),
    );
    await expect.poll(() => document.activeElement?.textContent).toBe("Keep recording");
    const hold = holdIndexedDbWrite(
      (key, value) =>
        Array.isArray(key) &&
        String(key[1]) === `recording:index:${row.id}` &&
        typeof value === "object" &&
        value !== null &&
        ["saved", "interrupted"].includes((value as { state: string }).state),
    );
    ctx.onTestFinished(() => hold.restore());
    // Hold only completion delivery after the real durable discard. Storage
    // absence alone cannot establish that the async UI handler has announced it.
    const discard = c.root.recordings!.discard.bind(c.root.recordings);
    let releaseNotice!: () => void;
    const noticeGate = new Promise<void>((resolve) => {
      releaseNotice = resolve;
    });
    let deletionFinished!: () => void;
    const deleted = new Promise<void>((resolve) => {
      deletionFinished = resolve;
    });
    vi.spyOn(c.root.recordings!, "discard").mockImplementation(async (partition, id) => {
      await discard(partition, id);
      deletionFinished();
      await noticeGate;
    });
    ctx.onTestFinished(() => releaseNotice());
    const automatic = c.root.recordings!.stop(reason);
    await hold.started;
    await tap(button(c.host, "Discard recording"));
    hold.release();
    await automatic;
    await expect
      .poll(async () => c.root.recordings!.get(row.partition, row.id), {
        message: "confirmed discard deletes the same recording after automatic termination",
      })
      .toBeUndefined();
    await deleted;
    expect(c.host.textContent, "durable deletion precedes the held UI completion").not.toContain(
      "Recording discarded from this device.",
    );
    let sampled = false;
    await expect
      .poll(
        () => {
          const text = c.host.textContent;
          // The first real DOM sample observes the pending notice; release the
          // delivery and require the subsequent painted completion, without a sleep.
          if (!sampled) {
            sampled = true;
            releaseNotice();
          }
          return text;
        },
        { message: "confirmed discard announces its rendered completion" },
      )
      .toContain("Recording discarded from this device.");
    await expect
      .poll(() => c.host.querySelector(`[data-recording-focus="${row.id}"]`), {
        message: "the discarded recording has no visible row",
      })
      .toBeNull();
    expect(
      (await c.root.recordings!.list(row.partition)).map((saved) => saved.id),
      "the deleted recording stays absent from inventory",
    ).not.toContain(row.id);
    await expect(
      c.root.recordings!.playback(row.partition, row.id),
      "discarded audio cannot be played",
    ).rejects.toThrow("Recording not found");
    // Recreate the store over a newly opened device database, as a reload does.
    const reopened = createLocalPartitions({
      name: c.storageName,
      heldAccountKey: () => c.root.stores.connection.getState().accountKey,
    });
    const reloaded = createRecordingStore({
      root: c.root,
      partitions: reopened,
      heldAccountKey: () => c.root.stores.connection.getState().accountKey,
    });
    try {
      expect(
        await reopened.open(row.partition).get(`recording:index:${row.id}`),
        "the original recording index is absent after reopening storage",
      ).toBeUndefined();
      expect(
        (await reloaded.list(row.partition)).map((saved) => saved.id),
        "recreated inventory cannot resurrect the discarded recording",
      ).not.toContain(row.id);
      await expect(
        reloaded.playback(row.partition, row.id),
        "recreated playback cannot recover discarded audio",
      ).rejects.toThrow("Recording not found");
    } finally {
      reloaded.dispose();
    }
  });
}

test("failed capture discard stays visible after Stop and restores mic focus", async (ctx) => {
  await sizeViewport(390, 900);
  const mic = installWavMicrophone(generateWav(AUDIO_FIXTURES.note10s));
  ctx.onTestFinished(() => mic.restore());
  const c = fixture(ctx);
  await c.ready();
  c.net.drop();
  c.mountChat();
  await settled();
  await expect
    .poll(() => button(c.host, "Record on this device"), {
      message: "the asynchronous microphone support probe exposes the local recording action",
    })
    .toBeTruthy();
  const audioCommitted = c.nextAudioCommit();
  await tap(button(c.host, "Record on this device"));
  await expect.poll(() => c.host.querySelector("[data-local-recording-sheet]")).toBeTruthy();
  await audioCommitted;
  const original = IDBObjectStore.prototype.delete;
  vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
    this: IDBObjectStore,
    key,
  ) {
    if (Array.isArray(key) && String(key[1]).startsWith("recording:index:"))
      throw new DOMException("Full", "QuotaExceededError");
    return original.call(this, key);
  });
  await tap(button(c.host.querySelector<HTMLElement>("[data-local-recording-sheet]")!, "Discard"));
  await tap(button(c.host, "Discard recording"));
  await expect.poll(() => c.root.stores.voice.getState().local).toBe("idle");
  await expect
    .poll(
      () =>
        [...c.host.querySelectorAll("[role=status]")].find((el) =>
          el.textContent?.includes("discard this recording"),
        )?.textContent,
      { message: "discard failure survives the sheet closing" },
    )
    .toBe("Couldn\u0027t discard this recording on this device. The recording is kept.");
  await expect
    .poll(() => document.activeElement?.getAttribute("aria-label"), {
      message: "failed discard restores mic focus",
    })
    .toBe("Record on this device");
  expect(await c.root.recordings!.list("account:odysseus")).toHaveLength(1);
});

test("stale same-scope tabs keep both accepted transcripts and continue ordinary snapshots on the branch", async (ctx) => {
  const a = fixture(ctx);
  await a.ready();
  const draftId = a.root.stores.drafts.getState().idFor(null);
  a.root.stores.drafts.getState().edit(draftId, null, { text: "Inspect the fleet." });
  await a.root.localWork!.snapshotNow();
  const first = await a.seed(),
    second = await a.seed("transcript-ready", "Telemachus confirms the route.");
  const b = fixture(ctx);
  await b.ready();
  b.root.recordings!.dispose();
  b.root.localWork!.dispose();
  b.root.partitions = a.partitions;
  b.root.localWork = createLocalWork({
    stores: b.root.stores,
    partitions: a.partitions,
    scope: "root:ithaca",
    onAccountSwitch: () => {},
    tracks: () => [],
    watchTracks: () => () => {},
  });
  b.root.recordings = createRecordingStore({
    root: b.root,
    partitions: a.partitions,
    heldAccountKey: () => b.root.stores.connection.getState().accountKey,
  });
  await b.root.localWork.restoring();
  expect(
    b.root.stores.drafts.getState().drafts[draftId]?.text,
    "second tab restores the shared non-empty draft",
  ).toBe("Inspect the fleet.");
  await a.root.recordings!.accept(first.partition, first.id, draftId, null);
  await a.root.localWork!.snapshotNow();
  const outcome = await b.root.recordings.accept(second.partition, second.id, draftId, null).then(
    () => null,
    (error) => error,
  );
  expect(outcome, "stale acceptance commits its unbound branch").toBeNull();
  const branch = b.root.stores.drafts.getState().resolveId(draftId);
  expect(branch).not.toBe(draftId);
  expect(await a.partitions.open(first.partition).get(`root:ithaca/draft/${branch}`)).toMatchObject(
    { sessionId: null, text: "Inspect the fleet.\nTelemachus confirms the route." },
  );
  expect(
    (
      (await a.partitions.open(first.partition).get(`root:ithaca/draft/${draftId}`)) as {
        text: string;
      }
    ).text,
    "first transcript stays durable after its audio is gone",
  ).toBe(`Inspect the fleet.\n${TEXT}`);
  expect(
    await b.root.recordings.get(second.partition, second.id),
    "audio is deleted only after the retained branch commits",
  ).toBeUndefined();
  b.root.stores.drafts.getState().edit(draftId, null, { text: "A stale tab's new plan." });
  await b.root.localWork.snapshotNow();
  expect(await a.partitions.open(first.partition).get(`root:ithaca/draft/${branch}`)).toMatchObject(
    { text: "A stale tab's new plan." },
  );
  expect(
    (
      (await a.partitions.open(first.partition).get(`root:ithaca/draft/${draftId}`)) as {
        text: string;
      }
    ).text,
  ).toBe(`Inspect the fleet.\n${TEXT}`);
});

test("dismissing mixed audio-loss notices never discards a surviving transcript", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const ready = await c.seed(),
    lost = await c.seed("saved", "");
  const h = c.partitions.open(ready.partition);
  const { transcript: _transcript, ...lostIndex } = (await h.get(
    `recording:index:${lost.id}`,
  )) as Recording;
  await h.put(`recording:index:${lost.id}`, lostIndex);
  for (const row of [ready, lost])
    await h.write((await h.list(`recording:chunk:${row.id}:`)).map((r) => ({ delete: r.key })));
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  const recovered = await c.root.recordings!.recover(ready.partition);
  fault.restore();
  expect(recovered.removedCount, "loss witness is present beside the surviving review").toBe(1);
  expect(recovered.recordings).toMatchObject([{ id: ready.id, transcript: TEXT }]);
  await c.root.recordings!.dismissRemoved(ready.partition);
  expect(
    await h.get(`recording:index:${ready.id}`),
    "dismissal cannot erase independently surviving text",
  ).toMatchObject({ transcript: TEXT });
  expect(await h.get(`recording:index:${lost.id}`)).toBeUndefined();
  await c.root.recordings!.accept(
    ready.partition,
    ready.id,
    c.root.stores.drafts.getState().idFor(null),
    null,
  );
  expect(
    c.root.stores.drafts.getState().drafts[c.root.stores.drafts.getState().idFor(null)]?.text,
  ).toBe(TEXT);
});

test("a concurrent ordinary snapshot fences acceptance until its retained branch commits", async (ctx) => {
  const a = fixture(ctx);
  await a.ready();
  const id = a.root.stores.drafts.getState().idFor(null);
  a.root.stores.drafts.getState().edit(id, null, { text: "Inspect the fleet." });
  await a.root.localWork!.snapshotNow();
  const row = await a.seed();
  const b = fixture(ctx);
  await b.ready();
  b.root.recordings!.dispose();
  b.root.localWork!.dispose();
  const hold = holdIndexedDbWrite(
    (key, value) =>
      Array.isArray(key) &&
      String(key[1]) === `root:ithaca/draft/${id}` &&
      (value as { text?: string }).text === "Penelope's newer plan.",
  );
  ctx.onTestFinished(() => hold.restore());
  const partitions = a.partitions;
  b.root.localWork = createLocalWork({
    stores: b.root.stores,
    partitions,
    scope: "root:ithaca",
    onAccountSwitch: () => {},
    tracks: () => [],
    watchTracks: () => () => {},
  });
  await b.root.localWork.restoring();
  b.root.stores.drafts.getState().edit(id, null, { text: "Penelope's newer plan." });
  const snapshot = b.root.localWork.snapshotNow();
  await hold.started;
  let completed = false;
  const accepting = a.root.recordings!.accept(row.partition, row.id, id, null).then(
    () => {
      completed = true;
      return null;
    },
    (error) => {
      completed = true;
      return error;
    },
  );
  await wait(500);
  expect(completed, "acceptance waits for the competing draft commit").toBe(false);
  hold.release();
  await snapshot;
  expect(await accepting, "stale acceptance retains a branch after the newer commit").toBeNull();
  expect(
    ((await a.partitions.open(row.partition).get(`root:ithaca/draft/${id}`)) as { text: string })
      .text,
  ).toBe("Penelope's newer plan.");
  expect(await a.root.recordings!.get(row.partition, row.id)).toBeUndefined();
  const branch = a.root.stores.drafts.getState().resolveId(id);
  expect(await a.partitions.open(row.partition).get(`root:ithaca/draft/${branch}`)).toMatchObject({
    sessionId: null,
    text: `Inspect the fleet.\n${TEXT}`,
  });
});

for (const failure of ["quota", "pending"] as const) {
  test(`tray collapse preserves a ${failure} transcript correction and its retry protection`, async (ctx) => {
    const c = fixture(ctx);
    await c.ready();
    const row = await c.seed();
    c.renderTray();
    await expand(c);
    const correction = "Penelope confirms the corrected loom order.";
    const fault = failure === "quota" ? failIndexedDbWrites({ afterBytes: 0 }) : null;
    const hold =
      failure === "pending"
        ? holdIndexedDbWrite(
            (key) => Array.isArray(key) && String(key[1]) === `recording:index:${row.id}`,
          )
        : null;
    ctx.onTestFinished(() => {
      fault?.restore();
      hold?.restore();
    });
    await userEvent.fill(
      c.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")!,
      correction,
    );
    if (hold) await hold.started;
    if (fault)
      await expect
        .poll(() => c.host.querySelector("[role=alert]")?.textContent)
        .toBe("Couldn\u0027t save the transcript on this device. The recording is kept.");
    await tap(c.host.querySelector("[data-recordings-tray] [data-tray-header]")!);
    await expand(c);
    expect(
      c.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")!.value,
      "collapse never abandons the unsaved transcript correction",
    ).toBe(correction);
    if (fault)
      expect(
        c.host.querySelector("[role=alert]")?.textContent,
        "the unsaved correction keeps its failure warning",
      ).toBe("Couldn\u0027t save the transcript on this device. The recording is kept.");
    fault?.restore();
    hold?.release();
    await tap(button(c.host, "Add transcript"));
    await expect.poll(async () => c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
    expect(
      c.root.stores.drafts.getState().drafts[c.root.stores.drafts.getState().idFor(null)]?.text,
      "reopened Add commits the corrected text before deleting audio",
    ).toBe(correction);
  });
}

test("Add retries a failed transcript input commit without another edit", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  c.renderTray();
  await expand(c);
  const field = c.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")!;
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  await userEvent.fill(field, "Penelope confirms the new loom order.");
  await expect
    .poll(() => c.host.querySelector("[role=alert]")?.textContent)
    .toBe("Couldn\u0027t save the transcript on this device. The recording is kept.");
  fault.restore();
  expect(field.value, "the unsaved correction stays visible").toBe(
    "Penelope confirms the new loom order.",
  );
  expect(
    (await c.root.recordings!.get(row.partition, row.id))?.transcript,
    "the failed input did not change storage",
  ).toBe(TEXT);
  await tap(button(c.host, "Add transcript"));
  await expect
    .poll(
      () =>
        c.root.stores.drafts.getState().drafts[c.root.stores.drafts.getState().idFor(null)]?.text,
      { message: "Add retries the displayed correction before committing the draft" },
    )
    .toBe("Penelope confirms the new loom order.");
  await expect
    .poll(async () => c.root.recordings!.get(row.partition, row.id), {
      message: "Add deletes audio after its acknowledged draft commit",
    })
    .toBeUndefined();
});

for (const reason of ["limit", "storage", "interrupted"] as const) {
  test(`automatic ${reason} capture termination restores focus from the sheet`, async (ctx) => {
    await sizeViewport(390, 900);
    const mic = installWavMicrophone(generateWav(AUDIO_FIXTURES.note10s));
    const watch = watchMicrophone();
    ctx.onTestFinished(() => {
      watch.restore();
      mic.restore();
    });
    const c = fixture(ctx);
    await c.ready();
    c.net.drop();
    c.mountChat();
    await settled();
    await expect
      .poll(() => button(c.host, "Record on this device"), {
        message: "the asynchronous microphone support probe exposes the local recording action",
      })
      .toBeTruthy();
    const audioCommitted = c.nextAudioCommit();
    await tap(button(c.host, "Record on this device"));
    await expect.poll(() => c.host.querySelector("[data-local-recording-sheet]")).toBeTruthy();
    await audioCommitted;
    await committedAudio(c);
    await expect
      .poll(
        () => button(c.host.querySelector<HTMLElement>("[data-local-recording-sheet]")!, "Discard"),
        { message: "the settled sheet offers Discard before confirmation" },
      )
      .toBeTruthy();
    await tap(
      button(c.host.querySelector<HTMLElement>("[data-local-recording-sheet]")!, "Discard"),
    );
    await expect.poll(() => document.activeElement?.textContent).toBe("Keep recording");
    if (reason === "interrupted") watch.interrupt();
    else await c.root.recordings!.stop(reason);
    await expect
      .poll(() => document.activeElement?.getAttribute("aria-label"), {
        message: "automatic stop returns sheet focus to the mic",
      })
      .toBe("Record on this device");
    expect(c.host.querySelector("[data-local-recording-sheet]")).toBeNull();
    expect(await c.root.recordings!.list("account:odysseus")).toHaveLength(1);
  });
}

test("automatic capture termination leaves composer editing focus alone", async (ctx) => {
  await sizeViewport(390, 900);
  const mic = installWavMicrophone(generateWav(AUDIO_FIXTURES.note10s));
  const watch = watchMicrophone();
  ctx.onTestFinished(() => {
    watch.restore();
    mic.restore();
  });
  const c = fixture(ctx);
  await c.ready();
  c.net.drop();
  c.mountChat();
  await settled();
  await expect
    .poll(() => button(c.host, "Record on this device"), {
      message: "the asynchronous microphone support probe exposes the local recording action",
    })
    .toBeTruthy();
  const audioCommitted = c.nextAudioCommit();
  await tap(button(c.host, "Record on this device"));
  await expect.poll(() => c.host.querySelector("[data-local-recording-sheet]")).toBeTruthy();
  await audioCommitted;
  const field = c.host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  field.focus();
  expect(document.activeElement).toBe(field);
  watch.interrupt();
  await expect.poll(() => c.host.querySelector("[data-local-recording-sheet]")).toBeNull();
  await wait(100);
  expect(document.activeElement, "automatic stop does not steal editing focus").toBe(field);
});

for (const operation of ["accept", "snapshot"] as const) {
  test(`fresh same-scope tabs retain ${operation} on a new unbound branch for an occupied session`, async (ctx) => {
    const a = fixture(ctx);
    await a.ready();
    const b = fixture(ctx);
    await b.ready();
    b.root.recordings!.dispose();
    b.root.localWork!.dispose();
    b.root.partitions = a.partitions;
    b.root.localWork = createLocalWork({
      stores: b.root.stores,
      partitions: a.partitions,
      scope: "root:ithaca",
      onAccountSwitch: () => {},
      tracks: () => [],
      watchTracks: () => () => {},
    });
    b.root.recordings = createRecordingStore({
      root: b.root,
      partitions: a.partitions,
      heldAccountKey: () => b.root.stores.connection.getState().accountKey,
    });
    await b.root.localWork.restoring();
    const aId = a.root.stores.drafts.getState().idFor("ithaca"),
      bId = b.root.stores.drafts.getState().idFor("ithaca");
    expect(aId, "tabs independently mint their empty session identity").not.toBe(bId);
    const first = await a.seed(),
      second = await b.seed("transcript-ready", "Telemachus confirms the route.");
    await a.root.recordings!.accept(first.partition, first.id, aId, "ithaca");
    let attempt: Promise<unknown>;
    if (operation === "accept")
      attempt = b.root.recordings!.accept(second.partition, second.id, bId, "ithaca");
    else {
      b.root.stores.drafts.getState().edit(bId, "ithaca", { text: "The other tab's plan." });
      attempt = b.root.localWork.snapshotNow();
    }
    const outcome = await attempt.then(
      () => null,
      (error) => error,
    );
    expect(
      outcome,
      "a different draft identity branches without replacing the accepted session transcript",
    ).toBeNull();
    const branch = b.root.stores.drafts.getState().resolveId(bId);
    expect(
      await a.partitions.open(first.partition).get(`root:ithaca/draft/${branch}`),
    ).toMatchObject({
      sessionId: null,
      text: operation === "accept" ? "Telemachus confirms the route." : "The other tab's plan.",
    });
    const c = fixture(ctx);
    await c.ready();
    c.root.localWork!.dispose();
    c.root.partitions = a.partitions;
    c.root.localWork = createLocalWork({
      stores: c.root.stores,
      partitions: a.partitions,
      scope: "root:ithaca",
      onAccountSwitch: () => {},
      tracks: () => [],
      watchTracks: () => () => {},
    });
    await c.root.localWork.restoring();
    await c.root.localWork.snapshotNow();
    expect(
      c.root.stores.drafts.getState().drafts[c.root.stores.drafts.getState().idFor("ithaca")]?.text,
      "reload retains the accepted transcript after its audio was deleted",
    ).toBe(TEXT);
    if (operation === "accept")
      expect(await b.root.recordings!.get(second.partition, second.id)).toBeUndefined();
    else
      expect(await b.root.recordings!.get(second.partition, second.id)).toMatchObject({
        transcript: "Telemachus confirms the route.",
        chunkCount: 1,
      });
  });
}

test("restoration never deletes a valid conflicting session draft it did not adopt", async (ctx) => {
  const a = fixture(ctx);
  await a.ready();
  const row = await a.seed();
  const id = a.root.stores.drafts.getState().idFor("ithaca");
  await a.root.recordings!.accept(row.partition, row.id, id, "ithaca");
  const h = a.partitions.open(row.partition);
  const saved = (await h.get(`root:ithaca/draft/${id}`)) as Record<string, unknown>;
  await h.put("root:ithaca/draft/legacy-route", {
    ...saved,
    draftId: "legacy-route",
    text: "Telemachus confirms the route.",
  });
  const b = fixture(ctx);
  await b.ready();
  b.root.localWork!.dispose();
  b.root.partitions = a.partitions;
  b.root.localWork = createLocalWork({
    stores: b.root.stores,
    partitions: a.partitions,
    scope: "root:ithaca",
    onAccountSwitch: () => {},
    tracks: () => [],
    watchTracks: () => () => {},
  });
  await b.root.localWork.restoring();
  await b.root.localWork.snapshotNow();
  expect(
    (await h.list("root:ithaca/draft/")).map((r) => (r.value as { text: string }).text).sort(),
    "restore preserves both independently committed session texts",
  ).toEqual([TEXT, "Telemachus confirms the route."].sort());
});

test("delayed Add follows a New chat draft's acknowledged session ownership durably", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const drafts = c.root.stores.drafts.getState(),
    id = drafts.idFor(null);
  drafts.edit(id, null, { text: "Inspect the harbour." });
  await c.root.localWork!.snapshotNow();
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
  c.root.stores.drafts.getState().beginSend(
    {
      requestId: "harbour-first",
      draftId: id,
      sessionId: null,
      text: "Inspect the harbour.",
      attachments: [],
      message: { type: "chat_message", text: "Inspect the harbour.", source: "typed" },
    },
    "Inspect the harbour.",
  );
  c.root.stores.drafts.getState().accepted("harbour-first", "ithaca");
  expect(
    c.root.stores.drafts.getState().drafts[id],
    "acknowledgement retires the emptied original identity",
  ).toBeUndefined();
  const target = c.root.stores.drafts.getState().resolveId(id);
  expect(target).not.toBe(id);
  hold.release();
  await expect.poll(async () => c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
  expect(
    await c.partitions.open(row.partition).get(`root:ithaca/draft/${target}`),
    "acceptance commits the resolved draft with its acknowledged session",
  ).toMatchObject({ sessionId: "ithaca", text: "Penelope confirms the fleet." });
  expect(c.root.stores.drafts.getState().drafts[target]?.sessionId).toBe("ithaca");
});

for (const failRedirect of [false, true, "restart", "removed"] as const) {
  test(`session ownership changing inside the draft commit is durable before cleanup${failRedirect === "removed" ? " after the pending text is removed" : failRedirect === "restart" ? " across a restart" : failRedirect ? " after a retry" : ""}`, async (ctx) => {
    const c = fixture(ctx);
    await c.ready();
    const row = await c.seed();
    const id = c.root.stores.drafts.getState().idFor(null);
    c.root.stores.drafts.getState().edit(id, null, { text: "Inspect the harbour." });
    await c.root.localWork!.snapshotNow();
    c.renderTray();
    await expand(c);
    const hold = holdIndexedDbWrite(
      (key) => Array.isArray(key) && String(key[1]).startsWith("root:ithaca/draft/"),
    );
    ctx.onTestFinished(() => hold.restore());
    await tap(button(c.host, "Add transcript"));
    await hold.started;
    // Isolate acceptance/retry from the ordinary debounced snapshot.
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: TimerHandler,
      ms?: number,
      ...args: unknown[]
    ) => schedule(fn, ms === 250 ? 60000 : ms, ...args)) as typeof setTimeout);
    c.root.stores.drafts.getState().beginSend(
      {
        requestId: "harbour-first",
        draftId: id,
        sessionId: null,
        text: "Inspect the harbour.",
        attachments: [],
        message: { type: "chat_message", text: "Inspect the harbour.", source: "typed" },
      },
      "Inspect the harbour.",
    );
    c.root.stores.drafts.getState().accepted("harbour-first", "ithaca");
    const target = c.root.stores.drafts.getState().resolveId(id);
    expect(target).not.toBe(id);
    const fault = failRedirect ? failIndexedDbWrites({ afterBytes: 0 }) : null;
    ctx.onTestFinished(() => fault?.restore());
    hold.release();
    if (fault) {
      await expect
        .poll(() => c.host.querySelector("[role=alert]")?.textContent)
        .toBe(ACCEPT_FAILED);
      expect(
        await c.root.recordings!.get(row.partition, row.id),
        "failed redirected commit keeps audio",
      ).toMatchObject({ chunkCount: 1 });
      fault.restore();
      if (failRedirect === "removed") {
        c.root.stores.drafts
          .getState()
          .edit(target, "ithaca", { text: "Telemachus revises the route." });
        const result = await c.root
          .recordings!.accept(row.partition, row.id, target, "ithaca")
          .then(
            () => null,
            (error) => error,
          );
        expect(
          result,
          "a provisional receipt cannot finalize a draft whose accepted text was removed",
        ).toBeInstanceOf(Error);
        expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({
          chunkCount: 1,
          transcript: TEXT,
        });
        return;
      }
      if (failRedirect === "restart") {
        c.root.localWork!.dispose();
        c.root.recordings!.dispose();
        const restored = fixture(ctx);
        await restored.ready();
        restored.root.localWork!.dispose();
        restored.root.recordings!.dispose();
        restored.root.partitions = c.partitions;
        restored.root.localWork = createLocalWork({
          stores: restored.root.stores,
          partitions: c.partitions,
          scope: "root:ithaca",
          onAccountSwitch: () => {},
          tracks: () => [],
          watchTracks: () => () => {},
        });
        restored.root.recordings = createRecordingStore({
          root: restored.root,
          partitions: c.partitions,
          heldAccountKey: () => restored.root.stores.connection.getState().accountKey,
        });
        await restored.root.localWork.restoring();
        const restoredId = restored.root.stores.drafts.getState().idFor("ithaca");
        const result = await restored.root.recordings
          .accept(row.partition, row.id, restoredId, "ithaca")
          .then(
            () => null,
            (error) => error,
          );
        expect(
          result,
          "restart cannot finalize an acceptance whose draft owner was not committed",
        ).toBeInstanceOf(Error);
        expect(
          await restored.root.recordings.get(row.partition, row.id),
          "unresolved acceptance keeps the original audio after restart",
        ).toMatchObject({ chunkCount: 1, transcript: TEXT });
        return;
      }
      await tap(button(c.host, "Add transcript"));
    }
    await expect.poll(async () => c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
    expect(
      await c.partitions.open(row.partition).get(`root:ithaca/draft/${target}`),
      "ownership changed during commit is saved before deleting audio",
    ).toMatchObject({ sessionId: "ithaca", text: TEXT });
  });
}

test("ownership rotation aborts the native finalization transaction before cleanup permission commits", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const id = c.root.stores.drafts.getState().idFor(null);
  c.root.stores.drafts.getState().edit(id, null, { text: "Inspect the harbour." });
  await c.root.localWork!.snapshotNow();
  const hold = holdIndexedDbWrite(
    (key, value) =>
      Array.isArray(key) &&
      String(key[1]) === `recording:accepted:${row.id}` &&
      (value as { finalized?: boolean }).finalized === true,
  );
  ctx.onTestFinished(() => hold.restore());
  const result = c.root.recordings!.accept(row.partition, row.id, id, null).then(
    () => null,
    (error) => error,
  );
  await hold.started;
  const schedule = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: TimerHandler,
    ms?: number,
    ...args: unknown[]
  ) => schedule(fn, ms === 250 ? 60000 : ms, ...args)) as typeof setTimeout);
  const fault = failIndexedDbWrites({ afterBytes: 0 });
  ctx.onTestFinished(() => fault.restore());
  c.root.stores.drafts.getState().beginSend(
    {
      requestId: "harbour-final",
      draftId: id,
      sessionId: null,
      text: "Inspect the harbour.",
      attachments: [],
      message: { type: "chat_message", text: "Inspect the harbour.", source: "typed" },
    },
    "Inspect the harbour.",
  );
  c.root.stores.drafts.getState().accepted("harbour-final", "ithaca");
  hold.release();
  expect(await result, "a failed repair cannot authorize audio cleanup").toBeInstanceOf(Error);
  expect(
    await c.partitions.open(row.partition).get(`recording:accepted:${row.id}`),
    "native abort leaves the receipt provisional",
  ).toMatchObject({ finalized: false });
  expect(
    await c.root.recordings!.get(row.partition, row.id),
    "audio remains available after the failed owner repair",
  ).toMatchObject({ chunkCount: 1 });
});

for (const heldRead of [false, true])
  test(`warm auth invalidates acceptance waiting for the shared draft write lock${heldRead ? " after a held recording read" : ""}`, async (ctx) => {
    const c = fixture(ctx);
    await c.ready();
    const row = await c.seed();
    const id = c.root.stores.drafts.getState().idFor(null);
    const originalText = "Inspect the harbour.";
    c.root.stores.drafts.getState().edit(id, null, { text: originalText });
    await c.root.localWork!.snapshotNow();
    const handle = c.partitions.open(row.partition);
    const draftKey = `root:ithaca/draft/${id}`;
    const chunkKey = `recording:chunk:${row.id}:00000000`;
    const audio = ((await handle.get(chunkKey)) as { data: Blob }).data;
    expect(audio, "native audio blob exists before acceptance").toBeInstanceOf(Blob);
    expect(audio.size).toBe(row.bytes);
    expect(
      await handle.get(draftKey),
      "nonempty draft was committed before acceptance",
    ).toMatchObject({ text: originalText });
    expect(
      await c.root.recordings!.get(row.partition, row.id),
      "nonempty recording exists before acceptance",
    ).toMatchObject({ transcript: TEXT, chunkCount: 1, bytes: row.bytes });
    expect(row.bytes).toBeGreaterThan(0);
    let captured = false,
      readEntered = false,
      releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    ctx.onTestFinished(() => releaseRead());
    if (heldRead) {
      const open = c.partitions.open.bind(c.partitions);
      vi.spyOn(c.partitions, "open").mockImplementation((partition) => {
        const native = open(partition);
        return {
          ...native,
          get: async (key) => {
            const value = await native.get(key);
            if (key === `recording:index:${row.id}` && !readEntered) {
              expect(value).toMatchObject({ transcript: TEXT, chunkCount: 1 });
              readEntered = true;
              await readGate;
            }
            return value;
          },
        };
      });
    }
    const add = c.root.localWork!.addTranscript.bind(c.root.localWork);
    vi.spyOn(c.root.localWork!, "addTranscript").mockImplementation((...args) => {
      // addTranscript captures generation synchronously, before returning its
      // real operation; observing the call alone before forwarding is too early.
      const operation = add(...args);
      captured = true;
      return operation;
    });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const lock = navigator.locks.request("brain-ui:work:odysseus:root:ithaca", async () => {
      entered();
      await gate;
    });
    ctx.onTestFinished(async () => {
      release();
      await lock;
    });
    await started;
    const acceptance = c.root.recordings!.accept(row.partition, row.id, id, null).then(
      () => null,
      (error) => error,
    );
    if (heldRead) {
      await expect
        .poll(() => readEntered, {
          message: "native recording read reached the controlled handoff",
        })
        .toBe(true);
      expect(captured, "recording read precedes generation capture").toBe(false);
      expect(
        (await navigator.locks.query()).held!.some((l) => l.name === "brain-ui:recording"),
        "accept owns the native recording lock during its read",
      ).toBe(true);
      releaseRead();
    }
    await expect
      .poll(
        async () =>
          captured &&
          (await navigator.locks.query()).pending!.some(
            (l) => l.name === "brain-ui:work:odysseus:root:ithaca",
          ),
        {
          message:
            "old generation captured and acceptance actually queued on the held native work lock",
        },
      )
      .toBe(true);
    c.root.localWork!.lock();
    c.root.stores.drafts.getState().release();
    c.root.stores.drafts.setState(c.root.stores.drafts.getInitialState(), true);
    expect(
      await c.root.localWork!.resume(),
      "warm context actually restores before the old operation resumes",
    ).toBe(true);
    release();
    await lock;
    expect(
      await acceptance,
      "an old auth generation cannot report acceptance committed",
    ).toBeInstanceOf(Error);
    expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({
      state: "transcript-ready",
      transcript: TEXT,
      chunkCount: 1,
    });
    expect(
      await c.partitions.open(row.partition).get(`recording:accepted:${row.id}`),
    ).toBeUndefined();
    expect(
      await handle.get(draftKey),
      "rejected acceptance never appends its transcript",
    ).toMatchObject({ text: originalText });
    expect(
      ((await handle.get(chunkKey)) as { data: Blob }).data.size,
      "native audio remains after rejection",
    ).toBe(audio.size);
  });

test("recording lock contention refuses acceptance before draft generation capture", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
  const id = c.root.stores.drafts.getState().idFor(null);
  const add = vi.spyOn(c.root.localWork!, "addTranscript");
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const lock = navigator.locks.request("brain-ui:recording", async () => {
    entered();
    await gate;
  });
  ctx.onTestFinished(async () => {
    release();
    await lock;
  });
  await started;
  await expect(c.root.recordings!.accept(row.partition, row.id, id, null)).rejects.toThrow(
    "Recording in another Brain tab",
  );
  expect(
    add,
    "ifAvailable recording contention never enters draft acceptance",
  ).not.toHaveBeenCalled();
  expect(
    (await navigator.locks.query()).pending!.some((l) => l.name === "brain-ui:recording"),
    "ifAvailable refusal is not a queued recording lock",
  ).toBe(false);
  expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({
    transcript: TEXT,
    chunkCount: 1,
    bytes: row.bytes,
  });
  expect(row.bytes).toBeGreaterThan(0);
  expect(
    await c.partitions.open(row.partition).get(`recording:accepted:${row.id}`),
  ).toBeUndefined();
});

test("auth expiry cancels an Add activation queued behind transcript input", async (ctx) => {
  const c = fixture(ctx);
  await c.ready();
  const row = await c.seed();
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
  const expiry = c.root.authLock.expire("session expired");
  expect(c.root.authLock.state.getState().phase).toBe("saving");
  hold.release();
  await expiry;
  await expect
    .poll(() => c.host.querySelector("[role=alert]")?.textContent, {
      message: "auth expiry invalidates the queued Add activation",
    })
    .toBe(ACCEPT_FAILED);
  expect(await c.root.recordings!.get(row.partition, row.id)).toMatchObject({
    state: "transcript-ready",
    transcript: "Penelope confirms the fleet.",
    chunkCount: 1,
  });
});

for (const phase of ["transcript input", "recording read"])
  test(`pending ${phase} keeps Add on its incoming branch across navigation`, async (ctx) => {
    const a = fixture(ctx);
    await a.ready();
    const id = a.root.stores.drafts.getState().idFor(null);
    a.root.stores.drafts.getState().edit(id, null, { text: "Inspect the fleet." });
    await a.root.localWork!.snapshotNow();
    const row = await a.seed();
    const b = fixture(ctx);
    await b.ready();
    b.root.recordings!.dispose();
    b.root.localWork!.dispose();
    b.root.partitions = a.partitions;
    b.root.localWork = createLocalWork({
      stores: b.root.stores,
      partitions: a.partitions,
      scope: "root:ithaca",
      tracks: () => [],
      watchTracks: () => () => {},
    });
    b.root.recordings = createRecordingStore({
      root: b.root,
      partitions: a.partitions,
      heldAccountKey: () => "odysseus",
    });
    await b.root.localWork.restoring();
    await b.root.localWork.snapshotNow();
    a.root.stores.drafts.getState().edit(id, null, { text: "Penelope keeps the loom order." });
    await a.root.localWork!.snapshotNow();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.onTestFinished(() => release());
    let accepting: Promise<unknown> | undefined;
    const added = phase === "transcript input" ? "Bring the oars." : TEXT;
    if (phase === "transcript input") {
      b.renderTray();
      await expand(b);
      const save = b.root.recordings.saveTranscript;
      vi.spyOn(b.root.recordings, "saveTranscript").mockImplementation(async (...args) => {
        await save(...args);
        entered();
        await gate;
      });
      await userEvent.fill(
        b.host.querySelector<HTMLTextAreaElement>("textarea[aria-label^=Transcript]")!,
        added,
      );
      await started;
      await tap(button(b.host, "Add transcript"));
    } else {
      const open = a.partitions.open.bind(a.partitions);
      let armed = true;
      vi.spyOn(a.partitions, "open").mockImplementation((partition) => {
        const handle = open(partition);
        return {
          ...handle,
          async get(key) {
            const value = await handle.get(key);
            if (armed && key === `recording:index:${row.id}`) {
              armed = false;
              entered();
              await gate;
            }
            return value;
          },
        };
      });
      accepting = b.root.recordings.accept(row.partition, row.id, id, null);
      await started;
    }
    expect(b.root.stores.drafts.getState().resolveId(id), "Add starts before the native fork").toBe(
      id,
    );
    b.root.stores.drafts.getState().edit(id, null, { text: "Telemachus checks the route." });
    await b.root.localWork.snapshotNow();
    const branch = b.root.stores.drafts.getState().resolveId(id);
    expect(branch).not.toBe(id);
    b.root.stores.drafts.getState().openUnbound(id);
    release();
    if (accepting) await accepting;
    await expect
      .poll(async () => (await b.root.recordings!.get(row.partition, row.id)) === undefined)
      .toBe(true);
    await b.root.localWork.snapshotNow();
    expect(
      await a.partitions.open(row.partition).get(`root:ithaca/draft/${id}`),
      "pending Add leaves the committed original's text intact",
    ).toMatchObject({ text: "Penelope keeps the loom order." });
    expect(await a.partitions.open(row.partition).get(`root:ithaca/draft/${branch}`)).toMatchObject(
      { text: `Telemachus checks the route.\n${added}` },
    );
  });
