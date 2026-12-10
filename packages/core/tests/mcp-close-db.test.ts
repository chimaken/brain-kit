/**
 * Closing the MCP server's transport releases `brain.db` (#5249). The server
 * opens one writable handle for its whole life; before this, `onclose` only
 * stopped the compute driver and left the handle open. The compute driver
 * stops first, so no visit it starts can meet a closed handle, and a second
 * close is a no-op.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { releaseOnClose } from "../src/mcp-server";
import { mcpCommand } from "../src/cli/commands/mcp";
import { initContext } from "../src/lib/context";
import type { ComputeDriver } from "../src/lib/ops/compute";
import { cleanup, makeTempBrain } from "./cli-harness";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const isOpen = (db: Database) => {
  try {
    db.query("SELECT 1").get();
    return true;
  } catch {
    return false;
  }
};

test("closing the MCP transport stops the compute driver, then closes brain.db exactly once", async () => {
  dir = mkdtempSync(join(tmpdir(), "odysseus-mcp-close-"));
  const db = new Database(join(dir, "brain.db"));
  const events: string[] = [];
  const driver: ComputeDriver = {
    track() {},
    tracked: () => [],
    stop() {
      events.push(isOpen(db) ? "stop:db-open" : "stop:db-closed");
    },
  };
  const realClose = db.close.bind(db);
  db.close = ((throwOnError?: boolean) => {
    events.push("db.close");
    realClose(throwOnError);
  }) as typeof db.close;

  const server = new McpServer({ name: "brain", version: "0.0.0" });
  releaseOnClose(server, driver, db);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "odysseus", version: "0.0.0" });
  await client.connect(clientSide);
  expect(isOpen(db), "DB_OPEN_WHILE_CONNECTED").toBe(true);

  await client.close();

  expect(isOpen(db), "DB_CLOSED_ON_TRANSPORT_CLOSE").toBe(false);
  expect(events, "DRIVER_STOPS_BEFORE_DB_CLOSE").toEqual(["stop:db-open", "db.close"]);

  // A second close (the server's own, after the transport's) closes nothing again.
  await server.close();
  server.server.onclose?.();
  expect(
    events.filter((event) => event === "db.close"),
    "DB_CLOSED_ONCE",
  ).toHaveLength(1);
});

test("brain mcp closes its brain.db handle when the client ends stdin", async () => {
  // The real command and server over the real stdio transport: only the
  // process's stdio streams are stand-ins, so the client can hang up.
  const root = makeTempBrain();
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const stdout = Object.getOwnPropertyDescriptor(process, "stdout")!;
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const realClose = Database.prototype.close;
  const closed: string[] = [];
  const spy = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    throwOnError?: boolean,
  ) {
    closed.push(this.filename);
    return realClose.call(this, throwOnError);
  });
  try {
    Object.defineProperty(process, "stdin", {
      configurable: true,
      enumerable: stdin.enumerable,
      writable: true,
      value: input,
    });
    Object.defineProperty(process, "stdout", {
      configurable: true,
      enumerable: stdout.enumerable,
      writable: true,
      value: output,
    });
    const brain = await initContext({ root });
    const running = mcpCommand.run([], { brain, json: true });
    // Let the server connect, then hang up as a client does.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(
      closed.filter((file) => file === brain.dbPath),
      "DB_OPEN_WHILE_CONNECTED",
    ).toEqual([]);
    input.end();
    await running;
    expect(
      closed.filter((file) => file === brain.dbPath),
      "STDIO_END_CLOSES_DB",
    ).toEqual([brain.dbPath]);
  } finally {
    Object.defineProperty(process, "stdin", stdin);
    Object.defineProperty(process, "stdout", stdout);
    spy.mockRestore();
    cleanup(root);
  }
}, 60_000);
