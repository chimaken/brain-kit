/**
 * Changeset gate.
 *
 * CONTRIBUTING.md has asked for a changeset on every user-visible change since
 * the repo opened. The commit that made `ui-server`'s exports breaking shipped
 * without one, and a review caught it rather than the build — the exact failure
 * this branch exists to stop.
 *
 * "User-visible" is derived, not guessed: a path counts when it is inside one
 * of the directories its own package lists in `files`, because that is
 * precisely what npm puts in the tarball. `dist` is excluded — it is generated
 * from `src`, which is already covered, so counting it would double-count and
 * would fire on a build artifact that is not tracked anyway.
 *
 *   bun scripts/checks/check-changeset.ts <base-ref>
 *
 * It runs the migration order gate (`scripts/checks/check-migration-order.ts`) on the
 * same base first.
 */

import { readFileSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { gitResult } from "../lib/git";
import { migrationOrderGate } from "./check-migration-order";

const ROOT = resolve(import.meta.dir, "../..");

interface ChangesetVerdict {
  /** Shipped files that put this change in scope, relative to the repo root. */
  shipped: string[];
  /** Changeset files ADDED by this change. */
  added: string[];
  /** True when this is a `changeset version` release PR, which removes them. */
  release: boolean;
  ok: boolean;
}

/** The tarball-visible directories of one package, `dist` excluded. */
export function shippedRoots(packageDir: string): string[] {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
    files?: string[];
    private?: boolean;
  };
  if (manifest.private) return [];
  return (manifest.files ?? []).filter((entry) => entry !== "dist");
}

function shippedRootsByPackage(root: string): Map<string, string[]> {
  const packagesDir = join(root, "packages");
  const map = new Map<string, string[]>();
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    map.set(entry.name, shippedRoots(join(packagesDir, entry.name)));
  }
  return map;
}

export function judge(
  changed: string[],
  addedChangesets: string[],
  shippedByPackage: Map<string, string[]>,
): ChangesetVerdict {
  const shipped: string[] = [];
  for (const file of changed) {
    const match = /^packages\/([^/]+)\/(.+)$/.exec(file);
    if (!match) continue;
    const roots = shippedByPackage.get(match[1]);
    if (!roots) continue;
    // The manifest itself ships: dependencies, exports and engines are all
    // user-visible even when no source moved.
    if (match[2] === "package.json") {
      shipped.push(file);
      continue;
    }
    const top = match[2].split("/")[0];
    if (roots.includes(top) || roots.includes(match[2])) shipped.push(file);
  }

  // `changeset version` consumes the changesets and writes CHANGELOGs. Such a
  // PR legitimately changes every manifest while ADDING no changeset.
  const release =
    changed.some((f) => /^packages\/[^/]+\/CHANGELOG\.md$/.test(f)) &&
    changed.some((f) => /^\.changeset\/.+\.md$/.test(f)) &&
    addedChangesets.length === 0;

  return {
    shipped,
    added: addedChangesets,
    release,
    ok: release || shipped.length === 0 || addedChangesets.length > 0,
  };
}

/**
 * Changesets contributed by the range. The endpoint diff alone is blind to a
 * changeset that was ADDED and then CONSUMED by `changeset version` inside
 * the same range — a feature-plus-release push nets to zero .md files and
 * failed the gate on the 0.17.0 cut. So also walk the commits: a file ever
 * added under .changeset/ counts as contributed, whatever happened to it
 * afterwards. Full history retains merge-side additions even when consumed
 * before the merge, leaving its changeset tree identical to the base parent.
 */
export function contributedChangesets(
  runGit: (args: string[]) => string[],
  base: string,
): string[] {
  const endpointAdds = runGit([
    "diff",
    "--name-only",
    "--diff-filter=A",
    `${base}...HEAD`,
    "--",
    ".changeset",
  ]);
  const everAdded = runGit([
    "log",
    "--full-history",
    "--diff-filter=A",
    "--format=",
    "--name-only",
    `${base}..HEAD`,
    "--",
    ".changeset",
  ]);
  return [...new Set([...endpointAdds, ...everAdded])].filter(
    (file) => file.endsWith(".md") && !file.endsWith("README.md"),
  );
}

if (import.meta.main) {
  const base = process.argv[2];
  if (!base) {
    console.error("usage: bun scripts/checks/check-changeset.ts <base-ref>");
    process.exit(2);
  }

  const git = (args: string[]): string[] => {
    const result = gitResult(ROOT, args);
    if (result.code !== 0) {
      console.error(`git ${args.join(" ")} failed:`);
      console.error(result.stderr);
      // A base ref that will not resolve means a shallow clone or a bad
      // configuration. Fail loudly: a gate that cannot see the diff must not
      // report success.
      process.exit(2);
    }
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  };

  // The migration order gate needs the same base, and CI and check:pr give
  // it here (#5262): a migration added before the base's latest fails first.
  if (migrationOrderGate(git, base) !== 0) process.exit(1);

  const changed = git(["diff", "--name-only", `${base}...HEAD`]);
  const addedChangesets = contributedChangesets(git, base);

  const verdict = judge(changed, addedChangesets, shippedRootsByPackage(ROOT));

  if (verdict.release) {
    console.log(
      "Release PR (changesets consumed, CHANGELOGs written) — no new changeset required.",
    );
    process.exit(0);
  }
  if (verdict.shipped.length === 0) {
    console.log("No shipped package files changed; no changeset required.");
    process.exit(0);
  }
  if (verdict.ok) {
    console.log(`Changeset present: ${verdict.added.join(", ")}`);
    process.exit(0);
  }

  console.error("Shipped package files changed but no changeset was ADDED:\n");
  for (const file of verdict.shipped.slice(0, 40)) console.error(`  ${file}`);
  if (verdict.shipped.length > 40) {
    console.error(`  … and ${verdict.shipped.length - 40} more`);
  }
  console.error(
    "\nRun `bun run changeset` and say what was added, changed or removed." +
      "\nEditing an existing changeset from the base branch does not count — the" +
      "\ngate requires one this change contributes.",
  );
  process.exit(1);
}
