import { z } from "zod";
import { createPolicyProposalTool } from "./policy-tool.js";
import { registerInboxTools } from "./inbox-tools.js";
import { registerReferenceTools } from "./reference-tools.js";
import { registerComputeTools } from "./compute-tools.js";
import { registerApifyTools } from "./apify-tools.js";
import { registerGithubTools } from "./github-tools.js";
import { registerGoogleTools } from "./google-tools.js";
import { registerReadAttachmentTool } from "./read-attachment-tool.js";
import { registerBrainApplicationTools } from "./brain-application-tools.js";
import type { AskUserFormLimits } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createAskUserFormTool, type AskUserFormHandler } from "./ask-user-form-tool.js";
import {
  tool,
  createSdkMcpServer,
  type SdkMcpToolDefinition,
} from "@anthropic-ai/claude-agent-sdk";
import type { AskUserQuestion } from "@schlessera/brain-ui-sdk";
import {
  ASK_USER_DESCRIPTION,
  ASK_USER_INPUT_SCHEMA,
  ASK_USER_TOOL_NAME as SHARED_TOOL_NAME,
  type AskUserResult,
  type BackendBridge,
} from "@schlessera/brain-ui-sdk/server";
import { BRIDGE_TOOL_POSTURE, handleAskUser } from "@schlessera/brain-ui-sdk/server";
import { createLocationTool, type LocationHandler } from "./location-tool.js";
import { createActivityQueryTool, type ActivityQueryHandler } from "./activity-tool.js";
import { createMaskTool, type MaskHandler } from "./mask-tool.js";
import { createMarkupTool, type MarkupHandler } from "./markup-tool.js";
import { createShowBlockTool } from "./show-block-tool.js";
import { createAskUserListTool, type AskUserListHandler } from "./ask-user-list-tool.js";
import { createAskUserRankTool, type AskUserRankHandler } from "./ask-user-rank-tool.js";
import { askRequestId } from "./tool-use-id.js";

/**
 * Bridge for the built-in `AskUserQuestion` tool.
 *
 * The Claude Agent SDK's built-in AskUserQuestion is executed inside the
 * spawned `claude` CLI binary, which needs a TTY to render its picker. This
 * backend runs the CLI headless, so the built-in hangs. We disable it via
 * `disallowedTools` and expose this in-process MCP tool with an equivalent
 * schema instead. Claude calls `mcp__brain-ui__ask_user`; the handler routes
 * the request over the host bridge (`BackendBridge.askUser`) and awaits the
 * user's answer.
 *
 * Schema mirrors AskUserQuestionInput / AskUserQuestionOutput from
 * @anthropic-ai/claude-agent-sdk/sdk-tools.d.ts.
 */

/** Bridges the tool to the host's ask-user provider (`BackendBridge.askUser`). */
export type AskUserHandler = (
  requestId: string,
  questions: AskUserQuestion[],
) => Promise<AskUserResult>;

/** MCP server name; its tools surface to Claude as `mcp__brain-ui__*`. */
const MCP_SERVER_NAME = "brain-ui";

export function createAskUserTool(handler: AskUserHandler) {
  return tool(
    SHARED_TOOL_NAME,
    ASK_USER_DESCRIPTION,
    ASK_USER_INPUT_SCHEMA.shape,
    async (input, extra) => {
      // The request id is the model's tool_use id, so the live card and the
      // card rebuilt from history are the same request (#910).
      const requestId = askRequestId(extra);
      try {
        const parsed = ASK_USER_INPUT_SCHEMA.parse(input);
        const payload = await handleAskUser(
          parsed,
          { askUser: handler } as BackendBridge,
          requestId,
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: err instanceof Error ? err.message : "ask_user failed",
            },
          ],
          isError: true,
        };
      }
    },
  );
}

export { ASK_USER_DESCRIPTION, ASK_USER_INPUT_SCHEMA };

/**
 * The in-process MCP server for this backend's own tools. Registered under the
 * `brain-ui` name, so its tools are exposed to Claude as `mcp__brain-ui__*`.
 * Interactive callers select the full stable roster with unavailable-handler
 * refusals; autonomous callers retain the exact handler-based membership.
 */
export function createBrainUiMcpServer(handlers: {
  observeTools?: (tools: unknown[]) => void;
  /** Interactive sessions expose the full fixed roster, including unavailable handlers. */
  stableRoster?: boolean;
  proposePolicyChange?: BackendBridge["proposePolicyChange"];
  inbox?: Pick<
    BackendBridge,
    "inboxList" | "inboxGet" | "inboxAdd" | "resolveAction" | "completeShare"
  >;
  /** Shared reference source and managed worktrees (#2432). */
  reference?: Pick<BackendBridge, "referenceAccess">;
  /** External compute on the host (#3108). */
  compute?: Pick<BackendBridge, "compute">;
  /** The fixed Apify operations (#3162); interactive sessions only. */
  apify?: Pick<BackendBridge, "apify">;
  /** The host GitHub read tools (#3797); interactive sessions only. */
  github?: Pick<BackendBridge, "github">;
  /** The host Gmail tools (#4207); interactive sessions only. */
  google?: Pick<BackendBridge, "google">;
  /** On-demand reads of the conversation's composer originals (#3154); interactive sessions only. */
  attachments?: Pick<BackendBridge, "readAttachment">;
  application?: Pick<BackendBridge, "applyBrain" | "readBrainBase" | "applyImageMask">;
  askUser?: AskUserHandler;
  askUserList?: AskUserListHandler;
  askUserRank?: AskUserRankHandler;
  askUserForm?: AskUserFormHandler;
  askUserFormLimits?: AskUserFormLimits;
  getLocation?: LocationHandler;
  requestMask?: MaskHandler;
  /** The host's markup operation (#3975); the host writes the layer. */
  requestImageMarkup?: MarkupHandler;
  queryActivity?: ActivityQueryHandler;
  /** The turn_temp tool (#1703), built with the turn's own access to its worker's turn temp. */
  turnTemp?: SdkMcpToolDefinition<any>;
  /** Required alongside requestMask: the mask is written into this repo. */
  brainPath?: string;
}) {
  // Missing handlers are executable refusals, never schema removals. The
  // permission hook additionally refuses before SDK/settings auto-allow paths.
  if (handlers.stableRoster) {
    const unavailable = async () => {
      throw new Error("This tool has no available host handler in this turn.");
    };
    handlers = {
      ...handlers,
      proposePolicyChange: handlers.proposePolicyChange ?? unavailable,
      getLocation: handlers.getLocation ?? unavailable,
      askUser: handlers.askUser ?? unavailable,
      askUserList: handlers.askUserList ?? unavailable,
      askUserRank: handlers.askUserRank ?? unavailable,
      askUserForm: handlers.askUserForm ?? unavailable,
      requestMask: handlers.requestMask ?? unavailable,
      queryActivity: handlers.queryActivity ?? unavailable,
      requestImageMarkup: handlers.requestImageMarkup ?? unavailable,
      inbox: handlers.inbox ?? {},
      application: handlers.application ?? {},
      reference: handlers.reference ?? {},
      compute: handlers.compute ?? {},
      apify: handlers.apify ?? {},
      github: handlers.github ?? {},
      google: handlers.google ?? {},
      attachments: handlers.attachments ?? {},
    };
  }
  const tools: SdkMcpToolDefinition<any>[] = [createShowBlockTool()];
  if (handlers.proposePolicyChange)
    tools.push(createPolicyProposalTool(handlers.proposePolicyChange));
  if (handlers.getLocation) tools.push(createLocationTool(handlers.getLocation));
  if (handlers.askUser) tools.push(createAskUserTool(handlers.askUser));
  if (handlers.askUserList) tools.push(createAskUserListTool(handlers.askUserList));
  if (handlers.askUserRank) tools.push(createAskUserRankTool(handlers.askUserRank));
  if (handlers.askUserForm)
    tools.push(createAskUserFormTool(handlers.askUserForm, handlers.askUserFormLimits));
  if (handlers.requestMask && handlers.brainPath) {
    tools.push(createMaskTool(handlers.requestMask, handlers.brainPath, handlers.application));
  }
  if (handlers.requestImageMarkup) tools.push(createMarkupTool(handlers.requestImageMarkup));
  if (handlers.queryActivity) {
    tools.push(createActivityQueryTool(handlers.queryActivity));
  }
  if (handlers.turnTemp) tools.push(handlers.turnTemp);
  const roster: unknown[] = [];
  let rosterComplete = true;
  const observe = (name: string, description: string, schema: z.ZodObject) => {
    if (!handlers.observeTools) return;
    try {
      roster.push({
        name,
        description,
        schema: z.toJSONSchema(schema, { target: "draft-7", io: "input" }),
      });
    } catch {
      rosterComplete = false;
    }
  };
  // Use the same schemas/order handed to MCP; its installed converter uses
  // draft-7 input semantics. Conversion failure leaves coverage unknown.
  for (const definition of tools)
    observe(definition.name, definition.description, z.object(definition.inputSchema));
  const server = createSdkMcpServer({
    name: MCP_SERVER_NAME,
    version: "0.1.0",
    tools,
    // D44. The SDK defers an MCP server's tools behind tool search unless this
    // is set, and a deferred tool is not in the model's context at all until
    // the model decides to go looking for it. Measured over 108 live turns:
    // `show_block` fired on 56% of turns deferred against 78% loaded, and on
    // none at all when the brief that names it was removed — the deferral made
    // a prompt line load-bearing for whether a tool existed. The schemas cost
    // 7335 input tokens per round-trip against 93 deferred, which sounds
    // decisive and is not: the deferred path spends a `ToolSearch` round-trip
    // instead, and that costs more than the schemas save. Like for like the
    // bill rose 6%. Nothing here blocks startup: the connect-timeout caveat is
    // about a server-CONFIG flag, and the CLI's startup wait reads
    // `config.alwaysLoad` — `createSdkMcpServer` instead stamps the flag on
    // each tool's `_meta` and returns a plain `{ type: "sdk", ... }`, so this
    // server never enters that wait set. Measured first-frame latency agrees.
    // The rates and latency are D44's live measurement, not repeated since;
    // the deferral and the wait-set claim are re-measured against the runtime
    // MEASURED_RUNTIME names by scripts/measure/measure-claude-runtime.ts.
    alwaysLoad: true,
  });
  if (handlers.inbox) registerInboxTools(server.instance, handlers.inbox, observe);
  if (handlers.reference) registerReferenceTools(server.instance, handlers.reference, observe);
  if (handlers.compute) registerComputeTools(server.instance, handlers.compute, observe);
  if (handlers.apify) registerApifyTools(server.instance, handlers.apify, observe);
  if (handlers.github) registerGithubTools(server.instance, handlers.github, observe);
  if (handlers.google) registerGoogleTools(server.instance, handlers.google, observe);
  if (handlers.attachments)
    registerReadAttachmentTool(server.instance, handlers.attachments, observe);
  if (handlers.application && (handlers.stableRoster || handlers.application.applyBrain))
    registerBrainApplicationTools(
      server.instance,
      handlers.application,
      handlers.stableRoster,
      observe,
    );
  if (rosterComplete) {
    try {
      handlers.observeTools?.(roster);
    } catch {
      /* Observability must not fail the observed turn. */
    }
  }
  return server;
}

/** The exact MCP-prefixed tool name Claude sees in the stream. */
export const ASK_USER_TOOL_NAME = BRIDGE_TOOL_POSTURE.visibleName(SHARED_TOOL_NAME, "claude");
