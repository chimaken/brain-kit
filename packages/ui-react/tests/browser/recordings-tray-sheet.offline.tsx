/// <reference types="@vitest/browser-playwright" />
import { pixels, cornerInk } from "../../../ui-kit/tests/visual/focus-pixels.js";
import { expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { BrainUiProvider } from "../../src/root-context.js";
import { READING_COLUMN_ATTR } from "../../src/lib/client-environment.js";
import { SAVED_AUDIO_UNAVAILABLE } from "../../src/components/voice/recordings-tray.js";
import { LocalRecordingSheet } from "../../src/components/voice/local-recording-sheet.js";
import { installWavMicrophone } from "./offline/fake-microphone.ts";
import { generateWav, AUDIO_FIXTURES } from "./offline/audio-fixtures.ts";
import { describeHit, touchFloor } from "./hit-reach.js";
import { deepgramDiscovery } from "../fixtures/dictation-discovery.js";
import {
  expectNoAxeViolations,
  installConsumerStyles,
  setDocumentTheme,
  sizeViewport,
} from "./harness.js";
import { TEXT, wait, settled, fixture, tap, button, expand } from "./recordings-tray-scene.js";

// The recordings tray and local recording sheet at every width and theme: copy,
// focus, reach and axe, split from recordings-tray.offline.tsx (#5266).

installConsumerStyles();

for (const theme of ["dark", "light"])
  for (const width of [320, 390, 900, 1280]) {
    test(`tray anchors messages, isolates accounts, keeps actions local and accessible at ${width}px ${theme}`, async (ctx) => {
      await sizeViewport(width, 900);
      expect(window.innerWidth, "actual browser cell width").toBe(width);
      setDocumentTheme(theme);
      const c = fixture(ctx);
      await c.ready();
      const chat = c.root.stores.chat.getState();
      chat.setActiveSession("ithaca");
      // Its history is here (#1328): a reconnect asks for nothing more.
      chat.setMessages("ithaca", []);
      for (let i = 0; i < 24; i++)
        chat.addUserMessage("ithaca", `The fleet is crossing the harbour. Voyage note ${i}.`);
      c.mountChat();
      await settled();
      // Arrival rows may wrap messages. Locate the actual scroll owner from
      // the reading column rather than counting parents from a message.
      const column = c.host.querySelector<HTMLElement>(`[${READING_COLUMN_ATTR}]`)!;
      const scroller = column.parentElement!;
      expect(getComputedStyle(scroller).overflowY, "the transcript owns scrolling").toBe("auto");
      expect(
        scroller.scrollHeight - scroller.clientHeight,
        "the fixture has room to scroll away from the tail",
      ).toBeGreaterThan(240);
      scroller.scrollTop = 220;
      expect(scroller.scrollTop, "the real scroll owner accepts the reading position").toBe(220);
      scroller.dispatchEvent(new Event("scroll"));
      await wait(50);
      expect(scroller.scrollTop, "the reader is above the tail").toBeGreaterThan(0);
      expect(
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        "the reader stays away from the tail",
      ).toBeGreaterThan(20);
      expect(
        c.host.querySelector('[aria-label="Scroll to latest"]'),
        "reading mode disabled tailing",
      ).not.toBeNull();
      const anchor = [...c.host.querySelectorAll<HTMLElement>("[data-transcript-anchor]")].find(
        (el) => el.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top,
      )!;
      const top = anchor.getBoundingClientRect().top;
      // The tray's Transcribe control waits on dictation discovery (#3709). Known
      // up front, it renders with the tray, so this measures the tray appearing
      // rather than a later discovery answer growing it.
      c.root.stores.voice.setState({
        discovery: { snapshot: deepgramDiscovery(false), at: Date.now() + 24 * 60 * 60_000 },
      });
      const requestsBefore = c.net.requests.length;
      const framesBefore = c.net.frames.length;
      const row = await c.seed("interrupted");
      const card = await c.seed("transcript-ready", TEXT, "2026-07-12T09:00:00");
      await expect.poll(() => c.host.querySelector("[data-recordings-tray]")).toBeTruthy();
      await settled();
      expect(
        Math.abs(anchor.getBoundingClientRect().top - top),
        "tray appearance preserves first visible message",
      ).toBeLessThanOrEqual(1);
      await expand(c);
      expect(
        Math.abs(anchor.getBoundingClientRect().top - top),
        "tray expansion preserves first visible message",
      ).toBeLessThanOrEqual(1);
      const trayBox = c.host
        .querySelector<HTMLElement>("[data-recordings-tray]")!
        .getBoundingClientRect();
      expect(trayBox.height, "expanded tray fits forty percent of viewport").toBeLessThanOrEqual(
        window.innerHeight * 0.4 + 1,
      );
      expect(trayBox.width, "desktop tray stays within the 720px measure").toBeLessThanOrEqual(
        Math.min(window.innerWidth, 720) + 1,
      );
      expect(c.host.textContent).toContain("interrupted");
      expect(c.host.textContent).toContain("saved up to 0:01 — the end may be missing");
      expect(c.host.textContent).toContain(
        "Kept in this browser. Not protected from someone who can use this device.",
      );
      flushSync(() => c.root.stores.connection.getState().setWsStatus("disconnected"));
      expect(c.host.textContent).toContain("needs the host");
      flushSync(() => c.root.stores.connection.getState().setWsStatus("connected"));
      await settled();
      expect(c.host.textContent).toContain(SAVED_AUDIO_UNAVAILABLE);
      expect(
        [...c.host.querySelectorAll("button,[role=button]")].some((el) =>
          el.textContent?.includes("Transcribe"),
        ),
        "no actionable saved-audio transcription",
      ).toBe(false);
      await tap(button(c.host, "Play recording"));
      await expect.poll(() => c.host.querySelector("audio")?.getAttribute("src")).toMatch(/^blob:/);
      await tap(button(c.host, "Discard recording"));
      await settled();
      expect(document.activeElement?.textContent).toBe("Keep");
      expect(c.host.textContent).toContain(
        "Delete the recording and its transcript from this device?",
      );
      await expectNoAxeViolations(
        c.host.querySelector<HTMLElement>("[data-recordings-tray]")!,
        { rules: { region: { enabled: false } } },
        "tray axe violations",
      );
      for (const el of c.host.querySelectorAll<HTMLElement>(
        "[data-recordings-tray] button,[data-recordings-tray] [role=button]",
      )) {
        expect(touchFloor(el), `44px touch target: ${describeHit(el)}`).toBe("met");
      }
      await tap(button(c.host, "Keep"));
      await expect
        .poll(() => document.activeElement?.getAttribute("aria-label"), {
          message: "Keep restores row Discard focus",
        })
        .toContain("Discard recording");
      await tap(button(c.host, "Discard recording"));
      await settled();
      await tap(button(c.host, "Delete recording"));
      await expect
        .poll(() => (document.activeElement as HTMLElement)?.dataset.recordingFocus)
        .toBe(card.id);
      const cardNode = c.host.querySelector<HTMLElement>(`[data-recording-focus="${card.id}"]`)!;
      await tap(button(cardNode, "Discard recording"));
      await settled();
      await tap(button(cardNode, "Delete recording"));
      await expect.poll(() => c.host.querySelector("[data-recordings-tray]")).toBeNull();
      await expect
        .poll(() => document.activeElement?.matches("textarea[data-composer]"))
        .toBe(true);
      expect(
        c.net.requests
          .slice(requestsBefore)
          .filter((r) => !(r.method === "GET" && /\/voice\/(capabilities|providers)$/.test(r.url))),
        "local actions send no HTTP beyond read-only speech discovery",
      ).toEqual([]);
      expect(c.net.frames.slice(framesBefore), "local actions send no socket frames").toEqual([]);
      expect(await c.root.recordings!.get(row.partition, row.id)).toBeUndefined();
      const a = await c.seed();
      await expect.poll(() => c.host.querySelector("[data-recordings-tray]")).toBeTruthy();
      flushSync(() => c.root.stores.connection.getState().setVpnStatus("unauthorized"));
      expect(
        c.host.querySelector("[data-recordings-tray]"),
        "auth loss hides stale inventory synchronously",
      ).toBeNull();
      flushSync(() => c.root.stores.connection.getState().setVpnStatus("connected", "penelope"));
      await settled();
      expect(c.host.textContent).not.toContain(TEXT);
      expect(c.host.querySelector("[data-recordings-tray]")).toBeNull();
      await expect(c.root.recordings!.get(a.partition, a.id)).rejects.toThrow("does not hold");
    });
  }

for (const theme of ["dark", "light"])
  for (const width of [320, 390, 900, 1280]) {
    test(`local sheet has honest copy, a silent timer and Keep focus; Stop calls its local handler at ${width}px ${theme}`, async (ctx) => {
      await sizeViewport(width, 900);
      setDocumentTheme(theme);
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
      expect(c.host.textContent).toContain("Recording on this device");
      expect(c.host.textContent).toContain(
        "Stays on this device. Nothing is uploaded until you tap Transcribe.",
      );
      expect(c.host.textContent).toContain("left");
      await expectNoAxeViolations(c.host, { rules: { region: { enabled: false } } });
      const box = c.host
        .querySelector<HTMLElement>("[data-local-recording-sheet]")!
        .getBoundingClientRect();
      expect(box.left, "sheet stays inside the viewport").toBeGreaterThanOrEqual(0);
      expect(box.right, "sheet stays inside the viewport").toBeLessThanOrEqual(width);
      for (const control of c.host.querySelectorAll<HTMLElement>("button,[role=button]")) {
        expect(touchFloor(control), `44px touch target: ${describeHit(control)}`).toBe("met");
      }
      const status = c.host.querySelector("[role=status]")!.textContent;
      await wait(1100);
      expect(
        c.host.querySelector("[role=status]")!.textContent,
        "timer never changes live text",
      ).toBe(status);
      await tap(button(c.host, "Discard"));
      await settled();
      expect(c.host.textContent).toContain("Discard this recording? This can\u0027t be undone.");
      expect(document.activeElement?.textContent).toBe("Keep recording");
      await tap(button(c.host, "Keep recording"));
      await expect
        .poll(() => document.activeElement?.getAttribute("aria-label"), {
          message: "Keep restores sheet Discard focus",
        })
        .toBe("Discard");
      await tap(button(c.host, "Stop and save"));
      expect(stopped).toBe(1);
    });
  }

for (const theme of ["dark", "light"])
  for (const width of [320, 390, 900, 1280]) {
    test(`real local capture sheet Stop restores mic focus and Discard keeps its explicit confirm at ${width}px ${theme}`, async (ctx) => {
      await sizeViewport(width, 900);
      setDocumentTheme(theme);
      expect(window.innerWidth, "actual sheet cell width").toBe(width);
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
      await expect
        .poll(
          () =>
            Number(
              c.host
                .querySelector('[role="meter"][aria-label="Microphone level"]')
                ?.getAttribute("aria-valuenow"),
            ),
          { message: "recorded audio reaches the rendered meter" },
        )
        .toBeGreaterThan(0);
      await expect
        .poll(
          () =>
            c.host.querySelector<HTMLElement>('[role="meter"] > div')?.getBoundingClientRect()
              .width ?? 0,
          { message: "microphone activity paints a nonzero bar" },
        )
        .toBeGreaterThan(0);
      await audioCommitted;
      await settled();
      await tap(button(c.host, "Stop and save"));
      await expect.poll(() => c.host.querySelector("[data-local-recording-sheet]")).toBeNull();
      await expect
        .poll(() => document.activeElement?.getAttribute("aria-label"), {
          message: "Stop returns focus to mic",
        })
        .toBe("Record on this device");
      expect(await c.root.recordings!.list("account:odysseus")).toHaveLength(1);
      await expect
        .poll(() => button(c.host, "Record on this device"), {
          message: "the asynchronous microphone support probe exposes the local recording action",
        })
        .toBeTruthy();
      const secondAudioCommitted = c.nextAudioCommit();
      await tap(button(c.host, "Record on this device"));
      await expect.poll(() => c.host.querySelector("[data-local-recording-sheet]")).toBeTruthy();
      await secondAudioCommitted;
      await settled();
      await tap(
        button(c.host.querySelector<HTMLElement>("[data-local-recording-sheet]")!, "Discard"),
      );
      await expect.poll(() => document.activeElement?.textContent).toBe("Keep recording");
      await tap(button(c.host, "Discard recording"));
      await expect.poll(() => c.root.stores.voice.getState().local).toBe("idle");
      await expect
        .poll(async () => (await c.root.recordings!.list("account:odysseus")).length, {
          message: "discard only removes current capture",
        })
        .toBe(1);
    });
  }

for (const theme of ["dark", "light"])
  for (const width of [320, 1280])
    test(`batch5 recordings disclosure target and focus ${theme} ${width}`, async (ctx) => {
      await sizeViewport(width, 800);
      setDocumentTheme(theme);
      const c = fixture(ctx);
      await c.ready();
      await c.seed("interrupted");
      c.renderTray();
      await expand(c);
      const named = page
        .elementLocator(c.host)
        .getByRole("button", { name: /^On this device · 1 recording ·/ });
      const header = named.element() as HTMLElement;
      header.focus();
      await userEvent.keyboard("{ArrowRight}");
      const css = getComputedStyle(header);
      const rect = header.getBoundingClientRect();
      expect(
        [
          header.getAttribute("aria-expanded") === "true",
          rect.height >= 44,
          header.contains(document.elementFromPoint(rect.left + 2, rect.top + rect.height / 2)),
          css.outlineStyle === "solid",
          css.outlineWidth === "2px",
        ],
        "recordings disclosure has a name, 44px reach and visible row focus",
      ).toEqual([true, true, true, true, true]);
      const expanded = await pixels(
        await commands.focusCapture("[data-recordings-tray]", `${theme}-${width}-tray-expanded`),
      );
      expect
        .soft(cornerInk(expanded, theme, false, false, 12), "TRAY_TOP_LEFT_CONTINUOUS_INK")
        .toBeGreaterThan(3);
      expect
        .soft(cornerInk(expanded, theme, true, false, 12), "TRAY_TOP_RIGHT_CONTINUOUS_INK")
        .toBeGreaterThan(3);
      await userEvent.keyboard(" ");
      const collapsed = await pixels(
        await commands.focusCapture("[data-recordings-tray]", `${theme}-${width}-tray-collapsed`),
      );
      for (const right of [false, true])
        for (const bottom of [false, true]) {
          expect
            .soft(cornerInk(collapsed, theme, right, bottom, 12), "TRAY_COLLAPSED_CONTINUOUS_INK")
            .toBeGreaterThan(3);
        }
      expect(
        header.getAttribute("aria-expanded"),
        "recordings disclosure Space collapses the tray",
      ).toBe("false");
    });
