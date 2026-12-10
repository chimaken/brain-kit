/// <reference types="@vitest/browser-playwright" />
import { expect, test } from "vitest";
import { userEvent, page } from "vitest/browser";
import { flushSync } from "react-dom";
import { type ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { hidePage } from "./offline/fake-microphone.js";
import {
  SESSION,
  PROFILE,
  installConsumerStyles,
  scene,
  controlledMicrophone,
  outputPcm,
  field,
} from "./conversation-scene.js";

// Fresh entry, reconnect, close and dialogue diagnostics and output recovery in the
// live conversation, split from conversation.offline.tsx (#5266).

installConsumerStyles();

for (const terminal of ["leave", "provider_error", "backpressure"] as const)
  test(`fresh voice entry after ${terminal} requires Start and opens exactly one new microphone`, async (ctx) => {
    const mic = controlledMicrophone(ctx, true);
    const s = await scene(ctx);
    await s.start();
    const oldRequest = String(s.socket.frames("conversation_start")[0]?.requestId);
    const oldStream = mic.streams[0]!;
    if (terminal !== "leave") {
      s.deliver({
        type: "conversation_closed",
        conversationId: PROFILE.conversationId,
        epoch: 1,
        requestId: oldRequest,
        reason: terminal,
      });
      expect(s.client.state.getState().active).toBe(true);
      expect(s.client.state.getState().micOn).toBe(false);
      expect(oldStream.getTracks().every((track) => track.readyState === "ended")).toBe(true);
    }
    // A closed epoch that withdrew capture is L9, whose Close leaves like End.
    await expect.poll(() => s.button(terminal === "leave" ? "End" : "Close")).toBeDefined();
    await userEvent.click(s.button(terminal === "leave" ? "End" : "Close"));
    expect(s.client.state.getState().active).toBe(false);
    expect(oldStream.getTracks().every((track) => track.readyState === "ended")).toBe(true);
    // Re-enter the same service in the same root. A fresh conversation has its
    // own identity even when its epoch counter starts at one again.
    flushSync(() => s.client.enter());
    expect(s.socket.frames("conversation_start")).toHaveLength(1);
    expect(s.client.state.getState().disclosureOpen).toBe(true);
    expect(mic.opens()).toBe(1);
    await userEvent.click(s.button("Start"));
    const request = s.socket.frames("conversation_start").at(-1)!;
    expect(request.requestId).not.toBe(oldRequest);
    const conversationId = "ithaca-fresh-voice";
    s.deliver({ ...PROFILE, conversationId, requestId: String(request.requestId) });
    s.deliver({
      type: "conversation_event",
      conversationId,
      epoch: 1,
      event: {
        kind: "ready",
        input: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
        output: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
      },
    });
    expect(s.client.state.getState().disclosureOpen).toBe(false);
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    expect(mic.opens()).toBe(2);
    expect(
      mic.streams.filter((stream) =>
        stream.getTracks().some((track) => track.readyState === "live"),
      ),
    ).toHaveLength(1);
    // Delayed frames from the previous conversation cannot close the fresh one.
    s.deliver({
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      requestId: oldRequest,
      reason: "provider_error",
    });
    expect(s.client.state.getState().active).toBe(true);
    expect(s.client.state.getState().micOn).toBe(true);
    expect(s.client.state.getState().profile?.conversationId).toBe(conversationId);
    expect(s.ui.stores.voice.getState().mode).toBe("conversation");
  });

test("root refresh: dispose releases physical capture and a fresh root requires Start", async (ctx) => {
  const mic = controlledMicrophone(ctx, true);
  const old = await scene(ctx);
  await old.start();
  old.dispose();
  expect(old.client.state.getState().active).toBe(false);
  expect(mic.streams[0]!.getTracks().every((track) => track.readyState === "ended")).toBe(true);
  const fresh = await scene(ctx);
  await fresh.enter();
  expect(fresh.client.state.getState().disclosureOpen).toBe(true);
  expect(fresh.client.state.getState().micOn).toBe(false);
  expect(mic.opens()).toBe(1);
  old.client.enter();
  old.client.resume();
  old.client.receive({
    ...PROFILE,
    epoch: 2,
    requestId: String(old.socket.frames("conversation_start")[0]?.requestId),
  });
  expect(mic.opens()).toBe(1);
  await userEvent.click(fresh.button("Start"));
  await expect.poll(() => fresh.client.state.getState().micOn).toBe(true);
  expect(mic.opens()).toBe(2);
  expect(
    mic.streams.filter((stream) => stream.getTracks().some((track) => track.readyState === "live")),
  ).toHaveLength(1);
});

test("reconnect: one live physical microphone recovers automatically after readiness", async (ctx) => {
  const mic = controlledMicrophone(ctx, true);
  const s = await scene(ctx);
  await s.start();
  s.network.drop({ announce: true });
  await expect.poll(() => s.client.state.getState().micOn).toBe(false);
  expect(mic.streams[0]!.getTracks().every((track) => track.readyState === "ended")).toBe(true);
  s.network.recover();
  s.ui.connection.reconnectNow();
  await expect
    .poll(
      () =>
        s.network.socket() !== s.socket &&
        s.ui.stores.connection.getState().wsStatus === "connected",
    )
    .toBe(true);
  const replacement = s.network.socket()!;
  await expect.poll(() => replacement.frames("conversation_start").length).toBe(1);
  replacement.deliver({
    ...PROFILE,
    epoch: 2,
    requestId: replacement.frames("conversation_start")[0]?.requestId,
  });
  replacement.deliver({
    type: "conversation_event",
    conversationId: PROFILE.conversationId,
    epoch: 2,
    event: {
      kind: "ready",
      input: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
      output: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
    },
  });
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  expect(mic.opens()).toBe(2);
  expect(
    mic.streams.filter((stream) => stream.getTracks().some((track) => track.readyState === "live")),
  ).toHaveLength(1);
});

// These are local labels for the existing wire reason classes. Free-form
// remote message text is deliberately never a retained client diagnostic.
const CLOSE_DIAGNOSTICS = {
  stopped: "The voice session stopped.",
  replaced: "The voice session was replaced.",
  disconnected: "The voice connection was lost.",
  provider_closed: "The voice service closed the connection.",
  provider_error: "The voice service failed.",
  backpressure: "The voice session reached a transport limit.",
  correlation: "The voice service could not match the conversation input.",
  refused: "The voice session was refused.",
} as const;
const REMOTE_CLOSE_TEXT =
  "fixture-private-marker: transcript, audio, credential must not be retained";

for (const reason of Object.keys(CLOSE_DIAGNOSTICS) as (keyof typeof CLOSE_DIAGNOSTICS)[])
  test(`close diagnostic: failed opening retains only fixed ${reason} class`, async (ctx) => {
    const mic = controlledMicrophone(ctx, true);
    const s = await scene(ctx);
    s.client.enter();
    s.client.start();
    const requestId = String(s.socket.frames("conversation_start").at(-1)!.requestId);
    s.deliver({
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      requestId,
      reason,
      message: REMOTE_CLOSE_TEXT,
    });
    expect(
      JSON.stringify(s.client.state.getState()),
      "REMOTE_CLOSE_TEXT_NOT_RETAINED",
    ).not.toContain(REMOTE_CLOSE_TEXT);
    expect(s.client.state.getState().notice, "OPENING_CLOSE_FIXED_DIAGNOSTIC").toContain(
      CLOSE_DIAGNOSTICS[reason],
    );
    expect(s.client.state.getState().connection).toBe("Speech lost");
    expect(s.client.state.getState().micOn).toBe(false);
    expect(mic.opens()).toBe(0);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    // A later generic loss cannot erase the reason, or request a microphone.
    s.network.drop({ announce: true });
    await expect.poll(() => s.ui.stores.connection.getState().wsStatus).not.toBe("connected");
    expect(s.client.state.getState().notice, "OPENING_CLOSE_SURVIVES_PAUSE").toContain(
      CLOSE_DIAGNOSTICS[reason],
    );
  });

for (const reason of (Object.keys(CLOSE_DIAGNOSTICS) as (keyof typeof CLOSE_DIAGNOSTICS)[]).filter(
  (reason) => !["stopped", "disconnected", "provider_closed"].includes(reason),
))
  test(`close diagnostic: active ${reason} survives pause with review intact`, async (ctx) => {
    const mic = controlledMicrophone(ctx, true);
    const s = await scene(ctx);
    await s.start();
    s.input("Ask Nestor about the ships");
    s.deliver({
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      reason,
      message: REMOTE_CLOSE_TEXT,
    });
    expect(
      JSON.stringify(s.client.state.getState()),
      "REMOTE_CLOSE_TEXT_NOT_RETAINED",
    ).not.toContain(REMOTE_CLOSE_TEXT);
    expect(s.client.state.getState().notice, "ACTIVE_CLOSE_FIXED_DIAGNOSTIC").toContain(
      CLOSE_DIAGNOSTICS[reason],
    );
    expect(mic.streams[0]!.getTracks().every((track) => track.readyState === "ended")).toBe(true);
    expect(s.client.state.getState().micOn).toBe(false);
    expect(s.client.state.getState().text).toBe("Ask Nestor about the ships");
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    await expect
      .poll(() => s.host.textContent, { timeout: 2000 })
      .toContain(CLOSE_DIAGNOSTICS[reason]);
    // Visibility loss uses the actual generic pause path. Register restoration
    // before assertions, so a failing/timeout assertion cannot leave globals changed.
    const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, "hidden");
    let restored = false;
    const hidden = {
      restore() {
        if (restored) return;
        restored = true;
        if (visibility) Object.defineProperty(document, "visibilityState", visibility);
        else Reflect.deleteProperty(document, "visibilityState");
        if (hiddenDescriptor) Object.defineProperty(document, "hidden", hiddenDescriptor);
        else Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      },
    };
    ctx.onTestFinished(() => hidden.restore());
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    const endpointsBeforeHide = s.socket.frames("conversation_endpoint").length;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(
      s.socket.frames("conversation_endpoint"),
      "hiding a failed epoch never sends a stale endpoint",
    ).toHaveLength(endpointsBeforeHide);
    expect(s.client.state.getState().notice, "ACTIVE_CLOSE_SURVIVES_PAUSE").toContain(
      CLOSE_DIAGNOSTICS[reason],
    );
    expect(mic.opens()).toBe(1);
    hidden.restore();
    s.client.resume();
    expect(s.client.state.getState().notice, "NEW_START_CLEARS_CLOSE_DIAGNOSTIC").not.toContain(
      CLOSE_DIAGNOSTICS[reason],
    );
    s.opened(2);
    expect(s.client.state.getState().notice).not.toContain(CLOSE_DIAGNOSTICS[reason]);
    expect(mic.opens()).toBe(2);
    s.deliver({
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      reason: "refused",
      message: REMOTE_CLOSE_TEXT,
    });
    expect(s.client.state.getState().notice, "STALE_EPOCH_CANNOT_RESTORE_DIAGNOSTIC").not.toContain(
      CLOSE_DIAGNOSTICS.refused,
    );
  });

for (const ending of ["leave", "logout", "dispose"] as const)
  test(`close diagnostic: ${ending} clears retained reason and rejects late frames`, async (ctx) => {
    const s = await scene(ctx);
    s.client.enter();
    s.client.start();
    const requestId = String(s.socket.frames("conversation_start").at(-1)!.requestId);
    const closed: ServerMessage = {
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      requestId,
      reason: "provider_error",
    };
    s.deliver(closed);
    expect(s.client.state.getState().notice).toContain(CLOSE_DIAGNOSTICS.provider_error);
    if (ending === "leave") s.client.leave();
    else if (ending === "logout") await s.ui.authLock.expire("signed out", true);
    else s.dispose();
    expect(s.client.state.getState().notice, "LIFECYCLE_CLEARS_CLOSE_DIAGNOSTIC").not.toContain(
      CLOSE_DIAGNOSTICS.provider_error,
    );
    s.client.receive(closed);
    expect(s.client.state.getState().notice, "LATE_CLOSE_CANNOT_RESTORE_DIAGNOSTIC").not.toContain(
      CLOSE_DIAGNOSTICS.provider_error,
    );
    expect(s.client.state.getState().active).toBe(false);
  });

test("close diagnostic: replacement opening rejects stale close and old conversation refusal", async (ctx) => {
  controlledMicrophone(ctx, true);
  const s = await scene(ctx);
  await s.enter();
  s.client.start();
  const oldRequest = String(s.socket.frames("conversation_start")[0]!.requestId);
  s.deliver({
    type: "conversation_closed",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    reason: "provider_error",
  });
  expect(s.client.state.getState().notice).toContain(CLOSE_DIAGNOSTICS.provider_error);
  s.client.resume();
  expect(s.client.state.getState().notice, "RESUME_CLEARS_CLOSE_DIAGNOSTIC").not.toContain(
    CLOSE_DIAGNOSTICS.provider_error,
  );
  s.deliver({
    type: "conversation_closed",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    requestId: oldRequest,
    reason: "refused",
  });
  expect(s.client.state.getState().notice, "PENDING_REPLACEMENT_REJECTS_OLD_CLOSE").not.toContain(
    CLOSE_DIAGNOSTICS.refused,
  );
  s.opened(2);
  s.deliver({
    type: "conversation_closed",
    conversationId: "ithaca-obsolete",
    epoch: 2,
    reason: "refused",
  });
  expect(s.client.state.getState().notice, "OTHER_CONVERSATION_REJECTS_CLOSE").not.toContain(
    CLOSE_DIAGNOSTICS.refused,
  );
});

test("close diagnostic: abandoned opening refusal cannot contaminate fresh entry", async (ctx) => {
  const mic = controlledMicrophone(ctx, true);
  const s = await scene(ctx);
  s.client.enter();
  s.client.start();
  const requestId = String(s.socket.frames("conversation_start")[0]!.requestId);
  s.client.leave();
  s.client.enter();
  s.client.start();
  s.client.mute();
  s.deliver({
    type: "conversation_closed",
    conversationId: "ithaca-abandoned",
    epoch: 1,
    requestId,
    reason: "refused",
    message: REMOTE_CLOSE_TEXT,
  });
  expect(s.client.state.getState().notice, "ABANDONED_OPENING_REJECTS_DIAGNOSTIC").not.toContain(
    CLOSE_DIAGNOSTICS.refused,
  );
  await expect.poll(() => s.socket.frames("conversation_start").length).toBe(2);
  s.opened();
  expect(s.client.state.getState().profile?.conversationId).toBe(PROFILE.conversationId);
  expect(JSON.stringify(s.client.state.getState())).not.toContain(REMOTE_CLOSE_TEXT);
  expect(mic.opens()).toBe(0);
});

for (const muted of [false, true])
  test(`visibility recovery retains ${muted ? "manual Mute" : "consent"} and the same healthy epoch without replay`, async (ctx) => {
    const mic = controlledMicrophone(ctx, true);
    const s = await scene(ctx);
    await s.start();
    if (muted) s.client.mute();
    const hidden = hidePage();
    ctx.onTestFinished(() => hidden.show());
    expect(s.client.state.getState().micOn).toBe(false);
    const frames = s.socket.frames("conversation_audio").length;
    s.event({
      kind: "audio",
      outputId: "hidden-reply",
      sequence: 0,
      pcm: outputPcm(0.2),
      format: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
    });
    expect(s.client.state.getState().playing).toBe(false);
    hidden.show();
    if (!muted) await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    else expect(s.client.state.getState().micOn).toBe(false);
    expect(mic.opens()).toBe(muted ? 1 : 2);
    expect(s.socket.frames("conversation_start")).toHaveLength(1);
    expect(s.socket.frames("conversation_stop")).toHaveLength(0);
    expect(s.client.state.getState().profile?.epoch).toBe(1);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    if (muted) expect(s.socket.frames("conversation_audio")).toHaveLength(frames);
  });

for (const reason of ["disconnected", "provider_closed"] as const)
  test(`recoverable active ${reason} never publishes remote diagnostics, including blocked restart`, async (ctx) => {
    const mic = controlledMicrophone(ctx, true);
    const s = await scene(ctx);
    await s.start();
    s.input("Ask Nestor about the ships");
    const published: string[] = [];
    const unsubscribe = s.client.state.subscribe((next) => published.push(JSON.stringify(next)));
    ctx.onTestFinished(unsubscribe);
    const assertPrivate = () =>
      expect(published.join("\n"), "R7PROBE_REMOTE_NEVER_PUBLISHED").not.toContain(
        REMOTE_CLOSE_TEXT,
      );

    s.deliver({
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      reason,
      message: REMOTE_CLOSE_TEXT,
    });
    // suspend publishes before startEpoch clears its notice. Inspect every
    // notification, not only the final state after automatic recovery starts.
    assertPrivate();
    expect(
      published.some((snapshot) => snapshot.includes(CLOSE_DIAGNOSTICS[reason])),
      "RECOVERABLE_CLOSE_PUBLISHED_FIXED_REASON",
    ).toBe(true);
    expect(s.socket.frames("conversation_start")).toHaveLength(2);
    expect(s.client.state.getState().micOn).toBe(false);
    expect(mic.streams[0]!.getTracks().every((track) => track.readyState === "ended")).toBe(true);
    expect(s.client.state.getState().text).toBe("Ask Nestor about the ships");
    // Withhold the replacement receipt: consent alone cannot reopen capture.
    // The closure was handled as it was delivered, and a capture opens the
    // microphone synchronously, so no window is needed to see that none started.
    assertPrivate();
    expect(mic.opens()).toBe(1);
    s.opened(2);
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    expect(mic.opens()).toBe(2);
    expect(s.client.state.getState().text).toBe("");

    const hidden = hidePage();
    ctx.onTestFinished(() => hidden.show());
    s.deliver({
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 2,
      reason,
      message: REMOTE_CLOSE_TEXT,
    });
    assertPrivate();
    expect(s.client.state.getState().notice).toContain(CLOSE_DIAGNOSTICS[reason]);
    expect(s.socket.frames("conversation_start")).toHaveLength(2);
    expect(s.client.state.getState().micOn).toBe(false);
    expect(mic.opens()).toBe(2);
    hidden.show();
    await expect.poll(() => s.socket.frames("conversation_start").length).toBe(3);
    s.opened(3);
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    assertPrivate();
    expect(mic.opens()).toBe(3);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    expect(s.socket.frames("chat_message")).toHaveLength(0);
  });

for (const muted of [false, true])
  test(`recoverable provider closure preserves ${muted ? "manual mute" : "consent"} and never retains remote content`, async (ctx) => {
    const mic = controlledMicrophone(ctx, true);
    const s = await scene(ctx);
    await s.start();
    if (muted) s.client.mute();
    s.deliver({
      type: "conversation_closed",
      conversationId: PROFILE.conversationId,
      epoch: 1,
      reason: "provider_closed",
      message: REMOTE_CLOSE_TEXT,
    });
    expect(s.client.state.getState().micOn).toBe(false);
    expect(JSON.stringify(s.client.state.getState())).not.toContain(REMOTE_CLOSE_TEXT);
    expect(s.socket.frames("conversation_start")).toHaveLength(2);
    s.opened(2);
    if (!muted) await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    else expect(s.client.state.getState().micOn).toBe(false);
    expect(mic.opens()).toBe(muted ? 1 : 2);
  });

test("output recovery timeout never mutes capture; manual output recovery and Leave are separate", async (ctx) => {
  const mic = controlledMicrophone(ctx);
  const s = await scene(ctx, 320, true);
  await s.start();
  mic.quiet();
  await expect.poll(() => s.socket.frames("conversation_endpoint").length).toBe(1);
  s.event({ kind: "interrupted", outputId: "output-1" });
  const timer = setInterval(
    () =>
      s.event({
        kind: "audio",
        outputId: "output-1",
        sequence: 0,
        pcm: outputPcm(0.1),
        format: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
      }),
    100,
  );
  ctx.onTestFinished(() => clearInterval(timer));
  await expect
    .poll(() => s.client.state.getState().outputRecovery, { timeout: 4500 })
    .toBe("muted");
  clearInterval(timer);
  expect(s.client.state.getState().micOn).toBe(true);
  expect(s.client.state.getState().playing).toBe(false);
  const f = field(s);
  expect(s.host.querySelector("[data-conversation-field] .bk-voice-label-meta")?.textContent).toBe(
    "Reply audio off",
  );
  expect(s.host.querySelector("[data-conversation-field] [data-voice-text]")?.textContent).toBe(
    "Brain’s voice was paused after a dropout. Replies still arrive as text.",
  );
  expect(f.controls(), "recovery stays manual and in the row").toEqual([
    "Mute",
    "Recover reply audio",
    "End",
  ]);
  await page.screenshot({
    element: s.host,
    path: "../../.vitest-attachments/conversation/output-recovery-320.png",
  });
  await userEvent.click(s.button("Recover reply audio"));
  s.event({
    kind: "audio",
    outputId: "output-1",
    sequence: 1,
    pcm: outputPcm(0.2),
    format: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
  });
  await expect.poll(() => s.client.state.getState().playing).toBe(true);
  expect(mic.opens()).toBe(1);
  s.event({ kind: "interrupted", outputId: "output-1" });
  s.client.leave();
  expect(s.client.state.getState().micOn).toBe(false);
  // A real audio clock boundary lets an erroneously retained recovery timer fire.
  const clock = new AudioContext();
  ctx.onTestFinished(() => {
    void clock.close();
  });
  const source = clock.createBufferSource();
  source.buffer = clock.createBuffer(1, 12000, 24000);
  source.connect(clock.destination);
  await clock.resume();
  await new Promise<void>((resolve) => {
    source.onended = () => resolve();
    source.start();
  });
  expect(s.client.state.getState().active).toBe(false);
  expect(s.client.state.getState().playing).toBe(false);
  expect(mic.opens()).toBe(1);
});

test("send-before-disconnect race preserves consent and discards unavailable-period PCM", async (ctx) => {
  const mic = controlledMicrophone(ctx, true);
  const s = await scene(ctx);
  await s.start();
  // Native sockets can stop accepting sends before the queued close callback.
  s.socket.readyState = 2;
  await expect.poll(() => s.client.state.getState().micOn).toBe(false);
  expect(s.ui.stores.connection.getState().wsStatus).toBe("connected");
  const sent = s.socket.frames("conversation_audio").length;
  s.socket.readyState = 1;
  s.network.drop({ announce: true });
  s.network.recover();
  s.ui.connection.reconnectNow();
  await expect
    .poll(
      () =>
        s.network.socket() !== s.socket &&
        s.ui.stores.connection.getState().wsStatus === "connected",
    )
    .toBe(true);
  const replacement = s.network.socket()!;
  await expect.poll(() => replacement.frames("conversation_start").length).toBe(1);
  replacement.deliver({
    ...PROFILE,
    epoch: 2,
    requestId: replacement.frames("conversation_start")[0]?.requestId,
    resync: { work: 0, outputs: 1 },
  });
  replacement.deliver({
    type: "conversation_event",
    conversationId: PROFILE.conversationId,
    epoch: 2,
    event: {
      kind: "ready",
      input: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
      output: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
    },
  });
  expect(s.client.state.getState().micOn).toBe(false);
  expect(replacement.frames("conversation_audio")).toHaveLength(0);
  replacement.deliver({
    type: "conversation_output",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    outputId: "previous-reply",
    generated: "Earlier voyage context",
    playback: "unknown",
  });
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  await expect.poll(() => replacement.frames("conversation_audio").length).toBeGreaterThan(0);
  expect(replacement.frames("conversation_audio")[0]?.sequence).toBe(0);
  expect(s.socket.frames("conversation_audio")).toHaveLength(sent);
  expect(mic.opens()).toBe(2);
  expect(replacement.frames("conversation_commit")).toHaveLength(0);
});

test("same-commit control remount retains capture; a true last-owner unmount leaves voice", async (ctx) => {
  const mic = controlledMicrophone(ctx, true);
  const s = await scene(ctx);
  await s.start();
  s.remountControls();
  await Promise.resolve();
  expect(s.client.state.getState().active).toBe(true);
  expect(s.client.state.getState().micOn).toBe(true);
  expect(mic.opens()).toBe(1);
  expect(s.socket.frames("conversation_stop")).toHaveLength(0);
  s.unmountControls();
  await expect.poll(() => s.client.state.getState().active).toBe(false);
  expect(s.client.state.getState().micOn).toBe(false);
  expect(mic.streams[0]!.getTracks().every((track) => track.readyState === "ended")).toBe(true);
});

for (const [code, copy] of [
  ["DIALOGUE_UNAVAILABLE", "Conversation history unavailable. Try opening this chat again."],
  [
    "DIALOGUE_STORAGE",
    "Conversation history writes failed. Restore storage before restarting voice.",
  ],
  [
    "DIALOGUE_PENDING_PRESSURE",
    "Conversation text is arriving faster than it can be saved. Voice capture stopped at the pending-write limit. Any unsaved text is unavailable after reload. Let pending writes finish and check storage before restarting voice.",
  ],
] as const)
  test(`dialogue diagnostic: ${code} retains only fixed local cause`, async (ctx) => {
    const s = await scene(ctx);
    await s.start();
    s.input("The mast is ready.");
    s.deliver({ type: "error", sessionId: SESSION, code, message: REMOTE_CLOSE_TEXT });
    expect(
      JSON.stringify(s.client.state.getState()),
      "REMOTE_DIALOGUE_ERROR_NOT_RETAINED",
    ).not.toContain(REMOTE_CLOSE_TEXT);
    expect(s.client.state.getState().dialogueNotice, "LOCAL_DIALOGUE_CAUSE_COPY").toBe(copy);
    expect(s.client.state.getState().text).toBe("The mast is ready.");
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    expect(s.socket.frames("chat_message")).toHaveLength(0);
    await expect.poll(() => s.host.textContent).toContain(copy);
    expect(s.host.textContent).not.toContain(REMOTE_CLOSE_TEXT);
    await page.screenshot({
      element: s.host,
      path: `../../.vitest-attachments/durable-dialogue/r11-${code.toLowerCase()}.png`,
    });
    if (code !== "DIALOGUE_UNAVAILABLE") {
      expect(s.client.state.getState().micOn).toBe(false);
      s.deliver({
        type: "conversation_closed",
        conversationId: PROFILE.conversationId,
        epoch: 1,
        reason: "provider_error",
        message: REMOTE_CLOSE_TEXT,
      });
      expect(s.client.state.getState().notice, "SCOPED_STORAGE_CAUSE_SURVIVES_CLOSE").toBe(copy);
      expect(JSON.stringify(s.client.state.getState())).not.toContain(REMOTE_CLOSE_TEXT);
    } else expect(s.client.state.getState().micOn).toBe(true);
  });
