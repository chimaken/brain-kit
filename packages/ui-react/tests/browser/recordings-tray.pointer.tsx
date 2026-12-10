/// <reference types="@vitest/browser-playwright" />
import { afterAll, beforeAll, expect, inject, test, vi, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createBrainUiRoot } from "../../src/root.js";
import { createLocalPartitions } from "../../src/lib/local-partitions.js";
import { createLocalWork } from "../../src/lib/local-work.js";
import { createRecordingStore, type Recording } from "../../src/lib/recordings.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { RecordingsTray } from "../../src/components/voice/recordings-tray.js";
import { LocalRecordingSheet } from "../../src/components/voice/local-recording-sheet.js";
import { installFaultNetwork } from "./offline/fault-network.ts";
import { AUDIO_FIXTURES, generateWav } from "./offline/audio-fixtures.ts";
import { describeHit, touchFloor } from "./hit-reach.js";
import { deepgramDiscovery } from "../fixtures/dictation-discovery.js";

// #5185: pointer-target, `.bk-hit` 44px edge ownership, `any-pointer-coarse:gap-y-4`
// wrapped-row separation, and native `rankTap` activation proof for RecordingsTray
// and LocalRecordingSheet (`rail-fine` + `rail-coarse`). Durability, IndexedDB,
// capture, focus, and axe proof stay 1x in `recordings-tray.offline.tsx` (`ui-react-layout`).

const TEXT = "Ask Penelope whether the loom order arrived.";
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
let styles: HTMLStyleElement;
let outerViewport: { width: number; height: number } | undefined;

beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});

afterAll(async () => {
  styles.remove();
  if (outerViewport) {
    await commands.formViewport(outerViewport.width - 100, outerViewport.height - 120);
    outerViewport = undefined;
  }
});

async function sizeViewport(width: number, height: number) {
  const previous = await commands.formViewport(width, height);
  outerViewport ??= previous;
  await page.viewport(width, height);
}

async function settled() {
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

async function tap(el: Element) {
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
  await settled();
  if (inject("railPointer") !== "fine") {
    const rect = el.getBoundingClientRect();
    await commands.rankTap({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  } else {
    await userEvent.click(el);
  }
}

function button(host: HTMLElement, name: string) {
  return [...host.querySelectorAll<HTMLElement>("button,[role=button]")].find(
    (el) =>
      el.getClientRects().length > 0 &&
      (el.getAttribute("aria-label") ?? el.textContent ?? "").includes(name),
  )!;
}

function fixture(ctx: TestContext) {
  const net = installFaultNetwork({
    routes: (url) =>
      url.pathname.endsWith("/sessions") ? Response.json({ sessions: [] }) : Response.json({}),
  });
  const root = createBrainUiRoot({ storage: null, request: net.request });
  root.stores.connection.getState().setVpnStatus("connected", "odysseus");
  root.stores.connection.getState().setWsStatus("connected");
  root.stores.voice.setState({
    discovery: { snapshot: deepgramDiscovery(false), at: Date.now() + 24 * 60 * 60_000 },
  });
  const storageName = `odysseus-tray-pointer-${crypto.randomUUID()}`;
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
  const host = document.createElement("div");
  host.style.cssText =
    "height:800px;display:flex;flex-direction:column;overflow:hidden;background:var(--bk-color-canvas);color:var(--bk-color-ink)";
  document.body.append(host);
  const react = createRoot(host);
  const field = document.createElement("div");
  field.innerHTML = "<textarea data-composer aria-label=Draft></textarea>";
  const ref = { current: field };
  const renderTray = () => {
    flushSync(() =>
      react.render(
        <BrainUiProvider root={root}>
          <RecordingsTray composerRef={ref} />
        </BrainUiProvider>,
      ),
    );
    host.append(field);
  };
  ctx.onTestFinished(async () => {
    flushSync(() => react.unmount());
    host.remove();
    await root.recordings!.stop("interrupted");
    await root.localWork?.restoring();
    root.dispose();
    sessionStorage.removeItem("brain-ui:work-tab:root:ithaca");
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
    extra: Partial<Recording> = {},
  ) => {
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
      ...extra,
    });
    if (state === "transcript-ready") {
      await root.recordings!.saveTranscript(row.partition, row.id, transcript);
    }
    return { ...row, state, transcript, mime: "audio/wav", ...extra };
  };
  return { root, host, react, ready, seed, renderTray };
}

for (const width of [320, 390, 900, 1280]) {
  test(`tray pointer targets, coarse wrapped row gap, and native retry/discard tap at ${width}px`, async (ctx) => {
    const mode = inject("railPointer");
    const coarse = mode !== "fine";
    expect(matchMedia("(any-pointer: coarse)").matches).toBe(coarse);

    await sizeViewport(width, 900);
    expect(window.innerWidth, "actual browser cell width").toBe(width);
    const c = fixture(ctx);
    await c.ready();

    const interruptedRow = await c.seed("interrupted", "", "2026-07-12T09:12:00", {
      transcription: {
        recordingId: "retry-recording",
        sha256: null,
        providerId: "deepgram",
        status: "failed",
        attemptId: "retry-1",
        retryCount: 1,
        failure: { reason: "provider_timeout", retryable: true },
        failures: [],
      },
    });
    const readyRow = await c.seed("transcript-ready", TEXT, "2026-07-12T09:00:00");
    c.renderTray();
    await expect.poll(() => c.host.querySelector("[data-recordings-tray] button")).toBeTruthy();
    await settled();

    // Expand tray via real pointer / rankTap.
    await tap(c.host.querySelector("[data-recordings-tray] button")!);
    await expect
      .poll(() =>
        c.host.querySelector("[data-recordings-tray] button")?.getAttribute("aria-expanded"),
      )
      .toBe("true");
    await settled();

    // Match base recordings-tray.offline.tsx:174-182: with no upload provider active,
    // open Discard confirmation on the interrupted row and assert every button in
    // `[data-recordings-tray]` (tray toggle, interrupted row + delete confirm, and
    // transcript-ready row) meets the 44px touch floor and `.bk-hit` edge ownership,
    // and wrapped action rows honor `any-pointer-coarse:gap-y-4`.
    const interruptedNode = c.host.querySelector<HTMLElement>(
      `[data-recording-focus="${interruptedRow.id}"]`,
    )!;
    const readyNode = c.host.querySelector<HTMLElement>(`[data-recording-focus="${readyRow.id}"]`)!;
    await tap(button(interruptedNode, "Discard recording"));
    await settled();
    const interruptedDeleteGroup = interruptedNode.querySelector<HTMLElement>(
      '[role="group"][aria-label^="Delete "]',
    )!;
    expect(
      interruptedDeleteGroup,
      "native tap opens interrupted-row Discard confirmation",
    ).not.toBeNull();
    expect(
      getComputedStyle(interruptedDeleteGroup.querySelector<HTMLElement>(".flex-wrap")!).rowGap,
      "interrupted delete confirm row uses any-pointer-coarse:gap-y-4",
    ).toBe(coarse ? "16px" : "8px");
    for (const el of c.host.querySelectorAll<HTMLElement>(
      "[data-recordings-tray] button,[data-recordings-tray] [role=button]",
    )) {
      expect(
        touchFloor(el),
        `44px tray target (interrupted confirm open): ${describeHit(el)}`,
      ).toBe("met");
    }
    await tap(button(interruptedDeleteGroup, "Keep"));
    await settled();
    for (const el of c.host.querySelectorAll<HTMLElement>(
      "[data-recordings-tray] button,[data-recordings-tray] [role=button]",
    )) {
      expect(touchFloor(el), `44px tray target (closed confirms): ${describeHit(el)}`).toBe("met");
    }

    expect(
      getComputedStyle(interruptedNode.querySelector<HTMLElement>(".flex-wrap")!).rowGap,
      "interrupted action row uses any-pointer-coarse:gap-y-4",
    ).toBe(coarse ? "16px" : "8px");
    expect(
      getComputedStyle(readyNode.querySelector<HTMLElement>(".flex-wrap")!).rowGap,
      "recording action row uses any-pointer-coarse:gap-y-4",
    ).toBe(coarse ? "16px" : "8px");

    // Exercise Discard confirmation -> Keep -> Discard -> Delete on the ready row via native tap.
    await tap(button(readyNode, "Discard recording"));
    await settled();
    const deleteGroup = readyNode.querySelector<HTMLElement>(
      '[role="group"][aria-label^="Delete "]',
    )!;
    expect(deleteGroup, "native tap opens Discard confirmation").not.toBeNull();
    const deleteActions = deleteGroup.querySelector<HTMLElement>(".flex-wrap")!;
    expect(
      getComputedStyle(deleteActions).rowGap,
      "delete confirm row uses any-pointer-coarse:gap-y-4",
    ).toBe(coarse ? "16px" : "8px");
    for (const el of c.host.querySelectorAll<HTMLElement>(
      "[data-recordings-tray] button,[data-recordings-tray] [role=button]",
    )) {
      expect(touchFloor(el), `44px tray target (ready confirm open): ${describeHit(el)}`).toBe(
        "met",
      );
    }
    await tap(button(deleteGroup, "Keep"));
    await settled();
    expect(readyNode.querySelector('[role="group"][aria-label^="Delete "]')).toBeNull();

    await tap(button(readyNode, "Discard recording"));
    await settled();
    await tap(button(readyNode, "Delete recording"));
    await expect
      .poll(() => c.host.querySelector(`[data-recording-focus="${readyRow.id}"]`))
      .toBeNull();

    // Enable dictation discovery to verify native Retry tap and Upload confirmation's
    // `any-pointer-coarse:gap-y-4` row separation (vertical `.bk-hit` overlap between
    // Retry/Upload-confirm and the `mt-2` action row below is tracked in #5197).
    flushSync(() =>
      c.root.stores.voice.setState({
        discovery: { snapshot: deepgramDiscovery(true), at: Date.now() + 24 * 60 * 60_000 },
      }),
    );
    await expect.poll(() => button(interruptedNode, "Retry transcription of")).toBeTruthy();
    await tap(button(interruptedNode, "Retry transcription of"));
    await settled();
    const uploadGroup = interruptedNode.querySelector<HTMLElement>(
      '[role="group"][aria-label^="Upload "]',
    )!;
    expect(uploadGroup, "native tap opens Retry upload confirmation").not.toBeNull();
    const uploadActions = uploadGroup.querySelector<HTMLElement>(".flex-wrap")!;
    expect(
      getComputedStyle(uploadActions).rowGap,
      "upload confirm row uses any-pointer-coarse:gap-y-4",
    ).toBe(coarse ? "16px" : "8px");
    await tap(button(uploadGroup, "Cancel"));
    await settled();
  });

  test(`local recording sheet pointer targets, coarse row gap, and native tap at ${width}px`, async (ctx) => {
    const coarse = inject("railPointer") !== "fine";
    await sizeViewport(width, 900);
    expect(window.innerWidth, "actual sheet cell width").toBe(width);
    const c = fixture(ctx);
    await c.ready();
    c.host.style.cssText +=
      ";position:relative;overflow:visible;margin-top:500px;height:0;max-width:720px;margin-inline:auto";
    c.root.stores.voice.getState().setLocal("recording");
    let stopped = 0;
    flushSync(() =>
      c.react.render(
        <BrainUiProvider root={c.root}>
          <LocalRecordingSheet
            open
            onStop={async () => {
              stopped++;
            }}
            onDiscard={async () => {}}
          />
        </BrainUiProvider>,
      ),
    );
    await settled();

    const sheet = c.host.querySelector<HTMLElement>("[data-local-recording-sheet]")!;
    const mainRow = sheet.querySelector<HTMLElement>(".flex-wrap")!;
    expect(
      getComputedStyle(mainRow).rowGap,
      "sheet action row uses any-pointer-coarse:gap-y-4",
    ).toBe(coarse ? "16px" : "8px");
    for (const control of sheet.querySelectorAll<HTMLElement>("button,[role=button]")) {
      expect(touchFloor(control), `44px sheet target: ${describeHit(control)}`).toBe("met");
    }

    await tap(button(sheet, "Discard"));
    await settled();
    const confirmRow = sheet.querySelector<HTMLElement>(".flex-wrap")!;
    expect(
      getComputedStyle(confirmRow).rowGap,
      "sheet confirm row uses any-pointer-coarse:gap-y-4",
    ).toBe(coarse ? "16px" : "8px");
    for (const control of sheet.querySelectorAll<HTMLElement>("button,[role=button]")) {
      expect(touchFloor(control), `44px sheet confirm target: ${describeHit(control)}`).toBe("met");
    }

    await tap(button(sheet, "Keep recording"));
    await settled();
    await tap(button(sheet, "Stop and save"));
    expect(stopped).toBe(1);
  });
}
