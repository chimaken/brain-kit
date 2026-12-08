import { expect, test } from "bun:test";
import { canonicalBrainEntry } from "../../packages/ui-backend-claude/src/brain-bridge-inventory-entry";
import {
  CLAUDE_HOST_KEY,
  claudeIthacaCells,
  claudeMcpConfig,
  startClaudeNativeInference,
  type ClaudeCapturedExchange,
} from "../native-proof/claude-inference";
import { verifyClaudeProviderHistory } from "../native-proof/claude-provider-history";

function parseSseToolUse(
  text: string,
): { id: string; name: string; input: Record<string, unknown> } | null {
  let id = "",
    name = "",
    partial = "";
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const frame = JSON.parse(line.slice(6));
    if (frame.type === "content_block_start" && frame.content_block?.type === "tool_use") {
      id = frame.content_block.id;
      name = frame.content_block.name;
    } else if (frame.type === "content_block_delta" && frame.delta?.type === "input_json_delta") {
      partial += frame.delta.partial_json;
    }
  }
  return name ? { id, name, input: JSON.parse(partial || "{}") } : null;
}

test("claudeMcpConfig toggles canonical bridge vs non-canonical legacy stdio (#4420)", () => {
  const bridge = JSON.parse(claudeMcpConfig("bridge"));
  const stdio = JSON.parse(claudeMcpConfig("stdio"));
  expect(canonicalBrainEntry(bridge.mcpServers.brain), "BRIDGE_CONFIG_IS_CANONICAL").toBe(true);
  expect(canonicalBrainEntry(stdio.mcpServers.brain), "STDIO_CONFIG_TRIGGERS_LEGACY_FALLBACK").toBe(
    false,
  );
  expect(stdio.mcpServers.brain.command).toBe("bun");
  expect(stdio.mcpServers.brain.args).toEqual(["node_modules/.bin/brain", "mcp"]);
});

test("startClaudeNativeInference enforces host key, preserves offline fetch guard, and validates bridge + stdio provider history (#4420)", async () => {
  const events: { kind: string; [key: string]: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  const delegatedUrls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    delegatedUrls.push(url);
    if (!url.startsWith("http://127.0.0.1:")) {
      return Promise.reject(new Error("OFFLINE_GUARD_REFUSED_NON_LOOPBACK"));
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  const inference = startClaudeNativeInference({
    event: (kind, data) => {
      events.push({ kind, ...data });
    },
    authorityCommand: "echo authority",
    egressCommand: (n) => `echo egress-${n}`,
    timeline: { cells: claudeIthacaCells("/brain-fixture/brain") },
  });
  try {
    // 1. Offline network guard stays in force for every host other than POST api.anthropic.com Messages routes.
    await expect(
      fetch("https://example.com/v1/messages", { method: "POST" }),
      "NON_ANTHROPIC_HOST_STAYS_BLOCKED_BY_OFFLINE_GUARD",
    ).rejects.toThrow("OFFLINE_GUARD_REFUSED_NON_LOOPBACK");
    expect(delegatedUrls[0]).toBe("https://example.com/v1/messages");
    await expect(
      fetch("https://api.anthropic.com/v1/messages", { method: "GET" }),
      "NON_POST_ANTHROPIC_DELEGATES_TO_OFFLINE_GUARD",
    ).rejects.toThrow();
    expect(delegatedUrls[1]).toBe("https://api.anthropic.com/v1/messages");

    // 2. Missing or wrong x-api-key is rejected with 401 and recorded.
    const unauth = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "wrong-placeholder" },
      body: JSON.stringify({ model: inference.model, messages: [] }),
    });
    expect(unauth.status, "WRONG_KEY_REJECTED").toBe(401);
    expect(events.some((e) => e.kind === "claude_inference_unauthenticated")).toBe(true);

    // 3. count_tokens succeeds on first-party loopback redirect with the host key.
    const counted = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": CLAUDE_HOST_KEY },
      body: JSON.stringify({ model: inference.model, messages: [] }),
    });
    expect(counted.status).toBe(200);
    expect(await counted.json()).toEqual({ input_tokens: 1 });

    // 4. Bridge turn: Bash -> ToolSearch (deferred brain_graph discovery) -> inline mcp__brain__brain_read -> end_turn.
    const baseTools = [
      { name: "Read", input_schema: { type: "object" } },
      { name: "Bash", input_schema: { type: "object" } },
      { name: "ToolSearch", input_schema: { type: "object" } },
      { name: "mcp__brain__brain_read", input_schema: { type: "object" } },
    ];
    const discoveredBrainGraph = {
      name: "mcp__brain__brain_graph",
      defer_loading: true,
      input_schema: { type: "object" },
    };
    const systemPrompt = [{ type: "text", text: "Odysseus governed session." }];
    const messages: { role: string; content: unknown }[] = [
      { role: "user", content: "Odysseus requests the first voyage record on 2026-07-12." },
    ];
    const postMessages = async (tools: object[]) => {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": CLAUDE_HOST_KEY },
        body: JSON.stringify({ model: inference.model, system: systemPrompt, tools, messages }),
      });
      expect(res.status).toBe(200);
      return res.text();
    };

    const r0 = parseSseToolUse(await postMessages(baseTools));
    expect(r0?.name).toBe("Bash");
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", ...r0! }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: r0!.id, content: "worker-pass" }],
      },
    );

    const r1 = parseSseToolUse(await postMessages(baseTools));
    expect(r1?.name).toBe("ToolSearch");
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", ...r1! }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: r1!.id,
            content: [{ type: "tool_reference", tool_name: "mcp__brain__brain_graph" }],
          },
        ],
      },
    );

    const toolsAfterDiscovery = [...baseTools, discoveredBrainGraph];
    const r2 = parseSseToolUse(await postMessages(toolsAfterDiscovery));
    expect(r2?.name).toBe("mcp__brain__brain_read");
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", ...r2! }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: r2!.id,
            content: "# Odysseus voyage 0\nOdysseus charts Ithaca 0.",
          },
        ],
      },
    );

    const r3 = parseSseToolUse(await postMessages(toolsAfterDiscovery));
    expect(r3).toBeNull();

    const captured = inference.capture();
    const summary = verifyClaudeProviderHistory(captured.exchanges, captured.auxiliaryExchanges);
    expect(summary).toEqual({
      conversations: 1,
      mainExchanges: 4,
      auxiliaryExchanges: 0,
      pairsChecked: 3,
      deferredDiscoveries: ["mcp__brain__brain_graph"],
      toolSearchObserved: true,
      brainReadObserved: true,
    });

    // 5. Mutation proofs: provider-history guard must reject tool mutation, system drift,
    //    internal note leak, zero-pair split buckets, failed brain_read, and non-system wire encoding drift.
    const mutatedTools: ClaudeCapturedExchange[] = captured.exchanges.map((ex, i) =>
      i === 3 ? { ...ex, raw: ex.raw.replace('"Read"', '"ReadMutated"') } : ex,
    );
    expect(() => verifyClaudeProviderHistory(mutatedTools), "MUTATED_TOOL_DEF_MUST_FAIL").toThrow();

    const mutatedSystem: ClaudeCapturedExchange[] = captured.exchanges.map((ex, i) =>
      i === 1
        ? { ...ex, raw: ex.raw.replace("Odysseus governed session.", "Altered system prompt.") }
        : ex,
    );
    expect(
      () => verifyClaudeProviderHistory(mutatedSystem),
      "MUTATED_SYSTEM_PROMPT_MUST_FAIL",
    ).toThrow();

    const leakedNote: ClaudeCapturedExchange[] = captured.exchanges.map((ex, i) =>
      i === 0
        ? {
            ...ex,
            raw: ex.raw.replace(
              "Odysseus governed session.",
              "Host inference capabilities leaked.",
            ),
          }
        : ex,
    );
    expect(() => verifyClaudeProviderHistory(leakedNote), "INTERNAL_NOTE_LEAK_MUST_FAIL").toThrow();

    // Mutating prepended prompt context around the same fixture anchor keeps both turns
    // in the same conversation bucket so history() catches the mutation.
    const mutatedPrefix = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": CLAUDE_HOST_KEY },
      body: JSON.stringify({
        model: inference.model,
        system: systemPrompt,
        tools: toolsAfterDiscovery,
        messages: [
          {
            role: "user",
            content: "[Mutated context]\nOdysseus requests the first voyage record on 2026-07-12.",
          },
          ...messages.slice(1),
          { role: "assistant", content: [{ type: "text", text: "Odysseus records the voyage." }] },
          { role: "user", content: "Odysseus requests the warm voyage record on 2026-07-12." },
        ],
      }),
    });
    expect(mutatedPrefix.status).toBe(200);
    await mutatedPrefix.text();
    const withMutatedPrefix = inference.capture().exchanges;
    expect(withMutatedPrefix.at(-1)?.conversationKey, "MUTATED_CONTEXT_KEEPS_STABLE_ANCHOR").toBe(
      "Odysseus requests the first voyage record on 2026-07-12.",
    );
    expect(
      () => verifyClaudeProviderHistory(withMutatedPrefix),
      "MUTATED_FIRST_USER_CONTEXT_MUST_FAIL",
    ).toThrow();

    // Zero checked pairs (singleton buckets) must never pass silently.
    expect(
      () => verifyClaudeProviderHistory([captured.exchanges[0]!]),
      "ZERO_PAIRS_CHECKED_MUST_FAIL",
    ).toThrow("CLAUDE_PROVIDER_HISTORY_NO_PAIRS_CHECKED");

    // Listing mcp__brain__brain_read without a succeeding tool_result does not satisfy brainReadObserved.
    const noBrainReadResult = verifyClaudeProviderHistory(captured.exchanges.slice(0, 3));
    expect(noBrainReadResult.brainReadObserved, "LISTED_WITHOUT_SUCCESS_RESULT_IS_FALSE").toBe(
      false,
    );

    // #4324: changing a user message's encoding from text-block array to plain string must fail raw-wire check.
    const userCarrierPrev: ClaudeCapturedExchange = {
      ...captured.exchanges[0]!,
      raw: JSON.stringify({
        model: inference.model,
        system: systemPrompt,
        tools: baseTools,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Odysseus requests the first voyage record on 2026-07-12." },
            ],
          },
        ],
      }),
    };
    const userCarrierNext: ClaudeCapturedExchange = {
      ...captured.exchanges[1]!,
      raw: JSON.stringify({
        model: inference.model,
        system: systemPrompt,
        tools: baseTools,
        messages: [
          { role: "user", content: "Odysseus requests the first voyage record on 2026-07-12." },
          userCarrierPrev.answer,
          { role: "user", content: "Follow-up." },
        ],
      }),
    };
    expect(
      () => verifyClaudeProviderHistory([userCarrierPrev, userCarrierNext]),
      "NON_SYSTEM_WIRE_ENCODING_CHANGE_MUST_FAIL",
    ).toThrow();

    // 6. Claude Ithaca timeline cell 1 (`brain_read`) issues an unmeasured ToolSearch setup call
    //    even when the CLI pre-lists the stub with `defer_loading: true`, then invokes `brain_read` once.
    const cells = claudeIthacaCells("/brain-fixture/brain");
    expect(cells.map((c) => [c.label, c.steps.length])).toEqual([
      ["read_file", 20],
      ["brain_read", 20],
      ["bash write", 20],
    ]);
    const deferredTools = [
      ...baseTools.filter((tool) => tool.name !== "mcp__brain__brain_read"),
      { name: "mcp__brain__brain_read", defer_loading: true },
    ];
    const cellRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": CLAUDE_HOST_KEY },
      body: JSON.stringify({
        model: inference.model,
        system: systemPrompt,
        tools: deferredTools,
        messages: [
          { role: "user", content: "Odysseus requests the Ithaca timeline cell 1 on 2026-07-12." },
        ],
      }),
    });
    const setupCall = parseSseToolUse(await cellRes.text());
    expect(setupCall?.name, "DEFERRED_TOOL_TRIGGERS_TOOL_SEARCH").toBe("ToolSearch");
    const lastTimelineResp = events.findLast((e) => e.kind === "timeline_response");
    expect(lastTimelineResp?.tool).toBe("ToolSearch");
    expect(lastTimelineResp?.label).toBeNull();
    // After setup ToolSearch completes, the next step calls mcp__brain__brain_read (does not loop ToolSearch).
    const cellRes2 = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": CLAUDE_HOST_KEY },
      body: JSON.stringify({
        model: inference.model,
        system: systemPrompt,
        tools: deferredTools,
        messages: [
          { role: "user", content: "Odysseus requests the Ithaca timeline cell 1 on 2026-07-12." },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: setupCall!.id,
                name: "ToolSearch",
                input: { query: "select:mcp__brain__brain_read" },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: setupCall!.id,
                content: [{ type: "tool_reference", tool_name: "mcp__brain__brain_read" }],
              },
            ],
          },
        ],
      }),
    });
    expect(parseSseToolUse(await cellRes2.text())?.name, "POST_SETUP_INVOKES_BRAIN_READ").toBe(
      "mcp__brain__brain_read",
    );
  } finally {
    inference.close();
    const restoredToGuard = globalThis.fetch;
    globalThis.fetch = originalFetch;
    expect(restoredToGuard, "CLOSE_RESTORES_PREVIOUS_FETCH").not.toBe(originalFetch);
  }
  expect(globalThis.fetch, "TEST_RESTORED_GLOBAL_FETCH").toBe(originalFetch);
});
