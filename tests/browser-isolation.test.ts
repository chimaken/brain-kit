import { describe, expect, test } from "bun:test";
import path from "node:path";
import { createVitest } from "vitest/node";
import {
  browserIsolationCheckViewport,
  browserIsolationRestoreMotion,
  browserIsolationSnapshot,
} from "../packages/ui-kit/tests/visual/browser-isolation-command.ts";
import {
  diffAndRestoreStorage,
  snapshotStorage,
} from "../packages/ui-kit/tests/visual/browser-isolation-helpers.ts";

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

describe("vitest browser project isolation configuration (#5169)", () => {
  test("every project wires browser-isolation-setup, commands, and matching reduced-motion baseline", async () => {
    process.env.VITE_CONFIG_NATIVE_IGNORE_WARNING = "true";
    const vitest = await createVitest("test", {
      config: path.resolve("packages/ui-kit/vitest.config.ts"),
      root: path.resolve("packages/ui-kit"),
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
  });
});
