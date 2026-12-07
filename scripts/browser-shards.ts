/** Offline deterministic browser partition; measured costs are weights, never an allowlist. */
import { resolve } from "node:path";
import {
  assertBrowserPartition,
  balanceBrowserSpecs,
  readBrowserCosts,
  UNKNOWN_BROWSER_SECONDS,
  type BrowserCosts,
} from "./browser-shards.mjs";

export {
  assertBrowserPartition,
  balanceBrowserSpecs,
  readBrowserCosts,
  UNKNOWN_BROWSER_SECONDS,
  type BrowserCosts,
};
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Recorded Vitest reports contain each reported project/file elapsed time. */
export function browserTimingReports(raw: string): { key: string; seconds: number }[] {
  const text = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  return [
    ...text.matchAll(
      /✓\s+([^ ]+) \((?:chromium|webkit)\)\s+(.+?) \([^\n]*?tests?[^\n]*?\)\s+(\d+)ms/g,
    ),
  ].map((match) => {
    const file = resolve("/repo/packages/ui-kit", match[2]!);
    if (!file.startsWith("/repo/packages/") || !file.endsWith(".tsx"))
      throw new Error("Invalid recorded browser path");
    const seconds = Number(match[3]) / 1000;
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error("Invalid recorded browser cost");
    return {
      key: `${match[1]}::${file.slice("/repo/".length)}`,
      seconds: seconds || UNKNOWN_BROWSER_SECONDS,
    };
  });
}

export function browserCostsFromLogs(logs: readonly string[]): Record<string, number> {
  const observations = new Map<string, number[]>();
  for (const raw of logs)
    for (const { key, seconds } of browserTimingReports(raw)) {
      observations.set(key, [...(observations.get(key) ?? []), seconds]);
    }
  if (!observations.size)
    throw new Error("Recorded logs contain no nonempty browser timing evidence");
  return Object.fromEntries(
    [...observations.entries()]
      .sort(([a], [b]) => compare(a, b))
      .map(([key, values]) => {
        const sorted = values.sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return [key, sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2];
      }),
  );
}
