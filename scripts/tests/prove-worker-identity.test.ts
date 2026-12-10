import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../tests/helpers/temp";
import { streamChannelToLog } from "../prove-worker-identity";

const tempDir = tempDirs();

test("streamChannelToLog writes chunks incrementally in O(N) bytes and preserves split UTF-8", async () => {
  const dir = tempDir("odysseus-worker-identity-log-");
  const logPath = join(dir, "stdout.log");
  const encoder = new TextEncoder();
  const splitUtf8 = encoder.encode("Odysseus → Ithaca\n");
  const chunks: Uint8Array[] = [
    splitUtf8.slice(0, 10), // splits the 3-byte arrow across chunks
    splitUtf8.slice(10),
    ...Array.from({ length: 120 }, (_, i) =>
      encoder.encode(`voyage line ${String(i).padStart(3, "0")}\n`),
    ),
  ];
  const expectedBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

  let writtenBytes = 0;
  const nativeWriteSync = fs.writeSync;
  const nativeWriteFileSync = fs.writeFileSync;
  const writeSyncSpy = spyOn(fs, "writeSync").mockImplementation(((
    ...args: Parameters<typeof fs.writeSync>
  ) => {
    const data = args[1];
    if (ArrayBuffer.isView(data)) writtenBytes += data.byteLength;
    else if (typeof data === "string") writtenBytes += Buffer.byteLength(data);
    return Reflect.apply(nativeWriteSync, fs, args);
  }) as typeof fs.writeSync);
  const writeFileSyncSpy = spyOn(fs, "writeFileSync").mockImplementation(((
    ...args: Parameters<typeof fs.writeFileSync>
  ) => {
    const data = args[1];
    if (ArrayBuffer.isView(data)) writtenBytes += data.byteLength;
    else if (typeof data === "string") writtenBytes += Buffer.byteLength(data);
    return Reflect.apply(nativeWriteFileSync, fs, args);
  }) as typeof fs.writeFileSync);

  let sunk = "";
  try {
    await streamChannelToLog(stream, logPath, (text) => {
      sunk += text;
    });
  } finally {
    writeSyncSpy.mockRestore();
    writeFileSyncSpy.mockRestore();
  }

  const expectedText = Buffer.concat(chunks).toString("utf8");
  expect(readFileSync(logPath, "utf8"), "LOG_BYTES_EXACT_MATCH").toBe(expectedText);
  expect(sunk, "SINK_TEXT_EXACT_MATCH").toBe(expectedText);
  expect(writtenBytes, "INCREMENTAL_O_N_LOG_WRITES").toBe(expectedBytes);
});

test("streamChannelToLog retains already-received chunks on disk if the stream errors mid-run", async () => {
  const dir = tempDir("odysseus-worker-identity-log-");
  const logPath = join(dir, "stderr.log");
  const encoder = new TextEncoder();
  let step = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (step === 0) controller.enqueue(encoder.encode("first chunk\n"));
      else if (step === 1) controller.enqueue(encoder.encode("second chunk\n"));
      else controller.error(new Error("simulated stream cut"));
      step++;
    },
  });

  let sunk = "";
  await expect(
    streamChannelToLog(stream, logPath, (text) => {
      sunk += text;
    }),
  ).rejects.toThrow("simulated stream cut");
  expect(readFileSync(logPath, "utf8"), "PARTIAL_LOG_PERSISTED_ON_ERROR").toBe(
    "first chunk\nsecond chunk\n",
  );
  expect(sunk).toBe("first chunk\nsecond chunk\n");
});
