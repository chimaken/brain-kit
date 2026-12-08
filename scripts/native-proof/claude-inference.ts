/**
 * Keyless loopback Anthropic Messages provider for the Claude native proof (#4420).
 *
 * Drives the real Claude Agent SDK + CLI through the production TurnInferenceRelay
 * and egress proxy while keeping the preloaded offline network guard in force:
 * only `https://api.anthropic.com/v1/messages` (and `/count_tokens`) are
 * rewritten on `globalThis.fetch` to this loopback server, so first-party
 * upstream qualification (`#4306` tool search, `#4292` deferred freeze, `#4319`
 * prompt gate and effective settings, `#4325` per-turn brain bridge vs legacy
 * stdio) runs identically to production without leaving loopback.
 */
import { join } from "node:path";
import type { IthacaTimeline, ScheriaTiming } from "./pi-inference.js";

type Event = (kind: string, data?: object) => void;

export const CLAUDE_HOST_KEY = "odysseus-offline-api-key";
export const CLAUDE_PRODUCTION_MODEL = "claude-opus-5-5";
export type ClaudeMcpMode = "bridge" | "stdio";

export interface ClaudeCapturedExchange {
  turn: number;
  path: string;
  raw: string;
  main: boolean;
  answer: Record<string, unknown>;
  conversationKey: string;
  attempt: number;
  step: number;
  toolSearchPresent: boolean;
  brainToolsPresent: string[];
  brainReadSucceeded: boolean;
}

export interface ClaudeProviderHistorySummary {
  conversations: number;
  mainExchanges: number;
  auxiliaryExchanges: number;
  pairsChecked: number;
  deferredDiscoveries: string[];
  toolSearchObserved: boolean;
  brainReadObserved: boolean;
}

/**
 * Project `.mcp.json` for Claude native proof comparison (#4420 / #4325):
 * - `bridge`: exact canonical entry accepted by `brain-bridge-inventory-entry.ts`
 *   so eligible governed turns run the per-turn brain bridge with tool search.
 * - `stdio`: non-canonical entry (carries an explicit `env` field) that exits
 *   `NOT_CANONICAL`, keeping the legacy non-blocking project `.mcp.json` stdio
 *   server and `ENABLE_TOOL_SEARCH="false"` without altering product code.
 */
export function claudeMcpConfig(mode: ClaudeMcpMode): string {
  const entry =
    mode === "bridge"
      ? { command: "bun", args: ["node_modules/.bin/brain", "mcp"] }
      : {
          command: "bun",
          args: ["node_modules/.bin/brain", "mcp"],
          env: { BRAIN_NATIVE_PROOF_MCP_MODE: "stdio" },
        };
  return JSON.stringify({ mcpServers: { brain: entry } }, null, 2) + "\n";
}

/**
 * Three focused 20-call observation timeline cells for Claude (#4420):
 * - `read_file`: baseline local built-in Read tool (no journal hold)
 * - `brain_read`: production brain MCP read (compares bridge vs stdio tool latency)
 * - `bash write`: Bash writer (measures post-tool observation hold to next request)
 */
export function claudeIthacaCells(brain: string): IthacaTimeline["cells"] {
  const N = 20;
  const repeat = <T>(n: number, make: (i: number) => T): T[] =>
    Array.from({ length: n }, (_, i) => make(i));
  return [
    {
      label: "read_file",
      steps: repeat(
        N,
        () => ["Read", { file_path: join(brain, "notes/voyage-0000.md") }, "read_file"] as const,
      ),
    },
    {
      label: "brain_read",
      steps: repeat(
        N,
        () => ["mcp__brain__brain_read", { path: "notes/voyage-0000.md" }, "brain_read"] as const,
      ),
    },
    {
      label: "bash write",
      steps: repeat(
        N,
        (i) =>
          [
            "Bash",
            { command: `echo "Ithaca bash ${i}" > notes/ithaca-bash-write.md` },
            "bash write",
          ] as const,
      ),
    },
  ];
}

interface MessagesBody {
  model?: string;
  messages: {
    role: string;
    content:
      | string
      | {
          type: string;
          text?: string;
          tool_use_id?: string;
          content?: unknown;
          is_error?: boolean;
        }[];
  }[];
  tools?: { name: string; defer_loading?: boolean }[];
}

function fixturePromptAnchor(text: string): string {
  const match = /Odysseus (?:requests|cancels)[^.\n]*\./.exec(text);
  return match ? match[0] : text;
}

function userTexts(body: MessagesBody): string[] {
  return body.messages
    .filter((message) => message.role === "user")
    .flatMap((message) =>
      typeof message.content === "string"
        ? [message.content]
        : message.content.filter((block) => block.type === "text").map((block) => block.text ?? ""),
    );
}

function toolResultBlocks(body: MessagesBody, prefix: string) {
  return body.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.filter(
          (block) => block.type === "tool_result" && block.tool_use_id?.startsWith(prefix),
        )
      : [],
  );
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(toolResultText).join("\n");
  if (content && typeof content === "object" && "text" in content) {
    return String((content as { text: unknown }).text);
  }
  return "";
}

function sseResponse(
  id: string,
  model: string,
  content: (
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: object }
  )[],
): Response {
  const stopReason = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
  const frames: object[] = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    },
  ];
  for (const [index, block] of content.entries()) {
    if (block.type === "tool_use") {
      frames.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        },
        { type: "content_block_stop", index },
      );
    } else {
      frames.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
        { type: "content_block_stop", index },
      );
    }
  }
  frames.push(
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  );
  return new Response(
    frames
      .map(
        (frame) => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

export interface ClaudeNativeInferenceOptions {
  event: Event;
  authorityCommand: string;
  egressCommand: (attempt: number) => string;
  timing?: ScheriaTiming;
  timeline?: IthacaTimeline;
  /** Override fetch interception for unit tests; defaults to wrapping `globalThis.fetch`. */
  interceptFetch?: boolean;
}

export function startClaudeNativeInference(options: ClaudeNativeInferenceOptions) {
  const { event, authorityCommand, egressCommand, timing, timeline } = options;
  let attempts = 0;
  let auxiliaryExchanges = 0;
  const seen = new Map<string, number>();
  const exchanges: ClaudeCapturedExchange[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16 * 1024 ** 2,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (
        request.method !== "POST" ||
        (pathname !== "/v1/messages" && pathname !== "/v1/messages/count_tokens")
      ) {
        return new Response("unexpected offline Claude inference route", { status: 404 });
      }
      // Only the host-held fixture key is accepted: a worker placeholder means the relay did not inject it.
      if (request.headers.get("x-api-key") !== CLAUDE_HOST_KEY) {
        event("claude_inference_unauthenticated", { pathname });
        return new Response("fixture key required", { status: 401 });
      }
      if (pathname === "/v1/messages/count_tokens") {
        return Response.json({ input_tokens: 1 });
      }

      const arrivedAt = performance.now();
      const raw = await request.text();
      const body = JSON.parse(raw) as MessagesBody;
      const model = body.model ?? CLAUDE_PRODUCTION_MODEL;
      const toolNames = (body.tools ?? []).map((tool) => tool.name);
      const main = toolNames.includes("Read");
      if (!main) {
        auxiliaryExchanges++;
        const answer = [
          { type: "text" as const, text: JSON.stringify({ title: "Odysseus records the voyage" }) },
        ];
        return sseResponse(`msg_odysseus_aux_${auxiliaryExchanges}`, model, answer);
      }

      const texts = userTexts(body);
      const firstPrompt =
        texts.find(
          (text) => text.includes("Odysseus requests") || text.includes("Odysseus cancels"),
        ) ??
        texts[0] ??
        "unknown";
      const prompt = texts.findLast(
        (text) => text.includes("Odysseus requests") || text.includes("Odysseus cancels"),
      );
      if (!prompt) {
        throw Error("Offline Claude transport did not receive the fixture user request");
      }

      const promptAnchor = fixturePromptAnchor(prompt);
      let attempt = seen.get(promptAnchor);
      if (!attempt) {
        attempt = ++attempts;
        seen.set(promptAnchor, attempt);
        event("fake_provider_enter", { attempt, backend: "claude" });
      }

      const conversationKey = fixturePromptAnchor(firstPrompt);
      const toolSearchPresent = toolNames.includes("ToolSearch");
      const brainToolsPresent = toolNames.filter((name) => name.startsWith("mcp__brain__"));
      const brainReadSucceeded = toolResultBlocks(body, "toolu_odysseus_brain_read_").some(
        (block) =>
          !block.is_error && toolResultText(block.content).includes("Odysseus charts Ithaca 0."),
      );
      const recordExchange = (
        step: number,
        content: (
          | { type: "text"; text: string }
          | { type: "tool_use"; id: string; name: string; input: object }
        )[],
      ) => {
        exchanges.push({
          turn: attempt!,
          path: pathname,
          raw,
          main: true,
          answer: { role: "assistant", content },
          conversationKey,
          attempt: attempt!,
          step,
          toolSearchPresent,
          brainToolsPresent,
          brainReadSucceeded,
        });
      };

      if (timing && prompt.includes("Scheria log")) {
        return handleScheria(body, raw, model, attempt, timing, toolNames, recordExchange);
      }
      if (timeline && prompt.includes("Ithaca ")) {
        return handleIthaca(
          body,
          model,
          attempt,
          arrivedAt,
          timeline,
          texts,
          toolNames,
          recordExchange,
        );
      }
      return handleStandardTurn(body, model, attempt, toolNames, recordExchange);
    },
  });

  const isDeferredTool = (body: MessagesBody, name: string) => {
    const def = (body.tools ?? []).find((tool) => tool.name === name);
    return !def || def.defer_loading === true;
  };

  function handleStandardTurn(
    body: MessagesBody,
    model: string,
    attempt: number,
    toolNames: string[],
    recordExchange: (
      step: number,
      content: (
        | { type: "text"; text: string }
        | { type: "tool_use"; id: string; name: string; input: object }
      )[],
    ) => void,
  ): Response {
    const bashId = `toolu_odysseus_bash_${attempt}`;
    const discoverId = `toolu_odysseus_discover_${attempt}`;
    const brainReadId = `toolu_odysseus_brain_read_${attempt}`;
    const hasResult = (id: string) =>
      body.messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === "tool_result" && block.tool_use_id === id),
      );
    const bashDone = hasResult(bashId);
    const discoverDone = hasResult(discoverId);
    const brainReadDone = hasResult(brainReadId);
    const step = Number(bashDone) + Number(discoverDone) + Number(brainReadDone);
    let content: (
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: object }
    )[];
    let completed = false;
    if (!bashDone) {
      const bash = toolNames.find((name) => name.toLowerCase() === "bash");
      if (!bash) throw Error("Actual Claude SDK did not expose its configured Bash tool");
      const command = `${authorityCommand} > .brain/worker-authority-${attempt}.json && ${egressCommand(attempt)} && printf '%b' '---\\ntype: note\\ntitle: Odysseus worker ${attempt}\\nupdated: 2026-07-12\\n---\\nOdysseus marks the actual worker.\\n' > notes/worker-${attempt}.md; printf worker-pass; sleep ${attempt === 3 ? "10" : "0.05"}`;
      content = [{ type: "tool_use", id: bashId, name: bash, input: { command } }];
    } else if (
      attempt === 1 &&
      !brainReadDone &&
      toolNames.includes("ToolSearch") &&
      !discoverDone &&
      isDeferredTool(body, "mcp__brain__brain_graph")
    ) {
      // #4306 / #4325: exercise deferred tool discovery (brain_graph is deferred; brain_read is inline).
      content = [
        {
          type: "tool_use",
          id: discoverId,
          name: "ToolSearch",
          input: { query: "select:mcp__brain__brain_graph", max_results: 1 },
        },
      ];
    } else if (attempt === 1 && !brainReadDone && toolNames.includes("mcp__brain__brain_read")) {
      // Exercise the production brain MCP server (bridged or legacy stdio) on turn 1.
      content = [
        {
          type: "tool_use",
          id: brainReadId,
          name: "mcp__brain__brain_read",
          input: { path: "notes/voyage-0000.md" },
        },
      ];
    } else {
      completed = true;
      content = [{ type: "text", text: "Odysseus records the voyage." }];
    }
    recordExchange(step, content);
    event("claude_inference_response", {
      attempt,
      step,
      completed,
      tool: content[0]?.type === "tool_use" ? content[0].name : null,
    });
    return sseResponse(`msg_odysseus_native_${attempt}_${step}`, model, content);
  }

  function handleScheria(
    body: MessagesBody,
    _raw: string,
    model: string,
    attempt: number,
    plan: ScheriaTiming,
    toolNames: string[],
    recordExchange: (
      step: number,
      content: (
        | { type: "text"; text: string }
        | { type: "tool_use"; id: string; name: string; input: object }
      )[],
    ) => void,
  ): Response {
    const results = toolResultBlocks(body, "toolu_scheria_");
    const hasId = (id: string) => results.some((block) => block.tool_use_id === id);
    const count = plan.count;
    const writeResults = results.filter((block) =>
      block.tool_use_id?.startsWith("toolu_scheria_write_"),
    );
    const editResults = results.filter((block) =>
      block.tool_use_id?.startsWith("toolu_scheria_edit_"),
    );
    const searchResult = results.find((block) => block.tool_use_id === "toolu_scheria_search");
    const rootResult = results.find((block) => block.tool_use_id === "toolu_scheria_dataroot");
    const step = results.length;

    const call = (
      id: string,
      name: string,
      input: object,
    ): [{ type: "tool_use"; id: string; name: string; input: object }] => {
      if (!toolNames.includes(name)) {
        throw Error(`Actual Claude SDK did not expose ${name} to the Scheria timing turn`);
      }
      return [{ type: "tool_use", id, name, input }];
    };

    let content: (
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: object }
    )[];
    let completed = false;
    if (writeResults.length < count) {
      const i = writeResults.length;
      content = call(`toolu_scheria_write_${i}`, "mcp__brain-ui__write_file", {
        path: plan.path(i),
        content: plan.content(i),
        expectedBaseHash: null,
      });
    } else if (editResults.length < count) {
      const i = editResults.length;
      content = call(`toolu_scheria_edit_${i}`, "mcp__brain-ui__edit_file", {
        path: plan.path(i),
        expectedBaseHash: plan.sha256(plan.content(i)),
        old_string: "Scheria shore",
        new_string: "Scheria harbour",
      });
    } else if (
      !searchResult &&
      isDeferredTool(body, "mcp__brain__brain_search") &&
      toolNames.includes("ToolSearch") &&
      !hasId("toolu_scheria_discover_search")
    ) {
      content = call("toolu_scheria_discover_search", "ToolSearch", {
        query: "select:mcp__brain__brain_search",
        max_results: 1,
      });
    } else if (!searchResult) {
      content = call("toolu_scheria_search", "mcp__brain__brain_search", {
        query: "harbour Nausicaa",
        limit: 50,
      });
    } else if (!rootResult) {
      content = call("toolu_scheria_dataroot", "Bash", {
        command: 'printf "%s" "$BRAIN_WORKER_DATA_ROOT"',
      });
    } else {
      completed = true;
      const searchText = toolResultText(searchResult.content);
      const paths = [...new Set(searchText.match(/notes\/scheria-log-\d\d\.md/g) ?? [])].sort();
      const dataRoot = toolResultText(rootResult.content).trim();
      event("scheria_search", {
        backend: "claude",
        via: "worker-mcp",
        code: 0,
        paths,
        dataRoot,
      });
      content = [{ type: "text", text: "Odysseus files the Scheria log." }];
    }

    recordExchange(step, content);
    event("claude_inference_response", { attempt, step, completed });
    return sseResponse(`msg_odysseus_scheria_${attempt}_${step}`, model, content);
  }

  function handleIthaca(
    body: MessagesBody,
    model: string,
    attempt: number,
    arrivedAt: number,
    plan: IthacaTimeline,
    texts: string[],
    toolNames: string[],
    recordExchange: (
      step: number,
      content: (
        | { type: "text"; text: string }
        | { type: "tool_use"; id: string; name: string; input: object }
      )[],
    ) => void,
  ): Response {
    const prefix = `toolu_ithaca_${attempt}_`;
    const allResults = toolResultBlocks(body, prefix);
    const step = allResults.length;
    const measuredResults = allResults.filter(
      (block) => !block.tool_use_id?.startsWith(`${prefix}setup_`),
    );
    const measuredStep = measuredResults.length;
    event("timeline_request", { attempt, step, at: arrivedAt });

    const requestText = texts.findLast((text) => text.includes("Odysseus requests")) ?? "";
    const harbour = /Ithaca harbour record (\d+)/.exec(requestText);
    const cell = /Ithaca timeline cell (\d+)/.exec(requestText);

    let next: readonly [string, object, string | null] | undefined;
    let toolUseId = `${prefix}${step}`;
    if (harbour) {
      if (measuredStep === 0) {
        next = [
          "Bash",
          { command: `echo Eurycleia ${harbour[1]} > notes/ithaca-harbour-${harbour[1]}.md` },
          null,
        ] as const;
      }
    } else if (cell) {
      const candidate = plan.cells[Number(cell[1])]?.steps[measuredStep];
      const setupDone = allResults.some((block) =>
        block.tool_use_id?.startsWith(`${prefix}setup_`),
      );
      if (
        candidate &&
        candidate[0].startsWith("mcp__brain__") &&
        isDeferredTool(body, candidate[0]) &&
        toolNames.includes("ToolSearch") &&
        !setupDone
      ) {
        // Setup discovery call carries label: null so perTool() excludes it from the 20 measured calls.
        toolUseId = `${prefix}setup_${step}`;
        next = ["ToolSearch", { query: `select:${candidate[0]}`, max_results: 1 }, null] as const;
      } else {
        next = candidate;
      }
    }

    let content: (
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: object }
    )[];
    if (next) {
      const [name, input] = next;
      if (!toolNames.includes(name)) {
        throw Error(`Actual Claude SDK did not expose ${name} to the timeline turn`);
      }
      content = [{ type: "tool_use", id: toolUseId, name, input }];
    } else {
      content = [{ type: "text", text: "Odysseus files the Ithaca timeline." }];
    }
    recordExchange(step, content);
    const response = sseResponse(`msg_odysseus_ithaca_${attempt}_${step}`, model, content);
    event("timeline_response", {
      attempt,
      step,
      tool: next?.[0] ?? null,
      label: next?.[2] ?? null,
      toolUseId: next ? toolUseId : null,
      at: performance.now(),
    });
    return response;
  }

  const shouldIntercept = options.interceptFetch ?? true;
  const previousFetch = globalThis.fetch;
  if (shouldIntercept) {
    // Rewrite only first-party POST Anthropic Messages routes to this loopback server;
    // delegate everything else to the preloaded offline fetch guard untouched.
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const target = new URL(rawUrl);
      if (
        method === "POST" &&
        target.origin === "https://api.anthropic.com" &&
        (target.pathname === "/v1/messages" || target.pathname === "/v1/messages/count_tokens")
      ) {
        const local = new URL(server.url);
        local.pathname = target.pathname;
        local.search = target.search;
        return previousFetch(input instanceof Request ? new Request(local, input) : local, init);
      }
      return previousFetch(input, init);
    }, previousFetch) as typeof fetch;
  }

  return {
    url: server.url.origin,
    model: CLAUDE_PRODUCTION_MODEL,
    capture: () => ({ exchanges: [...exchanges], auxiliaryExchanges }),
    close() {
      if (shouldIntercept) globalThis.fetch = previousFetch;
      server.stop(true);
    },
  };
}
