/**
 * Credentialed maintenance on a host with managed native storage reaches the
 * brain CLI's providers only through the metered relay (#1673), under real
 * bubblewrap: the relayed keys and the brain's `.env*` never reach the worker,
 * the real `brain search` embeds its query through the relay with the host's
 * key, and each request is metered against the turn that started the run, or
 * its day. The upstream is a fictional loopback Gemini endpoint the operator lists.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createNativeBrainManagerClient,
  type ProviderRelayReceipt,
} from "@schlessera/brain-host-runtime/internal";
import { createHostBoundary, type BrainExecution } from "../src/brain/host-boundary.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const BRAIN_CLI = join(ROOT, "packages/core/src/cli/brain.ts");
const HOST_KEYS = {
  GEMINI_API_KEY: "odysseus-host-gemini-key",
  OPENAI_API_KEY: "odysseus-host-openai-key",
  ANTHROPIC_API_KEY: "odysseus-host-anthropic-key",
  TYPESAFE_API_KEY: "odysseus-host-typesafe-key",
};
const DOTENV_KEY = "odysseus-dotenv-gemini-key";
const vector = () => Array.from({ length: 1536 }, (_, index) => (index % 13) / 13);

let upstream: ReturnType<typeof Bun.serve>;
const seen: Array<{ path: string; key: string | null }> = [];
let root: string, brain: string;
const cleanup: Array<() => Promise<void>> = [];

beforeAll(async () => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      seen.push({ path: url.pathname, key: request.headers.get("x-goog-api-key") });
      const count = ((await request.json()) as { requests?: unknown[] }).requests?.length ?? 1;
      return Response.json({
        embeddings: Array.from({ length: count }, () => ({ values: vector() })),
        usageMetadata: {
          promptTokenCount: 9 * count,
          promptTokenDetails: [{ modality: "TEXT", tokenCount: 9 * count }],
        },
      });
    },
  });
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  root = mkdtempSync(join(ROOT, "tmp/maintenance-provider-relay-"));
  brain = join(root, "brain");
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(
    join(brain, "notes/ithaca.md"),
    "---\ntype: note\ntitle: Ithaca harbour\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n" +
      "Odysseus checks the harbour at Ithaca before the fleet sails.\n",
  );
  writeFileSync(
    join(brain, "brain.config.json"),
    JSON.stringify({ embeddings: { provider: "gemini" } }),
  );
  writeFileSync(join(brain, ".env"), `GEMINI_API_KEY=${DOTENV_KEY}\n`);
  const index = Bun.spawn([process.execPath, BRAIN_CLI, "index", "--embeddings", "--json"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: root,
      BRAIN_ROOT: brain,
      BUN_OPTIONS: "--no-env-file",
      GEMINI_API_KEY: HOST_KEYS.GEMINI_API_KEY,
      GOOGLE_GEMINI_BASE_URL: upstream.url.origin,
    },
  });
  const [code, stderr] = await Promise.all([index.exited, new Response(index.stderr).text()]);
  if (code !== 0) throw new Error(`brain index --embeddings failed: ${stderr}`);
  // The index's own embedding request is setup, not a test's provider contact.
  seen.length = 0;
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  seen.length = 0;
});
afterAll(() => {
  upstream.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function boundary(options: { blocked?: boolean } = {}) {
  const state = mkdtempSync(join(root, "state-"));
  const native = createNativeAppFixture(brain);
  cleanup.push(native.close);
  const metered: Array<{ turnId: string | null; attempt: ProviderRelayReceipt }> = [],
    admitted: Array<string | null> = [];
  const host = createHostBoundary({
    brainPath: brain,
    dbPath: join(state, "ui.db"),
    exec: {},
    nativeManager: createNativeBrainManagerClient(native.nativeBrain),
    providerRelay: {
      origins: new Map([["GEMINI_API_KEY", [upstream.url.origin]]]),
      admit: (turnId) => {
        admitted.push(turnId);
        return options.blocked
          ? { allowed: false, message: "UTC day inference budget reached." }
          : { allowed: true };
      },
      observe: (turnId, attempt) => {
        if (attempt.outcome !== "dispatched") metered.push({ turnId, attempt });
      },
    },
  });
  return { host, metered, admitted };
}

async function execute(
  host: ReturnType<typeof createHostBoundary>,
  method: "run" | "launch",
  execution: BrainExecution,
) {
  if (method === "run") return host.run(execution);
  const child = await host.launch(execution);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const hostEnv = () => ({
  PATH: "/usr/bin:/bin",
  BRAIN_ROOT: brain,
  ...HOST_KEYS,
  GOOGLE_GEMINI_BASE_URL: upstream.url.origin,
});
const search = (turnId?: string): BrainExecution => ({
  argv: [process.execPath, BRAIN_CLI, "search", "Ithaca harbour", "--json"],
  env: { ...hostEnv(), GOOGLE_GEMINI_BASE_URL: upstream.url.origin },
  credentials: true,
  gate: "shared",
  purpose: "Odysseus maintenance search",
  ...(turnId ? { turnId } : {}),
});

for (const method of ["run", "launch"] as const) {
  test(`credentialed maintenance ${method} holds no relayed key and no .env`, async () => {
    const { host } = boundary();
    const program = `const read = name => { try { return require("node:fs").readFileSync(name, "utf8"); } catch (error) { return error.code; } };
      console.log(JSON.stringify({ env: process.env, dotenv: read(".env") }));`;
    const result = await execute(host, method, {
      argv: [process.execPath, "--config=/dev/null", "-e", program],
      env: hostEnv(),
      credentials: true,
      gate: "exclusive",
      purpose: "Odysseus credentialed maintenance",
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout) as { env: Record<string, string>; dotenv: string };
    expect(
      ["GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"].filter(
        (name) => observed.env[name] !== undefined,
      ),
      "RELAYED_MAINTENANCE_HOLDS_NO_RELAYED_KEY",
    ).toEqual([]);
    expect(
      [
        DOTENV_KEY,
        HOST_KEYS.GEMINI_API_KEY,
        HOST_KEYS.OPENAI_API_KEY,
        HOST_KEYS.ANTHROPIC_API_KEY,
      ].filter((secret) => result.stdout.includes(secret)),
      "RELAYED_MAINTENANCE_LEAKS_NO_RELAYED_KEY",
    ).toEqual([]);
    expect(observed.dotenv, "RELAYED_MAINTENANCE_DOTENV_MASKED").toBe("EACCES");
    // JeV is relayed for turn workers only (#3792): its key stays with credentialed maintenance, whose
    // sync judge and propagation review call TypeSafe directly (disclosed in status).
    expect(observed.env.TYPESAFE_API_KEY).toBe(HOST_KEYS.TYPESAFE_API_KEY);
    expect(observed.env.BRAIN_PROVIDER_RELAY_SOCKET).toBe("/run/brain-providers/relay.sock");
    expect(observed.env.BRAIN_WITHHELD_KEYS, "RELAYED_MAINTENANCE_NAMES_HELD_KEYS").toBe(
      "ANTHROPIC_API_KEY,GEMINI_API_KEY,OPENAI_API_KEY",
    );
  });

  test(`maintenance ${method} search embeds through the relay and is metered`, async () => {
    const { host, metered, admitted } = boundary();
    const turnId = method === "run" ? "voyage-turn" : undefined;
    const result = await execute(host, method, search(turnId));
    expect(result.exitCode, result.stderr).toBe(0);
    const found = JSON.parse(result.stdout) as {
      results: Array<{ path: string }>;
      warnings: string[];
    };
    expect(found.warnings.join("\n"), "RELAYED_MAINTENANCE_SEARCH_NO_FALLBACK").not.toMatch(
      /provider_unavailable|FTS-only|vector search/,
    );
    expect(found.results.map((entry) => entry.path)).toContain("notes/ithaca.md");
    expect(seen, "RELAYED_MAINTENANCE_HOST_KEY_AT_PROVIDER").toEqual([
      {
        path: "/v1beta/models/gemini-embedding-2:batchEmbedContents",
        key: HOST_KEYS.GEMINI_API_KEY,
      },
    ]);
    // A tool-started run is charged to its turn; any other run to its day alone.
    // Admitted on arrival and again just before dispatch.
    expect(admitted, "RELAYED_MAINTENANCE_ADMITTED_PER_REQUEST").toEqual([
      turnId ?? null,
      turnId ?? null,
    ]);
    expect(metered, "RELAYED_MAINTENANCE_METERED").toMatchObject([
      {
        turnId: turnId ?? null,
        attempt: {
          family: "gemini",
          operation: "embeddings",
          outcome: "completed",
          usage: { inputTokens: 9 },
        },
      },
    ]);
  });
}

test("a blocked day refuses maintenance's provider request before contact", async () => {
  const { host, metered } = boundary({ blocked: true });
  const result = await host.run(search());
  expect(result.exitCode, result.stderr).toBe(0);
  const found = JSON.parse(result.stdout) as { warnings: string[] };
  expect(found.warnings.join("\n"), "RELAYED_MAINTENANCE_BUDGET_REFUSED").toContain(
    "budget_exceeded",
  );
  expect(seen, "RELAYED_MAINTENANCE_REFUSED_BEFORE_CONTACT").toEqual([]);
  expect(metered).toEqual([]);
});

test("a built-in key outside the run's own environment is neither released nor named", async () => {
  // A cron job's audience never held ANTHROPIC_API_KEY; the server's own value must not reach it through the relay.
  const saved = Object.getOwnPropertyDescriptor(process.env, "ANTHROPIC_API_KEY");
  process.env.ANTHROPIC_API_KEY = HOST_KEYS.ANTHROPIC_API_KEY;
  try {
    const { host } = boundary();
    const { ANTHROPIC_API_KEY: _omitted, ...cronKeys } = HOST_KEYS;
    void _omitted;
    const result = await host.run({
      argv: [
        process.execPath,
        "--config=/dev/null",
        "-e",
        "console.log(process.env.BRAIN_WITHHELD_KEYS ?? '')",
      ],
      env: { PATH: "/usr/bin:/bin", BRAIN_ROOT: brain, ...cronKeys },
      credentials: true,
      gate: "exclusive",
      purpose: "Odysseus cron job",
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim(), "MAINTENANCE_AUDIENCE_BOUNDS_RELAYED_KEYS").toBe(
      "GEMINI_API_KEY,OPENAI_API_KEY",
    );
  } finally {
    if (saved) Object.defineProperty(process.env, "ANTHROPIC_API_KEY", saved);
    else delete process.env.ANTHROPIC_API_KEY;
  }
});

// Force Git to write two temporary outputs before refusing, so the publication
// assertion remains meaningful even after conservative headroom was added.
test("failed hosted packing publishes no Git files while ordinary index output publishes", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const realGit = Bun.which("git")!;
  const git = (...args: string[]) => {
    const child = Bun.spawnSync([realGit, "-C", brain, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return child.stdout.toString();
  };
  git("init", "-q");
  const pack = join(brain, ".git/objects/pack");
  const before = readdirSync(pack).sort();
  const note = join(brain, "notes/ithaca.md");
  writeFileSync(note, readFileSync(note, "utf8") + "\nAthena reviews the departure.\n");
  const index = join(brain, ".brain-index/brain.db");
  const indexBefore = statSync(index).mtimeMs;
  const bin = join(ROOT, "tmp/failed-pack-bin-" + crypto.randomUUID());
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
for arg in "$@"; do
 if [ "$arg" = maintenance ]; then
   data=""; next=""
   for part in "$@"; do
     if [ "$next" = yes ]; then data="$part"; next=""; fi
     if [ "$part" = -C ]; then next=yes; fi
   done
   printf partial > "$data/.git/objects/pack/tmp_pack_Ithaca"
   printf companion > "$data/.git/objects/pack/tmp_pack_Athena"
   printf completed-first-task > "$data/.git/objects/pack/pack-0000000000000000000000000000000000000000.pack"
   echo 'fatal: Out of diskspace (ITHACA_PACK_REFUSAL_INJECTED)' >&2
   exit 128
 fi
done
exec '${realGit}' "$@"
`,
    { mode: 0o755 },
  );
  const which = Bun.which;
  const selectedGit = spyOn(Bun, "which").mockImplementation((name, options) =>
    name === "git" ? join(bin, "git") : which(name, options),
  );
  try {
    const { host } = boundary();
    const result = await host.run({
      argv: [process.execPath, BRAIN_CLI, "maintain", "--json"],
      env: hostEnv(),
      credentials: true,
      gate: "exclusive",
      purpose: "Odysseus failed packing",
    });
    expect(
      JSON.parse(result.stdout).find((row: { step: string }) => row.step === "git").result,
      "PACK_REFUSAL_INJECTION_EXECUTED",
    ).toStartWith("FAILED — no space: git packing ran out of space");
    expect(readdirSync(pack).sort(), "FAILED_PACK_PUBLISHES_NO_GIT_FILES").toEqual(before);
    expect(
      JSON.parse(result.stdout).find((row: { step: string }) => row.step === "index").result,
      "FAILED_PACK_INDEX_PUBLISHED",
    ).toContain("ok —");
    expect(statSync(index).mtimeMs, "FAILED_PACK_INDEX_BYTES_PUBLISHED").toBeGreaterThan(
      indexBefore,
    );
    expect(result.exitCode).toBe(2);
  } finally {
    selectedGit.mockRestore();
    rmSync(bin, { recursive: true, force: true });
  }
});

for (const method of ["run", "launch"] as const) {
  test(`a nonzero maintain ${method} conservatively discards Git while publishing index output`, async () => {
    const { existsSync, readFileSync, statSync } = await import("node:fs");
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-C", brain, ...args], { stdout: "pipe", stderr: "pipe" });
    expect(git("init", "-q").exitCode).toBe(0);
    const blob = Bun.spawnSync(["git", "-C", brain, "hash-object", "-w", "--stdin"], {
      stdin: Buffer.from(`Athena ${method}`),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(blob.exitCode).toBe(0);
    const hash = blob.stdout.toString().trim(),
      loose = join(brain, ".git/objects", hash.slice(0, 2), hash.slice(2));
    expect(git("update-ref", `refs/athena/${method}`, hash).exitCode).toBe(0);
    const index = join(brain, ".brain-index/brain.db"),
      indexBefore = statSync(index).mtimeMs;
    const note = join(brain, "notes/ithaca.md");
    writeFileSync(note, readFileSync(note, "utf8") + `\nAthena checks ${method}.\n`);
    rmSync(join(brain, ".brain"), { recursive: true, force: true });
    writeFileSync(join(brain, ".brain"), "Scratch cannot be a file.");
    try {
      mkdirSync(join(brain, "scripts"), { recursive: true });
      writeFileSync(
        join(brain, "scripts/brain-cli.ts"),
        `await import(${JSON.stringify(BRAIN_CLI)});`,
      );
      const { host } = boundary();
      const argv =
        method === "launch"
          ? ["bun", "scripts/brain-cli.ts", "maintain", "--json"]
          : [process.execPath, BRAIN_CLI, "maintain", "--json"];
      const result = await execute(host, method, {
        argv,
        env: hostEnv(),
        credentials: true,
        gate: "exclusive",
        purpose: "Odysseus independent maintenance",
      });
      const report = JSON.parse(result.stdout);
      expect(
        report.find((row: { step: string }) => row.step === "git").result,
        "GIT_SUCCEEDS_DESPITE_SCRATCH",
      ).toStartWith("ok — packed ");
      expect(report.find((row: { step: string }) => row.step === "scratch").result).toStartWith(
        "FAILED",
      );
      expect(result.exitCode).toBe(2);
      expect(existsSync(loose), "NONZERO_MAINTAIN_DISCARDS_GIT").toBe(true);
      expect(git("cat-file", "-e", hash).exitCode).toBe(0);
      expect(statSync(index).mtimeMs, "NONZERO_MAINTAIN_PUBLISHES_INDEX").toBeGreaterThan(
        indexBefore,
      );
    } finally {
      rmSync(join(brain, ".brain"), { recursive: true, force: true });
    }
  });
  test(`headroom skip ${method} publishes no frozen Git objects`, async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const snapshot = (prefix = ""): string[] =>
      readdirSync(join(brain, ".git", prefix), { withFileTypes: true })
        .flatMap((entry) =>
          entry.isDirectory()
            ? snapshot(prefix + entry.name + "/")
            : [
                prefix +
                  entry.name +
                  ":" +
                  readFileSync(join(brain, ".git", prefix, entry.name)).toString("hex"),
              ],
        )
        .sort();
    expect(Bun.spawnSync(["git", "-C", brain, "init", "-q"]).exitCode).toBe(0);
    // Force a new frozen attribute blob even if an earlier successful pack
    // already published the empty attributes tree.
    const attributes = `notes/ithaca.md -diff\n# Ithaca ${method}\n`;
    writeFileSync(join(brain, ".gitattributes"), attributes);
    const blob = Bun.spawnSync(["git", "-C", brain, "hash-object", "--stdin"], {
      stdin: Buffer.from(attributes),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(blob.exitCode).toBe(0);
    expect(
      Bun.spawnSync(["git", "-C", brain, "cat-file", "-e", blob.stdout.toString().trim()], {
        stdout: "pipe",
        stderr: "pipe",
      }).exitCode,
      "SKIP_FIXTURE_LACKS_FROZEN_ATTRIBUTE_BLOB",
    ).not.toBe(0);
    const before = snapshot(),
      saved = process.env.BRAIN_UI_OUTPUT_STAGING_BYTES;
    process.env.BRAIN_UI_OUTPUT_STAGING_BYTES = String(4 * 1024 * 1024);
    try {
      const { host } = boundary();
      const result = await execute(host, method, {
        argv: [process.execPath, BRAIN_CLI, "maintain", "--json"],
        env: hostEnv(),
        credentials: true,
        gate: "exclusive",
        purpose: "Odysseus skipped packing",
      });
      expect(
        JSON.parse(result.stdout).find((row: { step: string }) => row.step === "git").result,
        "HOSTED_HEADROOM_SKIP_EXECUTED",
      ).toStartWith("skipped — packing_headroom");
      expect(snapshot(), "SKIPPED_GIT_PUBLISHES_NO_SCAFFOLD_OBJECTS").toEqual(before);
    } finally {
      if (saved === undefined) delete process.env.BRAIN_UI_OUTPUT_STAGING_BYTES;
      else process.env.BRAIN_UI_OUTPUT_STAGING_BYTES = saved;
      rmSync(join(brain, ".gitattributes"), { force: true });
    }
  });
}
