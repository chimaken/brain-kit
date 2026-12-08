import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { afterAll, beforeAll, expect, test as bunTest } from "bun:test";
import { Database } from "bun:sqlite";
import { pathToFileURL } from "node:url";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Browser } from "playwright";
import { createRecordingObservability, resolveServerConfig } from "@schlessera/brain-ui-server";
import { createWriterGate } from "../../ui-server/src/brain/writer-gate.js";
import { recordGovernanceEvent } from "../../ui-server/src/governance/events.js";
import { createClaudeWorkerState } from "../../ui-backend-claude/src/worker-state.js";
import { createStateLedger } from "../../host-runtime/src/server/worker-state-budget.js";
import { makeFakeBackend } from "../../ui-server/tests/helpers/fake-backend.js";
import { brainCliCommand, MIN_BRAIN_CLI_VERSION } from "../../ui-server/src/brain/client";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import {
  seedServingDb,
  writableTestConnection,
} from "../../ui-server/tests/helpers/serving-seed.js";
const executablePath = chromePath("turn-journal-runtime.test.ts");
// Every test in this file drives Chrome; without one they all skip.
const test = bunTest.skipIf(!executablePath);
const repo = resolve(import.meta.dir, "../../.."),
  password = "the bow only Odysseus can string",
  turnId = "odysseus-journal";
const skillPath = ".claude/skills/voyage-log/SKILL.md";
let taintSourceEventId = 0;
const observability = createRecordingObservability();
let host: RuntimeHost | undefined,
  root = "",
  origin = "",
  browser: Browser,
  app: NonNullable<RuntimeHost["app"]>;
async function child(args: string[]) {
  const process = Bun.spawn(args, { cwd: repo, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await hook.child("fixture-child", process);
  if (code !== 0) throw new Error(`Journal fixture build failed (${code})\n${out}${err}`);
}
const hook = runtimeHookPhases("turn-journal-runtime.test.ts");
beforeAll(async () => {
  if (!executablePath) return;
  const passwordHash = await Bun.password.hash(password);
  host = await startRuntimeHost({
    file: "turn-journal-runtime.test.ts",
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-journal-browser-",
    client: resolve(import.meta.dir, "fixtures/turn-journal-client.tsx"),
    seed: ({ brain }) =>
      hook.phase("fixture-seed-files", async () => {
        await mkdir(resolve(brain, "scripts"));
        await writeFile(
          resolve(brain, "scripts/brain-cli.ts"),
          `// Fixture-only startup version; real commands execute the release-candidate CLI source.\nif(process.argv.includes("--version"))console.log("${MIN_BRAIN_CLI_VERSION}");else await import(${JSON.stringify(pathToFileURL(resolve(repo, "packages/core/src/cli/brain.ts")).href)});\n`,
        );
        await writeFile(resolve(brain, "notes/voyage.md"), "Ithaca\r\n");
        await mkdir(resolve(brain, ".claude/skills/voyage-log"), { recursive: true });
        await writeFile(
          resolve(brain, skillPath),
          "# Voyage log\nOdysseus records the crossing.\n",
        );
        // Seed the excluded-path receipt explicitly; background cache writes are not test inputs.
        await writeFile(resolve(brain, ".gitignore"), "journal-ignored.tmp\n");
        await writeFile(
          resolve(brain, "journal-ignored.tmp"),
          "Odysseus prepares a temporary draft.\n",
        );
      }),
    app: {
      backend: makeFakeBackend({ id: "journal-fixture" }),
      observability,
      config: ({ brain, db }) =>
        resolveServerConfig({
          BRAIN_PATH: brain,
          DB_PATH: db,
          AUTH_MODE: "password",
          HOST: "127.0.0.1",
          NODE_ENV: "test",
          BRAIN_UI_PASSWORD_HASH: passwordHash,
          COOKIE_SECRET: "odysseus-journal-cookie-secret-0123456789",
          BRAIN_UI_PRICING_DISCOVERY: "0",
          BRAIN_UI_MODEL_DISCOVERY: "0",
        }),
    },
    page: async (started, { brain, scratch: root }) => {
      app = started!;
      return hook.phase("journal-and-assets", async () => {
        await app.wsHost.journal!.begin(
          turnId,
          {
            sessionId: "ithaca",
            actor: "interactive",
            model: null,
            profile: "governed",
            policyHash: null,
          },
          (error) => {
            throw error;
          },
        );
        await writeFile(resolve(brain, "notes/voyage.md"), "Athena charts the return.\r\n");
        await writeFile(
          resolve(brain, "journal-ignored.tmp"),
          "Athena revises the temporary draft.\n",
        );
        await writeFile(resolve(brain, skillPath), "# Voyage log\nAthena reviews the crossing.\n");
        seedServingDb(app.db, (db) =>
          db
            .query(
              "INSERT INTO sessions (id,title,created_at,last_active_at) VALUES ('ithaca','Homeward',1,1)",
            )
            .run(),
        );
        taintSourceEventId = seedServingDb(app.db, (db) =>
          recordGovernanceEvent(db, {
            kind: "taint",
            sessionId: "ithaca",
            turnId,
            actor: "interactive",
            model: null,
            profile: "governed",
            payload: {
              source: "web_fetch",
              tool: "WebFetch",
              detail: "Odysseus reads a harbour notice.",
            },
          }),
        ).id;
        seedServingDb(app.db, () => {
          for (const decision of ["approved", "declined"] as const)
            recordGovernanceEvent(app.db, {
              kind: "outward_action",
              sessionId: "ithaca",
              turnId,
              actor: "interactive",
              model: null,
              profile: "governed",
              payload: {
                tool: "Bash",
                input: JSON.stringify({ command: "git push origin main" }),
                inputTruncated: false,
                action: "git_push",
                target: "github.com/odysseus/voyage.git",
                historyRewrite: false,
                tainted: false,
                decision,
                rule: null,
              },
            });
        });
        await app.wsHost.journal!.finish(turnId);
        const seed = JSON.stringify({ turnId, summary: app.wsHost.journal!.summary(turnId) });
        const conflictPath = resolve(brain, "notes/crossing.md"),
          conflictId = "odysseus-conflict";
        await writeFile(
          conflictPath,
          "---\ntype: note\ntitle: Crossing\nupdated: 2026-07-12\n---\nInitial crossing.\n",
        );
        const metadata = {
          sessionId: "ithaca",
          actor: "interactive" as const,
          model: null,
          profile: "governed" as const,
          policyHash: null,
        };
        await app.wsHost.journal!.begin(conflictId, metadata, (error) => {
          throw error;
        });
        await app.wsHost.journal!.begin("athena-conflict", metadata, (error) => {
          throw error;
        });
        for (const owner of ["Odysseus", "Athena"]) {
          await child([
            "bash",
            "-c",
            'printf "%s" "$2" > "$1"',
            "odysseus-fixture",
            conflictPath,
            `---\ntype: note\ntitle: Crossing\nupdated: 2026-07-12\n---\n${owner} charts the crossing.\n`,
          ]);
          await app.wsHost.journal!.observe();
        }
        await app.wsHost.journal!.finish(conflictId);
        await app.wsHost.journal!.finish("athena-conflict");
        const memoryId = "odysseus-external-memory",
          saved = resolve(root, "claude-config"),
          project = `projects/${brain.replace(/[^a-zA-Z0-9]/g, "-")}`,
          memory = resolve(saved, project, "memory");
        await mkdir(memory, { recursive: true });
        await writeFile(resolve(memory, "voyage.md"), "Ithaca memory\r\n", { mode: 0o600 });
        const memoryState = createClaudeWorkerState(
          brain,
          { CLAUDE_CONFIG_DIR: saved },
          { ledger: createStateLedger() },
        );
        const temporary = resolve(root, "memory-worker");
        await mkdir(temporary);
        memoryState.populate(temporary);
        await app.wsHost.journal!.begin(memoryId, metadata, (error) => {
          throw error;
        });
        await writeFile(
          resolve(temporary, project, "memory/voyage.md"),
          "Athena remembers the crossing.\r\n",
        );
        // The Claude backend awaits copy-out before its turn ends (`TurnTerminal.release`); so does this fixture.
        await memoryState.persist(temporary, undefined, (change, save) =>
          app.wsHost.journal!.persistClaudeMemory(memoryId, change, save),
        );
        memoryState.release();
        await app.wsHost.journal!.finish(memoryId);
        const memorySeed = JSON.stringify({
          turnId: memoryId,
          summary: app.wsHost.journal!.summary(memoryId),
        });
        const conflictSeed = JSON.stringify({
          turnId: conflictId,
          summary: app.wsHost.journal!.summary(conflictId),
        });
        return `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Odysseus journal</title><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body{margin:0;background:var(--bk-color-canvas);color:var(--bk-color-ink)}main{padding:16px;max-width:900px}textarea{max-width:100%}</style></head><body><div id="app"></div><script>window.__journalSeed=${seed};window.__conflictSeed=${conflictSeed};window.__memorySeed=${memorySeed}</script><script type="module" src="/client.js"></script></body></html>`;
      });
    },
  });
  ({ scratch: root, origin, browser } = host);
}, 180_000);
// The tests' own writer gate, on a connection of their own: the app's is read-only while it serves.
let gateDb: Database | undefined;
const testGate = () =>
  createWriterGate((gateDb ??= writableTestConnection(app.db)), resolve(root, "brain"));
afterAll(() => {
  gateDb?.close();
  return host?.close();
});
async function scene(
  width = 1280,
  theme = "dark",
  replay = false,
  conflict = false,
  memory = false,
) {
  const context = await browser.newContext({
      viewport: { width, height: 800 },
      reducedMotion: "reduce",
    }),
    outside: string[] = [];
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : (outside.push(route.request().url()), route.abort()),
  );
  expect(
    (await context.request.post(`${origin}/api/auth/login`, { data: { password } })).status(),
  ).toBe(200);
  const page = await context.newPage(),
    errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(
    `${origin}/?${new URLSearchParams({ theme, ...(replay ? { replay: "1" } : {}), ...(conflict ? { conflict: "1" } : {}), ...(memory ? { memory: "1" } : {}) })}`,
  );
  try {
    await page.getByRole("button", { name: /changed file/ }).waitFor({ timeout: 5000 });
  } catch {
    const body = await page.locator("body").innerText();
    await context.close();
    throw new Error(`Journal scene failed: ${body}; ${errors.join("; ")}`);
  }
  return { context, page, outside };
}
// JournalTheme stories cover both themes on the actual journal and readers.
// Keep native widths, live/replay, zoom, keyboard focus, HTTP download bytes and
// real Revert/Undo file effects here with deterministic theme selection.
const journalRuntimeCells = [
  [320, "dark"],
  [1280, "light"],
] as const;
for (const [width, theme] of journalRuntimeCells)
  test(`journal configuration coverage keeps small changes first and preserves inspection ${theme} ${width}`, async () => {
    const { context, page, outside } = await scene(width, theme);
    let release: (() => void) | undefined,
      hold = false,
      fail = false,
      reads = 0;
    let started: (() => void) | undefined;
    const details = app.wsHost.journal!.details("ithaca", turnId)!;
    // UI-only response shape; the server capture control separately proves a
    // genuinely written similarly named file retains its bytes and class.
    const voyage = details.changes.find((change) => change.path === "notes/voyage.md")!;
    // A metadata-only index version (#2873) has size facts and no content hash.
    const index = {
      kind: "file" as const,
      mode: 0o644,
      ignored: false,
      metadataOnly: true as const,
    };
    const shown = {
      ...details,
      changes: [
        ...details.changes,
        { ...voyage, path: "notes/brain.db-shm", sequence: 999 },
        {
          ...voyage,
          path: ".brain-index/brain.db",
          sequence: 998,
          before: { ...index, bytes: 4096 },
          after: { ...index, bytes: 8192 },
        },
        {
          ...voyage,
          path: ".brain-index/brain.db-journal",
          sequence: 997,
          before: null,
          after: { ...index, kind: "symlink" as const, bytes: 20 },
        },
      ],
    };
    const missing = Array.from({ length: 733 }, (_, i) => ({
      path: `workspaces/${i}/brain.config.ts`,
      reason: "configuration_inputs_not_fully_identified",
    }));
    try {
      await page.route(`**/api/sessions/ithaca/turns/${turnId}/journal`, async (route) => {
        const read = ++reads;
        if (hold)
          await new Promise<void>((resolve) => {
            release = resolve;
            started?.();
          });
        if (fail)
          return route.fulfill({
            status: 503,
            json: { error: "Fixture retained read unavailable" },
          });
        await route.fulfill({
          json: {
            ...shown,
            missing: [
              ...missing,
              {
                path: read > 1 ? "notes/refetched.md" : "notes/unavailable.md",
                reason: "journal_capacity",
              },
            ],
          },
        });
      });
      await page.evaluate(
        (id) =>
          (window as any).__journalFixture.frame({
            type: "turn_journal",
            sessionId: "ithaca",
            turnId: id,
            journal: {
              ...(window as any).__journalSeed.summary,
              configurationCoverage: "incomplete",
            },
          }),
        turnId,
      );
      const disclosure = page.getByRole("button", { name: /changed file/ });
      expect(await disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(
        (await disclosure.getAttribute("aria-label")) ?? (await disclosure.innerText()),
        "COVERAGE_BADGE_HAS_ACCESSIBLE_DESCRIPTION",
      ).toContain("configuration coverage incomplete");
      const badge = await disclosure.locator("[data-disclosure-badge]").boundingBox(),
        trigger = await disclosure.boundingBox();
      expect(badge!.width, "COVERAGE_BADGE_REMAINS_VISIBLE").toBeGreaterThanOrEqual(13);
      expect(badge!.x + badge!.width, "COVERAGE_BADGE_OUTSIDE_TRUNCATION").toBeLessThanOrEqual(
        trigger!.x + trigger!.width,
      );
      expect(
        await disclosure.locator("[data-disclosure-badge]").evaluate((node) => {
          const rect = node.getBoundingClientRect();
          for (let parent = node.parentElement; parent; parent = parent.parentElement) {
            if (["hidden", "clip", "auto", "scroll"].includes(getComputedStyle(parent).overflowX)) {
              const clip = parent.getBoundingClientRect();
              if (rect.left < clip.left || rect.right > clip.right) return false;
            }
          }
          return true;
        }),
        "COVERAGE_BADGE_IS_NOT_CLIPPED",
      ).toBe(true);
      await disclosure.click();
      const note = page.getByRole("button", { name: "Review notes/voyage.md", exact: true });
      await page.getByRole("heading", { name: "What changed", exact: true }).waitFor();
      expect(
        await page.locator("[data-journal-change]").count(),
        "EVERY_RETAINED_CHANGE_HAS_ONE_ROW",
      ).toBe(shown.changes.length);
      expect(
        await page
          .locator("[data-journal-change]")
          .evaluateAll((nodes) =>
            nodes.every(
              (node) => node.checkVisibility() && node.getBoundingClientRect().height > 0,
            ),
          ),
        "EVERY_RETAINED_ROW_IS_VISIBLE",
      ).toBe(true);
      expect(
        await page.getByRole("button", { name: "Review notes/brain.db-shm", exact: true }).count(),
        "SIMILAR_OPERATIONAL_NAME_IS_REVIEWABLE",
      ).toBe(1);
      const indexGroup = page.locator("section").filter({
        has: page.getByRole("heading", { name: "Search index · metadata only", exact: true }),
      });
      expect(
        await indexGroup
          .locator("[data-journal-change]")
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-journal-change"))),
        "INDEX_LISTED_AS_METADATA_ONLY",
      ).toEqual([".brain-index/brain.db", ".brain-index/brain.db-journal"]);
      expect(await indexGroup.innerText(), "INDEX_EXPLAINED_AS_NOT_RESTORABLE").toContain(
        "cannot be reviewed or restored",
      );
      expect(
        await page.getByRole("button", { name: /^Review \.brain-index\// }).count(),
        "INDEX_OFFERS_NO_REVIEW",
      ).toBe(0);
      expect((await note.boundingBox())!.y, "SMALL_CHANGE_BEFORE_COVERAGE_INVENTORY").toBeLessThan(
        800,
      );
      const facts = page.getByRole("button", { name: "Turn facts", exact: true });
      const factsBox = (await facts.boundingBox())!;
      // #3252: an sm IconButton under this fine pointer keeps its 28px paint;
      // D55 grows it to 44px under a coarse one, so no override inflates it.
      expect(
        await facts.evaluate(
          (el) => el.matches('.bk-icon-btn[data-size="sm"]') && !(el as HTMLElement).style.height,
        ),
        "FACTS_SM_ICON_NOT_INFLATED",
      ).toBe(true);
      expect(factsBox.height, "FACTS_KIT_PAINT").toBeLessThan(44);
      expect(await facts.getAttribute("aria-expanded")).toBe("false");
      expect(await page.getByText("Model: unknown.", { exact: true }).count()).toBe(0);
      await facts.click();
      expect(await facts.getAttribute("aria-expanded")).toBe("true");
      expect(await facts.evaluate((node) => node === document.activeElement)).toBe(true);
      const coverage = page.getByRole("button", {
        name: "Configuration coverage incomplete · 733 inputs not fully identified",
        exact: true,
      });
      expect(
        await note.evaluate((node) =>
          Boolean(
            node.compareDocumentPosition(
              Array.from(document.querySelectorAll('[role="button"]')).find((element) =>
                element.textContent?.startsWith("Configuration coverage incomplete"),
              )!,
            ) & Node.DOCUMENT_POSITION_FOLLOWING,
          ),
        ),
        "WHAT_CHANGED_PRECEDES_COVERAGE",
      ).toBe(true);
      expect(await coverage.getAttribute("aria-expanded")).toBe("false");
      expect(
        (await coverage.boundingBox())!.height,
        "COVERAGE_DISCLOSURE_HAS_44PX_TARGET",
      ).toBeGreaterThanOrEqual(44);
      await coverage.click();
      const region = page.getByRole("region", {
        name: "Configuration inputs not fully identified, 733",
        exact: true,
      });
      expect(await region.locator("li").count(), "COVERAGE_INVENTORY_IS_COMPLETE").toBe(733);
      expect(
        await page
          .getByRole("heading", { name: "Retained versions unavailable", exact: true })
          .count(),
      ).toBe(1);
      expect(
        await page
          .getByRole("heading", { name: "Retained versions unavailable", exact: true })
          .locator("..")
          .innerText(),
        "GENUINE_MISSING_VERSION_HAS_OWN_REASON",
      ).toContain("notes/unavailable.md · Journal storage was full");
      expect(
        await region.getByText("notes/unavailable.md", { exact: true }).count(),
        "MISSING_VERSIONS_ARE_NOT_COVERAGE",
      ).toBe(0);
      const filter = page.getByRole("searchbox", { name: "Find a path", exact: true });
      expect(
        (await filter.boundingBox())!.height,
        "COVERAGE_SEARCH_HAS_44PX_TARGET",
      ).toBeGreaterThanOrEqual(44);
      expect(
        (await region.boundingBox())!.height,
        "COVERAGE_LIST_IS_HEIGHT_BOUNDED",
      ).toBeLessThanOrEqual(400);
      await filter.fill("WORKSPACES/412/");
      expect(await region.locator("li").allTextContents()).toEqual([
        "workspaces/412/brain.config.ts",
      ]);
      await filter.press("Escape");
      expect(await filter.inputValue()).toBe("");
      expect(await region.locator("li").count()).toBe(733);
      await filter.fill("no-such-input");
      expect(await region.locator("li").count()).toBe(0);
      expect(
        await page
          .locator("p")
          .filter({ hasText: '0 of 733 shown. No path contains "no-such-input".' })
          .count(),
        "EMPTY_FILTER_RESULT_IS_TRUTHFUL",
      ).toBe(1);
      expect(
        await page
          .getByText("notes/unavailable.md · Journal storage was full", { exact: true })
          .isVisible(),
        "FILTER_NEVER_HIDES_GENUINE_MISSING_VERSIONS",
      ).toBe(true);
      await filter.press("Escape");
      await page.locator("[data-coverage-announcement]").evaluate((node) => {
        const evidence = ((window as any).__coverageDebounce = {
          inputAt: 0,
          events: [] as { at: number; text: string }[],
        });
        document.querySelector('input[type="search"]')!.addEventListener("input", () => {
          evidence.inputAt = performance.now();
        });
        new MutationObserver(() =>
          evidence.events.push({ at: performance.now(), text: node.textContent ?? "" }),
        ).observe(node, { childList: true, characterData: true, subtree: true });
      });
      await filter.pressSequentially("workspaces/4", { delay: 25 });
      await page.waitForFunction(
        () =>
          document.querySelector("[data-coverage-announcement]")?.textContent ===
          "111 of 733 shown",
      );
      const settled = await page.locator("[data-coverage-announcement]").innerText();
      expect(settled).toBe("111 of 733 shown");
      const debounce = await page.evaluate(
        () =>
          (window as any).__coverageDebounce as {
            inputAt: number;
            events: { at: number; text: string }[];
          },
      );
      expect(debounce.events, "FILTER_ANNOUNCES_ONCE_AFTER_SETTLING").toHaveLength(1);
      expect(
        debounce.events[0]!.at - debounce.inputAt,
        "FILTER_WAITS_500MS_AFTER_LAST_KEYSTROKE",
      ).toBeGreaterThanOrEqual(495);
      await region.evaluate((node) => {
        node.scrollTop = 100;
      });
      const scroll = await region.evaluate((node) => node.scrollTop);
      await filter.focus();
      await page.locator("[data-coverage-announcement]").evaluate((node) => {
        (window as any).__coverageMutations = 0;
        new MutationObserver((records) => {
          (window as any).__coverageMutations += records.length;
        }).observe(node, { childList: true, characterData: true, subtree: true });
      });
      hold = true;
      const requestStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      await page.evaluate(
        (id) =>
          (window as any).__journalFixture.frame({
            type: "turn_journal",
            sessionId: "ithaca",
            turnId: id,
            journal: {
              ...(window as any).__journalFixture.state().summary,
              observedAt: Date.now(),
            },
          }),
        turnId,
      );
      await requestStarted;
      expect(await region.count(), "SAME_TURN_REFETCH_RETAINS_COVERAGE_REGION").toBe(1);
      release?.();
      hold = false;
      await page
        .getByText("notes/refetched.md · Journal storage was full", { exact: true })
        .waitFor();
      expect(await filter.inputValue(), "SAME_TURN_REFETCH_RETAINS_FILTER").toBe("workspaces/4");
      expect(await filter.evaluate((node) => node === document.activeElement)).toBe(true);
      expect(await region.evaluate((node) => node.scrollTop)).toBe(scroll);
      expect(await facts.getAttribute("aria-expanded")).toBe("true");
      expect(
        await page.evaluate(() => (window as any).__coverageMutations),
        "REFETCH_DOES_NOT_ANNOUNCE_COVERAGE",
      ).toBe(0);
      fail = true;
      await page.evaluate(
        (id) =>
          (window as any).__journalFixture.frame({
            type: "turn_journal",
            sessionId: "ithaca",
            turnId: id,
            journal: {
              ...(window as any).__journalFixture.state().summary,
              observedAt: Date.now() + 1,
            },
          }),
        turnId,
      );
      await page
        .getByText("Couldn't load retained changes. Close and reopen to try again.", {
          exact: true,
        })
        .waitFor();
      expect(await region.count(), "REFETCH_ERROR_RETAINS_PRIOR_DETAILS").toBe(1);
      expect(await filter.inputValue()).toBe("workspaces/4");
      expect(await filter.evaluate((node) => node === document.activeElement)).toBe(true);
      expect(await region.evaluate((node) => node.scrollTop)).toBe(scroll);
      expect(await page.evaluate(() => (window as any).__coverageMutations)).toBe(0);
      expect(outside).toEqual([]);
    } finally {
      release?.();
      await context.close();
    }
  });
test("journal coverage preserves unknown and legacy states while warnings remain outside Turn facts", async () => {
  const { context, page } = await scene(320);
  try {
    const details = app.wsHost.journal!.details("ithaca", turnId)!;
    await page.route(`**/api/sessions/ithaca/turns/${turnId}/journal`, (route) =>
      route.fulfill({
        json: {
          ...details,
          missing: [
            { path: "scripts/config.ts", reason: "configuration_inputs_not_fully_identified" },
          ],
        },
      }),
    );
    await page.evaluate((id) => {
      const journal = { ...(window as any).__journalSeed.summary };
      delete journal.configurationCoverage;
      (window as any).__journalFixture.frame({
        type: "turn_journal",
        sessionId: "ithaca",
        turnId: id,
        journal,
      });
    }, turnId);
    const disclosure = page.getByRole("button", { name: /changed file/ });
    expect(
      await disclosure.locator("[data-disclosure-badge]").count(),
      "OMITTED_COVERAGE_HAS_NO_COMPLETENESS_CUE",
    ).toBe(0);
    await disclosure.click();
    await page
      .getByRole("button", {
        name: "Configuration coverage incomplete · 1 inputs not fully identified",
        exact: true,
      })
      .waitFor();
    for (const coverage of ["unknown", "complete"] as const) {
      await page.evaluate(
        ({ id, coverage }) =>
          (window as any).__journalFixture.frame({
            type: "turn_journal",
            sessionId: "ithaca",
            turnId: id,
            journal: { ...(window as any).__journalSeed.summary, configurationCoverage: coverage },
          }),
        { id: turnId, coverage },
      );
      await page.waitForTimeout(50);
      expect(await disclosure.locator("[data-disclosure-badge]").count()).toBe(0);
      expect(
        await page.getByRole("button", { name: /Configuration coverage incomplete/ }).count(),
      ).toBe(0);
      expect(
        await page
          .getByText("Configuration coverage: unknown. Observation did not complete.", {
            exact: true,
          })
          .count(),
      ).toBe(coverage === "unknown" ? 1 : 0);
    }
    await page.evaluate(
      (id) =>
        (window as any).__journalFixture.frame({
          type: "turn_journal",
          sessionId: "ithaca",
          turnId: id,
          journal: {
            ...(window as any).__journalSeed.summary,
            state: "partial",
            configurationCoverage: "unknown",
            sharedAttribution: true,
            budget: {
              listPriceCostUsd: null,
              tokens: null,
              observedAt: 0,
              coverage: "Built-in inference only; provider and tool spend is not metered",
              scopes: [
                {
                  scope: "turn",
                  costUsd: null,
                  tokens: null,
                  unknownRuns: 1,
                  warnUsd: 1,
                  blockUsd: 2,
                  blockTokens: 100,
                  warning: true,
                  blocked: false,
                },
              ],
            },
          },
        }),
      turnId,
    );
    await page
      .getByText(
        "Observation stopped before every detail could be retained. Partial work remains; this journal cannot fully reverse the turn.",
        { exact: true },
      )
      .waitFor();
    expect(
      await page
        .getByText("Budget warning: a warning threshold was reached. Details in Turn facts.", {
          exact: true,
        })
        .isVisible(),
      "BUDGET_WARNING_STAYS_OUTSIDE_COLLAPSED_FACTS",
    ).toBe(true);
    expect(
      await page
        .getByRole("button", { name: "Turn facts", exact: true })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      await page.getByText("Model: unknown.", { exact: true }).count(),
      "EXPLANATORY_FACTS_ARE_COLLAPSED",
    ).toBe(0);
    expect(
      await page
        .getByText(
          "Observation stopped before every detail could be retained. Partial work remains; this journal cannot fully reverse the turn.",
          { exact: true },
        )
        .isVisible(),
      "PARTIAL_WARNING_REMAINS_PROMINENT",
    ).toBe(true);
    expect(
      await page
        .getByText(
          "Overlapping turns shared this writable window. These observations do not identify an exclusive writer.",
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    await page.evaluate((id) => {
      const journal = (window as any).__journalFixture.state().summary;
      (window as any).__journalFixture.frame({
        type: "turn_journal",
        sessionId: "ithaca",
        turnId: id,
        journal: {
          ...journal,
          budget: {
            ...journal.budget,
            scopes: journal.budget.scopes.map((scope: any) => ({ ...scope, blocked: true })),
          },
        },
      });
    }, turnId);
    await page.getByText("Budget stop reached. Details in Turn facts.", { exact: true }).waitFor();
    expect(
      await page
        .getByRole("button", { name: "Turn facts", exact: true })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  } finally {
    await context.close();
  }
});
for (const [width, theme] of journalRuntimeCells)
  for (const replay of [false, true])
    test(`journal ${replay ? "replay" : "live"} ${theme} ${width} starts collapsed and reviews raw versions with stable keyboard focus`, async () => {
      const { context, page, outside } = await scene(width, theme, replay);
      try {
        const disclosure = page.getByRole("button", { name: /changed file/ });
        expect(await disclosure.getAttribute("aria-expanded")).toBe("false");
        expect(await disclosure.innerText(), "STEERING_COLLAPSED_COUNT").toContain("1 steering");
        expect(await page.getByRole("heading", { name: "Steering", exact: true }).count()).toBe(0);
        expect(
          (await disclosure.boundingBox())!.height,
          "JOURNAL_DISCLOSURE_44PX",
        ).toBeGreaterThanOrEqual(44);
        await page.getByRole("textbox", { name: "Message" }).focus();
        await page.evaluate(
          (id) =>
            (window as any).__journalFixture.frame({
              type: "turn_journal",
              sessionId: "ithaca",
              turnId: id,
              journal: (window as any).__journalSeed.summary,
            }),
          turnId,
        );
        expect(
          await page
            .getByRole("textbox", { name: "Message" })
            .evaluate((element) => document.activeElement === element),
          "JOURNAL_ARRIVAL_NEVER_STEALS_FOCUS",
        ).toBe(true);
        expect(
          await page.evaluate(() => (window as any).__journalFixture.state().streaming),
          "JOURNAL_RECEIPT_NEVER_REOPENS_TURN",
        ).toBe(false);
        expect(
          await page.evaluate(() => (window as any).__journalFixture.state().runState),
          "JOURNAL_RECEIPT_NEVER_REOPENS_RUN_STATE",
        ).toBe("idle");
        await disclosure.focus();
        await page.keyboard.press("Enter");
        const review = page.getByRole("button", { name: "Review notes/voyage.md", exact: true });
        await review.waitFor();
        const groupHeadings = await page
          .locator("[data-turn-journal] section h3")
          .allTextContents();
        expect(groupHeadings.indexOf("Steering"), "STEERING_FIRST_RECORDED_GROUP").toBeLessThan(
          groupHeadings.indexOf("Content"),
        );
        expect(
          await page
            .getByText(
              `Review recommended: recorded untrusted input (source event ${taintSourceEventId}).`,
              { exact: true },
            )
            .count(),
          "STEERING_RECORDED_TAINT_ONLY",
        ).toBe(1);
        expect(await page.getByRole("button", { name: /Revert steering/i }).count()).toBe(0);
        expect(
          await page.getByRole("heading", { name: "Outward actions", exact: true }).count(),
          "OUTWARD_JOURNAL_IRREVERSIBLE_VISIBLE",
        ).toBe(1);
        expect(
          await page
            .getByText(
              "These receipts record approval, not external completion. External actions are irreversible here; restoring local files cannot undo them.",
              { exact: true },
            )
            .count(),
          "OUTWARD_JOURNAL_TRUTHFUL_SCOPE",
        ).toBe(1);
        expect(
          await page
            .getByText("Git push · Approved · github.com/odysseus/voyage.git", { exact: true })
            .count(),
        ).toBe(1);
        expect(
          await page
            .getByText("Git push · Declined · github.com/odysseus/voyage.git", { exact: true })
            .count(),
        ).toBe(1);
        expect(
          await page.getByRole("button", { name: /Revert.*push/i }).count(),
          "OUTWARD_JOURNAL_NO_REVERT",
        ).toBe(0);
        await review.focus();
        await page.keyboard.press("Enter");
        await page.getByRole("dialog", { name: "Retained change", exact: true }).waitFor();
        await page.getByText("Athena charts the return.", { exact: true }).waitFor();
        expect(
          await page
            .getByRole("heading", { name: "notes/voyage.md", exact: true })
            .evaluate((element) => document.activeElement === element),
          "JOURNAL_READER_HEADING_FOCUS",
        ).toBe(true);
        await page.getByRole("button", { name: "Revert notes/voyage.md", exact: true }).waitFor();
        expect(
          await page.getByRole("button", { name: "Revert notes/voyage.md", exact: true }).count(),
        ).toBe(1);
        const download = page.getByRole("link", { name: /Download before/ });
        expect(
          await download.evaluate(async (element) => {
            const response = await fetch((element as HTMLAnchorElement).href);
            return { status: response.status, text: await response.text() };
          }),
        ).toEqual({ status: 200, text: "Ithaca\r\n" });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          "JOURNAL_RESPONSIVE_BOUNDS",
        ).toBe(true);
        await page.evaluate(() => {
          document.documentElement.style.zoom = "2";
        });
        const geometry = await page.evaluate(() => ({
          width: document.documentElement.clientWidth,
          scroll: document.documentElement.scrollWidth,
          overflowing: [...document.querySelectorAll("body *")]
            .map((element) => ({
              tag: element.tagName,
              class: String(element.className),
              width: element.getBoundingClientRect().width,
              right: element.getBoundingClientRect().right,
            }))
            .filter((element) => element.right > innerWidth + 1)
            .slice(0, 15),
        }));
        expect(
          geometry.scroll <= geometry.width,
          `JOURNAL_ZOOM_BOUNDS ${JSON.stringify(geometry)}`,
        ).toBe(true);
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => document.activeElement?.getAttribute("aria-label") === "Review notes/voyage.md",
        );
        expect(
          await disclosure.getAttribute("aria-expanded"),
          "JOURNAL_ESCAPE_ONLY_CLOSES_READER",
        ).toBe("true");
        expect(outside).toEqual([]);
      } finally {
        await context.close();
      }
    });
for (const state of ["complete", "partial"] as const)
  test(`late authoritative cost reconciles the polite ${state} journal announcement`, async () => {
    const { context, page, outside } = await scene();
    try {
      const status = page.locator(`[data-turn-journal="${turnId}"] > span[role=status]`).first();
      const disclosure = page.getByRole("button", { name: /changed file/ });
      await page.getByRole("textbox", { name: "Message" }).focus();
      for (const [costUsd, costIsEstimate, expected] of [
        [null, false, "Cost unknown"],
        [0, false, "$0.0000"],
        [0.125, false, "$0.1250"],
        [0.25, true, "Estimated $0.2500"],
        [null, false, "Cost unknown"],
      ] as const) {
        await page.evaluate(
          ({ id, state, costUsd, costIsEstimate }) =>
            (window as any).__journalFixture.frame({
              type: "turn_journal",
              sessionId: "ithaca",
              turnId: id,
              journal: { ...(window as any).__journalSeed.summary, state, costUsd, costIsEstimate },
            }),
          { id: turnId, state, costUsd, costIsEstimate },
        );
        await disclosure.filter({ hasText: expected }).waitFor();
        expect(await status.innerText(), "LATE_AUTHORITATIVE_COST_RECONCILES_STATUS").toContain(
          expected,
        );
        expect(await status.getAttribute("aria-live")).toBe("polite");
        expect((await status.innerText()).includes("Incomplete.")).toBe(state === "partial");
        expect(
          await page
            .getByRole("textbox", { name: "Message" })
            .evaluate((element) => document.activeElement === element),
        ).toBe(true);
      }
      await status.evaluate((element) => {
        (window as any).__statusMutations = 0;
        new MutationObserver((records) => {
          (window as any).__statusMutations += records.length;
        }).observe(element, { childList: true, characterData: true, subtree: true });
      });
      await page.evaluate((id) => {
        const f = (window as any).__journalFixture,
          summary = f.state().summary;
        f.frame({
          type: "turn_journal",
          sessionId: "ithaca",
          turnId: id,
          journal: { ...summary, observedAt: summary.observedAt + 1 },
        });
        f.frame({
          type: "turn_journal",
          sessionId: "ithaca",
          turnId: "another-turn",
          journal: { ...summary, costUsd: 9 },
        });
      }, turnId);
      await page.waitForTimeout(50);
      expect(
        await page.evaluate(() => (window as any).__statusMutations),
        "UNRELATED_JOURNAL_UPDATES_DO_NOT_REANNOUNCE",
      ).toBe(0);
      await page.evaluate(
        (id) =>
          (window as any).__journalFixture.frame({
            type: "turn_journal",
            sessionId: "ithaca",
            turnId: id,
            journal: { ...(window as any).__journalFixture.state().summary, state: "expired" },
          }),
        turnId,
      );
      await disclosure.filter({ hasText: "Details expired" }).waitFor();
      expect(await status.innerText(), "EXPIRED_JOURNAL_CLEARS_LIVE_ANNOUNCEMENT").toBe("");
      await page.evaluate(
        (id) =>
          (window as any).__journalFixture.frame({
            type: "turn_journal",
            sessionId: "ithaca",
            turnId: id,
            journal: { ...(window as any).__journalSeed.summary, costUsd: 0 },
          }),
        turnId,
      );
      await status.filter({ hasText: "$0.0000" }).waitFor({ state: "attached" });
      await page.evaluate(() => (window as any).__journalFixture.switchSession());
      await page.waitForTimeout(50);
      expect(await status.innerText(), "SESSION_SWITCH_CLEARS_PREVIOUS_JOURNAL_ANNOUNCEMENT").toBe(
        "",
      );
      expect(outside).toEqual([]);
    } finally {
      await context.close();
    }
  });

test("journal stale-session responses and expired receipts expose no retained reader actions", async () => {
  const { context, page } = await scene();
  try {
    const disclosure = page.getByRole("button", { name: /changed file/ });
    await disclosure.click();
    await page.getByRole("button", { name: "Review notes/voyage.md", exact: true }).waitFor();
    await page.evaluate(
      (id) =>
        (window as any).__journalFixture.frame({
          type: "turn_journal",
          sessionId: "ithaca",
          turnId: id,
          journal: { ...(window as any).__journalSeed.summary, state: "expired" },
        }),
      turnId,
    );
    await page
      .getByText("Retained details expired. Raw versions and review actions are unavailable.", {
        exact: true,
      })
      .waitFor();
    expect(await page.getByRole("button", { name: /Review notes/ }).count()).toBe(0);
    await page.evaluate(() => (window as any).__journalFixture.switchSession());
    expect(await page.getByRole("dialog").count()).toBe(0);
  } finally {
    await context.close();
  }
});

test("whole-turn review reads first; Escape has no effect, waiting receipt stays beneath the turn, and Undo uses the same stale-safe flow", async () => {
  const { context, page, outside } = await scene(320, "light", true);
  const hold = await testGate().acquire("shared", "turn:athena", { turn: true });
  try {
    await page.getByRole("button", { name: /changed file/ }).click();
    const trigger = page.getByRole("button", { name: "Review whole-turn revert", exact: true });
    await trigger.waitFor();
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Review history operation", exact: true });
    await dialog.waitFor();
    expect(
      await page
        .getByRole("heading", { name: "Review whole-turn revert", exact: true })
        .evaluate((element) => document.activeElement === element),
      "REVERT_REVIEW_READING_FOCUS",
    ).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.activeElement?.textContent === "Review whole-turn revert",
    );
    expect(
      await readFile(resolve(root, "brain/notes/voyage.md"), "utf8"),
      "REVERT_ESCAPE_NEVER_EXECUTES",
    ).toBe("Athena charts the return.\r\n");
    await trigger.click();
    const commit = page.getByRole("button", { name: "Revert 2 files", exact: true });
    expect(
      await commit.evaluate(
        (el) => el.classList.contains("bk-hit") && (el as HTMLElement).style.minHeight !== "44px",
      ),
      "REVERT_COMMIT_REACHES_NOT_INFLATED",
    ).toBe(true);
    await commit.click();
    await page.getByText("Waiting for running turns.", { exact: true }).waitFor();
    expect(
      await page.locator("[data-turn-journal] [data-revert-receipt='waiting']").count(),
      "REVERT_RECEIPT_SAME_DISCLOSURE",
    ).toBe(1);
    expect(await page.getByRole("button", { name: /Cancel revert|Cancel operation/ }).count()).toBe(
      0,
    );
    hold.release();
    await page.waitForFunction(
      () =>
        !["waiting", "applying"].includes(
          document.querySelector("[data-revert-receipt]")?.getAttribute("data-revert-receipt") ??
            "waiting",
        ),
      { timeout: 10000 },
    );
    expect(
      await page.locator("[data-revert-receipt]").getAttribute("data-revert-receipt"),
      await page.locator("[data-revert-receipt]").innerText(),
    ).toBe("partial");
    expect(
      await page.locator("[data-revert-receipt]").innerText(),
      "REVERT_EXCLUDED_IGNORED_PATH_NAMED",
    ).toContain("excluded (version_unavailable)");
    expect(
      await readFile(resolve(root, "brain/notes/voyage.md"), "utf8"),
      "REVERT_BROWSER_ORIGINAL_BYTES",
    ).toBe("Ithaca\r\n");
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.getByRole("heading", { name: "Review Undo", exact: true }).waitFor();
    await page.getByRole("button", { name: "Revert 2 files", exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelector("[data-revert-receipt]")?.getAttribute("data-revert-receipt") ===
        "complete",
    );
    expect(
      await readFile(resolve(root, "brain/notes/voyage.md"), "utf8"),
      "REVERT_BROWSER_UNDO_BYTES",
    ).toBe("Athena charts the return.\r\n");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "REVERT_PHONE_BOUNDS",
    ).toBe(true);
    expect(outside).toEqual([]);
  } finally {
    hold.release();
    await context.close();
  }
});

test("a lost POST response reconciles its original operation without another write", async () => {
  const { context, page } = await scene();
  let posts = 0;
  try {
    await context.route("**/turns/*/revert", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts++;
      await route.fetch();
      await route.abort("failed");
    });
    await page.getByRole("button", { name: /changed file/ }).click();
    await page.getByRole("button", { name: "Review notes/voyage.md", exact: true }).click();
    await page.getByRole("button", { name: "Revert notes/voyage.md", exact: true }).click();
    await page
      .getByText(
        "The response was not confirmed. Check the original receipt; no action will be retried automatically.",
        { exact: true },
      )
      .waitFor();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await page.locator("[data-revert-receipt='complete']").waitFor();
    expect(posts, "REVERT_LOST_RESPONSE_NO_BLIND_RETRY").toBe(1);
    expect(await readFile(resolve(root, "brain/notes/voyage.md"), "utf8")).toBe("Ithaca\r\n");
    await context.unroute("**/turns/*/revert");
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.getByRole("button", { name: "Revert 1 file", exact: true }).click();
    await page.locator("[data-revert-receipt='complete']").waitFor();
    expect(await readFile(resolve(root, "brain/notes/voyage.md"), "utf8")).toBe(
      "Athena charts the return.\r\n",
    );
  } finally {
    await context.close();
  }
});

test("stale bytes skip the reviewed path and a refused journal produces a named failed receipt without Undo", async () => {
  const { context, page } = await scene(320, "dark", true);
  try {
    await page.getByRole("button", { name: /changed file/ }).click();
    await page.getByRole("button", { name: "Review notes/voyage.md", exact: true }).click();
    await writeFile(resolve(root, "brain/notes/voyage.md"), "Penelope's later work\r\n");
    await page.getByRole("button", { name: "Revert notes/voyage.md", exact: true }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.locator("[data-revert-receipt='partial']").waitFor();
    expect(
      await page.locator("[data-revert-receipt]").innerText(),
      "REVERT_BROWSER_CONFLICT_NAMED",
    ).toContain("notes/voyage.md: conflict");
    expect(await readFile(resolve(root, "brain/notes/voyage.md"), "utf8")).toBe(
      "Penelope's later work\r\n",
    );
    expect(await page.getByRole("button", { name: "Undo", exact: true }).count()).toBe(0);
    await writeFile(resolve(root, "brain/notes/voyage.md"), "Athena charts the return.\r\n");
    seedServingDb(app.db, (db) =>
      db.exec(
        "CREATE TRIGGER journal.refuse_user_journal BEFORE UPDATE OF started_at ON turn_journal_turns WHEN NEW.turn_id LIKE 'revert_%' BEGIN SELECT RAISE(ABORT,'fixture user journal unavailable'); END",
      ),
    );
    await page.getByRole("button", { name: "Review notes/voyage.md", exact: true }).click();
    await page.getByRole("button", { name: "Revert notes/voyage.md", exact: true }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.locator("[data-revert-receipt='failed']").waitFor();
    expect(
      await readFile(resolve(root, "brain/notes/voyage.md"), "utf8"),
      "REVERT_FAILED_ADMISSION_NO_EFFECT",
    ).toBe("Athena charts the return.\r\n");
    expect(await page.getByRole("button", { name: "Undo", exact: true }).count()).toBe(0);
  } finally {
    seedServingDb(app.db, (db) => db.exec("DROP TRIGGER IF EXISTS refuse_user_journal"));
    await writeFile(resolve(root, "brain/notes/voyage.md"), "Athena charts the return.\r\n");
    await context.close();
  }
});

test("voice and expired facts remove actions; an old POST response cannot attach its receipt to another session", async () => {
  const { context, page } = await scene();
  const hold = await testGate().acquire("shared", "turn:athena", { turn: true });
  let releaseResponse: (() => void) | undefined;
  try {
    await page.getByRole("button", { name: /changed file/ }).click();
    await page.getByRole("button", { name: "Review whole-turn revert", exact: true }).waitFor();
    await page.evaluate(
      (id) =>
        (window as any).__journalFixture.frame({
          type: "turn_journal",
          sessionId: "ithaca",
          turnId: id,
          journal: { ...(window as any).__journalSeed.summary, actor: "voice" },
        }),
      turnId,
    );
    expect(
      await page.getByRole("button", { name: "Review whole-turn revert", exact: true }).count(),
      "REVERT_VOICE_SURFACE_INACTIVE",
    ).toBe(0);
    await page.evaluate(
      (id) =>
        (window as any).__journalFixture.frame({
          type: "turn_journal",
          sessionId: "ithaca",
          turnId: id,
          journal: { ...(window as any).__journalSeed.summary, state: "expired" },
        }),
      turnId,
    );
    expect(
      await page.getByRole("button", { name: /revert|undo/i }).count(),
      "REVERT_EXPIRED_SURFACE_INACTIVE",
    ).toBe(0);
    await page.evaluate(
      (id) =>
        (window as any).__journalFixture.frame({
          type: "turn_journal",
          sessionId: "ithaca",
          turnId: id,
          journal: (window as any).__journalSeed.summary,
        }),
      turnId,
    );
    await context.route("**/turns/*/revert", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Review notes/voyage.md", exact: true }).click();
    await page.getByRole("button", { name: "Revert notes/voyage.md", exact: true }).click();
    for (let attempts = 0; !releaseResponse && attempts < 100; attempts++) await Bun.sleep(10);
    expect(releaseResponse).toBeDefined();
    await page.evaluate(() => (window as any).__journalFixture.switchSession());
    releaseResponse!();
    hold.release();
    await page.waitForTimeout(100);
    expect(
      await page.locator("[data-revert-receipt]").count(),
      "REVERT_STALE_SESSION_RESPONSE_IGNORED",
    ).toBe(0);
    expect(await page.getByRole("dialog").count()).toBe(0);
  } finally {
    releaseResponse?.();
    hold.release();
    await context.close();
    // The held revert still lands once the gate opens; put the bytes back so the
    // cases that revert this file start from the turn's own result, in any order.
    const voyage = resolve(root, "brain/notes/voyage.md");
    for (
      let attempt = 0;
      attempt < 100 && (await readFile(voyage, "utf8")) !== "Ithaca\r\n";
      attempt++
    )
      await Bun.sleep(50);
    await writeFile(voyage, "Athena charts the return.\r\n");
  }
});

for (const [width, theme] of journalRuntimeCells)
  test(`steering skill review and existing per-file revert ${theme} ${width}`, async () => {
    const { context, page, outside } = await scene(width, theme, true);
    try {
      await page.getByRole("button", { name: /changed file/ }).click();
      const trigger = page.getByRole("button", { name: `Review ${skillPath}`, exact: true });
      await trigger.waitFor();
      await trigger.focus();
      await page.keyboard.press("Enter");
      const heading = page.getByRole("heading", { name: skillPath, exact: true });
      await heading.waitFor();
      expect(
        await heading.evaluate((element) => document.activeElement === element),
        "STEERING_READER_READING_FOCUS",
      ).toBe(true);
      expect(
        await page
          .getByText(
            `Review recommended: this steering observation follows recorded untrusted input (source event ${taintSourceEventId}).`,
            { exact: true },
          )
          .count(),
      ).toBe(1);
      await page.getByText("Athena reviews the crossing.", { exact: true }).waitFor();
      await page.evaluate(() => {
        document.documentElement.style.zoom = "2";
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
        "STEERING_PHONE_ZOOM_BOUNDS",
      ).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        (path) => document.activeElement?.getAttribute("aria-label") === `Review ${path}`,
        skillPath,
      );
      await trigger.click();
      await page.getByRole("button", { name: `Revert ${skillPath}`, exact: true }).click();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.locator("[data-revert-receipt='complete']").waitFor();
      expect(
        await readFile(resolve(root, "brain", skillPath), "utf8"),
        "STEERING_BROWSER_REVERT_RESTORES_SKILL",
      ).toBe("# Voyage log\nOdysseus records the crossing.\n");
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      await page.getByRole("button", { name: "Revert 1 file", exact: true }).click();
      await page.locator("[data-revert-receipt='complete']").waitFor();
      expect(await readFile(resolve(root, "brain", skillPath), "utf8")).toBe(
        "# Voyage log\nAthena reviews the crossing.\n",
      );
      expect(outside).toEqual([]);
    } finally {
      await context.close();
    }
  });

for (const [width, theme] of journalRuntimeCells)
  test(`shared conflict reader chooses retained versions, keeps both and Undo ${theme} ${width}`, async () => {
    const { context, page, outside } = await scene(width, theme, true, true);
    try {
      await page.getByRole("button", { name: /changed file/ }).click();
      await page
        .getByRole("button", { name: "Review notes/crossing.md", exact: true })
        .first()
        .click();
      const heading = page.getByRole("heading", { name: "notes/crossing.md", exact: true });
      await heading.waitFor();
      expect(
        await heading.evaluate((element) => document.activeElement === element),
        "CONFLICT_READER_READING_FOCUS",
      ).toBe(true);
      await page
        .getByText(
          "Distinct versions were observed while turns overlapped. These links do not identify an exclusive writer. Versions overwritten between observations cannot be recovered.",
          { exact: true },
        )
        .waitFor();
      await page.getByRole("button", { name: "Review observation 1", exact: true }).click();
      await page.getByText("Odysseus charts the crossing.", { exact: true }).waitFor();
      expect(
        await page
          .getByRole("button", { name: "Keep both observations 1 and 2", exact: true })
          .count(),
        "CONFLICT_REVIEW_OFFERS_EXPLICIT_BOTH",
      ).toBe(1);
      await page
        .getByRole("button", { name: "Keep both observations 1 and 2", exact: true })
        .click();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.locator("[data-revert-receipt='complete']").waitFor();
      expect(
        await readFile(resolve(root, "brain/notes/crossing.md"), "utf8"),
        "CONFLICT_BROWSER_SELECTED_RAW_BYTES",
      ).toContain("Odysseus charts the crossing.");
      expect(
        await readFile(resolve(root, "brain/notes/crossing-remote.md"), "utf8"),
        "CONFLICT_BROWSER_OTHER_RAW_BYTES",
      ).toContain("Athena charts the crossing.");
      await page.evaluate(() => {
        document.documentElement.style.zoom = "2";
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
        "CONFLICT_PHONE_ZOOM_BOUNDS",
      ).toBe(true);
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      await page.getByRole("button", { name: "Revert 2 files", exact: true }).click();
      await page.locator("[data-revert-receipt='complete']").waitFor();
      expect(await readFile(resolve(root, "brain/notes/crossing.md"), "utf8")).toContain(
        "Athena charts the crossing.",
      );
      expect(await Bun.file(resolve(root, "brain/notes/crossing-remote.md")).exists()).toBe(false);
      expect(outside).toEqual([]);
    } finally {
      await context.close();
    }
  });
test("keep-both refreshes the actual disposable index with both retained files", async () => {
  const { context, page } = await scene(1280, "dark", true, true);
  // What the refresh did, for the failure message (#5078): each refresh the
  // revert queued, and each index receipt the host recorded since.
  const turns = app.wsHost.governedTurns!,
    queue = turns.refresh,
    queued: Array<{ turnId?: string; at: number }> = [],
    since = Date.now();
  turns.refresh = (lock, turnId) => {
    queued.push({ turnId, at: Date.now() - since });
    queue.call(turns, lock, turnId);
  };
  // Set once Keep both has landed: from then on, every exit undoes it.
  let kept = false;
  try {
    await page.getByRole("button", { name: /changed file/ }).click();
    await page
      .getByRole("button", { name: "Review notes/crossing.md", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "Keep both observations 1 and 2", exact: true }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.locator("[data-revert-receipt='complete']").waitFor();
    kept = true;
    // A watchdog, not a product timing: the refresh runs in a maintenance
    // worker, which a loaded CI runner can hold for seconds (#5078).
    let paths: string[] = [],
      reads = 0,
      swallowed = 0,
      lastError: string | null = null;
    for (const deadline = Date.now() + watchdogMs(30_000); Date.now() < deadline;) {
      const path = resolve(root, "brain/.brain-index/brain.db");
      if (await Bun.file(path).exists()) {
        // Read a frozen host view: opening live WAL-mode SQLite can mutate its SHM file.
        let view: ReturnType<typeof createFixtureWorkerStartupView> | undefined;
        try {
          reads++;
          view = createFixtureWorkerStartupView(resolve(root, "brain"));
          const db = new Database(resolve(view.root, ".brain-index", "brain.db"), {
            readonly: true,
          });
          try {
            if (db.query("SELECT 1 FROM sqlite_schema WHERE name='documents'").get())
              paths = (
                db
                  .query(
                    "SELECT path FROM documents WHERE path IN ('notes/crossing.md','notes/crossing-remote.md') ORDER BY path",
                  )
                  .all() as { path: string }[]
              ).map((row) => row.path);
          } finally {
            db.close();
          }
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !/startup (?:input|file|directory).*changed/.test(error.message)
          )
            throw error;
          swallowed++;
          lastError = error.message;
        } finally {
          view?.cleanup();
        }
      }
      if (paths.length === 2) break;
      await Bun.sleep(50);
    }
    const receipts = app.db
      .query(
        "SELECT s.run_id AS turnId, s.started_at - ? AS startedAt, s.ended_at - ? AS endedAt, s.outcome, e.payload FROM activity_spans s LEFT JOIN activity_events e ON e.span_id=s.span_id WHERE s.name='Index update' AND s.ended_at >= ? ORDER BY s.started_at",
      )
      .all(since, since, since);
    // Which CLI the host runs, and what the index and native stage directories hold (#5086).
    const listing = (path: string) =>
      readdir(resolve(root, path)).catch(
        (error: NodeJS.ErrnoException) => error.code ?? String(error),
      );
    const cli = {
      binExists: await Bun.file(resolve(root, "brain/node_modules/.bin/brain")).exists(),
      command: brainCliCommand(resolve(root, "brain")),
      indexDir: await listing("brain/.brain-index"),
      stages: await listing(".brain-native/stages"),
    };
    const refresh = {
      queued,
      receipts,
      indexExists: await Bun.file(resolve(root, "brain/.brain-index/brain.db")).exists(),
      reads,
      swallowed,
      lastError,
      cli,
      warnings: observability.logs.records().filter((record) => record.severity !== "INFO"),
    };
    expect(paths, `CONFLICT_KEEP_BOTH_ACTUAL_INDEX_SEES_BOTH ${JSON.stringify(refresh)}`).toEqual([
      "notes/crossing-remote.md",
      "notes/crossing.md",
    ]);
  } finally {
    try {
      // Undo the keep-both on every exit after it landed (a failed assertion,
      // a poll error, the watchdog), so the shared conflict stays open for
      // the other conflict cases, in any order.
      if (kept) {
        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await page.getByRole("button", { name: "Revert 2 files", exact: true }).click();
        await page.locator("[data-revert-receipt='complete']").waitFor();
        expect(
          await Bun.file(resolve(root, "brain/notes/crossing-remote.md")).exists(),
          "CONFLICT_KEEP_BOTH_FIXTURE_UNDONE",
        ).toBe(false);
      }
    } finally {
      turns.refresh = queue;
      await context.close();
    }
  }
  // Room for the 30 s index watchdog, then the Undo after it.
}, 90_000);

test("conflict facts stay readable for voice while keep controls and expired actions are absent", async () => {
  const { context, page } = await scene(320, "light", true, true);
  try {
    await page.getByRole("button", { name: /changed file/ }).click();
    await page
      .getByRole("button", { name: "Review notes/crossing.md", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "Keep observation 1", exact: true }).waitFor();
    await page.evaluate(() =>
      (window as any).__journalFixture.frame({
        type: "turn_journal",
        sessionId: "ithaca",
        turnId: (window as any).__conflictSeed.turnId,
        journal: { ...(window as any).__conflictSeed.summary, actor: "voice" },
      }),
    );
    expect(
      await page.getByRole("button", { name: /^Keep observation|^Keep both observations/ }).count(),
      "CONFLICT_VOICE_HAS_NO_USER_OPERATION_CONTROLS",
    ).toBe(0);
    expect(
      await page.getByRole("button", { name: "Review observation 1", exact: true }).count(),
    ).toBe(1);
    await page.evaluate(() =>
      (window as any).__journalFixture.frame({
        type: "turn_journal",
        sessionId: "ithaca",
        turnId: (window as any).__conflictSeed.turnId,
        journal: { ...(window as any).__conflictSeed.summary, state: "expired" },
      }),
    );
    expect(
      await page.getByRole("dialog").count(),
      "CONFLICT_EXPIRED_READER_HAS_NO_EFFECT_SURFACE",
    ).toBe(0);
  } finally {
    await context.close();
  }
});

for (const [width, theme] of journalRuntimeCells)
  test(`persisted external memory uses the existing reader and authenticated recovery ${theme} ${width}`, async () => {
    const { context, page, outside } = await scene(width, theme, true, false, true);
    try {
      const disclosure = page.getByRole("button", { name: /changed file/ });
      expect(await disclosure.innerText()).toContain("1 steering");
      await disclosure.click();
      const review = page.getByRole("button", {
        name: "Review claude-memory://voyage.md",
        exact: true,
      });
      await review.click();
      const heading = page.getByRole("heading", { name: "claude-memory://voyage.md", exact: true });
      await heading.waitFor();
      expect(
        await heading.evaluate((element) => document.activeElement === element),
        "MEMORY_READER_READING_FOCUS",
      ).toBe(true);
      await page.getByText("Athena remembers the crossing.", { exact: true }).waitFor();
      expect(
        await page
          .getByRole("link", { name: /Download before/ })
          .evaluate(async (element) => (await fetch((element as HTMLAnchorElement).href)).text()),
        "MEMORY_BROWSER_RETAINED_RAW_BYTES",
      ).toBe("Ithaca memory\r\n");
      await page.evaluate(() => {
        document.documentElement.style.zoom = "2";
      });
      const geometry = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth,
        overflow: [...document.querySelectorAll("body *")]
          .filter((element) => element.getBoundingClientRect().right > innerWidth + 1)
          .map((element) => ({
            tag: element.tagName,
            class: element.className,
            right: element.getBoundingClientRect().right,
            width: element.getBoundingClientRect().width,
          }))
          .slice(0, 12),
      }));
      expect(
        geometry.scroll <= geometry.width,
        `MEMORY_READER_ZOOM_BOUNDS ${JSON.stringify(geometry)}`,
      ).toBe(true);
      await page
        .getByRole("button", { name: "Revert claude-memory://voyage.md", exact: true })
        .click();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.locator("[data-revert-receipt='complete']").waitFor();
      const brain = resolve(root, "brain"),
        project = `projects/${brain.replace(/[^a-zA-Z0-9]/g, "-")}`,
        note = resolve(root, "claude-config", project, "memory/voyage.md");
      expect(await readFile(note, "utf8"), "MEMORY_BROWSER_REAL_REVERT_EFFECT").toBe(
        "Ithaca memory\r\n",
      );
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      await page.getByRole("button", { name: "Revert 1 file", exact: true }).click();
      await page.locator("[data-revert-receipt='complete']").waitFor();
      expect(await readFile(note, "utf8")).toBe("Athena remembers the crossing.\r\n");
      await review.click();
      await heading.waitFor();
      await page.evaluate(() => (window as any).__journalFixture.switchSession());
      // The store switches synchronously; the session effect closes the reader
      // in a later React commit. Observe that commit before checking ownership.
      try {
        await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 3000 });
      } catch (error) {
        throw new Error("MEMORY_CROSS_SESSION_READER_CLOSED: the prior reader remained committed", {
          cause: error,
        });
      }
      expect(await page.getByRole("dialog").count(), "MEMORY_CROSS_SESSION_READER_CLOSED").toBe(0);
      expect(outside).toEqual([]);
    } finally {
      await context.close();
    }
  });

test("code changes stay in turn history and require owner confirmation; later changes show both endpoints", async () => {
  const { context, page, outside } = await scene(320, "dark");
  const before = "a".repeat(40),
    after = "b".repeat(40),
    current = "c".repeat(40);
  let effects = 0;
  try {
    await page.route(`**/api/sessions/ithaca/turns/${turnId}/journal`, (route) =>
      route.fulfill({
        json: {
          ...app.wsHost.journal!.details("ithaca", turnId),
          codeChanges: [
            {
              checkout: "workspaces/argo",
              state: "complete",
              head_before: { commit: before, ref: "refs/heads/main" },
              head_after: { commit: after, ref: "refs/heads/main" },
              tree_before: before,
              tree_after: after,
              paths: [
                { path: "chart.md", kind: "modified", untracked: false },
                { path: "raft.md", kind: "added", untracked: true },
              ],
              bytes: 32,
              untracked: 1,
              ignore_changed: true,
            },
          ],
        },
      }),
    );
    await page.route("**/journal/code/preview?checkout=*", (route) =>
      route.fulfill({
        json: {
          inline: true,
          diff: "--- a/chart.md\n+++ b/chart.md\n@@ -1 +1 @@\n-Ithaca\n+Scheria\n",
        },
      }),
    );
    await page.route("**/journal/code/revert", (route) => {
      effects++;
      return route.fulfill({
        json: {
          id: route.request().postDataJSON().id,
          status: "conflict",
          expected: after,
          current: { tree_after: current, paths: [{ path: "chart.md", kind: "modified" }] },
        },
      });
    });
    await page.getByRole("button", { name: /changed file/ }).click();
    await page
      .getByRole("heading", { name: "Code changes · workspaces/argo" })
      .waitFor({ state: "visible" });
    await page.getByText("raft.md · added · untracked").waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Review code changes", exact: true }).click();
    await page.getByText("Scheria", { exact: false }).last().waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Revert code changes", exact: true }).click();
    expect(effects, "CODE_REVERT_REQUIRES_OWNER_CONFIRMATION").toBe(0);
    await page.getByRole("button", { name: "Confirm code revert", exact: true }).click();
    await page.getByText(`Recorded endpoint: ${after}`).waitFor({ state: "visible" });
    await page.getByText(`Current endpoint: ${current}`).waitFor({ state: "visible" });
    expect(effects, "CODE_REVERT_ONE_CONFIRMED_REQUEST").toBe(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "CODE_HISTORY_320PX_NO_HORIZONTAL_OVERFLOW",
    ).toBe(true);
    expect(outside).toEqual([]);
  } finally {
    await context.close();
  }
});

test("voice checkout history allows preview and hides code revert controls", async () => {
  const { context, page, outside } = await scene();
  const details = app.wsHost.journal!.details("ithaca", turnId)!;
  const oid = "a".repeat(40);
  try {
    await page.route(`**/api/sessions/ithaca/turns/${turnId}/journal`, (route) =>
      route.fulfill({
        json: {
          ...details,
          summary: { ...details.summary, actor: "voice" },
          codeChanges: [
            {
              checkout: "workspaces/argo",
              state: "complete",
              head_before: { commit: oid, ref: null },
              head_after: { commit: oid, ref: null },
              tree_before: oid,
              tree_after: oid,
              paths: [{ path: "chart.md", kind: "modified", untracked: false }],
              bytes: 16,
              untracked: 0,
              ignore_changed: false,
            },
          ],
        },
      }),
    );
    await page.getByRole("button", { name: /changed file/ }).click();
    await page
      .getByRole("heading", { name: "Code changes · workspaces/argo" })
      .waitFor({ state: "visible" });
    expect(
      await page.getByRole("button", { name: "Review code changes", exact: true }).count(),
    ).toBe(1);
    expect(
      await page.getByRole("button", { name: "Revert code changes", exact: true }).count(),
      "VOICE_HISTORY_HAS_NO_CODE_REVERT_CONTROL",
    ).toBe(0);
    expect(
      await page.getByRole("button", { name: "Confirm code revert", exact: true }).count(),
    ).toBe(0);
    expect(outside).toEqual([]);
  } finally {
    await context.close();
  }
});
