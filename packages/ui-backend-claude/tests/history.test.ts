import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, spyOn, test, describe } from "bun:test";
import type {
  listSessions as sdkListSessions,
  getSessionMessages as sdkGetSessionMessages,
  SDKSessionInfo,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  sessionPromptContext,
  sessionPromptContextLocation,
} from "@schlessera/brain-ui-sdk/server";
import { installTestHome } from "../../../scripts/test-home.js";
import { buildSessionHistory, createHistory } from "../src/history";
import { StreamAdapter } from "../src/stream-adapter";
import { claudePromptContext } from "../src/prompt-context.js";

const brain = mkdtempSync(join(tmpdir(), "claude-history-context-"));
afterAll(() => rmSync(brain, { recursive: true, force: true }));

// A transcript entry as `getSessionMessages` returns it; `message` is opaque
// (unknown) to the SDK, so fixtures only need the `.message.content` blocks the
// normalizer reads.
const entry = (type: string, content: unknown): SessionMessage =>
  ({
    type,
    uuid: crypto.randomUUID(),
    session_id: "sess",
    message: { content },
    parent_tool_use_id: null,
  }) as unknown as SessionMessage;

const messagesFn = (msgs: SessionMessage[]): typeof sdkGetSessionMessages =>
  (async () => msgs) as unknown as typeof sdkGetSessionMessages;

const sessionsFn = (infos: SDKSessionInfo[]): typeof sdkListSessions =>
  (async () => infos) as unknown as typeof sdkListSessions;

describe("getHistory normalization", () => {
  test("non-object content blocks are skipped without throwing, and the rest replays unchanged (#5250)", async () => {
    const wellFormed = [
      entry("assistant", [
        { type: "thinking", thinking: "Which way home?" },
        { type: "text", text: "West." },
        { type: "tool_use", id: "oar", name: "Read", input: { path: "ithaca.md" } },
      ]),
      entry("user", [
        { type: "tool_result", tool_use_id: "oar", content: "Rocky", is_error: false },
        { type: "image" },
        { type: "text", text: "Go on." },
      ]),
    ];
    const malformed = [
      entry("assistant", [
        null,
        { type: "thinking", thinking: "Which way home?" },
        7,
        { type: "text", text: "West." },
        { type: "tool_use", id: "oar", name: "Read", input: { path: "ithaca.md" } },
      ]),
      entry("user", [
        null,
        { type: "tool_result", tool_use_id: "oar", content: "Rocky", is_error: false },
        "stray",
        { type: "image" },
        { type: "text", text: "Go on." },
      ]),
    ];
    // A runtime-written (synthetic) entry is read by the API-error and notice classifiers first.
    const synthetic = {
      ...entry("assistant", [null]),
      message: { model: "<synthetic>", content: [null] },
    } as unknown as SessionMessage;
    const expected = await buildSessionHistory("sess", messagesFn(wellFormed), brain);
    let replayed: Awaited<ReturnType<typeof buildSessionHistory>> | undefined;
    let failure: unknown;
    try {
      replayed = await buildSessionHistory("sess", messagesFn(malformed), brain);
    } catch (error) {
      failure = error;
    }
    expect(failure, "MALFORMED_BLOCKS_NEVER_THROW").toBeUndefined();
    expect(replayed, "WELL_FORMED_BLOCKS_REPLAY_UNCHANGED").toEqual(expected);
    await expect(
      buildSessionHistory("sess", messagesFn([synthetic]), brain),
      "MALFORMED_SYNTHETIC_BLOCKS_NEVER_THROW",
    ).resolves.toBeDefined();
  });

  test("a tool result of several text blocks replays with the separator it had live", async () => {
    // Live and replay join the same blocks the same way (#4720).
    const blocks = [
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ];
    const toolUse = entry("assistant", [
      { type: "tool_use", id: "oar", name: "Read", input: { path: "ithaca.md" } },
    ]);
    const toolResult = entry("user", [
      { type: "tool_result", tool_use_id: "oar", content: blocks, is_error: false },
    ]);
    const live = new StreamAdapter().adapt({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "oar", content: blocks, is_error: false }],
      },
    } as never);
    expect(live).toEqual([
      { type: "tool_result", toolUseId: "oar", output: "first\nsecond", isError: false },
    ]);
    const replayed = await buildSessionHistory("sess", messagesFn([toolUse, toolResult]), brain);
    expect(
      replayed.flatMap((message) => message.toolCalls ?? []).map((call) => call.output),
    ).toEqual(["first\nsecond"]);
  });

  test("folds thinking/text/tool blocks into parts and matches tool results", async () => {
    const transcript = [
      entry("user", [{ type: "text", text: "Hello" }]),
      entry("assistant", [
        { type: "thinking", thinking: "let me look" },
        { type: "text", text: "Sure" },
        { type: "tool_use", id: "t1", name: "Read", input: { path: "a.md" } },
      ]),
      entry("user", [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: "file body",
          is_error: false,
        },
      ]),
    ];

    const history = createHistory({
      brainPath: brain,
      getSessionMessagesFn: messagesFn(transcript),
    });
    const out = await history.getHistory("sess");

    expect(out).toEqual([
      { role: "user", content: "Hello", toolCalls: [] },
      {
        role: "assistant",
        content: "Sure",
        thinking: "let me look",
        toolCalls: [
          {
            id: "t1",
            name: "Read",
            input: { path: "a.md" },
            output: "file body",
            isError: false,
          },
        ],
        parts: [
          { kind: "thinking", text: "let me look" },
          { kind: "text", text: "Sure" },
          { kind: "tool", toolIndex: 0 },
        ],
      },
    ]);
  });

  test("merges consecutive assistant entries and offsets tool indices", async () => {
    const transcript = [
      entry("assistant", [
        { type: "text", text: "one" },
        { type: "tool_use", id: "a", name: "Glob", input: {} },
      ]),
      entry("assistant", [
        { type: "text", text: "two" },
        { type: "tool_use", id: "b", name: "Grep", input: {} },
      ]),
    ];
    const history = createHistory({
      brainPath: brain,
      getSessionMessagesFn: messagesFn(transcript),
    });
    const [msg] = await history.getHistory("sess");

    expect(msg!.content).toBe("one\n\ntwo");
    expect(msg!.toolCalls.map((t) => t.id)).toEqual(["a", "b"]);
    expect(msg!.parts).toEqual([
      { kind: "text", text: "one" },
      { kind: "tool", toolIndex: 0 },
      { kind: "text", text: "two" },
      { kind: "tool", toolIndex: 1 },
    ]);
  });

  test("counts image attachments and skips empty tool-result-only user entries", async () => {
    const transcript = [
      entry("user", [
        { type: "text", text: "look at this" },
        { type: "image", source: {} },
      ]),
      // A tool-result-only user entry carries no renderable text → skipped.
      entry("user", [{ type: "tool_result", tool_use_id: "x", content: "", is_error: false }]),
    ];
    const history = createHistory({
      brainPath: brain,
      getSessionMessagesFn: messagesFn(transcript),
    });
    const out = await history.getHistory("sess");
    expect(out).toEqual([
      {
        role: "user",
        content: "look at this",
        toolCalls: [],
        attachmentCount: 1,
      },
    ]);
  });
});

describe("listSessions normalization", () => {
  test("first-prompt titles omit only a complete trailing host-context block", async () => {
    const host = mkdtempSync(join(tmpdir(), "claude-title-host-"));
    try {
      const wire = sessionPromptContext(host, brain, "title-session").prepare("Continue", {
        sandbox: "Use the voyage scratch area.",
      }).text;
      const unmatched = wire.slice(0, wire.lastIndexOf("\n"));
      const infos = [
        { sessionId: "fallback", firstPrompt: wire },
        { sessionId: "unmatched", firstPrompt: unmatched },
        { sessionId: "summary", firstPrompt: wire, summary: "Voyage summary" },
        {
          sessionId: "custom",
          firstPrompt: wire,
          summary: "Voyage summary",
          customTitle: "Ithaca",
        },
      ].map((info) => ({ ...info, lastModified: 200, fileSize: 1 })) as SDKSessionInfo[];
      const history = createHistory({ brainPath: brain, listSessionsFn: sessionsFn(infos) });
      expect((await history.listSessions()).map((s) => s.title)).toEqual([
        "Continue",
        unmatched,
        "Voyage summary",
        "Ithaca",
      ]);
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  });

  test("maps SDK session info and filters automation sessions", async () => {
    const infos: SDKSessionInfo[] = [
      {
        sessionId: "s1",
        summary: "Chat about search",
        lastModified: 200,
        createdAt: 100,
        firstPrompt: "How does search work?",
      },
      {
        sessionId: "s2",
        summary: "sync",
        lastModified: 300,
        firstPrompt: "/sync",
      },
      {
        sessionId: "s3",
        summary: "auto",
        lastModified: 400,
        customTitle: "Renamed",
        firstPrompt: "hello",
      },
    ] as unknown as SDKSessionInfo[];

    const history = createHistory({
      brainPath: brain,
      listSessionsFn: sessionsFn(infos),
    });
    const out = await history.listSessions();

    expect(out).toEqual([
      {
        id: "s1",
        title: "Chat about search",
        createdAt: 100,
        lastActiveAt: 200,
        totalCostUsd: 0,
        numTurns: 0,
      },
      {
        id: "s3",
        title: "Renamed",
        createdAt: 400,
        lastActiveAt: 400,
        totalCostUsd: 0,
        numTurns: 0,
      },
    ]);
  });

  test("listSessions swallows SDK errors and returns []", async () => {
    const throwingFn = (async () => {
      throw new Error("no store");
    }) as unknown as typeof sdkListSessions;
    const history = createHistory({
      brainPath: brain,
      listSessionsFn: throwingFn,
    });
    expect(await history.listSessions()).toEqual([]);
  });
});

test("a history read opens the prompt-context file once, whatever the number of user entries (#4859)", async () => {
  const home = installTestHome(),
    ithaca = mkdtempSync(join(tmpdir(), "claude-history-opens-"));
  try {
    const session = crypto.randomUUID(),
      store = claudePromptContext(ithaca, session);
    store.retainAppend("Odysseus keeps the log.");
    const transcript: SessionMessage[] = [];
    for (let turn = 0; turn < 20; turn++) {
      const sent = store.prepare(`Turn ${turn}: which way to Ithaca?`, {
        device: turn % 2 ? "phone" : "tablet",
      });
      store.acknowledge(sent.id);
      transcript.push(
        { ...entry("user", [{ type: "text", text: sent.text }]), uuid: sent.id } as SessionMessage,
        entry("assistant", [
          { type: "tool_use", id: `call-${turn}`, name: "brain_search", input: {} },
        ]),
        entry("user", [
          { type: "tool_result", tool_use_id: `call-${turn}`, content: "Ithaca lies west." },
        ]),
        entry("assistant", [{ type: "text", text: "Sail west." }]),
      );
    }
    const { dir, name } = sessionPromptContextLocation(
      process.env.CLAUDE_CONFIG_DIR!,
      ithaca,
      session,
    );
    const open = spyOn(fs, "openSync");
    let history, opens;
    try {
      history = await buildSessionHistory(
        session,
        (async () => transcript) as unknown as typeof sdkGetSessionMessages,
        ithaca,
      );
      opens = open.mock.calls.filter(([path]) => path === join(dir, name)).length;
    } finally {
      open.mockRestore();
    }
    expect(opens, "ONE_PROMPT_CONTEXT_READ_PER_HISTORY").toBe(1);
    expect(
      history.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(Array.from({ length: 20 }, (_, turn) => `Turn ${turn}: which way to Ithaca?`));
  } finally {
    rmSync(ithaca, { recursive: true, force: true });
    home.dispose();
  }
});
