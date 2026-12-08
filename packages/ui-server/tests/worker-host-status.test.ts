/**
 * The server learns at boot whether its host can run agent workers, and
 * keeps reporting the latest real probe (#1632). A failure never refuses the
 * boot, and nothing here admits a turn: every turn runs its own probe, which
 * re-records the outcome (worker-host-gate.test.ts proves the turn half).
 */
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { prepareWorkerSandbox } from "../../host-runtime/src/server/worker-launcher.js";
import { mockQualifiedIdentityHelper } from "./helpers/qualified-identity-helper";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openSqliteWriter } from "../src/db/write-worker.js";
import {
  WorkerStateError,
  workerHostBoundary,
  type WorkerHostProbe,
} from "@schlessera/brain-host-runtime/internal";
import type { SystemStatus, WorkerHostStatus } from "@schlessera/brain-ui-sdk/protocol";

import * as nativeLeases from "../src/brain/native-brain-leases.js";
import * as startup from "../../host-runtime/src/server/worker-startup-view.js";
import { hostExecution } from "../src/brain/host-boundary";
import { createRuntimeStatus } from "../src/activity/runtime-status";
import { INBOX_DISPATCH_FIXTURE } from "../src/inbox/dispatch-fixture";
import { createRecordingObservability } from "../src/observability/index";
import { createTestApp } from "./helpers/test-app";

const FRESH_PROC =
  "the kernel refused the worker a fresh /proc because the parent /proc has masked or covered paths;" +
  " in Docker, run the container with --security-opt systempaths=unconfined";

let probe: ReturnType<typeof spyOn<typeof workerHostBoundary, "probe">> | undefined;
afterEach(() => {
  probe?.mockRestore();
  probe = undefined;
});
function probeAnswers(...answers: WorkerHostProbe[]) {
  let i = 0;
  probe = spyOn(workerHostBoundary, "probe").mockImplementation(
    () => answers[Math.min(i++, answers.length - 1)]!,
  );
  return probe;
}
// Copied fixture brains are never managed native storage: status reports turn egress off,
// and every governed and strict turn on such a brain is refused (#1665, #3314).
// Admission still walks on every host; launch diagnostics are live (#4301).
const STATE_BOUNDARY = expect.objectContaining({ mode: "walk" });
const UNMANAGED_EGRESS = {
  active: false,
  detail: expect.stringContaining("every governed and strict turn is refused"),
};
const workerHostOf = async (response: Response) =>
  ((await response.json()) as SystemStatus).runtime?.workerHost;
let helper: ReturnType<typeof mockQualifiedIdentityHelper> | undefined;
afterEach(() => {
  helper?.restore();
  helper = undefined;
});
function qualifiedHelper() {
  helper = mockQualifiedIdentityHelper();
  return helper.path;
}

// The server's uid is faked for every test, non-root unless a test says
// otherwise, so the exact status shapes below hold under any test runner uid.
let uids: Array<{ mockRestore(): void }> = [];
function runAs(uid: number, euid = uid) {
  for (const spy of uids) spy.mockRestore();
  uids = [
    spyOn(process, "getuid").mockReturnValue(uid),
    spyOn(process, "geteuid").mockReturnValue(euid),
  ];
}
let nativeOwnership: ReturnType<typeof spyOn<typeof nativeLeases, "createNativeBrainLeaseManager">>;
let maintenanceProbe: ReturnType<typeof spyOn<typeof hostExecution, "maintenanceProbe">>;
// This file characterizes status/uid observations with synthetic OS identity.
// Do not apply that identity to a real filesystem admission; actual native
// maintenance qualification and busy recovery are proved in runtime tests.
beforeEach(() => {
  nativeOwnership = spyOn(nativeLeases, "createNativeBrainLeaseManager").mockImplementation(
    async (client) => {
      const db = new Database(":memory:"),
        writer = openSqliteWriter(db);
      return {
        client,
        writer,
        async recoverDeadOwners() {
          return {
            released: [],
            retainedLive: 0,
            retainedUnverifiable: 0,
            unknown: [],
            retainedPool: 0,
          };
        },
        async close() {
          await writer.close();
          db.close();
        },
      };
    },
  );
  runAs(1000);
  maintenanceProbe = spyOn(hostExecution, "maintenanceProbe").mockReturnValue({ ok: true });
});
afterEach(() => {
  maintenanceProbe.mockRestore();
  nativeOwnership.mockRestore();
});
afterEach(() => {
  for (const spy of uids) spy.mockRestore();
  uids = [];
});

describe("boot probe", () => {
  test("a failing host boots anyway, logs the named requirement once, and /api/status reports it", async () => {
    const spy = probeAnswers({ ok: false, requirement: FRESH_PROC });
    const observability = createRecordingObservability();
    const t = await createTestApp({ appOptions: { observability } });
    try {
      // Only the ordinary mode: autonomous work is not enabled.
      expect(spy.mock.calls.map(([, options]) => options)).toEqual([
        { restricted: false, stateBytes: 64 * 1024 * 1024, turnTempBytes: 256 * 1024 * 1024 },
      ]);
      const workerHost = await workerHostOf(await t.fetch("/api/status"));
      expect(workerHost).toEqual({
        ordinary: {
          available: false,
          requirement: FRESH_PROC,
          trigger: "boot",
          checkedAt: expect.any(String),
        },
        // #1648: governed cannot run either, and with no turn able to change the brain its code stays on the host.
        governed: {
          available: false,
          reason: "worker_host_unavailable",
          detail: FRESH_PROC,
          hostExecution: "worker",
          profile: "strict",
          protectedPaths: expect.any(Array),
          identity: "shared_uid",
          configurationView: "startup",
          egress: UNMANAGED_EGRESS,
          stateBoundary: STATE_BOUNDARY,
        },
        limits: expect.any(Object),
      });
      const warnings = observability.logs
        .find({ severity: "WARN" })
        .filter((log) => String(log.body).includes(FRESH_PROC));
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]!.body)).toContain("The server keeps running");
      // The rest of the app is usable.
      expect((await t.fetch("/api/health")).status).toBe(200);
    } finally {
      await t.teardown();
    }
  });

  test("a passing host reports the worker boundary available", async () => {
    probeAnswers({ ok: true });
    const t = await createTestApp();
    try {
      const workerHost = await workerHostOf(await t.fetch("/api/status"));
      expect(workerHost).toEqual({
        ordinary: { available: true, trigger: "boot", checkedAt: expect.any(String) },
        governed: {
          available: true,
          hostExecution: "worker",
          profile: "governed",
          protectedPaths: expect.any(Array),
          identity: "shared_uid",
          configurationView: "live",
          egress: UNMANAGED_EGRESS,
          stateBoundary: STATE_BOUNDARY,
        },
        limits: expect.any(Object),
      });
    } finally {
      await t.teardown();
    }
  });

  test("worker-host status says whether governed and strict turns run on the turn egress proxy (#1665)", async () => {
    probeAnswers({ ok: true });
    const t = await createTestApp();
    try {
      expect(
        (await workerHostOf(await t.fetch("/api/status")))?.governed?.egress,
        "TURN_EGRESS_STATUS_UNMANAGED_INACTIVE",
      ).toEqual(UNMANAGED_EGRESS);
      const managed = spyOn(startup, "hasManagedNativeStorage").mockReturnValue(true);
      try {
        const checked = (await (
          await t.fetch("/api/status/worker-host", { method: "POST" })
        ).json()) as WorkerHostStatus;
        expect(checked.governed?.egress, "TURN_EGRESS_STATUS_MANAGED_ACTIVE").toEqual({
          active: true,
          detail: expect.stringContaining(
            "Governed and strict Claude and pi turns run on their own turn egress proxy",
          ),
        });
      } finally {
        managed.mockRestore();
      }
    } finally {
      await t.teardown();
    }
  });

  test("with autonomous work enabled, boot also probes the restricted envelope", async () => {
    const spy = probeAnswers(
      { ok: true },
      { ok: false, requirement: "a private network namespace with only loopback failed" },
    );
    const t = await createTestApp({
      env: { BRAIN_UI_AUTONOMOUS_TURNS_PER_DAY: "100" },
      appOptions: { [INBOX_DISPATCH_FIXTURE]: { select: async () => null } } as never,
    });
    try {
      expect(spy.mock.calls.map(([, options]) => options)).toEqual([
        { restricted: false, stateBytes: 64 * 1024 * 1024, turnTempBytes: 256 * 1024 * 1024 },
        { restricted: true, stateBytes: 64 * 1024 * 1024, turnTempBytes: 256 * 1024 * 1024 },
      ]);
      const workerHost = await workerHostOf(await t.fetch("/api/status"));
      expect(workerHost?.ordinary).toMatchObject({ available: true, trigger: "boot" });
      expect(workerHost?.restricted).toMatchObject({
        available: false,
        requirement: "a private network namespace with only loopback failed",
      });
    } finally {
      await t.teardown();
    }
  });
});

describe("worker resource limits (#1660)", () => {
  test("/api/status reports the limits each worker runs under and why the others are absent; absent ones warn once", async () => {
    probeAnswers({ ok: true });
    const observability = createRecordingObservability();
    const t = await createTestApp({
      env: {
        BRAIN_UI_WORKER_LIMITS: "processes=2048,data=2GiB,file_size=1GiB,open_files=512,cgroup=off",
      },
      appOptions: { observability },
    });
    try {
      const limits = (await workerHostOf(await t.fetch("/api/status")))?.limits;
      expect(limits).toEqual({
        enforced: [
          { limit: "processes", source: "rlimit", value: 2048 },
          { limit: "data", source: "rlimit", value: 2 * 1024 ** 3 },
          { limit: "file_size", source: "rlimit", value: 1024 ** 3 },
          { limit: "open_files", source: "rlimit", value: 512 },
        ],
        absent: (["memory", "pids", "cpu"] as const).map((limit) => ({
          limit,
          source: "cgroup" as const,
          reason: "turned off by the host (cgroup=off)",
        })),
      });
      // The operator turned the cgroup off: that is stated, not warned about.
      expect(
        observability.logs
          .find({ severity: "WARN" })
          .filter((log) => String(log.body).includes("is not enforced")),
      ).toEqual([]);
      // Check again re-reads them with the probe.
      const checked = (await (
        await t.fetch("/api/status/worker-host", { method: "POST" })
      ).json()) as WorkerHostStatus;
      expect(checked.limits).toEqual(limits);
    } finally {
      await t.teardown();
    }
  });

  test("a malformed configuration reports every limit absent, naming the entry", async () => {
    probeAnswers({ ok: true });
    const t = await createTestApp({ env: { BRAIN_UI_WORKER_LIMITS: "memory=lots" } });
    try {
      const limits = (await workerHostOf(await t.fetch("/api/status")))?.limits;
      expect(limits?.enforced).toEqual([]);
      expect(limits?.absent).toHaveLength(7);
      for (const entry of limits!.absent)
        expect(entry.reason).toBe(
          "BRAIN_UI_WORKER_LIMITS is malformed: memory=lots is not a size such as 8GiB",
        );
    } finally {
      await t.teardown();
    }
  });
});

describe("Check again", () => {
  test("re-runs the real probe and records what it found, in both directions", async () => {
    const spy = probeAnswers(
      { ok: false, requirement: FRESH_PROC },
      { ok: true },
      { ok: false, requirement: "bubblewrap is missing" },
    );
    const t = await createTestApp();
    try {
      const fixed = await t.fetch("/api/status/worker-host", { method: "POST" });
      expect(fixed.status).toBe(200);
      expect((await fixed.json()) as WorkerHostStatus).toEqual({
        ordinary: { available: true, trigger: "check", checkedAt: expect.any(String) },
        governed: {
          available: true,
          hostExecution: "worker",
          profile: "governed",
          protectedPaths: expect.any(Array),
          identity: "shared_uid",
          configurationView: "live",
          egress: UNMANAGED_EGRESS,
          stateBoundary: STATE_BOUNDARY,
        },
        limits: expect.any(Object),
      });
      expect(spy).toHaveBeenCalledTimes(2);
      // A pass is not cached: the next check probes again.
      const broken = (await (
        await t.fetch("/api/status/worker-host", { method: "POST" })
      ).json()) as WorkerHostStatus;
      expect(broken.ordinary).toMatchObject({
        available: false,
        requirement: "bubblewrap is missing",
        trigger: "check",
      });
      expect(broken.governed).toMatchObject({
        available: false,
        reason: "worker_host_unavailable",
        detail: "bubblewrap is missing",
      });
      expect(spy).toHaveBeenCalledTimes(3);
      expect(await workerHostOf(await t.fetch("/api/status"))).toEqual(broken);
    } finally {
      await t.teardown();
    }
  });

  test("is behind the auth guard", async () => {
    const spy = probeAnswers({ ok: true });
    const t = await createTestApp({
      env: { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-fixture-user" },
    });
    try {
      // createTestApp forces AUTH_MODE=none before the env overrides apply,
      // so this app authenticates through the proxy header.
      expect((await t.fetch("/api/status/worker-host", { method: "POST" })).status).toBe(401);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      await t.teardown();
    }
  });
});

describe("recorded outcome", () => {
  test("re-records every probe, logging only the first outcome and each change", () => {
    const observability = createRecordingObservability();
    const runtime = createRuntimeStatus(undefined, observability.logger("activity"));
    expect(runtime.snapshot().workerHost).toBeUndefined();
    runtime.recordWorkerHost("ordinary", { ok: false, requirement: FRESH_PROC }, "boot");
    runtime.recordWorkerHost("ordinary", { ok: false, requirement: FRESH_PROC }, "turn");
    runtime.recordWorkerHost("ordinary", { ok: false, requirement: FRESH_PROC }, "turn");
    expect(runtime.snapshot().workerHost?.ordinary).toMatchObject({
      available: false,
      trigger: "turn",
    });
    expect(observability.logs.find({ severity: "WARN" })).toHaveLength(1);
    runtime.recordWorkerHost("ordinary", { ok: true }, "turn");
    expect(runtime.snapshot().workerHost?.ordinary).toMatchObject({
      available: true,
      trigger: "turn",
    });
    expect(observability.logs.find({ severity: "INFO" })).toHaveLength(1);
    runtime.recordWorkerHost(
      "ordinary",
      { ok: false, requirement: "bubblewrap is missing" },
      "turn",
    );
    expect(observability.logs.find({ severity: "WARN" })).toHaveLength(2);
  });
});

describe("a root-run server (#1638)", () => {
  // The worker host probe is stubbed, so nothing here runs as root.
  const KEEPS = "can read root-owned files and connect to root-owned and abstract Unix sockets";
  const rootWarnings = (observability: ReturnType<typeof createRecordingObservability>) =>
    observability.logs
      .find({ severity: "WARN" })
      .filter((log) => String(log.body).includes("runs as root"));

  test("boots, warns once in the log, and keeps the warning on /api/status and through Check again", async () => {
    probeAnswers({ ok: true });
    runAs(0);
    const observability = createRecordingObservability();
    const t = await createTestApp({ appOptions: { observability } });
    try {
      expect((await t.fetch("/api/health")).status).toBe(200);
      const warnings = rootWarnings(observability);
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]!.body)).toContain(KEEPS);
      const workerHost = await workerHostOf(await t.fetch("/api/status"));
      expect(workerHost?.rootServer).toEqual({ warning: String(warnings[0]!.body) });
      expect(workerHost?.ordinary).toMatchObject({ available: true, trigger: "boot" });
      const checked = (await (
        await t.fetch("/api/status/worker-host", { method: "POST" })
      ).json()) as WorkerHostStatus;
      expect(checked.rootServer?.warning).toContain(KEEPS);
      expect(rootWarnings(observability)).toHaveLength(1);
    } finally {
      await t.teardown();
    }
  });

  test("an effective uid of 0 is enough", async () => {
    probeAnswers({ ok: true });
    runAs(1000, 0);
    const t = await createTestApp();
    try {
      expect((await workerHostOf(await t.fetch("/api/status")))?.rootServer?.warning).toContain(
        KEEPS,
      );
    } finally {
      await t.teardown();
    }
  });

  test("a non-root server reports no root warning", async () => {
    probeAnswers({ ok: true });
    runAs(1000);
    const observability = createRecordingObservability();
    const t = await createTestApp({ appOptions: { observability } });
    try {
      expect((await workerHostOf(await t.fetch("/api/status")))?.rootServer).toBeUndefined();
      expect(rootWarnings(observability)).toHaveLength(0);
    } finally {
      await t.teardown();
    }
  });
});

describe("maintenance resource refusals (#1778)", () => {
  test.each(["worker_state_busy", "worker_state_exceeded"] as const)(
    "a named %s maintenance refusal keeps boot and status available without host fallback",
    async (errorClass) => {
      probeAnswers({ ok: true });
      const detail =
        errorClass === "worker_state_exceeded"
          ? "Complete immutable startup inputs exceed available storage; nothing ran."
          : "Maintenance temporary storage is busy; nothing ran.";
      maintenanceProbe.mockImplementation(() => {
        throw new WorkerStateError(errorClass, detail);
      });
      const t = await createTestApp();
      try {
        expect((await t.fetch("/api/health")).status, "RESOURCE_REFUSAL_DOES_NOT_CRASH_BOOT").toBe(
          200,
        );
        const status = await t.fetch("/api/status");
        expect(status.status, "RESOURCE_REFUSAL_DOES_NOT_CRASH_STATUS").toBe(200);
        expect(
          (await workerHostOf(status))?.governed,
          "RESOURCE_REFUSAL_NEVER_SELECTS_HOST_EXECUTION",
        ).toMatchObject({
          available: false,
          reason: "worker_host_unavailable",
          detail,
          hostExecution: "worker",
        });
        maintenanceProbe.mockReturnValue({ ok: true });
        const checked = await t.fetch("/api/status/worker-host", { method: "POST" });
        expect(checked.status).toBe(200);
        expect(
          ((await checked.json()) as WorkerHostStatus).governed,
          "RESOURCE_REFUSAL_RECOVERS_WITHOUT_CACHED_FAILURE",
        ).toMatchObject({
          available: true,
          hostExecution: "worker",
        });
      } finally {
        await t.teardown();
      }
    },
  );
});

describe("qualified cross-UID identity", () => {
  test("real status routes retain the actual qualified UID without deriving it from configuration", async () => {
    const observed = probeAnswers({ ok: true, identity: "separate_uid", workerUid: 21002 });
    const t = await createTestApp({ env: { BRAIN_UI_WORKER_IDENTITY_HELPER: qualifiedHelper() } });
    try {
      const status = await workerHostOf(await t.fetch("/api/status"));
      expect(status?.ordinary, "VERIFIED_UID_REACHES_HTTP_STATUS").toMatchObject({
        available: true,
        identity: "separate_uid",
        workerUid: 21002,
      });
      expect(status?.governed, "VERIFIED_UID_REACHES_GOVERNED_STATUS").toMatchObject({
        identity: "separate_uid",
        workerUid: 21002,
      });
      const checked = (await (
        await t.fetch("/api/status/worker-host", { method: "POST" })
      ).json()) as WorkerHostStatus;
      expect(checked.governed).toMatchObject({ identity: "separate_uid", workerUid: 21002 });
      for (const [, options] of observed.mock.calls)
        expect(options?.identitySentinelDirectory, "APP_BOOT_CHECK_FILE_DB_PLACEMENT").toBe(
          dirname(t.dbPath),
        );
      expect(t.app.wsHost.identitySentinelDirectory).toBe(dirname(t.dbPath));
    } finally {
      await t.teardown();
    }
  });

  test("a configured helper with failed qualification never claims shared or verified identity", async () => {
    probeAnswers({ ok: false, requirement: "worker_identity_wrong_uid" });
    const observability = createRecordingObservability();
    const t = await createTestApp({
      env: { BRAIN_UI_WORKER_IDENTITY_HELPER: qualifiedHelper() },
      appOptions: { observability },
    });
    try {
      const status = await workerHostOf(await t.fetch("/api/status"));
      expect(status?.governed, "FAILED_HELPER_QUALIFICATION_IS_UNAVAILABLE").toMatchObject({
        available: false,
        reason: "worker_host_unavailable",
        detail: "worker_identity_wrong_uid",
      });
      expect(
        status?.governed?.identity,
        "FAILED_HELPER_HAS_NO_FABRICATED_IDENTITY",
      ).toBeUndefined();
      expect(status?.governed?.workerUid).toBeUndefined();
      const report = observability.logs
        .find({ severity: "INFO" })
        .find((log) => String(log.body).includes("the governed profile is unavailable"));
      expect(report, "FAILED_HELPER_STATUS_EXPLAINS_REFUSAL").toBeDefined();
      expect(String(report?.body), "FAILED_HELPER_NEVER_PROMISES_STRICT_FALLBACK").not.toContain(
        "turns run under strict",
      );
    } finally {
      await t.teardown();
    }
  });
});

test("memory createApp carries the exact native lease parent through boot/check and the autonomous owner context", async () => {
  const observed = probeAnswers({ ok: false, requirement: "fixture host refusal" });
  const t = await createTestApp({
    env: {
      BRAIN_UI_WORKER_IDENTITY_HELPER: qualifiedHelper(),
      BRAIN_UI_AUTONOMOUS_TURNS_PER_DAY: "100",
    },
    appOptions: {
      dbPath: ":memory:",
      [INBOX_DISPATCH_FIXTURE]: { select: async () => null },
    } as never,
  });
  try {
    const directory = dirname(process.env.BRAIN_UI_NATIVE_BRAIN_LEASE_PATH!);
    expect(t.app.wsHost.identitySentinelDirectory, "MEMORY_APP_TRUSTED_LEASE_PARENT").toBe(
      directory,
    );
    await t.fetch("/api/status/worker-host", { method: "POST" });
    expect(observed.mock.calls).toHaveLength(4);
    for (const [, options] of observed.mock.calls)
      expect(options?.identitySentinelDirectory, "MEMORY_BOOT_CHECK_BOTH_ENVELOPES").toBe(
        directory,
      );
  } finally {
    await t.teardown();
  }
});

test("invalid helper configuration stays a recorded refusal rather than crashing boot", async () => {
  const observed = probeAnswers({ ok: true });
  const t = await createTestApp({
    env: { BRAIN_UI_WORKER_IDENTITY_HELPER: "/fixture/identity-helper" },
  });
  try {
    expect((await t.fetch("/api/health")).status).toBe(200);
    expect((await workerHostOf(await t.fetch("/api/status")))?.ordinary).toMatchObject({
      available: false,
    });
    expect(observed).not.toHaveBeenCalled();
  } finally {
    await t.teardown();
  }
});

test.each(["absent", "existing", "unqualified"] as const)(
  "status and default admission agree for %s workspaces",
  async (state) => {
    probeAnswers({ ok: true });
    const t = await createTestApp({
      prepare(brain) {
        if (state === "existing") mkdirSync(join(brain, "workspaces"));
        if (state === "unqualified") symlinkSync(brain, join(brain, "workspaces"));
      },
    });
    try {
      const profile = state === "unqualified" ? "strict" : "governed";
      const admitted = prepareWorkerSandbox(t.brainPath, {
        profile: "governed",
        codeChanges: false,
      });
      expect(admitted.profile, "DEFAULT_ADMISSION_PROFILE").toBe(profile);
      expect(
        (await workerHostOf(await t.fetch("/api/status")))?.governed,
        "STATUS_DESCRIBES_THE_SAME_DEFAULT",
      ).toMatchObject({ profile, configurationView: profile === "governed" ? "live" : "startup" });
    } finally {
      await t.teardown();
    }
  },
);

test("status includes policy protected paths when workspace parents are absent", async () => {
  probeAnswers({ ok: true });
  const t = await createTestApp({
    prepare(brain) {
      mkdirSync(join(brain, "context/policies"), { recursive: true });
      writeFileSync(
        join(brain, "context/policies/governance.md"),
        "---\nschema_version: 1\nprotect: [workspaces/ithaca/protected.md]\n---\nAthena protects source.\n",
      );
    },
  });
  try {
    const admitted = prepareWorkerSandbox(t.brainPath, {
      profile: "governed",
      codeChanges: false,
      protectedPaths: ["workspaces/ithaca/protected.md"],
    });
    expect(admitted.profile).toBe("strict");
    expect(
      (await workerHostOf(await t.fetch("/api/status")))?.governed,
      "STATUS_USES_POLICY_PROTECTED_PATHS",
    ).toMatchObject({ profile: "strict", configurationView: "startup" });
  } finally {
    await t.teardown();
  }
});

test("status honours the ordinary interactive policy profile", async () => {
  probeAnswers({ ok: true });
  const t = await createTestApp({
    prepare(brain) {
      mkdirSync(join(brain, "context/policies"), { recursive: true });
      writeFileSync(
        join(brain, "context/policies/governance.md"),
        "---\nschema_version: 1\nprofiles: {interactive: strict, voice: governed}\n---\nAthena selects inspection.\n",
      );
    },
  });
  try {
    expect((await workerHostOf(await t.fetch("/api/status")))?.governed).toMatchObject({
      profile: "strict",
      configurationView: "startup",
    });
  } finally {
    await t.teardown();
  }
});

test.each(["governed", "strict"] as const)(
  "status reads never create protected parents (interactive=%s)",
  async (profile) => {
    probeAnswers({ ok: true });
    const t = await createTestApp({
      prepare(brain) {
        mkdirSync(join(brain, "context/policies"), { recursive: true });
        writeFileSync(
          join(brain, "context/policies/governance.md"),
          `---\nschema_version: 1\nprofiles: {interactive: ${profile}, voice: governed}\nprotect: [uncreated/ithaca/protected.md]\n---\nAthena protects notes.\n`,
        );
      },
    });
    try {
      expect(
        existsSync(join(t.brainPath, "uncreated")),
        "STATUS_IS_A_PURE_READ_OF_LIVE_CONTENT",
      ).toBe(false);
      for (let i = 0; i < 3; i++) expect((await t.fetch("/api/status")).status).toBe(200);
      expect(
        existsSync(join(t.brainPath, "uncreated")),
        "STATUS_IS_A_PURE_READ_OF_LIVE_CONTENT",
      ).toBe(false);
    } finally {
      await t.teardown();
    }
  },
);

test("status includes required provider folder pins without preparing live paths", async () => {
  probeAnswers({ ok: true });
  const t = await createTestApp({
    prepare(brain) {
      mkdirSync(join(brain, "workspaces"));
      mkdirSync(join(brain, "context/policies"), { recursive: true });
      writeFileSync(
        join(brain, "context/policies/governance.md"),
        "---\nschema_version: 1\nproviders: [{paths: [workspaces/ithaca/**], allow: [anthropic]}]\n---\nAthena protects source.\n",
      );
    },
  });
  try {
    const admitted = prepareWorkerSandbox(t.brainPath, {
      profile: "governed",
      codeChanges: false,
      folderPaths: ["workspaces/ithaca"],
    });
    expect(admitted.profile).toBe("strict");
    const status = (await workerHostOf(await t.fetch("/api/status")))?.governed;
    expect(status, "STATUS_CANNOT_OMIT_REQUIRED_PROVIDER_PINS").toMatchObject({
      profile: "strict",
      configurationView: "startup",
    });
    expect(existsSync(join(t.brainPath, "workspaces/ithaca"))).toBe(false);
  } finally {
    await t.teardown();
  }
});

test("status leaves a type-dependent profile unknown until checkpoint taxonomy qualification", async () => {
  probeAnswers({ ok: true });
  const t = await createTestApp({
    prepare(brain) {
      mkdirSync(join(brain, "context/policies"), { recursive: true });
      writeFileSync(
        join(brain, "context/policies/governance.md"),
        "---\nschema_version: 1\nproviders: [{types: [identity], allow: [anthropic]}]\n---\nAthena protects identity.\n",
      );
    },
  });
  try {
    const status = (await workerHostOf(await t.fetch("/api/status")))?.governed;
    expect(status, "STATUS_DOES_NOT_INVENT_TYPE_QUALIFICATION").toBeDefined();
    expect(status?.profile).toBeUndefined();
    expect(status?.configurationView).toBeUndefined();
    expect(status?.profileFallback).toContain("unresolved");
  } finally {
    await t.teardown();
  }
});
