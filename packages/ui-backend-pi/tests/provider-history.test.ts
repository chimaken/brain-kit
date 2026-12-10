import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  body,
  captureOffline,
  history,
  identical,
  main,
  messages,
  noInternalNotes,
  pairs,
  sameProviderRequests,
  system,
  type Captures,
  type Exchange,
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
  "promotion",
  "datatree",
  "safety",
  "budget",
  "retained",
  "retained_read",
];
/**
 * #5550: a resumed session whose pinned profile left the roster before its next turn. #5573: an Anthropic login
 * profile, and a resumed Codex session.
 */
const RESUME_SCENARIOS = ["gmail_resume", "gmail_anthropic_login", "gmail_codex_resume"];

let captures: Captures;
beforeAll(async () => {
  captures = await captureOffline(join(import.meta.dir, "fixtures/provider-history-probe.ts"));
}, 180_000);

test("Pi captures three real resumed interactive turns and a tool result through Responses", () => {
  expect(Object.keys(captures).sort(), "EVERY_SHARED_SCENARIO_CAPTURED").toEqual(
    [
      ...TOOL_SCENARIOS,
      ...PLAIN_SCENARIOS,
      ...GMAIL_SCENARIOS,
      RETAINED_GMAIL_SCENARIO,
      ...RESUME_SCENARIOS,
    ].sort(),
  );
  for (const [name, capture] of Object.entries(captures)) {
    if (
      TOOL_SCENARIOS.includes(name) ||
      GMAIL_SCENARIOS.includes(name) ||
      name === RETAINED_GMAIL_SCENARIO ||
      RESUME_SCENARIOS.includes(name)
    )
      continue;
    expect(capture.sessions).toHaveLength(3);
    expect(new Set(capture.sessions).size).toBe(1);
    expect(main(capture).map((e) => e.turn)).toEqual([0, 0, 1, 2]);
    expect(
      main(capture)
        .map((e) => e.path)
        .filter((path) => path !== "/v1/responses"),
    ).toEqual([]);
    expect(main(capture)[1]!.raw).toContain('"function_call_output"');
    if (name !== "promotion") expect(main(capture)[1]!.raw).toContain("Odysseus repairs the raft.");
  }
  expect(captures.budget!.budgets).toHaveLength(3);
  expect(captures.budget!.budgets![1]).not.toEqual(captures.budget!.budgets![0]);
});
/**
 * A request's tool list. Pi 1.8.0 (#5643) declares a Codex request's tools in its first
 * `additional_tools` input item rather than a top-level `tools` array; every other request
 * keeps the array. Undefined when neither is there, so a check over it fails.
 */
function toolsOf(exchange: Exchange): unknown {
  const request = body(exchange);
  if (Array.isArray(request.tools)) return request.tools;
  return (request.input as { type?: string; tools?: unknown }[] | undefined)?.find(
    (item) => item.type === "additional_tools",
  )?.tools;
}
test("Pi typed tools stay byte-identical across repository and device changes", () => {
  for (const capture of Object.values(captures))
    for (const [a, b] of pairs(capture)) identical(toolsOf(a), toolsOf(b), "tools");
});
test("Pi tool round trips preserve the complete prefix even in known-break scenarios", () => {
  for (const capture of Object.values(captures))
    for (const [a, b] of pairs(capture))
      if (a.turn === b.turn) {
        identical(toolsOf(a), toolsOf(b), "tools within turn");
        identical(system(a), system(b), "system within turn");
        history(a, b);
      }
});
test("Pi stable system stays byte-identical on resume and repository changes", () => {
  for (const name of ["control", "repository", "promotion", "datatree"])
    for (const [a, b] of pairs(captures[name]!)) identical(system(a), system(b), `system ${name}`);
});
test("Pi ordinary messages retain every previous request and scripted answer", () => {
  for (const name of ["control", "repository", "facts", "budget", "datatree"])
    for (const [a, b] of pairs(captures[name]!)) history(a, b);
});
// The fixed system brief names the host GitHub tools on every request
// (#3799); the identity guards above hold its bytes across turns.
test("Pi fixed system names the host GitHub tools on every request", () => {
  for (const name of ["control", "repository", "promotion", "datatree"])
    for (const exchange of main(captures[name]!)) {
      const text = JSON.stringify(system(exchange));
      expect(text, `GITHUB_TOOLS_NOTE_IN_SYSTEM ${name}`).toContain("`brain_github_issue_read`");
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
test("Pi lists the host Gmail tools on every request and the fixed system names them", () => {
  for (const [name, capture] of Object.entries(captures))
    for (const exchange of main(capture)) {
      const names = (toolsOf(exchange) as { name: string }[]).map((tool) => tool.name);
      expect(
        GMAIL_TOOLS.filter((tool) => !names.includes(tool)),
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
      expect(text, `GMAIL_TOOLS_NOTE_NAMES ${name}`).toContain("`brain_google_gmail_search`");
    }
});
// A session retained before the Gmail tools existed keeps its append byte for
// byte (#4207): the tools join its roster, the brief that names them does not
// join its system, and nothing earlier in its history moves.
test("a Pi session retained before the Gmail tools keeps its append and gains only the tools", () => {
  const capture = captures.retained!;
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
});
test("Pi requests contain no internal budget notes at the backend boundary", () => {
  for (const [name, capture] of Object.entries(captures))
    if (name !== "budget") noInternalNotes(capture);
});
test("Pi hosted requests contain no internal budget notes (#2051)", () => {
  noInternalNotes(captures.budget!);
});
test("Pi system stays identical across device and sandbox changes (#2047)", () => {
  for (const [a, b] of pairs(captures.facts!)) identical(system(a), system(b), "system facts");
});
test("Pi hosted system stays identical across ambient changes (#2047)", () => {
  for (const [a, b] of pairs(captures.budget!)) identical(system(a), system(b), "system hosted");
});
test("Pi promoted answer remains the exact provider answer (#2049)", () => {
  for (const [a, b] of pairs(captures.promotion!)) history(a, b);
});
test("Pi voice is refused before inference (#2048)", () => {
  expect(captures.control!.voiceRefusal!.message).toContain("declares no voice tool posture");
  expect(captures.control!.voiceRefusal!.after).toBe(captures.control!.voiceRefusal!.before);
});

// #2432: the worktree tool crosses the real worker pipe and server permission
// route on every turn, while the host's lifecycle answer changes.
test("Pi reference tools dispatch to the host and keep tools, system and history stable across the worktree lifecycle", () => {
  const capture = captures.reference!;
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "REFERENCE_TOOLS_PI_TOOLS_STABLE");
    identical(system(a), system(b), "REFERENCE_TOOLS_PI_SYSTEM_STABLE");
  }
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(
    main(capture).map((e) => e.turn),
    "REFERENCE_TOOLS_PI_EVERY_TURN_CALLS",
  ).toEqual([0, 0, 1, 1, 2, 2]);
  expect(capture.calls, "REFERENCE_TOOLS_PI_HOST_RECEIVES_PARSED_INPUT").toEqual([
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
  for (const exchange of results) expect(exchange.raw).toContain('"function_call_output"');
  expect(results[1]!.raw, "REFERENCE_TOOLS_PI_NO_HANDLER_REFUSES").toContain(
    "no available host handler",
  );
  expect(main(capture)[5]!.raw).toContain('\\"state\\":\\"released\\"');
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "REFERENCE_TOOLS_PI_TOOLS_STABLE");
    identical(system(a), system(b), "REFERENCE_TOOLS_PI_SYSTEM_STABLE");
    history(a, b);
  }
  expect(body(main(capture)[0]!).tools.map((tool: { name: string }) => tool.name)).toEqual(
    expect.arrayContaining(["reference_source", "reference_worktree"]),
  );
});

// #2751: every lifecycle step reaches the host through the worker pipe, including a
// successful renewal, and the shared source the host reports moves and then goes
// stale between turns. Only the newest tool result differs.
for (const [name, tool, label] of [
  ["renewal", "reference_worktree", "RENEWAL"],
  ["freshness", "reference_source", "FRESHNESS"],
] as const) {
  test(`Pi reference ${name} keeps tools, system and history stable while each turn's result changes`, () => {
    const capture = captures[name]!;
    expect(capture.sessions).toHaveLength(3);
    expect(new Set(capture.sessions).size).toBe(1);
    expect(
      main(capture).map((e) => e.turn),
      `REFERENCE_${label}_PI_EVERY_TURN_CALLS`,
    ).toEqual([0, 0, 1, 1, 2, 2]);
    expect(
      (capture.calls as { tool: string }[]).map((call) => call.tool),
      `REFERENCE_${label}_PI_HOST_ANSWERS_EVERY_TURN`,
    ).toEqual([tool, tool, tool]);
    const results = main(capture)
      .filter((_, index) => index % 2 === 1)
      .map((exchange) => exchange.raw);
    for (const raw of results) expect(raw).toContain('"function_call_output"');
    // The newest input item of each request carries that turn's tool result.
    const latest = main(capture)
      .filter((_, index) => index % 2 === 1)
      .map((exchange) => JSON.stringify(body(exchange).input.at(-1)));
    expect(
      latest.map(
        (text) => text.includes("no available host handler") || text.includes('\\"ok\\":false'),
      ),
      `REFERENCE_${label}_PI_EVERY_RESULT_SUCCEEDS`,
    ).toEqual([false, false, false]);
    if (name === "renewal")
      expect(
        latest.map((text) => /\\"action\\":\\"(\w+)\\"/.exec(text)?.[1]),
        "REFERENCE_RENEWAL_PI_LIFECYCLE_RESULTS",
      ).toEqual(["request", "renew", "release"]);
    else
      expect(
        latest.map((text) => [
          /\\"freshness\\":\\"(\w+)\\"/.exec(text)?.[1],
          /\\"commit\\":\\"(\w)/.exec(text)?.[1],
        ]),
        "REFERENCE_FRESHNESS_PI_SOURCE_RESULTS",
      ).toEqual([
        ["fresh", "1"],
        ["fresh", "2"],
        ["stale", "2"],
      ]);
    for (const [a, b] of pairs(capture)) {
      identical(body(a).tools, body(b).tools, `REFERENCE_${label}_PI_TOOLS_STABLE`);
      identical(system(a), system(b), `REFERENCE_${label}_PI_SYSTEM_STABLE`);
      history(a, b);
    }
  });
}

// #3108: external compute runs on the host through the worker pipe. Across a
// turn with compute, a turn whose host has none, and a turn whose job changed,
// the tools, system prompt and earlier history stay byte-identical.
test("Pi compute tools keep tools, system and history stable across enabled, disabled and changing results", () => {
  const capture = captures.compute!;
  expect(capture.sessions).toHaveLength(3);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(
    main(capture).map((e) => e.turn),
    "COMPUTE_PI_EVERY_TURN_CALLS",
  ).toEqual([0, 0, 1, 1, 2, 2]);
  expect(capture.calls, "COMPUTE_PI_HOST_RECEIVES_PARSED_INPUT").toEqual([
    expect.objectContaining({
      tool: "brain_compute_status",
      input: { job: "cj_ithaca" },
      toolUseId: expect.stringContaining("call_odysseus_0"),
    }),
    expect.objectContaining({
      tool: "brain_compute_status",
      input: { job: "cj_ithaca" },
      toolUseId: expect.stringContaining("call_odysseus_2"),
    }),
  ]);
  const results = main(capture).filter((_, index) => index % 2 === 1);
  for (const exchange of results) expect(exchange.raw).toContain('"function_call_output"');
  expect(results[1]!.raw, "COMPUTE_PI_DISABLED_TURN_REFUSES").toContain(
    "no available host handler",
  );
  expect(results[2]!.raw, "COMPUTE_PI_RESULTS_CHANGE").toContain('\\"state\\":\\"succeeded\\"');
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "COMPUTE_PI_TOOLS_STABLE");
    identical(system(a), system(b), "COMPUTE_PI_SYSTEM_STABLE");
    history(a, b);
  }
  expect(
    body(main(capture)[0]!).tools.map((tool: { name: string }) => tool.name),
    "COMPUTE_PI_HOST_TOOLS_PRESENT",
  ).toEqual(expect.arrayContaining(["brain_compute_run", "brain_compute_collect"]));
});

// Actual installed runtime: the host receives the backend's model-call id,
// while read content changes without rewriting tools, system or prior input.
test("Pi immutable reference reads carry actual call identity and preserve provider history", () => {
  const capture = captures.immutable!;
  expect(main(capture).map((e) => e.turn)).toEqual([0, 0, 1, 1, 2, 2]);
  expect(capture.calls).toEqual(
    [0, 1, 2].map((turn) =>
      expect.objectContaining({
        tool: "reference_read",
        toolCallId: expect.stringContaining(`call_odysseus_${turn}`),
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
    JSON.stringify(messages(exchanges.at(-1)!).at(-1)),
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
  expect(JSON.stringify(messages(changed).at(-1)), "CHANGE_MODE_IN_NEW_TAIL").toContain(
    "is writable: clone, fetch and commit",
  );
  const inspect = main(capture).find((exchange) => exchange.turn === 2)!;
  expect(JSON.stringify(messages(inspect).at(-1)), "INSPECT_MODE_RETURNS_IN_NEW_TAIL").toContain(
    "code-changes switch",
  );
});

test("google session retained before read approvals keeps its earlier append byte-identical", () => {
  const capture = captures.retained_read!;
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
// send the provider the same bytes with and without it.
test("Pi Gmail reads send the provider the same bytes with and without the record that names their mail (#5268)", () => {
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
    ).toEqual([0, 1, 2].map((turn) => expect.stringContaining(`call_odysseus_${turn}`)));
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
  for (const exchange of main(named).filter((_, index) => index % 2 === 1))
    expect(exchange.raw, "GMAIL_RESULT_RETURNED").toContain('\\"ok\\":true');
  sameProviderRequests(unnamed, named, "GMAIL_PROVIDER_BYTES_IDENTICAL");
  for (const capture of [named, unnamed])
    for (const [a, b] of pairs(capture)) {
      identical(body(a).tools, body(b).tools, "GMAIL_TOOLS_STABLE");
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
test("Pi's first Gmail read waits for the owner's training confirmation, recorded once per provider and account (#5127)", () => {
  for (const capture of [captures.gmail_named!, captures.gmail_unnamed!]) {
    expect(capture.gmail!.order, "TRAINING_WARNING_BEFORE_ANY_READ").toEqual([
      "training",
      "read",
      "read",
      "read",
    ]);
    expect(capture.gmail!.warnings, "TRAINING_WARNING_NAMES_RECIPIENT").toEqual([
      {
        recipient: expect.objectContaining({ kind: "model", backend: "pi" }),
        account: "odysseus@example.com",
      },
    ]);
    // The recipient is what the turn's relay reported (#5550): exactly the capture server it forwards to, and the
    // class of the API key it holds there.
    expect(capture.receiver, "the capture server listens on loopback").toMatch(
      /^http:\/\/127\.0\.0\.1:\d+$/,
    );
    expect(capture.gmail!.warnings[0]!.recipient, "TRAINING_RECIPIENT_IS_RELAY_ORIGIN").toEqual({
      kind: "model",
      backend: "pi",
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

// #5550: a resumed pi session runs its saved model, whatever profile its turn names. Its pin dropped, the turn
// names the backend's first profile, a Codex login that pi classifies as a subscription; the training recipient
// names what the turn's relay sends to instead, the saved openai model on its API key.
test("a resumed Pi session's training recipient names the saved model it runs, not the profile its turn names (#5550)", () => {
  const capture = captures.gmail_resume!;
  expect(capture.sessions, "the second turn resumed the first one's session").toHaveLength(2);
  expect(new Set(capture.sessions).size).toBe(1);
  expect(
    main(capture).map((exchange) => [exchange.turn, body(exchange).model]),
    "PI_RESUME_RUNS_SAVED_MODEL",
  ).toEqual([
    [0, "gpt-4o-mini"],
    [0, "gpt-4o-mini"],
    [1, "gpt-4o-mini"],
    [1, "gpt-4o-mini"],
  ]);
  expect(capture.gmail!.warnings, "TRAINING_RESUME_NAMES_WHAT_RUNS").toEqual([
    {
      recipient: {
        kind: "model",
        backend: "pi",
        origin: capture.receiver,
        billing: "api",
        vendor: null,
      },
      account: "odysseus@example.com",
    },
  ]);
  expect(capture.gmail!.order, "the resumed turn's read needs no second warning").toEqual([
    "training",
    "read",
    "read",
  ]);
  expect(
    capture.gmail!.confirmations.map((c) => c.recipient),
    "TRAINING_RESUME_ONE_CONFIRMATION",
  ).toEqual([capture.gmail!.warnings[0]!.recipient]);
});

// #5573: pi's own profile classification calls an Anthropic login api, and a resumed session's admission names
// no profile. Neither is what the relay sends: a login in both, so the recipient is a subscription in both and
// the session's first confirmation covers its resumed turn.
test("a Pi login's training recipient is the login the relay sends: an Anthropic login profile and a resumed Codex session (#5573)", () => {
  for (const [name, model] of [
    ["gmail_anthropic_login", "claude-haiku-4-5"],
    ["gmail_codex_resume", "gpt-5.6-luna"],
  ] as const) {
    const capture = captures[name]!;
    expect(
      capture.sessions,
      `${name}: the second turn resumed the first one's session`,
    ).toHaveLength(2);
    expect(new Set(capture.sessions).size).toBe(1);
    expect(
      main(capture).map((exchange) => [exchange.turn, body(exchange).model]),
      `${name}: the login's model ran every request`,
    ).toEqual([
      [0, model],
      [0, model],
      [1, model],
      [1, model],
    ]);
    expect(capture.gmail!.warnings, `TRAINING_LOGIN_RECIPIENT_IS_SUBSCRIPTION ${name}`).toEqual([
      {
        recipient: {
          kind: "model",
          backend: "pi",
          origin: capture.receiver,
          billing: "subscription",
          vendor: null,
        },
        account: "odysseus@example.com",
      },
    ]);
    expect(
      capture.gmail!.order,
      `${name}: the resumed turn's read needs no second warning`,
    ).toEqual(["training", "read", "read"]);
  }
});

// #5288: real runtime calls carry changing host-only source ids. A denial
// between successful reads changes only the new result, never the prefix.
test("Pi Gmail calls keep source ids out of results and preserve provider history", () => {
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
      sourceToolUseId: expect.stringContaining(`call_odysseus_${turn}`),
    })),
  );
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "GOOGLE_TOOLS_STABLE");
    identical(system(a), system(b), "GOOGLE_SYSTEM_STABLE");
    history(a, b);
  }
  for (const exchange of main(capture).filter((_, index) => index % 2 === 1)) {
    const results = messages(exchange)
      .filter((item) => item.type === "function_call_output")
      .map((item) => item.output);
    // Exact result bytes, including every earlier result on resume: no
    // sourceToolUseId field or call id may be inserted into the host answer.
    expect(results, "GOOGLE_RESULTS_UNCHANGED").toEqual(
      GOOGLE_HISTORY_RESULTS.slice(0, exchange.turn + 1).map((result) => JSON.stringify(result)),
    );
  }
});

// #5612 item 18 (#5547): a chat that holds Google results, through the real Pi runtime. Turn 0 reads Gmail under a
// fresh confirmation; withdrawn, turn 1 is warned before its first model request and proceeds; withdrawn again, turn 2
// runs with no owner's client to warn and is refused before anything reaches the provider. The warning and the
// refusal add nothing to what the provider received: every request still carries every earlier one, byte for byte.
test("Pi warns before inference in a chat that holds Google results, and refuses an unattended turn before the provider", () => {
  const capture = captures[RETAINED_GMAIL_SCENARIO]!;
  expect(capture.sessions, "RETAINED_TWO_TURNS_RAN").toHaveLength(2);
  expect(new Set(capture.sessions).size, "RETAINED_ONE_SESSION").toBe(1);
  expect(capture.gmail!.warningTools, "RETAINED_WARNS_BEFORE_INFERENCE").toEqual([
    "brain_google_gmail_search",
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
});
