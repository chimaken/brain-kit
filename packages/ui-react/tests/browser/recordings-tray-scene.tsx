/// <reference types="@vitest/browser-playwright" />
/**
 * The recordings tray fixture the recordings-tray*.offline.tsx specs share
 * (#5266): a root with real device-local partitions, local work and the
 * recording store, the tray or the chat page mounted over it, seeded and
 * real-microphone recordings, and the tray's pointer helpers. The root and
 * host come from the shared browser harness; a spec calls
 * `installConsumerStyles()` at its top level and sizes the viewport and theme
 * through the harness.
 */
import { expect, vi, type TestContext } from "vitest";
import { commands, userEvent } from "vitest/browser";
import { createLocalPartitions } from "../../src/lib/local-partitions.js";
import { createLocalWork } from "../../src/lib/local-work.js";
import type { LocalCaptureChunk } from "../../src/voice/local-capture.js";
import { createRecordingStore, type Recording } from "../../src/lib/recordings.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { RecordingsTray } from "../../src/components/voice/recordings-tray.js";
import { installFaultNetwork } from "./offline/fault-network.ts";
import { generateWav, AUDIO_FIXTURES } from "./offline/audio-fixtures.ts";
import { createTestRoot, mount } from "./harness.js";

export const TEXT = "Ask Penelope whether the loom order arrived.";
export const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
export async function settled() {
  await expect
    .poll(
      () =>
        document
          .getAnimations()
          .some(
            (a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity,
          ),
      { message: "entrances settled" },
    )
    .toBe(false);
  await wait(50);
}
export function fixture(ctx: TestContext) {
  const net = installFaultNetwork({
    routes: (url) =>
      url.pathname.endsWith("/sessions") ? Response.json({ sessions: [] }) : Response.json({}),
  });
  const root = createTestRoot({ request: net.request });
  root.stores.connection.getState().setVpnStatus("connected", "odysseus");
  const storageName = `odysseus-tray-${crypto.randomUUID()}`;
  const partitions = createLocalPartitions({
    name: storageName,
    heldAccountKey: () => root.stores.connection.getState().accountKey,
  });
  root.partitions = partitions;
  root.localWork = createLocalWork({
    stores: root.stores,
    partitions,
    scope: "root:ithaca",
    onAccountSwitch: () => {},
    tracks: () => [],
    watchTracks: () => () => {},
  });
  root.recordings = createRecordingStore({
    root,
    partitions,
    heldAccountKey: () => root.stores.connection.getState().accountKey,
  });
  root.localCapture = { durable: true, sink: () => root.recordings!.sink() };
  const mounted = mount({
    root,
    style:
      "height:800px;display:flex;flex-direction:column;overflow:hidden;background:var(--bk-color-canvas);color:var(--bk-color-ink)",
  });
  const { host, react } = mounted;
  const field = document.createElement("div");
  field.innerHTML = "<textarea data-composer aria-label=Draft></textarea>";
  const ref = { current: field };
  const renderTray = (strict = false) => {
    mounted.render(<RecordingsTray composerRef={ref} />, { strict });
    host.append(field);
  };
  const mountChat = () => mounted.render(<ChatPage />);
  ctx.onTestFinished(async () => {
    mounted.unmount();
    host.remove();
    await root.recordings!.stop("interrupted");
    await root.localWork?.restoring();
    root.dispose();
    sessionStorage.removeItem("brain-ui:work-tab:root:ithaca");
    localStorage.removeItem("brain-ui:notice-client");
    net.restore();
    vi.restoreAllMocks();
  });
  const ready = async () => {
    await root.localWork!.restoring();
    await root.localWork!.snapshotNow();
  };
  const seed = async (
    state: Recording["state"] = "transcript-ready",
    transcript = TEXT,
    timestamp = "2026-07-12T09:12:00",
  ) => {
    // Await mount-time recovery before asking the ifAvailable recorder lock.
    await navigator.locks.request("brain-ui:recording", async () => {});
    const sink = root.recordings!.sink();
    const previous = new Set((await root.recordings!.list("account:odysseus")).map((r) => r.id));
    const clock = vi.spyOn(Date, "now").mockReturnValue(new Date(timestamp).getTime());
    await sink.begin!({ mimeType: "audio/webm;codecs=opus" });
    clock.mockRestore();
    await sink.chunk({
      index: 0,
      startMs: 0,
      endMs: 1000,
      data: new Blob([new Uint8Array(generateWav(AUDIO_FIXTURES.note10s))], { type: "audio/wav" }),
    });
    await sink.end!(state === "interrupted" ? "interrupted" : "user");
    const row = (await root.recordings!.list("account:odysseus")).find((r) => !previous.has(r.id))!;
    const { partition: _, ...index } = row;
    await partitions.open(row.partition).put(`recording:index:${row.id}`, {
      ...index,
      state,
      transcript,
      mime: "audio/wav",
      createdAt: new Date(timestamp).getTime(),
    });
    if (state === "transcript-ready")
      await root.recordings!.saveTranscript(row.partition, row.id, transcript);
    return { ...row, state, transcript, mime: "audio/wav" };
  };
  // Subscribe before the tap: a visible sheet acknowledges start, not audio.
  // The requested one-second timeslice does not guarantee one second of
  // complete emitted packets. Assert the durable, playable prefix below.
  // A premature stop releases the wait so missing audio fails that assertion.
  const nextAudioCommit = () =>
    new Promise<void>((resolve) => {
      const off = root.recordings!.onEvent((event) => {
        if (event.kind !== "committed" && event.kind !== "stopped") return;
        off();
        resolve();
      });
      ctx.onTestFinished(off);
    });
  return {
    root,
    partitions,
    storageName,
    host,
    react,
    net,
    ref,
    ready,
    seed,
    renderTray,
    mountChat,
    nextAudioCommit,
  };
}
/** Prove real committed audio before exercising focus/discard, without a wall-time oracle. */
export async function committedAudio(c: ReturnType<typeof fixture>) {
  await expect
    .poll(async () => (await c.root.recordings!.list("account:odysseus"))[0]?.savedThroughMs ?? 0, {
      message: "the real microphone has committed positive encoded audio",
    })
    .toBeGreaterThan(0);
  const row = (await c.root.recordings!.list("account:odysseus"))[0]!;
  const chunks = (await c.partitions.open(row.partition).list(`recording:chunk:${row.id}:`))
    .map((entry) => entry.value as LocalCaptureChunk)
    .sort((a, b) => a.index - b.index)
    .slice(0, row.chunkCount);
  expect(chunks.length, "the committed index has durable audio chunks").toBeGreaterThan(0);
  expect(chunks).toHaveLength(row.chunkCount);
  for (const [index, chunk] of chunks.entries()) {
    expect(chunk.index).toBe(index);
    expect(chunk.startMs).toBe(index ? chunks[index - 1]!.endMs : 0);
    expect(chunk.endMs).toBeGreaterThan(chunk.startMs);
    expect(chunk.data.size).toBeGreaterThan(0);
  }
  expect(chunks.at(-1)!.endMs, "durable audio reaches the acknowledged boundary").toBe(
    row.savedThroughMs,
  );
  expect(chunks.reduce((sum, chunk) => sum + chunk.data.size, 0)).toBe(row.bytes);
  const bytes = await new Blob(
    chunks.map((chunk) => chunk.data),
    { type: row.mime },
  ).arrayBuffer();
  const context = new AudioContext();
  try {
    const decoded = await context.decodeAudioData(bytes);
    expect(decoded.duration, "the committed prefix contains playable audio").toBeGreaterThan(0);
    expect(
      Math.abs(decoded.duration * 1000 - row.savedThroughMs),
      "durable boundary agrees with decoded audio",
    ).toBeLessThan(150);
  } finally {
    await context.close();
  }
  return row;
}

export async function tap(el: Element) {
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
  await settled();
  if (matchMedia("(any-pointer: coarse)").matches && !matchMedia("(any-pointer: fine)").matches) {
    const rect = el.getBoundingClientRect();
    await commands.rankTap({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  } else await userEvent.click(el);
}
export function button(host: HTMLElement, name: string) {
  return [...host.querySelectorAll<HTMLElement>("button,[role=button]")].find(
    (el) =>
      el.getClientRects().length > 0 &&
      (el.getAttribute("aria-label") ?? el.textContent ?? "").includes(name),
  )!;
}
export async function expand(c: ReturnType<typeof fixture>) {
  await expect.poll(() => c.host.querySelector("[data-recordings-tray] button")).toBeTruthy();
  await settled();
  if (
    c.host.querySelector("[data-recordings-tray] button")!.getAttribute("aria-expanded") !== "true"
  )
    await tap(c.host.querySelector("[data-recordings-tray] button")!);
  await settled();
}
