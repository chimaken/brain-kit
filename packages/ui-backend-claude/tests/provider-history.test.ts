import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_PROFILES } from "../src/profiles.js";
import {
  providerTools,
  discoveredToolNames,
  body,
  bytes,
  captureOffline,
  canonicalMessageContent,
  newest,
  sentMessages,
  withoutMessageCacheControls,
  type Exchange,
  history,
  identical,
  identicalSystemPromptOptions,
  main,
  messages,
  noInternalNotes,
  pairs,
  sameProviderRequests,
  system,
  type Captures,
} from "../../../tests/helpers/provider-history.js";
import {
  GMAIL_NAMED_CARDS,
  GMAIL_SCENARIOS,
  GOOGLE_HISTORY_RESULTS,
  RETAINED_GMAIL_SCENARIO,
  TOOL_SCENARIOS,
} from "../../../tests/fixtures/provider-history-scenarios.js";

/** This backend's own plain-history scenarios; the host-tool ones are shared with the other backend. */
const PLAIN_SCENARIOS = [
  "control",
  "repository",
  "facts",
  "posture",
  "promotion",
  "title",
  "datatree",
  "safety",
  "budget",
  "retained",
  "retained_read",
];
/** First-party relayed bridged scenarios with tool discovery on the managed worker path (#4306). */
const RELAY_SCENARIOS = ["discovery"];

let captures: Captures;
beforeAll(async () => {
  captures = await captureOffline(join(import.meta.dir, "fixtures/provider-history-probe.ts"), {
    isolateManagedSettings: true,
  });
}, 180_000);

test("Claude captures three real resumed interactive turns and a tool result", () => {
  expect(Object.keys(captures).sort(), "EVERY_SHARED_SCENARIO_CAPTURED").toEqual(
    [
      ...TOOL_SCENARIOS,
      ...PLAIN_SCENARIOS,
      ...GMAIL_SCENARIOS,
      RETAINED_GMAIL_SCENARIO,
      ...RELAY_SCENARIOS,
    ].sort(),
  );
  for (const [name, capture] of Object.entries(captures)) {
    if (
      TOOL_SCENARIOS.includes(name) ||
      GMAIL_SCENARIOS.includes(name) ||
      name === RETAINED_GMAIL_SCENARIO ||
      RELAY_SCENARIOS.includes(name)
    )
      continue;
    expect(capture.sessions).toHaveLength(3);
    expect(new Set(capture.sessions).size).toBe(1);
    expect(main(capture).map((e) => e.turn)).toEqual([0, 0, 1, 2]);
    expect(main(capture).every((e) => e.path === "/v1/messages")).toBe(true);
    expect(main(capture)[1]!.raw).toContain('"tool_result"');
    expect(main(capture)[1]!.raw).not.toContain('"is_error":true');
    if (name !== "promotion") expect(main(capture)[1]!.raw).toContain("Odysseus repairs the raft.");
  }
  expect(captures.budget!.budgets).toHaveLength(3);
  expect(captures.budget!.budgets![1]).not.toEqual(captures.budget!.budgets![0]);
  identical(captures.facts!.appends[0], captures.facts!.appends[1], "stable facts append");
});
test("Claude typed tools stay byte-identical across repository and device changes", () => {
  for (const name of ["control", "repository", "facts", "promotion", "budget", "datatree"])
    for (const [a, b] of pairs(captures[name]!))
      identical(body(a).tools, body(b).tools, `tools ${name}`);
});
test("Claude tool round trips preserve the complete prefix even in known-break scenarios", () => {
  for (const capture of Object.values(captures))
    for (const [a, b] of pairs(capture))
      if (a.turn === b.turn) {
        providerTools(a, b, "tools within turn");
        identical(system(a), system(b), "system within turn");
        history(a, b);
      }
});
test("Claude stable system stays byte-identical on resume", () => {
  for (const name of ["control", "posture", "promotion", "budget", "datatree"])
    for (const [a, b] of pairs(captures[name]!)) identical(system(a), system(b), `system ${name}`);
});
test("Claude ordinary messages retain every previous request and scripted answer", () => {
  for (const name of ["control", "repository", "facts", "posture", "budget", "datatree"])
    for (const [a, b] of pairs(captures[name]!)) history(a, b);
});
// The fixed system brief names the host GitHub tools on every request
// (#3799); the identity guards above hold its bytes across turns.
test("Claude fixed system names the host GitHub tools on every request", () => {
  for (const name of ["control", "repository", "promotion", "datatree"])
    for (const exchange of main(captures[name]!)) {
      const text = JSON.stringify(system(exchange));
      expect(text, `GITHUB_TOOLS_NOTE_IN_SYSTEM ${name}`).toContain(
        "`mcp__brain-ui__brain_github_issue_read`",
      );
      expect(text, `GITHUB_TOOLS_NOTE_IN_SYSTEM ${name}`).toContain(
        "GitHub goes through the host tools.",
      );
    }
});
// The host Gmail tools are in every interactive request's tools and the fixed
// brief names them (#4207); the identity guards above hold their bytes across
// turns, and every scenario carries them.
const GMAIL_TOOLS = [
  "brain_google_gmail_search",
  "brain_google_gmail_read",
  "brain_google_gmail_modify",
  "brain_google_gmail_trash",
  "brain_google_gmail_draft",
  "brain_google_gmail_send",
];
test("Claude lists the host Gmail tools on every request and the fixed system names them", () => {
  for (const [name, capture] of Object.entries(captures))
    for (const exchange of main(capture)) {
      const names = (body(exchange).tools as { name: string }[]).map((tool) => tool.name);
      expect(
        GMAIL_TOOLS.filter((tool) => !names.includes(`mcp__brain-ui__${tool}`)),
        `GMAIL_TOOLS_IN_EVERY_REQUEST ${name}`,
      ).toEqual([]);
    }
  for (const name of ["control", "repository", "promotion", "datatree"])
    for (const exchange of main(captures[name]!)) {
      const text = JSON.stringify(system(exchange));
      expect(text, `GMAIL_TOOLS_NOTE_IN_SYSTEM ${name}`).toContain(
        "Gmail goes through the host tools.",
      );
      expect(text, "GOOGLE_NEW_BRIEF_READ_APPROVAL").toContain(
        "A read may wait for the owner's approval.",
      );
      expect(text, "GOOGLE_NEW_BRIEF_DENIAL").toContain("approval_denied");
      expect(text, `GMAIL_TOOLS_NOTE_NAMES ${name}`).toContain(
        "`mcp__brain-ui__brain_google_gmail_search`",
      );
    }
});
// A session retained before the Gmail tools existed keeps its append byte for
// byte (#4207): the tools join its roster, the brief that names them does not
// join its system, and nothing earlier in its history moves.
test("a Claude session retained before the Gmail tools keeps its append and gains only the tools", () => {
  const capture = captures.retained!;
  identicalSystemPromptOptions(capture.appends, "GMAIL_RETAINED_SYSTEM_OPTION");
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "GMAIL_RETAINED_TOOLS_STABLE");
    identical(system(a), system(b), "GMAIL_RETAINED_SYSTEM_STABLE");
    history(a, b);
  }
  for (const exchange of main(capture)) {
    const text = JSON.stringify(system(exchange));
    expect(text, "GMAIL_RETAINED_KEEPS_ITS_BRIEF").toContain(
      "Retained brief from before the host Gmail tools",
    );
    expect(text, "GMAIL_RETAINED_NO_NEW_LINE").not.toContain("Gmail goes through the host tools.");
  }
  expect(JSON.stringify(capture.appends), "GMAIL_RETAINED_OPTION_NO_NEW_LINE").not.toContain(
    "Gmail goes through the host tools.",
  );
});
test("Claude requests contain no internal budget notes at the backend boundary", () => {
  for (const [name, capture] of Object.entries(captures))
    if (name !== "budget") noInternalNotes(capture);
});
test("Claude hosted requests contain no internal budget notes (#2051)", () => {
  noInternalNotes(captures.budget!);
});
test("Claude system stays identical across repository changes on local resume (#2046)", () => {
  for (const [a, b] of pairs(captures.repository!))
    identical(system(a), system(b), "system repository");
});
test("Claude system stays identical across device and sandbox changes on resume (#2047)", () => {
  // Hold both actual request bytes and the supplied SDK option below.
  for (const [a, b] of pairs(captures.facts!)) identical(system(a), system(b), "system facts");
});
// The local CLI replays turn 1's recorded system, which would hide a changed
// append at the provider boundary. The SDK documents that recording as
// account-gated, so the guard also holds the option brain-kit hands it.
test("Claude system-prompt option stays identical on resume", () => {
  for (const [name, capture] of Object.entries(captures)) {
    identicalSystemPromptOptions(capture.appends, `systemPrompt option ${name}`);
  }
});
test("Claude system-prompt option stays identical across device and sandbox changes (#2047)", () => {
  const [first, ...rest] = captures.facts!.appends;
  for (const next of rest) identical(first, next, "systemPrompt option facts");
});
test("Claude tools stay identical typed -> voice -> typed (#2048)", () => {
  for (const [a, b] of pairs(captures.posture!))
    identical(body(a).tools, body(b).tools, "tools posture");
});
test("Claude promoted answer remains the exact provider answer (#2049)", () => {
  for (const [a, b] of pairs(captures.promotion!)) history(a, b);
});
test("title traffic is suppressed only by the explicit disable-nonessential flag (#2052)", () => {
  for (const [name, capture] of Object.entries(captures))
    if (name !== "title")
      identical(
        [],
        capture.exchanges.filter((e) => !e.main).map(body),
        "auxiliary title requests with explicit suppression",
      );
  const helpers = captures.title!.exchanges.filter((e) => !e.main);
  expect(helpers).toHaveLength(1);
  expect(helpers[0]!.turn).toBe(0);
  expect(body(helpers[0]!).tools ?? []).toHaveLength(0);
  expect(body(helpers[0]!).model).toBe(body(main(captures.title!)[0]!).model);
  for (const [a, b] of pairs(captures.title!)) {
    identical(system(a), system(b), "system with title helper");
    identical(body(a).tools, body(b).tools, "tools with title helper");
    history(a, b);
  }
});

// #2432: the worktree tool runs through the installed CLI and its MCP route on
// every turn, while the host's lifecycle answer and its handler's presence change.
test("Claude reference tools dispatch to the host and keep tools, system and history stable across the worktree lifecycle", () => {
  const capture = captures.reference!;
  // Against a local endpoint the CLI replays turn 0's MCP roster on resume, as it
  // does the system prompt, so the roster brain-kit assembles is held as well.
  expect(capture.rosters, "REFERENCE_TOOLS_CLAUDE_ASSEMBLED_ROSTER_STABLE").toEqual([
    capture.rosters![0],
    capture.rosters![0],
    capture.rosters![0],
  ]);
  expect(capture.rosters![0]).toMatch(/^[a-f0-9]{64}$/);
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "REFERENCE_TOOLS_CLAUDE_TOOLS_STABLE");
    identical(system(a), system(b), "REFERENCE_TOOLS_CLAUDE_SYSTEM_STABLE");
  }
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(
    main(capture).map((e) => e.turn),
    "REFERENCE_TOOLS_CLAUDE_EVERY_TURN_CALLS",
  ).toEqual([0, 0, 1, 1, 2, 2]);
  expect(capture.calls, "REFERENCE_TOOLS_CLAUDE_HOST_RECEIVES_PARSED_INPUT").toEqual([
    {
      tool: "reference_worktree",
      input: {
        action: "request",
        repository: "https://github.com/odysseus/ithaca",
        revision: "main",
      },
    },
    { tool: "reference_worktree", input: { action: "release", worktreeId: "raft-worktree" } },
  ]);
  const results = main(capture).filter((_, index) => index % 2 === 1);
  for (const exchange of results) expect(exchange.raw).toContain('"tool_result"');
  // The newest turn message of each request carries that turn's tool result.
  const latest = results.map((exchange) => JSON.stringify(newest(exchange)));
  expect(
    latest.map((text) => text.includes('"is_error":true')),
    "REFERENCE_TOOLS_CLAUDE_NO_HANDLER_REFUSES",
  ).toEqual([false, true, false]);
  expect(latest[1], "REFERENCE_TOOLS_CLAUDE_NO_HANDLER_REASON").toContain(
    "no available host handler",
  );
  expect(main(capture)[5]!.raw).toContain('\\"state\\":\\"released\\"');
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "REFERENCE_TOOLS_CLAUDE_TOOLS_STABLE");
    identical(system(a), system(b), "REFERENCE_TOOLS_CLAUDE_SYSTEM_STABLE");
    history(a, b);
  }
  const [first, ...rest] = capture.appends;
  for (const next of rest) identical(first, next, "REFERENCE_TOOLS_CLAUDE_SYSTEM_OPTION_STABLE");
  expect(body(main(capture)[0]!).tools.map((tool: { name: string }) => tool.name)).toEqual(
    expect.arrayContaining([
      "mcp__brain-ui__reference_source",
      "mcp__brain-ui__reference_worktree",
    ]),
  );
});

// #2751: every lifecycle step reaches the host, including a successful renewal, and
// the shared source the host reports moves and then goes stale between turns. Only
// the newest tool result differs; tools, system and earlier messages stay put.
for (const [name, tool, label] of [
  ["renewal", "reference_worktree", "RENEWAL"],
  ["freshness", "reference_source", "FRESHNESS"],
] as const) {
  test(`Claude reference ${name} keeps tools, system and history stable while each turn's result changes`, () => {
    const capture = captures[name]!;
    expect(capture.sessions).toHaveLength(3);
    expect(new Set(capture.sessions).size).toBe(1);
    expect(
      main(capture).map((e) => e.turn),
      `REFERENCE_${label}_CLAUDE_EVERY_TURN_CALLS`,
    ).toEqual([0, 0, 1, 1, 2, 2]);
    expect(
      (capture.calls as { tool: string }[]).map((call) => call.tool),
      `REFERENCE_${label}_CLAUDE_HOST_ANSWERS_EVERY_TURN`,
    ).toEqual([tool, tool, tool]);
    expect(capture.rosters, `REFERENCE_${label}_CLAUDE_ASSEMBLED_ROSTER_STABLE`).toEqual([
      capture.rosters![0],
      capture.rosters![0],
      capture.rosters![0],
    ]);
    const latest = main(capture)
      .filter((_, index) => index % 2 === 1)
      .map((exchange) => JSON.stringify(newest(exchange)));
    expect(
      latest.map((text) => text.includes('"is_error":true')),
      `REFERENCE_${label}_CLAUDE_EVERY_RESULT_SUCCEEDS`,
    ).toEqual([false, false, false]);
    if (name === "renewal")
      expect(
        latest.map((text) => /\\"action\\":\\"(\w+)\\"/.exec(text)?.[1]),
        "REFERENCE_RENEWAL_CLAUDE_LIFECYCLE_RESULTS",
      ).toEqual(["request", "renew", "release"]);
    else
      expect(
        latest.map((text) => [
          /\\"freshness\\":\\"(\w+)\\"/.exec(text)?.[1],
          /\\"commit\\":\\"(\w)/.exec(text)?.[1],
        ]),
        "REFERENCE_FRESHNESS_CLAUDE_SOURCE_RESULTS",
      ).toEqual([
        ["fresh", "1"],
        ["fresh", "2"],
        ["stale", "2"],
      ]);
    for (const [a, b] of pairs(capture)) {
      identical(body(a).tools, body(b).tools, `REFERENCE_${label}_CLAUDE_TOOLS_STABLE`);
      identical(system(a), system(b), `REFERENCE_${label}_CLAUDE_SYSTEM_STABLE`);
      history(a, b);
    }
    const [first, ...rest] = capture.appends;
    for (const next of rest)
      identical(first, next, `REFERENCE_${label}_CLAUDE_SYSTEM_OPTION_STABLE`);
  });
}

// #3108: external compute runs on the host. Across a typed turn with compute,
// a voice turn whose host has none, and a typed turn whose job changed, the
// tools, system prompt and earlier history stay byte-identical.
test("Claude compute tools keep tools, system and history stable across enabled, disabled-voice and changing results", () => {
  const capture = captures.compute!;
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(
    main(capture).map((e) => e.turn),
    "COMPUTE_CLAUDE_EVERY_TURN_CALLS",
  ).toEqual([0, 0, 1, 1, 2, 2]);
  expect(capture.calls, "COMPUTE_CLAUDE_HOST_RECEIVES_PARSED_INPUT").toEqual([
    expect.objectContaining({
      tool: "brain_compute_status",
      input: { job: "cj_ithaca" },
      toolUseId: expect.stringContaining("toolu_odysseus_0"),
    }),
    expect.objectContaining({
      tool: "brain_compute_status",
      input: { job: "cj_ithaca" },
      toolUseId: expect.stringContaining("toolu_odysseus_2"),
    }),
  ]);
  expect(capture.rosters, "COMPUTE_CLAUDE_ASSEMBLED_ROSTER_STABLE").toEqual([
    capture.rosters![0],
    capture.rosters![0],
    capture.rosters![0],
  ]);
  const latest = main(capture)
    .filter((_, index) => index % 2 === 1)
    .map((exchange) => JSON.stringify(newest(exchange)));
  expect(
    latest.map((text) => text.includes('"is_error":true')),
    "COMPUTE_CLAUDE_DISABLED_TURN_REFUSES",
  ).toEqual([false, true, false]);
  expect(
    latest.map((text) => /\\"state\\":\\"(\w+)\\"/.exec(text)?.[1]),
    "COMPUTE_CLAUDE_RESULTS_CHANGE",
  ).toEqual(["running", undefined, "succeeded"]);
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "COMPUTE_CLAUDE_TOOLS_STABLE");
    identical(system(a), system(b), "COMPUTE_CLAUDE_SYSTEM_STABLE");
    history(a, b);
  }
  const [first, ...rest] = capture.appends;
  for (const next of rest) identical(first, next, "COMPUTE_CLAUDE_SYSTEM_OPTION_STABLE");
  const names = body(main(capture)[0]!).tools.map((tool: { name: string }) => tool.name);
  expect(names, "COMPUTE_CLAUDE_HOST_TOOLS_PRESENT").toEqual(
    expect.arrayContaining([
      "mcp__brain-ui__brain_compute_run",
      "mcp__brain-ui__brain_compute_collect",
    ]),
  );
  expect(
    names.some((name: string) => name.startsWith("mcp__brain__brain_compute_")),
    "COMPUTE_CLAUDE_WORKER_TOOLS_ABSENT",
  ).toBe(false);
});

// Actual installed runtime: the host receives the backend's model-call id,
// while read content changes without rewriting tools, system or prior input.
test("Claude immutable reference reads carry actual call identity and preserve provider history", () => {
  const capture = captures.immutable!;
  expect(main(capture).map((e) => e.turn)).toEqual([0, 0, 1, 1, 2, 2]);
  expect(capture.calls).toEqual(
    [0, 1, 2].map((turn) =>
      expect.objectContaining({
        tool: "reference_read",
        toolCallId: expect.stringContaining(`toolu_odysseus_${turn}`),
        input: {
          repository: "https://github.com/odysseus/ithaca",
          revision: "main",
          path: "README.md",
          offset: 0,
          maximum: 64,
        },
      }),
    ),
  );
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "IMMUTABLE_READ_TOOLS_STABLE");
    identical(system(a), system(b), "IMMUTABLE_READ_SYSTEM_STABLE");
    history(a, b);
  }
  const results = main(capture).filter((_, index) => index % 2 === 1);
  for (const [index, name] of ["Odysseus", "Penelope", "Telemachus"].entries())
    expect(results[index]!.raw).toContain(name);
  for (const exchange of main(capture)) {
    expect(exchange.raw).not.toContain("responseDigest");
    expect(exchange.raw).not.toContain("acquisitionId");
  }
});

test("retained legacy policy wording and earlier taint facts stay byte-identical after individual review", () => {
  const capture = captures.safety!;
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "SAFETY_UPGRADE_RETAINS_TOOLS");
    identical(system(a), system(b), "SAFETY_UPGRADE_RETAINS_SYSTEM");
    history(a, b);
  }
  const exchanges = main(capture);
  for (const exchange of exchanges) {
    expect(JSON.stringify(system(exchange)), "SAFETY_UPGRADE_RETAINS_LEGACY_WORDING").toContain(
      "Legacy safety policy: this session stays restricted.",
    );
    expect(JSON.stringify(system(exchange))).not.toContain("Reviewed safety policy:");
  }
  expect(exchanges[0]!.raw, "SAFETY_UPGRADE_RECORDS_ORIGINAL_TAINT_FACT").toContain(
    "This session is tainted",
  );
  // The final request retains that earlier fact as history, while the new
  // turn's live policy no longer states it. The provider-prefix guard above
  // asserts every old message, including that note, remains unchanged.
  expect(exchanges.at(-1)!.raw, "SAFETY_REVIEW_NEVER_REWRITES_EARLIER_FACTS").toContain(
    "This session is tainted",
  );
  expect(
    JSON.stringify(newest(exchanges.at(-1)!)),
    "SAFETY_REVIEW_CHANGES_ONLY_NEW_TAIL_FACTS",
  ).not.toContain("This session is tainted");
});

test("workspace mode changes appear only in the new tail and preserve the provider prefix (#4295)", () => {
  const capture = captures.facts!;
  const first = main(capture).find((exchange) => exchange.turn === 0)!;
  expect(first.raw, "INSPECT_FIRST_TAIL_NAMES_WRITE_OPT_IN").toContain("code-changes switch");
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "WORKSPACE_MODE_TOOLS_STABLE");
    identical(system(a), system(b), "WORKSPACE_MODE_SYSTEM_STABLE");
    history(a, b);
  }
  const changed = main(capture).find((exchange) => exchange.turn === 1)!;
  expect(JSON.stringify(newest(changed)), "CHANGE_MODE_IN_NEW_TAIL").toContain(
    "is writable: clone, fetch and commit",
  );
  const inspect = main(capture).find((exchange) => exchange.turn === 2)!;
  expect(JSON.stringify(newest(inspect)), "INSPECT_MODE_RETURNS_IN_NEW_TAIL").toContain(
    "code-changes switch",
  );
});

// #4324 (ruling 2026-11-26): every scenario runs the shipped default model,
// which receives mid-conversation system-role messages. The pinned CLI sends
// each as a plain string except the one carrying the moving cache breakpoint,
// which it wraps as one text block. The guard compares that documented
// equivalence and nothing else; this holds the raw wire to exactly that.
test("#4324 the production model's breakpoint carrier is the only encoding difference the guard accepts", () => {
  const seen = { "same-turn": 0, resume: 0 };
  for (const capture of Object.values(captures))
    for (const [a, b] of pairs(capture)) {
      expect(body(a).model, "PRODUCTION_MODEL_ON_WIRE").toBe(DEFAULT_PROFILES[0]!.model);
      const before = sentMessages(a),
        after = sentMessages(b);
      for (const [index, sent] of before.entries()) {
        const resent = after[index];
        if (bytes(sent) === bytes(resent)) continue;
        // Breakpoints may move (the existing rule); strip them before judging the encoding.
        if (
          bytes(withoutMessageCacheControls([sent])) ===
          bytes(withoutMessageCacheControls([resent]))
        )
          continue;
        expect(sent.role, "ONLY_A_SYSTEM_MESSAGE_CHANGES_ENCODING").toBe("system");
        expect(sent.content).toEqual([
          { type: "text", text: expect.any(String), cache_control: expect.anything() },
        ]);
        expect(resent, "EXACT_CARRIER_TO_STRING_ONLY").toEqual({
          ...sent,
          content: sent.content[0].text,
        });
        seen[a.turn === b.turn ? "same-turn" : "resume"]++;
      }
    }
  console.log("4324_WORKER_PATH_CARRIER_TRANSITIONS", JSON.stringify(seen));
  // The equivalence is exercised on the real worker path in both scopes, and
  // every strict prefix test above passes across those transitions.
  expect(seen["same-turn"], "WORKER_PATH_CARRIER_WITHIN_TURN").toBeGreaterThan(0);
  expect(seen.resume, "WORKER_PATH_CARRIER_ON_RESUME").toBeGreaterThan(0);
});

test("the guard's string equivalence is one non-empty text block with the same text, and nothing wider", () => {
  const reply = { role: "assistant", content: [{ type: "text", text: "Odysseus answers." }] };
  const exchange = (items: unknown[]): Exchange => ({
    turn: 0,
    path: "/v1/messages",
    main: true,
    raw: JSON.stringify({ messages: items }),
    answer: reply,
  });
  const carrier = {
    role: "system",
    content: [{ type: "text", text: "Ithaca", cache_control: { type: "ephemeral" } }],
  };
  const pair = (resent: unknown): [Exchange, Exchange] => [
    exchange([carrier]),
    exchange([resent, reply, { role: "user", content: "Penelope asks." }]),
  ];
  expect(
    () => history(...pair({ role: "system", content: "Ithaca" })),
    "STRING_EQUALS_ONE_TEXT_BLOCK",
  ).not.toThrow();
  for (const [label, resent] of [
    ["changed text", { role: "system", content: "Ithaka" }],
    ["another role", { role: "user", content: "Ithaca" }],
    [
      "two blocks",
      {
        role: "system",
        content: [
          { type: "text", text: "Itha" },
          { type: "text", text: "ca" },
        ],
      },
    ],
    ["extra field", { role: "system", content: [{ type: "text", text: "Ithaca", citations: [] }] }],
  ] as const)
    expect(() => history(...pair(resent)), `STRICT_${label}`).toThrow("messages turn 0 -> 0"); // Text blocks are never empty, so an empty string has no block form.
  expect(
    canonicalMessageContent([{ role: "system", content: "" }]),
    "EMPTY_STRING_STAYS_AS_SENT",
  ).toEqual([{ role: "system", content: "" }]);
});

test("google session retained before read approvals keeps its earlier append byte-identical", () => {
  const capture = captures.retained_read!;
  identicalSystemPromptOptions(capture.appends, "GOOGLE_RETAINED_READ_OPTION");
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "GOOGLE_RETAINED_READ_TOOLS");
    identical(system(a), system(b), "GOOGLE_RETAINED_READ_SYSTEM");
    history(a, b);
  }
  for (const exchange of main(capture)) {
    expect(JSON.stringify(system(exchange)), "GOOGLE_RETAINED_READ_OLD_TEXT").toContain(
      "`gog`, `curl` and WebFetch cannot act as the user on Google.",
    );
    expect(JSON.stringify(system(exchange)), "GOOGLE_RETAINED_READ_NO_NEW_TEXT").not.toContain(
      "A read may wait for the owner's approval.",
    );
  }
});

// #5268: the record that names a read's mail on its card is display data. The
// same hosted turns, searching Gmail and then reading what that search
// returned through the production bridge, Google host and approval handler,
// send the provider the same bytes with and without it, and hand the SDK the
// same system prompt.
test("Claude Gmail reads send the provider the same bytes with and without the record that names their mail (#5268)", () => {
  const named = captures.gmail_named!,
    unnamed = captures.gmail_unnamed!;
  expect(
    named.gmail!.cards.map((card) => card.item),
    "GMAIL_CARDS_NAMED: the record is there to leak",
  ).toEqual(GMAIL_NAMED_CARDS);
  expect(
    unnamed.gmail!.cards.map((card) => card.item),
    "without the record no card names anything",
  ).toEqual([null, null, null]);
  // #5288's recorded data is present too: each card names the step that caused it, in both runs.
  for (const capture of [named, unnamed])
    expect(
      capture.gmail!.cards.map((card) => card.sourceToolUseId),
      "GMAIL_CARDS_CARRY_SOURCE_IDS",
    ).toEqual([0, 1, 2].map((turn) => `toolu_odysseus_${turn}`));
  // A search asks for the label list alongside it (`search`, `packages/ui-server/src/google/host.ts`),
  // so those two calls reach the fake server in either order. Compare the calls, not their order.
  const sorted = (calls: string[]) => [...calls].sort();
  expect(sorted(unnamed.gmail!.calls), "both runs asked Google exactly the same").toEqual(
    sorted(named.gmail!.calls),
  );
  expect(
    main(named).map((e) => e.turn),
    "every turn calls Gmail and reads its result",
  ).toEqual([0, 0, 1, 1, 2, 2]);
  for (const exchange of main(named).filter((_, index) => index % 2 === 1)) {
    expect(exchange.raw, "GMAIL_RESULT_RETURNED").toContain('\\"ok\\":true');
    expect(exchange.raw).not.toContain('"is_error":true');
  }
  sameProviderRequests(unnamed, named, "GMAIL_PROVIDER_BYTES_IDENTICAL");
  identical(unnamed.appends, named.appends, "GMAIL_SDK_SYSTEM_PROMPT_IDENTICAL");
  for (const capture of [named, unnamed])
    for (const [a, b] of pairs(capture)) {
      providerTools(a, b, "GMAIL_TOOLS_STABLE");
      identical(system(a), system(b), "GMAIL_SYSTEM_STABLE");
      history(a, b);
    }
  expect(
    named.exchanges.map((e) => e.raw).join("\n"),
    "GMAIL_DISPLAY_NAME_NOT_PROVIDER: only the record holds it",
  ).not.toContain("Telemachus");
});

// #5127: the same hosted turns run under the real training gate. The first
// Gmail read shows Brain's training warning naming this backend's provider and
// the account, before Google's own read card and before any result reaches the
// model. Proceed is recorded once; the later reads of the same provider and
// account run without another warning.
test("Claude's first Gmail read waits for the owner's training confirmation, recorded once per provider and account (#5127)", () => {
  for (const capture of [captures.gmail_named!, captures.gmail_unnamed!]) {
    expect(capture.gmail!.order, "TRAINING_WARNING_BEFORE_ANY_READ").toEqual([
      "training",
      "read",
      "read",
      "read",
    ]);
    expect(capture.gmail!.warnings, "TRAINING_WARNING_NAMES_RECIPIENT").toEqual([
      {
        recipient: expect.objectContaining({ kind: "model", backend: "claude" }),
        account: "odysseus@example.com",
      },
    ]);
    // The recipient is what the turn's relay reported (#5550): exactly the capture server it forwards to, and the
    // class of the profile's own API key the relay holds.
    expect(capture.receiver, "the capture server listens on loopback").toMatch(
      /^http:\/\/127\.0\.0\.1:\d+$/,
    );
    expect(capture.gmail!.warnings[0]!.recipient, "TRAINING_RECIPIENT_IS_RELAY_ORIGIN").toEqual({
      kind: "model",
      backend: "claude",
      origin: capture.receiver,
      billing: "api",
      vendor: null,
    });
    expect(
      capture.gmail!.confirmations.map((c) => [c.recipient, c.account]),
      "TRAINING_CONFIRMATION_RECORDED",
    ).toEqual([[capture.gmail!.warnings[0]!.recipient, "odysseus@example.com"]]);
  }
});

// #5288: real runtime calls carry changing host-only source ids. A denial
// between successful reads changes only the new result, never the prefix.
test("Claude Gmail calls keep source ids out of results and preserve provider history", () => {
  const capture = captures.google!;
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(
    main(capture).map((exchange) => exchange.turn),
    "GOOGLE_EVERY_TURN_CALLS",
  ).toEqual([0, 0, 1, 1, 2, 2]);
  expect(capture.calls, "GOOGLE_RUNTIME_CALL_CORRELATION").toEqual(
    [0, 1, 2].map((turn) => ({
      call: { tool: "brain_google_gmail_search", input: { query: "loom", view: "structured" } },
      sourceToolUseId: `toolu_odysseus_${turn}`,
    })),
  );
  expect(capture.rosters, "GOOGLE_ASSEMBLED_ROSTER_STABLE").toEqual([
    capture.rosters![0],
    capture.rosters![0],
    capture.rosters![0],
  ]);
  expect(capture.rosters![0]).toMatch(/^[a-f0-9]{64}$/);
  identicalSystemPromptOptions(capture.appends, "GOOGLE_SYSTEM_OPTION_STABLE");
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "GOOGLE_TOOLS_STABLE");
    identical(system(a), system(b), "GOOGLE_SYSTEM_STABLE");
    history(a, b);
  }
  for (const exchange of main(capture).filter((_, index) => index % 2 === 1)) {
    const results = messages(exchange)
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block.type === "tool_result")
      .map((block) => block.content);
    // Exact result bytes, including every earlier result on resume: no
    // sourceToolUseId field or call id may be inserted into the host answer.
    // The CLI sends successful MCP results as blocks and errors as strings.
    expect(results, "GOOGLE_RESULTS_UNCHANGED").toEqual(
      GOOGLE_HISTORY_RESULTS.slice(0, exchange.turn + 1).map((result) =>
        result.ok ? [{ type: "text", text: JSON.stringify(result) }] : JSON.stringify(result),
      ),
    );
  }
});

// #4306: first-party bridged tool search through the real managed Claude
// worker, loopback inference relay, and sandboxed brain MCP forwarder.
test("#4306 managed Claude worker relay keeps inline reads and bridge tools, defers brain_graph, and preserves prefix across discovery and resume", () => {
  const capture = captures.discovery!;
  const exchanges = main(capture);
  expect(capture.sessions, "WORKER_RELAY_THREE_RESUMED_TURNS").toHaveLength(3);
  expect(new Set(capture.sessions).size, "WORKER_RELAY_SINGLE_SESSION").toBe(1);
  expect(
    exchanges.map((exchange) => exchange.turn),
    "WORKER_RELAY_DISCOVERY_READ_AND_TWO_RESUMES",
  ).toEqual([0, 0, 0, 1, 2]);
  expect(exchanges.every((exchange) => exchange.path === "/v1/messages")).toBe(true);
  expect(capture.qualification!.brainBridgeInventory, "WORKER_RELAY_CORE_ONLY_INVENTORY").toBe(
    "core-only",
  );
  expect(
    Number(capture.qualification!.workerLaunches),
    "WORKER_RELAY_REAL_MANAGED_WORKERS_STARTED",
  ).toBe(6);
  const first = body(exchanges[0]!),
    second = body(exchanges[1]!);
  expect(first.model, "WORKER_RELAY_PRODUCTION_MODEL").toBe(DEFAULT_PROFILES[0]!.model);
  expect(
    first.tools.some((tool: any) => tool.name === "ToolSearch"),
    "WORKER_RELAY_TOOL_SEARCH_PRESENT",
  ).toBe(true);
  const coreReads = [
    "brain_context",
    "brain_list",
    "brain_read",
    "brain_read_many",
    "brain_search",
  ].map((name) => `mcp__brain__${name}`);
  expect(
    first.tools
      .filter((tool: any) => tool.name.startsWith("mcp__brain__"))
      .map((tool: any) => tool.name)
      .sort(),
    "WORKER_RELAY_FIVE_CORE_READS_ONLY_INITIALLY",
  ).toEqual(coreReads);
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
    "brain_google_gmail_search",
    "brain_google_gmail_read",
    "brain_google_gmail_modify",
    "brain_google_gmail_draft",
    "brain_google_gmail_send",
    "brain_google_gmail_trash",
    "read_attachment",
    "brain_add",
    "brain_update",
    "brain_archive",
    "write_file",
    "edit_file",
    "apply_staged_changes",
    "brain_read_base",
  ]
    .map((name) => `mcp__brain-ui__${name}`)
    .sort();
  expect(
    first.tools
      .filter((tool: any) => tool.name.startsWith("mcp__brain-ui__"))
      .map((tool: any) => tool.name)
      .sort(),
    "WORKER_RELAY_EVERY_HOST_BRIDGE_TOOL_INLINE",
  ).toEqual(hostTools);
  for (const name of [...coreReads, ...hostTools]) {
    const definition = first.tools.find((tool: any) => tool.name === name);
    expect(definition, `WORKER_RELAY_INLINE_DEFINITION_${name}`).toBeDefined();
    expect(definition.defer_loading, `WORKER_RELAY_NOT_DEFERRED_${name}`).not.toBe(true);
  }
  const prior = new Set(first.tools.map((tool: any) => tool.name));
  const added = second.tools.filter((tool: any) => !prior.has(tool.name));
  expect(
    added.map((tool: any) => ({ name: tool.name, defer_loading: tool.defer_loading })),
    "WORKER_RELAY_ONLY_DEFERRED_GRAPH_ADDED",
  ).toEqual([{ name: "mcp__brain__brain_graph", defer_loading: true }]);
  expect(
    discoveredToolNames(exchanges[0]!, exchanges[1]!),
    "WORKER_RELAY_GRAPH_REFERENCED_BY_TOOL_SEARCH",
  ).toEqual(["mcp__brain__brain_graph"]);
  const forwardedRead = JSON.stringify(newest(exchanges[2]!));
  expect(forwardedRead, "WORKER_RELAY_FORWARDED_CORE_READ_SUCCEEDS").toContain(
    "Odysseus repairs the raft.",
  );
  expect(forwardedRead, "WORKER_RELAY_FORWARDED_CORE_READ_NOT_ERROR").not.toContain(
    '"is_error":true',
  );
  for (const [a, b] of pairs(capture)) {
    providerTools(a, b, "WORKER_RELAY_PROVIDER_TOOLS");
    identical(system(a), system(b), "WORKER_RELAY_SYSTEM_STABLE");
    history(a, b);
  }
  identicalSystemPromptOptions(capture.appends, "WORKER_RELAY_SYSTEM_OPTION_STABLE");
  noInternalNotes(capture);
});

test("#4306 providerTools enforces referenced deferred discovery and prior byte/order rules", () => {
  const baseTools = [
    { name: "Read", description: "read" },
    { name: "mcp__brain__brain_read", description: "brain read" },
  ];
  const graph = { name: "mcp__brain__brain_graph", description: "graph", defer_loading: true };
  const searchCall = {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "toolu_search",
        name: "ToolSearch",
        input: { query: "select:mcp__brain__brain_graph" },
      },
    ],
  };
  const searchResult = {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_search",
        content: [{ type: "tool_reference", tool_name: "mcp__brain__brain_graph" }],
      },
    ],
  };
  const before: Exchange = {
    turn: 0,
    path: "/v1/messages",
    main: true,
    raw: JSON.stringify({
      tools: baseTools,
      messages: [{ role: "user", content: "Odysseus asks." }],
    }),
    answer: searchCall,
  };
  const nextWith = (tools: unknown[]): Exchange => ({
    turn: 0,
    path: "/v1/messages",
    main: true,
    raw: JSON.stringify({
      tools,
      messages: [{ role: "user", content: "Odysseus asks." }, searchCall, searchResult],
    }),
    answer: { role: "assistant", content: [{ type: "text", text: "Done." }] },
  });
  // Referenced deferred insertion (at any position) preserving prior bytes and relative order passes.
  expect(() =>
    providerTools(
      before,
      nextWith([baseTools[0], graph, baseTools[1]]),
      "REFERENCED_DEFERRED_INSERTION",
    ),
  ).not.toThrow();
  // Unreferenced extra tool fails.
  expect(() =>
    providerTools(
      before,
      nextWith([
        ...baseTools,
        graph,
        { name: "mcp__brain__brain_stats", description: "stats", defer_loading: true },
      ]),
      "UNREFERENCED_EXTRA_TOOL",
    ),
  ).toThrow();
  // Non-deferred discovered tool fails.
  expect(() =>
    providerTools(
      before,
      nextWith([...baseTools, { ...graph, defer_loading: false }]),
      "NON_DEFERRED_DISCOVERED_TOOL",
    ),
  ).toThrow();
  // Reordered prior tools fail.
  expect(() =>
    providerTools(before, nextWith([baseTools[1], baseTools[0], graph]), "REORDERED_PRIOR_TOOLS"),
  ).toThrow();
  // Edited prior tool fails.
  expect(() =>
    providerTools(
      before,
      nextWith([{ ...baseTools[0], description: "changed" }, baseTools[1], graph]),
      "EDITED_PRIOR_TOOL",
    ),
  ).toThrow();
  // Removed prior tool fails.
  expect(() =>
    providerTools(before, nextWith([baseTools[0], graph]), "REMOVED_PRIOR_TOOL"),
  ).toThrow();
});

// #5612 item 18 (#5547): a chat that holds Google results, through the real Claude runtime. Turn 0 reads Gmail under a
// fresh confirmation; withdrawn, turn 1 is warned before its first model request and proceeds; withdrawn again, turn 2
// runs with no owner's client to warn and is refused before anything reaches the provider. The warning and the
// refusal add nothing to what the provider received: every request still carries every earlier one, byte for byte.
test("Claude warns before inference in a chat that holds Google results, and refuses an unattended turn before the provider", () => {
  const capture = captures[RETAINED_GMAIL_SCENARIO]!;
  expect(capture.sessions, "RETAINED_TWO_TURNS_RAN").toHaveLength(2);
  expect(new Set(capture.sessions).size, "RETAINED_ONE_SESSION").toBe(1);
  expect(capture.gmail!.warningTools, "RETAINED_WARNS_BEFORE_INFERENCE").toEqual([
    "mcp__brain-ui__brain_google_gmail_search",
    "google_retained_history",
  ]);
  expect(capture.gmail!.order, "RETAINED_WARNING_BEFORE_THE_TURNS_READ").toEqual([
    "training",
    "read",
    "training",
    "read",
  ]);
  expect(
    main(capture).map((exchange) => exchange.turn),
    "RETAINED_UNATTENDED_SENDS_NOTHING",
  ).toEqual([0, 0, 1, 1]);
  for (const [a, b] of pairs(capture)) history(a, b);
  expect(capture.gmail!.confirmations, "RETAINED_UNATTENDED_RECORDS_NOTHING").toEqual([]);
  expect(capture.refused, "RETAINED_UNATTENDED_REFUSED").toMatchObject({
    type: "result",
    outcome: "error",
  });
  // #5612 item 17: the turn says why, in the reviewed words every such refusal shares.
  expect(
    (capture.refused as { failure?: unknown }).failure,
    "RETAINED_UNATTENDED_SAYS_WHY",
  ).toEqual({
    errorClass: "host_refused",
    status: 403,
    message:
      "The host refused this model request. This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat.",
  });
});
