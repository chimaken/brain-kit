import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGoogleMcpClient, type GoogleMcpOptions, type McpApproval } from "@schlessera/brain-common/internal/google-mcp";
import { accountCall } from "../src/google/mcp/concurrency.js";
import { createRequester } from "../src/google/mcp/request.js";
import { readCatalog } from "../src/google/mcp/tools.js";
import { outputs } from "../src/google/mcp/codecs.js";
import { fakeMcp, fixture, prompt, type Listed, type Scenario } from "./support/google-mcp.js";

const open: ReturnType<typeof fakeMcp>[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map(fake => fake.stop())); });
function setup(scenario?: Scenario, options: Partial<GoogleMcpOptions> = {}) {
  const fake = fakeMcp(scenario);
  open.push(fake);
  const connection: GoogleMcpOptions = {
    server: "gmail", account: "ithaca", fetch: fake.fetch, accessToken: () => "loom", onRevoked() {}, ...options,
  };
  return { fake, connection, client: createGoogleMcpClient(connection) };
}
const refusal = (code: string) => ({ ok: false, error: { code } });
const freshTools = () => structuredClone(fixture.tools) as Listed[];
const extra = { name: "unweave", inputSchema: { type: "object" } };
const label = { labels: [fixture.label] };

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
    expect(await client.execute<"gmail.labels.list">(name as never, {})).toMatchObject(refusal("invalid_input"));
  }
  expect(fake.requests.length).toBe(0);
});

test("every list and call carries the stateless request layer and mirrored parameters", async () => {
  let tokens = 0;
  const { fake, client, connection } = setup({}, { accessToken: () => `loom-${++tokens}` });
  const query = "Ithaca Π";
  const seen: string[] = [];
  const observed = createGoogleMcpClient({ ...connection, fetch: (url, init) => { seen.push(url); return fake.fetch(url, init); } });
  const page = await observed.execute("gmail.search", { query });
  expect(page).toMatchObject({ ok: true, value: { threads: [{ id: "abc1", messageCount: 6 }] } });
  const calendar = createGoogleMcpClient({ ...connection, server: "calendar", fetch: (url, init) => { seen.push(url); return fake.fetch(url, init); } });
  expect((await calendar.start()).ok).toBe(true);
  expect(await calendar.execute("gmail.labels.list", {})).toMatchObject(refusal("invalid_input"));
  expect(seen).toEqual([...Array(3).fill("https://gmailmcp.googleapis.com/mcp/v1"), "https://calendarmcp.googleapis.com/mcp/v1"]);
  expect(fake.requests.map(r => [r.method, r.params.name])).toEqual([
    ["tools/list", undefined], ["tools/call", "search_threads"], ["tools/call", "get_thread"], ["tools/list", undefined],
  ]);
  for (const [i, { headers, params, method }] of fake.requests.entries()) {
    expect(params._meta).toEqual({
      "io.modelcontextprotocol/clientInfo": { name: "brain-kit", version: "1" },
      "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    });
    expect([headers.get("authorization"), headers.get("mcp-protocol-version"), headers.get("mcp-method"), headers.get("mcp-name")])
      .toEqual([`Bearer loom-${i + 1}`, "2026-07-28", method, params.name ?? null]);
  }
  expect(fake.requests[1]!.headers.get("mcp-param-query")).toBe("=?base64?SXRoYWNhIM6g?=");
  expect((await client.start()).ok).toBe(true);
});

test("the loopback server rejects mismatched headers and withholds data without form capability", async () => {
  const { fake, client } = setup();
  expect((await client.execute("gmail.message.get", { messageId: "abc2" })).ok).toBe(true);
  const sent = fake.requests.at(-1)!;
  const post = (headers: Headers, params: typeof sent.params) => fake.fetch("http://127.0.0.1/mcp/v1", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params }),
  });
  const headers = new Headers(sent.headers);
  headers.delete("content-length");
  headers.set("Mcp-Method", "tools/list");
  const mismatch = await post(headers, sent.params);
  expect([mismatch.status, await mismatch.json()]).toEqual([400, { jsonrpc: "2.0", id: 8, error: {
    code: -32020, message: expect.any(String),
  } }]);
  headers.set("Mcp-Method", "tools/call");
  const withheld = await post(headers, { ...sent.params, _meta: { ...sent.params._meta, "io.modelcontextprotocol/clientCapabilities": {} } });
  expect(await withheld.json()).toMatchObject({ result: { structuredContent: { threads: [] } } });
});

test("approval retries once with bound arguments, opaque state and the offered answer", async () => {
  const requests: McpApproval[] = [];
  const args = { messageId: "abc2" };
  const choices = ["ALLOW_TOOL_ALWAYS", "DENY_ONCE", "ALLOW_ONCE"];
  const { fake, client } = setup({ steps: { get_message: [{ result: prompt(choices) }] } }, { approve(request) {
    requests.push(structuredClone(request));
    Object.assign(request.arguments, { messageId: "abc9" });
    return "ALLOW_TOOL_ALWAYS";
  } });
  expect((await client.execute("gmail.message.get", args)).ok).toBe(true);
  expect(requests).toEqual([{ operation: "gmail.message.get", tool: "get_message", arguments: args, choices }]);
  expect(fake.calls).toEqual(["get_message", "get_message"]);
  expect(fake.requests[2]!.params).toEqual({ ...fake.requests[1]!.params, requestState: " loom / 12 ",
    inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } } } });
});

test("missing callback, decline, invented answer or malformed form ends before a retry", async () => {
  const malformed = { ...prompt(), inputRequests: { ...prompt().inputRequests, loom: {} } };
  for (const [form, approve] of [[prompt(), undefined], [prompt(), () => null], [prompt(), () => "NOT_OFFERED"],
    [malformed, () => "ALLOW_ONCE"]] as const) {
    const { client, fake } = setup({ steps: { list_labels: [{ result: form }] } }, { approve });
    expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("approval_denied"));
    expect(fake.calls).toEqual(["list_labels"]);
  }
});
test("an approval continuation releases only a completed validated structured result", async () => {
  for (const reply of [prompt(), { isError: true, structuredContent: label }, { content: [{ text: JSON.stringify(label) }] },
    { resultType: "pending", structuredContent: label }, { structuredContent: { labels: "Ithaca" } }]) {
    const { client, fake } = setup({ steps: { list_labels: [{ result: prompt() }, { result: reply }] } }, { approve: () => "ALLOW_ONCE" });
    expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("approval_denied"));
    expect(fake.calls.length).toBe(2);
  }
  const { client, fake } = setup({ steps: { list_labels: [{ result: prompt() }, { status: 503 }] } }, { approve: () => "ALLOW_ONCE" });
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("upstream_error"));
  expect(fake.calls.length).toBe(2);
});

test("an offered denial is forwarded and cannot release data", async () => {
  const { fake, client } = setup({ steps: { list_labels: [{ result: prompt() }, { data: label }] } }, { approve: () => "DENY_ONCE" });
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("approval_denied"));
  expect(fake.requests.at(-1)?.params.inputResponses).toEqual({ approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } } });
});

test("revoked bearer is reported before reading its successful-looking body", async () => {
  let reports = 0, reads = 0;
  const { connection, fake } = setup({ steps: { get_message: [{ status: 401 }] } });
  const client = createGoogleMcpClient({ ...connection, onRevoked: () => { reports++; }, fetch: async (url, init) => {
    const response = await fake.fetch(url, init);
    if (response.status === 401) {
      const body = response.body!;
      Object.defineProperty(body, "getReader", { value() { reads++; throw Error("Revoked body was read"); } });
    }
    return response;
  } });
  expect(await client.execute("gmail.message.get", { messageId: "abc2" })).toMatchObject(refusal("access_revoked"));
  expect([reports, reads, fake.calls.length]).toEqual([1, 0, 1]);
});

test("only the bearer error parameter can revoke an account", async () => {
  for (const [challenge, code] of [
    ['Bearer realm="Ithaca, at sea", error=invalid_token', "access_revoked"],
    ['Bearer realm="Ithaca", Basic error="invalid_token"', "unavailable"],
    ['Bearer error_description="invalid_token"', "unavailable"],
  ] as const) {
    let reports = 0;
    const { connection, fake } = setup({ steps: { list_labels: [{ status: 401 }] } });
    const client = createGoogleMcpClient({ ...connection, onRevoked: () => { reports++; }, fetch: async (url, init) => {
      const response = await fake.fetch(url, init);
      if (response.status !== 401) return response;
      return new Response(response.body, { status: 401, headers: { "www-authenticate": challenge } });
    } });
    expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal(code));
    expect(reports).toBe(code === "access_revoked" ? 1 : 0);
  }
});

test("a slow revocation callback cannot turn a 401 into a transient retry", async () => {
  const { client, fake } = setup({ steps: { list_labels: [{ status: 401 }] } },
    { onRevoked: () => new Promise<void>(() => {}), timeoutMs: 200 });
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("access_revoked"));
  expect(fake.calls).toEqual(["list_labels"]);
});

test("missing or incompatible tool disables only its operations and a new client refreshes discovery", async () => {
  for (const change of ["missing", "required", "type", "enum", "narrow"]) {
    const tools = freshTools();
    const tool = tools.find(t => t.name === "get_thread")!;
    if (change === "missing") tools.splice(tools.indexOf(tool), 1);
    if (change === "required") tool.inputSchema.required = ["threadId", "loom"];
    if (change === "type") tool.inputSchema.properties!.threadId = { type: "integer" };
    if (change === "enum") tool.inputSchema.properties!.messageFormat!.enum = ["MINIMAL"];
    if (change === "narrow") tool.inputSchema.properties!.threadId!.maxLength = 1;
    const { client, connection, fake } = setup({ tools });
    expect(await client.execute("gmail.thread.get", { threadId: "abc1" })).toMatchObject(refusal("transport_incompatible"));
    expect((await client.execute("gmail.labels.list", {})).ok).toBe(true);
    expect(fake.calls).toEqual(["list_labels"]);
    tools.splice(0, tools.length, ...freshTools());
    expect((await createGoogleMcpClient(connection).execute("gmail.thread.get", { threadId: "abc1" })).ok).toBe(true);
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
    const child = Bun.spawn([process.execPath, "--no-install", join(import.meta.dir, "support/google-mcp-memory.ts"), marker],
      { env: { HOME: home, BRAIN_TEST_RESOURCE_ROOT: home, PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, err).toBe(0);
    expect(out + err).not.toContain(marker);
    scan(home);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("already aborted sends nothing and abort in flight closes the request", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const abort = new AbortController();
  const { connection, fake } = setup({ steps: { get_thread: [{ wait: gate.promise }] },
    onCall: name => { if (name === "get_thread") entered.resolve(); } });
  let inFlight: AbortSignal | null | undefined;
  const client = createGoogleMcpClient({ ...connection, fetch: (url, init) => { inFlight = init.signal; return fake.fetch(url, init); } });
  expect(await client.execute("gmail.labels.list", {}, AbortSignal.abort())).toMatchObject(refusal("cancelled"));
  expect(fake.requests.length).toBe(0);
  const running = client.execute("gmail.thread.get", { threadId: "abc1" }, abort.signal);
  await entered.promise;
  abort.abort();
  try {
    expect(inFlight?.aborted).toBe(true);
    expect(await running).toMatchObject(refusal("cancelled"));
    await fake.whenIdle();
    expect(fake.active).toBe(0);
    expect(fake.calls).toEqual(["get_thread"]);
  } finally { gate.resolve(); await running; }
});

test("search cancellation stops further thread reads and a denied hit is omitted", async () => {
  const hits = { threads: [{ id: "abc1" }, { id: "abc3" }], resultCountEstimate: "2" };
  const abort = new AbortController();
  const cancelledPage = setup({ steps: { search_threads: [{ data: hits }], get_thread: [{ result: prompt() }] } },
    { approve() { abort.abort(); return "ALLOW_ONCE"; } });
  expect(await cancelledPage.client.execute("gmail.search", { query: "loom" }, abort.signal)).toMatchObject(refusal("cancelled"));
  expect(cancelledPage.fake.calls).toEqual(["search_threads", "get_thread"]);
  const { client, fake } = setup({ steps: { search_threads: [{ data: hits }], get_thread: [{ result: prompt() }] } });
  expect(await client.execute("gmail.search", { query: "loom" })).toMatchObject({ ok: true, value: { threads: [{ id: "abc3" }] } });
  expect(fake.calls).toEqual(["search_threads", "get_thread", "get_thread"]);
});

test("a get cannot return another item even when its schema is valid", async () => {
  const { client } = setup({ steps: { get_message: [{ data: { id: "abc3" } }] } });
  expect(await client.execute("gmail.message.get", { messageId: "abc2" })).toMatchObject(refusal("transport_incompatible"));
});

test("read codecs validate all documented fields and strip undocumented fields", async () => {
  const thread = { id: "abc1", messages: [fixture.message], viewUrl: "https://example.com/ithaca", messageCount: 6 };
  const search = { threads: [thread], nextPageToken: "loom", resultCountEstimate: "1",
    omittedContent: { omittedReasonCounts: [{ reason: "SPAM", omittedCount: 1 }] } };
  const shapes = [
    ["get_thread", "gmail.thread.get", { threadId: "abc1" }, thread, "messages"],
    ["get_message", "gmail.message.get", { messageId: "abc2" }, fixture.message, "id"],
    ["get_draft", "gmail.draft.get", { draftId: "r-12" }, fixture.draft, "id"],
    ["list_labels", "gmail.labels.list", {}, label, "labels"],
    ["search_threads", "gmail.search", { query: "loom" }, search, "threads"],
  ] as const;
  for (const [tool, op, args, data, required] of shapes) {
    expect<unknown>(outputs[tool].parse({ ...data, loom: "Ithaca" })).toEqual(data);
    const rest: Record<string, unknown> = { ...data };
    delete rest[required];
    const { client } = setup({ steps: { [tool]: [{ data: rest }, { data: { ...data, [required]: false } }] } });
    for (let attempt = 0; attempt < 2; attempt++) expect(await client.execute(op, args)).toMatchObject(refusal("transport_incompatible"));
  }
  const nested = { ...fixture.message, attachments: [{ ...fixture.message.attachments[0], loom: "Ithaca" }] };
  expect(outputs.get_message.parse(nested)).toEqual(fixture.message);
  expect(outputs.get_message.safeParse({ ...fixture.message, plaintextBody: 3 }).success).toBe(false);
});

test("response byte cap refuses declared and streamed oversize without truncation", async () => {
  const { client, fake } = setup({ steps: { get_message: [
    { data: { ...fixture.message, plaintextBody: "I".repeat(12_000) } }, { stream: [" ".repeat(1_800), " ".repeat(1_800)] },
  ] } }, { maxResponseBytes: 3_000 });
  for (let i = 0; i < 2; i++) expect(await client.execute("gmail.message.get", { messageId: "abc2" })).toMatchObject({
    ok: false, error: { code: "transport_incompatible", reason: "output_too_large" },
  });
  expect(fake.calls.length).toBe(2);
});

test("reads retry transient failures once and writes never replay", async () => {
  const { connection, client, fake } = setup({ steps: { list_labels: [{ status: 503 }, { status: 503 }, { status: 503 }] } });
  expect(await client.execute("gmail.labels.list", {})).toMatchObject(refusal("upstream_error"));
  // Exercise the underlying write request policy. Public write operations remain gated by their codecs.
  const request = createRequester(connection);
  await expect(request({ method: "tools/call", params: { name: "list_labels", arguments: {} } }, "write", new AbortController().signal))
    .rejects.toMatchObject({ detail: { code: "outcome_unknown" } });
  expect(fake.calls).toEqual(["list_labels", "list_labels", "list_labels"]);
});

test("a slow read times out, closes both attempts and releases its slot", async () => {
  const pending = new Promise<void>(() => {});
  const { connection, fake } = setup({ steps: { list_labels: [{ wait: pending }, { wait: pending }] } });
  const client = createGoogleMcpClient({ ...connection, timeoutMs: 200 });
  expect(await client.execute("gmail.labels.list", {})).toMatchObject({ ok: false, error: { code: "upstream_error", reason: "timeout" } });
  expect(fake.calls).toEqual(["list_labels", "list_labels"]);
  await fake.whenIdle();
  expect(fake.active).toBe(0);
});

test("four reads and one write per account across distinct clients", async () => {
  for (const [effect, limit] of [["read", 4], ["write", 1]] as const) {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { fake, connection } = setup({ steps: { list_labels: Array.from({ length: limit + 1 }, () => ({ wait: gate.promise })) },
      onCall(name) { if (name === "list_labels" && fake.calls.length === limit) entered.resolve(); } });
    const signal = new AbortController().signal;
    const calls = Array.from({ length: limit + 1 }, () => effect === "read"
      ? createGoogleMcpClient(connection).execute("gmail.labels.list", {})
      : accountCall(connection.account, "write", signal, () => createRequester(connection)({
        method: "tools/call", params: { name: "list_labels", arguments: {} } }, "write", signal)));
    try {
      await entered.promise;
      // A separate account completes a round trip while the last Ithaca call is queued.
      const other = createGoogleMcpClient({ ...connection, account: "sparta" });
      await other.start();
      expect(fake.calls.length).toBe(limit);
    } finally { gate.resolve(); await Promise.all(calls); }
    expect(fake.calls.length).toBe(limit + 1);
  }
});
