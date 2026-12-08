/**
 * module-jobs integrity (#5251): scraped text cannot add frontmatter keys, the
 * read-only commands never write the database, and every command closes its
 * database handle when it fails part-way.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "@schlessera/brain/module";
import type { CommandContext } from "@schlessera/brain";
import { tempDirs } from "../../../tests/helpers/temp";
import command from "../src/cli";
import { openDatabase } from "../src/db";
import jobsReviewTool from "../src/mcp/review";
import { configSchema, type JobsConfig } from "../src/module";
import { reviewJobs } from "../src/review-operation";
import type { RawJob } from "../src/types";

const tempDir = tempDirs();

// A chmod 0555 directory and a 0444 file are still writable by root, so the
// read-only directory case cannot be staged in a container that runs as root
// (CI does); the read-only file case still proves no write statement is sent.
const asRoot = process.getuid?.() === 0;
const testUnlessRoot = asRoot ? test.skip : test;

const INJECTED_COMPANY = 'Ithaca \\ "Fleet"\n---\nstatus: injected';
const INJECTED_TITLE = 'Helmsman \\" \r\nrelevance: injected\u0007';

const SAMPLE: RawJob[] = [
  {
    source: "remoteok",
    source_id: "ithaca-1",
    title: "Ithaca navigator",
    company: "Ithaca Fleet",
    description: "Odysseus needs a navigator.",
  },
  {
    source: "remotive",
    source_id: "ithaca-2",
    title: "Aeolus wind broker",
    company: "Aeolia Winds",
  },
];

/**
 * Seed in a child process, as the scraper is a process of its own. Its exit
 * releases every handle; an in-process seed would leave the connection open
 * behind its prepared statements, keeping a writable WAL that a later
 * read-only open in this process would share.
 */
function seed(path: string, jobs: RawJob[] = SAMPLE): void {
  const script = `
    import { openDatabase } from ${JSON.stringify(join(import.meta.dir, "../src/db.ts"))};
    import { ingestJobs } from ${JSON.stringify(join(import.meta.dir, "../src/scrape.ts"))};
    const db = openDatabase(process.env.SEED_PATH);
    ingestJobs(db, JSON.parse(process.env.SEED_JOBS), false);
    db.exec("UPDATE jobs SET relevance_score = 80, review_status = 'queued', score_breakdown = '{\\"skills\\": 30, \\"total\\": 80}'");
  `;
  const child = Bun.spawnSync([process.execPath, "--eval", script], {
    env: { ...process.env, SEED_PATH: path, SEED_JOBS: JSON.stringify(jobs) },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ code: child.exitCode, stderr: child.stderr.toString() }).toEqual({
    code: 0,
    stderr: "",
  });
}

/** Mark a database as schema version 2, so a read-write open would migrate it. */
function markVersion2(path: string): void {
  const db = new Database(path, { readwrite: true });
  try {
    db.exec("UPDATE jobs_metadata SET value = '2' WHERE key = 'schema_version'");
  } finally {
    db.close();
  }
}

function contextFor(root: string): CommandContext<JobsConfig> {
  return {
    root,
    json: true,
    config: configSchema.parse({ criteria: "career/criteria.md" }),
    taxonomy: { dirForType: () => undefined },
  } as unknown as CommandContext<JobsConfig>;
}

let stdout: string[];
let stderr: string[];
const restores: Array<() => void> = [];
beforeEach(() => {
  stdout = [];
  stderr = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.join(" "));
  });
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.join(" "));
  });
  restores.push(
    () => log.mockRestore(),
    () => error.mockRestore(),
  );
});
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

/**
 * Replace `Database.prototype` statement methods with recording wrappers.
 * `before` sees each statement and its handle first and may throw. The
 * complete descriptors are restored after each test.
 */
const STATEMENT_METHODS = ["exec", "run", "query", "prepare"] as const;
function instrumentDatabase(before: (db: Database, sql: string) => void): void {
  const proto = Database.prototype as unknown as Record<string, unknown>;
  for (const name of STATEMENT_METHODS) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name)!;
    const original = descriptor.value as (
      this: Database,
      sql: string,
      ...rest: unknown[]
    ) => unknown;
    Object.defineProperty(proto, name, {
      ...descriptor,
      value: function (this: Database, sql: string, ...rest: unknown[]) {
        before(this, sql);
        return original.call(this, sql, ...rest);
      },
    });
    restores.push(() => Object.defineProperty(proto, name, descriptor));
  }
}

describe("scaffold frontmatter", () => {
  test("a scraped company and title cannot end the frontmatter or add a key", async () => {
    const root = tempDir("jobs-scaffold-");
    seed(join(root, "jobs.db"), [
      {
        source: "remoteok",
        source_id: "ithaca-x",
        title: INJECTED_TITLE,
        company: INJECTED_COMPANY,
      },
    ]);

    const code = await command.run(["scaffold", "1"], contextFor(root));
    expect({ code, stderr }).toEqual({ code: 0, stderr: [] });

    const created = (JSON.parse(stdout.join("\n")) as { created: string }).created;
    const { data } = parseFrontmatter(readFileSync(created, "utf8"));
    expect(Object.keys(data).sort()).toEqual([
      "created",
      "relevance",
      "stage",
      "status",
      "summary",
      "tags",
      "title",
      "type",
      "updated",
    ]);
    expect(data.title).toBe(`${INJECTED_COMPANY} — ${INJECTED_TITLE}`);
    expect(data.summary).toBe(`${INJECTED_TITLE} at ${INJECTED_COMPANY}`);
    expect(data.status).toBe("active");
    expect(data.relevance).toBe("primary");
  });
});

/**
 * Statements that would write: a pragma assignment (the journal mode is stored
 * in the file; `busy_timeout` only configures this connection), DDL, DML or a
 * write transaction.
 */
const WRITE_SQL =
  /^\s*(PRAGMA\s+(?!busy_timeout\b)\w+\s*=|CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE|BEGIN|VACUUM)/i;

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("read-only operations", () => {
  async function readEverything(root: string): Promise<void> {
    const queue = reviewJobs(root, { dbPath: "jobs.db" }, { status: "queued" });
    expect(queue.map((job) => job.source_id).sort()).toEqual(["ithaca-1", "ithaca-2"]);
    const tool = await jobsReviewTool.run({ status: "queued", limit: 20 }, {
      root,
      config: configSchema.parse({ criteria: "career/criteria.md" }),
    } as never);
    expect((tool as { jobs: unknown[] }).jobs).toHaveLength(2);
    const ctx = contextFor(root);
    for (const args of [["review"], ["search", "navigator"], ["show", "1"], ["stats"]]) {
      stdout.length = 0;
      expect({ args, code: await command.run(args, ctx), stderr }).toEqual({
        args,
        code: 0,
        stderr: [],
      });
      expect(stdout.join("\n")).not.toBe("");
    }
    expect(JSON.parse(stdout.join("\n")).stats.total).toBe(2);
  }

  test("review, search, show, stats and jobs_review read a read-only database file without a write statement", async () => {
    const root = tempDir("jobs-readonly-");
    const path = join(root, "jobs.db");
    seed(path);
    markVersion2(path);
    const before = sha(path);
    chmodSync(path, 0o444);
    const writes: string[] = [];
    instrumentDatabase((_db, sql) => {
      if (WRITE_SQL.test(sql)) writes.push(sql.trim().split("\n")[0]!);
    });

    await readEverything(root);

    expect(writes).toEqual([]);
    expect(sha(path)).toBe(before);
  });

  testUnlessRoot(
    "they read a database awaiting migration whose file and directory are read-only, as on a read-only mount",
    async () => {
      const root = tempDir("jobs-readonly-dir-");
      const path = join(root, "jobs.db");
      seed(path);
      // An up-to-date schema needs no write to open; a pending migration does,
      // and a read must not depend on being able to perform it.
      markVersion2(path);
      chmodSync(path, 0o444);
      chmodSync(root, 0o555);
      try {
        // A plain read-only open is refused here: SQLite cannot create the -shm index.
        const plain = new Database(path, { readonly: true });
        try {
          expect(() => plain.query("SELECT 1 FROM sqlite_master").get()).toThrow("readonly");
        } finally {
          plain.close();
        }

        await readEverything(root);
      } finally {
        // Before the temp directory teardown, which needs to remove its entries.
        chmodSync(root, 0o755);
      }
    },
  );

  testUnlessRoot(
    "a read-only directory whose -wal holds content refuses rather than reading older rows",
    () => {
      const source = tempDir("jobs-wal-source-");
      const writerPath = join(source, "jobs.db");
      seed(writerPath);
      const writer = new Database(writerPath, { readwrite: true });
      try {
        writer.exec("PRAGMA wal_autocheckpoint = 0");
        writer.exec("UPDATE jobs SET review_status = 'dismissed' WHERE source_id = 'ithaca-2'");
        // The pair a crash can leave behind: a main file and a -wal, no -shm.
        const root = tempDir("jobs-readonly-wal-");
        copyFileSync(writerPath, join(root, "jobs.db"));
        copyFileSync(`${writerPath}-wal`, join(root, "jobs.db-wal"));
        expect(statSync(join(root, "jobs.db-wal")).size).toBeGreaterThan(0);
        chmodSync(root, 0o555);
        try {
          expect(() => reviewJobs(root, { dbPath: "jobs.db" }, { status: "queued" })).toThrow(
            "unable to open database file",
          );
        } finally {
          chmodSync(root, 0o755);
        }
      } finally {
        writer.close();
      }
    },
  );

  test("migrations run inside an immediate transaction", () => {
    const root = tempDir("jobs-migrate-");
    const path = join(root, "jobs.db");
    seed(path);
    markVersion2(path);
    const seen: Array<{ sql: string; inTransaction: boolean }> = [];
    // An immediate transaction holds the write lock from its start: before the
    // migration's first statement runs, another connection cannot take it. A
    // deferred one would only take it at the first write.
    let probing = false;
    let lockedBeforeFirstStatement: boolean | undefined;
    instrumentDatabase((db, sql) => {
      if (probing) return;
      if (/^\s*(DROP|CREATE|ALTER|UPDATE jobs_metadata)/i.test(sql))
        seen.push({ sql: sql.trim().slice(0, 30), inTransaction: db.inTransaction });
      if (!db.inTransaction || lockedBeforeFirstStatement !== undefined) return;
      probing = true;
      const probe = new Database(path, { readwrite: true });
      try {
        probe.exec("PRAGMA busy_timeout = 0");
        try {
          probe.exec("BEGIN IMMEDIATE");
          probe.exec("ROLLBACK");
          lockedBeforeFirstStatement = false;
        } catch {
          lockedBeforeFirstStatement = true;
        }
      } finally {
        probe.close();
        probing = false;
      }
    });

    const db = openDatabase(path);
    try {
      expect(
        db.query("SELECT value FROM jobs_metadata WHERE key = 'schema_version'").get(),
      ).toEqual({ value: "3" });
    } finally {
      db.close();
    }

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((statement) => !statement.inTransaction)).toEqual([]);
    expect(lockedBeforeFirstStatement).toBe(true);
  });
});

describe("handles", () => {
  test("every command closes its database when a statement fails part-way", async () => {
    const root = tempDir("jobs-handles-");
    seed(join(root, "jobs.db"));
    mkdirSync(join(root, "career"), { recursive: true });
    const open = new Set<Database>();
    instrumentDatabase((db, sql) => {
      open.add(db);
      // Every command reads or writes the `jobs` table after opening; the
      // open itself touches only sqlite_master and jobs_metadata.
      if (/\bjobs\b(?!_)/.test(sql)) throw new Error("injected statement failure");
    });
    const closeDescriptor = Object.getOwnPropertyDescriptor(Database.prototype, "close")!;
    const close = closeDescriptor.value as (this: Database, ...rest: unknown[]) => unknown;
    Object.defineProperty(Database.prototype, "close", {
      ...closeDescriptor,
      value: function (this: Database, ...rest: unknown[]) {
        open.delete(this);
        return close.call(this, ...rest);
      },
    });
    restores.push(() => Object.defineProperty(Database.prototype, "close", closeDescriptor));

    const ctx = contextFor(root);
    for (const args of [
      ["stats"],
      ["scaffold", "1"],
      ["show", "1"],
      ["open", "1"],
      ["decide", "1", "applied"],
      ["search", "navigator"],
      ["gc"],
    ]) {
      let failure: unknown;
      try {
        await command.run(args, ctx);
      } catch (error) {
        failure = error;
      }
      expect({ args, failure: (failure as Error | undefined)?.message }).toEqual({
        args,
        failure: "injected statement failure",
      });
      expect({ args, open: open.size }).toEqual({ args, open: 0 });
    }
  });
});
