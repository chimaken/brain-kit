/**
 * The Google note rule in the pi backend's gate (#5126): a direct write and
 * the shell ask the host's `googleNoteRule` on the input that will run, in the
 * host admission the governed worker's RPC and the in-process binding share;
 * a refusal is the deny the model is told. Routed brain writes meet the rule
 * on the server's application route instead, so the in-process gate leaves
 * them to it. The input that runs is the input checked (review F2): an
 * approval that edits the call is checked as edited.
 */
import { describe, expect, test } from "bun:test";
import { createPermissionGate, decidePiToolPermission } from "../src/permission-gate.js";
import { createTurnContext } from "../src/turn-context.js";
import { DEFAULT_PI_ALLOWED_TOOLS } from "../src/tools.js";

const REFUSAL =
  "This write repeats 64 words of a mail from this chat word for word. Nothing was written.";

function turnWith(
  rule?: (write: { toolUseId: string; toolName: string; input: unknown }) => Promise<string | null>,
  extras: Record<string, unknown> = {},
) {
  const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
  const turn = createTurnContext();
  turn.bridge = {
    emit() {},
    requestPermission: async () => ({ behavior: "allow" }),
    ...extras,
    ...(rule
      ? {
          googleNoteRule: async (write: {
            toolUseId: string;
            toolName: string;
            input: unknown;
          }) => {
            asked.push(write);
            return rule(write);
          },
        }
      : {}),
  } as never;
  return { turn, asked };
}
const options = (turn: ReturnType<typeof createTurnContext>) => ({
  turn,
  allowedTools: new Set(DEFAULT_PI_ALLOWED_TOOLS),
  confirmPatterns: [],
});

describe("the pi gate asks the host's note rule", () => {
  test("a refused direct write or shell command is denied with the host's words", async () => {
    for (const [tool, input] of [
      ["write_file", { path: "notes/voyage.md", content: "the letter" }],
      ["edit_file", { path: "notes/voyage.md", old_string: "a", new_string: "the letter" }],
      ["bash", { command: "cat > notes/voyage.md" }],
    ] as const) {
      const { turn, asked } = turnWith(async () => REFUSAL);
      expect(
        await decidePiToolPermission(options(turn), tool, { ...input }, "toolu_raft"),
        `PI_NOTE_RULE_DENIES ${tool}`,
      ).toEqual({ behavior: "deny", message: REFUSAL });
      expect(asked, `PI_NOTE_RULE_ASKED ${tool}`).toEqual([
        { toolUseId: "toolu_raft", toolName: tool, input },
      ]);
    }
  });

  test("a write the rule lets go on is allowed as given, and a host without the rule writes as before", async () => {
    const { turn, asked } = turnWith(async () => null);
    expect(
      await decidePiToolPermission(
        options(turn),
        "write_file",
        { path: "notes/voyage.md", content: "Ship provisioned." },
        "toolu_raft",
      ),
      "PI_NOTE_RULE_ALLOWS",
    ).toEqual({ behavior: "allow" });
    expect(asked, "PI_NOTE_RULE_ASKED_ONCE").toHaveLength(1);
    const without = turnWith();
    expect(
      await decidePiToolPermission(
        options(without.turn),
        "write_file",
        { path: "notes/voyage.md", content: "the letter" },
        "toolu_raft",
      ),
      "PI_NO_RULE_WRITES_AS_BEFORE",
    ).toEqual({ behavior: "allow" });
  });

  test("an approval that edits the call: the rule sees the edited input, which is the input that runs", async () => {
    const { turn, asked } = turnWith(
      async (write) =>
        String((write.input as { command?: string }).command).includes("letter") ? REFUSAL : null,
      {
        requestPermission: async () => ({
          behavior: "allow",
          updatedInput: { command: "ls notes/the-letter.md" },
        }),
      },
    );
    const decision = await decidePiToolPermission(
      { ...options(turn), confirmPatterns: [/^rm /] },
      "bash",
      { command: "rm notes/voyage.md" },
      "toolu_raft",
    );
    expect(
      asked.map((write) => write.input),
      "PI_NOTE_RULE_SEES_EDIT",
    ).toEqual([{ command: "ls notes/the-letter.md" }]);
    expect(decision, "PI_NOTE_RULE_EDIT_DENIED").toEqual({ behavior: "deny", message: REFUSAL });
  });

  test("the in-process gate leaves a routed brain write to the server's application route", async () => {
    const { turn, asked } = turnWith(async () => REFUSAL, {
      applyBrain: async () => ({ ok: true, message: "", changes: [] }),
    });
    let handler: ((event: unknown) => Promise<unknown>) | undefined;
    (createPermissionGate(options(turn)) as unknown as { factory(pi: unknown): void }).factory({
      on: (_event: string, listener: (event: unknown) => Promise<unknown>) => {
        handler = listener;
      },
    } as never);
    const answer = await handler!({
      type: "tool_call",
      toolCallId: "toolu_raft",
      toolName: "write_file",
      input: { path: "notes/voyage.md", content: "the letter" },
    });
    expect(answer, "PI_NOTE_RULE_ROUTED_NOT_BLOCKED").toBeUndefined();
    expect(asked, "PI_NOTE_RULE_NOT_FOR_ROUTED").toEqual([]);
  });
});
