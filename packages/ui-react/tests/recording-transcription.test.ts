import { afterEach, expect, test } from "bun:test";
import { createStore } from "zustand/vanilla";
import {
  createRecordingStore,
  PROVIDER_MISMATCH,
  type RecordingStore,
} from "../src/lib/recordings.js";
import { updateHeld } from "../src/lib/update-holds.js";
import type { BrainUiServices } from "../src/root.js";
import type { LocalPartitions } from "../src/lib/local-partitions.js";

const stores: RecordingStore[] = [];
const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
afterEach(async () => {
  for (const s of stores.splice(0)) s.dispose();
  await Bun.sleep(5);
  if (oldNavigator) Object.defineProperty(globalThis, "navigator", oldNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
});
function fixture() {
  const locks = new Set<string>();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        async request(name: string, _opts: unknown, callback: (lock: unknown) => Promise<unknown>) {
          if (locks.has(name)) return callback(null);
          locks.add(name);
          try {
            return await callback({ name });
          } finally {
            locks.delete(name);
          }
        },
      },
    },
  });
  const data = new Map<string, unknown>();
  let inventoryGate: Promise<void> | undefined;
  let staleInventoryGate: Promise<void> | undefined;
  let beforeTranscribingPut: (() => void) | undefined;
  let generation = "initial";
  let refuseWrites = false;
  const handle = {
    async get(k: string) {
      return structuredClone(data.get(k));
    },
    async put(k: string, v: unknown) {
      data.set(k, structuredClone(v));
      if (k.startsWith("recording:index:") && (v as { state?: string }).state === "transcribing")
        beforeTranscribingPut?.();
    },
    async write(cs: Array<{ delete?: string; put?: string; value?: unknown }>) {
      if (refuseWrites) throw new DOMException("Device full", "QuotaExceededError");
      for (const c of cs) {
        if (c.delete) data.delete(c.delete);
        else data.set(c.put!, structuredClone(c.value));
      }
    },
    async list(prefix: string) {
      if (prefix === "recording:index:" && staleInventoryGate) {
        const rows = [...data]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, value]) => ({ key, value: structuredClone(value) }));
        const gate = staleInventoryGate;
        staleInventoryGate = undefined;
        await gate;
        return rows;
      }
      if (prefix === "recording:index:" && inventoryGate) await inventoryGate;
      return [...data]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, value]) => ({ key, value: structuredClone(value) }));
    },
  };
  const connection = createStore<{ accountKey: string | null; wsStatus: string }>(() => ({
    accountKey: "odysseus",
    wsStatus: "connected",
  }));
  const root = {
    apiBase: () => "/api",
    stores: { connection },
    authLock: { epoch: () => 0, state: createStore(() => ({ phase: "active" })) },
    request: async () => new Response("{}", { status: 404 }),
  } as unknown as BrainUiServices;
  const empty = {
    async get() {
      return undefined;
    },
    async list() {
      return [];
    },
  };
  const partitions = {
    open: (partition: string) => (partition === "unassigned" ? empty : handle),
    writerGeneration: () => generation,
    subscribeSignOut: () => () => {},
  } as unknown as LocalPartitions;
  const make = () => {
    const s = createRecordingStore({
      root,
      partitions,
      heldAccountKey: () => connection.getState().accountKey,
    });
    stores.push(s);
    return s;
  };
  const id = crypto.randomUUID(),
    blob = new Blob([new Uint8Array([1, 2, 3])]);
  return {
    data,
    connection,
    root,
    make,
    id,
    blob,
    beforeTranscribingPut(fn: () => void) {
      beforeTranscribingPut = fn;
    },
    advanceGeneration() {
      generation = "next";
    },
    refuseRepairWrites() {
      refuseWrites = true;
    },
    holdOldInventory() {
      let release!: () => void;
      staleInventoryGate = new Promise<void>((r) => {
        release = r;
      });
      return release;
    },
    blockInventory() {
      let release!: () => void;
      inventoryGate = new Promise<void>((r) => {
        release = r;
      });
      return () => {
        inventoryGate = undefined;
        release();
      };
    },
    async seed(state = "transcribing") {
      const hash = Buffer.from(
        await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
      ).toString("hex");
      data.set(`recording:index:${id}`, {
        id,
        state,
        mime: "audio/webm",
        durationMs: 1000,
        bytes: 3,
        savedThroughMs: 1000,
        contentHash: hash,
        chunkCount: 1,
        ...(state !== "saved" ? { transcribeRequestId: id } : {}),
      });
      data.set(`recording:chunk:${id}:00000000`, { index: 0, startMs: 0, endMs: 1000, data: blob });
      return {
        recordingId: id,
        sha256: hash,
        providerId: "fixture",
        status: "done",
        attemptId: "first",
        retryCount: 0,
        failures: [],
        text: "Odysseus original",
      };
    },
  };
}
test("delayed status recovery cannot overwrite another tab's durable edit", async () => {
  const f = fixture(),
    done = await f.seed();
  let release!: () => void,
    queries = 0;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.root.request = async () => {
    if (++queries === 1) await gate;
    return Response.json(done);
  };
  const a = f.make(),
    b = f.make();
  const pending = a.syncTranscriptions();
  while (!queries) await Bun.sleep(5);
  try {
    await b.syncTranscriptions();
    await b.saveTranscript("account:odysseus", f.id, "Penelope edited");
    expect((await b.get("account:odysseus", f.id))!.transcript).toBe("Penelope edited");
  } finally {
    release();
  }
  await pending;
  expect(
    (await a.get("account:odysseus", f.id))!.transcript,
    "delayed receipt preserves newer local text",
  ).toBe("Penelope edited");
});
test("offline discard replays only its explicit DELETE after reconnect without a mounted tray", async () => {
  const f = fixture();
  await f.seed();
  const methods: string[] = [];
  f.root.request = async (_url, init) => {
    methods.push(init?.method ?? "GET");
    return Response.json({ status: "consumed" });
  };
  const s = f.make();
  f.connection.setState({ wsStatus: "disconnected" });
  await s.discard("account:odysseus", f.id);
  expect(methods).toEqual([]);
  expect(f.data.has(`recording:tombstone:${f.id}`)).toBe(true);
  f.connection.setState({ wsStatus: "connected" });
  await Bun.sleep(30);
  expect(methods, "reconnect flushes queued deletion without audio").toEqual(["DELETE"]);
  expect(f.data.has(`recording:tombstone:${f.id}`)).toBe(false);
});
test("transcribing receipt holds service worker update reloads", async () => {
  const f = fixture(),
    done = await f.seed();
  f.root.request = async () => Response.json({ ...done, status: "transcribing", text: undefined });
  f.make();
  await Bun.sleep(10);
  expect(updateHeld(f.root), "a saved upload in progress holds update reload").toBe(true);
});
for (const initialProgress of [undefined, 0])
  test(`a request transport without transfer progress cannot claim lost audio was not sent (${initialProgress ?? "missing"})`, async () => {
    const f = fixture();
    await f.seed("saved");
    let calls = 0;
    f.root.request = async (url, init) => {
      if (url.endsWith("capabilities"))
        return Response.json({ capabilities: { savedAudio: true } });
      if (init?.method === "PUT") {
        calls++;
        if (initialProgress !== undefined) init.onUploadProgress?.(initialProgress);
        throw new TypeError("Lost reply after processing");
      }
      return new Response("{}", { status: 404 });
    };
    const s = f.make();
    await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
    expect(calls).toBe(1);
    const row = (await s.get("account:odysseus", f.id))!;
    expect(row.state, "missing progress leaves result unconfirmed").toBe("transcribing");
    expect(row.transcriptionMessage).toContain("Could not confirm");
  });

test("a lost PUT reply cannot invalidate a transcript edited after status recovery", async () => {
  const f = fixture(),
    done = await f.seed("saved");
  let uploaded = false,
    release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      uploaded = true;
      await gate;
      throw new TypeError("Lost reply");
    }
    return uploaded ? Response.json(done) : new Response("{}", { status: 404 });
  };
  const a = f.make(),
    b = f.make();
  await Bun.sleep(5);
  const pending = a.transcribe("account:odysseus", f.id, () => {}).catch(() => {});
  while (!uploaded) await Bun.sleep(1);
  try {
    await b.syncTranscriptions();
    await b.saveTranscript("account:odysseus", f.id, "Penelope edited");
  } finally {
    release();
  }
  await pending;
  expect(
    (await a.get("account:odysseus", f.id))!.state,
    "late transport error preserves ready state",
  ).toBe("transcript-ready");
  await a.syncTranscriptions();
  expect(
    (await a.get("account:odysseus", f.id))!.transcript,
    "later sync keeps the durable correction",
  ).toBe("Penelope edited");
});
test("a delayed missing receipt cannot regress a newer transcript edit", async () => {
  const f = fixture(),
    done = await f.seed();
  let release!: () => void,
    queries = 0;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.root.request = async () => {
    if (++queries === 1) {
      await gate;
      return new Response("{}", { status: 404 });
    }
    return Response.json(done);
  };
  const a = f.make(),
    b = f.make();
  const pending = a.syncTranscriptions();
  while (!queries) await Bun.sleep(1);
  try {
    await b.syncTranscriptions();
    await b.saveTranscript("account:odysseus", f.id, "Penelope edited");
  } finally {
    release();
  }
  await pending;
  expect((await a.get("account:odysseus", f.id))!.state, "delayed 404 preserves ready state").toBe(
    "transcript-ready",
  );
  await a.syncTranscriptions();
  expect((await a.get("account:odysseus", f.id))!.transcript).toBe("Penelope edited");
});
test("a transcript edited during upload preflight cannot be replaced by provider work", async () => {
  const f = fixture();
  await f.seed("saved");
  let preflight = false,
    calls = 0,
    release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) {
      preflight = true;
      await gate;
      return Response.json({ capabilities: { savedAudio: true } });
    }
    if (init?.method === "PUT") {
      calls++;
      return Response.json({});
    }
    return new Response("{}", { status: 404 });
  };
  const a = f.make(),
    b = f.make();
  const pending = a.transcribe("account:odysseus", f.id, () => {}).catch(() => {});
  while (!preflight) await Bun.sleep(1);
  try {
    await b.saveTranscript("account:odysseus", f.id, "Penelope edited");
  } finally {
    release();
  }
  await pending;
  expect(calls, "new local review stops the stale upload preflight").toBe(0);
  expect((await a.get("account:odysseus", f.id))!.state).toBe("transcript-ready");
});

test("the update hold is active before upload even while inventory reads are delayed", async () => {
  const f = fixture(),
    done = await f.seed("saved");
  let heldAtDispatch = false;
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      heldAtDispatch = updateHeld(f.root);
      return Response.json(done);
    }
    return new Response("{}", { status: 404 });
  };
  const s = f.make();
  await Bun.sleep(5);
  const release = f.blockInventory();
  try {
    await s.transcribe("account:odysseus", f.id, () => {});
    expect(heldAtDispatch, "update hold precedes the first HTTP upload byte").toBe(true);
  } finally {
    release();
  }
});

test("a stale inventory read cannot release the update hold during provider work", async () => {
  const f = fixture(),
    done = await f.seed("saved");
  let started = false,
    finish!: () => void;
  const provider = new Promise<void>((r) => {
    finish = r;
  });
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      started = true;
      await provider;
      return Response.json(done);
    }
    return new Response("{}", { status: 404 });
  };
  const s = f.make();
  await Bun.sleep(5);
  const release = f.holdOldInventory();
  const old = s.list("account:odysseus");
  const pending = s.transcribe("account:odysseus", f.id, () => {});
  while (!started) await Bun.sleep(1);
  await Bun.sleep(10);
  try {
    expect(updateHeld(f.root)).toBe(true);
    release();
    await old;
    expect(updateHeld(f.root), "stale inventory cannot release an in-flight update hold").toBe(
      true,
    );
  } finally {
    release();
    finish();
    await pending;
  }
});

test("status recovery during a partial upload cannot claim a subsequently processed request was not sent", async () => {
  const f = fixture(),
    done = await f.seed("saved");
  let started = false,
    finish!: () => void,
    receipt: unknown = null;
  const provider = new Promise<void>((r) => {
    finish = r;
  });
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      started = true;
      init.onUploadProgress?.(40);
      await provider;
      init.onUploadProgress?.(100);
      receipt = done;
      throw new TypeError("Lost processed reply");
    }
    return receipt ? Response.json(receipt) : new Response("{}", { status: 404 });
  };
  const s = f.make();
  await Bun.sleep(5);
  const pending = s.transcribe("account:odysseus", f.id, () => {}).catch(() => {});
  while (!started) await Bun.sleep(1);
  try {
    await s.syncTranscriptions();
  } finally {
    finish();
  }
  await pending;
  expect(
    (await s.get("account:odysseus", f.id))!.state,
    "active upload cannot be marked not sent by an early 404",
  ).toBe("transcribing");
  await s.syncTranscriptions();
  expect((await s.get("account:odysseus", f.id))!.transcript).toBe(done.text);
});

test("a deletion queued during status recovery is drained without another connection event", async () => {
  const f = fixture(),
    done = await f.seed();
  const other = crypto.randomUUID();
  f.data.set(`recording:index:${other}`, {
    ...(f.data.get(`recording:index:${f.id}`) as object),
    id: other,
    state: "failed",
    transcribeRequestId: other,
  });
  const methods: string[] = [];
  let started = false,
    release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.root.request = async (_url, init) => {
    const method = init?.method ?? "GET";
    methods.push(method);
    if (method === "GET") {
      started = true;
      await gate;
      return Response.json({ ...done, recordingId: _url.includes(other) ? other : f.id });
    }
    return Response.json({ status: "consumed" });
  };
  const s = f.make();
  await Bun.sleep(5);
  const pending = s.syncTranscriptions();
  while (!started) await Bun.sleep(1);
  try {
    f.connection.setState({ wsStatus: "disconnected" });
    await s.discard("account:odysseus", other);
    expect(f.data.has(`recording:tombstone:${other}`)).toBe(true);
    f.connection.setState({ wsStatus: "connected" });
  } finally {
    release();
  }
  await pending;
  await Bun.sleep(20);
  expect(methods, "queued deletion drains after the active recovery completes").toContain("DELETE");
  expect(f.data.has(`recording:tombstone:${other}`)).toBe(false);
});

test("an ambiguous upload stays recoverable while the host has not claimed its body yet", async () => {
  const f = fixture(),
    done = await f.seed("saved");
  let receipt: unknown = null,
    uploads = 0;
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      uploads++;
      init.onUploadProgress?.(0);
      throw new TypeError("Lost reply while host still reads body");
    }
    return receipt ? Response.json(receipt) : new Response("{}", { status: 404 });
  };
  const s = f.make();
  await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
  expect((await s.get("account:odysseus", f.id))!.state).toBe("transcribing");
  await s.syncTranscriptions();
  expect(
    (await s.get("account:odysseus", f.id))!.state,
    "early missing claim preserves an unconfirmed upload for polling",
  ).toBe("transcribing");
  receipt = done;
  await s.syncTranscriptions();
  expect(
    (await s.get("account:odysseus", f.id))!.transcript,
    "later provider receipt is recovered without another upload",
  ).toBe(done.text);
  expect(uploads).toBe(1);
});

for (const [status, error] of [
  [413, "recording_too_large"],
  [415, "recording_media_unsupported"],
  [400, "recording_hash_invalid"],
  [501, "saved_audio_unsupported"],
  [409, "speech_provider_unavailable"],
] as const)
  test(`definitive pre-claim ${status} rejection leaves audio reviewable`, async () => {
    const f = fixture();
    await f.seed("saved");
    let uploads = 0;
    f.root.request = async (url, init) => {
      if (url.endsWith("capabilities"))
        return Response.json({ capabilities: { savedAudio: true } });
      if (init?.method === "PUT") {
        uploads++;
        return Response.json(
          { error, message: "Recording rejected before provider dispatch." },
          { status },
        );
      }
      return new Response("{}", { status: 404 });
    };
    const s = f.make();
    await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
    await s.syncTranscriptions();
    const row = (await s.get("account:odysseus", f.id))!;
    expect(row.state, "definitive rejection ends pending state without a receipt").toBe("failed");
    expect(row.transcriptionMessage).toContain("Recording rejected");
    expect(row.bytes).toBe(3);
    expect(uploads).toBe(1);
  });

test("a disconnect after the pending marker commits restores the known never-dispatched recording", async () => {
  const f = fixture();
  await f.seed("saved");
  let uploads = 0;
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      uploads++;
      return Response.json({});
    }
    return new Response("{}", { status: 404 });
  };
  f.beforeTranscribingPut(() => f.connection.setState({ wsStatus: "disconnected" }));
  const s = f.make();
  await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
  expect(uploads).toBe(0);
  f.connection.setState({ wsStatus: "connected" });
  await s.syncTranscriptions();
  const row = (await s.get("account:odysseus", f.id))!;
  expect(row.state, "known pre-dispatch cancellation does not strand audio").toBe("failed");
  expect(row.transcriptionMessage).toContain("Not sent");
  expect(row.bytes).toBe(3);
});

for (const [status, error] of [
  [401, "authentication_required"],
  [500, "transcription_request_failed"],
  [413, "proxy_rejected"],
] as const)
  test(`unconfirmed HTTP ${status} without a pre-claim proof stays recoverable`, async () => {
    const f = fixture();
    await f.seed("saved");
    f.root.request = async (url, init) => {
      if (url.endsWith("capabilities"))
        return Response.json({ capabilities: { savedAudio: true } });
      if (init?.method === "PUT")
        return Response.json(
          { error, message: "Reply without a known pre-claim refusal." },
          { status },
        );
      return new Response("{}", { status: 404 });
    };
    const s = f.make();
    await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
    await s.syncTranscriptions();
    expect(
      (await s.get("account:odysseus", f.id))!.state,
      "HTTP status alone cannot prove the provider was never called",
    ).toBe("transcribing");
  });

test("auth loss during the pending-marker commit recovers a known never-dispatched recording after sign-in", async () => {
  const f = fixture();
  await f.seed("saved");
  let uploads = 0;
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      uploads++;
      return Response.json({});
    }
    return new Response("{}", { status: 404 });
  };
  f.beforeTranscribingPut(() => f.connection.setState({ accountKey: null }));
  const s = f.make();
  await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
  expect(uploads).toBe(0);
  f.connection.setState({ accountKey: "odysseus" });
  await s.syncTranscriptions();
  await Bun.sleep(20);
  const row = (await s.get("account:odysseus", f.id))!;
  expect(
    row.state,
    "known zero-dispatch cancellation is recovered only after account access returns",
  ).toBe("failed");
  expect(row.transcriptionMessage).toContain("Not sent");
  expect(row.bytes).toBe(3);
  expect(uploads).toBe(0);
});

for (const change of ["intent", "generation", "edit"] as const)
  test(`known cancellation recovery preserves a newer ${change}`, async () => {
    const f = fixture();
    await f.seed("saved");
    f.root.request = async (url) =>
      url.endsWith("capabilities")
        ? Response.json({ capabilities: { savedAudio: true } })
        : new Response("{}", { status: 404 });
    f.beforeTranscribingPut(() => f.connection.setState({ accountKey: null }));
    const s = f.make();
    await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
    const key = `recording:index:${f.id}`,
      row = f.data.get(key) as Record<string, unknown>;
    if (change === "intent") f.data.set(key, { ...row, transcribeRequestId: "newer-intent" });
    if (change === "generation") f.advanceGeneration();
    if (change === "edit")
      f.data.set(key, { ...row, state: "transcript-ready", transcript: "Penelope edited" });
    f.connection.setState({ accountKey: "odysseus" });
    await s.syncTranscriptions();
    await Bun.sleep(20);
    const after = (await s.get("account:odysseus", f.id))!;
    expect(after.state, "old zero-dispatch proof must not regress newer work").toBe(
      change === "edit" ? "transcript-ready" : "transcribing",
    );
    if (change === "intent") expect(after.transcribeRequestId).toBe("newer-intent");
    if (change === "edit") expect(after.transcript).toBe("Penelope edited");
  });

test("prepared cancellation survives recreating the store after authentication returns", async () => {
  const f = fixture();
  await f.seed("saved");
  let uploads = 0;
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      uploads++;
      return Response.json({});
    }
    return new Response("{}", { status: 404 });
  };
  f.beforeTranscribingPut(() => f.connection.setState({ accountKey: null }));
  const first = f.make();
  await expect(first.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
  first.dispose();
  f.connection.setState({ accountKey: "odysseus" });
  const restored = f.make();
  await restored.syncTranscriptions();
  await Bun.sleep(20);
  expect(
    (await restored.get("account:odysseus", f.id))!.state,
    "durable preparation proves no upload was invoked before store recreation",
  ).toBe("failed");
  expect(uploads).toBe(0);
});

test("auth loss after clearing the prepared marker retains zero-dispatch proof for the live store", async () => {
  const f = fixture();
  await f.seed("saved");
  let uploads = 0,
    writes = 0;
  f.root.request = async (url, init) => {
    if (url.endsWith("capabilities")) return Response.json({ capabilities: { savedAudio: true } });
    if (init?.method === "PUT") {
      uploads++;
      return Response.json({});
    }
    return new Response("{}", { status: 404 });
  };
  f.beforeTranscribingPut(() => {
    if (++writes === 2) f.connection.setState({ accountKey: null });
  });
  const s = f.make();
  await expect(s.transcribe("account:odysseus", f.id, () => {})).rejects.toThrow();
  expect(writes).toBe(2);
  f.connection.setState({ accountKey: "odysseus" });
  await s.syncTranscriptions();
  await Bun.sleep(20);
  expect(
    (await s.get("account:odysseus", f.id))!.state,
    "known cancellation after the final marker is recovered without uploading",
  ).toBe("failed");
  expect(uploads).toBe(0);
});

for (const field of ["transcription", "transcribeRequestId", "transcriptionMessage"] as const)
  test(`a retained recovery projection cannot hide newer ${field}`, async () => {
    const f = fixture(),
      done = await f.seed("failed");
    const key = `recording:index:${f.id}`;
    const index = {
      ...(f.data.get(key) as object),
      chunkCount: 2,
      transcriptionMessage: "Old notice",
      transcription: {
        ...done,
        status: "failed",
        text: undefined,
        failure: { reason: "rate_limit", retryable: true },
      },
    };
    f.data.set(key, index);
    f.refuseRepairWrites();
    const s = f.make();
    await s.recover("account:odysseus");
    expect(
      (await s.get("account:odysseus", f.id))!.chunkCount,
      "quota failure retained a real recovery projection",
    ).toBe(1);
    const value =
      field === "transcription"
        ? {
            ...done,
            status: "outcome_unknown" as const,
            text: undefined,
            failure: { reason: "outcome_unknown" as const, retryable: false },
          }
        : field === "transcribeRequestId"
          ? "newer-dispatch"
          : "Result unconfirmed";
    f.data.set(key, { ...index, [field]: value });
    expect(
      (await s.get("account:odysseus", f.id))![field],
      "new metadata invalidates the stale recovery projection",
    ).toEqual(value);
  });

// #3709: an upload names the service its confirmation showed; a retry stays with its attempt's service.
test("a named upload sends Speech-Provider and skips the effective-provider probe", async () => {
  const f = fixture(),
    done = await f.seed("saved");
  const seen: Array<{ url: string; provider: string | null }> = [];
  f.root.request = async (url, init) => {
    const provider = new Headers(init?.headers).get("speech-provider");
    seen.push({ url, provider });
    // The receipt names the service that actually transcribed: the one named.
    if (init?.method === "PUT") return Response.json({ ...done, providerId: provider });
    return new Response("{}", { status: 404 });
  };
  const s = f.make();
  await Bun.sleep(5);
  seen.length = 0;
  await s.transcribe("account:odysseus", f.id, () => {}, undefined, "alpha");
  expect(
    seen.filter((r) => r.url.endsWith("/transcription")).map((r) => r.provider),
    "SPEECH_PROVIDER_HEADER_IS_THE_CONFIRMED_ID",
  ).toEqual([null, "alpha"]);
  expect(
    seen.some((r) => r.url.endsWith("/voice/capabilities")),
    "a named upload does not ask for the effective provider",
  ).toBe(false);
  expect((await s.get("account:odysseus", f.id))!.state).toBe("transcript-ready");
  expect(
    (await s.get("account:odysseus", f.id))!.transcription?.providerId,
    "the stored receipt names the dispatched service",
  ).toBe("alpha");
});
test("a refusal names its code, so the tray can learn a service is gone", async () => {
  const f = fixture();
  await f.seed("saved");
  f.root.request = async (_url, init) =>
    init?.method === "PUT"
      ? Response.json(
          {
            error: "speech_provider_unavailable",
            message: "That dictation service isn't available on this host.",
          },
          { status: 409 },
        )
      : new Response("{}", { status: 404 });
  const s = f.make();
  await Bun.sleep(5);
  const error = await s
    .transcribe("account:odysseus", f.id, () => {}, undefined, "gamma")
    .catch((e: unknown) => e);
  expect((error as { code?: string }).code).toBe("speech_provider_unavailable");
  expect((error as Error).message).toBe("That dictation service isn't available on this host.");
  expect((await s.get("account:odysseus", f.id))!.chunkCount, "the recording is kept").toBe(1);
});
test("a retry refused for naming another service keeps the recording and says why", async () => {
  const f = fixture(),
    done = await f.seed("saved");
  const failed = {
    ...done,
    status: "failed",
    text: undefined,
    providerId: "alpha",
    failure: { reason: "provider_error", retryable: true },
    failures: [{ reason: "provider_error", retryable: true, attemptId: "first" }],
  };
  f.root.request = async (url, init) => {
    if (init?.method === "PUT")
      return Response.json(
        {
          error: "transcription_provider_mismatch",
          message: "Retry with the original transcription service.",
          receipt: failed,
        },
        { status: 409 },
      );
    if (url.endsWith("/transcription")) return Response.json(failed);
    return new Response("{}", { status: 404 });
  };
  const s = f.make();
  await Bun.sleep(5);
  await expect(s.transcribe("account:odysseus", f.id, () => {}, "first", "beta")).rejects.toThrow(
    PROVIDER_MISMATCH,
  );
  const row = (await s.get("account:odysseus", f.id))!;
  expect(row.state, "the stored receipt stands").toBe("failed");
  expect(row.transcription?.providerId, "the receipt keeps its own service").toBe("alpha");
  expect(row.chunkCount, "the audio stays on the device").toBe(1);
});
