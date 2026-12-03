import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createVitest, startVitest } from "vitest/node";
import { tempDirs } from "../../../tests/helpers/temp";
import {
  browserIsolationCheckViewport,
  browserIsolationRestoreMotion,
  browserIsolationSnapshot,
} from "./visual/browser-isolation-command.ts";
import {
  diffAndRestoreStorage,
  snapshotStorage,
} from "./visual/browser-isolation-helpers.ts";

const tempDir = tempDirs();

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  clear(): void {
    this.store.clear();
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

describe("browser isolation storage helpers (#5169)", () => {
  test("reports clean when storage matches baseline", () => {
    const storage = new MemoryStorage();
    storage.setItem("kept", "1");
    const baseline = snapshotStorage(storage);
    storage.setItem("transient", "temp");
    storage.removeItem("transient");

    expect(diffAndRestoreStorage(storage, baseline)).toEqual([]);
    expect(storage.getItem("kept")).toBe("1");
    expect(storage.length).toBe(1);
  });

  test("names added, modified, and removed keys sorted and restores exact baseline", () => {
    const storage = new MemoryStorage();
    storage.setItem("existing-a", "orig-a");
    storage.setItem("existing-b", "orig-b");
    const baseline = snapshotStorage(storage);

    storage.setItem("z-leaked", "1");
    storage.setItem("a-leaked", "2");
    storage.setItem("existing-a", "mutated");
    storage.removeItem("existing-b");

    const leaks = diffAndRestoreStorage(storage, baseline);
    expect(leaks).toEqual([
      "a-leaked",
      "existing-a (modified)",
      "existing-b (removed)",
      "z-leaked",
    ]);
    expect(storage.length).toBe(2);
    expect(storage.getItem("existing-a")).toBe("orig-a");
    expect(storage.getItem("existing-b")).toBe("orig-b");
    expect(storage.getItem("a-leaked")).toBeNull();
    expect(storage.getItem("z-leaked")).toBeNull();
  });
});

describe("browser isolation commands (#5169)", () => {
  test("snapshots viewport and auto-restores only on drift", async () => {
    let current: { width: number; height: number } | null = { width: 1280, height: 720 };
    const resizeCalls: Array<{ width: number; height: number }> = [];
    const ctx = {
      page: {
        viewportSize: () => current,
        setViewportSize: async (size: { width: number; height: number }) => {
          resizeCalls.push(size);
          current = { ...size };
        },
      },
    } as never;

    const baseline = await browserIsolationSnapshot(ctx);
    expect(baseline).toEqual({ width: 1280, height: 720 });

    const clean = await browserIsolationCheckViewport(ctx, baseline);
    expect(clean).toEqual({
      leaked: false,
      expected: { width: 1280, height: 720 },
      actual: { width: 1280, height: 720 },
    });
    expect(resizeCalls).toEqual([]);

    current = { width: 490, height: 920 };
    const drifted = await browserIsolationCheckViewport(ctx, baseline);
    expect(drifted).toEqual({
      leaked: true,
      expected: { width: 1280, height: 720 },
      actual: { width: 490, height: 920 },
    });
    expect(resizeCalls).toEqual([{ width: 1280, height: 720 }]);
    expect(current).toEqual({ width: 1280, height: 720 });

    current = null;
    await expect(browserIsolationSnapshot(ctx)).rejects.toThrow("Browser viewport is unavailable");
    await expect(browserIsolationCheckViewport(ctx, baseline)).rejects.toThrow("Browser viewport is unavailable");
  });

  test("restores configured reduced-motion media emulation", async () => {
    const mediaCalls: Array<{ reducedMotion: "reduce" | "no-preference" }> = [];
    const ctx = {
      page: {
        emulateMedia: async (options: { reducedMotion: "reduce" | "no-preference" }) => {
          mediaCalls.push(options);
        },
      },
    } as never;

    await browserIsolationRestoreMotion(ctx, "reduce");
    await browserIsolationRestoreMotion(ctx, "no-preference");
    expect(mediaCalls).toEqual([
      { reducedMotion: "reduce" },
      { reducedMotion: "no-preference" },
    ]);
  });
});

describe("browser-isolation-setup.ts executed by Vitest 4 (#5169)", () => {
  test("real aroundEach/aroundAll hooks pass clean tests and fail loudly while auto-restoring viewport, storage, and motion leaks", async () => {
    const scratch = tempDir("brain-browser-isolation-");
    const setupPath = path.resolve(import.meta.dir, "visual/browser-isolation-setup.ts");
    const commandPath = path.resolve(import.meta.dir, "visual/browser-isolation-command.ts");
    const harnessSetup = path.join(scratch, "env-setup.ts");
    const browserStub = path.join(scratch, "vitest-browser-stub.ts");
    // Install browser globals (localStorage, sessionStorage, matchMedia, location) and
    // shared viewport/motion state backed by the real browser-isolation-command handlers.
    writeFileSync(
        harnessSetup,
        `
class MemStorage {
  #m = new Map();
  get length() { return this.#m.size; }
  clear() { this.#m.clear(); }
  getItem(k) { return this.#m.get(k) ?? null; }
  key(i) { return [...this.#m.keys()][i] ?? null; }
  removeItem(k) { this.#m.delete(k); }
  setItem(k, v) { this.#m.set(k, String(v)); }
}
const state = (globalThis.__BRAIN_ISO__ = globalThis.__BRAIN_ISO__ ?? {
  viewport: { width: 1280, height: 720 },
  reducedMotion: "reduce",
});
globalThis.localStorage = globalThis.localStorage ?? new MemStorage();
globalThis.sessionStorage = globalThis.sessionStorage ?? new MemStorage();
globalThis.location = globalThis.location ?? { pathname: "/test-runner" };
globalThis.matchMedia = (query) => ({
  media: query,
  matches: query.includes("reduce") ? state.reducedMotion === "reduce" : false,
});
`,
      );
      writeFileSync(
        browserStub,
        `
import {
  browserIsolationSnapshot,
  browserIsolationCheckViewport,
  browserIsolationRestoreMotion,
} from ${JSON.stringify(commandPath)};
const ctx = {
  page: {
    viewportSize: () => ({ ...globalThis.__BRAIN_ISO__.viewport }),
    setViewportSize: async (size) => { globalThis.__BRAIN_ISO__.viewport = { width: size.width, height: size.height }; },
    emulateMedia: async ({ reducedMotion }) => { globalThis.__BRAIN_ISO__.reducedMotion = reducedMotion; },
  },
};
export const commands = {
  browserIsolationSnapshot: () => browserIsolationSnapshot(ctx),
  browserIsolationCheckViewport: (expected) => browserIsolationCheckViewport(ctx, expected),
  browserIsolationRestoreMotion: (motion) => browserIsolationRestoreMotion(ctx, motion),
  setViewport: (w, h) => { globalThis.__BRAIN_ISO__.viewport = { width: w, height: h }; },
  setMotion: (m) => { globalThis.__BRAIN_ISO__.reducedMotion = m; },
};
`,
      );
      writeFileSync(
        path.join(scratch, "clean.spec.ts"),
        `
import { afterEach, expect, test } from "vitest";
import { commands } from "vitest/browser";
afterEach(() => {
  localStorage.removeItem("odysseus:temp");
  commands.setMotion("reduce");
});
test("cleans up storage, motion, and viewport", () => {
  localStorage.setItem("odysseus:temp", "ok");
  commands.setMotion("no-preference");
  commands.setViewport(490, 920);
  commands.setViewport(1280, 720);
  expect(true).toBe(true);
});
`,
      );
      writeFileSync(
        path.join(scratch, "storage-leak.spec.ts"),
        `
import { expect, test } from "vitest";
test("leaks storage keys", () => {
  localStorage.setItem("odysseus:leaked-draft", "1");
  sessionStorage.setItem("ithaca:leaked-tab", "2");
});
test("next test observes clean restored storage", () => {
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});
`,
      );
      writeFileSync(
        path.join(scratch, "motion-leak.spec.ts"),
        `
import { expect, test } from "vitest";
import { commands } from "vitest/browser";
test("leaks reduced-motion", () => {
  commands.setMotion("no-preference");
});
test("next test observes restored reduced-motion", () => {
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
});
`,
      );
      writeFileSync(
        path.join(scratch, "viewport-leak.spec.ts"),
        `
import { expect, test } from "vitest";
import { commands } from "vitest/browser";
test("leaves outer viewport resized", () => {
  commands.setViewport(490, 920);
  expect(true).toBe(true);
});
`,
      );
      writeFileSync(
        path.join(scratch, "after-viewport-leak.spec.ts"),
        `
import { expect, test } from "vitest";
import { commands } from "vitest/browser";
test("later file observes auto-restored baseline viewport", async () => {
  expect(await commands.browserIsolationSnapshot()).toEqual({ width: 1280, height: 720 });
});
`,
      );

      const previousExitCode = process.exitCode;
      const vitest = await startVitest(
        "test",
        [
          "clean.spec.ts",
          "storage-leak.spec.ts",
          "motion-leak.spec.ts",
          "viewport-leak.spec.ts",
          "after-viewport-leak.spec.ts",
        ],
        {
          config: false,
          root: scratch,
          run: true,
          watch: false,
          isolate: false,
          fileParallelism: false,
          reporters: [{ onInit() {} }],
          environment: "node",
          include: ["*.spec.ts"],
          setupFiles: [harnessSetup, setupPath],
          provide: {
            browserIsolation: "full" as const,
            expectedReducedMotion: "reduce" as const,
          },
          sequence: { sequencer: class OrderedSequencer {
            async sort(files: Array<{ moduleId: string }>) {
              const order = [
                "clean.spec.ts",
                "storage-leak.spec.ts",
                "motion-leak.spec.ts",
                "viewport-leak.spec.ts",
                "after-viewport-leak.spec.ts",
              ];
              return [...files].sort(
                (a, b) => order.indexOf(path.basename(a.moduleId)) - order.indexOf(path.basename(b.moduleId)),
              );
            }
            async shard(files: Array<{ moduleId: string }>) { return files; }
          } as never },
        },
        {
          resolve: {
            alias: {
              "vitest/browser": browserStub,
            },
          },
        },
      );
      expect(vitest).toBeDefined();
      try {
        const files = vitest!.state.getFiles();
        const byName = new Map(files.map((file) => [path.basename(file.filepath), file]));

        // 1. Clean file passes completely with zero FixtureParseError or hook errors.
        const cleanFile = byName.get("clean.spec.ts")!;
        expect(cleanFile.result?.state, JSON.stringify(cleanFile.result?.errors)).toBe("pass");

        // 2. Storage leak fails test 1 naming both leaked keys; test 2 passes with restored storage.
        const storageFile = byName.get("storage-leak.spec.ts")!;
        const [storageLeakTest, storageCleanTest] = storageFile.tasks;
        expect(storageLeakTest?.result?.state).toBe("fail");
        const storageMsg = storageLeakTest?.result?.errors?.map((e) => e.message).join("\n") ?? "";
        expect(storageMsg).toContain('Browser isolation leak after "leaks storage keys"');
        expect(storageMsg).toContain("odysseus:leaked-draft");
        expect(storageMsg).toContain("ithaca:leaked-tab");
        expect(storageCleanTest?.result?.state, "storage auto-restored for next test").toBe("pass");

        // 3. Reduced-motion leak fails test 1 naming the drift; test 2 passes with restored baseline.
        const motionFile = byName.get("motion-leak.spec.ts")!;
        const [motionLeakTest, motionCleanTest] = motionFile.tasks;
        expect(motionLeakTest?.result?.state).toBe("fail");
        const motionMsg = motionLeakTest?.result?.errors?.map((e) => e.message).join("\n") ?? "";
        expect(motionMsg).toContain('prefers-reduced-motion drifted to "no-preference" (expected "reduce")');
        expect(motionCleanTest?.result?.state, "reduced-motion auto-restored for next test").toBe("pass");

        // 4. Viewport leak fails the file in aroundAll naming dimensions, and the next file sees 1280x720.
        const viewportFile = byName.get("viewport-leak.spec.ts")!;
        expect(viewportFile.result?.state).toBe("fail");
        const viewportMsg = viewportFile.result?.errors?.map((e) => e.message).join("\n") ?? "";
        expect(viewportMsg).toContain("outer viewport drifted from 1280x720 to 490x920 (auto-restored)");

        const afterViewportFile = byName.get("after-viewport-leak.spec.ts")!;
        expect(
          afterViewportFile.result?.state,
          "next file in same worker sees auto-restored 1280x720 viewport",
        ).toBe("pass");
      } finally {
        await vitest!.close();
        process.exitCode = previousExitCode ?? 0;
      }
  });
});

describe("vitest browser project isolation configuration (#5169)", () => {
  test("every project wires browser-isolation-setup, commands, and matching reduced-motion baseline", async () => {
    const previousTelemetry = process.env.STORYBOOK_DISABLE_TELEMETRY;
    const previousWarning = process.env.VITE_CONFIG_NATIVE_IGNORE_WARNING;
    process.env.STORYBOOK_DISABLE_TELEMETRY = "1";
    process.env.VITE_CONFIG_NATIVE_IGNORE_WARNING = "true";
    const uiKitRoot = path.resolve(import.meta.dir, "..");
    try {
      const vitest = await createVitest("test", {
        config: path.join(uiKitRoot, "vitest.config.ts"),
        root: uiKitRoot,
        run: true,
      });
      try {
        expect(vitest.projects.length).toBeGreaterThan(0);
        for (const project of vitest.projects) {
          const config = project.config;
          const setupNames = config.setupFiles.map((file) => path.basename(file));
          expect(setupNames, `${project.name} includes browser-isolation-setup.ts`).toContain(
            "browser-isolation-setup.ts",
          );
          const commands = config.browser?.commands ?? {};
          expect(commands.browserIsolationSnapshot, `${project.name} registers browserIsolationSnapshot`).toBeDefined();
          expect(
            commands.browserIsolationCheckViewport,
            `${project.name} registers browserIsolationCheckViewport`,
          ).toBeDefined();
          expect(
            commands.browserIsolationRestoreMotion,
            `${project.name} registers browserIsolationRestoreMotion`,
          ).toBeDefined();

          const isStory = project.name.startsWith("storybook");
          expect(config.provide.browserIsolation, `${project.name} browserIsolation mode`).toBe(
            isStory ? "stories" : "full",
          );

          const providerOptions = config.browser?.provider?.options as
            | { contextOptions?: { reducedMotion?: "reduce" | "no-preference" } }
            | undefined;
          const expectedMotion = providerOptions?.contextOptions?.reducedMotion ?? "no-preference";
          expect(
            config.provide.expectedReducedMotion,
            `${project.name} expectedReducedMotion matches contextOptions.reducedMotion`,
          ).toBe(expectedMotion);
        }
      } finally {
        await vitest.close();
      }
    } finally {
      if (previousTelemetry === undefined) delete process.env.STORYBOOK_DISABLE_TELEMETRY;
      else process.env.STORYBOOK_DISABLE_TELEMETRY = previousTelemetry;
      if (previousWarning === undefined) delete process.env.VITE_CONFIG_NATIVE_IGNORE_WARNING;
      else process.env.VITE_CONFIG_NATIVE_IGNORE_WARNING = previousWarning;
    }
  });
});
