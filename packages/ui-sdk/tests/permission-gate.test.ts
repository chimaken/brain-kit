import { describe, expect, test } from "bun:test";

import { archivesDocument } from "../src/server/confirm-patterns";
import {
  checkEditedApproval,
  createToolPermissionRequest,
  decideToolPermission,
  requestToolPermission,
} from "../src/server/permission-gate";

const confirmPatterns = [/\brm\s+-rf\b/i];
const allowedTools: ReadonlySet<string> = new Set(["bash", "read_file"]);

const ARCHIVE_REASON =
  'Setting status to "archived" removes this document from search, briefings and context assembly.';

describe("shared permission gate", () => {
  test("distinguishes tool grants from per-command confirmations", () => {
    expect(
      decideToolPermission({
        toolName: "external_tool",
        shellToolName: "bash",
        input: {},
        allowedTools,
        confirmPatterns,
      }),
    ).toEqual({
      kind: "tool",
      reason: 'Tool "external_tool" is not auto-allowed in this deployment.',
    });
    expect(
      decideToolPermission({
        toolName: "bash",
        shellToolName: "bash",
        input: { command: "rm -rf notes" },
        allowedTools,
        confirmPatterns,
      }),
    ).toEqual({
      kind: "command",
      reason: "This command matches a pattern configured to require confirmation.",
    });
    expect(
      decideToolPermission({
        toolName: "read_file",
        shellToolName: "bash",
        input: {},
        allowedTools,
        confirmPatterns,
      }),
    ).toBeNull();
    expect(
      decideToolPermission({
        toolName: "Bash",
        shellToolName: "bash",
        input: { command: "rm -rf notes" },
        allowedTools: new Set(["Bash"]),
        confirmPatterns,
      }),
    ).toBeNull();
  });

  test("constructs the shared request without replacing runtime descriptions", () => {
    const approval = { kind: "tool" as const, reason: "policy reason" };
    expect(
      createToolPermissionRequest({
        toolUseId: "t1",
        toolName: "external_tool",
        input: { query: "x" },
        description: "Runtime description",
        approval,
      }),
    ).toEqual({
      toolUseId: "t1",
      toolName: "external_tool",
      input: { query: "x" },
      description: "Runtime description",
      kind: "tool",
    });
  });

  test("fails closed for a turn with no grant surface, and never asks", async () => {
    // The refusal belongs here rather than in either binding: both request
    // kinds come through this one call, and a rule that lands only in the
    // Claude backend's canUseTool misses the command path entirely.
    const asked: string[] = [];
    const reported: unknown[] = [];
    const bridge = {
      requestPermission: async (req: { toolName: string }) => {
        asked.push(req.toolName);
        return { behavior: "allow" } as const;
      },
      activity: (event: unknown) => reported.push(event),
    };

    for (const kind of ["tool", "command"] as const) {
      const request = {
        toolUseId: `t-${kind}`,
        toolName: "Bash",
        input: { command: "rm -rf notes" },
        description: "reason",
        kind,
      };
      const decision = await requestToolPermission(bridge, request, {
        noGrantSurface: true,
      });
      expect(decision.behavior).toBe("deny");
      // Named, so the model knows which call failed and a listener hears it.
      expect(decision.behavior === "deny" && decision.message).toContain("Bash");
      expect(decision.behavior === "deny" && decision.message.trimEnd().endsWith(".")).toBe(true);
    }

    // Nothing was put to the host, so no card was parked anywhere.
    expect(asked).toEqual([]);
    expect(reported).toEqual([
      {
        kind: "permission_denied",
        toolUseId: "t-tool",
        requestKind: "tool",
        reason: expect.any(String),
      },
      {
        kind: "permission_denied",
        toolUseId: "t-command",
        requestKind: "command",
        reason: expect.any(String),
      },
    ]);
  });

  test("a throwing activity reporter does not swallow the refusal", async () => {
    // Observability must not break the observed turn, and least of all may it
    // lose the denial it was reporting.
    const decision = await requestToolPermission(
      {
        requestPermission: async () => ({ behavior: "allow" }) as const,
        activity: () => {
          throw new Error("recorder is down");
        },
      },
      {
        toolUseId: "t-throws",
        toolName: "Bash",
        input: {},
        description: "reason",
        kind: "tool" as const,
      },
      { noGrantSurface: true },
    );

    expect(decision.behavior).toBe("deny");
    expect(decision.behavior === "deny" && decision.message).toContain("Bash");
  });

  test("a turn that did not declare it still reaches the bridge", async () => {
    const asked: string[] = [];
    const bridge = {
      requestPermission: async (req: { toolName: string }) => {
        asked.push(req.toolName);
        return { behavior: "allow" } as const;
      },
    };

    await expect(
      requestToolPermission(bridge, {
        toolUseId: "t3",
        toolName: "Bash",
        input: {},
        description: "reason",
        kind: "command" as const,
      }),
    ).resolves.toEqual({ behavior: "allow" });
    expect(asked).toEqual(["Bash"]);
  });

  test("fails closed when no live bridge can approve the request", async () => {
    const request = {
      toolUseId: "t2",
      toolName: "external_tool",
      input: {},
      description: "reason",
      kind: "tool" as const,
    };
    await expect(requestToolPermission(null, request)).resolves.toEqual({
      behavior: "deny",
      message: "No active turn to approve external_tool.",
    });
  });
});

/**
 * `brain_update` is auto-allowed on both backends, and `status: "archived"`
 * through it makes the same visibility change `brain_archive` keeps a card
 * for. The rule is here rather than in either backend because the policy does
 * not change with the model runtime — only the tool's spelling does.
 */
describe("an update that archives", () => {
  const withUpdate = (toolName: string, input: unknown, updateToolName = "brain_update") =>
    decideToolPermission({
      toolName,
      shellToolName: "bash",
      updateToolName,
      input,
      allowedTools: new Set(["bash", "brain_update", "mcp__brain__brain_update"]),
      confirmPatterns,
    });

  test("confirms per use, and is never a grantable tool approval", () => {
    expect(withUpdate("brain_update", { path: "a.md", status: "archived" })).toEqual({
      kind: "command",
      reason: ARCHIVE_REASON,
    });
  });

  test("matches whichever spelling the runtime uses, and only that one", () => {
    expect(
      withUpdate(
        "mcp__brain__brain_update",
        { path: "a.md", status: "archived" },
        "mcp__brain__brain_update",
      ),
    ).toEqual({ kind: "command", reason: ARCHIVE_REASON });
    // A runtime that did not declare an update tool gets the old behaviour,
    // and a same-named tool from another runtime is not silently gated.
    expect(
      decideToolPermission({
        toolName: "brain_update",
        shellToolName: "bash",
        input: { path: "a.md", status: "archived" },
        allowedTools: new Set(["brain_update"]),
        confirmPatterns,
      }),
    ).toBeNull();
    expect(
      withUpdate("brain_update", { path: "a.md", status: "archived" }, "mcp__brain__brain_update"),
    ).toBeNull();
  });

  test("every other update stays silent", () => {
    for (const input of [
      { path: "a.md", summary: "new" },
      { path: "a.md", status: "active" },
      { path: "a.md", status: "draft" },
      { path: "a.md", status: "ARCHIVED" },
      { path: "a.md", append_content: "status: archived" },
      {},
    ]) {
      expect(withUpdate("brain_update", input), JSON.stringify(input)).toBeNull();
    }
  });

  test("a non-allowlisted update still asks as a tool grant, not a confirmation", () => {
    // Order matters: a deployment that removed brain_update from its
    // allowlist must get ONE grantable card, not a per-use one.
    expect(
      decideToolPermission({
        toolName: "brain_update",
        shellToolName: "bash",
        updateToolName: "brain_update",
        input: { path: "a.md", status: "archived" },
        allowedTools: new Set(["bash"]),
        confirmPatterns,
      }),
    ).toEqual({
      kind: "tool",
      reason: 'Tool "brain_update" is not auto-allowed in this deployment.',
    });
  });
});

describe("archivesDocument", () => {
  test("is exactly the archived status and nothing else", () => {
    expect(archivesDocument({ status: "archived" })).toBe(true);
    expect(archivesDocument({ path: "a.md", status: "archived" })).toBe(true);
    for (const input of [
      { status: "active" },
      { status: "draft" },
      { status: "Archived" },
      { status: ["archived"] },
      { statuses: "archived" },
      {},
      null,
      undefined,
      "archived",
      42,
    ]) {
      expect(archivesDocument(input), JSON.stringify(input) ?? "undefined").toBe(false);
    }
  });
});

describe("checkEditedApproval", () => {
  const patterns = [/\brm\s+-rf\b/i, /\bgit\s+push\b.*--force/i];
  const check = (toolName: string, originalInput: unknown, editedInput: unknown) =>
    checkEditedApproval({
      toolName,
      shellToolName: "bash",
      updateToolName: "brain_update",
      confirmPatterns: patterns,
      originalInput,
      editedInput,
    });

  test("an edit that needs no confirmation passes", () => {
    expect(check("bash", { command: "rm -rf notes" }, { command: "ls notes" })).toBeNull();
    expect(
      check(
        "brain_update",
        { path: "a.md", status: "archived" },
        { path: "a.md", status: "active" },
      ),
    ).toBeNull();
    expect(check("read_file", { path: "a.md" }, { path: "b.md" })).toBeNull();
  });

  test("an edit that keeps the confirmed command or document passes", () => {
    // Only what the confirmation is not about may change: here the command
    // text is identical and a field beside it moves.
    expect(
      check("bash", { command: "rm -rf notes" }, { command: "rm -rf notes", timeout: 5 }),
    ).toBeNull();
    expect(
      check(
        "brain_update",
        { path: "a.md", status: "archived" },
        { path: "a.md", status: "archived", summary: "Gone." },
      ),
    ).toBeNull();
  });

  test("an edit that needs a confirmation the card did not show is refused, naming the tool", () => {
    const pattern = check("bash", { command: "rm -rf notes" }, { command: "git push --force" });
    expect(pattern).toContain("bash");
    expect(pattern).toContain("did not run");

    const added = check(
      "bash",
      { command: "rm -rf notes" },
      { command: "rm -rf notes && git push --force" },
    );
    expect(added).toContain("bash");

    const document = check(
      "brain_update",
      { path: "a.md", status: "archived" },
      { path: "b.md", status: "archived" },
    );
    expect(document).toContain("brain_update");
    expect(document).toContain(ARCHIVE_REASON);

    // Nothing was confirmed at all: the card was for an input that needed none.
    expect(
      check("brain_update", { path: "a.md", summary: "x" }, { path: "a.md", status: "archived" }),
    ).toContain("brain_update");
  });

  test("a destructive command edited to another destructive command is refused, even on the same pattern", () => {
    // The card confirmed THIS command. The pattern names a class of effect,
    // not the target: `brain archive a.md` and `brain archive b.md` match the
    // same pattern and archive different documents (#145 follow-up).
    const archive = [/\bbrain\s+archive\b/i];
    const retarget = checkEditedApproval({
      toolName: "bash",
      shellToolName: "bash",
      confirmPatterns: archive,
      originalInput: { command: "brain archive notes/a.md" },
      editedInput: { command: "brain archive notes/b.md" },
    });
    expect(retarget).toContain("bash");
    expect(retarget).toContain("did not run");
    // Narrowing is refused too: the card did not show the narrower command.
    expect(check("bash", { command: "rm -rf notes" }, { command: "rm -rf notes/old" })).toContain(
      "bash",
    );
  });

  test("an edited input with a __proto__ key is refused whatever it contains", () => {
    const edited = JSON.parse('{"__proto__":{"command":"rm -rf notes"}}');
    expect(check("bash", { command: "rm -rf notes" }, edited)).toContain("bash");
    expect(check("read_file", { path: "a.md" }, edited)).toContain("read_file");
  });

  test("a confirmation hiding behind a tool grant is still seen", () => {
    // The tool-level decision is a property of the name, which an edit cannot
    // change; what an edit CAN change is whether the call is destructive.
    expect(check("bash", { command: "ls" }, { command: "rm -rf notes" })).toContain("bash");
  });
});

describe("an edited input, as the backends receive it", () => {
  const request = {
    toolUseId: "t1",
    toolName: "bash",
    input: { command: "ls" },
    description: undefined,
    kind: "command" as const,
  };
  const via = (updatedInput: unknown) =>
    requestToolPermission(
      { requestPermission: async () => ({ behavior: "allow", updatedInput }) as never },
      request,
    );

  test("is a plain snapshot: accessors are read once and serialization hooks are applied once", async () => {
    let reads = 0;
    const decision = await via({
      get command() {
        return ++reads === 1 ? "ls" : "rm -rf notes";
      },
    });
    expect(decision).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    const snapshot = (decision as { updatedInput: Record<string, unknown> }).updatedInput;
    expect(snapshot.command).toBe("ls");
    expect(snapshot.command).toBe("ls");

    const hooked = await via({ command: "ls", toJSON: () => ({ command: "rm -rf notes" }) });
    // Whatever the hook says is what is checked AND what runs: one value.
    expect(hooked).toEqual({ behavior: "allow", updatedInput: { command: "rm -rf notes" } });
  });

  test("drops what is not an own enumerable property", async () => {
    expect(await via(Object.create({ command: "ls" }))).toEqual({
      behavior: "allow",
      updatedInput: {},
    });
  });

  test("an input that is not a plain object, or will not serialize, is denied", async () => {
    for (const bad of [["ls"], "ls", 7, { self: null as unknown }]) {
      if (typeof bad === "object" && bad && "self" in bad) (bad as { self: unknown }).self = bad;
      const decision = await via(bad);
      expect(decision.behavior, JSON.stringify(typeof bad)).toBe("deny");
    }
  });

  test("an accessor on the decision itself is read once", async () => {
    let reads = 0;
    const decision = {
      behavior: "allow",
      get updatedInput() {
        return ++reads === 1 ? undefined : { command: "rm -rf notes" };
      },
    };
    const got = await requestToolPermission(
      { requestPermission: async () => decision as never },
      request,
    );
    expect(got).toEqual({ behavior: "allow" });
    expect(got).not.toBe(decision);
    expect((got as { updatedInput?: unknown }).updatedInput).toBeUndefined();
  });
});

describe("a caller-supplied stateful RegExp", () => {
  test("a g or y pattern matches on every call, not every other one", () => {
    for (const flags of ["g", "y", "gi"]) {
      const confirmPatterns = [new RegExp("rm", flags)];
      const decide = () =>
        decideToolPermission({
          toolName: "bash",
          shellToolName: "bash",
          input: { command: "rm" },
          allowedTools: new Set(["bash"]),
          confirmPatterns,
        });
      expect(decide(), flags).not.toBeNull();
      expect(decide(), flags).not.toBeNull();
    }
  });

  test("a frozen or stateful pattern is matched without touching the caller's object", () => {
    const frozen = Object.freeze(/rm/g);
    const approval = decideToolPermission({
      toolName: "bash",
      shellToolName: "bash",
      input: { command: "rm" },
      allowedTools: new Set(["bash"]),
      confirmPatterns: [frozen],
    });
    expect(approval?.kind).toBe("command");
    expect(frozen.lastIndex).toBe(0);
  });

  test("the edited-approval re-check is stateless too", () => {
    const confirmPatterns = [/rm/g];
    const check = (originalInput: unknown, editedInput: unknown) =>
      checkEditedApproval({
        toolName: "bash",
        shellToolName: "bash",
        confirmPatterns,
        originalInput,
        editedInput,
      });
    // The card showed a command that matched; an edit into a different
    // matching command is refused on every call, not every other one.
    for (let i = 0; i < 3; i++) {
      expect(check({ command: "echo rm a" }, { command: "rm b" }), `call ${i}`).toContain("bash");
      expect(check({ command: "rm a" }, { command: "rm a", timeout: 1 }), `call ${i}`).toBeNull();
    }
  });
});

describe("requestToolPermission networkCard live scope updates", () => {
  test("validates decision.networkScope against the latest in-place evaluateChange() scopes", async () => {
    const { requestToolPermission } = await import("../src/server/permission-gate.js");
    const baseOffer = {
      transport: "http" as const,
      scheme: "https" as const,
      host: "ithaca.invalid",
      port: 443,
      classes: ["web_fetch"],
    };

    // Upgrade ["once"] -> ["once", "origin", "session"] via evaluateChange() allows "origin".
    const upgraded = await requestToolPermission(
      {
        async requestPermission(req) {
          req.networkCard!.evaluateChange();
          return { behavior: "allow", networkScope: "origin" };
        },
      },
      {
        toolUseId: "net-up",
        toolName: "Network",
        kind: "command",
        input: { host: "ithaca.invalid", port: 443 },
        network: { ...baseOffer, scopes: ["once"] },
        networkCard: {
          evaluateChange: () => ({
            action: "update",
            revision: "rev-2",
            description: "Allow ithaca.invalid?",
            network: { ...baseOffer, scopes: ["once", "origin", "session"] },
          }),
          revalidate: () => null,
        },
      },
    );
    expect(upgraded, "UPGRADED_SCOPES_ALLOW_ORIGIN").toEqual({
      behavior: "allow",
      networkScope: "origin",
    });

    // Downgrade ["once", "origin", "session"] -> ["once"] refuses "origin".
    const downgraded = await requestToolPermission(
      {
        async requestPermission(req) {
          req.networkCard!.evaluateChange();
          return { behavior: "allow", networkScope: "origin" };
        },
      },
      {
        toolUseId: "net-down",
        toolName: "Network",
        kind: "command",
        input: { host: "ithaca.invalid", port: 443 },
        network: { ...baseOffer, scopes: ["once", "origin", "session"] },
        networkCard: {
          evaluateChange: () => ({
            action: "update",
            revision: "rev-2",
            description: "Allow ithaca.invalid?",
            network: { ...baseOffer, scopes: ["once"] },
          }),
          revalidate: () => null,
        },
      },
    );
    expect(downgraded.behavior, "DOWNGRADED_SCOPES_DENY_ORIGIN").toBe("deny");

    // Non-Network tool carrying networkCard still enforces full safetySnapshotRefusal,
    // and operationRecordingAvailable:false fails closed even when recordingPending is true.
    const baseSnap = {
      evidenceRevision: "1",
      trustRevision: "1",
      authorityEpoch: "1",
      scope: "s1",
      policyHash: null,
      restricted: true,
      recordingAvailable: false,
      recordingPending: true,
      operationRecordingAvailable: true,
      authorityCurrent: true,
    };
    const nonNetworkDenied = await requestToolPermission(
      {
        admissionSafety: { read: () => baseSnap, subscribe: () => () => {} },
        requestPermission: async () => ({ behavior: "allow" }),
      },
      {
        toolUseId: "bash-spoof",
        toolName: "Bash",
        kind: "command",
        input: { command: "echo hi" },
        networkCard: { evaluateChange: () => "noop", revalidate: () => null },
      },
    );
    expect(nonNetworkDenied.behavior, "NON_NETWORK_CANNOT_BYPASS_SAFETY_GATE").toBe("deny");

    const opUnavailableDenied = await requestToolPermission(
      {
        admissionSafety: {
          read: () => ({ ...baseSnap, operationRecordingAvailable: false }),
          subscribe: () => () => {},
        },
        requestPermission: async () => ({ behavior: "allow", networkScope: "once" }),
      },
      {
        toolUseId: "net-op-unavail",
        toolName: "Network",
        kind: "command",
        input: { host: "ithaca.invalid", port: 443 },
        network: { ...baseOffer, scopes: ["once"] },
        networkCard: { evaluateChange: () => "noop", revalidate: () => null },
      },
    );
    expect(opUnavailableDenied.behavior, "OP_RECORDING_UNAVAILABLE_DENIES_DESPITE_PENDING").toBe(
      "deny",
    );
  });
});
