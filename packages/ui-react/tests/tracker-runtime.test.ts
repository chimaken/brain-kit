import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { Browser, BrowserContextOptions, Page } from "playwright";
import { createRecordingObservability, resolveServerConfig } from "@schlessera/brain-ui-server";
import { requireTurnFreeSpace } from "../../ui-server/tests/helpers/turn-free-space.js";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";

// Trackers end to end (#948, D52 §4), on the real public ChatPage in real
// Chrome against the real app and its recovery route: leave a running
// session by New chat, let it finish unwatched, reload, open it again. The
// tracker must survive the reload, take its times from the host, and clear
// only once the latest turn is actually on screen: not while a panel covers
// Chat, not while the transcript is scrolled up. Keyless: the backend is
// scripted, and each turn waits until the test lets it finish.
const executablePath = chromePath("tracker-runtime.test.ts");

let host: RuntimeHost | undefined;
let backend: AgentBackend;
let browser: Browser | undefined;
let origin = "";
let sequence = 0;
const transcripts = new Map<string, SessionHistoryMessage[]>();
const gates = new Map<string, () => void>();
const turnsStarted: string[] = [];

/** A long answer, so the transcript scrolls at every width. */
const LOG = Array.from(
  { length: 60 },
  (_, i) => `Day ${i + 1}: the wax held, and the crew rowed on.`,
).join("\n\n");

beforeAll(async () => {
  if (!executablePath) return;
  backend = {
    id: "trackers-scripted",
    capabilities: {
      resume: true,
      permissions: false,
      thinking: false,
      attachments: false,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "trackers-scripted", label: "Local fixture" }],
    listSessions: async () =>
      [...transcripts.keys()].map((id) => ({
        id,
        title: "The voyage home",
        createdAt: 1,
        lastActiveAt: 2,
        totalCostUsd: 0,
        numTurns: 1,
      })),
    getHistory: async (sessionId) => structuredClone(transcripts.get(sessionId) ?? []),
    async startTurn({ prompt: contextPrompt, bridge, sessionId: resumed }) {
      // Route the fixture command independently of appended host budget context.
      const prompt = contextPrompt.split("\n", 1)[0]!;
      const sessionId = resumed ?? `odysseus-voyage-${++sequence}`;
      turnsStarted.push(sessionId);
      bridge.emit({ type: "session_info", sessionId, isNew: !resumed });
      const transcript = transcripts.get(sessionId) ?? [];
      transcripts.set(sessionId, transcript);
      transcript.push({ role: "user", content: prompt, toolCalls: [] });
      bridge.emit({ type: "text_delta", sessionId, text: "Setting out. " });
      await new Promise<void>((release) => gates.set(prompt, release));
      transcript.push({ role: "assistant", content: `Setting out. ${LOG}`, toolCalls: [] });
      bridge.emit({ type: "text_delta", sessionId, text: LOG });
      bridge.emit({
        type: "result",
        sessionId,
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      });
    },
  };
}, 180_000);

// The real app, client and Chrome around the scripted backend (#4841). The
// package build comes before Chrome's own 120 s launch watchdog, so this hook
// allows more than the setup did as one hook.
beforeAll(async () => {
  if (!executablePath) return;
  host = await startRuntimeHost({
    file: "tracker-runtime.test.ts",
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-trackers-",
    client: resolve(import.meta.dir, "fixtures/tracker-runtime-client.ts"),
    seed: async ({ brain }) => requireTurnFreeSpace(brain),
    page: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
    app: {
      backend,
      observability: createRecordingObservability(),
      turnTimeoutMs: 60_000,
      config: ({ brain, db }) =>
        resolveServerConfig({
          BRAIN_PATH: brain,
          DB_PATH: db,
          AUTH_MODE: "none",
          HOST: "127.0.0.1",
          NODE_ENV: "test",
          BRAIN_UI_PRICING_DISCOVERY: "0",
          BRAIN_UI_MODEL_DISCOVERY: "0",
        }),
    },
  });
  ({ browser, origin } = host);
}, 240_000);

afterAll(async () => {
  for (const release of gates.values()) release();
  await host?.close();
});

type Fixture = {
  connected(): boolean;
  activeSessionId(): string | null;
  views(): Array<{
    sessionId: string;
    state: string;
    cleared: boolean;
    startedAt: number | null;
    endedAt: number | null;
    turnId: string | null;
  }>;
  records(): Record<string, { seen: { turnId: string; basis: string } | null }>;
  lastTurnId(): string | null;
  setSessionPanel(open: boolean): void;
  setFilePanel(open: boolean): void;
  announced(): string;
  resume(sessionId: string): void;
};

/** From 1280 Sessions is the pane beside the transcript and the pills are not drawn (D52 §8). */
const wide = (run: { options: BrowserContextOptions }) =>
  (run.options.viewport?.width ?? 0) >= 1280;
const fixture = <T>(page: Page, fn: (f: Fixture) => T) =>
  page.evaluate(`(${fn.toString()})(window.__trackers)`) as Promise<T>;

async function until(page: Page, predicate: string, timeout = 15_000) {
  await page.waitForFunction(
    `(() => { const f = window.__trackers; return ${predicate}; })()`,
    undefined,
    { timeout },
  );
}

async function release(prompt: string) {
  for (let i = 0; i < 200 && !gates.has(prompt); i++) await Bun.sleep(25);
  const gate = gates.get(prompt);
  if (!gate) throw new Error(`No turn is waiting on ${prompt}`);
  gates.delete(prompt);
  gate();
}

// Theme parity belongs to Conversation/Session theme (Phone/DesktopPane) and
// the shared chrome stories; see docs/process/theme-parity.md. Each cell here
// keeps distinct viewport, touch/mobile or motion inputs for native recovery,
// seen observation, announcements and focus. Theme alone adds no runtime cell.
const runs: Array<{ name: string; theme: "dark" | "light"; options: BrowserContextOptions }> = [
  {
    name: "320 phone, dark, coarse pointer",
    theme: "dark",
    options: { viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true },
  },
  {
    name: "390 phone, light, coarse pointer",
    theme: "light",
    options: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  },
  {
    name: "480 tablet, dark, coarse pointer",
    theme: "dark",
    options: { viewport: { width: 480, height: 800 }, hasTouch: true },
  },
  {
    name: "900 short viewport, light, reduced motion",
    theme: "light",
    options: { viewport: { width: 900, height: 480 }, reducedMotion: "reduce" },
  },
  {
    name: "1280 desktop, dark",
    theme: "dark",
    options: { viewport: { width: 1280, height: 800 } },
  },
  {
    name: "1440 desktop, light, reduced motion",
    theme: "light",
    options: { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" },
  },
];

describe.skipIf(!executablePath)("mounted trackers", () => {
  for (const run of runs) {
    test(`${run.name}: left running, finished unwatched, reloaded, cleared only once seen`, async () => {
      const context = await browser!.newContext(run.options);
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await context.addInitScript((theme) => {
        document.documentElement.dataset.theme = theme;
        if (theme === "dark") document.documentElement.classList.add("dark");
      }, run.theme);
      const page = await context.newPage();
      const prompt = `Sail past the Sirens (${run.name})`;
      try {
        await page.goto(origin);
        await until(page, "f?.connected()");
        const composer = page.locator("textarea.bk-composer");
        await composer.fill(prompt);
        await composer.locator("..").locator('[aria-label="Send"]').waitFor();
        await composer.press("Enter");
        await until(page, "f.activeSessionId() !== null && f.lastTurnId() !== null");
        const sessionId = (await fixture(page, (f) => f.activeSessionId()))!;
        // Watching it: nothing is tracked.
        expect(await fixture(page, (f) => f.views().length)).toBe(0);

        // New chat while it runs: one tracker, running. From 1280 New chat
        // is the Sessions pane's New conversation (D52 §1).
        await page
          .getByRole("button", { name: wide(run) ? "New conversation" : "New chat", exact: true })
          .click();
        await until(page, "f.views().length === 1");
        expect(
          await fixture(page, (f) => f.views().map((v) => [v.sessionId, v.state, v.cleared])),
        ).toEqual([[sessionId, "running", false]]);
        expect(await fixture(page, (f) => f.activeSessionId())).toBeNull();

        // It finishes unwatched: done, with the host's own times.
        await release(prompt);
        await until(page, "f.views()[0]?.state === 'done' && f.views()[0]?.endedAt !== null");
        const done = (await fixture(page, (f) => f.views()[0]))!;
        expect(done.startedAt).not.toBeNull();
        expect(done.endedAt!).toBeGreaterThanOrEqual(done.startedAt!);

        // A reload keeps it, and the host confirms it again.
        await page.reload();
        await until(page, "f?.connected()");
        await until(page, "f.views()[0]?.state === 'done' && f.views()[0]?.endedAt !== null");
        expect(
          await fixture(page, (f) => f.views().map((v) => [v.sessionId, v.state, v.cleared])),
        ).toEqual([[sessionId, "done", false]]);

        // Opened behind the session panel: selected, its answer replayed
        // with the host-proven turn, and still not seen. From 1280 Sessions
        // is a pane beside Chat, so Files is the panel that covers it.
        if (wide(run)) await fixture(page, (f) => f.setFilePanel(true));
        else await fixture(page, (f) => f.setSessionPanel(true));
        await fixture(page, (f) => f.resume(f.views()[0]!.sessionId));
        await until(page, `f.lastTurnId() === f.views()[0]?.turnId`);
        await page
          .getByText("Day 60: the wax held, and the crew rowed on.")
          .waitFor({ state: "attached" });
        expect(await fixture(page, (f) => f.views()[0]!.cleared)).toBe(false);

        // Scrolled up, with the panel closed: still not seen.
        await page.evaluate(() => {
          const column = document.querySelector("[data-reading-column]")!.parentElement!;
          column.scrollTop = 0;
          column.dispatchEvent(new Event("scroll"));
        });
        if (wide(run)) await fixture(page, (f) => f.setFilePanel(false));
        else await fixture(page, (f) => f.setSessionPanel(false));
        const disc = page.getByRole("button", { name: "Scroll to latest", exact: true });
        await disc.waitFor();
        await page.waitForTimeout(150);
        expect(await fixture(page, (f) => f.views()[0]!.cleared)).toBe(false);

        // The latest turn on screen: seen, by proof.
        if (run.options.hasTouch) await disc.tap();
        else await disc.click();
        try {
          await until(page, "f.views()[0]?.cleared === true", 5000);
        } catch (error) {
          // What the observer saw, so a failure here says which condition held it.
          console.error(
            "tracker state",
            JSON.stringify(await page.evaluate("window.__trackers.debug()")),
          );
          throw error;
        }
        const seen = await fixture(page, (f) => Object.values(f.records())[0]!.seen);
        expect(seen).toMatchObject({ basis: "proof", turnId: done.turnId! });
        // Recovery reads and seen observation started no model turn.
        expect(turnsStarted.filter((id) => id === sessionId)).toHaveLength(1);
      } finally {
        await context.close();
        // A run that failed mid-way must not leave its turn running into the
        // next one, where the host would announce it as unwatched work.
        gates.get(prompt)?.();
        gates.delete(prompt);
      }
    }, 90_000);

    // #950: the same tracker, drawn where D52 puts it and opened from there
    // with a real click or tap: the left half of the row above the composer
    // below 1280, the Sessions pane's Working group from 1280. Opening it
    // reattaches without a turn, shows the latest turn, moves focus as §4
    // rules, and that is what clears it. `done` is announced once, while it
    // happens; the reload's cold hydration announces nothing.
    test(`${run.name}: drawn in the strip or the pane, announced once, opened and cleared from there`, async () => {
      const context = await browser!.newContext(run.options);
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await context.addInitScript((theme) => {
        document.documentElement.dataset.theme = theme;
        if (theme === "dark") document.documentElement.classList.add("dark");
      }, run.theme);
      const page = await context.newPage();
      const prompt = `Bind the crew to the mast (${run.name})`;
      const strip = page.locator(
        '[data-row-half="left"] [data-session-strip] [data-pill][role="button"]',
      );
      const pane = page.locator('section[data-sessions-pane] [data-working-row] [role="button"]');
      const tracker = wide(run) ? pane : strip;
      try {
        await page.goto(origin);
        await until(page, "f?.connected()");
        const composer = page.locator("textarea.bk-composer");
        await composer.fill(prompt);
        await composer.locator("..").locator('[aria-label="Send"]').waitFor();
        await composer.press("Enter");
        await until(page, "f.activeSessionId() !== null && f.lastTurnId() !== null");
        const sessionId = (await fixture(page, (f) => f.activeSessionId()))!;
        const started = turnsStarted.filter((id) => id === sessionId).length;
        await page
          .getByRole("button", { name: wide(run) ? "New conversation" : "New chat", exact: true })
          .click();
        await until(page, "f.views().length === 1");

        // Drawn once, where the width puts it, named for the host's title.
        await tracker.first().waitFor();
        expect(await tracker.count(), "one tracker drawn").toBe(1);
        expect(await (wide(run) ? strip : pane).count(), "and not in the other place").toBe(0);
        await page.waitForFunction(
          (sel) =>
            (document.querySelector(sel)?.getAttribute("aria-label") ?? "").startsWith(
              "The voyage home, running",
            ),
          wide(run)
            ? 'section[data-sessions-pane] [data-working-row] [role="button"]'
            : '[data-row-half="left"] [data-pill][role="button"]',
          { timeout: 15_000 },
        );
        if (wide(run)) {
          // Listed once: in Working, not again in its date group.
          expect(
            await page.locator(`section[data-sessions-pane] [data-session="${sessionId}"]`).count(),
          ).toBe(1);
        }

        // Finishing unwatched is announced, once.
        await page.evaluate(() => {
          const live = document.querySelector("[data-working-live]")!;
          (window as unknown as { __spoken: string[] }).__spoken = [];
          new MutationObserver(() =>
            (window as unknown as { __spoken: string[] }).__spoken.push(live.textContent ?? ""),
          ).observe(live, { childList: true, subtree: true, characterData: true });
        });
        await release(prompt);
        await until(page, "f.views()[0]?.state === 'done'");
        await until(page, "f.announced() === 'The voyage home is done.'");
        await page.waitForTimeout(300);
        expect((await page.evaluate("window.__spoken")) as string[], "spoken once").toEqual([
          "The voyage home is done.",
        ]);

        // Cold hydration says nothing.
        await page.reload();
        await until(page, "f?.connected()");
        await until(page, "f.views()[0]?.state === 'done' && f.views()[0]?.endedAt !== null");
        await tracker.first().waitFor();
        await page.waitForTimeout(300);
        expect(await fixture(page, (f) => f.announced()), "a reload announces nothing").toBe("");

        // Opened from where it is drawn, by a real click or tap.
        const box = (await tracker.first().boundingBox())!;
        expect(box.height, "a 44px target").toBeGreaterThanOrEqual(44);
        if (run.options.hasTouch) await tracker.first().tap();
        else await tracker.first().click();
        await until(page, `f.activeSessionId() === ${JSON.stringify(sessionId)}`);
        await page
          .getByText("Day 60: the wax held, and the crew rowed on.")
          .waitFor({ state: "attached" });
        // The latest turn is on screen, so the observer clears it, by proof.
        try {
          await until(page, "f.views()[0]?.cleared === true", 10_000);
        } catch (error) {
          console.error(
            "tracker state",
            JSON.stringify(await page.evaluate("window.__trackers.debug()")),
          );
          throw error;
        }
        expect(await fixture(page, (f) => Object.values(f.records())[0]!.seen)).toMatchObject({
          basis: "proof",
        });
        const bottom = await page.evaluate(() => {
          const el = document.querySelector("[data-reading-column]")!.parentElement!;
          return el.scrollHeight - el.scrollTop - el.clientHeight;
        });
        expect(bottom, "at the latest turn").toBeLessThan(20);
        // Focus: the composer from 480 up; nowhere on a phone, so no keyboard.
        // Focus moves once the replay has gone quiet.
        await page.waitForTimeout(300);
        const focused = await page.evaluate(
          () => document.activeElement?.matches("textarea[data-composer]") ?? false,
        );
        expect(focused, "focus").toBe((run.options.viewport?.width ?? 0) >= 480);
        expect(await tracker.count(), "the cleared tracker is no longer drawn").toBe(0);
        // Reattaching started no turn, and opening announced nothing.
        expect(turnsStarted.filter((id) => id === sessionId)).toHaveLength(started);
        expect(await fixture(page, (f) => f.announced())).toBe("");
      } finally {
        await context.close();
        gates.get(prompt)?.();
        gates.delete(prompt);
      }
    }, 90_000);
  }

  test("a failed read after cold recovery does not reannounce an old completion", async () => {
    const context = await browser!.newContext(runs[4]!.options);
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    const prompt = "Read the voyage after the storm";
    try {
      await page.goto(origin);
      await until(page, "f?.connected()");
      const composer = page.locator("textarea.bk-composer");
      await composer.fill(prompt);
      await composer.locator("..").locator('[aria-label="Send"]').waitFor();
      await composer.press("Enter");
      await until(page, "f.activeSessionId() !== null && f.lastTurnId() !== null");
      const sessionId = (await fixture(page, (f) => f.activeSessionId()))!;
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      await until(page, "f.views().length === 1");
      await release(prompt);
      await until(page, "f.views()[0]?.state === 'done' && f.views()[0]?.endedAt !== null");

      await page.reload();
      await until(page, "f?.connected()");
      await until(page, "f.views()[0]?.state === 'done' && f.views()[0]?.endedAt !== null");
      expect(await fixture(page, (f) => f.announced()), "cold recovery is a baseline").toBe("");

      // Files covers Chat at this width while the Sessions pane stays usable.
      // The answer cannot be seen while two later reads fail and recover.
      await fixture(page, (f) => f.setFilePanel(true));
      let available = false,
        refused = 0;
      await page.route(`${origin}/api/sessions/${sessionId}/recovery`, (route) => {
        if (available) return route.continue();
        refused++;
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Recovery read unavailable" }),
        });
      });
      await fixture(page, (f) => f.resume(f.views()[0]!.sessionId));
      await until(page, "f.views()[0]?.state === 'cant_check' && f.views()[0]?.settled === true");
      expect(refused, "the later read actually failed").toBeGreaterThan(0);
      expect(
        await fixture(page, (f) => f.views()[0]!.cleared),
        "covered Chat cannot clear its tracker",
      ).toBe(false);
      expect(await fixture(page, (f) => f.announced())).toBe("");

      available = true;
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      await until(page, "f.activeSessionId() === null");
      await fixture(page, (f) => f.setFilePanel(true));
      await fixture(page, (f) => f.resume(f.views()[0]!.sessionId));
      await until(page, "f.views()[0]?.state === 'done' && f.views()[0]?.endedAt !== null");
      await page
        .getByText("Day 60: the wax held, and the crew rowed on.")
        .waitFor({ state: "attached" });
      await page.waitForTimeout(300);
      expect(
        await fixture(page, (f) => f.announced()),
        "RECOVERY_DOES_NOT_REANNOUNCE_OLD_COMPLETION",
      ).toBe("");
      expect(
        turnsStarted.filter((id) => id === sessionId),
        "recovery starts no work",
      ).toHaveLength(1);
    } finally {
      await context.close();
      gates.get(prompt)?.();
      gates.delete(prompt);
    }
  }, 90_000);
});
