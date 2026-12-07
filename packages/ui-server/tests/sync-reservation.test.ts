import { controlDirectory } from "./helpers/control-directory.js";
import { describe, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrainRoutes } from "../src/routes/brain";
import { installNativeHostFixtures } from "./helpers/native-host-fixture.js";
import type { BrainClient } from "../src/brain/client";
import type { KeytermSettings } from "../src/voice/keyterm-builder";

const { createFixtureHostBoundary: createHostBoundary } = installNativeHostFixtures();

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Child did not reach expected state");
    await Bun.sleep(10);
  }
}

describe("sync reservation", () => {
  test("reserves canonical roots across routes and disconnects, and releases after exit", async () => {
    const root = mkdtempSync(join(tmpdir(), "sync-reservation-"));
    const link = root + "-link";
    // The fixture control channel is outside immutable configuration. Only
    // its existing event file is bound writable; the release file is read-only.
    const control = controlDirectory("odysseus-sync-control-");
    const events = join(control, "events.txt");
    const release = join(control, "release");
    writeFileSync(events, "");
    const script = join(root, "sync.ts");
    writeFileSync(
      script,
      `import { appendFileSync, existsSync } from 'node:fs';
      appendFileSync(${JSON.stringify(events)}, 'start\\n'); console.log('working');
      while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
      appendFileSync(${JSON.stringify(events)}, 'end\\n'); process.exit(1);`,
    );
    symlinkSync(root, link);
    const boundary = createHostBoundary({ brainPath: root, exec: {} });
    const syncingRoots = new Map<string, number>();
    const route = (brainPath: string) =>
      createBrainRoutes({
        syncingRoots,
        brainPath,
        brain: { cliCommand: () => [process.execPath, script] } as BrainClient,
        keyterms: { brainPath } as KeytermSettings,
        exec: {},
        boundary: {
          ...boundary,
          launch: (execution) => boundary.launch({ ...execution, writeFiles: [events] }),
        },
      });
    const first = route(root);
    const second = route(link);
    try {
      const response = await first.request("/brain/sync", { method: "POST" });
      await until(() => readFileSync(events, "utf8").includes("start"));
      const busy = await second.request("/brain/sync", { method: "POST" });
      expect(busy.status).toBe(409);
      expect((await busy.json()).error).toContain("already running");
      await response.body!.cancel();
      expect((await second.request("/brain/sync", { method: "POST" })).status).toBe(409);
      writeFileSync(release, "go");
      await until(() => readFileSync(events, "utf8").includes("end"));
      // Wait for the server to observe the process exit, then retry.
      let retry: Response;
      const deadline = Date.now() + 5_000;
      do {
        await Bun.sleep(10);
        retry = await second.request("/brain/sync", { method: "POST" });
      } while (retry.status === 409 && Date.now() < deadline);
      expect(retry.status).toBe(200);
      expect(await retry.text()).toContain('"success":false');
      expect(readFileSync(events, "utf8").match(/start/g)).toHaveLength(2);
    } finally {
      writeFileSync(release, "go");
      await Bun.sleep(50);
      rmSync(link, { force: true });
      rmSync(root, { recursive: true, force: true });
      rmSync(control, { recursive: true, force: true });
    }
  });

  test("startup failure releases the reservation for a retry", async () => {
    const root = mkdtempSync(join(tmpdir(), "sync-startup-"));
    let calls = 0;
    const app = createBrainRoutes({
      brainPath: root,
      brain: {
        cliCommand() {
          calls++;
          throw new Error("fixture startup failure");
        },
      } as unknown as BrainClient,
      keyterms: { brainPath: root } as KeytermSettings,
      exec: {},
    });
    try {
      for (let i = 0; i < 2; i++) {
        const response = await app.request("/brain/sync", { method: "POST" });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("fixture startup failure");
      }
      expect(calls).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("independent apps do not share sync admission (#1364)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-sync-apps-"));
  let entered!: () => void;
  const launched = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const boundary = createHostBoundary({ brainPath: root, exec: {} });
  let calls = 0;
  const route = () =>
    createBrainRoutes({
      syncingRoots: new Map(),
      brainPath: root,
      brain: { cliCommand: () => [process.execPath, "sync.ts"] } as BrainClient,
      keyterms: { brainPath: root } as KeytermSettings,
      exec: {},
      boundary: {
        ...boundary,
        async launch() {
          calls++;
          if (calls === 1) {
            entered();
            await gate;
          }
          throw new Error("fixture host boundary refusal");
        },
      },
    });
  const first = route(),
    second = route();
  let response: Response | undefined;
  try {
    response = await first.request("/brain/sync", { method: "POST" });
    await launched;
    expect((await first.request("/brain/sync", { method: "POST" })).status).toBe(409);
    const independent = await second.request("/brain/sync", { method: "POST" });
    expect(independent.status).toBe(200);
    expect(await independent.text()).toContain("fixture host boundary refusal");
    expect(calls).toBe(2);
  } finally {
    release();
    if (response) await response.text();
    rmSync(root, { recursive: true, force: true });
  }
});
