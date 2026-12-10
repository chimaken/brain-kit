import { Database, constants } from "bun:sqlite";
import { statSync } from "node:fs";

const SCHEMA_VERSION = 3;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jobs_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,

  title TEXT NOT NULL,
  title_normalized TEXT NOT NULL,
  company TEXT NOT NULL,
  company_normalized TEXT NOT NULL,
  description TEXT,
  description_text TEXT,
  url TEXT,
  source_url TEXT,

  location TEXT,
  remote_type TEXT,
  job_type TEXT,
  category TEXT,
  tags TEXT,

  salary_min INTEGER,
  salary_max INTEGER,
  salary_raw TEXT,
  salary_currency TEXT,

  published_at TEXT,
  expires_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  scraped_at TEXT NOT NULL,

  relevance_score REAL DEFAULT 0,
  score_breakdown TEXT,
  scored_at TEXT,
  review_status TEXT DEFAULT 'pending',
  reviewed_at TEXT,
  review_notes TEXT,

  is_duplicate INTEGER DEFAULT 0,
  duplicate_of INTEGER REFERENCES jobs(id),

  UNIQUE(source, source_id)
);

CREATE INDEX IF NOT EXISTS idx_jobs_fingerprint ON jobs(fingerprint);
CREATE INDEX IF NOT EXISTS idx_jobs_review_status ON jobs(review_status);
CREATE INDEX IF NOT EXISTS idx_jobs_relevance_score ON jobs(relevance_score DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_last_seen_at ON jobs(last_seen_at);
CREATE INDEX IF NOT EXISTS idx_jobs_source ON jobs(source);
CREATE INDEX IF NOT EXISTS idx_jobs_duplicate_of ON jobs(duplicate_of);

CREATE VIRTUAL TABLE IF NOT EXISTS jobs_fts USING fts5(
  title, company, description_text, tags,
  content=jobs,
  content_rowid=id,
  tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS scrape_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  jobs_found INTEGER DEFAULT 0,
  jobs_new INTEGER DEFAULT 0,
  jobs_updated INTEGER DEFAULT 0,
  error TEXT,
  cursor TEXT
);

CREATE INDEX IF NOT EXISTS idx_scrape_runs_source ON scrape_runs(source);
`;

/**
 * Open (creating if needed) the jobs database at `path`. The path is supplied
 * by the caller — the CLI resolves it from module config (`dbPath`, default
 * `<root>/jobs.db`); tests pass `:memory:`.
 *
 * `readonly: true` opens an existing database for reading only: no journal-mode
 * pragma and no schema work, so it works on a read-only file or mount. The read
 * paths use no column a migration added, so an older schema reads as it is.
 */
export function openDatabase(
  path: string,
  options: { create?: boolean; readonly?: boolean } = {},
): Database {
  if (options.readonly) return openReadOnly(path);
  const db = new Database(path, { readwrite: true, create: options.create ?? true });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");

  // Check schema version and migrate if needed
  initSchema(db);
  return db;
}

/**
 * A WAL database needs its `-shm` index; where that file cannot be created (a
 * read-only directory or mount) SQLite refuses even a read. When no `-wal`
 * holds content beyond the main file, the main file is the whole database and
 * is read as immutable. With `-wal` content the error stands: the main file
 * alone would silently return older rows. An immutable read takes no lock, so
 * a writer elsewhere changing the file mid-read can fail or skew that one
 * read; it can never change the file.
 */
function openReadOnly(path: string): Database {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (error) {
    db.close();
    const code = (error as { code?: unknown }).code;
    if (code !== "SQLITE_READONLY_DIRECTORY" && code !== "SQLITE_CANTOPEN") throw error;
    if ((statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) throw error;
  }
  const uri = `file:${path.replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}?immutable=1`;
  return new Database(uri, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
}

function schemaVersion(db: Database): number | null {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs_metadata'")
    .get();
  if (!table) return null;
  const row = db.query("SELECT value FROM jobs_metadata WHERE key = 'schema_version'").get() as {
    value: string;
  } | null;
  return row ? Number(row.value) : null;
}

/**
 * An up-to-date database is only read, so opening it takes no write lock
 * (#4809). Creation and migration run in one immediate transaction: a second
 * process migrating at the same time waits for it, then re-reads the version
 * and finds nothing left to do.
 */
function initSchema(db: Database): void {
  const current = schemaVersion(db);
  if (current !== null && current >= SCHEMA_VERSION) return;
  db.transaction(() => migrate(db)).immediate();
}

function migrate(db: Database): void {
  db.exec(SCHEMA_SQL);

  const version = schemaVersion(db);

  if (version === null) {
    db.query("INSERT INTO jobs_metadata (key, value) VALUES ('schema_version', ?)").run(
      String(SCHEMA_VERSION),
    );
  } else {
    // v2: scored_at column — NULL means "not yet scored". Replaces the old
    // relevance_score = 0 sentinel, which re-scored legitimately zero-scored
    // jobs on every run.
    if (version < 2) {
      const columns = db.query("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === "scored_at")) {
        db.exec("ALTER TABLE jobs ADD COLUMN scored_at TEXT");
      }
      // Backfill: any job with a score breakdown has been scored before.
      db.exec("UPDATE jobs SET scored_at = scraped_at WHERE score_breakdown IS NOT NULL");
      db.query("UPDATE jobs_metadata SET value = ? WHERE key = 'schema_version'").run("2");
    }

    // v3: without statistics the planner preferred the boolean
    // `is_duplicate` index over `fingerprint`, so every dedup group read
    // every non-duplicate row (#4810). That index and three no statement
    // uses are dropped here, once; `SCHEMA_SQL` no longer names them, so an
    // ordinary open of an up-to-date database performs no write (#4809).
    // `SCHEMA_SQL` above has already created `idx_jobs_duplicate_of`.
    if (version < 3) {
      db.exec("DROP INDEX IF EXISTS idx_jobs_is_duplicate");
      db.exec("DROP INDEX IF EXISTS idx_jobs_company_normalized");
      db.exec("DROP INDEX IF EXISTS idx_jobs_title_normalized");
      db.exec("DROP INDEX IF EXISTS idx_jobs_published_at");
      db.query("UPDATE jobs_metadata SET value = ? WHERE key = 'schema_version'").run("3");
    }
  }
}

export function getLastCursor(db: Database, source: string): string | null {
  const row = db
    .query(
      "SELECT cursor FROM scrape_runs WHERE source = ? AND status = 'completed' ORDER BY started_at DESC LIMIT 1",
    )
    .get(source) as { cursor: string } | null;
  return row?.cursor ?? null;
}

export function logScrapeRun(
  db: Database,
  source: string,
  status: "running" | "completed" | "failed",
  stats?: {
    jobs_found?: number;
    jobs_new?: number;
    jobs_updated?: number;
    error?: string;
    cursor?: string;
  },
): number {
  if (status === "running") {
    const result = db
      .query("INSERT INTO scrape_runs (source, started_at, status) VALUES (?, ?, ?)")
      .run(source, new Date().toISOString(), status);
    return Number(result.lastInsertRowid);
  }

  // Update existing run
  const lastRun = db
    .query(
      "SELECT id FROM scrape_runs WHERE source = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
    )
    .get(source) as { id: number } | null;

  if (lastRun) {
    db.query(
      `UPDATE scrape_runs SET status = ?, finished_at = ?, jobs_found = ?, jobs_new = ?, jobs_updated = ?, error = ?, cursor = ? WHERE id = ?`,
    ).run(
      status,
      new Date().toISOString(),
      stats?.jobs_found ?? 0,
      stats?.jobs_new ?? 0,
      stats?.jobs_updated ?? 0,
      stats?.error ?? null,
      stats?.cursor ?? null,
      lastRun.id,
    );
    return lastRun.id;
  }
  return -1;
}
