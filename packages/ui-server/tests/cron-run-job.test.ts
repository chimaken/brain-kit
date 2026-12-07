import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { OUTPUT_TAIL_CHARS, SPAN_SINK_ENV, STDERR_TAIL_CHARS, runJob } from "../src/cron/run-job";
import { createUiDb } from "../src/db/client";
import { brainCommandClass, type HostBoundary } from "../src/brain/host-boundary";
import { emitCrontab, SYNC_JOB_COMMAND, TRUSTED_JOB_NAMES } from "../src/cron/emit";
import * as uiDbClient from "../src/db/client";
import * as spanSink from "../src/activity/span-sink";
import { BRAIN_BIN, cleanup, keylessEnv, makeTempBrain } from "../../core/tests/cli-harness";
import { git, initRepo } from "../../core/tests/git-fixture";

function textSink() {
  let text = "";
  return {
    sink: {
      write(chunk: string) {
        text += chunk;
      },
    },
    read: () => text,
  };
}

function stream(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

// The names and sizes below are the contract with the deployed crontab and the
// activity store, not implementation detail. Asserting them through the
// module's own exported constants would move the expectation along with the
// code, so pin the literals once here and check the exports against them.
const WIRE_SPAN_SINK_ENV = "BRAIN_ACTIVITY_SPAN_SINK";
const WIRE_STDERR_TAIL_CHARS = 2000;
const WIRE_OUTPUT_TAIL_CHARS = 8000;

describe("cron wrapper constants", () => {
  test("the span-sink variable and both tail caps keep their published values", () => {
    expect(SPAN_SINK_ENV).toBe(WIRE_SPAN_SINK_ENV);
    expect(STDERR_TAIL_CHARS).toBe(WIRE_STDERR_TAIL_CHARS);
    expect(OUTPUT_TAIL_CHARS).toBe(WIRE_OUTPUT_TAIL_CHARS);
  });
});

describe("cron runJob", () => {
  test("attributes recorded cron activity to the system principal, never an owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-principal-"));
    const dbPath = join(dir, "brain-ui.db");
    try {
      expect(
        await runJob(
          {
            jobName: "maintain",
            command: ["job"],
            dbPath,
            childEnv: {},
            exec: {},
            stdout: textSink().sink,
            stderr: textSink().sink,
          },
          {
            sinkPath: join(dir, "sink.jsonl"),
            spawn: () => ({
              stdout: stream(),
              stderr: stream(),
              exited: Promise.resolve(0),
              signalCode: null,
            }),
          },
        ),
      ).toBe(0);

      const db = createUiDb(dbPath);
      const rollup = db.query("SELECT * FROM activity_run_rollups").get() as any;
      const principal = db
        .query("SELECT id, kind, label FROM principals WHERE id = ?")
        .get(rollup.principal_id) as any;
      expect(principal).toEqual({
        id: rollup.principal_id,
        kind: "system",
        label: "Scheduled jobs",
      });
      expect(rollup.principal_kind).toBe("system");
      expect(rollup.principal_label).toBe("Scheduled jobs");
      expect(
        db.query("SELECT COUNT(*) AS count FROM principals WHERE kind = 'owner'").get(),
      ).toEqual({ count: 0 });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("DB-open failure warns but still runs and propagates the child exit code", async () => {
    const stdout = textSink();
    const stderr = textSink();
    const exitCode = await runJob(
      {
        jobName: "untracked",
        command: ["job"],
        dbPath: `/tmp/brain-ui-cron-missing-${process.pid}-${Date.now()}/brain-ui.db`,
        childEnv: {},
        exec: {},
        stdout: stdout.sink,
        stderr: stderr.sink,
      },
      {
        sinkPath: `/tmp/brain-ui-cron-no-sink-${process.pid}.jsonl`,
        spawn: () => ({
          stdout: stream("job stdout\n"),
          stderr: stream("job stderr\n"),
          exited: Promise.resolve(23),
          signalCode: null,
        }),
      },
    );

    expect(exitCode).toBe(23);
    expect(stdout.read()).toBe("job stdout\n");
    expect(stderr.read()).toContain("[cron-run] tracking unavailable (job runs anyway):");
    expect(stderr.read()).toEndWith("job stderr\n");
  });

  test("tees both streams verbatim and exports the span sink to the argv child", async () => {
    const stdout = textSink();
    const stderr = textSink();
    let childEnv: Record<string, string | undefined> | undefined;
    let recorded: { error: string | undefined; output: string; exitCode: number } | undefined;

    const exitCode = await runJob(
      {
        jobName: "tee",
        command: ["first", "two words"],
        dbPath: ":memory:",
        childEnv: { PRESERVED: "yes" },
        exec: {},
        stdout: stdout.sink,
        stderr: stderr.sink,
      },
      {
        sinkPath: "/tmp/brain-ui-cron-test-sink.jsonl",
        startRecord: async () => ({
          finish(error, output, code) {
            recorded = { error, output, exitCode: code };
          },
          close() {},
        }),
        spawn: (_command, options) => {
          childEnv = options.env;
          return {
            stdout: stream("out", "put\n"),
            stderr: stream("err", "or\n"),
            exited: Promise.resolve(0),
            signalCode: null,
          };
        },
        removeSink() {},
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout.read()).toBe("output\n");
    expect(stderr.read()).toBe("error\n");
    expect(childEnv?.PRESERVED).toBe("yes");
    expect(childEnv?.[WIRE_SPAN_SINK_ENV]).toBe("/tmp/brain-ui-cron-test-sink.jsonl");
    expect(recorded?.exitCode).toBe(0);
    expect(recorded?.error).toBeUndefined();
    // The combined tail is what Activity shows for the run, so it must carry
    // BOTH streams. The two streams are read concurrently and the tail is
    // appended per chunk, so their interleaving is not deterministic here —
    // the length is: every byte of both streams is present, and dropping
    // either one would show up immediately. The tail is trimmed before it is
    // recorded (as the original wrapper did), which is why the trailing
    // newline is not counted.
    expect(recorded?.output).toHaveLength("output\nerror\n".trim().length);
  });

  test("keeps capped tails, not heads, for stderr and combined output", async () => {
    const stderrText = "stderr-head:" + "s".repeat(WIRE_OUTPUT_TAIL_CHARS + 50) + ":stderr-tail";
    let recorded: { error: string | undefined; output: string } | undefined;

    const exitCode = await runJob(
      {
        jobName: "tails",
        command: ["job"],
        dbPath: ":memory:",
        childEnv: {},
        exec: {},
        stdout: textSink().sink,
        stderr: textSink().sink,
      },
      {
        startRecord: async () => ({
          finish(error, output) {
            recorded = { error, output };
          },
          close() {},
        }),
        spawn: () => ({
          stdout: stream(),
          stderr: stream(stderrText),
          exited: Promise.resolve(9),
          signalCode: null,
        }),
        removeSink() {},
      },
    );

    expect(exitCode).toBe(9);
    const stderrTail = stderrText.slice(-WIRE_STDERR_TAIL_CHARS);
    expect(recorded?.error).toBe(`exit code 9; stderr tail: ${stderrTail}`);
    expect(recorded?.error).not.toContain("stderr-head:");
    expect(recorded?.output).toHaveLength(WIRE_OUTPUT_TAIL_CHARS);
    expect(recorded?.output).toEndWith(":stderr-tail");
    expect(recorded?.output).not.toContain("stderr-head:");
  });

  test("a stdout-only job overflows the combined tail from its own stream", async () => {
    // Without this case, a wrapper that only ever captured stderr into the
    // combined tail would pass every other assertion in this file.
    const stdoutText = "stdout-head:" + "o".repeat(WIRE_OUTPUT_TAIL_CHARS + 50) + ":stdout-tail";
    let recorded: { error: string | undefined; output: string } | undefined;

    const exitCode = await runJob(
      {
        jobName: "stdout-tail",
        command: ["job"],
        dbPath: ":memory:",
        childEnv: {},
        exec: {},
        stdout: textSink().sink,
        stderr: textSink().sink,
      },
      {
        startRecord: async () => ({
          finish(error, output) {
            recorded = { error, output };
          },
          close() {},
        }),
        spawn: () => ({
          stdout: stream(stdoutText),
          stderr: stream(),
          exited: Promise.resolve(0),
          signalCode: null,
        }),
        removeSink() {},
      },
    );

    expect(exitCode).toBe(0);
    expect(recorded?.error).toBeUndefined();
    expect(recorded?.output).toHaveLength(WIRE_OUTPUT_TAIL_CHARS);
    expect(recorded?.output).toBe(stdoutText.slice(-WIRE_OUTPUT_TAIL_CHARS));
    expect(recorded?.output).not.toContain("stdout-head:");
  });

  test("both streams land in the combined tail, in arrival order", async () => {
    // Ordering is only deterministic when the two streams do not interleave, so
    // stdout is fully drained before stderr produces anything.
    let releaseStderr: () => void = () => {};
    const stderrGate = new Promise<void>((resolve) => {
      releaseStderr = resolve;
    });
    let recorded: { error: string | undefined; output: string } | undefined;

    const exitCode = await runJob(
      {
        jobName: "mixed",
        command: ["job"],
        dbPath: ":memory:",
        childEnv: {},
        exec: {},
        stdout: textSink().sink,
        stderr: textSink().sink,
      },
      {
        startRecord: async () => ({
          finish(error, output) {
            recorded = { error, output };
          },
          close() {},
        }),
        spawn: () => ({
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first-out\n"));
              controller.close();
              releaseStderr();
            },
          }),
          stderr: new ReadableStream<Uint8Array>({
            async start(controller) {
              await stderrGate;
              controller.enqueue(new TextEncoder().encode("then-err\n"));
              controller.close();
            },
          }),
          exited: Promise.resolve(3),
          signalCode: null,
        }),
        removeSink() {},
      },
    );

    expect(exitCode).toBe(3);
    expect(recorded?.output).toContain("first-out");
    expect(recorded?.output).toContain("then-err");
    expect(recorded!.output.indexOf("first-out")).toBeLessThan(
      recorded!.output.indexOf("then-err"),
    );
  });

  test("spawns through the wrapper it is given, not the process environment's (#1363)", async () => {
    const previous = process.env.BRAIN_UI_EXEC_WRAPPER;
    process.env.BRAIN_UI_EXEC_WRAPPER = "/ambient/wrapper";
    let spawned: string[] = [];
    try {
      await runJob(
        {
          jobName: "fixture",
          command: ["/bin/job"],
          dbPath: ":memory:",
          childEnv: {},
          exec: { wrapper: "/configured/wrapper" },
          stdout: textSink().sink,
          stderr: textSink().sink,
        },
        {
          startRecord: async () => null,
          spawn: (command) => {
            spawned = command;
            return {
              stdout: stream(),
              stderr: stream(),
              exited: Promise.resolve(0),
              signalCode: null,
            };
          },
          removeSink() {},
        },
      );
    } finally {
      if (previous === undefined) delete process.env.BRAIN_UI_EXEC_WRAPPER;
      else process.env.BRAIN_UI_EXEC_WRAPPER = previous;
    }
    expect(spawned).toEqual(["/configured/wrapper", "/bin/job"]);
  });
});

/**
 * The record keeps the last 2,000 stderr characters, and a maintenance run's
 * steps write many unrelated lines there. A real `brain maintain` whose git
 * step fails, behind more than a tail of noise, must still leave the failed
 * step's name in `cron_runs.error_message`.
 */
describe("a failed brain maintain cron run", () => {
  test("names the failed step in the recorded error, past a full tail of unrelated stderr", async () => {
    const root = makeTempBrain();
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-maintain-"));
    try {
      initRepo(root);
      git(root, "config", "core.bare", "maybe");
      const noise = Array.from(
        { length: 60 },
        (_, i) => `SKIP embed batch: provider unavailable (${i})`,
      ).join("\n");
      expect(noise.length).toBeGreaterThan(WIRE_STDERR_TAIL_CHARS);
      const dbPath = join(dir, "brain-ui.db");
      const exitCode = await runJob(
        {
          jobName: "maintain",
          command: [
            "/bin/sh",
            "-c",
            'printf "%s\\n" "$NOISE" >&2; exec "$BUN" "$BRAIN_BIN" maintain --json',
          ],
          dbPath,
          childEnv: { ...keylessEnv(root), NOISE: noise, BUN: Bun.which("bun")!, BRAIN_BIN },
          exec: {},
          brainPath: root,
          stdout: textSink().sink,
          stderr: textSink().sink,
        },
        { sinkPath: join(dir, "sink.jsonl") },
      );
      expect(exitCode).toBe(2);
      const db = createUiDb(dbPath);
      const row = db
        .query("SELECT error_message FROM cron_runs WHERE job_name = 'maintain'")
        .get() as { error_message: string } | null;
      db.close();
      expect(row?.error_message).toStartWith("exit code 2; stderr tail: ");
      expect(row?.error_message, "CRON_RECORD_DROPPED_NOISE_HEAD").not.toContain(
        "provider unavailable (0)",
      );
      expect(row?.error_message, "CRON_RECORD_NAMES_FAILED_STEP").toContain(
        "brain maintain: FAILED step(s): git (fatal: bad boolean config value",
      );
    } finally {
      cleanup(root);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cron lifecycle recovery", () => {
  test("a broken output sink does not finish before the real child exits", async () => {
    const root = mkdtempSync(join(tmpdir(), "cron-lifecycle-"));
    const marker = join(root, "finished");
    let closed = false;
    let recorded: { finished: boolean; code: number; error?: string; output: string } | undefined;
    try {
      const code = await runJob(
        {
          jobName: "fixture",
          dbPath: ":memory:",
          childEnv: {},
          exec: {},
          command: [
            process.execPath,
            "-e",
            `console.log('start'); await Bun.sleep(50); await Bun.write(${JSON.stringify(marker)}, 'done'); console.log('end'); process.exit(7);`,
          ],
          stdout: {
            write() {
              throw new Error("disconnected");
            },
          },
          stderr: textSink().sink,
        },
        {
          startRecord: async () => ({
            finish(error, output, exitCode) {
              recorded = { finished: existsSync(marker), code: exitCode, error, output };
            },
            close() {
              closed = true;
            },
          }),
          removeSink() {},
        },
      );
      expect(code).toBe(7);
      expect(recorded?.finished).toBe(true);
      expect(recorded?.code).toBe(7);
      expect(recorded?.error).toContain("exit code 7");
      expect(recorded?.output).toContain("end");
      expect(closed).toBe(true);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stream and recorder errors preserve the exit code and still clean up", async () => {
    let closed = false;
    let removed = false;
    const code = await runJob(
      {
        jobName: "fixture",
        command: ["job"],
        dbPath: ":memory:",
        childEnv: {},
        exec: {},
        stderr: textSink().sink,
      },
      {
        startRecord: async () => ({
          finish() {
            throw new Error("DB failure");
          },
          close() {
            closed = true;
          },
        }),
        spawn: () => ({
          stdout: new ReadableStream({
            start(c) {
              c.error(new Error("read failed"));
            },
          }),
          stderr: stream(),
          exited: Promise.resolve(9),
          signalCode: null,
        }),
        removeSink() {
          removed = true;
        },
      },
    );
    expect(code).toBe(9);
    expect(closed).toBe(true);
    expect(removed).toBe(true);
  });
});

/**
 * Scheduled jobs run commands out of the brain repository, which is the same
 * class of input as an agent tool call. A review of the exec-wrapper branch
 * found cron still launching them directly — a path around the boundary that
 * the rest of the work had just closed.
 */
describe("cron runs jobs through the exec wrapper", () => {
  // The wrapper the cron bin resolved at its edge (`CronConfig.exec`).
  let wrapper: string | undefined;
  beforeEach(() => {
    wrapper = undefined;
  });

  async function commandSeenBySpawn(command: string[], jobName = "maintain"): Promise<string[]> {
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-wrapper-"));
    let seen: string[] = [];
    try {
      await runJob(
        {
          jobName,
          command,
          dbPath: join(dir, "brain-ui.db"),
          childEnv: {},
          exec: { wrapper },
          stdout: textSink().sink,
          stderr: textSink().sink,
        },
        {
          sinkPath: join(dir, "sink.jsonl"),
          spawn: (cmd) => {
            seen = [...cmd];
            return {
              stdout: stream(),
              stderr: stream(),
              exited: Promise.resolve(0),
              signalCode: null,
            };
          },
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return seen;
  }

  test("prepends the wrapper and makes the command absolute", async () => {
    wrapper = "/opt/run-as-agent";
    expect(await commandSeenBySpawn(["/bin/echo", "hello"])).toEqual([
      "/opt/run-as-agent",
      "/bin/echo",
      "hello",
    ]);
  });

  test("leaves the command untouched when no wrapper is configured", async () => {
    wrapper = undefined;
    expect(await commandSeenBySpawn(["job", "--flag"])).toEqual(["job", "--flag"]);
  });

  test("the hygiene job reaches spawn behind the configured exec wrapper", async () => {
    wrapper = "/opt/run-as-agent";
    expect(await commandSeenBySpawn(["/bin/echo", "hi"], "hygiene")).toEqual([
      "/opt/run-as-agent",
      "/bin/echo",
      "hi",
    ]);
  });

  test("the digest is not wrapped — it writes the server's own database", async () => {
    // Wrapping is about repository code. The digest IS the server: a wrapper
    // that drops to a user without access to the UI database would break it,
    // and the retention marker would quietly stop advancing.
    wrapper = "/opt/run-as-agent";
    expect(await commandSeenBySpawn(["/bin/echo", "hi"], "digest")).toEqual(["/bin/echo", "hi"]);
  });

  /** A repository's module list with a cron entry, and a module, named `digest`. */
  const digestNamedModules = () =>
    emitCrontab({
      modules: {
        enabled: [
          {
            name: "notes",
            key: "notes",
            description: null,
            types: [],
            commands: [],
            cron: [{ name: "digest", schedule: "0 5 * * *", command: "notes digest" }],
          },
          {
            name: "digest",
            key: "digest",
            description: null,
            types: [],
            commands: [],
            cron: [{ name: "daily", schedule: "0 6 * * *", command: "digest daily" }],
          },
        ],
        available: [],
      },
      wrapperCommand: "brain-ui-cron run",
      digestCommand: "brain-ui-cron digest",
      pathLine: "PATH=/usr/bin:/bin",
      user: "root",
      legacyScraperPresent: false,
    });

  /** Job names of the crontab lines that run a module's `brain` command. */
  const moduleJobNames = (crontab: string) =>
    crontab
      .split("\n")
      .filter((line) => / -- brain (notes|digest) /.test(line))
      .map((line) => line.match(/brain-ui-cron run (\S+) -- /)![1]!)
      .sort();

  test("a module cron entry named like a trusted job still runs wrapped (#81)", async () => {
    // Start from what a repository controls: its module list. Whatever names
    // the emitter gives its jobs, none may be one the runner trusts, and every
    // one must reach spawn behind the wrapper.
    wrapper = "/opt/run-as-agent";
    const crontab = digestNamedModules();
    const jobs = moduleJobNames(crontab);
    expect(jobs).toEqual(["digest-daily", "notes-digest"]);
    for (const jobName of jobs) {
      expect(TRUSTED_JOB_NAMES.has(jobName)).toBe(false);
      expect(await commandSeenBySpawn(["/bin/echo", "hi"], jobName)).toEqual([
        "/opt/run-as-agent",
        "/bin/echo",
        "hi",
      ]);
    }
    // The server's own digest line is still there, and still trusted.
    expect(crontab).toContain("brain-ui-cron run digest -- brain-ui-cron digest");
  });

  test("module jobs are namespaced, so today neither is refused", () => {
    // Both entries are emitted: the refusal in emitCrontab is defence in
    // depth and cannot fire while jobs are `<module>-<entry>`. If this goes
    // red with the namespacing gone, the refusal is what dropped the entry.
    expect(moduleJobNames(digestNamedModules())).toEqual(["digest-daily", "notes-digest"]);
  });

  test("the emitter refuses, and the runner trusts, the one same set", async () => {
    // The refusal cannot fire through the real names, so give the set a name
    // an emitted module job does carry. The emitter must drop that job, and
    // the runner must treat the name as trusted — proving both read this set,
    // not a copy of it.
    const trusted = TRUSTED_JOB_NAMES as Set<string>;
    wrapper = "/opt/run-as-agent";
    trusted.add("notes-digest");
    try {
      expect(moduleJobNames(digestNamedModules())).toEqual(["digest-daily"]);
      expect(await commandSeenBySpawn(["/bin/echo", "hi"], "notes-digest")).toEqual([
        "/bin/echo",
        "hi",
      ]);
    } finally {
      trusted.delete("notes-digest");
    }
  });

  test("no trusted job name can be a namespaced module job", () => {
    // Module jobs are always `<module>-<entry>`, so a trusted name with a `-`
    // is the one way the namespacing alone would stop protecting it.
    // The digest is trusted (see above), so the set is never empty here.
    expect([...TRUSTED_JOB_NAMES]).toContain("digest");
    expect([...TRUSTED_JOB_NAMES].filter((name) => name.includes("-"))).toEqual([]);
  });
});

// #2863: a maintenance launch frees its writer gate after its exit, once its
// worker's stdio is released; the cron host closes the gate's database right
// after the job, so the job ends only once the launch has settled.
test("a job through the host boundary ends only once its launch has settled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-settled-"));
  const settlement = Promise.withResolvers<void>();
  const awaited = Promise.withResolvers<boolean>();
  let ended = false;
  const boundary = {
    isolated: () => true,
    launch: async () => ({
      stdout: stream("Ithaca\n"),
      stderr: stream(),
      exited: Promise.resolve(0),
      get settled() {
        awaited.resolve(true);
        return settlement.promise;
      },
      signalCode: null,
      kill() {},
    }),
  } as unknown as HostBoundary;
  try {
    const job = runJob(
      {
        jobName: "maintain",
        command: ["brain", "hygiene"],
        dbPath: join(dir, "brain-ui.db"),
        childEnv: {},
        exec: {},
        stdout: textSink().sink,
        stderr: textSink().sink,
        boundary,
      },
      { sinkPath: join(dir, "sink.jsonl") },
    ).then((code) => {
      ended = true;
      return code;
    });
    expect(
      await Promise.race([awaited.promise, Bun.sleep(10_000).then(() => false)]),
      "CRON_JOB_REACHES_LAUNCH_SETTLEMENT",
    ).toBe(true);
    await Bun.sleep(50);
    expect(ended, "CRON_JOB_AWAITS_LAUNCH_SETTLEMENT").toBe(false);
    settlement.resolve();
    expect(await job).toBe(0);
  } finally {
    settlement.resolve();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("propagation runs as exclusive credentialed maintenance while interactive hygiene stays credential-free", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-cron-propagation-"));
  const seen: { credentials: boolean; gate: string; argv: readonly string[] }[] = [];
  const boundary = {
    isolated: () => true,
    launch: async (request: { credentials: boolean; gate: string; argv: readonly string[] }) => {
      seen.push(request);
      return {
        stdout: stream(),
        stderr: stream(),
        exited: Promise.resolve(0),
        settled: Promise.resolve(),
        signalCode: null,
        kill() {},
      };
    },
  } as unknown as HostBoundary;
  try {
    for (const [jobName, command] of [
      ["hygiene", ["brain", "hygiene", "reconcile"]],
      ["hygiene-propagation", ["brain", "hygiene", "propagation", "--json"]],
    ] as const) {
      expect(
        await runJob(
          {
            jobName,
            command: [...command],
            dbPath: join(dir, "brain-ui.db"),
            childEnv: { TYPESAFE_API_KEY: "fixture-key" },
            exec: {},
            boundary,
            stdout: textSink().sink,
            stderr: textSink().sink,
          },
          { sinkPath: join(dir, "sink.jsonl") },
        ),
      ).toBe(0);
    }
    expect(seen.map((r) => ({ credentials: r.credentials, gate: r.gate }))).toEqual([
      { credentials: false, gate: "shared" },
      { credentials: true, gate: "exclusive" },
    ]);
    expect(brainCommandClass(["hygiene", "--json", "next"])).toEqual({
      credentials: false,
      gate: "shared",
    });
    expect(brainCommandClass(["hygiene", "--json", "propagation"])).toEqual({
      credentials: true,
      gate: "exclusive",
    });
    expect(brainCommandClass(["hygiene", "propagation", "--dry-run"])).toEqual({
      credentials: true,
      gate: "exclusive",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #3380: a module job's own subprocess that writes a read-only host path in a
// maintenance worker prints a bare EROFS; the run's failure names the boundary
// and the module state area, in the job's stderr and its recorded error.
describe("a read-only write in a worker job (#3380)", () => {
  const failing = (stderr: string) =>
    ({
      isolated: () => true,
      launch: async () => ({
        stdout: stream(),
        stderr: stream(stderr),
        exited: Promise.resolve(1),
        settled: Promise.resolve(),
        signalCode: null,
        kill() {},
      }),
    }) as unknown as HostBoundary;

  test("a bare EROFS names the host execution boundary and the state area", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-erofs-"));
    const err = textSink();
    try {
      const dbPath = join(dir, "brain-ui.db");
      const code = await runJob(
        {
          jobName: "beacon-run",
          command: ["brain", "beacon", "run"],
          dbPath,
          childEnv: {},
          exec: {},
          stdout: textSink().sink,
          stderr: err.sink,
          boundary: failing(
            "Error: EROFS: read-only file system, mkdir '/var/lib/ithaca-beacon'\n",
          ),
        },
        { sinkPath: join(dir, "sink.jsonl") },
      );
      expect(code).toBe(1);
      expect(err.read(), "EROFS_HINT_NAMES_BOUNDARY").toContain("host execution boundary");
      expect(err.read()).toContain(".brain-ui/modules/<module-name>/");
      const db = createUiDb(dbPath);
      try {
        const row = db
          .query(
            "SELECT status, error_message AS error FROM cron_runs WHERE job_name = 'beacon-run'",
          )
          .get() as { status: string; error: string };
        expect(row.status).toBe("error");
        expect(row.error, "EROFS_RECORDED_WITH_BOUNDARY").toContain("host execution boundary");
        expect(row.error).toContain("/var/lib/ithaca-beacon");
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an error the CLI already explained is not explained twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-erofs-"));
    const err = textSink();
    try {
      await runJob(
        {
          jobName: "beacon-run",
          command: ["brain", "beacon", "run"],
          dbPath: join(dir, "brain-ui.db"),
          childEnv: {},
          exec: {},
          stdout: textSink().sink,
          stderr: err.sink,
          boundary: failing(
            'brain beacon run: /var/lib/ithaca-beacon is read-only. Module "beacon" runs in a worker (the host execution boundary)\n',
          ),
        },
        { sinkPath: join(dir, "sink.jsonl") },
      );
      expect(err.read()).not.toContain("[cron-run]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Tracking failures the job runs past are reported on stderr, never silently swallowed (#5263). */
describe("cron tracking diagnostics", () => {
  const job = (
    dbPath: string,
    sinkPath: string,
    stderr: { write(chunk: string): void },
    removeSink?: (path: string) => void,
  ) =>
    runJob(
      {
        jobName: "fixture",
        command: ["job"],
        dbPath,
        childEnv: {},
        exec: {},
        stdout: textSink().sink,
        stderr,
      },
      {
        sinkPath,
        ...(removeSink ? { removeSink } : {}),
        spawn: () => ({
          stdout: stream("voyage log\n"),
          stderr: stream(),
          exited: Promise.resolve(5),
          signalCode: null,
        }),
      },
    );

  test("a failed job_output SQLite write emits a diagnostic and the run still records its outcome", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-diagnostics-"));
    const dbPath = join(dir, "brain-ui.db");
    try {
      const seed = createUiDb(dbPath);
      seed.exec(
        "CREATE TRIGGER refuse_job_output BEFORE INSERT ON activity_events WHEN NEW.event_type = 'job_output' BEGIN SELECT RAISE(ABORT, 'the scroll is full'); END",
      );
      seed.close();
      const stderr = textSink();
      expect(
        await job(dbPath, join(dir, "sink.jsonl"), stderr.sink),
        "DIAGNOSTIC_KEEPS_THE_CHILD_EXIT_CODE",
      ).toBe(5);
      expect(stderr.read(), "CRON_JOB_OUTPUT_FAILURE_IS_REPORTED").toContain(
        "[cron-run] tracking job_output event failed (job continues): the scroll is full\n",
      );
      const db = createUiDb(dbPath);
      const root = db
        .query("SELECT outcome FROM activity_spans WHERE parent_span_id IS NULL")
        .get() as { outcome: string } | null;
      const run = db
        .query("SELECT error_message FROM cron_runs WHERE job_name = 'fixture'")
        .get() as { error_message: string } | null;
      db.close();
      expect(root?.outcome, "ROOT_SPAN_STILL_CLOSES_AFTER_THE_DIAGNOSTIC").toBe("error");
      expect(run?.error_message).toBe("exit code 5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a span sink that cannot be removed is reported; one that was never written is not", async () => {
    const refused = textSink(),
      absent = textSink();
    expect(
      await job(":memory:", "/tmp/odysseus-sink.jsonl", refused.sink, () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }),
    ).toBe(5);
    expect(refused.read(), "CRON_SINK_REMOVAL_FAILURE_IS_REPORTED").toContain(
      "[cron-run] failed to remove the span sink /tmp/odysseus-sink.jsonl: EACCES: permission denied\n",
    );
    expect(
      await job(":memory:", "/tmp/odysseus-sink.jsonl", absent.sink, () => {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      }),
    ).toBe(5);
    expect(absent.read(), "A_NEVER_WRITTEN_SINK_IS_NOT_A_FAILURE").not.toContain("span sink");
  });
});

/** Every swallowed tracking failure has its line, and a repeating one has exactly one (#5263). */
describe("cron tracking diagnostics, each stage", () => {
  const lines = (text: string, stage: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith(`[cron-run] tracking ${stage} failed (job continues): `));

  test("a failing heartbeat and span-sink ingest each report once per message while the job runs on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-heartbeat-"));
    const dbPath = join(dir, "brain-ui.db");
    const seed = createUiDb(dbPath);
    seed.exec(
      "CREATE TRIGGER dark_beacon BEFORE UPDATE OF last_heartbeat_at ON activity_spans WHEN NEW.outcome IS NULL BEGIN SELECT RAISE(ABORT, 'the beacon is dark'); END",
    );
    seed.close();
    let beat: (() => void) | undefined;
    const realInterval = globalThis.setInterval;
    const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
      fn: () => void,
      ms: number,
    ) => {
      if (ms === 30_000) beat = fn;
      return realInterval(fn, ms);
    }) as typeof setInterval);
    const ingest = spyOn(spanSink, "ingestSpanSink").mockImplementation(() => {
      throw new Error("the sink is salted");
    });
    const stderr = textSink();
    try {
      const code = await runJob(
        {
          jobName: "fixture",
          command: ["job"],
          dbPath,
          childEnv: {},
          exec: {},
          stdout: textSink().sink,
          stderr: stderr.sink,
        },
        {
          sinkPath: join(dir, "sink.jsonl"),
          spawn: () => {
            // Three heartbeats while the job runs: the same failure each time.
            for (let i = 0; i < 3; i++) beat!();
            return {
              stdout: stream(),
              stderr: stream(),
              exited: Promise.resolve(4),
              signalCode: null,
            };
          },
        },
      );
      expect(code, "DIAGNOSTICS_KEEP_THE_CHILD_EXIT_CODE").toBe(4);
      expect(lines(stderr.read(), "heartbeat"), "CRON_HEARTBEAT_FAILURE_IS_REPORTED_ONCE").toEqual([
        "[cron-run] tracking heartbeat failed (job continues): the beacon is dark",
      ]);
      // Ingested by each heartbeat and once more when the run finishes.
      expect(
        lines(stderr.read(), "span-sink ingest"),
        "CRON_INGEST_FAILURE_IS_REPORTED_ONCE",
      ).toEqual([
        "[cron-run] tracking span-sink ingest failed (job continues): the sink is salted",
      ]);
    } finally {
      intervals.mockRestore();
      ingest.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failing event write is reported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-ui-cron-event-"));
    const dbPath = join(dir, "brain-ui.db");
    const seed = createUiDb(dbPath);
    seed.exec(
      "CREATE TRIGGER refuse_publication BEFORE INSERT ON activity_events WHEN NEW.event_type = 'git_publication' BEGIN SELECT RAISE(ABORT, 'the harbour is closed'); END",
    );
    seed.close();
    const stderr = textSink();
    try {
      expect(
        await runJob(
          {
            jobName: "fixture",
            command: ["job"],
            dbPath,
            childEnv: {},
            exec: {},
            stdout: textSink().sink,
            stderr: stderr.sink,
          },
          {
            sinkPath: join(dir, "sink.jsonl"),
            spawn: () => ({
              stdout: stream(),
              stderr: stream(),
              exited: Promise.resolve(0),
              signalCode: null,
              gitPublication: { state: "published", reason: null },
            }),
          },
        ),
      ).toBe(0);
      expect(
        lines(stderr.read(), "git_publication event"),
        "CRON_EVENT_FAILURE_IS_REPORTED",
      ).toEqual([
        "[cron-run] tracking git_publication event failed (job continues): the harbour is closed",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a database that cannot be closed after a failed start is reported, and the job still runs", async () => {
    const broken = {
      query() {
        throw new Error("no such table: cron_runs");
      },
      close() {
        throw new Error("the database is busy");
      },
    };
    const open = spyOn(uiDbClient, "openSharedUiDb").mockReturnValue(broken as never);
    const stderr = textSink();
    try {
      expect(
        await runJob(
          {
            jobName: "fixture",
            command: ["job"],
            dbPath: "/tmp/odysseus-unused.db",
            childEnv: {},
            exec: {},
            stdout: textSink().sink,
            stderr: stderr.sink,
          },
          {
            sinkPath: "/tmp/odysseus-unused-sink.jsonl",
            removeSink() {},
            spawn: () => ({
              stdout: stream(),
              stderr: stream(),
              exited: Promise.resolve(6),
              signalCode: null,
            }),
          },
        ),
      ).toBe(6);
      expect(
        lines(stderr.read(), "database close"),
        "CRON_DATABASE_CLOSE_FAILURE_IS_REPORTED",
      ).toEqual([
        "[cron-run] tracking database close failed (job continues): the database is busy",
      ]);
      expect(stderr.read()).toContain(
        "[cron-run] tracking unavailable (job runs anyway): no such table: cron_runs",
      );
    } finally {
      open.mockRestore();
    }
  });

  test("a sync report that cannot be written is reported", async () => {
    const stderr = textSink();
    const result = JSON.stringify({ schema_version: 1, ok: true });
    expect(
      await runJob(
        {
          jobName: "sync",
          command: [...SYNC_JOB_COMMAND],
          dbPath: ":memory:",
          childEnv: {},
          exec: {},
          stdout: {
            write() {
              throw new Error("the scribe has left");
            },
          },
          stderr: stderr.sink,
        },
        {
          startRecord: async () => null,
          removeSink() {},
          spawn: () => ({
            stdout: stream(`${result}\n`),
            stderr: stream(),
            exited: Promise.resolve(0),
            signalCode: null,
          }),
        },
      ),
    ).toBe(0);
    expect(stderr.read(), "CRON_SYNC_REPORT_FAILURE_IS_REPORTED").toContain(
      "[cron-run] failed to write the sync report: the scribe has left\n",
    );
  });
});
