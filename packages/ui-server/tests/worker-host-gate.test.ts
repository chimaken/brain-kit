import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { workerHostBoundary } from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createUiDb } from "../src/db/client";
import { createPrincipal, revokePrincipal } from "../src/db/principals";
import { createActivityStore } from "../src/activity/store";
import { createRuntimeStatus } from "../src/activity/runtime-status";
import { createInboxBudget } from "../src/inbox/budget";
import { createInboxStore } from "../src/inbox/store";
import { runAutonomousTurn } from "../src/inbox/autonomous-turn";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { runSession } from "../src/ws/run-session";
import { prepareHandoff } from "../src/ws/handoff";
import { WsHost } from "../src/ws/host";
import { makeFakeBackend } from "./helpers/fake-backend";
import { testAuthorization } from "./helpers/principal";
import type { ConnectionState } from "../src/ws/dispatch";
import { mockQualifiedIdentityHelper } from "./helpers/qualified-identity-helper";

let probe: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  probe?.mockRestore();
  probe = undefined;
});
function unsupported() {
  probe = spyOn(workerHostBoundary, "probe").mockReturnValue({
    ok: false,
    requirement: "unprivileged user namespaces are disabled",
  });
}

function setup(
  backendId = "claude",
  governedTurns?: ConstructorParameters<typeof WsHost>[0]["governedTurns"],
  identitySentinelDirectory?: string,
) {
  const db = createUiDb(":memory:");
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const authorization = testAuthorization(principal.id);
  const store = createActivityStore(db, { writer: "worker-host-test" });
  const runtime = createRuntimeStatus();
  let starts = 0;
  const backend = makeFakeBackend({
    id: backendId,
    capabilities: { autonomous: true, restrictedAutonomous: true },
    histories: { source: [{ role: "user", content: "Odysseus fixture", toolCalls: [] }] },
    startTurn: async (request) => {
      starts++;
      request.bridge.emit({ type: "session_info", sessionId: "should-never-exist", isNew: true });
    },
  });
  const catalog = createSessionCatalog(() => db);
  const frames: ServerMessage[] = [];
  const ws = {
    send: (data: string) => {
      frames.push(JSON.parse(data));
    },
  };
  const host = new WsHost({
    identitySentinelDirectory,
    brainPath: process.cwd(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog,
    governedTurns,
    activity: { store, stream: { pump() {} } as never, runtime },
  });
  host.clients.add(ws, principal.id);
  return {
    db,
    principal,
    authorization,
    store,
    runtime,
    backend,
    catalog,
    frames,
    ws,
    host,
    starts: () => starts,
    cleanup: () => {
      host.close();
      db.close();
    },
  };
}
function noRuntime(f: ReturnType<typeof setup>) {
  expect(f.starts()).toBe(0);
  expect(f.db.query("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  expect(f.db.query("SELECT count(*) AS n FROM activity_spans").get()).toEqual({ n: 0 });
}
function missingRequirement(message: string) {
  expect(message).toContain("unprivileged user namespaces are disabled");
  expect(message).toContain("Linux or qualifying WSL2");
  expect(message).toContain("bubblewrap");
}
/** The turn's own refusal is what /api/status now reports (#1632). */
function recordedRefusal(f: ReturnType<typeof setup>, mode: "ordinary" | "restricted") {
  expect(f.runtime.snapshot().workerHost?.[mode]).toMatchObject({
    available: false,
    trigger: "turn",
    requirement: "unprivileged user namespaces are disabled",
  });
}

describe("pre-initialization worker host gate", () => {
  test("Pi voice refusal precedes native maintenance admission while retaining the host gate", async () => {
    let admissions = 0;
    const f = setup("pi", {
      async begin() {
        admissions++;
        throw new Error("native admission must not start");
      },
    } as never);
    probe = spyOn(workerHostBoundary, "probe").mockReturnValue({ ok: true });
    try {
      await runSession(f.host, {
        authorization: f.authorization,
        text: "Odysseus voice",
        attachments: [],
        work: { posture: "voice", started() {}, settle() {} } as never,
      });
      expect(admissions, "PI_VOICE_REFUSAL_PRECEDES_NATIVE_WORKERS").toBe(0);
      noRuntime(f);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(f.frames).toContainEqual(
        expect.objectContaining({
          type: "error",
          code: "BACKEND_REQUEST_ERROR",
          message: expect.stringContaining("pi backend declares no voice tool posture"),
        }),
      );
    } finally {
      f.cleanup();
    }
  });
  test("an exception in the host probe keeps the same visible supported-host refusal", async () => {
    const f = setup();
    probe = spyOn(workerHostBoundary, "probe").mockImplementation(() => {
      throw new Error("unprivileged user namespaces are disabled");
    });
    try {
      await runSession(f.host, {
        authorization: f.authorization,
        text: "Odysseus fixture",
        attachments: [],
      });
      noRuntime(f);
      const error = f.frames.find((frame) => frame.type === "error") as Extract<
        ServerMessage,
        { type: "error" }
      >;
      expect(error).toMatchObject({
        code: "BACKEND_REQUEST_ERROR",
        failure: { errorClass: "worker_host_unsupported" },
      });
      missingRequirement(error.message);
    } finally {
      f.cleanup();
    }
  });
  test.each(["interactive", "voice"] as const)(
    "%s refuses before startTurn, session, transcript or runtime creation",
    async (posture) => {
      const f = setup();
      unsupported();
      const sources = spyOn(f.catalog, "recordMessageSource");
      const transcript = spyOn(f.backend, "getHistory");
      try {
        await runSession(f.host, {
          authorization: f.authorization,
          text: "Odysseus fixture",
          attachments: [],
          ...(posture === "voice"
            ? {
                source: "voice-conversation" as const,
                work: { posture: "voice", started() {}, settle() {} } as never,
              }
            : {}),
        });
        noRuntime(f);
        expect(sources).not.toHaveBeenCalled();
        expect(transcript).not.toHaveBeenCalled();
        const error = f.frames.find((frame) => frame.type === "error");
        expect(error).toMatchObject({
          type: "error",
          code: "BACKEND_REQUEST_ERROR",
          failure: { errorClass: "worker_host_unsupported" },
        });
        missingRequirement((error as Extract<ServerMessage, { type: "error" }>).message);
        expect(f.host.coordinator.running.size).toBe(0);
        recordedRefusal(f, "ordinary");
      } finally {
        sources.mockRestore();
        transcript.mockRestore();
        f.cleanup();
      }
    },
  );

  // #1632 ruling: a known status never decides a turn. A passing boot does
  // not admit one, a failing boot does not refuse one, and each turn's own
  // probe re-records the status.
  test("a passing boot does not admit a turn: it probes again, refuses and re-records", async () => {
    const f = setup();
    f.runtime.recordWorkerHost("ordinary", { ok: true }, "boot");
    unsupported();
    try {
      await runSession(f.host, {
        authorization: f.authorization,
        text: "Odysseus fixture",
        attachments: [],
      });
      noRuntime(f);
      expect(probe).toHaveBeenCalledTimes(1);
      const error = f.frames.find((frame) => frame.type === "error") as Extract<
        ServerMessage,
        { type: "error" }
      >;
      expect(error.failure?.errorClass).toBe("worker_host_unsupported");
      missingRequirement(error.message);
      recordedRefusal(f, "ordinary");
    } finally {
      f.cleanup();
    }
  });
  test("a failing boot does not refuse a turn once the host is fixed, and the status heals", async () => {
    const f = setup();
    f.runtime.recordWorkerHost(
      "ordinary",
      { ok: false, requirement: "unprivileged user namespaces are disabled" },
      "boot",
    );
    probe = spyOn(workerHostBoundary, "probe").mockReturnValue({ ok: true });
    try {
      await runSession(f.host, {
        authorization: f.authorization,
        text: "Odysseus fixture",
        attachments: [],
      });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(f.starts()).toBe(1);
      expect(f.runtime.snapshot().workerHost?.ordinary).toMatchObject({
        available: true,
        trigger: "turn",
      });
    } finally {
      f.cleanup();
    }
  });

  test("autonomous refuses before ownership, activity or backend initialization", async () => {
    const f = setup();
    unsupported();
    try {
      // Settle the existing budget prerequisite so this cannot pass for the
      // wrong reason if the host gate is removed.
      const now = Date.now();
      createInboxStore(f.db).ingest({
        threadId: "odysseus",
        itemId: "odysseus",
        dedupKey: "odysseus",
        stagingId: "odysseus",
        source: "share",
        stakes: 2,
        expiresAt: now + 86_400_000,
      });
      const budget = createInboxBudget(f.db, {
        config: {
          spendUsd: 5,
          turns: 100,
          emergencySpendUsd: 0,
          emergencyTurns: 0,
          timeZone: "UTC",
          unpricedUsdPerToken: 0.01,
        },
        pricing: {
          resolve: () => ({
            input: 0.003,
            output: 0.003,
            cacheRead: 0.003,
            cacheWrite: 0.003,
            estimate: false,
            source: "snapshot",
          }),
        },
      });
      budget.claim(
        "odysseus",
        {
          runId: "host-refusal",
          principalId: f.principal.id,
          model: "fixture",
          billingMode: "subscription",
          purpose: "execute",
        },
        now + 600_000,
      );
      const rejection = await runAutonomousTurn(
        {
          db: f.db,
          brainPath: process.cwd(),
          backend: f.backend,
          store: f.store,
          runtime: f.runtime,
          checkpoint() {},
          emit: (frame) => f.frames.push(frame),
        },
        {
          turnId: "host-refusal",
          principalId: f.principal.id,
          prompt: "Odysseus fixture",
          allowedTools: [],
          systemPromptAppend: "No effects",
          signal: new AbortController().signal,
        },
      ).catch((error) => error as Error);
      noRuntime(f);
      expect(rejection).toBeInstanceOf(Error);
      missingRequirement((rejection as Error).message);
      const error = f.frames.find((frame) => frame.type === "error") as Extract<
        ServerMessage,
        { type: "error" }
      >;
      expect(error.failure?.errorClass).toBe("worker_host_unsupported");
      missingRequirement(error.message);
      recordedRefusal(f, "restricted");
    } finally {
      f.cleanup();
    }
  });

  test("handoff summary refuses before history read, activity or backend initialization", async () => {
    const f = setup();
    unsupported();
    // Existing source session is necessary for routing, but no new one appears.
    f.catalog.persistSessionStub("source", "Odysseus fixture", "claude", "claude");
    const history = spyOn(f.backend, "getHistory");
    try {
      await prepareHandoff(
        f.host,
        f.ws,
        { type: "handoff_prepare", handoffId: "handoff", sourceSessionId: "source", turns: 1 },
        {
          authorization: f.authorization,
          principal: f.principal,
          closed: false,
        } as ConnectionState,
      );
      expect(f.starts()).toBe(0);
      expect(history).not.toHaveBeenCalled();
      expect(f.db.query("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 1 });
      expect(f.db.query("SELECT count(*) AS n FROM activity_spans").get()).toEqual({ n: 0 });
      const draft = f.frames.find((frame) => frame.type === "handoff_draft") as Extract<
        ServerMessage,
        { type: "handoff_draft" }
      >;
      expect(draft.state).toBe("failed");
      missingRequirement(draft.message!);
      expect(f.host.coordinator.handoffPreparations.size).toBe(0);
      recordedRefusal(f, "ordinary");
    } finally {
      history.mockRestore();
      f.cleanup();
    }
  });

  test("autonomous rechecks principal authority after the bounded host probe", async () => {
    const f = setup();
    const now = Date.now();
    createInboxStore(f.db).ingest({
      threadId: "odysseus",
      itemId: "odysseus",
      dedupKey: "odysseus",
      stagingId: "odysseus",
      source: "share",
      stakes: 2,
      expiresAt: now + 86_400_000,
    });
    const budget = createInboxBudget(f.db, {
      config: {
        spendUsd: 5,
        turns: 100,
        emergencySpendUsd: 0,
        emergencyTurns: 0,
        timeZone: "UTC",
        unpricedUsdPerToken: 0.01,
      },
      pricing: {
        resolve: () => ({
          input: 0.003,
          output: 0.003,
          cacheRead: 0.003,
          cacheWrite: 0.003,
          estimate: false,
          source: "snapshot",
        }),
      },
    });
    budget.claim(
      "odysseus",
      {
        runId: "probe-revocation",
        principalId: f.principal.id,
        model: "fixture",
        billingMode: "subscription",
        purpose: "execute",
      },
      now + 600_000,
    );
    probe = spyOn(workerHostBoundary, "probe").mockImplementation(() => {
      revokePrincipal(f.db, f.principal.id, Date.now());
      return { ok: true };
    });
    try {
      const rejection = await runAutonomousTurn(
        { db: f.db, backend: f.backend, store: f.store, checkpoint() {} },
        {
          turnId: "probe-revocation",
          principalId: f.principal.id,
          prompt: "Odysseus fixture",
          allowedTools: [],
          systemPromptAppend: "No effects",
          signal: new AbortController().signal,
        },
      ).catch((error) => error as Error);
      noRuntime(f);
      expect((rejection as Error).message).toContain("missing, expired or revoked");
    } finally {
      f.cleanup();
    }
  });
});

test("interactive, handoff and memory autonomous callers carry trusted probe placement before refusal", async () => {
  const directory = mkdtempSync(join(tmpdir(), "odysseus-turn-probe-"));
  const previous = process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
  const helper = mockQualifiedIdentityHelper();
  process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = helper.path;
  const f = setup("claude", undefined, directory);
  unsupported();
  try {
    await runSession(f.host, {
      authorization: f.authorization,
      text: "Odysseus fixture",
      attachments: [],
    });
    noRuntime(f);
    f.catalog.persistSessionStub("source", "Odysseus fixture", "claude", "claude");
    await prepareHandoff(
      f.host,
      f.ws,
      { type: "handoff_prepare", handoffId: "placement", sourceSessionId: "source", turns: 1 },
      { authorization: f.authorization, principal: f.principal, closed: false } as ConnectionState,
    );
    const now = Date.now();
    createInboxStore(f.db).ingest({
      threadId: "odysseus",
      itemId: "odysseus",
      dedupKey: "odysseus",
      stagingId: "odysseus",
      source: "share",
      stakes: 2,
      expiresAt: now + 86_400_000,
    });
    const budget = createInboxBudget(f.db, {
      config: {
        spendUsd: 5,
        turns: 100,
        emergencySpendUsd: 0,
        emergencyTurns: 0,
        timeZone: "UTC",
        unpricedUsdPerToken: 0.01,
      },
      pricing: {
        resolve: () => ({
          input: 0.003,
          output: 0.003,
          cacheRead: 0.003,
          cacheWrite: 0.003,
          estimate: false,
          source: "snapshot",
        }),
      },
    });
    budget.claim(
      "odysseus",
      {
        runId: "placement",
        principalId: f.principal.id,
        model: "fixture",
        billingMode: "subscription",
        purpose: "execute",
      },
      now + 600_000,
    );
    const rejection = await runAutonomousTurn(
      {
        db: f.db,
        brainPath: process.cwd(),
        identitySentinelDirectory: directory,
        backend: f.backend,
        store: f.store,
        runtime: f.runtime,
        checkpoint() {},
      },
      {
        turnId: "placement",
        principalId: f.principal.id,
        prompt: "Odysseus fixture",
        allowedTools: [],
        systemPromptAppend: "No effects",
        signal: new AbortController().signal,
      },
    ).catch((error) => error as Error);
    missingRequirement((rejection as Error).message);
    expect(probe).toHaveBeenCalledTimes(3);
    for (const [, options] of probe!.mock.calls)
      expect(options.identitySentinelDirectory, "TURN_CALLER_TRUSTED_PLACEMENT").toBe(directory);
    expect(f.starts()).toBe(0);
  } finally {
    try {
      f.cleanup();
    } finally {
      helper.restore();
      if (previous === undefined) delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
      else process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
