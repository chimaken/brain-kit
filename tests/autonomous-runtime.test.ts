import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PREFETCH_WINDOW = Math.min(3, Math.max(2, Math.floor(availableParallelism() / 2)));

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const PROBE_ORDER: readonly string[] = ["claude", "pi"].flatMap((backend) =>
  [
    "success",
    "unreserved",
    "permission",
    "bridge-permission",
    "revoked",
    "question",
    "unsupported",
    "preaborted",
    "ordinary",
  ].map((scenario) => `${backend}:${scenario}`),
);
const prefetchedProbes = new Map<string, Promise<Settled<any>>>();

async function runProbe(backend: string, scenario: string): Promise<any> {
  const root = mkdtempSync(join(tmpdir(), "brain-autonomous-runtime-"));
  try {
    // Native Claude transport is outside the Bun preload's scope. Run the
    // actual adapters and the fixture API together behind kernel network
    // isolation. No skip/fallback can substitute a fake session manager.
    const child = Bun.spawn(
      [
        "bwrap",
        "--unshare-net",
        "--bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        process.execPath,
        "--preload",
        join(ROOT, "scripts/test-network-child-preload.ts"),
        join(import.meta.dir, "fixtures/autonomous-runtime-probe.ts"),
        backend,
        scenario,
        root,
      ],
      {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH!,
          LANG: "C.UTF-8",
          BRAIN_TEST_DEADLINE_FACTOR: process.env.BRAIN_TEST_DEADLINE_FACTOR ?? "1",
          HOME: join(root, "home"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, err || out).toBe(0);
    const receipt = JSON.parse(out.trim().split("\n").at(-1)!);
    receipt.toolBodyRan = existsSync(join(root, "brain/unauthorized.md"));
    return receipt;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function startProbe(key: string): Promise<Settled<any>> {
  let pending = prefetchedProbes.get(key);
  if (!pending) {
    const [backend, scenario] = key.split(":") as [string, string];
    pending = runProbe(backend, scenario).then(
      (value): Settled<any> => ({ ok: true, value }),
      (error): Settled<any> => ({ ok: false, error }),
    );
    prefetchedProbes.set(key, pending);
  }
  return pending;
}

async function probe(backend: string, scenario: string): Promise<any> {
  const key = `${backend}:${scenario}`;
  const index = PROBE_ORDER.indexOf(key);
  const windowKeys = index >= 0 ? PROBE_ORDER.slice(index, index + PREFETCH_WINDOW) : [key];
  for (const nextKey of windowKeys) startProbe(nextKey);
  const settled = await prefetchedProbes.get(key)!;
  prefetchedProbes.delete(key);
  if (!settled.ok) throw settled.error;
  return settled.value;
}

afterAll(async () => {
  await Promise.allSettled(prefetchedProbes.values());
  prefetchedProbes.clear();
});

for (const backend of ["claude", "pi"])
  describe(`${backend} real autonomous runtime`, () => {
    test("does not persist a session or transcript while preserving runtime identity and usage", async () => {
      const r = await probe(backend, "success");
      expect(r.calls).toBeGreaterThan(0);
      expect(r.frames.filter((f: any) => f.type === "result")).toHaveLength(1);
      expect(r.frames.at(-1).outcome).toBe("success");
      expect(r.frames.map((f: any) => f.type)).not.toContain("session_info");
      expect(r.transcripts, "no persisted runtime history").toEqual([]);
      expect(r.sessions).toEqual([]);
      expect(r.interactiveRows.n).toBe(0);
      expect(r.rollup.origin).toBe("autonomous");
      expect(r.rollup.session_id).toBeNull();
      expect(r.rollup.principal_id).toBeTruthy();
      expect(r.rollup.input_tokens).toBeGreaterThan(0);
      expect(r.rollup.output_tokens).toBeGreaterThan(0);
      expect(r.spans[0].attrs).toContain("brain.runtime.session_id");
      expect(JSON.parse(r.spans[0].attrs)["brain.runtime.session_id"]).toBe(
        r.frames.at(-1).sessionId,
      );
      expect(JSON.parse(r.spans[0].attrs)["brain.backend_id"]).toBe(backend);
      expect(r.reservation.status).toBe("settled");
      expect(r.reservation.principal_id).toBe(r.rollup.principal_id);
      expect(r.reservation.input_tokens).toBeGreaterThan(0);
      expect(r.reservation.output_tokens).toBeGreaterThan(0);
      expect(r.reservation.charged_turns).toBe(1);
      expect(r.reservation.runtime_acquired_at).not.toBeNull();
      expect(r.reservation.observed_cost_usd).toBeGreaterThan(0);
      expect(r.reservation.charged_cost_usd).toBeGreaterThan(0);
    });
    test("an unreserved turn never reaches the actual inference transport", async () => {
      const r = await probe(backend, "unreserved");
      expect(r.calls).toBe(0);
      expect(r.failure.name).toBe("BackendRequestError");
      expect(r.failure.message).toContain("unused active budget reservation");
      expect(r.rollup).toBeNull();
      expect(r.sessions).toEqual([]);
      expect(r.transcripts).toEqual([]);
    });
    test("captures permission checkpoint before denying and aborting without a parked approval", async () => {
      const r = await probe(backend, "permission");
      expect(r.sawExpectedTool, "fixture reached the actual permission gate").toBe(true);
      expect(r.toolBodyRan, "server-selected tools refuse a write effect").toBe(false);
      expect(r.captured, "checkpoint before no-grant denial").toHaveLength(1);
      expect(r.checkpoint).toEqual(r.captured[0]);
      expect(r.checkpoint.kind).toBe("permission");
      expect(r.checkpoint.request.toolName).toBe(backend === "claude" ? "Write" : "write_file");
      expect(r.checkpoint.stateMd).toContain("authority boundary");
      expect(r.frames.at(-1).outcome).toBe("cancelled");
      expect(r.frames.map((f: any) => f.type)).not.toContain("tool_approval_request");
      expect(r.transcripts).toEqual([]);
      expect(r.rollup.origin).toBe("autonomous");
      expect(
        r.rollup.input_tokens,
        "inference before escalation is still accounted",
      ).toBeGreaterThan(0);
      expect(
        r.rollup.output_tokens,
        "inference before escalation is still accounted",
      ).toBeGreaterThan(0);
    });
    test("bridge tools outside the exact server roster escalate before their callback runs", async () => {
      const r = await probe(backend, "bridge-permission");
      expect(r.sawExpectedTool).toBe(true);
      expect(r.captured).toHaveLength(1);
      expect(r.checkpoint.kind, "bridge capabilities do not widen server tool authority").toBe(
        "permission",
      );
      expect(r.checkpoint.request.toolName).toBe(
        backend === "claude" ? "mcp__brain-ui__ask_user" : "ask_user",
      );
      expect(r.frames.at(-1).outcome).toBe("cancelled");
    });
    test("principal revocation visibly aborts the actual in-flight inference", async () => {
      const r = await probe(backend, "revoked");
      expect(r.calls).toBeGreaterThan(0);
      expect(
        r.revocationElapsedMs,
        "revocation check aborts before the host deadline",
      ).toBeLessThan(3000);
      expect(r.frames.at(-1).outcome).toBe("cancelled");
      expect(r.events.map((event: any) => event.event_type)).toContain("principal_revoked");
      expect(r.rollup.outcome).toBe("cancelled");
      expect(r.transcripts).toEqual([]);
      expect(r.captured).toEqual([]);
    });
    test("a question checkpoints and aborts without waiting for a human answer", async () => {
      const r = await probe(backend, "question");
      expect(r.sawExpectedTool).toBe(true);
      expect(r.captured).toHaveLength(1);
      expect(r.checkpoint.kind).toBe("question");
      expect(r.checkpoint.questions).toHaveLength(1);
      expect(r.checkpoint.questions[0].question).toContain("Odysseus");
      expect(r.frames.at(-1).outcome).toBe("cancelled");
      expect(r.transcripts).toEqual([]);
    });
    test("unsupported profiles visibly reject without acquiring or persisting a runtime", async () => {
      const r = await probe(backend, "unsupported");
      expect(r.failure.name).toBe("BackendRequestError");
      expect(r.frames).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "error", code: "AUTONOMOUS_TURN_FAILED" }),
        ]),
      );
      expect(r.calls).toBe(0);
      expect(r.sessions).toEqual([]);
      expect(r.transcripts).toEqual([]);
      expect(r.interactiveRows.n).toBe(0);
      expect(r.rollup.outcome).toBe("error");
    });
    test("an already aborted host signal unwinds without inference or persistence", async () => {
      const r = await probe(backend, "preaborted");
      expect(r.calls).toBe(0);
      expect(r.frames.at(-1).type).toMatch(/result|error/);
      expect(r.sessions).toEqual([]);
      expect(r.transcripts).toEqual([]);
      expect(r.rollup.outcome).toBe("cancelled");
    });
    test("ordinary mode still advertises and persists a resumable session", async () => {
      const r = await probe(backend, "ordinary");
      expect(r.frames[0].type).toBe("session_info");
      expect(r.frames.at(-1).outcome).toBe("success");
      expect(r.transcripts.length).toBeGreaterThan(0);
      expect(r.sessions).toHaveLength(1);
      expect(r.histories[0].length).toBeGreaterThan(0);
    });
  });
