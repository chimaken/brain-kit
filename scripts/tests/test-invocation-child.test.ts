import { expect, spyOn, test } from "bun:test";
import { until } from "../../tests/helpers/until";
import * as fs from "node:fs";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEADLINE_FACTOR_ENV } from "../test-deadlines";
import { INVOCATION_DRAIN_CAP_MS, invocationChild } from "../test-invocation-child";
import { processIdentity } from "../workspace-lease.mjs";

test("a process disappearing during a procfs read cannot fail a completed invocation", async () => {
  // Linux returns ESRCH when an opened /proc/<pid>/stat loses its process
  // before read(2), rather than ENOENT from opening an already absent path.
  const transient = Bun.spawn([process.execPath, "-e", "setInterval(()=>{},1000)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  const stat = openSync(`/proc/${transient.pid}/stat`, "r");
  transient.kill("SIGKILL");
  await transient.exited;
  const nativeRead = fs.readFileSync;
  const child = invocationChild([
    process.execPath,
    "-e",
    'console.log("Odysseus completed");process.exitCode=21;',
  ]);
  let reader: ReturnType<typeof spyOn> | undefined;
  try {
    expect(() => nativeRead(stat, "utf8"), "THE_KERNEL_SUPPLIES_THE_REAL_PROCFS_RACE").toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
    await child.ready;
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(21);
    expect(stdout).toBe("Odysseus completed\n");
    expect(stderr).toBe("");
    let raced = 0;
    // Interpose only the cleanup scan's first procfs read. Every other read
    // stays native, and the error itself comes from the dead process's FD.
    reader = spyOn(fs, "readFileSync").mockImplementation(((
      path: fs.PathOrFileDescriptor,
      options?: Parameters<typeof fs.readFileSync>[1],
    ) => {
      if (typeof path === "string" && /^\/proc\/\d+\/stat$/.test(path) && raced++ === 0)
        return Reflect.apply(nativeRead, fs, [stat, options]);
      return Reflect.apply(nativeRead, fs, [path, options]);
    }) as typeof fs.readFileSync);
    await expect(
      child.finish(),
      "VANISHED_PROCESS_CANNOT_FAIL_COMPLETED_INVOCATION",
    ).resolves.toBeUndefined();
    expect(raced, "THE_CLEANUP_SCAN_EXERCISED_THE_RACE").toBeGreaterThan(0);
    expect(await child.exited, "COMMAND_STATUS_SURVIVES_CLEANUP").toBe(21);
    expect(child.signalCode).toBeNull();
  } finally {
    reader?.mockRestore();
    await child.finish().catch(() => {});
    closeSync(stat);
  }
});

test("an unexpected procfs read failure still refuses invocation cleanup", async () => {
  const child = invocationChild([process.execPath, "-e", 'console.log("Penelope completed");']);
  const nativeRead = fs.readFileSync;
  let reader: ReturnType<typeof spyOn> | undefined;
  try {
    await child.ready;
    expect(await child.exited).toBe(0);
    await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const failure = Object.assign(new Error("procfs access refused"), { code: "EACCES" });
    reader = spyOn(fs, "readFileSync").mockImplementation(((
      path: fs.PathOrFileDescriptor,
      options?: Parameters<typeof fs.readFileSync>[1],
    ) => {
      if (typeof path === "string" && /^\/proc\/\d+\/stat$/.test(path)) throw failure;
      return Reflect.apply(nativeRead, fs, [path, options]);
    }) as typeof fs.readFileSync);
    await expect(child.finish(), "UNEXPECTED_PROCFS_ERRORS_STILL_FAIL_CLOSED").rejects.toBe(
      failure,
    );
  } finally {
    reader?.mockRestore();
    await child.finish().catch(() => {});
  }
});

test("cancellation before the anchor handshake never launches the command", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-anchor-start-"));
  const marker = join(root, "launched");
  const child = invocationChild([
    process.execPath,
    "-e",
    `require("fs").writeFileSync(${JSON.stringify(marker)},"launched");`,
  ]);
  try {
    const stopped = child.stop("SIGTERM");
    await expect(child.ready).rejects.toThrow("before command startup");
    await Promise.all([
      stopped,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited).not.toBe(0);
    expect(existsSync(marker), "CANCEL_BEFORE_LAUNCH_HAS_NO_COMMAND").toBe(false);
    expect(child.cancelled).toBe(true);
  } finally {
    await child.finish();
    rmSync(root, { recursive: true, force: true });
  }
});

test("normal completion preserves command status and stops descendants after both output EOFs", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-anchor-finish-"));
  const marker = join(root, "descendant");
  const child = invocationChild([
    "node",
    "-e",
    `
const fs=require("node:fs"), {spawn}=require("node:child_process");
const c=spawn("node",["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});c.unref();
fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:c.pid,start:fs.readFileSync("/proc/"+c.pid+"/stat","utf8").split(") ")[1].split(" ")[19]}));
console.log("Odysseus stdout");console.error("Penelope stderr");process.exitCode=21;`,
  ]);
  let descendant: { pid: number; start: string } | undefined;
  try {
    await child.ready;
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    descendant = JSON.parse(readFileSync(marker, "utf8"));
    expect(code, "ACTUAL_COMMAND_EXIT_CODE").toBe(21);
    expect(stdout).toBe("Odysseus stdout\n");
    expect(stderr).toBe("Penelope stderr\n");
    expect(child.resourceUsage()?.cpuTime.user).toBeGreaterThan(0);
    expect(processIdentity(descendant!.pid)?.start, "DESCENDANT_OUTLIVES_COMMAND_AND_OUTPUT").toBe(
      descendant!.start,
    );
    await child.finish();
    await until(
      () => processIdentity(descendant!.pid)?.start !== descendant!.start,
      "FINISH_STOPS_OWNED_GROUP",
      1_000,
    );
    expect(processIdentity(descendant!.pid)?.start, "FINISH_STOPS_OWNED_GROUP").not.toBe(
      descendant!.start,
    );
    expect(child.cancelled).toBe(false);
    expect(child.signalCode).toBeNull();
    expect(await child.exited).toBe(21);
  } finally {
    await child.stop("SIGTERM");
    await child.finish();
    if (descendant && processIdentity(descendant.pid)?.start === descendant.start)
      process.kill(descendant.pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("process-group drain cap stays at 1000 ms unloaded and scales with BRAIN_TEST_DEADLINE_FACTOR", async () => {
  async function runDrain(factor: string | undefined, releaseAfterMs: number) {
    const previous = process.env[DEADLINE_FACTOR_ENV];
    if (factor === undefined) delete process.env[DEADLINE_FACTOR_ENV];
    else process.env[DEADLINE_FACTOR_ENV] = factor;
    const child = invocationChild([process.execPath, "-e", "process.exitCode=0;"]);
    let now = 1_000_000;
    let dateSpy: ReturnType<typeof spyOn> | undefined;
    let sleepSpy: ReturnType<typeof spyOn> | undefined;
    let readdirSpy: ReturnType<typeof spyOn> | undefined;
    let readFileSpy: ReturnType<typeof spyOn> | undefined;
    try {
      await child.ready;
      expect(await child.exited).toBe(0);
      await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const nativeReaddir = fs.readdirSync;
      const nativeRead = fs.readFileSync;
      // Find the live anchor PID from /proc before releasing it, then simulate
      // a lingering group member on virtual time so the test never sleeps.
      let anchorPid = 0;
      for (const name of nativeReaddir("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const cmd = nativeRead(`/proc/${name}/cmdline`, "utf8");
          if (cmd.includes("--anchor") && cmd.includes("process.exitCode=0;")) {
            anchorPid = Number(name);
            break;
          }
        } catch {
          /* a process that exited while listed is skipped */
        }
      }
      expect(anchorPid, "LOCATED_LIVE_ANCHOR").toBeGreaterThan(0);
      const fakePid = "999999";
      const fakeStat = `${fakePid} (odysseus) S 1 ${anchorPid} ${anchorPid} 0 -1 0 0 0 0 0 0 0 0 20 0 1 0 1`;
      dateSpy = spyOn(Date, "now").mockImplementation(() => now);
      sleepSpy = spyOn(Bun, "sleep").mockImplementation((async (ms: number | Date) => {
        now += typeof ms === "number" ? ms : 10;
      }) as typeof Bun.sleep);
      readdirSpy = spyOn(fs, "readdirSync").mockImplementation(((
        path: fs.PathLike,
        options?: unknown,
      ) => {
        if (path === "/proc") return now - 1_000_000 < releaseAfterMs ? [fakePid] : [];
        return Reflect.apply(nativeReaddir, fs, [path, options]);
      }) as typeof fs.readdirSync);
      readFileSpy = spyOn(fs, "readFileSync").mockImplementation(((
        path: fs.PathOrFileDescriptor,
        options?: Parameters<typeof fs.readFileSync>[1],
      ) => {
        if (path === `/proc/${fakePid}/stat`) return fakeStat;
        return Reflect.apply(nativeRead, fs, [path, options]);
      }) as typeof fs.readFileSync);
      await child.finish();
      return { ok: true as const, elapsed: now - 1_000_000 };
    } catch (error) {
      return {
        ok: false as const,
        elapsed: now - 1_000_000,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      dateSpy?.mockRestore();
      sleepSpy?.mockRestore();
      readdirSpy?.mockRestore();
      readFileSpy?.mockRestore();
      if (previous === undefined) delete process.env[DEADLINE_FACTOR_ENV];
      else process.env[DEADLINE_FACTOR_ENV] = previous;
      await child.finish().catch(() => {});
    }
  }

  // Unloaded: 1,500 ms exceeds the 1,000 ms cap and still fails loudly.
  const unloaded = await runDrain(undefined, INVOCATION_DRAIN_CAP_MS + 500);
  expect(unloaded, "UNLOADED_DRAIN_REFUSES_PAST_1000MS").toMatchObject({
    ok: false,
    message: "Invocation process group cleanup incomplete",
  });
  expect(unloaded.elapsed).toBe(INVOCATION_DRAIN_CAP_MS);

  // Loaded (factor=2 -> 2,000 ms): clearing at 1,500 ms succeeds.
  const scaledOk = await runDrain("2", INVOCATION_DRAIN_CAP_MS + 500);
  expect(scaledOk, "SCALED_DRAIN_WAITS_UP_TO_FACTOR_CAP").toEqual({
    ok: true,
    elapsed: INVOCATION_DRAIN_CAP_MS + 500,
  });

  // Loaded (factor=2 -> 2,000 ms): still fails loudly past 2,000 ms.
  const scaledFail = await runDrain("2", INVOCATION_DRAIN_CAP_MS * 2 + 500);
  expect(scaledFail, "SCALED_DRAIN_STILL_REFUSES_PAST_SCALED_CAP").toMatchObject({
    ok: false,
    message: "Invocation process group cleanup incomplete",
  });
  expect(scaledFail.elapsed).toBe(INVOCATION_DRAIN_CAP_MS * 2);
});
