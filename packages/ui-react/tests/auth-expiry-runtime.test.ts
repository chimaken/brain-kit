import { expectReadingPositionSaved } from "./fixtures/reading-position-proof.ts";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from "playwright";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
  resolveServerConfig,
} from "@schlessera/brain-ui-server";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { generateWav, AUDIO_FIXTURES } from "./browser/offline/audio-fixtures.ts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";
import { seedServingDb } from "../../ui-server/tests/helpers/serving-seed.js";

// Warm auth expiry (#1018): real password routes, WebSocket revocation,
// Chromium microphone and IndexedDB. A held transaction proves that capture
// ends before the snapshot commits and protected DOM unmounts only afterward.
// Explicit same-account sign-in restores context without navigation; another
// host account restores nothing. Every browser cell owns its host and origin.
const candidates = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
const executablePath = candidates.find(
  (path) => path && statSync(path, { throwIfNoEntry: false })?.isFile(),
);
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("Local work runtime proof requires real Chrome");
if (!executablePath)
  console.warn(
    "SKIPPING local work runtime proof: no Chrome; device-local drafts are unverified in a browser locally.",
  );

const repo = resolve(import.meta.dir, "../../..");
const PASSWORD = "the bow only Odysseus can string";
const SESSION = "odysseus-ithaca";
const DRAFT = "Penelope weaves the shroud by day and unpicks it by night";
let browser: Browser | undefined;
let scratch: string | undefined;
let brain = "";
let assets = "";
let passwordHash = "";
let port = 0;
let origin = "";
type Host = { app: Awaited<ReturnType<typeof createApp>>; server: ReturnType<typeof Bun.serve> };
let host: Host | undefined;

// A long conversation, so the transcript scrolls and its place means something.
const transcript: SessionHistoryMessage[] = Array.from({ length: 24 }, (_, i) => ({
  role: i % 2 === 0 ? "user" : "assistant",
  content:
    i % 2 === 0
      ? `Question ${i / 2 + 1}: which harbour after Aeolus' island?`
      : `Answer ${(i + 1) / 2}. ${"The winds were loosed from the bag, and the ships were driven back past every headland they had rounded. ".repeat(6)}`,
  toolCalls: [],
}));

/** A 64×64 PNG, so the composer's decoder takes it (32px is its floor). */
function png(rgb: [number, number, number]): Buffer {
  const size = 64;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) rows.set(rgb, y * (size * 3 + 1) + 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const SHROUD = png([200, 180, 120]);

/** One host: its own UI database, so its own account partition key. */
async function startHost(db: string): Promise<Host> {
  const backend: AgentBackend = {
    id: "local-scripted",
    capabilities: {
      resume: true,
      permissions: false,
      thinking: false,
      attachments: true,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "local-scripted", label: "Local fixture" }],
    listSessions: async () => [
      {
        id: SESSION,
        title: "Winds of Aeolus",
        createdAt: 1,
        lastActiveAt: Date.now(),
        totalCostUsd: 0,
        numTurns: 12,
      },
    ],
    getHistory: async () => structuredClone(transcript),
    async startTurn({ bridge, sessionId }) {
      bridge.emit({ type: "session_info", sessionId: sessionId ?? SESSION, isNew: false });
      bridge.emit({
        type: "result",
        sessionId: sessionId ?? SESSION,
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      });
    },
  };
  const app = await createApp({
    config: resolveServerConfig({
      BRAIN_PATH: brain,
      DB_PATH: resolve(scratch!, db),
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: passwordHash,
      COOKIE_SECRET: "odysseus-auth-expiry-cookie-secret-0123456789",
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      BRAIN_UI_PRICING_DISCOVERY: "0",
      BRAIN_UI_MODEL_DISCOVERY: "0",
    }),
    staticRoot: assets,
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    turnTimeoutMs: 60_000,
  });
  // The same port every time: one origin, so one IndexedDB, as one browser sees one host replaced by another.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: app.fetch,
    websocket: app.websocket,
  });
  port = server.port!;
  origin = `http://127.0.0.1:${port}`;
  return { app, server };
}
async function stopHost(h: Host | undefined) {
  if (!h) return;
  h.server.stop(true);
  h.app.cancelActiveTurns();
  await h.app.close();
}

const hook = runtimeHookPhases("auth-expiry-runtime");

beforeAll(async () => {
  if (!executablePath) return;
  const [out, err, code] = await runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook);
  if (code !== 0)
    throw new Error(`Local work fixture package build failed (${code}): ${out}\n${err}`);
  scratch = await mkdtemp(resolve(tmpdir(), "odysseus-auth-expiry-"));
  brain = resolve(scratch, "brain");
  await hook.phase("fixture-brain", () => createFixtureBrain(repo, brain));
  assets = resolve(scratch, "client");
  await mkdir(assets);
  const bundle = Bun.spawn(
    [
      process.execPath,
      "-e",
      'const result = await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:"client.js"}); if(!result.success){console.error(result.logs);process.exit(1);}',
      resolve(import.meta.dir, "fixtures/auth-expiry-client.ts"),
      assets,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  const [bundleOut, bundleErr, bundleCode] = await hook.child("client-build", bundle);
  if (bundleCode !== 0)
    throw new Error(`Local work client build failed (${bundleCode}): ${bundleOut}\n${bundleErr}`);
  await writeFile(
    resolve(assets, "index.html"),
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
  );
  for (const [file, pkg] of [
    ["kit.css", "ui-kit"],
    ["app.css", "ui-react"],
  ]) {
    await writeFile(
      resolve(assets, file!),
      await readFile(resolve(repo, `packages/${pkg}/dist/styles.css`)),
    );
  }
  await writeFile(resolve(scratch, "shroud.png"), SHROUD);
  await writeFile(
    resolve(scratch, "ithaca.gpx"),
    '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Approaching Ithaca</name><trkseg><trkpt lat="0" lon="0"/><trkpt lat="0" lon="0.001"/></trkseg></trk></gpx>',
  );
  await writeFile(resolve(scratch, "microphone.wav"), generateWav(AUDIO_FIXTURES.note10s));
  passwordHash = await Bun.password.hash(PASSWORD);
  host = await hook.phase("host-start", () => startHost("ithaca.db"));
  browser = await hook.phase("chrome-launch", () =>
    launchTestBrowser(chromium, {
      executablePath,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${resolve(scratch!, "microphone.wav")}`,
        "--autoplay-policy=no-user-gesture-required",
      ],
      timeout: 120_000,
    }),
  );
}, 180_000);

afterAll(() =>
  hook.phase("cleanup", async () => {
    await browser?.close();
    await stopHost(host);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }),
);

type Outcome<T = unknown> = { ok: true; value: T } | { ok: false; error: string };
type Fixture = {
  phase(): string;
  snapshotFailed(): boolean;
  hasSnapshot(): boolean;
  recording(): Promise<
    Array<{ id: string; state: string; savedThroughMs: number; chunkCount: number }>
  >;
  tracks(): unknown[];
  allImages(): unknown[];
  draftId(): string;
  openUnbound(id: string): void;
  rotateUnbound(): void;
  nearLimitTracks(): void;
  savedThrough(): number | null;
  chunkEnds(): Promise<number[]>;
  ended(): boolean[];
  readAudio(key: string, id: string): Promise<Outcome>;
  held(): boolean;
  connected(): boolean;
  accountKey(): string | null;
  vpn(): string;
  status(): { failed: boolean; pending: boolean } | null;
  activeSessionId(): string | null;
  messages(): number;
  text(): string;
  images(): Array<{ data: string; mediaType: string; name: string }>;
  reviewText(): string;
  review(text: string): void;
  resume(sessionId: string): void;
  restoring(): Promise<void>;
  snapshotNow(): Promise<Outcome>;
  editAndSnapshot(text: string): Promise<Outcome>;
  read(accountKey: string, key: string): Promise<Outcome>;
  list(accountKey: string): Promise<Outcome<Array<{ key: string; value: unknown }>>>;
  write(accountKey: string, key: string): Promise<Outcome>;
  firstVisible(): { anchor: string; offset: number; scrollTop: number } | null;
  scrollTo(top: number): void;
};
const fixture = <T>(page: Page, fn: (f: Fixture) => T) =>
  page.evaluate(`(${fn.toString()})(window.__local)`) as Promise<Awaited<T>>;
async function until(page: Page, predicate: string, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (
        await page.evaluate(
          `(async () => { const f = window.__local; return !!f && await (${predicate}); })()`,
        )
      )
        return;
    } catch (error) {
      if (!String(error).includes("Execution context was destroyed")) throw error;
    }
    await page.waitForTimeout(25);
  }
  throw new Error(
    `Auth fixture did not settle: ${predicate}; UI: ${(await page.locator("body").textContent())?.slice(-1000)}`,
  );
}

/** Signs in from the page itself, so the browser keeps the cookie as it would after the login form. */
async function signIn(page: Page) {
  if (!page.url().startsWith(origin)) await page.goto(`${origin}/api/health`);
  const status = await page.evaluate(
    async (password) =>
      (
        await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password }),
        })
      ).status,
    PASSWORD,
  );
  expect(status).toBe(200);
}

/** Booted, authenticated, connected, and the conversation replayed. */
async function ready(page: Page) {
  await until(page, "f.connected() && f.accountKey() !== null");
  await until(
    page,
    `f.activeSessionId() === ${JSON.stringify(SESSION)} && f.messages() === ${transcript.length}`,
  );
  // Every message has made its entrance.
  await page.waitForTimeout(400);
}

/** Everything changed so far has been written, and committed. */
async function committed(page: Page) {
  // An idle write queue can precede the initial asynchronous account binding (#1324).
  await fixture(page, (f) => f.restoring());
  await until(page, "f.status() && !f.status().pending");
  const result = await fixture(page, (f) => f.snapshotNow());
  expect(result).toEqual({ ok: true, value: undefined });
}

const field = (page: Page) => page.locator("textarea[data-composer]");

/**
 * While armed, holds every readwrite transaction over `records` open after
 * its own requests have succeeded: a request keeps going on each until the
 * test releases them all, or aborts them all. Abort remains armed for
 * later queued writes until explicitly restored: a held autosave must not
 * consume the auth snapshot's injected failure. Counts successful puts.
 */
async function armHold(page: Page, outcome: "release" | "abort") {
  await page.evaluate((outcome) => {
    const w = window as unknown as {
      __hold: { held: number; puts: number; finish: () => void; restore: () => void };
    };
    const put = IDBObjectStore.prototype.put;
    const held: IDBTransaction[] = [];
    let done = false;
    w.__hold = {
      held: 0,
      puts: 0,
      finish: () => {},
      restore: () => {
        IDBObjectStore.prototype.put = put;
      },
    };
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      ...a: Parameters<IDBObjectStore["put"]>
    ) {
      const req = put.apply(this, a);
      const key = a[1];
      if (this.name === "records" && Array.isArray(key) && String(key[1]).startsWith("root:")) {
        if (done && outcome === "abort") {
          this.transaction.abort();
          return req;
        }
        if (!held.includes(this.transaction)) {
          held.push(this.transaction);
          w.__hold.held = held.length;
          // Start at the actual write's success, regardless of how many
          // native fence/planner reads preceded it. Each next read keeps
          // this transaction alive until explicit release or abort.
          req.addEventListener("success", () => {
            const spin = () => {
              if (!done) this.get(key).onsuccess = spin;
            };
            spin();
          });
        }
        req.addEventListener("success", () => {
          w.__hold.puts++;
        });
      }
      return req;
    };
    w.__hold.finish = () => {
      done = true;
      if (outcome === "release") w.__hold.restore();
      else for (const tx of held) tx.abort();
    };
  }, outcome);
}
let cell = 0;
/**
 * A context whose host hello lacks `capabilities.composerFiles` and
 * `attachmentLimits`, as an older host's would (design §9). The client then
 * keeps D52's tab-only staged tracks, whose work-context snapshot these
 * cases prove; on a host with composer files a track is a draft-bound
 * original the host restores (#3155).
 */
async function legacyHostContext(options: BrowserContextOptions): Promise<BrowserContext> {
  const context = await browser!.newContext(options);
  await context.routeWebSocket("ws://127.0.0.1:*/**", (socket) => {
    const host = socket.connectToServer();
    host.onMessage((message) => {
      if (typeof message === "string" && message.includes('"server_hello"')) {
        const frame = JSON.parse(message) as Record<string, unknown> & {
          type: string;
          capabilities?: Record<string, boolean>;
        };
        if (frame.type === "server_hello") {
          const { attachmentLimits: _limits, ...rest } = frame;
          const { composerFiles: _files, ...capabilities } = frame.capabilities ?? {};
          socket.send(JSON.stringify({ ...rest, capabilities }));
          return;
        }
      }
      socket.send(message);
    });
  });
  return context;
}

async function boot(page: Page) {
  // The container has no external network; localhost is reachable. Explicit
  // browser emulation makes its online hint agree with that real host path.
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }),
  );
  await stopHost(host);
  host = await startHost(`ithaca-cell-${++cell}.db`);
  await signIn(page);
  await page.goto(origin);
  await until(page, "f.connected() && f.accountKey() !== null");
  await fixture(page, (f) => f.resume("odysseus-ithaca"));
  await ready(page);
}
async function loginForm(page: Page) {
  await page
    .getByRole("textbox", { name: "Password" })
    .or(page.locator('input[type="password"]'))
    .fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}
async function expire(page: Page, kind: "401" | "1008" | "revoke") {
  if (kind === "revoke") {
    expect(
      await page.evaluate(async () => (await fetch("/api/auth/logout", { method: "POST" })).status),
    ).toBe(200);
  } else {
    seedServingDb(host!.app.db, (seeding) =>
      seeding.run(
        "UPDATE principals SET expires_at = ? WHERE revoked_at IS NULL AND kind = 'owner'",
        [Date.now() - 1],
      ),
    );
    if (kind === "1008") {
      const ids = host!.app.db.query("SELECT id FROM principals WHERE kind='owner'").all() as {
        id: string;
      }[];
      host!.app.wsHost.revokePrincipals(
        ids.map((r) => r.id),
        1008,
        "Session expired",
      );
    } else await page.evaluate(() => window.dispatchEvent(new Event("online")));
  }
}

for (const kind of ["401", "1008"] as const)
  describe.skipIf(!executablePath)(`warm auth expiry ${kind} (#1018)`, () => {
    test("on a host without composer files: capture ends; snapshot commits before unmount; same account restores all context without navigation", async () => {
      const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
      const page = await context.newPage();
      try {
        await boot(page);
        const key = (await fixture(page, (f) => f.accountKey()))!;
        await fixture(page, (f) => f.scrollTo(900));
        await field(page).fill(DRAFT);
        await page
          .locator('input[type="file"][accept="image/*"][multiple]')
          .setInputFiles(resolve(scratch!, "shroud.png"));
        await until(page, "f.images().length === 1");
        await page
          .locator('input[type="file"][accept^=".gpx"]')
          .setInputFiles(resolve(scratch!, "ithaca.gpx"));
        await until(page, "f.tracks().length === 1");
        await page.getByRole("button", { name: "Start local recording", exact: true }).click();
        await until(page, "f.recording().then(r => r[0]?.chunkCount > 0)");
        await field(page).focus();
        await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(12, 26));
        await committed(page);
        const before = {
          tracks: await fixture(page, (f) => f.tracks()),
          images: await fixture(page, (f) => f.images()),
          place: (await fixture(page, (f) => f.firstVisible()))!,
        };
        expect(before.images.length).toBe(1);
        expect(before.tracks.length, "uploaded track reference is nonempty").toBe(1);
        expect(before.place, "the fixture measures an actual visible message shell").not.toBeNull();
        await expectReadingPositionSaved(page, before.place, SESSION, "root:odysseus-auth-expiry");
        expect(Number(before.place.anchor)).toBeGreaterThan(0);
        const protectedHtml = await page.evaluate(() => document.documentElement.outerHTML);
        for (const text of ["Winds of Aeolus", "winds were loosed", "shroud.png"])
          expect(protectedHtml, `fixture ${text} is present before expiry`).toContain(text);
        await armHold(page, "release");
        // Change text immediately before expiry, so snapshot has a real write.
        await page.evaluate(() => {
          const el = document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
          el.setSelectionRange(14, 28);
        });
        await expire(page, kind);
        await until(page, "f.phase() === 'locked' || window.__hold.puts > 0");
        expect(
          await field(page).count(),
          "protected composer stays mounted until snapshot commit",
        ).toBe(1);
        expect(
          await page.evaluate(
            () => (window as unknown as { __hold: { puts: number } }).__hold.puts,
          ),
          "snapshot has real writes awaiting commit",
        ).toBeGreaterThan(0);
        expect(
          await page.locator("[data-reading-column]").count(),
          "transcript stays mounted until snapshot commit",
        ).toBe(1);
        expect(
          await fixture(page, (f) => f.held()),
          "update reload held during capture stop and snapshot",
        ).toBe(true);
        expect(
          (await fixture(page, (f) => f.ended())).length,
          "microphone was opened",
        ).toBeGreaterThan(0);
        expect(
          (await fixture(page, (f) => f.ended())).every(Boolean),
          "all microphone tracks ended before unmount",
        ).toBe(true);
        // An edit while the transaction is pending must join the final snapshot.
        const latest = `${DRAFT}. Odysseus returns to Ithaca.`;
        await field(page).fill(latest);
        await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(16, 30));
        await page.evaluate(() =>
          (window as unknown as { __hold: { finish(): void } }).__hold.finish(),
        );
        await until(page, "f.phase() === 'locked' && f.accountKey() === null");
        if (kind === "1008")
          expect(
            await page.getByText("Your sign-in has expired", { exact: true }).count(),
            "expiry close uses expired copy",
          ).toBe(1);
        else
          expect(
            await page.getByText(/^(Your sign-in has expired|This device was signed out)$/).count(),
            "401 and any concurrent invalidation show neutral reauth copy",
          ).toBe(1);
        expect(await field(page).count(), "protected composer unmounted").toBe(0);
        const html = await page.evaluate(() => document.documentElement.outerHTML);
        for (const text of [DRAFT, "Winds of Aeolus", "winds were loosed", "shroud.png"])
          expect(html, `protected ${text} absent from entire document`).not.toContain(text);
        expect(await fixture(page, (f) => f.text()), "draft payload dropped in memory").toBe("");
        expect(
          await fixture(page, (f) => f.held()),
          "auth holds update reload after all payloads and other holds cleared",
        ).toBe(true);
        const savedThrough = await fixture(page, (f) => f.savedThrough());
        expect(savedThrough, "stopped recording has a committed boundary").toBeGreaterThan(0);
        const seconds = Math.floor(savedThrough! / 1000);
        await page
          .getByText(
            `Recording stopped. Saved up to ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.`,
            { exact: true },
          )
          .waitFor();
        expect(
          await page.evaluate(
            (key) => (window as unknown as { __local: Fixture }).__local.list(key),
            key,
          ),
        ).toEqual({ ok: false, error: "PartitionRefusedError" });
        let navigations = 0;
        const count = () => navigations++;
        page.on("framenavigated", count);
        await page.waitForTimeout(400); // login entrance settled
        await loginForm(page);
        await ready(page);
        await page.waitForTimeout(1800);
        expect(navigations, "same-account sign-in has no navigation").toBe(0);
        expect(await field(page).inputValue(), "edits during snapshot commit restored").toBe(
          latest,
        );
        expect(await fixture(page, (f) => f.images()), "attachments restored").toEqual(
          before.images,
        );
        expect(
          await fixture(page, (f) => f.tracks()),
          "uploaded track references restored",
        ).toEqual(before.tracks);
        expect(
          await field(page).evaluate((el: HTMLTextAreaElement) => [
            el.selectionStart,
            el.selectionEnd,
          ]),
          "selection restored",
        ).toEqual([16, 30]);
        expect(
          await field(page).evaluate((el) => document.activeElement === el),
          "focus restored",
        ).toBe(true);
        const after = (await fixture(page, (f) => f.firstVisible()))!;
        expect(after.anchor, "same scroll anchor").toBe(before.place.anchor);
        expect(
          Math.abs(after.offset - before.place.offset),
          "scroll offset within 1px",
        ).toBeLessThanOrEqual(1);
        const rows = await fixture(page, (f) => f.recording());
        expect(rows).toHaveLength(1);
        expect(rows[0]!.state, "auth outcome interrupted").toBe("interrupted");
        expect(rows[0]!.savedThroughMs, "restored recording keeps stopped boundary").toBe(
          savedThrough!,
        );
        const ends = await fixture(page, (f) => f.chunkEnds());
        expect(ends.length, "recording has durable chunks").toBeGreaterThan(0);
        expect(Math.max(...ends), "boundary equals last committed chunk end").toBe(savedThrough!);
        if (kind === "1008") {
          await field(page).fill("Telemachus asks Nestor about the fleet");
          await expire(page, "1008");
          await until(page, "f.phase() === 'locked' && f.accountKey() === null");
          await page.waitForTimeout(400);
          await loginForm(page);
          await ready(page);
          expect(await field(page).inputValue(), "a second warm restore uses fresh managers").toBe(
            "Telemachus asks Nestor about the fleet",
          );
          expect(navigations, "repeated same-account restore never navigates").toBe(0);
        }
        page.off("framenavigated", count);
      } finally {
        await context.close();
      }
    }, 120_000);
  });

describe.skipIf(!executablePath)("auth boundary failures and revocation (#1018)", () => {
  for (const priorAutosave of [false, true])
    test(`failed snapshot is reported; revocation uses signed-out copy${priorAutosave ? "; prior autosave is held" : ""}`, async () => {
      const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
      const page = await context.newPage();
      try {
        await boot(page);
        await field(page).fill(DRAFT);
        await committed(page);
        await armHold(page, "abort");
        await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 5));
        if (priorAutosave) {
          // Explicit ownership control: this native write predates auth revocation.
          await page.waitForFunction(
            () => (window as unknown as { __hold: { puts: number } }).__hold.puts > 0,
          );
          expect(
            await fixture(page, (f) => f.phase()),
            "held autosave precedes auth snapshot",
          ).toBe("active");
        }
        await expire(page, "revoke");
        await page.waitForFunction(
          () => (window as unknown as { __hold: { puts: number } }).__hold.puts > 0,
        );
        expect(await field(page).count(), "still mounted before abort").toBe(1);
        await page.evaluate(() =>
          (window as unknown as { __hold: { finish(): void } }).__hold.finish(),
        );
        await until(page, "f.phase() === 'locked' && f.accountKey() === null");
        await page.evaluate(() =>
          (window as unknown as { __hold: { restore(): void } }).__hold.restore(),
        );
        expect(
          await fixture(page, (f) => f.snapshotFailed()),
          "injected failure belongs to auth snapshot",
        ).toBe(true);
        expect(
          await fixture(page, (f) => f.hasSnapshot()),
          "failed auth snapshot is not restorable",
        ).toBe(false);
        expect(
          await page
            .getByText("Your draft couldn't be saved on this device.", { exact: true })
            .count(),
          "failed snapshot is reported on neutral reauth screen",
        ).toBe(1);
        expect(await field(page).count()).toBe(0);
        expect(await page.getByText("This device was signed out", { exact: true }).count()).toBe(1);
        let navigations = 0;
        page.on("framenavigated", () => navigations++);
        // A broken confirmation read must not prevent the approved cold fallback.
        await page.route("**/api/vpn-check", (route) =>
          navigations ? route.continue() : route.abort("failed"),
        );
        const navigation = page.waitForEvent("framenavigated", { timeout: 5_000 }).then(
          () => true,
          () => false,
        );
        await page.waitForTimeout(400);
        await loginForm(page);
        expect(
          await navigation,
          "failed snapshot reloads even when account confirmation fails",
        ).toBe(true);
        expect(navigations, "same-account sign-in reloads after a failed snapshot").toBeGreaterThan(
          0,
        );
        await page.unroute("**/api/vpn-check");
      } finally {
        try {
          await page.evaluate(() =>
            (window as unknown as { __hold?: { restore(): void } }).__hold?.restore(),
          );
        } finally {
          await context.close();
        }
      }
    }, 120_000);
  test("different account navigates and cannot read or restore prior drafts or audio", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      const key = (await fixture(page, (f) => f.accountKey()))!;
      await field(page).fill(DRAFT);
      await committed(page);
      await page.getByRole("button", { name: "Start local recording", exact: true }).click();
      await until(page, "f.recording().then(r => r[0]?.chunkCount > 0)");
      const rows = await fixture(page, (f) => f.recording());
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await stopHost(host);
      host = await startHost("pylos.db");
      let navigations = 0;
      page.on("framenavigated", () => navigations++);
      await page.waitForTimeout(400);
      await loginForm(page);
      await until(page, "f.connected() && f.accountKey() !== null");
      await page.waitForTimeout(500);
      expect(navigations, "different-account sign-in navigates").toBeGreaterThan(0);
      expect(await fixture(page, (f) => f.accountKey())).not.toBe(key);
      expect(await field(page).inputValue(), "prior draft not restored").toBe("");
      expect(await fixture(page, (f) => f.recording()), "prior audio not listed").toEqual([]);
      await page.locator("[data-locked-recordings]").waitFor();
      expect(await page.locator("[data-locked-recordings]").textContent()).toMatch(
        /^Locked recordings from another account · [0-9.]+ (B|KB|MB)$/,
      );
      expect(
        await page.evaluate(
          (key) => (window as unknown as { __local: Fixture }).__local.list(key),
          key,
        ),
        "prior partition cannot be read",
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(
        await page.evaluate(
          ([key, id]) => (window as unknown as { __local: Fixture }).__local.readAudio(key!, id!),
          [key, rows[0]!.id],
        ),
        "prior audio cannot play",
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain(DRAFT);
    } finally {
      await stopHost(host);
      host = await startHost("ithaca.db");
      await context.close();
    }
  }, 120_000);
});

describe.skipIf(!executablePath)("auth producer and identity races (#1018)", () => {
  test("on a host without composer files, uploaded references in every inactive staged view survive same-account restoration", async () => {
    const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      const inactive: Array<{ id: string; refs: unknown[] }> = [];
      for (let i = 0; i < 2; i++) {
        if (i) {
          await page.evaluate(
            (id) => (window as unknown as { __local: Fixture }).__local.resume(id),
            SESSION,
          );
          await ready(page);
        }
        await page.getByRole("button", { name: "New chat", exact: true }).click();
        await until(page, "f.activeSessionId() === null");
        await page
          .locator('input[type="file"][accept^=".gpx"]')
          .setInputFiles(resolve(scratch!, "ithaca.gpx"));
        await until(page, "f.tracks().length === 1");
        if (!i) {
          const old = await fixture(page, (f) => f.draftId());
          await fixture(page, (f) => f.rotateUnbound());
          expect(
            await fixture(page, (f) => f.draftId()),
            "rotated draft has a distinct identity",
          ).not.toBe(old);
        }
        inactive.push({
          id: await fixture(page, (f) => f.draftId()),
          refs: await fixture(page, (f) => f.tracks()),
        });
      }
      await page.evaluate(
        (id) => (window as unknown as { __local: Fixture }).__local.resume(id),
        SESSION,
      );
      await ready(page);
      await page
        .locator('input[type="file"][accept^=".gpx"]')
        .setInputFiles(resolve(scratch!, "ithaca.gpx"));
      await until(page, "f.tracks().length === 1");
      const active = await fixture(page, (f) => f.tracks());
      expect(inactive[0]!.id).not.toBe(inactive[1]!.id);
      await committed(page);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.waitForTimeout(400);
      await loginForm(page);
      await ready(page);
      expect(await fixture(page, (f) => f.tracks()), "active staged references restored").toEqual(
        active,
      );
      for (const view of inactive) {
        await page.evaluate(
          (id) => (window as unknown as { __local: Fixture }).__local.openUnbound(id),
          view.id,
        );
        expect(
          await fixture(page, (f) => f.tracks()),
          "inactive staged references restored",
        ).toEqual(view.refs);
      }
    } finally {
      await context.close();
    }
  }, 120_000);
  test("on a host without composer files, restored uploaded reference bytes still govern the mixed composer budget", async () => {
    const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      await page
        .locator('input[type="file"][accept^=".gpx"]')
        .setInputFiles(resolve(scratch!, "ithaca.gpx"));
      await until(page, "f.tracks().length === 1");
      // Controlled canonical host metadata at the combined cap; the tiny original
      // is not uploaded again. The real Composer measures these saved references.
      await fixture(page, (f) => f.nearLimitTracks());
      await committed(page);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.waitForTimeout(400);
      await loginForm(page);
      await ready(page);
      expect(await page.locator("[data-track-chip]").count()).toBe(3);
      expect(
        await page.locator("[data-track-chip]").first().getAttribute("aria-label"),
        "restored chip reports retained bytes",
      ).toContain("15.9 MB");
      expect(await fixture(page, (f) => f.images()), "image fixture starts empty").toEqual([]);
      await page
        .locator('input[type="file"][accept^="image/"][multiple]')
        .setInputFiles(resolve(scratch!, "shroud.png"));
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLInputElement>(
            'input[type="file"][accept^="image/"][multiple]',
          )!.value === "",
      );
      expect(
        await fixture(page, (f) => f.images()),
        "restored track bytes refuse a mixed image over the cap",
      ).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);
  test("an image decode finishing after lock cannot recreate account drafts", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      await field(page).fill(DRAFT);
      await committed(page);
      await page.evaluate(() => {
        const original = window.createImageBitmap;
        let release!: () => void;
        const gate = new Promise<void>((yes) => (release = yes));
        Object.assign(window, { __decode: { started: 0, done: 0, release } });
        const deferredBitmap = async (...args: Parameters<typeof createImageBitmap>) => {
          (window as any).__decode.started++;
          const bitmap = await original(...args);
          await gate;
          (window as any).__decode.done++;
          return bitmap;
        };
        window.createImageBitmap = deferredBitmap as typeof createImageBitmap;
      });
      await page
        .locator('input[type="file"][accept="image/*"][multiple]')
        .setInputFiles(resolve(scratch!, "shroud.png"));
      await page.waitForFunction(() => (window as any).__decode.started === 1);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.evaluate(() => (window as any).__decode.release());
      await page.waitForFunction(() => (window as any).__decode.done === 1);
      await page.waitForTimeout(300);
      expect(
        await fixture(page, (f) => f.allImages()),
        "late image decode cannot repopulate locked drafts",
      ).toEqual([]);
      expect(await fixture(page, (f) => f.text())).toBe("");
      await page.waitForTimeout(400);
      await loginForm(page);
      await ready(page);
      expect(await field(page).inputValue(), "saved text survives the delayed image callback").toBe(
        DRAFT,
      );
      // This host keeps composer files (#3155): the image's original was stored and
      // bound before the lock, so it is the host's draft content and comes back as
      // that original. Its frame, decoded late, never became draft content.
      const back = await fixture(page, (f) => f.images());
      expect(back, "only the stored original, no late frame").toHaveLength(1);
      expect(back[0]).toMatchObject({ mediaType: "image/png", name: "shroud.png" });
      expect(back[0]!.data, "an original by its record, not a frame's base64").toMatch(
        /^[0-9a-f-]{36}:[0-9a-f]{64}:\d+$/,
      );
    } finally {
      await context.close();
    }
  }, 120_000);
  test("on a host without composer files, track-only New chat restores the same unbound composer identity", async () => {
    const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await until(page, "f.activeSessionId() === null");
      await page
        .locator('input[type="file"][accept^=".gpx"]')
        .setInputFiles(resolve(scratch!, "ithaca.gpx"));
      await until(page, "f.tracks().length === 1");
      const refs = await fixture(page, (f) => f.tracks());
      expect(await field(page).inputValue()).toBe("");
      await committed(page);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.waitForTimeout(400);
      await loginForm(page);
      await until(page, "f.phase() === 'active' && f.connected()");
      expect(await fixture(page, (f) => f.activeSessionId()), "New chat stays unbound").toBeNull();
      expect(await fixture(page, (f) => f.tracks()), "track-only unbound draft restored").toEqual(
        refs,
      );
      expect(
        await page.getByText("ithaca.gpx", { exact: true }).count(),
        "restored track chip visible",
      ).toBe(1);
    } finally {
      await context.close();
    }
  }, 120_000);
});

describe.skipIf(!executablePath)("auth-expiry snapshot startup (#1324)", () => {
  test("commit measurement waits for native account restoration", async () => {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    let completion: Promise<void> | undefined;
    let result: "ok" | "error" | undefined;
    try {
      await stopHost(host);
      host = await startHost("ithaca-restoration-measurement.db");
      await signIn(page);
      await page.addInitScript(() => {
        const original = IDBObjectStore.prototype.getAll;
        const held = {
          started: false,
          reserved: false,
          restoreEntered: 0,
          snapshotCalls: 0,
          release: () => {},
        };
        Object.assign(window, { __accountRestoreHold: held });
        IDBObjectStore.prototype.getAll = function (...args: Parameters<typeof original>) {
          const request = Reflect.apply(original, this, args) as IDBRequest;
          const query = args[0];
          const lower = query instanceof IDBKeyRange ? query.lower : query;
          if (
            !held.reserved &&
            this.name === "records" &&
            Array.isArray(lower) &&
            String(lower[0]).startsWith("account:") &&
            String(lower[1]).includes("odysseus-auth-expiry")
          ) {
            held.reserved = true;
            request.addEventListener(
              "success",
              (event) => {
                event.stopImmediatePropagation();
                held.started = true;
                let released = false;
                held.release = () => {
                  IDBObjectStore.prototype.getAll = original;
                  if (!released) {
                    released = true;
                    request.onsuccess?.call(request, event);
                  }
                };
              },
              { once: true },
            );
          }
          return request;
        };
      });
      await page.goto(origin);
      await until(page, "f.connected() && f.accountKey() !== null");
      await page.waitForFunction(
        () =>
          (window as unknown as { __accountRestoreHold: { started: boolean } }).__accountRestoreHold
            .started,
      );
      await page.evaluate(() => {
        const hold = (
          window as unknown as {
            __accountRestoreHold: { restoreEntered: number; snapshotCalls: number };
          }
        ).__accountRestoreHold;
        const f = (window as unknown as { __local: Fixture }).__local;
        const restoring = f.restoring;
        const snapshot = f.snapshotNow;
        f.restoring = () => {
          hold.restoreEntered++;
          return restoring();
        };
        f.snapshotNow = () => {
          hold.snapshotCalls++;
          return snapshot();
        };
      });
      expect(
        await fixture(page, (f) => f.snapshotNow()),
        "the real snapshot still refuses before the account is bound",
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      completion = committed(page).then(
        () => {
          result = "ok";
        },
        () => {
          result = "error";
        },
      );
      await page.waitForFunction(() => {
        const h = (
          window as unknown as {
            __accountRestoreHold: { restoreEntered: number; snapshotCalls: number };
          }
        ).__accountRestoreHold;
        return h.restoreEntered > 0 || h.snapshotCalls > 1;
      });
      const calls = await page.evaluate(
        () =>
          (window as unknown as { __accountRestoreHold: { snapshotCalls: number } })
            .__accountRestoreHold.snapshotCalls,
      );
      expect(
        calls,
        "commit measurement must not dispatch a snapshot before native account restoration",
      ).toBe(1);
      expect(
        result,
        "measurement remains pending while the actual restoration read is held",
      ).toBeUndefined();
      await page.evaluate(() =>
        (
          window as unknown as { __accountRestoreHold: { release(): void } }
        ).__accountRestoreHold.release(),
      );
      await completion;
      expect(result, "restoration release permits the original committed snapshot").toBe("ok");
    } finally {
      await page
        .evaluate(() =>
          (
            window as unknown as { __accountRestoreHold?: { release(): void } }
          ).__accountRestoreHold?.release(),
        )
        .catch(() => {});
      await completion;
      await context.close();
    }
  }, 30_000);
});
