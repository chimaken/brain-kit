import { afterEach, expect, spyOn, test } from "bun:test";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.ts";
import { googleFixture, googlePolicy, fakeTokenFetch } from "./support/google.ts";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";
const dispose: (() => unknown)[] = [];
afterEach(() => {
  for (const close of dispose.splice(0).reverse()) close();
});
async function harness(scenario: Parameters<typeof fakeMcp>[0] = {}) {
  const f = googleFixture(),
    fake = fakeMcp(scenario);
  dispose.push(f.dispose, fake.stop);
  await f.token();
  return { ...f, fake };
}

test.each(
  ["structured", "content"].flatMap((view) =>
    [false, true].flatMap((mixed) =>
      [false, true].map(
        (forbidden) =>
          [
            `${view} ${mixed ? "mixed" : "only"} ${forbidden ? "forbidden" : "shape"}`,
            view,
            mixed,
            forbidden,
          ] as const,
      ),
    ),
  ),
)(
  "standalone search with hidden labels omits unreadable hits in the %s page",
  async (_name, view, mixed, forbidden) => {
    let threads: { id: string }[] = [];
    const h = await harness({
      respond: (name, args) =>
        name === "search_threads"
          ? { data: { threads, resultCountEstimate: "9" } }
          : name === "get_thread"
            ? args.threadId === "abc1"
              ? forbidden
                ? { status: 403 }
                : { data: { id: "abc1", messages: "Ithaca" } }
              : {
                  data: {
                    id: "abc3",
                    messageCount: 1,
                    messages: [{ id: "abc31", labelIds: ["INBOX"], subject: "The swine are fed" }],
                  },
                }
            : undefined,
    });
    googlePolicy(h.root, "  gmail:\n    hidden_labels: [Label_12]\n");
    const diagnostics: string[] = [];
    const service = h.service({
      fetch: h.fake.fetch,
      tokenFetch: fakeTokenFetch,
      stderr: (line) => diagnostics.push(line),
    });
    const search = () => service.read("gmail.search", { query: "from:penelope", view });
    const empty = await search();
    expect(empty).toMatchObject({
      ok: true,
      data: { threads: [], next_cursor: null, result_size_estimate: null },
    });
    threads = [{ id: "abc3" }];
    const visible = await search();
    expect(visible).toMatchObject({ ok: true, data: { threads: [{ thread_id: "abc3" }] } });
    threads = mixed ? [{ id: "abc1" }, { id: "abc3" }] : [{ id: "abc1" }];
    expect(JSON.stringify(await search())).toBe(JSON.stringify(mixed ? visible : empty));
    expect(diagnostics).toEqual([
      `Gmail search omitted 1 unreadable hit: ${forbidden ? "forbidden/http_403" : "transport_incompatible/unexpected_shape"}.`,
    ]);
  },
);

test.each([
  [429, "rate_limited", "http_429"],
  [401, "unavailable", "token_rejected"],
  [404, "transport_incompatible", "http_404"],
] as const)(
  "standalone search hidden labels preserve target-independent HTTP %i failures",
  async (status, code, reason) => {
    const h = await harness({
      respond: (name) => (name === "get_thread" ? { status } : undefined),
    });
    googlePolicy(h.root, "  gmail:\n    hidden_labels: [Label_12]\n");
    expect(
      await h
        .service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch })
        .read("gmail.search", { query: "loom" }),
    ).toMatchObject({ ok: false, error: { code, reason } });
  },
);

test("standalone search without hidden labels preserves the failure byte for byte", async () => {
  const h = await harness({
    respond: (name) => (name === "get_thread" ? { status: 403 } : undefined),
  });
  expect(
    JSON.stringify(
      await h
        .service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch })
        .read("gmail.search", { query: "loom" }),
    ),
  ).toBe(
    JSON.stringify({
      ok: false,
      operation: "gmail.search",
      error: { code: "forbidden", reason: "http_403", message: "Google refused access." },
    }),
  );
});

test("Google terminal approval preserves display names and passes the selected value unchanged", async () => {
  const h = await harness({
    steps: {
      get_message: [
        { result: prompt(["ITHACA_ONCE", "DENY_ONCE"], ["Allow at the loom", "Decline"]) },
      ],
    },
  });
  const seen: McpApproval[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    terminal: {
      answered() {},
      async choose(request) {
        seen.push(request);
        return "ITHACA_ONCE";
      },
    },
  });
  expect(
    await service.read("gmail.message.get", { target: "message", id: "abc2", view: "structured" }),
  ).toMatchObject({ ok: true, data: { kind: "message", view: "structured" } });
  expect(seen).toMatchObject([
    {
      message: "Penelope waits at the loom",
      question: "Loom",
      choices: ["ITHACA_ONCE", "DENY_ONCE"],
      labels: ["Allow at the loom", "Decline"],
    },
  ]);
  expect(
    h.fake.requests.find((request) => request.params.inputResponses)?.params.inputResponses,
  ).toEqual({ approval_choice: { action: "accept", content: { approval_choice: "ITHACA_ONCE" } } });
});

test("Google approval without a terminal declines with no retry", async () => {
  const h = await harness({ steps: { get_message: [{ result: prompt() }] } });
  const service = h.service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch, terminal: null });
  expect(await service.read("gmail.message.get", { target: "message", id: "abc2" })).toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(h.fake.calls.filter((name) => name === "get_message")).toHaveLength(1);
  expect(h.fake.requests.filter((request) => request.params.inputResponses)).toEqual([]);
});

test("Google search thread approvals are auto-answered once and printed; no persistent cursor escapes", async () => {
  const h = await harness({
    steps: {
      search_threads: [
        { result: prompt() },
        { data: { threads: [{ id: "abc1" }], nextPageToken: "loom-page-token" } },
      ],
      get_thread: [{ result: prompt() }],
    },
  });
  const seen: McpApproval[] = [],
    lines: string[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    stderr: () => {
      throw Error("approval leaked to stderr");
    },
    terminal: {
      answered: (line) => lines.push(line),
      async choose(request) {
        seen.push(request);
        return "ALLOW_ONCE";
      },
    },
  });
  expect(
    await service.read("gmail.search", { query: "from:penelope", view: "structured" }),
  ).toMatchObject({ ok: true, data: { kind: "search", next_cursor: null } });
  expect(seen.map((request) => request.tool)).toEqual(["search_threads"]);
  expect(lines).toEqual(["Google approval: gmail.search get_thread — answered Allow once."]);
  expect(
    h.fake.requests
      .filter((request) => request.params.inputResponses)
      .map((request) => request.params.inputResponses),
  ).toEqual(
    [1, 2].map(() => ({
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    })),
  );
  const count = h.fake.requests.length;
  expect(
    await service.read("gmail.search", {
      query: "from:penelope",
      cursor: "gc_123456789012345678901234",
    }),
  ).toMatchObject({ ok: false, error: { code: "invalid_input", reason: "cursor" } });
  expect(h.fake.requests).toHaveLength(count);
});

test("standalone uses the host hidden-label and content projection path", async () => {
  const h = await harness();
  googlePolicy(h.root, "  gmail:\n    hidden_labels: [INBOX]\n");
  const service = h.service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch });
  expect(await service.read("gmail.message.get", { target: "message", id: "abc2" })).toMatchObject({
    ok: false,
    error: { code: "not_found", reason: null },
  });
  expect(
    await service.read("gmail.search", { query: "from:penelope", view: "structured" }),
  ).toMatchObject({ ok: true, data: { threads: [] } });
  googlePolicy(h.root);
  expect(await service.read("gmail.message.get", { target: "message", id: "abc2" })).toMatchObject({
    ok: true,
    data: { kind: "message", view: "content" },
  });
});

test("standalone identity mismatch refuses the read before refresh or MCP discovery", async () => {
  const h = await harness();
  await h.token({ account: { email: "penelope@example.com" } });
  let refreshes = 0;
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: async () => {
      refreshes++;
      return fakeTokenFetch();
    },
  });
  expect(await service.read("gmail.labels.list", { target: "labels" })).toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "account_mismatch" },
  });
  expect([refreshes, h.fake.requests.length]).toEqual([0, 0]);
});

test("explicit thread approval reaches the terminal and is never auto-answered", async () => {
  const h = await harness({ steps: { get_thread: [{ result: prompt() }] } });
  const seen: McpApproval[] = [],
    lines: string[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    terminal: {
      answered: (line) => lines.push(line),
      async choose(request) {
        seen.push(request);
        return null;
      },
    },
  });
  expect(await service.read("gmail.thread.get", { target: "thread", id: "abc1" })).toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(seen.map((request) => request.operation)).toEqual(["gmail.thread.get"]);
  expect(lines).toEqual([]);
});

test("automatic search approvals without a terminal emit no answered lines", async () => {
  const h = await harness({ steps: { get_thread: [{ result: prompt() }] } });
  const lines: string[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    terminal: null,
    stderr: (line) => lines.push(line),
  });
  const stderr = spyOn(console, "error").mockImplementation(() => {}),
    stdout = spyOn(console, "log").mockImplementation(() => {});
  const rawErr = spyOn(process.stderr, "write").mockImplementation(() => true),
    rawOut = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    expect(await service.read("gmail.search", { query: "from:penelope" })).toMatchObject({
      ok: true,
    });
    expect(h.fake.requests.some((request) => request.params.inputResponses)).toBe(true);
    expect(lines).toEqual([]);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(rawErr).not.toHaveBeenCalled();
    expect(rawOut).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
    rawErr.mockRestore();
    rawOut.mockRestore();
  }
});

test("standalone refuses a parsed operation different from its caller before transport", async () => {
  const h = await harness();
  let refreshes = 0;
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: async () => {
      refreshes++;
      return fakeTokenFetch();
    },
  });
  for (const [operation, target, id] of [
    ["gmail.labels.list", "message", "abc2"],
    ["gmail.message.get", "thread", "abc1"],
  ] as const) {
    expect(await service.read(operation, { target, id })).toMatchObject({
      ok: false,
      error: { code: "invalid_input", reason: "operation_mismatch" },
    });
  }
  expect([refreshes, h.fake.requests.length]).toEqual([0, 0]);
});
