import { expect, test } from "vitest";
import { openOwnedScene } from "./harness.js";
import { ORIGINAL, INCOMING, SCENE, view, rows, divergent } from "./draft-branches-tabs.js";

// Divergent device-local draft branches across real tabs (#1254): atomic forks,
// stale writes, quota and pending sends. Other-version navigation and cold
// restore are in draft-branches-versions and draft-branches-restore.offline.tsx.

for (const width of [320, 1280])
  for (const theme of ["dark", "light"]) {
    test(`two real tabs atomically keep the incoming branch and continue it at ${width}px ${theme}`, async () => {
      const a = await openOwnedScene(SCENE);
      await a.viewport(width, 900);
      await a.call("ready", width, theme);
      await a.call("edit", "Odysseus surveys the fleet.");
      expect(await a.call("save")).toBe("ok");
      const id = (await view(a)).id;
      const b = await a.sibling();
      await b.viewport(width, 900);
      await b.call("ready", width, theme);
      expect((await view(b)).id).toBe(id);
      await a.call("hold");
      await a.call("edit", ORIGINAL, true);
      await a.call("startSave");
      await a.call("waitHeld");
      await b.call("edit", INCOMING, true);
      const incomingImages = (await view(b)).images;
      await b.call("startSave");
      expect(await a.call("snapshot")).toEqual({ done: false });
      expect((await view(b)).notice, "no retention claim before commit").toBe(
        ""
      );
      await a.call("release");
      await expect.poll(() => a.call("snapshot")).toEqual({ done: true });
      await expect
        .poll(async () => (await b.call<{ done: boolean }>("snapshot")).done)
        .toBe(true);
      const kept = await rows(b);
      expect(
        kept.find((r) => r.value.draftId === id)?.value.text,
        "the committed original version survives the atomic stale write"
      ).toBe(ORIGINAL);
      const branch = kept.find((r) => r.value.text === INCOMING);
      expect(
        branch,
        "the incoming stale text has a durable distinct branch"
      ).toBeDefined();
      expect(kept).toHaveLength(2);
      expect(kept.find((r) => r.value.draftId === id)?.value).toMatchObject({
        sessionId: "ithaca",
        text: ORIGINAL,
      });
      expect(branch!.value.sessionId).toBeNull();
      expect(branch!.value.draftId).not.toBe(id);
      expect(branch!.value.attachments[0]!.data.length).toBeGreaterThan(0);
      expect(branch!.value.attachments).toEqual(incomingImages);
      expect(branch!.value.attachments).not.toEqual(
        kept.find((r) => r.value.draftId === id)!.value.attachments
      );
      expect(await view(b)).toMatchObject({
        id: branch!.value.draftId,
        text: INCOMING,
        session: "ithaca",
        selection: [3, 9],
        focused: true,
      });
      expect((await view(b)).width).toBe(width);
      expect((await view(b)).overflow).toBe(false);
      expect((await view(b)).action.height).toBeGreaterThanOrEqual(44);
      expect((await view(b)).action.width).toBeGreaterThanOrEqual(44);
      expect((await view(b)).notice).toContain(
        "Another tab changed this draft. Both versions are kept."
      );
      expect((await view(a)).text).toBe(ORIGINAL);
      await b.call("edit", `${INCOMING} Bring the oars.`);
      expect(await b.call("save")).toBe("ok");
      expect(await rows(b)).toHaveLength(2);
      expect(
        (await rows(b)).find((r) => r.value.draftId === id)!.value.text
      ).toBe(ORIGINAL);
      await a.reload();
      await a.viewport(width, 900);
      await a.call("ready", width, theme);
      await b.reload();
      await b.viewport(width, 900);
      await b.call("ready", width, theme);
      expect(await rows(a)).toHaveLength(2);
      expect((await view(b)).text).toBe(`${INCOMING} Bring the oars.`);
      const c = await a.sibling();
      await c.viewport(width, 900);
      await c.call("ready", width, theme);
      expect((await rows(c)).map((r) => r.value.text).sort()).toEqual(
        [ORIGINAL, `${INCOMING} Bring the oars.`].sort()
      );
      await c.call("openDraft", branch!.value.draftId);
      expect((await view(c)).text).toBe(`${INCOMING} Bring the oars.`);
      await b.call("openOther");
      expect((await view(b)).text).toBe(ORIGINAL);
      expect(await b.call("access", "telemachus")).toBe(
        "PartitionRefusedError"
      );
    }, 60000);
  }

for (const operation of ["empty", "send"])
  test(`stale ${operation} cannot erase the newer committed version`, async () => {
    const a = await openOwnedScene(SCENE);
    await a.call("ready", 320, "dark");
    await a.call("edit", "Odysseus keeps the fleet list.");
    await a.call("save");
    const id = (await view(a)).id;
    const b = await a.sibling();
    await b.call("ready", 320, "dark");
    await a.call("edit", ORIGINAL, true);
    await a.call("save");
    await b.call(operation);
    expect(await b.call("save")).toBe("ok");
    expect(
      (await rows(a)).find((r) => r.value.draftId === id)?.value
    ).toMatchObject({ sessionId: "ithaca", text: ORIGINAL });
    expect(
      (await view(b)).text,
      "empty/send keeps the visible field empty"
    ).toBe("");
    await b.call("edit", INCOMING);
    await b.call("save");
    expect(
      (await rows(a)).find((r) => r.value.draftId === id)?.value.text
    ).toBe(ORIGINAL);
    const branches = (await rows(a)).filter((r) => r.value.sessionId === null);
    expect(branches).toHaveLength(1);
    expect(branches[0]!.value.text).toBe(INCOMING);
  }, 60000);

test("quota abort during a fork retains editable text and gives no kept claim; retry creates one branch", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "light");
  await a.call("edit", "Odysseus keeps the fleet list.");
  await a.call("save");
  const id = (await view(a)).id;
  const b = await a.sibling();
  await b.call("ready", 320, "light");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await b.call("quota");
  await b.call("edit", INCOMING, true);
  expect(await b.call("save")).toBe("QuotaExceededError");
  expect(await view(b)).toMatchObject({
    id,
    text: INCOMING,
    selection: [3, 9],
    notice: "",
    failed: true,
  });
  expect(await rows(a)).toHaveLength(1);
  expect((await rows(a))[0]!.value.text).toBe(ORIGINAL);
  await b.call("recoverStorage");
  expect(await b.call("save")).toBe("ok");
  expect(await rows(a)).toHaveLength(2);
  await b.call("edit", `${INCOMING} Bring the bow.`);
  await b.call("save");
  expect(await rows(a)).toHaveLength(2);
  await b.call("clearAccount");
  expect(await a.call("access", "odysseus")).toBe("PartitionRefusedError");
  await b.call("edit", "Penelope keeps a new local note.");
  expect(await b.call("save")).toBe("PartitionRefusedError");
}, 60000);

test("sending a retained branch never binds subsequent edits to the original session", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("edit", "Odysseus keeps the fleet list.");
  await a.call("save");
  const original = (await view(a)).id;
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await b.call("edit", INCOMING);
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("send");
  await b.call("save");
  await b.call("edit", `${INCOMING} Bring the bow.`);
  await b.call("save");
  expect((await view(b)).id, "later edits stay on the retained branch").toBe(
    branch
  );
  expect(
    (await rows(b)).find((r) => r.value.draftId === branch)?.value
  ).toMatchObject({ sessionId: null, text: `${INCOMING} Bring the bow.` });
  expect(
    (await rows(b)).find((r) => r.value.draftId === original)?.value.text
  ).toBe(ORIGINAL);
  expect(await rows(b)).toHaveLength(2);
}, 60000);

test("typing during the native fork commit preserves both dirty composers and updates one branch", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("edit", "Odysseus surveys the fleet.");
  await a.call("save");
  const original = (await view(a)).id;
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await b.call("hold");
  await b.call("edit", INCOMING, true);
  await b.call("startSave");
  await b.call("waitHeld");
  await b.call("edit", `${INCOMING} Bring the oars.`);
  await a.call("edit", `${ORIGINAL} Bring the bow.`);
  expect(
    (await view(b)).notice,
    "no kept notice for an open fork transaction"
  ).toBe("");
  await b.call("release");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  expect(await view(b)).toMatchObject({
    text: `${INCOMING} Bring the oars.`,
    session: "ithaca",
    selection: [3, 9],
    focused: true,
  });
  expect(
    (await view(a)).text,
    "another tab's dirty visible content is untouched"
  ).toBe(`${ORIGINAL} Bring the bow.`);
  await a.call("save");
  const kept = await rows(b);
  expect(kept).toHaveLength(2);
  expect(kept.find((r) => r.value.draftId === original)?.value.text).toBe(
    `${ORIGINAL} Bring the bow.`
  );
  expect(kept.find((r) => r.value.sessionId === null)?.value.text).toBe(
    `${INCOMING} Bring the oars.`
  );
}, 60000);


for (const outcome of ["accept", "refuse"])
  test(`review: pending send ${outcome} settles on the branch`, async () => {
    const { b, original } = await divergent();
    const images = (await view(b)).images;
    await b.call("blobPreviews");
    await b.call("send", true);
    const immutable = await b.call<{
      snapshotImages: Array<{ data: string; preview: string }>;
    }>("sendState");
    expect(
      immutable.snapshotImages.length,
      "the input immutable snapshot has nonempty images"
    ).toBeGreaterThan(0);
    expect(
      (await b.call<{ snapshot: boolean[] }>("previews")).snapshot,
      "the input immutable preview is usable before settlement"
    ).toEqual([true]);
    await b.call("save");
    const branch = (await view(b)).id;
    await b.call("settleSend", outcome);
    const settlement = await b.call<{
      state: string;
      waiting: string[];
      snapshotImages: Array<{ data: string; preview: string }>;
      editableImages: Array<{ data: string; preview: string }>;
    }>("sendState");
    expect(
      settlement.state,
      "settlement records the actual accepted or refused send"
    ).toBe(outcome === "accept" ? "accepted" : "refused");
    expect(
      settlement.waiting,
      "settlement releases the branch waiting state"
    ).toEqual([]);
    expect(
      settlement.snapshotImages.length,
      "the settled immutable send retains nonempty images"
    ).toBeGreaterThan(0);
    expect(
      settlement.snapshotImages.map((a) => a.data),
      "settlement keeps the immutable send's exact input image bytes"
    ).toEqual(images.map((a) => a.data));
    expect(
      settlement.snapshotImages,
      "settlement preserves the immutable image bytes and preview URLs"
    ).toEqual(immutable.snapshotImages);
    const decoded = await b.call<{ snapshot: boolean[]; editable: boolean[] }>(
      "previews"
    );
    expect(
      decoded.snapshot,
      "the immutable send preview still decodes and can be read after settlement"
    ).toEqual([true]);
    if (outcome === "refuse") {
      expect(
        decoded.editable,
        "the independent refusal preview still decodes and can be read"
      ).toEqual([true]);
      expect(settlement.editableImages.map((a) => a.data)).toEqual(
        settlement.snapshotImages.map((a) => a.data)
      );
      expect(
        settlement.editableImages.map((a) => a.preview),
        "refusal gives the editable branch independent image previews"
      ).not.toEqual(settlement.snapshotImages.map((a) => a.preview));
    }
    await b.call("save");
    expect(
      (await rows(b)).find((r) => r.value.draftId === original)?.value.text,
      "pending-send settlement leaves the newer original untouched"
    ).toBe(ORIGINAL);
    if (outcome === "refuse") {
      expect(
        (await view(b)).text,
        "refusal restores the visible retained branch"
      ).toBe(INCOMING);
      expect((await view(b)).images).toEqual(images);
    }
    await b.call("edit", "Telemachus continues the voyage.");
    await b.call("save");
    expect((await view(b)).id).toBe(branch);
    expect(
      (await rows(b)).find((r) => r.value.draftId === branch)?.value.sessionId
    ).toBeNull();
  }, 60000);

test("review: a rotation during fork commit retains the live successor and its images", async () => {
  const { b, original } = await divergent();
  const images = (await view(b)).images;
  await b.call("hold");
  await b.call("startSave");
  await b.call("waitHeld");
  const successor = await b.call<string>("rotate");
  await b.call(
    "edit",
    "Telemachus edits the live successor.",
    false,
    successor
  );
  await b.call("release");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  expect(
    (await view(b)).text,
    "the live successor stays visible after the fork commit"
  ).toBe("Telemachus edits the live successor.");
  expect((await view(b)).images).toEqual(images);
  const kept = await rows(b);
  expect(kept.filter((r) => r.value.text)).toHaveLength(2);
  expect(kept.find((r) => r.value.draftId === original)?.value.text).toBe(
    ORIGINAL
  );
  await b.call("openOther");
  await b.call("edit", "Penelope edits the opened original.");
  await b.call("save");
  expect(
    (await rows(b)).find((r) => r.value.draftId === original)?.value.text,
    "editing the opened original bypasses its obsolete rotation alias"
  ).toBe("Penelope edits the opened original.");
}, 60000);

test("review: an empty tombstone does not claim the session's next draft", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await a.call("empty");
  await a.call("save");
  await a.call("edit", INCOMING);
  await a.call("save");
  expect(
    (await view(a)).notice,
    "clearing and retyping in one tab is not another-tab conflict"
  ).toBe("");
  expect(
    (await rows(a)).find((r) => r.value.text === INCOMING)?.value.sessionId
  ).toBe("ithaca");
}, 60000);

test("review: host Compare remains reachable on a retained branch", async () => {
  const { b } = await divergent();
  await b.call("save");
  await b.call("hostConflict");
  expect(
    await b.call("compare"),
    "the branch exposes the real host comparison dialog"
  ).toContain("Athena keeps the host version");
}, 60000);

test("review: another tab's navigation cannot change a reloaded branch's view", async () => {
  const { a, b } = await divergent();
  await b.call("save");
  const branch = (await view(b)).id;
  await a.call("navigate", null);
  await a.call("save");
  await b.reload();
  await b.call("ready", 320, "dark");
  expect(
    await view(b),
    "reload restores this tab's branch and session before selection"
  ).toMatchObject({ id: branch, text: INCOMING, session: "ithaca" });
}, 60000);

test("review: opening the original keeps pending-send settlement on the branch", async () => {
  const { b, original } = await divergent();
  await b.call("send", true);
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("openOther");
  await b.call("settleSend", "refuse");
  await b.call("save");
  expect(
    (await rows(b)).find((r) => r.value.draftId === original)?.value.text,
    "opening another version cannot redirect a late send into the newer original"
  ).toBe(ORIGINAL);
  await b.call("openDraft", branch);
  expect((await view(b)).text).toBe(INCOMING);
}, 60000);

test("review: a rotated branch can still open its original version", async () => {
  const { b } = await divergent();
  await b.call("save");
  await b.call("rotate");
  await b.call("save");
  await b.call("openOther");
  expect(
    (await view(b)).text,
    "the action opens the original after branch rotation"
  ).toBe(ORIGINAL);
}, 60000);

test("review: a duplicated tab keeps an independent context through reload", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("edit", "Odysseus surveys the fleet.");
  await a.call("save");
  const original = (await view(a)).id;
  const b = await a.sibling(true);
  await b.call("ready", 320, "dark");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await b.call("edit", INCOMING);
  await b.call("save");
  await a.reload();
  await a.call("ready", 320, "dark");
  expect(
    await view(a),
    "duplicating a tab must not share its continuation identity"
  ).toMatchObject({ id: original, text: ORIGINAL });
}, 60000);

test("review: overlapping opens preserve edits made after the first open", async () => {
  const { b, original } = await divergent();
  await b.call("save");
  await b.call("doubleOpen");
  await b.call("edit", "Penelope adds another loom order.", true);
  await b.call("releaseRead");
  await expect
    .poll(async () => (await view(b)).text, {
      message: "a late other-version read cannot discard current edits",
    })
    .toBe("Penelope adds another loom order.");
  expect(await b.call("reads"), "overlapping opens share one native read").toBe(
    1
  );
  await b.call("save");
  expect(
    (await rows(b)).find((r) => r.value.draftId === original)?.value.text
  ).toBe("Penelope adds another loom order.");
}, 60000);
