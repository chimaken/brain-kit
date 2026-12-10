import { expect, test } from "bun:test";
import {
  githubWriteAllowance,
  parseGovernancePolicy,
  providerAllows,
  type EffectiveGovernancePolicy,
} from "../src/lib/governance-policy";

const parse = (yaml: string, body = "Odysseus keeps policy prose separate.\n") =>
  parseGovernancePolicy(Buffer.from(`---\nschema_version: 1\n${yaml}\n---\n${body}`));

test("strict policy schema refuses unknown keys at every depth, restricted profiles and tier A releases", () => {
  for (const yaml of [
    "unknown: true",
    "profiles: { voice: restricted }",
    "release: [.git/config]",
    "release: [.env.local]",
    "release: [brain.config.ts/child]",
    "release: [./brain.config.ts]",
    "protect: [../outside]",
    "protect: [/outside]",
    "budgets: { turn: { unknown: 1 } }",
    "scope: { max_tool_calls: -1 }",
    "providers: [{ paths: [me/**], allow: [anthropic], unknown: 1 }]",
  ]) {
    expect(parse(yaml).ok, `POLICY_STRICT_REFUSAL: ${yaml}`).toBe(false);
  }
  expect(
    parse("release: [.git/config]").errors.join(" "),
    "POLICY_TIER_A_RELEASE_REFUSED",
  ).toContain("tier B");
  expect(parse("release: [.claude/settings.json, brain.config.ts]").ok).toBe(true);
});

test("raw-byte hash identifies ignored prose while frontmatter alone defines semantics", () => {
  const first = parse("profiles: { interactive: strict }");
  const second = parse("profiles: { interactive: strict }", "The reader revised this rationale.\n");
  expect(first.ok).toBe(true);
  expect(first.effective).toEqual(second.effective);
  expect(first.content_hash).not.toBe(second.content_hash);
  expect(parse("profiles: { interactive: strict }").content_hash).toBe(first.content_hash);
});

test("mixed regex lists preserve valid order and reasons; entirely invalid lists refuse", () => {
  const mixed = parse(
    'commands:\n  deny:\n    - { pattern: "[", reason: "Broken" }\n    - { pattern: "^git push", reason: "Leaves the host" }',
  );
  expect(mixed.ok).toBe(true);
  expect(mixed.warnings.join(" ")).toContain("commands.deny[0]");
  expect(mixed.effective.commands.deny).toEqual([
    { pattern: "^git push", reason: "Leaves the host" },
  ]);
  expect(parse('commands: { confirm: [{ pattern: "[" }] }').ok).toBe(false);
  expect(parse("commands: { confirm: [] }").ok).toBe(true);
});

test("approved defaults and individual explicit overrides resolve without sibling enforcement", () => {
  const parsed = parse("budgets: { turn: { block_usd: 300 } }\nscope: { max_tool_calls: 700 }");
  expect(parsed.effective.budgets).toEqual({
    turn: { warn_usd: 100, block_usd: 300, block_tokens: 512_000_000 },
    session: { warn_usd: 2000, block_usd: 4000, block_tokens: 8_000_000_000 },
    day: { warn_usd: 2000, block_usd: 4000, block_tokens: 8_000_000_000 },
  });
  expect(parsed.effective.scope).toEqual({
    max_tool_calls: 700,
    max_minutes: 120,
    max_files_changed: 1000,
    max_bytes_written: 4 * 1024 ** 3,
  });
  expect(parsed.effective.profiles).toEqual({ interactive: "governed", voice: "governed" });
});

test("provider selectors intersect their allowlists and unknown recipients do not inherit direct-cost authority", () => {
  const parsed = parse(
    "providers: [{ paths: [me/**], allow: [anthropic, google] }, { types: [private], allow: [anthropic] }]",
  );
  expect(parsed.ok).toBe(true);
  expect(parsed.warnings.join(" ")).toContain("git history");
  expect(providerAllows(parsed.effective.providers, "me/identity.md", "private", "anthropic")).toBe(
    true,
  );
  expect(providerAllows(parsed.effective.providers, "me/identity.md", "private", "google")).toBe(
    false,
  );
  expect(providerAllows(parsed.effective.providers, "me/identity.md", "note", "google")).toBe(true);
  expect(providerAllows(parsed.effective.providers, "me/identity.md", "note", "direct")).toBe(
    false,
  );
  expect(providerAllows(parsed.effective.providers, "me/identity.md", "note", undefined)).toBe(
    false,
  );
  expect(providerAllows(parsed.effective.providers, "notes/voyage.md", "note", undefined)).toBe(
    true,
  );
});

const APIFY_DEFAULTS = {
  enabled: false,
  discovery: "ask" as const,
  actors: "ask" as const,
  actor_grants: [],
  limits: null,
};

test("Apify stays disabled unless the policy explicitly enables it, and its block is strict", () => {
  expect(parse("profiles: { interactive: governed }").effective.apify).toEqual(APIFY_DEFAULTS);
  expect(parse("apify: {}").effective.apify).toEqual(APIFY_DEFAULTS);
  expect(parse("apify: { enabled: false }").effective.apify).toEqual(APIFY_DEFAULTS);
  expect(parse("apify: { enabled: true }").effective.apify).toEqual({
    ...APIFY_DEFAULTS,
    enabled: true,
  });
  for (const yaml of [
    "apify: { enabled: yes-please }",
    "apify: { enabled: 1 }",
    "apify: { enabled: true, token: x }",
    "apify: true",
  ]) {
    const parsed = parse(yaml);
    expect(parsed.ok, `APIFY_POLICY_STRICT: ${yaml}`).toBe(false);
    expect(parsed.effective.apify, `APIFY_INVALID_FALLS_BACK_DISABLED: ${yaml}`).toEqual(
      APIFY_DEFAULTS,
    );
  }
});

const GRANT = {
  account_id: "IthacaHousehold01",
  actor_id: "SeaCharts01",
  build_number: "1.4.2",
  profile_id: "odysseus-sea-charts@1",
  schema_sha256: "a".repeat(64),
  pricing_sha256: "b".repeat(64),
  origins: ["https://ithaca.example"],
  expires_at: "2026-07-19T00:00:00.000Z",
  max_run_usd: 2.5,
};
const grantYaml = (grant: Record<string, unknown>) =>
  `apify:\n  enabled: true\n  actor_grants:\n    - ${JSON.stringify(grant)}`;

test("Apify discovery and Actor modes are independent and default to asking; grants are exact and strict", () => {
  const modes = parse("apify: { enabled: true, discovery: allow, actors: deny }");
  expect(modes.ok).toBe(true);
  expect(modes.effective.apify).toEqual({
    enabled: true,
    discovery: "allow",
    actors: "deny",
    actor_grants: [],
    limits: null,
  });
  // Discovery permission never implies an Actor mode, and neither enables the provider.
  expect(parse("apify: { discovery: allow }").effective.apify).toEqual({
    ...APIFY_DEFAULTS,
    discovery: "allow",
  });
  for (const yaml of [
    "apify: { discovery: always }",
    "apify: { actors: yes }",
    "apify: { actors: [allow] }",
  ])
    expect(parse(yaml).ok, `APIFY_MODE_STRICT: ${yaml}`).toBe(false);

  const granted = parse(grantYaml(GRANT));
  expect(granted.ok, granted.errors.join(" ")).toBe(true);
  expect(granted.effective.apify.actor_grants).toEqual([GRANT]);
  // An unquoted YAML timestamp is the same instant.
  const unquoted = parse(
    grantYaml(GRANT).replace(
      '"expires_at":"2026-07-19T00:00:00.000Z"',
      '"expires_at":2026-07-19T00:00:00Z',
    ),
  );
  expect(unquoted.ok, unquoted.errors.join(" ")).toBe(true);
  expect(unquoted.effective.apify.actor_grants[0]?.expires_at).toBe("2026-07-19T00:00:00.000Z");

  for (const [field, value] of [
    ["actor_id", "odysseus/sea-charts"],
    ["build_number", "latest"],
    ["schema_sha256", "A".repeat(64)],
    ["pricing_sha256", "b"],
    ["origins", ["https://ithaca.example/"]],
    ["origins", ["http://ithaca.example"]],
    ["origins", ["*"]],
    ["expires_at", "next week"],
    ["max_run_usd", 0],
    ["max_run_usd", -1],
    ["max_run_usd", 1e12],
    ["account_id", ""],
  ] as const) {
    const parsed = parse(grantYaml({ ...GRANT, [field]: value }));
    expect(parsed.ok, `APIFY_GRANT_STRICT: ${field}=${JSON.stringify(value)}`).toBe(false);
    expect(parsed.effective.apify, `APIFY_INVALID_GRANT_DISABLED: ${field}`).toEqual(
      APIFY_DEFAULTS,
    );
  }
  expect(parse(grantYaml({ ...GRANT, wildcard: true })).ok, "APIFY_GRANT_NO_EXTRA_FIELDS").toBe(
    false,
  );
  const { max_run_usd: _cap, ...uncapped } = GRANT;
  expect(parse(grantYaml(uncapped)).ok, "APIFY_GRANT_NEEDS_CAP").toBe(false);
});

const LIMITS = {
  run_usd: 3,
  turn_usd: 5,
  session_usd: 10,
  day_usd: 20,
  max_runs_per_turn: 2,
  max_requests_per_turn: 40,
  max_concurrent_runs: 2,
  max_runtime_seconds: 600,
  max_result_items: 50,
  max_result_bytes: 262_144,
  max_retention_seconds: 86_400,
};
const limitsYaml = (limits: Record<string, unknown>) =>
  `apify:\n  enabled: true\n  limits: ${JSON.stringify(limits)}`;

test("Apify limits are the only spending entitlement: absent grants nothing, present needs every field", () => {
  expect(
    parse("apify: { enabled: true }").effective.apify.limits,
    "APIFY_NO_DEFAULT_ENTITLEMENT",
  ).toBeNull();
  const limited = parse(limitsYaml(LIMITS));
  expect(limited.ok, limited.errors.join(" ")).toBe(true);
  expect(limited.effective.apify.limits).toEqual(LIMITS);
  // Zero is a valid limit: it refuses the operation it bounds.
  expect(
    parse(limitsYaml({ ...LIMITS, run_usd: 0, max_runs_per_turn: 0 })).ok,
    "APIFY_ZERO_LIMIT_VALID",
  ).toBe(true);
  for (const field of Object.keys(LIMITS)) {
    const { [field]: _missing, ...rest } = LIMITS as Record<string, number>;
    const parsed = parse(limitsYaml(rest));
    expect(parsed.ok, `APIFY_LIMIT_REQUIRED: ${field}`).toBe(false);
    expect(parsed.effective.apify, `APIFY_INVALID_LIMIT_DISABLED: ${field}`).toEqual(
      APIFY_DEFAULTS,
    );
  }
  for (const [field, value] of [
    ["run_usd", -1],
    ["day_usd", 1e12],
    ["turn_usd", ".inf"],
    ["max_runs_per_turn", 1.5],
    ["max_result_bytes", 2 ** 40],
    ["max_runtime_seconds", -5],
    ["max_retention_seconds", 31 * 86_400],
    ["session_usd", "5"],
  ] as const) {
    const yaml = limitsYaml({ ...LIMITS, [field]: value }).replace('".inf"', ".inf");
    expect(parse(yaml).ok, `APIFY_LIMIT_STRICT: ${field}=${String(value)}`).toBe(false);
  }
  expect(parse(limitsYaml({ ...LIMITS, account_usd: 5 })).ok, "APIFY_LIMIT_NO_EXTRA_FIELDS").toBe(
    false,
  );
});

test("outward.github.repositories opens nothing by default and admits only exact owner/repo or owner/* entries (#3798)", () => {
  expect(
    parse("profiles: { interactive: governed }").effective.outward,
    "GITHUB_WRITES_DEFAULT_NONE",
  ).toEqual({ allow: [], hosts: [], github: { repositories: [] } });
  expect(
    parse("outward: { hosts: [api.github.com] }").effective.outward.github,
    "GITHUB_WRITES_SIBLING_DEFAULT",
  ).toEqual({ repositories: [] });
  expect(parse("outward: { github: {} }").effective.outward.github).toEqual({ repositories: [] });
  const listed = parse(
    'outward: { github: { repositories: ["odysseus/ithaca", "odysseus/*", "Circe/aiaia.island", "argo-crew/the_ship-1"] } }',
  );
  expect(listed.ok, listed.errors.join(" ")).toBe(true);
  expect(listed.effective.outward.github.repositories).toEqual([
    "odysseus/ithaca",
    "odysseus/*",
    "Circe/aiaia.island",
    "argo-crew/the_ship-1",
  ]);
  for (const entry of [
    "odysseus",
    "odysseus/",
    "/ithaca",
    "*/*",
    "*/ithaca",
    "odysseus/ith*",
    "odysseus/*/issues",
    "odysseus/ithaca/",
    "odysseus/..",
    "odysseus/.",
    "https://github.com/odysseus/ithaca",
    "github.com/odysseus/ithaca",
    "odys seus/ithaca",
    "odysseus_/ithaca",
    "",
    `${"o".repeat(40)}/ithaca`,
    `odysseus/${"i".repeat(101)}`,
  ]) {
    const parsed = parse(`outward: { github: { repositories: [${JSON.stringify(entry)}] } }`);
    expect(parsed.ok, `GITHUB_WRITES_MALFORMED_REFUSED: ${entry}`).toBe(false);
    expect(
      parsed.effective.outward.github,
      `GITHUB_WRITES_INVALID_OPENS_NOTHING: ${entry}`,
    ).toEqual({ repositories: [] });
  }
  // A malformed entry beside valid ones refuses the policy: it is never skipped.
  expect(
    parse('outward: { github: { repositories: ["odysseus/ithaca", "odysseus"] } }').ok,
    "GITHUB_WRITES_MIXED_REFUSED",
  ).toBe(false);
  for (const yaml of [
    "outward: { github: { repositories: [odysseus/ithaca], issues: true } }",
    "outward: { github: { repos: [odysseus/ithaca] } }",
    "outward: { github: [odysseus/ithaca] }",
    "outward: { github: { repositories: odysseus/ithaca } }",
    "outward: { github: { repositories: [7] } }",
  ]) {
    expect(parse(yaml).ok, `GITHUB_WRITES_STRICT: ${yaml}`).toBe(false);
  }
  expect(
    parse(
      `outward: { github: { repositories: ${JSON.stringify(Array.from({ length: 257 }, (_, index) => `odysseus/ship-${index}`))} } }`,
    ).ok,
    "GITHUB_WRITES_BOUNDED",
  ).toBe(false);
});

test("githubWriteAllowance matches exactly or by owner wildcard, without case, and nothing else", () => {
  const list = ["odysseus/ithaca", "Circe/*"];
  expect(githubWriteAllowance(list, "odysseus/ithaca")).toEqual({
    index: 0,
    entry: "odysseus/ithaca",
  });
  expect(githubWriteAllowance(list, "ODYSSEUS/Ithaca")).toEqual({
    index: 0,
    entry: "odysseus/ithaca",
  });
  expect(githubWriteAllowance(list, "circe/aiaia")).toEqual({ index: 1, entry: "Circe/*" });
  for (const repository of [
    "odysseus/argo",
    "odysseus/ithaca-archive",
    "odysseu/ithaca",
    "circe",
    "circe/*",
    "circe/aiaia/x",
    "",
  ])
    expect(
      githubWriteAllowance(list, repository),
      `GITHUB_WRITES_NOT_ALLOWED: ${repository}`,
    ).toBeNull();
  expect(githubWriteAllowance([], "odysseus/ithaca"), "GITHUB_WRITES_EMPTY_LIST").toBeNull();
});

test("taint.classifier is off by default and accepts only off or heuristics (#4088)", () => {
  expect(parse("").effective.taint.classifier, "CLASSIFIER_DEFAULT_OFF").toBe("off");
  expect(parse("taint: { classifier: heuristics }").effective.taint).toEqual({
    egress: { allow: [] },
    trusted_sources: [],
    classifier: "heuristics",
    judge: { mode: "off", floor: 0.9 },
  });
  expect(
    parse("taint: { classifier: off, egress: { allow: [tides.example] } }").effective.taint
      .classifier,
  ).toBe("off");
  for (const yaml of [
    "taint: { classifier: jev }",
    "taint: { classifier: true }",
    "taint: { classifier: HEURISTICS }",
  ]) {
    const invalid = parse(yaml);
    expect(invalid.ok, `CLASSIFIER_STRICT_VALUE: ${yaml}`).toBe(false);
    expect(invalid.effective.taint.classifier, "CLASSIFIER_INVALID_POLICY_FALLS_BACK_OFF").toBe(
      "off",
    );
  }
});

test("taint.judge is off with a 0.9 floor by default, and takes only off or jev with a floor from 0.5 to 1 (#4089)", () => {
  expect(parse("").effective.taint.judge, "JUDGE_DEFAULT_OFF").toEqual({ mode: "off", floor: 0.9 });
  expect(
    parse("taint: { classifier: heuristics, judge: { mode: jev } }").effective.taint.judge,
    "JUDGE_JEV_KEEPS_DEFAULT_FLOOR",
  ).toEqual({ mode: "jev", floor: 0.9 });
  expect(
    parse("taint: { judge: { mode: jev, floor: 0.95 } }").effective.taint.judge,
    "JUDGE_FLOOR_CONFIGURABLE",
  ).toEqual({ mode: "jev", floor: 0.95 });
  for (const yaml of [
    "taint: { judge: { mode: on } }",
    "taint: { judge: jev }",
    "taint: { judge: { floor: 0.4 } }",
    "taint: { judge: { floor: 1.1 } }",
    "taint: { judge: { mode: jev, model: jev-latest } }",
  ]) {
    const invalid = parse(yaml);
    expect(invalid.ok, `JUDGE_STRICT_VALUE: ${yaml}`).toBe(false);
    expect(invalid.effective.taint.judge, "JUDGE_INVALID_POLICY_FALLS_BACK_OFF").toEqual({
      mode: "off",
      floor: 0.9,
    });
  }
});

const GOOGLE_DEFAULTS: EffectiveGovernancePolicy["google"] = {
  enabled: false,
  account: null,
  services: [],
  modes: { read: "allow", reversible: "ask", irreversible: "ask" },
  operations: {},
  gmail: { send_to: [], max_recipients: 10, hidden_labels: [] },
  standalone: { reversible: "deny" },
  limits: { items_per_call: 25, reversible_per_turn: 25 },
};
const GOOGLE_BLOCK = `google:
  enabled: true
  account: odysseus@example.com
  services: [gmail]
  modes: { read: allow, reversible: ask, irreversible: ask }
  operations: { gmail.draft.send: deny, gmail.modify: allow, gmail.trash: ask }
  gmail:
    send_to: [self, "*@example.com", penelope@example.com]
    max_recipients: 5
    hidden_labels: [Label_7, CATEGORY_PROMOTIONS]
  standalone: { reversible: allow }
  limits: { items_per_call: 10, reversible_per_turn: 40 }`;

test("Google stays disabled without a google block, and an empty block resolves to the defaults (#4204)", () => {
  expect(
    parse("profiles: { interactive: governed }").effective.google,
    "GOOGLE_ABSENT_DISABLED",
  ).toEqual(GOOGLE_DEFAULTS);
  expect(parse("google: {}").effective.google, "GOOGLE_EMPTY_DEFAULTS").toEqual(GOOGLE_DEFAULTS);
  expect(
    parse("google: { enabled: false, account: odysseus@example.com }").effective.google,
  ).toEqual({ ...GOOGLE_DEFAULTS, account: "odysseus@example.com" });
});

test("a full google block resolves exactly as written (#4204)", () => {
  const parsed = parse(GOOGLE_BLOCK);
  expect(parsed.ok, parsed.errors.join(" ")).toBe(true);
  expect(parsed.effective.google).toEqual({
    enabled: true,
    account: "odysseus@example.com",
    services: ["gmail"],
    modes: { read: "allow", reversible: "ask", irreversible: "ask" },
    operations: { "gmail.draft.send": "deny", "gmail.modify": "allow", "gmail.trash": "ask" },
    gmail: {
      send_to: ["self", "*@example.com", "penelope@example.com"],
      max_recipients: 5,
      hidden_labels: ["Label_7", "CATEGORY_PROMOTIONS"],
    },
    standalone: { reversible: "allow" },
    limits: { items_per_call: 10, reversible_per_turn: 40 },
  });
});

test("google nested objects merge with their defaults per field (#4204)", () => {
  const parsed = parse(
    "google: { enabled: true, modes: { reversible: allow }, gmail: { send_to: [self] }, limits: { reversible_per_turn: 0 } }",
  );
  expect(parsed.ok, parsed.errors.join(" ")).toBe(true);
  expect(parsed.effective.google).toEqual({
    ...GOOGLE_DEFAULTS,
    enabled: true,
    modes: { read: "allow", reversible: "allow", irreversible: "ask" },
    gmail: { send_to: ["self"], max_recipients: 10, hidden_labels: [] },
    limits: { items_per_call: 25, reversible_per_turn: 0 },
  });
});

test("google refuses irreversible allow, allow on an irreversible operation and ask on a read, each at its path (#4204)", () => {
  for (const [yaml, path] of [
    ["google: { modes: { irreversible: allow } }", "google.modes.irreversible"],
    ["google: { modes: { read: ask } }", "google.modes.read"],
    ["google: { operations: { gmail.trash: allow } }", 'google.operations["gmail.trash"]'],
    // Draft delete left the catalog (#4214): its id is no operation, whatever its mode.
    ["google: { operations: { gmail.draft.delete: deny } }", "google.operations"],
    [
      "google: { operations: { gmail.draft.send: allow } }",
      'google.operations["gmail.draft.send"]',
    ],
    ["google: { operations: { gmail.search: ask } }", 'google.operations["gmail.search"]'],
    [
      "google: { operations: { gmail.labels.list: ask } }",
      'google.operations["gmail.labels.list"]',
    ],
  ] as const) {
    const parsed = parse(yaml);
    expect(parsed.ok, `GOOGLE_MODE_REFUSED: ${yaml}`).toBe(false);
    expect(parsed.errors.join(" "), `GOOGLE_MODE_PATH: ${yaml}`).toContain(`at ${path}`);
    expect(parsed.effective.google, `GOOGLE_INVALID_DISABLED: ${yaml}`).toEqual(GOOGLE_DEFAULTS);
  }
  for (const yaml of [
    "google: { operations: { gmail.trash: ask, gmail.draft.send: deny, gmail.modify: allow, gmail.draft.save: ask, gmail.search: deny } }",
    "google: { modes: { read: deny, reversible: deny, irreversible: deny } }",
  ]) {
    expect(parse(yaml).ok, `GOOGLE_MODE_ACCEPTED: ${yaml}`).toBe(true);
  }
});

test("google account names one plain address, never auto, an alias, a display name or a list (#4204)", () => {
  for (const account of [
    "auto",
    "AUTO",
    "Auto",
    "ithaca",
    "household.mail",
    "self",
    "*@example.com",
    "Odysseus <odysseus@example.com>",
    "odysseus@example.com, penelope@example.com",
    "odysseus@example.com,penelope@example.com",
    "odysseus@example.com (king)",
    '"odysseus king"@example.com',
    "<odysseus@example.com>",
    "crew: odysseus@example.com;",
    " odysseus@example.com",
    "odysseus@example.com.",
    "odysseus@",
    "@example.com",
    "",
  ]) {
    const parsed = parse(`google: { enabled: true, account: ${JSON.stringify(account)} }`);
    expect(parsed.ok, `GOOGLE_ACCOUNT_REFUSED: ${account}`).toBe(false);
    expect(parsed.errors.join(" "), `GOOGLE_ACCOUNT_PATH: ${account}`).toContain(
      "at google.account",
    );
  }
  for (const yaml of [
    "[odysseus@example.com]",
    "[odysseus@example.com, penelope@example.com]",
    "{ address: odysseus@example.com }",
  ]) {
    expect(
      parse(`google: { account: ${yaml} }`).errors.join(" "),
      `GOOGLE_ACCOUNT_NOT_A_STRING: ${yaml}`,
    ).toContain("at google.account");
  }
  for (const account of [
    "odysseus@example.com",
    "telemachus+ithaca@example.org",
    "Penelope@Ithaca.Example.COM",
  ]) {
    const parsed = parse(`google: { account: ${account} }`);
    expect(parsed.ok, `GOOGLE_ACCOUNT_ACCEPTED: ${account}`).toBe(true);
    expect(parsed.effective.google.account, `GOOGLE_ACCOUNT_AS_WRITTEN: ${account}`).toBe(account);
  }
});

test("google send_to takes only self, *@domain and plain addresses, at their index (#4204)", () => {
  for (const entry of [
    "Penelope <penelope@example.com>",
    "*.example.com",
    "*@*.example.com",
    "pen*@example.com",
    "suitors: antinous@example.com;",
    "penelope@example.com (queen)",
    '"penelope q"@example.com',
    "penelope",
    "",
    "SELF@",
  ]) {
    const parsed = parse(`google: { gmail: { send_to: [self, ${JSON.stringify(entry)}] } }`);
    expect(parsed.ok, `GOOGLE_SEND_TO_REFUSED: ${entry}`).toBe(false);
    expect(parsed.errors.join(" "), `GOOGLE_SEND_TO_PATH: ${entry}`).toContain(
      "at google.gmail.send_to[1]",
    );
  }
  expect(
    parse(
      `google: { gmail: { send_to: ${JSON.stringify(Array.from({ length: 257 }, (_, index) => `crew${index}@example.com`))} } }`,
    ).ok,
    "GOOGLE_SEND_TO_BOUNDED",
  ).toBe(false);
});

test("google hidden_labels takes label ids, never names (#4204)", () => {
  for (const label of ["Receipts", "Label_", "label_7", "Label_7 ", ""]) {
    const parsed = parse(`google: { gmail: { hidden_labels: [${JSON.stringify(label)}] } }`);
    expect(parsed.ok, `GOOGLE_HIDDEN_LABEL_REFUSED: ${label}`).toBe(false);
    expect(parsed.errors.join(" ")).toContain("at google.gmail.hidden_labels[0]");
  }
  expect(
    parse(
      "google: { gmail: { hidden_labels: [Label_7, INBOX, CATEGORY_PROMOTIONS, NEW_SYSTEM_LABEL] } }",
    ).ok,
  ).toBe(true);
});

test("google limits and max_recipients are bounded whole numbers; items_per_call never exceeds the catalog's 25 (#4204)", () => {
  for (const [yaml, path] of [
    ["google: { limits: { items_per_call: 26 } }", "google.limits.items_per_call"],
    ["google: { limits: { items_per_call: -1 } }", "google.limits.items_per_call"],
    ["google: { limits: { items_per_call: 1.5 } }", "google.limits.items_per_call"],
    ["google: { limits: { reversible_per_turn: 1001 } }", "google.limits.reversible_per_turn"],
    ['google: { limits: { reversible_per_turn: "5" } }', "google.limits.reversible_per_turn"],
    ["google: { gmail: { max_recipients: 151 } }", "google.gmail.max_recipients"],
  ] as const) {
    const parsed = parse(yaml);
    expect(parsed.ok, `GOOGLE_LIMIT_REFUSED: ${yaml}`).toBe(false);
    expect(parsed.errors.join(" ")).toContain(`at ${path}`);
  }
  expect(
    parse(
      "google: { limits: { items_per_call: 25, reversible_per_turn: 1000 }, gmail: { max_recipients: 150 } }",
    ).ok,
  ).toBe(true);
  expect(
    parse(
      "google: { limits: { items_per_call: 0, reversible_per_turn: 0 }, gmail: { max_recipients: 0 } }",
    ).ok,
    "GOOGLE_ZERO_LIMITS_VALID",
  ).toBe(true);
});

test("google is strict at every depth; calendar keys and services wait for the Calendar operations (#4204)", () => {
  for (const [yaml, path] of [
    ["google: { enabled: true, token: x }", "google"],
    ["google: { modes: { send: ask } }", "google.modes"],
    ["google: { gmail: { forward_to: [penelope@example.com] } }", "google.gmail"],
    ["google: { standalone: { irreversible: allow } }", "google.standalone"],
    ["google: { limits: { per_day: 5 } }", "google.limits"],
    ['google: { calendar: { invite: ["*@example.com"] } }', "google"],
    ["google: { services: [gmail, calendar] }", "google.services[1]"],
    ["google: { operations: { gmail.filters.create: deny } }", "google.operations"],
    ["google: { operations: { calendar.events.list: allow } }", "google.operations"],
    ["google: { standalone: { reversible: ask } }", "google.standalone.reversible"],
    ["google: { enabled: yes-please }", "google.enabled"],
  ] as const) {
    const parsed = parse(yaml);
    expect(parsed.ok, `GOOGLE_STRICT: ${yaml}`).toBe(false);
    expect(parsed.errors.join(" "), `GOOGLE_STRICT_PATH: ${yaml}`).toContain(`at ${path}`);
  }
  expect(parse("google: true").ok, "GOOGLE_BLOCK_IS_AN_OBJECT").toBe(false);
});
