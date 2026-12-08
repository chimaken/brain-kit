/**
 * Which boards `jobs scrape` runs, and what it says about a name it will not
 * run.
 *
 * A retired board is not an unknown one. `remoteineurope` was a real board
 * that an existing brain's `boards` config may still name, and "Unknown
 * source" would send its owner looking for a typo (#128).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tempDirs } from "../../../tests/helpers/temp";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { CommandContext } from "@schlessera/brain";
import command, { selectSources } from "../src/cli";
import { configSchema, type JobsConfig } from "../src/module";
import {
  ALL_SOURCES,
  BROWSER_SOURCES,
  DISABLED_BY_DEFAULT,
  RETIRED_SOURCES,
  SOURCES,
} from "../src/types";

const tempDir = tempDirs();

describe("selectSources", () => {
  test("a scrape naming a retired board is refused, and says it was retired", () => {
    const selection = selectSources({ positional: ["remoteineurope"], configured: [] });

    expect("error" in selection).toBe(true);
    const { error } = selection as { error: string };
    expect(error).toContain("remoteineurope");
    expect(error).toContain("retired");
    expect(error).not.toContain("Unknown source");
  });

  test("naming a retired board beside a live one is still refused", () => {
    // The user asked for it by name; running the rest without it would bury
    // the answer in a scrape summary.
    const selection = selectSources({ positional: ["remoteok", "remoteineurope"], configured: [] });

    expect("error" in selection).toBe(true);
    expect((selection as { error: string }).error).toContain("retired");
  });

  test("a configured retired board rejects the complete selection", () => {
    const selection = selectSources({ positional: [], configured: ["remoteineurope", "remoteok"] });
    expect("error" in selection).toBe(true);
    expect((selection as { error: string }).error).toContain(RETIRED_SOURCES.remoteineurope);
    expect(selection.warnings).toEqual([]);
  });

  test("all-invalid configured boards reject instead of falling back", () => {
    const selection = selectSources({
      positional: [],
      configured: ["remoteineurope", "nosuchboard"],
    });
    expect("error" in selection).toBe(true);
    expect((selection as { error: string }).error).toContain("nosuchboard");
    expect((selection as { error: string }).error).toContain("retired");
  });

  test("explicit empty settings select nothing; omitted settings select defaults", () => {
    expect(selectSources({ positional: [], configured: [] })).toEqual({
      sources: [],
      warnings: [],
    });
    expect(selectSources({ positional: [] })).toEqual({ sources: [...SOURCES], warnings: [] });
  });

  test("manual selectors keep precedence over valid empty settings", () => {
    expect(selectSources({ positional: ["remoteok"], configured: [], all: true })).toEqual({
      sources: ["remoteok"],
      warnings: [],
    });
    expect(selectSources({ positional: [], configured: [], all: true })).toEqual({
      sources: [...ALL_SOURCES],
      warnings: [],
    });
    expect(selectSources({ positional: [], configured: [], browser: true })).toEqual({
      sources: [...BROWSER_SOURCES],
      warnings: [],
    });
    expect(selectSources({ positional: [], configured: [], browserOnly: true })).toEqual({
      sources: [...BROWSER_SOURCES],
      warnings: [],
    });
  });

  test("an unknown name is still reported as unknown", () => {
    const selection = selectSources({ positional: ["nosuchboard"], configured: [] });

    expect((selection as { error: string }).error).toContain("Unknown sources: nosuchboard");
    expect(selection.warnings).toEqual([]);
  });

  test("--all and the defaults do not run a retired board", () => {
    const all = selectSources({ positional: [], configured: [], all: true }) as {
      sources: string[];
    };
    const defaults = selectSources({ positional: [] }) as { sources: string[] };

    // Positive as well as negative: a selection that returned nothing would
    // pass every `not.toContain` below.
    expect(all.sources).toEqual([...ALL_SOURCES]);
    expect(defaults.sources).toEqual([...SOURCES]);
    expect(Object.keys(RETIRED_SOURCES)).toContain("remoteineurope");
    for (const retired of Object.keys(RETIRED_SOURCES)) {
      expect(all.sources).not.toContain(retired);
      expect(defaults.sources).not.toContain(retired);
      expect(ALL_SOURCES as readonly string[]).not.toContain(retired);
    }
  });
});

describe("the default boards and the disabled ones", () => {
  test("every board is either enabled by default or disabled with a reason, never both (#130)", () => {
    const enabled = new Set<string>(SOURCES);
    const disabled = new Set(Object.keys(DISABLED_BY_DEFAULT));

    for (const source of ALL_SOURCES) {
      expect(`${source}: ${enabled.has(source) !== disabled.has(source)}`).toBe(`${source}: true`);
    }
    for (const source of disabled) expect(ALL_SOURCES as readonly string[]).toContain(source);
    for (const reason of Object.values(DISABLED_BY_DEFAULT))
      expect(reason.length).toBeGreaterThan(0);
  });

  test("a disabled browser board gives the browser reason, not a stale one of its own (#246)", () => {
    const reasons = DISABLED_BY_DEFAULT as Record<string, string>;
    const disabledBrowserBoards = BROWSER_SOURCES.filter((source) => source in reasons);
    // More than nodesk alone, or the loop below only compares nodesk with itself.
    expect(disabledBrowserBoards.length).toBeGreaterThan(1);
    for (const source of disabledBrowserBoards) {
      expect(`${source}: ${reasons[source]}`).toBe(`${source}: ${reasons.nodesk}`);
    }
  });
});

describe("jobs scrape <retired board>", () => {
  let root: string;
  let stderr: string[];
  let errorSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    root = tempDir("jobs-retired-");
    stderr = [];
    errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.join(" "));
    });
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  test("exits non-zero with the retirement message, before any board is fetched", async () => {
    const ctx = {
      root,
      json: false,
      config: configSchema.parse({ criteria: "criteria.md" }),
      taxonomy: { dirForType: () => undefined },
    } as unknown as CommandContext<JobsConfig>;

    // Both transports `ScrapeClient` has: `fetch`, and curl through
    // `Bun.spawn` for a proxy. A caller that swallows their error would get
    // past them unseen, so only the call counts can tell, and those are read
    // BEFORE `mockRestore`, which clears them. The browser path has no seam
    // here; it only runs inside `runScrape`, which the `jobs.db` check below
    // rules out.
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.reject(
        new Error("a refused scrape must not reach the network"),
      )) as unknown as typeof fetch);
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
      throw new Error("a refused scrape must not start a subprocess");
    }) as unknown as typeof Bun.spawn);
    let code: number | void;
    try {
      code = await command.run(["scrape", "remoteineurope"], ctx);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      spawnSpy.mockRestore();
    }

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("remoteineurope was retired");
    // A scrape opens (and so creates) the jobs database before any board is
    // fetched; a refusal never gets that far.
    expect(existsSync(join(root, "jobs.db"))).toBe(false);
  });
});
