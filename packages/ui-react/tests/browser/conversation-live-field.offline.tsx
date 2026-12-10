/// <reference types="@vitest/browser-playwright" />
import { expect, test } from "vitest";
import { userEvent, page } from "vitest/browser";
import {
  SESSION,
  CAPS,
  PROFILE,
  installConsumerStyles,
  scene,
  controlledMicrophone,
  outputPcm,
  approval,
  recognition,
  field,
} from "./conversation-scene.js";

// The tall voice field (#3699) in the live conversation, split from
// conversation.offline.tsx (#5266).

installConsumerStyles();

/** Interrupt is live only while brain's reply plays (L4), in every state. */
function interruptOnlyInL4(f: ReturnType<typeof field>) {
  const interrupt = f.control("Interrupt");
  if (interrupt)
    expect(interrupt.disabled, `INTERRUPT_ONLY_IN_L4 (${f.state()})`).toBe(f.state() !== "L4");
}
const PCM24 = { encoding: "pcm16", channels: 1, sampleRate: 24000 } as const;

/** Three seconds of brain's voice, in the one-second chunks the wire carries. */
function speech(s: Awaited<ReturnType<typeof scene>>, outputId: string) {
  for (let sequence = 0; sequence < 3; sequence++)
    s.event({ kind: "audio", outputId, sequence, pcm: outputPcm(1), format: PCM24 });
}

test("live field: Listening, Speaking, Talked over, Muted and End follow real capture and playback", async (ctx) => {
  const mic = controlledMicrophone(ctx, true);
  const s = await scene(ctx);
  const f = field(s);
  await s.enter();
  expect(
    s.host.querySelector("[data-conversation-field]")!.getAttribute("data-live-state"),
    "no live field before Start",
  ).toBe(null);
  expect(
    [...s.host.querySelectorAll(".bk-voice-field")].every((node) =>
      node.closest("[data-start-card]"),
    ),
    "the Start card is the only surface before Start",
  ).toBe(true);
  await userEvent.click(s.button("Start"));
  await expect.poll(f.state).toBe("L1");
  expect(f.word()).toBe("Listening");
  expect(f.controls()).toEqual(["Mute", "Interrupt", "End"]);
  expect(f.text(), "the field names the service and the connected time, nothing more").toMatch(
    /^Listening\s*GPT-Live · \d+:\d\d$/,
  );
  interruptOnlyInL4(f);
  await expect
    .poll(() => s.client.levels().input, { message: "the meter reads the real microphone level" })
    .toBeGreaterThan(0);
  await userEvent.click(f.control("Mute")!);
  await expect.poll(f.state).toBe("L7");
  expect(f.control("Unmute")!.getAttribute("aria-pressed")).toBe("true");
  interruptOnlyInL4(f);
  // V5: Mute stops your microphone only; brain may finish its sentence.
  speech(s, "ithaca-reply");
  await expect.poll(f.state).toBe("L4");
  expect(f.control("Unmute")!.getAttribute("aria-pressed"), "muted while brain speaks").toBe(
    "true",
  );
  expect(s.client.state.getState().micOn).toBe(false);
  interruptOnlyInL4(f);
  await expect
    .poll(() => s.client.levels().output, { message: "the meter reads what plays" })
    .toBeGreaterThan(0);
  await userEvent.click(f.control("Interrupt")!);
  await expect.poll(f.state).toBe("L7");
  interruptOnlyInL4(f);
  // Talking over brain cuts it and gives you the floor (L5), then Listening again.
  await expect
    .poll(() => s.client.state.getState().outputRecovery, { message: "the local quiet check ends" })
    .toBe("audible");
  speech(s, "ithaca-tail");
  await expect.poll(f.state).toBe("L4");
  await userEvent.click(f.control("Unmute")!);
  await expect.poll(f.state).toBe("L5");
  expect(f.word()).toBe("Listening");
  interruptOnlyInL4(f);
  mic.quiet();
  await expect.poll(f.state, { timeout: 5000 }).toBe("L1");
  await userEvent.click(f.control("End")!);
  expect(s.client.state.getState().active).toBe(false);
  await expect
    .poll(() => s.host.querySelector("textarea[data-composer]"), {
      message: "End returns the composer (L10)",
    })
    .not.toBe(null);
  expect(s.host.querySelector("[data-conversation-field]")).toBe(null);
});

test("live field: Connecting, Working and Needs your tap; an approval stays tap-only", async (ctx) => {
  controlledMicrophone(ctx);
  const s = await scene(ctx);
  const f = field(s);
  s.client.enter();
  s.client.start();
  await expect.poll(f.state).toBe("S5");
  expect(f.word()).toBe("Connecting");
  expect(f.control("Mute")!.disabled, "nothing to mute while connecting").toBe(true);
  interruptOnlyInL4(f);
  s.opened();
  await expect.poll(f.state).toBe("L1");
  await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(0);
  s.deliver({
    type: "text_delta",
    sessionId: SESSION,
    turnId: "ithaca-permission",
    text: "Checking the raft plan",
  });
  await expect.poll(f.state, { message: "host work is Working" }).toBe("L3");
  interruptOnlyInL4(f);
  approval(s, "ithaca-tap");
  await expect.poll(f.state).toBe("L6");
  expect(f.word()).toBe("Needs your tap");
  expect(f.controls(), "L6_NO_VOICE_GRANT: the field offers no way to approve").toEqual([
    "Mute",
    "Interrupt",
    "End",
  ]);
  expect(
    f.text(),
    "L6_NO_VOICE_GRANT: the body directs to the card and offers nothing to say",
  ).toMatch(
    /^Needs your tapGPT-Live · \d+:\d\dTap Allow or Deny on the card\. Voice can’t approve or refuse with this service\.$/,
  );
  interruptOnlyInL4(f);
  recognition(s, "yes, allow it");
  expect(s.socket.frames("tool_approval"), "speech never approves").toHaveLength(0);
  await userEvent.click(page.getByRole("button", { name: /^Allow/ }));
  expect(s.socket.frames("tool_approval")).toHaveLength(1);
  expect(s.socket.frames("tool_approval")[0]?.channel ?? "card").toBe("card");
  await expect.poll(f.state, { message: "the tap answers it; the field leaves L6" }).not.toBe("L6");
});

test("live field: a held draft takes the body and Interrupt's place unless brain speaks (R1)", async (ctx) => {
  const mic = controlledMicrophone(ctx, true);
  const s = await scene(ctx, 320);
  const f = field(s);
  await s.start();
  const meta = () =>
    s.host.querySelector("[data-conversation-field] .bk-voice-label-meta")?.textContent;
  const body = () =>
    s.host.querySelector("[data-conversation-field] [data-voice-text]")?.textContent;
  const audio = s.socket.frames("conversation_audio").at(-1)!;
  // A calibrated low score holds the words for review; they are the draft.
  s.event({
    kind: "input_fragment",
    utteranceId: String(audio.utteranceId),
    sequence: 0,
    text: "Ask Calypso when the axe is back",
    finalization: "final",
    certainty: "known",
    origin: "user",
    confidence: 0.5,
  });
  await expect.poll(body).toBe("Ask Calypso when the axe is back");
  expect(meta()).toBe("Draft · not sent yet");
  expect(f.state()).toBe("L1");
  expect(f.controls(), "DRAFT_HIDES_INTERRUPT").toEqual([
    "Mute",
    "Discard draft",
    "Send now",
    "End",
  ]);
  // V5: muted, brain may still finish its sentence.
  await userEvent.click(f.control("Mute")!);
  speech(s, "ithaca-axe");
  await expect.poll(f.state).toBe("L4");
  expect(f.controls(), "L4 with a draft carries five controls").toEqual([
    "Unmute",
    "Interrupt",
    "Discard draft",
    "Send now",
    "End",
  ]);
  interruptOnlyInL4(f);
  const frame = s.host.querySelector<HTMLElement>(".bk-voice-field")!.getBoundingClientRect();
  for (const name of f.controls()) {
    const box = f.control(name!)!.getBoundingClientRect();
    expect(box.width, `${name} keeps a 44px target`).toBeGreaterThanOrEqual(44);
    expect(box.right, `${name} fits the 320px row`).toBeLessThanOrEqual(frame.right + 0.5);
  }
  expect(body(), "brain speaking does not hide the draft").toBe("Ask Calypso when the axe is back");
  await page.screenshot({
    element: s.host,
    path: "../../.vitest-attachments/conversation/draft-speaking-320.png",
  });
  await userEvent.click(f.control("Interrupt")!);
  await expect.poll(f.state).toBe("L7");
  expect(f.controls(), "DRAFT_HIDES_INTERRUPT").toEqual([
    "Unmute",
    "Discard draft",
    "Send now",
    "End",
  ]);
  await userEvent.click(f.control("Unmute")!);
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  await userEvent.click(f.control("Discard draft")!);
  expect(s.client.state.getState().text).toBe("");
  expect(s.socket.frames("conversation_commit"), "Discard sends nothing").toHaveLength(0);
  await expect.poll(f.controls).toEqual(["Mute", "Interrupt", "End"]);
  expect(meta()).toMatch(/^GPT-Live · \d+:\d\d$/);
  // Unproven origin: the draft's body says it was unclear, and Send now stays explicit.
  await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(0);
  mic.quiet();
  await expect
    .poll(() => s.client.state.getState().outputRecovery, {
      message: "the local quiet check ends",
      timeout: 6000,
    })
    .toBe("audible");
  s.input("Tally the cask");
  await expect.poll(body).toBe("I couldn't hear that clearly. Review before sending.");
  expect(meta()).toBe("Draft · not sent yet");
  await userEvent.click(f.control("Send now")!);
  await expect.poll(() => s.socket.frames("conversation_commit").length).toBe(1);
  expect(s.socket.frames("conversation_commit")[0]?.text).toBe("Tally the cask");
});

for (const [count, copy] of [
  [12, "Started with the last 12 messages"],
  [1, "Started with the last 1 message"],
] as const)
  test(`coverage (R2): the host's count of ${count} sent messages opens the live section in the chat`, async (ctx) => {
    controlledMicrophone(ctx);
    const s = await scene(ctx, 320, true);
    s.client.enter();
    s.client.start();
    s.opened(1, CAPS, {
      historyCoverage: { state: "complete", tailOmitted: false, includedMessages: count },
    });
    await expect
      .poll(() => s.client.state.getState().profile?.historyCoverage?.includedMessages, {
        message: "the wire field survives validation",
      })
      .toBe(count);
    const notice = () => s.host.querySelector<HTMLElement>("[data-voice-coverage]");
    await expect
      .poll(() => notice()?.textContent, { message: "VOICE_COVERAGE_COUNT_COPY" })
      .toBe(`${copy} · Details`);
    expect(
      notice()!.closest("[data-conversation-field]"),
      "a chat notice, not a row above the field",
    ).toBe(null);
    expect(notice()!.closest("[data-arrival-key]")).not.toBe(null);
    await userEvent.click(s.button("Prior context details"));
    await expect
      .poll(() => s.client.state.getState().disclosureOpen, {
        message: "Details opens the existing sheet",
      })
      .toBe(true);
  });

test("live field: Reconnecting while recovery runs, Stopped only when it fails, Start again reopens Start", async (ctx) => {
  controlledMicrophone(ctx, true);
  const s = await scene(ctx);
  const f = field(s);
  await s.start();
  s.network.drop({ announce: true });
  await expect.poll(f.state).toBe("L8");
  expect(f.word()).toBe("Reconnecting…");
  expect(s.client.state.getState().capture, "recovery keeps consent").toBe("listening");
  interruptOnlyInL4(f);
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
    requestId: replacement.frames("conversation_start").at(-1)?.requestId,
  });
  replacement.deliver({
    type: "conversation_event",
    conversationId: PROFILE.conversationId,
    epoch: 2,
    event: { kind: "ready", input: PCM24, output: PCM24 },
  });
  await expect.poll(f.state, { message: "recovery returns to Listening" }).toBe("L1");
  replacement.deliver({
    type: "error",
    code: "CONVERSATION_UNKNOWN",
    message: "Voice scope is unavailable.",
  });
  await expect.poll(f.state).toBe("L9");
  const stopped = s.host.querySelector<HTMLElement>("[data-conversation-field]")!;
  expect(stopped.textContent).toContain("Live conversation stopped");
  expect(stopped.textContent, "the client's own reason, no more").toContain(
    "Voice scope is unavailable.",
  );
  expect(s.client.state.getState().micOn).toBe(false);
  await userEvent.click(s.button("Start again"));
  await expect
    .poll(() => s.client.state.getState().disclosureOpen, {
      message: "Start again leads to the Start card",
    })
    .toBe(true);
  expect(
    [...s.host.querySelectorAll(".bk-voice-field")].map(
      (node) => !!node.closest("[data-start-card]"),
    ),
    "only the Start card draws",
  ).toEqual([true]);
  expect(s.client.state.getState().micOn).toBe(false);
  await userEvent.click(s.button("Cancel"));
  expect(s.client.state.getState().active).toBe(false);
});
