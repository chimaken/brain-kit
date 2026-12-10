import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeHostDockerArgs } from "../prove-native-host";
import {
  assertIntegratedWorktreeJournal,
  shouldProveCodeChangeReceipts,
} from "../native-proof/code-change-receipts";
import {
  enableDraftCodeChanges,
  harbourTurnFrame,
  harbourWorkspaceMode,
  harbourWorkspaceSamples,
  observationPrincipalTtlSeconds,
  observationRunTimeout,
  observationTreeOptions,
  schedulePublicationTimeout,
  seedObservationTree,
  traceObserverBootstrap,
} from "../native-proof/observation-tree";
import { hostProcessScanLimit } from "../native-proof/native-release-observation";
import { DEADLINE_FACTOR_ENV, watchdogMs } from "../test-deadlines";
import {
  resolveWorkspacesMount,
  WORKER_MOUNT_SCAN_LIMIT,
} from "../../packages/host-runtime/src/server/worker-mount-scan";
import { referenceWorktreeJournalPath } from "../../packages/ui-server/src/brain/reference-worktree-journal";
import { createUiDb } from "../../packages/ui-server/src/db/client";
import { createPrincipal } from "../../packages/ui-server/src/db/principals";

test("large observation fixture validates parameter sizes and leaves default Docker arguments unchanged", () => {
  expect(observationTreeOptions(["--observation-timing"])).toBeUndefined();
  expect(observationTreeOptions(["--observation-timing", "--tree=large"])).toEqual({
    workspaceEntries: 80000,
    dependencyEntries: 19000,
    journalObjects: 30000,
    checkouts: 40,
  });
  expect(
    observationTreeOptions(["--observation-timing", "--tree=large", "--workspace-entries=40000"]),
  ).toMatchObject({ workspaceEntries: 40000 });
  for (const bad of [
    ["--tree=large"],
    ["--observation-timing", "--tree=small"],
    ["--observation-timing", "--tree=large", "--checkouts=0"],
    ["--observation-timing", "--tree=large", "--journal-objects=-1"],
  ])
    expect(() => observationTreeOptions(bad)).toThrow();
  const base = nativeHostDockerArgs(
    "/repo",
    "/proof/run",
    "1000",
    "claude",
    false,
    false,
    "/bun",
    false,
    true,
  );
  expect(base.filter((arg) => arg.startsWith("--env=BRAIN_NATIVE_PROOF_TREE="))).toEqual([]);
  const sizes = { workspaceEntries: 8, dependencyEntries: 3, journalObjects: 4, checkouts: 2 };
  expect(
    nativeHostDockerArgs(
      "/repo",
      "/proof/run",
      "1000",
      "claude",
      false,
      false,
      "/bun",
      false,
      true,
      sizes,
    ),
  ).toEqual([
    ...base.slice(0, 6),
    `--env=BRAIN_NATIVE_PROOF_TREE=${JSON.stringify(sizes)}`,
    ...base.slice(6),
  ]);
});

test("large tree seed is deterministic and records its generated entries", () => {
  const root = mkdtempSync(join(tmpdir(), "ithaca-timing-"));
  try {
    const sizes = { workspaceEntries: 8, dependencyEntries: 3, journalObjects: 4, checkouts: 2 };
    mkdirSync(join(root, "brain", "node_modules"), { recursive: true });
    const before = readdirSync(root, { recursive: true }).length;
    const receipt = seedObservationTree(join(root, "brain"), join(root, "objects"), sizes);
    expect(receipt.generatedEntries, "ENTRY_RECEIPT_MATCHES_FILESYSTEM_DELTA").toBe(
      readdirSync(root, { recursive: true }).length - before,
    );
    expect(receipt).toMatchObject({
      ...sizes,
      generatedFiles: 17,
      generatedDirectories: 11,
      generatedEntries: 28,
    });
    expect(receipt, "COLD_EVIDENCE_IS_THE_RUN_S_NOT_THE_SEED_S").not.toHaveProperty("coldCache");
    const first = readdirSync(join(root, "objects"));
    seedObservationTree(join(root, "second"), join(root, "second-objects"), sizes);
    expect(readdirSync(join(root, "second-objects"))).toEqual(first);
    expect(readFileSync(join(root, "brain/workspaces/ithaca-000/.gitignore"), "utf8")).toBe(
      "node_modules/\n",
    );
    expect(
      readFileSync(join(root, "brain/workspaces/ithaca-000/node_modules/ship-0/entry-0")).length,
    ).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("observer bootstrap measures the first actual initialize and preserves failures", async () => {
  let now = 1000;
  const spans: { elapsedMs: number; outcome: string }[] = [];
  const initialize = traceObserverBootstrap(
    async (fail: boolean) => {
      now += 300;
      if (fail) throw Error("unavailable");
      return "Ithaca";
    },
    (span) => spans.push(span),
    () => now,
  );
  expect(await initialize(false)).toBe("Ithaca");
  expect(await initialize(false)).toBe("Ithaca");
  expect(spans).toEqual([{ elapsedMs: 300, outcome: "completed" }]);
  const failed = traceObserverBootstrap(
    async () => {
      now += 200;
      throw Error("unavailable");
    },
    (span) => spans.push(span),
    () => now,
  );
  await expect(failed()).rejects.toThrow("unavailable");
  expect(spans).toEqual([
    { elapsedMs: 300, outcome: "completed" },
    { elapsedMs: 200, outcome: "failed" },
  ]);
});

test("directory counts also include implicitly created fixture parents", () => {
  const root = mkdtempSync(join(tmpdir(), "ithaca-parent-count-"));
  try {
    const receipt = seedObservationTree(join(root, "brain"), join(root, "objects"), {
      workspaceEntries: 8,
      dependencyEntries: 3,
      journalObjects: 4,
      checkouts: 2,
    });
    expect(receipt.generatedEntries).toBe(readdirSync(root, { recursive: true }).length);
    expect(receipt.generatedDirectories).toBe(13);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("large timing watchdogs scale with tree size while small qualification keeps its limits", async () => {
  const { observationTreeWatchdog } = await import("../native-proof/observation-tree");
  const small = observationTreeWatchdog();
  const half = observationTreeWatchdog({
    workspaceEntries: 40000,
    dependencyEntries: 19000,
    journalObjects: 30000,
    checkouts: 40,
  })!;
  const full = observationTreeWatchdog({
    workspaceEntries: 80000,
    dependencyEntries: 19000,
    journalObjects: 30000,
    checkouts: 40,
  })!;
  expect(small).toBeUndefined();
  expect(half, "LARGE_TREE_USES_MEASUREMENT_WATCHDOGS").toBeGreaterThan(10000);
  expect(full).toBeGreaterThan(half);
  const source = await Bun.file(
    new URL("../native-proof/hosted-app.test.ts", import.meta.url),
  ).text();
  expect(source).toContain("Math.max(deadlineMs, LARGE_TREE_WATCHDOG ?? 0)");
  expect(source).toContain("AbortSignal.timeout(healthLimitMs)");
  expect(source).toContain("toBeLessThan(LARGE_TREE_WATCHDOG ?? 15000)");
  expect(source).toContain("toBeLessThan(LARGE_TREE_WATCHDOG ?? 2000)");
  // #4284: a cold admission that ran is one more fixture-model attempt in the final count.
  expect(source, "COLD_ADMISSION_COUNTED_IN_PROVIDER_ATTEMPTS").toMatch(
    /\+\s*BACKLOG\s*\+\s*1\s*\+\s*\(coldCache\?\.available\s*\?\s*1\s*:\s*0\);/,
  );
});

test("malformed complete parameter values never select an unintended tree size", () => {
  for (const option of [
    "--workspace-entries=40000=80000",
    "--dependency-entries=3=4",
    "--journal-objects=4=5",
    "--checkouts=2=3",
  ]) {
    expect(
      () => observationTreeOptions(["--observation-timing", "--tree=large", option]),
      "COMPLETE_TREE_PARAMETER_MUST_VALIDATE",
    ).toThrow();
  }
  for (const options of [
    ["--workspace-entries=40000", "--workspace-entries=80000"],
    ["--tree=large"],
  ])
    expect(
      () => observationTreeOptions(["--observation-timing", "--tree=large", ...options]),
      "DUPLICATE_TREE_PARAMETERS_ARE_AMBIGUOUS",
    ).toThrow();
});

test("the fixture outer watchdog exceeds the effective inner timeout for every sized scenario", async () => {
  const { observationRunTimeout } = await import("../native-proof/observation-tree");
  const python = Bun.which("python3")!;
  for (const sizes of [
    undefined,
    { workspaceEntries: 80000, dependencyEntries: 19000, journalObjects: 30000, checkouts: 40 },
    {
      workspaceEntries: 1000000,
      dependencyEntries: 1000000,
      journalObjects: 1000000,
      checkouts: 1000,
    },
  ])
    for (const factor of [1, 3]) {
      const env = {
        BRAIN_NATIVE_PROOF_OBSERVATION_TIMING: "1",
        BRAIN_TEST_DEADLINE_FACTOR: String(factor),
        ...(sizes ? { BRAIN_NATIVE_PROOF_TREE: JSON.stringify(sizes) } : {}),
      };
      // Execute only the fixture's actual configuration prefix, before ROOT and
      // all filesystem setup. This cannot open a loop device or run native proof.
      const code = `import ast,json,os,pathlib,sys
path=pathlib.Path(sys.argv[1]); os.environ.update(json.loads(sys.argv[2])); sys.argv=[str(path),"claude","1000"]
nodes=[]
for node in ast.parse(path.read_text()).body:
    if isinstance(node,ast.Assign) and any(isinstance(target,ast.Name) and target.id=="ROOT" for target in node.targets): break
    nodes.append(node)
else: raise RuntimeError("fixture configuration boundary missing")
namespace={"__file__":str(path),"__name__":"fixture_configuration_test"}
exec(compile(ast.Module(body=nodes,type_ignores=[]),str(path),"exec"),namespace)
print(namespace["HOSTED_TIMEOUT"])`;
      const child = Bun.spawnSync(
        [
          python,
          "-I",
          "-S",
          "-B",
          "-c",
          code,
          new URL("../native-proof/fixture.py", import.meta.url).pathname,
          JSON.stringify(env),
        ],
        { env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" },
      );
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      const outerMs = Number(child.stdout.toString()) * 1000;
      expect(outerMs, "OUTER_NATIVE_WATCHDOG_CANNOT_PREEMPT_INNER").toBeGreaterThanOrEqual(
        observationRunTimeout(sizes) * factor + 120000,
      );
      if (!sizes && factor === 1) expect(outerMs).toBe(5400000);
    }
});

test("runner conditions are opt-in: --cpus and --cold-cache add Docker arguments only when selected (#4284, #4286)", async () => {
  const { nativeRunnerOptions } = await import("../native-proof/observation-tree");
  const large = ["--observation-timing", "--tree=large"];
  expect(nativeRunnerOptions(large, {}), "DEFAULT_RUNNER_HAS_NO_CONDITION").toEqual({});
  expect(nativeRunnerOptions(["--backend=pi", "--cpus=0.5"], {})).toEqual({ cpus: "0.5" });
  expect(nativeRunnerOptions(["--cpus=2"], {})).toEqual({ cpus: "2" });
  for (const bad of [
    "--cpus=0",
    "--cpus=-1",
    "--cpus=.5",
    "--cpus=1e3",
    "--cpus=0.5=1",
    "--cpus=",
    "--cpus=5000",
    "--cpus=0.0001",
  ])
    expect(() => nativeRunnerOptions([bad], {}), `INVALID_CPU_QUOTA_REFUSED ${bad}`).toThrow();
  expect(
    () => nativeRunnerOptions(["--cpus=1", "--cpus=2"], {}),
    "DUPLICATE_CPU_QUOTA_AMBIGUOUS",
  ).toThrow();
  expect(
    () => nativeRunnerOptions(["--observation-timing", "--cold-cache"], {}),
    "COLD_CACHE_NEEDS_THE_LARGE_TREE",
  ).toThrow();
  expect(
    nativeRunnerOptions([...large, "--cold-cache"], {}),
    "UNDECLARED_RUNNER_IS_NOT_ISOLATED",
  ).toEqual({ coldCache: "undeclared" });
  expect(
    nativeRunnerOptions([...large, "--cold-cache"], { BRAIN_NATIVE_PROOF_ISOLATED_RUNNER: "true" }),
  ).toEqual({ coldCache: "undeclared" });
  expect(
    nativeRunnerOptions(large, { BRAIN_NATIVE_PROOF_ISOLATED_RUNNER: "1" }),
    "ISOLATION_ALONE_SELECTS_NOTHING",
  ).toEqual({});
  expect(
    nativeRunnerOptions([...large, "--cold-cache"], { BRAIN_NATIVE_PROOF_ISOLATED_RUNNER: "1" }),
  ).toEqual({ coldCache: "isolated" });
  const base = nativeHostDockerArgs(
    "/repo",
    "/proof/run",
    "1000",
    "pi",
    false,
    false,
    "/bun",
    false,
    true,
  );
  expect(
    nativeHostDockerArgs(
      "/repo",
      "/proof/run",
      "1000",
      "pi",
      false,
      false,
      "/bun",
      false,
      true,
      undefined,
      {},
    ),
    "DEFAULT_DOCKER_ARGUMENTS_UNCHANGED",
  ).toEqual(base);
  expect(base.some((arg) => arg.startsWith("--cpus") || arg.includes("COLD_CACHE"))).toBe(false);
  expect(
    nativeHostDockerArgs(
      "/repo",
      "/proof/run",
      "1000",
      "pi",
      false,
      false,
      "/bun",
      false,
      true,
      undefined,
      { cpus: "0.5" },
    ),
  ).toEqual([...base.slice(0, 5), "--cpus=0.5", ...base.slice(5)]);
  expect(
    nativeHostDockerArgs(
      "/repo",
      "/proof/run",
      "1000",
      "pi",
      false,
      false,
      "/bun",
      false,
      true,
      undefined,
      { coldCache: "isolated" },
    ),
  ).toEqual([
    ...base.slice(0, 6),
    "--env=BRAIN_NATIVE_PROOF_COLD_CACHE=isolated",
    ...base.slice(6),
  ]);
});

test("the cold-cache row drops the page cache only when an isolated runner opted in, and says why otherwise (#4284)", async () => {
  const { coldCacheRow } = await import("../native-proof/observation-tree");
  let drops = 0,
    admissions = 0;
  const drop = () => {
    drops++;
  };
  const admit = async () => {
    admissions++;
    return { governedAdmissionMs: 1200 };
  };
  for (const request of [undefined, "undeclared"] as const) {
    const row = await coldCacheRow(request, drop, admit);
    expect(row.available, "NO_COLD_ROW_WITHOUT_ISOLATED_OPT_IN").toBe(false);
    expect(row.available ? "" : row.reason).toMatch(
      request ? /did not declare itself isolated/ : /Not requested/,
    );
  }
  expect([drops, admissions], "DEFAULT_NEVER_TOUCHES_THE_CACHE").toEqual([0, 0]);
  let now = 0;
  expect(
    await coldCacheRow(
      "isolated",
      () => {
        drops++;
        now += 40;
      },
      admit,
      () => now,
    ),
  ).toEqual({ available: true, dropMs: 40, sample: { governedAdmissionMs: 1200 } });
  expect([drops, admissions], "ONE_DROP_THEN_ONE_ADMISSION").toEqual([1, 1]);
  const failed = await coldCacheRow(
    "isolated",
    () => {
      throw Object.assign(Error("EACCES: permission denied, open '/proc/sys/vm/drop_caches'"), {
        code: "EACCES",
      });
    },
    admit,
  );
  expect(failed, "FAILED_DROP_RUNS_NO_COLD_ADMISSION").toEqual({
    available: false,
    reason:
      "Page cache drop failed (EACCES: permission denied, open '/proc/sys/vm/drop_caches'); no cold admission ran",
  });
  expect(admissions).toBe(1);
});

test("the host answers the container's one cache-drop request, and only that one (#4284)", async () => {
  const { requestHostCacheDrop, serveHostCacheDrop, COLD_CACHE_RESPONSE } =
    await import("../native-proof/observation-tree");
  const dir = mkdtempSync(join(tmpdir(), "ithaca-cold-"));
  try {
    let drops = 0;
    const host = serveHostCacheDrop(
      dir,
      () => {
        drops++;
      },
      5,
    );
    try {
      await Bun.sleep(30);
      expect(drops, "NO_REQUEST_NO_DROP").toBe(0);
      await requestHostCacheDrop(dir, 5000, 5);
      expect(drops, "ONE_REQUEST_ONE_DROP").toBe(1);
      rmSync(join(dir, COLD_CACHE_RESPONSE));
      await expect(
        requestHostCacheDrop(dir, 100, 5),
        "A_SECOND_REQUEST_IS_NEVER_ANSWERED",
      ).rejects.toThrow("did not answer");
      expect(drops).toBe(1);
    } finally {
      host.stop();
    }
    const refused = mkdtempSync(join(dir, "refused-"));
    const failing = serveHostCacheDrop(
      refused,
      () => {
        throw Error("sudo -n drop exited 1: a password is required");
      },
      5,
    );
    try {
      await expect(
        requestHostCacheDrop(refused, 5000, 5),
        "HOST_REFUSAL_REACHES_THE_ROW",
      ).rejects.toThrow("a password is required");
    } finally {
      failing.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large-tree harbour mode opts in to code changes, runs the workspaces link scan, and leaves small mode unchanged (#4383)", async () => {
  const sizes = { workspaceEntries: 8, dependencyEntries: 3, journalObjects: 4, checkouts: 2 };
  expect(harbourWorkspaceMode(undefined), "SMALL_TREE_STAYS_INSPECT").toBe("inspect");
  expect(harbourWorkspaceMode(sizes), "LARGE_TREE_OPTS_IN_CODE_CHANGES").toBe("code-changes");
  expect(
    harbourTurnFrame("Odysseus", "req-0", undefined, "inspect"),
    "SMALL_FRAME_OMITS_PROFILE_DRAFT_ID",
  ).toEqual({ type: "chat_message", text: "Odysseus", requestId: "req-0", draftId: "req-0-draft" });
  expect(
    harbourTurnFrame("Odysseus", "req-0", undefined, "code-changes"),
    "LARGE_FRAME_CARRIES_PROFILE_DRAFT_ID",
  ).toEqual({
    type: "chat_message",
    text: "Odysseus",
    requestId: "req-0",
    draftId: "req-0-draft",
    profileDraftId: "req-0-draft",
  });
  expect(
    harbourTurnFrame("Odysseus", "req-1", "sid-1", "code-changes"),
    "RESUMED_FRAME_REUSES_SESSION",
  ).toEqual({ type: "chat_message", text: "Odysseus", requestId: "req-1", sessionId: "sid-1" });

  // Verify draft code-changes route wiring and error refusal.
  const calls: Array<{ url: string; method?: string; body?: string; cookie?: string }> = [];
  await enableDraftCodeChanges(
    "http://127.0.0.1:4100",
    "brain_ui_session=odysseus",
    "req-0-draft",
    5000,
    async (url, init) => {
      calls.push({
        url,
        method: init?.method,
        body: String(init?.body ?? ""),
        cookie: (init?.headers as Record<string, string>)?.cookie,
      });
      return Response.json({ enabled: true });
    },
  );
  expect(calls).toEqual([
    {
      url: "http://127.0.0.1:4100/api/drafts/req-0-draft/code-changes",
      method: "PUT",
      body: '{"enabled":true}',
      cookie: "brain_ui_session=odysseus",
    },
  ]);
  await expect(
    enableDraftCodeChanges(
      "http://127.0.0.1:4100",
      "brain_ui_session=odysseus",
      "req-0-draft",
      5000,
      async () => Response.json({ enabled: false }, { status: 401 }),
    ),
  ).rejects.toThrow("ENABLE_DRAFT_CODE_CHANGES_FAILED");

  // Prove on a real seeded observation tree that inspect mode skips the link scan
  // while code-changes mode runs scanForOutsideLinks and yields a writable mount.
  const root = mkdtempSync(join(tmpdir(), "ithaca-ws-scan-"));
  try {
    const brain = join(root, "brain");
    seedObservationTree(brain, join(root, "objects"), sizes);
    const inspectMount = resolveWorkspacesMount(brain, WORKER_MOUNT_SCAN_LIMIT, false);
    expect(inspectMount.writable, "INSPECT_MODE_LEAVES_WORKSPACES_READ_ONLY").toBe(false);
    const writableMount = resolveWorkspacesMount(brain, WORKER_MOUNT_SCAN_LIMIT, true);
    expect(writableMount, "CODE_CHANGES_SCANS_AND_MOUNTS_WORKSPACES_WRITABLE").toEqual({
      writable: true,
      path: join(brain, "workspaces"),
    });
    // Plant an outside hard link: inspect mode still ignores it, while code-changes mode catches it via scanForOutsideLinks.
    const outside = join(root, "outside-secret.txt");
    writeFileSync(outside, "Athena outside witness.\n");
    linkSync(outside, join(brain, "workspaces", "ithaca-000", "aliased.txt"));
    const inspectWithLink = resolveWorkspacesMount(brain, WORKER_MOUNT_SCAN_LIMIT, false);
    expect(inspectWithLink.writable, "INSPECT_MODE_WITH_LINK_STAYS_READ_ONLY").toBe(false);
    expect(
      !inspectWithLink.writable ? inspectWithLink.reason : "",
      "INSPECT_MODE_SKIPS_OUTSIDE_LINK_SCAN",
    ).not.toContain("hard-linked");
    expect(
      resolveWorkspacesMount(brain, WORKER_MOUNT_SCAN_LIMIT, true),
      "CODE_CHANGES_ACTUALLY_RAN_OUTSIDE_LINK_SCAN",
    ).toMatchObject({
      writable: false,
      reason: expect.stringContaining("hard-linked to files outside workspaces/"),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // Sample mode attribution records each turn's admitted mode and rejects missing admission events.
  const attributed = harbourWorkspaceSamples(
    ["turn-5", "turn-6"],
    [
      { kind: "governed_begin_end", turnId: "turn-5", codeChanges: true, workspacesWritable: true },
      {
        kind: "governed_begin_end",
        turnId: "turn-6",
        codeChanges: false,
        workspacesWritable: false,
      },
    ],
  );
  expect(attributed).toEqual([
    { turnId: "turn-5", workspaceMode: "code-changes", workspacesWritable: true },
    { turnId: "turn-6", workspaceMode: "inspect", workspacesWritable: false },
  ]);
  expect(() => harbourWorkspaceSamples(["turn-missing"], [])).toThrow(
    "MISSING_GOVERNED_ADMISSION_EVENT",
  );
});

test("fixture principal TTL exceeds the effective observation-timing timeout for default and large trees (#4384)", async () => {
  expect(
    observationPrincipalTtlSeconds(false, undefined, {}),
    "DEFAULT_QUALIFICATION_TTL_UNCHANGED",
  ).toBe(3600);
  const cases = [
    undefined,
    { workspaceEntries: 80000, dependencyEntries: 19000, journalObjects: 30000, checkouts: 40 },
    {
      workspaceEntries: 1000000,
      dependencyEntries: 1000000,
      journalObjects: 1000000,
      checkouts: 1000,
    },
  ] as const;
  const db = createUiDb(":memory:");
  try {
    for (const sizes of cases) {
      for (const factor of [1, 3]) {
        const env = { [DEADLINE_FACTOR_ENV]: String(factor) };
        const effectiveTimeoutMs = watchdogMs(observationRunTimeout(sizes), env);
        const ttlSeconds = observationPrincipalTtlSeconds(true, sizes, env);
        expect(
          ttlSeconds * 1000,
          `PRINCIPAL_TTL_EXCEEDS_EFFECTIVE_TIMEOUT factor=${factor}`,
        ).toBeGreaterThan(effectiveTimeoutMs);
        const before = Date.now();
        const principal = createPrincipal(db, {
          authMethod: "password",
          label: "Odysseus admission",
          ttlSeconds,
        });
        expect(
          principal.expiresAt - before,
          "CREATED_PRINCIPAL_EXPIRES_AFTER_WATCHDOG",
        ).toBeGreaterThan(effectiveTimeoutMs);
      }
    }
  } finally {
    db.close();
  }
  const childSource = await Bun.file(
    new URL("../native-proof/hosted-app-child.ts", import.meta.url),
  ).text();
  expect(childSource, "CHILD_USES_DERIVED_PRINCIPAL_TTL").toContain(
    "observationPrincipalTtlSeconds(OBSERVATION_TIMING, treeSizes, process.env)",
  );
  const testSource = await Bun.file(
    new URL("../native-proof/hosted-app.test.ts", import.meta.url),
  ).text();
  expect(testSource, "PARENT_FORWARDS_TREE_SIZES_TO_CHILD").toContain(
    "BRAIN_NATIVE_PROOF_TREE: process.env.BRAIN_NATIVE_PROOF_TREE",
  );
  expect(testSource, "PARENT_FORWARDS_DEADLINE_FACTOR_TO_CHILD").toContain(
    "[DEADLINE_FACTOR_ENV]: process.env[DEADLINE_FACTOR_ENV]",
  );
});

test("integrated proof expects one worktree receipt with zero file rows, skips inline receipts on --tree=large, and scopes app_create_complete to createApp (#4414)", async () => {
  const sizes = {
    workspaceEntries: 80000,
    dependencyEntries: 19000,
    journalObjects: 30000,
    checkouts: 40,
  };
  expect(
    shouldProveCodeChangeReceipts(false, undefined),
    "NO_INLINE_RECEIPTS_OUTSIDE_OBSERVATION_TIMING",
  ).toBe(false);
  expect(
    shouldProveCodeChangeReceipts(true, undefined),
    "INLINE_RECEIPTS_RUN_ON_DEFAULT_OBSERVATION_TIMING",
  ).toBe(true);
  expect(
    shouldProveCodeChangeReceipts(true, sizes),
    "LARGE_TREE_SKIPS_INLINE_RECEIPT_SELF_TEST",
  ).toBe(false);

  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE turn_journal_changes (turn_id TEXT, path TEXT, scope TEXT);
      CREATE TABLE turn_journal_code_receipts (turn_id TEXT, checkout TEXT, receipt TEXT, pack_hash TEXT);
    `);
    const worktreeId = "wt-odysseus";
    const checkout = referenceWorktreeJournalPath(worktreeId, "");
    const receipt = JSON.stringify({
      checkout,
      state: "complete",
      paths: [
        { path: "odyssey/argos.md", kind: "added", untracked: true },
        { path: "odyssey/book-0/line-0.md", kind: "modified", untracked: false },
      ],
    });
    db.query("INSERT INTO turn_journal_code_receipts VALUES (?, ?, ?, ?)").run(
      "turn-corrects",
      checkout,
      receipt,
      "pack-hash-1",
    );
    for (const backend of ["claude", "pi"]) {
      const checked = assertIntegratedWorktreeJournal(db, backend, worktreeId, {
        inspects: "turn-inspects",
        corrects: "turn-corrects",
        returns: "turn-returns",
      });
      expect(checked.changes.corrects).toEqual([]);
      expect(checked.receipts.corrects).toHaveLength(1);
    }
    // Stale file row on corrects must fail.
    db.query("INSERT INTO turn_journal_changes VALUES (?, ?, ?)").run(
      "turn-corrects",
      referenceWorktreeJournalPath(worktreeId, "odyssey/argos.md"),
      "reference_worktree",
    );
    expect(
      () =>
        assertIntegratedWorktreeJournal(db, "claude", worktreeId, {
          inspects: "turn-inspects",
          corrects: "turn-corrects",
          returns: "turn-returns",
        }),
      "STALE_FILE_ROW_MUST_FAIL",
    ).toThrow("INTEGRATED_CLAUDE_WORKTREE_EDITS_HAVE_NO_FILE_ROWS");
    db.query("DELETE FROM turn_journal_changes").run();
    // Missing receipt on corrects must fail.
    db.query("DELETE FROM turn_journal_code_receipts").run();
    expect(
      () =>
        assertIntegratedWorktreeJournal(db, "pi", worktreeId, {
          inspects: "turn-inspects",
          corrects: "turn-corrects",
          returns: "turn-returns",
        }),
      "MISSING_RECEIPT_MUST_FAIL",
    ).toThrow("INTEGRATED_PI_ONE_WORKTREE_CODE_RECEIPT");
  } finally {
    db.close();
  }

  const childSource = await Bun.file(
    new URL("../native-proof/hosted-app-child.ts", import.meta.url),
  ).text();
  const appCreateEvent = childSource.indexOf('event("app_create_complete"');
  const receiptCall = childSource.indexOf("proveCodeChangeReceipts(");
  expect(appCreateEvent, "APP_CREATE_COMPLETE_EMITTED").toBeGreaterThan(0);
  expect(receiptCall, "RECEIPT_PROOF_PRESENT").toBeGreaterThan(appCreateEvent);
  expect(childSource, "LARGE_TREE_GATES_RECEIPT_PROOF").toContain(
    "shouldProveCodeChangeReceipts(OBSERVATION_TIMING, treeSizes)",
  );
});

test("G1, G4, and G4b: host-derived process limit, lifecycle endedAt barrier, and large-tree schedule publication watchdog (#4419)", async () => {
  // G1: host-derived cap clears ~415-process VMs with 256 headroom while still bounding runaway growth.
  expect(hostProcessScanLimit(0), "MIN_PROCESS_CAP_IS_256").toBe(256);
  expect(hostProcessScanLimit(415), "HOST_415_PROCESSES_HAS_HEADROOM").toBe(671);
  expect(hostProcessScanLimit(10_000), "RUNAWAY_PROCESS_CAP_BOUNDED_AT_4096").toBe(4096);

  // G4: verify the exact ui.db readiness query detects endedAt null -> non-null transition.
  const db = createUiDb(":memory:");
  try {
    db.query(
      "INSERT INTO activity_turn_lifecycles (turn_id, session_id, accepted_at, ended_at, record) VALUES (?, ?, ?, ?, ?)",
    ).run(
      "turn-claude-9",
      "sid-1",
      1000,
      null,
      JSON.stringify({ turnId: "turn-claude-9", endedAt: null }),
    );
    const query =
      "SELECT 1 FROM activity_turn_lifecycles WHERE turn_id = ? AND json_extract(record, '$.endedAt') IS NOT NULL";
    expect(Boolean(db.query(query).get("turn-claude-9")), "NULL_ENDED_AT_IS_NOT_READY").toBe(false);
    db.query("UPDATE activity_turn_lifecycles SET ended_at = ?, record = ? WHERE turn_id = ?").run(
      1250,
      JSON.stringify({ turnId: "turn-claude-9", endedAt: 1250 }),
      "turn-claude-9",
    );
    expect(Boolean(db.query(query).get("turn-claude-9")), "COMMITTED_ENDED_AT_IS_READY").toBe(true);
  } finally {
    db.close();
  }

  // G4b: schedule publication timeout scales with --tree=large while keeping 30s default.
  const sizes = {
    workspaceEntries: 80000,
    dependencyEntries: 19000,
    journalObjects: 30000,
    checkouts: 40,
  };
  expect(schedulePublicationTimeout(undefined), "DEFAULT_SCHEDULE_PUBLICATION_TIMEOUT").toBe(
    30_000,
  );
  expect(schedulePublicationTimeout(sizes), "LARGE_TREE_SCHEDULE_PUBLICATION_TIMEOUT_SCALES").toBe(
    378_320,
  );
  const hostedSource = await Bun.file(
    new URL("../native-proof/hosted-app.test.ts", import.meta.url),
  ).text();
  expect(hostedSource, "HOSTED_APP_SCALES_SCHEDULE_PUBLICATION_TIMEOUT").toContain(
    "schedulePublicationTimeout(TREE_SIZES)",
  );
  expect(hostedSource, "HOSTED_APP_WAITS_FOR_LIFECYCLE_ENDED_AT").toContain(
    "json_extract(record, '$.endedAt') IS NOT NULL",
  );
  const scheduleSource = await Bun.file(
    new URL("../native-proof/schedule-folder-admission.ts", import.meta.url),
  ).text();
  expect(scheduleSource, "SCHEDULE_PEER_READINESS_USES_WATCHDOG").toContain("watchdogMs(5000)");
});

test("claude-mcp comparison option validates bridge/stdio and leaves default Docker arguments unchanged (#4420)", async () => {
  const { nativeRunnerOptions } = await import("../native-proof/observation-tree");
  expect(nativeRunnerOptions(["--backend=claude"], {})).toEqual({});
  expect(nativeRunnerOptions(["--backend=claude", "--claude-mcp=bridge"], {})).toEqual({
    claudeMcp: "bridge",
  });
  expect(nativeRunnerOptions(["--backend=claude", "--claude-mcp=stdio"], {})).toEqual({
    claudeMcp: "stdio",
  });
  for (const bad of [
    ["--claude-mcp=invalid"],
    ["--claude-mcp=bridge", "--claude-mcp=stdio"],
    ["--backend=pi", "--claude-mcp=stdio"],
  ])
    expect(() => nativeRunnerOptions(bad, {})).toThrow();
  const base = nativeHostDockerArgs(
    "/repo",
    "/proof/run",
    "1000",
    "claude",
    false,
    false,
    "/bun",
    false,
    true,
  );
  expect(base.filter((arg) => arg.startsWith("--env=BRAIN_NATIVE_PROOF_CLAUDE_MCP="))).toEqual([]);
  const withStdio = nativeHostDockerArgs(
    "/repo",
    "/proof/run",
    "1000",
    "claude",
    false,
    false,
    "/bun",
    false,
    true,
    undefined,
    { claudeMcp: "stdio" },
  );
  expect(withStdio).toContain("--env=BRAIN_NATIVE_PROOF_CLAUDE_MCP=stdio");
  const piWithStdio = nativeHostDockerArgs(
    "/repo",
    "/proof/run",
    "1000",
    "pi",
    false,
    false,
    "/bun",
    false,
    true,
    undefined,
    { claudeMcp: "stdio" },
  );
  expect(
    piWithStdio.filter((arg) => arg.startsWith("--env=BRAIN_NATIVE_PROOF_CLAUDE_MCP=")),
    "CLAUDE_MCP_NEVER_LEAKS_TO_PI",
  ).toEqual([]);
});
