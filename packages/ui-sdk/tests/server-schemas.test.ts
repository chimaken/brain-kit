/**
 * Server → client frame validation (F3 / W1).
 *
 * The properties that matter are not "does a good frame parse" — it is what
 * happens to the frames nobody designed for. The protocol is additive by
 * contract, so a newer server's extra fields must SURVIVE the boundary and an
 * unknown frame type must fail softly enough that the receiver can ignore it
 * rather than crash. Getting that wrong turns every additive server change
 * into a breaking one for old clients.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { parseServerMessage } from "../src/schemas.js";
import { serverMessageSchema } from "../src/schemas-definitions.js";
import { CONVERSATION_LIMITS, type ServerMessage } from "../src/protocol.js";
import type { SafetyHistoryProjection } from "../src/safety.js";

import { actionItem, thread } from "./inbox-fixtures.js";

function parse(frame: unknown) {
  return parseServerMessage(JSON.stringify(frame));
}

const safetyIdentity = { sessionId: "s1", historyOwnerId: "ithaca", historyGeneration: "1" };
const safetyProjection: SafetyHistoryProjection = {
  session: safetyIdentity,
  evidenceRevision: "0",
  unresolvedCount: 0,
  earliestUnresolvedId: null,
  pendingCount: 0,
  restriction: "restricted",
  reasons: ["coverage_unknown"],
  coverage: { detectorVersion: 1, state: "unknown", epochs: [], exclusions: [] },
};

/** One valid example of every member of the union. */
const SAMPLES: ServerMessage[] = [
  {
    type: "inbox_snapshot",
    view: "actions",
    threads: [thread],
    items: [actionItem],
    highWaterSeq: { [thread.id]: 1 },
    cursor: 2,
  },
  {
    type: "inbox_delta",
    view: "actions",
    change: {
      kind: "upsert_item",
      changeId: 3,
      threadId: thread.id,
      itemId: actionItem.id,
      seq: 2,
      item: actionItem,
    },
  },
  {
    type: "ask_user_form_request",
    requestId: "r1",
    prompt: "Notes",
    nodes: [{ id: "n", kind: "text", prompt: "Why?" }],
  },
  {
    type: "ask_user_rank_request",
    requestId: "r1",
    prompt: "Which first?",
    items: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
    cutoff: 1,
  },
  {
    type: "retry_receipt",
    sessionId: "s1",
    requestId: "retry-one",
    state: "accepted",
    text: "Original",
    attachmentCount: 2,
  },
  { type: "server_hello", protocolRev: 2, capabilities: { multiSession: true } },
  { type: "text_delta", text: "hi", sessionId: "s1" },
  { type: "thinking_delta", text: "hmm", sessionId: "s1" },
  { type: "tool_use_start", toolUseId: "t1", toolName: "Read", sessionId: "s1" },
  { type: "tool_input_delta", toolUseId: "t1", partialJson: '{"a"', sessionId: "s1" },
  {
    type: "tool_use_complete",
    toolUseId: "t1",
    toolName: "Read",
    input: { a: 1 },
    sessionId: "s1",
  },
  { type: "tool_result", toolUseId: "t1", output: "ok", isError: false, sessionId: "s1" },
  {
    type: "tool_approval_request",
    toolUseId: "t1",
    toolName: "Write",
    input: { path: "x" },
    kind: "command",
    sessionId: "s1",
  },
  { type: "result", sessionId: "s1", durationMs: 10, numTurns: 1, isError: false },
  { type: "error", code: "PARSE_ERROR", message: "bad" },
  { type: "status", status: "thinking", sessionId: "s1" },
  { type: "session_info", sessionId: "s1", isNew: true },
  { type: "session_history", messages: [], sessionId: "s1" },
  {
    type: "ask_user_request",
    requestId: "r1",
    questions: [
      {
        question: "Which?",
        header: "Pick",
        multiSelect: false,
        options: [{ label: "A", description: "a", preview: "Details" }],
      },
    ],
    sessionId: "s1",
  },
  {
    type: "ask_user_list_request",
    requestId: "r2",
    prompt: "Rate?",
    scale: [{ label: "loved" }, { label: "meh", description: "fine" }],
    items: [{ id: "a", label: "A", detail: "2024", link: "https://example.org/a" }],
    allowSkip: true,
    notes: false,
    sessionId: "s1",
  },
  {
    type: "location_request",
    requestId: "r1",
    options: { enableHighAccuracy: true, timeoutMs: 15_000, maximumAgeMs: 60_000 },
    sessionId: "s1",
  },
  { type: "mask_request", requestId: "r1", imagePath: "a.png", sessionId: "s1" },
  {
    type: "markup_request",
    requestId: "markup-r1",
    imagePath: "photos/raft-at-ithaca.jpg",
    instruction: "mark what should move",
    width: 3024,
    height: 4032,
    maxBytes: 52_428_800,
    uploadPath: "/markup/markup-r1",
    sourcePath: "/markup/markup-r1/source",
    sessionId: "s1",
  },
  {
    type: "activity_snapshot",
    view: "run",
    runId: "r1",
    spans: [
      {
        spanId: "sp1",
        runId: "r1",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        sessionId: "s1",
        startedAt: 1,
      },
    ],
    events: [{ spanId: "sp1", eventIndex: 0, ts: 2, eventType: "text", payload: "hi" }],
    highWaterSeq: { r1: 1 },
  },
  {
    type: "activity_delta",
    runId: "r1",
    seq: 2,
    event: { spanId: "sp1", eventIndex: 1, ts: 3, eventType: "text", payload: "more" },
  },
  {
    type: "message_blocks",
    sessionId: "s1",
    blocks: [
      {
        partIndex: 0,
        start: 12,
        end: 80,
        block: { kind: "quote", quote: "Sing to me of the man, Muse." },
        confidence: 0.91,
      },
    ],
  },
  {
    type: "message_links",
    sessionId: "s1",
    turnId: "turn-1",
    links: [
      { from: "$BRAIN_WORKER_SCRATCH/report.pdf", to: ".brain/scratch/turns/turn-1/report.pdf" },
    ],
  },
  {
    type: "local_exchange_result",
    sessionId: "s1",
    exchangeId: "x1",
    saved: false,
    reason: "No store.",
  },
  {
    type: "handoff_draft",
    handoffId: "h-ithaca-01-p1",
    state: "ready",
    text: "Odysseus is sailing home.",
    runId: "r1",
    costUsd: 0.03,
  },
  { type: "handoff_receipt", handoffId: "h-ithaca-01", state: "created", sessionId: "s2" },
  {
    type: "google_read_answered",
    sessionId: "s1",
    turnId: "turn-1",
    answer: {
      id: "answered-loom",
      sessionId: "s1",
      turnId: "turn-1",
      at: 1783846800000,
      operation: "gmail.search",
      tool: "search_threads",
      choice: "ALLOW_ONCE",
      answeredBy: { kind: "grant", id: "grant-loom" },
      approval: {
        request: "read",
        operation: "gmail.search",
        tool: "search_threads",
        arguments: { query: "from:penelope", pageSize: 10 },
        choices: ["ALLOW_ONCE", "DENY_ONCE"],
        labels: ["This voyage", "Keep weaving"],
        question: "Read the letter?",
        sessionGrant: true,
      },
    },
  },
  {
    type: "tool_resolution",
    toolUseId: "t1",
    outcome: "expired",
    sessionId: "s1",
    turnId: "turn-1",
    expiryCause: "turn_ended",
    reason: "Turn timed out",
  },
  {
    type: "network_grants",
    sessionId: "s1",
    grants: [
      {
        grantId: "ng_ithaca",
        scope: "origin",
        origin: "https://ithaca.example:443",
        host: "ithaca.example",
        port: 443,
        scheme: "https",
        transport: "connect",
        grantedClasses: ["web_fetch"],
        suspended: false,
        createdAt: 1_783_814_400_000,
      },
    ],
  },
  { type: "chat_retired", sessionId: "s1", historyOwnerIds: ["ithaca"], generation: 2 },
  {
    type: "attachment_read",
    sessionId: "s1",
    read: {
      fileId: "8e9a1c52-3f4b-4d6e-9a7b-1c2d3e4f5a6b",
      turnId: "turn-1",
      outcome: "partial",
      scope: { pages: [1, 20], pageCount: 48 },
      at: 1_783_814_400_000,
    },
  },
  {
    type: "safety_history",
    requestId: "history-ithaca",
    page: {
      version: 1,
      identity: safetyIdentity,
      snapshotId: "snapshot-ithaca",
      cursor: null,
      highWater: "0",
      projection: safetyProjection,
      records: [],
      nextCursor: null,
      snapshotComplete: true,
      detailPruned: false,
    },
  },
  {
    type: "safety_update",
    update: {
      version: 1,
      identity: safetyIdentity,
      fromRevision: "0",
      toRevision: "1",
      projection: { ...safetyProjection, evidenceRevision: "1" },
      records: [],
    },
  },
  { type: "safety_unavailable", requestId: "history-ithaca", version: 1, reason: "gap" },
  {
    type: "session_queue",
    sessionId: "s1",
    followUps: [
      {
        id: "fu-2",
        requestId: "r2",
        text: "Keep the bag of winds shut",
        textTruncated: true,
        attachmentCount: 1,
        queuedAt: 1783854000000,
        label: "Bag of winds",
      },
    ],
    started: {
      id: "fu-1",
      requestId: "r1",
      text: "Ask Aeolus about the winds",
      source: "voice-dictate",
      queuedAt: 1783853990000,
      turnId: "turn-2",
    },
    dropped: [{ id: "fu-0", requestId: "r0", reason: "Cancelled by user" }],
  },
  {
    type: "conversation_opened",
    conversationId: "c1",
    epoch: 1,
    sessionId: "s1",
    providerId: "fake-live",
    capabilities: {
      nonblockingWork: "supported",
      manualEndpoint: "supported",
      finalTranscript: "unproven",
      remoteOutputCancelAck: "unsupported",
      exactPermissionSpeech: "unproven",
      echoIsolatedInput: "unproven",
      outputWordAlignment: "unsupported",
    },
    disclosure: {
      voiceService: "Fictional voice service of Ithaca",
      destinations: ["Audio goes to this host and the voice service."],
    },
    limits: { ...CONVERSATION_LIMITS },
    resync: { work: 1, outputs: 1 },
  },
  {
    type: "live_persona",
    livePersona: {
      selected: "ithaca-steward",
      selectedMissing: false,
      selectedInvalid: false,
      persona: {
        id: "ithaca-steward",
        name: "Ithaca steward",
        voices: { "fake-live": "Calypso" },
        instructionBytes: 25,
        revision: "a".repeat(64),
      },
      personaRef: { id: "ithaca-steward", revision: "a".repeat(64) },
      providers: {
        "fake-live": {
          voice: "Calypso",
          voiceSource: "persona",
          maxInstructionBytes: 2000,
          overLimit: false,
        },
      },
    },
  },
  {
    type: "conversation_output",
    conversationId: "c1",
    epoch: 1,
    outputId: "o1",
    generated: "Twelve oxen.",
    playback: "played",
    playedSamples: { start: 0, end: 480 },
  },
  { type: "conversation_closed", conversationId: "c1", epoch: 1, reason: "stopped" },
  {
    type: "dialogue_history",
    requestId: "history-mast",
    ownerId: "ithaca",
    sessionId: "s1",
    generation: 1,
    through: 1,
    coverage: "complete",
    records: [
      {
        sequence: 1,
        identity: "mast-recognition",
        evidence: {
          kind: "voice",
          conversationId: "c1",
          epoch: 1,
          providerId: "gpt-live",
          event: {
            kind: "unassigned_input_fragment",
            sequence: 0,
            text: "The mast is ready.",
            timing: { kind: "unavailable" },
            finalization: "unknown",
          },
        },
      },
    ],
  },
  {
    type: "conversation_event",
    conversationId: "c1",
    epoch: 1,
    event: { kind: "interrupted", outputId: "o1" },
  },
  // #3729: retained barge-in and the operator's end.
  {
    type: "dialogue_history",
    ownerId: "ithaca",
    sessionId: "s1",
    generation: 1,
    through: 3,
    coverage: "complete",
    records: [
      {
        sequence: 2,
        identity: "raft-barge-in",
        evidence: {
          kind: "voice_interruption",
          conversationId: "c1",
          epoch: 1,
          providerId: "gemini-live",
          outputId: "o1",
        },
      },
      {
        sequence: 3,
        identity: "raft-end",
        evidence: {
          kind: "voice_end",
          conversationId: "c1",
          epoch: 1,
          providerId: "gemini-live",
          startedAt: 1_783_846_800_000,
          endedAt: 1_783_846_872_000,
        },
      },
    ],
  },
  {
    type: "conversation_work",
    conversationId: "c1",
    epoch: 1,
    utteranceId: "u1",
    requestId: "r1",
    state: "queued",
    delivery: "pending",
    recognized: "count the oxen",
    submitted: "Count the oxen",
  },
  {
    type: "conversation_permission",
    conversationId: "c1",
    epoch: 1,
    sessionId: "s1",
    turnId: "turn-1",
    toolUseId: "t1",
    toolName: "Write",
    announce: false,
  },
  {
    type: "ask_answer_receipt",
    sessionId: "s1",
    turnId: "t1",
    requestId: "toolu_1",
    submissionId: "sub-1",
    state: "closed",
    reason: "ended",
  },
  {
    type: "turn_journal",
    sessionId: "s1",
    turnId: "turn-1",
    journal: {
      state: "complete",
      changedFiles: 1,
      steeringFiles: 0,
      costUsd: 0.5,
      costIsEstimate: false,
      profile: "governed",
      actor: "interactive",
      model: "fixture",
      policyHash: "f".repeat(64),
      sharedAttribution: false,
      observedAt: 1,
    },
  },
  {
    type: "usage",
    sessionId: "s1",
    turnId: "turn-1",
    usage: { inputTokens: 100, outputTokens: 20 },
    observedAt: 1,
    budget: {
      listPriceCostUsd: 0.5,
      listPriceIsEstimate: false,
      tokens: 120,
      observedAt: 1,
      coverage: "Built-in inference only; provider and tool spend is not metered",
      scopes: [
        {
          scope: "turn",
          costUsd: 0.5,
          tokens: 120,
          unknownRuns: 0,
          warnUsd: 100,
          blockUsd: 200,
          blockTokens: 512_000_000,
          warning: false,
          blocked: false,
        },
      ],
    },
  },
  {
    type: "scope_decision_receipt",
    sessionId: "s1",
    turnId: "turn-1",
    eventId: "cap-loom",
    submissionId: "athena",
    state: "accepted",
  },
  { type: "pong", probeId: "probe-1" },
  {
    type: "live_settings",
    liveDefault: { saved: "gpt-live", savedUsable: true, effective: "gpt-live", source: "saved" },
    conversationProfiles: [
      {
        providerId: "gpt-live",
        capabilities: {
          nonblockingWork: "supported",
          manualEndpoint: "supported",
          finalTranscript: "unproven",
          remoteOutputCancelAck: "unproven",
          exactPermissionSpeech: "unproven",
          echoIsolatedInput: "unproven",
          outputWordAlignment: "unproven",
        },
        disclosure: {
          voiceService: "Fictional GPT-Live of Ithaca",
          destinations: ["Microphone audio goes to the fictional voice service."],
        },
      },
    ],
  },
];

// Inspect input frame discriminators, including object → transform pipes.
// Refuse unfamiliar wrappers rather than silently omitting their frame types.
function frameType(schema: unknown): string {
  if (schema instanceof z.ZodPipe && schema.out instanceof z.ZodTransform) {
    return frameType(schema.in);
  }
  if (!(schema instanceof z.ZodObject)) throw new Error("Unsupported frame schema wrapper");
  const discriminator = schema.shape.type;
  if (
    !(discriminator instanceof z.ZodLiteral) ||
    discriminator.values.size !== 1 ||
    typeof discriminator.value !== "string"
  ) {
    throw new Error("Frame schema must declare one literal string type");
  }
  return discriminator.value;
}

function expectFrameInventory(options: readonly z.ZodType[]): void {
  const declared = new Set(SAMPLES.map((sample) => sample.type));
  const covered = new Set(options.map(frameType));
  expect([...covered].sort()).toEqual([...declared].sort());
}

describe("coverage", () => {
  test("every ServerMessage member round-trips", () => {
    for (const sample of SAMPLES) {
      const result = parse(sample);
      expect(result.ok, `${sample.type} failed to parse`).toBe(true);
      if (result.ok) expect(result.message).toEqual(sample);
    }
  });

  test("the union covers exactly the frame types the protocol declares", () => {
    // A frame added to protocol.ts without a schema would be dropped by every
    // validating client — silently, since drops are not fatal.
    expectFrameInventory(serverMessageSchema.options);
  });

  test("inventory inspects refined objects wrapped in transforms", () => {
    const wrapped = z
      .object({ type: z.literal("conversation_work") })
      .superRefine(() => {})
      .transform((frame) => frame)
      .transform((frame) => frame);
    expect(frameType(wrapped)).toBe("conversation_work");
  });

  test("inventory refuses unsupported wrappers and ambiguous discriminators", () => {
    const object = z.object({ type: z.literal("conversation_work") });
    for (const schema of [object.optional(), object.pipe(object)]) {
      expect(() => frameType(schema)).toThrow("Unsupported frame schema wrapper");
    }
    for (const schema of [
      z.object({}),
      z.object({ type: z.string() }),
      z.object({ type: z.literal(["conversation_work", "pong"]) }),
      z.object({ type: z.literal(1) }),
    ]) {
      expect(() => frameType(schema)).toThrow("Frame schema must declare one literal string type");
    }
  });

  test("inventory catches an absent or replaced actual union option", () => {
    const remaining = serverMessageSchema.options.filter(
      (option) => frameType(option) !== "conversation_work",
    );
    expect(remaining).toHaveLength(serverMessageSchema.options.length - 1);
    expect(() => expectFrameInventory(remaining)).toThrow("conversation_work");
    // Keep the option count unchanged: duplicates cannot conceal a missing type.
    expect(() => expectFrameInventory([...remaining, remaining[0]!])).toThrow("conversation_work");
    expect(() =>
      expectFrameInventory([...remaining, z.object({ type: z.literal("undeclared_frame") })]),
    ).toThrow("undeclared_frame");
  });
});

describe("the additive contract", () => {
  test("a newer server's unknown fields survive the boundary", () => {
    // If these were stripped, a client one version behind would silently
    // discard data it was meant to pass through.
    const result = parse({
      type: "text_delta",
      text: "hi",
      sessionId: "s1",
      futureField: { nested: true },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect((result.message as unknown as Record<string, unknown>).futureField).toEqual({
        nested: true,
      });
    }
  });

  test("an unknown frame type fails softly rather than throwing", () => {
    const result = parseServerMessage(JSON.stringify({ type: "invented_in_rev_3", x: 1 }));
    expect(result.ok).toBe(false);
    // The caller's contract is "drop and report", so this must be an ordinary
    // value, never an exception.
    if (!result.ok) expect(typeof result.error).toBe("string");
  });

  test("a pill label that breaks its bounds is dropped, never the queue report (#1004)", () => {
    for (const label of ["", "x".repeat(33), 42]) {
      const result = parse({
        type: "session_queue",
        sessionId: "s1",
        followUps: [{ id: "fu-1", text: "Ask Aeolus about the winds", queuedAt: 1, label }],
      });
      expect(result.ok).toBe(true);
      expect(result.ok && result.message.type).toBe("session_queue");
      if (result.ok && result.message.type === "session_queue") {
        expect(result.message.followUps).toHaveLength(1);
        expect(result.message.followUps[0]!.label).toBeUndefined();
      }
    }
    const kept = parse({
      type: "session_queue",
      sessionId: "s1",
      followUps: [
        { id: "fu-1", text: "Ask Aeolus about the winds", queuedAt: 1, label: "x".repeat(32) },
      ],
    });
    expect(
      kept.ok && kept.message.type === "session_queue" && kept.message.followUps[0]!.label,
    ).toBe("x".repeat(32));
  });

  test("turnId is accepted but never required", () => {
    expect(parse({ type: "text_delta", text: "x", sessionId: "s", turnId: "t1" }).ok).toBe(true);
    expect(parse({ type: "text_delta", text: "x", sessionId: "s" }).ok).toBe(true);
  });
});

describe("rejections", () => {
  test("a wrong field type is refused, with a path in the message", () => {
    const result = parse({ type: "tool_result", toolUseId: "t1", output: 42, isError: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("output");
  });

  test("a missing required field is refused", () => {
    expect(parse({ type: "tool_use_start", toolName: "Read" }).ok).toBe(false);
  });

  test("known optional server fields retain their protocol value types", () => {
    expect(
      parse({
        type: "tool_approval_request",
        toolUseId: "t1",
        toolName: "Write",
        input: {},
        kind: "unexpected",
      }).ok,
    ).toBe(false);
    expect(
      parse({
        type: "ask_user_request",
        requestId: "r1",
        questions: [
          {
            question: "Which?",
            header: "Pick",
            multiSelect: false,
            options: [{ label: "A", description: "a", preview: 42 }],
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      parse({
        type: "location_request",
        requestId: "r1",
        options: { enableHighAccuracy: "yes" },
      }).ok,
    ).toBe(false);
  });

  test("a retained end cannot precede its start (#3729)", () => {
    const end = (startedAt: number, endedAt: number) =>
      parse({
        type: "dialogue_history",
        ownerId: "ithaca",
        generation: 1,
        through: 1,
        coverage: "complete",
        records: [
          {
            sequence: 1,
            identity: "raft-end",
            evidence: {
              kind: "voice_end",
              conversationId: "c1",
              epoch: 1,
              providerId: "gemini-live",
              startedAt,
              endedAt,
            },
          },
        ],
      });
    expect(end(1_783_846_800_000, 1_783_846_800_000).ok).toBe(true);
    expect(end(1_783_846_872_000, 1_783_846_800_000).ok).toBe(false);
  });
  test("malformed JSON and oversized frames are refused, not thrown", () => {
    expect(parseServerMessage("{not json").ok).toBe(false);
    const huge = "x".repeat(2_000_001);
    const result = parseServerMessage(huge);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("exceeds");
  });

  test("deep nesting is refused before anything re-serializes it", () => {
    let nested: Record<string, unknown> = { type: "text_delta", text: "x" };
    for (let i = 0; i < 200; i++) nested = { wrap: nested };
    const result = parseServerMessage(JSON.stringify(nested));
    expect(result.ok).toBe(false);
  });

  test("a tool part without its index is refused", () => {
    // MessagePart is a discriminated union upstream; a flat object with three
    // optional fields would have accepted this.
    const result = parse({
      type: "session_history",
      sessionId: "s1",
      messages: [{ role: "assistant", content: "x", toolCalls: [], parts: [{ kind: "tool" }] }],
    });
    expect(result.ok).toBe(false);
  });
});

test("policy approval and live/replay receipts survive the validated additive boundary", () => {
  const policyChange = {
    requestId: "policy-1",
    turnId: "turn-1",
    path: "context/policies/governance.md",
    state: "updated",
    rationale: "Use strict for the next voyage turn.",
    baseHash: "a".repeat(64),
    proposedHash: "b".repeat(64),
    frontmatterDiff: "- interactive: governed\n+ interactive: strict",
    bodyChanged: true,
    bodyDiff: "- Odysseus reviews.\n+ Odysseus approves.",
    sections: ["profiles.interactive"],
    warnings: [],
    message: "Policy updated. Applies from the next turn.",
  } satisfies import("../src/tool-contracts/policy.js").PolicyChangeReview;
  const frames: ServerMessage[] = [
    {
      type: "tool_approval_request",
      toolUseId: "policy-1",
      toolName: "propose_policy_change",
      kind: "policy",
      input: { policyReview: { ...policyChange, state: "pending" } },
      sessionId: "s1",
      turnId: "turn-1",
      rememberable: false,
    },
    {
      type: "tool_result",
      toolUseId: "policy-1",
      output: policyChange.message,
      isError: false,
      policyChange,
      sessionId: "s1",
      turnId: "turn-1",
    },
    {
      type: "session_history",
      sessionId: "s1",
      messages: [
        {
          role: "assistant",
          content: "",
          turnId: "turn-1",
          toolCalls: [
            {
              id: "policy-1",
              name: "propose_policy_change",
              input: {},
              output: policyChange.message,
              policyChange,
            },
          ],
        },
      ],
    },
  ];
  for (const frame of frames) {
    const result = parse(frame);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message).toEqual(frame);
  }
  expect(
    parse({ ...frames[1], policyChange: { ...policyChange, state: "approve_by_voice" } }).ok,
  ).toBe(false);
  expect(parse({ ...frames[1], policyChange: { ...policyChange, baseHash: undefined } }).ok).toBe(
    false,
  );
});

describe("approval display facts (#4154)", () => {
  const card = {
    type: "tool_approval_request",
    toolUseId: "github-1",
    toolName: "brain_github_issue_comment",
    kind: "command",
    input: { repository: "odysseus/ithaca", number: 7, body: "Counted." },
    sessionId: "s1",
    turnId: "turn-1",
  } as const;
  const display = {
    github: {
      poster: { login: "ithaca-brain", is_bot: false },
      target: { kind: "pull_request", html_url: "https://github.com/odysseus/ithaca/pull/7" },
    },
  };

  test("verified facts and unknown ones survive the boundary as sent", () => {
    for (const frame of [
      { ...card, display },
      { ...card, display: { github: { poster: null, target: null } } },
      card,
    ]) {
      const result = parse(frame);
      expect(result.ok, "APPROVAL_DISPLAY_PARSES").toBe(true);
      if (result.ok) expect(result.message).toEqual(frame as ServerMessage);
    }
  });

  test("a fact that fails its shape reads as unknown, and the card itself still arrives", () => {
    for (const [label, broken, expected] of [
      [
        "an invalid login",
        { github: { ...display.github, poster: { login: "not a login", is_bot: false } } },
        { github: { poster: null, target: display.github.target } },
      ],
      [
        "an unknown kind",
        { github: { ...display.github, target: { kind: "discussion", html_url: null } } },
        { github: { poster: display.github.poster, target: null } },
      ],
      ["a github entry that is not an object", { github: "Issue" }, {}],
      ["display that is not an object", "PR", undefined],
    ] as const) {
      const result = parse({ ...card, display: broken });
      expect(result.ok, `APPROVAL_DISPLAY_NEVER_DROPS_THE_CARD ${label}`).toBe(true);
      if (result.ok && result.message.type === "tool_approval_request") {
        expect(result.message.display, `APPROVAL_DISPLAY_BROKEN_IS_UNKNOWN ${label}`).toEqual(
          expected as never,
        );
        expect(result.message.input, label).toEqual(card.input);
      }
    }
  });
});

describe("live-service roster (#3616)", () => {
  const profile = (providerId: string) => ({
    providerId,
    capabilities: {
      nonblockingWork: "supported",
      manualEndpoint: "supported",
      finalTranscript: "unproven",
      remoteOutputCancelAck: "unproven",
      exactPermissionSpeech: "unproven",
      echoIsolatedInput: "unproven",
      outputWordAlignment: "unproven",
    },
    disclosure: {
      voiceService: `Fictional ${providerId}`,
      destinations: ["Microphone audio goes to the fictional voice service."],
    },
  });
  const hello = { type: "server_hello", protocolRev: 5, capabilities: { liveConversation: true } };
  test("a hello carries the roster and the resolution", () => {
    const frame = {
      ...hello,
      conversationProfiles: [profile("gemini-live"), profile("gpt-live")],
      liveDefault: { saved: null, savedUsable: false, effective: null, source: "none" },
    };
    const result = parse(frame);
    expect(result.ok && result.message).toEqual(frame as never);
  });
  test("a malformed roster or resolution is dropped without losing the hello", () => {
    for (const bad of [
      { conversationProfiles: [profile("gpt-live"), profile("gpt-live")] },
      { conversationProfiles: [{ providerId: "gpt-live" }] },
      { liveDefault: { saved: null, savedUsable: false, effective: null, source: "change" } },
      { liveDefault: { saved: 7, savedUsable: false, effective: null, source: "none" } },
    ]) {
      const result = parse({ ...hello, ...bad });
      expect(result.ok).toBe(true);
      if (result.ok && result.message.type === "server_hello") {
        expect(result.message.conversationProfiles).toBeUndefined();
        expect(result.message.liveDefault).toBeUndefined();
      }
    }
  });
  test("live_settings with a malformed resolution is refused as a frame", () => {
    expect(
      parse({
        type: "live_settings",
        liveDefault: { saved: null, savedUsable: false, effective: null, source: "change" },
        conversationProfiles: [],
      }).ok,
    ).toBe(false);
  });
});
