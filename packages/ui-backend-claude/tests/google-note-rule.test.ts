/**
 * The Google note rule in the Claude backend's gate (#5126): every native
 * writer and the shell ask the host's `googleNoteRule` on the input that will
 * run, before the write lock, whatever admitted them; a refusal is the deny
 * the model is told, and no lock is taken. Routed brain writes meet the rule
 * on the server's application route instead, so the gate leaves them alone.
 */
import { describe, expect, test } from "bun:test";
import type { PermissionRequest } from "@schlessera/brain-ui-sdk/server";

import { createNativeFileGuards, createPermissionContext, mutatingHookFor, type PermissionWiringOptions } from "../src/permission-hooks.js";

const REFUSAL = "This write repeats 64 words of a mail from this chat word for word. Nothing was written.";

function hook(options: { rule?: (write: { toolUseId: string; toolName: string; input: unknown }) => Promise<string | null>; applyBrain?: boolean;
  confirmPatterns?: RegExp[]; decide?: (request: PermissionRequest) => Promise<{ behavior: "allow"; updatedInput?: Record<string, unknown> }> } = {}) {
  const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
  const locks: string[] = [];
  const wiring: PermissionWiringOptions = {
    req: {
      prompt: "Save the voyage plan", signal: new AbortController().signal,
      // A governed typed turn, where the native writers write the brain directly.
      workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
      bridge: { emit: () => {}, requestPermission: options.decide ?? (async () => ({ behavior: "allow" })),
        ...(options.applyBrain ? { applyBrain: async () => ({ ok: true, message: "", changes: [] }) } : {}),
        ...(options.rule ? { googleNoteRule: async (write: { toolUseId: string; toolName: string; input: unknown }) => { asked.push(write); return options.rule!(write); } } : {}) },
    } as never,
    allowedTools: ["Read", "Write", "Edit", "NotebookEdit", "Bash"],
    confirmPatterns: options.confirmPatterns ?? [],
    brainPath: "/srv/odysseus-brain",
    turnLock: { acquireForTool: async (id: string) => { locks.push(id); return { ok: true }; }, releaseForTool() {} } as never,
    childEnv: {},
    log: () => {},
    observeFile: () => undefined,
  };
  const { nativeRefusal } = createNativeFileGuards(wiring);
  const run = mutatingHookFor(createPermissionContext(wiring, nativeRefusal));
  const call = (tool_name: string, tool_input: Record<string, unknown>) =>
    run({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "toolu_raft" } as never, undefined, { signal: new AbortController().signal });
  return { call, asked, locks };
}

const decision = (output: Awaited<ReturnType<ReturnType<typeof hook>["call"]>>) =>
  "hookSpecificOutput" in output ? (output.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string }) : {};

describe("the Claude gate asks the host's note rule", () => {
  test("a refused native write or shell command is denied with the host's words, before the write lock", async () => {
    for (const [tool, input] of [["Write", { file_path: "/srv/odysseus-brain/notes/voyage.md", content: "the letter" }],
      ["Edit", { file_path: "/srv/odysseus-brain/notes/voyage.md", old_string: "a", new_string: "the letter" }],
      ["NotebookEdit", { notebook_path: "/srv/odysseus-brain/voyage.ipynb", new_source: "the letter" }],
      ["Bash", { command: "cat > notes/voyage.md" }],
      ["mcp__brain__brain_add", { content: "the letter" }]] as const) {
      const h = hook({ rule: async () => REFUSAL });
      const output = await h.call(tool, input);
      expect(decision(output), `CLAUDE_NOTE_RULE_DENIES ${tool}`).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: REFUSAL });
      expect(h.asked, `CLAUDE_NOTE_RULE_ASKED ${tool}`).toEqual([{ toolUseId: "toolu_raft", toolName: tool, input }]);
      expect(h.locks, `CLAUDE_NOTE_RULE_BEFORE_LOCK ${tool}`).toEqual([]);
    }
  });

  test("a write the rule lets go on runs as given, and takes its lock", async () => {
    const h = hook({ rule: async () => null });
    const output = await h.call("Write", { file_path: "/srv/odysseus-brain/notes/voyage.md", content: "Ship provisioned." });
    expect(decision(output).permissionDecision, "CLAUDE_NOTE_RULE_ALLOWS").toBeUndefined();
    expect(h.locks, "CLAUDE_NOTE_RULE_ALLOWED_TAKES_LOCK").toEqual(["toolu_raft"]);
  });

  test("the rule sees the input that will run: an approved edit of a confirmed command", async () => {
    // The owner narrows a confirmed removal to a listing on its card.
    const h = hook({ rule: async () => null, confirmPatterns: [/^rm /], decide: async () => ({ behavior: "allow", updatedInput: { command: "ls notes" } }) });
    const output = await h.call("Bash", { command: "rm notes/voyage.md" });
    expect(decision(output), "CLAUDE_NOTE_RULE_EDIT_ADMITTED").not.toMatchObject({ permissionDecision: "deny" });
    expect(h.asked.map(write => write.input), "CLAUDE_NOTE_RULE_SEES_EDIT").toEqual([{ command: "ls notes" }]);
  });

  test("routed brain writes are left to the server's application route, and a host without the rule writes as before", async () => {
    const routed = hook({ rule: async () => REFUSAL, applyBrain: true });
    await routed.call("mcp__brain-ui__write_file", { path: "notes/voyage.md", content: "the letter", expectedBaseHash: null });
    expect(routed.asked, "CLAUDE_NOTE_RULE_NOT_FOR_ROUTED").toEqual([]);
    const without = hook();
    const output = await without.call("Write", { file_path: "/srv/odysseus-brain/notes/voyage.md", content: "the letter" });
    expect(decision(output).permissionDecision, "CLAUDE_NO_RULE_WRITES_AS_BEFORE").toBeUndefined();
  });
});
