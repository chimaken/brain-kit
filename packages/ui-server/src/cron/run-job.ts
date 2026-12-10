/**
 * Execute one container-cron job while recording its status and activity.
 * Tracking is fail-open: database or activity failures never prevent the job
 * from running, and the wrapper always returns the child's exit code.
 */
import { closeSync, existsSync, openSync, unlinkSync } from "fs";

import { ingestSpanSink } from "../activity/span-sink.js";
import { createActivityStore } from "../activity/store.js";
import { openSharedUiDb } from "../db/client.js";
import { startCronSpan } from "./activity.js";
import { recordCronRun } from "./scheduler.js";
import type { ExecWrapperConfig } from "@schlessera/brain-ui-sdk/server";
import { isSyncJob, TRUSTED_JOB_NAMES } from "./emit.js";
import type { MaintenanceGitPublication } from "../brain/maintenance-git-publication.js";
import { cronJobClass, type HostBoundary } from "../brain/host-boundary.js";
import { parseSyncResult, syncActivityAttrs, syncMessage } from "../brain/sync-result.js";
import { execWrapperSpawnOptions } from "@schlessera/brain-ui-sdk/internal";
import type { JobRepositories } from "./job-repositories.js";
import {
  githubRepositoryOf,
  startModuleGitHubRelay,
  type ModuleGitHubRelay,
  type ModuleGitHubRelayOptions,
} from "../github/module-relay.js";
import { wrapCommand } from "@schlessera/brain-ui-sdk/server";

/** Tail of stderr retained for the cron_runs error row. */
export const STDERR_TAIL_CHARS = 2_000;
/** Tail of combined stdout/stderr retained as the job_output activity event. */
export const OUTPUT_TAIL_CHARS = 8_000;
/**
 * What a worker job's failure says when its output shows a read-only write
 * (#3380). The worker's host, homes and XDG state are read-only or per-run;
 * a bare `EROFS` from a module's own subprocess does not say so.
 */
const READ_ONLY_BOUNDARY_HINT =
  "the job wrote to a read-only path: it runs in a maintenance worker (the host execution boundary), where only the brain is writable and kept. " +
  "A module keeps durable state in .brain-ui/modules/<module-name>/ (CommandContext.stateDir()).";

/** A read-only write in the job's own stderr that nothing above it already explained. */
function readOnlyWithoutBoundary(stderr: string): boolean {
  return (
    /\bEROFS\b|read-only file system/i.test(stderr) && !stderr.includes("host execution boundary")
  );
}

/** The host refused a job before starting it, such as for a repository the operator has not allowed (#3380). */
class JobRefusedError extends Error {}

/** Heartbeat cadence, comfortably inside the activity store's stale threshold. */
const HEARTBEAT_MS = 30_000;
/** Child-visible path where span-sink JSONL may be appended. */
export const SPAN_SINK_ENV = "BRAIN_ACTIVITY_SPAN_SINK";
/**
 * The most stdout the `sync` job's result may hold. Past it the output is
 * passed through as it arrives and no result is read from it.
 */
const SYNC_RESULT_MAX_CHARS = 8_000_000;

interface TextSink {
  write(text: string): unknown;
}

interface SpawnedJob {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  /** A maintenance launch's own settlement (`StreamingExecution.settled`), after its exit and output. */
  settled?: Promise<void>;
  signalCode: string | null;
  /** Host-owned publication status, not parsed from worker stdout. */
  readonly gitPublication?: MaintenanceGitPublication;
}

interface RunRecorder {
  /** `attrs` join the root span's own on its terminal write. */
  finish(
    error: string | undefined,
    output: string,
    exitCode: number,
    attrs?: Record<string, string>,
  ): void;
  /** One event on the run's root span; fail-open. */
  event?(type: string, payload: unknown): void;
  close(): void;
}

interface RunJobOptions {
  jobName: string;
  command: string[];
  dbPath: string;
  childEnv: Record<string, string | undefined>;
  /** The exec wrapper, resolved once at the cron bin's edge (`CronConfig.exec`). */
  exec: ExecWrapperConfig;
  /** The brain: a repository job's working directory. */
  brainPath?: string;
  /** @internal The host execution boundary (#1648): repository jobs run in maintenance workers while it holds. */
  boundary?: HostBoundary;
  /**
   * @internal Decide and fetch the repositories a worker job may read (#3380),
   * before it launches. A refusal fails the run without starting the job.
   */
  repositories?: (jobName: string, command: readonly string[]) => Promise<JobRepositories>;
  /**
   * @internal The module GitHub relay (#4259): a job granted GitHub
   * repositories reaches their API through a per-run host relay that holds
   * this credential and allows only these writes.
   */
  githubRelay?: Pick<ModuleGitHubRelayOptions, "token" | "writes" | "fetch" | "origin"> & {
    /** Entries of BRAIN_UI_MODULE_GITHUB_WRITES that enable nothing; named on each run that gets a relay. */
    invalid?: readonly string[];
  };
  stdout?: TextSink;
  stderr?: TextSink;
}

interface RunJobDependencies {
  spawn?: (
    command: string[],
    options: {
      stdin: "inherit";
      stdout: "pipe";
      stderr: "pipe";
      env: Record<string, string | undefined>;
      cwd?: string;
    },
  ) => SpawnedJob;
  sinkPath?: string;
  startRecord?: (
    name: string,
    sinkPath: string,
    command: string[],
    dbPath: string,
    stderr: TextSink,
  ) => Promise<RunRecorder | null>;
  removeSink?: (path: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeLine(sink: TextSink, text: string): void {
  // The diagnostic channel itself failed: there is nowhere left to report it.
  try {
    sink.write(`${text}\n`);
  } catch {
    /* Logging cannot stop the job. */
  }
}

/**
 * Report a tracking failure the job runs past (#5263), once per stage and
 * message, so a failure that repeats every heartbeat cannot flood the log.
 * Reporting never changes what the failure does to the run.
 */
function trackingDiagnostics(stderr: TextSink): (stage: string, error: unknown) => void {
  const reported = new Set<string>();
  return (stage, error) => {
    const line = `[cron-run] tracking ${stage} failed (job continues): ${messageOf(error)}`;
    if (reported.has(line)) return;
    reported.add(line);
    writeLine(stderr, line);
  };
}

/** Forward a stream verbatim while exposing decoded chunks for tail capture. */
async function teeStream(
  stream: ReadableStream<Uint8Array>,
  sink: TextSink,
  onText: (text: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let forwarding = true;
  const forward = async (text: string) => {
    onText(text);
    if (!forwarding) return;
    try {
      await sink.write(text);
    } catch {
      forwarding = false;
    }
  };
  for await (const chunk of stream) {
    await forward(decoder.decode(chunk, { stream: true }));
  }
  const trailing = decoder.decode();
  if (trailing) await forward(trailing);
}

/**
 * A stdout sink that holds what the sync job prints until it has exited, so
 * the result can be read whole. Past {@link SYNC_RESULT_MAX_CHARS} it writes
 * everything through and `release` returns null: nothing is read from it.
 */
function holdStdout(sink: TextSink): TextSink & { release(): string | null } {
  let held = "";
  let passthrough = false;
  return {
    write(text: string) {
      if (passthrough) return sink.write(text);
      held += text;
      if (held.length <= SYNC_RESULT_MAX_CHARS) return undefined;
      passthrough = true;
      const out = held;
      held = "";
      return sink.write(out);
    },
    release: () => (passthrough ? null : held),
  };
}

/** Keep the last `cap` characters, never the head. */
function appendTail(current: string, text: string, cap: number): string {
  return (current + text).slice(-cap);
}

async function startRecord(
  name: string,
  sinkPath: string,
  command: string[],
  dbPath: string,
  stderr: TextSink,
): Promise<RunRecorder | null> {
  let db: ReturnType<typeof openSharedUiDb> | undefined;
  const trackingFailed = trackingDiagnostics(stderr);
  try {
    db = openSharedUiDb(dbPath);
    const openedDb = db;
    const record = recordCronRun(db, name);
    const store = createActivityStore(db, { writer: `cron:${process.pid}` });
    const { runId, rootSpanId } = startCronSpan(db, store, name);

    let sinkOffset = 0;
    const ingest = () => {
      try {
        const result = ingestSpanSink(
          store,
          sinkPath,
          { runId, rootSpanId, jobName: name },
          sinkOffset,
        );
        sinkOffset = result.offset;
      } catch (error) {
        // Sink lines are best-effort enrichment.
        trackingFailed("span-sink ingest", error);
      }
    };

    const heartbeat = setInterval(() => {
      try {
        store.heartbeat(rootSpanId);
      } catch (error) {
        // Tracking remains fail-open after startup too.
        trackingFailed("heartbeat", error);
      }
      ingest();
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    return {
      event(type, payload) {
        try {
          store.appendEvent(rootSpanId, type, payload);
        } catch (error) {
          trackingFailed(`${type} event`, error);
        }
      },
      finish(error, output, exitCode, attrs) {
        record.finish(error);
        try {
          ingest();
          if (output) {
            try {
              store.appendEvent(rootSpanId, "job_output", output, undefined, OUTPUT_TAIL_CHARS);
            } catch (error) {
              // Output capture is enrichment; never fail a run over it.
              trackingFailed("job_output event", error);
            }
          }
          store.endSpan(rootSpanId, {
            outcome: error === undefined ? "success" : "error",
            reason: error,
            attrs: {
              ...attrs,
              "cron.command": command.join(" "),
              "cron.exit_code": exitCode,
            },
          });
          store.cascadeClose(runId, "cancelled", "job finished");
          store.rollupRun(runId);
        } catch (error) {
          writeLine(stderr, `[cron-run] failed to close activity span: ${messageOf(error)}`);
        } finally {
          clearInterval(heartbeat);
        }
      },
      close() {
        clearInterval(heartbeat);
        openedDb.close();
      },
    };
  } catch (error) {
    try {
      db?.close();
    } catch (closeError) {
      trackingFailed("database close", closeError);
    }
    writeLine(stderr, `[cron-run] tracking unavailable (job runs anyway): ${messageOf(error)}`);
    return null;
  }
}

/** Run a job as argv (never through a shell) and return its exact exit code. */
export async function runJob(
  options: RunJobOptions,
  dependencies: RunJobDependencies = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const sinkPath =
    dependencies.sinkPath ?? `/tmp/brain-activity-sink-${process.pid}-${Date.now()}.jsonl`;
  const beginRecord = dependencies.startRecord ?? startRecord;
  let recorder: RunRecorder | null = null;
  try {
    recorder = await beginRecord(
      options.jobName,
      sinkPath,
      options.command,
      options.dbPath,
      stderr,
    );
  } catch (error) {
    writeLine(stderr, `[cron-run] tracking unavailable (job runs anyway): ${messageOf(error)}`);
  }

  let exitCode: number;
  let errorMessage: string | undefined;
  let outputTail = "";
  // The base `sync` job, and only it, prints a sync result (#290): held here,
  // read, and logged as its readable report. Any other job's stdout, and a
  // sync line someone wrote by hand, is passed through untouched.
  const syncJob = isSyncJob(options.jobName, options.command);
  const held = syncJob ? holdStdout(stdout) : null;
  let spanAttrs: Record<string, string> | undefined = syncJob ? syncActivityAttrs(null) : undefined;

  // A job's module GitHub relay (#4259) lives exactly as long as its run.
  let githubRelay: ModuleGitHubRelay | undefined;
  try {
    const spawn =
      dependencies.spawn ?? ((command, spawnOptions) => Bun.spawn(command, spawnOptions));
    // Through the exec wrapper like every other child. A scheduled job runs a
    // command out of the brain repository, which makes it the same class of
    // input as an agent tool call — and the recorder around it stays outside
    // the wrapper, because it writes the server's own database.
    //
    // Except for the trusted jobs below, which ARE the server: the digest
    // opens and writes the UI database, so running it as a user that dropped
    // out of reach of that database breaks it. Wrapping is about repository
    // code, and the digest is not repository code.
    //
    // Trust is matched by NAME, which is only safe because the repository
    // cannot produce one: `emitCrontab` refuses a module job whose name is
    // in TRUSTED_JOB_NAMES (#81), and module jobs are namespaced
    // `<module>-<entry>` on top of that.
    //
    // A repository job runs with the brain as its working directory; the
    // crontab line itself starts outside the brain (#1648), so no Bun
    // configuration the brain holds loads into this runner. While the host
    // execution boundary holds, the job runs in a maintenance worker instead
    // of a host process, holding the writer gate as its class requires.
    const trusted = TRUSTED_JOB_NAMES.has(options.jobName);
    const cronExec = trusted ? {} : options.exec;
    const env = { ...options.childEnv, [SPAN_SINK_ENV]: sinkPath };
    let proc: SpawnedJob;
    const inWorker = !trusted && Boolean(options.boundary?.isolated());
    if (inWorker && options.boundary) {
      const access =
        !syncJob && options.repositories
          ? await options.repositories(options.jobName, options.command)
          : undefined;
      for (const note of access?.notes ?? [])
        writeLine(stderr, `[cron-run] ${options.jobName}: ${note}`);
      if (access && !access.ok) throw new JobRefusedError(access.reason);
      // The sink is the one host file the job may append to.
      closeSync(openSync(sinkPath, "a", 0o600));
      // Its granted GitHub repositories' API, through a per-run host relay (#4259).
      const githubRepositories = access?.ok
        ? access.repositories
            .map((repository) => githubRepositoryOf(repository.url))
            .filter((name): name is string => name !== null)
        : [];
      if (githubRepositories.length && options.githubRelay) {
        if (options.githubRelay.invalid?.length)
          writeLine(
            stderr,
            `[cron-run] ${options.jobName}: BRAIN_UI_MODULE_GITHUB_WRITES ignores invalid entries (expected https://github.com/<owner>/<repo>#issue_comment or #issue_state): ${options.githubRelay.invalid.join(", ")}`,
          );
        const { invalid: _invalid, ...relayOptions } = options.githubRelay;
        githubRelay = startModuleGitHubRelay({
          ...relayOptions,
          repositories: githubRepositories,
          // Each write reaches the run's own output too, so it is recorded even where Activity tracking is unavailable.
          observe: (write) => {
            writeLine(
              stderr,
              `[cron-run] ${options.jobName}: github_write ${write.operation} ${write.repository}#${write.number} status ${write.status}`,
            );
            recorder?.event?.("github_write", write);
          },
        });
      }
      proc = await options.boundary.launch({
        argv: options.command,
        env,
        ...cronJobClass(options.jobName),
        purpose: `cron ${options.jobName}`,
        writeFiles: [sinkPath],
        ...(syncJob ? { sync: true } : {}),
        ...(access?.ok && access.repositories.length ? { repositories: access.repositories } : {}),
        ...(githubRelay ? { githubRelay: githubRelay.dir } : {}),
      });
    } else {
      proc = spawn(wrapCommand(options.command, cronExec.wrapper), {
        stdin: "inherit",
        stdout: "pipe",
        stderr: "pipe",
        env,
        // A brain that is not there leaves the job where the runner started, as before.
        ...(!trusted && options.brainPath && existsSync(options.brainPath)
          ? { cwd: options.brainPath }
          : {}),
        ...execWrapperSpawnOptions(cronExec.wrapper),
      });
    }

    let stderrTail = "";
    let stdoutTail = "";
    const outcomes = await Promise.allSettled([
      teeStream(proc.stdout, held ?? stdout, (text) => {
        if (held) stdoutTail = appendTail(stdoutTail, text, OUTPUT_TAIL_CHARS);
        else outputTail = appendTail(outputTail, text, OUTPUT_TAIL_CHARS);
      }),
      teeStream(proc.stderr, stderr, (text) => {
        stderrTail = appendTail(stderrTail, text, STDERR_TAIL_CHARS);
        outputTail = appendTail(outputTail, text, OUTPUT_TAIL_CHARS);
      }),
      proc.exited,
    ]);
    // The launch frees its writer gate only once its worker's stdio is
    // released (#2863); the host's database closes right after this job.
    await proc.settled;
    const publication = proc.gitPublication;
    if (publication) {
      spanAttrs = { ...spanAttrs, "maintenance.git_publication": JSON.stringify(publication) };
      recorder?.event?.("git_publication", publication);
      if (publication.state === "discarded") {
        const notice = `git_publication_discarded: ${publication.reason}`;
        writeLine(stderr, `[cron-run] ${notice}`);
        outputTail = appendTail(outputTail, notice + "\n", OUTPUT_TAIL_CHARS);
        // A complete, successful process with no usable report did not prove
        // packing publication. Keep its exit code, but record the host failure.
        if (publication.reason?.startsWith("maintenance_report_")) errorMessage = notice;
      }
    }
    for (const outcome of outcomes.slice(0, 2)) {
      if (outcome.status === "rejected") {
        writeLine(stderr, `[cron-run] output capture failed: ${messageOf(outcome.reason)}`);
      }
    }
    if (held) {
      const text = held.release();
      const result = text === null ? null : parseSyncResult(text);
      const readable = result ? `${syncMessage(result)}\n` : (text ?? "");
      if (readable) {
        try {
          await stdout.write(readable);
        } catch (error) {
          writeLine(stderr, `[cron-run] failed to write the sync report: ${messageOf(error)}`);
        }
      }
      // Past the cap it was written as it came; its tail still belongs in the record.
      outputTail = appendTail(outputTail, text === null ? stdoutTail : readable, OUTPUT_TAIL_CHARS);
      spanAttrs = syncActivityAttrs(result);
    }
    const child = outcomes[2]!;
    if (child.status === "rejected") throw child.reason;
    exitCode = child.value;
    if (exitCode !== 0) {
      const cause = proc.signalCode ? `killed by ${proc.signalCode}` : `exit code ${exitCode}`;
      const trimmedTail = stderrTail.trim();
      errorMessage = trimmedTail ? `${cause}; stderr tail: ${trimmedTail}` : cause;
      if (inWorker && readOnlyWithoutBoundary(stderrTail)) {
        writeLine(stderr, `[cron-run] ${options.jobName}: ${READ_ONLY_BOUNDARY_HINT}`);
        outputTail = appendTail(
          outputTail,
          `[cron-run] ${READ_ONLY_BOUNDARY_HINT}\n`,
          OUTPUT_TAIL_CHARS,
        );
        errorMessage = `${READ_ONLY_BOUNDARY_HINT} (${errorMessage})`;
      }
    }
  } catch (error) {
    errorMessage = messageOf(error);
    if (error instanceof JobRefusedError) {
      exitCode = 1;
      writeLine(stderr, `[cron-run] ${options.jobName} refused: ${errorMessage}`);
    } else {
      exitCode = 127;
      writeLine(stderr, `[cron-run] failed to start job command: ${errorMessage}`);
    }
  }

  try {
    await githubRelay?.stop();
  } catch (error) {
    writeLine(stderr, `[cron-run] failed to stop the module GitHub relay: ${messageOf(error)}`);
  }

  if (recorder) {
    try {
      recorder.finish(errorMessage, outputTail.trim(), exitCode, spanAttrs);
    } catch (error) {
      writeLine(stderr, `[cron-run] failed to record run outcome: ${messageOf(error)}`);
    } finally {
      try {
        recorder.close();
      } catch (error) {
        writeLine(stderr, `[cron-run] failed to close tracking: ${messageOf(error)}`);
      }
    }
  }

  try {
    (dependencies.removeSink ?? unlinkSync)(sinkPath);
  } catch (error) {
    // Never emitted, or already gone, is the normal case; anything else is not.
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT")
      writeLine(
        stderr,
        `[cron-run] failed to remove the span sink ${sinkPath}: ${messageOf(error)}`,
      );
  }

  return exitCode;
}
