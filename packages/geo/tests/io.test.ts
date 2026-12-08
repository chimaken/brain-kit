import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geoConfigSchema } from "../src/config.js";
import { GeoTransport, type GeoRuntimeOptions } from "../src/server/io.js";
import { tryAdmissionLock } from "../src/server/admission-lock.js";
import { fileURLToPath } from "node:url";
import { registeredResponseDeadline } from "./helpers/registered-response-deadline.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup(
  fetchImpl: GeoRuntimeOptions["fetchImpl"],
  options: Record<string, unknown> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "brain-geo-io-"));
  roots.push(root);
  const config = geoConfigSchema.parse({
    userAgent: "brain-geo-fixture/1.0",
    cacheDir: root,
    minimumIntervalMs: 0,
    ...options,
  });
  return {
    root,
    config,
    io: new GeoTransport(config, { fetchImpl, admissionDir: join(root, "admission") }),
  };
}
const decode = (raw: unknown): { places: string[] } => {
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("places" in raw) ||
    !Array.isArray(raw.places) ||
    !raw.places.every((x) => typeof x === "string")
  )
    throw new Error("Invalid fixture.");
  return { places: raw.places };
};
const endpoint = "https://geo.example.invalid";
const ask = (
  io: GeoTransport,
  q = "one",
  service: "nominatim" | "overpass" | "osrm" = "nominatim",
) => io.request(service, endpoint, endpoint + "/search?q=" + q, {}, decode);
/** The admission lock path for `endpoint` under `root`'s admission directory. */
const lockPath = async (root: string) =>
  join(
    root,
    "admission",
    (await readdir(join(root, "admission"))).find((x) => x.endsWith(".lock.db"))!,
  );
/** Whether another connection could take admission now. Never removes anything. */
async function admissionFree(root: string): Promise<boolean> {
  const lock = await tryAdmissionLock(await lockPath(root));
  lock?.release();
  return lock !== undefined;
}

describe("shared geo request admission and cache", () => {
  test("a separate client reads a nonempty disk cache with its actual fetch age", async () => {
    let requests = 0;
    const { root, config, io } = await setup(async () => {
      requests++;
      return Response.json({ places: ["Ithaca"] });
    });
    const first = await ask(io),
      second = await ask(
        new GeoTransport(config, {
          fetchImpl: async () => {
            throw new Error("Cache must answer");
          },
          admissionDir: join(root, "admission"),
        }),
      );
    expect(first.value!.places.length).toBeGreaterThan(0);
    expect(second.value).toEqual(first.value);
    expect(second.source).toMatchObject({
      fromCache: true,
      requestSent: false,
      fetchedAt: first.source.fetchedAt,
    });
    expect(second.source.cacheAgeMs!).toBeGreaterThanOrEqual(0);
    expect(requests).toBe(1);
  });

  test("a genuine empty response caches while transient failures remain retryable", async () => {
    let requests = 0;
    const { io } = await setup(async () => {
      requests++;
      return requests === 1 ? new Response("down", { status: 503 }) : Response.json({ places: [] });
    });
    expect((await ask(io)).error!.code).toBe("http");
    expect((await ask(io)).value).toEqual({ places: [] });
    expect((await ask(io)).source.fromCache).toBe(true);
    expect(requests).toBe(2);
  });

  test("expired, future-dated and malformed cache entries cannot answer as fresh evidence", async () => {
    let requests = 0;
    const { root, io } = await setup(
      async () => {
        requests++;
        return Response.json({ places: ["Ithaca"] });
      },
      { cacheTtlMs: 60_000 },
    );
    await ask(io);
    const cachePath = join(root, "responses", (await readdir(join(root, "responses")))[0]!);
    for (const cached of [
      { version: 1, fetchedAt: Date.now() - 60_001, payload: { places: ["stale"] } },
      { version: 1, fetchedAt: Date.now() + 60_000, payload: { places: ["future"] } },
      { version: 1, fetchedAt: Date.now(), payload: { wrong: "shape" } },
    ]) {
      await writeFile(cachePath, JSON.stringify(cached));
      expect((await ask(io)).value).toEqual({ places: ["Ithaca"] });
    }
    expect(requests).toBe(4);
  });

  test("HTTP admission denial persists across clients and is distinct from no match", async () => {
    let requests = 0;
    const { root, config, io } = await setup(async () => {
      requests++;
      return new Response("busy", { status: 429, headers: { "Retry-After": "60" } });
    });
    const first = await ask(io);
    expect(first.error).toMatchObject({ code: "admission_denied", httpStatus: 429 });
    const second = await ask(
      new GeoTransport(config, {
        fetchImpl: async () => {
          requests++;
          return Response.json({ places: ["Should not request"] });
        },
        admissionDir: join(root, "admission"),
      }),
      "two",
    );
    expect(second.error).toMatchObject({ code: "admission_denied" });
    expect(second.source.requestSent).toBe(false);
    expect(second.value).toBeNull();
    expect(requests).toBe(1);
  });

  test("Overpass 504 means resource admission; an OSRM 504 remains a genuine upstream failure", async () => {
    const overpass = await setup(async () => new Response("resource admission", { status: 504 }));
    expect((await ask(overpass.io, "one", "overpass")).error!.code).toBe("admission_denied");
    const osrm = await setup(async () => new Response("upstream timeout", { status: 504 }));
    expect((await ask(osrm.io, "one", "osrm")).error).toMatchObject({
      code: "http",
      httpStatus: 504,
    });
  });

  test("the public floor cannot be lowered and applies between actual dispatch times", async () => {
    const starts: number[] = [],
      { io } = await setup(async () => {
        starts.push(Date.now());
        return Response.json({ places: ["Ithaca"] });
      });
    const url = "https://nominatim.openstreetmap.org";
    const results = await Promise.all(
      ["one", "two", "three"].map((q) =>
        io.request("nominatim", url, url + "/search?q=" + q, {}, decode),
      ),
    );
    expect(results.map((r) => r.error)).toEqual([null, null, null]);
    expect(starts).toHaveLength(3);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1_000);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(1_000);
  });

  test("one connection covers FOSSGIS routing and Overpass endpoint aliases", async () => {
    let active = 0,
      peak = 0;
    const starts: number[] = [],
      { io } = await setup(async () => {
        starts.push(Date.now());
        active++;
        peak = Math.max(peak, active);
        await Bun.sleep(30);
        active--;
        return Response.json({ places: ["Ithaca"] });
      });
    const endpoints = [
      "https://routing.openstreetmap.de/routed-foot/route/v1",
      "https://overpass-api.de/api/interpreter",
      "https://lz4.overpass-api.de/api/interpreter",
      "https://gall.openstreetmap.de/api/interpreter",
      "https://lambert.openstreetmap.de/api/interpreter",
    ];
    const results = await Promise.all(
      endpoints.map((url, i) => io.request(i === 0 ? "osrm" : "overpass", url, url, {}, decode)),
    );
    expect(results.map((r) => r.error)).toEqual([null, null, null, null, null]);
    expect(starts).toHaveLength(5);
    expect(peak).toBe(1);
    for (let i = 1; i < starts.length; i++)
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1_000);
  });

  test("a live owner keeps admission closed within the budget, and its release reopens it (#5252)", async () => {
    let requests = 0;
    const { root, io } = await setup(
      async () => {
        requests++;
        return Response.json({ places: ["Ithaca"] });
      },
      { admissionWaitMs: 100 },
    );
    await ask(io);
    const owner = (await tryAdmissionLock(await lockPath(root)))!;
    expect(owner, "OWNER_TAKES_ADMISSION").toBeDefined();
    const result = await ask(io, "other");
    expect(result.error, "LIVE_OWNER_HOLDS_ADMISSION").toMatchObject({
      code: "admission_timeout",
      message: "Geo request admission is busy; no request sent.",
    });
    expect(result.source.requestSent).toBe(false);
    expect(requests).toBe(1);
    owner.release();
    expect((await ask(io, "other")).error, "RELEASED_OWNER_REOPENS_ADMISSION").toBeNull();
    expect(requests).toBe(2);
  });

  test("a rate floor that could not be persisted keeps admission closed until it passes, then reopens (#5252)", async () => {
    const floorMs = 600;
    let requests = 0;
    const { root, io } = await setup(
      async () => {
        requests++;
        return Response.json({ places: ["Ithaca"] });
      },
      { minimumIntervalMs: floorMs, admissionWaitMs: 100 },
    );
    const instrumented = io as unknown as {
      writeAtomic(path: string, value: unknown): Promise<void>;
    };
    const persist = instrumented.writeAtomic.bind(io);
    let writes = 0;
    instrumented.writeAtomic = async (path, value) => {
      if (++writes === 2) throw new Error("Fixture post-dispatch state failure");
      await persist(path, value);
    };
    const failedAt = performance.now();
    expect((await ask(io)).error, "UNPERSISTED_FLOOR_REPORTED").toMatchObject({
      code: "cache_unavailable",
      message:
        "Geo rate state could not be persisted; admission stays closed until the rate floor passes.",
    });
    expect(await admissionFree(root), "UNPERSISTED_FLOOR_HOLDS_ADMISSION").toBe(false);
    await Bun.sleep(Math.max(0, floorMs + 50 - (performance.now() - failedAt)));
    expect(await admissionFree(root), "UNPERSISTED_FLOOR_RELEASES_ADMISSION").toBe(true);
    expect(requests).toBe(1);
  });

  test("invalid or library-only User-Agent refuses before dispatch", async () => {
    let requests = 0;
    for (const userAgent of ["", "undici", "node/24"]) {
      const { io } = await setup(
        async () => {
          requests++;
          return Response.json({ places: ["Ithaca"] });
        },
        { userAgent },
      );
      expect((await ask(io)).error).toMatchObject({ code: "configuration" });
    }
    expect(requests).toBe(0);
  });

  // Classification must reach its body guard, even after slow real admission
  // persistence. The deliberately short timeout belongs to the stalled case.
  for (const admissionDelayMs of [0, 150]) {
    for (const subject of [
      { name: "malformed JSON", body: "{", code: "bad_response" },
      { name: "wrong-shape JSON", body: JSON.stringify({ wrong: "shape" }), code: "bad_response" },
      { name: "oversized body", body: "x".repeat(5 * 1024 * 1024 + 1), code: "response_limit" },
    ] as const) {
      test(`${subject.name} keeps its classification after ${admissionDelayMs}ms admission persistence`, async () => {
        const requests: string[] = [],
          writes: string[] = [];
        const { io, root } = await setup(
          async (url) => {
            requests.push(url);
            return new Response(subject.body);
          },
          { timeoutMs: 5_000 },
        );
        // Instance-local observation of the existing private writer, retaining
        // its fsync/rename. No mock persistence or production injection seam.
        const instrumented = io as unknown as {
          writeAtomic(path: string, value: unknown): Promise<void>;
        };
        const persist = instrumented.writeAtomic.bind(io);
        let delayedWriteCompleted = false;
        instrumented.writeAtomic = async (path, value) => {
          writes.push(path);
          if (writes.length === 2) await Bun.sleep(admissionDelayMs);
          await persist(path, value);
          if (writes.length === 2) delayedWriteCompleted = true;
        };
        expect(Buffer.byteLength(subject.body)).toBeGreaterThan(0);
        const result = await ask(io);
        expect(result.error?.code).toBe(subject.code);
        expect(result.value).toBeNull();
        expect(result.source).toMatchObject({ requestSent: true, fromCache: false });
        expect(requests).toEqual([endpoint + "/search?q=one"]);
        expect(writes).toHaveLength(2);
        expect(writes[1]).toBe(writes[0]);
        expect(delayedWriteCompleted).toBe(true);
        const admission = JSON.parse(await readFile(writes[1]!, "utf8"));
        expect(admission.nextStart).toBeGreaterThan(0);
        expect(admission.blockedUntil).toBe(0);
        expect(await admissionFree(root)).toBe(true);
        expect(await readdir(root)).not.toContain("responses");
      });
    }
  }

  // A response can exist while durable admission I/O still owns the request.
  // Keep that lifecycle separate from the stalled reader subject below.
  for (const failure of ["timeout", "persistence"] as const) {
    for (const delivery of ["before abort", "after settlement"] as const) {
      test(`an unclaimed body delivered ${delivery} is cancelled after ${failure}`, async () => {
        const timeoutMs = 500,
          watchdogHeadroomMs = 1_500;
        const requests: string[] = [],
          writes: string[] = [];
        let signal!: AbortSignal, body!: ReadableStream<Uint8Array>;
        let streamController!: ReadableStreamDefaultController<Uint8Array>;
        let deliver!: (response: Response) => void, response!: Response;
        let cancelled = false,
          bodyReads = 0,
          readerAcquisitions = 0;
        let observeCancellation!: () => void;
        const cancellation = new Promise<void>((resolve) => {
          observeCancellation = resolve;
        });
        const bytes = new TextEncoder().encode("{");
        const { io, root } = await setup(
          async (url, init) => {
            requests.push(url);
            signal = init.signal!;
            body = new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  streamController = controller;
                  controller.enqueue(bytes);
                },
                pull() {
                  bodyReads++;
                },
                cancel() {
                  cancelled = true;
                  observeCancellation();
                },
              },
              { highWaterMark: 0 },
            );
            const acquire = body.getReader.bind(body);
            body.getReader = (() => {
              readerAcquisitions++;
              return acquire();
            }) as typeof body.getReader;
            response = new Response(body);
            if (delivery === "before abort") return response;
            return new Promise<Response>((resolve) => {
              deliver = resolve;
            });
          },
          { timeoutMs },
        );
        const instrumented = io as unknown as {
          writeAtomic(path: string, value: unknown): Promise<void>;
        };
        const persist = instrumented.writeAtomic.bind(io);
        let releaseWrite!: () => void;
        const writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        const onAbort = () => releaseWrite();
        instrumented.writeAtomic = async (path, value) => {
          writes.push(path);
          if (writes.length === 2 && failure === "timeout") {
            // The real timer expires at the production await, before a reader
            // is acquired. The original writer still performs fsync/rename.
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) releaseWrite();
            await writeGate;
          }
          await persist(path, value);
          if (writes.length === 2 && failure === "persistence")
            throw new Error("Fixture post-write failure");
        };
        const started = performance.now(),
          pending = ask(io);
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        const budget = new Promise<false>((resolve) => {
          watchdog = setTimeout(() => resolve(false), timeoutMs + watchdogHeadroomMs);
        });
        try {
          const result = await Promise.race([pending, budget]);
          expect(result !== false && result.error?.code).toBe(
            failure === "timeout" ? "timeout" : "cache_unavailable",
          );
          if (delivery === "after settlement") {
            deliver(response);
            await Promise.race([cancellation, budget]);
          }
          expect(cancelled).toBe(true);
          expect(signal.aborted).toBe(true);
          expect(readerAcquisitions).toBe(0);
          expect(bodyReads).toBe(0);
          expect(body.locked).toBe(false);
          // Cancellation really closes the queued nonempty stream.
          const reader = body.getReader();
          try {
            expect(await reader.read()).toEqual({ done: true, value: undefined });
          } finally {
            reader.releaseLock();
          }
          expect(bytes.byteLength).toBeGreaterThan(0);
          expect(performance.now() - started).toBeLessThan(timeoutMs + watchdogHeadroomMs);
          expect(requests).toEqual([endpoint + "/search?q=one"]);
          expect(result !== false && result.value).toBeNull();
          expect(result !== false && result.source).toMatchObject({
            requestSent: true,
            fromCache: false,
          });
          expect(writes).toHaveLength(2);
          expect(writes[1]).toBe(writes[0]);
          const admission = JSON.parse(await readFile(writes[1]!, "utf8"));
          expect(admission.nextStart).toBeGreaterThan(0);
          expect(admission.blockedUntil).toBe(0);
          // With no rate floor to wait out, a persistence failure releases admission too.
          expect(await admissionFree(root)).toBe(true);
          expect(await readdir(root)).not.toContain("responses");
        } finally {
          clearTimeout(watchdog);
          signal?.removeEventListener("abort", onAbort);
          releaseWrite();
          if (delivery === "after settlement") deliver(response);
          try {
            streamController.close();
          } catch {
            /* Already cancelled. */
          }
          await pending;
        }
      });
    }
  }

  test("a stalled nonempty body times out, cancels its reader and does not cache", async () => {
    const timeoutMs = 500,
      watchdogHeadroomMs = 1_500;
    const requests: string[] = [];
    let cancelled = false,
      bodyReads = 0,
      settled = false,
      signal!: AbortSignal;
    let acknowledgeRead!: () => void, acknowledgePersistence!: () => void;
    const bodyRead = new Promise<void>((resolve) => {
      acknowledgeRead = resolve;
    });
    const durable = new Promise<void>((resolve) => {
      acknowledgePersistence = resolve;
    });
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const bytes = new TextEncoder().encode("{");
    const { io, root } = await setup(
      async (url, init) => {
        requests.push(url);
        signal = init.signal!;
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                streamController = controller;
                controller.enqueue(bytes);
              },
              pull() {
                bodyReads++;
                acknowledgeRead();
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
        );
      },
      { timeoutMs },
    );
    const instrumented = io as unknown as {
      writeAtomic(path: string, value: unknown): Promise<void>;
    };
    const persist = instrumented.writeAtomic.bind(io);
    const writes: string[] = [];
    instrumented.writeAtomic = async (path, value) => {
      writes.push(path);
      await persist(path, value);
      if (writes.length === 2) acknowledgePersistence();
    };
    // Control only the actual registered transport callback. Admission and its
    // fsync/rename stay real; neither the clock start nor its budget changes.
    const nativeSet = setTimeout,
      nativeClear = clearTimeout;
    const deadline = registeredResponseDeadline();
    const started = performance.now();
    let pending: ReturnType<typeof ask> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const budget = new Promise<false>((resolve) => {
        watchdog = nativeSet(() => resolve(false), timeoutMs + watchdogHeadroomMs);
      });
      pending = ask(io);
      void pending.then(() => {
        settled = true;
      });
      expect(bytes.byteLength).toBeGreaterThan(0);
      expect(await Promise.race([Promise.all([durable, bodyRead]).then(() => true), budget])).toBe(
        true,
      );
      expect(writes).toHaveLength(2);
      expect(writes[1]).toBe(writes[0]);
      const admission = JSON.parse(await readFile(writes[1]!, "utf8"));
      expect(admission.nextStart).toBeGreaterThan(0);
      expect(admission.blockedUntil).toBe(0);
      expect(bodyReads).toBeGreaterThan(0);
      deadline.advanceTo(499);
      await Promise.resolve();
      expect(signal.aborted).toBe(false);
      expect(settled).toBe(false);
      expect(cancelled).toBe(false);
      deadline.advanceTo(500);
      const result = await Promise.race([pending, budget]);
      expect(result !== false && result.error?.code).toBe("timeout");
      expect(cancelled).toBe(true);
      expect(signal.aborted).toBe(true);
      expect(bodyReads).toBeGreaterThan(0);
      deadline.assertCleared();
      expect(performance.now() - started).toBeLessThan(timeoutMs + watchdogHeadroomMs);
      expect(requests).toEqual([endpoint + "/search?q=one"]);
      expect(result !== false && result.value).toBeNull();
      expect(result !== false && result.source).toMatchObject({
        requestSent: true,
        fromCache: false,
      });
      expect(await admissionFree(root)).toBe(true);
      expect(await readdir(root)).not.toContain("responses");
    } finally {
      nativeClear(watchdog);
      // Restore every global descriptor even if request cleanup itself fails.
      deadline.restore();
      try {
        streamController?.close();
      } catch {
        /* Already cancelled. */
      }
      await pending;
    }
  });

  test("separate processes share one connection and the aggregate public allowance", async () => {
    const root = await mkdtemp(join(tmpdir(), "brain-geo-process-"));
    roots.push(root);
    const worker = fileURLToPath(new URL("./fixtures/admission-worker.ts", import.meta.url));
    const children = ["one", "two"].map((id) =>
      Bun.spawn([process.execPath, worker, root, id], { stdout: "pipe", stderr: "pipe" }),
    );
    for (const child of children) {
      const [status, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ status, err }).toEqual({ status: 0, err: "" });
      expect(JSON.parse(out)).toMatchObject({
        value: { places: ["Ithaca"] },
        source: { fromCache: false, requestSent: true },
        error: null,
      });
    }
    const events = (await readFile(join(root, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; stage: string; at: number });
    const starts = events.filter((e) => e.stage === "start"),
      ends = events.filter((e) => e.stage === "end");
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(2);
    expect(starts[1]!.at).toBeGreaterThanOrEqual(ends.find((e) => e.id === starts[0]!.id)!.at);
    expect(starts[1]!.at - starts[0]!.at).toBeGreaterThanOrEqual(1_000);
  });
});

describe("a crashed admission owner (#5252)", () => {
  const holder = fileURLToPath(new URL("./fixtures/admission-holder.mjs", import.meta.url));
  for (const runtime of ["bun", "node"] as const) {
    test(`a ${runtime} owner killed with SIGKILL leaves admission to the next process, with no file removed`, async () => {
      const root = await mkdtemp(join(tmpdir(), "brain-geo-crash-"));
      roots.push(root);
      let executable = process.execPath,
        entry = fileURLToPath(new URL("../src/server/io.ts", import.meta.url));
      if (runtime === "node") {
        const node = Bun.which("node");
        if (!node) throw new Error("The Node admission proof requires node");
        executable = node;
        const built = await Bun.build({
          entrypoints: [entry],
          target: "node",
          format: "esm",
          outdir: join(root, "node-build"),
          external: ["bun:sqlite"],
        });
        expect(built.success, built.logs.map(String).join("\n")).toBe(true);
        entry = built.outputs[0]!.path;
      }
      const owner = Bun.spawn(
        [executable, holder, entry, join(root, "admission"), join(root, "owner-cache")],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const reader = owner.stdout.getReader();
        let seen = "";
        while (!seen.includes("holding")) {
          const chunk = await reader.read();
          if (chunk.done)
            throw new Error(
              `Owner exited before holding admission: ${await new Response(owner.stderr).text()}`,
            );
          seen += new TextDecoder().decode(chunk.value);
        }
        reader.releaseLock();
        let requests = 0;
        const next = (admissionWaitMs: number) =>
          new GeoTransport(
            geoConfigSchema.parse({
              userAgent: "brain-geo-fixture/1.0",
              cacheDir: join(root, "next-cache"),
              minimumIntervalMs: 0,
              admissionWaitMs,
            }),
            {
              admissionDir: join(root, "admission"),
              fetchImpl: async () => {
                requests++;
                return Response.json({ places: ["Ithaca"] });
              },
            },
          );
        expect(
          (await ask(next(100), "while-held")).error?.code,
          `${runtime}_OWNER_HOLDS_ADMISSION`,
        ).toBe("admission_timeout");
        // The lock (`.lock.db`; `.lock` before #5252) and the state file. SQLite manages its own `-journal`.
        const before = (await readdir(join(root, "admission"))).filter((name) =>
          /\.(?:lock|lock\.db|json)$/.test(name),
        );
        expect(before, `${runtime}_OWNER_LEFT_LOCK_AND_STATE`).toHaveLength(2);
        owner.kill("SIGKILL");
        await owner.exited;
        expect(owner.signalCode, `${runtime}_OWNER_KILLED`).toBe("SIGKILL");
        const result = await ask(next(2_000), "after-crash");
        expect(result.error, `${runtime}_CRASHED_OWNER_RECLAIMED`).toBeNull();
        expect(result.source.requestSent).toBe(true);
        expect(requests).toBe(1);
        const after = await readdir(join(root, "admission"));
        expect(
          before.filter((name) => !after.includes(name)),
          `${runtime}_NO_FILE_REMOVED`,
        ).toEqual([]);
      } finally {
        owner.kill("SIGKILL");
        await owner.exited;
      }
    });
  }
});
