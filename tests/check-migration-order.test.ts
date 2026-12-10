/**
 * The migration order gate (scripts/checks/check-migration-order.ts, #5262): a
 * ui-server migration a change adds must sort after every migration on its
 * base, because the migrator applies them in filename order. The changeset
 * gate runs it on the same base, which is how CI and check:pr reach it.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { judgeMigrationOrder } from "../scripts/checks/check-migration-order";
import { git } from "../packages/core/tests/git-fixture";

const ROOT = resolve(import.meta.dir, "..");

describe("judgeMigrationOrder", () => {
  const base = [
    "001_initial.sql",
    "104_inbox_work_expiry.sql",
    "104_safety_tool_reuse.sql",
    "105_hot_path_lookups.sql",
  ];

  test("a migration added after the base's latest passes", () => {
    expect(judgeMigrationOrder(base, [...base, "106_ithaca_harbour.sql"])).toEqual({
      latest: "105_hot_path_lookups.sql",
      added: ["106_ithaca_harbour.sql"],
      early: [],
    });
  });

  test("a migration added before the base's latest is refused, a reused number included", () => {
    const verdict = judgeMigrationOrder(base, [
      ...base,
      "099_late_raft.sql",
      "105_athena.sql",
      "105_zephyr.sql",
    ]);
    expect(verdict.early).toEqual(["099_late_raft.sql", "105_athena.sql"]);
    expect(verdict.added).toEqual(["099_late_raft.sql", "105_athena.sql", "105_zephyr.sql"]);
  });

  test("the base's own migrations, and a base with none, add nothing to refuse", () => {
    expect(judgeMigrationOrder(base, base)).toEqual({
      latest: "105_hot_path_lookups.sql",
      added: [],
      early: [],
    });
    expect(judgeMigrationOrder([], ["001_initial.sql"]).early).toEqual([]);
  });
});

describe("the changeset gate runs it on its base", () => {
  let repo = "";
  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
    repo = "";
  });

  /** A repository with the gate's scripts, two migrations on `main` and `added` on a branch. */
  function branch(added: string) {
    repo = mkdtempSync(join(tmpdir(), "migration-order-"));
    for (const file of [
      "scripts/checks/check-changeset.ts",
      "scripts/checks/check-migration-order.ts",
      "scripts/lib/git.ts",
    ]) {
      mkdirSync(join(repo, file, ".."), { recursive: true });
      cpSync(join(ROOT, file), join(repo, file));
    }
    const migrations = join(repo, "packages/ui-server/migrations");
    mkdirSync(migrations, { recursive: true });
    writeFileSync(
      join(repo, "packages/ui-server/package.json"),
      JSON.stringify({ name: "@fixture/ui-server", private: true }),
    );
    writeFileSync(join(migrations, "001_initial.sql"), "CREATE TABLE voyages (id TEXT);\n");
    writeFileSync(join(migrations, "002_harbours.sql"), "CREATE TABLE harbours (id TEXT);\n");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "switch", "-q", "-c", "voyage");
    writeFileSync(join(migrations, added), "CREATE TABLE crew (id TEXT);\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "add a migration");
    const run = Bun.spawnSync([process.execPath, "scripts/checks/check-changeset.ts", "main"], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
  }

  test("a migration that sorts before the base's latest fails the gate, naming it", () => {
    const result = branch("001_crew.sql");
    expect(result.err, "MIGRATION_ADDED_BEFORE_LATEST_REFUSED").toContain(
      "packages/ui-server/migrations/001_crew.sql",
    );
    expect(result.code).toBe(1);
  });

  test("a migration that sorts after it passes the migration gate", () => {
    const result = branch("003_crew.sql");
    expect(result.out).toContain("Added migrations sort after 002_harbours.sql: 003_crew.sql");
    expect(result.code).toBe(0);
  });
});
