/**
 * The Google note rule in the Claude backend's gate (#5126): every native
 * writer and the shell ask the host's `googleNoteRule` on the input that will
 * run, before the write lock, whatever admitted them; a refusal is the deny
 * the model is told, and no lock is taken. Routed brain writes meet the rule
 * on the server's application route instead, so the gate leaves them alone.
 *
 * The input that runs is the input checked (review F2): a permission answer
 * that replaces the input, or a rewrite hook's `updatedInput`, is checked
 * again before it is allowed. `MultiEdit` is in the hook's matcher (review C3).
 */
import { describe, expect, test } from "bun:test";
import type { PermissionRequest } from "@schlessera/brain-ui-sdk/server";

import {
  createNativeFileGuards,
  createPermissionContext,
  createPermissionWiring,
  mutatingHookFor,
  type PermissionWiringOptions,
} from "../src/permission-hooks.js";
import { MUTATING_TOOL_MATCHER } from "../src/tool-policy.js";
import { registerBrainApplicationTools } from "../src/brain-application-tools.js";
import { TOOL_USE_ID_META_KEY } from "../src/tool-use-id.js";

const REFUSAL =
  "This write repeats 64 words of a mail from this chat word for word. Nothing was written.";

function hook(
  options: {
    rule?: (write: {
      toolUseId: string;
      toolName: string;
      input: unknown;
    }) => Promise<string | null>;
    applyBrain?: boolean;
    confirmPatterns?: RegExp[];
    decide?: (
      request: PermissionRequest,
    ) => Promise<{ behavior: "allow"; updatedInput?: Record<string, unknown> }>;
  } = {},
) {
  const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
  const locks: string[] = [];
  const wiring: PermissionWiringOptions = {
    req: {
      prompt: "Save the voyage plan",
      signal: new AbortController().signal,
      // A governed typed turn, where the native writers write the brain directly.
      workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
      bridge: {
        emit: () => {},
        requestPermission: options.decide ?? (async () => ({ behavior: "allow" })),
        ...(options.applyBrain
          ? { applyBrain: async () => ({ ok: true, message: "", changes: [] }) }
          : {}),
        ...(options.rule
          ? {
              googleNoteRule: async (write: {
                toolUseId: string;
                toolName: string;
                input: unknown;
              }) => {
                asked.push(write);
                return options.rule!(write);
              },
            }
          : {}),
      },
    } as never,
    allowedTools: ["Read", "Write", "Edit", "NotebookEdit", "Bash"],
    confirmPatterns: options.confirmPatterns ?? [],
    brainPath: "/srv/odysseus-brain",
    turnLock: {
      acquireForTool: async (id: string) => {
        locks.push(id);
        return { ok: true };
      },
      releaseForTool() {},
    } as never,
    childEnv: {},
    log: () => {},
    observeFile: () => undefined,
  };
  const { nativeRefusal } = createNativeFileGuards(wiring);
  const run = mutatingHookFor(createPermissionContext(wiring, nativeRefusal));
  const call = (tool_name: string, tool_input: Record<string, unknown>) =>
    run(
      { hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "toolu_raft" } as never,
      undefined,
      { signal: new AbortController().signal },
    );
  return { call, asked, locks };
}

const decision = (output: Awaited<ReturnType<ReturnType<typeof hook>["call"]>>) =>
  "hookSpecificOutput" in output
    ? (output.hookSpecificOutput as {
        permissionDecision?: string;
        permissionDecisionReason?: string;
      })
    : {};

describe("the Claude gate asks the host's note rule", () => {
  test("a refused native write or shell command is denied with the host's words, before the write lock", async () => {
    for (const [tool, input] of [
      ["Write", { file_path: "/srv/odysseus-brain/notes/voyage.md", content: "the letter" }],
      [
        "Edit",
        {
          file_path: "/srv/odysseus-brain/notes/voyage.md",
          old_string: "a",
          new_string: "the letter",
        },
      ],
      [
        "NotebookEdit",
        { notebook_path: "/srv/odysseus-brain/voyage.ipynb", new_source: "the letter" },
      ],
      ["Bash", { command: "cat > notes/voyage.md" }],
      ["mcp__brain__brain_add", { content: "the letter" }],
    ] as const) {
      const h = hook({ rule: async () => REFUSAL });
      const output = await h.call(tool, input);
      expect(decision(output), `CLAUDE_NOTE_RULE_DENIES ${tool}`).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: REFUSAL,
      });
      expect(h.asked, `CLAUDE_NOTE_RULE_ASKED ${tool}`).toEqual([
        { toolUseId: "toolu_raft", toolName: tool, input },
      ]);
      expect(h.locks, `CLAUDE_NOTE_RULE_BEFORE_LOCK ${tool}`).toEqual([]);
    }
  });

  test("a write the rule lets go on runs as given, and takes its lock", async () => {
    const h = hook({ rule: async () => null });
    const output = await h.call("Write", {
      file_path: "/srv/odysseus-brain/notes/voyage.md",
      content: "Ship provisioned.",
    });
    expect(decision(output).permissionDecision, "CLAUDE_NOTE_RULE_ALLOWS").toBeUndefined();
    expect(h.locks, "CLAUDE_NOTE_RULE_ALLOWED_TAKES_LOCK").toEqual(["toolu_raft"]);
  });

  test("the rule sees the input that will run: an approved edit of a confirmed command", async () => {
    // The owner narrows a confirmed removal to a listing on its card.
    const h = hook({
      rule: async () => null,
      confirmPatterns: [/^rm /],
      decide: async () => ({ behavior: "allow", updatedInput: { command: "ls notes" } }),
    });
    const output = await h.call("Bash", { command: "rm notes/voyage.md" });
    expect(decision(output), "CLAUDE_NOTE_RULE_EDIT_ADMITTED").not.toMatchObject({
      permissionDecision: "deny",
    });
    expect(
      h.asked.map((write) => write.input),
      "CLAUDE_NOTE_RULE_SEES_EDIT",
    ).toEqual([{ command: "ls notes" }]);
  });

  test("routed brain writes are left to the server's application route, and a host without the rule writes as before", async () => {
    const routed = hook({ rule: async () => REFUSAL, applyBrain: true });
    await routed.call("mcp__brain-ui__write_file", {
      path: "notes/voyage.md",
      content: "the letter",
      expectedBaseHash: null,
    });
    expect(routed.asked, "CLAUDE_NOTE_RULE_NOT_FOR_ROUTED").toEqual([]);
    const without = hook();
    const output = await without.call("Write", {
      file_path: "/srv/odysseus-brain/notes/voyage.md",
      content: "the letter",
    });
    expect(decision(output).permissionDecision, "CLAUDE_NO_RULE_WRITES_AS_BEFORE").toBeUndefined();
  });
});

/** The whole wiring, as the SDK registers it: hooks by matcher and the permission callback. */
function wired(options: {
  rule: (write: { toolUseId: string; toolName: string; input: unknown }) => Promise<string | null>;
  decide?: (
    request: PermissionRequest,
  ) => Promise<{ behavior: "allow"; updatedInput?: Record<string, unknown> }>;
  rewrite?: (command: string) => Promise<string>;
}) {
  const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
  const signal = new AbortController().signal;
  const wiring = createPermissionWiring({
    req: {
      prompt: "Save the voyage plan",
      signal,
      workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
      bridge: {
        emit: () => {},
        requestPermission: options.decide ?? (async () => ({ behavior: "allow" })),
        googleNoteRule: async (write: { toolUseId: string; toolName: string; input: unknown }) => {
          asked.push(write);
          return options.rule(write);
        },
      },
    } as never,
    allowedTools: ["Read", "Bash"],
    confirmPatterns: [],
    brainPath: "/srv/odysseus-brain",
    turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
    childEnv: {},
    log: () => {},
    observeFile: () => undefined,
    ...(options.rewrite ? { rewriteRtk: options.rewrite } : {}),
  });
  /** Every PreToolUse hook the runtime would run for `toolName`, in order. */
  const hooksFor = (toolName: string) =>
    wiring
      .hooks!.PreToolUse!.filter(
        (group) => group.matcher === undefined || new RegExp(group.matcher).test(toolName),
      )
      .flatMap((group) => group.hooks);
  return { wiring, asked, hooksFor, signal };
}

const LETTER =
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light.";

describe("the input that runs is the input checked (review F2)", () => {
  test("a permission answer that replaces a write's input is checked again before it is allowed", async () => {
    // The owner's generic card for a Write outside the allowlist answers with a different text than the hook saw.
    const w = wired({
      rule: async (write) =>
        (write.input as { content?: string }).content === LETTER ? REFUSAL : null,
      decide: async () => ({
        behavior: "allow",
        updatedInput: { file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER },
      }),
    });
    const output = await w.wiring.canUseTool!(
      "Write",
      { file_path: "/srv/odysseus-brain/notes/voyage.md", content: "Ship provisioned." },
      { toolUseID: "toolu_raft", signal: w.signal } as never,
    );
    expect(
      w.asked.map((write) => write.input),
      "CLAUDE_NOTE_RULE_RECHECKS_REPLACEMENT",
    ).toContainEqual({ file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER });
    expect(output, "CLAUDE_NOTE_RULE_REPLACEMENT_DENIED").toEqual({
      behavior: "deny",
      message: REFUSAL,
    });
  });

  test("the permission callback checks the input it is given, so a write another hook rewrote is checked as it will run", async () => {
    const w = wired({ rule: async () => null });
    const output = await w.wiring.canUseTool!(
      "Write",
      { file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER },
      { toolUseID: "toolu_raft", signal: w.signal } as never,
    );
    expect(output, "CLAUDE_NOTE_RULE_CALLBACK_ALLOWS").toMatchObject({ behavior: "allow" });
    expect(w.asked, "CLAUDE_NOTE_RULE_CALLBACK_ASKS").toEqual([
      {
        toolUseId: "toolu_raft",
        toolName: "Write",
        input: { file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER },
      },
    ]);
  });

  test("a rewrite hook's replacement of a shell command is checked again before it runs", async () => {
    const w = wired({
      rule: async (write) =>
        String((write.input as { command?: string }).command).startsWith("rtk ") ? REFUSAL : null,
      rewrite: async (command) => `rtk ${command}`,
    });
    const [rewriter] = w.wiring
      .hooks!.PreToolUse!.filter((group) => group.matcher === "^Bash$")
      .flatMap((group) => group.hooks);
    const output = await rewriter!(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "echo ready" },
        tool_use_id: "toolu_raft",
      } as never,
      "toolu_raft",
      { signal: w.signal },
    );
    expect(
      w.asked.map((write) => write.input),
      "CLAUDE_NOTE_RULE_RECHECKS_REWRITE",
    ).toContainEqual({ command: "rtk echo ready" });
    expect(decision(output), "CLAUDE_NOTE_RULE_REWRITE_DENIED").toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: REFUSAL,
    });
  });
});

describe("MultiEdit is registered (review C3)", () => {
  test("the mutating hook's matcher names MultiEdit, and the hook the runtime runs for it asks the rule", async () => {
    expect(new RegExp(MUTATING_TOOL_MATCHER).test("MultiEdit"), "CLAUDE_MULTIEDIT_IN_MATCHER").toBe(
      true,
    );
    const w = wired({ rule: async () => REFUSAL });
    const input = {
      file_path: "/srv/odysseus-brain/notes/voyage.md",
      edits: [{ old_string: "a", new_string: LETTER }],
    };
    const outputs = [];
    for (const hook of w.hooksFor("MultiEdit"))
      outputs.push(
        await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: "MultiEdit",
            tool_input: input,
            tool_use_id: "toolu_raft",
          } as never,
          "toolu_raft",
          { signal: w.signal },
        ),
      );
    expect(w.asked, "CLAUDE_NOTE_RULE_MULTIEDIT_REGISTERED").toContainEqual({
      toolUseId: "toolu_raft",
      toolName: "MultiEdit",
      input,
    });
    expect(outputs.map(decision), "CLAUDE_NOTE_RULE_MULTIEDIT_DENIED").toContainEqual(
      expect.objectContaining({ permissionDecision: "deny", permissionDecisionReason: REFUSAL }),
    );
  });
});

// #5612 item 12: a module's tool on the brain's MCP server meets the rule as a core write does.
describe("a module's brain MCP tool is checked (#5612)", () => {
  test("the hooks the runtime runs for a module tool ask the rule on its input, and a refusal denies it before the lock", async () => {
    const tool = "mcp__brain__household_log";
    expect(new RegExp(MUTATING_TOOL_MATCHER).test(tool), "CLAUDE_MODULE_TOOL_IN_MATCHER").toBe(
      true,
    );
    const w = wired({ rule: async () => REFUSAL });
    const input = { entry: { title: "Orders", body: LETTER } };
    const outputs = [];
    for (const hook of w.hooksFor(tool))
      outputs.push(
        await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: tool,
            tool_input: input,
            tool_use_id: "toolu_log",
          } as never,
          "toolu_log",
          { signal: w.signal },
        ),
      );
    expect(w.asked, "CLAUDE_NOTE_RULE_MODULE_TOOL_ASKED").toContainEqual({
      toolUseId: "toolu_log",
      toolName: tool,
      input,
    });
    expect(outputs.map(decision), "CLAUDE_NOTE_RULE_MODULE_TOOL_DENIED").toContainEqual(
      expect.objectContaining({ permissionDecision: "deny", permissionDecisionReason: REFUSAL }),
    );
  });
});

describe("a routed application names its tool call (review F6)", () => {
  test("the application tool hands the host the runtime's id for the call, so the note card can name it", async () => {
    const handlers: Record<
      string,
      (input: Record<string, unknown>, extra: unknown) => Promise<unknown>
    > = {};
    const applied: unknown[][] = [];
    registerBrainApplicationTools(
      {
        registerTool: (
          name: string,
          _config: unknown,
          handler: (input: Record<string, unknown>, extra: unknown) => Promise<unknown>,
        ) => {
          handlers[name] = handler;
        },
      } as never,
      {
        applyBrain: async (...args: unknown[]) => {
          applied.push(args);
          return { ok: true, message: "", changes: [] };
        },
      } as never,
    );
    await handlers.write_file!(
      { path: "notes/voyage.md", content: LETTER, expectedBaseHash: null },
      { _meta: { [TOOL_USE_ID_META_KEY]: "toolu_capture" } },
    );
    expect(applied, "CLAUDE_APPLICATION_NAMES_ITS_CALL").toEqual([
      [
        { path: "notes/voyage.md", content: LETTER, expectedBaseHash: null, operation: "write" },
        "toolu_capture",
      ],
    ]);
  });
});
