import { readFileSync } from "node:fs";
import fixture from "./google-mcp-scenario.json";
export { fixture };

type Schema = {
  type: string;
  required?: string[];
  properties?: Record<string, Record<string, unknown>>;
};
export type Listed = { name: string; inputSchema: Schema; description?: string };
type Params = {
  name?: string;
  arguments?: Record<string, unknown>;
  requestState?: string;
  inputResponses?: unknown;
  _meta?: Record<string, unknown>;
};
export type Step = {
  result?: unknown;
  data?: unknown;
  status?: number;
  stream?: string[];
  wait?: Promise<void>;
};
export interface Scenario {
  tools?: Listed[];
  steps?: Record<string, Step[]>;
  onCall?: (name: string) => void;
  respond?: (name: string, args: Record<string, unknown>) => Step | undefined;
  list?: Step[];
}

export function prompt(
  choices = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
  enumNames?: string[],
) {
  return {
    resultType: "input_required",
    requestState: " loom / 12 ",
    content: [],
    inputRequests: {
      approval_choice: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Penelope waits at the loom",
          requestedSchema: {
            type: "object",
            required: ["approval_choice"],
            properties: {
              approval_choice: {
                type: "string",
                enum: choices,
                title: "Loom",
                ...(enumNames ? { enumNames } : {}),
              },
            },
          },
        },
      },
    },
  };
}

export function fakeMcp(
  source: Scenario | URL = new URL("./google-mcp-scenario.json", import.meta.url),
) {
  const scenario: Scenario =
    source instanceof URL ? JSON.parse(readFileSync(source, "utf8")) : source;
  const tools: Listed[] = scenario.tools ?? (structuredClone(fixture.tools) as Listed[]);
  const requests: { method: string; params: Params; headers: Headers }[] = [];
  const calls: string[] = [];
  let active = 0;
  const idleWaiters = new Set<() => void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/mcp/v1" || req.method !== "POST")
        return new Response(null, { status: 404 });
      const { id, method, params } = (await req.json()) as {
        id: number;
        method: string;
        params: Params;
      };
      const rpc = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      requests.push({ method, params, headers: req.headers });
      const meta = params._meta;
      const name = params.name;
      const schema = tools.find((t) => t.name === name)?.inputSchema;
      const mirrors = Object.entries(schema?.properties ?? {}).every(([field, prop]) => {
        if (!prop["x-mcp-header"] || params.arguments?.[field] === undefined) return true;
        const mirror = req.headers.get(`mcp-param-${prop["x-mcp-header"]}`);
        if (!mirror) return false;
        const encoded = /^=\?base64\?([^?]*)\?=$/.exec(mirror);
        const value = encoded ? Buffer.from(encoded[1]!, "base64").toString("utf8") : mirror;
        return value === String(params.arguments[field]);
      });
      if (
        !meta ||
        meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28" ||
        req.headers.get("mcp-protocol-version") !==
          meta["io.modelcontextprotocol/protocolVersion"] ||
        !meta["io.modelcontextprotocol/clientInfo"] ||
        req.headers.get("mcp-method") !== method ||
        (method === "tools/call" && (!name || req.headers.get("mcp-name") !== name || !mirrors))
      ) {
        return Response.json(
          { jsonrpc: "2.0", id, error: { code: -32020, message: "Fixture header mismatch" } },
          { status: 400 },
        );
      }
      const cap = meta["io.modelcontextprotocol/clientCapabilities"] as
        | { elicitation?: { form?: unknown } }
        | undefined;
      if (!cap?.elicitation?.form)
        return rpc(
          method === "tools/list" ? { tools: [] } : { structuredContent: { threads: [] } },
        );
      if (method === "tools/call" && name) calls.push(name);
      const step =
        method === "tools/list"
          ? scenario.list?.shift()
          : (scenario.steps?.[name!]?.shift() ?? scenario.respond?.(name!, params.arguments ?? {}));
      active++;
      try {
        scenario.onCall?.(name ?? "tools/list");
        if (step?.wait && !req.signal.aborted) {
          const closed = Promise.withResolvers<void>();
          const abort = () => closed.resolve();
          req.signal.addEventListener("abort", abort, { once: true });
          try {
            await Promise.race([step.wait, closed.promise]);
          } finally {
            req.signal.removeEventListener("abort", abort);
          }
        }
        if (step?.status === 401)
          return Response.json(
            { jsonrpc: "2.0", id, result: { structuredContent: { id: "abc2" } } },
            { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } },
          );
        if (step?.status) return new Response(null, { status: step.status });
        if (step?.stream) {
          const chunks = step.stream;
          return new Response(
            new ReadableStream({
              pull(controller) {
                const chunk = chunks.shift();
                if (chunk !== undefined) controller.enqueue(new TextEncoder().encode(chunk));
                else controller.close();
              },
            }),
          );
        }
        if (step && "result" in step) return rpc(step.result);
        if (method === "tools/list") return rpc({ tools });
        const defaults: Record<string, unknown> = {
          get_thread: {
            id: params.arguments?.threadId,
            messages: [{ ...fixture.message, threadId: params.arguments?.threadId }],
            messageCount: 6,
          },
          get_message: fixture.message,
          get_draft: fixture.draft,
          search_threads: { threads: [{ id: "abc1" }] },
          list_labels: { labels: [fixture.label] },
        };
        return rpc({
          structuredContent: step && "data" in step ? step.data : defaults[name!],
          content: [],
        });
      } finally {
        if (--active === 0) {
          for (const resolve of idleWaiters) resolve();
          idleWaiters.clear();
        }
      }
    },
  });
  return {
    calls,
    requests,
    get active() {
      return active;
    },
    whenIdle: () =>
      active === 0 ? Promise.resolve() : new Promise<void>((resolve) => idleWaiters.add(resolve)),
    stop: () => server.stop(true),
    fetch: (url: string, init: RequestInit) =>
      fetch(new URL(new URL(url).pathname, server.url), init),
  };
}
