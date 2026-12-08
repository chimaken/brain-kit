/**
 * Direct tests for the units #2519 extracted from `assembleClaudeSdkTurn`.
 * What they compose into is pinned byte-for-byte by sdk-options-snapshot.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assemblePromptContext,
  computeToolRoster,
  firstPartyInferenceUpstream,
  turnChildEnvironment,
} from "../src/sdk-options.js";

const handler = async () => {
  throw new Error("PRIVILEGED_HANDLER_EXECUTED");
};
const request = (extra: Record<string, unknown> = {}) =>
  ({
    prompt: "Which way to Ithaca?",
    signal: new AbortController().signal,
    bridge: {
      emit: () => {},
      askUser: handler,
      askUserList: handler,
      requestMask: handler,
      requestImageMarkup: handler,
      getLocation: handler,
      queryActivity: handler,
    },
    ...extra,
  }) as never;

describe("computeToolRoster", () => {
  test("an interactive turn binds its bridge handlers and auto-allows them after the deployment's tools", () => {
    const roster = computeToolRoster(request(), ["Read", "Bash"]);
    expect(roster.allowed).toEqual([
      "Read",
      "Bash",
      "mcp__brain-ui__ask_user",
      "mcp__brain-ui__ask_user_list",
      "mcp__brain-ui__get_current_location",
      "mcp__brain-ui__request_image_mask",
      "mcp__brain-ui__request_image_markup",
      "mcp__brain-ui__query_activity",
      "mcp__brain-ui__turn_temp",
      "mcp__brain-ui__show_block",
    ]);
    expect(roster.askUser).toBe(handler);
    expect(roster.hosted).toBe(false);
    expect(roster.turnTempTool).toBe(true);
  });

  test("a turn with no grant surface withholds the handlers that need eyes", () => {
    const roster = computeToolRoster(request({ noGrantSurface: true }), []);
    expect(roster.requestMask).toBeUndefined();
    expect(roster.requestImageMarkup).toBeUndefined();
    expect(roster.askUserList).toBeUndefined();
    expect(roster.askUser).toBe(handler);
    expect(roster.allowed).not.toContain("mcp__brain-ui__request_image_mask");
    expect(roster.allowed).not.toContain("mcp__brain-ui__request_image_markup");
  });

  test("a hosted turn migrates legacy writers and keeps native writers beside the server's", () => {
    const roster = computeToolRoster(request({ applicationAuthority: "server" }), [
      "Write",
      "mcp__brain__brain_add",
    ]);
    expect(roster.hosted).toBe(true);
    expect(roster.allowed.slice(0, 3)).toEqual([
      "Write",
      "mcp__brain-ui__write_file",
      "mcp__brain-ui__brain_add",
    ]);
  });

  test("an autonomous roster is exactly the server's", () => {
    const roster = computeToolRoster(
      request({ autonomous: { origin: "autonomous", allowedTools: ["Read"] } }),
      ["Read"],
    );
    expect(roster.allowed).toEqual(["Read"]);
    expect(roster.turnTempTool).toBe(false);
  });
});

describe("turnChildEnvironment", () => {
  const profile = {
    requiredEnvKeys: ["ODYSSEUS_KEY"],
    buildEnv: () => ({}),
    billing: "subscription",
  } as never;

  test("an ordinary turn runs with its resolved environment unchanged", () => {
    const turnEnvironment = {
      ODYSSEUS_KEY: "k",
      CLAUDE_CODE_OAUTH_TOKEN: "fixture",
      HOME: "/home/penelope",
    };
    const env = turnChildEnvironment({ profile, turnEnvironment }, undefined);
    expect(env.childEnv).toEqual(turnEnvironment);
    expect(env.childEnv).not.toBe(turnEnvironment);
    expect(env.inferenceEnv).toBeUndefined();
    expect(env.providerKeys).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  test("unqualified production tool search stays off on every selected origin", () => {
    for (const route of [undefined, "https://api.anthropic.com", "https://api.anthropic.com/"]) {
      const turnEnvironment = { ANTHROPIC_BASE_URL: route, ENABLE_TOOL_SEARCH: "false" };
      expect(firstPartyInferenceUpstream(turnEnvironment)).toBe(true);
      const env = turnChildEnvironment(
        { profile, turnEnvironment, hostInference: { proxyDir: "/run/relay" } },
        undefined,
      );
      expect(env.inferenceEnv?.ENABLE_TOOL_SEARCH).toBe("false");
      expect(env.childEnv.ENABLE_TOOL_SEARCH).toBe("false");
    }
    for (const route of [
      "https://gateway.example.com",
      "http://api.anthropic.com",
      "https://api.anthropic.com.example.com",
      "https://odysseus@api.anthropic.com",
      "https://api.anthropic.com?route=ithaca",
      "not a URL",
    ]) {
      const turnEnvironment = { ANTHROPIC_BASE_URL: route, ENABLE_TOOL_SEARCH: "true" };
      expect(firstPartyInferenceUpstream(turnEnvironment)).toBe(false);
      const env = turnChildEnvironment(
        { profile, turnEnvironment, hostInference: { proxyDir: "/run/relay" } },
        undefined,
      );
      expect(env.inferenceEnv?.ENABLE_TOOL_SEARCH).toBe("false");
      expect(env.childEnv.ENABLE_TOOL_SEARCH).toBe("false");
    }
  });

  test("a relayed turn keeps the profile's credential on the host and points inference at the relay", () => {
    const env = turnChildEnvironment(
      {
        profile,
        turnEnvironment: {
          ODYSSEUS_KEY: "k",
          CLAUDE_CODE_OAUTH_TOKEN: "fixture",
          HOME: "/home/penelope",
        },
        hostInference: { proxyDir: "/run/relay", baseUrl: "http://localhost" },
      },
      undefined,
    );
    expect(env.childEnv.ODYSSEUS_KEY).toBeUndefined();
    expect(env.childEnv.HOME).toBe("/home/penelope");
    expect(env.childEnv.ANTHROPIC_BASE_URL).toBe("http://localhost");
    expect(env.inferenceEnv?.ANTHROPIC_UNIX_SOCKET).toEndWith("/inference.sock");
    // The relay's placeholder replaces the token, so the note names no kept provider key.
    expect(env.childEnv.CLAUDE_CODE_OAUTH_TOKEN).not.toBe("fixture");
    expect(env.providerKeys).toEqual([]);
  });
});

describe("assemblePromptContext", () => {
  test("an interactive turn snapshots a fixed append and carries live facts on the user message", () => {
    const brain = mkdtempSync(join(tmpdir(), "odysseus-prompt-context-"));
    try {
      const req = request({ sessionId: undefined });
      const narrow = computeToolRoster(request({ noGrantSurface: true }), []);
      const wide = computeToolRoster(req, []);
      const sandbox = {
        brain,
        profile: "governed",
        restricted: false,
        areas: [],
        scratchAliasesRemoved: [],
      } as never;
      const a = assemblePromptContext({ brainPath: brain }, req, narrow, sandbox, "SANDBOX NOTE");
      const b = assemblePromptContext({ brainPath: brain }, req, wide, sandbox, "SANDBOX NOTE");
      // The append is the same whatever the roster: it must not move the cached prefix.
      expect(a.append).toBe(b.append);
      expect(a.append, "CLAUDE_FIXED_APPEND_BATCHES_INDEPENDENT_READS").toContain("Batch your");
      expect(a.append).not.toContain("SANDBOX NOTE");
      expect(a.prepare?.().text).toContain("SANDBOX NOTE");
      expect(a.context).toBeDefined();
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test("the fixed append sends GitHub through the host tools under their visible names (#3799)", () => {
    const brain = mkdtempSync(join(tmpdir(), "odysseus-prompt-context-"));
    try {
      const req = request({ sessionId: undefined });
      const sandbox = {
        brain,
        profile: "governed",
        restricted: false,
        areas: [],
        scratchAliasesRemoved: [],
      } as never;
      const { append } = assemblePromptContext(
        { brainPath: brain },
        req,
        computeToolRoster(req, []),
        sandbox,
        "SANDBOX NOTE",
      );
      expect(append, "CLAUDE_FIXED_APPEND_GITHUB_LINE").toContain(
        "- **GitHub goes through the host tools.**",
      );
      for (const name of ["read", "search", "create", "comment"])
        expect(append, `CLAUDE_FIXED_APPEND_NAMES ${name}`).toContain(
          `\`mcp__brain-ui__brain_github_issue_${name}\``,
        );
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test("an autonomous turn has no prompt context and appends its brief to the sandbox note", () => {
    const brain = mkdtempSync(join(tmpdir(), "odysseus-prompt-context-"));
    try {
      const req = request({
        autonomous: {
          origin: "autonomous",
          allowedTools: [],
          systemPromptAppend: "Tally the herds.",
        },
      });
      const prompt = assemblePromptContext(
        { brainPath: brain },
        req,
        computeToolRoster(req, []),
        { brain } as never,
        "SANDBOX NOTE",
      );
      expect(prompt.context).toBeUndefined();
      expect(prompt.prepare).toBeUndefined();
      expect(prompt.append).toBe("Tally the herds.\n\nSANDBOX NOTE");
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });
});
