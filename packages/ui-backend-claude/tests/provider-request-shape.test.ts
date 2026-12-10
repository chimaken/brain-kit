import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  body,
  bytes,
  captureOffline,
  sentMessages,
  withoutMessageCacheControls,
  discoveredToolNames,
  identical,
  main,
  pairs,
  history,
  providerTools,
  system,
  type Captures,
} from "../../../tests/helpers/provider-history.js";
import { HOST_UNUSED_BUILTINS } from "../src/session-request-shape.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import baseline from "./fixtures/legacy-sdk-inputs.json" with { type: "json" };
let captures: Captures;
beforeAll(async () => {
  captures = await captureOffline(
    join(import.meta.dir, "fixtures/provider-request-shape-probe.ts"),
    { isolateManagedSettings: true },
  );
}, 180_000);

// This is SDK assembly + real-runtime/relay proof. The worker boundary is
// exercised separately by provider-history.test.ts, never bypassed there.
test("new Claude sessions retain their removal selection and fixed batching brief", () => {
  const capture = captures.removed!;
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  for (const input of capture.budgets as any[]) {
    for (const name of HOST_UNUSED_BUILTINS)
      expect(input.disallowed, "PRODUCTION_REMOVAL_SELECTION").toContain(name);
    expect(input.disallowed).not.toContain("NotebookEdit");
    expect(input.env).toBe("true");
    expect(input.settings).toBe("true");
  }
  for (const exchange of main(capture)) {
    const names = body(exchange).tools.map((tool: { name: string }) => tool.name);
    for (const name of HOST_UNUSED_BUILTINS)
      expect(names, `NEW_SESSION_REMOVES_${name}`).not.toContain(name);
    expect(names).toContain("mcp__brain-ui__reference_source");
    expect(names).toContain("mcp__brain-ui__reference_worktree");
    expect(JSON.stringify(system(exchange)), "CLAUDE_BATCHING_BRIEF_REACHES_WIRE").toContain(
      "Batch your",
    );
  }
  for (const append of capture.appends)
    expect(JSON.stringify(append), "CLAUDE_BATCHING_BRIEF_SDK_INPUT").toContain("Batch your");
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "new session tool roster");
    identical(system(a), system(b), "new session system");
  }
  expect(capture.budgets).toEqual([capture.budgets![0], capture.budgets![0], capture.budgets![0]]);
});

test("a removed built-in returns the ordinary unknown-tool result and the turn continues", () => {
  const exchanges = main(captures.removed!);
  expect(exchanges).toHaveLength(4);
  expect(exchanges[1]!.raw, "REMOVED_BUILTIN_UNKNOWN_TOOL").toContain(
    "No such tool available: SendMessage",
  );
  expect(exchanges[1]!.raw).toContain('"is_error":true');
  expect(captures.removed!.sessions).toHaveLength(3);
});

test("legacy sessions retain SDK inputs and wire tools after metadata and append upgrade", () => {
  const capture = captures.legacy!;
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(capture.qualification!.baseline).toEqual({ source: baseline.source, initialized: false });
  for (const input of capture.budgets as any[]) {
    identical(baseline.disallowedTools, input.disallowed, "INDEPENDENT_LEGACY_DISALLOW_INPUT");
    identical(baseline.allowedTools, input.allowed, "INDEPENDENT_LEGACY_ALLOW_INPUT");
    expect(input.env).toBeUndefined();
    expect(input.settings).toBeUndefined();
    // Only the transport socket/credential differ from the recorded old inputs.
    const { env, ...flags } = input.flagSettings;
    identical(
      { ...baseline.settings, env: undefined },
      { ...flags, env: undefined },
      "INDEPENDENT_LEGACY_FLAGS",
    );
    const {
      ANTHROPIC_UNIX_SOCKET: _socket,
      CLAUDE_CODE_OAUTH_TOKEN: _oauth,
      ANTHROPIC_API_KEY: _key,
      ...oldEnv
    } = baseline.settings.env;
    const {
      ANTHROPIC_UNIX_SOCKET: _newSocket,
      CLAUDE_CODE_OAUTH_TOKEN: _newOauth,
      ANTHROPIC_API_KEY: _newKey,
      ...newEnv
    } = env;
    identical(oldEnv, newEnv, "INDEPENDENT_LEGACY_SETTINGS_ENV");
  }
  for (const append of capture.appends)
    identical(capture.appends[0], append, "LEGACY_APPEND_SDK_INPUT");
  for (const exchange of main(capture)) {
    expect(body(exchange).tools.some((tool: { name: string }) => tool.name === "SendMessage")).toBe(
      true,
    );
    expect(JSON.stringify(system(exchange))).toContain(
      "Odysseus retains the original system brief.",
    );
    expect(JSON.stringify(system(exchange))).not.toContain("Batch your");
  }
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "LEGACY_TOOLS_SURVIVE_METADATA_UPGRADE");
    identical(system(a), system(b), "LEGACY_SYSTEM_WIRE");
  }
});

test("#4325: static core reads survive non-blocking startup and graph discovery adds exactly one definition", () => {
  const capture = captures.discovery!,
    exchanges = main(capture),
    first = body(exchanges[0]!),
    next = body(exchanges[1]!);
  expect(capture.qualification!.mcpStartup).toBe("project .mcp.json, production non-blocking");
  expect(capture.qualification!.effectiveDisabledMcpjsonServers).toContain("brain");
  expect(capture.qualification!.promptReleased).toBe(true);
  expect(
    capture.qualification!.firstRequestBeforeMcpRelease,
    "FIRST_REQUEST_PRECEDES_SLOW_MCP_READINESS",
  ).toBe(true);
  expect(capture.qualification!.brainProcessStarts, "ONLY_ONE_BRAIN_MCP_PER_HOSTED_TURN").toEqual([
    1, 1, 1,
  ]);
  expect(first.tools.some((tool: any) => tool.name === "ToolSearch")).toBe(true);
  expect(
    first.tools
      .filter((tool: any) => tool.name.startsWith("mcp__brain__"))
      .map((tool: any) => tool.name)
      .sort(),
    "FIVE_CORE_READS_IN_FIRST_NONBLOCKING_REQUEST",
  ).toEqual(
    ["brain_context", "brain_list", "brain_read", "brain_read_many", "brain_search"].map(
      (name) => `mcp__brain__${name}`,
    ),
  );
  // Independent explicit roster: omitting or deferring any host bridge tool
  // must fail qualification even when all five core reads remain inline.
  const hostTools = [
    "show_block",
    "propose_policy_change",
    "get_current_location",
    "ask_user",
    "ask_user_list",
    "ask_user_rank",
    "ask_user_form",
    "request_image_mask",
    "request_image_markup",
    "query_activity",
    "turn_temp",
    "inbox_list",
    "inbox_get",
    "inbox_add",
    "resolve_action",
    "complete_share",
    "reference_source",
    "reference_worktree",
    "reference_read",
    "brain_compute_health",
    "brain_compute_plan",
    "brain_compute_run",
    "brain_compute_status",
    "brain_compute_cancel",
    "brain_compute_collect",
    "brain_apify_availability",
    "brain_apify_approvals",
    "brain_apify_revoke",
    "brain_apify_discover",
    "brain_apify_inspect",
    "brain_apify_prepare",
    "brain_apify_run",
    "brain_apify_status",
    "brain_apify_results",
    "brain_apify_abort",
    "brain_github_issue_read",
    "brain_github_issue_search",
    "brain_github_issue_create",
    "brain_github_issue_comment",
    "read_attachment",
    "brain_google_gmail_search",
    "brain_google_gmail_read",
    "brain_google_gmail_modify",
    "brain_google_gmail_trash",
    "brain_google_gmail_draft",
    "brain_google_gmail_send",
    "brain_add",
    "brain_update",
    "brain_archive",
    "write_file",
    "edit_file",
    "apply_staged_changes",
    "brain_read_base",
  ];
  expect(
    first.tools
      .filter((tool: any) => tool.name.startsWith("mcp__brain-ui__"))
      .map((tool: any) => tool.name)
      .sort(),
    "EVERY_HOST_BRIDGE_TOOL_IN_FIRST_REQUEST",
  ).toEqual(hostTools.map((name) => `mcp__brain-ui__${name}`).sort());
  for (const name of [
    ...hostTools.map((name) => `mcp__brain-ui__${name}`),
    ...["brain_context", "brain_list", "brain_read", "brain_read_many", "brain_search"].map(
      (name) => `mcp__brain__${name}`,
    ),
  ]) {
    const definition = first.tools.find((tool: any) => tool.name === name);
    expect(definition, `INLINE_BRIDGE_DEFINITION_${name}`).toBeDefined();
    expect(definition.defer_loading, `BRIDGE_TOOL_IS_INLINE_${name}`).not.toBe(true);
  }
  const prior = new Set(first.tools.map((tool: any) => tool.name));
  const added = next.tools.filter((tool: any) => !prior.has(tool.name));
  expect(
    added.map((tool: any) => ({ name: tool.name, defer_loading: tool.defer_loading })),
    "ONLY_REFERENCED_GRAPH_DEFINITION_ADDED",
  ).toEqual([{ name: "mcp__brain__brain_graph", defer_loading: true }]);
  expect(discoveredToolNames(exchanges[0]!, exchanges[1]!)).toEqual(["mcp__brain__brain_graph"]);
  for (const [a, b] of pairs(capture)) {
    providerTools(a, b, "BRIDGED_DISCOVERY_AND_RESUME");
    identical(system(a), system(b), "bridged system");
  }
});

// #4324 (ruling 2026-11-26): string content equals one text block with the
// same text. Through the relay, every transition keeps the complete strict
// prefix under that equivalence, and the raw wire differs only by the carrier.
test.each(["same-turn", "resume"] as const)(
  "#4324 %s transitions keep every earlier message under the carrier equivalence",
  (scope) => {
    let examined = 0,
      carriers = 0;
    for (const capture of Object.values(captures))
      for (const [a, b] of pairs(capture).filter(([a, b]) =>
        scope === "same-turn" ? a.turn === b.turn : a.turn !== b.turn,
      )) {
        history(a, b);
        examined++;
        const sent = sentMessages(a),
          resent = sentMessages(b);
        for (const [index, message] of sent.entries()) {
          if (
            bytes(withoutMessageCacheControls([message])) ===
            bytes(withoutMessageCacheControls([resent[index]]))
          )
            continue;
          expect(message.role, "ONLY_THE_CARRIER_CHANGES_ENCODING").toBe("system");
          expect(resent[index], "EXACT_CARRIER_TO_STRING_ONLY").toEqual({
            ...message,
            content: message.content[0].text,
          });
          carriers++;
        }
      }
    console.log("4324_RELAY_CARRIER_TRANSITIONS", JSON.stringify({ scope, examined, carriers }));
    expect(examined, "EACH_SCOPE_IS_EXERCISED").toBeGreaterThan(0);
    expect(
      carriers,
      scope === "same-turn" ? "RELAY_CARRIER_WITHIN_TURN" : "RELAY_CARRIER_ON_RESUME",
    ).toBeGreaterThan(0);
  },
);

// A pre-upgrade session has no recorded original environment. This is
// qualification of existing configuration-dependent behavior, not valid history.
test("legacy original tool-search value stays unknown when configuration changes before migration", () => {
  const capture = captures["legacy-inherited"]!;
  expect((capture.budgets as any[]).map((input) => input.inheritedRequested)).toEqual([
    "true",
    "false",
    "false",
  ]);
  expect(
    (capture.budgets as any[]).map((input) => input.env),
    "LEGACY_MIGRATION_DOES_NOT_INVENT_ORIGINAL_ENV",
  ).toEqual(["true", "false", "false"]);
  expect(capture.qualification!.legacyOriginalSetting).toBe("unknown");
  for (const input of capture.budgets as any[]) expect(input.settings).toBeUndefined();
  const exchanges = main(capture);
  expect(body(exchanges[0]!).tools.some((tool: any) => tool.name === "ToolSearch")).toBe(true);
  expect(body(exchanges[1]!).tools.some((tool: any) => tool.name === "ToolSearch")).toBe(false);
  // The same behavior was present before upgrade; it does not prove stability.
  for (const [a, b] of pairs(capture).slice(1))
    identical(body(a).tools, body(b).tools, "UNCHANGED_CURRENT_LEGACY_ENV_ROSTER");
});

test("production gateway pin and deadline factor reach the runtime unchanged", () => {
  for (const input of captures.gateway!.budgets as any[]) {
    expect(input.env, "GATEWAY_PRODUCTION_ENV_PIN").toBe("false");
    expect(input.settings, "GATEWAY_PRODUCTION_SETTINGS_PIN").toBe("false");
  }
  expect(
    body(main(captures.gateway!)[0]!).tools.some((tool: any) => tool.name === "ToolSearch"),
  ).toBe(false);
  for (const capture of Object.values(captures))
    expect(capture.qualification!.watchdogMs).toBe(watchdogMs(45_000));
});

test("a fast session's production assembly runs at fast speed through the relay on every turn with a byte-stable prefix (#4310)", () => {
  for (const name of ["fast-api", "fast-subscription"]) {
    const capture = captures[name]!;
    expect(capture.sessions).toHaveLength(3);
    expect(capture.rosters?.map((value) => JSON.parse(value!))).toEqual(
      Array.from({ length: 3 }, () => ({ version: "2.1.293", state: "on" })),
    );
    for (const input of capture.budgets as Array<{ requestedFast: boolean }>)
      expect(input.requestedFast, "PRODUCTION_ASSEMBLY_PINS_FAST_EVERY_TURN").toBe(true);
    for (const exchange of main(capture))
      expect(body(exchange).speed, "FAST_SPEED_ON_EVERY_REQUEST").toBe("fast");
    for (const [a, b] of pairs(capture)) {
      identical(body(a).tools, body(b).tools, "FAST_MODE_TOOLS_STABLE");
      identical(system(a), system(b), "FAST_MODE_SYSTEM_STABLE");
      history(a, b);
    }
  }
  expect(JSON.parse(captures.gateway!.rosters![0]!)).toEqual({
    version: "2.1.293",
    state: "off",
    reason: "sdk_opt_in_required",
  });
});

test("fast-mode native refusal reasons remain named instead of being mistaken for effective fast output", () => {
  const disabled = captures["fast-disabled"]!;
  for (const value of disabled.rosters!)
    expect(JSON.parse(value!)).toEqual({
      version: "2.1.293",
      state: "off",
      reason: "disabled_by_env",
    });
  for (const exchange of main(disabled)) expect(body(exchange).speed).toBeUndefined();
  expect(captures["fast-thirdparty"]!.rosters?.map((value) => JSON.parse(value!))).toEqual([
    { version: "2.1.293", state: "off", reason: "not_first_party" },
  ]);
  expect(captures["fast-thirdparty"]!.exchanges).toHaveLength(0);
});

test("each selected native removal is tried through the hosted SDK hooks and relay", () => {
  const capture = captures.builtins!,
    results = new Map<string, string>();
  for (const exchange of main(capture))
    for (const message of body(exchange).messages) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content)
        if (part.type === "tool_result")
          results.set(part.tool_use_id, JSON.stringify(part.content));
    }
  const tried = new Map<string, string>();
  for (const exchange of main(capture))
    for (const part of exchange.answer.content as Array<{
      type: string;
      name: string;
      id: string;
    }>) {
      if (part.type === "tool_use") tried.set(part.name, results.get(part.id) ?? "MISSING_RESULT");
    }
  const outcomes = {
    CronCreate: "Session-only",
    CronList: "session-only",
    CronDelete: "Cancelled job",
    ScheduleWakeup: "Next wakeup scheduled",
    RemoteTrigger: "No such tool available: RemoteTrigger",
    SendMessage: "No agent named",
    ListAgents: "No reachable agents",
    NotebookEdit: "Native writes require a governed typed turn",
  };
  expect(tried.get("NotebookEdit"), "NOTEBOOK_GOVERNED_CONTRACT_RETAINED").toContain(
    outcomes.NotebookEdit,
  );
  for (const name of HOST_UNUSED_BUILTINS)
    expect(tried.get(name), `NATIVE_TOOL_QUALIFICATION_${name}`).toContain(
      outcomes[name as keyof typeof outcomes],
    );
  // Working native controls stay available; an unknown named Workflow is
  // insufficient evidence for removing the executor itself.
  expect(tried.get("EnterPlanMode")).toContain("Entered plan mode");
  expect(tried.get("ExitPlanMode")).toContain("approved exiting plan mode");
  expect(tried.get("EnterWorktree")).toContain("Created worktree");
  expect(tried.get("ExitWorktree")).toContain("Exited worktree");
  expect(tried.get("ReportFindings")).toContain("No findings reported");
  expect(tried.get("Workflow")).toContain("not found");
});

test("native managed policy overriding a gateway selection is refused before prompt release", async () => {
  const captures = await captureOffline(
    join(import.meta.dir, "fixtures/managed-tool-search-probe.ts"),
    {
      isolateManagedSettings: true,
      managedSettings: { env: { ENABLE_TOOL_SEARCH: "true" } },
    },
  );
  const capture = captures["managed-gateway"]!;
  expect((capture.budgets![0] as any).env).toBe("false");
  expect((capture.budgets![0] as any).settings).toBe("false");
  expect(capture.qualification!.effectiveToolSearch).toBe("true");
  expect(capture.qualification!.promptReleased).toBe(false);
  expect(capture.qualification!.refusal).toMatchObject({
    message: expect.stringContaining("retained tool-search selection"),
  });
  expect(capture.exchanges, "MANAGED_OVERRIDE_RELEASES_NO_PROVIDER_REQUEST").toHaveLength(0);
}, 180_000);

test("project settings alone cannot turn off a first-party bridge session", () => {
  const capture = captures["project-off"]!;
  expect(capture.qualification!.projectToolSearch, "PROJECT_CASE_REQUESTS_FALSE").toBe("false");
  for (const input of capture.budgets as any[]) {
    expect(input.env, "HOST_PINS_ENV_ON").toBe("true");
    expect(input.settings, "HOST_PINS_FLAG_ON").toBe("true");
  }
  // The runtime's own resolution: the host pin wins over the project's "false".
  expect(capture.qualification!.effectiveToolSearch, "EFFECTIVE_VALUE_IS_THE_HOST_PIN").toBe(
    "true",
  );
  expect(capture.qualification!.promptReleased, "PINNED_SESSION_RELEASED").toBe(true);
  for (const exchange of main(capture))
    expect(
      body(exchange).tools.some((tool: any) => tool.name === "ToolSearch"),
      "PROJECT_CANNOT_DISABLE_WIRE_DISCOVERY",
    ).toBe(true);
  // Control: without the pin the same project setting is what the runtime resolves,
  // and the gate withholds the prompt for the retained selection.
  const control = captures["project-off-unpinned"]!;
  expect(
    [(control.budgets as any[])[0].env, (control.budgets as any[])[0].settings],
    "CONTROL_HAS_NO_HOST_PIN",
  ).toEqual([undefined, undefined]);
  expect(control.qualification!.effectiveToolSearch, "CONTROL_RESOLVES_THE_PROJECT_VALUE").toBe(
    "false",
  );
  expect(control.qualification!.promptReleased, "CONTROL_PROMPT_WITHHELD").toBe(false);
  expect(control.exchanges, "CONTROL_SENDS_NO_REQUEST").toHaveLength(0);
});

test("incompatible authority refuses before inference and compatible resume preserves every writer definition", () => {
  const capture = captures["authority-upgrade"]!,
    exchanges = main(capture);
  expect(capture.qualification!.authorityRefusal).toMatchObject({
    errorClass: "session_roster_incompatible",
    message: expect.stringContaining("session_roster_incompatible"),
  });
  const refusal = capture.qualification!.authorityRefusal as { before: number; after: number };
  expect(refusal.after, "INCOMPATIBLE_AUTHORITY_SENDS_NO_REQUEST").toBe(refusal.before);
  expect(capture.sessions).toHaveLength(2);
  expect(exchanges.map((item) => item.turn)).toEqual([0, 2]);
  for (const name of ["brain_add", "brain_update", "brain_archive"])
    for (const exchange of exchanges)
      expect(
        body(exchange).tools.map((item: any) => item.name),
        "COMPATIBLE_AUTHORITY_RETAINS_WRITER_REGISTRATION",
      ).toContain(`mcp__brain__${name}`);
  for (const [a, b] of pairs(capture))
    providerTools(a, b, "AUTHORITY_REFUSAL_NEVER_REWRITES_ROSTER");
});

test("a native session predating host snapshots resumes and retains its first post-upgrade append", () => {
  const capture = captures["legacy-no-snapshot"]!;
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(capture.qualification!.hostSnapshotPresentByTurn, "NATIVE_PRE_SNAPSHOT_MIGRATION").toEqual(
    [false, true, true],
  );
  identical(
    capture.appends[1],
    capture.appends[2],
    "FIRST_OBSERVED_APPEND_RETAINED_AFTER_MIGRATION",
  );
  for (const input of capture.budgets as any[]) {
    expect(input.env).toBeUndefined();
    expect(input.settings).toBeUndefined();
    identical(baseline.disallowedTools, input.disallowed, "PRE_SNAPSHOT_LEGACY_ROSTER_INPUT");
  }
  for (const [a, b] of pairs(capture)) {
    providerTools(a, b, "PRE_SNAPSHOT_NATIVE_ROSTER_STABLE");
    identical(system(a), system(b), "PRE_SNAPSHOT_NATIVE_SYSTEM_STABLE");
  }
});

// #4310 (ruling 2026-11-27): a direct fast turn runs under the runtime's own
// first-party provider policy. Keyless, through the pinned runtime, on a
// runner without an admin managed tier (captureOffline hides the host's).
test("a direct fast turn's provider policy is in force and the runtime itself refuses every other route", () => {
  const q = (name: string) => captures[name]!.qualification as Record<string, any>;
  const exchanges = (name: string) => captures[name]!.exchanges.length;
  console.log(
    "FAST_DIRECT_QUALIFICATION",
    JSON.stringify(
      Object.fromEntries(
        [
          "fast-direct-policy",
          "fast-direct-socket-env",
          "fast-direct-socket-project",
          "fast-direct-gateway",
          "fast-direct-socket-injected",
          "fast-direct-socket-unpinned",
          "fast-direct-gateway-unpinned",
        ].map((name) => [name, { ...q(name), exchanges: exchanges(name) }]),
      ),
    ),
  );
  // Policy in force: assembly pins it, the runtime reports it, the gate admits on that proof.
  expect(q("fast-direct-policy").managedSettings, "FAST_DIRECT_ASSEMBLY_PINS_FIRST_PARTY").toEqual({
    allowedProviders: ["anthropic"],
  });
  expect(q("fast-direct-policy").effectiveAllowedProviders, "FAST_DIRECT_POLICY_IN_FORCE").toEqual([
    "anthropic",
  ]);
  // The control that passes the gate: admitted on the route proof itself, with
  // no refusal, gate error or unreadable report, and the pin in the policy tier.
  expect(
    {
      allowed: q("fast-direct-policy").gateAllowed,
      refusal: q("fast-direct-policy").gateRefusal ?? null,
      gateError: q("fast-direct-policy").gateError ?? null,
      settingsError: q("fast-direct-policy").settingsError ?? null,
    },
    "FAST_DIRECT_POLICY_PASSES_ROUTE_PROOF",
  ).toEqual({ allowed: true, refusal: null, gateError: null, settingsError: null });
  expect(
    q("fast-direct-policy").settingsSources.filter(
      (entry: { source: string }) => entry.source === "policySettings",
    ),
    "FAST_DIRECT_PIN_IN_POLICY_TIER",
  ).toEqual([
    { source: "policySettings", keys: ["allowedProviders"], allowedProviders: ["anthropic"] },
  ]);
  expect(exchanges("fast-direct-policy")).toBe(0);
  // A socket in the inherited environment is named before anything starts.
  expect(
    q("fast-direct-socket-env").assemblyRefusal,
    "FAST_DIRECT_SOCKET_ENV_REFUSED_BY_NAME",
  ).toMatchObject({
    errorClass: "fast_output_unavailable",
    message: expect.stringContaining("ANTHROPIC_UNIX_SOCKET"),
  });
  expect(exchanges("fast-direct-socket-env")).toBe(0);
  // A route chosen by project settings, or a socket that reached the runtime's
  // environment, is refused by the runtime itself, even with the prompt
  // released, and the same route works without the pin.
  for (const name of [
    "fast-direct-socket-project",
    "fast-direct-gateway",
    "fast-direct-socket-injected",
  ]) {
    expect(exchanges(name), `FAST_DIRECT_${name}_NO_REQUEST_LEAVES`).toBe(0);
    expect(
      (q(name).results as Array<{ startup_failure_reason: unknown }>).map(
        (result) => result.startup_failure_reason,
      ),
      `FAST_DIRECT_${name}_REFUSED_BY_THE_RUNTIME`,
    ).toContain("provider_not_allowed");
  }
  // Without the pin the route works, and the gate refuses it at its route
  // check, for that check's reason: no policy at all, or a pin only project
  // settings supplied (which the runtime does not enforce).
  for (const [name, reason] of [
    ["fast-direct-socket-unpinned", "policy is not in force"],
    ["fast-direct-gateway-unpinned", "policy tier does not hold the first-party pin"],
  ] as const) {
    expect(exchanges(name), `FAST_DIRECT_${name}_CONTROL_REACHES_UPSTREAM`).toBeGreaterThan(0);
    expect(
      {
        allowed: q(name).gateAllowed,
        gateError: q(name).gateError ?? null,
        errorClass: q(name).gateRefusal?.failure?.errorClass,
      },
      `FAST_DIRECT_${name}_GATE_REACHED_ROUTE_CHECK`,
    ).toEqual({ allowed: false, gateError: null, errorClass: "fast_output_unavailable" });
    expect(
      String(q(name).gateRefusal?.message),
      `FAST_DIRECT_${name}_REFUSED_FOR_ITS_ROUTE`,
    ).toContain(reason);
  }
  expect(
    q("fast-direct-gateway-unpinned").effectiveAllowedProviders,
    "PROJECT_PIN_IS_EFFECTIVE_BUT_NOT_ENFORCED",
  ).toEqual(["anthropic"]);
});
