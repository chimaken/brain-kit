/**
 * The options an autonomous Claude turn is built with (#676). The runtime
 * proof is `tests/autonomous-containment.test.ts`; this pins the assembly the
 * proof exercises, including the refusals that never reach a worker.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INFERENCE_PLACEHOLDER,
  WORKER_INFERENCE_SOCKET,
} from "@schlessera/brain-host-runtime/internal";
import { createClaudeSdkTurn } from "../src/sdk-options.js";

const brains: string[] = [];
const finishers: Array<() => Promise<void>> = [];
const credentialKeys = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;
const previousCredentials = new Map<string, string | undefined>();
// The relay-directory assertions diff the temp directory before and after a
// turn. Other test processes create relays in the shared one at the same
// time, so this file gets a temp directory of its own (#4250).
const sharedTmpdir = process.env.TMPDIR;
let privateTmpdir = "";
beforeAll(() => {
  privateTmpdir = mkdtempSync(join(tmpdir(), "claude-autonomous-tmp-"));
  chmodSync(privateTmpdir, 0o755);
  process.env.TMPDIR = privateTmpdir;
});
afterAll(() => {
  if (sharedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = sharedTmpdir;
  rmSync(privateTmpdir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const key of credentialKeys) previousCredentials.set(key, process.env[key]);
});
afterEach(async () => {
  try {
    for (const finish of finishers.splice(0)) await finish();
  } finally {
    try {
      for (const brain of brains.splice(0)) rmSync(brain, { recursive: true, force: true });
    } finally {
      for (const [key, value] of previousCredentials) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      previousCredentials.clear();
    }
  }
});

function ambientCredential(key: string) {
  for (const name of credentialKeys) delete process.env[name];
  if (key !== "none") process.env[key] = "sk-odysseus-fixture";
}

function turn(
  profile: { billing?: "api" | "subscription"; env: Record<string, string> },
  allowedTools = ["Bash", "mcp__brain-ui__show_block"],
  containment: "restricted" | "none" = "restricted",
  workerProviderMasks?: { folders: string[]; index: string },
) {
  const brain = mkdtempSync(join(tmpdir(), "claude-autonomous-envelope-"));
  brains.push(brain);
  const sdkTurn = createClaudeSdkTurn({
    backend: { brainPath: brain } as never,
    req: {
      prompt: "Odysseus triage",
      signal: new AbortController().signal,
      enforceAllowedTools: true,
      noGrantSurface: true,
      bridge: {
        emit: () => {},
        checkpointPermission: () => {},
        requestPermission: async () => ({ behavior: "deny", message: "no" }),
      },
      autonomous: {
        origin: "autonomous",
        persistence: "none",
        ...(containment === "restricted" ? { containment } : {}),
        allowedTools,
        systemPromptAppend: "Server snapshot.",
      },
      ...(workerProviderMasks ? { workerProviderMasks } : {}),
    } as never,
    profile: {
      id: "fixture",
      label: "Fixture",
      requiredEnvKeys: [],
      billing: profile.billing,
      // Override admitted host credentials before applying this fixture's own.
      buildEnv: () => ({
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        ...profile.env,
      }),
    } as never,
    abortController: new AbortController(),
    allowedTools,
    confirmPatterns: [],
    turnLock: { acquire: () => undefined, release: () => undefined } as never,
    log: () => undefined,
  });
  finishers.push(sdkTurn.finishWorker);
  return sdkTurn;
}

describe("autonomous Claude envelope", () => {
  test("no ambient settings or MCP server; instructions are the server snapshot", () => {
    const { options } = turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } });
    expect(options.settingSources).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    // Membership is enforced, not hidden: an out-of-roster call must escalate.
    expect(options.tools).toBeUndefined();
    expect(options.persistSession).toBe(false);
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["brain-ui"]);
    // The sandbox note is rendered by the server from the worker's mounts (#1626), and the
    // resource-limit note from the launch's own limits (#1660), never from content.
    expect(options.systemPrompt).toEqual([
      expect.stringContaining("brain-kit autonomous instructions v1"),
      expect.stringMatching(/This is a restricted \(autonomous\) turn[\s\S]*Limits in this turn:/),
      "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__",
    ]);
  });

  test("the restricted worker reads the runtime-state note rendered from its allowance (#1625)", () => {
    const { options } = turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } });
    expect((options.systemPrompt as string[]).join("\n")).toContain("- **Runtime state: 64 MiB.**");
  });

  test("host-admitted provider masks join the restricted sandbox its mounts and note come from (#2691)", () => {
    const plain = (
      turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } }).options
        .systemPrompt as string[]
    ).join("\n");
    expect(plain).not.toContain("Provider policy hides");
    const masked = turn(
      { billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } },
      undefined,
      "restricted",
      // tmp-path: names the private-index location a mask points at; nothing is created there
      { folders: ["me"], index: join(tmpdir(), "brain-private-index-odysseus") },
    );
    expect(
      (masked.options.systemPrompt as string[]).join("\n"),
      "RESTRICTED_NOTE_NAMES_THE_MASKS",
    ).toContain("Provider policy hides `me/` from this turn: it reads as empty");
  });

  test("the worker environment holds a placeholder and the relay route, never the credential or host variables", () => {
    const previous = process.env.ODYSSEUS_HOST_ONLY;
    process.env.ODYSSEUS_HOST_ONLY = "host-only";
    try {
      const { options, pinnedSettingsEnv } = turn({
        billing: "api",
        env: { ANTHROPIC_API_KEY: "sk-odysseus-real", ANTHROPIC_BASE_URL: "https://api.example" },
      });
      const env = options.env as Record<string, string>;
      expect(env.ANTHROPIC_API_KEY).toBe(INFERENCE_PLACEHOLDER);
      expect(env.ANTHROPIC_UNIX_SOCKET).toBe(WORKER_INFERENCE_SOCKET);
      expect(env.ANTHROPIC_BASE_URL).toBe("http://localhost");
      expect(JSON.stringify(env)).not.toContain("sk-odysseus-real");
      expect(JSON.stringify(env)).not.toContain("api.example");
      expect(env.ODYSSEUS_HOST_ONLY).toBeUndefined();
      expect(env.HOME).toBeUndefined();
      // Flag settings pin the same route, so no settings tier can reroute it.
      expect(options.settings).toMatchObject({ apiKeyHelper: "", env: pinnedSettingsEnv });
    } finally {
      if (previous === undefined) delete process.env.ODYSSEUS_HOST_ONLY;
      else process.env.ODYSSEUS_HOST_ONLY = previous;
    }
  });

  test("a subscription turn crosses only with an explicit OAuth token, held by the relay", () => {
    const { options } = turn({ env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-odysseus" } });
    const env = options.env as Record<string, string>;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(INFERENCE_PLACEHOLDER);
    expect(env.ANTHROPIC_API_KEY).toBe("");
  });

  const relayDirs = () => {
    expect(tmpdir(), "relays are counted in this file's own temp directory").toBe(privateTmpdir);
    return new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("brain-inference-")));
  };

  test.each(["none", ...credentialKeys])(
    "an API profile without a credential refuses before a relay or worker exists (ambient %s)",
    (key) => {
      ambientCredential(key);
      const before = relayDirs();
      expect(() => turn({ billing: "api", env: {} })).toThrow("has no inference credential");
      expect([...relayDirs()].filter((name) => !before.has(name))).toEqual([]);
    },
  );

  test.each(["none", ...credentialKeys])(
    "a subscription profile without a token refuses before a relay or worker exists (ambient %s)",
    (key) => {
      ambientCredential(key);
      const before = relayDirs();
      expect(() => turn({ env: {} })).toThrow("need CLAUDE_CODE_OAUTH_TOKEN");
      expect([...relayDirs()].filter((name) => !before.has(name))).toEqual([]);
    },
  );

  test("a nonpersistent turn without restricted containment, such as a handoff summary, is unchanged", () => {
    const { options } = turn({ env: {} }, [], "none");
    expect(options.settingSources).toEqual(["project"]);
    expect(options.strictMcpConfig).toBeUndefined();
    expect(options.persistSession).toBe(false);
    expect((options.env as Record<string, string>).ANTHROPIC_UNIX_SOCKET).toBe("");
  });

  test("finishing the turn stops its relay", async () => {
    const before = relayDirs();
    const sdkTurn = turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } });
    const created = [...relayDirs()].filter((name) => !before.has(name));
    expect(created).toHaveLength(1);
    await sdkTurn.finishWorker();
    // tmp-path: asserts production removed the mkdtemp relay directory it created under tmpdir()
    expect(existsSync(join(tmpdir(), created[0]!))).toBe(false);
  });
});
