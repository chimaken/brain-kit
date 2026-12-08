/**
 * Migration order gate (#5262).
 *
 * ui-server applies `packages/ui-server/migrations/*.sql` in filename order and
 * records each one by name (`createUiDb`, packages/ui-server/src/db/client.ts).
 * A migration a change adds must therefore sort after every migration already
 * on its base. One that sorts earlier runs after the later ones on an existing
 * database but before them on a new one, so the two end at different schemas.
 * Two branches that each take the next free number, and the second one then
 * renamed to land, is how that happens.
 *
 *   bun scripts/check-migration-order.ts <base-ref>
 *
 * CI and `check:pr` run it with the base they give the changeset gate:
 * `scripts/check-changeset.ts` calls it first.
 */

import { resolve } from "path";
import { gitResult } from "./lib/git";

const ROOT = resolve(import.meta.dir, "..");
export const MIGRATIONS = "packages/ui-server/migrations";

export interface MigrationOrder {
  /** The latest migration on the base, in the order the migrator applies them. */
  latest: string | null;
  /** Migrations this change adds. */
  added: string[];
  /** Added migrations that do not sort after `latest`. */
  early: string[];
}

/** Judges the migration names on the base against those at the head. */
export function judgeMigrationOrder(
  base: readonly string[],
  head: readonly string[],
): MigrationOrder {
  // The migrator's own order: a plain sort of the file names.
  const latest = [...base].sort().at(-1) ?? null;
  const known = new Set(base);
  const added = head.filter((name) => !known.has(name)).sort();
  return { latest, added, early: latest === null ? [] : added.filter((name) => !(name > latest)) };
}

/** The `.sql` migration names in `ref`'s tree. */
export function migrationNames(git: (args: string[]) => string[], ref: string): string[] {
  return git(["ls-tree", "--name-only", `${ref}:${MIGRATIONS}`]).filter((name) =>
    name.endsWith(".sql"),
  );
}

/** The gate: prints its verdict for `base`..HEAD and returns its exit code. */
export function migrationOrderGate(git: (args: string[]) => string[], base: string): number {
  const verdict = judgeMigrationOrder(migrationNames(git, base), migrationNames(git, "HEAD"));
  if (verdict.early.length === 0) {
    console.log(
      verdict.added.length
        ? `Added migrations sort after ${verdict.latest}: ${verdict.added.join(", ")}`
        : "No ui-server migration added.",
    );
    return 0;
  }
  console.error(
    `ui-server migrations added before the latest one on the base (${verdict.latest}):\n`,
  );
  for (const name of verdict.early) console.error(`  ${MIGRATIONS}/${name}`);
  console.error(
    "\nRename each so it sorts after the base's latest migration; the migrator applies them in filename order.",
  );
  return 1;
}

/** Runs git in the repository and exits 2 when it fails: a gate that cannot see the trees must not pass. */
export function repositoryGit(args: string[]): string[] {
  const result = gitResult(ROOT, args);
  if (result.code !== 0) {
    console.error(`git ${args.join(" ")} failed:\n${result.stderr}`);
    process.exit(2);
  }
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

if (import.meta.main) {
  const base = process.argv[2];
  if (!base) {
    console.error("usage: bun scripts/check-migration-order.ts <base-ref>");
    process.exit(2);
  }
  process.exit(migrationOrderGate(repositoryGit, base));
}
