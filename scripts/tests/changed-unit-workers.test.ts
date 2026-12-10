import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runUnitWorkers } from "../unit-workers";
import { buildWorkQueue, startWorkQueueServer } from "../unit-queue-worker";
import { validateChangedUnitReports, validateUnitReports } from "../unit-proof-report";
import { changedSelection, timingSeed } from "../changed-unit-worker";
import { localUnitWorkerCount } from "../unit-workers";
import { unitInputKey } from "../unit-worker-inputs";
import { unitWorkerFixture } from "../../tests/helpers/unit-worker-fixture";
import { invocationFixture } from "../../tests/helpers/test-invocation-fixture";
import { git as runGit } from "../../packages/core/tests/git-fixture";

function changedFixture() {
  const fixture = unitWorkerFixture();
  const { root } = fixture;
  const write = (file: string, text: string) => {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  for (const name of ["shared", "staged", "committed"])
    write(`packages/raft/${name}.ts`, "export const value = 1;\n");
  write("remove.txt", "Odysseus removes this input.\n");
  for (const [name, source] of [
    ["odysseus", "shared"],
    ["penelope", "shared"],
    ["telemachus", "staged"],
    ["athena", "committed"],
  ]) {
    write(
      `tests/${name}.test.ts`,
      `import {test,expect} from "bun:test";
import {value} from "../packages/raft/${source}";
import {existsSync} from "node:fs";
test("${name} receives the same working inputs",()=>{expect(value).toBe(2);expect(existsSync("remove.txt")).toBe(false);});\n`,
    );
  }
  write(
    "tests/unrelated.test.ts",
    'import {test} from "bun:test";test("UNRELATED_MUST_NOT_RUN",()=>{throw Error("UNRELATED_MUST_NOT_RUN")});\n',
  );
  // The production worker observer is copied when present, so the first receipt
  // can exercise the old queue's rejection rather than fail at module loading.
  const observer = join(import.meta.dir, "../changed-unit-worker.ts");
  if (existsSync(observer)) cpSync(observer, join(root, "scripts/changed-unit-worker.ts"));
  runGit(root, "add", ".");
  runGit(root, "commit", "-qm", "Changed selection fixture");
  const base = runGit(root, "rev-parse", "HEAD");
  write("packages/raft/committed.ts", "export const value = 2;\n");
  runGit(root, "add", "packages/raft/committed.ts");
  runGit(root, "commit", "-qm", "Committed input");
  write("packages/raft/staged.ts", "export const value = 2;\n");
  runGit(root, "add", "packages/raft/staged.ts");
  write(
    "packages/raft/staged.ts",
    "export const value = 2;\n// Penelope keeps this additional working edit.\n",
  );
  write("packages/raft/shared.ts", "export const value = 2;\n");
  rmSync(join(root, "remove.txt"));
  write(
    "tests/new.test.ts",
    'import {test,expect} from "bun:test";import {existsSync} from "node:fs";test("untracked input",()=>{expect(2).toBe(2);expect(existsSync("tmp/unit-output.log"),"ACTIVE_LOG_STAYS_OUTSIDE_PUBLIC_TREE").toBe(false)});\n',
  );
  return { ...fixture, base, write };
}

test("changed queued workers match serial Bun for committed, staged, unstaged, deleted and untracked inputs", async () => {
  const fixture = changedFixture();
  const { root, base } = fixture;
  const reports = join(root, "tmp/queued");
  try {
    const serial = Bun.spawn(
      [
        process.execPath,
        "run",
        "test",
        `--changed=${base}`,
        "--shard=1/1",
        "--reporter=junit",
        "--reporter-outfile=tmp/serial.xml",
        "--timings=tmp/serial.json",
        "--update-timings",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    const [code, out, err] = await Promise.all([
      serial.exited,
      new Response(serial.stdout).text(),
      new Response(serial.stderr).text(),
    ]);
    expect(code, out + err).toBe(0);
    const times = JSON.parse(readFileSync(join(root, "tmp/serial.json"), "utf8"));
    const files = Object.keys(times.files).sort();
    expect(files).toHaveLength(5);
    validateUnitReports(files, readFileSync(join(root, "tmp/serial.xml"), "utf8"), times);
    await runUnitWorkers(root, [], undefined, reports, {
      changed: base,
      workers: 3,
      preparedTree: false,
    });
    const queued = JSON.parse(readFileSync(join(reports, "unit-timings.json"), "utf8"));
    expect(Object.keys(queued.files).sort(), "QUEUED_CHANGED_UNION_EQUALS_SERIAL").toEqual(files);
    expect(
      validateUnitReports(files, readFileSync(join(reports, "unit-report.xml"), "utf8"), queued)
        .pass,
    ).toBe(5);
    const receipts = [1, 2, 3].map((index) => ({
      xml: readFileSync(join(reports, `unit-worker-${index}-report.xml`), "utf8"),
      timings: JSON.parse(readFileSync(join(reports, `unit-worker-${index}-timings.json`), "utf8")),
      selection: JSON.parse(
        readFileSync(join(reports, `unit-worker-${index}-selection.json`), "utf8"),
      ),
    }));
    expect(validateChangedUnitReports(receipts)).toEqual(files);
    expect(
      () => validateChangedUnitReports(receipts.slice(1)),
      "MISSING_CHANGED_SHARD_REFUSED",
    ).toThrow("exactly once");
    expect(
      () => validateChangedUnitReports([...receipts, receipts[0]!]),
      "DUPLICATE_CHANGED_SHARD_REFUSED",
    ).toThrow("exactly once");
    const missing = structuredClone(receipts);
    delete missing[0]!.timings.files[Object.keys(missing[0]!.timings.files)[0]!];
    expect(() => validateChangedUnitReports(missing), "INCOMPLETE_CHANGED_FILE_REFUSED").toThrow(
      "omits selected files",
    );
    const disagreement = structuredClone(receipts);
    disagreement[0]!.selection.selected++;
    expect(() => validateChangedUnitReports(disagreement)).toThrow("disagree");
    const checkouts = JSON.parse(readFileSync(join(reports, "unit-worker-checkouts.json"), "utf8"));
    expect(checkouts).toHaveLength(3);
    const phases = JSON.parse(
      readFileSync(join(reports, "unit-worker-summary.json"), "utf8"),
    ).workerPhases;
    expect(phases).toHaveLength(3);
    for (const phase of phases) {
      expect(phase.checkoutMs).toBeGreaterThan(0);
      expect(phase.dependencyCopyMs).toBeGreaterThan(0);
      expect(phase.preparationMs).toBeGreaterThan(0);
      expect(phase.testMs, "WORKER_TEST_TIME_SEPARATE_FROM_SETUP").toBeGreaterThan(0);
    }
    for (const worker of checkouts) expect(existsSync(join(root, worker.workspace))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("changed queues accept empty selections and empty shards without hiding missing reports", async () => {
  const fixture = changedFixture();
  const { root, base } = fixture;
  try {
    const reports = join(root, "tmp/empty-shards");
    await runUnitWorkers(root, [], undefined, reports, {
      changed: base,
      workers: 8,
      preparedTree: false,
    });
    expect(
      Object.keys(JSON.parse(readFileSync(join(reports, "unit-timings.json"), "utf8")).files),
    ).toHaveLength(5);
    const empty = join(root, "tmp/no-selection");
    // Capture current staged/unstaged/untracked inputs into a fixture commit.
    const staged = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-C", root, "add", "."]);
    expect(staged.exitCode).toBe(0);
    const commit = Bun.spawnSync([
      "git",
      "-c",
      "commit.gpgsign=false",
      "-C",
      root,
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.invalid",
      "commit",
      "-qm",
      "Current inputs",
    ]);
    expect(commit.exitCode).toBe(0);
    await runUnitWorkers(root, [], undefined, empty, {
      changed: "HEAD",
      workers: 2,
      preparedTree: false,
    });
    const summary = JSON.parse(readFileSync(join(empty, "unit-worker-summary.json"), "utf8"));
    expect(summary.selectedFiles).toBe(0);
    const emptyXml = readFileSync(join(empty, "unit-report.xml"), "utf8");
    expect(() => validateUnitReports([], emptyXml, { version: 1, files: {} })).toThrow(
      "passing execution",
    );
    expect(() =>
      validateUnitReports(
        [],
        emptyXml.replace('tests="0"', 'tests="1"'),
        { version: 1, files: {} },
        true,
      ),
    ).toThrow("passing execution");
    fixture.write("README.md", "Odysseus plans the return.\n");
    await runUnitWorkers(root, [], undefined, join(root, "tmp/prose-only"), {
      changed: "HEAD",
      workers: 2,
      preparedTree: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("changed costs use milliseconds and selection receipts fail closed on absent or mismatched Bun counts", () => {
  expect(timingSeed({ "tests/odysseus.test.ts": 2.5 })).toEqual({
    version: 1,
    files: { "tests/odysseus.test.ts": 2500 },
  });
  expect(() => timingSeed({ "tests/odysseus.test.ts": -1 })).toThrow("cost");
  expect(
    changedSelection(
      "--changed: 1 changed file, running 5/12 test files\n--shard=2/3: running 1/5 test files\n",
      "2/3",
    ),
  ).toEqual({ selected: 5, assigned: 1 });
  expect(
    changedSelection(
      "--changed: 1 changed file, running 1/1 test file\n--shard=1/1: running 1/1 test file\n",
      "1/1",
    ),
  ).toEqual({ selected: 1, assigned: 1 });
  expect(
    changedSelection("--changed: 1 changed file, but no test files are affected\n", "1/2"),
  ).toEqual({ selected: 0, assigned: 0 });
  expect(
    changedSelection(
      "\u001b[0m\u001b[2m--changed:\u001b[0m 1 changed file, but no test files are affected\n",
      "1/2",
    ),
  ).toEqual({ selected: 0, assigned: 0 });
  const start = (pid: number, batch: number) =>
    JSON.stringify({ kind: "test-invocation", event: "batch-start", pid, batch }) + "\n";
  expect(
    changedSelection(
      start(11, 0) +
        "--changed: 1 changed file, running 2/4 test files\n--shard=1/2: running 1/2 test files\n" +
        start(22, 0) +
        "--changed: 1 changed file, running 99/99 test files\n--shard=1/2: running 99/99 test files\n" +
        start(11, 1) +
        "--changed: 1 changed file, running 3/4 test files\n--shard=1/2: running 2/3 test files\n",
      "1/2",
    ),
    "CHANGED_SELECTION_SUMS_OUTER_BATCHES_ONLY",
  ).toEqual({ selected: 5, assigned: 3 });
  expect(
    changedSelection(
      "--changed: 1 changed file, running 2/4 test files\n--shard=1/2: running 1/2 test files\n" +
        start(22, 0) +
        "--changed: 1 changed file, running 99/99 test files\n--shard=1/2: running 99/99 test files\n",
      "1/2",
    ),
  ).toEqual({ selected: 2, assigned: 1 });
  expect(() => changedSelection("", "2/3")).toThrow("did not report");
  expect(() =>
    changedSelection(
      "--changed: 1 changed file, running 5/12 test files\n--shard=2/3: running 1/12 test files\n",
      "2/3",
    ),
  ).toThrow("complete changed-file selection");
  expect(localUnitWorkerCount(32, 47 * 1024 ** 3)).toBe(8);
  expect(localUnitWorkerCount(2, 47 * 1024 ** 3)).toBe(1);
  expect(localUnitWorkerCount(32, 4 * 1024 ** 3)).toBe(1);
});

test("a deliberately failing selected test fails the changed queue with its filename and retained output", async () => {
  const fixture = changedFixture();
  const { root, base } = fixture;
  const reports = join(root, "tmp/failing");
  try {
    fixture.write(
      "tests/new.test.ts",
      'import {test,expect} from "bun:test";test("SELECTED_QUEUE_MUTATION",()=>expect("broken").toBe("restored"));\n',
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import {runUnitWorkers} from ${JSON.stringify(join(import.meta.dir, "../unit-workers.ts"))}; await runUnitWorkers(${JSON.stringify(root)},[],undefined,${JSON.stringify(reports)},{changed:${JSON.stringify(base)},workers:2,preparedTree:false});`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, "FAILING_SELECTED_TEST_MUST_FAIL_QUEUE\n" + out + err).not.toBe(0);
    expect(out + err).toContain("tests/new.test.ts");
    expect(out + err).toContain("SELECTED_QUEUE_MUTATION");
    expect(existsSync(join(reports, "unit-worker-1-output.log"))).toBe(true);
    expect(existsSync(join(reports, "unit-worker-2-output.log"))).toBe(true);
    const measurement = JSON.parse(readFileSync(join(reports, "unit-worker-summary.json"), "utf8"));
    expect(measurement.proofPassed, "FAILED_QUEUE_CANNOT_HAVE_PASSING_MEASUREMENT").toBe(false);
    expect(measurement.checkoutMs).toBeGreaterThan(0);
    expect(measurement.dependencyCopyMs).toBeGreaterThan(0);
    expect(
      measurement.preparationMs,
      "FAILED_QUEUE_RETAINS_PREPARATION_MEASUREMENT",
    ).toBeGreaterThan(0);
    expect(
      measurement.selections.some((value: { exitCode?: number } | null) => value?.exitCode === 1),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new HEAD invalidates unit input identity even when the worktree stays clean", () => {
  const fixture = unitWorkerFixture();
  try {
    const before = unitInputKey(fixture.root);
    const commit = Bun.spawnSync([
      "git",
      "-c",
      "commit.gpgsign=false",
      "-C",
      fixture.root,
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "New invocation input identity",
    ]);
    expect(commit.exitCode).toBe(0);
    expect(unitInputKey(fixture.root)).not.toBe(before);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("changed workers retain new automatic diagnostics and preserve pending screenshot inputs", async () => {
  const fixture = changedFixture();
  const { root, base } = fixture;
  const reports = join(root, "tmp/screenshots");
  const pending = "packages/ui-kit/tests/visual/__screenshots__/odysseus/pending-2.png";
  const produced = "packages/ui-kit/tests/visual/__screenshots__/odysseus/failure-3.png";
  try {
    fixture.write(pending, "Odysseus owns this input; byte control, not raster proof.\n");
    fixture.write(
      "tests/new.test.ts",
      `import {test,expect} from "bun:test";import {writeFileSync} from "node:fs";test("automatic diagnostic byte control",()=>{writeFileSync(${JSON.stringify(produced)},"Odysseus retains this diagnostic; byte control, not raster proof.\\n");expect(1).toBe(1)});\n`,
    );
    await runUnitWorkers(root, [], undefined, reports, {
      changed: base,
      workers: 2,
      preparedTree: false,
    });
    expect(readFileSync(join(root, pending), "utf8")).toContain("owns this input");
    const diagnostics = join(reports, "unit-worker-diagnostics");
    const invocation = join(diagnostics, readdirSync(diagnostics)[0]!);
    const retained = readdirSync(invocation)
      .map((worker) => join(invocation, worker, produced))
      .filter((path) => existsSync(path));
    expect(retained, "AUTOMATIC_DIAGNOSTIC_SURVIVES_CHANGED_WORKER_REMOVAL").toHaveLength(1);
    expect(readFileSync(retained[0]!, "utf8")).toContain("retains this diagnostic");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepared changed workers share one live build through private views and revoke copied authority after a nested write", async () => {
  const fixture = invocationFixture(dirname(resolve(import.meta.dir, "../..")));
  const { root, write } = fixture;
  const reports = join(root, "tmp/prepared-reports"),
    shared = join(root, "tmp/shared");
  mkdirSync(shared, { recursive: true });
  write(
    "scripts/changed-unit-worker.ts",
    readFileSync(join(import.meta.dir, "../changed-unit-worker.ts"), "utf8"),
  );
  write("remove.txt", "Odysseus removes this source input.\n");
  const pending = "packages/ui-kit/tests/visual/__screenshots__/odysseus/pending-2.png";
  const produced = "packages/ui-kit/tests/visual/__screenshots__/odysseus/failure-3.png";
  for (const [index, name] of ["odysseus", "penelope"].entries()) {
    const pkg = index === 0 ? "ithaca" : "troy";
    write(
      `tests/${name}.test.ts`,
      `import {test,expect} from "bun:test";
import {cargo} from "../packages/${pkg}/src/index";
import {readFileSync,writeFileSync,existsSync,statSync} from "node:fs";
import {join} from "node:path";
import {invocationBuild} from "../scripts/test-invocation";
import {runtimePackageBuild} from "../packages/ui-react/tests/fixtures/runtime-package-build";
import {runtimeHookPhases} from "../packages/ui-react/tests/fixtures/runtime-hook-phases";
test("${name} keeps copied output, source, lease and generation private",async()=>{
 expect(cargo).toBe(2);expect(existsSync("remove.txt")).toBe(false);expect(readFileSync("pending.txt","utf8")).toBe("Odysseus owns this pending input.\\n");
 const root=process.cwd(),record=invocationBuild(root,["ithaca","troy"]);
 expect(record?.preparedSource,"PRIVATE_VIEW_USES_PREPARED_BUILD").toBeDefined();
 expect(record!.build.kind).toBe("workspace-build-copy");
 expect(process.env.BRAIN_TEST_PREPARED_TREE,"PREPARED_ADMISSION_IS_NOT_INHERITED_BY_NESTED_INVOCATIONS").toBeUndefined();
 const source=record!.preparedSource!.root;
 const parentOutput=join(source,"packages/${pkg}/dist/index.js"),ownOutput=join(root,"packages/${pkg}/dist/index.js");
 const parentBytes=readFileSync(parentOutput,"utf8");
 expect(()=>writeFileSync(parentOutput,"export const cargo=0;\\n"),"PREPARED_SOURCE_IS_READ_ONLY").toThrow();
 writeFileSync(ownOutput,"export const cargo=${7 + index};\\n");
 expect(readFileSync(parentOutput,"utf8"),"WORKER_WRITES_STAY_IN_ITS_UPPER_LAYER").toBe(parentBytes);
 const native=Bun.spawnSync(["bwrap","--unshare-net","--ro-bind","/","/","--tmpfs","/tmp","--proc","/proc","--dev","/dev",process.execPath,"-e",'console.log(require("fs").readFileSync(process.argv[1],"utf8"))',ownOutput],{stdout:"pipe",stderr:"pipe"});
 expect(native.exitCode,"NATIVE_CHILD_SEES_PRIVATE_PREPARED_OUTPUT: "+new TextDecoder().decode(native.stderr)).toBe(0);
 expect(new TextDecoder().decode(native.stdout)).toContain("cargo=${7 + index}");
 expect(record!.build.generation,"EACH_WORKER_REPLACES_THE_SOURCE_GENERATION").not.toBe(readFileSync(join(source,"tmp/workspace-operation/output.generation"),"utf8").trim());
 writeFileSync(join(${JSON.stringify(shared)},"${name}.json"),JSON.stringify({nonce:record!.nonce,lease:record!.lease.dev+":"+record!.lease.ino,generation:record!.build.generation,source,build:record!.build.id,dependency:statSync("node_modules/typescript/package.json").ino}));
 ${
   index === 0
     ? `writeFileSync(${JSON.stringify(produced)},"Odysseus keeps this diagnostic; byte control, not raster proof.\\n");
 const child=Bun.spawn([process.execPath,"scripts/build.ts","--for","ithaca"],{stdout:"pipe",stderr:"pipe"});
 const [code,out,err]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
 expect(code,out+err).toBe(0);expect(invocationBuild(root,["ithaca"]),"NESTED_WRITER_REVOKES_COPIED_AUTHORITY").toBeUndefined();
 await runtimePackageBuild(root,["ithaca"],runtimeHookPhases("copied-worker-revocation"));`
     : ""
 }
});\n`,
    );
  }
  write(
    "tests/unrelated.test.ts",
    'import {test} from "bun:test";test("UNRELATED_MUST_NOT_RUN",()=>{throw Error("UNRELATED_MUST_NOT_RUN")});\n',
  );
  runGit(root, "init", "-q");
  runGit(root, "add", ".");
  runGit(root, "commit", "-qm", "Prepared source fixture");
  const base = runGit(root, "rev-parse", "HEAD");
  write("packages/ithaca/src/index.ts", "export const cargo=2;\n");
  runGit(root, "add", "packages/ithaca/src/index.ts");
  runGit(root, "commit", "-qm", "Committed source input");
  write("packages/troy/src/index.ts", "export const cargo=2;\n");
  runGit(root, "add", "packages/troy/src/index.ts");
  write("packages/troy/src/index.ts", "export const cargo=2; export const port='Ithaca';\n");
  rmSync(join(root, "remove.txt"));
  write("pending.txt", "Odysseus owns this pending input.\n");
  write(pending, "Odysseus owns this screenshot input.\n");
  const key = unitInputKey(root);
  let passed = false;
  try {
    await runUnitWorkers(root, [], undefined, reports, { changed: base, workers: 2 });
    expect(unitInputKey(root), "PREPARED_QUEUE_PRESERVES_ALL_CALLER_INPUTS").toBe(key);
    const own = ["odysseus", "penelope"].map((name) =>
      JSON.parse(readFileSync(join(shared, `${name}.json`), "utf8")),
    );
    expect(new Set(own.map((value) => value.build)).size, "ONE_FRESH_PREPARED_BUILD").toBe(1);
    for (const field of ["nonce", "lease", "generation"])
      expect(new Set(own.map((value) => value[field])).size, `PRIVATE_WORKER_${field}`).toBe(2);
    const times = JSON.parse(readFileSync(join(reports, "unit-timings.json"), "utf8"));
    expect(Object.keys(times.files).sort()).toEqual([
      "tests/odysseus.test.ts",
      "tests/penelope.test.ts",
    ]);
    const summary = JSON.parse(readFileSync(join(reports, "unit-worker-summary.json"), "utf8"));
    expect(summary.proofPassed).toBe(true);
    expect(summary.cleanupPassed).toBe(true);
    expect(summary.preparedTree.preparationMs).toBeGreaterThan(0);
    for (const phase of summary.workerPhases) expect(phase.dependencyCopyMs).toBe(0);
    expect(readFileSync(join(root, pending), "utf8")).toContain("owns this screenshot");
    const diagnosticRoot = join(reports, "unit-worker-diagnostics");
    const invocation = join(diagnosticRoot, readdirSync(diagnosticRoot)[0]!);
    expect(
      readdirSync(invocation).some((worker) => existsSync(join(invocation, worker, produced))),
      "COW_DIAGNOSTICS_SURVIVE_VIEW_REMOVAL",
    ).toBe(true);
    const checkouts = JSON.parse(readFileSync(join(reports, "unit-worker-checkouts.json"), "utf8"));
    for (const checkout of checkouts)
      expect(existsSync(resolve(root, checkout.workspace))).toBe(false);
    passed = true;
  } finally {
    if (passed) rmSync(root, { recursive: true, force: true });
    else console.error(`Prepared queue control retained its owned fixture for diagnosis: ${root}`);
  }
}, 60_000);

test("prepared changed worker selecting both ordinary and browser-runtime files runs each batch once with valid copied authority (#4587)", async () => {
  const fixture = invocationFixture(dirname(resolve(import.meta.dir, "../..")));
  const { root, write } = fixture;
  const reports = join(root, "tmp/prepared-mixed-reports"),
    shared = join(root, "tmp/shared");
  mkdirSync(shared, { recursive: true });
  write(
    "scripts/changed-unit-worker.ts",
    readFileSync(join(import.meta.dir, "../changed-unit-worker.ts"), "utf8"),
  );
  write(
    "scripts/runtime-test-builds.ts",
    readFileSync(join(root, "scripts/runtime-test-builds.ts"), "utf8").replaceAll(
      '["ui-react", "ui-server", "core"]',
      '["ithaca"]',
    ),
  );
  const ordinary = "tests/ordinary.test.ts";
  const browserRuntime = "packages/ui-react/tests/chat-focus-runtime.test.ts";
  const body = (
    label: string,
    pkgImport: string,
    invImport: string,
  ) => `import {test,expect} from "bun:test";
import {cargo} from ${JSON.stringify(pkgImport)};
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {invocationBuild} from ${JSON.stringify(invImport)};
test("${label} batch adopts shared prepared build",()=>{
  expect(cargo).toBe(2);
  const root=process.cwd(),record=invocationBuild(root,["ithaca","troy"]);
  expect(record?.preparedSource,"MIXED_BATCH_USES_PREPARED_BUILD").toBeDefined();
  expect(record!.build.kind).toBe("workspace-build-copy");
  expect(process.env.BRAIN_TEST_PREPARED_TREE,"PREPARED_ENV_CONSUMED_BEFORE_BATCHES").toBeUndefined();
  expect(process.env.BRAIN_TEST_SPLIT_BATCH_BUILD,"SPLIT_TICKET_CONSUMED_BEFORE_TESTS").toBeUndefined();
  writeFileSync(join(${JSON.stringify(shared)},"${label}.json"),JSON.stringify({build:record!.build.id,generation:record!.build.generation,jobs:record!.build.jobs}));
});\n`;
  write(ordinary, body("ordinary", "../packages/ithaca/src/index", "../scripts/test-invocation"));
  write(
    browserRuntime,
    body("browser", "../../troy/src/index", "../../../scripts/test-invocation"),
  );
  runGit(root, "init", "-q");
  runGit(root, "add", ".");
  runGit(root, "commit", "-qm", "Mixed prepared baseline");
  const base = runGit(root, "rev-parse", "HEAD");
  write("packages/ithaca/src/index.ts", "export const cargo=2;\n");
  write("packages/troy/src/index.ts", "export const cargo=2;\n");
  let passed = false;
  try {
    await runUnitWorkers(root, [], undefined, reports, { changed: base, workers: 1 });
    const times = JSON.parse(readFileSync(join(reports, "unit-timings.json"), "utf8"));
    expect(Object.keys(times.files).sort(), "BOTH_MIXED_FILES_RUN_EXACTLY_ONCE").toEqual([
      browserRuntime,
      ordinary,
    ]);
    const validated = validateUnitReports(
      [browserRuntime, ordinary],
      readFileSync(join(reports, "unit-report.xml"), "utf8"),
      times,
      true,
    );
    expect(validated.pass).toBe(2);
    expect(validated.failures).toBe(0);
    const ord = JSON.parse(readFileSync(join(shared, "ordinary.json"), "utf8"));
    const bro = JSON.parse(readFileSync(join(shared, "browser.json"), "utf8"));
    expect(ord.build, "BOTH_BATCHES_SHARE_ONE_PREPARED_BUILD").toBe(bro.build);
    expect(ord.generation, "BOTH_BATCHES_ADOPT_SAME_CURRENT_GENERATION").toBe(bro.generation);
    expect(ord.jobs, "PREPARED_SINGLE_WORKSPACE_USES_JOBS_2").toBe(2);
    expect(bro.jobs, "PREPARED_SINGLE_WORKSPACE_USES_JOBS_2_BROWSER").toBe(2);
    const preparedReceipts = readdirSync(reports).filter((name) =>
      /^unit-prepared-build-.*-probe\.json$/.test(name),
    );
    expect(preparedReceipts, "ONE_PREPARED_BUILD_FOR_MIXED_SELECTION").toHaveLength(1);
    const preparedProbe = JSON.parse(readFileSync(join(reports, preparedReceipts[0]!), "utf8"));
    expect(preparedProbe.jobs, "PREPARED_RECEIPT_RECORDS_JOBS_2").toBe(2);
    expect(preparedProbe.id).toBe(ord.build);
    // The read-only overlay lower layer exposes the prepared build's own probe in worker/tmp;
    // verify the worker itself produced zero additional build probes.
    const extraWorkerBuilds = readdirSync(reports)
      .filter((name) => /^unit-worker-1-build-.*-probe\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(reports, name), "utf8")))
      .filter((probe) => probe.id !== preparedProbe.id);
    expect(extraWorkerBuilds, "NO_REBUILD_INSIDE_PREPARED_MIXED_WORKER").toEqual([]);
    const summary = JSON.parse(readFileSync(join(reports, "unit-worker-summary.json"), "utf8"));
    expect(summary.proofPassed).toBe(true);
    expect(summary.cleanupPassed).toBe(true);
    passed = true;
  } finally {
    if (passed) rmSync(root, { recursive: true, force: true });
    else console.error(`Prepared mixed fixture retained for diagnosis: ${root}`);
  }
}, 60_000);

test("generation drift in batch 0 of a mixed prepared worker revokes batch 1 copied handoff and rebuilds serially (#4587, #5178)", async () => {
  const fixture = invocationFixture(dirname(resolve(import.meta.dir, "../..")));
  const { root, write } = fixture;
  const reports = join(root, "tmp/prepared-mixed-drift-reports"),
    shared = join(root, "tmp/shared");
  mkdirSync(shared, { recursive: true });
  write(
    "scripts/changed-unit-worker.ts",
    readFileSync(join(import.meta.dir, "../changed-unit-worker.ts"), "utf8"),
  );
  write(
    "scripts/runtime-test-builds.ts",
    readFileSync(join(root, "scripts/runtime-test-builds.ts"), "utf8").replaceAll(
      '["ui-react", "ui-server", "core"]',
      '["ithaca"]',
    ),
  );
  const ordinary = "tests/ordinary.test.ts";
  const browserRuntime = "packages/ui-react/tests/chat-focus-runtime.test.ts";
  write(
    ordinary,
    `import {test,expect} from "bun:test";
import {cargo} from "../packages/ithaca/src/index";
import {invocationBuild} from "../scripts/test-invocation";
test("batch 0 drifts generation",async()=>{
  expect(cargo).toBe(2);
  expect(invocationBuild(process.cwd(),["ithaca"])?.build.kind).toBe("workspace-build-copy");
  const clean=Bun.spawn([process.execPath,"scripts/clean.ts"],{cwd:process.cwd(),stdout:"inherit",stderr:"inherit"});
  expect(await clean.exited).toBe(0);
});\n`,
  );
  write(
    browserRuntime,
    `import {test,expect} from "bun:test";
import {cargo} from "../../troy/src/index";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {invocationBuild} from "../../../scripts/test-invocation";
test("batch 1 rebuilds serially after drift",()=>{
  expect(cargo).toBe(2);
  const record=invocationBuild(process.cwd(),["ithaca","troy"]);
  expect(record,"BATCH1_REBUILT_FRESH_AUTHORITY").toBeDefined();
  expect(record!.preparedSource,"REBUILT_BATCH1_IS_NOT_COPIED").toBeUndefined();
  expect(record!.build.kind,"REBUILT_BATCH1_KIND").toBe("workspace-build");
  expect(record!.build.jobs,"REBUILT_BATCH1_STAYS_SERIAL").toBe(1);
  writeFileSync(join(${JSON.stringify(shared)},"batch1.json"),JSON.stringify({kind:record!.build.kind,jobs:record!.build.jobs}));
});\n`,
  );
  runGit(root, "init", "-q");
  runGit(root, "add", ".");
  runGit(root, "commit", "-qm", "Mixed drift baseline");
  const base = runGit(root, "rev-parse", "HEAD");
  write("packages/ithaca/src/index.ts", "export const cargo=2;\n");
  write("packages/troy/src/index.ts", "export const cargo=2;\n");
  let passed = false;
  try {
    await runUnitWorkers(root, [], undefined, reports, { changed: base, workers: 1 });
    const batch1 = JSON.parse(readFileSync(join(shared, "batch1.json"), "utf8"));
    expect(batch1).toEqual({ kind: "workspace-build", jobs: 1 });
    const preparedReceipts = readdirSync(reports).filter((name) =>
      /^unit-prepared-build-.*-probe\.json$/.test(name),
    );
    expect(preparedReceipts).toHaveLength(1);
    const preparedProbe = JSON.parse(readFileSync(join(reports, preparedReceipts[0]!), "utf8"));
    const workerRebuilds = readdirSync(reports)
      .filter((name) => /^unit-worker-1-build-.*-probe\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(reports, name), "utf8")))
      .filter((probe) => probe.id !== preparedProbe.id);
    expect(workerRebuilds, "BATCH1_REBUILT_ONCE_AFTER_GENERATION_DRIFT").toHaveLength(1);
    expect(workerRebuilds[0]!.jobs).toBe(1);
    passed = true;
  } finally {
    if (passed) rmSync(root, { recursive: true, force: true });
    else console.error(`Prepared mixed drift fixture retained for diagnosis: ${root}`);
  }
}, 60_000);

test("explicit-file prepared overlay workers share one --jobs=2 build across dynamic queue chunks (#5178)", async () => {
  const fixture = invocationFixture(dirname(resolve(import.meta.dir, "../..")));
  const { root, write } = fixture;
  const reports = join(root, "tmp/prepared-explicit-reports"),
    shared = join(root, "tmp/shared");
  mkdirSync(shared, { recursive: true });
  write(
    "scripts/runtime-test-builds.ts",
    readFileSync(join(root, "scripts/runtime-test-builds.ts"), "utf8").replaceAll(
      '["ui-react", "ui-server", "core"]',
      '["ithaca"]',
    ),
  );
  const files = [
    "tests/alpha.test.ts",
    "tests/beta.test.ts",
    "tests/gamma.test.ts",
    "tests/delta.test.ts",
    "packages/ui-react/tests/chat-focus-runtime.test.ts",
  ];
  for (const [idx, file] of files.entries()) {
    const isBrowser = file.startsWith("packages/");
    const invImport = isBrowser ? "../../../scripts/test-invocation" : "../scripts/test-invocation";
    const pkgImport = isBrowser ? "../../ithaca/src/index" : "../packages/ithaca/src/index";
    write(
      file,
      `import {test,expect} from "bun:test";
import {cargo} from ${JSON.stringify(pkgImport)};
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {invocationBuild} from ${JSON.stringify(invImport)};
test("explicit prepared file ${idx}",()=>{
  expect(cargo).toBe(1);
  const record=invocationBuild(process.cwd(),["ithaca","troy"]);
  expect(record?.preparedSource,"EXPLICIT_PREPARED_QUEUE_USES_SHARED_BUILD").toBeDefined();
  expect(record!.build.kind).toBe("workspace-build-copy");
  expect(record!.build.jobs).toBe(2);
  writeFileSync(join(${JSON.stringify(shared)},"file-${idx}.json"),JSON.stringify({build:record!.build.id,jobs:record!.build.jobs,generation:record!.build.generation}));
});\n`,
    );
  }
  runGit(root, "init", "-q");
  runGit(root, "add", ".");
  runGit(root, "commit", "-qm", "Explicit prepared fixture");
  let passed = false;
  try {
    await runUnitWorkers(root, files, undefined, reports, { workers: 2, preparedTree: true });
    const times = JSON.parse(readFileSync(join(reports, "unit-timings.json"), "utf8"));
    expect(Object.keys(times.files).sort(), "EXPLICIT_PREPARED_EXACT_1X_UNION").toEqual(
      [...files].sort(),
    );
    const validated = validateUnitReports(
      files,
      readFileSync(join(reports, "unit-report.xml"), "utf8"),
      times,
      false,
    );
    expect(validated.pass).toBe(files.length);
    expect(validated.failures).toBe(0);
    const observations = files.map((_, idx) =>
      JSON.parse(readFileSync(join(shared, `file-${idx}.json`), "utf8")),
    );
    expect(new Set(observations.map((o) => o.build)).size, "ONE_SHARED_PREPARED_BUILD_ID").toBe(1);
    expect(
      observations.every((o) => o.jobs === 2),
      "ALL_CHUNKS_ADOPT_JOBS_2_PREPARED_BUILD",
    ).toBe(true);
    const preparedReceipts = readdirSync(reports).filter((name) =>
      /^unit-prepared-build-.*-probe\.json$/.test(name),
    );
    expect(preparedReceipts, "ONE_PREPARED_BUILD_PROBE").toHaveLength(1);
    const preparedProbe = JSON.parse(readFileSync(join(reports, preparedReceipts[0]!), "utf8"));
    expect(preparedProbe.jobs).toBe(2);
    const extraWorkerBuilds = readdirSync(reports)
      .filter((name) => /^unit-worker-\d+-build-.*-probe\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(reports, name), "utf8")))
      .filter((probe) => probe.id !== preparedProbe.id);
    expect(extraWorkerBuilds, "ZERO_PER_WORKER_REBUILDS").toEqual([]);
    const summary = JSON.parse(readFileSync(join(reports, "unit-worker-summary.json"), "utf8"));
    expect(summary.proofPassed).toBe(true);
    expect(summary.cleanupPassed).toBe(true);
    expect(summary.preparedTree.preparationMs).toBeGreaterThan(0);
    for (const phase of summary.workerPhases) expect(phase.dependencyCopyMs).toBe(0);
    passed = true;
  } finally {
    if (passed) rmSync(root, { recursive: true, force: true });
    else console.error(`Explicit prepared fixture retained for diagnosis: ${root}`);
  }
}, 60_000);

test("changed selections with only ordinary files merge successfully and keep wholly empty selection semantics", async () => {
  const { root, write } = invocationFixture();
  try {
    write(
      "scripts/changed-unit-worker.ts",
      readFileSync(join(import.meta.dir, "../changed-unit-worker.ts"), "utf8"),
    );
    // These are selection fixtures, so retain the tiny real compiler target.
    write(
      "scripts/runtime-test-builds.ts",
      readFileSync(join(root, "scripts/runtime-test-builds.ts"), "utf8").replaceAll(
        '["ui-react", "ui-server", "core"]',
        '["ithaca"]',
      ),
    );
    const ordinary = "tests/ordinary.test.ts";
    for (const file of [
      ordinary,
      "scripts/tests/workspace-lease.test.ts",
      "packages/ui-react/tests/chat-focus-runtime.test.ts",
    ])
      write(
        file,
        'import {test,expect} from "bun:test";test("Ithaca selection",()=>expect(true).toBe(true));\n',
      );
    runGit(root, "init", "-q");
    runGit(root, "add", ".");
    runGit(root, "commit", "-qm", "Selection baseline");
    const base = runGit(root, "rev-parse", "HEAD");
    write(ordinary, readFileSync(join(root, ordinary), "utf8") + "// Changed ordinary fixture.\n");
    for (const empty of [false, true]) {
      if (empty) {
        runGit(root, "add", ".");
        runGit(root, "commit", "-qm", "Selection complete");
      }
      const child = Bun.spawn(
        [process.execPath, "scripts/changed-unit-worker.ts", empty ? "HEAD" : base, "1/1"],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code, "CHANGED_ONLY_ORDINARY_REPORT_MERGES: " + stdout + stderr).toBe(0);
      const selection = JSON.parse(readFileSync(join(root, "tmp/unit-selection.json"), "utf8"));
      expect(selection).toMatchObject({ selected: empty ? 0 : 1, assigned: empty ? 0 : 1 });
      const xml = readFileSync(join(root, "tmp/unit-report.xml"), "utf8");
      const timings = JSON.parse(readFileSync(join(root, "tmp/unit-timings.json"), "utf8"));
      expect(validateUnitReports(empty ? [] : [ordinary], xml, timings, empty).tests).toBe(
        empty ? 0 : 1,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(root + "-output.log", { force: true });
  }
}, 60_000);

test("buildWorkQueue orders heavy/unweighted files first, packs lightweight reviewed files, and separates batch kinds (#5182)", () => {
  const files = [
    "tests/heavy-a.test.ts",
    "tests/heavy-b.test.ts",
    "tests/unweighted.test.ts",
    "tests/light-1.test.ts",
    "tests/light-2.test.ts",
    "tests/light-3.test.ts",
    "scripts/tests/browser-determinism-container.test.ts",
  ];
  const costs: Record<string, number> = {
    "tests/heavy-a.test.ts": 42,
    "tests/heavy-b.test.ts": 12,
    "tests/light-1.test.ts": 0.4,
    "tests/light-2.test.ts": 0.5,
    "tests/light-3.test.ts": 0.3,
    "scripts/tests/browser-determinism-container.test.ts": 1.2,
  };
  const chunks = buildWorkQueue(files, costs);
  // Exact 1x file coverage.
  expect(chunks.flat().sort(), "QUEUE_EXACT_FILE_UNION").toEqual([...files].sort());
  // Heaviest files start first as single-file chunks.
  expect(chunks[0], "HEAVIEST_FIRST").toEqual(["tests/heavy-a.test.ts"]);
  expect(chunks[1], "SECOND_HEAVIEST").toEqual(["tests/heavy-b.test.ts"]);
  // Unweighted file runs alone so an unknown slow file never traps light files behind it.
  expect(chunks, "UNWEIGHTED_ISOLATED").toContainEqual(["tests/unweighted.test.ts"]);
  // Lightweight reviewed ordinary files pack together, separate from docker-classified files.
  const dockerChunk = chunks.find((c) =>
    c.includes("scripts/tests/browser-determinism-container.test.ts"),
  )!;
  expect(dockerChunk, "DOCKER_BATCH_SEPARATE").toEqual([
    "scripts/tests/browser-determinism-container.test.ts",
  ]);
  const lightChunk = chunks.find((c) => c.includes("tests/light-1.test.ts"))!;
  expect(lightChunk.sort(), "LIGHTWEIGHT_PACKED").toEqual([
    "tests/light-1.test.ts",
    "tests/light-2.test.ts",
    "tests/light-3.test.ts",
  ]);
});

test("buildWorkQueue batches bulk lightweight files into larger chunks while tapering final tail chunks small", () => {
  const bulk = Array.from(
    { length: 120 },
    (_, i) => `tests/bulk-${String(i).padStart(3, "0")}.test.ts`,
  );
  const costs: Record<string, number> = Object.fromEntries(bulk.map((file) => [file, 1]));
  const chunks = buildWorkQueue(bulk, costs);
  expect(chunks.flat().sort()).toEqual([...bulk].sort());
  // First 80s of lightweight work packs into 20s bulk chunks (4 chunks of 20 files),
  // while the final 40s tapers to <=5s tail chunks (8 chunks of 5 files).
  expect(chunks[0]!.length).toBeGreaterThanOrEqual(15);
  expect(chunks.at(-1)!.length).toBeLessThanOrEqual(5);
  expect(chunks.length).toBeLessThan(20);
});

test("dynamic in-runner work queue balances a slow file across two concurrent workers with one build each and strict 1x reports (#5182)", async () => {
  const w1 = invocationFixture();
  const w2 = invocationFixture();
  const container = mkdtempSync(join(tmpdir(), "odysseus-dyn-queue-"));
  const shared = join(container, "signals");
  mkdirSync(shared, { recursive: true });
  const slowFile = "tests/a-slow.test.ts";
  const fastFiles = [1, 2, 3, 4, 5].map((i) => `tests/b-fast-${i}.test.ts`);
  const files = [slowFile, ...fastFiles];
  const slowSource = `import { expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
test("slow file waits until sibling worker pulls 4 fast files", async () => {
  const shared = ${JSON.stringify(shared)};
  writeFileSync(join(shared, "slow-started"), "1");
  const deadline = Date.now() + 15_000;
  while (readdirSync(shared).filter(f => f.startsWith("fast-")).length < 4 && Date.now() < deadline) {
    await Bun.sleep(25);
  }
  const completedFast = readdirSync(shared).filter(f => f.startsWith("fast-")).length;
  expect(completedFast, "SIBLING_PULLED_EXTRA_FILES_WHILE_SLOW_RAN").toBeGreaterThanOrEqual(4);
});
`;
  const fastSource = (i: number) => `import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
test("fast file ${i}", async () => {
  const shared = ${JSON.stringify(shared)};
  const deadline = Date.now() + 10_000;
  while (!existsSync(join(shared, "slow-started")) && Date.now() < deadline) await Bun.sleep(15);
  writeFileSync(join(shared, "fast-${i}"), "1");
  expect(${i}).toBe(${i});
});
`;
  const queueWorkerScript = resolve(import.meta.dir, "../unit-queue-worker.ts");
  for (const w of [w1, w2]) {
    w.write(slowFile, slowSource);
    for (const [idx, f] of fastFiles.entries()) w.write(f, fastSource(idx + 1));
  }
  const chunks = buildWorkQueue(files, {});
  const queue = startWorkQueueServer(container, chunks, 2);
  try {
    const spawnWorker = (workerRoot: string, index: number) => {
      const child = Bun.spawn(
        [process.execPath, queueWorkerScript, workerRoot, container, String(index), queue.token],
        {
          cwd: workerRoot,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).then(([code, out, err]) => ({ code, output: out + err }));
    };
    const [r1, r2] = await Promise.all([spawnWorker(w1.root, 0), spawnWorker(w2.root, 1)]);
    expect(r1.code, "WORKER_1_EXIT: " + r1.output).toBe(0);
    expect(r2.code, "WORKER_2_EXIT: " + r2.output).toBe(0);
    expect(queue.complete(), "ALL_CHUNKS_DISPATCHED").toBe(true);
    expect(queue.assigned.flat().sort(), "ASSIGNED_UNION_EXACT").toEqual([...files].sort());
    // The worker that did NOT run the slow file must have pulled >= 4 of the 5 fast files.
    const slowOwner = queue.assigned[0]!.includes(slowFile) ? 0 : 1;
    const fastOwner = 1 - slowOwner;
    expect(
      queue.assigned[fastOwner]!.length,
      "FAST_WORKER_PULLED_EXTRA_CHUNKS",
    ).toBeGreaterThanOrEqual(4);
    // Each worker built its private tree ONCE across all chunks it executed.
    for (const [idx, w] of [w1, w2].entries()) {
      const builds = readdirSync(join(w.root, "tmp")).filter((f) =>
        /^build-.*-probe\.json$/.test(f),
      );
      expect(builds, `ONE_BUILD_PER_QUEUE_WORKER_${idx + 1}`).toHaveLength(1);
    }
    // Reconcile both workers' reports and verify exact 1x coverage plus duplicate/drop refusal.
    const reports = [w1, w2].map((w, idx) => {
      const xml = readFileSync(join(w.root, "tmp/unit-report.xml"), "utf8");
      const timings = JSON.parse(readFileSync(join(w.root, "tmp/unit-timings.json"), "utf8"));
      validateUnitReports(queue.assigned[idx]!, xml, timings, false);
      return { xml, timings };
    });
    const totals = { tests: 0, failures: 0, skipped: 0, assertions: 0, time: 0 };
    for (const rep of reports) {
      const tag = /<testsuites\b[^>]*>/.exec(rep.xml)![0];
      for (const k of Object.keys(totals) as (keyof typeof totals)[])
        totals[k] += Number(new RegExp(`\\s${k}="([^"]+)"`).exec(tag)![1]);
    }
    const mergedXml =
      `<testsuites ${Object.entries(totals)
        .map(([k, v]) => `${k}="${v}"`)
        .join(" ")}>\n` +
      reports
        .map((r) =>
          r.xml.replace(/^[\s\S]*?<testsuites\b[^>]*>/, "").replace(/<\/testsuites>\s*$/, ""),
        )
        .join("\n") +
      "\n</testsuites>\n";
    const mergedTimings = {
      version: 1,
      files: Object.assign({}, ...reports.map((r) => r.timings.files)),
    };
    const validated = validateUnitReports(files, mergedXml, mergedTimings, false);
    expect(validated.pass, "ALL_SIX_FILES_PASSED_ONCE").toBe(6);
    expect(validated.failures).toBe(0);
    // Dropped file refuses loudly.
    const dropped = structuredClone(mergedTimings);
    delete dropped.files[fastFiles[0]!];
    expect(
      () => validateUnitReports(files, mergedXml, dropped, false),
      "DROPPED_FILE_REFUSED",
    ).toThrow();
    // Duplicate file in XML refuses loudly.
    const dupSuite = /<testsuite\b[\s\S]*?<\/testsuite>/.exec(mergedXml)![0];
    const dupXml = mergedXml.replace("</testsuites>", `${dupSuite}\n</testsuites>`);
    expect(
      () => validateUnitReports(files, dupXml, mergedTimings, false),
      "DUPLICATE_FILE_REFUSED",
    ).toThrow();
  } finally {
    queue.dispose();
    rmSync(container, { recursive: true, force: true });
    rmSync(w1.root, { recursive: true, force: true });
    rmSync(w2.root, { recursive: true, force: true });
  }
}, 60_000);

test("the prepared tree reuses what its checkout built from the same inputs and compiles the rest (#5808)", async () => {
  const fixture = invocationFixture(dirname(resolve(import.meta.dir, "../..")));
  const { root, write } = fixture;
  const reports = join(root, "tmp/prepared-seed-reports"),
    shared = join(root, "tmp/shared");
  mkdirSync(shared, { recursive: true });
  write(
    "tests/voyage.test.ts",
    `import {test} from "bun:test";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
test("the prepared tree's outputs", () => {
  for (const name of ["ithaca","troy"])
    writeFileSync(join(${JSON.stringify(shared)},name+".js"),readFileSync(join(process.cwd(),"packages",name,"dist/index.js"),"utf8"));
});\n`,
  );
  runGit(root, "init", "-q");
  runGit(root, "add", ".");
  runGit(root, "commit", "-qm", "Seed fixture");
  // The checkout builds both packages, as the hosted unit job's background build does.
  const built = Bun.spawnSync([process.execPath, "scripts/build.ts", "--jobs=2"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(built.exitCode, new TextDecoder().decode(built.stderr)).toBe(0);
  // Then troy's committed source moves on: the checkout's troy build no longer matches it.
  write(
    "packages/troy/src/index.ts",
    'export const cargo = 2; export const port = (value?: { name?: string }) => value?.name ?? "Ithaca";\n',
  );
  runGit(root, "add", ".");
  runGit(root, "commit", "-qm", "Troy changes after the checkout built");
  let passed = false;
  try {
    await runUnitWorkers(root, ["tests/voyage.test.ts"], undefined, reports, {
      workers: 2,
      preparedTree: true,
    });
    const receipts = readdirSync(reports).filter((name) =>
      /^unit-prepared-build-.*-probe\.json$/.test(name),
    );
    expect(receipts).toHaveLength(1);
    const probe = JSON.parse(readFileSync(join(reports, receipts[0]!), "utf8"));
    const reused = Object.fromEntries(
      probe.packages.map((pkg: { name: string; reused?: boolean }) => [
        pkg.name,
        pkg.reused === true,
      ]),
    );
    expect(reused.ithaca, "SEEDED_PACKAGE_REUSED").toBe(true);
    expect(reused.troy, "STALE_SEED_RECOMPILED").toBe(false);
    expect(
      readFileSync(join(shared, "troy.js"), "utf8"),
      "TROY_BUILT_FROM_ITS_OWN_SOURCE",
    ).toContain("cargo = 2");
    expect(readFileSync(join(shared, "ithaca.js"), "utf8")).toContain("cargo = 1");
    const summary = JSON.parse(readFileSync(join(reports, "unit-worker-summary.json"), "utf8"));
    expect(summary.proofPassed).toBe(true);
    expect(summary.cleanupPassed).toBe(true);
    expect(summary.preparedTree.buildSeedMs).toBeGreaterThan(0);
    passed = true;
  } finally {
    if (passed) rmSync(root, { recursive: true, force: true });
    else console.error(`Prepared seed fixture retained for diagnosis: ${root}`);
  }
}, 60_000);
