import { expect, test } from "vitest";
import { openOwnedScene } from "./harness.js";
import {
  ORIGINAL,
  INCOMING,
  SCENE,
  view,
  rows,
  divergent,
  newChatDivergence,
} from "./draft-branches-tabs.js";

// Opening, editing and sending the other version of a retained draft branch,
// split from draft-branches.offline.tsx (#5266).

test("review: a retained new-chat branch still blocks ordinary duplicate Send", async () => {
  const { b } = await newChatDivergence();
  await b.call("save");
  await b.call("edit", "Telemachus keeps subsequent edits.");
  expect((await view(b)).sendCount).toBe(1);
  expect(
    await b.call("ordinarySend"),
    "the real composer blocks a second send while its branch's first send is pending",
  ).toBe(0);
}, 60000);

test("review: acceptance during a native fork keeps subsequent edits in the accepted session view", async () => {
  const { b } = await newChatDivergence();
  await b.call("edit", "Telemachus keeps subsequent edits.");
  await b.call("hold");
  await b.call("startSave");
  await b.call("waitHeld");
  await b.call("acceptNew");
  await b.call("release");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  expect(
    await view(b),
    "acceptance navigation continues on the retained unbound branch",
  ).toMatchObject({
    text: "Telemachus keeps subsequent edits.",
    session: "pylos",
  });
  const branch = (await view(b)).id;
  await b.call("edit", "Telemachus continues from Pylos.");
  await b.call("save");
  expect((await view(b)).id).toBe(branch);
  expect((await rows(b)).find((r) => r.value.draftId === branch)?.value.sessionId).toBeNull();
}, 60000);

test("review: a single delayed other-version read preserves newly edited target text and images", async () => {
  const { b, original } = await divergent();
  await b.call("save");
  await b.call("delayedOpen");
  await expect.poll(() => b.call("reads")).toBe(1);
  await b.call("openInMemory", original);
  await b.call("edit", "Penelope adds another loom order.", true);
  await b.call("releaseRead");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  expect(
    (await view(b)).text,
    "a target changed during an IndexedDB read keeps its editable text",
  ).toBe("Penelope adds another loom order.");
  expect((await view(b)).images).toHaveLength(1);
  await b.call("save");
  expect((await rows(b)).find((r) => r.value.draftId === original)?.value.text).toBe(
    "Penelope adds another loom order.",
  );
}, 60000);

test("review: both unbound Draft entries open and edit their selected version", async () => {
  const { b } = await newChatDivergence();
  await b.call("save");
  const original = (await rows(b)).find((r) => r.value.text === ORIGINAL)!.value.draftId;
  await b.call("openDraft", original);
  expect((await view(b)).text, "the original Draft entry opens the committed original").toBe(
    ORIGINAL,
  );
  await b.call("edit", "Penelope adds a loom order.");
  await b.call("save");
  expect((await rows(b)).find((r) => r.value.draftId === original)?.value.text).toBe(
    "Penelope adds a loom order.",
  );
}, 60000);

test("review: unconfirmed session Edit exposes its branch after opening the original", async () => {
  const { b, original } = await divergent();
  await b.call("send", true);
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("openOther");
  await b.call("editUnconfirmed");
  expect(
    await view(b),
    "Edit displays the returned snapshot in its retained session branch",
  ).toMatchObject({ id: branch, text: INCOMING, session: "ithaca" });
  await b.call("save");
  expect((await rows(b)).find((r) => r.value.draftId === original)?.value.text).toBe(ORIGINAL);
}, 60000);

test("review: branch continuation context co-commits when navigation was unchanged", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("edit", "Odysseus surveys the fleet.");
  await a.call("save");
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  await b.call("edit", "Odysseus surveys the fleet.");
  await b.call("save");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await b.call("edit", INCOMING);
  await b.call("stopAfterFork");
  await b.call("save");
  const branch = (await rows(b)).find((r) => r.value.text === INCOMING)!.value.draftId;
  const contexts = await b.call<Array<{ value: { draftId: string } }>>("contexts");
  expect(
    contexts.filter((r) => r.value.draftId === branch).length,
    "the native fork also commits its tab continuation before a follow-up snapshot",
  ).toBe(2);
  await b.reload();
  await b.call("ready", 320, "dark");
  expect(await view(b)).toMatchObject({
    id: branch,
    text: INCOMING,
    session: "ithaca",
  });
}, 60000);

test("review: opening a bound other version resumes its conversation", async () => {
  const { b } = await divergent();
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("openDraft", branch);
  await b.call("openOther");
  expect(
    await b.call("resumes"),
    "opening a bound version requests its conversation history",
  ).toEqual(["ithaca"]);
  expect((await view(b)).text).toBe(ORIGINAL);
}, 60000);

// Since #3694 (D6) a mounted composer moves dictated words into its draft,
// so a closed tab keeps them as a draft, and sign-out counts that draft.
test("review: sign-out inventory includes dictation a closed tab kept in its draft", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  const before = (await a.call<{ drafts: number }>("loss")).drafts;
  await a.call("review", "Odysseus reviews the fleet order.");
  await expect
    .poll(() => a.call<{ drafts: number }>("loss").then((l) => l.drafts), {
      message: "the words are a draft",
    })
    .toBe(before + 1);
  await a.call("save");
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  await a.close();
  await b.call("review", "");
  await b.call("save");
  expect(
    (await b.call<{ drafts: number }>("loss")).drafts,
    "sign-out warns about dictation a closed tab kept",
  ).toBeGreaterThanOrEqual(before + 1);
}, 60000);

for (const kind of ["removed", "gone"])
  test(`review: a stale original ${kind} cannot exempt a rotated successor from branching`, async () => {
    const { b, original } = await divergent();
    await b.call("removeOriginal", kind);
    await b.call("stopAfterFork");
    await b.call("save");
    const kept = await rows(b);
    const branch = kept.find((r) => r.value.text === INCOMING)!;
    expect(
      branch.value.sessionId,
      "the successor of a stale removal is retained unbound in the native commit",
    ).toBeNull();
    expect(kept.find((r) => r.value.draftId === original)?.value.text).toBe(ORIGINAL);
    expect(
      kept,
      "one incoming branch and the original co-commit without an extra empty branch",
    ).toHaveLength(2);
    await b.reload();
    await b.call("ready", 320, "dark");
    expect(await view(b)).toMatchObject({
      id: branch.value.draftId,
      text: INCOMING,
      session: "ithaca",
    });
  }, 60000);

test("review: a hidden retained original's host acknowledgement cannot move the active branch", async () => {
  const { a, b, original } = await divergent();
  await b.call("save");
  const branch = (await view(b)).id;
  await a.call("edit", "Penelope revises the loom order.");
  await a.call("save");
  await b.call("ackOriginal");
  await b.call("save");
  expect(
    await view(b),
    "a hidden original's divergence keeps the selected branch identity and text",
  ).toMatchObject({ id: branch, text: INCOMING, session: "ithaca" });
  const kept = await rows(b);
  expect(kept.find((r) => r.value.draftId === original)?.value.text).toBe(
    "Penelope revises the loom order.",
  );
  expect(kept.filter((r) => r.value.text === INCOMING)).toHaveLength(1);
  expect(
    kept.filter((r) => r.value.text === ORIGINAL),
    "the hidden incoming version is preserved separately",
  ).toHaveLength(1);
  await b.reload();
  await b.call("ready", 320, "dark");
  expect(await view(b)).toMatchObject({ id: branch, text: INCOMING });
}, 60000);

test("review: a decoding image follows its branch even after opening the original", async () => {
  const { b, original } = await divergent();
  const incomingImages = (await view(b)).images;
  await b.call("startDelayedImage");
  await expect.poll(() => b.call("imageHeld")).toBe(true);
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("openOther");
  await b.call("releaseImage");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await b.call("save");
  const kept = await rows(b);
  expect(
    kept.find((r) => r.value.draftId === branch)?.value.attachments.length,
    "the image decoded for the stale writer lands in its retained branch",
  ).toBe(incomingImages.length + 1);
  expect(
    kept.find((r) => r.value.draftId === original)?.value.attachments,
    "the committed original keeps its empty image set",
  ).toEqual([]);
  await b.reload();
  await b.call("ready", 320, "dark");
  await b.call("openDraft", branch);
  expect((await view(b)).images).toHaveLength(incomingImages.length + 1);
}, 60000);

test("review: the incoming unbound branch exclusively owns its staged track queue", async () => {
  const { b } = await newChatDivergence();
  const original = (await view(b)).id;
  expect(await b.call("stageTrack")).toEqual([]);
  await b.call("save");
  const branch = (await view(b)).id;
  expect(await b.call("tracks", branch)).toEqual(["ithaca.gpx"]);
  await b.call("openOther");
  expect(
    await b.call("tracks", original),
    "opening the committed original cannot expose the stale writer's staged track",
  ).toEqual([]);
  expect(await b.call("tracks", branch)).toEqual(["ithaca.gpx"]);
}, 60000);

test("review: a queued transcript Add stays with its retained branch after opening the original", async () => {
  const { b } = await newChatDivergence();
  const original = (await view(b)).id;
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("edit", INCOMING);
  await b.call("save");
  await b.call("startAdd", original);
  await expect.poll(() => b.call("reads")).toBe(1);
  await b.call("openDraft", original);
  await b.call("releaseRead");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  await b.call("save");
  const kept = await rows(b);
  expect(
    kept.find((r) => r.value.draftId === original)?.value.text,
    "a queued Add cannot append to the other committed version",
  ).toBe(ORIGINAL);
  expect(kept.find((r) => r.value.draftId === branch)?.value.text).toBe(
    `${INCOMING}\nBring the oars.`,
  );
  expect(
    await b.call("receipt"),
    "cleanup is authorized only for the branch holding the accepted transcript",
  ).toMatchObject({ draftId: branch, finalized: true });
}, 60000);
