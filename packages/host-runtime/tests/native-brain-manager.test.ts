import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNativeBrainManagerClient,
  decodeNativeDelta,
} from "../src/server/native-brain-manager-client";
import {
  bindNativeBrainSocket,
  createNativeBrainManager,
  nativeStoreMount,
  serveNativeBrainRequests,
  validateNativeBrainManagerConfig,
} from "../src/server/native-brain-manager";
import {
  nativeManagerFrame,
  nativeManagerRequest,
  NATIVE_REQUEST_BYTES,
  type NativeBrainManagerError,
  type NativeManagerRequest,
} from "../src/server/native-brain-manager-protocol";

const ID = "11111111-1111-4111-8111-111111111790";
const SECOND = "22222222-2222-4222-8222-222222221790";
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function stream(...parts: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}
const collect = async (body: ReadableStream<Uint8Array>) =>
  new Uint8Array(await new Response(body).arrayBuffer());
const config = () => ({
  storePath: "/mnt/odysseus",
  devicePath: "/dev/odysseus",
  socketPath: "/run/odysseus/native.sock",
  appGid: 1000,
  fsid: "11111111-1111-4111-8111-111111111790",
  brainUuid: "11111111111141118111111111111790",
  capacityBytes: 1024 ** 3,
  recoveryReserveBytes: 4096,
  operationTimeoutMs: 1000,
  maxDeltaBytes: 1024 ** 2,
});

test("fixed operations reject caller paths, command arguments and unsafe identities", () => {
  for (const operation of [
    { operation: "checkpoint", id: ID, path: "/another/brain" },
    { operation: "checkpoint", id: "../brain" },
    { operation: "release", id: ID, recursive: true },
    { operation: "delta", from: null, to: ID },
    { operation: "delta", from: ID, to: SECOND, command: ["/bin/sh"] },
    { operation: "resize", bytes: 2 ** 40 },
    { operation: "attestStage", id: ID, namespacePid: 1 },
    { operation: "readCheckpoint", id: ID, action: "file", path: "../private", maximum: 64 },
    { operation: "readStage", id: ID, action: "file", path: "/private", maximum: 64 },
    {
      operation: "readStage",
      id: ID,
      action: "file",
      path: "notes/odysseus.md",
      maximum: 64,
      workerUid: 0,
    },
    {
      operation: "readCheckpoint",
      id: ID,
      action: "file",
      path: "notes/odysseus.md",
      maximum: 64,
      rootPath: "/another/brain",
    },
  ])
    expect(
      nativeManagerRequest.safeParse(operation).success,
      "NATIVE_BROKER_NO_CALLER_PATH_OR_EXECUTION",
    ).toBe(false);
  expect(nativeManagerRequest.parse({ operation: "delta", from: ID, to: SECOND })).toEqual({
    operation: "delta",
    from: ID,
    to: SECOND,
  });
});

test("capacity and recovery allocation are explicit finite operator values", () => {
  expect(() => validateNativeBrainManagerConfig(config())).not.toThrow();
  for (const input of [
    { ...config(), capacityBytes: Infinity },
    { ...config(), capacityBytes: 0 },
    { ...config(), recoveryReserveBytes: undefined },
    { ...config(), recoveryReserveBytes: 4097 },
    { ...config(), recoveryReserveBytes: config().capacityBytes },
    { ...config(), maxDeltaBytes: -1 },
    { ...config(), storePath: "/mnt/odysseus/../other" },
    { ...config(), workerUid: 0 },
    { ...config(), workerUid: 21002 },
    {
      ...config(),
      appUid: 21001,
      workerUid: 21001,
      stageAllowanceBytes: 4096,
      stageBudgetBytes: 4096,
    },
  ])
    expect(
      () => validateNativeBrainManagerConfig(input as never),
      "NATIVE_NO_IMPLICIT_OR_UNBOUNDED_CAPACITY",
    ).toThrow();
});

test("managed mount must be one Btrfs top-level tree without nested brain mounts", () => {
  const top =
    "41 25 0:38 / /mnt/odysseus rw,nosuid,nodev - btrfs /dev/odysseus rw,nodiscard,subvolid=5,subvol=/\n";
  expect(nativeStoreMount(top, "/mnt/odysseus", "/mnt/odysseus/brain").source).toBe(
    "/dev/odysseus",
  );
  for (const input of [
    top.replace("btrfs", "ext4"),
    top.replace(" / /mnt", " /brain /mnt"),
    top + "42 41 0:39 / /mnt/odysseus/brain/workspaces rw - ext4 /dev/other rw\n",
    top + "42 41 0:38 / /mnt/odysseus rw - btrfs /dev/odysseus rw\n",
  ]) {
    expect(
      () => nativeStoreMount(input, "/mnt/odysseus", "/mnt/odysseus/brain"),
      "NATIVE_COMPLETE_SINGLE_SUBVOLUME_TOPOLOGY",
    ).toThrow();
  }
});

test("broker framing preserves raw native bytes with fragmented headers and success only after EOF", async () => {
  const raw = Uint8Array.from([98, 116, 114, 102, 115, 0, 1, 255]);
  const bytes = nativeManagerFrame(1, raw),
    end = nativeManagerFrame(2, encode({ ok: true, exitCode: 0, bytes: raw.byteLength }));
  const decoded = decodeNativeDelta(
    stream(bytes.slice(0, 2), bytes.slice(2, 6), bytes.slice(6), end.slice(0, 4), end.slice(4)),
    64,
  );
  expect(await collect(decoded.stream), "NATIVE_DELTA_RAW_STREAM_UNCHANGED").toEqual(raw);
  expect(await decoded.completed).toEqual({ exitCode: 0, bytes: raw.byteLength });
});

test("native EOF alone never proves successful broker completion", async () => {
  const decoded = decodeNativeDelta(stream(nativeManagerFrame(1, Uint8Array.from([1, 2, 3]))), 64);
  await expect(collect(decoded.stream), "NATIVE_DELTA_REQUIRES_MANAGER_COMPLETION").rejects.toThrow(
    "before its broker completion",
  );
  await expect(decoded.completed).rejects.toThrow("before its broker completion");
});

test("failed, mismatched and trailing completion cannot be called a complete delta", async () => {
  const data = nativeManagerFrame(1, Uint8Array.from([1]));
  const unproven = "Native manager did not prove successful delta completion.";
  for (const [parts, refusal] of [
    [[data, nativeManagerFrame(2, encode({ ok: true, exitCode: 1, bytes: 1 }))], unproven],
    [[data, nativeManagerFrame(2, encode({ ok: true, exitCode: 0, bytes: 2 }))], unproven],
    [
      [
        data,
        nativeManagerFrame(2, encode({ ok: true, exitCode: 0, bytes: 1 })),
        Uint8Array.from([0]),
      ],
      "Native delta contained bytes after broker completion.",
    ],
  ] as const) {
    const decoded = decodeNativeDelta(stream(...parts), 64);
    await expect(
      collect(decoded.stream),
      "NATIVE_NO_FALSE_COMPLETE_OR_TRAILING_BYTES",
    ).rejects.toThrow(refusal);
    await expect(decoded.completed).rejects.toThrow(refusal);
  }
});

test("output bound and consumer cancellation reject completion", async () => {
  const over = decodeNativeDelta(stream(nativeManagerFrame(1, Uint8Array.from([1, 2]))), 1);
  await expect(collect(over.stream), "NATIVE_DELTA_OUTPUT_BOUND").rejects.toThrow("bound");
  await expect(over.completed).rejects.toThrow();
  const cancelled = decodeNativeDelta(new ReadableStream({ start() {} }), 64);
  await cancelled.stream.cancel(new Error("Odysseus stopped"));
  await expect(cancelled.completed, "NATIVE_CANCEL_NEVER_SUCCESS").rejects.toThrow(
    "Odysseus stopped",
  );
});

test("unprivileged app cannot create the native management service", async () => {
  if (process.geteuid?.() === 0) return; // Native root service is qualified separately on its disposable managed store.
  await expect(
    createNativeBrainManager(config()),
    "NATIVE_APP_RECEIVES_NO_ADMINISTRATIVE_AUTHORITY",
  ).rejects.toThrow("trusted Linux x86-64 root service");
});

/** Actual Unix transport; this fixture is not a Btrfs qualification substitute. */
test("Unix client sends only fixed identities and returns raw delta plus completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-socket-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const requests: NativeManagerRequest[] = [],
    raw = Uint8Array.from([0, 1, 2, 3]);
  const service = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      const message = nativeManagerRequest.parse(await request.json());
      requests.push(message);
      if (message.operation === "delta")
        return new Response(
          stream(
            nativeManagerFrame(1, raw),
            nativeManagerFrame(2, encode({ ok: true, exitCode: 0, bytes: raw.byteLength })),
          ),
          { headers: { "content-type": "application/x-brain-native-delta" } },
        );
      return Response.json({ id: ID, state: "deleted" });
    },
  });
  cleanups.push(() => service.stop(true));
  const client = createNativeBrainManagerClient({ socketPath, timeoutMs: 1000, maxDeltaBytes: 64 });
  const delta = await client.delta(ID, SECOND);
  expect(await collect(delta.stream)).toEqual(raw);
  expect(await delta.completed).toEqual({ exitCode: 0, bytes: 4 });
  expect(await client.release(ID)).toEqual({ id: ID, state: "deleted" });
  expect(requests).toEqual([
    { operation: "delta", from: ID, to: SECOND },
    { operation: "release", id: ID },
  ]);
});

test("Unix park requests retain an optional native generation expectation", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-park-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const requests: NativeManagerRequest[] = [];
  const service = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      requests.push(nativeManagerRequest.parse(await request.json()));
      return Response.json({ id: ID, access: null });
    },
  });
  cleanups.push(() => service.stop(true));
  const client = createNativeBrainManagerClient({ socketPath, timeoutMs: 1000, maxDeltaBytes: 64 });
  await client.poolPark(ID, undefined, SECOND);
  await client.poolPark(ID);
  expect(requests, "NATIVE_PARK_EXPECTATION_REACHES_MANAGER").toEqual([
    { operation: "poolPark", id: ID, expectedAccess: SECOND },
    { operation: "poolPark", id: ID },
  ]);
  for (const expectedAccess of ["../other", "/srv/ithaca", null, 1])
    expect(
      nativeManagerRequest.safeParse({ operation: "poolPark", id: ID, expectedAccess }).success,
      "NATIVE_PARK_EXPECTATION_IS_ONE_GENERATED_IDENTITY",
    ).toBe(false);
});

test("Unix source creation explicitly opts into permanent withdrawal without changing legacy calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-withdrawal-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const requests: NativeManagerRequest[] = [];
  const service = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      const input = nativeManagerRequest.parse(await request.json());
      requests.push(input);
      return Response.json({
        id: ID,
        ...(input.operation === "poolCreate" && input.permanentWithdrawal
          ? { publicationRevoked: false }
          : {}),
      });
    },
  });
  cleanups.push(() => service.stop(true));
  const client = createNativeBrainManagerClient({ socketPath, timeoutMs: 1000, maxDeltaBytes: 64 });
  expect(
    await client.poolCreate(ID, "source", null, 4096, undefined, true),
    "PERMANENT_WITHDRAWAL_RECEIPT_REACHES_CALLER",
  ).toMatchObject({ publicationRevoked: false });
  await client.poolCreate(SECOND, "source", null, 4096);
  await client.poolPublish(ID, SECOND, "ithaca", undefined, [ID, null]);
  expect(requests, "PERMANENT_WITHDRAWAL_OPTION_REACHES_NATIVE_KEEPER").toEqual([
    {
      operation: "poolCreate",
      id: ID,
      purpose: "source",
      from: null,
      allowanceBytes: 4096,
      permanentWithdrawal: true,
    },
    { operation: "poolCreate", id: SECOND, purpose: "source", from: null, allowanceBytes: 4096 },
    { operation: "poolPublish", id: ID, view: SECOND, name: "ithaca", expectedRoots: [ID, null] },
  ]);
  for (const permanentWithdrawal of [false, null, 1, "true"])
    expect(
      nativeManagerRequest.safeParse({
        operation: "poolCreate",
        id: ID,
        purpose: "source",
        from: null,
        allowanceBytes: 4096,
        permanentWithdrawal,
      }).success,
    ).toBe(false);
  for (const expectedRoots of [[], [ID, null, SECOND], ["../ithaca"], [1]])
    expect(
      nativeManagerRequest.safeParse({
        operation: "poolPublish",
        id: ID,
        view: SECOND,
        name: "ithaca",
        expectedRoots,
      }).success,
      "NATIVE_PUBLICATION_EXPECTATION_IS_BOUNDED_ROOT_IDENTITIES",
    ).toBe(false);
});

test("lost Unix response is unknown and never an inferred absence or automatic retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-lost-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let requests = 0,
    release!: () => void;
  // The reply never comes before the client gives up: the request must reach the
  // service (the outcome is then unknown), whatever the host's load.
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = Bun.serve({
    unix: socketPath,
    async fetch() {
      requests++;
      await held;
      return Response.json({ id: ID });
    },
  });
  cleanups.push(() => {
    release();
    service.stop(true);
  });
  const client = createNativeBrainManagerClient({ socketPath, timeoutMs: 1000, maxDeltaBytes: 64 });
  const error = await client.checkpoint(ID).then(
    () => {
      throw Error("Expected a lost response");
    },
    (error) => error as NativeBrainManagerError,
  );
  expect(error.code, "NATIVE_INTERRUPTED_MUTATION_OUTCOME_UNKNOWN").toBe("unknown");
  expect(requests, "NATIVE_NO_BLIND_CHECKPOINT_RETRY").toBe(1);
});

test("unreadable successful response does not erase mutation uncertainty", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-receipt-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const service = Bun.serve({
    unix: socketPath,
    fetch() {
      return new Response("{", { headers: { "content-type": "application/json" } });
    },
  });
  cleanups.push(() => service.stop(true));
  const client = createNativeBrainManagerClient({ socketPath });
  const error = await client.checkpoint(ID).then(
    () => {
      throw Error("Expected unreadable receipt");
    },
    (error) => error as NativeBrainManagerError,
  );
  expect(error.code, "NATIVE_UNREADABLE_RECEIPT_RETAINS_UNKNOWN_OWNERSHIP").toBe("unknown");
});

test("stage authority has a fixed app owner and finite allowance/aggregate budget", () => {
  const stage = { ...config(), appUid: 1000, stageAllowanceBytes: 4096, stageBudgetBytes: 8192 };
  expect(() => validateNativeBrainManagerConfig(stage)).not.toThrow();
  expect(
    () => validateNativeBrainManagerConfig({ ...stage, appUid: 0 }),
    "NATIVE_ROOT_APP_KEEPS_WARNING_POLICY",
  ).not.toThrow();
  for (const bad of [
    { ...stage, appUid: -1 },
    { ...stage, appUid: 0xffffffff },
    { ...stage, appUid: undefined },
    { ...stage, stageBudgetBytes: Infinity },
    { ...stage, stageAllowanceBytes: 4097 },
    { ...stage, stageBudgetBytes: 4096, stageAllowanceBytes: 8192 },
  ]) {
    expect(
      () => validateNativeBrainManagerConfig(bad as never),
      "NATIVE_STAGE_FIXED_FINITE_AUTHORITY",
    ).toThrow();
  }
  for (const extra of [{ uid: 0 }, { path: "/another/stage" }, { command: ["/bin/sh"] }]) {
    expect(
      nativeManagerRequest.safeParse({
        operation: "prepareStage",
        id: ID,
        checkpointId: SECOND,
        allowanceBytes: 4096,
        ...extra,
      }).success,
    ).toBe(false);
  }
});

test("stage metadata binds its lower checkpoint and requires framed completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-stage-")),
    socketPath = join(root, "manager.sock"),
    seen: unknown[] = [];
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const row = new TextEncoder().encode(
    JSON.stringify({ pathHex: Buffer.from("notes/odysseus.md").toString("hex"), kind: "entry" }) +
      "\n",
  );
  const service = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      seen.push(await request.json());
      return new Response(
        stream(
          nativeManagerFrame(1, row),
          nativeManagerFrame(2, encode({ ok: true, exitCode: 0, bytes: row.length })),
        ),
        {
          headers: {
            "content-type": "application/x-brain-native-stage",
            "x-brain-stage-id": ID,
            "x-brain-stage-checkpoint": SECOND,
            "x-brain-stage-lower": "11111111111141118111111111111790",
          },
        },
      );
    },
  });
  cleanups.push(() => service.stop(true));
  const client = createNativeBrainManagerClient({ socketPath }),
    receipt = await client.inspectStage(ID),
    changes = [];
  for await (const change of receipt.changes) changes.push(change);
  expect(changes).toEqual([
    { pathHex: Buffer.from("notes/odysseus.md").toString("hex"), kind: "entry" },
  ]);
  expect(receipt.checkpointId).toBe(SECOND);
  expect(await receipt.completed).toEqual({ exitCode: 0, bytes: row.length });
  expect(seen).toEqual([{ operation: "inspectStage", id: ID }]);
});

test("the actual Unix endpoint accepts bounded long escaped stat paths and rejects oversized bodies", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-long-stat-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const seen: string[] = [];
  const service = serveNativeBrainRequests(socketPath, {
    run: async (request: NativeManagerRequest) => {
      if (request.operation !== "readCheckpoint") throw Error("unexpected operation");
      seen.push(request.path);
      return Response.json({
        id: SECOND,
        token: ID,
        socketPath: join(root, "reader.sock"),
        workerUid: 31000,
        maximum: request.maximum,
      });
    },
  } as never);
  cleanups.push(() => service.stop(true));
  const { request } = await import("node:http");
  const send = (body: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: "/native-brain",
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (part) => {
            text += part;
          });
          response.on("end", () => resolve({ status: response.statusCode!, body: text }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  for (const path of [
    Array.from({ length: 260 }, () => "ithaca").join("/"),
    Array.from({ length: 200 }, () => String.fromCharCode(34) + "Ω").join("/"),
    Array.from({ length: 10000 }, () => String.fromCharCode(1, 2, 34) + "Ω").join("/"),
  ]) {
    expect(
      nativeManagerRequest.safeParse({
        operation: "readCheckpoint",
        id: ID,
        path,
        action: "stat",
        maximum: 0,
      }).success,
    ).toBe(true);
    const answer = await send(
      JSON.stringify({ operation: "readCheckpoint", id: ID, path, action: "stat", maximum: 0 }),
    );
    expect(answer.status, "SCHEMA_ACCEPTED_STAT_REACHES_ACTUAL_UNIX_ENDPOINT").toBe(200);
    expect(JSON.parse(answer.body).id).toBe(SECOND);
    expect(seen.at(-1), "LONG_PATH_IS_A_REQUEST_NOT_A_CONTROL_REPLY").toBe(path);
  }
  expect(seen).toHaveLength(3);
  let refused = false;
  try {
    const oversized = await send(
      JSON.stringify({
        operation: "readCheckpoint",
        id: ID,
        path: "x".repeat(NATIVE_REQUEST_BYTES),
        action: "stat",
        maximum: 0,
      }),
    );
    refused = oversized.status >= 400;
  } catch (error) {
    refused = ["EPIPE", "ECONNRESET"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
  expect(refused, "OVERSIZED_BODY_IS_REFUSED_BEFORE_ENGINE").toBe(true);
  expect(seen).toHaveLength(3);
});

test("the fixed reader receives escaped long metadata requests over stdin before its identity guard", async () => {
  const { startNativeCheckpointRead } = await import("../src/server/native-checkpoint-reader.js");
  const root = mkdtempSync(join(tmpdir(), "odysseus-reader-stdin-")),
    fd = openSync(root, "r"),
    uid = process.getuid!();
  const path = Array.from({ length: 10000 }, () => String.fromCharCode(1, 2, 34) + "Ω").join("/");
  const request = { action: "stat" as const, path, maximum: 0 };
  expect(Buffer.byteLength(JSON.stringify(request))).toBeGreaterThan(128 * 1024);
  try {
    // An intentionally identical identity must be refused on root and unprivileged
    // hosts alike. Reaching this guard proves the real helper parsed bounded stdin
    // without attempting an over-limit single argv; no private read is claimed.
    await expect(
      startNativeCheckpointRead({
        id: ID,
        socketPath: join(root, "reader.sock"),
        token: "ithaca",
        workerUid: uid,
        appUid: uid,
        appGid: process.getgid!(),
        rootFd: fd,
        timeoutMs: 1000,
        maximum: 0,
        request,
      }),
      "LONG_REQUEST_REACHES_FIXED_READER_IDENTITY_GUARD",
    ).rejects.toThrow("fixed separate reader identity required");
  } finally {
    closeSync(fd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Unix client refuses a control reply above 64 KiB independently of request capacity", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-control-reply-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const server = Bun.serve({
    unix: socketPath,
    fetch: () =>
      Response.json(
        ++calls === 1 ? { padding: "x".repeat(64 * 1024) } : { id: ID, state: "deleted" },
      ),
  });
  cleanups.push(() => server.stop(true));
  const client = createNativeBrainManagerClient({ socketPath });
  await expect(
    client.ready(),
    "CONTROL_REPLY_BOUND_DOES_NOT_INHERIT_REQUEST_CAPACITY",
  ).rejects.toThrow("control response exceeded its bound");
  expect(await client.release(ID), "OVERSIZED_REPLY_DOES_NOT_LATCH_THE_CLIENT").toEqual({
    id: ID,
    state: "deleted",
  });
});

test("the Unix endpoint keeps a delta stream open across a pause longer than Bun's default 10 s idle timeout (#5250)", async () => {
  // Kept real time: Bun's idle timer is native, so no JavaScript clock advances
  // it. A 12 s stall inside a btrfs send stream outlasts the 10 s default by 2 s.
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-idle-")),
    socketPath = join(root, "manager.sock");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const raw = Uint8Array.from([7, 8, 9]);
  const service = serveNativeBrainRequests(socketPath, {
    run: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(nativeManagerFrame(1, raw));
            await Bun.sleep(12_000);
            controller.enqueue(
              nativeManagerFrame(2, encode({ ok: true, exitCode: 0, bytes: raw.byteLength })),
            );
            controller.close();
          },
        }),
        { headers: { "content-type": "application/x-brain-native-delta" } },
      ),
  } as never);
  cleanups.push(() => service.stop(true));
  const client = createNativeBrainManagerClient({
    socketPath,
    timeoutMs: 25_000,
    maxDeltaBytes: 64,
  });
  const delta = await client.delta(ID, SECOND);
  expect(await collect(delta.stream), "NATIVE_STALLED_DELTA_IS_NOT_CUT_BY_IDLE_TIMEOUT").toEqual(
    raw,
  );
  expect(await delta.completed).toEqual({ exitCode: 0, bytes: 3 });
}, 28_000);

for (const step of ["chownSync", "chmodSync"] as const)
  test(`a failed ${step} while securing the socket leaves no orphan that wedges the next boot (#5250)`, () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-native-wedge-")),
      socketPath = join(root, "manager.sock");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const manager = { run: async () => Response.json({ id: ID, state: "deleted" }) } as never;
    // Ownership is root:appGid on the qualified host; the spies stand in for it so
    // this proof runs unprivileged, with the first boot's ownership step failing.
    const chown = spyOn(fs, "chownSync").mockImplementation(() => {}),
      chmod = spyOn(fs, "chmodSync").mockImplementation(() => {});
    cleanups.push(() => {
      chown.mockRestore();
      chmod.mockRestore();
    });
    (step === "chownSync" ? chown : chmod).mockImplementationOnce(() => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    });
    expect(() => bindNativeBrainSocket(socketPath, 1000, manager)).toThrow("EPERM");
    // The second boot is the proof: an orphaned socket refuses it with "Native manager socket already exists".
    const server = bindNativeBrainSocket(socketPath, 1000, manager);
    cleanups.push(() => server.stop(true));
    expect(existsSync(socketPath), "NEXT_BOOT_BINDS_AFTER_A_FAILED_ONE").toBe(true);
  });
