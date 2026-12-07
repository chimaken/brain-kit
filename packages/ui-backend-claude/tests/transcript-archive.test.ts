import { sessionPromptContext } from "@schlessera/brain-ui-sdk/server";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { open } from "node:fs/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  archiveIdleSessions,
  listArchivedSessions,
  restoreArchivedSession,
  transcriptPaths,
  type ArchiveOptions,
} from "../src/transcript-archive.js";
import { createHistory } from "../src/history.js";
import { prepareClaudeWorkerState } from "../src/worker-spawn.js";
import { createStateLedger } from "@schlessera/brain-host-runtime/internal";

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const DAY = 86400000;
let root: string,
  brain: string,
  live: string,
  archive: string,
  now: number,
  options: ArchiveOptions;
let metadata: SDKSessionInfo[], calls: number, errors: unknown[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claude-archive-"));
  brain = join(root, "brain");
  mkdirSync(brain);
  now = Date.parse("2026-07-12T12:00:00Z");
  metadata = [];
  calls = 0;
  errors = [];
  options = {
    brainPath: brain,
    env: { CLAUDE_CONFIG_DIR: join(root, "config") },
    now: () => now,
    listSessionsFn: async () => {
      calls++;
      return metadata;
    },
    log: (_message, error) => errors.push(error),
  };
  ({ live, archive } = transcriptPaths(brain, options.env));
  mkdirSync(live, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function session(id = ID, age = 31) {
  const time = now - age * DAY;
  metadata.push({
    sessionId: id,
    customTitle: "Return to Ithaca",
    summary: "Odysseus",
    firstPrompt: "Plan the voyage",
    createdAt: time - DAY,
    lastModified: time,
    fileSize: 1,
  });
  mkdirSync(join(live, id, "subagents"), { recursive: true });
  writeFileSync(join(live, `${id}.jsonl`), Buffer.from("Odysseus\n\u0000\u00ff"));
  writeFileSync(join(live, id, "subagents", "agent.jsonl"), "Athena\n");
  writeFileSync(join(live, id, "notes.bin"), new Uint8Array([0, 255, 17]));
  for (const name of [
    `${id}.jsonl`,
    `${id}/subagents/agent.jsonl`,
    `${id}/notes.bin`,
    `${id}/subagents`,
    id,
  ])
    utimesSync(join(live, name), new Date(time), new Date(time));
}
function savedIndex() {
  return JSON.parse(readFileSync(join(archive, "index.json"), "utf8"));
}
test("idle sessions move to gzip with SDK metadata and round-trip byte-identically", async () => {
  session();
  const before = readFileSync(join(live, `${ID}.jsonl`));
  await archiveIdleSessions(options);
  expect(errors).toEqual([]);
  expect(existsSync(join(live, `${ID}.jsonl`))).toBe(false);
  expect(existsSync(join(live, ID))).toBe(false);
  expect(Bun.gunzipSync(readFileSync(join(archive, ID, `${ID}.jsonl.gz`)))).toEqual(
    new Uint8Array(before),
  );
  expect(savedIndex()).toEqual([
    { id: ID, title: "Return to Ithaca", createdAt: now - 32 * DAY, lastActiveAt: now - 31 * DAY },
  ]);
  restoreArchivedSession(ID, options);
  expect(readFileSync(join(live, `${ID}.jsonl`))).toEqual(before);
  expect(readFileSync(join(live, ID, "notes.bin"))).toEqual(Buffer.from([0, 255, 17]));
  expect(readFileSync(join(live, ID, "subagents/agent.jsonl"), "utf8")).toBe("Athena\n");
  expect(statSync(join(live, `${ID}.jsonl`)).mtimeMs).toBe(now - 31 * DAY);
  expect(savedIndex()).toEqual([]);
  expect(existsSync(join(archive, ID))).toBe(false);
  now += DAY;
  await archiveIdleSessions(options);
  expect(existsSync(join(live, `${ID}.jsonl`))).toBe(false);
});
test("history restoration retains listed activity and a real append advances it", async () => {
  session();
  const activity = now - 31 * DAY;
  const transcript = join(live, `${ID}.jsonl`);
  // The SDK reads lastModified from the live transcript's stat. Keep that
  // boundary real rather than returning the fixture's stale metadata.
  const history = createHistory({
    brainPath: brain,
    env: options.env,
    listSessionsFn: async () =>
      existsSync(transcript)
        ? [{ ...metadata[0]!, lastModified: statSync(transcript).mtimeMs }]
        : [],
    getSessionMessagesFn: async () => {
      expect(readFileSync(transcript)).toEqual(Buffer.from("Odysseus\n\u0000\u00ff"));
      return [];
    },
  });
  expect((await history.listSessions())[0]!.lastActiveAt).toBe(activity);
  await archiveIdleSessions(options);
  now += DAY;
  expect((await history.listSessions())[0]!.lastActiveAt).toBe(activity);
  const restoreClock = spyOn(Date, "now").mockReturnValue(now);
  try {
    await history.getHistory(ID);
    expect((await history.listSessions())[0]!.lastActiveAt, "RESTORE_RETAINS_ACTIVITY_TIME").toBe(
      activity,
    );
  } finally {
    restoreClock.mockRestore();
  }
  // Model the resumed CLI's own append; the filesystem supplies its new mtime.
  fs.appendFileSync(transcript, "\nReturn to Ithaca\n");
  const appendedAt = statSync(transcript).mtimeMs;
  expect(appendedAt).toBeGreaterThan(activity);
  expect((await history.listSessions())[0]!.lastActiveAt).toBe(appendedAt);
});
test("a history-only restore is archived by the next daily sweep without a new inactivity period", async () => {
  session();
  await archiveIdleSessions(options);
  const history = createHistory({
    brainPath: brain,
    env: options.env,
    getSessionMessagesFn: async () => [],
  });
  await history.getHistory(ID);
  now += DAY;
  await archiveIdleSessions(options);
  expect(errors).toEqual([]);
  expect(existsSync(join(live, `${ID}.jsonl`)), "RESTORE_DOES_NOT_RESET_IDLE_THRESHOLD").toBe(
    false,
  );
  expect(existsSync(join(live, ID))).toBe(false);
  expect(listArchivedSessions(options)[0]!.lastActiveAt).toBe(now - 32 * DAY);
});
test("newest nested mtime protects a session; exactly 30 days is not idle enough", async () => {
  session();
  session(OTHER, 30);
  utimesSync(join(live, ID, "subagents/agent.jsonl"), new Date(now), new Date(now));
  await archiveIdleSessions(options);
  expect(listArchivedSessions(options)).toEqual([]);
  expect(existsSync(join(live, `${ID}.jsonl`))).toBe(true);
  expect(existsSync(join(live, `${OTHER}.jsonl`))).toBe(true);
});
test("running sessions are checked after asynchronous SDK metadata arrives", async () => {
  session();
  const active = new Set<string>();
  options.activeSessionIds = () => active;
  options.listSessionsFn = async () => {
    active.add(ID);
    return metadata;
  };
  await archiveIdleSessions(options);
  expect(listArchivedSessions(options)).toEqual([]);
  expect(existsSync(join(live, `${ID}.jsonl`))).toBe(true);
});
test("once-per-day marker survives a new caller and concurrent sweeps", async () => {
  session();
  await Promise.all([archiveIdleSessions(options), archiveIdleSessions({ ...options })]);
  expect(calls).toBe(1);
  now += DAY - 1;
  await archiveIdleSessions({ ...options });
  expect(calls).toBe(1);
  now++;
  await archiveIdleSessions({ ...options });
  expect(calls).toBe(2);
});
// #2416: every turn's cleanup reaches the daily marker, and on a loaded host
// its directory fsync took 327 ms on the hosted server's event loop. With each
// fsync delayed, a 1 ms timer keeps firing, the synchronous fsync never runs,
// and the marker's file and directory are still synced.
test("the daily scan marker waits on fsync off the event loop and stays durable", async () => {
  rmSync(join(root, "config", "transcript-archive"), { recursive: true, force: true });
  const probe = await open(tmpdir(), "r"),
    handle = Object.getPrototypeOf(probe) as { sync(): Promise<void> };
  await probe.close();
  const sync = handle.sync;
  let syncs = 0,
    ticks = 0;
  const delayed = spyOn(handle, "sync").mockImplementation(async function (this: unknown) {
    syncs++;
    await Bun.sleep(20);
    return sync.call(this);
  });
  const blocking = spyOn(fs, "fsyncSync");
  const timer = setInterval(() => {
    ticks++;
  }, 1);
  try {
    await archiveIdleSessions(options);
  } finally {
    clearInterval(timer);
    delayed.mockRestore();
  }
  try {
    expect(errors).toEqual([]);
    expect(blocking.mock.calls.length, "ARCHIVE_MARKER_NEVER_SYNC_FSYNC").toBe(0);
    expect(ticks, "ARCHIVE_MARKER_LEAVES_EVENT_LOOP_FREE").toBeGreaterThan(0);
    // Two new directories' parents, the marker and the marker's directory.
    expect(syncs, "ARCHIVE_MARKER_STAYS_DURABLE").toBe(4);
    expect(readFileSync(join(archive, "last-scan"), "utf8")).toBe(String(now));
    expect(calls).toBe(1);
  } finally {
    blocking.mockRestore();
  }
});
test("concurrent sweeps in one process scan once while the marker is still being written", async () => {
  session();
  mkdirSync(archive, { recursive: true });
  await Promise.all([archiveIdleSessions(options), archiveIdleSessions({ ...options })]);
  expect(errors).toEqual([]);
  expect(calls, "CONCURRENT_SWEEPS_SCAN_ONCE").toBe(1);
  expect(listArchivedSessions(options).map((s) => s.id)).toEqual([ID]);
});
for (const phase of ["archive", "index"] as const)
  test(`interruption after ${phase} recovers without losing the session`, async () => {
    session();
    const bytes = readFileSync(join(live, `${ID}.jsonl`));
    await archiveIdleSessions({
      ...options,
      checkpoint: (at) => {
        if (at === phase) throw new Error("interrupted");
      },
    });
    expect(errors).toHaveLength(1);
    expect(listArchivedSessions(options).map((s) => s.id)).toEqual([ID]);
    expect(readFileSync(join(live, `${ID}.jsonl`))).toEqual(bytes);
    // Also model a crash during source deletion: only a subset remains.
    rmSync(join(live, ID, "notes.bin"));
    now += DAY;
    await archiveIdleSessions(options);
    expect(existsSync(join(live, `${ID}.jsonl`))).toBe(false);
    restoreArchivedSession(ID, options);
    expect(readFileSync(join(live, `${ID}.jsonl`))).toEqual(bytes);
    expect(readFileSync(join(live, ID, "notes.bin"))).toEqual(Buffer.from([0, 255, 17]));
  });
test("interrupted restore is completed on the next sweep, never deleted as an old source", async () => {
  session();
  await archiveIdleSessions(options);
  expect(() =>
    restoreArchivedSession(ID, {
      ...options,
      checkpoint: () => {
        throw new Error("interrupted restore");
      },
    }),
  ).toThrow("interrupted restore");
  expect(existsSync(join(archive, ID, "restoring"))).toBe(true);
  now += DAY;
  await archiveIdleSessions(options);
  expect(errors).toEqual([]);
  expect(existsSync(join(archive, ID, "restoring"))).toBe(false);
  restoreArchivedSession(ID, options);
  expect(savedIndex()).toEqual([]);
  expect(readFileSync(join(live, ID, "subagents/agent.jsonl"), "utf8")).toBe("Athena\n");
});
test("recovery never deletes changed source bytes or a running session", async () => {
  session();
  await archiveIdleSessions({
    ...options,
    checkpoint: () => {
      throw new Error("interrupted");
    },
  });
  const original = readFileSync(join(archive, ID, `${ID}.jsonl.gz`));
  options.activeSessionIds = () => new Set([ID]);
  now += DAY;
  await archiveIdleSessions(options);
  expect(existsSync(join(live, `${ID}.jsonl`))).toBe(true);
  writeFileSync(join(live, `${ID}.jsonl`), "new live version");
  // The changed live copy wins; the archived copy is set aside, never deleted,
  // and archival keeps running for every other session.
  session(OTHER);
  options.activeSessionIds = () => new Set();
  now += DAY;
  await archiveIdleSessions(options);
  expect(readFileSync(join(live, `${ID}.jsonl`), "utf8")).toBe("new live version");
  const aside = readdirSync(archive).find((name) => name.startsWith(`.conflict-${ID}-`))!;
  expect(readFileSync(join(archive, aside, `${ID}.jsonl.gz`))).toEqual(original);
  expect(existsSync(join(archive, ID))).toBe(false);
  expect(existsSync(join(archive, OTHER))).toBe(true);
  expect(listArchivedSessions(options).map((s) => s.id)).toEqual([OTHER]);
});
test("a resume or history read of a conflicting session keeps the live copy and never blocks", async () => {
  session();
  await archiveIdleSessions(options);
  const original = readFileSync(join(archive, ID, `${ID}.jsonl.gz`));
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, `${ID}.jsonl`), "written after archiving");
  expect(() => restoreArchivedSession(ID, options)).not.toThrow();
  expect(readFileSync(join(live, `${ID}.jsonl`), "utf8")).toBe("written after archiving");
  const aside = readdirSync(archive).find((name) => name.startsWith(`.conflict-${ID}-`))!;
  expect(readFileSync(join(archive, aside, `${ID}.jsonl.gz`))).toEqual(original);
  expect(listArchivedSessions(options)).toEqual([]);
});
test("one unreadable archive entry neither hides the conversation list nor the other archived sessions", async () => {
  session();
  session(OTHER);
  await archiveIdleSessions(options);
  writeFileSync(join(archive, OTHER, "manifest.json"), "{ not json");
  expect(
    listArchivedSessions(options)
      .map((s) => s.id)
      .sort(),
  ).toEqual([ID, OTHER].sort());
  writeFileSync(join(archive, "index.json"), "{ not json");
  const history = createHistory({
    brainPath: brain,
    env: options.env,
    listSessionsFn: async () => [],
  });
  expect(await history.listSessions()).toEqual([]);
});
test("archive refuses aliases without deleting sources and logs failure", async () => {
  session();
  rmSync(join(live, ID, "notes.bin"));
  symlinkSync(join(live, `${ID}.jsonl`), join(live, ID, "notes.bin"));
  await archiveIdleSessions(options);
  expect(errors).toHaveLength(1);
  expect(existsSync(join(live, `${ID}.jsonl`))).toBe(true);
  expect(readdirSync(archive)).toEqual(["last-scan"]);
});
test("archived sessions stay listed through SDK failure, deduplicate, and restore before history reads", async () => {
  session();
  await archiveIdleSessions(options);
  const history = createHistory({
    brainPath: brain,
    env: options.env,
    listSessionsFn: async () => {
      throw new Error("no live sessions");
    },
    getSessionMessagesFn: async (id) => {
      expect(readFileSync(join(live, id, "subagents/agent.jsonl"), "utf8")).toBe("Athena\n");
      return [
        {
          type: "user",
          uuid: ID,
          session_id: id,
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { content: "Return to Ithaca" },
        },
      ];
    },
  });
  expect((await history.listSessions()).map((s) => s.id)).toEqual([ID]);
  const duplicate = createHistory({
    brainPath: brain,
    env: options.env,
    listSessionsFn: async () => metadata,
  });
  expect(await duplicate.listSessions()).toHaveLength(1);
  expect(await history.getHistory(ID)).toEqual([
    { role: "user", content: "Return to Ithaca", toolCalls: [] },
  ]);
  expect(savedIndex()).toEqual([]);
});
test("a busy refusal leaves an archived session archived: admission comes before restoration (#1625)", async () => {
  session();
  await archiveIdleSessions(options);
  const limits = { allowanceBytes: 64 * 1024 * 1024, budgetBytes: 64 * 1024 * 1024 };
  const ledger = createStateLedger();
  const running = ledger.reserve(limits);
  const index = savedIndex();
  try {
    expect(() =>
      prepareClaudeWorkerState(brain, options.env!, ["--resume", ID], { limits, ledger }),
    ).toThrow("Retry when a running conversation finishes");
    expect(existsSync(join(archive, ID)), "still archived").toBe(true);
    expect(existsSync(join(live, `${ID}.jsonl`)), "not restored").toBe(false);
    expect(savedIndex()).toEqual(index);
    expect(ledger.live).toBe(1);
  } finally {
    running.release();
  }
});
test("worker resume restores archived bytes before copying its session", async () => {
  session();
  const bytes = readFileSync(join(live, `${ID}.jsonl`));
  await archiveIdleSessions(options);
  const snapshot = prepareClaudeWorkerState(brain, options.env!, ["--resume", ID], {
    limits: { allowanceBytes: 64 * 1024 * 1024, budgetBytes: 64 * 1024 * 1024 },
    ledger: createStateLedger(),
  });
  const tmpfs = mkdtempSync(join(root, "tmpfs-"));
  try {
    snapshot.populate(tmpfs);
    const project = brain.replace(/[^a-zA-Z0-9]/g, "-");
    expect(readFileSync(join(tmpfs, "projects", project, `${ID}.jsonl`))).toEqual(bytes);
    expect(savedIndex()).toEqual([]);
    expect(existsSync(join(archive, ID))).toBe(false);
  } finally {
    snapshot.release();
  }
});

test("new archive manifests clean first-prompt titles and old manifests clean only on listing", async () => {
  session();
  const wire = sessionPromptContext(join(root, "host"), brain, ID).prepare("Continue", {
    sandbox: "Use the voyage scratch area.",
  }).text;
  metadata[0] = { ...metadata[0]!, customTitle: undefined, summary: "", firstPrompt: wire };
  await archiveIdleSessions(options);
  expect(savedIndex()[0].title).toBe("Continue");
  const path = join(archive, ID, "manifest.json");
  const old = JSON.parse(readFileSync(path, "utf8"));
  expect(old.session.title).toBe("Continue");
  old.session.title = wire;
  const bytes = JSON.stringify(old);
  writeFileSync(path, bytes);
  expect(listArchivedSessions(options)[0]!.title).toBe("Continue");
  expect(readFileSync(path, "utf8")).toBe(bytes);
  // Index-only recovery entries also receive display cleanup.
  rmSync(path);
  writeFileSync(join(archive, "index.json"), JSON.stringify([old.session]));
  expect(listArchivedSessions(options)[0]!.title).toBe("Continue");
});

const ids = (count: number) =>
  Array.from(
    { length: count },
    (_, n) => `${(0x30000000 + n).toString(16)}-3333-4333-8333-333333333333`,
  );
/** Counts manifest opens per session, gunzips and renames onto index.json during one sweep. */
async function countedSweep() {
  const openSpy = spyOn(fs, "openSync"),
    gunzip = spyOn(Bun, "gunzipSync");
  const renameSpy = spyOn(fsPromises, "rename"),
    renameSyncSpy = spyOn(fs, "renameSync");
  try {
    await archiveIdleSessions(options);
    const manifestOpens = new Map<string, number>();
    for (const [path] of openSpy.mock.calls) {
      const match = /\/([^/]+)\/manifest\.json$/.exec(String(path));
      if (match && String(path).startsWith(archive))
        manifestOpens.set(match[1]!, (manifestOpens.get(match[1]!) ?? 0) + 1);
    }
    const indexPath = join(archive, "index.json");
    const indexRenames = [...renameSpy.mock.calls, ...renameSyncSpy.mock.calls].filter(
      ([, target]) => target === indexPath,
    ).length;
    return { manifestOpens, gunzips: gunzip.mock.calls.length, indexRenames };
  } finally {
    openSpy.mockRestore();
    gunzip.mockRestore();
    renameSpy.mockRestore();
    renameSyncSpy.mockRestore();
  }
}
test("a sweep over completed archives reads each manifest once, decompresses nothing and leaves a current index alone (#4860)", async () => {
  const sessions = ids(20);
  for (const id of sessions) session(id);
  await archiveIdleSessions(options);
  expect(errors).toEqual([]);
  expect(readdirSync(archive).filter((name) => sessions.includes(name))).toHaveLength(20);
  now += DAY;
  const counted = await countedSweep();
  expect(errors).toEqual([]);
  expect(
    Math.max(...sessions.map((id) => counted.manifestOpens.get(id) ?? 0)),
    "MANIFEST_OPENS_AT_MOST_TWICE",
  ).toBeLessThanOrEqual(2);
  expect(counted.gunzips, "COMPLETED_ARCHIVES_NOT_DECOMPRESSED").toBe(0);
  expect(counted.indexRenames, "CURRENT_INDEX_NOT_REWRITTEN").toBe(0);
});
test("a lost index is rewritten exactly once by the next sweep and lists every archive (#4860)", async () => {
  const sessions = ids(20);
  for (const id of sessions) session(id);
  await archiveIdleSessions(options);
  rmSync(join(archive, "index.json"));
  now += DAY;
  const counted = await countedSweep();
  expect(errors).toEqual([]);
  expect(counted.indexRenames, "LOST_INDEX_WRITTEN_ONCE").toBe(1);
  expect(
    savedIndex()
      .map((entry: { id: string }) => entry.id)
      .sort(),
  ).toEqual([...sessions].sort());
});
test("a damaged completed archive does not stop the sweep from archiving another idle session (#4860)", async () => {
  session();
  await archiveIdleSessions(options);
  writeFileSync(
    join(archive, ID, ID, "notes.bin.gz"),
    Bun.gzipSync(new TextEncoder().encode("tampered")),
  );
  session(OTHER);
  now += DAY;
  await archiveIdleSessions(options);
  expect(existsSync(join(archive, OTHER)), "DAMAGED_COMPLETED_ARCHIVE_DOES_NOT_STOP_SWEEP").toBe(
    true,
  );
  expect(existsSync(join(live, `${OTHER}.jsonl`))).toBe(false);
  expect(errors).toEqual([]);
});
test("an interrupted archive with a damaged copy keeps its live files and the sweep goes on (#4860)", async () => {
  session();
  await archiveIdleSessions({
    ...options,
    checkpoint: (at) => {
      if (at === "index") throw new Error("interrupted");
    },
  });
  expect(errors).toHaveLength(1);
  errors.length = 0;
  const liveBytes = [`${ID}.jsonl`, `${ID}/subagents/agent.jsonl`, `${ID}/notes.bin`].map((name) =>
    readFileSync(join(live, name)),
  );
  writeFileSync(
    join(archive, ID, ID, "notes.bin.gz"),
    Bun.gzipSync(new TextEncoder().encode("tampered")),
  );
  session(OTHER);
  now += DAY;
  await archiveIdleSessions(options);
  const names = [`${ID}.jsonl`, `${ID}/subagents/agent.jsonl`, `${ID}/notes.bin`];
  expect(
    names.filter((name) => existsSync(join(live, name))),
    "DAMAGED_COPY_KEEPS_LIVE_FILES",
  ).toEqual(names);
  expect(names.map((name) => readFileSync(join(live, name)))).toEqual(liveBytes);
  expect(errors.map((error) => String(error))).toEqual([
    "Error: Transcript archive checksum mismatch",
  ]);
  expect(existsSync(join(archive, OTHER)), "DAMAGED_INTERRUPTED_ARCHIVE_DOES_NOT_STOP_SWEEP").toBe(
    true,
  );
  expect(existsSync(join(live, `${OTHER}.jsonl`))).toBe(false);
});
