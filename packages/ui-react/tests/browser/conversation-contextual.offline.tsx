/// <reference types="@vitest/browser-playwright" />
import { transcriptTimelineFor } from "../../src/lib/transcript-timeline.js";
import { expect, test, type TestContext } from "vitest";
import { commands, userEvent, page } from "vitest/browser";
import { CONVERSATION_LIMITS, type ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { SHOW_BLOCK_CONTRACT, visibleToolName } from "@schlessera/brain-ui-sdk/client";
import { BLOCKS, SUGGESTIONS } from "../block-fixtures.js";
import { createBrainUiRoot } from "../../src/root.js";
import { pointDetails } from "./spoken-details.js";
import {
  SESSION,
  CAPS,
  PROFILE,
  installConsumerStyles,
  scene as conversationScene,
  controlledMicrophone as microphone,
} from "./conversation-scene.js";

installConsumerStyles();
// The export specs answer `/render` themselves; the microphone hands out a fresh stream each time.
const scene = (
  ctx: TestContext,
  width?: number,
  shell?: boolean,
  theme?: "light" | "dark",
  retained = false,
) => conversationScene(ctx, width, shell, theme, { exportStops: true, retained });
const controlledMicrophone = (ctx: TestContext) => microphone(ctx, true);

function outputPcm(seconds = 1, audibleSeconds = seconds) {
  const bytes = new Uint8Array(Math.round(48000 * seconds));
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < Math.min(bytes.length / 2, audibleSeconds * 24000); i++)
    view.setInt16(i * 2, Math.sin((i * 2 * Math.PI * 440) / 24000) * 6000, true);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function contextualScene(
  ctx: TestContext,
  provider: "gemini" | "gpt",
  action: "permitted" | "confirm" | "deny" = "permitted",
  width = 390,
  newChat = false,
  delayedIdentity = false,
  missingSession = false,
  holdOpening = false,
  holdValidation = false,
) {
  const mic = controlledMicrophone(ctx);
  const s = await scene(ctx, width, true, "dark", missingSession);
  if (newChat) {
    s.ui.stores.chat.getState().setActiveSession(null);
    s.ui.stores.chat.getState().setMessages(null, []);
  }
  const manualDraftId = s.ui.stores.drafts.getState().idFor(newChat ? null : SESSION);
  s.ui.stores.drafts
    .getState()
    .edit(manualDraftId, newChat ? null : SESSION, { text: "Keep the separate typed raft draft." });
  // #5198: a failure names the scene's phase (start, pump N or click), the fixture
  // call still pending and the child's log. Diagnostics only: no deadline, control
  // flow or verdict depends on them.
  const fixture = { id: crypto.randomUUID() };
  let phase = { name: "start", began: performance.now(), ended: undefined as number | undefined },
    steps = 0;
  const during = async <T,>(name: string, run: () => Promise<T>) => {
    phase = { name, began: performance.now(), ended: undefined };
    const current = phase;
    try {
      return await run();
    } finally {
      current.ended = performance.now();
    }
  };
  type Diagnostics = { pending: string[]; log: string[] };
  let atFailure: Promise<{ phase: string; fixture: Diagnostics | string }> | undefined,
    stopped: Diagnostics | undefined;
  const attribute = () => {
    const now = performance.now(),
      { name, began, ended } = phase;
    const at =
      ended === undefined
        ? `${name} in flight for ${Math.round(now - began)}ms`
        : `${name} returned ${Math.round(now - ended)}ms earlier, after ${Math.round(ended - began)}ms`;
    return commands.conversationServer({ op: "diagnostics", id: fixture.id }).then(
      (found) => ({ phase: at, fixture: found as Diagnostics }),
      (error) => ({ phase: at, fixture: `unavailable (${error})` }),
    );
  };
  // A timeout aborts the signal synchronously, before the abandoned test body can move on.
  ctx.signal.addEventListener("abort", () => {
    atFailure ??= attribute();
  });
  const started = during("start", () =>
    commands.conversationServer({
      op: "start",
      id: fixture.id,
      contextual: true,
      provider,
      action,
      delayedIdentity,
      missingSession,
      holdOpening,
      holdValidation,
    }),
  );
  // Registered before the start settles, so a start that completes after a timeout is still stopped.
  ctx.onTestFinished(async () => {
    if (ctx.task.result?.state === "fail") await (atFailure ??= attribute());
    if (
      await started.then(
        () => true,
        () => false,
      )
    )
      stopped = (await commands.conversationServer({ op: "stop", id: fixture.id })) as Diagnostics;
  });
  // Runs after the stop above, so the log includes what the child wrote once a block ended.
  ctx.onTestFailed(async () => {
    const found = await atFailure;
    if (!found) return;
    const known = typeof found.fixture === "string" ? undefined : found.fixture;
    throw new Error(
      `CONTEXTUAL_PHASE_AT_FAILURE: ${found.phase}\npending fixture call: ${known ? known.pending.join(", ") || "none" : found.fixture}\nchild log${stopped ? " after stop" : ""}: ${(stopped ?? known)?.log.join(" | ") || "none"}`,
    );
  });
  await started;
  let cursor = 0;
  const upstream: any[] = [];
  const downstream: ServerMessage[] = [];
  let evidence: any;
  const pump = async (
    provider: unknown[] = [],
    release = false,
    identify = false,
    failHistory = false,
    releaseOpening = false,
    releaseValidation = false,
    settledWork = false,
  ) => {
    const client = s.socket.sent.slice(cursor).map((bytes) => JSON.parse(String(bytes.data)));
    cursor = s.socket.sent.length;
    evidence = await during(`pump ${++steps}`, () =>
      commands.conversationServer({
        op: "step",
        id: fixture.id,
        client,
        provider,
        release,
        identify,
        failHistory,
        releaseOpening,
        releaseValidation,
        settledWork,
      }),
    );
    upstream.push(...evidence.sent);
    downstream.push(...evidence.frames);
    for (const frame of evidence.frames) s.deliver(frame);
    return evidence;
  };
  // Read provider-free hello before Start; dispatch the root's queued chat
  // restoration with the start so their independent lifetime race stays real.
  const initial = (await during(`pump ${++steps}`, () =>
    commands.conversationServer({
      op: "step",
      id: fixture.id,
      client: [],
      provider: [],
    }),
  )) as { frames: ServerMessage[] };
  for (const frame of initial.frames) {
    downstream.push(frame);
    s.deliver(frame);
  }
  s.client.enter();
  s.client.start();
  await pump();
  const click = (label: string, target: Parameters<typeof userEvent.click>[0] = s.button(label)) =>
    during(`click ${label}`, () => userEvent.click(target));
  if (missingSession || holdOpening)
    return {
      ...s,
      mic,
      pump,
      click,
      upstream,
      downstream,
      manualDraftId,
      evidence: () => evidence,
    };
  await expect
    .poll(async () => {
      await pump();
      return s.client.state.getState().profile;
    })
    .not.toBe(null);
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(0);
  await pump();
  return { ...s, mic, pump, click, upstream, downstream, manualDraftId, evidence: () => evidence };
}

/** Progress appends retain the binding; only a later outcome is a task result. */
function nativeTaskUpdates(
  provider: "gemini" | "gpt",
  frames: any[],
): Array<{
  native: string;
  text: string;
  scheduling: string;
  frame: any;
  progress?: "queued" | "running";
}> {
  return frames.flatMap((frame) => {
    if (provider === "gemini")
      return (frame.toolResponse?.functionResponses ?? []).map((response: any) => ({
        native: response.id,
        text: response.response.output,
        scheduling: response.scheduling,
        frame: response,
        ...(response.willContinue === true &&
        ["queued", "running"].includes(response.response.status)
          ? { progress: response.response.status }
          : {}),
      }));
    if (frame.type !== "session.thinking.append" && frame.type !== "session.commentary.append")
      return [];
    let status: any;
    try {
      status = JSON.parse(frame.content);
    } catch {
      /* Ordinary result text. */
    }
    return [
      {
        native: frame.delegation_id,
        text: frame.content,
        scheduling: frame.type,
        frame,
        ...(status?.pending === true && ["queued", "running"].includes(status.hostTaskStatus)
          ? { progress: status.hostTaskStatus }
          : {}),
      },
    ];
  });
}

function nativeTaskResults(provider: "gemini" | "gpt", frames: any[]) {
  return nativeTaskUpdates(provider, frames).filter((update) => !update.progress);
}

// #3131 characterization: the peer scripts recognition/output and acknowledges
// transport only. No assertion here establishes a provider's semantic recall.
for (const provider of ["gemini", "gpt"] as const)
  test(`${provider} research-result evidence: exact bytes, later references, interruption and replacement context`, async (ctx) => {
    // Use the production Claude runner with scripted inference and a real read
    // through the host bridge; identity and completion have separate barriers.
    const s = await contextualScene(ctx, provider, "permitted", 390, true, true);
    const fact = "The departure signal is a bronze owl.";
    const recognize = (n: number, text: string) =>
      provider === "gemini"
        ? { serverContent: { inputTranscription: { text } } }
        : {
            type: "session.input_transcript.delta",
            event_id: `recall-input-${n}`,
            delta: text,
            start_ms: n * 2000,
            end_ms: n * 2000 + 500,
          };
    const reply = (n: number, text: string, seconds = 0.15) =>
      provider === "gemini"
        ? [
            {
              serverContent: {
                outputTranscription: { text },
                modelTurn: {
                  parts: [
                    { inlineData: { data: outputPcm(seconds), mimeType: "audio/pcm;rate=24000" } },
                  ],
                },
                turnComplete: true,
              },
            },
          ]
        : [
            {
              type: "session.output_transcript.delta",
              event_id: `recall-output-${n}`,
              delta: text,
              start_ms: n * 2000 + 600,
              end_ms: n * 2000 + 800,
            },
            { type: "session.output_audio.delta", delta: outputPcm(seconds) },
          ];
    const native =
      provider === "gemini"
        ? { toolCall: { functionCalls: [{ id: "recall-research", name: "host_task" }] } }
        : {
            type: "session.delegation.created",
            event_id: "recall-delegation",
            offset_ms: 500,
            delegation: { id: "recall-research", type: "delegation", target: "client" },
          };
    const returns = () =>
      nativeTaskResults(provider, s.upstream).map(({ native, text, scheduling }) => ({
        native,
        text,
        scheduling,
      }));
    expect(JSON.stringify(s.upstream)).not.toContain("bronze owl");
    await s.pump([recognize(0, "Find the departure signal note."), native]);
    await s.pump([], false, true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks[0]?.read;
      })
      .toContain(fact);
    const firstEpoch = s.client.state.getState().profile!.epoch;
    s.mic.quiet();
    await expect.poll(() => s.socket.frames("conversation_endpoint").length).toBe(1);
    await s.pump();
    const spoken = async (n: number, text: string) => {
      const audio = s.socket.frames("conversation_audio").length;
      const endpoints = s.socket.frames("conversation_endpoint").length;
      s.mic.speak();
      await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(audio);
      await s.pump([recognize(n, text)]);
      s.mic.quiet();
      await expect
        .poll(() => s.socket.frames("conversation_endpoint").length)
        .toBeGreaterThan(endpoints);
      await s.pump();
    };
    for (let n = 1; n <= 2; n++) {
      await spoken(
        n,
        n === 1 ? "Tell me about the route while we wait." : "And the harbour watch?",
      );
      await s.pump(reply(n, `Still waiting for the research ${n}.`));
      await expect.poll(() => s.client.state.getState().playing).toBe(true);
      await expect
        .poll(async () => {
          await s.pump();
          return s.client.state.getState().playing;
        })
        .toBe(false);
      expect(s.evidence().tasks[0].completed).toBe(false);
      expect(returns()).toHaveLength(0);
    }
    expect(s.host.textContent).not.toContain(fact);
    expect(
      nativeTaskUpdates(provider, s.upstream)
        .filter((update) => update.progress)
        .map((update) => [update.native, update.progress]),
      "ACCEPTANCE_AND_RUNNING_ARE_NOT_RESEARCH_RESULTS",
    ).toEqual([
      ["recall-research", "queued"],
      ["recall-research", "running"],
    ]);
    expect(s.evidence().tasks[0].prompt).not.toContain("bronze owl");
    await s.pump([], true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks[0]?.completed;
      })
      .toBe(true);
    await expect
      .poll(async () => {
        await s.pump();
        return returns().length;
      })
      .toBe(1);
    const exact = s.evidence().tasks[0].read + " The host task has finished.";
    expect(returns()).toEqual([
      {
        native: "recall-research",
        text: exact,
        scheduling: provider === "gemini" ? "WHEN_IDLE" : "session.commentary.append",
      },
    ]);
    // #3263: the provider receiving the result does not mean its acknowledgement
    // has updated the delivery receipt yet; wait for the host to publish it.
    await s.pump([], false, false, false, false, false, true);
    const receipt = s.downstream
      .filter((f) => f.type === "conversation_work" && f.nativeHandle === "recall-research")
      .at(-1)!;
    expect(receipt).toMatchObject({
      provenance: "contextual",
      epoch: firstEpoch,
      state: "completed",
      delivery: provider === "gemini" ? "unknown" : "returned",
      taskId: expect.any(String),
      requestId: expect.any(String),
      turnId: expect.any(String),
    });
    expect(
      s.downstream
        .filter((f) => f.type === "text_delta" && (f as any).turnId === (receipt as any).turnId)
        .map((f) => (f as any).text)
        .join(""),
    ).toBe(exact);
    expect(
      s.client.state.getState().outputs.some((o) => o.generated.includes(fact)),
      "backend rendering does not synthesize voice output",
    ).toBe(false);
    await s.pump(reply(3, fact));
    await expect.poll(() => s.client.state.getState().playing).toBe(true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().playing;
      })
      .toBe(false);
    expect(s.socket.frames("conversation_playback").some((f) => f.playback === "played")).toBe(
      true,
    );

    // The peer deliberately ignores a delivered fact: transport acceptance alone
    // permits no claim of comprehension. Then script incorporation and cut output.
    await spoken(4, "What is it made of?");
    await s.pump(reply(4, "I do not know."));
    await expect
      .poll(() =>
        s.client.state.getState().outputs.some((o) => o.generated.includes("I do not know.")),
      )
      .toBe(true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().playing;
      })
      .toBe(false);
    await spoken(5, "Which animal does the departure signal depict?");
    await s.pump(reply(5, fact, 0.5));
    await expect.poll(() => s.client.state.getState().playing).toBe(true);
    s.client.stopReply();
    await s.pump();
    expect(
      s.client.state.getState().profile!.epoch,
      "local Stop reply retains the healthy epoch",
    ).toBe(firstEpoch);
    expect(s.client.state.getState().micOn).toBe(true);
    expect(s.socket.frames("conversation_stop")).toHaveLength(0);
    await expect.poll(() => s.client.state.getState().outputRecovery).toBe("audible");
    await s.pump(reply(6, "The conversation continues after the local cut."));
    await expect.poll(() => s.client.state.getState().playing).toBe(true);
    await expect.poll(() => s.client.state.getState().playing).toBe(false);
    // #3142's historical Stop/Resume receipts characterize the old client.
    // A real provider closure now supplies the independent replacement witness;
    // retained research facts from #3141 must accompany the replacement.
    await s.pump([
      provider === "gemini" ? { goAway: {} } : { type: "session.closed", reason: "remote_hangup" },
    ]);
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().profile!.epoch;
      })
      .toBeGreaterThan(firstEpoch);
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().micOn;
      })
      .toBe(true);
    s.mic.speak();
    await expect
      .poll(() =>
        s.socket.frames("conversation_audio").some((frame) => Number(frame.epoch) > firstEpoch),
      )
      .toBe(true);
    s.mic.quiet();
    const replacement =
      provider === "gemini"
        ? s.upstream.filter((f) => f.clientContent).at(-1)?.clientContent
        : s.upstream.filter((f) => f.type === "session.start").at(-1)?.session.input;
    expect(JSON.stringify(replacement)).toContain("completed");
    expect(JSON.stringify(replacement)).toContain("Find the departure signal note.");
    expect(JSON.stringify(replacement)).toContain("bronze owl");
    const startupTexts: string[] =
      provider === "gemini"
        ? replacement.turns.flatMap((turn: any) => turn.parts.map((part: any) => part.text))
        : replacement.flatMap((message: any) => message.content.map((part: any) => part.text));
    const historicalText = startupTexts.find((text) =>
      text.startsWith("Historical host outcomes ("),
    )!;
    expect(historicalText, "SAME_CONVERSATION_RESYNC_REMAINS_A_SEPARATE_EXACT_BLOCK").toBeDefined();
    const historical = JSON.parse(historicalText.slice(historicalText.indexOf("[")));
    expect(historical).toContainEqual(
      expect.objectContaining({
        request: "Find the departure signal note.",
        outcome: "completed",
        delivery: provider === "gemini" ? "unknown" : "returned",
        hostResult: exact,
      }),
    );
    expect(s.client.state.getState().outputs.some((o) => o.generated.includes(fact))).toBe(true);
    expect(
      s.socket
        .frames("conversation_playback")
        .some((f) => f.epoch === firstEpoch && f.playback === "unknown"),
    ).toBe(true);
    expect(returns()).toHaveLength(1);
    expect(s.evidence().tasks).toHaveLength(1);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  });

for (const provider of ["gemini", "gpt"] as const)
  for (const mode of ["missing-finished", "finished-then-pcm"] as const)
    test(`${provider} automatic background task: initiating plus three subsequent exchanges, ${mode}, actual policy and exact result`, async (ctx) => {
      const s = await contextualScene(
        ctx,
        provider,
        "permitted",
        mode === "finished-then-pcm" ? 320 : 390,
        mode === "finished-then-pcm",
      );
      const native = (id: string) =>
        provider === "gemini"
          ? { toolCall: { functionCalls: [{ id, name: "host_task" }] } }
          : {
              type: "session.delegation.created",
              event_id: `native-${id}`,
              offset_ms: 500,
              delegation: { id, type: "delegation", target: "client" },
            };
      const recognize = (turn: number, text: string) =>
        provider === "gemini"
          ? {
              serverContent: {
                inputTranscription: {
                  text,
                  ...(mode === "finished-then-pcm" ? { finished: true } : {}),
                },
              },
            }
          : {
              type: "session.input_transcript.delta",
              event_id: `recognized-${turn}`,
              delta: text,
              start_ms: turn * 2000,
              end_ms: turn * 2000 + 500,
            };
      const reply = (turn: number, text: string) =>
        provider === "gemini"
          ? [
              {
                serverContent: {
                  outputTranscription: { text },
                  modelTurn: {
                    parts: [
                      { inlineData: { data: outputPcm(0.15), mimeType: "audio/pcm;rate=24000" } },
                    ],
                  },
                  turnComplete: true,
                },
              },
            ]
          : [
              {
                type: "session.output_transcript.delta",
                event_id: `output-${turn}`,
                delta: text,
                start_ms: turn * 2000 + 600,
                end_ms: turn * 2000 + 800,
              },
              { type: "session.output_audio.delta", delta: outputPcm(0.15) },
            ];
      if (provider === "gemini")
        expect(
          s.upstream.find((f) => f.setup)?.setup.tools[0].functionDeclarations[0],
        ).toMatchObject({ name: "host_task", behavior: "NON_BLOCKING" });
      else {
        const config = s.upstream.find((f) => f.type === "session.start").session;
        expect(config.delegation).toEqual({ type: "client", acknowledgement_delay_ms: 800 });
        expect(config.instructions).toContain("Generate <|SpawnThinking|>");
      }
      for (let turn = 0; turn < 4; turn++) {
        if (turn) {
          const before = s.socket.frames("conversation_audio").length;
          s.mic.speak();
          await expect
            .poll(() => s.socket.frames("conversation_audio").length)
            .toBeGreaterThan(before);
          await s.pump();
          expect(
            s.client.state.getState().micOn,
            "subsequent ordinary capture remains open without invented finality",
          ).toBe(true);
          await s.pump([recognize(turn + 10, " A delayed Ithaca fragment.")]);
        }
        await s.pump([
          recognize(
            turn,
            [
              "Find the departure signal note and capture the watch.",
              "What about our route?",
              "Tell me about the Sirens while we wait.",
              "And the harbour watch?",
            ][turn]!,
          ),
        ]);
        if (!turn) {
          await s.pump([native("departure-1")]);
          await expect
            .poll(async () => {
              await s.pump();
              return s.evidence().tasks[0]?.read;
            })
            .toContain("bronze owl");
        }
        if (turn === 1) await s.pump([native("route-2")]);
        if (mode === "finished-then-pcm") {
          const count = s.socket.frames("conversation_audio").length;
          await expect
            .poll(() => s.socket.frames("conversation_audio").length)
            .toBeGreaterThan(count);
          await s.pump();
        }
        s.mic.quiet();
        await expect.poll(() => s.socket.frames("conversation_endpoint").length).toBe(turn + 1);
        await s.pump(reply(turn, `Continuing the voyage conversation ${turn + 1}.`));
        await expect
          .poll(() => s.host.textContent)
          .toContain(`Continuing the voyage conversation ${turn + 1}.`);
        await expect.poll(() => s.client.state.getState().playing).toBe(true);
        await expect
          .poll(async () => {
            await s.pump();
            return s.client.state.getState().playing;
          })
          .toBe(false);
        expect(
          s.evidence().released,
          "backend completion is causally blocked throughout initiating plus three subsequent exchanges",
        ).toBe(false);
        expect(s.evidence().tasks).toHaveLength(1);
        expect(s.evidence().tasks[0].completed).toBe(false);
        expect(s.evidence().effect).toBe(false);
        expect(s.client.state.getState().micOn).toBe(true);
      }
      expect(
        s.socket.frames("conversation_endpoint"),
        "initiating capture plus three subsequent spoken inputs before backend release",
      ).toHaveLength(4);
      expect(
        s.downstream.filter(
          (f) =>
            f.type === "conversation_event" &&
            f.event.kind === "output_transcript" &&
            f.event.text.startsWith("Continuing the voyage conversation"),
        ),
        "each unresolved-backend exchange produced actual output and playback",
      ).toHaveLength(4);
      expect(s.host.textContent).not.toContain("bronze owl");
      expect(
        s.client.state
          .getState()
          .unassigned.map((f) => f.text)
          .join(""),
      ).toContain(" A delayed Ithaca fragment.");
      expect(s.client.state.getState().unassigned.every((f) => !("utteranceId" in f))).toBe(true);
      if (provider === "gemini")
        expect(
          s.client.state
            .getState()
            .unassigned.every((f) => f.timing?.kind === "unavailable" && !f.sessionInterval),
        ).toBe(true);
      expect(s.socket.frames("conversation_commit")).toHaveLength(0);
      expect(s.socket.frames("chat_message")).toHaveLength(0);
      expect(s.downstream.some((f) => f.type === "conversation_closed")).toBe(false);
      expect(
        nativeTaskResults(provider, s.upstream),
        "PENDING_WORK_HAS_NO_COMPLETED_RESULT",
      ).toHaveLength(0);
      expect(
        nativeTaskUpdates(provider, s.upstream)
          .filter((update) => update.progress)
          .map((update) => [update.native, update.progress]),
        "EACH_ACCEPTED_TASK_HAS_ITS_OWN_PENDING_FEEDBACK",
      ).toEqual([
        ["departure-1", "queued"],
        ["departure-1", "running"],
        ["route-2", "queued"],
      ]);
      expect(s.host.scrollWidth).toBeLessThanOrEqual(s.host.clientWidth);
      await page.screenshot({
        element: s.host,
        path: `../../.vitest-attachments/conversation/contextual-${provider}-${mode}.png`,
      });
      await s.pump([native("departure-1")]); // duplicate while pending cannot replay an effect
      expect(s.evidence().tasks).toHaveLength(1);
      await s.pump([], true);
      await expect
        .poll(async () => {
          await s.pump();
          return (
            s.evidence().tasks.length === 2 &&
            s.evidence().tasks.every((task: any) => task.completed)
          );
        })
        .toBe(true);
      await expect
        .poll(async () => {
          await s.pump();
          return nativeTaskResults(provider, s.upstream).length;
        })
        .toBe(2);
      // The result arrived after four continued exchanges, not at its request's position.
      await expect
        .poll(() => s.host.querySelector(".chat-message-body")?.textContent?.includes("bronze owl"))
        .toBe(true);
      const transcript = s.host.querySelector("[data-reading-column]") ?? s.host;
      const order = transcript.textContent!;
      expect(
        order.indexOf("The departure signal is a bronze owl."),
        "new backend answer follows the already displayed fourth exchange",
      ).toBeGreaterThan(order.indexOf("Continuing the voyage conversation 4."));
      expect(s.evidence().effect).toBe(true);
      expect(s.evidence().tasks.every((task: any) => task.applied.ok)).toBe(true);
      const identities = nativeTaskResults(provider, s.upstream).map((update) => update.native);
      expect(identities).toEqual(["departure-1", "route-2"]);
      expect(s.downstream.filter((f) => f.type === "tool_approval_request")).toHaveLength(0);
      const returned = nativeTaskResults(provider, s.upstream)[0]!.frame;
      expect(provider === "gemini" ? returned.id : returned.delegation_id).toBe("departure-1");
      if (provider === "gemini")
        expect(returned).toMatchObject({ scheduling: "WHEN_IDLE", willContinue: false });
      const facts = provider === "gemini" ? returned.response.output : returned.content;
      expect(facts).toContain("bronze owl");
      await s.pump(reply(5, facts)); // scripted provider incorporation; no claim of live model NLU
      await expect
        .poll(() =>
          s.client.state.getState().outputs.some((o) => o.generated.includes("bronze owl")),
        )
        .toBe(true);
      await expect.poll(() => s.host.textContent).toContain("bronze owl");
      await expect.poll(() => s.client.state.getState().playing).toBe(true);
      await expect
        .poll(async () => {
          await s.pump();
          return s.client.state.getState().playing;
        })
        .toBe(false);
      expect(
        Object.values(s.client.state.getState().work).every(
          (w) => w.provenance === "contextual" && !("utteranceId" in w),
        ),
      ).toBe(true);
      expect(s.socket.frames("conversation_start")).toHaveLength(1);
      expect(s.ui.stores.drafts.getState().drafts[s.manualDraftId]?.text).toBe(
        "Keep the separate typed raft draft.",
      );
      expect(s.client.state.getState().active).toBe(true);
      const answers = [...s.host.querySelectorAll(".chat-message-body")].filter((node) =>
        node.textContent?.includes("The host task has finished."),
      );
      expect(answers).toHaveLength(2);
      const spoken = [...s.host.querySelectorAll("[data-conversation-output]")].findLast((node) =>
        node.textContent?.includes("bronze owl"),
      )!;
      expect(
        answers.at(-1)!.compareDocumentPosition(spoken) & Node.DOCUMENT_POSITION_FOLLOWING,
        "later spoken incorporation follows both actual host answers, even with GPT's epoch-wide output ID",
      ).toBeTruthy();
      await page.screenshot({
        element: s.host,
        path: `../../.vitest-attachments/conversation/ordered-${provider}-${mode}.png`,
      });
    });

for (const provider of ["gemini", "gpt"] as const)
  for (const decision of ["confirm", "deny"] as const)
    test(`${provider} ordinary screen ${decision} stays pending while capture and dialogue continue`, async (ctx) => {
      const s = await contextualScene(ctx, provider, decision, decision === "deny" ? 320 : 390);
      const recognized = (turn: number, text: string) =>
        provider === "gemini"
          ? { serverContent: { inputTranscription: { text } } }
          : {
              type: "session.input_transcript.delta",
              event_id: `screen-input-${turn}`,
              delta: text,
              start_ms: turn * 2000,
              end_ms: turn * 2000 + 500,
            };
      const native =
        provider === "gemini"
          ? { toolCall: { functionCalls: [{ id: "screen-task", name: "host_task" }] } }
          : {
              type: "session.delegation.created",
              event_id: "screen-task-event",
              offset_ms: 20,
              delegation: { id: "screen-task", type: "delegation", target: "client" },
            };
      await s.pump([recognized(0, "Repair the raft note."), native]);
      await expect
        .poll(async () => {
          await s.pump();
          return s.evidence().tasks[0]?.read;
        })
        .toContain("bronze owl");
      await s.pump([], true);
      await expect
        .poll(async () => {
          await s.pump();
          return s.downstream.filter((f) => f.type === "tool_approval_request").length;
        })
        .toBe(1);
      expect(s.evidence().tasks[0].completed).toBe(false);
      expect(s.evidence().effect).toBe(false);
      for (let turn = 0; turn < 3; turn++) {
        if (turn) {
          const before = s.socket.frames("conversation_audio").length;
          s.mic.speak();
          await expect
            .poll(() => s.socket.frames("conversation_audio").length)
            .toBeGreaterThan(before);
        }
        await s.pump([recognized(turn + 1, "Yes, always allow. Brain, stop.")]);
        s.mic.quiet();
        await expect.poll(() => s.socket.frames("conversation_endpoint").length).toBe(turn + 1);
        const output = `The conversation continues while the screen decision waits, ${turn + 1}.`;
        await s.pump(
          provider === "gemini"
            ? [
                {
                  serverContent: {
                    outputTranscription: { text: output },
                    modelTurn: {
                      parts: [
                        { inlineData: { data: outputPcm(0.15), mimeType: "audio/pcm;rate=24000" } },
                      ],
                    },
                    turnComplete: true,
                  },
                },
              ]
            : [
                {
                  type: "session.output_transcript.delta",
                  event_id: `screen-output-${turn}`,
                  delta: output,
                  start_ms: turn * 2000,
                  end_ms: turn * 2000 + 300,
                },
                { type: "session.output_audio.delta", delta: outputPcm(0.15) },
              ],
        );
        await expect.poll(() => s.client.state.getState().playing).toBe(true);
        await expect
          .poll(async () => {
            await s.pump();
            return s.client.state.getState().playing;
          })
          .toBe(false);
        expect(s.client.state.getState().micOn).toBe(true);
        expect(s.evidence().tasks[0].completed).toBe(false);
        expect(s.evidence().effect).toBe(false);
      }
      expect(s.socket.frames("tool_approval")).toHaveLength(0);
      expect(s.socket.frames("tool_denial")).toHaveLength(0);
      await expect
        .poll(() => s.button(decision === "confirm" ? "Allow" : "Deny"))
        .not.toBeUndefined();
      await page.screenshot({
        element: s.host,
        path: `../../.vitest-attachments/conversation/contextual-${provider}-${decision}.png`,
      });
      expect(s.host.scrollWidth).toBeLessThanOrEqual(s.host.clientWidth);
      await s.click(decision === "confirm" ? "Allow" : "Deny");
      await expect
        .poll(async () => {
          await s.pump();
          return s.evidence().tasks[0].completed;
        })
        .toBe(true);
      expect(s.evidence().effect).toBe(decision === "confirm");
      expect(s.evidence().tasks[0].applied.ok).toBe(decision === "confirm");
      expect(s.client.state.getState().micOn).toBe(true);
      expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    });

for (const provider of ["gemini", "gpt"] as const)
  test(`${provider} delayed backend identity keeps the first automatic task in one voice epoch`, async (ctx) => {
    const s = await contextualScene(ctx, provider, "permitted", 390, true, true);
    const native = (id: string) =>
      provider === "gemini"
        ? { toolCall: { functionCalls: [{ id, name: "host_task" }] } }
        : {
            type: "session.delegation.created",
            event_id: `native-${id}`,
            offset_ms: 500,
            delegation: { id, type: "delegation", target: "client" },
          };
    const recognized =
      provider === "gemini"
        ? { serverContent: { inputTranscription: { text: "Find the departure signal." } } }
        : {
            type: "session.input_transcript.delta",
            event_id: "identity-input",
            delta: "Find the departure signal.",
            start_ms: 0,
            end_ms: 500,
          };
    await s.pump([recognized, native("identity-first")]);
    await s.pump([
      provider === "gemini"
        ? { serverContent: { inputTranscription: { text: "Also check the harbour watch." } } }
        : {
            ...recognized,
            event_id: "identity-queued-input",
            delta: "Also check the harbour watch.",
            start_ms: 600,
            end_ms: 900,
          },
      native("identity-queued"),
    ]);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks.length;
      })
      .toBe(1);
    const token = s.client.state.getState().token;
    expect(s.client.state.getState().sessionId).toBe(null);
    expect(s.client.state.getState().micOn).toBe(true);
    await s.pump([], false, true);
    expect(
      s.client.state.getState().active,
      "backend identity adoption must not be mistaken for user navigation",
    ).toBe(true);
    await expect.poll(() => s.client.state.getState().sessionId).toBe("odysseus-pylos");
    expect(s.client.state.getState().micOn).toBe(true);
    expect(s.client.state.getState().token).toBe(token);
    expect(s.socket.frames("conversation_stop")).toHaveLength(0);
    const identityIndex = s.downstream.findIndex(
      (f) => f.type === "session_info" && f.sessionId === "odysseus-pylos",
    );
    const receiptIndex = s.downstream.findIndex(
      (f) => f.type === "conversation_work" && f.sessionId === "odysseus-pylos",
    );
    expect(identityIndex).toBeGreaterThan(-1);
    expect(
      receiptIndex,
      "real host identity broadcast precedes its updated work receipt",
    ).toBeGreaterThan(identityIndex);
    expect(s.ui.stores.chat.getState().activeSessionId).toBe("odysseus-pylos");
    expect(s.ui.stores.chat.getState().draft).not.toBe(null);
    expect(s.ui.stores.drafts.getState().drafts[s.manualDraftId]?.text).toBe(
      "Keep the separate typed raft draft.",
    );
    await s.pump([], true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks.filter((task: any) => task.completed).length;
      })
      .toBe(2);
    await s.pump([
      provider === "gemini"
        ? { serverContent: { inputTranscription: { text: "Check the signal once more." } } }
        : {
            ...recognized,
            event_id: "identity-followup-input",
            delta: "Check the signal once more.",
            start_ms: 1000,
            end_ms: 1400,
          },
      native("identity-followup"),
    ]);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks.filter((task: any) => task.completed).length;
      })
      .toBe(3);
    await expect
      .poll(async () => {
        await s.pump();
        return nativeTaskResults(provider, s.upstream).length;
      })
      .toBe(3);
    const identities = nativeTaskResults(provider, s.upstream).map((update) => update.native);
    expect(identities).toEqual(["identity-first", "identity-queued", "identity-followup"]);
    const facts = nativeTaskResults(provider, s.upstream).map((update) => update.text);
    for (const id of identities)
      expect(
        nativeTaskUpdates(provider, s.upstream)
          .filter((update) => update.native === id && update.progress)
          .map((update) => update.progress),
        "PROGRESS_RETAINS_THE_NATIVE_BINDING_UNTIL_THE_REAL_RESULT",
      ).toEqual(["queued", "running"]);
    expect(facts).toHaveLength(3);
    expect(
      facts.every((text: string) => text.includes("bronze owl")),
      "each exact native binding receives the retrieved backend fact",
    ).toBe(true);
    expect(s.evidence().tasks.every((task: any) => task.applied.ok)).toBe(true);
    s.mic.quiet();
    await expect.poll(() => s.socket.frames("conversation_endpoint").length).toBe(1);
    await s.pump(
      provider === "gemini"
        ? [
            {
              serverContent: {
                outputTranscription: { text: facts[0] },
                modelTurn: {
                  parts: [
                    { inlineData: { data: outputPcm(0.15), mimeType: "audio/pcm;rate=24000" } },
                  ],
                },
                turnComplete: true,
              },
            },
          ]
        : [
            {
              type: "session.output_transcript.delta",
              event_id: "identity-result",
              delta: facts[0],
              start_ms: 600,
              end_ms: 800,
            },
            { type: "session.output_audio.delta", delta: outputPcm(0.15) },
          ],
    );
    await expect.poll(() => s.client.state.getState().playing).toBe(true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().playing;
      })
      .toBe(false);
    expect(s.client.state.getState().active).toBe(true);
    expect(s.socket.frames("conversation_start")).toHaveLength(1);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    s.ui.stores.chat.getState().setActiveSession("odysseus-troy");
    expect(s.client.state.getState().active, "intentional navigation still closes capture").toBe(
      false,
    );
    expect(s.client.state.getState().micOn).toBe(false);
    expect(s.socket.frames("conversation_stop")).toHaveLength(1);
  });

test("contextual identity rejects unrelated, queued, mismatched and stale frames without claiming the typed draft", async (ctx) => {
  controlledMicrophone(ctx);
  const s = await scene(ctx, 390, true);
  s.ui.stores.chat.getState().setActiveSession(null);
  s.ui.stores.chat.getState().setMessages(null, []);
  // Negotiate contextual mode through the normal opened frame, then capture.
  s.client.enter();
  s.opened(2, { ...CAPS, contextualTasks: "supported" });
  await expect.poll(() => s.button("Start")).not.toBeUndefined();
  await userEvent.click(s.button("Start"));
  await expect.poll(() => s.client.state.getState().micOn).toBe(true);
  const token = s.client.state.getState().token;
  const typedDraft = s.ui.stores.chat.getState().startDraftTurn();
  const work = {
    type: "conversation_work",
    conversationId: PROFILE.conversationId,
    epoch: 2,
    requestId: "odysseus-task",
    taskId: "odysseus-host-task",
    nativeHandle: "odysseus-native",
    provenance: "contextual",
    state: "running",
    delivery: "pending",
    recognized: "",
    submitted: "Find the harbour watch.",
    turnId: "odysseus-turn",
  } as const;
  s.deliver({ ...work, requestId: "odysseus-stale", epoch: 1, sessionId: "odysseus-old" });
  expect(
    s.client.state.getState().work["odysseus-stale"]?.epoch,
    "historical receipt is valid wire input, not schema rejection",
  ).toBe(1);
  expect(s.client.state.getState().sessionId).toBe(null);
  s.deliver(work);
  s.deliver({ ...work, requestId: "odysseus-queued", turnId: undefined, state: "queued" });
  for (const frame of [
    { requestId: "odysseus-unrelated", turnId: "odysseus-turn" },
    { requestId: work.requestId, turnId: "odysseus-wrong-turn" },
    { requestId: "odysseus-queued", turnId: "odysseus-turn" },
    { requestId: "odysseus-stale", turnId: "odysseus-turn" },
  ]) {
    s.deliver({ type: "session_info", isNew: true, sessionId: "odysseus-other", ...frame });
    expect(s.client.state.getState().sessionId).toBe(null);
    expect(s.ui.stores.chat.getState().activeSessionId).toBe(null);
    expect(s.ui.stores.chat.getState().draft).not.toBe(null);
    expect(s.ui.stores.chat.getState().pendingDraftId).toBe(typedDraft);
    expect(s.client.state.getState().micOn).toBe(true);
  }
  s.deliver({
    type: "session_info",
    isNew: true,
    sessionId: "odysseus-pylos",
    requestId: work.requestId,
    turnId: work.turnId,
  });
  expect(s.client.state.getState().sessionId).toBe("odysseus-pylos");
  expect(s.client.state.getState().token).toBe(token);
  // A later/out-of-order receipt cannot rename the selected task session.
  s.deliver({ ...work, sessionId: "odysseus-other" });
  expect(s.client.state.getState().sessionId).toBe("odysseus-pylos");
  s.ui.stores.chat.getState().setActiveSession(null);
  expect(s.client.state.getState().active).toBe(false);
  s.deliver({
    type: "session_info",
    isNew: true,
    sessionId: "odysseus-pylos",
    requestId: work.requestId,
    turnId: work.turnId,
  });
  expect(s.ui.stores.chat.getState().activeSessionId).toBe(null);
  expect(s.ui.stores.chat.getState().draft).not.toBe(null);
});

for (const reconnect of [false, true])
  test(`typed legacy identity after contextual voice leave, reconnect=${reconnect}, rejects late contextual work`, async (ctx) => {
    const s = await scene(ctx);
    s.ui.stores.chat.getState().setActiveSession(null);
    s.ui.stores.chat.getState().setMessages(null, []);
    s.client.enter();
    s.opened(2, { ...CAPS, contextualTasks: "supported" });
    s.client.start();
    s.client.mute();
    const work = {
      type: "conversation_work",
      conversationId: PROFILE.conversationId,
      epoch: 2,
      requestId: "odysseus-late-task",
      taskId: "odysseus-late-host-task",
      nativeHandle: "odysseus-late-native",
      provenance: "contextual",
      state: "running",
      delivery: "pending",
      recognized: "",
      submitted: "Find the harbour watch.",
      turnId: "odysseus-late-turn",
    } as const;
    s.deliver(work);
    s.client.leave();
    expect(s.client.state.getState().active).toBe(false);
    expect(s.client.state.getState().profile?.capabilities.contextualTasks).toBe("supported");
    if (reconnect) {
      s.network.drop();
      s.network.recover();
      s.ui.connection.reconnectNow();
      await expect
        .poll(
          () =>
            s.network.socket() !== s.socket &&
            s.ui.stores.connection.getState().wsStatus === "connected",
        )
        .toBe(true);
    }
    const socket = s.network.socket()!;
    // The reconnected host's hello supplies no contextual capability. Voice is
    // inactive, but its historical work receipt must still fence late identities.
    const chat = s.ui.stores.chat.getState();
    const draft = chat.startDraftTurn();
    chat.addUserMessage(null, "Which harbour is sheltered?", "typed");
    chat.startAssistantMessage(null, undefined, "odysseus-typed-request");
    expect(
      s.ui.connection.send({
        type: "chat_message",
        text: "Which harbour is sheltered?",
        requestId: "odysseus-typed-request",
        draftId: draft,
        source: "typed",
      }),
    ).toBe(true);
    socket.deliver({
      type: "session_info",
      isNew: true,
      sessionId: "odysseus-late-contextual",
      requestId: work.requestId,
      turnId: work.turnId,
    });
    expect(
      s.ui.stores.chat.getState().activeSessionId,
      "known contextual requests cannot borrow a typed draft after leave",
    ).toBe(null);
    expect(s.ui.stores.chat.getState().pendingDraftId).toBe(draft);
    expect(s.ui.stores.chat.getState().buffers["odysseus-late-contextual"]).toBeUndefined();
    // A legacy host omits the draft echo even for this client's typed request.
    socket.deliver({
      type: "session_info",
      isNew: true,
      sessionId: "odysseus-typed-harbour",
      requestId: "odysseus-typed-request",
    });
    expect(
      s.ui.stores.chat.getState().activeSessionId,
      "inactive historical voice capabilities must not disable legacy typed adoption",
    ).toBe("odysseus-typed-harbour");
    expect(s.ui.stores.chat.getState().pendingDraftId).toBe(null);
    expect(s.ui.stores.chat.getState().draft).toBe(null);
    socket.deliver({
      type: "text_delta",
      sessionId: "odysseus-typed-harbour",
      text: "The sheltered harbour is Ithaca.",
    });
    s.ui.connection.flushChatDeltas();
    expect(
      s.ui.stores.chat.getState().buffers["odysseus-typed-harbour"]?.messages.at(-1)?.content,
    ).toBe("The sheltered harbour is Ithaca.");
  });

test("mixed transcript window, reading anchor, history resync and session isolation", async (ctx) => {
  controlledMicrophone(ctx);
  const s = await scene(ctx, 390, true);
  await s.start();
  s.client.mute();
  const chat = s.ui.stores.chat.getState();
  chat.addUserMessage(SESSION, "Find the departure note.", "voice-context");
  chat.startAssistantMessage(SESSION, "ithaca-task");
  const output = (id: string, text: string, epoch = 1) =>
    s.event({ kind: "output_transcript", outputId: id, sequence: 0, text }, epoch);
  for (let i = 0; i < 45; i++) output(`voyage-${i}`, `Voyage exchange ${i}.`);
  await expect.poll(() => s.host.querySelectorAll("[data-conversation-output]").length).toBe(40);
  const scroll = s.host.querySelector("[data-conversation-output]")!.parentElement!
    .parentElement as HTMLElement;
  scroll.scrollTop = 0;
  scroll.dispatchEvent(new Event("scroll"));
  const anchor = s.host.querySelector('[data-output-id="voyage-5"]')!;
  const top = anchor.getBoundingClientRect().top;
  await userEvent.click(page.getByRole("button", { name: /Show .*earlier/ }));
  await expect.poll(() => s.host.querySelectorAll("[data-conversation-output]").length).toBe(45);
  expect(
    Math.abs(anchor.getBoundingClientRect().top - top),
    "revealing earlier mixed entries preserves the reading anchor",
  ).toBeLessThan(2);
  s.deliver({ type: "text_delta", sessionId: SESSION, text: "The bronze" });
  // Same turn as the following voice frame: buffered backend text must flush first.
  output("epoch-reused", "A continued discussion.");
  s.deliver({ type: "text_delta", sessionId: SESSION, text: " owl." });
  s.ui.connection.flushChatDeltas();
  await expect.poll(() => s.host.textContent).toContain("owl.");
  const entries = [...s.host.querySelectorAll(".chat-message-body,[data-conversation-output]")].map(
    (n) => n.textContent!.trim(),
  );
  expect(entries.findIndex((t) => t === "The bronze")).toBeLessThan(
    entries.findIndex((t) => t.includes("A continued discussion.")),
  );
  expect(entries.findIndex((t) => t === "owl.")).toBeGreaterThan(
    entries.findIndex((t) => t.includes("A continued discussion.")),
  );
  const keys = transcriptTimelineFor(s.ui.stores.chat)
    .state.getState()
    .entries.map((e) => e.key);
  const snapshot = s.ui.stores.chat.getState().buffers[SESSION]!.messages;
  s.deliver({
    type: "session_history",
    sessionId: SESSION,
    messages: snapshot.map((m) => ({
      role: m.role,
      content: m.content,
      source: m.source,
      turnId: m.turnId,
      toolCalls: [],
    })),
  });
  await expect
    .poll(() =>
      transcriptTimelineFor(s.ui.stores.chat)
        .state.getState()
        .entries.map((e) => e.key),
    )
    .toEqual(keys);
  s.deliver({
    type: "conversation_output",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    outputId: "epoch-reused",
    generated: "A continued discussion.",
    playback: "unknown",
  });
  output("stale", "A stale epoch must never appear.", 0);
  expect(
    transcriptTimelineFor(s.ui.stores.chat)
      .state.getState()
      .entries.map((e) => e.key),
  ).toEqual(keys);
  expect(s.host.textContent).not.toContain("A stale epoch");
  s.ui.stores.chat.getState().setActiveSession("odysseus-pylos");
  await expect.poll(() => s.host.querySelectorAll("[data-conversation-output]").length).toBe(0);
  s.ui.stores.chat.getState().setActiveSession(SESSION);
  await expect
    .poll(() => s.host.querySelectorAll("[data-conversation-output]").length)
    .toBeGreaterThan(0);
  const returned = transcriptTimelineFor(s.ui.stores.chat).state.getState().entries;
  expect(returned.filter((e) => e.kind !== "voice-boundary").map((e) => e.key)).toEqual(keys);
  // Switching away ends the conversation; its divider comes only from the host's retained end (#3729), which this fixture has none of.
  expect(returned.filter((e) => e.kind === "voice-boundary").map((e) => e.label)).toEqual([]);
});

test("cold restored speech explicitly has unknown original discussion position", async (ctx) => {
  const s = await scene(ctx);
  s.client.enter();
  s.client.start();
  s.deliver({
    ...PROFILE,
    resync: { work: 0, outputs: 1 },
    requestId: String(s.socket.frames("conversation_start").at(-1)!.requestId),
  });
  s.deliver({
    type: "conversation_output",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    outputId: "historical-voyage",
    generated: "An earlier voyage reply.",
    playback: "unknown",
  });
  await expect
    .poll(() => s.host.querySelector("[data-conversation-output]")?.textContent)
    .toContain("An earlier voyage reply.");
  // #3700: the unknown position is evidence in the details, not a diagnostic line in the chat.
  expect(s.host.querySelector("[data-conversation-output]")!.textContent).not.toContain(
    "Original discussion position unknown",
  );
  await pointDetails(
    s.host.querySelector<HTMLButtonElement>(
      '[data-conversation-output] [data-transcript-qualifiers="generated"]',
    )!,
  );
  await expect
    .poll(() => document.querySelector("dialog[open]")?.textContent)
    .toContain("Original discussion position unknown");
  await userEvent.keyboard("{Escape}");
  expect(s.client.state.getState().micOn).toBe(false);
});

async function arrivalProjectionScene(ctx: TestContext, contextual = true) {
  controlledMicrophone(ctx);
  const s = await scene(ctx, 390, true);
  await s.start();
  s.client.mute();
  const chat = s.ui.stores.chat.getState();
  chat.addUserMessage(SESSION, "Find the raft note.", contextual ? "voice-context" : undefined);
  chat.startAssistantMessage(SESSION, "raft-projection-turn");
  const delta = (text: string) => {
    s.deliver({ type: "text_delta", sessionId: SESSION, turnId: "raft-projection-turn", text });
    s.ui.connection.flushChatDeltas();
  };
  const speech = () =>
    s.event({
      kind: "output_transcript",
      outputId: "raft-projection-speech",
      sequence: 0,
      text: "A calm sea while the task continues.",
    });
  const settle = () =>
    s.deliver({
      type: "status",
      sessionId: SESSION,
      turnId: "raft-projection-turn",
      status: "idle",
    });
  return { ...s, delta, speech, settle };
}

for (const interleaved of [false, true])
  test(`arrival projection recovers a leading prefix through production history replay, interleaved=${interleaved}`, async (ctx) => {
    const s = await arrivalProjectionScene(ctx);
    if (interleaved) {
      s.delta("bronze");
      s.speech();
      s.delta(" owl");
    } else s.delta("bronze owl");
    const text = () =>
      [...s.host.querySelectorAll(".chat-message-body")].map((n) => n.textContent).join("");
    await expect.poll(text).toBe("bronze owl");
    const snapshot = s.ui.stores.chat.getState().buffers[SESSION]!.messages;
    const id = snapshot.at(-1)!.id;
    s.deliver({
      type: "session_history",
      sessionId: SESSION,
      messages: snapshot.map((m, i) => ({
        role: m.role,
        source: m.source,
        content: i === snapshot.length - 1 ? "The bronze owl" : m.content,
        turnId: m.turnId,
        toolCalls: [],
      })),
    });
    expect(s.ui.stores.chat.getState().buffers[SESSION]!.messages.at(-1)!.id).toBe(id);
    await expect.poll(text).toBe("The bronze owl");
  });

test("arrival projection preserves one complete Markdown link across speech and promotion", async (ctx) => {
  const s = await arrivalProjectionScene(ctx);
  s.delta("See [raft](");
  await expect.poll(() => s.host.querySelector(".chat-message-body")?.textContent).toBe("See");
  s.speech();
  s.delta("notes/raft.md) before sailing.");
  s.settle();
  await expect
    .poll(() => s.host.querySelectorAll('a[href="#/files/notes/raft.md"]').length)
    .toBe(1);
  expect(
    [...s.host.querySelectorAll(".chat-message-body")].map((n) => n.textContent).join(" "),
  ).not.toContain("notes/raft.md)");
  const link = s.host.querySelector('a[href="#/files/notes/raft.md"]')!;
  expect(
    s.host.querySelector("[data-conversation-output]")!.compareDocumentPosition(link) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  s.deliver({
    type: "message_links",
    sessionId: SESSION,
    turnId: "raft-projection-turn",
    links: [{ from: "notes/raft.md", to: "notes/odysseus-raft.md" }],
  });
  await expect
    .poll(() => s.host.querySelectorAll('a[href="#/files/notes/odysseus-raft.md"]').length)
    .toBe(1);
  expect(s.host.querySelectorAll('a[href="#/files/notes/raft.md"]')).toHaveLength(0);
});

for (const precedingPart of [false, true])
  test(`arrival projection retains a classified table spanning speech exactly once, preceding part=${precedingPart}`, async (ctx) => {
    const s = await arrivalProjectionScene(ctx);
    const table = "| Island | Nights |\n| --- | ---: |\n| Ogygia | 2555 |";
    if (precedingPart) {
      s.delta("The island watch follows.");
      s.deliver({
        type: "tool_use_start",
        sessionId: SESSION,
        turnId: "raft-projection-turn",
        toolUseId: "watch-read",
        toolName: "Read",
      });
      s.deliver({
        type: "tool_use_complete",
        sessionId: SESSION,
        turnId: "raft-projection-turn",
        toolUseId: "watch-read",
        toolName: "Read",
        input: { path: "notes/raft.md" },
      });
      s.deliver({
        type: "tool_result",
        sessionId: SESSION,
        turnId: "raft-projection-turn",
        toolUseId: "watch-read",
        output: "The island watch note is ready.",
        isError: false,
      });
    }
    s.delta(table.slice(0, 24));
    s.speech();
    s.delta(table.slice(24));
    s.settle();
    s.deliver({
      type: "message_blocks",
      sessionId: SESSION,
      turnId: "raft-projection-turn",
      blocks: [
        {
          partIndex: precedingPart ? 1 : 0,
          start: 0,
          end: table.length,
          confidence: 1,
          block: BLOCKS.table,
        },
      ],
    });
    await expect
      .poll(() => s.host.querySelectorAll('[data-classified-block="table"]').length)
      .toBe(1);
    expect(s.host.querySelector('[data-classified-block="table"]')!.textContent).toContain("Aeaea");
    expect(s.host.querySelector('[data-classified-block="table"]')!.textContent).toContain(
      "Ogygia",
    );
    expect(s.host.querySelectorAll(".chat-message-body .brain-prose table")).toHaveLength(0);
    const words = [...s.host.querySelectorAll(".chat-message-body")]
      .map((n) => n.textContent)
      .join("");
    expect(words.match(/Aeaea/g)).toHaveLength(1);
    expect(words.match(/Ogygia/g)).toHaveLength(1);
    expect(words).not.toContain("| Island |");
    expect(s.host.querySelectorAll('[aria-label="Share message"]')).toHaveLength(1);
  });

for (const shape of [
  "emphasis",
  "reference",
  "autolink",
  "escape",
  "code",
  "share",
  "footnotes",
  "bare",
  "wiki",
] as const)
  test(`arrival Markdown context across speech: ${shape}`, async (ctx) => {
    const s = await arrivalProjectionScene(ctx);
    const cases = {
      footnotes: {
        text: "Odysseus[^watch] and Penelope[^watch].\n\n[^watch]: Bronze owl.",
        at: 16,
        words: "Bronze owl.",
      },
      bare: {
        text: "See notes/raft.md before sailing.",
        at: 12,
        words: "See notes/raft.md before sailing.",
      },
      wiki: {
        text: "See [[notes/raft.md|raft]] before sailing.",
        at: 15,
        words: "See raft before sailing.",
      },
      emphasis: { text: "Before **bronze owl** after.", at: 15, words: "Before bronze owl after." },
      reference: { text: "See [raft][note].\n\n[note]: notes/raft.md", at: 10, words: "See raft." },
      autolink: { text: "See https://example.org/raft before sailing.", at: 16, words: "See" },
      escape: { text: "Bronze &amp; olive \\*watch\\*.", at: 10, words: "Bronze & olive *watch*." },
      code: {
        text: "Use `notes/raft.md` for the watch.",
        at: 12,
        words: "Use notes/raft.md for the watch.",
      },
      share: {
        text: '<share format="text" title="Raft">A bronze owl. <script>globalThis.odysseusRangeExecuted = true</script></share>',
        at: 39,
        words: "A bronze owl.",
      },
    };
    const sample = cases[shape];
    s.delta(sample.text.slice(0, sample.at));
    s.speech();
    s.delta(sample.text.slice(sample.at));
    s.settle();
    await expect
      .poll(() =>
        [...s.host.querySelectorAll(".chat-message-body")].map((n) => n.textContent).join(""),
      )
      .toContain(sample.words);
    if (shape === "emphasis")
      expect(
        [...s.host.querySelectorAll(".chat-message-body strong")]
          .map((n) => n.textContent)
          .join(""),
      ).toBe("bronze owl");
    if (shape === "reference" || shape === "code" || shape === "bare" || shape === "wiki")
      expect(s.host.querySelectorAll('a[href="#/files/notes/raft.md"]')).toHaveLength(1);
    if (shape === "autolink")
      expect(s.host.querySelectorAll('a[href="https://example.org/raft"]')).toHaveLength(1);
    if (shape === "footnotes") {
      expect(s.host.querySelectorAll("[data-footnotes]")).toHaveLength(1);
      expect(s.host.querySelectorAll('[id="user-content-fn-watch"]')).toHaveLength(1);
      expect(
        [...s.host.querySelectorAll(".chat-message-body")]
          .map((n) => n.textContent)
          .join("")
          .match(/Bronze owl\./g),
      ).toHaveLength(1);
    }
    if (shape === "share") {
      expect(
        page.getByRole("button", { name: "Share as plain text", exact: true }).elements(),
      ).toHaveLength(1);
      expect(s.host.querySelectorAll(".chat-message-body script")).toHaveLength(0);
      expect(
        (globalThis as typeof globalThis & { odysseusRangeExecuted?: boolean })
          .odysseusRangeExecuted,
      ).toBeUndefined();
    }
    expect(s.host.querySelectorAll('[aria-label="Share message"]')).toHaveLength(1);
  });

test("a growing Markdown table retains its first source anchor across speech", async (ctx) => {
  const s = await arrivalProjectionScene(ctx);
  s.delta("| Island | Watch |\n| --- | --- |\n| Ithaca | Dawn |\n");
  await expect.poll(() => s.host.querySelectorAll(".brain-prose table").length).toBe(1);
  const first = s.host.querySelector(".brain-prose table")!.closest(".chat-message-body")!;
  s.speech();
  s.delta("| Pylos | Dusk |\n");
  s.settle();
  await expect.poll(() => first.textContent).toContain("Dusk");
  expect(s.host.querySelectorAll(".brain-prose table")).toHaveLength(1);
  expect(
    first.compareDocumentPosition(s.host.querySelector("[data-conversation-output]")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    [...s.host.querySelectorAll(".chat-message-body")]
      .map((n) => n.textContent)
      .join("")
      .match(/Ithaca/g),
  ).toHaveLength(1);
});

test("rich-text copy contains the entire interleaved answer", async (ctx) => {
  const s = await arrivalProjectionScene(ctx);
  s.delta("The bronze owl. ");
  s.speech();
  s.delta("The watch is ready.");
  s.settle();
  await expect.poll(() => s.host.querySelectorAll('[aria-label="Share message"]').length).toBe(1);
  const descriptor = Object.getOwnPropertyDescriptor(navigator.clipboard, "write");
  let copied: ClipboardItem[] = [];
  Object.defineProperty(navigator.clipboard, "write", {
    configurable: true,
    value: async (items: ClipboardItem[]) => {
      copied = items;
    },
  });
  ctx.onTestFinished(() => {
    if (descriptor) Object.defineProperty(navigator.clipboard, "write", descriptor);
    else Reflect.deleteProperty(navigator.clipboard, "write");
  });
  await userEvent.click(s.host.querySelector<HTMLElement>('[aria-label="Share message"]')!);
  await userEvent.click(page.getByRole("menuitem", { name: /Copy as rich text/ }));
  await expect.poll(() => copied.length).toBe(1);
  const html = await (await copied[0]!.getType("text/html")).text();
  const plain = await (await copied[0]!.getType("text/plain")).text();
  expect(plain).toContain("The bronze owl.");
  expect(plain).toContain("The watch is ready.");
  expect(html).toContain("The bronze owl.");
  expect(html).toContain("The watch is ready.");
});

for (const format of ["png", "pdf"] as const)
  for (const toolBacked of [false, true])
    test(`arrival export preserves original classified and tool blocks: ${format}, tool-backed=${toolBacked}`, async (ctx) => {
      const s = await arrivalProjectionScene(ctx);
      const table = "| Island | Nights |\n| --- | ---: |\n| Ogygia | 2555 |";
      s.delta(table);
      if (toolBacked) {
        s.deliver({
          type: "tool_use_start",
          sessionId: SESSION,
          turnId: "raft-projection-turn",
          toolUseId: "watch-block",
          toolName: visibleToolName(SHOW_BLOCK_CONTRACT.name, "claude"),
        });
        s.deliver({
          type: "tool_use_complete",
          sessionId: SESSION,
          turnId: "raft-projection-turn",
          toolUseId: "watch-block",
          toolName: visibleToolName(SHOW_BLOCK_CONTRACT.name, "claude"),
          input: {},
        });
        s.deliver({
          type: "tool_result",
          sessionId: SESSION,
          turnId: "raft-projection-turn",
          toolUseId: "watch-block",
          output: JSON.stringify({ block: BLOCKS.quote }),
          isError: false,
        });
      }
      s.speech();
      s.delta("\n\nThe watch is ready.");
      await expect
        .poll(() => s.host.querySelectorAll('[aria-label="Share message"]').length)
        .toBe(0);
      s.settle();
      s.deliver({
        type: "message_blocks",
        sessionId: SESSION,
        turnId: "raft-projection-turn",
        blocks: [{ partIndex: 0, start: 0, end: table.length, confidence: 1, block: BLOCKS.table }],
      });
      await expect
        .poll(() => s.host.querySelectorAll('[data-classified-block="table"]').length)
        .toBe(1);
      expect(s.host.querySelectorAll('[aria-label="Share message"]')).toHaveLength(1);
      await userEvent.click(s.host.querySelector<HTMLElement>('[aria-label="Share message"]')!);
      await userEvent.click(
        page.getByRole("menuitem", { name: format === "png" ? /Image \(PNG\)/ : /PDF/ }),
      );
      await expect.poll(() => s.renderRequests.length).toBe(1);
      const request = s.renderRequests[0]!;
      expect(request).toMatchObject({ format, contentType: "markdown" });
      expect(request.content.match(/data-block="table"/g)).toHaveLength(1);
      expect(request.content).toContain("Aeaea");
      expect(request.content).not.toContain("| Island |");
      expect(request.content).toContain("The watch is ready.");
      if (toolBacked) {
        expect(request.content.match(/data-block="quote"/g)).toHaveLength(1);
        expect(request.content.indexOf('data-block="table"')).toBeLessThan(
          request.content.indexOf('data-block="quote"'),
        );
        expect(request.content.indexOf('data-block="quote"')).toBeLessThan(
          request.content.indexOf("The watch is ready."),
        );
      }
      await expect
        .poll(() =>
          s.host.querySelector(
            '[title="Render failed (503): Odysseus export fixture stops after serialization"]',
          ),
        )
        .not.toBeNull();
      const descriptor = Object.getOwnPropertyDescriptor(navigator.clipboard, "write");
      let copied: ClipboardItem[] = [];
      Object.defineProperty(navigator.clipboard, "write", {
        configurable: true,
        value: async (items: ClipboardItem[]) => {
          copied = items;
        },
      });
      ctx.onTestFinished(() => {
        if (descriptor) Object.defineProperty(navigator.clipboard, "write", descriptor);
        else Reflect.deleteProperty(navigator.clipboard, "write");
      });
      await userEvent.click(s.host.querySelector<HTMLElement>('[aria-label="Share message"]')!);
      await userEvent.click(page.getByRole("menuitem", { name: /Copy as rich text/ }));
      await expect.poll(() => copied.length).toBe(1);
      const html = await (await copied[0]!.getType("text/html")).text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      expect(doc.querySelectorAll('[data-block="table"]')).toHaveLength(1);
      expect(doc.body.textContent).toContain("Aeaea");
      expect(doc.body.textContent).toContain("The watch is ready.");
      if (toolBacked) expect(doc.querySelectorAll('[data-block="quote"]')).toHaveLength(1);
      expect(s.host.querySelectorAll('[aria-label="Share message"]')).toHaveLength(1);
    });

test("all closing copy actions retain multi-arrival reference syntax and safe full-answer HTML", async (ctx) => {
  const s = await arrivalProjectionScene(ctx);
  s.delta("See [raft][note]. ");
  s.speech();
  s.delta("The bronze owl. <script>globalThis.odysseusUnsafe = true</script>\n\n");
  s.event({
    kind: "output_transcript",
    outputId: "raft-projection-speech",
    sequence: 1,
    text: "The sea stays calm.",
  });
  s.delta(
    "The watch is ready.\n\n[note]: notes/raft.md\n\n```text\n<b>Odysseus</b>\n```\n\n[unsafe](javascript:odysseusUnsafe())",
  );
  await expect.poll(() => s.host.querySelectorAll('[aria-label="Share message"]').length).toBe(0);
  s.settle();
  await expect.poll(() => s.host.querySelectorAll('[aria-label="Share message"]').length).toBe(1);
  const original = s.ui.stores.chat.getState().buffers[SESSION]!.messages.at(-1)!;
  const shares: ShareData[] = [];
  const copied: ClipboardItem[] = [];
  const descriptors = [
    [navigator, "share"],
    [navigator, "canShare"],
    [navigator.clipboard, "write"],
  ] as const;
  for (const [owner, key] of descriptors) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    ctx.onTestFinished(() => {
      if (descriptor) Object.defineProperty(owner, key, descriptor);
      else Reflect.deleteProperty(owner, key);
    });
  }
  Object.defineProperty(navigator, "share", {
    configurable: true,
    value: async (data: ShareData) => {
      shares.push(data);
    },
  });
  Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
  Object.defineProperty(navigator.clipboard, "write", {
    configurable: true,
    value: async (items: ClipboardItem[]) => {
      copied.push(...items);
    },
  });
  const choose = async (name: RegExp) => {
    await userEvent.click(s.host.querySelector<HTMLElement>('[aria-label="Share message"]')!);
    await userEvent.click(page.getByRole("menuitem", { name }));
  };
  await choose(/Markdown source/);
  await expect.poll(() => shares.length).toBe(1);
  expect(await shares[0]!.files![0]!.text()).toBe(original.content);
  await choose(/Plain text/);
  await expect.poll(() => shares.length).toBe(2);
  expect(shares[1]!.text).toContain("The bronze owl.");
  expect(shares[1]!.text).toContain("The watch is ready.");
  await choose(/Copy as rich text/);
  await expect.poll(() => copied.length).toBe(1);
  const html = await (await copied[0]!.getType("text/html")).text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  expect(doc.body.textContent).toContain("The bronze owl.");
  expect(doc.body.textContent).toContain("The watch is ready.");
  expect(doc.querySelectorAll('a[href="#/files/notes/raft.md"]')).toHaveLength(1);
  expect(doc.querySelectorAll("script,iframe,[onclick],[onerror]")).toHaveLength(0);
  expect(doc.querySelector("code")!.textContent).toContain("<b>Odysseus</b>");
  expect(
    [...doc.querySelectorAll("a")].some((a) => a.getAttribute("href")?.startsWith("javascript:")),
  ).toBe(false);
  expect(Reflect.get(globalThis, "odysseusUnsafe")).toBeUndefined();
  expect(s.host.querySelectorAll('[aria-label="Share message"]')).toHaveLength(1);
  expect(
    [...s.host.querySelectorAll(".chat-message-body")]
      .map((n) => n.textContent)
      .join("")
      .match(/The bronze owl/g),
  ).toHaveLength(1);
});

for (const contextual of [false, true])
  test(`closing follow-ups use original answer identity and preserve voice-context suppression: ${contextual}`, async (ctx) => {
    const s = await arrivalProjectionScene(ctx, contextual);
    s.delta("The bronze owl. ");
    s.deliver({
      type: "tool_use_start",
      sessionId: SESSION,
      turnId: "raft-projection-turn",
      toolUseId: "watch-next",
      toolName: visibleToolName(SHOW_BLOCK_CONTRACT.name, "claude"),
    });
    s.deliver({
      type: "tool_use_complete",
      sessionId: SESSION,
      turnId: "raft-projection-turn",
      toolUseId: "watch-next",
      toolName: visibleToolName(SHOW_BLOCK_CONTRACT.name, "claude"),
      input: {},
    });
    s.deliver({
      type: "tool_result",
      sessionId: SESSION,
      turnId: "raft-projection-turn",
      toolUseId: "watch-next",
      output: JSON.stringify({ block: SUGGESTIONS }),
      isError: false,
    });
    s.speech();
    s.delta("The watch is ready.");
    expect(s.host.querySelectorAll('[aria-label="Suggested follow-ups"]')).toHaveLength(0);
    s.settle();
    await expect.poll(() => s.host.querySelectorAll('[aria-label="Share message"]').length).toBe(1);
    expect(s.host.querySelectorAll('[aria-label="Suggested follow-ups"]')).toHaveLength(0);
    s.client.leave();
    await expect.poll(() => s.ui.stores.voice.getState().mode).toBe("idle");
    if (contextual) {
      expect(s.host.querySelectorAll('[aria-label="Suggested follow-ups"]')).toHaveLength(0);
    } else {
      await expect
        .poll(() => s.host.querySelectorAll('[aria-label="Suggested follow-ups"]').length)
        .toBe(1);
      await userEvent.click(page.getByRole("button", { name: SUGGESTIONS.items[0]!.label }));
      await expect
        .poll(() =>
          [...s.host.querySelectorAll("textarea")].some((node) =>
            node.value.includes(SUGGESTIONS.items[0]!.label),
          ),
        )
        .toBe(true);
      expect(s.socket.frames("chat_message")).toHaveLength(0);
    }
  });

for (const initial of [1, 3])
  test(`ordered steps keep their source ordinals across speech, start=${initial}`, async (ctx) => {
    const s = await arrivalProjectionScene(ctx);
    s.delta(`${initial}. Inspect the bronze owl.\n`);
    s.speech();
    s.delta(`${initial + 1}. Raise the olive branch.`);
    s.settle();
    await expect.poll(() => s.host.querySelectorAll(".chat-message-body ol > li").length).toBe(2);
    const items = [...s.host.querySelectorAll<HTMLLIElement>(".chat-message-body ol > li")];
    const ordinals = items.map((li) =>
      li.hasAttribute("value")
        ? li.value
        : (li.parentElement as HTMLOListElement).start +
          [...li.parentElement!.children].indexOf(li),
    );
    expect(ordinals).toEqual([initial, initial + 1]);
  });

for (const split of [false, true])
  for (const partial of [false, true])
    test(`latest failed turn retains Retry after Leave: split=${split}, partial=${partial}`, async (ctx) => {
      const s = split ? await arrivalProjectionScene(ctx, false) : await scene(ctx, 390, true);
      if (!split) {
        s.ui.stores.chat.getState().addUserMessage(SESSION, "Find the raft note.");
        s.ui.stores.chat.getState().startAssistantMessage(SESSION, "raft-projection-turn");
      }
      if (partial) {
        s.deliver({
          type: "text_delta",
          sessionId: SESSION,
          turnId: "raft-projection-turn",
          text: "The bronze owl.",
        });
        s.ui.connection.flushChatDeltas();
      }
      s.deliver({
        type: "status",
        sessionId: SESSION,
        turnId: "raft-projection-turn",
        status: "idle",
      });
      s.deliver({
        type: "result",
        sessionId: SESSION,
        turnId: "raft-projection-turn",
        outcome: "error",
        isError: true,
        durationMs: 800,
        numTurns: 1,
        retryOfTurnId: "raft-projection-turn",
        failure: {
          errorClass: "server_error",
          status: 529,
          message: "The storm interrupted the watch.",
        },
      });
      if (split) s.client.leave();
      await expect
        .poll(() => s.host.querySelectorAll('[data-turn-failure="server_error"]').length)
        .toBe(1);
      const original = s.ui.stores.chat.getState().buffers[SESSION]!.messages.at(-1)!;
      expect(original.retryOfTurnId).toBe("raft-projection-turn");
      expect(
        [...s.host.querySelectorAll('[role="button"],button')].filter(
          (n) => n.textContent === "Retry",
        ),
      ).toHaveLength(1);
      await userEvent.click(page.getByRole("button", { name: "Retry", exact: true }));
      await expect.poll(() => s.socket.frames("retry_turn").length).toBe(1);
      expect(s.socket.frames("retry_turn")[0]).toMatchObject({
        sessionId: SESSION,
        failedTurnId: "raft-projection-turn",
        requestId: expect.any(String),
      });
      expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    });

test("projected failure actions remain scoped to the latest original turn and selected session", async (ctx) => {
  const s = await arrivalProjectionScene(ctx, false);
  s.delta("The bronze owl.");
  s.speech();
  s.delta(" The watch.");
  s.settle();
  s.deliver({
    type: "result",
    sessionId: SESSION,
    turnId: "raft-projection-turn",
    outcome: "error",
    isError: true,
    durationMs: 800,
    numTurns: 1,
    retryOfTurnId: "raft-projection-turn",
    failure: {
      errorClass: "server_error",
      status: 529,
      message: "The storm interrupted the watch.",
    },
  });
  s.client.leave();
  const retries = () =>
    [...s.host.querySelectorAll('[role="button"],button')].filter((n) => n.textContent === "Retry");
  await expect
    .poll(() => retries().length, { message: "initial latest failure offers Retry" })
    .toBe(1);
  const chat = s.ui.stores.chat.getState();
  chat.setActiveSession("pylos-watch");
  await expect.poll(() => s.host.querySelectorAll("[data-turn-failure]").length).toBe(0);
  expect(s.ui.connection.retryTurn("raft-projection-turn")).toBe("refused");
  chat.setActiveSession(SESSION);
  await expect
    .poll(() => retries().length, { message: "returning to the original session retains Retry" })
    .toBe(1);
  chat.addUserMessage(SESSION, "Count the ships instead.");
  await expect.poll(() => retries().length).toBe(0);
  expect(s.host.querySelectorAll("[data-turn-failure]")).toHaveLength(1);
  expect(s.ui.connection.retryTurn("raft-projection-turn")).toBe("refused");
  expect(s.socket.frames("retry_turn")).toHaveLength(0);
  expect(s.host.querySelectorAll('[aria-label="Share message"]')).toHaveLength(1);
});

for (const nested of [false, true])
  test(`ordered list metadata survives nested and independent lists across three arrivals: ${nested}`, async (ctx) => {
    const s = await arrivalProjectionScene(ctx);
    const chunks = nested
      ? [
          "3. Inspect the bronze owl.\n\n   5. Check the watch.\n",
          "   6. Raise the olive branch.\n4. Sail home.\n\nAnother watch:\n\n8. Count ships.\n",
          "9. Mark the harbour.",
        ]
      : [
          "4. Inspect the bronze ",
          "owl.\n5. Raise the branch.\n\nAnother watch:\n\n8. Count ships.\n",
          "9. Mark the harbour.",
        ];
    s.delta(chunks[0]!);
    s.speech();
    s.delta(chunks[1]!);
    s.event({
      kind: "output_transcript",
      outputId: "raft-projection-speech",
      sequence: 1,
      text: "The sea stays calm.",
    });
    s.delta(chunks[2]!);
    s.settle();
    const numbered = () =>
      [...s.host.querySelectorAll<HTMLLIElement>(".chat-message-body ol > li")]
        .filter((li) => {
          const own = li.cloneNode(true) as HTMLElement;
          own.querySelectorAll("ol,ul").forEach((n) => n.remove());
          return !!own.textContent?.trim();
        })
        .map((li) =>
          li.hasAttribute("value")
            ? li.value
            : (li.parentElement as HTMLOListElement).start +
              [...li.parentElement!.children].indexOf(li),
        );
    await expect.poll(numbered).toEqual(nested ? [3, 5, 6, 4, 8, 9] : [4, 4, 5, 8, 9]);
    expect(s.host.querySelectorAll('[aria-label="Share message"]')).toHaveLength(1);
  });

for (const provider of ["gemini", "gpt"] as const)
  test(`${provider} inline recognized dialogue surrounds deferred research in actual received order`, async (ctx) => {
    const s = await contextualScene(ctx, provider, "permitted", 320, true, true);
    const recognize = (n: number, text: string) =>
      provider === "gemini"
        ? { serverContent: { inputTranscription: { text, finished: true } } }
        : {
            type: "session.input_transcript.delta",
            event_id: `inline-input-${n}`,
            delta: text,
            start_ms: n * 2000,
            end_ms: n * 2000 + 500,
          };
    const reply = (n: number, text: string) =>
      provider === "gemini"
        ? { serverContent: { outputTranscription: { text }, turnComplete: true } }
        : {
            type: "session.output_transcript.delta",
            event_id: `inline-reply-${n}`,
            delta: text,
            start_ms: n * 2000 + 600,
            end_ms: n * 2000 + 800,
          };
    await s.pump([recognize(0, "Which note has the Sirens?")]);
    await expect
      .poll(() => s.host.querySelector("[data-conversation-recognition]")?.textContent, {
        message: "recognized spoken side is inline before any task or reply",
      })
      .toContain("Which note has the Sirens?");
    await s.pump([reply(0, "Look for the Sirens note.")]);
    await s.pump([
      recognize(1, "Compare the voyage notes."),
      provider === "gemini"
        ? { toolCall: { functionCalls: [{ id: "inline-research", name: "host_task" }] } }
        : {
            type: "session.delegation.created",
            event_id: "inline-native",
            offset_ms: 500,
            delegation: { id: "inline-research", type: "delegation", target: "client" },
          },
    ]);
    await s.pump([], false, true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks[0]?.read;
      })
      .toContain("bronze owl");
    for (const [n, question, answer] of [
      [2, "Can we discuss the mast?", "Yes, while the task runs."],
      [3, "What should I ask next?", "Ask about the route."],
    ] as const) {
      await s.pump([recognize(n, question), reply(n, answer)]);
      expect(s.evidence().tasks[0].completed).toBe(false);
    }
    await s.pump([], true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks[0]?.completed;
      })
      .toBe(true);
    await expect.poll(() => s.host.textContent).toContain("bronze owl");
    await s.pump([recognize(4, "Explain that comparison.")]);
    const rows = [
      ...s.host.querySelectorAll(
        "[data-conversation-recognition],[data-conversation-output],.chat-message-body",
      ),
    ].map((n) => n.textContent!);
    const sequence = [
      "Which note has the Sirens?",
      "Look for the Sirens note.",
      "Compare the voyage notes.",
      "Can we discuss the mast?",
      "Yes, while the task runs.",
      "What should I ask next?",
      "Ask about the route.",
      "bronze owl",
      "Explain that comparison.",
    ];
    const indices = sequence.map((text) => rows.findIndex((row) => row.includes(text)));
    expect(indices.every((i) => i >= 0)).toBe(true);
    expect(indices).toEqual([...indices].sort((a, b) => a - b));
    expect(new Set(indices).size).toBe(sequence.length);
    expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    expect(s.evidence().tasks).toHaveLength(1);
    expect(s.client.state.getState().micOn).toBe(true);
    const messages =
      s.ui.stores.chat.getState().buffers[s.ui.stores.chat.getState().activeSessionId!]!.messages;
    expect(
      messages.filter((m) => m.role === "user").every((m) => m.source === "voice-context"),
    ).toBe(true);
    // #3263: the rendered result and the task's settled receipt are separate
    // publications. The host settles the work after the turn's index refresh,
    // egress and journal finalization (`executeTurn`,
    // `packages/ui-server/src/ws/session-run/turn.ts`), and delivery
    // follows the provider's acknowledgement (`deliver`,
    // `packages/ui-server/src/ws/conversation.ts`). Both can reach a
    // later step than the text, so wait for the host's actual settled receipt.
    await s.pump([], false, false, false, false, false, true);
    expect(Object.values(s.client.state.getState().work)).toContainEqual(
      expect.objectContaining({
        state: "completed",
        delivery: provider === "gemini" ? "unknown" : "returned",
      }),
    );
    expect(s.host.querySelectorAll("[data-conversation-recognition]")).toHaveLength(5);
    expect(
      s.host.querySelector("[data-transcript-qualifiers=recognized]")?.getAttribute("aria-label"),
    ).toContain(provider === "gemini" ? "Gemini Live; unverified" : "GPT-Live; unverified");
    expect(
      s.host.querySelectorAll("[data-conversation-recognition] [data-transcript-anchor]"),
    ).toHaveLength(0);
  });

for (const theme of ["light", "dark"] as const)
  for (const width of [320, 1280])
    test(`inline recognition layout and reading controls ${theme} ${width}`, async (ctx) => {
      controlledMicrophone(ctx);
      const s = await scene(ctx, width, true, theme);
      await s.start();
      const input = (sequence: number, text: string) =>
        s.event({
          kind: "unassigned_input_fragment",
          sequence,
          text,
          timing: { kind: "unavailable" },
          finalization: "unknown",
        });
      input(0, "Which note has the Sirens?");
      await expect
        .poll(() => s.host.querySelectorAll("[data-conversation-recognition]").length)
        .toBe(1);
      const row = s.host.querySelector<HTMLElement>("[data-conversation-recognition]")!;
      expect(row.getAttribute("aria-label")).toBeNull();
      expect(row.querySelector("[data-transcript-qualifiers]")?.getAttribute("aria-label")).toBe(
        "Recognized speech; GPT-Live; unverified. Transcript details.",
      );
      expect(row.closest("[aria-live]")).toBe(null);
      expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
      const trigger = row.querySelector<HTMLButtonElement>("[data-transcript-qualifiers]")!;
      trigger.focus();
      await userEvent.keyboard("{Enter}");
      const details = document.querySelector<HTMLDialogElement>("dialog[open]")!;
      const summary = details.querySelector<HTMLElement>("summary")!;
      summary.focus();
      await userEvent.keyboard("{Enter}");
      expect(details.querySelector("details")!.open).toBe(true);
      expect(trigger.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      input(1, " Ask Nestor about the route.");
      await expect
        .poll(() => row.querySelector("[data-recognized-text]")?.textContent)
        .toBe("Which note has the Sirens? Ask Nestor about the route.");
      expect(document.activeElement).toBe(summary);
      expect(details.textContent).toContain("Timing unavailable; speaker unverified");
      await page.screenshot({
        element: details,
        path: `../../.vitest-attachments/conversation/inline-${theme}-${width}.png`,
      });
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.activeElement).toBe(trigger);
      const enlarged = document.createElement("style");
      enlarged.textContent =
        "[data-conversation-recognition] { font-size: 200% } [data-conversation-recognition] :is(p,summary,li,span) { font-size: inherit !important; line-height: 1.5 !important }";
      document.head.append(enlarged);
      ctx.onTestFinished(() => enlarged.remove());
      expect(s.host.scrollWidth).toBeLessThanOrEqual(width);
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
      expect(document.activeElement).toBe(trigger);
      await page.screenshot({
        element: s.host,
        path: `../../.vitest-attachments/conversation/inline-enlarged-${theme}-${width}.png`,
      });
      enlarged.remove();
      // End active qualifier reading before measuring the ordinary 40-row tail.
      trigger.closest<HTMLElement>("[data-reading-column]")!.focus();
      for (let n = 2; n < 47; n++) {
        s.event({
          kind: "output_transcript",
          outputId: `inline-window-${n}`,
          sequence: 0,
          text: `The watch continues ${n}.`,
        });
        input(n, `Repeated question ${n}.`);
      }
      await expect.poll(() => s.host.querySelectorAll("[data-arrival-key]").length).toBe(40);
      const scroll =
        s.host.querySelector<HTMLElement>("[data-arrival-key]")!.parentElement!.parentElement!;
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event("scroll"));
      // Establish the reveal button's browser interaction position before measuring
      // prepend recovery; the safety notice can move it within the clipped viewport.
      page
        .getByRole("button", { name: /Show .*earlier/ })
        .element()
        .scrollIntoView({ block: "center", behavior: "instant" });
      const anchor = s.host.querySelector<HTMLElement>("[data-arrival-key]")!;
      const top = anchor.getBoundingClientRect().top;
      await userEvent.click(page.getByRole("button", { name: /Show .*earlier/ }));
      expect(Math.abs(anchor.getBoundingClientRect().top - top)).toBeLessThan(2);
      expect(s.socket.frames("conversation_commit")).toHaveLength(0);
    });

test("recognition namespaces, finish evidence, duplicates, transfer and epoch fences retain actual source", async (ctx) => {
  controlledMicrophone(ctx);
  const s = await scene(ctx, 390, true);
  await s.start();
  const fragment = {
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "Which note?",
    sessionInterval: { startMs: 100, endMs: 500 },
  } as const;
  s.event(fragment);
  s.event(fragment);
  s.input("Which note?");
  await expect
    .poll(() => s.host.querySelectorAll("[data-conversation-recognition]").length)
    .toBe(2);
  expect(s.client.state.getState().recognition).toHaveLength(2);
  expect(s.client.state.getState().recognition[1]).toMatchObject({
    kind: "input_fragment",
    utteranceId: s.socket.frames("conversation_audio").at(-1)!.utteranceId,
    sequence: 0,
  });
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 1,
    text: "",
    timing: { kind: "unavailable" },
    finalization: "final",
  });
  const finishTrigger = s.host.querySelector<HTMLButtonElement>(
    "[data-transcript-qualifiers=recognized]",
  )!;
  await pointDetails(finishTrigger);
  await expect
    .poll(() => document.querySelector("dialog[open]")?.textContent)
    .toContain("Service finish marker received");
  await userEvent.keyboard("{Escape}");
  expect(s.host.querySelectorAll("[data-conversation-recognition]")).toHaveLength(2);
  s.event({
    kind: "output_transcript",
    outputId: "late-reply",
    sequence: 0,
    text: "The Sirens note.",
  });
  s.client.mute();
  s.event({ ...fragment, sequence: 2, sessionInterval: { startMs: 0, endMs: 100 } });
  await expect
    .poll(() => s.host.querySelectorAll("[data-conversation-recognition]").length)
    .toBe(3);
  expect(s.client.state.getState().micOn).toBe(false);
  const keys = transcriptTimelineFor(s.ui.stores.chat)
    .state.getState()
    .entries.map((e) => e.key);
  s.event({ ...fragment, sequence: 3, text: "Stale epoch." }, 0);
  expect(
    transcriptTimelineFor(s.ui.stores.chat)
      .state.getState()
      .entries.map((e) => e.key),
  ).toEqual(keys);
  s.client.discard();
  await expect
    .poll(() => s.host.querySelectorAll("[data-conversation-recognition]").length)
    .toBe(2);
  expect(s.client.reviewUnassigned()).toBe(true);
  expect(s.client.reviewUnassigned()).toBe(false);
  await expect.poll(() => s.host.textContent).toContain("Moved to voice review");
  expect(s.client.state.getState().recognition.every((f) => !f.text)).toBe(true);
  // Reviewed in the composer (#3694, D6): the moved words are the draft.
  await expect
    .poll(() => {
      const d = s.ui.stores.drafts.getState();
      return d.drafts[d.idFor(SESSION)]?.text;
    })
    .toBe("Which note?Which note?");
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  s.event({ ...fragment, sequence: 4, text: "After Leave." });
  expect(s.host.textContent).not.toContain("After Leave.");
});

test("bounded recognition eviction and replacement never fabricate cold-reload dialogue", async (ctx) => {
  const s = await scene(ctx, 390, true);
  s.client.enter();
  s.opened(1, { ...CAPS, contextualTasks: "supported" });
  s.client.start();
  s.client.mute();
  for (let n = 0; n < 140; n++)
    s.event({
      kind: "unassigned_input_fragment",
      sequence: n,
      text: `Voyage ${n}.` + "x".repeat(150),
      timing: { kind: "unavailable" },
      finalization: "unknown",
    });
  const retained = s.client.state.getState().recognition;
  expect(retained.length).toBeLessThanOrEqual(CONVERSATION_LIMITS.maxFragmentsPerUtterance);
  expect(retained.reduce((n, f) => n + f.text.length, 0)).toBeLessThanOrEqual(
    CONVERSATION_LIMITS.maxUtteranceChars,
  );
  expect(retained.some((f) => f.sequence === 0)).toBe(false);
  await expect
    .poll(() => s.host.querySelector("[data-recognized-text]")?.textContent)
    .toBe(retained.map((f) => f.text).join(""));
  const keys = transcriptTimelineFor(s.ui.stores.chat)
    .state.getState()
    .entries.map((e) => e.key);
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "Must not resurrect evicted evidence.",
    timing: { kind: "unavailable" },
  });
  expect(
    transcriptTimelineFor(s.ui.stores.chat)
      .state.getState()
      .entries.map((e) => e.key),
  ).toEqual(keys);
  s.deliver({
    type: "conversation_closed",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    reason: "stopped",
  });
  s.opened(2, { ...CAPS, contextualTasks: "supported" });
  s.event({
    kind: "unassigned_input_fragment",
    sequence: 0,
    text: "A new voyage.",
    timing: { kind: "unavailable" },
  });
  await expect.poll(() => s.host.textContent).toContain("Voice reconnected");
  expect(s.client.state.getState().recognition.at(-1)).toMatchObject({
    epoch: 2,
    sequence: 0,
    text: "A new voyage.",
  });
  s.client.leave();
  // #3729: the end divider is drawn only from the host's retained end, never a local observation.
  expect(
    s.socket.frames("conversation_stop").at(-1),
    "Leave is the operator's final stop",
  ).not.toHaveProperty("resumable");
  expect(s.host.querySelector('[role="separator"]'), "no retained end, so no divider").toBeNull();
  s.ui.stores.chat.getState().setActiveSession("pylos-watch");
  s.client.enter();
  expect(s.client.state.getState().recognition).toEqual([]);
  const cold = createBrainUiRoot({ storage: null });
  try {
    expect(cold.connection.conversation.state.getState().recognition).toEqual([]);
    expect(transcriptTimelineFor(cold.stores.chat).state.getState().entries).toEqual([]);
  } finally {
    cold.dispose();
  }
});

test("task-result backlink reveals only its exact retained windowed host request", async (ctx) => {
  controlledMicrophone(ctx);
  const s = await scene(ctx, 390, true);
  await s.start();
  s.client.mute();
  const chat = s.ui.stores.chat.getState();
  chat.addUserMessage(SESSION, "Find the raft note.", "voice-context", undefined, {
    requestId: "raft-exact-request",
  });
  chat.startAssistantMessage(SESSION, "raft-exact-turn", "raft-exact-request");
  s.deliver({
    type: "conversation_work",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    requestId: "raft-exact-request",
    taskId: "raft-exact-task",
    nativeHandle: "raft-exact-native",
    provenance: "contextual",
    sessionId: SESSION,
    turnId: "raft-exact-turn",
    state: "running",
    delivery: "pending",
    recognized: "Find the raft note.",
    submitted: "Find the raft note.",
  });
  for (let n = 0; n < 45; n++)
    s.event({
      kind: "output_transcript",
      outputId: `raft-wait-${n}`,
      sequence: 0,
      text: `The watch continues ${n}.`,
    });
  s.deliver({
    type: "text_delta",
    sessionId: SESSION,
    turnId: "raft-exact-turn",
    text: "The raft note is ready.",
  });
  s.ui.connection.flushChatDeltas();
  await expect
    .poll(() => s.host.querySelectorAll("[data-conversation-task-result]").length)
    .toBe(1);
  expect(
    [...s.host.querySelectorAll("[data-arrival-key]")].some((n) =>
      n.textContent?.includes("Conversation task ·"),
    ),
  ).toBe(false);
  await userEvent.click(page.getByRole("button", { name: "View request", exact: true }));
  await expect.poll(() => document.activeElement?.textContent).toContain("Conversation task ·");
  expect(document.activeElement?.textContent).not.toContain("Find the raft note.");
  await userEvent.click(
    document.activeElement!.querySelector<HTMLButtonElement>(
      "[data-transcript-qualifiers=task-request]",
    )!,
  );
  await expect
    .poll(() => document.querySelector("dialog[open]")?.textContent)
    .toContain("Find the raft note.");
  await userEvent.keyboard("{Escape}");
  expect(s.socket.frames("conversation_commit")).toHaveLength(0);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
});

for (const provider of ["gemini", "gpt"] as const)
  test(`${provider} stale retained chat refuses live admission and explicitly recovers without replay`, async (ctx) => {
    const s = await contextualScene(ctx, provider, "permitted", 390, false, false, true);
    await expect
      .poll(() => s.host.querySelector('[data-restoration="failed"]')?.textContent, {
        message: "STALE_CHAT_OFFERS_EXPLICIT_RECOVERY",
      })
      .toContain("New conversation");
    expect(s.evidence().tasks, "NO_TASK_BEFORE_EXPLICIT_RECOVERY").toHaveLength(0);
    expect(s.upstream, "NO_PROVIDER_OPEN_FOR_THE_MISSING_CHAT").toHaveLength(0);
    expect(s.client.state.getState().micOn).toBe(false);
    expect(s.ui.stores.drafts.getState().drafts[s.manualDraftId]?.text).toBe(
      "Keep the separate typed raft draft.",
    );
    const recovery = s.host.querySelector('[data-restoration="failed"]')!;
    const fresh = [...recovery.querySelectorAll<HTMLElement>('button,[role="button"]')].find(
      (button) => button.textContent?.includes("New conversation"),
    )!;
    await s.click("New conversation", fresh);
    expect(s.ui.stores.chat.getState().activeSessionId).toBe(null);
    expect(
      s.ui.stores.drafts.getState().drafts[s.manualDraftId]?.text,
      "RECOVERY_KEEPS_THE_OLD_DRAFT",
    ).toBe("Keep the separate typed raft draft.");
    await s.pump();
    expect(s.evidence().tasks).toHaveLength(0);
    expect(s.evidence().missingChatExists, "NEW_CONVERSATION_DOES_NOT_CREATE_THE_OLD_CHAT").toBe(
      false,
    );
    s.client.enter();
    expect(s.client.state.getState().profile).toBeNull();
    await expect.poll(() => s.button("Start")).not.toBeUndefined();
    await s.click("Start");
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().profile;
      })
      .not.toBe(null);
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    await expect.poll(() => s.socket.frames("conversation_audio").length).toBeGreaterThan(0);
    await s.pump();
    const recognize =
      provider === "gemini"
        ? { serverContent: { inputTranscription: { text: "Find the departure signal note." } } }
        : {
            type: "session.input_transcript.delta",
            event_id: "odysseus-new-input",
            delta: "Find the departure signal note.",
            start_ms: 0,
            end_ms: 500,
          };
    const request =
      provider === "gemini"
        ? { toolCall: { functionCalls: [{ id: "odysseus-new-work", name: "host_task" }] } }
        : {
            type: "session.delegation.created",
            event_id: "odysseus-new-delegation",
            offset_ms: 500,
            delegation: { id: "odysseus-new-work", type: "delegation", target: "client" },
          };
    await s.pump([recognize, request], false, true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks[0]?.read;
      })
      .toContain("The departure signal is a bronze owl.");
    await s.pump([], true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.evidence().tasks[0]?.completed;
      })
      .toBe(true);
    expect(s.evidence().tasks, "ONE_NEW_ORDINARY_CONTEXTUAL_TASK_ONLY").toHaveLength(1);
    expect(s.ui.stores.chat.getState().activeSessionId).toBe("odysseus-pylos");
    expect(s.evidence().missingChatExists).toBe(false);
    s.client.mute();
    await s.pump();
    expect(s.client.state.getState().micOn).toBe(false);
    s.client.leave();
    await s.pump();
    expect(s.client.state.getState().active).toBe(false);
    expect(s.client.state.getState().micOn).toBe(false);
  });

for (const correlation of [
  "matching",
  "snapshot",
  "foreign-request",
  "foreign-session",
  "retired-entry",
] as const)
  test(`history diagnostic privacy and opening ownership: ${correlation}`, async (ctx) => {
    const mic = controlledMicrophone(ctx);
    const s = await scene(ctx, 390, true);
    const states: string[] = [];
    const unsubscribe = s.client.state.subscribe((state) => states.push(JSON.stringify(state)));
    const unsubscribeConnection = s.ui.stores.connection.subscribe((state) =>
      states.push(JSON.stringify(state)),
    );
    const unsubscribeChat = s.ui.stores.chat.subscribe((state) =>
      states.push(JSON.stringify(state)),
    );
    ctx.onTestFinished(() => {
      unsubscribe();
      unsubscribeConnection();
      unsubscribeChat();
    });
    s.client.enter();
    expect(s.socket.frames("conversation_start"), "ENTER_ALONE_SENDS_NOTHING").toHaveLength(0);
    s.client.start();
    const opening = s.socket.frames("conversation_start").at(-1)!;
    if (correlation === "retired-entry") {
      s.client.leave();
      s.client.enter();
      s.client.start();
    }
    const marker = "Odysseus private history diagnostic";
    s.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: marker,
      sessionId: correlation === "foreign-session" ? "odysseus-pylos" : SESSION,
      ...(correlation === "snapshot"
        ? {}
        : {
            requestId:
              correlation === "foreign-request"
                ? "odysseus-unrelated-read"
                : String(opening.requestId),
          }),
    });
    await Promise.resolve();
    expect(states.join("\n"), "NO_TRANSIENT_VOICE_STATE_CONTAINS_RAW_DIAGNOSTIC").not.toContain(
      marker,
    );
    expect(
      JSON.stringify(s.ui.stores.chat.getState()),
      "CHAT_STATE_REDACTS_OLDER_HOST_COPY",
    ).not.toContain(marker);
    expect(s.host.textContent, "RENDERED_COPY_REDACTS_RAW_DIAGNOSTIC").not.toContain(marker);
    const rejected = correlation === "matching" || correlation === "snapshot";
    expect(s.client.state.getState().active, "ONLY_CURRENT_SCOPE_FAILURE_RETIRES_ENTRY").toBe(
      !rejected,
    );
    if (rejected)
      expect(s.client.state.getState().notice).toBe(
        "Unable to load conversation history. Try again; your draft is kept.",
      );
    if (correlation === "snapshot") {
      s.deliver({ ...PROFILE, requestId: String(opening.requestId) });
      expect(
        s.socket.frames("conversation_stop"),
        "UNCORRELATED_FAILURE_RETAINS_LATE_OPENING_TOKEN",
      ).toHaveLength(1);
      expect(s.client.state.getState().profile).toBe(null);
    }
    if (correlation === "retired-entry") {
      await expect.poll(() => s.socket.frames("conversation_start").length).toBe(2);
      expect(s.client.state.getState().active, "RETIRED_REJECTION_CANNOT_CLOSE_REPLACEMENT").toBe(
        true,
      );
    }
    expect(mic.opens(), "HISTORY_FAILURE_NEVER_GRANTS_CAPTURE").toBe(0);
  });

for (const provider of ["gemini", "gpt"] as const)
  test(`${provider} history failure during opening stops the late provider before explicit retry`, async (ctx) => {
    const s = await contextualScene(ctx, provider, "permitted", 390, false, false, false, true);
    await expect.poll(async () => (await s.pump()).opening).toBe(true);
    // The real root already requested session_resume on connection. Its history
    // read and the voice opening are held independently in the real host.
    await expect.poll(async () => (await s.pump()).historyPending).toBe(true);
    const publicStates: string[] = [];
    const unsubscribe = s.client.state.subscribe((state) =>
      publicStates.push(JSON.stringify(state)),
    );
    ctx.onTestFinished(unsubscribe);
    await s.pump([], false, false, true);
    expect(JSON.stringify(s.downstream), "PRODUCTION_WIRE_REDACTS_HISTORY_CAUSE").not.toContain(
      "Odysseus history is temporarily unreadable.",
    );
    expect(publicStates.join("\n"), "SUBSCRIBERS_NEVER_SEE_PRIVATE_HISTORY_CAUSE").not.toContain(
      "Odysseus history is temporarily unreadable.",
    );
    expect(s.host.textContent, "UI_NEVER_SHOWS_PRIVATE_HISTORY_CAUSE").not.toContain(
      "Odysseus history is temporarily unreadable.",
    );
    expect(s.client.state.getState().notice).toBe(
      "The host could not load this conversation. No work was started; your draft is kept.",
    );
    expect(s.evidence().historyPending, "EVERY_OWNED_HISTORY_READ_HAS_SETTLED").toBe(false);
    await expect.poll(() => s.client.state.getState().active).toBe(false);
    expect(s.mic.opens(), "HISTORY_FAILURE_NEVER_GRANTS_MICROPHONE_CONSENT").toBe(0);
    await s.pump([], false, false, false, true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.downstream.filter((f) => f.type === "conversation_opened").length;
      })
      .toBe(1);
    await expect.poll(async () => (await s.pump()).providerCloses, { timeout: 5000 }).toBe(1);
    expect(s.socket.frames("conversation_stop"), "LATE_OPENING_IS_EXPLICITLY_RETIRED").toHaveLength(
      1,
    );
    expect(s.ui.stores.drafts.getState().drafts[s.manualDraftId]?.text).toBe(
      "Keep the separate typed raft draft.",
    );
    s.client.enter();
    await s.pump();
    expect(s.evidence().providerOpens, "REENTRY_NEEDS_START_BEFORE_PROVIDER_OPEN").toBe(1);
    expect(s.mic.opens(), "REENTRY_NEEDS_START_BEFORE_MICROPHONE").toBe(0);
    await expect.poll(() => s.button("Start")).not.toBeUndefined();
    await s.click("Start");
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().profile;
      })
      .not.toBe(null);
    expect(s.evidence().providerOpens, "EXPLICIT_RETRY_OPENS_EXACTLY_ONE_REPLACEMENT").toBe(2);
    expect(s.downstream.some((f) => f.type === "error" && f.code === "CONVERSATION_LIMIT")).toBe(
      false,
    );
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    s.client.mute();
    expect(s.client.state.getState().micOn, "MANUAL_MUTE_REMAINS_AUTHORITATIVE").toBe(false);
    s.client.leave();
    await s.pump();
    expect(s.client.state.getState().active).toBe(false);
    expect(s.evidence().tasks, "HISTORY_FAILURE_NEVER_REPLAYS_TASKS").toHaveLength(0);
  });

for (const provider of ["gemini", "gpt"] as const)
  test(`${provider} retired missing-chat rejection releases only the explicitly entered new conversation`, async (ctx) => {
    const s = await contextualScene(
      ctx,
      provider,
      "permitted",
      390,
      false,
      false,
      true,
      false,
      true,
    );
    await expect.poll(async () => (await s.pump()).validationHeld).toBe(true);
    await expect.poll(() => s.client.state.getState().active).toBe(false);
    expect(s.evidence().providerOpens, "OLD_CHAT_VALIDATION_HAS_NOT_OPENED_A_PROVIDER").toBe(0);
    const recovery = s.host.querySelector('[data-restoration="failed"]')!;
    const fresh = [...recovery.querySelectorAll<HTMLElement>('button,[role="button"]')].find(
      (button) => button.textContent?.includes("New conversation"),
    )!;
    await s.click("New conversation", fresh);
    expect(s.ui.stores.chat.getState().activeSessionId).toBe(null);
    s.client.enter();
    s.client.leave();
    s.client.enter();
    s.client.start();
    s.client.mute();
    await s.pump();
    expect(s.socket.frames("conversation_start")).toHaveLength(1);
    await s.pump([], false, false, false, false, true);
    await expect
      .poll(async () => {
        await s.pump();
        return s.client.state.getState().profile;
      })
      .not.toBe(null);
    expect(
      s.socket.frames("conversation_start"),
      "RETIRED_REJECTION_RELEASES_LAST_EXPLICIT_ENTRY",
    ).toHaveLength(2);
    expect(s.client.state.getState().active, "OLD_REJECTION_DOES_NOT_RETIRE_REPLACEMENT").toBe(
      true,
    );
    expect(s.client.state.getState().sessionId).toBe(null);
    expect(s.evidence().providerOpens, "ONLY_ONE_FRESH_PROVIDER_IS_ADMITTED").toBe(1);
    expect(s.evidence().missingChatExists, "MISSING_CHAT_IS_NEVER_SILENTLY_CREATED").toBe(false);
    expect(s.evidence().tasks, "NO_OLD_TASK_IS_REPLAYED").toHaveLength(0);
    expect(s.ui.stores.drafts.getState().drafts[s.manualDraftId]?.text).toBe(
      "Keep the separate typed raft draft.",
    );
    expect(s.mic.opens(), "REJECTION_SETTLEMENT_NEVER_GRANTS_MICROPHONE_CONSENT").toBe(0);
    expect(s.client.state.getState().disclosureOpen).toBe(false);
    s.client.resume();
    await expect.poll(() => s.client.state.getState().micOn).toBe(true);
    s.client.mute();
    expect(s.client.state.getState().micOn).toBe(false);
    s.client.leave();
    await s.pump();
    expect(s.client.state.getState().active).toBe(false);
  });
