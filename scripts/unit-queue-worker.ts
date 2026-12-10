/** Dynamic in-runner work queue for explicit-file multi-worker unit runs (#5182). */
import { chmodSync, closeSync, constants, openSync, rmSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { isDockerTest } from "./docker-test-files";
import { runtimeBrowserSelection } from "./runtime-test-builds";
import { mergeBatchReports } from "./test";
import { invocationChild } from "./test-invocation-child";
import {
  prepareCopiedSplitBatchHost,
  prepareSplitBatchBuild,
  takePreparedTree,
} from "./test-invocation";

/** Reviewed files at or above this cost run alone so they never trap lighter files behind them. */
const HEAVY_CHUNK_THRESHOLD_SECONDS = 12;
/** Target weight for grouping bulk reviewed lightweight files into one Bun invocation. */
const LIGHT_CHUNK_TARGET_SECONDS = 20;
/** Hard cap on bulk lightweight files per chunk to limit per-chunk cold starts while staying bounded. */
const LIGHT_CHUNK_MAX_FILES = 40;
/** Smaller tail chunk weight so the last work rebalances tightly across sibling workers. */
const TAIL_CHUNK_TARGET_SECONDS = 5;
/** Hard cap on lightweight files per tail chunk (also used directly for small runs). */
const TAIL_CHUNK_MAX_FILES = 15;
/** Remaining lightweight seconds at which packing tapers down to fine-grained tail chunks. */
const TAIL_RESERVE_SECONDS = 40;

export interface WorkQueueServer {
  readonly token: string;
  readonly assigned: string[][];
  readonly totalChunks: number;
  complete(): boolean;
  dispose(): void;
}

type QueueReply = { done: true } | { done: false; chunkIndex: number; files: string[] };

/**
 * Partition explicit test files into same-batch-kind dynamic queue chunks,
 * ordered heaviest-first so long files start immediately while shorter or
 * unweighted tail files rebalance dynamically across workers (#5182).
 */
export function buildWorkQueue(
  files: readonly string[],
  costs: Readonly<Record<string, number>>,
  root?: string,
): string[][] {
  const unique = [...new Set(files)].sort();
  if (!unique.length) return [];
  const browser = new Set(root ? runtimeBrowserSelection(root, root, unique) : []);
  const groups = new Map<string, string[]>();
  for (const file of unique) {
    const kind = isDockerTest(file, root) ? "docker" : browser.has(file) ? "browser" : "ordinary";
    const list = groups.get(kind) ?? [];
    list.push(file);
    groups.set(kind, list);
  }
  const hasCost = (file: string) =>
    Object.prototype.hasOwnProperty.call(costs, file) && Number.isFinite(costs[file]);
  const weight = (file: string) =>
    hasCost(file) ? Math.max(0.01, costs[file]!) : HEAVY_CHUNK_THRESHOLD_SECONDS;
  const chunks: Array<{ files: string[]; weight: number }> = [];
  for (const groupFiles of groups.values()) {
    const heavyOrUnweighted: string[] = [];
    const light: string[] = [];
    for (const file of groupFiles) {
      if (!hasCost(file) || costs[file]! >= HEAVY_CHUNK_THRESHOLD_SECONDS)
        heavyOrUnweighted.push(file);
      else light.push(file);
    }
    heavyOrUnweighted.sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
    for (const file of heavyOrUnweighted) {
      chunks.push({ files: [file], weight: weight(file) });
    }
    light.sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
    let remainingLight = light.reduce((sum, file) => sum + weight(file), 0);
    let current: string[] = [];
    let currentWeight = 0;
    for (const file of light) {
      const w = weight(file);
      const inTail = remainingLight <= TAIL_RESERVE_SECONDS;
      const targetSeconds = inTail ? TAIL_CHUNK_TARGET_SECONDS : LIGHT_CHUNK_TARGET_SECONDS;
      const maxFiles = inTail ? TAIL_CHUNK_MAX_FILES : LIGHT_CHUNK_MAX_FILES;
      if (current.length > 0 && (current.length >= maxFiles || currentWeight + w > targetSeconds)) {
        chunks.push({ files: current, weight: currentWeight });
        current = [];
        currentWeight = 0;
      }
      current.push(file);
      currentWeight += w;
      remainingLight -= w;
    }
    if (current.length > 0) chunks.push({ files: current, weight: currentWeight });
  }
  chunks.sort((a, b) => b.weight - a.weight || a.files[0]!.localeCompare(b.files[0]!));
  return chunks.map((chunk) => chunk.files);
}

/** Parent-owned Unix-socket work queue coordinator inside `container`. */
export function startWorkQueueServer(
  container: string,
  chunks: readonly (readonly string[])[],
  workerCount: number,
): WorkQueueServer {
  const token = randomUUID();
  const assigned: string[][] = Array.from({ length: workerCount }, () => []);
  let nextChunk = 0;
  const dirFd = openSync(
    container,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const socketPath = `/proc/self/fd/${dirFd}/.q.sock`;
  type Peer = { input: Buffer; output?: Buffer; sent: number };
  const send = (socket: Bun.Socket<Peer>) => {
    const state = socket.data;
    if (!state.output) return;
    const count = socket.write(state.output.subarray(state.sent));
    if (count < 0) return;
    state.sent += count;
    if (state.sent === state.output.length) socket.end();
  };
  let listener: Bun.UnixSocketListener<Peer> | undefined;
  let closed = false;
  const dispose = () => {
    if (closed) return;
    closed = true;
    try {
      listener?.stop(true);
    } catch {
      /* the listener stopped already */
    }
    try {
      unlinkSync(socketPath);
    } catch {
      /* the socket file is gone already */
    }
    try {
      closeSync(dirFd);
    } catch {
      /* the directory closed already */
    }
  };
  try {
    listener = Bun.listen<Peer>({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.data = { input: Buffer.alloc(0), sent: 0 };
          socket.timeout(10);
        },
        data(socket, bytes) {
          const state = socket.data;
          if (state.output) return;
          state.input = Buffer.concat([state.input, bytes]);
          if (state.input.length > 8192) {
            socket.end();
            return;
          }
          const end = state.input.indexOf(10);
          if (end < 0) return;
          let reply: QueueReply | null = null;
          try {
            const req = JSON.parse(state.input.subarray(0, end).toString()) as {
              token?: unknown;
              worker?: unknown;
            };
            const worker = req.worker;
            if (
              req.token === token &&
              typeof worker === "number" &&
              Number.isSafeInteger(worker) &&
              worker >= 0 &&
              worker < workerCount
            ) {
              if (nextChunk < chunks.length) {
                const chunkIndex = nextChunk++;
                const files = [...chunks[chunkIndex]!];
                assigned[worker]!.push(...files);
                reply = { done: false, chunkIndex, files };
              } else {
                reply = { done: true };
              }
            }
          } catch {
            /* reject malformed requests */
          }
          state.output = Buffer.from(JSON.stringify(reply) + "\n");
          send(socket);
        },
        drain: send,
        error(socket) {
          socket.end();
        },
      },
    });
    chmodSync(socketPath, 0o600);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    token,
    assigned,
    totalChunks: chunks.length,
    complete: () => nextChunk === chunks.length,
    dispose,
  };
}

/** Pull one chunk from the parent's Unix-socket work queue. */
async function pullNextChunk(
  container: string,
  workerIndex: number,
  token: string,
): Promise<QueueReply> {
  const dirFd = openSync(
    container,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const socketPath = `/proc/self/fd/${dirFd}/.q.sock`;
    return await new Promise<QueueReply>((resolveReply, rejectReply) => {
      let buffer = Buffer.alloc(0);
      let settled = false;
      const finish = (fn: () => void) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      Bun.connect({
        unix: socketPath,
        socket: {
          open(socket) {
            socket.write(Buffer.from(JSON.stringify({ token, worker: workerIndex }) + "\n"));
          },
          data(socket, chunk) {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > 1_048_576) {
              socket.end();
              finish(() => rejectReply(new Error("Oversized work-queue response")));
              return;
            }
            const end = buffer.indexOf(10);
            if (end < 0) return;
            try {
              const parsed = JSON.parse(buffer.subarray(0, end).toString()) as QueueReply | null;
              if (!parsed || typeof parsed.done !== "boolean") {
                finish(() => rejectReply(new Error("Rejected or malformed work-queue response")));
              } else {
                finish(() => resolveReply(parsed));
              }
            } catch (error) {
              finish(() => rejectReply(error));
            }
            socket.end();
          },
          close() {
            finish(() => rejectReply(new Error("Work queue closed before replying")));
          },
          error(_socket, error) {
            finish(() => rejectReply(error));
          },
        },
      }).catch((error) => finish(() => rejectReply(error)));
    });
  } finally {
    closeSync(dirFd);
  }
}

/**
 * Worker main loop: run one private workspace build, pull chunks from the
 * parent queue until empty, adopt the single build across chunks, and merge
 * chunk JUnit/timings into `tmp/unit-report.xml` and `tmp/unit-timings.json`.
 */
async function runUnitQueueWorker(
  workerRoot: string,
  container: string,
  workerIndex: number,
  token: string,
): Promise<number> {
  let active: ReturnType<typeof invocationChild> | undefined;
  let cancelled: NodeJS.Signals | undefined;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const listeners = signals.map((signal) => () => {
    cancelled = signal;
    if (active) void active.stop(signal);
  });
  signals.forEach((signal, index) => process.on(signal, listeners[index]!));
  let exitCode = 0;
  const chunkFilesToClean: string[] = [];
  let host: Awaited<ReturnType<typeof prepareSplitBatchBuild>> | undefined;
  try {
    const preparedTree = takePreparedTree(workerRoot);
    host = preparedTree
      ? prepareCopiedSplitBatchHost(workerRoot, preparedTree)
      : await prepareSplitBatchBuild(workerRoot, (child) => {
          active = child;
          if (cancelled) void child.stop(cancelled);
        });
    if (host.code !== 0 || cancelled) {
      return cancelled ? 128 + (osConstants.signals[cancelled] ?? 0) : host.code;
    }
    const completedChunks: Array<{ argv: string[] }> = [];
    while (!cancelled) {
      const next = await pullNextChunk(container, workerIndex, token);
      if (next.done) break;
      const xmlPath = join(workerRoot, `tmp/unit-chunk-${next.chunkIndex}.xml`);
      const timingsPath = join(workerRoot, `tmp/unit-chunk-${next.chunkIndex}.json`);
      chunkFilesToClean.push(xmlPath, timingsPath);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(host.attested ? host.issueTicket() : {}),
      };
      const argv = [
        process.execPath,
        "run",
        "--cwd",
        workerRoot,
        "test",
        ...(host.attested ? ["--internal-full-preparation"] : []),
        ...next.files.map((file) => join(workerRoot, file)),
        "--reporter=junit",
        `--reporter-outfile=${xmlPath}`,
        `--timings=${timingsPath}`,
        "--update-timings",
      ];
      const child = invocationChild(argv, { cwd: workerRoot, stdin: "inherit", env });
      active = child;
      if (cancelled) void child.stop(cancelled);
      await child.ready;
      const relay = async (stream: ReadableStream<Uint8Array>, channel: "stdout" | "stderr") => {
        for await (const chunk of stream) process[channel].write(chunk);
      };
      const results = await Promise.allSettled([
        child.exited,
        relay(child.stdout as ReadableStream<Uint8Array>, "stdout"),
        relay(child.stderr as ReadableStream<Uint8Array>, "stderr"),
      ]);
      await child.finish();
      active = undefined;
      const code = results[0].status === "fulfilled" ? results[0].value : 1;
      if (
        code !== 0 ||
        child.signalCode ||
        cancelled ||
        results.some((result) => result.status === "rejected")
      ) {
        exitCode = cancelled ? 128 + (osConstants.signals[cancelled] ?? 0) : code || 1;
        return exitCode;
      }
      completedChunks.push({ argv: ["--reporter-outfile", xmlPath, "--timings", timingsPath] });
    }
    if (cancelled) return 128 + (osConstants.signals[cancelled] ?? 0);
    if (completedChunks.length > 0) {
      const reportXml = join(workerRoot, "tmp/unit-report.xml");
      const reportTimings = join(workerRoot, "tmp/unit-timings.json");
      await mergeBatchReports(
        ["--reporter-outfile", reportXml, "--timings", reportTimings],
        completedChunks,
      );
    }
    return 0;
  } finally {
    host?.dispose();
    for (const file of chunkFilesToClean) rmSync(file, { force: true });
    signals.forEach((signal, index) => process.off(signal, listeners[index]!));
  }
}

if (import.meta.main) {
  const [workerRoot, container, rawIndex, token] = process.argv.slice(2);
  const workerIndex = Number(rawIndex);
  if (
    !workerRoot ||
    !container ||
    !token ||
    !Number.isSafeInteger(workerIndex) ||
    workerIndex < 0
  ) {
    console.error("Expected unit-queue-worker <workerRoot> <container> <workerIndex> <token>");
    process.exit(1);
  }
  try {
    process.exit(await runUnitQueueWorker(workerRoot, container, workerIndex, token));
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
