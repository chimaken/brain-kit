import { watchdogMs } from "../../../scripts/test-deadlines";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { expect, test } from "bun:test";
import {
  writeFileSync,
  truncateSync,
  chmodSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchAgentWorker, prepareWorkerSandbox } from "@schlessera/brain-host-runtime/internal";
import { createWorkerFreezer } from "../../host-runtime/src/server/worker-freezer.js";
import { createUiDb } from "../src/db/client.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createTurnScope, SCOPE_DISCONNECTED_MS } from "../src/brain/turn-scope.js";
import { scopeFixture } from "./helpers/scope-fixture.js";
import { registeredInterval } from "./helpers/registered-interval.js";
import { vanishedProcess } from "./helpers/vanished-process.js";
async function wait(check: () => boolean, timeout = 5000) {
  const end = Date.now() + watchdogMs(timeout);
  while (!check()) {
    if (Date.now() > end) throw Error("Scope fixture timed out");
    await Bun.sleep(10);
  }
}
/** Process names below `pid`, read from the host's /proc, which sees into the worker's PID namespace. */
function descendantNames(pid: number): string[] {
  const parents = new Map<number, number[]>(),
    names = new Map<number, string>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    const close = stat.lastIndexOf(")"),
      ppid = Number(stat.slice(close + 2).split(" ")[1]);
    names.set(Number(entry), stat.slice(stat.indexOf("(") + 1, close));
    parents.set(ppid, [...(parents.get(ppid) ?? []), Number(entry)]);
  }
  const found: string[] = [],
    queue = [...(parents.get(pid) ?? [])];
  while (queue.length) {
    const next = queue.shift()!;
    found.push(names.get(next) ?? "");
    queue.push(...(parents.get(next) ?? []));
  }
  return found;
}
/**
 * Wait until a single sleep process is really running. Its
 * sandbox's PID 1 forks the shell after launch, and a freeze before then
 * cannot confirm a stopped tree: on a loaded runner the first observation
 * outran the fork and failed "did not confirm its frozen state". The wait is
 * a hang catch-all, not a timing claim.
 */
async function sleeping(child: { pid: number }) {
  await wait(() => descendantNames(child.pid).includes("sleep"), 60_000);
}

test("real process tree freezes, resumes once per dimension, then stops with event-bound replay and independent grants", async () => {
  const f = scopeFixture({ max_tool_calls: 2, max_bytes_written: 8 });
  let child: ReturnType<typeof f.worker> | undefined;
  const checkpoint = f.native.manager.checkpoint;
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let observations = 0;
  try {
    await f.begin();
    f.journal.onObservation((turnId) => {
      if (turnId === "voyage") observations++;
    });
    // Hold the cap's actual capture so native freeze time cannot masquerade as completion.
    f.native.manager.checkpoint = async (...args) => {
      entered.resolve();
      await release.promise;
      return checkpoint(...args);
    };
    // Prime the witness, then gate native writes until the cap freezes the tree.
    // Startup latency must not exhaust the independent eight-byte scope cap.
    child = f.worker([
      "/usr/bin/python3",
      "-I",
      "-S",
      "-c",
      `import os,pathlib,time
# Fork once before readiness; both live tasks remain in the managed tree.
if os.fork():
    os.wait()
    raise SystemExit(0)
fd=os.open("heartbeat",os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o666)
os.write(fd,b"x")
while not pathlib.Path("heartbeat-start").exists(): time.sleep(0.02)
while True:
    os.write(fd,b"x")
    time.sleep(0.02)`,
    ]);
    await wait(() => Bun.file(join(f.brain, "heartbeat")).size > 0);
    f.scope.toolCall("voyage", "loom-1");
    f.scope.toolCall("voyage", "loom-1");
    f.scope.toolCall("voyage", "loom-2");
    // An unfrozen descendant can now write throughout the original 100 ms window.
    writeFileSync(join(f.brain, "heartbeat-start"), "");
    await entered.promise;
    expect(f.journal.isHeld(), "SCOPE_CAP_OBSERVATION_HELD").toBe(true);
    expect(observations, "SCOPE_CAP_OBSERVATION_NOT_COMPLETED_WHILE_HELD").toBe(0);
    expect(
      (await f.scope.decide(f.message("continue", "held-observation"), true)).state,
      "SCOPE_CONTINUE_REFUSED_WHILE_OBSERVATION_HELD",
    ).toBe("refused");
    const before = Bun.file(join(f.brain, "heartbeat")).size;
    await Bun.sleep(100);
    expect(
      Bun.file(join(f.brain, "heartbeat")).size,
      "SCOPE_RUNTIME_PAUSE_STOPS_RUNNING_DESCENDANT",
    ).toBe(before);
    expect(f.receipt()).toMatchObject({
      state: "paused",
      dimension: "tool_calls",
      cap: 2,
      count: 2,
      newCap: 4,
      frozen: true,
      overshoot: 0,
    });
    release.resolve();
    // Drain actual capture/commit and scope completion, including its checking guard.
    await f.journal.idle();
    expect(observations, "SCOPE_CAP_OBSERVATION_COMPLETED").toBe(1);
    expect(f.journal.isHeld(), "SCOPE_CAP_OBSERVATION_RELEASED").toBe(false);
    const msg = f.message("continue");
    expect((await f.scope.decide({ ...msg, sessionId: "ogygia" }, true)).state).toBe("refused");
    expect((await f.scope.decide({ ...msg, turnId: "other-turn" }, true)).state).toBe("refused");
    expect((await f.scope.decide(msg, false)).state).toBe("refused");
    expect(
      (await f.scope.decide(msg, true)).state,
      "SCOPE_CONTINUE_ACCEPTED_AFTER_OBSERVATION_COMPLETES",
    ).toBe("accepted");
    expect((await f.scope.decide(msg, true)).state).toBe("accepted");
    expect((await f.scope.decide({ ...msg, submissionId: "penelope" }, true)).state).toBe(
      "answered_elsewhere",
    );
    await wait(() => Bun.file(join(f.brain, "heartbeat")).size > before);
    f.scope.toolCall("voyage", "loom-3");
    f.scope.toolCall("voyage", "loom-4");
    expect(f.receipt()).toMatchObject({ state: "paused", cap: 4 });
    expect(f.receipt().newCap).toBeUndefined();
    expect(
      (await f.scope.decide(f.message("continue", "second-grant"), true)).state,
      "SCOPE_SECOND_HIT_STOP_ONLY",
    ).toBe("refused");
    expect((await f.scope.decide(f.message("stop", "stop-here"), true)).state).toBe("accepted");
    await child.exited;
    await f.journal.finish("voyage");
    f.scope.finish("voyage");
    expect(f.stopped).toContain("You stopped");
    expect(f.journal.summary("voyage").state).toBe("complete");
    expect(
      f.db.query("SELECT count(*) AS n FROM governance_events WHERE kind='scope_cap'").get(),
    ).toEqual({ n: 2 });
  } finally {
    release.resolve();
    f.native.manager.checkpoint = checkpoint;
    child?.kill("SIGKILL");
    if (child) await child.exited;
    await f.close();
  }
});

test("shared snapshots count ignored scratch, workspace bytes and repeated observed bytes, with independent finite grant", async () => {
  const f = scopeFixture({ max_bytes_written: 8, max_files_changed: 3 });
  let child: ReturnType<typeof f.worker> | undefined;
  try {
    await f.begin();
    child = f.worker(["/bin/sleep", "3600"]);
    await sleeping(child);
    writeFileSync(join(f.brain, ".brain/scratch/loom"), "12345678");
    await f.journal.observe();
    expect(f.receipt()).toMatchObject({ dimension: "turn_bytes", count: 8, cap: 8, newCap: 16 });
    expect((await f.scope.decide(f.message("continue"), true)).state).toBe("accepted");
    // The workspace file adds bytes but no changed path (#3793).
    writeFileSync(join(f.brain, "workspaces/shroud"), "x");
    writeFileSync(join(f.brain, "sail"), "x");
    writeFileSync(join(f.brain, "mast"), "x");
    await f.journal.observe();
    expect(f.receipt()).toMatchObject({ dimension: "files_changed", count: 3, newCap: 6 });
    expect(
      (await f.scope.decide(f.message("continue", "files"), true)).state,
      "SCOPE_OTHER_DIMENSION_RETAINS_GRANT",
    ).toBe("accepted");
    writeFileSync(join(f.brain, ".brain/scratch/loom"), "87654321");
    await f.journal.observe();
    expect(f.receipt()).toMatchObject({
      dimension: "turn_bytes",
      count: 19,
      cap: 16,
      overshoot: 3,
    });
    expect(f.receipt().newCap).toBeUndefined();
    await f.scope.decide(f.message("stop", "bytes-stop"), true);
    await child.exited;
  } finally {
    child?.kill("SIGKILL");
    if (child) await child.exited;
    await f.close();
  }
});

test("files_changed leaves out a reference clone under workspaces/ but counts every path outside it (#3793)", async () => {
  // The cap is small so the file volume stays small: a 30 s hang limit on a
  // loaded worker is no budget for writing thousands of files (#4249).
  const f = scopeFixture({ max_files_changed: 20 });
  let child: ReturnType<typeof f.worker> | undefined;
  try {
    await f.begin();
    child = f.worker(["/bin/sleep", "3600"]);
    await sleeping(child);
    // A checkout far larger than the cap, and nothing in the brain.
    mkdirSync(join(f.brain, "workspaces/argo/src"), { recursive: true });
    for (let index = 0; index < 150; index++)
      writeFileSync(
        join(f.brain, "workspaces/argo/src", `oar-${index}.ts`),
        `export const oar = ${index};\n`,
      );
    await f.journal.observe();
    const scope = () => f.journal.summary("voyage").scope!;
    expect(scope().receipts, "WORKSPACE_CLONE_DOES_NOT_PAUSE_FILES_CHANGED").toEqual([]);
    expect(scope().changedPaths, "SUMMARY_STILL_DISCLOSES_WORKSPACE_PATHS").toBeGreaterThanOrEqual(
      150,
    );
    for (let index = 0; index < 19; index++)
      writeFileSync(join(f.brain, `ithaca-${index}.md`), `Day ${index}\n`);
    await f.journal.observe();
    expect(scope().receipts, "BRAIN_PATHS_BELOW_THE_CAP_DO_NOT_PAUSE").toEqual([]);
    // A sibling sharing the prefix is outside workspaces/ and counts.
    mkdirSync(join(f.brain, "workspaces-old"));
    writeFileSync(join(f.brain, "workspaces-old/x.md"), "Old raft\n");
    writeFileSync(join(f.brain, "ithaca-19.md"), "Day 19\n");
    await f.journal.observe();
    expect(f.receipt(), "BRAIN_PATHS_PAST_THE_CAP_STILL_PAUSE").toMatchObject({
      dimension: "files_changed",
      count: 21,
      cap: 20,
      state: "paused",
      frozen: true,
    });
    await f.scope.decide(f.message("stop"), true);
    await child.exited;
  } finally {
    child?.kill("SIGKILL");
    if (child) await child.exited;
    await f.close();
  }
});

test("workspace writes still count toward turn_bytes and pause the turn there (#3793)", async () => {
  const f = scopeFixture({ max_files_changed: 1, max_bytes_written: 1024 });
  let child: ReturnType<typeof f.worker> | undefined;
  try {
    await f.begin();
    child = f.worker(["/bin/sleep", "3600"]);
    await sleeping(child);
    mkdirSync(join(f.brain, "workspaces/argo"));
    writeFileSync(join(f.brain, "workspaces/argo/hull.bin"), Buffer.alloc(1024, 1));
    writeFileSync(join(f.brain, "workspaces/argo/keel.bin"), Buffer.alloc(1024, 2));
    await f.journal.observe();
    expect(
      f.journal.summary("voyage").scope!.receipts,
      "WORKSPACE_BYTES_PAUSE_TURN_BYTES_ONLY",
    ).toMatchObject([{ dimension: "turn_bytes", count: 2048, cap: 1024, state: "paused" }]);
    await f.scope.decide(f.message("stop"), true);
    await child.exited;
  } finally {
    child?.kill("SIGKILL");
    if (child) await child.exited;
    await f.close();
  }
});

test("repeated ignored 100 MB observations count once per path while hashed rewrites keep their version bytes", async () => {
  const size = 100_000_000;
  const f = scopeFixture({ max_bytes_written: size * 2 });
  const facts: number[] = [];
  f.journal.onObservation((turnId, observation) => {
    if (turnId === "voyage") facts.push(observation.observedBytes);
  });
  try {
    writeFileSync(join(f.brain, ".gitignore"), "ignored.txt\nother-ignored.txt\n");
    const ignored = join(f.brain, "ignored.txt");
    writeFileSync(ignored, "");
    truncateSync(ignored, size);
    await f.begin();
    for (let index = 0; index < 10; index++) {
      // Different metadata stamps with identical bytes still produce retained observations.
      chmodSync(ignored, index % 2 === 0 ? 0o600 : 0o644);
      await f.journal.observe();
    }
    expect(
      f.journal
        .details("ithaca", "voyage")!
        .changes.filter((change) => change.path === "ignored.txt"),
      "IGNORED_TEN_ACTUAL_OBSERVATIONS",
    ).toHaveLength(10);
    expect(facts, "IGNORED_BYTES_ONCE_PER_PATH_JOURNAL_FACTS").toEqual(Array(10).fill(size));
    expect(
      f.journal.summary("voyage").scope,
      "IGNORED_BYTES_ONCE_PER_PATH_SCOPE_COUNTER",
    ).toMatchObject({ observedBytes: size, receipts: [] });
    truncateSync(ignored, size + 10);
    await f.journal.observe();
    truncateSync(ignored, 1);
    await f.journal.observe();
    expect(facts.at(-1), "IGNORED_PATH_USES_MAXIMUM_OBSERVED_SIZE").toBe(size + 10);
    writeFileSync(join(f.brain, "other-ignored.txt"), "Athena");
    writeFileSync(join(f.brain, "sail.md"), "Sail");
    writeFileSync(join(f.brain, "loom.md"), "Loom");
    await f.journal.observe();
    expect(facts.at(-1), "DISTINCT_IGNORED_PATHS_AND_HASHED_FILES_ADD").toBe(size + 10 + 6 + 4 + 4);
    writeFileSync(join(f.brain, "sail.md"), "Voyage");
    await f.journal.observe();
    expect(facts.at(-1), "HASHED_REWRITE_RETAINS_EACH_VERSION_SIZE").toBe(
      size + 10 + 6 + 4 + 4 + 6,
    );
    await f.journal.finish("voyage");
    f.scope.finish("voyage");
    expect(
      f.journal.summary("voyage").scope!.observedBytes,
      "IGNORED_SCOPE_COUNTER_RETAINED_AFTER_FINISH",
    ).toBe(facts.at(-1)!);
  } finally {
    await f.close();
  }
});

test("the disposable index and publication copies contribute no byte scope while other roots retain versions (#4302)", async () => {
  const size = 4096;
  const f = scopeFixture({ max_bytes_written: size * 100 });
  const facts: { changedPaths: number; observedBytes: number }[] = [];
  f.journal.onObservation((turnId, { changedPaths, observedBytes }) => {
    if (turnId === "voyage") facts.push({ changedPaths, observedBytes });
  });
  const bytes = (fill: number, length = size) => Buffer.alloc(length, fill);
  const copy = (name: string) => join(f.brain, ".brain-index", `.maintenance-${name}`);
  try {
    mkdirSync(join(f.brain, ".brain-index"));
    mkdirSync(join(f.brain, "workspaces/raft/.brain-index"), { recursive: true });
    writeFileSync(join(f.brain, ".gitignore"), ".brain-index/brain.db-shm\n");
    await f.begin();
    // Each host refresh rewrites the whole database and its sidecars with new content.
    for (let refresh = 0; refresh < 10; refresh++) {
      writeFileSync(join(f.brain, ".brain-index/brain.db"), bytes(refresh));
      writeFileSync(join(f.brain, ".brain-index/brain.db-wal"), bytes(refresh, 8));
      writeFileSync(
        join(f.brain, ".brain-index/brain.db-shm"),
        bytes(refresh, refresh === 3 ? 32 : 16),
      );
      await f.journal.observe();
    }
    const versions = f.journal
      .details("ithaca", "voyage")!
      .changes.filter((change) => change.path === ".brain-index/brain.db");
    expect(versions, "INDEX_REFRESHES_HAVE_NO_JOURNAL_ROWS").toEqual([]);
    expect(facts.at(-1), "INDEX_FAMILY_HAS_ZERO_SCOPE").toEqual({
      changedPaths: 0,
      observedBytes: 0,
    });
    writeFileSync(join(f.brain, ".brain-index/brain.db"), bytes(1, size * 2));
    await f.journal.observe();
    writeFileSync(join(f.brain, ".brain-index/brain.db"), bytes(2, 1));
    await f.journal.observe();
    const base = 0;
    expect(facts.at(-1), "INDEX_LARGE_VERSIONS_EXCLUDED").toEqual({
      changedPaths: 0,
      observedBytes: base,
    });
    // A publication copy is excluded both while present and after removal.
    writeFileSync(copy("41b2dd7f-9913-4151-b5bf-53aad064cd96"), bytes(3));
    await f.journal.observe();
    expect(facts.at(-1), "INDEX_PUBLICATION_COPY_EXCLUDED_WHILE_PRESENT").toEqual({
      changedPaths: 0,
      observedBytes: 0,
    });
    rmSync(copy("41b2dd7f-9913-4151-b5bf-53aad064cd96"));
    await f.journal.observe();
    expect(
      f.journal
        .details("ithaca", "voyage")!
        .changes.some((change) => change.path.startsWith(".brain-index/.maintenance-")),
      "INDEX_PUBLICATION_COPY_NOT_JOURNALED",
    ).toBe(false);
    expect(facts.at(-1), "INDEX_PUBLICATION_COPY_GONE_IS_NOT_A_TURN_WRITE").toEqual({
      changedPaths: 0,
      observedBytes: base,
    });
    // Controls: an exact copy that stays is still excluded; other
    // names and other roots keep their version bytes.
    writeFileSync(copy("5f662634-1c32-494b-9a6c-d6dc995a8d63"), "Mast");
    writeFileSync(copy("raft"), "Raft");
    writeFileSync(join(f.brain, ".brain-index/sail.bin"), "Sail");
    writeFileSync(join(f.brain, "notes-.maintenance-41b2dd7f-9913-4151-b5bf-53aad064cd96"), "Loom");
    // Removed files outside the exact copy name keep their bytes too.
    const removed = [
      copy("raft-41b2dd7f-9913-4151-b5bf-53aad064cd96"),
      join(
        f.brain,
        "workspaces/raft/.brain-index/.maintenance-41b2dd7f-9913-4151-b5bf-53aad064cd96",
      ),
    ];
    for (const path of removed) writeFileSync(path, "Oar");
    for (const fill of [4, 5]) {
      writeFileSync(join(f.brain, "workspaces/raft/.brain-index/brain.db"), bytes(fill, 16));
      await f.journal.observe();
    }
    for (const path of removed) rmSync(path);
    await f.journal.observe();
    expect(facts.at(-1), "OTHER_PATHS_STAY_COUNTED_WITHOUT_INDEX_COPIES").toEqual({
      changedPaths: 6,
      observedBytes: base + 3 * 4 + 16 * 2 + 3 * 2,
    });
    await f.journal.finish("voyage");
    f.scope.finish("voyage");
    expect(
      f.journal.summary("voyage").scope,
      "INDEX_SCOPE_COUNTER_RETAINED_AFTER_FINISH",
    ).toMatchObject({ observedBytes: facts.at(-1)!.observedBytes, receipts: [] });
  } finally {
    await f.close();
  }
});

test("connected pause has no scope expiry; disconnect lifetime, reconnect and restart never resume automatically", async () => {
  let clock = Date.now();
  const f = scopeFixture({ max_tool_calls: 1 }, () => clock);
  let child: ReturnType<typeof f.worker> | undefined;
  try {
    await f.begin();
    child = f.worker(["/bin/sleep", "3600"]);
    await sleeping(child);
    f.scope.toolCall("voyage", "loom");
    clock += SCOPE_DISCONNECTED_MS * 2;
    await f.journal.observe();
    expect(f.receipt().state).toBe("paused");
    f.disconnect();
    await f.journal.observe();
    clock += SCOPE_DISCONNECTED_MS - 1;
    await f.journal.observe();
    expect(f.receipt().state).toBe("paused");
    f.reconnect();
    await f.journal.observe();
    expect(f.receipt().state, "SCOPE_RECONNECT_NEVER_RESUMES").toBe("paused");
    f.disconnect();
    await f.journal.observe();
    clock += SCOPE_DISCONNECTED_MS;
    await f.journal.observe();
    expect(f.receipt().state).toBe("ended_before_answer");
    expect((await f.scope.decide(f.message("continue"), true)).state).toBe("ended_before_answer");
    await child.exited;
  } finally {
    child?.kill("SIGKILL");
    if (child) await child.exited;
    await f.close();
  }
});

test("true voice stops without a grant and preserves partial work", async () => {
  const f = scopeFixture({ max_tool_calls: 1 });
  let child: ReturnType<typeof f.worker> | undefined;
  try {
    await f.begin("voice");
    child = f.worker([
      "/usr/bin/python3",
      "-I",
      "-S",
      "-c",
      `import pathlib,time
pathlib.Path("voice-note").write_text("Ithaca")
while True: time.sleep(1)`,
    ]);
    await wait(() => Bun.file(join(f.brain, "voice-note")).size > 0);
    f.scope.toolCall("voyage", "loom");
    await child.exited;
    expect(f.receipt()).toMatchObject({ state: "voice_stopped", cap: 1, frozen: true });
    expect(f.receipt().newCap).toBeUndefined();
    expect((await f.scope.decide(f.message("continue"), true)).state).toBe("answered_elsewhere");
    expect(f.stopped).toContain("I stopped");
    expect(await Bun.file(join(f.brain, "voice-note")).text()).toBe("Ithaca");
  } finally {
    child?.kill("SIGKILL");
    if (child) await child.exited;
    await f.close();
  }
});

// Assertion boundaries and real-time minima: docs/process/scope-observer-proof.md.
test("one long single Bash loop is frozen by the registered 15-second observation before finishing", async () => {
  const f = scopeFixture({ max_files_changed: 20 });
  const timerDescriptors = ["setInterval", "clearInterval"].map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name),
  );
  const clock = registeredInterval();
  let child: ReturnType<typeof f.worker> | undefined,
    monitor: ReturnType<typeof Bun.spawn> | undefined;
  const scratch = join(f.brain, ".brain/scratch"),
    samples = join(f.root, "external-counts.jsonl");
  const countFiles = () => readdirSync(scratch).length;
  type Sample = { at: number; count: number };
  // Ignore the incomplete final line if the independent process is writing it.
  const progress = (): Sample[] => {
    try {
      return readFileSync(samples, "utf8")
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Sample);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  // Read actual kernel task states, independently of the freeze method returning.
  // The bubblewrap PID-1 reaper must remain runnable. The shell descendants
  // write files; the separate pacer only supplies ticks through an owned pipe.
  function writerStates(pid: number): boolean[] {
    const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
    return children.flatMap((childPid) => {
      try {
        const status = readFileSync(`/proc/${childPid}/status`, "utf8");
        const name = status.match(/^Name:\s+(.+)$/m)?.[1];
        const state = status.match(/^State:\s+(\S)/m)?.[1];
        let frozen = state === "T" || state === "t";
        if (!frozen && (name === "sh" || name === "sleep")) {
          // Delegated cgroup freezing need not report a task as SIGSTOPped.
          const group = readFileSync(`/proc/${childPid}/cgroup`, "utf8").match(/^0::(.+)$/m)?.[1];
          if (group) {
            try {
              frozen = /^frozen 1$/m.test(
                readFileSync(join("/sys/fs/cgroup", group, "cgroup.events"), "utf8"),
              );
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
        }
        // A sleep that exited just before STOP may be an unreaped zombie;
        // it cannot write. Require at least one remaining live writer task.
        return [
          ...((name === "sh" || name === "sleep") && state !== "Z" ? [frozen] : []),
          ...writerStates(childPid),
        ];
      } catch (error) {
        if (vanishedProcess(error)) return [];
        throw error;
      }
    });
  }
  let frozenAt = 0,
    captureAt = 0,
    captureCount = 0,
    snapshotCount = 0,
    observationCount = 0;
  const checkpoint = f.native.manager.checkpoint;
  let captureFailure: unknown;
  try {
    await f.begin();
    clock.finishRegistration();
    expect(clock.registrations.length, "SCOPE_SINGLE_HOST_INTERVAL_REGISTERED").toBe(1);
    const registration = clock.registrations[0]!;
    // This separate native process keeps sampling while synchronous host IO runs.
    monitor = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'const fs=require("node:fs"); setInterval(()=>{fs.appendFileSync(process.argv[2],JSON.stringify({at:Date.now(),count:fs.readdirSync(process.argv[1]).length})+"\\n");},20);',
        scratch,
        samples,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    // The shell remains the actual file writer. One in-namespace pacer replaces
    // per-write sleep forks, so its loop contains only read/printf/arithmetic.
    child = f.worker(`python3 -I -S -c 'import os,time
for _ in range(10000):
    os.write(1,b"tick\\n")
    time.sleep(0.05)' | { i=0; while IFS= read -r tick; do i=$((i+1)); printf Ithaca > .brain/scratch/sail-$i; done; printf done > finished; }`);
    const freeze = child.freeze;
    child.freeze = () => {
      freeze();
      frozenAt ||= Date.now();
    };
    f.journal.onObservation(() => {
      observationCount++;
    });
    // The oracle, not the host's directory poll, must witness the cap crossing.
    await wait(() => progress().some((sample) => sample.count >= 20));
    const crossing = progress().find((sample) => sample.count >= 20)!;
    // Keep overshoot numerically meaningful: an always-zero receipt must fail.
    await wait(() => progress().some((sample) => sample.count >= 22));
    f.native.manager.checkpoint = async (...args) => {
      try {
        const states = writerStates(child!.pid);
        expect(states.length, "SCOPE_NATIVE_WRITER_PRESENT_BEFORE_SNAPSHOT").toBeGreaterThan(0);
        expect(states.every(Boolean), "SCOPE_NATIVE_FREEZE_PRECEDES_SNAPSHOT").toBe(true);
        expect(frozenAt, "SCOPE_CONFIRMED_FREEZE_PRECEDES_SNAPSHOT").toBeGreaterThan(0);
        captureAt = Date.now();
        captureCount = countFiles();
        // Candidate native proof: >=150 real ms and >=8 independent 20ms ticks
        // expose an unfrozen writer (50ms writes). JS clock advances cannot
        // establish absence of native progress. No production timer is shortened.
        await wait(() => {
          const during = progress().filter((sample) => sample.at >= captureAt);
          return during.length >= 8 && during.at(-1)!.at - captureAt >= 150;
        });
        expect(countFiles(), "SCOPE_NATIVE_COUNT_STABLE_BEFORE_SNAPSHOT").toBe(captureCount);
        const atSnapshot = writerStates(child!.pid);
        expect(atSnapshot.length, "SCOPE_NATIVE_WRITER_PRESENT_AT_SNAPSHOT").toBeGreaterThan(0);
        expect(atSnapshot.every(Boolean), "SCOPE_NATIVE_FREEZE_PRECEDES_SNAPSHOT").toBe(true);
        const result = await checkpoint(...args);
        snapshotCount = readdirSync(join(result.path, ".brain/scratch")).length;
        expect(snapshotCount, "SCOPE_RETAINED_SNAPSHOT_MATCHES_FROZEN_WRITER").toBe(captureCount);
        expect(countFiles(), "SCOPE_NATIVE_COUNT_STABLE_DURING_SNAPSHOT").toBe(captureCount);
        return result;
      } catch (error) {
        captureFailure = error;
        throw error;
      }
    };
    clock.advanceTo(14_999);
    await f.journal.idle();
    expect(observationCount, "SCOPE_NO_OBSERVATION_BEFORE_DEADLINE").toBe(0);
    expect(frozenAt, "SCOPE_NO_FREEZE_BEFORE_DEADLINE").toBe(0);
    expect(f.journal.summary("voyage").scope!.receipts).toEqual([]);
    clock.advanceTo(15_000);
    expect(clock.dispatches, "SCOPE_OBSERVATION_DISPATCHED_AT_DEADLINE").toBe(1);
    await f.journal.idle();
    if (captureFailure) throw captureFailure;
    expect(observationCount, "SCOPE_OBSERVATION_COMPLETES_AT_DEADLINE").toBe(1);
    expect(registration.delay, "SCOPE_PRODUCTION_INTERVAL_IS_15000_MS").toBe(15_000);
    const receipt = f.receipt(),
      count = countFiles(),
      observed = progress();
    expect(receipt.dimension).toBe("files_changed");
    expect(frozenAt - crossing.at, "SCOPE_FROZEN_WITHIN_OBSERVATION_INTERVAL").toBeLessThanOrEqual(
      15_000,
    );
    expect(observed.at(-1)!.count, "SCOPE_EXTERNAL_WRITER_PROGRESS_STOPS_BEFORE_RETENTION").toBe(
      count,
    );
    expect(
      observed.some((sample) => sample.at > frozenAt + 150 && sample.count === count),
      "SCOPE_EXTERNAL_OBSERVER_CONFIRMS_PAUSE_DURING_CAPTURE",
    ).toBe(true);
    expect(
      observed.filter((sample) => sample.at >= captureAt).every((sample) => sample.count === count),
      "SCOPE_EXTERNAL_COUNT_STABLE_THROUGH_CAPTURE",
    ).toBe(true);
    console.log(
      "SCOPE_EXTERNAL_TIMING",
      JSON.stringify({
        crossingAt: crossing.at,
        frozenAt,
        captureAt,
        receiptAt: receipt.observedAt,
        finalCount: count,
        logicalElapsedMs: 15_000,
      }),
    );
    expect(receipt.count, "SCOPE_COUNT_TAKEN_AFTER_CONFIRMED_FREEZE").toBe(count);
    expect(receipt.count, "SCOPE_RECEIPT_MATCHES_RETAINED_SNAPSHOT").toBe(snapshotCount);
    expect(receipt.overshoot, "SCOPE_EXACT_OBSERVED_OVERSHOOT").toBe(count - 20);
    expect(receipt.overshoot, "SCOPE_POSITIVE_NATIVE_OVERSHOOT").toBeGreaterThan(0);
    expect(receipt.overshoot, "SCOPE_OBSERVATION_RATE_BOUND").toBeLessThanOrEqual(300);
    const stableAt = Date.now();
    await Bun.sleep(150);
    expect(countFiles(), "SCOPE_LONG_BASH_REALLY_FROZEN").toBe(count);
    await wait(() => progress().filter((sample) => sample.at >= stableAt).length >= 5);
    expect(
      progress()
        .filter((sample) => sample.at >= stableAt)
        .every((sample) => sample.count === count),
      "SCOPE_EXTERNAL_FINAL_WINDOW_STAYS_FROZEN",
    ).toBe(true);
    expect(await Bun.file(join(f.brain, "finished")).exists()).toBe(false);
    expect(
      (await f.scope.decide(f.message("stop"), true)).state,
      "SCOPE_LONG_BASH_STOP_ACCEPTED",
    ).toBe("accepted");
    expect(await child.exited, "SCOPE_LONG_BASH_STOP_EXITS_CHILD").toBe(137);
    f.native.manager.checkpoint = checkpoint;
    await f.journal.close();
    expect(registration.cancelled, "SCOPE_SHUTDOWN_CANCELS_REGISTERED_INTERVAL").toBe(true);
    const dispatched = clock.dispatches;
    clock.advanceTo(45_000);
    expect(clock.dispatches, "SCOPE_NO_OBSERVATION_AFTER_SHUTDOWN").toBe(dispatched);
  } finally {
    try {
      await clock.cleanup([
        () => {
          f.native.manager.checkpoint = checkpoint;
        },
        () => monitor?.kill("SIGKILL"),
        () => child?.kill("SIGKILL"),
        async () => {
          if (monitor) expect(await monitor.exited, "SCOPE_EXTERNAL_OBSERVER_EXIT").toBe(137);
        },
        async () => {
          if (child) await child.exited;
        },
        () => f.close(),
      ]);
    } finally {
      expect(
        ["setInterval", "clearInterval"].map((name) =>
          Object.getOwnPropertyDescriptor(globalThis, name),
        ),
        "SCOPE_HOST_TIMER_DESCRIPTORS_RESTORED",
      ).toEqual(timerDescriptors);
    }
  }
}, 60_000);

test("scope timer cleanup attempts every action and restores native successor scheduling after a failure", async () => {
  const names = ["setInterval", "clearInterval"];
  const descriptors = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const clock = registeredInterval(),
    visited: string[] = [];
  const injected = Error("Injected monitor cleanup failure");
  let failure: unknown;
  try {
    await clock.cleanup([
      () => {
        visited.push("monitor");
        throw injected;
      },
      () => {
        visited.push("writer");
      },
      () => {
        visited.push("fixture");
      },
    ]);
  } catch (error) {
    failure = error;
  }
  const restored = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  clock.restore();
  expect(visited, "SCOPE_CLEANUP_ATTEMPTS_SUCCESSORS_AFTER_FAILURE").toEqual([
    "monitor",
    "writer",
    "fixture",
  ]);
  expect(failure, "SCOPE_CLEANUP_REPORTS_COLLECTED_FAILURE").toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([injected]);
  expect(restored, "SCOPE_CLEANUP_FAILURE_RESTORES_DESCRIPTORS").toEqual(descriptors);
  let ticks = 0;
  const successor = setInterval(() => {
    ticks++;
  }, 1);
  try {
    await wait(() => ticks > 0);
  } finally {
    clearInterval(successor);
  }
  expect(ticks, "SCOPE_CLEANUP_SUCCESSOR_USES_NATIVE_INTERVAL").toBeGreaterThan(0);
  expect(clock.registrations, "SCOPE_CLEANUP_SUCCESSOR_IS_NOT_CAPTURED").toEqual([]);
});

test.each(["running", "pausedFloor"])(
  "small tmpfs brain: %s crosses the real statfs floor and permits Stop only",
  async (mode) => {
    const brain = mkdtempSync(join(tmpdir(), "odysseus-scope-tmpfs-"));
    try {
      const child = Bun.spawn(
        [
          Bun.which("bwrap")!,
          "--unshare-user",
          "--unshare-net",
          "--bind",
          "/",
          "/",
          "--dev",
          "/dev",
          "--proc",
          "/proc",
          "--size",
          String(2 * 1024 ** 3 + 32 * 1024 ** 2),
          "--tmpfs",
          brain,
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "fixtures/scope-tmpfs-probe.ts"),
          brain,
          mode,
        ],
        {
          cwd: "/",
          env: {
            PATH: "/usr/bin:/bin",
            BRAIN_TEST_DEADLINE_FACTOR: process.env.BRAIN_TEST_DEADLINE_FACTOR ?? "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code, `SCOPE_TMPFS_SUPPORTED_LIFECYCLE: ${errors}${output}`).toBe(0);
      expect(JSON.parse(output.trim())).toMatchObject({
        proof: "supported tmpfs worker freeze/Stop",
        receipt: {
          dimension: "free_space_floor",
          cap: 2 * 1024 ** 3,
          frozen: true,
          state: "stopped",
        },
      });
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  },
  { timeout: 45_000 },
);

test("real host restart kills its paused namespace, records interruption and never grants a retained answer", async () => {
  const host = Bun.spawn(
    [
      Bun.which("bwrap")!,
      "--unshare-user",
      "--unshare-net",
      "--bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "fixtures/scope-restart-probe.ts"),
    ],
    { cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" },
  );
  let root = "";
  try {
    const reader = host.stdout.getReader(),
      first = await reader.read();
    const packet = JSON.parse(new TextDecoder().decode(first.value).trim()) as {
      root: string;
      brain: string;
      workerPid: number;
      serverPid: number;
      state: string;
    };
    root = packet.root;
    expect(packet.state).toBe("paused");
    process.kill(packet.serverPid, "SIGKILL");
    await host.exited;
    await wait(() => {
      try {
        return readFileSync(`/proc/${packet.workerPid}/stat`, "utf8")
          .replace(/^.*\) /s, "")
          .startsWith("Z");
      } catch {
        return true;
      }
    });
    const path = join(root, "ui.db"),
      db = createUiDb(path),
      native = createNativeJournalFixture(packet.brain, root),
      journal = createTurnJournal(db, {
        nativeManager: native.manager,
        brainPath: packet.brain,
        dbPath: path,
        objectsRoot: join(root, "objects"),
      });
    await journal.ready;
    const recovered = createTurnScope(db, {
      brainPath: packet.brain,
      journal,
      connected: () => true,
      changed: () => {},
    });
    try {
      const receipt = journal.summary("voyage").scope!.receipts[0]!;
      expect(receipt.state, "SCOPE_RESTART_INTERRUPTION_RECEIPT").toBe("ended_before_answer");
      expect(receipt.reason).toContain("Host restarted");
      expect(journal.summary("voyage").state).toBe("partial");
      expect(
        (
          await recovered.decide(
            {
              type: "scope_decision",
              eventId: receipt.eventId,
              turnId: "voyage",
              sessionId: "ithaca",
              submissionId: "late-device",
              action: "continue",
            },
            true,
          )
        ).state,
      ).toBe("ended_before_answer");
      expect(
        db.query("SELECT count(*) AS n FROM governance_events WHERE kind='roadblock'").get(),
        "SCOPE_RESTART_RETAINS_ROADBLOCK",
      ).toEqual({ n: 1 });
      expect(await Bun.file(join(packet.brain, "restart-note")).text()).toBe("Ithaca");
    } finally {
      recovered.close();
      await journal.close();
      await native.close();
      db.close();
    }
  } finally {
    host.kill("SIGKILL");
    await host.exited;
    if (root) rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("wall time uses the frozen policy independently of later edits and hard limits, then allows only one finite grant", async () => {
  let clock = Date.now();
  const f = scopeFixture({ max_minutes: 0.25 }, () => clock);
  let child: ReturnType<typeof f.worker> | undefined;
  try {
    await f.begin();
    child = f.worker(["/bin/sleep", "3600"]);
    await sleeping(child);
    f.policy.scope.max_minutes = 90;
    clock += 15_001;
    await f.journal.observe();
    expect(f.receipt()).toMatchObject({
      dimension: "minutes",
      cap: 0.25,
      newCap: 0.5,
      frozen: true,
    });
    expect((await f.scope.decide(f.message("continue"), true)).state).toBe("accepted");
    clock += 15_001;
    await f.journal.observe();
    expect(f.receipt()).toMatchObject({ cap: 0.5, state: "paused" });
    expect(f.receipt().newCap).toBeUndefined();
    await f.scope.decide(f.message("stop", "time-stop"), true);
    await child.exited;
  } finally {
    child?.kill("SIGKILL");
    if (child) await child.exited;
    await f.close();
  }
});

test("namespace freeze never signals the host or an unrelated worker", async () => {
  expect(
    () => createWorkerFreezer(process.pid),
    "SCOPE_HOST_NAMESPACE_REFUSED_BEFORE_SIGNAL",
  ).toThrow("verified private PID namespace");
  const f = scopeFixture({ max_tool_calls: 1 }),
    neighborBrain = mkdtempSync(join(tmpdir(), "odysseus-scope-neighbor-"));
  let own: ReturnType<typeof f.worker> | undefined,
    neighbor: ReturnType<typeof launchAgentWorker> | undefined;
  try {
    await f.begin();
    own = f.worker([
      "/usr/bin/python3",
      "-I",
      "-S",
      "-c",
      `import os,time
fd=os.open("own-heartbeat",os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o666)
while True:
    os.write(fd,b"x")
    time.sleep(0.02)`,
    ]);
    neighbor = launchAgentWorker({
      brainPath: neighborBrain,
      sandbox: prepareWorkerSandbox(neighborBrain, { profile: "governed", areas: [] }),
      command: [
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        `import os,time
fd=os.open("neighbor-heartbeat",os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o666)
while True:
    os.write(fd,b"x")
    time.sleep(0.3)`,
      ],
      env: { PATH: "/usr/bin:/bin" },
    });
    neighbor.stdout.resume();
    neighbor.stderr.resume();
    neighbor.stdin.end();
    await wait(
      () =>
        Bun.file(join(f.brain, "own-heartbeat")).size > 0 &&
        Bun.file(join(neighborBrain, "neighbor-heartbeat")).size > 0,
    );
    f.scope.toolCall("voyage", "loom");
    const ownBytes = Bun.file(join(f.brain, "own-heartbeat")).size,
      neighborBytes = Bun.file(join(neighborBrain, "neighbor-heartbeat")).size;
    // A runnable neighbor may not be scheduled within 100ms on a shared host.
    // Its deliberately slower heartbeat must advance while our namespace stays frozen.
    const neighborDeadline = Date.now() + watchdogMs(5000);
    do {
      await Bun.sleep(10);
      expect(
        Bun.file(join(f.brain, "own-heartbeat")).size,
        "SCOPE_OWN_NAMESPACE_STAYS_FROZEN",
      ).toBe(ownBytes);
    } while (
      Bun.file(join(neighborBrain, "neighbor-heartbeat")).size <= neighborBytes &&
      Date.now() < neighborDeadline
    );
    expect(
      Bun.file(join(neighborBrain, "neighbor-heartbeat")).size,
      "SCOPE_UNRELATED_NAMESPACE_STAYS_RUNNING",
    ).toBeGreaterThan(neighborBytes);
    expect(
      (await f.scope.decide(f.message("stop"), true)).state,
      "SCOPE_UNRELATED_WORKER_STOP_ACKNOWLEDGED",
    ).toBe("accepted");
    await own.exited;
  } finally {
    own?.kill("SIGKILL");
    neighbor?.kill("SIGKILL");
    if (own) await own.exited;
    if (neighbor) await neighbor.exited;
    await f.close();
    rmSync(neighborBrain, { recursive: true, force: true });
  }
});

test("failed freeze or resume stops the real worker, retains work and exposes an ended readback without a second effect", async () => {
  for (const failure of ["freeze", "resume"] as const) {
    const f = scopeFixture({ max_tool_calls: 1 });
    let child: ReturnType<typeof f.worker> | undefined;
    try {
      await f.begin();
      child = f.worker([
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        `import pathlib,time
pathlib.Path("partial-note").write_text("Ithaca")
while True: time.sleep(1)`,
      ]);
      await wait(() => Bun.file(join(f.brain, "partial-note")).size > 0);
      if (failure === "freeze")
        child.freeze = () => {
          throw Error("Freeze could not be confirmed");
        };
      f.scope.toolCall("voyage", "loom");
      if (failure === "resume") {
        child.resume = () => {
          throw Error("Resume failed");
        };
        await f.journal.idle();
        const message = f.message("continue");
        expect((await f.scope.decide(message, true)).state).toBe("failed");
        expect(
          (await f.scope.decide({ ...message, action: "readback" }, true)).state,
          "SCOPE_FAILED_RESUME_ENDED_READBACK",
        ).toBe("ended_before_answer");
        expect(f.receipt().state).toBe("ended_before_answer");
      } else {
        expect(f.receipt()).toMatchObject({ state: "stopped", frozen: false });
        expect(f.receipt().newCap).toBeUndefined();
        expect(
          f.db.query("SELECT count(*) AS n FROM governance_events WHERE kind='scope_cap'").get(),
        ).toEqual({ n: 1 });
      }
      await child.exited;
      expect(await Bun.file(join(f.brain, "partial-note")).text()).toBe("Ithaca");
    } finally {
      child?.kill("SIGKILL");
      if (child) await child.exited;
      await f.close();
    }
  }
});

test("periodic capture resumes a productive worker and snapshot failure terminates its held worker", async () => {
  for (const failCapture of [false, true]) {
    const f = scopeFixture();
    let child: ReturnType<typeof f.worker> | undefined;
    const clock = registeredInterval(),
      checkpoint = f.native.manager.checkpoint;
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let completionTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await f.begin();
      clock.finishRegistration();
      expect(clock.registrations.length, "SCOPE_PERIODIC_INTERVAL_REGISTERED").toBe(1);
      expect(clock.registrations[0]!.delay, "SCOPE_PERIODIC_INTERVAL_IS_15000_MS").toBe(15_000);
      child = f.worker([
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        `import os,time
fd=os.open("heartbeat",os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o666)
while True:
    os.write(fd,b"x")
    time.sleep(0.02)`,
      ]);
      await wait(() => Bun.file(join(f.brain, "heartbeat")).size > 0);
      if (failCapture) {
        // Actual non-root CAS publication fails on this owned read-only store.
        // The worker must stay stopped after the observation window ends.
        chmodSync(join(f.root, "objects"), 0o555);
      }
      let freezes = 0,
        resumes = 0;
      let captureWitness: { before: number; after: number } | undefined;
      if (!failCapture)
        f.journal.onObservation(() => {
          const before = Bun.file(join(f.brain, "heartbeat")).size;
          // Model a finite slow downstream observation consumer while the actual
          // worker heartbeat independently runs or stays frozen.
          Bun.sleepSync(200);
          captureWitness = { before, after: Bun.file(join(f.brain, "heartbeat")).size };
        });
      const freeze = child.freeze,
        resume = child.resume;
      child.freeze = () => {
        freeze();
        freezes++;
      };
      child.resume = () => {
        resume();
        resumes++;
      };
      // Hold the real checkpoint so a confirmed freeze cannot stand in for
      // completion of capture, retention and the scope's temporary hold.
      f.native.manager.checkpoint = async (...args) => {
        entered.resolve();
        await release.promise;
        return checkpoint(...args);
      };
      clock.advanceTo(14_999);
      await f.journal.idle();
      expect(freezes, "SCOPE_PERIODIC_NO_FREEZE_BEFORE_DEADLINE").toBe(0);
      expect(resumes, "SCOPE_PERIODIC_NO_RESUME_BEFORE_DEADLINE").toBe(0);
      expect(captureWitness, "SCOPE_PERIODIC_NO_CAPTURE_BEFORE_DEADLINE").toBeUndefined();
      clock.advanceTo(15_000);
      expect(clock.dispatches, "SCOPE_PERIODIC_DISPATCH_AT_DEADLINE").toBe(1);
      expect(freezes, "SCOPE_PERIODIC_FREEZES_AT_DEADLINE").toBe(1);
      await entered.promise;
      expect(f.journal.isHeld(), "SCOPE_PERIODIC_CAPTURE_HELD").toBe(true);
      expect(resumes, "SCOPE_PERIODIC_NEVER_RESUMES_PENDING_CAPTURE").toBe(0);
      expect(captureWitness, "SCOPE_PERIODIC_WITNESS_REQUIRES_CAPTURE_COMPLETION").toBeUndefined();
      release.resolve();
      // The native 15-second timer previously consumed almost all of this
      // failure budget. Await actual observation completion after dispatch.
      try {
        await Promise.race([
          f.journal.idle(),
          new Promise<never>((_, reject) => {
            completionTimeout = setTimeout(
              () => reject(Error("Scope periodic observation timed out")),
              watchdogMs(16_000),
            );
          }),
        ]);
      } finally {
        clearTimeout(completionTimeout);
      }
      expect(f.journal.isHeld(), "SCOPE_PERIODIC_CAPTURE_COMPLETED").toBe(false);
      if (failCapture) {
        await child.exited;
        expect(resumes, "SCOPE_CAPTURE_FAILURE_NEVER_RESUMES_ENDED_WORKER").toBe(0);
        expect(f.stopped.length, "SCOPE_CAPTURE_FAILURE_STOPS_WITH_REASON").toBeGreaterThan(0);
        expect(f.journal.summary("voyage").state).toBe("partial");
      } else {
        expect(captureWitness, "SCOPE_PERIODIC_OBSERVATION_WITNESSED").toBeDefined();
        expect(captureWitness!.after, "SCOPE_PERIODIC_CAPTURE_STOPS_PRODUCTIVE_WORKER").toBe(
          captureWitness!.before,
        );
        const before = Bun.file(join(f.brain, "heartbeat")).size;
        await wait(() => Bun.file(join(f.brain, "heartbeat")).size > before);
        expect(resumes, "SCOPE_PRODUCTIVE_OBSERVATION_RESUMES_ONLY_TEMPORARY_HOLD").toBe(1);
        expect(f.journal.summary("voyage").scope!.receipts).toEqual([]);
      }
    } finally {
      await clock.cleanup([
        () => {
          clearTimeout(completionTimeout);
          release.resolve();
          f.native.manager.checkpoint = checkpoint;
        },
        () => child?.kill("SIGKILL"),
        async () => {
          if (child) await child.exited;
        },
        () => chmodSync(join(f.root, "objects"), 0o700),
        () => f.close(),
      ]);
    }
  }
}, 45_000);
