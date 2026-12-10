import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertBrowserPartition,
  balanceBrowserSpecs,
  browserCostsFromLogs,
  readBrowserCosts,
  UNKNOWN_BROWSER_SECONDS,
} from "../browser-shards";
import { MeasuredBrowserSequencer } from "../browser-sequencer";
import { PROOF_SHARDS } from "../proof-shards";
import type { TestSpecification, Vitest } from "vitest/node";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const specs = ["fine", "coarse", "mixed"].flatMap((project) =>
  ["navigation", "tray", "unknown"].map((file) => ({ project, key: `${project}::${file}` })),
);
const costs = {
  seconds: Object.fromEntries(
    specs
      .filter((spec) => !spec.key.endsWith("unknown"))
      .map((spec) => [spec.key, spec.key.endsWith("navigation") ? 300 : 90]),
  ),
};

test("browser partition separates expensive project/file specs and discovers unknowns offline", () => {
  const shards = balanceBrowserSpecs(specs, 2, costs);
  expect(
    shards
      .flat()
      .map((spec) => spec.key)
      .sort(),
  ).toEqual(specs.map((spec) => spec.key).sort());
  expect(new Set(shards.flat().map((spec) => spec.key)).size).toBe(specs.length);
  expect(shards.every((shard) => shard.some((spec) => spec.key.endsWith("navigation")))).toBe(true);
  expect(shards.flat().filter((spec) => spec.key.endsWith("unknown"))).toHaveLength(3);
  expect(UNKNOWN_BROWSER_SECONDS).toBeGreaterThan(0);
  expect(balanceBrowserSpecs([...specs].reverse(), 2, costs)).toEqual(shards);
});

test("the coverage assertion fails on an omitted or duplicated nonempty spec", () => {
  const shards = balanceBrowserSpecs(specs, 2, costs);
  const omitted = shards.map((shard) => [...shard]);
  omitted[0]!.pop();
  expect(() => assertBrowserPartition(specs, omitted)).toThrow("exactly once");
  const duplicate = shards.map((shard) => [...shard]);
  duplicate[1]![0] = duplicate[0]![0]!;
  expect(() => assertBrowserPartition(specs, duplicate)).toThrow("exactly once");
});

test("invalid or missing costs fail loudly without discarding specs", () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
    expect(() => balanceBrowserSpecs(specs, 2, { seconds: { "fine::navigation": value } })).toThrow(
      "positive finite",
    );
  expect(() => balanceBrowserSpecs(specs, 2, { seconds: {} })).toThrow("nonempty");
  expect(() => balanceBrowserSpecs(specs, 20, costs)).toThrow("Invalid browser shard count");
  const dir = mkdtempSync(join(tmpdir(), "browser-costs-"));
  roots.push(dir);
  expect(() => readBrowserCosts(join(dir, "missing.json"))).toThrow();
  writeFileSync(join(dir, "invalid.json"), '{"seconds":{"bad":0}}');
  expect(() => readBrowserCosts(join(dir, "invalid.json"))).toThrow("positive finite");
});

test("recorded report refresh normalizes repo paths and aggregates duplicate samples by median", () => {
  const first =
    "✓ rail-fine (chromium) ../ui-react/tests/browser/navigation-reach.pointer.tsx (12 tests) 300000ms\n✓ visual (chromium) tests/visual/answer.visual.tsx (4 tests | 1 skipped) 2000ms";
  const second =
    "✓ rail-fine (chromium) ../ui-react/tests/browser/navigation-reach.pointer.tsx (12 tests) 100000ms";
  expect(browserCostsFromLogs([first, second])).toEqual({
    "rail-fine::packages/ui-react/tests/browser/navigation-reach.pointer.tsx": 200,
    "visual::packages/ui-kit/tests/visual/answer.visual.tsx": 2,
  });
  expect(() => browserCostsFromLogs(["no test report"])).toThrow("timing evidence");
});

test("actual sequencer keeps every emitted specification once and leaves unsharded discovery unchanged", async () => {
  const root = resolve(import.meta.dir, "../..");
  const files = ["fine", "coarse", "mixed"].map(
    (mode) =>
      ({
        project: { name: `rail-${mode} (chromium)` },
        moduleId: join(root, "packages/ui-react/tests/browser/navigation-reach.pointer.tsx"),
      }) as TestSpecification,
  );
  const selected: TestSpecification[] = [];
  for (const index of [1, 2]) {
    const sequencer = new MeasuredBrowserSequencer({
      config: { shard: { index, count: 2 } },
    } as Vitest);
    selected.push(...(await sequencer.shard(files)));
  }
  expect(selected).toHaveLength(files.length);
  expect(new Set(selected).size).toBe(files.length);
  expect(new Set(selected)).toEqual(new Set(files));
  const unsharded = new MeasuredBrowserSequencer({ config: {} } as Vitest);
  expect(await unsharded.shard(files)).toBe(files);
});

test("single-test layout reports retain complete positive timing coverage", () => {
  expect(
    browserCostsFromLogs([
      "✓ ui-react-layout (chromium) ../ui-react/tests/browser/odysseus.layout.tsx (1 test) 950ms",
    ]),
  ).toEqual({
    "ui-react-layout::packages/ui-react/tests/browser/odysseus.layout.tsx": 0.95,
  });
  expect(
    browserCostsFromLogs([
      "✓ ui-react-layout (chromium) ../ui-react/tests/browser/odysseus.layout.tsx (1 test) 0ms",
    ]),
  ).toEqual({
    "ui-react-layout::packages/ui-react/tests/browser/odysseus.layout.tsx": UNKNOWN_BROWSER_SECONDS,
  });
});

test("measured ordinary layout costs balance expensive files without admitting endurance or dropping unknowns", () => {
  const measured = readBrowserCosts();
  const entries = Object.keys(measured.seconds).filter((key) =>
    key.startsWith("ui-react-layout::"),
  );
  const emitted = [
    ...entries,
    "ui-react-layout::packages/ui-react/tests/browser/odysseus-new.layout.tsx",
  ].map((key) => ({ project: "ui-react-layout", key }));
  const partitions = balanceBrowserSpecs(emitted, 2, measured);
  const totals = partitions.map((partition) =>
    partition.reduce(
      (sum, spec) => sum + (measured.seconds[spec.key] ?? UNKNOWN_BROWSER_SECONDS),
      0,
    ),
  );
  expect(entries.length).toBeGreaterThanOrEqual(47);
  expect(Math.max(...totals) / Math.min(...totals)).toBeLessThan(1.1);
  expect(partitions.flat().some((spec) => spec.key.endsWith("odysseus-new.layout.tsx"))).toBe(true);
  const expensive = entries.toSorted((a, b) => measured.seconds[b]! - measured.seconds[a]!);
  const first = partitions.findIndex((partition) =>
    partition.some((spec) => spec.key === expensive[0]),
  );
  const second = partitions.findIndex((partition) =>
    partition.some((spec) => spec.key === expensive[1]),
  );
  expect(first).not.toBe(second);
  expect(Object.keys(measured.seconds).some((key) => key.startsWith("ui-react-endurance::"))).toBe(
    false,
  );
  assertBrowserPartition(emitted, partitions);
});

test("the measured layout costs split into the four hosted layout shards: every spec once, none empty, even load (#5808)", async () => {
  const root = resolve(import.meta.dir, "../..");
  const measured = readBrowserCosts();
  const keys = [
    ...Object.keys(measured.seconds).filter((key) => key.startsWith("ui-react-layout::")),
    "ui-react-layout::packages/ui-react/tests/browser/odysseus-new.layout.tsx",
  ];
  const emitted = keys.map((key) => ({ project: "ui-react-layout", key }));
  // ci.yml's layout matrix and divisor are guarded to the same table (scripts/checks/check-ci-workflows.ts).
  expect(PROOF_SHARDS.layout, "FOUR_LAYOUT_SHARDS").toBe(4);
  const partitions = balanceBrowserSpecs(emitted, PROOF_SHARDS.layout, measured);
  assertBrowserPartition(emitted, partitions);
  expect(partitions).toHaveLength(4);
  const totals = partitions.map((partition) =>
    partition.reduce(
      (sum, spec) => sum + (measured.seconds[spec.key] ?? UNKNOWN_BROWSER_SECONDS),
      0,
    ),
  );
  expect(Math.max(...totals) / Math.min(...totals), "EVEN_LAYOUT_LOAD").toBeLessThan(1.1);
  // The sequencer each layout job runs selects the same partition, so the four jobs together run every spec once.
  const files = keys.map(
    (key) =>
      ({
        project: { name: "ui-react-layout (chromium)" },
        moduleId: join(root, key.slice("ui-react-layout::".length)),
      }) as TestSpecification,
  );
  const selected: TestSpecification[][] = [];
  for (let index = 1; index <= PROOF_SHARDS.layout; index++) {
    const sequencer = new MeasuredBrowserSequencer({
      config: { shard: { index, count: PROOF_SHARDS.layout } },
    } as Vitest);
    selected.push(await sequencer.shard(files));
  }
  expect(
    selected.every((shard) => shard.length > 0),
    "NO_EMPTY_LAYOUT_JOB",
  ).toBe(true);
  expect(selected.flat(), "EVERY_SPEC_ONCE").toHaveLength(files.length);
  expect(new Set(selected.flat())).toEqual(new Set(files));
});

test("multi-project browser balancing keeps both peak project and total runner load even", () => {
  // Reproduces the fractional-peak tiebreak regression: when rail-fine lands on
  // shards at 305.1s / 304.9s / 305.2s, subsequent unrelated projects must
  // balance total runner work across all shards instead of piling onto the
  // shard with the 0.2s-lower rail-fine peak.
  const multi = [
    { project: "rail-fine", key: "rail-fine::a" },
    { project: "rail-fine", key: "rail-fine::b" },
    { project: "rail-fine", key: "rail-fine::c" },
    ...Array.from({ length: 12 }, (_, i) => ({
      project: i % 2 === 0 ? "visual" : "storybook",
      key: `${i % 2 === 0 ? "visual" : "storybook"}::spec-${i}`,
    })),
  ];
  const multiCosts: { seconds: Record<string, number> } = {
    seconds: {
      "rail-fine::a": 305.2,
      "rail-fine::b": 305.1,
      "rail-fine::c": 304.9,
      ...Object.fromEntries(
        multi.filter((spec) => spec.project !== "rail-fine").map((spec) => [spec.key, 30]),
      ),
    },
  };
  const partitions = balanceBrowserSpecs(multi, 3, multiCosts);
  const totals = partitions.map((shard) =>
    shard.reduce((sum, spec) => sum + multiCosts.seconds[spec.key]!, 0),
  );
  expect(Math.max(...totals) - Math.min(...totals)).toBeLessThan(1);
  assertBrowserPartition(multi, partitions);
});

test("MeasuredBrowserSequencer.sort orders heaviest projects and specs first while respecting groupOrder", async () => {
  const root = resolve(import.meta.dir, "../..");
  const measured = readBrowserCosts();
  const pickSpec = (project: string, rel: string, groupOrder = 0) =>
    ({
      project: { name: `${project} (chromium)`, config: { sequence: { groupOrder } } },
      moduleId: join(root, rel),
    }) as TestSpecification;

  const layoutKeys = Object.keys(measured.seconds)
    .filter((key) => key.startsWith("ui-react-layout::"))
    .sort((a, b) => measured.seconds[b]! - measured.seconds[a]!);
  const heaviestLayout = layoutKeys[0]!.slice("ui-react-layout::".length);
  const lightestLayout = layoutKeys.at(-1)!.slice("ui-react-layout::".length);
  expect(measured.seconds[layoutKeys[0]!]!).toBeGreaterThan(measured.seconds[layoutKeys.at(-1)!]!);

  const railKeys = Object.keys(measured.seconds)
    .filter((key) => key.startsWith("rail-fine::"))
    .sort((a, b) => measured.seconds[b]! - measured.seconds[a]!);
  const heaviestRail = railKeys[0]!.slice("rail-fine::".length);

  const lightFirst = pickSpec("ui-react-layout", lightestLayout, 0);
  const heavyLayout = pickSpec("ui-react-layout", heaviestLayout, 0);
  const heavyRail = pickSpec("rail-fine", heaviestRail, 0);
  const laterGroup = pickSpec("rail-fine", heaviestRail, 1);

  const sequencer = new MeasuredBrowserSequencer({ config: {} } as Vitest);
  const ordered = await sequencer.sort([laterGroup, lightFirst, heavyLayout, heavyRail]);
  expect(ordered).toHaveLength(4);
  expect(new Set(ordered)).toEqual(new Set([laterGroup, lightFirst, heavyLayout, heavyRail]));
  // groupOrder 1 runs after groupOrder 0 regardless of weight.
  expect(ordered.at(-1)).toBe(laterGroup);
  // Within ui-react-layout, the heavier spec precedes the lighter spec.
  expect(ordered.indexOf(heavyLayout)).toBeLessThan(ordered.indexOf(lightFirst));
});
