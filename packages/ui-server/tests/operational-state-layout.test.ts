import { tmpdir } from "node:os";
import { text as streamText } from "node:stream/consumers";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  launchAgentWorker,
  prepareWorkerSandbox,
} from "../../host-runtime/src/server/worker-launcher";
import { Database } from "bun:sqlite";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  createFixtureApp as createApp,
  createNativeAppFixture,
} from "./helpers/native-app-fixture";
import { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture";
import { createStaticBackendRegistry } from "../src/agent/backend";
import {
  assertOperationalStateOutsideBrain,
  operationalStateMasks,
  operationalStatePaths,
} from "../src/brain/operational-state";
import { registerWorkerPrivateState } from "@schlessera/brain-host-runtime/internal";
import { createHostBoundary as createBoundary } from "../src/brain/host-boundary";
import { testServerConfig } from "./helpers/test-config";
import { createRecordingObservability } from "../src/observability";
import { makeFakeBackend } from "./helpers/fake-backend";
import { MIN_BRAIN_CLI_VERSION } from "../src/brain/client";
import { installFakeBrain } from "./helpers/fake-brain-cli";
import * as referenceTransport from "../src/brain/reference-transport";
import { readdirSync } from "node:fs";
const roots: string[] = [];
const nativeCleanup: (() => Promise<void>)[] = [];
const cleanupsAfter: (() => void)[] = [];
afterEach(async () => {
  for (const dispose of cleanupsAfter.splice(0)) dispose();
  for (const close of nativeCleanup.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** Only native input acquisition is replaced; path guards and namespace workers remain real. */
function createHostBoundary(options: Parameters<typeof createBoundary>[0]) {
  const native = createNativeAppFixture(options.brainPath);
  nativeCleanup.push(native.close);
  return createBoundary({
    ...options,
    nativeManager: createNativeBrainManagerClient(native.nativeBrain),
  });
}
function fixture() {
  const root = mkdtempSync(
    join(resolve(import.meta.dir, "../../../tmp"), "odysseus-state-layout-"),
  );
  roots.push(root);
  const brain = join(root, "brain");
  const state = join(root, "state");
  mkdirSync(brain);
  mkdirSync(state);
  const sentinel = join(state, "evaluated");
  // Every call, the version probe included, proves the brain was executed.
  installFakeBrain(brain, {
    version: null,
    body: `await Bun.write(${JSON.stringify(sentinel)}, "evaluated"); console.log(${JSON.stringify(MIN_BRAIN_CLI_VERSION)});`,
  });
  return { root, brain, state, sentinel };
}

describe("operational state boot refusal (#1649)", () => {
  for (const profile of ["governed", "strict"] as const) {
    for (const layout of [
      "existing database",
      "new nested directory",
      "linked parent",
      "linked parent traversal",
      "linked database",
      "linked new database",
      "linked quarantine",
      "hardlinked database",
      "hardlinked WAL",
      "hardlinked SHM",
      "hardlinked journal database",
      "private token",
    ] as const) {
      test(`${profile}: refuses ${layout} before opening state or executing the brain`, async () => {
        const f = fixture();
        let dbPath = join(f.brain, "brain-ui.db");
        let token: string | undefined;
        if (layout === "new nested directory") dbPath = join(f.brain, "new/deeper/brain-ui.db");
        if (layout === "linked parent") {
          symlinkSync(f.brain, join(f.state, "alias"));
          dbPath = join(f.state, "alias/new/deeper/brain-ui.db");
        }
        if (layout === "linked parent traversal") {
          mkdirSync(join(f.brain, "sub"));
          symlinkSync(join(f.brain, "sub"), join(f.state, "traversal"));
          dbPath = `${f.state}/traversal/../brain-ui.db`;
        }
        if (
          layout === "hardlinked database" ||
          layout === "hardlinked WAL" ||
          layout === "hardlinked SHM" ||
          layout === "hardlinked journal database"
        )
          dbPath = join(f.state, "brain-ui.db");
        if (
          layout === "existing database" ||
          layout === "linked database" ||
          layout === "hardlinked database"
        ) {
          const db = new Database(dbPath, { create: true });
          db.exec(
            "CREATE TABLE private_probe (value TEXT); INSERT INTO private_probe VALUES ('Odysseus UI-private row')",
          );
          db.close();
          if (layout === "hardlinked database")
            linkSync(dbPath, join(f.brain, "harbor-private.db"));
          if (layout === "linked database") {
            symlinkSync(dbPath, join(f.state, "linked.db"));
            dbPath = join(f.state, "linked.db");
          }
        }
        if (layout === "hardlinked WAL" || layout === "hardlinked SHM") {
          writeFileSync(
            `${dbPath}-${layout === "hardlinked WAL" ? "wal" : "shm"}`,
            "Odysseus private sidecar",
          );
          linkSync(
            `${dbPath}-${layout === "hardlinked WAL" ? "wal" : "shm"}`,
            join(f.brain, "harbor-private-sidecar"),
          );
        }
        if (layout === "hardlinked journal database") {
          writeFileSync(`${dbPath}.journal.db`, "Odysseus private journal");
          linkSync(`${dbPath}.journal.db`, join(f.brain, "harbor-private-journal"));
        }
        if (layout === "linked new database") {
          symlinkSync(dbPath, join(f.state, "new-link.db"));
          dbPath = join(f.state, "new-link.db");
        }
        if (layout === "linked quarantine") {
          dbPath = join(f.state, "brain-ui.db");
          symlinkSync(f.brain, join(f.state, "brain-ui-quarantine"));
        }
        if (layout === "private token") {
          dbPath = join(f.state, "brain-ui.db");
          token = join(f.brain, "poke-token");
        }
        const before = existsSync(dbPath) ? readFileSync(dbPath) : undefined;
        const observability = createRecordingObservability();
        let failure: Error | undefined;
        try {
          const app = await createApp({
            workerProfile: profile,
            observability,
            config: testServerConfig(
              { brain: f.brain, db: dbPath },
              { BRAIN_UI_INBOX_POKE_TOKEN_FILE: token },
            ),
            registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
          });
          await app.close();
        } catch (error) {
          failure = error as Error;
        }
        expect(failure?.name, "OPERATIONAL_STATE_BOOT_REFUSAL").toBe(
          "OperationalStateInBrainError",
        );
        expect((failure as Error & { status: unknown }).status).toMatchObject({
          available: false,
          reason:
            layout === "private token" || layout === "linked quarantine"
              ? "private_state_in_brain"
              : "database_in_brain",
        });
        expect(
          observability.logs
            .records()
            .map((record) => [record.body, record.attributes["boot.refusal"]]),
        ).toContainEqual([failure!.message, failure!.name]);
        expect(failure?.message).toContain("move the state directory outside the brain");
        expect(failure?.message).toContain(
          layout === "private token" ? "BRAIN_UI_INBOX_POKE_TOKEN_FILE" : "DB_PATH",
        );
        expect(existsSync(f.sentinel), "NO_BRAIN_EXECUTION_BEFORE_LAYOUT_REFUSAL").toBe(false);
        if (before) expect(readFileSync(dbPath)).toEqual(before);
        else expect(existsSync(dbPath), "NO_DATABASE_CREATED_ON_REFUSAL").toBe(false);
        if (token) expect(existsSync(token)).toBe(false);
      });
    }
  }

  test("status reports the same database refusal including linked missing parents", () => {
    const f = fixture();
    symlinkSync(f.brain, join(f.state, "alias"));
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: join(f.state, "alias/new/brain-ui.db"),
      workerHost: () => ({ ok: true }),
    });
    const status = boundary.status();
    expect(status, "OPERATIONAL_LAYOUT_STATUS").toMatchObject({
      available: false,
      reason: "database_in_brain",
    });
    if (!status.available)
      expect(status.detail).toContain("move the state directory outside the brain");
  });
  test("private-state status uses the boot diagnostic", () => {
    const f = fixture();
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: join(f.state, "brain-ui.db"),
      privateStatePaths: [
        { setting: "BRAIN_UI_INBOX_POKE_TOKEN_FILE", path: join(f.brain, "poke-token") },
      ],
      workerHost: () => ({ ok: true }),
    });
    expect(boundary.status()).toMatchObject({
      available: false,
      reason: "private_state_in_brain",
      detail: expect.stringContaining("BRAIN_UI_INBOX_POKE_TOKEN_FILE"),
    });
  });
  test("an in-memory database refuses private quarantine storage inside the brain", async () => {
    const f = fixture();
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = f.brain;
    try {
      await expect(
        createApp({
          config: testServerConfig({ brain: f.brain, db: ":memory:" }),
          registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
        }),
      ).rejects.toThrow("TMPDIR resolves inside the brain");
      expect(existsSync(f.sentinel)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  test("status refuses a quarantine sibling linked into the brain", () => {
    const f = fixture();
    symlinkSync(f.brain, join(f.state, "brain-ui-quarantine"));
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: join(f.state, "brain-ui.db"),
      workerHost: () => ({ ok: true }),
    });
    expect(boundary.status(), "QUARANTINE_SIBLING_STATUS").toMatchObject({
      available: false,
      reason: "private_state_in_brain",
      detail: expect.stringContaining("DB_PATH quarantine"),
    });
  });
  test("anonymous temporary databases still validate their derived quarantine directory", async () => {
    const f = fixture();
    const cwd = process.cwd();
    const nested = join(f.brain, "nested");
    mkdirSync(nested);
    process.chdir(nested);
    try {
      await expect(
        createApp({
          workerProfile: "strict",
          dbPath: "",
          config: testServerConfig({ brain: f.brain, db: join(f.state, "brain-ui.db") }),
          registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
        }),
        "ANONYMOUS_DATABASE_QUARANTINE_GUARD",
      ).rejects.toThrow("DB_PATH quarantine resolves inside the brain");
      expect(existsSync(f.sentinel)).toBe(false);
    } finally {
      process.chdir(cwd);
    }
  });

  test("status refuses an outside database with an inode alias inside the brain", () => {
    const f = fixture();
    const dbPath = join(f.state, "brain-ui.db");
    writeFileSync(dbPath, "Odysseus private state");
    linkSync(dbPath, join(f.brain, "harbor-private.db"));
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath,
      workerHost: () => ({ ok: true }),
    });
    expect(boundary.status(), "OPERATIONAL_STATE_INODE_ALIAS_STATUS").toMatchObject({
      available: false,
      reason: "database_in_brain",
    });
  });

  test("hardlinks wholly outside the brain remain valid", async () => {
    const f = fixture();
    const dbPath = join(f.state, "brain-ui.db");
    writeFileSync(dbPath, "Odysseus private state");
    linkSync(dbPath, join(f.state, "outside-alias.db"));
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath,
      workerHost: () => ({ ok: true }),
    });
    await boundary.prepare();
    expect(boundary.status().available).toBe(true);
  });

  for (const profile of ["governed", "strict"] as const)
    for (const existing of [true, false])
      test(`${profile}: boot refuses a private state mount alias inside the brain (${existing ? "existing" : "new nested"})`, () => {
        const f = fixture();
        const dbPath = join(f.state, existing ? "brain-ui.db" : "new/deeper/brain-ui.db");
        if (existing) {
          const db = new Database(dbPath, { create: true });
          db.exec(
            "CREATE TABLE private_probe (value TEXT); INSERT INTO private_probe VALUES ('Odysseus private state')",
          );
          db.close();
        }
        const mounted = join(f.brain, "mounted-state");
        mkdirSync(mounted);
        const program = `import {createFixtureApp as createApp} from ${JSON.stringify(resolve(import.meta.dir, "helpers/native-app-fixture.ts"))};
      import {createStaticBackendRegistry} from ${JSON.stringify(resolve(import.meta.dir, "../src/agent/backend.ts"))};
      import {testServerConfig} from ${JSON.stringify(resolve(import.meta.dir, "helpers/test-config.ts"))};
      import {makeFakeBackend} from ${JSON.stringify(resolve(import.meta.dir, "helpers/fake-backend.ts"))};
      import {statSync} from 'node:fs';
      const original=statSync(${JSON.stringify(existing ? dbPath : f.state)}),alias=statSync(${JSON.stringify(existing ? join(mounted, "brain-ui.db") : mounted)});
      let app,failure;try{app=await createApp({workerProfile:${JSON.stringify(profile)},config:testServerConfig({brain:${JSON.stringify(f.brain)},db:${JSON.stringify(dbPath)}}),registry:createStaticBackendRegistry([makeFakeBackend({id:'fake'})])})}catch(e){failure=e}finally{await app?.close()}
      console.log("ODYSSEUS_STATE_RECEIPT:"+JSON.stringify({name:failure?.name,sameInode:original.dev===alias.dev&&original.ino===alias.ino}));`;
        const run = Bun.spawnSync(
          [
            "bwrap",
            "--unshare-user",
            "--unshare-net",
            "--bind",
            "/",
            "/",
            "--bind",
            f.state,
            mounted,
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            process.execPath,
            "--config=/dev/null",
            "--no-env-file",
            "-e",
            program,
          ],
          {
            env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 30_000,
          },
        );
        expect(run.exitCode, run.stderr.toString()).toBe(0);
        const line = run.stdout
          .toString()
          .split("\n")
          .find((value) => value.startsWith("ODYSSEUS_STATE_RECEIPT:"));
        expect(line).toBeDefined();
        const receipt = JSON.parse(line!.slice("ODYSSEUS_STATE_RECEIPT:".length));
        expect(receipt.sameInode).toBe(true);
        expect(receipt.name, "OPERATIONAL_STATE_MOUNT_ALIAS_BOOT").toBe(
          "OperationalStateInBrainError",
        );
        expect(existsSync(f.sentinel)).toBe(false);
      });

  test("state masks cover real database and token targets as well as configured directories", async () => {
    const f = fixture();
    const privateDir = mkdtempSync(join(tmpdir(), "odysseus-private-target-"));
    roots.push(privateDir);
    mkdirSync(join(privateDir, "database"));
    mkdirSync(join(privateDir, "tokens"));
    const realDb = join(privateDir, "database/brain-ui.db"),
      realToken = join(privateDir, "tokens/poke-token");
    writeFileSync(realDb, "Odysseus private database");
    writeFileSync(realToken, "Odysseus private token");
    // Both configured paths and targets are otherwise visible in this private
    // namespace. /tmp or a home mask cannot hide a broken resolved-target mask.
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
        "--tmpfs",
        "/opt",
        "--bind",
        f.root,
        "/opt/odysseus-layout",
        "--bind",
        privateDir,
        "/opt/odysseus-private",
        process.execPath,
        "--preload",
        resolve(import.meta.dir, "../../../scripts/test-network-child-preload.ts"),
        join(import.meta.dir, "fixtures/operational-state-mask-control.ts"),
      ],
      { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, stderr).toBe(0);
    const { result, masks } = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
      result: { exitCode: number; stdout: string; stderr: string };
      masks: string[];
    };
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim(), "PRIVATE_STATE_TARGET_MASKS").toBe("masked");
    expect(masks, "RESOLVED_DATABASE_TARGET_MASK").toContain("/opt/odysseus-private/database");
    expect(masks, "RESOLVED_TOKEN_TARGET_MASK").toContain("/opt/odysseus-private/tokens");
    expect(masks).toContain("/opt/odysseus-layout/state");
    expect(readFileSync(realDb, "utf8")).toBe("Odysseus private database");
    expect(readFileSync(realToken, "utf8")).toBe("Odysseus private token");
  });
});

for (const profile of ["governed", "strict"] as const) {
  test(`${profile}: in-memory operational masks keep private turn temp writable and host state hidden`, async () => {
    const root = mkdtempSync("/tmp/odysseus-memory-state-");
    roots.push(root);
    const brain = join(root, "brain");
    const state = join(root, "state");
    mkdirSync(brain);
    mkdirSync(state);
    writeFileSync(join(state, "private"), "host-private");
    const view = profile === "strict" ? createFixtureWorkerStartupView(brain) : undefined;
    // The server registers the same layout it masks (#4301).
    const layout = {
      brainPath: brain,
      dbPath: ":memory:",
      privateStatePaths: [{ setting: "fixture state", path: state }],
    };
    const dispose = registerWorkerPrivateState(brain, {
      roots: () => operationalStatePaths(layout),
      walk: () => undefined,
    });
    cleanupsAfter.push(dispose);
    const sandbox = prepareWorkerSandbox(brain, {
      profile,
      ...(view ? { startupView: view } : {}),
      areas: [],
      readPaths: [process.execPath, "/bin/sh"],
      maskPaths: operationalStateMasks(layout),
    });
    const output = `/tmp/odysseus-output-${root.split("/").at(-1)}`;
    const worker = launchAgentWorker({
      brainPath: brain,
      sandbox,
      ...(view ? { startupView: view } : {}),
      turnTempBytes: 1024 * 1024,
      env: {},
      command: [
        "/bin/sh",
        "-c",
        'printf private-output > "$2" && test ! -e "$1/private" && printf PRIVATE_TMP_WRITABLE_STATE_HIDDEN',
        "probe",
        state,
        output,
      ],
    });
    try {
      const [stdout, stderr, code] = await Promise.all([
        streamText(worker.stdout),
        streamText(worker.stderr),
        worker.exited,
      ]);
      expect(code, "MEMORY_STATE_MASK_KEEPS_PRIVATE_TMP_WRITABLE: " + stderr).toBe(0);
      expect(stdout).toBe("PRIVATE_TMP_WRITABLE_STATE_HIDDEN");
      expect(worker.turnTemp!.space().total, "PRIVATE_TMP_CAPACITY_PRESERVED").toBe(1024 * 1024);
      expect(existsSync(output), "WORKER_OUTPUT_NOT_ON_HOST").toBe(false);
    } finally {
      worker.turnTemp?.close();
      view?.cleanup();
    }
    expect(readFileSync(join(state, "private"), "utf8")).toBe("host-private");
  });
}

for (const kind of ["quarantine", "private directory"] as const) {
  test(`boot refuses a hardlinked descendant of ${kind}`, () => {
    const f = fixture();
    const directory = join(f.state, kind === "quarantine" ? "brain-ui-quarantine" : "private");
    mkdirSync(directory);
    mkdirSync(join(directory, "nested"));
    const secret = join(directory, "nested/private");
    writeFileSync(secret, "host-private fixture");
    linkSync(secret, join(f.brain, "alias"));
    expect(
      () =>
        assertOperationalStateOutsideBrain({
          brainPath: f.brain,
          dbPath: join(f.state, "ui.db"),
          ...(kind === "private directory"
            ? { privateStatePaths: [{ setting: "fixture private state", path: directory }] }
            : {}),
        }),
      "PRIVATE_STATE_DESCENDANT_ALIAS_REFUSED",
    ).toThrow("inode alias inside");
    expect(readFileSync(secret, "utf8")).toBe("host-private fixture");
  });
}

describe("the in-memory quarantine directory has an owner (#4807)", () => {
  const boot = (f: ReturnType<typeof fixture>, dbPath: string) =>
    createApp({
      config: testServerConfig({ brain: f.brain, db: dbPath }),
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
    });
  /** Runs `body` with the temporary root pointed at a private directory outside the brain; returns the quarantine directories left there. */
  async function inPrivateTemp(
    f: ReturnType<typeof fixture>,
    body: (left: () => string[]) => Promise<void>,
  ) {
    const temp = join(f.root, "tmp"),
      saved = process.env.TMPDIR;
    mkdirSync(temp);
    const left = () => readdirSync(temp).filter((name) => name.startsWith("brain-ui-quarantine-"));
    process.env.TMPDIR = temp;
    try {
      await body(left);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    return left();
  }

  test("closing an app on an in-memory database removes its quarantine directory", async () => {
    const f = fixture();
    expect(
      await inPrivateTemp(f, async (left) => {
        const app = await boot(f, ":memory:");
        try {
          expect(left()).toHaveLength(1);
        } finally {
          await app.close();
        }
      }),
    ).toEqual([]);
  });

  test("a boot that fails after the quarantine exists removes it too", async () => {
    const f = fixture();
    expect(
      await inPrivateTemp(f, async (left) => {
        const transport = spyOn(referenceTransport, "createReferenceTransport").mockImplementation(
          () => {
            expect(left()).toHaveLength(1);
            throw new Error("The harbor refused Odysseus");
          },
        );
        try {
          await expect(boot(f, ":memory:")).rejects.toThrow("The harbor refused Odysseus");
          expect(transport).toHaveBeenCalledTimes(1);
        } finally {
          transport.mockRestore();
        }
      }),
    ).toEqual([]);
  });

  test("a file-backed database keeps the quarantine beside it", async () => {
    const f = fixture();
    const kept = join(f.state, "brain-ui-quarantine", "turn-ithaca", "penelope.md");
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, "Quarantined loom notes");
    const app = await boot(f, join(f.state, "brain-ui.db"));
    await app.close();
    expect(readFileSync(kept, "utf8")).toBe("Quarantined loom notes");
  });
});
