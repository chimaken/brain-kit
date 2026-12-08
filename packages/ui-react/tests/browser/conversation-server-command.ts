/// <reference types="@vitest/browser-playwright" />
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import type { BrowserCommand } from "vitest/node";
type Op =
  | {
      op: "start";
      id?: string;
      durable?: boolean;
      nativeHistory?: boolean;
      contextual?: boolean;
      holdOpening?: boolean;
      holdValidation?: boolean;
      missingSession?: boolean;
      delayedIdentity?: boolean;
      provider?: "gemini" | "gpt";
      action?: "permitted" | "confirm" | "deny";
    }
  | {
      op: "step";
      id: string;
      client: unknown[];
      provider: unknown[];
      release?: boolean;
      identify?: boolean;
      failHistory?: boolean;
      releaseOpening?: boolean;
      releaseValidation?: boolean;
      settledWork?: boolean;
      quota?: boolean;
      pressure?: boolean;
      holdWrites?: boolean;
      expireWrites?: boolean;
      releaseWrites?: boolean;
      finishDuring?: number;
      resultText?: string;
      backendTailQuota?: boolean;
      multipart?: boolean;
      backendPrefix?: string;
      seedLegacyVoice?: boolean;
      seedTypedHistory?: boolean;
      failSource?: boolean;
      failResult?: boolean;
      evictReceipts?: boolean;
      takeover?: boolean;
      parallelStarts?: boolean;
      parallelLeave?: boolean;
      restart?: boolean;
      engine?: "gemini" | "gpt";
    }
  | { op: "stop"; id: string }
  | { op: "diagnostics"; id: string };
type Fixture = {
  process?: ChildProcess;
  url?: string;
  stderr: string;
  steps: number;
  pending: Set<{ op: string; began: number }>;
};
const servers = new Map<string, Fixture>();
// #5198: a failing test asks which call to its fixture is still pending and what
// the child logged (request begin/end, event-loop lag). This process answers from
// its own records, so it holds while the child's event loop is blocked.
const pending = async <T>(server: Fixture, op: string, run: () => Promise<T>) => {
  const entry = { op, began: performance.now() };
  server.pending.add(entry);
  try {
    return await run();
  } finally {
    server.pending.delete(entry);
  }
};
const diagnostics = (server: Fixture) => {
  const lines = server.stderr.split("\n").filter(Boolean);
  return {
    pending: [...server.pending].map(
      (entry) => `${entry.op} for ${Math.round(performance.now() - entry.began)}ms`,
    ),
    log: lines
      .filter((line, index) => index >= lines.length - 6 || line.includes("event loop lagged"))
      .slice(-20),
  };
};
/** Native byte witnesses come from a real loopback server inside the pinned offline container. */
export const conversationServer: BrowserCommand<[Op], unknown> = async (_ctx, input) => {
  if (input.op === "start") {
    const id = input.id ?? crypto.randomUUID();
    if (servers.has(id)) throw new Error("Duplicate conversation fixture");
    const child = spawn(
      process.env.BUN_BIN ?? "bun",
      [
        "--preload",
        resolve("../../scripts/test-network-child-preload.ts"),
        resolve(
          input.durable
            ? "../ui-react/tests/fixtures/dialogue-browser-server.ts"
            : input.contextual
              ? "../ui-react/tests/fixtures/contextual-conversation-browser-server.ts"
              : "../ui-react/tests/fixtures/conversation-browser-server.ts",
        ),
        ...(input.contextual || input.durable
          ? [
              input.provider ?? "gpt",
              input.action ?? "permitted",
              input.delayedIdentity ? "delayed-identity" : "immediate-identity",
              ...(input.durable
                ? [input.nativeHistory === false ? "no-native-history" : "native-history"]
                : [
                    input.missingSession ? "missing-session" : "known-session",
                    input.holdOpening ? "held-opening" : "immediate-opening",
                    input.holdValidation ? "held-validation" : "immediate-validation",
                  ]),
            ]
          : []),
      ],
      { cwd: resolve("../.."), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const server: Fixture = { stderr: "", steps: 0, pending: new Set() };
    servers.set(id, server);
    let stdout = "";
    child.stderr!.on("data", (bytes) => {
      server.stderr += String(bytes);
    });
    try {
      server.url = await pending(
        server,
        "start",
        () =>
          new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
              child.kill();
              reject(new Error(`Conversation fixture timed out: ${server.stderr}`));
            }, 15_000);
            child.once("error", (error) => {
              clearTimeout(timer);
              reject(error);
            });
            child.once("exit", (code, signal) => {
              clearTimeout(timer);
              reject(new Error(`Conversation fixture exited ${code}/${signal}: ${server.stderr}`));
            });
            child.stdout!.on("data", (bytes) => {
              stdout += String(bytes);
              if (stdout.includes("\n")) {
                clearTimeout(timer);
                try {
                  resolve(JSON.parse(stdout.split("\n")[0]!).url);
                } catch (error) {
                  reject(error);
                }
              }
            });
          }),
      );
    } catch (error) {
      servers.delete(id);
      throw error;
    }
    server.process = child;
    return { id, url: server.url };
  }
  const server = servers.get(input.id);
  if (input.op === "diagnostics")
    return server ? diagnostics(server) : { pending: [], log: [], unknown: true };
  if (!server?.process) throw new Error("Unknown conversation fixture");
  if (input.op === "step")
    return pending(server, `step ${++server.steps}`, async () => {
      const response = await fetch(`${server.url}/fixture`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client: input.client,
          provider: input.provider,
          release: input.release,
          identify: input.identify,
          failHistory: input.failHistory,
          releaseOpening: input.releaseOpening,
          releaseValidation: input.releaseValidation,
          settledWork: input.settledWork,
          quota: input.quota,
          pressure: input.pressure,
          holdWrites: input.holdWrites,
          expireWrites: input.expireWrites,
          releaseWrites: input.releaseWrites,
          finishDuring: input.finishDuring,
          resultText: input.resultText,
          backendTailQuota: input.backendTailQuota,
          multipart: input.multipart,
          backendPrefix: input.backendPrefix,
          seedLegacyVoice: input.seedLegacyVoice,
          seedTypedHistory: input.seedTypedHistory,
          failSource: input.failSource,
          failResult: input.failResult,
          evictReceipts: input.evictReceipts,
          takeover: input.takeover,
          parallelStarts: input.parallelStarts,
          parallelLeave: input.parallelLeave,
          restart: input.restart,
          engine: input.engine,
        }),
      });
      if (!response.ok)
        throw new Error(`Conversation fixture failed: ${response.status} ${server.stderr}`);
      return response.json();
    });
  const ended = once(server.process, "exit");
  server.process.kill("SIGTERM");
  const [code, signal] = await pending(server, "stop", () => ended);
  servers.delete(input.id);
  if (code !== 0 || signal !== null)
    throw new Error(`Conversation fixture cleanup failed ${code}/${signal}: ${server.stderr}`);
  return diagnostics(server);
};
declare module "vitest/browser" {
  interface BrowserCommands {
    conversationServer: (input: Op) => Promise<unknown>;
  }
}
