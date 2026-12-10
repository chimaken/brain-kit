import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGoogleMcpClient,
  type GoogleMcpOptions,
  type McpApproval,
} from "@schlessera/brain-common/internal/google-mcp";
import type { GoogleError } from "@schlessera/brain-common/internal/google-operations";
import { GoogleTokenError } from "@schlessera/brain-common/internal/google-token";
import { accountCall } from "../src/google/mcp/concurrency.js";
import { createRequester } from "../src/google/mcp/request.js";
import { readCatalog } from "../src/google/mcp/tools.js";
import { outputs } from "../src/google/mcp/codecs.js";
import {
  fakeMcp,
  fixture,
  prompt,
  type Listed,
  type Scenario,
  type Step,
} from "./support/google-mcp.js";

const open: ReturnType<typeof fakeMcp>[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((fake) => fake.stop()));
});
function setup(scenario?: Scenario, options: Partial<GoogleMcpOptions> = {}) {
  const fake = fakeMcp(scenario);
  open.push(fake);
  const connection: GoogleMcpOptions = {
    server: "gmail",
    account: "ithaca",
    fetch: fake.fetch,
    accessToken: () => "loom",
    onInvalidToken: () => true,
    ...options,
  };
  return { fake, connection, client: createGoogleMcpClient(connection) };
}
const refusal = (code: string, reason?: string) => ({
  ok: false,
  error: reason === undefined ? { code } : { code, reason },
});
const cancelledRead = refusal("upstream_error", "cancelled");
const freshTools = () => structuredClone(fixture.tools) as Listed[];
const extra = { name: "unweave", inputSchema: { type: "object" } };
const label = { labels: [fixture.label] };

const searchReadFailures: [string, () => Step, GoogleError["code"], string, boolean][] = [
  [
    "oversized",
    () => ({ stream: ["Ithaca".repeat(3_000)] }),
    "transport_incompatible",
    "output_too_large",
    false,
  ],
  ["timeout", () => ({ wait: new Promise<void>(() => {}) }), "upstream_error", "timeout", false],
  ["forbidden", () => ({ status: 403 }), "forbidden", "http_403", false],
  [
    "shape",
    () => ({ data: { id: "abc1", messages: "Ithaca" } }),
    "transport_incompatible",
    "unexpected_shape",
    false,
  ],
  ["tool error", () => ({ result: { isError: true } }), "upstream_error", "tool_error", true],
  ["denied approval", () => ({ result: prompt() }), "approval_denied", "approval", true],
];
const visibleSearchThread = {
  id: "abc3",
  messageCount: 1,
  messages: [{ id: "abc31", labelIds: ["INBOX"] }],
};

test.each(
  searchReadFailures.flatMap(([name, failure, code, reason]) =>
    [false, true].map(
      (mixed) => [`${name} ${mixed ? "mixed" : "only"}`, failure, mixed, code, reason] as const,
    ),
  ),
)(
  "search hidden labels omit an unreadable %s page hit",
  async (_name, failure, mixed, code, reason) => {
    const { client, fake } = setup(
      {
        respond: (name, args) =>
          name === "search_threads"
            ? {
                data: {
                  threads:
                    args.query === "empty"
                      ? []
                      : args.query === "mixed"
                        ? [{ id: "abc1" }, { id: "abc3" }]
                        : [{ id: "abc1" }],
                  ...(args.query === "empty" ? {} : { resultCountEstimate: "9" }),
                },
              }
            : name === "get_thread"
              ? args.threadId === "abc1"
                ? failure()
                : { data: visibleSearchThread }
              : undefined,
      },
      { maxResponseBytes: 16_384, timeoutMs: 200 },
    );
    const search = (query: string) =>
      client.execute("gmail.search", { query }, undefined, ["Label_12"]);
    expect(await search("empty")).toEqual({ ok: true, value: { threads: [] } });
    // Counts from a page with an omitted hit must not survive the transport either.
    expect(await search(mixed ? "mixed" : "only")).toEqual({
      ok: true,
      value: { threads: mixed ? [visibleSearchThread] : [] },
      omitted: [{ code, reason }],
    });
    expect(
      fake.requests
        .filter((r) => r.params.name === "get_thread")
        .map((r) => r.params.arguments?.threadId),
    ).toContain("abc1");
  },
);

test.each(searchReadFailures)(
  "search without hidden labels preserves the %s outcome byte for byte",
  async (_name, failure, code, reason, omitted) => {
    const { client } = setup(
      {
        respond: (name) =>
          name === "search_threads"
            ? { data: { threads: [{ id: "abc1" }], resultCountEstimate: "1" } }
            : name === "get_thread"
              ? failure()
              : undefined,
      },
      { maxResponseBytes: 16_384, timeoutMs: 200 },
    );
    const messages: Record<string, string> = {
      transport_incompatible: "The Google transport returned an incompatible shape.",
      upstream_error: "Google did not complete the request.",
      forbidden: "Google refused access.",
    };
    const expected = omitted
      ? { ok: true, value: { threads: [] } }
      : { ok: false, error: { code, reason, message: messages[code] } };
    expect(
      JSON.stringify(await client.execute("gmail.search", { query: "loom" }, undefined, [])),
    ).toBe(JSON.stringify(expected));
  },
);

test.each([
  [429, "rate_limited", "http_429"],
  [401, "unavailable", "revoked"],
  [404, "transport_incompatible", "http_404"],
] as const)(
  "search hidden labels preserve target-independent HTTP %i failures",
  async (status, code, reason) => {
    const { client } = setup({ steps: { get_thread: [{ status }] } });
    expect(
      await client.execute("gmail.search", { query: "loom" }, undefined, ["Label_12"]),
    ).toMatchObject(refusal(code, reason));
  },
);

test("search hidden labels preserve local input refusal and cancellation", async () => {
  const abort = new AbortController();
  const { client, fake } = setup(
    { steps: { get_thread: [{ result: prompt() }] } },
    {
      approve() {
        abort.abort();
        return "ALLOW_ONCE";
      },
    },
  );
  expect(
    await client.execute("gmail.search", { query: "" }, undefined, ["Label_12"]),
  ).toMatchObject(refusal("invalid_input", "arguments"));
  expect(fake.requests).toHaveLength(0);
  expect(
    await client.execute("gmail.search", { query: "loom" }, abort.signal, ["Label_12"]),
  ).toMatchObject(cancelledRead);
  expect(fake.calls).toEqual(["search_threads", "get_thread"]);
});

test.each([false, true])("search hidden labels omit an invalid hit id, mixed=%s", async (mixed) => {
  const { client, fake } = setup({
    steps: {
      search_threads: [
        { data: { threads: mixed ? [{ id: "ABC" }, visibleSearchThread] : [{ id: "ABC" }] } },
      ],
    },
  });
  expect(await client.execute("gmail.search", { query: "loom" }, undefined, ["Label_12"])).toEqual({
    ok: true,
    value: { threads: mixed ? [visibleSearchThread] : [] },
    omitted: [{ code: "transport_incompatible", reason: "thread_id" }],
  });
  expect(fake.calls).toEqual(["search_threads"]);
});

test("search without hidden labels keeps invalid hit ids as page failures", async () => {
  const { client } = setup({ steps: { search_threads: [{ data: { threads: [{ id: "ABC" }] } }] } });
  expect(await client.execute("gmail.search", { query: "loom" })).toMatchObject(
    refusal("transport_incompatible", "thread_id"),
  );
});

test("search hidden labels cancel a non-last hit before dispatching another read", async () => {
  const abort = new AbortController();
  const { client, fake } = setup(
    {
      steps: {
        search_threads: [{ data: { threads: [{ id: "abc1" }, { id: "abc3" }] } }],
        get_thread: [{ result: prompt() }],
      },
    },
    {
      approve() {
        abort.abort();
        return "ALLOW_ONCE";
      },
    },
  );
  expect(
    await client.execute("gmail.search", { query: "loom" }, abort.signal, ["Label_12"]),
  ).toMatchObject(cancelledRead);
  expect(fake.calls).toEqual(["search_threads", "get_thread"]);
});

test("search hidden labels report plain cancellation when abort lands during hit decoding", async () => {
  const abort = new AbortController();
  const { client } = setup({
    steps: { get_thread: [{ data: { id: "abc1", messages: "Ithaca" } }] },
  });
  // Inject the abort after the real request resolved, exactly where the codec rejects the hit.
  const parse = outputs.get_thread.safeParse.bind(outputs.get_thread);
  const decoding = spyOn(outputs.get_thread, "safeParse").mockImplementation((value) => {
    abort.abort();
    return parse(value);
  });
  try {
    expect(
      await client.execute("gmail.search", { query: "loom" }, abort.signal, ["Label_12"]),
    ).toMatchObject(cancelledRead);
  } finally {
    decoding.mockRestore();
  }
});

test("MCP preserves account_mismatch when the credential rejects a 401 refresh", async () => {
  const { fake, client } = setup(
    { list: [{ status: 401 }] },
    {
      onInvalidToken: () => {
        throw new GoogleTokenError("account_mismatch");
      },
    },
  );
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(
    refusal("unavailable", "account_mismatch"),
  );
  expect(fake.requests).toHaveLength(1);
});

test("MCP keeps the credential's own reason before a request and on a 401 refresh", async () => {
  const before = setup(
    {},
    {
      accessToken: () => {
        throw new GoogleTokenError("token_missing");
      },
    },
  );
  expect(await before.client.execute("gmail.labels.list", {})).toMatchObject(
    refusal("unavailable", "token_missing"),
  );
  expect(before.fake.requests).toHaveLength(0);
  const after = setup(
    { list: [{ status: 401 }] },
    {
      onInvalidToken: () => {
        throw new GoogleTokenError("refresh_unavailable");
      },
    },
  );
  expect(await after.client.execute("gmail.labels.list", {})).toMatchObject(
    refusal("unavailable", "refresh_unavailable"),
  );
  expect(after.fake.requests).toHaveLength(1);
});

// #5573: the host's per-request guard is asked after each request's token loaded, before the request leaves.
test("a request the host refuses after its token loaded sends nothing, is not retried and fails with the host's reason", async () => {
  const order: string[] = [];
  let refuse = false;
  const { fake, client } = setup(
    {},
    {
      accessToken: () => {
        order.push("token");
        return "loom";
      },
      admitRequest: () => {
        order.push("admit");
        return refuse ? "training_recipient_unknown" : null;
      },
    },
  );
  expect((await client.execute("gmail.labels.list", {})).ok).toBe(true);
  expect(order, "MCP_ADMIT_AFTER_TOKEN_BEFORE_EACH_REQUEST").toEqual([
    "token",
    "admit",
    "token",
    "admit",
  ]);
  const sent = fake.requests.length;
  refuse = true;
  expect(
    await client.execute("gmail.labels.list", {}),
    "MCP_ADMIT_REFUSAL_FAILS_THE_CALL",
  ).toMatchObject(refusal("unavailable", "training_recipient_unknown"));
  expect(fake.requests.length, "MCP_ADMIT_REFUSAL_SENDS_NOTHING").toBe(sent);
  // A guard that throws refuses the request the same way.
  const throwing = setup(
    {},
    {
      admitRequest: () => {
        throw new Error("The hall is barred.");
      },
    },
  );
  expect(await throwing.client.execute("gmail.labels.list", {})).toMatchObject(
    refusal("unavailable", "request_refused"),
  );
  expect(throwing.fake.requests, "MCP_ADMIT_THROW_SENDS_NOTHING").toHaveLength(0);
});

test("extra live tools never enter the admitted catalog or receive calls", async () => {
  const tools = [...freshTools(), extra];
  const { fake, client } = setup({ tools, steps: { unweave: [{ data: label }] } });
  expect((await client.execute("gmail.labels.list", {})).ok).toBe(true);
  expect([...readCatalog("gmail", tools).keys()]).not.toContain("unweave");
  expect(fake.calls).toEqual(["list_labels"]);
});
test("an unlisted operation is refused before discovery or dispatch", async () => {
  const { fake, client } = setup({ tools: [extra] });
  for (const name of ["unweave", "toString", "gmail.draft.send", ["gmail.labels.list"]]) {
    expect(await client.execute<"gmail.labels.list">(name as never, {})).toMatchObject(
      refusal("invalid_input"),
    );
  }
  expect(fake.requests.length).toBe(0);
});

test("every list and call carries the stateless request layer and mirrored parameters", async () => {
  let tokens = 0;
  const { fake, client, connection } = setup({}, { accessToken: () => `loom-${++tokens}` });
  const query = "Ithaca Π";
  const seen: string[] = [];
  const observed = createGoogleMcpClient({
    ...connection,
    fetch: (url, init) => {
      seen.push(url);
      return fake.fetch(url, init);
    },
  });
  const page = await observed.execute("gmail.search", { query });
  expect(page).toMatchObject({ ok: true, value: { threads: [{ id: "abc1", messageCount: 6 }] } });
  const calendar = createGoogleMcpClient({
    ...connection,
    server: "calendar",
    fetch: (url, init) => {
      seen.push(url);
      return fake.fetch(url, init);
    },
  });
  expect((await calendar.start()).ok).toBe(true);
  expect(await calendar.execute("gmail.labels.list", {})).toMatchObject(refusal("invalid_input"));
  expect(seen).toEqual([
    ...Array(3).fill("https://gmailmcp.googleapis.com/mcp/v1"),
    "https://calendarmcp.googleapis.com/mcp/v1",
  ]);
  expect(fake.requests.map((r) => [r.method, r.params.name])).toEqual([
    ["tools/list", undefined],
    ["tools/call", "search_threads"],
    ["tools/call", "get_thread"],
    ["tools/list", undefined],
  ]);
  for (const [i, { headers, params, method }] of fake.requests.entries()) {
    expect(params._meta).toEqual({
      "io.modelcontextprotocol/clientInfo": { name: "brain-kit", version: "1" },
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    });
    expect([
      headers.get("authorization"),
      headers.get("mcp-protocol-version"),
      headers.get("mcp-method"),
      headers.get("mcp-name"),
    ]).toEqual([`Bearer loom-${i + 1}`, "2026-07-28", method, params.name ?? null]);
  }
  expect(fake.requests[1]!.headers.get("mcp-param-query")).toBe("=?base64?SXRoYWNhIM6g?=");
  expect([
    fake.requests[1]!.params.arguments?.view,
    fake.requests[2]!.params.arguments?.messageFormat,
  ]).toEqual(["THREAD_VIEW_MINIMAL", "MINIMAL"]);
  expect((await client.start()).ok).toBe(true);
});

test("the loopback server rejects mismatched headers and withholds data without form capability", async () => {
  const { fake, client } = setup();
  expect((await client.execute("gmail.message.get", { messageId: "abc2" })).ok).toBe(true);
  const sent = fake.requests.at(-1)!;
  const post = (headers: Headers, params: typeof sent.params) =>
    fake.fetch("http://127.0.0.1/mcp/v1", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params }),
    });
  const headers = new Headers(sent.headers);
  headers.delete("content-length");
  headers.set("Mcp-Method", "tools/list");
  const mismatch = await post(headers, sent.params);
  expect([mismatch.status, await mismatch.json()]).toEqual([
    400,
    {
      jsonrpc: "2.0",
      id: 8,
      error: {
        code: -32020,
        message: expect.any(String),
      },
    },
  ]);
  headers.set("Mcp-Method", "tools/call");
  const withheld = await post(headers, {
    ...sent.params,
    _meta: { ...sent.params._meta, "io.modelcontextprotocol/clientCapabilities": {} },
  });
  expect(await withheld.json()).toMatchObject({ result: { structuredContent: { threads: [] } } });
});

test("approval retries once with bound arguments, opaque state and the offered answer", async () => {
  const requests: McpApproval[] = [];
  const args = { messageId: "abc2" };
  const choices = ["ALLOW_TOOL_ALWAYS", "DENY_ONCE", "ALLOW_ONCE"];
  const labels = ["Always allow this tool", "Don't allow", "Allow once"];
  const { fake, client } = setup(
    { steps: { get_message: [{ result: prompt(choices, labels) }] } },
    {
      approve(request) {
        requests.push(structuredClone(request));
        Object.assign(request.arguments, { messageId: "abc9" });
        return "ALLOW_TOOL_ALWAYS";
      },
    },
  );
  expect((await client.execute("gmail.message.get", args)).ok).toBe(true);
  // Google's dialog reaches the host with the call, so a host can render it as Google sent it.
  expect(requests).toEqual([
    {
      operation: "gmail.message.get",
      tool: "get_message",
      arguments: args,
      choices,
      message: "Penelope waits at the loom",
      question: "Loom",
      labels,
    },
  ]);
  expect(fake.calls).toEqual(["get_message", "get_message"]);
  expect(fake.requests[2]!.params).toEqual({
    ...fake.requests[1]!.params,
    requestState: " loom / 12 ",
    inputResponses: {
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } },
    },
  });
  // A dialog field Google did not send is not invented.
  const bare = prompt(["ALLOW_ONCE", "DENY_ONCE"]);
  const params = bare.inputRequests.approval_choice.params as Record<string, unknown>;
  delete params.message;
  delete (params.requestedSchema as { properties: { approval_choice: Record<string, unknown> } })
    .properties.approval_choice.title;
  const plain = setup(
    { steps: { get_message: [{ result: bare }] } },
    {
      approve(request) {
        requests.push(structuredClone(request));
        return "ALLOW_ONCE";
      },
    },
  );
  expect((await plain.client.execute("gmail.message.get", args)).ok).toBe(true);
  expect(requests.at(-1)).toEqual({
    operation: "gmail.message.get",
    tool: "get_message",
    arguments: args,
    choices: ["ALLOW_ONCE", "DENY_ONCE"],
  });
});

test("missing or failing callback, decline, invented answer or malformed form ends before a retry", async () => {
  const malformed = { ...prompt(), inputRequests: { ...prompt().inputRequests, loom: {} } };
  const failing = () => {
    throw Error("The loom is unstrung");
  };
  const unlabelled = prompt(["ALLOW_ONCE", "DENY_ONCE"], ["Allow once"]);
  const overlabelled = prompt(["ALLOW_ONCE"], ["Allow once", "Don't allow"]);
  for (const [form, approve] of [
    [prompt(), undefined],
    [prompt(), failing],
    [prompt(), () => null],
    [prompt(), () => "NOT_OFFERED"],
    [malformed, () => "ALLOW_ONCE"],
    [unlabelled, () => "ALLOW_ONCE"],
    [overlabelled, () => "ALLOW_ONCE"],
  ] as const) {
    const { client, fake } = setup({ steps: { list_labels: [{ result: form }] } }, { approve });
    expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("approval_denied"));
    expect(fake.calls).toEqual(["list_labels"]);
  }
});
test("an approval continuation releases only a completed validated structured result", async () => {
  for (const reply of [
    prompt(),
    { isError: true, structuredContent: label },
    { content: [{ text: JSON.stringify(label) }] },
    { resultType: "pending", structuredContent: label },
    { structuredContent: { labels: "Ithaca" } },
  ]) {
    const { client, fake } = setup(
      { steps: { list_labels: [{ result: prompt() }, { result: reply }] } },
      { approve: () => "ALLOW_ONCE" },
    );
    expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("approval_denied"));
    expect(fake.calls.length).toBe(2);
  }
  const { client, fake } = setup(
    { steps: { list_labels: [{ result: prompt() }, { status: 503 }] } },
    { approve: () => "ALLOW_ONCE" },
  );
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("upstream_error"));
  expect(fake.calls.length).toBe(2);
});

test("an offered denial is forwarded and cannot release data", async () => {
  const { fake, client } = setup(
    { steps: { list_labels: [{ result: prompt() }, { data: label }] } },
    { approve: () => "DENY_ONCE" },
  );
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("approval_denied"));
  expect(fake.requests.at(-1)?.params.inputResponses).toEqual({
    approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } },
  });
});

test("a read's admission runs after discovery and its token, immediately before its request; a refusal answers as itself and sends nothing (#5563)", async () => {
  const LATE: GoogleError = {
    code: "policy_denied",
    reason: "recipient_restricted",
    message: "Kept from Google.",
  };
  let tokens = 0;
  const { fake, client } = setup({}, { accessToken: () => `loom-${++tokens}` });
  const seen: Array<[number, number]> = [];
  const answer = await client.execute("gmail.message.get", { messageId: "abc2" }, undefined, [], {
    admit: () => {
      seen.push([fake.requests.length, tokens]);
      return LATE;
    },
  });
  // Discovery went and the read took its own token before the admission ran.
  expect(seen, "READ_ADMIT_AFTER_DISCOVERY_AND_TOKEN").toEqual([[1, 2]]);
  expect(answer, "READ_ADMIT_REFUSAL_ANSWERS_ITSELF").toEqual({ ok: false, error: LATE });
  expect(
    fake.requests.map((request) => request.method),
    "READ_ADMIT_REFUSAL_SENDS_NOTHING",
  ).toEqual(["tools/list"]);
  // Admitted, it goes as before.
  expect(
    await client.execute("gmail.message.get", { messageId: "abc2" }, undefined, [], {
      admit: () => null,
    }),
    "READ_ADMIT_PASSES",
  ).toMatchObject({ ok: true });
});

test("a read's admission runs again before its retry and an allowing approval answer, never before a denial (#5563)", async () => {
  const LATE: GoogleError = {
    code: "policy_denied",
    reason: "recipient_restricted",
    message: "Kept from Google.",
  };
  const retried = setup({ steps: { get_message: [{ status: 503 }, {}] } });
  let admits = 0;
  expect(
    await retried.client.execute("gmail.message.get", { messageId: "abc2" }, undefined, [], {
      admit: () => {
        admits++;
        return null;
      },
    }),
  ).toMatchObject({ ok: true });
  expect(admits, "READ_ADMIT_BEFORE_RETRY").toBe(2);
  // Allowed: checked again before the answer, whose refusal keeps it from Google.
  const allowed = setup(
    { steps: { get_message: [{ result: prompt() }, {}] } },
    { approve: () => "ALLOW_ONCE" },
  );
  let asked = 0;
  expect(
    await allowed.client.execute("gmail.message.get", { messageId: "abc2" }, undefined, [], {
      admit: () => (++asked === 1 ? null : LATE),
    }),
    "READ_ADMIT_ANSWER_REFUSED",
  ).toEqual({ ok: false, error: LATE });
  expect(
    [asked, allowed.fake.requests.filter((request) => request.params.inputResponses).length],
    "READ_ADMIT_ANSWER_NOT_SENT",
  ).toEqual([2, 0]);
  // A denial carries nothing and stops Google: it goes unchecked.
  const denied = setup(
    { steps: { get_message: [{ result: prompt() }, {}] } },
    { approve: () => "DENY_ONCE" },
  );
  let checks = 0;
  expect(
    await denied.client.execute("gmail.message.get", { messageId: "abc2" }, undefined, [], {
      admit: () => (++checks === 1 ? null : LATE),
    }),
    "READ_ADMIT_DENIAL_ANSWERS_DENIED",
  ).toMatchObject(refusal("approval_denied"));
  expect(
    [checks, denied.fake.requests.filter((request) => request.params.inputResponses).length],
    "READ_ADMIT_DENIAL_UNCHECKED",
  ).toEqual([1, 1]);
});

test("a rejected token goes to the credential before its successful-looking body is read", async () => {
  let reports = 0,
    reads = 0;
  const { connection, fake } = setup({ steps: { get_message: [{ status: 401 }] } });
  const client = createGoogleMcpClient({
    ...connection,
    onInvalidToken: () => {
      reports++;
      return true;
    },
    fetch: async (url, init) => {
      const response = await fake.fetch(url, init);
      if (response.status === 401) {
        const body = response.body!;
        Object.defineProperty(body, "getReader", {
          value() {
            reads++;
            throw Error("Revoked body was read");
          },
        });
      }
      return response;
    },
  });
  expect(await client.execute("gmail.message.get", { messageId: "abc2" })).toMatchObject(
    refusal("unavailable", "revoked"),
  );
  expect([reports, reads, fake.calls.length]).toEqual([1, 0, 1]);
});

test("only the bearer error parameter reaches the credential", async () => {
  for (const [challenge, reason] of [
    ['Bearer realm="Ithaca, at sea", error=invalid_token', "revoked"],
    ['Bearer realm="Ithaca", Basic error="invalid_token"', "unauthenticated"],
    ['Bearer error_description="invalid_token"', "unauthenticated"],
  ] as const) {
    let reports = 0;
    const { connection, fake } = setup({ steps: { list_labels: [{ status: 401 }] } });
    const client = createGoogleMcpClient({
      ...connection,
      onInvalidToken: () => {
        reports++;
        return true;
      },
      fetch: async (url, init) => {
        const response = await fake.fetch(url, init);
        if (response.status !== 401) return response;
        return new Response(response.body, {
          status: 401,
          headers: { "www-authenticate": challenge },
        });
      },
    });
    expect(await client.execute("gmail.labels.list", {})).toMatchObject(
      refusal("unavailable", reason),
    );
    expect(reports).toBe(reason === "revoked" ? 1 : 0);
  }
});

test("a slow credential answer cannot turn a 401 into a retry", async () => {
  const { client, fake } = setup(
    { steps: { list_labels: [{ status: 401 }] } },
    { onInvalidToken: () => new Promise<boolean>(() => {}), timeoutMs: 200 },
  );
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(
    refusal("unavailable", "token_rejected"),
  );
  expect(fake.calls).toEqual(["list_labels"]);
});

test("an expired token the credential refreshed retries a read once and never a write", async () => {
  let tokens = 0;
  const { connection, client, fake } = setup(
    {
      steps: {
        list_labels: [{ status: 401 }, {}, { status: 401 }, { status: 401 }, { status: 401 }],
      },
    },
    { accessToken: () => `loom-${++tokens}`, onInvalidToken: () => false },
  );
  expect((await client.execute("gmail.labels.list", {})).ok).toBe(true);
  expect(
    fake.requests
      .filter((r) => r.method === "tools/call")
      .map((r) => r.headers.get("authorization")),
  ).toEqual(["Bearer loom-2", "Bearer loom-3"]);
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(
    refusal("unavailable", "token_rejected"),
  );
  const request = createRequester(connection);
  await expect(
    request(
      { method: "tools/call", params: { name: "list_labels", arguments: {} } },
      "write",
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ detail: { code: "unavailable", reason: "token_rejected" } });
  expect(fake.calls.length).toBe(5);
});

test("missing or incompatible tool disables only its operations and a new client refreshes discovery", async () => {
  for (const change of ["missing", "required", "type", "enum", "narrow"]) {
    const tools = freshTools();
    const tool = tools.find((t) => t.name === "get_thread")!;
    if (change === "missing") tools.splice(tools.indexOf(tool), 1);
    if (change === "required") tool.inputSchema.required = ["threadId", "loom"];
    if (change === "type") tool.inputSchema.properties!.threadId = { type: "integer" };
    if (change === "enum") tool.inputSchema.properties!.messageFormat!.enum = ["MINIMAL"];
    if (change === "narrow") tool.inputSchema.properties!.threadId!.maxLength = 1;
    const { client, connection, fake } = setup({ tools });
    expect(await client.execute("gmail.thread.get", { threadId: "abc1" })).toMatchObject(
      refusal("transport_incompatible"),
    );
    expect((await client.execute("gmail.labels.list", {})).ok).toBe(true);
    expect(fake.calls).toEqual(["list_labels"]);
    tools.splice(0, tools.length, ...freshTools());
    expect(
      (await createGoogleMcpClient(connection).execute("gmail.thread.get", { threadId: "abc1" }))
        .ok,
    ).toBe(true);
  }
});

test("catalog descriptions never reach the host stores or process logs", async () => {
  const marker = `Penelope-${crypto.randomUUID()}`;
  const home = mkdtempSync(join(tmpdir(), "ithaca-mcp-"));
  function scan(dir: string): void {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, file.name);
      expect(file.name).not.toContain(marker);
      if (file.isDirectory()) scan(path);
      if (file.isFile()) expect(readFileSync(path).includes(marker)).toBe(false);
    }
  }
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "support/google-mcp-memory.ts"),
        marker,
      ],
      {
        env: { HOME: home, BRAIN_TEST_RESOURCE_ROOT: home, PATH: process.env.PATH },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, err).toBe(0);
    expect(out + err).not.toContain(marker);
    scan(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("already aborted sends nothing and abort in flight closes the request", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const abort = new AbortController();
  const { connection, fake } = setup({
    steps: { get_thread: [{ wait: gate.promise }] },
    onCall: (name) => {
      if (name === "get_thread") entered.resolve();
    },
  });
  let inFlight: AbortSignal | null | undefined;
  const client = createGoogleMcpClient({
    ...connection,
    fetch: (url, init) => {
      inFlight = init.signal;
      return fake.fetch(url, init);
    },
  });
  expect(await client.execute("gmail.labels.list", {}, AbortSignal.abort())).toMatchObject(
    cancelledRead,
  );
  expect(fake.requests.length).toBe(0);
  const running = client.execute("gmail.thread.get", { threadId: "abc1" }, abort.signal);
  await entered.promise;
  abort.abort();
  try {
    expect(inFlight?.aborted).toBe(true);
    expect(await running).toMatchObject(cancelledRead);
    await fake.whenIdle();
    expect(fake.active).toBe(0);
    expect(fake.calls).toEqual(["get_thread"]);
  } finally {
    gate.resolve();
    await running;
  }
});

test("search cancellation stops further thread reads and an unreadable hit is omitted", async () => {
  const hits = { threads: [{ id: "abc1" }, { id: "abc3" }], resultCountEstimate: "2" };
  const abort = new AbortController();
  const cancelledPage = setup(
    { steps: { search_threads: [{ data: hits }], get_thread: [{ result: prompt() }] } },
    {
      approve() {
        abort.abort();
        return "ALLOW_ONCE";
      },
    },
  );
  expect(
    await cancelledPage.client.execute("gmail.search", { query: "loom" }, abort.signal),
  ).toMatchObject(cancelledRead);
  expect(cancelledPage.fake.calls).toEqual(["search_threads", "get_thread"]);
  for (const unreadable of [{ result: prompt() }, { result: { isError: true, content: [] } }]) {
    const { client, fake } = setup({
      steps: { search_threads: [{ data: hits }], get_thread: [unreadable] },
    });
    const result = await client.execute("gmail.search", { query: "loom" });
    expect(result).toMatchObject({ ok: true, value: { threads: [{ id: "abc3" }] } });
    expect(result.ok && result.value).not.toHaveProperty("resultCountEstimate");
    expect(fake.calls).toEqual(["search_threads", "get_thread", "get_thread"]);
  }
  // A 404 says the endpoint is gone, not the thread, and a rate limit says nothing about the hit.
  for (const [failed, code] of [
    [{ status: 404 }, "transport_incompatible"],
    [{ status: 429 }, "rate_limited"],
  ] as const) {
    const { client } = setup({ steps: { search_threads: [{ data: hits }], get_thread: [failed] } });
    expect(await client.execute("gmail.search", { query: "loom" })).toMatchObject(refusal(code));
  }
  const empty = setup({ steps: { search_threads: [{ data: {} }] } });
  expect(await empty.client.execute("gmail.search", { query: "loom" })).toMatchObject({
    ok: true,
    value: { threads: [] },
  });
});

test("a search reads only hits that do not list their whole thread, under the search's own operation", async () => {
  const listed = (id: string, labelIds?: string[]) => ({ id, ...(labelIds ? { labelIds } : {}) });
  const whole = {
    id: "abc1",
    messageCount: 2,
    messages: [listed("abc11", ["INBOX"]), listed("abc12", ["Label_12"])],
  };
  const hits = {
    threads: [
      whole,
      {
        id: "abc3",
        messageCount: 6,
        messages: ["abc31", "abc32", "abc33", "abc34", "abc35"].map((id) => listed(id, ["INBOX"])),
      },
      { id: "abc4", messages: [listed("abc41", ["INBOX"])] },
      { id: "abc5", messageCount: 1, messages: [listed("abc51")] },
      {
        id: "abc6",
        messageCount: 2,
        messages: [listed("abc61", ["INBOX"]), listed("abc61", ["INBOX"])],
      },
      {
        id: "abc7",
        messageCount: 1,
        messages: [listed("abc71", ["INBOX"]), listed("abc72", ["INBOX"])],
      },
      {
        id: "abc8",
        messageCount: 1,
        messages: [listed("abc81", ["INBOX"]), listed("abc81", ["INBOX"])],
      },
      { id: "abc9", messageCount: 0, messages: [] },
      { id: "abca", messageCount: 1, messages: [listed("abca1", [])] },
    ],
    resultCountEstimate: "9",
  };
  const asked: Pick<McpApproval, "operation" | "tool">[] = [];
  const { client, fake } = setup(
    {
      steps: {
        search_threads: [{ result: prompt() }, { data: hits }],
        get_thread: [{ result: prompt() }],
      },
    },
    {
      approve({ operation, tool }) {
        asked.push({ operation, tool });
        return "ALLOW_ONCE";
      },
    },
  );
  const result = await client.execute("gmail.search", { query: "loom" });
  expect(result).toMatchObject({ ok: true, value: { resultCountEstimate: "9" } });
  // A hit that lists each of its messages once with their labels, none included, is kept
  // as the search returned it.
  const kept = hits.threads.filter((hit) => hit.id === "abc1" || hit.id === "abca");
  expect(result.ok && result.value.threads.map((thread) => thread.id)).toEqual(
    hits.threads.map((hit) => hit.id),
  );
  expect(
    result.ok &&
      result.value.threads.filter((thread) => thread.id === "abc1" || thread.id === "abca"),
  ).toEqual(kept);
  // Fewer listed than reported, no count, a message without labels, a repeated message, more
  // listed than reported, or a zero count: each is read.
  const reads = fake.requests.filter(
    (r) => r.params.name === "get_thread" && !r.params.requestState,
  );
  expect(reads.map((r) => r.params.arguments?.threadId)).toEqual([
    "abc3",
    "abc4",
    "abc5",
    "abc6",
    "abc7",
    "abc8",
    "abc9",
  ]);
  expect(asked).toEqual([
    { operation: "gmail.search", tool: "search_threads" },
    { operation: "gmail.search", tool: "get_thread" },
  ]);
  // A thread read the caller asks for keeps its own operation.
  const own = setup(
    { steps: { get_thread: [{ result: prompt() }] } },
    {
      approve({ operation, tool }) {
        asked.push({ operation, tool });
        return "ALLOW_ONCE";
      },
    },
  );
  expect((await own.client.execute("gmail.thread.get", { threadId: "abc3" })).ok).toBe(true);
  expect(asked.at(-1)).toEqual({ operation: "gmail.thread.get", tool: "get_thread" });
});

test("a get cannot return another item even when its schema is valid", async () => {
  const { client } = setup({ steps: { get_message: [{ data: { id: "abc3" } }] } });
  expect(await client.execute("gmail.message.get", { messageId: "abc2" })).toMatchObject(
    refusal("transport_incompatible"),
  );
});

test("read codecs validate all documented fields and strip undocumented fields", async () => {
  const thread = {
    id: "abc1",
    messages: [fixture.message],
    viewUrl: "https://example.com/ithaca",
    messageCount: 6,
  };
  const search = {
    threads: [thread],
    nextPageToken: "loom",
    resultCountEstimate: "1",
    omittedContent: { omittedReasonCounts: [{ reason: "SPAM", omittedCount: 1 }] },
  };
  // A list Google may leave out (an empty object answers zero items) is empty; any other required field fails.
  const shapes = [
    ["get_thread", "gmail.thread.get", { threadId: "abc1" }, thread, "messages", true],
    ["get_message", "gmail.message.get", { messageId: "abc2" }, fixture.message, "id", true],
    ["get_draft", "gmail.draft.get", { draftId: "r-12" }, fixture.draft, "id", true],
    ["list_labels", "gmail.labels.list", {}, label, "labels", false],
    ["search_threads", "gmail.search", { query: "loom" }, search, "threads", false],
  ] as const;
  for (const [tool, op, args, data, field, required] of shapes) {
    expect<unknown>(outputs[tool].parse({ ...data, loom: "Ithaca" })).toEqual(data);
    const rest: Record<string, unknown> = { ...data };
    delete rest[field];
    if (!required) expect<unknown>(outputs[tool].parse(rest)).toEqual({ ...rest, [field]: [] });
    const steps = [...(required ? [{ data: rest }] : []), { data: { ...data, [field]: false } }];
    const { client } = setup({ steps: { [tool]: steps } });
    for (let attempt = 0; attempt < steps.length; attempt++)
      expect(await client.execute(op, args)).toMatchObject(refusal("transport_incompatible"));
  }
  expect(
    outputs.list_labels.parse({
      labels: [{ ...fixture.label, colorPreset: "LABEL_COLOR_PRESET_LOOM", labelType: "LOOM" }],
    }).labels,
  ).toHaveLength(1);
  const nested = {
    ...fixture.message,
    attachments: [{ ...fixture.message.attachments[0], loom: "Ithaca" }],
  };
  expect(outputs.get_message.parse(nested)).toEqual(fixture.message);
  expect(outputs.get_message.safeParse({ ...fixture.message, plaintextBody: 3 }).success).toBe(
    false,
  );
});

test("response byte cap refuses declared and streamed oversize without truncation", async () => {
  const { client, fake } = setup(
    {
      steps: {
        get_message: [
          { data: { ...fixture.message, plaintextBody: "I".repeat(12_000) } },
          { stream: [" ".repeat(1_800), " ".repeat(1_800)] },
        ],
      },
    },
    { maxResponseBytes: 3_000 },
  );
  for (let i = 0; i < 2; i++)
    expect(await client.execute("gmail.message.get", { messageId: "abc2" })).toMatchObject({
      ok: false,
      error: { code: "transport_incompatible", reason: "output_too_large" },
    });
  expect(fake.calls.length).toBe(2);
});

test("reads retry transient failures once and writes never replay", async () => {
  const { connection, client, fake } = setup({
    steps: { list_labels: [{ status: 503 }, { status: 503 }, { status: 503 }, { status: 429 }] },
  });
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("upstream_error"));
  // Exercise the underlying write request policy. Public write operations remain gated by their codecs.
  const request = createRequester(connection);
  await expect(
    request(
      { method: "tools/call", params: { name: "list_labels", arguments: {} } },
      "write",
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ detail: { code: "outcome_unknown" } });
  expect(fake.calls).toEqual(["list_labels", "list_labels", "list_labels"]);
  // A rate limit is not retried at once: the next attempt would meet the same limit.
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("rate_limited"));
  expect(fake.calls.length).toBe(4);
});

test("a write keeps a refused status definite and an abort after sending unknown", async () => {
  const entered = Promise.withResolvers<void>();
  const { connection, fake } = setup({
    steps: { list_labels: [{ status: 400 }, { wait: new Promise<void>(() => {}) }] },
    onCall() {
      if (fake.calls.length === 2) entered.resolve();
    },
  });
  const request = createRequester(connection);
  const write = (signal: AbortSignal) =>
    request(
      { method: "tools/call", params: { name: "list_labels", arguments: {} } },
      "write",
      signal,
    );
  await expect(write(new AbortController().signal)).rejects.toMatchObject({
    detail: { code: "transport_incompatible", reason: "http_status" },
  });
  const abort = new AbortController();
  const sent = write(abort.signal).then(
    () => null,
    (error) => error,
  );
  await entered.promise;
  abort.abort();
  expect(await sent).toMatchObject({ detail: { code: "outcome_unknown", reason: "cancelled" } });
  expect(fake.calls.length).toBe(2);
});

test("the catalog is discovered again once it is a day old", async () => {
  const { client, fake } = setup();
  try {
    setSystemTime(new Date("2026-07-12T09:00:00Z"));
    for (const at of ["2026-07-12T09:00:00Z", "2026-07-13T08:59:59Z", "2026-07-13T09:00:00Z"]) {
      setSystemTime(new Date(at));
      expect((await client.execute("gmail.labels.list", {})).ok).toBe(true);
    }
    expect(fake.requests.map((r) => r.method)).toEqual([
      "tools/list",
      "tools/call",
      "tools/call",
      "tools/list",
      "tools/call",
    ]);
  } finally {
    setSystemTime();
  }
});

test("a slow read times out, closes both attempts and releases its slot", async () => {
  const pending = new Promise<void>(() => {});
  const { connection, fake } = setup({
    steps: { list_labels: [{ wait: pending }, { wait: pending }] },
  });
  const client = createGoogleMcpClient({ ...connection, timeoutMs: 200 });
  expect(await client.execute("gmail.labels.list", {})).toMatchObject({
    ok: false,
    error: { code: "upstream_error", reason: "timeout" },
  });
  expect(fake.calls).toEqual(["list_labels", "list_labels"]);
  await fake.whenIdle();
  expect(fake.active).toBe(0);
});

test("four reads and one write per account across distinct clients", async () => {
  for (const [effect, limit] of [
    ["read", 4],
    ["write", 1],
  ] as const) {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { fake, connection } = setup({
      steps: { list_labels: Array.from({ length: limit + 1 }, () => ({ wait: gate.promise })) },
      onCall(name) {
        if (name === "list_labels" && fake.calls.length === limit) entered.resolve();
      },
    });
    const signal = new AbortController().signal;
    const calls = Array.from({ length: limit + 1 }, () =>
      effect === "read"
        ? createGoogleMcpClient(connection).execute("gmail.labels.list", {})
        : accountCall(connection.account, "write", signal, () =>
            createRequester(connection)(
              {
                method: "tools/call",
                params: { name: "list_labels", arguments: {} },
              },
              "write",
              signal,
            ),
          ),
    );
    try {
      await entered.promise;
      // A separate account completes a round trip while the last Ithaca call is queued.
      const other = createGoogleMcpClient({ ...connection, account: "sparta" });
      await other.start();
      expect(fake.calls.length).toBe(limit);
    } finally {
      gate.resolve();
      await Promise.all(calls);
    }
    expect(fake.calls.length).toBe(limit + 1);
  }
});
