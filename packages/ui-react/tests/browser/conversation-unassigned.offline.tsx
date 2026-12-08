/// <reference types="@vitest/browser-playwright" />
import { expect, test, type TestContext } from "vitest";
import { commands, userEvent, page } from "vitest/browser";
import { flushSync } from "react-dom";
import {
  CONVERSATION_LIMITS,
  type ConversationWireEvent,
  type ConsumerServerMessage,
  type ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  SESSION,
  CAPS,
  PROFILE,
  installConsumerStyles,
  scene,
  controlledMicrophone,
  outputPcm,
  approval,
} from "./conversation-scene.js";

// Unassigned recognition, mixed review and unknown work in the live conversation,
// split from conversation.offline.tsx (#5266).

installConsumerStyles();

/** Feed real client microphone/endpoint/commit frames through a native host and
 * GPT-Live adapter. Only the provider connection is replaced, by loopback WS. */
async function adapterScene(ctx: TestContext, width = 390) {
  const mic = controlledMicrophone(ctx);
  const s = await scene(ctx, width, true);
  const fixture = (await commands.conversationServer({ op: "start" })) as { id: string };
  ctx.onTestFinished(async () => {
    await commands.conversationServer({ op: "stop", id: fixture.id });
  });
  let cursor = 0;
  const upstream: Record<string, unknown>[] = [];
  const downstream: ServerMessage[] = [];
  const pump = async (provider: unknown[] = []) => {
    const client = s.socket.sent.slice(cursor).map((bytes) => JSON.parse(String(bytes.data)));
    cursor = s.socket.sent.length;
    const result = (await commands.conversationServer({
      op: "step",
      id: fixture.id,
      client,
      provider,
    })) as { frames: ServerMessage[]; sent: Record<string, unknown>[] };
    upstream.push(...result.sent);
    downstream.push(...result.frames);
    for (const frame of result.frames) s.deliver(frame);
  };
  await pump();
  s.client.enter();
  s.client.start();
  await pump();
  await expect
    .poll(async () => {
      await pump();
      return s.client.state.getState().profile;
    })
    .not.toBe(null);
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(0);
  await pump();
  return { ...s, mic, pump, upstream, downstream };
}

for (const width of [390, 320])
  test(`missing-ID conversation stays live and review never sends (${width})`, async (ctx) => {
    const s = await adapterScene(ctx, width);
    const draft = s.ui.stores.drafts.getState();
    const id = draft.idFor(SESSION);
    draft.edit(id, SESSION, { text: "Existing typed note." });
    s.ui.stores.voice.getState().setReviewText("Existing voice review.");
    const parts = ["Find", " the departure", " note."];
    for (let turn = 0; turn < 3; turn++) {
      if (turn) {
        const before = s.socket.frames("conversation_audio").length;
        s.mic.speak();
        await expect
          .poll(() => s.socket.frames("conversation_audio").length)
          .toBeGreaterThan(before);
        await s.pump();
      }
      s.mic.quiet();
      await expect.poll(() => s.socket.frames("conversation_endpoint").length).toBe(turn + 1);
      await s.pump([
        {
          type: "session.input_transcript.delta",
          event_id: `missing-${turn}`,
          delta: parts[turn],
          start_ms: [600, 10200, 19000][turn],
          end_ms: [1800, 10400, 19600][turn],
        },
        {
          type: "session.delegation.created",
          event_id: `native-${turn}`,
          offset_ms: turn * 10000,
          delegation: { id: `native-${turn}`, type: "delegation", target: "client" },
        },
      ]);
      expect(s.client.state.getState().micOn, "missing IDs must not close capture").toBe(true);
      await expect
        .poll(
          () =>
            s.client.state.getState().unassigned.length + (s.client.state.getState().text ? 1 : 0),
        )
        .toBe(turn + 1);
      expect(s.socket.frames("conversation_commit")).toHaveLength(0);
      if (s.client.state.getState().unassigned.length)
        expect(
          s.client.commit(s.client.state.getState().token),
          "unassigned text cannot fabricate a correlated commit",
        ).toBe(false);
      await s.pump([{ type: "session.output_audio.delta", delta: outputPcm(0.15) }]);
      await expect.poll(() => s.client.state.getState().playing).toBe(true);
      await expect
        .poll(async () => {
          await s.pump();
          return s.client.state.getState().playing;
        })
        .toBe(false);
      expect(s.client.state.getState().micOn).toBe(true);
    }
    expect(s.socket.frames("conversation_start")).toHaveLength(1);
    expect(s.downstream.some((f) => f.type === "conversation_closed")).toBe(false);
    expect(
      s.upstream.some(
        (f) => f.type === "session.commentary.append" || f.type === "session.thinking.append",
      ),
    ).toBe(false);
    expect(s.client.state.getState().text).toBe("");
    expect(s.client.state.getState().unassignedWork).toBe(3);
    const outputs = s.downstream.flatMap((f) =>
      f.type === "conversation_event" && f.event.kind === "audio" ? [f.event.outputId] : [],
    );
    expect(new Set(outputs)).toEqual(new Set(["output-1"]));
    // The review is an inline notice and action now, visible without a toggle (#3253).
    expect(s.host.querySelector('[aria-label="Voice review controls"] summary')).toBeNull();
    expect(s.host.querySelector('[aria-label="Voice review controls"]')!.textContent).toContain(
      "3 voice fragments weren't sent.",
    );
    await expect
      .poll(() =>
        [...s.host.querySelectorAll("[data-recognized-text]")].map((n) => n.textContent).join(""),
      )
      .toBe(parts.join(""));
    expect(s.client.state.getState().unassigned.map((f) => f.sessionInterval?.startMs)).toEqual([
      600, 10200, 19000,
    ]);
    await page.screenshot({
      element: s.host,
      path: `../../.vitest-attachments/conversation/unassigned-${width}.png`,
    });
    expect(s.host.scrollWidth).toBeLessThanOrEqual(width);
    expect(
      s.host.querySelector('[aria-label="Voice review controls"]')!.getBoundingClientRect().bottom,
    ).toBeLessThanOrEqual(s.host.getBoundingClientRect().bottom + 1);
    await userEvent.click(s.button("Review in composer"));
    expect(s.client.state.getState().active).toBe(false);
    expect(s.client.state.getState().micOn).toBe(false);
    expect(s.client.reviewUnassigned(), "the transfer cannot append twice").toBe(false);
    // Reviewed in the composer (#3694, D6): voice text joins the draft, after what was typed, once.
    await expect
      .poll(() => s.ui.stores.drafts.getState().drafts[id]?.text)
      .toBe("Existing typed note. Existing voice review. Find the departure note.");
    expect(s.ui.stores.voice.getState().reviewText).toBe("");
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    expect(s.socket.frames("chat_message")).toHaveLength(0);
    await expect.poll(() => s.button("Send")).not.toBeUndefined();
    await userEvent.click(s.button("Send"));
    const sent = s.socket.frames("chat_message");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      source: "voice-dictate",
      text: "Existing typed note. Existing voice review. Find the departure note.",
    });
    expect(sent[0]).not.toHaveProperty("utteranceId");
  });

test("unassigned recognition never denies, auto-commits, or migrates into a different chat", async (ctx) => {
  const s = await scene(ctx);
  await s.start();
  approval(s, "unassigned-refusal");
  const fragment: ConversationWireEvent = {
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "brain, stop",
    sessionInterval: { startMs: 600, endMs: 1800 },
  };
  s.event(fragment);
  s.event(fragment);
  expect(s.client.state.getState().unassigned).toHaveLength(1);
  expect(s.socket.frames("tool_denial")).toHaveLength(0);
  expect(s.client.commit(s.client.state.getState().token)).toBe(false);
  s.event({ ...fragment, sequence: 1, text: " stale" }, 0);
  expect(s.client.state.getState().unassigned).toHaveLength(1);
  s.deliver({
    type: "conversation_closed",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    reason: "provider_closed",
    message: "The voice service closed.",
  });
  expect(s.client.state.getState().unassigned).toHaveLength(1);
  s.client.resume();
  s.opened(2);
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  s.event(
    { ...fragment, sequence: 0, text: " later", sessionInterval: { startMs: 500, endMs: 700 } },
    2,
  );
  expect(s.client.state.getState().unassigned.map((f) => f.epoch)).toEqual([1, 2]);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-harbour"));
  expect(s.client.reviewUnassigned()).toBe(false);
  expect(s.ui.stores.voice.getState().reviewText).toBe("");
  expect(s.client.state.getState().unassigned).toHaveLength(2);
});

test("unassigned review preserves captured and typed drafts exactly once", async (ctx) => {
  const s = await scene(ctx);
  await s.start();
  const drafts = s.ui.stores.drafts.getState();
  const id = drafts.idFor(SESSION);
  drafts.edit(id, SESSION, { text: "Typed note." });
  s.input("Captured note.");
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "Unassigned note.",
    sessionInterval: { startMs: 10200, endMs: 10400 },
  });
  expect(s.client.reviewUnassigned()).toBe(true);
  expect(s.ui.stores.drafts.getState().drafts[id]?.text).toBe("Typed note.\n\nCaptured note.");
  expect(s.ui.stores.voice.getState().reviewText).toBe("Unassigned note.");
  expect(s.client.reviewUnassigned()).toBe(false);
  expect(s.ui.stores.drafts.getState().drafts[id]?.text).toBe("Typed note.\n\nCaptured note.");
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

async function mixedReviewScene(ctx: TestContext) {
  controlledMicrophone(ctx);
  const s = await scene(ctx, 320, true);
  // Keep actual earlier contextual evidence, then negotiate reviewed mode in a
  // replacement entry. No state-only fragments or ownership are fabricated.
  s.opened(1, { ...CAPS, contextualTasks: "supported" });
  s.client.enter();
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(0);
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "Odysseus discusses the harbour. ",
    timing: { kind: "unavailable" },
    finalization: "final",
  });
  s.input("Keep the mast in sight.", "final");
  const context = s.client.state.getState().unassigned;
  const recognition = s.client.state.getState().recognition;
  expect(context).toHaveLength(2);
  expect(context.every((f) => f.taskContext)).toBe(true);
  s.client.leave();
  s.opened(2);
  s.client.enter();
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  return { ...s, context, contextualRecognition: recognition };
}

for (const afterLeave of [false, true])
  test(`mixed review transfers only genuine candidates once${afterLeave ? " after Leave" : ""} and keeps unknown-work reporting`, async (ctx) => {
    const s = await mixedReviewScene(ctx);
    const drafts = s.ui.stores.drafts.getState(),
      id = drafts.idFor(SESSION);
    drafts.edit(id, SESSION, { text: "Keep the typed raft draft." });
    s.ui.stores.voice.getState().setReviewText("Existing voice review.");
    s.event({
      kind: "unassigned_input_fragment",
      sequence: 0,
      text: "Review the launch note.",
      timing: { kind: "unavailable" },
    });
    s.event({ kind: "unassigned_delegation", handle: "watch-unassociated-work", offsetMs: 500 });
    if (afterLeave) s.client.leave();
    await expect
      .poll(() => s.host.querySelector('[aria-label="Voice review controls"]')?.textContent)
      .toContain("1 voice fragment wasn't sent.");
    expect(s.host.scrollWidth).toBeLessThanOrEqual(320);
    expect(s.client.reviewUnassigned(), "MIXED_REVIEW_TRANSFERS_REAL_CANDIDATES").toBe(true);
    await expect
      .poll(() => s.ui.stores.drafts.getState().drafts[id]?.text, {
        message: "CONTEXT_NEVER_ENTERS_MIXED_COMPOSER_REVIEW",
      })
      .toBe("Keep the typed raft draft. Existing voice review. Review the launch note.");
    expect(s.client.state.getState().unassigned).toEqual(s.context);
    expect(
      s.client.state.getState().recognition.filter((f) => f.contextual),
      "contextual transcript is never marked moved",
    ).toEqual(s.contextualRecognition);
    expect(s.client.state.getState().recognition.filter((f) => !f.contextual)).toMatchObject([
      { text: "", moved: true },
    ]);
    expect(
      s.client.state.getState().unassignedWork,
      "TEXT_REVIEW_DOES_NOT_RESOLVE_UNKNOWN_WORK",
    ).toBe(1);
    await expect
      .poll(() => s.host.querySelector('[aria-label="Voice review controls"]')?.textContent)
      .toContain("Voice requested agent work without an input association.");
    expect(s.host.querySelector('[aria-label="Voice review controls"]')?.textContent).toContain(
      "No request was submitted or linked to running work.",
    );
    expect(s.host.querySelector('[aria-label="Voice review controls"]')?.textContent).not.toContain(
      "fragment wasn't sent",
    );
    expect(s.client.reviewUnassigned()).toBe(false);
    expect(s.ui.stores.drafts.getState().drafts[id]?.text).toBe(
      "Keep the typed raft draft. Existing voice review. Review the launch note.",
    );
    expect(s.client.state.getState().active).toBe(false);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    expect(s.socket.frames("chat_message")).toHaveLength(0);
    expect(s.socket.frames("tool_denial")).toHaveLength(0);
    expect(s.socket.frames("conversation_playback")).toHaveLength(0);
  });

test("unknown work stays with its chat through review, a new voice entry and return", async (ctx) => {
  const s = await scene(ctx);
  await s.start();
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "Review the mast note.",
    timing: { kind: "unavailable" },
  });
  s.event({ kind: "unassigned_delegation", handle: "mast-unassociated", offsetMs: 500 });
  expect(s.client.reviewUnassigned()).toBe(true);
  await expect
    .poll(() => s.host.querySelector('[aria-label="Voice review controls"]')?.textContent)
    .toContain("Voice requested agent work without an input association.");
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-harbour"));
  expect(
    s.host.querySelector('[aria-label="Voice review controls"]'),
    "UNKNOWN_WORK_NOTICE_MUST_NOT_MIGRATE_TO_UNRELATED_CHAT",
  ).toBeNull();
  expect(s.client.state.getState().unassignedWork).toBe(0);
  s.opened(2);
  s.client.enter();
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  expect(
    s.host.querySelector('[aria-label="Voice review controls"]'),
    "NEW_VOICE_ENTRY_DOES_NOT_INHERIT_UNKNOWN_WORK",
  ).toBeNull();
  s.client.leave();
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  expect(s.client.state.getState().unassignedWork, "ORIGINAL_CHAT_RETAINS_ITS_UNKNOWN_WORK").toBe(
    1,
  );
  await expect
    .poll(() => s.host.querySelector('[aria-label="Voice review controls"]')?.textContent)
    .toContain("Voice requested agent work without an input association.");
  expect(s.client.reviewUnassigned()).toBe(false);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

test("unknown work follows provisional dialogue ownership and its adopted session", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  s.client.enter();
  s.opened(1, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-watch-owner" });
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "Review the watch note.",
    timing: { kind: "unavailable" },
  });
  s.event({ kind: "unassigned_delegation", handle: "watch-unassociated", offsetMs: 500 });
  expect(s.client.reviewUnassigned()).toBe(true);
  const key = "dialogue:odysseus-watch-owner";
  expect(s.ui.stores.chat.getState().activeSessionId).toBe(key);
  expect(s.client.state.getState().unassignedWork, "UNKNOWN_WORK_FOLLOWS_RETAINED_OWNER").toBe(1);
  const page = {
    type: "dialogue_history" as const,
    ownerId: "odysseus-watch-owner",
    generation: 1,
    through: 0,
    records: [],
    coverage: "complete" as const,
  };
  s.deliver(page);
  s.deliver({ ...page, sessionId: "odysseus-watch-session" });
  expect(s.ui.stores.chat.getState().activeSessionId).toBe("odysseus-watch-session");
  expect(s.client.state.getState().unassignedWork, "UNKNOWN_WORK_FOLLOWS_DIALOGUE_ADOPTION").toBe(
    1,
  );
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-harbour"));
  expect(
    s.client.state.getState().unassignedWork,
    "ADOPTED_NOTICE_CANNOT_APPEAR_IN_ANOTHER_CHAT",
  ).toBe(0);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-watch-session"));
  expect(s.client.state.getState().unassignedWork).toBe(1);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

test("unknown work follows a voice-first reviewed task into its session", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  await s.start();
  s.event({ kind: "unassigned_delegation", handle: "raft-unassociated", offsetMs: 500 });
  s.input("Find the raft note.");
  expect(s.client.commit(s.client.state.getState().token)).toBe(true);
  const commit = s.socket.frames("conversation_commit")[0]!;
  s.deliver({
    type: "session_info",
    sessionId: "odysseus-raft-session",
    requestId: String(commit.requestId),
    isNew: true,
    turnId: "raft-turn",
  });
  expect(s.client.state.getState().sessionId).toBe("odysseus-raft-session");
  await expect
    .poll(() => s.client.state.getState().unassignedWork, {
      message: "UNKNOWN_WORK_FOLLOWS_REVIEWED_SESSION_ADOPTION",
    })
    .toBe(1);
  s.client.leave();
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  expect(
    s.client.state.getState().unassignedWork,
    "REVIEWED_ADOPTION_DOES_NOT_MIGRATE_NOTICE",
  ).toBe(0);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-raft-session"));
  expect(s.client.state.getState().unassignedWork).toBe(1);
  expect(s.socket.frames("conversation_commit")).toHaveLength(1);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
});

test("unknown work follows an admitted contextual task from its provisional owner", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  s.client.enter();
  s.opened(1, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-signal-owner" });
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  s.event({ kind: "unassigned_delegation", handle: "signal-unassociated", offsetMs: 500 });
  s.client.leave();
  expect(s.ui.stores.chat.getState().activeSessionId).toBe("dialogue:odysseus-signal-owner");
  s.opened(
    2,
    { ...CAPS, contextualTasks: "supported" },
    { sessionId: undefined, historyOwnerId: "odysseus-signal-owner" },
  );
  s.client.enter();
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  s.deliver({
    type: "conversation_work",
    conversationId: PROFILE.conversationId,
    epoch: 2,
    provenance: "contextual",
    taskId: "signal-task",
    nativeHandle: "signal-native",
    requestId: "signal-request",
    turnId: "signal-turn",
    sessionId: "odysseus-signal-session",
    state: "running",
    delivery: "pending",
    recognized: "Find the departure signal.",
    submitted: "Find the departure signal.",
  });
  expect(s.ui.stores.chat.getState().activeSessionId).toBe("odysseus-signal-session");
  expect(s.client.state.getState().unassignedWork, "UNKNOWN_WORK_FOLLOWS_CONTEXTUAL_ADOPTION").toBe(
    1,
  );
  s.client.leave();
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  expect(s.client.state.getState().unassignedWork).toBe(0);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-signal-session"));
  expect(s.client.state.getState().unassignedWork).toBe(1);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
});

test("unknown work distinguishes fresh drafts and is cleared at the principal boundary", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  const drafts = s.ui.stores.drafts.getState(),
    original = drafts.idFor(null);
  drafts.edit(original, null, { text: "Keep the original mast draft." });
  await s.start();
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "Review the mast note.",
    timing: { kind: "unavailable" },
  });
  s.event({ kind: "unassigned_delegation", handle: "draft-unassociated", offsetMs: 500 });
  expect(s.client.reviewUnassigned()).toBe(true);
  expect(s.client.state.getState().unassignedWork).toBe(1);
  drafts.newChat();
  expect(
    s.client.state.getState().unassignedWork,
    "FRESH_DRAFT_DOES_NOT_INHERIT_UNKNOWN_WORK",
  ).toBe(0);
  drafts.openUnbound(original);
  expect(s.client.state.getState().unassignedWork, "ORIGINAL_DRAFT_RETAINS_UNKNOWN_WORK").toBe(1);
  s.deliver({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "penelope-principal",
    capabilities: { liveConversation: true, conversationPause: true },
  });
  expect(s.client.state.getState().unassignedWork).toBe(0);
  drafts.newChat();
  drafts.openUnbound(original);
  expect(
    s.client.state.getState().unassignedWork,
    "PRINCIPAL_BOUNDARY_DROPS_UNKNOWN_WORK_OWNERS",
  ).toBe(0);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

for (const limit of ["fragments", "characters"] as const)
  test(`mixed review bounds ${limit} independently of contextual discussion`, async (ctx) => {
    const s = await mixedReviewScene(ctx);
    const text =
      limit === "fragments" ? " mast" : " mast".repeat(CONVERSATION_LIMITS.maxFragmentChars / 5);
    const capacity =
      limit === "fragments"
        ? CONVERSATION_LIMITS.maxFragmentsPerUtterance
        : CONVERSATION_LIMITS.maxUtteranceChars / text.length;
    const count = capacity + 5;
    for (let sequence = 0; sequence < count; sequence++)
      s.event({
        kind: "unassigned_input_fragment",
        sequence,
        text,
        timing: { kind: "unavailable" },
      });
    expect(
      s.client.state.getState().unassigned.filter((f) => f.taskContext),
      "REVIEW_ROLLOVER_PRESERVES_CONTEXT",
    ).toEqual(s.context);
    const review = s.client.state.getState().unassigned.filter((f) => !f.taskContext);
    expect(review).toHaveLength(capacity);
    expect(review.map((f) => f.sequence)).toEqual(
      Array.from({ length: capacity }, (_, i) => i + 5),
    );
    expect(s.client.state.getState().micOn).toBe(true);
    expect(s.client.state.getState().notice).toContain(
      "Only recent recognition remains in the review buffer",
    );
    expect(s.client.reviewUnassigned()).toBe(true);
    expect(s.ui.stores.voice.getState().reviewText).toBe(text.repeat(capacity));
    expect(s.client.reviewUnassigned()).toBe(false);
    expect(s.socket.frames("chat_message")).toHaveLength(0);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  });

test("bounded unassigned review keeps capture continuous and transfers only the retained review", async (ctx) => {
  const s = await scene(ctx);
  await s.start();
  const count = CONVERSATION_LIMITS.maxFragmentsPerUtterance + 5;
  const text = (sequence: number) => ` note ${sequence}`;
  for (let sequence = 0; sequence < count; sequence++)
    s.event({
      kind: "unassigned_input_fragment",
      sequence,
      text: text(sequence),
      timing: { kind: "unavailable" },
    });
  expect(s.client.state.getState().micOn, "REVIEW_EVICTION_DOES_NOT_STOP_CAPTURE").toBe(true);
  expect(s.client.state.getState().notice).toContain(
    "Only recent recognition remains in the review buffer",
  );
  expect(s.client.state.getState().unassigned).toHaveLength(
    CONVERSATION_LIMITS.maxFragmentsPerUtterance,
  );
  expect(s.client.state.getState().recognition).toHaveLength(
    CONVERSATION_LIMITS.maxFragmentsPerUtterance + 1,
  );
  expect(s.client.state.getState().unassigned.map((f) => f.sequence)).toEqual(
    Array.from({ length: CONVERSATION_LIMITS.maxFragmentsPerUtterance }, (_, i) => i + 5),
  );
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  expect(s.client.reviewUnassigned()).toBe(true);
  expect(s.ui.stores.voice.getState().reviewText).toBe(
    Array.from({ length: CONVERSATION_LIMITS.maxFragmentsPerUtterance }, (_, i) =>
      text(i + 5),
    ).join(""),
  );
  expect(s.client.state.getState().micOn).toBe(false);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

test("volatile unsaved evidence has its own finite budget after review eviction", async (ctx) => {
  const s = await scene(ctx);
  await s.start();
  for (let sequence = 0; sequence < CONVERSATION_LIMITS.maxFragmentsPerUtterance + 5; sequence++)
    s.event({
      kind: "unassigned_input_fragment",
      sequence,
      text: " mast",
      timing: { kind: "unavailable" },
    });
  const start = CONVERSATION_LIMITS.maxFragmentsPerUtterance + 5;
  for (let i = 0; i <= CONVERSATION_LIMITS.maxPendingDialogueObservations; i++)
    s.deliver({
      type: "conversation_event",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      retention: "unsaved",
      event: {
        kind: "unassigned_input_fragment",
        sequence: start + i,
        text: " sail",
        timing: { kind: "unavailable" },
      },
    });
  expect(
    s.client.state.getState().recognition.filter((f) => f.unsaved),
    "UNSAVED_BUDGET_IS_SEPARATE_FROM_REVIEW",
  ).toHaveLength(CONVERSATION_LIMITS.maxPendingDialogueObservations);
  expect(s.client.state.getState().dialogueNotice, "FINITE_UNSAVED_OVERFLOW_IS_VISIBLE").toContain(
    "exceeded this device's temporary buffer",
  );
  expect(s.client.state.getState().micOn).toBe(false);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
});

test("late reviewed session identity preserves its original unknown-work notice", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  await s.start();
  s.event({ kind: "unassigned_delegation", handle: "mast-unassociated", offsetMs: 500 });
  s.input("Find the mast note.");
  expect(s.client.commit(s.client.state.getState().token)).toBe(true);
  const commit = s.socket.frames("conversation_commit")[0]!;
  s.client.leave();
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  expect(s.client.state.getState().unassignedWork).toBe(0);
  s.deliver({
    type: "session_info",
    sessionId: "odysseus-late-mast",
    requestId: String(commit.requestId),
    turnId: "mast-turn",
    isNew: true,
  });
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-late-mast"));
  expect(
    s.client.state.getState().unassignedWork,
    "LATE_REVIEWED_ADOPTION_PRESERVES_UNKNOWN_WORK",
  ).toBe(1);
  expect(s.socket.frames("conversation_commit")).toHaveLength(1);
});
test("late contextual session identity preserves its original unknown-work notice", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  s.client.enter();
  s.opened(1, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-late-owner" });
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  s.event({ kind: "unassigned_delegation", handle: "watch-unassociated", offsetMs: 500 });
  s.client.leave();
  s.opened(
    2,
    { ...CAPS, contextualTasks: "supported" },
    { sessionId: undefined, historyOwnerId: "odysseus-late-owner" },
  );
  s.client.enter();
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  s.deliver({
    type: "conversation_work",
    conversationId: PROFILE.conversationId,
    epoch: 2,
    provenance: "contextual",
    taskId: "late-task",
    nativeHandle: "late-native",
    requestId: "late-request",
    turnId: "late-turn",
    state: "running",
    delivery: "pending",
    recognized: "Find the watch note.",
    submitted: "Find the watch note.",
  });
  s.client.leave();
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  expect(s.client.state.getState().unassignedWork).toBe(0);
  s.deliver({
    type: "session_info",
    sessionId: "odysseus-late-watch",
    requestId: "late-request",
    turnId: "late-turn",
    isNew: true,
  });
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-late-watch"));
  expect(
    s.client.state.getState().unassignedWork,
    "LATE_CONTEXTUAL_ADOPTION_PRESERVES_UNKNOWN_WORK",
  ).toBe(1);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

for (const navigate of [false, true])
  test(`ordinary composer send preserves fresh-draft unknown work, away=${navigate}`, async (ctx) => {
    const s = await scene(ctx);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
    const d = s.ui.stores.drafts.getState(),
      origin = d.idFor(null);
    d.edit(origin, null, { text: "Keep the mast note." });
    await s.start();
    s.event({
      kind: "unassigned_input_fragment",
      sequence: 0,
      text: "Find the departure note.",
      timing: { kind: "unavailable" },
    });
    s.event({ kind: "unassigned_delegation", handle: "odysseus-unbound", offsetMs: 1 });
    expect(s.client.reviewUnassigned()).toBe(true);
    expect(s.client.state.getState().unassignedWork).toBe(1);
    await expect.poll(() => s.button("Send")).not.toBeUndefined();
    await userEvent.click(s.button("Send"));
    const sent = s.socket.frames("chat_message");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.source).toBe("voice-dictate");
    if (navigate) flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
    s.deliver({
      type: "session_info",
      sessionId: "odysseus-manual-mast",
      requestId: String(sent[0]!.requestId),
      draftId: String(sent[0]!.draftId),
      turnId: "odysseus-manual-turn",
      isNew: true,
    });
    if (navigate) expect(s.ui.stores.chat.getState().activeSessionId).toBe(SESSION);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-manual-mast"));
    expect
      .soft(s.client.state.getState().unassignedWork, "COMPOSER_ADOPTION_PRESERVES_UNKNOWN_WORK")
      .toBe(1);
    expect(s.socket.frames("chat_message")).toHaveLength(1);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  });

test("navigating retained device draft versions cannot change unknown-work ownership", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  const d = s.ui.stores.drafts.getState(),
    origin = d.idFor(null);
  d.edit(origin, null, { text: "Odysseus local mast draft." });
  await s.start();
  s.event({ kind: "unassigned_delegation", handle: "odysseus-device-branch", offsetMs: 1 });
  s.client.leave();
  const local = s.ui.stores.drafts.getState().drafts[origin]!;
  const incoming = {
    draftId: origin,
    sessionId: null,
    text: "Penelope other mast revision.",
    attachments: [],
    editedAt: local.editedAt + 1,
    host: null,
  };
  d.keepDeviceBranch(origin, "odysseus-local-branch", incoming, null);
  expect(s.ui.stores.drafts.getState().fresh).toBe("odysseus-local-branch");
  expect(d.resolveId(origin)).toBe("odysseus-local-branch");
  expect(s.client.state.getState().unassignedWork, "BRANCH_RETAINS_ORIGINAL_NOTICE").toBe(1);
  d.openUnbound(origin);
  expect(s.ui.stores.drafts.getState().fresh).toBe(origin);
  expect
    .soft(s.client.state.getState().unassignedWork, "OTHER_DEVICE_VERSION_CANNOT_INHERIT_NOTICE")
    .toBe(0);
  d.openUnbound("odysseus-local-branch");
  expect
    .soft(
      s.client.state.getState().unassignedWork,
      "ORIGINAL_BRANCH_RETAINS_NOTICE_AFTER_NAVIGATION",
    )
    .toBe(1);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

const canonicalPage = {
  ownerId: "odysseus-canonical-owner",
  sessionId: "odysseus-native-session",
  generation: 1,
  through: 0,
  records: [],
  coverage: "partial" as const,
};

for (const route of [
  "provisional-same-owner",
  "provisional-canonical-owner",
  "native-same-owner",
] as const)
  test(`correlated history adoption retains unknown work via ${route}`, async (ctx) => {
    const s = await scene(ctx);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
    s.client.enter();
    s.opened(1, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-provisional-owner" });
    s.client.start();
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    s.event({ kind: "unassigned_delegation", handle: "odysseus-history-notice", offsetMs: 1 });
    s.client.leave();
    const provisional = "dialogue:odysseus-provisional-owner";
    expect(s.ui.stores.chat.getState().activeSessionId).toBe(provisional);
    expect(s.client.state.getState().unassignedWork).toBe(1);
    const originalPage = {
      type: "dialogue_history" as const,
      ownerId: "odysseus-provisional-owner",
      generation: 1,
      through: 0,
      records: [],
      coverage: "complete" as const,
    };
    s.deliver(originalPage);
    const key = route === "native-same-owner" ? canonicalPage.sessionId! : provisional;
    s.client.loadDialogue(key);
    let read = s.socket
      .frames("dialogue_read")
      .findLast(
        (frame) =>
          (frame.ownerId === "odysseus-provisional-owner" && key === provisional) ||
          frame.sessionId === key,
      )!;
    expect(read, "READ_WAS_ACTUALLY_REQUESTED").toBeDefined();
    const reply =
      route === "provisional-canonical-owner"
        ? canonicalPage
        : { ...originalPage, sessionId: canonicalPage.sessionId };
    if (route === "native-same-owner") {
      s.deliver({
        ...reply,
        type: "dialogue_history",
        sessionId: "odysseus-unrelated-history",
        requestId: String(read.requestId),
      });
      expect(
        s.ui.stores.chat.getState().activeSessionId,
        "NATIVE_READ_CANNOT_RETARGET_SELECTION",
      ).toBe(provisional);
      expect(s.client.state.getState().unassignedWork, "NATIVE_READ_CANNOT_RETARGET_NOTICE").toBe(
        1,
      );
      s.client.loadDialogue(key);
      read = s.socket.frames("dialogue_read").findLast((frame) => frame.sessionId === key)!;
    }
    s.deliver({ ...reply, type: "dialogue_history", requestId: String(read.requestId) });
    expect(s.ui.stores.chat.getState().activeSessionId).toBe(canonicalPage.sessionId);
    expect(s.client.state.getState().dialogue[canonicalPage.sessionId!]?.ownerId).toBe(
      reply.ownerId,
    );
    expect
      .soft(
        s.client.state.getState().unassignedWork,
        `CORRELATED_HISTORY_ADOPTION_PRESERVES_NOTICE:${route}`,
      )
      .toBe(1);
    expect(s.socket.frames("chat_message")).toHaveLength(0);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  });

for (const navigate of [false, true])
  test(`stale and unknown history replies cannot retarget the retained notice, away=${navigate}`, async (ctx) => {
    const s = await scene(ctx);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
    s.client.enter();
    s.opened(1, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-provisional-owner" });
    s.client.start();
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    s.event({ kind: "unassigned_delegation", handle: "odysseus-stale-notice", offsetMs: 1 });
    s.client.leave();
    const key = "dialogue:odysseus-provisional-owner";
    const page = {
      type: "dialogue_history" as const,
      ownerId: "odysseus-provisional-owner",
      generation: 2,
      through: 0,
      records: [],
      coverage: "complete" as const,
    };
    s.deliver(page);
    if (navigate) flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
    s.deliver({ ...page, sessionId: "odysseus-stale-session", requestId: "odysseus-unknown-read" });
    s.deliver({ ...page, sessionId: "odysseus-stale-session", generation: 1 });
    expect(
      s.ui.stores.chat.getState().activeSessionId,
      "STALE_HISTORY_CANNOT_CHANGE_SELECTION",
    ).toBe(navigate ? SESSION : key);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-stale-session"));
    expect(s.client.state.getState().unassignedWork).toBe(0);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(key));
    expect(s.client.state.getState().unassignedWork).toBe(1);
  });

test("pending composer acceptance follows the retained local draft after opening its other version", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  const drafts = s.ui.stores.drafts.getState(),
    origin = drafts.idFor(null);
  drafts.edit(origin, null, { text: "Keep the local mast note." });
  await s.start();
  s.event({ kind: "unassigned_delegation", handle: "odysseus-pending-branch", offsetMs: 1 });
  s.client.leave();
  await expect.poll(() => s.button("Send")).not.toBeUndefined();
  await userEvent.click(s.button("Send"));
  const sent = s.socket.frames("chat_message").at(-1)!;
  const local = s.ui.stores.drafts.getState().drafts[origin]!;
  drafts.keepDeviceBranch(
    origin,
    "odysseus-pending-local",
    {
      draftId: origin,
      sessionId: null,
      text: "Penelope's other revision.",
      attachments: [],
      editedAt: local.editedAt + 1,
      host: null,
    },
    null,
  );
  drafts.openUnbound(origin);
  expect(s.client.state.getState().unassignedWork, "OTHER_VERSION_HAS_NO_PENDING_NOTICE").toBe(0);
  s.deliver({
    type: "session_info",
    sessionId: "odysseus-pending-native",
    requestId: String(sent.requestId),
    draftId: String(sent.draftId),
    isNew: true,
  });
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-pending-native"));
  expect(s.client.state.getState().unassignedWork, "ACCEPTED_SEND_USES_STABLE_LOCAL_ORIGIN").toBe(
    1,
  );
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  drafts.openUnbound(origin);
  expect(s.client.state.getState().unassignedWork).toBe(0);
  expect(s.socket.frames("chat_message")).toHaveLength(1);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
});

for (const from of ["fresh", "provisional"] as const)
  for (const history of ["same-owner", "canonical-owner", "unavailable"] as const)
    test(`late reviewed acceptance after durable Leave preserves notice, ${from}, ${history}`, async (ctx) => {
      const s = await scene(ctx);
      flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
      s.client.enter();
      s.opened(1, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-late-provisional" });
      s.client.start();
      await expect.poll(() => s.client.state.getState().micOn).toBe(true);
      await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(0);
      s.event({ kind: "unassigned_delegation", handle: "odysseus-late-unbound", offsetMs: 1 });
      if (from === "provisional") {
        s.client.leave();
        const beforeAudio = s.socket.frames("conversation_audio").length;
        s.opened(2, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-late-provisional" });
        s.client.enter();
        s.client.start();
        await expect.poll(() => s.client.state.getState().micOn).toBe(true);
        await expect
          .poll(() => s.socket.frames("conversation_audio").length)
          .toBeGreaterThan(beforeAudio);
      }
      s.input("Find the mast note.");
      expect(s.client.commit(s.client.state.getState().token)).toBe(true);
      const commit = s.socket.frames("conversation_commit").at(-1)!;
      s.client.leave();
      const source = "dialogue:odysseus-late-provisional",
        target = "odysseus-late-native";
      expect(s.ui.stores.chat.getState().activeSessionId).toBe(source);
      expect(s.client.state.getState().unassignedWork).toBe(1);
      s.deliver({
        type: "dialogue_history",
        ownerId: "odysseus-late-provisional",
        generation: 1,
        through: 0,
        records: [],
        coverage: "complete",
      });
      flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
      s.deliver({
        type: "session_info",
        sessionId: target,
        requestId: String(commit.requestId),
        turnId: "odysseus-late-turn",
        isNew: true,
      });
      expect(s.ui.stores.chat.getState().activeSessionId).toBe(SESSION);
      const read = s.socket.frames("dialogue_read").findLast((f) => f.sessionId === target)!;
      expect(read).toBeDefined();
      if (history === "unavailable")
        s.deliver({
          type: "error",
          code: "DIALOGUE_UNAVAILABLE",
          requestId: String(read.requestId),
          sessionId: target,
          message: "Fixture history temporarily unavailable.",
        });
      else
        s.deliver({
          type: "dialogue_history",
          requestId: String(read.requestId),
          sessionId: target,
          ownerId:
            history === "same-owner" ? "odysseus-late-provisional" : "odysseus-canonical-owner",
          generation: 1,
          through: 0,
          records: [],
          coverage: "partial",
        });
      flushSync(() => s.ui.stores.chat.getState().setActiveSession(target));
      expect
        .soft(s.client.state.getState().unassignedWork, `LATE_REVIEWED_DURABLE_ADOPTION:${history}`)
        .toBe(1);
      flushSync(() => s.ui.stores.chat.getState().setActiveSession(source));
      expect
        .soft(
          s.client.state.getState().unassignedWork,
          `RETIRED_PROVISIONAL_NOTICE_MOVED:${history}`,
        )
        .toBe(0);
      expect(s.socket.frames("conversation_commit")).toHaveLength(1);
      expect(s.socket.frames("chat_message")).toHaveLength(0);
    });

for (const acceptance of ["session_info", "queued", "queue_report", "refusal"] as const)
  test(`ordinary provisional composer ${acceptance} follows exact acceptance`, async (ctx) => {
    const s = await scene(ctx);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
    s.client.enter();
    s.opened(1, CAPS, { sessionId: undefined, historyOwnerId: "odysseus-composer-provisional" });
    s.client.start();
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    s.event({ kind: "unassigned_delegation", handle: "odysseus-composer-work", offsetMs: 1 });
    s.client.leave();
    const source = "dialogue:odysseus-composer-provisional",
      target = "odysseus-composer-native";
    // Complete the real owner read before using its ordinary composer.
    s.client.loadDialogue(source);
    const read = s.socket
      .frames("dialogue_read")
      .findLast((f) => f.ownerId === "odysseus-composer-provisional")!;
    expect(read).toBeDefined();
    s.deliver({
      type: "dialogue_history",
      requestId: String(read.requestId),
      ownerId: "odysseus-composer-provisional",
      generation: 1,
      through: 0,
      records: [],
      coverage: "complete",
    });
    const d = s.ui.stores.drafts.getState();
    d.edit(d.idFor(source), source, { text: "Find the mast decision." });
    await expect.poll(() => s.button("Send")?.hasAttribute("disabled")).toBe(false);
    await userEvent.click(s.button("Send"));
    const sent = s.socket.frames("chat_message").at(-1)!;
    expect(sent).toBeDefined();
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
    s.deliver({
      type: "session_info",
      sessionId: "odysseus-foreign",
      requestId: "odysseus-foreign-request",
      isNew: false,
    });
    flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-foreign"));
    expect(s.client.state.getState().unassignedWork).toBe(0);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
    if (acceptance === "session_info")
      s.deliver({
        type: "session_info",
        sessionId: target,
        requestId: String(sent.requestId),
        isNew: true,
      });
    else if (acceptance === "queued")
      s.deliver({
        type: "status",
        sessionId: target,
        requestId: String(sent.requestId),
        status: "queued",
      });
    else if (acceptance === "queue_report")
      s.deliver({
        type: "session_queue",
        sessionId: target,
        followUps: [
          {
            id: "odysseus-queued-entry",
            requestId: String(sent.requestId),
            text: "Find the mast decision.",
            source: "typed",
            queuedAt: 1,
          },
        ],
      });
    else
      s.deliver({
        type: "error",
        sessionId: source,
        requestId: String(sent.requestId),
        code: "CHAT_REFUSED",
        message: "Fixture refusal.",
      });
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(target));
    expect(s.client.state.getState().unassignedWork).toBe(acceptance === "refusal" ? 0 : 1);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(source));
    expect(s.client.state.getState().unassignedWork).toBe(acceptance === "refusal" ? 1 : 0);
    expect(s.socket.frames("chat_message")).toHaveLength(1);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  });

for (const rotate of [false, true])
  test(`composer consumption preserves origin before retirement, rotate=${rotate}`, async (ctx) => {
    const s = await scene(ctx);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
    const d = s.ui.stores.drafts.getState(),
      origin = d.idFor(null);
    d.edit(origin, null, { text: "Find the mast decision." });
    d.setSupport(true);
    const before = s.ui.stores.drafts.getState().drafts[origin]!;
    d.saved(
      origin,
      { revision: 1, edit: before.edit, sessionId: null, attachmentIds: [], updatedAt: 1 },
      new Map(),
    );
    await s.start();
    s.event({ kind: "unassigned_delegation", handle: "odysseus-consume", offsetMs: 1 });
    s.client.leave();
    d.setSupport(true);
    await expect.poll(() => s.button("Send")?.hasAttribute("disabled")).toBe(false);
    await userEvent.click(s.button("Send"));
    const sent = s.socket.frames("chat_message").at(-1)!;
    expect(sent.draftRef).toBeDefined();
    if (rotate) d.edit(origin, null, { text: "Keep the next watch note." });
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
    s.deliver({
      type: "session_info",
      sessionId: "odysseus-consumed",
      requestId: String(sent.requestId),
      draftId: String(sent.draftId),
      isNew: true,
    });
    expect(s.ui.stores.drafts.getState().drafts[origin]).toBeUndefined();
    flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-consumed"));
    expect(s.client.state.getState().unassignedWork).toBe(1);
    s.deliver({
      type: "session_info",
      sessionId: "odysseus-duplicate-foreign",
      requestId: String(sent.requestId),
      isNew: true,
    });
    flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-duplicate-foreign"));
    expect(s.client.state.getState().unassignedWork).toBe(0);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-consumed"));
    expect(s.client.state.getState().unassignedWork).toBe(1);
    expect(s.socket.frames("chat_message")).toHaveLength(1);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  });

for (const [knownTurn, reenter] of [
  [true, false],
  [false, false],
  [true, true],
] as const)
  test(`contextual task identity arriving after Leave preserves known queued ownership, turn known=${knownTurn}, reenter=${reenter}`, async (ctx) => {
    const s = await scene(ctx);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
    await s.start();
    s.event({ kind: "unassigned_delegation", handle: "odysseus-queued-notice", offsetMs: 1 });
    s.opened(2, { ...CAPS, contextualTasks: "supported" }, { sessionId: undefined });
    s.client.start();
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    const task = {
      type: "conversation_work" as const,
      conversationId: PROFILE.conversationId,
      epoch: 2,
      provenance: "contextual" as const,
      taskId: "odysseus-late-task",
      nativeHandle: "odysseus-late-handle",
      requestId: "odysseus-late-request",
      delivery: "pending" as const,
      recognized: "Find the mast note.",
      submitted: "Find the mast note.",
    };
    s.deliver({
      ...task,
      ...(knownTurn
        ? { state: "running" as const, turnId: "odysseus-late-turn" }
        : { state: "queued" as const }),
    });
    expect(s.client.state.getState().work[task.requestId]?.taskId).toBe(task.taskId);
    expect(s.client.state.getState().unassignedWork).toBe(1);
    s.client.leave();
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
    if (reenter) {
      s.client.enter();
      expect(s.client.state.getState().active).toBe(true);
    }
    // The server sent these in order; they arrive after the client pressed Leave.
    s.deliver({ ...task, state: "running", turnId: "odysseus-late-turn" });
    s.deliver({
      type: "session_info",
      sessionId: "odysseus-context-native",
      requestId: task.requestId,
      turnId: "odysseus-late-turn",
      isNew: true,
    });
    expect(s.ui.stores.chat.getState().activeSessionId).toBe(SESSION);
    flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-context-native"));
    expect
      .soft(
        s.client.state.getState().unassignedWork,
        "LATE_RUNNING_RECEIPT_BINDS_ALREADY_KNOWN_TASK",
      )
      .toBe(1);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    expect(s.socket.frames("chat_message")).toHaveLength(0);
  });

// Known host work outlives the voice entry, but never introduces new inactive
// identities or lets an evicted, foreign, replayed or prior-principal frame bind.
test("late contextual correlation is bounded, exact and cleared with its principal", async (ctx) => {
  const s = await scene(ctx);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(null));
  await s.start();
  s.event({ kind: "unassigned_delegation", handle: "odysseus-bounded-notice", offsetMs: 1 });
  s.opened(2, { ...CAPS, contextualTasks: "supported" }, { sessionId: undefined });
  s.client.start();
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  const task = (i: number) => ({
    type: "conversation_work" as const,
    conversationId: PROFILE.conversationId,
    epoch: 2,
    provenance: "contextual" as const,
    taskId: `odysseus-task-${i}`,
    nativeHandle: `odysseus-handle-${i}`,
    requestId: `odysseus-request-${i}`,
    delivery: "pending" as const,
    recognized: "Find the mast note.",
    submitted: "Find the mast note.",
  });
  for (let i = 0; i < 130; i++) s.deliver({ ...task(i), state: "queued" });
  s.client.leave();
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  const identity = (requestId: string, turnId: string, sessionId: string) =>
    s.deliver({ type: "session_info", requestId, turnId, sessionId, isNew: true });
  for (const i of [0, 1, 130]) {
    s.deliver({ ...task(i), state: "running", turnId: `odysseus-turn-${i}` });
    identity(task(i).requestId, `odysseus-turn-${i}`, "odysseus-unproven-native");
  }
  const retained = task(2); // Exactly the oldest of the 128 retained identities.
  for (const changed of [
    { conversationId: "odysseus-foreign-conversation" },
    { epoch: 1 },
    { taskId: "odysseus-foreign-task" },
    { nativeHandle: "odysseus-foreign-handle" },
  ]) {
    s.deliver({ ...retained, ...changed, state: "running", turnId: "odysseus-foreign-turn" });
    identity(retained.requestId, "odysseus-foreign-turn", "odysseus-unproven-native");
  }
  expect(s.ui.stores.chat.getState().activeSessionId).toBe(SESSION);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-unproven-native"));
  expect(
    s.client.state.getState().unassignedWork,
    "UNKNOWN_EVICTED_AND_FOREIGN_WORK_CANNOT_BIND",
  ).toBe(0);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  s.deliver({ ...retained, state: "running", turnId: "odysseus-retained-turn" });
  s.deliver({ ...retained, state: "running", turnId: "odysseus-foreign-turn" });
  identity(retained.requestId, "odysseus-foreign-turn", "odysseus-unproven-native");
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-unproven-native"));
  expect(s.client.state.getState().unassignedWork, "KNOWN_TURN_CANNOT_BE_REPLACED").toBe(0);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession(SESSION));
  identity(retained.requestId, "odysseus-retained-turn", "odysseus-bounded-native");
  expect(s.ui.stores.chat.getState().activeSessionId).toBe(SESSION);
  expect(s.client.state.getState().micOn).toBe(false);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-bounded-native"));
  expect(
    s.client.state.getState().unassignedWork,
    "OLDEST_RETAINED_CONTEXTUAL_IDENTITY_STILL_BINDS",
  ).toBe(1);
  identity(retained.requestId, "odysseus-retained-turn", "odysseus-replayed-native");
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-replayed-native"));
  expect(s.client.state.getState().unassignedWork, "BOUND_CONTEXTUAL_NOTICE_CANNOT_RETARGET").toBe(
    0,
  );
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("odysseus-bounded-native"));
  await s.ui.authLock.expire("signed out", true);
  s.client.receive({ ...retained, state: "running", turnId: "odysseus-retained-turn" });
  s.client.frame({
    type: "session_info",
    sessionId: "odysseus-bounded-native",
    requestId: retained.requestId,
    turnId: "odysseus-retained-turn",
    isNew: true,
  } as ConsumerServerMessage & { turnId: string });
  expect(
    s.client.state.getState().unassignedWork,
    "LATE_CONTEXTUAL_IDENTITY_CANNOT_SURVIVE_AUTH_CLEAR",
  ).toBe(0);
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
});

/* ── The tall voice field (#3699): each live state from the client's own evidence ── */
