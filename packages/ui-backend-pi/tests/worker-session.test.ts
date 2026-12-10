import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import {
  mkdtempSync,
  mkdirSync,
  linkSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough, Readable, Writable } from "node:stream";
import * as worker from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";
import { createPiBackend } from "../src/backend.js";
import { openPiWorkerSession } from "../src/worker-session.js";
import { getPiHistory } from "../src/history.js";
import { savePiSession } from "../src/session-storage.js";
import {
  PI_PIPE_MAX_BYTES,
  PI_WORKER_STATE,
  sendPipe,
  sessionReserveBytes,
  SessionTooLargeError,
} from "../src/worker-protocol.js";

const ID = "11111111-1111-4111-8111-111111111111";
const MiB = 1024 * 1024;
let root: string, brain: string, sessionDir: string, previousAgentDir: string | undefined;
let launch: ReturnType<typeof spyOn>, probe: ReturnType<typeof spyOn>;
let receivedInit: any, overflow: boolean, publicationFailure: boolean;
const children: Array<() => void> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-session-bound-"));
  brain = join(root, "brain");
  sessionDir = join(root, "sessions");
  mkdirSync(brain);
  mkdirSync(sessionDir);
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  receivedInit = undefined;
  overflow = false;
  publicationFailure = false;
  probe = spyOn(worker.workerHostBoundary, "probe").mockReturnValue({ ok: true });
  launch = spyOn(worker, "launchAgentWorkerAsync").mockImplementation(async () => {
    const stdout = new PassThrough(),
      stderr = new PassThrough();
    const exited = Promise.withResolvers<number>();
    const stop = () => {
      stdout.end();
      stderr.end();
      if (publicationFailure)
        exited.reject(new Error("stale maintenance output: workspaces/shared.md"));
      else exited.resolve(0);
    };
    children.push(stop);
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(String(chunk));
        if (message.type === "init") {
          receivedInit = message;
          sendPipe(stdout, { type: "ready", sessionId: message.sessionId, levels: [], cost: 0 });
        } else if (message.type === "prompt") {
          if (overflow) {
            // Exercise the same bounded sender and typed error frame as the worker.
            try {
              sendPipe(stdout, {
                type: "snapshot",
                entries: [{ text: "x".repeat(PI_PIPE_MAX_BYTES) }],
              });
            } catch (error) {
              if (!(error instanceof SessionTooLargeError)) throw error;
              sendPipe(stdout, {
                type: "error",
                message: error.message,
                errorClass: error.errorClass,
              });
            }
          } else sendPipe(stdout, { type: "done", cost: 0 });
        }
        callback();
      },
    });
    return {
      stdin,
      stdout,
      stderr,
      exited: exited.promise,
      kill: stop,
      limitReport: () => ({ hits: [], fatal: false }),
      released: async () => {},
    } as unknown as ReturnType<typeof worker.launchAgentWorker>;
  });
});
afterEach(() => {
  for (const stop of children.splice(0)) stop();
  launch.mockRestore();
  probe.mockRestore();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(root, { recursive: true, force: true });
});
function save(bytes: number) {
  savePiSession(sessionDir, ID, [
    { type: "session", version: 3, id: ID, cwd: brain, timestamp: "2026-07-12T00:00:00.000Z" },
    {
      type: "message",
      id: "odysseus",
      parentId: null,
      timestamp: "2026-07-12T00:00:00.000Z",
      message: { role: "user", content: "x".repeat(bytes), timestamp: 0 },
    },
  ]);
}
async function turn(sessionId: string | null = ID) {
  const frames: ServerMessage[] = [];
  await createPiBackend({ brainPath: brain, sessionDir }).startTurn({
    sessionId: sessionId ?? undefined,
    prompt: "Return to Ithaca",
    signal: new AbortController().signal,
    bridge: {
      emit: (frame) => frames.push(frame),
      requestPermission: async () => ({ behavior: "allow" }),
    },
  });
  return frames;
}
function terminal(frames: ServerMessage[]) {
  const results = frames.filter((f) => f.type === "result");
  expect(results).toHaveLength(1);
  return results[0]!;
}
test("Pi child overrides inherited agent directory while parent settings and copied state stay unchanged", async () => {
  const parentDir = process.env.PI_CODING_AGENT_DIR!;
  mkdirSync(parentDir);
  const settings = JSON.stringify({ retry: { enabled: false } });
  writeFileSync(join(parentDir, "settings.json"), settings);
  expect(terminal(await turn(null))).toMatchObject({ outcome: "success" });
  expect(
    launch.mock.calls[0]![0].env.PI_CODING_AGENT_DIR,
    "PI_CHILD_OVERRIDES_INHERITED_AGENT_DIRECTORY",
  ).toBe(PI_WORKER_STATE);
  expect(process.env.PI_CODING_AGENT_DIR).toBe(parentDir);
  expect(receivedInit.agentFiles["settings.json"]).toBe(settings);
  expect(readFileSync(join(parentDir, "settings.json"), "utf8")).toBe(settings);
});
for (const bytes of [17 * MiB, 13 * MiB])
  test(`oversized session refuses before any worker launch (${bytes})`, async () => {
    save(bytes);
    await expect(
      openPiWorkerSession(
        { brainPath: brain },
        sessionDir,
        {
          caps: {
            askUser: false,
            askUserList: false,
            askUserRank: false,
            location: false,
            activity: false,
            mask: false,
          },
        },
        undefined,
        ID,
      ),
    ).rejects.toMatchObject({ errorClass: "session_too_large" });
    expect(launch).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(terminal(await turn())).toMatchObject({
      outcome: "error",
      failure: { errorClass: "session_too_large" },
    });
    expect(launch).not.toHaveBeenCalled();
  });
test("near-bound session with its growth reserve still runs", async () => {
  save(12 * MiB);
  expect(terminal(await turn())).toMatchObject({ outcome: "success" });
  expect(launch).toHaveBeenCalledTimes(1);
  const bytes = Buffer.byteLength(JSON.stringify(receivedInit) + "\n");
  expect(bytes).toBeGreaterThan(12 * MiB);
  expect(bytes + sessionReserveBytes(bytes)).toBeLessThan(PI_PIPE_MAX_BYTES);
});
for (const bytes of [6 * MiB, 10 * MiB])
  test(`resumed state observation and agent note share the unchanged admission payload (${bytes})`, async () => {
    save(bytes);
    const result = terminal(await turn());
    const { sandboxNote, ...admissionInput } = receivedInit;
    const payloadBytes = Buffer.byteLength(JSON.stringify(admissionInput) + "\n");
    const usedBytes = payloadBytes + sessionReserveBytes(payloadBytes);
    expect(result, "PI_STATE_ROOM_FROM_ADMISSION_INPUT").toHaveProperty("stateRoom", {
      usedBytes,
      allowanceBytes: 16 * MiB,
      observedAt: expect.any(Number),
    });
    expect(sandboxNote.includes("This conversation is nearing its saved-state limit:")).toBe(
      bytes === 10 * MiB,
    );
    if (bytes === 10 * MiB)
      expect(sandboxNote).toContain(
        "Continue in a new conversation before it is full. This one stays available.",
      );
    expect(launch).toHaveBeenCalledTimes(1);
  });
test("initialization size includes native settings and UTF-8 bytes", async () => {
  save(1);
  mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
  writeFileSync(
    join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
    JSON.stringify({ text: "Ω".repeat(7 * MiB) }),
  );
  expect(terminal(await turn())).toMatchObject({ failure: { errorClass: "session_too_large" } });
  expect(launch).not.toHaveBeenCalled();
  const fresh = await turn(null);
  expect(fresh).toHaveLength(1);
  expect(fresh[0]).toMatchObject({ type: "error", failure: { errorClass: "session_too_large" } });
  expect(launch).not.toHaveBeenCalled();
});
test("snapshot overflow reaches the terminal TurnFailure", async () => {
  save(1);
  overflow = true;
  const result = terminal(await turn());
  expect(result).toMatchObject({ outcome: "error", failure: { errorClass: "session_too_large" } });
  expect(result.stateRoom).toBeUndefined();
  expect(launch).toHaveBeenCalledTimes(1);
});
test("turn-temp promotion preserves native answer bytes and reloads promoted UI links (#2049)", async () => {
  const turnId = "0b7e3c1a-4f2d-4c6b-8a9e-1d2c3b4a5f60";
  const answer =
    "The voyage report is [ready](/tmp/brain-worker-scratch/report.pdf). Not [this](/tmp/brain-worker-scratch/pi-state/auth.json).";
  // Stands in for the worker's private /tmp, as the server holds it (#1703).
  const tmp = mkdtempSync(join(tmpdir(), "pi-turn-temp-"));
  children.push(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
  writeFileSync(join(brain, ".gitignore"), ".brain/scratch/\n");
  const scratchReader = createFixtureWorkerStartupView(brain);
  children.push(() => {
    void scratchReader.cleanup();
  });
  let closed = 0;
  launch.mockImplementation((input: worker.WorkerLaunch) => {
    const stdout = new PassThrough(),
      stderr = new PassThrough();
    const exited = Promise.withResolvers<number>();
    const stop = () => {
      stdout.end();
      stderr.end();
      if (publicationFailure)
        exited.reject(new Error("stale maintenance output: workspaces/shared.md"));
      else exited.resolve(0);
    };
    children.push(stop);
    expect(input.turnTempBytes).toBe(worker.DEFAULT_TURN_TEMP_BYTES);
    expect(worker.processStateLedger().turnTempHeld).toBe(worker.DEFAULT_TURN_TEMP_BYTES);
    let sessionId = "";
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(String(chunk));
        if (message.type === "init") {
          sessionId = message.sessionId;
          sendPipe(stdout, { type: "ready", sessionId, levels: [], cost: 0 });
        } else if (message.type === "prompt") {
          // What a real worker's write to $BRAIN_WORKER_SCRATCH lands on: its private /tmp.
          mkdirSync(join(tmp, "brain-worker-scratch"), { recursive: true });
          writeFileSync(
            join(tmp, "brain-worker-scratch/report.pdf"),
            "Odysseus: the voyage report.",
          );
          mkdirSync(join(tmp, "brain-worker-scratch/pi-state"));
          writeFileSync(join(tmp, "brain-worker-scratch/pi-state/auth.json"), "{}");
          sendPipe(stdout, {
            type: "snapshot",
            entries: [
              {
                type: "session",
                version: 3,
                id: sessionId,
                cwd: brain,
                timestamp: "2026-07-12T00:00:00.000Z",
              },
              {
                type: "message",
                id: "u1",
                parentId: null,
                timestamp: "2026-07-12T00:00:00.000Z",
                message: { role: "user", content: "Report?", timestamp: 0 },
              },
              {
                type: "message",
                id: "a1",
                parentId: "u1",
                timestamp: "2026-07-12T00:00:01.000Z",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: answer }],
                  model: "odysseus-1",
                  stopReason: "stop",
                  timestamp: 1,
                  usage: {
                    input: 1,
                    output: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                },
              },
            ],
          });
          sendPipe(stdout, { type: "done", cost: 0 });
        }
        callback();
      },
    });
    return {
      stdin,
      stdout,
      stderr,
      exited: exited.promise,
      kill: stop,
      limitReport: () => ({ hits: [], fatal: false }),
      released: async () => {},
      turnTemp: {
        root: tmp,
        space: () => ({ total: 0, free: 0 }),
        closeAsync: async () => {
          closed++;
        },
      },
    } as unknown as ReturnType<typeof worker.launchAgentWorker>;
  });
  const events: unknown[] = [],
    frames: ServerMessage[] = [];
  await createPiBackend({
    brainPath: brain,
    sessionDir,
    maintenance: {
      startupView: scratchReader,
      tempDomain: { statePath: join(scratchReader.storage.root, "maintenance-state.db") },
    },
  }).startTurn({
    prompt: "Write up the voyage report",
    signal: new AbortController().signal,
    turnId,
    bridge: {
      emit: (frame) => frames.push(frame),
      requestPermission: async () => ({ behavior: "allow" }),
      activity: (event) => events.push(event),
    },
  });
  expect(terminal(frames)).toMatchObject({ outcome: "success" });
  const destination = `.brain/scratch/turns/${turnId}/report.pdf`;
  expect(readFileSync(join(brain, destination), "utf8")).toBe("Odysseus: the voyage report.");
  const saved = readFileSync(
    join(
      sessionDir,
      readdirSync(sessionDir).find((name) => name.endsWith(".jsonl"))!,
    ),
    "utf8",
  );
  expect(saved, "PI_NATIVE_ASSISTANT_TEXT_UNCHANGED").toContain(answer);
  const nativeId = JSON.parse(saved.split("\n")[0]!).id;
  const replay = await getPiHistory(brain, nativeId, sessionDir);
  expect(
    replay.find((message) => message.role === "assistant")?.content,
    "PI_RELOADED_DISPLAY_LINK",
  ).toContain(`[ready](${destination})`);
  expect(replay.find((message) => message.role === "assistant")?.parts).toContainEqual({
    kind: "text",
    text: answer.replace("/tmp/brain-worker-scratch/report.pdf", destination),
  });
  // Runtime state in turn temp (the login) is never promoted.
  expect(saved).toContain("[this](/tmp/brain-worker-scratch/pi-state/auth.json)");
  expect(events).toEqual([
    {
      kind: "promotion",
      source: "/tmp/brain-worker-scratch/report.pdf",
      destination,
      bytes: 28,
      originalLink: "/tmp/brain-worker-scratch/report.pdf",
      rewrittenLink: destination,
    },
  ]);
  // The server lets go of the worker's turn temp once the turn has ended, and
  // its admission is released.
  expect(closed).toBe(1);
  expect(worker.processStateLedger().turnTempHeld).toBe(0);
});
test("Pi releases a turn's turn-temp reservation only once its awaited close confirms, and retries an unconfirmed close (#2854)", async () => {
  const base = launch.getMockImplementation()!;
  const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let closes = 0;
  launch.mockImplementation(async (...args: unknown[]) => ({
    ...(await base(...args)),
    turnTemp: {
      root,
      space: () => ({ total: 0, free: 0 }),
      close() {
        throw new Error("PI_SYNC_TURN_TEMP_CLOSE_ON_AN_ASYNC_LAUNCH");
      },
      closeAsync: () => attempts[closes++]!.promise,
    },
  }));
  const baseline = worker.processStateLedger().turnTempHeld;
  const untilCloses = async (count: number) => {
    await until(() => closes >= count, "PI_TURN_TEMP_CLOSE_ATTEMPTED", 3_000);
    expect(closes, "PI_TURN_TEMP_CLOSE_ATTEMPTED").toBe(count);
  };
  const turning = turn(null);
  await untilCloses(1);
  expect(
    worker.processStateLedger().turnTempHeld,
    "PI_RESERVATION_HELD_WHILE_CLOSE_PENDING",
  ).toBeGreaterThan(baseline);
  attempts[0]!.reject(
    Object.assign(new Error("worker_identity_cleanup_unconfirmed: fixture"), {
      cleanupUnconfirmed: true,
    }),
  );
  await untilCloses(2);
  expect(
    worker.processStateLedger().turnTempHeld,
    "PI_UNCONFIRMED_CLOSE_KEEPS_RESERVATION",
  ).toBeGreaterThan(baseline);
  attempts[1]!.resolve();
  await turning;
  expect(worker.processStateLedger().turnTempHeld, "PI_CONFIRMED_RETRY_RELEASES_RESERVATION").toBe(
    baseline,
  );
  expect(closes).toBe(2);
});
test("a prompted Pi turn hands its refused turn-temp close to the reconciler only after its stdio release (#3488)", async () => {
  const base = launch.getMockImplementation()!;
  // The reconciler's first retry comes due after a real second; this schedule
  // fires it exactly while the turn's stdio release is in flight.
  const retries: Array<() => void> = [];
  const cleanup = worker.createCleanupReconciler({
    schedule: (run) => {
      retries.push(run);
      return () => {};
    },
    log() {},
  });
  const owner = spyOn(worker, "processCleanupReconciler").mockReturnValue(cleanup);
  const baseline = worker.processStateLedger().turnTempHeld;
  let closes = 0;
  launch.mockImplementation(async (...args: unknown[]) => ({
    ...(await base(...args)),
    released: async () => {
      for (const run of retries.splice(0)) run();
    },
    turnTemp: {
      root,
      space: () => ({ total: 0, free: 0 }),
      async closeAsync() {
        if (++closes <= 2)
          throw Object.assign(new Error("worker_identity_cleanup_unconfirmed: fixture"), {
            cleanupUnconfirmed: true,
          });
      },
    },
  }));
  try {
    await turn(null);
    // promote's close and the teardown's own retry; no reconciler attempt inside the turn.
    expect(closes, "PI_PROMPTED_TEARDOWN_CLOSES_ONLY_IN_FOREGROUND").toBe(2);
    expect(cleanup.held, "PI_PROMPTED_REFUSAL_HAS_RETRY_OWNER").toBe(1);
    expect(retries, "PI_PROMPTED_RETRY_SCHEDULED_AFTER_TEARDOWN").toHaveLength(1);
    expect(
      worker.processStateLedger().turnTempHeld,
      "PI_PROMPTED_REFUSAL_KEEPS_RESERVATION",
    ).toBeGreaterThan(baseline);
    retries.shift()!();
    await Bun.sleep(0);
    expect(closes).toBe(3);
    expect(cleanup.held).toBe(0);
    expect(
      worker.processStateLedger().turnTempHeld,
      "PI_PROMPTED_RECONCILED_CLOSE_RELEASES_RESERVATION",
    ).toBe(baseline);
  } finally {
    cleanup.close();
    owner.mockRestore();
  }
});
for (const ending of ["inactive abort", "initialization failure"] as const)
  test(`a Pi worker that never ran a turn awaits its turn-temp close on ${ending} (#2854)`, async () => {
    const base = launch.getMockImplementation()!;
    const gate = Promise.withResolvers<void>();
    let closes = 0;
    launch.mockImplementation(async (...args: unknown[]) => {
      const launched = (await base(...args)) as any;
      if (ending === "initialization failure") {
        // The worker refuses its init frame; the session never becomes ready.
        launched.stdin = new Writable({
          write(_chunk, _encoding, callback) {
            sendPipe(launched.stdout, { type: "error", message: "Odysseus refused the voyage" });
            callback();
          },
        });
      }
      return {
        ...launched,
        turnTemp: {
          root,
          space: () => ({ total: 0, free: 0 }),
          close() {
            throw new Error("PI_SYNC_TURN_TEMP_CLOSE_ON_AN_ASYNC_LAUNCH");
          },
          closeAsync: () => {
            closes++;
            return gate.promise;
          },
        },
      };
    });
    const baseline = worker.processStateLedger().turnTempHeld;
    const caps = {
      askUser: false,
      askUserList: false,
      askUserRank: false,
      location: false,
      activity: false,
      mask: false,
    };
    const ended =
      ending === "inactive abort"
        ? openPiWorkerSession({ brainPath: brain }, sessionDir, { caps }).then(({ session }) =>
            session.abort(),
          )
        : openPiWorkerSession({ brainPath: brain }, sessionDir, { caps }).then(() => undefined);
    const outcome = ended.then(
      () => "resolved",
      () => "rejected",
    );
    await until(() => closes > 0, "turn temp close to start", 3_000);
    expect(
      await Promise.race([outcome, Bun.sleep(50).then(() => "pending")]),
      "PI_UNPROMPTED_END_AWAITS_TURN_TEMP_CLOSE",
    ).toBe("pending");
    expect(
      worker.processStateLedger().turnTempHeld,
      "PI_UNPROMPTED_RESERVATION_HELD_WHILE_CLOSE_PENDING",
    ).toBeGreaterThan(baseline);
    gate.resolve();
    expect(await outcome).toBe(ending === "inactive abort" ? "resolved" : "rejected");
    expect(
      worker.processStateLedger().turnTempHeld,
      "PI_UNPROMPTED_CONFIRMED_CLOSE_RELEASES_RESERVATION",
    ).toBe(baseline);
    expect(closes).toBe(1);
  });
test("growth reserve has a 1 MiB floor and scales to 25 percent", () => {
  expect(sessionReserveBytes(1)).toBe(MiB);
  expect(sessionReserveBytes(12 * MiB)).toBe(3 * MiB);
});

test("Pi publication refusal fails the turn without unhandled lifecycle rejections", async () => {
  publicationFailure = true;
  const frames = await turn(null);
  expect(terminal(frames), "PI_PUBLICATION_REFUSAL_HANDLED").toMatchObject({ outcome: "error" });
  await Bun.sleep(10);
});
test("pi startup forwards trusted host admission and keeps it out of the worker init payload", async () => {
  const maintenance = {
    tempLimits: { allowanceBytes: 8388608, budgetBytes: 16777216 },
    tempDomain: { statePath: join(root, "ui.db") },
    maskPaths: [join(root, "state")],
  };
  const prepare = worker.prepareWorkerSandboxAsync;
  let seen: unknown;
  const capture = spyOn(worker, "prepareWorkerSandboxAsync").mockImplementation((path, options) => {
    seen = options?.maintenance;
    return prepare(path, options);
  });
  try {
    await createPiBackend({ brainPath: brain, sessionDir, maintenance }).startTurn({
      prompt: "Return to Ithaca",
      signal: new AbortController().signal,
      bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
    });
    expect(seen, "PI_STARTUP_SHARED_ADMISSION").toEqual(maintenance);
    expect(JSON.stringify(receivedInit)).not.toContain(maintenance.tempDomain.statePath);
  } finally {
    capture.mockRestore();
  }
});

test("cancellation during native stage preparation never launches a late Pi worker", async () => {
  const controller = new AbortController(),
    entered = Promise.withResolvers<void>();
  const acquire = spyOn(worker, "prepareNativeWorkerOutput").mockImplementation(
    async (_brain, options) => {
      entered.resolve();
      expect(options.signal, "PI_NATIVE_PREPARATION_USES_TURN_CANCELLATION").toBe(
        controller.signal,
      );
      return await new Promise<never>((_resolve, reject) =>
        options.signal!.addEventListener("abort", () => reject(options.signal!.reason), {
          once: true,
        }),
      );
    },
  );
  try {
    const startupView = {
      brain,
      root: brain,
      storage: { root: brain, retain() {}, release() {} },
      cleanup() {},
    };
    const opening = openPiWorkerSession({ brainPath: brain }, sessionDir, {
      workerSignal: controller.signal,
      workerStartupView: startupView,
      workerSandbox: {
        brain,
        restricted: false,
        profile: "strict",
        scratchAliasesRemoved: [],
        areas: [
          {
            name: "workspaces",
            rel: "workspaces",
            mount: { path: join(brain, "workspaces"), writable: true },
          },
        ],
      } as never,
      caps: {
        askUser: false,
        askUserList: false,
        askUserRank: false,
        location: false,
        activity: false,
        mask: false,
      },
    });
    await entered.promise;
    controller.abort(new Error("Odysseus cancelled native preparation"));
    await expect(opening).rejects.toThrow("Odysseus cancelled native preparation");
    expect(launch, "PI_CANCELLED_PREPARATION_NEVER_LAUNCHES").not.toHaveBeenCalled();
  } finally {
    controller.abort();
    acquire.mockRestore();
  }
});

for (const profile of ["governed", "strict"] as const)
  test(`throwing workerStarted kills and drains real Pi child before ${profile === "strict" ? "native output" : "governed"} cleanup`, async () => {
    const failure = Error("Fixture Pi scope freeze failed"),
      events: string[] = [];
    let process: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">> | undefined,
      childExited = false;
    const baseline = worker.processStateLedger().turnTempHeld;
    let exited: Promise<number> | undefined;
    const view = {
      brain,
      root: brain,
      storage: { root: brain, retain() {}, release() {} },
      cleanup() {},
    };
    const prepared = {
      view,
      output: {
        source: brain,
        storage: {
          root: brain,
          mount: brain,
          namespacePid: 1,
          allowanceBytes: MiB,
          retain() {},
          release() {},
        },
      },
      async cleanup() {
        events.push("native-cleanup");
        await exited;
      },
      discardGit() {},
      async publish() {},
      async publishLocked() {},
    };
    const native = spyOn(worker, "prepareNativeWorkerOutput").mockResolvedValue(prepared);
    launch.mockImplementation(() => {
      process = Bun.spawn(["/bin/cat"], {
        cwd: root,
        env: {},
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      children.push(() => {
        process?.kill("SIGKILL");
      });
      exited = process.exited.then((code) => {
        childExited = true;
        events.push("exited");
        return code;
      });
      return {
        stdin: process.stdin,
        stdout: Readable.fromWeb(process.stdout as never),
        stderr: Readable.fromWeb(process.stderr as never),
        exited,
        kill() {
          events.push("killed");
          process!.kill("SIGKILL");
        },
        limitReport: () => ({ hits: [], fatal: false }),
        released: async () => {},
        turnTemp: {
          async closeAsync() {
            events.push("turn-temp-close");
            // The reservation stays charged until the awaited close confirms (#2854).
            await Bun.sleep(20);
            if (worker.processStateLedger().turnTempHeld > baseline)
              events.push("turn-temp-still-charged");
          },
        },
      } as unknown as ReturnType<typeof worker.launchAgentWorker>;
    });
    const opening = openPiWorkerSession({ brainPath: brain }, sessionDir, {
      workerStartupView: profile === "strict" ? view : undefined,
      workerSandbox: {
        brain,
        restricted: false,
        profile,
        scratchAliasesRemoved: [],
        areas:
          profile === "strict"
            ? [
                {
                  name: "workspaces",
                  rel: "workspaces",
                  mount: { path: join(brain, "workspaces"), writable: true },
                },
              ]
            : [],
      } as never,
      workerStarted() {
        events.push("callback");
        expect(worker.processStateLedger().turnTempHeld).toBeGreaterThan(baseline);
        throw failure;
      },
      caps: {
        askUser: false,
        askUserList: false,
        askUserRank: false,
        location: false,
        activity: false,
        mask: false,
      },
    });
    const result = opening.then(
      () => undefined,
      (error) => error,
    );
    try {
      const outcome = await Promise.race([result, Bun.sleep(1000).then(() => "pending")]);
      expect(childExited, "PI_WORKER_START_FAILURE_DRAINS_REAL_CHILD").toBe(true);
      expect(outcome, "PI_WORKER_START_FAILURE_PRESERVES_CALLBACK_ERROR").toBe(failure);
      expect(
        worker.processStateLedger().turnTempHeld,
        "PI_WORKER_START_FAILURE_RELEASES_RESERVATION",
      ).toBe(baseline);
      expect(events, "PI_START_FAILURE_AWAITS_TURN_TEMP_CLOSE").toEqual([
        "callback",
        "killed",
        "exited",
        "turn-temp-close",
        "turn-temp-still-charged",
        ...(profile === "strict" ? ["native-cleanup"] : []),
      ]);
      expect(native).toHaveBeenCalledTimes(profile === "strict" ? 1 : 0);
      expect(receivedInit, "PI_WORKER_START_FAILURE_INITIALIZES_NO_PROVIDER").toBeUndefined();
    } finally {
      process?.kill("SIGKILL");
      await exited;
      await result;
      native.mockRestore();
    }
  });

test("resuming a canonical transcript does not scan the session archive", async () => {
  save(1024);
  const sdk = await import("@earendil-works/pi-coding-agent");
  const list = spyOn(sdk.SessionManager, "list");
  try {
    expect(terminal(await turn())).toMatchObject({ outcome: "success" });
    expect(list, "PI_RESUME_READS_ONLY_SELECTED_TRANSCRIPT").not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
  }
});

test("legacy SDK transcript filenames remain resumable", async () => {
  save(1024);
  renameSync(join(sessionDir, `${ID}.jsonl`), join(sessionDir, `2026-07-12_${ID}.jsonl`));
  expect(terminal(await turn())).toMatchObject({ outcome: "success" });
  expect(receivedInit.entries[0]).toMatchObject({ type: "session", id: ID, cwd: brain });
});

test.each(["id", "cwd"])(
  "canonical transcript refuses a mismatched %s before worker launch",
  async (field) => {
    save(1024);
    const path = join(sessionDir, `${ID}.jsonl`);
    const entries = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    entries[0][field] = "unrelated";
    writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    await expect(
      openPiWorkerSession(
        { brainPath: brain },
        sessionDir,
        {
          caps: {
            askUser: false,
            askUserList: false,
            askUserRank: false,
            location: false,
            activity: false,
            mask: false,
          },
        },
        undefined,
        ID,
      ),
    ).rejects.toThrow("Cannot resume unknown session");
    expect(launch).not.toHaveBeenCalled();
  },
);

for (const mode of ["result", "orphan", "direct"] as const)
  test(`Pi authoritative ${mode} receipt is replay metadata without rewriting runtime entries`, async () => {
    const input = {
      operation: "write",
      path: "notes/raft.md",
      content: "Odysseus repairs the raft.",
      expectedBaseHash: null,
    };
    const receipt = {
      ok: true,
      message: "Server committed the raft plan.",
      changes: [{ path: input.path, contentHash: "a".repeat(64) }],
    };
    let runtime: any[] = [];
    launch.mockImplementation(() => {
      const stdout = new PassThrough(),
        stderr = new PassThrough(),
        exited = Promise.withResolvers<number>();
      const stop = () => {
        stdout.end();
        stderr.end();
        exited.resolve(0);
      };
      children.push(stop);
      let sessionId = "";
      const snapshot = () => sendPipe(stdout, { type: "snapshot", entries: runtime });
      const stdin = new Writable({
        write(chunk, _encoding, callback) {
          const message = JSON.parse(String(chunk));
          if (message.type === "init") {
            sessionId = message.sessionId;
            sendPipe(stdout, { type: "ready", sessionId, levels: [], cost: 0 });
          } else if (message.type === "prompt") {
            runtime = [
              {
                type: "session",
                version: 3,
                id: sessionId,
                cwd: brain,
                timestamp: "2026-07-12T00:00:00.000Z",
              },
              {
                type: "message",
                id: "u1",
                parentId: null,
                timestamp: "2026-07-12T00:00:00.000Z",
                message: { role: "user", content: "Repair the raft", timestamp: 0 },
              },
            ];
            if (mode !== "direct")
              runtime.push({
                type: "message",
                id: "a1",
                parentId: "u1",
                timestamp: "2026-07-12T00:00:01.000Z",
                message: {
                  role: "assistant",
                  content: [
                    { type: "toolCall", id: "raft-call", name: "write_file", arguments: input },
                  ],
                  model: "odysseus-1",
                  stopReason: "toolUse",
                  timestamp: 1,
                  usage: {
                    input: 1,
                    output: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                },
              });
            snapshot();
            sendPipe(stdout, {
              type: "rpc",
              id: 1,
              method: "apply",
              toolCallId: "raft-call",
              toolName: "write_file",
              input,
            });
          } else if (message.type === "answer") {
            expect(message.error).toBeUndefined();
            if (mode === "result")
              runtime.push({
                type: "message",
                id: "r1",
                parentId: "a1",
                timestamp: "2026-07-12T00:00:02.000Z",
                message: {
                  role: "toolResult",
                  toolCallId: "raft-call",
                  toolName: "write_file",
                  content: [{ type: "text", text: "Runtime wrote these exact result bytes." }],
                  isError: false,
                  timestamp: 2,
                },
              });
            snapshot();
            sendPipe(stdout, { type: "done", cost: 0 });
          }
          callback();
        },
      });
      return {
        stdin,
        stdout,
        stderr,
        exited: exited.promise,
        kill: stop,
        limitReport: () => ({ hits: [], fatal: false }),
        released: async () => {},
      } as unknown as ReturnType<typeof worker.launchAgentWorker>;
    });
    const frames: ServerMessage[] = [];
    await createPiBackend({ brainPath: brain, sessionDir }).startTurn({
      prompt: "Repair the raft",
      signal: new AbortController().signal,
      bridge: {
        emit: (frame) => frames.push(frame),
        requestPermission: async () => ({ behavior: "allow" }),
        applyBrain: async () => receipt,
      },
    });
    const result = terminal(frames);
    expect(result).toMatchObject({ outcome: "success" });
    const bytes = readFileSync(join(sessionDir, result.sessionId + ".jsonl"), "utf8");
    const runtimeBytes = runtime.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    if (mode === "orphan") {
      expect(bytes, "PI_ORPHAN_ONLY_APPENDS_MISSING_RESULT").toStartWith(runtimeBytes);
      const appended = bytes
        .slice(runtimeBytes.length)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(appended).toHaveLength(1);
      expect(appended[0].message).toMatchObject({
        role: "toolResult",
        toolCallId: "raft-call",
        content: [{ type: "text", text: JSON.stringify(receipt) }],
      });
    } else expect(bytes, "PI_RUNTIME_TRANSCRIPT_UNCHANGED").toBe(runtimeBytes);
    const replay = await getPiHistory(brain, result.sessionId, sessionDir);
    const calls = replay.flatMap((message) => message.toolCalls);
    expect(calls, "PI_SERVER_RECEIPT_REPLAYED_ONCE").toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: "raft-call",
      name: "write_file",
      output: JSON.stringify(receipt),
      isError: false,
    });
    if (mode === "direct") {
      const later = {
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-07-12T00:00:03.000Z",
        message: { role: "user", content: "Next voyage", timestamp: 3 },
      };
      savePiSession(sessionDir, result.sessionId, [...runtime, later]);
      const resumed = await getPiHistory(brain, result.sessionId, sessionDir);
      expect(
        resumed.map((message) => message.role),
        "DIRECT_RECEIPT_STAYS_WITH_ITS_TURN",
      ).toEqual(["user", "assistant", "user"]);
      savePiSession(sessionDir, result.sessionId, [runtime[0], { ...later, parentId: null }]);
      const branched = await getPiHistory(brain, result.sessionId, sessionDir);
      expect(
        branched.flatMap((message) => message.toolCalls),
        "UNRELATED_BRANCH_HAS_NO_RECEIPT",
      ).toEqual([]);
    }
  });

test("host exec survives the Pi worker init boundary; omitted factory options retain ambient (#1429)", async () => {
  const old = process.env.BRAIN_UI_EXEC_WRAPPER;
  process.env.BRAIN_UI_EXEC_WRAPPER = "/bin/true";
  try {
    for (const exec of [{ wrapper: "/bin/false", killer: "/bin/true" }, {}, undefined]) {
      const frames: ServerMessage[] = [];
      const backend = createPiBackend({ brainPath: brain, sessionDir, exec });
      if (exec === undefined) process.env.BRAIN_UI_EXEC_WRAPPER = "/bin/false";
      await backend.startTurn({
        prompt: "Return to Ithaca",
        signal: new AbortController().signal,
        bridge: {
          emit: (frame) => frames.push(frame),
          requestPermission: async () => ({ behavior: "allow" }),
        },
      });
      expect(terminal(frames)).toMatchObject({ outcome: "success" });
      expect(
        receivedInit.backend.exec,
        exec === undefined ? "PI_WORKER_OMITTED_EXEC_REMAINS_LIVE" : "PI_WORKER_HOST_EXEC",
      ).toEqual(exec ?? { wrapper: "/bin/false" });
    }
  } finally {
    if (old === undefined) delete process.env.BRAIN_UI_EXEC_WRAPPER;
    else process.env.BRAIN_UI_EXEC_WRAPPER = old;
  }
});

test("initialization failure keeps a cleanup owner beyond the foreground retry limit", async () => {
  const base = launch.getMockImplementation()!;
  let closes = 0;
  const pending: Array<() => void> = [];
  const cleanup = worker.createCleanupReconciler({
    attempts: 2,
    schedule: (run) => {
      pending.push(run);
      return () => {};
    },
    log() {},
  });
  const owner = spyOn(worker, "processCleanupReconciler").mockReturnValue(cleanup);
  const baseline = worker.processStateLedger().turnTempHeld;
  const notices: unknown[] = [];
  launch.mockImplementation(async (...args: unknown[]) => {
    const launched = (await base(...args)) as any;
    launched.stdin = new Writable({
      write(_chunk, _encoding, callback) {
        sendPipe(launched.stdout, { type: "error", message: "Odysseus refused the voyage" });
        callback();
      },
    });
    return {
      ...launched,
      turnTemp: {
        root,
        space: () => ({ total: 0, free: 0 }),
        async closeAsync() {
          if (++closes <= 7) throw new Error("worker_identity_cleanup_unconfirmed");
        },
      },
    };
  });
  try {
    await expect(
      openPiWorkerSession({ brainPath: brain }, sessionDir, {
        caps: {} as never,
        cleanupActivity: (notice) => notices.push(notice),
      }),
    ).rejects.toThrow("Odysseus refused the voyage");
    expect(closes).toBe(1);
    expect(cleanup.held, "PI_STARTUP_REFUSAL_HAS_RETRY_OWNER").toBe(1);
    for (let i = 0; i < 6; i++) {
      pending.shift()!();
      await Bun.sleep(0);
      expect(
        worker.processStateLedger().turnTempHeld,
        "PI_RETRY_REFUSAL_KEEPS_ALLOWANCE",
      ).toBeGreaterThan(baseline);
    }
    pending.shift()!();
    await Bun.sleep(0);
    expect(closes, "PI_RETRIES_PAST_FOREGROUND_LIMIT").toBe(8);
    expect(cleanup.held).toBe(0);
    expect(
      worker.processStateLedger().turnTempHeld,
      "PI_LATE_CONFIRMATION_RELEASES_ALLOWANCE",
    ).toBe(baseline);
    expect(pending).toHaveLength(0);
    expect(notices).toMatchObject([
      {
        kind: "worker_cleanup",
        state: "retrying",
        message: "Error: worker_identity_cleanup_unconfirmed",
      },
      { kind: "worker_cleanup", state: "resolved" },
    ]);
  } finally {
    cleanup.close();
    owner.mockRestore();
  }
});

for (const refused of ["turn-temp", "native-output"] as const)
  test(`post-launch refusal retries ${refused} before releasing its charge`, async () => {
    const baseline = worker.processStateLedger().turnTempHeld;
    const base = launch.getMockImplementation()!;
    const pending: Array<{ run(): void; cancelled: boolean }> = [];
    const cleanup = worker.createCleanupReconciler({
      schedule: (run) => {
        const task = { run, cancelled: false };
        pending.push(task);
        return () => {
          task.cancelled = true;
        };
      },
      log() {},
    });
    const owner = spyOn(worker, "processCleanupReconciler").mockReturnValue(cleanup);
    let closes = 0,
      outputs = 0,
      failedChild = true;
    const failure = new Error("Odysseus start callback refused");
    const notices: unknown[] = [];
    const view = {
      brain,
      root: brain,
      storage: { root: brain, retain() {}, release() {} },
      cleanup() {},
    };
    const native = spyOn(worker, "prepareNativeWorkerOutput").mockResolvedValue({
      view,
      output: {
        source: brain,
        storage: {
          root: brain,
          mount: brain,
          namespacePid: 1,
          allowanceBytes: MiB,
          retain() {},
          release() {},
        },
      },
      async cleanup() {
        if (++outputs <= 7 && refused === "native-output")
          throw new Error("native deletion unconfirmed");
      },
      discardGit() {},
      async publish() {},
      async publishLocked() {},
    });
    launch.mockImplementation(async (...args: unknown[]) => {
      const child = (await base(...args)) as worker.LaunchedWorker;
      return !failedChild
        ? child
        : {
            ...child,
            turnTemp: {
              root,
              space: () => ({ total: MiB, free: MiB }),
              close() {},
              async closeAsync() {
                if (++closes <= 7 && refused === "turn-temp")
                  throw new Error("turn temp unconfirmed");
              },
            },
          };
    });
    try {
      await expect(
        openPiWorkerSession({ brainPath: brain }, sessionDir, {
          caps: {} as never,
          workerStartupView: view,
          cleanupActivity: (notice) => notices.push(notice),
          workerSandbox: {
            brain,
            restricted: false,
            profile: "strict",
            scratchAliasesRemoved: [],
            areas: [
              {
                name: "workspaces",
                rel: "workspaces",
                mount: { path: join(brain, "workspaces"), writable: true },
              },
            ],
          } as never,
          workerStarted() {
            throw failure;
          },
        }),
      ).rejects.toBe(failure);
      expect(
        worker.processStateLedger().turnTempHeld,
        "PI_POST_LAUNCH_REFUSAL_RETAINS_CHARGE",
      ).toBeGreaterThan(baseline);
      expect(cleanup.held, "PI_POST_LAUNCH_REFUSAL_HAS_RETRY_OWNER").toBe(1);
      failedChild = false;
      expect(terminal(await turn(null)), "OTHER_PI_WORKER_REMAINS_USABLE").toMatchObject({
        outcome: "success",
      });
      for (let i = 0; i < 6; i++) {
        pending.shift()!.run();
        await Bun.sleep(0);
        expect(worker.processStateLedger().turnTempHeld).toBeGreaterThan(baseline);
      }
      pending.shift()!.run();
      await Bun.sleep(0);
      expect(worker.processStateLedger().turnTempHeld, "PI_CONFIRMED_RETRY_RELEASES_CHARGE").toBe(
        baseline,
      );
      expect(cleanup.held).toBe(0);
      expect(pending).toHaveLength(0);
      expect(notices).toMatchObject([
        { kind: "worker_cleanup", state: "retrying" },
        { kind: "worker_cleanup", state: "resolved" },
      ]);
    } finally {
      cleanup.close();
      owner.mockRestore();
      native.mockRestore();
    }
  });

test("shutdown cancels post-launch cleanup retries and keeps the uncertain Pi charge", async () => {
  const ledger = worker.createStateLedger(),
    ledgerSpy = spyOn(worker, "processStateLedger").mockReturnValue(ledger);
  const tasks: Array<{ run(): void; cancelled: boolean }> = [];
  const cleanup = worker.createCleanupReconciler({
    schedule: (run) => {
      const task = { run, cancelled: false };
      tasks.push(task);
      return () => {
        task.cancelled = true;
      };
    },
    log() {},
  });
  const owner = spyOn(worker, "processCleanupReconciler").mockReturnValue(cleanup);
  const base = launch.getMockImplementation()!;
  let closes = 0;
  launch.mockImplementation(async (...args: unknown[]) => ({
    ...(await base(...args)),
    turnTemp: {
      async closeAsync() {
        closes++;
        throw new Error("Pi close unconfirmed");
      },
    },
  }));
  try {
    await expect(
      openPiWorkerSession({ brainPath: brain }, sessionDir, {
        caps: {} as never,
        workerStarted() {
          throw new Error("Odysseus callback refused");
        },
      }),
    ).rejects.toThrow("Odysseus callback refused");
    expect(tasks).toHaveLength(1);
    expect(cleanup.close().held).toBe(1);
    expect(tasks[0]!.cancelled, "PI_SHUTDOWN_CANCELS_PENDING_RETRY").toBe(true);
    tasks[0]!.run();
    await Bun.sleep(0);
    expect(closes).toBe(1);
    expect(ledger.live, "PI_SHUTDOWN_KEEPS_UNCERTAIN_CHARGE").toBe(1);
  } finally {
    cleanup.close();
    owner.mockRestore();
    ledgerSpy.mockRestore();
  }
});

test("Pi reports a stranded launch charge once without scheduling an impossible close", async () => {
  const ledger = worker.createStateLedger(),
    ledgerSpy = spyOn(worker, "processStateLedger").mockReturnValue(ledger);
  let schedules = 0;
  const cleanup = worker.createCleanupReconciler({
    schedule: () => {
      schedules++;
      return () => {};
    },
    log() {},
  });
  const owner = spyOn(worker, "processCleanupReconciler").mockReturnValue(cleanup);
  const failure = Object.assign(new Error("Odysseus legacy cleanup unconfirmed"), {
    cleanupUnconfirmed: true,
  });
  launch.mockRejectedValue(failure);
  const diagnostics: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    diagnostics.push(String(chunk));
    return true;
  });
  try {
    await expect(
      openPiWorkerSession({ brainPath: brain }, sessionDir, { caps: {} as never }),
    ).rejects.toBe(failure);
    expect(ledger.live).toBe(1);
    expect(ledger.turnTempHeld).toBe(worker.resolveTurnTempLimits({}).allowanceBytes);
    expect(schedules, "NO_FUTILE_PI_CLEANUP_RETRY").toBe(0);
    expect(cleanup.held).toBe(0);
    expect(diagnostics, "PI_STRANDED_CHARGE_HAS_ONE_DIAGNOSTIC").toHaveLength(1);
    expect(JSON.parse(diagnostics[0]!)).toMatchObject({
      kind: "worker_cleanup_stranded",
      backend: "pi",
      reason: "missing_retryable_close",
      bytes: 0,
      turnTempBytes: ledger.turnTempHeld,
      errorClass: "Error",
      message: String(failure),
    });
  } finally {
    cleanup.close();
    stderr.mockRestore();
    owner.mockRestore();
    ledgerSpy.mockRestore();
  }
});

test("Pi handoff preparation keeps its legacy provider append without granting code writes", async () => {
  mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
  const autonomous = {
    origin: "autonomous" as const,
    persistence: "none" as const,
    allowedTools: [],
    systemPromptAppend: "Summarise the voyage so far.",
  };
  await createPiBackend({ brainPath: brain, sessionDir, loadExtensions: false }).startTurn({
    prompt: "Summarise Ithaca.",
    signal: new AbortController().signal,
    autonomous,
    enforceAllowedTools: true,
    noGrantSurface: true,
    bridge: {
      emit() {},
      checkpointPermission() {},
      requestPermission: async () => ({ behavior: "deny", message: "no tools" }),
    },
  });
  expect(receivedInit.sandboxNote, "PI_HANDOFF_PRESERVES_LEGACY_AREA_TEXT").toContain(
    "is writable: clone, fetch and commit",
  );
  expect(receivedInit.sandboxNote).not.toContain("code-changes switch");
  expect(
    launch.mock.calls.at(-1)![0].sandbox.areas.find((area: any) => area.name === "workspaces").mount
      .writable,
    "RENDERING_COMPATIBILITY_CANNOT_GRANT_WRITES",
  ).toBe(false);
  const { createSessionResources } = await import("../src/session-resources.js"),
    { createBrainAccess } = await import("../src/brain-access.js"),
    { toolLockFromKeyed } = await import("../src/tools.js"),
    { createKeyedLock } = await import("@schlessera/brain-ui-sdk/server");
  const caps = receivedInit.env.caps,
    resources = createSessionResources({
      backend: { brainPath: brain, loadExtensions: false },
      brain: createBrainAccess(brain),
      lock: toolLockFromKeyed(createKeyedLock()),
      allowedTools: new Set(),
      confirmPatterns: [],
      loadExtensions: false,
      sandboxNote: receivedInit.sandboxNote,
    });
  const { loader } = await resources.build(resources.buildToolkit(caps), { caps, autonomous });
  expect(loader.getAppendSystemPrompt(), "PI_REAL_RESOURCE_LOADER_KEEPS_HANDOFF_PROMPT").toContain(
    `${autonomous.systemPromptAppend}\n\n${receivedInit.sandboxNote}`,
  );
});

test("ordinary hostless Pi describes absent workspaces as inspection in later turns", async () => {
  await turn(null);
  expect(receivedInit.sandboxNote, "HOSTLESS_PI_NEVER_PROMISES_FUTURE_CODE_WRITES").not.toContain(
    "makes it writable in later turns",
  );
  expect(receivedInit.sandboxNote).toContain("ordinary retained and charged brain content");
  expect(receivedInit.sandboxNote).toContain("code-changes switch");
});

test("Pi handoff keeps legacy alias refusal without inventing a writable area", async () => {
  mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
  writeFileSync(join(brain, "raft.md"), "Athena");
  linkSync(join(brain, "raft.md"), join(brain, "workspaces/ithaca/alias.md"));
  await createPiBackend({ brainPath: brain, sessionDir, loadExtensions: false }).startTurn({
    prompt: "Summarise Ithaca.",
    signal: new AbortController().signal,
    enforceAllowedTools: true,
    noGrantSurface: true,
    autonomous: {
      origin: "autonomous",
      persistence: "none",
      allowedTools: [],
      systemPromptAppend: "Summarise the voyage.",
    },
    bridge: {
      emit() {},
      checkpointPermission() {},
      requestPermission: async () => ({ behavior: "deny", message: "no tools" }),
    },
  });
  expect(receivedInit.sandboxNote, "PI_HANDOFF_PRESERVES_ACTUAL_LEGACY_REFUSAL").toContain(
    "hard-linked to files outside workspaces/",
  );
  expect(receivedInit.sandboxNote).not.toContain("is writable: clone, fetch and commit");
});

test("Pi worker-launch and worker-session stop paths use killAsync without blocking the host event loop (#5140)", async () => {
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
  }, 1);
  let syncKills = 0;
  const asyncKills: string[] = [];
  let killTicks = 0;
  launch.mockImplementation(async () => {
    const stdout = new PassThrough(),
      stderr = new PassThrough();
    const exited = Promise.withResolvers<number>();
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(String(chunk));
        if (message.type === "init")
          sendPipe(stdout, { type: "ready", sessionId: message.sessionId, levels: [], cost: 0 });
        else if (message.type === "prompt") sendPipe(stdout, { type: "done", cost: 0 });
        callback();
      },
    });
    const stop = () => {
      stdout.end();
      stderr.end();
      exited.resolve(0);
    };
    children.push(stop);
    return {
      stdin,
      stdout,
      stderr,
      exited: exited.promise,
      kill: () => {
        syncKills++;
        stop();
      },
      killAsync: async (sig: NodeJS.Signals = "SIGKILL") => {
        asyncKills.push(sig);
        const before = ticks;
        await Bun.sleep(30);
        killTicks += ticks - before;
        stop();
      },
      limitReport: () => ({ hits: [], fatal: false }),
      released: async () => {},
    } as never;
  });
  try {
    // 1. Cleanup after a throwing callback (`workerStarted?.(child)`, `worker-launch.ts`).
    await expect(
      openPiWorkerSession({ brainPath: brain }, sessionDir, {
        caps: {} as never,
        workerStarted() {
          throw new Error("Odysseus Pi workerStarted refused");
        },
      }),
    ).rejects.toThrow("Odysseus Pi workerStarted refused");
    expect(syncKills, "PI_LAUNCH_CLEANUP_NEVER_CALLS_SYNC_KILL").toBe(0);
    expect(asyncKills, "PI_LAUNCH_CLEANUP_USES_KILL_ASYNC").toEqual(["SIGKILL"]);
    expect(killTicks, "PI_LAUNCH_KILL_ASYNC_LEAVES_EVENT_LOOP_FREE").toBeGreaterThan(0);

    // 2. worker-session.ts prompt teardown + abort/dispose idempotency.
    asyncKills.length = 0;
    killTicks = 0;
    const { session } = await openPiWorkerSession({ brainPath: brain }, sessionDir, {
      caps: {} as never,
    });
    await session.prompt("Sail to Ithaca.");
    session.dispose();
    expect(syncKills, "PI_SESSION_TEARDOWN_NEVER_CALLS_SYNC_KILL").toBe(0);
    expect(asyncKills, "PI_SESSION_TEARDOWN_SIGNALS_ONCE_VIA_KILL_ASYNC").toEqual(["SIGKILL"]);
    expect(killTicks, "PI_SESSION_KILL_ASYNC_LEAVES_EVENT_LOOP_FREE").toBeGreaterThan(0);

    // 3. worker-session.ts pre-prompt abort path.
    asyncKills.length = 0;
    const { session: idleSession } = await openPiWorkerSession({ brainPath: brain }, sessionDir, {
      caps: {} as never,
    });
    await idleSession.abort();
    expect(syncKills, "PI_SESSION_ABORT_NEVER_CALLS_SYNC_KILL").toBe(0);
    expect(asyncKills, "PI_SESSION_ABORT_USES_KILL_ASYNC").toEqual(["SIGKILL"]);
  } finally {
    clearInterval(timer);
  }
});
