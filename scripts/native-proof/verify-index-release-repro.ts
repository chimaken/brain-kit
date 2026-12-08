/** Verify a constructed native failure, separately from healthy qualification. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { deadlineClientError, deadlineKillEnded } from "./native-release-observation.js";
import { ownedCleanupComplete } from "./verify-owned-remove.js";

function requireFact(value: unknown, name: string): asserts value {
  if (!value) throw new Error(`NATIVE_INDEX_RELEASE_REPRO_${name}`);
}
const read = (path: string): any => JSON.parse(readFileSync(path, "utf8"));
const lines = (path: string): any[] =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

export function verifyIndexReleaseReproduction(directory: string, exitCode: number) {
  requireFact(exitCode === 1, "EXPECTED_EXIT_ONE");
  const fixture: any[] = read(join(directory, "native-fixture.json"));
  const test = fixture.find(
    (row) =>
      row.kind === "command" &&
      JSON.stringify(row.argv?.slice(0, 5)) ===
        JSON.stringify(["/usr/local/bin/bun", "--no-env-file", "test", "--timeout", "30000"]) &&
      row.argv?.[5] === "/repo/scripts/native-proof/hosted-app.test.ts",
  );
  requireFact(
    test?.code === 1 &&
      test.stderr
        .split("\n")
        .some(
          (line: string) =>
            line.startsWith("error: NATIVE_AUTOMATIC_INDEX_COMPLETED: NativeBrainManagerError: ") &&
            deadlineClientError(line),
        ),
    "EXACT_HOSTED_ASSERTION",
  );
  // Every control case must pass; the original hosted case is the only failure.
  const outcomes = [...test.stderr.matchAll(/^\((pass|fail)\) (.+?) \[[\d.]+ms\]$/gm)].map(
    (match) => ({ passed: match[1] === "pass", name: match[2]! }),
  );
  requireFact(
    /\b1 fail\b/.test(test.stderr) &&
      outcomes
        .filter((row) => !row.passed)
        .map((row) => row.name)
        .join("\n") ===
        "native hosted pi uid 0 first/warm admission, health, WebSocket, Stop and cancellation" &&
      ["descriptor records", "cwd records", "descriptor released just after its delete"].every(
        (name) => outcomes.some((row) => row.passed && row.name.includes(name)),
      ),
    "ONLY_INTENDED_CASE_FAILED",
  );
  const cleanup = fixture.at(-1);
  requireFact(ownedCleanupComplete(cleanup), "OWNED_CLEANUP");
  requireFact(
    fixture.some((row) => row.kind === "parent-userns-quota" && row.unchanged === true) &&
      read(join(directory, "runner-quota.json")).unchanged === true,
    "QUOTAS_UNCHANGED",
  );
  const run = join(directory, "run"),
    lifetime = read(join(run, "index-descendant-lifetime.json")),
    pin = lifetime.pinned;
  requireFact(
    lifetime.truncated === false && pin?.closedReason === "native-sync-failed",
    "EXACT_HANDLE_CLOSED",
  );
  const child = lifetime.records.find(
    (row: any) => row.pid === pin.pid && row.mountNamespace === pin.namespace,
  );
  requireFact(
    child?.deadObservedWallAt > pin.openedWallAt && child.deadObservedWallAt < pin.closedWallAt,
    "WORKER_DEAD_WHILE_NAMESPACE_RETAINED",
  );
  const events = lines(join(run, "events.jsonl"));
  const failure = events.find((row) => row.kind === "automatic_index_failed" && row.ordinal === 1);
  requireFact(
    deadlineClientError(failure?.error) &&
      events.some(
        (row) =>
          row.kind === "automatic_index_finished" &&
          row.ordinal === 2 &&
          row.wallAt > failure.wallAt,
      ),
    "FAILED_FIRST_RECOVERED_SECOND",
  );
  const candidates = readdirSync(join(run, "native-release"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => read(join(run, "native-release", name)));
  const evidence = candidates.find((row) =>
    row.samples?.some((sample: any) =>
      sample.namespaceReferences?.some(
        (ref: any) => ref.fd === pin.fd && ref.namespace === pin.namespace,
      ),
    ),
  );
  requireFact(evidence?.code === 137 && evidence.samples.length === 4, "KILLED_SYNC_RETAINED");
  const owner = evidence.samples[0].namespaceReferences.find(
    (ref: any) => ref.fd === pin.fd && ref.namespace === pin.namespace,
  );
  requireFact(
    owner &&
      evidence.samples.every(
        (sample: any) =>
          sample.namespaceReferences.some(
            (ref: any) =>
              ref.pid === owner.pid && ref.fd === pin.fd && ref.namespace === pin.namespace,
          ) &&
          sample.references.length === 0 &&
          sample.mounts.length === 0 &&
          sample.processes.every(
            (process: any) =>
              (process.mountNamespace?.value && process.mountNamespace.value !== pin.namespace) ||
              process.identity?.value?.status?.some((line: string) => /^State:\s+Z\b/.test(line)),
          ) &&
          sample.coverage.processesTruncated === false &&
          sample.coverage.descriptorsTruncated === false &&
          sample.coverage.referencesTruncated === false &&
          sample.coverage.namespaceReferencesTruncated === false &&
          sample.coverage.mountsTruncated === false,
      ),
    "NAMESPACE_ONLY_CORRELATION",
  );
  requireFact(deadlineKillEnded(evidence.signals), "CONNECTION_ABORT");
  const operations = lines(join(run, "native-operations.jsonl"));
  const sameRoot = operations.filter(
    (row) =>
      row.stage === "end" &&
      row.command?.join(" ") === `subvolume sync /brain-fixture ${evidence.root.rootId}`,
  );
  requireFact(
    sameRoot.some((row) => row.code === 137) &&
      sameRoot.some((row) => row.code === 0 && row.wallAt >= pin.closedWallAt),
    "SAME_ROOT_RECLAIMED_AFTER_CLOSE",
  );
  return {
    version: 1,
    kind: "expected-automatic-index-failure",
    qualification: false,
    root: evidence.root,
    namespace: pin.namespace,
    ownerPid: owner.pid,
    descriptor: pin.fd,
    childPid: child.pid,
    childDeadWallAt: child.deadObservedWallAt,
    handleClosedWallAt: pin.closedWallAt,
    failedOrdinal: 1,
    recoveredOrdinal: 2,
    cleanup,
    sameRootSync: sameRoot,
  };
}
