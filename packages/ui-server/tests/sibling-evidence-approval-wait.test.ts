/** Real FULL SQLite writers, causal admission views, and Claude/Pi host boundaries (#4636). */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { STALE_SAFETY_ADMISSION } from "@schlessera/brain-ui-sdk/internal";
import {
  bashLockKey,
  type BackendBridge,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { createPermissionWiring } from "../../ui-backend-claude/src/permission-hooks";
import { MUTATING_TOOL_MATCHER } from "../../ui-backend-claude/src/tool-policy";
import { createBrainAccess } from "../../ui-backend-pi/src/brain-access";
import { bashTool } from "../../ui-backend-pi/src/file-tools";
import { createPermissionGate } from "../../ui-backend-pi/src/permission-gate";
import { createBrainToolKit } from "../../ui-backend-pi/src/tool-kit";
import { createTurnContext } from "../../ui-backend-pi/src/turn-context";
import {
  createPiWorkerRpcDispatcher,
  type PiWorkerRpcContext,
} from "../../ui-backend-pi/src/worker-rpc";
import { prepareTurnEgress } from "../src/brain/turn-egress";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { openSqliteWriter } from "../src/db/write-worker";
import { createEffectiveSafety } from "../src/governance/effective-safety";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { queryGovernanceEvents } from "../src/governance/events";
import { occurrence } from "../src/governance/occurrence";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { notifySafetyChanged, safetyQueue } from "../src/governance/safety-queue";
import { safetyCatalogCreated, safetyRecords } from "../src/governance/safety-store";
import * as pendingWriter from "./fixtures/pending-safety-writer";
import { holdSiblingEvidence } from "./helpers/pending-sibling-evidence";

const PUSH_COMMAND = "git push https://github.com/odysseus/voyage.git main";
const OUTWARD_ALLOW = [{ command: "^git push ", remotes: ["github.com/odysseus/*"], index: 0 }];

async function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-sibling-wait-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const writes = createGovernanceWrites(db, writer);
  const bindingId = crypto.randomUUID();
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId,
    sessionId: null,
    principalId: principal.id,
    backendId: "claude",
    at: 0,
    restricted: false,
  });
  db.query(
    "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('ithaca',0,0,'claude')",
  ).run();
  db.query(
    "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca',?,0)",
  ).run(principal.id);
  safetyCatalogCreated(db, "ithaca", principal.id, "voyage");
  await writes.bind("voyage", "ithaca");

  const controller = new AbortController();
  let sessionId: string | null = "ithaca";
  const collector = createSafetyCollector(db, writes, {
    turnId: "voyage",
    bindingId,
    sessionId: () => sessionId,
    backendId: "claude",
    signal: controller.signal,
    shellProxied: () => true,
    brainPath: root,
  });
  await collector.ready("claude", 1);

  let trustRevision = "0";
  let authorityCurrent = true;
  let authorityEpoch = "0";
  let overridePolicyHash: string | null | undefined;
  const listeners = new Set<() => void>();
  const realSafety = createEffectiveSafety(db, {
    turnId: "voyage",
    sessionId: () => sessionId,
    policyHash: "odysseus-policy-v1",
    writes,
    authority: () => ({ current: authorityCurrent, epoch: authorityEpoch }),
    trust: {
      revision: () => trustRevision,
      subscribe: (changed) => {
        listeners.add(changed);
        return () => {
          listeners.delete(changed);
        };
      },
    },
  });
  const realRead = realSafety.read.bind(realSafety);
  realSafety.read = (excludedPending) => {
    const snap = realRead(excludedPending);
    return overridePolicyHash === undefined ? snap : { ...snap, policyHash: overridePolicyHash };
  };

  const siblingWriters: ReturnType<typeof openSqliteWriter>[] = [];
  const holdSibling = async () => {
    const siblingWriter = openSqliteWriter(db);
    siblingWriters.push(siblingWriter);
    const siblingWrites = createGovernanceWrites(db, siblingWriter);
    return holdSiblingEvidence(siblingWriter, siblingWrites, "voyage", bindingId, "ithaca");
  };

  const bin = join(root, "bin");
  const marker = join(root, "executed");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf 'Ithaca\\n' >> '${marker}'\n`, {
    mode: 0o755,
  });

  const add = async (name: string) => {
    await collector.begin(name, "WebFetch", { url: "https://ithaca.invalid/notice" });
    await collector.result(name, "WebFetch", "The harbour is open.", true);
    return safetyRecords(db, "ithaca")
      .filter((r) => r.kind === "occurrence")
      .at(-1)!.id;
  };
  const changeTrust = () => {
    trustRevision = String(BigInt(trustRevision) + 1n);
    for (const listener of [...listeners]) listener();
  };
  const revokeAuthority = () => {
    authorityCurrent = false;
    authorityEpoch = "1";
    for (const listener of [...listeners]) listener();
  };
  const changePolicy = () => {
    overridePolicyHash = "odysseus-policy-v2";
    notifySafetyChanged(db, sessionId);
  };
  const changeScope = () => {
    sessionId = "sparta";
    notifySafetyChanged(db);
  };
  const runGitOracle = async () => {
    const child = Bun.spawn(["/bin/sh", "-c", PUSH_COMMAND], {
      cwd: root,
      env: { PATH: bin },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
  };
  const executed = () => existsSync(marker) && readFileSync(marker, "utf8").includes("Ithaca");

  return {
    root,
    bin,
    marker,
    db,
    writer,
    writes,
    bindingId,
    principal,
    controller,
    collector,
    safety: realSafety,
    holdSibling,
    state: () => writes.safety("voyage", sessionId),
    add,
    changeTrust,
    revokeAuthority,
    changePolicy,
    changeScope,
    runGitOracle,
    executed,
    async close() {
      await Promise.allSettled(siblingWriters.map((w) => w.close()));
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Pre-hold a writer so a synchronous callback can submit a real pending write immediately. */
async function prepareHeldWriter(
  db: ReturnType<typeof createUiDb>,
  turnId: string,
  bindingId: string,
  sessionId: string | null,
) {
  const writer = openSqliteWriter(db);
  const writes = createGovernanceWrites(db, writer);
  const channel = writer.channel(pendingWriter, undefined);
  await channel.ready;
  const entered = new Int32Array(new SharedArrayBuffer(4));
  const release = new Int32Array(new SharedArrayBuffer(4));
  const held = channel.call("hold", entered, release, watchdogMs(15000));
  const submitted: Promise<boolean>[] = [];
  let released = false;
  return {
    reserve(operationId = "ithaca-connection") {
      const occ = occurrence(bindingId, "proxy_input", operationId, "open");
      submitted.push(
        writes.firstTaint({
          kind: "taint",
          turnId,
          sessionId,
          actor: "interactive",
          model: null,
          profile: "governed",
          payload: { source: "egress_connection", tool: null, detail: null, occurrence: occ },
        }),
      );
      return occ.id;
    },
    async release() {
      if (released) return;
      released = true;
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await Promise.all([held, ...submitted]);
    },
    async close() {
      if (!released) {
        released = true;
        Atomics.store(release, 0, 1);
        Atomics.notify(release, 0);
        await Promise.allSettled([held, ...submitted]);
      }
      await writer.close();
    },
  };
}

function httpGet(socketPath: string, url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: url, method: "GET" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

test("Claude canUseTool cached-card check waits for sibling evidence between PreToolUse and canUseTool", async () => {
  const f = await createFixture();
  const requests: PermissionRequest[] = [];
  const waiting = Promise.withResolvers<void>();
  let holdActive = false;
  let settle: (() => Promise<void>) | undefined;
  const originalSubscribe = f.safety.subscribe;
  f.safety.subscribe = (changed) => {
    const release = originalSubscribe(changed);
    if (holdActive) waiting.resolve();
    return release;
  };
  try {
    const bridge: BackendBridge = {
      emit() {},
      admissionSafety: f.safety,
      inputSafety: f.collector,
      async requestPermission(req) {
        requests.push(req);
        return { behavior: "allow" };
      },
    };
    const wiring = createPermissionWiring({
      req: {
        prompt: "Push the harbour log",
        bridge,
        signal: f.controller.signal,
        workerSandbox: {
          brain: f.root,
          profile: "governed",
          commandPolicy: {
            hash: "odysseus-policy-v1",
            deny: [],
            confirm: [],
            outwardAllow: [],
            taint: () => f.writes.taint("voyage", "ithaca"),
          },
        } as never,
      },
      allowedTools: [],
      confirmPatterns: [],
      brainPath: f.root,
      turnLock: {
        async acquireForTool() {
          return { ok: true };
        },
        releaseForTool() {},
      } as never,
      childEnv: {},
      log() {},
    });
    const hook = wiring.hooks!.PreToolUse!.find((group) => group.matcher === MUTATING_TOOL_MATCHER)!
      .hooks[0]!;
    const id = "claude-cached-card-1";
    const input = { command: PUSH_COMMAND };

    const preResult = await hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: input,
        tool_use_id: id,
      } as never,
      id,
      { signal: f.controller.signal },
    );
    expect(preResult).toEqual({ continue: true });
    expect(requests.map((r) => r.kind)).toEqual(["command"]);

    // Reserve sibling evidence deterministically between PreToolUse and canUseTool.
    holdActive = true;
    settle = await f.holdSibling();
    expect(f.state().reasons).toContain("recording_pending");

    const call = wiring.canUseTool!("Bash", input, {
      toolUseID: id,
      signal: f.controller.signal,
    } as never);
    await Promise.race([call, waiting.promise]);
    holdActive = false;
    await settle();
    settle = undefined;

    const result = await call;
    expect(result, "CLAUDE_CACHED_CARD_SETTLED_ADMISSION").toEqual({ behavior: "allow" });
    expect(
      requests.map((r) => r.kind),
      "CLAUDE_CACHED_CARD_NOT_REASKED",
    ).toEqual(["command", "tool"]);
    await f.runGitOracle();
    expect(f.executed(), "CLAUDE_CACHED_CARD_EXECUTED").toBe(true);
  } finally {
    f.safety.subscribe = originalSubscribe;
    await settle?.();
    await f.close();
  }
});

test("Claude canUseTool allow-branch waits for sibling evidence before validate independently of cached-card", async () => {
  const f = await createFixture();
  const held = await prepareHeldWriter(f.db, "voyage", f.bindingId, "ithaca");
  const waiting = Promise.withResolvers<void>();
  let reservedAtAllowBoundary = false;
  let prepareDispatchCalledWhilePending = false;
  const originalSubscribe = f.safety.subscribe;
  f.safety.subscribe = (changed) => {
    const release = originalSubscribe(changed);
    if (reservedAtAllowBoundary) waiting.resolve();
    return release;
  };
  try {
    const requests: PermissionRequest[] = [];
    const bridge: BackendBridge = {
      emit() {},
      admissionSafety: f.safety,
      activity(event) {
        // Fires synchronously after decideToolUse's own pendingRecording + commitOutwardPlan,
        // right before decideToolUse returns allow into canUseTool's allow branch.
        if (event.kind === "outward_action" && !reservedAtAllowBoundary) {
          reservedAtAllowBoundary = true;
          held.reserve("ithaca-allow-branch");
        }
      },
      inputSafety: {
        ...f.collector,
        async prepareDispatch(id) {
          if (f.state().reasons.includes("recording_pending")) {
            prepareDispatchCalledWhilePending = true;
          }
          return f.collector.prepareDispatch!(id);
        },
      },
      async requestPermission(req) {
        requests.push(req);
        return { behavior: "allow" };
      },
    };
    const wiring = createPermissionWiring({
      req: {
        prompt: "Push the harbour log",
        bridge,
        signal: f.controller.signal,
        workerSandbox: {
          brain: f.root,
          profile: "governed",
          commandPolicy: {
            hash: "odysseus-policy-v1",
            deny: [],
            confirm: [],
            outwardAllow: [],
            taint: () => f.writes.taint("voyage", "ithaca"),
          },
        } as never,
      },
      allowedTools: ["Bash"],
      confirmPatterns: [],
      brainPath: f.root,
      turnLock: {
        async acquireForTool() {
          return { ok: true };
        },
        releaseForTool() {},
      } as never,
      childEnv: {},
      log() {},
    });

    const call = wiring.canUseTool!("Bash", { command: PUSH_COMMAND }, {
      toolUseID: "claude-allow-branch-1",
      signal: f.controller.signal,
    } as never);
    await Promise.race([call, waiting.promise]);
    expect(reservedAtAllowBoundary).toBe(true);
    expect(f.state().reasons).toContain("recording_pending");
    expect(prepareDispatchCalledWhilePending).toBe(false);
    await held.release();

    const result = await call;
    expect(result, "CLAUDE_ALLOW_BRANCH_SETTLED_ADMISSION").toEqual({ behavior: "allow" });
    expect(requests.map((r) => r.kind)).toEqual(["command"]);
    await f.runGitOracle();
    expect(f.executed(), "CLAUDE_ALLOW_BRANCH_EXECUTED").toBe(true);
  } finally {
    f.safety.subscribe = originalSubscribe;
    await held.close();
    await f.close();
  }
});

for (const mode of ["claude-cached-card", "pi-final-commit"] as const) {
  test(`${mode}: second sibling reserved during active wait and settled last is accounted for before dispatch`, async () => {
    const f = await createFixture();
    const writer2 = openSqliteWriter(f.db);
    const writes2 = createGovernanceWrites(f.db, writer2);
    const waiting = Promise.withResolvers<void>();
    let hold1Active = false;
    let release1: (() => Promise<void>) | undefined;
    let release2: (() => Promise<void>) | undefined;
    const originalSubscribe = f.safety.subscribe;
    f.safety.subscribe = (changed) => {
      const release = originalSubscribe(changed);
      if (hold1Active) waiting.resolve();
      return release;
    };
    const savedPath = Object.getOwnPropertyDescriptor(process.env, "PATH");
    try {
      let callFinished = false;
      let runCall: Promise<unknown>;
      if (mode === "claude-cached-card") {
        const bridge: BackendBridge = {
          emit() {},
          admissionSafety: f.safety,
          inputSafety: f.collector,
          requestPermission: async () => ({ behavior: "allow" }),
        };
        const wiring = createPermissionWiring({
          req: {
            prompt: "Push the harbour log",
            bridge,
            signal: f.controller.signal,
            workerSandbox: {
              brain: f.root,
              profile: "governed",
              commandPolicy: {
                hash: "odysseus-policy-v1",
                deny: [],
                confirm: [],
                outwardAllow: [],
                taint: () => f.writes.taint("voyage", "ithaca"),
              },
            } as never,
          },
          allowedTools: [],
          confirmPatterns: [],
          brainPath: f.root,
          turnLock: {
            async acquireForTool() {
              return { ok: true };
            },
            releaseForTool() {},
          } as never,
          childEnv: {},
          log() {},
        });
        const hook = wiring.hooks!.PreToolUse!.find(
          (group) => group.matcher === MUTATING_TOOL_MATCHER,
        )!.hooks[0]!;
        const id = "two-siblings-claude";
        const input = { command: PUSH_COMMAND };
        expect(
          await hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: input,
              tool_use_id: id,
            } as never,
            id,
            { signal: f.controller.signal },
          ),
        ).toEqual({ continue: true });

        hold1Active = true;
        release1 = await f.holdSibling();
        runCall = wiring.canUseTool!("Bash", input, {
          toolUseID: id,
          signal: f.controller.signal,
        } as never).finally(() => {
          callFinished = true;
        });
      } else {
        process.env.PATH = `${f.bin}:/usr/bin:/bin`;
        const bridge: BackendBridge = {
          emit() {},
          admissionSafety: f.safety,
          inputSafety: f.collector,
          requestPermission: async () => ({ behavior: "allow" }),
        };
        const turn = {
          ...createTurnContext(),
          bridge,
          signal: f.controller.signal,
          commandPolicy: {
            hash: "odysseus-policy-v1",
            deny: [],
            confirm: [],
            outwardAllow: [],
            taint: () => f.writes.taint("voyage", "ithaca"),
          },
        };
        const gate = createPermissionGate({
          turn,
          allowedTools: new Set(["bash"]),
          confirmPatterns: [],
        });
        let handler: ((event: unknown) => Promise<{ block?: boolean } | undefined>) | undefined;
        (typeof gate === "function" ? gate : gate.factory)({
          on(name: string, callback: unknown) {
            if (name === "tool_call") handler = callback as typeof handler;
          },
        } as never);
        const id = "two-siblings-pi";
        const input = { command: PUSH_COMMAND };
        expect(await handler!({ toolName: "bash", toolCallId: id, input })).toBeUndefined();

        const tool = bashTool(
          createBrainToolKit({
            brain: createBrainAccess(f.root),
            turn,
            exec: {},
            lock: {
              async withKey(_key, body) {
                hold1Active = true;
                release1 = await f.holdSibling();
                return body();
              },
            },
          }),
        );
        runCall = tool
          .execute(id, input, f.controller.signal, undefined, {} as never)
          .finally(() => {
            callFinished = true;
          });
      }

      await Promise.race([runCall, waiting.promise]);
      expect(callFinished, "CARD_WAITS_FOR_FIRST_SIBLING").toBe(false);
      expect(safetyQueue(f.db).pending.size).toBe(1);

      // Reserve a second sibling while the first is still pending.
      release2 = await holdSiblingEvidence(writer2, writes2, "voyage", f.bindingId, "ithaca");
      expect(safetyQueue(f.db).pending.size).toBe(2);

      // Settle the first sibling while the second remains held.
      const finish1 = release1!;
      release1 = undefined;
      await finish1();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.state().reasons, "SECOND_SIBLING_STILL_PENDING").toContain("recording_pending");
      expect(callFinished, "CARD_WAITS_FOR_SECOND_SIBLING_LAST").toBe(false);

      // Now settle the second sibling last.
      hold1Active = false;
      const finish2 = release2!;
      release2 = undefined;
      await finish2();

      const outcome = await runCall;
      const occurrences = safetyRecords(f.db, "ithaca").filter((r) => r.kind === "occurrence");
      expect(occurrences.length).toBeGreaterThanOrEqual(2);
      if (mode === "claude-cached-card") {
        expect(outcome, "TWO_SIBLINGS_SETTLED_SECOND_LAST_CLAUDE").toEqual({ behavior: "allow" });
        await f.runGitOracle();
      } else {
        expect(outcome, "TWO_SIBLINGS_SETTLED_SECOND_LAST_PI").toBeDefined();
      }
      expect(f.executed(), `TWO_SIBLINGS_EXECUTED_${mode}`).toBe(true);
    } finally {
      f.safety.subscribe = originalSubscribe;
      if (savedPath) Object.defineProperty(process.env, "PATH", savedPath);
      else delete process.env.PATH;
      await release1?.();
      await release2?.();
      await writer2.close();
      await f.close();
    }
  });
}

for (const mode of ["in-process", "worker-rpc"] as const) {
  test(`Pi ${mode}: sibling pending before first wait shows fresh card after settlement and dispatches at initial and final commit sites`, async () => {
    const f = await createFixture();
    const writer2 = openSqliteWriter(f.db);
    const writes2 = createGovernanceWrites(f.db, writer2);
    const requests: PermissionRequest[] = [];
    let waiting = Promise.withResolvers<void>();
    let holdActive = false;
    let release1: (() => Promise<void>) | undefined;
    let release2: (() => Promise<void>) | undefined;
    const originalSubscribe = f.safety.subscribe;
    f.safety.subscribe = (changed) => {
      const release = originalSubscribe(changed);
      if (holdActive) waiting.resolve();
      return release;
    };
    const savedPath = Object.getOwnPropertyDescriptor(process.env, "PATH");
    try {
      process.env.PATH = `${f.bin}:/usr/bin:/bin`;
      const bridge: BackendBridge = {
        emit() {},
        admissionSafety: f.safety,
        inputSafety: f.collector,
        async requestPermission(req) {
          requests.push(req);
          return { behavior: "allow" };
        },
      };
      const turn = {
        ...createTurnContext(),
        bridge,
        signal: f.controller.signal,
        commandPolicy: {
          hash: "odysseus-policy-v1",
          deny: [],
          confirm: [],
          // Standing rule would have allowed before sibling taint, so showing a fresh card
          // proves the call saw the settled taint state after its first wait.
          outwardAllow: OUTWARD_ALLOW,
          taint: () => f.writes.taint("voyage", "ithaca"),
        },
      };
      const id = `pi-pre-wait-${mode}`;
      const input = { command: PUSH_COMMAND };

      // Hold sibling 1 BEFORE Pi's first wait begins.
      holdActive = true;
      release1 = await f.holdSibling();
      expect(f.state().reasons).toContain("recording_pending");

      if (mode === "in-process") {
        const gate = createPermissionGate({
          turn,
          allowedTools: new Set(["bash"]),
          confirmPatterns: [],
        });
        let handler: ((event: unknown) => Promise<{ block?: boolean } | undefined>) | undefined;
        (typeof gate === "function" ? gate : gate.factory)({
          on(name: string, callback: unknown) {
            if (name === "tool_call") handler = callback as typeof handler;
          },
        } as never);
        const gateCall = handler!({ toolName: "bash", toolCallId: id, input });
        await Promise.race([gateCall, waiting.promise]);
        expect(requests, "PI_NO_CARD_BEFORE_SETTLEMENT").toHaveLength(0);

        holdActive = false;
        const finish1 = release1;
        release1 = undefined;
        await finish1();

        const gateResult = await gateCall;
        expect(gateResult, "PI_INITIAL_BASELINE_COMMIT_ALLOWS").toBeUndefined();
        expect(
          requests.map((r) => r.kind),
          "PI_FRESH_CARD_SHOWN_AFTER_SETTLEMENT",
        ).toEqual(["command"]);

        // Also exercise the final commit site with a second sibling under the bash lock.
        waiting = Promise.withResolvers<void>();
        const tool = bashTool(
          createBrainToolKit({
            brain: createBrainAccess(f.root),
            turn,
            exec: {},
            lock: {
              async withKey(_key, body) {
                holdActive = true;
                release2 = await holdSiblingEvidence(
                  writer2,
                  writes2,
                  "voyage",
                  f.bindingId,
                  "ithaca",
                );
                return body();
              },
            },
          }),
        );
        const execCall = tool.execute(id, input, f.controller.signal, undefined, {} as never);
        await Promise.race([execCall, waiting.promise]);
        holdActive = false;
        const finish2 = release2!;
        release2 = undefined;
        await finish2();
        await execCall;
        expect(f.executed(), "PI_IN_PROCESS_FINAL_COMMIT_EXECUTED").toBe(true);
      } else {
        const context = {
          brainPath: f.root,
          turn,
          live() {},
          grants: new Map(),
          releases: new Map(),
          admitTool() {},
          autonomous: false,
          workerSandbox: undefined,
          allowedTools: new Set(["bash"]),
          confirmPatterns: [],
          workerLock: {
            async acquire() {
              return () => {};
            },
          },
          executed: () => ({ name: "bash", lock: false, host: false, phases: new Set() }),
        } as unknown as PiWorkerRpcContext;
        const dispatch = createPiWorkerRpcDispatcher(context);
        try {
          const permCall = dispatch({
            type: "rpc",
            id: 1,
            method: "permission",
            toolName: "bash",
            toolCallId: id,
            input,
          });
          await Promise.race([permCall, waiting.promise]);
          expect(requests, "PI_RPC_NO_CARD_BEFORE_SETTLEMENT").toHaveLength(0);

          holdActive = false;
          const finish1 = release1;
          release1 = undefined;
          await finish1();

          const permResult = await permCall;
          expect(permResult, "PI_RPC_INITIAL_BASELINE_ALLOWS").toEqual({ behavior: "allow" });
          expect(
            requests.map((r) => r.kind),
            "PI_RPC_FRESH_CARD_SHOWN_AFTER_SETTLEMENT",
          ).toEqual(["command"]);

          await dispatch({
            type: "rpc",
            id: 2,
            method: "lock",
            toolName: "bash",
            toolCallId: id,
            input: { key: bashLockKey(PUSH_COMMAND) },
          });

          // Exercise the final RPC admission commit site with a second sibling pending.
          waiting = Promise.withResolvers<void>();
          holdActive = true;
          release2 = await holdSiblingEvidence(writer2, writes2, "voyage", f.bindingId, "ithaca");
          const admitCall = dispatch({
            type: "rpc",
            id: 3,
            method: "admission",
            toolName: "bash",
            toolCallId: id,
            input,
          });
          await Promise.race([admitCall, waiting.promise]);
          holdActive = false;
          const finish2 = release2;
          release2 = undefined;
          await finish2();

          expect(await admitCall, "PI_RPC_FINAL_COMMIT_ALLOWS").toEqual({ ok: true });
          await f.runGitOracle();
          expect(f.executed(), "PI_RPC_FINAL_COMMIT_EXECUTED").toBe(true);
        } finally {
          for (const release of context.releases.values()) release();
        }
      }
    } finally {
      f.safety.subscribe = originalSubscribe;
      if (savedPath) Object.defineProperty(process.env, "PATH", savedPath);
      else delete process.env.PATH;
      await release1?.();
      await release2?.();
      await writer2.close();
      await f.close();
    }
  });
}

for (const backend of ["claude-cached-card", "pi-post-card"] as const) {
  for (const invalidation of [
    "non-awaited-revision",
    "authority",
    "policy",
    "trust",
    "scope",
  ] as const) {
    test(`${backend}: ${invalidation} still invalidates approval`, async () => {
      const f = await createFixture();
      const waiting = Promise.withResolvers<void>();
      let holdActive = false;
      let releaseSibling: (() => Promise<void>) | undefined;
      const originalSubscribe = f.safety.subscribe;
      f.safety.subscribe = (changed) => {
        const release = originalSubscribe(changed);
        if (holdActive) waiting.resolve();
        return release;
      };
      const savedPath = Object.getOwnPropertyDescriptor(process.env, "PATH");
      try {
        const applyInvalidation = async () => {
          if (invalidation === "non-awaited-revision") await f.add("independent-non-awaited");
          else if (invalidation === "authority") f.revokeAuthority();
          else if (invalidation === "policy") f.changePolicy();
          else if (invalidation === "trust") f.changeTrust();
          else f.changeScope();
        };

        if (backend === "claude-cached-card") {
          const bridge: BackendBridge = {
            emit() {},
            admissionSafety: f.safety,
            inputSafety: f.collector,
            requestPermission: async () => ({ behavior: "allow" }),
          };
          const wiring = createPermissionWiring({
            req: {
              prompt: "Push the harbour log",
              bridge,
              signal: f.controller.signal,
              workerSandbox: {
                brain: f.root,
                profile: "governed",
                commandPolicy: {
                  hash: "odysseus-policy-v1",
                  deny: [],
                  confirm: [],
                  outwardAllow: [],
                  taint: () => f.writes.taint("voyage", "ithaca"),
                },
              } as never,
            },
            allowedTools: [],
            confirmPatterns: [],
            brainPath: f.root,
            turnLock: {
              async acquireForTool() {
                return { ok: true };
              },
              releaseForTool() {},
            } as never,
            childEnv: {},
            log() {},
          });
          const hook = wiring.hooks!.PreToolUse!.find(
            (group) => group.matcher === MUTATING_TOOL_MATCHER,
          )!.hooks[0]!;
          const id = `claude-invalid-${invalidation}`;
          const input = { command: PUSH_COMMAND };
          expect(
            await hook(
              {
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                tool_input: input,
                tool_use_id: id,
              } as never,
              id,
              { signal: f.controller.signal },
            ),
          ).toEqual({ continue: true });

          if (invalidation === "non-awaited-revision") {
            // Completed BEFORE the wait begins, followed by an awaited sibling.
            await applyInvalidation();
          }
          holdActive = true;
          releaseSibling = await f.holdSibling();
          const call = wiring.canUseTool!("Bash", input, {
            toolUseID: id,
            signal: f.controller.signal,
          } as never);
          await Promise.race([call, waiting.promise]);
          if (invalidation !== "non-awaited-revision") {
            await applyInvalidation();
          }
          holdActive = false;
          const finish = releaseSibling;
          releaseSibling = undefined;
          await finish();

          const result = await call;
          expect(result, `CLAUDE_INVALIDATES_${invalidation}`).toEqual({
            behavior: "deny",
            message: STALE_SAFETY_ADMISSION,
          });
          expect(f.executed()).toBe(false);
        } else {
          process.env.PATH = `${f.bin}:/usr/bin:/bin`;
          const bridge: BackendBridge = {
            emit() {},
            admissionSafety: f.safety,
            inputSafety: f.collector,
            requestPermission: async () => ({ behavior: "allow" }),
          };
          const turn = {
            ...createTurnContext(),
            bridge,
            signal: f.controller.signal,
            commandPolicy: {
              hash: "odysseus-policy-v1",
              deny: [],
              confirm: [],
              outwardAllow: [],
              taint: () => f.writes.taint("voyage", "ithaca"),
            },
          };
          const gate = createPermissionGate({
            turn,
            allowedTools: new Set(["bash"]),
            confirmPatterns: [],
          });
          let handler: ((event: unknown) => Promise<{ block?: boolean } | undefined>) | undefined;
          (typeof gate === "function" ? gate : gate.factory)({
            on(name: string, callback: unknown) {
              if (name === "tool_call") handler = callback as typeof handler;
            },
          } as never);
          const id = `pi-invalid-${invalidation}`;
          const input = { command: PUSH_COMMAND };

          // Start with a pre-existing sibling so Pi exercises its post-settlement baseline.
          holdActive = true;
          releaseSibling = await f.holdSibling();
          const gateCall = handler!({ toolName: "bash", toolCallId: id, input });
          await Promise.race([gateCall, waiting.promise]);
          holdActive = false;
          const finish = releaseSibling;
          releaseSibling = undefined;
          await finish();
          expect(await gateCall).toBeUndefined();

          // Now invalidate AFTER the fresh card was accepted, before final bash execution.
          let refused: unknown;
          const tool = bashTool(
            createBrainToolKit({
              brain: createBrainAccess(f.root),
              turn,
              exec: {},
              lock: {
                async withKey(_key, body) {
                  await applyInvalidation();
                  return body();
                },
              },
            }),
          );
          try {
            await tool.execute(id, input, f.controller.signal, undefined, {} as never);
          } catch (error) {
            refused = error;
          }
          expect(String(refused), `PI_INVALIDATES_${invalidation}`).toContain(
            STALE_SAFETY_ADMISSION,
          );
          expect(f.executed()).toBe(false);
        }
      } finally {
        f.safety.subscribe = originalSubscribe;
        if (savedPath) Object.defineProperty(process.env, "PATH", savedPath);
        else delete process.env.PATH;
        await releaseSibling?.();
        await f.close();
      }
    });
  }
}

for (const mode of ["claude-cached-card", "pi-initial-wait"] as const) {
  test(`${mode}: evidence still pending at the unchanged deadline refuses without dispatch`, async () => {
    const f = await createFixture();
    let releaseSibling: (() => Promise<void>) | undefined;
    try {
      const bridge: BackendBridge = {
        emit() {},
        admissionSafety: f.safety,
        inputSafety: f.collector,
        requestPermission: async () => ({ behavior: "allow" }),
      };
      if (mode === "claude-cached-card") {
        const wiring = createPermissionWiring({
          req: {
            prompt: "Push the harbour log",
            bridge,
            signal: f.controller.signal,
            workerSandbox: {
              brain: f.root,
              profile: "governed",
              commandPolicy: {
                hash: "odysseus-policy-v1",
                deny: [],
                confirm: [],
                outwardAllow: [],
                taint: () => f.writes.taint("voyage", "ithaca"),
              },
            } as never,
          },
          allowedTools: [],
          confirmPatterns: [],
          brainPath: f.root,
          turnLock: {
            async acquireForTool() {
              return { ok: true };
            },
            releaseForTool() {},
          } as never,
          childEnv: {},
          log() {},
        });
        const hook = wiring.hooks!.PreToolUse!.find(
          (group) => group.matcher === MUTATING_TOOL_MATCHER,
        )!.hooks[0]!;
        const id = "claude-deadline-refusal";
        const input = { command: PUSH_COMMAND };
        expect(
          await hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: input,
              tool_use_id: id,
            } as never,
            id,
            { signal: f.controller.signal },
          ),
        ).toEqual({ continue: true });

        releaseSibling = await f.holdSibling();
        const startedAt = performance.now();
        const result = await wiring.canUseTool!("Bash", input, {
          toolUseID: id,
          signal: f.controller.signal,
        } as never);
        const elapsedMs = performance.now() - startedAt;
        expect(elapsedMs, "CLAUDE_WAITED_UNTIL_DEADLINE").toBeGreaterThanOrEqual(1800);
        expect(result, "CLAUDE_DEADLINE_REFUSES").toEqual({
          behavior: "deny",
          message: STALE_SAFETY_ADMISSION,
        });
      } else {
        const requests: PermissionRequest[] = [];
        const turn = {
          ...createTurnContext(),
          bridge: {
            ...bridge,
            async requestPermission(req: PermissionRequest) {
              requests.push(req);
              return { behavior: "allow" as const };
            },
          },
          signal: f.controller.signal,
          commandPolicy: {
            hash: "odysseus-policy-v1",
            deny: [],
            confirm: [],
            outwardAllow: [],
            taint: () => f.writes.taint("voyage", "ithaca"),
          },
        };
        const gate = createPermissionGate({
          turn,
          allowedTools: new Set(["bash"]),
          confirmPatterns: [],
        });
        let handler:
          | ((event: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>)
          | undefined;
        (typeof gate === "function" ? gate : gate.factory)({
          on(name: string, callback: unknown) {
            if (name === "tool_call") handler = callback as typeof handler;
          },
        } as never);
        releaseSibling = await f.holdSibling();
        const startedAt = performance.now();
        const result = await handler!({
          toolName: "bash",
          toolCallId: "pi-deadline-refusal",
          input: { command: PUSH_COMMAND },
        });
        const elapsedMs = performance.now() - startedAt;
        expect(elapsedMs, "PI_WAITED_UNTIL_DEADLINE").toBeGreaterThanOrEqual(1800);
        expect(result, "PI_DEADLINE_REFUSES").toEqual({
          block: true,
          reason: STALE_SAFETY_ADMISSION,
        });
        expect(requests).toHaveLength(0);
      }
      expect(f.executed()).toBe(false);
    } finally {
      await releaseSibling?.();
      await f.close();
    }
  });
}

test("Claude PreToolUse fenced hook waits for pre-existing sibling evidence, shows fresh card after settlement, and dispatches", async () => {
  const f = await createFixture();
  const requests: PermissionRequest[] = [];
  const waiting = Promise.withResolvers<void>();
  let holdActive = false;
  let settle: (() => Promise<void>) | undefined;
  const originalSubscribe = f.safety.subscribe;
  f.safety.subscribe = (changed) => {
    const release = originalSubscribe(changed);
    if (holdActive) waiting.resolve();
    return release;
  };
  try {
    const bridge: BackendBridge = {
      emit() {},
      admissionSafety: f.safety,
      inputSafety: f.collector,
      async requestPermission(req) {
        requests.push(req);
        return { behavior: "allow" };
      },
    };
    const wiring = createPermissionWiring({
      req: {
        prompt: "Push the harbour log",
        bridge,
        signal: f.controller.signal,
        workerSandbox: {
          brain: f.root,
          profile: "governed",
          commandPolicy: {
            hash: "odysseus-policy-v1",
            deny: [],
            confirm: [],
            outwardAllow: OUTWARD_ALLOW,
            taint: () => f.writes.taint("voyage", "ithaca"),
          },
        } as never,
      },
      allowedTools: ["Bash"],
      confirmPatterns: [],
      brainPath: f.root,
      turnLock: {
        async acquireForTool() {
          return { ok: true };
        },
        releaseForTool() {},
      } as never,
      childEnv: {},
      log() {},
    });
    const hook = wiring.hooks!.PreToolUse!.find((group) => group.matcher === MUTATING_TOOL_MATCHER)!
      .hooks[0]!;
    const id = "claude-pre-wait-fenced-1";
    const input = { command: PUSH_COMMAND };

    holdActive = true;
    settle = await f.holdSibling();
    const hookCall = hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: input,
        tool_use_id: id,
      } as never,
      id,
      { signal: f.controller.signal },
    );
    await Promise.race([hookCall, waiting.promise]);
    expect(requests, "CLAUDE_FENCED_NO_CARD_BEFORE_SETTLEMENT").toHaveLength(0);

    holdActive = false;
    const finish = settle;
    settle = undefined;
    await finish();

    const preResult = await hookCall;
    expect(preResult, "CLAUDE_FENCED_PRE_WAIT_SETTLED_ALLOW").toEqual({ continue: true });
    expect(
      requests.map((r) => r.kind),
      "CLAUDE_FENCED_FRESH_CARD_AFTER_SETTLEMENT",
    ).toEqual(["command"]);
    await f.runGitOracle();
    expect(f.executed(), "CLAUDE_FENCED_PRE_WAIT_EXECUTED").toBe(true);
  } finally {
    f.safety.subscribe = originalSubscribe;
    await settle?.();
    await f.close();
  }
});

test("tainted recipient rejected by final policy never dispatches after sibling settlement", async () => {
  const f = await createFixture();
  const held = await prepareHeldWriter(f.db, "voyage", f.bindingId, "ithaca");
  const waiting = Promise.withResolvers<void>();
  let holdActive = false;
  const originalSubscribe = f.safety.subscribe;
  f.safety.subscribe = (changed) => {
    const release = originalSubscribe(changed);
    if (holdActive) waiting.resolve();
    return release;
  };
  try {
    // 1. Standing-rule outward.allow in Claude rejects dispatch once sibling taint settles.
    const bridge: BackendBridge = {
      emit() {},
      admissionSafety: f.safety,
      inputSafety: {
        ...f.collector,
        async prepareDispatch(id) {
          const ticket = await f.collector.prepareDispatch!(id);
          holdActive = true;
          held.reserve("ithaca-tainted-standing");
          return ticket;
        },
      },
      requestPermission: async () => ({ behavior: "allow" }),
    };
    const wiring = createPermissionWiring({
      req: {
        prompt: "Push the harbour log",
        bridge,
        signal: f.controller.signal,
        workerSandbox: {
          brain: f.root,
          profile: "governed",
          commandPolicy: {
            hash: "odysseus-policy-v1",
            deny: [],
            confirm: [],
            outwardAllow: OUTWARD_ALLOW,
            taint: () => f.writes.taint("voyage", "ithaca"),
          },
        } as never,
      },
      allowedTools: [],
      confirmPatterns: [],
      brainPath: f.root,
      turnLock: {
        async acquireForTool() {
          return { ok: true };
        },
        releaseForTool() {},
      } as never,
      childEnv: {},
      log() {},
    });
    const call = wiring.canUseTool!("Bash", { command: PUSH_COMMAND }, {
      toolUseID: "tainted-standing-refusal",
      signal: f.controller.signal,
    } as never);
    await Promise.race([call, waiting.promise]);
    holdActive = false;
    await held.release();
    expect(await call, "TAINTED_STANDING_RECIPIENT_REJECTED").toEqual({
      behavior: "deny",
      message: STALE_SAFETY_ADMISSION,
    });
    expect(f.executed()).toBe(false);

    // 2. Real loopback egress proxy rejects a tainted recipient not allowed by final policy.
    const hits: string[] = [];
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        hits.push(new URL(req.url).pathname);
        return new Response("Ithaca");
      },
    });
    const proxy = await prepareTurnEgress({
      policy: resolveGovernancePolicy({
        schema_version: 1,
        taint: { egress: { allow: ["127.0.0.1"] } },
      }),
      bridge: {
        emit() {},
        admissionSafety: f.safety,
        requestPermission: async () => ({ behavior: "allow" }),
      },
      controller: f.controller,
      turnId: "voyage",
      sessionId: () => "ithaca",
      model: () => null,
      profile: "governed",
      origin: "voice",
      governanceDb: f.db,
      governanceWrites: f.writes,
      record: (event) => f.writes.record(event),
    });
    try {
      const target = new URL("/suitors-endpoint", origin.url);
      target.hostname = "localhost";
      expect(await httpGet(proxy.socketPath, target.href), "TAINTED_PROXY_RECIPIENT_403").toBe(403);
      await proxy.settled();
      expect(hits, "TAINTED_PROXY_RECIPIENT_NEVER_DISPATCHES").toEqual([]);
      const events = queryGovernanceEvents(f.db, { kinds: ["egress_connection"], limit: 10 });
      expect(events.some((e) => e.payload.reason === "taint_not_allowed")).toBe(true);
    } finally {
      proxy.stop();
      await proxy.settled();
      origin.stop(true);
    }
  } finally {
    f.safety.subscribe = originalSubscribe;
    await held.close();
    await f.close();
  }
});
