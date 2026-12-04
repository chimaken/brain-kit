import { expect, test } from "vitest";
import { openOwnedScene } from "./harness.js";
import { ORIGINAL, INCOMING, SCENE, view, rows, divergent, newChatDivergence, type Row, type View } from "./draft-branches-tabs.js";

// Cold restore, repeated native forks and collision restoration of retained
// draft branches, split from draft-branches.offline.tsx (#5266).

test("review: typing during cold restore stays visible instead of selecting the saved branch", async () => {
  const { b } = await divergent();
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("holdRestore");
  await b.reload();
  await b.call("coldReady");
  await expect.poll(() => b.call("reads")).toBe(1);
  const typed = "Odysseus adds a fresh fleet order.";
  await b.call("edit", typed, true);
  const images = (await view(b)).images;
  await b.call("releaseRead");
  await b.call("restored");
  expect(
    await view(b),
    "late restore cannot hide the reader's newly typed text and images"
  ).toMatchObject({
    text: typed,
    images,
    selection: [3, 9],
    session: "ithaca",
  });
  expect((await view(b)).id).not.toBe(branch);
  await b.call("save");
  expect(
    (await rows(b)).some(
      (r) => r.value.draftId === branch && r.value.text === INCOMING
    )
  ).toBe(true);
  await b.reload();
  await b.call("ready", 320, "dark");
  expect((await view(b)).text).toBe(typed);
}, 60000);

test("review: repeated native forks keep the incoming session view past thirty-two continuations", async () => {
  const { a, b, original } = await divergent();
  await b.call("save");
  for (let i = 1; i <= 35; i++) {
    const current = (await view(b)).id;
    await a.call("openStored", current);
    await a.call("edit", `Penelope commits loom revision ${i}.`);
    await a.call("save");
    const incoming = `Telemachus keeps harbour revision ${i}.`;
    await b.call("edit", incoming, true);
    await b.call("save");
    expect(
      await view(b),
      "every native fork keeps the newest incoming text, selection and session visible"
    ).toMatchObject({ text: incoming, selection: [3, 9], session: "ithaca" });
  }
  expect(
    (await rows(b)).find((r) => r.value.draftId === original)?.value.text
  ).toBe(ORIGINAL);
  expect(
    await rows(b),
    "each separate divergence creates exactly one branch"
  ).toHaveLength(37);
  await b.reload();
  await b.call("ready", 320, "dark");
  expect((await view(b)).text).toBe("Telemachus keeps harbour revision 35.");
}, 120000);

test("review: explicitly adopting a skipped cold-restore original lets it be cleared durably", async () => {
  const { b, original } = await divergent();
  await b.call("save");
  await b.call("holdRestore");
  await b.reload();
  await b.call("coldReady");
  await expect.poll(() => b.call("reads")).toBe(1);
  const incoming = "Odysseus writes a fresh fleet order.";
  await b.call("edit", incoming, true);
  await b.call("releaseRead");
  await b.call("restored");
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("openOther");
  expect((await view(b)).text).toBe(ORIGINAL);
  await b.call("empty");
  await b.call("save");
  expect(
    (await rows(b)).find((r) => r.value.draftId === original)?.value.text,
    "an adopted original's intentional clearing is committed instead of treated as unadopted work"
  ).toBe("");
  expect(
    (await rows(b)).find((r) => r.value.draftId === branch)?.value.text
  ).toBe(incoming);
  await b.reload();
  await b.call("ready", 320, "dark");
  expect((await view(b)).text).toBe("");
  await b.call("openDraft", branch);
  expect((await view(b)).text).toBe(incoming);
}, 60000);

test("review: a stale source and a colliding session owner both survive continued native saves", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("navigate", null);
  await a.call("edit", "Odysseus shares the harbour plan.");
  await a.call("save");
  const original = (await view(a)).id;
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  expect((await view(b)).id).toBe(original);
  await a.call("send", true);
  await a.call("edit", ORIGINAL, true);
  const originalImages = (await view(a)).images;
  await a.call("acceptIn", "pylos");
  await a.call("save");
  await b.call("pauseSnapshot");
  await b.call("send", true);
  await b.call("edit", INCOMING, true);
  const incomingImages = (await view(b)).images;
  await b.call("acceptIn", "ithaca");
  await b.call("startSave");
  await expect.poll(() => b.call("snapshotWaiting")).toBe(true);
  const c = await a.sibling();
  await c.call("ready", 320, "dark");
  await c.call("navigate", "ithaca");
  await c.call("edit", "Athena keeps the third tab's chart.", true);
  await c.call("save");
  const third = (await view(c)).id;
  const thirdImages = (await view(c)).images;
  expect(third).not.toBe(original);
  await b.call("releaseSnapshot");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  const branch = (await view(b)).id;
  expect(branch).not.toBe(original);
  await b.call("edit", `${INCOMING} Bring the oars.`);
  await b.call("save");
  const kept = await rows(b);
  expect(
    kept.find((r) => r.value.draftId === original)?.value.text,
    "the omitted committed source survives the follow-up native snapshot"
  ).toBe(ORIGINAL);
  expect(kept.find((r) => r.value.draftId === original)?.value).toMatchObject({
    sessionId: "pylos",
    attachments: originalImages,
  });
  expect(kept.find((r) => r.value.draftId === third)?.value).toMatchObject({
    sessionId: "ithaca",
    text: "Athena keeps the third tab's chart.",
    attachments: thirdImages,
  });
  expect(kept.find((r) => r.value.draftId === branch)?.value).toMatchObject({
    sessionId: null,
    text: `${INCOMING} Bring the oars.`,
    attachments: incomingImages,
  });
  expect(kept).toHaveLength(3);
  await b.reload();
  await b.call("ready", 320, "dark");
  expect((await view(b)).text).toBe(`${INCOMING} Bring the oars.`);
  await b.call("openStored", original);
  expect((await view(b)).text).toBe(ORIGINAL);
  await b.call("openStored", third);
  expect((await view(b)).text).toBe("Athena keeps the third tab's chart.");
}, 60000);

for (const mode of ["owned", "foreign", "clean", "metadata"] as const)
  test(`review: collision restoration preserves late edits and honest baselines (${mode})`, async () => {
    const a = await openOwnedScene(SCENE);
    await a.call("ready", 320, "dark");
    await a.call("navigate", "pylos");
    await a.call("edit", ORIGINAL, true);
    await a.call("save");
    const original = (await view(a)).id;
    const b = await a.sibling();
    await b.call("ready", 320, "dark");
    await b.call("pauseSnapshot");
    await b.call("navigate", null);
    await b.call("edit", "Odysseus starts a voyage.");
    await b.call("send", true);
    await b.call("edit", INCOMING, true);
    const incomingImages = (await view(b)).images;
    await b.call("navigate", "pylos");
    if (mode === "owned")
      await b.call("edit", "Penelope adds a pre-commit correction.", true);
    await b.call("acceptIn", "pylos");
    await b.call("hold");
    await b.call("startSave");
    await expect.poll(() => b.call("snapshotWaiting")).toBe(true);
    const foreign = "Penelope changes the saved chart.";
    if (mode !== "owned") {
      await a.call("edit", foreign, true);
      await a.call("save");
    }
    const committedImages = (await view(a)).images;
    await b.call("releaseSnapshot");
    await b.call("waitHeld");
    const late = "Telemachus corrects Penelope's chart during commit.";
    const clean = mode === "clean" || mode === "metadata";
    if (mode === "metadata") await b.call("savingTarget", original);
    else if (!clean) await b.call("edit", late, true, original);
    const lateImages = (await view(b)).images;
    await b.call("release");
    await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
    expect(
      (await view(b)).text,
      "collision restoration preserves a late edit or refreshes the clean other version"
    ).toBe(clean ? INCOMING : late);
    if (clean) {
      const memory = await b.call<{
        drafts: Array<{ id: string; text: string }>;
      }>("view");
      expect(
        memory.drafts.find((d) => d.id === original)?.text,
        "a clean collision owner adopts the actual committed version"
      ).toBe(foreign);
    }
    await b.call("save");
    const kept = await rows(b);
    if (mode === "foreign") {
      expect(
        kept.find((r) => r.value.draftId === original)?.value,
        "an unadopted foreign baseline cannot be overwritten by the next dirty snapshot"
      ).toMatchObject({
        text: foreign,
        sessionId: "pylos",
        attachments: committedImages,
      });
      expect(kept.find((r) => r.value.text === late)?.value).toMatchObject({
        sessionId: null,
        attachments: lateImages,
      });
    } else
      expect(
        kept.find((r) => r.value.draftId === original)?.value
      ).toMatchObject({
        text: clean ? foreign : late,
        sessionId: "pylos",
        attachments: clean ? committedImages : lateImages,
      });
    expect(kept.find((r) => r.value.text === INCOMING)?.value).toMatchObject({
      sessionId: null,
      attachments: incomingImages,
    });
    expect(kept).toHaveLength(mode === "foreign" ? 3 : 2);
    const active = (await view(b)).id;
    await b.reload();
    await b.call("ready", 320, "dark");
    expect((await view(b)).id).toBe(active);
    expect((await view(b)).text).toBe(clean ? INCOMING : late);
  }, 60000);

for (const mode of ["rebound", "empty"] as const)
  test(`review: all native conflict owners preserve their own inputs (${mode})`, async () => {
    const a = await openOwnedScene(SCENE);
    await a.call("ready", 320, "dark");
    await a.call("navigate", null);
    await a.call("edit", "Odysseus shares the voyage plan.");
    await a.call("save");
    const u = (await view(a)).id;
    await a.call("navigate", "ithaca");
    await a.call("edit", ORIGINAL, true);
    await a.call("save");
    const d = (await view(a)).id;
    const b = await a.sibling();
    await b.call("ready", 320, "dark");
    await b.call("pauseSnapshot");
    await b.call("openDraft", u);
    await b.call("send", true);
    await b.call("edit", INCOMING, true);
    const uImages = (await view(b)).images;
    const dIncoming = "Penelope writes the incoming second chart.";
    let dImages: Row["value"]["attachments"] = [];
    if (mode === "empty") {
      await b.call("navigate", "ithaca");
      await b.call("edit", dIncoming, true, d);
      dImages = (await view(b)).images;
    }
    await b.call("acceptIn", "ithaca");
    await b.call("orderDrafts", u, d);
    await b.call("startSave");
    await expect.poll(() => b.call("snapshotWaiting")).toBe(true);
    const uForeign = "Odysseus keeps the rebound voyage log.";
    if (mode === "rebound") {
      await a.call("openDraft", u);
      await a.call("send", true);
      await a.call("edit", uForeign, true);
      await a.call("acceptIn", "pylos");
    } else await a.call("edit", "", false, u);
    await a.call("save");
    const dForeign = "Telemachus keeps the committed third chart.";
    await a.call("navigate", "ithaca");
    await a.call("edit", dForeign, true, d);
    const foreignImages = (await view(a)).images;
    await a.call("save");
    await b.call("releaseSnapshot");
    await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
    await b.call("save");
    let kept = await rows(b);
    expect(
      kept.find((r) => r.value.draftId === d)?.value,
      "an additional owner keeps foreign committed text and image bytes after follow-up snapshots"
    ).toMatchObject({
      text: dForeign,
      sessionId: "ithaca",
      attachments: foreignImages,
    });
    expect(
      kept.find((r) => r.value.draftId !== u && r.value.text === INCOMING)
        ?.value
    ).toMatchObject({ sessionId: null, attachments: uImages });
    if (mode === "empty")
      expect(
        kept.find((r) => r.value.draftId !== d && r.value.text === dIncoming)
          ?.value,
        "a later native fork keeps its captured incoming text and images"
      ).toMatchObject({ sessionId: null, attachments: dImages });
    else
      expect(kept.find((r) => r.value.draftId === u)?.value).toMatchObject({
        text: uForeign,
        sessionId: "pylos",
      });
    const expected = mode === "empty" ? dIncoming : INCOMING;
    expect((await view(b)).text).toBe(expected);
    const branch = (await view(b)).id;
    const count = kept.length;
    await b.call("edit", `${expected} Bring the oars.`);
    await b.call("save");
    kept = await rows(b);
    expect(kept).toHaveLength(count);
    expect(kept.find((r) => r.value.draftId === d)?.value.text).toBe(dForeign);
    await b.reload();
    await b.call("ready", 320, "dark");
    expect((await view(b)).id).toBe(branch);
    expect((await view(b)).text).toBe(`${expected} Bring the oars.`);
  }, 60000);

test("review: a collision keeps a non-stale owner correction written later in the same native snapshot", async () => {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("navigate", null);
  await a.call("edit", "Odysseus shares the voyage plan.");
  await a.call("save");
  const u = (await view(a)).id;
  await a.call("navigate", "ithaca");
  await a.call("edit", ORIGINAL, true);
  await a.call("save");
  const d = (await view(a)).id;
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  await b.call("pauseSnapshot");
  await b.call("openDraft", u);
  await b.call("send", true);
  await b.call("edit", INCOMING, true);
  await b.call("acceptIn", "ithaca");
  const correction = "Telemachus corrects the committed second chart.";
  await b.call("edit", correction, true, d);
  const corrected = await b.call("draftContent", d);
  await b.call("orderDrafts", u, d);
  await b.call("startSave");
  await expect.poll(() => b.call("snapshotWaiting")).toBe(true);
  await b.call("releaseSnapshot");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  expect(
    await b.call("draftContent", d),
    "a later ordinary native put keeps its corrected text and images in memory"
  ).toEqual(corrected);
  expect(
    (await rows(b)).find((r) => r.value.draftId === d)?.value
  ).toMatchObject(corrected as object);
  const count = (await rows(b)).length;
  await b.call("save");
  expect(
    (await rows(b)).find((r) => r.value.draftId === d)?.value
  ).toMatchObject(corrected as object);
  expect(
    await rows(b),
    "an adopted final native value needs no duplicate branch"
  ).toHaveLength(count);
  await b.reload();
  await b.call("ready", 320, "dark");
  await b.call("openStored", d);
  expect((await view(b)).text).toBe(correction);
  expect((await view(b)).images).toEqual(
    (corrected as { attachments: Row["value"]["attachments"] }).attachments
  );
}, 60000);

test("review: an automatically adopted cold-restore original can be cleared through ordinary session navigation", async () => {
  const { b, original } = await divergent();
  await b.call("save");
  await b.call("holdRestore");
  await b.reload();
  await b.call("coldReady");
  await expect.poll(() => b.call("reads")).toBe(1);
  const incoming = "Odysseus writes a fresh fleet order.";
  await b.call("edit", incoming, true);
  await b.call("releaseRead");
  await b.call("restored");
  await b.call("save");
  const branch = (await view(b)).id;
  await b.call("openDraft", branch);
  await b.call("navigate", "ithaca");
  expect((await view(b)).id).toBe(original);
  expect((await view(b)).text).toBe(ORIGINAL);
  await b.call("empty");
  await b.call("save");
  expect(
    (await rows(b)).find((r) => r.value.draftId === original)?.value.text,
    "automatic adoption releases protection so clearing is durable"
  ).toBe("");
  expect(
    (await rows(b)).find((r) => r.value.draftId === branch)?.value.text
  ).toBe(incoming);
  await b.reload();
  await b.call("ready", 320, "dark");
  expect((await view(b)).text).toBe("");
  await b.call("openDraft", branch);
  expect((await view(b)).text).toBe(incoming);
  expect((await view(b)).images.length).toBeGreaterThan(0);
}, 60000);

test("review: host save metadata during a native read does not cancel other-version adoption", async () => {
  const { a, b, original } = await divergent();
  await b.call("save");
  const latest = "Telemachus keeps the latest device chart.";
  await a.call("edit", latest, true);
  await a.call("save");
  const images = (await view(a)).images;
  await b.call("delayedOpen");
  await expect.poll(() => b.call("reads")).toBe(1);
  await b.call("savingTarget", original);
  await b.call("releaseRead");
  await expect.poll(() => b.call("snapshot")).toEqual({ done: true });
  expect(
    (await view(b)).text,
    "background save metadata cannot block opening the actual stored version"
  ).toBe(latest);
  expect((await view(b)).images).toEqual(images);
  await b.call("save");
  await b.reload();
  await b.call("ready", 320, "dark");
  expect((await view(b)).text).toBe(latest);
}, 60000);

for (const destination of ["bound", "unbound"] as const)
  for (const phase of ["read", "snapshot"] as const)
    for (const navigation of ["session", "new-chat", "actions"] as const)
      test(`review: pending other-version ${phase} respects later ${navigation} navigation (${destination})`, async () => {
        const { b } =
          destination === "bound"
            ? await divergent()
            : await newChatDivergence();
        await b.call("save");
        if (phase === "read") await b.call("delayVersionRead");
        else await b.call("pauseSnapshot");
        await b.call("openOther");
        if (phase === "read") await expect.poll(() => b.call("reads")).toBe(1);
        else await expect.poll(() => b.call("snapshotWaiting")).toBe(true);
        if (navigation === "session") {
          await b.call("navigate", "pylos");
          await b.call(
            "edit",
            "Odysseus keeps the newly selected Pylos chart.",
            true
          );
        } else if (navigation === "new-chat") {
          await b.call("newConversation");
          await b.call(
            "edit",
            "Penelope starts a separate new conversation.",
            true
          );
        } else await b.call("actionsView");
        const selected = await view(b);
        if (phase === "read") await b.call("releaseRead");
        else await b.call("releaseSnapshot");
        await expect.poll(() => b.call("versionDone")).toBe(true);
        const after = await view(b);
        expect(
          {
            id: after.id,
            session: after.session,
            text: after.text,
            images: after.images,
            activeView: (after as View & { activeView: string }).activeView,
          },
          "an older version open cannot override newer explicit navigation or hide its dirty composer"
        ).toEqual({
          id: selected.id,
          session: selected.session,
          text: selected.text,
          images: selected.images,
          activeView: (selected as View & { activeView: string }).activeView,
        });
        expect(
          await b.call("resumes"),
          "a cancelled open does not resume its old conversation"
        ).toEqual([]);
      }, 60000);
